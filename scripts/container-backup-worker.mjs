// The worker chooses the operation from its protected configuration. A client
// can request that operation once, but cannot choose executable or resource;
// it can only say that the installation's tasks live in Ntasks, and the set
// then keeps the export in the request's own folder (validateBackupRequest).
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, readBackupRequest, completedBackupRequest, finishBackupRequest } from './container-backup-channel.mjs';
import { holderGone, takeFolderLock } from './folder-lock.mjs';

/** The lock a worker holds for as long as it lives. Null while another worker serves this folder. */
export const takeWorkerLock = profile => takeFolderLock(path.join(profile.transportDir, '.worker.lock'));

/**
 * End the request an earlier worker was killed on, for a worker that holds the
 * folder's lock. False when a request stays because its worker may still run:
 * one from a version without the lock, or from another machine.
 */
export async function endCutOffRequest(profile, holder, { fs: io = fs } = {}) {
  const request = await readBackupRequest(profile, { fs: io });
  if (!request || await completedBackupRequest(profile, request.id, { fs: io })) return true;
  const claim = path.join(profile.transportDir, 'request.lock');
  // Nobody started it, so it is still to be served.
  if (!await exists(path.join(claim, 'worker.lock'), io)) return true;
  let mark = null;
  try { mark = JSON.parse(await io.readFile(path.join(claim, 'worker.json'), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') return false; }
  if (mark?.id !== request.id || !holderGone(mark.holder, holder)) return false;
  await finishBackupRequest(profile, request, { ok: false, stage: 'preparation', cause: 'worker_unavailable',
    detail: 'The backup worker stopped before this backup finished; the previous complete set was preserved.' }, { fs: io });
  return true;
}

async function exists(file, io) {
  try { await io.lstat(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

/** Take the request for this worker alone. False when there is nothing left to serve. */
async function claimRequest(profile, request, holder, io) {
  const claim = path.join(profile.transportDir, 'request.lock');
  const stat = await io.lstat(claim);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) || stat.uid !== profile.uid) {
    throw new Error('The private backup request claim is invalid.');
  }
  if (await exists(path.join(claim, 'worker.lock'), io)) return false;
  // Who serves it is on the disk before the fence is, so a crash never leaves a fence nobody can judge.
  if (holder) await atomicJson(profile, 'worker.json', { id: request.id, holder }, io);
  try { await io.mkdir(path.join(claim, 'worker.lock'), { mode: 0o700 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (holder) await io.rm(path.join(claim, 'worker.json'), { force: true });
    return false;
  }
  // Completion lets the client retire this whole private directory. Its
  // identity must be able to traverse the empty worker fence during removal.
  await io.chown(path.join(claim, 'worker.lock'), profile.uid, profile.gid);
  const current = await readBackupRequest(profile, { fs: io });
  if (current?.id !== request.id) {
    // Retirement could have happened while this worker was acquiring the
    // claim. An unfinished successor cannot be retired while our exclusive
    // worker lock exists, so relinquish it without executing the old request.
    if (current && !await completedBackupRequest(profile, current.id, { fs: io })) {
      await io.rmdir(path.join(claim, 'worker.lock'));
    }
    return false;
  }
  return !await completedBackupRequest(profile, request.id, { fs: io });
}

export async function serviceBackupRequest(profile, execute, { fs: io = fs, holder } = {}) {
  const request = await readBackupRequest(profile, { fs: io });
  if (!request || await completedBackupRequest(profile, request.id, { fs: io })) return false;
  // The client removes a finished request's folder between any two steps here, which leaves nothing to serve.
  try { if (!await claimRequest(profile, request, holder, io)) return false; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  // This claim is never reaped by PID or age. The next worker ends it once it
  // can prove this one is gone (`endCutOffRequest`); an exact finished response
  // lets the client retire everything.
  let result;
  try {
    result = await execute(request);
    if (typeof result?.ok !== 'boolean' || typeof result?.detail !== 'string') throw new Error();
  } catch { result = { ok: false, detail: 'The declared backup worker failed; the previous complete set was preserved.', stage: 'preparation', cause: 'stage_failed' }; }
  const { ok, detail, stage, cause, provider, backup } = result;
  await finishBackupRequest(profile, request, { ok, detail: detail.slice(0, 4000), stage, cause, provider, backup }, { fs: io });
  // Do not address generation-relative files after publishing completion:
  // the client may already have retired this directory and started another.
  return true;
}
