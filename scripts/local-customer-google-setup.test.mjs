import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { composeCustomerPlan } from '../deploy/compose/customer-entry.mjs';
import { WORKSPACE_SELECTION_HEADER, WORKSPACE_SESSION_HEADER } from './browser-request-policy.mjs';
import { startPreparedCustomer } from './local-customer-attach.mjs';
import { localCustomerOutbound } from './local-customer-egress.mjs';
import { openCustomerTarget } from './local-customer-operating.mjs';
import { startLocalCustomer } from './local-customer.mjs';
import { customerBuild } from './test/customer-build.mjs';
import { credentialBinding, unsealCredential } from './sealed-credential.mjs';
import { startPlan } from './start.mjs';
import { openDevelopmentStart } from './start-development.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';
import { browser, signIn } from './test/customer-browser.mjs';
import { availableCustomerPort } from './test/customer-ports.mjs';
import { skipWithoutPostgres } from './test/postgres-skip.mjs';

const tokenUrl = 'https://oauth2.googleapis.com/token';
const userInfo = 'https://www.googleapis.com/oauth2/v3/userinfo';
const authCode = new URLSearchParams({ grant_type: 'authorization_code', code: 'synthetic' });
const hostClient = { clientId: 'host-fixture.apps.googleusercontent.com', clientSecret: 'host-fixture-client-secret' };

test('Google setup admits read-only setup requests, and refuses other destinations, grants, and redirects', async () => {
  const called = [];
  const transport = async (url, init) => {
    called.push([url, init.method, init.redirect]);
    return new Response(null, { status: 302, headers: { location: 'https://unexpected.example.test' } });
  };
  const authenticate = () => new Request(tokenUrl, { method: 'POST', body: authCode });
  const make = (url, method = 'GET') => new Request(url, { method, headers: { authorization: 'Bearer fixture' } });
  assert.equal((await localCustomerOutbound({ transport })(authenticate())).status, 403);
  const setup = localCustomerOutbound({ googleSetup: true, transport });
  for (const req of [
    make(tokenUrl), make('https://accounts.google.com/o/oauth2/v2/auth'),
    make('https://oauth2.googleapis.com.example.test/token', 'POST'),
    make('https://analyticsdata.googleapis.com/v1beta/properties/1:runReport', 'POST'),
    make('https://adsense.googleapis.com/v2/accounts/pub-1/reports:generate?pageSize=100'),
    make('https://adsense.googleapis.com/v2/accounts?pageSize=100&arbitrary=true'),
    new Request(tokenUrl, { method: 'POST', body: new URLSearchParams({ grant_type: 'client_credentials' }) }),
    new Request(userInfo),
  ]) assert.equal((await setup(req)).status, 403);
  assert.deepEqual(called, []);
  for (const req of [authenticate(), make(userInfo), make('https://www.googleapis.com/webmasters/v3/sites'),
    make('https://analyticsadmin.googleapis.com/v1beta/accountSummaries?pageSize=200'),
    make('https://adsense.googleapis.com/v2/accounts/pub-1/sites?pageSize=100&pageToken=next')]) {
    assert.equal((await setup(req)).status, 502);
  }
  assert.equal(called.length, 5);
  assert.ok(called.every(([, , redirect]) => redirect === 'manual'));
});

test('the local customer setup window connects and replaces both accounts on the same store, signs a workspace with no app in through the host client, restores the LAN Tower, and renews both sign-ins at a public HTTPS address', { timeout: 180000 }, async t => {
  const root = testFixtureRoot('n-customer-google-setup-');
  const port = await availableCustomerPort();
  const fixture = startPlan({ dir: path.join(root, 'fixture'), port });
  const loopbackOrigin = `http://127.0.0.1:${port}`;
  const lanOrigin = `http://fixture-tower.local:${port}`;
  const lan = { NOTICEOS_HOST_TOWER_ADDRESS: '0.0.0.0', NOTICEOS_HOST_TOWER_PORT: String(port), TOWER_ALLOWED_HOSTS: 'fixture-tower.local' };
  const daily = { ...composeCustomerPlan(lan, lanOrigin), root: fixture.root };
  const loopback = { ...composeCustomerPlan({ ...lan, NOTICEOS_HOST_TOWER_ADDRESS: '127.0.0.1',
    NOTICEOS_CUSTOMER_GOOGLE_SETUP: '1' }, lanOrigin), root: fixture.root };
  const artifactRoot = path.join(root, 'artifact');
  const build = customerBuild(root);
  const customer = path.join(root, 'attached');
  const receipt = path.join(root, 'target.json');
  let db, app;
  try {
    db = await skipWithoutPostgres(t, () => openDevelopmentStart(fixture, { profile: 'hosted' }));
    if (!db) return;
    app = await startLocalCustomer(fixture, db, { build });
    const people = app.workspaces;
    const [east, west] = people;
    const accept = person => signIn(app, person, new URLSearchParams(new URL(person.url).hash.slice(1)).get('invitation'));
    const initialOwner = await accept(east);
    await accept(west);
    const { identitySecret, credentialsKey } = JSON.parse(readFileSync(path.join(db.customer, 'settings.json'), 'utf8'));
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const account = Buffer.from(JSON.stringify({ client_email: 'collector@example.test',
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) })).toString('base64');
    const existing = JSON.stringify({ fixture: { service_account_b64: account, properties: {} } });
    const storeAccount = await browser(app.publicOrigin, '/api/integrations/google/credential', {
      method: 'PUT', headers: initialOwner, body: { fields: { GOOGLE_SIGNAL_ACCOUNTS: existing } },
    });
    assert.equal(storeAccount.status, 204);
    await app.close(); app = undefined;
    await build(root, artifactRoot);
    const exchanges = [];
    const transport = async (url, init) => {
      assert.equal(init.redirect, 'manual');
      if (url === userInfo) return Response.json({ email: 'collector@example.test' });
      assert.equal(url, tokenUrl);
      assert.equal(init.method, 'POST');
      const form = new URLSearchParams(Buffer.from(init.body).toString('utf8'));
      const redirect = new URL(form.get('redirect_uri'));
      const provider = redirect.pathname.split('/')[3];
      const code = form.get('code');
      assert.equal(redirect.origin, loopbackOrigin);
      assert.equal(form.get('grant_type'), 'authorization_code');
      // Only the workspace that stores no app exchanges the code `host`.
      if (code === 'host') assert.equal(form.get('client_secret'), hostClient.clientSecret);
      assert.equal(form.get('client_id'), code === 'host' ? hostClient.clientId : provider + '-fixture.apps.googleusercontent.com');
      exchanges.push([provider, code]);
      if (code === 'refused') return Response.json({ error: 'invalid_grant' }, { status: 400 });
      const scopes = provider === 'adsense' ? ['adsense.readonly'] : ['analytics.readonly', 'webmasters.readonly'];
      return Response.json({ refresh_token: 'synthetic-' + code, access_token: 'synthetic-access',
        scope: scopes.map(scope => `https://www.googleapis.com/auth/${scope}`).join(' ') });
    };
    const operating = { target: 'owned-fixture', address: db.address, identityAddress: db.identityDatabase,
      grantAddress: db.grantConnectionString, identitySecret, credentialsKey, hostGoogleClient: hostClient,
      workspaces: people.map(({ workspaceId, serviceId }) => ({ workspaceId, serviceId })),
      googleDaily: false, collectorProviders: [], sitePulls: [], siteChecks: [], revenueNotices: [], taskFollowups: [],
      ntasksOrigin: null, mailRecipients: people.map(({ email }) => email) };
    const open = async plan => {
      const host = await openCustomerTarget(plan, operating, customer, receipt);
      return startPreparedCustomer(plan, host, {
        deployment: { artifactRoot, bridgePeer: '127.0.0.1', listenPort: port }, googleSetupTransport: transport,
      });
    };
    const start = (provider, owner) => browser(app.publicOrigin, `/api/integrations/${provider}/oauth/start`, { method: 'POST', headers: owner });
    const callback = async (provider, state, code, owner) => {
      const response = await browser(app.publicOrigin, `/api/integrations/${provider}/oauth/callback?state=${state}&code=${code}`,
        { headers: { cookie: owner.cookie, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } });
      assert.equal(response.status, 302);
      assert.equal(response.headers['referrer-policy'], 'no-referrer');
      const target = new URL(response.headers.location);
      assert.equal(target.origin, app.publicOrigin);
      assert.equal(target.searchParams.get('connect'), provider);
      assert.equal(target.searchParams.has('code'), false);
      return target.searchParams.get('google');
    };
    const credential = (provider, workspace = east) => db.cluster.script(`SELECT encode(s.ciphertext,'hex') AS ciphertext, encode(s.iv,'hex') AS iv
      FROM noticeos.integration_connections c JOIN noticeos.connection_secrets s USING(workspace_id,connection_id)
      WHERE c.workspace_id=:'workspace'::uuid AND c.provider=:'provider' ORDER BY s.secret_version DESC LIMIT 1`,
    { vars: { workspace: workspace.workspaceId, provider } })[0];
    const fields = async (provider, workspace = east) => {
      const { iv, ciphertext } = credential(provider, workspace);
      const { plaintext, bound } = await unsealCredential(Buffer.from(credentialsKey, 'base64'), Buffer.from(iv, 'hex'), Buffer.from(ciphertext, 'hex'),
        credentialBinding(workspace.workspaceId, provider));
      assert.equal(bound, true);
      return JSON.parse(Buffer.from(plaintext).toString('utf8'));
    };
    const serviceAccount = (await fields('google')).GOOGLE_SIGNAL_ACCOUNTS;
    app = await open(daily);
    const lanOwner = await signIn(app, east);
    assert.equal((await browser(lanOrigin, '/api/session', { headers: lanOwner })).json().googleSetupRequired, true);
    assert.equal((await start('google', lanOwner)).json().error, 'redirect_unusable');
    assert.deepEqual(exchanges, []);
    const originalReceipt = JSON.parse(readFileSync(receipt, 'utf8'));
    assert.equal(originalReceipt.publicOrigin, lanOrigin);
    assert.equal((await browser(loopbackOrigin, '/api/session')).status, 400);
    await app.close(); app = undefined;

    app = await open(loopback);
    assert.equal((await browser(lanOrigin, '/api/session', { headers: lanOwner })).status, 400);
    assert.equal((await browser(loopbackOrigin, '/api/session')).json().session, null);
    db.cluster.run("DELETE FROM noticeos_identity.auth_rate_limit WHERE key LIKE '%|/email-otp/send-verification-otp' OR key LIKE '%|/sign-in/email-otp'");
    const setupOwner = await signIn(app, east);
    const other = await signIn(app, west);
    assert.notEqual(setupOwner[WORKSPACE_SESSION_HEADER], lanOwner[WORKSPACE_SESSION_HEADER]);
    const setupSession = (await browser(loopbackOrigin, '/api/session', { headers: setupOwner })).json();
    assert.equal(setupSession.googleSetupRequired, undefined);
    assert.equal(setupSession.selectedWorkspace.workspaceId, east.workspaceId);
    for (const [provider, prefix] of [['google', 'GOOGLE'], ['adsense', 'ADSENSE']]) {
      const save = await browser(loopbackOrigin, `/api/integrations/${provider}-oauth-app/credential`, { method: 'PUT', headers: setupOwner, body: { fields: {
        [prefix + '_OAUTH_CLIENT_ID']: provider + '-fixture.apps.googleusercontent.com',
        [prefix + '_OAUTH_CLIENT_SECRET']: 'fixture-client-secret',
      } } });
      assert.equal(save.status, 204);
      assert.equal((await start(provider, { ...other, [WORKSPACE_SELECTION_HEADER]: east.workspaceId })).status, 403);
      const issue = async () => {
        const result = await start(provider, setupOwner);
        assert.equal(result.status, 200);
        const { authorizeUrl } = result.json();
        const target = new URL(authorizeUrl);
        assert.equal(target.origin, 'https://accounts.google.com');
        assert.equal(target.searchParams.get('redirect_uri'), loopbackOrigin + `/api/integrations/${provider}/oauth/callback`);
        return target.searchParams.get('state');
      };
      const initial = await issue();
      assert.equal(await callback(provider, initial, 'wrong-tenant', other), 'state_invalid');
      assert.equal(await callback(provider, initial, 'first', setupOwner), 'connected');
      const before = credential(provider);
      assert.ok(before);
      assert.notEqual(await callback(provider, await issue(), 'refused', setupOwner), 'connected');
      assert.deepEqual(credential(provider), before);
      assert.equal(await callback(provider, await issue(), 'replacement', setupOwner), 'connected');
      assert.notDeepEqual(credential(provider), before);
    }
    assert.ok((await fields('google')).GOOGLE_SIGNAL_ACCOUNTS === serviceAccount);
    assert.ok((await fields('google')).GOOGLE_OAUTH_REFRESH_TOKEN === 'synthetic-replacement');
    assert.ok((await fields('adsense')).ADSENSE_REFRESH_TOKEN === 'synthetic-replacement');
    assert.deepEqual(db.cluster.script("SELECT 1 FROM noticeos.integration_connections WHERE workspace_id=:'workspace'::uuid AND provider IN ('google','adsense')",
      { vars: { workspace: west.workspaceId } }), []);
    assert.deepEqual(exchanges, [['google','first'], ['google','refused'], ['google','replacement'],
      ['adsense','first'], ['adsense','refused'], ['adsense','replacement']]);

    // West stores no app. Both sign-ins run through the host's client, and
    // the workspace stores its two grants and nothing of the client.
    const shown = [];
    for (const provider of ['google', 'adsense']) {
      const result = await start(provider, other);
      assert.equal(result.status, 200);
      const target = new URL(result.json().authorizeUrl);
      assert.equal(target.searchParams.get('client_id'), hostClient.clientId);
      assert.equal(await callback(provider, target.searchParams.get('state'), 'host', other), 'connected');
      shown.push(result.json());
    }
    assert.deepEqual(exchanges.slice(6), [['google', 'host'], ['adsense', 'host']]);
    assert.deepEqual(await fields('google', west), { GOOGLE_OAUTH_REFRESH_TOKEN: 'synthetic-host' });
    assert.deepEqual(await fields('adsense', west), { ADSENSE_REFRESH_TOKEN: 'synthetic-host' });
    assert.deepEqual(db.cluster.script("SELECT provider FROM noticeos.integration_connections WHERE workspace_id=:'workspace'::uuid ORDER BY provider",
      { vars: { workspace: west.workspaceId } }).map(row => row.provider), ['adsense', 'google']);
    const listed = await browser(loopbackOrigin, '/api/integrations/providers', { headers: other });
    assert.equal(listed.status, 200);
    const sources = Object.fromEntries(listed.json().providers.map(entry => [entry.provider.id, entry.credential.source]));
    assert.deepEqual([sources['google-oauth-app'], sources['adsense-oauth-app'], sources.google, sources.adsense], ['env', 'env', 'store', 'store']);
    shown.push(listed.json());
    assert.equal(JSON.stringify(shown).includes(hostClient.clientSecret), false);
    const saved = ['google', 'adsense'].map(provider => credential(provider));
    await app.close(); app = undefined;

    app = await open(daily);
    assert.deepEqual(JSON.parse(readFileSync(receipt, 'utf8')), originalReceipt);
    const restored = (await browser(lanOrigin, '/api/session', { headers: lanOwner })).json();
    assert.equal(restored.selectedWorkspace.workspaceId, east.workspaceId);
    assert.equal(restored.googleSetupRequired, true);
    assert.equal((await browser(loopbackOrigin, '/api/session', { headers: setupOwner })).status, 400);
    assert.deepEqual(['google', 'adsense'].map(provider => credential(provider)), saved);
    assert.equal(exchanges.length, 8);
    await app.close(); app = undefined;

    // The same store behind a public HTTPS address: a person replaces a
    // sign-in Google no longer accepts right there, and collection resumes.
    const secure = 'https://cloud.example.test';
    const hosted = { ...composeCustomerPlan({ NOTICEOS_HOST_TOWER_ADDRESS: '127.0.0.1', NOTICEOS_HOST_TOWER_PORT: String(port),
      TOWER_ALLOWED_HOSTS: 'cloud.example.test' }, secure), root: fixture.root };
    db.cluster.run(`DELETE FROM noticeos_identity.auth_rate_limit;
      INSERT INTO noticeos.assets(workspace_id,asset_id,domain,display_name,status,list_position)
        SELECT :'workspace'::uuid,'www.example.com','www.example.com','Example','live',coalesce(max(list_position),0)+1
        FROM noticeos.assets WHERE workspace_id=:'workspace'::uuid;
      UPDATE noticeos.config_documents SET body=json_build_object('assets',json_build_object('www.example.com',
          json_build_object('gsc',json_build_object('status','live','siteUrl','sc-domain:example.com'))))
        WHERE workspace_id=:'workspace'::uuid AND document_key='integrations'`, { vars: { workspace: west.workspaceId } });
    const reached = [];
    let granted;
    const google = async (url, init) => {
      const { origin, pathname } = new URL(url);
      reached.push(origin + pathname);
      assert.equal(init.redirect, 'manual');
      if (url === tokenUrl) {
        const form = new URLSearchParams(Buffer.from(init.body).toString('utf8'));
        assert.equal(form.get('client_secret'), hostClient.clientSecret);
        if (form.get('grant_type') === 'refresh_token') {
          return form.get('refresh_token') === 'synthetic-renewed' ? Response.json({ access_token: 'renewed-access', expires_in: 3600, scope: granted })
            : Response.json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, { status: 400 });
        }
        const redirect = new URL(form.get('redirect_uri'));
        assert.equal(redirect.origin, secure);
        const scopes = redirect.pathname.includes('/adsense/') ? ['adsense.readonly'] : ['analytics.readonly', 'webmasters.readonly'];
        granted = scopes.map(scope => `https://www.googleapis.com/auth/${scope}`).join(' ');
        return Response.json({ refresh_token: 'synthetic-renewed', access_token: 'renewed-access', scope: granted });
      }
      if (url === userInfo) return Response.json({ email: 'collector@example.test' });
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer renewed-access');
      if (origin === 'https://adsense.googleapis.com') return Response.json({ accounts: [{ name: 'accounts/pub-1', state: 'READY' }] });
      return Response.json(pathname.endsWith('/sites') ? { siteEntry: [{ siteUrl: 'sc-domain:example.com', permissionLevel: 'siteOwner' }] } : { rows: [] });
    };
    const host = await openCustomerTarget(hosted, { ...operating, googleDaily: true }, path.join(root, 'hosted'), path.join(root, 'hosted.json'));
    app = await startPreparedCustomer(hosted, host, { deployment: { artifactRoot, bridgePeer: '127.0.0.1', listenPort: port },
      googleSetupTransport: google, collectorTransport: google });
    const person = await signIn(app, west, undefined, port), stranger = await signIn(app, east, undefined, port);
    const http = (route, options) => browser(secure, route, { port, ...options });
    assert.equal((await http('/api/session', { headers: person })).json().googleSetupRequired, undefined);
    for (const provider of ['google', 'adsense']) {
      const send = (action, headers = person, body = {}) => http(`/api/integrations/${provider}/${action}`, { method: 'POST', headers, body });
      granted = undefined;
      assert.match(JSON.stringify((await send('test')).json()), /"outcome":"refused"/u);
      for (const headers of [{}, { ...stranger, [WORKSPACE_SELECTION_HEADER]: west.workspaceId }]) {
        assert.ok([401, 403].includes((await send('oauth/start', headers)).status));
      }
      const begun = await http(`/api/integrations/${provider}/oauth/start`, { method: 'POST', headers: person });
      assert.equal(begun.status, 200);
      const consent = new URL(begun.json().authorizeUrl);
      assert.equal(consent.searchParams.get('redirect_uri'), `${secure}/api/integrations/${provider}/oauth/callback`);
      const back = (headers) => http(`/api/integrations/${provider}/oauth/callback?state=${consent.searchParams.get('state')}&code=again`,
        { headers: { cookie: headers.cookie, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } });
      const result = async headers => new URL((await back(headers)).headers.location).searchParams.get('google');
      assert.equal(await result(stranger), 'state_invalid');
      assert.equal(granted, undefined, 'another person’s return exchanges nothing');
      assert.equal(await result(person), 'connected');
      assert.match(JSON.stringify((await send('test')).json()), /"outcome":"answered"/u);
      if (provider === 'google') {
        const collected = await send('collect', person, { assets: ['www.example.com'] });
        assert.equal(collected.status, 200, JSON.stringify(collected.json()));
        assert.ok(reached.some(url => url.endsWith('/searchAnalytics/query')), 'collection reads Google again');
      }
    }
    assert.deepEqual(await fields('google', west), { GOOGLE_OAUTH_REFRESH_TOKEN: 'synthetic-renewed' });
    assert.deepEqual(await fields('adsense', west), { ADSENSE_REFRESH_TOKEN: 'synthetic-renewed' });
    assert.ok(reached.every(url => new URL(url).hostname.endsWith('.googleapis.com')));
  } finally {
    try { await app?.close(); } finally { db?.close(); }
    rmSync(root, { recursive: true, force: true });
  }
});
