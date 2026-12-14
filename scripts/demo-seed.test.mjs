import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDemoInstallation, demoTargetRefusal, evaluateDemoWatch, fillDemo, main, markDemoDevelopment, recordDemoOsObservation, REQUIRED_DEMO_ENTRIES, verifyDemoRelease } from './demo-seed.mjs';
import { runCommand } from './run-command.mjs';
import { generateDemoScenario, demoCodebaseReports } from './demo-scenario.mjs';
import { demoCodebaseVerdicts } from './demo-store.mjs';
import * as codebaseRules from '../packages/contract/src/codebase-measures.ts';

const root = path.resolve(import.meta.dirname, '..');
const scenario = () => generateDemoScenario({ seed: 'refusal-proof', cutoff: '2025-10-16T12:00:00.000Z', release: '1'.repeat(40) });

test('synthetic OS reporting uses the released store observer before workflow history and refuses invented scheduler evidence', async () => {
  const facts = scenario(), os = facts.assets.find(asset => asset.isOs);
  const observed = ['pulsesReceived', 'ledgerRows', 'openFlagsError', 'openFlagsWarn', 'openFlagsInfo'];
  for (const defect of [null, 'held-jobs', 'unknown-jobs', 'no-os', 'missing-report', 'scheduler', 'heartbeat']) {
    let called = false;
    const report = { asset: os.id, generatedAt: facts.manifest.cutoff, capabilities: [...observed], metrics: Object.fromEntries(observed.map(metric => [metric, { last24h: 0, avg7d: 0, total: 0 }])) };
    if (defect === 'scheduler') { report.capabilities.push('cronRunSuccess'); report.metrics.cronRunSuccess = { last24h: 1, avg7d: 1, total: 1 }; }
    if (defect === 'heartbeat') report.capabilities.push('runnerHeartbeat');
    const capability = { STORE: { read: work => work({ query: async (sql, args) => {
      if (sql.includes('job_runs')) return defect === 'unknown-jobs' ? [] : [{ jobs: defect === 'held-jobs' ? 1 : 0 }];
      assert.deepEqual(args, [os.id, facts.manifest.cutoff]);
      return defect === 'missing-report' ? [] : [{ envelope: JSON.stringify(report) }];
    } }) } };
    const released = async (received, at) => { called = true; assert.equal(received, capability); assert.equal(at, Date.parse(facts.manifest.cutoff)); return defect === 'no-os' ? null : { pulseId: 1 }; };
    if (defect) await assert.rejects(recordDemoOsObservation(capability, facts, released));
    else assert.deepEqual(await recordDemoOsObservation(capability, facts, released), { synthetic: true, ...report });
    assert.equal(called, !['held-jobs', 'unknown-jobs'].includes(defect));
  }
});

test('the unchanged demo watch reads only its own store, records before task closure and cannot change ledger rows', async () => {
  const facts = scenario();
  // The repair the evaluator confirms, then the redesign it rejects, each at its own final check.
  const stories = [facts.manifest.stories.repair, facts.manifest.slide];
  const outcome = id => id === facts.manifest.slide.watchId ? 'kill_confirmed' : 'ship_confirmed';
  for (const defect of [null, 'late', 'ledger', 'binding', 'failed', 'verdict']) {
    let ledgerReads = 0; let evaluated = 0;
    const store = { inWorkspace: async (workspace, work, options) => {
      assert.equal(workspace, facts.manifest.workspaceId);
      assert.deepEqual(options, { readOnly: true });
      return work({ query: async (sql, args) => {
        if (sql.includes('ledger_entries')) return [{ row: JSON.stringify({ amount: defect === 'ledger' && ledgerReads++ ? 101 : 100 }) }];
        const story = stories.find(entry => entry.watchId === args[0]);
        assert.ok(story);
        return [{ status: 'closed', outcome: outcome(story.watchId), closed_at: defect === 'late' ? facts.manifest.cutoff : story.checkAt, checked_at: story.checkAt, baseline: '{"days":28}', post: '{"days":28}' }];
      } });
    } };
    const run = async (env, now) => {
      const story = stories[evaluated++];
      assert.equal(now, Date.parse(story.checkAt));
      if (defect === 'binding') return env.SIGNAL_RAW;
      return { failed: defect === 'failed' ? [{ id: 'failed' }] : [], overdue: [], closed: [{ id: story.watchId, outcome: defect === 'verdict' ? 'inconclusive' : outcome(story.watchId) }] };
    };
    if (defect) await assert.rejects(evaluateDemoWatch(store, facts, run));
    else {
      const receipt = await evaluateDemoWatch(store, facts, run);
      assert.equal(receipt.evaluatedAt, facts.manifest.stories.repair.checkAt);
      assert.equal(receipt.slide.evaluatedAt, facts.manifest.slide.checkAt);
      assert.equal(receipt.slide.reading.outcome, 'kill_confirmed');
      assert.match(receipt.ledgerSha256, /^[a-f0-9]{64}$/u);
      assert.equal(evaluated, 2);
    }
    assert.ok(evaluated >= 1);
  }
});
function folder(t) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'noticeos-demo-refusal-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const plan = home => ({ root, home, port: 6020, doorPort: 6021, mark: path.join(home, '.made-by-pnpm-start') });

test('existing folders, private targets and inherited installation selectors refuse before preparation', async t => {
  const dir = folder(t);
  const held = path.join(dir, 'held'); mkdirSync(held); writeFileSync(path.join(held, 'keep'), 'unchanged');
  const link = path.join(dir, 'link'); symlinkSync(held, link);
  const fixtureRoot = path.join(dir, 'public-source'); mkdirSync(fixtureRoot);
  const calls = [];
  const options = { prepare: async () => { calls.push('prepare'); throw new Error('unexpected'); }, open: () => { calls.push('open'); throw new Error('unexpected'); }, loadEvaluator: async () => { calls.push('evaluator'); throw new Error('unexpected'); } };
  for (const home of [held, link, fixtureRoot, path.join(fixtureRoot, 'installation', 'new-demo'), path.join(fixtureRoot, '.local/runtime', 'new-demo')]) {
    await assert.rejects(createDemoInstallation({ home, root: fixtureRoot, port: 6020, scenario: scenario(), env: {} }, options));
  }
  for (const key of ['DATABASE_URL', 'NOTICEOS_POSTGRES_SECRETS', 'NOTICEOS_POSTGRES_PORT', 'NOTICEOS_HOME', 'NOTICEOS_INSTALLATION_DIR']) {
    await assert.rejects(createDemoInstallation({ home: path.join(dir, 'new'), port: 6020, scenario: scenario(), env: { [key]: 'private-target' } }, options));
  }
  assert.deepEqual(calls, []);
  assert.equal(readFileSync(path.join(held, 'keep'), 'utf8'), 'unchanged');
});

test('a setup that cannot prove it created the database never opens its store', async t => {
  const dir = folder(t);
  for (const result of [{ ok: false, line: 'uncertain' }, { ok: true, created: false, env: {} }]) {
    let opened = false;
    await assert.rejects(createDemoInstallation({ home: path.join(dir, 'new'), port: 6020, scenario: scenario(), env: {} }, {
      prepare: async () => result,
      open: () => { opened = true; throw new Error('unexpected store'); },
      loadEvaluator: async () => ({ evaluatePulse: () => [], provenance: null }),
    }), /did not prove a new database/u);
    assert.equal(opened, false);
  }
});

async function committedSource(t) {
  const dir = folder(t);
  const entries = REQUIRED_DEMO_ENTRIES;
  for (const entry of entries) { mkdirSync(path.dirname(path.join(dir, entry)), { recursive: true }); writeFileSync(path.join(dir, entry), 'export {};\n'); }
  const git = async args => { const result = await runCommand('git', ['-C', dir, ...args], { timeoutMs: 5000 }); assert.equal(result.code, 0); return result.stdout.trim(); };
  await git(['init']); await git(['add', '--', ...entries]);
  await git(['-c', 'user.name=Demo fixture', '-c', 'user.email=fixture@example.com', 'commit', '-m', 'Own synthetic release']);
  return { dir, release: await git(['rev-parse', 'HEAD']) };
}

test('dirty, untracked or uncommitted public inputs cannot claim exact release provenance', async t => {
  const { dir, release } = await committedSource(t);
  assert.equal((await verifyDemoRelease(dir, release)).release, release);
  writeFileSync(path.join(dir, 'packages/contract/src/rules.ts'), 'export const changed = true;\n');
  await assert.rejects(verifyDemoRelease(dir, release), /clean, committed/u);
  writeFileSync(path.join(dir, 'packages/contract/src/rules.ts'), 'export {};\n');
  writeFileSync(path.join(dir, 'scripts/untracked.mjs'), 'export {};\n');
  await assert.rejects(verifyDemoRelease(dir, release), /clean, committed/u);
  rmSync(path.join(dir, 'scripts/untracked.mjs'));
  rmSync(path.join(dir, 'scripts/demo-store.mjs'));
  await assert.rejects(verifyDemoRelease(dir, release), /clean, committed/u);
});

test('release checks ignore planted Git selectors and cannot run caller filesystem monitors', async t => {
  const own = await committedSource(t);
  const redirected = await committedSource(t);
  const distinct = await runCommand('git', ['-C', redirected.dir, '-c', 'user.name=Demo fixture', '-c', 'user.email=fixture@example.com', 'commit', '--allow-empty', '-m', 'A separate caller checkout']);
  assert.equal(distinct.code, 0);
  const head = await runCommand('git', ['-C', redirected.dir, 'rev-parse', 'HEAD']);
  assert.equal(head.code, 0);
  redirected.release = head.stdout.trim();
  assert.notEqual(redirected.release, own.release);
  const caller = folder(t);
  const touched = path.join(caller, 'monitor-ran');
  const monitor = path.join(caller, 'monitor');
  writeFileSync(monitor, `#!/bin/sh\nprintf invoked > '${touched}'\n`, { mode: 0o700 });
  const configuration = path.join(caller, 'gitconfig');
  writeFileSync(configuration, `[core]\nfsmonitor = ${monitor}\n`);
  const local = await runCommand('git', ['-C', own.dir, 'config', 'core.fsmonitor', monitor]);
  assert.equal(local.code, 0);
  const env = { PATH: process.env.PATH, HOME: caller,
    GIT_DIR: path.join(redirected.dir, '.git'), GIT_WORK_TREE: redirected.dir,
    GIT_INDEX_FILE: path.join(caller, 'foreign-index'), GIT_CONFIG_GLOBAL: configuration,
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: monitor };
  assert.equal((await verifyDemoRelease(own.dir, own.release, { env })).release, own.release);
  assert.equal(existsSync(touched), false);
  assert.equal(existsSync(env.GIT_INDEX_FILE), false);
  await assert.rejects(verifyDemoRelease(own.dir, redirected.release, { env }), /differs from this checkout/u);
});

test('an old dist cannot replace a failed verified-source build or trigger setup', async t => {
  const { dir, release } = await committedSource(t);
  const dist = path.join(dir, 'packages/contract/dist/packages/contract/src'); mkdirSync(dist, { recursive: true });
  writeFileSync(path.join(dir, '.git/info/exclude'), 'packages/contract/dist/\n');
  const artifact = path.join(dist, 'rules.js'); writeFileSync(artifact, 'throw new Error("An old artifact was loaded");\n');
  let prepared = false;
  const facts = generateDemoScenario({ seed: 'stale-build', cutoff: '2025-10-16T12:00:00.000Z', release });
  await assert.rejects(createDemoInstallation({ root: dir, home: path.join(dir, 'new-demo'), port: 6020, scenario: facts, env: {} }, {
    prepare: async () => { prepared = true; },
  }), /verified demo contract could not be built/u);
  assert.equal(prepared, false);
  assert.equal(readFileSync(artifact, 'utf8'), 'throw new Error("An old artifact was loaded");\n');
});

test('future observations refuse before creating installation resources', async t => {
  const dir = folder(t);
  const future = generateDemoScenario({ seed: 'future', cutoff: '9999-10-16T12:00:00.000Z', release: '1'.repeat(40) });
  let called = false;
  await assert.rejects(createDemoInstallation({ home: path.join(dir, 'new'), port: 6020, scenario: future, env: {} }, {
    prepare: async () => { called = true; }, loadEvaluator: async () => { called = true; },
  }), /after the current time/u);
  assert.equal(called, false);
});

test('a database without the development mark or with any held data receives no inserts', async () => {
  for (const mark of [null, 'installation']) {
    const sent = [];
    const tx = { workspaceId: '11111111-1111-4111-8111-111111111111', query: async sql => { sent.push(sql); return [{ profile: mark }]; }, execute: async () => { throw new Error('unexpected insert'); } };
    await assert.rejects(fillDemo(tx, scenario(), { evaluatePulse: () => [], codebaseRules }), /not marked for development/u);
    assert.equal(sent.length, 2);
  }
  for (const heldTable of ['assets', 'pulses', 'codebase_reports', 'ledger_entries', 'integration_connections']) {
    let inserted = false;
    const tx = { workspaceId: '11111111-1111-4111-8111-111111111111', query: async sql => {
      if (sql.includes('current_setting')) return [{ profile: 'development' }];
      if (sql.includes('count(*)')) return [Object.fromEntries([...sql.matchAll(/AS (\w+)/gu)].map(([, table]) => [table, table === heldTable ? 1 : 0]))];
      return [];
    }, execute: async () => { inserted = true; } };
    await assert.rejects(fillDemo(tx, scenario(), { evaluatePulse: () => [], codebaseRules }), /already holding data/u);
    assert.equal(inserted, false);
  }
});

test('the seed stores every codebase report as revision 1 and the codebase flags its rules raised', async () => {
  const facts = scenario();
  const executed = [];
  const returning = { run_seq: 1n, series_id: 1n, entry_id: 1n, pulse_id: 1n };
  let reportNumber = 40;
  const tx = { workspaceId: facts.manifest.workspaceId,
    query: async (sql, args) => {
      if (sql.includes('current_setting')) return [{ profile: 'development' }];
      if (sql.includes('count(*)')) return [Object.fromEntries([...sql.matchAll(/AS (\w+)/gu)].map(([, table]) => [table, 0]))];
      if (sql.includes('INSERT INTO noticeos.codebase_reports')) { executed.push({ sql, args }); return [{ report_number: String(reportNumber += 1) }]; }
      const key = Object.keys(returning).find(name => sql.includes(`RETURNING ${name}`));
      return key ? [{ [key]: returning[key] }] : [];
    },
    execute: async (sql, args) => { executed.push({ sql, args }); } };
  await assert.rejects(fillDemo(tx, facts, { evaluatePulse: () => [] }), /released codebase rules are required/u);
  assert.equal(executed.length, 0);
  const counts = await fillDemo(tx, facts, { evaluatePulse: () => [], codebaseRules });
  const reports = executed.filter(({ sql }) => sql.includes('INSERT INTO noticeos.codebase_reports'));
  const seeded = demoCodebaseReports(facts);
  assert.equal(reports.length, seeded.length);
  assert.equal(counts.codebaseReports, seeded.length);
  assert.match(reports[0].sql, /\(workspace_id, asset_id, report_date, revision, commit, ref, generated_at, received_at, envelope\)\s+VALUES \(\$1::uuid, \$2, \$3::date, 1, .*RETURNING report_number/su);
  reports.forEach(({ args }, i) => {
    const report = seeded[i];
    const [workspace, asset, date, commit, ref, generatedAt, receivedAt, envelope] = args;
    assert.deepEqual([workspace, asset, date, commit, ref, generatedAt, receivedAt], [facts.manifest.workspaceId, report.asset, report.date, report.envelope.repository.commit, 'main', report.envelope.generatedAt, report.receivedAt]);
    assert.deepEqual(JSON.parse(envelope), report.envelope);
    assert.equal(date, generatedAt.slice(0, 10));
    assert.ok(receivedAt > generatedAt);
  });
  // The flags carry the numbers the store handed the reports.
  const expected = demoCodebaseVerdicts(seeded, codebaseRules, seeded.map((_, i) => 41 + i));
  assert.ok(expected.every(flag => flag.inputs.report.reportNumber > 40));
  const flags = executed.filter(({ sql, args }) => sql.includes('INSERT INTO noticeos.flags') && String(args[7]).startsWith('codebase-'));
  assert.equal(flags.length, expected.length);
  assert.equal(counts.codebaseFlags, expected.length);
  assert.ok(expected.length > 0 && expected.some(flag => flag.resolvedAt === null) && expected.some(flag => flag.resolvedAt !== null));
  flags.forEach(({ args }, i) => {
    const flag = expected[i];
    assert.deepEqual(args, [facts.manifest.workspaceId, flag.asset, flag.firedAt, flag.severity, flag.kind, flag.metric, flag.message, flag.ruleId, JSON.stringify(flag.inputs), flag.resolvedAt]);
  });
  // No report of the site still setting up, and the cleanup that ended Pinwell's unused packages is on its timeline.
  assert.ok(!reports.some(({ args }) => args[1] === 'freshrows.example'));
  assert.ok(executed.some(({ sql, args }) => sql.includes('INSERT INTO noticeos.annotations') && sql.includes("'deploy'") && args[0] === facts.manifest.workspaceId && args[1] === facts.manifest.dependencyCleanup.asset && args[2] === facts.manifest.dependencyCleanup.annotationAt));
});

test('hosted reports, money and task history use the same two products', () => {
  const full = scenario();
  const hosted = generateDemoScenario({ ...full.manifest, portfolio: 'hosted' });
  assert.notEqual(hosted.manifest.workspaceId, full.manifest.workspaceId);
  const products = hosted.assets.filter(asset => !asset.isOs).map(asset => asset.id);
  assert.deepEqual(products, ['trailnotes.example', 'pinwell.example']);
  const accounts = hosted.pulses.filter(p => p.metrics.signed_in_users);
  assert.ok(accounts.length > 28);
  assert.ok(accounts.every(p => p.asset === 'pinwell.example' && p.capabilities.includes('signed_in_users')
    && p.metrics.source_saves && p.metrics.signed_in_users.last24h > 0));
  const system = hosted.assets.find(asset => asset.isOs);
  assert.ok(system);
  const allowed = new Set([...products, system.id]);
  for (const rows of [hosted.daily, hosted.ledger, hosted.adRevenue, hosted.subscriptionDays,
    hosted.pulses, hosted.codebaseRuns, hosted.manifest.taskProjects, hosted.tasks]) {
    assert.ok(rows.every(row => allowed.has(row.asset)));
  }
  for (const id of products) {
    assert.ok(hosted.daily.some(row => row.asset === id));
    assert.ok(hosted.ledger.some(row => row.asset === id && row.kind === 'revenue'));
  }
});

test('facts changed independently of the manifest refuse before any database query', async () => {
  const facts = scenario(); facts.daily[0].sessions++;
  let queried = false;
  const tx = { query: async () => { queried = true; }, execute: async () => {} };
  await assert.rejects(fillDemo(tx, facts, { evaluatePulse: () => [] }), /differ from their declared scenario/u);
  assert.equal(queried, false);
});

test('development marking uses only the proven new container and rejects uncertain ownership', async () => {
  const facts = scenario();
  const own = { project: 'noticeos-start-abcdef1234567890', compose: '/owned/public/compose.yaml', secrets: '/owned/new/secrets', port: 6022 };
  const id = 'a'.repeat(64); const image = 'postgres:18.6@sha256:' + 'b'.repeat(64); const volume = own.project + '_postgres-data';
  const empty = { workspaces: '1', workspace: facts.manifest.workspaceId, assets: '0', pulses: '0', ledger: '0', signals: '0', tasks: '0', connections: '0' };
  for (const defect of [null, 'history', 'workspace', 'container', 'project', 'image', 'oneoff', 'volume']) {
    const calls = [];
    const store = { inWorkspace: async (workspace, work, options) => {
      assert.equal(workspace, facts.manifest.workspaceId); assert.deepEqual(options, { readOnly: true });
      return work({ query: async sql => { assert.equal(/BEGIN|SET LOCAL|COMMIT/u.test(sql), false); return [{ ...empty, ...(defect === 'history' ? { ledger: '1' } : defect === 'workspace' ? { workspace: 'other' } : {}) }]; } });
    } };
    const run = async (command, args, options) => {
      calls.push(args); assert.equal(command, 'docker'); assert.equal(options.timeoutMs, 10_000);
      assert.equal(options.env.NOTICEOS_POSTGRES_SECRETS, own.secrets); assert.equal(options.env.NOTICEOS_POSTGRES_PORT, String(own.port));
      let stdout = '';
      if (args[0] === 'compose') stdout = JSON.stringify({ name: own.project, services: { postgres: { image } }, volumes: { 'postgres-data': { name: volume } } });
      else if (args[1] === 'ls') stdout = defect === 'container' ? '' : id;
      else if (args[0] === 'container') stdout = JSON.stringify({ id, image: defect === 'image' ? 'other' : image, labels: { 'com.docker.compose.project': defect === 'project' ? 'other' : own.project, 'com.docker.compose.service': 'postgres', 'com.docker.compose.oneoff': defect === 'oneoff' ? 'True' : 'False' }, mounts: [{ Type: 'volume', Name: volume, Destination: '/var/lib/postgresql' }] });
      else if (args[0] === 'volume') stdout = JSON.stringify({ Name: volume, Labels: { 'com.docker.compose.project': defect === 'volume' ? 'other' : own.project } });
      return { code: 0, stdout };
    };
    const execute = () => markDemoDevelopment(own, { root: '/owned/public' }, facts, store, {}, run);
    if (defect) { await assert.rejects(execute()); assert.equal(calls.some(args => args[0] === 'exec'), false); }
    else { await execute(); assert.deepEqual(calls.at(-1), ['exec', id, 'psql', '-X', '--no-password', '--username', 'postgres', '--dbname', 'noticeos', '--set', 'ON_ERROR_STOP=1', '--command', "ALTER DATABASE noticeos SET noticeos.profile = 'development';"]); }
  }
});

test('CLI requires explicit synthetic confirmation and never prints an input or raw failure', async () => {
  let output = ''; let error = '';
  const code = await main(['--seed', 'private-text'], { write: text => { output += text; } }, { write: text => { error += text; } });
  assert.equal(code, 1);
  assert.equal(output, '');
  assert.ok(error.includes('Demo seed refused'));
  assert.equal(error.includes('private-text'), false);
  assert.ok(demoTargetRefusal(plan(root), {}).includes('holds this checkout'));
  const cli = await runCommand(process.execPath, [path.join(root, 'scripts/demo-seed.mjs'), '--seed', 'private-text'], { timeoutMs: 5000 });
  assert.equal(cli.code, 1);
  assert.equal(cli.stdout, '');
  assert.ok(cli.stderr.includes('Demo seed refused'));
  assert.equal(cli.stderr.includes('private-text'), false);
});

test('demo delegates its exact workspace to guarded setup without a custom schema application', async t => {
  const dir = folder(t); const facts = scenario(); let prepared;
  await assert.rejects(createDemoInstallation({ home: path.join(dir, 'new'), port: 6320, scenario: facts, env: {} }, {
    prepare: async (plan, options) => { prepared = options; return { ok: true, created: true, env: {} }; },
    open: () => { throw new Error('must not open without schema provenance'); },
    loadEvaluator: async () => ({ evaluatePulse: () => [], provenance: null }),
  }), /did not prove a new database/u);
  assert.deepEqual(prepared.workspace, { slug: 'demo', displayName: 'Synthetic demo', workspaceId: facts.manifest.workspaceId });
  assert.equal(Object.hasOwn(prepared, 'apply'), false, 'the fresh helper owns migration/bootstrap application');
});

test('development marking follows guarded setup and the app workspace read, and a refusal closes the store without seeding', async t => {
  const dir = folder(t); const facts = scenario(); const home = path.join(dir, 'new'); const calls = [];
  const store = { onlyWorkspace: async () => { calls.push('workspace'); return facts.manifest.workspaceId; },
    inWorkspace: async () => { throw new Error('must not seed after marking refusal'); }, close: async () => { calls.push('close'); } };
  await assert.rejects(createDemoInstallation({ home, port: 6320, scenario: facts, env: {} }, {
    prepare: async (_plan, options) => {
      calls.push('prepare'); assert.equal(Object.hasOwn(options, 'apply'), false);
      const secrets = path.join(home, 'postgres/secrets'); mkdirSync(secrets, { recursive: true });
      writeFileSync(path.join(secrets, 'database.url'), 'postgresql://noticeos_app@127.0.0.1:6322/noticeos');
      return { ok: true, created: true, env: {}, schema: { frozenSha256: 'a'.repeat(64), migrations: [] } };
    }, open: url => { calls.push('open'); assert.equal(new URL(url).port, '6322'); return store; },
    mark: async (own, plan, scenario, supplied, env) => {
      calls.push('mark'); assert.equal(own.port, 6322); assert.equal(plan.home, home);
      assert.equal(scenario, facts); assert.equal(supplied, store); assert.deepEqual(env, {});
      throw new Error('synthetic marking refusal');
    }, loadEvaluator: async () => ({ evaluatePulse: () => [], provenance: null }),
  }), /synthetic marking refusal/u);
  assert.deepEqual(calls, ['prepare', 'open', 'workspace', 'mark', 'close']);
});

test('the pre-mark app pool closes before a fresh marked-session pool opens for seeding', async t => {
  const dir = folder(t); const facts = scenario(); const home = path.join(dir, 'new'); const calls = [];
  let verifiedClosed = false; let marked = false;
  const verification = { onlyWorkspace: async () => { calls.push('verify workspace'); return facts.manifest.workspaceId; },
    close: async () => { calls.push('close verification'); verifiedClosed = true; } };
  const fresh = { onlyWorkspace: async () => { calls.push('fresh workspace'); throw new Error('synthetic fresh session reached'); },
    close: async () => { calls.push('close fresh'); } };
  await assert.rejects(createDemoInstallation({ home, port: 6320, scenario: facts, env: {} }, {
    prepare: async () => {
      const secrets = path.join(home, 'postgres/secrets'); mkdirSync(secrets, { recursive: true });
      writeFileSync(path.join(secrets, 'database.url'), 'postgresql://noticeos_app@127.0.0.1:6322/noticeos');
      return { ok: true, created: true, env: {}, schema: { frozenSha256: 'a'.repeat(64), migrations: [] } };
    }, open: () => {
      if (!marked) { calls.push('open verification'); return verification; }
      assert.equal(verifiedClosed, true, 'unmarked connections are retired before any fresh session is opened');
      calls.push('open fresh'); return fresh;
    }, mark: async (_own, _plan, _scenario, store) => { assert.equal(store, verification); calls.push('mark'); marked = true; },
    loadEvaluator: async () => ({ evaluatePulse: () => [], provenance: null }),
  }), /synthetic fresh session reached/u);
  assert.deepEqual(calls, ['open verification', 'verify workspace', 'mark', 'close verification', 'open fresh', 'fresh workspace', 'close fresh']);
});
