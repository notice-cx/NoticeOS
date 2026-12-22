import assert from 'node:assert/strict';
import { builtinModules, createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { guardedOutbound, localCustomerOutbound } from './local-customer-egress.mjs';
import { v4Miniflare } from './miniflare-v4.mjs';

const require = createRequire(new URL('../workers/ingest/package.json', import.meta.url));
const wrangler = createRequire(require.resolve('wrangler/package.json'));
const { Miniflare, Log } = v4Miniflare(wrangler);
const { buildSync } = wrangler('esbuild');
const API_KEY = 'fixture-bing-key-0123456789';
const COMPATIBILITY_DATE = '2026-07-06';
// The collectors' own readers, sending as a customer server's scheduled jobs do: through the guarded
// outbound function, with each answer passed to `raiseEgressFailure`.
const script = buildSync({
  stdin: {
    contents: `
      import { bingRequest } from './workers/ingest/src/bing-client.ts';
      import { readGa4CoreReport } from './workers/ingest/src/ga4-core.ts';
      import { normalizeSignalError } from './workers/ingest/src/signal-store.ts';
      import { raiseEgressFailure } from './workers/ingest/src/customer-egress-failure.ts';
      const store = { read: async work => work({ query: async () => [] }), write: async () => undefined };
      export default { async fetch(request, env) {
        const started = Date.now();
        const fetchImpl = async (input, init) => raiseEgressFailure(await fetch(input, init), env.PROOF);
        try {
          if (new URL(request.url).pathname === '/ga4') {
            const { response, body } = await readGa4CoreReport(store, '123456', fetchImpl, { method: 'POST',
              headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(20_000) },
              { lane: 'fixture', maxBytes: 65_536, clock: Date.now });
            return Response.json({ status: response.status, body, ms: Date.now() - started });
          }
          return Response.json({ body: await bingRequest('GetUserSites', {}, env.KEY, fetchImpl) });
        } catch (error) {
          const { code, message } = normalizeSignalError(error, 'failed');
          return Response.json({ code, message, ms: Date.now() - started });
        }
      } };
    `,
    resolveDir: fileURLToPath(new URL('../', import.meta.url)),
    sourcefile: 'customer-egress-failure.fixture.ts', loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
  mainFields: ['module', 'main'], conditions: ['workerd', 'browser'],
  external: [...builtinModules, ...builtinModules.map(name => `node:${name}`), 'cloudflare:*', 'pg-native'],
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire("/customer-egress-fixture.mjs");' },
}).outputFiles[0].text;

const networkError = () => new TypeError('fetch failed', { cause: Object.assign(
  new Error(`getaddrinfo EAI_AGAIN ssl.bing.com`), { code: 'EAI_AGAIN', syscall: 'getaddrinfo', hostname: 'ssl.bing.com' }) });

async function collector(t, transport) {
  const lines = [];
  const outbound = localCustomerOutbound({ googleDaily: true, collectorProviders: ['bing-webmaster'], transport });
  const runtime = new Miniflare({ cf: false, log: new Log(0), handleStructuredLogs: () => {}, modules: true, script,
    compatibilityDate: COMPATIBILITY_DATE, compatibilityFlags: ['nodejs_compat'], bindings: { KEY: API_KEY, PROOF: 'fixture-proof' },
    outboundService: guardedOutbound(outbound, { proof: 'fixture-proof', worker: 'collector', log: line => lines.push(line) }) });
  t.after(() => runtime.dispose());
  const read = async path => (await runtime.dispatchFetch(`https://collector.example.test${path}`)).json();
  return { read, lines };
}

test('a Google Analytics read that answers in 12 seconds succeeds within the reader\'s own limit', { timeout: 60_000 }, async t => {
  const { read } = await collector(t, async (url, init) => {
    assert.equal(url, 'https://analyticsdata.googleapis.com/v1beta/properties/123456:runReport');
    await delay(12_000, undefined, { signal: init.signal });
    return Response.json({ rows: [{ metricValues: [{ value: '7' }] }] });
  });
  const result = await read('/ga4');
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { rows: [{ metricValues: [{ value: '7' }] }] });
  assert.ok(result.ms >= 12_000);
});

test('a request the server cannot send is recorded as a network error or a timeout with its cause, never as a provider answer', { timeout: 60_000 }, async t => {
  for (const [failure, code, cause] of [
    [networkError, 'request_failed', /^Network error after \d+ ms: fetch failed getaddrinfo EAI_AGAIN$/u],
    [() => new DOMException('The operation was aborted due to timeout', 'TimeoutError'), 'request_timeout', /^Timed out after \d+ ms: TimeoutError$/u],
    [() => new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED 192.0.2.1:443'), { code: 'ECONNREFUSED', syscall: 'connect' }) }),
      'request_failed', /^Network error after \d+ ms: fetch failed connect ECONNREFUSED$/u],
  ]) {
    const { read, lines } = await collector(t, async () => { throw failure(); });
    const result = await read('/bing');
    assert.equal(result.code, code);
    assert.match(result.message, cause);
    assert.equal(lines.length, 1);
    assert.deepEqual({ ...lines[0], cause: undefined }, { event: 'egress_failure', worker: 'collector', provider: 'bing', kind: code === 'request_timeout' ? 'timeout' : 'network', cause: undefined });
    assert.equal(lines[0].cause, result.message);
    for (const text of [JSON.stringify(result), JSON.stringify(lines)]) {
      assert.ok(!text.includes(API_KEY) && !text.includes('ssl.bing.com') && !text.includes('192.0.2.1'), text);
    }
  }
});

test('a Bing refusal with a text page is recorded by its status, and a real answer passes unchanged', { timeout: 60_000 }, async t => {
  let answer = () => new Response('<html>Service Unavailable</html>', { status: 503, headers: { 'content-type': 'text/html',
    // A provider cannot pass for a failure the server raised: the mark needs the server's own proof.
    'x-noticeos-egress-failure': 'guess timeout' } });
  const { read, lines } = await collector(t, async url => {
    assert.equal(new URL(url).searchParams.get('apikey'), API_KEY);
    return answer();
  });
  const refused = await read('/bing');
  assert.deepEqual([refused.code, refused.message], ['bwt_http_503', 'Bing Webmaster request failed with HTTP 503.']);
  answer = () => Response.json({ d: [{ Url: 'https://example.com/' }] });
  assert.deepEqual(await read('/bing'), { body: { d: [{ Url: 'https://example.com/' }] } });
  assert.deepEqual(lines, []);
});
