#!/usr/bin/env node
// List the pull requests whose final commit no reviewer has read, so a change that merged during a CodeRabbit rate limit is reviewed later.
//
//   pnpm prs:unreviewed                 open pull requests, and those merged in the last 7 days
//   pnpm prs:unreviewed -- --days 30
//   flags: --days N  --json
//
// It reads GitHub through the `gh` login on this machine and writes nothing.
// CodeRabbit ends its check as neutral when it is rate limited, and GitHub
// counts neutral as passed, so such a pull request can merge unread.
// CodeRabbit reviews open pull requests only: after a merge somebody else
// reads the change and says so with a comment that starts with REVIEWED.
// docs/reference/agent-workflow.md has the steps.

import { gh, daysOption } from './github-read.mjs';
import { invokedDirectly } from './invoked-directly.mjs';

/** How a comment starts once a merged change was read after its merge. */
export const REVIEWED = 'Reviewed after merge';
const CODERABBIT = 'coderabbitai';
const CLAUDE = 'github-actions';
/** The files whose change the Claude review may not approve: the same pattern as in claude-review.yml. */
export const REVIEW_RULES = /^\.github(\/|$)|^\.coderabbit\.yaml$|^docs\/reference\/agent-workflow\.md$|(^|\/)\.claude(\/|$)|(^|\/)(AGENTS(\.override)?\.md|CLAUDE(\.local)?\.md|\.gitattributes|\.gitmodules|\.mcp\.json)$/i;
const ASK = /^@coderabbitai\s+(?:full\s+)?review\b/iu;

const QUERY = `query($owner: String!, $name: String!, $state: PullRequestState!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: 50, after: $endCursor, states: [$state], orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number title url state isDraft updatedAt mergedAt headRefOid
        author { login }
        files(first: 100) { totalCount nodes { path } }
        reviews(last: 50) { nodes { author { login __typename } authorAssociation submittedAt commit { oid } state bodyText comments(first: 20) { nodes { replyTo { id } } } } }
        comments(last: 100) { nodes { author { login __typename } authorAssociation body createdAt } }
        commits(last: 1) { nodes { commit { checkSuites(first: 30) { nodes { app { slug } checkRuns(first: 5) { nodes { name conclusion title completedAt } } } } } } }
      }
    }
  }
}`;

// Anyone can comment on a public repository: only a maintainer or an app
// installed here can say that a change was read.
const MAINTAINER = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const trusted = (entry) => entry.author?.__typename === 'Bot' || MAINTAINER.has(entry.authorAssociation);

// GitHub stores a reply in a comment thread as a review of the newest commit,
// with no text of its own. Only a verdict, a text or a new remark shows a read.
// The Claude review comments, without a verdict, when it could not approve.
const read = (review) => review.state !== 'COMMENTED' || (review.author?.login !== CLAUDE
  && (review.bodyText.trim() !== '' || review.comments.nodes.some((remark) => remark.replyTo === null)));

// Any workflow of this repository can approve as github-actions, so on a change
// to the review rules that approval is not from the Claude review. A file list
// that GitHub cut short may hide such a change. GitHub names a renamed file by
// its new path only, so a rules file that moved away is not noticed here.
const changesRules = ({ files }) => files.totalCount > files.nodes.length || files.nodes.some(({ path }) => REVIEW_RULES.test(path));

/** What a pull request still lacks, or null when its final commit was read,
 * or needs no review: a draft, or an author CodeRabbit is set to skip. */
export function reviewGap(pull) {
  if (pull.isDraft) return null;
  const author = pull.author?.login;
  const reviews = pull.reviews.nodes.filter((review) => trusted(review) && read(review) && review.author?.login !== author
    && !(review.author?.login === CLAUDE && review.state === 'APPROVED' && changesRules(pull)));
  if (reviews.some((review) => review.commit?.oid === pull.headRefOid)) return null;
  const comments = pull.comments.nodes.filter(trusted);
  if (pull.state === 'MERGED' && comments.some((comment) => comment.body.trimStart().startsWith(REVIEWED) && comment.createdAt > pull.mergedAt)) return null;
  const check = pull.commits.nodes[0]?.commit.checkSuites.nodes
    .filter((suite) => suite.app?.slug === CODERABBIT).flatMap((suite) => suite.checkRuns.nodes)
    .filter((run) => run.completedAt).sort((a, b) => (a.completedAt < b.completedAt ? 1 : -1))[0];
  if (check?.title?.startsWith('Review skipped')) return null;
  // The rate-limit notice says how long until the next review; CodeRabbit
  // edits that one comment on each push, so the check gives its time.
  const wait = comments.filter((comment) => comment.author?.login === CODERABBIT)
    .map((comment) => /Next included review available in (?:(\d+) hours?(?: and )?)?\s*(?:(\d+) minutes?)?/iu.exec(comment.body)).findLast(Boolean);
  const minutes = wait ? Number(wait[1] ?? 0) * 60 + Number(wait[2] ?? 0) : 0;
  const asked = check && comments.some((comment) => ASK.test(comment.body.trim()) && comment.createdAt > check.completedAt);
  return {
    number: pull.number, title: pull.title, url: pull.url, merged: pull.mergedAt ?? null, commit: pull.headRefOid,
    // The newest commit a reviewer did read: only what came after it is unread.
    readUpTo: reviews.toSorted((a, b) => (a.submittedAt < b.submittedAt ? 1 : -1))[0]?.commit?.oid ?? null,
    check: check?.title ?? 'not finished',
    askFrom: pull.state === 'OPEN' && check?.title === 'Review rate limited' && !asked
      ? new Date(Date.parse(check.completedAt) + minutes * 60_000).toISOString() : null,
    asked: Boolean(asked),
  };
}

/** The report as text. */
export function report({ open, merged, checkedMerges, days, now }) {
  const lines = [];
  const about = (gap) => {
    lines.push(`  #${gap.number} ${gap.title}`, `    ${gap.url}`);
    lines.push(`    ${gap.readUpTo ? `Read up to ${gap.readUpTo.slice(0, 8)}; the commits after it are unread.` : 'Nobody has read it.'} CodeRabbit's check: ${gap.check}.`);
  };
  lines.push(`Merged in the last ${days} days with an unread final commit: ${merged.length} of ${checkedMerges}`);
  for (const gap of merged) about(gap);
  if (merged.length) {
    lines.push('', 'CodeRabbit reviews open pull requests only. Read each merged change, then record it:',
      `  gh pr comment <number> --body '${REVIEWED} at <commit>. <what you checked and found>'`);
  }
  lines.push('', `Open with an unread final commit: ${open.length}`);
  for (const gap of open) {
    about(gap);
    if (gap.asked) lines.push('    A review was requested after the rate limit; wait for it.');
    else if (gap.askFrom) lines.push(gap.askFrom <= now ? '    A review can be requested now.' : `    A review can be requested from ${gap.askFrom.slice(0, 16).replace('T', ' ')} UTC.`);
  }
  if (open.some((gap) => gap.askFrom)) {
    lines.push('', 'Every pull request shares one allowance, so request one review at a time, for the riskiest change first:',
      "  gh pr comment <number> --body '@coderabbitai review'");
  }
  return `${lines.join('\n')}\n`;
}

/** Every pull request in `state` that changed after `since`, newest first. */
async function readPulls(state, since) {
  const pulls = [];
  for (let cursor = null; ;) {
    const page = JSON.parse(await gh(['api', 'graphql', '-F', 'owner={owner}', '-F', 'name={repo}', '-f', `state=${state}`,
      ...(cursor ? ['-f', `endCursor=${cursor}`] : []), '-f', `query=${QUERY}`])).data.repository.pullRequests;
    pulls.push(...page.nodes.filter((pull) => pull.updatedAt >= since));
    if (!page.pageInfo.hasNextPage || page.nodes.at(-1).updatedAt < since) return pulls;
    cursor = page.pageInfo.endCursor;
  }
}

export async function main(argv = process.argv.slice(2), now = new Date()) {
  const days = daysOption(argv, 7);
  const since = new Date(now.getTime() - days * 86_400_000).toISOString();
  const [openPulls, changedPulls] = await Promise.all([readPulls('OPEN', ''), readPulls('MERGED', since)]);
  const mergedPulls = changedPulls.filter((pull) => pull.mergedAt >= since);
  const gaps = (list) => list.map(reviewGap).filter(Boolean);
  const result = { days, now: now.toISOString(), checkedMerges: mergedPulls.length, merged: gaps(mergedPulls), open: gaps(openPulls) };
  process.stdout.write(argv.includes('--json') ? `${JSON.stringify(result, null, 2)}\n` : report(result));
}

if (invokedDirectly(process.argv[1], import.meta.url)) {
  await main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
