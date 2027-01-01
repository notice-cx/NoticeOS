#!/usr/bin/env node
// Run the installation's Docker Compose stack: status, logs, start, stop, restart, and one-off jobs in the app.
//
// The one-off jobs run inside the app container with the runner's own
// environment (deploy/compose/entrypoint.mjs): one backup, one schedule, one
// asset's collection, the capacity report and the MCP server.
//
//   pnpm os:status      Where the installation is, what runs, its health, the database's migrations, and whether main is ahead.
//   pnpm os:logs        Recent logs; `-- --follow`, `-- --lines N` or `-- <service>` narrow them.
//   pnpm os:start       Start the stack: Postgres, then backup, then the app, each healthy first.
//   pnpm os:stop        Stop the app, then backup, then Postgres.
//   pnpm os:restart     Restart the stack in the same order, waiting for each layer's health.
//   pnpm os:restart:noticeos  Restart only the app, waiting for its health.
//   pnpm os:restart:backup    Restart only the backup worker, waiting for its health.
//   pnpm os:restart:postgres  Restart Postgres, with the app and backup worker stopped until it is healthy again.
//   pnpm os:backup      Run one backup now, inside the app container.
//   pnpm os:run-job -- "<cron>"  Run one allowed local job with `--id <job-id>`, or fire one cron expression now.
//   pnpm os:run-job -- --id <job-id>  Run one allowed local job now through the live scheduler.
//   pnpm os:collect -- --asset <id> [--families <a,b>]  Collect one asset's report families now, with the collector the schedule runs; DataForSEO calls are billed.
//   pnpm os:capacity    The store's size and growth per table; `-- --json` for the raw inventory.
//   pnpm os:refresh-anomalies -- --asset <id> [--apply <preview-token>]  Re-evaluate current count alerts from stored reports, with no provider calls.
//   pnpm os:refresh-comparison  Read every GA4 property's last-week activity comparison now instead of at its next hourly attempt; two Google requests per site.
//   pnpm os:customer-archive -- --plan  Estimate scoped copies of the running standalone installation's historical archive.
//   pnpm os:mcp         The MCP server an agent on this machine starts, over stdio; at a terminal it prints how to connect it.
//   pnpm os:customer-google-setup -- open|close  Temporarily serve the customer Tower on the host’s loopback address for Google sign-in.
//   pnpm os:customer-check  Check the prepared customer configuration in the app container before switching profiles.
//
// The stack is the one `.local/stack.json` (or --config) selects.
import * as fs from 'node:fs';
import { anomalyRefreshArgs } from './anomaly-refresh-args.mjs';
import { DELETED_WORKSPACES, deletedOn, leftOutLine } from './customer-deleted-workspaces.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { imageInstallation } from './image-installation.mjs';
import { ENV_FILE, launcherName, readInstallationEnv } from './installation-layout.mjs';
import { invokedDirectly } from './invoked-directly.mjs';
import { REVISION_LABEL, publishedRevision, repositoryOf } from './published-image.mts';
import { runCommand } from './run-command.mjs';
import { collectJobArgs } from './signal-collect.mjs';
import { stackDatabaseCurrent } from './stack-database.mjs';
import { parseDeclaredHashes, serviceDrift } from './stack-drift.mjs';
import { holdingStackLock, readVersionMove, writeStackFile } from './stack-operation-files.mjs';
import { manualScheduledJob } from './scheduled-jobs.mts';
import { archiveTransitionArgs } from './customer-archive-transition.mjs';

const ACTIONS = ['status', 'start', 'stop', 'restart', 'logs', 'backup', 'run-job', 'collect', 'capacity', 'refresh-anomalies', 'refresh-comparison', 'customer-archive', 'customer-check', 'customer-google-setup', 'mcp'];
const SERVICES = ['postgres', 'backup', 'noticeos'];
/** The commit a development image's checkout was at, with `+edits` when files differed from it. A label of its own: nothing checked those files. */
export const CHECKOUT_LABEL = 'cx.noticeos.built-from';
/** Services an earlier stack ran and this one does not: an installation set up
 * while its tasks were in Dolt keeps that stopped container and its volume,
 * which no command here lists, starts or removes. */
export const RETIRED = ['dolt'];
/** How long a job run inside the app container may take. */
// A tracked-query panel is one call per term per device, so a collection runs for minutes.
const JOB_TIMEOUT_MS = { backup: 3_600_000, 'run-job': 600_000, collect: 1_800_000, capacity: 180_000, 'refresh-anomalies': 180_000,
  'refresh-comparison': 180_000, 'customer-archive': 3_600_000, 'customer-check': 120_000, mcp: Infinity };
const HELP = `Usage: stack-control.mjs status|start|stop|restart [--config /absolute/stack.json]
       stack-control.mjs restart postgres|backup|noticeos
       stack-control.mjs refresh-comparison
       stack-control.mjs customer-archive --plan | --prepare <workspace UUID> --backup-bytes <bytes>
       stack-control.mjs customer-check
       stack-control.mjs customer-google-setup open|close
       stack-control.mjs logs [--follow] [--lines N] [postgres|backup|noticeos]
       stack-control.mjs backup | run-job "<cron>" | capacity [--json] | mcp [--actor <name>]
       stack-control.mjs run-job --id <job-id>
       stack-control.mjs refresh-anomalies --asset <id> [--apply <preview-token>]
       stack-control.mjs collect --asset <id> [--families <a,b>] [--start <YYYY-MM-DD> --end <YYYY-MM-DD>]`;
function refuse(message) { throw new Error(message); }
export function validateSelector(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).sort().join(',') !== 'dockerHost,envFile,files,project') refuse('Invalid stack selector fields.');
  if (typeof value.project !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,62}$/u.test(value.project)) refuse('Invalid stack project.');
  if (!Array.isArray(value.files) || !value.files.length || value.files.length > 8 ||
    value.files.some(file => typeof file !== 'string' || !path.isAbsolute(file) || /[\r\n\0]/u.test(file)) ||
    new Set(value.files).size !== value.files.length) refuse('Compose files must be unique absolute paths.');
  if (typeof value.envFile !== 'string' || !path.isAbsolute(value.envFile) || /[\r\n\0]/u.test(value.envFile)) refuse('The environment file must be an absolute path.');
  let endpoint;
  try { endpoint = new URL(value.dockerHost); } catch { refuse('Docker must use an explicit local Unix socket.'); }
  if (endpoint.protocol !== 'unix:' || endpoint.host || endpoint.search || endpoint.hash ||
    !path.isAbsolute(endpoint.pathname) || endpoint.pathname === '/' || /[\r\n\0]/u.test(value.dockerHost)) refuse('Docker must use an explicit local Unix socket.');
  return { ...value, files: [...value.files] };
}
export function readSelector(file, io = fs) {
  try {
    const own = io.lstatSync(file);
    if (!own.isFile() || own.isSymbolicLink() || own.size > 16384) refuse('Invalid selector file.');
    const value = validateSelector(JSON.parse(io.readFileSync(file, 'utf8')));
    for (const input of [...value.files, value.envFile]) {
      const stat = io.lstatSync(input);
      if (!stat.isFile() || stat.isSymbolicLink()) refuse('Invalid stack input.');
    }
    return value;
  } catch { refuse('Stack selector or declared files are invalid or missing.'); }
}
export function parseServices(stdout, project, { allowPartialApp = false } = {}) {
  if (typeof stdout !== 'string' || stdout.length > 262144) refuse('Stack inventory is invalid.');
  let rows;
  try {
    const raw = stdout.trim();
    rows = raw.startsWith('[') ? JSON.parse(raw) : raw.split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line));
  } catch { refuse('Stack inventory is invalid.'); }
  if (!Array.isArray(rows)) refuse('Stack inventory is invalid.');
  const seen = new Map();
  for (const row of rows) {
    if (row?.Project === project && RETIRED.includes(row.Service)) continue;
    const key = allowPartialApp && row?.Service === 'noticeos' && seen.has('noticeos') ? 'replacement' : row?.Service;
    if (!row || row.Project !== project || !SERVICES.includes(row.Service) || seen.has(key) ||
      typeof row.ID !== 'string' || !/^[a-f0-9]{12,64}$/u.test(row.ID) || row.OneOff === true) refuse('Stack contains an unexpected or mismatched service.');
    seen.set(key, { id: row.ID, state: ['running','exited','created','restarting','paused','dead','removing'].includes(row.State) ? row.State : 'unknown',
      health: ['healthy','unhealthy','starting'].includes(row.Health) ? row.Health : null });
  }
  if (!seen.has('postgres') || (!allowPartialApp && !seen.has('noticeos'))) refuse('Stack is missing a required existing service.');
  return seen;
}
/**
 * Which of `names` did not become healthy, what each is doing, and where to
 * look. When the app is one, the database's migration state is named too: an
 * app whose database lacks this code's migrations refuses to start.
 */
export async function notHealthy(names, inventory, database) {
  let rows = null;
  try { rows = await inventory(); } catch { /* the sentence below still names the step */ }
  const failed = names.filter(name => !rows || rows.get(name)?.health !== 'healthy');
  const shown = (failed.length ? failed : names).map(name => {
    const row = rows?.get(name);
    return row ? `${name} (${row.state}${row.health ? ', ' + row.health : ''})` : name;
  });
  const lines = [`${shown.join(', ')} did not become healthy; nothing after it was started. pnpm os:logs -- ${(failed[0] ?? names[0])} shows why.`];
  if ((failed.length ? failed : names).includes('noticeos')) {
    const current = await database().catch(() => null);
    if (current && !current.ok) lines.push(`The database: ${current.line}`);
  }
  return lines.join('\n');
}

/** The action's own arguments, checked before Docker is asked anything. */
export function actionArgs(action, args) {
  if (action === 'logs') {
    const parsed = { follow: false, lines: 200, service: null };
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (['--follow', '-f'].includes(arg) && !parsed.follow) parsed.follow = true;
      else if (arg === '--lines' && /^[1-9][0-9]{0,4}$/u.test(args[i + 1] ?? '')) parsed.lines = Number(args[++i]);
      else if (SERVICES.includes(arg) && parsed.service === null) parsed.service = arg;
      else refuse(HELP);
    }
    return parsed;
  }
  if (action === 'run-job') {
    if (args.length === 2 && args[0] === '--id' && manualScheduledJob(args[1])) return { job: ['run-job', ...args] };
    if (args.length !== 1 || !/^[0-9*/,\- ]{9,64}$/u.test(args[0])) refuse('Name one allowed local job: pnpm os:run-job -- --id panel-refresh; or one cron expression: pnpm os:run-job -- "0 6 * * *"');
    return { job: ['run-job', args[0]] };
  }
  if (action === 'collect') return { job: ['collect', ...collectJobArgs(args)] };
  if (action === 'refresh-anomalies') { anomalyRefreshArgs(args); return { job: ['refresh-anomalies', ...args] }; }
  if (action === 'customer-archive') { archiveTransitionArgs(args); return { job: ['customer-archive', ...args] }; }
  if (action === 'customer-google-setup') {
    if (args.length !== 1 || !['open', 'close'].includes(args[0])) refuse(HELP);
    return { googleSetup: args[0] };
  }
  if (action === 'capacity') {
    if (args.length > 1 || args.length === 1 && args[0] !== '--json') refuse(HELP);
    return { job: ['capacity', ...args] };
  }
  if (action === 'mcp') {
    if (!(args.length === 0 || args.length === 2 && args[0] === '--actor')) refuse('Name the agent, if at all, as: pnpm os:mcp -- --actor <name>');
    return { job: ['mcp', ...args] };
  }
  if (action === 'restart' && args.length === 1 && SERVICES.includes(args[0])) return { service: args[0] };
  if (args.length) refuse(HELP);
  if (['refresh-comparison', 'customer-check'].includes(action)) return { job: [action] };
  return action === 'backup' ? { job: ['backup'] } : {};
}

const SETUP_ENV = Object.freeze({ NOTICEOS_CUSTOMER_GOOGLE_SETUP: '1', NOTICEOS_TOWER_BIND: '127.0.0.1' });
const NORMAL_ENV = Object.freeze({ NOTICEOS_CUSTOMER_GOOGLE_SETUP: '0' });
// Starts the containers that exist and waits for their health. `start --wait`
// would need a newer Compose than the one the app's image carries.
const START_EXISTING = ['up', '--detach', '--no-deps', '--no-recreate', '--no-build', '--pull', 'never', '--wait', '--wait-timeout', '90'];
const APP_REPLACE = ['up', '--detach', '--no-deps', '--no-build', '--pull', 'never', '--force-recreate', '--wait', '--wait-timeout', '90', 'noticeos'];

function googleSetupRecovery(selectorFile) {
  const file = path.join(path.dirname(selectorFile), 'stack-deploy', 'google-setup-recovery.json');
  return {
    read() {
      try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > 4096) throw new Error();
        return JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        refuse('The private Google setup recovery record cannot be read.');
      }
    },
    save(record) { writeStackFile(file, JSON.stringify(record)); },
    clear() { fs.rmSync(file, { force: true }); },
  };
}

const siblingIds = rows => ['postgres', 'backup'].flatMap(name => rows.has(name) ? [rows.get(name).id] : []);
const sameIds = (left, right) => JSON.stringify(left) === JSON.stringify(right);

async function customerGoogleSetup(action, { original, inventory, call, docker, out, signal, recovery }) {
  const opening = action === 'open';
  const app = original.get('noticeos');
  if (opening && original.has('replacement')) refuse('Google setup was interrupted. Run pnpm os:customer-google-setup -- close before opening it again.');
  if (opening && (app?.state !== 'running' || app.health !== 'healthy')) refuse('Start the customer Tower before opening Google setup.');

  const declared = async (env, label) => parseDeclaredHashes(await call(
    ['config', '--hash', 'noticeos'], label, 20000, env)).get('noticeos');
  const normal = await declared(NORMAL_ENV, 'Normal Tower validation');
  const setup = await declared(SETUP_ENV, 'Google setup validation');
  const raw = await call(['config', '--format', 'json'], 'Google setup port validation', 20000, SETUP_ENV);
  let declaration;
  try { declaration = JSON.parse(raw).services.noticeos; } catch { refuse('Google setup could not read the app declaration.'); }
  const ports = Array.isArray(declaration?.ports) ? declaration.ports : [];
  const [port] = ports;
  const published = String(port?.published ?? '');
  if (!normal || !setup || normal === setup || declaration?.environment?.NOTICEOS_CUSTOMER_GOOGLE_SETUP !== '1'
    || declaration.network_mode || declaration.build || ports.length !== 1 || port?.host_ip !== '127.0.0.1'
    || port.target !== 5173 || port.protocol !== 'tcp' || !/^\d{4,5}$/u.test(published)
    || Number(published) < 1024 || Number(published) > 65535
    || declaration.environment.NOTICEOS_HOST_TOWER_PORT !== published
    || declaration.environment.NOTICEOS_HOST_TOWER_ADDRESS !== '127.0.0.1'
    || typeof declaration.image !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_./:@-]{0,511}$/u.test(declaration.image)) {
    refuse('Google setup needs the current app declaration and one loopback-only Tower port.');
  }
  const declaredImage = async () => (await docker(
    ['image', 'inspect', '--format', '{{.Id}}', declaration.image], 'Declared app image inspection')).trim();
  const image = await declaredImage();
  if (!/^sha256:[a-f0-9]{64}$/u.test(image)) refuse('The saved Tower image is unavailable.');
  const inspect = async id => {
    const raw = await docker(['inspect', '--format',
      '{{.Image}} {{index .Config.Labels "com.docker.compose.config-hash"}}', id], 'Running app declaration inspection');
    const [runningImage, hash, extra] = raw.trim().split(' ');
    if (runningImage !== image || extra !== undefined || ![normal, setup].includes(hash)) {
      refuse('The running app and saved settings differ. Use the current app image and restore the original Tower settings before retrying.');
    }
    return hash;
  };
  const verified = { normal, setup, image, siblings: siblingIds(original) };
  const known = recovery?.read();
  if (known) {
    const { previousApp, ...scope } = known;
    if (!/^[a-f0-9]{12,64}$/u.test(previousApp ?? '') || JSON.stringify(scope) !== JSON.stringify(verified)) {
      refuse('The saved settings or supporting containers changed during Google setup. Restore the recorded installation before retrying.');
    }
  }
  const latest = await inventory();
  if (!sameIds([...latest.values()].map(row => row.id).sort(), [...original.values()].map(row => row.id).sort())) {
    refuse('Stack containers changed before Google setup. Retry the command.');
  }

  async function removeUnstartedReplacement(rows, previousApp) {
    if (!rows.has('replacement')) return rows.get('noticeos');
    const pair = [rows.get('noticeos'), rows.get('replacement')];
    const prior = pair.find(row => row.id === previousApp);
    const staged = pair.find(row => row.id !== previousApp);
    // Compose can create the replacement before stopping the original. Keep
    // the original and remove only that exact, unstarted replacement.
    if (!prior || !staged || staged.state !== 'created' || await inspect(prior.id) === await inspect(staged.id)) {
      refuse('Two app containers remain and their recovery is ambiguous. Inspect the recorded installation before retrying.');
    }
    await docker(['container', 'rm', staged.id], 'Unstarted Tower replacement cleanup');
    const after = await inventory();
    if (after.has('replacement') || after.get('noticeos')?.id !== prior.id || !sameIds(siblingIds(after), verified.siblings)) {
      refuse('The app changed during recovery. Inspect the installation before retrying.');
    }
    return after.get('noticeos');
  }

  const active = await removeUnstartedReplacement(latest, known?.previousApp);
  const current = active ? await inspect(active.id) : null;
  const closeMessage = 'Google setup is closed. Use the usual Tower address.';
  if (!opening && current === normal && active.health === 'healthy') {
    recovery?.clear();
    out.write(closeMessage + '\n');
    return;
  }
  if (!opening && !known && current !== setup) {
    refuse(active ? 'Google setup is closed. Use pnpm os:start to start the usual Tower.'
      : 'The app container is missing and there is no Google setup recovery record. Restore the application from the installation’s verified release.');
  }
  if (opening && current !== setup) {
    // Check the running and selected profiles before recreating its container.
    await call(['exec', '-T', 'noticeos', 'node', '--input-type=module', '--eval',
      "import { runningContainerProfile, selectedCustomerProfile } from './deploy/compose/customer-entry.mjs'; process.exitCode = runningContainerProfile() === 'customer' && selectedCustomerProfile() === 'customer' ? 0 : 1;"],
    'Customer profile check', 20000);
  }
  const verifyHealthy = async expected => {
    const after = await inventory();
    const updated = after.get('noticeos');
    if (!updated || after.has('replacement') || updated.health !== 'healthy' || await inspect(updated.id) !== expected
      || !sameIds(siblingIds(after), verified.siblings)) {
      refuse('The installation did not return with the expected app and supporting containers.');
    }
  };
  const replace = async (env, expected) => {
    await call(APP_REPLACE, 'Tower restart', 130000, env);
    await verifyHealthy(expected);
  };
  const restoreNormal = async app => {
    if (app && await inspect(app.id) === normal) {
      if (app.health === 'healthy') return;
      if (app.state === 'running') await call(['restart', '--no-deps', 'noticeos'], 'Restarting the usual Tower', 130000, NORMAL_ENV);
      await call([...START_EXISTING, 'noticeos'], 'Starting the usual Tower', 130000, NORMAL_ENV);
      await verifyHealthy(normal);
      return;
    }
    if (app) recovery?.save({ ...verified, previousApp: app.id });
    await replace(NORMAL_ENV, normal);
  };
  if (opening && current !== setup) {
    if (signal?.aborted) refuse('Google setup was canceled before the Tower restarted.');
    recovery?.save({ ...verified, previousApp: active.id });
    out.write('Opening Google setup. The usual Tower address will be unavailable on other devices.\n');
    try {
      await replace(SETUP_ENV, setup);
      if (signal?.aborted) throw new Error();
    } catch (error) {
      if (error.uncertain) refuse('The Tower restart did not finish. Once Docker responds, run pnpm os:customer-google-setup -- close.');
      try {
        const after = await inventory();
        if (!sameIds(siblingIds(after), verified.siblings)
          || await declared(NORMAL_ENV, 'Normal Tower recovery validation') !== normal || await declaredImage() !== image) throw new Error();
        await restoreNormal(await removeUnstartedReplacement(after, active.id));
        recovery?.clear();
      } catch {
        refuse('Google setup did not open and the usual Tower did not come back. Run pnpm os:customer-google-setup -- close to restore it.');
      }
      refuse('Google setup did not open. The usual Tower address is available again.');
    }
  } else if (!opening) {
    await restoreNormal(active);
    recovery?.clear();
  }
  if (opening) {
    out.write(`Sign in at http://127.0.0.1:${published}/integrations on this Mac. Run pnpm os:customer-google-setup -- close when finished.\n`);
  } else out.write(closeMessage + '\n');
}

export async function stackControl(action, input, { run = runCommand, out = process.stdout, env = process.env, args = [],
  root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), database = stackDatabaseCurrent, drift = serviceDrift,
  published = publishedRevision, signal, recovery, io = fs } = {}) {
  if (!ACTIONS.includes(action)) refuse(HELP);
  const own = actionArgs(action, args);
  const selector = validateSelector(input);
  const prefix = ['--host', selector.dockerHost, 'compose', '--project-name', selector.project,
    ...selector.files.flatMap(file => ['-f', file]), '--env-file', selector.envFile];
  const ownEnv = Object.fromEntries(['PATH','HOME','DOCKER_CONFIG','XDG_CONFIG_HOME'].filter(key => env[key] !== undefined).map(key => [key, env[key]]));
  const call = async (args, label, timeoutMs, overrides) => {
    let result;
    try { result = await run('docker', [...prefix, ...args], { env: { ...ownEnv, ...overrides }, timeoutMs }); }
    catch { throw Object.assign(new Error(`${label} did not complete; stack state may have changed.`), { uncertain: true }); }
    if (result.code !== 0) {
      throw Object.assign(new Error(`${label} failed; no later stack steps ran.`), { uncertain: result.timedOut === true });
    }
    return result.stdout;
  };
  // Logs and jobs write straight to this terminal; nothing is collected here.
  const attached = async (args, label, timeoutMs) => {
    let result;
    try { result = await run('docker', [...prefix, ...args], { env: ownEnv, timeoutMs, inherit: true }); }
    catch { refuse(`${label} did not complete.`); }
    if (result.code !== 0) refuse(`${label} failed (exit ${result.code}).`);
  };
  const inventory = () => call(['ps','--all','--format','json'], 'Stack inspection', 20000)
    .then(text => parseServices(text, selector.project, { allowPartialApp: Boolean(own.googleSetup) }));
  const original = await inventory();
  if (own.googleSetup) {
    const docker = async (args, label) => {
      const result = await run('docker', ['--host', selector.dockerHost, ...args], { env: ownEnv, timeoutMs: 20000 });
      if (result.code !== 0) refuse(`${label} failed.`);
      return result.stdout;
    };
    return customerGoogleSetup(own.googleSetup, { original, inventory, call, docker, out, signal, recovery });
  }
  if (action === 'logs') {
    await attached(['logs', '--tail', String(own.lines), ...(own.follow ? ['--follow'] : []), ...(own.service ? [own.service] : [])], 'Reading the logs', own.follow ? Infinity : 60000);
    return;
  }
  if (own.job) {
    const app = original.get('noticeos');
    if (app.state !== 'running') refuse('The app is not running; start it first: pnpm os:start');
    await attached(['exec', '-T', 'noticeos', 'node', 'deploy/compose/entrypoint.mjs', ...own.job], `The ${action} job`, action === 'run-job' && own.job[1] === '--id' ? 1_260_000 : JOB_TIMEOUT_MS[action]);
    return;
  }
  if (action === 'status') {
    out.write(path.basename(selector.envFile) === ENV_FILE ? `installation: ${path.dirname(selector.envFile)}\n`
      : `installation: legacy, its settings in ${selector.envFile}; pnpm os:convert-legacy moves it into one folder\n`);
    for (const service of SERVICES.filter(name => original.has(name))) {
      const row = original.get(service); out.write(`${service}: ${row.state}${row.health ? ', ' + row.health : ''}\n`);
    }
    const current = await database(selector, { root, run, env });
    out.write(`database: ${current.ok ? 'has every migration this code carries' : current.line}\n`);
    const left = leftOut(selector.envFile, io);
    if (left) out.write(`customers: ${leftOutLine(left, { backup: left.backupClient && original.has('backup') })}\n`);
    const pending = await drift(selector, { run, env }).catch(() => null);
    if (pending?.changed.length) out.write(`settings: ${pending.changed.join(', ')} ${pending.changed.length === 1 ? 'does' : 'do'} not run as installation.env declares; pnpm os:apply shows the change\n`);
    const labelsOf = async service => {
      const inspected = await run('docker', ['--host',selector.dockerHost,'inspect','--format','{{json .Config.Labels}}',original.get(service).id], { env: ownEnv, timeoutMs: 20000 });
      if (inspected.code !== 0) refuse('Application revision inspection failed.');
      const labels = JSON.parse(inspected.stdout);
      if (labels?.['com.docker.compose.project'] !== selector.project || labels?.['com.docker.compose.service'] !== service) refuse('Application revision identity changed.');
      return labels;
    };
    // The app and the backup worker run separate images, and most commands move only the app's.
    const backupSource = async (app, remedy = '') => {
      if (!original.has('backup')) return;
      const labels = await labelsOf('backup').catch(() => ({}));
      const [, commit, edits] = /^([a-f0-9]{40}|[a-f0-9]{64})(\+edits)?$/u.exec(labels[CHECKOUT_LABEL] ?? labels[REVISION_LABEL] ?? '') ?? [];
      out.write(`backup source: ${commit ? commit + (edits ? ' with uncommitted edits' : '') : 'unknown (image predates revision labels)'}`
        + `${commit && app && commit !== app ? `; it differs from the app's${remedy}` : ''}\n`);
    };
    let running = null; let main = null;
    try {
      const labels = await labelsOf('noticeos');
      const development = labels['cx.noticeos.runtime'] === 'development';
      const revision = labels['org.opencontainers.image.revision'];
      if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(revision ?? '')) running = revision;
      if (development) {
        if (labels['cx.noticeos.checkout'] !== root) refuse('Run status from the development checkout.');
        const head = await run('git', ['rev-parse','--verify','HEAD^{commit}'], { cwd:root,env:ownEnv,timeoutMs:20000 });
        const commit = head.stdout?.trim();
        if (head.code !== 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(commit ?? '')) refuse('Development source inspection failed.');
        out.write(`mode: development (mounted checkout)\napp source: ${commit}\n`);
        await backupSource(commit, '; pnpm os:dev -- --backup moves it to this checkout');
        out.write('update: live source; pnpm os:prod returns to the image\n');
        return;
      }
      // From its image, an installation's main is the newest published one; from a checkout, the checkout's.
      const installed = imageInstallation(env);
      if (installed) main = await published({ repository: repositoryOf(launcherName(installed.dir)) });
      else {
        const source = await run('git', ['rev-parse','--verify','main^{commit}'], { cwd: root, env: ownEnv, timeoutMs: 20000 });
        if (source.code === 0 && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(source.stdout.trim())) main = source.stdout.trim();
      }
    } catch { refuse('Application revision inspection failed; raw output is withheld.'); }
    out.write(`app source: ${running ?? 'unknown (image predates revision labels)'}\n`);
    await backupSource(running);
    out.write(`main: ${main ?? 'unavailable'}\n`);
    out.write(`update: ${!running || !main ? 'unknown' : running === main ? 'current' : 'main differs; pnpm os:update moves the app to it'}\n`);
    return;
  }
  const backup = original.has('backup') ? ['backup'] : [];
  const wait = services => [...START_EXISTING, ...services];
  const one = own.service ?? null;
  if (one === 'backup' && !backup.length) refuse('This installation runs no backup worker.');
  // Postgres restarts with the app and backup worker stopped, as in the whole
  // stack's restart: neither loses its connections in the middle of work.
  const steps = action === 'stop' ? [['stop','noticeos'], ...(backup.length ? [['stop',...backup]] : []), ['stop','postgres']] :
    action === 'start' ? [wait(['postgres']), ...(backup.length ? [wait(backup)] : []), wait(['noticeos'])] :
    one === 'noticeos' || one === 'backup' ? [['restart','--no-deps',one], wait([one])] :
    one ? [['stop','noticeos',...backup], ['restart','--no-deps',one], wait([one]), ...(backup.length ? [wait(backup)] : []), wait(['noticeos'])] :
    [['stop','noticeos',...backup], ['restart','--no-deps','postgres'], wait(['postgres']),
      ...(backup.length ? [['restart','--no-deps',...backup],wait(backup)] : []), ['restart','--no-deps','noticeos'],wait(['noticeos'])];
  for (const step of steps) {
    const current = await inventory();
    if (current.size !== original.size || [...original].some(([service, row]) => current.get(service)?.id !== row.id)) refuse('Stack containers changed; no next step ran.');
    const names = step.filter(word => SERVICES.includes(word));
    const verb = step[0] === 'up' ? 'start' : step[0];
    out.write(`${verb} ${names.join(', ')}\n`);
    try {
      await call(step, `Stack ${verb}`, 130000);
    } catch (error) {
      if (!step.includes('--wait')) throw error;
      refuse(await notHealthy(names, inventory, () => database(selector, { root, run, env })));
    }
  }
  out.write(one ? `${one} restart complete.\n` : `Stack ${action} complete.\n`);
}
/** Shell-safe as printed: a word with nothing a shell would read is left bare. */
const shellWord = word => /^[A-Za-z0-9_./:=@%+-]+$/u.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
/** The deleted workspace that a customer server's settings file still names, or null. */
function leftOut(envFile, io) {
  try {
    const state = readInstallationEnv(envFile, io).NOTICEOS_STATE_DIR;
    const { workspaceId } = JSON.parse(io.readFileSync(path.join(state, 'installation/customer-runtime.json'), 'utf8')).workspaces[0];
    const day = deletedOn(path.join(state, '.local/compose-customer', DELETED_WORKSPACES), workspaceId, io);
    // The app makes no backups without this file, whatever the worker's container does.
    return day && { workspaceId, day, backupClient: io.existsSync(path.join(state, 'backup-client.json')) };
  } catch { return null; }
}
/** Where installation.env publishes the Tower, or why that cannot be read. */
function towerAddress(envFile, io) {
  if (path.basename(envFile) !== ENV_FILE) return { reason: `the settings are in ${envFile}, not an ${ENV_FILE}; pnpm os:convert-legacy moves them` };
  try {
    const values = readInstallationEnv(envFile, io);
    return { address: values.NOTICEOS_TOWER_BIND ?? '127.0.0.1', port: values.NOTICEOS_TOWER_PORT };
  } catch (error) { return { reason: error.message.replace(/\.$/u, '') }; }
}
/** `codex mcp add` takes no header, so naming Codex needs a line in its own settings. */
const CONNECT_GUIDE = 'https://docs.notice.cx/guides/connect-an-agent';
/** What a person who runs the MCP server at a terminal reads instead of a server waiting for an agent's
 * messages: the Tower's own MCP address, else this command and why. Registered for the user, so every
 * repository on this machine sees the tools. */
export function mcpConnectHelp(args, selectorFile = null, tower = null) {
  const said = 'pnpm os:mcp is the MCP server an agent starts itself, so at a terminal it does not run.\n';
  const actor = args.length ? args[1] : 'claude';
  if (tower?.address && /^\d+$/u.test(tower.port ?? '')) {
    // A Tower on every interface answers on this machine's loopback too.
    const host = tower.address === '0.0.0.0' || /^127\./u.test(tower.address) ? '127.0.0.1' : tower.address;
    return said + `The Tower serves the same tools; connect it for every repository:\n`
      + `  claude mcp add --scope user --transport http notice http://${host}:${tower.port}/api/mcp`
      + ` --header ${shellWord(`X-NoticeOS-Actor: ${actor}`)}\n`
      + `  codex mcp add notice --url http://${host}:${tower.port}/api/mcp\n`
      + `To record Codex's journey edits under its own name, add the header line shown in ${CONNECT_GUIDE}\n`;
  }
  const why = tower?.reason ? `Where the Tower listens is unknown (${tower.reason}), so connect this command instead`
    : 'Connect it for every repository';
  const command = ['node', fileURLToPath(import.meta.url), 'mcp', '--actor', actor,
    ...(selectorFile ? ['--config', selectorFile] : [])].map(shellWord).join(' ');
  return said + `${why}:\n  claude mcp add --scope user notice -- ${command}\n`;
}
export async function main(argv = process.argv.slice(2), { out = process.stdout, err = process.stderr, interactive = process.stdin.isTTY === true,
  ...options } = {}) {
  if (argv.length === 1 && ['--help','-h'].includes(argv[0])) { out.write(HELP + '\n'); return 0; }
  let file;
  try {
    const action = argv[0]; const args = argv.slice(1).filter(word => word !== '--');
    if (!ACTIONS.includes(action)) refuse(HELP);
    const at = args.indexOf('--config');
    if (at !== -1 && !path.isAbsolute(args[at + 1] ?? '')) refuse(HELP);
    file = at === -1 ? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.local/stack.json') : args[at + 1];
    const own = at === -1 ? args : [...args.slice(0, at), ...args.slice(at + 2)];
    actionArgs(action, own);
    const selector = readSelector(file, options.io);
    // An agent starts the server and talks to it over a pipe; a terminal would only wait.
    if (action === 'mcp' && interactive) { out.write(mcpConnectHelp(own, at === -1 ? null : file, towerAddress(selector.envFile, options.io))); return 0; }
    const control = (signal, recovery) => stackControl(action, selector, { ...options, out, args: own, signal, recovery });
    if (action === 'customer-google-setup') {
      const interrupted = new AbortController();
      const cancel = () => interrupted.abort();
      const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
      for (const signal of signals) process.on(signal, cancel);
      try { await holdingStackLock(file, action, () => control(interrupted.signal, googleSetupRecovery(file)), { repeatable: true }); }
      finally { for (const signal of signals) process.off(signal, cancel); }
    } else await control();
    return 0;
  } catch (error) {
    err.write(`${error.message}\n${unfinishedMove(file)}`);
    return 1;
  }
}
/** What a cut-off update or rollback means for a command that failed beside it. */
function unfinishedMove(file) {
  let move = null;
  try { move = file && readVersionMove(file); } catch { /* the update itself says what is wrong with its record */ }
  return move ? `An earlier ${move.verb} has not finished. If none is running, pnpm os:update or pnpm os:rollback puts the installation back.\n` : '';
}
if (invokedDirectly(process.argv[1], import.meta.url)) process.exitCode = await main();
