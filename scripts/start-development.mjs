// Foreground-owned development databases for `pnpm db:try-tower`.
// Never adopts a server or reads an installation/Compose database address.
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CLUSTER_MARKER, LOOPBACK_HBA, openThrowaway, DEVELOPMENT, DEV_DATABASE, PROFILE_SETTING, findPostgres, PostgresUnavailable, withDisposablePostgres } from './postgres-dev.mjs';
import { scramVerifier } from './postgres-scram.mjs';
import { applyMigrations, bootstrapWorkspace, frozenMigrationProblems, migrationStatus, readMigrations } from './postgres-migrate.mjs';
import { readFrozenMarker } from './postgres-apply.mjs';
import { MANAGED_START_PORTS } from './start-postgres.mjs';

export const DEVELOPMENT_MARK = '.noticeos-development';
const MARK = 'Foreground-only NoticeOS development runtime. Database resets on stop.\n';
const RESERVATION = '.development-start-active';

/** Refuse mixed/adopted folders before any secret, config or server operation. */
export function developmentRefusal(plan) {
  const mark = path.join(plan.home, DEVELOPMENT_MARK);
  const stat = lstatSync(plan.home, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) return 'the runtime folder must be its own directory.';
  if (!stat || readdirSync(plan.home).length === 0) return null;
  const recorded = lstatSync(mark, { throwIfNoEntry: false });
  if (!recorded?.isFile() || recorded.isSymbolicLink() || readFileSync(mark, 'utf8') !== MARK) {
    return 'the folder must be an empty folder or one made by pnpm db:try-tower.';
  }
  const allowed = new Set([DEVELOPMENT_MARK, RESERVATION, path.basename(plan.mark), '.local', '.wrangler', 'apps', 'workers', 'installation']);
  if (readdirSync(plan.home).some(name => !allowed.has(name))) return 'the development folder contains unrelated files.';
  for (const name of ['.local', '.wrangler', 'apps', 'apps/tower', 'workers', 'workers/ingest', 'installation']) {
    const item = lstatSync(path.join(plan.home, name), { throwIfNoEntry: false });
    if (item && (!item.isDirectory() || item.isSymbolicLink())) return 'development state must use its own directories.';
  }
  if (existsSync(path.join(plan.home, RESERVATION)) || existsSync(path.join(plan.home, '.local', 'development-postgres'))) {
    return 'a prior development runtime still owns this folder; stop it or choose a new empty folder.';
  }
  // Runtime secret files may only be ordinary files in this owned folder.
  for (const file of [plan.secrets, plan.devVars, plan.mark]) {
    const item = lstatSync(file, { throwIfNoEntry: false });
    if (item && (!item.isFile() || item.isSymbolicLink())) return 'development runtime files must be owned regular files.';
  }
  return null;
}

function frozenSchema(root) {
  const dir = path.join(root, 'db', 'postgres', 'migrations');
  const frozen = readFrozenMarker(path.join(root, 'db', 'postgres', 'frozen-migrations.sha256'));
  if (frozenMigrationProblems(frozen, { dir }).length || frozen.split('\n').filter(line => line.trim()).length !== readMigrations(dir).length) {
    throw new Error('development startup requires the complete committed frozen migration set.');
  }
  return dir;
}

/** Only the freshly allocated socket and its restricted app login leave this
 * initializer. Callers cannot supply a database, migration directory or port. */
export async function withSampleWorkspace(workspaceId, run) {
  const tools = findPostgres();
  if (tools?.major !== 18) throw new Error('The demo artifact requires PostgreSQL 18.');
  const dir = frozenSchema(path.resolve(import.meta.dirname, '..'));
  return withDisposablePostgres(async dev => {
    applyMigrations(dev, { dir });
    bootstrapWorkspace(dev, { slug: 'demo', workspaceId, dir });
    dev.run('ALTER ROLE noticeos_app LOGIN;\n');
    const address = `postgresql:///${DEV_DATABASE}?user=noticeos_app&host=${encodeURIComponent(dev.socketDir)}&port=5432&sslmode=disable&options=-c%20TimeZone%3DUTC`;
    return run({ address, root: dev.root, developmentProfile: { setting: PROFILE_SETTING, value: DEVELOPMENT } });
  }, { ...tools, ipcs: null, ipcrm: null, segmentsFile: null });
}

/** Hosted mode reopens its own cluster. Standalone removes its data on close. */
export function openDevelopmentStart(plan, { profile = 'standalone', tools = findPostgres() } = {}) {
  const refusal = developmentRefusal(plan);
  if (refusal) throw new Error(refusal);
  const port = plan.port + 2;
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || MANAGED_START_PORTS.includes(port)) {
    throw new Error('the development Postgres port (--port + 2) is invalid or reserved.');
  }
  const dir = frozenSchema(plan.root);
  const hosted = profile === 'hosted';
  // Preparing an owner compares addresses with a collation only 18 has. An older
  // server would start and then refuse that owner, far from the cause.
  if (hosted && tools && tools.major !== 18) {
    throw new PostgresUnavailable(`customer workspaces need PostgreSQL 18, and PATH has ${tools.version}; put PostgreSQL 18's programs first on PATH`);
  }
  const state = path.join(plan.home, '.local');
  const customer = path.join(state, 'customer');
  const clusterRoot = path.join(state, hosted ? 'customer-postgres' : 'development-postgres');
  if (!hosted && (existsSync(customer) || existsSync(path.join(state, 'customer-postgres')))) {
    throw new Error('This folder uses the hosted profile. Start it with --profile hosted.');
  }
  if (hosted && !existsSync(customer) && existsSync(plan.secrets)) {
    throw new Error('Use a new folder for customer workspaces.');
  }
  mkdirSync(plan.home, { recursive: true, mode: 0o700 });
  if (lstatSync(plan.home).isSymbolicLink()) throw new Error('the development folder changed during setup.');
  const reservation = path.join(plan.home, RESERVATION);
  writeFileSync(reservation, String(process.pid), { flag: 'wx', mode: 0o600 });
  let cluster = null;
  let ownsClusterRoot = false;
  let closed = false;
  const close = () => {
    if (closed) return;
    cluster?.close();
    const pidFile = path.join(clusterRoot, 'data', 'postmaster.pid');
    if (ownsClusterRoot && existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, 'utf8').split('\n')[0]);
      try { process.kill(pid, 0); throw new Error('development Postgres is still running; its files were preserved.'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    if (ownsClusterRoot && !hosted) rmSync(clusterRoot, { recursive: true, force: true });
    rmSync(reservation);
    closed = true;
  };
  try {
    writeFileSync(path.join(plan.home, DEVELOPMENT_MARK), MARK, { mode: 0o600 });
    writeFileSync(plan.mark, 'Local runtime files for a development-only NoticeOS instance.\n');
    mkdirSync(path.dirname(clusterRoot), { recursive: true, mode: 0o700 });
    if (lstatSync(path.dirname(clusterRoot)).isSymbolicLink()) throw new Error('development state changed during setup.');
    const held = lstatSync(clusterRoot, { throwIfNoEntry: false });
    // Tool discovery can fail after the private directory was made and
    // before initdb wrote anything. Only that empty state can start afresh.
    const fresh = !held || (hosted && held.isDirectory() && !(held.mode & 0o077) && !existsSync(customer)
      && readdirSync(clusterRoot).length === 0);
    if (hosted && (!fresh || existsSync(customer))) {
      for (const dir of [customer, clusterRoot, path.join(clusterRoot, 'data')]) {
        const stat = lstatSync(dir);
        if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077)) throw new Error('Customer state must use private directories.');
      }
      for (const file of [CLUSTER_MARKER, LOOPBACK_HBA]) {
        if (!lstatSync(path.join(clusterRoot, file)).isFile()) throw new Error('Customer database must use its own files.');
      }
      if (!lstatSync(path.join(customer, 'settings.json')).isFile()) throw new Error('Customer setup did not finish.');
    } else if (!held) mkdirSync(clusterRoot, { mode: 0o700 });
    ownsClusterRoot = true;
    cluster = openThrowaway(clusterRoot, tools, { loopbackPort: port, durable: hosted });
    if (fresh) applyMigrations(cluster, { dir });
    else {
      const status = migrationStatus(cluster, { dir });
      if (status.pending.length || status.problems.length) throw new Error('Customer database schema needs operator maintenance.');
    }
    if (hosted) {
      const address = cluster.applicationLogin().url();
      const grantLogin = role => {
        const password = randomBytes(32).toString('base64url');
        cluster.run(`ALTER ROLE ${role} LOGIN PASSWORD '${scramVerifier(password)}'`);
        appendFileSync(path.join(cluster.root, LOOPBACK_HBA), `host all ${role} 127.0.0.1/32 scram-sha-256\n`);
        const url = new URL(address);
        url.username = role;
        url.password = password;
        return url.href;
      };
      const identityDatabase = grantLogin('noticeos_identity');
      const grantConnectionString = grantLogin('noticeos_service_grant');
      execFileSync(cluster.tools.pgCtl, ['reload', '-D', path.join(cluster.root, 'data')], { stdio: 'pipe' });
      return { cluster, customer, fresh, address, identityDatabase, grantConnectionString, close };
    }
    const workspace = bootstrapWorkspace(cluster, { slug: 'development', displayName: 'Development assets', dir });
    return { address: cluster.applicationLogin().url(), workspaceId: workspace.workspaceId, close };
  } catch (error) {
    close();
    throw error;
  }
}
