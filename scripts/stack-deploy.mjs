#!/usr/bin/env node
// Move the installation's app to main, or back to the previous image, after you confirm the plan.
//
// It takes main's published image, checked against this checkout's source,
// or builds main here when none is published (`-- --build` always builds),
// seals a plan, shows it, then applies it. Only the app container changes;
// Postgres and backup stay in place, and no migration is ever applied here.
//
//   pnpm os:update      Move the app to main's image, show the plan, and apply it after you confirm.
//   pnpm os:rollback    Move the app back to the previous image, after you confirm.
//   pnpm os:update -- --apply <plan>  Apply a plan prepared earlier.
//
// When main carries migrations the database has not applied, the update stops
// and names `pnpm os:migrate`. Once the new app is healthy, the update tells
// the installation's Ntasks that the merges it installed went live.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { prepareContainerContext, publicContainerPath } from './container-context.mjs';
import { invokedDirectly } from './invoked-directly.mjs';
import { RELEASE_REPOSITORY, REVISION_LABEL } from './published-image.mjs';
import { CHECKOUT_LABEL, readSelector, validateSelector, parseServices } from './stack-control.mjs';
import { writeStackFile as atomic } from './stack-operation-files.mjs';
import { stackDatabaseCurrent } from './stack-database.mjs';
import { runCommand } from './run-command.mjs';
import { unpackFailed } from './docker-unpack.mjs';

const REVISION = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const IMAGE = /^sha256:[a-f0-9]{64}$/u;
const DIGEST = /^[a-f0-9]{64}$/u;
export { RELEASE_REPOSITORY, REVISION_LABEL };
export const SCHEMA_LABEL = 'cx.noticeos.schema';
const SOURCE_LABEL = 'cx.noticeos.source';
const IMAGE_KIND_LABEL = 'cx.noticeos.image-kind';
/** The label and value that say an image was built for `pnpm os:dev`. */
export const DEVELOPMENT_IMAGE = `${IMAGE_KIND_LABEL}=development-dependencies`;
const GIB = 1024 ** 3;
const SCHEMA_PATH = /^db\/postgres\/(?:migrations\/[^/]+\.sql|roles\.sql|tables\.json)$/u;
const ROLES_PATH = 'db/postgres/roles.sql';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** Where the merges an update installs were merged: the repository Ntasks matches their tasks in. */
export const SOURCE_REPOSITORY = 'notice-cx/NoticeOS';
const DELIVERY_SCHEMA = 'noticeos-stack-delivery/1';
const HELP = 'Usage: pnpm os:update [-- --prepare] [-- --build] [-- --config ABSOLUTE_SELECTOR] [-- --baseline-commit COMMIT] [-- --image sha256:ID]\n       pnpm os:update -- --apply ABSOLUTE_PLAN\n       pnpm os:rollback [-- --prepare]\n       stack-deploy.mjs --build-only --docker-host unix:///absolute/socket --platform linux/arm64|linux/amd64 [--source-url https://github.com/OWNER/REPO]';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const json = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([a],[b]) => a.localeCompare(b))) : item, 2) + '\n';
const fail = message => { throw new Error(message); };
const ownEnv = env => Object.fromEntries(['PATH','HOME','DOCKER_CONFIG','XDG_CONFIG_HOME','TMPDIR','LANG'].filter(key => env[key] !== undefined).map(key => [key, env[key]]));
const composePrefix = selector => ['--host', selector.dockerHost, 'compose', '--project-name', selector.project,
  ...selector.files.flatMap(file => ['-f',file]), '--env-file', selector.envFile];

function regular(file, maximum = 1024 * 1024) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maximum) fail('Deployment input must be a bounded regular file.');
  return fs.readFileSync(file);
}
function directory(selectorFile) {
  const parent = path.dirname(selectorFile);
  const dir = path.join(parent, 'stack-deploy');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail('Deployment storage must be an owned regular directory.');
  return dir;
}
function inputSeal(selectorFile, selector) {
  return Object.fromEntries([selectorFile, ...selector.files, selector.envFile].map(file => [file, hash(regular(file))]));
}
function sameInputs(seal) {
  return Object.entries(seal).every(([file, expected]) => hash(regular(file)) === expected);
}
async function call(run, selector, args, env, label, timeoutMs = 20_000) {
  let result;
  try { result = await run('docker', ['--host', selector.dockerHost, ...args], { env: ownEnv(env), timeoutMs }); }
  catch { throw Object.assign(new Error(`${label} did not complete. Raw subprocess output is withheld.`), { uncertain: true }); }
  if (result.code !== 0) throw Object.assign(new Error(`${label} failed${result.timedOut ? ' or timed out' : ''}. Raw subprocess output is withheld.`), { uncertain: result.timedOut === true });
  return result.stdout;
}
async function compose(run, selector, args, env, label, timeoutMs = 20_000) {
  return call(run, selector, composePrefix(selector).slice(2).concat(args), env, label, timeoutMs);
}
function readJson(raw, label) {
  try { return JSON.parse(raw); } catch { fail(`${label} returned invalid metadata.`); }
}
function metadata(row, project, service) {
  const labels = row?.Config?.Labels ?? {};
  if (!IMAGE.test(row?.Image ?? '') || !/^[a-f0-9]{64}$/u.test(row?.Id ?? '') ||
      labels['com.docker.compose.project'] !== project || labels['com.docker.compose.service'] !== service) fail('Container identity does not match the declared stack.');
  const mounts = (row.Mounts ?? []).map(mount => {
    if (!['bind','volume','tmpfs'].includes(mount.Type) || typeof mount.Source !== 'string' || typeof mount.Destination !== 'string') fail('Container mounts are invalid.');
    return { type: mount.Type, source: mount.Source, target: mount.Destination, writable: mount.RW === true,
      ...(mount.Type==='volume'?{name:mount.Name}:{}), };
  }).sort((a,b) => a.target.localeCompare(b.target));
  return { id: row.Id, image: row.Image, state: row.State?.Status, health: row.State?.Health?.Status ?? null,
    revision: REVISION.test(labels[REVISION_LABEL] ?? '') ? labels[REVISION_LABEL] : null, mounts };
}
async function imageMetadata(run, selector, image, env) {
  if (!IMAGE.test(image)) fail('Use a pinned local image ID.');
  const rows = readJson(await call(run, selector, ['image','inspect',image], env, 'Image inspection'), 'Image inspection');
  if (!Array.isArray(rows) || rows.length !== 1 || rows[0].Id !== image || rows[0].Os !== 'linux' || !['arm64','amd64'].includes(rows[0].Architecture)) fail('The pinned Linux application image is unavailable.');
  const labels = rows[0].Config?.Labels ?? {};
  return { id: image, platform: `linux/${rows[0].Architecture}`,
    revision: REVISION.test(labels[REVISION_LABEL] ?? '') ? labels[REVISION_LABEL] : null,
    schema: DIGEST.test(labels[SCHEMA_LABEL] ?? '') ? labels[SCHEMA_LABEL] : null,
    source: DIGEST.test(labels[SOURCE_LABEL] ?? '') ? labels[SOURCE_LABEL] : null };
}
/**
 * Whether the app answers its own health check within `waitMs`. Docker
 * reports none for a container whose image was published without one, and
 * such an installation could otherwise never be updated.
 */
async function answersHealthy(run, selector, id, env, waitMs) {
  for (const deadline = Date.now() + waitMs;;) {
    const result = await run('docker', ['--host', selector.dockerHost, 'exec', id, 'node', 'deploy/compose/health.mjs'], { env: ownEnv(env), timeoutMs: 20_000 }).catch(() => null);
    if (result?.code === 0) return true;
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => { setTimeout(resolve, 2000); });
  }
}
async function snapshot(run, selector, env, { healthWaitMs = 90_000 } = {}) {
  const inventory = parseServices(await compose(run, selector, ['ps','--all','--format','json'], env, 'Stack inspection'), selector.project);
  const result = {};
  for (const [service, { id }] of inventory) {
    const rows = readJson(await call(run, selector, ['inspect',id], env, 'Container inspection'), 'Container inspection');
    if (!Array.isArray(rows) || rows.length !== 1) fail('Container inspection returned an ambiguous identity.');
    const row = metadata(rows[0], selector.project, service);
    result[service] = row;
    const unreported = service === 'noticeos' && row.state === 'running' && row.health === null;
    if (row.state !== 'running' || row.health !== 'healthy' && !(unreported && await answersHealthy(run, selector, id, env, healthWaitMs))) {
      const health = row.health ? `, ${row.health}` : '';
      throw Object.assign(new Error(`${service} is ${row.state}${health}; an update needs every service running and healthy. pnpm os:logs -- ${service} shows why.`), { service });
    }
  }
  return result;
}
function unchanged(before, after, { appMayChange = false } = {}) {
  if (Object.keys(before).sort().join() !== Object.keys(after).sort().join()) return false;
  return Object.entries(before).every(([service, row]) => service === 'noticeos' && appMayChange
    ? json(row.mounts) === json(after[service].mounts)
    : row.id === after[service].id && row.image === after[service].image && json(row.mounts) === json(after[service].mounts));
}
async function composition(run, selector, env) {
  const raw = await compose(run, selector, ['config','--format','json'], env, 'Compose validation');
  const value = readJson(raw, 'Compose validation');
  const app = value?.services?.noticeos;
  if (!app || app.build || app.pre_start || app.post_start || app.pre_stop || app.post_stop || app.volumes_from ||
      app.deploy?.replicas !== undefined && app.deploy.replicas !== 1) fail('The application declaration must use one prepared image without lifecycle hooks.');
  if (app.read_only !== true || !Array.isArray(app.volumes) || app.volumes.some(mount => !mount.source)) fail('The application needs its existing explicit mounts and read-only image.');
  return { value, seal: hash(json(value)) };
}
async function git(run, root, args) {
  const result = await run('git', args, { cwd: root, timeoutMs: 20_000 });
  if (result.code !== 0) fail('The committed source could not be verified.');
  return result.stdout;
}
async function sourceTree(run, root, ref = 'main') {
  const commit = (await git(run, root, ['rev-parse','--verify',`${ref}^{commit}`])).trim();
  if (!REVISION.test(commit)) fail('The source revision is invalid.');
  const raw = await git(run, root, ['ls-tree','-r','-z','--full-tree',commit]);
  const files = raw.split('\0').filter(Boolean).map(line => {
    const [metadata, file] = line.split('\t');
    const [mode, kind, object] = metadata.split(' ');
    return { file, mode, kind, object };
  }).filter(row => publicContainerPath(row.file));
  if (files.some(row => row.kind !== 'blob' || !['100644','100755'].includes(row.mode))) fail('Container source cannot contain symlinks or nested repositories.');
  const schema = hash(json(files.filter(row => SCHEMA_PATH.test(row.file)).map(row => [row.file,row.object]).sort()));
  return { commit, files, schema };
}
async function currentSource(run, root) {
  const source = await sourceTree(run, root);
  if ((await git(run, root, ['rev-parse','HEAD'])).trim() !== source.commit ||
      (await git(run, root, ['status','--porcelain'])).trim()) fail('Deploy from a clean checkout at main. Commit verified changes first.');
  return source;
}
function sealedPlan(selectorFile, body) {
  const dir = directory(selectorFile);
  const bytes = json(body);
  const file = path.join(dir, `${hash(bytes)}.json`);
  fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
  return { ...body, file };
}
export function readDeploymentPlan(file) {
  if (!path.isAbsolute(file)) fail('Use an absolute prepared plan path.');
  const bytes = regular(file);
  if (path.basename(file) !== `${hash(bytes)}.json`) fail('The prepared deployment plan changed after review.');
  const plan = readJson(bytes.toString(), 'Deployment plan');
  if (plan.schema !== 'noticeos-stack-deploy/1' || !REVISION.test(plan.commit ?? '') || !IMAGE.test(plan.image ?? '') || !IMAGE.test(plan.previous?.image ?? '') ||
      !(DIGEST.test(plan.source ?? '') || plan.rollback === true && plan.legacySource === true && plan.source === null) ||
      !DIGEST.test(plan.schemaHash ?? '') || !path.isAbsolute(plan.root ?? '') || !path.isAbsolute(plan.selectorFile ?? '')) fail('The prepared deployment plan is invalid.');
  validateSelector(plan.selector);
  return plan;
}

/** Labels a published image carries besides its provenance. */
const OCI_SOURCE_LABEL = 'org.opencontainers.image.source';

/**
 * The public build inputs of the committed source, copied into `parent` and
 * checked blob by blob against the commit, and the hash of their manifest:
 * the same bytes, and so the same hash, wherever the same commit is prepared.
 */
async function committedContext(run, root, source, parent) {
  const context = prepareContainerContext({ root, destination: path.join(parent, 'context'), files: source.files.map(row => row.file) });
  const algorithm = (await git(run, root, ['rev-parse','--show-object-format'])).trim();
  if (!['sha1','sha256'].includes(algorithm)) fail('Unsupported Git object format.');
  for (const row of source.files) {
    const bytes = regular(path.join(context.directory,row.file), 64 * 1024 * 1024);
    const blob = createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (blob !== row.object) fail('The public build input changed while preparing the committed source.');
  }
  if (context.version?.commit !== source.commit || context.version.modified) fail('The image source version does not match the committed source.');
  return { directory: context.directory, manifest: hash(regular(path.join(context.directory,'container-source.json'), 10 * 1024 * 1024)) };
}

/** Build artifact only: no container inventory, endpoints or database access. */
export async function buildApplicationImage({ root = ROOT, dockerHost, platform, run = runCommand,
  env = process.env, out = process.stdout, sourceUrl = null, timeoutMs = 600_000 } = {}) {
  const selector = validateSelector({ project: 'build', files: ['/unused/compose'], envFile: '/unused/env', dockerHost });
  if (!['linux/arm64','linux/amd64'].includes(platform)) fail('Use an explicit supported Linux platform.');
  if (sourceUrl !== null && !/^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/u.test(sourceUrl)) fail('The source URL names a GitHub repository.');
  const source = await currentSource(run, root);
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'noticeos-stack-image-'));
  let retain = false;
  try {
    const stats = fs.statfsSync(parent);
    if (stats.bavail * stats.bsize < 12 * GIB) fail('Image preparation needs 4 GiB headroom while keeping 8 GiB free.');
    out.write(`Building main ${source.commit.slice(0,12)}; free ${stats.bavail * stats.bsize} bytes, expected additional allocation 4 GiB.\n`);
    const context = await committedContext(run, root, source, parent);
    const manifest = context.manifest;
    const iid = path.join(parent, 'image.id');
    let result;
    try { result = await run('docker', ['--host',selector.dockerHost,'build','--platform',platform,
      '--file',path.join(context.directory,'deploy/compose/Dockerfile'), '--iidfile',iid,
      '--label',`${REVISION_LABEL}=${source.commit}`, '--label',`${SCHEMA_LABEL}=${source.schema}`,
      '--label',`${SOURCE_LABEL}=${manifest}`, ...(sourceUrl ? ['--label',`${OCI_SOURCE_LABEL}=${sourceUrl}`] : []),
      '--tag',`noticeos-local:${source.commit}`,context.directory],
    // The build's own output is the only account of a failure. It is safe to
    // show: the context holds the public allowlist only, and no build arguments.
    { env: ownEnv(env), timeoutMs, inherit: true }); }
    catch { retain = true; fail(`Application image build did not terminate reliably. Existing services were untouched. Build context retained at ${parent}.`); }
    retain = result.timedOut === true;
    if (result.code !== 0) fail(`Application image build failed; Docker's output above says why. Existing services were untouched.${retain ? ` Build context retained at ${parent}.` : ''}`);
    const image = await imageMetadata(run, selector, regular(iid,256).toString().trim(), env);
    if (image.revision !== source.commit || image.schema !== source.schema || image.source !== manifest) fail('Prepared image metadata does not match its committed source.');
    return { commit: source.commit, image: image.id, source: manifest, schemaHash: source.schema, platform };
  } finally { if (!retain) fs.rmSync(parent, { recursive: true, force: true }); }
}

/**
 * main's published image, pulled for `platform`, or null when there is none
 * to pull (not published yet, or the registry unreachable). A pulled image is
 * used only when its labels name this checkout's main commit, its schema, and
 * the hash of the public build inputs this checkout prepares for that commit:
 * the image was built from exactly this source. Anything else refuses.
 */
export async function pullReleaseImage({ root = ROOT, dockerHost, platform, run = runCommand, env = process.env, out = process.stdout,
  inputs = committedInputs, repository = RELEASE_REPOSITORY } = {}) {
  const selector = validateSelector({ project: 'build', files: ['/unused/compose'], envFile: '/unused/env', dockerHost });
  const { source, manifest } = await inputs(run, root);
  const reference = `${repository}:${source.commit}`;
  out.write(`Fetching main ${source.commit.slice(0,12)}'s published image.\n`);
  let pulled;
  try { pulled = await run('docker', ['--host',dockerHost,'pull','--quiet','--platform',platform,reference], { env: ownEnv(env), timeoutMs: 900_000 }); }
  catch { pulled = { code: 1 }; }
  // Building here would need still more of the same disk.
  if (unpackFailed(pulled)) fail('Docker could not unpack the published image; the disk it keeps images on may be full. Nothing was changed.');
  if (pulled.code !== 0) return null;
  const id = (await call(run, selector, ['image','inspect','--format','{{.Id}}',reference], env, 'Image inspection')).trim();
  const image = await imageMetadata(run, selector, id, env);
  if (image.revision !== source.commit || image.schema !== source.schema || image.source !== manifest || image.platform !== platform) {
    fail(`The published image for main ${source.commit.slice(0,12)} was not built from this checkout's source; nothing was changed. Add -- --build to build it here.`);
  }
  return { commit: source.commit, image: id, source: manifest, schemaHash: source.schema, platform };
}

/** main's committed source and the hash of its public build inputs, prepared in a temporary folder. */
async function committedInputs(run, root) {
  const source = await currentSource(run, root);
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'noticeos-release-check-'));
  try { return { source, manifest: (await committedContext(run, root, source, parent)).manifest }; }
  finally { fs.rmSync(parent, { recursive: true, force: true }); }
}

/** main's image: the published one when there is one for this exact commit, else built here; `build` skips the registry. */
export async function mainImage({ build = false, pull = pullReleaseImage, make = buildApplicationImage, out = process.stdout, ...options } = {}) {
  if (!build) {
    const published = await pull({ ...options, out });
    if (published) return published;
    out.write('No published image for this commit yet (it appears a few minutes after CI passes on main), or the registry is unreachable; building it here instead.\n');
  }
  return make({ ...options, out });
}

/**
 * An image for `pnpm os:dev` built from this checkout as it is, uncommitted
 * edits included: in development the app runs the mounted checkout, so the
 * image supplies only its Linux dependencies, and the backup worker's code
 * after `pnpm os:dev -- --backup`. It carries no source provenance and is
 * never an `os:update` target.
 */
export async function buildDevelopmentImage({ root = ROOT, dockerHost, platform, run = runCommand,
  env = process.env, out = process.stdout } = {}) {
  const selector = validateSelector({ project: 'build', files: ['/unused/compose'], envFile: '/unused/env', dockerHost });
  if (!['linux/arm64','linux/amd64'].includes(platform)) fail('Use an explicit supported Linux platform.');
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'noticeos-dev-image-'));
  let retain = false;
  try {
    const stats = fs.statfsSync(parent);
    if (stats.bavail * stats.bsize < 12 * GIB) fail('Image preparation needs 4 GiB headroom while keeping 8 GiB free.');
    out.write('Building the checkout\'s packages into a development image; this takes a few minutes.\n');
    const context = prepareContainerContext({ root, destination: path.join(parent, 'context') });
    const iid = path.join(parent, 'image.id');
    let result;
    try { result = await run('docker', ['--host',selector.dockerHost,'build','--platform',platform,
      '--file',path.join(context.directory,'deploy/compose/Dockerfile'), '--iidfile',iid,
      '--label',DEVELOPMENT_IMAGE,
      ...(context.version ? ['--label',`${CHECKOUT_LABEL}=${context.version.commit}${context.version.modified ? '+edits' : ''}`] : []),
      '--tag','noticeos-dev:latest',context.directory],
    { env: ownEnv(env), timeoutMs: 600_000, inherit: true }); }
    catch { retain = true; fail(`Development image build did not terminate reliably. Existing services were untouched. Build context retained at ${parent}.`); }
    retain = result.timedOut === true;
    if (result.code !== 0) fail(`Development image build failed; Docker's output above says why. Existing services were untouched.${retain ? ` Build context retained at ${parent}.` : ''}`);
    const image = await imageMetadata(run, selector, regular(iid,256).toString().trim(), env);
    return { image: image.id, platform: image.platform };
  } finally { if (!retain) fs.rmSync(parent, { recursive: true, force: true }); }
}

/** Prepare a reviewable deployment without changing any service. */
export async function prepareDeployment({ root = ROOT, selectorFile, baselineCommit = null, rollback = false, preparedImage = null, build = false,
  run = runCommand, env = process.env, out = process.stdout, database = stackDatabaseCurrent, image = mainImage, healthWaitMs } = {}) {
  const selector = readSelector(selectorFile);
  const inputHashes = inputSeal(selectorFile, selector);
  let before;
  try { before = await snapshot(run, selector, env, { healthWaitMs }); }
  catch (error) {
    // An app whose database lacks this code's migrations refuses to start.
    if (error.service !== 'noticeos') throw error;
    const current = await database(selector, { root, run, env }).catch(() => null);
    if (current && !current.ok) error.message += `\nThe database: ${current.line}`;
    throw error;
  }
  const model = await composition(run, selector, env);
  if (model.value.services.noticeos.environment?.NOTICEOS_CONTAINER_MODE === 'development') fail('The app runs from live source. Run pnpm os:prod first, then update.');
  const old = await imageMetadata(run, selector, before.noticeos.image, env);
  const source = await currentSource(run, root);
  const dir = directory(selectorFile);
  let target;
  if (rollback) {
    const previous = readJson(regular(path.join(dir, 'previous.json')).toString(), 'Previous deployment');
    if (previous.schema !== 'noticeos-stack-previous/1' || previous.selectorFile !== selectorFile || previous.activeImage !== old.id) fail('No matching previous application deployment is recorded.');
    const image = await imageMetadata(run, selector, previous.image, env);
    if ((image.schema && image.schema !== source.schema) || previous.schemaHash !== source.schema) fail('The database schema changed since the previous image; a rollback would run older code on it. Nothing was changed.');
    if (image.revision && image.revision !== previous.commit || image.source && image.source !== previous.source) fail('The previous image does not match its recorded provenance.');
    target = { commit: previous.commit, image: image.id, source: previous.source, legacySource: previous.source === null, schemaHash: source.schema };
  } else {
    const baseline = old.schema ?? (baselineCommit ? (await sourceTree(run, root, baselineCommit)).schema : null);
    if (baseline === null) fail('The running image has no schema revision. For this first update, name its recorded source with --baseline-commit.');
    if (!old.revision && baselineCommit) old.revision = (await sourceTree(run, root, baselineCommit)).commit;
    if (!old.revision) fail('Name the recorded running source with --baseline-commit so rollback has an exact source revision.');
    if (baseline !== source.schema) {
      // Roles are set at the database's first start, so a change to them is
      // operator maintenance; migrations are applied with pnpm os:migrate first.
      const roles = tree => tree.files.find(row => row.file === ROLES_PATH)?.object ?? null;
      if (roles(await sourceTree(run, root, old.revision)) !== roles(source)) fail('main changes the Postgres roles; that is operator maintenance (db/postgres/host/README.md). Nothing was changed.');
      const current = await database(selector, { root, run, env });
      if (!current.ok) fail(`main carries database changes the database does not have yet: ${current.line}. Then run the update again; it applies no migrations. Nothing was changed.`);
    }
    if (preparedImage) {
      const image = await imageMetadata(run, selector, preparedImage, env);
      if (image.revision !== source.commit || image.schema !== source.schema || !image.source || image.platform !== old.platform) fail('Prepared image does not match main and the current platform/schema.');
      target = { commit: source.commit, image: image.id, source: image.source, schemaHash: source.schema };
    } else target = await image({ build, root, dockerHost: selector.dockerHost, platform: old.platform, run, env, out });
  }
  if (!sameInputs(inputHashes)) fail('Stack declarations changed during preparation; prepare a new plan.');
  return sealedPlan(selectorFile, { schema: 'noticeos-stack-deploy/1', rollback, root, selectorFile, selector, inputHashes,
    compositionHash: model.seal, before, previous: { ...old, image: old.id }, ...target, preparedAt: new Date().toISOString() });
}

/**
 * What Docker reports for an app that did not become healthy. Its last log
 * lines, which say why, are kept in `file`: recovery removes the container.
 */
async function describeFailedApp(run, selector, env, file) {
  const said = 'the new app did not become healthy';
  try {
    const { id } = parseServices(await compose(run, selector, ['ps','--all','--format','json'], env, 'Failed app inspection'), selector.project).get('noticeos');
    const [{ State: state, RestartCount: restarts }] = readJson(await call(run, selector, ['inspect',id], env, 'Failed app inspection'), 'Failed app inspection');
    const reported = state.Status === 'running' ? `running, ${state.Health?.Status ?? 'with no health check'}` : `${state.Status}, exit code ${state.ExitCode}`;
    const logs = await run('docker', ['--host', selector.dockerHost, 'logs','--tail','200',id], { env: ownEnv(env), timeoutMs: 20_000 });
    atomic(file, `${logs.stdout ?? ''}${logs.stderr ?? ''}`);
    return `${said} (Docker reported it ${reported}${restarts ? `, restarts: ${restarts}` : ''}). Its last log lines are in ${file}`;
  } catch { return said; }
}

/** Reasons the job gives when no signal reached Ntasks; after any other, whether Ntasks applied the batch it was sending is unknown. */
const UNSENT = new Set(['not-connected', 'refused', 'invalid-input', 'configuration', 'rate-limited', 'access', 'redirect', 'dns', 'address-not-approved', 'not-supported']);
/** Ntasks's answer, in a sentence, when it was not told. */
function untold(answer) {
  if (answer?.reason === 'not-connected') return 'no task service is connected (Settings → Task projects)';
  if (answer?.reason === 'refused' && typeof answer.detail === 'string') {
    return answer.detail.replace(/[\u0000-\u001f\u007f]/gu, ' ').replace(/^refused:\s*/u, '').replace(/\.$/u, '').slice(0, 300);
  }
  if (answer?.reason === 'refused') return 'Ntasks refused it';
  if (answer?.reason === 'ingest') return 'the app\'s ingest did not answer';
  return typeof answer?.reason === 'string' && /^[a-z-]{1,40}$/u.test(answer.reason) ? `Ntasks did not answer (${answer.reason})` : 'the report job gave no answer';
}

/**
 * The commit `delivery.json` says Ntasks was told every merge up to; null when
 * there is no record or it is not one this stack wrote. Throws when the file is
 * there but cannot be read, so an unread checkpoint is never replaced.
 */
function deliveryCheckpoint(record, plan) {
  let raw;
  try { raw = regular(record).toString(); } catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
  let saved = null;
  try { saved = JSON.parse(raw); } catch { return null; }
  return saved?.schema === DELIVERY_SCHEMA && saved.selectorFile === plan.selectorFile && REVISION.test(saved.commit ?? '') ? saved.commit : null;
}
const checkpointBytes = (plan, commit) => json({ schema: DELIVERY_SCHEMA, selectorFile: plan.selectorFile, commit, savedAt: new Date().toISOString() });
/** Records that Ntasks was told every merge up to `commit`; a later update starts there. Never throws. */
function saveCheckpoint(record, plan, commit, persist) {
  try { persist(record, checkpointBytes(plan, commit)); }
  catch { /* The checkpoint stays where it was, so the next update sends these again. */ }
}

/**
 * Tells Ntasks that every commit on main the new image holds, since the
 * checkpoint, went live: one update's merges when every report reached it,
 * and the earlier ones again when one did not. The checkpoint moves only
 * once Ntasks took every batch. Never throws; says when Ntasks was not told,
 * or may not have been. An update to the running source sends again what an
 * earlier report did not confirm.
 */
async function reportInstalled(plan, appContainer, record, { run, env, out, persist }) {
  const later = 'Any task it did not mark Live stays at Merged until a later update reports it.';
  // Nothing reached Ntasks: a Git step or the job said so.
  const notTold = reason => out.write(`Ntasks was not told about this update: ${reason}. Its tasks stay at Merged until a later update reports them.\n`);
  // Something may have reached Ntasks; the checkpoint stays, so a later update sends it all again.
  const unconfirmed = (reason, answer = null) => {
    const sent = Number.isSafeInteger(answer?.commitsTold) && answer.commitsTold > 0 && Number.isSafeInteger(answer.moved) ? answer : null;
    out.write(sent ? `Ntasks confirmed ${sent.commitsTold} of the merges this update installed before it stopped: ${reason}. It marked ${sent.moved} task${sent.moved === 1 ? '' : 's'} Live; whether it took the rest is unknown. ${later}\n`
      : `Ntasks may not have been told about this update: ${reason}. ${later}\n`);
  };
  try {
    // A shallow checkout can hide merges between the checkpoint and main, or
    // the checkpoint's ancestry, so its range is never taken as complete.
    const shallow = await run('git', ['rev-parse','--is-shallow-repository'], { cwd: plan.root, timeoutMs: 20_000 });
    if (shallow.code !== 0 || shallow.stdout.trim() !== 'false') return notTold('this checkout holds only part of main\'s history; `git fetch --unshallow` lets the next update report these merges');
    let saved;
    try { saved = deliveryCheckpoint(record, plan); } catch { return notTold('its delivery checkpoint (stack-deploy/delivery.json) cannot be read'); }
    // `saved..commit` lists what the new image holds and the checkpoint does
    // not, even when main's history no longer contains the checkpoint.
    const since = saved ?? plan.previous.revision;
    if (!REVISION.test(since ?? '')) return notTold('the image it replaced records no source revision');
    const listed = await run('git', ['rev-list',`${since}..${plan.commit}`], { cwd: plan.root, timeoutMs: 20_000 });
    const commits = listed.code === 0 ? listed.stdout.split('\n').filter(Boolean) : [];
    if (listed.code !== 0 || commits.some(commit => !REVISION.test(commit))) return notTold(`this checkout cannot list the merges since ${since.slice(0,12)}`);
    if (!commits.length) { saveCheckpoint(record, plan, plan.commit, persist); return; }
    let result = null;
    try {
      result = await run('docker', ['--host', plan.selector.dockerHost, 'exec', '--interactive', appContainer, 'node', 'deploy/compose/entrypoint.mjs', 'report-delivery'],
        { env: ownEnv(env), timeoutMs: 30_000 + 25_000 * Math.ceil(commits.length / 100),
          stdin: JSON.stringify({ repository: SOURCE_REPOSITORY, stage: 'live', commits }) });
    } catch { result = null; }
    // A report that failed leaves the checkpoint where it was.
    if (result?.timedOut === true) return unconfirmed('the report did not finish in time');
    let answer = null;
    try { answer = JSON.parse(String(result?.stdout ?? '').trim().split('\n').at(-1)); } catch { answer = null; }
    if (answer?.told !== true || !Number.isSafeInteger(answer.moved)) {
      return UNSENT.has(answer?.reason) && !answer?.commitsTold ? notTold(untold(answer)) : unconfirmed(untold(answer), answer);
    }
    saveCheckpoint(record, plan, plan.commit, persist);
    const merges = commits.length === 1 ? '1 merge' : `${commits.length} merges`;
    out.write(`Told Ntasks that ${merges} went live; it marked ${answer.moved} task${answer.moved === 1 ? '' : 's'} Live.\n`);
  } catch { try { unconfirmed('the report stopped before Ntasks answered'); } catch { /* The update is done whatever this terminal accepts. */ } }
}

/**
 * Revalidates the reviewed target, recreates only noticeos with pinned images
 * and, after an update (not a rollback) succeeded, tells Ntasks what it
 * installed. The report runs outside recovery, so nothing it does can fail or
 * roll back the update, and before the stack lock is released, so two
 * updates' reports never interleave.
 */
export async function applyDeployment(file, { run = runCommand, env = process.env, out = process.stdout, persist = atomic, healthWaitMs } = {}) {
  const plan = readDeploymentPlan(file);
  const dir = directory(plan.selectorFile);
  const lock = path.join(dir, 'lock');
  let handle;
  try { handle = fs.openSync(lock, 'wx', 0o600); } catch { fail('Another deployment holds the stack lock. Inspect its journal before recovery.'); }
  const active = path.join(dir, 'current.json');
  const previousFile = path.join(dir,'previous.json');
  const deliveryRecord = path.join(dir, 'delivery.json');
  let selectorWritten = false; let activeWritten = false; let previousWritten = false; let started = false; let retainLock = false; let deployed = null;
  let oldSelectorBytes; let oldActive; let oldPrevious; let selected; let activeBytes; let selectorBytes; let previousBytes;
  const journal = value => persist(path.join(dir,'journal.json'),json(value));
  const recoveryJournal = value => { try { journal(value); } catch { /* Recovery still runs when evidence storage fails. */ } };
  const pinned = image => {
    const override = path.join(dir, `image-${image.slice(7)}.json`);
    const bytes = json({ services: { noticeos: { image, pull_policy: 'never' } } });
    if (fs.existsSync(override)) {
      if (regular(override).toString() !== bytes) fail('A pinned image declaration changed.');
    } else fs.writeFileSync(override, bytes, { flag: 'wx', mode: 0o600 });
    return validateSelector({ ...plan.selector, files: [...plan.selector.files.filter(item => item !== active), override] });
  };
  const up = selector => compose(run, selector, ['up','--detach','--no-deps','--no-build','--pull','never','--force-recreate','--wait','--wait-timeout','90','noticeos'], env, 'Application update', 130_000);
  const restoreOwnedDeclarations = () => {
    if (selectorWritten) {
      if (regular(plan.selectorFile).toString() !== selectorBytes) fail('The selector changed during deployment; automatic recovery refused.');
      persist(plan.selectorFile, oldSelectorBytes); selectorWritten = false;
    }
    if (activeWritten) {
      if (regular(active).toString() !== activeBytes) fail('The image declaration changed during deployment; automatic recovery refused.');
      if (oldActive !== null) persist(active, oldActive); else fs.unlinkSync(active);
      activeWritten = false;
    }
    if (previousWritten) {
      if (regular(previousFile).toString() !== previousBytes) fail('The rollback record changed during deployment; automatic recovery refused.');
      if (oldPrevious !== null) persist(previousFile,oldPrevious); else fs.unlinkSync(previousFile);
      previousWritten = false;
    }
  };
  try {
    fs.writeFileSync(handle, json({ pid: process.pid, plan: file }));
    if (!sameInputs(plan.inputHashes) || json(readSelector(plan.selectorFile)) !== json(plan.selector)) fail('Stack declarations changed after review; prepare a new plan.');
    oldSelectorBytes = regular(plan.selectorFile);
    oldActive = fs.existsSync(active) ? regular(active) : null;
    oldPrevious = fs.existsSync(previousFile) ? regular(previousFile) : null;
    const source = await currentSource(run, plan.root);
    if ((!plan.rollback && source.commit !== plan.commit) || source.schema !== plan.schemaHash) fail('Main or its schema changed after review; prepare a new plan.');
    const before = await snapshot(run, plan.selector, env, { healthWaitMs });
    if (!unchanged(plan.before,before)) fail('Stack containers changed after review; prepare a new plan.');
    const beforeConfig = await composition(run,plan.selector,env);
    if (beforeConfig.seal !== plan.compositionHash) fail('Effective Compose configuration changed after review.');
    const image = await imageMetadata(run,plan.selector,plan.image,env);
    if ((!plan.rollback && (image.revision !== plan.commit || image.schema !== plan.schemaHash || image.source !== plan.source)) ||
        (plan.rollback && image.schema && image.schema !== plan.schemaHash)) fail('The prepared image no longer matches the reviewed source.');
    await imageMetadata(run,plan.selector,plan.previous.image,env);
    selected = pinned(plan.image);
    // Compare before writing the selector, including on the second deployment.
    const afterConfig = (await composition(run,selected,env)).value;
    beforeConfig.value.services.noticeos.image = plan.image;
    beforeConfig.value.services.noticeos.pull_policy = 'never';
    if (json(beforeConfig.value) !== json(afterConfig)) fail('The image override changed more than the application image.');
    if (!sameInputs(plan.inputHashes) || !unchanged(before,await snapshot(run,plan.selector,env,{ healthWaitMs }))) fail('Stack inputs or containers changed during preflight.');
    // The first update that reports saves the replaced image's revision as the
    // checkpoint before anything changes, so no later failure or stop loses the
    // merges after it. Like the journal, an update that cannot save it stops here.
    if (!plan.rollback) {
      let saved;
      try { saved = deliveryCheckpoint(deliveryRecord, plan); }
      catch { fail('The delivery checkpoint (stack-deploy/delivery.json) cannot be read; nothing was changed.'); }
      if (saved === null && REVISION.test(plan.previous.revision ?? '')) {
        try { persist(deliveryRecord, checkpointBytes(plan, plan.previous.revision)); }
        catch { fail('The delivery checkpoint could not be saved beside the stack; nothing was changed.'); }
      }
    }
    journal({ phase:'applying',plan:file,previousImage:plan.previous.image,targetImage:plan.image });
    started = true;
    out.write(`Updating ${selected.project}/noticeos to ${plan.commit.slice(0,12)}.\n`);
    try { await up(selected); } catch (error) { throw Object.assign(error, { service: 'noticeos' }); }
    const after = await snapshot(run, selected, env, { healthWaitMs });
    if (!unchanged(before,after,{appMayChange:true}) || after.noticeos.image !== plan.image) fail('Post-update identity or mounts do not match the reviewed application update.');
    if (!sameInputs(plan.inputHashes)) fail('Stack declarations changed during deployment.');
    activeBytes = json({ services: { noticeos: { image: plan.image, pull_policy: 'never' } } });
    selected = validateSelector({ ...plan.selector, files: [...plan.selector.files.filter(item => item !== active), active] });
    selectorBytes = json(selected);
    persist(active,activeBytes); activeWritten = true;
    persist(plan.selectorFile,selectorBytes); selectorWritten = true;
    previousBytes = json({ schema:'noticeos-stack-previous/1',selectorFile:plan.selectorFile,activeImage:plan.image,
      image:plan.previous.image,commit:plan.previous.revision,source:plan.previous.source,schemaHash:plan.schemaHash });
    persist(previousFile,previousBytes); previousWritten = true;
    journal({ phase:'healthy',plan:file,commit:plan.commit,image:plan.image,appContainer:after.noticeos.id });
    out.write(`Deployed ${plan.commit.slice(0,12)}; databases and backup containers stayed in place.\n`);
    deployed = { commit:plan.commit,image:plan.image,appContainer:after.noticeos.id };
    return deployed;
  } catch (error) {
    if (!started) throw error;
    if (error.uncertain) {
      retainLock = true;
      recoveryJournal({ phase:'recovery-required',plan:file,previousImage:plan.previous.image,reason:'command termination uncertain' });
      fail('Application update did not terminate reliably. Automatic recovery refused; retain the journal for operator recovery.');
    }
    const reason = error.service === 'noticeos' ? await describeFailedApp(run, selected, env, path.join(dir,'failed-app.log')) : error.message.replace(/\.$/u,'');
    recoveryJournal({ phase:'recovering',plan:file,previousImage:plan.previous.image,reason });
    try {
      restoreOwnedDeclarations();
      if (!sameInputs(plan.inputHashes)) fail('Stack declarations changed; automatic recovery refused.');
      const current = await snapshotForRecovery(run,plan.selector,env);
      if (!unchanged(plan.before,current,{appMayChange:true}) || ![plan.previous.image,plan.image].includes(current.noticeos.image)) fail('Unrelated containers, application image or mounts changed; automatic recovery refused.');
      const previous = pinned(plan.previous.image);
      await up(previous);
      const recovered = await snapshot(run,previous,env,{ healthWaitMs });
      if (!unchanged(plan.before,recovered,{appMayChange:true}) || recovered.noticeos.image !== plan.previous.image) fail('Previous application did not return with its original mounts.');
      recoveryJournal({ phase:'rolled-back',plan:file,image:plan.previous.image,appContainer:recovered.noticeos.id,reason });
    } catch {
      retainLock = true;
      recoveryJournal({ phase:'recovery-required',plan:file,previousImage:plan.previous.image,reason });
      fail(`Application update failed: ${reason}. Recovery did not complete either. Keep the journal and previous image for operator recovery.`);
    }
    fail(`Application update failed: ${reason}. The previous image is healthy again.`);
  } finally {
    if (deployed && !plan.rollback) {
      try { await reportInstalled(plan, deployed.appContainer, deliveryRecord, { run, env, out, persist }); }
      catch { /* The update is done; telling Ntasks never changes that. */ }
    }
    fs.closeSync(handle); if (!retainLock) fs.unlinkSync(lock);
  }
}
async function snapshotForRecovery(run,selector,env) {
  // A failed app may be unhealthy; identity/mount checks still protect siblings.
  const inventory = parseServices(await compose(run,selector,['ps','--all','--format','json'],env,'Recovery inspection'),selector.project);
  const result = {};
  for (const [service,{id}] of inventory) {
    const rows = readJson(await call(run,selector,['inspect',id],env,'Recovery container inspection'),'Recovery container inspection');
    if (!Array.isArray(rows) || rows.length !== 1) fail('Recovery identity is ambiguous.');
    result[service] = metadata(rows[0],selector.project,service);
  }
  return result;
}
export { committedInputs as stackCommittedInputs, imageMetadata as stackImageMetadata, snapshot as stackSnapshot, snapshotForRecovery as stackRecoverySnapshot,
  composition as stackComposition, compose as stackCompose, atomic as stackAtomic,
  inputSeal as stackInputSeal, sameInputs as stackSameInputs };
const ask = async (question) => {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try { return (await prompt.question(question)).trim(); } finally { prompt.close(); }
};
export async function main(argv=process.argv.slice(2),options={}) {
  const out=options.out ?? process.stdout; const err=options.err ?? process.stderr;
  const interactive=options.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const question=options.question ?? ask;
  if (argv.length===1 && ['--help','-h'].includes(argv[0])) {out.write(HELP+'\n');return 0;}
  try {
    let selectorFile=path.join(ROOT,'.local/stack.json');
    let apply=null; let baselineCommit=null; let rollback=false; let preparedImage=null;
    let buildOnly=false; let dockerHost=null; let platform=null; let sourceUrl=null; let build=false;
    const args=argv.filter(value=>value!=='--'); const seen=new Set();
    for(let i=0;i<args.length;i++) {
      const arg=args[i];
      if(seen.has(arg)) fail(HELP); seen.add(arg);
      if(arg==='--prepare') continue;
      if(arg==='--rollback') {rollback=true;continue;}
      if(arg==='--build-only') {buildOnly=true;continue;}
      if(arg==='--build') {build=true;continue;}
      if(!['--config','--apply','--baseline-commit','--image','--docker-host','--platform','--source-url'].includes(arg)||!args[i+1]) fail(HELP);
      const value=args[++i];
      if(arg==='--config') selectorFile=value;
      else if(arg==='--apply') apply=value;
      else if(arg==='--image') preparedImage=value;
      else if(arg==='--docker-host') dockerHost=value;
      else if(arg==='--platform') platform=value;
      else if(arg==='--source-url') sourceUrl=value;
      else baselineCommit=value;
    }
    if(!path.isAbsolute(selectorFile) || baselineCommit && !REVISION.test(baselineCommit) || preparedImage && !IMAGE.test(preparedImage) ||
        [seen.has('--prepare'),rollback,Boolean(apply),buildOnly].filter(Boolean).length>1 ||
        apply && (baselineCommit || preparedImage || seen.has('--config')) || rollback && (baselineCommit || preparedImage) ||
        buildOnly && (baselineCommit || preparedImage || seen.has('--config')) || !buildOnly && (dockerHost || platform || sourceUrl) ||
        build && (buildOnly || rollback || apply || preparedImage)) fail(HELP);
    if(buildOnly) {
      // A release build on a CI runner from scratch may take longer than a rebuild here.
      const built=await buildApplicationImage({...options,dockerHost,platform,out,sourceUrl,timeoutMs:1_800_000});
      out.write(json(built));
    } else if(apply) await applyDeployment(apply,options);
    else {
      const plan=await prepareDeployment({...options,selectorFile,baselineCommit,rollback,preparedImage,build,out});
      const verb=rollback?'rollback':'update';
      out.write(`Prepared ${plan.commit.slice(0,12)} for ${plan.selector.project}; nothing has changed yet.\n`);
      out.write(`Image: ${plan.image}\nPrevious: ${plan.previous.image}\nOnly the app container is replaced; databases and backups stay in place.\n`);
      const quote=value=>"'"+value.replaceAll("'", "'\\''")+"'";
      if(interactive && !seen.has('--prepare')) {
        const typed=await question(`Type ${verb} to apply it, or press Enter to stop: `);
        if(typed===verb) {await applyDeployment(plan.file,options);return 0;}
        out.write(`Nothing was changed. To apply this plan later: pnpm os:update -- --apply ${quote(plan.file)}\n`);
      } else out.write(`To apply it: pnpm os:update -- --apply ${quote(plan.file)}\n`);
    }
    return 0;
  } catch(error) {err.write(`${error.message}\n`);return 1;}
}
if(invokedDirectly(process.argv[1], import.meta.url)) process.exitCode=await main();
