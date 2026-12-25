#!/usr/bin/env node
// Which CI jobs a run needs.
//
// A pull request runs the reduced PR lane only when its base branch
// requires the merge queue and the build check: the typechecks, the
// unit suites, the root script suite and the browser smoke journeys (those
// tagged @pull-request, apps/tower/e2e/fixtures.ts). Other PRs, the queue, a push
// to main, the nightly run and a run started by hand run the full lane: every
// job, the automated browser and dev-server journeys and the demo's Ntasks suites.
//
// In the PR lane a job runs only when the change can reach it: a file in a
// folder the job's code lives in, or a scripts/ module that code imports or
// names by file name. A change to dependencies, the toolchain, CI, config/ or
// db/, or to a path no rule knows, runs every PR-lane job. The demo's Ntasks
// suites run in the full lane only: the merge queue catches a break of them
// before the change lands. The app image's checks in the root script job wait for
// the queue too (.github/workflows/ci.yml). The root script suite always runs: it reads every tracked
// Markdown file (product-name.test.mjs, grep-visible.test.mjs), and a change to a file a test reads runs that test.
// So a pull request that changes only documentation runs it alone; the docs
// workflow builds the site.
//
// A push to main whose commit already passed the full lane in the merge queue
// needs no job again: the queue tested that exact commit. The scope finds the
// queue's passing run through the GitHub API; when it cannot, the push runs
// the full lane.
//
// Documentation here is what the skipped jobs never read: docs/ and a
// Markdown file at the repository root. scripts/ci-scope.test.mjs refuses a
// read of any of it from the code those jobs run; a folder under docs/ that
// product code or a runtime suite comes to read is listed in READ_DOCS.
//
//   node scripts/ci-scope.mjs     in GitHub Actions: writes lane=pr|full and
//                                 needed=<job: true|false, as JSON> to $GITHUB_OUTPUT

import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { invokedDirectly } from './invoked-directly.mjs';

/** Every job the scope decides, in the workflow's order. */
export const JOBS = Object.freeze(['tower-unit', 'ingest-unit', 'scripts', 'smoke', 'browser', 'flow-gate', 'demo-ntasks']);

/** Folders under docs/ that runtime suites or product code read. */
export const READ_DOCS = Object.freeze([]);

/** Whether `file` (a repository path) is documentation no runtime suite reads. */
export function unreadByRuntime(file) {
  if (file.startsWith('docs/')) return !READ_DOCS.some((folder) => file.startsWith(folder));
  return !file.includes('/') && file.endsWith('.md');
}

/** Whether a change to `files` needs the runtime suites: every change does,
 * unless each file it touches is documentation they never read. */
export function needsRuntime(files) {
  return files.length === 0 || !files.every(unreadByRuntime);
}

/** No job: a push whose commit passed the full lane in the merge queue. */
export const NONE = Object.freeze(Object.fromEntries(JOBS.map((job) => [job, false])));

/** Only active rules for the target branch can justify deferring suites
 * to the queue. It must test each change by itself, as one commit: the queue
 * checks the app image only when the commit it tests changes it. On missing
 * evidence, spend the extra runner time. */
export async function laneOf(env, request = fetch) {
  const { GITHUB_EVENT_NAME: event, GITHUB_TOKEN: token, GITHUB_BASE_REF: base, GITHUB_REPOSITORY: repository } = env;
  if (event !== 'pull_request' || !token || !base || !repository) return 'full';
  const api = env.GITHUB_API_URL ?? 'https://api.github.com';
  try {
    const response = await request(`${api}/repos/${repository}/rules/branches/${encodeURIComponent(base)}?per_page=100`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return 'full';
    const rules = await response.json();
    const queue = rules.some(rule => rule.type === 'merge_queue'
      && rule.parameters?.grouping_strategy === 'ALLGREEN' && rule.parameters.merge_method === 'SQUASH');
    const build = rules.some(rule => rule.type === 'required_status_checks'
      && rule.parameters?.required_status_checks?.some(check => check.context === 'build'));
    return queue && build ? 'pr' : 'full';
  } catch {
    return 'full';
  }
}

/** The PR-lane jobs a change can skip, each with the folders its code lives
 * in. A job's code also reaches every module it imports or names by file
 * name (scopeGraph). */
export const SCOPES = Object.freeze({
  'tower-unit': ['apps/tower/', 'packages/'],
  'ingest-unit': ['workers/', 'packages/'],
  // The journey server loads the ingest modules by path (apps/tower/e2e/server.mjs).
  smoke: ['apps/tower/', 'workers/ingest/src/', 'packages/'],
});
const SCOPED = Object.keys(SCOPES);

// Unit fixtures are roots of their unit suites, but not of the browser build.
// A browser import can still reach one through the dependency graph.
function scopeRoot(job, file) {
  return SCOPES[job].some((folder) => file.startsWith(folder))
    && !(job === 'smoke' && /^(?:apps\/tower\/test\/|packages\/[^/]+\/test\/)/u.test(file));
}

/** Files outside those folders that reach jobs: dependencies, CI and the
 * store schema (db/ but its Markdown) reach every job; the shared TypeScript
 * base every typecheck and build; the config contract's settings the contract
 * package's typecheck; config/ only the seed-validation tests, since every
 * other test reads fixture copies (scripts/test-config-isolation.mjs). */
const REACHES = [
  [/^(?:pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|\.github\/workflows\/ci\.yml)$|^db\/.*(?<!\.md)$/u, SCOPED],
  [/^tsconfig\.base\.json$/u, ['tower-unit', 'ingest-unit', 'smoke']],
  [/^tsconfig\.config-contract[^/]*\.json$/u, ['ingest-unit']],
  [/^config\//u, ['tower-unit', 'ingest-unit']],
];

/** Folders whose files reach only the jobs the rules above name; a changed
 * file anywhere else runs every PR-lane job. */
const KNOWN = ['apps/tower/', 'workers/', 'packages/', 'scripts/', 'deploy/', 'db/', '.githooks/', '.github/'];

/** Which jobs a run needs, by job name. `files` is what a pull request
 * changes; only the reduced lane reads it. `reaches(job)` is the set of files the
 * job's code imports or names (scopeGraph). `manifest` is the root
 * package.json's changed top-level fields and scripts, when it changed. */
export function neededJobs(lane, files = [], reaches = scopeGraph(), manifest = null) {
  if (lane !== 'pr') return Object.fromEntries(JOBS.map((job) => [job, job !== 'smoke']));
  const runtime = files.filter((file) => !unreadByRuntime(file));
  const pr = { scripts: true, browser: false, 'flow-gate': false, 'demo-ntasks': false };
  for (const job of SCOPED) pr[job] = files.length === 0;
  for (const file of runtime) {
    const rule = REACHES.find(([pattern]) => pattern.test(file));
    const jobs = rule ? rule[1]
      : file === 'package.json' ? manifestJobs(manifest)
      : !KNOWN.some((folder) => file.startsWith(folder)) ? SCOPED
      : SCOPED.filter((job) => scopeRoot(job, file) || reaches(job).has(file));
    for (const job of jobs) pr[job] = true;
  }
  return Object.fromEntries(JOBS.map((job) => [job, pr[job]]));
}

/** The jobs a root package.json change reaches: its scripts run in the root
 * suite; any other field (the package manager, engines, dependencies) reaches
 * every job. */
function manifestJobs(manifest) {
  return !manifest || manifest.fields.some((field) => field !== 'scripts') ? SCOPED : [];
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CODE = /\.(?:[cm]?[jt]sx?)$/u;
const IMPORT = /(?:from\s*|import\s*\(\s*|import\s+|require\s*\(\s*|new URL\(\s*)['"`]([^'"`]+)['"`]/gu;
const NAMED = /['"`/]([\w.-]+\.(?:[cm]?[jt]sx?|json|sql|sh))['"`]/gu;
/** Specifier prefixes the Tower's Vite config maps to folders. */
const ALIASES = [['@/', 'apps/tower/src/'], ['@shared/', 'apps/tower/shared/']];

/** For each scoped job, the files its code reaches: the modules it imports,
 * and any scripts/ file its code names, which covers a script it spawns or a
 * fixture it reads by name. Over-reaching only runs more. */
export function scopeGraph(root = REPO_ROOT) {
  let graph;
  const cache = new Map();
  return (job) => {
    graph ??= repositoryGraph(root);
    if (!cache.has(job)) cache.set(job, graph(job));
    return cache.get(job);
  };
}

/** For a job, the files its code reaches, read from the tracked files. */
function repositoryGraph(root) {
  const listed = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  const tracked = listed.stdout.split('\0').filter(Boolean);
  const exists = new Set(tracked);
  const byName = new Map();
  for (const file of tracked.filter((name) => name.startsWith('scripts/'))) {
    const name = path.posix.basename(file);
    byName.set(name, [...(byName.get(name) ?? []), file]);
  }
  const resolve = (from, specifier) => {
    const alias = ALIASES.find(([prefix]) => specifier.startsWith(prefix));
    if (!alias && !specifier.startsWith('.')) return null;
    const bare = alias ? alias[1] + specifier.slice(alias[0].length) : path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier.split('?')[0]));
    for (const candidate of [bare, bare.replace(/\.mjs$/u, '.mts'), bare.replace(/\.js$/u, '.ts'), `${bare}.ts`, `${bare}.tsx`, `${bare}.mjs`, `${bare}/index.ts`]) {
      if (exists.has(candidate)) return candidate;
    }
    return null;
  };
  const roots = Object.fromEntries(SCOPED.map((job) => [job,
    tracked.filter((file) => CODE.test(file) && scopeRoot(job, file))]));
  return (job) => {
    const seen = new Set(roots[job]);
    const queue = [...seen];
    for (let file = queue.shift(); file; file = queue.shift()) {
      if (!CODE.test(file)) continue;
      const text = readFileSync(path.join(root, file), 'utf8');
      const found = [...text.matchAll(IMPORT)].map(([, specifier]) => resolve(file, specifier));
      // A generated .mjs and the .mts it is written from are one module.
      for (const target of found.filter(Boolean)) found.push(target.replace(/\.mts$/u, '.mjs'), target.replace(/\.mjs$/u, '.mts'));
      for (const [, name] of text.matchAll(NAMED)) found.push(...(byName.get(name) ?? []));
      for (const target of found) {
        // A root suite test file runs in its own job, whoever names it.
        if (target && exists.has(target) && !seen.has(target) && !/^scripts\/[^/]+\.test\.mjs$/u.test(target)) {
          seen.add(target);
          queue.push(target);
        }
      }
    }
    return seen;
  };
}

/** The root package.json's top-level fields and scripts a pull request
 * changes, or null when either side cannot be read. */
function manifestChange(cwd) {
  const read = (revision) => {
    const shown = spawnSync('git', ['show', `${revision}:package.json`], { cwd, encoding: 'utf8' });
    try {
      return shown.status === 0 ? JSON.parse(shown.stdout) : null;
    } catch {
      return null;
    }
  };
  const [before, after] = [read('HEAD^1'), read('HEAD')];
  if (!before || !after) return null;
  const differ = (a, b) => JSON.stringify(a) !== JSON.stringify(b);
  const keys = (a, b) => [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])];
  return {
    fields: keys(before, after).filter((key) => differ(before[key], after[key])),
    scripts: keys(before.scripts, after.scripts).filter((name) => differ(before.scripts?.[name], after.scripts?.[name])),
  };
}

/** The files a pull request changes, on the merge commit Actions checks out:
 * its first parent is the base branch. Renames count as both paths. */
function pullRequestFiles(cwd) {
  const listed = spawnSync('git', ['diff', '--name-only', '--no-renames', 'HEAD^1', 'HEAD'], { cwd, encoding: 'utf8' });
  if (listed.status !== 0) throw new Error(`git diff failed: ${listed.stderr}`);
  return listed.stdout.split('\n').filter(Boolean);
}

/** The merge-queue run of this workflow that passed on the pushed commit, as
 * its URL, or null: on any other event, without a token, on an API error or
 * when the queue never ran that commit. */
export async function queuedRun(env, request = fetch) {
  const { GITHUB_EVENT_NAME: event, GITHUB_TOKEN: token, GITHUB_SHA: sha, GITHUB_REPOSITORY: repository } = env;
  if (event !== 'push' || !token || !sha || !repository) return null;
  const api = env.GITHUB_API_URL ?? 'https://api.github.com';
  const url = `${api}/repos/${repository}/actions/workflows/ci.yml/runs?event=merge_group&head_sha=${sha}&status=success&per_page=5`;
  try {
    const response = await request(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' } });
    if (!response.ok) return null;
    const { workflow_runs: runs = [] } = await response.json();
    const run = runs.find((candidate) => candidate.head_sha === sha && candidate.event === 'merge_group' && candidate.conclusion === 'success');
    return run?.html_url ?? null;
  } catch {
    return null;
  }
}

export async function main(env = process.env, cwd = process.cwd(), request = fetch) {
  const event = env.GITHUB_EVENT_NAME ?? 'local';
  const queued = await queuedRun(env, request);
  const lane = queued ? 'queued' : await laneOf(env, request);
  const files = lane === 'pr' ? pullRequestFiles(cwd) : [];
  const needed = queued ? NONE : neededJobs(lane, files, scopeGraph(cwd), files.includes('package.json') ? manifestChange(cwd) : null);
  const reason = queued ? `this commit passed the full lane in the merge queue (${queued})`
    : lane === 'full' ? (event === 'pull_request' ? 'required queue and build check unconfirmed' : event)
    : needsRuntime(files) ? `${files.filter((file) => !unreadByRuntime(file)).length} of ${files.length} changed file(s) are read by a runtime suite`
    : `all ${files.length} changed file(s) are documentation no runtime suite reads`;
  const runs = JOBS.filter((job) => needed[job]);
  process.stdout.write(`lane=${lane}: ${reason}; runs ${runs.join(', ') || 'no job'}\n`);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `lane=${lane}\nneeded=${JSON.stringify(needed)}\n`);
  return { lane, needed };
}

const invoked = invokedDirectly(process.argv[1], import.meta.url);
if (invoked) await main();
