import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ASSET_ID_RE, CONFIG_ASSET_KEY_RE } from '../packages/contract/src/configuration.mts';
import { runCommand } from './run-command.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const PORTABLE = 'tsconfig.config-contract.json';
const NODE = 'tsconfig.config-contract.node.json';

const listed = spawnSync('git', ['ls-files', '-z'], { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const tracked = listed.stdout.split('\0').filter((file) => file && existsSync(path.join(repo, file)));
const sources = tracked.filter((file) => /^(?:scripts|packages)\/.*(?<!\.d)\.mts$/u.test(file));

const compile = async (project) => {
  const { code, stdout } = await runCommand(process.execPath,
    [path.join(repo, 'packages/contract/node_modules/typescript/bin/tsc'), '-p', project], { cwd: repo, timeoutMs: Infinity });
  return { code, stdout };
};

/** Compiles `text` as one source under `project`'s own rules. */
async function compileUnder(project, text) {
  const dir = mkdtempSync(path.join(tmpdir(), 'typescript-source-'));
  try {
    writeFileSync(path.join(dir, 'source.mts'), text);
    writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ extends: path.join(repo, project), include: ['source.mts'] }));
    return await compile(dir);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('a TypeScript source has no compiled copy beside it', () => {
  assert.equal(listed.status, 0);
  assert.ok(sources.includes('scripts/scheduled-jobs.mts') && sources.includes('packages/contract/src/views.mts'), 'the list found the shared sources');
  const copies = sources.flatMap((file) => ['.mjs', '.d.mts'].map((extension) => file.replace(/\.mts$/u, extension))).filter((file) => tracked.includes(file));
  assert.deepEqual(copies, [], 'Node, Vite and wrangler load the .mts itself');
});

// TypeScript, Vite and Wrangler read `./x.mjs` as `./x.mts`; Node does not, so
// the wrong extension passes the typecheck and the unit suites and fails when a
// command starts. A path can be put together from parts, so the file name alone
// is enough to refuse. A name that a hand-written module also has needs its path.
test('whatever loads a TypeScript source names its .mts file', () => {
  const NAMED = /([\w@./-]*?)([\w-]+(?:\.[\w-]+)*)\\*\.mjs\b/gu;
  // A build in these files writes a module with a source's name.
  const BUILT = { name: 'configuration', by: ['scripts/demo-evaluator.mjs', 'scripts/workspace-server-profile.test.mjs'] };
  const { join, normalize, dirname, basename } = path.posix;
  const names = new Set(sources.map((file) => basename(file, '.mts')));
  const handwritten = new Set(tracked.filter((file) => file.endsWith('.mjs')).map((file) => basename(file, '.mjs')));
  const naming = spawnSync('git', ['grep', '-zIlF', '-e', '.mjs', '--', ':!config/*.json'], { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.equal(naming.status, 0, naming.stderr);
  const wrong = [];
  for (const file of naming.stdout.split('\0').filter(Boolean)) {
    for (const [, folder, name] of readFileSync(join(repo, file), 'utf8').matchAll(NAMED)) {
      if (!names.has(name) || (name === BUILT.name && BUILT.by.includes(file))) continue;
      const targets = [join(dirname(file), folder, name), normalize(join(folder, name)).replace(/^[./]+/u, '')];
      if (!handwritten.has(name) || targets.some((target) => sources.includes(`${target}.mts`))) wrong.push(`${file}: ${folder}${name}.mjs`);
    }
  }
  assert.deepEqual([...new Set(wrong)], [], 'write .mts, the name of the file');
});

test('plain Node preserves the distinct asset and configuration-reference vocabularies', () => {
  assert.equal(ASSET_ID_RE.test('asset_name'), false);
  assert.equal(CONFIG_ASSET_KEY_RE.test('asset_name'), true);
  assert.equal(ASSET_ID_RE.test('-asset'), true);
  assert.equal(CONFIG_ASSET_KEY_RE.test('-asset'), false);
  assert.equal(ASSET_ID_RE.test('northwind.example'), true);
  assert.equal(CONFIG_ASSET_KEY_RE.test('northwind.example'), true);
});

describe('the two TypeScript projects', { concurrency: true }, () => {
  for (const project of [PORTABLE, NODE]) {
    test(`${project} compiles every source it names`, async () => {
      const { code, stdout } = await compile(project);
      assert.equal(code, 0, stdout);
    });
  }

  // What keeps a module the browser and the Workers import free of Node.
  test('a portable source cannot import node:', async () => {
    const text = "import { sep } from 'node:path';\nexport const separator: string = sep;\n";
    assert.match((await compileUnder(PORTABLE, text)).stdout, /source\.mts.*node:path/u);
    assert.equal((await compileUnder(NODE, text)).code, 0);
  });

  test('syntax Node cannot strip is refused', async () => {
    const { code, stdout } = await compileUnder(PORTABLE, 'export class Refused { constructor(readonly status: number) {} }\n');
    assert.notEqual(code, 0);
    assert.match(stdout, /TS1294/u);
  });
});
