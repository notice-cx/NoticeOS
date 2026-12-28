import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { openPaidSchedule } from './test/customer-paid-schedule.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const DUE = Date.parse('2026-12-28T12:45:00Z');

test('an update that switches on the AI Mode report after a finished weekly collection buys nothing before the next Monday', { timeout: 240_000 }, async () => {
  const root = testFixtureRoot('n-paid-');
  let server;
  try {
    server = await openPaidSchedule(root, { startAt: DUE - 45 * MINUTE, sites: { 'alpha.example': 2, 'beta.example': 1 } });
    const bought = () => server.purchases.map(({ site, report }) => `${site} ${report}`);
    const runs = job => server.log.filter(line => line.job === job && line.event === 'job').map(({ state, at }) => [state, new Date(at).toISOString().slice(0, 16)]);
    await server.start();
    await server.running(DUE + 2 * HOUR);
    const rankings = ['alpha.example', 'alpha.example', 'alpha.example', 'alpha.example', 'beta.example', 'beta.example'].map(site => `${site} serp-panel`);
    assert.deepEqual(bought(), rankings);

    // The update comes in the afternoon, with the report in the settings of one site.
    await server.stop();
    await server.running(DUE + 7 * HOUR);
    await server.start({ approved: { 'alpha.example': ['serp-panel', 'ai-mode'] } });
    // Tuesday's recovery at 12:15 UTC runs, and has nothing to buy.
    await server.running(DUE + DAY + HOUR);
    assert.deepEqual(runs('dataforseo-recovery').at(-1), ['succeeded', '2026-12-29T12:15']);
    // Another restart just before the next collection, whose day has its own recovery first.
    await server.stop();
    await server.running(DUE + 7 * DAY - HOUR);
    await server.start();
    await server.running(DUE + 7 * DAY - MINUTE);
    assert.deepEqual(runs('dataforseo-recovery').at(-1), ['succeeded', '2027-01-04T12:15']);
    assert.deepEqual(bought(), rankings);

    // On January 4, 2027 every site's rankings come first.
    await server.running(DUE + 7 * DAY + 2 * HOUR);
    assert.deepEqual(bought().slice(rankings.length), [...rankings, 'alpha.example ai-mode', 'alpha.example ai-mode']);
    assert.equal(server.purchases[rankings.length].at, DUE + 7 * DAY);
  } finally {
    try { await server?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  }
});
