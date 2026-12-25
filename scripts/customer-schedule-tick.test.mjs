import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { customerScheduleClock, scheduleWarning } from './customer-schedule-tick.mjs';

test('quiet minutes do no database work and the latest due window is fair across workspaces', async () => {
  const hour = Date.parse('2026-11-17T10:00:00Z');
  let now = hour - 60_000, plans = 0;
  const runs = [], errors = [];
  const clock = customerScheduleClock({ workspaces: ['large', 'small', 'idle'], now: () => now,
    async read(binding) {
      plans++;
      return binding === 'idle' ? [] : [{ job: 'counters', schedule: { enabled: true, cron: '0 * * * *' },
        assets: binding === 'large' ? ['one', 'two', 'three'] : ['only'] }];
    },
    async run(call) { runs.push(call); if (call.asset === 'two') throw new Error('Refused key sk_live_fixture for two.example.com'); },
    warn: failure => errors.push(failure),
  });
  await clock.tick();
  assert.equal(plans, 3);
  assert.equal(runs.length, 0);
  now = hour;
  await Promise.all([clock.tick(), clock.tick()]);
  await clock.whenIdle();
  assert.deepEqual(runs.map(call => call.asset), ['one', 'only', 'two', 'three']);
  assert.ok(runs.every(call => call.scheduledAt === '2026-11-17T10:00:00.000Z'));
  // The warning names the step and the job, and nothing from the error itself.
  assert.deepEqual(errors, [{ step: 'run', job: 'counters' }]);
  assert.match(scheduleWarning(errors[0]), /job counters did not finish/u);
  const reads = plans;
  for (let minute = 1; minute < 60; minute++) { now = hour + minute * 60_000; await clock.tick(); }
  assert.equal(plans, reads);
  assert.equal(runs.length, 4);
  now = hour + 3 * 3_600_000 + 120_000;
  await clock.tick();
  await clock.whenIdle();
  assert.equal(runs.length, 8);
  assert.equal(runs.at(-1).scheduledAt, '2026-11-17T13:00:00.000Z');
  await clock.close();
  now += 3_600_000;
  await clock.tick();
  assert.equal(runs.length, 8);
});

test('a slow tenant leaves a worker available to another tenant on the next tick', async () => {
  const first = Date.parse('2026-11-17T10:00:00Z');
  let now = first, release;
  const blocked = new Promise(resolve => { release = resolve; });
  let secondFinished;
  const second = new Promise(resolve => { secondFinished = resolve; });
  const seen = [];
  const clock = customerScheduleClock({ workspaces: ['backlog', 'short', 'later'], now: () => now,
    read: async tenant => [{ job: 'counters', schedule: { cron: tenant === 'later' ? '1 * * * *' : '0 * * * *', enabled: true },
      assets: tenant === 'backlog' ? ['first', 'next'] : ['only'] }],
    async run(call) {
      seen.push(call.binding + '/' + call.asset);
      if (call.binding === 'backlog' && call.asset === 'first') await blocked;
      if (call.binding === 'later') secondFinished();
    },
  });
  try {
    await clock.tick(); now += 60_000;
    await clock.tick(); await second;
    assert.deepEqual(seen, ['backlog/first', 'short/only', 'later/only']);
  } finally { release(); await clock.whenIdle(); await clock.close(); }
  assert.equal(seen.at(-1), 'backlog/next');
});

test('discovery retries only the affected workspace and resumes its current targets once', async () => {
  const due = Date.parse('2026-11-17T10:00:00Z');
  const minute = 60_000;
  let now = due - 5 * minute, stopHolding, startedHolding;
  const held = new Promise(resolve => { stopHolding = resolve; });
  const holding = new Promise(resolve => { startedHolding = resolve; });
  const recovering = { workspaceId: 'recovering' }, healthy = { workspaceId: 'healthy' };
  const reads = [], runs = [], warnings = [];
  const timed = (job, cron, assets) => ({ job, schedule: { cron, enabled: true }, assets });
  const clock = customerScheduleClock({ workspaces: [recovering, healthy], now: () => now,
    async read(binding) {
      reads.push([binding.workspaceId, now]);
      if (binding === healthy) return [timed('signal-dumps', '0 * * * *', ['same-site'])];
      if (now >= due && now < due + 3 * minute) throw new Error('Temporary configuration read failure');
      const counters = now < due ? ['holding', 'queued', 'removed'] : ['holding', 'queued'];
      return [timed('counters', '55 * * * *', counters), timed('signal-dumps', '0 * * * *', ['same-site'])];
    },
    async run({ binding, job, asset, scheduledAt }) {
      runs.push([binding.workspaceId, job, asset, Date.parse(scheduledAt)]);
      if (asset === 'holding') { startedHolding(); await held; }
    },
    warn: ({ step, ...rest }) => warnings.push([step, rest, now]),
  });
  try {
    await clock.tick();
    await holding;
    now = due;
    await clock.tick();
    assert.equal(clock.status('recovering').error, 'waiting');
    assert.equal(clock.status('healthy').error, null);
    stopHolding();
    await clock.whenIdle();
    assert.deepEqual(runs, [
      ['recovering', 'counters', 'holding', due - 5 * minute],
      ['healthy', 'signal-dumps', 'same-site', due],
    ]);
    now = due + minute;
    await clock.tick();
    now = due + 2 * minute;
    await clock.tick();
    assert.deepEqual(warnings, [['plan', {}, due], ['plan', {}, due + minute]]);
    assert.match(scheduleWarning({ step: 'plan' }), /jobs could not be read/u);
    assert.equal(runs.length, 2);
    now = due + 3 * minute;
    await clock.tick();
    await clock.whenIdle();
    assert.equal(clock.status('recovering').error, null);
    assert.deepEqual(runs.slice(2), [
      ['recovering', 'counters', 'queued', due - 5 * minute],
      ['recovering', 'signal-dumps', 'same-site', due],
    ]);
    const completed = runs.slice();
    now = due + 4 * minute;
    await clock.tick();
    await clock.whenIdle();
    assert.deepEqual(runs, completed);
    assert.deepEqual(reads.filter(([tenant]) => tenant === 'recovering').map(([, at]) => at),
      [due - 5 * minute, due, due + minute, due + 3 * minute]);
    assert.deepEqual(reads.filter(([tenant]) => tenant === 'healthy').map(([, at]) => at),
      [due - 5 * minute, due]);
  } finally {
    stopHolding();
    await clock.close();
  }
});

test('restart resumes only the latest eligible collection or backup since that schedule was activated', async () => {
  const at = Date.parse('2026-11-17T10:07:00Z');
  const selected = [
    { job: 'counters', schedule: { enabled: true, cron: '0 * * * *' }, assets: ['site'] },
    { job: 'signal-dumps', schedule: { enabled: true, cron: '45 9 * * *' }, assets: ['site'] },
    { job: 'freshness', schedule: { enabled: true, cron: '0 * * * *' }, assets: [null] },
    { job: 'backup', schedule: { enabled: true, cron: '0 4 * * *' }, assets: [null] },
  ];
  async function resumed(since, backupResumeSince, startedAt) {
    const calls = [];
    const clock = customerScheduleClock({ workspaces: ['one'], now: () => at, resumeSince: since, backupResumeSince,
      read: async () => ({ jobs: selected, startedAt }), run: async call => calls.push([call.job, call.scheduledAt]) });
    try { await clock.tick(); await clock.whenIdle(); }
    finally { await clock.close(); }
    return calls;
  }
  assert.deepEqual(await resumed(at - 3 * 3_600_000), [
    ['counters', '2026-11-17T10:00:00.000Z'], ['signal-dumps', '2026-11-17T09:45:00.000Z'],
  ]);
  assert.deepEqual(await resumed(at - 10 * 60_000), [['counters', '2026-11-17T10:00:00.000Z']]);
  assert.deepEqual(await resumed(undefined), []);
  assert.deepEqual(await resumed(undefined, at - 25 * 3_600_000), [['backup', '2026-11-17T04:00:00.000Z']]);
  assert.deepEqual(await resumed(undefined, at - 3_600_000), []);
  // A workspace that began later than the app is owed only what it missed since then.
  const began = at - 10 * 60_000;
  assert.deepEqual(await resumed(at - 3 * 3_600_000, undefined, began), [['counters', '2026-11-17T10:00:00.000Z']]);
  assert.deepEqual(await resumed(at - 3 * 3_600_000, undefined, Infinity), []);
  assert.deepEqual(await resumed(undefined, undefined, began), []);
});

test('a missing Google scope retries and recovers the daily window without delaying other work', async () => {
  const minute = 60_000;
  const due = Date.parse('2026-11-17T10:00:00Z');
  const workspace = { workspaceId: 'fixture' };
  let now = due, reads = 0;
  const runs = [];
  const counters = { job: 'site-counters', schedule: { enabled: true, cron: '*/15 * * * *' }, assets: ['site'] };
  const archives = { job: 'signal-dumps', schedule: { enabled: true, cron: '0 10 * * *' },
    archives: [{ asset: 'site', archive: { provider: 'ga4', report: 'events' } }] };
  const clock = customerScheduleClock({ workspaces: [workspace], now: () => now,
    async read() {
      reads++;
      if (reads === 1) return { jobs: [counters], googleScopePending: true };
      return { jobs: reads === 2 ? [counters, archives] : [counters], googleScopePending: false };
    },
    async run(call) { runs.push([call.job, call.scheduledAt]); },
  });
  const tick = async at => { now = at; await clock.tick(); await clock.whenIdle(); };
  try {
    await tick(due);
    assert.deepEqual(runs, [['site-counters', new Date(due).toISOString()]]);
    await tick(due + minute);
    assert.deepEqual(runs.at(-1), ['signal-dumps', new Date(due).toISOString()]);
    await tick(due + 2 * minute);
    assert.equal(reads, 2);
    await tick(due + 60 * minute);
    assert.deepEqual(clock.status(workspace.workspaceId).registeredJobs, ['site-counters']);
    assert.equal(runs.filter(([job]) => job === 'signal-dumps').length, 1);
  } finally { await clock.close(); }
});

test('a paused report stays listed and schedule edits only affect future runs', async () => {
  const workspace = { workspaceId: 'fixture' };
  let now = Date.parse('2026-11-17T09:04:00Z'), enabled = false, cron = '5 * * * *';
  const runs = [];
  const clock = customerScheduleClock({ workspaces: [workspace], now: () => now,
    read: async () => [{ job: 'panel-refresh', schedule: { enabled, cron }, assets: ['site'] }],
    run: async call => runs.push(call.scheduledAt),
  });
  const tick = async at => {
    now = Date.parse(at);
    await clock.tick();
    await clock.whenIdle();
    return clock.status(workspace.workspaceId);
  };
  try {
    const paused = await tick('2026-11-17T09:05:00Z');
    assert.deepEqual(paused.registeredJobs, ['panel-refresh']);
    assert.deepEqual(paused.jobs, [{ id: 'panel-refresh', enabled: false, cron, nextRun: null }]);
    assert.deepEqual(runs, []);
    enabled = true;
    const resumed = await tick('2026-11-17T10:00:00Z');
    assert.deepEqual(resumed.jobs, [{ id: 'panel-refresh', enabled: true, cron, nextRun: '2026-11-17T10:05:00.000Z' }]);
    assert.deepEqual(runs, []);
    await tick('2026-11-17T10:05:00Z');
    assert.deepEqual(runs, ['2026-11-17T10:05:00.000Z']);
    cron = '45 * * * *';
    const edited = await tick('2026-11-17T11:00:00Z');
    assert.deepEqual(edited.jobs, [{ id: 'panel-refresh', enabled: true, cron, nextRun: '2026-11-17T11:45:00.000Z' }]);
    assert.deepEqual(runs, ['2026-11-17T10:05:00.000Z']);
    await tick('2026-11-17T11:45:00Z');
    assert.deepEqual(runs, ['2026-11-17T10:05:00.000Z', '2026-11-17T11:45:00.000Z']);
  } finally { await clock.close(); }
});

test('weekly analysis retries its original occurrence on later ticks without delaying other work', async () => {
  const due = Date.parse('2026-11-17T09:59:00Z');
  const minute = 60_000;
  let now = due, paused = false;
  const transient = 'analysis-workflow-00000000-0000-4000-8000-000000000001';
  const persistent = 'analysis-workflow-00000000-0000-4000-8000-000000000002';
  const disabled = 'analysis-workflow-00000000-0000-4000-8000-000000000003';
  const weekly = (job, enabled = true) => ({ job, schedule: { enabled, cron: '59 9 * * 2' }, assets: [null] });
  const counters = { job: 'site-counters', schedule: { enabled: true, cron: '0 10 * * *' }, assets: ['site'] };
  const runs = [], attempts = new Map();
  const clock = customerScheduleClock({ workspaces: ['one', 'two'], now: () => now,
    async read(workspace) {
      if (workspace === 'two') return [weekly(disabled, !paused), counters];
      if (now === due + minute) return { jobs: [counters], analysisPending: true };
      return [weekly(transient), weekly(persistent), counters];
    },
    async run({ binding, job, scheduledAt }) {
      const attempt = (attempts.get(job) ?? 0) + 1;
      attempts.set(job, attempt);
      runs.push({ binding, job, scheduledAt, at: now });
      if (job === persistent || job === disabled || job === transient && attempt === 1) throw new Error('Synthetic read outage');
    },
    warn() {},
  });
  const tick = async (offset) => { now = due + offset * minute; await clock.tick(); await clock.whenIdle(); };
  const times = job => runs.filter(run => run.job === job).map(run => (run.at - due) / minute);
  try {
    await tick(0);
    assert.deepEqual(times(transient), [0]);
    paused = true;
    await tick(1);
    assert.deepEqual(times(transient), [0]);
    assert.deepEqual(runs.filter(run => run.job === counters.job).map(run => run.binding).sort(), ['one', 'two']);
    await tick(2);
    assert.deepEqual(times(transient), [0, 2]);
    assert.deepEqual(times(persistent), [0, 2]);
    await tick(3);
    assert.deepEqual(times(persistent), [0, 2]);
    await tick(4);
    await tick(7);
    assert.deepEqual(times(persistent), [0, 2, 4]);
    assert.deepEqual(times(disabled), [0]);
    assert.ok(runs.filter(run => run.job !== counters.job).every(run => Date.parse(run.scheduledAt) === due));
  } finally { await clock.close(); }
});

const hourly = (job, assets) => ({ job, schedule: { enabled: true, cron: '0 * * * *' }, assets });
const settled = () => new Promise(resolve => setImmediate(resolve));

test('a listed workspace is planned on the tick it appears, follows a replaced grant and loses waiting work when it leaves', async () => {
  const hour = Date.parse('2026-11-17T10:00:00Z'), minute = 60_000;
  let now = hour - 30 * minute, listed = [], release;
  const held = new Promise(resolve => { release = resolve; });
  const reads = [], runs = [];
  const clock = customerScheduleClock({ workspaces: [{ workspaceId: 'declared', serviceId: 'a' }], now: () => now, list: async () => listed,
    async read(binding) { reads.push(binding.workspaceId); return [hourly('counters', binding.workspaceId === 'created' ? ['one', 'two'] : ['site'])]; },
    async run(call) {
      runs.push([call.binding.workspaceId, call.binding.serviceId, call.asset, call.scheduledAt.slice(11, 16)]);
      if (call.binding.workspaceId === 'created' && call.scheduledAt.startsWith('2026-11-17T12')) await held;
    } });
  try {
    await clock.tick();
    assert.equal(clock.status('created'), null);
    now += minute;
    listed = [{ workspaceId: 'created', serviceId: 'b' }, { workspaceId: 'declared', serviceId: 'listed' }];
    await clock.tick();
    assert.deepEqual(reads, ['declared', 'created']);
    assert.equal(clock.status('created').error, null);
    now = hour;
    await clock.tick(); await clock.whenIdle();
    assert.deepEqual(runs, [['declared', 'a', 'site', '10:00'], ['created', 'b', 'one', '10:00'], ['created', 'b', 'two', '10:00']]);

    listed = [{ workspaceId: 'created', serviceId: 'c' }];
    now = hour + 60 * minute;
    await clock.tick(); await clock.whenIdle();
    assert.deepEqual(runs.slice(3).filter(run => run[0] === 'created'), [['created', 'c', 'one', '11:00'], ['created', 'c', 'two', '11:00']]);

    now = hour + 120 * minute;
    await clock.tick(); await settled();
    listed = [];
    now += minute;
    await clock.tick();
    assert.equal(clock.status('created'), null);
    release();
    await clock.whenIdle();
    assert.deepEqual(runs.slice(6).filter(run => run[0] === 'created'), [['created', 'c', 'one', '12:00']]);
    now = hour + 180 * minute;
    await clock.tick(); await clock.whenIdle();
    assert.deepEqual(runs.slice(-1), [['declared', 'a', 'site', '13:00']]);
  } finally { release(); await clock.close(); }
});

test('a workspace list that cannot be read keeps the known workspaces on schedule', async () => {
  const hour = Date.parse('2026-11-17T10:00:00Z');
  let now = hour - 60_000, offline = false;
  const runs = [];
  const clock = customerScheduleClock({ now: () => now,
    async list() { if (offline) throw new Error('offline'); return [{ workspaceId: 'listed', serviceId: 's' }]; },
    read: async () => [hourly('counters', ['site'])],
    async run(call) { runs.push(call.binding.workspaceId + '/' + call.scheduledAt); } });
  await clock.tick();
  offline = true; now = hour;
  await clock.tick(); await clock.whenIdle();
  assert.deepEqual(runs, ['listed/2026-11-17T10:00:00.000Z']);
  await clock.close();
});

test('a one-site workspace starts each hourly job on time while a 100-site workspace works through its backlog', async () => {
  const hour = Date.parse('2026-11-17T10:00:00Z'), minute = 60_000;
  const sites = Array.from({ length: 100 }, (_, index) => `site-${index}`);
  let now = hour - minute, largeRunning = 0, largePeak = 0;
  const started = [], finish = [];
  const clock = customerScheduleClock({ workspaces: ['large', 'small'], now: () => now,
    read: async workspace => [hourly('counters', workspace === 'large' ? sites : ['only'])],
    async run(call) {
      started.push({ workspace: call.binding, subject: call.asset + '@' + call.scheduledAt, late: now - Date.parse(call.scheduledAt) });
      if (call.binding !== 'large') return;
      largePeak = Math.max(largePeak, ++largeRunning);
      await new Promise(resolve => finish.push(resolve));
      largeRunning--;
    } });
  try {
    await clock.tick();
    // Each large job takes two minutes: 100 sites need 200 minutes of every 60.
    for (let elapsed = 0; elapsed < 180; elapsed++) {
      now = hour + elapsed * minute;
      if (elapsed % 2 === 0) { finish.shift()?.(); await settled(); }
      await clock.tick(); await settled();
    }
    const small = started.filter(run => run.workspace === 'small'), large = started.filter(run => run.workspace === 'large');
    assert.deepEqual(small.map(run => [run.subject.slice(16, 21), run.late]), [['10:00', 0], ['11:00', 0], ['12:00', 0]]);
    assert.equal(largePeak, 1);
    assert.equal(large.length, 90);
    assert.equal(new Set(large.map(run => run.subject)).size, large.length);
  } finally { for (const done of finish.splice(0)) done(); await clock.close(); }
});

test('one provider serves at most its limit of jobs at once across workspaces', async () => {
  const hour = Date.parse('2026-11-17T10:00:00Z');
  let now = hour - 60_000, google = 0, googlePeak = 0;
  const started = [], finish = [];
  const clock = customerScheduleClock({ workspaces: ['a', 'b', 'c', 'd'], now: () => now,
    limits: { total: 4, perWorkspace: 1, perProvider: 2 }, provider: call => call.job === 'counters' ? 'google' : null,
    read: async () => [hourly('counters', ['site']), hourly('hygiene', ['site'])],
    async run(call) {
      started.push(call.binding + '/' + call.job);
      if (call.job === 'counters') googlePeak = Math.max(googlePeak, ++google);
      await new Promise(resolve => finish.push(resolve));
      if (call.job === 'counters') google--;
    } });
  try {
    await clock.tick();
    now = hour;
    await clock.tick(); await settled();
    assert.deepEqual(started, ['a/counters', 'b/counters', 'c/hygiene', 'd/hygiene']);
    for (let released = 0; released < 8; released++) { finish.shift()?.(); await settled(); }
    assert.deepEqual(started.slice(4).sort(), ['a/hygiene', 'b/hygiene', 'c/counters', 'd/counters']);
    assert.equal(finish.length, 0);
    assert.equal(googlePeak, 2);
  } finally { for (const done of finish.splice(0)) done(); await clock.close(); }
});

test('a listed workspace that returns while its job still runs waits for that job', async () => {
  const hour = Date.parse('2026-11-17T10:00:00Z'), minute = 60_000;
  const binding = { workspaceId: 'returning', serviceId: 's' };
  let now = hour - minute, listed = [binding], release;
  const held = new Promise(resolve => { release = resolve; });
  const started = [];
  const clock = customerScheduleClock({ now: () => now, list: async () => listed,
    read: async () => [hourly('counters', ['site'])],
    async run(call) { started.push(call.scheduledAt.slice(11, 16)); if (started.length === 1) await held; } });
  try {
    await clock.tick();
    now = hour;
    await clock.tick(); await settled();
    listed = []; now += minute;
    await clock.tick();
    listed = [binding]; now = hour + 60 * minute;
    await clock.tick(); await settled();
    assert.deepEqual(started, ['10:00']);
    release();
    await clock.whenIdle();
    assert.deepEqual(started, ['10:00', '11:00']);
  } finally { release(); await clock.close(); }
});

test('a collection with no final outcome in the journal is asked for again until it has one or a newer occurrence is due', async () => {
  const hour = Date.parse('2026-11-17T10:00:00Z'), minute = 60_000;
  let now = hour - minute, outcome = 'unrecorded';
  const runs = [];
  const clock = customerScheduleClock({ workspaces: ['one'], now: () => now, warn() {},
    read: async () => [hourly('counters', ['site']), hourly('hygiene', ['site'])],
    async run(call) {
      runs.push(`${call.job}@${call.scheduledAt.slice(11, 16)}+${(now - hour) / minute}`);
      if (outcome === 'busy') return 'busy';
      if (outcome !== 'done') throw Object.assign(new Error('Synthetic failure'), { retry: outcome === 'unrecorded' });
    } });
  const tick = async offset => { now = hour + offset * minute; await clock.tick(); await clock.whenIdle(); };
  try {
    await clock.tick();
    await tick(0);
    outcome = 'busy';
    await tick(1);
    await tick(2);
    outcome = 'recorded';
    for (let offset = 3; offset < 30; offset++) await tick(offset);
    // Only the job a restart catches up is asked for again; a recorded failure ends it.
    assert.deepEqual(runs, ['counters@10:00+0', 'hygiene@10:00+0', 'counters@10:00+1', 'counters@10:00+3']);

    outcome = 'unrecorded';
    await tick(60);
    outcome = 'done';
    await tick(120);
    await tick(121);
    assert.deepEqual(runs.slice(4), ['counters@11:00+60', 'hygiene@11:00+60', 'counters@12:00+120', 'hygiene@12:00+120']);
  } finally { await clock.close(); }
});

test('after the store was unreachable the latest missed collection runs once, as after a restart', async () => {
  const start = Date.parse('2026-11-17T10:00:00Z'), minute = 60_000;
  let now = start, offline = false;
  const runs = [];
  const halfPast = job => ({ job, schedule: { enabled: true, cron: '30 * * * *' }, assets: ['site'] });
  const clock = customerScheduleClock({ now: () => now, warn() {},
    async list() { if (offline) throw new Error('offline'); return [{ workspaceId: 'listed', serviceId: 's' }]; },
    async read() { if (offline) throw new Error('offline'); return [halfPast('counters'), halfPast('hygiene')]; },
    async run(call) { if (offline) throw new Error('offline'); runs.push(call.job + '@' + call.scheduledAt.slice(11, 16)); } });
  await clock.tick();
  offline = true;
  // Two due times pass, and the hourly discovery between them fails too.
  for (const offset of [10, 30, 60, 90]) { now = start + offset * minute; await clock.tick(); await clock.whenIdle(); }
  assert.deepEqual(runs, []);
  offline = false; now = start + 105 * minute;
  await clock.tick(); await clock.whenIdle();
  assert.deepEqual(runs, ['counters@11:30']);
  now = start + 150 * minute;
  await clock.tick(); await clock.whenIdle();
  assert.deepEqual(runs.slice(1).sort(), ['counters@12:30', 'hygiene@12:30']);
  await clock.close();
});

test('a second outage before a workspace is planned again still owes the collection the first one missed', async () => {
  const start = Date.parse('2026-11-17T10:00:00Z'), minute = 60_000;
  let now = start, listOffline = false, readOffline = false;
  const runs = [];
  const clock = customerScheduleClock({ now: () => now, warn() {},
    async list() { if (listOffline) throw new Error('offline'); return [{ workspaceId: 'listed', serviceId: 's' }]; },
    async read() { if (readOffline) throw new Error('offline'); return [{ job: 'counters', schedule: { enabled: true, cron: '30 * * * *' }, assets: ['site'] }]; },
    async run(call) { if (listOffline) throw new Error('offline'); runs.push(call.scheduledAt.slice(11, 16)); } });
  const tick = async offset => { now = start + offset * minute; await clock.tick(); await clock.whenIdle(); };
  try {
    await tick(0);
    listOffline = readOffline = true;
    await tick(10);
    await tick(30);
    // The list reads again for one tick while the workspace's own read still fails.
    listOffline = false;
    await tick(40);
    listOffline = true;
    await tick(41);
    listOffline = readOffline = false;
    await tick(50);
    assert.deepEqual(runs, ['10:30']);
  } finally { await clock.close(); }
});

test('a weekly analysis missed more than a day before the store returned waits for its next occurrence', async () => {
  const due = Date.parse('2026-11-17T09:00:00Z'), minute = 60_000, day = 24 * 60 * minute;
  const weekly = { job: 'analysis-workflow-00000000-0000-4000-8000-000000000001', schedule: { enabled: true, cron: '0 9 * * 2' }, assets: [null] };
  const hygiene = hourly('hygiene', ['site']);
  // When the outage starts the occurrence is either not yet due, or waiting behind a running job.
  // When the list reads again the analysis schedules either cannot be read at first, or can.
  for (const [waiting, analysisFails] of [[false, true], [true, true], [true, false]]) {
    let now = due - 60 * minute, offline = false, failing = false, release = () => {};
    const runs = [];
    const clock = customerScheduleClock({ now: () => now, warn() {},
      async list() { if (offline) throw new Error('offline'); return [{ workspaceId: 'listed', serviceId: 's' }]; },
      async read() {
        if (offline) throw new Error('offline');
        if (!failing) return [hygiene, weekly];
        failing = false;
        return { jobs: [hygiene], analysisPending: true };
      },
      async run(call) {
        if (call.job === weekly.job) runs.push(call.scheduledAt);
        else if (waiting && now === due) await new Promise(resolve => { release = resolve; });
      } });
    const tick = async at => { now = at; await clock.tick(); await settled(); };
    try {
      await tick(now);
      if (waiting) await tick(due);
      offline = true;
      await tick(waiting ? due + 60 * minute : due);
      release();
      await clock.whenIdle();
      // The list reads again two days later.
      offline = false; failing = analysisFails;
      for (let offset = 0; offset < 20; offset++) { await tick(due + 2 * day + offset * minute); await clock.whenIdle(); }
      assert.deepEqual(runs, [], JSON.stringify({ waiting, analysisFails }));
      await tick(due + 7 * day); await clock.whenIdle();
      assert.deepEqual(runs, ['2026-11-24T09:00:00.000Z']);
    } finally { release(); await clock.close(); }
  }
});

test('a person’s run takes the job’s scheduled targets ahead of waiting work, one at a time per job', async () => {
  const hour = Date.parse('2026-11-17T10:00:00Z');
  let now = hour, release;
  const held = new Promise(resolve => { release = resolve; });
  const runs = [];
  const timed = (job, assets, enabled = true) => ({ job, schedule: { enabled, cron: '0 * * * *' }, assets });
  const clock = customerScheduleClock({ workspaces: [{ workspaceId: 'east' }, { workspaceId: 'west' }], now: () => now,
    async read({ workspaceId }) {
      return workspaceId === 'west' ? [timed('stripe', [null])] : [timed('counters', ['one', 'two']),
        { job: 'hygiene', schedule: { enabled: true, cron: '30 10 * * *' }, assets: ['one', 'two'] }, timed('pull', ['one'], false),
        timed('backup', [null]), timed('analysis-workflow-00000000-0000-4000-8000-000000000001', [null])];
    },
    async run(call) {
      runs.push([call.binding.workspaceId, call.job, call.asset, call.manual === true]);
      call.begun?.(true);
      if (call.job === 'counters' && call.asset === 'one') await held;
    },
    warn() {},
  });
  assert.deepEqual(await clock.start('east', 'hygiene'), { error: 'runner_unavailable' });
  await clock.tick();
  assert.deepEqual(clock.status('east').manualJobs, ['counters', 'hygiene', 'pull']);
  assert.deepEqual(clock.status('west').manualJobs, ['stripe']);
  now += 60_000;
  assert.deepEqual(await clock.start('east', 'counters'), { error: 'job_busy' });
  assert.deepEqual(await clock.start('east', 'pull'), { error: 'job_paused' });
  for (const job of ['stripe', 'backup', 'analysis-workflow-00000000-0000-4000-8000-000000000001', 'unknown', undefined]) {
    assert.deepEqual(await clock.start('east', job), { error: 'local_job_not_allowed' });
  }
  assert.deepEqual(await clock.start('elsewhere', 'hygiene'), { error: 'runner_unavailable' });
  assert.deepEqual(await clock.start('east', 'hygiene', 1), { job: 'hygiene', outcome: 'waiting' });
  assert.deepEqual(await clock.start('east', 'hygiene', 1), { error: 'job_busy' });
  release();
  await clock.whenIdle();
  assert.deepEqual(runs.filter(([workspace, job]) => workspace === 'east' && job !== 'backup' && !job.startsWith('analysis')),
    [['east', 'counters', 'one', false], ['east', 'hygiene', 'one', true], ['east', 'hygiene', 'two', true], ['east', 'counters', 'two', false]]);
  const started = await clock.start('west', 'stripe');
  assert.deepEqual(started, { job: 'stripe', outcome: 'running', runId: 'stripe@manual/2026-11-17T10:01:00.000Z/workspace/1' });
  await clock.whenIdle();
  // The run a person asked for leaves the job's own schedule as it was.
  assert.equal(clock.status('west').jobs[0].nextRun, '2026-11-17T11:00:00.000Z');
  await clock.close();
  assert.deepEqual(await clock.start('west', 'stripe'), { error: 'runner_unavailable' });
});

test('a person’s run that waits while its site or job is dropped ends with the reason, once for each site', async () => {
  const minute = 60_000, hour = Date.parse('2026-11-17T10:00:00Z');
  const left = /stopped collecting this site/u, paused = /was paused/u, removed = /connection or setting/u;
  const timed = (job, assets, enabled = true) => ({ job, schedule: { enabled, cron: '0 * * * *' }, assets });
  const report = (asset, name) => ({ asset, archive: { provider: 'ga4', report: name } });
  const archives = assets => ({ job: 'signal-dumps', schedule: { enabled: true, cron: '0 5 * * *' }, assets,
    archives: assets.flatMap(asset => [report(asset, 'events'), report(asset, 'pages')]) });
  for (const [job, before, after, expected] of [
    ['hygiene', timed('hygiene', ['one', 'two']), timed('hygiene', ['two']), [['one', left], ['two']]],
    ['hygiene', timed('hygiene', ['one']), null, [['one', left]]],
    ['hygiene', timed('hygiene', ['one', 'two']), timed('hygiene', ['one', 'two'], false), [['one', paused], ['two', paused]]],
    ['stripe', timed('stripe', [null]), null, [[null, removed]]],
    ['dataforseo', timed('dataforseo', [null]), timed('dataforseo', [null], false), [[null, paused]]],
    ['signal-dumps', archives(['one', 'two']), archives(['two']), [['one', left], ['two'], ['two']]],
  ]) {
    let now = hour + minute, changed = false;
    const held = Promise.withResolvers(), runs = [];
    const clock = customerScheduleClock({ workspaces: [{ workspaceId: 'east' }], now: () => now, warn() {},
      read: async () => [{ job: 'counters', schedule: { enabled: true, cron: '1 10 * * *' }, assets: ['one'] },
        { job: 'panel-refresh', schedule: { enabled: true, cron: '10 13 * * *' }, assets: ['one'], availableFrom: Infinity },
        ...(changed ? after ? [after] : [] : [before])],
      async run(call) {
        if (call.job === 'counters') return held.promise;
        // Nothing was collected, so no report is built again either.
        if (call.manual || call.job === 'panel-refresh') runs.push([call.asset, call.dropped]);
      } });
    try {
      await clock.tick();
      assert.deepEqual(await clock.start('east', job, 1), { job, outcome: 'waiting' });
      changed = true; now = hour + 60 * minute;
      await clock.tick();
      held.resolve();
      await clock.whenIdle();
      assert.deepEqual(runs.map(([asset]) => asset), expected.map(([asset]) => asset), job);
      runs.forEach(([, dropped], index) => (expected[index][1] ? assert.match(dropped, expected[index][1]) : assert.equal(dropped, undefined)));
    } finally { held.resolve(); await clock.close(); }
  }
});

test('an import rebuild waits for a report already running, reaches one workspace only, and says how it ended', async () => {
  let now = Date.parse('2026-11-17T13:10:00Z'), planned = true;
  const held = Promise.withResolvers(), begun = Promise.withResolvers();
  const runs = [];
  const clock = customerScheduleClock({ workspaces: [{ workspaceId: 'east' }, { workspaceId: 'west' }], now: () => now,
    async read() {
      if (!planned) throw new Error('store offline');
      return [{ job: 'panel-refresh', schedule: { enabled: true, cron: '10 13 * * *' }, assets: ['one'] }];
    },
    async run(call) {
      runs.push([call.binding.workspaceId, call.asset, call.manual === true]);
      call.begun?.(true);
      if (call.binding.workspaceId === 'east' && !call.manual) { begun.resolve(); await held.promise; }
      if (call.asset === 'broken') throw new Error('disk full');
      return { rebuilt: call.asset !== 'paused' };
    },
    warn() {},
  });
  const batch = randomUUID();
  const ask = (workspace, asset, more = false) => clock.rebuildPanels(workspace, { batch, asset, more });
  try {
    await clock.tick();
    await begun.promise;
    // The report started before these files were archived, so it cannot stand in for their rebuild.
    ask('east', 'one', true);
    ask('east', 'one', true);
    ask('east', 'broken', true);
    ask('east', 'paused');
    // Neither a new plan nor a site the plan does not name drops what an import asked for.
    now += 60 * 60_000;
    await clock.tick();
    assert.deepEqual(clock.panelRebuilds('east', batch).map(row => row.state), ['waiting', 'waiting', 'waiting']);
    assert.equal(clock.panelRebuilds('west', batch), null, 'another workspace cannot read the batch');
    assert.equal(ask('elsewhere', 'one'), null);
    held.resolve();
    await clock.whenIdle();
    assert.deepEqual(clock.panelRebuilds('east', batch),
      [{ asset: 'one', state: 'finished' }, { asset: 'broken', state: 'failed' }, { asset: 'paused', state: 'skipped' }]);
    assert.deepEqual(runs.filter(([workspace]) => workspace === 'east'),
      [['east', 'one', false], ['east', 'one', true], ['east', 'broken', true], ['east', 'paused', true]]);
    assert.deepEqual(runs.filter(([workspace]) => workspace === 'west'), [['west', 'one', false]]);
    // While the store is unreadable the rebuild waits, and runs once the workspace is planned again.
    planned = false;
    now += 60 * 60_000;
    await clock.tick();
    const later = randomUUID();
    clock.rebuildPanels('east', { batch: later, asset: 'one', more: false });
    await clock.whenIdle();
    assert.equal(clock.panelRebuilds('east', later)[0].state, 'waiting');
    planned = true;
    now += 60_000;
    await clock.tick();
    await clock.whenIdle();
    assert.equal(clock.panelRebuilds('east', later)[0].state, 'finished');
  } finally { held.resolve(); await clock.close(); }
  assert.equal(ask('east', 'one'), null, 'a stopped clock takes no more');
});

test('a briefing runs only when a person asks, with the evidence the Tower gathered for it', async () => {
  let now = Date.parse('2026-11-17T10:00:00Z');
  const runs = [];
  const clock = customerScheduleClock({ workspaces: [{ workspaceId: 'east' }], now: () => now,
    read: async () => [{ job: 'portfolio-brief', schedule: { enabled: true, cron: '35 * * * *' }, assets: [null], manualOnly: true },
      { job: 'hygiene', schedule: { enabled: true, cron: '35 * * * *' }, assets: ['one'] }],
    async run(call) { runs.push([call.job, call.manual === true, call.briefing]); call.begun?.(true); },
    warn() {},
  });
  try {
    for (let minute = 0; minute < 3 * 60; minute++, now += 60_000) { await clock.tick(); await clock.whenIdle(); }
    assert.deepEqual(runs, Array.from({ length: 3 }, () => ['hygiene', false, undefined]), 'its saved time never starts it');
    assert.ok(clock.status('east').manualJobs.includes('portfolio-brief'));
    assert.equal(clock.status('east').jobs.find(job => job.id === 'portfolio-brief').nextRun, null);
    const evidence = { asOf: new Date(now).toISOString(), facts: [] };
    for (const [job, briefing] of [['portfolio-brief', undefined], ['portfolio-brief', {}], ['portfolio-brief', { evidence: [] }],
      ['portfolio-brief', { evidence, skipped: 'Both' }], ['hygiene', { evidence }]]) {
      assert.deepEqual(await clock.start('east', job, undefined, briefing), { error: 'local_job_not_allowed' }, JSON.stringify([job, briefing]));
    }
    assert.equal((await clock.start('east', 'portfolio-brief', undefined, { evidence })).outcome, 'running');
    await clock.whenIdle();
    assert.equal((await clock.start('east', 'portfolio-brief', undefined, { skipped: 'No products are selected for AI portfolio review' })).outcome, 'running');
    await clock.whenIdle();
    assert.deepEqual(runs.slice(3), [['portfolio-brief', true, { evidence }],
      ['portfolio-brief', true, { skipped: 'No products are selected for AI portfolio review' }]]);
  } finally { await clock.close(); }
});

test('a connection added or removed within the hour changes what a person may run, and unchanged facts cost no read', async () => {
  let now = Date.parse('2026-11-17T10:00:00Z'), connected = false, offline = false, reads = 0;
  const hygiene = { job: 'hygiene', schedule: { enabled: true, cron: '30 * * * *' }, assets: ['one'] };
  const runs = [];
  const clock = customerScheduleClock({ workspaces: [{ workspaceId: 'east' }], now: () => now,
    async read() {
      reads++;
      if (offline) throw new Error('Fixture store unavailable.');
      return connected ? [hygiene, { job: 'stripe', schedule: { enabled: true, cron: '0 9 * * *' }, assets: [null] }] : [hygiene];
    },
    async run(call) { runs.push([call.job, call.manual === true, call.scheduledAt]); call.begun?.(true); },
    warn() {},
  });
  try {
    await clock.tick();
    now += 60_000;
    assert.deepEqual(await clock.start('east', 'stripe'), { error: 'local_job_not_allowed' });
    connected = true;
    assert.equal((await clock.start('east', 'stripe')).outcome, 'running');
    await clock.whenIdle();
    connected = false;
    assert.deepEqual(await clock.start('east', 'stripe'), { error: 'local_job_not_allowed' });
    assert.deepEqual(runs, [['stripe', true, '2026-11-17T10:01:00.000Z']]);
    // The schedule of what stays is as it was.
    assert.deepEqual(clock.status('east').jobs.map(job => [job.id, job.nextRun]), [['hygiene', '2026-11-17T10:30:00.000Z']]);

    // A reader of the page names the facts it saw. Only a change is planned again.
    await clock.planFrom('east', 'before');
    const known = reads;
    connected = true;
    for (let time = 0; time < 3; time++) await clock.planFrom('east', 'before');
    assert.equal(reads, known);
    assert.deepEqual(clock.status('east').manualJobs, ['hygiene']);
    await clock.planFrom('east', 'after');
    assert.deepEqual([reads, clock.status('east').manualJobs], [known + 1, ['hygiene', 'stripe']]);
    await clock.planFrom('elsewhere', 'after');

    // Work due at the moment a person asks waits for theirs, and still runs when theirs is refused.
    runs.length = 0;
    now = Date.parse('2026-11-17T10:30:00Z');
    assert.equal((await clock.start('east', 'stripe')).outcome, 'running');
    await clock.whenIdle();
    assert.deepEqual(runs.map(([job]) => job), ['stripe', 'hygiene']);
    now = Date.parse('2026-11-17T11:30:00Z');
    assert.deepEqual(await clock.start('east', 'pull'), { error: 'local_job_not_allowed' });
    await clock.whenIdle();
    assert.deepEqual(runs.slice(2), [['hygiene', false, '2026-11-17T11:30:00.000Z']]);

    // A workspace that cannot be read runs nothing, and is planned again within minutes.
    offline = true;
    assert.deepEqual(await clock.start('east', 'stripe'), { error: 'runner_unavailable' });
    offline = false;
    now += 5 * 60_000;
    await clock.tick();
    assert.equal((await clock.start('east', 'stripe')).outcome, 'running');
  } finally { await clock.close(); }
});

test('a person’s run that fails before it begins says so and is not tried again', async () => {
  let now = Date.parse('2026-11-17T10:01:00Z'), attempts = 0;
  const clock = customerScheduleClock({ workspaces: [{ workspaceId: 'east' }], now: () => now,
    read: async () => [{ job: 'counters', schedule: { enabled: true, cron: '0 * * * *' }, assets: ['one'] }],
    async run() { attempts++; throw Object.assign(new Error('store offline'), { retry: true }); },
    warn() {},
  });
  await clock.tick();
  assert.deepEqual(await clock.start('east', 'counters'), { error: 'runner_unavailable' });
  now += 5 * 60_000;
  await clock.tick(); await clock.whenIdle();
  assert.equal(attempts, 1);
  await clock.close();
});

test('a request for past days that cannot begin in time is dropped, and never runs after its answer', async () => {
  const archives = ['visitor-devices', 'visitor-landings'].map(report => ({ asset: 'one', archive: { provider: 'ga4', report } }));
  const window = { asset: 'one', start: '2026-11-18', end: '2026-12-16' };
  const runs = [], held = Promise.withResolvers();
  const clock = customerScheduleClock({ workspaces: [{ workspaceId: 'east' }], now: () => Date.parse('2026-12-22T15:00:00Z'),
    read: async () => [{ job: 'signal-dumps', schedule: { enabled: true, cron: '0 12 * * *' }, assets: ['one'], archives }],
    run(call) { runs.push(call.archive.report); return held.promise; },
  });
  await clock.tick();
  const first = clock.pastDays('east', { ...window, report: 'visitor-devices' });
  assert.deepEqual(await clock.pastDays('east', { ...window, report: 'visitor-landings' }, 1), { error: 'workspace_busy' });
  held.resolve({ missing: [] });
  assert.deepEqual(await first, { missing: [] });
  await clock.whenIdle();
  assert.deepEqual(runs, ['visitor-devices']);
  await clock.close();
});

test('a paid collection is told that a person waits only when that request could start next', async () => {
  let now = Date.parse('2026-12-28T12:45:00Z');
  const archives = [{ asset: 'one', archive: { provider: 'ga4', report: 'visitor-devices' } }];
  const window = { asset: 'one', report: 'visitor-devices', start: '2026-11-18', end: '2026-12-16' };
  const runs = [], held = [];
  const clock = customerScheduleClock({ workspaces: [{ workspaceId: 'east' }, { workspaceId: 'west' }], now: () => now,
    limits: { total: 4, perWorkspace: 1, perProvider: 1 }, provider: call => call.archive?.provider ?? null,
    read: async ({ workspaceId }) => workspaceId === 'west' ? [{ job: 'signal-dumps', schedule: { enabled: true, cron: '50 12 * * *' }, assets: ['one'], archives }] : [
      { job: 'dataforseo', schedule: { enabled: true, cron: '45 12 * * 1' }, assets: [null] },
      { job: 'dataforseo-recovery', schedule: { enabled: true, cron: '15 12 * * *' }, assets: [null] },
      { job: 'counters', schedule: { enabled: true, cron: '50 12 * * *' }, assets: ['one'] },
      { job: 'signal-dumps', schedule: { enabled: true, cron: '0 12 * * *' }, assets: ['one'], archives }],
    run(call) { runs.push([call.binding.workspaceId, call.job]); call.begun?.(true); const run = Promise.withResolvers(); held.push(run); return run.promise; },
    warn() {},
  });
  const waiting = () => ['east', 'west', 'elsewhere'].map(id => clock.personWaiting(id));
  await clock.tick();
  assert.deepEqual(runs, [['east', 'dataforseo']]);
  assert.deepEqual(waiting(), [false, false, false]);
  // Work that fell due by itself waits for the part to end, as does another paid run.
  now += 5 * 60_000;
  await clock.tick();
  assert.deepEqual(runs.slice(1), [['west', 'signal-dumps']]);
  assert.equal((await clock.start('east', 'dataforseo-recovery', 1)).outcome, 'waiting');
  assert.deepEqual(waiting(), [false, false, false]);
  const days = clock.pastDays('east', window);
  assert.deepEqual(waiting(), [false, false, false], 'Google is busy with the other workspace');
  held[1].resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(waiting(), [true, false, false]);
  held[0].resolve('unfinished');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(runs.slice(2), [['east', 'signal-dumps']]);
  assert.deepEqual(waiting(), [false, false, false]);
  held[2].resolve({ missing: [] });
  assert.deepEqual(await days, { missing: [] });
  for (let index = 3; index < 6; index++) { await new Promise(resolve => setImmediate(resolve)); held[index]?.resolve(); }
  await clock.close();
  assert.deepEqual(waiting(), [false, false, false]);
});

test('past days run on the archive job’s own targets, one request at a time, and always get an answer', async () => {
  let now = Date.parse('2026-12-22T15:00:00Z');
  const archives = [{ asset: 'one', archive: { provider: 'ga4', report: 'visitor-devices' } }, { asset: 'one', archive: { provider: 'ga4', report: 'pages-screens' } }];
  const window = { report: 'visitor-devices', start: '2026-11-18', end: '2026-12-16' };
  const runs = [], held = [];
  let enabled = true;
  const clock = customerScheduleClock({ workspaces: [{ workspaceId: 'east' }], now: () => now,
    read: async () => [{ job: 'signal-dumps', schedule: { enabled, cron: '0 12 * * *' }, assets: ['one'], archives }],
    run(call) { runs.push([call.asset, call.archive, call.manual]); const run = Promise.withResolvers(); held.push(run); return run.promise; },
    warn() {},
  });
  assert.deepEqual(await clock.pastDays('east', { asset: 'one', ...window }), { error: 'runner_unavailable' });
  await clock.tick();
  assert.deepEqual(await clock.pastDays('east', { asset: 'two', ...window }), { error: 'site_not_collected' });
  assert.deepEqual(await clock.pastDays('elsewhere', { asset: 'one', ...window }), { error: 'runner_unavailable' });
  assert.deepEqual(runs, []);
  const first = clock.pastDays('east', { asset: 'one', ...window });
  assert.deepEqual(await clock.pastDays('east', { asset: 'one', ...window }), { error: 'job_busy' });
  await Promise.resolve();
  held[0].resolve({ missing: ['2026-12-16'] });
  assert.deepEqual(await first, { missing: ['2026-12-16'] });
  assert.deepEqual(runs, [['one', { provider: 'ga4', ...window }, true]]);
  await clock.whenIdle();
  // Neither a run that fails nor one the journal would not start is asked for again by the clock.
  for (const end of [run => run.reject(new Error('timed out')), run => run.resolve('busy')]) {
    const answer = clock.pastDays('east', { asset: 'one', ...window });
    await Promise.resolve();
    end(held.at(-1));
    assert.deepEqual(await answer, { error: 'not_finished' });
    await clock.whenIdle();
  }
  now += 60_000;
  await clock.tick(); await clock.whenIdle();
  assert.equal(runs.length, 3);
  enabled = false;
  now += 60 * 60_000;
  await clock.tick();
  assert.deepEqual(await clock.pastDays('east', { asset: 'one', ...window }), { error: 'job_paused' });
  await clock.close();
  assert.deepEqual(await clock.pastDays('east', { asset: 'one', ...window }), { error: 'runner_unavailable' });
});

test('a paid collection\'s next part waits behind due work, and the recovery waits for the whole collection', async () => {
  const due = Date.parse('2026-12-28T12:45:00Z'), minute = 60_000;
  let now = due, left = 3;
  const runs = [], every = (job, cron = '45 12 * * *') => ({ job, schedule: { enabled: true, cron }, assets: [null] });
  const clock = customerScheduleClock({ workspaces: [{ workspaceId: 'only' }], now: () => now, warn() {},
    read: async () => [every('dataforseo-recovery'), every('dataforseo'), every('counters', '* * * * *')],
    async run(call) {
      runs.push(call.job + (call.manual ? ' by hand' : ''));
      if (call.job !== 'dataforseo') return;
      now += 11 * minute;
      await clock.tick();
      left--;
      if (left === 1) throw Object.assign(new Error('The part was cut off.'), { retry: true });
      return left > 0 ? 'unfinished' : undefined;
    } });
  try {
    await clock.tick(); await clock.whenIdle();
    assert.deepEqual(runs, ['dataforseo', 'counters', 'dataforseo', 'counters']);
    // A part that was cut off is tried again a minute later.
    now += minute;
    await clock.tick(); await clock.whenIdle();
    assert.deepEqual(runs.slice(4), ['dataforseo', 'dataforseo-recovery', 'counters']);
    // A person's collection starts at once. Its later parts take their turn.
    left = 4; runs.length = 0;
    await clock.start('only', 'dataforseo');
    await clock.whenIdle();
    assert.deepEqual(runs.slice(0, 4), ['dataforseo by hand', 'counters', 'dataforseo by hand', 'counters']);
  } finally { await clock.close(); }
});

test('a collection whose searches the provider works on looks again after five minutes, and at once after a restart', async () => {
  const due = Date.parse('2026-12-28T12:45:00Z'), minute = 60_000;
  let now = due, left = 3, open;
  const runs = [];
  const start = () => customerScheduleClock({ workspaces: [{ workspaceId: 'only' }], now: () => now, warn() {},
    read: async () => [{ job: 'dataforseo', schedule: { enabled: true, cron: '45 12 * * 1' }, assets: [null], ...(open ? { open, availableFrom: Infinity } : {}) }],
    async run() { runs.push((now - due) / minute); return --left > 0 ? 'waiting' : undefined; } });
  let clock = start();
  const look = async () => { await clock.tick(); await clock.whenIdle(); };
  try {
    await look();
    now += 4 * minute; await look();
    assert.deepEqual(runs, [0]);
    now += minute; await look();
    assert.deepEqual(runs, [0, 5]);
    await clock.close();
    open = { scheduledAt: new Date(due).toISOString(), manual: false };
    now += minute; clock = start(); await look();
    open = undefined;
    now += 10 * minute; await look();
    assert.deepEqual(runs, [0, 5, 6]);
  } finally { await clock.close(); }
});

test('a weekly paid collection that comes due waits for the one a person started before it', async () => {
  let now = Date.parse('2026-12-27T23:00:00Z'), left = 4;
  const runs = [];
  const clock = customerScheduleClock({ workspaces: [{ workspaceId: 'only' }], now: () => now,
    read: async () => [{ job: 'dataforseo', schedule: { enabled: true, cron: '45 12 * * 1' }, assets: [null] }],
    async run(call) {
      runs.push([call.scheduledAt, call.manual === true]);
      if (!call.manual) return;
      now += 5 * 60 * 60_000;
      await clock.tick();
      return --left > 0 ? 'unfinished' : undefined;
    } });
  try {
    await clock.tick();
    await clock.start('only', 'dataforseo');
    await clock.whenIdle();
    assert.deepEqual(runs, [...Array(4).fill(['2026-12-27T23:00:00.000Z', true]), ['2026-12-28T12:45:00.000Z', false]]);
  } finally { await clock.close(); }
});

test('a paid collection the journal left open goes on after a restart, a person\'s own one too, and is queued once', async () => {
  const at = Date.parse('2026-12-28T15:20:00Z'), scheduledAt = '2026-12-28T14:07:11.250Z';
  let now = at, open = { scheduledAt, manual: true };
  const runs = [], end = Promise.withResolvers();
  const clock = customerScheduleClock({ workspaces: [{ workspaceId: 'only' }], now: () => now,
    read: async () => [{ job: 'dataforseo', schedule: { enabled: true, cron: '45 12 * * 1' }, assets: [null], open, availableFrom: Infinity }],
    run(call) {
      runs.push([call.scheduledAt, call.manual === true]);
      return end.promise;
    } });
  try {
    await clock.tick();
    // The hourly look at the journal finds it open again while that part still runs.
    now += 60 * 60_000;
    await clock.tick();
    open = undefined;
    end.resolve();
    await clock.whenIdle();
    assert.deepEqual(runs, [[scheduledAt, true]]);
    now += 60 * 60_000;
    await clock.tick(); await clock.whenIdle();
    assert.equal(runs.length, 1);
  } finally { await clock.close(); }
});
