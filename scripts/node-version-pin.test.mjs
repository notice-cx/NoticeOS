// `.node-version` is the one Node pin: the images build from it and CI reads
// it. A workflow that names its own version drifts silently when the pin moves,
// as the documentation build once stayed on an older Node.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const workflows = fileURLToPath(new URL('../.github/workflows/', import.meta.url));

/** Each `actions/setup-node` step's lines, from its `uses:` to the next step or job. */
function setupNodeSteps(text) {
  const lines = text.split('\n'), steps = [];
  for (let index = 0; index < lines.length; index++) {
    const start = /^(\s*)- uses: actions\/setup-node@/.exec(lines[index]);
    if (!start) continue;
    const indent = start[1].length, step = [lines[index]];
    for (let next = index + 1; next < lines.length; next++) {
      const line = lines[next];
      if (line.trim() !== '' && line.search(/\S/) <= indent) break;
      step.push(line);
    }
    steps.push(step.join('\n'));
  }
  return steps;
}

test('a step that sets up Node is found with its inputs and nothing past it', () => {
  const steps = setupNodeSteps([
    '    steps:',
    '      - uses: actions/setup-node@v7',
    '        with:',
    '          node-version-file: .node-version',
    '      - run: node --version',
    '          node-version: 1.0.0',
  ].join('\n'));
  assert.equal(steps.length, 1);
  assert.match(steps[0], /node-version-file: \.node-version/);
  assert.doesNotMatch(steps[0], /node-version: 1\.0\.0/);
});

test('every workflow that sets up Node reads .node-version', () => {
  let found = 0;
  for (const name of readdirSync(workflows).filter(file => /\.ya?ml$/.test(file))) {
    for (const step of setupNodeSteps(readFileSync(path.join(workflows, name), 'utf8'))) {
      found++;
      assert.match(step, /^\s*node-version-file: \.node-version\s*$/m, `${name} sets up Node without .node-version:\n${step}`);
      assert.doesNotMatch(step, /^\s*node-version:/m, `${name} names its own Node version:\n${step}`);
    }
  }
  assert.ok(found > 0, 'the workflows set up Node somewhere');
});
