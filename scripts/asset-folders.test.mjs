import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { deleteAssetFolders } from './asset-folders.mjs';
import { HISTORY_FORMAT, holdLock, publishManifest, readCurrentGeneration } from './history-files.mjs';
import { localCustomerReports } from './local-customer-reports.mjs';
import { verifyAnalyticalHistoryBackup, backupAnalyticalHistory } from './analytical-history-backup.mjs';
import { heldHistory, heldRows } from './test-fixtures/analytical-history.mjs';
import { FIXTURE_ASSET, writeArchiveFixture } from './signal-archive-fixture.mjs';
import { publishSignalHistory } from './signal-history.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';

// The data panel folders of an erased product, on a throwaway folder laid out
// as a panel refresh leaves it.

function write(file, text = 'x') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const OWN_FILE = `data/gsc-query/2026-08/${'a'.repeat(32)}.parquet`;
const manifest = (asset, more = {}) => JSON.stringify({ format: HISTORY_FORMAT, asset, generation: 1, publishedAt: '2026-08-01T00:00:00.000Z',
  derivation: { id: 'fixture' }, sources: null, datasets: [{ name: 'gsc-query', schema: { id: 'fixture' }, files: [{ path: OWN_FILE }] }], ...more });

function panels(root, asset, plain = ['downloads']) {
  write(path.join(root, 'reports', `${asset}.reports`, 'v1', 'report.json'), asset);
  write(path.join(root, 'reports', `${asset}.reports`, 'v2', 'report.json'), asset);
  fs.symlinkSync(path.join(`${asset}.reports`, 'v2'), path.join(root, 'reports', asset));
  write(path.join(root, 'history', asset, 'generations', '00000001.json'), manifest(asset));
  write(path.join(root, 'history', asset, OWN_FILE), asset);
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

// Rows older than the database keeps were archived once as tables: the whole
// workspace's, in one history folder, with no other copy.
async function withArchivedTables(root, asset) {
  const made = await heldHistory(root);
  const folder = path.join(root, 'history', asset), before = made.manifests.at(-1);
  fs.mkdirSync(path.dirname(folder), { recursive: true });
  fs.renameSync(made.output, folder);
  // A panel refresh published this product's own reports into the same folder.
  write(path.join(folder, OWN_FILE), asset);
  await publishManifest(folder, { ...JSON.parse(manifest(asset)), generation: 3, previous: 2, publishedAt: new Date().toISOString(),
    downloadsFolder: `downloads/${asset}`, downloadsManifest: 'fixture', content: 'fixture', tables: before.tables });
  write(path.join(folder, '.spill-99999999', 'rows.tmp'), asset);
  const rows = async () => {
    const current = await readCurrentGeneration(folder);
    return [await heldRows(folder, current), await heldRows(folder, current, 'insight_snapshots')];
  };
  return { folder, rows };
}

test('the archived tables of the whole workspace stay when they lie in the erased product\'s folder', async () => {
  const root = testFixtureRoot('n-asset-folders-');
  try {
    panels(root, 'northwind.example');
    const neighbour = tree(root);
    const { folder, rows } = await withArchivedTables(root, 'meadow.example');
    const before = await rows();
    assert.deepEqual(before.map(table => table.map(row => row.asset)), [['meadow.example', 'northwind.example'], ['northwind.example']]);

    assert.equal(await deleteAssetFolders('meadow.example', roots(root)), true);
    assert.deepEqual(await rows(), before);
    const current = await readCurrentGeneration(folder);
    assert.deepEqual([current.asset, current.sources, current.datasets], [null, null, []]);
    assert.equal(JSON.stringify(current).includes('meadow.example'), false);
    const left = tree(folder);
    assert.deepEqual(left.filter(file => !file.startsWith('data/table-')), ['generations/00000004.json']);
    assert.deepEqual(tree(root).filter(file => !file.startsWith('history/meadow.example/')), neighbour);

    // A later pass changes nothing, and the folder is still a complete history to back up.
    assert.equal(await deleteAssetFolders('meadow.example', roots(root)), true);
    assert.deepEqual(tree(folder), left);
    await backupAnalyticalHistory({ installation: root, relative: 'history/meadow.example', output: path.join(root, 'copy') });
    await verifyAnalyticalHistoryBackup(path.join(root, 'copy'));

    // Another product's folder goes, and its own archived rows are still there to tell of.
    assert.equal(await deleteAssetFolders('northwind.example', roots(root)), true);
    assert.equal(fs.existsSync(path.join(root, 'history', 'northwind.example')), false);
    assert.deepEqual(await rows(), before);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a product that comes back gets its data panel again beside the archived tables', async () => {
  const root = testFixtureRoot('n-asset-folders-');
  try {
    const input = path.join(root, 'in'), { folder, rows } = await withArchivedTables(root, FIXTURE_ASSET);
    await writeArchiveFixture(input);
    const refresh = () => publishSignalHistory({ asset: FIXTURE_ASSET, input, output: folder });
    // The generation the erase finds comes from the derivation the next refresh uses.
    await refresh();
    const before = await rows(), panel = (await readCurrentGeneration(folder)).datasets;
    assert.equal(await deleteAssetFolders(FIXTURE_ASSET, roots(root)), true);
    assert.deepEqual((await readCurrentGeneration(folder)).datasets, []);

    await refresh();
    const current = await readCurrentGeneration(folder);
    assert.equal(current.asset, FIXTURE_ASSET);
    assert.deepEqual(current.datasets, panel);
    assert.deepEqual(await rows(), before);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('tells of archived tables outside the panel folders, and of a folder that may hold some', async () => {
  const root = testFixtureRoot('n-asset-folders-');
  try {
    const installation = path.join(root, 'installation'), archive = path.join(installation, 'archive', '2026');
    const erase = (own = installation) => { panels(root, 'meadow.example'); return deleteAssetFolders('meadow.example', { ...roots(root), installation: own }); };
    assert.equal(await erase(), false);
    // The installation's documents and a history folder with no archived tables hold none.
    write(path.join(installation, 'changesets', '0001.json'), '{}');
    panels(installation, 'northwind.example');
    assert.equal(await erase(), false);
    // The archive is found without the backup's settings, which name its folder.
    fs.mkdirSync(path.dirname(archive), { recursive: true });
    fs.renameSync((await heldHistory(root)).output, archive);
    const before = tree(installation);
    assert.equal(await erase(), true);
    assert.deepEqual(tree(installation), before);
    assert.equal(await erase(null), false);
    fs.rmSync(archive, { recursive: true });
    assert.equal(await erase(), false);
    write(path.join(installation, 'archive', 'generations', '00000001.json'), '{');
    assert.equal(await erase(), true);
    write(path.join(root, 'history', 'northwind.example', 'generations', '00000001.json'), '{');
    assert.equal(await erase(null), true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a pass that stops while it keeps archived tables is completed by the next', async () => {
  // Where it stops: before the tables have a generation of their own, before
  // an older one goes, and before the product's file goes.
  for (const stop of ['link:00000004.json', 'rm:00000003.json', `unlink:${path.basename(OWN_FILE)}`]) {
    const root = testFixtureRoot('n-asset-folders-');
    try {
      const { folder, rows } = await withArchivedTables(root, 'meadow.example');
      const before = await rows();
      const child = spawn(process.execPath, ['--input-type=module', '-e', `
        import fs from 'node:fs/promises';
        const [name, file] = ${JSON.stringify(stop)}.split(':'), real = fs[name];
        fs[name] = async (...args) => {
          if (args.some(arg => typeof arg === 'string' && arg.endsWith('/' + file))) { process.stdout.write('half'); await new Promise(resolve => setTimeout(resolve, 60_000)); }
          return real(...args);
        };
        const { deleteAssetFolders } = await import(${JSON.stringify(new URL('./asset-folders.mjs', import.meta.url).href)});
        await deleteAssetFolders('meadow.example', ${JSON.stringify(roots(root))});
      `], { stdio: ['ignore', 'pipe', 'inherit'] });
      try {
        assert.equal(String((await Promise.race([once(child.stdout, 'data'), once(child, 'exit')]))[0]), 'half', stop);
      } finally { child.kill('SIGKILL'); }
      if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
      assert.deepEqual(await rows(), before, stop);
      assert.equal(await deleteAssetFolders('meadow.example', roots(root)), true);
      assert.deepEqual(await rows(), before, stop);
      assert.deepEqual(tree(folder).filter(file => !file.startsWith('data/table-')), ['generations/00000004.json'], stop);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
});

test('a history that cannot be read, or that names another product, stays whole', async () => {
  const root = testFixtureRoot('n-asset-folders-');
  try {
    for (const [asset, body, reason] of [['damaged.example', '{', /JSON/u], ['mixed.example', manifest('northwind.example'), /another product/u]]) {
      panels(root, asset);
      write(path.join(root, 'history', asset, 'generations', '00000001.json'), body);
      const before = tree(path.join(root, 'history', asset));
      await assert.rejects(deleteAssetFolders(asset, roots(root)), reason);
      assert.deepEqual(tree(path.join(root, 'history', asset)), before);
    }
    // Archived tables whose generations are lost.
    const { folder } = await withArchivedTables(root, 'meadow.example');
    fs.rmSync(path.join(folder, 'generations'), { recursive: true });
    const before = tree(folder);
    await assert.rejects(deleteAssetFolders('meadow.example', roots(root)), /no generation names/u);
    assert.deepEqual(tree(folder), before);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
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
