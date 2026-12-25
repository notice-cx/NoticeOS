import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { holdLock } from './history-files.mjs';

const busy = (pid) => new Error(`busy:${pid}`);

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'noticeos-history-lock-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, '.lock') };
}

test('a contender that read the dead owner cannot unlink the replacement lock', async (t) => {
  const { file } = await fixture(t);
  const exited = spawnSync(process.execPath, ['-e', '']);
  assert.equal(exited.status, 0);
  await fs.writeFile(file, JSON.stringify({ pid: exited.pid }));
  const read = fs.readFile.bind(fs);
  const remove = fs.rm.bind(fs);
  let reads = 0;
  let removals = 0;
  let readTogether;
  let acquired;
  const bothRead = new Promise((resolve) => { readTogether = resolve; });
  const firstAcquired = new Promise((resolve) => { acquired = resolve; });
  t.mock.method(fs, 'readFile', async (name, ...args) => {
    const value = await read(name, ...args);
    if (name === file && JSON.parse(value).pid === exited.pid) {
      if (++reads === 2) readTogether();
      await bothRead;
    }
    return value;
  });
  t.mock.method(fs, 'rm', async (name, ...args) => {
    // Reproduce the old race: the second stale removal happens only after
    // the first contender has acquired and returned its live lock.
    if (name === file && ++removals === 2) await firstAcquired;
    return remove(name, ...args);
  });
  const take = () => holdLock(file, busy).then((release) => { acquired(); return release; });
  const results = await Promise.allSettled([take(), take()]);
  const holders = results.filter((result) => result.status === 'fulfilled');
  assert.ok(holders.length <= 1, 'a stale reader must never displace the new holder');
  for (const holder of holders) await holder.value();
});

for (const [when, left] of [['was read', 'this process'], ['was read', 'a process that ended'], ['was gone at the read', 'this process']]) {
  test(`a lock taken right after the one of ${left} ${when} is not removed`, async (t) => {
    const { file } = await fixture(t);
    let release = left === 'this process' ? await holdLock(file, busy) : () => fs.rm(file);
    if (left !== 'this process') await fs.writeFile(file, JSON.stringify({ pid: spawnSync(process.execPath, ['-e', '']).pid }));
    const read = fs.readFile.bind(fs);
    let next;
    t.mock.method(fs, 'readFile', async (name, ...args) => {
      if (name !== file || !release) return read(name, ...args);
      const free = release;
      release = null;
      if (when === 'was read') {
        const text = await read(name, ...args);
        await free();
        next = await holdLock(file, busy);
        return text;
      }
      await free();
      const gone = await read(name, ...args).catch((error) => error);
      next = await holdLock(file, busy);
      throw gone;
    });
    await assert.rejects(holdLock(file, busy), /^Error: busy:/u);
    await assert.rejects(holdLock(file, busy), { message: `busy:${process.pid}` }, 'the run that took it still holds it');
    await next();
    await (await holdLock(file, busy))();
  });
}

test('concurrent stale-lock recovery never admits two writers and permits the next run', async (t) => {
  const { file, dir } = await fixture(t);
  const exited = spawnSync(process.execPath, ['-e', '']);
  assert.equal(exited.status, 0);
  for (let round = 0; round < 24; round++) {
    await fs.writeFile(file, JSON.stringify({ pid: exited.pid }));
    const outcomes = await Promise.allSettled([holdLock(file, busy), holdLock(file, busy)]);
    const holders = outcomes.filter((result) => result.status === 'fulfilled');
    assert.ok(holders.length <= 1, `round ${round} admitted ${holders.length} writers`);
    for (const result of outcomes) {
      if (result.status === 'rejected') assert.match(result.reason.message, /^busy:/u);
    }
    if (holders.length) {
      await assert.rejects(holdLock(file, busy), /^Error: busy:/u);
      await holders[0].value();
    }
    const next = await holdLock(file, busy);
    await next();
    assert.deepEqual(await fs.readdir(dir), []);
  }
});

test('recovery removes only dead reservations and never removes a live owner', async (t) => {
  const { file, dir } = await fixture(t);
  const exited = spawnSync(process.execPath, ['-e', '']);
  assert.equal(exited.status, 0);
  const abandoned = `${file}.${exited.pid}.00000000.tmp`;
  const live = `${file}.${process.ppid}.11111111.tmp`;
  await fs.writeFile(file, JSON.stringify({ pid: exited.pid }));
  await fs.writeFile(abandoned, 'interrupted reservation');
  await fs.writeFile(live, 'active reservation');
  await fs.writeFile(path.join(dir, 'unrelated.tmp'), 'keep');
  await assert.rejects(holdLock(file, busy), /^Error: busy:/u);
  await assert.rejects(fs.stat(abandoned), { code: 'ENOENT' });
  assert.equal(await fs.readFile(live, 'utf8'), 'active reservation');
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).pid, exited.pid);
  await fs.rm(live);
  const release = await holdLock(file, busy);
  await assert.rejects(holdLock(file, busy), /^Error: busy:/u);
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).pid, process.pid);
  await release();
  assert.equal(await fs.readFile(path.join(dir, 'unrelated.tmp'), 'utf8'), 'keep');
});

test('releasing twice cannot remove the next writer’s lock', async (t) => {
  const { file } = await fixture(t);
  const first = await holdLock(file, busy);
  await first();
  const second = await holdLock(file, busy);
  await first();
  await assert.rejects(holdLock(file, busy), /^Error: busy:/u);
  await second();
});

// A container gives its app the same process number after every start, so the
// files a stopped run left behind carry the number of the run that finds them.
test('a lock and a reservation left under this process’s own number are taken over, crash after crash', async (t) => {
  const { file, dir } = await fixture(t);
  const release = await holdLock(file, busy);
  const written = JSON.parse(await fs.readFile(file, 'utf8'));
  await release();
  for (const left of [
    JSON.stringify({ pid: process.pid, since: '2026-08-03T13:10:00.000Z' }),
    JSON.stringify(written),
    '',
  ]) {
    await fs.writeFile(file, left);
    // The run after it was cut short as well, before it had the lock.
    await fs.writeFile(`${file}.${process.pid}.22222222.tmp`, left);
    await fs.writeFile(`${file}.${process.pid}.33333333.tmp`, '');
    const next = await holdLock(file, busy);
    await assert.rejects(holdLock(file, busy), { message: `busy:${process.pid}` });
    assert.deepEqual(await fs.readdir(dir), ['.lock']);
    await next();
    assert.deepEqual(await fs.readdir(dir), []);
  }
});

test('two runs of one process that find its number on a leftover lock never both get it', async (t) => {
  const { file, dir } = await fixture(t);
  for (let round = 0; round < 24; round++) {
    await fs.writeFile(file, JSON.stringify({ pid: process.pid }));
    const outcomes = await Promise.allSettled([holdLock(file, busy), holdLock(file, busy)]);
    const holders = outcomes.filter((result) => result.status === 'fulfilled');
    assert.ok(holders.length <= 1, `round ${round} admitted ${holders.length} writers`);
    for (const holder of holders) await holder.value();
    await (await holdLock(file, busy))();
    assert.deepEqual(await fs.readdir(dir), []);
  }
});

test('a lock that could not be written or removed does not stop the next run', async (t) => {
  const { file, dir } = await fixture(t);
  const full = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
  const write = t.mock.method(fs, 'writeFile', async (name) => {
    await (await fs.open(name, 'wx')).close();
    throw full;
  });
  await assert.rejects(holdLock(file, busy), full);
  write.mock.restore();
  const release = await holdLock(file, busy);
  const remove = t.mock.method(fs, 'rm', async () => { throw full; });
  await assert.rejects(release(), full);
  remove.mock.restore();
  await (await holdLock(file, busy))();
  assert.deepEqual(await fs.readdir(dir), []);
});

test('a lock another running process holds is refused, and taken over once that process was killed', async (t) => {
  const { file } = await fixture(t);
  const other = spawn(process.execPath, ['--input-type=module', '-e', `
    const { holdLock } = await import(${JSON.stringify(new URL('./history-files.mjs', import.meta.url).href)});
    await holdLock(process.argv[1], () => new Error('busy'));
    process.stdout.write('held');
    setInterval(() => {}, 1000);
  `, file], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => other.kill('SIGKILL'));
  await once(other.stdout, 'data');
  await assert.rejects(holdLock(file, busy), { message: `busy:${other.pid}` });
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).pid, other.pid);
  other.kill('SIGKILL');
  await once(other, 'exit');
  await (await holdLock(file, busy))();
});

test('a number that now belongs to another process does not hold the lock', {
  skip: process.platform === 'linux' ? false : 'only Linux says when a process started',
}, async (t) => {
  const { file, dir } = await fixture(t);
  const release = await holdLock(file, busy);
  const { started } = JSON.parse(await fs.readFile(file, 'utf8'));
  await release();
  // This process started at another time than the running process it names.
  const left = JSON.stringify({ pid: process.ppid, token: '44444444', started });
  await fs.writeFile(file, left);
  await fs.writeFile(`${file}.${process.ppid}.44444444.tmp`, left);
  await (await holdLock(file, busy))();
  assert.deepEqual(await fs.readdir(dir), []);
});
