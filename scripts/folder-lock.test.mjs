import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { holderGone, isFolderHolder, takeFolderLock } from './folder-lock.mjs';
import { runUntilKilled } from './test-fixtures/cut-off-process.mjs';

const HOLDS = `import { takeFolderLock } from './scripts/folder-lock.mjs';
  const lock = takeFolderLock(JSON.parse(process.argv[1]));
  console.log(JSON.stringify(await lock.holder()));`;

function fixture(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'noticeos-folder-lock-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return { folder, file: path.join(folder, 'in-use.lock') };
}

test('one run at a time holds the lock, and the next gets it when that run lets go', async t => {
  const f = fixture(t);
  const first = takeFolderLock(f.file);
  assert.equal(takeFolderLock(f.file), null, 'refused in the same process');
  assert.equal(takeFolderLock(f.file), null, 'a refused attempt does not drop the lock');
  first.release();
  first.release();
  const second = takeFolderLock(f.file);
  assert.ok(second);
  assert.equal(takeFolderLock(f.file), null, 'an earlier holder cannot let go twice');
  second.release();
  assert.deepEqual(fs.readdirSync(f.folder), ['in-use.lock'], 'the file stays, and nothing beside it');
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
});

test('a killed process loses the lock at once, and its mark says that it is gone', async t => {
  const f = fixture(t);
  const other = await runUntilKilled(t, HOLDS, f.file);
  assert.equal(takeFolderLock(f.file), null, 'refused while the other process runs');
  await other.kill();
  const lock = takeFolderLock(f.file);
  assert.ok(lock);
  t.after(() => lock.release());
  const here = await lock.holder();
  assert.ok(isFolderHolder(here));
  assert.ok(holderGone(other.said, here));
});

test('a running process is never called gone after its lock file was replaced', async t => {
  const f = fixture(t);
  const other = await runUntilKilled(t, HOLDS, f.file);
  fs.unlinkSync(f.file);
  const lock = takeFolderLock(f.file);
  assert.ok(lock, 'the new file is free');
  t.after(() => lock.release());
  assert.equal(holderGone(other.said, await lock.holder()), false);
});

test('only this kernel, or the one kernel of an own disk, proves that a run is gone', () => {
  const here = { kernel: 'a'.repeat(64), file: '42', ownDisk: true };
  const earlier = { ...here, kernel: 'b'.repeat(64) };
  assert.equal(holderGone(here, here), true);
  assert.equal(holderGone(earlier, here), true, 'the machine restarted and has the disk to itself');
  assert.equal(holderGone({ ...earlier, ownDisk: false }, here), false);
  assert.equal(holderGone(earlier, { ...here, ownDisk: false }), false);
  assert.equal(holderGone({ ...earlier, file: '43' }, here), false);
  for (const mark of [null, undefined, 'gone', {}, { ...here, kernel: 'short' }, { ...here, file: 42 }, { ...here, ownDisk: 'yes' }, { ...here, pid: 1 }]) {
    assert.equal(holderGone(mark, here), false);
  }
});

test('the lock is a file of its own, never a link to another one', t => {
  const f = fixture(t);
  const other = path.join(f.folder, 'other');
  fs.writeFileSync(other, 'keep');
  fs.symlinkSync(other, f.file);
  assert.throws(() => takeFolderLock(f.file), /regular file/u);
  fs.unlinkSync(f.file);
  fs.linkSync(other, f.file);
  assert.throws(() => takeFolderLock(f.file), /regular file/u);
  assert.equal(fs.readFileSync(other, 'utf8'), 'keep');
});
