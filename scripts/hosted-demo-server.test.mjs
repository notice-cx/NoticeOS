import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync, existsSync } from 'node:fs';
import { testFixtureRoot } from './test-fixture-root.mjs';
import path from 'node:path';
import http from 'node:http';
import { Server } from 'node:net';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { CHANGE_CHECK_MS, CHANGE_TOPICS } from './change-topics.mjs';
import { demoScenarioHash, generateDemoScenario } from './demo-scenario.mjs';
import { captureHostedDemoServerOptions, hostedDemoRuntimeFileContent, PUBLIC_ORIGIN_PLACEHOLDER, publicPage, statcounterTag, readDemoArtifact, readHostedDemoRuntimeFile, startHostedDemoServer } from './hosted-demo-server.mjs';
import { REPO_ROOT } from './test-config-isolation.mjs';
import { v4Miniflare } from './miniflare-v4.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const origin = 'https://demo.example.com', release = 'a'.repeat(64);
function fixture(input = { seed: 'gateway-fixture', cutoff: '2026-10-04T00:00:00.000Z' }) {
  const root = testFixtureRoot('demo-gateway-');
  for (const folder of ['client', 'tower', 'ingest', 'worker']) mkdirSync(path.join(root, folder));
  const bodies = { 'client/index.html': '<link rel="canonical" href="__NOTICEOS_PUBLIC_ORIGIN__/"><main>Compiled preview</main>', 'client/brand.zip': 'synthetic-design-system',
    'tower/main.js': `export default {async fetch(request,env){if(new URL(request.url).pathname==='/api/outside'){const refused=await fetch('https://example.invalid/');return new Response('denied:'+refused.status)}return new Response(await env.INGEST.echo(request.url))}}`,
    'ingest/main.js': `import {WorkerEntrypoint} from 'cloudflare:workers';export default class extends WorkerEntrypoint {echo(value){return 'private:'+value}}` };
  for (const [name, value] of Object.entries(bodies)) writeFileSync(path.join(root, name), value);
  const worker = name => ({ main: name + '/main.js', modulesRoot: name, compatibilityDate: '2026-07-06', compatibilityFlags: ['nodejs_compat'] });
  const manifest = { version: 1, release, client: 'client', tower: worker('tower'), ingest: worker('ingest'),
    files: Object.fromEntries(Object.entries(bodies).map(([name, value]) => [name, sha(value)])), publicFiles: ['client/index.html', 'client/brand.zip'] };
  const save = () => writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(manifest)); save();
  const scenario = generateDemoScenario({ ...input, release: 'b'.repeat(40) });
  const workspaceId = scenario.manifest.workspaceId;
  const identity = { connectionString: 'postgres://identity:synthetic@127.0.0.1:6400/db', trustedOrigin: origin, sessionSecret: 'synthetic-fixture-session-secret' };
  const tasks = { profile: 'demo', trustedOrigin: origin, demoWorkspaceId: workspaceId, identity, ntasks: { origin: 'http://127.0.0.1:8787' } };
  const activity = { sourceRoot: root, scenario, workspaceId, serviceId: '11111111-1111-4111-8111-111111111111',
    connectionString: 'postgres://service:synthetic@127.0.0.1:6400/db', grantConnectionString: 'postgres://grant:synthetic@127.0.0.1:6400/db',
    ntasks: { origin: 'http://127.0.0.1:8787', token: 'ntasks_service.synthetic-fixture-token' }, projects: [] };
  const options = { version: 1, publicOrigin: origin, listen: { host: '127.0.0.1', port: 6409 }, artifactRoot: root,
    workerStateRoot: path.join(root, 'worker'), workspaceDatabaseUrl: 'postgres://app:synthetic@127.0.0.1:6400/db', tasks, activity };
  return { root, manifest, save, options, close: () => rmSync(root, { recursive: true, force: true }) };
}
/** The port of the server the running test started. */
let port;
/** Start the server on a port the kernel picks as it binds: another copy of
 * this file, or any other process, can hold a port chosen earlier. */
async function start(options, adapters) {
  const { listen } = Server.prototype;
  Server.prototype.listen = function (asked, ...rest) {
    if (asked !== options.listen.port) return listen.call(this, asked, ...rest);
    this.once('listening', () => { port = this.address().port; });
    return listen.call(this, 0, ...rest);
  };
  try { return await startHostedDemoServer(options, adapters); } finally { Server.prototype.listen = listen; }
}
function request(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const outgoing = http.request({ agent: false, host: '127.0.0.1', port, path: url, method, headers: { host: 'demo.example.com', ...headers } }, incoming => {
      const chunks = []; incoming.on('data', chunk => chunks.push(chunk)); incoming.on('end', () => resolve({ status: incoming.statusCode, headers: incoming.headers, text: Buffer.concat(chunks).toString() }));
    }); outgoing.on('error', reject); outgoing.end(body);
  });
}
function adapters(overrides = {}) {
  const calls = [], closed = [];
  const composed = { openTasks: async () => ({ handle: async proof => { calls.push({ lane: 'tasks', proof }); return Response.json({ projects: [] }); }, close: async () => { closed.push('tasks'); } }),
    startActivity: async () => ({ status: () => ({ running: true, error: null }), close: async () => { closed.push('activity'); } }),
    openWorkers: options => { calls.push({ lane: 'configuration', options }); return { getWorker: async () => ({}),
      dispatchFetch: async (url, init) => { calls.push({ lane: 'worker', proof: new Request(url, init) }); return Response.json({ mode: 'demo' }); },
      dispose: async () => { closed.push('workers'); } }; }, ...overrides };
  return { composed, calls, closed };
}

async function until(predicate) {
  for (let attempt = 0; attempt < 200; attempt++) { if (predicate()) return; await delay(5); }
  assert.fail('Synthetic stream did not reach its expected state');
}
function stream(headers = {}) {
  return new Promise((resolve, reject) => {
    const outgoing = http.get({ agent: false, host: '127.0.0.1', port, path: '/api/changes', headers: { host: 'demo.example.com', ...headers } }, incoming => {
      let text = '';
      const closed = new Promise(done => incoming.once('close', done));
      incoming.on('data', chunk => { text += chunk; });
      incoming.on('error', () => {});
      resolve({ incoming, text: () => text, closed, close: async () => { incoming.destroy(); outgoing.destroy(); await closed; } });
    });
    outgoing.once('error', reject);
  });
}

test('shared demo SSE streams incrementally, outlives the ordinary deadline, and releases its last watch', async t => {
  const f = fixture(), reads = [], clients = []; let server, version = 'a', block = false, interrupted;
  const a = adapters({ openWorkers: () => ({ getWorker: async () => ({}), dispose: async () => {},
    dispatchFetch: async (url, init) => {
      if (new URL(url).pathname === '/api/session') return Response.json({ mode: 'demo' });
      reads.push({ url, init });
      if (block) return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => { interrupted = true; reject(new Error('cancelled')); }, { once: true }));
      const tag = `"${new URL(url).pathname === '/api/work' ? version : 'a'}"`;
      return init.headers['if-none-match'] === tag ? new Response(null, { status: 304, headers: { etag: tag } }) : Response.json({}, { headers: { etag: tag } });
    } }) });
  try {
    server = await start(f.options, a.composed);
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    clients.push(await stream({ cookie: 'unrelated=synthetic' }));
    await until(() => reads.length === CHANGE_TOPICS.length && clients[0].text().includes('retry: 5000'));
    clients.push(await stream());
    await until(() => clients[1].text().includes('retry: 5000'));
    assert.equal(reads.length, 4, 'a second visitor shares the same initial read');
    for (const client of clients) {
      assert.equal(client.incoming.statusCode, 200);
      assert.match(client.incoming.headers['content-type'], /^text\/event-stream/u);
      assert.equal(client.incoming.headers['x-accel-buffering'], 'no');
      assert.equal(client.incoming.headers['x-noticeos-release'], release);
    }
    version = 'b';
    t.mock.timers.tick(CHANGE_CHECK_MS);
    await until(() => clients.every(client => client.text().includes('"topics":["work"]')));
    assert.equal(reads.length, 8, 'one read per topic per tick for both visitors');
    for (const { url, init } of reads) {
      assert.equal(new URL(url).origin, origin);
      assert.equal(init.headers['x-noticeos-workspace-id'], f.options.tasks.demoWorkspaceId);
      for (const name of ['cookie', 'authorization', 'x-noticeos-session-id']) assert.equal(init.headers[name], undefined);
    }
    t.mock.timers.tick(21_000);
    await until(() => reads.length === 12 && clients.every(client => client.text().includes(':\n\n')));
    assert.ok(clients.every(client => !client.incoming.destroyed), 'admitted streams remain open past 35 seconds');
    await clients[0].close();
    block = true; t.mock.timers.tick(CHANGE_CHECK_MS);
    await until(() => reads.length === 13);
    const pending = reads.at(-1).init.signal;
    await clients[1].close();
    await until(() => pending.aborted && interrupted);
    const count = reads.length; t.mock.timers.tick(60_000); await delay(10);
    assert.equal(reads.length, count, 'no timer reads after last disconnect');
    block = false; clients.push(await stream());
    await until(() => reads.length === count + 4);
    block = true; t.mock.timers.tick(CHANGE_CHECK_MS); await until(() => reads.length === count + 5);
    const shutdownRead = reads.at(-1).init.signal;
    await server.close(); await clients[2].closed;
    assert.equal(shutdownRead.aborted, true);
    t.mock.timers.tick(60_000); await delay(10); assert.equal(reads.length, count + 5);
  } finally { for (const client of clients) await client.close(); await server?.close(); t.mock.timers.reset(); f.close(); }
});

test('demo stream rejects foreign authority, selectors, sessions, methods and releases before watching', async () => {
  const f = fixture(), a = adapters(); let server;
  try {
    server = await start(f.options, a.composed);
    for (const [url, options, status] of [
      ['/api/changes', { headers: { host: 'foreign.example.com' } }, 400],
      ['/api/changes', { headers: { origin: 'https://foreign.example.com' } }, 403],
      ['/api/changes', { headers: { 'sec-fetch-site': 'cross-site' } }, 403],
      ['/api/changes', { headers: { 'x-noticeos-workspace-id': '22222222-2222-4222-8222-222222222222' } }, 403],
      ['/api/changes', { headers: { 'x-noticeos-session-id': '22222222-2222-4222-8222-222222222222' } }, 403],
      ['/api/changes', { headers: { authorization: 'Bearer synthetic' } }, 403],
      ['/api/changes', { method: 'POST', body: '{}' }, 405],
      ['/api/changes?workspace=other', {}, 405],
      ['/api/changes', { headers: { 'x-noticeos-release': 'b'.repeat(64) } }, 409],
      [`/visit/${'a'.repeat(32)}/api/changes`, {}, 404],
    ]) assert.equal((await request(url, options)).status, status, JSON.stringify(options));
    assert.equal(a.calls.filter(call => call.lane === 'worker').length, 0);
  } finally { await server?.close(); f.close(); }
  const denied = fixture(), inactive = adapters({ openWorkers: () => ({ getWorker: async () => ({}), dispose: async () => {}, dispatchFetch: async () => new Response(null, { status: 403 }) }) });
  try { server = await start(denied.options, inactive.composed); assert.equal((await request('/api/changes')).status, 403); }
  finally { await server?.close(); denied.close(); }
});

test('ordinary demo requests retain their deadline and abort pending work', async t => {
  const f = fixture(); let server, signal;
  const a = adapters({ openWorkers: () => ({ getWorker: async () => ({}), dispose: async () => {},
    dispatchFetch: async (_url, init) => { signal = init.signal; return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })); },
  }) });
  try {
    server = await start(f.options, a.composed);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const pending = assert.rejects(request('/api/ordinary'), error => error.code === 'ECONNRESET');
    await until(() => signal !== undefined);
    t.mock.timers.tick(35_000); await pending; assert.equal(signal.aborted, true);
  } finally { await server?.close(); t.mock.timers.reset(); f.close(); }
});

test('shutdown releases a stream still waiting for session admission, including a late response', async () => {
  const f = fixture(); let server, signal, finish, cancelled = false;
  const a = adapters({ openWorkers: () => ({ getWorker: async () => ({}), dispose: async () => {},
    dispatchFetch: async (_url, init) => { signal = init.signal; return new Promise(resolve => { finish = resolve; }); },
  }) });
  try {
    server = await start(f.options, a.composed);
    const pending = assert.rejects(request('/api/changes'), error => error.code === 'ECONNRESET');
    await until(() => signal !== undefined);
    await server.close(); await pending; assert.equal(signal.aborted, true);
    finish(new Response(new ReadableStream({ cancel() { cancelled = true; } })));
    await until(() => cancelled);
  } finally { await server?.close(); f.close(); }
});

test('private config and artifact validation refuse overrides, private files and changed bytes before acquisition', () => {
  const f = fixture();
  try {
    assert.equal(captureHostedDemoServerOptions(f.options).publicOrigin, origin);
    for (const changed of [{ ...f.options, profile: 'standalone' }, { ...f.options, publicOrigin: 'http://demo.example.com' },
      { ...f.options, tasks: { ...f.options.tasks, trustedOrigin: 'https://other.example.com' } }]) assert.throws(() => captureHostedDemoServerOptions(changed));
    const runtime = path.join(f.root, 'runtime.json'); writeFileSync(runtime, hostedDemoRuntimeFileContent(f.options), { mode: 0o600 });
    assert.equal(readHostedDemoRuntimeFile(runtime).version, 1); chmodSync(runtime, 0o644); assert.throws(() => readHostedDemoRuntimeFile(runtime));
    assert.ok(readDemoArtifact(f.root).publicFiles.includes('client/brand.zip'));
    writeFileSync(path.join(f.root, 'client/.env'), 'synthetic'); f.manifest.files['client/.env'] = sha('synthetic'); f.manifest.publicFiles.push('client/.env'); f.save();
    assert.throws(() => readDemoArtifact(f.root)); f.manifest.publicFiles.pop(); f.save();
    writeFileSync(path.join(f.root, 'client/index.html'), 'changed'); assert.throws(() => readDemoArtifact(f.root));
  } finally { f.close(); }
});

test('the runtime file setup writes for the public preview names its scenario and reads back whole', () => {
  const f = fixture({ seed: 'public-preview', cutoff: '2026-10-19T12:00:00.000Z' });
  try {
    const runtime = path.join(f.root, 'runtime.json'), content = hostedDemoRuntimeFileContent(f.options);
    // The scenario alone outgrows the reader's bound; its inputs and hash do not.
    assert.ok(Buffer.byteLength(JSON.stringify(f.options.activity.scenario)) > 1024 * 1024);
    assert.ok(Buffer.byteLength(content) < 64 * 1024);
    writeFileSync(runtime, content, { mode: 0o600 });
    const read = readHostedDemoRuntimeFile(runtime);
    assert.equal(demoScenarioHash(read.activity.scenario), demoScenarioHash(f.options.activity.scenario));
    assert.equal(captureHostedDemoServerOptions(read).activity.workspaceId, f.options.activity.workspaceId);
    const saved = JSON.parse(content);
    for (const [index, scenario] of [{ ...saved.activity.scenario, hash: 'f'.repeat(64) }, { ...saved.activity.scenario, seed: 'other-seed' },
      { ...saved.activity.scenario, extra: true }, f.options.activity.scenario].entries()) {
      const changed = path.join(f.root, `changed-${index}.json`);
      writeFileSync(changed, JSON.stringify({ ...saved, activity: { ...saved.activity, scenario } }), { mode: 0o600 });
      assert.throws(() => readHostedDemoRuntimeFile(changed));
    }
  } finally { f.close(); }
});

test('actual HTTP gateway preserves original proof, refuses hostile Host/release and exposes only built routes', async () => {
  const f = fixture(), a = adapters(); let server;
  try {
    server = await start(f.options, a.composed);
    const startup = a.calls.length;
    assert.equal((await request('/api/config', { headers: { host: 'foreign.example.com', 'x-forwarded-host': 'demo.example.com' } })).status, 400);
    assert.equal((await request('/api/tasks', { method: 'POST', headers: { 'x-noticeos-release': 'd'.repeat(64) }, body: '{}' })).status, 409);
    assert.equal(a.calls.length, startup);
    const returned = await request('/api/tasks', { method: 'POST', headers: { origin: 'https://foreign.example.com', 'sec-fetch-site': 'cross-site',
      'x-forwarded-proto': 'https', forwarded: 'host=foreign.example.com', 'x-noticeos-workspace-id': 'foreign', 'content-type': 'application/json' }, body: '{"exact":true}' });
    assert.equal(returned.headers['x-noticeos-release'], release);
    const proof = a.calls.find(call => call.lane === 'tasks').proof;
    assert.equal(proof.url, origin + '/api/tasks'); assert.equal(proof.headers.get('origin'), 'https://foreign.example.com');
    assert.equal(proof.headers.get('sec-fetch-site'), 'cross-site'); assert.equal(proof.headers.get('forwarded'), null);
    assert.equal(proof.headers.get('x-forwarded-proto'), null); assert.equal(await proof.text(), '{"exact":true}');
    for (const [address, method] of [['/api/workspaces', 'GET'], ['/api/access/me', 'PATCH'], ['/api/fields?project=fixture', 'GET'],
      ['/api/changes?after=0', 'GET'], ['/api/version', 'GET'], ['/api/home', 'GET'], ['/api/areas', 'GET'],
      ['/api/areas/area-1/overview?cursor=history', 'GET'], ['/api/areas/area-1/goals/ffffffff-ffff-4fff-8fff-ffffffffffff?history=1', 'GET'],
      ['/api/areas/area-1/projects', 'GET'], ['/api/areas/area-1/projects/ab-1', 'GET']]) {
      await request(address, { method, ...(method === 'PATCH' ? { body: '{}' } : {}) });
      assert.equal(a.calls.at(-1).lane, 'tasks', address);
      assert.equal(a.calls.at(-1).proof.url, origin + address);
    }
    // Only an Area page's reads: its icon, its goal list and unknown parts stay with the Workers.
    const taskCalls = () => a.calls.filter(call => call.lane === 'tasks').length;
    const beforeOtherAreaAddresses = taskCalls();
    for (const address of ['/api/areas/area-1/icon', '/api/areas/area-1/goals', '/api/areas/area-1/settings']) await request(address);
    assert.equal(taskCalls(), beforeOtherAreaAddresses);
    for (const address of ['/health', '/health/operations/job', '/workflows/job', '/assets/example.com/search', '/alerts/history', '/wall',
      '/tasks/projects/example.com/tasks', '/tasks/settings/projects']) {
      // The page's absolute URLs name the configured origin, never a request header's.
      assert.equal((await request(address)).text, `<link rel="canonical" href="${origin}/"><main>Compiled preview</main>`);
    }
    // Public pages open at each declared address, with and without optional
    // parts. Profile belongs to a verified customer workspace.
    const routes = [...readFileSync(path.join(REPO_ROOT, 'apps/tower/src/App.tsx'), 'utf8').matchAll(/path: "([^"]+)"/gu)]
      .map(match => match[1]).filter(route => route !== '*' && !route.startsWith('/dev/'));
    assert.ok(routes.includes('/agents'));
    for (const route of routes) {
      for (const address of new Set([route.replace(/\/:\w+\?/gu, '').replace(/:\w+/gu, 'example'), route.replace(/:\w+\??/gu, 'example')])) {
        assert.equal((await request(address)).status, address === '/profile' ? 404 : 200, address);
      }
    }
    for (const address of ['/@vite/client', '/@fs/etc/passwd', '/src/main.tsx', '/manifest.json', '/client/.env', '/assets/missing.js.map']) assert.equal((await request(address)).status, 404);
    assert.equal((await request('/brand.zip')).status, 200);
    // The Wall's live traffic and meetings are answered here, synthetically, before any Worker or task service.
    const before = a.calls.length;
    const meetings = JSON.parse((await request('/api/calendar/upcoming')).text);
    assert.deepEqual([meetings.feedsConfigured, meetings.feedsOk, meetings.calendars.map(feed => feed.status)], [1, 1, ['ok']]);
    assert.ok(Array.isArray(meetings.meetings) && meetings.meetings.length > 0);
    assert.ok(Array.isArray(JSON.parse((await request('/api/ga4/realtime')).text).assets));
    for (const address of ['/api/calendar/upcoming?feed=work', '/api/ga4/realtime?asset=x']) assert.equal((await request(address)).status, 405);
    assert.equal((await request('/api/calendar/upcoming', { method: 'POST', body: '{}' })).status, 405);
    assert.equal(a.calls.length, before);
    assert.equal((await request('/__noticeos_health')).status, 200);
    const config = a.calls.find(call => call.lane === 'configuration').options;
    assert.equal(config.host, '127.0.0.1'); assert.equal(config.cf, false); assert.equal(config.logRequests, false);
    assert.equal(config.resourcePersistencePath, f.options.workerStateRoot);
    assert.equal((await config.workers[0].outboundService(new Request('https://example.invalid/'))).status, 403);
  } finally { await server?.close(); assert.deepEqual(a.closed.sort(), ['activity', 'tasks', 'workers']); f.close(); }
});

test('startup failure closes each acquired capability without publishing a listener', async () => {
  const f = fixture(), a = adapters({ startActivity: async () => { throw new Error('synthetic'); } });
  try { await assert.rejects(start(f.options, a.composed)); assert.deepEqual(a.closed.sort(), ['tasks', 'workers']); }
  finally { f.close(); }
});

test('oversized request never reaches a capability and oversized response closes its owned connection', async () => {
  const f = fixture(), a = adapters(); let server;
  try {
    server = await start(f.options, a.composed);
    const refused = await request('/api/tasks', { method: 'POST', body: 'x'.repeat(256 * 1024 + 1) }).catch(error => {
      assert.equal(error.code, 'ECONNRESET'); return { status: 400 };
    });
    assert.equal(refused.status, 400);
    assert.equal(a.calls.filter(call => call.lane === 'tasks').length, 0);
  } finally { await server?.close(); f.close(); }
  const other = fixture(), oversized = adapters({ openTasks: async () => ({ handle: async () => new Response('x'.repeat(8 * 1024 * 1024 + 1)), close: async () => undefined }) });
  try {
    server = await start(other.options, oversized.composed);
    await assert.rejects(request('/api/tasks'), error => error.code === 'ECONNRESET');
  } finally { await server?.close(); other.close(); }
});

test('pinned actual workerd receives canonical public URL through private Worker RPC and denies external HTTP', async () => {
  const f = fixture(); const require = createRequire(new URL('../workers/ingest/package.json', import.meta.url));
  const wrangler = createRequire(require.resolve('wrangler/package.json')), { Miniflare, Log } = v4Miniflare(wrangler);
  const a = adapters({ openWorkers: options => new Miniflare({ ...options, log: new Log(0) }) }); let server;
  try {
    server = await start(f.options, a.composed);
    assert.equal((await request('/api/proof')).text, 'private:https://demo.example.com/api/proof');
    assert.equal((await request('/api/outside')).text, 'denied:403');
  } finally { await server?.close(); f.close(); }
});


// Exercise the real launcher boundary with the pinned workerd, without databases.
function ownedGroupGone(pid, probe = process.kill) {
  try { probe(-pid, 0); return false; }
  catch (error) {
    // A Darwin group still being reaped may return EPERM. It remains unknown,
    // never absent, until the existing bounded wait obtains ESRCH.
    if (error.code === 'EPERM') return false;
    assert.equal(error.code, 'ESRCH'); return true;
  }
}
test('a refused group probe cannot authorize fixture deletion', () => {
  const refused = () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); };
  assert.equal(ownedGroupGone(123, refused), false);
  assert.equal(ownedGroupGone(123, () => undefined), false);
  assert.equal(ownedGroupGone(123, () => { throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); }), true);
  assert.throws(() => ownedGroupGone(123, () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); }), /EACCES/);
});

/** How long a launch that should close normally gets to do so, from its stop
 * to its exit, in the supervisor and the runtime alike. A stop sent during
 * startup spends part of it on the rest of that startup; the deadline modes
 * pass their own. */
const CLOSE_GRACE_MS = 6000;
/** How long a launch gets to report ready. Readiness waits for Miniflare's
 * workerd to start; with three launches at once a loaded CI runner took over
 * 7 s. Every other wait in a launch keeps the short bound. */
const READY_MS = 20_000;
/** A launch's whole budget: ready, a normal close, then cleanup. */
const LAUNCH_MS = READY_MS + CLOSE_GRACE_MS + 10_000;

async function launchFixture(t, mode, { signal = 'SIGTERM', group = false, graceMs = CLOSE_GRACE_MS } = {}) {
  const f = fixture(), trace = path.join(f.root, 'trace.jsonl');
  const runtimeFile = path.join(f.root, 'runtime.json'); writeFileSync(runtimeFile, JSON.stringify(f.options), { mode: 0o600 });
  const workerFile = path.join(f.root, 'runtime-child.mjs'), supervisorFile = path.join(f.root, 'supervisor.mjs');
  const url = name => pathToFileURL(path.resolve('scripts', name)).href;
  // A stop sent at fork checks that the supervisor keeps it until the runtime
  // can receive it. Its limit runs while the runtime starts, so this runtime
  // loads neither the server nor workerd; startup-stop covers closing those.
  writeFileSync(workerFile, mode === 'immediate-stop' ? `
    import { appendFileSync } from 'node:fs';
    import { runHostedDemoWorker } from ${JSON.stringify(url('hosted-demo-worker.mjs'))};
    const note=event=>appendFileSync(${JSON.stringify(trace)},JSON.stringify({event,pid:process.pid})+'\\n');
    await new Promise(resolve=>setTimeout(resolve,150));
    await runHostedDemoWorker(process.argv[3], async()=>{
      note('startup-entered');
      return {close:async()=>{note('close-start');note('close-complete')}};
    },{graceMs:${CLOSE_GRACE_MS}});
  ` : `
    import { readFileSync, appendFileSync } from 'node:fs';
    import { createRequire } from 'node:module';
    import { Server } from 'node:net';
    import { spawn } from 'node:child_process';
    import { runHostedDemoWorker } from ${JSON.stringify(url('hosted-demo-worker.mjs'))};
    import { startHostedDemoServer } from ${JSON.stringify(url('hosted-demo-server.mjs'))};
    import { v4Miniflare } from ${JSON.stringify(url('miniflare-v4.mjs'))};
    const mode=${JSON.stringify(mode)}, trace=${JSON.stringify(trace)};
    const note=event=>appendFileSync(trace,JSON.stringify({event,pid:process.pid})+'\\n');
    const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
    const require=createRequire(${JSON.stringify(pathToFileURL(path.resolve('workers/ingest/package.json')).href)});
    const wrangler=createRequire(require.resolve('wrangler/package.json')); const {Miniflare,Log}=v4Miniflare(wrangler);
    try {
      await runHostedDemoWorker(process.argv[3], async file=>{
        note('startup-entered'); process.stdout.write('startup-entered\\n');
        if(mode==='startup-stop')await delay(150);
        const options=JSON.parse(readFileSync(file,'utf8'));
        // The kernel picks the gateway's port as it binds. A port found free any
        // earlier can belong to another process by then, which ends the launch.
        const {listen}=Server.prototype;
        Server.prototype.listen=function(port,...rest){return listen.call(this,port===options.listen.port?0:port,...rest)};
        const server=await startHostedDemoServer(options,{
          openTasks:async()=>{
            let command,closed;
            if(mode==='detached-normal'){
              command=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',detached:true});
              closed=new Promise(resolve=>command.once('close',resolve));
              appendFileSync(trace,JSON.stringify({event:'descendant',pid:command.pid})+'\\n');
            }
            return {handle:async()=>Response.json({projects:[]}),close:async()=>{if(command){process.kill(-command.pid,'SIGTERM');await closed}await delay(50);note('tasks-closed')}};
          },
          openWorkers:opts=>{
            const mf=new Miniflare({...opts,log:new Log(0),handleStructuredLogs:()=>{}});
            return {getWorker:name=>mf.getWorker(name),dispatchFetch:(...args)=>mf.dispatchFetch(...args),dispose:async()=>{await mf.dispose();note('workers-closed')}};
          },
          startActivity:async()=>{
            if(mode==='startup-failure')throw new Error('synthetic startup');
            return {status:()=>({running:true,error:null}),close:async()=>{await delay(80);note('activity-closed');if(mode==='close-failure')throw new Error('synthetic close')}};
          }
        });
        note('runtime-acquired');
        if(mode==='disconnect'||mode==='disconnect-deadline'){setImmediate(()=>process.disconnect())}
        if(mode==='unexpected-exit'||mode==='deadline'||mode==='orphan-deadline'||mode==='disconnect-deadline'||mode==='fixture-failure'){
          const descendant=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',detached:true});
          appendFileSync(trace,JSON.stringify({event:'descendant',pid:descendant.pid})+'\\n');
          if(mode==='unexpected-exit')setImmediate(()=>process.exit(7));
        }
        return {close:async()=>{note('close-start');if(mode==='deadline'||mode==='orphan-deadline'||mode==='disconnect-deadline')await new Promise(()=>{});await server.close();note('close-complete')}};
      },{graceMs:mode==='orphan-deadline'?300:${CLOSE_GRACE_MS}});
    }catch{note('failed');process.exitCode=1}
  `);
  writeFileSync(supervisorFile, `
    import {appendFileSync} from 'node:fs';
    import {tracingChannel} from 'node:diagnostics_channel';
    import {superviseHostedDemo} from ${JSON.stringify(url('hosted-demo-serve.mjs'))};
    const trace=${JSON.stringify(trace)};
    const channel=tracingChannel('child_process.spawn');
    const observer={end:({process:child})=>{
      child.once('spawn',()=>appendFileSync(trace,JSON.stringify({event:'runtime-forked',pid:child.pid})+'\\n'));
      child.on('message',message=>{
        if(message?.type==='noticeos-demo-group-owned'||message?.type==='noticeos-demo-group-closed')
          appendFileSync(trace,JSON.stringify({event:message.type,pid:message.pid,lease:message.lease,keys:Object.keys(message).sort()})+'\\n');
      });
    }};
    channel.subscribe(observer);
    const sentinel=()=>appendFileSync(trace,JSON.stringify({event:'unrelated-signal-listener'})+'\\n');
    process.on('SIGTERM',sentinel);
    const pending=superviseHostedDemo(${JSON.stringify(runtimeFile)}, {worker:new URL(${JSON.stringify(pathToFileURL(workerFile).href)}),graceMs:${graceMs}});
    if(${JSON.stringify(mode)}==='immediate-stop')process.kill(process.pid,'SIGTERM');
    process.exitCode=await pending;
    channel.unsubscribe(observer);
    appendFileSync(trace,JSON.stringify({event:'supervisor-closed',code:process.exitCode,sentinelKept:process.listeners('SIGTERM').includes(sentinel)})+'\\n');
    process.off('SIGTERM',sentinel);
  `);
  const child=spawn(process.execPath,[supervisorFile],{env:process.env,detached:true,stdio:['ignore','pipe','pipe']});
  let stdout='',stderr='',timer;
  child.stdout.on('data',chunk=>{stdout+=chunk}); child.stderr.on('data',chunk=>{stderr+=chunk});
  let ended=null;
  const closed=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>{ended={code,signal};resolve(ended)});});
  const events=(publishedOnly=false)=>{
    const text=readFileSync(trace,'utf8');
    const lines=publishedOnly?text.split('\n').slice(0,-1):text.trim().split('\n');
    return lines.map(line=>JSON.parse(line));
  };
  const gone=pid=>{try{process.kill(pid,0);return false}catch(error){assert.equal(error.code,'ESRCH');return true}};
  const wait=(predicate,ms=7000)=>new Promise((resolve,reject)=>{
    const finish=(settle,value)=>{clearTimeout(until);clearInterval(check);settle(value)};
    const until=setTimeout(()=>finish(reject,new Error('Owned fixture deadline: '+stdout+' '+stderr)),ms);
    const check=setInterval(()=>{try{if(predicate())finish(resolve)}catch(error){finish(reject,error)}},10);
  });
  try {
    const awaitsReady=!['startup-failure','disconnect','disconnect-deadline','unexpected-exit','immediate-stop'].includes(mode);
    if(awaitsReady){
      const ready=mode==='startup-stop'?'startup-entered':'Demo preview ready.';
      await wait(()=>{
        if(stdout.includes(ready))return true;
        if(ended)throw new Error('Supervisor closed before "'+ready+'": '+JSON.stringify(ended));
        return false;
      },READY_MS);
      // Readiness arrives on stdout; detached-child custody arrives on IPC.
      // Acquire the recorded child before interrupting either process.
      if(['deadline','orphan-deadline','fixture-failure','detached-normal'].includes(mode))await wait(()=>{
        const saved=events(true),descendants=saved.filter(record=>record.event==='descendant');
        return descendants.length===1&&descendants.every(record=>
          saved.some(owned=>owned.event==='noticeos-demo-group-owned'&&owned.pid===record.pid));
      });
      if(mode==='fixture-failure')assert.fail('Synthetic fixture assertion after acquisition');
      if(mode==='orphan-deadline')child.kill('SIGKILL');else if(group)process.kill(-child.pid,signal);else child.kill(signal);
    }
    // A launch not awaited ready may still be starting when this bound begins.
    const result=await Promise.race([closed,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Supervisor failed to close')),(awaitsReady?0:READY_MS)+CLOSE_GRACE_MS+4000)})]);clearTimeout(timer);
    const saved=events();
    for(const record of saved.filter(x=>x.event.startsWith('noticeos-demo-group-')))
      assert.deepEqual(record.keys,['lease','pid','type']);
    for(const record of saved.filter(x=>x.event==='descendant'))
      assert.ok(saved.some(x=>x.event==='noticeos-demo-group-owned'&&x.pid===record.pid),'detached command custody published');
    if(mode==='detached-normal')for(const record of saved.filter(x=>x.event==='descendant'))
      assert.ok(saved.some(x=>x.event==='noticeos-demo-group-closed'&&x.pid===record.pid),'closed command custody revoked');
    for(const record of saved.filter(x=>x.event==='descendant'))await wait(()=>gone(record.pid));
    assert.equal(gone(child.pid),true);
    if(mode==='orphan-deadline'){
      const runtime=saved.find(x=>x.event==='runtime-acquired');
      await wait(()=>gone(runtime.pid));
      assert.equal(result.signal,'SIGKILL');assert.ok(saved.some(x=>x.event==='close-start'));
      t.diagnostic(JSON.stringify({mode,supervisorPid:child.pid,events:saved,result,stderr}));
      return;
    }
    assert.equal(saved.at(-1).event,'supervisor-closed');assert.equal(saved.at(-1).sentinelKept,true);
    if(['startup-failure','close-failure','unexpected-exit','deadline','disconnect-deadline'].includes(mode))assert.equal(result.code,1);else assert.equal(result.code,0);
    assert.equal(result.signal,null);
    if(mode==='immediate-stop')assert.ok(saved.some(x=>x.event==='close-complete'));
    if(['normal','detached-normal','startup-stop','disconnect','close-failure'].includes(mode)){
      for(const event of ['tasks-closed','activity-closed','workers-closed'])assert.ok(saved.some(x=>x.event===event),event);
      if(mode!=='close-failure')assert.ok(saved.some(x=>x.event==='close-complete'));
    }
    if(mode==='startup-failure')for(const event of ['tasks-closed','workers-closed'])assert.ok(saved.some(x=>x.event===event),event);
    if(mode==='startup-stop')assert.equal(stdout.includes('Demo preview ready.'),false);
    if(mode==='normal'&&signal==='SIGTERM')assert.ok(saved.some(x=>x.event==='unrelated-signal-listener'));
    t.diagnostic(JSON.stringify({mode,signal,group,supervisorPid:child.pid,events:saved,result,stderr}));
  }catch(error){
    // What the launch reached before cleanup ends it: a runtime that exited and
    // one that never became ready otherwise report the same deadline.
    t.diagnostic(JSON.stringify({mode,failure:error.message,ended,stdout,stderr,events:existsSync(trace)?events(true):[]}));
    throw error;
  }finally{
    clearTimeout(timer);
    const recorded=existsSync(trace)?events():[];
    const groups=[...new Set(recorded.filter(x=>x.event==='runtime-forked'||x.event==='startup-entered'||x.event==='runtime-acquired'||x.event==='descendant').map(x=>x.pid))];
    const descendants=recorded.filter(x=>x.event==='descendant').map(x=>x.pid);
    const groupGone=ownedGroupGone;
    for(const pid of groups){
      if(!groupGone(pid)){try{process.kill(-pid,'SIGKILL')}catch(error){if(error.code!=='ESRCH'&&error.code!=='EPERM')throw error}}
    }
    if(child.exitCode===null&&child.signalCode===null){try{process.kill(-child.pid,'SIGKILL')}catch(error){if(error.code!=='ESRCH')throw error}}
    await closed;
    for(const pid of groups)await wait(()=>groupGone(pid));
    for(const pid of descendants)await wait(()=>gone(pid));
    assert.equal(gone(child.pid),true);
    assert.ok(groups.length,'Unknown runtime ownership: retain fixture '+f.root);
    t.diagnostic(JSON.stringify({cleanup:{supervisorPid:child.pid,runtimeGroups:groups,descendantPids:descendants,allAbsentBeforeFixtureRemoval:true}}));
    f.close();
  }
}

// Each launch owns its fixture folder, port and process groups, so three run
// at once (issue #25): in series they were 13 launches end to end.
describe('supervised fixture launches', { concurrency: 3 }, () => {
  test('real SIGTERM supervisor awaits task, activity and pinned Miniflare closure', {timeout:LAUNCH_MS}, t=>launchFixture(t,'normal'));
  test('terminal-group SIGINT reaches supervisor while isolated runtime closes normally', {timeout:LAUNCH_MS}, t=>launchFixture(t,'normal',{signal:'SIGINT',group:true}));
  test('stop during startup is latched and acquired capabilities close before exit', {timeout:LAUNCH_MS}, t=>launchFixture(t,'startup-stop'));
  test('startup failure retires acquired pinned Worker and task capabilities', {timeout:LAUNCH_MS}, t=>launchFixture(t,'startup-failure'));
  test('cleanup failure remains nonzero after all other capabilities close', {timeout:LAUNCH_MS}, t=>launchFixture(t,'close-failure'));
  test('IPC disconnect initiates awaited runtime closure', {timeout:LAUNCH_MS}, t=>launchFixture(t,'disconnect'));
  test('unexpected runtime exit retires its exact remaining descendant group', {timeout:LAUNCH_MS}, t=>launchFixture(t,'unexpected-exit'));
  test('shutdown deadline retires only the exact runtime group and reports failure', {timeout:LAUNCH_MS}, t=>launchFixture(t,'deadline',{graceMs:200}));

  test('lost supervisor leaves bounded orphan cleanup in the exact runtime group', {timeout:LAUNCH_MS}, t=>launchFixture(t,'orphan-deadline'));

  test('TERM immediately after fork remains latched before runtime IPC listener exists', {timeout:LAUNCH_MS}, t=>launchFixture(t,'immediate-stop'));

  test('lost runtime IPC starts supervisor deadline even without an OS signal', {timeout:LAUNCH_MS}, t=>launchFixture(t,'disconnect-deadline',{graceMs:200}));

  test('assertion failure after acquisition awaits detached runtime and descendant retirement before fixture removal', {timeout:LAUNCH_MS}, async t=>{await assert.rejects(launchFixture(t,'fixture-failure'),/Synthetic fixture assertion after acquisition/)});

  test('normal shutdown awaits detached executor-shaped command and revokes its custody without secret IPC', {timeout:LAUNCH_MS}, t=>launchFixture(t,'detached-normal'));
});

test("the demo head's absolute URLs are the placeholder the server fills from its configured origin", () => {
  const head = readFileSync(path.join(REPO_ROOT, 'apps/tower/vite/demo-head.html'), 'utf8');
  for (const name of ['canonical', 'og:url', 'og:image', 'twitter:image']) {
    assert.match(head, new RegExp(`(?:rel|property|name)="${name}"[^>]*"${PUBLIC_ORIGIN_PLACEHOLDER}/`, 'u'), name);
  }
  assert.equal(publicPage(Buffer.from(`<a href="${PUBLIC_ORIGIN_PLACEHOLDER}/">`), 'https://demo.example.com'), '<a href="https://demo.example.com/">');
  assert.equal(publicPage(Buffer.from(PUBLIC_ORIGIN_PLACEHOLDER), 'https://a.example"<'), 'https://a.example&#34;&#60;');
});

test("the demo's pages carry the operator's Statcounter project, and only a well-formed one", () => {
  assert.equal(statcounterTag(undefined), ''); assert.equal(statcounterTag(''), '');
  const tag = statcounterTag('12345678:0123abcd');
  assert.match(tag, /var sc_project=12345678;var sc_invisible=1;var sc_security="0123abcd";/u);
  assert.match(tag, /<script src="https:\/\/www\.statcounter\.com\/counter\/counter\.js" async><\/script>/u);
  assert.match(tag, /src="https:\/\/c\.statcounter\.com\/12345678\/0\/0123abcd\/1\/"/u);
  assert.match(tag, /record_pageview/u, 'an app view change counts as a page view');
  for (const value of ['12345678', '12345678:0123ABCD', 'x:0123abcd', '1";alert(1);//:0123abcd', '12345678:0123abcd\n']) {
    assert.throws(() => statcounterTag(value), value);
  }
  assert.equal(publicPage(Buffer.from('<body><main></main></body>'), 'https://demo.example.com', '<i></i>'), '<body><main></main><i></i></body>');
  assert.throws(() => publicPage(Buffer.from('<main></main>'), 'https://demo.example.com', '<i></i>'));
});
