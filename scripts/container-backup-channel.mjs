// One declared private filesystem channel. Requests choose no command, path,
// database or service; the backup worker's protected profile owns those facts.
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isBackupFailure, isBackupRunEvidence } from '../packages/contract/src/backup-evidence.mjs';
import { d1ProviderFailure } from '../packages/contract/src/cloudflare-d1.mjs';
import { takeFolderLock } from './folder-lock.mjs';

const FORMAT = 'noticeos-backup-request-v1';
/** How long one app process waits for another to finish making or removing a request. */
const TURN_MS = 10_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const failure = (detail, cause = 'stage_failed') => ({ ok: false, detail, stage: 'preparation', cause });
const refusal = () => { throw new Error('The declared backup channel is unavailable.'); };
const claimFile = (profile, name) => path.join(profile.transportDir, 'request.lock', name);
/** Where a request that says `tasks: 'ntasks'` keeps the export the runner took from Ntasks for it. */
export const tasksExportFile = profile => claimFile(profile, 'tasks-export.json');

export function validateBackupClient(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).sort().join() !== 'format,transportDir' ||
    value.format !== 'noticeos-backup-client-v1' || typeof value.transportDir !== 'string' ||
    !path.isAbsolute(value.transportDir) || /[\0\r\n]/u.test(value.transportDir)) refusal();
  return { format: value.format, transportDir: value.transportDir };
}

async function privateJson(file, io, maxBytes = 16384) {
  const stat = await io.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (stat.mode & 0o077) || stat.size > maxBytes) refusal();
  return { value: JSON.parse(await io.readFile(file, 'utf8')), uid: stat.uid, gid: stat.gid };
}

async function privateClaim(profile, io) {
  const stat = await io.lstat(path.join(profile.transportDir, 'request.lock'));
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) || stat.uid !== profile.uid) refusal();
}

export async function readBackupClient(file, { fs: io = fs } = {}) {
  try {
    if (typeof file !== 'string' || !path.isAbsolute(file)) refusal();
    const input = await privateJson(file, io);
    const profile = validateBackupClient(input.value);
    const dir = await io.lstat(profile.transportDir);
    if (!dir.isDirectory() || dir.isSymbolicLink() || (dir.mode & 0o077) || dir.uid !== input.uid) refusal();
    return { ...profile, uid: input.uid, gid: input.gid };
  } catch { refusal(); }
}

export async function containerBackupStatus(file, { fs: io = fs, now = Date.now } = {}) {
  try { await io.lstat(file); }
  catch (error) {
    if (error.code === 'ENOENT') return { configured: false, available: false, detail: 'Backups need a declared worker.' };
    return { configured: true, available: false, detail: 'The backup declaration cannot be read.' };
  }
  try {
    const profile = await readBackupClient(file, { fs: io });
    const heartbeat = await privateJson(path.join(profile.transportDir, 'worker-health.json'), io);
    const value = heartbeat.value;
    const age = now() - Date.parse(value.updatedAt);
    // A PID in another container is not evidence. The private worker's fresh
    // heartbeat says it is serving the fixed channel; completion is separate.
    const available = heartbeat.uid === profile.uid && value.format === 'noticeos-backup-worker-health-v1' &&
      value.ready === true && /^[0-9a-f]{64}$/u.test(value.namespace ?? '') && age >= 0 && age <= 15000;
    return { configured: true, available, detail: available ? 'The backup worker is ready.' : 'The backup worker is unavailable.' };
  } catch { return { configured: true, available: false, detail: 'The backup worker is unavailable.' }; }
}

/** A request names its id, the customer transport when used, and, while the installation's tasks live in Ntasks,
 * `tasks: 'ntasks'`: the set then keeps the request's own tasksExportFile.
 * Nothing else: the worker chooses every
 * executable and resource itself. */
export function validateBackupRequest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).some(key => !['format', 'id', 'tasks', 'customer'].includes(key)) || value.format !== FORMAT || !UUID.test(value.id ?? '') ||
    ('customer' in value && value.customer !== true) ||
    ('tasks' in value && value.tasks !== 'ntasks')) refusal();
  return { format: FORMAT, id: value.id, ...(value.customer ? { customer: true } : {}), ...(value.tasks === 'ntasks' ? { tasks: 'ntasks' } : {}) };
}

export async function activeCustomerBackupRequest(file, id, { fs: io = fs } = {}) {
  if (typeof id !== 'string' || !UUID.test(id)) return false;
  try {
    const profile = await readBackupClient(file, { fs: io });
    const current = await readBackupRequest(profile, { fs: io });
    const claim = await io.lstat(claimFile(profile, 'worker.lock'));
    return current?.customer === true && current.id === id && claim.isDirectory() && claim.uid === profile.uid
      && !(claim.mode & 0o077) && !await completedBackupRequest(profile, id, { fs: io });
  } catch { return false; }
}

export async function readBackupRequest(profile, { fs: io = fs } = {}) {
  try {
    await privateClaim(profile, io);
    const input = await privateJson(claimFile(profile, 'request.json'), io);
    if (input.uid !== profile.uid) refusal();
    return validateBackupRequest(input.value);
  } catch (error) { if (error.code === 'ENOENT') return null; refusal(); }
}

/** Whole or absent, also after a power cut: the bytes are on the disk before the name is. */
export async function atomicJson(profile, name, value, io) {
  const temporary = claimFile(profile, `.${name}-${randomUUID()}`);
  try {
    const handle = await io.open(temporary, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(value) + '\n'); await handle.sync(); }
    finally { await handle.close(); }
    await io.chown(temporary, profile.uid, profile.gid);
    await io.rename(temporary, claimFile(profile, name));
  } finally { await io.rm(temporary, { force: true }); }
}

async function privateCopy(profile, source, target, io) {
  const temporary = `${target}.${randomUUID()}`;
  try {
    await io.copyFile(source, temporary, fs.constants.COPYFILE_EXCL);
    await io.chmod(temporary, 0o600);
    await io.chown(temporary, profile.uid, profile.gid);
    await io.rename(temporary, target);
  } finally { await io.rm(temporary, { force: true }); }
}

function resultChecked(value) {
  if (!value || typeof value.ok !== 'boolean' || typeof value.detail !== 'string' || value.detail.length > 4000) refusal();
  if (value.backup !== undefined && !isBackupRunEvidence(value.backup)) refusal();
  const failure = { stage: value.stage, cause: value.cause };
  if ((failure.stage !== undefined || failure.cause !== undefined) && (value.ok || !isBackupFailure(failure))) refusal();
  // Unreadable provider numbers are left out; they never cost the run its verdict.
  const provider = d1ProviderFailure(value.provider);
  const named = provider && isBackupFailure({ ...failure, provider }) ? { ...failure, provider } : failure;
  return { ok: value.ok, detail: value.detail, ...(failure.stage === undefined ? {} : named), ...(value.backup ? { backup: value.backup } : {}) };
}

/** The count of leftover folders travels beside `backup`: an app from before the count
 * refuses a record with a field it does not know, and with it every later backup. */
function written({ backup, ...result }) {
  if (!backup) return result;
  const { offsiteLeftovers, ...record } = backup;
  return { ...result, backup: record, ...(offsiteLeftovers ? { offsiteLeftovers } : {}) };
}

/** An unreadable count is left out; it never costs the run its verdict. */
function read(result) {
  const backup = { ...result?.backup, offsiteLeftovers: result?.offsiteLeftovers };
  return resultChecked(result?.offsiteLeftovers && isBackupRunEvidence(backup) ? { ...result, backup } : result);
}

export async function finishBackupRequest(profile, request, result, options = {}) {
  const io = options.fs ?? fs;
  validateBackupRequest(request);
  const current = await readBackupRequest(profile, { fs: io });
  if (current?.id !== request.id) refusal();
  await atomicJson(profile, 'response.json', { format: FORMAT, id: request.id, finished: true, result: written(resultChecked(result)) }, io);
}

export async function completedBackupRequest(profile, id, { fs: io = fs } = {}) {
  try {
    await privateClaim(profile, io);
    const response = await privateJson(claimFile(profile, 'response.json'), io, 65536);
    const value = response.value;
    if (response.uid !== profile.uid || value.format !== FORMAT || value.id !== id || value.finished !== true) return null;
    return read(value.result);
  } catch (error) { if (error.code === 'ENOENT') return null; refusal(); }
}

/** Run `work` while no other app process makes or removes a request. Null when that takes longer than `waitMs`. */
async function alone(profile, { signal, waitMs, intervalMs }, work) {
  const deadline = Date.now() + waitMs;
  let lock;
  while (!(lock = takeFolderLock(path.join(profile.transportDir, '.client.lock')))) {
    if (Date.now() >= deadline) return null;
    await delay(intervalMs, undefined, { signal });
  }
  try { return await work(); }
  finally { lock.release(); }
}

/** Remove a request's folder. The rename makes room at once, so a stop halfway blocks nothing. */
async function retire(profile, io) {
  await privateClaim(profile, io);
  const retired = path.join(profile.transportDir, `.completed-${randomUUID()}`);
  await io.rename(path.join(profile.transportDir, 'request.lock'), retired);
  await io.rm(retired, { recursive: true });
}

/** Make room for a new request, for a caller that is `alone`. False while a worker may still serve the one that is there. */
async function clearEnded(profile, io) {
  for (const name of await io.readdir(profile.transportDir)) {
    if (name.startsWith('.completed-')) await io.rm(path.join(profile.transportDir, name), { recursive: true, force: true });
  }
  try { await privateClaim(profile, io); }
  catch (error) { if (error.code === 'ENOENT') return true; throw error; }
  const request = await readBackupRequest(profile, { fs: io });
  // Only a finished response says that the worker let go of a request. A folder
  // without its request never reached a worker: the app stopped while it made it.
  const ended = request ? await completedBackupRequest(profile, request.id, { fs: io })
    : await io.lstat(claimFile(profile, 'worker.lock')).then(() => false, error => { if (error.code === 'ENOENT') return true; throw error; });
  if (!ended) return false;
  await retire(profile, io);
  return true;
}

export async function requestContainerBackup(file, { tasks, tasksExport, customer = false, signal,
  fs: io = fs, timeoutMs = 600_000, intervalMs = 250 } = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 900_000 || intervalMs < 1 || intervalMs > 1000) return failure('The backup request wait is invalid.');
  if (tasks !== undefined && tasks !== 'ntasks') return failure('The backup request names an unknown task store.');
  let profile;
  try { profile = await readBackupClient(file, { fs: io }); }
  catch { return failure('The declared container backup service is not configured or unavailable.', 'worker_unavailable'); }
  const request = { format: FORMAT, id: randomUUID(), ...(customer ? { customer: true } : {}), ...(tasks ? { tasks } : {}) };
  const turn = { signal, waitMs: Math.min(timeoutMs, TURN_MS), intervalMs };
  let submitted = false;
  try {
    signal?.throwIfAborted();
    const accepted = await alone(profile, turn, async () => {
      if (!await clearEnded(profile, io)) return false;
      await io.mkdir(path.join(profile.transportDir, 'request.lock'), { mode: 0o700 });
      // Not read here. The version before this one needs it to clear a finished request after a rollback.
      await io.writeFile(claimFile(profile, 'owner.json'), JSON.stringify({ id: request.id }), { flag: 'wx', mode: 0o600 });
      // The export goes in before the request, so a worker that reads the request finds it whole.
      if (tasks && tasksExport) await privateCopy(profile, tasksExport, tasksExportFile(profile), io);
      submitted = true;
      await atomicJson(profile, 'request.json', request, io);
      return true;
    });
    if (!accepted) return failure('Backup already in progress. If the worker stopped, review its request before retrying.', 'worker_busy');
    const deadline = Date.now() + timeoutMs;
    let result;
    do {
      signal?.throwIfAborted();
      result = await completedBackupRequest(profile, request.id, { fs: io });
      if (result || Date.now() >= deadline) break;
      await delay(intervalMs, undefined, { signal });
    } while (true);
    if (!result) return failure('Backup timed out. Its request was preserved for review.', 'worker_timeout');
    // Without a turn now, the next request removes this one.
    await alone(profile, turn, async () => {
      if ((await readBackupRequest(profile, { fs: io }))?.id === request.id) await retire(profile, io);
    });
    return result;
  } catch { return { ...failure('Backup could not finish. Its request was preserved for review.', 'worker_unavailable'),
    ...(customer && submitted ? { unconfirmed: true } : {}) }; }
}
