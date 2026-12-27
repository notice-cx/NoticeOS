import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { readCustomerCapacityCommand, runCustomerCollectCommand, verifyComposeCustomerCollection } from '../deploy/compose/customer-entry.mjs';
import { startAttachedCustomer, startPreparedCustomer } from './local-customer-attach.mjs';
import { localCustomerOutbound } from './local-customer-egress.mjs';
import { startLocalCustomer } from './local-customer.mjs';
import { openCustomerOperating } from './local-customer-operating.mjs';
import { readCustomerGoogleArchiveScope } from './customer-schedule-tick.mjs';
import { startLocalCustomerSchedules } from './local-customer-schedules.mjs';
import { startPlan } from './start.mjs';
import { openDevelopmentStart } from './start-development.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';
import { customerBuild } from './test/customer-build.mjs';
import { availableCustomerPort } from './test/customer-ports.mjs';
import { skipWithoutPostgres } from './test/postgres-skip.mjs';
import { main as capacityMain } from './os-capacity.mjs';
import { sealedProviderSql } from './test-fixtures/customer-backup.mjs';

const property = '123456', project = '424242', laterProject = '525252', site = 'https://fixture.example/', asset = 'fixture-site', laterAsset = 'later-site';
const comingSite = 'https://coming.example/', comingAsset = 'coming-site', retiredAsset = 'retired-fixture';
const counterUrl = 'https://fixture.example/metrics';
const changedUrl = 'https://fixture.example/new-metrics';
const bg = 'https://ssl.bing.com/webmaster/api.svc/json/';
const posthog = 'https://us.posthog.com';
const clarity = 'https://www.clarity.ms/export-data/api/v1/project-live-insights?numOfDays=3&dimension1=URL';
const funnel = 'https://analyticsdata.googleapis.com/v1alpha/properties/' + property + ':runFunnelReport';
const ga4 = 'https://analyticsdata.googleapis.com/v1beta/properties/' + property + ':runReport';
const gsc = 'https://www.googleapis.com/webmasters/v3/sites/' + encodeURIComponent(site) + '/searchAnalytics/query';
const now = Date.parse('2026-11-17T12:00:00Z');

test('extended archive transport permits only the opted-in read operations', async () => {
  const calls = [];
  const transport = async (url, { method, redirect }) => {
    assert.equal(redirect, 'manual');
    calls.push([method, url]);
    return new Response(null, { status: 307, headers: { location: 'https://elsewhere.example/' } });
  };
  const requests = [['POST', funnel], ['GET', bg + 'GetFeeds?apikey=synthetic&siteUrl=' + encodeURIComponent(site)],
    ['POST', posthog + '/api/projects/' + project + '/query/'], ['GET', clarity]];
  const core = localCustomerOutbound({ googleDaily: true, collectorProviders: ['bing-webmaster'], transport });
  for (const [method, url] of requests) assert.equal((await core(new Request(url, { method }))).status, 403);
  const enabled = localCustomerOutbound({ googleDaily: true, extendedArchives: true, collectorProviders: ['bing-webmaster', 'posthog', 'clarity'], transport });
  for (const [method, url] of requests) assert.equal((await enabled(new Request(url, { method }))).status, 502);
  // The 20-minute live read that keeps the Today chart's minutes is part of Google's daily collection.
  const realtime = ['POST', ga4.replace('runReport', 'runRealtimeReport')];
  for (const outbound of [core, enabled]) assert.equal((await outbound(new Request(realtime[1], { method: realtime[0] }))).status, 502);
  assert.equal((await localCustomerOutbound({ transport })(new Request(realtime[1], { method: realtime[0] }))).status, 403);
  for (const [method, url] of [
    ['GET', clarity + '&dimension2=Country'],
    ['POST', posthog + '/api/projects/' + project + '/'], ['GET', bg + 'SubmitUrl?apikey=synthetic&siteUrl=' + encodeURIComponent(site)],
    ['POST', funnel.replace('analyticsdata.googleapis.com', 'elsewhere.example')],
  ]) assert.equal((await enabled(new Request(url, { method }))).status, 403);
  assert.deepEqual(calls, [...requests, realtime, realtime]);
});

const schedules = {
  freshness: { enabled: false, cron: '0 * * * *' },
  counters: { enabled: false, cron: '0 * * * *' },
  'site-counters': { enabled: true, cron: '* * * * *' },
  'signal-dumps': { enabled: true, cron: '0 * * * *' },
  pull: { enabled: false, cron: '30 2 * * *' },
  'panel-refresh': { enabled: false, cron: '10 13 * * *' },
  posthog: { enabled: true, cron: '0 * * * *' },
  clarity: { enabled: true, cron: '0 * * * *' },
  // Once, at the first start: a second live read would rest on the platform cache's timing.
  'ga4-realtime': { enabled: true, cron: '0 12 * * *' },
};
const definition = {
  id: 'signup', label: 'Signup', kind: 'funnel', status: 'active', goal: 'Create an account', version: 1,
  steps: [
    { id: 'view', label: 'View', alternatives: [{ eventName: 'page_view', pagePath: '/join' }] },
    { id: 'complete', label: 'Complete', alternatives: [{ eventName: 'sign_up' }] },
  ],
};
const quota = { tokensPerDay: { consumed: 1, remaining: 100000 }, tokensPerHour: { consumed: 1, remaining: 20000 } };
const countConfig = (url, enabled = true) => ({ assets: { [asset]: { source: { kind: 'prometheus', url, enabled },
  cards: [{ metric: 'signups', counter: 'signups', label: 'Signups' }, { metric: 'recipes', counter: 'recipes', label: 'Recipes' }] } } });

test('the native customer schedule continues scoped counters and free archive families once per occurrence', { timeout: 150_000 }, async t => {
  const root = testFixtureRoot('n-customer-archives-');
  const build = customerBuild(root);
  const source = startPlan({ dir: path.join(root, 'source'), port: await availableCustomerPort() });
  const attached = startPlan({ dir: path.join(root, 'runtime'), port: source.port });
  let db, app, archiveBucket, clock = now, counterFailure = false, clarityFailure = false, failDay;
  let rejectGscToken = false, gscAuthRejected = false;
  const requests = [];
  let unexpected = 0;
  const key = () => randomBytes(24).toString('base64url');
  const tokens = { access: key(), bing: key(), posthog: key(), clarity: key(), laterClarity: key(), counters: key() };
  const transport = async (input, init) => {
    const url = new URL(input);
    const bearer = new Headers(init.headers).get('authorization');
    if (url.href === counterUrl) {
      assert.equal(bearer, 'Bearer ' + tokens.counters);
      requests.push('counter');
      return new Response(counterFailure ? null : 'd1_row_count{table="signups"} 90\nd1_row_count{table="recipes"} 12',
        { status: counterFailure ? 503 : 200 });
    }
    if (url.href === 'https://oauth2.googleapis.com/token') {
      const claims = new URLSearchParams(Buffer.from(init.body).toString()).get('assertion')?.split('.')[1];
      assert.ok(claims);
      const scope = JSON.parse(Buffer.from(claims, 'base64url')).scope;
      assert.ok(scope.endsWith('analytics.readonly') || scope.endsWith('webmasters.readonly'));
      requests.push('token');
      return Response.json({ access_token: tokens.access, expires_in: 3600 });
    }
    if ([ga4, funnel, gsc].includes(url.href)) {
      assert.equal(bearer, 'Bearer ' + tokens.access);
      const body = JSON.parse(Buffer.from(init.body).toString());
      if (url.href === funnel) {
        requests.push('funnel');
        return Response.json({ propertyQuota: quota, funnelTable: { dimensionHeaders: [{ name: 'funnelStepName' }],
          metricHeaders: [{ name: 'activeUsers' }], rows: definition.steps.map(({ id }, i) => ({
            dimensionValues: [{ value: (i + 1) + '. ' + id }], metricValues: [{ value: i === 0 ? '100' : '25' }],
          })) } });
      }
      if (url.href === gsc) {
        const family = body.dimensions.join('/');
        requests.push('gsc/' + family);
        if (rejectGscToken && !gscAuthRejected) {
          gscAuthRejected = true;
          return Response.json({ error: { message: 'Synthetic expired token' } }, { status: 401 });
        }
        if (family === 'page/country') return Response.json({ error: { message: 'Synthetic temporary error' } }, { status: 503 });
        return Response.json({ rows: [] });
      }
      requests.push('ga4');
      if (failDay !== undefined && body.dateRanges?.[0].startDate === failDay) return Response.json({ error: { message: 'Synthetic error' } }, { status: 503 });
      return Response.json({ propertyQuota: quota, metadata: { currencyCode: 'USD', timeZone: 'UTC' },
        dimensionHeaders: body.dimensions ?? [], metricHeaders: body.metrics ?? [], rowCount: 0, rows: [] });
    }
    if (url.origin === 'https://ssl.bing.com') {
      const method = url.pathname.split('/').at(-1);
      assert.equal(url.searchParams.get('apikey'), tokens.bing);
      requests.push(method);
      if (method === 'GetUserSites') return Response.json({ d: [{ Url: site }, { Url: comingSite }] });
      assert.ok([site, comingSite].includes(url.searchParams.get('siteUrl')));
      return Response.json({ d: [] });
    }
    if (url.href === posthog + '/api/projects/' + project + '/') {
      assert.equal(bearer, 'Bearer ' + tokens.posthog);
      requests.push('posthog-project');
      return Response.json({ timezone: 'UTC' });
    }
    if (url.href === posthog + '/api/projects/' + project + '/query/') {
      assert.equal(bearer, 'Bearer ' + tokens.posthog);
      const family = JSON.parse(Buffer.from(init.body).toString()).name;
      requests.push(family);
      if (family === 'noticeos:posthog-web-daily') {
        return Response.json({ results: [], columns: ['date', 'pageviews', 'people', 'sessions', 'estimated_pageviews', 'sampled_events', 'estimated_sessions'] });
      }
      return Response.json({ type: 'throttled_error', code: 'api_queries_budget_exceeded' },
        { status: 429, headers: { 'retry-after': '1800' } });
    }
    if (url.href === clarity) {
      const first = bearer === 'Bearer ' + tokens.clarity;
      assert.ok(first || bearer === 'Bearer ' + tokens.laterClarity);
      requests.push(first ? 'clarity' : 'clarity-later');
      if (first && clarityFailure) return new Response(null, { status: 503 });
      return Response.json([{ metricName: 'Traffic', information: [{ Url: site, totalSessionCount: '2' }] }]);
    }
    if (url.href === ga4.replace('runReport', 'runRealtimeReport')) {
      assert.equal(bearer, 'Bearer ' + tokens.access);
      requests.push('ga4-realtime');
      const [dimension, rows] = JSON.parse(Buffer.from(init.body).toString()).dimensions
        ? ['minutesAgo', [['01', '4']]] : ['dateRange', [['last_5_minutes', '1'], ['last_30_minutes', '4']]];
      return Response.json({ dimensionHeaders: [{ name: dimension }], metricHeaders: [{ name: 'activeUsers' }],
        rows: rows.map(([value, users]) => ({ dimensionValues: [{ value }], metricValues: [{ value: users }] })) });
    }
    unexpected++;
    throw new Error('Unexpected synthetic provider operation');
  };
  const write = (workspaceId, name, body) => db.cluster.run(
    "UPDATE noticeos.config_documents SET body=:'body'::json WHERE workspace_id=:'workspace'::uuid AND document_key=:'name'",
    { vars: { workspace: workspaceId, name, body: JSON.stringify(body) } });
  try {
    db = await skipWithoutPostgres(t, () => openDevelopmentStart(source, { profile: 'hosted' }));
    if (!db) return;
    app = await startLocalCustomer(source, db, { build });
    const [east, west] = app.workspaces;
    const keys = JSON.parse(readFileSync(path.join(db.customer, 'settings.json'), 'utf8'));
    const register = { assets: { [asset]: { 'bing-webmaster': { status: 'live' }, posthog: { host: 'us', projectId: project } } } };
    for (const { workspaceId } of app.workspaces) {
      db.cluster.run("INSERT INTO noticeos.assets(workspace_id,asset_id,display_name,domain,status,list_position) VALUES (:'workspace'::uuid,:'asset','Fixture','fixture.example','onboarding',1)",
        { vars: { workspace: workspaceId, asset } });
      write(workspaceId, 'constants', { schedules });
      write(workspaceId, 'integrations', register);
      write(workspaceId, 'counters', countConfig(counterUrl));
    }
    db.cluster.run(`INSERT INTO noticeos.assets(workspace_id,asset_id,display_name,domain,status,list_position) VALUES
      (:'workspace'::uuid,:'later','Later','later.example','live',2),
      (:'workspace'::uuid,:'coming','Coming','coming.example','pre-launch',3),
      (:'workspace'::uuid,:'retired','Retired','retired.example','retired',4)`,
    { vars: { workspace: east.workspaceId, later: laterAsset, coming: comingAsset, retired: retiredAsset } });
    register.assets[laterAsset] = { ga4: { status: 'skipped' }, 'bing-webmaster': { status: 'skipped' }, posthog: { host: 'us', projectId: laterProject } };
    write(east.workspaceId, 'integrations', register);
    write(east.workspaceId, 'value-events', { assets: { [asset]: { journeys: [definition] } } });
    db.cluster.run("INSERT INTO noticeos.assets(workspace_id,asset_id,display_name,status,is_os,list_position) VALUES (:'workspace'::uuid,'fixture-os','Fixture OS','live',true,5)",
      { vars: { workspace: east.workspaceId } });
    const owed = `ga4:journeys-${'a'.repeat(64)}:2026-10-15`;
    db.cluster.run(`INSERT INTO noticeos.flags(workspace_id,flag_number,asset_id,fired_at,severity,kind,rule_id,rule_inputs)
      SELECT workspace_id,1,asset_id,'2026-10-16','warn','anomaly','os-egress-down',:'inputs'::jsonb
      FROM noticeos.assets WHERE workspace_id=:'workspace'::uuid AND is_os`,
    { vars: { workspace: east.workspaceId, inputs: JSON.stringify({
      lanes: { 'signal-dumps': { unmeasuredAssets: [asset], parts: { [asset]: [owed] }, lastFailedAt: '2026-10-16T00:00:00Z' } },
    }) } });
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    for (const [provider, fields] of [
      ['google', { GOOGLE_SIGNAL_ACCOUNTS: JSON.stringify({ archive: {
        service_account_b64: Buffer.from(JSON.stringify({ client_email: 'fixture@example.test',
          private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) })).toString('base64'),
        properties: { [asset]: { ga4_property_id: property, gsc_site_url: site, time_zone: 'UTC' },
          [laterAsset]: { ga4_property_id: property }, [retiredAsset]: { ga4_property_id: property } },
      } }) }],
      ['bing-webmaster', { BING_WEBMASTER_API_KEY: tokens.bing }],
      ['posthog', { POSTHOG_KEYS: JSON.stringify({ [asset]: tokens.posthog, [laterAsset]: tokens.posthog }) }],
      ['clarity', { CLARITY_TOKENS: JSON.stringify({ [asset]: tokens.clarity, [laterAsset]: tokens.laterClarity }) }],
    ]) db.cluster.run(sealedProviderSql(east.workspaceId, keys.credentialsKey, provider, fields));
    const check = (workspaceId, collectorProviders) => verifyComposeCustomerCollection({ address: db.address, workspaces: [{ workspaceId }], collectorProviders });
    assert.match((await check(west.workspaceId, ['clarity'])).join('\n'), /^Microsoft Clarity is on and waits for a connection\./u);
    assert.deepEqual(await check(west.workspaceId, []), []);
    assert.deepEqual(await check(east.workspaceId, ['clarity']), []);
    const file = path.join(root, 'settings.json');
    writeFileSync(file, JSON.stringify({
      format: 'noticeos-customer-operating/1', database: { app: db.address, identity: db.identityDatabase, grant: db.grantConnectionString },
      identitySecret: keys.identitySecret, credentialsKey: keys.credentialsKey, workspaces: app.workspaces.map(({ workspaceId, serviceId }) => ({ workspaceId, serviceId })),
      mailRecipients: app.workspaces.map(({ email }) => email), googleDaily: true, extendedArchives: true,
      collectorProviders: ['bing-webmaster', 'posthog', 'clarity'], sitePulls: [{ workspaceId: west.workspaceId, asset, token: tokens.counters, urls: [counterUrl] }],
    }), { mode: 0o600 });
    const restart = async ({ manualClock = false } = {}) => {
      await app.close(); app = undefined;
      app = await startAttachedCustomer(attached, file, { build, collectorTransport: transport,
        async startSchedules(options) {
          archiveBucket = options.bucket;
          if (manualClock) {
            t.mock.timers.enable({ apis: ['setInterval'] });
          } else {
            const [eastScope, westScope] = await Promise.all([east, west].map(binding => readCustomerGoogleArchiveScope(options.worker, binding)));
            assert.deepEqual(eastScope, [{ asset, provider: 'ga4' }, { asset, provider: 'gsc' }]);
            assert.deepEqual(westScope, []);
            await assert.rejects(readCustomerGoogleArchiveScope(options.worker, { ...east, workspaceId: randomUUID() }));
          }
          return startLocalCustomerSchedules({ ...options, now: () => clock });
        } });
      await app.whenIdle();
    };
    const archives = () => db.cluster.sql("SELECT r.workspace_id,r.asset_id,integration,report,status,object_key FROM noticeos.archive_runs r LEFT JOIN noticeos.archive_objects USING(workspace_id,object_seq) ORDER BY r.run_seq");
    const readings = () => db.cluster.sql('SELECT workspace_id,metric,value,observed_at FROM noticeos.counter_readings ORDER BY metric');
    await restart();
    const collected = archives(), savedCounters = readings(), count = requests.length;
    const families = new Set(collected.filter(row => row.status === 'success').map(row => row.integration + '/' + row.report));
    for (const family of ['ga4/traffic-sources', 'gsc/device', 'bing-webmaster/feeds', 'bing-webmaster/queries',
      'bing-webmaster/pages', 'bing-webmaster/crawl-stats', 'posthog/web-daily', 'clarity/url-3d']) assert.ok(families.has(family), family);
    assert.ok([...families].some(family => family.startsWith('ga4/journeys-')));
    assert.ok(collected.some(row => row.integration === 'gsc' && row.report === 'page-country' && row.status === 'error'));
    assert.ok(collected.some(row => row.integration === 'posthog' && row.status === 'error'));
    assert.ok(collected.some(row => row.asset_id === comingAsset && row.integration === 'bing-webmaster' && row.status === 'success'));
    assert.ok(collected.every(row => row.asset_id !== retiredAsset && (row.asset_id !== laterAsset || row.integration === 'clarity')));
    assert.deepEqual(db.cluster.sql("SELECT resolved_at IS NULL AS unresolved FROM noticeos.flags WHERE rule_id='os-egress-down'"), [{ unresolved: 't' }]);
    assert.ok(collected.every(row => row.workspace_id === east.workspaceId &&
      (row.status === 'error' || row.object_key?.startsWith('workspaces/' + east.workspaceId + '/raw/'))));
    for (const integration of ['ga4', 'gsc', 'bing-webmaster', 'posthog', 'clarity']) {
      const published = collected.find(row => row.integration === integration && row.status === 'success');
      const object = await archiveBucket.head(published.object_key);
      assert.ok(object?.size > 0, integration);
    }
    // The archives' two tokens, and the live read's own.
    assert.equal(requests.filter(call => call === 'token').length, 3);
    // The live read keeps its 30 minutes for the Today chart, for the one site it maps, in its own workspace.
    assert.deepEqual(requests.filter(call => call === 'ga4-realtime'), ['ga4-realtime', 'ga4-realtime']);
    assert.deepEqual(db.cluster.sql('SELECT workspace_id,asset_id FROM noticeos.live_traffic_readings'),
      [{ workspace_id: east.workspaceId, asset_id: asset }]);
    assert.equal(requests.filter(call => call === 'posthog-project').length, 1);
    assert.equal(requests.filter(call => call.startsWith('noticeos:posthog-')).length, 2);
    assert.deepEqual(requests.filter(call => call.startsWith('clarity')), ['clarity', 'clarity-later']);
    assert.deepEqual(savedCounters.map(row => [row.workspace_id, row.metric, row.value]),
      [[west.workspaceId, 'recipes', '12'], [west.workspaceId, 'signups', '90']]);
    assert.deepEqual(db.cluster.sql('SELECT pulse_id FROM noticeos.pulses'), []);
    await restart({ manualClock: true });
    assert.equal(requests.length, count);
    assert.deepEqual(archives(), collected);
    assert.deepEqual(readings(), savedCounters);
    // Keep the completed-occurrence restart above. For subsequent changes,
    // run the real minute timer on that same server and wait for its work.
    const tick = async at => {
      clock = at;
      t.mock.timers.tick(60_000);
      await app.whenIdle();
    };
    counterFailure = true;
    await tick(clock + 60_000);
    assert.deepEqual(requests.slice(count), ['counter']);
    assert.deepEqual(readings(), savedCounters);
    write(west.workspaceId, 'counters', countConfig(changedUrl));
    await tick(clock + 60_000);
    assert.equal(requests.length, count + 1);
    write(west.workspaceId, 'counters', countConfig(counterUrl, false));
    await tick(clock + 60_000);
    assert.equal(requests.length, count + 1);
    assert.deepEqual(readings(), savedCounters);
    // No request is only meaningful if the scheduler processed both config changes.
    const counters = db.cluster.sql(`SELECT split_part(occurrence,'/',1) AS at, state
      FROM noticeos.hosted_job_occurrences WHERE lane='site-counters' ORDER BY occurrence`);
    assert.deepEqual(counters, ['succeeded', 'exhausted', 'succeeded', 'succeeded'].map((state, minute) => ({
      at: new Date(now + minute * 60_000).toISOString(), state,
    })));
    // The owner's switch is read by the run itself: the jobs planned at the last hour still name this source.
    write(west.workspaceId, 'counters', countConfig(counterUrl));
    const switches = off => db.cluster.run(`INSERT INTO noticeos.config_documents(workspace_id,document_key,body,version,updated_by,updated_at)
      VALUES (:'workspace'::uuid,'collection-sources',:'body'::json,1,'fixture',now())
      ON CONFLICT (workspace_id,document_key) DO UPDATE SET body=excluded.body,version=config_documents.version+1`,
    { vars: { workspace: west.workspaceId, body: JSON.stringify({ off }) } });
    switches(['site-reports']);
    await tick(clock + 60_000);
    assert.equal(requests.length, count + 1);
    switches([]);
    await tick(clock + 60_000);
    assert.deepEqual(requests.slice(count), ['counter', 'counter']);
    register.assets[laterAsset].posthog.status = 'skipped';
    write(east.workspaceId, 'integrations', register);
    clarityFailure = true;
    rejectGscToken = true;
    await tick(now + 3_600_000);
    assert.equal(gscAuthRejected, true);
    assert.equal(requests.slice(count).filter(call => call === 'token').length, 3);
    assert.equal(requests.slice(count).filter(call => call === 'GetQueryStats' || call === 'GetPageStats').length, 0);
    const recent = archives().slice(collected.length);
    assert.ok(recent.some(row => row.integration === 'bing-webmaster' && row.status === 'unchanged'
      && collected.some(old => old.object_key === row.object_key)));
    assert.ok(recent.some(row => row.integration === 'clarity' && row.asset_id === asset && row.status === 'error'));
    assert.ok(recent.some(row => row.integration === 'clarity' && row.asset_id === laterAsset && row.status === 'unchanged'
      && collected.some(old => old.object_key === row.object_key)));
    assert.deepEqual(readings(), savedCounters);
    // Past days, asked for by the operator's command inside the container of an app that serves one workspace.
    t.mock.timers.reset();
    await app.close(); app = undefined;
    const settings = JSON.parse(readFileSync(file, 'utf8')), operatorToken = key();
    const owned = ({ workspaceId }) => workspaceId === east.workspaceId;
    writeFileSync(file, JSON.stringify({ ...settings, workspaces: settings.workspaces.filter(owned), sitePulls: [] }), { mode: 0o600 });
    const artifactRoot = path.join(root, 'artifact');
    await build(root, artifactRoot);
    app = await startPreparedCustomer(attached, await openCustomerOperating(attached, file), { collectorTransport: transport,
      deployment: { artifactRoot, bridgePeer: '127.0.0.1', listenPort: attached.port, operatorToken },
      startSchedules: options => startLocalCustomerSchedules({ ...options, now: () => clock }) });
    await app.whenIdle();
    const inside = '127.0.0.1:5173', url = `http://127.0.0.1:${attached.port}/_noticeos/collect`;
    const send = (target, options, done) => { assert.equal(target, `http://${inside}/_noticeos/collect`); return httpRequest(url, { ...options, agent: false }, done); };
    const command = async (families = 'visitor-devices', start = '2026-10-01', end = '2026-10-03', site = asset) => {
      const lines = [];
      const missing = await runCustomerCollectCommand(['--asset', site, '--families', families, '--start', start, '--end', end],
        { operatorToken, send, now: () => clock, out: line => lines.push(line) });
      return [missing, lines.join('\n')];
    };
    const before = requests.length;
    failDay = '2026-10-02';
    const [missing, said] = await command();
    assert.equal(missing, 1);
    assert.match(said, /2 collected, 0 already saved, 1 missing\.\n {2}Missing: 2026-10-02\n.*ga4_dump_http_503/u);
    failDay = undefined;
    clock += 1000;
    const [left, again] = await command();
    assert.equal(left, 0);
    assert.match(again, /1 collected, 2 already saved, 0 missing/u);
    assert.equal(requests.slice(before).filter(call => call === 'ga4').length, 4);
    assert.deepEqual(db.cluster.sql(`SELECT report_date::text AS day,status FROM noticeos.archive_runs WHERE report='visitor-devices'
      AND report_date<'2026-11-01' ORDER BY run_seq`).map(row => [row.day, row.status]),
    [['2026-10-01', 'success'], ['2026-10-02', 'error'], ['2026-10-03', 'success'], ['2026-10-02', 'success']]);
    assert.equal(db.cluster.sql(`SELECT count(*) AS n FROM noticeos.hosted_job_occurrences WHERE lane='signal-dumps' AND occurrence LIKE 'manual/%'`)[0].n, '2');

    // The day is saved, but the history could not confirm the run, so the command does not report success.
    db.cluster.run(`CREATE FUNCTION public.lose_confirmation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture'; END $$;
      CREATE TRIGGER lose_confirmation BEFORE UPDATE ON noticeos.hosted_job_occurrences FOR EACH ROW
        WHEN (OLD.effect_step IS NOT NULL AND NEW.effect_step IS NULL AND NEW.state='running') EXECUTE FUNCTION public.lose_confirmation()`);
    clock += 1000;
    await assert.rejects(command('visitor-landings', '2026-10-01', '2026-10-01'), /ended before it could name the missing days/u);
    db.cluster.run('DROP FUNCTION public.lose_confirmation() CASCADE');
    clock += 1000;
    assert.match((await command('visitor-landings', '2026-10-01', '2026-10-01'))[1], /0 collected, 1 already saved, 0 missing/u);

    // The operator's size report: this workspace's tables, with nothing the other workspace stored.
    const sizes = `http://127.0.0.1:${attached.port}/_noticeos/capacity`;
    const capacity = async (...args) => {
      let text = '';
      const status = await capacityMain(args, { out: { write: value => { text += value; } }, env: { ...process.env, NOTICEOS_HOME: attached.home },
        customer: () => readCustomerCapacityCommand({ operatorToken, send: (target, options, done) => {
          assert.equal(target, `http://${inside}/_noticeos/capacity`);
          return httpRequest(sizes, { ...options, agent: false }, done);
        } }) });
      assert.equal(status, 0);
      return text;
    };
    const rows = table => Number(db.cluster.sql(`SELECT count(*) AS n FROM noticeos.${table} WHERE workspace_id='${east.workspaceId}'`)[0].n);
    const report = await capacity();
    assert.match(report, /^ {2}database +[\d.]+ MB on disk, every workspace and index together$/mu);
    assert.match(report, new RegExp(`^ {2}archive_runs +history +${rows('archive_runs')} +[\\d.]+ KB +[\\d.,]+ +[\\d.]+ K?B `, 'mu'));
    assert.match(report, /^ +bucket: not measured per workspace; every workspace on this server shares it$/mu);
    const { workspaces: [measured, ...others] } = JSON.parse(await capacity('--json'));
    assert.deepEqual(others, []);
    assert.equal(measured.address, db.cluster.sql(`SELECT slug FROM noticeos.workspaces WHERE workspace_id='${east.workspaceId}'`)[0].slug);
    for (const table of ['archive_runs', 'hosted_job_occurrences', 'assets']) {
      assert.equal(measured.inventory.tables.find(({ name }) => name === table).rows, rows(table), table);
    }

    const spent = requests.length;
    for (const other of [laterAsset, retiredAsset, 'unknown.example']) {
      await assert.rejects(command('visitor-landings', '2026-10-01', '2026-10-03', other), /may be archived, or not connected/u, other);
    }
    // The app checks each request itself, whatever the command refused first.
    const days = { asset, families: ['visitor-landings'], start: '2026-10-01', end: '2026-10-03' };
    const post = (body, headers = {}, target = url) => new Promise((resolve, reject) => {
      const text = body === undefined ? '' : JSON.stringify(body);
      const call = httpRequest(target, { method: 'POST', agent: false, headers: { host: inside, authorization: `Bearer ${operatorToken}`,
        'content-type': 'application/json', 'content-length': Buffer.byteLength(text), ...headers } }, response => { response.resume(); resolve(response.statusCode); });
      call.once('error', reject);
      call.end(text);
    });
    for (const outside of [{ host: new URL(app.publicOrigin).host }, { host: 'noticeos:5173' }, { origin: app.publicOrigin }, { authorization: 'Bearer wrong' }]) {
      assert.equal(await post(days, outside), 403, JSON.stringify(outside));
      assert.equal(await post(undefined, outside, sizes), 403, JSON.stringify(outside));
    }
    for (const wrong of [{ families: ['pages-screens'] }, { families: ['visitor-devices', 'visitor-landings'] }, { end: '2026-11-17' },
      { start: '2026-10-04' }, { start: '2026-08-01' }, { asset: undefined }, { report: 'visitor-landings' }]) {
      assert.equal(await post({ ...days, ...wrong }), 422, JSON.stringify(wrong));
    }
    assert.equal(requests.length, spent);
    assert.equal(unexpected, 0);
    t.diagnostic(`Initial collection made ${count} synthetic requests and published ${collected.filter(row => row.status === 'success').length} archives. Completed-occurrence restart made zero requests.`);
  } finally {
    try { await app?.close(); } finally { db?.close(); }
    if (!existsSync(path.join(source.home, '.local', 'customer-postgres', 'data', 'postmaster.pid'))) rmSync(root, { recursive: true, force: true });
  }
});
