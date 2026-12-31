#!/usr/bin/env node
// List what fails in CI on main and in the merge queue, one entry per failing case, with new and returning failures first.
//
//   pnpm ci:failures                 the last 14 days
//   pnpm ci:failures -- --days 30    further back; GitHub keeps logs for 90 days
//   flags: --days N  --json
//
// It reads GitHub through the `gh` login on this machine and writes nothing.
// A case keeps its entry when its line number, device or runner changes.
// The `build` verdict job fails because another job did, and the image
// workflow is skipped because CI failed: neither is a failure of its own.

import { gh, daysOption, pooled } from './github-read.mjs';
import { invokedDirectly } from './invoked-directly.mjs';

/** CI's required verdict job (.github/workflows/ci.yml). */
const VERDICT = 'build';

const COLOUR = /\u001b\[[0-9;]*m/gu;

/** The failed cases a job's log names, as its test runner printed them. */
export function failedCases(log) {
  const lines = log.split('\n').map((line) => line.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /u, '').replace(COLOUR, '').trimEnd());
  const cases = new Set();
  let list = null;
  for (const line of lines) {
    // Playwright's summary: "  2 failed", then one indented line per case.
    if (/^ {2}\d+ failed$/u.test(line)) { list = 'playwright'; continue; }
    // Node's own runner repeats each failure under this heading.
    if (/^✖ failing tests:$/u.test(line)) { list = 'node'; continue; }
    // scripts/unit-test-attribution.mts names what a dead worker was running.
    if (line.startsWith('Unit test files that never finished')) { list = 'worker'; continue; }
    if (list === 'playwright') {
      const found = /^ {4}\[[^\]]+\] › (.+)$/u.exec(line);
      if (found) cases.add(caseName(found[1])); else list = null;
    } else if (list === 'node') {
      const found = /^✖ (.+)$/u.exec(line);
      if (found) cases.add(caseName(found[1]));
    } else if (list === 'worker') {
      const found = /^ {2}(\S+) — (.+)$/u.exec(line);
      if (found) cases.add(`${found[1]} (its test worker died: ${found[2]})`); else list = null;
    }
    const vitest = /^\s*FAIL\s+(.+)$/u.exec(line);
    if (vitest) cases.add(caseName(vitest[1]));
  }
  return [...cases];
}

/** A case's name without what changes between runs: line numbers, tags, times. */
export function caseName(text) {
  return text
    .replace(/(\.[cm]?[jt]sx?):\d+(?::\d+)?/gu, '$1')
    .replace(/ \(\d+(?:\.\d+)?ms\)$/u, '')
    .replace(/(?: @[\w-]+)+\s*$/u, '')
    .trim();
}

/** A job's check without its runner number: `browser (2)` is `browser`. */
export function checkName(job) {
  return job.replace(/ \((?:\d+|typecheck)\)$/u, '');
}

/**
 * Group the failures of `runs`, oldest first. A run is `{ id, url, sha, at,
 * event, conclusion, jobs }`; a job is `{ name, conclusion, url, step, cases }`.
 * A successful run needs no jobs: CI's verdict passed every check it needed.
 * A push whose commit already passed in the merge queue runs no checks
 * (scripts/ci-scope.mjs), so only the queue's run counts as the pass.
 *
 * `changes` holds one entry each time a case starts to fail (`new`), fails
 * again after passing (`back`) or passes (`fixed`). A repeat adds none.
 */
export function groupFailures(runs) {
  const groups = new Map();
  const changes = [];
  // Check -> the last run that ran it to the end, which is where a case that
  // starts to fail afterwards last passed.
  const lastRan = new Map();
  let lastPassed = null;
  const queued = new Set(runs.filter((run) => run.event === 'merge_group' && run.conclusion === 'success').map((run) => run.sha));
  for (const run of runs) {
    if (run.conclusion !== 'success' && run.conclusion !== 'failure') continue;
    if (run.event === 'push' && run.conclusion === 'success' && queued.has(run.sha)) continue;
    const jobs = run.jobs ?? [];
    const others = jobs.filter((job) => job.name !== VERDICT && job.conclusion === 'failure');
    const failed = others.length ? others : jobs.filter((job) => job.conclusion === 'failure');
    const failing = new Map();
    // Checks this run says nothing certain about: a job of theirs was
    // cancelled, or stopped before its tests could report.
    const unsure = new Set(jobs.filter((job) => job.conclusion === 'cancelled').map((job) => checkName(job.name)));
    const ran = new Set(jobs.filter((job) => job.conclusion === 'success' || job.conclusion === 'failure').map((job) => checkName(job.name)));
    for (const job of failed) {
      const check = checkName(job.name);
      if (!job.cases?.length) unsure.add(check);
      for (const name of job.cases?.length ? job.cases : [`step "${job.step ?? 'unknown'}" failed without naming a test`]) {
        failing.set(`${check}: ${name}`, { check, name, url: job.url });
      }
    }
    const seen = (check) => run.conclusion === 'success' || (ran.has(check) && !unsure.has(check));
    for (const [key, { check, name, url }] of failing) {
      const at = { sha: run.sha, at: run.at, event: run.event, url };
      let group = groups.get(key);
      const kind = !group ? 'new' : group.fixed ? 'back' : null;
      if (!group) {
        group = { key, check, name, first: at, runs: [], times: 0 };
        groups.set(key, group);
      }
      if (kind) {
        Object.assign(group, { since: at, lastPassed: lastRan.get(check) ?? lastPassed, fixed: null });
        group.times += 1;
        changes.push({ kind, key, run: run.id });
      }
      group.latest = at;
      group.runs.push(run.id);
    }
    const here = { sha: run.sha, at: run.at, event: run.event, url: run.url };
    for (const group of groups.values()) {
      if (group.fixed || failing.has(group.key) || !seen(group.check)) continue;
      group.fixed = here;
      changes.push({ kind: 'fixed', key: group.key, run: run.id });
    }
    if (run.conclusion === 'success') { lastPassed = here; lastRan.clear(); }
    else for (const check of ran) if (seen(check)) lastRan.set(check, here);
  }
  return { groups: [...groups.values()], changes, lastPassed };
}

/** The release workflow's last step (.github/workflows/release-image.yml). The image is published by then. */
export const COPY_STEP = 'Copy the image to its second name';
const onlyCopyFailed = (run) => {
  const failed = (run.jobs ?? []).filter((job) => job.conclusion === 'failure');
  return failed.length > 0 && failed.every((job) => job.step === COPY_STEP);
};

/** Which commits got no image, told apart by whose failure it was. A failed copy to the second name still leaves one. */
export function publication(ciRuns, imageRuns) {
  const failedCi = new Map(ciRuns.filter((run) => run.event === 'push' && run.conclusion === 'failure').map((run) => [run.sha, run]));
  let published = null;
  let waiting = [];
  for (const run of imageRuns) {
    if (run.conclusion === 'success' || (run.conclusion === 'failure' && onlyCopyFailed(run))) { published = run; waiting = []; }
    else if (run.conclusion === 'failure') waiting.push({ sha: run.sha, at: run.at, url: run.url, because: 'image' });
    else if (run.conclusion === 'skipped' && failedCi.has(run.sha) && !waiting.some((entry) => entry.sha === run.sha)) {
      waiting.push({ sha: run.sha, at: run.at, url: failedCi.get(run.sha).url, because: 'ci' });
    }
  }
  return { published, waiting };
}

const day = (at) => at.slice(0, 16).replace('T', ' ');
const place = (event) => (event === 'merge_group' ? 'merge queue' : 'main');
const point = (label, run) => `    ${label.padEnd(12)} ${day(run.at)}  ${run.sha.slice(0, 8)}  ${place(run.event)}  ${run.url}`;

/** Cases of one check that failed in exactly the same runs, as one entry. */
export function together(groups) {
  const entries = new Map();
  for (const group of groups) {
    const key = `${group.check} ${group.runs.join(' ')}`;
    if (entries.has(key)) entries.get(key).names.push(group.name);
    else entries.set(key, { ...group, names: [group.name] });
  }
  return [...entries.values()];
}

/** The report as text. */
export function report({ ci, image, days, failedRuns, runs }) {
  const all = [...ci.groups, ...image.groups];
  const newest = (a, b) => (a.latest.at < b.latest.at ? 1 : -1);
  const sections = [
    ['Failing now, new', all.filter((group) => !group.fixed && group.times === 1 && group.runs.length === 1)],
    ['Failing now, back after passing', all.filter((group) => !group.fixed && group.times > 1)],
    ['Still failing', all.filter((group) => !group.fixed && group.times === 1 && group.runs.length > 1)],
    ['Passing now, but it came back before', all.filter((group) => group.fixed && group.times > 1)],
    ['Passing now', all.filter((group) => group.fixed && group.times === 1)],
  ];
  const lines = [`CI on main and in the merge queue, last ${days} days (times in UTC): ${failedRuns} of ${runs} runs failed, on ${all.length} different cases.`];
  for (const [title, groups] of sections) {
    if (!groups.length) continue;
    lines.push('', `${title}: ${groups.length}`);
    for (const entry of together(groups).sort(newest)) {
      const times = entry.times > 1 ? `, in ${entry.times} separate stretches` : '';
      lines.push(`  ${entry.check}, ${entry.runs.length} failed run${entry.runs.length === 1 ? '' : 's'}${times}`);
      for (const name of entry.names) lines.push(`  - ${name}`);
      const passed = entry.lastPassed ? [point('passed until', entry.lastPassed)] : [];
      if (entry.times === 1) lines.push(...passed, point('first', entry.first));
      else lines.push(point('first', entry.first), ...passed, point('back on', entry.since));
      if (entry.latest.at !== entry.since.at) lines.push(point('most recent', entry.latest));
      if (entry.fixed) lines.push(point('passes since', entry.fixed));
    }
  }
  const { published, waiting } = image.publication;
  lines.push('', published ? `Last published image: ${published.sha.slice(0, 8)}, ${day(published.at)}, ${published.url}` : `No image was published in these ${days} days.`);
  for (const entry of waiting) {
    lines.push(`  ${entry.sha.slice(0, 8)} has no image: ${entry.because === 'ci' ? 'CI failed on it, so the image was skipped' : 'the image workflow failed'}. ${entry.url}`);
  }
  return `${lines.join('\n')}\n`;
}

/** Read one workflow's finished runs, with the jobs and cases of the failed ones. */
async function readRuns(workflow, filter, since) {
  const pages = await gh(['api', '--paginate', '--slurp', `repos/{owner}/{repo}/actions/workflows/${workflow}/runs?${filter}&created=>=${since}&per_page=100`]);
  const runs = JSON.parse(pages).flatMap((page) => page.workflow_runs)
    .filter((run) => run.status === 'completed')
    .map((run) => ({ id: run.id, url: run.html_url, sha: run.head_sha, at: run.created_at, event: run.event, conclusion: run.conclusion }));
  await pooled(runs.filter((run) => run.conclusion === 'failure'), async (run) => {
    const { jobs } = JSON.parse(await gh(['api', `repos/{owner}/{repo}/actions/runs/${run.id}/jobs?per_page=100`]));
    run.jobs = jobs.map((job) => ({
      id: job.id, name: job.name, conclusion: job.conclusion, url: job.html_url, cases: [],
      step: job.steps?.find((step) => step.conclusion === 'failure')?.name,
    }));
  });
  const failed = runs.flatMap((run) => run.jobs ?? []).filter((job) => job.conclusion === 'failure' && !(workflow === 'ci.yml' && job.name === VERDICT));
  await pooled(failed, async (job) => {
    // GitHub drops a log after 90 days; the failed step still names the job's failure.
    job.cases = failedCases(await gh(['api', '--allow-escape-sequences', `repos/{owner}/{repo}/actions/jobs/${job.id}/logs`]).catch(() => ''));
  });
  return runs;
}

export async function main(argv = process.argv.slice(2), now = new Date()) {
  const days = daysOption(argv, 14);
  const since = new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
  const [main, queue, imageRuns] = await Promise.all([
    readRuns('ci.yml', 'branch=main', since), readRuns('ci.yml', 'event=merge_group', since), readRuns('release-image.yml', 'branch=main', since),
  ]);
  const oldestFirst = (a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id - b.id);
  const ciRuns = [...main, ...queue].sort(oldestFirst);
  imageRuns.sort(oldestFirst);
  for (const run of imageRuns) for (const job of run.jobs ?? []) job.name = `image ${job.name}`;
  const ci = groupFailures(ciRuns);
  const image = { ...groupFailures(imageRuns), publication: publication(ciRuns, imageRuns) };
  const finished = ciRuns.filter((run) => run.conclusion === 'success' || run.conclusion === 'failure');
  const failedRuns = finished.filter((run) => run.conclusion === 'failure').length;
  process.stdout.write(argv.includes('--json') ? `${JSON.stringify({ days, runs: finished.length, failedRuns, ci, image }, null, 2)}\n`
    : report({ ci, image, days, failedRuns, runs: finished.length }));
}

if (invokedDirectly(process.argv[1], import.meta.url)) {
  await main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
