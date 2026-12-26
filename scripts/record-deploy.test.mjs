// deploy/record-deploy/record-deploy.mjs: what a product runs after a release.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { main, readRelease, releaseNote, tasksIn } from '../deploy/record-deploy/record-deploy.mjs';

const SCRIPT = fileURLToPath(new URL('../deploy/record-deploy/record-deploy.mjs', import.meta.url));
const KEY = 'product-key-that-stays-secret';
const ADDRESS = 'https://ingest.example.com';
const GIT_ENV = { PATH: process.env.PATH, HOME: os.tmpdir(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'A', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'A', GIT_COMMITTER_EMAIL: 'a@example.com' };

/** A product's repository with one empty commit for each message. */
function product(t, ...messages) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'record-deploy-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
  git('init', '-q');
  const commits = messages.map((message) => {
    git('commit', '-q', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD');
  });
  return { cwd, commits };
}

/** One run with what it printed and what it sent. `answers` are given in order,
 * the last one for every later call. */
async function run(cwd, args, answers, env = {}) {
  const said = { out: '', err: '' };
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url: String(url), key: init.headers.authorization, redirect: init.redirect, body: JSON.parse(init.body) });
    const answer = answers[Math.min(sent.length, answers.length) - 1];
    if (answer instanceof Error) throw answer;
    return new Response(typeof answer[1] === 'string' ? answer[1] : JSON.stringify(answer[1]), { status: answer[0] });
  };
  await main(['--asset', 'example.com', ...args], { cwd, fetchImpl, waits: [0, 0],
    env: { ...GIT_ENV, NOTICEOS_INGEST_URL: ADDRESS, NOTICEOS_ASSET_TOKEN: KEY, ...env },
    out: { write: (text) => { said.out += text; } }, err: { write: (text) => { said.err += text; } } });
  assert.ok(!`${said.out}${said.err}`.includes(KEY), 'the key was printed');
  return { ...said, sent };
}
const recorded = [201, { created: true, duplicate: false, check: 'opened' }];

test('a release is recorded with its commit and the task its commit names', async (t) => {
  const { cwd, commits } = product(t, 'shop-7gd clearer meal plan titles');
  const { out, err, sent } = await run(cwd, ['--task-prefix', 'shop'], [recorded]);
  assert.deepEqual(sent, [{ url: `${ADDRESS}/api/annotations`, key: `Bearer ${KEY}`, redirect: 'manual',
    body: { asset: 'example.com', kind: 'deploy', ref: commits[0], note: 'shop-7gd clearer meal plan titles\nRefs: shop-7gd' } }]);
  assert.match(out, /^Notice recorded this deploy of example\.com, commit [0-9a-f]{12}\. Tasks: shop-7gd\. The outcome check for shop-7gd is open\.\n$/u);
  assert.equal(err, '');
});

test('a release without a task is recorded and says so', async (t) => {
  const { cwd } = product(t, 'Clearer titles');
  const { out, sent } = await run(cwd, [], [[201, { created: true, duplicate: false, check: 'no_task' }]]);
  assert.equal(sent[0].body.note, 'Clearer titles\nNo task named');
  assert.match(out, /names no task, so no outcome check opened/u);
});

test('the same release sent twice sends the same record and says Notice has it', async (t) => {
  const { cwd } = product(t, 'Titles (shop-7gd)');
  const first = await run(cwd, ['--task-prefix', 'shop'], [recorded]);
  const second = await run(cwd, ['--task-prefix', 'shop'], [[200, { created: false, duplicate: true, check: 'exists' }]]);
  assert.deepEqual(second.sent, first.sent);
  assert.match(second.out, /already has this deploy of example\.com, commit [0-9a-f]{12}\. Its task already has an outcome check\.\n$/u);
});

test('a release that Notice already had is described without the tasks of this run', async (t) => {
  const { cwd } = product(t, 'Titles');
  const again = async (check, ...args) => (await run(cwd, args, [[200, { created: false, duplicate: true, check }]])).out;
  assert.match(await again('no_finding'), /\. No outcome check opened: example\.com has no finding behind its task that Google clicks for one page or one search can judge\.\n$/u);
  assert.match(await again('too_old'), /\. No outcome check opened: its task first shipped too long ago\.\n$/u);
  assert.match(await again('opened'), /\. The outcome check for its task is open\.\n$/u);
  assert.match(await again('several_tasks', '--task', 'shop-2'), /commit [0-9a-f]{12}\. It names several tasks, so no outcome check opened\. To measure one of them, choose "Log a change"/u);
  assert.match(await again('other_tasks', '--task', 'shop-2', '--task', 'shop-3'), /does not name all of shop-2, shop-3\. To open an outcome check, .* a deploy of the task it is for\.\n$/u);
});

test('a release that Notice has with other tasks says so, and what the person can do', async (t) => {
  const { cwd } = product(t, 'Titles (shop-7gd)');
  const { out, err } = await run(cwd, ['--task-prefix', 'shop'], [[200, { created: false, duplicate: true, check: 'other_tasks' }]]);
  assert.match(out, /already has this deploy of example\.com, commit [0-9a-f]{12}\. That record stays as it is and does not name shop-7gd\. To open an outcome check, choose "Log a change" on the product's Results tab and record a deploy of shop-7gd\.\n$/u);
  assert.equal(err, '');
});

test('tasks are read from every commit since the last release, or from the released one alone', (t) => {
  const { cwd, commits } = product(t, 'shop-1 old', 'shop-2 first', 'Merge\n\nBody about shop-9.\nRefs: shop-3', 'shop-2 again');
  const read = (options) => readRelease({ commit: 'HEAD', prefix: 'shop', tasks: [], ...options }, { cwd, env: GIT_ENV });
  assert.deepEqual(read({ since: commits[0] }).tasks, ['shop-2', 'shop-3']);
  assert.deepEqual(read({}).tasks, ['shop-2']);
  assert.deepEqual(read({ since: commits[0], tasks: ['shop-5'] }).tasks, ['shop-5']);
  // A shallow clone does not hold the earlier release.
  assert.deepEqual(read({ since: 'f'.repeat(40) }), { commit: commits[3], title: 'shop-2 again', tasks: ['shop-2'], missed: true });
});

test('the note holds the title alone and names the chosen tasks only', async (t) => {
  const note = async (message, args) => (await run(product(t, message).cwd, args, [recorded])).sent[0].body.note;
  const body = 'Clearer titles\n\nMore about them.\n\nRefs: shop-1';
  assert.equal(await note(body, []), 'Clearer titles\nRefs: shop-1');
  assert.equal(await note(body, ['--task', 'shop-2']), 'Clearer titles\nRefs: shop-2');
  assert.equal(await note(body, ['--task-prefix', 'other']), 'Clearer titles\nNo task named');
  // Cut to 200 characters as one text, this message would end in "Refs: shop-a1".
  assert.equal(await note(`Clearer titles\n\n${'x'.repeat(171)}\nRefs: shop-a1b`, []), 'Clearer titles\nRefs: shop-a1b');
  for (const title of ['Refs: shop-1 titles', 'Titles (refs:: shop-1)']) {
    assert.equal(await note(title, ['--task', 'shop-2']), `${title.replace(/refs:+/i, 'Refs')}\nRefs: shop-2`);
  }
});

test('only a task id counts as one', () => {
  assert.deepEqual(tasksIn('Fix non-shop-2x and shop-window-3, close shop-a1b.2.', 'shop'), ['shop-a1b.2']);
  assert.deepEqual(tasksIn('A follow-up to well-known pages', undefined), []);
  assert.deepEqual(tasksIn('Titles\n\nRefs: shop-1, shop-2 and more-words', undefined), ['shop-1', 'shop-2']);
  assert.deepEqual(tasksIn('Titles\n\nRefs: other-1', 'shop'), []);
});

test('a note stays inside the limit and on its own lines', async (t) => {
  const many = releaseNote({ title: 'T', tasks: Array.from({ length: 300 }, (_, index) => `shop-${index}`) });
  assert.ok(many.length < 800);
  assert.match(many, / and \d+ more$/u);
  const { cwd } = product(t, `${'🙂'.repeat(300)}\u202e\u0007 end`);
  assert.equal((await run(cwd, [], [recorded])).sent[0].body.note, `${'🙂'.repeat(200)}\nNo task named`);
});

test('a passing failure is tried again', async (t) => {
  const { cwd } = product(t, 'Titles');
  const { out, err, sent } = await run(cwd, [], [new TypeError('fetch failed'), [503, 'busy'], recorded]);
  assert.equal(sent.length, 3);
  assert.match(out, /recorded this deploy/u);
  assert.equal(err, '');
});

test('a deploy that is not recorded says why, once, and repeats nothing it was told', async (t) => {
  const { cwd } = product(t, 'Titles');
  const refused = Object.assign(new TypeError(`bad header ${KEY}`), { cause: { code: 'ECONNREFUSED' } });
  for (const [answer, calls, reason] of [
    [[401, { error: KEY }], 1, 'did not accept the key for example.com'],
    [[403, { detail: KEY }], 1, 'does not let a product record its deploys'],
    [[404, KEY], 1, 'check the address'],
    [[422, { error: 'unknown_asset', detail: KEY }], 1, 'has no product example.com'],
    [[422, { error: 'validation', issues: [{ path: KEY }] }], 1, 'refused the record (422)'],
    [[200, `<html>${KEY}</html>`], 1, 'not as Notice does'],
    [[302, KEY], 1, 'leads to another page, such as a sign-in page'],
    [[500, KEY], 3, 'answered 500'],
    [refused, 3, 'could not be reached (ECONNREFUSED)'],
  ]) {
    const { out, err, sent } = await run(cwd, [], [answer]);
    assert.equal(sent.length, calls, reason);
    assert.ok(err.includes(reason), `${err} should say: ${reason}`);
    assert.match(err, /^Notice did not record this deploy: .+\. The release itself is not affected\.\n$/u);
    assert.equal(out, '');
  }
  const onGitHub = await run(cwd, [], [[401, {}]], { GITHUB_ACTIONS: 'true' });
  assert.match(onGitHub.out, /^::warning title=Deploy not recorded in Notice::Notice did not record this deploy/u);
});

test('a missing or unsafe setting sends nothing and is not repeated', async (t) => {
  const { cwd } = product(t, 'Titles');
  for (const [args, env, reason] of [
    [[], { NOTICEOS_INGEST_URL: undefined }, /NOTICEOS_INGEST_URL is not set/u],
    [[], { NOTICEOS_ASSET_TOKEN: ' ' }, /NOTICEOS_ASSET_TOKEN is not set/u],
    [[], { NOTICEOS_ASSET_TOKEN: `${KEY}\nx` }, /holds a character/u],
    [[], { NOTICEOS_INGEST_URL: `https://u:${KEY}@ingest.example.com` }, /plain address/u],
    [[], { NOTICEOS_INGEST_URL: `${ADDRESS}/?token=${KEY}` }, /plain address/u],
    [[], { NOTICEOS_INGEST_URL: KEY }, /is not an address/u],
    [[], { NOTICEOS_INGEST_URL: 'http://ingest.example.com' }, /must start with https/u],
    [['--task', 'not a task'], {}, /--task takes a task id/u],
    [['--token', KEY], {}, /option this script does not know/u],
    [['--commit', 'nope'], {}, /could not read the released commit/u],
  ]) {
    const { err, sent } = await run(cwd, args, [recorded], env);
    assert.match(err, reason);
    assert.deepEqual(sent, []);
  }
});

test('the copied file runs alone, and a failed send leaves the release green', async (t) => {
  const { cwd, commits } = product(t, 'Titles (shop-7gd)');
  fs.copyFileSync(SCRIPT, path.join(cwd, 'record-deploy.mjs'));
  const bodies = [];
  const paths = [];
  const server = http.createServer((request, response) => {
    let text = '';
    request.on('data', (chunk) => { text += chunk; }).on('end', () => {
      bodies.push(text && JSON.parse(text));
      paths.push(request.url);
      const [status, answer] = [recorded, [401, { error: 'unauthorized' }], [302, {}]][bodies.length - 1] ?? recorded;
      response.writeHead(status, { 'content-type': 'application/json', ...(status === 302 ? { location: '/sign-in' } : {}) }).end(JSON.stringify(answer));
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => server.close());
  const release = () => new Promise((resolve) => {
    execFile(process.execPath, ['record-deploy.mjs', '--asset', 'example.com', '--task-prefix', 'shop'], { cwd,
      env: { ...GIT_ENV, NOTICEOS_INGEST_URL: `http://127.0.0.1:${server.address().port}`, NOTICEOS_ASSET_TOKEN: KEY } },
    (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }));
  });
  const good = await release();
  assert.equal(good.code, 0);
  assert.match(good.stdout, /recorded this deploy/u);
  assert.equal(bodies[0].ref, commits[0]);
  const failed = await release();
  assert.equal(failed.code, 0);
  assert.match(failed.stderr, /did not record this deploy: Notice did not accept the key/u);
  const signIn = await release();
  assert.equal(signIn.code, 0);
  assert.match(signIn.stderr, /leads to another page/u);
  assert.deepEqual(paths, ['/api/annotations', '/api/annotations', '/api/annotations'], 'the key was sent on to the sign-in page');
  assert.ok(!`${good.stdout}${good.stderr}${failed.stdout}${failed.stderr}${signIn.stdout}${signIn.stderr}`.includes(KEY));
});
