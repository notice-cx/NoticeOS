import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { keepLog, relayOutput } from './customer-kept-log.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';

const folder = t => {
  const root = testFixtureRoot('n-kept-log-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

/** One container's life: a new process state over the same installation folder. */
async function runApp(file, name) {
  const printed = { out: '', err: '' };
  const thread = new Worker(`console.log('${name} ready'); console.error('${name} failed'); process.stdout.write('${name} stopped\\n');`,
    { eval: true, stdout: true, stderr: true });
  relayOutput(thread, keepLog(file), { out: { write: chunk => { printed.out += chunk; } }, err: { write: chunk => { printed.err += chunk; } } });
  await Promise.all([once(thread, 'exit'), once(thread.stdout, 'end'), once(thread.stderr, 'end')]);
  return printed;
}

test('what the app printed before an update can still be read after it', async t => {
  const file = path.join(folder(t), 'app.log');
  assert.deepEqual(await runApp(file, 'old'), { out: 'old ready\nold stopped\n', err: 'old failed\n' });
  assert.deepEqual(await runApp(file, 'new'), { out: 'new ready\nnew stopped\n', err: 'new failed\n' });
  const kept = readFileSync(file, 'utf8').trimEnd().split('\n');
  assert.deepEqual(kept.slice(0, 3).toSorted(), ['old failed', 'old ready', 'old stopped']);
  assert.deepEqual(kept.slice(3).toSorted(), ['new failed', 'new ready', 'new stopped']);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('the kept log never outgrows two files, and drops the oldest lines first', t => {
  const root = folder(t), file = path.join(root, 'app.log'), limit = 100;
  const line = n => Buffer.from(`line ${String(n).padStart(4, '0')}\n`);
  for (let n = 0; n < 45; n++) keepLog(file, { limit })(line(n));
  assert.deepEqual(readdirSync(root).toSorted(), ['app.log', 'app.log.1']);
  const kept = [`${file}.1`, file].map(name => readFileSync(name, 'utf8'));
  assert.ok(kept.every(text => text.length <= limit));
  assert.equal(kept.join(''), Array.from({ length: 15 }, (_, n) => line(30 + n)).join(''));
});

test('a folder that refuses the log is reported once and never stops the app', t => {
  const missing = path.join(folder(t), 'later'), warnings = [];
  const keep = keepLog(path.join(missing, 'app.log'), { warn: text => warnings.push(text) });
  keep(Buffer.from('one\n'));
  keep(Buffer.from('two\n'));
  assert.equal(warnings.length, 1);
  mkdirSync(missing);
  keep(Buffer.from('three\n'));
  assert.equal(readFileSync(path.join(missing, 'app.log'), 'utf8'), 'three\n');
});
