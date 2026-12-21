// `.node-version` is the one Node pin: the images build from it and CI reads
// it. A workflow that names its own version drifts silently when the pin moves,
// as the documentation build once stayed on an older Node.
//
// The workflows are read without a YAML library, only as far as a step's own
// keys and its `with:` block. Anything that reading does not account for, an
// `actions/setup-node` reference outside a step it read or an input key it
// cannot parse, fails the check rather than escaping it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const workflows = fileURLToPath(new URL('../.github/workflows/', import.meta.url));
const KEY = /^\s*(['"]?)([\w.-]+)\1\s*:(?:\s+(.*))?$/;

/** A plain YAML scalar as written: its quotes removed or its comment dropped. */
function scalar(raw = '') {
  const text = raw.trim();
  if (text.startsWith('#')) return '';
  const quoted = /^(['"])(.*)\1(?:\s+#.*)?$/.exec(text);
  return quoted ? quoted[2] : text.replace(/\s+#.*$/, '');
}

/** `key: value` lines at one indent, the deeper lines under each key, and the lines at that indent that are not a plain key. */
function mapping(lines) {
  const keys = new Map(), unparsed = [];
  const content = lines.filter(line => line.trim() !== '' && !/^\s*#/.test(line));
  const indent = content.length ? content[0].search(/\S/) : 0;
  let current = null;
  for (const line of content) {
    const at = line.search(/\S/);
    if (at === indent) {
      const key = KEY.exec(line);
      current = key ? { value: scalar(key[3]), lines: [] } : null;
      if (key) keys.set(key[2], current);
      else unparsed.push(line.trim());
    } else if (at > indent && current) current.lines.push(line);
  }
  return { keys, unparsed };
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
    const { keys } = mapping(step);
    if (scalar(keys.get('uses')?.value).startsWith('actions/setup-node@')) steps.push(keys);
  }
  const named = lines.filter(line => !/^\s*#/.test(line) && line.includes('actions/setup-node@')).length;
  return { steps, named };
}

/** Why one setup-node step does not read `.node-version`; none when it does. A missing or inline `with:` passes no inputs. */
function pinProblems(keys) {
  const block = keys.get('with');
  const { keys: inputs, unparsed } = block && block.value === '' ? mapping(block.lines) : { keys: new Map(), unparsed: [] };
  return [
    ...(inputs.get('node-version-file')?.value === '.node-version' ? [] : ['no with: node-version-file: .node-version']),
    ...(inputs.has('node-version') ? ['names its own node-version'] : []),
    ...unparsed.map(line => `unreadable input: ${line}`),
    ...[...inputs].filter(([, input]) => input.lines.length).map(([key]) => `unreadable input: ${key} continues on another line`),
  ];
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
    '        with: # the one pin',
    '          "node-version-file": ".node-version" # read from the checkout',
    '      - uses: actions/setup-node@v7',
    '        env:',
    '          node-version-file: .node-version',
    '      - uses: actions/setup-node@v7',
    '        with:',
    '          node-version-file: .node-version',
    '          "node\\u002dversion": 24.21.0',
    '      - uses: actions/setup-node@v7',
    '        with:',
    '          node-version-file: .node-version',
    '            other',
    '      - run: node --version',
    '        env:',
    '          node-version: 1.0.0',
  ].join('\n'));
  assert.equal(named, 6);
  assert.deepEqual(steps.map(pinProblems), [
    [],
    ['no with: node-version-file: .node-version', 'names its own node-version'],
    [],
    ['no with: node-version-file: .node-version'],
    ['unreadable input: "node\\u002dversion": 24.21.0'],
    ['unreadable input: node-version-file continues on another line'],
  ]);
});

test('every workflow that sets up Node reads .node-version', () => {
  let found = 0;
  for (const name of readdirSync(workflows).filter(file => /\.ya?ml$/.test(file))) {
    const { steps, named } = setupNodeSteps(readFileSync(path.join(workflows, name), 'utf8'));
    assert.equal(steps.length, named, `${name} names actions/setup-node outside a step this check reads`);
    for (const keys of steps) {
      found++;
      assert.deepEqual(pinProblems(keys), [], `${name} sets up Node without the .node-version pin`);
    }
  }
  assert.ok(found > 0, 'the workflows set up Node somewhere');
});
