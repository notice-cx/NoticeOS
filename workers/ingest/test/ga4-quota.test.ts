import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { confirmGa4Quota, parseGa4CoreQuota, quotaPressure, recordGa4Quota } from '../src/ga4-quota.js';
import { pgRows, reset } from './helpers.js';

beforeEach(reset);
const at = '2026-07-29T12:00:00Z';
const bucket = (remaining: number | null, consumed: number | null = 10) => ({ remaining, consumed });
const input = { asset: 'meadow.example', propertyRef: '123456', at };

describe('GA4 quota reserves', () => {
  it('does not treat this request cost as cumulative daily usage or capacity', () => {
    expect(quotaPressure({ tokensPerDay: bucket(10_000), tokensPerHour: bucket(39_990) }))
      .toEqual([{ bucket: 'tokensPerDay', consumed: 10, remaining: 10_000, threshold: 40_000 }]);
    expect(quotaPressure({ tokensPerDay: bucket(1_900_000), tokensPerHour: null })).toEqual([]);
    expect(quotaPressure({ tokensPerDay: bucket(10_000, null), tokensPerHour: null })).toHaveLength(1);
    expect(quotaPressure({ tokensPerDay: bucket(null), tokensPerHour: null })).toEqual([]);
  });

  it('warns while this project’s hourly share is low, until a report shows it refilled', async () => {
    const answer = (left: number | null) => parseGa4CoreQuota({ propertyQuota: { tokensPerDay: bucket(190_000), tokensPerHour: bucket(26_000),
      ...(left === null ? {} : { tokensPerProjectPerHour: bucket(left) }) } });
    expect(quotaPressure(answer(2_801))).toEqual([]);
    expect((await recordGa4Quota(env, { ...input, lane: 'signal-dumps', quota: answer(2_800) })).fired).toBe(1);
    const [flag] = await pgRows<{ message: string }>("SELECT message FROM noticeos.current_flags WHERE rule_id = 'ga4-quota-pressure' AND resolved_at IS NULL");
    expect(flag!.message).toBe('GA4 hourly quota low: 2800 tokens remaining for 123456');
    expect((await recordGa4Quota(env, { ...input, lane: 'google-signals', quota: answer(null) })).resolved).toBe(0);
    expect((await recordGa4Quota(env, { ...input, lane: 'ga4-comparison', quota: answer(14_000) })).resolved).toBe(1);
  });

  it('stays open when a run older than the last low reading reports a refill last', async () => {
    const record = (minute: number, left: number) => recordGa4Quota(env, { ...input, lane: 'google-signals',
      at: new Date(Date.parse(at) + minute * 60_000).toISOString(), quota: { tokensPerDay: bucket(left), tokensPerHour: null } });
    expect((await record(0, 10_000)).fired).toBe(1);
    expect((await record(5, 9_000)).refreshed).toBe(1);
    expect((await record(3, 199_000)).resolved).toBe(0);
    expect((await record(10, 199_000)).resolved).toBe(1);
  });

  it('keeps Core and Realtime alerts independent, including their recoveries', async () => {
    const quota = { tokensPerDay: bucket(10_000), tokensPerHour: null };
    await recordGa4Quota(env, { ...input, lane: 'google-signals', quota });
    await recordGa4Quota(env, { ...input, lane: 'ga4-realtime', quota });
    const active = () => pgRows<{ rule_id: string }>("SELECT rule_id FROM noticeos.current_flags WHERE resolved_at IS NULL ORDER BY rule_id");
    expect((await active()).map(row => row.rule_id)).toEqual(['ga4-quota-pressure', 'ga4-realtime-quota-pressure']);
    await recordGa4Quota(env, { ...input, lane: 'ga4-realtime', quota: { tokensPerDay: bucket(199_000), tokensPerHour: null } });
    expect((await active()).map(row => row.rule_id)).toEqual(['ga4-quota-pressure']);
  });

  it('does not infer a daily refill when only the hourly bucket was measured', async () => {
    await recordGa4Quota(env, { ...input, lane: 'google-signals', quota: { tokensPerDay: bucket(10_000), tokensPerHour: null } });
    const partial = await recordGa4Quota(env, { ...input, lane: 'google-signals', quota: { tokensPerDay: null, tokensPerHour: bucket(39_990) } });
    expect(partial.resolved).toBe(0);
    const missing = await recordGa4Quota(env, { ...input, lane: 'google-signals', quota: { tokensPerDay: bucket(null), tokensPerHour: bucket(39_990) } });
    expect(missing.resolved).toBe(0);
    const refilled = await recordGa4Quota(env, { ...input, lane: 'google-signals', quota: { tokensPerDay: bucket(199_000), tokensPerHour: null } });
    expect(refilled.resolved).toBe(1);
  });
  it('keeps Funnel quota and recovery separate from Core', async () => {
    const quota = { tokensPerDay: bucket(10_000), tokensPerHour: null };
    await recordGa4Quota(env, { ...input, lane: 'google-signals', quota });
    await recordGa4Quota(env, { ...input, lane: 'ga4-journeys', quota });
    const funnel = await pgRows<{ pool: string }>("SELECT rule_inputs->>'pool' AS pool FROM noticeos.current_flags WHERE rule_id = 'ga4-funnel-quota-pressure' AND resolved_at IS NULL");
    expect(funnel).toHaveLength(1);
    expect(funnel[0]!.pool).toBe('funnel');
    await recordGa4Quota(env, { ...input, lane: 'ga4-journeys', quota: { tokensPerDay: bucket(199_000), tokensPerHour: null } });
    const active = await pgRows<{ rule_id: string }>("SELECT rule_id FROM noticeos.current_flags WHERE resolved_at IS NULL ORDER BY rule_id");
    expect(active.map((row) => row.rule_id)).toEqual(['ga4-quota-pressure']);
  });

  describe('a reading of 0', () => {
    const quota = (remaining: number, consumed = 88) => ({ tokensPerDay: bucket(remaining, consumed), tokensPerHour: bucket(Math.min(remaining, 39_000), consumed) });
    const record = (minute: number, reading: ReturnType<typeof quota>) => recordGa4Quota(env, { ...input, lane: 'google-signals',
      at: new Date(Date.parse(at) + minute * 60_000).toISOString(), quota: reading });

    it('raises nothing when it stands alone', async () => {
      for (const [minute, remaining] of [190_000, 0, 189_800, 0, 189_600].entries()) {
        expect(await record(minute, quota(remaining))).toEqual({ fired: 0, refreshed: 0, resolved: 0 });
      }
    });

    it('raises nothing as the first reading of a property, and warns when the next is 0 too', async () => {
      expect((await record(0, quota(0))).fired).toBe(0);
      expect((await record(60, quota(0))).fired).toBe(1);
    });

    it('warns at once after falling readings, and does not close the warning', async () => {
      expect((await record(0, quota(300))).fired).toBe(1);
      expect((await record(1, quota(0))).refreshed).toBe(1);
    });

    it('is not confirmed by another quota day, and leaves an open warning open', async () => {
      await record(0, quota(0));
      await record(1, quota(0));
      expect(await record(24 * 60, quota(0))).toEqual({ fired: 0, refreshed: 0, resolved: 0 });
      expect((await record(24 * 60 + 1, quota(190_000))).resolved).toBe(1);
    });

    it('is not replaced as the last reading by an older one that arrives late', async () => {
      await record(5, quota(0));
      expect((await record(1, quota(190_000))).fired).toBe(0);
      expect((await record(6, quota(0))).fired).toBe(1);
    });

    it('does not lose the run when the last reading cannot be kept, and still warns when low', async () => {
      const failingOnce = () => {
        let failed = false;
        const STORE = new Proxy(env.STORE, { get: (store, key) => {
          if (key === 'write' && !failed) { failed = true; return async () => { throw new Error('fixture store failure'); }; }
          const value: unknown = Reflect.get(store, key, store);
          return typeof value === 'function' ? value.bind(store) : value;
        } });
        return { ...env, STORE };
      };
      expect((await recordGa4Quota(failingOnce(), { ...input, lane: 'signal-dumps', quota: quota(0) })).fired).toBe(0);
      expect((await recordGa4Quota(failingOnce(), { ...input, lane: 'signal-dumps', quota: quota(300) })).fired).toBe(1);
    });

    it('is explained by a request that cost all that was left', () => {
      const spent = { tokensPerDay: bucket(0, 60_000), tokensPerHour: null };
      const reading = { quota: spent, at: Date.parse(at) };
      const before = (remaining: number) => ({ quota: { tokensPerDay: bucket(remaining), tokensPerHour: null }, at: reading.at - 60_000 });
      expect(confirmGa4Quota(reading, before(50_000))).toEqual(spent);
      expect(confirmGa4Quota(reading, before(70_000))?.tokensPerDay?.unconfirmed).toBe(true);
    });
  });
});
