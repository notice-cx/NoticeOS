import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { Agent, request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { issueSiteToken, markedTokenWorkspace, siteTokenWorkspace } from '../packages/postgres/src/site-token.ts';
import { customerServer } from './local-customer.mjs';
import { SITE_INTAKE_LIMITS, siteIntakeQueue } from './site-intake-queue.mjs';

const secret = randomBytes(48).toString('base64url');
const madeUp = workspaceId => `noticeos_site_v1.${workspaceId}.${randomBytes(32).toString('base64url')}`;
const { running, runningPerGroup, waitingPerGroup, retryAfterSeconds } = SITE_INTAKE_LIMITS;
const until = async holds => {
  for (let tries = 0; !holds(); tries++) {
    assert.ok(tries < 400, 'waited too long');
    await new Promise(resolve => { setTimeout(resolve, 10); });
  }
};

test('only this installation can mark a token as issued', () => {
  const [one, two] = [randomUUID(), randomUUID()];
  const token = issueSiteToken(secret, one);
  assert.equal(siteTokenWorkspace(token), one);
  assert.equal(markedTokenWorkspace(secret, token), one);
  assert.notEqual(issueSiteToken(secret, one), token);
  for (const other of [madeUp(one), token.replace(one, two), token.slice(0, -1), token + 'A', '', 'wrong', issueSiteToken(secret.split('').reverse().join(''), one)]) {
    assert.equal(markedTokenWorkspace(secret, other), null, other);
  }
  assert.throws(() => issueSiteToken('', one));
});

test('a turn that never comes ends, and a finished one passes on in order', async () => {
  const queue = siteIntakeQueue({ running: 2, runningPerGroup: 1, waiting: 3, waitingPerGroup: 2, waitMs: 40, retryAfterSeconds: 1 });
  const { signal } = new AbortController();
  const first = await queue.turn('a', signal), other = await queue.turn('b', signal);
  assert.equal(await queue.turn('a', signal), null, 'not within the wait');
  const gone = new AbortController();
  const left = queue.turn('a', gone.signal), next = queue.turn('a', signal), last = queue.turn('c', signal);
  assert.equal(queue.full('a'), true);
  assert.equal(await queue.turn('a', signal), null, 'too many of one group wait');
  gone.abort();
  assert.equal(await left, null);
  first();
  first();
  const second = await next;
  assert.equal(typeof second, 'function');
  other();
  assert.equal(typeof await last, 'function', 'the place the other group left');
  assert.equal(await queue.turn('d', signal), null, 'ending a turn twice makes no place');
});

test('made-up tokens take neither the places of a right one nor those of a page', async () => {
  const origin = 'https://fixture.example.test';
  const held = [], started = [];
  // Stands in for the app: a site's request ends when the test says so.
  const runtime = { dispatchFetch(address, input) {
    if (new URL(address).pathname === '/api/session') return Promise.resolve(new Response('page'));
    started.push(input.headers.authorization ?? 'none');
    return new Promise(resolve => { held.push(() => resolve(new Response('taken', { status: 201 }))); });
  } };
  const gate = customerServer(origin, runtime, 'proof', undefined, { release: 'fixture', bridgePeer: '127.0.0.1', siteTokenSecret: secret });
  const agent = new Agent({ keepAlive: true });
  const fetchFrom = (path, { token, method = 'POST', body = '{}', signal } = {}) => new Promise((resolve, reject) => {
    const sent = httpRequest({ agent, host: '127.0.0.1', port: gate.address().port, path, method, signal, headers: { host: new URL(origin).host,
      'x-forwarded-proto': 'https', ...(method === 'POST' ? { 'content-length': Buffer.byteLength(body), 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: 'Bearer ' + token } : {}) } }, async reply => {
      let text = '';
      for await (const chunk of reply) text += chunk;
      resolve({ status: reply.statusCode, headers: reply.headers, text });
    });
    sent.on('error', reject);
    sent.end(method === 'POST' ? body : undefined);
  });
  try {
    await new Promise(resolve => { gate.listen(0, '127.0.0.1', resolve); });
    const [one, two, three] = [randomUUID(), randomUUID(), randomUUID()];
    const kinds = [() => madeUp(one), () => undefined, () => 'wrong'];
    const flood = Array.from({ length: runningPerGroup + waitingPerGroup + 40 }, (_, index) =>
      fetchFrom(index % 2 ? '/api/pulse' : '/api/annotations', { token: kinds[index % kinds.length]() }));
    const replies = [];
    for (const sent of flood) sent.then(reply => replies.push(reply), () => {});
    await until(() => replies.length === 40);
    for (const { status, headers, text } of replies) {
      assert.deepEqual([status, headers['retry-after'], headers['cache-control'], text], [503, String(retryAfterSeconds), 'no-store', '{"error":"busy"}']);
    }
    assert.equal(started.length, runningPerGroup, 'all other senders share one part of the places');

    assert.equal((await fetchFrom('/api/session', { method: 'GET' })).status, 200);
    const right = issueSiteToken(secret, one);
    const report = fetchFrom('/api/pulse', { token: right });
    await until(() => started.includes('Bearer ' + right));
    held.at(-1)();
    assert.equal((await report).status, 201);

    // One workspace's own senders are bounded too, and all of them together.
    const own = Array.from({ length: runningPerGroup + 2 }, () => fetchFrom('/api/pulse', { token: right }));
    const others = [two, three].flatMap(id => Array.from({ length: runningPerGroup }, () => fetchFrom('/api/pulse', { token: issueSiteToken(secret, id) })));
    await until(() => started.length === running + 1);
    await new Promise(resolve => { setTimeout(resolve, 50); });
    assert.equal(started.length, running + 1);
    let finished = false;
    const all = Promise.all([...own, ...others, ...flood]).then(list => { finished = true; return list; });
    await until(() => { for (const end of held.splice(0)) end(); return finished; });
    const statuses = (await all).map(reply => reply.status);
    assert.equal(statuses.filter(status => status === 503).length, 40);
    assert.ok(statuses.slice(0, own.length + others.length).every(status => status === 201));

    // Hanging up frees no place: the app is still at work on the request.
    const leaving = new AbortController();
    const before = started.length;
    const gone = Array.from({ length: runningPerGroup }, () => fetchFrom('/api/pulse', { token: right, signal: leaving.signal }).catch(() => 'gone'));
    await until(() => started.length === before + runningPerGroup);
    leaving.abort();
    assert.deepEqual(await Promise.all(gone), gone.map(() => 'gone'));
    const next = fetchFrom('/api/pulse', { token: right });
    await new Promise(resolve => { setTimeout(resolve, 100); });
    assert.equal(started.length, before + runningPerGroup);
    held.shift()();
    await until(() => started.length === before + runningPerGroup + 1);
    for (const end of held.splice(0)) end();
    assert.equal((await next).status, 201);
  } finally { agent.destroy(); gate.closeAllConnections(); gate.close(); }
});
