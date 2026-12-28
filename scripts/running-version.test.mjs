import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runningVersion } from './running-version.mts';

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

test('local changes on the same commit start their own time, and so does going back', t => {
  const f = fixture(t);
  for (const [index, modified] of [false, true, false].entries()) {
    f.install({ ...version('a'), modified });
    const now = FIRST + index * HOUR, since = new Date(now).toISOString();
    assert.deepEqual(runningVersion(f.root, f.home, now), { ...version('a'), modified, since });
    assert.equal(runningVersion(f.root, f.home, now + HOUR / 2).since, since);
  }
});

test('a source without a version has none, and records nothing', t => {
  const f = fixture(t);
  f.install(null);
  assert.equal(runningVersion(f.root, f.home, FIRST), null);
  assert.equal(fs.existsSync(f.file), false);
});

test('an unreadable, incomplete or future record starts again, and a time that cannot be saved is left out', t => {
  const f = fixture(t);
  f.install(version('a'));
  fs.mkdirSync(path.dirname(f.file));
  const { commit, modified } = version('a'), early = new Date(FIRST - HOUR).toISOString(), late = new Date(FIRST + HOUR).toISOString();
  for (const saved of ['not JSON', JSON.stringify({ commit, since: early }), JSON.stringify({ commit, modified, since: 'soon' }), JSON.stringify({ commit, modified, since: late })]) {
    fs.writeFileSync(f.file, saved);
    assert.equal(runningVersion(f.root, f.home, FIRST).since, new Date(FIRST).toISOString());
  }
  fs.rmSync(path.dirname(f.file), { recursive: true });
  fs.writeFileSync(path.dirname(f.file), 'a file where the folder belongs');
  assert.deepEqual(runningVersion(f.root, f.home, FIRST), { ...version('a'), since: null });
});
