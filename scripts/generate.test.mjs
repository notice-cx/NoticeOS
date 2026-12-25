import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { main } from './generate.mjs';
import { preciseStylesheet } from './precise-tokens.mjs';

test('theme references follow the imported colors without renaming external fallbacks', () => {
  const css = '[data-ntasks].dark{--done:#123;--text:var(--external,var(--done))}' +
    '[data-ntasks].light{--done:#456;--text:#789}';
  const sheet = preciseStylesheet({ css, version: 'fixture' });
  assert.ok(sheet.includes('--precise-text: var(--external,var(--precise-done));'));
  assert.ok(sheet.includes('--precise-text: #778899;'));
});

const ran = (statuses = {}) => {
  const calls = [];
  const run = (_node, [script, ...flags]) => {
    calls.push([path.basename(script), ...flags]);
    return { status: statuses[path.basename(script)] ?? 0 };
  };
  return { calls, run };
};

test('generate runs the compiled pairs, then the config docs, then the command index, the Precise tokens, the design download and the database table', () => {
  const write = ran();
  assert.equal(main([], { run: write.run }), 0);
  assert.deepEqual(write.calls, [['generate-config-contract.mjs'], ['config-docs.mjs', '--write'], ['scripts-index.mjs', '--write'], ['precise-tokens.mjs', '--write'], ['design-bundle.mjs', '--write'], ['postgres-docs.mjs', '--matrix', '--write']]);
  const check = ran();
  assert.equal(main(['--', '--check'], { run: check.run }), 0);
  assert.deepEqual(check.calls, [['generate-config-contract.mjs', '--check'], ['config-docs.mjs', '--check'], ['scripts-index.mjs', '--check'], ['precise-tokens.mjs', '--check'], ['design-bundle.mjs', '--check'], ['postgres-docs.mjs', '--matrix', '--check']]);
});

test('a failed rewrite stops before the steps that read it; a check reports every stale step', () => {
  const write = ran({ 'generate-config-contract.mjs': 1 });
  assert.equal(main([], { run: write.run }), 1);
  assert.equal(write.calls.length, 1);
  const check = ran({ 'config-docs.mjs': 1 });
  assert.equal(main(['--check'], { run: check.run }), 1);
  assert.equal(check.calls.length, 6);
});
