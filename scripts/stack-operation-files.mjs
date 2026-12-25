import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import { holderGone, takeFolderLock } from './folder-lock.mjs';

/** Replace `file` in one step. After a power cut it has its old text or all of the new one. */
export function writeStackFile(file, bytes, { mode = 0o600 } = {}) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, bytes, { flag: 'wx', mode, flush: true });
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

const HELD = 'Another app operation holds the stack lock.';
const VERSION_MOVE = 'noticeos-version-move/1';

/**
 * Serialize operations that can replace the app or change its declaration.
 *
 * The file `lock` keeps the others out, also after a failed development switch,
 * until the operator has looked at it. A `repeatable` operation can be run
 * again after a crash, so its `lock` says who made it, and the next operation
 * removes it once that run is proven gone. What a cut-off move between versions
 * left is only for a command that `repairs` it.
 */
export async function holdingStackLock(selectorFile, name, operation, { repeatable = false, repairs = false } = {}) {
  const dir = path.join(path.dirname(selectorFile), 'stack-deploy');
  const lock = path.join(dir, 'lock');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const running = takeFolderLock(path.join(dir, 'running.lock'));
  if (!running) throw new Error(HELD);
  try {
    const holder = await running.holder();
    removeCutOffLock(lock, holder);
    try { fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, operation: name, ...(repeatable ? { holder } : {}) }), { flag: 'wx', mode: 0o600, flush: true }); }
    catch { throw new Error(HELD); }
    try {
      const move = repairs ? null : readVersionMove(selectorFile);
      if (move) throw new Error(`An earlier ${move.verb} was cut off, and the installation is between two versions. Run pnpm os:update or pnpm os:rollback first; it puts the installation back.`);
      return await operation();
    } finally { fs.rmSync(lock, { force: true }); }
  } finally { running.release(); }
}

/** For a caller that holds the running lock, and whose own mark is `here`. */
function removeCutOffLock(lock, here) {
  let mark;
  try { mark = JSON.parse(fs.readFileSync(lock, 'utf8')); } catch { return; }
  if (!mark?.holder) return;
  if (!holderGone(mark.holder, here)) {
    throw new Error(`${HELD} Nothing proves that the earlier ${mark.operation} has stopped, because the machine restarted or the lock was replaced. Once no other command of this installation runs, delete ${lock} and try again.`);
  }
  fs.rmSync(lock);
}

/** Where an update or a rollback keeps what it has moved until it is done. */
export const versionMoveFile = (selectorFile) => path.join(path.dirname(selectorFile), 'stack-apply', 'version-move.json');

/** The move between versions that is under way or was cut off, or null. */
export function readVersionMove(selectorFile) {
  const file = versionMoveFile(selectorFile);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  let move = null;
  try { move = JSON.parse(text); } catch { /* refused below */ }
  if (move?.schema !== VERSION_MOVE) throw new Error(`${file}, the record of an unfinished update, cannot be read.`);
  return move;
}

export const writeVersionMove = (selectorFile, move) => writeStackFile(versionMoveFile(selectorFile), `${JSON.stringify({ schema: VERSION_MOVE, ...move }, null, 2)}\n`);
