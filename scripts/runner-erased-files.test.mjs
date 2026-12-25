import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { runErasedFiles } from './runner/erased-files.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';

const UP = { running: true, ready: true };
const triedAt = '2026-09-01T00:00:00.000Z';

test('deletes the folders the ingest names and says so, in this folder only', async () => {
  const root = testFixtureRoot('n-runner-erased-');
  try {
    const at = (...names) => path.join(root, ...names);
    for (const asset of ['meadow.example', 'northwind.example']) {
      for (const name of ['history', 'downloads']) fs.mkdirSync(at(name, asset), { recursive: true });
    }
    const requests = [], lines = [];
    const deps = {
      owned: async () => true, readToken: async () => 'fixture-token', url: 'http://127.0.0.1:1/api/erased-files',
      folders: { reports: at('reports'), history: at('history'), others: [at('downloads')] },
      state: { skipping: null, running: false }, emit: (level, text) => lines.push(`${level} ${text}`), stopped: () => false,
      request: async (url, init) => {
        const body = JSON.parse(init.body);
        requests.push([url, init.headers.authorization, body]);
        return Response.json(body.folders ? { folders: [], unfinished: 0 } : { folders: [{ asset: 'meadow.example', triedAt }], unfinished: 1 });
      },
    };
    assert.deepEqual(await runErasedFiles(UP, deps), { unfinished: 0, failed: 0, tables: 0 });
    assert.deepEqual(requests, [
      ['http://127.0.0.1:1/api/erased-files', 'Bearer fixture-token', {}],
      ['http://127.0.0.1:1/api/erased-files', 'Bearer fixture-token', { folders: [{ asset: 'meadow.example', triedAt, deleted: true, tables: false }] }]]);
    for (const name of ['history', 'downloads']) assert.deepEqual(fs.readdirSync(at(name)), ['northwind.example']);
    assert.deepEqual(lines, []);

    // Another runner's ingest names its own products: nothing here is touched.
    assert.equal(await runErasedFiles(UP, { ...deps, owned: async () => false }), null);
    assert.equal(await runErasedFiles({ running: true, ready: false }, deps), null);
    assert.equal(await runErasedFiles(UP, { ...deps, request: async () => new Response(null, { status: 503 }) }), null);
    assert.equal(requests.length, 2);
    assert.equal(lines.length, 3);
    assert.ok(lines.every(line => line.startsWith('WARN erased files skipped') && !line.includes('.example')));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
