import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { removeRequestTrace, requestTraceFolder } from './request-trace.mjs';

// That the real server records nothing is proved where a real one starts
// (scripts/start.test.mjs). Here: what deleting an old record may touch.

function stateFolder(t) {
  const base = mkdtempSync(path.join(os.tmpdir(), 'request-trace-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const state = path.join(base, 'state');
  mkdirSync(path.join(state, 'v3', 'r2'), { recursive: true });
  writeFileSync(path.join(state, 'v3', 'r2', 'report'), 'kept');
  return { base, state };
}
const never = () => assert.fail('nothing to report');

test('an old record is deleted, the report files beside it stay, and a second start finds nothing to do', (t) => {
  const { state } = stateFolder(t);
  const store = path.join(requestTraceFolder(state), 'miniflare-wobs-trace-store');
  mkdirSync(store, { recursive: true });
  writeFileSync(path.join(store, 'trace.sqlite'), 'https://provider.example/?apikey=invented');

  removeRequestTrace(state, { warn: never });
  assert.equal(existsSync(requestTraceFolder(state)), false);
  removeRequestTrace(state, { warn: never });
  assert.equal(readFileSync(path.join(state, 'v3', 'r2', 'report'), 'utf8'), 'kept');
});

test('a link in the record’s place is removed without touching what it points to', (t) => {
  const { base, state } = stateFolder(t);
  const elsewhere = path.join(base, 'elsewhere');
  mkdirSync(elsewhere);
  writeFileSync(path.join(elsewhere, 'other'), 'kept');
  symlinkSync(elsewhere, requestTraceFolder(state));

  removeRequestTrace(state, { warn: never });
  assert.equal(existsSync(requestTraceFolder(state)), false);
  assert.equal(readFileSync(path.join(elsewhere, 'other'), 'utf8'), 'kept');
});

test('a record that cannot be deleted is named, and the start goes on', (t) => {
  const { state } = stateFolder(t);
  const refused = (hostFolder) => {
    const lines = [];
    removeRequestTrace(state, {
      remove: () => { throw Object.assign(new Error('refused'), { code: 'EACCES' }); },
      warn: (line) => lines.push(line),
      hostFolder,
    });
    assert.equal(lines.length, 1);
    assert.ok(lines[0].includes('EACCES'));
    return lines[0];
  };
  // Compose passes an empty value when the installation names no folder.
  assert.ok(refused('').includes(requestTraceFolder(state)));
  const inContainer = refused('/srv/example-notice');
  assert.ok(inContainer.includes('/srv/example-notice/state/.wrangler/state/v3/observability'));
  assert.ok(!inContainer.includes(state), 'a path inside the container means nothing on the computer');
});
