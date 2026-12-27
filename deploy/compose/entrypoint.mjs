import { anomalyRefreshArgs } from '../../scripts/anomaly-refresh-args.mjs';
import * as fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ContainerRefusal, developmentDependencies, recordWorkerd } from './development.mjs';
import { collectJobArgs, pastDaysJobArgs } from '../../scripts/signal-collect.mjs';
import { BACKUP_APP_ORIGIN } from '../../scripts/container-backup-profile.mjs';
import { manualLocalJob } from '../../scripts/scheduled-jobs.mjs';
import { recordContainerProfile, runningContainerProfile, selectedCustomerProfile } from './customer-entry.mjs';
import { archiveTransitionArgs } from '../../scripts/customer-archive-transition.mjs';

/** The installation as the host sees it (compose.yaml), shown read-only on the Tower's Settings > Installation. */
export const HOST_FACTS = ['NOTICEOS_HOST_FOLDER', 'NOTICEOS_HOST_TOWER_ADDRESS', 'NOTICEOS_HOST_TOWER_PORT',
  'NOTICEOS_HOST_POSTGRES_PORT', 'NOTICEOS_HOST_LAUNCHER'];
/** The app's home folder, inside the installation's state so it outlives the container. */
export const APP_HOME = '/state/home';
/** How the image installed its packages (Dockerfile). pnpm compares it with the
 * install before it runs anything, and the workspace file's own value is for
 * checkouts that share packages, so every pnpm command in the container needs it. */
export const INSTALL_LAYOUT = 'PNPM_CONFIG_VIRTUAL_STORE_TYPE';

export function containerEnvironment(env = process.env, { fs: io = fs, checkDependencies = developmentDependencies } = {}) {
  const mode = env.NOTICEOS_CONTAINER_MODE ?? 'prepared';
  if (!['prepared', 'development'].includes(mode)) throw new ContainerRefusal('Choose prepared or development container mode.');
  if (mode === 'development') checkDependencies({ fs: io, metadataFile:'/dependency-image.json' });
  const home = '/state';
  for (const dir of [home, '/spokes', '/state/installation', '/state/.local', '/state/.wrangler', '/state/workers/ingest']) {
    const stat = io.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new ContainerRefusal('The prepared installation mount is incomplete.');
  }
  const file = '/state/workers/ingest/.dev.secrets.json';
  const stat = io.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) || stat.size > 16384) throw new ContainerRefusal('Bootstrap secrets must be a private regular file.');
  const bindings = JSON.parse(io.readFileSync(file, 'utf8'));
  const database = new URL(bindings.DATABASE_URL);
  if (!['postgres:', 'postgresql:'].includes(database.protocol) || database.hostname !== 'postgres' || (database.port || '5432') !== '5432' || !database.password) throw new ContainerRefusal('The container needs its declared internal database.');
  // A new installation may have no asset tokens yet (doc 06).
  if (typeof bindings.CREDENTIALS_KEY !== 'string' || !bindings.CREDENTIALS_KEY.trim() ||
    typeof bindings.OPERATOR_TOKEN !== 'string' || !bindings.OPERATOR_TOKEN.trim()) throw new ContainerRefusal('The prepared bootstrap credentials are incomplete.');
  const selected = {};
  for (const key of ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', INSTALL_LAYOUT, ...HOST_FACTS]) if (env[key] !== undefined) selected[key] = env[key];
  if (env.NOTICEOS_CUSTOMER_GOOGLE_SETUP === '1') selected.NOTICEOS_CUSTOMER_GOOGLE_SETUP = '1';
  // The backup worker asks this app by its service name; Vite's host guard refuses names it was not given.
  selected.TOWER_ALLOWED_HOSTS = [env.TOWER_ALLOWED_HOSTS, new URL(BACKUP_APP_ORIGIN).hostname].filter(Boolean).join(',');
  // The standalone runtime serves through Vite; its React transforms need development mode.
  return { ...selected, HOME: APP_HOME, TMPDIR: '/tmp', NODE_ENV: 'development',
    // Docker forwards published ports to the container interface, not its loopback.
    // Host exposure remains controlled by the Compose port binding.
    OS_UP_HOST: '1',
    NOTICEOS_HOME: home, NOTICEOS_INSTALLATION_DIR: '/state/installation',
    NOTICEOS_BACKUP_CLIENT_PROFILE: '/state/backup-client.json',
    NOTICEOS_VITE_CACHE_DIR: '/state/.local/vite-cache', WRANGLER_SEND_METRICS: 'false',
    NOTICEOS_IMMUTABLE_APP: mode === 'development' ? '0' : '1',
    ...(mode === 'development' ? { NOTICEOS_LIVE_SOURCE_ROOT: '/source' } : {}),
    CLOUDFLARE_CF_FETCH_ENABLED: 'false',
    WRANGLER_CACHE_DIR: '/state/.wrangler/cache',
    GIT_TERMINAL_PROMPT: '0' };
}

/** What the container runs: the runner with no job named, or one job beside
 * it (`pnpm os:backup`, `os:run-job`, `os:collect`, `os:capacity`,
 * `os:refresh-anomalies`, `os:refresh-comparison` and `os:mcp` exec it
 * here, and `pnpm os:update` execs `report-delivery` in the app it installed; `pnpm os:setup` runs `setup` in a one-off container and `seed-settings` in the
 * new app), each with the environment the runner itself gets. Null for
 * anything else. */
export function containerCommand(argv, profile = 'standalone') {
  const [job, ...rest] = argv;
  const capacity = job === 'capacity' && (rest.length === 0 || rest.length === 1 && rest[0] === '--json');
  if (job === 'customer-check' && rest.length === 0) return ['deploy/compose/customer-entry.mjs', '--check'];
  if (profile === 'customer') {
    if (job === undefined) return ['deploy/compose/customer-entry.mjs'];
    if (job === 'backup' && rest.length === 0) return ['deploy/compose/customer-entry.mjs', '--backup'];
    if (job === 'collect') { try { return ['deploy/compose/customer-entry.mjs', '--collect', ...pastDaysJobArgs(rest)]; } catch { return null; } }
    return capacity ? ['deploy/compose/customer-entry.mjs', '--capacity', ...rest] : null;
  }
  if (job === undefined) return ['scripts/os-up.mjs'];
  if (job === 'setup' && rest.length === 0) return ['scripts/os-setup-container.mjs'];
  if (job === 'seed-settings' && rest.length === 0) return ['scripts/config-seed.mjs'];
  if (job === 'backup' && rest.length === 0) return ['scripts/os-up.mjs', '--backup'];
  if (job === 'run-job' && rest.length === 1 && /^[0-9*/,\- ]{9,64}$/u.test(rest[0])) return ['scripts/os-up.mjs', '--tick', rest[0]];
  if (job === 'run-job' && rest.length === 2 && rest[0] === '--id' && manualLocalJob(rest[1])) return ['scripts/os-up.mjs', '--run-job', rest[1]];
  if (job === 'collect') { try { return ['scripts/signal-collect.mjs', ...collectJobArgs(rest)]; } catch { return null; } }
  if (capacity) return ['scripts/os-capacity.mjs', ...rest];
  if (job === 'refresh-anomalies') { try { anomalyRefreshArgs(rest); return ['scripts/anomaly-refresh.mjs', ...rest]; } catch { return null; } }
  if (job === 'refresh-comparison' && rest.length === 0) return ['scripts/ga4-comparison-refresh.mjs'];
  if (job === 'customer-archive') { try { archiveTransitionArgs(rest); return ['scripts/customer-archive-transition.mjs', ...rest]; } catch { return null; } }
  if (job === 'mcp' && (rest.length === 0 || rest.length === 2 && rest[0] === '--actor')) return ['scripts/local-mcp.mjs', ...rest];
  if (job === 'report-delivery' && rest.length === 0) return ['scripts/report-delivery.mjs'];
  return null;
}

export async function main(argv = process.argv.slice(2), { environment = containerEnvironment,
  runningProfile = runningContainerProfile, err = process.stderr, out = process.stdout } = {}) {
  // `docker run --rm <image> launcher | sh -s -- setup` installs NoticeOS with Docker alone.
  if (argv.length === 1 && argv[0] === 'launcher') { out.write(fs.readFileSync(new URL('./noticeos', import.meta.url))); return 0; }
  let command = containerCommand(argv);
  if (command === null) { err.write('NoticeOS container refused: run it with no job, or launcher, backup, run-job "<cron>" or run-job --id <job-id>, collect --asset <id> [--families <a,b>], capacity [--json], customer-check, refresh-anomalies --asset <id> [--apply <preview-token>], refresh-comparison, customer-archive --plan or --prepare <workspace UUID> --backup-bytes <bytes>, mcp [--actor <name>], report-delivery, setup or seed-settings.\n'); return 2; }
  let env;
  try {
    env = environment();
    // Fresh setup runs in a one-off container before the application starts.
    const profile = argv.length ? runningProfile() ?? (argv[0] === 'setup' ? selectedCustomerProfile() : null) : selectedCustomerProfile();
    if (profile === null) throw new ContainerRefusal('The running application profile is not recorded yet.');
    if (env.NOTICEOS_CUSTOMER_GOOGLE_SETUP === '1' && profile !== 'customer') {
      throw new ContainerRefusal('Google setup requires the customer runtime.');
    }
    if (argv.length === 0) { recordContainerProfile(profile); recordWorkerd(); }
    command = containerCommand(argv, profile);
    if (!command) { err.write('NoticeOS customer runtime uses the Tower and scoped agent access for supported operations. This standalone job is unavailable.\n'); return 2; }
    // An installation made before the app's home was in the layout gains it here.
    fs.mkdirSync(APP_HOME, { recursive: true, mode: 0o700 });
  }
  catch (error) {
    const reason = error instanceof ContainerRefusal ? error.message : 'prepare its mounted installation and internal service credentials.';
    err.write(`NoticeOS container refused: ${reason}\n`);
    return 1;
  }
  const child = spawn(process.execPath, command, { cwd: '/opt/noticeos', env, stdio: 'inherit' });
  const forward = signal => { if (child.exitCode === null && child.signalCode === null) child.kill(signal); };
  const onTerm = () => forward('SIGTERM');
  const onInt = () => forward('SIGINT');
  process.on('SIGTERM', onTerm); process.on('SIGINT', onInt);
  try {
    return await new Promise(resolve => { child.once('error', () => resolve(1)); child.once('exit', code => resolve(code ?? 1)); });
  } finally { process.off('SIGTERM', onTerm); process.off('SIGINT', onInt); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
