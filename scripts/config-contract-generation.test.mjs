import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ASSET_ID_RE, CONFIG_ASSET_KEY_RE } from '../packages/contract/src/configuration.mjs';
import { POSTHOG_FAMILY_ROWS } from '../packages/contract/src/posthog-families.mjs';
import { CONFIG_DOCUMENT_FILES } from './config-documents.mjs';
import { runCommand } from './run-command.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const PROJECTS = ['tsconfig.config-contract.json', 'tsconfig.config-contract.node.json'];

/** Every authored `scripts/*.mts` source (declarations excluded). */
function authoredScripts() {
  return readdirSync(path.join(repo, 'scripts'))
    .filter((name) => name.endsWith('.mts') && !name.endsWith('.d.mts'))
    .map((name) => `scripts/${name}`);
}

/** A throwaway copy of every generation input, so a test can make it stale:
 * both projects, every authored source, hand-written declaration and plain
 * JavaScript script under scripts/ (a Node-only source may compile against
 * one — scripts/postgres-test-cluster.mts reads the Postgres development
 * profile's implementation), and the package sources the projects list or
 * import (the contract, and the Postgres helper). */
async function withGenerationRoot(work, inputs) {
  const root = mkdtempSync(path.join(tmpdir(), 'config-generation-test-'));
  try {
    const scripts = ['scripts', 'scripts/runner'].flatMap((dir) => readdirSync(path.join(repo, dir))
      .filter((name) => /\.m[tj]s$/u.test(name)).map((name) => `${dir}/${name}`));
    for (const file of ['tsconfig.base.json', ...PROJECTS, 'scripts/generate-config-contract.mjs', ...scripts]) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      cpSync(path.join(repo, file), path.join(root, file));
    }
    // Mutation tests compile the real import graph of the affected entries.
    // The stale and missing output test below checks both complete projects.
    if (inputs) {
      for (const project of PROJECTS) {
        const file = path.join(root, project);
        const config = JSON.parse(readFileSync(file, 'utf8'));
        const include = config.include.filter(source => inputs.includes(source));
        if (include.length) writeFileSync(file, JSON.stringify({ ...config, include }));
      }
    }
    for (const dir of ['packages/contract/src', 'packages/postgres/src', 'apps/tower/shared', 'packages/mediavine/src']) {
      cpSync(path.join(repo, dir), path.join(root, dir), { recursive: true });
    }
    // Compile the actual task-row type dependency and its relative imports,
    // without borrowing the Tower's ambient types or installing dependencies.
    cpSync(path.join(repo, 'packages/contract/package.json'), path.join(root, 'packages/contract/package.json'));
    mkdirSync(path.join(root, 'apps/tower/node_modules/@noticeos'), { recursive: true });
    symlinkSync(path.join(root, 'packages/contract'), path.join(root, 'apps/tower/node_modules/@noticeos/contract'));
    // The task rows name people, agents and models by Ntasks's own rule.
    symlinkSync(path.join(repo, 'apps/tower/node_modules/@notice-cx'), path.join(root, 'apps/tower/node_modules/@notice-cx'));
    // The compiler must see the exact imported product-default types. Copy only
    // the canonical neutral documents; the read guard permits this test's
    // declared source inputs and continues to refuse installation documents.
    mkdirSync(path.join(root, 'config'), { recursive: true });
    for (const file of CONFIG_DOCUMENT_FILES) writeFileSync(path.join(root, file), readFileSync(path.join(repo, file)));
    // TypeScript and zod for the contract; croner for the runner and the root's
    // own @types/node for the Node-only project; the Postgres
    // driver's types for its helper — linked, never copied. The Tower's
    // ambient dependencies are deliberately absent; its private node_modules
    // contains only the copied contract package and Ntasks's, which its shared
    // types need.
    for (const dir of ['node_modules', 'packages/contract/node_modules', 'packages/postgres/node_modules']) {
      mkdirSync(path.dirname(path.join(root, dir)), { recursive: true });
      symlinkSync(path.join(repo, dir), path.join(root, dir));
    }
    const run = async (...args) => {
      const { code, stdout, stderr } = await runCommand(process.execPath, [path.join(root, 'scripts/generate-config-contract.mjs'), ...args], { timeoutMs: Infinity });
      return { status: code, stdout, stderr };
    };
    return await work(root, run);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

/** Replace exactly one occurrence of `from` in a copied source. */
function edit(root, file, from, to) {
  const target = path.join(root, file);
  const before = readFileSync(target, 'utf8');
  assert.equal(before.split(from).length, 2, `${file} holds exactly one ${JSON.stringify(from)}`);
  writeFileSync(target, before.replace(from, to));
}

// An authored source no project lists would compile nowhere,
// and its committed .mjs/.d.mts could drift with every gate green.
test('every authored scripts/*.mts belongs to exactly one generation project', () => {
  const listed = PROJECTS.flatMap((project) => JSON.parse(readFileSync(path.join(repo, project), 'utf8')).include);
  for (const source of authoredScripts()) {
    assert.equal(listed.filter((file) => file === source).length, 1, `${source} must be in one of ${PROJECTS.join(', ')}`);
  }
  assert.ok(authoredScripts().includes('scripts/scheduled-jobs.mts') && authoredScripts().includes('scripts/workflow-history.mts'),
    'the walk found the shared runtime sources');
});

test('plain Node preserves the distinct asset and configuration-reference vocabularies', () => {
  assert.equal(ASSET_ID_RE.test('asset_name'), false);
  assert.equal(CONFIG_ASSET_KEY_RE.test('asset_name'), true);
  assert.equal(ASSET_ID_RE.test('-asset'), true);
  assert.equal(CONFIG_ASSET_KEY_RE.test('-asset'), false);
  assert.equal(ASSET_ID_RE.test('northwind.example'), true);
  assert.equal(CONFIG_ASSET_KEY_RE.test('northwind.example'), true);
});

// Each case compiles its own copy, so the cases run side by side: run one
// after another, their compiler runs make this the root suite's slowest file.
describe('generation on a changed copy', { concurrency: true }, () => {
  // The portable project is what keeps the Worker- and browser-imported modules
  // free of Node: it compiles with no ambient types at all.
  test('a node: import in a portable source fails generation', async () => {
    await withGenerationRoot(async (root, run) => {
      edit(root, 'scripts/scheduled-jobs.mts', "export const SCHEDULES_FILE = ", "import { sep } from 'node:path';\nexport const SCHEDULES_SEP = sep;\nexport const SCHEDULES_FILE = ");
      const generated = await run();
      assert.notEqual(generated.status, 0);
      assert.match(generated.stdout, /scripts\/scheduled-jobs\.mts.*node:path/);
    }, ['scripts/scheduled-jobs.mts']);
  });

  // The deliberate mismatch: a runtime that starts returning a
  // different shape than its callers compile against is a type error, not a
  // green gate and a broken caller.
  test('a return shape the declared contract does not allow fails generation', async () => {
    await withGenerationRoot(async (root, run) => {
      edit(root, 'scripts/workflow-trace.mts',
        "return { state: 'skipped', summary: 'No work was performed on this pass.' };",
        "return { status: 'skipped', summary: 'No work was performed on this pass.' };");
      const generated = await run();
      assert.notEqual(generated.status, 0);
      assert.match(generated.stdout, /scripts\/workflow-trace\.mts\(\d+,\d+\): error TS/);
      assert.equal((await run('--check')).status, 1);
    }, ['scripts/workflow-trace.mts']);
  });

  test('generation checks reject stale runtime, stale types, and missing output without repairing them', async () => {
    await withGenerationRoot(async (root, run) => {
      // Corrupt the copied outputs directly. The field-change case below
      // already checks a successful write followed by a clean --check.
      const stale = [
        'packages/contract/src/configuration.mjs', 'packages/contract/src/posthog-families.mjs',
        'scripts/config-documents.d.mts', 'scripts/scheduled-jobs.d.mts', 'scripts/workflow-history.mjs',
      ];
      for (const file of stale) writeFileSync(path.join(root, file), readFileSync(path.join(root, file), 'utf8') + '\n// stale\n');
      const missing = 'scripts/config-documents.mjs';
      rmSync(path.join(root, missing));
      const check = await run('--check');
      assert.equal(check.status, 1);
      for (const file of [...stale, missing]) assert.ok(check.stderr.includes(file), `${file} is named: ${check.stderr}`);
      for (const file of stale) assert.ok(readFileSync(path.join(root, file), 'utf8').endsWith('\n// stale\n'), `${file} is left as it was`);
      assert.equal(existsSync(path.join(root, missing)), false, `${missing} is not written by a check`);
    });
  });

  // The deliberate mismatch: a PostHog field added to the one
  // definition without regenerating is caught by the check the contract's
  // typecheck runs, and once regenerated the module the flattener imports
  // carries it. The Node project reaches the row schema through task-row's
  // Tower types and the contract package entry point.
  test('a PostHog field added to its one definition is stale until regenerated, then reaches the flattener', async () => {
    await withGenerationRoot(async (root, run) => {
      const source = path.join(root, 'packages/contract/src/posthog-families.mts');
      const before = readFileSync(source, 'utf8');
      const edited = before.replace(/('web-daily':\s*\{[^}]*fields:\s*\[)([^\]]+)(\])/u, "$1$2, 'bounces'$3");
      assert.notEqual(edited, before, 'the web-daily field list is where the test expects it');
      writeFileSync(source, edited);

      const check = await run('--check');
      assert.equal(check.status, 1);
      assert.ok(check.stderr.includes('packages/contract/src/posthog-families.mjs'), check.stderr);
      assert.ok(check.stderr.includes('packages/contract/src/posthog-families.d.mts'), check.stderr);

      const incomplete = await run();
      assert.notEqual(incomplete.status, 0);
      assert.match(incomplete.stdout, /posthog\.ts.*error TS[\s\S]*bounces/u,
        'the row schema must match the changed family before generation can succeed');
      edit(root, 'packages/contract/src/posthog.ts',
        "} satisfies PosthogRowShape<'web-daily'>);",
        "  bounces: count,\n} satisfies PosthogRowShape<'web-daily'>);");
      const regeneratedOutput = await run();
      assert.equal(regeneratedOutput.status, 0, regeneratedOutput.stdout + regeneratedOutput.stderr);
      assert.equal((await run('--check')).status, 0);
      const regenerated = await import(pathToFileURL(path.join(root, 'packages/contract/src/posthog-families.mjs')).href);
      assert.deepEqual(regenerated.POSTHOG_FAMILY_ROWS['web-daily'].fields, [...POSTHOG_FAMILY_ROWS['web-daily'].fields, 'bounces']);
    }, ['packages/contract/src/posthog-families.mts', 'scripts/task-row.mts']);
  });
});
