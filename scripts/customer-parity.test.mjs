// The proof that moving to a customer server loses nothing on the pages people
// read: one made-up portfolio is written into a standalone installation and
// into a customer workspace, and Home and the Wall, every site page and
// Settings must answer the same, apart from the differences listed below.
// Addresses and jobs customer mode leaves out are listed in
// apps/tower/test/customer-mode-routes.ts.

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
import { availableCustomerPort } from './test/customer-ports.mjs';
import { skipWithoutPostgres } from './test/postgres-skip.mjs';
import { startThrowawayTower } from './tower-verify.mjs';

/** What customer mode answers differently on purpose. `at` is a dotted path
 * with `*` for any one key or index; `on` is where the field exists. */
export const PAGE_DIFFERENCES = Object.freeze([
  { route: '/api/wall', at: 'assets.*.reportedGa4Day', on: 'customer',
    why: "Today's visitors come from the stored daily report; at home the Wall asks Google directly." },
  { route: '/api/wall', at: 'portfolioSummary', on: 'customer',
    why: 'Customer servers keep a published summary of the portfolio for the Wall.' },
  { route: '/api/settings', at: 'taskHub.local', on: 'both',
    why: 'The retired local task list exists only at home (owner decision of 2026-12-20).' },
  { route: '/api/settings', at: 'taskHub.spokes.*.repo', on: 'home',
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

/** Every path where the two answers differ, with which side has it. */
export function differences(home, customer, at = '') {
  if (JSON.stringify(home) === JSON.stringify(customer)) return [];
  const object = value => value !== null && typeof value === 'object';
  if (!object(home) || !object(customer) || Array.isArray(home) !== Array.isArray(customer)) return [{ at, on: 'both' }];
  const found = [];
  for (const key of new Set([...Object.keys(home), ...Object.keys(customer)])) {
    const next = at ? `${at}.${key}` : key;
    if (!Object.hasOwn(customer, key)) found.push({ at: next, on: 'home' });
    else if (!Object.hasOwn(home, key)) found.push({ at: next, on: 'customer' });
    else found.push(...differences(home[key], customer[key], next));
  }
  return found;
}

const matches = (pattern, at) => {
  const want = pattern.split('.'), have = at.split('.');
  return want.length === have.length && want.every((part, index) => part === '*' || part === have[index]);
};

test('a portfolio answers the same at home and in a customer workspace, apart from the listed differences', { timeout: 300_000 }, async t => {
  const since = Date.now();
  const scenario = generateDemoScenario({ seed: 'parity', cutoff: new Date(since - 3_600_000).toISOString(), release: 'a'.repeat(40) });
  const root = path.resolve(import.meta.dirname, '..');
  const helpers = await buildDemoWorkerHelpers(root, { activity: true, configurationRoot: path.join(root, 'workers/ingest/test/fixture-config') });
  const write = tx => fillDemo(tx, scenario, { evaluatePulse: helpers.evaluatePulse, codebaseRules: helpers.codebaseRules,
    developmentProfile: { setting: 'noticeos.profile', value: 'development' } });
  const sites = scenario.assets.map(site => site.id);
  const routes = ['/api/wall', '/api/wall/feed', '/api/settings', '/api/settings?view=preferences',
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

    const standalone = await startThrowawayTower({ port: await availableCustomerPort(), seed: async ({ dir }) => {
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
    } });
    let home;
    try {
      home = await read(async route => {
        const response = await fetch(standalone.origin + route, { headers: { accept: 'application/json' } });
        return { status: response.status, body: await response.json() };
      });
    } finally { await standalone.stop(); }

    const found = routes.flatMap(route => differences(home[route], customer[route]).map(item => ({ route, ...item })));
    const listed = found.filter(item => PAGE_DIFFERENCES.some(known => known.route === item.route.split('?')[0]
      && known.on === item.on && matches(known.at, item.at)));
    assert.deepEqual(found.filter(item => !listed.includes(item)), [], 'every difference is listed');
    for (const known of PAGE_DIFFERENCES) {
      assert.ok(listed.some(item => item.route.split('?')[0] === known.route && matches(known.at, item.at)), `${known.route} ${known.at} still differs`);
    }
    t.diagnostic(`${routes.length} answers compared for ${sites.length} sites; ${found.length} listed differences.`);
  } finally {
    try { await app?.close(); } finally { db?.close(); }
    rmSync(folder, { recursive: true, force: true });
  }
});
