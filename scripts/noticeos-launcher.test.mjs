// deploy/compose/noticeos, run by a real POSIX shell against a stand-in
// `docker` that records each call and answers the few questions the
// launcher asks.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { moveVersion } from './image-update.mjs';
import { NOTICE_REPOSITORY, RELEASE_REPOSITORY } from './published-image.mts';
import { makeInstallation, NEW, OLD, openInstallation, PUBLISHED, roomy } from './test-fixtures/image-installation.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LAUNCHER = path.join(ROOT, 'deploy/compose/noticeos');
const APP_IMAGE = `sha256:${'a'.repeat(64)}`;

function box(t) {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'nos-launcher-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const bin = path.join(base, 'bin');
  mkdirSync(bin);
  const log = path.join(base, 'docker.log');
  // Each call is one JSON line; FAKE_* say what this Docker has.
  writeFileSync(path.join(bin, 'docker'), `#!${process.execPath}
const fs = require('node:fs'); const args = process.argv.slice(2); const env = process.env;
fs.appendFileSync(env.FAKE_LOG, JSON.stringify(args) + '\\n');
const say = (text) => process.stdout.write(text + '\\n');
if (args[0] === 'image' && args[1] === 'inspect') {
  if (args[2] !== '--format') process.exit(env.FAKE_LOCAL === args[2] ? 0 : 1);
  for (const digest of (env.FAKE_HERE ?? '').split(' ').filter(Boolean)) say('ghcr.io/notice-cx/noticeos@' + digest);
  process.exit(env.FAKE_HERE ? 0 : 1);
}
if (args[0] === 'buildx') {
  if (env.FAKE_PUBLISHED) say(env.FAKE_PUBLISHED);
  process.exit(env.FAKE_PUBLISHED ? 0 : 1);
}
if (args[0] === 'run' && args.includes('none')) {
  // What df -Pk, df -Pi, du -skx and du -sx --inodes print, for a 2 GB image of 60,000 files.
  if (env.FAKE_FREE_KB === 'unreadable') process.exit(125);
  say('Filesystem 1024-blocks Used Available Capacity Mounted on'); say('overlay 41943040 1 ' + (env.FAKE_FREE_KB ?? '20971520') + ' 1% /');
  say('Filesystem Inodes IUsed IFree IUse% Mounted on'); say('overlay ' + (env.FAKE_FREE_FILES ?? '2621440 1 2000000') + ' 1% /');
  say('2000000\\t/'); say('60000\\t/');
  process.exit(0);
}
if (args[0] === 'run' && args.includes('setup') && !args.includes('--help')) {
  if (env.FAKE_SETUP_CODE) process.exit(Number(env.FAKE_SETUP_CODE));
  // A setup that works leaves the installation in the folder it was given.
  fs.writeFileSync(args[args.indexOf('--dir') + 1] + '/installation.env', '');
}
if (args[0] === 'pull' && env.FAKE_PULL_SAYS) process.stderr.write(env.FAKE_PULL_SAYS + '\\n');
if (args[0] === 'ps') { if (env.FAKE_APP) say(env.FAKE_APP); process.exit(0); }
if (args[0] === 'inspect') {
  if (args.at(-1).includes('\\n')) { process.stderr.write('error: no such object\\n'); process.exit(1); }
  say(env.FAKE_APP_IMAGE); process.exit(0);
}
if (args[0] === 'network') { if (env.FAKE_NETWORK) say(env.FAKE_NETWORK); process.exit(0); }
process.exit(Number(env.FAKE_PULL_CODE ?? 0) && args[0] === 'pull' ? Number(env.FAKE_PULL_CODE) : 0);
`, { mode: 0o755 });
  const home = path.join(base, 'home');
  mkdirSync(home);
  const launch = (script, args, { env = {}, cwd = base } = {}) => {
    writeFileSync(log, '');
    const result = spawnSync('sh', [script, ...args], { cwd, encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, FAKE_LOG: log, FAKE_APP_IMAGE: APP_IMAGE, ...env } });
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    // The disk measurement also runs in a container; the command itself is the other one.
    return { ...result, calls, run: calls.find((call) => call[0] === 'run' && !call.includes('none')) ?? null };
  };
  /** An installation folder with its own launcher, as setup leaves it, or as it did when the command was noticeos. */
  const installation = (name = 'inst', command = 'notice') => {
    const dir = path.join(base, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'installation.env'), `COMPOSE_PROJECT_NAME="nos-test"\nNOTICEOS_APP_IMAGE="${APP_IMAGE}"\n`);
    copyFileSync(LAUNCHER, path.join(dir, command));
    chmodSync(path.join(dir, command), 0o755);
    return dir;
  };
  return { base, home, launch, installation };
}

/** The value after `flag` in a docker run's arguments, for each time it appears. */
const after = (args, flag) => args.flatMap((arg, index) => arg === flag ? [args[index + 1]] : []);

test('an installation made as noticeos keeps that command and its image address; one made as notice has the new ones', (t) => {
  const own = box(t);
  assert.ok(statSync(LAUNCHER).mode & 0o100, 'the launcher is executable');
  for (const [folder, command, repository] of [['noticeos', 'noticeos', RELEASE_REPOSITORY], ['notice', 'notice', NOTICE_REPOSITORY]]) {
    const dir = own.installation(folder, command);
    const update = own.launch(`./${command}`, ['update'], { cwd: dir });
    assert.equal(update.status, 0, update.stderr);
    assert.deepEqual(update.calls.filter((call) => call[0] === 'pull'), [['pull', '--quiet', `${repository}:main`]]);
    assert.ok(after(update.run, '--env').includes(`NOTICEOS_LAUNCHER=./${command}`));
    assert.match(own.launch(`./${command}`, ['nothing'], { cwd: dir }).stderr, new RegExp(`^${command}: nothing is not a command`, 'u'));
  }
  // What decides is the folder, not the name a link gives the command.
  symlinkSync(path.join(own.base, 'noticeos', 'noticeos'), path.join(own.base, 'bin', 'notice'));
  assert.ok(own.launch(path.join(own.base, 'bin', 'notice'), ['update']).run.includes(`${RELEASE_REPOSITORY}:main`));
});

test('an update to this version and a rollback leave an installation its folder, its command and its image address', async (t) => {
  const own = box(t);
  for (const [command, repository] of [['noticeos', RELEASE_REPOSITORY], ['notice', NOTICE_REPOSITORY]]) {
    const dir = path.join(own.base, command);
    const options = { taskServerLeaves: true, images: PUBLISHED };
    makeInstallation(dir, options);
    copyFileSync(LAUNCHER, path.join(dir, 'image/deploy/compose/noticeos'));
    writeFileSync(path.join(dir, command), 'the launcher of the version before\n', { mode: 0o755 });
    const settings = path.join(dir, 'installation.env');
    const commands = `NOTICEOS_COMMANDS="${dir}/${command}"\n`;
    writeFileSync(settings, readFileSync(settings, 'utf8') + commands);
    const { run, env, selectorFile, root, ...installation } = openInstallation(dir, options);
    for (const [verb, runs] of [['update', NEW], ['rollback', OLD]]) {
      assert.equal(await moveVersion({ rollback: verb === 'rollback', confirm: verb, selectorFile }, { run, root, interactive: false, disk: roomy, out: { write() {} },
        env: { ...env, NOTICEOS_LAUNCHER: `./${command}` } }), 0);
      assert.equal(JSON.parse(readFileSync(path.join(installation.dir, 'containers.json'), 'utf8')).image, runs);
      assert.deepEqual(readdirSync(dir).filter((name) => /^notice(?:os)?$/u.test(name)), [command], `${verb} adds no second command`);
      assert.equal(readFileSync(path.join(dir, command), 'utf8'), readFileSync(LAUNCHER, 'utf8'), 'the launcher is this version\'s');
      assert.ok(readFileSync(settings, 'utf8').endsWith(commands), 'the Tower shows the same command');
      const next = own.launch(`./${command}`, ['update'], { cwd: dir });
      assert.deepEqual(next.calls.filter((call) => call[0] === 'pull'), [['pull', '--quiet', `${repository}:main`]], `after ${verb}`);
    }
  }
});

test('with no folder named, setup stops where ~/noticeos already holds an installation, and a named folder still gets one', (t) => {
  const own = box(t);
  const existing = own.installation('home/noticeos', 'noticeos');
  const before = readdirSync(existing);
  const stopped = own.launch(LAUNCHER, ['setup', '--tower-port', '6000']);
  assert.equal(stopped.status, 1);
  assert.equal(stopped.stderr, `noticeos: ${existing} already holds an installation; ${existing}/noticeos status shows it. For another one, name its own folder and project with --dir and --project.\n`);
  assert.deepEqual(stopped.calls, [], 'Docker is not asked for anything');
  assert.deepEqual([readdirSync(own.home), readdirSync(existing)], [['noticeos'], before]);
  assert.equal(own.launch(LAUNCHER, ['setup', '--dir', 'second', '--project', 'second']).status, 0);
  // One that was set up from a checkout has no command of its own.
  rmSync(path.join(existing, 'noticeos'));
  assert.match(own.launch(LAUNCHER, ['setup']).stderr, /; pnpm os:status in its checkout shows it\./u);
  const help = own.launch(LAUNCHER, ['setup', '--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.ok(help.run.includes('--help'), 'help is shown there too');
  assert.deepEqual(readdirSync(own.home), ['noticeos'], 'and leaves no folder');
});

test('setup names the command its folder has or gets, and leaves no empty folder when it stops', (t) => {
  const own = box(t);
  const named = (args, options) => after(own.launch(LAUNCHER, args, options).run, '--env').find((value) => value.startsWith('NOTICEOS_LAUNCHER='));
  const existing = own.installation('existing', 'noticeos');
  assert.equal(named(['setup', '--dir', existing], { env: { FAKE_SETUP_CODE: '1' } }), `NOTICEOS_LAUNCHER=${existing}/noticeos`);
  assert.ok(existsSync(path.join(existing, 'installation.env')), 'a folder that was there stays');
  assert.equal(named(['setup', '--dir', 'new'], { env: { FAKE_SETUP_CODE: '1' } }), `NOTICEOS_LAUNCHER=${own.base}/new/notice`);
  assert.equal(existsSync(path.join(own.base, 'new')), false);
  assert.equal(own.launch(LAUNCHER, ['setup', '--dir', 'new'], { env: { FAKE_SETUP_CODE: '3' } }).status, 3, 'the exit code is setup\'s own');
});

test('setup makes a private ~/notice and runs main\'s newest image there as the host user, with the socket and nothing else', (t) => {
  const own = box(t);
  const result = own.launch(LAUNCHER, ['setup', '--tower-port', '6000']);
  assert.equal(result.status, 0, result.stderr);
  const dir = path.join(own.home, 'notice');
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.deepEqual(result.calls[0], ['pull', '--quiet', `${NOTICE_REPOSITORY}:main`]);
  const run = result.run;
  assert.deepEqual(run.slice(0, 6), ['run', '--rm', '--interactive', '--init', '--user', '0:0']);
  assert.deepEqual(after(run, '--mount'), ['type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock', `type=bind,source=${dir},target=${dir}`]);
  const env = after(run, '--env');
  assert.ok(env.includes(`NOTICEOS_HOST_UID=${process.getuid()}`) && env.includes(`NOTICEOS_HOST_GID=${process.getgid()}`));
  assert.ok(env.includes(`NOTICEOS_CLI_IMAGE=${NOTICE_REPOSITORY}:main`) && env.includes(`NOTICEOS_DIR=${dir}`) && env.includes(`NOTICEOS_LAUNCHER=${dir}/notice`));
  assert.deepEqual(run.slice(run.indexOf('--entrypoint')), ['--entrypoint', 'node', `${NOTICE_REPOSITORY}:main`, 'scripts/noticeos-cli.mjs', 'setup', '--dir', dir, '--tower-port', '6000']);
  assert.equal(run.includes('--network'), false);
});

test('setup\'s folders are made absolute here, the offsite folder is shared too, and a missing one is refused', (t) => {
  const own = box(t);
  mkdirSync(path.join(own.base, 'sync'));
  const result = own.launch(LAUNCHER, ['setup', '--dir', 'nested/inst', '--offsite=sync', '--without-backup']);
  assert.equal(result.status, 0, result.stderr);
  const dir = path.join(own.base, 'nested/inst');
  const offsite = path.join(own.base, 'sync');
  assert.ok(existsSync(dir));
  assert.ok(after(result.run, '--mount').includes(`type=bind,source=${offsite},target=${offsite}`));
  assert.deepEqual(result.run.slice(result.run.indexOf('setup')), ['setup', '--offsite', offsite, '--dir', dir, '--without-backup']);
  const missing = own.launch(LAUNCHER, ['setup', '--dir', 'other', '--offsite', 'absent']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /the offsite folder .*absent does not exist/u);
  assert.equal(missing.run, null);
  const comma = own.launch(LAUNCHER, ['setup', '--dir', 'a,b']);
  assert.equal(comma.status, 1);
  assert.match(comma.stderr, /comma/u);
});

test('NOTICEOS_IMAGE runs a local image without fetching it, and fetches one that is not here', (t) => {
  const own = box(t);
  const local = own.launch(LAUNCHER, ['setup'], { env: { NOTICEOS_IMAGE: 'noticeos-local:abc', FAKE_LOCAL: 'noticeos-local:abc' } });
  assert.equal(local.status, 0, local.stderr);
  assert.equal(local.calls.some((call) => call[0] === 'pull'), false);
  assert.ok(local.run.includes('noticeos-local:abc'));
  const remote = own.launch(LAUNCHER, ['setup', '--dir', 'two'], { env: { NOTICEOS_IMAGE: 'example.com/noticeos:pinned' } });
  assert.deepEqual(remote.calls.find((call) => call[0] === 'pull'), ['pull', '--quiet', 'example.com/noticeos:pinned']);
  const offline = own.launch(LAUNCHER, ['setup', '--dir', 'three'], { env: { FAKE_PULL_CODE: '1' } });
  assert.equal(offline.status, 1);
  assert.match(offline.stderr, /could not fetch/u);
});

test('the installation\'s own launcher runs a command from the image its app runs, named as it was called', (t) => {
  const own = box(t);
  const dir = own.installation();
  const running = own.launch('./notice', ['logs', '--lines', '5'], { cwd: dir, env: { FAKE_APP: 'c0ffee' } });
  assert.equal(running.status, 0, running.stderr);
  assert.equal(running.calls.some((call) => call[0] === 'pull'), false);
  assert.ok(running.calls.some((call) => call.includes('label=com.docker.compose.project=nos-test')));
  assert.deepEqual(running.run.slice(running.run.indexOf('--entrypoint')), ['--entrypoint', 'node', APP_IMAGE, 'scripts/noticeos-cli.mjs', 'logs', '--lines', '5']);
  assert.ok(after(running.run, '--env').includes('NOTICEOS_LAUNCHER=./notice'));
  assert.ok(after(running.run, '--env').includes(`NOTICEOS_DIR=${dir}`));
  const stopped = own.launch(path.join(dir, 'notice'), ['status'], { env: { FAKE_APP_IMAGE: 'unused' } });
  assert.ok(stopped.run.includes(APP_IMAGE), 'with no app container, the image installation.env names');
});

test('with the two app containers a cut-off update leaves, every command starts, from the newest one', (t) => {
  const own = box(t);
  const dir = own.installation();
  const env = { FAKE_APP: 'bbbb\naaaa', FAKE_NETWORK: 'net123' };
  for (const verb of ['update', 'rollback', 'status', 'apply', 'migrate']) {
    const result = own.launch(path.join(dir, 'notice'), [verb], { env });
    assert.equal(result.status, 0, `${verb}: ${result.stderr}`);
    assert.equal(result.calls.find((call) => call[0] === 'inspect').at(-1), 'bbbb', verb);
    assert.ok(result.run.includes(verb));
  }
  assert.ok(own.launch(path.join(dir, 'notice'), ['mcp'], { env }).calls.at(-1).includes('bbbb'));
});

test('update and migrate run main\'s newest image; migrate joins the installation\'s network', (t) => {
  const own = box(t);
  const dir = own.installation();
  const update = own.launch(path.join(dir, 'notice'), ['update']);
  assert.deepEqual(update.calls.at(-2), ['pull', '--quiet', `${NOTICE_REPOSITORY}:main`]);
  assert.deepEqual(update.calls.at(-1), update.run);
  assert.ok(update.run.includes(`${NOTICE_REPOSITORY}:main`));
  const migrate = own.launch(path.join(dir, 'notice'), ['migrate', '--apply'], { env: { FAKE_NETWORK: 'net123' } });
  assert.deepEqual(after(migrate.run, '--network'), ['net123']);
  const lost = own.launch(path.join(dir, 'notice'), ['migrate'], {});
  assert.equal(lost.status, 1);
  assert.match(lost.stderr, /network is missing/u);
});

test('update and migrate stop before the download when Docker\'s disk could not hold it', (t) => {
  const own = box(t);
  const dir = own.installation();
  const launch = (verb, env) => own.launch(path.join(dir, 'notice'), [verb], { env: { FAKE_APP: 'c0ffee', FAKE_NETWORK: 'net123', ...env } });
  const stopped = (result, pattern) => {
    assert.equal(result.status, 1);
    assert.match(result.stderr, pattern);
    assert.match(result.stderr, /Nothing was fetched or changed\./u);
    assert.equal(result.run, null);
    assert.ok(result.calls.every((call) => ['ps', 'inspect', 'image', 'buildx', 'run'].includes(call[0])), 'nothing is fetched, removed or cleaned up');
  };
  // 2,000,000 KiB for the image, half of it again for the download, and 2 GiB kept free.
  const need = 3_000_000 + 2 * 1024 ** 2;
  for (const verb of ['update', 'migrate']) {
    stopped(launch(verb, { FAKE_FREE_KB: String(need - 1) }), /has 5\.2 GB free, and this needs 5\.2 GB/u);
    assert.equal(launch(verb, { FAKE_FREE_KB: String(need) }).status, 0);
  }
  stopped(launch('update', { FAKE_FREE_FILES: '2621440 2600000 59999' }), /room for 59999 more files, and this needs 60000/u);
  assert.equal(launch('update', { FAKE_FREE_FILES: '0 0 0' }).status, 0, 'a file system that counts no files is not short of them');
  stopped(launch('update', { FAKE_FREE_KB: 'unreadable' }), /could not measure the disk/u);
  stopped(launch('update', { FAKE_FREE_KB: '-' }), /could not read how much/u);

  // The update that stopped for a migration runs again: its version is here
  // already, and the full room counts once a still newer one is published.
  const [older, newest] = ['b', 'c'].map((digit) => `sha256:${digit.repeat(64)}`);
  const kept = { FAKE_FREE_KB: String(2 * 1024 ** 2) };
  for (const verb of ['update', 'migrate']) {
    assert.equal(launch(verb, { ...kept, FAKE_HERE: `${older} ${newest}`, FAKE_PUBLISHED: newest }).status, 0);
    stopped(launch(verb, { ...kept, FAKE_HERE: older, FAKE_PUBLISHED: newest }), /this needs 5\.2 GB/u);
  }
  stopped(launch('update', { FAKE_FREE_KB: String(2 * 1024 ** 2 - 1), FAKE_HERE: newest, FAKE_PUBLISHED: newest }), /this needs 2\.1 GB/u);
  stopped(launch('update', { ...kept, FAKE_HERE: newest }), /this needs 5\.2 GB/u);
  stopped(launch('update', { ...kept, FAKE_PUBLISHED: newest }), /this needs 5\.2 GB/u);
});

test('an image Docker named but could not unpack is never run, even when the fetch exits 0', (t) => {
  const own = box(t);
  const dir = own.installation();
  for (const says of ['failed to register layer: write /app/x: no space left on device', 'failed to extract layer sha256:abc: unexpected EOF',
    'Error processing tar file(exit status 1): write /x: input/output error']) {
    const result = own.launch(path.join(dir, 'notice'), ['update'], { env: { FAKE_PULL_SAYS: says } });
    assert.equal(result.status, 1, says);
    assert.match(result.stderr, /could not unpack it\. Nothing was changed\./u);
    assert.ok(result.stderr.includes(says));
    assert.equal(result.run, null);
  }
});

test('mcp runs inside the running app itself, with this terminal\'s input, and says so when it is stopped', (t) => {
  const own = box(t);
  const dir = own.installation();
  const mcp = own.launch(path.join(dir, 'notice'), ['mcp', '--actor', 'agent-1'], { env: { FAKE_APP: 'c0ffee' } });
  assert.equal(mcp.status, 0, mcp.stderr);
  assert.ok(mcp.calls.some(call => call[0] === 'ps' && call.includes('label=com.docker.compose.project=nos-test') && !call.includes('--all')));
  assert.deepEqual(mcp.calls.at(-1), ['exec', '--interactive', 'c0ffee', 'node', 'deploy/compose/entrypoint.mjs', 'mcp', '--actor', 'agent-1']);
  assert.equal(mcp.run, null, 'no second container');
  const bd = own.launch(path.join(dir, 'notice'), ['bd', 'ready', '--json'], { env: { FAKE_APP: 'c0ffee' } });
  assert.equal(bd.status, 1);
  assert.match(bd.stderr, /bd is not a command/u);
  assert.equal(bd.calls.some(call => call[0] === 'exec'), false);
  const stopped = own.launch(path.join(dir, 'notice'), ['mcp']);
  assert.equal(stopped.status, 1);
  assert.match(stopped.stderr, /the app is not running; .*notice start starts it/u);
  assert.equal(stopped.calls.some(call => call[0] === 'exec'), false);
});

test('mcp at a terminal says how to connect it and runs nothing', (t) => {
  const own = box(t);
  const dir = own.installation();
  // `script` gives the launcher a terminal for its input, as a person's shell would (util-linux and BSD spell it differently).
  const command = ['sh', path.join(dir, 'notice'), 'mcp'];
  const terminal = (...extra) => {
    const args = process.platform === 'linux' ? ['-qec', [...command, ...extra].join(' '), '/dev/null'] : ['-q', '/dev/null', ...command, ...extra];
    const result = spawnSync('script', args, { encoding: 'utf8',
      // BSD script accepts /dev/null, but rejects Node's socket-backed input pipe before allocating the child's terminal.
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: `${path.join(own.base, 'bin')}:${process.env.PATH}`, HOME: own.home, FAKE_LOG: path.join(own.base, 'docker.log') } });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return result;
  };
  const connectionCommands = result => result.stdout.replaceAll('\r', '').split('\n')
    .map(line => line.trim()).filter(line => /^(?:claude|codex) mcp add /u.test(line));
  const result = terminal();
  assert.deepEqual(connectionCommands(result), [`claude mcp add --scope user notice -- ${dir}/notice mcp --actor claude`],
    'an installation.env naming no Tower port has only the command');
  writeFileSync(path.join(dir, 'installation.env'), `COMPOSE_PROJECT_NAME="nos-test"\nNOTICEOS_TOWER_PORT="5180"\n`);
  const loopback = terminal('--actor', 'dev-1');
  assert.deepEqual(connectionCommands(loopback), ["claude mcp add --scope user --transport http notice http://127.0.0.1:5180/api/mcp --header 'X-NoticeOS-Actor: dev-1'",
    'codex mcp add notice --url http://127.0.0.1:5180/api/mcp']);
  assert.match(loopback.stdout, /Codex's journey edits under its own name, .*\/guides\/connect-an-agent\r?\n/u);
  writeFileSync(path.join(dir, 'installation.env'), `COMPOSE_PROJECT_NAME="nos-test"\nNOTICEOS_TOWER_BIND="0.0.0.0"\nNOTICEOS_TOWER_PORT="5180"\n`);
  const network = terminal();
  assert.deepEqual(connectionCommands(network), ["claude mcp add --scope user --transport http notice http://127.0.0.1:5180/api/mcp --header 'X-NoticeOS-Actor: claude'",
    'codex mcp add notice --url http://127.0.0.1:5180/api/mcp'],
    'a Tower on every interface answers on loopback too');
  assert.equal(existsSync(path.join(own.base, 'docker.log')), false, 'no backend command runs at a terminal');
});

test('outside an installation folder, or with no or an unknown command, it says what to do and runs nothing', (t) => {
  const own = box(t);
  // It answers under the name it was typed as.
  for (const command of ['notice', 'noticeos']) {
    const typed = own.launch(`./${command}`, [], { cwd: own.installation(`typed-${command}`, command) });
    assert.match(typed.stderr, new RegExp(`^${command}: name a command`, 'u'));
  }
  const stray = path.join(own.base, 'stray');
  mkdirSync(stray);
  copyFileSync(LAUNCHER, path.join(stray, 'notice'));
  for (const [script, args, pattern] of [[path.join(stray, 'notice'), ['status'], /holds no installation\.env/u],
    [LAUNCHER, [], /name a command/u], [path.join(own.installation(), 'notice'), ['convert-legacy'], /is not a command/u]]) {
    const result = own.launch(script, args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, pattern);
    assert.equal(result.run, null);
  }
});
