import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ANALYSIS_JOB_PREFIX as PREFIX, customerScheduleClock } from './customer-schedule-tick.mjs';
import { localCustomerAnalysisWorkflows } from './local-customer-analysis-workflows.mjs';

const MANUAL = PREFIX + '00000000-0000-4000-8000-000000000001', WEEKLY = PREFIX + '00000000-0000-4000-8000-000000000002';

test('a waiting analysis with room starts at the next hourly look, and never by itself afterwards', async () => {
  let now = Date.parse('2026-12-07T08:20:00Z'), ready = false;
  const runs = [];
  const clock = customerScheduleClock({ workspaces: [{ workspaceId: 'east' }], now: () => now,
    read: async () => {
      const open = ready ? { open: { scheduledAt: new Date(now).toISOString() } } : {};
      return [{ job: WEEKLY, assets: [null], availableFrom: 0, schedule: { enabled: true, cron: '0 9 * * 1', timezone: 'UTC' }, ...open },
        ...(ready ? [{ job: MANUAL, assets: [null], manualOnly: true, schedule: { enabled: true, cron: '0 0 * * *', timezone: 'UTC' }, ...open }] : [])];
    },
    async run({ job, scheduledAt }) { runs.push([new Date(now).toISOString().slice(11, 16), job, scheduledAt]); ready = false; },
    warn: assert.fail });
  try {
    for (let minute = 0; minute < 24 * 60; minute++, now += 60_000) {
      if (minute === 101) ready = true;
      await clock.tick(); await clock.whenIdle();
    }
  } finally { await clock.close(); }
  assert.deepEqual(runs, [['09:00', WEEKLY, '2026-12-07T09:00:00.000Z'],
    ['11:00', WEEKLY, '2026-12-07T11:00:00.000Z'], ['11:00', MANUAL, '2026-12-07T11:00:00.000Z']]);
});

test('weekly analyses stay planned when the waiting ones cannot be read', async t => {
  const warned = t.mock.method(console, 'warn', () => {});
  const row = (id, trigger) => ({ workflow_id: id.slice(PREFIX.length), enabled: true, updated_at: '2026-12-01T00:00:00Z', trigger_config: JSON.stringify(trigger) });
  const rows = [row(MANUAL, { kind: 'manual' }), row(WEEKLY, { kind: 'weekly', weekday: 1, hour: 9, minute: 30, timeZone: 'Etc/UTC' })];
  let reads = 0;
  const store = { read: work => work({ workspaceId: 'east', query: async () => { if (reads++) throw new Error('Synthetic outage.'); return rows; } }) };
  const analysis = localCustomerAnalysisWorkflows({ sourceRoot: '/nowhere', root: '/nowhere' });
  assert.deepEqual(await analysis.targets(store), [{ job: WEEKLY, assets: [null], availableFrom: Date.parse('2026-12-01T00:00:00Z'),
    schedule: { enabled: true, cron: '30 9 * * 1', timezone: 'Etc/UTC' } }]);
  assert.equal(warned.mock.callCount(), 1);
});
