// Opt-in proof. Every resource is new, local, and belongs to this test.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startPlan, prepareFolder } from './start.mjs';
import { prepareFreshPostgres, startPostgresPlan, databaseEmpty } from './start-postgres.mjs';
import { createFreshOsAsset, writeInstallationDocuments } from './os-setup-container.mjs';
import { localDockerEndpoint } from './postgres-compose.mjs';
import { runCommand } from './run-command.mjs';
import { openStore } from '../packages/postgres/src/store.mjs';
import { CONFIG_DOCUMENT_FILES, configDocumentKey } from './config-documents.mjs';
import { SCHEDULED_JOBS } from './scheduled-jobs.mjs';
import { createHash, createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { FILES as PG_SECRET_FILES, VERIFIERS } from './postgres-secrets.mjs';
import { INITIAL_DOCUMENTS } from '../apps/tower/e2e/fixtures.ts';
import { heldHistory, heldRows } from './test-fixtures/analytical-history.mjs';
import { verifyAnalyticalHistoryBackup } from './analytical-history-backup.mjs';
import { readCurrentGeneration } from './history-files.mjs';
import { containerProofCleanup } from './container-proof-cleanup.mjs';
import { CONTAINER_BACKUP_NTASKS_ORIGIN, openBackupNtasks, sealedProviderSql } from './test-fixtures/customer-backup.mjs';
import { demoNtasks } from './demo-ntasks.mjs';
import { RESOURCE_NAMES_FILE } from './installation.mjs';
import { readResourceNames } from './resource-names.mjs';
import { customerPostgresRoles } from './customer-postgres-roles.mjs';
import { verifyComposeCustomerWorkspace } from '../deploy/compose/customer-entry.mjs';
import { readLocalIdentityMail } from './local-identity-mail.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const enabled = process.env.NOTICEOS_TEST_CONTAINER_BACKUP === '1';
const customer = process.env.NOTICEOS_TEST_CONTAINER_CUSTOMER_BACKUP === '1';
const customerLan = process.env.NOTICEOS_TEST_CONTAINER_CUSTOMER_LAN === '1';
const lanHost = 'fixture-tower.local';
const archiveBucket = customer ? 'fixture-legacy-raw-signals' : 'raw-signals';
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
function fixtureSource(base, directory = 'source') {
  const root = path.join(base, directory);
  // Reuse the browser harness's synthetic documents, never checkout config.
  for (const file of CONFIG_DOCUMENT_FILES) {
    assert.ok(Object.hasOwn(INITIAL_DOCUMENTS, file), `declare a synthetic document for ${file}`);
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    write(path.join(root, file), structuredClone(INITIAL_DOCUMENTS[file]));
  }
  const files = [
    'apps/tower/wrangler.jsonc', 'workers/ingest/wrangler.jsonc',
    'db/postgres/roles.sql', 'db/postgres/frozen-migrations.sha256',
    ...['compose.yaml', 'pg_hba.conf', 'first-start.sh'].map(name => `db/postgres/host/${name}`),
    ...fs.readdirSync(path.join(ROOT, 'db/postgres/migrations')).filter(name => /^\d{4}_[a-z0-9_]+\.sql$/u.test(name)).map(name => `db/postgres/migrations/${name}`),
  ];
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, file), path.join(root, file));
  }
  return root;
}
async function freePortBlock() {
  for (let port = 5900; port <= 5944; port += 4) {
    const servers = await Promise.all([0, 1, 2, 3].map(offset => new Promise(resolve => {
      const server = net.createServer(); server.once('error', () => resolve(null));
      server.listen(port + offset, '127.0.0.1', () => resolve(server));
    })));
    await Promise.all(servers.filter(Boolean).map(server => new Promise(resolve => server.close(resolve))));
    if (servers.every(Boolean)) return port;
  }
  throw new Error('The disposable backup proof needs a free block in 5900–5949.');
}
async function until(check, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  return await new Promise((resolve, reject) => {
    const attempt = async () => {
      try { const value = await check(); if (value) { resolve(value); return; } }
      catch (error) { if (Date.now() >= deadline) { reject(error); return; } }
      if (Date.now() >= deadline) { reject(new Error('The owned container did not reach the expected state.')); return; }
      setTimeout(attempt, 250);
    };
    void attempt();
  });
}

test('the fixed backup worker publishes private complete sets and restores every store into new own resources', { skip: !enabled, timeout: 900_000 }, async t => {
  const image = process.env.NOTICEOS_TEST_APP_IMAGE;
  assert.match(image ?? '', /^noticeos-local:backup-proof-[a-z0-9]+$/u, 'use the explicitly built local proof image');
  assert.ok(!customerLan || customer, 'Enable the customer backup proof before selecting its private LAN origin');
  assert.ok(typeof process.getuid === 'function' && process.getuid() > 0, 'Use a nonroot operator for the real permission and restore proof');
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'noticeos-container-backup-proof-')));
  // Nothing else exists yet; an early preflight refusal still owns this folder.
  let cleanupServices = null;
  t.after(async () => {
    await cleanupServices?.();
    fs.rmSync(base, { recursive: true, force: true });
  });
  const state = path.join(base, 'state');
  const spokes = path.join(base, 'spokes');
  const plan = startPlan({ root: fixtureSource(base), dir: state, port: await freePortBlock() });
  if (customer) fs.appendFileSync(path.join(plan.root, 'db/postgres/host/pg_hba.conf'),
    'host noticeos noticeos_identity all scram-sha-256\nhost noticeos noticeos_service_grant all scram-sha-256\n');
  const pg = startPostgresPlan(plan);
  const toolEnv = Object.fromEntries(['PATH', 'HOME', 'DOCKER_CONFIG', 'TMPDIR', 'LANG'].filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  const endpoint = await localDockerEndpoint(runCommand, { cwd: ROOT, env: toolEnv });
  assert.ok(endpoint, 'prove a local Docker endpoint before any resource request');
  const env = { ...toolEnv, DOCKER_HOST: endpoint };
  const cleanupBase = path.join(base, 'source-cleanup'); fs.mkdirSync(cleanupBase, { mode: 0o700 });
  const sourceCleanup = containerProofCleanup({ base: cleanupBase, project: pg.project, image, mounts: [],
    runDocker: (args, options) => runCommand('docker', args, { env, ...options }) });
  await sourceCleanup.proveFresh();
  const appFile = path.join(ROOT, 'deploy/compose/compose.yaml');
  const backupFile = path.join(ROOT, 'deploy/compose/backup.compose.yaml');
  const privateDirs = Object.fromEntries(['worker-profile', 'transport', 'staging', 'assets', 'offsite'].map(name => [name, path.join(base, name)]));
  for (const directory of Object.values(privateDirs)) fs.mkdirSync(directory, { mode: 0o700 });
  const isolatedDatabases = path.join(base, 'databases.json');
  const databaseEnv = { ...env, NOTICEOS_POSTGRES_SECRETS: pg.secrets, NOTICEOS_POSTGRES_PORT: String(pg.port) };
  const databases = (args) => runCommand('docker', ['compose', '-p', pg.project,
    ...(fs.existsSync(isolatedDatabases) ? ['-f', isolatedDatabases] : ['-f', pg.compose]),
    '--env-file', os.devNull, ...args], { cwd: ROOT, env: databaseEnv, timeoutMs: 120_000 });
  // The worker names its sets by the host's paths, and an offsite folder must be
  // outside the installation's: this one names the installation, not a mount.
  const appEnv = { ...env, NOTICEOS_APP_IMAGE: image, NOTICEOS_INSTALLATION: path.join(base, 'installation'), NOTICEOS_STATE_DIR: state, NOTICEOS_SPOKES_DIR: spokes,
    ...(customerLan ? { TOWER_ALLOWED_HOSTS: lanHost } : {}),
    NOTICEOS_NETWORK: `${pg.project}_default`, NOTICEOS_TOWER_PORT: String(plan.port),
    NOTICEOS_APP_UID: String(process.getuid()), NOTICEOS_APP_GID: String(process.getgid()),
    NOTICEOS_POSTGRES_SECRETS: pg.secrets,
    NOTICEOS_BACKUP_PROFILE_DIR: privateDirs['worker-profile'], NOTICEOS_BACKUP_TRANSPORT_DIR: privateDirs.transport,
    NOTICEOS_BACKUP_STAGING_DIR: privateDirs.staging, NOTICEOS_BACKUP_ASSETS_DIR: privateDirs.assets,
    NOTICEOS_BACKUP_OFFSITE_PARENT: privateDirs.offsite };
  const fixtureApp = path.join(base, 'fixture-app.json');
  const compose = args => runCommand('docker', ['compose', '-p', pg.project, '-f', isolatedDatabases, '-f', appFile, '-f', backupFile,
    ...(fs.existsSync(fixtureApp) ? ['-f', fixtureApp] : []), '--env-file', os.devNull, ...args], { cwd: ROOT, env: appEnv, timeoutMs: 240_000 });
  let ownsDatabaseResources = false;
  const run = (command, args, options) => {
    // Fresh preparation requests its first up only after checking the exact
    // project and volume absent. A refusal before that cannot authorize down.
    if (command === 'docker' && args[0] === 'compose' && args[1] === '-p' && args[2] === pg.project
      && args.includes('up') && args.at(-1) === 'postgres') ownsDatabaseResources = true;
    return runCommand(command, args, options).then(result => {
      if (result.code !== 0 && command === 'docker' && !args.includes('inspect')) t.diagnostic(`owned Compose command failed: ${result.stderr.slice(-1500)}`);
      return result;
    });
  };
  // PG preparation proves its own absence before creating it; cleanup is
  // confined to these exact names.
  cleanupServices = async () => {
    if (!ownsDatabaseResources) return;
    await sourceCleanup.finish([
      () => fs.existsSync(isolatedDatabases) ? compose(['down']) : Promise.resolve({ code: 0 }),
      () => databases(['down', '--volumes']),
    ]);
  };
  const prepared = await prepareFreshPostgres(plan, { env, run, empty(own) {
    try { return databaseEmpty(own); }
    catch (error) {
      let safe = String(error.message);
      for (const name of ['postgres', 'noticeos_owner', 'noticeos_maint', 'noticeos_app']) {
        const file = path.join(own.secrets, name); if (fs.existsSync(file)) safe = safe.replaceAll(fs.readFileSync(file, 'utf8').trim(), '[redacted]');
      }
      t.diagnostic(`own Postgres empty-check failed: ${safe}`); throw error;
    }
  } });
  assert.equal(prepared.ok, true, prepared.line);
  assert.equal(prepared.created, true);
  await prepareFolder(plan);
  let ntasksFixture;
  if (customer) {
    const ntasks = path.join(state, 'ntasks-fixture');
    ntasksFixture = await openBackupNtasks(ntasks, process.env.NOTICEOS_NTASKS_ROOT);
    await ntasksFixture.close();
    fs.copyFileSync(new URL('./test-fixtures/container-backup-ntasks.mjs', import.meta.url), path.join(ntasks, 'entrypoint.mjs'));
    write(fixtureApp, { services: { noticeos: { entrypoint: ['node', '/state/ntasks-fixture/entrypoint.mjs'] } } });
  }
  const hostAddress = fs.readFileSync(path.join(pg.secrets, 'database.url'), 'utf8').trim();
  const osAsset = await createFreshOsAsset(hostAddress);
  fs.mkdirSync(plan.installation, { recursive: true, mode: 0o700 });
  writeInstallationDocuments(osAsset, { root: plan.root, installation: plan.installation });
  if (customer) write(path.join(plan.installation, RESOURCE_NAMES_FILE), { rawSignalsBucket: archiveBucket });
  fs.mkdirSync(spokes, { mode: 0o700 });
  const internalAddress = new URL(hostAddress); internalAddress.hostname = 'postgres'; internalAddress.port = '5432';
  write(plan.secrets, { ...read(plan.secrets), DATABASE_URL: internalAddress.href });
  fs.mkdirSync(path.join(state, '.wrangler'), { recursive: true, mode: 0o700 });
  const store = openStore(hostAddress, { maxConnections: 1 });
  try {
    const workspace = await store.onlyWorkspace();
    // Prepared fixture settings, never the checkout's installation documents.
    await store.inWorkspace(workspace, async tx => {
      for (const file of CONFIG_DOCUMENT_FILES) {
        const exported = path.join(plan.installation, path.basename(file));
        const body = read(fs.existsSync(exported) ? exported : path.join(plan.root, file));
        if (file === 'config/constants.json') {
          body.schedules = Object.fromEntries(SCHEDULED_JOBS.map(job => [job.id, {
            enabled: false,
            cron: job.id === 'asset-zero' ? '* * * * *' : job.cron,
          }]));
        }
        await tx.execute('INSERT INTO noticeos.config_documents (workspace_id,document_key,body,version,updated_at,updated_by) VALUES ($1,$2,$3::json,1,now(),$4)', [workspace, configDocumentKey(file), JSON.stringify(body), 'synthetic-container-preparation']);
      }
    });
    await store.close();
    // Preparation needs the disposable loopback ports. Before starting the
    // app, recreate only its owned network. Customer mode needs the ordinary
    // bridge gateway, while its test providers are fixture-owned loopback services.
    const config = await runCommand('docker', ['compose', '-p', pg.project, '-f', pg.compose, '--env-file', os.devNull, 'config', '--format', 'json'], { cwd: ROOT, env: databaseEnv });
    assert.equal(config.code, 0);
    const definition = JSON.parse(config.stdout);
    const combined = { name: pg.project, services: definition.services, volumes: definition.volumes ?? {}, secrets: definition.secrets ?? {},
      networks: { default: { name: `${pg.project}_default`, internal: !customer } } };
    combined.volumes['pg-backup-socket'] = {};
    combined.services.postgres.volumes.push({ type: 'volume', source: 'pg-backup-socket', target: '/var/run/postgresql' });
    write(isolatedDatabases, combined);
    assert.equal((await databases(['down'])).code, 0);
    const isolated = await databases(['up', '--detach', '--wait', '--wait-timeout', '90', 'postgres'], true);
    if (isolated.code !== 0) assert.fail(isolated.stderr);
    const network = await runCommand('docker', ['network', 'inspect', `${pg.project}_default`, '--format', '{{.Internal}}'], { env });
    assert.equal(network.code, 0); assert.equal(network.stdout.trim(), String(!customer));
    write(path.join(state, 'backup-client.json'), { format: 'noticeos-backup-client-v1', transportDir: '/backup-transport' });
    write(path.join(privateDirs['worker-profile'], 'profile.json'), { format: 'noticeos-backup-worker-v1', retentionDays: 30 });
    const assetRoot = path.join(privateDirs.assets, 'synthetic'); fs.mkdirSync(assetRoot, { mode: 0o755 });
    const exporter = 'node export.mjs';
    const exportedSql = "CREATE TABLE synthetic_asset (id INTEGER PRIMARY KEY, title TEXT); INSERT INTO synthetic_asset VALUES (1, 'Preserved export');\n";
    fs.writeFileSync(path.join(assetRoot, 'package.json'), JSON.stringify({ scripts: { 'backup:prod': exporter,
      'prebackup:prod': 'node -e "process.exit(77)"', 'postbackup:prod': 'node -e "process.exit(78)"' } }), { mode: 0o644 });
    fs.writeFileSync(path.join(assetRoot, 'export.mjs'), `import fs from 'node:fs';import path from 'node:path';fs.writeFileSync(path.join(process.env.BACKUP_OUTPUT_DIR,'synthetic.sql'),${JSON.stringify(exportedSql)},{mode:0o600});`, { mode: 0o644 });
    const analyticalHistory = await heldHistory(plan.installation);
    write(path.join(privateDirs['worker-profile'], 'host-backup.json'), { offsiteBackupDir: '/backup-offsite/backups', analyticalHistoryDirectory: 'analytical-history',
      assetBackups: [{ asset: 'synthetic', repo: '/backup-assets/synthetic', scriptSha256: createHash('sha256').update(exporter).digest('hex'), args: [] }] });
    const ownerSql = (sql, args = []) => databases(['exec', '-T', '--user', 'postgres', 'postgres', 'psql', '-X', '-q', '-A', '-t',
      '-v', 'ON_ERROR_STOP=1', '--host=/var/run/postgresql', '--username=postgres', '--dbname=noticeos', ...args, '--command', sql]);
    const pgRows = async (sql, execute = ownerSql) => {
      const result = await execute(`SELECT coalesce(json_agg(t),'[]'::json) FROM (${sql}) t;`);
      assert.equal(result.code, 0, 'Only the owned Postgres query completes; diagnostics withheld');
      return JSON.parse(result.stdout.trim());
    };
    const pgFingerprint = async execute => {
      const tables = await pgRows("SELECT format('%I.%I',n.nspname,c.relname) AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('noticeos','noticeos_ref','noticeos_migrations') AND c.relkind='r' ORDER BY 1", execute);
      const rows = {};
      for (const { name } of tables) rows[name] = (await pgRows(`SELECT count(*) AS rows,md5(coalesce(string_agg(to_jsonb(t)::text,E'\\n' ORDER BY to_jsonb(t)::text),'')) AS digest FROM ${name} t`, execute))[0];
      return { rows,
        objects: await pgRows("SELECT n.nspname,c.relname,c.relkind,c.relowner::regrole::text AS owner,c.relrowsecurity,c.relforcerowsecurity,c.relacl::text AS acl FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('noticeos','noticeos_ref','noticeos_migrations') ORDER BY 1,2", execute),
        constraints: await pgRows("SELECT n.nspname,c.conname,pg_get_constraintdef(c.oid) AS definition FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace WHERE n.nspname IN ('noticeos','noticeos_ref','noticeos_migrations') ORDER BY 1,2,3", execute),
        policies: await pgRows("SELECT * FROM pg_policies WHERE schemaname='noticeos' ORDER BY tablename,policyname", execute),
        sequences: await pgRows("SELECT sequencename,last_value FROM pg_sequences WHERE schemaname='noticeos' ORDER BY 1", execute),
      };
    };
    // Start the worker before the app. The internal network was already checked.
    const started = await compose(['up', '--detach', '--wait', '--wait-timeout', '180', 'backup', 'noticeos']);
    if (started.code !== 0) {
      const logs = await compose(['logs', '--no-color', '--tail', '80', 'backup', 'noticeos']);
      let safe = `${started.stderr}\n${logs.stdout}\n${logs.stderr}`;
      for (const secret of [internalAddress.password, ...Object.values(read(plan.secrets)).filter(v => typeof v === 'string')]) if (secret) safe = safe.replaceAll(secret, '[redacted]');
      assert.fail(safe);
    }
    // Every baseline table gets synthetic rows in the already prepared workspace.
    const archiveBytes = Buffer.alloc(1024, 'a');
    const archiveHash = createHash('sha256').update(archiveBytes).digest('hex');
    let fixture = fs.readFileSync(path.join(ROOT, 'db/postgres/tests/fixture.sql'), 'utf8');
    fixture = fixture.replace(/INSERT INTO noticeos\.workspaces[^;]+;/u, '')
      .replace(/INSERT INTO noticeos\.assets[^;]+;/u, "INSERT INTO noticeos.assets (workspace_id,asset_id,domain,display_name,status,sense_only,is_os) VALUES (:'ws',:'site',:'site',:'site','live',true,false);")
      .replace(/(INSERT INTO noticeos\.config_documents[^;]+);/u, '$1 ON CONFLICT DO NOTHING;')
      .replace("repeat('a', 64), 1024", `'${archiveHash}',1024`);
    const seedFile = path.join(base, 'seed.sql'); fs.writeFileSync(seedFile, `SET ROLE noticeos_owner;\n${fixture}`);
    assert.equal((await databases(['cp', seedFile, 'postgres:/tmp/backup-fixture.sql'])).code, 0);
    const seed = await databases(['exec', '-T', '--user', 'postgres', 'postgres', 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1',
      '-v', `ws=${workspace}`, '-v', 'slug=backup', '-v', 'site=backup.example', '--host=/var/run/postgresql', '--username=postgres', '--dbname=noticeos', '--file=/tmp/backup-fixture.sql']);
    assert.equal(seed.code, 0, seed.stderr);
    const connection = randomUUID(); const plaintext = randomBytes(24).toString('hex'); const iv = randomBytes(12);
    const encryptionKey = Buffer.from(read(plan.secrets).CREDENTIALS_KEY, 'base64');
    const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify({ apiKey: plaintext })), cipher.final(), cipher.getAuthTag()]);
    assert.equal((await ownerSql(`INSERT INTO noticeos.integration_connections (workspace_id,connection_id,provider,scope,created_at,updated_at) VALUES ('${workspace}','${connection}','backup-fixture','shared',now(),now()); INSERT INTO noticeos.connection_secrets (workspace_id,connection_id,secret_version,ciphertext,iv,key_version,field_names,created_at) VALUES ('${workspace}','${connection}',1,decode('${ciphertext.toString('hex')}','hex'),decode('${iv.toString('hex')}','hex'),1,'["apiKey"]',now());`)).code, 0);
    const r2 = path.join(state, '.wrangler/state/v3/r2');
    fs.mkdirSync(path.join(r2, 'miniflare-R2BucketObject'), { recursive: true }); fs.mkdirSync(path.join(r2, archiveBucket, 'blobs'), { recursive: true });
    const objects = await pgRows('SELECT object_key,object_bytes,content_sha256 FROM noticeos.archive_objects ORDER BY object_key');
    const metadata = new DatabaseSync(path.join(r2, 'miniflare-R2BucketObject/fixture.sqlite'));
    metadata.exec('PRAGMA journal_mode=WAL; CREATE TABLE _mf_objects (key TEXT PRIMARY KEY,blob_id TEXT,size INTEGER,custom_metadata TEXT)');
    for (const object of objects) metadata.prepare('INSERT INTO _mf_objects VALUES (?,?,?,?)').run(object.object_key, archiveHash, archiveBytes.length, JSON.stringify({ contentSha256: archiveHash }));
    fs.writeFileSync(path.join(r2, archiveBucket, 'blobs', archiveHash), archiveBytes);
    t.after(() => metadata.close()); // Keep committed WAL data live through capture.
    const beforePG = await pgFingerprint(ownerSql);
    assert.ok(Object.values(beforePG.rows).every(row => Number(row.rows) > 0));
    const backup = async () => {
      const result = await compose(['exec', '-T', 'noticeos', 'node', '--input-type=module', '-e',
        'import {requestContainerBackup} from "./scripts/container-backup-channel.mjs";console.log(JSON.stringify(await requestContainerBackup("/state/backup-client.json",{timeoutMs:120000})));']);
      assert.equal(result.code, 0, 'The application contacts only its declared backup worker'); return JSON.parse(result.stdout);
    };
    const first = await backup(); assert.equal(first.ok, true, first.detail);
    // Each complete run of a day publishes its own set, so later steps look the newest one up again.
    const lastSet = () => {
      const folder = path.basename(read(path.join(state, '.local/backup-report.json')).backupSet.path);
      return [path.join(state, '.local/backups', folder), path.join(privateDirs.offsite, 'backups', folder)];
    };
    let [set, handoff] = lastSet();
    assert.equal(read(path.join(set, 'backup.json')).complete, true); assert.equal(read(path.join(handoff, 'backup.json')).complete, true);
    // No task service is connected, so the set holds no tasks and needs none to be complete.
    assert.equal(read(path.join(state, '.local/backup-report.json')).stages.taskHub.status, 'not_configured');
    assert.equal(fs.existsSync(path.join(set, 'beads')), false);
    const historyCustody = read(path.join(set, 'backup.json')).analyticalHistory;
    assert.equal(historyCustody.complete, true);
    for (const destination of [set, handoff]) {
      assert.deepEqual(await verifyAnalyticalHistoryBackup(path.join(destination, 'history')), historyCustody);
    }
    assert.deepEqual(await pgFingerprint(ownerSql), beforePG, 'Capture never writes to source Postgres');
    const readAsOperator = await compose(['exec', '-T', '--user', `${process.getuid()}:${process.getgid()}`, 'backup', 'node', '--input-type=module', '-e',
      'import fs from "node:fs";const walk=p=>{for(const n of fs.readdirSync(p)){const f=p+"/"+n,s=fs.lstatSync(f);if(s.isDirectory())walk(f);else{if(!s.isFile()||s.uid!==process.getuid()||(s.mode&511)!==384)throw Error("private ownership");fs.readFileSync(f);}}};for(const p of process.argv.slice(1))walk(p);console.log("operator reads complete private sets");',
      `/state/.local/backups/${path.basename(set)}`, `/backup-offsite/backups/${path.basename(handoff)}`]);
    assert.equal(readAsOperator.code, 0, readAsOperator.stderr);
    assert.equal(gunzipSync(fs.readFileSync(path.join(set, 'asset-databases/synthetic/synthetic.sql.gz'))).toString(), exportedSql);
    // The offsite copy's raw archive, unpacked into a new folder as a restore unpacks it.
    const unpackRaw = (name) => {
      const target = path.join(base, name);
      fs.mkdirSync(target);
      execFileSync('tar', ['-xzf', path.join(handoff, 'report-files.tar.gz'), '-C', target]);
      return path.join(target, 'report-files');
    };
    assert.equal(fs.existsSync(path.join(handoff, 'report-files')), false);
    assert.equal(fs.existsSync(path.join(set, 'report-files.tar.gz')), false);
    const copiedRaw = unpackRaw('unpacked-raw');
    const rawFiles = folder => fs.readdirSync(folder, { recursive: true }).filter(name => fs.statSync(path.join(folder, name)).isFile()).sort();
    assert.deepEqual(rawFiles(copiedRaw), rawFiles(path.join(set, 'report-files')));
    for (const name of rawFiles(copiedRaw)) assert.deepEqual(fs.readFileSync(path.join(copiedRaw, name)), fs.readFileSync(path.join(set, 'report-files', name)), name);
    const copiedMetadata = new DatabaseSync(path.join(copiedRaw, 'miniflare-R2BucketObject/fixture.sqlite'), { readOnly: true });
    try { assert.equal(copiedMetadata.prepare('SELECT count(*) AS count FROM _mf_objects').get().count, objects.length); assert.equal(copiedMetadata.prepare('PRAGMA integrity_check').get().integrity_check, 'ok'); } finally { copiedMetadata.close(); }
    assert.equal(createHash('sha256').update(fs.readFileSync(path.join(copiedRaw, archiveBucket, 'blobs', archiveHash))).digest('hex'), archiveHash);
    // New own projects, volumes and credentials; nothing is overwritten.
    const restoredInstall = path.join(base, 'restored-installation');
    const restoredRoot = customer ? fixtureSource(restoredInstall, 'stack') : plan.root;
    const restoredPlan = startPlan({ root: restoredRoot, dir: path.join(base, 'restored'), port: await freePortBlock() });
    const restoredPG = startPostgresPlan(restoredPlan);
    const restoreCleanupBase = path.join(base, 'restore-cleanup'); fs.mkdirSync(restoreCleanupBase, { mode: 0o700 });
    const restoreCleanup = containerProofCleanup({ base: restoreCleanupBase, project: restoredPG.project, image, mounts: [],
      runDocker: (args, options) => runCommand('docker', args, { env, ...options }) });
    await restoreCleanup.proveFresh();
    const restoreEnv = { ...env, NOTICEOS_POSTGRES_SECRETS: restoredPG.secrets, NOTICEOS_POSTGRES_PORT: String(restoredPG.port) };
    const restoreDatabases = args => runCommand('docker', ['compose', '-p', restoredPG.project, '-f', restoredPG.compose, '--env-file', os.devNull, ...args], { cwd: ROOT, env: restoreEnv, timeoutMs: 120_000 });
    const cleanupSource = cleanupServices;
    let ownsRestoredPostgres = false;
    cleanupServices = async () => {
      await restoreCleanup.finish([
        () => ownsRestoredPostgres ? restoreDatabases(['down', '--volumes']) : Promise.resolve({ code: 0 }),
      ]);
      await cleanupSource();
    };
    const freshRestore = await prepareFreshPostgres(restoredPlan, { env, apply: () => true, run: async (command, args, options) => {
      if (args.includes('up')) {
        ownsRestoredPostgres = true;
        for (const name of PG_SECRET_FILES) {
          let contents = fs.readFileSync(path.join(set, 'recovery/postgres', name), 'utf8');
          if (name.endsWith('.url')) { const url = new URL(contents.trim()); url.port = String(restoredPG.port); contents = url.href + '\n'; }
          fs.writeFileSync(path.join(restoredPG.secrets, name), contents); fs.chmodSync(path.join(restoredPG.secrets, name), VERIFIERS.includes(name) ? 0o644 : 0o600);
        }
      }
      return await runCommand(command, args, options);
    } });
    assert.equal(freshRestore.ok, true, freshRestore.line); assert.equal(freshRestore.created, true);
    assert.equal(databaseEmpty(restoredPG), true);
    assert.equal((await restoreDatabases(['cp', path.join(set, 'noticeos-database.dump'), 'postgres:/tmp/noticeos.dump'])).code, 0);
    // Docker cp keeps the private file's ownership. Adapt only this new copy
    // to the server's existing nonroot restore identity; source modes stay 600.
    assert.equal((await restoreDatabases(['exec', '-T', '--user', 'root', 'postgres', 'chown', 'postgres:postgres', '--', '/tmp/noticeos.dump'])).code, 0);
    const restore = await restoreDatabases(['exec', '-T', '--user', 'postgres', 'postgres', 'pg_restore', '--host=/var/run/postgresql', '--username=postgres', '--dbname=noticeos', '--no-password', '--exit-on-error', '/tmp/noticeos.dump']);
    assert.equal(restore.code, 0, restore.stderr);
    const restoredSql = sql => restoreDatabases(['exec', '-T', '--user', 'postgres', 'postgres', 'psql', '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '--host=/var/run/postgresql', '--username=postgres', '--dbname=noticeos', '--command', sql]);
    assert.deepEqual(await pgFingerprint(restoredSql), beforePG, 'All rows, identities, schema, grants, RLS and sequences restore exactly');
    const [sealed] = await pgRows(`SELECT encode(ciphertext,'hex') AS ciphertext,encode(iv,'hex') AS iv FROM noticeos.connection_secrets WHERE connection_id='${connection}'`, restoredSql);
    const recoveredCiphertext = Buffer.from(sealed.ciphertext, 'hex');
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(read(path.join(set, 'recovery/bootstrap.json')).CREDENTIALS_KEY, 'base64'), Buffer.from(sealed.iv, 'hex'));
    decipher.setAuthTag(recoveredCiphertext.subarray(-16));
    const recoveredValue = JSON.parse(Buffer.concat([decipher.update(recoveredCiphertext.subarray(0, -16)), decipher.final()]).toString());
    assert.ok(recoveredValue.apiKey === plaintext, 'Protected recovery key decrypts the exact restored synthetic provider credential');
    const restoredStore = openStore(fs.readFileSync(path.join(restoredPG.secrets, 'database.url'), 'utf8').trim(), { maxConnections: 1 });
    try {
      assert.equal(await restoredStore.onlyWorkspace(), workspace);
      await restoredStore.inWorkspace(workspace, async tx => {
        assert.ok((await tx.query('SELECT asset_id FROM noticeos.assets')).some(row => row.asset_id === 'backup.example'));
        await tx.execute('UPDATE noticeos.assets SET display_name=$1 WHERE asset_id=$2', ['Restored application writes', 'backup.example']);
        assert.equal((await tx.query('SELECT display_name FROM noticeos.assets WHERE asset_id=$1', ['backup.example']))[0].display_name, 'Restored application writes');
      });
    } finally { await restoredStore.close(); }
    assert.ok(read(path.join(set, 'recovery/bootstrap.json')).CREDENTIALS_KEY === read(plan.secrets).CREDENTIALS_KEY, 'Bootstrap custody preserves the same protected key generation');
    const unblock = path.join(assetRoot, 'release-fixture');
    const blockedExport = `import fs from 'node:fs';import path from 'node:path';
      const until = Date.now() + 30000;
      while (!fs.existsSync(new URL('./release-fixture', import.meta.url))) {
        if (Date.now() >= until) process.exit(23);
        await new Promise(resolve => setTimeout(resolve, 40));
      }
      fs.writeFileSync(path.join(process.env.BACKUP_OUTPUT_DIR,'synthetic.sql'),${JSON.stringify(exportedSql)},{mode:0o600});`;
    fs.writeFileSync(path.join(assetRoot, 'export.mjs'), blockedExport);
    const concurrent = backup();
    let firstResult, overlap;
    try {
      await until(() => fs.existsSync(path.join(privateDirs.transport, 'request.lock/request.json')));
      overlap = await backup();
    } finally {
      fs.writeFileSync(unblock, '', { mode: 0o644 });
      firstResult = await concurrent;
    }
    assert.equal(overlap.ok, false); assert.match(overlap.detail, /already in progress/u);
    assert.equal(firstResult.ok, true, 'Only one overlapping request can run the fixed backup');
    // The later set holds the unchanged report file as a link to the first set's copy.
    const laterSet = lastSet()[0], reportFile = path.join('report-files', archiveBucket, 'blobs', archiveHash);
    assert.notEqual(laterSet, set);
    assert.equal(fs.statSync(path.join(laterSet, reportFile)).ino, fs.statSync(path.join(set, reportFile)).ino);
    // A failed same-day exporter cannot replace either earlier complete set.
    const preserved = createHash('sha256').update(fs.readFileSync(path.join(set, 'noticeos-database.dump'))).digest('hex');
    fs.writeFileSync(path.join(assetRoot, 'export.mjs'), 'process.exit(19);');
    const failed = await backup(); assert.equal(failed.ok, false); assert.match(failed.detail, /Asset databases: failed/u);
    assert.ok(failed.detail.split(/\s+/u).length <= 18);
    assert.doesNotMatch(failed.detail, /\/state|Backup command|exit|SQL/u);
    assert.equal(createHash('sha256').update(fs.readFileSync(path.join(set, 'noticeos-database.dump'))).digest('hex'), preserved);
    assert.equal(read(path.join(handoff, 'backup.json')).complete, true);
    const foreign = path.join(state, '.local/backups', `.backup-claim-2000000000-${randomUUID()}`);
    fs.mkdirSync(foreign, { mode: 0o700 });
    const namespace = read(path.join(privateDirs.transport, 'worker-health.json')).namespace;
    write(path.join(foreign, 'owner.json'), { format: 'noticeos-backup-claim-v1', namespace: (namespace[0] === 'a' ? 'b' : 'a') + namespace.slice(1), pid: 2000000000 });
    try {
      const blocked = await backup(); assert.equal(blocked.ok, false); assert.match(blocked.detail, /previous backup owner cannot be verified/u);
      assert.equal(fs.existsSync(foreign), true, 'A foreign namespace claim is never reaped');
      assert.equal(createHash('sha256').update(fs.readFileSync(path.join(set, 'noticeos-database.dump'))).digest('hex'), preserved);
    } finally { fs.rmSync(foreign, { recursive: true }); }
    assert.equal((await compose(['stop', 'backup'])).code, 0);
    const unavailable = await compose(['exec', '-T', 'noticeos', 'node', 'deploy/compose/health.mjs']);
    assert.equal(unavailable.code, 1); assert.equal(JSON.parse(unavailable.stdout).backup.available, false);
    assert.equal((await compose(['up', '--detach', '--wait', '--wait-timeout', '30', 'backup'])).code, 0);
    assert.equal((await compose(['restart', 'noticeos'])).code, 0);
    await until(async () => (await compose(['exec', '-T', 'noticeos', 'node', 'deploy/compose/health.mjs'])).code === 0);
    assert.equal(createHash('sha256').update(fs.readFileSync(path.join(set, 'noticeos-database.dump'))).digest('hex'), preserved);
    // A worker killed halfway blocks neither the next worker nor the next backup.
    const backups = path.join(state, '.local/backups');
    const unfinished = () => fs.readdirSync(backups).filter(name => name.startsWith('.'));
    fs.rmSync(unblock);
    fs.writeFileSync(path.join(assetRoot, 'export.mjs'), blockedExport);
    const cutOff = backup();
    // The unfinished copy is root's alone, so only the worker's own container sees into it.
    await until(async () => (await compose(['exec', '-T', 'backup', 'sh', '-c', 'ls /state/.local/backups/.backup-*/noticeos-database.dump'])).code === 0);
    const second = await compose(['run', '--rm', '--no-deps', '--no-TTY', 'backup']);
    assert.equal(second.code, 1); assert.match(second.stderr, /another worker already serves this request folder/u);
    assert.equal((await compose(['kill', '--signal', 'KILL', 'backup'])).code, 0);
    assert.ok(unfinished().some(name => name.startsWith('.backup-claim-')) && unfinished().some(name => /^\.backup-[A-Za-z0-9]{6}$/u.test(name)),
      'The crash left its claim and its partial copies');
    assert.equal((await compose(['up', '--detach', '--wait', '--wait-timeout', '30', 'backup'])).code, 0);
    const ended = await cutOff;
    assert.equal(ended.ok, false); assert.equal(ended.cause, 'worker_unavailable');
    for (const directory of [set, handoff]) {
      assert.equal(createHash('sha256').update(fs.readFileSync(path.join(directory, 'noticeos-database.dump'))).digest('hex'), preserved);
    }
    fs.writeFileSync(unblock, '', { mode: 0o644 });
    const recovered = await backup(); assert.equal(recovered.ok, true, recovered.detail);
    assert.deepEqual(unfinished(), []);
    [set, handoff] = lastSet();
    for (const directory of [set, handoff]) assert.equal(read(path.join(directory, 'backup.json')).complete, true);
    if (customer) await t.test('normal customer backup, restore and rollback preserve Postgres, raw evidence and the pinned Ntasks task', async () => {
      fs.writeFileSync(path.join(assetRoot, 'export.mjs'), `import fs from 'node:fs';import path from 'node:path';fs.writeFileSync(path.join(process.env.BACKUP_OUTPUT_DIR,'synthetic.sql'),${JSON.stringify(exportedSql)},{mode:0o600});`);
      const identity = randomBytes(32).toString('base64url'), grant = randomBytes(32).toString('base64url');
      const user = randomUUID(), serviceId = randomUUID(), email = 'fixture-owner@example.test';
      const prepared = await ownerSql(`ALTER ROLE noticeos_identity LOGIN PASSWORD '${identity}';
        ALTER ROLE noticeos_service_grant LOGIN PASSWORD '${grant}';
        GRANT CONNECT ON DATABASE noticeos TO noticeos_identity, noticeos_service_grant;
        INSERT INTO noticeos_identity.auth_organization(id,name,slug,created_at) VALUES ('${workspace}','Fixture','container-fixture',now()) ON CONFLICT (id) DO NOTHING;
        INSERT INTO noticeos_identity.auth_user(id,email,name,email_verified) VALUES ('${user}','${email}','Fixture owner',true);
        INSERT INTO noticeos_identity.auth_member(organization_id,user_id,role,created_at) VALUES ('${workspace}','${user}','owner',now());
        INSERT INTO noticeos_platform.workspace_service_grants(service_id,workspace_id,actions,expires_at)
          VALUES ('${serviceId}','${workspace}',ARRAY['workflows.run'],now()+interval '1 hour');`);
      assert.equal(prepared.code, 0, 'prepare only this disposable identity and schedule grant');
      const address = (role, password) => {
        const url = new URL(internalAddress);
        url.username = role; url.password = password;
        return url.href;
      };
      const declaration = { format: 'noticeos-compose-customer/1',
        ...(customerLan ? { towerOrigin: `http://${lanHost}:${plan.port}` } : {}),
        database: { identity: address('noticeos_identity', identity), grant: address('noticeos_service_grant', grant) },
        identitySecret: randomBytes(48).toString('base64url'), mailRecipients: [email], workspaces: [{ workspaceId: workspace, serviceId }],
        ntasksOrigin: CONTAINER_BACKUP_NTASKS_ORIGIN, mailDelivery: 'relay.json' };
      const relay = { format: 'noticeos-identity-smtp/1', url: 'smtps://127.0.0.1:17973',
        from: 'tower@example.test', username: 'relay-fixture', password: randomBytes(20).toString('base64url') };
      write(path.join(plan.installation, declaration.mailDelivery), relay);
      write(path.join(plan.installation, 'customer-runtime.json'), declaration);
      const ntasksId = randomUUID();
      const putNtasks = (token, version) => ownerSql(sealedProviderSql(workspace, read(plan.secrets).CREDENTIALS_KEY, 'ntasks', {
        NTASKS_URL: declaration.ntasksOrigin, NTASKS_WORKSPACE_ID: ntasksFixture.workspaceId,
        NTASKS_TOKEN: ntasksFixture.token, NTASKS_BACKUP_TOKEN: token }, ntasksId, version));
      assert.equal((await putNtasks(ntasksFixture.backupToken, 1)).code, 0, 'only the disposable Ntasks workspace is connected');
      const schedule = enabled => ownerSql(`UPDATE noticeos.config_documents SET body=jsonb_set(body::jsonb,'{schedules,backup}',
        jsonb_build_object('enabled',${enabled},'cron','* * * * *'))::json WHERE document_key='constants' AND workspace_id='${workspace}';`);
      assert.equal((await schedule(true)).code, 0);
      const containerJob = job => compose(['exec', '-T', 'noticeos', 'node', 'deploy/compose/entrypoint.mjs', job]);
      const preflight = await containerJob('customer-check');
      assert.equal(preflight.code, 0, preflight.stderr);
      const marker = path.join(plan.installation, 'customer-runtime.enabled');
      fs.writeFileSync(marker, 'noticeos-compose-customer/1\n', { mode: 0o600, flag: 'wx' });
      const restart = async () => {
        assert.equal((await compose(['restart', 'noticeos'])).code, 0);
        await until(async () => (await compose(['exec', '-T', 'noticeos', 'node', 'deploy/compose/health.mjs'])).code === 0);
      };
      await restart();
      const expectedOrigin = declaration.towerOrigin ?? `http://127.0.0.1:${plan.port}`;
      const customerTarget = path.join(state, '.local/compose-customer/target.json');
      await until(() => read(customerTarget).publicOrigin === expectedOrigin);
      const outcomes = () => pgRows(`SELECT occurrence,state FROM noticeos.hosted_job_occurrences WHERE lane='backup' AND workspace_id='${workspace}'`);
      await until(async () => (await outcomes()).some(row => row.state === 'succeeded' && row.occurrence.endsWith('/workspace')));
      assert.equal((await schedule(false)).code, 0);
      await restart();
      const manual = await containerJob('backup');
      assert.equal(manual.code, 0, `${manual.stdout}\n${manual.stderr}`);
      assert.ok((await outcomes()).some(row => row.state === 'succeeded' && row.occurrence.startsWith('manual/')));
      [set, handoff] = lastSet();
      const taskExport = path.join(set, 'ntasks-tasks.json');
      assert.ok(read(taskExport).tables.tasks.some(task => task.id === ntasksFixture.task.id && task.title === ntasksFixture.task.title));
      const archive = path.join(handoff, 'report-files.tar.gz');
      const hashes = files => files.map(file => createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
      const dump = path.join(set, 'noticeos-database.dump');
      const [dumpHash, rawHash, taskHash] = hashes([dump, archive, taskExport]);
      assert.equal(read(path.join(handoff, 'backup.json')).reportFiles.sha256, rawHash);
      assert.ok(JSON.stringify(read(path.join(set, 'recovery/customer-runtime.json'))) === JSON.stringify(declaration),
        'Private customer connection and sign-in custody are preserved');
      assert.equal(fs.existsSync(path.join(handoff, 'recovery/customer-runtime.json')), false);
      const privateRelay = path.join('identity-mail', declaration.mailDelivery);
      const relayCopy = path.join(set, 'recovery', privateRelay);
      const [relayHash] = hashes([path.join(plan.installation, declaration.mailDelivery)]);
      assert.deepEqual(hashes([relayCopy]), [relayHash]);
      assert.equal(read(path.join(set, 'recovery/recovery.json')).files[privateRelay].sha256, relayHash);
      assert.equal(fs.statSync(relayCopy).mode & 0o777, 0o600);
      assert.equal(fs.existsSync(path.join(handoff, 'recovery', privateRelay)), false);
      const recoveredMail = path.join(fs.realpathSync(base), 'customer-recovered-mail');
      fs.mkdirSync(recoveredMail, { mode: 0o700 });
      const restoredRuntime = path.join(recoveredMail, 'customer-runtime.json');
      fs.copyFileSync(path.join(set, 'recovery/customer-runtime.json'), restoredRuntime);
      fs.copyFileSync(relayCopy, path.join(recoveredMail, declaration.mailDelivery));
      assert.equal(readLocalIdentityMail(read(restoredRuntime).mailDelivery, restoredRuntime).from, relay.from);
      assert.equal((await putNtasks(ntasksFixture.token, 2)).code, 0);
      assert.equal((await containerJob('backup')).code, 1);
      assert.equal((await compose(['exec', '-T', 'noticeos', 'node', 'deploy/compose/health.mjs'])).code, 1);
      assert.deepEqual(hashes([dump, archive, taskExport]), [dumpHash, rawHash, taskHash]);
      assert.equal((await putNtasks(ntasksFixture.backupToken, 3)).code, 0);
      fs.unlinkSync(marker);
      await restart();
      assert.equal((await compose(['exec', '-T', 'noticeos', 'node', '--input-type=module', '-e',
        'import {runningContainerProfile} from "./deploy/compose/customer-entry.mjs"; if(runningContainerProfile()!=="standalone")process.exit(1);'])).code, 0);
      assert.deepEqual(hashes([dump, archive, taskExport]), [dumpHash, rawHash, taskHash]);
      assert.equal((await ownerSql(`SELECT 1 FROM noticeos.assets WHERE asset_id='backup.example'`)).stdout.trim(), '1');
      const localTask = await compose(['exec', '-T', 'noticeos', 'node', '--input-type=module', '-e', `import {demoNtasks} from "./scripts/demo-ntasks.mjs";
        import fs from "node:fs"; const ids=JSON.parse(fs.readFileSync('/state/ntasks-fixture/settings.json'));
        const t=JSON.parse(fs.readFileSync('/state/ntasks-fixture/provision.json')).tokens.tower;
        const got=await demoNtasks({workspaceId:ids.workspaceId,token:t,origin:'${CONTAINER_BACKUP_NTASKS_ORIGIN}'}).tool('get_task',{task:'${ntasksFixture.task.id}'});
        console.log(got.task.title);`]);
      assert.equal(localTask.stdout.trim(), ntasksFixture.task.title);
      const restoredTasks = await openBackupNtasks(path.join(base, 'customer-restored-ntasks'), process.env.NOTICEOS_NTASKS_ROOT, { restore: taskExport });
      try {
        const client = demoNtasks({ origin: restoredTasks.origin, workspaceId: restoredTasks.workspaceId, token: restoredTasks.token });
        assert.equal((await client.tool('get_task', { task: ntasksFixture.task.id })).task.title, ntasksFixture.task.title);
      } finally { await restoredTasks.close(); }
      const rawTarget = unpackRaw('customer-restored-raw');
      const names = readResourceNames({ root: base, env: { NOTICEOS_INSTALLATION_DIR: path.join(set, 'recovery') } });
      assert.deepEqual(names, { rawSignalsBucket: archiveBucket });
      assert.deepEqual(hashes([path.join(rawTarget, names.rawSignalsBucket, 'blobs', archiveHash)]), [archiveHash]);
      const admin = (database, sql) => restoreDatabases(['exec', '-T', '--user', 'postgres', 'postgres', 'psql', '-X', '-q', '-A', '-t',
        '-v', 'ON_ERROR_STOP=1', '--host=/var/run/postgresql', '--username=postgres', `--dbname=${database}`, '--command', sql]);
      assert.equal((await admin('postgres', 'ALTER DATABASE noticeos RENAME TO noticeos_standalone_fixture')).code, 0);
      assert.equal((await admin('postgres', 'CREATE DATABASE noticeos OWNER noticeos_owner TEMPLATE template0')).code, 0);
      assert.equal((await admin('postgres', 'REVOKE CONNECT ON DATABASE noticeos FROM PUBLIC; GRANT CONNECT ON DATABASE noticeos TO noticeos_app, noticeos_maint')).code, 0);
      assert.equal((await restoreDatabases(['cp', dump, 'postgres:/tmp/noticeos-customer.dump'])).code, 0);
      assert.equal((await restoreDatabases(['exec', '-T', '--user', 'root', 'postgres', 'chown', 'postgres:postgres', '--', '/tmp/noticeos-customer.dump'])).code, 0);
      const imported = await restoreDatabases(['exec', '-T', '--user', 'postgres', 'postgres', 'pg_restore', '--host=/var/run/postgresql',
        '--username=postgres', '--dbname=noticeos', '--no-password', '--exit-on-error', '/tmp/noticeos-customer.dump']);
      assert.equal(imported.code, 0, imported.stderr);
      const restoredCustomerSql = sql => admin('noticeos', sql);
      assert.deepEqual(await pgRows('SELECT object_key,object_bytes,content_sha256 FROM noticeos.archive_objects ORDER BY object_key', restoredCustomerSql), objects);
      assert.deepEqual(await pgRows(`SELECT email,email_verified FROM noticeos_identity.auth_user WHERE id='${user}'`, restoredCustomerSql), [{ email, email_verified: true }]);
      const envFile = path.join(restoredInstall, 'installation.env');
      fs.writeFileSync(envFile, `NOTICEOS_POSTGRES_SECRETS=${JSON.stringify(restoredPG.secrets)}\nNOTICEOS_POSTGRES_PORT=${restoredPG.port}\n`, { mode: 0o600 });
      const config = path.join(restoredInstall, 'stack.json');
      write(config, { project: restoredPG.project, dockerHost: endpoint, envFile, files: [restoredPG.compose] });
      const directory = path.join(restoredInstall, 'role-plan');
      const rolePlan = { config, directory, confirmation: restoredPG.project };
      assert.equal((await customerPostgresRoles('prepare', rolePlan, { env: toolEnv })).privateMountPrepared, false);
      assert.equal((await customerPostgresRoles('apply', rolePlan, { env: toolEnv })).enabled, true);
      const roles = read(path.join(directory, 'credentials.json'));
      const recovered = read(path.join(set, 'recovery/customer-runtime.json'));
      assert.ok(recovered.database.identity !== roles.noticeos_identity.internal && recovered.database.grant !== roles.noticeos_service_grant.internal);
      recovered.database = { identity: roles.noticeos_identity.internal, grant: roles.noticeos_service_grant.internal };
      if (customerLan) recovered.towerOrigin = `http://fixture-restored.local:${restoredPlan.port}`;
      write(path.join(restoredInstall, 'customer-runtime.json'), recovered);
      const loopback = url => { const address = new URL(url); address.hostname = '127.0.0.1'; address.port = String(restoredPG.port); return address.href; };
      await verifyComposeCustomerWorkspace(recovered.towerOrigin ?? new URL(restoredPlan.url).origin, { address: loopback(internalAddress.href),
        identityAddress: loopback(recovered.database.identity), grantAddress: loopback(recovered.database.grant),
        identitySecret: recovered.identitySecret, workspaces: recovered.workspaces }, recovered.towerOrigin);
      t.diagnostic(`Verified customer dump ${dumpHash}, raw object ${rawHash}, Ntasks export ${taskHash}`);
    });
    // Restore held rows without consulting any original analytical directory.
    fs.rmSync(analyticalHistory.output, { recursive: true });
    for (const destination of [set, handoff]) {
      const history = path.join(destination, 'history');
      await verifyAnalyticalHistoryBackup(history, { expected: historyCustody });
      const manifest = await readCurrentGeneration(history);
      assert.deepEqual(await heldRows(history, manifest), analyticalHistory.rows);
      assert.deepEqual(await heldRows(history, manifest, 'insight_snapshots'), analyticalHistory.insightRows);
    }
  } finally { await store.close(); }
});
