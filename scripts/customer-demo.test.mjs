import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { composeCustomerPlan, verifyComposeCustomerWorkspace } from '../deploy/compose/customer-entry.mjs';
import { markedTokenWorkspace } from '../packages/postgres/src/site-token.ts';
import { parseAgentAccessLanding } from './agent-access.mjs';
import { WORKSPACE_SELECTION_HEADER, WORKSPACE_SESSION_HEADER } from './browser-request-policy.mjs';
import { startCloudPreview } from './cloud-preview.mjs';
import { publicClient } from './customer-demo.mjs';
import { demoNtasksSeed } from './demo-ntasks-seed.mjs';
import { DEMO_ASSETS } from './demo-scenario.mjs';
import { EMAIL_CODE_PATHS } from './identity-protocol.mjs';
import { startPreparedCustomer } from './local-customer-attach.mjs';
import { openCustomerTarget, readComposeCustomerOperating } from './local-customer-operating.mjs';
import { provisionDemo } from './presenter/gateway.mjs';
import { scenarioForDemo } from './presenter/workspace.mjs';
import { releasedDefaultDocuments } from './released-defaults.mjs';
import { openDevelopmentStart } from './start-development.mjs';
import { startPlan } from './start.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';
import { customerBuild } from './test/customer-build.mjs';
import { availableCustomerPort } from './test/customer-ports.mjs';
import { skipWithoutPostgres } from './test/postgres-skip.mjs';

const email = 'owner@example.test';
function prepareCustomer(cluster, workspaceId, serviceId) {
  cluster.run(`SELECT noticeos_platform.prepare_workspace(:'workspace'::uuid,'east','East',:'email',
      now() + interval '1 day', :'defaults'::jsonb);
    UPDATE noticeos.workspaces SET status='active' WHERE workspace_id=:'workspace'::uuid;
    INSERT INTO noticeos_identity.auth_user(id,name,email,email_verified)
      VALUES (:'owner'::uuid,'Owner',:'email',true);
    INSERT INTO noticeos_identity.auth_member(id,organization_id,user_id,role,created_at)
      VALUES (gen_random_uuid(),:'workspace'::uuid,:'owner'::uuid,'owner',now());
    INSERT INTO noticeos_platform.workspace_service_grants(service_id,workspace_id,actions,expires_at)
      VALUES (:'service'::uuid,:'workspace'::uuid,ARRAY['workflows.run'],now()+interval '1 year');
    INSERT INTO noticeos.assets(workspace_id,asset_id,display_name,status,list_position)
      VALUES (:'workspace'::uuid,'trailnotes.example','Private customer product','live',1);`,
  { vars: { workspace: workspaceId, service: serviceId, defaults: JSON.stringify(releasedDefaultDocuments()), owner: randomUUID(), email } });
}

async function customerSession({ publicOrigin: origin, outbox }, send = (path, body) => fetch(origin + path, { method: 'POST',
  headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body) })) {
  assert.equal((await send(EMAIL_CODE_PATHS.request, { email })).status, 202);
  const message = JSON.parse(readFileSync(join(outbox, readdirSync(outbox)[0]), 'utf8'));
  const otp = message.text.match(/\b(\d{6})\.$/u)[1];
  const verified = await send(EMAIL_CODE_PATHS.verify, { email, otp });
  assert.equal(verified.status, 200);
  const cookies = verified.headers.getSetCookie();
  if (origin.startsWith('https:')) assert.ok(cookies.length && cookies.every(header =>
    /;\s*Secure(?:;|$)/iu.test(header) && /HttpOnly/iu.test(header) && /SameSite=Lax/iu.test(header)));
  return cookies.map(header => header.split(';')[0]).join('; ');
}

// Simulate TLS termination by sending the original public Host over a
// loopback socket. None of the public-looking names is resolved.
const hostname = 'cloud.example.test', origin = 'https://' + hostname;
const tunnelEnv = { NOTICEOS_HOST_TOWER_ADDRESS: '127.0.0.1', NOTICEOS_HOST_TOWER_PORT: '16449', TOWER_ALLOWED_HOSTS: hostname };

test('the HTTPS customer origin needs an explicit hostname and a loopback-only published port', () => {
  assert.equal(composeCustomerPlan(tunnelEnv, origin).url, origin);
  for (const towerOrigin of ['http://' + hostname, origin + '/', origin + ':8443', origin + '?host=other', 'https://user@' + hostname,
    'https://127.0.0.1', 'https://host.local', 'https://*.example.test', 'https://other.example.test']) {
    assert.throws(() => composeCustomerPlan(tunnelEnv, towerOrigin));
  }
  for (const fields of [{ NOTICEOS_HOST_TOWER_ADDRESS: '0.0.0.0' }, { NOTICEOS_HOST_TOWER_ADDRESS: '192.168.0.2' },
    { TOWER_ALLOWED_HOSTS: '*' }, { TOWER_ALLOWED_HOSTS: '' }, { NOTICEOS_CUSTOMER_GOOGLE_SETUP: '1' }]) {
    assert.throws(() => composeCustomerPlan({ ...tunnelEnv, ...fields }, origin));
  }
});

function localTunnel(port) {
  return (path, headers = {}, body, method = body ? 'POST' : 'GET') => new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method,
      headers: { host: hostname, 'x-forwarded-proto': 'https', 'cf-connecting-ip': '192.0.2.1',
        'x-forwarded-for': '192.0.2.2', 'x-noticeos-trusted-peer': '192.0.2.3',
        ...(body && !headers.authorization ? { origin } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers } }, reply => {
      const chunks = [];
      reply.on('data', chunk => chunks.push(chunk));
      reply.on('end', () => {
        const headers = reply.rawHeaders.flatMap((name, index, all) => index % 2 ? [] : [[name, all[index + 1]]]);
        resolve(new Response(chunks.length ? Buffer.concat(chunks) : null, { status: reply.statusCode, headers }));
      });
      reply.on('error', reject);
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

const catalog = [
  { id: 'trailnotes.example', name: 'Trail Notes', prefix: 'tn' },
  { id: 'pinwell.example', name: 'Pinwell', prefix: 'pw' },
];

test('rehearsals start with fresh task boards for exactly the two public products', () => {
  const scenario = scenarioForDemo();
  const { projects, tasks } = demoNtasksSeed(scenario);
  assert.deepEqual(projects.map(({ name, prefix }) => ({ name, prefix })), catalog.map(({ name, prefix }) => ({ name, prefix })));
  assert.deepEqual(tasks, []);
});

// Split requests between the two customer fixtures to stay within each
// server's initial allowance. The preview can accept both sets at once.
const workspacePages = ['/demo', '/demo/assets?product=Trail+Notes&health=all', '/demo/agents',
  '/demo/tasks?view=waiting', '/demo/tasks/tn-map1?project=trailnotes.example', '/demo/financials?period=2026-10'];
const productPages = ['/demo/assets/trailnotes.example/growth?range=28', '/demo/assets/pinwell.example',
  '/demo/assets/pinwell.example/tasks', '/demo/assets/trailnotes.example/settings', '/demo/tasks/pw-help?project=pinwell.example'];
const unsupportedPages = ['/demo/agents?workspace=east', '/demo/tasks/tn-1', '/demo/results/',
  '/demo/products/light-brief', '/demo/products/weeknight-pantry', '/demo/products/fresh-rows',
  '/demo/assets/lightbrief.example/tasks', '/demo/assets/weeknightpantry.example/settings', '/demo/assets/freshrows.example',
  '/demo/tasks/lb-map1', '/demo/tasks?project=freshrows.example', '/demo/tasks/projects/weeknightpantry.example',
  '/demo/alerts?asset=lightbrief.example', '/demo/favicons/freshrows.example.svg',
  '/demo/products/private', '/demo/products/fresh-rows/settings', '/demo/assets/private.example', '/demo/assets/pinwell.example/private',
  '/demo/tasks/tn-map1?project=pinwell.example', '/demo/tasks?project=east', '/demo/tasks?view=all&view=all',
  '/demo/tasks?q=' + 'x'.repeat(129), '/demo/tasks?view=waiting&workspace=east', '/demo/tasks/signed-in',
  '/demo/alerts?asset=private.example', '/demo/favicons/private.example.svg', '/demo/favicons/README.md',
  '/demo/favicons/trailnotes.example.svg?workspace=east', '/demo/workflows/private', '/demo/settings/private'];

async function checkSavedLinks(get, headers = {}) {
  for (const [path, destination] of [
    ['/', ''], ['/products', '/assets'], ['/results', '/financials'], ['/activity', '/agents'],
    ['/products/trail-notes', '/assets/trailnotes.example'], ['/products/pinwell', '/assets/pinwell.example'],
  ]) {
    const response = await get('/demo' + path, headers);
    assert.equal(response.status, 302, path);
    assert.equal(response.headers.get('location'), '/demo' + destination);
    assert.equal(response.headers.get('set-cookie'), null);
  }
  for (const product of catalog) {
    const icon = await get(`/demo/favicons/${product.id}.svg`, headers);
    assert.equal(icon.status, 200);
    assert.equal(icon.headers.get('content-type'), 'image/svg+xml');
    assert.equal(icon.headers.get('set-cookie'), null);
  }
}

test('the shared client serves only verified sample reports, approved icons and named client files from the build', async () => {
  const root = testFixtureRoot('notice-sample-');
  try {
    const contents = { 'client/index.html': '<head>', 'client/assets/sample-reports.json': '{}', 'client/assets/app-a1.js': 'app', 'client/brand/mark.svg': '<svg/>' };
    const files = {};
    for (const [name, body] of Object.entries(contents)) {
      mkdirSync(join(root, name, '..'), { recursive: true });
      writeFileSync(join(root, name), body);
      files[name] = createHash('sha256').update(body).digest('hex');
    }
    const publicFiles = [...Object.keys(contents), 'client/assets/unrelated.json', 'client/private.js', 'client/demo/favicons/private.example.svg'];
    const artifact = { publicFiles, files };
    for (const previewOnly of [false, true]) {
      const client = publicClient(root, artifact, { previewOnly });
      const report = client.dispatchFetch(origin + '/assets/sample-reports.json');
      assert.equal(report.headers.get('content-type'), 'application/json');
      assert.equal(report.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await report.json(), {});
      assert.equal(await client.dispatchFetch(origin + '/').text(), previewOnly ? '<head><meta name="notice-preview" content="demo">' : '<head>');
      for (const path of ['/assets/unrelated.json', '/private.js', '/index.html', '/assets/', '/demo/favicons/private.example.svg']) {
        assert.equal(client.serves(path), false, path);
        assert.equal(client.dispatchFetch(origin + path).status, 404, path);
      }
      // A file named after its content is kept; any other is asked for again.
      for (const [path, caching] of [['/assets/app-a1.js', 'public, max-age=31536000, immutable'], ['/brand/mark.svg', 'public, max-age=0, must-revalidate']]) {
        const file = client.dispatchFetch(origin + path + '?from=demo'), etag = file.headers.get('etag');
        assert.deepEqual([file.status, file.headers.get('cache-control')], [200, caching]);
        for (const ifNoneMatch of [etag, 'W/' + etag, '"other", ' + etag]) {
          assert.equal(client.dispatchFetch(origin + path, { ifNoneMatch }).status, 304);
        }
        assert.equal(client.dispatchFetch(origin + path, { ifNoneMatch: '"other"' }).status, 200);
      }
    }
    writeFileSync(join(root, 'client/assets/app-a1.js'), 'changed');
    assert.throws(() => publicClient(root, artifact));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

/** The files a page names for the browser to load. */
function pageFiles(html) {
  const paths = [...html.matchAll(/(?:src|href)="(\/[^"]+)"/gu)].map(match => match[1]);
  assert.ok(paths.some(path => path.endsWith('.js')));
  return paths;
}

async function checkPublicPages(get, paths, headers = {}) {
  for (const path of paths) {
    const page = await get(path, { ...headers, accept: 'text/html' });
    assert.equal(page.status, 200, path);
    assert.equal(page.headers.get('cache-control'), 'no-store', path);
    assert.equal(page.headers.get('set-cookie'), null, path);
    const html = await page.text();
    assert.match(html, /<meta name="notice-cloud" content="demo">/u, path);
    assert.doesNotMatch(html, /Private customer product|owner@example\.test/u, path);
  }
}

async function checkPreview(root, artifactRoot) {
  const port = await availableCustomerPort();
  const source = startPlan({ dir: join(root, 'preview-db'), port });
  const db = openDevelopmentStart(source, { profile: 'hosted' });
  let app;
  try {
    const demoWorkspaceId = randomUUID();
    // An existing five-product installation serves only the current catalog.
    provisionDemo(db.cluster, { manifest: { workspaceId: demoWorkspaceId }, assets: DEMO_ASSETS });
    const options = { origin, artifactRoot, demoWorkspaceId, listenPort: port, bridgePeer: '127.0.0.1',
      connectionString: db.address, identityDatabase: db.identityDatabase, identitySecret: 'fixture'.repeat(8) };
    for (const fields of [{ bridgePeer: '0.0.0.0' }, { origin: 'http://' + hostname }, { demoWorkspaceId: randomUUID() },
      { identityDatabase: db.address }, { identityDatabase: new URL('/other', db.identityDatabase).href }]) {
      await assert.rejects(startCloudPreview({ ...options, ...fields }));
    }
    app = await startCloudPreview(options);
    const http = localTunnel(port);
    const health = () => http('/_noticeos/ready', { host: '127.0.0.1:5173' });
    assert.equal((await health()).status, 204);
    assert.equal((await http('/', { host: 'other.example.test' })).status, 400);
    assert.equal((await http('/demo', { 'x-forwarded-host': 'other.example.test' })).status, 403);
    const page = await (await http('/')).text();
    assert.match(page, /<meta name="notice-preview" content="demo">/u);
    await checkSavedLinks(http);
    await checkPublicPages(http, [...workspacePages, ...productPages, '/demo/tasks/focus', '/demo/settings/members',
      '/demo/health/operations/portfolio-brief', '/demo/alerts/history?asset=pinwell.example&offset=25']);
    const resources = pageFiles(page);
    for (const path of resources) {
      const asset = await http(path);
      assert.equal(asset.status, 200, path);
      assert.doesNotMatch(asset.headers.get('content-type'), /text\/html/u);
    }
    const snapshot = '/demo/data/public';
    await Promise.all(Array.from({ length: 32 }, async () => {
      const page = await http('/demo');
      assert.equal(page.status, 200);
      assert.match(await page.text(), /<meta name="notice-preview" content="demo">/u);
      const data = await http(snapshot);
      assert.equal(data.status, 200);
      assert.deepEqual(await data.json(), { visitor: true, assets: catalog });
    }));
    for (const path of [...unsupportedPages, '/api/session', '/api/mcp', '/sign-in', '/system', '/east', '/_noticeos/ready', '/index.html',
      '/manifest.json', '/assets/../index.html', '/demo/data/p/state', '/demo/present', snapshot + '?workspace=other']) {
      assert.ok([403, 404].includes((await http(path)).status), path);
    }
    for (const path of [...workspacePages, ...productPages, '/', snapshot, '/demo/data/p/approve', EMAIL_CODE_PATHS.request]) {
      assert.equal((await http(path, { 'x-notice-demo': 'forged' }, { email })).status, 404);
    }
    assert.deepEqual(db.cluster.sql('SELECT 1 FROM noticeos_identity.auth_session'), []);
    assert.deepEqual(db.cluster.sql('SELECT 1 FROM noticeos.job_runs'), []);
    const vars = { demo: demoWorkspaceId };
    db.cluster.run(`INSERT INTO noticeos.assets(workspace_id,asset_id,display_name,status,list_position)
      VALUES (:'demo','extra.example','Unexpected product','live',6)`, { vars });
    assert.equal((await health()).status, 404);
    assert.equal((await http(snapshot)).status, 503);
    db.cluster.run("DELETE FROM noticeos.assets WHERE workspace_id=:'demo' AND asset_id='extra.example'", { vars });
    assert.equal((await health()).status, 204);
    prepareCustomer(db.cluster, randomUUID(), randomUUID());
    assert.equal((await health()).status, 404);
    assert.equal((await http(snapshot)).status, 503);
    await app.close();
    await assert.rejects(startCloudPreview(options), /synthetic workspace/u);
  } finally {
    try { await app?.close(); } finally { db.close(); }
  }
}

// A browser opens an agent's sign-in address as a page, so it always lands on
// one of the app's own pages at the public address, and is never shown data.
async function checkAgentSignIn(http, cookie, cluster) {
  const callback = 'http://127.0.0.1:49195/callback';
  const registered = await http('/api/auth/oauth2/register', {}, { client_name: 'Example agent', redirect_uris: [callback],
    token_endpoint_auth_method: 'none', grant_types: ['authorization_code'], response_types: ['code'] });
  assert.equal(registered.status, 201);
  const { client_id } = await registered.json();
  const page = { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
  // The page a person lands on, and what the app there makes of its address.
  const visit = async (request, headers) => {
    const reply = await http('/api/auth/oauth2/authorize?' + new URLSearchParams({ client_id, redirect_uri: callback, response_type: 'code',
      scope: 'tasks:read', resource: origin + '/api/mcp', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', ...request }),
    { ...page, ...headers });
    assert.equal(reply.status, 302, await reply.clone().text());
    const next = new URL(reply.headers.get('location'), origin);
    assert.equal(next.origin, origin);
    const landed = await http(next.pathname + next.search, { ...page, ...headers });
    assert.equal(landed.status, 200, next.href);
    assert.match(landed.headers.get('content-type'), /^text\/html/u);
    assert.match(await landed.text(), /<div id="root">/u);
    return parseAgentAccessLanding(next.href).kind;
  };
  const visitors = [{}, { cookie }];
  for (const headers of visitors) {
    assert.equal(await visit({}, headers), 'agent');
    assert.equal(await visit({ redirect_uri: 'http://127.0.0.1:49195/unregistered' }, headers), 'refused');
    assert.equal(await visit({ client_id: 'unknown' }, headers), 'refused');
  }
  cluster.run(`UPDATE noticeos_identity.auth_oauth_client SET disabled=true WHERE client_id=:'client'`, { vars: { client: client_id } });
  for (const headers of visitors) assert.equal(await visit({}, headers), 'refused');
}

// A site's own server reaches the public address through the same tunnel as
// everyone else, so it can name no client address and share only the tunnel's.
async function checkSiteSender(http, person, workspaceId, cluster) {
  const asset = 'trailnotes.example';
  const issued = await http(`/api/assets/${asset}/report-token`, person, undefined, 'POST');
  assert.equal(issued.status, 201);
  const { token } = await issued.json();
  assert.equal(markedTokenWorkspace('fixture'.repeat(8), token), workspaceId, 'the server can tell its own token from a made-up one');
  const report = { asset, generatedAt: '2026-10-10T02:00:00Z', capabilities: ['signups'], metrics: { signups: { last24h: 4, avg7d: 3, total: 40 } } };
  const send = (key, headers = {}, body = report) => http('/api/pulse', { authorization: `Bearer ${key}`, ...headers }, body);
  assert.equal((await send(token)).status, 201);
  assert.deepEqual(cluster.sql('SELECT workspace_id, asset_id FROM noticeos.pulses'), [{ workspace_id: workspaceId, asset_id: asset }]);
  const madeUp = `noticeos_site_v1.${workspaceId}.${'A'.repeat(43)}`;
  for (const headers of [{ 'cf-connecting-ip': '198.51.100.1' }, { 'x-forwarded-for': '198.51.100.2' }, { 'x-noticeos-local-peer-proof': 'x'.repeat(43) }, { origin }]) {
    const refused = await send(headers.origin ? token : madeUp, headers);
    assert.equal(refused.status, 401);
    assert.equal(refused.headers.get('set-cookie'), null);
  }
  assert.equal((await send(token, { 'x-forwarded-proto': 'http' })).status, 403);
  const release = await http('/api/annotations', { authorization: `Bearer ${token}` }, { asset, kind: 'deploy', ref: 'a'.repeat(40) });
  assert.deepEqual([release.status, await release.json()], [201, { created: true, duplicate: false, check: 'no_task' }]);
  assert.deepEqual(cluster.sql("SELECT key, count FROM noticeos_identity.auth_rate_limit WHERE starts_with(key, 'site-token|address|')"),
    [{ key: 'site-token|address|127.0.0.1', count: '3' }]);
}

async function checkTunnel(app, port, workspaceId, cluster) {
  const http = localTunnel(port);
  assert.equal(app.publicOrigin, origin);
  assert.equal((await http('/', { host: 'elsewhere.example.test', 'x-forwarded-host': hostname })).status, 400);
  for (const invalid of [{ origin: 'https://other.example.test' }, { origin: 'null' }, { 'x-forwarded-host': 'other.example.test' },
    { 'x-forwarded-proto': 'http' }, { 'x-forwarded-port': '80' }, { forwarded: 'host=other.example.test' }, { 'cf-worker': hostname }]) {
    assert.equal((await http(EMAIL_CODE_PATHS.request, invalid, { email })).status, 403);
  }
  assert.deepEqual(readdirSync(app.outbox), []);
  for (const page of ['/', '/demo', '/sign-in']) {
    const reply = await http(page, { accept: 'text/html' });
    assert.equal(reply.status, 200, page);
    assert.match(await reply.text(), /<meta name="notice-cloud" content="demo">/u);
  }
  assert.equal((await http('/demo/../api/session')).status, 404);
  const cookie = await customerSession(app, (path, body) => http(path, {}, body));
  const headers = { cookie, [WORKSPACE_SELECTION_HEADER]: workspaceId };
  const session = await (await http('/api/session', headers)).json();
  assert.equal(session.selectedWorkspace.slug, 'east');
  await checkSiteSender(http, { ...headers, origin, [WORKSPACE_SESSION_HEADER]: session.session.sessionId }, workspaceId, cluster);
  await checkSavedLinks(http, headers);
  await checkPublicPages(http, productPages, headers);
  assert.equal((await (await http('/demo/data/public', headers)).json()).visitor, true);
  await checkAgentSignIn(http, cookie, cluster);
  assert.deepEqual(cluster.sql('SELECT DISTINCT ip_address FROM noticeos_identity.auth_session'), [{ ip_address: '127.0.0.1' }]);
}

// Far more visits at once than the server admits, beside a signed-in customer.
async function checkCrowd(get, customer, artifactRoot) {
  const [visits, reads] = await Promise.all([
    Promise.all(Array.from({ length: 80 }, () => get('/demo', { accept: 'text/html' }))),
    Promise.all(['/east/agents', '/api/session', '/', '/east'].map(path => get(path, { ...customer, accept: 'text/html' }))),
  ]);
  assert.deepEqual(reads.map(reply => reply.status), [200, 200, 200, 200]);
  const opened = visits.filter(reply => reply.status === 200), busy = visits.filter(reply => reply.status === 429);
  assert.ok(opened.length && busy.length && opened.length + busy.length === visits.length);
  assert.ok(busy.every(reply => reply.headers.get('retry-after') === '1' && reply.headers.get('cache-control') === 'no-store'));
  // The app reads its files from disk. Without them only the demo's page and
  // the files it loads still answer, so none of those asks the app.
  const files = pageFiles(await opened[0].text());
  const client = join(artifactRoot, 'client'), away = join(artifactRoot, 'client-away');
  renameSync(client, away);
  try {
    assert.notEqual((await get('/east/agents', { ...customer, accept: 'text/html' })).status, 200);
    await new Promise(resolve => { setTimeout(resolve, 1000); });
    assert.equal((await get('/demo', { accept: 'text/html' })).status, 200);
    for (const path of files) {
      const file = await get(path), etag = file.headers.get('etag');
      assert.equal(file.status, 200, path);
      assert.equal((await get(path, { 'if-none-match': etag })).status, 304, path);
    }
  } finally { renameSync(away, client); }
  assert.equal((await get('/east/agents', { ...customer, accept: 'text/html' })).status, 200);
}

test('the deployed customer server shares only the configured synthetic catalog with visitors', { timeout: 120000 }, async t => {
  const root = testFixtureRoot('notice-customer-demo-');
  const port = await availableCustomerPort();
  const source = startPlan({ dir: join(root, 'database'), port });
  const plan = { ...composeCustomerPlan({ NOTICEOS_HOST_TOWER_ADDRESS: '127.0.0.1', NOTICEOS_HOST_TOWER_PORT: String(port) }), root: source.root };
  const { url } = plan;
  let db, app;
  try {
    db = await skipWithoutPostgres(t, () => openDevelopmentStart(source, { profile: 'hosted' }));
    if (!db) return;
    const scenario = scenarioForDemo();
    const workspaceId = randomUUID(), serviceId = randomUUID(), demoWorkspaceId = scenario.manifest.workspaceId;
    prepareCustomer(db.cluster, workspaceId, serviceId);
    const configure = (id, target = plan) => {
      const file = join(root, 'customer.json');
      writeFileSync(file, JSON.stringify({ format: 'noticeos-compose-customer/1', demoWorkspaceId: id, towerOrigin: target.tunnelOrigin, siteReports: target.tunnelOrigin !== undefined,
        identitySecret: 'fixture'.repeat(8), workspaces: [{ workspaceId, serviceId }], mailRecipients: [email],
        database: { identity: 'postgresql://noticeos_identity:fixture@postgres/product',
          grant: 'postgresql://noticeos_service_grant:fixture@postgres/product' } }), { mode: 0o600 });
      const config = readComposeCustomerOperating(file, target, { DATABASE_URL: 'postgresql://noticeos_app:fixture@postgres/product',
        CREDENTIALS_KEY: 'A'.repeat(43) + '=' });
      // The container hostname is never contacted. Use the fixture's three restricted roles.
      return { ...config, address: db.address, identityAddress: db.identityDatabase, grantAddress: db.grantConnectionString };
    };
    for (const bad of [null, '', workspaceId, 'demo']) assert.throws(() => configure(bad));
    const operating = configure(demoWorkspaceId);
    await verifyComposeCustomerWorkspace(url, configure());
    await assert.rejects(verifyComposeCustomerWorkspace(url, operating), /public demo/u);
    provisionDemo(db.cluster, scenario);
    await assert.rejects(verifyComposeCustomerWorkspace(url, configure()), /exactly/u);
    await verifyComposeCustomerWorkspace(url, operating);

    const artifactRoot = join(root, 'app');
    const build = customerBuild(root);
    await build(root, artifactRoot);
    await t.test('the demo-only preview has no auth, work or private routes', () => checkPreview(root, artifactRoot));
    const tunnel = { ...composeCustomerPlan({ ...tunnelEnv, NOTICEOS_HOST_TOWER_PORT: String(port) }, origin), root: source.root };
    const hosted = configure(demoWorkspaceId, tunnel);
    await verifyComposeCustomerWorkspace(tunnel.url, hosted);
    const target = await openCustomerTarget(tunnel, hosted, join(root, 'tunnel'), join(root, 'tunnel.json'));
    app = await startPreparedCustomer(tunnel, target, { deployment: { artifactRoot, bridgePeer: '127.0.0.1', listenPort: port } });
    await checkTunnel(app, port, workspaceId, db.cluster);
    await app.close();
    app = undefined;
    const host = await openCustomerTarget(plan, operating, join(root, 'customer'), join(root, 'target.json'));
    app = await startPreparedCustomer(plan, host, { deployment: { artifactRoot, bridgePeer: '127.0.0.1', listenPort: port } });
    const get = (route, headers, method = 'GET') => fetch(url + route, { headers, method, redirect: 'manual' });
    const snapshot = '/demo/data/public';
    const expected = { visitor: true, assets: catalog };
    assert.deepEqual(await (await get(snapshot)).json(), expected);
    const cookie = await customerSession(app);
    const customer = { cookie, [WORKSPACE_SELECTION_HEADER]: workspaceId };
    const session = await (await get('/api/session', customer)).json();
    assert.equal(session.selectedWorkspace.slug, 'east');
    assert.equal((await get('/api/session', { cookie, [WORKSPACE_SELECTION_HEADER]: demoWorkspaceId })).status, 403);
    await checkPublicPages(get, workspacePages, customer);
    for (const path of ['/', '/east/agents']) {
      const page = await get(path, { ...customer, accept: 'text/html' });
      assert.equal(page.status, 200, path);
      assert.match(await page.text(), /<meta name="notice-cloud" content="demo">/u, path);
    }
    const forged = { ...customer, 'x-notice-demo': 'forged', origin: url };
    const publicRead = await get(snapshot, forged);
    assert.equal(publicRead.headers.get('set-cookie'), null);
    assert.equal(publicRead.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await publicRead.json(), expected);
    for (const path of [...unsupportedPages, snapshot + '?workspace=' + workspaceId, '/demo/present', '/demo/data/p/state', '/demo/api/session',
      '/demo/' + workspaceId, '/demo/data/p/example/trail', '/demo/data/p/task/tn-1']) {
      assert.equal((await get(path, forged)).status, 403, path);
    }
    for (const path of [...workspacePages, ...productPages, snapshot, '/demo/data/p/session', '/demo/data/p/approve',
      '/demo/products', '/demo/favicons/pinwell.example.svg', '/assets/sample-reports.json']) {
      assert.equal((await get(path, forged, 'POST')).status, 403);
    }
    assert.equal((await get('/%64emo/data/public', forged)).status, 404);
    assert.equal((await get('/api/session', customer)).status, 200);
    await checkCrowd(get, customer, artifactRoot);
    const lifecycle = status => db.cluster.run(`UPDATE noticeos.workspaces SET status=:'status' WHERE workspace_id=:'demo'::uuid`,
      { vars: { demo: demoWorkspaceId, status } });
    lifecycle('suspended');
    assert.equal((await get(snapshot)).status, 503);
    lifecycle('active');
    assert.deepEqual(await (await get(snapshot)).json(), expected);
    db.cluster.run(`UPDATE noticeos.assets SET display_name='Private' WHERE workspace_id=:'demo'::uuid`, { vars: { demo: demoWorkspaceId } });
    assert.equal((await get(snapshot, forged)).status, 503);
    await assert.rejects(verifyComposeCustomerWorkspace(url, operating), /public demo/u);
  } finally {
    try { await app?.close(); } finally { db?.close(); }
    rmSync(root, { recursive: true, force: true });
  }
});
