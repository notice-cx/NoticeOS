import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const workflow = readFileSync(new URL('../.github/workflows/claude-review.yml', import.meta.url), 'utf8');
/** The text of one job, from its name to the next job. */
const job = name => workflow.split(/^(?= {2}\w+:$)/mu).find(part => part.startsWith(`  ${name}:\n`));
const script = name => job(name).split('          script: |\n')[1].replaceAll(/^ {12}/gmu, '');
const AsyncFunction = (async () => {}).constructor;

const HEAD = 'a'.repeat(40);
const NEWER = 'b'.repeat(40);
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

const publish = (review, { files = ['src/a.ts', 'src/b.ts'], ...rest } = {}) =>
  run('publish', { ...rest, env: { FILES: JSON.stringify(files), REVIEW: review ? JSON.stringify({ files, evidence: 'Fine.', ...review }) : '' } });

test('Claude reads a commit unless CodeRabbit is reading it or has read it', async () => {
  const reading = { ...RATE_LIMITED, status: 'in_progress', conclusion: null };
  const finished = { ...RATE_LIMITED, conclusion: 'success' };
  assert.equal((await run('pick')).head, HEAD);
  assert.equal((await run('pick', { checks: [reading, RATE_LIMITED] })).head, HEAD);
  assert.equal((await run('pick', { checks: [undefined] })).head, HEAD, 'no answer from CodeRabbit');
  assert.equal((await run('pick', { checks: [finished] })).head, undefined);
  assert.equal((await run('pick', { checks: [reading] })).head, undefined);
  assert.equal((await run('pick', { checks: [finished], eventName: 'workflow_dispatch' })).head, HEAD, 'asked for by hand');
  const asked = { user: { login: 'github-actions[bot]' }, state: 'CHANGES_REQUESTED' };
  assert.equal((await run('pick', { checks: [finished], reviews: [asked] })).head, HEAD, 'its own change request is open');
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
  for (const file of ['.github/workflows/ci.yml', '.coderabbit.yaml', 'AGENTS.md', 'docs/CLAUDE.md', '.claude/settings.json']) {
    assert.deepEqual(await event({ verdict: 'approve' }, { files: ['src/a.ts', file] }), [`COMMENT ${HEAD}`], file);
  }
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
  const { reviews } = await publish({ verdict: 'changes', evidence: '**Bad.** @someone <img src=x> [x](https://example.com) `a@b`' });
  assert.match(reviews[0].body, /\*\*Bad\.\*\* &#64;someone &#60;img src=x> &#91;x\]\(https:\/\/example\.com\) `a@b`$/u);
});

test('the job with the credential cannot write, and is behind the main-only environment', () => {
  assert.equal(workflow.split('secrets.').length, 2);
  assert.match(job('review'), /environment:\n {6}name: claude-review\n/u);
  assert.match(job('review'), /secrets\.CLAUDE_CODE_OAUTH_TOKEN/u);
  assert.doesNotMatch(job('review'), /: write/u);
  assert.doesNotMatch(workflow, /^ {2}pull_request:/mu);
});
