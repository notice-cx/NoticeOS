import assert from 'node:assert/strict';
import test from 'node:test';
import { backupLogFields, jobCounts, workerLogEvent, writeCustomerLog } from './customer-log.mjs';
import { egressFailure, egressProvider } from './local-customer-egress.mjs';

// What a container log line must never hold, planted in every input below.
const SITE = 'areacode-fixture.example.com';
const SECRETS = ['owner@example.com', 'sk_live_fixture0123456789', 'ya29.fixture-access-token', 'fixture-bing-key-0123456789',
  SITE, 'apikey=', '{"request":"body"}', 'Bearer '];
const lines = [];
const log = line => writeCustomerLog(line, text => lines.push(text));

test.after(() => {
  assert.ok(lines.length > 0);
  for (const line of lines) {
    assert.doesNotThrow(() => JSON.parse(line));
    for (const secret of SECRETS) assert.ok(!line.includes(secret), `${secret} in ${line}`);
  }
});

test('a Worker warning is kept only as its event name and fixed fields', () => {
  const kept = [
    { level: 'warn', message: 'customer_live_minutes_unswept' },
    { level: 'warn', message: JSON.stringify({ event: 'ga4_core_timeout', lane: 'counters', property: '123456', stage: 'response_headers',
      status: 504, elapsedMs: 20_001, url: 'https://areacode-fixture.example.com/?apikey=fixture-bing-key-0123456789' }) },
    { level: 'error', message: 'Error: could not reach https://areacode-fixture.example.com for owner@example.com with Bearer ya29.fixture-access-token' },
  ].map(workerLogEvent);
  assert.deepEqual(kept, [
    { event: 'worker', level: 'warn', name: 'customer_live_minutes_unswept' },
    { event: 'worker', level: 'warn', name: 'ga4_core_timeout', lane: 'counters', stage: 'response_headers', status: 504, elapsedMs: 20_001 },
    { event: 'worker', level: 'error', name: 'unnamed' },
  ]);
  for (const line of kept) log(line);
  for (const entry of [{ level: 'log', message: 'owner@example.com' }, { level: 'info', message: 'customer_ready' },
    { level: 'warn', message: 'Saved 3 sites for owner@example.com' },
    { level: 'warn', message: JSON.stringify({ event: 'owner@example.com', code: 'x' }) },
    { level: 'warn', message: SITE }, { level: 'warn', message: JSON.stringify({ event: SITE }) }]) {
    assert.equal(workerLogEvent(entry), null);
  }
  const named = workerLogEvent({ level: 'warn', message: JSON.stringify({ event: 'site_check_failed',
    lane: SITE, stage: SITE, kind: SITE, code: SITE, outcome: SITE, status: 503 }) });
  assert.deepEqual(named, { event: 'worker', level: 'warn', name: 'site_check_failed', status: 503 });
  log(named);
  log(workerLogEvent({ level: 'error', message: SITE }));
  assert.deepEqual([jobCounts({ outcome: SITE }), backupLogFields({ ok: false, stage: SITE, cause: SITE })], [{}, { ok: false }]);
});

test('a job\'s answer is logged as counts, and a backup as its stage and cause', () => {
  const counts = jobCounts({ attempted: 3, succeeded: 2, failed: [{ asset: 'areacode-fixture.example.com', error: 'owner@example.com' }],
    outcome: 'ran', reason: 'sk_live_fixture0123456789', history: { body: '{"request":"body"}' } });
  assert.deepEqual(counts, { attempted: 3, succeeded: 2, failed: 1, outcome: 'ran' });
  assert.deepEqual(jobCounts({ outcome: 'Saved for owner@example.com' }), {});
  log({ event: 'job', job: 'counters', state: 'exhausted', ...counts });
  const backup = backupLogFields({ ok: false, stage: 'export', cause: 'd1_invalid_response', detail: 'Bearer ya29.fixture-access-token',
    target: 'areacode-fixture.example.com' });
  assert.deepEqual(backup, { ok: false, stage: 'export', cause: 'd1_invalid_response' });
  assert.deepEqual(backupLogFields({ ok: true, cause: 'owner@example.com' }), { ok: true });
  log({ event: 'job', job: 'backup', state: 'exhausted', ...backup });
});

test('a failed request is described by Node\'s error codes, never its address or message', () => {
  const dns = new TypeError('fetch failed', { cause: Object.assign(
    new Error('getaddrinfo ENOTFOUND areacode-fixture.example.com'), { code: 'ENOTFOUND', syscall: 'getaddrinfo', hostname: 'areacode-fixture.example.com' }) });
  assert.deepEqual(egressFailure(dns, 170.4), { kind: 'network', cause: 'Network error after 170 ms: fetch failed getaddrinfo ENOTFOUND' });
  const parse = new TypeError('Failed to parse URL from https://ssl.bing.com/?apikey=fixture-bing-key-0123456789');
  assert.deepEqual(egressFailure(parse, 1), { kind: 'network', cause: 'Network error after 1 ms: TypeError' });
  const headers = new TypeError('fetch failed', { cause: Object.assign(new Error('Headers Timeout Error'), { code: 'UND_ERR_HEADERS_TIMEOUT' }) });
  assert.equal(egressFailure(headers, 60_000).kind, 'timeout');
  assert.equal(egressFailure(new DOMException('This operation was aborted', 'AbortError'), 5).cause, 'Network error after 5 ms: AbortError');
  assert.deepEqual(['https://analyticsdata.googleapis.com/v1beta/x', 'https://ssl.bing.com/webmaster', 'https://areacode-fixture.example.com/',
    'not a url'].map(egressProvider), ['google', 'bing', 'other', 'other']);
  for (const error of [dns, parse, headers]) log({ event: 'egress_failure', provider: 'other', ...egressFailure(error, 3) });
});
