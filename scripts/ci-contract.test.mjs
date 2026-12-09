import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { DEV_SERVER, PR_SMOKE } from '../apps/tower/e2e/fixtures.ts';
import { JOBS as SCOPED_JOBS, NONE, neededJobs } from './ci-scope.mjs';

// The root is intentionally not a pnpm workspace. That keeps the recursive
// workspace commands valid when there are zero workspaces, but it also means
// `pnpm -r test` cannot discover this directory, and CI can skip every operator
// script test while still presenting one green test step. This contract makes
// dropping the explicit root-suite step fail the very suite the step is
// responsible for running.

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW = path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml');
const MANIFEST = path.join(REPO_ROOT, 'package.json');

test('CI and the release workflow use the Node version pinned in every image', () => {
  const version = readFileSync(path.join(REPO_ROOT, '.node-version'), 'utf8').trim();
  assert.match(version, /^\d+\.\d+\.\d+$/u);
  for (const name of ['ci.yml', 'release-image.yml']) {
    const workflow = readFileSync(path.join(REPO_ROOT, '.github', 'workflows', name), 'utf8');
    const setups = workflow.match(/uses: actions\/setup-node@/gu) ?? [];
    assert.ok(setups.length > 0, name);
    assert.equal((workflow.match(/^\s*node-version-file: \.node-version$/gmu) ?? []).length, setups.length, name);
    assert.doesNotMatch(workflow, /^\s*node-version:/mu, name);
  }
  for (const image of ['compose', 'demo', 'codebase-report']) {
    const dockerfile = readFileSync(path.join(REPO_ROOT, 'deploy', image, 'Dockerfile'), 'utf8');
    const bases = [...dockerfile.matchAll(/^FROM node:([^\s]+)\b/gmu)].map((match) => match[1]);
    assert.ok(bases.length > 0, image);
    for (const base of bases) {
      assert.equal(base.split('-')[0], version, image);
      assert.match(base, /@sha256:[0-9a-f]{64}$/u, image);
    }
  }
});

// The step that gives the suites a Postgres server. Without one,
// scripts/postgres-model.test.mjs and postgres-migrate.test.mjs would skip,
// and CI would pass without ever running the workspace-isolation proof; so
// would the Workers' suites on the store (workers/ingest/test/postgres-store.test.ts,
// apps/tower/test/postgres-store.test.ts and runner-door-e2e.test.ts).
const POSTGRES_STEP =
  '(test -x /usr/lib/postgresql/18/bin/initdb || (sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y && sudo apt-get install -y -qq --no-install-recommends postgresql-18)) && echo /usr/lib/postgresql/18/bin >> "$GITHUB_PATH"';

/** A job's gates: each `run` command, and each action of this repository it uses. */
function runCommands(workflow) {
  return [...workflow.matchAll(/^\s*-\s+(?:run:\s*(.+?)|uses:\s*(\.\/\S+))\s*$/gmu)].map((match) => match[1] ?? match[2]);
}

// Keep the checked-in two-space job layout explicit. Looking through the whole
// workflow could borrow a required gate from a different, optional job.
function jobBlock(workflow, name) {
  const lines = workflow.split('\n');
  const jobsAt = lines.indexOf('jobs:');
  assert.notEqual(jobsAt, -1, 'CI must declare jobs');
  const jobAt = lines.indexOf(`  ${name}:`, jobsAt + 1);
  assert.notEqual(jobAt, -1, `CI must declare the ${name} job`);
  const rest = lines.slice(jobAt + 1);
  const nextBlock = rest.findIndex((line) => /^(?:\S| {2}\S)/u.test(line));
  return rest.slice(0, nextBlock === -1 ? undefined : nextBlock).join('\n');
}

// Each gate in one job, in order (issue #2): the Tower's unit suite, the other
// workspaces' (the two filters split `pnpm -r` between them, so every
// workspace is typechecked and tested once), the root script suite (the root
// is not a workspace, so no `pnpm -r` reaches it), the build with the browser
// smoke journeys and the journey harness (PR lane), the build with every
// browser journey, the journey harness with the UX flow gate, and the demo's
// Ntasks suites (full lane). Every job that starts Postgres puts the server binaries
// on PATH first.
const INSTALL = 'pnpm install --frozen-lockfile';
const BROWSER_INSTALL = './.github/actions/journey-browser';
const BROWSER_ACTION = path.join(REPO_ROOT, '.github', 'actions', 'journey-browser', 'action.yml');
const DEMO_NTASKS = 'node scripts/demo-ntasks-build.mjs --out "$RUNNER_TEMP/ntasks" >> "$GITHUB_ENV"';
const HARNESS = 'pnpm --filter @noticeos/tower run test:journey-harness';
const CUSTOMER_PEOPLE = 'node --import ./scripts/script-tests-setup.mjs --test scripts/local-customer-people.test.mjs';
// The journeys run as one matrix job of shards; each runs its share.
const JOURNEYS = 'pnpm --filter @noticeos/tower run test:journeys -- --shard=${{ matrix.shard }}/3';
const SMOKE = `pnpm --filter @noticeos/tower run test:journeys -- --grep ${PR_SMOKE} --shard=\${{ matrix.shard }}/2`;
const TOWER_TESTS = 'pnpm --filter @noticeos/tower run test --shard=${{ matrix.part }}/2';
const DEV_JOURNEYS = `pnpm --filter @noticeos/tower run test:journeys -- --grep ${DEV_SERVER}`;
const WALKER = 'pnpm --filter @noticeos/tower run test:ux-flows -- --shard ${{ matrix.part }}/2';
const JOBS = {
  'tower-unit': [INSTALL, 'pnpm lint', 'pnpm --filter @noticeos/tower run typecheck', POSTGRES_STEP, TOWER_TESTS],
  'ingest-unit': [INSTALL, "pnpm -r --filter '!@noticeos/tower' typecheck", POSTGRES_STEP, "pnpm -r --filter '!@noticeos/tower' test"],
  scripts: [INSTALL, POSTGRES_STEP, 'pnpm test:scripts'],
  smoke: [INSTALL, POSTGRES_STEP, 'pnpm -r build', BROWSER_INSTALL, HARNESS, CUSTOMER_PEOPLE, SMOKE],
  browser: [INSTALL, POSTGRES_STEP, 'pnpm -r build', BROWSER_INSTALL, CUSTOMER_PEOPLE, JOURNEYS],
  'flow-gate': [INSTALL, POSTGRES_STEP, BROWSER_INSTALL, HARNESS, DEV_JOURNEYS, WALKER],
  // The demo's suites get the demo's pinned Ntasks first.
  'demo-ntasks': [INSTALL, POSTGRES_STEP, DEMO_NTASKS, 'pnpm test:demo-ntasks'],
};
/** The suites that start a Postgres server, so must run after POSTGRES_STEP. */
const POSTGRES_SUITES = [TOWER_TESTS, "pnpm -r --filter '!@noticeos/tower' test", 'pnpm test:scripts',
  JOURNEYS, SMOKE, DEV_JOURNEYS, HARNESS, CUSTOMER_PEOPLE, WALKER, 'pnpm test:demo-ntasks'];
/** A suite's command without the arguments that pick its share of tests. */
const suiteOf = (command) => command.replace(/ (?:-- .*|--shard=\S+)$/u, '');
/** The lanes: a pull request whose change reaches every job it can run, and every other run. */
const LANES = { 'pull request': neededJobs('pull_request', ['pnpm-lock.yaml']), full: neededJobs('push') };

test('the workflow declares every job the scope decides, with the gates pinned here', () => {
  const workflow = readFileSync(WORKFLOW, 'utf8');
  assert.deepEqual(Object.keys(JOBS), [...SCOPED_JOBS]);
  for (const [name, expected] of Object.entries(JOBS)) {
    assert.deepEqual(runCommands(jobBlock(workflow, name)), expected, `the ${name} job's gates`);
  }
});

test('each lane runs every one of its gates exactly once, and the full lane runs every suite any lane runs', () => {
  const ran = {};
  for (const [lane, needed] of Object.entries(LANES)) {
    const gates = new Map();
    for (const name of Object.keys(JOBS).filter((job) => needed[job])) {
      for (const command of JOBS[name]) gates.set(command, (gates.get(command) ?? 0) + 1);
    }
    for (const [command, count] of gates) {
      if (command === INSTALL || command === POSTGRES_STEP || command === BROWSER_INSTALL) continue;
      assert.equal(count, 1, `the ${lane} lane runs ${command} in more than one job`);
    }
    ran[lane] = new Set([...gates.keys()].map(suiteOf));
  }
  for (const suite of ran['pull request']) assert.ok(ran.full.has(suite), `${suite} runs on a pull request but not in the full lane`);
  const every = new Set(Object.values(JOBS).flat().map(suiteOf));
  assert.deepEqual([...every].filter((suite) => !ran.full.has(suite)), [], 'the full lane runs every suite');
});

test('a Postgres suite never runs before its job puts the server binaries on PATH', () => {
  const workflow = readFileSync(WORKFLOW, 'utf8');
  for (const name of Object.keys(JOBS)) {
    const commands = runCommands(jobBlock(workflow, name));
    for (const suite of POSTGRES_SUITES.filter((command) => commands.includes(command))) {
      assert.ok(commands.indexOf(POSTGRES_STEP) !== -1 && commands.indexOf(POSTGRES_STEP) < commands.indexOf(suite),
        `${name}: ${suite} runs before the Postgres step`);
    }
  }
});

// A job downloads only what its own suites start, and PostgreSQL 18 is the
// one supported major: no job installs, or points a suite at, another.
test('each job installs only its own prerequisites, on PostgreSQL 18 alone', () => {
  const workflow = readFileSync(WORKFLOW, 'utf8');
  for (const [step, owners] of [[BROWSER_INSTALL, ['smoke', 'browser', 'flow-gate']], [DEMO_NTASKS, ['demo-ntasks']]]) {
    const jobs = Object.keys(JOBS).filter((name) => runCommands(jobBlock(workflow, name)).includes(step));
    assert.deepEqual(jobs, owners, `${step} runs only in the jobs whose suites use it`);
  }
  assert.deepEqual([...POSTGRES_STEP.matchAll(/postgresql-(\d+)/gu)].map((match) => match[1]), ['18'], 'the step installs one server major');
  assert.deepEqual([...new Set([...workflow.matchAll(/postgresql[-/](\d+)/gu)].map((match) => match[1]))], ['18'], 'no job names another PostgreSQL major');
  assert.doesNotMatch(workflow, /NOTICEOS_TEST_POSTGRES\d+_BIN/u, 'no suite receives a second set of server binaries');
});

// `pnpm test:journeys` is one command for an agent at a checkout, and two
// jobs in CI so the journeys and the flow gate run side by side. Every step of
// it still runs in the full lane: the journeys' types in the Tower typecheck
// (pinned below), the rest as the same commands.
test('CI runs every step of pnpm test:journeys', () => {
  const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));
  const steps = [...manifest.scripts['test:journeys'].matchAll(/pnpm --filter @noticeos\/tower run [\w:-]+/gu)].map((match) => match[0]);
  assert.equal(steps.length, 4, `the steps of pnpm test:journeys: ${steps.join(', ')}`);
  const full = Object.keys(JOBS).filter((name) => LANES.full[name]).flatMap((name) => JOBS[name].map(suiteOf));
  for (const step of steps) {
    const ran = step === 'pnpm --filter @noticeos/tower run typecheck:journeys' ? 'pnpm --filter @noticeos/tower run typecheck' : step;
    assert.ok(full.includes(ran), `${step} never runs in the full lane`);
  }
});

// GitHub counts a skipped required check as passing, so the verdict itself
// must refuse a job that skipped although the scope needed it.
test('the scope decides every job, and the verdict judges each against it', () => {
  const workflow = readFileSync(WORKFLOW, 'utf8');
  assert.match(workflow, /^on:\n {2}push:\n {4}branches: \[main\]\n {2}pull_request:\n {2}merge_group:\n(?: {2}#.*\n)* {2}schedule:\n {4}- cron: '[\d* ]+'\n {2}workflow_dispatch:\n/mu,
    'pull requests, the merge queue, main, a nightly run and a hand-started run');
  const scope = jobBlock(workflow, 'scope');
  assert.deepEqual(runCommands(scope), ['node scripts/ci-scope.mjs']);
  assert.match(scope, /fetch-depth: 2\n/u, "the merge commit's base parent is fetched");
  assert.match(scope, /needed: \$\{\{ steps\.scope\.outputs\.needed \}\}/u);
  assert.match(scope, /^ {4}permissions:\n {6}contents: read\n {6}actions: read\n/mu, 'the scope reads the merge queue runs, and nothing more');
  assert.match(scope, /- run: node scripts\/ci-scope\.mjs\n {8}id: scope\n {8}env:\n {10}GITHUB_TOKEN: \$\{\{ github\.token \}\}\n/u);
  for (const name of SCOPED_JOBS) {
    assert.match(jobBlock(workflow, name), new RegExp(`^ {4}needs: scope\\n {4}if: fromJSON\\(needs\\.scope\\.outputs\\.needed\\)\\['${name}'\\]\\n`, 'mu'),
      `${name} runs when the scope needs it`);
  }
  const build = jobBlock(workflow, 'build');
  assert.match(build, new RegExp(`^ {4}needs: \\[scope, ${SCOPED_JOBS.join(', ')}\\]\\n {4}if: always\\(\\)\\n`, 'mu'), 'the required check judges every job');
  assert.match(build, /NEEDS: \$\{\{ toJSON\(needs\) \}\}\n\s+NEEDED: \$\{\{ needs\.scope\.outputs\.needed \}\}/u);

  const [verdict] = runCommands(build);
  const program = /^jq -e --argjson needed "\$NEEDED" '(.+)' <<< "\$NEEDS"$/u.exec(verdict)?.[1];
  assert.ok(program, 'the verdict is one jq program over the jobs and the scope');
  const judge = (results, needed) => {
    const needs = Object.fromEntries(Object.entries({ scope: 'success', ...results }).map(([job, result]) => [job, { result }]));
    const run = spawnSync('jq', ['-e', '--argjson', 'needed', JSON.stringify(needed), program], { input: JSON.stringify(needs), encoding: 'utf8' });
    assert.equal(run.error, undefined, 'jq runs, as it does on the runner');
    return run.status === 0;
  };
  for (const [lane, needed] of Object.entries({ ...LANES, 'queued push': NONE })) {
    const passed = Object.fromEntries(SCOPED_JOBS.map((job) => [job, needed[job] ? 'success' : 'skipped']));
    assert.equal(judge(passed, needed), true, `the ${lane} lane passes when each needed job passed`);
    for (const job of SCOPED_JOBS.filter((name) => needed[name])) {
      assert.equal(judge({ ...passed, [job]: 'skipped' }, needed), false, `${lane}: a needed ${job} that skipped fails`);
      assert.equal(judge({ ...passed, [job]: 'cancelled' }, needed), false, `${lane}: a cancelled ${job} fails`);
    }
    for (const job of SCOPED_JOBS.filter((name) => !needed[name])) {
      assert.equal(judge({ ...passed, [job]: 'failure' }, needed), false, `${lane}: an unneeded ${job} that ran and failed still fails`);
    }
    assert.equal(judge({ ...passed, unnamed: 'skipped' }, needed), false, `${lane}: a job the scope does not name may not skip`);
    assert.equal(judge({ ...passed, scope: 'failure' }, needed), false, `${lane}: a failed scope fails`);
  }
});

test('job extraction cannot borrow a missing gate from a sibling job', () => {
  const workflow = 'jobs:\n  build:\n    steps:\n      - run: pnpm -r test\n\n  user-journeys:\n    steps:\n      - run: pnpm test:scripts\n';
  assert.deepEqual(runCommands(jobBlock(workflow, 'build')), ['pnpm -r test']);
  assert.throws(() => jobBlock(workflow, 'missing'), /must declare the missing job/u);
});

test('CI runs the isolated user journeys and the flow walker and keeps their evidence', () => {
  const workflow = readFileSync(WORKFLOW, 'utf8');
  for (const [name, step, evidence] of [
    ['smoke', 'test:journeys', ['playwright-report', 'test-results']],
    ['browser', 'test:journeys', ['playwright-report', 'test-results']],
    // The walker's measurements, and the screenshot a flow that could not finish names.
    ['flow-gate', 'test:ux-flows', ['ux-flows-results']],
  ]) {
    const job = jobBlock(workflow, name);
    const steps = job.split(/\n(?= {6}- )/u);
    const uploads = steps.filter((block) => /uses: actions\/upload-artifact@/u.test(block));
    assert.equal(uploads.length, 1, `${name} keeps its evidence upload`);
    for (const block of steps) {
      if (uploads.includes(block)) {
        assert.match(block, /if: always\(\)/u);
        assert.match(block, /continue-on-error:\s*true/u, `${name} keeps upload outages separate from test results`);
      } else {
        assert.doesNotMatch(block, /continue-on-error:\s*true/u, `${name} still fails when a gate fails`);
      }
    }
    for (const folder of evidence) assert.match(job, new RegExp(`apps/tower/e2e/${folder}/`, 'u'), `${name} keeps ${folder}`);
    // The journeys' workers and the flow gate's lanes on the runner: unset, a
    // small runner would run them all on one.
    assert.match(job, new RegExp(`- run: pnpm --filter @noticeos/tower run ${step}(?: -- [^\\n]+)?\\n\\s+env:\\n(?:\\s+#.*\\n)*\\s+JOURNEY_WORKERS: \\d+\\n`, 'u'),
      `${name} sets JOURNEY_WORKERS`);
  }

  // The journeys end with the flow walker, so every agent that touches the
  // Tower and runs the journeys sees its report, and so does CI. The walker
  // runs even when a journey fails, and the step fails if either does: a red
  // journey once hid the walker's result for whole runs (issue #3).
  const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));
  assert.equal(manifest.scripts?.['test:journeys'],
    'pnpm --filter @noticeos/tower run typecheck:journeys && pnpm --filter @noticeos/tower run test:journey-harness && { pnpm --filter @noticeos/tower run test:journeys; journeys=$?; pnpm --filter @noticeos/tower run test:ux-flows && exit $journeys; }');
  const tower = JSON.parse(readFileSync(path.join(REPO_ROOT, 'apps', 'tower', 'package.json'), 'utf8'));
  assert.equal(tower.scripts?.['test:ux-flows'], 'node e2e/flow-gate.mjs');
  assert.equal(manifest.scripts?.['audit:flows'], 'node apps/tower/e2e/flow-gate.mjs');
  assert.equal(manifest.scripts?.['audit:flows:baseline'], undefined, 'the walker keeps no budget to lower');
});

// Each shard runs its share of the journeys and keeps its own evidence; a
// failed shard leaves the others running, and `build` fails on any of them.
test('the journey shards together run every journey once', () => {
  const browser = jobBlock(readFileSync(WORKFLOW, 'utf8'), 'browser');
  const matrix = /^ {4}strategy:\n {6}fail-fast: false\n {6}matrix:\n {8}shard: \[([\d, ]+)\]\n/mu.exec(browser);
  assert.ok(matrix, 'the browser job is a matrix of shards, and one failing shard does not stop the rest');
  const shards = matrix[1].split(',').map(Number);
  assert.deepEqual(shards, shards.map((_, index) => index + 1), 'the shards are numbered from 1 with none missing');
  assert.ok(runCommands(browser).includes(`pnpm --filter @noticeos/tower run test:journeys -- --shard=\${{ matrix.shard }}/${shards.length}`),
    'each shard runs its own share of all the shards');
  assert.match(browser, /name: user-journey-browser-evidence-\$\{\{ matrix\.shard \}\}\n/u, 'each shard keeps its own evidence');
});

test('every job stops after at most 30 minutes', () => {
  const workflow = readFileSync(WORKFLOW, 'utf8');
  for (const name of [...Object.keys(JOBS), 'scope', 'build']) {
    const limit = /^ {4}timeout-minutes: (\d+)\n/mu.exec(jobBlock(workflow, name));
    assert.ok(limit && Number(limit[1]) <= 30, `${name} declares a time limit of at most 30 minutes`);
  }
});

// A sharded suite runs every one of its files once, across its matrix: vitest
// and Node each take one share per runner, of as many shares as runners.
test('the Tower unit suite, the smoke journeys, the root suite, the task store and the flow walker run in shards that together run every file', () => {
  const workflow = readFileSync(WORKFLOW, 'utf8');
  const shards = (name) => {
    const matrix = /^ {4}strategy:\n {6}fail-fast: false\n {6}matrix:\n {8}shard: \[([\d, ]+)\]\n/mu.exec(jobBlock(workflow, name));
    assert.ok(matrix, `${name} is a matrix of shards`);
    const numbers = matrix[1].split(',').map(Number);
    assert.deepEqual(numbers, numbers.map((_, index) => index + 1), `${name}'s shards are numbered from 1 with none missing`);
    return numbers.length;
  };
  const tower = jobBlock(workflow, 'tower-unit');
  assert.match(tower, /^ {4}strategy:\n {6}fail-fast: false\n {6}matrix:\n {8}part: \[typecheck, 1, 2\]\n/mu, 'the typecheck on one runner, the tests in two shards');
  assert.ok(runCommands(tower).includes(TOWER_TESTS), 'each Tower test shard runs its own share of 2');
  assert.match(tower, /- run: pnpm --filter @noticeos\/tower run typecheck\n {8}if: matrix\.part == 'typecheck'\n/u, 'the typecheck runs once');
  assert.match(tower, /\n {8}if: matrix\.part != 'typecheck'\n(?:.*\n)*? {6}- run: pnpm --filter @noticeos\/tower run test --shard/u, 'the typecheck runner starts no Postgres');
  assert.match(tower, /UNIT_TEST_WORKERS: 100%\n {8}if: matrix\.part != 'typecheck'\n/u, 'the typecheck runner runs no tests');
  const smoke = jobBlock(workflow, 'smoke');
  assert.equal(shards('smoke'), 2);
  for (const job of [smoke, jobBlock(workflow, 'browser')]) {
    const people = job.split(/\n(?= {6}- )/u).find(step => runCommands(step).includes(CUSTOMER_PEOPLE));
    assert.match(people ?? '', /\n {8}if: matrix\.shard == 1\n {8}env:\n {10}NOTICEOS_TEST_CUSTOMER_PEOPLE: '1'\n?/u);
  }
  assert.match(smoke, /- run: pnpm --filter @noticeos\/tower run test:journey-harness\n {8}if: matrix\.shard == 1\n/u, 'the harness runs once');
  assert.match(smoke, /name: smoke-journey-browser-evidence-\$\{\{ matrix\.shard \}\}\n/u, 'each smoke shard keeps its own evidence');
  for (const [name, suite] of [['scripts', 'pnpm test:scripts'], ['demo-ntasks', 'pnpm test:demo-ntasks']]) {
    const count = shards(name);
    assert.match(jobBlock(workflow, name), new RegExp(`- run: ${suite}\\n {8}env:\\n(?: {10}.*\\n)*? {10}NODE_OPTIONS: --test-shard=\\$\\{\\{ matrix\\.shard \\}\\}\\/${count}\\n`, 'u'),
      `${name} takes its share of the files`);
  }
  const flow = jobBlock(workflow, 'flow-gate');
  assert.match(flow, /^ {4}strategy:\n {6}fail-fast: false\n {6}matrix:\n {8}part: \[journeys, 1, 2\]\n/mu, 'the dev-server journeys on one runner, the walker in two shards');
  assert.ok(runCommands(flow).includes(WALKER), 'each walker shard makes its own share of 2');
  assert.match(flow, /- run: pnpm --filter @noticeos\/tower run test:journey-harness\n {8}if: matrix\.part == 'journeys'\n/u, 'the harness runs once');
  assert.match(flow, /--grep @dev-server\n {8}env:\n(?: {10}.*\n)*? {8}if: matrix\.part == 'journeys'\n/u, 'the dev-server journeys run once');
  assert.match(flow, /--shard \$\{\{ matrix\.part \}\}\/2\n {8}env:\n(?: {10}.*\n)*? {8}if: matrix\.part != 'journeys'\n/u, 'the journeys runner walks no flows');
  assert.match(flow, /name: ux-flow-walker-report-\$\{\{ matrix\.part \}\}\n/u, 'each flow-gate runner keeps its own evidence');
});

// The journeys run against the built Tower; the few that need the dev server
// skip there and run in the full lane's flow-gate job, which has no build.
test('the journeys run against the built Tower, and those that need the dev server run on it in the full lane', () => {
  const workflow = readFileSync(WORKFLOW, 'utf8');
  for (const name of ['smoke', 'browser']) {
    const job = jobBlock(workflow, name);
    assert.match(job, /- run: pnpm -r build\n {8}env:\n(?: {10}#.*\n)* {10}JOURNEY_BUILD: '1'\n/u, `${name} builds the Tower as its journeys run it`);
    assert.match(job, /\n {10}JOURNEY_BUILT_CLIENT: \$\{\{ github\.workspace \}\}\/apps\/tower\/dist\/client\n/u, `${name} runs the journeys against that build`);
  }
  const flow = jobBlock(workflow, 'flow-gate');
  assert.doesNotMatch(flow, /JOURNEY_BUILT_CLIENT|JOURNEY_BUILD/u, 'the flow gate runs on the dev server');
  assert.ok(runCommands(flow).includes(DEV_JOURNEYS), 'the dev-server journeys run in the flow gate');
  assert.equal(LANES.full['flow-gate'], true, 'the flow gate is in the full lane');
});

// A runner that lacks Chromium's libraries takes them from the cache; a run
// that downloaded none saves nothing, so an empty folder never claims the key.
test('the journey browser action installs Chromium and keeps the libraries it downloads', () => {
  const action = readFileSync(BROWSER_ACTION, 'utf8');
  assert.match(action, /^ {6}run: pnpm --filter @noticeos\/tower run journey:install --with-deps\n/mu, 'it installs the browser and its libraries');
  assert.match(action, /uses: actions\/cache\/restore@v\d+\n {6}with:\n {8}path: ~\/chromium-libraries\/\*\.deb\n {8}key: chromium-libraries-\$\{\{ runner\.os \}\}-\$\{\{ steps\.playwright\.outputs\.version \}\}\n/u);
  assert.match(action, /Dir::Cache::Archives "%s\/chromium-libraries\/"/u, 'apt keeps its downloads in the cached folder');
  assert.match(action, /- if: steps\.libraries\.outputs\.cache-hit != 'true' && steps\.downloaded\.outputs\.packages != '0'\n {6}uses: actions\/cache\/save@v\d+\n {6}with:\n {8}path: ~\/chromium-libraries\/\*\.deb\n/u,
    'it saves only a new download, and only the packages, which the runner can read');
  assert.ok(action.indexOf('journey:install --with-deps') < action.indexOf('actions/cache/save'), 'it saves after the install');
});

// A cancelled run must not leave a skipped required check, which GitHub
// counts as passing.
test('a newer push cancels only the pull request run it replaces', () => {
  const workflow = readFileSync(WORKFLOW, 'utf8');
  assert.match(workflow, /^concurrency:\n {2}group: ci-\$\{\{ github\.event_name == 'pull_request' && github\.event\.pull_request\.number \|\| github\.run_id \}\}\n {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}\n/mu,
    'pull request runs share a group per pull request; every other run has its own');
  assert.match(jobBlock(workflow, 'build'), /^ {4}if: always\(\)\n/mu, 'build runs, and fails, on a cancelled run');
});

test('the Postgres suites run with NOTICEOS_REQUIRE_POSTGRES=1, the unit suites on the whole runner', () => {
  const workflow = readFileSync(WORKFLOW, 'utf8');
  // Match the pinned host major, including its builtin C.UTF-8 locale.
  assert.equal(Number(/postgresql\/(\d+)\/bin/u.exec(POSTGRES_STEP)[1]), 18);
  // Ubuntu's runner removes PGDG after preparing its bundled PostgreSQL 16.
  assert.match(POSTGRES_STEP, /apt\.postgresql\.org\.sh -y/u);
  for (const [name, suite] of [['tower-unit', TOWER_TESTS], ['ingest-unit', "pnpm -r --filter '!@noticeos/tower' test"], ['scripts', 'pnpm test:scripts'],
    ['demo-ntasks', 'pnpm test:demo-ntasks']]) {
    const step = new RegExp(`- run: ${suite.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\n\\s+env:\\n\\s+NOTICEOS_REQUIRE_POSTGRES: '1'\\n`, 'u');
    assert.match(jobBlock(workflow, name), step, `${suite} must run with NOTICEOS_REQUIRE_POSTGRES=1, so a server that cannot start fails the build`);
  }
  // Each unit suite has its runner to itself (scripts/unit-test-workers.mts).
  for (const name of ['tower-unit', 'ingest-unit']) {
    assert.match(jobBlock(workflow, name), /UNIT_TEST_WORKERS: 100%\n/u, `${name} uses every core`);
  }
});

// The journey harness stubs the ingest door's typed RPC. Type-checking the
// browser-journey code inside the Tower's own typecheck puts contract drift in
// the first CI gate rather than in the journey step.
test('the Tower typecheck gate also type-checks the browser-journey harness', () => {
  const tower = JSON.parse(readFileSync(path.join(REPO_ROOT, 'apps', 'tower', 'package.json'), 'utf8'));
  const steps = String(tower.scripts?.typecheck ?? '').split('&&').map((step) => step.trim());
  assert.ok(steps.includes('tsc -p e2e/tsconfig.json'),
    `apps/tower typecheck must run tsc -p e2e/tsconfig.json; it runs: ${steps.join(' && ')}`);
  assert.equal(tower.scripts?.['typecheck:journeys'], 'tsc -p e2e/tsconfig.json');
});

test('the CI root-suite command still targets every operator-script test', () => {
  const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));
  // The preload arms the config guard in each test file's process
  // (scripts/test-config-isolation.mjs); the global setup gives the run one
  // folder for its Worker bundles.
  assert.equal(
    manifest.scripts?.['test:scripts'],
    'node --import ./scripts/script-tests-setup.mjs --test-global-setup=./scripts/script-tests-global.mjs --test scripts/*.test.mjs',
    'test:scripts must remain the root Node suite over every scripts/*.test.mjs file, run on fixture configuration',
  );
});
