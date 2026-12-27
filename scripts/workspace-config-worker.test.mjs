import { WORKSPACE_SESSION_HEADER } from './browser-request-policy.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { gzipSync } from 'node:zlib';
import { watchQueryHistoryRange } from '../packages/contract/src/watch-series.mjs';
import path from 'node:path';
import test from 'node:test';
import { findPostgres, LOOPBACK_HBA } from './postgres-dev.mjs';
import { openOnLoopbackPort } from './postgres-test-cluster.mjs';
import { closingPool } from './test/postgres-pool-retirement.mjs';
import { skipWithoutPostgres } from './test/postgres-skip.mjs';
import { applyMigrations } from './postgres-migrate.mjs';
import { IDENTITY_NAMES } from '../packages/postgres/src/identity.mjs';
import { INTEGRATION_PROVIDER_IDS } from '../packages/contract/src/integrations.ts';
import { configDocumentKey } from './config-documents.mjs';
import { TOWER_CONFIG_FILES } from '../packages/contract/src/configuration.mjs';
import { CLOUDFLARE_D1_PATH, CLOUDFLARE_D1_BACKUP_PATH } from '../packages/contract/src/cloudflare-d1.mjs';
import { REPO_ROOT } from './test-config-isolation.mjs';
import { bundleWorkerFixture as bundle, Miniflare } from './worker-entry-test-fixture.mjs';

const identityRequire = createRequire(path.join(REPO_ROOT, 'packages/postgres/package.json'));
const { Pool } = identityRequire('pg');
const { betterAuth } = await import(identityRequire.resolve('better-auth/minimal'));
const { organization } = await import(identityRequire.resolve('better-auth/plugins'));
const { kyselyAdapter } = await import(identityRequire.resolve('@better-auth/kysely-adapter'));
const { Kysely, PostgresDialect } = await import(identityRequire.resolve('kysely'));
const fixtureDir = path.join(REPO_ROOT, 'workers/ingest/test/fixture-config');
const fixture = name => JSON.parse(readFileSync(path.join(fixtureDir, `${name}.json`), 'utf8'));

test('original config HTTP and private RPC select fresh authorized workspaces in workerd', { timeout: 120000 }, async t => {
  const tools = findPostgres();
  const root = mkdtempSync(path.join(os.tmpdir(), 'noticeos-config-entry-'));
  let owner, admin, enginePool, runtime;
  try {
    const ingest = await bundle(root, 'ingest', path.join(REPO_ROOT, 'workers/ingest/src/index.ts'));
    const tower = await bundle(root, 'tower', path.join(REPO_ROOT, 'apps/tower/worker/index.ts'));
    owner = await skipWithoutPostgres(t, () => openOnLoopbackPort(path.join(root, 'pg'), tools)); if (!owner) return;
    applyMigrations(owner);
    admin = closingPool(new Pool({ host: owner.socketDir, port: owner.loopbackPort, database: 'noticeos_dev', user: 'postgres', max: 1 }));
    const appUrl = owner.applicationLogin().url();
    const password = randomBytes(32).toString('base64url');
    await admin.query('ALTER ROLE noticeos_identity LOGIN');
    await admin.query(`ALTER ROLE noticeos_identity PASSWORD '${password}'`);
    appendFileSync(path.join(owner.root, LOOPBACK_HBA), 'host all noticeos_identity 127.0.0.1/32 scram-sha-256\n');
    execFileSync(tools.pgCtl, ['reload', '-D', path.join(owner.root, 'data')], { stdio: 'pipe' });
    const url = new URL(appUrl); url.username = 'noticeos_identity'; url.password = password;
    const manualBrowser = process.env.NOTICEOS_TEST_HOSTED_MANUAL_BROWSER === '1';
    const origin = manualBrowser ? 'http://127.0.0.1:6748' : 'https://fixture.example.test';
    const secret = randomBytes(48).toString('base64url');
    enginePool = closingPool(new Pool({ connectionString: url.href, max: 1 }));
    const engine = betterAuth({
      database: kyselyAdapter(new Kysely({ dialect: new PostgresDialect({ pool: enginePool }) }).withSchema('noticeos_identity'), { type: 'postgres', transaction: true }),
      baseURL: origin, trustedOrigins: [origin], secret, telemetry: { enabled: false }, logger: { disabled: true },
      advanced: { database: { generateId: 'uuid' } }, emailAndPassword: { enabled: true },
      user: IDENTITY_NAMES.user, account: IDENTITY_NAMES.account, verification: IDENTITY_NAMES.verification,
      session: { ...IDENTITY_NAMES.session, cookieCache: { enabled: false } },
      plugins: [organization({ allowUserToCreateOrganization: false, schema: IDENTITY_NAMES.organization })],
    });
    const personPassword = randomBytes(24).toString('base64url');
    const signup = await engine.handler(new Request(`${origin}/api/auth/sign-up/email`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Generated person', email: 'person@example.test', password: personPassword }) }));
    assert.equal(signup.status, 200);
    const person = (await signup.json()).user;
    const cookie = signup.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
    const otherSignup = await engine.handler(new Request(`${origin}/api/auth/sign-up/email`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Generated successor', email: 'successor@example.test', password: randomBytes(24).toString('base64url') }) }));
    assert.equal(otherSignup.status, 200);
    const otherPerson = (await otherSignup.json()).user;
    if (manualBrowser) await enginePool.query('UPDATE noticeos_identity.auth_user SET email_verified=true WHERE id=$1', [otherPerson.id]);
    const otherCookie = otherSignup.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
    const otherSession = (await engine.api.getSession({ headers: new Headers({ cookie: otherCookie }) })).session.id;
    const expectedSession = (await engine.api.getSession({ headers: new Headers({ cookie }) })).session.id;
    const keyBytes = randomBytes(32);
    const credentialsKey = keyBytes.toString('base64');
    const aes = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt']);
    const privateValue = randomBytes(24).toString('base64url');
    const legacyCanary = randomBytes(24).toString('base64url');
    const [a, b, demo] = [randomUUID(), randomUUID(), randomUUID()];
    const googleGrants = new Map(), googleAccess = new Map();
    const bingKeys = new Map(), discordHooks = new Map();
    const calendarFeeds = new Map();
    const mediavineLogins = new Map(), mediavineAccess = new Map();
    // What Google's report of today's minutes waits for before it answers.
    let dayReport = Promise.resolve();
    const bingConnection = randomUUID(), discordConnection = randomUUID();
    const googleConnection = randomUUID(), googleAppConnection = randomUUID();
    const googleScopes = ['https://www.googleapis.com/auth/analytics.readonly', 'https://www.googleapis.com/auth/webmasters.readonly'];
    const googleApp = { GOOGLE_OAUTH_CLIENT_ID: randomBytes(24).toString('base64url'), GOOGLE_OAUTH_CLIENT_SECRET: randomBytes(24).toString('base64url') };
    for (const [id, slug, version] of [[a, 'tenant-a', 1], [b, 'tenant-b', 2], [demo, 'demo', 3]]) {
      await admin.query("INSERT INTO noticeos.workspaces(workspace_id,slug,display_name,status) VALUES($1,$2,$2,'active')", [id, slug]);
      await admin.query("INSERT INTO noticeos.assets(workspace_id,asset_id,domain,display_name,status,list_position) VALUES($1,'example.test','example.test',$2,'live',1)", [id, `${slug} private asset`]);
      await enginePool.query('INSERT INTO noticeos_identity.auth_organization(id,name,slug,created_at) VALUES($1,$2,$2,now())', [id, `identity-${slug}`]);
      const connectionId = bingConnection, iv = randomBytes(12);
      const bingKey = id === a ? privateValue : randomBytes(24).toString('base64url');
      bingKeys.set(bingKey, slug);
      const ciphertext = Buffer.from(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes,
        new TextEncoder().encode(JSON.stringify({ BING_WEBMASTER_API_KEY: bingKey }))));
      await admin.query("INSERT INTO noticeos.integration_connections(workspace_id,connection_id,provider,scope,created_at,updated_at,account) VALUES($1,$2,'bing-webmaster','shared',now(),now(),$3)", [id, connectionId, `${slug} generated account`]);
      await admin.query("INSERT INTO noticeos.connection_secrets(workspace_id,connection_id,secret_version,ciphertext,iv,key_version,field_names,created_at) VALUES($1,$2,1,$3,$4,1,'[\"BING_WEBMASTER_API_KEY\"]',now())", [id, connectionId, ciphertext, iv]);
      const refresh = randomBytes(24).toString('base64url'), access = randomBytes(24).toString('base64url');
      googleGrants.set(refresh, { slug, access }); googleAccess.set(access, slug);
      const hook = `https://discord.com/api/webhooks/123456789/${randomBytes(24).toString('base64url')}`;
      discordHooks.set(hook, slug);
      for (const [provider, connection, fields] of [
        ['google', googleConnection, { GOOGLE_OAUTH_REFRESH_TOKEN: refresh }],
        ['google-oauth-app', googleAppConnection, googleApp],
        ['discord', discordConnection, { DISCORD_WEBHOOK_URL: hook }],
      ]) {
        const nonce = randomBytes(12), sealed = Buffer.from(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes,
          new TextEncoder().encode(JSON.stringify(fields))));
        await admin.query("INSERT INTO noticeos.integration_connections(workspace_id,connection_id,provider,scope,created_at,updated_at,account,scopes) VALUES($1,$2,$3,'shared',now(),now(),$4,$5)",
          [id, connection, provider, `${slug}@example.test`, JSON.stringify(googleScopes)]);
        await admin.query('INSERT INTO noticeos.connection_secrets(workspace_id,connection_id,secret_version,ciphertext,iv,key_version,field_names,created_at) VALUES($1,$2,1,$3,$4,1,$5,now())',
          [id, connection, sealed, nonce, JSON.stringify(Object.keys(fields))]);
      }
      await admin.query('INSERT INTO noticeos.connection_status_daily_counts(workspace_id,day,observed_at,sites_failing,sites_overdue,reports_missing,sites_working) VALUES($1,current_date,now(),$2,0,0,0)', [id, version]);
      for (const file of Object.values(TOWER_CONFIG_FILES)) {
        const name = path.basename(file, '.json');
        const body = name === 'beads' ? { local: true, spokes: [] } : fixture(name);
        if (name === 'constants') { body.os_time_zone = 'UTC'; body.operator_rate_usd_per_min = version * 101; body.finding_floor_usd_per_month = version * 101; body.monthly_caps.data_usd = version * 101; }
        if (name === 'integrations') body.assets['example.test'] = {
          'bing-webmaster': { status: 'live', siteUrl: `https://${slug}.example.test/` },
          ga4: { status: 'needs-setup', since: new Date().toISOString().slice(0, 10) },
          'ad-network': { status: 'needs-setup', since: new Date().toISOString().slice(0, 10) },
        };
        await admin.query('INSERT INTO noticeos.config_documents(workspace_id,document_key,body,version,updated_at,updated_by) VALUES($1,$2,$3,$4,now(),$5)', [id, configDocumentKey(file), JSON.stringify(body), version, slug]);
      }
    }
    for (const [id, role] of [[a, 'owner'], [b, 'operator']]) await enginePool.query('INSERT INTO noticeos_identity.auth_member(id,organization_id,user_id,role,created_at) VALUES($1,$2,$3,$4,now())', [randomUUID(), id, person.id, role]);
    for (const id of [a, b]) await enginePool.query("INSERT INTO noticeos_identity.auth_member(id,organization_id,user_id,role,created_at) VALUES($1,$2,$3,'owner',now())", [randomUUID(), id, otherPerson.id]);
    const common = { NOTICEOS_WORKSPACE_PROFILE: 'hosted', NOTICEOS_WORKSPACE_ORIGIN: origin, NOTICEOS_WORKSPACE_DATABASE_URL: appUrl, NOTICEOS_IDENTITY_DATABASE_URL: url.href, NOTICEOS_IDENTITY_SESSION_SECRET: secret,
      NOTICEOS_CUSTOMER_CALENDARS: JSON.stringify([[a, 'tenant-a'], [b, 'tenant-b']].map(([workspaceId, slug]) => ({ workspaceId, origins: [`https://${slug}.calendar.example.com`] }))) };
    let outside = 0;
    const outsideDetails = [];
    let revoke = false;
    let failReceiver = false;
    let revokeSummary = false;
    let revokeDiscovery = false, suspendDiscovery = false;
    let revokeReadiness = false, suspendReadiness = false;
    let revokeCredential = false, suspendCredential = false;
    let revokeCollection = false, suspendCollection = false, refuseBingCollection = false;
    let revokePanel = false, suspendPanel = false;
    let revokeResearch = false, suspendResearch = false;
    let revokeMutation = false, suspendMutation = false;
    let revokeWatch = false, suspendWatch = false;
    const candidateAnswers = new Map();
    let refuseGoogleRevocation = false;
    const providerCalls = [];
    const ntasks = { origin: 'https://ntasks.example.test', workspaceId: randomUUID(), projectId: randomUUID(), access: 'write', tasks: [], keys: [] };
    const localNtasks = async (request, url) => {
      const { workspaceId, projectId, access, tasks } = ntasks;
      if (url.pathname === '/api/access/me') return Response.json({ kind: 'service', projects: [{ workspaceId, projectId, access }] });
      if (url.pathname === '/api/tasks/projects') return Response.json({ projects: [{ projectId, prefix: 'exa', logicalKey: 'exa', displayName: 'Example' }] });
      if (request.method === 'POST' && url.pathname === '/api/tasks') {
        ntasks.keys.push(request.headers.get('idempotency-key'));
        tasks.push({ ...await request.json(), id: 'exa-' + (tasks.length + 1), project: 'exa', status: 'open' });
        return Response.json({ id: tasks.at(-1).id, project: 'exa' }, { status: 201 });
      }
      const task = tasks.find(({ id }) => url.pathname === '/api/tasks/' + id);
      return task ? Response.json({ task }) : new Response(null, { status: 404 });
    };
    const capturedGoogle = async request => {
      const url = new URL(request.url);
      if (url.origin === ntasks.origin) return localNtasks(request, url);
      if (url.origin === 'https://ssl.bing.com' && url.pathname === '/webmaster/api.svc/json/GetUserSites') {
        const slug = bingKeys.get(url.searchParams.get('apikey'));
        assert.ok(slug); assert.equal(request.method, 'GET');
        providerCalls.push({ slug, family: 'bing-list' });
        const answer = candidateAnswers.get(url.searchParams.get('apikey'));
        if (answer === 'refused') return Response.json({ ErrorCode: 3, Message: 'Generated refused candidate' }, { status: 401 });
        if (answer === 'unreachable') return new Response(null, { status: 503 });
        return Response.json({ d: [{ Url: `https://${slug}.example.test/`, IsVerified: true }] });
      }
      if (url.origin === 'https://ssl.bing.com' && url.pathname === '/webmaster/api.svc/json/GetRankAndTrafficStats') {
        const slug = bingKeys.get(url.searchParams.get('apikey'));
        assert.ok(slug); assert.equal(url.searchParams.get('siteUrl'), `https://${slug}.example.test/`);
        providerCalls.push({ slug, family: 'bing-collect' });
        if (refuseBingCollection) return Response.json({ ErrorCode: 3, Message: 'Generated refused collection' }, { status: 401 });
        const date = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
        return Response.json({ d: [{ Date: date, Clicks: slug === 'tenant-a' ? 12 : 24, Impressions: 340 }] });
      }
      if (url.href === 'https://api-publishers.mediavine.com/graphql') {
        const body = await request.json();
        if (body.query.includes('unidashSignIn')) {
          const selected = mediavineLogins.get(body.variables.data.email);
          assert.ok(selected); assert.equal(body.variables.data.password, selected.password);
          providerCalls.push({ slug: selected.slug, family: 'mediavine-login' });
          return Response.json({ data: { unidashSignIn: { accessToken: selected.access, refreshToken: selected.refresh, expiresIn: 3600, twoFactorRequired: false } } });
        }
        const selected = mediavineAccess.get(request.headers.get('authorization')?.replace(/^Bearer /u, ''));
        assert.ok(selected); assert.equal(body.variables.id ?? body.variables.siteId, 'shared-site');
        providerCalls.push({ slug: selected.slug, family: 'mediavine-collect' });
        const date = value => `${value.slice(6)}-${value.slice(0, 2)}-${value.slice(3, 5)}`;
        const start = date(body.variables.startDate), end = date(body.variables.endDate), days = [];
        for (let next = start; next <= end; next = new Date(Date.parse(next) + 86400000).toISOString().slice(0, 10)) days.push(next);
        const amount = selected.slug === 'tenant-a' ? 1.25 : 2.5;
        return Response.json({ data: { internalSite: { id: 'shared-site', title: 'Generated publisher', domain: 'example.test' },
          metricsSummary: { summary: { earnings: days.length * amount } },
          earningsReport: { earnings: days.map(day => ({ date: day.replaceAll('-', '/'), revenue: amount })) } } });
      }
      if (discordHooks.has(url.href)) {
        const slug = discordHooks.get(url.href);
        assert.equal(request.method, 'POST');
        const body = await request.json();
        assert.equal(body.content, 'Notice connection test');
        assert.deepEqual(Object.keys(body), ['content']);
        providerCalls.push({ slug, family: 'discord-labelled-message' });
        return new Response(null, { status: 204 });
      }
      if (url.href === 'https://oauth2.googleapis.com/revoke') {
        assert.equal(request.method, 'POST');
        const body = await request.formData(), selected = googleGrants.get(body.get('token'));
        assert.ok(selected, 'only the selected generated grant can be revoked');
        providerCalls.push({ slug: selected.slug, family: 'google-revoke' });
        return new Response(null, { status: refuseGoogleRevocation ? 503 : 200 });
      }
      if (url.href === 'https://oauth2.googleapis.com/token') {
        const body = await request.formData(), selected = googleGrants.get(body.get('refresh_token'));
        assert.ok(selected, 'only generated selected-workspace grants may reach token exchange');
        assert.equal(body.get('client_id') === googleApp.GOOGLE_OAUTH_CLIENT_ID, true);
        assert.equal(body.get('client_secret') === googleApp.GOOGLE_OAUTH_CLIENT_SECRET, true);
        providerCalls.push({ slug: selected.slug, family: 'token' });
        return Response.json({ access_token: selected.access, expires_in: 3600, token_type: 'Bearer' });
      }
      const slug = googleAccess.get(request.headers.get('authorization')?.replace(/^Bearer /u, ''));
      if (slug && url.href === 'https://analyticsadmin.googleapis.com/v1beta/accountSummaries?pageSize=200') {
        providerCalls.push({ slug, family: 'ga4' });
        return Response.json({ accountSummaries: [{ displayName: `${slug} account`, propertySummaries: [{ property: 'properties/12345', displayName: `${slug} property` }] }] });
      }
      if (slug && url.href === 'https://analyticsadmin.googleapis.com/v1beta/properties/12345/dataStreams') {
        providerCalls.push({ slug, family: 'ga4-stream' });
        return Response.json({ dataStreams: [{ webStreamData: { defaultUri: `https://${slug}.example.test/` } }] });
      }
      if (slug && url.href === 'https://www.googleapis.com/webmasters/v3/sites') {
        providerCalls.push({ slug, family: 'gsc' });
        return Response.json({ siteEntry: [{ siteUrl: `https://${slug}.example.test/`, permissionLevel: 'siteOwner' }] });
      }
      if (slug && url.origin === 'https://analyticsdata.googleapis.com' && /^\/v1beta\/properties\/\d+\/metadata$/u.test(url.pathname)) {
        providerCalls.push({ slug, family: 'ga4-metadata' });
        return Response.json({ dimensions: [], metrics: [] });
      }
      if (slug && url.origin === 'https://analyticsdata.googleapis.com' && url.pathname === '/v1beta/properties/12345:runRealtimeReport') {
        const body = await request.json(), count = slug === 'tenant-a' ? 7 : 14;
        providerCalls.push({ slug, family: 'ga4-realtime' });
        assert.equal(request.method, 'POST');
        if (body.dimensions?.[0]?.name === 'minutesAgo') return Response.json({
          dimensionHeaders: [{ name: 'minutesAgo' }], metricHeaders: [{ name: 'activeUsers' }],
          rows: [{ dimensionValues: [{ value: '00' }], metricValues: [{ value: String(count) }] }],
        });
        assert.deepEqual(body.minuteRanges.map(row => [row.name, row.startMinutesAgo, row.endMinutesAgo]),
          [['last_5_minutes', 4, 0], ['last_30_minutes', 29, 0]]);
        return Response.json({ dimensionHeaders: [{ name: 'dateRange' }], metricHeaders: [{ name: 'activeUsers' }],
          rows: ['last_5_minutes', 'last_30_minutes'].map(value => ({ dimensionValues: [{ value }], metricValues: [{ value: String(count) }] })) });
      }
      if (slug && url.origin === 'https://analyticsdata.googleapis.com' && url.pathname === '/v1beta/properties/12345:runReport') {
        assert.equal(request.method, 'POST');
        const body = await request.clone().json();
        if (body.dimensions?.[0]?.name === 'dateHourMinute') {
          providerCalls.push({ slug, family: 'ga4-day' });
          await dayReport;
          return Response.json({ metadata: { timeZone: 'UTC' }, dimensionHeaders: [{ name: 'dateHourMinute' }],
            metricHeaders: [{ name: 'activeUsers' }], rows: [], rowCount: 0 });
        }
        providerCalls.push({ slug, family: 'ga4-hourly' });
        return Response.json({ metadata: { timeZone: 'UTC' }, dimensionHeaders: [{ name: 'dateRange' }, { name: 'dateHour' }],
          metricHeaders: [{ name: 'activeUsers' }], rows: [] });
      }
      if (calendarFeeds.has(url.href)) {
        const selected = calendarFeeds.get(url.href);
        providerCalls.push({ slug: selected, family: 'calendar' });
        const instant = value => new Date(value).toISOString().replace(/[-:]/gu, '').replace(/\.\d{3}Z$/u, 'Z');
        return new Response(['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:shared-event',
          'DTSTART:' + instant(Date.now() + 3600000), 'DTEND:' + instant(Date.now() + 7200000),
          'SUMMARY:' + selected + ' meeting', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n'),
          { headers: { 'content-type': 'text/calendar' } });
      }
      outsideDetails.push({ host: url.hostname, method: request.method });
      outside++; throw new Error('No outside HTTP in config fixture');
    };
    const relay = `import { WorkerEntrypoint } from 'cloudflare:workers';
      export default class extends WorkerEntrypoint {
        async getConfigDocuments(files, proof) { const control = await this.env.CONTROL.fetch('https://fixture-control/'); if (!control.ok) throw new Error('Synthetic receiver failure'); return this.env.INGEST.getConfigDocuments(files, proof); }
        applyConfigOps(input, proof) { return this.env.INGEST.applyConfigOps(input, proof); }
        async listCredentialSummaries(proof) { await this.env.CONTROL.fetch('https://fixture-control/summary'); return this.env.INGEST.listCredentialSummaries(proof); }
        async integrationHealth(proof) { await this.env.CONTROL.fetch('https://fixture-control/summary'); return this.env.INGEST.integrationHealth(proof); }
        async discoverGoogleProperties(proof) { await this.env.CONTROL.fetch('https://fixture-control/discovery'); return this.env.INGEST.discoverGoogleProperties(proof); }
        async discoverSites(provider, proof) { await this.env.CONTROL.fetch('https://fixture-control/readiness'); return this.env.INGEST.discoverSites(provider, proof); }
        async probeCredential(provider, proof) { await this.env.CONTROL.fetch('https://fixture-control/readiness'); return this.env.INGEST.probeCredential(provider, proof); }
        async putCredential(input, proof) { await this.env.CONTROL.fetch('https://fixture-control/credential'); return this.env.INGEST.putCredential(input, proof); }
        async deleteCredential(provider, proof) { await this.env.CONTROL.fetch('https://fixture-control/credential'); return this.env.INGEST.deleteCredential(provider, proof); }
        async setCredentialExpiry(input, proof) { await this.env.CONTROL.fetch('https://fixture-control/credential'); return this.env.INGEST.setCredentialExpiry(input, proof); }
        async connectCredential(input, proof) { await this.env.CONTROL.fetch('https://fixture-control/credential'); return this.env.INGEST.connectCredential(input, proof); }
        async putSiteToken(input, proof) { await this.env.CONTROL.fetch('https://fixture-control/credential'); return this.env.INGEST.putSiteToken(input, proof); }
        async collectNow(input, proof) { await this.env.CONTROL.fetch('https://fixture-control/collection'); return this.env.INGEST.collectNow(input, proof); }
        async syncMediavine(input, proof) { await this.env.CONTROL.fetch('https://fixture-control/collection'); return this.env.INGEST.syncMediavine(input, proof); }
        async mediavineStatus(asset, proof) { await this.env.CONTROL.fetch('https://fixture-control/collection'); return this.env.INGEST.mediavineStatus(asset, proof); }
        async saveMediavineSettings(input, proof) { await this.env.CONTROL.fetch('https://fixture-control/collection'); return this.env.INGEST.saveMediavineSettings(input, proof); }
        async ga4Realtime(proof) { await this.env.CONTROL.fetch('https://fixture-control/panel'); return this.env.INGEST.ga4Realtime(proof); }
        async calendarUpcoming(proof) { await this.env.CONTROL.fetch('https://fixture-control/panel'); return this.env.INGEST.calendarUpcoming(proof); }
        async researchLookup(query, proof) { await this.env.CONTROL.fetch('https://fixture-control/research'); return this.env.INGEST.researchLookup(query, proof); }
        async backtestRule(input, proof) { await this.env.CONTROL.fetch('https://fixture-control/research'); return this.env.INGEST.backtestRule(input, proof); }
        async watchQueryHistory(input, proof) { await this.env.CONTROL.fetch('https://fixture-control/watch'); return this.env.INGEST.watchQueryHistory(input, proof); }
        async createAsset(input, proof) { await this.env.CONTROL.fetch('https://fixture-control/mutation'); return this.env.INGEST.createAsset(input, proof); }
        async readAssetState(asset, proof) { await this.env.CONTROL.fetch('https://fixture-control/mutation'); return this.env.INGEST.readAssetState(asset, proof); }
        async writeAssetColumn(input, proof) { await this.env.CONTROL.fetch('https://fixture-control/mutation'); return this.env.INGEST.writeAssetColumn(input, proof); }
        async moveAsset(input, proof) { await this.env.CONTROL.fetch('https://fixture-control/mutation'); return this.env.INGEST.moveAsset(input, proof); }
        async createAnnotation(input, proof) { await this.env.CONTROL.fetch('https://fixture-control/mutation'); return this.env.INGEST.createAnnotation(input, proof); }
        async createWatchWindow(input, proof) { await this.env.CONTROL.fetch('https://fixture-control/mutation'); return this.env.INGEST.createWatchWindow(input, proof); }
        bingAiExports(original) { return this.env.INGEST.bingAiExports(original); }
        async firstCheck(original) { await this.env.CONTROL.fetch('https://fixture-control/mutation'); return this.env.INGEST.firstCheck(original); }


      }`;
    const driver = `export default {async fetch(request, env) {
      const asked = await request.json();
      if (asked.target) return env[asked.target].fetch(new Request(asked.url, asked.init));
      const proof = asked.proof ? new Request(asked.proof.url, asked.proof.init) : undefined;
      try {
        const result = await env[asked.receiver ?? 'INGEST'][asked.method](...(asked.args ?? []), ...(asked.proof ? [proof] : []));
        if (result instanceof Response) return result;
        try { return Response.json({ok:true,result}); }
        finally { result?.[Symbol.dispose]?.(); }
      }
      catch { return Response.json({ok:false}, {status:403}); }
    }};`;
    const worker = (name, options, bindings, serviceBindings) => ({ name, ...options, bindings, serviceBindings,
      outboundService: name === 'ingest' ? capturedGoogle : async request => {
        const url = new URL(request.url);
        if (name === 'tower' && url.href === 'https://example.com/') {
          providerCalls.push({ slug: 'public', family: 'site-name' });
          assert.equal(request.method, 'GET'); assert.equal(request.headers.has('cookie'), false);
          assert.equal(request.headers.has('authorization'), false);
          return new Response('<title>Generated public website</title>', { headers: { 'content-type': 'text/html' } });
        }
        outside++; throw new Error('No outside HTTP in config fixture');
      } });
    const runtimeOptions = { resourcePersistencePath: path.join(root, 'resource-state'), workers: [
      worker('driver', { modules: true, script: driver, compatibilityDate: '2026-07-06' }, {}, { INGEST: 'ingest', TOWER: 'tower', DEMO: 'demo', DEMO_INGEST: 'demo-ingest' }),
      worker('tower', { ...tower, r2Buckets: { NOTICEOS_PORTFOLIO: 'portfolio-fixture' } }, common, { INGEST: 'relay' }),
      worker('ingest', { ...ingest, r2Buckets: { RAW_SIGNALS: 'retained-watch-fixture' } }, { ...common, NOTICEOS_NTASKS_ORIGIN: ntasks.origin, CREDENTIALS_KEY: credentialsKey, MEDIAVINE_USER: legacyCanary, MEDIAVINE_PASSWORD: legacyCanary }, {}),
      worker('relay', { modules: true, script: relay, compatibilityDate: '2026-07-06' }, {}, { INGEST: 'ingest', CONTROL: async request => {
        if (new URL(request.url).pathname === '/summary' && revokeSummary) { await enginePool.query('DELETE FROM noticeos_identity.auth_member WHERE organization_id=$1 AND user_id=$2', [a, person.id]); revokeSummary = false; }
        if (new URL(request.url).pathname === '/discovery' && revokeDiscovery) { await enginePool.query('DELETE FROM noticeos_identity.auth_member WHERE organization_id=$1 AND user_id=$2', [a, person.id]); revokeDiscovery = false; }
        if (new URL(request.url).pathname === '/discovery' && suspendDiscovery) { await admin.query("UPDATE noticeos.workspaces SET status='suspended' WHERE workspace_id=$1", [a]); suspendDiscovery = false; }
        if (new URL(request.url).pathname === '/readiness' && revokeReadiness) { await enginePool.query('DELETE FROM noticeos_identity.auth_member WHERE organization_id=$1 AND user_id=$2', [a, person.id]); revokeReadiness = false; }
        if (new URL(request.url).pathname === '/readiness' && suspendReadiness) { await admin.query("UPDATE noticeos.workspaces SET status='suspended' WHERE workspace_id=$1", [a]); suspendReadiness = false; }
        if (new URL(request.url).pathname === '/credential' && revokeCredential) { await enginePool.query('DELETE FROM noticeos_identity.auth_member WHERE organization_id=$1 AND user_id=$2', [a, person.id]); revokeCredential = false; }
        if (new URL(request.url).pathname === '/credential' && suspendCredential) { await admin.query("UPDATE noticeos.workspaces SET status='suspended' WHERE workspace_id=$1", [a]); suspendCredential = false; }
        if (new URL(request.url).pathname === '/collection' && revokeCollection) { await enginePool.query('DELETE FROM noticeos_identity.auth_member WHERE organization_id=$1 AND user_id=$2', [a, person.id]); revokeCollection = false; }
        if (new URL(request.url).pathname === '/collection' && suspendCollection) { await admin.query("UPDATE noticeos.workspaces SET status='suspended' WHERE workspace_id=$1", [a]); suspendCollection = false; }
        if (new URL(request.url).pathname === '/panel' && revokePanel) { await enginePool.query('DELETE FROM noticeos_identity.auth_member WHERE organization_id=$1 AND user_id=$2', [a, person.id]); revokePanel = false; }
        if (new URL(request.url).pathname === '/panel' && suspendPanel) { await admin.query("UPDATE noticeos.workspaces SET status='suspended' WHERE workspace_id=$1", [a]); suspendPanel = false; }
        if (new URL(request.url).pathname === '/research' && revokeResearch) { await enginePool.query('DELETE FROM noticeos_identity.auth_member WHERE organization_id=$1 AND user_id=$2', [a, person.id]); revokeResearch = false; }
        if (new URL(request.url).pathname === '/research' && suspendResearch) { await admin.query("UPDATE noticeos.workspaces SET status='suspended' WHERE workspace_id=$1", [a]); suspendResearch = false; }
        if (new URL(request.url).pathname === '/watch' && revokeWatch) { await enginePool.query('DELETE FROM noticeos_identity.auth_member WHERE organization_id=$1 AND user_id=$2', [a, person.id]); revokeWatch = false; }
        if (new URL(request.url).pathname === '/watch' && suspendWatch) { await admin.query("UPDATE noticeos.workspaces SET status='suspended' WHERE workspace_id=$1", [a]); suspendWatch = false; }
        if (new URL(request.url).pathname === '/mutation' && revokeMutation) { await enginePool.query('DELETE FROM noticeos_identity.auth_member WHERE organization_id=$1 AND user_id=$2', [a, person.id]); revokeMutation = false; }
        if (new URL(request.url).pathname === '/mutation' && suspendMutation) { await admin.query("UPDATE noticeos.workspaces SET status='suspended' WHERE workspace_id=$1", [a]); suspendMutation = false; }
        if (failReceiver) return new Response(null, { status: 503 });
        if (revoke) { await enginePool.query('DELETE FROM noticeos_identity.auth_member WHERE organization_id=$1 AND user_id=$2', [a, person.id]); revoke = false; }
        return new Response(null, { status: 204 });
      } }),
      worker('demo', tower, { ...common, NOTICEOS_WORKSPACE_PROFILE: 'demo', NOTICEOS_DEMO_WORKSPACE_ID: demo }, { INGEST: 'demo-ingest' }),
      worker('demo-ingest', { ...ingest, r2Buckets: { RAW_SIGNALS: 'retained-watch-fixture' } }, { ...common, CREDENTIALS_KEY: credentialsKey, MEDIAVINE_USER: legacyCanary, MEDIAVINE_PASSWORD: legacyCanary, NOTICEOS_WORKSPACE_PROFILE: 'demo', NOTICEOS_DEMO_WORKSPACE_ID: demo }, {}),
    ] };
    runtime = new Miniflare(runtimeOptions);
    const dispatch = async asked => {
      const response = await runtime.dispatchFetch('https://fixture-driver/', { method: 'POST', body: JSON.stringify(asked) });
      // Complete the actual HTTP body even when an assertion needs only its
      // status. The reconstructed response preserves the bytes for later reads.
      const body = response.body === null ? null : await response.arrayBuffer();
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    };
    const towerFetch = { fetch: (url, init) => dispatch({ target: 'TOWER', url, init }) };
    const demoFetch = { fetch: (url, init) => dispatch({ target: 'DEMO', url, init }) };
    const headers = workspace => ({ cookie, origin, 'x-noticeos-workspace-id': workspace, [WORKSPACE_SESSION_HEADER]: expectedSession });
    const get = async (workspace, client = towerFetch) => client.fetch(`${origin}/api/config`, { headers: headers(workspace) });
    const ops = [{ kind: 'file-json-set', file: 'config/constants.json', pointer: '/os_time_zone', expect: 'UTC', value: 'Europe/London' }];
    let collectionConfigAuditBoundary = 0;
    let collectionConstantsVersion = 1;
    const put = async (workspace, client = towerFetch, extra = {}) => client.fetch(`${origin}/api/config`, { method: 'PUT', headers: { ...headers(workspace), 'content-type': 'application/json' }, body: JSON.stringify({ ops, expectVersions: { 'config/constants.json': workspace === a ? collectionConstantsVersion : 2 }, ...extra }) });
    const rpc = async (method, args, proof) => dispatch({ method, args, proof });
    const proof = (workspace, init = {}) => ({ url: `${origin}/api/config`, init: { headers: headers(workspace), ...init } });
    const summaryPaths = ['/api/integrations/providers', '/api/integrations/health'];
    const summaryProof = (workspace, pathname, evidence = headers(workspace)) => ({ url: origin + pathname, init: { headers: evidence } });
    const credentialReadCount = async () => Number((await admin.query(
      'SELECT COALESCE(sum(calls),0) n FROM pg_stat_statements WHERE query LIKE $1 OR query LIKE $2',
      ['%FROM noticeos.integration_connections%', '%FROM noticeos.connection_secrets%'],
    )).rows[0].n);
    const discoveryPath = '/api/integrations/google/properties';
    const discoveryHeaders = workspace => {
      const evidence = { ...headers(workspace), 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' };
      delete evidence.origin;
      return evidence;
    };
    const discovery = (workspace, evidence = discoveryHeaders(workspace)) => towerFetch.fetch(origin + discoveryPath, { headers: evidence });
    await t.test('Google discovery resolves only the selected grant and persists its own technical health', async () => {
      for (const [workspace, slug] of [[a, 'tenant-a'], [b, 'tenant-b']]) {
        const before = providerCalls.length, response = await discovery(workspace);
        assert.equal(response.status, 200, await response.clone().text());
        const text = await response.text(), payload = JSON.parse(text);
        assert.equal(payload.ok, true); assert.equal(payload.account, `${slug}@example.test`);
        assert.equal(payload.properties.find(row => row.lane === 'ga4').ref, '12345');
        assert.equal(payload.properties.find(row => row.lane === 'ga4').label, `${slug} property`);
        assert.equal(payload.properties.find(row => row.lane === 'gsc').ref, `https://${slug}.example.test/`);
        assert.deepEqual(providerCalls.slice(before).map(call => call.slug), [slug, slug, slug, slug]);
        for (const secretValue of [...googleGrants.keys(), ...googleAccess.keys(), ...Object.values(googleApp)]) assert.equal(text.includes(secretValue), false);
        const rows = (await admin.query("SELECT workspace_id,connection_revision FROM noticeos.capability_targets WHERE provider='google' AND capability='google-discovery' AND workspace_id=$1", [workspace])).rows;
        assert.equal(rows.length, 2); assert.ok(rows.every(row => row.workspace_id === workspace));
      }
      const rows = (await admin.query("SELECT workspace_id,connection_revision FROM noticeos.capability_targets WHERE provider='google' AND capability='google-discovery' ORDER BY workspace_id")).rows;
      assert.equal(new Set(rows.map(row => row.connection_revision)).size, 2, 'same physical connection IDs remain workspace-owned revisions');
      assert.equal(rows.some(row => row.workspace_id === demo), false);
      const result = await rpc('discoverGoogleProperties', [], { url: origin + discoveryPath, init: { headers: discoveryHeaders(b) } });
      assert.equal(result.status, 200); assert.equal((await result.json()).result.account, 'tenant-b@example.test');
      assert.equal(outside, 0, JSON.stringify(outsideDetails));
    });
    await t.test('discovery browser evidence, role, fixed route and successor-session failures precede credentials and providers', async () => {
      const before = providerCalls.length;
      await admin.query('SELECT pg_stat_statements_reset()');
      const missingSession = discoveryHeaders(a); delete missingSession[WORKSPACE_SESSION_HEADER];
      const absentEvidence = headers(a); delete absentEvidence.origin;
      for (const evidence of [missingSession, absentEvidence,
        { ...discoveryHeaders(a), cookie: otherCookie },
        { ...discoveryHeaders(a), 'x-noticeos-workspace-id': randomUUID() },
        { ...discoveryHeaders(a), origin: 'https://foreign.example.test' },
        { ...discoveryHeaders(a), origin, 'sec-fetch-site': 'cross-site' },
        { ...discoveryHeaders(a), 'sec-fetch-mode': 'navigate' }]) {
        assert.equal((await discovery(a, evidence)).status, 403);
        assert.equal((await rpc('discoverGoogleProperties', [], { url: origin + discoveryPath, init: { headers: evidence } })).status, 403);
      }
      for (const [path, method] of [[discoveryPath + '?workspace=' + b, 'GET'], [discoveryPath, 'POST'], ['/api/integrations/google/collect', 'GET']]) {
        const selected = { url: origin + path, init: { method, headers: discoveryHeaders(a) } };
        assert.equal((await towerFetch.fetch(selected.url, selected.init)).status, 403);
        assert.equal((await rpc('discoverGoogleProperties', [], selected)).status, 403);
      }
      assert.equal((await rpc('discoverGoogleProperties', [], { url: origin + '/api/integrations/google/sites', init: { headers: discoveryHeaders(a) } })).status, 403);
      assert.equal((await rpc('discoverGoogleProperties', [])).status, 403);
      assert.equal((await rpc('discoverGoogleProperties', [{}], { url: origin + discoveryPath, init: { headers: discoveryHeaders(a) } })).status, 403);
      await enginePool.query("UPDATE noticeos_identity.auth_member SET role='viewer' WHERE organization_id=$1 AND user_id=$2", [b, person.id]);
      try { assert.equal((await discovery(b)).status, 403); }
      finally { await enginePool.query("UPDATE noticeos_identity.auth_member SET role='operator' WHERE organization_id=$1 AND user_id=$2", [b, person.id]); }
      assert.equal((await demoFetch.fetch(origin + discoveryPath, { headers: discoveryHeaders(demo) })).status, 403);
      assert.equal((await dispatch({ receiver: 'DEMO_INGEST', method: 'discoverGoogleProperties', proof: { url: origin + discoveryPath, init: { headers: discoveryHeaders(demo) } } })).status, 403);
      assert.equal(await credentialReadCount(), 0);
      assert.equal(providerCalls.length, before); assert.equal(outside, 0, JSON.stringify(outsideDetails));
    });
    await t.test('discovery receiver reloads membership and lifecycle after sender admission', async () => {
      const before = providerCalls.length;
      await admin.query('SELECT pg_stat_statements_reset()');
      revokeDiscovery = true;
      assert.equal((await discovery(a)).status, 403);
      await enginePool.query("INSERT INTO noticeos_identity.auth_member(id,organization_id,user_id,role,created_at) VALUES($1,$2,$3,'owner',now())", [randomUUID(), a, person.id]);
      suspendDiscovery = true;
      try { assert.equal((await discovery(a)).status, 403); }
      finally { await admin.query("UPDATE noticeos.workspaces SET status='active' WHERE workspace_id=$1", [a]); }
      assert.equal(await credentialReadCount(), 0); assert.equal(providerCalls.length, before); assert.equal(outside, 0, JSON.stringify(outsideDetails));
    });
    const readinessProof = (workspace, provider, operation, evidence = discoveryHeaders(workspace)) => ({
      url: `${origin}/api/integrations/${provider}/${operation === 'probeCredential' ? 'test' : 'sites'}`,
      init: { headers: { ...evidence, ...(operation === 'probeCredential' ? { 'content-type': 'application/json' } : {}) },
        ...(operation === 'probeCredential' ? { method: 'POST', body: '{}' } : {}) },
    });
    const readiness = (workspace, provider, operation, evidence, client = towerFetch) => {
      const selected = readinessProof(workspace, provider, operation, evidence);
      return client.fetch(selected.url, selected.init);
    };
    await t.test('readiness calls use selected grants and keep asset mappings and technical health workspace-owned', async () => {
      for (const [workspace, slug] of [[a, 'tenant-a'], [b, 'tenant-b']]) {
        for (const provider of ['bing-webmaster', 'google']) {
          const before = providerCalls.length;
          const response = await readiness(workspace, provider, 'discoverSites');
          assert.equal(response.status, 200, await response.clone().text());
          const text = await response.text(), payload = JSON.parse(text);
          assert.equal(payload.discovery.ok, true);
          assert.ok(payload.discovery.sites.some(site => site.host === `${slug}.example.test`));
          assert.equal(payload.assets.length, 1); assert.equal(payload.assets[0].label, `${slug} private asset`);
          if (provider === 'bing-webmaster') assert.equal(payload.assets[0].cells['bing-webmaster'].mapping.siteUrl, `https://${slug}.example.test/`);
          assert.ok(providerCalls.length > before); assert.ok(providerCalls.slice(before).every(call => call.slug === slug));
          for (const value of [...bingKeys.keys(), ...googleGrants.keys(), ...googleAccess.keys(), ...discordHooks.keys(), ...Object.values(googleApp)]) assert.equal(text.includes(value), false);
        }
        for (const provider of ['bing-webmaster', 'google', 'discord']) {
          const before = providerCalls.length;
          const response = await readiness(workspace, provider, 'probeCredential');
          assert.equal(response.status, 200, await response.clone().text());
          const payload = await response.json(); assert.equal(payload.ok, true);
          assert.ok(providerCalls.length > before); assert.ok(providerCalls.slice(before).every(call => call.slug === slug));
          if (provider === 'discord') assert.deepEqual(providerCalls.slice(before), [{ slug, family: 'discord-labelled-message' }]);
          const rows = (await admin.query('SELECT workspace_id,connection_revision FROM noticeos.capability_targets WHERE workspace_id=$1 AND provider=$2', [workspace, provider])).rows;
          assert.ok(rows.length > 0); assert.ok(rows.every(row => row.workspace_id === workspace));
        }
        for (const provider of INTEGRATION_PROVIDER_IDS.filter(id => !['google', 'google-oauth-app', 'bing-webmaster', 'discord'].includes(id))) {
          const before = providerCalls.length;
          for (const operation of ['discoverSites', 'probeCredential']) {
            const response = await readiness(workspace, provider, operation);
            assert.equal(response.status, 200, await response.clone().text());
            const payload = await response.json();
            assert.equal(operation === 'discoverSites' ? payload.discovery.ok : payload.ok, false);
            if (provider === 'dataforseo' && operation === 'discoverSites') {
              assert.equal(payload.spend.capUsd, workspace === a ? 101 : 202);
              assert.equal(payload.spend.spentUsd, 0);
            }
          }
          assert.equal(providerCalls.length, before, 'unconnected/unsupported providers cannot use environment fallback');
        }
      }
      for (const provider of ['bing-webmaster', 'discord']) {
        const rows = (await admin.query('SELECT workspace_id,connection_revision FROM noticeos.capability_targets WHERE provider=$1', [provider])).rows;
        assert.equal(new Set(rows.map(row => row.connection_revision)).size, 2);
        assert.equal(rows.some(row => row.workspace_id === demo), false);
      }
      for (const operation of ['discoverSites', 'probeCredential']) {
        const answer = await rpc(operation, ['bing-webmaster'], readinessProof(b, 'bing-webmaster', operation));
        assert.equal(answer.status, 200);
      }
      assert.equal(outside, 0, JSON.stringify(outsideDetails));
    });
    await t.test('hosted budget views require a valid saved cap for the selected workspace', async () => {
      const { rows: [{ body }] } = await admin.query(
        "SELECT body::text FROM noticeos.config_documents WHERE workspace_id=$1 AND document_key='constants'", [a]);
      const before = providerCalls.length;
      try {
        await admin.query(`UPDATE noticeos.config_documents
          SET body=jsonb_set(body::jsonb,'{monthly_caps,data_usd}',to_jsonb('legacy'::text))
          WHERE workspace_id=$1 AND document_key='constants'`, [a]);
        for (const [workspace, capUsd] of [[a, 0], [b, 202]]) {
          const matrix = await towerFetch.fetch(origin + '/api/integrations', { headers: headers(workspace) });
          assert.equal(matrix.status, 200);
          const providers = await towerFetch.fetch(origin + '/api/integrations/providers', { headers: headers(workspace) });
          assert.equal(providers.status, 200);
          const sites = await readiness(workspace, 'dataforseo', 'discoverSites');
          assert.equal(sites.status, 200);
          for (const spend of [(await matrix.json()).dataSpend, (await providers.json()).providers.find(row => row.provider.id === 'dataforseo').meter, (await sites.json()).spend]) {
            assert.equal(spend.capUsd, capUsd);
            assert.deepEqual(spend.budget, { heldUsd: 0, availableUsd: capUsd });
          }
        }
        assert.equal(providerCalls.length, before);
      } finally {
        await admin.query("UPDATE noticeos.config_documents SET body=$2 WHERE workspace_id=$1 AND document_key='constants'", [a, body]);
      }
    });
    await t.test('readiness refusals do not read credentials, post messages, or touch provider accounts', async () => {
      const before = providerCalls.length;
      await admin.query('SELECT pg_stat_statements_reset()');
      const missingSession = discoveryHeaders(a); delete missingSession[WORKSPACE_SESSION_HEADER];
      const missingEvidence = headers(a); delete missingEvidence.origin;
      for (const operation of ['discoverSites', 'probeCredential']) {
        for (const evidence of [missingSession, missingEvidence, { ...discoveryHeaders(a), cookie: otherCookie },
          { ...discoveryHeaders(a), origin: 'https://foreign.example.test' },
          { ...discoveryHeaders(a), origin, 'sec-fetch-site': 'cross-site' },
          { ...discoveryHeaders(a), 'x-noticeos-workspace-id': randomUUID() }]) {
          assert.equal((await readiness(a, 'discord', operation, evidence)).status, 403);
          assert.equal((await rpc(operation, ['discord'], readinessProof(a, 'discord', operation, evidence))).status, 403);
        }
        assert.equal((await rpc(operation, ['google'], readinessProof(a, 'discord', operation))).status, 403);
        assert.equal((await rpc(operation, ['discord'])).status, 403);
        assert.equal((await rpc(operation, ['discord'], readinessProof(a, 'discord', operation === 'discoverSites' ? 'probeCredential' : 'discoverSites'))).status, 403);
        assert.equal((await readiness(demo, 'discord', operation, discoveryHeaders(demo), demoFetch)).status, 403);
        assert.equal((await dispatch({ receiver: 'DEMO_INGEST', method: operation, args: ['discord'], proof: readinessProof(demo, 'discord', operation) })).status, 403);
        const extra = readinessProof(a, 'discord', operation); extra.url += '?workspace=' + b;
        assert.equal((await towerFetch.fetch(extra.url, extra.init)).status, 403);
        assert.equal((await rpc(operation, ['discord'], extra)).status, 403);
        assert.equal((await readiness(a, 'unknown-provider', operation)).status, 403);
      }
      for (const body of ['{"provider":"google"}', '{', '[]', ' '.repeat(65537)]) {
        const selected = readinessProof(a, 'discord', 'probeCredential'); selected.init.body = body;
        assert.equal((await towerFetch.fetch(selected.url, selected.init)).status, 403);
        assert.equal((await rpc('probeCredential', ['discord'], selected)).status, 403);
      }
      await enginePool.query("UPDATE noticeos_identity.auth_member SET role='viewer' WHERE organization_id=$1 AND user_id=$2", [b, person.id]);
      try {
        for (const operation of ['discoverSites', 'probeCredential']) assert.equal((await readiness(b, 'discord', operation)).status, 403);
      } finally { await enginePool.query("UPDATE noticeos_identity.auth_member SET role='operator' WHERE organization_id=$1 AND user_id=$2", [b, person.id]); }
      // The maintained reader can delete an expired session. Use a distinct
      // maintained signed session so later assertions retain their real owner.
      const login = await engine.handler(new Request(`${origin}/api/auth/sign-in/email`, { method: 'POST',
        headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ email: 'person@example.test', password: personPassword }) }));
      assert.equal(login.status, 200);
      const expiringCookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
      await login.body?.cancel();
      const expiringSession = (await engine.api.getSession({ headers: new Headers({ cookie: expiringCookie }) })).session.id;
      await enginePool.query('UPDATE noticeos_identity.auth_session SET expires_at=now()-interval \'1 second\' WHERE id=$1', [expiringSession]);
      for (const operation of ['discoverSites', 'probeCredential']) {
        const evidence = { ...discoveryHeaders(a), cookie: expiringCookie, [WORKSPACE_SESSION_HEADER]: expiringSession };
        assert.equal((await readiness(a, 'discord', operation, evidence)).status, 403);
        assert.equal((await rpc(operation, ['discord'], readinessProof(a, 'discord', operation, evidence))).status, 403);
      }
      assert.equal(await credentialReadCount(), 0); assert.equal(providerCalls.length, before); assert.equal(outside, 0, JSON.stringify(outsideDetails));
    });
    await t.test('both readiness receivers reload membership and lifecycle after sender admission', async () => {
      const before = providerCalls.length;
      await admin.query('SELECT pg_stat_statements_reset()');
      for (const operation of ['discoverSites', 'probeCredential']) {
        revokeReadiness = true;
        assert.equal((await readiness(a, 'discord', operation)).status, 403);
        await enginePool.query("INSERT INTO noticeos_identity.auth_member(id,organization_id,user_id,role,created_at) VALUES($1,$2,$3,'owner',now())", [randomUUID(), a, person.id]);
        suspendReadiness = true;
        try { assert.equal((await readiness(a, 'discord', operation)).status, 403); }
        finally { await admin.query("UPDATE noticeos.workspaces SET status='active' WHERE workspace_id=$1", [a]); }
      }
      assert.equal(await credentialReadCount(), 0); assert.equal(providerCalls.length, before); assert.equal(outside, 0, JSON.stringify(outsideDetails));
    });
    await t.test('integration summaries and daily health belong to the selected customer or fixed demo', async () => {
      for (const [workspace, slug, count] of [[a, 'tenant-a', 1], [b, 'tenant-b', 2], [demo, 'demo', 3]]) {
        const client = workspace === demo ? demoFetch : towerFetch;
        const evidence = workspace === demo ? { cookie: otherCookie } : headers(workspace);
        for (const pathname of summaryPaths) {
          const response = await client.fetch(origin + pathname, { headers: evidence });
          assert.equal(response.status, 200, `${slug} ${pathname}: ${await response.clone().text()}`);
          assert.equal(response.headers.get('cache-control'), 'no-store');
          const text = await response.text(), payload = JSON.parse(text);
          assert.equal(text.includes(privateValue), false);
          assert.equal(text.includes(legacyCanary), false);
          if (pathname.endsWith('/providers')) {
            const bing = payload.providers.find(row => row.provider.id === 'bing-webmaster').credential;
            assert.equal(bing.metadata.account, `${slug} generated account`);
            assert.equal(bing.source, 'store');
            // Only the fixed demo holds demo connections, and only where it
            // stores no credential of its own.
            assert.equal(payload.providers.find(row => row.provider.id === 'mediavine').credential.source, workspace === demo ? 'demo' : 'none');
          } else assert.equal(payload.countsHistory.series.sitesFailing[0].v, count);
        }
      }
      for (const pathname of summaryPaths) {
        assert.equal((await demoFetch.fetch(origin + pathname, { headers: headers(a) })).status, 403);
      }
      assert.equal(outside, 0, JSON.stringify(outsideDetails));
    });
    await t.test('fixed summary RPCs require their corresponding original path and fresh signed session', async () => {
      for (const [method, pathname] of [['listCredentialSummaries', summaryPaths[0]], ['integrationHealth', summaryPaths[1]]]) {
        assert.equal((await rpc(method, [], summaryProof(a, pathname))).status, 200);
        await admin.query('SELECT pg_stat_statements_reset()');
        const otherPath = pathname === summaryPaths[0] ? summaryPaths[1] : summaryPaths[0];
        assert.equal((await rpc(method, [], summaryProof(a, otherPath))).status, 403);
        assert.equal((await rpc(method, [])).status, 403);
        assert.equal((await rpc(method, [{}], summaryProof(a, pathname))).status, 403);
        const mismatch = { ...headers(a), cookie: otherCookie };
        assert.equal((await rpc(method, [], summaryProof(a, pathname, mismatch))).status, 403);
        assert.equal((await towerFetch.fetch(origin + pathname, { headers: mismatch })).status, 403);
        assert.equal(await credentialReadCount(), 0, 'refused session/method proofs cannot query stored credentials');
      }
    });
    await t.test('receiver rechecks revoked membership before either integration status read', async () => {
      for (const pathname of summaryPaths) {
        await admin.query('SELECT pg_stat_statements_reset()');
        revokeSummary = true;
        assert.equal((await towerFetch.fetch(origin + pathname, { headers: headers(a) })).status, 403);
        assert.equal(await credentialReadCount(), 0, 'sender admission does not survive receiver membership removal');
        await enginePool.query("INSERT INTO noticeos_identity.auth_member(id,organization_id,user_id,role,created_at) VALUES($1,$2,$3,'owner',now())", [randomUUID(), a, person.id]);
      }
    });
    await t.test('owner/operator read exact workspace versions, without host or secret settings', async () => {
      for (const [workspace, version] of [[a, 1], [b, 2]]) {
        const response = await get(workspace); assert.equal(response.status, 200);
        const body = await response.json(); assert.equal(body.writable, true); assert.equal(body.versions['config/constants.json'], version);
        assert.equal(JSON.stringify(body).includes('private.example.test'), false); assert.equal(JSON.stringify(body).includes(secret), false);
      }
      const answer = await rpc('getConfigDocuments', [Object.values(TOWER_CONFIG_FILES)], proof(b));
      assert.equal(answer.status, 200);
      assert.ok((await answer.json()).result.every(row => row.version === 2));
      assert.equal((await rpc('getConfigDocuments', [['config/constants.json']], proof(a))).status, 403);
      assert.equal((await rpc('getConfigDocuments', [['../../private.json']], proof(a))).status, 403);
    });
    await t.test('same-workspace successor cookie cannot issue predecessor reads or writes at Tower or receiver', async () => {
      const count = async () => (await admin.query('SELECT count(*)::int n FROM noticeos.config_changes')).rows[0].n;
      const before = await count();
      for (const expected of [undefined, 'malformed', `${expectedSession}, ${expectedSession}`, expectedSession]) {
        const evidence = { ...headers(a), cookie: otherCookie };
        if (expected === undefined) delete evidence[WORKSPACE_SESSION_HEADER]; else evidence[WORKSPACE_SESSION_HEADER] = expected;
        assert.equal((await towerFetch.fetch(`${origin}/api/config`, { headers: evidence })).status, 403);
        const readProof = { url: `${origin}/api/config`, init: { headers: evidence } };
        assert.equal((await rpc('getConfigDocuments', [Object.values(TOWER_CONFIG_FILES)], readProof)).status, 403);
        const init = { method: 'PUT', headers: { ...evidence, 'content-type': 'application/json' }, body: JSON.stringify({ ops, reason: null }) };
        assert.equal((await towerFetch.fetch(`${origin}/api/config`, init)).status, 403);
        assert.equal((await rpc('applyConfigOps', [{ ops, reason: null, expectVersions: null, actor: person.id }], { url: `${origin}/api/config`, init })).status, 403);
      }
      assert.equal(await count(), before);
      const matched = { ...headers(a), cookie: otherCookie, [WORKSPACE_SESSION_HEADER]: otherSession };
      assert.equal((await towerFetch.fetch(`${origin}/api/config`, { headers: matched })).status, 200);
      assert.equal((await rpc('getConfigDocuments', [Object.values(TOWER_CONFIG_FILES)], { url: `${origin}/api/config`, init: { headers: matched } })).status, 200);
    });
    await t.test('stored dashboard and Settings reads use one selected workspace across HTTP and config RPC', async () => {
      const routes = ['/api/settings', '/api/wall', '/api/wall/feed', '/api/financials', '/api/alerts/daily', '/api/alerts/history', '/api/alerts/rules', '/api/work', '/api/task-source', '/api/integrations'];
      for (const [workspace, marker] of [[a, 'tenant-a'], [b, 'tenant-b']]) {
        for (const pathname of routes) {
          const response = await towerFetch.fetch(origin + pathname, { headers: headers(workspace) });
          assert.equal(response.status, 200, `${marker} ${pathname}: ${await response.clone().text()}`);
          assert.equal(response.headers.get('cache-control'), 'no-store');
          const payload = await response.text();
          for (const foreign of ['tenant-a', 'tenant-b', 'demo'].filter(value => value !== marker)) assert.equal(payload.includes(`${foreign} private asset`), false);
          assert.equal(payload.includes('private.example.test'), false);
          if (pathname === '/api/wall') assert.equal(payload.includes(`${marker} private asset`), true);
          if (pathname === '/api/settings') {
            const settings = JSON.parse(payload);
            assert.equal(settings.taskHub.local, false);
            assert.equal(settings.budget.knobs.find(knob => knob.key === 'finding_floor_usd_per_month').value, workspace === a ? 101 : 202);
          }
        }
        const readProof = { url: origin + '/api/settings', init: { headers: headers(workspace) } };
        const read = await rpc('getConfigDocuments', [Object.values(TOWER_CONFIG_FILES)], readProof);
        assert.equal(read.status, 200); assert.ok((await read.json()).result.every(row => row.version === (workspace === a ? 1 : 2)));
      }
      for (const pathname of routes) {
        for (const evidence of [headers(randomUUID()), { ...headers(a), cookie: otherCookie }, { ...headers(a), [WORKSPACE_SESSION_HEADER]: 'malformed' }]) {
          assert.equal((await towerFetch.fetch(origin + pathname, { headers: evidence })).status, 403);
        }
        assert.equal((await towerFetch.fetch(origin + pathname, { method: 'POST', headers: headers(a) })).status, 403);
      }
      failReceiver = true;
      try {
        const response = await towerFetch.fetch(origin + '/api/settings', { headers: headers(a) });
        assert.equal(response.status, 403, 'receiver refusal cannot become a successful compiled-default response');
      } finally { failReceiver = false; }
      assert.equal((await admin.query('SELECT count(*)::int n FROM noticeos.config_changes')).rows[0].n, 0);
      assert.equal(outside, 0, JSON.stringify(outsideDetails));
    });
    await t.test('asset details and every tab retain one workspace for identical asset IDs', async () => {
      const views = ['', 'overview', 'growth', 'financials', 'search', 'alerts', 'tasks', 'activity', 'sources', 'settings'];
      for (const [client, workspace, marker] of [[towerFetch, a, 'tenant-a'], [towerFetch, b, 'tenant-b'], [demoFetch, demo, 'demo']]) {
        const evidence = client === demoFetch ? { cookie: otherCookie } : headers(workspace);
        for (const view of views) {
          const response = await client.fetch(origin + '/api/assets/example.test' + (view ? `?view=${view}` : ''), { headers: evidence });
          assert.equal(response.status, 200, `${marker} ${view}: ${await response.clone().text()}`);
          assert.equal(response.headers.get('cache-control'), 'no-store');
          const body = await response.json();
          assert.equal(body.asset.displayName, `${marker} private asset`);
          const text = JSON.stringify(body);
          for (const foreign of ['tenant-a', 'tenant-b', 'demo'].filter(value => value !== marker)) assert.equal(text.includes(`${foreign} private asset`), false);
          assert.equal(text.includes(secret), false);
          assert.equal(text.includes('private.example.test'), false);
        }
      }
      await admin.query("INSERT INTO noticeos.assets(workspace_id,asset_id,domain,display_name,status,list_position) VALUES($1,'foreign.test','foreign.test','Only tenant B','live',2)", [b]);
      assert.equal((await towerFetch.fetch(origin + '/api/assets/foreign.test', { headers: headers(b) })).status, 200);
      assert.equal((await towerFetch.fetch(origin + '/api/assets/foreign.test', { headers: headers(a) })).status, 404);
      assert.equal((await demoFetch.fetch(origin + '/api/assets/foreign.test', { headers: { cookie: otherCookie } })).status, 404);
      for (const view of ['wrong', '../../private']) assert.equal((await towerFetch.fetch(origin + `/api/assets/example.test?view=${encodeURIComponent(view)}`, { headers: headers(a) })).status, 400);
      for (const path of ['/api/assets/', '/api/assets/example.test/more', '/api/assets/example%2etest', '/api/assets/%FF']) assert.equal((await towerFetch.fetch(origin + path, { headers: headers(a) })).status, 403);
      for (const evidence of [headers(randomUUID()), { ...headers(a), cookie: otherCookie }, { ...headers(a), [WORKSPACE_SESSION_HEADER]: 'malformed' }]) {
        assert.equal((await towerFetch.fetch(origin + '/api/assets/example.test', { headers: evidence })).status, 403);
      }
      assert.equal((await demoFetch.fetch(origin + '/api/assets/example.test', { headers: headers(a) })).status, 403);
      failReceiver = true;
      try {
        const response = await towerFetch.fetch(origin + '/api/assets/example.test', { headers: headers(a) });
        assert.equal(response.status, 403);
        assert.deepEqual(await response.json(), { error: 'workspace_entry_unavailable' });
      } finally { failReceiver = false; }
      assert.equal((await admin.query('SELECT count(*)::int n FROM noticeos.config_changes')).rows[0].n, 0);
      assert.equal(outside, 0, JSON.stringify(outsideDetails));
    });
    const credentialProof = (workspace, provider, method, body, evidence = headers(workspace)) => ({
      url: `${origin}/api/integrations/${provider}/${method === 'setCredentialExpiry' ? 'expiry' : method === 'putSiteToken' ? 'site-token' : method === 'connectCredential' ? 'connect' : 'credential'}`,
      init: { method: method === 'deleteCredential' ? 'DELETE' : method === 'connectCredential' ? 'POST' : 'PUT',
        headers: { ...evidence, ...(method === 'deleteCredential' ? {} : { 'content-type': 'application/json' }) },
        ...(method === 'deleteCredential' ? {} : { body: JSON.stringify(body) }) },
    });
    const credentialWrite = (workspace, provider, method, body, evidence, client = towerFetch) => {
      const selected = credentialProof(workspace, provider, method, body, evidence);
      return client.fetch(selected.url, selected.init);
    };
    const credentialRows = async workspace => (await admin.query(`SELECT c.provider,c.connection_id,c.account,c.expires_at,c.expiry_source,
      s.secret_version,encode(s.ciphertext,'hex') ciphertext,encode(s.iv,'hex') iv
      FROM noticeos.integration_connections c JOIN noticeos.connection_secrets s USING(workspace_id,connection_id)
      WHERE c.workspace_id=$1 ORDER BY c.provider`, [workspace])).rows;
    const plaintext = async (workspace, provider) => {
      const row = (await credentialRows(workspace)).find(value => value.provider === provider);
      if (!row) return null;
      const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['decrypt']);
      return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(row.iv, 'hex') }, key, Buffer.from(row.ciphertext, 'hex'))));
    };
    const collectionConfigWrite = async (workspace, file, pointer, value, held) => {
      const row = (await admin.query('SELECT version FROM noticeos.config_documents WHERE workspace_id=$1 AND document_key=$2', [workspace, configDocumentKey(file)])).rows[0];
      const op = value === undefined
        ? { kind: 'file-json-delete', file, pointer, expect: held }
        : { kind: 'file-json-set', file, pointer, value, ...(held === undefined ? { expectAbsent: true } : { expect: held }) };
      const response = await towerFetch.fetch(`${origin}/api/config`, { method: 'PUT', headers: { ...headers(workspace), 'content-type': 'application/json' },
        body: JSON.stringify({ ops: [op], expectVersions: { [file]: row.version }, reason: 'Synthetic collection setup' }) });
      assert.equal(response.status, 200, `${pointer}: ${await response.clone().text()}`);
      assert.equal((await response.json()).applied, 1);
    };
    const collectionProof = (workspace, method, body, evidence = discoveryHeaders(workspace), provider = 'bing-webmaster') => ({
      url: method === 'collectNow' ? `${origin}/api/integrations/${provider}/collect` : `${origin}/api/integrations/mediavine/sync`,
      init: { method: 'POST', headers: { ...evidence, 'content-type': 'application/json' }, body: JSON.stringify(body) },
    });
    const collect = (workspace, method, body, evidence, client = towerFetch, provider) => {
      const proof = collectionProof(workspace, method, body, evidence, provider);
      return client.fetch(proof.url, proof.init);
    };
    await t.test('manual collections persist selected signals and history for colliding asset identifiers', async () => {
      for (const [workspace, slug, clicks] of [[a, 'tenant-a', 12], [b, 'tenant-b', 24]]) {
        const before = providerCalls.length;
        const response = await collect(workspace, 'collectNow', { assets: ['example.test'] });
        assert.equal(response.status, 200, await response.clone().text());
        const payload = await response.json(); assert.equal(payload.ok, true);
        assert.deepEqual(payload.sites.map(site => site.asset), ['example.test']);
        assert.ok(providerCalls.slice(before).every(call => call.slug === slug));
        assert.equal(providerCalls.slice(before).filter(call => call.family === 'bing-collect').length, 1);
        const stored = (await admin.query("SELECT o.value::int value FROM noticeos.signal_observations o JOIN noticeos.measurement_series s USING(workspace_id,series_id) WHERE o.workspace_id=$1 AND s.asset_id='example.test' AND s.metric='clicks' AND s.integration='bing-webmaster'", [workspace])).rows;
        assert.ok(stored.some(row => row.value === clicks));
        assert.ok((await admin.query('SELECT * FROM noticeos.job_runs WHERE workspace_id=$1', [workspace])).rows.length > 0);
      }
      const { proveHostedManualHistory } = await import('./test-fixtures/hosted-manual-history.mjs');
      await proveHostedManualHistory({ admin, towerFetch, demoFetch, origin, headers, workspaces: [a, b] });
      assert.equal((await admin.query('SELECT * FROM noticeos.job_runs WHERE workspace_id=$1', [demo])).rows.length, 0);
      assert.equal(outside, 0, JSON.stringify(outsideDetails));
    });
    await t.test('Mediavine sync keeps identical publisher IDs and booked amounts in the selected workspace', async () => {
      const connection = randomUUID();
      const start = new Date(Date.now() - 4 * 86400000).toISOString().slice(0, 10);
      const end = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
      for (const [workspace, slug, total] of [[a, 'tenant-a', 250], [b, 'tenant-b', 500]]) {
        const password = randomBytes(24).toString('base64url'), access = randomBytes(24).toString('base64url'), refresh = randomBytes(24).toString('base64url');
        const email = `${slug}@example.test`, selected = { slug, password, access, refresh };
        mediavineLogins.set(email, selected); mediavineAccess.set(access, selected);
        const fields = { MEDIAVINE_USER: email, MEDIAVINE_PASSWORD: password };
        // Keep the same connection identifier across tenants, then let the
        // ordinary encrypted writer establish the actual secret revision.
        await admin.query("INSERT INTO noticeos.integration_connections(workspace_id,connection_id,provider,scope,created_at,updated_at,account) VALUES($1,$2,'mediavine','shared',now(),now(),$3)", [workspace, connection, email]);
        const stored = await credentialWrite(workspace, 'mediavine', 'putCredential', { fields });
        assert.equal(stored.status, 204, await stored.clone().text());
        assert.deepEqual(await plaintext(workspace, 'mediavine'), fields);
        assert.equal((await credentialRows(workspace)).find(row => row.provider === 'mediavine').connection_id, connection);
        for (const [field, value] of [['mediavineSiteId', 'shared-site'], ['mediavineEnabled', true]]) {
          await collectionConfigWrite(workspace, 'config/integrations.json', `/assets/example.test/ad-network/${field}`, value, undefined);
        }
        const before = providerCalls.length;
        const response = await collect(workspace, 'syncMediavine', { asset: 'example.test', start, end });
        assert.equal(response.status, 200, await response.clone().text()); assert.equal((await response.json()).ok, true);
        assert.deepEqual(providerCalls.slice(before).map(call => call.slug), [slug, slug]);
        const rows = (await admin.query("SELECT sum(amount_minor)::int total FROM noticeos.current_revenue WHERE workspace_id=$1 AND asset_id=$2 AND source='mediavine-journey' AND account_ref=$3", [workspace, 'example.test', 'shared-site'])).rows;
        assert.equal(rows[0].total, total);
        const again = providerCalls.length;
        const busy = await collect(workspace, 'syncMediavine', { asset: 'example.test', start, end });
        assert.equal(busy.status, 422); assert.equal((await busy.json()).ok, false);
        assert.equal(providerCalls.length, again, 'existing recent-attempt control prevents another provider sync');
      }
      const card = (workspace, evidence = discoveryHeaders(workspace), client = towerFetch) =>
        client.fetch(`${origin}/api/integrations/mediavine/status?asset=example.test`, { headers: evidence });
      const saveCard = (workspace, body, evidence = discoveryHeaders(workspace), client = towerFetch) =>
        client.fetch(`${origin}/api/integrations/mediavine/settings`, { method: 'PUT',
          headers: { ...evidence, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const settings = { asset: 'example.test', siteId: 'shared-site', enabled: true, holidayCalendar: 'US' };
      const calendar = async workspace => JSON.parse((await admin.query("SELECT body::text FROM noticeos.config_documents WHERE workspace_id=$1 AND document_key='integrations'", [workspace])).rows[0].body)
        .assets['example.test']['ad-network'].revenueHolidayCalendar;
      for (const [workspace, total] of [[a, 250], [b, 500]]) {
        const response = await card(workspace);
        assert.equal(response.status, 200, await response.clone().text());
        const { value } = await response.json();
        assert.equal(value.daily.reduce((sum, day) => sum + day.amountMinor, 0), total, 'each workspace reads its own revenue');
        assert.equal(value.holidayCalendar, 'none');
      }
      for (const [client, evidence] of [[towerFetch, {}], [towerFetch, discoveryHeaders(randomUUID())],
        [towerFetch, { ...discoveryHeaders(a), cookie: otherCookie }], [demoFetch, {}]]) {
        assert.equal((await card(a, evidence, client)).status, 403);
        assert.equal((await saveCard(a, settings, evidence, client)).status, 403);
      }
      assert.equal((await saveCard(a, { ...settings, asset: 'absent.test' })).status, 403, 'a site the workspace does not hold');
      const saved = await saveCard(a, settings);
      assert.equal(saved.status, 200, await saved.clone().text());
      assert.equal((await saved.json()).value.holidayCalendar, 'US');
      assert.deepEqual([await calendar(a), await calendar(b)], ['US', undefined]);
      assert.equal((await admin.query('SELECT actor FROM noticeos.config_changes WHERE workspace_id=$1 ORDER BY change_id DESC LIMIT 1', [a])).rows[0].actor, person.id);
      assert.equal((await admin.query('SELECT * FROM noticeos.mediavine_runs WHERE workspace_id=$1', [demo])).rows.length, 0);
      assert.equal(outside, 0, JSON.stringify(outsideDetails));
    });
    await t.test('schedule pause and provider refusal keep their ordinary bounded collection outcomes', async () => {
      const key = configDocumentKey('config/constants.json');
      const saved = (await admin.query('SELECT body FROM noticeos.config_documents WHERE workspace_id=$1 AND document_key=$2', [a, key])).rows[0].body;
      let before = providerCalls.length;
      const paused = { ...saved.schedules, pull: { enabled: false, cron: '30 2 * * *' } };
      await collectionConfigWrite(a, 'config/constants.json', '/schedules', paused, saved.schedules);
      try {
        const response = await collect(a, 'collectNow', { assets: ['example.test'] });
        assert.equal(response.status, 200); assert.equal((await response.json()).error, 'paused');
        assert.equal(providerCalls.length, before);
      } finally { await collectionConfigWrite(a, 'config/constants.json', '/schedules', saved.schedules, paused); }
      refuseBingCollection = true; before = providerCalls.length;
      try {
        const response = await collect(a, 'collectNow', { assets: ['example.test'] });
        assert.equal(response.status, 200); assert.equal((await response.json()).sites[0].outcome, 'failed');
        assert.equal(providerCalls.slice(before).filter(call => call.family === 'bing-collect').length, 1, 'no automatic adopted retry');
      } finally { refuseBingCollection = false; }
    });
    await t.test('both collection RPCs reject foreign assets and fabricated payload authority before credential reads', async () => {
      const before = providerCalls.length;
      await admin.query('SELECT pg_stat_statements_reset()');
      for (const [method, body, input] of [
        ['collectNow', { assets: ['example.test'] }, { provider: 'bing-webmaster', assets: ['example.test'] }],
        ['syncMediavine', { asset: 'example.test' }, { asset: 'example.test' }],
      ]) {
        const proof = collectionProof(a, method, body);
        const changed = method === 'collectNow' ? { ...input, assets: ['foreign.test'] } : { asset: 'foreign.test' };
        assert.equal((await rpc(method, [changed], proof)).status, 403);
        assert.equal((await rpc(method, [input])).status, 403);
        for (const key of ['actor', 'workspaceId', 'lane', 'serviceId', 'action']) {
          assert.equal((await rpc(method, [{ ...input, [key]: 'forged' }], proof)).status, 403);
          assert.equal((await collect(a, method, { ...body, [key]: 'forged' })).status, 403);
        }
        const foreign = method === 'collectNow' ? { assets: ['foreign.test'] } : { asset: 'foreign.test' };
        assert.equal((await collect(a, method, foreign)).status, 403);
        assert.equal((await collect(demo, method, body, discoveryHeaders(demo), demoFetch)).status, 403);
        for (const evidence of [{ ...discoveryHeaders(a), cookie: otherCookie },
          { ...discoveryHeaders(a), origin: 'https://foreign.example.test' },
          { ...discoveryHeaders(a), 'sec-fetch-site': 'cross-site' },
          { ...discoveryHeaders(a), 'x-noticeos-workspace-id': randomUUID() }]) {
          assert.equal((await collect(a, method, body, evidence)).status, 403);
          assert.equal((await rpc(method, [input], collectionProof(a, method, body, evidence))).status, 403);
        }
      }
      assert.equal(await credentialReadCount(), 0); assert.equal(providerCalls.length, before);
      assert.equal(outside, 0, JSON.stringify(outsideDetails));
    });
    await t.test('collection receivers reload current membership and lifecycle before effects', async () => {
      const before = providerCalls.length;
      await admin.query('SELECT pg_stat_statements_reset()');
      for (const [method, body] of [['collectNow', { assets: ['example.test'] }], ['syncMediavine', { asset: 'example.test' }]]) {
        revokeCollection = true; assert.equal((await collect(a, method, body)).status, 403);
        await enginePool.query("INSERT INTO noticeos_identity.auth_member(id,organization_id,user_id,role,created_at) VALUES($1,$2,$3,'owner',now())", [randomUUID(), a, person.id]);
        suspendCollection = true;
        try { assert.equal((await collect(a, method, body)).status, 403); }
        finally { await admin.query("UPDATE noticeos.workspaces SET status='active' WHERE workspace_id=$1", [a]); }
        await enginePool.query("UPDATE noticeos_identity.auth_member SET role='viewer' WHERE organization_id=$1 AND user_id=$2", [b, person.id]);
        try { assert.equal((await collect(b, method, body)).status, 403); }
        finally { await enginePool.query("UPDATE noticeos_identity.auth_member SET role='operator' WHERE organization_id=$1 AND user_id=$2", [b, person.id]); }
      }
      assert.equal(await credentialReadCount(), 0); assert.equal(providerCalls.length, before);
    });
    const panelPaths = ['/api/ga4/realtime', '/api/calendar/upcoming', '/api/site-name?domain=example.com'];
    const panelMethods = ['ga4Realtime', 'calendarUpcoming'];
    const panelEvidence = workspace => ({ ...discoveryHeaders(workspace), referer: origin + '/wall' });
    const panelProof = (workspace, index, evidence = panelEvidence(workspace)) => ({ url: origin + panelPaths[index], init: { headers: evidence } });
    const panel = (workspace, index, evidence, client = towerFetch) => {
      const selected = panelProof(workspace, index, evidence);
      return client.fetch(selected.url, selected.init);
    };
    await t.test('live realtime and cached calendar panels retain colliding provider identifiers in the selected workspace', async () => {
      const calendarConnection = randomUUID();
      const realtimeHealthBefore = (await admin.query("SELECT count(*)::int AS count FROM noticeos.capability_targets WHERE capability='ga4-realtime'")).rows[0].count;
      for (const [workspace, slug, expected] of [[a, 'tenant-a', 7], [b, 'tenant-b', 14]]) {
        await collectionConfigWrite(workspace, 'config/integrations.json', '/assets/example.test/ga4/propertyId', '12345', undefined);
        const feed = `https://${slug}.calendar.example.com/${randomBytes(24).toString('base64url')}`;
        // The other workspace's approved address is not approved here.
        const unapproved = feed.replace(slug, slug === 'tenant-a' ? 'tenant-b' : 'tenant-a');
        calendarFeeds.set(feed, slug);
        await admin.query("INSERT INTO noticeos.integration_connections(workspace_id,connection_id,provider,scope,created_at,updated_at,account) VALUES($1,$2,'calendar','shared',now(),now(),$3)", [workspace, calendarConnection, `${slug} calendar`]);
        assert.equal((await credentialWrite(workspace, 'calendar', 'putCredential', { fields: { CALENDAR_FEEDS: JSON.stringify({ Shared: feed, Elsewhere: unapproved }) } })).status, 204);
        const before = providerCalls.length;
        const called = family => providerCalls.slice(before).filter(call => call.family === family).map(call => call.slug);
        let answerDay;
        dayReport = new Promise(resolve => { answerDay = resolve; });
        const realtime = await panel(workspace, 0);
        answerDay();
        assert.deepEqual(called('ga4-realtime'), [slug, slug], 'the Wall asks Google with its own workspace connection');
        assert.equal((await admin.query('SELECT count(*)::int AS count FROM noticeos.realtime_traffic_readings WHERE workspace_id=$1', [workspace])).rows[0].count, 0,
          'a live read stores no visitor history');
        assert.equal(realtime.status, 200, await realtime.clone().text());
        const value = await realtime.json();
        assert.equal(value.assets.length, 1); assert.equal(value.assets[0].asset, 'example.test');
        assert.equal(value.assets[0].activeUsers5m, expected); assert.equal(value.assets[0].activeUsers30m, expected);
        for (const secretValue of [...googleGrants.keys(), ...googleAccess.keys(), ...Object.values(googleApp)]) assert.equal(JSON.stringify(value).includes(secretValue), false);
        assert.equal(value.assets[0].errorCode, null); assert.equal(value.assets[0].timeZone, 'UTC');
        assert.equal(value.assets[0].realtimeDay, undefined, 'the live counts answered while Google still held the Today report');
        // The report read after that answer draws the chart of a later one. Had
        // the counts waited, it would have failed and been held as a failure.
        let drawn;
        for (const until = Date.now() + 10_000; !drawn && Date.now() < until; await new Promise(resolve => setTimeout(resolve, 50))) {
          drawn = (await (await panel(workspace, 0)).json()).assets[0].realtimeDay;
        }
        assert.equal(drawn?.timeZone, 'UTC', 'the live read carries the Today chart');
        assert.deepEqual(called('ga4-day'), [slug, slug], "the Today chart reads today's and last week's minutes with the same connection");
        assert.deepEqual(called('ga4-realtime'), [slug, slug], 'reading the chart asks for no second live count');
        const upcoming = await panel(workspace, 1);
        assert.equal(upcoming.status, 200, await upcoming.clone().text());
        const text = await upcoming.text(), calendar = JSON.parse(text);
        assert.equal(calendar.feedsConfigured, 2); assert.equal(calendar.feedsOk, 1);
        assert.deepEqual(calendar.calendars.map(({ id, status }) => [id, status]), [['Shared', 'ok'], ['Elsewhere', 'misconfigured']]);
        assert.equal(calendar.meetings[0].title, `${slug} meeting`);
        assert.equal(text.includes(feed), false);
        assert.ok(providerCalls.slice(before).length >= 1);
        assert.ok(providerCalls.slice(before).every(call => call.slug === slug));
        const cachedBoundary = providerCalls.length;
        for (const [index, method] of panelMethods.entries()) {
          const cached = await rpc(method, [], panelProof(workspace, index));
          assert.equal(cached.status, 200);
          const answer = (await cached.json()).result;
          if (index === 0) assert.equal(answer.assets[0].activeUsers5m, expected);
          else assert.equal(answer.meetings[0].title, `${slug} meeting`);
        }
        assert.equal(providerCalls.length, cachedBoundary, 'same-owner read reuses its own cache');
        const site = await panel(workspace, 2);
        assert.equal(site.status, 200); assert.deepEqual(await site.json(), { name: 'Generated public website' });
      }
      const rows = (await admin.query("SELECT workspace_id,provider,connection_revision FROM noticeos.capability_targets WHERE capability IN ('ga4-realtime','calendar-feed')")).rows;
      assert.equal(rows.filter(row => row.provider === 'google').length, realtimeHealthBefore, 'display reads do not write collection health');
      for (const provider of ['calendar']) {
        const targets = rows.filter(row => row.provider === provider);
        assert.ok(targets.some(row => row.workspace_id === a)); assert.ok(targets.some(row => row.workspace_id === b));
        assert.equal(new Set(targets.map(row => row.connection_revision)).size, 2);
      }
      assert.equal(rows.some(row => row.workspace_id === demo), false);
      assert.equal(outside, 0, JSON.stringify(outsideDetails));
    });
    await t.test('live panel original evidence, fixed routes, role and session refusals precede credentials and outbound calls', async () => {
      await admin.query('SELECT pg_stat_statements_reset()');
      const before = providerCalls.length;
      const variants = [
        { ...panelEvidence(a), origin: 'https://foreign.example.test' },
        { ...panelEvidence(a), 'sec-fetch-site': 'cross-site' },
        headers(a),
        { ...panelEvidence(a), cookie: otherCookie },
        { ...panelEvidence(a), [WORKSPACE_SESSION_HEADER]: randomUUID() },
        { ...panelEvidence(a), 'x-noticeos-workspace-id': demo },
      ];
      // Origin alone is legitimate; this variant has neither Origin nor Fetch Metadata.
      delete variants[2].origin;
      for (const evidence of variants) for (let index = 0; index < panelPaths.length; index++) {
        assert.equal((await panel(a, index, evidence)).status, 403);
        if (index < 2) assert.equal((await rpc(panelMethods[index], [], panelProof(a, index, evidence))).status, 403);
      }
      for (let index = 0; index < panelPaths.length; index++) {
        assert.equal((await panel(demo, index, panelEvidence(demo), demoFetch)).status, 403);
        assert.equal((await towerFetch.fetch(origin + panelPaths[index], { method: 'POST', headers: panelEvidence(a) })).status, 403);
      }
      for (const [index, method] of panelMethods.entries()) {
        assert.equal((await rpc(method, [], panelProof(a, 1 - index))).status, 403);
        assert.equal((await rpc(method, [], { url: origin + panelPaths[index] + '?property=12345', init: { headers: panelEvidence(a) } })).status, 403);
        assert.equal((await rpc(method, [])).status, 403);
        assert.equal((await dispatch({ receiver: 'DEMO_INGEST', method, args: [], proof: panelProof(demo, index) })).status, 403);
      }
      for (const suffix of ['/api/site-name', '/api/site-name?domain=example.com&domain=other.example.com', '/api/ga4/realtime?property=12345', '/api/calendar/upcoming?feed=Shared']) {
        assert.equal((await towerFetch.fetch(origin + suffix, { headers: panelEvidence(a) })).status, 403);
      }
      await enginePool.query("UPDATE noticeos_identity.auth_member SET role='unknown-role' WHERE organization_id=$1 AND user_id=$2", [b, person.id]);
      try { for (let index = 0; index < panelPaths.length; index++) assert.equal((await panel(b, index)).status, 403); }
      finally { await enginePool.query("UPDATE noticeos_identity.auth_member SET role='operator' WHERE organization_id=$1 AND user_id=$2", [b, person.id]); }
      assert.equal(providerCalls.length, before); assert.equal(await credentialReadCount(), 0);
    });
    await t.test('both live provider receivers reload membership and lifecycle after sender admission', async () => {
      for (let index = 0; index < panelMethods.length; index++) {
        const before = providerCalls.length;
        await admin.query('SELECT pg_stat_statements_reset()');
        revokePanel = true;
        assert.equal((await panel(a, index)).status, 403);
        await enginePool.query("INSERT INTO noticeos_identity.auth_member(id,organization_id,user_id,role,created_at) VALUES($1,$2,$3,'owner',now())", [randomUUID(), a, person.id]);
        suspendPanel = true;
        try { assert.equal((await panel(a, index)).status, 403); }
        finally { await admin.query("UPDATE noticeos.workspaces SET status='active' WHERE workspace_id=$1", [a]); }
        assert.equal(providerCalls.length, before); assert.equal(await credentialReadCount(), 0);
      }
      await enginePool.query("UPDATE noticeos_identity.auth_member SET role='viewer' WHERE organization_id=$1 AND user_id=$2", [b, person.id]);
      try {
        for (let index = 0; index < panelPaths.length; index++) assert.equal((await panel(b, index)).status, 403);
      } finally { await enginePool.query("UPDATE noticeos_identity.auth_member SET role='operator' WHERE organization_id=$1 AND user_id=$2", [b, person.id]); }
    });

    await t.test('owner and operator rotate only their selected connection and validate catalogue fields', async () => {
      const foreignBefore = await credentialRows(demo), beforeCalls = providerCalls.length;
      for (const [workspace, slug] of [[a, 'tenant-a'], [b, 'tenant-b']]) {
        const before = (await credentialRows(workspace)).find(row => row.provider === 'bing-webmaster');
        const key = randomBytes(24).toString('base64url'); bingKeys.set(key, slug);
        const response = await credentialWrite(workspace, 'bing-webmaster', 'putCredential', { fields: { BING_WEBMASTER_API_KEY: key } });
        assert.equal(response.status, 204, await response.clone().text()); assert.equal(await response.text(), '');
        const after = (await credentialRows(workspace)).find(row => row.provider === 'bing-webmaster');
        assert.equal(after.connection_id, before.connection_id); assert.equal(after.secret_version, before.secret_version + 1);
        assert.notEqual(after.ciphertext, before.ciphertext);
        assert.deepEqual(await plaintext(workspace, 'bing-webmaster'), { BING_WEBMASTER_API_KEY: key });
      }
      assert.deepEqual(await credentialRows(demo), foreignBefore); assert.equal(providerCalls.length, beforeCalls);
      const before = await credentialRows(a);
      for (const fields of [{}, { BING_WEBMASTER_API_KEY: '' }, { BING_WEBMASTER_API_KEY: randomUUID(), unexpected: randomUUID() }]) {
        const response = await credentialWrite(a, 'bing-webmaster', 'putCredential', { fields });
        assert.equal(response.status, 422, await response.clone().text());
      }
      assert.deepEqual(await credentialRows(a), before); assert.equal(outside, 0, JSON.stringify(outsideDetails));
    });
    await t.test('candidate connect stores only provider-accepted secrets and preserves refused replacements', async () => {
      const foreign = await credentialRows(b);
      for (const verdict of ['refused', 'unreachable', 'accepted']) {
        const key = randomBytes(24).toString('base64url'); bingKeys.set(key, 'tenant-a'); candidateAnswers.set(key, verdict);
        const before = await credentialRows(a), calls = providerCalls.length;
        const response = await credentialWrite(a, 'bing-webmaster', 'connectCredential', { fields: { BING_WEBMASTER_API_KEY: key } });
        assert.equal(response.status, 200, await response.clone().text());
        const text = await response.text(), payload = JSON.parse(text);
        assert.equal(payload.verdict, verdict); assert.equal(text.includes(key), false);
        assert.deepEqual(providerCalls.slice(calls), [{ slug: 'tenant-a', family: 'bing-list' }]);
        if (verdict === 'accepted') assert.deepEqual(await plaintext(a, 'bing-webmaster'), { BING_WEBMASTER_API_KEY: key });
        else assert.deepEqual(await credentialRows(a), before);
      }
      assert.deepEqual(await credentialRows(b), foreign); assert.equal(outside, 0, JSON.stringify(outsideDetails));
    });
    await t.test('expiry changes only selected metadata and asset tokens merge only selected owned assets', async () => {
      const foreign = await credentialRows(b), before = (await credentialRows(a)).find(row => row.provider === 'google');
      const expiry = new Date(Date.now() + 86_400_000).toISOString();
      for (const expiresAt of [expiry, null]) {
        const response = await credentialWrite(a, 'google', 'setCredentialExpiry', { expiresAt });
        assert.equal(response.status, 204, await response.clone().text());
        const after = (await credentialRows(a)).find(row => row.provider === 'google');
        assert.equal(after.expires_at?.toISOString() ?? null, expiresAt); assert.equal(after.expiry_source, 'operator');
        assert.equal(after.secret_version, before.secret_version); assert.equal(after.ciphertext, before.ciphertext);
      }
      assert.equal((await credentialWrite(a, 'google', 'setCredentialExpiry', { expiresAt: 'not-a-date' })).status, 422);
      assert.equal((await credentialWrite(a, 'discord', 'setCredentialExpiry', { expiresAt: expiry })).status, 409);
      await admin.query("INSERT INTO noticeos.assets(workspace_id,asset_id,domain,display_name,status,list_position) VALUES($1,'second.test','second.test','Second own site','live',3)", [a]);
      const foreignToken = randomBytes(24).toString('base64url');
      assert.equal((await credentialWrite(b, 'clarity', 'putSiteToken', { asset: 'example.test', token: foreignToken })).status, 204);
      const foreignWithToken = await credentialRows(b);
      const tokens = {};
      for (const asset of ['example.test', 'second.test']) {
        tokens[asset] = randomBytes(24).toString('base64url');
        const response = await credentialWrite(a, 'clarity', 'putSiteToken', { asset, token: tokens[asset] });
        assert.equal(response.status, 204, await response.clone().text());
        assert.deepEqual(JSON.parse((await plaintext(a, 'clarity')).CLARITY_TOKENS), tokens);
      }
      const beforeRefusal = await credentialRows(a);
      assert.equal((await credentialWrite(a, 'clarity', 'putSiteToken', { asset: 'foreign.test', token: randomUUID() })).status, 422);
      assert.deepEqual(await credentialRows(a), beforeRefusal);
      assert.deepEqual((await credentialRows(b)).filter(row => row.provider !== 'clarity'), foreign);
      assert.deepEqual(await credentialRows(b), foreignWithToken);
      assert.deepEqual(JSON.parse((await plaintext(b, 'clarity')).CLARITY_TOKENS), { 'example.test': foreignToken });
      assert.equal(outside, 0, JSON.stringify(outsideDetails));
    });
    await t.test('all credential RPCs bind the original envelope and reject roles, sessions, origins and demo before effects', async () => {
      const cases = [
        ['putCredential', 'bing-webmaster', { fields: { BING_WEBMASTER_API_KEY: randomUUID() } }],
        ['connectCredential', 'bing-webmaster', { fields: { BING_WEBMASTER_API_KEY: randomUUID() } }],
        ['deleteCredential', 'google', undefined],
        ['setCredentialExpiry', 'google', { expiresAt: null }],
        ['putSiteToken', 'clarity', { asset: 'example.test', token: randomUUID() }],
      ];
      const login = await engine.handler(new Request(`${origin}/api/auth/sign-in/email`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ email: 'person@example.test', password: personPassword }) }));
      assert.equal(login.status, 200);
      const expiredCookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
      await login.body?.cancel();
      const expiredSession = (await engine.api.getSession({ headers: new Headers({ cookie: expiredCookie }) })).session.id;
      await enginePool.query("UPDATE noticeos_identity.auth_session SET expires_at=now()-interval '1 second' WHERE id=$1", [expiredSession]);
      const before = await credentialRows(a), foreign = await credentialRows(b), calls = providerCalls.length;
      await admin.query('SELECT pg_stat_statements_reset()');
      for (const [method, provider, body] of cases) {
        const selected = credentialProof(a, provider, method, body);
        const input = method === 'deleteCredential' ? provider : { provider, ...body };
        assert.equal((await rpc(method, [method === 'deleteCredential' ? 'discord' : { ...input, provider: 'discord' }], selected)).status, 403);
        assert.equal((await rpc(method, [input])).status, 403);
        if (typeof input === 'object') for (const extra of [{ actor: person.id }, { workspaceId: b }, { metadata: { account: 'forged' } }, { action: 'integrations.write' }]) {
          assert.equal((await rpc(method, [{ ...input, ...extra }], selected)).status, 403);
          assert.equal((await credentialWrite(a, provider, method, { ...body, ...extra })).status, 403);
        }
        for (const evidence of [{ ...headers(a), cookie: otherCookie },
          { ...headers(a), cookie: expiredCookie, [WORKSPACE_SESSION_HEADER]: expiredSession },
          { ...headers(a), origin: 'https://foreign.example.test' },
          { ...headers(a), 'sec-fetch-site': 'cross-site' }, { ...headers(a), 'x-noticeos-workspace-id': randomUUID() },
          (() => { const value = headers(a); delete value[WORKSPACE_SESSION_HEADER]; return value; })()]) {
          const changed = credentialProof(a, provider, method, body, evidence);
          assert.equal((await towerFetch.fetch(changed.url, changed.init)).status, 403);
          assert.equal((await rpc(method, [input], changed)).status, 403);
        }
        const query = credentialProof(a, provider, method, body); query.url += '?workspace=' + b;
        assert.equal((await towerFetch.fetch(query.url, query.init)).status, 403);
        assert.equal((await rpc(method, [input], query)).status, 403);
        assert.equal((await credentialWrite(demo, provider, method, body, headers(demo), demoFetch)).status, 403);
        assert.equal((await dispatch({ receiver: 'DEMO_INGEST', method, args: [input], proof: credentialProof(demo, provider, method, body) })).status, 403);
      }
      await enginePool.query("UPDATE noticeos_identity.auth_member SET role='viewer' WHERE organization_id=$1 AND user_id=$2", [b, person.id]);
      try { for (const [method, provider, body] of cases) assert.equal((await credentialWrite(b, provider, method, body)).status, 403); }
      finally { await enginePool.query("UPDATE noticeos_identity.auth_member SET role='operator' WHERE organization_id=$1 AND user_id=$2", [b, person.id]); }
      assert.equal(await credentialReadCount(), 0); assert.equal(providerCalls.length, calls);
      assert.deepEqual(await credentialRows(a), before); assert.deepEqual(await credentialRows(b), foreign);
    });
    await t.test('all credential receivers recheck membership and lifecycle immediately before writes and provider calls', async () => {
      const calls = providerCalls.length;
      for (const [method, provider, body] of [
        ['putCredential', 'bing-webmaster', { fields: { BING_WEBMASTER_API_KEY: randomUUID() } }],
        ['connectCredential', 'bing-webmaster', { fields: { BING_WEBMASTER_API_KEY: randomUUID() } }],
        ['deleteCredential', 'google', undefined], ['setCredentialExpiry', 'google', { expiresAt: null }],
        ['putSiteToken', 'clarity', { asset: 'example.test', token: randomUUID() }],
      ]) {
        await admin.query('SELECT pg_stat_statements_reset()');
        const before = await credentialRows(a);
        await admin.query('SELECT pg_stat_statements_reset()');
        revokeCredential = true;
        assert.equal((await credentialWrite(a, provider, method, body)).status, 403);
        await enginePool.query("INSERT INTO noticeos_identity.auth_member(id,organization_id,user_id,role,created_at) VALUES($1,$2,$3,'owner',now())", [randomUUID(), a, person.id]);
        suspendCredential = true;
        try { assert.equal((await credentialWrite(a, provider, method, body)).status, 403); }
        finally { await admin.query("UPDATE noticeos.workspaces SET status='active' WHERE workspace_id=$1", [a]); }
        assert.equal(await credentialReadCount(), 0); assert.deepEqual(await credentialRows(a), before);
      }
      assert.equal(providerCalls.length, calls); assert.equal(outside, 0, JSON.stringify(outsideDetails));
    });
    await t.test('disconnect revokes only the selected Google grant then removes only selected secrets', async () => {
      const foreign = await credentialRows(b), calls = providerCalls.length;
      const response = await credentialWrite(a, 'google', 'deleteCredential');
      assert.equal(response.status, 204, await response.clone().text());
      assert.deepEqual(providerCalls.slice(calls), [{ slug: 'tenant-a', family: 'google-revoke' }]);
      assert.equal(await plaintext(a, 'google'), null); assert.deepEqual(await credentialRows(b), foreign);
      assert.equal((await credentialWrite(a, 'bing-webmaster', 'deleteCredential')).status, 204);
      assert.equal(await plaintext(a, 'bing-webmaster'), null); assert.deepEqual(await credentialRows(b), foreign);
      const aAfter = await credentialRows(a), beforeBestEffort = providerCalls.length;
      refuseGoogleRevocation = true;
      try { assert.equal((await credentialWrite(b, 'google', 'deleteCredential')).status, 204); }
      finally { refuseGoogleRevocation = false; }
      assert.deepEqual(providerCalls.slice(beforeBestEffort), [{ slug: 'tenant-b', family: 'google-revoke' }]);
      assert.equal(await plaintext(b, 'google'), null); assert.deepEqual(await credentialRows(a), aAfter);
      assert.equal(outside, 0, JSON.stringify(outsideDetails));
    });
    const questionParams = { country: 1, target: 'example.test' };
    const questionHash = createHash('sha256').update(JSON.stringify(questionParams)).digest('hex');
    for (const [workspace, marker, expected] of [[a, 'tenant-a', 3], [b, 'tenant-b', 0], [demo, 'demo', 1]]) {
      await admin.query("INSERT INTO noticeos.research_log (workspace_id,research_number,asset_id,provider,endpoint,params_sha256,question,cost_usd,cost_state,object_key,actor,bought_at) VALUES($1,1,'example.test','dataforseo','fixture/report',$2,$3,$4,'reported',$5,$6,now()-interval '2 days')",
        [workspace, questionHash, marker + ' stored question', expected + 1, marker + '/stored-answer', marker + ' recorded buyer']);
      const days = [];
      for (let ms = Date.parse('2025-12-01T00:00:00Z'); ms <= Date.parse('2026-07-05T00:00:00Z'); ms += 86400000) {
        const date = new Date(ms).toISOString().slice(0, 10), at = date + 'T03:00:00Z';
        const last24h = date >= '2026-07-01' && date <= '2026-07-0' + expected ? 0 : 50;
        days.push({ date, at, envelope: { asset: 'example.test', generatedAt: at,
          capabilities: ['signups'], metrics: { signups: { last24h, avg7d: 9.3, total: 4210 } } } });
      }
      await admin.query("INSERT INTO noticeos.pulses (workspace_id,asset_id,pulse_date,revision,generated_at,received_at,capabilities,envelope) SELECT $1,'example.test',(d->>'date')::date,1,(d->>'at')::timestamptz,(d->>'at')::timestamptz,'[\"signups\"]'::jsonb,d->'envelope' FROM jsonb_array_elements($2::jsonb) d",
        [workspace, JSON.stringify(days)]);
    }
    const mcpQuestion = (name, args = {}) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    const researchArgs = { endpoint: 'fixture/report', params: { target: 'example.test', country: 1 }, windowDays: 7 };
    const researchQuery = { provider: 'dataforseo', ...researchArgs };
    const replay = { asset: 'example.test', ruleId: 'flow-poisson-low', metric: 'signups', through: '2026-07-05',
      config: { alpha: 0.01, maxWindowDays: 14 } };
    const storedInit = (workspace, body, evidence = headers(workspace)) => ({ method: 'POST',
      headers: { ...evidence, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const stored = (workspace, path, body, evidence = headers(workspace), client = towerFetch) =>
      client.fetch(origin + path, storedInit(workspace, body, evidence));
    const storedProof = (workspace, path, body, evidence = headers(workspace)) =>
      ({ url: origin + path, init: storedInit(workspace, body, evidence) });
    const researchReadCount = async () => Number((await admin.query(
      "SELECT COALESCE(sum(calls),0) n FROM pg_stat_statements WHERE query LIKE '%FROM noticeos.research_log%' OR query LIKE '%FROM noticeos.pulses%'")).rows[0].n);
    const storedWrites = async () => (await admin.query("SELECT (SELECT count(*) FROM noticeos.flags)::int flags,(SELECT count(*) FROM noticeos.config_changes)::int audit,(SELECT count(*) FROM noticeos.config_documents)::int documents,(SELECT count(*) FROM noticeos.research_log)::int purchases,(SELECT count(*) FROM noticeos.annotations)::int annotations")).rows;
    await t.test('Tower and MCP use the same private, versioned portfolio report in local R2', async () => {
      const bucket = await runtime.getR2Bucket('NOTICEOS_PORTFOLIO', 'tower');
      const publications = [];
      const calls = providerCalls.length;
      for (const workspace of [a, b]) {
        const wall = await towerFetch.fetch(origin + '/api/wall', { headers: headers(workspace) });
        assert.equal(wall.status, 200, await wall.clone().text());
        const payload = await wall.json();
        assert.match(payload.portfolioSummary.version, /^[a-f0-9]{64}$/u);
        assert.match(payload.portfolioSummary.reportingDate, /^\d{4}-\d{2}-\d{2}$/u);
        const response = await stored(workspace, '/api/mcp', mcpQuestion('list_properties'));
        assert.equal(response.status, 200, await response.clone().text());
        const agent = (await response.json()).result.structuredContent;
        assert.deepEqual(agent.portfolioSummary, payload.portfolioSummary);
        assert.equal(agent.generatedAt, payload.generatedAt);
        assert.deepEqual(agent.portfolio, payload.portfolio);
        assert.deepEqual(agent.properties.map(property => property.displayName), payload.assets.map(asset => asset.displayName));
        const object = await bucket.get(`workspaces/${workspace}/portfolio/summary-v1.json`);
        assert.ok(object);
        const snapshot = await object.json();
        assert.equal(snapshot.workspaceId, workspace);
        assert.equal(snapshot.version.version, payload.portfolioSummary.version);
        publications.push(snapshot);
      }
      assert.notEqual(publications[0].version.version, publications[1].version.version);
      assert.equal(providerCalls.length, calls);
      assert.equal((await towerFetch.fetch(origin + '/api/wall', { headers: { ...headers(a), cookie: otherCookie } })).status, 403);

      await runtime.dispose();
      runtime = new Miniflare(runtimeOptions);
      const reopened = await runtime.getR2Bucket('NOTICEOS_PORTFOLIO', 'tower');
      const previous = await reopened.get(`workspaces/${a}/portfolio/summary-v1.json`);
      assert.ok(previous, 'the object must survive the Worker restart');
      assert.deepEqual(await previous.json(), publications[0]);
      await admin.query('REVOKE SELECT ON noticeos.financial_ledger FROM noticeos_app');
      try {
        const wall = await towerFetch.fetch(origin + '/api/wall', { headers: headers(a) });
        assert.equal(wall.status, 200, await wall.clone().text());
        const retained = await wall.json();
        assert.equal(retained.generatedAt, publications[0].wall.generatedAt);
        assert.deepEqual(retained.portfolioSummary, { ...publications[0].version, retained: true });
        const response = await stored(a, '/api/mcp', mcpQuestion('list_properties'));
        assert.equal(response.status, 200, await response.clone().text());
        const agent = (await response.json()).result.structuredContent;
        assert.deepEqual(agent.portfolioSummary, retained.portfolioSummary);
      } finally {
        await admin.query('GRANT SELECT ON noticeos.financial_ledger TO noticeos_app');
      }
    });
    await t.test('MCP and real seasonal replay read colliding evidence only in their selected customer or fixed demo', async () => {
      const before = await storedWrites(), calls = providerCalls.length;
      for (const [workspace, marker, expected, judged] of [[a, 'tenant-a', 3, 28], [b, 'tenant-b', 0, 30], [demo, 'demo', 1, 30]]) {
        const client = workspace === demo ? demoFetch : towerFetch;
        // An unrelated customer's cookie never becomes demo authority.
        const evidence = workspace === demo ? { origin, cookie: otherCookie } : headers(workspace);
        for (const name of ['list_properties', 'property_report', 'research_lookup']) {
          const args = name === 'property_report' ? { asset: 'example.test' } : name === 'research_lookup' ? researchArgs : {};
          const response = await stored(workspace, '/api/mcp', mcpQuestion(name, args), evidence, client);
          assert.equal(response.status, 200, await response.clone().text());
          const text = await response.text(), body = JSON.parse(text);
          assert.equal(body.error, undefined, text); assert.equal(body.result.isError, undefined, text);
          const result = body.result.structuredContent;
          if (name === 'research_lookup') {
            assert.equal(result.found, true); assert.equal(result.prior.question, marker + ' stored question');
            assert.equal(result.prior.objectKey, marker + '/stored-answer'); assert.equal(result.prior.costUsd, expected + 1);
            assert.equal(result.prior.actor, marker + ' recorded buyer');
          } else assert.ok(text.includes(marker + ' private asset'), text);
          for (const foreign of ['tenant-a', 'tenant-b', 'demo'].filter(value => value !== marker))
            assert.equal(text.includes(foreign + ' private asset') || text.includes(foreign + ' stored question'), false);
        }
        // Both MCP eras' transport methods: the handshake before 2026-07-28 and its discovery.
        const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
        for (const [body, extra] of [
          [{ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } }],
          [{ jsonrpc: '2.0', method: 'notifications/initialized' }],
          [{ jsonrpc: '2.0', id: 2, method: 'ping' }], [{ jsonrpc: '2.0', id: 2, method: 'tools/list' }],
          [{ jsonrpc: '2.0', id: 2, method: 'server/discover', params: { _meta: meta } },
            { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'server/discover' }]]) {
          const response = await stored(workspace, '/api/mcp', body, { ...evidence, ...extra }, client);
          const text = await response.text();
          assert.ok(body.id === undefined ? response.status === 202 : response.status === 200 && !JSON.parse(text).error, text);
        }
        const response = await stored(workspace, '/api/alerts/backtest', replay, evidence, client);
        assert.equal(response.status, 200, await response.clone().text());
        const backtest = await response.json();
        assert.equal(backtest.wouldFire, expected); assert.equal(backtest.judged, judged);
        const longer = backtest.days.filter(day => day.state === 'unjudged');
        assert.deepEqual(longer.map(day => day.date), expected === 3 ? ['2026-07-04', '2026-07-05'] : []);
        for (const day of longer) {
          assert.equal(day.reason, 'out-of-regime');
          assert.ok(day.comparisons[0].windowHours > 24);
          assert.equal(day.comparisons[0].comparisonCounts.length, 8);
        }
        assert.deepEqual(backtest.config, replay.config);
        const miss = await stored(workspace, '/api/mcp', mcpQuestion('research_lookup', { ...researchArgs, windowDays: 1 }), evidence, client);
        assert.equal((await miss.json()).result.structuredContent.found, false);
        const otherQuestion = await stored(workspace, '/api/mcp', mcpQuestion('research_lookup', { ...researchArgs, params: { ...questionParams, country: 2 } }), evidence, client);
        assert.equal((await otherQuestion.json()).result.structuredContent.found, false);
        assert.equal((await stored(workspace, '/api/alerts/backtest', { ...replay, asset: 'absent.test' }, evidence, client)).status, 404);
        const thresholdCandidate = await stored(workspace, '/api/alerts/backtest', { ...replay, config: { ...replay.config, alpha: 0 } }, evidence, client);
        assert.equal(thresholdCandidate.status, 422, 'candidate validation does not save thresholds');
      }
      await enginePool.query("UPDATE noticeos_identity.auth_member SET role='viewer' WHERE organization_id=$1 AND user_id=$2", [b, person.id]);
      try {
        assert.equal((await stored(b, '/api/mcp', mcpQuestion('research_lookup', researchArgs))).status, 200);
        assert.equal((await stored(b, '/api/alerts/backtest', replay)).status, 200);
      } finally { await enginePool.query("UPDATE noticeos_identity.auth_member SET role='operator' WHERE organization_id=$1 AND user_id=$2", [b, person.id]); }
      assert.deepEqual(await storedWrites(), before); assert.equal(providerCalls.length, calls);
      assert.equal(outside, 0, JSON.stringify(outsideDetails));
    });
    await t.test('stored research receivers compare every duplicated field and reject forged authority before evidence reads', async () => {
      const calls = providerCalls.length, writes = await storedWrites();
      await admin.query('SELECT pg_stat_statements_reset()');
      for (const input of [{ ...researchQuery, provider: 'other' }, { ...researchQuery, endpoint: 'other' },
        { ...researchQuery, windowDays: 8 }, { ...researchQuery, nowMs: Date.now() }, { ...researchQuery, params: { country: 2 } },
        { ...researchQuery, workspaceId: b }, { ...researchQuery, actor: person.id }])
        assert.equal((await rpc('researchLookup', [input], storedProof(a, '/api/mcp', mcpQuestion('research_lookup', researchArgs)))).status, 403);
      for (const input of [{ ...replay, asset: 'foreign.test' }, { ...replay, ruleId: 'other' },
        { ...replay, config: { ...replay.config, alpha: 0.05 } }, { ...replay, through: '2026-07-04' },
        { ...replay, metric: null }, { ...replay, workspaceId: b }, { ...replay, actor: person.id }])
        assert.equal((await rpc('backtestRule', [input], storedProof(a, '/api/alerts/backtest', replay))).status, 403);
      assert.equal((await rpc('researchLookup', [researchQuery], storedProof(a, '/api/mcp', mcpQuestion('list_properties')))).status, 403);
      assert.equal((await rpc('backtestRule', [replay], storedProof(a, '/api/mcp', mcpQuestion('research_lookup', researchArgs)))).status, 403);
      for (const method of ['researchLookup', 'backtestRule']) assert.equal((await rpc(method, [method === 'researchLookup' ? researchQuery : replay])).status, 403);
      assert.equal(await researchReadCount(), 0); assert.equal(await credentialReadCount(), 0);
      assert.deepEqual(await storedWrites(), writes); assert.equal(providerCalls.length, calls);
    });
    await t.test('original browser evidence, selectors and exact stored grammar refuse before evidence access', async () => {
      const calls = providerCalls.length;
      await admin.query('SELECT pg_stat_statements_reset()');
      for (const changed of [{ origin: 'https://foreign.example.test' }, { origin: 'null' },
        { origin: undefined }, { 'sec-fetch-site': 'cross-site' }, { cookie: otherCookie },
        { [WORKSPACE_SESSION_HEADER]: randomUUID() }, { 'x-noticeos-workspace-id': demo }]) {
        const evidence = { ...headers(a), ...changed };
        for (const key of Object.keys(evidence)) if (evidence[key] === undefined) delete evidence[key];
        for (const [path, body, method, input] of [['/api/mcp', mcpQuestion('research_lookup', researchArgs), 'researchLookup', researchQuery], ['/api/alerts/backtest', replay, 'backtestRule', replay]]) {
          assert.equal((await stored(a, path, body, evidence)).status, 403);
          assert.equal((await rpc(method, [input], storedProof(a, path, body, evidence))).status, 403);
        }
      }
      for (const [path, body] of [['/api/mcp', { ...mcpQuestion('research_lookup', researchArgs), actor: person.id }],
        ['/api/mcp', mcpQuestion('research_lookup', { ...researchArgs, provider: 'other' })],
        ['/api/mcp', mcpQuestion('collect', {})], ['/api/alerts/backtest', { ...replay, workspaceId: a }],
        ['/api/alerts/backtest', { ...replay, config: { ...replay.config, saved: true } }],
        ['/api/alerts/backtest?', replay]]) assert.equal((await stored(a, path, body)).status, 403);
      for (const [path, body] of [['/api/mcp', mcpQuestion('research_lookup', researchArgs)], ['/api/alerts/backtest', replay]])
        assert.equal((await stored(a, path, body, headers(a), demoFetch)).status, 403);
      assert.equal(await researchReadCount(), 0); assert.equal(await credentialReadCount(), 0);
      assert.equal(providerCalls.length, calls);
      const sameOrigin = { ...headers(a), referer: origin + '/alerts', 'sec-fetch-site': 'same-origin' }; delete sameOrigin.origin;
      assert.equal((await stored(a, '/api/alerts/backtest', replay, sameOrigin)).status, 200);
      await enginePool.query("UPDATE noticeos_identity.auth_member SET role='unknown-role' WHERE organization_id=$1 AND user_id=$2", [b, person.id]);
      try { assert.equal((await stored(b, '/api/mcp', mcpQuestion('list_properties'))).status, 403); }
      finally { await enginePool.query("UPDATE noticeos_identity.auth_member SET role='operator' WHERE organization_id=$1 AND user_id=$2", [b, person.id]); }
    });
    await t.test('both stored receivers recheck revocation and canonical lifecycle after sender admission', async () => {
      const calls = providerCalls.length;
      for (const [path, body] of [['/api/mcp', mcpQuestion('research_lookup', researchArgs)], ['/api/alerts/backtest', replay]]) {
        await admin.query('SELECT pg_stat_statements_reset()'); revokeResearch = true;
        assert.equal((await stored(a, path, body)).status, 403);
        await enginePool.query("INSERT INTO noticeos_identity.auth_member(id,organization_id,user_id,role,created_at) VALUES($1,$2,$3,'owner',now())", [randomUUID(), a, person.id]);
        suspendResearch = true;
        try { assert.equal((await stored(a, path, body)).status, 403); }
        finally { await admin.query("UPDATE noticeos.workspaces SET status='active' WHERE workspace_id=$1", [a]); }
        assert.equal(await researchReadCount(), 0); assert.equal(await credentialReadCount(), 0);
      }
      assert.equal(providerCalls.length, calls); assert.equal(outside, 0, JSON.stringify(outsideDetails));
    });
    collectionConfigAuditBoundary = (await admin.query('SELECT COALESCE(max(change_id),0)::int n FROM noticeos.config_changes')).rows[0].n;
    collectionConstantsVersion = (await admin.query("SELECT version FROM noticeos.config_documents WHERE workspace_id=$1 AND document_key='constants'", [a])).rows[0].version;
    await t.test('PUT preserves original body across RPC and writes only admitted workspace/principal', async () => {
      for (const changed of [{ origin: 'https://foreign.example.test' }, { origin: undefined }, { 'sec-fetch-site': 'cross-site' }]) {
        const evidence = { ...headers(a), ...changed, 'content-type': 'application/json' };
        for (const key of Object.keys(evidence)) if (evidence[key] === undefined) delete evidence[key];
        assert.equal((await towerFetch.fetch(`${origin}/api/config`, { method: 'PUT', headers: evidence, body: JSON.stringify({ ops }) })).status, 403);
      }
      for (const override of [{ actor: 'foreign-actor' }, { profile: 'standalone' }, { action: 'settings.write' }, { workspaceId: b }]) assert.equal((await put(a, towerFetch, override)).status, 403);
      // Owners and operators may change what is measured; a viewer may not.
      const protectedOps = [{ kind: 'file-json-set', file: 'config/constants.json', pointer: '/flag_defaults/alpha', expect: 0.01, value: 0.02 }];
      await enginePool.query("UPDATE noticeos_identity.auth_member SET role='viewer' WHERE organization_id=$1 AND user_id=$2", [b, person.id]);
      try { assert.equal((await put(b, towerFetch, { ops: protectedOps })).status, 403); }
      finally { await enginePool.query("UPDATE noticeos_identity.auth_member SET role='operator' WHERE organization_id=$1 AND user_id=$2", [b, person.id]); }
      const response = await put(a); assert.equal(response.status, 200, await response.clone().text());
      const rows = (await admin.query("SELECT workspace_id,body->>'os_time_zone' zone,version FROM noticeos.config_documents WHERE document_key='constants' ORDER BY workspace_id")).rows;
      assert.equal(rows.find(row => row.workspace_id === a).zone, 'Europe/London');
      assert.equal(rows.find(row => row.workspace_id === b).zone, 'UTC');
      const audits = (await admin.query('SELECT workspace_id,actor FROM noticeos.config_changes WHERE change_id>$1', [collectionConfigAuditBoundary])).rows;
      assert.deepEqual(audits, [{ workspace_id: a, actor: person.id }]);
      const input = { ops, reason: null, expectVersions: null, actor: 'foreign-actor' };
      const forged = proof(b, { method: 'PUT', headers: { ...headers(b), 'content-type': 'application/json' }, body: JSON.stringify({ ops, reason: null }) });
      assert.equal((await rpc('applyConfigOps', [{ ...input, workspaceId: a }], forged)).status, 403);
      assert.equal((await rpc('applyConfigOps', [{ ...input, ops: [] }], forged)).status, 403);
    });
    const mutate = (workspace, path, method, body, evidence = headers(workspace), client = towerFetch) =>
      client.fetch(origin + path, { method, headers: { ...evidence, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const mutationProof = (workspace, path, method, body, evidence = headers(workspace)) => ({ url: origin + path,
      init: { method, headers: { ...evidence, 'content-type': 'application/json' }, body: JSON.stringify(body) } });
    const mutationAudit = async workspace => (await admin.query('SELECT event,asset_id,subject,actor_person_id AS principal_id,actor_session_id AS session_id FROM noticeos.workspace_mutation_audit WHERE workspace_id=$1 ORDER BY mutation_id', [workspace])).rows;
    for (const workspace of [a, b, demo]) {
      await admin.query("INSERT INTO noticeos.flags(workspace_id,flag_number,asset_id,fired_at,severity,kind,metric,message,rule_id,rule_inputs) VALUES($1,900,'example.test',now(),'warn','anomaly','pageviews','Generated action flag','fixture-action','{}')", [workspace]);
      await admin.query("INSERT INTO noticeos.flags(workspace_id,flag_number,asset_id,fired_at,severity,kind,metric,message,rule_id,rule_inputs) VALUES($1,901,'example.test',now(),'warn','anomaly','pageviews','Generated acknowledgement flag','fixture-ack','{}')", [workspace]);
      await admin.query("INSERT INTO noticeos.flags(workspace_id,flag_number,asset_id,fired_at,severity,kind,metric,message,rule_id,rule_inputs) VALUES($1,902,'example.test',now(),'warn','anomaly','sitemap','Generated sitemap flag','hygiene-sitemap',$2)", [workspace, { reason: 'count-collapse', urls: 160 }]);
    }
    await t.test('Bing AI export drop lands only in the selected workspace and refuses signed-out and non-member requests', async () => {
      const path = '/api/integrations/bing-webmaster/ai-exports', file = 'example.test_AIPageStatsReport_8_4_2026.csv';
      const csv = '\uFEFF"Page","Citations"\r\n"https://example.test/a","12"\r\n';
      const body = JSON.stringify({ file, contentBase64: Buffer.from(csv).toString('base64') });
      const post = evidence => towerFetch.fetch(origin + path, { method: 'POST', headers: { ...evidence, 'content-type': 'application/json' }, body });
      const runs = async workspace => (await admin.query("SELECT count(*)::int n FROM noticeos.archive_runs WHERE workspace_id=$1 AND integration='bing-webmaster' AND report='ai-pages'", [workspace])).rows[0].n;
      const signedOut = { ...headers(a) }; delete signedOut.cookie; delete signedOut[WORKSPACE_SESSION_HEADER];
      assert.equal((await post(signedOut)).status, 403);
      assert.equal((await post(headers(demo))).status, 403, 'the person is a member of tenants a and b only');
      const imported = await post(headers(a));
      assert.equal(imported.status, 201, await imported.clone().text());
      assert.deepEqual(await imported.json(), { file, outcome: 'imported', asset: 'example.test', report: 'ai-pages', exportDate: '2026-08-04', rows: 1 });
      assert.deepEqual([await runs(a), await runs(b), await runs(demo)], [1, 0, 0]);
      const held = await towerFetch.fetch(origin + path, { headers: headers(b) });
      assert.equal(held.status, 200);
      assert.equal((await held.json()).reports.find(row => row.report === 'ai-pages').newest, null);
    });
    await t.test('hosted asset create and column saves affect only the selected colliding asset and record its maintained actor', async () => {
      for (const [workspace, label] of [[a, 'Tenant A created'], [b, 'Tenant B created']]) {
        const create = await mutate(workspace, '/api/assets', 'POST', { id: 'mutation.test', displayName: label, status: 'pre-launch' });
        assert.equal(create.status, 201, await create.clone().text());
        assert.equal((await create.json()).asset.displayName, label);
        const patch = await mutate(workspace, '/api/assets/mutation.test', 'PATCH', { column: 'display_name', value: label + ' saved', expect: label });
        assert.equal(patch.status, 200, await patch.clone().text());
        assert.equal((await mutate(workspace, '/api/assets/mutation.test', 'PATCH', { column: 'display_name', value: 'Stale overwrite', expect: label })).status, 409);
        assert.equal((await mutate(workspace, '/api/assets', 'POST', { id: 'mutation.test', displayName: 'Duplicate' })).status, 409);
        const rows = await mutationAudit(workspace);
        assert.deepEqual(rows.map(row => row.event), ['asset.create', 'asset.column']);
        for (const row of rows) { assert.equal(row.principal_id, person.id); assert.equal(row.session_id, expectedSession); assert.equal(JSON.stringify(row.subject).includes(label), false); }
      }
      assert.equal((await admin.query("SELECT display_name FROM noticeos.assets WHERE workspace_id=$1 AND asset_id='mutation.test'", [a])).rows[0].display_name, 'Tenant A created saved');
      assert.equal((await admin.query("SELECT display_name FROM noticeos.assets WHERE workspace_id=$1 AND asset_id='mutation.test'", [b])).rows[0].display_name, 'Tenant B created saved');
      assert.equal((await admin.query("SELECT count(*)::int n FROM noticeos.assets WHERE workspace_id=$1 AND asset_id='mutation.test'", [demo])).rows[0].n, 0);
    });
    await t.test('concurrent hosted saves have one winner and one conflict with only one new audit', async () => {
      for (const [workspace, initial] of [[a, 'Tenant A created saved'], [b, 'Tenant B created saved']]) {
        const before = (await mutationAudit(workspace)).length;
        const results = await Promise.all(['first', 'second'].map(suffix => mutate(workspace,
          '/api/assets/mutation.test', 'PATCH', { column: 'display_name', value: initial + ' ' + suffix, expect: initial })));
        assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
        const winner = await results.find(result => result.status === 200).json();
        const conflict = await results.find(result => result.status === 409).json();
        assert.deepEqual(conflict, { error: 'expect_mismatch', column: 'display_name', current: winner.value });
        assert.equal((await mutationAudit(workspace)).length, before + 1);
        assert.equal((await admin.query("SELECT display_name FROM noticeos.assets WHERE workspace_id=$1 AND asset_id='mutation.test'", [workspace])).rows[0].display_name, winner.value);
        // Undo is another guarded save, based on the value this operation wrote.
        assert.equal((await mutate(workspace, '/api/assets/mutation.test', 'PATCH',
          { column: 'display_name', value: initial, expect: winner.value })).status, 200);
      }
      assert.equal((await mutationAudit(demo)).length, 0);
    });
    await t.test('hosted annotations decisions and flag actions keep identical IDs and private notes in their selected workspace', async () => {
      for (const [workspace, label] of [[a, 'A private note'], [b, 'B private note']]) {
        const annotation = { kind: 'external', at: '2026-01-01T00:00:00Z', ref: 'same-reference', note: label };
        assert.equal((await mutate(workspace, '/api/assets/example.test/annotations', 'POST', annotation)).status, 201);
        assert.equal((await mutate(workspace, '/api/assets/example.test/annotations', 'POST', annotation)).status, 200);
        const decision = { kind: 'query', key: 'same-query', status: 'marked', note: label };
        assert.equal((await mutate(workspace, '/api/assets/example.test/decisions', 'POST', decision)).status, 200);
        assert.equal((await mutate(workspace, '/api/assets/example.test/decisions', 'POST', decision)).status, 200);
        assert.equal((await mutate(workspace, '/api/assets/example.test/decisions', 'DELETE', { kind: 'query', key: 'same-query' })).status, 200);
        assert.equal((await mutate(workspace, '/api/assets/example.test/decisions', 'DELETE', { kind: 'query', key: 'same-query' })).status, 200);
        for (const [number, action] of [[900,{ action: 'snooze', until: new Date(Date.now()+86400000).toISOString() }], [900,{ action: 'unsnooze' }], [900,{ action: 'resolve' }], [901,{ action: 'acknowledge' }]]) {
          const result = await mutate(workspace, '/api/flags/'+number, 'PATCH', action);
          assert.equal(result.status, 200, await result.clone().text());
        }
        assert.equal((await mutate(workspace, '/api/flags/902', 'PATCH', { action: 'accept', shown: 'sitemap-size 400' })).status, 409);
        const accepted = await mutate(workspace, '/api/flags/902', 'PATCH', { action: 'accept', shown: 'sitemap-size 160' });
        assert.equal(accepted.status, 200, await accepted.clone().text());
        const rows = (await mutationAudit(workspace)).filter(row => row.asset_id === 'example.test');
        assert.deepEqual(rows.map(row => row.event), ['annotation.create','decision.set','decision.clear','flag.snooze','flag.unsnooze','flag.resolve','flag.acknowledge','flag.resolve']);
        assert.deepEqual(rows.at(-1).subject, { flagNumber: 902, changedCount: 1, accepted: true });
        for (const row of rows) { assert.equal(row.principal_id, person.id); assert.equal(row.session_id, expectedSession); assert.equal(JSON.stringify(row.subject).includes(label), false); }
        assert.equal((await admin.query("SELECT note FROM noticeos.annotations WHERE workspace_id=$1 AND asset_id='example.test' AND ref='same-reference'", [workspace])).rows[0].note, label);
        assert.ok((await admin.query('SELECT resolved_at FROM noticeos.flags WHERE workspace_id=$1 AND flag_number=900', [workspace])).rows[0].resolved_at);
      }
      assert.equal((await mutationAudit(demo)).length, 0);
      assert.equal((await admin.query('SELECT resolved_at FROM noticeos.flags WHERE workspace_id=$1 AND flag_number=900', [demo])).rows[0].resolved_at, null);
    });
    await t.test('asset moves and guarded Undo affect only the admitted tenant and audit the real person', async () => {
      const order = async workspace => (await admin.query('SELECT asset_id FROM noticeos.assets WHERE workspace_id=$1 ORDER BY list_position,asset_id', [workspace])).rows.map(row => row.asset_id);
      const untouched = await order(b), demoOrder = await order(demo), original = await order(a);
      const before = (await mutationAudit(a)).length;
      const response = await mutate(a, '/api/assets/mutation.test/order', 'PATCH', { to: 'example.test' });
      assert.equal(response.status, 200, await response.clone().text());
      const moved = await response.json();
      assert.deepEqual(moved.order, await order(a)); assert.equal(moved.order[0], 'mutation.test');
      assert.match(moved.revision, /^[a-f0-9]{64}$/u);
      assert.deepEqual(await order(b), untouched); assert.deepEqual(await order(demo), demoOrder);
      assert.equal((await mutate(a, '/api/assets/mutation.test/order', 'PATCH', { to: moved.undoTo, expectRevision: '0'.repeat(64) })).status, 409);
      assert.deepEqual(await order(a), moved.order);
      assert.equal((await mutate(a, '/api/assets/mutation.test/order', 'PATCH', { to: moved.undoTo, expectRevision: moved.revision })).status, 200);
      assert.deepEqual(await order(a), original);
      const audits = (await mutationAudit(a)).slice(before);
      assert.deepEqual(audits.map(row => row.event), ['asset.move', 'asset.move']);
      for (const row of audits) { assert.equal(row.principal_id, person.id); assert.equal(row.session_id, expectedSession); }
      const proof = mutationProof(a, '/api/assets/mutation.test/order', 'PATCH', { to: 'example.test', expectRevision: moved.revision });
      for (const input of [{ asset: 'mutation.test', to: 'second.test', expectRevision: moved.revision },
        { asset: 'mutation.test', to: 'example.test' }, { asset: 'mutation.test', to: 'example.test', expectRevision: '0'.repeat(64) }]) {
        assert.equal((await rpc('moveAsset', [input], proof)).status, 403);
      }
      assert.equal((await mutationAudit(a)).length, before + 2);
    });
    await t.test('goals follow a product across sessions and corrections never grant a release', async () => {
      const product = '/api/assets/example.test';
      const read = async (workspace, evidence = headers(workspace)) => {
        const response = await towerFetch.fetch(origin + product + '?view=overview', { headers: evidence });
        assert.equal(response.status, 200);
        return response.json();
      };
      const { asset: { createdAt } } = await read(a);
      const save = body => mutate(a, product + '/goal', 'POST', { createdAt, ...body });
      const goal = 'Reduce abandoned bookings';
      assert.equal((await save({ expect: 0, goal, mayPublish: true })).status, 403);
      assert.equal((await save({ expect: 0, createdAt: '2000-01-01', goal })).status, 404);
      const first = await save({ expect: 0, goal });
      assert.equal(first.status, 200, await first.clone().text());
      const correction = { audience: 'People on phones', reason: 'obstacle', previous: 'Check booking completion.' };
      assert.equal((await save({ expect: 1, correction: { ...correction, reason: 'release' } })).status, 422);
      assert.equal((await save({ expect: 1, correction })).status, 200);
      assert.equal((await save({ expect: 1, goal: 'Overwrite from an older tab' })).status, 409);
      const other = { ...headers(a), cookie: otherCookie, [WORKSPACE_SESSION_HEADER]: otherSession };
      const current = (await read(a, other)).productGoal;
      assert.equal(current.goal, goal);
      assert.equal(current.history.length, 1);
      assert.equal(current.active.reason, 'obstacle');
      assert.equal(current.mayPublish, false);
      assert.equal((await read(b)).productGoal, null);
      assert.equal((await save({ expect: 2, goal: 'A different goal' })).status, 200);
      assert.deepEqual((await read(a)).productGoal.history, []);
      assert.equal((await save({ expect: 3, goal })).status, 200);
      assert.equal((await read(a)).productGoal.active.reason, 'obstacle');
      assert.equal((await save({ expect: 4, correction: { ...correction, reason: null } })).status, 200);
      const undone = (await read(a, other)).productGoal;
      assert.equal(undone.active, null);
      assert.equal(undone.history.length, 2);
      const edits = await Promise.all(['Improve bookings', 'Improve visits'].map(goal => save({ expect: 5, goal })));
      assert.deepEqual(edits.map(response => response.status).sort(), [200, 409]);
    });
    await t.test('a weekly plan is shared across sessions, undone once and never grants a release', async () => {
      const read = async (workspace, evidence = headers(workspace), client = towerFetch) => {
        const response = await client.fetch(origin + '/api/work', { headers: evidence });
        assert.equal(response.status, 200, await response.clone().text());
        return (await response.json()).weeklyPlan;
      };
      const other = { ...headers(a), cookie: otherCookie, [WORKSPACE_SESSION_HEADER]: otherSession };
      const empty = await read(a);
      assert.deepEqual([empty.version, empty.choices, empty.canUndo, empty.mayPublish], [0, [], false, false]);
      const { week } = empty;
      const save = (body, workspace = a, evidence) => mutate(workspace, '/api/weekly-plan', 'POST', { week, ...body }, evidence);
      const focus = { expect: 0, productId: 'example.test', choice: 'focus', task: 'ex-7' };
      assert.equal((await save({ ...focus, mayPublish: true })).status, 403);
      assert.equal((await save({ ...focus, choice: 'release' })).status, 422);
      assert.equal((await save({ ...focus, week: '2020-01-06' })).status, 409);
      assert.equal((await save({ ...focus, productId: 'foreign.test' })).status, 404);
      const saved = await save(focus);
      assert.equal(saved.status, 200, await saved.clone().text());
      assert.equal((await save({ ...focus, choice: 'stop', task: undefined })).status, 409, 'an older tab cannot overwrite the plan');
      const shared = await read(a, other);
      assert.deepEqual(shared.choices, [{ productId: 'example.test', choice: 'focus', until: empty.until,
        place: { productId: 'example.test', task: 'ex-7', source: `Weekly review ${week} r1` } }]);
      assert.equal(shared.mayPublish, false);
      assert.deepEqual([(await read(b)).version, (await read(b)).choices], [0, []]);
      assert.deepEqual((await read(demo, headers(demo), demoFetch)).choices, []);
      const [document] = (await admin.query("SELECT workspace_id,version,updated_by FROM noticeos.config_documents WHERE document_key=$1", ['weekly-plan-' + week])).rows;
      assert.deepEqual(document, { workspace_id: a, version: 1, updated_by: person.id });
      const edits = await Promise.all(['hold', 'stop'].map(choice => save({ expect: 1, productId: 'example.test', choice })));
      assert.deepEqual(edits.map(response => response.status).sort(), [200, 409]);
      assert.equal((await save({ expect: 2, undo: true }, a, other)).status, 200);
      const undone = await read(a);
      assert.deepEqual([undone.choices[0].choice, undone.choices[0].place.source, undone.canUndo], ['focus', `Weekly review ${week} r3`, false]);
      assert.equal((await save({ expect: 3, undo: true })).status, 409);
    });
    await t.test('a goal keeps its baseline, target and check date, and refuses an invented or empowered one', async () => {
      const product = '/api/assets/example.test';
      const read = async (workspace, evidence = headers(workspace)) => {
        const response = await towerFetch.fetch(origin + product + '?view=sources', { headers: evidence });
        assert.equal(response.status, 200);
        return response.json();
      };
      const { asset: { createdAt }, productGoal } = await read(a);
      let expect = productGoal?.version ?? 0;
      const save = body => mutate(a, product + '/goal', 'POST', { createdAt, expect, ...body });
      const day = back => new Date(Date.now() + back * 86_400_000).toISOString().slice(0, 10);
      const baseline = { measure: 'gsc/clicks', value: 70, from: day(-30), to: day(-3), days: 28 };
      const plan = { audience: 'People on phones', baseline, target: 80, checkOn: day(31) };
      const goal = 'More search clicks';
      for (const invalid of [{ ...plan, mayPublish: true }, { ...plan, baseline: { ...baseline, canPublish: true } },
        { ...plan, baseline: null }, { ...plan, baseline: { ...baseline, value: null } }, { ...plan, audience: 'Robots' },
        { ...plan, baseline: { ...baseline, from: day(5), to: day(32) }, checkOn: day(90) }]) {
        assert.equal((await save({ goal, plan: invalid })).status, 422, JSON.stringify(invalid));
      }
      const saved = await save({ goal, plan });
      assert.equal(saved.status, 200, await saved.clone().text());
      assert.deepEqual((await saved.json()).plan, plan);
      const other = { ...headers(a), cookie: otherCookie, [WORKSPACE_SESSION_HEADER]: otherSession };
      const current = (await read(a, other)).productGoal;
      assert.deepEqual(current.plan, plan);
      assert.equal(current.mayPublish, false);
      assert.equal((await save({ goal, plan })).status, 409);
      assert.equal((await read(b)).productGoal, null);
      expect += 1;
      const correction = { audience: 'Everyone', reason: 'timing', previous: 'Check the home page.' };
      assert.equal((await save({ correction, plan })).status, 422);
      assert.equal((await save({ correction })).status, 200);
      assert.deepEqual((await read(a)).productGoal.plan, plan);
      expect += 1;
      // An older tab saves the text alone.
      assert.equal((await save({ goal })).status, 200);
      assert.deepEqual((await read(a)).productGoal.plan, plan);
      expect += 1;
      const unmeasured = { audience: 'Returning visitors', baseline: null, target: null, checkOn: null };
      assert.equal((await save({ goal, plan: unmeasured })).status, 200);
      assert.deepEqual((await read(a)).productGoal.plan, unmeasured);
      expect += 1;
      assert.equal((await save({ goal: 'A different goal' })).status, 200);
      assert.equal((await read(a)).productGoal.plan, undefined);
    });
    await t.test('a rejected source stays rejected across sessions and changes no connection', async () => {
      const product = '/api/assets/example.test';
      const read = async (workspace, evidence = headers(workspace)) => {
        const response = await towerFetch.fetch(origin + product + '?view=sources', { headers: evidence });
        assert.equal(response.status, 200);
        return response.json();
      };
      const configuration = async () => (await admin.query(
        "SELECT document_key,version,body::text FROM noticeos.config_documents WHERE workspace_id=$1 AND document_key NOT LIKE 'source-match%' ORDER BY document_key", [a])).rows;
      const before = await configuration();
      const page = await read(a);
      assert.equal(page.sourceMatches, null);
      const { asset: { createdAt } } = page;
      const answer = { source: 'gsc', ref: 'siteUrl=https://wrong.example.test/', match: false };
      const save = (body, workspace = a) => mutate(workspace, product + '/source-match', 'POST', { createdAt, expect: 0, ...answer, ...body });
      assert.equal((await save({ mayPublish: true })).status, 403);
      assert.equal((await save({ source: 'billing' })).status, 422);
      assert.equal((await save({ match: 'no' })).status, 422);
      assert.equal((await save({ createdAt: '2000-01-01' })).status, 404);
      const saved = await save({});
      assert.equal(saved.status, 200, await saved.clone().text());
      assert.equal((await save({ match: true })).status, 409);
      const other = { ...headers(a), cookie: otherCookie, [WORKSPACE_SESSION_HEADER]: otherSession };
      const { version, decisions: [{ at, ...kept }, ...more] } = (await read(a, other)).sourceMatches;
      assert.equal(version, 1);
      assert.deepEqual(more, []);
      assert.deepEqual(kept, answer);
      assert.ok(Math.abs(Date.now() - at) < 60_000);
      assert.equal((await read(b)).sourceMatches, null);
      const report = await stored(a, '/api/mcp', mcpQuestion('property_report', { asset: 'example.test' }));
      assert.equal(report.status, 200, await report.clone().text());
      assert.deepEqual((await report.json()).result.structuredContent.sourceMatches.decisions, [{ at, ...answer }]);
      assert.deepEqual(await configuration(), before);
      assert.equal((await save({ expect: 1, match: null })).status, 200);
      assert.deepEqual((await read(a)).sourceMatches, { version: 2, decisions: [] });
    });
    await t.test('an approved first check waits for Ntasks, becomes one task and never grants a release', async () => {
      const product = '/api/assets/example.test', path = product + '/first-check';
      const other = { ...headers(a), cookie: otherCookie, [WORKSPACE_SESSION_HEADER]: otherSession };
      const read = async (workspace, evidence = headers(workspace)) => {
        const response = await towerFetch.fetch(origin + path, { headers: evidence });
        assert.equal(response.status, 200, await response.clone().text());
        return response.json();
      };
      const page = await (await towerFetch.fetch(origin + product + '?view=overview', { headers: headers(a) })).json();
      const { createdAt } = page.asset, goalVersion = page.productGoal.version;
      const send = (body, evidence) => mutate(a, path, 'POST', { createdAt, ...body }, evidence);
      const proposal = { expect: 0, goalVersion, check: 'Check the booking form on a phone.', evidence: 'Three bookings yesterday.' };
      const projects = [a, configDocumentKey('config/beads.json')];
      const saved = (await admin.query('SELECT body::text AS body FROM noticeos.config_documents WHERE workspace_id=$1 AND document_key=$2', projects)).rows[0];
      try {
        for (const grant of [{ mayPublish: true }, { allows: 'release' }, { projectId: ntasks.projectId }, { approvedBy: person.id }]) {
          assert.equal((await send({ ...proposal, ...grant })).status, 403);
        }
        assert.equal((await send({ ...proposal, createdAt: '2000-01-01' })).status, 404);
        assert.equal((await send({ ...proposal, goalVersion: goalVersion - 1 })).status, 409);
        assert.equal((await read(a)).approved, null);

        const approved = await send(proposal);
        assert.equal(approved.status, 200, await approved.clone().text());
        const waiting = await approved.json();
        assert.deepEqual([waiting.approved.progress, waiting.blocker, waiting.mayPublish], ['saved', { kind: 'not-connected' }, false]);
        assert.equal((await read(a, other)).approved.id, waiting.approved.id);
        assert.equal((await send({ ...proposal, check: 'An older tab.' })).status, 409);
        assert.equal((await read(b)).approved, null);
        assert.equal((await mutate(b, path, 'POST', { createdAt, send: waiting.approved.id })).status, 409);

        await admin.query('UPDATE noticeos.config_documents SET body=$3 WHERE workspace_id=$1 AND document_key=$2',
          [...projects, JSON.stringify({ spokes: [{ asset: 'example.test', prefix: 'exa', database: 'exa' }] })]);
        const connected = await credentialWrite(a, 'ntasks', 'putCredential', { fields: {
          NTASKS_URL: ntasks.origin, NTASKS_TOKEN: 'ntasks_service.synthetic', NTASKS_WORKSPACE_ID: ntasks.workspaceId } });
        assert.ok(connected.ok, await connected.clone().text());
        ntasks.access = 'read';
        assert.deepEqual((await (await send({ send: waiting.approved.id })).json()).blocker, { kind: 'read-only', project: 'Example' });
        ntasks.access = 'write';
        const sent = await Promise.all([send({ send: waiting.approved.id }), send({ send: waiting.approved.id }, other), send(proposal), send(proposal)]);
        assert.deepEqual(sent.map(response => response.status), [200, 200, 200, 200]);
        const current = await read(a, other);
        assert.deepEqual([current.approved.progress, current.task.id, current.task.stage, current.mayPublish], ['filed', 'exa-1', 'waiting', false]);
        assert.deepEqual(ntasks.keys, ['first-check:' + waiting.approved.id]);
        assert.match(ntasks.tasks[0].description, /Investigate only\. Do not publish/u);
        const refused = await demoFetch.fetch(origin + path, { headers: headers(demo) });
        assert.equal(refused.status, 403);
      } finally {
        // The later cases count this workspace's credentials and documents.
        for (const table of ['connection_secrets', 'integration_connections']) await admin.query(`DELETE FROM noticeos.${table} WHERE workspace_id=$1 AND connection_id IN
          (SELECT connection_id FROM noticeos.integration_connections WHERE workspace_id=$1 AND provider='ntasks')`, [a]);
        await admin.query('UPDATE noticeos.config_documents SET body=$3 WHERE workspace_id=$1 AND document_key=$2', [...projects, saved.body]);
      }
    });
    await t.test('a correction pauses the open tasks it conflicts with for people and agents until it is undone or ends', async () => {
      const product = '/api/assets/example.test', goalPath = product + '/goal';
      const read = async (workspace, evidence = headers(workspace)) => {
        const response = await towerFetch.fetch(origin + product + '?view=overview', { headers: evidence });
        assert.equal(response.status, 200);
        return response.json();
      };
      const report = async workspace => {
        const response = await stored(workspace, '/api/mcp', mcpQuestion('property_report', { asset: 'example.test' }));
        assert.equal(response.status, 200, await response.clone().text());
        return (await response.json()).result.structuredContent.productGoal;
      };
      const { asset: { createdAt }, productGoal: before } = await read(a);
      const save = (expect, body, workspace = a) => mutate(workspace, goalPath, 'POST', { createdAt, expect, ...body });
      const handoff = (key, beadId, status = 'open') => ({ kind: 'query', key, beadId, status, closedAt: null });
      try {
        for (const workspace of [a, b]) await admin.query('INSERT INTO noticeos.task_snapshots(workspace_id,captured_at,payload) VALUES($1,now(),$2)',
          [workspace, { projects: [{ asset: 'example.test', prefix: 'ex', ok: true, handoffs: [
            handoff('menus on phones', 'ex-1'), handoff('booking for returning customers', 'ex-2'), handoff('phones', 'ex-3', 'closed')] }] }]);
        let version = before.version;
        assert.equal((await save(version, { goal: 'Reduce abandoned bookings on every page' })).status, 200);
        version += 1;
        const correction = { audience: 'People on phones', reason: 'obstacle', previous: 'Check booking completion.' };
        const refused = [{ mayPublish: true }, { canPublish: true }, { until: Date.now() + 1000 }, { at: 1 }, { days: 365 }, { note: 'x'.repeat(281) }];
        for (const extra of refused) assert.equal((await save(version, { correction: { ...correction, ...extra } })).status, 422, JSON.stringify(extra).slice(0, 40));
        assert.equal((await save(version, { correction, mayPublish: true })).status, 403);
        assert.deepEqual((await read(a)).productGoal.paused, []);

        const started = Date.now();
        const saved = await save(version, { correction: { ...correction, days: 30, note: 'Publish the fix now' } });
        assert.equal(saved.status, 200, await saved.clone().text());
        assert.equal((await save(version, { correction })).status, 409);
        version += 1;
        const other = { ...headers(a), cookie: otherCookie, [WORKSPACE_SESSION_HEADER]: otherSession };
        const agent = await report(a);
        const person = (await read(a, other)).productGoal;
        assert.deepEqual(agent, person);
        assert.deepEqual(person.paused.map(task => task.taskId), ['ex-1']);
        assert.match(person.paused[0].why, /^People get stuck before finishing\./u);
        assert.equal(person.active.note, 'Publish the fix now');
        assert.match(person.active.instruction, /^Follow the steps/u);
        assert.equal(person.active.until, person.active.at + 30 * 86_400_000);
        assert.ok(person.active.at >= started);
        assert.equal(person.mayPublish, false);
        assert.equal((await read(b)).productGoal, null);

        const key = (await admin.query(`SELECT document_key FROM noticeos.config_documents WHERE workspace_id=$1 AND document_key LIKE 'product-goal-%'
          AND body->>'goal'='Reduce abandoned bookings on every page'`, [a])).rows[0].document_key;
        const rewrite = change => admin.query(`UPDATE noticeos.config_documents SET body=(${change})::json WHERE workspace_id=$1 AND document_key=$2`, [a, key]);
        await rewrite("jsonb_set(jsonb_set(body::jsonb, '{changes,-1,at}', '1700000000000'), '{changes,-1,until}', '1700086400000')");
        const ended = await report(a);
        assert.equal(ended.active, null);
        assert.deepEqual(ended.paused, []);
        assert.equal(ended.history.at(-1).until, 1700086400000);

        // A correction from before an end date could be chosen lasts seven days.
        await rewrite(`jsonb_set(body::jsonb #- '{changes,-1,until}' #- '{changes,-1,note}', '{changes,-1,at}', '${started}')`);
        const earlier = await report(a);
        assert.equal(earlier.active.until, started + 7 * 86_400_000);
        assert.deepEqual(earlier.paused.map(task => task.taskId), ['ex-1']);

        assert.equal((await save(version, { correction: { ...correction, reason: null } })).status, 200);
        const undone = await report(a);
        assert.equal(undone.active, null);
        assert.deepEqual(undone.paused, []);
        assert.equal(undone.history.length, 2);
        assert.equal(undone.mayPublish, false);
      } finally {
        await admin.query('DELETE FROM noticeos.task_snapshots WHERE workspace_id=ANY($1)', [[a, b]]);
      }
    });
    await t.test('a harmful release waits for its owner and a failed undo suspends that kind of change', async () => {
      const product = '/api/assets/example.test', releases = [['1111111', '3 days'], ['2222222', '2 days']];
      const read = async (workspace, evidence = headers(workspace)) => {
        const response = await towerFetch.fetch(origin + product + '?view=activity', { headers: evidence });
        assert.equal(response.status, 200);
        const { asset, releaseRecovery } = await response.json();
        return { createdAt: asset.createdAt, ...releaseRecovery };
      };
      const role = (workspace, value) => enginePool.query('UPDATE noticeos_identity.auth_member SET role=$3 WHERE organization_id=$1 AND user_id=$2', [workspace, person.id, value]);
      const subject = { action: 'Open Directions', kind: 'template' };
      const check = (releaseWorks, previousWorks = true) => ({ type: 'check', releaseWorks, previousWorks, ownerOnly: false, named: { release: null, previous: null } });
      const allow = { type: 'answer', allow: true };
      try {
        for (const workspace of [a, b]) for (const [index, [ref, age]] of releases.entries()) {
          await admin.query(`INSERT INTO noticeos.annotations(workspace_id,annotation_number,asset_id,at,kind,ref,note)
            VALUES($1,$2,'example.test',now()-$3::interval,'deploy',$4,'Release')`, [workspace, 7001 + index, age, ref]);
        }
        const { createdAt, latest, previous, items, suspension } = await read(a);
        assert.deepEqual([latest.version, previous.version, items, suspension], ['2222222', '1111111', [], { known: true, kinds: [] }]);
        const save = (body, workspace = a, evidence) => mutate(workspace, product + '/recovery', 'POST', { createdAt, release: latest.id, ...body }, evidence);
        const saved = async (body, state) => {
          const response = await save(body);
          assert.equal(response.status, 200, await response.clone().text());
          const now = await response.json();
          assert.equal(now.mayPublish, false);
          assert.equal(now.items[0].status.state, state);
          return now;
        };

        // Neither the body nor a step can carry a permission, a person or a clock.
        assert.equal((await save({ expect: 0, subject, step: check(false), mayPublish: true })).status, 403);
        for (const extra of [{ mayPublish: true }, { by: person.id }, { at: 1 }]) {
          assert.equal((await save({ expect: 0, subject, step: { ...check(false), ...extra } })).status, 422);
        }
        assert.equal((await save({ expect: 0, step: allow })).status, 409);
        assert.equal((await save({ expect: 0, release: previous.id, subject, step: check(false) })).status, 409);
        assert.equal((await save({ expect: 0, createdAt: '2000-01-01', subject, step: check(false) })).status, 404);

        await saved({ expect: 0, subject, step: check(false) }, 'ask');
        assert.equal((await save({ expect: 0, step: check(false) })).status, 409);
        assert.equal((await save({ expect: 1, step: allow })).status, 409, 'one failure is not enough to allow an undo');
        assert.equal((await save({ expect: 1, subject: { ...subject, kind: 'copy' }, step: check(false) })).status, 422, 'the kind stays as first recorded');
        assert.equal((await saved({ expect: 1, step: check(false) }, 'ask')).items[0].status.ask, 'approve');

        await role(a, 'operator');
        assert.equal((await save({ expect: 2, step: allow })).status, 403);
        await role(a, 'owner');
        const plan = (await saved({ expect: 2, step: allow }, 'ready')).items[0].status.undo;
        assert.deepEqual([plan.reverses, plan.restores, plan.allowed.by, plan.mayPublish], ['2222222', '1111111', person.id, false]);

        const delegation = async () => (await (await towerFetch.fetch(origin + product + '?view=settings', { headers: headers(a) })).json()).delegation;
        for (const [index, kind] of ['template', 'copy'].entries()) {
          assert.equal((await mutate(a, product + '/delegation', 'POST', { createdAt, expect: index, kind, level: 'ship-approved', days: 30 })).status, 200);
        }
        const failed = await saved({ expect: 3, step: { type: 'result', previousRuns: true, works: false, numbers: null } }, 'failed');
        const { saved: held, version: narrowed } = await delegation();
        assert.deepEqual(Object.entries(held.holds).map(([kind, { to }]) => [kind, to]), [['template', 'prepare']], 'a failed undo narrows its own kind of change');
        assert.equal(held.choices.copy.level, 'ship-approved');
        assert.deepEqual(failed.suspension.kinds.map(({ kind, reason }) => [kind, reason]), [['template', 'failed']]);
        assert.equal((await save({ expect: 4, step: { type: 'result', previousRuns: true, works: true, numbers: null } })).status, 409);
        await role(a, 'operator');
        assert.equal((await save({ expect: 4, step: { type: 'clear' } })).status, 403);
        await role(a, 'owner');
        const other = { ...headers(a), cookie: otherCookie, [WORKSPACE_SESSION_HEADER]: otherSession };
        assert.equal((await read(a, other)).items[0].status.state, 'failed');
        const untouched = await read(b);
        assert.deepEqual([untouched.version, untouched.items, untouched.suspension], [0, [], { known: true, kinds: [] }]);

        const documents = "FROM noticeos.config_documents WHERE workspace_id=$1 AND document_key LIKE 'release-recovery-%'";
        const { rows: [{ body }] } = await admin.query('SELECT body ' + documents, [a]);
        const setBody = value => admin.query(`UPDATE noticeos.config_documents SET body=$2 WHERE workspace_id=$1 AND document_key LIKE 'release-recovery-%'`, [a, JSON.stringify(value)]);
        await setBody({ cases: [{ ...body.cases[0], kind: 'unheard-of' }] });
        assert.deepEqual((await read(a)).suspension, { known: false });
        assert.equal((await save({ expect: 4, step: { type: 'clear' } })).status, 409);
        await setBody(body);
        assert.deepEqual((await saved({ expect: 4, step: { type: 'clear' } }, 'closed')).suspension, { known: true, kinds: [] });
        assert.equal((await delegation()).version, narrowed, 'clearing the recovery widens nothing');
      } finally {
        await role(a, 'owner');
        for (const table of ['annotations', 'config_documents']) await admin.query(`DELETE FROM noticeos.${table} WHERE workspace_id=ANY($1)${
          table === 'annotations' ? '' : " AND document_key LIKE 'release-recovery-%'"}`, [[a, b]]);
        for (const table of ['config_changes', 'config_documents']) await admin.query(`DELETE FROM noticeos.${table} WHERE document_key LIKE 'delegation-%'`);
      }
    });
    await t.test('only an owner widens what Notice may do, an incident narrows it at once and nothing grants a release', async () => {
      const product = '/api/assets/example.test', path = product + '/delegation';
      const read = async (workspace, evidence = headers(workspace), client = towerFetch) => {
        const response = await client.fetch(origin + product + '?view=settings', { headers: evidence });
        assert.equal(response.status, 200);
        return response.json();
      };
      const { asset: { createdAt } } = await read(a);
      const choice = { createdAt, expect: 0, kind: 'copy', level: 'prepare', days: 30 };
      const save = (body, evidence) => mutate(a, path, 'POST', { ...choice, ...body }, evidence);
      const audited = (await mutationAudit(a)).length;
      try {
        assert.equal((await save({ mayPublish: true })).status, 403);
        assert.equal((await save({ actor: person.id })).status, 403);
        assert.equal((await save({ days: 3650 })).status, 422);
        assert.equal((await save({ createdAt: '2000-01-01' })).status, 404);
        // The same person is a member, not an owner, of the other workspace.
        const { asset: { createdAt: createdAtB } } = await read(b);
        assert.equal((await mutate(b, path, 'POST', { ...choice, createdAt: createdAtB })).status, 403);
        assert.equal((await mutate(demo, path, 'POST', choice, headers(demo), demoFetch)).status, 403);
        const { cookie: _cookie, ...signedOut } = headers(a);
        assert.equal((await save({}, { ...signedOut, authorization: 'Bearer fixture-agent-token-0123456789' })).status, 403);
        assert.equal((await read(a)).delegation.version, 0);

        assert.equal((await save({})).status, 200);
        const feature = await save({ expect: 1, kind: 'feature', level: 'maintain' });
        assert.equal(feature.status, 200, await feature.clone().text());
        assert.equal((await save({ kind: 'feature' })).status, 409);
        const other = { ...headers(a), cookie: otherCookie, [WORKSPACE_SESSION_HEADER]: otherSession };
        const chosen = (await read(a, other)).delegation;
        assert.equal(chosen.saved.choices.copy.level, 'prepare'); assert.equal(chosen.saved.choices.feature.level, 'maintain');
        assert.equal(chosen.mayPublish, false); assert.equal(chosen.version, 2);
        assert.equal((await read(b)).delegation.version, 0);
        const saves = await Promise.all(['copy', 'infra'].map(kind => save({ expect: 2, kind, level: 'observe', days: undefined })));
        assert.deepEqual(saves.map(response => response.status).sort(), [200, 409]);

        const incident = { kind: 'incident', at: new Date().toISOString(), note: 'Checkout failed' };
        assert.equal((await mutate(a, product + '/annotations', 'POST', { ...incident, kind: 'external' })).status, 201);
        assert.equal((await read(a)).delegation.version, 3);
        assert.equal((await mutate(a, product + '/annotations', 'POST', incident)).status, 201);
        const hurt = (await read(a)).delegation;
        assert.equal(hurt.version, 4);
        assert.deepEqual(new Set(Object.values(hurt.saved.holds).map(({ to, reason }) => to + ': ' + reason)), new Set(['observe: Checkout failed']));
        assert.equal(Object.keys(hurt.saved.holds).length, 5);
        assert.equal((await save({ expect: 3, kind: 'feature' })).status, 409);

        // A member may report the incident, and cannot undo what it did.
        assert.equal((await mutate(b, product + '/annotations', 'POST', incident)).status, 201);
        assert.equal((await read(b)).delegation.version, 1);
        assert.equal((await mutate(b, path, 'POST', { ...choice, createdAt: createdAtB, expect: 1 })).status, 403);

        assert.equal((await save({ expect: 4, kind: 'feature' })).status, 200);
        const again = (await read(a)).delegation;
        assert.equal(again.saved.holds.feature, undefined); assert.equal(again.saved.holds.copy.to, 'observe');
        assert.equal(again.history.length, 5);
        const actors = (await admin.query("SELECT DISTINCT actor FROM noticeos.config_changes WHERE document_key LIKE 'delegation-%'")).rows;
        assert.deepEqual(actors, [{ actor: person.id }]);
        assert.deepEqual((await mutationAudit(a)).slice(audited).map(row => row.event), ['annotation.create', 'annotation.create']);
      } finally {
        // The later cases count these workspaces' changes and settings history.
        await admin.query('DELETE FROM noticeos.annotations WHERE workspace_id=ANY($1)', [[a, b]]);
        for (const table of ['config_changes', 'config_documents'])
          await admin.query(`DELETE FROM noticeos.${table} WHERE document_key LIKE 'delegation-%'`);
      }
    });
    await t.test('agent work is controlled per assignment and workspace, and more spending never lets it publish', async () => {
      const api = '/api/analysis-workflows', history = api + '/agent-work';
      const json = async (response, status) => { const text = await response.text(); assert.equal(response.status, status, text); return JSON.parse(text); };
      const read = async (workspace, evidence = headers(workspace)) => json(await towerFetch.fetch(origin + history, { headers: evidence }), 200);
      const keyed = (path, key, body) => mutate(a, path, 'POST', body, { ...headers(a), 'Idempotency-Key': key });
      const successor = { ...headers(a), cookie: otherCookie, [WORKSPACE_SESSION_HEADER]: otherSession };
      const { workflow } = await json(await keyed(api, 'generated-review', { name: 'Generated review', template: 'weekly-search-review', assetIds: ['example.test'], trigger: { kind: 'manual' } }), 201);
      const { run } = await json(await keyed(`${api}/${workflow.id}/runs`, 'generated-run', {}), 201);
      const control = `${api}/${workflow.id}/runs/${run.id}/control`, complete = `${api}/${workflow.id}/runs/${run.id}/complete`;
      const change = (body, evidence) => mutate(a, control, 'POST', body, evidence);
      const documents = async () => (await admin.query("SELECT workspace_id,document_key,version,updated_by FROM noticeos.config_documents WHERE document_key LIKE 'agent-%' ORDER BY 1,2")).rows;
      const result = { outcome: 'no-action', summary: 'Nothing needs a change.', findings: [] };
      const [constants] = (await admin.query("SELECT body::text AS body,version FROM noticeos.config_documents WHERE workspace_id=$1 AND document_key='constants'", [a])).rows;
      const [{ last }] = (await admin.query('SELECT max(change_id) AS last FROM noticeos.config_changes')).rows;
      try {
        for (const [path, body] of [[control, { action: 'stop', assignment: 1, mayPublish: true }], [history, { expect: 0, paused: false, canPublish: true }]])
          assert.equal((await mutate(a, path, 'POST', body)).status, 400);
        // A viewer, the demo, another workspace, another site and a mismatched session change nothing.
        await enginePool.query("UPDATE noticeos_identity.auth_member SET role='viewer' WHERE organization_id=$1 AND user_id=$2", [a, otherPerson.id]);
        try {
          assert.equal((await read(a, successor)).runs[0].id, run.id);
          for (const [path, body] of [[control, { action: 'stop', assignment: 1 }], [history, { expect: 0, paused: true }]]) {
            for (const evidence of [successor, { ...headers(a), origin: 'https://foreign.example.test' }, { ...headers(a), cookie: otherCookie }])
              assert.equal((await mutate(a, path, 'POST', body, evidence)).status, 403);
            // The demo has no agent work at all.
            assert.equal((await mutate(demo, path, 'POST', body, headers(demo), demoFetch)).status, 404);
          }
        } finally { await enginePool.query("UPDATE noticeos_identity.auth_member SET role='owner' WHERE organization_id=$1 AND user_id=$2", [a, otherPerson.id]); }
        assert.equal((await mutate(b, control, 'POST', { action: 'stop', assignment: 1 })).status, 404);
        assert.deepEqual((await read(b)).runs, []);
        assert.deepEqual(await documents(), []);

        // Two people act on the page they both opened: one decision stands.
        const taken = await Promise.all([change({ action: 'take-over', assignment: 1 }), change({ action: 'take-over', assignment: 1 }, successor)]);
        assert.deepEqual(taken.map(({ status }) => status).sort(), [200, 409]);
        assert.equal((await mutate(a, complete, 'POST', { ...result, assignment: 1 })).status, 409);
        assert.equal((await mutate(a, complete, 'POST', result)).status, 409);
        assert.equal((await json(await change({ action: 'hand-over', assignment: 2, direction: 'Look at phones first.' }), 200)).control.assignment, 3);
        assert.equal((await json(await change({ action: 'stop', assignment: 3 }), 200)).control.stopRequestedAt > 0, true);
        assert.equal((await read(a, successor)).runs[0].control.stopRequestedAt > 0, true);
        assert.equal((await mutate(a, complete, 'POST', { ...result, assignment: 3 })).status, 409);

        const { pause } = await json(await mutate(a, history, 'POST', { expect: 0, paused: true, product: 'example.test' }), 200);
        assert.deepEqual(pause, { version: 1, all: false, products: ['example.test'] });
        assert.equal((await mutate(a, history, 'POST', { expect: 0, paused: false }, successor)).status, 409);
        assert.deepEqual((await read(b)).pause, { version: 0, all: false, products: [] });
        assert.equal((await documents()).every(row => row.workspace_id === a && [person.id, otherPerson.id].includes(row.updated_by)), true);

        const before = await read(a), cap = JSON.parse(constants.body).monthly_caps.data_usd;
        await json(await mutate(a, '/api/config', 'PUT', { ops: [{ kind: 'file-json-set', file: 'config/constants.json', pointer: '/monthly_caps/data_usd', expect: cap, value: cap * 10 }],
          expectVersions: { 'config/constants.json': constants.version } }), 200);
        const after = await read(a);
        assert.deepEqual({ ...after, generatedAt: null }, { ...before, generatedAt: null });
        assert.equal(after.runs.every(entry => entry.mayPublish === false), true);
        assert.equal((await mutate(a, control, 'POST', { action: 'hand-over', assignment: 3, mayPublish: true })).status, 400);
      } finally {
        // The later cases count these workspaces' settings changes.
        await admin.query('DELETE FROM noticeos.config_changes WHERE change_id>$1', [last]);
        await admin.query("UPDATE noticeos.config_documents SET body=$2,version=$3 WHERE workspace_id=$1 AND document_key='constants'", [a, constants.body, constants.version]);
        await admin.query("DELETE FROM noticeos.config_documents WHERE document_key LIKE 'agent-%'");
      }
    });
    await t.test('a prediction is saved before its change ships, stays as saved after it, and never grants a release', async () => {
      const path = '/api/assets/example.test/watch-windows';
      const day = days => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
      const plan = { expected_pct: 20, audience: 'Everyone', safety: 'Paying for a booking', comparison: null };
      const body = { ref_kind: 'manual', ref: 'Shorter booking form', metric_integration: 'ga4', metric: 'sessions',
        baseline_start: day(28), baseline_end: day(1), check_offsets: [28],
        thresholds: { ship: { direction: 'up', min_delta_pct: 5 }, kill: { direction: 'down', min_delta_pct: 5 } }, plan };
      const save = (change = {}, workspace = a) => mutate(workspace, path, 'POST', { ...body, ...change });
      const stored = async workspace => (await admin.query(
        "SELECT status, thresholds->'plan'->'expected_pct' AS expected FROM noticeos.watch_windows WHERE workspace_id=$1 ORDER BY created_at", [workspace])).rows;
      try {
        assert.equal((await save({ mayPublish: true })).status, 403);
        assert.equal((await save({ plan: { ...plan, mayPublish: true } })).status, 422);
        // Another workspace's product is not one this workspace can compare with.
        assert.equal((await save({ plan: { ...plan, comparison: { asset: 'foreign.test' } } })).status, 422);
        await enginePool.query("UPDATE noticeos_identity.auth_member SET role='viewer' WHERE organization_id=$1 AND user_id=$2", [b, person.id]);
        try { assert.equal((await save({}, b)).status, 403); }
        finally { await enginePool.query("UPDATE noticeos_identity.auth_member SET role='operator' WHERE organization_id=$1 AND user_id=$2", [b, person.id]); }
        assert.equal((await mutate(demo, path, 'POST', body, headers(demo), demoFetch)).status, 403);
        assert.deepEqual(await stored(a), []);

        const first = await save();
        assert.equal(first.status, 201, await first.clone().text());
        assert.equal((await save({ plan: { ...plan, expected_pct: 12 } })).status, 201);
        assert.deepEqual(await stored(a), [{ status: 'closed', expected: 20 }, { status: 'open', expected: 12 }]);
        const { watches } = await (await towerFetch.fetch(origin + '/api/assets/example.test?view=activity', { headers: headers(a) })).json();
        assert.deepEqual([watches.open.map(watch => [watch.plan.expected_pct, watch.waiting]), watches.closed], [[[12, true]], []]);

        assert.equal((await mutate(a, '/api/assets/example.test/annotations', 'POST', { kind: 'deploy', ref: body.ref, note: 'Live' })).status, 201);
        const late = await save({ plan: { ...plan, expected_pct: 1000 } });
        assert.equal(late.status, 409);
        assert.equal((await late.json()).error, 'already_shipped');
        assert.deepEqual((await stored(a)).at(-1), { status: 'open', expected: 12 });
        assert.deepEqual(await stored(b), []);
      } finally {
        // The later cases count these workspaces' changes and checks.
        for (const table of ['watch_windows', 'annotations'])
          await admin.query(`DELETE FROM noticeos.${table} WHERE workspace_id=ANY($1)`, [[a, b]]);
      }
    });
    await t.test("a hosted deploy opens its task's outcome check in the selected workspace, recorded to the person who logged it", async () => {
      const handoff = { kind: 'page', key: 'https://example.test/menus', beadId: 'ex-7', status: 'open', closedAt: null };
      for (const [workspace, handoffs] of [[a, [handoff]], [b, []]]) {
        await admin.query('INSERT INTO noticeos.task_snapshots(workspace_id,captured_at,payload) VALUES($1,now(),$2)',
          [workspace, { projects: [{ asset: 'example.test', prefix: 'ex', ok: true, handoffs }] }]);
      }
      const checks = async workspace => (await admin.query(
        'SELECT window_id,ref_kind,ref,metric_integration,metric,scope,readback_bead FROM noticeos.watch_windows WHERE workspace_id=$1', [workspace])).rows;
      try {
        for (const workspace of [a, b]) {
          const before = (await mutationAudit(workspace)).length;
          const logged = await mutate(workspace, '/api/assets/example.test/annotations', 'POST', { kind: 'deploy', ref: 'ex-7', note: 'Menu titles' });
          assert.equal(logged.status, 201, await logged.clone().text());
          const audits = (await mutationAudit(workspace)).slice(before);
          assert.deepEqual(audits.map(row => row.event), workspace === a ? ['annotation.create', 'watch.create'] : ['annotation.create']);
          for (const row of audits) { assert.equal(row.principal_id, person.id); assert.equal(row.session_id, expectedSession); }
          if (workspace === b) { assert.deepEqual(await checks(b), []); continue; }
          const [{ window_id: windowId, ...check }, ...more] = await checks(a);
          assert.deepEqual(more, []);
          assert.deepEqual(check, { ref_kind: 'annotation', ref: audits[0].subject.annotationNumber, metric_integration: 'gsc', metric: 'clicks',
            scope: { page: 'https://example.test/menus' }, readback_bead: 'ex-7' });
          assert.equal(audits[1].subject.windowId, windowId);
        }
      } finally {
        // The later cases count these workspaces' changes and checks.
        for (const table of ['watch_windows', 'annotations', 'task_snapshots'])
          await admin.query(`DELETE FROM noticeos.${table} WHERE workspace_id=ANY($1)`, [[a, b]]);
      }
    });
    const mutationCases = [
      ['/api/assets', 'POST', { id: 'refused.test', displayName: 'Refused' }],
      ['/api/assets/example.test', 'PATCH', { column: 'status', value: 'retired', expect: 'live' }],
      ['/api/assets/example.test/order', 'PATCH', { to: 'mutation.test' }],
      ['/api/assets/example.test/annotations', 'POST', { kind: 'external', note: 'Refused' }],
      ['/api/assets/example.test/decisions', 'POST', { kind: 'query', key: 'refused', status: 'marked' }],
      ['/api/flags/900', 'PATCH', { action: 'acknowledge' }],
      ['/api/assets/example.test/goal', 'POST', { goal: 'Forbidden goal', expect: 0, createdAt: '2026-01-01' }],
      ['/api/weekly-plan', 'POST', { week: '2026-01-05', expect: 0, productId: 'example.test', choice: 'hold' }],
      ['/api/assets/example.test/source-match', 'POST', { source: 'gsc', ref: 'account', match: false, expect: 0, createdAt: '2026-01-01' }],
      ['/api/assets/example.test/first-check', 'POST', { check: 'Forbidden check', evidence: 'None', expect: 0, goalVersion: 1, createdAt: '2026-01-01' }],
      ['/api/assets/example.test/goal', 'POST', { expect: 0, createdAt: '2026-01-01',
        correction: { audience: 'Everyone', reason: 'timing', previous: '', days: 7 } }],
      ['/api/assets/example.test/recovery', 'POST', { step: { type: 'clear' }, release: 1, expect: 0, createdAt: '2026-01-01' }],
      ['/api/assets/example.test/delegation', 'POST', { createdAt: '2026-01-01', expect: 0, kind: 'copy', level: 'prepare', days: 30 }],
    ];
    await t.test('mutation browser evidence session selectors role and demo refusals leave effects and audits unchanged', async () => {
      const before = await mutationAudit(a), outbound = providerCalls.length;
      for (const [path, method, body] of mutationCases) {
        for (const evidence of [{ ...headers(a), origin: 'https://foreign.example.test' }, { ...headers(a), origin: 'null' },
          { ...headers(a), 'sec-fetch-site': 'cross-site' }, { ...headers(a), [WORKSPACE_SESSION_HEADER]: otherSession },
          { ...headers(a), cookie: otherCookie }, { ...headers(a), 'x-noticeos-workspace-id': randomUUID() }]) {
          assert.equal((await mutate(a, path, method, body, evidence)).status, 403);
        }
        const missing = { ...headers(a) }; delete missing.origin;
        assert.equal((await mutate(a, path, method, body, missing)).status, 403);
        assert.equal((await mutate(a, path, method, { ...body, actor: person.id })).status, 403);
        assert.equal((await mutate(demo, path, method, body, headers(demo), demoFetch)).status, 403);
        assert.equal((await mutate(a, path+'?workspace='+b, method, body)).status, 403);
      }
      for (const [path, method, body] of [
        ['/api/assets/foreign.test', 'PATCH', { column: 'display_name', value: 'Foreign overwrite', expect: 'Only tenant B' }],
        ['/api/assets/example.test/order', 'PATCH', { to: 'foreign.test' }],
        ['/api/assets/foreign.test/order', 'PATCH', { to: 'example.test' }],
        ['/api/assets/foreign.test/annotations', 'POST', { kind: 'external', note: 'Foreign note' }],
        ['/api/assets/foreign.test/decisions', 'POST', { kind: 'query', key: 'foreign', status: 'marked' }],
      ]) assert.equal((await mutate(a,path,method,body)).status,404);
      assert.equal((await admin.query("SELECT display_name FROM noticeos.assets WHERE workspace_id=$1 AND asset_id='foreign.test'",[b])).rows[0].display_name,'Only tenant B');
      await enginePool.query("UPDATE noticeos_identity.auth_member SET role='viewer' WHERE organization_id=$1 AND user_id=$2", [b, person.id]);
      try { for (const [path, method, body] of mutationCases) assert.equal((await mutate(b, path, method, body)).status, 403); }
      finally { await enginePool.query("UPDATE noticeos_identity.auth_member SET role='operator' WHERE organization_id=$1 AND user_id=$2", [b, person.id]); }
      assert.deepEqual(await mutationAudit(a), before); assert.equal(providerCalls.length, outbound);
    });
    await t.test('fixed asset receivers refuse substituted paths bodies selectors and actor fields before any writer', async () => {
      const cases = [
        ['moveAsset', '/api/assets/example.test/order', 'PATCH', { to: 'mutation.test' }, { asset: 'example.test', to: 'mutation.test' }],
        ['moveAsset', '/api/assets/example.test/order', 'PATCH', { to: 'mutation.test', expectRevision: 'a'.repeat(64) }, { asset: 'example.test', to: 'mutation.test', expectRevision: 'a'.repeat(64) }],
        ['createAsset', '/api/assets', 'POST', { id: 'refused.test', displayName: 'Refused' }, { id: 'refused.test', displayName: 'Refused' }],
        ['readAssetState', '/api/assets/example.test', 'PATCH', { column: 'status', value: 'live', expect: 'live' }, 'example.test'],
        ['writeAssetColumn', '/api/assets/example.test', 'PATCH', { column: 'status', value: 'live', expect: 'live' }, { asset: 'example.test', column: 'status', value: 'live', expect: 'live' }],
        ['createAnnotation', '/api/assets/example.test/annotations', 'POST', { kind: 'external', note: 'Receiver' }, { asset: 'example.test', kind: 'external', at: undefined, ref: undefined, note: 'Receiver' }],
      ];
      const before = await mutationAudit(a);
      for (const [method, path, verb, body, input] of cases) {
        for (const changed of [typeof input === 'string' ? 'foreign.test' : { ...input, actor: person.id },
          typeof input === 'string' ? 'foreign.test' : { ...input, asset: 'foreign.test' }])
          assert.equal((await rpc(method, [changed], mutationProof(a,path,verb,body))).status, 403);
        assert.equal((await rpc(method,[input],proof(a))).status, 403);
        assert.equal((await rpc(method,[input])).status, 403);
        assert.equal((await dispatch({ receiver: 'DEMO_INGEST', method, args: [input], proof: mutationProof(demo,path,verb,body) })).status, 403);
      }
      assert.deepEqual(await mutationAudit(a), before);
    });
    await t.test('mutation receivers reload late revocation and lifecycle before actual effects', async () => {
      const before = await mutationAudit(a);
      for (const [path, method, body] of mutationCases.slice(0,4)) {
        revokeMutation = true;
        assert.equal((await mutate(a,path,method,body)).status, 403);
        await enginePool.query("INSERT INTO noticeos_identity.auth_member(id,organization_id,user_id,role,created_at) VALUES($1,$2,$3,'owner',now())", [randomUUID(),a,person.id]);
        suspendMutation = true;
        assert.equal((await mutate(a,path,method,body)).status, 403);
        await admin.query("UPDATE noticeos.workspaces SET status='active' WHERE workspace_id=$1", [a]);
      }
      assert.deepEqual(await mutationAudit(a), before);
    });
    const watchDay = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
    const watchQuery = 'Shared café query';
    const watchPath = (asset = 'example.test', metric = 'clicks', query = watchQuery) =>
      `/api/assets/${asset}/watch-query-history?query=${encodeURIComponent(query)}&metric=${metric}`;
    const watchProof = (workspace, path = watchPath(), evidence = headers(workspace)) => ({ url: origin + path, init: { headers: evidence } });
    const watchRead = (workspace, client = towerFetch, asset = 'example.test', metric = 'clicks', query = watchQuery) => {
      const selected = watchProof(workspace, watchPath(asset, metric, query));
      return client.fetch(selected.url, selected.init);
    };
    const retainedBucket = await runtime.getR2Bucket('RAW_SIGNALS', 'ingest');
    const watchKeys = new Map();
    const seedWatch = async (workspace, asset, value, { key, storeObject = true } = {}) => {
      const objectKey = key ?? `workspaces/${workspace}/raw/google/gsc/${asset}/query/${watchDay}/generated.json.gz`;
      const bytes = gzipSync(JSON.stringify({ schemaVersion: 1, provider: 'google', integration: 'gsc', report: 'query',
        asset, credentialRef: 'generated-retained-account', propertyRef: `sc-domain:${asset}`, reportDate: watchDay,
        collectedAt: `${watchDay}T12:00:00Z`, dataState: 'provider-final', providerRows: 1, providerTruncated: false,
        pages: [{ request: { startDate: watchDay, endDate: watchDay, dimensions: ['query'], dataState: 'final' },
          response: { rows: [{ keys: [watchQuery], clicks: value, impressions: value * 10, ctr: value / 100, position: value + 1 }] } }] }));
      if (storeObject) await retainedBucket.put(objectKey, bytes);
      const object = (await admin.query('INSERT INTO noticeos.archive_objects(workspace_id,object_key,content_sha256,object_bytes,first_stored_at) VALUES($1,$2,$3,$4,now()) RETURNING object_seq',
        [workspace, objectKey, createHash('sha256').update(bytes).digest('hex'), bytes.length])).rows[0];
      await admin.query(`INSERT INTO noticeos.archive_runs(workspace_id,run_id,asset_id,integration,report,credential_ref,property_ref,report_date,requested_at,finished_at,status,data_state,schema_version,provider_rows,request_count,provider_truncated,object_seq,cost_state)
        VALUES($1,$2,$3,'gsc','query','generated-retained-account',$4,$5,now(),now(),'success','provider-final',1,1,1,false,$6,'unknown')`,
        [workspace, randomUUID(), asset, `sc-domain:${asset}`, watchDay, object.object_seq]);
      return objectKey;
    };
    for (const [workspace, value] of [[a, 11], [b, 22], [demo, 33]]) watchKeys.set(workspace, await seedWatch(workspace, 'example.test', value));
    for (const [workspace, asset, position] of [[a, 'empty-history.test', 100], [a, 'foreign-manifest.test', 101], [a, 'missing-object.test', 102], [b, 'history-only.test', 100]]) {
      await admin.query("INSERT INTO noticeos.assets(workspace_id,asset_id,domain,display_name,status,list_position) VALUES($1,$2,$2,$2,'live',$3)", [workspace, asset, position]);
    }
    await seedWatch(a, 'foreign-manifest.test', 999, { key: watchKeys.get(b), storeObject: false });
    await seedWatch(a, 'missing-object.test', 999, { storeObject: false });
    await t.test('retained watch archives stay separate across customers, demo and interleaved cache misses', async () => {
      const before = providerCalls.length;
      const expectedMetrics = value => ({ clicks: value, impressions: value * 10, ctr: value / 100, position: value + 1 });
      for (const [workspace, value, client] of [[a, 11, towerFetch], [b, 22, towerFetch], [demo, 33, demoFetch], [a, 11, towerFetch]]) {
        for (const [metric, expected] of Object.entries(expectedMetrics(value))) {
          const response = await watchRead(workspace, client, 'example.test', metric);
          assert.equal(response.status, 200, await response.clone().text());
          const result = await response.json(), range = watchQueryHistoryRange(Date.now());
          assert.equal(result.query, watchQuery); assert.equal(result.metric, metric);
          assert.equal(result.firstDay, range.first_day); assert.equal(result.values.length, 180);
          assert.deepEqual(result.values.filter(value => value !== null), [expected]);
          assert.equal(result.archiveDays, 1); assert.equal(result.observedDays, 1);
          assert.equal(result.archiveFirstDay, watchDay); assert.equal(result.archiveLastDay, watchDay);
          assert.equal(result.recordedChanges.complete, true);
        }
      }
      const demoResponse = await watchRead(a, demoFetch);
      assert.equal(demoResponse.status, 403);
      const anonymousDemo = await demoFetch.fetch(origin + watchPath(), { headers: { cookie: otherCookie } });
      assert.equal(anonymousDemo.status, 200); assert.deepEqual((await anonymousDemo.json()).values.filter(value => value !== null), [33]);
      for (const asset of ['empty-history.test', 'foreign-manifest.test']) {
        const response = await watchRead(a, towerFetch, asset);
        assert.equal(response.status, 200, await response.clone().text());
        const result = await response.json();
        assert.equal(result.observedDays, 0); assert.equal(result.archiveDays, 0);
        assert.ok(result.values.every(value => value === null));
      }
      const noQuery = await watchRead(a, towerFetch, 'example.test', 'clicks', 'unretained query');
      assert.equal(noQuery.status, 200); assert.equal((await noQuery.json()).observedDays, 0);
      assert.equal((await watchRead(a, towerFetch, 'history-only.test')).status, 403);
      const missing = await watchRead(a, towerFetch, 'missing-object.test');
      assert.equal(missing.status, 403); assert.equal((await missing.text()).includes('999'), false);
      assert.equal(providerCalls.length, before); assert.equal(outside, 0);
    });
    await t.test('watch RPC compares every supplied field before archive access and reloads current admission', async () => {
      const before = providerCalls.length;
      const input = { asset: 'example.test', metric: 'clicks', query: watchQuery, ...watchQueryHistoryRange(Date.now()) };
      const result = await rpc('watchQueryHistory', [input], watchProof(b));
      assert.equal(result.status, 200); assert.deepEqual((await result.json()).result.values.filter(value => value !== null), [22]);
      await admin.query('SELECT pg_stat_statements_reset()');
      for (const patch of [{ asset: 'history-only.test' }, { query: 'foreign query' }, { metric: 'position' },
        { first_day: '2020-01-01' }, { last_day: '2030-01-01' }, { workspaceId: b }, { actor: 'owner' }]) {
        assert.equal((await rpc('watchQueryHistory', [{ ...input, ...patch }], watchProof(a))).status, 403);
      }
      for (const selected of [watchProof(a, watchPath() + '&workspace=' + b),
        watchProof(a, watchPath(), { ...headers(a), cookie: otherCookie }),
        watchProof(a, watchPath(), { ...headers(a), 'x-noticeos-workspace-id': randomUUID() }),
        { url: origin + watchPath(), init: { headers: { cookie, origin, 'x-noticeos-workspace-id': a } } }]) {
        assert.equal((await rpc('watchQueryHistory', [input], selected)).status, 403);
      }
      assert.equal((await rpc('watchQueryHistory', [input])).status, 403);
      const archiveReads = (await admin.query("SELECT COALESCE(sum(calls),0)::int n FROM pg_stat_statements WHERE query LIKE '%FROM noticeos.archive_runs%' OR query LIKE '%FROM noticeos.archive_objects%'")).rows[0].n;
      assert.equal(archiveReads, 0);
      assert.equal((await towerFetch.fetch(origin + watchPath(), { headers: { ...headers(a), origin: 'https://foreign.example.test' } })).status, 403);
      revokeWatch = true;
      assert.equal((await watchRead(a)).status, 403);
      await enginePool.query("INSERT INTO noticeos_identity.auth_member(id,organization_id,user_id,role,created_at) VALUES($1,$2,$3,'owner',now())", [randomUUID(), a, person.id]);
      suspendWatch = true;
      try { assert.equal((await watchRead(a)).status, 403); }
      finally { await admin.query("UPDATE noticeos.workspaces SET status='active' WHERE workspace_id=$1", [a]); }
      await enginePool.query("UPDATE noticeos_identity.auth_member SET role='viewer' WHERE organization_id=$1 AND user_id=$2", [b, person.id]);
      try { assert.equal((await watchRead(b)).status, 200); }
      finally { await enginePool.query("UPDATE noticeos_identity.auth_member SET role='operator' WHERE organization_id=$1 AND user_id=$2", [b, person.id]); }
      assert.equal((await towerFetch.fetch(origin + '/api/assets/example.test/watch-windows', { method: 'POST', headers: headers(a), body: '{}' })).status, 403);
      assert.equal((await demoFetch.fetch(origin + '/api/assets/example.test/watch-windows', { method: 'POST', headers: headers(demo), body: '{}' })).status, 403);
      assert.equal(providerCalls.length, before); assert.equal(outside, 0);
    });
    await t.test('threshold and outcome check changes stay refused for a viewer and the demo', async () => {
      const before = await mutationAudit(b);
      await enginePool.query("UPDATE noticeos_identity.auth_member SET role='viewer' WHERE organization_id=$1 AND user_id=$2", [b, person.id]);
      try {
        for (const [workspace, client] of [[b,towerFetch],[demo,demoFetch]]) {
          assert.equal((await mutate(workspace,'/api/flags/900','PATCH',{ action:'tune',tuned:{} },headers(workspace),client)).status,403);
          assert.equal((await mutate(workspace,'/api/assets/example.test/watch-windows','POST',{},headers(workspace),client)).status,403);
        }
      } finally { await enginePool.query("UPDATE noticeos_identity.auth_member SET role='operator' WHERE organization_id=$1 AND user_id=$2", [b, person.id]); }
      assert.deepEqual(await mutationAudit(b),before);
    });
    await t.test('fresh permission changes, revoked member and inactive lifecycle refuse before writes', async () => {
      await enginePool.query("UPDATE noticeos_identity.auth_member SET role='viewer' WHERE organization_id=$1", [b]);
      assert.equal((await (await get(b)).json()).writable, false);
      assert.equal((await put(b)).status, 403);
      await enginePool.query("UPDATE noticeos_identity.auth_member SET role='operator' WHERE organization_id=$1", [b]);
      assert.equal((await (await get(b)).json()).writable, true);
      for (const status of ['suspended', 'provisioning']) {
        await admin.query('UPDATE noticeos.workspaces SET status=$2 WHERE workspace_id=$1', [b, status]);
        assert.equal((await get(b)).status, 403);
        assert.equal((await towerFetch.fetch(origin + '/api/wall', { headers: headers(b) })).status, 403);
        assert.equal((await towerFetch.fetch(origin + '/api/assets/example.test', { headers: headers(b) })).status, 403);
        for (const pathname of summaryPaths) assert.equal((await towerFetch.fetch(origin + pathname, { headers: headers(b) })).status, 403);
      }
      await admin.query("UPDATE noticeos.workspaces SET status='active' WHERE workspace_id=$1", [b]);
      revoke = true; assert.equal((await get(a)).status, 403, 'receiver must reload membership after Tower admitted it');
      assert.equal((await towerFetch.fetch(origin + '/api/settings', { headers: headers(a) })).status, 403);
      await enginePool.query("UPDATE noticeos_identity.auth_session SET expires_at=clock_timestamp()-interval '1 second' WHERE user_id=$1", [person.id]);
      assert.equal((await get(b)).status, 403, 'the original signed cookie cannot retain an expired session');
      assert.equal((await towerFetch.fetch(origin + '/api/wall', { headers: headers(b) })).status, 403);
        assert.equal((await towerFetch.fetch(origin + '/api/assets/example.test', { headers: headers(b) })).status, 403);
        for (const pathname of summaryPaths) assert.equal((await towerFetch.fetch(origin + pathname, { headers: headers(b) })).status, 403);
      assert.equal((await admin.query('SELECT count(*)::int n FROM noticeos.config_changes WHERE change_id>$1', [collectionConfigAuditBoundary])).rows[0].n, 1);
    });
    await t.test('anonymous demo uses fixed UUID and cannot mutate or switch tenants', async () => {
      const response = await demoFetch.fetch(`${origin}/api/config`); assert.equal(response.status, 200);
      const body = await response.json(); assert.equal(body.writable, false); assert.equal(body.versions['config/constants.json'], 3);
      assert.equal((await get(a, demoFetch)).status, 403); assert.equal((await put(demo, demoFetch)).status, 403);
      const wall = await demoFetch.fetch(origin + '/api/wall', { headers: { cookie: otherCookie } });
      assert.equal(wall.status, 200); const text = await wall.text();
      assert.equal(text.includes('demo private asset'), true);
      assert.equal(text.includes('tenant-a private asset'), false); assert.equal(text.includes('tenant-b private asset'), false);
      assert.equal((await demoFetch.fetch(origin + '/api/wall', { headers: headers(a) })).status, 403);
      assert.equal((await demoFetch.fetch(origin + '/api/settings', { method: 'POST' })).status, 403);
    });
    await t.test('matching successor session is audited only as that maintained person', async () => {
      const evidence = { ...headers(b), cookie: otherCookie, [WORKSPACE_SESSION_HEADER]: otherSession, 'content-type': 'application/json' };
      const init = { method: 'PUT', headers: evidence, body: JSON.stringify({ ops, reason: null, expectVersions: { 'config/constants.json': 2 } }) };
      const input = { ops, reason: null, expectVersions: { 'config/constants.json': 2 }, actor: person.id };
      const response = await rpc('applyConfigOps', [input], { url: `${origin}/api/config`, init });
      assert.equal(response.status, 200);
      const audits = (await admin.query('SELECT workspace_id,actor FROM noticeos.config_changes WHERE change_id>$1 ORDER BY workspace_id', [collectionConfigAuditBoundary])).rows;
      assert.ok(audits.some(row => row.workspace_id === a && row.actor === person.id));
      assert.ok(audits.some(row => row.workspace_id === b && row.actor === otherPerson.id));
      assert.equal(audits.length, 2);
    });
    await t.test('uncovered HTTP/cron/RPC and missing proof do not enter legacy capabilities', async () => {
      for (const pathname of ['/api/wall', '/api/tasks', '/api/ga4/realtime', '/api/integrations/google/start', '/api/health', '/api/runner/cron']) assert.equal((await towerFetch.fetch(`${origin}${pathname}`, { headers: headers(b) })).status, 403);
      const source = readFileSync(path.join(REPO_ROOT, 'workers/ingest/src/index.ts'), 'utf8');
      const methods = [...source.matchAll(/^  async (\w+)\(/gmu)].map(match => match[1]);
      assert.ok(methods.includes('getConfigDocuments') && methods.includes('applyConfigOps'), 'the walk finds the known public RPCs');
      assert.ok(methods.includes('cloudflareD1') && methods.includes('backupCloudflareD1'), 'Request-only receivers are included');
      for (const method of methods) {
        if (method === 'getConfigDocuments' || method === 'applyConfigOps') continue;
        if (method === 'cloudflareD1' || method === 'backupCloudflareD1') {
          const pathname = method === 'cloudflareD1' ? CLOUDFLARE_D1_PATH : CLOUDFLARE_D1_BACKUP_PATH;
          assert.equal((await rpc(method, [], { url: origin + pathname })).status, 403, method);
          continue;
        }
        assert.equal((await rpc(method, [{}])).status, 403, method);
      }
      assert.equal((await rpc('getConfigDocuments', [Object.values(TOWER_CONFIG_FILES)])).status, 403);
      assert.equal((await rpc('applyConfigOps', [{}])).status, 403);
      const ingestFetch = await runtime.getWorker('ingest');
      await assert.rejects(ingestFetch.fetch(`${origin}/pulse`, { method: 'POST', body: '{}' }), /Workspace entry is unavailable/u);
      assert.equal((await ingestFetch.scheduled({ cron: '0 * * * *' })).outcome, 'exception');
      assert.equal(outside, 0, JSON.stringify(outsideDetails));
    });
    if (manualBrowser) await t.test('manual collection is visible in the real browser without confirming scheduler health', async () => {
      const { seedBrowserSettings, proveHostedWorkflowBrowser } = await import('./test-fixtures/hosted-workflow-browser.mjs');
      await seedBrowserSettings(admin, [a, b]);
      const runs = [];
      for (const workspace of [a, b]) {
        const response = await towerFetch.fetch(origin + '/api/workflows', { headers: {
          ...headers(workspace), cookie: otherCookie, [WORKSPACE_SESSION_HEADER]: otherSession,
        } });
        assert.equal(response.status, 200);
        runs.push((await response.json()).workflows.find(row => row.id === 'pull').latest.id);
      }
      await proveHostedWorkflowBrowser({ runtime, origin, cookie: otherCookie, workspaces: [a, b], runs, manual: true });
      assert.equal(outside, 0, JSON.stringify(outsideDetails));
    });
  } finally {
    const cleanup = await Promise.allSettled([...(runtime ? [runtime.dispose()] : []), ...(enginePool ? [enginePool.end()] : []), ...(admin ? [admin.end()] : [])]);
    if (owner) owner.close();
    assert.equal(existsSync(path.join(root, 'pg/data/postmaster.pid')), false, 'uncertain server cleanup retains fixture');
    for (const result of cleanup) if (result.status === 'rejected') throw result.reason;
    rmSync(root, { recursive: true, force: true });
    assert.equal(existsSync(root), false);
    t.diagnostic(JSON.stringify({ cleanup: { runtimeDisposed: runtime !== undefined, poolsClosed: true, ownedPostgresStopped: true, ownedFixtureAbsent: true } }));
  }
});
