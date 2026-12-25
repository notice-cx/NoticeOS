import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { deleteAssetFolders } from './asset-folders.mjs';
import { holdLock } from './history-files.mjs';
import { localCustomerReports } from './local-customer-reports.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';

// The data panel folders of an erased product, on a throwaway folder laid out
// as a panel refresh leaves it.

function write(file, text = 'x') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function panels(root, asset, plain = ['downloads']) {
  write(path.join(root, 'reports', `${asset}.reports`, 'v1', 'report.json'), asset);
  write(path.join(root, 'reports', `${asset}.reports`, 'v2', 'report.json'), asset);
  fs.symlinkSync(path.join(`${asset}.reports`, 'v2'), path.join(root, 'reports', asset));
  write(path.join(root, 'history', asset, 'generations', '00000001.json'), asset);
  for (const name of plain) write(path.join(root, name, asset, 'gsc', 'query', '2026-08-01.json'), asset);
}

const tree = root => fs.readdirSync(root, { recursive: true, withFileTypes: true })
  .filter(entry => !entry.isDirectory()).map(entry => path.relative(root, path.join(entry.parentPath, entry.name))).sort();
const roots = root => ({ reports: path.join(root, 'reports'), history: path.join(root, 'history'), others: [path.join(root, 'downloads')] });

test('deletes every folder of the product and no other file', async () => {
  const root = testFixtureRoot('n-asset-folders-');
  try {
    // Neighbours whose names begin or end with the erased product's.
    const others = ['northwind.example', 'meadow.example.org', 'shop.meadow.example', 'meadow.exampl'];
    for (const asset of others) panels(root, asset);
    const kept = tree(root);
    panels(root, 'meadow.example');
    // A link out of the folder is deleted. What it points at is not.
    const outside = path.join(root, 'outside');
    write(path.join(outside, 'keep.txt'));
    fs.symlinkSync(outside, path.join(root, 'downloads', 'meadow.example', 'linked'));
    // What a refresh that was killed left behind.
    write(path.join(root, 'history', 'meadow.example.refresh.lock'), '{"pid":99999999}');
    write(path.join(root, 'history', 'meadow.example.refresh.lock.99999999.0a0a0a0a.tmp'), '{}');

    await deleteAssetFolders('meadow.example', roots(root));
    assert.deepEqual(tree(root), [...kept, path.join('outside', 'keep.txt')].sort());
    assert.deepEqual(fs.readdirSync(path.join(root, 'history')).sort(), [...others].sort());
    // Nothing left to delete is not a failure.
    await deleteAssetFolders('meadow.example', roots(root));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('an id that is not a folder name deletes nothing', async () => {
  const root = testFixtureRoot('n-asset-folders-');
  try {
    panels(root, 'northwind.example');
    const before = tree(root);
    for (const asset of ['', '.', '..', '../northwind.example', 'a/../northwind.example', 'Northwind.example', null, undefined]) {
      await deleteAssetFolders(asset, roots(root));
    }
    assert.deepEqual(tree(root), before);
    // A server that never built a panel has no folders at all.
    await deleteAssetFolders('meadow.example', roots(path.join(root, 'absent')));
    assert.equal(fs.existsSync(path.join(root, 'absent')), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a product whose id ends in .reports is told apart from another one\'s folder of versions', async () => {
  const root = testFixtureRoot('n-asset-folders-');
  try {
    panels(root, 'meadow');
    const before = tree(root);
    await deleteAssetFolders('meadow.reports', roots(root));
    assert.deepEqual(tree(root), before);
    fs.rmSync(path.join(root, 'reports'), { recursive: true });
    panels(root, 'meadow.reports');
    const other = tree(root).filter(file => file.includes('meadow.reports'));
    await deleteAssetFolders('meadow', roots(root));
    assert.deepEqual(tree(root), other);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('waits for a running panel refresh, and a run stopped half way is completed by the next', async () => {
  const root = testFixtureRoot('n-asset-folders-');
  let child;
  try {
    panels(root, 'meadow.example');
    const all = tree(root);
    const release = await holdLock(path.join(root, 'history', 'meadow.example.refresh.lock'), () => new Error('busy'));
    await assert.rejects(deleteAssetFolders('meadow.example', roots(root)), /A panel refresh holds this folder/u);
    await release();
    assert.deepEqual(tree(root), all);

    // Another process deletes the reports, then is killed while it holds the lock.
    child = spawn(process.execPath, ['--input-type=module', '-e', `
      import fs from 'node:fs/promises';
      const remove = fs.rm;
      fs.rm = async (file, options) => {
        if (file.endsWith('history/meadow.example')) { process.stdout.write('half'); await new Promise(resolve => setTimeout(resolve, 60_000)); }
        return remove(file, options);
      };
      const { deleteAssetFolders } = await import(${JSON.stringify(new URL('./asset-folders.mjs', import.meta.url).href)});
      await deleteAssetFolders('meadow.example', ${JSON.stringify(roots(root))});
    `], { stdio: ['ignore', 'pipe', 'inherit'] });
    await once(child.stdout, 'data');
    child.kill('SIGKILL');
    await once(child, 'exit');
    const half = tree(root);
    assert.ok(half.length < all.length && half.some(file => file.includes('meadow.example')));
    await deleteAssetFolders('meadow.example', roots(root));
    assert.deepEqual(tree(root), []);
  } finally { child?.kill('SIGKILL'); fs.rmSync(root, { recursive: true, force: true }); }
});

test('a customer server deletes one workspace\'s folders only', async () => {
  const root = testFixtureRoot('n-asset-folders-');
  try {
    const [east, west] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
    for (const workspace of [east, west]) panels(path.join(root, workspace), 'meadow.example', ['downloads', 'archive-cache']);
    const kept = tree(path.join(root, west));
    const reports = localCustomerReports({ sourceRoot: root, root, bucket: null });
    await reports.deleteFolders(east, 'meadow.example');
    assert.deepEqual(tree(path.join(root, east)), []);
    assert.deepEqual(tree(path.join(root, west)), kept);
    await assert.rejects(reports.deleteFolders('..', 'meadow.example'), /workspace unavailable/u);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
