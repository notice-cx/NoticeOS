import assert from 'node:assert/strict';
import test from 'node:test';

import { REVIEWED, report, reviewGap } from './review-gaps.mjs';

const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const CHECKED = '2026-12-20T10:00:00Z';
const by = (login, authorAssociation = 'MEMBER') => (['coderabbitai', 'github-actions'].includes(login)
  ? { author: { login, __typename: 'Bot' }, authorAssociation: 'NONE' } : { author: { login, __typename: 'User' }, authorAssociation });
const review = (login, oid = HEAD, association, fields) => ({ ...by(login, association), submittedAt: CHECKED, commit: { oid }, state: 'COMMENTED', bodyText: 'Read it.', comments: { nodes: [] }, ...fields });
const comment = (body, createdAt, login = 'author', association) => ({ ...by(login, association), body, createdAt });
const pull = ({ title = 'Review rate limited', completedAt = CHECKED, reviews = [], comments = [], ...rest } = {}) => ({
  number: 7, title: 'A change', url: 'https://example.com/7', state: 'OPEN', isDraft: false, mergedAt: null, headRefOid: HEAD, author: { login: 'author' },
  files: { totalCount: 1, nodes: [{ path: 'src/a.ts' }] },
  reviews: { nodes: reviews }, comments: { nodes: comments },
  commits: { nodes: [{ commit: { checkSuites: { nodes: [{ app: { slug: 'coderabbitai' }, checkRuns: { nodes: [{ name: 'CodeRabbit', title, conclusion: 'NEUTRAL', completedAt }] } }] } } }] },
  ...rest,
});
const merged = (fields) => pull({ state: 'MERGED', mergedAt: '2026-12-20T10:05:00Z', ...fields });

test('only a review of the final commit by someone other than the author counts', () => {
  assert.equal(reviewGap(merged({ reviews: [review('coderabbitai')] })), null);
  assert.equal(reviewGap(merged({ reviews: [review('a-person')] })), null);
  assert.equal(reviewGap(merged({ reviews: [review('author')] })).readUpTo, null);
  assert.equal(reviewGap(merged({ reviews: [review('coderabbitai', OLD)] })).readUpTo, OLD);
  assert.equal(reviewGap(merged()).check, 'Review rate limited');
});

test('a reply in a comment thread is no review, and does not move how far the change was read', () => {
  const wordless = (replyTo, fields) => review('coderabbitai', HEAD, undefined, { submittedAt: '2026-12-20T11:00:00Z', bodyText: '', comments: { nodes: [{ replyTo }] }, ...fields });
  assert.equal(reviewGap(pull({ reviews: [review('coderabbitai', OLD), wordless({ id: 'a-remark' })] })).readUpTo, OLD);
  assert.equal(reviewGap(pull({ reviews: [wordless(null)] })), null);
  assert.equal(reviewGap(pull({ reviews: [wordless({ id: 'a-remark' }, { state: 'APPROVED' })] })), null);
});

test('a Claude review counts once it gives a verdict, not when it could not approve', () => {
  assert.notEqual(reviewGap(pull({ reviews: [review('github-actions')] })), null);
  const reviews = [review('github-actions', HEAD, undefined, { state: 'APPROVED' })];
  assert.equal(reviewGap(pull({ reviews })), null);
  // Claude never approves these, so another workflow gave that approval.
  for (const path of ['.github/workflows/ci.yml', 'app/.claude', 'docs/CLAUDE.local.md', 'AGENTS.override.md']) {
    assert.notEqual(reviewGap(pull({ reviews, files: { totalCount: 1, nodes: [{ path }] } })), null, path);
  }
  assert.notEqual(reviewGap(pull({ reviews, files: { totalCount: 101, nodes: [{ path: 'src/a.ts' }] } })), null, 'the file list is cut short');
});

test('a merged change leaves the list once a comment after the merge says it was read', () => {
  assert.notEqual(reviewGap(merged({ comments: [comment(`${REVIEWED} at aaaaaaaa.`, '2026-12-20T10:04:00Z')] })), null);
  assert.notEqual(reviewGap(merged({ comments: [comment('Looks merged.', '2026-12-20T10:06:00Z')] })), null);
  assert.equal(reviewGap(merged({ comments: [comment(`${REVIEWED} at aaaaaaaa. No faults found.`, '2026-12-20T10:06:00Z')] })), null);
});

test('a review or a comment from outside the project does not count', () => {
  assert.notEqual(reviewGap(merged({ reviews: [review('a-visitor', HEAD, 'NONE')] })), null);
  assert.notEqual(reviewGap(merged({ comments: [comment(`${REVIEWED} at aaaaaaaa.`, '2026-12-20T10:06:00Z', 'a-visitor', 'CONTRIBUTOR')] })), null);
});

test('drafts and authors CodeRabbit is set to skip need no review', () => {
  assert.equal(reviewGap(pull({ isDraft: true })), null);
  assert.equal(reviewGap(pull({ title: 'Review skipped: bot user not eligible for review' })), null);
});

test('a rate-limited open pull request says when a review can be requested, and only until one was', () => {
  const notice = (text) => comment(`> **Next included review available in ${text}.**`, '2026-12-20T09:00:00Z', 'coderabbitai');
  assert.equal(reviewGap(pull({ comments: [notice('23 minutes')] })).askFrom, '2026-12-20T10:23:00.000Z');
  assert.equal(reviewGap(pull({ comments: [notice('1 hour and 5 minutes')] })).askFrom, '2026-12-20T11:05:00.000Z');
  assert.equal(reviewGap(pull()).askFrom, '2026-12-20T10:00:00.000Z');
  const asked = reviewGap(pull({ comments: [notice('23 minutes'), comment('@coderabbitai review', '2026-12-20T10:30:00Z')] }));
  assert.deepEqual([asked.askFrom, asked.asked], [null, true]);
  // A request before the final push says nothing about the final commit.
  assert.notEqual(reviewGap(pull({ comments: [comment('@coderabbitai review', '2026-12-20T09:30:00Z')] })).askFrom, null);
  assert.equal(reviewGap(merged()).askFrom, null);
  assert.equal(reviewGap(pull({ title: 'Reviewing', completedAt: null })).askFrom, null);
});

test('the report never suggests asking CodeRabbit about a merged change', () => {
  const result = (fields) => ({ open: [], merged: [], checkedMerges: 1, days: 7, now: '2026-12-20T12:00:00.000Z', ...fields });
  const afterMerge = report(result({ merged: [reviewGap(merged())] }));
  assert.ok(afterMerge.includes(REVIEWED) && !afterMerge.includes('@coderabbitai'));
  assert.ok(report(result({ open: [reviewGap(pull())] })).includes('@coderabbitai review'));
});
