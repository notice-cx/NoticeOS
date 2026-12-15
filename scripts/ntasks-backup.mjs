// ntasks-backup.mjs — the installation's tasks in its nightly backup while
// they live in Ntasks. The runner reads Ntasks's whole store page by page from
// its backup route (GET /api/backup, Ntasks docs/api.md "Backing up the whole
// store") through the installation's task service, and writes one file in the
// format Ntasks's own restore reads (Ntasks tools/migrate `restore`). The
// backup (host-backup.mjs) checks that file and keeps it in the set.

import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const NTASKS_BACKUP_FORMAT = 'ntasks-backup-v3';
const AREA_FORMAT = 'ntasks-backup-v2';
const LEGACY_FORMAT = 'ntasks-backup-v1';
// The route sends a page even for an empty table. Synthesizing a missing
// table as [] would turn an interrupted export into apparent data loss.
const COMMON_TABLES = [
  'repositories', 'custom_fields', 'tasks', 'task_labels', 'task_edges', 'task_external_links',
  'task_comments', 'task_events', 'task_aliases', 'write_receipts',
];
const REQUIRED_TABLES = new Map([
  [NTASKS_BACKUP_FORMAT, ['areas', 'goals', 'goal_criteria', 'goal_observations', 'projects', 'goal_placements', 'maintenance_reviews', ...COMMON_TABLES]],
  [AREA_FORMAT, ['areas', ...COMMON_TABLES]],
  [LEGACY_FORMAT, ['projects', ...COMMON_TABLES]],
]);
/** How many times an export starts again when Ntasks is written to while it is read. */
export const EXPORT_ATTEMPTS = 5;
/** At most this many pages in one export; Ntasks hands out at most 500 rows a page. */
export const EXPORT_PAGES = 20_000;
/** The largest export a backup keeps: the file is read whole to count its rows. */
export const EXPORT_BYTES = 256 * 1024 * 1024;

const TABLE = /^[a-z][a-z0-9_]{0,63}$/u;
const isRow = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

class StoreChanged extends Error {}

// Bound retries across the entire export. Only repeat a read with its
// original cursor. A write invalidates every page.
function resilientReader(service, wait, now) {
  const deadline = now() + 240_000;
  let retries = 0;
  return { async call(request) {
    for (;;) {
      if (now() >= deadline) throw new Error('Ntasks export timed out');
      try {
        const reply = await service.call(request);
        if (![408, 429, 500, 502, 503, 504].includes(reply.status)
          || reply.body?.error === 'database_behind' || retries >= 3) return reply;
      } catch (error) {
        if (retries >= 3 || !['network', 'timeout', 'ingest'].includes(error?.reason)
          || [401, 403].includes(error.status)) throw error;
      }
      await wait(1000 * 2 ** retries++);
    }
  } };
}

function refused(status, body) {
  if (status === 403 && body?.error === 'insufficient_scope') {
    return new Error('the connected Ntasks credential cannot read backups: make a service credential with backup and connect it on the Integrations page', { cause: 'tasks_refused' });
  }
  const known = ['authentication_unavailable', 'database_behind', 'backup_format_upgrade_required', 'invalid_token', 'unauthorized'];
  const reason = known.includes(body?.error) ? ' ' + body.error : '';
  const cause = [401, 403].includes(status) ? 'tasks_refused'
    : status === 503 && body?.error === 'authentication_unavailable' ? 'tasks_check_unavailable' : 'tasks_unavailable';
  return new Error(`Ntasks's backup route answered HTTP ${status}${reason}`, { cause });
}

function requireTables(format, tables) {
  const missing = REQUIRED_TABLES.get(format).filter(table => !Object.hasOwn(tables, table));
  if (missing.length) throw new Error(`the ${format} export is missing tables: ${missing.join(', ')}`);
}

async function readPage(service, format, token) {
  const query = new URLSearchParams();
  if (format !== LEGACY_FORMAT) query.set('format', format);
  if (token !== null) query.set('page', token);
  const { status, body } = await service.call({ method: 'GET', path: '/api/backup' + (query.size ? `?${query}` : '') });
  // Only the two explicit first-page refusals from older servers permit
  // another format. Never downgrade a current store or switch mid-export.
  if (token === null && format === NTASKS_BACKUP_FORMAT && status === 400 && body?.error === 'invalid_request') {
    if (body.detail === 'unknown parameter format; this route takes page') return readPage(service, LEGACY_FORMAT, null);
    if (body.detail === 'unknown backup format') return readPage(service, AREA_FORMAT, null);
  }
  if (status === 409 && body?.error === 'store_changed') throw new StoreChanged();
  if (status !== 200) throw refused(status, body);
  if (body?.format !== format || typeof body.takenAt !== 'string' || !Number.isFinite(Date.parse(body.takenAt))
    || !Array.isArray(body.migrations) || !body.migrations.every((name) => typeof name === 'string')
    || typeof body.table !== 'string' || !TABLE.test(body.table)
    || !Array.isArray(body.rows) || !body.rows.every(isRow)
    || (body.next !== null && (typeof body.next !== 'string' || !body.next.length))) {
    throw new Error('the response is not a page of an Ntasks backup');
  }
  return body;
}

/** Probe the same first page and format that the nightly export will use. */
export function firstNtasksBackupPage(service) {
  return readPage(service, NTASKS_BACKUP_FORMAT, null);
}

async function collect(service, maxBytes) {
  const tables = Object.create(null);
  const first = await firstNtasksBackupPage(service);
  let body = first;
  let bytes = 0;
  for (let pages = 1; pages <= EXPORT_PAGES; pages += 1) {
    if (pages > 1) body = await readPage(service, first.format, body.next);
    if (body.takenAt !== first.takenAt || body.migrations.length !== first.migrations.length
      || body.migrations.some((name, index) => name !== first.migrations[index])) {
      throw new Error(`page ${pages} of Ntasks's backup is from another export than the first`);
    }
    // The file holds at least these bytes (a page's rows without its brackets,
    // since a table's pages share one list), so an export past the bound stops
    // here, not after it is written.
    bytes += Buffer.byteLength(JSON.stringify(body.rows)) - 2;
    if (bytes > maxBytes) throw new Error(`Ntasks's backup is larger than ${maxBytes} bytes`);
    const rows = tables[body.table] ??= [];
    for (const row of body.rows) rows.push(row);
    if (body.next === null) {
      requireTables(first.format, tables);
      return { format: first.format, takenAt: first.takenAt, migrations: [...first.migrations], tables };
    }
  }
  throw new Error(`Ntasks's backup runs past ${EXPORT_PAGES} pages`);
}

/** The rows of each table, by table name. */
export function rowCounts(tables) {
  return Object.fromEntries(Object.entries(tables).map(([table, rows]) => [table, rows.length]));
}

/**
 * Reads Ntasks's whole store and writes it to `file` (mode 600, never over an
 * existing file). Starts again, EXPORT_ATTEMPTS times at most, when Ntasks is
 * written to while the pages are read. Throws with the reason when no whole
 * export was taken.
 */
export async function pullNtasksBackup(service, file, { attempts = EXPORT_ATTEMPTS, maxBytes = EXPORT_BYTES, fs: io = fs, wait = delay, now = Date.now } = {}) {
  const reader = resilientReader(service, wait, now);
  for (let attempt = 1; ; attempt += 1) {
    let backup;
    try { backup = await collect(reader, maxBytes); }
    catch (error) {
      if (!(error instanceof StoreChanged)) throw error;
      if (attempt >= attempts) throw new Error(`Ntasks was written to during each of ${attempts} attempts, so no task export was taken`, { cause: 'tasks_changed' });
      await wait(Math.min(30_000, 5000 * 2 ** (attempt - 1)));
      continue;
    }
    await io.writeFile(file, JSON.stringify(backup), { flag: 'wx', mode: 0o600 });
    return { takenAt: backup.takenAt, rows: rowCounts(backup.tables), attempts: attempt };
  }
}

/**
 * One backup run's export in a private folder under `parent`: `{ dir, file }`
 * when Ntasks gave a whole export, `{ dir, error }` with the reason when not,
 * `dir` null when no folder was made. Never throws, so a failed export fails
 * only the backup's task part. The caller removes `dir` once the backup has
 * kept the file.
 */
export async function takeNtasksExport(service, parent, { fs: io = fs, ...options } = {}) {
  let dir = null;
  try {
    await io.mkdir(parent, { recursive: true, mode: 0o700 });
    dir = await io.mkdtemp(path.join(parent, 'ntasks-export-'));
    const file = path.join(dir, 'backup.json');
    return { dir, file, ...await pullNtasksBackup(service, file, { fs: io, ...options }) };
  } catch (error) {
    return { dir, error: String(error?.message ?? error).slice(0, 300),
      cause: ['tasks_refused', 'tasks_changed', 'tasks_check_unavailable'].includes(error?.cause) ? error.cause : 'tasks_unavailable' };
  }
}

/**
 * Checks that `file` is a private file holding one whole Ntasks backup, and
 * answers when it was taken, the store's migrations and the rows of each
 * table. Throws with the reason otherwise.
 */
/**
 * The bytes of `file`, read through one descriptor opened without following
 * a link or waiting on a special file, so what is checked is what is read:
 * a private regular file of at most `maxBytes`, or a throw with the reason.
 */
export async function readPrivateExport(file, { fs: io = fs, maxBytes = EXPORT_BYTES } = {}) {
  let handle;
  try { handle = await io.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch (error) {
    if (error?.code === 'ENOENT') throw new Error('no Ntasks export came with this backup; the runner\'s log names why');
    if (error?.code === 'ELOOP') throw new Error('the Ntasks export is not a private file');
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077)) throw new Error('the Ntasks export is not a private file');
    const larger = new Error(`the Ntasks export is larger than ${maxBytes} bytes`);
    if (stat.size > maxBytes) throw larger;
    // Bounded by what is read, not by the size above: the file may grow.
    const chunks = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.allocUnsafe(Math.min(1 << 20, maxBytes + 1 - total));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) return Buffer.concat(chunks, total);
      total += bytesRead;
      if (total > maxBytes) throw larger;
      chunks.push(chunk.subarray(0, bytesRead));
    }
  } finally { await handle.close(); }
}

/**
 * When an export was taken, the store's migrations and the rows of each
 * table, after checking `bytes` hold one whole Ntasks backup; throws with
 * the reason otherwise.
 */
export function parseNtasksBackup(bytes) {
  let value;
  try { value = JSON.parse(bytes.toString('utf8')); }
  catch { throw new Error('the Ntasks export is not JSON'); }
  const tables = value?.tables;
  if (!REQUIRED_TABLES.has(value?.format) || typeof value.takenAt !== 'string' || !Number.isFinite(Date.parse(value.takenAt))
    || !Array.isArray(value.migrations) || !value.migrations.every((name) => typeof name === 'string')
    || !isRow(tables) || Object.keys(tables).length === 0
    || !Object.entries(tables).every(([table, rows]) => TABLE.test(table) && Array.isArray(rows) && rows.every(isRow))) {
    throw new Error('the Ntasks export is not a whole supported Ntasks backup');
  }
  // Older saved sets may predate tables added during their format's lifetime.
  if (value.format === NTASKS_BACKUP_FORMAT) requireTables(value.format, tables);
  return { format: value.format, takenAt: value.takenAt, migrations: value.migrations, rows: rowCounts(tables), bytes: bytes.length };
}

/** readPrivateExport, then parseNtasksBackup. */
export async function readNtasksBackup(file, options = {}) {
  return parseNtasksBackup(await readPrivateExport(file, options));
}
