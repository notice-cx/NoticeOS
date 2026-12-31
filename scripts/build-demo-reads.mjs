// Build the public sample from a new development database on a private socket.
// Only explicit local GET responses cross into the browser artifact.
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { openWorkspaceStore } from '../packages/postgres/src/store.mts';
import integrations from '../config/integrations.json' with { type: 'json' };
import { createDemoCalendar } from './demo-calendar.mts';
import { createDemoRealtime } from './demo-realtime.mts';
import { createDemoActivity } from './demo-activity.mts';
import { demoIntegrationAssets, demoSchedules, generateDemoDisplay } from './demo-display.mts';
import { generateDemoScenario, shiftDemoDay } from './demo-scenario.mts';
import { fillDemo } from './demo-store.mts';
import { SCHEDULED_JOBS } from './scheduled-jobs.mts';
import { withSampleWorkspace } from './start-development.mjs';
import { captureWorkflowOutput } from './workflow-output.mts';
import { stepResult } from './workflow-trace.mts';
import { BACKUP_PARTS } from '../packages/contract/src/backup-evidence.mts';

const cutoff = '2026-10-16T12:00:00.000Z';
const now = new Date(cutoff);

async function loadReaders(directory) {
  const tower = path.resolve(import.meta.dirname, '../apps/tower');
  const require = createRequire(path.join(tower, 'package.json'));
  const { build } = createRequire(require.resolve('wrangler/package.json'))('esbuild');
  const outfile = path.join(directory, 'demo-readers.mjs');
  // Scope the sample clock to the compiled readers. The store, its timeouts
  // and the parent process always run on the real clock.
  await build({
    outfile, bundle: true, platform: 'node', format: 'esm', target: 'node24',
    plugins: [{ name: 'store', setup(builder) {
      builder.onResolve({ filter: /^@noticeos\/postgres(?:\/|$)/ }, ({ path }) => ({ path: require.resolve(path), external: true }));
    } }],
    define: { Date: 'SampleDate' },
    banner: { js: `class SampleDate extends Date {
      constructor(...args) { super(...(args.length ? args : [SampleDate.now()])); }
      static now() { return ${now.getTime()}; }
    }` },
    stdin: { resolveDir: tower, contents: `
      export { evaluatePulse, evaluateCodebaseRules, pickComparisonReport, DEFAULT_CODEBASE_RULE_THRESHOLDS } from '@noticeos/contract';
      export { handleStoredRead } from './worker/stored-read-route';
      export { handleHostedWorkflowRead } from './worker/hosted-workflow-read';
      export { resolveTowerConfig } from './worker/config-source';
      export { handleIntegrationProvidersRequest } from './worker/integrations-route';
      export { handleIntegrationHealthRequest } from './worker/connection-status-daily';
      export { getConfigDocuments, seedConfigDocuments } from '../../workers/ingest/src/config-store';
      export { writeInsightSnapshot } from '../../workers/ingest/src/insight-snapshots';
      export { runAssetZeroPulse } from '../../workers/ingest/src/db';
      export { listCredentialSummaries } from '../../workers/ingest/src/credentials';
      export { mediavineStatus } from '../../workers/ingest/src/mediavine';
      export { readIntegrationHealth } from '../../workers/ingest/src/integration-health-read';
      export { readPortfolioBrief } from '../../workers/ingest/src/portfolio-brief';
    ` },
  });
  return import(pathToFileURL(outfile).href);
}

// A past page-level comparison, separate from the decisions visitors can answer.
async function seedGuideResult(tx, scenario) {
  const { workspaceId, referenceDate } = scenario.manifest;
  const { id: asset } = scenario.assets.find(product => product.prefix === 'pw');
  const id = 'demo-pinwell-collections', ref = 'Google clicks to the collections guide';
  const change = shiftDemoDay(referenceDate, -32);
  const registered = change + 'T12:00:00Z', checked = shiftDemoDay(referenceDate, -2) + 'T12:00:00Z';
  const period = (offset, perDay) => ({
    start: shiftDemoDay(change, offset), end: shiftDemoDay(change, offset + 27),
    days: 28, span_days: 28, per_day: perDay, total: perDay * 28,
  });
  const before = period(-28, 25), after = period(1, 26);
  const delta = 100 * (after.per_day - before.per_day) / before.per_day;
  const thresholds = { ship: { direction: 'up', min_delta_pct: 10 }, kill: { direction: 'down', min_delta_pct: 10 } };
  await tx.execute(`INSERT INTO noticeos.annotations (workspace_id, asset_id, at, kind, ref, note, created_at)
    VALUES ($1::uuid, $2, $3::timestamptz, 'deploy', $4, 'Changed the title of the collections guide.', $3::timestamptz)`,
  [workspaceId, asset, registered, ref]);
  await tx.execute(`INSERT INTO noticeos.watch_windows (workspace_id, window_id, asset_id, ref_kind, ref,
    metric_integration, metric, scope, registered_at, baseline_start, baseline_end, check_offsets, thresholds,
    note, created_at, status, outcome, last_checked_at, closed_at, outcome_note)
    VALUES ($1::uuid, $2, $3, 'annotation', $4, 'gsc', 'clicks', '{"page":"/guides/collections"}'::jsonb,
      $5::timestamptz, $6::date, $7::date, ARRAY[28], $8::jsonb, 'Google clicks to the collections guide',
      $5::timestamptz, 'closed', 'inconclusive', $9::timestamptz, $9::timestamptz, 'Average daily clicks rose from 25 to 26 over 28 days. This comparison can’t tell us whether the new title caused the increase.')`,
  [workspaceId, id, asset, ref, registered, before.start, before.end, JSON.stringify(thresholds), checked]);
  await tx.execute(`INSERT INTO noticeos.watch_window_readings (workspace_id, window_id, offset_days, check_date,
    checked_at, final, baseline, post, delta_pct, pre_change_days)
    VALUES ($1::uuid, $2, 28, $3::date, $4::timestamptz, true, $5::jsonb, $6::jsonb, $7, 0)`,
  [workspaceId, id, after.end, checked, JSON.stringify(before), JSON.stringify(after), delta]);
}

// What one night's backup copied. On the failed night one product database
// was not copied, so nothing went on to the sync folder.
function backupStep({ assets }, at, finished, night, failed) {
  const products = assets.filter(asset => !asset.isOs).map(({ id }) => id);
  const total = { postgres: 1, r2: 1240 - night * 6, taskHub: 1, assets: products.length, history: 1, recovery: 3 };
  const targets = { taskHub: ['ntasks'], assets: products };
  const parts = BACKUP_PARTS.map(id => {
    const missed = failed && id === 'assets', named = targets[id] ?? [];
    return { id, status: missed ? 'failed' : 'completed', copied: total[id] - Number(missed), expected: total[id], targets: named, totalTargets: named.length };
  });
  const place = status => ({ path: null, context: 'backup-worker', status });
  const output = captureWorkflowOutput({ backup: { version: 1, startedAt: at, finishedAt: finished, complete: !failed,
    local: place('completed'), offsite: place(failed ? 'blocked' : 'completed'), parts } });
  return { attempt: 1, ...stepResult({ ok: !failed }), startedAt: at, finishedAt: finished, output };
}

// Three weeks of nightly backups, one of them failed. The Wall reads a
// workspace's runs from one table and Workflows from the other two.
async function seedBackups(tx, scenario) {
  const { workspaceId, referenceDate } = scenario.manifest;
  for (let night = 20; night >= 0; night--) {
    const at = shiftDemoDay(referenceDate, -night) + 'T04:00:00.000Z', failed = night === 6;
    const finished = new Date(Date.parse(at) + (failed ? 41 : 96 + night) * 1000).toISOString();
    const state = failed ? 'exhausted' : 'succeeded', lease = randomUUID();
    await tx.execute(`INSERT INTO noticeos.job_runs(workspace_id,job,started_at,finished_at,outcome,recorded_at)
      VALUES($1::uuid,'backup',$2::timestamptz,$3::timestamptz,$4,$3::timestamptz)`,
    [workspaceId, at, finished, failed ? 'failed' : 'ran']);
    await tx.execute(`INSERT INTO noticeos.hosted_job_occurrences(workspace_id,lane,occurrence,service_id,definition_hash,input_hash,state,attempt,lease_id,lease_expires_at,steps)
      VALUES($1::uuid,'backup',$2,$3::uuid,$4,$4,$5,1,$6::uuid,$7::timestamptz,$8::jsonb)`,
    [workspaceId, at, randomUUID(), 'a'.repeat(64), state, lease, finished, JSON.stringify({ backup: backupStep(scenario, at, finished, night, failed) })]);
    await tx.execute(`INSERT INTO noticeos.hosted_job_attempts(workspace_id,lane,occurrence,attempt,lease_id,state,started_at,finished_at)
      VALUES($1::uuid,'backup',$2,1,$3::uuid,$4,$5::timestamptz,$6::timestamptz)`, [workspaceId, at, lease, state, at, finished]);
  }
  // Without a scheduler's report the page calls every job's state unknown.
  const { cron } = SCHEDULED_JOBS.find(job => job.id === 'backup');
  await tx.execute(`INSERT INTO noticeos.hosted_scheduler_status(workspace_id,service_id,session_id,observed_at,running,payload)
    VALUES($1::uuid,$2::uuid,$3::uuid,$4::timestamptz,true,$5::jsonb)`,
  [workspaceId, randomUUID(), randomUUID(), cutoff, JSON.stringify({ updatedAt: cutoff, error: null, overrides: null, onlyListedJobs: true,
    registeredJobs: ['backup'], jobs: [{ id: 'backup', enabled: true, cron, nextRun: shiftDemoDay(referenceDate, 1) + 'T04:00:00.000Z' }] })]);
}

async function sample(store, scenario, readers, developmentProfile) {
  const { workspaceId } = scenario.manifest;
  const env = { STORE: store, NOTICEOS_WORKSPACE_PROFILE: 'demo', NOTICEOS_DEMO_WORKSPACE_ID: workspaceId };
  await store.write(tx => fillDemo(tx, scenario, {
    evaluatePulse: readers.evaluatePulse, codebaseRules: readers,
    developmentProfile,
  }));
  await store.write(tx => seedGuideResult(tx, scenario));
  const activity = createDemoActivity(scenario);
  for (const report of activity.withBots(activity.seededReports())) {
    const result = await readers.writeInsightSnapshot(env, JSON.stringify(report), now.getTime());
    if (!result.ok) throw new Error(`Could not seed a sample report for ${report.asset}.`);
  }
  if (!await readers.runAssetZeroPulse(env, now.getTime())) throw new Error('Missing sample system report.');
  await store.write(tx => seedBackups(tx, scenario));
  const register = { catalog: integrations.catalog, assets: demoIntegrationAssets(scenario) };
  const documents = {
    ...generateDemoDisplay(scenario),
    'config/integrations.json': register,
    'config/serp-panel.json': { assets: {} },
    'config/ga4-custom-dimensions.json': { assets: {} },
  };
  const seeded = await readers.seedConfigDocuments(env, { actor: 'synthetic-demo-seeder', documents }, now.getTime());
  if (!seeded.ok || seeded.skipped.length) throw new Error(`Could not seed sample settings. ${JSON.stringify(seeded.refused)}`);
  const config = await readers.resolveTowerConfig({ getConfigDocuments: files => readers.getConfigDocuments(env, files) }, {
    osTimeZone: 'UTC', monthlyCaps: { dataUsd: 25 }, flagDefaults: {}, operatorRateUsdPerMin: 2, findingFloorUsd: 25,
    integrations: register, schedules: demoSchedules(), beads: { spokes: [], local: false },
    pullConfig: [], domainOrders: [], recurringCosts: [], entities: [], dashboard: {},
    counters: { assets: {} }, serpPanel: { assets: {} }, signalPanels: { assets: {} },
    valueEvents: { assets: {} }, ga4EventParams: { assets: {} },
  });
  if (!config.storeAvailable) throw new Error('The sample settings could not be read.');
  const reads = {
    '/api/calendar/upcoming': createDemoCalendar(scenario).read(now.getTime()),
    '/api/ga4/realtime': createDemoRealtime(scenario).read(now.getTime()),
    '/api/portfolio-brief': await readers.readPortfolioBrief(env),
    '/api/config': { writable: false, reason: null, sources: config.sources },
  };
  const request = route => new Request(new URL(route, 'https://demo.example'));
  async function record(route, response) {
    if (!response?.ok) throw new Error(`Could not build ${route} (${response?.status ?? 'no handler'}).`);
    reads[route] = await response.json();
  }
  const stored = route => readers.handleStoredRead(request(route), {
    store, config: async () => config, compiledTimeZone: 'UTC', balances: true, reportGa4Today: true, backupPreview: true,
  });
  for (const route of [
    '/api/wall', '/api/wall/feed', '/api/financials', '/api/alerts/history', '/api/alerts/daily',
    '/api/alerts/rules', '/api/settings', '/api/integrations', ...scenario.assets.map(asset => `/api/assets/${asset.id}`),
  ]) await record(route, await stored(route));
  // Filtering in a tab requires the complete settled archive.
  if (reads['/api/alerts/history'].hasMore) throw new Error('The sample alert history exceeds one page.');
  if (!reads['/api/wall'].system.hasPulse) throw new Error('Missing sample system report on the home page.');
  for (const period of reads['/api/financials'].periods) {
    const route = `/api/financials?period=${period}`;
    await record(route, await stored(route));
    if (reads[route].period !== period) throw new Error('Unexpected sample financial period.');
  }
  for (const route of ['/api/workflows', '/api/scheduled-jobs']) {
    await record(route, await readers.handleHostedWorkflowRead(request(route), store, now.getTime(), undefined, workspaceId));
  }
  const backups = reads['/api/workflows'].workflows.find(({ id }) => id === 'backup');
  if (backups?.runs.length !== 21) throw new Error('Missing sample backups on Workflows.');
  // An opened run changes only these two fields of the list's own answer.
  for (const { id, state } of backups.runs) {
    const route = `/api/workflows?run=${encodeURIComponent(id)}`;
    await record(route, await readers.handleHostedWorkflowRead(request(route), store, now.getTime(), undefined, workspaceId));
    const { selectedRun, backup } = reads[route];
    if (selectedRun?.id !== id || selectedRun.state !== state || backup?.runId !== id) throw new Error(`The sample backup ${id} does not open.`);
    // The reader drops a sentence that no real backup writes.
    if (!selectedRun.steps?.[0]?.summary) throw new Error(`The sample backup ${id} opens without its result in words.`);
    reads[route] = { selectedRun, backup };
  }
  for (const { id } of scenario.assets.filter(asset => !asset.isOs)) {
    reads[`/api/integrations/mediavine/status?asset=${encodeURIComponent(id)}`] = {
      ok: true, value: await readers.mediavineStatus(env, id),
    };
  }
  const providers = '/api/integrations/providers';
  await record(providers, await readers.handleIntegrationProvidersRequest(request(providers), {
    listCredentialSummaries: () => readers.listCredentialSummaries(env),
  }, config.integrations, now));
  // Allow synthetic connection statuses, never values or credential metadata.
  if (reads[providers].keyPresent !== false || reads[providers].providers.some(({ credential: c }) =>
    !['demo', 'none'].includes(c.source) || c.fields.length || c.assetsHeld.length || c.auth !== null
    || c.metadata !== null || c.keyVersion !== null || c.lastError !== null)) throw new Error('Unsafe sample provider state.');
  const health = '/api/integrations/health';
  await record(health, await readers.handleIntegrationHealthRequest(request(health), {
    integrationHealth: () => readers.readIntegrationHealth(env),
  }, store, now));
  return { cutoff, workspaceId, reads };
}

export async function buildDemoReads() {
  const scenario = generateDemoScenario({ portfolio: 'hosted', seed: 'portfolio-v1', cutoff, release: '1'.repeat(40) });
  const { workspaceId } = scenario.manifest;
  return withSampleWorkspace(workspaceId, async ({ root, address, developmentProfile }) => {
    const readers = await loadReaders(root);
    const store = openWorkspaceStore(address, { workspaceId });
    try { return await sample(store, scenario, readers, developmentProfile); }
    finally { await store.close(); }
  });
}

if (import.meta.main) {
  const output = process.argv[2];
  if (!output || !path.isAbsolute(output) || process.argv.length !== 3) throw new Error('Pass a new absolute output file.');
  writeFileSync(output, JSON.stringify(await buildDemoReads()), { flag: 'wx' });
}
