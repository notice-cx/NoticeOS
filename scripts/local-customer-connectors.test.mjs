import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { verifyComposeCustomerCollection } from '../deploy/compose/customer-entry.mjs';
import { WORKSPACE_SELECTION_HEADER } from './browser-request-policy.mts';
import { hostedTaskAuthorization, hostedTaskRequest } from './hosted-task-request.mts';
import { localCustomerOutbound } from './local-customer-egress.mjs';
import { startAttachedCustomer } from './local-customer-attach.mjs';
import { startLocalCustomer } from './local-customer.mjs';
import { startLocalCustomerSchedules } from './local-customer-schedules.mjs';
import { startPlan } from './start.mjs';
import { openDevelopmentStart } from './start-development.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';
import { customerBuild } from './test/customer-build.mjs';
import { browser, signIn } from './test/customer-browser.mjs';
import { availableCustomerPort } from './test/customer-ports.mjs';
import { skipWithoutPostgres } from './test/postgres-skip.mjs';

const NOW = Date.parse('2026-11-17T20:30:00Z');
const DATE = '2026-11-16';
const SITE = { id: 'synthetic-site', title: 'Fixture publisher', domain: 'counts.example.test' };
const ACCOUNT = 'acct_fixture';
const primary = 'fixture-metrics', secondary = 'fixture-report', declined = 'fixture-declined';
const metricsUrl = 'https://counts.example.test/metrics', envelopeUrl = 'https://events.example.test/site-report';
const oldUrl = 'https://events.example.test/changed-report';
const schedules = Object.fromEntries(['mediavine', 'stripe', 'pull', 'clarity'].map(job => [job, { enabled: true, cron: '* * * * *' }]));
const key = () => randomBytes(24).toString('base64url');
const OPERATOR = 'operator@example.test', VIEWER = 'viewer@example.test';

const providerRoutes = {
  'https://api-publishers.mediavine.com/graphql': 'POST',
  'https://api.stripe.com/v1/subscriptions?status=all': 'GET',
  'https://ssl.bing.com/webmaster/api.svc/json/GetUserSites?apikey=fixture': 'GET',
  [metricsUrl]: 'GET',
};

test('scheduled connector transport selects only the enabled official routes and exact site report URL', async () => {
  const attempts = [];
  const transport = async (url, options) => {
    attempts.push({ url, method: options.method, redirect: options.redirect });
    return new Response(null, { status: 307, headers: { location: oldUrl } });
  };
  for (const [url, method] of Object.entries(providerRoutes)) {
    assert.equal((await localCustomerOutbound({ transport })(new Request(url, { method }))).status, 403);
  }
  assert.deepEqual(attempts, []);
  const active = localCustomerOutbound({ transport, collectorProviders: ['mediavine', 'stripe', 'bing-webmaster'], sitePulls: [{ urls: [metricsUrl] }] });
  for (const [url, method] of Object.entries(providerRoutes)) {
    assert.equal((await active(new Request(url, { method }))).status, 502);
  }
  for (const [url, method] of [[metricsUrl + '?reload=1', 'GET'], [metricsUrl, 'POST'], [oldUrl, 'GET'],
    ['https://api.stripe.com/v1/refunds', 'POST'], ['https://ssl.bing.com/webmaster/api.svc/json/GetUserSites?apikey=fixture&extra=1', 'GET']]) {
    assert.equal((await active(new Request(url, { method }))).status, 403);
  }
  assert.deepEqual(attempts, Object.entries(providerRoutes).map(([url, method]) => ({ url, method, redirect: 'manual' })));
});

test('the server reads its Ntasks\'s version and registers there; a page can do neither', async () => {
  const tasks = 'https://tasks.example.com', sent = [];
  const outbound = localCustomerOutbound({ ntasksOrigin: tasks, transport: async (url, { method }) => { sent.push([method, url]); return Response.json({ version: 78 }); } });
  const own = [['GET', '/api/version'], ['POST', '/api/auth/oauth2/register']];
  const board = { authorization: hostedTaskAuthorization('11111111-2222-4333-8444-555555555555', '22222222-3333-4444-8555-666666666666', null) };
  for (const [method, pathname] of own) {
    assert.equal((await outbound(new Request(tasks + pathname, { method }))).status, 200, pathname);
    assert.equal(hostedTaskRequest(new Request(tasks + pathname, { method, headers: board })), null, `${pathname} from a page`);
  }
  for (const [method, url] of [['POST', tasks + '/api/version'], ['GET', 'https://other.example.com/api/version'], ['GET', tasks + '/api/versions']]) {
    assert.equal((await outbound(new Request(url, { method }))).status, 403, `${method} ${url}`);
  }
  assert.deepEqual(sent, own.map(([method, pathname]) => [method, tasks + pathname]));
});

test('a person’s connection check reaches only the provider it names, and only when the server approved it', async () => {
  const attempts = [];
  const transport = async (url, options) => {
    attempts.push([url, options.method, options.redirect]);
    return new Response(null, { status: 302, headers: { location: oldUrl } });
  };
  const bearer = { authorization: 'Bearer fixture' };
  const checks = {
    google: ['POST', 'https://analyticsdata.googleapis.com/v1beta/properties/123:runRealtimeReport'],
    posthog: ['GET', 'https://us.posthog.com/api/projects/?limit=100'],
    stripe: ['GET', 'https://api.stripe.com/v1/products?limit=100'],
    dataforseo: ['GET', 'https://api.dataforseo.com/v3/appendix/user_data'],
    cloudflare: ['GET', `https://api.cloudflare.com/client/v4/accounts/${'a'.repeat(32)}/d1/database?page=1&per_page=100`],
  };
  const ask = (outbound, [method, url]) => outbound(new Request(url, { method, headers: bearer }));
  for (const [provider, check] of Object.entries(checks)) {
    const others = localCustomerOutbound({ transport, connections: Object.keys(checks).filter(name => name !== provider) });
    assert.equal((await ask(others, check)).status, 403, `${provider} is off unless the server approved it`);
    assert.deepEqual(attempts, []);
    const approved = localCustomerOutbound({ transport, connections: [provider] });
    assert.equal((await ask(approved, check)).status, 502, 'a redirect is never followed');
    assert.deepEqual(attempts.splice(0), [[check[1], check[0], 'manual']]);
  }
  const all = localCustomerOutbound({ transport, connections: Object.keys(checks) });
  for (const refused of [['POST', checks.stripe[1]], ['GET', 'https://api.stripe.com/v1/customers'], ['POST', checks.dataforseo[1]],
    ['POST', 'https://api.dataforseo.com/v3/serp/google/organic/live/advanced'], ['DELETE', checks.cloudflare[1]],
    ['GET', checks.google[1]], ['GET', 'https://us.posthog.com/api/users/@me/'], ['GET', 'https://elsewhere.example.test/']]) {
    assert.equal((await ask(all, refused)).status, 403, refused.join(' '));
  }
  assert.deepEqual(attempts, []);
});

async function putCredential(db, encryptionKey, workspace, provider, fields) {
  const iv = randomBytes(12);
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, encryptionKey, new TextEncoder().encode(JSON.stringify(fields)));
  db.run(`INSERT INTO noticeos.integration_connections(workspace_id,connection_id,provider,scope,created_at,updated_at)
    VALUES (:'workspace'::uuid,:'connection'::uuid,:'provider','shared',now(),now());
    INSERT INTO noticeos.connection_secrets(workspace_id,connection_id,secret_version,ciphertext,iv,key_version,field_names,created_at)
    VALUES (:'workspace'::uuid,:'connection'::uuid,1,decode(:'sealed','hex'),decode(:'iv','hex'),1,:'fields'::jsonb,now())`,
  { vars: { workspace, connection: randomUUID(), provider, sealed: Buffer.from(sealed).toString('hex'), iv: iv.toString('hex'),
    fields: JSON.stringify(Object.keys(fields)) } });
}

function setSources(db, east, west) {
  const pulls = [
    { asset: primary, enabled: true, format: 'prometheus', url: metricsUrl, metrics: { signups: { counter: 'signups' } } },
    { asset: secondary, enabled: true, format: 'envelope', url: envelopeUrl },
    { asset: declined, enabled: true, format: 'envelope', url: oldUrl },
  ];
  const register = { assets: {
    [primary]: { 'ad-network': { status: 'live', mediavineSiteId: SITE.id }, 'bing-webmaster': { status: 'live' } },
    [secondary]: { 'bing-webmaster': { status: 'skipped' } },
    [declined]: { 'bing-webmaster': { status: 'skipped' }, 'ad-network': { status: 'skipped', mediavineSiteId: 'declined-site' } },
  }, stripeProducts: { accountId: ACCOUNT, products: { prod_fixture: secondary } } };
  for (const workspace of [east, west]) {
    for (const [asset, domain] of [[primary, SITE.domain], [secondary, 'events.example.test'], [declined, 'declined.example.test']]) {
      db.run(`INSERT INTO noticeos.assets(workspace_id,asset_id,domain,display_name,status,list_position)
        SELECT :'workspace'::uuid, :'asset', :'domain', :'asset', 'live', coalesce(max(list_position),0)+1
        FROM noticeos.assets WHERE workspace_id=:'workspace'::uuid`, { vars: { workspace, asset, domain } });
    }
    db.run(`UPDATE noticeos.config_documents SET body=jsonb_set(body::jsonb,'{schedules}',:'schedules'::jsonb)::json
        WHERE workspace_id=:'workspace'::uuid AND document_key='constants';
      UPDATE noticeos.config_documents SET body=:'register'::json
        WHERE workspace_id=:'workspace'::uuid AND document_key='integrations';
      INSERT INTO noticeos.config_documents(workspace_id,document_key,version,body,updated_at,updated_by)
      VALUES (:'workspace'::uuid,'pull',1,:'pulls'::json,now(),'fixture') ON CONFLICT(workspace_id,document_key)
        DO UPDATE SET body=excluded.body;`,
    { vars: { workspace, schedules: JSON.stringify(workspace === east ? schedules
      : { ...schedules, stripe: { ...schedules.stripe, enabled: false } }), register: JSON.stringify(register), pulls: JSON.stringify(pulls) } });
  }
  db.run(`INSERT INTO noticeos.revenue_observations(workspace_id,asset_id,source,account_ref,revenue_date,amount_minor,currency,run_ref,recorded_at)
    SELECT :'workspace'::uuid,:'asset','mediavine-journey',:'site',day,100,'USD','fixture-history',day
    FROM generate_series('2026-11-01'::date,'2026-11-15'::date,interval '1 day') day`,
  { vars: { workspace: east, asset: primary, site: SITE.id } });
}

function fakeProviders(secrets) {
  const calls = [];
  const paymentTime = Date.parse(DATE + 'T15:00:00Z') / 1000;
  const sale = { id: 'txn_fixture', type: 'charge', amount: 1050, fee: 30, net: 1020, currency: 'usd', created: paymentTime,
    source: { id: 'ch_fixture', balance_transaction: 'txn_fixture', payment_intent: 'pi_fixture', created: paymentTime } };
  const list = data => Response.json({ data, has_more: false });
  return { calls, async transport(input, init) {
    const url = new URL(input), auth = new Headers(init.headers).get('authorization');
    calls.push(url.origin + url.pathname);
    if (url.href === metricsUrl) {
      assert.equal(auth, 'Bearer ' + secrets.metrics);
      return new Response('d1_row_count{table="signups"} 90\nd1_new_rows_count{table="signups",window="24h"} 4');
    }
    if (url.href === envelopeUrl) {
      assert.equal(auth, 'Bearer ' + secrets.envelope);
      return Response.json({ asset: secondary, generatedAt: new Date(NOW).toISOString(), capabilities: ['signups'],
        metrics: { signups: { last24h: 8, avg7d: 6, total: 100 } } });
    }
    if (url.origin === 'https://ssl.bing.com') {
      assert.equal(url.searchParams.get('apikey'), secrets.bing);
      if (url.pathname.endsWith('/GetUserSites')) return Response.json({ d: [{ Url: 'https://' + SITE.domain + '/' }] });
      assert.equal(url.searchParams.get('siteUrl'), 'https://' + SITE.domain + '/');
      return Response.json({ d: [{ Date: '/Date(' + Date.parse(DATE) + ')/', Clicks: 17, Impressions: 135 }] });
    }
    if (url.origin === 'https://www.clarity.ms') {
      assert.equal(auth, 'Bearer ' + secrets.clarity);
      return Response.json([{ metricName: 'Traffic', information: [{ totalSessionCount: '12', totalBotSessionCount: '1', distinctUserCount: '9', pagesPerSessionPercentage: 1.5, Url: 'https://' + SITE.domain + '/' }] }]);
    }
    if (url.origin === 'https://api-publishers.mediavine.com') {
      const { query, variables } = JSON.parse(Buffer.from(init.body).toString());
      if (query.includes('unidashSignIn')) {
        assert.equal(variables.data.password, secrets.mediavine);
        return Response.json({ data: { unidashSignIn: { accessToken: 'fixture-access', refreshToken: 'fixture-refresh',
          expiresIn: 3600, twoFactorRequired: false } } });
      }
      assert.match(query, /NoticeOSDailyRevenue/u);
      assert.equal(variables.date, '11/16/2026');
      return Response.json({ data: { sitesForUser: { pageInfo: { hasNextPage: false },
        edges: [{ node: { ...SITE, daily: { earnings: 12.34 } } }] } } });
    }
    assert.equal(url.origin, 'https://api.stripe.com');
    assert.equal(auth, 'Bearer ' + secrets.stripe);
    switch (url.pathname) {
      case '/v1/account': return Response.json({ id: ACCOUNT });
      case '/v1/balance': return Response.json({ livemode: true, available: [{ currency: 'usd', amount: 1020 }], pending: [] });
      case '/v1/balance_transactions': return list([sale]);
      case '/v1/checkout/sessions': return list([{ id: 'cs_fixture' }]);
      case '/v1/checkout/sessions/cs_fixture/line_items': return list([{ id: 'li_fixture', amount_total: 1050, price: { product: 'prod_fixture' } }]);
      default: assert.fail('Unexpected provider operation');
    }
  } };
}

test('the attached app schedules existing revenue, search and both nightly report producers once in their workspace', { timeout: 150_000 }, async t => {
  const root = testFixtureRoot('n-customer-connectors-');
  const build = customerBuild(root);
  const source = startPlan({ dir: path.join(root, 'source'), port: await availableCustomerPort() });
  const attached = startPlan({ dir: path.join(root, 'runtime'), port: source.port });
  let db, app;
  try {
    db = await skipWithoutPostgres(t, () => openDevelopmentStart(source, { profile: 'hosted' }));
    if (!db) return;
    app = await startLocalCustomer(source, db, { build });
    const [east, west] = app.workspaces;
    for (const person of [east, west]) {
      await signIn(app, person, new URLSearchParams(new URL(person.url).hash.slice(1)).get('invitation'));
    }
    db.cluster.run("DELETE FROM noticeos_identity.auth_rate_limit");
    const { identitySecret, credentialsKey } = JSON.parse(readFileSync(path.join(db.customer, 'settings.json'), 'utf8'));
    const secrets = { mediavine: key(), stripe: 'rk_live_' + key().replace(/[^a-zA-Z0-9]/gu, ''), bing: key(), metrics: key(), envelope: key(), clarity: key() };
    const encryption = await crypto.subtle.importKey('raw', Buffer.from(credentialsKey, 'base64'), 'AES-GCM', false, ['encrypt']);
    setSources(db.cluster, east.workspaceId, west.workspaceId);
    await putCredential(db.cluster, encryption, east.workspaceId, 'mediavine', { MEDIAVINE_USER: 'fixture@example.test', MEDIAVINE_PASSWORD: secrets.mediavine });
    await putCredential(db.cluster, encryption, east.workspaceId, 'stripe', { STRIPE_API_KEY: secrets.stripe });
    await putCredential(db.cluster, encryption, east.workspaceId, 'bing-webmaster', { BING_WEBMASTER_API_KEY: secrets.bing });
    await putCredential(db.cluster, encryption, west.workspaceId, 'stripe', { STRIPE_API_KEY: 'rk_live_' + randomBytes(24).toString('hex') });
    const file = path.join(root, 'runtime.json');
    const config = { format: 'noticeos-customer-operating/1', database: {
      app: db.address, identity: db.identityDatabase, grant: db.grantConnectionString,
    }, identitySecret, credentialsKey, workspaces: [east, west].map(({ workspaceId, serviceId }) => ({ workspaceId, serviceId })),
    mailRecipients: [east.email, west.email, OPERATOR, VIEWER], collectorProviders: ['mediavine', 'stripe', 'bing-webmaster', 'clarity'],
    sitePulls: [{ workspaceId: east.workspaceId, asset: primary, token: secrets.metrics, urls: [metricsUrl] },
      { workspaceId: east.workspaceId, asset: secondary, token: secrets.envelope, urls: [envelopeUrl] },
      { workspaceId: east.workspaceId, asset: declined, token: key(), urls: ['https://declined.example.test/report'] }] };
    const save = overrides => writeFileSync(file, JSON.stringify({ ...config, ...overrides }), { mode: 0o600 });
    await app.close(); app = undefined;
    const providers = fakeProviders(secrets);
    let clock = NOW;
    const launch = ({ manualClock = false } = {}) => startAttachedCustomer(attached, file, { build, collectorTransport: providers.transport,
      startSchedules(options) {
        if (manualClock) t.mock.timers.enable({ apis: ['setInterval'] });
        return startLocalCustomerSchedules({ ...options, now: () => clock });
      } });
    save({ collectorProviders: [], sitePulls: [] });
    app = await launch(); await app.whenIdle();
    assert.deepEqual(providers.calls, []);
    await app.close(); app = undefined;

    save({});
    app = await launch(); await app.whenIdle();
    const revenue = () => db.cluster.sql(`SELECT workspace_id,asset_id,source,amount_minor,currency
       FROM noticeos.current_revenue WHERE revenue_date='${DATE}'::date AND (source='mediavine-journey' OR item_ref='txn_fixture') ORDER BY source`);
    assert.deepEqual(revenue(), [
      { workspace_id: east.workspaceId, asset_id: primary, source: 'mediavine-journey', amount_minor: '1234', currency: 'USD' },
      { workspace_id: east.workspaceId, asset_id: secondary, source: 'stripe', amount_minor: '1020', currency: 'USD' },
    ]);
    const search = () => db.cluster.sql(`SELECT m.workspace_id,m.asset_id,m.metric,o.value::text
      FROM noticeos.signal_observations o JOIN noticeos.measurement_series m USING(workspace_id,series_id)
      WHERE m.integration='bing-webmaster' AND o.observed_date='${DATE}'::date ORDER BY m.metric`);
    const readings = search();
    assert.deepEqual(readings, [
      { workspace_id: east.workspaceId, asset_id: primary, metric: 'clicks', value: '17' },
      { workspace_id: east.workspaceId, asset_id: primary, metric: 'impressions', value: '135' },
    ]);
    const reports = () => db.cluster.sql(`SELECT workspace_id,asset_id,envelope->'metrics'->'signups'->>'last24h' AS signups
      FROM noticeos.current_pulses ORDER BY asset_id`);
    assert.deepEqual(reports(), [
      { workspace_id: east.workspaceId, asset_id: primary, signups: '4' },
      { workspace_id: east.workspaceId, asset_id: secondary, signups: '8' },
    ]);
    const receipts = db.cluster.sql(`SELECT workspace_id,lane,state FROM noticeos.hosted_job_occurrences ORDER BY lane, occurrence`);
    assert.deepEqual(receipts.map(row => row.lane), ['mediavine', 'pull', 'pull', 'pull', 'stripe']);
    assert.ok(receipts.every(row => row.workspace_id === east.workspaceId && row.state === 'succeeded'));
    assert.equal(providers.calls.filter(url => url.endsWith('/GetUserSites')).length, 1);
    const history = () => db.cluster.sql(`SELECT
      (SELECT count(*) FROM noticeos.revenue_observations) AS revenue,
      (SELECT count(*) FROM noticeos.pulses) AS site_reports,
      (SELECT count(*) FROM noticeos.signal_observations) AS search`);
    const totals = { calls: providers.calls.length, revenue: revenue(), reports: reports(), search: readings, history: history() };
    await app.close(); app = undefined;
    app = await launch(); await app.whenIdle();
    assert.deepEqual({ calls: providers.calls.length, revenue: revenue(), reports: reports(), search: search(), history: history() }, totals);
    t.diagnostic(`First collection made ${totals.calls} synthetic requests; same-occurrence restart made zero.`);

    await t.test('a person runs a scheduled job now, for their own workspace only', async () => {
      const owner = await signIn(app, east), outsider = await signIn(app, west);
      const press = (headers, id) => browser(app.publicOrigin, '/api/workflows', { method: 'POST', headers, body: { id } });
      const read = async (headers, run) => (await browser(app.publicOrigin, '/api/workflows' + (run ? '?run=' + encodeURIComponent(run) : ''), { headers })).json();
      assert.deepEqual((await read(owner)).runtime.manualJobs.toSorted(), ['freshness', 'mediavine', 'pull', 'stripe']);
      const before = providers.calls.length;
      for (const headers of [{}, { ...outsider, [WORKSPACE_SELECTION_HEADER]: east.workspaceId }]) {
        assert.ok([401, 403].includes((await press(headers, 'stripe')).status));
      }
      assert.deepEqual((await press(outsider, 'stripe')).json(), { error: 'job_paused' });
      assert.deepEqual((await press(owner, 'backup')).json(), { error: 'local_job_not_allowed' });
      assert.equal((await press(owner, 'not-a-job')).status, 403);
      assert.equal(providers.calls.length, before, 'no refused press reaches a provider');

      const started = await press(owner, 'pull');
      assert.equal(started.status, 202);
      const { outcome, runId } = started.json();
      assert.equal(outcome, 'running');
      await app.whenIdle();
      const { selectedRun } = await read(owner, runId);
      assert.deepEqual([selectedRun.workflowId, selectedRun.state, selectedRun.trigger], ['pull', 'succeeded', { kind: 'manual' }]);
      const reached = new Set(providers.calls.slice(before));
      for (const url of [metricsUrl, envelopeUrl]) assert.ok(reached.delete(url), 'each approved site report is fetched');
      assert.ok([...reached].every(url => url.startsWith('https://ssl.bing.com/')));
      assert.equal((await read(outsider, runId)).selectedRun ?? null, null);
    });

    await t.test('connection buttons reach only the providers this server approved', async () => {
      const owner = await signIn(app, east);
      const call = (route, body) => browser(app.publicOrigin, '/api/integrations/' + route, { method: 'POST', headers: owner, body });
      let before = providers.calls.length;
      const checked = await call('stripe/test', {});
      assert.equal(checked.status, 200, JSON.stringify(checked.json()));
      assert.ok(providers.calls.slice(before).length > 0);
      assert.ok(providers.calls.slice(before).every(url => url.startsWith('https://api.stripe.com/')));
      before = providers.calls.length;
      const refused = await call('posthog/connect', { fields: { POSTHOG_API_KEY: 'phx_' + key() } });
      assert.match(JSON.stringify(refused.json()), /provider-not-approved/u);
      assert.equal(providers.calls.length, before);
      assert.deepEqual(db.cluster.sql("SELECT provider FROM noticeos.integration_connections WHERE provider='posthog'"), []);
    });

    await t.test('owners and operators add a product, change what is measured and import a Bing AI export; each change names its person', async () => {
      const elsewhere = () => db.cluster.sql(`SELECT
        (SELECT count(*) FROM noticeos.config_changes WHERE workspace_id='${west.workspaceId}'::uuid) AS changes,
        (SELECT count(*) FROM noticeos.workspace_mutation_audit WHERE workspace_id='${west.workspaceId}'::uuid) AS mutations`);
      const untouched = elsewhere();
      const invite = (email, role) => {
        const id = randomUUID();
        db.cluster.run(`INSERT INTO noticeos_identity.auth_invitation(id,organization_id,email,role,status,expires_at,inviter_id)
          SELECT :'id'::uuid,:'workspace'::uuid,:'email',:'role','pending',now()+interval '1 hour',id
          FROM noticeos_identity.auth_user WHERE email=:'owner'`, { vars: { id, workspace: east.workspaceId, email, role, owner: east.email } });
        return id;
      };
      const person = (who, invitation) => {
        db.cluster.run('DELETE FROM noticeos_identity.auth_rate_limit');
        return signIn(app, who, invitation);
      };
      const owner = await person(east), outsider = await person(west);
      const operator = await person({ email: OPERATOR, workspaceId: east.workspaceId }, invite(OPERATOR, 'operator'));
      const viewer = await person({ email: VIEWER, workspaceId: east.workspaceId }, invite(VIEWER, 'viewer'));
      const refusing = [{}, viewer, { ...outsider, [WORKSPACE_SELECTION_HEADER]: east.workspaceId }];
      const send = (headers, route, method, body) => browser(app.publicOrigin, route, { method, headers, body });
      const config = (headers, slug, ops) => send(headers, '/api/config', 'PUT', { slug, ops });
      const set = (file, pointer, value, expect) => ({ kind: 'file-json-set', file, pointer, value, expect });
      const insert = (file, pointer, value) => ({ kind: 'file-json-insert', file, pointer, value });
      const refused = async (...request) => {
        for (const headers of refusing) assert.ok([401, 403].includes((await send(headers, ...request)).status), request[0]);
      };
      const accepted = async (headers, ...request) => {
        const response = await send(headers, ...request);
        assert.ok(response.status === 200 || response.status === 201, JSON.stringify(response.json()));
        return response.json();
      };

      // Add a product: the product, then its first data sources in one save.
      const product = 'garden.example.test', since = '2026-12-20';
      const row = { id: product, displayName: 'Garden', domain: product, status: 'onboarding', senseOnly: 1 };
      await refused('/api/assets', 'POST', row);
      await accepted(operator, '/api/assets', 'POST', row);
      const lanes = (await send(operator, '/api/settings', 'GET')).json().sources.rows
        .filter(lane => lane.scope === 'property' || lane.scope === 'both');
      assert.ok(lanes.length > 0);
      const setup = { slug: 'add-asset-garden-example-test', ops: [
        insert('config/integrations.json', '/assets/' + product,
          Object.fromEntries(lanes.map(lane => [lane.id, { status: 'needs-setup', since }]))),
        insert('config/signal-panels.json', '/assets/' + product, { enabled: false, reason: 'no-lane-yet', since }),
      ] };
      await refused('/api/config', 'PUT', setup);
      await accepted(operator, '/api/config', 'PUT', setup);

      // An alert threshold, the monthly data budget and an outcome check.
      const threshold = [set('config/constants.json', '/flag_defaults/alpha', 0.02, 0.01)];
      const budget = [set('config/constants.json', '/monthly_caps/data_usd', 40, 25)];
      await refused('/api/config', 'PUT', { slug: 'threshold', ops: threshold });
      await accepted(operator, '/api/config', 'PUT', { slug: 'threshold', ops: threshold });
      await accepted(owner, '/api/config', 'PUT', { slug: 'budget', ops: budget });
      const check = { ref_kind: 'manual', ref: 'fixture-change', metric_integration: 'gsc', metric: 'clicks',
        baseline_start: '2026-01-01', baseline_end: '2026-01-14', check_offsets: [14], note: 'Fixture change' };
      await refused('/api/assets/' + primary + '/watch-windows', 'POST', check);
      await accepted(operator, '/api/assets/' + primary + '/watch-windows', 'POST', check);

      // A nightly report address: only one this server approved for that site.
      const declinedUrl = url => set('config/pull.json', '/2/url', url, oldUrl);
      const unapproved = await config(operator, 'report-address', [declinedUrl(envelopeUrl)]);
      assert.equal(unapproved.status, 422);
      assert.equal(unapproved.json().detail, 'This server may not read that address · Its administrator can approve it');
      await accepted(operator, '/api/config', 'PUT', { slug: 'report-address', ops: [declinedUrl('https://declined.example.test/report')] });

      const people = Object.fromEntries(db.cluster.sql(`SELECT id::text,email FROM noticeos_identity.auth_user
        WHERE email IN ('${OPERATOR}','${east.email}')`).map(person => [person.id, person.email]));
      const changes = db.cluster.sql(`SELECT document_key,actor,changed_at IS NOT NULL AS dated FROM noticeos.config_changes
        WHERE workspace_id='${east.workspaceId}'::uuid AND actor <> 'fixture' ORDER BY change_id`);
      assert.deepEqual(changes.slice(-5).map(change => [change.document_key, people[change.actor], change.dated]), [
        ['integrations', OPERATOR, 't'], ['signal-panels', OPERATOR, 't'], ['constants', OPERATOR, 't'],
        ['constants', east.email, 't'], ['pull', OPERATOR, 't']]);
      const events = db.cluster.sql(`SELECT event,asset_id,actor_person_id::text AS person FROM noticeos.workspace_mutation_audit
        WHERE workspace_id='${east.workspaceId}'::uuid ORDER BY mutation_id`);
      assert.deepEqual(events.map(event => [event.event, event.asset_id, people[event.person]]),
        [['asset.create', product, OPERATOR], ['watch.create', primary, OPERATOR]]);
      assert.deepEqual(elsewhere(), untouched, 'nothing changed in the other workspace');

      // A Bing AI export larger than any save passes the server's front door.
      const rows = Array.from({ length: 4500 }, (_, index) =>
        `"how to plan a raised garden bed number ${index}","Learn and Solve","Garden Planning","${index + 1}","0.01%"`);
      const csv = ['\ufeff"Grounding Query","Intent","Topic","Citations","Citation Share"', ...rows, ''].join('\r\n');
      const upload = { file: primary + '_AISearchQueriesReport_8_4_2026.csv', contentBase64: Buffer.from(csv).toString('base64') };
      assert.ok(JSON.stringify(upload).length > 256 * 1024);
      await refused('/api/integrations/bing-webmaster/ai-exports', 'POST', upload);
      const imported = await accepted(operator, '/api/integrations/bing-webmaster/ai-exports', 'POST', upload);
      assert.deepEqual([imported.outcome, imported.asset, imported.rows], ['imported', primary, rows.length]);

      // Clarity is on and has no connection: the server says so, and a person connects it here.
      const waiting = () => verifyComposeCustomerCollection({ address: db.address, workspaces: [{ workspaceId: east.workspaceId }], collectorProviders: ['clarity'] });
      const collected = () => db.cluster.sql(`SELECT workspace_id,asset_id,status FROM noticeos.archive_runs WHERE integration='clarity'`);
      const exports = () => providers.calls.filter(url => url.startsWith('https://www.clarity.ms/')).length;
      await app.close(); app = undefined;
      app = await launch({ manualClock: true }); await app.whenIdle();
      assert.match((await waiting()).join('\n'), /Clarity is on and waits for a connection/u);
      assert.deepEqual([collected(), exports()], [[], 0]);
      const paste = ['/api/integrations/clarity/site-token', 'PUT', { asset: primary, token: secrets.clarity }];
      await refused(...paste);
      assert.equal((await send(operator, ...paste)).status, 204);
      assert.deepEqual(await waiting(), []);
      assert.equal(exports(), 0, 'saving a token collects nothing by itself');
      // The schedule takes in a new connection at the next hour.
      clock = Date.parse('2026-11-17T21:00:00Z');
      t.mock.timers.tick(60_000);
      await app.whenIdle();
      assert.deepEqual(collected(), [{ workspace_id: east.workspaceId, asset_id: primary, status: 'success' }]);
      assert.equal(exports(), 1);
    });

    await t.test('the hourly check warns a workspace a month before its collection permission ends, until it is renewed', async () => {
      const ends = ({ workspaceId, serviceId }, days) => db.cluster.run(`UPDATE noticeos_platform.workspace_service_grants
        SET expires_at=now()+make_interval(days=>:'days'::int) WHERE workspace_id=:'workspace'::uuid AND service_id=:'service'::uuid`,
      { vars: { workspace: workspaceId, service: serviceId, days: String(days) } });
      const alerts = () => db.cluster.sql(`SELECT workspace_id,resolved_at IS NULL AS open FROM noticeos.current_flags WHERE rule_id='collection-permission-ending'`);
      const nextHour = async () => { clock += 3_600_000; t.mock.timers.tick(60_000); await app.whenIdle(); };
      for (const { workspaceId } of [east, west]) {
        db.cluster.run(`INSERT INTO noticeos.assets(workspace_id,asset_id,display_name,status,is_os,list_position)
          VALUES (:'workspace'::uuid,'fixture-system','System','live',true,90)`, { vars: { workspace: workspaceId } });
      }
      ends(east, 29);
      ends(west, 31);
      await nextHour();
      assert.deepEqual(alerts(), [{ workspace_id: east.workspaceId, open: 't' }]);
      ends(east, 365);
      await nextHour();
      assert.deepEqual(alerts(), [{ workspace_id: east.workspaceId, open: 'f' }]);
    });
  } finally {
    try { await app?.close(); } finally { db?.close(); }
    if (!existsSync(path.join(source.home, '.local', 'customer-postgres', 'data', 'postmaster.pid'))) rmSync(root, { recursive: true, force: true });
  }
});
