#!/usr/bin/env node
// Tells Notice that a release of a product went live. Copy this one file into
// the product's repository and run it after the release succeeds; it needs Node
// 20 or newer, Git, and nothing else.
//
//   node record-deploy.mjs --asset example.com --task-prefix shop --since <commit>
//
// The address and the product's own key come from NOTICEOS_INGEST_URL and
// NOTICEOS_ASSET_TOKEN, never from the command line, and neither is ever
// printed. A deploy that cannot be recorded says so and exits 0: the release it
// follows has already succeeded.

import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const HELP = `Record a release in Notice, after it went live.

  node record-deploy.mjs --asset <id> [options]

  --asset <id>            The product, by its id in Notice (its domain).
  --task <id>             The task this release ships. Repeat it for several.
  --task-prefix <prefix>  Read task ids such as <prefix>-a1b from commit titles.
                          "Refs: <id>" lines in commit messages are always read.
  --since <commit>        The commit that was live before. Every commit after it
                          is read for tasks; without it, only the released one.
  --commit <commit>       The commit that went live. Default: the checked-out one.

Set NOTICEOS_INGEST_URL and NOTICEOS_ASSET_TOKEN in the environment.`;

const TASK_ID = /^[a-z0-9]+-{1,2}[a-z0-9]+(?:\.[0-9]+)*$/i;
const TITLE_MAX = 200;
const TASKS_MAX = 500;
const TIMEOUT_MS = 10_000;
const RETRY_WAITS_MS = [2_000, 5_000];

/** A reason that is safe to print: written here, never copied from an answer. */
class NotRecorded extends Error {}
const stop = (reason) => { throw new NotRecorded(reason); };

/** Where a deploy is recorded. The address itself is never repeated: it can
 * hold a credential by mistake. */
function endpoint(value) {
  if (!value?.trim()) stop('NOTICEOS_INGEST_URL is not set');
  let url;
  try { url = new URL(value.trim()); } catch { stop('NOTICEOS_INGEST_URL is not an address'); }
  if (url.username || url.password || url.search || url.hash) {
    stop('NOTICEOS_INGEST_URL must be the plain address, without a user, a key, ? or #');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) stop('NOTICEOS_INGEST_URL must start with https://');
  url.pathname = `${url.pathname.replace(/\/+$/u, '')}/api/annotations`;
  return url;
}

/** The key, refused here when a header cannot carry it: the error `fetch` would
 * raise repeats the whole value. */
function productKey(value) {
  const key = value?.trim();
  if (!key) stop('NOTICEOS_ASSET_TOKEN is not set');
  if (!/^[\x21-\x7e]+$/u.test(key)) stop('NOTICEOS_ASSET_TOKEN holds a character a key cannot have');
  return key;
}

function options(argv) {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: {
      asset: { type: 'string' }, task: { type: 'string', multiple: true }, 'task-prefix': { type: 'string' },
      since: { type: 'string' }, commit: { type: 'string' },
    } }));
  } catch { stop('the command has an option this script does not know; run it with --help'); }
  if (!values.asset?.trim()) stop('--asset is missing');
  const prefix = values['task-prefix']?.trim();
  if (prefix !== undefined && !/^[a-z0-9]+$/iu.test(prefix)) stop('--task-prefix takes letters and digits only');
  const tasks = (values.task ?? []).flatMap((list) => list.split(/[\s,]+/u)).filter(Boolean);
  if (tasks.some((id) => !TASK_ID.test(id))) stop('--task takes a task id such as shop-a1b');
  return { asset: values.asset.trim(), prefix, tasks, since: values.since?.trim(), commit: values.commit?.trim() || 'HEAD' };
}

/** Text on one line without control characters, cut between whole characters. */
const line = (text, max) => [...text.replace(/[\p{Cc}\p{Bidi_Control}\s]+/gu, ' ').trim()].slice(0, max).join('').trim();

/** A commit message's first line, for the note. Notice reads tasks after `Refs:`
 * anywhere in a note, so the word loses its colon here: only the line with the
 * chosen tasks names any. */
const titleOf = (message) => line(message.trimStart().split('\n', 1)[0], TITLE_MAX).replace(/\brefs:+/gi, 'Refs');

/** The task ids one commit message names: `Refs:` lines, and ids with the
 * project's prefix in the title. A title's other words never count. */
export function tasksIn(message, prefix) {
  const found = [];
  for (const [, list] of message.matchAll(/^[ \t]*Refs:[ \t]*(.+)$/gimu)) {
    for (const word of list.split(/[\s,;]+/u)) {
      const id = word.replace(/\.$/u, '');
      if (!TASK_ID.test(id)) break;
      if (!prefix || id.toLowerCase().startsWith(`${prefix.toLowerCase()}-`)) found.push(id);
    }
  }
  if (prefix) {
    const title = message.trimStart().split('\n', 1)[0];
    found.push(...(title.match(new RegExp(`(?<![\\w-])${prefix}-[a-z0-9]+(?:\\.[0-9]+)*(?![\\w-])`, 'giu')) ?? []));
  }
  return found;
}

/** The released commit, its title and the tasks the release names. */
export function readRelease({ commit, since, prefix, tasks }, { env = process.env, cwd = process.cwd() } = {}) {
  // Git may run a configured helper, which has no use for the key.
  const { NOTICEOS_ASSET_TOKEN: _key, ...gitEnv } = env;
  const git = (...args) => execFileSync('git', args, {
    cwd, env: gitEnv, encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
  });
  const resolve = (name) => git('rev-parse', '--verify', '--quiet', '--end-of-options', `${name}^{commit}`).trim();
  const messages = (...range) => git('log', '--no-show-signature', '--format=%B%x00', ...range, '--').split('\0').map((text) => text.trim()).filter(Boolean);
  let released;
  let own;
  try {
    released = resolve(commit);
    [own = ''] = messages('-1', released);
  } catch { stop('Git could not read the released commit'); }
  let read = [own];
  let missed = false;
  if (since) {
    try { read = [own, ...messages(`${resolve(since)}..${released}`)]; } catch { missed = true; }
  }
  const named = tasks.length > 0 ? tasks : read.flatMap((message) => tasksIn(message, prefix));
  return { commit: released, title: titleOf(own) || 'Deploy', tasks: [...new Set(named)], missed };
}

/** The note the deploy is stored with: what shipped, then its tasks. */
export function releaseNote({ title, tasks }) {
  if (tasks.length === 0) return `${title}\nNo task named`;
  let list = tasks[0];
  let shown = 1;
  while (shown < tasks.length && list.length + tasks[shown].length + 2 <= TASKS_MAX) list += `, ${tasks[shown++]}`;
  return `${title}\nRefs: ${list}${shown < tasks.length ? ` and ${tasks.length - shown} more` : ''}`;
}

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Post the deploy, again after a passing failure: Notice keeps one record of a
 * release however often it arrives. */
async function send(url, key, deploy, { fetchImpl, waits }) {
  for (let attempt = 0; ; attempt += 1) {
    let reason;
    try {
      const response = await fetchImpl(url, {
        // Never followed: the next address would get the key.
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(deploy),
      });
      const answer = await response.json().catch(() => null);
      if (response.ok) {
        if (typeof answer?.created === 'boolean') return answer;
        stop('NOTICEOS_INGEST_URL answered, but not as Notice does');
      }
      if (response.status >= 300 && response.status < 400) stop('NOTICEOS_INGEST_URL leads to another page, such as a sign-in page');
      if (response.status === 401) stop(`Notice did not accept the key for ${deploy.asset}`);
      if (response.status === 403) stop('this Notice does not let a product record its deploys');
      if (response.status === 404) stop('NOTICEOS_INGEST_URL has no deploy records; check the address');
      if (response.status === 422 && answer?.error === 'unknown_asset') stop(`Notice has no product ${deploy.asset}`);
      if (response.status !== 429 && response.status < 500) stop(`Notice refused the record (${response.status})`);
      reason = `Notice answered ${response.status}`;
    } catch (error) {
      if (error instanceof NotRecorded) throw error;
      const code = error?.cause?.code;
      reason = error?.name === 'TimeoutError' ? 'Notice did not answer in time'
        : `Notice could not be reached${/^[A-Z_]{3,40}$/u.test(code ?? '') ? ` (${code})` : ''}`;
    }
    if (attempt >= waits.length) stop(reason);
    await wait(waits[attempt]);
  }
}

const RECORD_BY_HAND = 'choose "Log a change" on the product\'s Results tab and record a deploy of';

/** What came of the outcome check, in the words of the person who reads the log.
 * `task` is left out for a release Notice already had: the answer is about that
 * record, and this run may have read other tasks than the one it holds. */
function checkSentence(check, asset, task) {
  switch (check) {
    case 'opened': return `The outcome check for ${task ?? 'its task'} is open.`;
    case 'exists': return `${task ?? 'Its task'} already has an outcome check.`;
    case 'no_task': return 'It names no task, so no outcome check opened.';
    case 'several_tasks': return `It names several tasks, so no outcome check opened. To measure one of them, ${RECORD_BY_HAND} that task.`;
    case 'no_finding': return `No outcome check opened: ${asset} has no finding behind ${task ?? 'its task'} that Google clicks for one page or one search can judge.`;
    case 'too_old': return `No outcome check opened: ${task ?? 'its task'} first shipped too long ago.`;
    case 'failed': return 'Its outcome check could not be opened. Send the deploy again to retry.';
    default: return '';
  }
}

export async function main(argv = process.argv.slice(2), {
  env = process.env, cwd = process.cwd(), out = process.stdout, err = process.stderr, fetchImpl = fetch, waits = RETRY_WAITS_MS,
} = {}) {
  if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) { out.write(`${HELP}\n`); return; }
  try {
    const chosen = options(argv);
    const url = endpoint(env.NOTICEOS_INGEST_URL);
    const key = productKey(env.NOTICEOS_ASSET_TOKEN);
    const release = readRelease(chosen, { env, cwd });
    if (release.missed) err.write('Git could not read the commits after --since, so only the released commit was read for tasks.\n');
    const answer = await send(url, key, { asset: chosen.asset, kind: 'deploy', ref: release.commit, note: releaseNote(release) }, { fetchImpl, waits });
    const named = release.tasks.join(', ');
    const said = [
      `Notice ${answer.created ? 'recorded' : 'already has'} this deploy of ${chosen.asset}, commit ${release.commit.slice(0, 12)}.`,
      ...(answer.check === 'other_tasks' ? [
        `That record stays as it is and does not name ${release.tasks.length === 1 ? named : `all of ${named}`}.`,
        `To open an outcome check, ${RECORD_BY_HAND} ${release.tasks.length === 1 ? named : 'the task it is for'}.`,
      ] : answer.created ? [named && `Tasks: ${named}.`, checkSentence(answer.check, chosen.asset, release.tasks[0])]
        : [checkSentence(answer.check, chosen.asset)]),
    ];
    out.write(`${said.filter(Boolean).join(' ')}\n`);
  } catch (error) {
    const reason = error instanceof NotRecorded ? error.message : 'something unexpected went wrong';
    const said = `Notice did not record this deploy: ${reason}. The release itself is not affected.`;
    err.write(`${said}\n`);
    // GitHub shows this line on the run's own page.
    if (env.GITHUB_ACTIONS === 'true') {
      out.write(`::warning title=Deploy not recorded in Notice::${said.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')}\n`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
