import assert from 'node:assert/strict';
import test from 'node:test';
import { ChangesetError, applyDocumentOps, resolveOps, validateSchemaAndSafety } from './config-documents.mts';
import {
  SEARCH_TERMS_FILE, SEARCH_TERM_MAX_LENGTH, SERP_PANEL_QUERY_LIMIT, acceptSearchTermsChange, declineSearchTermsChange,
  keepSearchTermChange, pendingSearchTerms, planSearchTermProposal, proposeSearchTermsOp, searchPanels, searchTermCost, searchTermsReport,
} from '../packages/contract/src/search-terms.mts';
import { dataForSeoReportsFor } from '../packages/contract/src/dataforseo.ts';

// The proposal, its answers and the end date of a tracked term
// (packages/contract/src/search-terms.mts), written through the settings
// write every Save uses.

const ASSET = 'meadow.example';
const TODAY = '2026-11-12', NOW = '2026-11-12T09:00:00.000Z';
const filler = count => Array.from({ length: count }, (_, index) => `filler ${index}`);
const pending = (overrides = {}) => ({ id: 'p1', asset: ASSET, terms: ['meadow map', 'meadow hours'],
  reason: 'Decide on the map page.', until: '2026-12-31', proposedAt: NOW, ...overrides });
const documentWith = (queries, ...proposals) => ({ assets: queries === null ? {} : { [ASSET]: { queries } },
  proposals: Object.fromEntries(proposals.map(({ id, ...row }) => [id, row])) });
const changeset = ops => ({ version: 1, slug: 'search-terms', createdAt: NOW, ops: JSON.parse(JSON.stringify(ops)) });

/** The settings write, over one document. */
async function save(document, ops, today = TODAY) {
  const change = changeset(ops);
  validateSchemaAndSafety(change);
  const { resolved, mismatches, documents } = await resolveOps(change, null, {
    readDocument: async file => (file === SEARCH_TERMS_FILE ? structuredClone(document) : { assets: {} }) });
  assert.deepEqual(mismatches, []);
  applyDocumentOps(resolved, documents, { at: NOW, today });
  return documents.get(SEARCH_TERMS_FILE);
}
const plan = (document, request) => planSearchTermProposal(document, { asset: ASSET, terms: ['meadow'], reason: 'Because.', ...request }, { today: TODAY, now: NOW });
function accept(proposal, rows, today = TODAY) {
  const answer = acceptSearchTermsChange(proposal, rows, today);
  assert.ok(answer.ok, answer.detail);
  return answer.change;
}

test('a proposal keeps the new terms and names the ones already tracked or waiting', () => {
  const document = documentWith(['Meadow Map', { query: 'old trail', until: '2026-11-11' }], pending({ terms: ['meadow hours'] }));
  assert.deepEqual(plan(document, { terms: [' meadow map ', 'MEADOW HOURS', 'old trail', 'meadow parking'], until: TODAY }), {
    ok: true,
    // A term whose end date has passed is not tracked, so it can be asked for again.
    proposal: { asset: ASSET, terms: ['old trail', 'meadow parking'], reason: 'Because.', until: TODAY, proposedAt: NOW },
    skipped: [{ term: 'meadow map', because: 'tracked' }, { term: 'MEADOW HOURS', because: 'pending' }],
  });
});

test('a proposal is refused when nothing in it could be tracked', () => {
  for (const [request, detail] of [
    [{ terms: ['Tracked'] }, /already tracked or waiting/u], [{ terms: [] }, /at least one/u], [{ terms: ['  '] }, /blank/u],
    [{ terms: ['meadow', 'Meadow'] }, /named twice/u], [{ terms: ['x'.repeat(SEARCH_TERM_MAX_LENGTH + 1)] }, /120 characters/u],
    [{ reason: ' ' }, /reason/u], [{ until: '2026-02-30' }, /YYYY-MM-DD/u], [{ until: '2026-11-11' }, /has passed/u],
  ]) {
    const refused = plan(documentWith(['tracked']), request);
    assert.equal(refused.ok, false, JSON.stringify(request));
    assert.match(refused.detail, detail);
  }
});

test('tracked and waiting terms count toward the limit, and ended ones do not', () => {
  const tracked = [...filler(SERP_PANEL_QUERY_LIMIT - 3), { query: 'ended', until: '2026-11-11' }];
  const document = documentWith(tracked, pending());
  assert.equal(plan(document, { terms: ['one more'] }).ok, true);
  assert.match(plan(document, { terms: ['one more', 'two more'] }).detail, /room for 1/u);
  // Another asset's proposal takes none of this one's room.
  assert.equal(plan(documentWith(tracked, pending({ asset: 'fern.example' })), { terms: ['a', 'b', 'c'] }).ok, true);
});

test('a proposal is filed under its own id, starting the map in a document that has none', async () => {
  const { id, ...proposal } = pending();
  const empty = { assets: {} };
  assert.deepEqual(pendingSearchTerms(await save(empty, [proposeSearchTermsOp(empty, id, proposal)])), [pending()]);
  const held = documentWith(null, pending({ id: 'p0', proposedAt: '2026-11-10T00:00:00.000Z' }));
  assert.deepEqual(pendingSearchTerms(await save(held, [proposeSearchTermsOp(held, id, proposal)])).map(row => row.id), ['p0', 'p1']);
  // The write judges a proposal's contents itself, whoever built the op.
  await assert.rejects(save(held, [proposeSearchTermsOp(held, id, { ...proposal, terms: ['meadow', 'Meadow'] })]), ChangesetError);
});

test('accepting adds the terms with their end date and clears the proposal, and Undo puts both back', async () => {
  const rows = ['tracked', { query: 'Meadow Hours', label: 'Visit', until: '2026-11-01' }];
  const before = documentWith(rows, pending());
  const change = accept(pending(), rows);
  const after = await save(before, change.ops);
  // The ended row starts again in place and keeps its group.
  assert.deepEqual(after, documentWith(['tracked', { query: 'meadow hours', label: 'Visit', until: '2026-12-31' }, { query: 'meadow map', until: '2026-12-31' }]));
  assert.deepEqual(await save(after, change.undo), before);

  const { until: _until, ...open } = pending({ terms: ['meadow map', 'meadow hours', 'meadow parking'] });
  for (const queries of [null, ['tracked']]) {
    const start = documentWith(queries, open), answer = accept(open, queries);
    const added = await save(start, answer.ops);
    assert.deepEqual(added, documentWith([...(queries ?? []), ...open.terms]));
    assert.deepEqual(await save(added, answer.undo), start);
  }
});

test('accepting adds only what is still new, and is refused when nothing is, the date has passed or the list is full', async () => {
  assert.deepEqual(accept(pending(), ['Meadow Map']).added, ['meadow hours']);
  assert.deepEqual(acceptSearchTermsChange(pending(), ['meadow map', 'meadow hours'], TODAY), { ok: false, detail: 'Already tracked' });
  assert.equal(accept(pending(), [], '2026-12-31').added.length, 2);
  assert.deepEqual(acceptSearchTermsChange(pending(), [], '2027-01-01'), { ok: false, detail: 'End date passed' });
  const nearlyFull = filler(SERP_PANEL_QUERY_LIMIT - 1);
  assert.match(acceptSearchTermsChange(pending(), nearlyFull, TODAY).detail, /Over the limit/u);
  // A page that read the list before it filled up is refused by the write too.
  const stale = accept(pending(), []).ops;
  await assert.rejects(save(documentWith(nearlyFull, pending()), stale), new RegExp(`the limit is ${SERP_PANEL_QUERY_LIMIT}`, 'u'));
  await assert.rejects(save(documentWith(['meadow map'], pending()), stale), /already in this list/u);
});

test('declining removes the proposal and leaves the tracked list as it was', async () => {
  const other = pending({ id: 'p2', terms: ['other'] });
  const before = documentWith(['tracked'], pending(), other);
  const change = declineSearchTermsChange(pending());
  const after = await save(before, change.ops);
  assert.deepEqual(after, documentWith(['tracked'], other));
  assert.deepEqual(await save(after, change.undo), before);
});

test('keeping a term takes its end date away', async () => {
  const rows = ['tracked', { query: 'meadow map', until: '2026-11-01' }, { query: 'fern', label: 'Plants', until: '2026-11-01' }];
  const before = documentWith(rows);
  const kept = await save(before, [...keepSearchTermChange(ASSET, 1, rows[1]).ops, ...keepSearchTermChange(ASSET, 2, rows[2]).ops]);
  assert.deepEqual(kept, documentWith(['tracked', 'meadow map', { query: 'fern', label: 'Plants' }]));
  assert.deepEqual(await save(kept, keepSearchTermChange(ASSET, 1, rows[1]).undo), documentWith(['tracked', rows[1], { query: 'fern', label: 'Plants' }]));
  const full = [...filler(SERP_PANEL_QUERY_LIMIT), rows[1]];
  await assert.rejects(save(documentWith(full), keepSearchTermChange(ASSET, SERP_PANEL_QUERY_LIMIT, rows[1]).ops), /the limit is/u);
});

test('a list already over the limit can still shrink, and an ended term takes no room', async () => {
  const over = filler(SERP_PANEL_QUERY_LIMIT + 2);
  const drop = index => ({ kind: 'file-json-delete', file: SEARCH_TERMS_FILE, pointer: `/assets/${ASSET}/queries/${index}`, expect: over[index] });
  assert.equal((await save(documentWith(over), [drop(3)])).assets[ASSET].queries.length, over.length - 1);
  // From the highest index down, so no delete moves a row a later one names.
  assert.deepEqual((await save(documentWith(over), [drop(3), drop(1)])).assets[ASSET].queries, over.filter((_, index) => index !== 3 && index !== 1));
  assert.throws(() => validateSchemaAndSafety(changeset([drop(1), drop(3)])), /one entry may be spliced/u);
  const add = value => ({ kind: 'file-json-insert', file: SEARCH_TERMS_FILE, pointer: `/assets/${ASSET}/queries/-`, value });
  const full = [...filler(SERP_PANEL_QUERY_LIMIT - 1), { query: 'ended', until: '2026-11-11' }];
  assert.equal((await save(documentWith(full), [add('one more')])).assets[ASSET].queries.length, SERP_PANEL_QUERY_LIMIT + 1);
  await assert.rejects(save(documentWith(full), [add('one more')], '2026-11-11'), /the limit is/u);
});

test('the report states what is tracked, ended and waiting on a day, with the estimated cost', () => {
  const rows = ['always', { query: 'last day', until: TODAY }, { query: 'ended', until: '2026-11-11' }];
  const report = searchTermsReport(documentWith(rows, pending()), ASSET, TODAY);
  assert.deepEqual(report.tracked, [{ term: 'always' }, { term: 'last day', until: TODAY }]);
  assert.deepEqual(report.ended, [{ term: 'ended', until: '2026-11-11' }]);
  assert.deepEqual(report.pending, [{ ...pending(), estimatedCost: searchTermCost(2) }]);
  assert.equal(report.room, SERP_PANEL_QUERY_LIMIT - 4);
  // Two terms on two devices at $0.0024 a search, once a week.
  assert.equal(report.estimatedCost.weeklyUsd.toFixed(4), '0.0096');
  assert.equal(report.estimatedCost.monthlyUsd.toFixed(4), '0.0416');
});

test('a panel stops being owed when its last term ends', () => {
  const panels = searchPanels({ [ASSET]: { queries: [{ query: 'last day', until: TODAY }] }, 'fern.example': { queries: ['always'] } }, TODAY);
  assert.deepEqual([panels.has(ASSET), panels.has(ASSET, '2026-11-13'), panels.has('fern.example', '2030-01-01'), panels.has('other.example')],
    [true, false, true, false]);
  assert.ok(dataForSeoReportsFor(ASSET, panels, '2026-11-09').includes('serp-panel'));
  // A collection's UTC date can be a day behind the workspace's own, so a
  // panel on its last day may never be asked for.
  assert.ok(!dataForSeoReportsFor(ASSET, panels, TODAY).includes('serp-panel'));
});
