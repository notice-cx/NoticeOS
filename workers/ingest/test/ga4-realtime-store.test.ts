import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Ga4RealtimeAsset } from '@noticeos/contract';
import { readGa4Reading, readRealtimeDay, REALTIME_KEEP_MS, REALTIME_SWEEP_ROWS, realtimeReadDue, saveGa4Reading, sweepGa4Readings } from '../src/ga4-realtime-store.js';
import { pgExecute, pgRows, reset, storedCount } from './helpers.js';

type Reading = Extract<Ga4RealtimeAsset, { status: 'success' }>;
const NOW = Date.parse('2026-07-29T12:00:00Z');
function reading(at: number, value = 3): Reading {
  return { asset: 'meadow.example', status: 'success', observedAt: new Date(at).toISOString(), timeZone: 'UTC',
    activeUsers5m: 7, activeUsers30m: 26, activeUsersByMinute: Array<number | null>(30).fill(value),
    hourlyActiveUsers: null, hourlyErrorCode: 'ga4_realtime_history', errorCode: null };
}
beforeEach(reset);

describe('retained realtime activity', () => {
  it('applies later overlapping revisions, including decreases, without adding them together', async () => {
    await saveGa4Reading(env.STORE, '123456', reading(NOW, 9));
    await saveGa4Reading(env.STORE, '123456', reading(NOW + 60_000, 2));
    // A late completion of an older read cannot replace the newer revision.
    await saveGa4Reading(env.STORE, '123456', reading(NOW - 60_000, 20));
    const day = await readRealtimeDay(env.STORE, 'meadow.example', '123456', NOW + 60_000, 'UTC');
    expect(day.minutes[12 * 60]).toBe(2);
    expect(day.minutes[12 * 60 - 29]).toBe(9);
    expect(day.minutes[12 * 60 - 31]).toBeNull();
    expect(day.minutes[12 * 60 + 2]).toBeNull();
  });

  it('keeps an outage longer than the API window as a gap and never invents a baseline', async () => {
    await saveGa4Reading(env.STORE, '123456', reading(NOW));
    await saveGa4Reading(env.STORE, '123456', reading(NOW + 3_600_000));
    const day = await readRealtimeDay(env.STORE, 'meadow.example', '123456', NOW + 3_600_000, 'UTC');
    expect(day.minutes[12 * 60 + 15]).toBeNull();
    expect(day.sameDayLastWeek?.every(value => value === null)).toBe(true);
  });

  it('does not replace known minutes with a malformed or missing minute report', async () => {
    await saveGa4Reading(env.STORE, '123456', reading(NOW, 9));
    await saveGa4Reading(env.STORE, '123456', { ...reading(NOW + 60_000), activeUsersByMinute: null });
    const day = await readRealtimeDay(env.STORE, 'meadow.example', '123456', NOW + 60_000, 'UTC');
    expect(day.minutes[12 * 60]).toBe(9);
    expect(day.minutes[12 * 60 + 1]).toBeNull();
  });

  it('keeps a reading idempotent and isolates asset and property identities', async () => {
    await saveGa4Reading(env.STORE, '123456', reading(NOW, 3));
    await saveGa4Reading(env.STORE, '123456', reading(NOW, 99));
    await saveGa4Reading(env.STORE, '654321', reading(NOW + 60_000, 80));
    expect((await readGa4Reading(env.STORE, 'meadow.example', '123456'))?.activeUsersByMinute?.at(-1)).toBe(3);
    expect(await readGa4Reading(env.STORE, 'northwind.example', '123456')).toBeNull();
    expect(await readGa4Reading(env.STORE, 'meadow.example', 'unknown')).toBeNull();
  });

  it('retains like-for-like last-week minute counts and rebuckets UTC evidence when the saved zone changes', async () => {
    await saveGa4Reading(env.STORE, '123456', reading(NOW - 7 * 86_400_000, 6));
    await saveGa4Reading(env.STORE, '123456', reading(NOW, 3));
    const utc = await readRealtimeDay(env.STORE, 'meadow.example', '123456', NOW, 'UTC');
    const shifted = await readRealtimeDay(env.STORE, 'meadow.example', '123456', NOW, 'America/Los_Angeles');
    expect(utc.minutes[12 * 60]).toBe(3);
    expect(shifted.minutes[5 * 60]).toBe(3);
    expect(shifted.sameDayLastWeek?.[5 * 60]).toBe(6);
  });

  it('preserves the previous day at midnight and splits an overlapping window across dates', async () => {
    const midnight = Date.parse('2026-07-30T00:00:00Z');
    await saveGa4Reading(env.STORE, '123456', reading(midnight + 60_000, 4));
    const day = await readRealtimeDay(env.STORE, 'meadow.example', '123456', midnight + 60_000, 'UTC');
    expect(day.date).toBe('2026-07-30');
    expect(day.minutes.slice(0, 3)).toEqual([4, 4, null]);
    expect(day.minutes.at(-1)).toBeNull();
  });

  it.each([['2026-03-08T20:00:00Z', 1380], ['2026-11-01T20:00:00Z', 1500]])('uses the actual local day length at %s', async (iso, minutes) => {
    const day = await readRealtimeDay(env.STORE, 'meadow.example', '123456', Date.parse(iso), 'America/Los_Angeles');
    expect(day.minutes).toHaveLength(minutes);
    expect(day.sameDayLastWeek).toHaveLength(minutes);
    expect(day.sameDayLastWeek?.every(value => value === null)).toBe(true);
  });
});

describe('old minute readings', () => {
  const DAY = 86_400_000;
  /** A reading a minute for `days` days up to NOW, each minute's count its own. */
  const history = (asset: string, days: number) => pgExecute(`INSERT INTO noticeos.realtime_traffic_readings
    (workspace_id, asset_id, property_ref, observed_at, active_users_five_minutes, active_users_thirty_minutes, minutes)
    SELECT a.workspace_id, a.asset_id, '123456', at, 7, 26,
      (SELECT jsonb_agg((extract(epoch FROM at)::bigint / 60 - 29 + i) % 997 ORDER BY i) FROM generate_series(0, 29) i)
      FROM noticeos.assets a, generate_series($2::timestamptz - make_interval(days => $3::int) + interval '1 minute', $2::timestamptz, interval '1 minute') at
     WHERE a.asset_id = $1`, [asset, new Date(NOW).toISOString(), days]);
  const stored = (asset: string) => storedCount('SELECT count(*)::int AS n FROM noticeos.realtime_traffic_readings WHERE asset_id=$1', [asset]);

  it('leaves nine of thirty days, and both lines of the Today chart as they were', async () => {
    expect(await history('meadow.example', 30)).toBe(30 * 1_440);
    // The first and last zones to start a day, and a day's first and last minutes.
    const charts = () => Promise.all([
      ...['UTC', 'America/Los_Angeles', 'Pacific/Kiritimati', 'Pacific/Pago_Pago'].map(zone => ({ zone, at: NOW })),
      { zone: 'UTC', at: Date.parse('2026-07-29T00:00:00Z') },
      { zone: 'America/Los_Angeles', at: Date.parse('2026-07-29T06:59:00Z') },
    ].map(({ zone, at }) => readRealtimeDay(env.STORE, 'meadow.example', '123456', at, zone)));
    const before = await charts();
    for (const day of before) expect(day.sameDayLastWeek?.every(value => value !== null)).toBe(true);
    expect(before[0]!.minutes[11 * 60]).toEqual(expect.any(Number));

    // A long history leaves in bounded batches, the job's later runs taking the rest.
    const batches: number[] = [];
    for (let gone = 1; gone > 0 && batches.length < 40;) batches.push(gone = await sweepGa4Readings(env.STORE, NOW));
    expect(Math.max(...batches)).toBe(REALTIME_SWEEP_ROWS);
    expect(batches.at(-1)).toBe(0);
    const [left] = await pgRows<{ n: number; old: number }>(`SELECT count(*)::int AS n, count(*) FILTER (WHERE observed_at < $1::timestamptz)::int AS old
      FROM noticeos.realtime_traffic_readings`, [new Date(NOW - REALTIME_KEEP_MS).toISOString()]);
    // The reading exactly nine days old stays.
    expect(left).toEqual({ n: 9 * 1_440 + 1, old: 0 });
    expect(await charts()).toEqual(before);
  });

  it('takes from every site in one sweep, also from one nothing reads any more', async () => {
    await history('meadow.example', 1);
    await saveGa4Reading(env.STORE, '123456', reading(NOW - 10 * DAY));
    await saveGa4Reading(env.STORE, 'former-property', { ...reading(NOW - 40 * DAY), asset: 'northwind.example' });
    expect(await sweepGa4Readings(env.STORE, NOW)).toBe(2);
    expect(await stored('meadow.example')).toBe(1_440);
    expect(await stored('northwind.example')).toBe(0);
  });
});

describe('realtime quota backoff', () => {
  const scarce = (at: number, remaining: number): Reading => ({ ...reading(at), quota: {
    core: null, realtime: { tokensPerDay: { consumed: 8, remaining }, tokensPerHour: null },
  } });
  it.each([[199_000, 60_000], [30_000, 300_000], [5_000, 900_000], [0, 3_600_000]])('waits %sms at %s daily tokens remaining', (remaining, delay) => {
    expect(realtimeReadDue(scarce(NOW, remaining), NOW + delay - 1)).toBe(false);
    expect(realtimeReadDue(scarce(NOW, remaining), NOW + delay)).toBe(true);
  });
  it('resumes at the daily reset without waiting out the former scarcity delay', () => {
    const at = Date.parse('2026-07-29T07:59:00Z');
    expect(realtimeReadDue(scarce(at, 0), Date.parse('2026-07-29T08:00:00Z'))).toBe(true);
  });
});
