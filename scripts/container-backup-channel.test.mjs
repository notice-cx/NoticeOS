import assert from 'node:assert/strict';
import test from 'node:test';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { atomicJson, completedBackupRequest, readBackupClient, readBackupRequest, validateBackupRequest, finishBackupRequest, requestContainerBackup, containerBackupStatus, tasksExportFile } from './container-backup-channel.mjs';
import { serviceBackupRequest } from './container-backup-worker.mjs';
import { BACKUP_PARTS } from '../packages/contract/src/backup-evidence.mjs';
import { captureWorkflowOutput } from './workflow-output.mjs';
import { runUntilKilled } from './test-fixtures/cut-off-process.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'noticeos-backup-channel-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const transportDir = path.join(root, 'transport');
  await fs.mkdir(transportDir, { mode: 0o700 });
  const file = path.join(root, 'client.json');
  await fs.writeFile(file, JSON.stringify({ format: 'noticeos-backup-client-v1', transportDir }), { mode: 0o600 });
  return { root, file, profile: await readBackupClient(file) };
}

async function requested(profile) {
  const deadline = Date.now() + 2000;
  return await new Promise((resolve, reject) => {
    const check = async () => {
      try {
        const request = await readBackupRequest(profile);
        if (request) { resolve(request); return; }
        if (Date.now() >= deadline) throw new Error('owned request was not published');
        setTimeout(check, 5);
      } catch (error) { reject(error); }
    };
    void check();
  });
}

test('the private channel carries only a generated identity, and completion fences cleanup', async t => {
  const f = await fixture(t);
  const waiting = requestContainerBackup(f.file, { timeoutMs: 2000, intervalMs: 5 });
  const request = await requested(f.profile);
  assert.deepEqual(Object.keys(request).sort(), ['format', 'id']);
  assert.throws(() => validateBackupRequest({ ...request, command: 'unapproved' }), /unavailable/u);
  assert.throws(() => validateBackupRequest({ ...request, path: '/other' }), /unavailable/u);
  await finishBackupRequest(f.profile, request, { ok: true, detail: 'All required stores copied.' });
  assert.deepEqual(await waiting, { ok: true, detail: 'All required stores copied.' });
  assert.deepEqual(await fs.readdir(f.profile.transportDir), ['.client.lock']);
});

test('a request can say only that tasks live in Ntasks, and the worker receives it', async t => {
  const f = await fixture(t);
  const exported = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'ntasks-export-')), 'backup.json');
  t.after(() => fs.rm(path.dirname(exported), { recursive: true, force: true }));
  await fs.writeFile(exported, '{"format":"ntasks-backup-v1"}', { mode: 0o600 });
  const waiting = requestContainerBackup(f.file, { tasks: 'ntasks', tasksExport: exported, timeoutMs: 2000, intervalMs: 5 });
  const request = await requested(f.profile);
  assert.deepEqual(Object.keys(request).sort(), ['format', 'id', 'tasks']);
  assert.equal(request.tasks, 'ntasks');
  for (const tasks of ['dolt', '', null, { store: 'ntasks' }]) assert.throws(() => validateBackupRequest({ ...request, tasks }), /unavailable/u);
  assert.throws(() => validateBackupRequest({ ...request, path: '/other' }), /unavailable/u);
  let executed, carried;
  await serviceBackupRequest(f.profile, async seen => {
    executed = seen;
    carried = { text: await fs.readFile(tasksExportFile(f.profile), 'utf8'), mode: (await fs.stat(tasksExportFile(f.profile))).mode & 0o777 };
    return { ok: true, detail: 'Backup complete.' };
  });
  assert.equal(executed.tasks, 'ntasks');
  assert.deepEqual(carried, { text: '{"format":"ntasks-backup-v1"}', mode: 0o600 }, 'the export travels in the request\'s own private folder');
  assert.deepEqual(await waiting, { ok: true, detail: 'Backup complete.' });
  assert.deepEqual(await fs.readdir(f.profile.transportDir), ['.client.lock'], 'and leaves with it');
  assert.deepEqual(await requestContainerBackup(f.file, { tasks: 'dolt' }),
    { ok: false, detail: 'The backup request names an unknown task store.', stage: 'preparation', cause: 'stage_failed' });
});

test('the worker preserves validated per-run evidence through the channel into execution output', async t => {
  const f = await fixture(t);
  const backup = { version: 1, startedAt: '2026-09-09T04:00:00.000Z', finishedAt: '2026-09-09T04:00:25.000Z', complete: false,
    local: { path: '/state/.local/backups/2026-09-09', context: 'backup-worker', status: 'completed' },
    offsite: { path: '/backup-offsite/backups/2026-09-09', context: 'backup-worker', status: 'blocked' },
    parts: BACKUP_PARTS.map(id => ({ id, status: id === 'assets' ? 'failed' : 'completed', copied: id === 'assets' ? 0 : 1, expected: 1, targets: [], totalTargets: 0 })) };
  const waiting = requestContainerBackup(f.file, { timeoutMs: 2000, intervalMs: 5 });
  const request = await requested(f.profile);
  const expected = { ok: false, detail: 'Asset database backup failed.', stage: 'assets', cause: 'd1_access_denied', provider: { status: 403, code: 10000 }, backup };
  for (const cause of ['unknown_cause', 'd1_access_denied' + 'x'.repeat(1000)]) {
    await assert.rejects(finishBackupRequest(f.profile, request, { ...expected, cause }), /unavailable/u);
  }
  await assert.rejects(finishBackupRequest(f.profile, request, { ...expected, ok: true }), /unavailable/u);
  await assert.rejects(finishBackupRequest(f.profile, request, { ...expected, stage: 'postgres' }), /unavailable/u);
  await serviceBackupRequest(f.profile, async () => ({ ...expected, rawSql: 'private marker' }));
  const result = await waiting;
  assert.deepEqual(result, expected);
  assert.deepEqual(captureWorkflowOutput(result).backup, backup);
  assert.ok(!JSON.stringify(result).includes('private marker'));
});

test('the channel refuses unknown fields inside evidence, without accepting a partial result', async t => {
  const f = await fixture(t);
  const waiting = requestContainerBackup(f.file, { timeoutMs: 2000, intervalMs: 5 });
  const request = await requested(f.profile);
  await assert.rejects(finishBackupRequest(f.profile, request, { ok: true, detail: 'Done', backup: { token: 'private' } }), /unavailable/u);
  await finishBackupRequest(f.profile, request, { ok: false, detail: 'Metadata unavailable' });
  assert.equal((await waiting).ok, false);
});

test('an app from before the count of leftover folders accepts the record of a run that found some', async t => {
  const f = await fixture(t);
  const record = { version: 1, startedAt: '2026-09-09T04:00:00.000Z', finishedAt: '2026-09-09T04:00:25.000Z', complete: true,
    local: { path: '/state/.local/backups/2026-09-09', context: 'backup-worker', status: 'completed' },
    offsite: { path: '/backup-offsite/backups/2026-09-09', context: 'backup-worker', status: 'completed' },
    parts: BACKUP_PARTS.map(id => ({ id, status: 'completed', copied: 1, expected: 1, targets: [], totalTargets: 0 })) };
  const offsiteLeftovers = { folders: 2, unreadable: 1, oldest: '2026-08-02' };
  // Nobody waits any more, so the finished answer stays there to be read.
  const lost = requestContainerBackup(f.file, { timeoutMs: 30, intervalMs: 5 });
  const { id } = await requested(f.profile);
  assert.equal((await lost).cause, 'worker_timeout');
  await serviceBackupRequest(f.profile, async () => ({ ok: true, detail: 'Backup complete.', backup: { ...record, offsiteLeftovers } }));
  const sent = JSON.parse(await fs.readFile(path.join(f.profile.transportDir, 'request.lock', 'response.json'), 'utf8'));

  // That app refuses any other key in `backup`, and ignores a key beside it.
  assert.deepEqual(Object.keys(sent.result.backup), ['version', 'startedAt', 'finishedAt', 'complete', 'local', 'offsite', 'parts']);
  assert.deepEqual(sent.result.offsiteLeftovers, offsiteLeftovers);
  assert.deepEqual(await completedBackupRequest(f.profile, id), { ok: true, detail: 'Backup complete.', backup: { ...record, offsiteLeftovers } });

  await atomicJson(f.profile, 'response.json', { ...sent, result: { ...sent.result, offsiteLeftovers: { folders: 'many' } } }, fs);
  assert.deepEqual(await completedBackupRequest(f.profile, id), { ok: true, detail: 'Backup complete.', backup: record });
});

test('simultaneous requests and a lost worker never remove the in-flight claim', async t => {
  const f = await fixture(t);
  const first = requestContainerBackup(f.file, { timeoutMs: 50, intervalMs: 5 });
  const request = await requested(f.profile);
  const second = await requestContainerBackup(f.file, { timeoutMs: 50, intervalMs: 5 });
  assert.equal(second.ok, false); assert.match(second.detail, /already in progress/u);
  assert.equal(second.stage, 'preparation'); assert.equal(second.cause, 'worker_busy');
  const expired = await first;
  assert.match(expired.detail, /timed out/u);
  assert.equal(expired.stage, 'preparation'); assert.equal(expired.cause, 'worker_timeout');
  assert.equal((await readBackupRequest(f.profile)).id, request.id);
  assert.ok((await fs.lstat(path.join(f.profile.transportDir, 'request.lock'))).isDirectory());
  const third = await requestContainerBackup(f.file, { timeoutMs: 50, intervalMs: 5 });
  assert.equal(third.ok, false); assert.match(third.detail, /already in progress/u);
});

test('an exact finished response permits recovery after a client timeout; failed backup results remain failures', async t => {
  const f = await fixture(t);
  const lost = requestContainerBackup(f.file, { timeoutMs: 30, intervalMs: 5 });
  const previous = await requested(f.profile);
  assert.equal((await lost).ok, false);
  await finishBackupRequest(f.profile, previous, { ok: false, detail: 'The previous complete set was preserved.' });
  const retry = requestContainerBackup(f.file, { timeoutMs: 2000, intervalMs: 5 });
  const deadline = Date.now() + 2000;
  let current;
  while (!(current = await readBackupRequest(f.profile)) || current.id === previous.id) {
    assert.ok(Date.now() < deadline);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  await finishBackupRequest(f.profile, current, { ok: false, detail: 'Database backup failed.' });
  assert.deepEqual(await retry, { ok: false, detail: 'Database backup failed.' });
  assert.deepEqual(await fs.readdir(f.profile.transportDir), ['.client.lock']);
});

test('a finished request that is left behind names its id for the version before this one', async t => {
  const f = await fixture(t);
  const lost = requestContainerBackup(f.file, { timeoutMs: 30, intervalMs: 5 });
  const request = await requested(f.profile);
  assert.equal((await lost).cause, 'worker_timeout');
  await finishBackupRequest(f.profile, request, { ok: true, detail: 'Backup complete.' });
  const owner = path.join(f.profile.transportDir, 'request.lock', 'owner.json');
  assert.deepEqual(JSON.parse(await fs.readFile(owner, 'utf8')), { id: request.id });
  assert.equal((await fs.stat(owner)).mode & 0o777, 0o600);
});

for (const [when, step] of [['right after it made the request folder', 'writeFile'], ['before it wrote the request', 'open'], ['while it clears a finished request', 'rm']]) {
  test(`an app killed ${when} does not block the next backup`, async t => {
    const f = await fixture(t);
    const started = runUntilKilled(t, `import * as fs from 'node:fs/promises';
      import { requestContainerBackup } from './scripts/container-backup-channel.mjs';
      const { file, step } = JSON.parse(process.argv[1]);
      const halt = async (target, ...rest) => {
        if (step === 'rm' && !target.includes('/.completed-')) return await fs.rm(target, ...rest);
        console.log('"halted"');
        return await new Promise(() => {});
      };
      await requestContainerBackup(file, { timeoutMs: 20_000, intervalMs: 5, fs: { ...fs, [step]: halt } });`, { file: f.file, step });
    const serve = async () => { await requested(f.profile); return await serviceBackupRequest(f.profile, async () => ({ ok: true, detail: 'Backup complete.' })); };
    if (step === 'rm') assert.equal(await serve(), true);
    const app = await started;
    assert.equal((await requestContainerBackup(f.file, { timeoutMs: 30, intervalMs: 5 })).cause, 'worker_busy', 'the other app process still runs');
    await app.kill();
    assert.equal((await fs.readdir(f.profile.transportDir)).length, 2, 'the crash left a folder behind');
    const [result] = await Promise.all([requestContainerBackup(f.file, { timeoutMs: 5000, intervalMs: 5 }), serve()]);
    assert.deepEqual(result, { ok: true, detail: 'Backup complete.' });
    assert.deepEqual(await fs.readdir(f.profile.transportDir), ['.client.lock']);
  });
}

test('missing, insecure or symlinked declarations cannot fall through to a host backup', async t => {
  const f = await fixture(t);
  const missing = await requestContainerBackup(path.join(f.root, 'absent'));
  assert.equal(missing.ok, false); assert.match(missing.detail, /not configured or unavailable/u);
  assert.equal(missing.stage, 'preparation'); assert.equal(missing.cause, 'worker_unavailable');
  await fs.chmod(f.file, 0o644);
  await assert.rejects(readBackupClient(f.file), /unavailable/u);
  await fs.chmod(f.file, 0o600);
  const alias = path.join(f.root, 'alias'); await fs.symlink(f.file, alias);
  await assert.rejects(readBackupClient(alias), /unavailable/u);
});

test('an aliased request claim cannot write to or remove another private folder', async t => {
  const f = await fixture(t);
  const other = path.join(f.root, 'other'); await fs.mkdir(other, { mode: 0o700 });
  await fs.writeFile(path.join(other, 'sentinel'), 'preserve', { mode: 0o600 });
  await fs.symlink(other, path.join(f.profile.transportDir, 'request.lock'));
  await assert.rejects(readBackupRequest(f.profile), /unavailable/u);
  assert.equal((await requestContainerBackup(f.file, { timeoutMs: 30, intervalMs: 5 })).ok, false);
  assert.deepEqual(await fs.readdir(other), ['sentinel']);
  assert.equal(await fs.readFile(path.join(other, 'sentinel'), 'utf8'), 'preserve');
});

test('health distinguishes missing declaration, unavailable worker and fresh private heartbeat without probing a foreign PID', async t => {
  const f = await fixture(t);
  assert.deepEqual(await containerBackupStatus(path.join(f.root, 'absent')), { configured: false, available: false, detail: 'Backups need a declared worker.' });
  assert.equal((await containerBackupStatus(f.file)).available, false);
  const now = Date.now();
  const heartbeat = path.join(f.profile.transportDir, 'worker-health.json');
  await fs.writeFile(heartbeat, JSON.stringify({ format: 'noticeos-backup-worker-health-v1', namespace: 'a'.repeat(64),
    pid: 2_000_000_000, ready: true, updatedAt: new Date(now).toISOString() }), { mode: 0o600 });
  assert.equal((await containerBackupStatus(f.file, { now: () => now })).available, true);
  assert.equal((await containerBackupStatus(f.file, { now: () => now + 15001 })).available, false);
  await fs.chmod(heartbeat, 0o644);
  assert.equal((await containerBackupStatus(f.file, { now: () => now })).available, false);
});
