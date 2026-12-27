import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { AGENT_NAMES, IDENTITY_NAMES, agentPlugins } from '../packages/postgres/src/identity.mjs';
import { openAgentSignIn } from '../packages/postgres/src/agent-sign-in.mjs';
import { openIdentity } from '../packages/postgres/src/identity.mjs';
import { createWorkspaceAdmission } from './workspace-admission.mjs';
import { createHostedMcp, MCP_PATH } from './hosted-mcp.mjs';
import { AGENT_ACCESS_PATHS, AUTHORIZATION_SERVER_METADATA_PATH, PROTECTED_RESOURCE_METADATA_PATH } from './agent-access.mjs';
import { WORKSPACE_SESSION_HEADER } from './browser-request-policy.mjs';
import { createPanelOperations } from './panel-mcp.mjs';
import { PANEL_QUERY_LIMITS, queryPanel } from './panel-query.mjs';
import { findPostgres, LOOPBACK_HBA, migrationsFrom } from './postgres-dev.mjs';
import { openOnLoopbackPort } from './postgres-test-cluster.mjs';
import { skipWithoutPostgres } from './test/postgres-skip.mjs';
import { applyMigrations } from './postgres-migrate.mjs';
import { REPO_ROOT } from './test-config-isolation.mjs';

// Agent sign-in (migration 0014, packages/postgres/src/
// agent-sign-in.mts): the maintained OAuth provider behind fixed routes, a
// person approving an agent once, and one token that reaches each of the
// person's workspaces as far as the person's role there allows.

const requireIdentity = createRequire(path.join(REPO_ROOT, 'packages/postgres/package.json'));
const { Pool } = requireIdentity('pg');
const { betterAuth } = await import(requireIdentity.resolve('better-auth/minimal'));
const { getMigrations } = await import(requireIdentity.resolve('better-auth/db/migration'));
const { organization, emailOTP } = await import(requireIdentity.resolve('better-auth/plugins'));
const { kyselyAdapter } = await import(requireIdentity.resolve('@better-auth/kysely-adapter'));
const { Kysely, PostgresDialect } = await import(requireIdentity.resolve('kysely'));

const origin = 'https://tower.example.test';
const redirect = 'http://127.0.0.1:33418/callback';
const browser = { origin, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' };
const base64url = buffer => buffer.toString('base64url');
const claims = token => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));

test('an agent registers, its person approves it once, and its token reaches each workspace as far as the role allows', { timeout: 120_000 }, async t => {
  const tools = findPostgres();
  const root = mkdtempSync(path.join(os.tmpdir(), 'n-agent-sign-in-'));
  let owner, admin, enginePool, signIn, identity, primaryError;
  try {
    owner = await skipWithoutPostgres(t, () => openOnLoopbackPort(path.join(root, 'pg'), tools)); if (!owner) return;
    admin = new Pool({ host: owner.socketDir, port: owner.loopbackPort, database: 'noticeos_dev', user: 'postgres', max: 1 });
    // pool.end() resolves before its sockets close, so stopping Postgres right after can still reach a closing client.
    admin.on('error', () => undefined);
    // 0014 is exactly what the maintained generator builds for these plugins.
    const before = path.join(root, 'before'); mkdirSync(before);
    for (const name of readdirSync(path.join(REPO_ROOT, 'db/postgres/migrations')).filter(name => name < '0014_')) {
      copyFileSync(path.join(REPO_ROOT, 'db/postgres/migrations', name), path.join(before, name));
    }
    applyMigrations(owner, { dir: before });
    const generated = await (await getMigrations({
      database: { dialect: new PostgresDialect({ pool: admin }), type: 'postgres', schemaName: 'noticeos_identity', transaction: true },
      baseURL: origin, advanced: { database: { generateId: 'uuid' } }, logger: { disabled: true },
      user: IDENTITY_NAMES.user, account: IDENTITY_NAMES.account, verification: IDENTITY_NAMES.verification, session: IDENTITY_NAMES.session,
      rateLimit: { enabled: true, storage: 'database', modelName: 'auth_rate_limit', fields: { key: 'key', count: 'count', lastRequest: 'last_request' } },
      plugins: [organization({ schema: IDENTITY_NAMES.organization }), emailOTP({ sendVerificationOTP: async () => {} }), ...agentPlugins(origin)],
    })).compileMigrations();
    const shapes = sql => sql.split('\n').filter(line => /^create (unique )?(table|index)/u.test(line));
    assert.deepEqual(shapes(readFileSync(path.join(REPO_ROOT, 'db/postgres/migrations/0014_agent_sign_in.sql'), 'utf8')), shapes(generated));
    assert.ok(Object.values(AGENT_NAMES.oauth).every(model => /^auth_[a-z_]+$/u.test(model.modelName)));
    assert.deepEqual(applyMigrations(owner).applied, migrationsFrom('0014_'));

    const password = randomBytes(32).toString('base64url');
    await admin.query('ALTER ROLE noticeos_identity LOGIN');
    await admin.query(`ALTER ROLE noticeos_identity PASSWORD '${password}'`);
    appendFileSync(path.join(owner.root, LOOPBACK_HBA), 'host all noticeos_identity 127.0.0.1/32 scram-sha-256\n');
    execFileSync(tools.pgCtl, ['reload', '-D', path.join(owner.root, 'data')], { stdio: 'pipe' });
    const url = new URL(owner.applicationLogin().url()); url.username = 'noticeos_identity'; url.password = password;
    const sessionSecret = randomBytes(48).toString('base64url');
    const options = { connectionString: url.href, trustedOrigin: origin, sessionSecret };

    // A person with a session, operator of one workspace and viewer of another.
    enginePool = new Pool({ connectionString: url.href, max: 1 });
    enginePool.on('error', () => undefined);
    const fixture = betterAuth({
      database: kyselyAdapter(new Kysely({ dialect: new PostgresDialect({ pool: enginePool }) }).withSchema('noticeos_identity'), { type: 'postgres', transaction: true }),
      baseURL: origin, trustedOrigins: [origin], secret: sessionSecret, telemetry: { enabled: false }, logger: { disabled: true },
      advanced: { database: { generateId: 'uuid' } }, emailAndPassword: { enabled: true },
      user: IDENTITY_NAMES.user, account: IDENTITY_NAMES.account, verification: IDENTITY_NAMES.verification,
      session: { ...IDENTITY_NAMES.session, cookieCache: { enabled: false } },
      plugins: [organization({ allowUserToCreateOrganization: false, schema: IDENTITY_NAMES.organization })],
    });
    const signUp = async email => {
      const signup = await fixture.handler(new Request(`${origin}/api/auth/sign-up/email`, { method: 'POST', headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Agent owner', email, password: randomBytes(24).toString('base64url') }) }));
      assert.equal(signup.status, 200);
      const person = (await signup.json()).user;
      const [{ id: sessionId }] = (await enginePool.query('SELECT id FROM noticeos_identity.auth_session WHERE user_id=$1', [person.id])).rows;
      return { person, sessionId, cookie: signup.headers.getSetCookie().map(value => value.split(';')[0]).join('; ') };
    };
    const { person, sessionId, cookie } = await signUp('person@example.test');
    const [operated, viewed] = [randomUUID(), randomUUID()];
    for (const [id, slug, role] of [[operated, 'operated', 'operator'], [viewed, 'viewed', 'viewer']]) {
      await admin.query("INSERT INTO noticeos.workspaces(workspace_id,slug,display_name,status) VALUES($1,$2,$2,'active')", [id, slug]);
      await enginePool.query('INSERT INTO noticeos_identity.auth_organization(id,name,slug,created_at) VALUES($1,$2,$2,now())', [id, slug]);
      await enginePool.query('INSERT INTO noticeos_identity.auth_member(id,organization_id,user_id,role,created_at) VALUES($1,$2,$3,$4,now())', [randomUUID(), id, person.id, role]);
    }

    signIn = openAgentSignIn({ ...options, peerAddress: '203.0.113.7' });
    const call = (pathname, init = {}) => signIn.handle(new Request(origin + pathname, init));

    // Discovery: the MCP endpoint names this server; this server describes itself.
    const resource = await (await call(PROTECTED_RESOURCE_METADATA_PATH)).json();
    assert.deepEqual(resource, { resource: `${origin}/api/mcp`, authorization_servers: [`${origin}/api/auth`],
      scopes_supported: ['tasks:read', 'tasks:write', 'evidence:read'], bearer_methods_supported: ['header'], resource_name: 'Notice' });
    const server = await (await call(AUTHORIZATION_SERVER_METADATA_PATH)).json();
    assert.equal(server.issuer, `${origin}/api/auth`);
    assert.equal(server.authorization_endpoint, `${origin}/api/auth/oauth2/authorize`);
    assert.equal(server.token_endpoint, `${origin}/api/auth/oauth2/token`);
    assert.equal(server.registration_endpoint, `${origin}/api/auth/oauth2/register`);
    assert.deepEqual(server.code_challenge_methods_supported, ['S256']);
    assert.equal(server.authorization_response_iss_parameter_supported, true);

    // Dynamic registration of a public client with a loopback redirect.
    const register = async (name, scope) => {
      const registered = await call('/api/auth/oauth2/register', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: name, redirect_uris: [redirect], token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
          ...(scope === undefined ? {} : { scope }) }) });
      const client = await registered.json();
      assert.equal(registered.status, 201, JSON.stringify(client));
      assert.equal(client.client_secret, undefined);
      return client;
    };
    const client = await register('Example agent');
    const mcpUri = `${origin}/api/mcp`;
    const authorize = async (forClient = client, scope = 'tasks:read tasks:write evidence:read offline_access') => {
      const verifier = base64url(randomBytes(32));
      const params = new URLSearchParams({ response_type: 'code', client_id: forClient.client_id, redirect_uri: redirect,
        ...(scope === null ? {} : { scope }), state: base64url(randomBytes(12)), resource: mcpUri,
        code_challenge: base64url(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256' });
      // A customer server marks every request it hands on as a script's own.
      const response = await call(`/api/auth/oauth2/authorize?${params}`, { headers: { cookie,
        accept: 'text/html,application/json', 'sec-fetch-mode': 'cors' } });
      assert.equal(response.status, 302, await response.clone().text());
      return { verifier, location: new URL(response.headers.get('location'), origin), state: params.get('state') };
    };
    const page = (pathname, body, headers = {}) => call(pathname, { method: 'POST',
      headers: { ...browser, 'content-type': 'application/json', cookie, ...headers }, body: JSON.stringify(body) });

    // The person signed out is sent to the same page to sign in first.
    const anonymous = await call(`/api/auth/oauth2/authorize?${new URLSearchParams({ response_type: 'code', client_id: client.client_id,
      redirect_uri: redirect, scope: 'tasks:read', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256' })}`);
    assert.equal(new URL(anonymous.headers.get('location'), origin).pathname, '/agent-access');

    // Signed in, the person is asked once: no workspace to choose.
    // An agent can open this page with nobody there, so opening it renews no sign-in.
    const ends = async () => (await enginePool.query('SELECT expires_at FROM noticeos_identity.auth_session WHERE id=$1', [sessionId])).rows[0].expires_at;
    await enginePool.query("UPDATE noticeos_identity.auth_session SET expires_at=now()+interval '2 days' WHERE id=$1", [sessionId]);
    const lasts = await ends();
    const first = await authorize();
    assert.equal(first.location.pathname, '/agent-access', 'a new agent is asked about, never skipped');
    const query = first.location.search.slice(1);
    const described = await (await page(AGENT_ACCESS_PATHS.request, { oauth_query: query })).json();
    assert.deepEqual(described, { client: { name: 'Example agent', uri: null }, scopes: ['tasks:read', 'tasks:write', 'evidence:read'], signedIn: true });
    assert.equal((await page(AGENT_ACCESS_PATHS.request, { oauth_query: query.replace(/sig=[^&]+/u, 'sig=forged') })).status, 403);
    // Approval needs the tab's own session.
    const approve = (signed, accept, headers = { [WORKSPACE_SESSION_HEADER]: sessionId }) =>
      page(AGENT_ACCESS_PATHS.approve, { oauth_query: signed, accept }, headers);
    assert.equal((await approve(query, true, { [WORKSPACE_SESSION_HEADER]: randomUUID() })).status, 403);
    assert.equal((await page(AGENT_ACCESS_PATHS.approve, { oauth_query: query, accept: true, workspaceId: operated },
      { [WORKSPACE_SESSION_HEADER]: sessionId })).status, 403, 'an approval names no workspace');
    const next = new URL((await (await approve(query, true)).json()).url);
    assert.equal(next.origin + next.pathname, redirect);
    assert.equal(next.searchParams.get('state'), first.state);
    assert.equal(next.searchParams.get('iss'), `${origin}/api/auth`);

    // The code becomes a token for the one MCP endpoint, naming no workspace.
    const exchange = async (code, verifier, forClient = client) => call('/api/auth/oauth2/token', { method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: forClient.client_id,
        code_verifier: verifier, resource: mcpUri }) });
    const tokens = await (await exchange(next.searchParams.get('code'), first.verifier)).json();
    assert.equal(tokens.token_type.toLowerCase(), 'bearer', JSON.stringify(tokens));
    assert.ok(tokens.refresh_token);
    assert.deepEqual(await ends(), lasts, 'connecting an agent and its token leave the sign-in as it was');
    const access = claims(tokens.access_token);
    assert.equal(access.iss, `${origin}/api/auth`);
    assert.deepEqual([access.aud].flat(), [mcpUri]);
    assert.equal(access.sub, person.id);
    assert.equal(Object.keys(access).some(name => /workspace/u.test(name)), false);
    assert.deepEqual(access.scope.split(' ').sort(), ['evidence:read', 'offline_access', 'tasks:read', 'tasks:write']);
    assert.ok(access.exp - access.iat <= 3600);

    // A refresh keeps the scopes and the endpoint; a replayed code is refused
    // and revokes what it issued.
    const refresh = (refreshToken, forClient = client) => call('/api/auth/oauth2/token', { method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: forClient.client_id, resource: mcpUri }) });
    const refreshed = await (await refresh(tokens.refresh_token)).json();
    assert.ok(refreshed.access_token, JSON.stringify(refreshed));
    assert.deepEqual([claims(refreshed.access_token).aud].flat(), [mcpUri]);
    assert.equal((await exchange(next.searchParams.get('code'), first.verifier)).status, 400, 'a code is used once');
    assert.equal((await refresh(refreshed.refresh_token)).status, 400, 'a replayed code revokes its refresh tokens');

    // An agent already allowed connects again without asking.
    const again = await authorize();
    assert.equal(again.location.origin + again.location.pathname, redirect, 'a consented agent is not asked twice');
    const live = await (await exchange(again.location.searchParams.get('code'), again.verifier)).json();
    const operator = live.access_token;

    // Denying sends the agent access_denied and records nothing.
    const other = await register('Other agent');
    const otherQuery = (await authorize(other)).location.search.slice(1);
    const consents = (await admin.query('SELECT count(*)::int n FROM noticeos_identity.auth_oauth_consent')).rows[0].n;
    const denied = new URL((await (await approve(otherQuery, false)).json()).url);
    assert.equal(denied.searchParams.get('error'), 'access_denied');
    assert.equal((await admin.query('SELECT count(*)::int n FROM noticeos_identity.auth_oauth_consent')).rows[0].n, consents);

    // Only the fixed routes answer; the library's other endpoints stay private.
    assert.equal(await call('/api/auth/oauth2/consent', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' }), null);
    assert.equal((await call('/api/auth/oauth2/token')).status, 405);

    // The resource side: a token is checked against this deployment's key and
    // the MCP endpoint, a live consent and an enabled client; each workspace a
    // call names against the person's membership there.
    identity = await openIdentity(options);
    const bearer = token => new Request(origin + MCP_PATH, { method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
    const verified = await identity.agentToken(bearer(operator));
    assert.deepEqual({ ...verified, scopes: [...verified.scopes].sort() }, { principalId: person.id, clientId: client.client_id,
      expiresAt: verified.expiresAt, scopes: ['evidence:read', 'tasks:read', 'tasks:write'] });
    assert.deepEqual([(await identity.agentAuthority(bearer(operator), operated)).role, (await identity.agentAuthority(bearer(operator), viewed)).role],
      ['operator', 'viewer']);
    assert.equal(await identity.agentAuthority(bearer(operator), randomUUID()), null, 'a workspace the person is not in');
    assert.deepEqual((await identity.agentWorkspaces(bearer(operator))).map(row => [row.workspaceId, row.role]).sort(),
      [[operated, 'operator'], [viewed, 'viewer']].sort());
    assert.equal(await identity.agentToken(bearer(`${operator.slice(0, -4)}AAAA`)), null, 'a forged signature is refused');
    assert.equal(await identity.agentToken(new Request(origin + MCP_PATH)), null);
    const lapse = async (check, statements, restore) => {
      for (const [sql, values] of statements) await admin.query(sql, values);
      assert.equal(await check(), null, statements[0][0]);
      for (const [sql, values] of restore) await admin.query(sql, values);
      assert.ok(await check(), restore[0][0]);
    };
    await lapse(() => identity.agentToken(bearer(operator)), [['UPDATE noticeos_identity.auth_oauth_client SET disabled=true WHERE client_id=$1', [client.client_id]]],
      [['UPDATE noticeos_identity.auth_oauth_client SET disabled=NULL WHERE client_id=$1', [client.client_id]]]);
    await lapse(() => identity.agentToken(bearer(operator)),
      [['CREATE TEMP TABLE kept_consent AS SELECT * FROM noticeos_identity.auth_oauth_consent WHERE client_id=$1', [client.client_id]],
        ['DELETE FROM noticeos_identity.auth_oauth_consent WHERE client_id=$1', [client.client_id]]],
      [['INSERT INTO noticeos_identity.auth_oauth_consent SELECT * FROM kept_consent', []], ['DROP TABLE kept_consent', []]]);
    await lapse(() => identity.agentAuthority(bearer(operator), operated),
      [['DELETE FROM noticeos_identity.auth_member WHERE organization_id=$1 AND user_id=$2', [operated, person.id]]],
      [["INSERT INTO noticeos_identity.auth_member(id,organization_id,user_id,role,created_at) VALUES(gen_random_uuid(),$1,$2,'operator',now())", [operated, person.id]]]);

    // Admission: each call names its workspace, the person's role there bounds
    // the token's scopes, and no scope reaches a decision.
    const admission = createWorkspaceAdmission({ kind: 'hosted', profile: Symbol(), trustedOrigin: origin,
      membership: async () => assert.fail('an agent request never reads a browser session'),
      agent: (request, workspace) => identity.agentAuthority(request, workspace) });
    const admitted = (action, requestedWorkspaceId, token = operator) => admission.withAdmission(action,
      { correlationId: 'agent-test', ...(requestedWorkspaceId ? { requestedWorkspaceId } : {}) }, bearer(token), async context => context);
    const context = await admitted('tasks.write', operated);
    assert.deepEqual([context.principalKind, context.principalId, context.workspaceId, context.agentClientId, context.sessionId],
      ['agent', person.id, operated, client.client_id, undefined]);
    assert.deepEqual([...context.allowedActions].sort(), ['evidence.read', 'mcp.connect', 'tasks.read', 'tasks.write']);
    await assert.rejects(admitted('analysis.complete', operated), 'earlier task and evidence consent grants no analysis ability');
    // An agent its person already allowed asks for more: the page names it and waits for them again.
    const wider = await authorize(client, 'evidence:read analysis:review');
    assert.equal(wider.location.pathname, '/agent-access');
    assert.deepEqual((await (await page(AGENT_ACCESS_PATHS.request, { oauth_query: wider.location.search.slice(1) })).json()).scopes,
      ['evidence:read', 'analysis:review']);
    await assert.rejects(admitted('analysis.complete', operated), 'asking grants nothing');
    const reviewClient = await register('Saved analysis reviewer', 'tasks:read analysis:review');
    // Dynamic registration stores the provider's allowed union. A restricted
    // stored client still authorizes only the compatible part of its own list.
    await admin.query('UPDATE noticeos_identity.auth_oauth_client SET scopes=$1::jsonb WHERE client_id=$2',
      [JSON.stringify(['tasks:read', 'analysis:review']), reviewClient.client_id]);
    const implicit = await authorize(reviewClient, null);
    const implicitScope = await (await page(AGENT_ACCESS_PATHS.request, { oauth_query: implicit.location.search.slice(1) })).json();
    assert.deepEqual(implicitScope.scopes, ['tasks:read']);
    const review = await authorize(reviewClient, 'analysis:review');
    assert.equal(review.location.pathname, '/agent-access');
    const reviewQuery = review.location.search.slice(1);
    const requestedScope = await (await page(AGENT_ACCESS_PATHS.request, { oauth_query: reviewQuery })).json();
    assert.deepEqual(requestedScope.scopes, ['analysis:review']);
    const reviewReady = new URL((await (await approve(reviewQuery, true)).json()).url);
    const reviewer = await (await exchange(reviewReady.searchParams.get('code'), review.verifier, reviewClient)).json();
    assert.ok(reviewer.access_token);
    assert.deepEqual((await admitted('analysis.complete', operated, reviewer.access_token)).allowedActions.slice().sort(),
      ['analysis.complete', 'analysis.read', 'mcp.connect']);
    assert.equal((await admitted('analysis.read', viewed, reviewer.access_token)).workspaceId, viewed);
    await assert.rejects(admitted('analysis.complete', viewed, reviewer.access_token));
    await assert.rejects(admitted('analysis.assign', operated, reviewer.access_token));
    await assert.rejects(admitted('evidence.read', operated, reviewer.access_token));
    await assert.rejects(admitted('tasks.decide', operated));
    await assert.rejects(admitted('tasks.read'), 'an agent call always names its workspace');
    await assert.rejects(admitted('tasks.read', randomUUID()));
    assert.equal((await admitted('tasks.read', viewed)).workspaceId, viewed);
    await assert.rejects(admitted('tasks.write', viewed), 'a viewer workspace only reads');
    await enginePool.query("UPDATE noticeos_identity.auth_member SET role='viewer' WHERE organization_id=$1", [operated]);
    await assert.rejects(admitted('tasks.write', operated), 'a role change narrows a live token at once');
    await enginePool.query("UPDATE noticeos_identity.auth_member SET role='operator' WHERE organization_id=$1", [operated]);
    await admin.query("UPDATE noticeos.workspaces SET status='suspended' WHERE workspace_id=$1", [operated]);
    await assert.rejects(admitted('tasks.read', operated), 'a suspended workspace admits no agent');
    await admin.query("UPDATE noticeos.workspaces SET status='active' WHERE workspace_id=$1", [operated]);

    // The one MCP endpoint over these facts: a 401 naming where to sign in,
    // the person's workspaces, and each call in the workspace it names.
    const forwarded = [];
    const mcp = createHostedMcp({ profile: 'hosted', trustedOrigin: origin,
      agents: { verify: request => identity.agentToken(request), workspaces: request => identity.agentWorkspaces(request) },
      readModels: async request => { forwarded.push(request); return Response.json({ jsonrpc: '2.0', id: 1, result: {
        content: [{ type: 'text', text: '{}' }], structuredContent: { properties: [] } } }); } });
    const rpc = (headers, name, args = {}) => mcp(new Request(origin + MCP_PATH, { method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }));
    const missing = await rpc({}, 'list_workspaces');
    assert.equal(missing.status, 401);
    assert.equal(missing.headers.get('www-authenticate'),
      `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/api/mcp", scope="tasks:read tasks:write evidence:read"`);
    const authorized = { authorization: `Bearer ${operator}` };
    const listed = (await (await rpc(authorized, 'list_workspaces')).json()).result.structuredContent.workspaces;
    assert.deepEqual(listed.map(row => [row.workspaceId, row.access]).sort(), [[operated, ['tasks:read', 'tasks:write', 'evidence:read']],
      [viewed, ['tasks:read', 'evidence:read']]].sort());
    // A hosted workspace has no task service: a task tool is refused, and nothing is forwarded.
    const claimed = await (await rpc(authorized, 'claim_task', { workspace: operated, task: 'tt-1' })).json();
    assert.match(claimed.result.content[0].text, /^refused: This installation has no task service connected/u);
    assert.equal(forwarded.length, 0);
    await rpc(authorized, 'list_properties', { workspace: viewed });
    assert.deepEqual([forwarded[0].headers.get('authorization'), forwarded[0].headers.get('x-noticeos-workspace-id')], [`Bearer ${operator}`, viewed]);

    // The list holds the first 100 workspaces. One that a call names is looked up by itself.
    const many = Array.from({ length: 100 }, (_, index) => `a-${index}`);
    await admin.query("INSERT INTO noticeos.workspaces(workspace_id,slug,display_name,status) SELECT gen_random_uuid(),name,name,'active' FROM unnest($1::text[]) name", [many]);
    await admin.query('INSERT INTO noticeos_identity.auth_organization(id,name,slug,created_at) SELECT workspace_id,slug,slug,now() FROM noticeos.workspaces WHERE slug=ANY($1)', [many]);
    await admin.query(`INSERT INTO noticeos_identity.auth_member(id,organization_id,user_id,role,created_at)
      SELECT gen_random_uuid(),id,$2,'viewer',now() FROM noticeos_identity.auth_organization WHERE slug=ANY($1)`, [many, person.id]);
    const listedFirst = await identity.agentWorkspaces(bearer(operator));
    assert.deepEqual([listedFirst.length, listedFirst.some(row => row.workspaceId === viewed)], [100, false]);
    assert.deepEqual((await identity.agentWorkspaces(bearer(operator), viewed)).map(row => [row.workspaceId, row.role]), [[viewed, 'viewer']]);
    const neighbour = await signUp('neighbour@example.test'), theirs = randomUUID();
    await admin.query("INSERT INTO noticeos.workspaces(workspace_id,slug,display_name,status) VALUES($1,'theirs','theirs','active')", [theirs]);
    await admin.query("INSERT INTO noticeos_identity.auth_organization(id,name,slug,created_at) VALUES($1,'theirs','theirs',now())", [theirs]);
    await admin.query("INSERT INTO noticeos_identity.auth_member(id,organization_id,user_id,role,created_at) VALUES(gen_random_uuid(),$1,$2,'owner',now())", [theirs, neighbour.person.id]);
    for (const other of [theirs, randomUUID(), 'viewed']) assert.deepEqual(await identity.agentWorkspaces(bearer(operator), other), [], 'a workspace the person is not in');
    assert.equal(await identity.agentWorkspaces(new Request(origin + MCP_PATH), viewed), null, 'no token, no answer');
    await admin.query('DELETE FROM noticeos_identity.auth_member WHERE organization_id IN (SELECT id FROM noticeos_identity.auth_organization WHERE slug=ANY($1))', [many]);

    // Settings lists a person's own agents, to the tab that holds their session.
    const own = { [WORKSPACE_SESSION_HEADER]: sessionId };
    const listAgents = async (headers = own) => (await (await page(AGENT_ACCESS_PATHS.connected, {}, headers)).json()).agents;
    const disconnect = (clientId, headers = own) => page(AGENT_ACCESS_PATHS.disconnect, { clientId }, headers);
    const agents = await listAgents();
    assert.deepEqual(agents.map(({ name, scopes }) => [name, scopes]).sort(), [['Example agent', ['tasks:read', 'tasks:write', 'evidence:read']],
      ['Saved analysis reviewer', ['analysis:review']]]);
    const example = agents.find(agent => agent.clientId === client.client_id);
    assert.equal(Date.parse(example.lastSeenAt), claims(operator).iat * 1000, 'seen when it last signed in or renewed');
    assert.equal(agents.find(agent => agent.clientId === reviewClient.client_id).lastSeenAt, null, 'an agent with no renewable access has no such record');
    for (const headers of [{}, { [WORKSPACE_SESSION_HEADER]: randomUUID() }, { ...own, cookie: '' }]) {
      assert.equal((await page(AGENT_ACCESS_PATHS.connected, {}, headers)).status, 403);
      assert.equal((await disconnect(client.client_id, headers)).status, 403);
    }
    await assert.rejects(disconnect(client.client_id, { ...own, origin: 'https://elsewhere.example.test' }), 'another site’s page disconnects nothing');
    const stranger = await signUp('stranger@example.test');
    const asStranger = { [WORKSPACE_SESSION_HEADER]: stranger.sessionId, cookie: stranger.cookie };
    assert.deepEqual(await listAgents(asStranger), []);
    assert.equal((await disconnect(client.client_id, asStranger)).status, 200);
    assert.ok(await identity.agentToken(bearer(operator)), 'nobody disconnects another person’s agent');

    // A panel query is admitted, then waits its turn. What happens to the
    // agent meanwhile decides whether it is answered.
    const panels = createPanelOperations({ admission, root: () => path.join(root, 'panels') });
    const one = { folder: root, tables: [], sql: 'SELECT 1 AS n', maxRows: 1 };
    const whileQueued = async (token, workspace, change) => {
      const held = Promise.withResolvers(), queued = Promise.withResolvers();
      const running = Array.from({ length: PANEL_QUERY_LIMITS.concurrent }, () => queryPanel(one, () => held.promise));
      const waiting = panels.read(bearer(token), workspace, (_store, _asOf, admitted) => {
        const answer = queryPanel(one, admitted); queued.resolve(); return answer;
      });
      const settled = Promise.allSettled([waiting, ...running]);
      try { await Promise.race([queued.promise, waiting]); await change(); } finally { held.resolve(); }
      return (await settled)[0].status === 'fulfilled';
    };
    const setRole = role => enginePool.query('UPDATE noticeos_identity.auth_member SET role=$1 WHERE organization_id=$2 AND user_id=$3', [role, operated, person.id]);
    assert.equal(await whileQueued(operator, operated, async () => {}), true);
    assert.equal(await whileQueued(operator, operated, () => setRole('viewer')), true, 'a viewer still reads');
    await assert.rejects(admitted('analysis.complete', operated, reviewer.access_token), 'and no longer submits');
    await setRole('operator');
    assert.equal(await whileQueued(operator, operated, () => enginePool.query('DELETE FROM noticeos_identity.auth_member WHERE organization_id=$1 AND user_id=$2',
      [operated, person.id])), false, 'a removed person’s queued query is refused');
    assert.equal(await whileQueued(operator, viewed, async () => {}), true, 'in that workspace only');
    await enginePool.query("INSERT INTO noticeos_identity.auth_member(id,organization_id,user_id,role,created_at) VALUES($1,$2,$3,'operator',now())", [randomUUID(), operated, person.id]);

    // Disconnecting ends everything the agent holds, in every workspace.
    const unused = await authorize();
    assert.equal(await whileQueued(operator, operated, async () => {
      assert.deepEqual(await (await disconnect(client.client_id)).json(), { ok: true });
    }), false, 'a disconnected agent’s queued query is refused');
    assert.equal(await identity.agentToken(bearer(operator)), null);
    for (const workspace of [operated, viewed]) await assert.rejects(admitted('tasks.read', workspace));
    assert.equal((await rpc(authorized, 'list_workspaces')).status, 401);
    assert.equal((await refresh(live.refresh_token)).status, 400);
    assert.equal((await exchange(unused.location.searchParams.get('code'), unused.verifier)).status, 400, 'a code it had not used yet');
    assert.deepEqual((await listAgents()).map(agent => agent.clientId), [reviewClient.client_id]);
    assert.equal((await admitted('analysis.complete', operated, reviewer.access_token)).workspaceId, operated, 'the person’s other agent keeps working');

    // Allowing it again gives a new permission: nothing from before comes back.
    // A refresh token stored while the agent was being disconnected is one such,
    // and one stored at the moment the new permission is written is another.
    await admin.query(`CREATE FUNCTION public.renew_meanwhile() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN
        INSERT INTO noticeos_identity.auth_oauth_refresh_token(token,client_id,user_id,scopes,created_at,expires_at)
        VALUES('renewed-meanwhile',NEW.client_id,NEW.user_id,'["tasks:read"]',now(),now()+interval '30 days'); RETURN NEW; END $$;
      CREATE TRIGGER renew_meanwhile AFTER INSERT ON noticeos_identity.auth_oauth_consent FOR EACH ROW EXECUTE FUNCTION public.renew_meanwhile()`);
    await admin.query(`INSERT INTO noticeos_identity.auth_oauth_refresh_token(token,client_id,user_id,scopes,created_at,expires_at)
      VALUES('left-behind',$1,$2,'["tasks:read"]',now(),now()+interval '30 days')`, [client.client_id, person.id]);
    while (Math.floor(Date.now() / 1000) <= claims(operator).iat) await setTimeout(50);
    const anew = await authorize();
    assert.equal(anew.location.pathname, '/agent-access', 'a disconnected agent is asked about again');
    const allowed = new URL((await (await approve(anew.location.search.slice(1), true)).json()).url);
    assert.deepEqual((await admin.query('SELECT token FROM noticeos_identity.auth_oauth_refresh_token WHERE client_id=$1', [client.client_id])).rows, []);
    const renewed = await (await exchange(allowed.searchParams.get('code'), anew.verifier)).json();
    assert.ok(await identity.agentToken(bearer(renewed.access_token)));
    assert.equal(await identity.agentToken(bearer(operator)), null, 'the old token stays refused');
  } catch (error) { primaryError = error; throw error; } finally {
    const failures = [];
    for (const cleanup of [() => signIn?.close(), () => identity?.close(), () => enginePool?.end(), () => admin?.end(), () => owner?.close()]) {
      try { await cleanup(); } catch (error) { failures.push(error); }
    }
    if (existsSync(path.join(root, 'pg/data/postmaster.pid'))) failures.push(new Error('Owned Postgres PID marker remains'));
    if (failures.length) throw new AggregateError(primaryError ? [primaryError, ...failures] : failures, 'Agent sign-in fixture retirement refused');
    rmSync(root, { recursive: true, force: true });
  }
});
