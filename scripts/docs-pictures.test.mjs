import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { testFixtureRoot } from './test-fixture-root.mjs';

// The picture script may set up a database (postgres-migrate.test.mjs names it
// for that), so these hold it to the one it starts. Those that start the demo
// need a built Ntasks in NOTICEOS_NTASKS_ROOT, which the CI demo-ntasks job
// builds; the root suite skips them.

const SCRIPT = path.join(import.meta.dirname, 'docs-pictures.mjs');
const NTASKS = process.env.NOTICEOS_NTASKS_ROOT;
const needsNtasks = !NTASKS && 'needs a built Ntasks in NOTICEOS_NTASKS_ROOT (node scripts/demo-ntasks-build.mjs --out <folder>)';

/** A temporary folder for one run, holding a folder an earlier run could have left. */
function temporaryFolder(t) {
  const folder = testFixtureRoot('np-');
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  fs.mkdirSync(path.join(folder, 'n-pics-other'));
  fs.writeFileSync(path.join(folder, 'n-pics-other/keep'), 'not this run\'s');
  return folder;
}
function assertOnlyOwnFolderRemoved(folder) {
  assert.deepEqual(fs.readdirSync(folder), ['n-pics-other']);
  assert.equal(fs.readFileSync(path.join(folder, 'n-pics-other/keep'), 'utf8'), 'not this run\'s');
}

test('the script takes no address: an unknown argument ends it before it makes anything', (t) => {
  const temp = temporaryFolder(t);
  for (const extra of [['--database-url', 'postgresql://127.0.0.1:5432/noticeos'], ['--address', 'https://tower.example.com'], ['https://tower.example.com']]) {
    const result = spawnSync(process.execPath, [SCRIPT, '--ntasks', temp, ...extra], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: temp }, timeout: 30_000 });
    assert.equal(result.status, 1, result.stdout);
    assert.equal(result.stdout, '');
    assertOnlyOwnFolderRemoved(temp);
  }
});

test('with other databases and state folders named around it, the demo connects only to the Postgres it started', { skip: needsNtasks, timeout: 180_000 }, async (t) => {
  const temp = temporaryFolder(t);
  // Another database and another installation: one counts who connects, the other must keep its one file.
  let connections = 0;
  const other = net.createServer((socket) => { connections++; socket.destroy(); });
  await new Promise((resolve) => { other.listen(0, '127.0.0.1', resolve); });
  t.after(() => other.close());
  const { port } = other.address();
  const url = `postgresql://postgres:other@127.0.0.1:${port}/noticeos?sslmode=disable`;
  const installation = testFixtureRoot('np-other-');
  t.after(() => fs.rmSync(installation, { recursive: true, force: true }));
  const named = {
    DATABASE_URL: url, NOTICEOS_WORKSPACE_DATABASE_URL: url, NOTICEOS_IDENTITY_DATABASE_URL: url,
    PGHOST: '127.0.0.1', PGPORT: String(port), PGUSER: 'postgres', PGPASSWORD: 'other', PGDATABASE: 'noticeos', NOTICEOS_POSTGRES_PORT: String(port),
    NOTICEOS_HOME: installation, NOTICEOS_INSTALLATION_DIR: installation, NOTICEOS_POSTGRES_SECRETS: installation, NOTICEOS_WORKER_CONFIG_ROOT: installation,
  };
  const file = Object.entries(named).map(([name, value]) => `${name}=${value}\n`).join('');
  for (const name of ['.env', '.dev.vars']) fs.writeFileSync(path.join(installation, name), file);

  // Started in that folder, with every name set, as a person's shell could have them.
  const resultFile = path.join(temp, 'n-pics-other/result.json');
  const start = path.join(temp, 'n-pics-other/start.mjs');
  fs.writeFileSync(start, `
    import fs from 'node:fs';
    import http from 'node:http';
    import path from 'node:path';
    import { startPictureDemo } from ${JSON.stringify(pathToFileURL(SCRIPT).href)};
    const demo = await startPictureDemo({ ntasksRoot: ${JSON.stringify(NTASKS)} });
    const runtime = JSON.parse(fs.readFileSync(path.join(demo.folder, 'state/runtime/runtime.json'), 'utf8'));
    const read = (address) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: demo.port, path: address, headers: { host: 'demo.example.com' } }, async (reply) => {
        resolve(JSON.parse(Buffer.concat(await reply.toArray())));
      }).once('error', reject);
    });
    const { generatedAt } = await read('/api/demo/presentation'), { runtimeFresh } = await read('/api/scheduled-jobs');
    const started = fs.readFileSync(path.join(demo.folder, 'pg/data/postmaster.pid'), 'utf8').split('\\n');
    await demo.close();
    fs.writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify({ folder: demo.folder, time: new Date().toISOString(), generatedAt, runtimeFresh, environment: Object.keys(process.env), data: started[1], port: started[3],
      urls: [runtime.workspaceDatabaseUrl, runtime.tasks.identity.connectionString, runtime.activity.connectionString, runtime.activity.grantConnectionString] }));
    process.exit();
  `);
  // Not spawnSync: it would hold this process, and with it the server that counts.
  const child = spawn(process.execPath, [start], { cwd: installation, env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: temp, ...named }, stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  let failed = '';
  child.stderr.on('data', (bytes) => { failed += bytes; });
  const code = await new Promise((resolve) => { child.once('close', resolve); });
  assert.equal(code, 0, failed);
  const result = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  fs.rmSync(resultFile);

  assert.deepEqual(result.environment.filter((name) => Object.hasOwn(named, name)), [], 'the run forgot every one of those names');
  assert.equal(path.dirname(result.folder), temp);
  assert.match(result.time, /T14:3\d:/, 'the demo ran at the pictures\' time of day');
  assert.ok(result.generatedAt && Date.parse(result.time) - Date.parse(result.generatedAt) < 120_000 && result.generatedAt <= result.time, `its newest data is from then: ${result.generatedAt}`);
  assert.equal(result.runtimeFresh, true, 'its scheduler shows a sign of life from then');
  assert.equal(result.data, path.join(result.folder, 'pg/data'), 'the server is the one in this run\'s folder');
  assert.notEqual(result.port, String(port));
  for (const each of result.urls) assert.equal(new URL(each).host, `127.0.0.1:${result.port}`);
  assert.equal(connections, 0, 'nothing connected to the other database');
  await new Promise((resolve, reject) => { net.connect(port, '127.0.0.1').once('error', reject).once('close', resolve).resume(); });
  assert.equal(connections, 1, 'a connection to the other database is counted');
  assert.deepEqual(fs.readdirSync(installation).sort(), ['.dev.vars', '.env'], 'nothing was written in the other folder');
  assertOnlyOwnFolderRemoved(temp);
});

test('stopped halfway, the script stops its server and removes its own folder and nothing else', { skip: needsNtasks, timeout: 240_000 }, async (t) => {
  for (const [stage, signal] of [['Building the demo', 'SIGTERM'], ['Filling the demo', 'SIGINT']]) {
    const temp = temporaryFolder(t);
    const child = spawn(process.execPath, [SCRIPT, '--ntasks', NTASKS, '--out', path.join(temp, 'n-pics-other')], { env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: temp }, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => child.kill('SIGKILL'));
    let printed = '', failed = '', server = null;
    child.stderr.on('data', (bytes) => { failed += bytes; });
    child.stdout.on('data', (bytes) => {
      const before = printed.includes(stage);
      printed += bytes;
      if (before || !printed.includes(stage)) return;
      const own = fs.readdirSync(temp).find((name) => name.startsWith('n-pics-') && name !== 'n-pics-other');
      const pid = path.join(temp, own, 'pg/data/postmaster.pid');
      if (fs.existsSync(pid)) server = Number(fs.readFileSync(pid, 'utf8').split('\n')[0]);
      child.kill(signal);
    });
    const code = await new Promise((resolve) => { child.once('close', resolve); });
    // Miniflare ends the process with the signal's own code once it runs.
    assert.ok(code === 1 || code === 128 + os.constants.signals[signal], `ended with ${code}: ${failed}`);
    assertOnlyOwnFolderRemoved(temp);
    if (stage === 'Filling the demo') {
      assert.ok(server, 'its Postgres was running');
      assert.throws(() => process.kill(server, 0), { code: 'ESRCH' });
    }
  }
});
