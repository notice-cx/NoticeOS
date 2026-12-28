import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import { existsSync, rmSync, writeSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { runBackup, backupRunOutcome, hostBackupFile, readOffsiteBackupDir, assertOffsiteBackupDestination } from './host-backup.mjs';
import { isBackupRetry, retainedBackupDates } from './backup-retention.mjs';
import { createCloudflareD1BackupClient } from './cloudflare-d1-backup.mjs';
import { D1_PROVIDER_CODE_HEADER, D1_PROVIDER_STATUS_HEADER } from '../packages/contract/src/cloudflare-d1.mts';
import { jobRunPostBody } from './job-runs.mjs';
import { runJobLane } from './runner/job-record.mjs';
import { createWorkflowRecorder } from './workflow-trace.mts';
import { isWorkflowStepOutput } from './workflow-output.mts';
import { heldHistory, heldRows } from './test-fixtures/analytical-history.mjs';
import { verifyAnalyticalHistoryBackup } from './analytical-history-backup.mjs';
import { readCurrentGeneration } from './history-files.mjs';
import { runUntilKilled } from './test-fixtures/cut-off-process.mjs';

const NOW = Date.parse('2026-09-14T04:00:00Z');
const DAY = '2026-09-14';

async function fixture(t, prefix = 'host-backup-') {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(repoRoot, { recursive: true, force: true }));
  const postgres = path.join(repoRoot, 'postgres');
  const profileFile = path.join(postgres, 'profile.json');
  const r2 = path.join(repoRoot, '.wrangler/state/v3/r2');
  const backupRoot = path.join(repoRoot, '.local/backups');
  const destination = path.join(backupRoot, DAY);
  const syncParent = path.join(repoRoot, 'sync');
  const offsite = path.join(syncParent, 'backups');
  const write = async (file, contents = 'fixture') => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, contents);
  };
  const profile = { project: 'noticeos-test-backup', composeFile: path.join(postgres, 'compose.yaml'), secretsDir: path.join(postgres, 'secrets'), port: 5401 };
  await write(profileFile, JSON.stringify(profile));
  await write(profile.composeFile, 'synthetic compose');
  await fs.mkdir(profile.secretsDir);
  await write(path.join(r2, 'metadata.sqlite'), 'R2 metadata');
  await write(path.join(r2, 'metadata.sqlite-shm'), 'must not copy sidecars');
  await write(path.join(r2, 'blobs/archive'), 'raw archive');
  await fs.mkdir(syncParent);
  const calls = [];
  const control = { fail: () => false, spawnError: false, timeout: false };
  function fakeSpawn(binary, args, options) {
    const child = new EventEmitter();
    child.kill = () => { queueMicrotask(() => child.emit('close', null, 'SIGKILL')); return true; };
    let source, output;
    if (binary === 'docker') {
      if (args[0] === 'context') {
        child.stdout = new EventEmitter();
        queueMicrotask(() => { child.stdout.emit('data', control.context ?? 'unix:///synthetic/docker.sock'); child.emit('close', 0, null); });
        calls.push({ binary, args, options, context: true });
        return child;
      }
      assert.deepEqual(args.slice(0, 7), ['compose', '--env-file', '/dev/null', '-p', profile.project, '-f', profile.composeFile]);
      assert.ok(args.includes('--host=/var/run/postgresql'));
      assert.ok(args.includes('--no-password'));
      output = 'noticeos-database.dump';
    } else if (binary === 'sqlite3') {
      assert.equal(args[0], '-bail');
      assert.equal(new URL(args[1]).search, '?mode=rw');
      assert.deepEqual(args.slice(2, 4), ['.timeout 5000', '.filectrl persist_wal 0']);
      assert.equal(args.length, 5);
      source = fileURLToPath(args[1]);
      output = JSON.parse(args[4].slice('.backup '.length));
    } else assert.fail(`unexpected command ${binary}`);
    const call = { binary, args, source, output, options };
    calls.push(call);
    queueMicrotask(async () => {
      try {
        if (control.spawnError) { child.emit('error', new Error('Executable unavailable')); return; }
        if (control.timeout) return;
        if (control.omitOutput) { child.emit('close', 0, null); return; }
        if (binary === 'docker') writeSync(options.stdio[1], Buffer.from('PGDMP synthetic dump'));
        else await fs.copyFile(source, output);
        child.emit('close', control.fail(call) ? 1 : 0, null);
      } catch (error) { child.emit('error', error); }
    });
    return child;
  }
  const settings = { repoRoot, retentionDays: 30, offsiteBackupDir: offsite };
  const adapters = { cloudflareD1: { inventory: async () => null }, spawn: fakeSpawn, now: () => NOW, env: { PATH: '/controlled' }, claimNamespace: 'a'.repeat(64) };
  return {
    repoRoot, postgres, profileFile, profile, r2, backupRoot, destination, offsite, syncParent,
    write, calls, control, settings, adapters, fakeSpawn,
    run: (overrides = {}) => runBackup(settings, { ...adapters, ...overrides }),
  };
}

/** A run started at `time` UTC. */
const at = (time, day = DAY) => ({ now: () => Date.parse(`${day}T${time}Z`) });
const setRetention = (f, retention) => f.write(path.join(f.repoRoot, 'config/host-backup.json'), JSON.stringify({ retention }));

/** The manifest of a set that a complete one of the same day replaces. */
const INCOMPLETE = JSON.stringify({ format: 'noticeos-backup-v1', complete: false });

async function absent(file) {
  await assert.rejects(fs.lstat(file), { code: 'ENOENT' });
}

/** The report files a restore brings back from one set alone, by the steps in
 * its RESTORE.md: the offsite archive unpacked with the system `tar`, and every
 * file checked against the set's list. Throws when one is missing or changed. */
async function restoredFiles(t, set) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'host-backup-r2-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const copy = path.join(directory, 'set');
  await fs.cp(set, copy, { recursive: true });
  const { list } = JSON.parse(await fs.readFile(path.join(copy, 'backup.json'), 'utf8')).reportFiles;
  assert.equal(createHash('sha256').update(await fs.readFile(path.join(copy, list.file))).digest('hex'), list.sha256);
  if ((await fs.readdir(copy)).includes('report-files.tar.gz')) execFileSync('tar', ['-xzf', 'report-files.tar.gz'], { cwd: copy });
  const checked = spawnSync('shasum', ['-a', '256', '-c', list.file], { cwd: copy, encoding: 'utf8' });
  assert.equal(checked.status, 0, checked.stdout);
  return path.join(copy, 'report-files');
}

/** The records of a day's first set in both folders. The two differ in how they hold the report files. */
const dayRecords = f => Promise.all([f.backupRoot, f.offsite].map(base => fs.readFile(path.join(base, DAY, 'backup.json'), 'utf8')));
/** The size on disk of a folder, each hard-linked file counted once, in KB. */
const diskKB = folder => Number(execFileSync('du', ['-sk', folder], { encoding: 'utf8' }).split('\t')[0]);
/** Every file under `folder` with its bytes. */
async function contents(folder) {
  const files = (await fs.readdir(folder, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile())
    .map(entry => path.relative(folder, path.join(entry.parentPath, entry.name))).sort();
  return Object.fromEntries(await Promise.all(files.map(async name => [name, (await fs.readFile(path.join(folder, name))).toString('base64')])));
}

function nativeFixture(assets = ['first.example', 'second.example', 'third.example']) {
  const accountId = 'a'.repeat(32);
  const selection = { version: 1, accountId, targets: assets.map(asset => ({ asset, databaseId: randomUUID() })) };
  const sql = 'CREATE TABLE native_fixture(id INTEGER); INSERT INTO native_fixture VALUES(17);';
  const control = { failure: null, changed: false, inventoryCalls: 0, exports: [] };
  const client = {
    inventory: async () => { control.inventoryCalls++; return control.changed && control.inventoryCalls > 1 ? { ...selection, targets: [] } : selection; },
    exportTarget: async (_, target) => {
      control.exports.push(target.databaseId);
      if (control.failure === target.databaseId) throw new Error('Synthetic native export failure');
      return { version: 1, accountId, ...target, runId: randomUUID(), state: 'complete', startedAt: '2026-09-14T04:00:00Z', finishedAt: '2026-09-14T04:00:01Z',
        bytes: Buffer.byteLength(sql), sha256: createHash('sha256').update(sql).digest('hex'), failure: null };
    },
    artifact: async () => new Response(sql),
  };
  return { client, selection, control, sql };
}

test('native D1 backups cover every selected target with gzip and restore custody in local and offsite sets', async t => {
  const f = await fixture(t), native = nativeFixture();
  const result = await f.run({ cloudflareD1: native.client });
  assert.equal(result.ok, true, result.detail); assert.equal(result.stages.assets.expected, 3); assert.equal(result.stages.assets.copied, 3);
  assert.equal(result.backup.complete, true);
  assert.equal(result.backup.local.path, f.destination);
  assert.equal(result.backup.offsite.path, path.join(f.offsite, DAY));
  assert.deepEqual(result.backup.parts.find(part => part.id === 'assets').targets, native.selection.targets.map(target => target.asset));
  assert.deepEqual(native.control.exports, native.selection.targets.map(target => target.databaseId));
  for (const base of [f.destination, path.join(f.offsite, DAY)]) {
    const manifest = JSON.parse(await fs.readFile(path.join(base, 'backup.json'), 'utf8'));
    assert.equal(manifest.complete, true); assert.equal(manifest.cloudflareD1.length, 3);
    for (const item of manifest.cloudflareD1) {
      const folder = path.join(base, 'asset-databases', item.receipt.asset);
      const gzip = await fs.readFile(path.join(folder, `${item.receipt.databaseId}.sql.gz`));
      assert.equal(gunzipSync(gzip).toString(), native.sql);
      assert.equal(createHash('sha256').update(gzip).digest('hex'), item.gzip.sha256);
      assert.equal(createHash('sha256').update(gunzipSync(gzip)).digest('hex'), item.receipt.sha256);
      const { directory, ...custody } = item;
      assert.equal(path.join(base, directory, custody.gzip.file), path.join(folder, `${item.receipt.databaseId}.sql.gz`));
      assert.deepEqual(JSON.parse(await fs.readFile(path.join(folder, `${item.receipt.databaseId}.receipt.json`), 'utf8')), custody);
    }
    assert.match(await fs.readFile(path.join(base, 'RESTORE.md'), 'utf8'), /Native D1:/);
  }
});
test('a native D1 export takes its database\'s saved name, and its id without one, when the asset has two of that name, or when the name is a selected database\'s id', async t => {
  const f = await fixture(t), native = nativeFixture(['shop.example', 'shop.example', 'shop.example', 'blog.example', 'blog.example', 'blog.example']);
  const [orders, sameName, unnamed, posts, namedAsAnId, unnamedOwner] = native.selection.targets.map(target => target.databaseId);
  const names = new Map([[orders, 'Orders'], [sameName, 'orders'], [posts, 'Blog posts (prod)'], [namedAsAnId, unnamedOwner.toUpperCase()]]);
  const result = await f.run({ cloudflareD1: { ...native.client, databaseNames: () => names } });
  assert.equal(result.ok, true, result.detail);
  const files = async asset => (await fs.readdir(path.join(f.destination, 'asset-databases', asset))).sort();
  const byId = ids => ids.flatMap(id => [`${id}.receipt.json`, `${id}.sql.gz`]);
  assert.deepEqual(await files('shop.example'), byId([orders, sameName, unnamed]).sort());
  assert.deepEqual(await files('blog.example'), ['Blog-posts-prod.receipt.json', 'Blog-posts-prod.sql.gz', ...byId([namedAsAnId, unnamedOwner])].sort());
  const receipt = JSON.parse(await fs.readFile(path.join(f.destination, 'asset-databases/blog.example/Blog-posts-prod.receipt.json'), 'utf8'));
  assert.equal(receipt.databaseName, 'Blog posts (prod)');
  assert.equal(receipt.gzip.file, 'Blog-posts-prod.sql.gz');
});
test('a selected database whose asset cannot name a folder is refused before any export or path outside the set', async t => {
  const f = await fixture(t), native = nativeFixture(['../../../escaped', 'kept.example']);
  const result = await f.run({ cloudflareD1: native.client });
  assert.equal(result.stages.assets.status, 'failed');
  assert.deepEqual([result.stages.assets.copied, result.stages.assets.expected], [1, 2]);
  assert.deepEqual(native.control.exports, [native.selection.targets[1].databaseId]);
  await absent(path.join(f.repoRoot, '.local/escaped'));
  await fs.access(path.join(f.destination, 'asset-databases/kept.example', native.selection.targets[1].databaseId + '.sql.gz'));
});
test('a failed task export retains verified SQL on both disks through partial and complete retries', async t => {
  const f = await fixture(t), native = nativeFixture();
  const settings = { ...f.settings, taskHub: 'ntasks' };
  const adapters = { ...f.adapters, cloudflareD1: native.client };
  const first = await runBackup(settings, adapters);
  assert.equal(backupRunOutcome(first).outcome, 'failed');
  assert.equal(first.backup.complete, false);
  assert.equal(first.stages.retention.status, 'blocked');
  const target = native.selection.targets[0];
  native.control.failure = target.databaseId;
  const retry = await f.run({ cloudflareD1: native.client });
  assert.equal(retry.backupSet.complete, false);
  assert.notEqual(retry.backupSet.path, f.destination);
  for (const base of [f.destination, path.join(f.offsite, DAY)]) {
    const manifest = JSON.parse(await fs.readFile(path.join(base, 'backup.json')));
    assert.deepEqual(manifest.failed, ['taskHub']);
    assert.equal(manifest.complete, false);
    assert.match(await fs.readFile(path.join(base, 'RESTORE.md'), 'utf8'), /Incomplete backup/);
    const dir = path.join(base, 'asset-databases', target.asset);
    const saved = JSON.parse(await fs.readFile(path.join(dir, target.databaseId + '.receipt.json')));
    const gzip = await fs.readFile(path.join(dir, saved.gzip.file));
    assert.equal(createHash('sha256').update(gzip).digest('hex'), saved.gzip.sha256);
    assert.equal(createHash('sha256').update(gunzipSync(gzip)).digest('hex'), saved.receipt.sha256);
    const other = path.join(path.dirname(base), path.basename(retry.backupSet.path));
    const partial = JSON.parse(await fs.readFile(path.join(other, 'backup.json')));
    assert.deepEqual(partial.failed, ['assets']);
    assert.equal(partial.cloudflareD1.length, 2);
    await absent(path.join(other, 'asset-databases', target.asset, target.databaseId + '.receipt.json'));
  }
  native.control.failure = null;
  const full = await runBackup({ ...settings, tasksExport: await ntasksExport(f) }, adapters);
  assert.equal(full.ok, true, full.detail);
  assert.equal(full.backupSet.complete, true);
  assert.equal(full.backupSet.path, f.destination);
});

test('a failed native target still attempts the rest and preserves both prior complete sets and retention', async t => {
  const f = await fixture(t), native = nativeFixture();
  assert.equal((await f.run({ cloudflareD1: native.client })).ok, true);
  const before = await dayRecords(f);
  await previousSets(f, ['2026-07-01']); native.control.exports = []; native.control.failure = native.selection.targets[1].databaseId;
  const result = await f.run({ cloudflareD1: native.client });
  assert.equal(result.ok, false); assert.equal(result.stages.assets.expected, 3); assert.equal(result.stages.assets.copied, 2);
  assert.equal(result.stages.publication.status, 'completed'); assert.equal(result.stages.retention.status, 'blocked');
  assert.equal(result.stages.offsite.status, 'completed');
  const retry = path.basename(result.backupSet.path);
  assert.ok(isBackupRetry(retry));
  assert.equal(native.control.exports.length, 3);
  assert.deepEqual(await dayRecords(f), before);
  for (const base of [f.backupRoot, f.offsite]) {
    assert.ok((await fs.readdir(base)).includes('2026-07-01'));
    const manifest = JSON.parse(await fs.readFile(path.join(base, retry, 'backup.json')));
    assert.equal(manifest.complete, false);
    assert.deepEqual(manifest.failed, ['assets']);
    assert.equal(manifest.cloudflareD1.length, 2);
  }
});
test('a changed native selection refuses complete-set publication and leaves the prior backup intact', async t => {
  const f = await fixture(t), native = nativeFixture();
  assert.equal((await f.run({ cloudflareD1: native.client })).ok, true);
  const before = await fs.readFile(path.join(f.destination, 'backup.json')); native.control.changed = true; native.control.inventoryCalls = 0;
  const result = await f.run({ cloudflareD1: native.client });
  assert.equal(result.stages.assets.status, 'failed'); assert.equal(result.stages.assets.copied, 3);
  assert.equal(result.backupSet.complete, false);
  assert.ok(isBackupRetry(path.basename(result.backupSet.path)));
  assert.deepEqual(await fs.readFile(path.join(f.destination, 'backup.json')), before);
});
test('native and legacy coverage of the same asset is refused before either exporter runs', async t => {
  const f = await fixture(t), native = nativeFixture(['example.com']); await assetFixture(f);
  let legacyCalls = 0;
  const result = await f.run({ cloudflareD1: native.client, spawn: (binary, args, options) => {
    if (binary === 'npm') { legacyCalls++; assert.fail('overlap must refuse before execution'); }
    return f.fakeSpawn(binary, args, options);
  } });
  assert.equal(result.stages.assets.status, 'failed'); assert.match(result.stages.assets.errors[0].detail, /both legacy and native/);
  assert.equal(legacyCalls, 0); assert.equal(native.control.exports.length, 0);
});

for (const initial of ['disconnected', 'empty']) test(`a native selection added during legacy capture from ${initial} refuses publication`, async t => {
  const f = await fixture(t), native = nativeFixture(['native.example']);
  assert.equal((await f.run()).ok, true);
  const before = await dayRecords(f);
  await previousSets(f, ['2026-07-01']); await assetFixture(f);
  let selection = initial === 'disconnected' ? null : { ...native.selection, targets: [] };
  const result = await f.run({ cloudflareD1: { ...native.client, inventory: async () => selection },
    spawn: (binary, args, options) => {
      if (binary !== 'npm') return f.fakeSpawn(binary, args, options);
      selection = native.selection;
      return spawn(binary, args, options);
    } });
  assert.equal(result.stages.assets.status, 'failed');
  assert.equal(result.stages.assets.copied, 1);
  assert.equal(result.stages.publication.status, 'completed');
  assert.equal(result.backupSet.complete, false);
  assert.equal(result.stages.offsite.status, 'completed');
  assert.equal(result.stages.retention.status, 'blocked');
  assert.equal(native.control.exports.length, 0);
  assert.deepEqual(await dayRecords(f), before);
  for (const base of [f.backupRoot, f.offsite]) await fs.access(path.join(base, '2026-07-01/backup.json'));
});

test('container job results give a bounded stage verdict that points to the private report', async t => {
  const f = await fixture(t);
  const result = await runBackup({ ...f.settings, transport: 'container' }, f.adapters);
  assert.equal(result.ok, false);
  assert.match(result.stages.preparation.errors[0].detail, /fixed worker installation/u);
  assert.equal(result.detail, 'Preparation: failed. Details: .local/backup-report.json in the state folder. Check the worker configuration and saved locks.');
  assert.ok(result.detail.split(/\s+/u).length <= 18);
  assert.doesNotMatch(result.detail, /worker installation|credential|SQL|\/state/u);
  const saved = JSON.parse(await fs.readFile(path.join(f.repoRoot, '.local/backup-report.json'), 'utf8'));
  assert.equal(saved.ok, false);
  assert.match(saved.stages.preparation.errors[0].detail, /fixed worker installation/u);

  const unsaved = await runBackup({ ...f.settings, transport: 'container' }, { ...f.adapters, fs: { ...fs,
    writeFile: (file, ...rest) => path.basename(String(file)).startsWith('.report-') ? Promise.reject(new Error('disk full')) : fs.writeFile(file, ...rest) } });
  assert.equal(unsaved.detail, 'Preparation: failed. Its report could not be saved. Check the worker configuration and saved locks.');
  assert.deepEqual((await fs.readdir(path.join(f.repoRoot, '.local'))).filter(name => name.startsWith('.report-')), []);
});

test('a failed run keeps a private report of every stage beside the dated sets and never inside one', async t => {
  const f = await fixture(t), native = nativeFixture();
  const report = path.join(f.repoRoot, '.local/backup-report.json');
  assert.equal((await f.run({ cloudflareD1: native.client })).ok, true);
  assert.equal(JSON.parse(await fs.readFile(report, 'utf8')).ok, true);
  const before = await fs.readFile(path.join(f.destination, 'backup.json'));
  native.control.failure = native.selection.targets[1].databaseId;
  const result = await f.run({ cloudflareD1: native.client });
  assert.equal(result.ok, false);
  const saved = JSON.parse(await fs.readFile(report, 'utf8'));
  assert.equal(saved.format, 'noticeos-backup-report-v1');
  assert.equal(saved.ok, false); assert.equal(saved.startedAt, result.startedAt); assert.equal(saved.backupSet.path, result.backupSet.path);
  assert.ok(isBackupRetry(path.basename(saved.backupSet.path)));
  assert.equal(saved.stages.assets.label, 'Asset databases'); assert.equal(saved.stages.assets.status, 'failed');
  assert.equal(saved.stages.assets.copied, 2); assert.equal(saved.stages.assets.expected, 3);
  assert.equal(saved.stages.assets.errors[0].item, native.selection.targets[1].databaseId);
  assert.match(saved.stages.assets.errors[0].detail, /Cloudflare D1 backup unavailable/u);
  assert.equal(saved.stages.publication.status, 'completed');
  await absent(path.join(saved.backupSet.path, 'backup-report.json'));
  await absent(path.join(saved.locations.offsite.path, 'backup-report.json'));
  assert.equal((await fs.stat(report)).mode & 0o777, 0o600);
  assert.deepEqual(await fs.readFile(path.join(f.destination, 'backup.json')), before);
  for (const folder of [f.backupRoot, f.destination, path.join(f.offsite, DAY), f.offsite]) await absent(path.join(folder, 'backup-report.json'));
  assert.deepEqual((await fs.readdir(path.join(f.repoRoot, '.local'))).filter(name => name.startsWith('.')), []);
});

test('the offsite copy leaves out the set\'s recovery folder, packs its report files and keeps everything else', async t => {
  const f = await fixture(t);
  // Container sets carry recovery/; this host-mode run gains one just before the handoff.
  const result = await f.run({ fs: { ...fs, cp: async (source, target, options) => {
    await f.write(path.join(source, 'recovery/bootstrap.json'), 'synthetic-secret');
    return fs.cp(source, target, options);
  } } });
  assert.equal(result.ok, true, result.detail);
  assert.equal(await fs.readFile(path.join(f.destination, 'recovery/bootstrap.json'), 'utf8'), 'synthetic-secret');
  await absent(path.join(f.offsite, DAY, 'recovery'));
  assert.deepEqual((await fs.readdir(path.join(f.offsite, DAY))).sort(),
    (await fs.readdir(f.destination)).filter(name => name !== 'recovery').map(name => name === 'report-files' ? 'report-files.tar.gz' : name).sort());
  assert.deepEqual(await fs.readFile(path.join(f.offsite, DAY, 'RESTORE.md')), await fs.readFile(path.join(f.destination, 'RESTORE.md')));
});

async function assetFixture(f, { script = 'node export.mjs', asset = 'example.com' } = {}) {
  const repo = path.join(f.repoRoot, asset);
  const exports = path.join(repo, 'backups');
  const source = { asset, repo: asset, args: ['--skip-confirmation'],
    scriptSha256: createHash('sha256').update(script).digest('hex') };
  await f.write(path.join(repo, 'package.json'), JSON.stringify({ scripts: {
    'backup:prod': script,
    'prebackup:prod': 'node forbidden-hook.mjs',
    'postbackup:prod': 'node forbidden-hook.mjs',
  } }));
  await f.write(path.join(repo, 'forbidden-hook.mjs'), 'process.exit(99)');
  await f.write(path.join(repo, 'export.mjs'), `
    import fs from 'node:fs';
    fs.writeFileSync(process.env.BACKUP_OUTPUT_DIR + '/new.sql', 'CREATE TABLE sample (id INTEGER); INSERT INTO sample VALUES (42);');
  `);
  await f.write(path.join(exports, 'manual.sql'), 'keep existing manual exports');
  await f.write(path.join(f.repoRoot, 'config/host-backup.json'), JSON.stringify({
    assetBackups: [source], retention: { daily: 2, weekly: 2 },
  }));
  return { repo, exports, source };
}

/** Sets that an earlier version made, in both folders. As in every set, the two copies have the same RESTORE.md. */
async function previousSets(f, dates, complete = true) {
  for (const base of [f.backupRoot, f.offsite]) {
    for (const date of dates) {
      await f.write(path.join(base, date, 'backup.json'), JSON.stringify({ format: 'noticeos-backup-v1', complete }));
      await f.write(path.join(base, date, 'RESTORE.md'), `Set of ${date} in ${f.repoRoot}`);
    }
  }
}

async function historyFixture(f, retention = { daily: 1, weekly: 1 }) {
  const history = await heldHistory(path.join(f.repoRoot, 'installation'));
  const file = path.join(f.repoRoot, 'installation/host-backup.json');
  const setting = value => f.write(file, JSON.stringify({ analyticalHistoryDirectory: value, ...(retention ? { retention } : {}) }));
  await setting(history.relative);
  return { history, setting };
}

/** The same set with archived history under each of these names, in both folders. */
async function setsWithHistory(f, names) {
  assert.equal((await f.run(at('04:00:00', names[0]))).ok, true);
  for (const base of [f.backupRoot, f.offsite]) for (const name of names.slice(1)) await fs.cp(path.join(base, names[0]), path.join(base, name), { recursive: true });
}
const cutInHalf = async file => { const bytes = await fs.readFile(file); await fs.writeFile(file, bytes.subarray(0, bytes.length >> 1)); };
/** The adapters of a run in which `file` cannot be read. */
const unreadable = (file, code) => ({ fs: { ...fs, ...Object.fromEntries(['open', 'readFile'].map(call => [call, (name, ...rest) => name === file
  ? Promise.reject(Object.assign(new Error('Synthetic read failure'), { code })) : fs[call](name, ...rest)])) } });

test('the shared pipeline publishes restorable held tables in local and offsite custody', async t => {
  const f = await fixture(t);
  const { history } = await historyFixture(f);
  const result = await f.run();
  assert.equal(result.ok, true, result.detail);
  assert.equal(result.stages.history.copied, 1);
  assert.equal(result.stages.offsite.status, 'completed');
  const local = JSON.parse(await fs.readFile(path.join(f.destination, 'backup.json'), 'utf8'));
  await fs.rm(history.output, { recursive: true });
  for (const base of [f.destination, path.join(f.offsite, DAY)]) {
    const directory = path.join(base, 'history');
    assert.deepEqual(await verifyAnalyticalHistoryBackup(directory), local.analyticalHistory);
    const manifest = await readCurrentGeneration(directory);
    assert.deepEqual(await heldRows(directory, manifest), history.rows);
    assert.deepEqual(await heldRows(directory, manifest, 'insight_snapshots'), history.insightRows);
    assert.match(await fs.readFile(path.join(base, 'RESTORE.md'), 'utf8'), /Analytical history: completed; 1\/1 copied/u);
  }
});

for (const failure of ['missing', 'unsafe', 'damaged', 'incomplete']) test(`${failure} configured history is excluded from a retry and preserves the prior good set`, async t => {
  const f = await fixture(t);
  const { history, setting } = await historyFixture(f);
  assert.equal((await f.run()).ok, true);
  const before = await fs.readFile(path.join(f.destination, 'history/custody.json'), 'utf8');
  if (failure === 'missing') await setting('missing');
  if (failure === 'unsafe') await setting('../outside');
  if (failure === 'damaged') await fs.writeFile(path.join(history.output, history.files[0].path), 'damaged');
  if (failure === 'incomplete') await fs.writeFile(path.join(history.output, 'generations/00000002.json'), '{"format":"incomplete"}');
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.equal(result.stages.history.status, 'failed');
  assert.equal(result.stages.publication.status, 'completed');
  await absent(path.join(result.backupSet.path, 'history'));
  assert.equal(result.stages.retention.status, 'blocked');
  assert.equal(result.backupSet.complete, false);
  assert.equal(backupRunOutcome(result).outcome, 'failed');
  for (const base of [f.destination, path.join(f.offsite, DAY)]) {
    assert.equal(await fs.readFile(path.join(base, 'history/custody.json'), 'utf8'), before);
    await verifyAnalyticalHistoryBackup(path.join(base, 'history'));
  }
});

test('verified held history survives incomplete attempts and permits a complete same-day replacement', async t => {
  const f = await fixture(t);
  await historyFixture(f);
  for (let i = 0; i < 2; i++) {
    const result = await runBackup({ ...f.settings, taskHub: 'ntasks' }, f.adapters);
    assert.equal(result.stages.taskHub.status, 'failed');
    assert.equal(result.stages.offsite.status, 'completed');
  }
  for (const base of [f.backupRoot, f.offsite]) {
    const partials = (await fs.readdir(base)).filter(name => name.startsWith(DAY));
    assert.equal(partials.length, 2);
    for (const name of partials) await verifyAnalyticalHistoryBackup(path.join(base, name, 'history'));
  }
  const complete = await f.run();
  assert.equal(complete.ok, true, complete.detail);
  for (const base of [f.destination, path.join(f.offsite, DAY)]) {
    assert.equal(JSON.parse(await fs.readFile(path.join(base, 'backup.json'), 'utf8')).complete, true);
    await verifyAnalyticalHistoryBackup(path.join(base, 'history'));
  }
});

test('same-day backups after a history disable never remove the only held-table custody', async t => {
  const f = await fixture(t);
  const { setting } = await historyFixture(f);
  assert.equal((await f.run()).ok, true);
  await setting(null);
  for (const time of ['14:00:00', '15:00:00', '16:00:00', '17:00:00']) {
    const result = await f.run(at(time));
    assert.equal(result.ok, true, result.detail);
    assert.equal(result.stages.history.status, 'not_configured');
  }
  for (const base of [f.backupRoot, f.offsite]) {
    assert.deepEqual((await fs.readdir(base)).sort(), [DAY, `${DAY}-150000`, `${DAY}-160000`, `${DAY}-170000`]);
    await verifyAnalyticalHistoryBackup(path.join(base, DAY, 'history'));
  }
});

for (const [limits, retention, days] of [['daily and weekly', { daily: 1, weekly: 1 }, ['2026-08-31', '2026-09-07', '2026-09-08']], ['age', null, ['2026-07-01', '2026-07-02', '2026-07-03']]]) {
  test(`the ${limits} limits go past a set with a cut-off history record, keep it and name it`, async t => {
    const f = await fixture(t);
    await historyFixture(f, retention);
    await setsWithHistory(f, days);
    for (const base of [f.backupRoot, f.offsite]) await cutInHalf(path.join(base, days[1], 'history/custody.json'));
    const result = await f.run();
    assert.deepEqual([result.ok, result.backupSet.complete, result.stages.offsite.status, result.stages.retention.status], [false, true, 'completed', 'failed']);
    assert.deepEqual(result.stages.retention.errors.map(({ item }) => item), [f.backupRoot, f.offsite].map(base => path.join(base, days[1])));
    for (const { detail } of result.stages.retention.errors) {
      assert.match(detail, new RegExp(`^The archived history of the set ${days[1]} can't be checked \\(.+\\)\\. The cleanup keeps that set until you delete or rename its folder\\.$`, 'u'));
    }
    for (const base of [f.backupRoot, f.offsite]) {
      assert.deepEqual((await fs.readdir(base)).sort(), [days[1], DAY]);
      await fs.rename(path.join(base, days[1]), path.join(base, `keep-${days[1]}`));
    }
    const repaired = await f.run(at('05:00:00'));
    assert.equal(repaired.ok, true, repaired.detail);
  });
}

test('a set whose history cannot be checked never makes another set with the same table files go', async t => {
  const f = await fixture(t);
  const { history, setting } = await historyFixture(f);
  await setsWithHistory(f, ['2026-08-31', '2026-09-07', '2026-09-08', '2026-09-09', '2026-09-10']);
  await setting(null);
  for (const base of [f.backupRoot, f.offsite]) {
    await cutInHalf(path.join(base, '2026-09-08/history/custody.json'));
    await fs.writeFile(path.join(base, '2026-09-09/history', history.files[0].path), 'changed');
    await fs.rm(path.join(base, '2026-09-10/history', history.files[0].path));
  }
  const result = await f.run();
  assert.equal(result.stages.retention.failureCount, 6);
  // 7 September is the newest set that surely holds the table files, so 31 August can go.
  for (const base of [f.backupRoot, f.offsite]) {
    assert.deepEqual((await fs.readdir(base)).sort(), ['2026-09-07', '2026-09-08', '2026-09-09', '2026-09-10', DAY]);
    await verifyAnalyticalHistoryBackup(path.join(base, '2026-09-07/history'));
  }
});

for (const [change, record] of [['cut off', '{"format":'], ['replaced by one that is not recognized', '{}']]) test(`a set whose record is ${change} after its history was checked does not make another set with the same table files go`, async t => {
  const f = await fixture(t);
  const { setting } = await historyFixture(f);
  await setsWithHistory(f, ['2026-08-31', '2026-09-07', '2026-09-08']);
  await setting(null);
  const rewritten = path.join(f.backupRoot, '2026-09-08', 'backup.json');
  let reads = 0;
  const result = await f.run({ fs: { ...fs, readFile: (file, options) => file === rewritten && ++reads === 4 ? Promise.resolve(record) : fs.readFile(file, options) } });
  assert.deepEqual(result.stages.retention.errors.map(({ item }) => item), record === '{}' ? [] : [path.dirname(rewritten)]);
  assert.deepEqual((await fs.readdir(f.backupRoot)).sort(), ['2026-09-07', '2026-09-08', DAY]);
  assert.deepEqual((await fs.readdir(f.offsite)).sort(), ['2026-09-08', DAY]);
});

/** The adapters of a run in which `set` answers "not there" to `gap` file system calls in a row, after `before` calls that work. */
function awayFor(set, before, gap) {
  const seen = { calls: 0 };
  const guard = call => (file, ...rest) => {
    const away = (file === set || String(file).startsWith(set + path.sep)) && ++seen.calls > before && seen.calls <= before + gap;
    return away ? Promise.reject(Object.assign(new Error('Synthetic gap'), { code: 'ENOENT', path: file })) : fs[call](file, ...rest);
  };
  return { seen, adapters: { fs: { ...fs, ...Object.fromEntries(['lstat', 'readFile', 'readdir', 'open'].map(call => [call, guard(call)])) } } };
}

for (const [limits, retention] of [['daily and weekly', { daily: 1, weekly: 1 }], ['age', null]]) {
  test(`the ${limits} limits never remove the last set with a table file while its folder is away for a moment`, async t => {
    const f = await fixture(t), last = '2026-07-01', set = path.join(f.backupRoot, last);
    const { setting } = await historyFixture(f, retention);
    await setsWithHistory(f, [last]);
    await setting(null);
    const before = await contents(set);
    let named = 0;
    // The gap starts at each call that the run makes on that folder, and lasts two or four calls.
    for (const gap of [2, 4]) for (let start = 0, calls = 1; start < calls; start++) {
      const { seen, adapters } = awayFor(set, start, gap);
      const result = await f.run(adapters);
      calls = seen.calls;
      assert.equal(result.backupSet.complete, true, result.detail);
      assert.deepEqual(await contents(set), before, `${gap} calls away from call ${start + 1}`);
      const items = result.stages.retention.errors.map(({ item }) => item);
      if (items.length) { assert.deepEqual(items, [set]); named += 1; }
      for (const base of [f.backupRoot, f.offsite]) for (const name of await fs.readdir(base)) if (name.startsWith(DAY)) await fs.rm(path.join(base, name), { recursive: true });
    }
    assert.ok(named > 0);
  });

  for (const [read, gone] of [[2, ['backup.json', 'history']], [2, ['backup.json', 'history', 'RESTORE.md']],
    // The age limit reads no record again after it has checked the history.
    ...(retention ? [[3, ['backup.json', 'RESTORE.md']]] : [])]) test(`the ${limits} limits keep the last set with a table file when ${gone.join(', ')} go after read ${read} of its record`, async t => {
    const f = await fixture(t), last = '2026-07-01', set = path.join(f.backupRoot, last);
    const { setting } = await historyFixture(f, retention);
    await setsWithHistory(f, [last]);
    await setting(null);
    let reads = 0;
    const result = await f.run({ fs: { ...fs, readFile: async (file, options) => {
      const text = await fs.readFile(file, options);
      // Read once for the report files, then by the cleanup.
      if (file === path.join(set, 'backup.json') && ++reads === read) for (const name of gone) await fs.rm(path.join(set, name), { recursive: true });
      return text;
    } } });
    assert.deepEqual([result.ok, result.backupSet.complete, result.stages.offsite.status], [false, true, 'completed']);
    assert.deepEqual(result.stages.retention.errors, [{ item: set, detail: `The backup.json of the set ${last} is missing. The cleanup keeps that set until you delete or rename its folder.` }]);
    assert.deepEqual((await fs.readdir(f.backupRoot)).sort(), [last, DAY]);
    assert.ok((await fs.readdir(set)).includes('noticeos-database.dump'));
  });
}

test('a set whose history cannot be checked takes no place in the limit of one day', async t => {
  const f = await fixture(t);
  const { history } = await historyFixture(f);
  for (const time of ['04:00:00', '14:00:00', '15:00:00']) assert.equal((await f.run(at(time))).ok, true);
  await fs.writeFile(path.join(f.backupRoot, `${DAY}-140000`, 'history', history.files[0].path), 'damaged');
  for (const [time, kept] of [['16:00:00', [DAY, '140000', '150000', '160000']], ['17:00:00', ['140000', '150000', '160000', '170000']]]) {
    const result = await f.run(at(time));
    assert.deepEqual([result.ok, result.stages.retention.status], [false, 'failed']);
    assert.deepEqual(result.backupSet, { path: path.join(f.backupRoot, `${DAY}-${kept.at(-1)}`), complete: true });
    assert.deepEqual((await fs.readdir(f.backupRoot)).sort(), kept.map(name => name === DAY ? DAY : `${DAY}-${name}`));
  }
});

for (const code of ['EIO', 'EACCES']) test(`a history record that cannot be read because of ${code} still stops the cleanup of its folder`, async t => {
  const f = await fixture(t);
  await historyFixture(f);
  await setsWithHistory(f, ['2026-08-31', '2026-09-07', '2026-09-08']);
  const result = await f.run(unreadable(path.join(f.backupRoot, '2026-09-08/history/custody.json'), code));
  assert.deepEqual([result.backupSet.complete, result.stages.retention.status], [true, 'failed']);
  assert.deepEqual(result.stages.retention.errors, [{ item: f.backupRoot, detail: '2026-09-08: Synthetic read failure' }]);
  assert.deepEqual((await fs.readdir(f.backupRoot)).sort(), ['2026-08-31', '2026-09-07', '2026-09-08', DAY]);
});

/** Leaves a second copy of a day's set, as a backup that is killed while it replaces that set does. */
async function leavePrevious(f, base, day = DAY) {
  const previous = path.join(base, `.backup-previous-${day}`);
  await fs.cp(path.join(base, day), previous, { recursive: true });
  return previous;
}

for (const location of ['local', 'offsite']) for (const damage of ['incomplete', 'damaged']) {
  test(`interrupted ${location} publication preserves prior held custody when the target is ${damage}`, async t => {
    const f = await fixture(t);
    const { history } = await historyFixture(f);
    assert.equal((await f.run()).ok, true);
    const base = location === 'local' ? f.backupRoot : f.offsite;
    const target = path.join(base, DAY);
    const previous = await leavePrevious(f, base);
    const expected = await verifyAnalyticalHistoryBackup(path.join(previous, 'history'));
    if (damage === 'incomplete') await fs.rm(path.join(target, 'history'), { recursive: true });
    else await fs.writeFile(path.join(target, 'history', history.files[0].path), 'damaged replacement');
    const result = await f.run(at('05:00:00'));
    assert.deepEqual([result.ok, result.backupSet.complete, result.stages.offsite.status], [false, true, 'completed']);
    assert.deepEqual(result.stages.retention.errors.map(({ item }) => item), [target]);
    assert.deepEqual((await fs.readdir(base)).sort(), [path.basename(previous), DAY, `${DAY}-050000`]);
    assert.deepEqual(await verifyAnalyticalHistoryBackup(path.join(previous, 'history')), expected);
    assert.deepEqual(await heldRows(path.join(previous, 'history'), await readCurrentGeneration(path.join(previous, 'history'))), history.rows);
    // Without the damaged set the earlier copy gets its name back.
    await fs.rm(target, { recursive: true });
    const repaired = await f.run(at('06:00:00'));
    assert.equal(repaired.ok, true, repaired.detail);
    assert.deepEqual((await fs.readdir(base)).sort(), [DAY, `${DAY}-050000`, `${DAY}-060000`]);
  });
}

for (const location of ['local', 'offsite']) for (const [damage, file] of [['record', 'backup.json'], ['history record', 'history/custody.json']]) {
  test(`a backup goes on past a cut-off ${damage} in the ${location} copy that an interrupted publication left`, async t => {
    const f = await fixture(t), old = '2026-09-10';
    if (damage === 'record') await setRetention(f, { daily: 2, weekly: 1 });
    else await historyFixture(f, { daily: 2, weekly: 1 });
    for (const day of ['2026-09-08', old]) assert.equal((await f.run(at('04:00:00', day))).ok, true);
    const base = location === 'local' ? f.backupRoot : f.offsite;
    const previous = await leavePrevious(f, base, old);
    await cutInHalf(path.join(previous, file));
    const before = await contents(previous);
    for (const time of ['04:00:00', '05:00:00']) {
      const result = await f.run(at(time));
      assert.deepEqual([result.ok, result.backupSet.complete, result.stages.preparation.status, result.stages.offsite.status, result.stages.retention.status],
        [false, true, 'completed', 'completed', 'failed']);
      assert.deepEqual(result.stages.retention.errors.map(({ item }) => item), [previous]);
      assert.ok(result.stages.retention.errors[0].detail.includes(`the set .backup-previous-${old}`));
      assert.deepEqual(await contents(previous), before);
    }
    assert.deepEqual((await fs.readdir(base)).sort(), [path.basename(previous), old, DAY, `${DAY}-050000`]);
    // The whole set of that day goes when its time is over. The damaged copy then gets its name, and stays.
    for (const day of ['2026-09-15', '2026-09-16']) assert.equal((await f.run(at('04:00:00', day))).stages.retention.failureCount, 1);
    assert.deepEqual((await fs.readdir(base)).sort(), [old, `${DAY}-050000`, '2026-09-15', '2026-09-16']);
    assert.deepEqual(await contents(path.join(base, old)), before);
  });
}

test('a damaged copy that an interrupted publication left stays when its day has a set, and is saved under its day without one', async t => {
  const f = await fixture(t);
  await previousSets(f, [DAY], false);
  const left = [f.backupRoot, f.offsite].map(base => path.join(base, `.backup-previous-${DAY}`));
  for (const folder of left) {
    await leavePrevious(f, path.dirname(folder));
    await f.write(path.join(folder, 'backup.json'), '{"format":');
  }
  // An incomplete set cannot be moved to a name that is taken, so the new one is saved beside it.
  const beside = await f.run(at('05:00:00'));
  assert.deepEqual([beside.backupSet.path, beside.backupSet.complete, beside.stages.offsite.status], [path.join(f.backupRoot, `${DAY}-050000`), true, 'completed']);
  assert.deepEqual(beside.stages.retention.errors.map(({ item }) => item), left);
  for (const base of [f.backupRoot, f.offsite]) {
    assert.deepEqual((await fs.readdir(base)).sort(), [`.backup-previous-${DAY}`, DAY, `${DAY}-050000`]);
    await fs.rm(path.join(base, DAY), { recursive: true });
  }
  const restored = await f.run(at('06:00:00'));
  assert.deepEqual(restored.stages.retention.errors.map(({ item }) => item), [f.backupRoot, f.offsite].map(base => path.join(base, DAY)));
  for (const base of [f.backupRoot, f.offsite]) assert.deepEqual((await fs.readdir(base)).sort(), [DAY, `${DAY}-050000`, `${DAY}-060000`]);
});

test('the copy that an interrupted publication left stays while the set of its day is damaged, and then gets its name', async t => {
  const f = await fixture(t), old = '2026-09-10';
  await previousSets(f, [old]);
  const kept = [];
  for (const base of [f.backupRoot, f.offsite]) {
    kept.push(await contents(await leavePrevious(f, base, old)));
    await cutInHalf(path.join(base, old, 'backup.json'));
  }
  const result = await f.run();
  assert.deepEqual([result.backupSet.complete, result.stages.offsite.status], [true, 'completed']);
  assert.deepEqual(result.stages.retention.errors.map(({ item }) => item), [f.backupRoot, f.offsite].map(base => path.join(base, old)));
  for (const base of [f.backupRoot, f.offsite]) await fs.rm(path.join(base, old), { recursive: true });
  const repaired = await f.run(at('05:00:00'));
  assert.equal(repaired.ok, true, repaired.detail);
  assert.deepEqual(await Promise.all([f.backupRoot, f.offsite].map(base => contents(path.join(base, old)))), kept);
});

for (const location of ['local', 'offsite']) for (const [state, change] of [
  ['has no record', set => fs.rm(path.join(set, 'backup.json'))],
  ['has an empty record', set => fs.writeFile(path.join(set, 'backup.json'), '{}')],
  ['is incomplete', set => fs.writeFile(path.join(set, 'backup.json'), INCOMPLETE)],
]) test(`the ${location} copy that an interrupted publication left stays while the set of its day ${state}`, async t => {
  const f = await fixture(t), old = '2026-09-10';
  assert.equal((await f.run(at('04:00:00', old))).ok, true);
  const base = location === 'local' ? f.backupRoot : f.offsite, target = path.join(base, old);
  const previous = await leavePrevious(f, base, old);
  await f.write(path.join(previous, 'backup.json'), INCOMPLETE);
  await change(target);
  const before = await contents(previous);
  for (const time of ['04:00:00', '05:00:00']) {
    const result = await f.run(at(time));
    assert.deepEqual([result.backupSet.complete, result.stages.preparation.status, result.stages.offsite.status], [true, 'completed', 'completed']);
    // An incomplete set is not damaged: it goes when its time is over, and the copy then gets its name.
    assert.deepEqual(result.stages.retention.errors.map(({ item }) => item), state === 'is incomplete' ? [] : [target]);
    assert.deepEqual(await contents(previous), before);
  }
  assert.deepEqual((await fs.readdir(base)).sort(), [path.basename(previous), old, DAY, `${DAY}-050000`]);
  await fs.rm(target, { recursive: true });
  const repaired = await f.run(at('06:00:00'));
  assert.equal(repaired.ok, true, repaired.detail);
  assert.deepEqual(await contents(target), before);
});

test('an offsite copy that is damaged before it gets its name is never saved as a set', async t => {
  const f = await fixture(t);
  await previousSets(f, [DAY], false);
  const before = await contents(path.join(f.offsite, DAY));
  const result = await f.run({ ...at('05:00:00'), fs: { ...fs, readFile: (file, options) => file.startsWith(path.join(f.offsite, '.backup-')) && file.endsWith('backup.json')
    ? Promise.resolve('{"format":') : fs.readFile(file, options) } });
  assert.deepEqual([result.backupSet.complete, result.stages.offsite.status, result.stages.retention.status], [true, 'failed', 'blocked']);
  assert.deepEqual(await fs.readdir(f.offsite), [DAY]);
  assert.deepEqual(await contents(path.join(f.offsite, DAY)), before);
});

/** The adapters of a run in which one file system call answers "not there": the `nth` one that `picks` accepts. */
function missingOnce(picks, nth = 1) {
  const seen = { picked: 0 };
  const guard = call => (file, ...rest) => picks(call, String(file)) && ++seen.picked === nth
    ? Promise.reject(Object.assign(new Error('Synthetic gap'), { code: 'ENOENT', path: file })) : fs[call](file, ...rest);
  return { seen, adapters: { fs: { ...fs, ...Object.fromEntries(['lstat', 'readFile', 'readdir', 'rename'].map(call => [call, guard(call)])) } } };
}

for (const location of ['local', 'offsite']) {
  const baseOf = f => location === 'local' ? f.backupRoot : f.offsite;

  test(`a run saves its set when the ${location} set beside a leftover copy is away for a moment`, async t => {
    const f = await fixture(t), old = '2026-09-10', base = baseOf(f), set = path.join(base, old);
    await historyFixture(f, { daily: 2, weekly: 1 });
    await setsWithHistory(f, [old]);
    await leavePrevious(f, base, old);
    const before = await contents(set);
    const { seen, adapters } = missingOnce((call, file) => call === 'lstat' && file === set);
    const result = await f.run(adapters);
    assert.ok(seen.picked > 0);
    assert.equal(result.ok, true, result.detail);
    // The set of that date is whole, so the leftover copy goes.
    assert.deepEqual((await fs.readdir(base)).sort(), [old, DAY]);
    assert.deepEqual(await contents(set), before);
  });

  test(`a run saves its set beside an incomplete ${location} one that is away for a moment`, async t => {
    const f = await fixture(t), base = baseOf(f), set = path.join(base, DAY);
    await previousSets(f, [DAY], false);
    const before = await contents(set);
    const { seen, adapters } = missingOnce((call, file) => call === 'rename' && file === set);
    const result = await f.run({ ...at('05:00:00'), ...adapters });
    assert.equal(seen.picked, 1);
    assert.deepEqual([result.ok, result.backupSet.complete], [true, true], result.detail);
    assert.deepEqual((await fs.readdir(base)).sort(), [DAY, `${DAY}-050000`]);
    assert.deepEqual(await contents(set), before);
  });

  for (const replaced of ['2026-09-10', DAY]) test(`a run saves its set when the ${location} copy that ${replaced === DAY ? 'it replaces' : 'an interrupted publication left'} cannot be removed`, async t => {
    const f = await fixture(t), base = baseOf(f), previous = path.join(base, `.backup-previous-${replaced}`);
    if (replaced === DAY) await previousSets(f, [DAY], false);
    else {
      await historyFixture(f, { daily: 2, weekly: 1 });
      await setsWithHistory(f, [replaced]);
      await leavePrevious(f, base, replaced);
    }
    const result = await f.run({ ...at('05:00:00'), fs: { ...fs, rename: (from, to) => from === previous
      ? Promise.reject(Object.assign(new Error('Synthetic gap'), { code: 'ENOENT', path: from })) : fs.rename(from, to) } });
    assert.deepEqual([result.ok, result.backupSet, result.stages.offsite.status], [false, { path: f.destination, complete: true }, 'completed']);
    assert.deepEqual([...new Set(result.stages.retention.errors.map(({ item }) => item))], [previous]);
    assert.deepEqual((await fs.readdir(base)).sort(), [...new Set([path.basename(previous), replaced, DAY])]);
    const next = await f.run(at('06:00:00'));
    assert.equal(next.ok, true, next.detail);
    assert.deepEqual((await fs.readdir(base)).sort(), [...new Set([replaced, DAY]), `${DAY}-060000`]);
  });

  for (const [what, call, nth] of [['its listing', 'readdir', 1], ['its record', 'readFile', 1], ['its record after a first read', 'readFile', 2]]) {
    test(`a run saves its own ${location} copy when ${what} is away for a moment`, async t => {
      const f = await fixture(t), base = baseOf(f);
      await historyFixture(f);
      await previousSets(f, [DAY], false);
      const own = file => path.basename(call === 'readdir' ? file : path.dirname(file)).startsWith('.backup-')
        && file.startsWith(base + path.sep) && (call === 'readdir' || path.basename(file) === 'backup.json');
      const { seen, adapters } = missingOnce((name, file) => name === call && own(file), nth);
      const result = await f.run({ ...at('05:00:00'), ...adapters });
      assert.ok(seen.picked >= nth);
      assert.equal(result.ok, true, result.detail);
      // The new set takes the place of the incomplete one, as without the gap.
      assert.deepEqual(await fs.readdir(base), [DAY]);
      await verifyAnalyticalHistoryBackup(path.join(base, DAY, 'history'));
    });
  }

  test(`a run never saves its own ${location} copy without a record`, async t => {
    const f = await fixture(t), base = baseOf(f);
    await previousSets(f, [DAY], false);
    const before = await contents(path.join(base, DAY));
    const lost = file => file.startsWith(path.join(base, '.backup-')) && file.endsWith('backup.json');
    const result = await f.run({ ...at('05:00:00'), fs: { ...fs, readFile: (file, options) => lost(String(file))
      ? Promise.reject(Object.assign(new Error('Synthetic loss'), { code: 'ENOENT', path: file })) : fs.readFile(file, options) } });
    assert.equal(result.stages[location === 'local' ? 'publication' : 'offsite'].status, 'failed');
    assert.deepEqual(await fs.readdir(base), [DAY]);
    assert.deepEqual(await contents(path.join(base, DAY)), before);
  });

  test(`a leftover ${location} copy with the only table file stays when its folder is listed as empty`, async t => {
    const f = await fixture(t), old = '2026-09-10', base = baseOf(f);
    const { setting } = await historyFixture(f);
    await setsWithHistory(f, [old]);
    const aside = path.join(f.repoRoot, 'aside');
    await fs.rename(path.join(base, old), aside);
    await setting(null);
    assert.equal((await f.run(at('05:00:00', old))).ok, true);
    const [withoutHistory] = (await fs.readdir(base)).filter(name => name.startsWith(old));
    if (withoutHistory !== old) await fs.rename(path.join(base, withoutHistory), path.join(base, old));
    const previous = path.join(base, `.backup-previous-${old}`);
    await fs.rename(aside, previous);
    const before = await contents(previous);
    const result = await f.run({ fs: { ...fs, readdir: (file, options) => file === previous ? Promise.resolve([]) : fs.readdir(file, options) } });
    assert.equal(result.backupSet.complete, true, result.detail);
    assert.deepEqual(await contents(previous), before);
    await verifyAnalyticalHistoryBackup(path.join(previous, 'history'));
  });
}

for (const code of ['EIO', 'EACCES']) for (const file of ['backup.json', 'history/custody.json']) {
  test(`${code} on ${file} of the copy that an interrupted publication left stops the cleanup and not the backup`, async t => {
    const f = await fixture(t);
    await historyFixture(f);
    await setsWithHistory(f, ['2026-08-31', '2026-09-07', DAY, `${DAY}-010000`, `${DAY}-020000`]);
    const previous = await leavePrevious(f, f.backupRoot, '2026-09-07');
    const before = await fs.readdir(f.backupRoot);
    const result = await f.run({ ...at('05:00:00'), ...unreadable(path.join(previous, file), code) });
    assert.deepEqual([result.backupSet.complete, result.stages.preparation.status, result.stages.offsite.status], [true, 'completed', 'completed']);
    assert.deepEqual(result.stages.retention.errors, [{ item: previous, detail: '.backup-previous-2026-09-07: Synthetic read failure' }]);
    assert.deepEqual((await fs.readdir(f.backupRoot)).sort(), [...before, `${DAY}-050000`].sort());
  });
}

test('a backup replaces no incomplete set in a folder whose cleanup stopped', async t => {
  const f = await fixture(t);
  await historyFixture(f);
  await setsWithHistory(f, ['2026-09-07']);
  assert.equal((await runBackup({ ...f.settings, taskHub: 'ntasks' }, f.adapters)).backupSet.complete, false);
  const previous = await leavePrevious(f, f.backupRoot, '2026-09-07');
  const before = await contents(f.destination);
  const result = await f.run({ ...at('05:00:00'), ...unreadable(path.join(previous, 'history/custody.json'), 'EIO') });
  assert.deepEqual(result.backupSet, { path: path.join(f.backupRoot, `${DAY}-050000`), complete: true });
  assert.deepEqual(result.stages.retention.errors.map(({ item }) => item), [previous]);
  assert.deepEqual((await fs.readdir(f.backupRoot)).sort(), [path.basename(previous), '2026-09-07', DAY, `${DAY}-050000`]);
  assert.deepEqual(await contents(f.destination), before);
});

test('a complete set is saved beside an incomplete one whose table files it cannot replace', async t => {
  for (const damaged of [false, true]) {
    const f = await fixture(t);
    const { setting } = await historyFixture(f);
    assert.equal((await runBackup({ ...f.settings, taskHub: 'ntasks' }, f.adapters)).backupSet.complete, false);
    if (damaged) for (const base of [f.backupRoot, f.offsite]) await cutInHalf(path.join(base, DAY, 'history/custody.json'));
    else await setting(null);
    const result = await f.run(at('05:00:00'));
    assert.deepEqual([result.backupSet.path, result.backupSet.complete, result.stages.offsite.status, result.ok], [path.join(f.backupRoot, `${DAY}-050000`), true, 'completed', !damaged]);
    for (const base of [f.backupRoot, f.offsite]) {
      assert.deepEqual((await fs.readdir(base)).sort(), [DAY, `${DAY}-050000`]);
      if (!damaged) await verifyAnalyticalHistoryBackup(path.join(base, DAY, 'history'));
    }
  }
});

test('interrupted publication retires prior held custody only after the replacement verifies', async t => {
  const f = await fixture(t);
  await historyFixture(f);
  assert.equal((await f.run()).ok, true);
  for (const base of [f.backupRoot, f.offsite]) {
    await fs.cp(path.join(base, DAY), path.join(base, `.backup-previous-${DAY}`), { recursive: true });
  }
  assert.equal((await f.run()).ok, true);
  for (const base of [f.backupRoot, f.offsite]) {
    await absent(path.join(base, `.backup-previous-${DAY}`));
    await verifyAnalyticalHistoryBackup(path.join(base, DAY, 'history'));
  }
});

for (const policy of ['daily-weekly', 'age']) test(`${policy} rotation preserves held history after disable, then removes only redundant custody`, async t => {
  const f = await fixture(t);
  const { history, setting } = await historyFixture(f, policy === 'age' ? null : { daily: 1, weekly: 1 });
  assert.equal((await f.run()).ok, true);
  await setting(null);
  const next = await f.run({ now: () => Date.parse('2026-10-15T04:00:00Z') });
  assert.equal(next.ok, true, next.detail);
  for (const base of [f.backupRoot, f.offsite]) {
    await verifyAnalyticalHistoryBackup(path.join(base, DAY, 'history'));
    await fs.access(path.join(base, '2026-10-15/backup.json'));
  }
  await setting(history.relative);
  const replaced = await f.run({ now: () => Date.parse('2026-11-16T04:00:00Z') });
  assert.equal(replaced.ok, true, replaced.detail);
  for (const base of [f.backupRoot, f.offsite]) {
    await absent(path.join(base, DAY));
    await verifyAnalyticalHistoryBackup(path.join(base, '2026-11-16/history'));
  }
});

test('a smaller published history closure cannot rotate away older held rows', async t => {
  const f = await fixture(t);
  const { history } = await historyFixture(f);
  assert.equal((await f.run()).ok, true);
  await fs.unlink(path.join(history.output, 'generations/00000002.json'));
  const result = await f.run({ now: () => Date.parse('2026-10-15T04:00:00Z') });
  assert.equal(result.ok, true, result.detail);
  await fs.rm(history.output, { recursive: true });
  for (const base of [f.backupRoot, f.offsite]) {
    const retained = path.join(base, DAY, 'history');
    await verifyAnalyticalHistoryBackup(retained);
    assert.deepEqual(await heldRows(retained, await readCurrentGeneration(retained)), history.rows);
    assert.equal((await verifyAnalyticalHistoryBackup(path.join(base, '2026-10-15/history'))).heldFiles.length, 2);
  }
});

test('offsite history byte mismatch preserves the prior handoff and blocks all rotation despite a complete local copy', async t => {
  const f = await fixture(t);
  const { history } = await historyFixture(f);
  assert.equal((await f.run()).ok, true);
  await previousSets(f, ['2026-08-01']);
  const result = await f.run({ fs: { ...fs, cp: async (from, to, ...options) => {
    await fs.cp(from, to, ...options);
    if (path.dirname(to) === f.offsite) await fs.writeFile(path.join(to, 'history', history.files[0].path), 'damaged handoff');
  } } });
  assert.equal(result.backupSet.complete, true, 'Local publication can succeed before the failed handoff');
  assert.equal(result.stages.history.status, 'completed');
  assert.equal(result.stages.offsite.status, 'failed');
  assert.equal(result.stages.retention.status, 'blocked');
  assert.equal(result.ok, false);
  assert.equal(backupRunOutcome(result).outcome, 'failed');
  await verifyAnalyticalHistoryBackup(path.join(f.offsite, DAY, 'history'));
  for (const base of [f.backupRoot, f.offsite]) await fs.access(path.join(base, '2026-08-01/backup.json'));
});

test('a real scratch npm task produces restorable gzip in both sets and removes only fresh SQL', async (t) => {
  const f = await fixture(t);
  const asset = await assetFixture(f);
  const calls = [];
  const result = await f.run({ spawn: (binary, args, options) => {
    if (binary !== 'npm') return f.fakeSpawn(binary, args, options);
    calls.push({ args, options });
    return spawn(binary, args, options);
  } });
  assert.equal(result.ok, true, result.detail);
  assert.equal(result.stages.assets.copied, 1);
  assert.deepEqual(calls[0].args, ['--ignore-scripts', 'run', 'backup:prod', '--', '--skip-confirmation']);
  assert.equal(calls[0].options.cwd, await fs.realpath(asset.repo));
  for (const base of [f.destination, path.join(f.offsite, DAY)]) {
    const sql = gunzipSync(await fs.readFile(path.join(base, 'asset-databases/example.com/new.sql.gz'))).toString();
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(sql);
      assert.equal(db.prepare('SELECT id FROM sample').get().id, 42);
    } finally { db.close(); }
    await absent(path.join(base, 'asset-databases/example.com/new.sql'));
  }
  assert.deepEqual(await fs.readdir(asset.exports), ['manual.sql']);
});

for (const scenario of ['failed', 'empty', 'missing', 'changed-task', 'compression-failed']) {
  test(`asset ${scenario} cannot report success, publish bad SQL, or prune earlier copies`, async (t) => {
    const f = await fixture(t);
    const asset = await assetFixture(f);
    await previousSets(f, ['2026-08-01', '2026-09-07']);
    if (scenario === 'changed-task') await f.write(path.join(asset.repo, 'package.json'), JSON.stringify({
      scripts: { 'backup:prod': 'node unapproved.mjs' },
    }));
    let invoked = 0;
    const result = await f.run({
      fs: { ...fs, open: (file, ...args) => {
        if (scenario === 'compression-failed' && String(file).endsWith('.gz')) throw new Error('Disk full');
        return fs.open(file, ...args);
      } },
      spawn: (binary, args, options) => {
        if (binary !== 'npm') return f.fakeSpawn(binary, args, options);
        invoked += 1;
        const child = new EventEmitter();
        queueMicrotask(async () => {
          if (scenario !== 'missing') await f.write(path.join(options.env.BACKUP_OUTPUT_DIR, 'new.sql'), scenario === 'empty' ? '' : 'SQL');
          child.emit('close', scenario === 'failed' ? 1 : 0, null);
        });
        return child;
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.stages.assets.status, 'failed');
    assert.equal(result.stages.retention.status, 'blocked');
    assert.equal(result.stages.postgres.status, 'completed');
    assert.equal(invoked, scenario === 'changed-task' ? 0 : 1);
    assert.deepEqual(await fs.readdir(asset.exports), ['manual.sql']);
    for (const base of [f.backupRoot, f.offsite]) {
      await absent(path.join(base, DAY, 'asset-databases/example.com'));
      assert.ok((await fs.readdir(base)).includes('2026-08-01'));
    }
  });
}

test('asset exports cannot use symlinks to pull a manual SQL file into the set', async (t) => {
  const f = await fixture(t);
  const asset = await assetFixture(f);
  const result = await f.run({ spawn: (binary, args, options) => {
    if (binary !== 'npm') return f.fakeSpawn(binary, args, options);
    const child = new EventEmitter();
    queueMicrotask(async () => {
      await fs.symlink(path.join(asset.exports, 'manual.sql'), path.join(options.env.BACKUP_OUTPUT_DIR, 'new.sql'));
      child.emit('close', 0, null);
    });
    return child;
  } });
  assert.equal(result.stages.assets.status, 'failed');
  assert.match(result.stages.assets.errors[0].detail, /regular SQL file/);
  assert.equal(await fs.readFile(path.join(asset.exports, 'manual.sql'), 'utf8'), 'keep existing manual exports');
});

test('a failed asset does not skip the next, and a concurrent manual export is untouched', async (t) => {
  const f = await fixture(t);
  const first = await assetFixture(f);
  const second = await assetFixture(f, { asset: 'second.example.com' });
  await f.write(path.join(f.repoRoot, 'config/host-backup.json'), JSON.stringify({ assetBackups: [first.source, second.source] }));
  const result = await f.run({ spawn: (binary, args, options) => {
    if (binary !== 'npm') return f.fakeSpawn(binary, args, options);
    const child = new EventEmitter();
    queueMicrotask(async () => {
      await f.write(path.join(options.cwd, 'backups', 'concurrent.sql'), 'manual export');
      await f.write(path.join(options.env.BACKUP_OUTPUT_DIR, 'new.sql'), 'new SQL with different contents');
      child.emit('close', options.cwd.endsWith('/example.com') ? 1 : 0, null);
    });
    return child;
  } });
  assert.equal(result.ok, false);
  assert.equal(result.stages.assets.expected, 2);
  assert.equal(result.stages.assets.copied, 1);
  assert.equal(await fs.readFile(path.join(first.exports, 'manual.sql'), 'utf8'), 'keep existing manual exports');
  for (const asset of [first, second]) assert.equal(await fs.readFile(path.join(asset.exports, 'concurrent.sql'), 'utf8'), 'manual export');
  assert.deepEqual(result.backupSet, { path: f.destination, complete: false });
  for (const base of [f.destination, path.join(f.offsite, DAY)]) {
    await absent(path.join(base, 'asset-databases/example.com'));
    await fs.access(path.join(base, 'asset-databases/second.example.com'));
  }
});

test('an asset timeout terminates its command and removes partial raw output', async (t) => {
  const f = await fixture(t);
  const asset = await assetFixture(f);
  let killed = false;
  const result = await f.run({ commandTimeoutMs: 30, spawn: (binary, args, options) => {
    if (binary !== 'npm') return f.fakeSpawn(binary, args, options);
    const child = new EventEmitter();
    const created = f.write(path.join(options.env.BACKUP_OUTPUT_DIR, 'partial.sql'), 'unfinished');
    child.kill = (signal) => {
      killed = signal === 'SIGKILL';
      created.then(() => child.emit('close', null, signal));
    };
    return child;
  } });
  assert.equal(killed, true);
  assert.equal(result.stages.assets.status, 'failed');
  assert.match(result.stages.assets.errors[0].detail, /timed out/);
  assert.deepEqual(await fs.readdir(asset.exports), ['manual.sql']);
});

test('daily and weekly rotation applies to all stores in both roots, preserving unrecognized folders', async (t) => {
  const f = await fixture(t);
  await f.write(path.join(f.repoRoot, 'config/host-backup.json'), JSON.stringify({ retention: { daily: 2, weekly: 2 } }));
  await previousSets(f, ['2026-08-31', '2026-09-01', '2026-09-07', '2026-09-08', '2026-09-12', '2026-09-13']);
  await previousSets(f, ['2026-09-11'], false);
  for (const base of [f.backupRoot, f.offsite]) {
    await f.write(path.join(base, '2026-09-06', 'RESTORE.md'), '# NoticeOS backup — 2026-09-06\nCreated by `scripts/host-backup.mjs`\n## Backup set\n- D1: completed; 1/1 copied\n- R2: completed; 1/1 copied\n- Task hub: completed; 1/1 copied\n');
    await f.write(path.join(base, '2026-01-01', 'manual-copy'));
    await f.write(path.join(base, '2026-02-31', 'backup.json'), JSON.stringify({ format: 'noticeos-backup-v1', complete: true }));
    await f.write(path.join(base, 'pre-migration', 'manual-copy'));
  }
  const result = await f.run();
  assert.equal(result.ok, true, result.detail);
  for (const base of [f.backupRoot, f.offsite]) assert.deepEqual((await fs.readdir(base)).sort(), [
    '2026-01-01', '2026-02-31', '2026-09-07', '2026-09-13', DAY, 'pre-migration',
  ]);
});

test('failed handoff blocks rotation of local and offsite older sets', async (t) => {
  const f = await fixture(t);
  await f.write(path.join(f.repoRoot, 'config/host-backup.json'), JSON.stringify({ retention: { daily: 2, weekly: 2 } }));
  await previousSets(f, ['2026-08-01', '2026-08-10', '2026-09-07']);
  const result = await f.run({ fs: { ...fs, cp: async () => { throw new Error('Sync folder unavailable'); } } });
  assert.equal(result.stages.retention.status, 'blocked');
  for (const base of [f.backupRoot, f.offsite]) assert.ok((await fs.readdir(base)).includes('2026-08-01'));
});

for (const kind of ['nested', 'equal', 'symlink', 'custom installation']) test(`an offsite destination inside the ${kind} installation fails and preserves older backups`, async t => {
  const f = await fixture(t);
  const installation = path.join(f.repoRoot, kind === 'custom installation' ? 'custom-installation' : 'installation');
  await fs.mkdir(path.join(installation, 'backup'), { recursive: true });
  if (kind === 'custom installation') f.adapters.env.NOTICEOS_INSTALLATION_DIR = installation;
  let offsite = kind === 'equal' ? installation : path.join(installation, 'backup/offsite');
  if (kind === 'symlink') {
    const alias = path.join(f.syncParent, 'alias');
    await fs.symlink(path.join(installation, 'backup'), alias);
    offsite = path.join(alias, 'offsite');
  }
  delete f.settings.offsiteBackupDir;
  await f.write(path.join(f.repoRoot, 'installation/host-backup.json'), JSON.stringify({ offsiteBackupDir: offsite }));
  await previousSets(f, ['2026-08-01']);
  await f.write(path.join(offsite, '2026-08-01/previous'), 'keep older unsafe handoff');
  await f.write(path.join(offsite, DAY, 'previous'), 'keep current unsafe handoff');
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.equal(result.stages.publication.status, 'completed');
  assert.equal(result.stages.offsite.status, 'failed');
  assert.match(result.stages.offsite.errors[0].detail, /Offsite backup destination must be outside the installation folder/u);
  assert.equal(result.stages.retention.status, 'blocked');
  await fs.access(path.join(f.backupRoot, '2026-08-01/backup.json'));
  await fs.access(path.join(f.offsite, '2026-08-01/backup.json'));
  for (const date of ['2026-08-01', DAY]) assert.match(await fs.readFile(path.join(offsite, date, 'previous'), 'utf8'), /keep/u);
  const report = JSON.parse(await fs.readFile(path.join(f.repoRoot, '.local/backup-report.json'), 'utf8'));
  assert.equal(report.stages.offsite.status, 'failed');
  assert.equal(report.stages.retention.status, 'blocked');
});

test('an external sibling with the installation name as a prefix succeeds and rotates older backups', async t => {
  const f = await fixture(t);
  f.settings.offsiteBackupDir = path.join(f.repoRoot, 'installation-external/backups');
  await fs.mkdir(path.dirname(f.settings.offsiteBackupDir));
  await previousSets(f, ['2026-08-01']);
  const result = await f.run();
  assert.equal(result.ok, true, result.detail);
  assert.equal(result.stages.offsite.status, 'completed');
  assert.equal(result.stages.retention.status, 'completed');
  await fs.access(path.join(f.settings.offsiteBackupDir, DAY, 'backup.json'));
  await absent(path.join(f.backupRoot, '2026-08-01'));
});

test('a missing nested destination is rejected before creating it', async t => {
  const f = await fixture(t);
  const installation = path.join(f.repoRoot, 'installation');
  await fs.mkdir(path.join(installation, 'backup'), { recursive: true });
  f.settings.offsiteBackupDir = `${installation}/backup/../backup/offsite`;
  const result = await f.run();
  assert.equal(result.stages.offsite.status, 'failed');
  assert.match(result.stages.offsite.errors[0].detail, /must be outside the installation folder/u);
  assert.equal(result.stages.retention.status, 'blocked');
  await absent(path.join(installation, 'backup/offsite'));
});

test('separate container mounts do not conceal a destination nested in the host installation', async t => {
  const f = await fixture(t);
  const map = file => path.join(f.repoRoot, 'mounts', file);
  await fs.mkdir(map('/state'), { recursive: true });
  await fs.mkdir(map('/backup-offsite'), { recursive: true });
  const seen = [];
  const io = { realpath: file => {
    assert.ok(file === '/state' || file.startsWith('/backup-offsite'), `never resolve a host path in the worker: ${file}`);
    seen.push(file);
    return fs.realpath(map(file));
  } };
  const env = { NOTICEOS_HOST_FOLDER: '/srv/noticeos', NOTICEOS_HOST_BACKUP_OFFSITE_PARENT: '/srv/noticeos/backup/offsite' };
  const options = { repoRoot: '/state', directory: '/backup-offsite/backups', transport: 'container', env };
  await assert.rejects(assertOffsiteBackupDestination(options, { fs: io }), /must be outside the installation folder/u);
  assert.deepEqual(seen, []);
  env.NOTICEOS_HOST_BACKUP_OFFSITE_PARENT = '/srv/noticeos/../noticeos/backup/offsite';
  await assert.rejects(assertOffsiteBackupDestination(options, { fs: io }), /must be outside the installation folder/u);
  env.NOTICEOS_HOST_BACKUP_OFFSITE_PARENT = '/srv/noticeos-external';
  await assertOffsiteBackupDestination(options, { fs: io });
  assert.ok(seen.includes('/state'));
  await fs.symlink(map('/state'), map('/backup-offsite/backups'));
  await assert.rejects(assertOffsiteBackupDestination(options, { fs: io }), /must be outside the installation folder/u);
  for (const key of Object.keys(env)) {
    await assert.rejects(assertOffsiteBackupDestination({ ...options, env: { ...env, [key]: '' } }, { fs: io }), /requires absolute host installation and offsite parent paths/u);
  }
});

test('rotation includes both earlier generated formats and keeps the week-old complete copy', async (t) => {
  const f = await fixture(t);
  await f.write(path.join(f.repoRoot, 'config/host-backup.json'), JSON.stringify({ retention: { daily: 2, weekly: 2 } }));
  await previousSets(f, ['2026-09-24', '2026-09-28', '2026-09-29']);
  for (const base of [f.backupRoot, f.offsite]) {
    await f.write(path.join(base, '2026-09-01', 'RESTORE.md'), '# ReindexOS backup — 2026-09-01\nWritten by `scripts/os-up.mjs`\n## This run\n- D1: 3/3 database(s)\n- R2: 2/2 database(s) + 7495 blob(s)\n- task hub: 7/7 database(s)\n');
    await f.write(path.join(base, '2026-09-23', 'RESTORE.md'), '# ReindexOS backup — 2026-09-23\nCreated by `scripts/host-backup.mjs`\n## Backup set\n- D1: completed; 3/3 copied\n- R2: completed; 12404/12404 copied\n- Task hub: completed; 7/7 copied\n');
    await f.write(path.join(base, '2026-09-22', 'RESTORE.md'), '# ReindexOS backup — 2026-09-22\nCreated by `scripts/host-backup.mjs`\n## Backup set\n- D1: completed; 3/3 copied\n- R2: failed; 11605/11606 copied\n- Task hub: completed; 7/7 copied\n');
    await f.write(path.join(base, '2026-09-21', 'RESTORE.md'), 'Unrelated manual backup');
  }
  const result = await f.run({ now: () => Date.parse('2026-09-30T04:00:00Z') });
  assert.equal(result.ok, true, result.detail);
  for (const base of [f.backupRoot, f.offsite]) assert.deepEqual((await fs.readdir(base)).sort(), [
    '2026-09-21', '2026-09-23', '2026-09-28', '2026-09-29', '2026-09-30',
  ]);
});

test('count-only history stays until an explicitly complete week-old set exists', async (t) => {
  const f = await fixture(t);
  await f.write(path.join(f.repoRoot, 'config/host-backup.json'), JSON.stringify({ retention: { daily: 2, weekly: 2 } }));
  for (const base of [f.backupRoot, f.offsite]) {
    await f.write(path.join(base, '2026-09-01', 'RESTORE.md'), '# ReindexOS backup — 2026-09-01\nWritten by `scripts/os-up.mjs`\n## This run\n- D1: 3/3 database(s)\n- R2: 2/2 database(s) + 7495 blob(s)\n- task hub: 7/7 database(s)\n');
  }
  assert.equal((await f.run()).ok, true);
  for (const base of [f.backupRoot, f.offsite]) assert.ok((await fs.readdir(base)).includes('2026-09-01'));
  assert.equal((await f.run({ now: () => Date.parse('2026-09-21T04:00:00Z') })).ok, true);
  for (const base of [f.backupRoot, f.offsite]) assert.deepEqual((await fs.readdir(base)).sort(), [DAY, '2026-09-21']);
});

test('invalid retention fails closed rather than falling back to destructive age pruning', async (t) => {
  const f = await fixture(t);
  await f.write(path.join(f.repoRoot, 'config/host-backup.json'), JSON.stringify({ retention: { daily: 0, weekly: 2 } }));
  await previousSets(f, ['2026-08-01']);
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.equal(result.stages.retention.status, 'failed');
  for (const base of [f.backupRoot, f.offsite]) assert.ok((await fs.readdir(base)).includes('2026-08-01'));
});

/** Real sqlite3 for SQLite snapshots; the controlled fake for task-hub commands. */
function realSqlite(f) {
  return (binary, args, options) =>
    binary === 'sqlite3' ? spawn(binary, args, options) : f.fakeSpawn(binary, args, options);
}

async function recordedRun(f, adapters) {
  const file = path.join(f.repoRoot, 'job-runs.jsonl');
  const trace = createWorkflowRecorder({ now: () => NOW });
  const result = await runJobLane('backup', () => trace.run('execute', () => f.run(adapters)), backupRunOutcome, {
    file, now: () => NOW, emit: () => {}, ship: async () => {},
  });
  const record = JSON.parse((await fs.readFile(file, 'utf8')).trim());
  const output = trace.steps[0].output;
  assert.ok(isWorkflowStepOutput(output));
  assert.equal(output.items.length, Object.keys(result.stages).length);
  for (const [id, stage] of Object.entries(result.stages)) {
    const item = output.items.find((entry) => entry.label === id);
    assert.equal(item.state, stage.status === 'completed' ? 'succeeded'
      : stage.status === 'not_configured' ? 'skipped' : 'failed');
    const attempted = item.fields.find((field) => field.key === 'attempted');
    if (stage.expected === null) assert.equal(attempted, undefined);
    else assert.equal(attempted.value, stage.expected);
  }
  return { result, record, output };
}

test('a backup refusal records the first safe cause without writing private diagnostics to job or workflow evidence', async t => {
  const f = await fixture(t);
  const cloudflareD1 = createCloudflareD1BackupClient({ repoRoot: f.repoRoot, env: {},
    readBootstrap: () => ({ OPERATOR_TOKEN: 'synthetic' }),
    fetchImpl: async () => new Response('synthetic private response text', { status: 404 }) });
  const { result, record, output } = await recordedRun(f, { cloudflareD1 });
  const failure = { stage: 'assets', cause: 'd1_http_404' };
  assert.equal(result.ok, false);
  assert.deepEqual({ stage: result.stage, cause: result.cause }, failure);
  assert.equal(jobRunPostBody([record]).runs[0].detail, 'backup-copy:partial-both · backup-failure:assets:d1_http_404');
  assert.doesNotMatch(JSON.stringify({ record, output }), /synthetic private response text/u);
});

test('a refused export records Cloudflare\'s status and code on the job record', async t => {
  const f = await fixture(t);
  const accountId = 'a'.repeat(32), databaseId = '11111111-1111-4111-8111-111111111111';
  const selection = { version: 1, accountId, targets: [{ databaseId, asset: 'example.com' }] };
  const failed = { version: 1, accountId, databaseId, asset: 'example.com', runId: randomUUID(), startedAt: '2026-09-09T04:00:01.000Z',
    finishedAt: '2026-09-09T04:00:02.000Z', state: 'failed', bytes: null, sha256: null, failure: 'access_denied' };
  const cloudflareD1 = createCloudflareD1BackupClient({ repoRoot: f.repoRoot, env: {},
    readBootstrap: () => ({ OPERATOR_TOKEN: 'synthetic' }),
    fetchImpl: async (_url, init) => init.method === 'GET'
      ? Response.json({ accountId, accountMismatch: false, selection, receipts: [] })
      : Response.json(failed, { headers: { [D1_PROVIDER_STATUS_HEADER]: '403', [D1_PROVIDER_CODE_HEADER]: '10000' } }) });
  const { result, record } = await recordedRun(f, { cloudflareD1 });
  assert.deepEqual({ stage: result.stage, cause: result.cause, provider: result.provider },
    { stage: 'assets', cause: 'd1_access_denied', provider: { status: 403, code: 10000 } });
  assert.equal(jobRunPostBody([record]).runs[0].detail, 'backup-copy:partial-both · backup-failure:assets:d1_access_denied:403:10000');
});

test('a failed run from a worker that names no cause records the failed part from its own evidence', () => {
  const backup = { version: 1, startedAt: '2026-09-09T04:00:00.000Z', finishedAt: '2026-09-09T04:00:25.000Z', complete: false,
    local: { path: null, context: 'backup-worker', status: 'blocked' }, offsite: { path: null, context: 'backup-worker', status: 'blocked' },
    parts: ['postgres', 'r2', 'taskHub', 'assets', 'history', 'recovery'].map(id => ({ id, status: id === 'assets' ? 'failed' : 'completed',
      copied: id === 'assets' ? 0 : 1, expected: 1, targets: [], totalTargets: 0 })) };
  assert.deepEqual(backupRunOutcome({ ok: false, detail: 'Asset databases: failed.', backup }), { outcome: 'failed', detail: 'backup-failure:assets:stage_failed' });
  assert.deepEqual(backupRunOutcome({ ok: false, detail: 'Asset databases: failed.' }), { outcome: 'failed', detail: null });
  assert.deepEqual(backupRunOutcome({ ok: false, stage: 'assets', cause: 'd1_access_denied', provider: { status: 'private' }, backup }),
    { outcome: 'failed', detail: 'backup-failure:assets:d1_access_denied' });
});

test('a complete operation copies all physical stores, instructions and handoff, and records success', async (t) => {
  const f = await fixture(t);
  const { result, record } = await recordedRun(f);
  assert.equal(result.ok, true);
  assert.equal(record.outcome, 'ran');
  assert.deepEqual(result.backupSet, { path: f.destination, complete: true });
  assert.equal(result.stages.postgres.copied, 1);
  assert.equal(result.stages.r2.copied, 2);
  // With no task service connected the set records that it has no tasks.
  assert.equal(result.stages.taskHub.status, 'not_configured');
  // The R2 store is a folder in the local set and one file in the offsite copy.
  // Each restores to the same files, and each record matches what its set holds.
  const offsite = path.join(f.offsite, DAY);
  const { list, ...local } = JSON.parse(await fs.readFile(path.join(f.destination, 'backup.json'), 'utf8')).reportFiles;
  assert.deepEqual(local, { folder: 'report-files', files: 2, bytes: 'raw archive'.length + 'R2 metadata'.length });
  const archive = await fs.readFile(path.join(offsite, 'report-files.tar.gz'));
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(offsite, 'backup.json'), 'utf8')).reportFiles,
    { archive: 'report-files.tar.gz', files: 2, bytes: archive.length, sha256: createHash('sha256').update(archive).digest('hex'), list });
  await absent(path.join(f.destination, 'report-files.tar.gz'));
  await absent(path.join(offsite, 'report-files'));
  for (const set of [f.destination, offsite]) {
    const stored = await restoredFiles(t, set);
    assert.deepEqual((await fs.readdir(stored, { recursive: true })).sort(), ['blobs', 'blobs/archive', 'metadata.sqlite']);
    assert.equal(await fs.readFile(path.join(stored, 'blobs/archive'), 'utf8'), 'raw archive');
    assert.equal(await fs.readFile(path.join(stored, 'metadata.sqlite'), 'utf8'), 'R2 metadata');
  }
  assert.equal((await fs.stat(path.join(f.destination, 'noticeos-database.dump'))).mode & 0o777, 0o600);
  await absent(path.join(f.destination, 'central.sqlite'));
  const readme = await fs.readFile(path.join(f.destination, 'RESTORE.md'), 'utf8');
  assert.match(readme, /# NoticeOS backup — 2026-09-14/);
  assert.match(readme, /Postgres: completed; 1\/1 copied/);
  assert.match(readme, /pruned after 30 days/);
  assert.match(readme, /Never restore over a RUNNING system/);
  assert.match(readme, /No tasks: no task service was connected/);
  assert.match(readme, /does not establish restore verification/);
  assert.match(readme, /does not establish completed remote synchronization/);
  assert.equal(await fs.readFile(path.join(f.offsite, DAY, 'RESTORE.md'), 'utf8'), readme);
  assert.equal((await fs.stat(path.join(f.offsite, DAY, 'noticeos-database.dump'))).mode & 0o777, 0o600);
  assert.deepEqual(await fs.readdir(f.backupRoot), [DAY]);
  assert.deepEqual(await fs.readdir(f.offsite), [DAY]);
});

async function ntasksExport(f, tables = { projects: [{ id: 'p1' }], tasks: [{ id: 'ex-1' }, { id: 'ex-2' }], write_receipts: [] }) {
  const file = path.join(f.repoRoot, 'export', 'backup.json');
  await f.write(file, JSON.stringify({ format: 'ntasks-backup-v1', takenAt: '2026-11-07T03:59:00.000Z', migrations: ['0001_tasks.sql'], tables }));
  await fs.chmod(file, 0o600);
  return file;
}

{
  test('while tasks live in Ntasks the set keeps Ntasks\'s export with its rows', async (t) => {
    const f = await fixture(t);
    const tasksExport = await ntasksExport(f);
    const result = await runBackup({ ...f.settings, taskHub: 'ntasks', tasksExport }, f.adapters);
    assert.equal(result.ok, true, result.detail);
    assert.equal(result.backupSet.complete, true);
    const kept = path.join(f.destination, 'ntasks-tasks.json');
    assert.equal(await fs.readFile(kept, 'utf8'), await fs.readFile(tasksExport, 'utf8'));
    assert.equal((await fs.stat(kept)).mode & 0o777, 0o600);
    assert.deepEqual({ ...result.stages.taskHub, errors: undefined }, { status: 'completed', expected: 1, copied: 1, failureCount: 0, errors: undefined,
      targets: ['ntasks'], format: 'ntasks-backup-v1', takenAt: '2026-11-07T03:59:00.000Z', rows: { projects: 1, tasks: 2, write_receipts: 0 } });
    const report = JSON.parse(await fs.readFile(path.join(f.repoRoot, '.local/backup-report.json'), 'utf8'));
    assert.deepEqual(report.stages.taskHub.rows, { projects: 1, tasks: 2, write_receipts: 0 });
    const restore = await fs.readFile(path.join(f.destination, 'RESTORE.md'), 'utf8');
    assert.match(restore, /Task hub: completed; 1\/1 copied; rows: projects 1, tasks 2, write_receipts 0/u);
    assert.match(restore, /`ntasks-tasks\.json`: every row of the Ntasks task store/u);
    assert.match(restore, /ntasks-backup-v1/u);
    assert.match(restore, /Task hub: in an Ntasks checkout .*\n.*restore --from <this-dir>\/ntasks-tasks\.json/u);
  });
}

test('while tasks live in Ntasks a backup with no export, or a damaged one, is incomplete on its Task hub', async (t) => {
  for (const damage of ['none', 'unreadable', 'other format']) {
    const f = await fixture(t);
    const tasksExport = damage === 'none' ? undefined : await ntasksExport(f);
    if (damage === 'unreadable') await fs.chmod(tasksExport, 0o644);
    if (damage === 'other format') await f.write(tasksExport, JSON.stringify({ format: 'other' }));
    const result = await runBackup({ ...f.settings, taskHub: 'ntasks', ...(tasksExport ? { tasksExport } : { tasksExportError: 'Ntasks did not answer (network)' }) }, f.adapters);
    assert.equal(result.ok, false, damage);
    assert.equal(result.stages.taskHub.status, 'failed', damage);
    assert.equal(result.backupSet.complete, false, damage);
    assert.match(result.detail, /Task hub: failed/u, damage);
    if (damage === 'none') assert.match(result.stages.taskHub.errors[0].detail, /Ntasks did not answer/u);
    await absent(path.join(f.destination, 'ntasks-tasks.json'));
  }
});

test('a later set adds only the report files that are new, and restores alone after the earlier set is gone', async (t) => {
  const f = await fixture(t);
  for (const name of ['one', 'two', 'three']) await f.write(path.join(f.r2, 'blobs', name), randomBytes(1 << 20));
  assert.equal((await f.run(at('04:00:00'))).ok, true);
  const before = diskKB(f.backupRoot);
  await f.write(path.join(f.r2, 'blobs/new'), randomBytes(256 << 10));
  await f.write(path.join(f.r2, 'metadata.sqlite'), 'R2 metadata with the new file');
  const result = await f.run(at('04:00:00', '2026-09-15'));
  assert.equal(result.ok, true, result.detail);
  const later = path.join(f.backupRoot, '2026-09-15');
  const added = diskKB(f.backupRoot) - before;
  assert.ok(added >= 256 && added < 512, `${added} KB for a new file of 256 KB beside 3 MB of unchanged ones`);

  const live = await contents(f.r2);
  delete live['metadata.sqlite-shm'];
  await fs.rm(f.destination, { recursive: true });
  for (const set of [later, path.join(f.offsite, '2026-09-15')]) assert.deepEqual(await contents(await restoredFiles(t, set)), live);
  // The offsite copy never needs another set: the store is one file in it.
  assert.deepEqual((await fs.readdir(path.join(f.offsite, '2026-09-15'))).sort(),
    ['RESTORE.md', 'backup.json', 'noticeos-database.dump', 'report-files.sha256', 'report-files.tar.gz']);

  await fs.rm(path.join(later, 'report-files/blobs/two'));
  await assert.rejects(restoredFiles(t, later), /blobs\/two: FAILED open or read/u);
});

test('rotation that removes the set a file arrived in keeps the file in the later sets', async (t) => {
  const f = await fixture(t);
  await setRetention(f, { daily: 1, weekly: 1 });
  for (const day of [DAY, '2026-09-15', '2026-09-16']) {
    await f.write(path.join(f.r2, 'blobs', day), `arrived on ${day}`);
    assert.equal((await f.run(at('04:00:00', day))).ok, true);
  }
  assert.deepEqual((await fs.readdir(f.backupRoot)).sort(), [DAY, '2026-09-16']);
  const restored = await restoredFiles(t, path.join(f.backupRoot, '2026-09-16'));
  assert.deepEqual((await fs.readdir(path.join(restored, 'blobs'))).sort(), [DAY, '2026-09-15', '2026-09-16', 'archive']);
  assert.equal(await fs.readFile(path.join(restored, 'blobs/2026-09-15'), 'utf8'), 'arrived on 2026-09-15');
});

test('a report file damaged in the earlier set, or one that cannot be linked, is copied again from the store', async (t) => {
  for (const [problem, overrides] of [['damaged', {}],
    ['no hard links', { fs: { ...fs, link: async () => { throw Object.assign(new Error('Not supported'), { code: 'EPERM' }); } } }]]) {
    const f = await fixture(t);
    assert.equal((await f.run(at('04:00:00'))).ok, true);
    if (problem === 'damaged') await fs.writeFile(path.join(f.destination, 'report-files/blobs/archive'), 'raw damaged');
    const result = await f.run({ ...at('04:00:00', '2026-09-15'), ...overrides });
    assert.equal(result.ok, true, result.detail);
    const restored = await restoredFiles(t, path.join(f.backupRoot, '2026-09-15'));
    assert.equal(await fs.readFile(path.join(restored, 'blobs/archive'), 'utf8'), 'raw archive', problem);
  }
});

for (const store of ['postgres', 'r2']) {
  test(`${store} inventory unavailable records failure and still copies other stores`, async (t) => {
    const f = await fixture(t);
    await fs.rm(f[store], { recursive: true });
    const { result, record } = await recordedRun(f);
    assert.equal(result.ok, false);
    assert.equal(record.outcome, 'failed');
    assert.equal(result.stages[store].status, 'failed');
    assert.equal(result.stages[store].expected, store === 'postgres' ? 1 : null);
    for (const other of ['postgres', 'r2'].filter((key) => key !== store)) {
      assert.equal(result.stages[other].status, 'completed');
    }
    assert.deepEqual(result.backupSet, { path: f.destination, complete: false });
    assert.equal(result.stages.offsite.status, 'completed');
    assert.equal(result.stages.retention.status, 'blocked');
    for (const base of [f.destination, path.join(f.offsite, DAY)]) {
      await fs.access(path.join(base, store === 'postgres' ? 'report-files.sha256' : 'noticeos-database.dump'));
      const manifest = JSON.parse(await fs.readFile(path.join(base, 'backup.json')));
      assert.deepEqual(manifest.failed, [store]);
      assert.equal(manifest.complete, false);
    }
  });
}

test('a failed Postgres copy is removed before publishing the other stores', async (t) => {
  const f = await fixture(t);
  f.control.fail = ({ binary }) => binary === 'docker';
  const { result, record } = await recordedRun(f);
  assert.equal(record.outcome, 'failed');
  assert.equal(result.stages.postgres.copied, 0);
  assert.equal(result.stages.postgres.expected, 1);
  assert.deepEqual(result.backupSet, { path: f.destination, complete: false });
  await absent(path.join(f.destination, 'noticeos-database.dump'));
  await fs.access(path.join(f.destination, 'report-files.sha256'));
});

test('a partial R2 blob copy is counted, removed and reported through the job record', async (t) => {
  const f = await fixture(t);
  const { result, record } = await recordedRun(f, { fs: { ...fs, copyFile: async (source, output) => {
    await fs.copyFile(source, output);
    throw new Error('Interrupted blob copy');
  } } });
  assert.equal(result.stages.r2.copied, 1);
  assert.equal(result.stages.r2.expected, 2);
  assert.equal(result.stages.r2.status, 'failed');
  assert.equal(result.stages.taskHub.status, 'not_configured');
  assert.equal(record.outcome, 'failed');
  assert.equal(record.detail, 'backup-copy:partial-both · backup-failure:r2:stage_failed');
  await fs.access(path.join(f.destination, 'noticeos-database.dump'));
  await absent(path.join(f.destination, 'report-files'));
  await absent(path.join(f.destination, 'report-files.sha256'));
});

test('R2 metadata failure is a failed run even when every blob copies', async (t) => {
  const f = await fixture(t);
  f.control.fail = ({ source }) => source?.endsWith('metadata.sqlite');
  const { result, record } = await recordedRun(f);
  assert.equal(record.outcome, 'failed');
  assert.equal(result.stages.r2.copied, 1);
  await fs.access(path.join(f.destination, 'noticeos-database.dump'));
  await absent(path.join(f.destination, 'report-files'));
  await absent(path.join(f.destination, 'report-files.sha256'));
});

test('a missing Postgres inventory fails; a readable empty R2 store is a valid empty store', async (t) => {
  const f = await fixture(t);
  await fs.rm(f.profileFile);
  await fs.rm(f.r2, { recursive: true });
  await fs.mkdir(f.r2);
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.equal(result.stages.postgres.status, 'failed');
  assert.equal(result.stages.r2.status, 'completed');
  assert.equal(result.stages.r2.expected, 0);
});

test('a handoff fails and publishes no offsite set when a report file of the set was changed or removed before it was packed', async (t) => {
  for (const damage of [file => fs.writeFile(file, 'raw changed'), file => fs.rm(file)]) {
    const f = await fixture(t);
    const result = await f.run({ fs: { ...fs, cp: async (source, target, options) => {
      await fs.cp(source, target, options);
      await damage(path.join(source, 'report-files/blobs/archive'));
    } } });
    assert.equal(result.ok, false);
    assert.equal(result.stages.offsite.status, 'failed');
    assert.deepEqual(result.backupSet, { path: f.destination, complete: true });
    await absent(path.join(f.offsite, DAY));
  }
});

test('an unconfigured offsite handoff is explicit and optional', async (t) => {
  const f = await fixture(t);
  f.settings.offsiteBackupDir = null;
  const result = await f.run();
  assert.equal(result.ok, true);
  assert.equal(result.stages.offsite.status, 'not_configured');
  await absent(f.offsite);
});

// The offsite folder is THIS host's setting, read from its
// installation's host-backup.json at each run — never a path written into the
// runner. The runner passes no folder; these runs do the same.
test("the offsite folder is read from the installation's host-backup.json, in the real file shape", async (t) => {
  const f = await fixture(t);
  delete f.settings.offsiteBackupDir;
  // The product default names no folder; the installation's own copy wins.
  await f.write(path.join(f.repoRoot, 'config/host-backup.json'), JSON.stringify({ offsiteBackupDir: null }, null, 2));
  await f.write(
    path.join(f.repoRoot, 'installation/host-backup.json'),
    `${JSON.stringify({ offsiteBackupDir: f.offsite }, null, 2)}\n`,
  );
  assert.equal(hostBackupFile(f.repoRoot), path.join(f.repoRoot, 'installation', 'host-backup.json'));
  assert.equal(await readOffsiteBackupDir({ repoRoot: f.repoRoot }), f.offsite);
  const { result, record } = await recordedRun(f);
  assert.equal(result.ok, true);
  assert.equal(record.outcome, 'ran');
  assert.equal(result.stages.offsite.status, 'completed');
  assert.equal(
    await fs.readFile(path.join(f.offsite, DAY, 'RESTORE.md'), 'utf8'),
    await fs.readFile(path.join(f.destination, 'RESTORE.md'), 'utf8'),
  );
});

test("a fresh clone's default takes no offsite copy, and says so", async (t) => {
  const f = await fixture(t);
  delete f.settings.offsiteBackupDir;
  await f.write(path.join(f.repoRoot, 'config/host-backup.json'), JSON.stringify({ offsiteBackupDir: null }, null, 2));
  assert.equal(hostBackupFile(f.repoRoot), path.join(f.repoRoot, 'config', 'host-backup.json'));
  const result = await f.run();
  assert.equal(result.ok, true);
  assert.equal(result.stages.offsite.status, 'not_configured');
  assert.match(result.detail, /Offsite handoff: not_configured/);
  await absent(f.offsite);
  // No file at all reads the same as the default.
  await fs.rm(path.join(f.repoRoot, 'config/host-backup.json'));
  assert.equal(await readOffsiteBackupDir({ repoRoot: f.repoRoot }), null);
});

test('an unreadable host-backup.json fails the handoff by name while local stores are still snapshotted', async (t) => {
  for (const [contents, why] of [
    ['{ "offsiteBackupDir": ', /installation\/host-backup\.json is not valid JSON/],
    [JSON.stringify({ offsiteBackupDir: 'Backups/relative' }), /offsiteBackupDir must be an absolute folder path/],
    [JSON.stringify({ offsiteBackupDir: 42 }), /offsiteBackupDir must be an absolute folder path/],
  ]) {
    const f = await fixture(t);
    delete f.settings.offsiteBackupDir;
    await f.write(path.join(f.repoRoot, 'installation/host-backup.json'), contents);
    const { result, record } = await recordedRun(f);
    assert.equal(result.stages.postgres.status, 'completed');
    assert.equal(result.stages.r2.status, 'completed');
    assert.equal(result.backupSet.path, f.destination);
    assert.equal(result.backupSet.complete, result.stages.assets.status !== 'failed');
    assert.equal(result.stages.offsite.status, 'failed');
    assert.match(result.stages.offsite.errors[0].detail, why);
    assert.equal(result.ok, false);
    assert.equal(record.outcome, 'failed');
    assert.match(result.detail, /Offsite handoff: failed/);
    await absent(f.offsite);
  }
});

test('a missing configured sync parent fails the recorded run without creating a phantom tree', async (t) => {
  const f = await fixture(t);
  await fs.rm(f.syncParent, { recursive: true });
  const { result, record } = await recordedRun(f);
  assert.equal(result.backupSet.complete, true);
  assert.equal(result.stages.offsite.status, 'failed');
  assert.equal(record.outcome, 'failed');
  await absent(f.syncParent);
});

test('an interrupted offsite copy preserves the previous handoff and removes partial staging', async (t) => {
  const f = await fixture(t);
  await f.write(path.join(f.offsite, DAY, 'previous'), 'previous handoff');
  const { result, record } = await recordedRun(f, { fs: { ...fs, cp: async (source, output) => {
    await fs.copyFile(path.join(source, 'noticeos-database.dump'), path.join(output, 'partial'));
    throw new Error('Interrupted handoff');
  } } });
  assert.equal(record.outcome, 'failed');
  assert.equal(result.stages.offsite.status, 'failed');
  assert.equal(await fs.readFile(path.join(f.offsite, DAY, 'previous'), 'utf8'), 'previous handoff');
  assert.deepEqual(await fs.readdir(f.offsite), [DAY]);
});

test('a failed same-day rerun retains both completed sets and cannot prune the last good copy', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.run()).ok, true);
  const before = await fs.readFile(path.join(f.destination, 'RESTORE.md'));
  await f.write(path.join(f.destination, 'previous'), 'last completed set');
  await f.write(path.join(f.backupRoot, '2026-08-01', 'last-good'));
  await fs.rm(f.r2, { recursive: true });
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.equal(result.backupSet.complete, false);
  assert.ok(isBackupRetry(path.basename(result.backupSet.path)));
  await fs.access(path.join(result.backupSet.path, 'noticeos-database.dump'));
  await absent(path.join(result.backupSet.path, 'report-files.sha256'));
  assert.equal(result.stages.retention.status, 'blocked');
  assert.equal(await fs.readFile(path.join(f.destination, 'previous'), 'utf8'), 'last completed set');
  for (const base of [f.destination, path.join(f.offsite, DAY)]) {
    assert.deepEqual(await fs.readFile(path.join(base, 'RESTORE.md')), before);
    await fs.access(path.join(base, 'report-files.sha256'));
  }
  await fs.access(path.join(f.backupRoot, '2026-08-01', 'last-good'));
});

test('a complete backup keeps the complete sets taken earlier that day, on both disks', async (t) => {
  const f = await fixture(t);
  await setRetention(f, { daily: 2, weekly: 1 });
  const folders = [DAY, `${DAY}-140900`, `${DAY}-191300`];
  for (const [index, time] of ['04:00:00', '14:09:00', '19:13:00'].entries()) {
    await f.write(path.join(f.r2, 'blobs/archive'), `archive at ${time}`);
    const result = await f.run(at(time));
    assert.equal(result.ok, true, result.detail);
    assert.equal(result.backupSet.path, path.join(f.backupRoot, folders[index]));
    assert.equal(result.backup.local.path, path.join(f.backupRoot, folders[index]));
    assert.equal(result.backup.offsite.path, path.join(f.offsite, folders[index]));
  }
  for (const base of [f.backupRoot, f.offsite]) {
    assert.deepEqual((await fs.readdir(base)).sort(), folders);
    for (const [index, time] of ['04:00:00', '14:09:00', '19:13:00'].entries()) {
      const set = path.join(base, folders[index]);
      const manifest = JSON.parse(await fs.readFile(path.join(set, 'backup.json'), 'utf8'));
      assert.deepEqual([manifest.complete, manifest.startedAt], [true, `${DAY}T${time}.000Z`]);
      assert.equal(await fs.readFile(path.join(await restoredFiles(t, set), 'blobs/archive'), 'utf8'), `archive at ${time}`);
    }
  }
});

test('days with several complete sets rotate as days, and the number of sets on disk stays bounded', async (t) => {
  const f = await fixture(t);
  const retention = { daily: 2, weekly: 1 };
  await setRetention(f, retention);
  let days = [];
  for (let index = 0; index < 11; index += 1) {
    const day = new Date(NOW + index * 86_400_000).toISOString().slice(0, 10);
    days = [...retainedBackupDates([...days, day], retention)].sort();
    for (const time of ['04:00:00', '09:00:00', '14:00:00', '19:00:00', '23:00:00']) {
      const result = await f.run(at(time, day));
      assert.equal(result.ok, true, result.detail);
      for (const base of [f.backupRoot, f.offsite]) {
        const sets = (await fs.readdir(base)).sort();
        assert.deepEqual([...new Set(sets.map(name => name.slice(0, 10)))], days, 'the same days stay as with one set a day');
        assert.ok(sets.length <= 3 * retention.daily + retention.weekly, sets.join());
        assert.equal(sets.at(-1), path.basename(result.backupSet.path), 'the newest set sorts last');
      }
    }
    const last = ['140000', '190000', '230000'].map(time => `${day}-${time}`);
    for (const base of [f.backupRoot, f.offsite]) assert.deepEqual((await fs.readdir(base)).sort().slice(-3), last);
  }
  // Older than the daily sets, a day keeps the one set that same-day replacement left.
  for (const base of [f.backupRoot, f.offsite]) {
    assert.deepEqual((await fs.readdir(base)).filter(name => name.startsWith(days[0])), [`${days[0]}-230000`]);
  }
});

test('the age policy removes every set of an expired day', async (t) => {
  const f = await fixture(t);
  for (const time of ['04:00:00', '14:09:00']) assert.equal((await f.run(at(time))).ok, true);
  assert.equal((await f.run(at('04:00:00', '2026-10-13'))).ok, true);
  for (const base of [f.backupRoot, f.offsite]) assert.deepEqual((await fs.readdir(base)).sort(), [DAY, `${DAY}-140900`, '2026-10-13']);
  assert.equal((await f.run(at('04:00:00', '2026-10-14'))).ok, true);
  for (const base of [f.backupRoot, f.offsite]) assert.deepEqual((await fs.readdir(base)).sort(), ['2026-10-13', '2026-10-14']);
});

test('repeated runs whose handoff fails keep a bounded number of local sets and every offsite one', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.run(at('04:00:00'))).ok, true);
  await previousSets(f, ['2026-08-01']);
  for (const time of ['14:00:00', '14:10:00', '14:20:00', '14:30:00']) {
    const result = await f.run({ ...at(time), fs: { ...fs, cp: async () => { throw new Error('Sync folder unavailable'); } } });
    assert.equal(result.stages.offsite.status, 'failed');
    assert.equal(result.backupSet.complete, true);
  }
  assert.deepEqual((await fs.readdir(f.backupRoot)).sort(), ['2026-08-01', `${DAY}-141000`, `${DAY}-142000`, `${DAY}-143000`]);
  assert.deepEqual((await fs.readdir(f.offsite)).sort(), ['2026-08-01', DAY]);
});

test('a set made after the clock went back is named, kept and rotated as the newest of its day', async (t) => {
  const f = await fixture(t);
  for (const time of ['04:00:00', '14:00:00', '16:00:00', '16:00:00', '13:00:00']) {
    const result = await f.run(at(time));
    assert.equal(result.ok, true, result.detail);
  }
  for (const base of [f.backupRoot, f.offsite]) {
    assert.deepEqual((await fs.readdir(base)).sort(), ['160000', '160001', '160002'].map(time => `${DAY}-${time}`));
    const { startedAt } = JSON.parse(await fs.readFile(path.join(base, `${DAY}-160002`, 'backup.json'), 'utf8'));
    assert.equal(startedAt, `${DAY}T13:00:00.000Z`, 'the set still records when it started');
  }
});

test('the offsite copy is named after the sets of its own folder when the local one lacks one', async (t) => {
  const f = await fixture(t);
  for (const time of ['04:00:00', '14:00:00', '14:00:01']) assert.equal((await f.run(at(time))).ok, true);
  const before = await fs.readFile(path.join(f.offsite, `${DAY}-140001`, 'backup.json'), 'utf8');
  await fs.rm(path.join(f.backupRoot, `${DAY}-140001`), { recursive: true });
  const result = await f.run(at('14:00:00'));
  assert.equal(result.ok, true, result.detail);
  assert.equal(result.backup.local.path, path.join(f.backupRoot, `${DAY}-140001`));
  assert.equal(result.backup.offsite.path, path.join(f.offsite, `${DAY}-140002`));
  assert.equal(await fs.readFile(path.join(f.offsite, `${DAY}-140001`, 'backup.json'), 'utf8'), before);
});

test('a complete rerun replaces an incomplete set of that day without stale files', async (t) => {
  const f = await fixture(t);
  f.control.fail = ({ binary }) => binary === 'docker';
  assert.equal((await f.run()).backupSet.path, f.destination);
  for (const base of [f.destination, path.join(f.offsite, DAY)]) await f.write(path.join(base, 'stale'));
  f.control.fail = () => false;
  assert.equal((await f.run(at('14:09:00'))).ok, true);
  for (const base of [f.backupRoot, f.offsite]) {
    assert.deepEqual(await fs.readdir(base), [DAY]);
    await absent(path.join(base, DAY, 'stale'));
    await fs.access(path.join(base, DAY, 'noticeos-database.dump'));
  }
});

test('a complete run never replaces an earlier complete offsite set whose local copy is missing', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.run(at('04:00:00'))).ok, true);
  const before = await fs.readFile(path.join(f.offsite, DAY, 'backup.json'), 'utf8');
  await fs.rm(f.destination, { recursive: true });
  const result = await f.run(at('14:09:00'));
  assert.equal(result.ok, true, result.detail);
  assert.equal(result.backup.offsite.path, path.join(f.offsite, `${DAY}-140900`));
  assert.deepEqual((await fs.readdir(f.offsite)).sort(), [DAY, `${DAY}-140900`]);
  assert.equal(await fs.readFile(path.join(f.offsite, DAY, 'backup.json'), 'utf8'), before);
});

test('a folder of that day that this backup did not write is left in place', async (t) => {
  const f = await fixture(t);
  await f.write(path.join(f.destination, 'manual-copy'), 'kept by hand');
  const result = await f.run(at('14:09:00'));
  assert.equal(result.ok, true, result.detail);
  assert.equal(path.basename(result.backupSet.path), `${DAY}-140900`);
  assert.equal(await fs.readFile(path.join(f.destination, 'manual-copy'), 'utf8'), 'kept by hand');
});

test('an incomplete rerun preserves a complete offsite copy even when the local copy is missing', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.run()).ok, true);
  await fs.rm(f.destination, { recursive: true });
  await fs.rm(f.r2, { recursive: true });
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.equal(result.backupSet.complete, false);
  assert.equal(result.stages.offsite.status, 'completed');
  assert.equal(result.stages.retention.status, 'blocked');
  const { locations } = JSON.parse(await fs.readFile(path.join(f.repoRoot, '.local/backup-report.json')));
  assert.equal(locations.local.path, f.destination);
  assert.equal(path.dirname(locations.offsite.path), f.offsite);
  assert.ok(isBackupRetry(path.basename(locations.offsite.path)));
  await fs.access(path.join(locations.offsite.path, 'noticeos-database.dump'));
  assert.match(await fs.readFile(path.join(f.offsite, DAY, 'RESTORE.md'), 'utf8'), /R2: completed/);
});

test('an overlapping run cannot copy, prune or hand off another run\'s set', async (t) => {
  const f = await fixture(t);
  let release, entered;
  const blocked = new Promise((resolve) => { release = resolve; });
  const copying = new Promise((resolve) => { entered = resolve; });
  const first = f.run({ fs: { ...fs, cp: async (source, output, options) => {
    entered();
    await blocked;
    return fs.cp(source, output, options);
  } } });
  await copying;
  try {
    const calls = f.calls.length;
    const second = await f.run();
    assert.equal(second.ok, false);
    assert.equal(second.stages.preparation.status, 'failed');
    assert.match(second.detail, /Another backup holds the host claim/);
    assert.equal(second.stages.retention.status, 'blocked');
    assert.equal(second.stages.offsite.status, 'blocked');
    assert.equal(f.calls.length, calls);
  } finally { release(); }
  assert.equal((await first).ok, true);
  assert.deepEqual(await fs.readdir(f.backupRoot), [DAY]);
});

test('a run recovers a claim left by an exited process', async (t) => {
  const f = await fixture(t);
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await new Promise((resolve, reject) => {
    child.once('close', resolve);
    child.once('error', reject);
  });
  const abandoned = path.join(f.backupRoot, `.backup-claim-${child.pid}-abandoned`);
  await fs.mkdir(abandoned, { recursive: true });
  await fs.writeFile(path.join(abandoned, 'owner.json'), JSON.stringify({ format: 'noticeos-backup-claim-v1', namespace: f.adapters.claimNamespace, pid: child.pid }), { mode: 0o600 });
  assert.equal((await f.run()).ok, true);
  await absent(abandoned);
});

test('a live claim from another process blocks manual-versus-runner overlap', async (t) => {
  const f = await fixture(t);
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
  const exited = new Promise((resolve, reject) => {
    child.once('close', resolve);
    child.once('error', reject);
  });
  const active = path.join(f.backupRoot, `.backup-claim-${child.pid}-active`);
  await fs.mkdir(active, { recursive: true });
  await fs.writeFile(path.join(active, 'owner.json'), JSON.stringify({ format: 'noticeos-backup-claim-v1', namespace: f.adapters.claimNamespace, pid: child.pid }), { mode: 0o600 });
  try {
    const result = await f.run();
    assert.equal(result.ok, false);
    assert.equal(result.stages.preparation.status, 'failed');
    assert.equal(result.stages.retention.status, 'blocked');
    assert.equal(f.calls.length, 0);
    assert.ok((await fs.stat(active)).isDirectory());
  } finally {
    child.stdin.end();
    await exited;
  }
  assert.equal((await f.run()).ok, true);
  await absent(active);
});

test('a backup killed halfway leaves the last complete set as it was, and the next one completes', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.run()).ok, true);
  const contents = async (directory) => Object.fromEntries(await Promise.all((await fs.readdir(directory, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile()).map(async entry => {
      const file = path.join(entry.parentPath, entry.name);
      return [path.relative(directory, file), createHash('sha256').update(await fs.readFile(file)).digest('hex')];
    })));
  const sets = [f.destination, path.join(f.offsite, DAY)];
  const before = await Promise.all(sets.map(contents));
  const killed = await runUntilKilled(t, `import { EventEmitter } from 'node:events';
    import { runBackup } from './scripts/host-backup.mjs';
    const { settings, now } = JSON.parse(process.argv[1]);
    await runBackup(settings, { cloudflareD1: { inventory: async () => null }, env: { PATH: '/controlled' }, now: () => now, spawn: (binary, args) => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill() {} });
      if (args[0] !== 'context') console.log('"copying"');
      else queueMicrotask(() => { child.stdout.emit('data', 'unix:///synthetic/docker.sock'); child.emit('close', 0, null); });
      return child;
    } });`, { settings: f.settings, now: NOW });
  const overlap = await f.run();
  assert.equal(overlap.ok, false);
  assert.match(overlap.stages.preparation.errors[0].detail, /Another backup holds/u);
  await killed.kill();
  assert.equal((await fs.readdir(f.backupRoot)).length, 3, 'the crash left a claim and a partial copy beside the set');
  assert.deepEqual(await Promise.all(sets.map(contents)), before);
  const next = await f.run();
  assert.equal(next.ok, true, next.detail);
  assert.deepEqual((await fs.readdir(f.backupRoot)).sort(), [DAY, `${DAY}-040000`]);
  assert.deepEqual(await Promise.all(sets.map(contents)), before);
});

test('a backup killed during its offsite copy leaves a partial one that the next backup removes, and nobody else\'s', async (t) => {
  const f = await fixture(t);
  const killed = await runUntilKilled(t, `import { EventEmitter } from 'node:events';
    import fs from 'node:fs/promises';
    import path from 'node:path';
    import { writeSync } from 'node:fs';
    import { runBackup } from './scripts/host-backup.mjs';
    const { settings, now } = JSON.parse(process.argv[1]);
    const cp = async (source, output) => {
      await fs.writeFile(path.join(output, 'partial'), 'half a set');
      console.log(JSON.stringify(path.basename(output)));
      await new Promise(() => {});
    };
    await runBackup(settings, { cloudflareD1: { inventory: async () => null }, env: { PATH: '/controlled' }, now: () => now, fs: { ...fs, cp }, spawn: (binary, args, options) => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill() {} });
      queueMicrotask(async () => {
        if (args[0] === 'context') child.stdout.emit('data', 'unix:///synthetic/docker.sock');
        else if (binary === 'docker') writeSync(options.stdio[1], 'PGDMP synthetic dump');
        else await fs.writeFile(JSON.parse(args[4].slice('.backup '.length)), 'snapshot');
        child.emit('close', 0, null);
      });
      return child;
    } });`, { settings: f.settings, now: NOW });
  await killed.kill();
  const cutOff = killed.said;
  assert.deepEqual(await fs.readdir(f.offsite), [cutOff]);
  const [note] = (await fs.readdir(f.backupRoot)).filter(name => name.startsWith('.offsite-copy-'));
  assert.equal(cutOff.replace('.backup-', '.offsite-copy-') + '.json', note);
  // Another installation, or a version without notes, can be copying here right now.
  const others = ['.backup-AbC123', '.backup-7c0b6f0e-7a4e-4d53-9c39-1f1f5a6f7f10', 'my notes'];
  for (const name of others) await f.write(path.join(f.offsite, name, 'keep'), 'not this installation\'s');
  // A copy noted for a folder that is not in use stays, and so does its note.
  const elsewhere = '.offsite-copy-0d9b1c52-6b0c-4a7e-8f3d-2f4a5b6c7d8e.json';
  await f.write(path.join(f.backupRoot, elsewhere), JSON.stringify({ format: 'noticeos-offsite-copy-v1', directory: path.join(f.syncParent, 'before') }));
  await f.write(path.join(f.offsite, '.backup-0d9b1c52-6b0c-4a7e-8f3d-2f4a5b6c7d8e', 'keep'), 'same name, other folder');
  // A crash while a note was written came before its copy.
  await f.write(path.join(f.backupRoot, '.offsite-copy-5a1e2c3d-4b5f-4061-8272-8394a5b6c7d8.json'), '{"form');

  const next = await f.run(at('05:00:00'));
  assert.equal(next.ok, true, next.detail);
  assert.deepEqual((await fs.readdir(f.offsite)).filter(name => name.startsWith('.') || name === 'my notes').sort(),
    ['.backup-0d9b1c52-6b0c-4a7e-8f3d-2f4a5b6c7d8e', ...others].sort());
  assert.deepEqual((await fs.readdir(f.backupRoot)).filter(name => name.startsWith('.')), [elsewhere]);
});

test('a partial offsite copy that cannot be removed is reported and noted until it is gone', async (t) => {
  const f = await fixture(t);
  const kept = base => fs.readdir(base).then(names => names.filter(name => name.startsWith('.')));
  const stuck = { ...fs, cp: async () => { throw new Error('Interrupted handoff'); }, rm: (file, options) => {
    if (path.dirname(file) === f.offsite && existsSync(file)) throw new Error('The folder is busy');
    return fs.rm(file, options);
  } };
  const first = await f.run({ fs: stuck });
  assert.equal(first.stages.offsite.status, 'failed');
  assert.equal(first.stages.cleanup.status, 'failed');
  const [left] = await kept(f.offsite);
  assert.deepEqual(await kept(f.backupRoot), [left.replace('.backup-', '.offsite-copy-') + '.json']);
  const second = await f.run({ ...at('05:00:00'), fs: { ...stuck, cp: fs.cp } });
  assert.equal(second.stages.offsite.status, 'completed', 'an old leftover does not stop the new copy');
  assert.equal(second.stages.cleanup.status, 'failed');
  assert.equal(await leftovers(f), undefined, 'the next backup still removes this one');
  // As after a crash between the two steps of a removal: the copy has its other name, and its note.
  assert.deepEqual(await kept(f.offsite), [left.replace('.backup-', '.removing-')]);
  assert.deepEqual(await kept(f.backupRoot), [left.replace('.backup-', '.offsite-copy-') + '.json']);
  assert.equal((await f.run(at('06:00:00'))).ok, true);
  for (const base of [f.offsite, f.backupRoot]) assert.deepEqual(await kept(base), []);
});

test('a removed copy that a sync client brings back does not stop the next removal', async (t) => {
  const f = await fixture(t), id = randomUUID(), other = `.removing-${randomUUID()}`;
  await f.write(path.join(f.backupRoot, `.offsite-copy-${id}.json`), JSON.stringify({ format: 'noticeos-offsite-copy-v1', directory: f.offsite }));
  for (const name of [`.backup-${id}`, `.removing-${id}`, other]) await f.write(path.join(f.offsite, name, 'partial'), 'half a set');
  const next = await f.run();
  assert.equal(next.ok, true, next.detail);
  // The folder without a note is not this installation's.
  assert.deepEqual((await fs.readdir(f.offsite)).sort(), [other, DAY]);
  assert.deepEqual(await fs.readdir(f.backupRoot), [DAY]);
});

test('a copy that a cloned server removes while it is being finished is never saved as a set', async (t) => {
  const f = await fixture(t), clone = await fixture(t);
  let cloned;
  const result = await f.run({ fs: { ...fs, rename: async (from, to) => {
    if (path.dirname(to) !== f.offsite || cloned) return fs.rename(from, to);
    // The clone has this run's note. Its removal has taken the database dump when this run gives the copy its date.
    const [note] = (await fs.readdir(f.backupRoot)).filter(name => name.startsWith('.offsite-copy-'));
    await fs.mkdir(clone.backupRoot, { recursive: true });
    await fs.copyFile(path.join(f.backupRoot, note), path.join(clone.backupRoot, note));
    const halfway = Promise.withResolvers(), dated = Promise.withResolvers();
    cloned = runBackup({ ...clone.settings, offsiteBackupDir: f.offsite }, { ...clone.adapters, fs: { ...fs, rm: async (file, options) => {
      if (path.dirname(file) === f.offsite && path.basename(file).includes(note.slice('.offsite-copy-'.length, -'.json'.length)) && existsSync(file)) {
        await fs.rm(path.join(file, 'noticeos-database.dump'));
        halfway.resolve();
        await dated.promise;
      }
      return fs.rm(file, options);
    } } });
    await halfway.promise;
    try { return await fs.rename(from, to); } finally { dated.resolve(); }
  } } });
  assert.equal(result.stages.offsite.status, 'failed');
  assert.equal((await cloned).ok, true);
  // Only the clone's own set is there, and it is whole.
  assert.deepEqual(await fs.readdir(f.offsite), [DAY]);
  assert.ok((await fs.readdir(path.join(f.offsite, DAY))).includes('noticeos-database.dump'));
});

/** A second installation whose offsite folder is the first one's. */
async function neighbour(t, f) {
  const other = await fixture(t);
  other.settings.offsiteBackupDir = other.offsite = f.offsite;
  for (const [name, one] of [['first', f], ['second', other]]) await f.write(path.join(one.r2, `blobs/of-the-${name}`));
  return other;
}
/** The folders under `base` with a set of that installation: the list of report files names its blob. */
async function setsOf(name, base) {
  const found = [];
  for (const folder of (await fs.readdir(base)).sort()) {
    if ((await fs.readFile(path.join(base, folder, 'report-files.sha256'), 'utf8')).includes(`of-the-${name}`)) found.push(folder);
  }
  return found;
}
/** The list of the sets an installation made. Earlier versions did not write one. */
const offsiteList = f => path.join(f.repoRoot, '.local/backup-offsite-sets.json');

test('the limit of one day counts only the sets of this installation in a shared offsite folder', async (t) => {
  const f = await fixture(t), other = await neighbour(t, f);
  assert.equal((await f.run(at('04:00:00'))).ok, true);
  for (const time of ['05:00:00', '06:00:00', '07:00:00', '08:00:00']) {
    const result = await other.run(at(time));
    assert.equal(result.ok, true, result.detail);
  }
  assert.deepEqual(await setsOf('first', f.offsite), [DAY]);
  assert.deepEqual(await setsOf('second', f.offsite), ['060000', '070000', '080000'].map(time => `${DAY}-${time}`));
});

test('an unfinished copy of another installation in a shared offsite folder is neither read nor removed', async (t) => {
  const f = await fixture(t), id = randomUUID();
  const unfinished = [`.backup-${id}`, `.removing-${id}`].map(name => path.join(f.offsite, name));
  // Another account made them, so this one cannot look inside.
  for (const folder of unfinished) {
    await f.write(path.join(folder, 'RESTORE.md'), 'half a set');
    await fs.chmod(folder, 0o000);
  }
  const result = await f.run();
  for (const folder of unfinished) await fs.chmod(folder, 0o700);
  assert.equal(result.ok, true, result.detail);
  for (const folder of unfinished) assert.deepEqual(await fs.readdir(folder), ['RESTORE.md']);
});

for (const [policy, retention] of [['daily and weekly', { daily: 1, weekly: 1 }], ['age', undefined]]) {
  test(`the ${policy} limits remove only the sets of this installation from a shared offsite folder`, async (t) => {
    const f = await fixture(t), other = await neighbour(t, f);
    for (const one of [f, other]) await setRetention(one, retention);
    // Both have a set there from a version without a list. The first machine is then lost.
    for (const one of [f, other]) assert.equal((await one.run(at('04:00:00', '2026-08-03'))).ok, true);
    await fs.rm(offsiteList(other), { force: true });
    for (const day of ['2026-09-07', '2026-09-08', DAY, '2026-09-15']) {
      const result = await other.run(at('04:00:00', day));
      assert.equal(result.ok, true, result.detail);
      assert.deepEqual(await setsOf('first', f.offsite), ['2026-08-03']);
      assert.equal((await setsOf('second', f.offsite)).length, (await fs.readdir(other.backupRoot)).length);
    }
    assert.equal((await setsOf('second', f.offsite)).includes('2026-08-03-040000'), false, 'its own old set is gone');
  });
}

for (const damaged of ['{"sets":', '{}', 'null']) test(`the first run with a list replaces the incomplete set of an earlier version in both folders, also when the list is ${damaged}`, async (t) => {
  const f = await fixture(t);
  await previousSets(f, [DAY], false);
  // A list that was damaged is made again from the local sets.
  await f.write(offsiteList(f), damaged);
  assert.equal((await f.run()).ok, true);
  assert.equal(JSON.parse(await fs.readFile(offsiteList(f), 'utf8')).sets.length, 2);
  for (const base of [f.backupRoot, f.offsite]) {
    assert.deepEqual(await fs.readdir(base), [DAY]);
    await fs.access(path.join(base, DAY, 'noticeos-database.dump'));
  }
});

test('the first run with a list knows a set whose local folder was renamed, and its offsite copy is cleaned up', async (t) => {
  const f = await fixture(t);
  await setRetention(f, { daily: 1, weekly: 1 });
  await previousSets(f, ['2026-09-07']);
  const kept = path.join(f.backupRoot, 'before-update-2026-09-07');
  await fs.rename(path.join(f.backupRoot, '2026-09-07'), kept);
  const result = await f.run();
  assert.equal(result.ok, true, result.detail);
  assert.deepEqual(await fs.readdir(f.offsite), [DAY]);
  assert.deepEqual((await fs.readdir(f.backupRoot)).sort(), [DAY, path.basename(kept)]);
});

test('an installation keeps removing its own old offsite sets after its local copies are gone or it moved', async (t) => {
  const f = await fixture(t), moved = await fixture(t);
  await setRetention(f, { daily: 1, weekly: 1 });
  await setRetention(moved, { daily: 1, weekly: 1 });
  assert.equal((await f.run(at('04:00:00', '2026-09-07'))).ok, true);
  await fs.rm(f.backupRoot, { recursive: true });
  assert.equal((await f.run()).ok, true);
  assert.deepEqual(await fs.readdir(f.offsite), [DAY]);
  await fs.cp(path.join(f.repoRoot, '.local'), path.join(moved.repoRoot, '.local'), { recursive: true });
  moved.settings.offsiteBackupDir = f.offsite;
  const result = await moved.run(at('04:00:00', '2026-09-21'));
  assert.equal(result.ok, true, result.detail);
  assert.deepEqual(await fs.readdir(f.offsite), ['2026-09-21']);
});

for (const [reason, retention, earlier] of [
  ['the daily and weekly limits', { daily: 1, weekly: 1 }, [at('04:00:00', '2026-09-07')]],
  ['the age limit', undefined, [at('04:00:00', '2026-08-03')]],
  ['the limit of one day', undefined, ['01:00:00', '02:00:00', '03:00:00'].map(time => at(time))],
  ['a complete set in its place', undefined, null],
]) {
  for (const folder of ['backupRoot', 'offsite']) test(`a removal for ${reason} that is cut off after RESTORE.md is finished by the next run (${folder})`, async (t) => {
    const f = await fixture(t), dump = 'noticeos-database.dump', bases = [f.backupRoot, f.offsite];
    await setRetention(f, retention);
    for (const when of earlier ?? []) assert.equal((await f.run(when)).ok, true);
    if (!earlier) {
      await previousSets(f, [DAY], false);
      for (const base of bases) await f.write(path.join(base, DAY, dump), 'the data');
    }
    // A sync client still has the database file open, so only the other files can be deleted.
    const cutOff = await f.run({ ...at('04:00:00'), fs: { ...fs, rm: async (file, options) => {
      if (path.dirname(file) !== f[folder] || !existsSync(path.join(file, dump))) return fs.rm(file, options);
      for (const name of await fs.readdir(file)) if (name !== dump) await fs.rm(path.join(file, name), { recursive: true });
      throw new Error('The file is busy');
    } } });
    assert.equal(cutOff.ok, false);
    const next = await f.run(at('05:00:00'));
    assert.equal(next.ok, true, next.detail);
    for (const base of bases) {
      for (const name of await fs.readdir(base)) await fs.access(path.join(base, name, 'RESTORE.md'));
      assert.equal((await fs.readdir(base)).includes(`${DAY}-050000`), true);
    }
  });
}

test('a complete set never replaces an incomplete one of another installation', async (t) => {
  const f = await fixture(t), other = await neighbour(t, f);
  f.control.fail = ({ binary }) => binary === 'docker';
  assert.equal((await f.run()).backup.complete, false);
  const result = await other.run(at('05:00:00'));
  assert.equal(result.ok, true, result.detail);
  assert.deepEqual([await setsOf('first', f.offsite), await setsOf('second', f.offsite)], [[DAY], [`${DAY}-050000`]]);
});

test('a set that another installation saves while this one names its own stays', async (t) => {
  const f = await fixture(t), other = await neighbour(t, f);
  let saved;
  const result = await other.run({ fs: { ...fs, rename: async (from, to) => {
    if ([from, to].includes(path.join(f.offsite, DAY)) && !saved) { saved = true; assert.equal((await f.run()).ok, true); }
    return fs.rename(from, to);
  } } });
  assert.equal(saved, true);
  assert.equal(result.ok, true, result.detail);
  assert.deepEqual([await setsOf('first', f.offsite), await setsOf('second', f.offsite)], [[DAY], [`${DAY}-040000`]]);
  assert.equal((await other.run(at('05:00:00'))).ok, true);
  assert.deepEqual(await setsOf('second', f.offsite), [`${DAY}-040000`, `${DAY}-050000`]);
});

for (const location of ['local', 'offsite']) for (const [times, saved] of [[2, true], [Infinity, false]]) {
  test(`a run whose ${location} name is taken ${saved ? 'twice takes the next free one' : 'every time gives up and removes no set'}`, async (t) => {
    const f = await fixture(t), base = location === 'local' ? f.backupRoot : f.offsite;
    await previousSets(f, ['2026-09-10'], true);
    const taken = [];
    // Another folder gets the name between the listing and the rename.
    const result = await f.run({ fs: { ...fs, rename: async (from, to) => {
      if (path.dirname(to) === base && path.basename(to).startsWith(DAY) && taken.length < times) {
        await f.write(path.join(to, 'theirs'), path.basename(to));
        taken.push(path.basename(to));
      }
      return fs.rename(from, to);
    } } });
    assert.equal(result.stages[location === 'local' ? 'publication' : 'offsite'].status, saved ? 'completed' : 'failed');
    assert.deepEqual(taken, [DAY, ...['040000', '040001', '040002', '040003'].map(time => `${DAY}-${time}`)].slice(0, times));
    for (const name of taken) assert.deepEqual(await fs.readdir(path.join(base, name)), ['theirs']);
    assert.deepEqual((await fs.readdir(base)).sort(), ['2026-09-10', ...taken, ...(saved ? [`${DAY}-040001`] : [])]);
  });
}

test('a run keeps the set it saved when the listing misses the three others of the day', async (t) => {
  const f = await fixture(t), earlier = ['050000', '060000', '070000'].map(time => `${DAY}-${time}`);
  for (const time of ['04:00:00', '05:00:00', '06:00:00', '07:00:00']) assert.equal((await f.run(at(time))).ok, true);
  assert.deepEqual((await fs.readdir(f.backupRoot)).sort(), earlier);
  // The run's own copy exists only once it lists the folder to choose a name.
  const result = await f.run({ ...at('08:00:00'), fs: { ...fs, readdir: async (file, options) => {
    const names = await fs.readdir(file, options);
    return file === f.backupRoot && !options && names.some(name => name.startsWith('.backup-')) ? names.filter(name => !earlier.includes(name)) : names;
  } } });
  assert.equal(result.ok, true, result.detail);
  assert.deepEqual((await fs.readdir(f.backupRoot)).sort(), [DAY, ...earlier]);
});

test('a set moved aside by another installation is left to it, and this one\'s own comes back under a free name', async (t) => {
  const f = await fixture(t), other = await neighbour(t, f);
  const aside = path.join(f.offsite, `.backup-previous-${DAY}`);
  f.control.fail = ({ binary }) => binary === 'docker';
  assert.equal((await f.run()).backup.complete, false);
  // As after a crash between the two renames of a replacement.
  await fs.rename(path.join(f.offsite, DAY), aside);
  assert.equal((await other.run(at('05:00:00'))).ok, true);
  assert.deepEqual((await fs.readdir(f.offsite)).sort(), [path.basename(aside), DAY]);
  f.control.fail = () => false;
  assert.equal((await f.run(at('06:00:00'))).ok, true);
  await absent(aside);
  const mine = await setsOf('first', f.offsite);
  assert.deepEqual([mine.length, mine[0], isBackupRetry(mine[1])], [2, `${DAY}-060000`, true]);
  assert.deepEqual(await setsOf('second', f.offsite), [DAY]);
});

/** What the private report says about the offsite folders that no cleanup removes. */
const leftovers = async f => JSON.parse(await fs.readFile(path.join(f.repoRoot, '.local/backup-report.json'), 'utf8')).offsiteLeftovers;

test('a complete run names the offsite folders that no cleanup removes, and gives their number and oldest date', async (t) => {
  const f = await fixture(t), other = await neighbour(t, f);
  assert.equal((await other.run(at('04:00:00', '2026-08-20'))).ok, true);
  // This installation's own set, which a person renamed there and moved away here.
  assert.equal((await f.run(at('04:00:00', '2026-08-03'))).ok, true);
  await fs.rename(path.join(f.offsite, '2026-08-03'), path.join(f.offsite, 'before the move'));
  const result = await f.run();
  assert.equal(result.ok, true, result.detail);
  assert.deepEqual(await leftovers(f), { folders: 2, unreadable: 0, oldest: '2026-08-03', names: ['2026-08-20', 'before the move'] });
  assert.deepEqual(result.backup.offsiteLeftovers, { folders: 2, unreadable: 0, oldest: '2026-08-03' });
  assert.match(result.detail, /\w\. 2 folders stay in the offsite folder until you delete them\. Oldest known date: 2026-08-03\./u);
  assert.deepEqual((await fs.readdir(f.offsite)).sort(), ['2026-08-20', DAY, 'before the move']);
});

test('sets of its own that the cleanup passes over are counted, and the others are not', async (t) => {
  const f = await fixture(t), offsite = (...name) => path.join(f.offsite, ...name);
  for (const when of [at('04:00:00', '2026-08-01'), at('05:00:00', '2026-08-01'), at('04:00:00', '2026-08-02'),
    at('04:00:00', '2026-08-03'), at('04:00:00', '2026-08-04')]) assert.equal((await f.run(when)).ok, true);
  for (const name of ['2026-08-01-050000', '2026-08-02']) await f.write(offsite(name, 'backup.json'), '{}');
  // Without daily and weekly limits, age alone removes the set of 2026-08-02.
  assert.equal((await f.run(at('04:00:00', '2026-08-05'))).ok, true);
  assert.deepEqual((await leftovers(f)).names, ['2026-08-01-050000']);

  const complete = '2026-08-03-incomplete-0b0e7ab4-5a37-4c4e-9d0a-3f1f6f0c2a11';
  await fs.rename(offsite('2026-08-03'), offsite(complete));
  await fs.rename(offsite('2026-08-04'), offsite('2026-12-01'));
  await setRetention(f, { daily: 1, weekly: 1 });
  for (const day of ['2026-09-07', '2026-09-08', DAY]) {
    const result = await f.run(at('04:00:00', day));
    assert.equal(result.ok, true, result.detail);
    assert.deepEqual(await leftovers(f), { folders: 4, unreadable: 0, oldest: '2026-08-01', names: ['2026-08-01-050000', '2026-08-02', complete, '2026-12-01'] });
  }
  assert.deepEqual((await fs.readdir(f.offsite)).filter(name => !['2026-08-01-050000', '2026-08-02', complete, '2026-12-01'].includes(name)), [DAY]);
});

test('a run with only its own offsite sets says nothing about folders that stay', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.run(at('04:00:00', '2026-09-08'))).ok, true);
  for (const name of ['.tmp.drivedownload', '@eaDir', 'lost+found']) await fs.mkdir(path.join(f.offsite, name));
  const result = await f.run();
  assert.equal(result.ok, true, result.detail);
  assert.equal(await leftovers(f), undefined);
  assert.equal('offsiteLeftovers' in result.backup, false);
  assert.doesNotMatch(result.detail, /stay/u);
});

test('an offsite set that cannot be read stays, is counted as unknown and does not stop the other limits', async (t) => {
  const f = await fixture(t), other = await neighbour(t, f);
  await setRetention(f, { daily: 1, weekly: 1 });
  for (const day of ['2026-09-07', '2026-09-08']) assert.equal((await f.run(at('04:00:00', day))).ok, true);
  assert.equal((await other.run()).ok, true);
  // Another account made the first one. The second is this installation's own.
  const locked = [DAY, '2026-09-07'].map(name => path.join(f.offsite, name));
  for (const folder of locked) await fs.chmod(folder, 0o000);
  const result = await f.run(at('05:00:00'));
  for (const folder of locked) await fs.chmod(folder, 0o700);
  assert.equal(result.ok, true, result.detail);
  assert.deepEqual(await leftovers(f), { folders: 2, unreadable: 2, oldest: '2026-09-07', names: ['2026-09-07', DAY], unreadableNames: ['2026-09-07', DAY] });
  assert.match(result.detail, /This run could not read 2 of them\./u);
  assert.deepEqual([await setsOf('first', f.offsite), await setsOf('second', f.offsite)], [['2026-09-07', `${DAY}-050000`], [DAY]]);
  // Readable again, its own old set goes with the next run.
  assert.equal((await f.run(at('06:00:00'))).ok, true);
  assert.deepEqual(await leftovers(f), { folders: 1, unreadable: 0, oldest: DAY, names: [DAY] });
});

for (const [limits, retention, kept] of [['daily and weekly', { daily: 2, weekly: 1 }, ['2026-09-07']], ['age', null, ['2026-09-07']]]) {
  test(`the ${limits} limits go past a set with a cut-off record, keep it and name it`, async (t) => {
    const f = await fixture(t), old = retention ? ['2026-08-31', '2026-09-01'] : ['2026-07-01', '2026-07-03'];
    if (retention) await setRetention(f, retention);
    const damaged = [retention ? '2026-09-10' : '2026-07-02', `${DAY}-010000`, '2026-07-02-incomplete-0b0e7ab4-5a37-4c4e-9d0a-3f1f6f0c2a11'];
    await previousSets(f, [...old, ...kept, ...damaged]);
    for (const base of [f.backupRoot, f.offsite]) for (const [index, name] of damaged.entries()) {
      await f.write(path.join(base, name, 'backup.json'), ['{"format":"noticeos-backup-v1","comp', '', 'not a record'][index]);
    }
    for (const run of [1, 2]) {
      const result = await f.run(at(`0${3 + run}:00:00`));
      assert.deepEqual([result.ok, result.backupSet.complete, result.stages.retention.status, result.stages.offsite.status], [false, true, 'failed', 'completed']);
      assert.deepEqual(result.stages.retention.errors.map(({ item }) => item).sort(),
        [f.backupRoot, f.offsite].flatMap(base => damaged.map(name => path.join(base, name))).sort());
      for (const { item, detail } of result.stages.retention.errors) assert.ok(detail.includes(path.basename(item)), detail);
      assert.match(result.detail, /Retention: failed — .*backup\.json/u);
      for (const base of [f.backupRoot, f.offsite]) {
        assert.deepEqual((await fs.readdir(base)).filter(name => !name.startsWith(DAY) || damaged.includes(name)).sort(), [...kept, ...damaged].sort());
      }
    }
    // Deleted, or renamed so that its name does not start with the date, it no longer counts.
    for (const base of [f.backupRoot, f.offsite]) {
      await fs.rename(path.join(base, damaged[0]), path.join(base, `keep-${damaged[0]}`));
      for (const name of damaged.slice(1)) await fs.rm(path.join(base, name), { recursive: true });
    }
    const repaired = await f.run(at('06:00:00'));
    assert.equal(repaired.ok, true, repaired.detail);
  });
}

test('a set with a cut-off record never takes the place of a complete one', async (t) => {
  const f = await fixture(t);
  await setRetention(f, { daily: 2, weekly: 1 });
  await previousSets(f, ['2026-09-07', '2026-09-10', '2026-09-12', '2026-09-13']);
  for (const base of [f.backupRoot, f.offsite]) await f.write(path.join(base, '2026-09-13', 'backup.json'), '{');
  assert.equal((await f.run()).ok, false);
  // The two latest days with a complete set are 12 and 14 September.
  for (const base of [f.backupRoot, f.offsite]) assert.deepEqual((await fs.readdir(base)).sort(), ['2026-09-12', '2026-09-13', DAY]);
});

/** The report of a set from before `backup.json` existed. It never names that file. */
const oldReport = day => `# NoticeOS backup — ${day}\nCreated by \`scripts/host-backup.mjs\`\n## Backup set\n- D1: completed; 1/1 copied\n- R2: completed; 1/1 copied\n- Task hub: completed; 1/1 copied\n`;

for (const [limits, retention, lost, others, kept] of [
  ['daily and weekly', { daily: 2, weekly: 1 }, '2026-09-13', ['2026-09-08', '2026-09-10', '2026-09-12'], ['2026-09-12']],
  ['age', null, '2026-07-02', ['2026-07-01', '2026-07-03', '2026-09-12'], ['2026-09-12']],
]) test(`the ${limits} limits keep and name a set that lost its record, and count no day for it`, async (t) => {
  const f = await fixture(t);
  assert.equal((await f.run(at('04:00:00', lost))).ok, true);
  const damaged = [lost, `${lost}-140000`, `${lost}-incomplete-0b0e7ab4-5a37-4c4e-9d0a-3f1f6f0c2a11`];
  for (const base of [f.backupRoot, f.offsite]) {
    for (const name of [...others, ...damaged.slice(1)]) await fs.cp(path.join(base, lost), path.join(base, name), { recursive: true });
    for (const name of damaged) await fs.rm(path.join(base, name, 'backup.json'));
  }
  if (retention) await setRetention(f, retention);
  const result = await f.run();
  assert.deepEqual([result.ok, result.backupSet, result.stages.offsite.status, result.stages.retention.status],
    [false, { path: f.destination, complete: true }, 'completed', 'failed']);
  assert.deepEqual(result.stages.retention.errors.map(({ item }) => item).sort(),
    [f.backupRoot, f.offsite].flatMap(base => damaged.map(name => path.join(base, name))).sort());
  assert.equal(result.stages.retention.errors[0].detail,
    `The backup.json of the set ${path.basename(result.stages.retention.errors[0].item)} is missing. The cleanup keeps that set until you delete or rename its folder.`);
  for (const base of [f.backupRoot, f.offsite]) assert.deepEqual((await fs.readdir(base)).sort(), [...kept, ...damaged, DAY].sort());
});

test('a set from before backup.json existed counts by its report and takes its daily place', async (t) => {
  const f = await fixture(t);
  await setRetention(f, { daily: 2, weekly: 1 });
  await previousSets(f, ['2026-09-10', '2026-09-12']);
  for (const base of [f.backupRoot, f.offsite]) await f.write(path.join(base, '2026-09-13', 'RESTORE.md'), oldReport('2026-09-13'));
  const result = await f.run();
  assert.equal(result.ok, true, result.detail);
  for (const base of [f.backupRoot, f.offsite]) assert.deepEqual((await fs.readdir(base)).sort(), ['2026-09-13', DAY]);
});

test('a backup on a day whose first set has a cut-off record is saved beside it', async (t) => {
  const f = await fixture(t);
  await previousSets(f, [DAY]);
  for (const base of [f.backupRoot, f.offsite]) await f.write(path.join(base, DAY, 'backup.json'), '{"complete":fal');
  const result = await f.run(at('05:00:00'));
  assert.deepEqual([result.backupSet.complete, result.stages.publication.status, result.stages.offsite.status, result.stages.retention.status], [true, 'completed', 'completed', 'failed']);
  for (const base of [f.backupRoot, f.offsite]) {
    assert.deepEqual((await fs.readdir(base)).sort(), [DAY, `${DAY}-050000`]);
    assert.equal(await fs.readFile(path.join(base, DAY, 'backup.json'), 'utf8'), '{"complete":fal');
  }
});

for (const retention of [{ daily: 1, weekly: 1 }, null]) for (const [damage, apply] of [
  ['a cut-off record', file => fs.writeFile(file, '{"format":')], ['a lost record', file => fs.rm(file)],
]) {
  test(`an incomplete run counts its own offsite set with ${damage} among the folders that stay (${retention ? 'daily and weekly limits' : 'age limit'})`, async (t) => {
    const f = await fixture(t);
    if (retention) await setRetention(f, retention);
    for (const day of ['2026-09-07', '2026-09-08']) assert.equal((await f.run(at('04:00:00', day))).ok, true);
    await apply(path.join(f.offsite, '2026-09-08', 'backup.json'));
    f.control.fail = ({ binary }) => binary === 'docker';
    const result = await f.run();
    assert.deepEqual([result.backupSet.complete, result.stages.offsite.status, result.stages.retention.status], [false, 'completed', 'blocked']);
    assert.deepEqual(await leftovers(f), { folders: 1, unreadable: 0, oldest: '2026-09-08', names: ['2026-09-08'] });
  });
}

for (const read of [3, 4]) test(`a record that is cut off before read ${read} of it keeps its set`, async (t) => {
  const f = await fixture(t), rewritten = path.join(f.backupRoot, '2026-09-07', 'backup.json');
  await setRetention(f, { daily: 1, weekly: 2 });
  await previousSets(f, ['2026-08-31', '2026-09-07']);
  // Read once for the report files and up to three times by the cleanup.
  let reads = 0;
  const result = await f.run({ fs: { ...fs, readFile: (file, options) => file === rewritten && ++reads === read ? Promise.resolve('{"format":') : fs.readFile(file, options) } });
  assert.equal(reads, read);
  assert.deepEqual(result.stages.retention.errors.map(({ item }) => item), [path.dirname(rewritten)]);
  assert.deepEqual((await fs.readdir(f.backupRoot)).sort(), ['2026-08-31', '2026-09-07', DAY]);
  assert.deepEqual((await fs.readdir(f.offsite)).sort(), ['2026-09-07', DAY]);
});

test('a set whose record holds only null stays and does not stop the cleanup, and is named when it holds history', async (t) => {
  const f = await fixture(t);
  await setRetention(f, { daily: 1, weekly: 1 });
  await previousSets(f, ['2026-09-07', '2026-09-08', '2026-09-10']);
  for (const base of [f.backupRoot, f.offsite]) await f.write(path.join(base, '2026-09-08', 'backup.json'), 'null');
  const result = await f.run();
  assert.equal(result.ok, true, result.detail);
  for (const base of [f.backupRoot, f.offsite]) assert.deepEqual((await fs.readdir(base)).sort(), ['2026-09-08', DAY]);

  // Table files that no other set may hold: nobody can tell from this record.
  await f.write(path.join(f.backupRoot, '2026-09-08', 'history', 'part.parquet'), 'rows');
  await previousSets(f, ['2026-09-09']);
  const named = await f.run(at('05:00:00'));
  assert.deepEqual(named.stages.retention.errors.map(({ item }) => item), [path.join(f.backupRoot, '2026-09-08')]);
  assert.match(named.stages.retention.errors[0].detail, /its backup\.json does not describe it/u);
  assert.deepEqual((await fs.readdir(f.backupRoot)).sort(), ['2026-09-08', DAY, `${DAY}-050000`]);
});

test("another installation's set with a cut-off record does not fail this one's backup", async (t) => {
  const f = await fixture(t), other = await neighbour(t, f);
  await setRetention(f, { daily: 1, weekly: 1 });
  assert.equal((await other.run(at('04:00:00', '2026-09-08'))).ok, true);
  assert.equal((await other.run(at('04:00:00'))).ok, true);
  for (const name of ['2026-09-08', DAY]) await f.write(path.join(f.offsite, name, 'backup.json'), '{"format":');
  const result = await f.run(at('05:00:00'));
  assert.equal(result.ok, true, result.detail);
  assert.deepEqual((await leftovers(f)).names, ['2026-09-08', DAY]);
});

for (const code of ['EIO', 'EACCES']) {
  test(`a record that cannot be read because of ${code} still stops the cleanup of its folder`, async (t) => {
    const f = await fixture(t);
    await setRetention(f, { daily: 1, weekly: 1 });
    await previousSets(f, ['2026-08-31', '2026-09-07', '2026-09-08']);
    const result = await f.run({ fs: { ...fs, readFile: (file, options) => file === path.join(f.backupRoot, '2026-09-08', 'backup.json')
      ? Promise.reject(Object.assign(new Error('Synthetic read failure'), { code })) : fs.readFile(file, options) } });
    assert.equal(result.stages.retention.status, 'failed');
    assert.deepEqual(result.stages.retention.errors, [{ item: f.backupRoot, detail: 'Synthetic read failure' }]);
    assert.deepEqual((await fs.readdir(f.backupRoot)).sort(), ['2026-08-31', '2026-09-07', '2026-09-08', DAY]);
  });
}

test('failed claim cleanup is reported and does not permanently block the same runner', async (t) => {
  const f = await fixture(t);
  const first = await f.run({ fs: { ...fs, rm: (file, options) => {
    if (path.basename(file).startsWith('.backup-claim-')) throw new Error('Claim cleanup unavailable');
    return fs.rm(file, options);
  } } });
  assert.equal(first.ok, false);
  assert.equal(first.stages.cleanup.status, 'failed');
  assert.equal((await f.run(at('14:09:00'))).ok, true);
  assert.deepEqual((await fs.readdir(f.backupRoot)).sort(), [DAY, `${DAY}-140900`]);
});

test('a failed publication beside a complete set leaves that set in place', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.run()).ok, true);
  const before = await dayRecords(f);
  const moved = [];
  const result = await f.run({ ...at('14:09:00'), fs: { ...fs, rename: (source, target) => {
    // The run's own claim is not a set.
    if (path.dirname(target) === f.backupRoot && !path.basename(target).startsWith('.backup-claim-')) { moved.push(source); throw new Error('Cannot publish'); }
    return fs.rename(source, target);
  } } });
  assert.equal(result.stages.publication.status, 'failed');
  assert.ok(!moved.includes(f.destination), 'the complete set is never moved');
  for (const base of [f.backupRoot, f.offsite]) assert.deepEqual(await fs.readdir(base), [DAY]);
  assert.deepEqual(await dayRecords(f), before);
});

test('failed local publication rolls back the previous dated set and never hands off old data as new', async (t) => {
  const f = await fixture(t);
  await f.write(path.join(f.destination, 'backup.json'), INCOMPLETE);
  await f.write(path.join(f.destination, 'previous'), 'previous set');
  const result = await f.run({ fs: { ...fs, rename: (source, target) => {
    if (target === f.destination && !path.basename(source).startsWith('.backup-previous-')) throw new Error('Cannot publish');
    return fs.rename(source, target);
  } } });
  assert.equal(result.ok, false);
  assert.equal(result.stages.publication.status, 'failed');
  assert.equal(result.stages.offsite.status, 'blocked');
  assert.equal(result.backupSet.path, null);
  assert.equal(await fs.readFile(path.join(f.destination, 'previous'), 'utf8'), 'previous set');
  assert.deepEqual(await fs.readdir(f.backupRoot), [DAY]);
  await absent(f.offsite);
});

test('a failed offsite replacement restores the previous dated handoff', async (t) => {
  const f = await fixture(t);
  const target = path.join(f.offsite, DAY);
  await previousSets(f, [DAY], false);
  await f.write(path.join(target, 'previous'), 'previous handoff');
  const result = await f.run({ fs: { ...fs, rename: (source, destination) => {
    if (destination === target && !path.basename(source).startsWith('.backup-previous-')) throw new Error('Cannot publish handoff');
    return fs.rename(source, destination);
  } } });
  assert.equal(result.ok, false);
  assert.equal(result.backupSet.complete, true);
  assert.equal(result.stages.offsite.status, 'failed');
  assert.equal(await fs.readFile(path.join(target, 'previous'), 'utf8'), 'previous handoff');
  assert.deepEqual(await fs.readdir(f.offsite), [DAY]);
});

test('a failed rollback retains the previous set and reports its recovery location', async (t) => {
  const f = await fixture(t);
  await f.write(path.join(f.destination, 'backup.json'), INCOMPLETE);
  await f.write(path.join(f.destination, 'previous'), 'previous set');
  const result = await f.run({ fs: { ...fs, rename: (source, target) => {
    if (target === f.destination) throw new Error('Destination unavailable');
    return fs.rename(source, target);
  } } });
  assert.equal(result.ok, false);
  assert.equal(result.stages.publication.status, 'failed');
  const [retained] = await fs.readdir(f.backupRoot);
  const recovery = path.join(f.backupRoot, retained);
  assert.equal(await fs.readFile(path.join(recovery, 'previous'), 'utf8'), 'previous set');
  assert.ok(result.stages.publication.errors[0].detail.includes(recovery));
});

test('an instruction write failure is recorded and cannot publish an unexplained set', async (t) => {
  const f = await fixture(t);
  const { result, record } = await recordedRun(f, { fs: { ...fs, writeFile: (file, ...args) => {
    if (file.endsWith('/RESTORE.md')) throw new Error('Cannot write restore instructions');
    return fs.writeFile(file, ...args);
  } } });
  assert.equal(record.outcome, 'failed');
  assert.equal(result.stages.instructions.status, 'failed');
  assert.equal(result.stages.publication.status, 'blocked');
  await absent(f.destination);
});

test('failed partial-file cleanup blocks publication but does not stop other stores', async (t) => {
  const f = await fixture(t);
  f.control.fail = ({ binary }) => binary === 'docker';
  const result = await f.run({ fs: { ...fs, rm: (file, options) => {
    if (file.endsWith('noticeos-database.dump')) throw new Error('Cannot remove partial file');
    return fs.rm(file, options);
  } } });
  assert.equal(result.ok, false);
  assert.equal(result.stages.postgres.failureCount, 2);
  assert.equal(result.stages.r2.status, 'completed');
  assert.equal(result.stages.publication.status, 'blocked');
  await absent(f.destination);
});

test('retention keeps its existing dated-directory cutoff in both destinations', async (t) => {
  const f = await fixture(t);
  for (const base of [f.backupRoot, f.offsite]) {
    for (const day of ['2026-08-14', '2026-08-16', 'not-a-date']) await f.write(path.join(base, day, 'RESTORE.md'), day);
  }
  await f.write(path.join(f.offsite, '2026-08-13', 'copy'), 'not a set');
  assert.equal((await f.run()).ok, true);
  assert.deepEqual((await fs.readdir(f.backupRoot)).sort(), ['2026-08-16', DAY, 'not-a-date']);
  assert.deepEqual((await fs.readdir(f.offsite)).sort(), ['2026-08-13', '2026-08-16', DAY, 'not-a-date']);
});

test('retention errors are reported separately from complete copied data', async (t) => {
  const f = await fixture(t);
  await f.write(path.join(f.backupRoot, '2026-08-01', 'copy'));
  const result = await f.run({ fs: { ...fs, rm: (file, options) => {
    if (path.dirname(file) === f.backupRoot && path.basename(file).startsWith('.removing-')) throw new Error('Cannot prune expired set');
    return fs.rm(file, options);
  } } });
  assert.equal(result.ok, false);
  assert.equal(result.backupSet.complete, true);
  assert.equal(result.stages.retention.status, 'failed');
  assert.equal(result.stages.offsite.status, 'completed');
});

for (const failure of ['spawnError', 'timeout']) {
  test(`${failure} fails every affected copy without hanging or abandoning other stores`, async (t) => {
    const f = await fixture(t);
    f.control[failure] = true;
    const result = await f.run({ commandTimeoutMs: 5 });
    assert.equal(result.ok, false);
    assert.equal(f.calls.length, 3);
    assert.equal(result.stages.postgres.status, 'failed');
    assert.equal(result.stages.r2.status, 'failed');
  });
}

test('missing or unknown backup results cannot be recorded as successful', () => {
  for (const result of [undefined, null, {}, { ok: 'true' }, { ok: false }]) {
    assert.equal(backupRunOutcome(result).outcome, 'failed');
  }
});

test('a command exit of zero without a copied artifact cannot claim success', async (t) => {
  const f = await fixture(t);
  f.control.omitOutput = true;
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.equal(result.stages.postgres.copied, 0);
  assert.equal(result.stages.r2.copied, 1); // The ordinary blob copy still completes.
});

test('real SQLite snapshots include committed WAL data and remain independently readable without sidecars', async (t) => {
  const f = await fixture(t, 'host backup "quoted" \' ?#% café-');
  await fs.rm(f.r2, { recursive: true });
  await fs.mkdir(f.r2);
  const source = path.join(f.r2, 'active.sqlite');
  const writer = new DatabaseSync(source);
  t.after(() => writer.close());
  writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE evidence (value TEXT); INSERT INTO evidence VALUES (\'committed in WAL\');');
  assert.ok((await fs.stat(source + '-wal')).size > 0);
  // Quotes, spaces and URI delimiters exercise source and output escaping.
  f.settings.offsiteBackupDir = null;
  const result = await f.run({ spawn: realSqlite(f) });
  assert.equal(result.ok, true, result.detail);
  const snapshot = path.join(await restoredFiles(t, f.destination), 'active.sqlite');
  await absent(snapshot + '-wal');
  await absent(snapshot + '-shm');
  const reader = new DatabaseSync(snapshot, { readOnly: true });
  try {
    assert.equal(reader.prepare('SELECT value FROM evidence').get().value, 'committed in WAL');
    assert.equal(reader.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally { reader.close(); }
  // The live writer keeps its sidecars and its uncheckpointed data: the
  // snapshot's connection was not the last one, so it neither checkpointed
  // nor removed anything from under the writer.
  assert.ok((await fs.stat(source + '-wal')).size > 0);
  await fs.access(source + '-shm');
  writer.exec('INSERT INTO evidence VALUES (\'written after the snapshot\');');
  assert.equal(writer.prepare('SELECT count(*) AS n FROM evidence').get().n, 2);
  assert.equal(writer.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

test('an idle WAL database without sidecars snapshots and is left exactly as found', async (t) => {
  // Miniflare's stores between requests: WAL mode, the last connection has
  // closed, so SQLite removed the -wal/-shm. A read-only connection cannot
  // create the -shm index it needs, and fails with "unable to open database
  // file".
  const f = await fixture(t);
  async function idleWal(file, rows) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE objects (key TEXT PRIMARY KEY, blob_id TEXT);');
    for (const [key, blob] of rows) db.prepare('INSERT INTO objects VALUES (?, ?)').run(key, blob);
    db.close();
    assert.deepEqual((await fs.readdir(path.dirname(file))).filter((name) => name.startsWith(path.basename(file))),
      [path.basename(file)], 'fixture must be an idle WAL database with no sidecars');
    return fs.readFile(file);
  }
  await fs.rm(f.r2, { recursive: true });
  const r2Dir = path.join(f.r2, 'miniflare-R2BucketObject');
  const r2Source = path.join(r2Dir, 'metadata.sqlite');
  const r2Before = await idleWal(r2Source, [['ga4/2026-09-22.json', 'blob-1'], ['gsc/2026-09-22.json', 'blob-2']]);
  await f.write(path.join(f.r2, 'miniflare-R2BucketObject/blobs/blob-1'), 'raw archive');
  f.settings.offsiteBackupDir = null;

  const { result, record } = await recordedRun(f, { spawn: realSqlite(f) });
  assert.equal(result.ok, true, result.detail);
  assert.equal(record.outcome, 'ran');
  assert.equal(result.stages.postgres.copied, 1);
  assert.deepEqual([result.stages.r2.copied, result.stages.r2.expected], [2, 2]);
  assert.match(await fs.readFile(path.join(f.destination, 'RESTORE.md'), 'utf8'), /R2: completed; 2\/2 copied/);

  const snapshot = path.join(await restoredFiles(t, f.destination), 'miniflare-R2BucketObject/metadata.sqlite');
  await absent(snapshot + '-wal');
  await absent(snapshot + '-shm');
  const reader = new DatabaseSync(snapshot, { readOnly: true });
  try {
    assert.deepEqual(reader.prepare('SELECT key FROM objects ORDER BY key').all().map((row) => row.key),
      ['ga4/2026-09-22.json', 'gsc/2026-09-22.json']);
    assert.equal(reader.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally { reader.close(); }

  // Sources are byte-identical and their directories hold exactly what they
  // held before: no sidecars left behind (Apple's sqlite3 persists the WAL
  // unless told otherwise), and nothing created.
  assert.deepEqual(await fs.readFile(r2Source), r2Before);
  assert.deepEqual((await fs.readdir(r2Dir)).sort(), ['blobs', 'metadata.sqlite']);
  // The next miniflare open still finds an ordinary WAL database.
  const reopened = new DatabaseSync(r2Source);
  try {
    assert.equal(reopened.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(reopened.prepare('SELECT count(*) AS n FROM objects').get().n, 2);
  } finally { reopened.close(); }
});

test('a source that vanishes before its snapshot is a failed copy, never a created empty database', async (t) => {
  const f = await fixture(t);
  const source = path.join(f.r2, 'metadata.sqlite');
  f.settings.offsiteBackupDir = null;
  const result = await f.run({ spawn: (binary, args, options) => {
    if (binary !== 'sqlite3') return f.fakeSpawn(binary, args, options);
    // Removed between the inventory's lstat and the sqlite3 open.
    if (fileURLToPath(args[1]) === source) rmSync(source);
    return spawn(binary, args, options);
  } });
  assert.equal(result.stages.r2.status, 'failed');
  await absent(source);
  await fs.access(path.join(f.destination, 'noticeos-database.dump'));
  await absent(path.join(f.destination, 'report-files'));
  await absent(path.join(f.destination, 'report-files.sha256'));
});

test('invalid or missing Postgres declarations refuse before Docker contact and retain completed backups', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.run()).ok, true);
  const before = await fs.readFile(path.join(f.destination, 'noticeos-database.dump'));
  for (const value of [null, {}, { ...f.profile, project: '-another' }, { ...f.profile, composeFile: 'relative' },
    { ...f.profile, secretsDir: 'relative' }, { ...f.profile, port: 0 }, { ...f.profile, port: '5401' },
    { ...f.profile, password: 'SEKRIT-profile-must-not-echo' }]) {
    await f.write(f.profileFile, JSON.stringify(value));
    const previousCalls = f.calls.length;
    const result = await f.run();
    assert.equal(result.stages.postgres.status, 'failed');
    assert.equal(f.calls.slice(previousCalls).some((call) => call.binary === 'docker'), false);
    assert.equal(result.detail.includes('SEKRIT-profile'), false);
    assert.ok(isBackupRetry(path.basename(result.backupSet.path)));
    await absent(path.join(result.backupSet.path, 'noticeos-database.dump'));
    assert.deepEqual(await fs.readFile(path.join(f.destination, 'noticeos-database.dump')), before);
  }
});

test('remote Docker context refuses before Compose contact; dump never inherits app or PG secrets', async (t) => {
  const f = await fixture(t);
  f.control.context = 'tcp://another-host:2376';
  const refused = await f.run({ env: { PATH: '/controlled', DOCKER_CONTEXT: 'synthetic' } });
  assert.equal(refused.stages.postgres.status, 'failed');
  assert.equal(f.calls.some((call) => call.binary === 'docker' && !call.context), false);
  f.control.context = 'unix:///synthetic/docker.sock';
  const result = await f.run({ env: {
    PATH: '/controlled', DOCKER_CONTEXT: 'synthetic', COMPOSE_PROJECT_NAME: 'unrelated',
    PGHOST: 'another-host', PGPASSWORD: 'SEKRIT-pg', DATABASE_URL: 'SEKRIT-url', CREDENTIALS_KEY: 'SEKRIT-key',
  } });
  assert.equal(result.ok, true, result.detail);
  const dump = f.calls.find((call) => call.binary === 'docker' && !call.context);
  assert.deepEqual(dump.options.env, {
    PATH: '/controlled', DOCKER_CONTEXT: 'synthetic',
    NOTICEOS_POSTGRES_SECRETS: f.profile.secretsDir, NOTICEOS_POSTGRES_PORT: String(f.profile.port),
  });
  assert.equal(JSON.stringify(dump.args).includes('SEKRIT'), false);
  assert.equal(JSON.stringify(result).includes('SEKRIT'), false);
});

test('a failed handoff does not prune its last completed offsite set', async (t) => {
  const f = await fixture(t);
  await f.write(path.join(f.offsite, '2026-08-01', 'last-good'), 'last offsite copy');
  const result = await f.run({ fs: { ...fs, cp: () => { throw new Error('Handoff unavailable'); } } });
  assert.equal(result.ok, false);
  assert.equal(result.stages.offsite.status, 'failed');
  assert.equal(await fs.readFile(path.join(f.offsite, '2026-08-01', 'last-good'), 'utf8'), 'last offsite copy');
});

test('a process killed between publication renames retains the previous set and the next failed run recovers it', async (t) => {
  const f = await fixture(t);
  f.control.fail = ({ binary }) => binary === 'sqlite3';
  assert.equal((await f.run()).backupSet.path, f.destination);
  const before = await fs.readFile(path.join(f.destination, 'RESTORE.md'));
  const script = `
    import fs from 'node:fs/promises';
    import { writeSync } from 'node:fs';
    import { fileURLToPath } from 'node:url';
    import { EventEmitter } from 'node:events';
    import { runBackup } from ${JSON.stringify(pathToFileURL(path.resolve('scripts/host-backup.mjs')).href)};
    const settings = JSON.parse(process.argv[1]);
    const spawn = (binary, args, options) => {
      const child = new EventEmitter();
      if (binary === 'docker' && args[0] === 'context') child.stdout = new EventEmitter();
      queueMicrotask(async () => {
        if (child.stdout) child.stdout.emit('data', 'unix:///synthetic/docker.sock');
        else if (binary === 'docker') writeSync(options.stdio[1], Buffer.from('PGDMP complete-new-dump'));
        else if (binary === 'sqlite3') await fs.copyFile(fileURLToPath(args[1]), JSON.parse(args[4].slice('.backup '.length)));
        else {
          const folder = args[4].split('file://')[1].slice(0, -2);
          await fs.mkdir(folder, { recursive: true }); await fs.writeFile(folder + '/snapshot', 'hub');
        }
        child.emit('close', 0, null);
      });
      return child;
    };
    await runBackup(settings, { cloudflareD1: { inventory: async () => null }, spawn, claimNamespace: 'a'.repeat(64), now: () => ${NOW}, fs: { ...fs, rename: async (source, target) => {
      if (target === settings.repoRoot + '/.local/backups/${DAY}') {
        process.send('previous-retained'); await new Promise(() => {});
      }
      return fs.rename(source, target);
    } } });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, JSON.stringify(f.settings)], {
    cwd: path.resolve('.'), stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr.on('data', (data) => { stderr += data.toString(); });
  const exited = new Promise((resolve) => child.once('close', resolve));
  t.after(() => child.kill('SIGKILL'));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Interrupted-publication fixture did not reach its barrier: ${stderr}`)), 10_000);
    child.once('message', () => { clearTimeout(timer); resolve(); });
    child.once('close', () => { clearTimeout(timer); reject(new Error(stderr)); });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
  });
  child.kill('SIGKILL');
  await exited;
  const recovery = path.join(f.backupRoot, `.backup-previous-${DAY}`);
  await absent(f.destination);
  assert.deepEqual(await fs.readFile(path.join(recovery, 'RESTORE.md')), before);
  f.control.fail = ({ binary }) => binary === 'docker';
  const failed = await f.run();
  assert.equal(failed.ok, false);
  assert.ok(isBackupRetry(path.basename(failed.backupSet.path)));
  assert.deepEqual(await fs.readFile(path.join(f.destination, 'RESTORE.md')), before);
  await absent(recovery);
});
