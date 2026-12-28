import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runningVersion } from './running-version.mjs';

const FIRST = Date.parse('2026-10-05T12:00:00.000Z');
const HOUR = 3_600_000;
const version = letter => ({ commit: letter.repeat(40), committedAt: '2026-10-05T09:00:00.000Z', modified: false });
function fixture(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'noticeos-running-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const root = path.join(folder, 'app'), home = path.join(folder, 'home');
  fs.mkdirSync(root); fs.mkdirSync(home);
  const install = value => fs.writeFileSync(path.join(root, 'container-source.json'), JSON.stringify({ schema: 'noticeos-container-source/1', version: value }));
  return { root, home, install, file: path.join(home, '.local/running-version.json') };
}

test('a restart keeps the time a version first ran, and another version starts its own', t => {
  const f = fixture(t);
  f.install(version('a'));
  const since = new Date(FIRST).toISOString();
  assert.deepEqual(runningVersion(f.root, f.home, FIRST), { ...version('a'), since });
  assert.deepEqual(runningVersion(f.root, f.home, FIRST + HOUR), { ...version('a'), since });
  assert.equal(fs.statSync(f.file).mode & 0o077, 0);
  f.install(version('b'));
  assert.deepEqual(runningVersion(f.root, f.home, FIRST + 2 * HOUR), { ...version('b'), since: new Date(FIRST + 2 * HOUR).toISOString() });
  // Going back to the earlier version is a new start of it.
  f.install(version('a'));
  assert.equal(runningVersion(f.root, f.home, FIRST + 3 * HOUR).since, new Date(FIRST + 3 * HOUR).toISOString());
});

test('a source without a version has none, and records nothing', t => {
  const f = fixture(t);
  f.install(null);
  assert.equal(runningVersion(f.root, f.home, FIRST), null);
  assert.equal(fs.existsSync(f.file), false);
});

test('an unreadable or future record starts again, and a time that cannot be saved is left out', t => {
  const f = fixture(t);
  f.install(version('a'));
  fs.mkdirSync(path.dirname(f.file));
  for (const saved of ['not JSON', JSON.stringify({ commit: 'a'.repeat(40), since: 'soon' }), JSON.stringify({ commit: 'a'.repeat(40), since: new Date(FIRST + HOUR).toISOString() })]) {
    fs.writeFileSync(f.file, saved);
    assert.equal(runningVersion(f.root, f.home, FIRST).since, new Date(FIRST).toISOString());
  }
  fs.rmSync(path.dirname(f.file), { recursive: true });
  fs.writeFileSync(path.dirname(f.file), 'a file where the folder belongs');
  assert.deepEqual(runningVersion(f.root, f.home, FIRST), { ...version('a'), since: null });
});
