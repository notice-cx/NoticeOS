import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { EXPORT_ATTEMPTS, NTASKS_BACKUP_FORMAT, pullNtasksBackup, readNtasksBackup, readPrivateExport, takeNtasksExport } from './ntasks-backup.mjs';

// scripts/ntasks-backup.mjs: Ntasks's whole store, read page by page through a
// scripted task service and written in the file format Ntasks's restore reads.

const TAKEN = '2026-11-07T04:00:00.000Z';
const MIGRATIONS = ['0001_tasks.sql', '0002_history.sql'];
const page = (table, rows, next) => ({ format: NTASKS_BACKUP_FORMAT, takenAt: TAKEN, migrations: MIGRATIONS, table, rows, next });
const TABLES = {
  areas: [{ id: 'a1', prefix: 'ex' }], goals: [{ id: 'g1', area_id: 'a1' }],
  goal_criteria: [{ goal_id: 'g1', criterion_version: 1 }], goal_observations: [{ goal_id: 'g1', version: 2 }],
  repositories: [], custom_fields: [], tasks: [{ id: 'ex-1' }, { id: 'ex-2' }, { id: 'ex-3' }],
  projects: [{ root_task_id: 'ex-1' }], goal_placements: [{ root_task_id: 'ex-1', goal_id: 'g1' }],
  task_labels: [], task_edges: [], task_external_links: [], task_comments: [], task_events: [],
  maintenance_reviews: [], task_aliases: [], write_receipts: [],
};
const COUNTS = Object.fromEntries(Object.entries(TABLES).map(([name, rows]) => [name, rows.length]));
const entries = Object.entries(TABLES).flatMap(([name, rows]) => name === 'tasks'
  ? [[name, rows.slice(0, 2)], [name, rows.slice(2)]] : [[name, rows]]);
const tokens = entries.map((_, index) => index === 0 ? null : `page-${index}`);
const PAGES = Object.fromEntries(entries.map(([name, rows], index) =>
  [tokens[index] ?? '', page(name, rows, tokens[index + 1] ?? null)]));

function ntasks(answer = (token) => ({ status: 200, body: PAGES[token ?? ''] })) {
  const asked = [];
  return { asked, service: { call: async ({ method, path: target }) => {
    assert.equal(method, 'GET');
    const url = new URL(target, 'https://ntasks.example.com');
    assert.equal(url.pathname, '/api/backup');
    assert.equal(url.searchParams.get('format'), 'ntasks-backup-v3');
    asked.push(url.searchParams.get('page'));
    return answer(url.searchParams.get('page'));
  } } };
}

async function scratch(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ntasks-backup-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('every page of the store is put together in one private file Ntasks\'s restore reads', async (t) => {
  const dir = await scratch(t);
  const { service, asked } = ntasks();
  const file = path.join(dir, 'backup.json');
  assert.deepEqual(await pullNtasksBackup(service, file), { takenAt: TAKEN, rows: COUNTS, attempts: 1 });
  assert.deepEqual(asked, tokens);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { format: 'ntasks-backup-v3', takenAt: TAKEN, migrations: MIGRATIONS, tables: TABLES });
  assert.deepEqual(await readNtasksBackup(file), { format: 'ntasks-backup-v3', takenAt: TAKEN, migrations: MIGRATIONS, rows: COUNTS,
    bytes: (await fs.stat(file)).size });
  await assert.rejects(pullNtasksBackup(service, file), { code: 'EEXIST' }, 'an export never writes over a file');
});

test('an older server can select only its own format before the first page, kept through restore', async t => {
  const dir = await scratch(t);
  for (const [format, detail, table] of [
    ['ntasks-backup-v1', 'unknown parameter format; this route takes page', 'projects'],
    ['ntasks-backup-v2', 'unknown backup format', 'areas'],
  ]) {
    const file = path.join(dir, format);
    const names = [table, 'repositories', 'custom_fields', 'tasks', 'task_labels', 'task_edges', 'task_external_links',
      'task_comments', 'task_events', 'task_aliases', 'write_receipts'];
    const service = { call: async ({ path: target }) => {
      const query = new URL(target, 'https://ntasks.example.com').searchParams;
      if (query.get('format') === 'ntasks-backup-v3') {
        assert.equal(query.has('page'), false);
        return { status: 400, body: { error: 'invalid_request', detail } };
      }
      assert.equal(query.get('format'), table === 'projects' ? null : format);
      const index = Number(query.get('page'));
      const body = page(names[index], [], index === names.length - 1 ? null : String(index + 1));
      return { status: 200, body: { ...body, format } };
    } };
    await pullNtasksBackup(service, file);
    assert.equal((await readNtasksBackup(file)).format, format);
  }
});

test('the size bound counts a table\'s rows once across its pages, and the file holds at least that', async (t) => {
  const dir = await scratch(t);
  const rowBytes = Object.values(PAGES).reduce((sum, { rows }) => sum + Buffer.byteLength(JSON.stringify(rows)) - 2, 0);
  const fits = path.join(dir, 'fits.json');
  await pullNtasksBackup(ntasks().service, fits, { maxBytes: rowBytes });
  assert.ok((await fs.stat(fits)).size >= rowBytes);
  await assert.rejects(pullNtasksBackup(ntasks().service, path.join(dir, 'over.json'), { maxBytes: rowBytes - 1 }), new RegExp(`larger than ${rowBytes - 1} bytes`, 'u'));
});

test('a store written to while it is read is read again, and refused after the last attempt', async (t) => {
  const dir = await scratch(t);
  let changes = 3;
  const waits = [];
  const options = { wait: async ms => { waits.push(ms); } };
  const changing = ntasks((token) => token === tokens[1] && changes-- > 0
    ? { status: 409, body: { error: 'store_changed' } } : { status: 200, body: PAGES[token ?? ''] });
  assert.equal((await pullNtasksBackup(changing.service, path.join(dir, 'once.json'), options)).attempts, 4);
  assert.deepEqual(waits, [5000, 10000, 20000]);
  assert.deepEqual((await readNtasksBackup(path.join(dir, 'once.json'))).rows, COUNTS);
  const busy = ntasks((token) => token === null ? { status: 200, body: PAGES[''] } : { status: 409, body: { error: 'store_changed' } });
  await assert.rejects(pullNtasksBackup(busy.service, path.join(dir, 'busy.json'), options), new RegExp(`each of ${EXPORT_ATTEMPTS} attempts`, 'u'));
  await assert.rejects(fs.access(path.join(dir, 'busy.json')), { code: 'ENOENT' });
});

test('an unavailable verifier retries only the same page and credential refusals stop immediately', async t => {
  const dir = await scratch(t);
  const options = { wait: async () => {} };
  let outage = true;
  const temporary = ntasks(token => {
    if (token === tokens[1] && outage) {
      outage = false;
      return { status: 503, body: { error: 'authentication_unavailable' } };
    }
    return { status: 200, body: PAGES[token ?? ''] };
  });
  const result = await takeNtasksExport(temporary.service, dir, options);
  assert.deepEqual(result.rows, COUNTS);
  assert.deepEqual(temporary.asked.slice(0, 3), [null, tokens[1], tokens[1]]);
  for (const [status, error, count] of [[401, 'invalid_token', 1], [403, 'insufficient_scope', 1],
    [503, 'database_behind', 1], [503, 'authentication_unavailable', 4]]) {
    const mock = ntasks(() => ({ status, body: { error, detail: 'private diagnostic' } }));
    const failed = await takeNtasksExport(mock.service, dir, options);
    assert.equal(mock.asked.length, count);
    assert.doesNotMatch(failed.error, /private diagnostic/);
    assert.equal(failed.file, undefined);
  }
});

test('a refused or malformed export says why and leaves no file', async (t) => {
  const dir = await scratch(t);
  for (const [answer, reason] of [
    [() => ({ status: 403, body: { error: 'insufficient_scope' } }), /cannot read backups: make a service credential with backup/u],
    [() => ({ status: 500, body: { error: 'internal', detail: 'boom' } }), /answered HTTP 500$/u],
    [() => ({ status: 409, body: { error: 'backup_format_upgrade_required' } }), /409 backup_format_upgrade_required/u],
    [(token) => ({ status: 200, body: token === null ? PAGES[''] : { ...PAGES[token], takenAt: '2026-11-07T05:00:00.000Z' } }), /from another export/u],
    [(token) => ({ status: 200, body: token === null ? PAGES[''] : { ...PAGES[token], format: 'ntasks-backup-v1' } }), /not a page/u],
    [() => ({ status: 200, body: { ...PAGES[''], next: null } }), /missing tables: goals/u],
    [() => ({ status: 200, body: { ...PAGES[''], table: '../etc' } }), /not a page of an Ntasks backup/u],
  ]) {
    const exported = await takeNtasksExport(ntasks(answer).service, dir, { wait: async () => {} });
    assert.match(exported.error, reason);
    assert.equal(exported.file, undefined);
    assert.deepEqual(await fs.readdir(exported.dir), []);
  }
  const unanswered = { call: async () => { throw new Error('Ntasks did not answer (network)'); } };
  assert.match((await takeNtasksExport(unanswered, dir)).error, /did not answer/u);
  const large = await takeNtasksExport(ntasks().service, dir, { maxBytes: 20 });
  assert.match(large.error, /larger than 20 bytes/u, 'an export past the bound stops before it is written');
  assert.deepEqual(await fs.readdir(large.dir), []);
});

test('an export folder that cannot be made fails the export alone, with the reason', async (t) => {
  const dir = await scratch(t);
  const blocker = path.join(dir, 'a-file');
  await fs.writeFile(blocker, '');
  const { service, asked } = ntasks();
  const exported = await takeNtasksExport(service, path.join(blocker, 'task-export'));
  assert.equal(exported.dir, null);
  assert.equal(exported.file, undefined);
  assert.match(exported.error, /ENOTDIR|EEXIST/u);
  assert.deepEqual(asked, [], 'Ntasks is not read');
});

test('a backup keeps only a private file holding one whole export', async (t) => {
  const dir = await scratch(t);
  await assert.rejects(readNtasksBackup(path.join(dir, 'missing.json')), /no Ntasks export came with this backup/u);
  const write = async (name, value, mode = 0o600) => {
    const file = path.join(dir, name);
    await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value), { mode });
    await fs.chmod(file, mode);
    return file;
  };
  const whole = { format: NTASKS_BACKUP_FORMAT, takenAt: TAKEN, migrations: MIGRATIONS, tables: TABLES };
  await assert.rejects(readNtasksBackup(await write('shared.json', whole, 0o644)), /not a private file/u);
  await assert.rejects(readNtasksBackup(await write('text.json', 'not json')), /not JSON/u);
  await assert.rejects(readNtasksBackup(await write('other.json', { ...whole, format: 'other' })), /not a whole/u);
  const partial = { ...TABLES };
  delete partial.goal_placements;
  await assert.rejects(readNtasksBackup(await write('partial.json', { ...whole, tables: partial })), /missing tables: goal_placements/u);
  await assert.rejects(readNtasksBackup(await write('empty.json', { ...whole, tables: {} })), /not a whole/u);
  await assert.rejects(readNtasksBackup(await write('big.json', whole), { maxBytes: 10 }), /larger than 10 bytes/u);
  const link = path.join(dir, 'link.json');
  await fs.symlink(await write('target.json', whole), link);
  await assert.rejects(readNtasksBackup(link), /not a private file/u);
});

test('an export is read through one opened file: no link, no special file, and no more than the bound however it grows', async (t) => {
  const dir = await scratch(t);
  const fifo = path.join(dir, 'pipe');
  execFileSync('mkfifo', ['-m', '600', fifo]);
  await assert.rejects(readPrivateExport(fifo), /not a private file/u, 'a pipe is refused without waiting on a writer');
  const opened = [];
  const growing = { open: async (file, flags) => {
    opened.push(flags);
    return { stat: async () => ({ isFile: () => true, nlink: 1, mode: 0o100600, size: 4 }),
      read: async (buffer, offset, length) => { buffer.fill(32, offset, offset + length); return { bytesRead: length }; },
      close: async () => {} };
  } };
  await assert.rejects(readPrivateExport('/export', { fs: growing, maxBytes: 64 }), /larger than 64 bytes/u);
  assert.ok(opened[0] & fs.constants.O_NOFOLLOW, 'opened without following a link');
});
