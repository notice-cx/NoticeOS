import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { actionArgs, main, mcpConnectHelp, readSelector, validateSelector, parseServices, stackControl } from './stack-control.mjs';
import { NOTICE_REPOSITORY, RELEASE_REPOSITORY } from './published-image.mts';
import { writeVersionMove } from './stack-operation-files.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';

const selector = { project: 'synthetic-stack', files: ['/fixture/compose.yaml'], envFile: '/fixture/compose.env', dockerHost: 'unix:///fixture/docker.sock' };
const rows = (backup = true) => ['noticeos','postgres',...(backup ? ['backup'] : [])].map((Service, i) => ({ Project: selector.project, Service, ID: String(i + 1).repeat(64), State: 'running', Health: 'healthy' }));
/** Start one existing container and wait for its health, in options every supported Compose has. */
const startStep = service => ['up','--detach','--no-deps','--no-recreate','--no-build','--pull','never','--wait','--wait-timeout','90',service];
/** The stopped task server an installation set up while its tasks were in Dolt keeps. */
const retired = { Project: selector.project, Service: 'dolt', ID: '9'.repeat(64), State: 'exited', Health: '' };
function fixture({ inventory = rows(), failure, changeAt, ndjson = false, revision = null, main = 'a'.repeat(40), development=false, at = selector, backupLabels = {} } = {}) {
  const calls = []; let inspections = 0; let output = '';
  const run = async (command, args, options) => {
    assert.ok(options.timeoutMs <= 130000 || ['logs','exec'].includes(args[9]));
    if (command === 'git') return { code:0, stdout:main };
    assert.equal(command, 'docker');
    if (args[2] === 'inspect') {
      const service = inventory.find(row => row.ID === args.at(-1)).Service;
      assert.deepEqual(args.slice(0, -1), ['--host',at.dockerHost,'inspect','--format','{{json .Config.Labels}}']);
      if (service === 'backup') return { code:0, stdout:JSON.stringify({ 'com.docker.compose.project':at.project,'com.docker.compose.service':service,...backupLabels }) };
      return { code:0, stdout:JSON.stringify({ 'com.docker.compose.project':at.project,'com.docker.compose.service':'noticeos','org.opencontainers.image.revision':revision,...(development?{'cx.noticeos.runtime':'development','cx.noticeos.checkout':'/fixture/source'}:{}) }) };
    }
    assert.deepEqual(args.slice(0, 9), ['--host',at.dockerHost,'compose','--project-name',at.project,'-f',at.files[0],'--env-file',at.envFile]);
    assert.equal(options.env.DO_NOT_FORWARD, undefined);
    const step = args.slice(9); calls.push(step);
    if (['logs','exec'].includes(step[0])) assert.equal(options.inherit, true, 'logs and jobs use the terminal');
    if (step[0] === 'ps') { inspections++; const value = inspections === changeAt ? inventory.map((row, i) => ({ ...row, ID: i === 0 ? 'f'.repeat(64) : row.ID })) : inventory;
      return { code: 0, stdout: ndjson ? value.map(JSON.stringify).join('\n') : JSON.stringify(value) }; }
    return { code: step[0] === failure ? 1 : 0, stdout: '', stderr: 'PRIVATE-SENTINEL' };
  };
  return { calls, run, out: { write: text => { output += text; } }, output: () => output, writes: () => calls.filter(step => step[0] !== 'ps'),
    database: async () => ({ ok: true }), drift: async () => ({ changed: [] }) };
}

test('selector requires an explicit local socket and unique absolute declarations', () => {
  assert.deepEqual(validateSelector(selector), selector);
  for (const patch of [{ project: 'Wrong' }, { files: [] }, { files: ['relative'] }, { files: ['/one','/one'] }, { envFile: 'relative' }, { dockerHost: 'tcp://localhost:2375' }, { dockerHost: 'ssh://example.com' }, { dockerHost: 'unix://foreign/socket' }, { dockerHost: 'unix:///socket?foreign=1' }, { extra: 'not allowed' }]) {
    assert.throws(() => validateSelector({ ...selector, ...patch }));
  }
});
test('selector refuses missing, oversized or symlinked files without reading environment secrets', () => {
  const io = { lstatSync: () => ({ isFile: () => true, isSymbolicLink: () => false, size: 100 }), readFileSync: () => JSON.stringify(selector) };
  assert.deepEqual(readSelector('/fixture/stack.json', io), selector);
  for (const defect of [ { isFile: () => false }, { isSymbolicLink: () => true }, { size: 20000 } ]) {
    assert.throws(() => readSelector('/fixture/stack.json', { ...io, lstatSync: () => ({ ...io.lstatSync(), ...defect }) }), /invalid or missing/u);
  }
});
test('status accepts NDJSON and prints only sanitized service state', async () => {
  const own = fixture({ ndjson: true }); await stackControl('status', selector, { ...own, env: { PATH: '/own/bin', DO_NOT_FORWARD: 'private' } });
  assert.equal(own.writes().length, 0); assert.match(own.output(), /noticeos: running, healthy/u);
  const unknown = parseServices(JSON.stringify(rows().map(row => ({ ...row, State: 'PRIVATE-SENTINEL', Health: 'PRIVATE-SENTINEL' }))), selector.project);
  assert.equal(unknown.get('noticeos').state, 'unknown'); assert.equal(unknown.get('noticeos').health, null);
  assert.match(own.output(), /app source: unknown/u);
});
test('status names the installation folder first, and a stack not yet in one folder by its settings file', async () => {
  const folder = { ...selector, envFile: '/srv/one installation/installation.env' };
  const own = fixture({ at: folder }); await stackControl('status', folder, own);
  assert.equal(own.output().split('\n')[0], 'installation: /srv/one installation');
  const legacy = fixture(); await stackControl('status', selector, legacy);
  assert.equal(legacy.output().split('\n')[0], `installation: legacy, its settings in ${selector.envFile}; pnpm os:convert-legacy moves it into one folder`);
});
test('status names a deleted workspace that the customer settings still name', async () => {
  const folder = testFixtureRoot('n-status-'), id = '11111111-2222-4333-8444-555555555555', envFile = path.join(folder, 'installation.env');
  try {
    const state = path.join(folder, 'state'), names = ['COMPOSE_PROJECT_NAME', 'NOTICEOS_INSTALLATION', 'NOTICEOS_APP_IMAGE', 'NOTICEOS_APP_UID', 'NOTICEOS_APP_GID', 'NOTICEOS_TOWER_PORT', 'TOWER_ALLOWED_HOSTS',
      'NOTICEOS_POSTGRES_PORT', 'NOTICEOS_DOLT_PORT', 'NOTICEOS_POSTGRES_VOLUME', 'NOTICEOS_DOLT_VOLUME', 'NOTICEOS_SPOKES_DIR', 'NOTICEOS_BACKUP_ASSETS_DIR', 'NOTICEOS_BACKUP_OFFSITE_PARENT', 'NOTICEOS_POSTGRES_SECRETS',
      'NOTICEOS_DOLT_SECRETS', 'NOTICEOS_BACKUP_PROFILE_DIR', 'NOTICEOS_BACKUP_STAGING_DIR', 'NOTICEOS_BACKUP_TRANSPORT_DIR', 'NOTICEOS_DOLT_BACKUP_VOLUME', 'NOTICEOS_NETWORK'];
    writeFileSync(envFile, [...names.map(name => `${name}="x"`), `NOTICEOS_STATE_DIR="${state}"`].join('\n'));
    for (const kept of ['installation', '.local/compose-customer']) mkdirSync(path.join(state, kept), { recursive: true });
    const customers = async () => { const own = fixture({ at: { ...selector, envFile } }); await stackControl('status', { ...selector, envFile }, own); return own.output().split('\n').filter(line => line.startsWith('customers: ')); };
    writeFileSync(path.join(state, 'installation/customer-runtime.json'), JSON.stringify({ workspaces: [{ workspaceId: id }] }));
    assert.deepEqual(await customers(), []);
    writeFileSync(path.join(state, '.local/compose-customer/deleted-workspaces.json'), JSON.stringify({ [id]: '2026-12-24' }));
    assert.match((await customers())[0], /The server has no backup worker, so it makes no backups\./u, 'its container runs, but the app has no file that names it');
    writeFileSync(path.join(state, 'backup-client.json'), '{}');
    const [line] = await customers();
    assert.match(line, new RegExp(`still names workspace ${id}, whose deletion began on 2026-12-24\\..* Backups go on`, 'u'));
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
test('status distinguishes the deployed source from main without reporting an unknown image as current', async () => {
  for (const [revision,expected] of [['a'.repeat(40),'current'],['b'.repeat(40),'main differs'],['PRIVATE-SENTINEL','unknown']]) {
    const own=fixture({revision}); await stackControl('status',selector,own);
    assert.ok(own.output().includes(`update: ${expected}`));
    assert.ok(!own.output().includes('PRIVATE-SENTINEL'));
    assert.equal(own.writes().length,0);
  }
});
test('from an installation\'s image, main is the newest published version, asked of the registry rather than git', async () => {
  for (const [published, expected] of [['a'.repeat(40), 'current'], ['c'.repeat(40), 'main differs'], [null, 'unknown']]) {
    const own = fixture({ revision: 'a'.repeat(40) });
    const run = async (command, args, options) => command === 'git' ? assert.fail('git was asked') : own.run(command, args, options);
    await stackControl('status', selector, { ...own, run, env: { NOTICEOS_CLI_IMAGE: 'ghcr.io/example/noticeos:main', NOTICEOS_DIR: '/fixture' }, published: async () => published });
    assert.ok(own.output().includes(`main: ${published ?? 'unavailable'}\n`), own.output());
    assert.ok(own.output().includes(`update: ${expected}`), own.output());
  }
});
test('from an installation\'s image, status asks the address that the installation\'s command updates from', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nos-status-address-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const asked = [];
  const status = () => stackControl('status', selector, { ...fixture({ revision: 'a'.repeat(40) }), env: { NOTICEOS_CLI_IMAGE: 'ghcr.io/example/noticeos:main', NOTICEOS_DIR: dir },
    published: async ({ repository }) => { asked.push(repository); return null; } });
  writeFileSync(path.join(dir, 'notice'), '');
  await status();
  rmSync(path.join(dir, 'notice'));
  writeFileSync(path.join(dir, 'noticeos'), '');
  await status();
  assert.deepEqual(asked, [NOTICE_REPOSITORY, RELEASE_REPOSITORY]);
});
test('development status reports mounted HEAD rather than the dependency image revision',async()=>{
 const own=fixture({development:true,revision:'b'.repeat(40)});await stackControl('status',selector,{...own,root:'/fixture/source'});
 assert.match(own.output(),/mode: development/);assert.ok(own.output().includes('app source: '+'a'.repeat(40)));
 assert.match(own.output(),/live source; pnpm os:prod returns to the image/);assert.equal(own.writes().length,0);
});
test('status names the backup worker\'s own commit, and says when it is not the app\'s', async () => {
  const [app, older] = ['a'.repeat(40), 'b'.repeat(40)];
  const say = async (options, control = {}) => { const own = fixture(options); await stackControl('status', selector, { ...own, ...control }); return own.output(); };
  const live = { root: '/fixture/source' };
  assert.ok((await say({ development: true, backupLabels: { 'org.opencontainers.image.revision': older } }, live))
    .includes(`backup source: ${older}; it differs from the app's; pnpm os:dev -- --backup moves it to this checkout\n`));
  assert.ok((await say({ development: true, backupLabels: { 'cx.noticeos.built-from': `${app}+edits` } }, live)).includes(`backup source: ${app} with uncommitted edits\n`));
  assert.ok((await say({ revision: app, backupLabels: { 'org.opencontainers.image.revision': older } })).includes(`backup source: ${older}; it differs from the app's\n`));
  assert.ok((await say({ revision: app, backupLabels: { 'org.opencontainers.image.revision': app } })).includes(`backup source: ${app}\n`));
  assert.match(await say({ revision: app }), /backup source: unknown/u);
  assert.doesNotMatch(await say({ revision: app, inventory: rows(false) }), /backup source/u);
});
test('missing, extra, duplicate and foreign services refuse before any mutation', async () => {
  for (const inventory of [rows().slice(1), [...rows(), { ...rows()[0], Service: 'foreign' }], rows().map((row,i) => i === 0 ? { ...row, Project: 'foreign' } : row), rows().map((row,i) => i === 0 ? { ...row, Service: 'backup' } : row)]) {
    const own = fixture({ inventory }); await assert.rejects(stackControl('restart', selector, own)); assert.deepEqual(own.writes(), []);
  }
  assert.throws(() => parseServices('PRIVATE-SENTINEL', selector.project), /invalid/u);
});
test('start waits Postgres, optional backup and app without creating resources', async () => {
  const own = fixture(); await stackControl('start', selector, own);
  assert.deepEqual(own.writes(), [startStep('postgres'),startStep('backup'),startStep('noticeos')]);
});
test('stop shuts down app, backup then Postgres', async () => {
  const own = fixture(); await stackControl('stop', selector, own);
  assert.deepEqual(own.writes(), [['stop','noticeos'],['stop','backup'],['stop','postgres']]);
});
test('restart stops consumers before Postgres and waits each restarted layer', async () => {
  const own = fixture(); await stackControl('restart', selector, own);
  assert.deepEqual(own.writes(), [['stop','noticeos','backup'],['restart','--no-deps','postgres'],startStep('postgres'),['restart','--no-deps','backup'],startStep('backup'),['restart','--no-deps','noticeos'],startStep('noticeos')]);
});
test('an earlier stack\'s stopped task server is neither listed, started, stopped nor restarted', async () => {
  const inventory = [...rows(), retired];
  const status = fixture({ inventory }); await stackControl('status', selector, status);
  assert.doesNotMatch(status.output(), /dolt/u);
  for (const action of ['start', 'stop', 'restart']) {
    const own = fixture({ inventory }); await stackControl(action, selector, own);
    assert.ok(own.writes().every(step => !step.includes('dolt')), action);
  }
  assert.throws(() => actionArgs('restart', ['dolt']), /Usage/u);
  assert.throws(() => actionArgs('logs', ['dolt']), /Usage/u);
});
test('a stack without a backup worker omits it and only uses existing-container operations', async () => {
  const own = fixture({ inventory: rows(false) }); await stackControl('restart', selector, own);
  assert.ok(own.writes().every(step => !step.includes('backup') && (['stop','restart'].includes(step[0]) || step.includes('--no-recreate'))));
  assert.equal(own.writes().length, 5);
});
test('restarting the app or the backup worker restarts that container alone and waits for its health', async () => {
  for (const service of ['noticeos', 'backup']) {
    const own = fixture(); await stackControl('restart', selector, { ...own, args: [service] });
    assert.deepEqual(own.writes(), [['restart','--no-deps',service],startStep(service)], service);
    assert.match(own.output(), new RegExp(`${service} restart complete\\.\\n$`, 'u'));
  }
});
test('restarting Postgres stops the app and backup worker until it is healthy again', async () => {
  const own = fixture(); await stackControl('restart', selector, { ...own, args: ['postgres'] });
  assert.deepEqual(own.writes(), [['stop','noticeos','backup'],['restart','--no-deps','postgres'],startStep('postgres'),
    startStep('backup'),startStep('noticeos')]);
  const lean = fixture({ inventory: rows(false) }); await stackControl('restart', selector, { ...lean, args: ['postgres'] });
  assert.deepEqual(lean.writes(), [['stop','noticeos'],['restart','--no-deps','postgres'],startStep('postgres'),startStep('noticeos')]);
});
test('a one-service restart names a service the stack has, and nothing else', async () => {
  for (const args of [['foreign'], ['noticeos', 'postgres'], ['--all']]) assert.throws(() => actionArgs('restart', args), /Usage/u, args.join(' '));
  const lean = fixture({ inventory: rows(false) });
  await assert.rejects(stackControl('restart', selector, { ...lean, args: ['backup'] }), /no backup worker/u);
  assert.deepEqual(lean.writes(), []);
});
test('the activity comparison refresh runs inside the running app with no arguments', async () => {
  const own = fixture(); await stackControl('refresh-comparison', selector, { ...own, args: [] });
  assert.deepEqual(own.writes(), [['exec','-T','noticeos','node','deploy/compose/entrypoint.mjs','refresh-comparison']]);
  assert.throws(() => actionArgs('refresh-comparison', ['--asset', 'example.com']), /Usage/u);
});
test('historical archive preparation uses the existing app container and refuses invalid options before opening it', async () => {
  const own = fixture();
  const workspace = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const args = ['--prepare', workspace, '--backup-bytes', '10000'];
  await stackControl('customer-archive', selector, { ...own, args });
  assert.deepEqual(own.writes(), [['exec','-T','noticeos','node','deploy/compose/entrypoint.mjs','customer-archive', ...args]]);
  assert.throws(() => actionArgs('customer-archive', ['--prepare', workspace, '--backup-bytes', '0']), /verified complete backup/u);
});
test('Google setup replaces only the selected app, keeps its custom port, and closes after refusal or interruption', async () => {
  const normal = 'a'.repeat(64), setup = 'b'.repeat(64), image = 'sha256:' + 'd'.repeat(64);
  const model = { ports: [{ host_ip: '127.0.0.1', published: '25173', target: 5173, protocol: 'tcp' }],
    environment: { NOTICEOS_CUSTOMER_GOOGLE_SETUP: '1', NOTICEOS_HOST_TOWER_ADDRESS: '127.0.0.1', NOTICEOS_HOST_TOWER_PORT: '25173' },
    image: 'noticeos-local:synthetic' };
  const updates = [], removed = [], started = [];
  const controller = new AbortController();
  const [app, postgres] = rows();
  let current = normal, appId = app.ID, databaseId = postgres.ID, healthy = true, failure, standalone = false, saved, staged;
  const recovery = { read: () => saved, save: record => { saved = record; }, clear: () => { saved = undefined; } };
  const run = async (command, args, { env }) => {
    assert.equal(command, 'docker');
    assert.deepEqual(args.slice(0, 2), ['--host', selector.dockerHost]);
    const answer = stdout => ({ code: 0, stdout });
    if (args[2] === 'image') return answer(image);
    if (args[2] === 'inspect') {
      if (staged && args.at(-1) === staged.id) return answer(`${image} ${staged.hash}`);
      assert.equal(args.at(-1), appId);
      return answer(`${image} ${current}`);
    }
    if (args[2] === 'container') {
      assert.deepEqual(args.slice(3), ['rm', staged.id]);
      assert.equal(staged.state, 'created');
      removed.push(staged.id);
      staged = undefined;
      return answer('');
    }
    const [action, ...rest] = args.slice(9);
    if (action === 'ps') return answer(JSON.stringify(rows().flatMap(row => row.Service === 'noticeos'
      ? [...(staged ? [{ ...row, ID: staged.id, State: staged.state, Health: '' }] : []),
        ...(appId ? [{ ...row, ID: appId, State: healthy ? 'running' : 'exited', Health: healthy ? 'healthy' : '' }] : [])]
      : [{ ...row, ...(row.Service === 'postgres' ? { ID: databaseId } : {}) }])));
    if (action === 'config') return rest[0] === '--hash'
      ? answer(`noticeos ${env.NOTICEOS_CUSTOMER_GOOGLE_SETUP === '1' ? setup : normal}`)
      : answer(JSON.stringify({ services: { noticeos: model } }));
    if (action === 'exec') return { code: standalone ? 1 : 0, stdout: '' };
    if (rest.includes('--no-recreate')) {
      assert.deepEqual([action, ...rest], startStep('noticeos'));
      assert.equal(current, normal);
      started.push(appId);
      healthy = true;
      return answer('');
    }
    assert.equal(action, 'up');
    assert.deepEqual(rest, ['--detach', '--no-deps', '--no-build', '--pull', 'never', '--force-recreate', '--wait', '--wait-timeout', '90', 'noticeos']);
    updates.push([env.NOTICEOS_CUSTOMER_GOOGLE_SETUP, env.NOTICEOS_TOWER_BIND]);
    const opening = env.NOTICEOS_CUSTOMER_GOOGLE_SETUP === '1';
    if (failure === 'gone') {
      appId = null;
      return { code: 1, stdout: '' };
    }
    if (failure === (opening ? 'opening-replacement' : 'closing-replacement') || !opening && failure === 'rollback-replacement') {
      staged = { id: (opening ? 'a2' : 'b2').repeat(32), hash: opening ? setup : normal, state: 'created' };
      healthy = false;
      return { code: 1, stdout: '' };
    }
    if (failure === 'stopped' && opening) {
      healthy = false;
      return { code: 1, stdout: '' };
    }
    appId = (updates.length + 3).toString(16).repeat(64).slice(0, 64);
    current = opening ? setup : normal;
    healthy = !(['unhealthy', 'rollback-replacement'].includes(failure) && current === setup);
    if (failure === 'interrupt' && current === setup) controller.abort();
    return { code: healthy ? 0 : 1, stdout: '', stderr: 'private login' };
  };
  let output = '';
  const command = (verb, signal) => stackControl('customer-google-setup', selector, { args: [verb], run, signal, recovery,
    out: { write: line => { output += line; } } });
  await command('open');
  assert.match(output, /http:\/\/127\.0\.0\.1:25173\/integrations/u);
  assert.ok(saved, 'keep the recovery record while setup is open');
  await command('open');
  assert.deepEqual(updates, [['1', '127.0.0.1']]);
  healthy = false;
  await command('close');
  await command('close');
  assert.deepEqual(updates, [['1', '127.0.0.1'], ['0', undefined]]);
  assert.equal(saved, undefined);
  failure = 'stopped';
  const originalId = appId;
  await assert.rejects(command('open'), /usual Tower address is available again/u);
  assert.deepEqual(started, [originalId]);
  assert.equal(appId, originalId);
  failure = 'unhealthy';
  await assert.rejects(command('open'), /usual Tower address is available again/u);
  failure = 'interrupt';
  await assert.rejects(command('open', controller.signal), /usual Tower address is available again/u);
  assert.equal(current, normal);
  assert.deepEqual(updates.slice(2), [['1', '127.0.0.1'], ['1', '127.0.0.1'], ['0', undefined],
    ['1', '127.0.0.1'], ['0', undefined]]);
  failure = 'gone';
  await assert.rejects(command('open'), /close to restore it/u);
  assert.ok(saved, 'a failed recovery retains the verified installation');
  failure = undefined;
  databaseId = '9'.repeat(64);
  await assert.rejects(command('close'), /supporting containers changed/u);
  assert.equal(appId, null);
  databaseId = postgres.ID;
  await command('close');
  assert.equal(saved, undefined);
  assert.equal(current, normal);
  const recoveredApp = appId;
  appId = null;
  await assert.rejects(command('close'), /missing and there is no Google setup recovery record/u);
  appId = recoveredApp;
  failure = 'opening-replacement';
  await assert.rejects(command('open'), /usual Tower address is available again/u);
  assert.deepEqual(removed, ['a2'.repeat(32)]);
  assert.equal(current, normal);
  failure = undefined;
  await command('open');
  failure = 'closing-replacement';
  await assert.rejects(command('close'), /Tower restart failed/u);
  assert.equal(saved.previousApp, appId);
  staged.state = 'running';
  await assert.rejects(command('close'), /recovery is ambiguous/u);
  assert.deepEqual(removed, ['a2'.repeat(32)]);
  staged.state = 'created';
  failure = undefined;
  await command('close');
  assert.deepEqual(removed, ['a2'.repeat(32), 'b2'.repeat(32)]);
  assert.equal(current, normal);
  assert.equal(saved, undefined);
  const beforeRollback = appId;
  failure = 'rollback-replacement';
  await assert.rejects(command('open'), /close to restore it/u);
  assert.equal(saved.previousApp, appId);
  assert.notEqual(appId, beforeRollback);
  assert.equal(current, setup);
  failure = undefined;
  await command('close');
  assert.deepEqual(removed, ['a2'.repeat(32), 'b2'.repeat(32), 'b2'.repeat(32)]);
  assert.equal(saved, undefined);
  assert.equal(current, normal);
  const beforeBadInput = updates.length;
  model.ports.push({ ...model.ports[0], host_ip: '0.0.0.0' });
  await assert.rejects(command('open'), /one loopback-only Tower port/u);
  model.ports.pop();
  standalone = true;
  await assert.rejects(command('open'), /Customer profile check failed/u);
  assert.equal(updates.length, beforeBadInput);
  assert.throws(() => actionArgs('customer-google-setup', ['--port', '15400']), /Usage/u);
});

test('the executable Google setup command acquires and releases the installation lock', t => {
  const root = testFixtureRoot('noticeos-google-setup-cli-');
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  const config = path.join(root, 'stack.json');
  const compose = path.join(root, 'compose.yaml');
  const envFile = path.join(root, 'installation.env');
  const lock = path.join(root, 'stack-deploy', 'lock');
  const observed = path.join(root, 'docker-arguments.json');
  const dockerHost = 'unix://' + path.join(root, 'nonexistent.sock');
  writeFileSync(compose, 'services: {}\n');
  writeFileSync(envFile, '');
  writeFileSync(config, JSON.stringify({ ...selector, files: [compose], envFile, dockerHost }));
  writeFileSync(path.join(bin, 'docker'), `#!${process.execPath}
const { existsSync, writeFileSync } = require('node:fs');
if (!existsSync(${JSON.stringify(lock)})) process.exit(33);
writeFileSync(${JSON.stringify(observed)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write('[]');
`, { mode: 0o700 });
  const cli = fileURLToPath(new URL('./stack-control.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'customer-google-setup', 'open', '--config', config], {
    encoding: 'utf8', timeout: 5000, env: { PATH: bin, HOME: root },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Stack is missing a required existing service/u);
  assert.deepEqual(JSON.parse(readFileSync(observed, 'utf8')), ['--host', dockerHost, 'compose', '--project-name', selector.project,
    '-f', compose, '--env-file', envFile, 'ps', '--all', '--format', 'json']);
  assert.equal(existsSync(lock), false);
});

test('a command that fails beside an unfinished update says what puts the installation back', async t => {
  const root = testFixtureRoot('noticeos-unfinished-update-');
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const config = path.join(root, 'stack.json');
  const said = async () => { let text = ''; assert.equal(await main(['status', '--config', config], { err: { write: line => { text += line; } } }), 1); return text; };
  assert.doesNotMatch(await said(), /earlier update/u);
  mkdirSync(path.join(root, 'stack-apply'));
  writeVersionMove(config, { verb: 'update' });
  assert.match(await said(), /declared files are invalid or missing\.\nAn earlier update has not finished\. If none is running, pnpm os:update or pnpm os:rollback puts the installation back\./u);
});

test('health failure stops later steps and never exposes raw subprocess errors', async () => {
  const own = fixture({ failure: 'up' }); await assert.rejects(stackControl('start', selector, own), /postgres \(running, healthy\) did not become healthy; nothing after it was started\. pnpm os:logs -- postgres shows why\./u);
  assert.equal(own.writes().length, 1); assert.ok(!own.output().includes('PRIVATE-SENTINEL'));
});
test('a replaced container refuses the next mutation', async () => {
  const own = fixture({ changeAt: 2 }); await assert.rejects(stackControl('stop', selector, own), /containers changed/u); assert.deepEqual(own.writes(), []);
});
test('help performs no configuration or Docker access and CLI failures remain redacted', async () => {
  let output = ''; const out = { write: value => { output += value; } };
  const run = async () => { throw new Error('PRIVATE-SENTINEL'); };
  assert.equal(await main(['--help'], { out, err: out, run }), 0); assert.match(output, /Usage:/u);
  const io = { lstatSync: () => ({ isFile: () => true, isSymbolicLink: () => false, size: 100 }), readFileSync: () => JSON.stringify(selector) };
  assert.equal(await main(['status','--config','/fixture/stack.json'], { out, err: out, io, run }), 1);
  assert.ok(!output.includes('PRIVATE-SENTINEL'));
});
test('status says whether the database has every migration this code carries, in the check\'s own words', async () => {
  const current = fixture(); await stackControl('status', selector, current);
  assert.match(current.output(), /database: has every migration this code carries/u);
  const behind = fixture(); await stackControl('status', selector, { ...behind, database: async () => ({ ok: false, line: 'it is 1 migration behind this code; pnpm os:migrate -- --apply brings it up to date' }) });
  assert.match(behind.output(), /database: it is 1 migration behind this code; pnpm os:migrate -- --apply/u);
});
test('logs read the stack through this terminal, bounded unless followed', async () => {
  const own = fixture(); await stackControl('logs', selector, { ...own, args: [] });
  assert.deepEqual(own.writes(), [['logs','--tail','200']]);
  const followed = fixture(); await stackControl('logs', selector, { ...followed, args: ['--follow', '--lines', '50', 'noticeos'] });
  assert.deepEqual(followed.writes(), [['logs','--tail','50','--follow','noticeos']]);
  for (const args of [['--lines','0'], ['--lines','many'], ['foreign'], ['noticeos','dolt'], ['--follow','-f']]) assert.throws(() => actionArgs('logs', args), /Usage/u, args.join(' '));
});
test('a backup, one schedule or the capacity report runs inside the running app container and nowhere else', async () => {
  for (const [action, args, job] of [['backup', [], ['backup']], ['run-job', ['0 6 * * *'], ['run-job','0 6 * * *']], ['capacity', ['--json'], ['capacity','--json']], ['capacity', [], ['capacity']]]) {
    const own = fixture(); await stackControl(action, selector, { ...own, args });
    assert.deepEqual(own.writes(), [['exec','-T','noticeos','node','deploy/compose/entrypoint.mjs',...job]], action);
  }
  assert.throws(() => actionArgs('run-job', []), /one cron expression/u);
  assert.throws(() => actionArgs('run-job', ['$(id)']), /one cron expression/u);
  assert.throws(() => actionArgs('backup', ['--now']), /Usage/u);
  const stopped = fixture({ inventory: rows().map(row => row.Service === 'noticeos' ? { ...row, State: 'exited', Health: '' } : row) });
  await assert.rejects(stackControl('backup', selector, stopped), /pnpm os:start/u);
  assert.deepEqual(stopped.writes(), []);
});

test('stored anomaly refresh uses the selected app and refuses unbounded input before Docker', async () => {
  const args = ['--asset', 'example.com'];
  const own = fixture();
  await stackControl('refresh-anomalies', selector, { ...own, args });
  assert.deepEqual(own.writes(), [['exec','-T','noticeos','node','deploy/compose/entrypoint.mjs','refresh-anomalies',...args]]);
  const refused = fixture();
  await assert.rejects(stackControl('refresh-anomalies', selector, { ...refused, args: ['--all'] }), /Usage/);
  assert.deepEqual(refused.calls, []);
});
test('one asset\'s collection runs inside the running app with exactly the asset, families and window given, and nothing else', async () => {
  for (const args of [['--asset', 'example.com', '--families', 'posthog-inp-targets'], ['--asset', 'example.com'],
    ['--', '--asset', 'example.com', '--families', 'posthog-*', '--start', '2026-09-08', '--end', '2026-09-22'],
    ['--asset', 'example.com', '--families', 'serp-panel,ranked-keywords']]) {
    const own = fixture(); await stackControl('collect', selector, { ...own, args });
    assert.deepEqual(own.writes(), [['exec','-T','noticeos','node','deploy/compose/entrypoint.mjs','collect',...args.filter(arg => arg !== '--')]], args.join(' '));
  }
  // Refused before Docker is asked anything: no site, a site id a shell would read, another door, an unknown or mixed family.
  for (const [args, refusal] of [[[], /pnpm os:collect -- --asset example\.com/u], [['--asset', '$(id)'], /must be an asset id/u],
    [['--asset', 'example.com', '--door', 'http://example.org'], /pnpm os:collect -- --asset/u], [['--asset', 'example.com', '--help'], /pnpm os:collect/u],
    [['--asset', 'example.com', '--families', 'everything'], /Unknown report family: everything/u],
    [['--asset', 'example.com', '--families', 'posthog-events,serp-panel'], /one provider per run/u], [['--asset', 'example.com', '--json', 'yes'], /Unknown option: --json/u]]) {
    assert.throws(() => actionArgs('collect', args), refusal, args.join(' '));
    const own = fixture();
    await assert.rejects(stackControl('collect', selector, { ...own, args }), refusal);
    assert.deepEqual(own.writes(), [], args.join(' '));
  }
});
test('the MCP server runs inside the running app, over this terminal\'s own input and output', async () => {
  for (const [action, args, job] of [['mcp', [], ['mcp']], ['mcp', ['--actor', 'agent-1'], ['mcp', '--actor', 'agent-1']]]) {
    const own = fixture(); await stackControl(action, selector, { ...own, args });
    assert.deepEqual(own.writes(), [['exec','-T','noticeos','node','deploy/compose/entrypoint.mjs',...job]], action);
  }
  assert.throws(() => actionArgs('mcp', ['--http']), /pnpm os:mcp -- --actor <name>/u);
  await assert.rejects(stackControl('bd', selector, { ...fixture(), args: ['ready'] }), /Usage/u);
});
test('at a terminal the MCP server does not wait for messages: it says how to connect it and starts nothing', async () => {
  let output = ''; const out = { write: value => { output += value; } };
  const io = { lstatSync: () => ({ isFile: () => true, isSymbolicLink: () => false, size: 100 }), readFileSync: () => JSON.stringify(selector) };
  const script = fileURLToPath(new URL('./stack-control.mjs', import.meta.url));
  const own = fixture();
  assert.equal(await main(['mcp', '--config', '/fixture/stack.json'], { out, err: out, io, run: own.run, interactive: true }), 0, output);
  assert.equal(output, 'pnpm os:mcp is the MCP server an agent starts itself, so at a terminal it does not run.\n'
    + 'Where the Tower listens is unknown (the settings are in /fixture/compose.env, not an installation.env; pnpm os:convert-legacy moves them), so connect this command instead:\n'
    + `  claude mcp add --scope user notice -- node ${script} mcp --actor claude --config /fixture/stack.json\n`);
  assert.deepEqual(own.writes(), []);
  assert.match(mcpConnectHelp(['--actor', 'agent 1'], '/my folder/stack.json'), / mcp --actor 'agent 1' --config '\/my folder\/stack\.json'\n$/u);
  const piped = fixture();
  assert.equal(await main(['mcp', '--config', '/fixture/stack.json'], { out, err: out, io, run: piped.run, interactive: false }), 0);
  assert.deepEqual(piped.writes(), [['exec','-T','noticeos','node','deploy/compose/entrypoint.mjs','mcp']]);
});
test('at a terminal, the Tower is named by an MCP address this machine reaches, whatever address it listens on', async () => {
  const envFile = '/srv/noticeos/installation.env';
  const lines = ['COMPOSE_PROJECT_NAME="noticeos"', 'NOTICEOS_INSTALLATION="/srv/noticeos"', `NOTICEOS_APP_IMAGE="sha256:${'a'.repeat(64)}"`,
    'NOTICEOS_APP_UID="1000"', 'NOTICEOS_APP_GID="1000"', 'NOTICEOS_TOWER_PORT="5180"', 'TOWER_ALLOWED_HOSTS=""', 'NOTICEOS_POSTGRES_PORT="5432"',
    'NOTICEOS_DOLT_PORT="3306"', 'NOTICEOS_POSTGRES_VOLUME="pg"', 'NOTICEOS_DOLT_VOLUME="dolt"', 'NOTICEOS_SPOKES_DIR="/srv/spokes"',
    'NOTICEOS_BACKUP_ASSETS_DIR="/srv/assets"', 'NOTICEOS_BACKUP_OFFSITE_PARENT="/srv/offsite"', 'NOTICEOS_STATE_DIR="x"', 'NOTICEOS_POSTGRES_SECRETS="x"',
    'NOTICEOS_DOLT_SECRETS="x"', 'NOTICEOS_BACKUP_PROFILE_DIR="x"', 'NOTICEOS_BACKUP_STAGING_DIR="x"', 'NOTICEOS_BACKUP_TRANSPORT_DIR="x"',
    'NOTICEOS_DOLT_BACKUP_VOLUME="x"', 'NOTICEOS_NETWORK="x"'];
  const help = async (bind, env = [...lines, ...(bind ? [`NOTICEOS_TOWER_BIND="${bind}"`] : [])].join('\n')) => {
    let output = ''; const out = { write: value => { output += value; } };
    const io = { lstatSync: () => ({ isFile: () => true, isSymbolicLink: () => false, size: 100 }),
      readFileSync: file => file === envFile ? env : JSON.stringify({ ...selector, envFile }) };
    assert.equal(await main(['mcp', '--actor', 'dev-1', '--config', '/srv/noticeos/stack.json'], { out, err: out, io, run: fixture().run, interactive: true }), 0, output);
    return output;
  };
  // A Tower on every interface answers on loopback too; one bound to an address answers only there.
  for (const [bind, host] of [[null, '127\\.0\\.0\\.1'], ['127.0.0.1', '127\\.0\\.0\\.1'], ['0.0.0.0', '127\\.0\\.0\\.1'], ['192.168.1.20', '192\\.168\\.1\\.20']]) {
    assert.match(await help(bind), new RegExp(`The Tower serves the same tools; connect it for every repository:\\n  claude mcp add --scope user --transport http notice http://${host}:5180/api/mcp --header 'X-NoticeOS-Actor: dev-1'\\n  codex mcp add notice --url http://${host}:5180/api/mcp\\nTo record Codex's journey edits under its own name, .*/guides/connect-an-agent\\n$`, 'u'), String(bind));
  }
  // An installation.env the reader refuses still answers, and says what the reader said.
  assert.match(await help(null, lines.filter(line => !line.startsWith('NOTICEOS_NETWORK')).join('\n')),
    /Where the Tower listens is unknown \(\/srv\/noticeos\/installation\.env does not set NOTICEOS_NETWORK\), so connect this command instead:\n  claude mcp add --scope user notice -- node /u);
});
test('the command line takes the action\'s arguments and --config in any order', async () => {
  let output = ''; const out = { write: value => { output += value; } };
  const io = { lstatSync: () => ({ isFile: () => true, isSymbolicLink: () => false, size: 100 }), readFileSync: () => JSON.stringify(selector) };
  const own = fixture();
  assert.equal(await main(['logs','--','--follow','--config','/fixture/stack.json'], { out, err: out, io, run: own.run, database: own.database }), 0, output);
  assert.deepEqual(own.writes(), [['logs','--tail','200','--follow']]);
  assert.equal(await main(['run-job','--','not a cron'], { out, err: out, io, run: own.run }), 1);
  assert.match(output, /one cron expression/u);
});
test('an app that does not become healthy is named, with its logs and the database state', async () => {
  const inventory = rows().map(row => row.Service === 'noticeos' ? { ...row, Health: 'unhealthy' } : row);
  let calls = 0;
  const own = fixture({ inventory });
  const run = async (command, args, options) => {
    if (args.slice(9).join(' ') === startStep('noticeos').join(' ')) { calls++; return { code: 1, stdout: '', stderr: 'PRIVATE-SENTINEL' }; }
    return own.run(command, args, options);
  };
  const behind = async () => ({ ok: false, line: 'it is 2 migrations behind this code; pnpm os:migrate -- --apply brings it up to date' });
  await assert.rejects(stackControl('start', selector, { ...own, run, database: behind }), (error) => {
    assert.match(error.message, /^noticeos \(running, unhealthy\) did not become healthy; nothing after it was started\. pnpm os:logs -- noticeos shows why\.\nThe database: it is 2 migrations behind/u);
    assert.doesNotMatch(error.message, /PRIVATE-SENTINEL/u);
    return true;
  });
  assert.equal(calls, 1);
  await assert.rejects(stackControl('start', selector, { ...own, run, database: own.database }), (error) => !/The database/u.test(error.message));
});
