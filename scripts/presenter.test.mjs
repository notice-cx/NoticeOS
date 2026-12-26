import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { rehearsal, Conflict } from './presenter/session.mjs';
import { evaluate, mapOpens } from './trail-notes-observations.mjs';
import { visitorLimit } from './demo-visitor.mjs';

test('public demo bursts spare customers, the presenter and other rehearsal instances', () => {
  const limit = visitorLimit({ now: () => 0 });
  const read = (path, method = 'GET') => limit(method, new URL(path, 'http://127.0.0.1'));
  for (let i = 0; i < 8; i++) assert.equal(read('/demo'), undefined);
  for (const path of ['/demo', '/demo/products/trail-notes', '/demo/activity?tab=1']) {
    const busy = read(path);
    assert.equal(busy.status, 429);
    assert.equal(busy.headers.get('retry-after'), '1');
    assert.equal(busy.headers.get('cache-control'), 'no-store');
  }
  for (let i = 0; i < 8; i++) assert.equal(read('/demo/data/public'), undefined);
  assert.equal(read('/demo/data/public').status, 429);
  assert.equal(read('/demo', 'HEAD').status, 429);
  for (const path of ['/east', '/demo-team', '/api/wall', '/demo/', '/demo/present', '/demo/present/products',
    '/demo/data/p/state', '/demo/data/public?workspace=west']) assert.equal(read(path), undefined);
  assert.equal(read('/demo/data/public', 'POST'), undefined);
  assert.equal(visitorLimit({ now: () => 0 })('GET', new URL('http://127.0.0.1/demo')), undefined);
});

test('visitor reads recover gradually without accumulating unlimited idle credit', () => {
  let time = 0;
  const limit = visitorLimit({ now: () => time });
  const read = () => limit('GET', new URL('http://127.0.0.1/demo'));
  for (let i = 0; i < 8; i++) read();
  time = 124;
  assert.equal(read().status, 429);
  time = 125;
  assert.equal(read(), undefined);
  assert.equal(read().status, 429);
  time = 60_000;
  for (let i = 0; i < 8; i++) assert.equal(read(), undefined);
  assert.equal(read().status, 429);
});

test('the isolated preview admits a group once and replenishes only eight visits per second', () => {
  let time = 0;
  const limit = visitorLimit({ now: () => time, previewOnly: true });
  function admit(count) {
    for (const pathname of ['/demo', '/demo/data/public']) {
      const url = new URL(pathname, 'http://127.0.0.1');
      for (let i = 0; i < count; i++) assert.equal(limit('GET', url), undefined);
      const busy = limit('GET', url);
      assert.equal(busy.status, 429);
      assert.equal(busy.headers.get('retry-after'), '1');
      assert.equal(busy.headers.get('cache-control'), 'no-store');
    }
  }
  admit(48);
  time += 1000;
  admit(8);
  time += 1000;
  admit(8);
  time += 60_000;
  admit(48);
});

function fixture(t, choose, overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'notice-repair-'));
  const tasks = [], outcomes = [];
  let idle;
  const workspace = {
    assets: [], close() {},
    async start(prefix) { tasks.push(prefix); return prefix + '-test'; },
    async record(...args) { outcomes.push(args); },
    ...overrides,
  };
  const session = rehearsal(root, workspace, choose ? { name: 'test', choose } : null, state => {
    if (!state.working) idle?.();
  });
  t.after(async () => { await session.close(); rmSync(root, { recursive: true, force: true }); });
  const command = action => session.act(action, session.state.revision);
  return {
    ...session, root, tasks, outcomes, command,
    run(action) {
      return new Promise(resolve => { idle = resolve; command(action); });
    },
    read(file) { return readFileSync(join(root, file + '.html'), 'utf8'); },
  };
}

test('insufficient evidence cannot trigger a rollout or turn a week into a result', () => {
  for (const sample of [[], mapOpens.slice(1), Array(28), [-1, ...mapOpens.slice(1)]]) {
    assert.throws(() => evaluate(sample));
  }
  assert.throws(() => evaluate(Array(7).fill(900)));
  const early = evaluate(mapOpens.slice(0, 7));
  assert.equal(early.verdict, 'early');
  assert.equal(early.readers, 2500);
  assert.equal(early.openPct, 63.6);
  assert.equal(evaluate(mapOpens).verdict, 'missed');
  assert.equal(evaluate(Array(28).fill(240)).verdict, 'met');
});

test('permission is one action on the original product only', async t => {
  const a = fixture(t, () => 'capture'), b = fixture(t);
  const original = a.read('pinwell');
  assert.equal(b.state.model, null);
  assert.throws(() => b.command('repair'), Conflict);
  assert.throws(() => a.command('billing'), Conflict);
  assert.throws(() => a.command('finish'), Conflict);
  const revision = a.state.revision;
  a.command('hold');
  assert.throws(() => a.command('approve'), Conflict);
  a.command('reconsider');
  assert.throws(() => a.act('approve', revision), Conflict);
  assert.equal(a.read('trail'), a.read('trail-before'));
  assert.equal(a.read('pinwell'), original);
  await a.run('repair');
  assert.equal(a.read('pinwell'), original.replace('/old-guide', '/guide/capture'));
  assert.equal(a.read('pinwell-before'), original);
  assert.equal(b.read('pinwell'), original);
  assert.equal(b.outcomes.length, 0);
  assert.throws(() => a.command('repair'), Conflict);
  assert.equal(a.outcomes.length, 1);
});

for (const action of ['pause', 'pausePinwell', 'revoke']) {
  test(action + ' invalidates even an uncooperative in-flight agent across resume and retry', async t => {
    const started = Promise.withResolvers(), late = Promise.withResolvers();
    const a = fixture(t, () => { started.resolve(); return late.promise; });
    const running = a.run('repair');
    await started.promise;
    const revision = a.state.revision;
    try {
      a.command(action);
      if (action !== 'revoke') {
        a.command(action === 'pause' ? 'resume' : 'resumePinwell');
      }
    } finally {
      late.resolve('capture');
    }
    await running;
    assert.equal(a.read('pinwell'), a.read('pinwell-before'));
    assert.equal(a.outcomes.length, 0);
    assert.equal(a.state.allowed, false);
    assert.throws(() => a.act('repair', revision), Conflict);
    await a.run('repair');
    assert.equal(a.state.fixed, true);
    assert.deepEqual(a.tasks, ['pw']);
    assert.equal(a.outcomes.length, 1);
  });
}

test('redirecting an active repair removes write permission and keeps one task through approval', async t => {
  const started = Promise.withResolvers(), late = Promise.withResolvers();
  const a = fixture(t, (_options, _signal, report) => {
    report({ input: 102, output: 8 });
    started.resolve();
    return late.promise;
  });
  const running = a.run('repair');
  await started.promise;
  const before = a.state.revision;
  try {
    a.command('reviewFirst');
    assert.equal(a.state.allowed, false);
  } finally {
    late.resolve('capture');
    await running;
  }
  assert.equal(a.state.suggestion, 'capture');
  assert.equal(a.read('pinwell'), a.read('pinwell-before'));
  assert.deepEqual(a.state.lastRun.usage, { input: 102, output: 8 });
  assert.equal(a.outcomes[0][2], false);
  assert.throws(() => a.act('repair', before), Conflict);
  await a.run('repair');
  assert.equal(a.state.fixed, true);
  assert.equal(a.state.attempts, 1);
  assert.deepEqual(a.tasks, ['pw']);
  assert.equal(a.outcomes[1][2], true);
});

test('checking only never writes the page and a changed destination invalidates approval', async t => {
  const a = fixture(t, () => 'capture');
  await a.run('inspect');
  assert.equal(a.state.lastRun.usage, null);
  assert.equal(a.state.suggestion, 'capture');
  assert.equal(a.state.fixed, false);
  writeFileSync(join(a.root, 'capture.html'), 'Unrelated guide');
  await a.run('repair');
  assert.equal(a.state.suggestion, null);
  assert.equal(a.read('pinwell'), a.read('pinwell-before'));
  assert.equal(a.outcomes.length, 1);
});

test('bad suggestion, unavailable destination and changed originals refuse replacement', async t => {
  let choice = 'invite';
  const a = fixture(t, () => choice);
  await a.run('repair');
  assert.equal(a.read('pinwell'), a.read('pinwell-before'));
  choice = 'capture';
  const guide = a.read('capture');
  writeFileSync(join(a.root, 'capture.html'), '');
  await a.run('repair');
  assert.equal(a.read('pinwell'), a.read('pinwell-before'));
  writeFileSync(join(a.root, 'capture.html'), guide);
  writeFileSync(join(a.root, 'pinwell.html'), 'Changed by owner');
  await a.run('repair');
  assert.equal(a.read('pinwell'), 'Changed by owner');
  assert.equal(a.outcomes.length, 0);
  writeFileSync(join(a.root, 'pinwell.html'), a.read('pinwell-before'));
  await a.run('repair');
  assert.equal(a.state.fixed, true);
  assert.equal(a.state.issue, null);
  assert.equal(a.outcomes.length, 1);
});

test('a failed task receipt retries the receipt alone', async t => {
  let calls = 0, records = 0;
  const a = fixture(t, () => { calls++; return 'capture'; }, {
    async record() { if (++records === 1) throw new Error('Unavailable'); },
  });
  await a.run('repair');
  assert.ok(a.state.receipt);
  assert.equal(a.state.fixed, true);
  assert.throws(() => a.command('repair'), Conflict);
  await a.run('sync');
  assert.equal(a.state.receipt, null);
  assert.equal(calls, 1);
  assert.equal(records, 2);
});

test('the map waits for approval and stops if paused during task creation', async t => {
  const gate = Promise.withResolvers();
  const a = fixture(t, null, { start() { return gate.promise; } });
  const first = a.run('approve');
  try { a.command('pause'); }
  finally { gate.resolve('tn-test'); }
  await first;
  assert.equal(a.read('trail'), a.read('trail-before'));
  assert.throws(() => a.command('approve'), Conflict);
  a.command('resume');
  await a.run('approve');
  assert.notEqual(a.read('trail'), a.read('trail-before'));
  assert.throws(() => a.command('approve'), Conflict);
  assert.throws(() => a.command('finish'), Conflict);
  await a.run('week');
  assert.equal(a.state.result.verdict, 'early');
  await a.run('finish');
  assert.equal(a.state.result.total, 6240);
  assert.equal(a.state.result.readers, 10000);
  assert.equal(a.state.result.openPct, 62.4);
  assert.equal(a.state.result.change, 4);
  assert.equal(a.outcomes.length, 3);
});

test('the verified repair consumes permission before the task board confirms it', async t => {
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const a = fixture(t, () => 'capture', {
    async record() { started.resolve(); await finish.promise; },
  });
  const run = a.run('repair');
  const permission = a.state.revision;
  await started.promise;
  try {
    assert.notEqual(a.state.revision, permission);
    assert.equal(a.state.fixed, true);
    assert.equal(a.state.allowed, false);
    assert.equal(a.state.working, 'repair');
    assert.throws(() => a.act('revoke', permission), Conflict);
  } finally {
    finish.resolve();
  }
  await run;
  assert.equal(a.state.working, null);
});
