// An image installation in a temporary folder, and a Docker that answers for it.
// A test's own process and one that the test kills can both use it.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { STACK_SOURCES } from '../installation-layout.mjs';

export const OLD = `sha256:${'a'.repeat(64)}`;
export const NEW = `sha256:${'b'.repeat(64)}`;
export const SCHEMA = 'c'.repeat(64);
export const HBA = 'db/postgres/host/pg_hba.conf';
/** The newest published version, for `images`. */
export const PUBLISHED = { 'ghcr.io/example/noticeos:main': { id: NEW, revision: 'f'.repeat(40), schema: SCHEMA } };

/** Fill `dir` with an installation that runs `app`, and the published image's own files. */
export function makeInstallation(dir, { app = OLD, roles = 'roles v1', taskServerLeaves = false } = {}) {
  const stack = path.join(dir, 'stack');
  mkdirSync(path.join(stack, 'deploy/compose'), { recursive: true });
  mkdirSync(path.join(stack, 'db/postgres'), { recursive: true });
  // With taskServerLeaves the installation's own definition runs the task server and the image's does not.
  for (const file of ['stack.yaml', 'backup.compose.yaml']) writeFileSync(path.join(stack, 'deploy/compose', file), `services: {}\n${taskServerLeaves ? '# dolt\n' : ''}`);
  writeFileSync(path.join(stack, 'db/postgres/roles.sql'), roles);
  mkdirSync(path.join(stack, 'db/postgres/host'));
  writeFileSync(path.join(stack, HBA), 'local all postgres trust\n');
  writeFileSync(path.join(dir, 'installation.env'), `COMPOSE_PROJECT_NAME="noticeos"\nNOTICEOS_APP_IMAGE="${app}"\n`);
  const selectorFile = path.join(dir, 'stack.json');
  writeFileSync(selectorFile, JSON.stringify({ project: 'noticeos', files: [path.join(stack, 'deploy/compose/stack.yaml'), path.join(stack, 'deploy/compose/backup.compose.yaml')],
    envFile: path.join(dir, 'installation.env'), dockerHost: 'unix:///var/run/docker.sock' }));
  // The image the app's container was made from, and whether the task server runs: what `up` and `stop` change.
  writeFileSync(path.join(dir, 'containers.json'), JSON.stringify({ image: app, taskServer: 'running' }));
  const root = path.join(dir, 'image');
  // The image's own stack definition and launcher, which an update copies into the folder.
  for (const file of [...STACK_SOURCES, 'deploy/compose/noticeos']) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), file.endsWith('.yaml') ? 'services: {}\n' : '');
  }
  writeFileSync(path.join(root, 'db/postgres/roles.sql'), 'roles v1');
  writeFileSync(path.join(root, HBA), 'local all postgres trust\n');
}

/** The containers Docker runs for the installation in `dir`, whichever process changed them. */
export const containers = (dir) => JSON.parse(readFileSync(path.join(dir, 'containers.json'), 'utf8'));

/** The installation in `dir` and its Docker, which knows `images` and the one the installation started with. */
export function openInstallation(dir, { app = OLD, images = {}, drift = false, taskServerLeaves = false } = {}) {
  const change = (next) => writeFileSync(path.join(dir, 'containers.json'), JSON.stringify({ ...containers(dir), ...next }));
  const id = (name) => createHash('sha256').update(name).digest('hex');
  const services = ['noticeos', 'postgres', 'dolt', 'backup'];
  const calls = [];
  const flag = (args, name) => args[args.indexOf(name) + 1];
  const envImage = (args) => /NOTICEOS_APP_IMAGE="([^"]+)"/u.exec(readFileSync(flag(args, '--env-file'), 'utf8'))?.[1];
  // A container's config hash follows the app image it was made with, as Compose's does.
  const appHash = (image) => taskServerLeaves ? createHash('sha256').update(image ?? '').digest('hex') : (drift ? '2' : '1').repeat(64);
  const run = async (command, args) => {
    calls.push(args);
    const words = args.join(' ');
    const state = containers(dir);
    if (args.includes('compose') && words.includes('ps --all --format json')) {
      return { code: 0, stdout: JSON.stringify(services.map((Service) => ({ Project: 'noticeos', Service, ID: id(Service),
        State: Service === 'dolt' ? state.taskServer : 'running', Health: Service === 'dolt' && state.taskServer !== 'running' ? '' : 'healthy',
        Labels: `com.docker.compose.config-hash=${Service === 'noticeos' && taskServerLeaves ? appHash(state.image) : '1'.repeat(64)}` }))) };
    }
    if (args.includes('compose') && words.includes('config --hash')) {
      return { code: 0, stdout: services.map((name) => `${name} ${name === 'noticeos' ? appHash(envImage(args)) : '1'.repeat(64)}`).join('\n') };
    }
    if (args.includes('compose') && words.includes('config --format json')) {
      const runsTaskServer = readFileSync(flag(args, '-f'), 'utf8').includes('# dolt') || !taskServerLeaves;
      return { code: 0, stdout: JSON.stringify({ name: 'noticeos', services: Object.fromEntries(services.filter((name) => runsTaskServer || name !== 'dolt')
        .map((name) => [name, name === 'noticeos' && taskServerLeaves ? { image: envImage(args) } : {}])) }) };
    }
    if (args.includes('compose') && args.includes('up') && args.at(-1) === 'noticeos') change({ image: envImage(args) });
    if (args.includes('compose') && args.includes('up') && args.at(-1) === 'dolt') change({ taskServer: 'running' });
    if (args[2] === 'stop' && args.includes(id('dolt'))) change({ taskServer: 'exited' });
    if (args.includes('ps') && args.includes('--quiet') && words.includes('com.docker.compose.service=dolt')) return { code: 0, stdout: state.taskServer === 'running' ? `${id('dolt')}\n` : '' };
    if (args[2] === 'inspect' && args.length === 4) {
      const service = services.find((name) => id(name) === args[3]);
      return { code: 0, stdout: JSON.stringify([{ Id: args[3], Image: service === 'noticeos' ? state.image : `sha256:${'d'.repeat(64)}`, State: { Status: 'running', Health: { Status: 'healthy' } },
        Config: { Labels: { 'com.docker.compose.project': 'noticeos', 'com.docker.compose.service': service } }, Mounts: [] }]) };
    }
    if (args[2] === 'image' && args[3] === 'inspect' && args[4] === '--format') return images[args.at(-1)] ? { code: 0, stdout: `${images[args.at(-1)].id}\n` } : { code: 1 };
    if (args[2] === 'image' && args[3] === 'inspect') {
      const known = Object.values(images).find((image) => image.id === args[4]) ?? (args[4] === app ? { id: app, revision: 'e'.repeat(40), schema: SCHEMA } : null);
      return known ? { code: 0, stdout: JSON.stringify([{ Id: known.id, Os: 'linux', Architecture: 'amd64',
        Config: { Labels: { 'org.opencontainers.image.revision': known.revision, 'cx.noticeos.schema': known.schema } } }]) } : { code: 1 };
    }
    return { code: 0, stdout: '' };
  };
  const env = { PATH: process.env.PATH, NOTICEOS_CLI_IMAGE: 'ghcr.io/example/noticeos:main', NOTICEOS_DIR: dir };
  return { dir, root: path.join(dir, 'image'), selectorFile: path.join(dir, 'stack.json'), run, calls, env, get state() { return containers(dir); } };
}

export const roomy = () => ({ bsize: 4096, bavail: 5_000_000, files: 2_000_000, ffree: 1_000_000 });
