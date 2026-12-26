import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readBackupClient, requestContainerBackup, readBackupRequest } from './container-backup-channel.mjs';
import { endCutOffRequest, serviceBackupRequest, takeWorkerLock } from './container-backup-worker.mjs';
import { runUntilKilled } from './test-fixtures/cut-off-process.mjs';

async function fixture(t, { timeoutMs = 2000 } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'noticeos-backup-worker-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const transportDir = path.join(root, 'transport'); await fs.mkdir(transportDir, { mode: 0o700 });
  const file = path.join(root, 'client.json');
  await fs.writeFile(file, JSON.stringify({ format: 'noticeos-backup-client-v1', transportDir }), { mode: 0o600 });
  const profile = await readBackupClient(file);
  const waiting = requestContainerBackup(file, { timeoutMs, intervalMs: 5 });
  await new Promise((resolve, reject) => {
    // A request is synced to the disk before it can be read, which a busy test machine can hold up for seconds.
    const deadline = Date.now() + 15_000;
    const check = async () => {
      try {
        if (await readBackupRequest(profile)) { resolve(); return; }
        if (Date.now() >= deadline) throw new Error('request missing');
        setTimeout(check, 5);
      } catch (error) { reject(error); }
    }; void check();
  });
  return { file, profile, waiting };
}

test('two workers cannot execute one request twice', async t => {
  const f = await fixture(t);
  let calls = 0, release;
  const blocked = new Promise(resolve => { release = resolve; });
  const execute = async () => { calls++; await blocked; return { ok: true, detail: 'All required stages completed.' }; };
  const workers = [serviceBackupRequest(f.profile, execute), serviceBackupRequest(f.profile, execute)];
  await new Promise(resolve => setImmediate(resolve));
  release();
  assert.equal((await Promise.all(workers)).filter(Boolean).length, 1);
  assert.equal(calls, 1);
  assert.equal((await f.waiting).ok, true);
  assert.deepEqual(await fs.readdir(f.profile.transportDir), ['.client.lock']);
});

test('a failed worker returns failure without raw diagnostics and retires only after completion', async t => {
  const f = await fixture(t);
  await serviceBackupRequest(f.profile, async () => { throw new Error('synthetic private diagnostic'); });
  const result = await f.waiting;
  assert.equal(result.ok, false);
  assert.match(result.detail, /previous complete set was preserved/u);
  assert.doesNotMatch(result.detail, /private diagnostic/u);
});

test('an existing worker claim is never inferred dead or removed', async t => {
  const f = await fixture(t);
  await fs.mkdir(path.join(f.profile.transportDir, 'request.lock/worker.lock'), { mode: 0o700 });
  assert.equal(await serviceBackupRequest(f.profile, async () => assert.fail('must not execute')), false);
  // Finish through the channel only to clean this owned fixture; service
  // itself neither cleared the claim nor claimed a complete backup.
  const { finishBackupRequest } = await import('./container-backup-channel.mjs');
  await finishBackupRequest(f.profile, await readBackupRequest(f.profile), { ok: false, detail: 'Explicit owned fixture cleanup.' });
  assert.equal((await f.waiting).ok, false);
});

test('a finished request removed between two reads leaves the worker running', async t => {
  const steps = {
    'before the claim is read': { lstat: file => file.endsWith('/request.lock') },
    'before the worker is named': { open: file => file.includes('/.worker.json-') },
    'before the claim is taken': { mkdir: file => file.endsWith('/worker.lock') },
  };
  for (const [name, step] of Object.entries(steps)) await t.test(name, async t => {
    const f = await fixture(t);
    const { finishBackupRequest } = await import('./container-backup-channel.mjs');
    const [[method, matches]] = Object.entries(step);
    // The channel reads the claim twice before the worker does: once for the request, once for its response.
    let reads = method === 'lstat' ? 2 : 0;
    let removed = false;
    const io = { ...fs, [method]: async (file, ...rest) => {
      if (!removed && matches(file) && reads-- === 0) {
        removed = true;
        await finishBackupRequest(f.profile, await readBackupRequest(f.profile), { ok: true, detail: 'All required stages completed.' });
        assert.equal((await f.waiting).ok, true);
      }
      return fs[method](file, ...rest);
    } };
    const served = await serviceBackupRequest(f.profile, async () => assert.fail('a finished request must not execute'),
      { fs: io, holder: 'synthetic-worker' });
    assert.equal(removed, true);
    assert.equal(served, false);
    assert.deepEqual(await fs.readdir(f.profile.transportDir), ['.client.lock']);
  });
});

test('a request retired during worker acquisition cannot execute against its successor', async t => {
  const f = await fixture(t);
  const file = path.join(f.profile.transportDir, 'request.lock/request.json');
  const successor = { format: 'noticeos-backup-request-v1', id: randomUUID() };
  const io = { ...fs, mkdir: async (directory, options) => {
    if (directory.endsWith('/worker.lock')) await fs.writeFile(file, JSON.stringify(successor), { mode: 0o600 });
    return fs.mkdir(directory, options);
  } };
  assert.equal(await serviceBackupRequest(f.profile, async () => assert.fail('old request must not execute'), { fs: io }), false);
  assert.equal((await readBackupRequest(f.profile)).id, successor.id);
  await assert.rejects(fs.lstat(path.join(f.profile.transportDir, 'request.lock/worker.lock')), { code: 'ENOENT' });
  // This fixture deliberately replaced its waiting request, so its old
  // caller times out without touching the unfinished successor claim.
  assert.equal((await f.waiting).ok, false);
  assert.equal((await readBackupRequest(f.profile)).id, successor.id);
});

test('a worker killed during a backup is replaced by the next one, which ends that request and serves new ones', async t => {
  const f = await fixture(t, { timeoutMs: 20_000 });
  const killed = await runUntilKilled(t, `import { serviceBackupRequest, takeWorkerLock } from './scripts/container-backup-worker.mjs';
    const profile = JSON.parse(process.argv[1]);
    const lock = takeWorkerLock(profile);
    await serviceBackupRequest(profile, async () => { console.log('"backing up"'); return await new Promise(() => {}); }, { holder: await lock.holder() });`, f.profile);
  assert.equal(takeWorkerLock(f.profile), null, 'a second worker is refused while the first runs');
  assert.equal((await requestContainerBackup(f.file, { timeoutMs: 30, intervalMs: 5 })).cause, 'worker_busy');
  await killed.kill();
  assert.equal((await requestContainerBackup(f.file, { timeoutMs: 30, intervalMs: 5 })).cause, 'worker_busy', 'only the next worker can tell');
  const lock = takeWorkerLock(f.profile);
  t.after(() => lock.release());
  const holder = await lock.holder();
  assert.equal(await endCutOffRequest(f.profile, holder), true);
  const cutOff = await f.waiting;
  assert.deepEqual([cutOff.ok, cutOff.stage, cutOff.cause], [false, 'preparation', 'worker_unavailable']);
  const next = requestContainerBackup(f.file, { timeoutMs: 5000, intervalMs: 5 });
  while (!await serviceBackupRequest(f.profile, async () => ({ ok: true, detail: 'Backup complete.' }), { holder })) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(await next, { ok: true, detail: 'Backup complete.' });
  assert.deepEqual((await fs.readdir(f.profile.transportDir)).sort(), ['.client.lock', '.worker.lock']);
});

test('a request stays when nothing proves that its worker is gone', async t => {
  const f = await fixture(t);
  const lock = takeWorkerLock(f.profile);
  t.after(() => lock.release());
  const holder = await lock.holder();
  assert.equal(await endCutOffRequest(f.profile, holder), true, 'nobody started it');
  assert.ok(await readBackupRequest(f.profile), 'and it is still to be served');
  const claim = path.join(f.profile.transportDir, 'request.lock'), { id } = await readBackupRequest(f.profile);
  await fs.mkdir(path.join(claim, 'worker.lock'), { mode: 0o700 });
  assert.equal(await endCutOffRequest(f.profile, holder), false, 'a worker of a version without the lock leaves no name');
  for (const mark of [{ id, holder: { ...holder, kernel: 'b'.repeat(64), ownDisk: false } }, { id: randomUUID(), holder }, { id }, null]) {
    await fs.writeFile(path.join(claim, 'worker.json'), JSON.stringify(mark), { mode: 0o600 });
    assert.equal(await endCutOffRequest(f.profile, holder), false);
  }
  await fs.writeFile(path.join(claim, 'worker.json'), '{', { mode: 0o600 });
  assert.equal(await endCutOffRequest(f.profile, holder), false);
  assert.equal(await serviceBackupRequest(f.profile, async () => assert.fail('must not execute'), { holder }), false);
  assert.equal((await f.waiting).cause, 'worker_timeout');
  assert.equal((await readBackupRequest(f.profile)).id, id);
});
