import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { testFixtureRoot } from './test-fixture-root.mjs';
import { availableCustomerPort, startOnAvailablePort } from './test/customer-ports.mjs';
import { startThrowawayTower } from './tower-verify.mjs';

/** Hold a port as another test's server would, until this test ends. */
async function hold(t, port) {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
}

/** The first ports of this many free blocks of three, none overlapping another. */
async function blocks(count) {
  const found = [];
  while (found.length < count) {
    const port = await availableCustomerPort();
    if (found.every(other => Math.abs(port - other) >= 3)) found.push(port);
  }
  return found;
}

/** Picks these ports in order, then none: a test names every port it may get. */
const picking = (...ports) => ({ pick: () => ports.shift() ?? assert.fail('no port is left to pick') });

test('a port is available only when it and the two after it are free', async t => {
  const [other, ...taken] = await blocks(4);
  for (const [offset, port] of taken.entries()) {
    await hold(t, port + offset);
    assert.equal(await availableCustomerPort(picking(port, other)), other, `port + ${offset} is in use`);
  }
});

test('a Tower whose port is taken before or while it starts gets another port', async t => {
  const [early, late, free] = await blocks(3);
  const root = testFixtureRoot('n-customer-ports-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'scripts'));
  writeFileSync(path.join(root, 'scripts', 'start.mjs'), `
    if (process.argv.includes('${late}')) { console.error('port ${late} is in use; stop what holds it, or choose another with --port.'); process.exit(1); }
    console.log('NoticeOS is running:'); setInterval(() => {}, 60_000);
  `);

  const asked = [];
  const tower = await startOnAvailablePort(async port => {
    asked.push(port);
    if (port === early) await hold(t, port + 1);
    return startThrowawayTower({ port, root, seed: () => 0 });
  }, picking(early, late, free));
  t.after(() => tower.stop());
  assert.deepEqual(asked, [early, late, free]);
  assert.equal(tower.port, free);
});

test('a start that fails for another reason is not started again', async () => {
  let starts = 0;
  await assert.rejects(startOnAvailablePort(async () => {
    starts += 1;
    throw new Error('the build is broken');
  }), /the build is broken/u);
  assert.equal(starts, 1);
});
