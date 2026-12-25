import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { findPostgres, LOOPBACK_HBA } from './postgres-dev.mjs';
import { createCustomerSchedules } from './customer-schedule-tick.mjs';
import { applyMigrations } from './postgres-migrate.mjs';
import { scramVerifier } from './postgres-scram.mjs';
import { openOnLoopbackPort } from './postgres-test-cluster.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';
import { skipWithoutPostgres } from './test/postgres-skip.mjs';

const script = path.join(import.meta.dirname, 'local-workspace-owner.mjs');

async function operator(plan, action, { id, input = '' } = {}) {
  const child = spawn(process.execPath, [script, action, plan, ...(id ? [id] : [])], {
    stdio: ['pipe', 'pipe', 'pipe'], signal: AbortSignal.timeout(30000),
  });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdin.on('error', () => undefined);
  child.stdin.end(input);
  const [status] = await once(child, 'close');
  return { status, stderr, stdout, data: status === 0 ? JSON.parse(stdout) : undefined };
}

test('an operator reissues an expired enrollment and renews a scheduler grant, each for one workspace only', { timeout: 120000 }, async t => {
  const root = testFixtureRoot('n-reissue-');
  const tools = findPostgres();
  let owner, server;
  try {
    owner = await skipWithoutPostgres(t, () => openOnLoopbackPort(path.join(root, 'pg'), tools));
    if (!owner) return;
    applyMigrations(owner);
    const app = owner.applicationLogin().url();
    const login = role => {
      const secret = randomBytes(24).toString('base64url');
      owner.run(`ALTER ROLE ${role} LOGIN PASSWORD '${scramVerifier(secret)}';`);
      appendFileSync(path.join(owner.root, LOOPBACK_HBA), `host all ${role} 127.0.0.1/32 scram-sha-256\n`);
      const endpoint = new URL(app); endpoint.username = role; endpoint.password = secret;
      return endpoint.href;
    };
    const grantConnectionString = login('noticeos_service_grant');
    const ownerUrl = login('noticeos_owner'), platformDatabaseUrl = login('noticeos_platform'), identityDatabaseUrl = login('noticeos_identity');
    execFileSync(tools.pgCtl, ['reload', '-D', path.join(owner.root, 'data')], { stdio: 'ignore' });

    const teams = new Map();
    server = createServer((request, reply) => {
      const team = teams.get(request.headers.authorization);
      if (!team || request.headers['x-ntasks-workspace'] !== team.workspaceId) { reply.writeHead(403).end(); return; }
      reply.setHeader('content-type', 'application/json');
      reply.end(JSON.stringify(request.url === '/api/access/me'
        ? { kind: 'service', projects: [{ ...team, access: 'write' }] } : { projects: [{ projectId: team.projectId }] }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    const identitySecret = randomBytes(48).toString('base64url');
    function team(name) {
      const inbox = path.join(root, `${name}-inbox.txt`), sendmail = path.join(root, `${name}-mail`), file = path.join(root, `${name}.json`);
      writeFileSync(sendmail, `#!${process.execPath}\nprocess.stdin.pipe(require('node:fs').createWriteStream(${JSON.stringify(inbox)}));\n`, { mode: 0o700 });
      const ntasks = { workspaceId: randomUUID(), projectId: randomUUID() };
      const token = 'ntasks_service.' + randomBytes(24).toString('base64url');
      teams.set(`Bearer ${token}`, ntasks);
      const plan = { format: 'noticeos-local-workspace-owner/1', workspaceId: randomUUID(), serviceId: randomUUID(), slug: `${name}-team`,
        displayName: `${name} team`, intendedEmail: `${name}@example.test`, trustedOrigin: 'http://127.0.0.1:18080',
        platformDatabaseUrl, identityDatabaseUrl, identitySecret, ntasks: { origin, ...ntasks },
        mail: { sendmail, from: 'sender@example.test' } };
      const save = (to, overrides) => { writeFileSync(to, JSON.stringify({ ...plan, ...overrides }), { mode: 0o600 }); return to; };
      save(file);
      const run = (action, options) => operator(file, action, options);
      // The same command with a plan that differs in one place.
      const runChanged = (overrides, action, options) => operator(save(path.join(root, `${randomUUID()}.json`), overrides), action, options);
      const must = async (...args) => { const result = await run(...args); assert.equal(result.status, 0, result.stderr); return result.data; };
      const code = async id => {
        await must('send-code', { id });
        return /\b(\d{6})\./u.exec(readFileSync(inbox, 'utf8'))[1];
      };
      return { plan, run, runChanged, must, code, token };
    }
    const late = team('late'), other = team('other');
    const refused = async (attempt, message) => {
      const result = await attempt;
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, message);
      for (const secret of [ownerUrl, new URL(ownerUrl).password]) assert.ok(!result.stderr.includes(secret));
    };
    const reissue = (input = ownerUrl) => late.run('reissue', { input });
    const enrollments = plan => owner.sql(`SELECT id, revoked_at IS NOT NULL AS revoked, activated_at IS NOT NULL AS activated,
      expires_at>now()+interval '5 days' AS fresh FROM noticeos_identity.platform_enrollment
      WHERE workspace_id='${plan.workspaceId}' ORDER BY expires_at`);
    // Everything stored for one team, as one value to compare.
    const stored = plan => owner.sql(`SELECT
      (SELECT row_to_json(w)::text FROM noticeos.workspaces w WHERE workspace_id='${plan.workspaceId}') AS workspace,
      (SELECT string_agg(row_to_json(c)::text,'|' ORDER BY document_key) FROM noticeos.config_documents c WHERE workspace_id='${plan.workspaceId}') AS documents,
      (SELECT string_agg(row_to_json(c)::text,'|' ORDER BY change_id) FROM noticeos.config_changes c WHERE workspace_id='${plan.workspaceId}') AS changes,
      (SELECT string_agg(row_to_json(e)::text,'|' ORDER BY id) FROM noticeos_identity.platform_enrollment e WHERE workspace_id='${plan.workspaceId}') AS enrollments,
      (SELECT string_agg(row_to_json(m)::text,'|') FROM noticeos_identity.auth_member m WHERE organization_id='${plan.workspaceId}') AS members,
      (SELECT string_agg(row_to_json(g)::text,'|') FROM noticeos_platform.workspace_service_grants g WHERE workspace_id='${plan.workspaceId}') AS grants,
      (SELECT string_agg(row_to_json(d)::text,'|') FROM noticeos_platform.task_project_directory d WHERE workspace_id='${plan.workspaceId}') AS project`)[0];

    // The second team is already at work beside the waiting one.
    const [first, second] = [await late.must('prepare'), await other.must('prepare')];
    await other.must('verify-code', { id: second.enrollmentId, input: await other.code(second.enrollmentId) });
    await other.must('activate', { id: second.enrollmentId, input: other.token });
    const neighbour = stored(other.plan);
    assert.ok(neighbour.members && neighbour.grants);

    const oldCode = await late.code(first.enrollmentId);
    await refused(reissue(), /still valid\. Use recover/u);
    owner.run(`UPDATE noticeos_identity.platform_enrollment SET expires_at=now()-interval '1s' WHERE id='${first.enrollmentId}'`);
    // The app was updated while the enrollment waited: one starting setting
    // reads differently in this release and one did not exist before.
    owner.run(`UPDATE noticeos.config_documents SET body='{}' WHERE workspace_id='${late.plan.workspaceId}' AND document_key='tower';
      DELETE FROM noticeos.config_changes WHERE workspace_id='${late.plan.workspaceId}' AND document_key='constants';
      DELETE FROM noticeos.config_documents WHERE workspace_id='${late.plan.workspaceId}' AND document_key='constants';`);
    const expired = stored(late.plan);

    await t.test('an expired enrollment and its code open nothing', async () => {
      await Promise.all([
        refused(late.run('verify-code', { id: first.enrollmentId, input: oldCode }), /did not complete/u),
        refused(late.run('send-code', { id: first.enrollmentId }), /No enrollment code was sent/u),
        refused(late.run('activate', { id: first.enrollmentId, input: late.token }), /enrollment refused/u),
      ]);
      assert.deepEqual(stored(late.plan), expired);
    });

    await t.test('another login, database, recipient, address, name, project or active workspace is refused', async () => {
      const elsewhere = new URL(ownerUrl); elsewhere.pathname = '/another';
      const wrongPassword = new URL(ownerUrl); wrongPassword.password = 'not-the-password';
      await Promise.all([refused(reissue(''), /noticeos_owner connection URL/u), refused(reissue(platformDatabaseUrl), /noticeos_owner connection URL/u),
        refused(reissue(elsewhere.href), /noticeos_owner connection URL/u), refused(reissue(wrongPassword.href), /login on standard input was refused/u)]);
      await Promise.all([{ intendedEmail: 'someone@example.test' }, { slug: 'new-address' }, { displayName: 'New name' },
        { ntasks: { ...late.plan.ntasks, projectId: randomUUID() } }, { ntasks: { ...late.plan.ntasks, workspaceId: randomUUID() } },
        { workspaceId: randomUUID() }].map(change =>
        refused(late.runChanged(change, 'reissue', { input: ownerUrl }), /No waiting workspace matches this plan/u)));
      await refused(other.run('reissue', { input: ownerUrl }), /No waiting workspace matches this plan/u);
      owner.run(`UPDATE noticeos.workspaces SET status='suspended' WHERE workspace_id='${late.plan.workspaceId}'`);
      await refused(reissue(), /No waiting workspace matches this plan/u);
      owner.run(`UPDATE noticeos.workspaces SET status='provisioning' WHERE workspace_id='${late.plan.workspaceId}'`);
      assert.deepEqual(stored(late.plan), expired);
    });

    await t.test('starting settings somebody changed stop it, with the old enrollment untouched', async () => {
      const set = version => owner.run(`UPDATE noticeos.config_documents SET version=${version} WHERE workspace_id='${late.plan.workspaceId}' AND document_key='tower'`);
      set(2);
      await refused(reissue(), /starting settings/u);
      set(1);
      assert.deepEqual(stored(late.plan), expired);
    });

    let issued;
    await t.test('two operators at once get one new enrollment, and no owner or grant exists yet', async () => {
      const results = await Promise.all([reissue(), reissue()]);
      const [done, turnedAway] = results.toSorted((a, b) => a.status - b.status);
      assert.equal(done.status, 0, done.stderr);
      await refused(turnedAway, /still valid\. Use recover/u);
      issued = done.data;
      assert.equal(issued.workspaceId, late.plan.workspaceId);
      assert.match(issued.enrollmentUrl, new RegExp(issued.enrollmentId, 'u'));
      assert.deepEqual(enrollments(late.plan), [{ id: first.enrollmentId, revoked: 't', activated: 'f', fresh: 'f' },
        { id: issued.enrollmentId, revoked: 'f', activated: 'f', fresh: 't' }]);
      const after = stored(late.plan);
      assert.equal(after.workspace, expired.workspace);
      assert.equal(after.project, expired.project);
      assert.ok(!after.members && !after.grants);
      assert.equal((await late.must('recover')).enrollmentId, issued.enrollmentId);
    });

    await t.test('only a code sent for the new enrollment works, and activation makes one owner of this workspace', async () => {
      await Promise.all([
        refused(late.run('activate', { id: issued.enrollmentId, input: late.token }), /enrollment refused/u),
        refused(late.run('verify-code', { id: issued.enrollmentId, input: oldCode }), /did not complete/u),
        refused(late.run('verify-code', { id: first.enrollmentId, input: oldCode }), /did not complete/u),
      ]);
      // This test asks for codes faster than the request limit lets a person.
      owner.run('DELETE FROM noticeos_identity.auth_rate_limit');
      const code = await late.code(issued.enrollmentId);
      await refused(late.run('verify-code', { id: first.enrollmentId, input: code }), /did not complete/u);
      await late.must('verify-code', { id: issued.enrollmentId, input: code });
      await refused(late.run('activate', { id: first.enrollmentId, input: late.token }), /enrollment refused/u);
      await late.must('activate', { id: issued.enrollmentId, input: late.token });
      assert.deepEqual(owner.sql(`SELECT u.email, m.role, w.status, g.service_id FROM noticeos_identity.auth_member m
        JOIN noticeos_identity.auth_user u ON u.id=m.user_id JOIN noticeos.workspaces w ON w.workspace_id=m.organization_id
        JOIN noticeos_platform.workspace_service_grants g ON g.workspace_id=w.workspace_id WHERE w.workspace_id='${late.plan.workspaceId}'`),
      [{ email: 'late@example.test', role: 'owner', status: 'active', service_id: late.plan.serviceId }]);
      await refused(reissue(), /No waiting workspace matches this plan/u);
      assert.deepEqual(stored(other.plan), neighbour);
    });

    await t.test('an expired scheduler grant stops collection until it is renewed, and no other workspace gains anything', async () => {
      const HOUR = Date.parse('2026-11-17T10:00:00Z'), MINUTE = 60_000;
      const [mine, theirs] = [late.plan, other.plan].map(({ workspaceId, serviceId }) => ({ workspaceId, serviceId }));
      const change = (set, { serviceId } = mine) => owner.run(`UPDATE noticeos_platform.workspace_service_grants SET ${set} WHERE service_id='${serviceId}'`);
      const renew = (id = mine.serviceId) => late.run('renew', { id });
      const denied = attempt => refused(attempt, /^Renewal refused\./u);
      // One site with no domain: the hourly freshness job is its only collection.
      for (const { workspaceId } of [mine, theirs]) owner.run(`INSERT INTO noticeos.assets(workspace_id,asset_id,display_name,status,list_position)
        VALUES ('${workspaceId}','example-site','Fixture','live',1)`);
      let now = HOUR - MINUTE;
      const collected = [];
      const schedules = createCustomerSchedules({ connectionString: app, grantConnectionString, now: () => now, log() {},
        worker: { async fetch(request) { collected.push((await request.json()).workspaceId); return Response.json({ outcome: 'ran' }); } } });
      const hour = async at => {
        collected.length = 0;
        for (now of [at - MINUTE, at]) { await schedules.tick(); await schedules.whenIdle(); }
        return collected.toSorted();
      };
      try {
        assert.deepEqual(await hour(HOUR), [mine.workspaceId, theirs.workspaceId].toSorted());
        change("created_at=now()-interval '1 year', expires_at=now()-interval '1s'");
        assert.deepEqual(await hour(HOUR + 60 * MINUTE), [theirs.workspaceId]);

        // Another workspace's grant, an unknown one, one for other work, a revoked one, a suspended workspace.
        await Promise.all([denied(renew(theirs.serviceId)), denied(renew(randomUUID()))]);
        change("actions=ARRAY['assets.write']");
        await denied(renew());
        change("actions=ARRAY['workflows.run'], revoked_at=now()");
        await denied(renew());
        change('revoked_at=NULL');
        owner.run(`UPDATE noticeos.workspaces SET status='suspended' WHERE workspace_id='${mine.workspaceId}'`);
        await denied(renew());
        owner.run(`UPDATE noticeos.workspaces SET status='active' WHERE workspace_id='${mine.workspaceId}'`);
        assert.deepEqual(await hour(HOUR + 120 * MINUTE), [theirs.workspaceId]);

        const { previousExpiresAt, expiresAt, ...renewed } = await late.must('renew', { id: mine.serviceId });
        assert.deepEqual(renewed, { ...mine, actions: ['workflows.run'] });
        assert.ok(Date.parse(previousExpiresAt) < Date.now());
        assert.ok(Math.abs(Date.parse(expiresAt) - Date.now() - 365 * 86400_000) < 2 * 86400_000);
        assert.deepEqual(await hour(HOUR + 180 * MINUTE), [mine.workspaceId, theirs.workspaceId].toSorted());

        // A grant for longer keeps its end, and one that also files tasks keeps its actions.
        change("expires_at=now()+interval '3 years', actions=ARRAY['workflows.run','tasks.write']");
        const longer = await late.must('renew', { id: mine.serviceId });
        assert.equal(longer.expiresAt, longer.previousExpiresAt);
        assert.deepEqual(longer.actions, ['workflows.run', 'tasks.write']);
        assert.deepEqual(stored(other.plan), neighbour);

        // The Cloud server has no checkout: its guide renews with this program, from two private files.
        const guide = readFileSync(path.join(import.meta.dirname, '../deploy/cloud/server.md'), 'utf8');
        const program = guide.match(/notice_tool --input-type=module - .*<<'JS'\n([\s\S]*?)\n *JS\n/u)[1];
        const file = (name, value) => { const to = path.join(root, name); writeFileSync(to, JSON.stringify(value), { mode: 0o600 }); return to; };
        const files = [file('credentials.json', { noticeos_platform: { loopback: platformDatabaseUrl }, noticeos_identity: { loopback: identityDatabaseUrl } }),
          file('customer-runtime.json', { towerOrigin: 'https://cloud.example.com', identitySecret })];
        const renewByGuide = serviceId => execFileSync(process.execPath, ['--input-type=module', '-', ...files, mine.workspaceId, serviceId],
          { cwd: path.join(import.meta.dirname, '..'), input: program, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
        change("expires_at=now()+interval '9 days', actions=ARRAY['workflows.run']");
        assert.match(renewByGuide(mine.serviceId), /previousExpiresAt/u);
        assert.deepEqual(owner.sql(`SELECT expires_at > now() + interval '363 days' AS renewed FROM noticeos_platform.workspace_service_grants WHERE service_id='${mine.serviceId}'`), [{ renewed: 't' }]);
        assert.throws(() => renewByGuide(theirs.serviceId), /Platform provisioning refused/u);
        assert.deepEqual(stored(other.plan), neighbour);
      } finally { await schedules.close(); }
    });
  } finally {
    if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    owner?.close();
    if (!existsSync(path.join(root, 'pg/data/postmaster.pid'))) rmSync(root, { recursive: true, force: true });
  }
});
