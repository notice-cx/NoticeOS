// How a run that writes to a shared folder keeps others out, also after a
// crash. A file or folder that says "in use" stays behind when its run is
// killed, and a process number says nothing in another container. So the run
// also holds a lock the system itself drops when the process ends, whatever
// ended it: SQLite's lock on an empty file. It works between containers on one
// machine, because one kernel keeps it.
//
// Who gets the lock knows that no run on this kernel holds it. A mark left by
// a run of another kernel (this machine before it restarted, or a second
// virtual machine that sees the same folder) needs more, and so does one whose
// lock file was replaced. `holderGone` says when it is enough.

import fs from 'node:fs';
import { statfs, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runCommand } from './run-command.mjs';

const SQLITE_BUSY = 5;
/** File systems on a disk that only one running kernel can write: ext2 to ext4, XFS, Btrfs, F2FS and ZFS. */
const OWN_DISK = new Set([0xef53, 0x58465342, 0x9123683e, 0xf2f52010, 0x2fc12fc1]);
/** A connection that nothing refers to is closed by the garbage collector, and its lock goes with it. */
const held = new Set();

/**
 * Hold `file` until `release`, or until this process ends in any way. Null
 * while another connection holds it, in this process or in another one. The
 * file stays: removing it would let two runs lock two different files. Nothing
 * else may open it in the process that holds it, because closing it there
 * would drop the lock. `holder` is what this run writes into its marks.
 */
export function takeFolderLock(file) {
  try { fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 }); chownLikeFolder(file); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('The lock file must be a regular file of its own.');
  const connection = new DatabaseSync(file, { timeout: 0 });
  try {
    connection.exec('PRAGMA journal_mode = MEMORY'); // No journal file beside it.
    connection.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    connection.close();
    if (error.errcode === SQLITE_BUSY) return null;
    throw error;
  }
  held.add(connection);
  return {
    holder: options => folderHolder(file, options),
    release() { if (held.delete(connection)) connection.close(); },
  };
}

/** What root makes in a folder belongs to the folder's owner, like everything else there. */
function chownLikeFolder(file) {
  if (process.getuid?.() !== 0) return;
  const { uid, gid } = fs.statSync(path.dirname(file));
  fs.chownSync(file, uid, gid);
}

/** The running kernel: a machine gets a new one each time it starts. */
async function kernelId(platform, run) {
  const boot = platform === 'linux' ? await readFile('/proc/sys/kernel/random/boot_id', 'utf8')
    : platform === 'darwin' ? (await run('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], { timeoutMs: 5000 })).stdout : '';
  if (!/^[0-9a-f-]{36}$/iu.test(boot?.trim() ?? '')) throw new Error('This system does not say when it started.');
  return createHash('sha256').update(`${platform}:${boot.trim().toLowerCase()}`).digest('hex');
}

/**
 * What tells a later run whether this one has ended: its kernel, the lock file
 * it holds, and whether it sees that file on a disk of its own. Only Linux can
 * say the last. A folder a Mac shares with its virtual machine is never on
 * one, seen from either side.
 */
async function folderHolder(file, { platform = process.platform, run = runCommand } = {}) {
  const kernel = await kernelId(platform, run);
  const ownDisk = platform === 'linux' && OWN_DISK.has(Number(BigInt.asUintN(32, (await statfs(path.dirname(file), { bigint: true })).type)));
  return { kernel, file: String(fs.lstatSync(file, { bigint: true }).ino), ownDisk };
}

export function isFolderHolder(value) {
  return value !== null && typeof value === 'object' && Object.keys(value).sort().join() === 'file,kernel,ownDisk'
    && /^[0-9a-f]{64}$/u.test(value.kernel) && /^\d+$/u.test(value.file) && typeof value.ownDisk === 'boolean';
}

/**
 * Whether the run that wrote `mark` has ended, for a caller that holds the lock
 * now and has its `holder`. It has to be the same lock file: while a run lives,
 * the number of the file it holds goes to no other file, so an equal number
 * means its file or a run that let go of it. On this kernel the lock then
 * proves it. A run of another kernel has ended when both saw the file on a
 * disk of their own, because such a disk has one running kernel at a time and
 * that is this one. In every other case another run may still be writing.
 */
export function holderGone(mark, here) {
  return isFolderHolder(mark) && mark.file === here.file && (mark.kernel === here.kernel || (mark.ownDisk && here.ownDisk));
}
