import assert from 'node:assert/strict';
import test from 'node:test';

import { LANES } from './creds-check.mjs';

const clarity = LANES.find((lane) => lane.id === 'clarity');

/** Probes Clarity against a stub and answers which bearer it presented. The
 * probe's call-cap warning is kept off stdout, which carries the runner's own
 * protocol. */
async function probe(vars, status = 200) {
  const original = { fetch: globalThis.fetch, write: process.stdout.write };
  const bearers = [];
  globalThis.fetch = async (url, init) => {
    bearers.push(init.headers.Authorization);
    return new Response('[]', { status });
  };
  process.stdout.write = () => true;
  try {
    return { result: await clarity.probe(vars), bearers };
  } finally {
    globalThis.fetch = original.fetch;
    process.stdout.write = original.write;
  }
}

test('one probe spends one call, on the first asset in the map that has a token', async () => {
  const vars = { CLARITY_TOKENS: JSON.stringify({ 'blog.example.com': '', 'shop.example.com': ' shop ', 'docs.example.com': 'docs' }) };
  assert.equal(clarity.configured(vars), true);
  const { result, bearers } = await probe(vars);
  assert.deepEqual(bearers, ['Bearer shop']);
  assert.deepEqual(result.proofs, [{ integrationId: 'clarity', assets: ['shop.example.com'] }]);

  // A refusal names the map entry to correct.
  const refused = await probe(vars, 401);
  assert.match(refused.result.rows[0].sub[0], /^fix: CLARITY_TOKENS\["shop\.example\.com"\] /);
});

test('with no token in the map the probe makes no call', async () => {
  assert.equal(clarity.configured({}), false);
  const { result, bearers } = await probe({ CLARITY_TOKENS: '{}' });
  assert.deepEqual(bearers, []);
  assert.equal(result.rows[0].state, 'skip');
});
