// `.node-version` is the one Node pin: the images build from it and CI reads
// it. A workflow that names its own version drifts silently when the pin moves,
// as the documentation build once stayed on an older Node.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const workflows = fileURLToPath(new URL('../.github/workflows/', import.meta.url));
const SETUP_NODE = /^\s*(?:- )?uses:\s*['"]?actions\/setup-node@/;
const PINNED = /^\s*node-version-file:\s*['"]?\.node-version['"]?\s*$/m;
const OWN_VERSION = /^\s*['"]?node-version['"]?:/m;

/** Each `actions/setup-node` step's lines, whichever key it lists first. */
function setupNodeSteps(text) {
  const lines = text.split('\n'), steps = [];
  for (let index = 0; index < lines.length; index++) {
    const item = /^(\s*)- /.exec(lines[index]);
    if (!item) continue;
    const indent = item[1].length, step = [lines[index]];
    for (let next = index + 1; next < lines.length; next++) {
      const line = lines[next];
      if (line.trim() !== '' && line.search(/\S/) <= indent) break;
      step.push(line);
    }
    // The step's own `uses`: on the item line or one of its keys, not a nested value.
    const own = step.filter((line, at) => at === 0 || line.search(/\S/) === indent + 2);
    if (own.some(line => SETUP_NODE.test(line))) steps.push(step.join('\n'));
  }
  return steps;
}

test('setup-node steps are found whichever key comes first, with nothing past them', () => {
  const steps = setupNodeSteps([
    '    steps:',
    '      - uses: actions/setup-node@v7',
    '        with:',
    '          node-version-file: .node-version',
    '      - name: Set up Node',
    "        uses: 'actions/setup-node@v7'",
    '        with:',
    '          node-version: 24.21.0',
    '      - run: node --version',
    '        env:',
    '          node-version: 1.0.0',
  ].join('\n'));
  assert.equal(steps.length, 2);
  assert.match(steps[0], PINNED);
  assert.doesNotMatch(steps[0], OWN_VERSION);
  assert.doesNotMatch(steps[1], PINNED);
  assert.match(steps[1], OWN_VERSION);
  assert.doesNotMatch(steps.join('\n'), /1\.0\.0/);
});

test('every workflow that sets up Node reads .node-version', () => {
  let found = 0;
  for (const name of readdirSync(workflows).filter(file => /\.ya?ml$/.test(file))) {
    for (const step of setupNodeSteps(readFileSync(path.join(workflows, name), 'utf8'))) {
      found++;
      assert.match(step, PINNED, `${name} sets up Node without .node-version:\n${step}`);
      assert.doesNotMatch(step, OWN_VERSION, `${name} names its own Node version:\n${step}`);
    }
  }
  assert.ok(found > 0, 'the workflows set up Node somewhere');
});
