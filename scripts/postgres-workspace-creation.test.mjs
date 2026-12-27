import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readBrowserSession } from '../packages/postgres/src/browser-session.mjs';
import { openEmailCodeLogin, EMAIL_CODE_PATHS } from '../packages/postgres/src/email-code.mjs';
import { openIdentity } from '../packages/postgres/src/identity.mjs';
import { openMembershipLifecycle } from '../packages/postgres/src/membership.mjs';
import { manageCustomerWorkspaces } from '../packages/postgres/src/workspace-creation.ts';
import { WORKSPACE_SESSION_HEADER } from './browser-request-policy.mjs';
import { EMAIL_ENROLLMENT_HEADERS } from './identity-protocol.mjs';
import { findPostgres, LOOPBACK_HBA } from './postgres-dev.mjs';
import { applyMigrations, readMigrations } from './postgres-migrate.mjs';
import { openOnLoopbackPort } from './postgres-test-cluster.mjs';
import { closingPool } from './test/postgres-pool-retirement.mjs';
import { skipWithoutPostgres } from './test/postgres-skip.mjs';
import { REPO_ROOT } from './test-config-isolation.mjs';

const { Pool } = createRequire(path.join(REPO_ROOT, 'packages/postgres/package.json'))('pg');
const origin = 'https://notice.example.test';
const OPERATOR = 'operator@example.com';

test('the installation operator creates a workspace and invites its first owner', { timeout: 120_000 }, async t => {
  const tools = findPostgres(), root = mkdtempSync(path.join(os.tmpdir(), 'noticeos-create-workspace-')), clients = [];
  let store, admin;
  try {
    store = await skipWithoutPostgres(t, () => openOnLoopbackPort(path.join(root, 'pg'), tools));
    if (!store) return;
    const earlier = mkdtempSync(path.join(root, 'previous-'));
    const migrations = readMigrations(), own = migrations.findIndex(({ file }) => file.endsWith('_tower_created_workspaces.sql'));
    for (const { file } of migrations.slice(0, own)) copyFileSync(file, path.join(earlier, path.basename(file)));
    applyMigrations(store, { dir: earlier });
    admin = closingPool(new Pool({ host: store.socketDir, port: store.loopbackPort, database: 'noticeos_dev', user: 'postgres', max: 2 }));
    const password = randomBytes(32).toString('base64url');
    await admin.query(`ALTER ROLE noticeos_identity LOGIN PASSWORD '${password}'`);
    appendFileSync(path.join(store.root, LOOPBACK_HBA), 'host all noticeos_identity 127.0.0.1/32 scram-sha-256\n');
    execFileSync(tools.pgCtl, ['reload', '-D', path.join(store.root, 'data')], { stdio: 'pipe' });
    const url = Object.assign(new URL(store.applicationLogin().url()), { username: 'noticeos_identity', password });
    const options = { connectionString: url.href, trustedOrigin: origin, sessionSecret: randomBytes(48).toString('base64url') };

    let peer = 0;
    /** Signs in with a mailed code, as an invited person does when `invitation` is set. */
    const signIn = async (email, { invitation, listed } = {}) => {
      const mail = [], login = openEmailCodeLogin({ ...options, peerAddress: `192.0.2.${++peer}`, mailWorkspaceIds: listed, deliver: async message => { mail.push(message); } });
      clients.push(login);
      const enrollment = invitation && { kind: 'invitation', id: invitation };
      const post = (action, body) => new Request(origin + EMAIL_CODE_PATHS[action], { method: 'POST', body: JSON.stringify(body), headers: { origin, 'content-type': 'application/json',
        ...(enrollment ? { [EMAIL_ENROLLMENT_HEADERS.kind]: 'invitation', [EMAIL_ENROLLMENT_HEADERS.id]: invitation } : {}) } });
      assert.equal((await login.requestCode(post('request', { email }), enrollment)).status, 202);
      if (!mail.length) return null;
      const response = await login.verifyCode(post('verify', { email, otp: mail[0].code }), enrollment);
      assert.equal(response.status, 200);
      const cookie = response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
      const identity = await openIdentity(options); clients.push(identity);
      const session = await identity.session(new Headers({ cookie }));
      return { email, cookie, id: session.principalId, session: session.sessionId };
    };
    const person = async (email, membership) => {
      const id = randomUUID();
      await admin.query('INSERT INTO noticeos_identity.auth_user(id,name,email,email_verified,created_at,updated_at) VALUES($1,$2,$2,true,now(),now())', [id, email]);
      if (membership) await admin.query("INSERT INTO noticeos_identity.auth_member(organization_id,user_id,role,created_at) VALUES($1,$2,$3,now())", [membership.workspace, id, membership.role]);
      return signIn(email);
    };
    const existing = randomUUID();
    await admin.query("INSERT INTO noticeos.workspaces(workspace_id,slug,display_name,status) VALUES($1,'first','First workspace','active')", [existing]);
    await admin.query("INSERT INTO noticeos_identity.auth_organization(id,name,slug,created_at) VALUES($1,'First workspace','first-organization',now())", [existing]);
    const operator = await person(OPERATOR, { workspace: existing, role: 'viewer' });
    const owner = await person('owner@example.com', { workspace: existing, role: 'owner' });

    const sent = [];
    const evidence = (who, headers = {}) => new Request(`${origin}/api/customer-workspaces`, { method: 'POST', headers: { origin, cookie: who.cookie, [WORKSPACE_SESSION_HEADER]: who.session, ...headers } });
    const run = (command, { who = operator, operators = [OPERATOR], deliver = async message => { sent.push(message); }, headers } = {}) =>
      manageCustomerWorkspaces({ ...options, operators, deliver }, evidence(who, headers), command);
    const refused = work => assert.rejects(work, { name: 'IdentityRefused', message: 'Workspace creation refused' });
    const stopped = (work, problem) => assert.rejects(work, { problem });
    const besideOthers = async id => { const identity = await openIdentity(options); try { return await identity.onlyCreatedBeside(id); } finally { await identity.close(); } };
    const count = async table => (await admin.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
    const listed = async id => (await run({ kind: 'list' })).workspaces.find(item => item.workspaceId === id);
    const invitationOf = async id => (await admin.query("SELECT id, email, status, expires_at, expires_at>now()+interval '5 days' AS fresh FROM noticeos_identity.auth_invitation WHERE organization_id=$1 ORDER BY created_at", [id])).rows;
    const north = { kind: 'create', address: 'north', displayName: 'North Studio', email: 'North.Owner@example.com' };

    await t.test('a store without the migration keeps its earlier answers', async () => {
      await stopped(run({ kind: 'list' }), 'update_required');
      await stopped(run(north), 'update_required');
      assert.equal(await besideOthers(existing), false);
      assert.ok(await signIn('owner@example.com', { listed: [existing] }));
      assert.equal(await signIn('owner@example.com', { listed: [randomUUID()] }), null);
    });
    applyMigrations(store);

    await t.test('nobody but the named operator is answered, and nothing is written', async () => {
      const unverified = await person('unverified@example.com');
      await admin.query("UPDATE noticeos_identity.auth_user SET email_verified=false WHERE email='unverified@example.com'");
      const before = [await count('noticeos.workspaces'), await count('noticeos_identity.auth_invitation')];
      for (const command of [{ kind: 'list' }, north]) {
        // A workspace owner is not the installation's operator, whatever the request says.
        await refused(run(command, { who: owner }));
        await refused(run(command, { who: owner, headers: { 'x-forwarded-email': OPERATOR, 'x-user-email': OPERATOR } }));
        await refused(run(command, { operators: [] }));
        await refused(run(command, { who: unverified, operators: ['unverified@example.com'] }));
        await refused(run(command, { who: { ...operator, session: owner.session } }));
        await refused(run(command, { who: { ...owner, session: operator.session } }));
        await refused(run(command, { who: { cookie: '', session: operator.session } }));
        await assert.rejects(run(command, { headers: { origin: 'https://elsewhere.example' } }), { name: 'BrowserRequestRefused' });
        await refused(run(command, { headers: { authorization: 'Bearer anything' } }));
      }
      for (const wrong of [{ ...north, operator: true }, { ...north, address: 'api' }, { ...north, address: 'North' }, { ...north, displayName: ' ' }, { ...north, email: 'north' }, { kind: 'delete', workspaceId: existing }])
        await refused(run(wrong));
      assert.deepEqual([await count('noticeos.workspaces'), await count('noticeos_identity.auth_invitation')], before);
      assert.equal(sent.length, 0);
    });

    await t.test('the session read names the operator and nobody else', async () => {
      const flag = async (who, operators) => (await readBrowserSession(options, new Headers({ cookie: who.cookie }), null, null, operators)).installationOperator;
      assert.equal(await flag(operator, [OPERATOR]), true);
      assert.equal(await flag(owner, [OPERATOR]), undefined);
      assert.equal(await flag(operator), undefined);
    });

    let created;
    await t.test('a failed or repeated request makes one workspace and one invitation', async () => {
      const failure = await run(north, { deliver: async () => { throw new Error('mail service'); } }).catch(error => error);
      assert.equal(failure.problem, 'delivery_failed');
      created = failure.workspaceId;
      const [first, ...more] = await invitationOf(created);
      assert.equal(more.length, 0);
      assert.deepEqual([first.email, first.status, first.fresh], ['north.owner@example.com', 'pending', true]);
      assert.equal((await listed(created)).owner, 'unsent');
      assert.deepEqual(await run(north), { workspaceId: created });
      assert.deepEqual(sent, [{ invitationId: first.id, workspaceId: created, email: 'north.owner@example.com' }]);
      await run(north);
      assert.equal(sent.length, 1, 'an invitation that was sent is not sent again by a repeated request');
      const row = await listed(created);
      assert.deepEqual([row.owner, row.address, row.displayName, row.status, row.email], ['invited', 'north', 'North Studio', 'active', 'north.owner@example.com']);
      await stopped(run({ ...north, email: 'someone.else@example.com' }), 'invited_another');
      await stopped(run({ ...north, displayName: 'Another name' }), 'address_taken');
      await stopped(run({ ...north, address: 'first', displayName: 'First workspace' }), 'address_taken');
      assert.equal((await invitationOf(created)).length, 1);

      const south = { kind: 'create', address: 'south', displayName: 'South Studio', email: 'south@example.com' };
      const both = await Promise.all([run(south), run(south), run(south)]);
      assert.equal(new Set(both.map(item => item.workspaceId)).size, 1);
      assert.equal((await invitationOf(both[0].workspaceId)).length, 1);
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM noticeos.workspaces WHERE slug='south'")).rows[0].n, 1);
    });

    await t.test('the new workspace has its settings and a schedule, and no unused enrollment', async () => {
      const { rows } = await admin.query('SELECT s.workspace_id FROM noticeos_schedule.active_services() s');
      assert.ok(rows.some(row => row.workspace_id === created) && !rows.some(row => row.workspace_id === existing));
      const { rows: grants } = await admin.query("SELECT actions, expires_at>now()+interval '364 days' AS year FROM noticeos_platform.workspace_service_grants WHERE workspace_id=$1", [created]);
      assert.deepEqual(grants, [{ actions: ['workflows.run'], year: true }]);
      assert.ok((await admin.query('SELECT count(*)::int AS n FROM noticeos.config_documents WHERE workspace_id=$1', [created])).rows[0].n > 3);
      assert.equal(await count('noticeos_identity.platform_enrollment'), 0);
    });

    await t.test('an open invitation is sent again unchanged and never replaced', async () => {
      const [before] = await invitationOf(created);
      await stopped(run({ kind: 'invite', workspaceId: created, email: 'other@example.com' }), 'invitation_open');
      sent.length = 0;
      await run({ kind: 'send', workspaceId: created });
      assert.equal(sent[0].invitationId, before.id);
      assert.deepEqual(await invitationOf(created), [before]);
    });

    await t.test('an expired or canceled invitation gets a new one and stays as a record', async () => {
      await admin.query("UPDATE noticeos_identity.auth_invitation SET expires_at=now()-interval '1 second' WHERE organization_id=$1", [created]);
      assert.equal((await listed(created)).owner, 'expired');
      await stopped(run({ kind: 'send', workspaceId: created }), 'invitation_closed');
      await run({ kind: 'invite', workspaceId: created, email: 'wrong.address@example.com' });
      assert.equal((await listed(created)).owner, 'invited');
      await run({ kind: 'cancel', workspaceId: created });
      assert.equal((await listed(created)).owner, 'canceled');
      await stopped(run({ kind: 'cancel', workspaceId: created }), 'invitation_closed');
      await run({ kind: 'invite', workspaceId: created, email: 'north.owner@example.com' });
      const rows = await invitationOf(created);
      assert.deepEqual(rows.map(row => row.status), ['canceled', 'canceled', 'pending']);
      assert.equal(rows[2].fresh, true);
    });

    await t.test('the first owner signs in from the invitation and can invite people without a restart', async () => {
      const invitation = (await invitationOf(created)).at(-1).id, scope = { listed: [existing] };
      assert.equal(await signIn('someone.else@example.com', { invitation, ...scope }), null);
      const joined = await signIn('north.owner@example.com', { invitation, ...scope });
      const invited = [], members = openMembershipLifecycle({ ...options, mailWorkspaceIds: [existing], authorize: () => undefined, deliver: async message => { invited.push(message); } });
      clients.push(members);
      assert.equal((await members.accept(evidence(joined), invitation)).status, 200);
      const known = async () => { const row = await listed(created); return [row.owner, row.email, row.expiresAt, row.sentAt]; };
      assert.deepEqual(await known(), ['joined', null, null, null]);
      assert.equal((await members.execute(evidence(joined), created, { kind: 'invite', email: 'colleague@example.com', role: 'viewer' })).status, 200);
      assert.equal((await members.execute(evidence(joined), created, { kind: 'invite', email: 'second.owner@example.com', role: 'owner' })).status, 200);
      assert.deepEqual(await known(), ['joined', null, null, null], 'the operator does not see whom the owner invites');
      assert.equal(invited[0].workspaceId, created);
      assert.ok(await signIn('north.owner@example.com', scope), 'later sign-in mail follows the created workspace');
      await refused(run(north, { who: joined }));
      for (const command of [{ kind: 'send', workspaceId: created }, { kind: 'cancel', workspaceId: created }, { kind: 'invite', workspaceId: created, email: OPERATOR }, north])
        await stopped(run(command), 'owner_joined');
      const foreign = await admin.query('SELECT count(*)::int AS n FROM noticeos_identity.auth_member WHERE organization_id=$1 AND user_id=$2', [created, operator.id]);
      assert.equal(foreign.rows[0].n, 0, 'creating a workspace makes the operator no member of it');
    });

    await t.test('a workspace made with the command, or closed, is listed and left alone', async () => {
      const unlisted = randomUUID();
      assert.deepEqual([await besideOthers(existing), await besideOthers(created), await besideOthers(unlisted)], [true, false, false]);
      await admin.query("INSERT INTO noticeos.workspaces(workspace_id,slug,display_name,status) VALUES($1,'command','Command workspace','active')", [unlisted]);
      await admin.query("INSERT INTO noticeos_identity.auth_organization(id,name,slug,created_at) VALUES($1,'Command workspace','command-organization',now())", [unlisted]);
      assert.equal(await besideOthers(existing), false, 'a workspace this server did not create may belong to another database');
      const row = await listed(unlisted);
      assert.deepEqual([row.owner, row.email, row.createdAt], ['other', null, null]);
      assert.equal((await listed(existing)).owner, 'joined');
      await refused(run({ kind: 'invite', workspaceId: unlisted, email: OPERATOR }));
      const { workspaceId } = (await admin.query("SELECT workspace_id AS \"workspaceId\" FROM noticeos.workspaces WHERE slug='south'")).rows[0];
      await admin.query("UPDATE noticeos.workspaces SET status='suspended' WHERE workspace_id=$1", [workspaceId]);
      await refused(run({ kind: 'send', workspaceId }));
      assert.equal((await listed(workspaceId)).status, 'suspended');
    });

    await t.test('the identity login gained the one function and nothing wider', async () => {
      const identity = closingPool(new Pool({ connectionString: url.href, max: 1 })); clients.push({ close: () => identity.end() });
      const values = [randomUUID(), randomUUID(), randomUUID(), 'west', 'West', '[]'];
      for (const [statement, parameters] of [
        ["INSERT INTO noticeos.workspaces(slug,display_name) VALUES('west','West')"],
        ["UPDATE noticeos.workspaces SET status='active'"],
        ['INSERT INTO noticeos_identity.created_workspaces(workspace_id) VALUES($1)', [existing]],
        ['DELETE FROM noticeos_identity.created_workspaces'],
        ['UPDATE noticeos_identity.created_workspaces SET created_by=NULL'],
        ["SELECT noticeos_platform.prepare_workspace($1,'west','West','west@example.com',now()+interval '1 day','[]')", [randomUUID()]],
        ['SELECT * FROM noticeos_platform.workspace_service_grants'],
        // An ended or invented sign-in creates nothing.
        ['SELECT noticeos_identity.create_workspace($1,$2,$3,$4,$5,$6)', values],
      ]) await assert.rejects(identity.query(statement, parameters), error => ['42501', '22023'].includes(error.code), statement);
      const { rows } = await admin.query(`SELECT rolname FROM pg_roles WHERE rolname LIKE 'noticeos_%' AND rolname<>'noticeos_owner'
        AND has_function_privilege(rolname,'noticeos_identity.create_workspace(uuid,uuid,uuid,text,text,jsonb)','EXECUTE')`);
      assert.deepEqual(rows, [{ rolname: 'noticeos_identity' }]);
    });
  } finally {
    await Promise.allSettled(clients.map(client => client.close()));
    await admin?.end();
    store?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
