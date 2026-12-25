import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { holdingStackLock, writeVersionMove } from './stack-operation-files.mjs';
import { runUntilKilled } from './test-fixtures/cut-off-process.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'noticeos-stack-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { selectorFile: path.join(dir, 'stack.json'), lock: path.join(dir, 'stack-deploy/lock') };
}
const operating = (t, selectorFile, options) => runUntilKilled(t, `import { holdingStackLock } from './scripts/stack-operation-files.mjs';
  const { selectorFile, options } = JSON.parse(process.argv[1]);
  await holdingStackLock(selectorFile, 'fixture', async () => { console.log('"running"'); await new Promise(() => {}); }, options);`, { selectorFile, options });
const next = (selectorFile, options = { repeatable: true }) => holdingStackLock(selectorFile, 'next', async () => 'done', options);

test('a repeatable operation keeps the next one out while it runs, and not after a crash', async t => {
  const f = fixture(t);
  const other = await operating(t, f.selectorFile, { repeatable: true });
  await assert.rejects(next(f.selectorFile), /Another app operation holds the stack lock/u);
  await other.kill();
  assert.ok(fs.existsSync(f.lock), 'the crash left the lock');
  assert.equal(await next(f.selectorFile), 'done');
  assert.equal(fs.existsSync(f.lock), false);
});

test('any other operation leaves its lock for the operator', async t => {
  const f = fixture(t);
  await (await operating(t, f.selectorFile, {})).kill();
  const kept = fs.readFileSync(f.lock, 'utf8');
  await assert.rejects(next(f.selectorFile), /Another app operation holds the stack lock\.$/u);
  assert.equal(fs.readFileSync(f.lock, 'utf8'), kept);
  // The lock a failed `pnpm os:dev` retains.
  const development = JSON.stringify({ pid: 1, operation: 'os:dev', selectorFile: f.selectorFile });
  fs.writeFileSync(f.lock, development);
  await assert.rejects(next(f.selectorFile), /Another app operation holds the stack lock\.$/u);
  assert.equal(fs.readFileSync(f.lock, 'utf8'), development);
});

test('a lock whose run may still go on is kept, and the message says what to do', async t => {
  const f = fixture(t);
  await (await operating(t, f.selectorFile, { repeatable: true })).kill();
  const mark = JSON.parse(fs.readFileSync(f.lock, 'utf8'));
  mark.holder = { ...mark.holder, kernel: 'b'.repeat(64), ownDisk: false };
  fs.writeFileSync(f.lock, JSON.stringify(mark));
  await assert.rejects(next(f.selectorFile), error => error.message.includes('the earlier fixture has stopped') && error.message.includes(`delete ${f.lock}`));
  assert.ok(fs.existsSync(f.lock));
  fs.rmSync(f.lock);
  assert.equal(await next(f.selectorFile), 'done');
});

test('a move between versions that was cut off is only for a command that repairs it', async t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(path.dirname(f.selectorFile), 'stack-apply'));
  writeVersionMove(f.selectorFile, { verb: 'update' });
  await assert.rejects(next(f.selectorFile), /An earlier update was cut off.*Run pnpm os:update or pnpm os:rollback first/u);
  assert.equal(fs.existsSync(f.lock), false);
  assert.equal(await next(f.selectorFile, { repeatable: true, repairs: true }), 'done');
});
