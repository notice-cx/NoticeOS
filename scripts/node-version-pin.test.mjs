// `.node-version` is the one Node pin: the images build from it and CI reads
// it. A workflow that names its own version drifts silently when the pin moves,
// as the documentation build once stayed on an older Node.
//
// The workflows are read without a YAML library, only as far as a step's own
// keys and its `with:` block. Any `actions/setup-node` reference that reading
// does not account for fails the check rather than escaping it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const workflows = fileURLToPath(new URL('../.github/workflows/', import.meta.url));
const KEY = /^\s*(['"]?)([\w.-]+)\1\s*:(?:\s+(.*))?$/;

/** A plain YAML scalar as written: its quotes removed or its trailing comment dropped. */
function scalar(raw = '') {
  const text = raw.trim();
  const quoted = /^(['"])(.*)\1(?:\s+#.*)?$/.exec(text);
  return quoted ? quoted[2] : text.replace(/\s+#.*$/, '');
}

/** `key: value` lines at one indent, with the deeper lines under each key. */
function mapping(lines) {
  const keys = new Map();
  const content = lines.filter(line => line.trim() !== '' && !/^\s*#/.test(line));
  const indent = content.length ? content[0].search(/\S/) : 0;
  let current = null;
  for (const line of content) {
    const at = line.search(/\S/);
    if (at === indent) {
      const key = KEY.exec(line);
      current = key ? { value: scalar(key[3]), lines: [] } : null;
      if (key) keys.set(key[2], current);
    } else if (at > indent && current) current.lines.push(line);
  }
  return keys;
}

/** Each `actions/setup-node` step's own keys, and how many lines name the action at all. */
function setupNodeSteps(text) {
  const lines = text.split('\n'), steps = [];
  for (let index = 0; index < lines.length; index++) {
    const item = /^(\s*)- /.exec(lines[index]);
    if (!item) continue;
    const indent = item[1].length, step = [`${item[1]}  ${lines[index].slice(indent + 2)}`];
    for (let next = index + 1; next < lines.length; next++) {
      const line = lines[next];
      if (line.trim() !== '' && line.search(/\S/) <= indent) break;
      step.push(line);
    }
    const keys = mapping(step);
    if (scalar(keys.get('uses')?.value).startsWith('actions/setup-node@')) steps.push(keys);
  }
  const named = lines.filter(line => !/^\s*#/.test(line) && line.includes('actions/setup-node@')).length;
  return { steps, named };
}

/** What one step passes to setup-node under `with:`; a missing or inline block passes nothing. */
function nodeInputs(keys) {
  const inputs = keys.get('with');
  return inputs && inputs.value === '' ? mapping(inputs.lines) : new Map();
}

test('setup-node inputs are read from the step\'s with block, however its keys are written', () => {
  const { steps, named } = setupNodeSteps([
    '    steps:',
    '      - uses: actions/setup-node@v7',
    '        with:',
    '          node-version-file: .node-version',
    '      - name: Set up Node',
    "        uses: 'actions/setup-node@v7'",
    '        with:',
    '          node-version: 24.21.0',
    '      - "uses": actions/setup-node@v7 # pinned below',
    '        with:',
    '          "node-version-file": ".node-version" # the one pin',
    '      - uses: actions/setup-node@v7',
    '        env:',
    '          node-version-file: .node-version',
    '      - run: node --version',
    '        env:',
    '          node-version: 1.0.0',
  ].join('\n'));
  assert.equal(named, 4);
  assert.deepEqual(steps.map(keys => {
    const inputs = nodeInputs(keys);
    return { pinned: inputs.get('node-version-file')?.value === '.node-version', own: inputs.has('node-version') };
  }), [
    { pinned: true, own: false },
    { pinned: false, own: true },
    { pinned: true, own: false },
    { pinned: false, own: false },
  ]);
});

test('every workflow that sets up Node reads .node-version', () => {
  let found = 0;
  for (const name of readdirSync(workflows).filter(file => /\.ya?ml$/.test(file))) {
    const { steps, named } = setupNodeSteps(readFileSync(path.join(workflows, name), 'utf8'));
    assert.equal(steps.length, named, `${name} names actions/setup-node outside a step this check reads`);
    for (const keys of steps) {
      found++;
      const inputs = nodeInputs(keys);
      assert.equal(inputs.get('node-version-file')?.value, '.node-version', `${name} sets up Node without with: node-version-file: .node-version`);
      assert.equal(inputs.has('node-version'), false, `${name} names its own Node version`);
    }
  }
  assert.ok(found > 0, 'the workflows set up Node somewhere');
});
