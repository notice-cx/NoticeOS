// Backup claims cross shared storage but PIDs do not cross kernel namespaces.
// A run also holds a lock that ends with its process, so whoever gets that lock
// can tell which claims a crash left behind (folder-lock.mjs). A claim from a
// version without the lock permits only a liveness probe in its own namespace.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { holderGone, isFolderHolder, takeFolderLock } from './folder-lock.mjs';
import { runCommand } from './run-command.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
export const BACKUP_OWNER_FAILURE = Object.freeze({ code: 'NOTICEOS_BACKUP_OWNER_UNVERIFIED',
  detail: 'Backup paused: a previous backup owner cannot be verified. Review its lock before retrying.' });
const blocked = () => Object.assign(new Error(BACKUP_OWNER_FAILURE.detail), { code: BACKUP_OWNER_FAILURE.code });

export async function backupNamespace({ platform = process.platform, readFile = fs.readFile, readlink = fs.readlink, run = runCommand } = {}) {
  try {
    if (platform === 'linux') {
      const boot = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
      const pid = await readlink('/proc/self/ns/pid');
      if (!/^[0-9a-f-]{36}$/u.test(boot) || !/^pid:\[\d+\]$/u.test(pid)) throw blocked();
      return hash(`linux:${boot}:${pid}`);
    }
    if (platform === 'darwin') {
      const result = await run('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], { timeoutMs: 5000 });
      const boot = result.stdout?.trim();
      if (result.code !== 0 || !/^[0-9a-f-]{36}$/iu.test(boot ?? '')) throw blocked();
      return hash(`darwin:${boot.toLowerCase()}`);
    }
    throw blocked();
  } catch { throw blocked(); }
}

/** Whether an earlier claim's run is running. Throws when nobody can tell. */
async function claimHeld(previous, { io, namespace, here, pid, kill }) {
  let owner;
  try {
    const dir = await io.lstat(previous);
    const file = path.join(previous, 'owner.json');
    const stat = await io.lstat(file);
    if (!dir.isDirectory() || dir.isSymbolicLink() || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (stat.mode & 0o077) || stat.size > 1000) throw blocked();
    owner = JSON.parse(await io.readFile(file, 'utf8'));
  } catch { throw blocked(); }
  if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid < 1
    || !path.basename(previous).startsWith(`.backup-claim-${owner.pid}-`)) throw blocked();
  const keys = Object.keys(owner).sort().join();
  if (owner.format === 'noticeos-backup-claim-v2' && keys === 'format,holder,pid' && isFolderHolder(owner.holder)) {
    if (holderGone(owner.holder, here)) return null;
    throw blocked();
  }
  if (owner.format !== 'noticeos-backup-claim-v1' || keys !== 'format,namespace,pid' || owner.namespace !== namespace) throw blocked();
  if (owner.pid === pid) return null;
  try { kill(owner.pid, 0); return owner.pid; }
  catch (error) { return error.code === 'ESRCH' ? null : owner.pid; }
}

/**
 * Claim the backups folder for one run. The lock beside the folder refuses a
 * second run on this kernel. The claim in the folder is what a run of another
 * kernel, or of a version without the lock, sees.
 */
export async function claimBackup(root, { fs: io = fs, namespace, pid = process.pid, kill = process.kill, lock = takeFolderLock } = {}) {
  namespace ??= await backupNamespace();
  if (!/^[0-9a-f]{64}$/u.test(namespace) || !Number.isSafeInteger(pid) || pid < 1) throw blocked();
  const held = lock(`${root}.lock`);
  if (!held) throw new Error('Another backup holds the host claim');
  const name = `.backup-claim-${pid}-${randomUUID()}`;
  const directory = path.join(root, name);
  const release = async () => {
    try { await io.rm(directory, { recursive: true, force: true }); }
    finally { held.release(); }
  };
  try {
    const here = await held.holder();
    // The claim appears whole, so a crash never leaves one that says nothing.
    const making = path.join(root, `.claim-${randomUUID()}`);
    try {
      await io.mkdir(making, { mode: 0o700 });
      await writeDurably(io, path.join(making, 'owner.json'), JSON.stringify({ format: 'noticeos-backup-claim-v2', pid, holder: here }));
      await io.rename(making, directory);
    } finally { await io.rm(making, { recursive: true, force: true }); }
    // Create before scanning: contenders may both decline, never both proceed.
    for (const other of await io.readdir(root)) {
      if (other === name || !/^\.(?:backup-claim-\d+|claim)-/u.test(other)) continue;
      const previous = path.join(root, other);
      // One that was still being made claimed nothing; its run then declines.
      const holder = other.startsWith('.claim-') ? null : await claimHeld(previous, { io, namespace, here, pid, kill });
      if (holder !== null) throw new Error(`Another backup holds the host claim (PID ${holder})`);
      await io.rm(previous, { recursive: true, force: true });
    }
    return { directory, release };
  } catch (error) {
    await release();
    throw error;
  }
}

/** Written and on the disk, so a power cut leaves the whole file or none. */
async function writeDurably(io, file, text) {
  const handle = await io.open(file, 'wx', 0o600);
  try { await handle.writeFile(text); await handle.sync(); }
  finally { await handle.close(); }
}
