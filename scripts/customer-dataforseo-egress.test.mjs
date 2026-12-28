import assert from 'node:assert/strict';
import test from 'node:test';
import { DATAFORSEO_ACCOUNT_PATH, DATAFORSEO_EGRESS_BEACONS, DATAFORSEO_ORIGIN, DATAFORSEO_QUEUE_PATHS, DATAFORSEO_REPORT_PATHS, localDataForSeoOutbound } from './customer-dataforseo-egress.mts';

test('the paid transport forwards only one request to an approved report and sends no auth to health probes', async () => {
  const calls = [];
  const send = localDataForSeoOutbound({ async transport(url, options) {
    calls.push({ url, ...options });
    return new Response(null, { status: 307, headers: { location: 'https://foreign.example.test/' } });
  } });
  const headers = { authorization: `Basic ${Buffer.from('fixture:fixture').toString('base64')}`, 'content-type': 'application/json', cookie: 'drop' };
  const url = DATAFORSEO_ORIGIN + '/v3' + DATAFORSEO_REPORT_PATHS.rankedKeywords;
  const body = JSON.stringify([{ target: 'fixture.example.test' }]);
  for (const request of [new Request(url), new Request(url + '?expanded=yes', { method: 'POST', headers, body }),
    new Request(DATAFORSEO_ORIGIN + '/v3/serp/google/news/task_post', { method: 'POST', headers, body }),
    new Request(url, { method: 'POST', headers, body: '[{},{}]' }), new Request(url, { method: 'POST', body })]) {
    assert.equal((await send(request)).status, 403);
  }
  assert.equal((await send(new Request(url, { method: 'POST', headers, body }))).status, 502);
  const aiMode = DATAFORSEO_ORIGIN + '/v3/serp/google/ai_mode/live/advanced';
  assert.equal((await send(new Request(aiMode, { method: 'POST', headers, body }))).status, 502);
  assert.equal((await send(new Request(DATAFORSEO_ORIGIN + DATAFORSEO_ACCOUNT_PATH, { headers }))).status, 502);
  assert.equal((await send(new Request(DATAFORSEO_EGRESS_BEACONS[0], { headers }))).status, 502);
  assert.deepEqual(calls.map(({ url, method, headers, body, redirect }) => [url, method, headers.authorization, headers.cookie, body, redirect]), [
    [url, 'POST', headers.authorization, undefined, body, 'manual'],
    [aiMode, 'POST', headers.authorization, undefined, body, 'manual'],
    [DATAFORSEO_ORIGIN + DATAFORSEO_ACCOUNT_PATH, 'GET', headers.authorization, undefined, undefined, 'manual'],
    [DATAFORSEO_EGRESS_BEACONS[0], 'GET', undefined, undefined, undefined, 'manual'],
  ]);
});

test('the paid transport hands one search to the queue at a time and reads only a named result or the list of accepted searches', async () => {
  const calls = [];
  const send = localDataForSeoOutbound({ async transport(url, { method, body }) {
    calls.push([method, url.slice(DATAFORSEO_ORIGIN.length + 3), body]);
    return Response.json({});
  } });
  const headers = { authorization: `Basic ${Buffer.from('fixture:fixture').toString('base64')}`, 'content-type': 'application/json' };
  const post = (path, body) => new Request(`${DATAFORSEO_ORIGIN}/v3${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  const get = (path, init = { headers }) => new Request(`${DATAFORSEO_ORIGIN}/v3${path}`, init);
  const { handIn, result, accepted } = DATAFORSEO_QUEUE_PATHS, id = '01291721-1535-0066-0000-8f0635c0dc89';
  for (const request of [post(handIn, [{}, {}]), get(handIn), get(result), get(`${result}${id}/x`), get(`${result}../${id}`),
    get(`${result}${id}?resolve_goto_urls=true`), get(result + id, {}), post(result + id, [{}]), get(accepted)]) {
    assert.equal((await send(request)).status, 403, `${request.method} ${request.url}`);
  }
  assert.deepEqual(calls, []);
  for (const request of [post(handIn, [{ keyword: 'fixture' }]), get(result + id), post(accepted, [{ limit: 1000 }])]) {
    assert.equal((await send(request)).status, 200);
  }
  assert.deepEqual(calls, [['POST', handIn, '[{"keyword":"fixture"}]'], ['GET', result + id, undefined], ['POST', accepted, '[{"limit":1000}]']]);
});
