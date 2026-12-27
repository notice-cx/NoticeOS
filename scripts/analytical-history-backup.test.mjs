import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analyticalHistoryDirectory, backupAnalyticalHistory, verifyAnalyticalHistoryBackup,
  DamagedSetError, heldCoverage, coversAnalyticalHistory, retainedAnalyticalHistoryDates } from './analytical-history-backup.mjs';
import { contentOf, publishManifest, readCurrentGeneration, sha256 } from './history-files.mjs';
import { heldHistory, heldRows } from './test-fixtures/analytical-history.mjs';

async function fixture(t) {
  const installation = await fs.mkdtemp(path.join(os.tmpdir(), 'noticeos-history-custody-'));
  t.after(() => fs.rm(installation, { recursive: true, force: true }));
  const history = await heldHistory(installation);
  const output = path.join(installation, 'backup');
  return { installation, history, output,
    capture: (io = fs) => backupAnalyticalHistory({ installation, relative: history.relative, output, io }) };
}

/** The sets that stay beside the `retained` ones, as the backup asks for it. */
async function keptSets(base, names, retained, options) {
  const coverage = new Map();
  for (const name of names) coverage.set(name, await heldCoverage(path.join(base, name), options));
  return [...retainedAnalyticalHistoryDates(coverage, retained)].sort();
}

test('all published generations and held rows restore without the original directory', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.history.output, 'unpublished.tmp'), 'not a published dataset');
  const receipt = await f.capture();
  assert.equal(receipt.generations.length, 2);
  assert.equal(receipt.files.length, 3, 'shared references copy once');
  assert.deepEqual([...new Set(receipt.heldFiles.map(file => file.table))].sort(), ['insight_snapshots', 'signal_runs']);
  await assert.rejects(fs.stat(path.join(f.output, 'unpublished.tmp')), { code: 'ENOENT' });
  await fs.rm(f.history.output, { recursive: true });
  assert.deepEqual(await verifyAnalyticalHistoryBackup(f.output), receipt);
  const manifest = await readCurrentGeneration(f.output);
  const rows = await heldRows(f.output, manifest);
  assert.deepEqual(rows, f.history.rows);
  assert.deepEqual(await heldRows(f.output, manifest, 'insight_snapshots'), f.history.insightRows);
  for (const row of rows) assert.equal(row.fingerprint, sha256(JSON.stringify([row.id, row.report_date, row.value])));
  assert.equal(sha256(rows.map(row => row.fingerprint).sort().join('\n')), manifest.tables.datasets[0].digest);
});

test('new immutable publication does not invalidate the pinned generation closure', async t => {
  const f = await fixture(t);
  let published = false;
  const io = { ...fs, mkdir: async (...args) => {
    if (args[0] === f.output && !published) {
      published = true;
      const next = structuredClone(f.history.manifests[1]);
      next.generation = 3;
      await publishManifest(f.history.output, next);
    }
    return fs.mkdir(...args);
  } };
  assert.deepEqual((await f.capture(io)).generations.map(row => row.generation), [1, 2]);
  assert.equal((await readCurrentGeneration(f.history.output)).generation, 3);
});

for (const issue of ['missing-file', 'damaged-file', 'incomplete-generation', 'changed-generation', 'removed-generation', 'conflicting-shared-file', 'symlink-file', 'symlink-directory']) {
  test(`${issue} cannot establish completed history custody`, async t => {
    const f = await fixture(t);
    const first = path.join(f.history.output, f.history.files[0].path);
    let io = fs;
    if (issue === 'missing-file') await fs.unlink(first);
    if (issue === 'damaged-file') await fs.writeFile(first, 'corrupt');
    if (issue === 'incomplete-generation') {
      const manifest = structuredClone(f.history.manifests[1]);
      delete manifest.tables.datasets[0].files[0].sha256;
      await fs.writeFile(path.join(f.history.output, 'generations/00000002.json'), JSON.stringify(manifest));
    }
    if (issue === 'conflicting-shared-file') {
      const manifest = structuredClone(f.history.manifests[1]);
      manifest.tables.datasets[0].files[0].sha256 = 'b'.repeat(64);
      await fs.writeFile(path.join(f.history.output, 'generations/00000002.json'), JSON.stringify(manifest));
    }
    if (issue === 'symlink-file') { await fs.rename(first, first + '.original'); await fs.symlink(first + '.original', first); }
    if (issue === 'symlink-directory') {
      const dir = path.dirname(first);
      await fs.rename(dir, dir + '-original');
      await fs.symlink(dir + '-original', dir);
    }
    if (['changed-generation', 'removed-generation'].includes(issue)) io = { ...fs, mkdir: async (...args) => {
      if (args[0] === f.output) {
        const file = path.join(f.history.output, 'generations/00000001.json');
        if (issue === 'removed-generation') await fs.unlink(file);
        else {
          const manifest = structuredClone(f.history.manifests[0]);
          manifest.tables.asOf = '2026-09-30T00:00:00.000Z';
          manifest.content = contentOf(manifest);
          await fs.writeFile(file, JSON.stringify(manifest));
        }
      }
      return fs.mkdir(...args);
    } };
    await assert.rejects(f.capture(io));
    await assert.rejects(verifyAnalyticalHistoryBackup(f.output));
  });
}

test('undeclared, missing and unsafe source paths refuse before copying', async t => {
  const f = await fixture(t);
  for (const value of ['', '../outside', '/absolute', 'a/../b', 'a//b', 'a\\b', 'a\0b', '.', 42]) {
    assert.throws(() => analyticalHistoryDirectory({ analyticalHistoryDirectory: value }), /inside the installation/u);
  }
  assert.equal(analyticalHistoryDirectory({}), null);
  assert.equal(analyticalHistoryDirectory({ analyticalHistoryDirectory: null }), null);
  await assert.rejects(backupAnalyticalHistory({ installation: f.installation, relative: 'missing', output: f.output }), { code: 'ENOENT' });
  await assert.rejects(backupAnalyticalHistory({ installation: f.installation, relative: '../outside', output: f.output }), /inside the installation/u);
  await fs.mkdir(path.join(f.installation, 'empty/generations'), { recursive: true });
  await assert.rejects(backupAnalyticalHistory({ installation: f.installation, relative: 'empty', output: f.output }), /no published generation/u);
  await assert.rejects(backupAnalyticalHistory({ installation: f.installation, relative: f.history.relative, output: path.join(f.history.output, 'backup') }), /separate folders/u);
});

test('restored byte damage or a missing retained generation fails custody verification', async t => {
  const f = await fixture(t);
  await f.capture();
  const file = path.join(f.output, f.history.files[0].path);
  const original = await fs.readFile(file);
  await fs.writeFile(file, 'damaged handoff');
  await assert.rejects(verifyAnalyticalHistoryBackup(f.output), /Parquet bytes/u);
  await fs.writeFile(file, original);
  await fs.unlink(path.join(f.output, 'generations/00000001.json'));
  await assert.rejects(verifyAnalyticalHistoryBackup(f.output), /generation closure/u);
});

test('rotation keeps the newest verified coverage for held table files after disabling or reducing history', async t => {
  const f = await fixture(t);
  const receipt = await f.capture();
  const base = path.join(f.installation, 'dated');
  const writeSet = async (day, source = f.output, custody = receipt) => {
    const folder = path.join(base, day);
    await fs.mkdir(folder, { recursive: true });
    if (custody) await fs.cp(source, path.join(folder, 'history'), { recursive: true });
    await fs.writeFile(path.join(folder, 'backup.json'), JSON.stringify({ format: 'noticeos-backup-v1', complete: true,
      ...(custody ? { analyticalHistory: custody } : {}) }));
  };
  await writeSet('2026-08-01');
  await writeSet('2026-09-01', null, null);
  assert.deepEqual(await keptSets(base, ['2026-08-01', '2026-09-01'], ['2026-09-01']), ['2026-08-01', '2026-09-01']);
  await fs.unlink(path.join(f.history.output, 'generations/00000002.json'));
  const smaller = path.join(f.installation, 'smaller');
  const smallerCustody = await backupAnalyticalHistory({ installation: f.installation, relative: f.history.relative, output: smaller });
  await writeSet('2026-09-02', smaller, smallerCustody);
  assert.deepEqual(await keptSets(base, ['2026-08-01', '2026-09-01', '2026-09-02'], ['2026-09-02']), ['2026-08-01', '2026-09-02']);
  assert.equal(await coversAnalyticalHistory(path.join(base, '2026-08-01'), path.join(base, '2026-09-02')), false);
  await writeSet('2026-09-03');
  assert.deepEqual(await keptSets(base, ['2026-08-01', '2026-09-02', '2026-09-03'], ['2026-09-03']), ['2026-09-03']);
});

test('coverage is derived once per candidate and a same-day replacement needs the entire held closure', async t => {
  const f = await fixture(t);
  const custody = await f.capture();
  const base = path.join(f.installation, 'dated');
  for (const date of ['2026-08-01', '2026-09-01']) {
    await fs.mkdir(path.join(base, date), { recursive: true });
    await fs.cp(f.output, path.join(base, date, 'history'), { recursive: true });
    await fs.writeFile(path.join(base, date, 'backup.json'), JSON.stringify({ format: 'noticeos-backup-v1', complete: true, analyticalHistory: custody }));
  }
  const opened = [];
  const io = { ...fs, open: async (...args) => { opened.push(args[0]); return fs.open(...args); } };
  assert.deepEqual(await keptSets(base, ['2026-08-01', '2026-09-01'], ['2026-09-01'], { io }), ['2026-09-01']);
  for (const date of ['2026-08-01', '2026-09-01']) for (const file of custody.files) {
    assert.equal(opened.filter(name => name === path.join(base, date, 'history', file.path)).length, 1);
  }
  assert.equal(await coversAnalyticalHistory(path.join(base, '2026-08-01'), path.join(base, '2026-09-01')), true);
});

const cutInHalf = async file => { const bytes = await fs.readFile(file); await fs.writeFile(file, bytes.subarray(0, bytes.length >> 1)); };
const record = change => async set => {
  const file = path.join(set, 'backup.json');
  await fs.writeFile(file, JSON.stringify({ ...JSON.parse(await fs.readFile(file, 'utf8')), ...change }));
};
for (const [damage, apply, message] of [
  ['a cut-off custody record', set => cutInHalf(path.join(set, 'history/custody.json')), /archived history of the set 2026-08-01 can't be checked \(/u],
  ['a missing custody record', set => fs.rm(path.join(set, 'history/custody.json')), /can't be checked \(history\/custody\.json is missing\)/u],
  ['a custody record that holds null', set => fs.writeFile(path.join(set, 'history/custody.json'), 'null'), /can't be checked/u],
  ['a cut-off generation', set => cutInHalf(path.join(set, 'history/generations/00000001.json')), /can't be checked/u],
  ['a changed table file', (set, f) => fs.writeFile(path.join(set, 'history', f.history.files[0].path), 'changed'), /Parquet bytes do not match their generation manifest\)/u],
  ['a missing table file', (set, f) => fs.rm(path.join(set, 'history', f.history.files[0].path)), /\.parquet is missing\)/u],
  ['no history folder', set => fs.rm(path.join(set, 'history'), { recursive: true }), /\(history\/?.* is missing\)/u],
  ['a cut-off backup.json', set => cutInHalf(path.join(set, 'backup.json')), /^The backup\.json of the set 2026-08-01 is damaged\.$/u],
  ['no backup.json', set => fs.rm(path.join(set, 'backup.json')), /\(backup\.json is missing\)/u],
  ['a backup.json of an unknown format', record({ format: 'other' }), /its backup\.json does not describe it/u],
  ['a backup.json that does not name the history', record({ analyticalHistory: undefined }), /its backup\.json does not describe it/u],
  ['a backup.json that calls the set incomplete without a reason', record({ complete: false }), /its backup\.json calls it incomplete/u],
]) {
  test(`a set with ${damage} is damaged, and neither gives way nor replaces another`, async t => {
    const f = await fixture(t);
    const custody = await f.capture();
    const sets = ['2026-08-01', '2026-09-01'].map(date => path.join(f.installation, 'dated', date));
    for (const set of sets) {
      await fs.cp(f.output, path.join(set, 'history'), { recursive: true });
      await fs.writeFile(path.join(set, 'backup.json'), JSON.stringify({ format: 'noticeos-backup-v1', complete: true, analyticalHistory: custody }));
    }
    await apply(sets[0], f);
    const damaged = error => error instanceof DamagedSetError && error.directory === sets[0] && message.test(error.message);
    await assert.rejects(heldCoverage(sets[0]), damaged);
    await assert.rejects(coversAnalyticalHistory(sets[0], sets[1]), damaged);
    await assert.rejects(coversAnalyticalHistory(sets[1], sets[0]), damaged);
  });
}

test('only a set that never had a backup.json holds no table files without one', async t => {
  const set = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'noticeos-history-custody-')), '2026-08-01');
  t.after(() => fs.rm(path.dirname(set), { recursive: true, force: true }));
  const damaged = message => error => error instanceof DamagedSetError && error.directory === set && error.message === message;
  await assert.rejects(heldCoverage(set), damaged("The archived history of the set 2026-08-01 can't be checked (its folder is missing)."));
  await fs.mkdir(set);
  assert.deepEqual(await heldCoverage(set), []);
  await fs.writeFile(path.join(set, 'RESTORE.md'), '# NoticeOS backup — 2026-08-01\n');
  assert.deepEqual(await heldCoverage(set), []);
  await assert.rejects(heldCoverage(set, { recorded: new Set([set]) }), damaged('The backup.json of the set 2026-08-01 is missing.'));
  await fs.appendFile(path.join(set, 'RESTORE.md'), '- `backup.json`: copy completeness\n');
  await assert.rejects(heldCoverage(set), damaged('The backup.json of the set 2026-08-01 is missing.'));
});

test('a set whose folder is listed as empty still holds the table files its record names', async t => {
  const f = await fixture(t);
  const set = path.join(f.installation, '2026-08-01');
  const custody = await f.capture();
  await fs.cp(f.output, path.join(set, 'history'), { recursive: true });
  await fs.writeFile(path.join(set, 'backup.json'), JSON.stringify({ format: 'noticeos-backup-v1', complete: true, analyticalHistory: custody }));
  const io = { ...fs, readdir: (file, ...rest) => file === set ? Promise.resolve([]) : fs.readdir(file, ...rest) };
  const held = await heldCoverage(set);
  assert.ok(held.length > 0);
  assert.deepEqual(await heldCoverage(set, { io }), held);
});

for (const code of ['EIO', 'EACCES']) for (const call of ['open', 'lstat']) {
  test(`${code} on ${call} of a history file is no damage`, async t => {
    const f = await fixture(t);
    const set = path.join(f.installation, '2026-08-01');
    const custody = await f.capture();
    await fs.cp(f.output, path.join(set, 'history'), { recursive: true });
    await fs.writeFile(path.join(set, 'backup.json'), JSON.stringify({ format: 'noticeos-backup-v1', complete: true, analyticalHistory: custody }));
    const io = { ...fs, [call]: (file, ...rest) => file.endsWith('custody.json')
      ? Promise.reject(Object.assign(new Error('Synthetic disk failure'), { code })) : fs[call](file, ...rest) };
    await assert.rejects(heldCoverage(set, { io }), error => !(error instanceof DamagedSetError) && error.code === code
      && error.directory === set && error.message === '2026-08-01: Synthetic disk failure');
  });
}
