import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { openEmailCodeLogin } from '../packages/postgres/src/email-code.mjs';
import { openIdentity } from '../packages/postgres/src/identity.mjs';
import { FAILURE_LIMITS } from '../packages/postgres/src/request-failures.ts';
import { SITE_REPORT_LIMITS } from '../workers/ingest/src/site-report-limits.ts';
import { WORKSPACE_SELECTION_HEADER, WORKSPACE_SESSION_HEADER } from './browser-request-policy.mjs';
import { EMAIL_CODE_PATHS } from './identity-protocol.mjs';
import { LOOPBACK_HBA, findPostgres } from './postgres-dev.mjs';
import { applyMigrations } from './postgres-migrate.mjs';
import { openOnLoopbackPort } from './postgres-test-cluster.mjs';
import { scramVerifier } from './postgres-scram.mjs';
import { REPO_ROOT } from './test-config-isolation.mjs';
import { closingPool } from './test/postgres-pool-retirement.mjs';
import { skipWithoutPostgres } from './test/postgres-skip.mjs';
import { bundleWorkerFixture, Miniflare } from './worker-entry-test-fixture.mjs';

const until = async holds => {
  for (let tries = 0; !holds(); tries++) {
    assert.ok(tries < 200, 'waited too long');
    await new Promise(resolve => { setTimeout(resolve, 25); });
  }
};
const { Pool } = createRequire(new URL('../packages/postgres/package.json', import.meta.url))('pg');

// What the customer server's gateway puts on every request it lets through.
const peerProof = randomBytes(32).toString('base64url');
const through = peer => ({ 'x-noticeos-local-peer-proof': peerProof, 'cf-connecting-ip': peer });

test('local hosted site reports use scoped, revocable grants and the existing daily revisions', { timeout: 180_000 }, async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'noticeos-site-report-'));
  let postgres, runtime;
  try {
    const tools = findPostgres();
    postgres = await skipWithoutPostgres(t, () => openOnLoopbackPort(path.join(root, 'db'), tools));
    if (!postgres) return;
    applyMigrations(postgres);
    const workspaceDatabase = postgres.applicationLogin().url();
    const password = randomBytes(32).toString('base64url');
    postgres.run("ALTER ROLE noticeos_identity LOGIN PASSWORD '" + scramVerifier(password) + "';");
    appendFileSync(path.join(postgres.root, LOOPBACK_HBA), 'host noticeos_dev noticeos_identity 127.0.0.1/32 scram-sha-256\n');
    execFileSync(tools.pgCtl, ['reload', '-D', path.join(postgres.root, 'data')], { stdio: 'pipe' });
    const identityUrl = new URL(workspaceDatabase);
    identityUrl.username = 'noticeos_identity';
    identityUrl.password = password;
    const origin = 'http://127.0.0.1:54837';
    const shadowOrigin = 'https://fixture.example.test';
    const sessionSecret = randomBytes(48).toString('base64url');
    const [a, b] = [randomUUID(), randomUUID()];
    const [owner, viewer] = [randomUUID(), randomUUID()];
    const slug = 'shared.example';
    const different = 'other.example';
    const [ownerEmail, viewerEmail] = ['writer@example.test', 'reader@example.test'];
    postgres.run(`INSERT INTO noticeos.workspaces(workspace_id,slug,display_name,status)
      VALUES (:'a'::uuid,'one','One','active'), (:'b'::uuid,'two','Two','active');
      INSERT INTO noticeos.assets(workspace_id,asset_id,domain,display_name,status,list_position) VALUES
        (:'a'::uuid,:'slug',:'slug','One shared site','live',1), (:'b'::uuid,:'slug',:'slug','Two shared site','live',1),
        (:'a'::uuid,:'different',:'different','Other site','live',2);
      INSERT INTO noticeos_identity.auth_organization(id,name,slug,created_at)
        VALUES (:'a'::uuid,'One','one',now()), (:'b'::uuid,'Two','two',now());
      INSERT INTO noticeos_identity.auth_user(id,name,email,email_verified)
        VALUES (:'owner'::uuid,'Writer',:'ownerEmail',true), (:'viewer'::uuid,'Viewer',:'viewerEmail',true);
      INSERT INTO noticeos_identity.auth_member(id,organization_id,user_id,role,created_at) VALUES
        (gen_random_uuid(),:'a'::uuid,:'owner'::uuid,'owner',now()), (gen_random_uuid(),:'b'::uuid,:'owner'::uuid,'operator',now()),
        (gen_random_uuid(),:'a'::uuid,:'viewer'::uuid,'viewer',now());`,
    { vars: { a, b, owner, viewer, ownerEmail, viewerEmail, slug, different } });
    const identity = { connectionString: identityUrl.href, trustedOrigin: origin, sessionSecret };
    async function signIn(email) {
      let otp;
      const login = openEmailCodeLogin({ ...identity, peerAddress: '127.0.0.1', async deliver(message) { otp = message.code; } });
      const request = (action, fields) => new Request(origin + EMAIL_CODE_PATHS[action], {
        method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ email, ...fields }),
      });
      try {
        assert.equal((await login.requestCode(request('request'))).status, 202);
        const verified = await login.verifyCode(request('verify', { otp }));
        assert.equal(verified.status, 200);
        const cookie = verified.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
        const reader = await openIdentity(identity);
        try { return { cookie, [WORKSPACE_SESSION_HEADER]: (await reader.session(new Headers({ cookie }))).sessionId }; }
        finally { await reader.close(); }
      } finally { await login.close(); }
    }
    const ownerSession = await signIn(ownerEmail);
    const viewerSession = await signIn(viewerEmail);
    const [tower, ingest] = await Promise.all([
      bundleWorkerFixture(root, 'tower', path.join(REPO_ROOT, 'apps/tower/worker/index.ts')),
      bundleWorkerFixture(root, 'ingest', path.join(REPO_ROOT, 'workers/ingest/src/index.ts')),
    ]);
    const enabled = { NOTICEOS_WORKSPACE_PROFILE: 'hosted', NOTICEOS_WORKSPACE_ORIGIN: origin,
      NOTICEOS_WORKSPACE_DATABASE_URL: workspaceDatabase, NOTICEOS_IDENTITY_DATABASE_URL: identityUrl.href,
      NOTICEOS_IDENTITY_SESSION_SECRET: sessionSecret, NOTICEOS_LOCAL_SITE_REPORTS: '1' };
    let outbound = 0;
    const { NOTICEOS_LOCAL_SITE_REPORTS: _optIn, ...disabled } = enabled;
    const nonLocal = { ...enabled, NOTICEOS_WORKSPACE_ORIGIN: shadowOrigin };
    const open = { ...disabled, NOTICEOS_WORKSPACE_ORIGIN: shadowOrigin, NOTICEOS_PUBLIC_SITE_REPORTS: '1' };
    const edge = { NOTICEOS_IDENTITY_EDGE: 'local-loopback', NOTICEOS_LOCAL_PEER_PROOF: peerProof };
    const tunnel = { ...edge, NOTICEOS_IDENTITY_EDGE: 'local-tunnel' };
    const CREDENTIALS_KEY = randomBytes(32).toString('base64');
    const outboundService = async () => { outbound++; return new Response(null, { status: 403 }); };
    const start = () => new Miniflare({ workers: [
      { ...tower, name: 'tower', bindings: { ...enabled, ...edge }, serviceBindings: { INGEST: 'ingest' } },
      { ...tower, name: 'disabled', bindings: { ...disabled, ...edge }, serviceBindings: { INGEST: 'ingest' } },
      { ...tower, name: 'non-local', bindings: { ...nonLocal, ...tunnel }, serviceBindings: { INGEST: 'public-ingest' } },
      { ...tower, name: 'public', bindings: { ...open, ...tunnel }, serviceBindings: { INGEST: 'public-ingest' } },
      { ...tower, name: 'no-database', bindings: { ...open, ...tunnel }, serviceBindings: { INGEST: 'no-database-ingest' } },
      { ...ingest, name: 'no-database-ingest', bindings: { ...open, CREDENTIALS_KEY, NOTICEOS_WORKSPACE_DATABASE_URL: 'postgresql://noticeos_app:none@127.0.0.1:1/none',
        NOTICEOS_IDENTITY_DATABASE_URL: 'postgresql://noticeos_identity:none@127.0.0.1:1/none' }, outboundService },
      { ...ingest, name: 'ingest', bindings: { ...enabled, CREDENTIALS_KEY }, outboundService },
      { ...ingest, name: 'public-ingest', bindings: { ...open, CREDENTIALS_KEY }, outboundService },
    ] });
    runtime = start();
    const worker = await runtime.getWorker('tower');
    const manage = (method, workspace, asset = slug, session = ownerSession, source = origin) =>
      worker.fetch(origin + '/api/assets/' + asset + '/report-token', { method, headers: { ...session, origin: source,
        [WORKSPACE_SELECTION_HEADER]: workspace } });
    const issue = async (workspace, asset) => {
      const response = await manage('POST', workspace, asset);
      assert.equal(response.status, 201, await response.clone().text());
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const body = await response.json();
      assert.equal(typeof body.token, 'string');
      return body.token;
    };
    const envelope = (count, asset = slug) => ({ asset, generatedAt: '2026-10-10T02:00:00Z',
      capabilities: ['signups'], metrics: { signups: { last24h: count, avg7d: 3, total: count + 100 } },
      flags: [{ severity: 'info', kind: 'milestone', metric: 'signups', msg: 'A site milestone' }] });
    const obtain = (instance, address, token, body, headers = {}) => instance.fetch(address + '/api/pulse', { method: 'POST',
      headers: { ...through('127.0.0.1'), authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const report = (token, body, headers) => obtain(worker, origin, token, body, headers);
    const day = async (token, payload) => {
      const response = await report(token, payload);
      assert.equal(response.status, 201, await response.clone().text());
      return (await response.json()).pulseId;
    };

    assert.equal((await manage('POST', a, slug, viewerSession)).status, 403);
    assert.equal((await manage('GET', b, slug, viewerSession)).status, 403);
    assert.equal((await manage('POST', a, slug, ownerSession, shadowOrigin)).status, 403);
    assert.equal((await manage('POST', a, 'unknown.example')).status, 404);
    assert.deepEqual(await (await manage('GET', a, slug, viewerSession)).json(), { issued: false, mayIssue: false, mayRevoke: false });
    const first = await issue(a), other = await issue(b);
    const onOtherAsset = await issue(a, different);
    assert.notEqual(first, other);
    assert.equal((await report(first, envelope(1, different))).status, 401);
    assert.equal((await report(first.replace(a, b), envelope(1))).status, 401);
    assert.equal((await report(first, envelope(1), { [WORKSPACE_SELECTION_HEADER]: b })).status, 401);
    assert.equal((await report(ownerSession.cookie, envelope(1))).status, 401);
    assert.equal((await report(first, envelope(1), { origin })).status, 401, 'a page in a browser is no sender');
    const inactive = await runtime.getWorker('disabled');
    assert.equal((await obtain(inactive, origin, first, envelope(1))).status, 404);
    assert.equal((await obtain(await runtime.getWorker('non-local'), shadowOrigin, first, envelope(1))).status, 404);
    assert.equal((await report(first, { asset: slug, metrics: 3 })).status, 422);
    assert.equal((await report(first.replace(a, b), { asset: slug, metrics: 3 })).status, 401);

    const firstDay = await day(first, envelope(1));
    const otherDay = await day(other, envelope(11));
    assert.equal(await day(first, envelope(1)), firstDay);
    assert.equal(await day(other, envelope(11)), otherDay);
    const rotated = await issue(a);
    assert.notEqual(rotated, first);
    assert.equal((await report(first, envelope(99))).status, 401);
    assert.equal(await day(rotated, envelope(7)), firstDay);
    assert.equal(await day(other, envelope(17)), otherDay);
    assert.equal((await manage('DELETE', a)).status, 204);
    assert.equal((await report(rotated, envelope(99))).status, 401);
    assert.equal((await manage('GET', a)).status, 200);
    assert.equal((await (await manage('GET', a)).json()).issued, false);
    assert.ok(await day(onOtherAsset, envelope(25, different)));
    assert.equal((await (await manage('GET', b)).json()).issued, true);
    postgres.run("UPDATE noticeos.workspaces SET status='suspended' WHERE workspace_id=:'id'::uuid;", { vars: { id: b } });
    assert.equal((await report(other, envelope(99))).status, 401);
    const stored = postgres.sql(`SELECT workspace_id, array_agg((envelope->'metrics'->'signups'->>'last24h')::int ORDER BY revision)::text AS counts,
      max(revision)::text AS revisions FROM noticeos.pulses WHERE asset_id='shared.example' GROUP BY workspace_id`);
    assert.deepEqual(new Map(stored.map(row => [row.workspace_id, [row.counts, row.revisions]])),
      new Map([[a, ['{1,1,7}', '3']], [b, ['{11,11,17}', '3']]]));
    const current = postgres.sql("SELECT workspace_id, envelope->'metrics'->'signups'->>'last24h' AS latest FROM noticeos.current_pulses WHERE asset_id='shared.example'");
    assert.deepEqual(new Map(current.map(row => [row.workspace_id, row.latest])), new Map([[a, '7'], [b, '17']]));
    assert.deepEqual(postgres.sql(`SELECT workspace_id, count(*)::int AS n FROM noticeos.current_flags
      WHERE asset_id='shared.example' AND rule_id='asset-declared' GROUP BY workspace_id`).map(row => row.n), ['1', '1']);
    const vault = postgres.sql(`SELECT provider, encode(ciphertext, 'hex') AS ciphertext, field_names::text
      FROM noticeos.connection_secrets JOIN noticeos.integration_connections USING (workspace_id,connection_id)`);
    assert.equal(vault.length, 2);
    const hex = Buffer.from(other).toString('hex');
    const secretHash = createHash('sha256').update(other).digest('hex');
    assert.ok(vault.every(row => !row.ciphertext.includes(hex) && !row.ciphertext.includes(secretHash)));

    postgres.run("UPDATE noticeos.workspaces SET status='active';");
    let mine = await issue(a);
    const revoked = onOtherAsset, neighbour = await issue(b);
    assert.equal((await manage('DELETE', a, different)).status, 204);
    const send = async (token, body, { to = '/api/pulse', peer = '192.0.2.10', method = 'POST', headers = {}, at = 'public' } = {}) => {
      const instance = await runtime.getWorker(at);
      return instance.fetch(shadowOrigin + to, { method, headers: { ...through(peer), 'content-type': 'application/json',
        ...(token === null ? {} : { authorization: 'Bearer ' + token }), ...headers },
      ...(method === 'POST' ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}) });
    };
    const answer = async response => [response.status, await response.text()];
    const refusal = [401, JSON.stringify({ error: 'unauthorized' })];
    const madeUp = () => 'noticeos_site_v1.' + a + '.' + randomBytes(32).toString('base64url');
    const latest = () => Object.fromEntries(postgres.sql(`SELECT workspace_id, envelope->'metrics'->'signups'->>'last24h' AS latest
      FROM noticeos.current_pulses WHERE asset_id='shared.example' AND pulse_date='2026-10-10'`).map(row => [row.workspace_id, row.latest]));
    const failures = (kind = '') => postgres.sql('SELECT key, count FROM noticeos_identity.auth_rate_limit ORDER BY key')
      .filter(row => row.key.startsWith('site-token|' + kind));

    // Runs `work` while another session holds one lock the request will ask for.
    const whileHeld = async (lock, work) => {
      const blocker = closingPool(new Pool({ host: postgres.socketDir, port: postgres.loopbackPort, database: 'noticeos_dev', user: 'postgres', max: 1 }));
      const client = await blocker.connect();
      const waiting = async count => {
        for (let tries = 0; tries < 200; tries++) {
          const { rows: [row] } = await client.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND NOT granted");
          if (row.n >= count) return;
          await new Promise(resolve => { setTimeout(resolve, 25); });
        }
        assert.fail('nothing waits for the lock');
      };
      try {
        await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [lock]);
        return await work(waiting, () => client.query('SELECT pg_advisory_unlock_all()'));
      } finally { client.release(); await blocker.end(); }
    };

    await t.test('a report to the public address is stored for the site its token was issued for', async () => {
      const stored = await send(mine, envelope(41));
      assert.equal(stored.status, 201, await stored.clone().text());
      assert.equal(stored.headers.get('cache-control'), 'no-store');
      assert.deepEqual(latest(), { [a]: '41', [b]: '17' });
      assert.equal((await send(neighbour, envelope(42))).status, 201);
      assert.deepEqual(latest(), { [a]: '41', [b]: '42' });
    });

    await t.test('every refusal at the public address is the same answer', async () => {
      const before = latest();
      const forged = 'noticeos_site_v1.' + a + '.' + randomBytes(32).toString('base64url');
      for (const [why, token, body, headers] of [
        ['no token', null, envelope(99)], ['no known token', 'nope', envelope(99)], ['a made-up token', forged, envelope(99)],
        ['a revoked token', revoked, envelope(99, different)], ['a replaced token', rotated, envelope(99)],
        ["another site's token", mine, envelope(99, different)], ['a site that does not exist', mine, envelope(99, 'nowhere.example')],
        ['no site', mine, {}], ["another workspace's token", neighbour, envelope(99, different)],
        ['a token moved to another workspace', mine.replace(a, b), envelope(99)], ['a workspace that does not exist', mine.replace(a, randomUUID()), envelope(99)],
        ['another workspace named beside the token', mine, envelope(99), { [WORKSPACE_SELECTION_HEADER]: b }],
        ['a session beside the token', mine, envelope(99), { cookie: ownerSession.cookie }],
      ]) {
        const response = await send(token, body, { peer: '192.0.2.20', headers });
        assert.equal(response.headers.get('set-cookie'), null, why);
        assert.deepEqual([...response.headers.keys()].filter(name => name.startsWith('access-control-')), [], why);
        assert.deepEqual(await answer(response), refusal, why);
      }
      assert.deepEqual(latest(), before);
    });

    await t.test('the public address takes one bounded JSON report and nothing else', async () => {
      const before = latest(), counted = failures();
      for (const headers of [{ 'content-type': 'text/plain' }, { 'content-type': 'application/x-www-form-urlencoded' }]) {
        assert.equal((await send(mine, envelope(99), { headers })).status, 400);
      }
      assert.equal((await send(mine, 'not json')).status, 400);
      assert.equal((await send(mine, { ...envelope(99), padding: 'x'.repeat(256 * 1024) })).status, 400);
      for (const method of ['GET', 'PUT', 'DELETE', 'OPTIONS']) {
        const response = await send(mine, undefined, { method, headers: { 'access-control-request-method': 'POST' } });
        assert.equal(response.status, 404, method);
        assert.deepEqual([...response.headers.keys()].filter(name => name.startsWith('access-control-')), []);
      }
      const instance = await runtime.getWorker('public');
      const direct = (address, headers) => instance.fetch(address, { method: 'POST', body: JSON.stringify(envelope(99)),
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + mine, ...headers } });
      assert.equal((await direct(shadowOrigin + '/api/pulse?workspace=' + b, through('192.0.2.10'))).status, 404);
      // Only the gateway can say which address a request came from.
      assert.equal((await direct(shadowOrigin + '/api/pulse', { 'cf-connecting-ip': '192.0.2.10' })).status, 503);
      assert.equal((await direct(shadowOrigin + '/api/pulse', { ...through('192.0.2.10'), 'x-noticeos-local-peer-proof': 'x'.repeat(43) })).status, 503);
      assert.deepEqual([latest(), failures()], [before, counted]);
    });

    const release = (commit, more = {}) => ({ asset: slug, kind: 'deploy', ref: commit.repeat(40), note: 'Clearer menus\nRefs: ex-7', ...more });
    const deploy = (token, body, options) => send(token, body, { to: '/api/annotations', ...options });
    const deploys = () => postgres.sql(`SELECT workspace_id, asset_id, kind, ref, note FROM noticeos.annotations ORDER BY annotation_number`);
    const checks = () => postgres.sql(`SELECT workspace_id, asset_id, readback_bead, scope->>'page' AS page FROM noticeos.watch_windows ORDER BY window_id`);
    const finding = (workspace, task) => postgres.run(`INSERT INTO noticeos.task_snapshots(workspace_id, captured_at, payload)
      VALUES (:'workspace'::uuid, now(), :'payload'::jsonb);`, { vars: { workspace, payload: JSON.stringify({ projects: [{ asset: slug, prefix: 'ex', ok: true,
      handoffs: [{ kind: 'page', key: 'https://shared.example/menus', beadId: task, status: 'open', closedAt: null }] }] }) } });

    await t.test("a site's release is recorded once and opens its task's outcome check", async () => {
      finding(a, 'ex-7');
      const recorded = await deploy(mine, release('a'));
      assert.equal(recorded.status, 201, await recorded.clone().text());
      assert.equal(recorded.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await recorded.json(), { created: true, duplicate: false, check: 'opened' });
      const again = await deploy(mine, release('a'));
      assert.deepEqual([again.status, await again.json()], [200, { created: false, duplicate: true, check: 'exists' }]);
      assert.deepEqual(deploys(), [{ workspace_id: a, asset_id: slug, kind: 'deploy', ref: 'a'.repeat(40),
        note: 'Clearer menus\nRefs: ex-7\nRecorded with the key of shared.example' }]);
      assert.deepEqual(checks(), [{ workspace_id: a, asset_id: slug, readback_bead: 'ex-7', page: 'https://shared.example/menus' }]);
      // The other workspace has a site of the same name, and no such finding.
      assert.deepEqual(await (await deploy(neighbour, release('b'))).json(), { created: true, duplicate: false, check: 'no_finding' });
      assert.deepEqual(deploys().map(row => row.workspace_id), [a, b]);
      assert.equal(checks().length, 1);
    });

    await t.test('every refused release gets the same answer and changes nothing', async () => {
      const before = [deploys(), checks(), latest()];
      for (const [why, token, body, headers] of [
        ['no token', null, release('c')], ['a revoked token', revoked, release('c', { asset: different })], ['a replaced token', rotated, release('c')],
        ["another site's token", mine, release('c', { asset: different })], ["another workspace's token", neighbour, release('c', { asset: different })],
        ['a token moved to another workspace', mine.replace(a, b), release('c')], ['a site that does not exist', mine, release('c', { asset: 'nowhere.example' })],
        ['no site', mine, release('c', { asset: undefined })], ['no object', mine, [release('c')]],
        ['another workspace named beside the token', mine, release('c'), { [WORKSPACE_SELECTION_HEADER]: b }],
        ['a session beside the token', mine, release('c'), { cookie: ownerSession.cookie }],
        ...['external', 'content', 'incident', 'Deploy', null, ['deploy']].map(kind => [`the kind ${kind}`, mine, release('c', { kind })]),
        ['another kind with a wrong token', neighbour.replace(b, a), release('c', { kind: 'external' })],
      ]) {
        const response = await deploy(token, body, { peer: '192.0.2.21', headers });
        assert.deepEqual([...response.headers.keys()].filter(name => name === 'set-cookie' || name.startsWith('access-control-')), [], why);
        assert.deepEqual(await answer(response), refusal, why);
      }
      const counted = failures();
      for (const body of [release('c', { at: '2026-01-01T00:00:00Z' }), release('c', { ref: 'main' }), release('c', { note: 'noticeos-release-v1:1.0' })]) {
        assert.equal((await deploy(mine, body)).status, 422);
      }
      assert.equal((await deploy(mine, release('c', { note: 'x'.repeat(16 * 1024) }))).status, 400);
      assert.equal((await deploy(mine, release('c'), { headers: { 'content-type': 'text/plain' } })).status, 400);
      for (const method of ['GET', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) assert.equal((await deploy(mine, undefined, { method })).status, 404, method);
      assert.equal((await deploy(mine, release('c'), { to: '/api/annotations?asset=' + slug })).status, 404);
      for (const [name, address] of [['disabled', origin], ['non-local', shadowOrigin]]) {
        const response = await (await runtime.getWorker(name)).fetch(address + '/api/annotations', { method: 'POST', body: JSON.stringify(release('c')),
          headers: { ...through('127.0.0.1'), 'content-type': 'application/json', authorization: 'Bearer ' + mine } });
        assert.equal(response.status, 404, name);
      }
      assert.deepEqual([deploys(), checks(), latest()], before);
      assert.deepEqual(failures(), counted);
    });

    await t.test('a token revoked while its release is being recorded writes nothing more', async () => {
      finding(a, 'ex-8');
      const held = [deploys().length, checks().length];
      await whileHeld(`noticeos.annotation:${a}:${JSON.stringify([slug, 'newest', 'deploy'])}`, async (waiting, letGo) => {
        const recording = deploy(mine, release('d', { note: 'Shorter menus\nRefs: ex-8' }));
        await waiting(1);
        const revoking = manage('DELETE', a);
        await waiting(2);
        await letGo();
        const recorded = await recording;
        assert.deepEqual([recorded.status, await recorded.json()], [201, { created: true, duplicate: false, check: 'failed' }]);
        assert.equal((await revoking).status, 204);
      });
      assert.deepEqual([deploys().length, checks().length], [held[0] + 1, held[1]]);
      assert.deepEqual(await answer(await deploy(mine, release('e'))), refusal);
      assert.equal(deploys().length, held[0] + 1);
      mine = await issue(a);
    });

    await t.test('what is refused for its form alone asks no database and is not counted', async () => {
      const at = 'no-database', before = failures();
      for (const [why, token, body, options] of [
        ['no token', null, envelope(1)], ['a malformed token', 'nope', envelope(1)], ['no site', mine, {}],
        ['a session beside the token', mine, envelope(1), { headers: { cookie: ownerSession.cookie } }],
        ['another workspace beside the token', mine, envelope(1), { headers: { [WORKSPACE_SELECTION_HEADER]: b } }],
        ['another kind of event', mine, release('c', { kind: 'external' }), { to: '/api/annotations' }],
      ]) assert.deepEqual(await answer(await send(token, body, { at, ...options })), refusal, why);
      assert.equal((await send(mine, envelope(1), { at })).status, 503, 'this instance has no database');

      // Its own mistakes at one address do not close the other one to a site.
      for (let count = 0; count < FAILURE_LIMITS.perSecret; count++) {
        for (const token of [mine, mine.replace(/.$/u, 'x')]) {
          assert.deepEqual(await answer(await deploy(token, release('c', { kind: 'external' }))), refusal);
        }
      }
      assert.deepEqual(failures(), before);
      assert.equal((await send(mine, envelope(46))).status, 201);
    });

    await t.test('a request holds one database connection at a time', async () => {
      const connections = () => Object.fromEntries(postgres.sql(`SELECT usename, count(*)::int AS n FROM pg_stat_activity
        WHERE usename IN ('noticeos_app', 'noticeos_identity') AND application_name <> 'psql' GROUP BY usename`).map(row => [row.usename, Number(row.n)]));
      await until(() => Object.keys(connections()).length === 0);
      const sending = await whileHeld(['noticeos.site-report', a, slug].join('\n'), async (waiting, letGo) => {
        const sent = send(mine.replace(/.$/u, mine.endsWith('A') ? 'E' : 'A'), envelope(1), { peer: '192.0.2.22' });
        await waiting(1);
        assert.deepEqual(connections(), { noticeos_app: 1 });
        await letGo();
        return sent;
      });
      assert.deepEqual(await answer(sending), refusal);
    });

    await t.test('a site that does not exist costs the same statements as one that does', async () => {
      postgres.run('CREATE EXTENSION IF NOT EXISTS pg_stat_statements;');
      const statements = async asset => {
        postgres.run('SELECT pg_stat_statements_reset();');
        assert.deepEqual(await answer(await send(madeUp(), envelope(1, asset), { peer: '192.0.2.23' })), refusal);
        return postgres.sql(`SELECT queryid, calls FROM pg_stat_statements JOIN pg_roles ON pg_roles.oid = userid
          WHERE rolname = 'noticeos_app' ORDER BY queryid`);
      };
      const existing = await statements(slug);
      assert.ok(existing.length > 3);
      assert.deepEqual(await statements('nowhere.example'), existing);
    });

    await t.test('a report has bounds that no real one meets', async () => {
      const { metrics, flags, nameLength, messageLength, clockAheadMs } = SITE_REPORT_LIMITS;
      const many = (count, value) => Array.from({ length: count }, (_, index) => value(index));
      const counts = names => Object.fromEntries(names.map(name => [name, { last24h: 1, avg7d: 1, total: 1 }]));
      const flag = index => ({ severity: 'info', kind: 'milestone', metric: 'x'.repeat(nameLength), msg: String(index).padEnd(messageLength, 'y') });
      const names = many(metrics, index => 'metric' + index);
      const largest = { ...envelope(1), capabilities: names, metrics: counts(names), flags: many(flags, flag) };
      assert.equal((await send(mine, largest)).status, 201);
      const stored = () => postgres.sql('SELECT count(*) AS pulses, (SELECT count(*) FROM noticeos.flags) AS flags FROM noticeos.pulses');
      const before = stored();
      const ahead = ms => new Date(Date.now() + ms).toISOString();
      const nul = String.fromCharCode(0), half = String.fromCharCode(0xd800);
      for (const [path, change] of [
        ['metrics', { metrics: counts([...names, 'one-more']) }], ['capabilities', { capabilities: [...names, 'one-more'] }],
        ['flags', { flags: many(flags + 1, flag) }], ['metrics', { metrics: counts(['x'.repeat(nameLength + 1)]) }],
        ['flags', { flags: [{ ...flag(1), msg: 'y'.repeat(messageLength + 1) }] }],
        ['generatedAt', { generatedAt: '2999-01-01T00:00:00Z' }], ['generatedAt', { generatedAt: ahead(clockAheadMs + 60_000) }],
        ['capabilities.0', { capabilities: ['sign' + nul + 'ups'] }], ['metrics', { metrics: counts(['sign' + nul + 'ups']) }],
        ['flags.0.msg', { flags: [{ severity: 'info', kind: 'milestone', msg: 'one' + half }] }],
        ['negativeByPage.0.page', { negativeByPage: [{ page: '/one' + nul, count: 1 }] }],
        // A valid date-time whose offset the database does not know.
        ['', { generatedAt: '2026-10-10T02:00:00+23:00' }],
      ]) {
        const response = await send(mine, { ...envelope(1), ...change });
        const text = await response.text();
        assert.equal(response.status, 422, path + ' ' + text);
        assert.deepEqual(JSON.parse(text).issues.map(issue => issue.path), [path]);
        assert.deepEqual(await answer(await send(madeUp(), { ...envelope(1), ...change }, { peer: '192.0.2.24' })), refusal, 'only a right token learns what is wrong');
      }
      assert.deepEqual(stored(), before);
      assert.equal((await send(mine, { ...envelope(1), generatedAt: ahead(clockAheadMs - 60_000) })).status, 201);
      postgres.run("DELETE FROM noticeos.flags; DELETE FROM noticeos.pulses WHERE pulse_date > '2026-10-10';");
    });

    await t.test('one site can fill neither the day of another nor the disk', async () => {
      const { reportsPerDay, reportBytesPerDay, releasesPerDay } = SITE_REPORT_LIMITS;
      const full = async (response, error) => {
        assert.deepEqual(await answer(response.clone()), [429, JSON.stringify({ error })]);
        const seconds = Number(response.headers.get('retry-after'));
        assert.ok(seconds > 0 && seconds <= 86_400, String(seconds));
      };
      const age = () => postgres.run("UPDATE noticeos.pulses SET received_at = received_at - interval '1 day'; UPDATE noticeos.annotations SET at = at - interval '1 day';");
      const fill = (count, text = '') => postgres.run(`INSERT INTO noticeos.pulses(workspace_id, asset_id, pulse_date, received_at, envelope)
        SELECT :'a'::uuid, :'slug', date '2020-01-01' + n, now(), json_build_object('asset', :'slug', 'pad', ${text || "''"}) FROM generate_series(1, :'count'::int) n;`,
      { vars: { a, slug, count } });
      age();
      fill(reportsPerDay - 1);
      assert.equal((await send(mine, envelope(47))).status, 201);
      await full(await send(mine, envelope(48)), 'too_many_reports');
      assert.equal((await send(neighbour, envelope(49))).status, 201);
      assert.deepEqual(latest(), { [a]: '47', [b]: '49' });
      assert.deepEqual(await answer(await send(madeUp(), envelope(1), { peer: '192.0.2.25' })), refusal, 'only a right token learns of it');

      postgres.run("DELETE FROM noticeos.pulses WHERE pulse_date < '2026-01-01';");
      fill(1, `(SELECT string_agg(md5(g::text), '') FROM generate_series(1, ${reportBytesPerDay / 32}) g)`);
      await full(await send(mine, envelope(48)), 'too_many_reports');
      age();
      assert.equal((await send(mine, envelope(48))).status, 201);

      postgres.run(`INSERT INTO noticeos.annotations(workspace_id, asset_id, at, kind, ref, note)
        SELECT :'a'::uuid, :'slug', now(), 'deploy', lpad(n::text, 40, '0'), E'Deploy\nRecorded with the key of ' || :'slug' FROM generate_series(1, :'count'::int) n;`,
      { vars: { a, slug, count: releasesPerDay } });
      await full(await deploy(mine, release('1')), 'too_many_releases');
      assert.equal((await deploy(neighbour, release('1'))).status, 201);
      age();
      assert.equal((await deploy(mine, release('1'))).status, 201);
      postgres.run("DELETE FROM noticeos.pulses WHERE pulse_date < '2026-01-01';");
    });

    await t.test('repeated failures have to wait, also after a restart, and stop no other sender', async () => {
      const { windowSeconds, perSecret, perAddress } = FAILURE_LIMITS;
      const peer = '192.0.2.30';
      postgres.run('DELETE FROM noticeos_identity.auth_rate_limit;');
      const waits = async response => {
        assert.deepEqual(await answer(response.clone()), [429, JSON.stringify({ error: 'too_many_requests' })]);
        const seconds = Number(response.headers.get('retry-after'));
        assert.ok(seconds > 0 && seconds <= windowSeconds, String(seconds));
      };
      // One site's token in another site's sender.
      for (let count = 0; count < perSecret; count++) assert.deepEqual(await answer(await send(mine, envelope(1, different), { peer })), refusal);
      await waits(await send(mine, envelope(1, different), { peer }));
      await waits(await send(mine, envelope(1, different), { peer: '192.0.2.31' }));
      await waits(await deploy(mine, release('f', { asset: different }), { peer }));
      assert.equal((await send(mine, envelope(51), { peer })).status, 201);
      assert.deepEqual(await answer(await send(neighbour, envelope(1, different), { peer })), refusal);

      const count = () => Number(failures('address|' + peer)[0].count);
      while (count() < perAddress) {
        await Promise.all(Array.from({ length: Math.min(8, perAddress - count()) }, async () => {
          assert.deepEqual(await answer(await send(madeUp(), envelope(1), { peer })), refusal);
        }));
      }
      const full = failures();
      await waits(await send(madeUp(), envelope(1), { peer }));
      assert.deepEqual(await answer(await send(null, envelope(1), { peer })), refusal);
      assert.deepEqual(failures(), full, 'a full address adds no more counters');
      assert.deepEqual(await answer(await send(madeUp(), envelope(1), { peer: '192.0.2.32' })), refusal);
      // Behind a tunnel every site has this address too.
      for (const [token, value] of [[mine, 52], [neighbour, 53]]) assert.equal((await send(token, envelope(value), { peer })).status, 201);
      assert.deepEqual(latest(), { [a]: '52', [b]: '53' });
      await waits(await deploy(madeUp(), release('f'), { peer }));
      assert.equal((await deploy(mine, release('f'), { peer })).status, 201);

      await runtime.dispose();
      runtime = start();
      await waits(await send(madeUp(), envelope(1), { peer }));
      await waits(await send(mine, envelope(1, different), { peer }));
      assert.equal((await send(mine, envelope(54), { peer })).status, 201);

      assert.ok(failures().every(row => !row.key.includes(mine) && !row.key.includes(createHash('sha256').update(mine).digest('hex'))));
      postgres.run(`UPDATE noticeos_identity.auth_rate_limit SET last_request = last_request - ${windowSeconds * 1000}`);
      assert.deepEqual(await answer(await send(mine, envelope(1, different), { peer })), refusal);
      assert.equal(count(), 1);
    });
    assert.equal(outbound, 0);
  } finally {
    try { await runtime?.dispose(); }
    finally { postgres?.close(); rmSync(root, { recursive: true, force: true }); }
  }
});
