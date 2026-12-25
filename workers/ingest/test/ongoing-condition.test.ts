// The lifecycle every ongoing condition shares, through its one interface: what
// the store holds after each observation, and what two observers at once leave.
// Each detector's own decisions are tested beside it (pull, hygiene, egress and
// ga4-quota).

import { env } from 'cloudflare:test';
import { javascriptInstant, type Transaction } from '@noticeos/postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type Observation, type OngoingCondition, observeCondition, priorCount, readCondition } from '../src/ongoing-condition.js';
import { PULL_FAILED_RULE_ID, runPullAdapter } from '../src/pull.js';
import { flagRows, insertFlag, pgExecute, pgRows, reset } from './helpers.js';

beforeEach(reset);

const CONDITION: OngoingCondition = { asset: 'meadow.example', ruleId: 'test-condition' };
const NIGHT = ['2026-07-01T02:00:00.000Z', '2026-07-02T02:00:00.000Z', '2026-07-03T02:00:00.000Z', '2026-07-04T02:00:00.000Z'] as const;

/** One observation that still holds, counting on from what is open. */
const firing = (cause = 'down', severity: 'warn' | 'error' = 'warn') =>
  (prior: Readonly<Record<string, unknown>>): Observation =>
    ({ state: 'firing', severity, message: `it is ${cause}`, inputs: { cause, nights: priorCount(prior, 'nights') + 1 } });
const clear = (): Observation => ({ state: 'clear' });
const unknown = (): Observation => ({ state: 'unknown' });

/** Every alert, the first raised first, with how many readings it kept. */
async function alerts(ruleId = CONDITION.ruleId) {
  const readings = new Map((await pgRows<{ id: number; n: number }>(
    `SELECT f.flag_number::int AS id, count(*)::int AS n FROM noticeos.flag_evidence e
       JOIN noticeos.flags f ON f.workspace_id = e.workspace_id AND f.flag_id = e.flag_id GROUP BY f.flag_number`,
  )).map((row) => [row.id, row.n]));
  return (await flagRows('rule_id = $1', [ruleId])).map((row) => ({
    firedAt: row.fired_at, resolvedAt: row.resolved_at, severity: row.severity, metric: row.metric,
    message: row.message, inputs: JSON.parse(row.rule_inputs ?? 'null') as unknown,
    disposition: row.disposition, readings: readings.get(row.id) ?? 0,
  }));
}

describe('an ongoing condition', () => {
  it('raises one alert at onset, then lets it speak for the newest observation', async () => {
    expect(await observeCondition(env, CONDITION, NIGHT[0], firing('slow'))).toEqual({ fired: 1, refreshed: 0, resolved: 0 });
    const onset = { firedAt: NIGHT[0], resolvedAt: null, severity: 'warn', metric: null, message: 'it is slow', inputs: { cause: 'slow', nights: 1 }, disposition: null, readings: 0 };
    expect(await alerts()).toEqual([onset]);

    expect(await observeCondition(env, CONDITION, NIGHT[1], firing('down', 'error'))).toEqual({ fired: 0, refreshed: 1, resolved: 0 });
    expect(await alerts()).toEqual([{ ...onset, severity: 'error', message: 'it is down', inputs: { cause: 'down', nights: 2 }, readings: 1 }]);
    expect(await readCondition(env, CONDITION)).toEqual({ cause: 'down', nights: 2 });
  });

  it('keeps the onset as a reading too, each at its own instant, when the condition asks for every one', async () => {
    const every = { ...CONDITION, keepsEveryReading: true };
    for (const at of [NIGHT[0], NIGHT[1], NIGHT[1]]) await observeCondition(env, every, at, firing());
    const observed = await pgRows<{ at: string }>('SELECT observed_at AS at FROM noticeos.flag_evidence ORDER BY observed_at');
    expect(observed.map((row) => javascriptInstant(row.at))).toEqual([NIGHT[0], NIGHT[1]]);
  });

  it.each(['ack', 'snooze', 'tune'])('stays one alert after the operator chose %s, and recovery still closes it', async (disposition) => {
    await observeCondition(env, CONDITION, NIGHT[0], firing());
    await pgExecute(
      `UPDATE noticeos.flags SET disposition = $1, disposition_at = $2::timestamptz, snooze_until = $3::timestamptz WHERE rule_id = $4`,
      [disposition, NIGHT[0], disposition === 'snooze' ? '2026-08-01T00:00:00.000Z' : null, CONDITION.ruleId],
    );
    expect(await observeCondition(env, CONDITION, NIGHT[1], firing())).toMatchObject({ fired: 0, refreshed: 1 });
    expect(await alerts()).toMatchObject([{ firedAt: NIGHT[0], resolvedAt: null, disposition, inputs: { nights: 2 } }]);

    expect(await observeCondition(env, CONDITION, NIGHT[2], clear)).toMatchObject({ resolved: 1 });
    expect(await alerts()).toMatchObject([{ resolvedAt: NIGHT[2], disposition }]);
  });

  it('raises again when the operator resolved it and it still holds', async () => {
    await observeCondition(env, CONDITION, NIGHT[0], firing());
    await pgExecute('UPDATE noticeos.flags SET resolved_at = $1::timestamptz WHERE rule_id = $2', [NIGHT[0], CONDITION.ruleId]);
    expect(await observeCondition(env, CONDITION, NIGHT[1], firing())).toMatchObject({ fired: 1, refreshed: 0 });
    expect(await alerts()).toMatchObject([{ resolvedAt: NIGHT[0] }, { firedAt: NIGHT[1], resolvedAt: null, inputs: { nights: 1 } }]);
  });

  it('closes on recovery, and a relapse is a new alert that starts over', async () => {
    expect(await observeCondition(env, CONDITION, NIGHT[0], clear)).toEqual({ fired: 0, refreshed: 0, resolved: 0 });
    await observeCondition(env, CONDITION, NIGHT[0], firing());
    await observeCondition(env, CONDITION, NIGHT[1], firing());
    expect(await observeCondition(env, CONDITION, NIGHT[2], clear)).toEqual({ fired: 0, refreshed: 0, resolved: 1 });
    expect(await readCondition(env, CONDITION)).toBeNull();

    expect(await observeCondition(env, CONDITION, NIGHT[3], firing())).toMatchObject({ fired: 1 });
    expect(await alerts()).toMatchObject([
      { firedAt: NIGHT[0], resolvedAt: NIGHT[2], inputs: { nights: 2 }, readings: 1 },
      { firedAt: NIGHT[3], resolvedAt: null, inputs: { nights: 1 }, readings: 0 },
    ]);
  });

  it('leaves open an alert raised after the recovery, until a newer recovery', async () => {
    // Two runs overlap: the later one failed, and the earlier one finished last.
    const at = (time: string) => `2026-07-01T${time}:00.000Z`;
    await observeCondition(env, CONDITION, at('10:05'), firing());
    expect(await observeCondition(env, CONDITION, at('10:00'), clear)).toEqual({ fired: 0, refreshed: 0, resolved: 0 });
    expect(await alerts()).toMatchObject([{ firedAt: at('10:05'), resolvedAt: null }]);
    expect(await observeCondition(env, CONDITION, at('10:10'), clear)).toMatchObject({ resolved: 1 });
    expect(await alerts()).toMatchObject([{ firedAt: at('10:05'), resolvedAt: at('10:10') }]);
  });

  it('leaves open an alert whose newest reading is newer than the recovery, when each reading keeps its instant', async () => {
    const every = { ...CONDITION, keepsEveryReading: true };
    await observeCondition(env, every, NIGHT[0], firing());
    await observeCondition(env, every, NIGHT[2], firing());
    expect(await observeCondition(env, every, NIGHT[1], clear)).toMatchObject({ resolved: 0 });
    expect(await alerts()).toMatchObject([{ firedAt: NIGHT[0], resolvedAt: null, readings: 2 }]);
    expect(await observeCondition(env, every, NIGHT[3], clear)).toMatchObject({ resolved: 1 });
    expect(await alerts()).toMatchObject([{ firedAt: NIGHT[0], resolvedAt: NIGHT[3] }]);
  });

  it('leaves open an alert that a newer run refreshed, when the store dates its readings', async () => {
    const at = (time: string) => `2026-07-01T${time}:00.000Z`;
    const dated = { ...CONDITION, runInstant: 'seenAt' };
    const seen = (time: string) => (): Observation =>
      ({ state: 'firing', severity: 'warn', message: 'it is down', inputs: { seenAt: at(time) } });
    await observeCondition(env, dated, at('10:00'), seen('10:00'));
    await observeCondition(env, dated, at('10:05'), seen('10:05'));
    expect(await observeCondition(env, dated, at('10:03'), clear)).toMatchObject({ resolved: 0 });
    expect(await alerts()).toMatchObject([{ firedAt: at('10:00'), resolvedAt: null, readings: 1 }]);
    // The run that refreshed it may still close it: the store's stamp on the
    // reading is later than the run, and is not what counts.
    expect(await observeCondition(env, dated, at('10:05'), clear)).toMatchObject({ resolved: 1 });
    expect(await alerts()).toMatchObject([{ resolvedAt: at('10:05') }]);

    await observeCondition(env, dated, at('11:00'), seen('11:00'));
    await observeCondition(env, dated, at('11:05'), seen('11:05'));
    expect(await observeCondition(env, dated, at('11:10'), clear)).toMatchObject({ resolved: 1 });
  });

  it('changes nothing on an unknown observation, or one that does not apply', async () => {
    const unchanged = { fired: 0, refreshed: 0, resolved: 0 };
    const refuse = async () => false;
    expect(await observeCondition(env, CONDITION, NIGHT[0], unknown)).toEqual(unchanged);
    expect(await observeCondition(env, CONDITION, NIGHT[0], firing(), refuse)).toEqual(unchanged);
    expect(await alerts()).toEqual([]);

    await observeCondition(env, CONDITION, NIGHT[0], firing());
    const before = await alerts();
    expect(await observeCondition(env, CONDITION, NIGHT[1], unknown)).toEqual(unchanged);
    expect(await observeCondition(env, CONDITION, NIGHT[1], firing(), refuse)).toEqual(unchanged);
    expect(await observeCondition(env, CONDITION, NIGHT[1], clear, refuse)).toEqual(unchanged);
    expect(await alerts()).toEqual(before);
  });

  it('keeps one condition per metric only when the condition names one', async () => {
    const page = (metric: string) => ({ ...CONDITION, metric });
    await observeCondition(env, page('/a'), NIGHT[0], firing());
    expect(await observeCondition(env, page('/b'), NIGHT[0], firing())).toMatchObject({ fired: 1 });
    expect(await observeCondition(env, page('/a'), NIGHT[1], clear)).toMatchObject({ resolved: 1 });
    expect(await alerts()).toMatchObject([{ metric: '/a', resolvedAt: NIGHT[1] }, { metric: '/b', resolvedAt: null }]);

    const rule = { ...CONDITION, ruleId: 'test-rule-wide' };
    const filed = (metric: string) => (): Observation => ({ state: 'firing', severity: 'warn', message: 'low', inputs: {}, metric });
    await observeCondition(env, rule, NIGHT[0], filed('daily'));
    expect(await observeCondition(env, rule, NIGHT[1], filed('hourly'))).toMatchObject({ fired: 0, refreshed: 1 });
    expect(await alerts(rule.ruleId)).toMatchObject([{ metric: 'daily' }]);
  });

  it.each(['[1,2]', '"text"', 'null'])('reads an open alert whose stored inputs are %s as carrying nothing forward', async (ruleInputs) => {
    await insertFlag({ asset: CONDITION.asset, firedAt: NIGHT[0], severity: 'warn', kind: 'anomaly', ruleId: CONDITION.ruleId, ruleInputs });
    expect(await readCondition(env, CONDITION)).toEqual({});
    expect(await observeCondition(env, CONDITION, NIGHT[1], firing())).toMatchObject({ fired: 0, refreshed: 1 });
    expect(await alerts()).toMatchObject([{ inputs: { nights: 1 } }]);
  });
});

describe('a condition two transactions reach at once', () => {
  /** An env whose first write stops, holding every lock it took, until
   * `release`: before the first statement matching `before`, or else between
   * its work and its commit. An error given to `release` rolls it back. */
  function holdFirstWrite(before?: RegExp) {
    const store = env.STORE;
    let holding!: () => void;
    const held = new Promise<void>((resolve) => { holding = resolve; });
    let release!: (error?: Error) => void;
    const gate = new Promise<void>((resolve, reject) => { release = (error) => (error ? reject(error) : resolve()); });
    let first = true;
    const write = <T>(work: (tx: Transaction) => Promise<T>): Promise<T> => {
      if (!first) return store.write(work);
      first = false;
      const stop = () => { holding(); return gate; };
      return store.write(async (tx) => {
        if (before) {
          return work({ ...tx, query: async (sql, params) => {
            if (before.test(sql)) await stop();
            return tx.query(sql, params);
          } });
        }
        const result = await work(tx);
        await stop();
        return result;
      });
    };
    return { env: { ...env, STORE: { ...store, write } }, held, release };
  }

  /** Settles once a transaction on this store is waiting for another's lock. */
  const someoneWaits = () => vi.waitFor(async () => {
    const [row] = await pgRows<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    expect(row?.n).toBe(1);
  }, { timeout: 10_000, interval: 20 });

  /** `first` up to where it stops, then `second` up to the lock `first` holds,
   * then both to their end; what each came to. */
  async function race<T>(
    first: (held: IngestEnv) => Promise<T>,
    second: () => Promise<T>,
    { failFirst, stopBefore }: { failFirst?: Error; stopBefore?: RegExp } = {},
  ): Promise<PromiseSettledResult<T>[]> {
    const { env: holder, held, release } = holdFirstWrite(stopBefore);
    const running = [first(holder)];
    try {
      await held;
      running.push(second());
      await someoneWaits();
    } finally {
      release(failFirst);
      await Promise.allSettled(running);
    }
    return Promise.allSettled(running);
  }

  const observe = (observation: (prior: Readonly<Record<string, unknown>>) => Observation, at: string) =>
    (on: IngestEnv = env) => observeCondition(on, CONDITION, at, observation);

  it('raises one alert: the second waits, then counts on from the first', async () => {
    expect(await race(observe(firing(), NIGHT[0]), () => observe(firing(), NIGHT[1])())).toMatchObject([
      { value: { fired: 1, refreshed: 0 } },
      { value: { fired: 0, refreshed: 1 } },
    ]);
    expect(await alerts()).toMatchObject([{ firedAt: NIGHT[0], inputs: { nights: 2 }, readings: 1 }]);
  });

  it('closes an onset the recovery had to wait for', async () => {
    expect(await race(observe(firing(), NIGHT[0]), () => observe(clear, NIGHT[1])())).toMatchObject([
      { value: { fired: 1 } },
      { value: { resolved: 1 } },
    ]);
    expect(await alerts()).toMatchObject([{ firedAt: NIGHT[0], resolvedAt: NIGHT[1] }]);
  });

  it('leaves nothing of one that failed, and the waiting one raises the onset', async () => {
    expect(await race(observe(firing(), NIGHT[0]), () => observe(firing(), NIGHT[1])(), { failFirst: new Error('connection lost') })).toMatchObject([
      { status: 'rejected', reason: { message: 'connection lost' } },
      { value: { fired: 1, refreshed: 0 } },
    ]);
    expect(await alerts()).toMatchObject([{ firedAt: NIGHT[1], inputs: { nights: 1 } }]);
  });

  /** The operator's Resolve, as the Tower writes it; how many it closed. */
  const resolve = (on: IngestEnv = env) => on.STORE.write((tx) => tx.execute(
    `UPDATE noticeos.flags SET resolved_at = $1::timestamptz WHERE rule_id = $2 AND resolved_at IS NULL`, [NIGHT[2], CONDITION.ruleId]));

  it('keeps the reading of a run the operator resolves beside', async () => {
    await observeCondition(env, CONDITION, NIGHT[0], firing());
    const ran = await race<unknown>(observe(firing('worse'), NIGHT[1]), () => resolve(), { stopBefore: /INSERT INTO noticeos\.flag_evidence/u });
    expect(ran).toMatchObject([{ value: { fired: 0, refreshed: 1 } }, { value: 1 }]);
    expect(await alerts()).toMatchObject([{ resolvedAt: NIGHT[2], inputs: { cause: 'worse', nights: 2 }, readings: 1 }]);
  });

  it('raises again after a Resolve it had to wait for', async () => {
    await observeCondition(env, CONDITION, NIGHT[0], firing());
    const ran = await race<unknown>((held) => resolve(held), () => observe(firing(), NIGHT[3])());
    expect(ran).toMatchObject([{ value: 1 }, { value: { fired: 1, refreshed: 0 } }]);
    expect(await alerts()).toMatchObject([
      { resolvedAt: NIGHT[2], inputs: { nights: 1 }, readings: 0 },
      { firedAt: NIGHT[3], resolvedAt: null, inputs: { nights: 1 } },
    ]);
  });

  it('never holds up another condition already open', async () => {
    // Raising is left out: every new alert takes the workspace's next number.
    const others = [{ ...CONDITION, asset: 'northwind.example' }, { ...CONDITION, ruleId: 'test-other' }, { ...CONDITION, metric: '/a' }];
    for (const other of others) await observeCondition(env, other, NIGHT[0], firing());
    const { env: holder, held, release } = holdFirstWrite();
    const first = observeCondition(holder, { ...CONDITION, metric: '/b' }, NIGHT[0], firing());
    try {
      await held;
      for (const other of others) {
        expect(await observeCondition(env, other, NIGHT[1], firing())).toMatchObject({ refreshed: 1 });
        expect(await observeCondition(env, other, NIGHT[2], clear)).toMatchObject({ resolved: 1 });
      }
    } finally {
      release();
      await first;
    }
  });

  it('counts both of two failing pulls on one alert', async () => {
    const pull = (on: IngestEnv, nowMs: number) => runPullAdapter(on, {
      entries: [{ asset: CONDITION.asset, url: 'https://meadow.example/overview', enabled: true, format: 'envelope' }],
      nowMs,
      fetchImpl: async () => new Response('down', { status: 503 }),
    });
    const ran = await race((held) => pull(held, Date.parse(NIGHT[0])), () => pull(env, Date.parse(NIGHT[1])));
    expect(ran).toMatchObject([
      { value: { outcomes: [{ ok: false, fired: 1, refreshed: 0 }] } },
      { value: { outcomes: [{ ok: false, fired: 0, refreshed: 1 }] } },
    ]);
    expect(await alerts(PULL_FAILED_RULE_ID)).toMatchObject([{ firedAt: NIGHT[0], inputs: { failureCount: 2 }, readings: 2 }]);
  });
});
