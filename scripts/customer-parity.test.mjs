// The proof that moving to a customer server loses nothing on the pages people
// read: one made-up portfolio, with the same settings, is written into a
// standalone installation and into a customer workspace, and every read behind
// Home, the Wall, each site page view and Settings must answer the same, apart
// from the differences listed below. Addresses and jobs customer mode leaves
// out are listed in apps/tower/test/customer-mode-routes.ts.

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ASSET_DETAIL_VIEWS } from '../apps/tower/shared/asset-detail-views.ts';
import { openStore, openWorkspaceStore } from '../packages/postgres/src/store.mjs';
import { readDatabaseAddress } from './database-address.mjs';
import { buildDemoWorkerHelpers } from './demo-evaluator.mjs';
import { generateDemoScenario } from './demo-scenario.mjs';
import { fillDemo } from './demo-store.mjs';
import { readDevSecretBindings } from './dev-secrets.mjs';
import { startLocalCustomer } from './local-customer.mjs';
import { openDevelopmentStart } from './start-development.mjs';
import { startPlan } from './start.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';
import { customerBuild } from './test/customer-build.mjs';
import { browser, signIn } from './test/customer-browser.mjs';
import { availableCustomerPort, startOnAvailablePort } from './test/customer-ports.mjs';
import { skipWithoutPostgres } from './test/postgres-skip.mjs';
import { startThrowawayTower } from './tower-verify.mjs';

/** What customer mode answers differently on purpose. `at` is the path of keys,
 * `*` standing for any one key, index or id; `on` is where the field exists;
 * `when` narrows a one-sided path to the values it accepts. */
export const PAGE_DIFFERENCES = Object.freeze([
  { route: '/api/wall', at: ['assets', '*', 'reportedGa4Day'], on: 'customer',
    why: "The Wall's Today count comes from the server's periodic Google check; customer servers keep no minute-by-minute visitor history." },
  { route: '/api/wall', at: ['system', 'backupLastGoodAt'], on: 'home', when: value => value === null,
    why: 'This customer is not assigned server backups. Only the standalone installation reports a last copy.' },
  { route: '/api/wall', at: ['system', 'backupSchedule'], on: 'home',
    why: 'The customer has no server backup schedule. The standalone installation has its own.' },
  { route: '/api/wall', at: ['portfolioSummary'], on: 'customer',
    why: 'The Wall names the version and date of the portfolio summary a customer server keeps for agents.' },
  { route: '/api/integrations/health', at: ['items', '*'], on: 'home', when: item => ['ga4-realtime', 'ga4-comparison'].includes(item.capability),
    why: 'Realtime traffic and Activity comparison are the minute-by-minute visitor history, which only a home installation collects.' },
  { route: '/api/settings', at: ['taskHub', 'local'], on: 'both',
    why: 'The retired local task list exists only at home; customer tasks live in Ntasks.' },
  { route: '/api/settings', at: ['taskHub', 'spokes', '*', 'repo'], on: 'home',
    why: "Folders on the owner's computer that the retired local task list reads; a customer server has none." },
]);

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u;

/** Times set by this run itself, when rows were written or an answer made,
 * differ by seconds between the two installations and say nothing. */
function settled(value, since) {
  if (typeof value === 'string') return ISO.test(value) && Date.parse(value) >= since ? '<this run>' : value;
  if (Array.isArray(value)) return value.map(item => settled(item, since));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, settled(item, since)]));
  return value;
}

const identified = value => Array.isArray(value) && value.length > 0
  && value.every(item => item !== null && typeof item === 'object' && typeof item.id === 'string');

/** Every path where the two answers differ, as a list of keys, with which side
 * has it and, for a one-sided path, its value. Lists whose entries carry an
 * `id` are compared by id, so one missing entry does not make every later one
 * differ; their order is compared at `[...list, '(order)']`. */
export function differences(home, customer, at = []) {
  if (JSON.stringify(home) === JSON.stringify(customer)) return [];
  if (identified(home) && identified(customer)) {
    const byId = list => Object.fromEntries(list.map(item => [item.id, item]));
    const shared = list => list.map(item => item.id).filter(id => home.some(h => h.id === id) && customer.some(c => c.id === id));
    const order = JSON.stringify(shared(home)) === JSON.stringify(shared(customer)) ? [] : [{ at: [...at, '(order)'], on: 'both' }];
    return [...order, ...differences(byId(home), byId(customer), at)];
  }
  const object = value => value !== null && typeof value === 'object';
  if (!object(home) || !object(customer) || Array.isArray(home) !== Array.isArray(customer)) return [{ at, on: 'both' }];
  const found = [];
  for (const key of new Set([...Object.keys(home), ...Object.keys(customer)])) {
    const next = [...at, key];
    if (!Object.hasOwn(customer, key)) found.push({ at: next, on: 'home', value: home[key] });
    else if (!Object.hasOwn(home, key)) found.push({ at: next, on: 'customer', value: customer[key] });
    else found.push(...differences(home[key], customer[key], next));
  }
  return found;
}

const matches = (known, item) => {
  return known.route === item.route.split('?')[0] && known.on === item.on && known.at.length === item.at.length
    && known.at.every((part, index) => part === '*' || part === item.at[index]) && (known.when?.(item.value) ?? true);
};

test('a portfolio answers the same at home and in a customer workspace, apart from the listed differences', { timeout: 300_000 }, async t => {
  const since = Date.now();
  const scenario = generateDemoScenario({ seed: 'parity', cutoff: new Date(since - 3_600_000).toISOString(), release: 'a'.repeat(40) });
  const root = path.resolve(import.meta.dirname, '..');
  const helpers = await buildDemoWorkerHelpers(root, { activity: true, configurationRoot: path.join(root, 'workers/ingest/test/fixture-config') });
  const write = tx => fillDemo(tx, scenario, { evaluatePulse: helpers.evaluatePulse, codebaseRules: helpers.codebaseRules,
    developmentProfile: { setting: 'noticeos.profile', value: 'development' } });
  const sites = scenario.assets.map(site => site.id);
  const routes = ['/api/wall', '/api/wall/feed', '/api/work', '/api/portfolio-brief', '/api/integrations/providers', '/api/integrations/health',
    '/api/settings', '/api/settings?view=preferences',
    ...sites.flatMap(site => ASSET_DETAIL_VIEWS.map(view => `/api/assets/${encodeURIComponent(site)}?view=${view}`))];
  const read = async (get) => {
    const answers = {};
    for (const route of routes) {
      const { status, body } = await get(route);
      assert.equal(status, 200, route);
      answers[route] = settled(body, since);
    }
    return answers;
  };

  const folder = testFixtureRoot('n-customer-parity-');
  let db, app;
  try {
    const plan = startPlan({ dir: path.join(folder, 'customer'), port: await availableCustomerPort() });
    db = await skipWithoutPostgres(t, () => openDevelopmentStart(plan, { profile: 'hosted' }));
    if (!db) return;
    app = await startLocalCustomer(plan, db, { build: customerBuild(folder) });
    const [workspace] = app.workspaces;
    const store = openWorkspaceStore(db.address, { workspaceId: workspace.workspaceId });
    // Settings are part of the portfolio: the home installation gets the
    // customer workspace's documents, so only the runtime differs.
    let settings;
    try {
      settings = await store.write(async tx => {
        await write(tx);
        return tx.query('SELECT document_key, body::text AS body FROM noticeos.config_documents ORDER BY document_key');
      });
    } finally { await store.close(); }
    const owner = await signIn(app, workspace, new URL(workspace.url).hash.slice('#invitation='.length));
    const customer = await read(async route => {
      const response = await browser(app.publicOrigin, route, { headers: { ...owner, accept: 'application/json' } });
      return { status: response.status, body: response.json() };
    });
    await app.close(); app = undefined;
    db.close(); db = undefined;

    const standalone = await startOnAvailablePort(port => startThrowawayTower({ port, seed: async ({ dir }) => {
      const home = startPlan({ dir });
      const { bindings } = await readDevSecretBindings({ secretsFile: home.secrets, varsFile: home.devVars });
      const written = openStore(readDatabaseAddress(bindings, 'its secrets file').address.url, { maxConnections: 1 });
      try {
        const workspace = await written.onlyWorkspace();
        await written.inWorkspace(workspace, async tx => {
          await write(tx);
          await tx.query(`INSERT INTO noticeos.config_documents (workspace_id, document_key, body, version, updated_at, updated_by)
            SELECT $2::uuid, doc.key, doc.body::json, 1, now(), 'fixture'
              FROM jsonb_to_recordset($1::jsonb) AS doc(key text, body text)
            ON CONFLICT (workspace_id, document_key) DO UPDATE SET body = EXCLUDED.body, version = noticeos.config_documents.version + 1`,
          [JSON.stringify(settings.map(row => ({ key: row.document_key, body: row.body }))), workspace]);
        });
      } finally { await written.close(); }
      return 0;
    } }));
    let home;
    try {
      home = await read(async route => {
        const response = await fetch(standalone.origin + route, { headers: { accept: 'application/json' } });
        return { status: response.status, body: await response.json() };
      });
    } finally { await standalone.stop(); }

    const found = routes.flatMap(route => differences(home[route], customer[route]).map(item => ({ route, ...item })));
    const listed = found.filter(item => PAGE_DIFFERENCES.some(known => matches(known, item)));
    assert.deepEqual(found.filter(item => !listed.includes(item)).map(({ value, ...item }) => item), [], 'every difference is listed');
    for (const known of PAGE_DIFFERENCES) {
      assert.ok(listed.some(item => matches(known, item)), `${known.route} ${known.at.join('.')} still differs`);
    }
    t.diagnostic(`${routes.length} answers compared for ${sites.length} sites; ${found.length} listed differences.`);
  } finally {
    try { await app?.close(); } finally { db?.close(); }
    rmSync(folder, { recursive: true, force: true });
  }
});
