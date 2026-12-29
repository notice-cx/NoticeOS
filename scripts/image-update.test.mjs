import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { changedServices, main, moveVersion, parseOptions, retiredMoves, withImage } from './image-update.mjs';
import { applyStack } from './stack-apply.mjs';
import { runUntilKilled } from './test-fixtures/cut-off-process.mjs';
import { HBA, makeInstallation, NEW, OLD, openInstallation, PUBLISHED, roomy, SCHEMA } from './test-fixtures/image-installation.mjs';

const CUSTOMER_RULE = '\n# NoticeOS customer roles\nhost    noticeos  noticeos_platform,noticeos_identity,noticeos_service_grant  samenet  scram-sha-256\n';
const quiet = { write() {} };

test('the image line is the only line a move rewrites', () => {
  const text = `COMPOSE_PROJECT_NAME="noticeos"\nNOTICEOS_APP_IMAGE="${OLD}"\nNOTICEOS_TOWER_PORT="5173"\n# a note\n`;
  assert.equal(withImage(text, NEW), text.replace(OLD, NEW));
  assert.throws(() => withImage('COMPOSE_PROJECT_NAME="noticeos"\n', NEW), /names no NOTICEOS_APP_IMAGE/u);
});

test('a staged definition is compared where it will be, so only real declaration changes count', () => {
  const now = { services: { noticeos: { image: OLD }, postgres: { volumes: [{ source: '/i/stack/db/postgres/host/pg_hba.conf' }] }, dolt: { image: 'dolt:1' } } };
  const same = { services: { noticeos: { image: NEW }, postgres: { volumes: [{ source: '/i/stack.next/db/postgres/host/pg_hba.conf' }] }, dolt: { image: 'dolt:1' } } };
  assert.deepEqual(changedServices(now, same, { from: '/i/stack.next', to: '/i/stack' }), ['noticeos']);
  const bumped = { services: { ...same.services, dolt: { image: 'dolt:2' } } };
  assert.deepEqual(changedServices(now, bumped, { from: '/i/stack.next', to: '/i/stack' }), ['dolt', 'noticeos']);
  assert.throws(() => changedServices(now, { services: { ...same.services, extra: {} } }, { from: '/i/stack.next', to: '/i/stack' }), /not something update does/u);
});

test('a version that stops running the retired task server, or runs it again, can be moved to; any other difference is refused', () => {
  const at = { from: '/i/stack.next', to: '/i/stack' };
  const withTasks = { services: { noticeos: { image: OLD }, postgres: {}, dolt: { image: 'dolt:1' } } };
  const without = { services: { noticeos: { image: NEW }, postgres: {} } };
  assert.deepEqual(changedServices(withTasks, without, at), ['noticeos']);
  assert.deepEqual(retiredMoves(withTasks, without), { leaving: ['dolt'], returning: [] });
  assert.deepEqual(changedServices(without, withTasks, at), ['noticeos']);
  assert.deepEqual(retiredMoves(without, withTasks), { leaving: [], returning: ['dolt'] });
  assert.deepEqual(retiredMoves(withTasks, withTasks), { leaving: [], returning: [] });
  assert.throws(() => changedServices(withTasks, { services: { ...without.services, extra: {} } }, at), /not something update does/u);
});

test('options need the installation\'s own stack.json', () => {
  assert.deepEqual(parseOptions(['--rollback', '--config', '/i/stack.json', '--confirm', 'rollback']), { help: false, rollback: true, confirm: 'rollback', selectorFile: '/i/stack.json' });
  assert.throws(() => parseOptions([]), /--config/u);
  assert.throws(() => parseOptions(['--config', 'relative.json']), /--config/u);
});

/** An image installation in a folder of its own. */
function installation(t, options = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nos-image-update-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  makeInstallation(dir, options);
  return openInstallation(dir, options);
}

const move = (own, extra = {}, deps = {}) => moveVersion({ rollback: false, confirm: null, selectorFile: own.selectorFile, ...extra },
  { run: own.run, env: own.env, out: quiet, root: own.root, interactive: false, disk: roomy, ...deps });

test('an app already on the newest image has nothing to update, and nothing is touched', async (t) => {
  const own = installation(t, { images: { 'ghcr.io/example/noticeos:main': { id: OLD, revision: 'e'.repeat(40), schema: SCHEMA } } });
  let said = '';
  assert.equal(await move(own, {}, { out: { write: (text) => { said += text; } } }), 0);
  assert.match(said, /Nothing to update: the app runs eeeeeeeeeeee, the newest published version\./u);
  assert.ok(own.calls.every((args) => !args.includes('up') && !args.includes('stop')));
});

test('an edit to installation.env that is not applied yet stops a move before anything changes', async (t) => {
  const own = installation(t, { drift: true, images: { 'ghcr.io/example/noticeos:main': { id: NEW, revision: 'f'.repeat(40), schema: SCHEMA } } });
  await assert.rejects(move(own), /an edit that is not applied yet/u);
});

test('a new schema waits for its migrations, and changed Postgres roles are left to the operator', async (t) => {
  const images = { 'ghcr.io/example/noticeos:main': { id: NEW, revision: 'f'.repeat(40), schema: '9'.repeat(64) } };
  const behind = installation(t, { images });
  await assert.rejects(move(behind, {}, { database: async () => ({ ok: false, line: 'it is 1 migration behind this code; pnpm os:migrate -- --apply brings it up to date' }) }),
    /carries database changes the database does not have yet: it is 1 migration behind this code.*applies no migrations/u);
  const roles = installation(t, { images, roles: 'roles v0' });
  await assert.rejects(move(roles, {}, { database: async () => assert.fail('roles are checked first') }), /changes the Postgres roles; that is operator maintenance/u);
});

test('an image that is not a published release, a rollback with nothing before it, and a checkout are refused', async (t) => {
  const unlabelled = installation(t, { images: { 'ghcr.io/example/noticeos:main': { id: NEW, revision: undefined, schema: undefined } } });
  await assert.rejects(move(unlabelled), /carries no commit or schema/u);
  await assert.rejects(move(installation(t), { rollback: true }), /no version before this one is recorded/u);
  const checkout = installation(t);
  await assert.rejects(move(checkout, {}, { env: { PATH: process.env.PATH } }), /from a checkout, pnpm os:update and pnpm os:rollback move the app/u);
  let said = '';
  assert.equal(await main(['--config', checkout.selectorFile], { env: { PATH: process.env.PATH }, out: quiet, err: { write: (text) => { said += text; } } }), 1);
  assert.match(said, /^noticeos update: /u);
});

test('a disk too full after the download stops an update, and a rollback still runs', async (t) => {
  const own = installation(t, { taskServerLeaves: true, images: { 'ghcr.io/example/noticeos:main': { id: NEW, revision: 'f'.repeat(40), schema: SCHEMA } } });
  const settings = readFileSync(path.join(own.dir, 'installation.env'), 'utf8');
  for (const short of [{ bavail: 262_143 }, { ffree: 9_999 }]) {
    await assert.rejects(move(own, { confirm: 'update' }, { disk: () => ({ ...roomy(), ...short }) }), /too little to change the app safely\. Nothing was changed\./u);
  }
  assert.equal(readFileSync(path.join(own.dir, 'installation.env'), 'utf8'), settings);
  assert.deepEqual(own.state, { image: OLD, taskServer: 'running' });
  assert.ok(own.calls.every((args) => !['up', 'stop', 'rm', 'pull'].some((word) => args.includes(word))));

  assert.equal(await move(own, { confirm: 'update' }, { disk: () => ({ ...roomy(), files: 0, ffree: 0 }) }), 0, 'a file system that counts no files is not short of them');
  assert.equal(await move(own, { rollback: true, confirm: 'rollback' }, { disk: () => ({ ...roomy(), bavail: 0, ffree: 0 }) }), 0);
  assert.equal(own.state.image, OLD);
});

test('a database image Docker could not unpack stops the update before any service does, even when the fetch exits 0', async (t) => {
  const own = installation(t, { taskServerLeaves: true, images: { 'ghcr.io/example/noticeos:main': { id: NEW, revision: 'f'.repeat(40), schema: SCHEMA } } });
  const settings = readFileSync(path.join(own.dir, 'installation.env'), 'utf8');
  const run = async (command, args, options) => {
    const result = await own.run(command, args, options);
    if (args[2] === 'create') return { code: 1, stdout: '', stderr: 'No such image: postgres:next' };
    if (args.includes('pull')) return { code: 0, stdout: 'postgres:next\n', stderr: 'failed to register layer: write /usr/x: no space left on device' };
    if (args.includes('config') && args.includes('json') && args[args.indexOf('-f') + 1].includes('stack.next')) {
      const model = JSON.parse(result.stdout);
      model.services.postgres = { image: 'postgres:next' };
      return { code: 0, stdout: JSON.stringify(model) };
    }
    return result;
  };
  await assert.rejects(move(own, { confirm: 'update' }, { run }), /could not fetch and unpack postgres:next\. Nothing was changed\./u);
  assert.equal(readFileSync(path.join(own.dir, 'installation.env'), 'utf8'), settings);
  assert.deepEqual(own.state, { image: OLD, taskServer: 'running' });
  assert.ok(own.calls.every((args) => !args.includes('up') && !args.includes('stop')));
});

test('an update past the task server recreates the app first, then stops the task server and keeps it; a rollback runs it again before the earlier app', async (t) => {
  const own = installation(t, { taskServerLeaves: true, images: { 'ghcr.io/example/noticeos:main': { id: NEW, revision: 'f'.repeat(40), schema: SCHEMA } } });
  const dolt = createHash('sha256').update('dolt').digest('hex');
  const at = (pattern, from = 0) => own.calls.findIndex((args, index) => index >= from && pattern(args));
  let said = '';
  assert.equal(await move(own, { confirm: 'update' }, { out: { write: (text) => { said += text; } } }), 0, said);
  assert.match(said, /dolt: the new version does not run it; it stops, and its container and data volume stay for a rollback\./u);
  assert.match(said, /Updated to ffffffffffff\. .* rollback returns to eeeeeeeeeeee\.\n$/u);
  const appUp = at((args) => args.includes('up') && args.at(-1) === 'noticeos');
  const stopped = at((args) => args[2] === 'stop' && args.includes(dolt));
  assert.ok(appUp >= 0 && stopped > appUp, 'the new app is up before the task server stops');
  assert.deepEqual(own.state, { image: NEW, taskServer: 'exited' });
  assert.ok(own.calls.every((args) => !args.includes('rm') && !args.includes('down')), 'nothing is removed');

  const updated = own.calls.length;
  said = '';
  assert.equal(await move(own, { rollback: true, confirm: 'rollback' }, { out: { write: (text) => { said += text; } } }), 0, said);
  assert.match(said, /dolt: the earlier version runs it again, from its kept container and data volume\./u);
  const taskServerUp = at((args) => args.includes('up') && args.at(-1) === 'dolt', updated);
  const earlierAppUp = at((args) => args.includes('up') && args.at(-1) === 'noticeos', updated);
  assert.ok(taskServerUp >= 0 && earlierAppUp > taskServerUp, 'the task server runs before the earlier app starts');
  assert.deepEqual(own.state, { image: OLD, taskServer: 'running' });
});

test('an update that came with a database change says that rollback cannot return, and an update from the earlier image does', async (t) => {
  const own = installation(t, { taskServerLeaves: true, images: {
    'ghcr.io/example/noticeos:main': { id: NEW, revision: 'f'.repeat(40), schema: '9'.repeat(64) },
    'ghcr.io/example/noticeos:earlier': { id: OLD, revision: 'e'.repeat(40), schema: SCHEMA } } });
  const database = async () => ({ ok: true });
  const last = async (deps) => {
    let said = '';
    assert.equal(await move(own, { confirm: 'update' }, { database, out: { write: (text) => { said += text; } }, ...deps }), 0, said);
    return said.trimEnd().split('\n').at(-1);
  };
  assert.match(await last(), /^Updated to ffffffffffff\..* rollback cannot return to eeeeeeeeeeee\b/u);
  await assert.rejects(move(own, { rollback: true, confirm: 'rollback' }, { database }), /the database schema changed since the version before/u);
  assert.equal(own.state.image, NEW);

  assert.match(await last({ env: { ...own.env, NOTICEOS_CLI_IMAGE: 'ghcr.io/example/noticeos:earlier' } }), /^Updated to eeeeeeeeeeee\..* rollback cannot return to ffffffffffff\b/u);
  assert.equal(own.state.image, OLD);
});

test('the rule that lets sign-in reach the database survives an update, a failed update and a rollback, in the file Postgres holds', async (t) => {
  const published = (id) => ({ images: { 'ghcr.io/example/noticeos:main': { id, revision: 'f'.repeat(40), schema: SCHEMA } } });
  const template = 'local all postgres trust\n';
  const at = (own, folder = 'stack') => path.join(own.dir, folder, HBA);
  const own = installation(t, { taskServerLeaves: true, ...published(NEW) });
  writeFileSync(at(own), template + CUSTOMER_RULE);
  const held = statSync(at(own)).ino;
  const keeps = (when) => {
    assert.equal(readFileSync(at(own), 'utf8'), template + CUSTOMER_RULE, when);
    assert.equal(statSync(at(own)).ino, held, `${when}: Postgres still holds the installed file`);
  };

  const failing = async (command, args, options) => args.includes('up') && args.at(-1) === 'noticeos' && readFileSync(args[args.indexOf('--env-file') + 1], 'utf8').includes(NEW)
    ? { code: 1, stdout: '' } : await own.run(command, args, options);
  await assert.rejects(move(own, { confirm: 'update' }, { run: failing }), /Starting noticeos failed/u);
  keeps('after a failed update');

  assert.equal(await move(own, { confirm: 'update' }), 0);
  keeps('after an update');
  // Roles prepared only after the update are missing from the earlier version's copy.
  writeFileSync(at(own, 'stack.previous'), template);
  assert.equal(await move(own, { rollback: true, confirm: 'rollback' }), 0);
  keeps('after a rollback');

  // A version with other database rules brings them, and the customer rule stays.
  const changed = installation(t, { taskServerLeaves: true, ...published(NEW) });
  writeFileSync(at(changed), template + CUSTOMER_RULE);
  writeFileSync(path.join(changed.root, HBA), 'local all postgres peer\n');
  assert.equal(await move(changed, { confirm: 'update' }), 0);
  assert.equal(readFileSync(at(changed), 'utf8'), `local all postgres peer\n${CUSTOMER_RULE}`);
  assert.equal(readFileSync(at(changed, 'stack.previous'), 'utf8'), template + CUSTOMER_RULE);

  // Without customer roles an update adds no rule.
  const standalone = installation(t, { taskServerLeaves: true, ...published(NEW) });
  assert.equal(await move(standalone, { confirm: 'update' }), 0);
  assert.equal(readFileSync(at(standalone), 'utf8'), template);
});

const EARLIER = `sha256:${'9'.repeat(64)}`;
const CUT = { taskServerLeaves: true, images: PUBLISHED };
/** An installation with a version before it, like one that was updated once already. */
function updatedOnce(t) {
  const own = installation(t, CUT);
  cpSync(path.join(own.dir, 'stack'), path.join(own.dir, 'stack.previous'), { recursive: true });
  writeFileSync(path.join(own.dir, 'stack.previous/deploy/compose/stack.yaml'), 'services: {}\n# dolt\n# earlier\n');
  writeFileSync(path.join(own.dir, 'stack.previous', HBA), 'local all postgres trust\n# earlier\n');
  mkdirSync(path.join(own.dir, 'stack-apply'));
  writeFileSync(path.join(own.dir, 'stack-apply/previous-version.json'), JSON.stringify({ schema: 'noticeos-image-previous/1', image: EARLIER, revision: '9'.repeat(40) }));
  return own;
}
/** Start a move in another process, which stops for good at `at`: after so many renames of the folders and files, or before or after the app starts. */
const cutOffAt = (t, own, verb, at) => runUntilKilled(t, `import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  import { openInstallation, roomy } from './scripts/test-fixtures/image-installation.mjs';
  const { dir, options, verb, at } = JSON.parse(process.argv[1]);
  const halt = () => { fs.writeSync(1, '"halted"\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); };
  const rename = fs.renameSync;
  let renames = 0;
  fs.renameSync = (from, to) => {
    const own = !from.endsWith('.tmp');
    if (own && at === renames) halt();
    rename(from, to);
    if (own) renames++;
  };
  syncBuiltinESMExports();
  const { moveVersion } = await import('./scripts/image-update.mjs');
  const own = openInstallation(dir, options);
  const run = async (command, args) => {
    const app = args.includes('up') && args.at(-1) === 'noticeos';
    if (app && at === 'before the app starts') halt();
    const result = await own.run(command, args);
    if (app && at === 'after the app started') halt();
    if (args[2] === 'stop' && at === 'while it finishes') halt();
    return result;
  };
  await moveVersion({ rollback: verb === 'rollback', confirm: verb, selectorFile: own.selectorFile },
    { run, env: own.env, out: { write() {} }, root: own.root, interactive: false, disk: roomy });`, { dir: own.dir, options: CUT, verb, at });
const definition = (own, folder = 'stack') => readFileSync(path.join(own.dir, folder, 'deploy/compose/stack.yaml'), 'utf8');
const appImage = (own) => /NOTICEOS_APP_IMAGE="([^"]+)"/u.exec(readFileSync(path.join(own.dir, 'installation.env'), 'utf8'))[1];
/** The folder holds two whole versions, the running one in place, and nothing of a move. */
function settled(own, { runs, before }) {
  assert.deepEqual({ container: own.state.image, declared: appImage(own) }, { container: runs, declared: runs });
  assert.equal(definition(own).includes('# dolt'), runs === OLD);
  const kept = definition(own, 'stack.previous');
  assert.deepEqual({ dolt: kept.includes('# dolt'), earlier: kept.includes('# earlier') }, { dolt: before !== NEW, earlier: before === EARLIER });
  assert.equal(JSON.parse(readFileSync(path.join(own.dir, 'stack-apply/previous-version.json'), 'utf8')).image, before);
  for (const left of ['stack.spare', 'stack-apply/version-move.json', 'stack-apply/pg_hba.conf', 'stack-deploy/lock']) assert.equal(existsSync(path.join(own.dir, left)), false, left);
}
const STOPS = [0, 1, 2, 3, 4, 5, 'before the app starts', 'after the app started', 'while it finishes'];

for (const at of STOPS) {
  test(`an update killed ${typeof at === 'number' ? `after ${at} of its renames` : at} is put right by the next one`, async (t) => {
    const own = updatedOnce(t);
    const held = statSync(path.join(own.dir, 'stack', HBA)).ino;
    const killed = await cutOffAt(t, own, 'update', at);
    await assert.rejects(move(own, { confirm: 'update' }), /Another app operation holds the stack lock/u, 'refused while the first one runs');
    await killed.kill();
    await assert.rejects(applyStack({ selectorFile: own.selectorFile, confirm: 'apply' }, { run: own.run, env: own.env, out: quiet }), /An earlier update was cut off/u);
    let said = '';
    assert.equal(await move(own, { confirm: 'update' }, { out: { write: (text) => { said += text; } } }), 0);
    assert.match(said, /An earlier update from eeeeeeeeeeee to ffffffffffff was cut off/u);
    settled(own, { runs: NEW, before: OLD });
    assert.equal(statSync(path.join(own.dir, 'stack', HBA)).ino, held, 'Postgres still holds the installed file');
    assert.equal(own.state.taskServer, 'exited');
  });
}

test('a rollback after an update that was cut off returns to the version before it, and no further', async (t) => {
  for (const at of [2, 'before the app starts', 'after the app started']) {
    const own = updatedOnce(t);
    await (await cutOffAt(t, own, 'update', at)).kill();
    assert.equal(await move(own, { rollback: true, confirm: 'rollback' }), 0);
    settled(own, { runs: OLD, before: EARLIER });
  }
});

test('a rollback that was cut off is put right by the next command', async (t) => {
  for (const [at, next] of [[0, 'rollback'], [2, 'rollback'], ['before the app starts', 'update'], ['before the app starts', 'rollback'], ['after the app started', 'rollback']]) {
    const own = updatedOnce(t);
    assert.equal(await move(own, { confirm: 'update' }), 0);
    await (await cutOffAt(t, own, 'rollback', at)).kill();
    assert.equal(await move(own, { rollback: next === 'rollback', confirm: next }), 0);
    settled(own, next === 'rollback' ? { runs: OLD, before: NEW } : { runs: NEW, before: OLD });
  }
});

test('folders Docker made for a mounted file it did not find are not taken for the definition', async (t) => {
  // After these renames the folder in place has no pg_hba.conf, or there is none in place.
  for (const [verb, at] of [['update', 2], ['update', 5], ['rollback', 1], ['rollback', 5]]) {
    for (const next of ['update', 'rollback']) {
      const own = updatedOnce(t);
      if (verb === 'rollback') assert.equal(await move(own, { confirm: 'update' }), 0);
      await (await cutOffAt(t, own, verb, at)).kill();
      mkdirSync(path.join(own.dir, 'stack', HBA), { recursive: true });
      assert.equal(await move(own, { rollback: next === 'rollback', confirm: next }), 0, `${verb} after ${at}, then ${next}`);
      settled(own, next === 'update' ? { runs: NEW, before: OLD } : { runs: OLD, before: verb === 'update' ? EARLIER : NEW });
      for (const folder of ['stack', 'stack.previous']) assert.ok(statSync(path.join(own.dir, folder, HBA)).isFile(), folder);
      assert.deepEqual(readdirSync(own.dir).filter((name) => name.includes('.empty-')), []);
    }
  }
});

test('an update puts the new launcher in place before it moves anything, for the command that follows a crash', async (t) => {
  const own = updatedOnce(t);
  const launcher = path.join(own.dir, 'noticeos');
  writeFileSync(launcher, 'the earlier launcher\n', { mode: 0o755 });
  writeFileSync(path.join(own.root, 'deploy/compose/noticeos'), 'the new launcher\n');
  await (await cutOffAt(t, own, 'update', 0)).kill();
  assert.equal(readFileSync(launcher, 'utf8'), 'the new launcher\n');
  assert.equal(statSync(launcher).mode & 0o111, 0o111);
});

test('putting an update back can itself be cut off', async (t) => {
  const own = updatedOnce(t);
  await (await cutOffAt(t, own, 'update', 'before the app starts')).kill();
  for (const at of [0, 1, 2, 3]) await (await cutOffAt(t, own, 'update', at)).kill();
  assert.equal(await move(own, { confirm: 'update' }), 0);
  settled(own, { runs: NEW, before: OLD });
});

test('a service that does not come back keeps the record, so the next command tries again', async (t) => {
  const own = updatedOnce(t);
  await (await cutOffAt(t, own, 'update', 'before the app starts')).kill();
  const failing = async (command, args) => args.includes('up') ? { code: 1, stdout: '' } : await own.run(command, args);
  await assert.rejects(move(own, { rollback: true, confirm: 'rollback' }, { run: failing }), /Starting postgres failed/u);
  assert.equal(await move(own, { rollback: true, confirm: 'rollback' }), 0);
  settled(own, { runs: OLD, before: EARLIER });
});

test('a plan made before another command changed the installation changes nothing', async (t) => {
  const own = updatedOnce(t);
  const file = path.join(own.dir, 'installation.env');
  await assert.rejects(move(own, {}, { interactive: true, question: async () => { writeFileSync(file, `${readFileSync(file, 'utf8')}# edited\n`); return 'update'; } }), /installation\.env changed since this plan was made/u);
  assert.match(readFileSync(file, 'utf8'), /# edited/u);
  assert.ok(definition(own).includes('# dolt') && readdirSync(own.dir).includes('stack.previous'));
});
