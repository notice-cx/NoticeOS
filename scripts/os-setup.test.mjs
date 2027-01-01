import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readInstallationEnv, STACK_SOURCES } from './installation-layout.mjs';
import { folderRefusal, main, parseOptions, setup } from './os-setup.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IMAGE = `sha256:${'b'.repeat(64)}`;

/** A checkout with the frozen migrations and a synthetic backup default, never the real config. */
function sandbox(t) {
  const base = mkdtempSync(path.join(os.tmpdir(), 'nos-setup-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'checkout');
  cpSync(path.join(ROOT, 'db/postgres/migrations'), path.join(root, 'db/postgres/migrations'), { recursive: true });
  cpSync(path.join(ROOT, 'db/postgres/frozen-migrations.sha256'), path.join(root, 'db/postgres/frozen-migrations.sha256'));
  mkdirSync(path.join(root, 'config'));
  writeFileSync(path.join(root, 'config/host-backup.json'), JSON.stringify({ offsiteBackupDir: null, retention: { daily: 2, weekly: 2 }, analyticalHistoryDirectory: null, assetBackups: [] }));
  return { base, root, dir: path.join(base, 'noticeos'), selectorFile: path.join(base, 'local', 'stack.json') };
}

/** A Docker that answers like a new, empty host, recording every call. */
function fakeDocker({ existing = [], seedFailures = 0, restarts = () => 0, printed = '', healthy = async () => 0 } = {}) {
  const calls = [];
  let seeds = 0;
  const run = async (command, args, options = {}) => {
    calls.push({ command, args, stdin: options.stdin ?? null });
    const words = args.join(' ');
    if (words.includes('version --format')) return { code: 0, stdout: 'arm64\n' };
    if (args.includes('ps') && args.includes('--filter')) return { code: 0, stdout: '' };
    if ((args.includes('volume') || args.includes('network')) && args.includes('inspect')) {
      return existing.includes(args.at(-1)) ? { code: 0, stdout: '[]' } : { code: 1, stdout: '', stderr: 'no such' };
    }
    if (words.includes('seed-settings')) return { code: ++seeds > seedFailures ? 0 : 1, stdout: '' };
    if (words.endsWith('ps --all --quiet')) return { code: 0, stdout: 'aaa\nbbb\n' };
    if (words.includes('.RestartCount')) return { code: 0, stdout: `0 postgres\n${restarts()} noticeos\n` };
    if (args.includes('logs')) return { code: 0, stdout: printed };
    if (words.endsWith('--wait --wait-timeout 300')) return { code: await healthy(options.signal), stdout: '' };
    return { code: 0, stdout: '' };
  };
  return { calls, run };
}

const options = (box, extra = {}) => ({ ...parseOptions(['--dir', box.dir, '--image', IMAGE, '--config', box.selectorFile]), ...extra });
const deps = (docker, root, out = { write() {} }) => ({ run: docker.run, out, root, free: async () => true, endpoint: async () => 'unix:///var/run/docker.sock', pause: async () => {}, uid: 501, gid: 20 });

test('a new installation is written in the layout, private, with the app reaching its databases inside the stack', async (t) => {
  const box = sandbox(t);
  const docker = fakeDocker({ seedFailures: 2 });
  let shown = '';
  assert.equal(await setup(options(box, { offsite: box.base }), deps(docker, box.root, { write: (text) => { shown += text; } })), 0);

  for (const folder of ['', 'state', 'state/home', 'state/installation', 'spokes', 'postgres-secrets', 'backup/profile', 'backup/transport']) {
    assert.equal(statSync(path.join(box.dir, folder)).mode & 0o777, 0o700, folder);
  }
  for (const file of ['state/workers/ingest/.dev.secrets.json', 'postgres-secrets/owner.url', 'installation.env']) {
    assert.equal(statSync(path.join(box.dir, file)).mode & 0o777, 0o600, file);
  }
  // No task database: its tasks live in Ntasks, connected later in the Tower.
  for (const made of ['dolt-secrets', 'state/dolt', 'state/task-client.json']) assert.equal(existsSync(path.join(box.dir, made)), false, made);
  const bindings = JSON.parse(readFileSync(path.join(box.dir, 'state/workers/ingest/.dev.secrets.json'), 'utf8'));
  const address = new URL(bindings.DATABASE_URL);
  assert.deepEqual([address.username, address.hostname, address.port], ['noticeos_app', 'postgres', '5432']);
  assert.ok(bindings.CREDENTIALS_KEY && bindings.OPERATOR_TOKEN);
  assert.deepEqual(JSON.parse(readFileSync(path.join(box.dir, 'backup/profile/host-backup.json'), 'utf8')).offsiteBackupDir, '/backup-offsite/backups');
  const values = readInstallationEnv(path.join(box.dir, 'installation.env'));
  assert.equal(values.NOTICEOS_APP_IMAGE, IMAGE);
  assert.equal(values.NOTICEOS_BACKUP_OFFSITE_PARENT, box.base);
  assert.equal(values.NOTICEOS_APP_UID, '501');

  // The volume first, Postgres, the one-off setup, the app, its settings, then health.
  const steps = docker.calls.map(({ args }) => args.join(' '));
  assert.ok(steps.every((line) => !/dolt/u.test(line)), steps.join('\n'));
  const at = (pattern) => steps.findIndex((line) => pattern.test(line));
  const order = [/volume create .*postgres-data/u, /up --detach --wait .* postgres$/u, /run --rm --no-deps -T noticeos setup$/u, /up --detach$/u, /seed-settings$/u, /up --detach --wait --wait-timeout 300$/u];
  const positions = order.map(at);
  assert.ok(positions.every((position, index) => position >= 0 && (index === 0 || position > positions[index - 1])), steps.join('\n'));
  assert.equal(steps.filter((line) => /seed-settings$/u.test(line)).length, 3, 'loading the settings waits for the app');
  // The owner's address goes to the container on stdin only, and names the stack's own host.
  const handed = docker.calls.find(({ args }) => args.at(-1) === 'setup');
  const owner = new URL(handed.stdin.trim());
  assert.deepEqual([owner.username, owner.hostname, owner.port], ['noticeos_owner', 'postgres', '5432']);
  assert.ok(docker.calls.every(({ args }) => !args.join(' ').includes(owner.password)));
  assert.ok(!shown.includes(owner.password));

  const selector = JSON.parse(readFileSync(box.selectorFile, 'utf8'));
  assert.deepEqual(selector, { project: 'noticeos', files: [path.join(box.root, 'deploy/compose/stack.yaml'), path.join(box.root, 'deploy/compose/backup.compose.yaml')],
    envFile: path.join(box.dir, 'installation.env'), dockerHost: 'unix:///var/run/docker.sock' });
  assert.match(shown, /Notice is running: http:\/\/127\.0\.0\.1:5173\//u);
});

test('an app that exits on every start ends setup after a few restarts, with its last error', async (t) => {
  const start = 'Notice starting\nNotice container refused: Bootstrap secrets must be a private regular file.\n';
  const failed = async (docker) => {
    const box = sandbox(t);
    let error = '';
    let pauses = 0;
    const code = await main(['--dir', box.dir, '--image', IMAGE, '--config', box.selectorFile, '--project', 'example'],
      { ...deps(docker, box.root), pause: async () => { pauses += 1; }, err: { write: (text) => { error += text; } } });
    assert.equal(code, 1);
    assert.equal(existsSync(box.selectorFile), false);
    return { error, pauses };
  };
  const refusal = /the app stops while it starts; Docker has restarted it 3 times\.\nIts last output:\n  Notice starting\n  Notice container refused: Bootstrap secrets must be a private regular file\.\nAll of it: docker compose -p example logs noticeos\nMade so far/u;

  // It never answers the settings call: a restart on each check, so the third ends the wait.
  let count = 0;
  const never = await failed(fakeDocker({ seedFailures: Infinity, restarts: () => ++count, printed: start.repeat(3) }));
  assert.match(never.error, refusal);
  assert.equal(never.pauses, 2);

  // It answers once and then crashes: Docker's own wait of up to five minutes ends too.
  let ended = false;
  const later = await failed(fakeDocker({ restarts: () => 3, printed: start.repeat(3),
    healthy: (signal) => new Promise((resolve) => signal.addEventListener('abort', () => { ended = true; resolve(1); })) }));
  assert.match(later.error, refusal);
  assert.equal(ended, true);

  // Docker can end its wait first, on the first exit it sees.
  assert.match((await failed(fakeDocker({ restarts: () => 1, printed: start, healthy: async () => 1 }))).error, /Docker has restarted it 1 time\.\nIts last output:/u);
});

test('a healthy app that is slow to start still sets up', async (t) => {
  const box = sandbox(t);
  let checks = 0;
  let ready;
  const docker = fakeDocker({ seedFailures: 40, healthy: () => new Promise((resolve) => { ready = resolve; }) });
  const pause = async () => { if (ready && ++checks === 40) ready(0); await null; };
  assert.equal(await setup(options(box), { ...deps(docker, box.root), pause }), 0);
  assert.equal(checks, 40);
});

test('on a checkout, a port another container publishes is passed over though nothing here listens on it', async (t) => {
  const box = sandbox(t);
  const docker = fakeDocker();
  const probes = [];
  // As Docker Desktop on macOS answers while another container publishes 0.0.0.0:5432 and 0.0.0.0:5433.
  const run = async (command, args, options) => {
    if (!args.includes('--publish')) return docker.run(command, args, options);
    const published = args[args.indexOf('--publish') + 1];
    probes.push({ published, image: args.at(-1) });
    return ['127.0.0.1:5432:9', '127.0.0.1:5433:9'].includes(published)
      ? { code: 125, stderr: `ports are not available: exposing port TCP ${published.slice(0, -2)} -> 127.0.0.1:0: listen tcp ${published.slice(0, -2)}: bind: address already in use` }
      : { code: 0, stdout: '' };
  };
  assert.equal(await setup(options(box), { ...deps(docker, box.root), run }), 0);

  const values = readInstallationEnv(path.join(box.dir, 'installation.env'));
  assert.equal(values.NOTICEOS_POSTGRES_PORT, '5434');
  assert.equal(values.NOTICEOS_TOWER_PORT, '5173');
  assert.ok(probes.every(({ image }) => image === IMAGE), 'the probe runs the image setup chose, which is already here');
});

test('from its image, with no checkout, setup runs that image and leaves the folder its stack, selector and launcher', async (t) => {
  const box = sandbox(t);
  // The image carries the stack definition and the launcher where a checkout has them.
  for (const file of [...STACK_SOURCES, 'deploy/compose/noticeos']) cpSync(path.join(ROOT, file), path.join(box.root, file));
  const docker = fakeDocker();
  const probes = [];
  const run = async (command, args, options) => {
    if (args.includes('image') && args.includes('inspect')) return { code: args.at(-1) === 'ghcr.io/example/noticeos:main' ? 0 : 1, stdout: `${IMAGE}\n` };
    const published = args[args.indexOf('--publish') + 1];
    if (args.includes('--publish')) {
      probes.push(published);
      return published === '127.0.0.1:5173:9' ? { code: 125, stderr: 'Bind for 127.0.0.1:5173 failed: port is already allocated' } : { code: 0, stdout: '' };
    }
    return docker.run(command, args, options);
  };
  const selectorFile = path.join(box.dir, 'stack.json');
  const env = { PATH: process.env.PATH, NOTICEOS_CLI_IMAGE: 'ghcr.io/example/noticeos:main', NOTICEOS_DIR: box.dir };
  let shown = '';
  const own = { ...deps(docker, box.root, { write: (text) => { shown += text; } }), run, env, free: async () => assert.fail('the container tested its own ports') };
  assert.equal(await setup(parseOptions(['--dir', box.dir, '--config', selectorFile]), own), 0);

  assert.deepEqual(probes.slice(0, 3), ['127.0.0.1:5173:9', '127.0.0.1:5174:9', '127.0.0.1:5432:9'], 'Docker tests the host\'s ports');
  const values = readInstallationEnv(path.join(box.dir, 'installation.env'));
  assert.equal(values.NOTICEOS_APP_IMAGE, IMAGE, 'the app runs the image setup ran from, by ID');
  assert.equal(values.NOTICEOS_TOWER_PORT, '5174');
  assert.equal(values.NOTICEOS_COMMANDS, path.join(box.dir, 'notice'));
  for (const file of STACK_SOURCES) assert.ok(existsSync(path.join(box.dir, 'stack', file)), file);
  assert.equal(statSync(path.join(box.dir, 'notice')).mode & 0o777, 0o755);
  const selector = JSON.parse(readFileSync(selectorFile, 'utf8'));
  assert.deepEqual(selector.files, [path.join(box.dir, 'stack/deploy/compose/stack.yaml'), path.join(box.dir, 'stack/deploy/compose/backup.compose.yaml')]);
  assert.ok(docker.calls.filter(({ args }) => args.includes('compose')).every(({ args }) => args.includes(path.join(box.dir, 'stack/deploy/compose/stack.yaml'))));
  assert.ok(existsSync(path.join(box.dir, 'stack-apply', 'applied.env')), 'the first settings are recorded for apply and update');
  assert.match(shown, /Notice is running: http:\/\/127\.0\.0\.1:5174\//u);

  // From the image there is no checkout to move a legacy stack in with, so no refusal offers it.
  const taken = sandbox(t);
  for (const file of [...STACK_SOURCES, 'deploy/compose/noticeos']) cpSync(path.join(ROOT, file), path.join(taken.root, file));
  const occupied = async (command, args, options) => args.includes('ps') && args.includes('--filter') ? { code: 0, stdout: 'abc123\n' } : run(command, args, options);
  await assert.rejects(setup(parseOptions(['--dir', taken.dir, '--config', path.join(taken.dir, 'stack.json')]), { ...own, root: taken.root, run: occupied }),
    (error) => /already has containers for the project noticeos; choose another with --project\.$/u.test(error.message));

  const again = sandbox(t);
  for (const file of [...STACK_SOURCES, 'deploy/compose/noticeos']) cpSync(path.join(ROOT, file), path.join(again.root, file));
  await assert.rejects(setup(parseOptions(['--dir', again.dir, '--image', IMAGE, '--config', path.join(again.dir, 'stack.json')]), { ...own, root: again.root }),
    /--image and --build need a checkout/u);
});

test('a launcher from before the name notice gets the command it already named, and setup makes no other', async (t) => {
  // It passes <folder>/noticeos: for ~/noticeos, its own default, and for a second installation somewhere else.
  for (const folder of ['noticeos', 'second']) {
    const box = sandbox(t);
    for (const file of [...STACK_SOURCES, 'deploy/compose/noticeos']) cpSync(path.join(ROOT, file), path.join(box.root, file));
    const dir = path.join(box.base, folder);
    const docker = fakeDocker();
    const run = async (command, args, options) => args.includes('image') && args.includes('inspect') ? { code: 0, stdout: `${IMAGE}\n` }
      : args.includes('--publish') ? { code: 0, stdout: '' } : docker.run(command, args, options);
    const env = { PATH: process.env.PATH, NOTICEOS_CLI_IMAGE: 'ghcr.io/example/noticeos:main', NOTICEOS_DIR: dir, NOTICEOS_LAUNCHER: path.join(dir, 'noticeos') };
    assert.equal(await setup(parseOptions(['--dir', dir, '--config', path.join(dir, 'stack.json')]), { ...deps(docker, box.root), run, env }), 0);
    assert.deepEqual(readdirSync(dir).filter((name) => /^notice(?:os)?$/u.test(name)), ['noticeos'], folder);
    assert.equal(readInstallationEnv(path.join(dir, 'installation.env')).NOTICEOS_COMMANDS, path.join(dir, 'noticeos'), 'the Tower shows the same command');
  }
});

test('anything that is not new refuses before a file, volume or container is made', async (t) => {
  const refused = async (box, opts, docker, pattern) => {
    let error = '';
    const code = await main(['--dir', opts.dir ?? box.dir, '--image', IMAGE, '--config', box.selectorFile, ...(opts.args ?? [])],
      { ...deps(docker, box.root), err: { write: (text) => { error += text; } }, endpoint: opts.endpoint ?? (async () => 'unix:///var/run/docker.sock') });
    assert.equal(code, 1);
    assert.match(error, pattern);
    assert.ok(!docker.calls.some(({ args }) => args.includes('create') || args.includes('up') || args.includes('run')), 'nothing was made');
  };
  const selected = sandbox(t);
  mkdirSync(path.dirname(selected.selectorFile));
  writeFileSync(selected.selectorFile, '{}');
  await refused(selected, {}, fakeDocker(), /already selects an installation/u);
  const used = sandbox(t);
  mkdirSync(used.dir);
  writeFileSync(path.join(used.dir, 'notes.txt'), 'x');
  await refused(used, {}, fakeDocker(), /not empty/u);
  // On a Mac, a clone in ~/Notice is also ~/notice, where setup looks.
  const clone = sandbox(t);
  mkdirSync(path.join(clone.dir, 'deploy/compose'), { recursive: true });
  writeFileSync(path.join(clone.dir, 'deploy/compose/noticeos'), '');
  await refused(clone, {}, fakeDocker(), /holds a clone of Notice's source; name another folder for the installation with --dir, such as --dir .*noticeos-data\./u);
  const volume = sandbox(t);
  await refused(volume, {}, fakeDocker({ existing: ['noticeos_postgres-data'] }), /noticeos_postgres-data already exists/u);
  assert.equal(existsSync(volume.dir), false);
  await refused(sandbox(t), { endpoint: async () => 'tcp://203.0.113.9:2376' }, fakeDocker(), /local Docker engine/u);
  await refused(sandbox(t), { args: ['--offsite', '/no/such/sync/folder'] }, fakeDocker(), /does not exist/u);
});

test('with no folder named, setup makes ~/notice, and stops where ~/noticeos already holds an installation', async (t) => {
  const box = sandbox(t);
  const home = process.env.HOME;
  t.after(() => { process.env.HOME = home; });
  process.env.HOME = box.base;
  assert.equal(parseOptions([]).dir, path.join(box.base, 'notice'));
  mkdirSync(box.dir);
  writeFileSync(path.join(box.dir, 'installation.env'), '');
  const docker = fakeDocker();
  const stops = async (shows) => {
    let error = '';
    assert.equal(await main(['--image', IMAGE, '--config', box.selectorFile], { ...deps(docker, box.root), err: { write: (text) => { error += text; } } }), 1);
    assert.ok(error.includes(`${box.dir} already holds an installation; ${shows} shows it. For another one, name its own folder and project with --dir and --project.`), error);
  };
  await stops('pnpm os:status in its checkout');
  writeFileSync(path.join(box.dir, 'noticeos'), '');
  await stops(`${box.dir}/noticeos status`);
  assert.equal(existsSync(path.join(box.base, 'notice')), false);
  assert.equal(docker.calls.some(({ args }) => args.includes('create') || args.includes('up') || args.includes('run')), false, 'nothing was made');
});

test('a Tower port that browsers refuse to open is refused, and the message says so', () => {
  assert.throws(() => parseOptions(['--tower-port', '6000']), /browsers refuse to open port 6000; choose another/u);
  assert.equal(parseOptions(['--tower-port', '6100']).towerPort, 6100);
  assert.equal(parseOptions([]).towerPort, null);
});

test('the folder is its own: never inside the checkout', () => {
  assert.match(folderRefusal(path.join(ROOT, '.local', 'noticeos'), ROOT), /inside this checkout/u);
  assert.equal(folderRefusal(path.join(os.tmpdir(), 'nos-setup-absent-folder'), ROOT), null);
});
