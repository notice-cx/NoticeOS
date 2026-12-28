import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { PANEL_REBUILD_HOLD_MS, createPanelRebuilds, panelRebuildAsk } from './panel-rebuilds.mjs';

const settled = () => new Promise(resolve => setImmediate(resolve));

/** Rebuilds held open by the test: each call can begin and end when it says so. */
function fixture() {
  const calls = [];
  const rebuilds = createPanelRebuilds({ rebuild: (asset, begin) => {
    const { promise, resolve, reject } = Promise.withResolvers();
    calls.push({ asset, begin, end: resolve, fail: reject });
    return promise;
  } });
  return { rebuilds, calls, assets: () => calls.map(call => call.asset) };
}

test('a batch rebuilds each imported asset once, after its last file, and an unchanged file asks for nothing', async () => {
  const { rebuilds, calls, assets } = fixture();
  const batch = randomUUID();
  for (const asset of ['one.example', 'one.example', null, 'two.example']) rebuilds.ask({ batch, asset, more: true });
  await settled();
  assert.deepEqual(assets(), [], 'more files are on their way');
  assert.deepEqual(rebuilds.read(batch), [{ asset: 'one.example', state: 'waiting' }, { asset: 'two.example', state: 'waiting' }]);
  rebuilds.ask({ batch, asset: null, more: false });
  await settled();
  assert.deepEqual(assets(), ['one.example', 'two.example']);
  calls[0].begin();
  calls[1].begin();
  assert.deepEqual(rebuilds.read(batch).map(row => row.state), ['running', 'running']);
  calls[0].end('finished');
  calls[1].fail(new Error('disk full'));
  await settled();
  assert.deepEqual(rebuilds.read(batch).map(row => row.state), ['finished', 'failed']);

  const unchanged = randomUUID();
  rebuilds.ask({ batch: unchanged, asset: null, more: true });
  rebuilds.ask({ batch: unchanged, asset: null, more: false });
  await settled();
  assert.equal(calls.length, 2);
  assert.equal(rebuilds.read(unchanged), null);
});

test('files imported before a browser closed are rebuilt though the last file never came', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { rebuilds, assets } = fixture();
  const batch = randomUUID();
  rebuilds.ask({ batch, asset: 'one.example', more: true });
  t.mock.timers.tick(PANEL_REBUILD_HOLD_MS - 1);
  // Each file that arrives starts the wait again.
  rebuilds.ask({ batch, asset: null, more: true });
  t.mock.timers.tick(PANEL_REBUILD_HOLD_MS - 1);
  await settled();
  assert.deepEqual(assets(), []);
  t.mock.timers.tick(1);
  await settled();
  assert.deepEqual(assets(), ['one.example']);
});

test('a later import joins a rebuild that has not begun and follows one that has', async () => {
  const { rebuilds, calls } = fixture();
  const [first, second, third] = [randomUUID(), randomUUID(), randomUUID()];
  const ask = batch => rebuilds.ask({ batch, asset: 'one.example', more: false });
  ask(first); ask(second);
  await settled();
  assert.equal(calls.length, 1, 'the rebuild has read nothing yet, so it covers both batches');
  calls[0].begin();
  ask(third);
  await settled();
  assert.equal(calls.length, 2, 'a rebuild already reading may lack the new file');
  calls[0].end('finished');
  await settled();
  const states = () => [first, second, third].map(batch => rebuilds.read(batch)[0].state);
  assert.deepEqual(states(), ['finished', 'finished', 'waiting']);
  calls[1].begin();
  calls[1].end('skipped');
  await settled();
  assert.deepEqual(states(), ['finished', 'finished', 'skipped']);
});

test('a stopped scheduler takes no more requests', async () => {
  const { rebuilds, calls } = fixture();
  rebuilds.close();
  assert.equal(rebuilds.ask({ batch: randomUUID(), asset: 'one.example', more: false }), null);
  await settled();
  assert.equal(calls.length, 0);
});

test('a request names one batch and one asset id, never a command option or another selector', () => {
  const batch = randomUUID(), valid = { batch, asset: 'one.example', more: false };
  assert.deepEqual(panelRebuildAsk(valid), valid);
  assert.deepEqual(panelRebuildAsk({ ...valid, asset: null }), { ...valid, asset: null });
  for (const refused of [null, [], {}, { ...valid, asset: '--door' }, { ...valid, asset: 'one.example; ls' }, { ...valid, asset: '' },
    { ...valid, batch: 'one' }, { ...valid, more: 'yes' }, { ...valid, workspaceId: batch }, { batch, more: false }]) {
    assert.equal(panelRebuildAsk(refused), null, JSON.stringify(refused));
  }
});
