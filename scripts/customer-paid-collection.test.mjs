import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { longestWaits, openPaidSchedule } from './test/customer-paid-schedule.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const at = text => Date.parse(`2026-12-${text}:00Z`);
const DUE = at('28T12:45');

async function monday(options, work) {
  const root = testFixtureRoot('n-paid-');
  let server;
  try {
    server = await openPaidSchedule(root, { startAt: DUE - 45 * MINUTE, ...options });
    await server.start();
    await work(server);
  } finally {
    try { await server?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  }
}
/** Each run of the weekly collection: its part, and how it ended. */
const parts = server => server.log.filter(line => line.job === 'dataforseo' && line.event === 'job')
  .map(line => ({ part: Number(line.occurrence.split('/')[2] ?? 1), state: line.state }));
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

test('sites an interrupted collection never reached are shown as failing, with the reason', { timeout: 120_000 }, async () => {
  const sites = { 'alpha.example': 2, 'beta.example': 2, 'gamma.example': 2 };
  let server;
  await monday({ sites, answer: call => { if (call.index === 5) void server.stop(); } }, async opened => {
    server = opened;
    await server.running(DUE + 23 * HOUR);
    await server.start();
    await server.running(server.clock.now() + 5 * MINUTE);
    assert.equal(server.purchases.length, 6);
    const failures = server.archives().filter(row => row.status === 'error');
    assert.deepEqual(failures.map(row => [row.site, row.error_code]), [['beta.example', 'dataforseo_partial_collection_incomplete'],
      ['gamma.example', 'dataforseo_collection_incomplete']]);
    assert.ok(failures.every(row => /interrupted/u.test(row.error_message)));
    const health = (await server.health()).filter(item => item.provider === 'dataforseo' && item.report === 'serp-panel');
    assert.deepEqual(health.map(item => [item.asset, item.state, item.failure]).sort(),
      [['alpha.example', 'healthy', null], ['beta.example', 'failing', 'incomplete-report'], ['gamma.example', 'failing', 'incomplete-report']]);
  });
});

test('a Monday missed while the app was down is collected on its return, unless paid collection had never run before', { timeout: 120_000 }, async () => {
  const WEEK = 7 * 24 * HOUR, missed = { resumeSince: DUE - WEEK };
  const root = testFixtureRoot('n-paid-');
  let server;
  try {
    server = await openPaidSchedule(root, { startAt: DUE + HOUR, sites: { 'alpha.example': 1 } });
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
