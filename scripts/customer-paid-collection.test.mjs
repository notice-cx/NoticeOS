import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { longestWaits, openPaidSchedule } from './test/customer-paid-schedule.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const at = text => Date.parse(`2026-12-${text}:00Z`);
const DUE = at('28T12:45');

// The parts of a collection, their stops and their failures are tested on live searches, which take
// long enough to fill more than one part, as those of the Google AI Mode report do. How the queue
// takes the same is in workers/ingest/test/serp-panel-queue.test.ts.
async function monday(options, work) {
  const root = testFixtureRoot('n-paid-');
  let server;
  try {
    server = await openPaidSchedule(root, { startAt: DUE - 45 * MINUTE, live: true, ...options });
    options.before?.(server);
    await server.start();
    await work(server);
  } finally {
    try { await server?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  }
}
/** Each run of the weekly collection: its part, and how it ended. */
const parts = server => server.log.filter(line => line.job === 'dataforseo' && line.event === 'job')
  .map(line => ({ part: Number(line.occurrence.split('/')[2] ?? 1), state: line.state }));
/** Each report built since the collection was due: the site, the day, and how many of its searches the build could read. */
const built = server => server.runs.filter(run => run.job === 'panel-refresh' && run.due >= DUE)
  .map(run => [run.asset, new Date(run.at).toISOString().slice(0, 10), run.collected]);
const saved = server => server.archives().map(({ site, status, rows, date }) => [site, status, Number(rows), date]);

test('a collection longer than one run may take finishes in parts, past a failed one, while the other jobs keep running', { timeout: 120_000 }, async () => {
  const sites = { 'alpha.example': 7, 'beta.example': 7, 'gamma.example': 7 };
  const refused = [];
  await monday({ sites, googleArchives: 1, part: number => {
    // The fourth paid run, the recovery's among them, is the collection's third part.
    if (number === 4) { refused.push(number); return new Response(null, { status: 503 }); }
  } }, async server => {
    await server.running(at('28T16:00'));
    assert.equal(server.purchases.length, 42);
    assert.deepEqual(server.repeated(), []);
    assert.deepEqual(saved(server), Object.keys(sites).map(site => [site, 'success', 14, '2026-12-28']));
    assert.equal(refused.length, 1);
    const runs = parts(server);
    assert.deepEqual(runs.map(run => run.part), runs.map((_, index) => index + 1));
    assert.deepEqual(runs.filter(run => run.state !== 'succeeded').map(run => [run.part, run.state]), [[3, 'uncertain']]);
    const waits = longestWaits(server.runs, DUE);
    assert.ok(waits.counters !== undefined && waits.freshness !== undefined && waits['panel-refresh'] !== undefined);
    assert.ok(Math.max(...Object.values(waits)) <= 15, JSON.stringify(waits));
    // Nothing is left, so a restart starts no further part.
    await server.stop();
    await server.start();
    await server.running(at('28T17:00'));
    assert.equal(parts(server).length, runs.length);
    assert.equal(server.purchases.length, 42);
    // The day's reports came before the end of the collection, so each was built once more after it.
    assert.deepEqual(built(server).slice(-3), Object.keys(sites).map(site => [site, '2026-12-28', 14]));
    assert.equal(built(server).length, 6);
  });
});

test('the weekly collection hands every search in to the queue, and a later part stores the reports before they are built', { timeout: 120_000 }, async () => {
  const sites = { 'alpha.example': 7, 'beta.example': 7, 'gamma.example': 7 };
  await monday({ sites, live: false, searchMs: 1_000, otherMs: 1_000 }, async server => {
    await server.running(DUE + HOUR);
    assert.equal(server.purchases.length, 42);
    assert.ok(server.purchases.every(({ request }) => request.startsWith('/v3/serp/google/organic/task_post ')));
    assert.equal(new Set(server.purchases.map(({ request }) => { const [{ keyword, device }] = JSON.parse(request.slice(request.indexOf(' '))); return `${keyword} ${device}`; })).size, 42);
    assert.deepEqual(saved(server), Object.keys(sites).map(site => [site, 'success', 14, '2026-12-28']));
    assert.deepEqual(server.rows('SELECT DISTINCT provider_cost_usd::float AS cost, provider_completed AS done FROM noticeos.dataforseo_request_charges'), [{ cost: '0.0024', done: 't' }]);
    // The collection waits for the answers between its parts, and the reports of 13:10 have them.
    assert.ok(parts(server).length > 1);
    assert.deepEqual(built(server), Object.keys(sites).map(site => [site, '2026-12-28', 14]));
  });
});

test('past days and a briefing a person asks for during a collection run after its current search', { timeout: 120_000 }, async () => {
  const sites = { 'alpha.example': 12, 'beta.example': 12 }, asked = [];
  let server;
  await monday({ sites, googleArchives: 1, briefings: true, before: opened => { server = opened; }, answer(call) {
    // Each is asked for while a search runs, early in a part.
    if (call.index === 12) asked.push({ at: call.at, job: 'signal-dumps', answer: server.schedules.pastDays({ asset: 'alpha.example',
      families: ['visitor-devices'], start: '2026-11-18', end: '2026-12-16' }) });
    if (call.index === 25) asked.push({ at: call.at, job: 'portfolio-brief', answer: server.schedules.start(server.binding.workspaceId, 'portfolio-brief',
      undefined, { evidence: { asOf: new Date(server.clock.now()).toISOString(), facts: [] } }) });
  } }, async () => {
    await server.running(at('28T16:00'));
    assert.deepEqual(await Promise.all(asked.map(({ answer }) => answer)).then(([days, briefing]) => [days.missing, briefing.error]), [[], undefined]);
    const runs = server.runs.filter(run => run.asked);
    assert.deepEqual(runs.map(run => run.job), asked.map(({ job }) => job));
    // One search takes 81 seconds.
    runs.forEach((run, index) => assert.ok(run.at - asked[index].at <= 2 * 81_000, `${run.job}: ${run.at - asked[index].at}`));
    assert.equal(server.purchases.length, 48);
    assert.deepEqual(server.repeated(), []);
    assert.deepEqual(saved(server), Object.keys(sites).map(site => [site, 'success', 24, '2026-12-28']));
    const waits = longestWaits(server.runs, DUE);
    assert.ok(waits.counters !== undefined && Math.max(...Object.values(waits)) <= 15, JSON.stringify(waits));
  });
});

test('a collection cut off by an update, then by a crash, goes on that day and buys nothing twice', { timeout: 120_000 }, async () => {
  const sites = { 'alpha.example': 3, 'beta.example': 6, 'gamma.example': 6 };
  let server;
  await monday({ sites, answer(call) {
    if (call.index === 9) void server.stop();
    if (call.index === 21) return server.kill();
  } }, async opened => {
    server = opened;
    await server.running(DUE + HOUR);
    assert.equal(server.purchases.length, 10);
    assert.deepEqual(saved(server), [['alpha.example', 'success', 6, '2026-12-28']]);
    // The settings are newer than Monday's due time: the journal alone shows the collection had begun.
    await server.start({ resumeSince: server.clock.now() });
    await server.running(server.clock.now() + HOUR);
    assert.equal(server.purchases.length, 22);
    await server.start({ resumeSince: server.clock.now() });
    // The crashed run still holds its claim, which nobody may take before it runs out.
    await server.running(server.clock.now() + 10 * MINUTE);
    assert.equal(server.purchases.length, 22);
    server.db.cluster.run(`UPDATE noticeos.hosted_job_occurrences SET lease_expires_at=clock_timestamp() WHERE state='running'`);
    await server.running(server.clock.now() + 2 * HOUR);
    assert.equal(server.purchases.length, 30);
    assert.deepEqual(server.repeated(), []);
    // The search each stop cut off may have been billed, so it is missing rather than bought again.
    assert.deepEqual(saved(server), [['alpha.example', 'success', 6, '2026-12-28'],
      ['beta.example', 'success', 11, '2026-12-28'], ['beta.example', 'error', 0, '2026-12-28'],
      ['gamma.example', 'success', 11, '2026-12-28'], ['gamma.example', 'error', 0, '2026-12-28']]);
    assert.deepEqual(server.rows(`SELECT count(*)::int AS n FROM noticeos.dataforseo_request_charges WHERE provider_cost_usd IS NULL`), [{ n: '2' }]);
  });
});

test('a restart after the day\u2019s reports were built still has them built again at the end of the collection', { timeout: 120_000 }, async () => {
  const sites = { 'alpha.example': 7, 'beta.example': 7, 'gamma.example': 7 };
  let server;
  await monday({ sites, answer: call => { if (call.index === 35) void server.stop(); } }, async opened => {
    server = opened;
    await server.running(DUE + HOUR);
    assert.equal(built(server).length, 3);
    const before = parts(server).length;
    await server.start();
    await server.running(DUE + 2 * HOUR);
    assert.equal(parts(server).length, before + 1);
    assert.deepEqual(built(server).slice(3).map(([site, , rows]) => [site, rows]), [['alpha.example', 14], ['beta.example', 14], ['gamma.example', 13]]);
  });
});

test('sites that an interrupted collection did not finish are shown as failing, with the reason, and the daily recovery finishes the half-bought one', { timeout: 120_000 }, async () => {
  const sites = { 'alpha.example': 2, 'beta.example': 2, 'gamma.example': 2 };
  let server;
  await monday({ sites, answer: call => { if (call.index === 5) void server.stop(); } }, async opened => {
    server = opened;
    await server.running(DUE + 30 * HOUR);
    await server.start({ resumeSince: server.clock.now() });
    await server.running(server.clock.now() + 5 * MINUTE);
    assert.equal(server.purchases.length, 6);
    const failures = server.archives().filter(row => row.status === 'error');
    assert.deepEqual(failures.map(row => [row.site, row.error_code]), [['beta.example', 'dataforseo_collection_incomplete'],
      ['gamma.example', 'dataforseo_collection_incomplete']]);
    assert.ok(failures.every(row => /interrupted/u.test(row.error_message)));
    const health = (await server.health()).filter(item => item.provider === 'dataforseo' && item.report === 'serp-panel');
    assert.deepEqual(health.map(item => [item.asset, item.state, item.failure]).sort(),
      [['alpha.example', 'healthy', null], ['beta.example', 'failing', 'incomplete-report'], ['gamma.example', 'failing', 'incomplete-report']]);

    await server.running(at('30T12:45'));
    // The search that the stop cut off may have been billed, so it is not bought again.
    assert.deepEqual(saved(server).filter(([site, status]) => site !== 'alpha.example' && status === 'success'), [['beta.example', 'success', 3, '2026-12-28']]);
    assert.equal(server.purchases.length, 8);
    assert.deepEqual(server.repeated(), []);
  });
});

test('a provider that fails for some minutes costs the collection a few searches, not its sites', { timeout: 120_000 }, async () => {
  const sites = { 'alpha.example': 9, 'beta.example': 9, 'gamma.example': 9 }, back = DUE + 7 * MINUTE;
  await monday({ sites, searchMs: 2_000, answer: call => call.at < back ? new Response(null, { status: 500 }) : undefined }, async server => {
    await server.running(DUE + HOUR);
    // Three searches a part, and a longer wait before each next one: 1, 2 and 4 minutes.
    assert.equal(server.purchases.filter(call => call.at < back).length, 9);
    assert.equal(server.purchases.length, 54);
    // The collection ended just before the day's reports, which are not built twice.
    assert.deepEqual(built(server), [['alpha.example', '2026-12-28', 9], ['beta.example', '2026-12-28', 18], ['gamma.example', '2026-12-28', 18]]);
    assert.deepEqual(server.repeated(), []);
    assert.deepEqual(saved(server), [['beta.example', 'success', 18, '2026-12-28'], ['gamma.example', 'success', 18, '2026-12-28'],
      ['alpha.example', 'success', 9, '2026-12-28'], ['alpha.example', 'error', 0, '2026-12-28']]);
  });
});

// A free answer may be asked for again. One that never came may have been billed, so it is not.
for (const [failure, answer, askedAgain] of [
  ['refused for free', () => Response.json({ status_code: 50000, cost: 0, tasks: [] }, { status: 429, headers: { 'retry-after': '3600' } }), true],
  ['never answered', () => Promise.reject(new TypeError('fixture connection lost')), false],
]) test(`a site whose searches are ${failure} all day waits for the other sites`, { timeout: 120_000 }, async () => {
  const sites = { 'alpha.example': 30, 'beta.example': 6, 'gamma.example': 6 }, others = ['beta.example', 'gamma.example'];
  await monday({ sites, answer: call => call.site === 'alpha.example' ? answer() : undefined }, async server => {
    await server.running(DUE + 3 * HOUR);
    assert.deepEqual(saved(server), others.map(site => [site, 'success', 12, '2026-12-28']));
    // Down until the time for the collection is over: the next start records what is missing.
    await server.stop();
    await server.clock.moveTo(DUE + 24 * HOUR);
    await server.start();
    await server.running(DUE + 24.5 * HOUR);
    assert.deepEqual(saved(server).slice(2), [['alpha.example', 'error', 0, '2026-12-28']]);
    const repeated = server.repeated();
    assert.equal(repeated.length > 0, askedAgain);
    assert.ok(repeated.every(request => request.includes('alpha term')));
  });
});

test('a schedule paused during a collection buys nothing more, and the collection ends once it is on again', { timeout: 120_000 }, async () => {
  const sites = { 'alpha.example': 1, 'beta.example': 7, 'gamma.example': 6 };
  const weekly = enabled => server.setSchedules({ dataforseo: { enabled, cron: '45 12 * * 1' } });
  let server;
  await monday({ sites, before: opened => { server = opened; }, answer(call) {
    if (call.index === 5) weekly(false);
    // The first site's searches are refused, without a bill.
    if (call.site === 'alpha.example') return Response.json({ status_code: 20000, cost: 0,
      tasks: [{ status_code: 40501, status_message: 'Fixture refusal.', cost: 0, result: null }] });
  } }, async () => {
    await server.running(at('28T13:30'));
    assert.equal(server.purchases.length, 8);
    weekly(true);
    await server.running(at('28T16:00'));
    assert.equal(server.purchases.length, 28);
    assert.deepEqual(server.repeated(), []);
    assert.deepEqual(saved(server), [['alpha.example', 'error', 0, '2026-12-28'], ['beta.example', 'success', 14, '2026-12-28'],
      ['gamma.example', 'success', 12, '2026-12-28']]);
    // The first part recorded the failure. The last one still shows it, and ends the collection.
    const last = server.log.filter(line => line.job === 'dataforseo' && line.event === 'job').at(-1);
    assert.deepEqual([last.state, last.failed, last.unfinished], ['exhausted', 1, 0]);
  });
});

test('a collection whose first part never got to start is still collected, and only under the names the clock writes', { timeout: 120_000 }, async () => {
  const due = new Date(DUE).toISOString();
  await monday({ sites: { 'alpha.example': 1 }, startAt: DUE + 10 * MINUTE,
    before: server => server.record('dataforseo', due + '/workspace', 'exhausted', { attempt: 5 }) }, async server => {
    await server.running(DUE + 30 * MINUTE);
    assert.deepEqual(parts(server), [{ part: 2, state: 'succeeded' }]);
    assert.equal(server.purchases.length, 2);
    // Each name is claimed in the journal, so only the name itself can be refused.
    const status = async (job, name, step) => { server.record(job, name, 'running', { step }); return server.ask(job, name); };
    for (const name of ['/', '/1', '/02', '/2e0', '/3/3', '/-2', '/x']) assert.equal(await status('dataforseo', due + '/workspace' + name, 'search'), 403, name);
    assert.equal(await status('dataforseo', due + '/workspace/3', 'search'), 200);
    assert.equal(await status('counters', due + '/workspace/2', 'collect'), 403);
    assert.equal(await status('counters', due + '/workspace', 'collect'), 200);
    assert.equal(server.purchases.length, 2);
  });
});

test('an update in the middle of the week buys nothing for a run the older version left, and the next Mondays are collected', { timeout: 120_000 }, async () => {
  const sites = { 'alpha.example': 2, 'beta.example': 2, 'gamma.example': 2 }, names = Object.keys(sites), WEEK = 7 * 24 * HOUR;
  // What the journal calls a paid run from before collections had parts.
  const version = 'd936df91375181e41fb699165ef619fb756756fa15ee05bd166d127ecad9d347';
  const successes = (server, date) => saved(server).filter(([, status, rows, day]) => status === 'success' && rows === 4 && day === date).map(([site]) => site);
  let server;
  await monday({ sites, startAt: DUE - WEEK - 45 * MINUTE, answer: call => { if (call.index === 5) void server.stop(); } }, async opened => {
    server = opened;
    // The older version is cut off after the first site, and so is the collection a person starts on Saturday.
    await server.running(DUE - WEEK + HOUR);
    assert.deepEqual(successes(server, '2026-12-21'), ['alpha.example']);
    assert.equal(server.purchases.length, 6);
    server.db.cluster.run(`UPDATE noticeos.hosted_job_occurrences SET definition_hash=:'version' WHERE lane LIKE 'dataforseo%'`, { vars: { version } });
    server.record('dataforseo-recovery', '2026-12-26T12:15:00.000Z/workspace', 'uncertain', { version });
    server.record('dataforseo', 'manual/2026-12-26T20:00:00.000Z/workspace', 'uncertain', { version });
    const update = at('27T10:00');
    await server.running(update);
    await server.start({ resumeSince: update });
    // The day's recovery runs too.
    await server.running(at('27T13:30'));
    assert.equal(server.purchases.length, 6);
    await server.stop();
    await server.running(DUE - 5 * MINUTE);
    await server.start({ resumeSince: update });
    await server.running(DUE + HOUR);
    assert.equal(server.purchases.length, 18);
    assert.deepEqual(successes(server, '2026-12-28'), names);
    // The Monday after is missed on the new version, and collected when the app is back.
    await server.stop();
    await server.running(DUE + WEEK + HOUR);
    await server.start({ resumeSince: update });
    await server.running(DUE + WEEK + 2 * HOUR);
    assert.equal(server.purchases.length, 30);
    assert.deepEqual(successes(server, '2027-01-04'), names);
  });
});

test('a Monday missed while the app was down is collected on its return, unless paid collection had never run before', { timeout: 120_000 }, async () => {
  const WEEK = 7 * 24 * HOUR, missed = { resumeSince: DUE - WEEK };
  const root = testFixtureRoot('n-paid-');
  let server;
  try {
    server = await openPaidSchedule(root, { startAt: DUE + HOUR, sites: { 'alpha.example': 1 }, live: true });
    await server.start(missed);
    await server.running(DUE + 2 * HOUR);
    assert.equal(server.purchases.length, 0);
    await server.stop();
    await server.running(DUE + WEEK - 10 * MINUTE);
    await server.start(missed);
    await server.running(DUE + WEEK + HOUR);
    assert.equal(server.purchases.length, 2);
    await server.stop();
    await server.running(DUE + 2 * WEEK + HOUR);
    await server.start(missed);
    await server.running(DUE + 2 * WEEK + 2 * HOUR);
    assert.equal(server.purchases.length, 4);
    assert.deepEqual(saved(server), [['alpha.example', 'success', 2, '2027-01-04'], ['alpha.example', 'success', 2, '2027-01-11']]);
  } finally {
    try { await server?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  }
});
