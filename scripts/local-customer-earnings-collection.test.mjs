import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { verifyComposeCustomerCollection } from '../deploy/compose/customer-entry.mjs';
import { WORKSPACE_SELECTION_HEADER } from './browser-request-policy.mjs';
import { localCustomerOutbound } from './local-customer-egress.mjs';
import { startAttachedCustomer } from './local-customer-attach.mjs';
import { startLocalCustomer } from './local-customer.mjs';
import { startLocalCustomerSchedules } from './local-customer-schedules.mjs';
import { startPlan } from './start.mjs';
import { openDevelopmentStart } from './start-development.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';
import { sealedProviderSql } from './test-fixtures/customer-backup.mjs';
import { customerBuild } from './test/customer-build.mjs';
import { browser, signIn } from './test/customer-browser.mjs';
import { availableCustomerPort } from './test/customer-ports.mjs';
import { skipWithoutPostgres } from './test/postgres-skip.mjs';

const JOBS = ['adsense', 'crux', 'mercury', 'tempo-mpp'];
const shop = 'shop.example.test', blog = 'blog.example.test';
const adsenseSite = 'accounts/pub-123/sites/site-1';
const bank = 'https://api.mercury.com/api/v1/';
const adsense = 'https://adsense.googleapis.com/v2/';
const googleToken = 'https://oauth2.googleapis.com/token';
const crux = 'https://chromeuxreport.googleapis.com/v1/records:queryRecord';
const tempoRpc = 'https://rpc.tempo.xyz/';
const saleUrl = `https://${shop}/api/internal/tempo-sales`;
const wallet = '0x' + '01'.repeat(20), payer = '0x' + '02'.repeat(20), dollar = '0x20c' + '0'.repeat(37), hash = '0x' + 'ab'.repeat(32);
const block = 100, realm = 'paid.example.test';
// mppx's Attribution.encode({ challengeId: 'fixture-14', serverId: realm }).
const memo = '0xef1ed7120149a08e95bb3451d628f7000000000000000000002e00cd2263b6fa';
const key = () => randomBytes(24).toString('base64url');

const post = (url, body, headers = {}) => new Request(url, { method: 'POST', headers, body });
const get = (url, token = 'fixture') => new Request(url, { headers: token ? { authorization: 'Bearer ' + token } : {} });
const form = grant => post(googleToken, new URLSearchParams({ grant_type: grant, refresh_token: 'fixture' }));
const rpc = method => post(tempoRpc, JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: [] }), { 'content-type': 'application/json' });
const sale = saleUrl + '?chainId=4217&hash=' + hash + '&logIndex=14';
const report = adsense + 'accounts/pub-123/reports:generate?dateRange=CUSTOM&metrics=ESTIMATED_EARNINGS&dimensions=DATE&dimensions=OWNED_SITE_ID&startDate.year=2026';

test('bank, AdSense, Tempo and page speed requests reach only their own reads, and only while the server approves the source', async () => {
  const sent = [];
  const transport = async (url, { method }) => { sent.push(method + ' ' + url); return new Response(null, { status: 307, headers: { location: 'https://elsewhere.example/' } }); };
  const siteChecks = [{ origins: ['https://' + shop] }];
  const own = {
    mercury: () => [get(bank + 'accounts?limit=1&order=asc'), get(bank + 'transactions?limit=500&order=asc&start=2026-10-01&end=2026-11-01&start_after=1')],
    adsense: () => [form('refresh_token'), get(adsense + adsenseSite), get(report)],
    'tempo-mpp': () => [...['eth_chainId', 'eth_getBlockByNumber', 'eth_call', 'eth_getLogs', 'eth_getTransactionReceipt'].map(rpc), get(sale)],
    crux: () => [post(crux, '{}', { 'x-goog-api-key': 'fixture' })],
  };
  for (const [provider, requests] of Object.entries(own)) {
    const others = localCustomerOutbound({ transport, siteChecks, collectorProviders: Object.keys(own).filter(name => name !== provider) });
    for (const request of requests()) assert.equal((await others(request)).status, 403, `${provider} is off: ${request.url}`);
    assert.deepEqual(sent, []);
    const approved = localCustomerOutbound({ transport, siteChecks, collectorProviders: [provider] });
    for (const request of requests()) assert.equal((await approved(request)).status, 502, `${request.url} is sent, and its redirect is not followed`);
    assert.equal(sent.splice(0).length, requests().length);
  }
  const all = localCustomerOutbound({ transport, siteChecks, collectorProviders: Object.keys(own) });
  for (const refused of [
    get(bank + 'account/1/cards'), get(bank + 'accounts?limit=1&extra=1'), get(bank + 'accounts', null), post(bank + 'transactions', '{}', { authorization: 'Bearer fixture' }),
    form('authorization_code'), post(googleToken + '?x=1', new URLSearchParams({ grant_type: 'refresh_token' })),
    get(adsense + 'accounts'), get(adsense + 'accounts/pub-123/payments'), get(report + '&languageCode=en'), get(report, null),
    post(crux, '{}'), post(crux + '?key=fixture', '{}', { 'x-goog-api-key': 'fixture' }),
    rpc('eth_sendRawTransaction'), post(tempoRpc, '[{"method":"eth_chainId"}]'), post(tempoRpc, 'not json'), post('https://rpc.example/', '{"method":"eth_chainId"}'),
    get(sale + '&all=1'), get(sale.replace(shop, blog)), get(sale.replace('/api/internal/tempo-sales', '/api/internal/customers')),
  ]) assert.equal((await all(refused)).status, 403, `${refused.method} ${refused.url}`);
  assert.deepEqual(sent, []);
});

function fakeProviders(secrets) {
  const calls = [], failing = new Set();
  const word = value => value.replace(/^0x/u, '').padStart(64, '0');
  const amount = '0x' + word((500_000).toString(16)), at = '0x' + block.toString(16);
  const transfer = { address: dollar, transactionHash: hash, blockNumber: at, data: amount };
  const logs = [
    { ...transfer, logIndex: '0xd', topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', '0x' + word(payer), '0x' + word(wallet)] },
    { ...transfer, logIndex: '0xe', topics: ['0x57bc7354aa85aed339e000bccffabbc529466af35f0772c8f8ee1145927de7f0', '0x' + word(payer), '0x' + word(wallet), memo] },
  ];
  const tempo = ({ method, params }) => {
    switch (method) {
      case 'eth_chainId': return '0x1079';
      case 'eth_getBlockByNumber': return { number: at, timestamp: '0x' + (Date.parse('2026-11-15T17:00:00Z') / 1000).toString(16) };
      case 'eth_call': return params[0].data === '0x313ce567' ? '0x' + word('6') : '0x' + word('20') + word('3') + '555344'.padEnd(64, '0');
      case 'eth_getLogs': return [logs[1]];
      case 'eth_getTransactionReceipt': return { status: '0x1', transactionHash: hash, blockNumber: at, logs };
      default: return assert.fail('Unexpected chain call');
    }
  };
  return { calls, failing, of: job => calls.filter(call => call === job).length, async transport(input, init) {
    const url = new URL(input), headers = new Headers(init.headers), auth = headers.get('authorization');
    const body = () => Buffer.from(init.body).toString();
    const answer = (job, token, build) => {
      calls.push(job);
      assert.equal(auth, token === null ? null : 'Bearer ' + token);
      return failing.has(job) ? new Response(null, { status: 503 }) : Response.json(build());
    };
    if (url.href.startsWith(bank)) return answer('mercury', secrets.mercury, () => url.pathname.endsWith('/accounts')
      ? { accounts: [{ id: '10000000-0000-4000-8000-000000000001', type: 'mercury', kind: 'checking', name: 'Operating', status: 'active', currentBalance: 1250.29, availableBalance: 1100.01 }], page: { nextPage: null } }
      : { transactions: [], page: { nextPage: null } });
    if (url.href === googleToken) {
      assert.equal(new URLSearchParams(body()).get('refresh_token'), secrets.adsense);
      return answer('adsense', null, () => ({ access_token: 'fixture-access', scope: 'https://www.googleapis.com/auth/adsense.readonly', expires_in: 3600 }));
    }
    if (url.href === adsense + adsenseSite) return answer('adsense', 'fixture-access', () => ({ name: adsenseSite, domain: shop, reportingDimensionId: 'site:1', state: 'READY' }));
    if (url.origin + url.pathname === adsense + 'accounts/pub-123/reports:generate') return answer('adsense', 'fixture-access', () => {
      const day = ['year', 'month', 'day'].map(part => url.searchParams.get('endDate.' + part).padStart(2, '0')).join('-');
      return { totalMatchedRows: '1', headers: [{ name: 'DATE' }, { name: 'OWNED_SITE_ID' }, { name: 'ESTIMATED_EARNINGS', currencyCode: 'USD' }],
        rows: [{ cells: [{ value: day }, { value: 'site:1' }, { value: '1.23' }] }] };
    });
    if (url.href === crux) {
      assert.equal(headers.get('x-goog-api-key'), secrets.crux);
      assert.deepEqual(Object.keys(JSON.parse(body())).toSorted(), ['formFactor', 'metrics', 'origin']);
      return answer('crux', null, () => ({ record: { metrics: { largest_contentful_paint: { percentiles: { p75: 1800 } } } } }));
    }
    if (url.href === tempoRpc) {
      const call = JSON.parse(body());
      return answer('tempo-mpp', null, () => ({ jsonrpc: '2.0', id: call.id, result: tempo(call) }));
    }
    assert.equal(url.origin + url.pathname, saleUrl, 'only the approved product is asked about a sale');
    return answer('sale', secrets.sale, () => ({ asset: shop, chainId: 4217, hash, logIndex: 14, baseUnits: '500000', product: 'Fixture plan' }));
  } };
}

test('a customer workspace collects its bank, AdSense, Tempo and page speed on schedule once connected and approved', { timeout: 150_000 }, async t => {
  const root = testFixtureRoot('n-customer-earnings-');
  const build = customerBuild(root);
  const source = startPlan({ dir: path.join(root, 'source'), port: await availableCustomerPort() });
  const attached = startPlan({ dir: path.join(root, 'runtime'), port: source.port });
  let db, app, clock = Date.parse('2026-11-17T20:30:00Z');
  try {
    db = await skipWithoutPostgres(t, () => openDevelopmentStart(source, { profile: 'hosted' }));
    if (!db) return;
    app = await startLocalCustomer(source, db, { build });
    const [east, west] = app.workspaces;
    for (const person of [east, west]) await signIn(app, person, new URLSearchParams(new URL(person.url).hash.slice(1)).get('invitation'));
    db.cluster.run('DELETE FROM noticeos_identity.auth_rate_limit');
    const { identitySecret, credentialsKey } = JSON.parse(readFileSync(path.join(db.customer, 'settings.json'), 'utf8'));
    const secrets = { mercury: key(), adsense: key(), crux: key(), sale: key() };
    const tempoMpp = { chainId: 4217, wallet, token: dollar, startBlock: block, enabled: true, mappings: [{ realm, asset: shop }] };
    const register = enabled => ({ assets: { [shop]: { adsense: { status: 'live', adsenseSite } }, [blog]: { crux: { status: 'skipped' } } }, tempoMpp: { ...tempoMpp, enabled } });
    const write = (workspaceId, name, body) => db.cluster.run(
      "UPDATE noticeos.config_documents SET body=:'body'::json,version=version+1 WHERE workspace_id=:'workspace'::uuid AND document_key=:'name'",
      { vars: { workspace: workspaceId, name, body: JSON.stringify(body) } });
    // The other workspace has the same products and settings, and has connected nothing.
    for (const { workspaceId } of [east, west]) {
      for (const [position, asset] of [shop, blog].entries()) {
        db.cluster.run(`INSERT INTO noticeos.assets(workspace_id,asset_id,domain,display_name,status,list_position)
          VALUES (:'workspace'::uuid,:'asset',:'asset',:'asset','live',:'position'::int)`, { vars: { workspace: workspaceId, asset, position: String(position + 1) } });
      }
      write(workspaceId, 'constants', { schedules: { ...Object.fromEntries(JOBS.map(job => [job, { enabled: true, cron: '* * * * *' }])),
        ...Object.fromEntries(['hygiene', 'freshness', 'watch-windows'].map(job => [job, { enabled: false, cron: '0 4 * * *' }])) } });
      write(workspaceId, 'integrations', register(workspaceId === east.workspaceId));
    }
    // Milliseconds, as the app saves them: the bank's balances are kept only for the exact connection that was read.
    const connect = (provider, fields) => db.cluster.run(sealedProviderSql(east.workspaceId, credentialsKey, provider, fields)
      + `UPDATE noticeos.integration_connections SET updated_at=date_trunc('milliseconds',updated_at) WHERE provider='${provider}'`);
    for (const [provider, fields] of [['mercury', { MERCURY_API_TOKEN: secrets.mercury }], ['crux', { CRUX_API_KEY: secrets.crux }],
      ['adsense', { ADSENSE_CLIENT_ID: 'fixture.apps.googleusercontent.com', ADSENSE_CLIENT_SECRET: key(), ADSENSE_REFRESH_TOKEN: secrets.adsense }]]) connect(provider, fields);
    const file = path.join(root, 'runtime.json');
    const approve = (collectorProviders, origins = []) => writeFileSync(file, JSON.stringify({ format: 'noticeos-customer-operating/1',
      database: { app: db.address, identity: db.identityDatabase, grant: db.grantConnectionString }, identitySecret, credentialsKey,
      workspaces: [east, west].map(({ workspaceId, serviceId }) => ({ workspaceId, serviceId })), mailRecipients: [east.email, west.email],
      collectorProviders, siteChecks: origins.length ? [{ workspaceId: east.workspaceId, asset: shop, origins }] : [] }), { mode: 0o600 });
    const providers = fakeProviders(secrets);
    const launch = async () => {
      await app?.close(); app = undefined;
      app = await startAttachedCustomer(attached, file, { build, collectorTransport: providers.transport, startSchedules(options) {
        t.mock.timers.reset();
        t.mock.timers.enable({ apis: ['setInterval'] });
        return startLocalCustomerSchedules({ ...options, now: () => clock });
      } });
      await app.whenIdle();
    };
    const nextMinute = async () => { clock += 60_000; t.mock.timers.tick(60_000); await app.whenIdle(); };
    const runs = () => db.cluster.sql(`SELECT workspace_id,lane,state FROM noticeos.hosted_job_occurrences
      WHERE lane IN ('adsense','crux','mercury','tempo-mpp') ORDER BY split_part(occurrence,'/',1),lane`);
    const since = count => runs().slice(count).map(row => [row.lane, row.state]);
    const saved = () => db.cluster.sql(`SELECT workspace_id,'bank' AS kind,payload->'accounts'->0->>'currentMinor' AS value FROM noticeos.mercury_readings
      UNION ALL SELECT workspace_id,source,amount_minor::text FROM noticeos.current_revenue
      UNION ALL SELECT workspace_id,check_id || ' ' || asset_id,value_num::text FROM noticeos.hygiene_checks WHERE check_id LIKE '%crux%' OR check_id LIKE '%speed%' ORDER BY 2,3`)
      .map(row => [row.workspace_id === east.workspaceId ? 'east' : 'west', row.kind, row.value]);

    // Connected, and not approved by the server.
    approve([]);
    await launch();
    assert.deepEqual([providers.calls, runs()], [[], []]);
    const waiting = workspaceId => verifyComposeCustomerCollection({ address: db.address, workspaces: [{ workspaceId }], collectorProviders: JOBS });
    assert.deepEqual(await waiting(east.workspaceId), []);
    assert.deepEqual((await waiting(west.workspaceId)).map(line => line.split(' is on and waits')[0]),
      ['Mercury', 'Google AdSense', 'Page speed (Chrome UX Report)', 'Tempo']);

    // Approved: each runs for the workspace that connected it, and for no other.
    approve(JOBS);
    await launch();
    assert.deepEqual(since(0), JOBS.map(job => [job, 'succeeded']));
    assert.ok(runs().every(row => row.workspace_id === east.workspaceId));
    assert.deepEqual(saved().map(([who, kind]) => [who, kind.split(' ')[0]]).filter(([who]) => who !== 'east'), []);
    assert.deepEqual(saved().map(row => row[2]).toSorted(), ['123', '125029', '1800']);
    assert.equal(providers.of('crux'), 2, 'phone and desktop for one product; the other product has page speed off');
    assert.equal(providers.of('sale'), 0, 'no sale token is saved, and the server’s own tokens are never used');

    const owner = await signIn(app, east), outsider = await signIn(app, west);
    const ask = (headers, route, method = 'GET', body) => browser(app.publicOrigin, route, { method, headers, body });
    const listed = async headers => (await ask(headers, '/api/scheduled-jobs')).json().runtime.registeredJobs.filter(job => JOBS.includes(job)).toSorted();
    assert.deepEqual([await listed(owner), await listed(outsider)], [JOBS, []]);

    // The product's token, saved by its own workspace, turns its waiting payment into revenue
    // once the server approves the address the token is sent to.
    const token = ['/api/integrations/tempo-mpp/site-token', 'PUT', { asset: shop, token: secrets.sale }];
    for (const headers of [{}, { ...outsider, [WORKSPACE_SELECTION_HEADER]: east.workspaceId }]) assert.ok([401, 403].includes((await ask(headers, ...token)).status));
    assert.equal((await ask(outsider, token[0], 'PUT', { asset: shop, token: 'the-other-workspace' })).status, 204);
    assert.equal((await ask(owner, ...token)).status, 204);
    // The wallet is a balance: the page's own read, as a browser marks it.
    const setup = await ask({ ...owner, 'sec-fetch-site': 'same-origin' }, '/api/integrations/tempo-mpp');
    assert.deepEqual([setup.json().saleTokens, setup.json().payments.map(row => row.state)], [[shop], ['unmatched']]);
    assert.ok(!JSON.stringify(setup.json()).includes(secrets.sale));
    let count = runs().length;
    await nextMinute();
    assert.deepEqual(since(count), JOBS.map(job => [job, 'succeeded']));
    assert.equal(providers.of('sale'), 0, 'the server has not approved the product’s address');
    approve(JOBS, ['https://' + shop]);
    clock += 60_000;
    await launch();
    assert.equal(providers.of('sale'), 1);
    assert.ok(saved().some(row => row.join() === 'east,tempo-mpp,50'));

    // A provider that fails is recorded as failed, keeps what was saved, and is asked again on the next run.
    const before = saved();
    for (const job of JOBS) providers.failing.add(job);
    count = runs().length;
    await nextMinute();
    assert.deepEqual(since(count), JOBS.map(job => [job, 'exhausted']));
    const newest = new Set(saved().map(row => row.join()));
    assert.ok(before.every(row => newest.has(row.join())));
    const failures = () => db.cluster.sql(`SELECT DISTINCT t.provider FROM noticeos.integration_capability_state s
      JOIN noticeos.capability_targets t USING(workspace_id,target_seq) WHERE s.outcome='failure' ORDER BY 1`).map(row => row.provider);
    assert.deepEqual(failures(), ['adsense', 'crux', 'mercury']);
    assert.deepEqual(db.cluster.sql('SELECT workspace_id,failed FROM noticeos.tempo_mpp_scans'), [{ workspace_id: east.workspaceId, failed: 't' }]);
    providers.failing.clear();
    count = runs().length;
    await nextMinute();
    assert.deepEqual(since(count), JOBS.map(job => [job, 'succeeded']));
    assert.deepEqual(failures(), []);

    // Each has its own switch: with one off, its provider is not asked and the other three still run.
    const switches = async headers => (await ask(headers, '/api/collection-sources')).json();
    const choose = async (source, on) => {
      const { status } = await ask(owner, '/api/collection-sources', 'POST', { source, on, expect: (await switches(owner)).version });
      await app.whenIdle(); // Switched on again, a source collects for the minute that is already due.
      return status;
    };
    assert.deepEqual((await switches(owner)).sources.filter(({ id }) => JOBS.includes(id)).map(({ id, label, on, allowed }) => [id, label, on, allowed]), [
      ['mercury', 'Mercury', true, true], ['adsense', 'Google AdSense', true, true], ['tempo-mpp', 'Tempo', true, true], ['crux', 'Chrome UX Report', true, true]]);
    for (const off of JOBS) {
      assert.equal(await choose(off, false), 200);
      count = runs().length;
      const answered = providers.of(off);
      await nextMinute();
      assert.deepEqual(since(count), JOBS.filter(job => job !== off).map(job => [job, 'succeeded']));
      assert.equal(providers.of(off), answered);
      assert.equal(await choose(off, true), 200);
    }
    assert.ok((await switches(outsider)).sources.every(({ on }) => on));
    count = runs().length;
    await nextMinute();
    assert.deepEqual(since(count), JOBS.map(job => [job, 'succeeded']));

    // Disconnected, turned off or removed: nothing more is asked, though the server still approves the source.
    for (const provider of ['mercury', 'adsense', 'crux']) assert.equal((await ask(owner, `/api/integrations/${provider}/credential`, 'DELETE')).status, 204);
    write(east.workspaceId, 'integrations', register(false));
    let asked = providers.calls.length;
    await nextMinute();
    assert.equal(providers.calls.length, asked);
    assert.deepEqual(await listed(owner), []);

    // Connected again, and the server's approval withdrawn.
    connect('mercury', { MERCURY_API_TOKEN: secrets.mercury });
    write(east.workspaceId, 'integrations', register(true));
    approve([], ['https://' + shop]);
    clock += 60_000;
    await launch();
    assert.equal(providers.calls.length, asked);
    assert.ok((await ask(owner, '/api/collection-sources')).json().sources.every(({ id, allowed }) => !JOBS.includes(id) || !allowed));
    assert.ok(runs().every(row => row.workspace_id === east.workspaceId));
    assert.ok(saved().every(([who]) => who === 'east'));
  } finally {
    t.mock.timers.reset();
    try { await app?.close(); } finally { db?.close(); }
    if (!existsSync(path.join(source.home, '.local', 'customer-postgres', 'data', 'postmaster.pid'))) rmSync(root, { recursive: true, force: true });
  }
});
