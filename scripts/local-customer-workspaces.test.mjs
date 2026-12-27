import assert from 'node:assert/strict';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { COLLECTION_SOURCES_PATH } from '../packages/contract/src/collection-sources.ts';
import { CUSTOMER_WORKSPACES_PATH } from '../packages/contract/src/customer-workspaces.ts';
import { WORKSPACE_SELECTION_HEADER, WORKSPACE_SESSION_HEADER } from './browser-request-policy.mjs';
import { CUSTOMER_BACKUP_EFFECT_MS } from './customer-backup.mjs';
import { createCustomerSchedules } from './customer-schedule-tick.mjs';
import { ACCEPT_INVITATION_PATH, EMAIL_CODE_PATHS, EMAIL_ENROLLMENT_HEADERS } from './identity-protocol.mjs';
import { REPORT_EFFECT_LIMIT_MS } from './local-customer-reports.mjs';
import { startLocalCustomer } from './local-customer.mjs';
import { openDevelopmentStart } from './start-development.mjs';
import { startPlan } from './start.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';
import { customerBuild } from './test/customer-build.mjs';
import { availableCustomerPort } from './test/customer-ports.mjs';
import { skipWithoutPostgres } from './test/postgres-skip.mjs';

test('the operator adds a customer from the running Tower', { timeout: 180_000 }, async t => {
  const root = testFixtureRoot('n-customer-workspaces-');
  const build = customerBuild(root);
  const plan = startPlan({ dir: path.join(root, 'app'), port: await availableCustomerPort() });
  let db, app, schedules;
  let now = Date.now();
  const launch = () => startLocalCustomer(plan, db, { build, installationOperators: ['owner-east@example.test'], async startSchedules(options) {
    // The app's own schedule, with its once-a-minute timer in this test's hands.
    schedules = createCustomerSchedules({ ...options, now: () => now,
      effectLimits: { backup: CUSTOMER_BACKUP_EFFECT_MS, report: REPORT_EFFECT_LIMIT_MS } });
    await schedules.tick();
    return schedules;
  } });
  const http = (route, body, headers = {}) => fetch(app.publicOrigin + route, { method: body === undefined ? 'GET' : 'POST', redirect: 'manual',
    signal: AbortSignal.timeout(30_000), headers: { origin: app.publicOrigin, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const mail = to => readdirSync(app.outbox).map(file => JSON.parse(readFileSync(path.join(app.outbox, file), 'utf8'))).filter(message => message.to === to);
  async function owner(email, link) {
    const invitationId = new URL(link).hash.slice('#invitation='.length);
    const proof = { [EMAIL_ENROLLMENT_HEADERS.kind]: 'invitation', [EMAIL_ENROLLMENT_HEADERS.id]: invitationId };
    assert.equal((await http(EMAIL_CODE_PATHS.request, { email }, proof)).status, 202);
    const otp = mail(email).map(message => /\b(\d{6})\.$/u.exec(message.text)?.[1]).find(Boolean);
    const verified = await http(EMAIL_CODE_PATHS.verify, { email, otp }, proof);
    assert.equal(verified.status, 200);
    const cookie = verified.headers.getSetCookie().map(header => header.split(';')[0]).join('; ');
    const { session } = await (await http('/api/session', undefined, { cookie })).json();
    const headers = { cookie, [WORKSPACE_SESSION_HEADER]: session.sessionId };
    assert.equal((await http(ACCEPT_INVITATION_PATH, { invitationId }, headers)).status, 200);
    return headers;
  }
  const customers = (headers, command) => http(CUSTOMER_WORKSPACES_PATH, command, headers);
  try {
    db = await skipWithoutPostgres(t, () => openDevelopmentStart(plan, { profile: 'hosted' }));
    if (!db) return;
    app = await launch();
    const [east, west] = app.workspaces;
    const operator = await owner(east.email, east.url), other = await owner(west.email, west.url);
    const create = { kind: 'create', address: 'south', displayName: 'South Studio', email: 'owner-south@example.test' };

    await t.test('an owner of another workspace is refused and adds nothing', async () => {
      for (const command of [create, { kind: 'list' }]) assert.equal((await customers(other, command)).status, 403, command.kind);
      assert.equal((await customers({}, create)).status, 403);
      assert.equal((await (await http('/api/session', undefined, other)).json()).installationOperator, undefined);
      assert.equal((await (await http('/api/session', undefined, operator)).json()).installationOperator, true);
      assert.deepEqual(db.cluster.sql("SELECT 1 FROM noticeos.workspaces WHERE slug='south'"), []);
    });

    let southId, south;
    await t.test('the owner signs in from the invitation, without a restart', async () => {
      const made = await customers(operator, create);
      assert.equal(made.status, 200, await made.clone().text());
      ({ workspaceId: southId } = await made.json());
      const [invitation] = mail(create.email);
      const link = /https?:\S+#invitation=\S+/u.exec(invitation.text)[0];
      south = await owner(create.email, link);
      const session = await (await http('/api/session', undefined, { ...south, [WORKSPACE_SELECTION_HEADER]: southId })).json();
      assert.deepEqual([session.selectedWorkspace.workspaceId, session.selectedWorkspace.displayName, session.selectedWorkspace.role],
        [southId, 'South Studio', 'owner']);
      assert.equal(session.installationOperator, undefined);
      const { workspaces } = await (await customers(operator, { kind: 'list' })).json();
      assert.equal(workspaces.find(row => row.workspaceId === southId).owner, 'joined');
      assert.equal((await customers(south, { kind: 'list' })).status, 403, 'owning the new workspace is no authority over the others');
      assert.equal((await http('/api/assets', undefined, { ...south, [WORKSPACE_SELECTION_HEADER]: east.workspaceId })).status, 403);
      assert.equal((await http('/api/assets', undefined, { ...operator, [WORKSPACE_SELECTION_HEADER]: southId })).status, 403,
        'the operator reads nothing in the workspace they created');
    });

    await t.test('the running schedule takes the new workspace up', async () => {
      assert.equal(schedules.status(southId), null);
      now += 60_000;
      await schedules.tick();
      assert.equal(schedules.status(southId)?.error, null);
    });

    await t.test("only the workspace's owner switches its sources, and the schedule follows at once", async () => {
      db.cluster.run(`INSERT INTO noticeos.assets(workspace_id,asset_id,display_name,status,list_position)
          VALUES (:'workspace'::uuid,'south-site','South site','live',1);
        WITH google AS (INSERT INTO noticeos.integration_connections(workspace_id,provider,scope,created_at,updated_at)
          VALUES (:'workspace'::uuid,'google','shared',now(),now()) RETURNING workspace_id,connection_id)
        INSERT INTO noticeos.connection_secrets(workspace_id,connection_id,secret_version,ciphertext,iv,key_version,field_names,created_at)
          SELECT workspace_id,connection_id,1,'\\x00',decode(repeat('00',12),'hex'),1,'[]',now() FROM google`, { vars: { workspace: southId } });
      const inSouth = { ...south, [WORKSPACE_SELECTION_HEADER]: southId };
      const choose = (headers, on, expect) => http(COLLECTION_SOURCES_PATH, { source: 'google', on, expect }, headers);
      const reads = () => schedules.status(southId).registeredJobs.includes('counters');
      const google = async (headers = inSouth) => {
        const { version, sources } = await (await http(COLLECTION_SOURCES_PATH, undefined, headers)).json();
        return [version, sources.find(source => source.id === 'google').on];
      };
      assert.deepEqual(await google(), [0, true]);
      for (const stranger of [operator, other]) {
        const headers = { ...stranger, [WORKSPACE_SELECTION_HEADER]: southId };
        assert.equal((await choose(headers, false, 0)).status, 403);
        assert.equal((await http(COLLECTION_SOURCES_PATH, undefined, headers)).status, 403);
      }
      const role = name => db.cluster.run(`UPDATE noticeos_identity.auth_member SET role=:'role' WHERE organization_id=:'workspace'::uuid`,
        { vars: { role: name, workspace: southId } });
      for (const name of ['operator', 'viewer']) {
        role(name);
        assert.equal((await choose(inSouth, false, 0)).status, 403, name);
        assert.deepEqual(await google(), [0, true], name);
      }
      role('owner');
      assert.equal((await choose(inSouth, false, 0)).status, 200);
      assert.equal(reads(), false);
      assert.deepEqual([await google(), await google({ ...operator, [WORKSPACE_SELECTION_HEADER]: east.workspaceId })], [[1, false], [0, true]]);
      assert.equal((await choose(inSouth, true, 1)).status, 200);
      assert.equal(reads(), true);
    });

    await t.test('a restart keeps the new workspace', async () => {
      await app.close(); app = undefined;
      db.close(); db = undefined;
      db = openDevelopmentStart(plan, { profile: 'hosted' });
      app = await launch();
      const session = await (await http('/api/session', undefined, { ...south, [WORKSPACE_SELECTION_HEADER]: southId })).json();
      assert.equal(session.selectedWorkspace.workspaceId, southId);
      assert.equal(schedules.status(southId)?.error, null);
    });
  } finally {
    try { await app?.close(); } finally { db?.close(); }
    rmSync(root, { recursive: true, force: true });
  }
});
