// One installation folder, one fixed layout: what `pnpm os:setup` makes and
// `pnpm os:convert-legacy` moves a legacy installation into, and what deploy/compose/stack.yaml
// reads through the folder's installation.env.
//
//   <installation>/
//     installation.env     the choices below, then the layout derived from the folder
//     state/               the app's /state: settings exports, bootstrap secrets, logs, task client
//     spokes/              the app's /spokes: task repositories (a choice; default here)
//     postgres-secrets/    the Postgres logins' verifiers and addresses
//     backup/profile/      the backup worker's declaration
//     backup/staging/, backup/transport/   the backup's working folders
//     backup/assets/       exporter checkouts (a choice; default here)
//     backup/offsite/      where finished backups are handed off (a choice; default here)
//
// The checkout's `.local/stack.json` names the folder's installation.env and
// the stack's files; the os:* commands read nothing else. An installation
// that runs from its image, with no checkout, keeps those beside the rest:
//
//     notice               the launcher its commands run through (deploy/compose/noticeos)
//     stack.json           its selector
//     stack/               the stack definition, copied from the image it runs

import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const ENV_FILE = 'installation.env';
/**
 * Every file the stack definition reads, relative to a checkout. An
 * installation that runs from its image (deploy/compose/noticeos) keeps a
 * copy of them, from that image, in its folder's STACK_DIR.
 */
export const STACK_SOURCES = Object.freeze([
  'deploy/compose/stack.yaml', 'deploy/compose/compose.yaml', 'deploy/compose/backup.compose.yaml',
  'deploy/compose/stack/app.yaml', 'deploy/compose/stack/postgres.yaml',
  'db/postgres/host/compose.yaml', 'db/postgres/host/pg_hba.conf', 'db/postgres/host/first-start.sh', 'db/postgres/roles.sql',
]);
/** The stack sources Postgres runs as programs rather than reads. */
export const STACK_EXECUTABLES = Object.freeze(['db/postgres/host/first-start.sh']);
/** An image installation's own copy of the stack definition, its selector and its launcher, in its folder. */
export const STACK_DIR = 'stack';
export const SELECTOR_FILE = 'stack.json';
export const LAUNCHER = 'notice';
/** The launcher's name in an installation made before `LAUNCHER`. It keeps that name, which its owner's habits and schedules use. */
export const EARLIER_LAUNCHER = 'noticeos';
/** The launcher, relative to a checkout or an image's source: one file for both names. */
export const LAUNCHER_SOURCE = 'deploy/compose/noticeos';
/** The name of the launcher in `dir`, as the launcher itself decides it. */
export const launcherName = (dir) => statSync(path.join(dir, EARLIER_LAUNCHER), { throwIfNoEntry: false })?.isFile() ? EARLIER_LAUNCHER : LAUNCHER;
/** What shows the installation in `dir`: its own command, or the checkout's when it was set up from one. */
export function statusCommand(dir) {
  const name = [EARLIER_LAUNCHER, LAUNCHER].find((command) => statSync(path.join(dir, command), { throwIfNoEntry: false })?.isFile());
  return name ? `${path.join(dir, name)} status` : 'pnpm os:status in its checkout';
}
/** The folder a new installation gets when none is named, and the one it got before, both in the home folder. */
export const DEFAULT_FOLDER = 'notice';
export const EARLIER_FOLDER = 'noticeos';
/** The stack definition and its optional backup layer, from a checkout. */
export const stackFiles = (root = ROOT, { backup = true } = {}) => [
  path.join(root, 'deploy', 'compose', 'stack.yaml'),
  ...(backup ? [path.join(root, 'deploy', 'compose', 'backup.compose.yaml')] : []),
];

/** Each folder of the layout, relative to the installation folder. */
export const LAYOUT = Object.freeze({
  state: 'state',
  spokes: 'spokes',
  postgresSecrets: 'postgres-secrets',
  backupProfile: 'backup/profile',
  backupStaging: 'backup/staging',
  backupTransport: 'backup/transport',
  backupAssets: 'backup/assets',
  backupOffsite: 'backup/offsite',
});

/** Every path of the installation in `dir`. */
export function installationPaths(dir) {
  const own = Object.fromEntries(Object.entries(LAYOUT).map(([key, relative]) => [key, path.join(dir, relative)]));
  return { dir, env: path.join(dir, ENV_FILE), ...own };
}

/** Defaults a new installation starts from. */
export const DEFAULTS = Object.freeze({ project: 'noticeos', towerBind: '127.0.0.1', towerPort: 5173, postgresPort: 5432 });

/** The variables an installation chooses, in the order the file lists them. */
const CHOICES = [
  ['COMPOSE_PROJECT_NAME', 'project'],
  ['NOTICEOS_INSTALLATION', 'dir'],
  ['NOTICEOS_APP_IMAGE', 'image'],
  ['NOTICEOS_APP_UID', 'uid'],
  ['NOTICEOS_APP_GID', 'gid'],
  ['NOTICEOS_TOWER_BIND', 'towerBind'],
  ['NOTICEOS_TOWER_PORT', 'towerPort'],
  ['TOWER_ALLOWED_HOSTS', 'allowedHosts'],
  ['NOTICEOS_POSTGRES_PORT', 'postgresPort'],
  ['NOTICEOS_POSTGRES_VOLUME', 'postgresVolume'],
  ['NOTICEOS_SPOKES_DIR', 'spokes'],
  ['NOTICEOS_BACKUP_ASSETS_DIR', 'backupAssets'],
  ['NOTICEOS_BACKUP_OFFSITE_PARENT', 'backupOffsite'],
];

/** The layout: each follows from the folder, the project or another choice. */
const DERIVED = [
  ['NOTICEOS_STATE_DIR', '${NOTICEOS_INSTALLATION}/' + LAYOUT.state],
  ['NOTICEOS_POSTGRES_SECRETS', '${NOTICEOS_INSTALLATION}/' + LAYOUT.postgresSecrets],
  ['NOTICEOS_BACKUP_PROFILE_DIR', '${NOTICEOS_INSTALLATION}/' + LAYOUT.backupProfile],
  ['NOTICEOS_BACKUP_STAGING_DIR', '${NOTICEOS_INSTALLATION}/' + LAYOUT.backupStaging],
  ['NOTICEOS_BACKUP_TRANSPORT_DIR', '${NOTICEOS_INSTALLATION}/' + LAYOUT.backupTransport],
  ['NOTICEOS_NETWORK', '${COMPOSE_PROJECT_NAME}_installation'],
];

const PROJECT = /^[a-z0-9][a-z0-9_-]{0,62}$/u;
const VOLUME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;
const HOSTS = /^[A-Za-z0-9.:, -]{0,512}$/u;
/** Where the Tower listens: this machine only, every interface, or one IPv4 address. */
const BIND = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/u;
/** How the operator runs the os:* commands, for an installation that runs from its image. */
const COMMANDS = 'NOTICEOS_COMMANDS';
/** Lines an installation.env may not set: choices an older file predates, and the launcher only an image installation has. */
const OPTIONAL = new Set(['NOTICEOS_TOWER_BIND', COMMANDS]);
const IMAGE = /^(?:sha256:[a-f0-9]{64}|[a-z0-9][a-z0-9._/-]{0,127}(?::[A-Za-z0-9_.-]{1,128})?(?:@sha256:[a-f0-9]{64})?)$/u;
// A path is written inside double quotes, where Compose expands `$` and reads
// `\` and `"` as escapes; none of those, and no line break, may be in one.
const PLAIN_PATH = /^\/[^"\\$\r\n\0]*$/u;

function fail(message) { throw new Error(message); }
const port = (value, name) => {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1024 || number > 65535) fail(`${name} must be a port from 1024 to 65535, not ${value}.`);
  return number;
};
const folder = (value, name) => {
  if (typeof value !== 'string' || !PLAIN_PATH.test(value) || path.normalize(value) !== value.replace(/(.)\/+$/u, '$1')) {
    fail(`${name} must be an absolute folder path without quotes, backslashes or $ (got ${JSON.stringify(value)}).`);
  }
  return value;
};

/** The choices checked and completed with the defaults that follow from the folder and project. */
export function installationChoices(input) {
  const dir = folder(input.dir, 'The installation folder');
  const project = input.project ?? DEFAULTS.project;
  if (!PROJECT.test(project)) fail(`The project name must be lower-case letters, digits, - and _ (got ${JSON.stringify(project)}).`);
  if (typeof input.image !== 'string' || !IMAGE.test(input.image)) fail('The app image must be an image ID or a plain image reference.');
  for (const id of ['uid', 'gid']) if (!Number.isInteger(input[id]) || input[id] < 0 || input[id] > 2 ** 31) fail(`The app ${id} must be a whole number.`);
  const towerBind = input.towerBind ?? DEFAULTS.towerBind;
  if (!BIND.test(towerBind)) fail(`The Tower's address must be 127.0.0.1, 0.0.0.0 or one IPv4 address (got ${JSON.stringify(towerBind)}).`);
  const allowedHosts = input.allowedHosts ?? '';
  if (!HOSTS.test(allowedHosts)) fail('TOWER_ALLOWED_HOSTS lists hostnames, separated by commas or spaces.');
  const volume = (value, fallback, name) => {
    const chosen = value ?? fallback;
    if (!VOLUME.test(chosen)) fail(`${name} must be a Docker volume name (got ${JSON.stringify(chosen)}).`);
    return chosen;
  };
  const optionalFolder = (value, name) => value === undefined || value === null ? null : folder(value, name);
  return {
    dir,
    project,
    image: input.image,
    uid: input.uid,
    gid: input.gid,
    towerBind,
    towerPort: port(input.towerPort ?? DEFAULTS.towerPort, 'The Tower port'),
    allowedHosts,
    postgresPort: port(input.postgresPort ?? DEFAULTS.postgresPort, 'The Postgres port'),
    postgresVolume: volume(input.postgresVolume, `${project}_postgres-data`, 'The Postgres volume'),
    spokes: optionalFolder(input.spokes, 'The task repositories folder'),
    backupAssets: optionalFolder(input.backupAssets, 'The exporter checkouts folder'),
    backupOffsite: optionalFolder(input.backupOffsite, 'The offsite folder'),
  };
}

/** The installation.env text for `choices` (see installationChoices); `launcher` names the command of an installation that runs from its image. */
export function renderInstallationEnv(input) {
  const choices = installationChoices(input);
  const value = (key) => {
    const own = choices[key];
    if (own !== null) return String(own);
    return `\${NOTICEOS_INSTALLATION}/${LAYOUT[key]}`;
  };
  const line = (name, text) => `${name}="${text}"`;
  return [
    '# One Notice installation, read by deploy/compose/stack.yaml.',
    '# pnpm os:setup or pnpm os:convert-legacy wrote it. The first block holds this',
    '# installation\'s choices; the second is the layout, which follows from the folder.',
    ...CHOICES.map(([name, key]) => line(name, value(key))),
    '',
    '# The layout.',
    ...DERIVED.map(([name, text]) => line(name, text)),
    ...(input.launcher ? [line(COMMANDS, `\${NOTICEOS_INSTALLATION}/${input.launcher}`)] : []),
    '',
  ].join('\n');
}

/**
 * Read an installation.env this module wrote: each variable, with `${NAME}`
 * expanded from the lines above it, as Compose expands them. Throws when the
 * file is not in that form.
 */
export function readInstallationEnv(file, io = { readFileSync, lstatSync }) {
  const stat = io.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16384) fail(`${file} is not an installation's environment file.`);
  const values = {};
  for (const raw of io.readFileSync(file, 'utf8').split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const match = /^([A-Z][A-Z0-9_]*)="([^"\\]*)"$/u.exec(line);
    if (!match) fail(`${file} has a line that is not NAME="value".`);
    values[match[1]] = match[2].replace(/\$\{([A-Z][A-Z0-9_]*)\}/gu, (_whole, name) => {
      if (!(name in values)) fail(`${file} uses \${${name}} before setting it.`);
      return values[name];
    });
  }
  for (const [name] of [...CHOICES, ...DERIVED]) if (!(name in values) && !OPTIONAL.has(name)) fail(`${file} does not set ${name}.`);
  return values;
}

/**
 * Copy the stack definition from `root` into `target`, for an installation
 * that runs from its image; the copy keeps the checkout's relative paths, so
 * the files find each other as they do there.
 */
export function copyStack(root, target, io = { mkdirSync, readFileSync, writeFileSync }) {
  for (const file of STACK_SOURCES) {
    const to = path.join(target, file);
    io.mkdirSync(path.dirname(to), { recursive: true, mode: 0o755 });
    io.writeFileSync(to, io.readFileSync(path.join(root, file)), { flag: 'wx', mode: STACK_EXECUTABLES.includes(file) ? 0o755 : 0o644 });
  }
}

/** The `.local/stack.json` for the installation in `dir`. */
export function installationSelector({ dir, project, dockerHost, backup = true, root = ROOT }) {
  return { project, files: stackFiles(root, { backup }), envFile: path.join(dir, ENV_FILE), dockerHost };
}

/** Whether the installation in `dir` has a backup worker: its declaration is in the layout. */
export const hasBackup = (dir) => existsSync(path.join(dir, LAYOUT.backupProfile, 'profile.json'));
