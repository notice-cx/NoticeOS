// Published analytical generations are immutable. Backup pins their manifest
// closure without taking over a writer's process-local lock.
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { reportNamesRecord } from './backup-retention.mjs';

const FORMAT = 'noticeos-analytical-history-backup/1';
const MANIFEST = /^\d{8}\.json$/u;
const HASH = /^[0-9a-f]{64}$/u;
const DATA = /^data\/[a-z0-9][a-z0-9-]*\/[a-zA-Z0-9_-]+\/([0-9a-f]{32})\.parquet$/u;

export function analyticalHistoryDirectory(settings) {
  const relative = settings.analyticalHistoryDirectory;
  if (relative === undefined || relative === null) return null;
  if (typeof relative !== 'string' || relative.includes('\\') || relative.includes('\0')
    || path.isAbsolute(relative) || relative.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('analyticalHistoryDirectory must name a folder inside the installation directory.');
  }
  return relative;
}

async function regularPath(root, relative, io, directory = false) {
  let current = root;
  const rootStat = await io.lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('History requires a regular source directory.');
  const parts = relative ? relative.split('/') : [];
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = await io.lstat(current);
    const folder = directory || index < parts.length - 1;
    if (stat.isSymbolicLink() || (folder ? !stat.isDirectory() : !stat.isFile())) {
      throw new Error('History paths must contain only regular directories and files.');
    }
  }
  return current;
}

function unchanged(before, after) {
  return ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every(key => before[key] === after[key]);
}

async function digestFile(file, io, output) {
  const handle = await io.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  let target;
  try {
    const before = await handle.stat();
    if (!before.isFile()) throw new Error('History requires regular files.');
    if (output) target = await io.open(output, 'wx', 0o600);
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(1024 * 1024);
    let bytes = 0;
    for (;;) {
      const read = await handle.read(buffer, 0, buffer.length, null);
      if (!read.bytesRead) break;
      const chunk = buffer.subarray(0, read.bytesRead);
      hash.update(chunk);
      if (target) await target.writeFile(chunk);
      bytes += read.bytesRead;
    }
    if (!unchanged(before, await handle.stat())) throw new Error('A captured history file changed during backup.');
    if (target) await target.sync();
    return { bytes, sha256: hash.digest('hex') };
  } finally {
    await target?.close();
    await handle.close();
  }
}

async function manifestBytes(file, io) {
  const handle = await io.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error('History manifest is not a bounded regular file.');
    const bytes = await handle.readFile();
    if (!unchanged(stat, await handle.stat())) throw new Error('A captured history manifest changed during backup.');
    return bytes;
  } finally { await handle.close(); }
}

const heldKey = file => JSON.stringify([file.workspaceId, file.table, file.path, file.bytes, file.sha256, file.fingerprint]);

async function snapshot(root, io, names) {
  const { HISTORY_FORMAT, contentOf, generationFile } = await import('./history-files.mjs');
  await regularPath(root, 'generations', io, true);
  names ??= (await io.readdir(path.join(root, 'generations'))).filter(name => MANIFEST.test(name)).sort();
  if (!names.length) throw new Error('Configured analytical history has no published generation.');
  const manifests = [];
  const files = new Map();
  const heldFiles = new Map();
  for (const name of names) {
    const relative = `generations/${name}`;
    const bytes = await manifestBytes(await regularPath(root, relative, io), io);
    const manifest = JSON.parse(bytes.toString('utf8'));
    if (manifest.format !== HISTORY_FORMAT || !Number.isSafeInteger(manifest.generation) || manifest.generation < 1
      || generationFile(manifest.generation) !== name || !Array.isArray(manifest.datasets)
      || (manifest.tables !== undefined && !Array.isArray(manifest.tables?.datasets))
      || manifest.content !== contentOf(manifest)) throw new Error('History generation is incomplete or has changed content.');
    const datasets = [manifest.sources, ...manifest.datasets, ...(manifest.tables?.datasets ?? [])].filter(Boolean);
    for (const dataset of datasets) {
      if (!Array.isArray(dataset.files) || !Number.isSafeInteger(dataset.rows) || dataset.rows < 0) throw new Error('History dataset is incomplete.');
      let rows = 0;
      for (const file of dataset.files) {
        const match = DATA.exec(file.path);
        if (!match || match[1] !== file.fingerprint || !HASH.test(file.sha256)
          || !Number.isSafeInteger(file.bytes) || file.bytes <= 0 || !Number.isSafeInteger(file.rows) || file.rows < 0) {
          throw new Error('History file declaration is incomplete or unsafe.');
        }
        const record = { path: file.path, bytes: file.bytes, sha256: file.sha256, fingerprint: file.fingerprint };
        if (files.has(file.path) && JSON.stringify(files.get(file.path)) !== JSON.stringify(record)) throw new Error('History generations disagree about a shared file.');
        files.set(file.path, record);
        if (manifest.tables?.datasets.includes(dataset)) {
          if (typeof manifest.tables.workspaceId !== 'string' || !manifest.tables.workspaceId
            || typeof dataset.table !== 'string' || !dataset.table) throw new Error('Held table identity is incomplete.');
          const held = { workspaceId: manifest.tables.workspaceId, table: dataset.table, ...record };
          heldFiles.set(heldKey(held), held);
        }
        rows += file.rows;
      }
      if (rows !== dataset.rows) throw new Error('History dataset row counts disagree with its files.');
    }
    manifests.push({ path: relative, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), content: manifest.content, generation: manifest.generation, body: bytes });
  }
  return { manifests, files: [...files.values()].sort((left, right) => left.path.localeCompare(right.path)),
    heldFiles: [...heldFiles.values()].sort((left, right) => heldKey(left).localeCompare(heldKey(right))) };
}

function inventory(pinned) {
  return {
    format: FORMAT, complete: true,
    generations: pinned.manifests.map(({ body: _body, ...record }) => record),
    files: pinned.files,
    heldFiles: pinned.heldFiles,
  };
}

/** Verify the entire captured closure, including each generation's own format
 * and content fingerprint. New unrelated files are never treated as datasets. */
export async function verifyAnalyticalHistoryBackup(root, { io = fs, expected } = {}) {
  const receipt = JSON.parse((await manifestBytes(await regularPath(root, 'custody.json', io), io)).toString('utf8'));
  if (receipt.format !== FORMAT || receipt.complete !== true || !Array.isArray(receipt.generations) || !Array.isArray(receipt.files)) throw new Error('History custody is incomplete.');
  const pinned = await snapshot(root, io);
  const actual = inventory(pinned);
  if (JSON.stringify(receipt) !== JSON.stringify(actual) || (expected && JSON.stringify(actual) !== JSON.stringify(expected))) throw new Error('History custody does not match the captured generation closure.');
  for (const file of actual.files) {
    const found = await digestFile(await regularPath(root, file.path, io), io);
    if (found.bytes !== file.bytes || found.sha256 !== file.sha256) throw new Error('History Parquet bytes do not match their generation manifest.');
  }
  return actual;
}

/** A set whose own files are cut off, changed or missing, so that nobody can tell which
 * archived table files it holds. `directory` is the set. A disk or permission error is not this. */
export class DamagedSetError extends Error {
  constructor(directory, message, options) {
    super(message, options);
    this.directory = directory;
  }
}

/** The damage of a set whose `backup.json` is gone, although it had one. */
export const missingRecord = directory =>
  new DamagedSetError(directory, `The backup.json of the set ${path.basename(directory)} is missing.`);

/** The archived table files that a set holds, each checked. An error names the set.
 * `recorded` has the sets whose `backup.json` this run has read. */
export async function heldCoverage(directory, { io = fs, recorded = new Set() } = {}) {
  const name = path.basename(directory);
  try { return await readHeldCoverage(directory, io, recorded); }
  catch (error) {
    if (error instanceof DamagedSetError) throw error;
    // A missing file is damage too. Any other code tells that the disk did not answer.
    if (!error.code || ['ENOENT', 'ENOTDIR'].includes(error.code)) {
      const reason = error.path ? `${path.relative(directory, error.path) || 'its folder'} is missing` : error.message.replace(/\.$/u, '');
      throw new DamagedSetError(directory, `The archived history of the set ${name} can't be checked (${reason}).`, { cause: error });
    }
    throw Object.assign(new Error(`${name}: ${error.message}`, { cause: error }), { code: error.code, directory });
  }
}

async function readHeldCoverage(directory, io, recorded) {
  // A set holds nothing only when a listing of its folder and a read of its
  // record both show that. On a disk that is away for a moment a file is not
  // found, or the listing is empty, although the set is whole.
  const names = await io.readdir(directory);
  const historyExists = names.includes('history');
  let record;
  try { record = await io.readFile(path.join(directory, 'backup.json'), 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT' || historyExists || names.includes('backup.json')) throw error;
    if (recorded.has(directory) || (names.includes('RESTORE.md')
      && reportNamesRecord(await io.readFile(path.join(directory, 'RESTORE.md'), 'utf8')))) throw missingRecord(directory);
    return [];
  }
  recorded.add(directory);
  let marker;
  try { marker = JSON.parse(record); }
  catch (error) { throw new DamagedSetError(directory, `The backup.json of the set ${path.basename(directory)} is damaged.`, { cause: error }); }
  if (marker?.format !== 'noticeos-backup-v1' || marker.analyticalHistory === undefined) {
    if (historyExists) throw new Error('its backup.json does not describe it');
    return [];
  }
  // A different store may have failed. Only verified history can cover held files.
  const otherFailure = marker.complete === false && Array.isArray(marker.failed)
    && marker.failed.length > 0 && !marker.failed.includes('history');
  if (marker.complete !== true && !otherFailure) throw new Error('its backup.json calls it incomplete');
  const verified = await verifyAnalyticalHistoryBackup(path.join(directory, 'history'), { io, expected: marker.analyticalHistory });
  return verified.heldFiles.map(heldKey);
}

/** Whether `next` holds every archived table file of `previous`, so that `previous` can go. */
export async function coversAnalyticalHistory(previous, next, options) {
  const required = await heldCoverage(previous, options);
  const replacement = new Set(await heldCoverage(next, options));
  return required.every(key => replacement.has(key));
}

/** Dated rotation can remove redundant custody, never the last verified copy
 * of a held-table file. `coverage` has what each set holds (`heldCoverage`) by the
 * set's name. The newest set covering any still-uncovered file stays. */
export function retainedAnalyticalHistoryDates(coverage, retained) {
  const keep = new Set(retained);
  const covered = new Set([...keep].flatMap(name => coverage.get(name) ?? []));
  for (const name of [...coverage.keys()].sort().reverse()) {
    const keys = coverage.get(name);
    if (keys.some(key => !covered.has(key))) {
      keep.add(name);
      for (const key of keys) covered.add(key);
    }
  }
  return keep;
}

/** Copy all generations published at snapshot start and every file they name.
 * A newer immutable generation can appear while copying; captured mutations,
 * removals, or damaged files fail. No source files or writer locks are changed. */
export async function backupAnalyticalHistory({ installation, relative, output, io = fs }) {
  relative = analyticalHistoryDirectory({ analyticalHistoryDirectory: relative });
  if (relative === null) throw new Error('An analytical history source must be declared.');
  const source = await regularPath(installation, relative, io, true);
  const resolvedOutput = path.resolve(output);
  if (source === resolvedOutput || resolvedOutput.startsWith(source + path.sep) || source.startsWith(resolvedOutput + path.sep)) {
    throw new Error('History source and backup destination must be separate folders.');
  }
  const pinned = await snapshot(source, io);
  const receipt = inventory(pinned);
  await io.mkdir(output, { mode: 0o700 });
  for (const file of pinned.files) {
    const from = await regularPath(source, file.path, io);
    const target = path.join(output, file.path);
    await io.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const found = await digestFile(from, io, target);
    if (found.bytes !== file.bytes || found.sha256 !== file.sha256) throw new Error('History Parquet bytes do not match their generation manifest.');
  }
  await io.mkdir(path.join(output, 'generations'), { mode: 0o700 });
  for (const manifest of pinned.manifests) await io.writeFile(path.join(output, manifest.path), manifest.body, { flag: 'wx', mode: 0o600 });
  const checked = inventory(await snapshot(source, io, pinned.manifests.map(manifest => path.basename(manifest.path))));
  if (JSON.stringify(checked) !== JSON.stringify(receipt)) throw new Error('Captured history generations changed during backup.');
  for (const file of pinned.files) {
    const found = await digestFile(await regularPath(source, file.path, io), io);
    if (found.bytes !== file.bytes || found.sha256 !== file.sha256) throw new Error('A captured history file changed before backup completed.');
  }
  await io.writeFile(path.join(output, 'custody.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return verifyAnalyticalHistoryBackup(output, { io, expected: receipt });
}
