#!/usr/bin/env node
// Move an installation that runs from its image to main's newest published
// version, or back to the version before, after you confirm the plan.
//
//   noticeos update      to the image this runs from; the launcher runs it from main's newest
//   noticeos rollback    back to the version before the last update
//
// A version is an image and the stack definition copied out of it, and the
// two move together: the folder's stack/ becomes the new version's copy
// (stack.previous/ keeps the one before) and installation.env's
// NOTICEOS_APP_IMAGE names the new image. Every service whose declaration
// changed is then recreated as pnpm os:apply recreates it, databases first.
// If one does not become healthy, the definition, the image line and the
// services all return to the version before. A move that a crash cut off is on
// record (stack-apply/version-move.json): the next update or rollback puts
// everything back first, or finishes it when every service came up already.
// A database image the new definition names is fetched before anything stops.
// No migration is ever applied: when the new version carries one the database
// lacks, it stops and names `migrate`. From a checkout, pnpm os:update and
// os:rollback move the app.

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { keepCustomerRule } from './customer-postgres-roles.mjs';
import { imageInstallation } from './image-installation.mjs';
import { unpackFailed } from './docker-unpack.mjs';
import { copyStack, LAUNCHER, STACK_DIR } from './installation-layout.mjs';
import { invokedDirectly } from './invoked-directly.mjs';
import { runCommand } from './run-command.mjs';
import { holdingStackLock, planChanges, portTaken, recordApplied, recreate, startDeclared } from './stack-apply.mjs';
import { readSelector, RETIRED } from './stack-control.mjs';
import { composePrefix, stackDatabaseCurrent } from './stack-database.mjs';
import { stackAtomic, stackImageMetadata, stackSnapshot } from './stack-deploy.mjs';
import { readVersionMove, versionMoveFile, writeVersionMove } from './stack-operation-files.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RECORD = 'noticeos-image-previous/1';
const ROLES = path.join('db', 'postgres', 'roles.sql');
const HBA = path.join('db', 'postgres', 'host', 'pg_hba.conf');
/** Free on Docker's disk once the new image is on it, for the database and the containers made next. */
const HEADROOM = { bytes: 1024 ** 3, files: 10_000 };
const IMAGE_LINE = /^NOTICEOS_APP_IMAGE="([^"\n]*)"$/mu;

class UpdateRefused extends Error {}
const refuse = (line) => { throw new UpdateRefused(line); };
const ownEnv = (env) => Object.fromEntries(['PATH', 'HOME', 'DOCKER_CONFIG', 'XDG_CONFIG_HOME'].filter((key) => env[key] !== undefined).map((key) => [key, env[key]]));
const short = (revision) => revision ? revision.slice(0, 12) : 'an unlabelled image';

export function parseOptions(argv) {
  const { values } = parseArgs({
    args: argv.filter((arg) => arg !== '--'),
    options: { rollback: { type: 'boolean' }, confirm: { type: 'string' }, config: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    strict: true,
  });
  if (!values.help && (values.config === undefined || !path.isAbsolute(values.config))) refuse('--config names the installation\'s absolute stack.json.');
  return { help: values.help === true, rollback: values.rollback === true, confirm: values.confirm ?? null, selectorFile: values.config };
}

/** installation.env's text with the app image `image`. */
export function withImage(text, image) {
  if (!IMAGE_LINE.test(text)) refuse('installation.env names no NOTICEOS_APP_IMAGE.');
  return text.replace(IMAGE_LINE, `NOTICEOS_APP_IMAGE="${image}"`);
}

/**
 * The services whose declaration differs between `now` and `then` (each
 * `docker compose config` output), reading paths under `from` as paths under
 * `to`: a version's definition is compared where it will be, not where it is
 * staged. Throws when the two declare different services, except a retired
 * one (stack-control.mjs RETIRED) that only one of them runs (retiredMoves).
 */
export function changedServices(now, then, { from, to }) {
  const own = (model) => Object.keys(model.services ?? {}).filter((name) => !RETIRED.includes(name)).sort();
  const names = own(now);
  const theirs = own(then);
  if (names.join() !== theirs.join()) refuse(`the other version runs ${theirs.join(', ')} where this one runs ${names.join(', ')}; moving between them is not something update does. Nothing was changed.`);
  const moved = (value) => JSON.stringify(value).replaceAll(`${from}/`, `${to}/`);
  return [...names, ...RETIRED.filter((name) => now.services?.[name] && then.services?.[name])].sort()
    .filter((name) => moved(then.services[name]) !== JSON.stringify(now.services[name]));
}

/** The retired services the other version stops running (`leaving`) or runs again (`returning`). */
export function retiredMoves(now, then) {
  return { leaving: RETIRED.filter((name) => now.services?.[name] && !then.services?.[name]),
    returning: RETIRED.filter((name) => !now.services?.[name] && then.services?.[name]) };
}

/** Whether a file is at `place`, or anywhere in the folder there. */
function holdsFile(place) {
  const stat = fs.lstatSync(place, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return stat !== undefined;
  return fs.readdirSync(place).some((name) => holdsFile(path.join(place, name)));
}

/**
 * Clear `place` of folders that hold no file. Docker makes them for a mounted
 * file it does not find, as Postgres's are after a power cut between two renames.
 */
function clearEmptyFolders(place) {
  const aside = `${place}.empty-${randomUUID()}`;
  try { fs.renameSync(place, aside); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  // They belong to root, so the installation's own user can move them but may not be able to remove them.
  try { fs.rmSync(aside, { recursive: true }); } catch { /* out of the way, and empty */ }
}

/**
 * One move between versions. `record` names it and lists its renames; it stays
 * on disk, up to date, until the move is done or undone.
 */
function versionMove(selectorFile, record) {
  const save = (change) => writeVersionMove(selectorFile, Object.assign(record, change));
  return {
    /** Make the renames. Each is on record before it is made. */
    go() {
      for (const [index, [from, to]] of record.renames.entries()) {
        save({ begun: index + 1 });
        try { fs.renameSync(from, to); } catch (error) { save({ begun: index }); throw error; }
      }
    },
    /** Undo them, the last one first. The last one on record may not have been made, or be undone already; those before it were made. */
    back() {
      while (record.begun > 0) {
        const [from, to] = record.renames[record.begun - 1];
        if (!holdsFile(from)) {
          clearEmptyFolders(from);
          fs.renameSync(to, from);
        }
        save({ begun: record.begun - 1 });
      }
      stackAtomic(record.envFile, withImage(fs.readFileSync(record.envFile, 'utf8'), record.image));
    },
    /** Every service runs the other version, so from here on the move is finished and never undone. */
    arrived() { save({ arrived: true }); },
    forget() { fs.rmSync(versionMoveFile(selectorFile), { force: true }); },
  };
}

const ask = async (question) => {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try { return (await prompt.question(question)).trim(); } finally { prompt.close(); }
};

export async function moveVersion(options, { run = runCommand, env = process.env, out = process.stdout, root = ROOT,
  interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY), question = ask, database = stackDatabaseCurrent,
  // This runs in a container, whose own disk is the one Docker keeps images on.
  disk = () => fs.statfsSync('/') } = {}) {
  const say = (line) => out.write(`${line}\n`);
  const verb = options.rollback ? 'rollback' : 'update';
  const installation = imageInstallation(env);
  if (!installation) refuse('this moves an installation that runs from its image; from a checkout, pnpm os:update and pnpm os:rollback move the app.');
  const docker = async (args, what, { timeoutMs = 60_000, inherit = false } = {}) => {
    let result;
    try { result = await run('docker', args, { env: ownEnv(env), timeoutMs, inherit }); } catch { result = { code: 1 }; }
    if (result.code !== 0) refuse(`${what} failed${inherit ? '; Docker\'s output above says why' : ''}.`);
    return result.stdout ?? '';
  };
  const recordFile = path.join(path.dirname(options.selectorFile), 'stack-apply', 'previous-version.json');

  /** What is left once every service runs the other version. A second time changes nothing. */
  const finish = async (move, record, selector) => {
    // Kept, not removed: a rollback starts it again. The move stands if it does not stop.
    for (const name of record.leaving) {
      try {
        const ids = (await docker(['--host', selector.dockerHost, 'ps', '--quiet', '--filter', `label=com.docker.compose.project=${selector.project}`,
          '--filter', `label=com.docker.compose.service=${name}`], `Finding ${name}`)).trim().split('\n').filter(Boolean);
        if (ids.length) await docker(['--host', selector.dockerHost, 'stop', ...ids], `Stopping ${name}`, { timeoutMs: 120_000 });
      } catch { say(`${name} still runs; docker stop ${selector.project}-${name}-1 stops it.`); }
    }
    if (record.verb === 'update') fs.rmSync(path.join(path.dirname(selector.envFile), `${STACK_DIR}.spare`), { recursive: true, force: true });
    stackAtomic(recordFile, `${JSON.stringify({ schema: RECORD, image: record.from.id, revision: record.from.revision }, null, 2)}\n`);
    recordApplied(options.selectorFile, selector);
    move.forget();
    // The version before the one kept for rollback is not needed again.
    if (record.stale) await run('docker', ['--host', selector.dockerHost, 'image', 'rm', record.stale], { env: ownEnv(env), timeoutMs: 120_000 }).catch(() => null);
  };

  /** End a move that a crash cut off. Returns its command when the installation is back where that started, else null. */
  const endCutOffMove = async () => {
    const record = readVersionMove(options.selectorFile);
    if (!record) return null;
    const move = versionMove(options.selectorFile, record);
    say(`An earlier ${record.verb} from ${short(record.from.revision)} to ${short(record.to.revision)} was cut off. ${record.arrived ? 'Finishing it' : 'Putting the installation back'} first.`);
    if (!record.arrived) move.back();
    const selector = readSelector(options.selectorFile);
    await startDeclared(selector, { run, env });
    if (record.arrived) await finish(move, record, selector);
    else {
      recordApplied(options.selectorFile, selector);
      move.forget();
    }
    say(`The stack runs ${short((record.arrived ? record.to : record.from).revision)}.`);
    return record.arrived ? null : record.verb;
  };
  if (readVersionMove(options.selectorFile)) {
    const undone = await holdingStackLock(options.selectorFile, verb, endCutOffMove, { repeatable: true, repairs: true });
    if (options.rollback && undone === 'update') {
      say('That undid the update, so this rollback goes back no further.');
      return 0;
    }
  }

  const selector = readSelector(options.selectorFile);
  const dir = path.dirname(selector.envFile);
  const stack = path.join(dir, STACK_DIR);
  const previous = `${stack}.previous`;
  const next = `${stack}.next`;
  const spare = `${stack}.spare`;
  const records = path.join(path.dirname(options.selectorFile), 'stack-apply');
  if (!selector.files.every((file) => file.startsWith(`${stack}/`))) refuse(`${options.selectorFile} does not read the stack definition from ${stack}; this installation runs from a checkout.`);

  // The stack runs, healthy, exactly as installation.env declares it.
  let before;
  try { before = await stackSnapshot(run, selector, env); } catch (error) { refuse(error.message.replace('an update needs', `${verb} needs`)); }
  const taken = portTaken({ run, env, dockerHost: selector.dockerHost });
  if ((await planChanges(selector, { run, env, taken })).changed.length) refuse('installation.env has an edit that is not applied yet: pnpm os:apply applies it, or undo it; then try again. Nothing was changed.');
  const current = await stackImageMetadata(run, selector, before.noticeos.image, env);
  let recorded = null;
  try { recorded = JSON.parse(fs.readFileSync(recordFile, 'utf8')); } catch { /* none yet */ }
  if (recorded?.schema !== RECORD) recorded = null;

  let target;
  let staged;
  if (options.rollback) {
    if (!recorded || !fs.existsSync(previous)) refuse('no version before this one is recorded; there is nothing to roll back to.');
    target = await stackImageMetadata(run, selector, recorded.image, env);
    if (target.schema !== current.schema) refuse('the database schema changed since the version before; a rollback would run older code on it. Nothing was changed.');
    staged = previous;
  } else {
    const id = (await docker(['--host', selector.dockerHost, 'image', 'inspect', '--format', '{{.Id}}', installation.image], `Finding ${installation.image}`)).trim();
    target = await stackImageMetadata(run, selector, id, env);
    if (!target.revision || !target.schema) refuse(`${installation.image} carries no commit or schema; it is not a published NoticeOS image. Nothing was changed.`);
    if (target.id === current.id) {
      say(`Nothing to update: the app runs ${short(target.revision)}, the newest published version.`);
      return 0;
    }
    const { bavail, bsize, files, ffree } = disk();
    if (bavail * bsize < HEADROOM.bytes || (files > 0 && ffree < HEADROOM.files)) {
      refuse(`the disk Docker keeps images on has ${(bavail * bsize / 1e9).toFixed(1)} GB and room for ${ffree} more files left, too little to change the app safely. Nothing was changed. docker system df shows what Docker holds.`);
    }
    if (target.schema !== current.schema) {
      // Roles are set at the database's first start, so a change to them is operator maintenance.
      if (!fs.readFileSync(path.join(root, ROLES)).equals(fs.readFileSync(path.join(stack, ROLES)))) {
        refuse('the new version changes the Postgres roles; that is operator maintenance (db/postgres/host/README.md). Nothing was changed.');
      }
      const ready = await database(selector, { root, run, env });
      if (!ready.ok) refuse(`the new version carries database changes the database does not have yet: ${ready.line}. Then update again; it applies no migrations. Nothing was changed.`);
    }
    // Only update writes stack.next; one left by an interrupted run is replaced.
    fs.rmSync(next, { recursive: true, force: true });
    copyStack(root, next);
    staged = next;
  }

  // What changes, read from the staged definition as if it were in place.
  fs.mkdirSync(records, { recursive: true, mode: 0o700 });
  const nextEnv = path.join(records, 'next.env');
  const envText = fs.readFileSync(selector.envFile, 'utf8');
  stackAtomic(nextEnv, withImage(envText, target.id));
  const declared = async (files, envFile) => JSON.parse(await docker([...composePrefix({ ...selector, files, envFile }), 'config', '--format', 'json'], 'Reading the stack\'s declaration'));
  let changing, retired;
  try {
    const [now, then] = [await declared(selector.files, selector.envFile),
      await declared(selector.files.map((file) => file.startsWith(`${stack}/`) ? staged + file.slice(stack.length) : file), nextEnv)];
    changing = changedServices(now, then, { from: staged, to: stack });
    retired = retiredMoves(now, then);
  } finally { fs.rmSync(nextEnv, { force: true }); }
  const databases = changing.filter((name) => name === 'postgres');
  say(`${options.rollback ? 'Rolling back' : 'Updating'} ${selector.project} from ${short(current.revision)} to ${short(target.revision)}. Nothing has changed yet.`);
  say(`  The app${changing.includes('backup') ? ' and backup worker' : ''} run${changing.includes('backup') ? '' : 's'} the ${options.rollback ? 'earlier' : 'new'} image.`);
  if (databases.length) say(`  ${databases.join(', ')}: ${databases.length === 1 ? 'its' : 'their'} declaration changes; the app and backup worker stop while ${databases.length === 1 ? 'it returns' : 'they return'}.`);
  for (const name of changing.filter((name) => !['noticeos', 'backup', ...databases].includes(name))) say(`  ${name}: its declaration changes.`);
  for (const name of retired.leaving) say(`  ${name}: the new version does not run it; it stops, and its container and data volume stay for a rollback.`);
  for (const name of retired.returning) say(`  ${name}: the earlier version runs it again, from its kept container and data volume.`);
  say(`If a service does not become healthy, the stack returns to ${short(current.revision)}.`);
  const confirmed = options.confirm ?? (interactive ? await question(`Type ${verb} to do it, or press Enter to stop: `) : null);
  if (confirmed !== verb) {
    say(interactive ? 'Nothing was changed.' : `Nothing was changed. To do it: ${installation.launcher} ${verb} --confirm ${verb}`);
    return 0;
  }

  // A database image the other version names is fetched before anything stops.
  const model = await declared(selector.files.map((file) => file.startsWith(`${stack}/`) ? staged + file.slice(stack.length) : file), selector.envFile);
  for (const name of databases) {
    const image = model.services[name].image;
    if ((await run('docker', ['--host', selector.dockerHost, 'image', 'inspect', image], { env: ownEnv(env), timeoutMs: 20_000 })).code !== 0) {
      say(`Fetching ${image}.`);
      const pulled = await run('docker', ['--host', selector.dockerHost, 'pull', '--quiet', image], { env: ownEnv(env), timeoutMs: 900_000 });
      if (pulled.code !== 0 || unpackFailed(pulled)) refuse(`Docker could not fetch and unpack ${image}. Nothing was changed.`);
    }
  }

  await holdingStackLock(options.selectorFile, verb, async () => {
    if (fs.readFileSync(selector.envFile, 'utf8') !== envText) refuse(`installation.env changed since this plan was made; run ${verb} again. Nothing was changed.`);
    const renames = options.rollback ? [[stack, spare], [previous, stack], [spare, previous]]
      : [...(fs.existsSync(previous) ? [[previous, spare]] : []), [stack, previous], [next, stack]];
    // Sign-in's database logins are allowed by a rule added to the installed pg_hba.conf, so the
    // other version's copy gets it too. Postgres keeps the file it started with, not the path:
    // when the text is the same, that file moves along, and a later change to the rule reaches Postgres.
    const installedHba = fs.readFileSync(path.join(stack, HBA), 'utf8');
    const stagedHba = keepCustomerRule(installedHba, fs.readFileSync(path.join(staged, HBA), 'utf8'));
    fs.writeFileSync(path.join(staged, HBA), stagedHba);
    if (stagedHba === installedHba) {
      const held = path.join(records, 'pg_hba.conf');
      renames.push([path.join(previous, HBA), held], [path.join(stack, HBA), path.join(previous, HBA)], [held, path.join(stack, HBA)]);
    }
    const version = ({ id, revision }) => ({ id, revision: revision ?? null });
    const stale = !options.rollback && recorded && ![target.id, current.id].includes(recorded.image) ? recorded.image : null;
    const record = { verb, from: version(current), to: version(target), envFile: selector.envFile, image: IMAGE_LINE.exec(envText)[1],
      leaving: retired.leaving, stale, renames, begun: 0, arrived: false };
    const move = versionMove(options.selectorFile, record);
    let undone = false;
    const restore = () => {
      if (undone) return;
      move.back();
      undone = true;
    };
    try {
      // First, because the next command starts from it when this one is cut off. The newer launcher runs either version.
      if (!options.rollback) stackAtomic(path.join(dir, LAUNCHER), fs.readFileSync(path.join(root, 'deploy', 'compose', LAUNCHER)), { mode: 0o755 });
      move.go();
      stackAtomic(selector.envFile, withImage(envText, target.id));
      const plan = await planChanges(selector, { run, env, taken });
      const beyond = plan.changed.filter((name) => !changing.includes(name));
      if (beyond.length) refuse(`${beyond.join(', ')} would change beyond the plan; nothing was changed.`);
      // The earlier version's app needs its retired service running before it starts.
      for (const name of retired.returning) {
        say(`Starting ${name}.`);
        await docker([...composePrefix(selector), 'up', '--detach', '--no-deps', '--pull', 'never', '--wait', '--wait-timeout', '180', name], `Starting ${name}`, { timeoutMs: 240_000, inherit: true });
      }
      await recreate(selector, plan, { previous: selector, restore, returned: ` The stack runs ${short(current.revision)} again, as it did before.`, run, env, out });
    } catch (error) {
      restore();
      move.forget();
      // What was staged for the failed version is not kept.
      if (!options.rollback) fs.rmSync(next, { recursive: true, force: true });
      throw error;
    }
    move.arrived();
    await finish(move, record, selector);
  }, { repeatable: true });
  // Across a database change rollback refuses (above), so the line does not promise it.
  const back = target.schema === current.schema ? `returns to ${short(current.revision)}` : `cannot return to ${short(current.revision)}: the database changed between the two versions`;
  say(`${options.rollback ? 'Rolled back' : 'Updated'} to ${short(target.revision)}. ${installation.launcher} rollback ${back}.`);
  return 0;
}

export async function main(argv = process.argv.slice(2), { out = process.stdout, err = process.stderr, ...options } = {}) {
  try {
    const parsed = parseOptions(argv);
    if (parsed.help) { out.write('usage: noticeos update [--confirm update] | noticeos rollback [--confirm rollback]\n'); return 0; }
    return await moveVersion(parsed, { out, ...options });
  } catch (error) {
    err.write(`noticeos ${argv.includes('--rollback') ? 'rollback' : 'update'}: ${error?.message ?? String(error)}\n`);
    return 1;
  }
}

if (invokedDirectly(process.argv[1], import.meta.url)) process.exitCode = await main();
