// Build the public sample from a new development database on a private socket.
// Only explicit local GET responses cross into the browser artifact.
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { openWorkspaceStore } from '../packages/postgres/src/store.mjs';
import integrations from '../config/integrations.json' with { type: 'json' };
import { createDemoCalendar } from './demo-calendar.mjs';
import { createDemoRealtime } from './demo-realtime.mjs';
import { createDemoActivity } from './demo-activity.mjs';
import { demoIntegrationAssets, demoSchedules, generateDemoDisplay } from './demo-display.mjs';
import { generateDemoScenario } from './demo-scenario.mjs';
import { fillDemo } from './demo-store.mjs';
import { withSampleWorkspace } from './start-development.mjs';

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

async function sample(store, scenario, readers, developmentProfile) {
  const { workspaceId } = scenario.manifest;
  const env = { STORE: store, NOTICEOS_WORKSPACE_PROFILE: 'demo', NOTICEOS_DEMO_WORKSPACE_ID: workspaceId };
  await store.write(tx => fillDemo(tx, scenario, {
    evaluatePulse: readers.evaluatePulse, codebaseRules: readers,
    developmentProfile,
  }));
  for (const report of createDemoActivity(scenario).seededReports()) {
    const result = await readers.writeInsightSnapshot(env, JSON.stringify(report), now.getTime());
    if (!result.ok) throw new Error(`Could not seed a sample report for ${report.asset}.`);
  }
  if (!await readers.runAssetZeroPulse(env, now.getTime())) throw new Error('Missing sample system report.');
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
    osTimeZone: 'UTC', monthlyCaps: { dataUsd: 25 }, flagDefaults: {}, operatorRateUsdPerMin: 2,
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
    store, config: async () => config, compiledTimeZone: 'UTC', reportGa4Today: true, backupPreview: true,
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
    await record(route, await readers.handleHostedWorkflowRead(request(route), store, now.getTime()));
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
