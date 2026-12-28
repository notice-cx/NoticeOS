import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { composeArchiveState } from '../deploy/compose/customer-entry.mjs';
import { removeExpiredReadings } from './customer-expired-readings.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';
import { Miniflare } from './worker-entry-test-fixture.mjs';

const DAY_MS = 86_400_000;
// Saves and answers a reading as cachedProviderRead does (workers/ingest/src/provider-read-cache.ts).
const script = `export default { async fetch(request) {
  const { key, text } = await request.json(), url = 'https://noticeos-cache.internal/' + key;
  const kept = await caches.default.match(url);
  if (kept) return Response.json([await kept.text(), 'kept']);
  await caches.default.put(url, new Response(text, { headers: { 'cache-control': 'max-age=86400' } }));
  return Response.json([text, 'fetched']);
} }`;

/** An installation's folder, and the app's own runtime over it. */
function installation(t) {
  const home = testFixtureRoot('expired-readings-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const state = path.join(home, '.wrangler/state/v3'), cache = path.join(state, 'cache'), indexes = path.join(cache, 'miniflare-CacheObject');
  const start = () => composeArchiveState(home, fs, folder => fs.mkdirSync(folder, { recursive: true, mode: 0o700 }));
  const app = async run => {
    const host = new Miniflare({ modules: true, script, resourcePersistencePath: state });
    try {
      return await run(async (key, text = 'fetched again') => (await host.dispatchFetch('http://app.example/', { method: 'POST', body: JSON.stringify({ key, text }) })).json());
    } finally { await host.dispose(); }
  };
  /** The index file of the readings, while the app is stopped. */
  const index = () => path.join(indexes, fs.readdirSync(indexes).find(name => /^[0-9a-f]{64}\.sqlite$/u.test(name)));
  const sql = (query, ...values) => {
    const store = new DatabaseSync(index());
    try { return store.prepare(query).all(...values); } finally { store.close(); }
  };
  const blobs = path.join(cache, 'default/blobs');
  return { state, cache, start, app, index,
    keys: () => sql('SELECT key FROM _mf_entries ORDER BY key').map(row => row.key.replace('https://noticeos-cache.internal/', '')),
    texts: () => fs.readdirSync(blobs).map(file => fs.readFileSync(path.join(blobs, file), 'utf8')).sort(),
    /** Makes a reading two days older, and returns its file. */
    age: key => path.join(blobs, sql('UPDATE _mf_entries SET expiration = expiration - ? WHERE key = ? RETURNING blob_id', 2 * DAY_MS, `https://noticeos-cache.internal/${key}`)[0].blob_id) };
}

test('a start deletes the readings whose time has passed, and the others still answer without a fetch', async t => {
  const { state, start, app, keys, texts, age } = installation(t);
  const readings = [['calendar/old', 'an old event'], ['calendar/now', 'a current event'], ['ga4/yesterday', 'old visitors'], ['ga4/today', 'current visitors']];
  assert.equal(start(), state);
  await app(async read => { for (const [key, text] of readings) assert.deepEqual(await read(key, text), [text, 'fetched']); });
  age('calendar/old');
  // A start that was cut off had deleted this file, and not the entry that names it.
  fs.rmSync(age('ga4/yesterday'));
  // The runtime alone leaves them: no page asks for the old keys again.
  await app(async read => assert.deepEqual(await read('ga4/today'), ['current visitors', 'kept']));
  assert.equal(keys().length, 4);

  start();
  assert.deepEqual(keys(), ['calendar/now', 'ga4/today']);
  assert.deepEqual(texts(), ['a current event', 'current visitors']);
  await app(async read => {
    assert.deepEqual(await read('calendar/now'), ['a current event', 'kept']);
    assert.deepEqual(await read('ga4/today'), ['current visitors', 'kept']);
    assert.deepEqual(await read('calendar/old'), ['fetched again', 'fetched']);
  });
  start();
  assert.deepEqual(texts(), ['a current event', 'current visitors', 'fetched again'], 'a start with nothing expired deletes nothing');
});

test('an old reading that cannot be deleted keeps its entry for the next start, and the app starts', async t => {
  const { state, app, start, keys, texts, age } = installation(t);
  await app(async read => { await read('calendar/old', 'an old event'); await read('calendar/now', 'a current event'); });
  const file = age('calendar/old'), said = [];
  fs.rmSync(file);
  fs.mkdirSync(path.join(file, 'in the way'), { recursive: true });
  removeExpiredReadings(state, { warn: line => said.push(line), hostFolder: '/srv/example' });
  assert.equal(said.length, 1);
  assert.ok(said[0].includes('/srv/example/state/.wrangler/state/v3/cache'), said[0]);
  assert.deepEqual(keys(), ['calendar/now', 'calendar/old']);
  await app(async read => assert.deepEqual(await read('calendar/now'), ['a current event', 'kept']));
  fs.rmSync(file, { recursive: true });
  start();
  assert.deepEqual([keys(), texts()], [['calendar/now'], ['a current event']]);
});

test('a damaged or missing cache folder does not stop the start', async t => {
  const { state, cache, start, app, index, texts } = installation(t);
  const said = [];
  t.mock.method(console, 'warn', line => said.push(line));
  assert.equal(start(), state);
  assert.deepEqual([fs.readdirSync(state), said], [[], []]);

  await app(read => read('calendar/now', 'a current event'));
  const file = index();
  for (const end of ['-wal', '-shm']) fs.rmSync(file + end, { force: true });
  fs.writeFileSync(file, 'no database '.repeat(500));
  assert.equal(start(), state);
  assert.equal(said.length, 1);
  assert.match(said[0], /file is not a database/u);
  assert.ok(said[0].includes(cache));
  assert.deepEqual(texts(), ['a current event']);
  // What the line tells the operator to do.
  fs.rmSync(cache, { recursive: true });
  start();
  await app(async read => assert.deepEqual(await read('calendar/now'), ['fetched again', 'fetched']));
  assert.equal(said.length, 1);
});
