import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { composeCustomerPlan, verifyComposeCustomerWorkspace } from '../deploy/compose/customer-entry.mjs';
import { WORKSPACE_SELECTION_HEADER } from './browser-request-policy.mjs';
import { DEMO_ASSETS } from './demo-scenario.mjs';
import { EMAIL_CODE_PATHS } from './identity-protocol.mjs';
import { startPreparedCustomer } from './local-customer-attach.mjs';
import { openCustomerTarget, readComposeCustomerOperating } from './local-customer-operating.mjs';
import { buildCustomer } from './local-customer.mjs';
import { provisionDemo } from './presenter/gateway.mjs';
import { releasedDefaultDocuments } from './released-defaults.mjs';
import { openDevelopmentStart } from './start-development.mjs';
import { startPlan } from './start.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';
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

async function customerSession({ publicOrigin: origin, outbox }) {
  const send = (path, body) => fetch(origin + path, { method: 'POST',
    headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await send(EMAIL_CODE_PATHS.request, { email })).status, 202);
  const message = JSON.parse(readFileSync(join(outbox, readdirSync(outbox)[0]), 'utf8'));
  const otp = message.text.match(/\b(\d{6})\.$/u)[1];
  const verified = await send(EMAIL_CODE_PATHS.verify, { email, otp });
  assert.equal(verified.status, 200);
  return verified.headers.getSetCookie().map(header => header.split(';')[0]).join('; ');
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
    const workspaceId = randomUUID(), serviceId = randomUUID(), demoWorkspaceId = randomUUID();
    prepareCustomer(db.cluster, workspaceId, serviceId);
    const configure = id => {
      const file = join(root, 'customer.json');
      writeFileSync(file, JSON.stringify({ format: 'noticeos-compose-customer/1', demoWorkspaceId: id,
        identitySecret: 'fixture'.repeat(8), workspaces: [{ workspaceId, serviceId }], mailRecipients: [email],
        database: { identity: 'postgresql://noticeos_identity:fixture@postgres/product',
          grant: 'postgresql://noticeos_service_grant:fixture@postgres/product' } }), { mode: 0o600 });
      const config = readComposeCustomerOperating(file, plan, { DATABASE_URL: 'postgresql://noticeos_app:fixture@postgres/product',
        CREDENTIALS_KEY: 'A'.repeat(43) + '=' });
      // The container hostname is never contacted. Use the fixture's three restricted roles.
      return { ...config, address: db.address, identityAddress: db.identityDatabase, grantAddress: db.grantConnectionString };
    };
    for (const bad of [null, '', workspaceId, 'demo']) assert.throws(() => configure(bad));
    const operating = configure(demoWorkspaceId);
    await verifyComposeCustomerWorkspace(url, configure());
    await assert.rejects(verifyComposeCustomerWorkspace(url, operating), /public demo/u);
    provisionDemo(db.cluster, { manifest: { workspaceId: demoWorkspaceId }, assets: DEMO_ASSETS });
    await assert.rejects(verifyComposeCustomerWorkspace(url, configure()), /exactly/u);
    await verifyComposeCustomerWorkspace(url, operating);

    const artifactRoot = join(root, 'app');
    await buildCustomer(root, artifactRoot);
    const host = await openCustomerTarget(plan, operating, join(root, 'customer'), join(root, 'target.json'));
    app = await startPreparedCustomer(plan, host, { deployment: { artifactRoot, bridgePeer: '127.0.0.1', listenPort: port } });
    const get = (route, headers, method = 'GET') => fetch(url + route, { headers, method, redirect: 'manual' });
    const snapshot = '/demo/data/public';
    const expected = { visitor: true, assets: DEMO_ASSETS.filter(a => !a.isOs).map(({ id, name, prefix }) => ({ id, name, prefix })) };
    assert.deepEqual(await (await get(snapshot)).json(), expected);
    const cookie = await customerSession(app);
    const customer = { cookie, [WORKSPACE_SELECTION_HEADER]: workspaceId };
    const session = await (await get('/api/session', customer)).json();
    assert.equal(session.selectedWorkspace.slug, 'east');
    assert.equal((await get('/api/session', { cookie, [WORKSPACE_SELECTION_HEADER]: demoWorkspaceId })).status, 403);
    for (const path of ['/', '/east/agents', '/demo', '/demo/products', '/demo/products/trail-notes', '/demo/products/pinwell', '/demo/activity']) {
      const page = await get(path, { ...customer, accept: 'text/html' });
      assert.equal(page.status, 200, path);
      assert.match(await page.text(), /<meta name="notice-cloud" content="demo">/u, path);
    }
    const forged = { ...customer, 'x-notice-demo': 'forged', origin: url };
    const publicRead = await get(snapshot, forged);
    assert.equal(publicRead.headers.get('set-cookie'), null);
    assert.equal(publicRead.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await publicRead.json(), expected);
    for (const path of [snapshot + '?workspace=' + workspaceId, '/demo/present', '/demo/data/p/state', '/demo/api/session',
      '/demo/' + workspaceId, '/demo/data/p/example/trail', '/demo/data/p/task/tn-1']) {
      assert.equal((await get(path, forged)).status, 403, path);
    }
    for (const path of [snapshot, '/demo', '/demo/data/p/session', '/demo/data/p/approve']) {
      assert.equal((await get(path, forged, 'POST')).status, 403);
    }
    assert.equal((await get('/%64emo/data/public', forged)).status, 404);
    assert.equal((await get('/api/session', customer)).status, 200);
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
