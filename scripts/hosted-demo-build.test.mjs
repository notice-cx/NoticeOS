import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { keepFile } from './hosted-demo-build.mjs';

const script = path.join(import.meta.dirname, 'hosted-demo-build.mjs');
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });

test('a refused demo build says why, so a failed image build names its cause', () => {
  const usage = run();
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, /^Demo artifact build refused: usage: --out <new folder>/mu);
  const relative = run('--out', 'relative');
  assert.equal(relative.status, 1);
  assert.match(relative.stderr, /^Demo artifact build refused: the output must be a new absolute folder/mu);
});

test('the file that names the build to preview is left as it was, or absent', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'noticeos-preview-build-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'deploy/config.json');
  mkdirSync(path.dirname(file));
  const putBackAbsent = keepFile(file);
  writeFileSync(file, 'the demo');
  putBackAbsent();
  assert.equal(existsSync(file), false);
  writeFileSync(file, 'the Tower');
  const putBack = keepFile(file);
  writeFileSync(file, 'the demo');
  putBack();
  assert.equal(readFileSync(file, 'utf8'), 'the Tower');
});
