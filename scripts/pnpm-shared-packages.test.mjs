import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { afterInstall } from './after-install.mjs';
import { findBrokenSharedPackages, repairSharedPackages, sharedFolderOf } from './pnpm-shared-packages.mjs';

const HOUR = 60 * 60 * 1000;

/** A shared folder for `name` under `links`, with `manifest` and links to the named `deps` folders. */
function sharedFolder(links, name, manifest, deps = {}) {
  const [scope, bare] = name.startsWith('@') ? name.split('/') : ['@', name];
  const folder = path.join(links, scope, bare, '1.0.0', `hash-${bare}`);
  const pkg = path.join(folder, 'node_modules', name);
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...manifest }));
  for (const [dep, target] of Object.entries(deps)) {
    const link = path.join(folder, 'node_modules', dep);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(path.relative(path.dirname(link), path.join(target, 'node_modules', dep)), link);
  }
  return folder;
}

function linkInto(project, name, folder) {
  const link = path.join(project, 'node_modules', name);
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(path.relative(path.dirname(link), path.join(folder, 'node_modules', name)), link);
}

/** A checkout with one workspace project, linking into a store that holds broken and whole folders. */
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-packages-'));
  const links = path.join(dir, 'store', 'v11', 'links');
  const root = path.join(dir, 'checkout');
  fs.mkdirSync(path.join(root, 'apps', 'web'), { recursive: true });
  fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "apps/*"\nvirtualStoreType: global\n');
  const leaf = sharedFolder(links, 'leaf', {});
  const folders = {
    leaf,
    whole: sharedFolder(links, 'whole', { dependencies: { leaf: '1' } }, { leaf }),
    broken: sharedFolder(links, 'broken', { dependencies: { leaf: '1', other: '1' } }),
    scopedBroken: sharedFolder(links, '@scope/inner', { dependencies: { leaf: '1' } }),
    optional: sharedFolder(links, 'optional', { dependencies: { native: '1' }, optionalDependencies: { native: '1' } }),
    fresh: sharedFolder(links, 'fresh', { dependencies: { leaf: '1' } }),
    unlinked: sharedFolder(links, 'unlinked', { dependencies: { leaf: '1' } }),
  };
  // The scoped broken folder is reached only through another shared folder.
  const parent = sharedFolder(links, 'parent', { dependencies: { '@scope/inner': '1' } }, { '@scope/inner': folders.scopedBroken });
  linkInto(root, 'whole', folders.whole);
  linkInto(root, 'broken', folders.broken);
  linkInto(root, 'optional', folders.optional);
  linkInto(root, 'fresh', folders.fresh);
  linkInto(path.join(root, 'apps', 'web'), 'parent', parent);
  const now = Date.now();
  for (const folder of [...Object.values(folders), parent]) {
    const time = new Date(now - (folder === folders.fresh ? 60_000 : 2 * HOUR));
    fs.utimesSync(path.join(folder, 'node_modules'), time, time);
  }
  return { dir, root, folders, now };
}

test('a shared folder is found from the store path a link resolves to', () => {
  assert.deepEqual(sharedFolderOf('/s/v11/links/@/parse5/8.1.1/abc/node_modules/parse5'), { links: '/s/v11/links', slot: '@/parse5/8.1.1/abc' });
  assert.deepEqual(sharedFolderOf('/s/v11/links/@types/node/26.1.0/abc/node_modules/@types/node'), { links: '/s/v11/links', slot: '@types/node/26.1.0/abc' });
  assert.equal(sharedFolderOf('/repo/node_modules/.pnpm/parse5@8.1.1/node_modules/parse5'), null);
});

test('only reached folders with none of their required dependencies count as broken, and new ones wait', (t) => {
  const { dir, root, folders, now } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { broken, settling } = findBrokenSharedPackages({ root, now });
  assert.deepEqual(broken.map((entry) => entry.path).sort(), [folders.broken, folders.scopedBroken].sort());
  assert.deepEqual(broken.find((entry) => entry.path === folders.broken).missing, ['leaf', 'other']);
  assert.deepEqual(settling, [folders.fresh]);
});

test('the repair removes the broken folders it reaches and leaves every other folder in place', (t) => {
  const { dir, root, folders, now } = fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lines = [];
  const { removed } = repairSharedPackages({ root, now, log: (line) => lines.push(line) });
  assert.deepEqual(removed.sort(), [folders.broken, folders.scopedBroken].sort());
  for (const folder of [folders.broken, folders.scopedBroken]) assert.equal(fs.existsSync(folder), false);
  for (const folder of [folders.leaf, folders.whole, folders.optional, folders.fresh, folders.unlinked]) assert.equal(fs.existsSync(folder), true);
  assert.match(lines.join('\n'), /pnpm install --frozen-lockfile/u);
});

test('after an install, removed folders fail it once and the check never fails it on its own error', () => {
  const quiet = () => {};
  const hooks = () => ({ installed: true, reason: 'test' });
  assert.equal(afterInstall({ root: '/x', repair: () => ({ removed: ['/s'], settling: [] }), hooks, log: quiet }), 1);
  assert.equal(afterInstall({ root: '/x', repair: () => ({ removed: [], settling: [] }), hooks, log: quiet }), 0);
  const lines = [];
  assert.equal(afterInstall({ root: '/x', repair: () => { throw new Error('boom'); }, hooks, log: (line) => lines.push(line) }), 0);
  assert.match(lines.join('\n'), /not checked \(boom\)/u);
});
