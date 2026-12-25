import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { keepPreviewBuild } from './hosted-demo-build.mjs';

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

test('a demo build leaves the name of the build to preview as another build wrote it', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'noticeos-preview-build-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'apps/tower'), file = path.join(project, '.wrangler/deploy/config.json');
  mkdirSync(path.dirname(file), { recursive: true });
  const name = folder => JSON.stringify({ configPath: path.relative(path.dirname(file), path.join(folder, 'noticeos_tower/wrangler.json')) });
  const [first, second] = ['first', 'second'].map(folder => path.join(root, folder));
  const tower = name(path.join(project, 'dist'));
  const begin = out => { const putBack = keepPreviewBuild(file, { project, out }); return { write: () => writeFileSync(file, name(out)), putBack }; };
  const now = () => existsSync(file) ? readFileSync(file, 'utf8') : null;

  await t.test('no build before it', () => {
    const demo = begin(first); demo.write(); demo.putBack();
    assert.equal(now(), null);
  });
  await t.test('its folder was given with a slash at the end', () => {
    const demo = begin(first + path.sep); demo.write(); demo.putBack();
    assert.equal(now(), null);
  });
  await t.test('the Tower was built before it', () => {
    writeFileSync(file, tower);
    const demo = begin(first); demo.write(); demo.putBack();
    assert.equal(now(), tower);
  });
  await t.test('it failed before it wrote a name', () => {
    begin(first).putBack();
    assert.equal(now(), tower);
  });
  await t.test('the Tower was built while it ran', () => {
    rmSync(file);
    const demo = begin(first); demo.write(); writeFileSync(file, tower); demo.putBack();
    assert.equal(now(), tower);
  });
  for (const order of ['first', 'second']) await t.test(`two demo builds overlap and the ${order} ends first`, () => {
    writeFileSync(file, tower);
    const a = begin(first); a.write();
    const b = begin(second); b.write();
    for (const build of order === 'first' ? [a, b] : [b, a]) build.putBack();
    // Never the folder of either; the next Tower build writes its name again.
    assert.ok([null, tower].includes(now()), now());
  });
});
