import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { fireScheduledTrigger } from './ingest-door.mjs';
import { catchupOutcome, readJobRuns, retryOutcome, runRecordedLane } from './job-runs.mjs';

import { hostLanes } from './os-up.mjs';
import { createScheduledJobRunner } from './scheduled-job-runner.mjs';
import { SCHEDULED_JOBS } from './scheduled-jobs.mjs';
import { CONFIG } from './runner/config.mjs';
import {
  HOST_CATCHUP_LANES,
  STARTUP_CATCHUP_POLICIES,
  readCrons,
  rebuildReports,
  retryFailedFiring,
  runWorkerLane,
  scheduledUrl,
  startupCatchupPlan,
  stopScheduler,
  trackTimer,
  waitForRuntime,
} from './runner/scheduler.mjs';

// scripts/runner/scheduler.mjs: when the lanes fire. It is
// handed the coordinator's lane table and never imports a lane itself. Nothing
// here arms the real scheduler: that reads the store through the live door.

const LOCAL_JOBS = SCHEDULED_JOBS.filter((job) => job.local).map((job) => job.id).sort();

test('the startup catch-up pays exactly four host lanes, each looked up by its job id', () => {
  assert.deepEqual(HOST_CATCHUP_LANES, ['panel-review', 'panel-refresh', 'backup']);
  for (const lane of HOST_CATCHUP_LANES) {
    assert.ok(LOCAL_JOBS.includes(lane), `${lane} is not a local scheduled job`);
    const policy = STARTUP_CATCHUP_POLICIES.find((candidate) => candidate.kind === lane);
    assert.equal(policy.job, lane, 'the record names the lane by its job id');
  }
});

test("the coordinator's lane table has one body for every local job, and nothing else", () => {
  const lanes = hostLanes({ running: false, ready: false });
  assert.deepEqual(Object.keys(lanes).sort(), LOCAL_JOBS);
  for (const [id, lane] of Object.entries(lanes)) {
    assert.equal(typeof lane.run, 'function', `${id} has no body`);
    if (lane.outcomeOf !== undefined) assert.equal(typeof lane.outcomeOf, 'function', `${id}'s outcome reader`);
  }
  // The task service lane records its check as the check says, skip included.
  const skipped = { outcome: 'skipped', detail: 'no task service is connected' };
  assert.deepEqual(lanes['beads-hub'].outcomeOf(skipped), skipped);
});

test('every cron the ingest declares is a scheduled job the runner knows', async () => {
  const known = new Set(SCHEDULED_JOBS.filter((job) => !job.local).map((job) => job.cron));
  const crons = await readCrons();
  assert.ok(crons.length > 0, 'workers/ingest/wrangler.jsonc names no crons');
  for (const cron of crons) assert.ok(known.has(cron), `"${cron}" fires nothing the runner schedules`);
});

test('a cron fires at the pinned ingest door', () => {
  const url = new URL(scheduledUrl('0 * * * *'));
  assert.equal(url.host, `127.0.0.1:${CONFIG.ingestPort}`);
  assert.equal(url.searchParams.get('cron'), '0 * * * *');
});

test('the catch-up plan is the shared rule with this host’s lanes among the policies', () => {
  const plan = startupCatchupPlan([], [], Date.parse('2026-09-24T12:00:00Z'));
  assert.ok(Array.isArray(plan.due) && Array.isArray(plan.excluded));
});

test('waiting for the runtime answers at once when it is up, and gives up when it is not', async () => {
  assert.equal(await waitForRuntime({ running: true, ready: true }, 1_000), true);
  const started = Date.now();
  assert.equal(await waitForRuntime({ running: true, ready: false }, 150), false);
  // Gave up rather than hung; generous for a loaded runner (issue #12).
  assert.ok(Date.now() - started < 5_000);
});

test('a tracked interval never fires after the scheduler stops', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  let fired = 0;
  trackTimer(setInterval(() => (fired += 1), 20));
  stopScheduler();
  t.mock.timers.tick(80);
  assert.equal(fired, 0);
});

test('a failed weekly DataForSEO firing is fired once more ten minutes later, and both firings are recorded', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scheduler-retry-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'job-runs.jsonl');
  const job = 'cron 45 12 * * 1';
  // The door answers 500 while the app restarts, then the sweep runs.
  const answers = [{ outcome: 'failed', detail: 'HTTP 500' }, { outcome: 'ran', detail: 'HTTP 200' }];
  const record = { file, emit: () => {}, ship: async () => {} };
  const fire = (outcomeOf) => runRecordedLane(job, async () => answers.shift(), outcomeOf, record);

  const scheduled = [];
  let retried = null;
  const first = await fire((fired) => fired);
  retryFailedFiring(job, first, {
    retry: () => (retried = fire(retryOutcome((fired) => fired))),
    schedule: (fn, ms) => { scheduled.push({ fn, ms }); return setTimeout(() => {}, 0); },
  });
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 10 * 60_000);
  scheduled[0].fn();
  await retried;

  const records = await readJobRuns(file);
  assert.deepEqual(records.map((entry) => entry.outcome), ['failed', 'ran']);
  assert.match(records[1].detail, /^retry after a failed firing/);
});

test('a weekly collection the runner was stopped in is owed at the next start, until one firing gets to its end', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scheduler-stop-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const expression = '45 12 * * 1', job = 'cron 45 12 * * 1', due = '2026-12-28T12:45:00.000Z', file = path.join(dir, 'job-runs.jsonl');
  const fired = [];
  let clock = Date.parse(due);
  /** One firing at the app's door, which a stopped runner gives up while it waits. */
  const fire = (item, stop) => runRecordedLane(job, () => fireScheduledTrigger('http://127.0.0.1:1', expression, {
    dueAt: item?.scheduledAt, shutdownSignal: stop?.signal,
    fetchImpl: (url, { signal } = {}) => {
      fired.push(new URL(url).searchParams.get('due'));
      if (!stop) return Promise.resolve(Response.json({ outcome: 'ran' }));
      queueMicrotask(() => stop.abort());
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    },
  }), item ? catchupOutcome((result) => result, item.scheduledAt) : (result) => result, { file, emit: () => {}, ship: async () => {}, now: () => clock });
  const owed = async (at) => {
    clock = Date.parse(at);
    return startupCatchupPlan([expression], await readJobRuns(file, clock), clock).due.filter((item) => item.job === job);
  };

  await fire(undefined, new AbortController());
  const [first] = await owed('2026-12-28T15:48:00Z');
  assert.equal(first.scheduledAt, due);
  // The runner is stopped again while it catches up.
  await fire(first, new AbortController());
  const [second] = await owed('2026-12-29T09:00:00Z');
  assert.equal(second.scheduledAt, due);
  await fire(second);
  assert.deepEqual(await owed('2026-12-29T09:30:00Z'), []);
  assert.deepEqual(fired, [null, due, due]);
  // One that found the app not ready, or no runner at all, is owed too.
  for (const detail of ['ingest down/restarting', 'shutting down']) {
    clock = Date.parse(due);
    await fs.rm(file);
    await runRecordedLane(job, async () => ({ outcome: 'skipped', detail }), (result) => result, { file, emit: () => {}, ship: async () => {}, now: () => clock });
    assert.equal((await owed('2026-12-28T15:48:00Z')).length, 1, detail);
  }
  await fs.rm(file);
  assert.equal((await owed('2026-12-28T15:48:00Z')).length, 1);
});

test('a weekly collection that a reload cut off or kept from starting is fired once more, for the same due time', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-28T23:55:00Z') });
  for (const detail of ['interrupted: server reloading', 'ingest down/restarting']) {
    const scheduled = [], retried = [];
    await runWorkerLane({ id: 'dataforseo', cron: '45 12 * * 1' }, {}, false, {
      fire: async () => ({ outcome: 'skipped', detail }), record: async (_name, fn) => fn(), retry: (dueAt) => retried.push(dueAt),
      scheduleRetry: (name, result, options) => retryFailedFiring(name, result, { ...options, schedule: (work, ms) => scheduled.push({ work, ms }) }),
    });
    assert.deepEqual(scheduled.map(({ ms }) => ms), [10 * 60_000], detail);
    t.mock.timers.setTime(Date.parse('2026-12-29T00:05:00Z'));
    scheduled[0].work();
    assert.deepEqual(retried, ['2026-12-28T23:55:00.000Z']);
    t.mock.timers.setTime(Date.parse('2026-12-28T23:55:00Z'));
  }
});

test('only a failed firing of a lane that earns a retry schedules one', () => {
  const schedule = () => assert.fail('nothing should be scheduled');
  assert.equal(retryFailedFiring('cron 45 12 * * 1', { outcome: 'ran' }, { retry: () => {}, schedule }), null);
  assert.equal(retryFailedFiring('cron 45 12 * * 1', { outcome: 'skipped', detail: 'shutting down' }, { retry: () => {}, schedule }), null);
  assert.equal(retryFailedFiring('cron 45 12 * * 1', null, { retry: () => {}, schedule }), null);
  // A daily lane's failure waits for its next regular tick.
  assert.equal(retryFailedFiring('cron 15 12 * * *', { outcome: 'failed' }, { retry: () => {}, schedule }), null);
});


test('a search collection that ends after the daily reports were built builds them once more that day', async (t) => {
  const collection = SCHEDULED_JOBS.find((job) => job.id === 'dataforseo').cron, built = [];
  const next = { at: '2026-12-29T13:10:00.000Z' };
  let overrides = null;
  const scheduler = createScheduledJobRunner({
    jobs: SCHEDULED_JOBS.filter((job) => job.id === 'panel-refresh'),
    run: async (job) => { built.push(job.id); },
    read: async () => overrides,
    createTimer: () => ({ stop() {}, nextRun: () => new Date(next.at) }),
  });
  t.after(() => scheduler.stop());
  const end = (outcome, at, expr = collection) => rebuildReports(scheduler, expr, { outcome }, Date.parse(at));
  await scheduler.refresh();
  assert.deepEqual(await end('ran', '2026-12-28T17:50:00Z'), { status: 'ran', result: undefined });
  // Some sites may be collected although the firing as a whole failed.
  await end('failed', '2026-12-28T17:50:00Z');
  assert.deepEqual(built, ['panel-refresh', 'panel-refresh']);
  assert.equal(end('skipped', '2026-12-28T17:50:00Z'), null);
  assert.equal(end('ran', '2026-12-28T17:50:00Z', '15 12 * * *'), null);
  // The day's own build is minutes away.
  next.at = '2026-12-28T13:10:00.000Z';
  assert.equal(end('ran', '2026-12-28T12:58:00Z'), null);
  overrides = { 'panel-refresh': { enabled: false, cron: '10 13 * * *' } };
  await scheduler.refresh();
  assert.equal(end('ran', '2026-12-28T17:50:00Z'), null);
  assert.equal(rebuildReports(null, collection, { outcome: 'ran' }), null);
  assert.equal(built.length, 2);
});

test('worker manual requests pass their trigger, record once and never schedule an automatic retry', async () => {
  const job = SCHEDULED_JOBS.find(job => job.id === 'dataforseo');
  const calls = [], retries = [];
  const result = await runWorkerLane(job, {}, true, {
    fire: async (cron, runtime, trigger) => { calls.push({ cron, trigger }); return { outcome: 'failed' }; },
    record: async (name, run, outcomeOf, deps) => {
      assert.equal(name, `cron ${job.cron}`);
      assert.deepEqual(deps.trigger, { kind: 'manual' });
      return outcomeOf(await run());
    },
    scheduleRetry: (...args) => retries.push(args),
  });
  assert.equal(result.outcome, 'failed');
  assert.deepEqual(calls, [{ cron: job.cron, trigger: 'manual' }]);
  assert.deepEqual(retries, []);
});

test('scheduled worker requests retain their automatic failure retry', async () => {
  const job = SCHEDULED_JOBS.find(job => job.id === 'dataforseo');
  let retries = 0;
  await runWorkerLane(job, {}, false, {
    fire: async (_cron, _runtime, trigger) => { assert.equal(trigger, undefined); return { outcome: 'failed' }; },
    record: async (_name, run, outcomeOf, deps) => { assert.deepEqual(deps, {}); return outcomeOf(await run()); },
    scheduleRetry: () => { retries++; },
  });
  assert.equal(retries, 1);
});


test('a manual firing does not satisfy a missed scheduled obligation', () => {
  const now = Date.parse('2026-11-06T12:30:00Z');
  const policy = { job: 'backup', expression: '0 4 * * *', kind: 'backup', maxAgeMs: 36 * 3_600_000 };
  const plan = startupCatchupPlan([], [{ job: 'backup', at: '2026-11-06T10:00:00Z', outcome: 'ran', trigger: 'manual' }], now, [policy]);
  assert.equal(plan.due.length, 1);
  assert.equal(plan.due[0].job, 'backup');
});

test('a held worker manual request returns the recorded skip instead of a false failure', async () => {
  const job = SCHEDULED_JOBS.find(job => job.id === 'freshness');
  const result = await runWorkerLane(job, {}, true, {
    record: async (_name, _run, _outcome, deps) => { deps.onRecord({ outcome: 'skipped' }); return Symbol('held'); },
    fire: async () => { throw new Error('Held execution must not run'); },
  });
  assert.deepEqual(result, { outcome: 'skipped' });
});
