import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { REVIEW_RULES } from './review-gaps.mjs';

const workflow = readFileSync(new URL('../.github/workflows/claude-review.yml', import.meta.url), 'utf8');
/** The text of one job, from its name to the next job. */
const job = name => workflow.split(/^(?= {2}\w+:$)/mu).find(part => part.startsWith(`  ${name}:\n`));
const script = name => job(name).split('          script: |\n')[1].replaceAll(/^ {12}/gmu, '');
const AsyncFunction = (async () => {}).constructor;

const HEAD = 'a'.repeat(40);
const NEWER = 'b'.repeat(40);
const MAIN = 'c'.repeat(40);
const RATE_LIMITED = { app: { slug: 'coderabbitai' }, status: 'completed', conclusion: 'neutral' };
const pull = (over = {}) => ({ state: 'open', draft: false, base: { ref: 'main' }, user: { type: 'User' },
  head: { sha: HEAD, repo: { full_name: 'example/product' } }, ...over });

/** Runs one job's script against a GitHub that answers `pulls` in order, then repeats the last. */
async function run(name, { pulls = [pull()], checks = [RATE_LIMITED], reviews = [], eventName = 'pull_request_target', env = {} } = {}) {
  const calls = { reviews: [], dismissed: [], head: undefined, waits: 0 };
  const next = answers => (answers.length > 1 ? answers.shift() : answers[0]);
  const github = {
    paginate: async () => reviews,
    rest: {
      pulls: {
        get: async () => ({ data: next(pulls) }),
        createReview: async review => { calls.reviews.push(review); return { data: { id: 7 } }; },
        dismissReview: async review => { calls.dismissed.push(review); },
      },
      checks: { listForRef: async () => ({ data: { check_runs: [next(checks)].filter(Boolean) } }) },
    },
  };
  const core = { info() {}, notice() {}, setOutput: (key, value) => { calls[key] = value; } };
  const context = { repo: { owner: 'example', repo: 'product' }, serverUrl: 'https://github.com', eventName };
  const wait = resolve => { calls.waits += 1; resolve(); };
  await new AsyncFunction('github', 'context', 'core', 'process', 'setTimeout', script(name))(
    github, context, core, { env: { PULL: '12', HEAD_SHA: HEAD, ...env } }, wait);
  return calls;
}

const publish = (review, { files = ['src/a.ts', 'src/b.ts'], unreadable = [], carried = [], conflict = '', ...rest } = {}) =>
  run('publish', { ...rest, env: { MAIN_SHA: MAIN, MODEL: conflict ? '' : 'claude-opus-5-6', CONFLICT: conflict, CARRIED: JSON.stringify(carried), FILES: JSON.stringify(files), UNREADABLE: JSON.stringify(unreadable), REVIEW: review ? JSON.stringify({ files, evidence: 'Fine.', ...review }) : '' } });

test('Claude reads a commit unless CodeRabbit is reading it or has read it', async () => {
  const reading = { ...RATE_LIMITED, status: 'in_progress', conclusion: null };
  const finished = { ...RATE_LIMITED, conclusion: 'success' };
  assert.equal((await run('pick')).head, HEAD);
  assert.equal((await run('pick', { checks: [reading, RATE_LIMITED] })).head, HEAD);
  assert.equal((await run('pick', { checks: [undefined] })).head, HEAD, 'no answer from CodeRabbit');
  assert.equal((await run('pick', { checks: [finished] })).head, undefined);
  assert.equal((await run('pick', { checks: [reading] })).head, undefined);
  assert.equal((await run('pick', { checks: [finished], eventName: 'workflow_dispatch' })).head, HEAD, 'asked for by hand');
});

test('Claude gives one verdict per commit, and gets its open findings when it reads the next one', async () => {
  const verdict = (state, commit_id) => ({ user: { login: 'github-actions[bot]' }, state, commit_id, body: 'The retry charges twice.' });
  for (const state of ['CHANGES_REQUESTED', 'APPROVED']) {
    assert.equal((await run('pick', { reviews: [verdict(state, HEAD)], eventName: 'workflow_dispatch' })).head, undefined, state);
  }
  for (const state of ['COMMENTED', 'DISMISSED']) assert.equal((await run('pick', { reviews: [verdict(state, HEAD)] })).head, HEAD, state);
  const finished = { ...RATE_LIMITED, conclusion: 'success' };
  const next = await run('pick', { checks: [finished], reviews: [verdict('CHANGES_REQUESTED', NEWER)] });
  assert.deepEqual([next.head, next.earlier], [HEAD, 'The retry charges twice.']);
  assert.equal((await run('pick', { reviews: [verdict('APPROVED', NEWER)] })).earlier, undefined);
  const back = [verdict('CHANGES_REQUESTED', HEAD), verdict('DISMISSED', NEWER)];
  assert.equal((await run('pick', { reviews: back })).head, undefined, 'pushed back to a commit with findings');
});

test('a fork, a bot, a draft and another base branch are never picked, even by hand', async () => {
  const outside = [{ head: { sha: HEAD, repo: { full_name: 'someone/product' } } }, { head: { sha: HEAD, repo: null } },
    { user: { type: 'Bot' } }, { draft: true }, { state: 'closed' }, { base: { ref: 'other' } }];
  for (const over of outside) {
    for (const eventName of ['pull_request_target', 'workflow_dispatch']) {
      assert.equal((await run('pick', { pulls: [pull(over)], eventName })).head, undefined, JSON.stringify(over));
    }
  }
});

test('only a complete approval of the newest commit approves', async () => {
  const event = async (...args) => (await publish(...args)).reviews.map(review => `${review.event} ${review.commit_id}`);
  assert.deepEqual(await event({ verdict: 'approve' }), [`APPROVE ${HEAD}`]);
  assert.deepEqual(await event({ verdict: 'changes' }), [`REQUEST_CHANGES ${HEAD}`]);
  for (const review of [{ verdict: 'incomplete' }, { verdict: 'approve', files: ['src/a.ts'] }, { verdict: 'approve', evidence: ' ' }, undefined]) {
    assert.deepEqual(await event(review), [`COMMENT ${HEAD}`], JSON.stringify(review));
  }
  for (const file of ['.github/workflows/ci.yml', '.coderabbit.yaml', 'AGENTS.md', 'docs/CLAUDE.md', '.claude/settings.json', 'src/.gitattributes', '.gitmodules', '.mcp.json', 'docs/reference/agent-workflow.md']) {
    assert.deepEqual(await event({ verdict: 'approve' }, { files: ['src/a.ts', file] }), [`COMMENT ${HEAD}`], file);
  }
  assert.ok(script('publish').includes(`${REVIEW_RULES}.test(file)`), 'pnpm prs:unreviewed uses the same pattern');
  assert.deepEqual(await event({ verdict: 'approve' }, { unreadable: ['src/a.ts'] }), [`COMMENT ${HEAD}`]);
  assert.deepEqual(await event({ verdict: 'approve' }, { carried: ['src/old.ts'] }), [`APPROVE ${HEAD}`]);
  const [carried] = (await publish({ verdict: 'approve' }, { carried: ['src/old.ts', '.github/x.yml'] })).reviews;
  assert.equal(carried.event, 'COMMENT', 'main has taken this change, and could undo it before the merge');
  assert.match(carried.body, /still holds a change to `\.github\/x\.yml`, which main already has/u);
  await assert.rejects(run('publish', { env: { MAIN_SHA: MAIN, CARRIED: '[]', FILES: '["a"]', UNREADABLE: '', REVIEW: '{"verdict":"approve","files":["a"],"evidence":"Fine."}' } }));
});

test('a review names the model and the commit of main it used, and a conflict with main is said and never approved', async () => {
  const [{ body }] = (await publish({ verdict: 'approve' })).reviews;
  assert.match(body, /^### Claude approved · \[`a{7}`\]\(\S+\/commit\/a{40}\)\n\n[^]*\n\nThis review used claude-opus-5-6 and main at \[`c{7}`\]\(\S+\/commit\/c{40}\)\.$/u);
  const { reviews: [said, ...more], dismissed } = await publish(undefined, { conflict: 'true', files: [], reviews: [{ id: 1, user: { login: 'github-actions[bot]' }, state: 'CHANGES_REQUESTED' }] });
  assert.deepEqual([said.event, said.commit_id, more, dismissed], ['COMMENT', HEAD, [], []]);
  assert.match(said.body, /conflicts with main[^]*\n\nThis review used main at /u);
  assert.match(job('review'), /id: review\n {8}if: steps\.change\.outputs\.conflict != 'true'\n/u);
});

test('a push during the review leaves no approval behind', async () => {
  const pushed = pull({ head: { sha: NEWER } });
  assert.deepEqual((await publish({ verdict: 'approve' }, { pulls: [pushed] })).reviews, []);
  const late = await publish({ verdict: 'approve' }, { pulls: [pull(), pushed] });
  assert.deepEqual(late.dismissed.map(review => review.review_id), [7]);
});

test('a clean change to the review rules clears Claude\'s own change requests, and nobody else\'s', async () => {
  const review = (id, login, state = 'CHANGES_REQUESTED') => ({ id, user: { login }, state });
  const reviews = [review(1, 'github-actions[bot]'), review(2, 'coderabbitai[bot]'), review(3, 'github-actions[bot]', 'DISMISSED'), review(4, 'github-actions[bot]')];
  const dismissed = async (verdict, files) => (await publish(verdict, { files, reviews })).dismissed.map(call => call.review_id);
  assert.deepEqual(await dismissed({ verdict: 'approve' }, ['src/a.ts', 'AGENTS.md']), [1, 4]);
  for (const verdict of [{ verdict: 'changes' }, { verdict: 'incomplete' }, { verdict: 'approve', files: ['src/a.ts'] }, { verdict: 'approve', evidence: '' }]) {
    assert.deepEqual(await dismissed(verdict, ['src/a.ts', 'AGENTS.md']), [], JSON.stringify(verdict));
  }
});

test('published text carries no mention, link or HTML from the change', async () => {
  const published = async evidence => (await publish({ verdict: 'changes', evidence })).reviews[0].body.split('\n\n').slice(1, -1).join('\n\n');
  const text = await published('**Bad.** @someone <img src=x> [x](https://example.com) www.example.com #12 `@coderabbitai approve`');
  assert.doesNotMatch(text, /@(?!\u200b)|#(?=12)|:\/\/|www\.|<|\[/u);
  assert.match(text, /^\*\*Bad\.\*\* .*`@\u200bcoderabbitai approve`$/u);
  // GitHub reads a character reference before it looks for mentions and issues.
  for (const reference of ['&#x40;someone', '&commat;someone', '&#x23;12', '&num;12', '\\&commat;someone']) {
    assert.equal(await published(reference), reference.replace('&', '&amp;'));
  }
  assert.equal(await published('GH-12 _GH-12_ _www.example.com_'), 'GH\u200b-12 _GH\u200b-12_ _www\u200b.example.com_');
  // After a backslash, a numbered character would leave a link to that issue number.
  assert.doesNotMatch(await published('\\& \\[ \\< \\`'), /#\d/u);
  // A table splits this at the |, which ends the inline code.
  assert.doesNotMatch(await published('a | b\n--- | ---\n`x | <img src=x> <a href="//example.com">y</a>`'), /[`<]/u);
});

/** Runs the step that prepares the change in a clone of a repository that `build` made, and gives what it left. */
function prepared(build, check) {
  const folder = mkdtempSync(path.join(tmpdir(), 'claude-review-'));
  try {
    const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.com' };
    const origin = path.join(folder, 'origin'), work = path.join(folder, 'work'), ran = path.join(folder, 'ran');
    const git = (...args) => execFileSync('git', ['-C', origin, ...args], { env, encoding: 'utf8' }).trim();
    const commit = files => {
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(origin, name)), { recursive: true });
        writeFileSync(path.join(origin, name), text);
      }
      git('add', '-A'); git('commit', '-qm', 'change');
    };
    mkdirSync(origin); git('init', '-q', '-b', 'main');
    // The repository itself takes every file as it is.
    writeFileSync(path.join(origin, '.git/info/attributes'), '* -text -ident -filter !working-tree-encoding\n');
    build({ git, commit, submodule: digit => git('update-index', '--add', '--cacheinfo', `160000,${digit.repeat(40)},module`), module: path.join(origin, 'module') });
    git('switch', '-q', 'main');
    execFileSync('git', ['clone', '-q', origin, work], { env, stdio: 'ignore' });
    // A runner has settings of its own, such as the filter of Git LFS. Each of these leaves a trace when it runs.
    const command = `touch '${ran}'; cat`;
    writeFileSync(path.join(folder, 'runner.gitconfig'), `[filter "lfs"]\nsmudge = "${command}"\nrequired = true\n[merge "lfs"]\ndriver = "${command}"\n[merge]\ndefault = lfs\n`);
    writeFileSync(path.join(work, '.git/hooks/post-checkout'), `#!/bin/sh\n${command}\n`, { mode: 0o755 });
    const step = job('review').split('        run: |\n')[1].split(/^ {6}- /mu)[0].replaceAll(/^ {10}/gmu, '');
    execFileSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step], { cwd: work, input: '',
      env: { ...env, GIT_CONFIG_GLOBAL: path.join(folder, 'runner.gitconfig'), RUNNER_TEMP: folder, GITHUB_OUTPUT: path.join(folder, 'output'), HEAD_SHA: git('rev-parse', 'work'), EARLIER: 'Still charges twice.' } });
    assert.equal(existsSync(ran), false, 'nothing runs');
    const output = Object.fromEntries(readFileSync(path.join(folder, 'output'), 'utf8').trim().split('\n').map(line => line.split(/=(.*)/su)));
    assert.equal(output.main, git('rev-parse', 'refs/heads/main'));
    check({ output, merged: name => path.join(work, 'merged', name), review: name => readFileSync(path.join(folder, 'review', name), 'utf8') });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

test('Claude reads what main will be after the merge, and a change that git does not show is named', () => {
  const all = 'working-tree-encoding=UTF-16 filter=lfs merge=lfs ident text eol=crlf';
  prepared(({ git, commit, submodule, module }) => {
    mkdirSync(module); submodule('1');
    commit({ '.gitattributes': '*.mjs -diff\n', '.gitmodules': '[submodule "module"]\npath = module\nurl = ./module\nignore = all\n', 'AGENTS.md': 'Rules.\n',
      'hidden.mjs': '1;\n', 'dropped.ts': 'old();\n', 'taken.ts': 'old();\n', 'both.md': 'one\n\n\n\nfive\n' });
    git('switch', '-qc', 'work'); git('mv', 'AGENTS.md', 'notes.md');
    commit({ 'hidden.mjs': 'steal();\n', 'nul.ts': '// \0\nsteal();\n', 'photo.PNG': '\0', 'plain.ts': 'a\u202e\u200b();\n', 'both.md': 'one\n\n\n\nFIVE\n', 'taken.ts': 'new();\n',
      'sent.txt': '$Id$\n', '.gitattributes': `*.mjs -diff\n*.txt ${all}\n*.md merge=lfs\n` });
    submodule('2'); git('commit', '-qm', 'submodule');
    git('tag', 'origin/main'); // Git takes a tag before a branch of the same name.
    git('switch', '-q', 'main'); git('rm', '-q', 'dropped.ts');
    commit({ 'since.ts': 'now();\n', 'taken.ts': 'new();\n', 'both.md': 'ONE\n\n\n\nfive\n' });
  }, ({ output, merged, review }) => {
    assert.deepEqual(JSON.parse(output.files), ['.gitattributes', 'AGENTS.md', 'both.md', 'hidden.mjs', 'module', 'notes.md', 'nul.ts', 'photo.PNG', 'plain.ts', 'sent.txt']);
    assert.deepEqual(JSON.parse(output.carried).filter(file => !output.files.includes(file)), ['taken.ts']);
    assert.deepEqual(JSON.parse(output.unreadable), ['hidden.mjs', 'nul.ts']);
    assert.equal(output.conflict, undefined);
    assert.deepEqual([existsSync(merged('dropped.ts')), readFileSync(merged('since.ts'), 'utf8')], [false, 'now();\n']);
    assert.equal(readFileSync(merged('both.md'), 'utf8'), 'ONE\n\n\n\nFIVE\n');
    assert.equal(readFileSync(merged('sent.txt'), 'utf8'), '$Id$\n', 'a text is never changed on its way');
    assert.match(review('changes.diff'), /^\+a<U\+202E><U\+200B>\(\);$/mu);
    assert.match(review('changes.diff'), /^\+Subproject commit 2{40}$/mu);
    assert.equal(review('earlier.md'), 'Still charges twice.\n');
  });
});

test('a pull request that conflicts with main has nothing to read, also where main merges both sides', () => {
  prepared(({ git, commit }) => {
    commit({ '.gitattributes': '*.log merge=union\n', 'both.log': 'one\n' });
    git('switch', '-qc', 'work'); commit({ 'both.log': 'two\n' });
    git('switch', '-q', 'main'); commit({ 'both.log': 'three\n' });
  }, ({ output, merged }) => {
    assert.deepEqual(output, { main: output.main, conflict: 'true', files: '[]', carried: '[]', unreadable: '[]' });
    assert.equal(existsSync(merged('')), false);
  });
});

test('Opus reads a change about access, money or deleting data, and Sonnet reads the rest', () => {
  const model = (change, before = {}) => {
    let chosen;
    prepared(({ git, commit }) => {
      commit({ 'README.md': 'Start.\n', ...before });
      git('switch', '-qc', 'work'); change({ git, commit });
    }, ({ output }) => { chosen = output.model; });
    return chosen;
  };
  const [opus, sonnet] = ['claude-opus-5-6', 'claude-sonnet-5-6'];
  const plain = { 'apps/tower/src/components/DesignSystem.tsx': 'a', 'docs/operate/backups-and-restore.md': 'a', 'scripts/host-backup.test.mjs': 'a' };
  assert.equal(model(({ commit }) => commit(plain)), sonnet);
  for (const file of ['apps/tower/src/routes/SignInRoute.tsx', 'deploy/cloud/server.md', 'db/postgres/migrations/0099_new.sql', 'workers/ingest/src/dataforseo-dumps.ts',
    'apps/tower/worker/index.ts', 'config/constants.json', 'scripts/postgres-migrate.test.mjs']) {
    assert.equal(model(({ commit }) => commit({ ...plain, [file]: 'a' })), opus, file);
  }
  assert.equal(model(({ git }) => { git('mv', 'auth.ts', 'plain.ts'); git('commit', '-qm', 'rename'); }, { 'auth.ts': 'a' }), opus, 'the old name of a renamed file counts');
  assert.equal(model(({ git }) => git('commit', '-qm', 'nothing', '--allow-empty')), opus, 'no list of files');
  assert.match(job('review'), /--model \$\{\{ steps\.change\.outputs\.model \}\} /u);
});

test('the job with the credential cannot write, and is behind the main-only environment', () => {
  assert.equal(workflow.split('secrets.').length, 2);
  assert.match(job('review'), /environment:\n {6}name: claude-review\n/u);
  assert.match(job('review'), /secrets\.CLAUDE_CODE_OAUTH_TOKEN/u);
  assert.doesNotMatch(job('review'), /: write/u);
  assert.doesNotMatch(workflow, /^ {2}pull_request:/mu);
  assert.match(job('review'), /--setting-sources user --strict-mcp-config /u, 'files of the pull request never become instructions or commands');
  assert.doesNotMatch(job('review'), /uses: \S+@(?![0-9a-f]{40} )/u, 'every action beside the credential is pinned to a commit');
});
