#!/usr/bin/env node
// Switch the installation's app between this checkout's live source and its prepared image.
//
// Only the app container changes, or with `--backup` only the backup worker;
// the stores stay put. Once a switch is healthy, the dependency volumes and
// development images earlier switches left behind are removed.
//
//   pnpm os:dev     Run the app from this checkout's live source; edits refresh it.
//   pnpm os:dev -- --backup  In that mode, move the backup worker to this checkout's code; repeat it after a change to that code.
//   pnpm os:prod    Run the app from the prepared image it ran before.
import * as fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { invokedDirectly } from './invoked-directly.mjs';
import { readSelector, validateSelector } from './stack-control.mjs';
import { runCommand } from './run-command.mjs';
import { DATABASE } from './postgres-secrets.mjs';
import { stackDatabaseCurrent } from './stack-database.mjs';
import { holdingStackLock } from './stack-operation-files.mjs';
import { DEPENDENCY_MISMATCH, DEPENDENCY_PATHS, olderWorkerd, recordedWorkerd } from '../deploy/compose/development.mjs';
import { DEVELOPMENT_IMAGE, buildDevelopmentImage, stackCommittedInputs, stackImageMetadata, stackSnapshot, stackRecoverySnapshot, stackComposition, stackCompose,
  stackAtomic, stackInputSeal, stackSameInputs } from './stack-deploy.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IMAGE = /^sha256:[a-f0-9]{64}$/u;
const HELP = 'Usage: pnpm os:dev [-- --config ABSOLUTE_SELECTOR] [-- --image sha256:ID]\n       pnpm os:dev -- --backup [--config ABSOLUTE_SELECTOR]\n       pnpm os:prod [-- --config ABSOLUTE_SELECTOR] [-- --image sha256:ID]';
const json = value => JSON.stringify(value, null, 2) + '\n';
const fail = message => { throw new Error(message); };
const DEPENDENCY_LABEL = 'cx.noticeos.dependency-image';
const dockerEnv = env => Object.fromEntries(['PATH','HOME','DOCKER_CONFIG','XDG_CONFIG_HOME'].filter(key => env[key] !== undefined).map(key => [key,env[key]]));
const dependencyVolume = (project, image, index) => `${project}-dev-${image.slice(7,23)}-${index}`;

export function developmentOverride(root, image, { project, stateSource, dependencyFile } = {}) {
  if (!path.isAbsolute(root) || /[\r\n\0$,:]/u.test(root) || !IMAGE.test(image)) fail('Use an absolute checkout and an immutable local image.');
  root = fs.realpathSync(root);
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/u.test(project ?? '') || !path.isAbsolute(stateSource ?? '') || !path.isAbsolute(dependencyFile ?? '')) fail('Development needs its declared state and dependency record.');
  const bind = (source, target, readOnly=true) => ({ type:'bind',source,target,...(readOnly?{read_only:true}:{}),bind:{create_host_path:false} });
  const volumes=Object.fromEntries(DEPENDENCY_PATHS.map((relative,index)=>{
    const name=dependencyVolume(project,image,index);
    return [name,{name,labels:{[DEPENDENCY_LABEL]:image}}];
  }));
  const metadata=[];
  const gitFile=path.join(root,'.git');
  if(fs.lstatSync(gitFile,{throwIfNoEntry:false})?.isFile()) {
    const text=regular(gitFile);
    const match=/^gitdir: ([^\r\n]+)\r?\n?$/u.exec(text);
    if(!match) fail('Invalid worktree Git metadata.');
    const gitDir=fs.realpathSync(path.resolve(root,match[1]));
    const common=fs.realpathSync(path.resolve(gitDir,regular(path.join(gitDir,'commondir')).trim()));
    metadata.push(bind(common,common));
    if(!gitDir.startsWith(common+path.sep)) metadata.push(bind(gitDir,gitDir));
  }
  return { services: { noticeos: { image, pull_policy: 'never',
    environment: { NOTICEOS_CONTAINER_MODE: 'development' },
    labels: { 'cx.noticeos.runtime': 'development', 'cx.noticeos.checkout': root },
    volumes: [bind(root,'/source'),bind(root,'/opt/noticeos'),bind(dependencyFile,'/dependency-image.json'),
      bind(path.join(stateSource,'.local'),'/opt/noticeos/.local',false),bind(path.join(stateSource,'.wrangler'),'/opt/noticeos/.wrangler',false),
      ...DEPENDENCY_PATHS.map((relative,index)=>({type:'volume',source:Object.keys(volumes)[index],target:'/opt/noticeos/'+relative,read_only:true})),...metadata,
    ],
  } },volumes };
}

function equal(a, b) { return isDeepStrictEqual(a,b); }
function orderedMounts(mounts) { return [...mounts].sort((a,b) => a.target.localeCompare(b.target)); }
export function assertDevelopmentComposition(before, after, override) {
  const expected = structuredClone(before);
  const app = expected.services.noticeos;
  const changes = override.services.noticeos;
  Object.assign(app, { image: changes.image, pull_policy: 'never',
    environment: { ...app.environment, ...changes.environment }, labels: { ...app.labels, ...changes.labels },
    volumes: orderedMounts([...app.volumes.filter(m => !changes.volumes.some(next => next.target === m.target)), ...changes.volumes]),
  });
  if (override.services.backup && expected.services.backup) Object.assign(expected.services.backup, override.services.backup);
  const actual = structuredClone(after);
  for (const [name,volume] of Object.entries(before.volumes ?? {})) {
    if (!equal(volume,actual.volumes?.[name])) fail('An existing volume declaration changed.');
  }
  for (const [name,volume] of Object.entries(actual.volumes ?? {})) {
    if (before.volumes?.[name]) {if(!equal(before.volumes[name],volume)) fail('An existing volume declaration changed.');}
    else if (!override.volumes[name] || volume.name!==name || !equal(volume.labels,override.volumes[name].labels) ||
      Object.keys(volume).some(key=>!['name','labels','driver'].includes(key)) || volume.driver && volume.driver!=='local') fail('Unexpected dependency volume declaration.');
  }
  for (const name of Object.keys(override.volumes)) if(!actual.volumes?.[name]) fail('A dependency volume declaration is missing.');
  expected.volumes=actual.volumes;
  actual.services.noticeos.volumes = orderedMounts(actual.services.noticeos.volumes);
  if (!equal(expected, actual)) fail('Development override changed more than the app source, mode or dependency image.');
}
export function assertPreserved(before, after, { image, added = [] } = {}) {
  if (!equal(Object.keys(before).sort(), Object.keys(after).sort())) fail('Stack service membership changed.');
  for (const [service, row] of Object.entries(before)) {
    const current = after[service];
    if (service !== 'noticeos') {
      if (row.id !== current.id || row.image !== current.image || !equal(row.mounts,current.mounts)) fail('A store or backup identity/mount changed.');
    } else {
      const extra = added.map(m => {
        if(m.type==='volume') {
          const mounted=current.mounts.find(next=>next.target===m.target);
          if(!mounted || mounted.name!==m.source || mounted.writable) fail('Unexpected Linux dependency volume.');
          return mounted;
        }
        return {type:m.type,source:m.source,target:m.target,writable:m.read_only!==true};
      });
      const expected = [...row.mounts.filter(m=>!extra.some(next=>next.target===m.target)),...extra];
      if (current.image !== image || !equal(orderedMounts(expected), current.mounts)) fail('The app image or source/state mounts do not match.');
    }
  }
}

function ownedDirectory(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail('Stack development records need an owned directory.');
}
function regular(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) fail('Invalid development record.');
  return fs.readFileSync(file,'utf8');
}

function appSeal(model) {
  const app = model.services.noticeos;
  const resources = (key, names) => Object.fromEntries(names.map(name => [name, model[key]?.[name]]));
  const names = (entries) => Array.isArray(entries) ? entries.map(entry => entry.source ?? entry) : Object.keys(entries ?? {});
  const declaration = { app,
    volumes: resources('volumes', app.volumes.filter(volume => volume.type === 'volume').map(volume => volume.source)),
    networks: resources('networks', names(app.networks)),
    configs: resources('configs', names(app.configs)),
    secrets: resources('secrets', names(app.secrets)),
  };
  const ordered = JSON.stringify(declaration, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  return createHash('sha256').update(ordered).digest('hex');
}

/** Compare the frozen image migrations with the database before removing any source mounts. */
async function verifyPreparedSchema(run, selector, image, env) {
  const manifest = await run('docker', ['--host', selector.dockerHost, 'run', '--rm', '--pull', 'never', '--network', 'none',
    '--read-only', '--cap-drop', 'ALL', '--entrypoint', '/bin/cat', image, '/opt/noticeos/db/postgres/frozen-migrations.sha256'],
    { env: dockerEnv(env), timeoutMs: 20000 });
  if (manifest.code !== 0 || !manifest.stdout || manifest.stdout.length > 1024 * 1024) fail('Cannot read the prepared image’s frozen migrations.');
  const entries = manifest.stdout.trimEnd().split('\n');
  if (!entries.every((line, i) => {
    const match = /^([a-f0-9]{64})  migrations\/(\d{4})_[a-z0-9_]+\.sql$/u.exec(line);
    return match && Number(match[2]) === i + 1;
  })) fail('The prepared image’s frozen migration list is invalid.');
  const applied = await stackCompose(run, selector, ['exec', '-T', '--user', 'postgres', 'postgres', 'psql', '--host=/var/run/postgresql', '-U', 'postgres', '-d', DATABASE, '-XqAt',
    '-v', 'ON_ERROR_STOP=1', '-c', 'SET default_transaction_read_only=on', '-c',
    "SELECT CASE WHEN split_part(name, '_', 1)::integer = version THEN sha256 || '  migrations/' || name || '.sql' ELSE 'invalid migration version' END FROM noticeos_migrations.applied ORDER BY version"],
    env, 'Applied migration check', 20000);
  if (applied.trimEnd() !== entries.join('\n')) fail('The prepared image and database migrations differ. Use a verified release matching this database with pnpm os:prod -- --image sha256:ID.');
}

async function verifyPreparedImage({ root, image, currentImage, declared, run, env, inputs }) {
  const { source, manifest } = await inputs(run, root);
  const target = await stackImageMetadata(run, declared, image, env);
  const current = await stackImageMetadata(run, declared, currentImage, env);
  if (target.revision !== source.commit || target.schema !== source.schema || target.source !== manifest || target.platform !== current.platform) {
    fail('The selected prepared image must match this clean main checkout and the installation platform.');
  }
}

async function pinPreparedImage({ image, dir, declared, baseModel, run, env }) {
  // Immutable overrides keep the previous selector valid through a failed switch.
  const file = path.join(dir, `prepared-${image.slice(7)}.json`);
  const preparedOverride = id => json({ services: { noticeos: { image: id, pull_policy: 'never' } } });
  const bytes = preparedOverride(image);
  if (fs.existsSync(file)) {
    if (regular(file) !== bytes) fail('The prepared image override has changed.');
  } else fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
  const retained = declared.files.filter(name => {
    const previous = path.dirname(name) === dir && /^prepared-([a-f0-9]{64})\.json$/u.exec(path.basename(name));
    if (!previous) return true;
    if (regular(name) !== preparedOverride('sha256:' + previous[1])) fail('The prepared image override has changed.');
    return false;
  });
  const selected = validateSelector({ ...declared, files: [...retained, file] });
  const expected = structuredClone(baseModel);
  Object.assign(expected.services.noticeos, { image, pull_policy: 'never' });
  if (!equal(expected, (await stackComposition(run, selected, env)).value)) fail('The prepared image override must change only the application image.');
  return selected;
}

/** The images the stack returns to without development mode: the ones it declares, and the app's from before the mode started. */
function preparedImages(declared, previousFile) {
  const images = Object.values(declared.value.services).map(service => service.image);
  try { images.push(JSON.parse(regular(previousFile)).image); } catch { /* No record: os:prod refuses without one. */ }
  return images;
}

/**
 * Remove the dependency volumes this project's switches before `current` left,
 * and the development images they (or `images`) came from, except `keep`. An
 * image also stays while a container or another installation's volumes use it,
 * and a volume while a container has it. What cannot be removed is named and
 * changes nothing else.
 */
async function removeSuperseded({ selector, current, keep, images = [], run, env, out }) {
  const docker = async (args, timeoutMs = 20_000) => {
    const result = await run('docker', ['--host', selector.dockerHost, ...args], { env: dockerEnv(env), timeoutMs });
    if (result.code !== 0) fail(`docker ${args[0]} ${args[1]} failed`);
    return result.stdout.trim().split('\n').filter(Boolean);
  };
  const left = [];
  const attempt = async (what, remove) => { try { await remove(); } catch { left.push(what); } };
  const old = new Set(images);
  const removed = { volumes: 0, images: 0 };
  await attempt('the old dependency volumes', async () => {
    const project = `com.docker.compose.project=${selector.project}`;
    for (const name of await docker(['volume','ls','--filter',`label=${DEPENDENCY_LABEL}`,'--filter',`label=${project}`,'--format','{{.Name}}'])) {
      await attempt(`volume ${name}`, async () => {
        const labels = JSON.parse((await docker(['volume','inspect','--format','{{json .Labels}}',name])).join(''));
        const image = labels?.[DEPENDENCY_LABEL];
        if (!IMAGE.test(image ?? '') || image === current || labels['com.docker.compose.project'] !== selector.project ||
          !DEPENDENCY_PATHS.some((_, index) => name === dependencyVolume(selector.project, image, index))) return;
        old.add(image);
        if ((await docker(['ps','--all','--quiet','--filter',`volume=${name}`])).length) return;
        await docker(['volume','rm',name], 60_000);
        removed.volumes++;
      });
    }
  });
  const candidates = [...old].filter(image => image !== current && !keep.includes(image));
  if (candidates.length) await attempt('the old development images', async () => {
    const built = await docker(['image','ls','--all','--no-trunc','--quiet','--filter',`label=${DEVELOPMENT_IMAGE}`]);
    for (const image of candidates.filter(id => built.includes(id))) {
      await attempt(`image ${image}`, async () => {
        if ((await docker(['ps','--all','--quiet','--filter',`ancestor=${image}`])).length ||
          (await docker(['volume','ls','--quiet','--filter',`label=${DEPENDENCY_LABEL}=${image}`])).length) return;
        await docker(['image','rm',image], 60_000);
        removed.images++;
      });
    }
  });
  const counted = (count, noun) => `${count} old ${noun}${count === 1 ? '' : 's'}`;
  if (removed.volumes || removed.images) out.write(`Removed ${counted(removed.volumes, 'dependency volume')} and ${counted(removed.images, 'development image')}.\n`);
  if (left.length) out.write(`Could not remove ${left.join(', ')}. This does not affect the installation.\n`);
}

/**
 * Run the backup worker from an image of this checkout, uncommitted edits
 * included. Development mode's own override file declares the image, so
 * `installation.env` stays as it is and `pnpm os:prod` drops the declaration.
 */
export async function developBackup({ root = ROOT, selectorFile, run = runCommand, env = process.env, out = process.stdout, build = buildDevelopmentImage } = {}) {
  root = fs.realpathSync(root);
  const dir = path.join(path.dirname(selectorFile), 'stack-development');
  const overrideFile = path.join(dir, 'source.json');
  return holdingStackLock(selectorFile, 'os:dev --backup', async () => {
    const selector = readSelector(selectorFile);
    if (!selector.files.includes(overrideFile)) fail('The app does not run from live source. Run pnpm os:dev first.');
    const oldOverride = regular(overrideFile);
    const override = JSON.parse(oldOverride);
    if (override.services.noticeos.labels['cx.noticeos.checkout'] !== root) fail('Run this from the checkout the development app mounts.');
    const seal = stackInputSeal(selectorFile, selector);
    const model = await stackComposition(run, selector, env);
    const declaredModel = await stackComposition(run, validateSelector({ ...selector, files: selector.files.filter(file => file !== overrideFile) }), env);
    const before = await stackRecoverySnapshot(run, selector, env);
    if (!before.backup || !model.value.services.backup) fail('This installation runs no backup worker.');
    const { platform } = await stackImageMetadata(run, selector, before.backup.image, env);
    const { image } = await build({ root, dockerHost: selector.dockerHost, platform, run, env, out });
    if (!stackSameInputs(seal)) fail('Stack declarations changed during the build. The backup worker was not changed; run the command again.');
    const declared = { image, pull_policy: 'never' };
    stackAtomic(overrideFile, json({ ...override, services: { ...override.services, backup: declared } }));
    const expected = structuredClone(model.value);
    Object.assign(expected.services.backup, declared);
    const up = () => stackCompose(run, selector,
      ['up','--detach','--no-deps','--no-build','--pull','never','--force-recreate','--wait','--wait-timeout','90','backup'], env, 'Backup worker switch', 130_000);
    let started = false; let after;
    try {
      if (!equal(expected, (await stackComposition(run, selector, env)).value)) fail('The override changed more than the backup worker’s image.');
      started = true;
      await up();
      after = await stackRecoverySnapshot(run, selector, env);
      if (after.backup?.image !== image || after.backup.health !== 'healthy') fail('The backup worker is not healthy on its new image.');
    } catch (error) {
      if (!started) { stackAtomic(overrideFile, oldOverride); throw error; }
      const log = path.join(dir, 'failed-backup.log');
      stackAtomic(log, await stackCompose(run, selector, ['logs','--no-color','--tail','200','backup'], env, 'Reading the backup worker’s log').catch(() => 'Docker did not return the log.\n'));
      const said = `The backup worker did not start on this checkout's code. Its last output is in ${log}.`;
      // An image that was already failing is not worth returning to.
      if (before.backup.state !== 'running' || before.backup.health !== 'healthy') fail(`${said} It was not healthy before the switch either, so the new image stays selected. Fix the code and run the command again.`);
      stackAtomic(overrideFile, oldOverride);
      try { await up(); } catch { fail(`${said} Its earlier image did not come back either; pnpm os:logs -- backup shows why.`); }
      fail(`${said} Its earlier image runs again.`);
    }
    out.write('The backup worker runs this checkout\'s code. Run the command again after you change that code.\n');
    await removeSuperseded({ selector, current: before.noticeos.image, keep: [image, ...preparedImages(declaredModel, path.join(dir, 'previous.json'))], images: [before.backup.image], run, env, out });
    return { image, before, after };
  });
}

export async function developStack({ root = ROOT, selectorFile, disable = false, image = null,
  run = runCommand, env = process.env, out = process.stdout, build = buildDevelopmentImage, inputs = stackCommittedInputs } = {}) {
  root = fs.realpathSync(root);
  const selector = readSelector(selectorFile);
  const dir = path.join(path.dirname(selectorFile), 'stack-development');
  ownedDirectory(dir);
  // Share the app-deployment lock: simultaneous mode changes cannot race a deploy.
  const deployDir = path.join(path.dirname(selectorFile),'stack-deploy');
  ownedDirectory(deployDir);
  const lock = path.join(deployDir,'lock');
  let handle;
  try { handle = fs.openSync(lock,'wx',0o600); } catch { fail('Another app operation holds the stack lock. If an earlier switch failed, keep the lock and follow “Retained development lock” in docs/operate/troubleshooting.md.'); }
  const previous = path.join(dir,'previous.json');
  const overrideFile = path.join(dir,'source.json');
  const journalFile = path.join(dir,'journal.json');
  let retainLock = false; let started = false;
  let oldSelector;
  let selected; let before; let inputHashes; let targetBefore; let targetImage; let added=[];
  let active = false; let previousOverride = null; let incompatible = false; let backupMoved = false;
  const journal = value => stackAtomic(journalFile,json(value));
  const up = selection => stackCompose(run,selection,
    ['up','--detach','--no-deps','--no-build','--pull','never','--force-recreate','--wait','--wait-timeout','90','noticeos'],env,'Development app switch',130_000);
  try {
    oldSelector = regular(selectorFile);
    fs.writeFileSync(handle,json({ pid: process.pid, operation:disable ? 'os:prod' : 'os:dev', selectorFile }));
    const model = await stackComposition(run,selector,env);
    active = model.value.services.noticeos.environment?.NOTICEOS_CONTAINER_MODE === 'development';
    // The stack as declared without this command's own override file, which
    // os:dev rewrites when the dependency image changes.
    const declared = active ? validateSelector({ ...selector, files: selector.files.filter(file=>file!==overrideFile) }) : selector;
    const baseModel = active ? await stackComposition(run,declared,env) : model;
    inputHashes = stackInputSeal(selectorFile,declared);
    // A broken edit must not prevent restoring the prepared image. Stores
    // still need to be healthy; only the development app may be unhealthy.
    const inspectStack = active ? stackRecoverySnapshot : stackSnapshot;
    before = await inspectStack(run,selector,env);
    for (const [service,row] of Object.entries(before)) if(service!=='noticeos' &&
      (row.state!=='running' || row.health!=='healthy')) fail('Development needs healthy existing stores and backup services.');
    targetBefore = before;
    if (disable) {
      if (!active || !selector.files.includes(overrideFile)) fail('This selector has no owned development mode to disable.');
      const prior = JSON.parse(regular(previous));
      if (prior.schema !== 'noticeos-stack-development/1' || prior.selectorFile !== selectorFile || !IMAGE.test(prior.image)) fail('The prepared-image recovery record is invalid.');
      selected = validateSelector(prior.selector);
      if (!equal(selected,declared) || (prior.appSeal === undefined
        ? !stackSameInputs(prior.inputs)
        : prior.appSeal !== appSeal(baseModel.value))) fail('The prepared stack declarations changed; restore refused.');
      inputHashes = { ...stackInputSeal(selectorFile, selector), ...inputHashes };
      targetImage = prior.image;
      targetBefore = prior.before;
      // Applying backup settings can recreate that worker during development.
      // Its identity and mounts must stay fixed throughout this app switch.
      if (prior.appSeal !== undefined && prior.before.backup && before.backup) {
        targetBefore = { ...prior.before, backup: before.backup };
      }
      const mounted = JSON.parse(regular(overrideFile)).services;
      backupMoved = mounted.backup !== undefined;
      assertPreserved(targetBefore,before,{ image:before.noticeos.image, added:mounted.noticeos.volumes });
      if (image !== null) {
        if (!IMAGE.test(image)) fail('Use an immutable local release image ID.');
        await verifyPreparedImage({ root, image, currentImage: before.noticeos.image, declared, run, env, inputs });
        targetImage = image;
      }
      await verifyPreparedSchema(run, selector, targetImage, env);
      if (baseModel.value.services.noticeos.image !== targetImage) {
        selected = await pinPreparedImage({ image: targetImage, dir, declared, baseModel: baseModel.value, run, env });
        inputHashes = { ...stackInputSeal(selectorFile, selected), ...inputHashes };
      }
    } else {
      if (active && !selector.files.includes(overrideFile)) fail('This stack uses development mounts owned by another selector.');
      if (!active && model.value.services.noticeos.volumes.some(m => m.target === '/source' || m.target.startsWith('/opt/noticeos/') && m.type !== 'tmpfs')) fail('The app already has conflicting source mounts.');
      // A pulled checkout can require both new packages and migrations. Check the
      // database before even probing images or changing the development override.
      const database = await stackDatabaseCurrent(selector, { root, run, env });
      if (!database.ok) fail(`Development stopped before changing the app. The database: ${database.line}. Retry pnpm os:dev after resolving this.`);
      const ownEnv = dockerEnv(env);
      // Does this image's node_modules match the checkout's lockfile and
      // manifests? No installation mounts, network, scheduler or providers.
      const probe = async (candidate) => {
        const name = `noticeos-dev-check-${randomUUID()}`;
        journal({ phase:'checking-dependencies', resource:name, project:selector.project, image:candidate, source:root });
        let result;
        try { result = await run('docker',['--host',selector.dockerHost,'run','--rm','--name',name,'--network','none','--read-only',
          '--user',model.value.services.noticeos.user ?? '1000:1000','--volume',root+':/source:ro','--entrypoint','node',
          candidate,'/source/deploy/compose/development.mjs','--check'],{ env:ownEnv, timeoutMs:30_000 }); }
        catch { retainLock=true; journal({phase:'recovery-required',resource:name,reason:'dependency probe termination uncertain'}); fail('Dependency check termination is uncertain; retain its resource record and stack lock.'); }
        if (result.timedOut) {
          retainLock = true;
          journal({phase:'recovery-required',resource:name,reason:'dependency probe termination uncertain'});
          fail('Dependency check timed out; retain its owned resource record for recovery.');
        }
        return result;
      };
      targetImage = image ?? before.noticeos.image;
      let checked = await probe(targetImage);
      let rebuilt = false;
      if (checked.code !== 0 && image === null) {
        incompatible = checked.code === DEPENDENCY_MISMATCH;
        // A failed probe can also be transient. Keep a healthy fallback in that case.
        if (!incompatible) out.write('Could not verify the current image’s packages. Building a development image.\n');
        else out.write('The checkout\'s packages changed since the app\'s image was built.\n');
        const { platform } = await stackImageMetadata(run, selector, before.noticeos.image, env);
        targetImage = (await build({ root, dockerHost: selector.dockerHost, platform, run, env, out })).image;
        rebuilt = true;
        checked = await probe(targetImage);
      }
      if (checked.code !== 0) fail('The checkout\'s packages do not match this image. Run pnpm os:dev without --image to build a matching one.');
      const checkedValue=JSON.parse(checked.stdout);
      if(!Number.isSafeInteger(checkedValue.freeBytes) || checkedValue.freeBytes<12*1024**3) fail('Development dependency volumes need 4 GiB headroom while keeping 8 GiB free.');
      const dependencies=checkedValue.dependencies;
      if(dependencies.schema!=='noticeos-development-dependencies/1') fail('Invalid Linux dependency description.');
      const stateSource=before.noticeos.mounts.find(m=>m.target==='/state' && m.type==='bind')?.source;
      const ran=stateSource ? recordedWorkerd(stateSource) : null;
      if(ran && checkedValue.workerd && olderWorkerd(checkedValue.workerd,ran)) {
        fail(`This checkout's packages bring workerd ${checkedValue.workerd}, older than the ${ran} the app last ran. An older workerd can fail on Worker state a newer one wrote, so the app was not changed. `+
          `Check out code whose packages bring workerd ${ran} or newer. Or stop the app, put back a copy of ${path.join(stateSource,'.wrangler')} made before ${ran} ran, and run pnpm os:dev again.`);
      }
      const previousRecord=path.join(dir,`dependencies-${targetImage.slice(7)}.json`);
      const dependencyFile=dependencies.patches ? path.join(dir,`dependencies-with-patches-${targetImage.slice(7)}.json`) : previousRecord;
      const oldOverride = active ? regular(overrideFile) : null;
      previousOverride = oldOverride;
      const backup = oldOverride === null ? undefined : JSON.parse(oldOverride).services?.backup;
      const declare = file => {
        const value = developmentOverride(root,targetImage,{project:selector.project,stateSource,dependencyFile:file});
        return backup ? { ...value, services: { ...value.services, backup } } : value;
      };
      const override = declare(dependencyFile);
      const provenOldMount = dependencies.patches && oldOverride === json(declare(previousRecord));
      if (oldOverride !== null && oldOverride !== json(override) && !provenOldMount &&
        !(rebuilt && JSON.parse(oldOverride).services?.noticeos?.labels?.['cx.noticeos.checkout'] === override.services.noticeos.labels['cx.noticeos.checkout'])) {
        fail('Run pnpm os:prod before selecting another checkout or dependency image.');
      }
      stackAtomic(overrideFile,json(override));
      selected = validateSelector({ ...selector, files:[...selector.files.filter(file=>file!==overrideFile),overrideFile] });
      const afterModel = await stackComposition(run,selected,env);
      // Compared with the stack as declared without development, so a new
      // dependency image may replace the old one's volumes.
      assertDevelopmentComposition(baseModel.value,afterModel.value,override);
      const dependencyBytes=json(dependencies);
      if(fs.existsSync(dependencyFile)) {if(regular(dependencyFile)!==dependencyBytes) fail('The dependency image record changed.');}
      else fs.writeFileSync(dependencyFile,dependencyBytes,{flag:'wx',mode:0o644});
      const listed=await run('docker',['--host',selector.dockerHost,'volume','ls','--filter',`name=^${selector.project}-dev-${targetImage.slice(7,23)}-`,'--format','{{.Name}}'],{env:ownEnv,timeoutMs:20_000});
      if(listed.code!==0 || listed.stdout.length>8192) fail('Dependency volume inventory failed.');
      for(const name of listed.stdout.trim().split('\n').filter(Boolean)) {
        if(!Object.hasOwn(override.volumes,name)) fail('Unexpected dependency volume name.');
        const inspected=await run('docker',['--host',selector.dockerHost,'volume','inspect','--format','{{json .Labels}}',name],{env:ownEnv,timeoutMs:20_000});
        if(inspected.code!==0 || JSON.parse(inspected.stdout)?.['cx.noticeos.dependency-image']!==targetImage) fail('Dependency volume ownership is unknown.');
      }
      for(const relative of ['.local','.wrangler']) {
        const point=path.join(root,relative);
        if(!fs.existsSync(point)) fs.mkdirSync(point,{mode:0o700});
        const stat=fs.lstatSync(point);if(!stat.isDirectory() || stat.isSymbolicLink()) fail('Development state mount points must be regular directories.');
      }
      added = override.services.noticeos.volumes;
      if (!active) stackAtomic(previous,json({ schema:'noticeos-stack-development/1', selectorFile, selector, inputs:Object.fromEntries(Object.entries(inputHashes).filter(([file])=>file!==selectorFile)),
        appSeal: appSeal(baseModel.value), before, image:before.noticeos.image, source:root }));
    }
    if (!stackSameInputs(inputHashes) || !equal(before,await inspectStack(run,selector,env)) ||
      baseModel.seal !== (await stackComposition(run,declared,env)).seal) fail('Stack declarations or containers changed during preparation.');
    journal({ phase:'applying',project:selector.project,source:root,image:targetImage,previousImage:before.noticeos.image,disable,
      expectedAdditionalBytes:4*1024**3,dependencyVolumes:added.filter(m=>m.type==='volume').map(m=>m.source) });
    started = true;
    await up(selected);
    const after = await stackSnapshot(run,selected,env);
    assertPreserved(targetBefore,after,{ image:targetImage, added });
    if (!stackSameInputs(inputHashes)) fail('Stack declarations changed during the app switch.');
    stackAtomic(selectorFile,json(selected));
    const receipt = { schema:'noticeos-stack-development-activation/1', phase:'healthy',mode:disable?'prepared':'development',
      project:selector.project,selectorFile,source:root,image:targetImage,at:new Date().toISOString(),before,after,
      appOnly:true,migrationsApplied:false,addedSourceMounts:added.length };
    journal(receipt);
    out.write(disable ? 'Prepared app image restored; stores stayed in place.\n' : 'Development app follows the checkout; source edits refresh automatically. Stores stayed in place.\n');
    if (backupMoved) out.write('The backup worker still runs the code pnpm os:dev -- --backup gave it; pnpm os:apply returns it to the image installation.env names.\n');
    if (!disable) await removeSuperseded({ selector, current: targetImage, keep: preparedImages(baseModel, previous), run, env, out });
    return receipt;
  } catch (error) {
    if (!started) throw error;
    if (error.uncertain) {
      retainLock = true;
      journal({phase:'recovery-required',reason:'app switch termination uncertain'});
      fail('App switch termination is uncertain; retain the journal and stack lock for recovery.');
    }
    let detail = 'Check the app with pnpm os:logs -- noticeos.';
    try {
      if (!stackSameInputs(inputHashes)) fail('Stack inputs drifted; recovery refused.');
      const current = await stackRecoverySnapshot(run,selected,env);
      for (const s of Object.keys(before).filter(s=>s!=='noticeos')) {
        if (!equal(before[s],current[s])) fail('A sibling changed; recovery refused.');
      }
      const sameApp=(base,extra)=>{try {assertPreserved(base,current,{image:current.noticeos.image,added:extra});return true;}catch{return false;}};
      if(![before.noticeos.image,targetImage].includes(current.noticeos.image) ||
        !(sameApp(before,[]) || sameApp(targetBefore,added))) fail('Unexpected app image or mount drift; recovery refused.');
      const app = current.noticeos;
      detail = `Docker reported noticeos (${[app.state, app.health].filter(Boolean).join(', ')}). ${detail}`;
      if (!disable) {
        const database = await stackDatabaseCurrent(selector, { root, run, env }).catch(() => null);
        if (database && !database.ok) detail += `\nThe database: ${database.line}.`;
      }
      if (active && !disable && (incompatible || before.noticeos.health !== 'healthy')) {
        // Both images mount the same live checkout. Restarting stale packages
        // cannot restore a working app, even if it was healthy before the pull.
        const switched = app.image === targetImage && sameApp(targetBefore,added);
        if (!switched) {
          if (!equal(before,current) || previousOverride === null) fail('The app switch did not settle.');
          stackAtomic(overrideFile,previousOverride);
        }
        journal({ phase:'failed-development', image:app.image, after:current });
        const state = switched ? 'The new development image remains selected.' : 'The previous app was unchanged.';
        throw Object.assign(new Error(`Development startup failed. ${state} ${detail} Retry with pnpm os:dev.`), { settled:true });
      }
      if (previousOverride !== null) stackAtomic(overrideFile, previousOverride);
      await up(selector);
      const recovered = await stackSnapshot(run,selector,env);
      assertPreserved(before,recovered,{ image:before.noticeos.image });
      stackAtomic(selectorFile,oldSelector);
      journal({ phase:'rolled-back',image:before.noticeos.image,after:recovered });
    } catch (recovery) {
      if (recovery.settled) throw recovery;
      retainLock = true;
      journal({ phase:'recovery-required',previousImage:before.noticeos.image });
      fail(`App switch and recovery did not complete; retain the journal and stack lock. ${detail}`);
    }
    fail(`App switch failed; the previous app is healthy again. ${detail}`);
  } finally { fs.closeSync(handle); if (!retainLock) fs.unlinkSync(lock); }
}

export async function main(args = process.argv.slice(2), options = {}) {
  const out = options.out ?? process.stdout; const err = options.err ?? process.stderr;
  if (args.length===1 && ['--help','-h'].includes(args[0])) {out.write(HELP+'\n');return 0;}
  try {
    let selectorFile=path.join(ROOT,'.local/stack.json'); let disable=false; let image=null; let backup=false;
    const seen=new Set(); const argv=args.filter(a=>a!=='--');
    for(let i=0;i<argv.length;i++) {
      const key=argv[i]; if(seen.has(key)) fail(HELP); seen.add(key);
      if(key==='--disable') disable=true;
      else if(key==='--backup') backup=true;
      else if(key==='--config' && argv[i+1]) selectorFile=argv[++i];
      else if(key==='--image' && argv[i+1]) image=argv[++i];
      else fail(HELP);
    }
    if(!path.isAbsolute(selectorFile) || image && !IMAGE.test(image) || backup && (disable || image)) fail(HELP);
    if(backup) await developBackup({ ...options,selectorFile,out });
    else await developStack({ ...options,selectorFile,disable,image,out }); return 0;
  } catch(error) {err.write(error.message+'\n');return 1;}
}
if(invokedDirectly(process.argv[1], import.meta.url)) process.exitCode=await main();
