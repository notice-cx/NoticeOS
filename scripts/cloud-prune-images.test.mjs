import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { REPO_ROOT } from './test-config-isolation.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';

const SOURCE = path.join(REPO_ROOT, 'deploy/cloud/prune-images.sh');

// ID, repository, when it was made; the containers use app-current and db.
const IMAGES = [
  ['sha256:app-current', '<none>', '2026-12-15T00:19:25Z'],
  ['sha256:app-previous', '<none>', '2026-12-14T23:45:16Z'],
  ['sha256:app-old', '<none>', '2026-12-14T20:26:28Z'],
  ['sha256:app-oldest', '<none>', '2026-12-13T04:05:26Z'],
  ['sha256:referenced', '<none>', '2026-12-01T00:00:00Z'],
  ['sha256:db', 'postgres', '2026-09-19T00:36:15Z'],
  ['sha256:demo-previous', 'noticeos-demo', '2026-11-14T18:04:11Z'],
  ['sha256:demo-old', 'noticeos-demo', '2026-11-14T17:24:57Z'],
];

const INSPECT = `inspect --format {{.Image}} ${['project', 'service'].map(name => `{{index .Config.Labels "com.docker.compose.${name}"}}`).join('/')} `
  + '{{index .Config.Labels "com.docker.compose.project.config_files"}} c1 c2 c3';

/** A Docker that answers the script's calls and keeps each one it made. */
function fakeTools(root) {
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(root, 'images'), IMAGES.map(([id, repo]) => `${id} ${repo}\n`).join('') + 'sha256:demo-old other\n');
  writeFileSync(path.join(root, 'created'), IMAGES.map(([id, , created]) => `${id} ${created}\n`).join(''));
  writeFileSync(path.join(root, 'used'), 'sha256:app-current cloud/app\nsha256:db cloud/postgres\nsha256:db /\n');
  writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
{ printf '%s' "$*"; echo; } >> '${root}/calls'
case "$*" in
  'info --format {{.ServerVersion}}') echo 29.8.2;;
  'info --format {{.DockerRootDir}}') echo '${root}';;
  'ps -aq --no-trunc') printf '%s\\n' c1 c2 c3;;
  '${INSPECT}') cat '${root}/used';;
  'image ls -a --no-trunc --format {{.ID}} {{.Repository}}') cat '${root}/images';;
  'image inspect --format {{.Created}} '*) awk -v id="$5" '$1 == id { print $2 }' '${root}/created';;
  'image rm sha256:referenced') exit 1;;
  'image rm '*|'builder prune --force --filter until=168h') ;;
  *) exit 99;;
esac
`, { mode: 0o755 });
  writeFileSync(path.join(bin, 'crontab'), `#!/bin/sh
if [ "$1" = -l ]; then cat '${root}/crontab' 2>/dev/null || exit 1; else cat > '${root}/crontab'; fi
`, { mode: 0o755 });
  const calls = () => (existsSync(path.join(root, 'calls')) ? readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n') : []);
  return { bin, calls };
}

/** What a daily run finds: the images on the server, newest first, and what each
 * project's service runs, with its compose files when they matter. */
function serverState(root, images, running) {
  writeFileSync(path.join(root, 'images'), images.map(([id, repo]) => `${id} ${repo}\n`).join(''));
  writeFileSync(path.join(root, 'created'), images.map(([id, , created]) => `${id} ${created}\n`).join(''));
  writeFileSync(path.join(root, 'used'), running.map(service => `${service.join(' ')}\n`).join(''));
}

const run = (script, bin, args = []) => spawnSync('sh', [script, ...args], { encoding: 'utf8',
  env: { PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: path.dirname(bin) } });

test('each compose project keeps its own previous release, whatever the other projects released', () => {
  const root = testFixtureRoot('n-prune-projects-');
  try {
    const tools = fakeTools(root);
    const script = path.join(root, 'prune-images.sh');
    copyFileSync(SOURCE, script);
    const none = (id, day) => [`sha256:${id}`, '<none>', `2026-12-${day}T00:00:00Z`];
    const day = (images, running) => {
      serverState(root, images, running);
      const before = tools.calls().length;
      const result = run(script, tools.bin);
      assert.equal(result.status, 0, result.stderr);
      return tools.calls().slice(before).filter(call => call.startsWith('image rm ')).map(call => call.slice('image rm sha256:'.length));
    };
    const preview = none('preview-1', 10), app = none('app-1', 11), nextPreview = none('preview-2', 12), nextApp = none('app-2', 13), lastApp = none('app-3', 14);
    assert.deepEqual(day([app, preview], [[app[0], 'cloud/app'], [preview[0], 'preview/app']]), []);
    assert.deepEqual(day([nextPreview, app, preview], [[app[0], 'cloud/app'], [nextPreview[0], 'preview/app']]), []);
    // Both previous releases are untagged, and the app's is the newer one.
    assert.deepEqual(day([nextApp, nextPreview, app, preview], [[nextApp[0], 'cloud/app'], [nextPreview[0], 'preview/app']]), []);
    assert.deepEqual(day([lastApp, nextApp, nextPreview, app, preview], [[lastApp[0], 'cloud/app'], [nextPreview[0], 'preview/app']]), ['app-1']);
    // A project's old database image stays beside its old app image.
    const db = ['sha256:db-1', 'postgres', '2026-09-01T00:00:00Z'], nextDb = ['sha256:db-2', 'postgres', '2026-10-01T00:00:00Z'];
    assert.deepEqual(day([app, db], [[app[0], 'cloud/app'], [db[0], 'cloud/postgres']]), []);
    assert.deepEqual(day([nextApp, app, nextDb, db], [[nextApp[0], 'cloud/app'], [nextDb[0], 'cloud/postgres']]), []);
    // An image two projects ran is the way back of both.
    assert.deepEqual(day([none('b', 21), none('a', 20)], [['sha256:a', 'cloud/app'], ['sha256:a', 'preview/app']]), []);
    assert.deepEqual(day([none('c', 22), none('b', 21), none('a', 20)], [['sha256:c', 'cloud/app'], ['sha256:b', 'preview/app']]), []);
    assert.deepEqual(day([none('d', 23), none('c', 22), none('b', 21), none('a', 20)], [['sha256:d', 'cloud/app'], ['sha256:b', 'preview/app']]), []);
    assert.deepEqual(readFileSync(path.join(root, 'prune-images.services'), 'utf8').trim().split('\n').sort(),
      ['sha256:a cloud/app', 'sha256:a preview/app', 'sha256:b preview/app', 'sha256:c cloud/app', 'sha256:d cloud/app']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the version `noticeos rollback` returns to stays, on the first run and beside a newer version that was never put on', () => {
  const root = testFixtureRoot('n-prune-rollback-');
  try {
    const tools = fakeTools(root), script = path.join(root, 'prune-images.sh'), installation = path.join(root, 'stack/deploy/compose/notice cloud');
    copyFileSync(SOURCE, script);
    mkdirSync(path.join(installation, 'stack-apply'), { recursive: true });
    const image = (name, day) => [`sha256:${name.repeat(64)}`, 'example/noticeos', `2026-12-${day}T00:00:00Z`];
    const [a, b, c, d, e] = [image('a', 20), image('b', 21), image('c', 22), image('d', 23), image('e', 24)];
    const files = ['stack', 'backup.compose'].map(name => path.join(installation, `stack/deploy/compose/${name}.yaml`)).join(',');
    const day = (images, app, previous) => {
      serverState(root, images, [[app[0], 'cloud/noticeos', files], [app[0], 'cloud/backup', files]]);
      if (previous) writeFileSync(path.join(installation, 'stack-apply/previous-version.json'), `${JSON.stringify({ schema: 'noticeos-image-previous/1', image: previous[0], revision: null }, null, 2)}\n`);
      const before = tools.calls().length, result = run(script, tools.bin);
      assert.equal(result.status, 0, result.stderr);
      return { said: result.stdout, removed: tools.calls().slice(before).filter(call => /^(image rm|builder)/u.test(call)) };
    };
    const rm = ([id]) => `image rm ${id}`, cache = 'builder prune --force --filter until=168h';
    // C runs, B is the way back, and D was fetched but never put on. No list exists yet.
    const first = day([d, c, b, a], c, b);
    assert.deepEqual(first.removed, []);
    assert.match(first.said, /first run: .* removed nothing/u);
    const second = day([d, c, b, a], c, b);
    assert.deepEqual(second.removed, [rm(a), cache]);
    assert.doesNotMatch(second.said, /first run/u);
    // D is put on and taken off again between two nights, then E is put on.
    assert.deepEqual(day([d, c, b], c, d).removed, [rm(b), cache]);
    assert.deepEqual(day([e, d, c], e, c).removed, [rm(d), cache]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('image cleanup removes only unused images and keeps the newest unused one of each repository it never saw in use', () => {
  const root = testFixtureRoot('n-prune-images-');
  try {
    const tools = fakeTools(root);
    const script = path.join(root, 'prune-images.sh');
    copyFileSync(SOURCE, script);
    const dry = run(script, tools.bin, ['--dry-run']);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /would remove sha256:app-oldest/u);
    assert.match(dry.stdout, /first run will remove nothing/u);
    assert.ok(!tools.calls().some(call => /^(image rm|builder prune)/u.test(call)), 'a dry run removes nothing');
    assert.ok(!existsSync(path.join(root, 'prune-images.services')), 'a dry run writes nothing');

    // Through a pipe the script has no place for its list, so it never removes.
    const piped = spawnSync('sh', { input: readFileSync(SOURCE), encoding: 'utf8', env: { PATH: `${tools.bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: root } });
    assert.match(piped.stdout, /Nothing was removed: .* could not be saved/u, piped.stderr);
    assert.match(run(script, tools.bin).stdout, /first run: .* removed nothing/u);
    assert.ok(!tools.calls().some(call => /^(image rm|builder prune)/u.test(call)), 'the first run removes nothing');

    const result = run(script, tools.bin);
    assert.equal(result.status, 0, result.stderr);
    const removed = tools.calls().filter(call => call.startsWith('image rm ')).map(call => call.slice('image rm '.length));
    assert.deepEqual(removed.sort(), ['sha256:app-old', 'sha256:app-oldest', 'sha256:demo-old', 'sha256:referenced']);
    assert.match(result.stdout, /kept sha256:app-previous \(<none>, made 2026-12-14\) as the way back/u);
    assert.match(result.stdout, /kept \S+ \(noticeos-demo, made 2026-11-14\) as the way back/u);
    assert.match(result.stdout, /could not remove sha256:referenced/u);
    assert.match(result.stdout, /free where Docker keeps images: \d/u);
    for (const call of tools.calls()) {
      assert.doesNotMatch(call, /\bvolume\b|\bnetwork\b|container rm|system prune|^rm |image rm -f|image rm --force/u, call);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('installing the daily run keeps other scheduled jobs and adds one line however often it runs', () => {
  const root = testFixtureRoot('n-prune-schedule-');
  try {
    const tools = fakeTools(root);
    const script = path.join(root, 'prune-images.sh');
    copyFileSync(SOURCE, script);
    writeFileSync(path.join(root, 'crontab'), '0 1 * * * echo other\n');
    for (let i = 0; i < 2; i += 1) assert.equal(run(script, tools.bin, ['--install']).status, 0);
    const lines = readFileSync(path.join(root, 'crontab'), 'utf8').trim().split('\n');
    assert.deepEqual(lines, ['0 1 * * * echo other', `17 4 * * * sh '${script}' >> '${path.join(root, 'prune-images.log')}' 2>&1 # notice-prune-images`]);

    assert.equal(run(script, tools.bin, ['--uninstall']).status, 0);
    assert.equal(readFileSync(path.join(root, 'crontab'), 'utf8'), '0 1 * * * echo other\n');
    assert.equal(run(script, tools.bin, ['--install', 'extra']).status, 2);
    assert.equal(tools.calls().length, 0, 'scheduling never calls Docker');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
