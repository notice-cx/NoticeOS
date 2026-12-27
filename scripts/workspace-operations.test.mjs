import assert from 'node:assert/strict';
import { COLLECTION_SOURCES_PATH } from '../packages/contract/src/collection-sources.ts';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { atDeadline, fakeClock } from './test-deadline.mjs';
import { ADDABLE_DOCUMENTS, CONFIG_KNOBS, CONFIG_REGISTERS } from './config-documents.mjs';
import { GOOGLE_INTEGRATION_START, figuresExportRequest, googleOAuthRequest, OperationRefused, ingestOperation, towerOperation, providerCollectionInput, liveProviderReadRequest, siteIconsReadInput, siteIconsReadRequest, storedResearchReadRequest, watchQueryHistoryRequest,
  COLLECTION_SOURCES_ROUTE, collectionSourcesRequest, PERSON_RETURN_PREFERENCE_PATH, PERSON_VIEW_PREFERENCE_PATH, personPreferenceRequest, isHostedStoredRead } from './workspace-operations.mjs';

const origin = 'https://fixture.example.test';
const request = (path, method = 'GET', body, headers = {}) => new Request(origin + path, {
  method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
  ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
});
const set = (file, pointer, value, expect = null) => ({ kind: 'file-json-set', file, pointer, value, expect });
const config = ops => request('/api/config', 'PUT', { ops });
const mcp = (name, args = {}) => request('/api/mcp', 'POST', { jsonrpc: '2.0', id: 1,
  method: 'tools/call', params: { name, arguments: args } });

test('D1 fixed Request edges reject caller-selected URLs, authority, duplicates and malformed selectors', async () => {
  const path = '/api/integrations/cloudflare/d1', accountId = 'a'.repeat(32), databaseId = randomUUID(), runId = randomUUID();
  for (const [original, action] of [
    [request(path), 'integrations.summary.read'], [request(path + '?view=databases'), 'provider.read'],
    [request(path, 'PUT', { version: 1, accountId, targets: [{ databaseId, asset: 'example.com' }] }), 'integrations.write'],
    [request(path, 'POST', { accountId, databaseId }), 'workflows.run'],
    [request(`${path}?view=artifact&accountId=${accountId}&databaseId=${databaseId}&runId=${runId}`), 'workflows.run'],
  ]) {
    assert.equal((await ingestOperation('cloudflareD1', original)).action, action);
    await assert.rejects(ingestOperation('putCredential', original));
  }
  for (const original of [request(path + '?view=databases&view=databases'), request(path + '?url=https://other.example'),
    request(path, 'POST', { accountId, databaseId, workspaceId: randomUUID() }), request(path, 'POST', { accountId: '../account', databaseId }),
    request(path, 'PUT', { version: 1, accountId, targets: [{ databaseId, asset: 'example.com' }, { databaseId, asset: 'other.example' }] }),
    request(`${path}?view=artifact&accountId=${accountId}&databaseId=${databaseId}&runId=../object`),
    request(path, 'PUT', { version: 1, accountId, targets: [], profile: 'standalone' }),
  ]) await assert.rejects(towerOperation(original));
});

test('Bing AI export drop reads only a file name and its bytes, and admits no other selector', async () => {
  const path = '/api/integrations/bing-webmaster/ai-exports';
  const file = 'example.com_AIPageStatsReport_8_4_2026.csv', contentBase64 = btoa('"Page","Citations"\n');
  for (const [original, action] of [[request(path), 'integrations.summary.read'], [request(path, 'POST', { file, contentBase64 }), 'integrations.write']]) {
    assert.equal((await ingestOperation('bingAiExports', original)).action, action);
    await assert.rejects(ingestOperation('cloudflareD1', original), OperationRefused);
  }
  const batch = randomUUID();
  assert.equal((await towerOperation(request(path, 'POST', { file, contentBase64, batch, more: true }))).action, 'integrations.write');
  // The scheduler holds a rebuild's state, so its read never reaches ingest.
  assert.deepEqual(await towerOperation(request(path + '?batch=' + batch)), { kind: 'workspace', action: 'integrations.summary.read', rpcMethods: [] });
  await assert.rejects(ingestOperation('bingAiExports', request(path + '?batch=' + batch)), OperationRefused);
  for (const original of [request(path + '?batch=' + batch + '&asset=other.example'), request(path + '?batch=' + batch + '&batch=' + batch),
    request(path + '?batch=latest'), request(path + '?batch=' + batch, 'POST', { file, contentBase64 }),
    request(path, 'POST', { file, contentBase64, batch }), request(path, 'POST', { file, contentBase64, more: false }),
    request(path, 'POST', { file, contentBase64, batch: 'latest', more: false }), request(path, 'POST', { file, contentBase64, batch, more: 1 }),
    request(path + '?asset=other.example'), request(path, 'POST', { file, contentBase64, asset: 'other.example' }),
    request(path, 'POST', { file: '../' + file, contentBase64 }), request(path, 'POST', { file, contentBase64: 7 }),
    request(path, 'PUT', { file, contentBase64 }),
  ]) await assert.rejects(towerOperation(original), OperationRefused);
});

test('stored GET and POST evidence keep semantic action across exact helper edges', async () => {
  assert.equal((await towerOperation(request('/api/wall'))).action, 'evidence.read');
  const original = request('/api/alerts/backtest', 'POST', { asset: 'example.test', ruleId: 'pulse_gap', config: { alpha: 0.05, maxWindowDays: 14 } });
  const result = await ingestOperation('backtestRule', original);
  assert.equal(result.action, 'evidence.read');
  await assert.rejects(ingestOperation('ga4Realtime', original), OperationRefused);
  await assert.rejects(ingestOperation('getConfigDocuments', original), OperationRefused);
  assert.equal((await ingestOperation('getConfigDocuments', request('/api/financials'))).action, 'evidence.read');
  assert.equal((await ingestOperation('readAssetState', request('/api/assets/example.com', 'PATCH', { column: 'status', value: 'live', expect: 'build' }))).action, 'assets.write');
});

test('provider GET and connection tests are effects, not stored summaries', async () => {
  for (const [path, method, receiver] of [
    ['/api/ga4/realtime', 'GET', 'ga4Realtime'],
    ['/api/calendar/upcoming', 'GET', 'calendarUpcoming'],
    ['/api/integrations/google/properties', 'GET', 'discoverGoogleProperties'],
    ['/api/integrations/google/sites', 'GET', 'discoverSites'],
    ['/api/integrations/google/test', 'POST', 'probeCredential'],
  ]) assert.equal((await ingestOperation(receiver, request(path, method, method === 'POST' ? {} : undefined))).action, 'provider.read');
  assert.equal((await towerOperation(request('/api/site-name?domain=example.com'))).action, 'provider.read');
  assert.equal((await ingestOperation('integrationHealth', request('/api/integrations/health'))).action, 'integrations.summary.read');
  assert.equal((await ingestOperation('listCredentialSummaries', request('/api/integrations/providers'))).action, 'integrations.summary.read');
  assert.equal((await ingestOperation('mediavineStatus', request('/api/integrations/mediavine/status?asset=example.com'))).action, 'integrations.summary.read');
  await assert.rejects(ingestOperation('probeCredential', request('/api/integrations/providers')), OperationRefused);
});

test('fixed Google discovery has no caller scope and cannot enter another RPC', async () => {
  const path = '/api/integrations/google/properties';
  for (const suffix of ['?workspace=foreign', '?asset=example.test', '?', '#fragment']) {
    await assert.rejects(ingestOperation('discoverGoogleProperties', request(path + suffix)), OperationRefused);
  }
  for (const method of ['POST', 'PUT', 'HEAD']) {
    await assert.rejects(ingestOperation('discoverGoogleProperties', request(path, method)), OperationRefused);
  }
  await assert.rejects(ingestOperation('discoverGoogleProperties', request('/api/integrations/google/sites')), OperationRefused);
  await assert.rejects(ingestOperation('getConfigDocuments', request(path)), OperationRefused);
});

test('connection readiness accepts only canonical provider paths and the existing empty test JSON', async () => {
  for (const provider of ['google', 'bing-webmaster', 'discord']) {
    assert.equal((await ingestOperation('discoverSites', request(`/api/integrations/${provider}/sites`))).action, 'provider.read');
    assert.equal((await ingestOperation('probeCredential', request(`/api/integrations/${provider}/test`, 'POST', {}))).action, 'provider.read');
  }
  for (const path of ['/api/integrations/google/sites?', '/api/integrations/google/sites?provider=discord',
    '/api/integrations/google%2Ftest/sites', '/api/integrations/Google/sites',
    '/api/integrations/google/test#fragment']) {
    await assert.rejects(towerOperation(request(path, path.includes('/test') ? 'POST' : 'GET', path.includes('/test') ? {} : undefined)), OperationRefused);
  }
  for (const body of [undefined, [], null, { provider: 'discord' }, { actor: 'owner' }, '{', ' '.repeat(65537)]) {
    await assert.rejects(ingestOperation('probeCredential', request('/api/integrations/google/test', 'POST', body)), OperationRefused);
  }
  await assert.rejects(ingestOperation('discoverSites', request('/api/integrations/google/test', 'POST', {})), OperationRefused);
  await assert.rejects(ingestOperation('probeCredential', request('/api/integrations/google/sites')), OperationRefused);
  await assert.rejects(ingestOperation('probeCredential', request('/api/integrations/google/test', 'GET')), OperationRefused);
});

test('a stalled test-body clone refuses within the whole-read budget without waiting for its original branch', { timeout: 5000 }, async (t) => {
  fakeClock(t);
  let release;
  const body = new ReadableStream({ start(controller) { release = () => controller.close(); } });
  const original = new Request(origin + '/api/integrations/google/test', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body, duplex: 'half',
  });
  try { await assert.rejects(atDeadline(t, ingestOperation('probeCredential', original), 2_000), OperationRefused); }
  finally { release(); await original.body.cancel(); }
});

test('JSON refuses an already aborted request before pulling its body', async () => {
  const controller = new AbortController(); controller.abort();
  let pulls = 0;
  const body = new ReadableStream({ pull() { pulls++; } }, { highWaterMark: 0 });
  const original = new Request(origin + '/api/integrations/google/test', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body, duplex: 'half', signal: controller.signal,
  });
  try {
    await assert.rejects(ingestOperation('probeCredential', original), OperationRefused);
    assert.equal(pulls, 0);
  } finally { await original.body.cancel(); }
});

test('JSON cancellation interrupts a pending read before the ordinary body deadline', { timeout: 5000 }, async () => {
  const controller = new AbortController();
  let pulled, timer;
  const entered = new Promise(resolve => { pulled = resolve; });
  const body = new ReadableStream({ pull() { pulled(); } }, { highWaterMark: 0 });
  const original = new Request(origin + '/api/integrations/google/test', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body, duplex: 'half', signal: controller.signal,
  });
  const reading = ingestOperation('probeCredential', original);
  try {
    await entered; controller.abort();
    await Promise.race([
      assert.rejects(reading, OperationRefused),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Aborted body still waiting')), 250); }),
    ]);
  } finally { clearTimeout(timer); await original.body.cancel(); await reading.catch(() => undefined); }
});

test('JSON tolerates bounded empty chunks and refuses streams that make no progress', async () => {
  for (const count of [8, 1000]) {
    let pulls = 0;
    const body = new ReadableStream({ pull(controller) {
      if (++pulls <= count) controller.enqueue(new Uint8Array());
      else { controller.enqueue(new TextEncoder().encode('{}')); controller.close(); }
    } }, { highWaterMark: 0 });
    const original = new Request(origin + '/api/integrations/google/test', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body, duplex: 'half',
    });
    try {
      if (count === 8) assert.equal((await ingestOperation('probeCredential', original)).action, 'provider.read');
      else {
        await assert.rejects(ingestOperation('probeCredential', original), OperationRefused);
        assert.ok(pulls < 80, `Stopped reading after ${pulls} chunks`);
      }
    } finally { await original.body.cancel(); }
  }
});

test('Erase history is an asset write that names its own asset and reaches no ingest receiver', async () => {
  const path = '/api/assets/example.com/erase';
  assert.equal((await towerOperation(request(path, 'POST', { confirm: 'example.com' }))).action, 'assets.write');
  await assert.rejects(ingestOperation('writeAssetColumn', request(path, 'POST', { confirm: 'example.com' })), OperationRefused);
  for (const original of [request(path, 'POST', {}), request(path, 'POST', { confirm: 'other.example' }),
    request(path, 'POST', { confirm: 'example.com', asset: 'other.example' }), request(path, 'DELETE', { confirm: 'example.com' }),
    request(path + '?confirm=example.com', 'POST', { confirm: 'example.com' }),
  ]) await assert.rejects(towerOperation(original), OperationRefused);
});

test('mutations and execution use fixed receiver-specific catalog edges', async () => {
  for (const [path, method, receiver, action] of [
    ['/api/assets', 'POST', 'createAsset', 'assets.write'],
    ['/api/assets/example.com/order', 'PATCH', 'moveAsset', 'assets.write'],
    ['/api/assets/example.com', 'PATCH', 'writeAssetColumn', 'assets.write'],
    ['/api/assets/example.com/annotations', 'POST', 'createAnnotation', 'annotations.write'],
    ['/api/assets/example.com/watch-windows', 'POST', 'createWatchWindow', 'measurement.write'],
    ['/api/assets/example.com/watch-query-history?query=fixture&metric=clicks', 'GET', 'watchQueryHistory', 'evidence.read'],
    ['/api/integrations/google/credential', 'PUT', 'putCredential', 'integrations.write'],
    ['/api/integrations/google/credential', 'DELETE', 'deleteCredential', 'integrations.write'],
    ['/api/integrations/google/expiry', 'PUT', 'setCredentialExpiry', 'integrations.write'],
    ['/api/integrations/google/connect', 'POST', 'connectCredential', 'integrations.write'],
    ['/api/integrations/clarity/site-token', 'PUT', 'putSiteToken', 'integrations.write'],
    ['/api/integrations/clarity/site-token', 'DELETE', 'deleteSiteToken', 'integrations.write'],
    ['/api/integrations/mediavine/settings', 'PUT', 'saveMediavineSettings', 'integrations.write'],
    ['/api/integrations/google/collect', 'POST', 'collectNow', 'workflows.run'],
    ['/api/integrations/mediavine/sync', 'POST', 'syncMediavine', 'workflows.run'],
    ['/api/assets/example.com/icons', 'POST', 'readSiteIcons', 'workflows.run'],
  ]) {
    const body = ['putCredential', 'connectCredential'].includes(receiver) ? { fields: { apiKey: randomUUID() } }
      : receiver === 'setCredentialExpiry' ? { expiresAt: null }
      : receiver === 'putSiteToken' ? { asset: 'example.test', token: randomUUID() }
      : receiver === 'deleteSiteToken' ? { asset: 'example.test' }
      : receiver === 'readSiteIcons' ? {}
      : receiver === 'collectNow' ? { assets: ['example.test'] }
      : receiver === 'syncMediavine' ? { asset: 'example.test' }
      : receiver === 'saveMediavineSettings' ? { asset: 'example.test', siteId: 'example', enabled: true }
      : receiver === 'moveAsset' ? { to: 'other.test' }
      : receiver === 'createAsset' ? { id: 'example.com', displayName: 'Example' }
      : receiver === 'writeAssetColumn' ? { column: 'status', value: 'live', expect: 'build' }
      : receiver === 'createAnnotation' ? { kind: 'ship' }
      : receiver === 'createWatchWindow' ? { ref_kind: 'manual', metric: 'clicks', readback_bead: 'ex-1' } : undefined;
    assert.equal((await ingestOperation(receiver, request(path, method, body))).action, action);
  }
  assert.equal((await towerOperation(request('/api/flags/17', 'PATCH', { action: 'acknowledge' }))).action, 'findings.write');
  assert.equal((await towerOperation(request('/api/flags/17', 'PATCH', { action: 'accept', shown: 'home-words 730' }))).action, 'findings.write');
  assert.equal((await towerOperation(request('/api/assets/example.com/decisions', 'DELETE', { kind: 'query', key: 'fixture' }))).action, 'findings.write');
});

test('Read again names its one asset by its path, with an empty body and nothing else', async () => {
  const path = '/api/assets/example.com/icons';
  assert.deepEqual(siteIconsReadRequest(request(path, 'POST', {})), { asset: 'example.com' });
  assert.deepEqual(await siteIconsReadInput(request(path, 'POST', {})), { asset: 'example.com' });
  for (const body of [{ asset: 'foreign.test' }, { actor: 'owner' }, { action: 'settings.write' }, [], undefined])
    await assert.rejects(towerOperation(request(path, 'POST', body)), OperationRefused);
  for (const [candidate, method] of [[path + '?asset=foreign.test', 'POST'], [path + '#x', 'POST'], [path, 'GET'],
    ['/api/assets/example%2Ecom/icons', 'POST'], ['/api/assets/example.com/icons/extra', 'POST']]) {
    assert.equal(siteIconsReadRequest(request(candidate, method, method === 'GET' ? undefined : {})), null, `${method} ${candidate}`);
  }
  await assert.rejects(ingestOperation('collectNow', request(path, 'POST', {})), OperationRefused);
});

test('Download figures names its one product by its path and reaches only the settings read', async () => {
  const path = '/api/assets/example.com/figures';
  assert.deepEqual(figuresExportRequest(request(path)), { asset: 'example.com' });
  assert.equal((await towerOperation(request(path))).action, 'figures.export');
  assert.equal((await ingestOperation('getConfigDocuments', request(path))).action, 'figures.export');
  await assert.rejects(ingestOperation('watchQueryHistory', request(path)), OperationRefused);
  for (const [candidate, method, body] of [[path + '?asset=foreign.test', 'GET'], [path + '?', 'GET'], [path + '#x', 'GET'], [path, 'POST', {}],
    ['/api/assets/example%2Ecom/figures', 'GET'], [path + '/extra', 'GET'], ['/api/assets//figures', 'GET'], [`/api/assets/${'a'.repeat(254)}/figures`, 'GET']]) {
    assert.equal(figuresExportRequest(request(candidate, method, body)), null, `${method} ${candidate}`);
    await assert.rejects(towerOperation(request(candidate, method, body)), OperationRefused);
  }
});

test('credential lifecycle grammar preserves the fixed body and rejects extra authority or secret metadata', async () => {
  const fields = { apiKey: randomUUID() };
  for (const [suffix, method, rpc, body] of [
    ['credential', 'PUT', 'putCredential', { fields }],
    ['credential', 'DELETE', 'deleteCredential', undefined],
    ['connect', 'POST', 'connectCredential', { fields }],
    ['expiry', 'PUT', 'setCredentialExpiry', { expiresAt: null }],
    ['site-token', 'PUT', 'putSiteToken', { asset: 'example.test', token: randomUUID() }],
    ['site-token', 'DELETE', 'deleteSiteToken', { asset: 'example.test' }],
  ]) {
    const proof = request(`/api/integrations/clarity/${suffix}`, method, body);
    const selected = await ingestOperation(rpc, proof);
    assert.equal(selected.action, 'integrations.write'); assert.deepEqual(selected.rpcMethods, [rpc]);
    if (body !== undefined) assert.deepEqual(await proof.json(), body);
    for (const extra of ['?workspace=foreign', '?', '#fragment'])
      await assert.rejects(towerOperation(request(`/api/integrations/clarity/${suffix}` + extra, method, body)), OperationRefused);
  }
  for (const suffix of ['credential', 'connect']) {
    const method = suffix === 'connect' ? 'POST' : 'PUT';
    for (const body of [undefined, null, [], {}, { fields: [] }, { fields: { apiKey: 1 } },
      { fields, provider: 'google' }, { fields, metadata: { account: 'forged@example.test' } },
      { fields, actor: 'owner' }, { fields, workspaceId: randomUUID() }, { fields, action: 'settings.write' }])
      await assert.rejects(towerOperation(request(`/api/integrations/clarity/${suffix}`, method, body)), OperationRefused);
  }
  for (const body of [undefined, {}, { expiresAt: 1 }, { expiresAt: null, actor: 'owner' }])
    await assert.rejects(towerOperation(request('/api/integrations/google/expiry', 'PUT', body)), OperationRefused);
  for (const body of [undefined, { asset: 'example.test' }, { asset: 1, token: randomUUID() },
    { asset: 'example.test', token: randomUUID(), provider: 'google' }])
    await assert.rejects(towerOperation(request('/api/integrations/clarity/site-token', 'PUT', body)), OperationRefused);
  for (const body of [undefined, {}, { asset: 1 }, { asset: 'example.test', token: randomUUID() }, { asset: 'example.test', actor: 'owner' }])
    await assert.rejects(towerOperation(request('/api/integrations/clarity/site-token', 'DELETE', body)), OperationRefused);
  await assert.rejects(towerOperation(request('/api/integrations/google/credential', 'DELETE', {})), OperationRefused);
});

test('classification never accepts claimed action, actor, profile or serialized results', async () => {
  const forged = request('/api/wall?actor=owner&profile=standalone&action=tasks.write', 'GET', undefined,
    { 'x-noticeos-action': 'tasks.write', 'x-noticeos-profile': 'standalone', 'x-noticeos-actor': 'owner' });
  const result = await towerOperation(forged);
  assert.equal(result.action, 'evidence.read');
  assert.equal(Object.isFrozen(result), true); assert.equal(Object.isFrozen(result.rpcMethods), true);
  assert.throws(() => { result.action = 'tasks.write'; }, TypeError);
  await assert.rejects(towerOperation(JSON.parse(JSON.stringify(result))), OperationRefused);
  await assert.rejects(ingestOperation(result, forged), OperationRefused);
});

test('unsupported methods, paths and receiver names cannot inherit classification', async () => {
  for (const [path, method] of [['/api/wall', 'POST'], ['/api/future', 'GET'],
    ['/api/assets/example.com%2Fdecisions', 'GET'], ['/api/runner/future', 'GET'],
    ['/api/tasks/x/reopen', 'POST'], ['/api/integrations/google/status', 'GET']]) {
    await assert.rejects(towerOperation(request(path, method)), OperationRefused);
  }
  for (const receiver of ['future', '__proto__', 'getConfigDocument', 'runScheduled', 'fetch', 'createAsset']) {
    await assert.rejects(ingestOperation(receiver, request('/api/wall')), OperationRefused);
  }
});

test('native task/workflow reads classify without granting native capability', async () => {
  for (const path of ['/api/tasks', '/api/tasks/capabilities', '/api/tasks/demo-123']) {
    assert.equal((await towerOperation(request(path))).action, 'tasks.read');
  }
  for (const [path, method] of [['/api/tasks', 'POST'], ['/api/tasks/demo-123', 'PATCH'],
    ['/api/tasks/demo-123/comments', 'POST'], ['/api/tasks/demo-123/close', 'POST']]) {
    assert.equal((await towerOperation(request(path, method))).action, 'tasks.write');
  }
  assert.equal((await towerOperation(request('/api/workflows?run=fixture'))).action, 'workflows.read');
  for (const path of ['/api/tasks/demo-123/respond', '/api/tasks/demo-123/dismiss', '/api/gates/demo-123/resolve']) {
    assert.equal((await towerOperation(request(path, 'POST'))).kind, 'standalone-only');
  }
});

test('public liveness and standalone runner/import are distinct from workspace authority', async () => {
  assert.deepEqual(await towerOperation(request('/api/health')), { kind: 'public', action: null, rpcMethods: [] });
  assert.equal((await ingestOperation('runScheduled', request('/api/runner/scheduled?cron=fixture'))).kind, 'standalone-only');
  assert.equal((await ingestOperation('fetch', request('/api/runner/ingest/api/pulse', 'POST'))).kind, 'standalone-only');
  // A codebase report takes the nightly report's path: the same door, the same per-site token check in the ingest.
  assert.deepEqual(await ingestOperation('fetch', request('/api/runner/ingest/api/codebase-report', 'POST')),
    await ingestOperation('fetch', request('/api/runner/ingest/api/pulse', 'POST')));
  await assert.rejects(towerOperation(request('/api/runner/ingest/api/codebase-report')), OperationRefused);
  assert.equal((await towerOperation(request('/api/integrations/import-env'))).kind, 'standalone-only');
  await assert.rejects(ingestOperation('fetch', request('/api/runner/scheduled')), OperationRefused);
  await assert.rejects(towerOperation(request('/api/runner/ingest/api/future')), OperationRefused);
});

test('OAuth callback stays protocol-only until durable custody qualifies', async () => {
  assert.equal((await ingestOperation('beginGoogleOAuth', request('/api/integrations/google/oauth/start'))).action, 'integrations.write');
  const callback = await ingestOperation('completeGoogleOAuth', request('/api/integrations/google/oauth/callback?state=fixture'));
  assert.equal(callback.kind, 'protocol'); assert.equal(callback.action, null);
  await assert.rejects(ingestOperation('completeGoogleOAuth', request('/api/integrations/google/oauth/start')), OperationRefused);
});

test('config keeps ordinary clock changes and denies protected or mixed semantics', async () => {
  const ordinary = set('config/constants.json', '/os_time_zone', 'UTC', 'UTC');
  assert.equal((await ingestOperation('applyConfigOps', config([ordinary]))).action, 'settings.write');
  for (const pointer of ['/flag_defaults/alpha', '/flag_defaults', '/monthly_caps/data_usd', '/explore_sleeve']) {
    assert.equal((await towerOperation(config([ordinary, set('config/constants.json', pointer, 1)]))).action, 'measurement.write');
  }
  for (const pointer of ['', '/unknown', '/flag_defaults~1alpha', '/flag_defaults~0alpha', '/flag_defaults~2alpha']) {
    await assert.rejects(towerOperation(config([set('config/constants.json', pointer, 1)])), OperationRefused);
  }
  for (const unknown of [{ ...ordinary, kind: 'raw-sql' }, { ...ordinary, actor: 'owner' },
    { ...ordinary, file: '../private.json' }, { kind: 'store-asset-set', asset: 'example.com', column: 'status', expect: 'live', value: 'retired' }]) {
    await assert.rejects(towerOperation(config([unknown])), OperationRefused);
  }
});

test('one site\'s type, switches, icons and cover save, and no save replaces the map or names two sites', async () => {
  const file = 'config/tower.json', digest = 'a'.repeat(64), icon = 'https://example.com/icon.png';
  const change = op => towerOperation(config([{ file, ...op }]));
  for (const row of [{ cover: digest }, { cover: 'pattern' }, { tv: false }, { list: true }, { work: false }, { assetType: 'website' }, { lightIcon: icon }]) {
    for (const [pointer, value] of [['/sites', { 'example.com': row }], ['/sites/example.com', row]]) {
      assert.equal((await change({ kind: 'file-json-insert', pointer, value })).action, 'settings.write', JSON.stringify(row));
      assert.equal((await change({ kind: 'file-json-delete', pointer, expect: value })).action, 'settings.write', JSON.stringify(row));
    }
    const [[field, value]] = Object.entries(row), pointer = `/sites/example.com/${field}`;
    assert.equal((await change({ kind: 'file-json-set', pointer, expectAbsent: true, value })).action, 'settings.write', field);
    assert.equal((await change({ kind: 'file-json-delete', pointer, expect: value })).action, 'settings.write', field);
  }
  const pointer = '/sites/example.com/cover';
  assert.equal((await change(set(file, pointer, null, digest))).action, 'settings.write');
  assert.equal((await ingestOperation('applyConfigOps', config([set(file, pointer, digest, 'pattern')]))).action, 'settings.write');
  assert.equal((await change(set(file, '/sites/example.com/tv', false, true))).action, 'settings.write');
  // Removing a site takes its whole row out.
  assert.equal((await change({ kind: 'file-json-delete', pointer: '/sites/example.com', expect: { cover: digest, tv: true } })).action, 'settings.write');
  for (const refused of [
    set(file, pointer, 'https://example.com/logo.png', 'pattern'),
    set(file, '/sites/example.com/tv', 'yes', true),
    set(file, '/sites/example.com/owner', true, false),
    set(file, '/sites/example.com', { tv: true }, { tv: false }),
    set(file, '/sites', { 'example.com': { tv: true } }, {}),
    { kind: 'file-json-insert', pointer: '/sites/example.com', value: { tv: true, owner: 'example' } },
    { kind: 'file-json-insert', pointer: '/sites', value: { 'example.com': { cover: digest }, 'b.example.com': {} } },
    { kind: 'file-json-delete', pointer: '/sites', expect: { 'example.com': { cover: digest }, 'b.example.com': {} } },
  ]) await assert.rejects(change(refused), OperationRefused, JSON.stringify(refused));
});

test('the nightly report switch, the daily revenue message, the smallest finding to show and the briefing\'s sites are ordinary settings', async () => {
  const file = 'config/constants.json';
  const classify = async op => (await towerOperation(config([op]))).action;
  for (const op of [
    set(file, '/no_nightly_report', ['example.com'], []),
    { kind: 'file-json-set', file, pointer: '/no_nightly_report', expectAbsent: true, value: ['example.com'] },
    { kind: 'file-json-delete', file, pointer: '/no_nightly_report', expect: ['example.com'] },
    set(file, '/discord_mediavine_revenue', true, false),
    set(file, '/finding_floor_usd_per_month', 40, 25),
    set(file, '/portfolio_brief/asset_ids', ['example.com'], null),
    set('config/pull.json', '/0/enabled', false, true),
    set('config/pull.json', '/0/url', 'https://example.com/report', 'https://example.com/old'),
  ]) assert.equal(await classify(op), 'settings.write', JSON.stringify(op));
  for (const op of [
    set(file, '/no_nightly_report', 'example.com', []),
    set(file, '/no_nightly_report/0', 'example.com', 'b.example.com'),
    set(file, '/discord_mediavine_revenue', 'yes', false),
    set(file, '/finding_floor_usd_per_month', '40', 25),
    set(file, '/finding_floor_usd_per_month', -1, 25),
    set(file, '/portfolio_brief/asset_ids/0', 'example.com', 'b.example.com'),
    set(file, '/portfolio_brief/model', 'example', null),
  ]) await assert.rejects(classify(op), OperationRefused, JSON.stringify(op));
});

// Every setting the app can save, by its declared name, and who may save it in
// customer mode. A setting the app gains fails this test until it has a row.
test('every declared setting says what saving it needs in customer mode', async () => {
  const add = (file, pointer, value) => ({ kind: 'file-json-insert', file, pointer, value });
  const lane = { status: 'needs-setup', since: '2026-10-01' };
  const integrations = 'config/integrations.json', events = 'config/value-events.json', dimensions = 'config/ga4-custom-dimensions.json';
  const settings = {
    'asset-integrations': ['measurement.write', add(integrations, '/assets/example.com', { ga4: lane })],
    'asset-lane': ['settings.write', add(integrations, '/assets/example.com/ga4', lane)],
    'asset-counters': ['settings.write', add('config/counters.json', '/assets/example.com', { cards: [{ metric: 'users', label: 'Users' }] })],
    'asset-pull': ['settings.write', add('config/pull.json', '/-', { asset: 'example.com', url: 'https://example.com/report', enabled: true, format: 'envelope' })],
    'domain-costs': ['settings.write', add('config/domain-costs.json', '/domains/-', { domain: 'example.com', asset: 'example.com', kind: 'renewal', paidUsd: 12, paidOn: '2026-10-01' })],
    'recurring-costs': ['settings.write', add('config/recurring-costs.json', '/costs/-', { id: 'hosting', label: 'Hosting', asset: 'example.com', family: 'infra', amountUsdPerMonth: 5, from: '2026-10' })],
    'value-events-assets': ['measurement.write', add(events, '/assets/example.com', { valueEvents: [{ event: 'purchase' }] })],
    'value-events': ['measurement.write', add(events, '/assets/example.com/valueEvents/-', { event: 'purchase' })],
    'journeys': ['measurement.write', { kind: 'file-json-delete', file: events, pointer: '/assets/example.com/journeys', expect: [] }],
    'product-use-stages': ['settings.write', add(events, '/assets/example.com/productUseStages', [{ eventName: 'document_open', label: 'Opened a document', group: 'primary' }])],
    'ga4-event-params-assets': ['measurement.write', add(dimensions, '/assets/example.com', { eventParams: [{ param: 'error' }] })],
    'ga4-event-params': ['measurement.write', add(dimensions, '/assets/example.com/eventParams/-', { param: 'error' })],
    'serp-panel-assets': ['settings.write', add('config/serp-panel.json', '/assets/example.com', { queries: [] })],
    'serp-panel-queries': ['settings.write', add('config/serp-panel.json', '/assets/example.com/queries/-', { query: 'example', label: 'Example' })],
    'search-term-proposals': ['settings.write', add('config/serp-panel.json', '/proposals/10000000-0000-4000-8000-000000000000', { asset: 'example.com', terms: ['example'], reason: 'Decide on a page.', proposedAt: '2026-10-01T00:00:00.000Z' })],
    'signal-panels': ['settings.write', add('config/signal-panels.json', '/assets/example.com', { enabled: false, reason: 'no-lane-yet', since: '2026-10-01' })],
    'entities': ['settings.write', add('config/entities.json', '/entities/-', { slug: 'example', name: 'Example', form: 'LLC', jurisdiction: 'Delaware', assets: [] })],
    'site-display': ['settings.write', add('config/tower.json', '/sites/example.com', { tv: false })],
    'panel-refresh-window': ['settings.write', set('config/signal-panels.json', '/refresh/windowDays', 28, 90)],
    'panel-freshness-bar': ['measurement.write', set('config/signal-panels.json', '/refresh/freshnessMaxAgeDays', 10, 14)],
  };
  // A customer workspace's task projects come from Ntasks, and the catalog of
  // sources is the app's own.
  const leftOut = ['task-hub-spokes', 'data-source-catalog'];
  assert.deepEqual([...Object.keys(settings), ...leftOut].sort(), [...Object.keys(CONFIG_REGISTERS), ...Object.keys(CONFIG_KNOBS)].sort());
  const documents = {
    'config/tower.json': { '/wall': 'settings.write', '/countdown': 'settings.write', '/view': 'settings.write' },
    'config/constants.json': { '/schedules': 'settings.write', '/no_nightly_report': 'settings.write', '/portfolio_brief': 'settings.write' },
    [integrations]: { '/stripeProducts': 'settings.write', '/tempoMpp': 'settings.write' },
  };
  assert.deepEqual(Object.fromEntries([...ADDABLE_DOCUMENTS].map(([file, pointers]) => [file, [...pointers].sort()])),
    Object.fromEntries(Object.entries(documents).map(([file, rows]) => [file, Object.keys(rows).sort()])));
  const answers = {};
  for (const [name, [, op]] of Object.entries(settings)) {
    answers[name] = await towerOperation(config([op])).then(found => found.action, error => error.name);
  }
  assert.deepEqual(answers, Object.fromEntries(Object.entries(settings).map(([name, [action]]) => [name, action])));
  for (const [file, rows] of Object.entries(documents)) for (const [pointer, action] of Object.entries(rows)) {
    assert.equal((await towerOperation(config([{ kind: 'file-json-delete', file, pointer, expect: {} }]))).action, action, pointer);
  }
});

test('declared ordinary fields remain distinct from protected funnels and ancestor replacement', async () => {
  const lane = (pointer, value, expect) => set('config/integrations.json', pointer, value, expect);
  assert.equal((await towerOperation(config([lane('/assets/example.com/ga4/propertyId', '12345', '23456')]))).action, 'settings.write');
  assert.equal((await towerOperation(config([lane('/assets/example.com/posthog/status', 'needs-setup', 'skipped')]))).action, 'settings.write');
  const funnels = [{ id: 'signup', name: 'Signup', steps: [{ event: '$pageview' }, { event: 'signup' }] }];
  assert.equal((await towerOperation(config([lane('/assets/example.com/posthog/funnels', funnels, [])]))).action, 'measurement.write');
  assert.equal((await towerOperation(config([lane('/assets/example.com/posthog', { status: 'needs-setup', since: '2026-10-01' }, { status: 'skipped', since: '2026-09-01', funnels })]))).action, 'measurement.write');
  assert.equal((await towerOperation(config([lane('/assets/example.com', {}, { posthog: { funnels } })]))).action, 'measurement.write');
  await assert.rejects(towerOperation(config([lane('/assets', {}, {})])), OperationRefused);
  await assert.rejects(towerOperation(config([lane('/catalog/-', { id: 'future' })])), OperationRefused);
  await assert.rejects(towerOperation(config([lane('/assets/example.com/ga4/future', 1)])), OperationRefused);
});

test('bounded JSON parsing preserves the actual handler body and denies authority keys', async () => {
  const source = config([set('config/constants.json', '/os_time_zone', 'UTC', 'UTC')]);
  await towerOperation(source);
  assert.equal((await source.json()).ops[0].pointer, '/os_time_zone');
  for (const body of ['{', '[]', 'null', { ops: [], actor: 'owner' }, { ops: [], action: 'settings.write' }]) {
    await assert.rejects(towerOperation(request('/api/config', 'PUT', body)), OperationRefused);
  }
  await assert.rejects(towerOperation(request('/api/config', 'PUT', '{}', { 'content-type': 'text/plain' })), OperationRefused);
  await assert.rejects(towerOperation(request('/api/config', 'PUT', '{}', { 'content-length': '999999' })), OperationRefused);
  await assert.rejects(towerOperation(request('/api/config', 'PUT', ' '.repeat(256 * 1024 + 1))), OperationRefused);
});

test('MCP helper selection inspects the bounded actual tool request', async () => {
  assert.equal((await towerOperation(mcp('list_properties'))).action, 'evidence.read');
  assert.equal((await towerOperation(mcp('property_report', { asset: 'example.com' }))).action, 'evidence.read');
  assert.equal((await towerOperation(mcp('get_journeys', { asset: 'example.com' }))).action, 'evidence.read');
  const workflowId = '10000000-0000-4000-8000-000000000000', runId = '20000000-0000-4000-8000-000000000000';
  const selection = { workflowId, runId };
  const result = { outcome: 'insufficient-evidence', summary: 'Saved reports do not contain comparable dates.', findings: [] };
  assert.equal((await towerOperation(mcp('read_analysis_run', selection))).action, 'analysis.read');
  assert.equal((await towerOperation(mcp('complete_analysis_run', { ...selection, result }))).action, 'analysis.complete');
  await assert.rejects(towerOperation(mcp('read_analysis_run', { ...selection, workspace: runId })), OperationRefused);
  await assert.rejects(towerOperation(mcp('complete_analysis_run', { ...selection, result: [] })), OperationRefused);
  const workflow = `/api/analysis-workflows/${workflowId}`;
  assert.equal((await towerOperation(request(`${workflow}/runs`, 'POST', {}))).action, 'workflows.run');
  assert.equal((await towerOperation(request(`${workflow}/extra`, 'POST', {}))).action, 'spending.allow');
  await assert.rejects(towerOperation(request(`${workflow}/extra`)), OperationRefused);
  const assignment = request(`/api/analysis-workflows/${workflowId}/runs/${runId}/assignment`, 'POST', { projectId: runId });
  assert.equal((await ingestOperation('analysisAssignment', assignment)).action, 'analysis.assign');
  await assert.rejects(ingestOperation('hostedTaskRequest', assignment), OperationRefused);
  for (const args of [{}, { asset: 'example.com', days: 365, months: 0 }, { days: 1, months: 120 }]) {
    assert.equal((await towerOperation(mcp('property_history', args))).action, 'evidence.read', JSON.stringify(args));
  }
  assert.equal((await ingestOperation('researchLookup', mcp('research_lookup', { endpoint: 'fixture/report', params: {} }))).action, 'evidence.read');
  await assert.rejects(ingestOperation('researchLookup', mcp('list_properties')), OperationRefused);
  // An agent's proposal needs what submitting a review needs, and only its own
  // call reaches the ingest helper that files it.
  const proposal = { asset: 'example.com', terms: ['example'], reason: 'Decide on a page.', until: '2026-12-31' };
  assert.equal((await towerOperation(mcp('search_terms', { asset: 'example.com' }))).action, 'evidence.read');
  assert.equal((await towerOperation(mcp('propose_search_terms', proposal))).action, 'analysis.complete');
  assert.equal((await ingestOperation('proposeSearchTerms', mcp('propose_search_terms', proposal))).action, 'analysis.complete');
  for (const other of [mcp('list_properties'), mcp('search_terms', { asset: 'example.com' }), config([set('config/constants.json', '/os_time_zone', 'UTC', 'UTC')])]) {
    await assert.rejects(ingestOperation('proposeSearchTerms', other), OperationRefused);
  }
  for (const change of [{ asset: undefined }, { terms: 'example' }, { terms: [1] }, { terms: Array(257).fill('example') }, { reason: undefined }, { until: 5 }, { actor: 'owner' }]) {
    await assert.rejects(towerOperation(mcp('propose_search_terms', { ...proposal, ...change })), OperationRefused, JSON.stringify(change));
  }
  for (const [name, args] of [['run_job', {}], ['save_journey', { asset: 'example.com' }], ['get_journeys', {}], ['property_report', {}], ['property_report', { asset: 'example.com', actor: 'owner' }],
    ['research_lookup', { endpoint: 'fixture/report', params: {}, windowDays: -1 }],
    ['property_history', { days: 0 }], ['property_history', { days: 366 }], ['property_history', { months: 1.5 }],
    ['property_history', { asset: '' }], ['property_history', { asset: 'example.com', actor: 'owner' }]]) {
    await assert.rejects(towerOperation(mcp(name, args)), OperationRefused);
  }
  await assert.rejects(towerOperation(request('/api/mcp', 'POST', { jsonrpc: '2.0', method: 'future' })), OperationRefused);
});

test('incomplete streamed classification ends at the whole-read deadline', { timeout: 5000 }, async (t) => {
  fakeClock(t);
  const controller = new AbortController();
  const proof = new Request(origin + '/api/config', { method: 'PUT', duplex: 'half',
    signal: controller.signal, headers: { 'content-type': 'application/json' },
    body: new ReadableStream({ start(stream) { stream.enqueue(new TextEncoder().encode('{')); } }) });
  // Still reading a millisecond before its 2 s deadline, ended at it, on a
  // fake clock (scripts/test-deadline.mjs).
  await assert.rejects(atDeadline(t, towerOperation(proof), 2_000), OperationRefused);
  // Only the owned synthetic original branch remains; retire it explicitly.
  await proof.body.cancel();
});


test('Google start accepts actual empty HTTP streams and preserves the handler body', async () => {
  const workspaceId = '12345678-1234-1234-1234-123456789abc';
  const start = body => new Request(origin + GOOGLE_INTEGRATION_START, {
    method: 'POST', headers: { 'x-noticeos-workspace-id': workspaceId, 'content-length': '0' },
    ...(body === undefined ? {} : { body, duplex: 'half' }),
  });
  for (const body of [undefined, '', new ReadableStream({ start(controller) {
    controller.enqueue(new Uint8Array()); controller.enqueue(new Uint8Array()); controller.close();
  } })]) {
    const original = start(body);
    assert.deepEqual(await googleOAuthRequest(original, origin, 'start'), { workspaceId });
    assert.equal(original.bodyUsed, false);
    assert.equal(await original.text(), '');
  }
  for (const body of ['x', '{}', new ReadableStream({ start(controller) {
    controller.enqueue(new Uint8Array()); controller.enqueue(new TextEncoder().encode('x')); controller.close();
  } })]) {
    const original = start(body);
    await assert.rejects(googleOAuthRequest(original, origin, 'start'), OperationRefused);
    assert.equal(original.bodyUsed, false);
    assert.ok((await original.text()).length > 0);
  }
});

test('Google start refuses unfinished, excessive empty chunks, failed and aborted streams', async (t) => {
  fakeClock(t);
  const headers = { 'x-noticeos-workspace-id': '12345678-1234-1234-1234-123456789abc' };
  const make = (body, signal) => new Request(origin + GOOGLE_INTEGRATION_START, { method: 'POST', headers, body, signal, duplex: 'half' });
  const endless = make(new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array()); } }));
  await assert.rejects(googleOAuthRequest(endless, origin, 'start'), OperationRefused);
  // These synthetic original branches belong to this test, never the parser.
  await endless.body.cancel();
  const failed = make(new ReadableStream({ start(controller) { controller.error(new Error('Synthetic stream failure')); } }));
  await assert.rejects(googleOAuthRequest(failed, origin, 'start'), OperationRefused);
  const aborted = new AbortController(); aborted.abort();
  await assert.rejects(googleOAuthRequest(make('', aborted.signal), origin, 'start'), OperationRefused);
  // An unfinished body ends at the 2 s whole-read deadline, not before
  // (scripts/test-deadline.mjs).
  const stalled = make(new ReadableStream({ start() {} }));
  await assert.rejects(atDeadline(t, googleOAuthRequest(stalled, origin, 'start'), 2_000), OperationRefused);
  await stalled.body.cancel();
});


test('collection workflow effects refuse unknown fields and noncanonical selector paths', async () => {
  const collect = '/api/integrations/bing-webmaster/collect', sync = '/api/integrations/mediavine/sync';
  const original = request(collect, 'POST', { assets: ['example.test'] });
  assert.equal((await ingestOperation('collectNow', original)).action, 'workflows.run');
  await assert.rejects(ingestOperation('discoverSites', original), OperationRefused);
  await assert.rejects(ingestOperation('getConfigDocuments', original), OperationRefused);
  const snapshot = await providerCollectionInput(original);
  assert.ok(Object.isFrozen(snapshot.input.assets));
  assert.throws(() => snapshot.input.assets.push('foreign.test'));
  for (const path of [collect + '?', collect + '?workspace=foreign', collect + '#fragment',
    '/api/integrations/Bing-webmaster/collect', '/api/integrations/bing%2Fwebmaster/collect']) {
    await assert.rejects(towerOperation(request(path, 'POST', { assets: ['example.test'] })), OperationRefused);
  }
  for (const body of [null, [], {}, { assets: [1] }, { assets: [''] }, { assets: Array(101).fill('example.test') },
    { assets: ['example.test'], provider: 'google' }, { assets: ['example.test'], lane: 'google' }]) {
    await assert.rejects(towerOperation(request(collect, 'POST', body)), OperationRefused);
  }
  for (const body of [{}, { asset: '' }, { asset: 'example.test', start: 1 },
    { asset: 'example.test', end: 'tomorrow' }, { asset: 'example.test', automatic: true }]) {
    await assert.rejects(towerOperation(request(sync, 'POST', body)), OperationRefused);
  }
  // A press may name report families; only plain family names, at least one.
  const named = await providerCollectionInput(request(collect, 'POST', { assets: ['example.test'], families: ['serp-panel'] }));
  assert.deepEqual(named.input, { provider: 'bing-webmaster', assets: ['example.test'], families: ['serp-panel'] });
  assert.ok(Object.isFrozen(named.input.families));
  for (const families of [[], 'serp-panel', ['Serp Panel'], [7], Array(33).fill('serp-panel')]) {
    await assert.rejects(towerOperation(request(collect, 'POST', { assets: ['example.test'], families })), OperationRefused);
  }
  assert.equal((await ingestOperation('syncMediavine', request(sync, 'POST', { asset: 'example.test' }))).action, 'workflows.run');
  await assert.rejects(ingestOperation('saveMediavineSettings', request(sync, 'POST', { asset: 'example.test' })), OperationRefused);
  const card = '/api/integrations/mediavine/settings', settings = { asset: 'example.test', siteId: 'example', enabled: true, holidayCalendar: 'US' };
  for (const original of [request('/api/integrations/mediavine/status'), request('/api/integrations/mediavine/status?asset=example.test&asset=other.test'),
    request('/api/integrations/mediavine/status?asset=example.test&workspace=other'), request(card + '?asset=other.test', 'PUT', settings),
    request(card, 'PUT', { ...settings, actor: 'owner' }), request(card, 'PUT', { ...settings, holidayCalendar: 'other' }), request(card, 'POST', settings),
  ]) await assert.rejects(towerOperation(original), OperationRefused);
});

test('live panels admit only their fixed method and bounded original selector', async () => {
  for (const [path, method] of [['/api/ga4/realtime', 'ga4Realtime'], ['/api/calendar/upcoming', 'calendarUpcoming']]) {
    const parsed = liveProviderReadRequest(request(path));
    assert.deepEqual(parsed, { method }); assert.ok(Object.isFrozen(parsed));
    assert.equal((await ingestOperation(method, request(path))).action, 'provider.read');
    for (const suffix of ['?', '?asset=example.com', '?workspaceId=foreign', '#fragment']) {
      assert.equal(liveProviderReadRequest(request(path + suffix)), null);
      await assert.rejects(ingestOperation(method, request(path + suffix)), OperationRefused);
    }
    for (const verb of ['HEAD', 'POST', 'PUT']) await assert.rejects(ingestOperation(method, request(path, verb)), OperationRefused);
    await assert.rejects(ingestOperation(method === 'ga4Realtime' ? 'calendarUpcoming' : 'ga4Realtime', request(path)), OperationRefused);
  }
  const path = '/api/site-name?domain=example.com';
  assert.deepEqual(liveProviderReadRequest(request(path)), { method: 'siteName', domain: 'example.com' });
  assert.equal((await towerOperation(request(path))).action, 'provider.read');
  for (const query of ['', '?domain=', '?domain=example.com&domain=foreign.com', '?domain=example.com&actor=forged', '?domain=%20example.com', '?domain=' + 'a'.repeat(513)]) {
    assert.equal(liveProviderReadRequest(request('/api/site-name' + query)), null);
    await assert.rejects(towerOperation(request('/api/site-name' + query)), OperationRefused);
  }
  await assert.rejects(ingestOperation('ga4Realtime', request(path)), OperationRefused);
});

const replay = { asset: 'example.test', ruleId: 'pulse_gap', config: { alpha: 0.05, maxWindowDays: 14 } };
test('stored research grammar binds only named tools and exact candidate replay fields', async () => {
  for (const body of [replay, { ...replay, metric: null, through: '2026-07-05' }]) {
    const parsed = await storedResearchReadRequest(request('/api/alerts/backtest', 'POST', body));
    assert.equal(parsed.method, 'backtestRule'); assert.equal(parsed.input.asset, body.asset);
    assert.deepEqual(parsed.input.config, body.config);
    assert.equal((await towerOperation(request('/api/alerts/backtest', 'POST', body))).action, 'evidence.read');
  }
  for (const body of [{ ...replay, actor: 'claimed' }, { ...replay, workspaceId: randomUUID() },
    { ...replay, config: { ...replay.config, saved: true } }, { ...replay, through: 'not-a-day' },
    { ...replay, asset: '' }, { ...replay, config: [] }, { settings: {} }]) {
    await assert.rejects(towerOperation(request('/api/alerts/backtest', 'POST', body)), OperationRefused);
  }
  for (const suffix of ['?', '?workspace=other', '#fragment'])
    await assert.rejects(towerOperation(request('/api/alerts/backtest' + suffix, 'POST', replay)), OperationRefused);
  for (const method of ['initialize', 'notifications/initialized', 'ping', 'tools/list'])
    assert.equal((await towerOperation(request('/api/mcp', 'POST', { jsonrpc: '2.0', method }))).action, 'mcp.connect');
  // A 2026-07-28 request names its version in _meta and may discover first.
  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
  for (const body of [{ jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: meta } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'property_report', arguments: { asset: 'example.test' }, _meta: meta } }])
    assert.equal((await towerOperation(request('/api/mcp', 'POST', body))).action, body.method === 'server/discover' ? 'mcp.connect' : 'evidence.read');
  for (const body of [{ jsonrpc: '2.0', method: 'ping', actor: 'claimed' },
    { jsonrpc: '2.0', method: 'ping', params: { action: 'provider.read' } },
    { jsonrpc: '2.0', id: null, method: 'ping' }, [{ jsonrpc: '2.0', id: 1, method: 'ping' }],
    { jsonrpc: '2.0', id: 1, method: 'resources/list' },
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'property_report', arguments: { asset: 'example.test' }, _meta: [] } },
    { jsonrpc: '2.0', method: 'tools/call', params: { name: 'research_lookup', arguments: { endpoint: 'report', params: {}, provider: 'other' } } }])
    await assert.rejects(towerOperation(request('/api/mcp', 'POST', body)), OperationRefused);
});


test('hosted mutation grammar rejects extra actor/selectors and keeps measurement assignments protected', async () => {
  for (const [path, method, body] of [
    ['/api/assets', 'POST', { id: 'example.test', displayName: 'Example', actor: 'forged' }],
    ['/api/assets/example.test', 'PATCH', { column: 'status', value: 'live', expect: 'build', workspaceId: 'foreign' }],
    ['/api/assets/example.test/annotations', 'POST', { kind: 'ship', asset: 'foreign.test' }],
    ['/api/assets/example.test/decisions', 'POST', { kind: 'query', key: 'fixture', status: 'marked', sessionId: 'forged' }],
    ['/api/flags/17', 'PATCH', { action: 'resolve', actor: 'forged' }],
    ['/api/flags/17', 'PATCH', { action: 'resolve', shown: 'home-words 730' }],
  ]) await assert.rejects(towerOperation(request(path, method, body)), OperationRefused);
  assert.equal((await towerOperation(request('/api/flags/17', 'PATCH', { action: 'tune', tuned: {} }))).action, 'measurement.write');
  assert.equal((await towerOperation(request('/api/assets/example.test/watch-windows', 'POST', {}))).action, 'measurement.write');
  for (const path of ['/api/assets/example.test?workspace=foreign', '/api/assets/example.test/annotations?actor=forged'])
    await assert.rejects(towerOperation(request(path, path.includes('annotations') ? 'POST' : 'PATCH', {})));
});


test('stored watch history fixes asset, query and released GSC metric without caller ranges', async () => {
  const base = '/api/assets/example.test/watch-query-history';
  for (const metric of ['clicks', 'impressions', 'ctr', 'position']) {
    const original = request(base + '?query=%20Shared%20query%20&metric=' + metric);
    assert.deepEqual(watchQueryHistoryRequest(original), { asset: 'example.test', query: 'Shared query', metric });
    assert.equal((await ingestOperation('watchQueryHistory', original)).action, 'evidence.read');
    await assert.rejects(ingestOperation('researchLookup', original), OperationRefused);
  }
  for (const suffix of ['?query=&metric=clicks', '?query=q&metric=sessions', '?query=q&metric=clicks&workspace=foreign',
    '?query=q&query=q', '?query=q&metric=clicks&first_day=2026-01-01', '?query=q&metric=clicks#fragment',
    '?metric=clicks', '?query=' + 'x'.repeat(2001) + '&metric=clicks']) {
    assert.equal(watchQueryHistoryRequest(request(base + suffix)), null);
    await assert.rejects(ingestOperation('watchQueryHistory', request(base + suffix)), OperationRefused);
  }
  for (const path of ['/api/assets/example%2Ftest/watch-query-history', '/api/assets/example.test/watch-query-history/']) {
    assert.equal(watchQueryHistoryRequest(request(path + '?query=q&metric=clicks')), null);
  }
  await assert.rejects(ingestOperation('watchQueryHistory', request(base + '?query=q&metric=clicks', 'POST', {})), OperationRefused);
});


test('collection switches are read by anyone in the workspace and changed by a choice of its owner', async () => {
  assert.equal(COLLECTION_SOURCES_ROUTE, COLLECTION_SOURCES_PATH);
  const read = request(COLLECTION_SOURCES_ROUTE), change = request(COLLECTION_SOURCES_ROUTE, 'POST', { source: 'google', on: false, expect: 0 });
  assert.deepEqual([collectionSourcesRequest(read), collectionSourcesRequest(change)], [{ method: 'GET' }, { method: 'POST' }]);
  assert.deepEqual([(await towerOperation(read)).action, (await towerOperation(change)).action], ['settings.read', 'collection.choose']);
  for (const refused of [request(COLLECTION_SOURCES_ROUTE, 'PUT', {}), request(COLLECTION_SOURCES_ROUTE, 'DELETE'),
    request(COLLECTION_SOURCES_ROUTE + '?workspace=' + randomUUID()), request(COLLECTION_SOURCES_ROUTE + '/google', 'POST', {})]) {
    assert.equal(collectionSourcesRequest(refused), null, `${refused.method} ${refused.url}`);
    await assert.rejects(towerOperation(refused), OperationRefused);
  }
});

for (const [what, path, expected, body] of [
  ["a person's saved view", PERSON_VIEW_PREFERENCE_PATH, '/api/me/preferences/view', { view: 'business', focus: ['money'] }],
  ["a person's last visit and reminders", PERSON_RETURN_PREFERENCE_PATH, '/api/me/preferences/return', { seen: '2026-07-29T12:00:00.000Z' }],
]) test(`${what}: one fixed path, read or replaced, naming no person, workspace or receiver`, async () => {
  assert.equal(path, expected);
  const read = request(path);
  const save = request(path, 'PUT', body);
  assert.deepEqual(personPreferenceRequest(read), { method: 'GET' });
  assert.deepEqual(personPreferenceRequest(save), { method: 'PUT' });
  for (const original of [read, save]) {
    const selected = await towerOperation(original);
    assert.deepEqual([selected.kind, selected.action, selected.rpcMethods], ['workspace', 'preferences.self', []]);
    await assert.rejects(ingestOperation('applyConfigOps', original), OperationRefused);
  }
  // Not a stored read: the generic hosted read dispatcher never receives it.
  assert.equal(isHostedStoredRead(read), false);
  for (const refused of [
    request(path, 'POST', {}), request(path, 'DELETE'),
    request(path + '?person=' + randomUUID()), request(path + '#x'),
    request('/api/me/preferences/theme'), request(path + '/'),
  ]) {
    assert.equal(personPreferenceRequest(refused), null, `${refused.method} ${refused.url}`);
    await assert.rejects(towerOperation(refused), OperationRefused);
  }
});

test('Product use presentation is exact and cannot replace neighboring measurement authority', async () => {
  const file = 'config/value-events.json';
  const stages = [{ eventName: 'document_open', label: 'Opened a document', group: 'primary' }];
  const classify = async (op) => (await towerOperation(config([op]))).action;
  assert.equal(await classify({kind: 'file-json-insert', file, pointer: '/assets/example.com', value: {productUseStages: stages}}), 'settings.write');
  assert.equal(await classify({kind: 'file-json-insert', file, pointer: '/assets/example.com/productUseStages', value: stages}), 'settings.write');
  assert.equal(await classify(set(file, '/assets/example.com/productUseStages/0/label', 'Opened', 'Opened a document')), 'settings.write');
  assert.equal(await classify({kind: 'file-json-delete', file, pointer: '/assets/example.com/productUseStages', expect: stages}), 'settings.write');
  assert.equal(await classify({kind: 'file-json-insert', file, pointer: '/assets/example.com/valueEvents', value: ['purchase']}), 'measurement.write');
  for (const pointer of ['', '/assets', '/assets/example.com']) {
    await assert.rejects(classify(set(file, pointer, {}, {})), OperationRefused);
  }
  for (const op of [
    {kind: 'file-json-delete', file, pointer: '/assets/example.com', expect: {productUseStages: stages}},
    {kind: 'file-json-insert', file, pointer: '/assets/example.com', value: {productUseStages: stages, valueEvents: ['purchase']}},
    set(file, '/assets/example.com/valueEvents/0', 'purchase', 'signup'),
    set('config/ga4-custom-dimensions.json', '/assets/example.com/eventParams/0', 'error', 'message')]) {
    assert.equal(await classify(op), 'measurement.write');
  }
  for (const pointer of ['/assets/example.com/productUseStages~1valueEvents', '/assets/example.com/productUseStages/0/valueEvents', '/assets/example.com/productUseStages~2']) {
    await assert.rejects(classify(set(file, pointer, 'x', 'y')), OperationRefused);
  }
});
