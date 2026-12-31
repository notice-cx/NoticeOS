#!/usr/bin/env node
// Set up a new Notice installation on this Docker host and start it.
//
//   pnpm os:setup                          ~/notice, the Tower on http://127.0.0.1:5173/
//   pnpm os:setup -- --dir <folder>        the installation somewhere else
//   pnpm os:setup -- --offsite <folder>    hand finished backups to a folder a sync client carries off the machine
//   pnpm os:setup -- --tower-port <n>      the Tower on another port
//   pnpm os:setup -- --build               build main's image here instead of fetching the published one
//   pnpm os:setup -- --image <id>          use an image already on this machine
//   pnpm os:setup -- --without-backup      no backup worker
//
// It needs Docker, Node and pnpm, nothing else: the steps that need psql run
// inside a one-off app container (scripts/os-setup-container.mjs).
// With no checkout at all, the launcher deploy/compose/noticeos runs it from
// the published image, which becomes the app's image; the folder then keeps
// its own copy of the stack definition, its selector and the launcher.
// In order: it checks that the folder, the Compose project and its volumes
// are all new; fetches main's published app image, checked against this
// checkout's source, or builds it when none is published; writes the installation folder
// (scripts/installation-layout.mjs) with new secrets; starts Postgres;
// applies the frozen schema and one workspace and adds the System asset;
// starts the app and the backup worker; loads the default settings; and
// writes `.local/stack.json`, after which every `pnpm os:*` command acts on
// it. Its tasks live in Ntasks, connected later under Settings > Task
// projects; setup takes no Ntasks address or credential.
//
// This is the fresh-install exception (AGENTS.md): nothing here touches an
// existing installation, database or volume. A failed step stops, names
// what was made, and leaves it for inspection.

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { dockerPortFree, imageInstallation } from './image-installation.mjs';
import { copyStack, installationChoices, installationPaths, installationSelector, renderInstallationEnv, DEFAULT_FOLDER, DEFAULTS, EARLIER_FOLDER, EARLIER_LAUNCHER, ENV_FILE, LAUNCHER, LAUNCHER_SOURCE, STACK_DIR, statusCommand } from './installation-layout.mjs';
import { invokedDirectly } from './invoked-directly.mjs';
import { localDockerEndpoint } from './postgres-compose.mjs';
import { writeSecrets } from './postgres-secrets.mjs';
import { runCommand } from './run-command.mjs';
import { recordApplied } from './stack-apply.mjs';
import { composePrefix } from './stack-database.mjs';
import { mainImage } from './stack-deploy.mjs';
import { frozenBaseline } from './start-postgres.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_SELECTOR = path.join(ROOT, '.local', 'stack.json');
export const USAGE = `usage: pnpm os:setup [-- --dir <folder>] [--offsite <folder>] [--tower-port <n>]
                      [--project <name>] [--build | --image <id>] [--without-backup] [--config <stack.json>]`;

/** Restarts after which a service counts as crashing. One that is only slow to start has none. */
const CRASH_RESTARTS = 3;
const CRASH_CHECK_MS = 3000;
const SERVICE_NAMES = { noticeos: 'the app', backup: 'the backup worker', postgres: 'Postgres' };

/** Ports that no browser opens, whatever answers there: https://fetch.spec.whatwg.org/#port-blocking */
const BROWSER_BLOCKED = new Set([0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104,
  109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548,
  554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667,
  6668, 6669, 6679, 6697, 10080]);

class SetupRefused extends Error {}
const refuse = (line) => { throw new SetupRefused(line); };
const ownEnv = (env) => Object.fromEntries(['PATH', 'HOME', 'DOCKER_CONFIG', 'XDG_CONFIG_HOME', 'TMPDIR', 'LANG']
  .filter((key) => env[key] !== undefined).map((key) => [key, env[key]]));

export function parseOptions(argv) {
  const { values } = parseArgs({
    args: argv.filter((arg) => arg !== '--'),
    options: {
      dir: { type: 'string' }, offsite: { type: 'string' }, 'tower-port': { type: 'string' }, project: { type: 'string' },
      image: { type: 'string' }, build: { type: 'boolean' }, 'without-backup': { type: 'boolean' }, config: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    },
    strict: true,
  });
  const absolute = (value, name) => {
    if (value === undefined) return undefined;
    const resolved = path.resolve(value.replace(/^~(?=$|\/)/u, os.homedir()));
    if (name === '--config' && !path.isAbsolute(value)) refuse(`${name} names an absolute file.`);
    return resolved;
  };
  if (values.build && values.image !== undefined) refuse('--build or --image, not both.');
  const towerPort = values['tower-port'] === undefined ? null : Number(values['tower-port']);
  if (BROWSER_BLOCKED.has(towerPort)) refuse(`browsers refuse to open port ${towerPort}; choose another, such as 6100.`);
  return {
    help: values.help === true,
    dir: absolute(values.dir) ?? path.join(os.homedir(), DEFAULT_FOLDER),
    // The folder setup used before: with none named, an installation there stops setup.
    earlier: values.dir === undefined ? path.join(os.homedir(), EARLIER_FOLDER) : null,
    offsite: absolute(values.offsite) ?? null,
    towerPort,
    project: values.project ?? DEFAULTS.project,
    image: values.image ?? null,
    build: values.build === true,
    backup: values['without-backup'] !== true,
    selectorFile: absolute(values.config, '--config') ?? DEFAULT_SELECTOR,
  };
}

/** Whether nothing on this machine listens on 127.0.0.1:`port`. */
export function portFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

/** The first free port from `start`, or the chosen one if it is free. */
async function freePort(start, { chosen = false, free = portFree, taken = new Set() } = {}) {
  for (let port = start; port < start + 50 && port <= 65535; port++) {
    if (!taken.has(port) && await free(port)) return port;
    if (chosen) refuse(`port ${port} is in use; choose another.`);
  }
  refuse(`no free port near ${start}.`);
}

/** The folder must be new, or empty, and not inside this checkout. */
export function folderRefusal(dir, root = ROOT, io = fs) {
  const inside = path.relative(root, dir);
  if (!inside.startsWith('..') && !path.isAbsolute(inside)) return `${dir} is inside this checkout; choose a folder of its own with --dir.`;
  const stat = io.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isDirectory() || stat.isSymbolicLink()) return `${dir} is not a folder of its own.`;
  // On a Mac, a clone in ~/Notice is also ~/notice.
  if (io.lstatSync(path.join(dir, LAUNCHER_SOURCE), { throwIfNoEntry: false })) return `${dir} holds a clone of Notice's source; name another folder for the installation with --dir, such as --dir ${dir}-data.`;
  if (io.readdirSync(dir).length > 0) return `${dir} is not empty; setup makes a new installation in a new or empty folder.`;
  return null;
}

/**
 * Write the installation folder: the layout, new secrets, the app's state and
 * installation.env; for an installation that runs from its image, also the
 * stack definition and the launcher, copied from `root`. `launcher` is the
 * launcher's name there.
 */
export function writeInstallation(choices, { backup, offsite, root = ROOT, random = randomBytes, launcher = null } = {}) {
  const paths = installationPaths(choices.dir);
  const dir = (folder) => fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = (where, text) => fs.writeFileSync(where, text, { flag: 'wx', mode: 0o600 });
  const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
  dir(choices.dir);
  writeSecrets(paths.postgresSecrets, { port: choices.postgresPort });
  const internal = (name) => {
    const url = new URL(fs.readFileSync(path.join(paths.postgresSecrets, name), 'utf8').trim());
    url.hostname = 'postgres';
    url.port = '5432';
    return url.href;
  };
  for (const folder of ['installation', '.local', '.wrangler', 'workers/ingest', 'home']) dir(path.join(paths.state, folder));
  file(path.join(paths.state, 'workers', 'ingest', '.dev.secrets.json'), json({
    CREDENTIALS_KEY: random(32).toString('base64'),
    OPERATOR_TOKEN: random(32).toString('base64url'),
    DATABASE_URL: internal('database.url'),
  }));
  dir(choices.spokes ?? paths.spokes);
  if (backup) {
    for (const folder of [paths.backupProfile, paths.backupStaging, paths.backupTransport, choices.backupAssets ?? paths.backupAssets]) dir(folder);
    if (!offsite) dir(paths.backupOffsite);
    file(path.join(paths.backupProfile, 'profile.json'), json({ format: 'noticeos-backup-worker-v1', retentionDays: 30 }));
    file(path.join(paths.state, 'backup-client.json'), json({ format: 'noticeos-backup-client-v1', transportDir: '/backup-transport' }));
    if (offsite) {
      const defaults = JSON.parse(fs.readFileSync(path.join(root, 'config', 'host-backup.json'), 'utf8'));
      file(path.join(paths.backupProfile, 'host-backup.json'), json({ ...defaults, offsiteBackupDir: '/backup-offsite/backups' }));
    }
  }
  if (launcher) {
    copyStack(root, path.join(choices.dir, STACK_DIR));
    fs.writeFileSync(path.join(choices.dir, launcher), fs.readFileSync(path.join(root, LAUNCHER_SOURCE)), { flag: 'wx', mode: 0o755 });
  }
  file(paths.env, renderInstallationEnv({ ...choices, launcher }));
  return { paths, ownerUrl: internal('owner.url') };
}

/** Set up a new installation; returns the exit code. */
export async function setup(options, { run = runCommand, env = process.env, out = process.stdout, root = ROOT,
  pause = (ms, signal) => delay(ms, undefined, { signal }).catch(() => {}), image: chooseImage = mainImage, free = portFree, endpoint = localDockerEndpoint, uid = process.getuid?.() ?? 1000, gid = process.getgid?.() ?? 1000 } = {}) {
  const say = (line) => out.write(`${line}\n`);
  const tools = ownEnv(env);
  const fromImage = imageInstallation(env);
  const docker = async (args, what, { timeoutMs = 60_000, stdin = null } = {}) => {
    const result = await run('docker', args, { env: tools, timeoutMs, stdin, cwd: root });
    if (result.code !== 0) refuse(`${what} failed.`);
    return result.stdout ?? '';
  };

  // Everything is checked before anything is made. Moving a legacy stack in needs a checkout.
  const legacy = (clause) => fromImage ? '' : clause;
  if (fs.existsSync(options.selectorFile)) refuse(`${options.selectorFile} already selects an installation; pnpm os:status shows it${legacy(', and pnpm os:convert-legacy moves a legacy one into the layout')}.`);
  if (options.earlier && fs.existsSync(path.join(options.earlier, ENV_FILE))) refuse(`${options.earlier} already holds an installation; ${statusCommand(options.earlier)} shows it. For another one, name its own folder and project with --dir and --project.`);
  const folder = folderRefusal(options.dir, root);
  if (folder) refuse(folder);
  if (options.offsite && !fs.lstatSync(options.offsite, { throwIfNoEntry: false })?.isDirectory()) refuse(`the offsite folder ${options.offsite} does not exist; a missing sync folder is never made locally.`);
  if (frozenBaseline(root) === null) refuse('this checkout\'s Postgres baseline is not fully frozen; set up from main.');
  const dockerHost = await endpoint(run, { env: tools, cwd: root });
  if (!dockerHost?.startsWith('unix://')) refuse('setup needs a local Docker engine on a Unix socket; start Docker (or select its local context) and try again.');
  const host = ['--host', dockerHost];
  const arch = (await docker([...host, 'version', '--format', '{{.Server.Arch}}'], 'Asking Docker for its platform')).trim();
  if (!['amd64', 'arm64'].includes(arch)) refuse(`Docker runs on ${arch || 'an unknown platform'}; Notice images are built for amd64 and arm64.`);
  const owned = (await docker([...host, 'ps', '--all', '--quiet', '--filter', `label=com.docker.compose.project=${options.project}`], 'Listing the project\'s containers')).trim();
  if (owned) refuse(`Docker already has containers for the project ${options.project}; choose another with --project${legacy(', or pnpm os:convert-legacy moves that installation')}.`);
  const draft = { project: options.project, dir: options.dir };
  const names = { postgresVolume: `${draft.project}_postgres-data`, network: `${draft.project}_installation` };
  for (const [kind, name] of [['volume', names.postgresVolume], ['network', names.network]]) {
    const found = await run('docker', [...host, kind, 'inspect', name], { env: tools, timeoutMs: 20_000 });
    if (found.code === 0) refuse(`the ${kind} ${name} already exists; setup never takes over existing data. Choose another --project.`);
  }
  let image = options.image;
  if (fromImage) {
    if (image || options.build) refuse('an installation without a checkout runs the image its launcher fetched; --image and --build need a checkout.');
    image = (await docker([...host, 'image', 'inspect', '--format', '{{.Id}}', fromImage.image], `Finding the image ${fromImage.image}`)).trim();
  } else if (image) {
    await docker([...host, 'image', 'inspect', image], `Finding the image ${image}`);
  } else {
    image = (await chooseImage({ build: options.build, root, dockerHost, platform: `linux/${arch}`, run, env, out })).image;
  }

  // Docker can refuse a port nothing here listens on (another container publishes
  // it on 0.0.0.0, under Docker Desktop on macOS), and from the image this
  // machine's ports are not the container's own: a throwaway container tests each.
  const published = (port) => dockerPortFree(port, { run, dockerHost, image, env: tools });
  const probe = fromImage ? published : async (port) => await free(port) && published(port);
  const taken = new Set();
  const pick = async (start, chosen) => { const port = await freePort(start, { chosen, free: probe, taken }); taken.add(port); return port; };
  const ports = {
    towerPort: await pick(options.towerPort ?? DEFAULTS.towerPort, options.towerPort !== null),
    postgresPort: await pick(DEFAULTS.postgresPort, false),
  };
  const choices = installationChoices({ ...draft, image, uid, gid, ...ports, ...names, backupOffsite: options.offsite });
  const selector = installationSelector({ dir: choices.dir, project: choices.project, dockerHost, backup: options.backup,
    root: fromImage ? path.join(choices.dir, STACK_DIR) : root });
  const compose = (args) => [...composePrefix(selector), ...args];
  // Not pnpm os:logs: this installation is selected only once it runs.
  const logs = (service) => `docker compose -p ${choices.project} logs ${service}`;
  /** Stops setup once Docker has restarted a service `limit` times, with what that service last printed. */
  const refuseCrashing = async (limit = CRASH_RESTARTS) => {
    const read = async (args) => {
      const result = await run('docker', args, { env: tools, timeoutMs: 20_000, cwd: root });
      return result.code === 0 ? `${result.stdout ?? ''}${result.stderr ?? ''}` : '';
    };
    const ids = (await read(compose(['ps', '--all', '--quiet']))).split('\n').filter(Boolean);
    if (!ids.length) return;
    const rows = await read([...host, 'inspect', '--format', '{{.RestartCount}} {{index .Config.Labels "com.docker.compose.service"}}', ...ids]);
    const crashing = rows.split('\n').map((row) => row.split(' ')).find(([restarts]) => Number(restarts) >= limit);
    if (!crashing) return;
    const [restarts, service] = crashing;
    const printed = await read(compose(['logs', '--no-color', '--no-log-prefix', '--tail', '200', service]));
    // Each start repeats the same lines; the last start's are kept, once.
    const lines = [...new Set(printed.split('\n').map((line) => line.trimEnd()).filter(Boolean).reverse())].slice(0, 12).reverse();
    refuse([`${SERVICE_NAMES[service] ?? service} stops while it starts; Docker has restarted it ${restarts} time${restarts === '1' ? '' : 's'}.`,
      ...(lines.length ? ['Its last output:', ...lines.map((line) => `  ${line}`)] : []), `All of it: ${logs(service)}`].join('\n'));
  };

  const made = [];
  try {
    say(`Writing the installation to ${choices.dir}.`);
    made.push(`the folder ${choices.dir}`);
    // A launcher from before the name notice has already named its command to the person, so the file gets that name.
    const launcher = fromImage && (path.basename(fromImage.launcher) === EARLIER_LAUNCHER ? EARLIER_LAUNCHER : LAUNCHER);
    const { ownerUrl } = writeInstallation(choices, { backup: options.backup, offsite: options.offsite, root, launcher });
    await docker([...host, 'volume', 'create', '--label', `cx.noticeos.installation=${choices.dir}`, choices.postgresVolume], `Creating the volume ${choices.postgresVolume}`);
    made.push(`the volume ${choices.postgresVolume}`);
    say('Starting Postgres.');
    made.push(`the Compose project ${choices.project}`);
    await docker(compose(['up', '--detach', '--wait', '--wait-timeout', '180', 'postgres']), 'Starting Postgres', { timeoutMs: 240_000 });
    say('Applying the frozen schema, the workspace and the System asset.');
    const prepared = await run('docker', compose(['run', '--rm', '--no-deps', '-T', 'noticeos', 'setup']), { env: tools, timeoutMs: 300_000, stdin: `${ownerUrl}\n` });
    if (prepared.code !== 0) refuse(String(prepared.stderr ?? '').split('\n').find((line) => /^(?:setup refused|Notice(?:OS)? container refused):/u.test(line)) ?? 'the database setup did not finish.');
    say('Starting the app and loading the default settings.');
    await docker(compose(['up', '--detach']), 'Starting the app', { timeoutMs: 120_000 });
    // The app reports healthy only once its schedules, which are settings, are armed.
    let seeded = null;
    for (const deadline = Date.now() + 300_000; Date.now() < deadline;) {
      seeded = await run('docker', compose(['exec', '-T', 'noticeos', 'node', 'deploy/compose/entrypoint.mjs', 'seed-settings']), { env: tools, timeoutMs: 60_000, cwd: root });
      if (seeded.code === 0) break;
      await refuseCrashing();
      await pause(CRASH_CHECK_MS);
    }
    if (seeded?.code !== 0) refuse(`the default settings could not be loaded; ${logs('noticeos')} shows why.`);
    const waiting = new AbortController();
    let waited = null;
    const health = run('docker', compose(['up', '--detach', '--wait', '--wait-timeout', '300']),
      { env: tools, timeoutMs: 360_000, inherit: true, cwd: root, signal: waiting.signal }).then((result) => { waited = result; });
    try {
      while (!waited) {
        await refuseCrashing();
        await Promise.race([health, pause(CRASH_CHECK_MS, waiting.signal)]);
      }
    } finally { waiting.abort(); }
    if (waited.code !== 0) {
      await refuseCrashing(1);
      refuse('Waiting for the app to become healthy failed; Docker\'s output above says why.');
    }
    fs.mkdirSync(path.dirname(options.selectorFile), { recursive: true });
    fs.writeFileSync(options.selectorFile, `${JSON.stringify(selector, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    recordApplied(options.selectorFile, selector);
  } catch (error) {
    if (made.length) error.message += `\nMade so far, left for inspection: ${made.join(', ')}.`;
    throw error;
  }
  say(`Notice is running: http://127.0.0.1:${choices.towerPort}/`);
  say(`Its installation is ${choices.dir}; pnpm os:status shows it.`);
  return 0;
}

export async function main(argv = process.argv.slice(2), { out = process.stdout, err = process.stderr, ...options } = {}) {
  try {
    const parsed = parseOptions(argv);
    if (parsed.help) { out.write(`${USAGE}\n`); return 0; }
    return await setup(parsed, { out, ...options });
  } catch (error) {
    err.write(`pnpm os:setup: ${error instanceof SetupRefused ? error.message : error?.message ?? String(error)}\n`);
    return 1;
  }
}

if (invokedDirectly(process.argv[1], import.meta.url)) process.exitCode = await main();
