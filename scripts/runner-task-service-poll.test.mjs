import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { backupTaskHub, boardReads, FEED_PAGE, FEED_PAGES, LABEL_PAGE, LABEL_PAGES, NO_TASK_SERVICE, readFeed, readLabelled, syncTaskService, taskServiceCheck } from './runner/task-service-poll.mjs';
import { runTaskPoll } from './runner/task-snapshot.mjs';
import { runPanelReviewFiler } from './runner/panel-review.mjs';
import { runWatchReadbackFiler } from './runner/watch-readbacks.mjs';
import { summarizeTaskProject } from './task-snapshot-summary.mjs';
import { labelKey, readCached, readSyncState } from './task-service-cache.mjs';
import { TaskServiceUnavailable } from './task-service.mjs';

// scripts/runner/task-service-poll.mjs: the task snapshot from Ntasks's change
// feed, and where the task lanes find their tasks. Ntasks is a scripted task
// service here.

const PROJECT = { projectId: 'p-example', logicalKey: 'example.com', displayName: 'Example', prefix: 'ex' };
const SPOKES = [{ asset: 'example.com', prefix: 'ex' }, { asset: 'shop.example', prefix: 'shop' }];
const task = (fields) => ({ title: fields.id, status: 'open', priority: 2, issueType: 'task', assignee: null, labels: [], ready: false,
  dependencies: [], metadata: {}, updatedAt: '2026-11-06T09:00:00.000Z', createdAt: '2026-11-01T09:00:00.000Z', closedAt: null, ...fields });
const BOARD = { project: 'example.com', prefix: 'ex', readAt: '2026-11-06T10:00:00.000Z', tasks: [
  task({ id: 'ex-1', ready: true, priority: 1 }),
  task({ id: 'ex-2', dependencies: [{ id: 'ex-1', type: 'blocks', title: null, status: 'open' }] }),
  task({ id: 'ex-3', status: 'in_progress', assignee: 'agent' }),
  task({ id: 'ex-4', ready: true, labels: ['human'] }),
  task({ id: 'ex-5', issueType: 'gate', awaitType: 'human', title: 'Approve the launch' }),
  task({ id: 'ex-6', status: 'deferred', deferUntil: '2026-12-01T00:00:00.000Z' }),
], epics: [{ id: 'ex-9', title: 'Rebuild', status: 'open', priority: 2, total: 4, closed: 1, eligibleForClose: false }] };
const CLOSES = { project: 'example.com', prefix: 'ex', readAt: '2026-11-06T10:00:00.000Z', tasks: [
  task({ id: 'ex-7', status: 'closed', closedAt: '2026-11-05T09:00:00.000Z', closeReason: 'Shipped' }),
], epics: null };

async function cacheDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'task-service-poll-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A task service whose feed is `feed(after, limit)`; `down` answers nothing. */
function ntasks({ feed = () => ({ events: [], lastSeq: 0 }), connected = true, backend, labelled = {}, labelStatus = 200 } = {}) {
  const calls = [];
  const state = { down: false, failBoards: false, labelPage: null, boardBody: null };
  const service = {
    connected: async () => connected,
    backend: async () => backend ?? (connected ? 'ntasks' : 'none'),
    origin: async () => 'https://ntasks.example.com',
    projects: async () => { if (state.down) throw new TaskServiceUnavailable('network'); return [PROJECT]; },
    tool: async () => { throw new Error('no tools'); },
    async call(call) {
      calls.push(call.path);
      if (state.down) throw new TaskServiceUnavailable('network');
      const url = new URL(call.path, 'https://ntasks.example.com');
      if (url.pathname === '/api/changes') return { status: 200, body: feed(Number(url.searchParams.get('after')), Number(url.searchParams.get('limit'))) };
      if (state.failBoards) return { status: 503, body: { error: 'unavailable' } };
      if (url.searchParams.has('label')) {
        if (labelStatus !== 200) return { status: labelStatus, body: { error: 'invalid_request', detail: 'unknown parameter label' } };
        if (state.labelPage) return { status: 200, body: state.labelPage(url.searchParams.get('label'), url.searchParams.get('after')) };
        return { status: 200, body: { tasks: labelled[url.searchParams.get('label')] ?? [], next: null } };
      }
      if (state.boardBody) return { status: 200, body: state.boardBody };
      return { status: 200, body: url.searchParams.get('status') === 'closed' ? CLOSES : BOARD };
    },
  };
  return { service, calls, state };
}
const boardCalls = (calls) => calls.filter((call) => call.startsWith('/api/tasks?') && !call.includes('label='));
const labelReads = (calls) => calls.filter((call) => call.startsWith('/api/tasks?') && call.includes('label='));

test('a board reads as the lists the snapshot summary takes', () => {
  const entry = summarizeTaskProject(SPOKES[0], boardReads(BOARD, CLOSES));
  assert.equal(entry.ok, true);
  assert.deepEqual(entry.ready.map((row) => row.id), ['ex-1', 'ex-4']);
  assert.deepEqual(entry.blocked.map((row) => row.id), ['ex-2']);
  assert.deepEqual(entry.inProgress.map((row) => row.id), ['ex-3']);
  assert.deepEqual(entry.deferred.map((row) => row.id), ['ex-6']);
  assert.deepEqual(entry.recentlyClosed.map((row) => row.id), ['ex-7']);
  assert.deepEqual(entry.epics.map((epic) => [epic.id, epic.total, epic.closed]), [['ex-9', 4, 1]]);
  assert.ok(entry.waiting.some((row) => row.id === 'ex-5'), 'the open human gate waits on a person');
  const reads = boardReads(BOARD, CLOSES);
  assert.equal(Object.hasOwn(reads, 'handoffs'), false);
  // The rows are plain JSON: a JSON copy of them summarizes to the same entry.
  assert.deepEqual(summarizeTaskProject(SPOKES[0], JSON.parse(JSON.stringify(reads))), entry);
});

test('the blocked list recognizes each unresolved blocking dependency type', () => {
  const blockedBy = (id, type, status = 'open', ready = false) =>
    task({ id, ready, dependencies: [{ id: 'ex-upstream', type, status }] });
  const tasks = [
    blockedBy('ex-blocks', 'blocks'), blockedBy('ex-waits', 'waits-for'),
    blockedBy('ex-conditional', 'conditional-blocks'), blockedBy('ex-related', 'related'),
    blockedBy('ex-closed', 'waits-for', 'closed'), blockedBy('ex-ready', 'conditional-blocks', 'open', true),
  ];
  const { blocked, counts } = summarizeTaskProject(SPOKES[0], boardReads({ tasks }, { tasks: [] }));
  assert.equal(counts.blocked, 3);
  assert.deepEqual(blocked.map(row => row.id), ['ex-blocks', 'ex-waits', 'ex-conditional']);
});

test('the change feed is read at most a bounded number of pages per tick', async () => {
  const pages = [];
  const { service } = ntasks({ feed: (after, limit) => { pages.push(after); return {
    events: Array.from({ length: limit }, (_, index) => ({ seq: after + index + 1, projectId: index === 0 ? PROJECT.projectId : 'p-other' })),
    lastSeq: after + limit } ; } });
  const read = await readFeed(service, 40);
  assert.equal(pages.length, FEED_PAGES);
  assert.deepEqual(pages, Array.from({ length: FEED_PAGES }, (_, index) => 40 + index * FEED_PAGE));
  assert.equal(read.cursor, 40 + FEED_PAGES * FEED_PAGE);
  assert.equal(read.complete, false);
  assert.deepEqual([...read.changed].sort(), ['p-example', 'p-other']);
  // A page without the changes this credential may not see is not the last one.
  const hidden = ntasks({ feed: (after) => ({ events: after === 200 ? [{ seq: 390, projectId: PROJECT.projectId }] : [], lastSeq: Math.min(after + 200, 400) }) });
  const past = await readFeed(hidden.service, 0);
  assert.deepEqual([past.cursor, past.complete, [...past.changed]], [400, true, ['p-example']]);
});

test('a project\'s boards are reread when the feed names it, and otherwise kept', async (t) => {
  const dir = await cacheDir(t);
  let events = [{ seq: 1, projectId: PROJECT.projectId }];
  const { service, calls } = ntasks({ feed: (after) => ({ events: events.filter((event) => event.seq > after), lastSeq: Math.max(after, ...events.map((event) => event.seq)) }) });
  let clock = Date.parse('2026-11-06T12:00:00.000Z');
  const sync = () => syncTaskService({ service, spokes: SPOKES, cacheDir: dir, now: () => clock });

  const first = await sync();
  assert.equal(boardCalls(calls).length, 2);
  assert.deepEqual(first.body.projects.map((entry) => [entry.asset, entry.ok, entry.error ?? null]),
    [['example.com', true, null], ['shop.example', false, 'No Ntasks project has the prefix shop']]);
  assert.equal((await readSyncState(dir, 'https://ntasks.example.com')).cursor, 1);

  calls.length = 0; clock += 60_000;
  const quiet = await sync();
  assert.deepEqual(boardCalls(calls), []);
  assert.equal(quiet.body.projects[0].ok, true, 'the kept boards still make the snapshot');

  events = [...events, { seq: 2, projectId: PROJECT.projectId }];
  calls.length = 0; clock += 60_000;
  await sync();
  assert.equal(boardCalls(calls).length, 2);

  calls.length = 0; clock += 16 * 60_000;
  await sync();
  assert.equal(boardCalls(calls).length, 2, 'boards older than the bound are reread with no event');
});

test('a claim shows once, at the time it was made, and a later claim of the same task replaces it', async (t) => {
  const dir = await cacheDir(t);
  const started = '2026-09-06T00:24:04.000Z';
  const change = (seq, taskId, version, at, changes, kind = 'updated') => ({ seq, projectId: PROJECT.projectId, taskId, version, kind, at, actor: 'claude', changes });
  const claimed = (assignee) => ({ assignee, assigneeModel: 'claude-opus-5-5', status: 'in_progress' });
  const held = (id, assignment, fields = {}) => task({ id, status: 'in_progress', assignee: 'claude', assigneeModel: 'claude-opus-5-5', startedAt: started, assignment, ...fields });
  let events = [
    change(1, 'ex-3', 4, '2026-11-06T11:00:00.000Z', claimed('claude')),
    // Imported as held: its start is not when anyone claimed it.
    change(2, 'ex-8', 1, '2026-11-06T11:10:00.000Z', { ...claimed('claude'), startedAt: started }, 'created'),
    change(3, 'ex-10', 1, '2026-11-06T11:20:00.000Z', { ...claimed('claude'), startedAt: '2026-11-06T11:20:00.000Z' }, 'created'),
    change(4, 'ex-11', 2, '2026-11-06T09:00:00.000Z', { assignee: 'claude', assigneeModel: null }),
    change(5, 'ex-11', 3, '2026-11-06T10:00:00.000Z', { status: 'in_progress', startedAt: '2026-11-06T10:00:00.000Z' }),
    change(6, 'ex-11', 4, '2026-11-06T10:10:00.000Z', { status: 'blocked' }),
    change(7, 'ex-11', 5, '2026-11-06T10:20:00.000Z', { status: 'in_progress' }),
  ];
  let replay = 0;
  const { service, state } = ntasks({ feed: (after) => ({ events: events.filter((event) => event.seq > after - replay), lastSeq: Math.max(after, ...events.map((event) => event.seq)) }) });
  // ex-9 was claimed before this installation read the feed. ex-11 was given to
  // its holder first and claimed when they started it.
  const board = (first) => { state.boardBody = { ...BOARD, tasks: [first, held('ex-8', 1), held('ex-9', 7), held('ex-10', 1), held('ex-11', 2)] }; };
  let clock = Date.parse('2026-11-06T12:00:00.000Z');
  // Every tick reads its place from disk, as a restarted runner does.
  const claims = async () => {
    clock += 60_000;
    const { body } = await syncTaskService({ service, spokes: SPOKES, cacheDir: dir, now: () => clock });
    return body.projects[0].recentWork.filter((event) => event.kind === 'claimed').map((event) => [event.taskId, event.by, event.model, event.at]);
  };
  const line = (id, at) => [id, 'claude', 'claude-opus-5-5', `2026-11-06T${at}:00.000Z`];
  const filed = line('ex-10', '11:20'), first = line('ex-3', '11:00'), startedLater = line('ex-11', '10:00');
  board(held('ex-3', 4));
  assert.deepEqual(await claims(), [filed, first, startedLater]);
  assert.deepEqual(await claims(), [filed, first, startedLater], 'a quiet feed keeps them');
  replay = 7;
  assert.deepEqual(await claims(), [filed, first, startedLater], 'a feed read again adds nothing');
  replay = 0;

  events = [...events, change(8, 'ex-3', 5, '2026-11-06T11:30:00.000Z', { assignee: null, assigneeModel: null, status: 'open' })];
  board(task({ id: 'ex-3', ready: true, startedAt: started, assignment: null }));
  assert.deepEqual(await claims(), [filed, startedLater]);

  // The board can already name a claim the feed has yet to give the time of.
  board(held('ex-3', 6));
  clock += 16 * 60_000;
  assert.deepEqual(await claims(), [filed, startedLater]);
  events = [...events, change(9, 'ex-3', 6, '2026-11-06T11:40:00.000Z', claimed('claude')), change(10, 'ex-3', 7, '2026-11-06T11:45:00.000Z', { title: 'Renamed' })];
  assert.deepEqual(await claims(), [line('ex-3', '11:40'), filed, startedLater]);

  // An Ntasks that names no assignment is matched by the holder.
  board(held('ex-3', undefined));
  clock += 16 * 60_000;
  assert.equal((await claims())[0][3], '2026-11-06T11:40:00.000Z');
  board(held('ex-3', undefined, { assignee: 'codex' }));
  clock += 16 * 60_000;
  assert.deepEqual(await claims(), [filed, startedLater]);
});

test('no claim is shown until the feed has been read to its end', async (t) => {
  const dir = await cacheDir(t);
  const last = (FEED_PAGES + 1) * FEED_PAGE;
  const { service, state } = ntasks({ feed: (after, limit) => ({ lastSeq: Math.min(after + limit, last),
    events: after === 0 ? [{ seq: 1, projectId: PROJECT.projectId, taskId: 'ex-3', version: 2, kind: 'updated', at: '2026-10-01T09:00:00.000Z',
      changes: { assignee: 'claude', status: 'in_progress' } }, ...Array.from({ length: limit - 1 }, () => ({}))]
      : [] }) });
  state.boardBody = { ...BOARD, tasks: [task({ id: 'ex-3', status: 'in_progress', assignee: 'claude' })] };
  const claimed = async () => (await syncTaskService({ service, spokes: SPOKES, cacheDir: dir, now: () => Date.parse('2026-11-06T12:00:00.000Z') }))
    .body.projects[0].recentWork?.filter((event) => event.kind === 'claimed').map((event) => event.at) ?? [];
  assert.deepEqual(await claimed(), []);
  assert.deepEqual(await claimed(), ['2026-10-01T09:00:00.000Z']);
});

test('the snapshot lane files the Ntasks snapshot, and nothing while Ntasks does not answer', async (t) => {
  const dir = await cacheDir(t);
  const { service, state } = ntasks();
  const posted = [], lines = [];
  const deps = { taskService: service, cacheDir: dir, // A site with tasks in Ntasks has no checkout link on this host.
    readConfig: async () => JSON.stringify({ spokes: [{ ...SPOKES[0], database: 'ex', repo: '', unavailableReason: 'example.com has no matching task connection on this host' }] }),
    readToken: async () => 'operator-token', url: 'http://door.test/api/task-snapshot',
    post: async (_url, init) => { posted.push(JSON.parse(init.body)); return { ok: true, status: 201, text: async () => '' }; },
    now: () => Date.parse('2026-11-06T12:00:00.000Z'), state: { skipping: null }, emit: (level, text) => lines.push(`${level} ${text}`), stopped: () => false };
  const body = await runTaskPoll({ running: true, ready: true }, deps);
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0].projects.map((entry) => [entry.asset, entry.ok]), [['example.com', true]]);
  assert.equal(body.projects[0].counts.ready, 2);

  state.down = true;
  assert.equal(await runTaskPoll({ running: true, ready: true }, deps), null);
  assert.equal(posted.length, 1, 'nothing is filed while Ntasks does not answer');
  assert.match(lines.at(-1), /Ntasks did not answer \(network\)/u);
});

test('a board read that failed is read again on the next tick, quiet feed or not', async (t) => {
  const dir = await cacheDir(t);
  let events = [{ seq: 1, projectId: PROJECT.projectId }];
  const { service, calls, state } = ntasks({ feed: (after) => ({ events: events.filter((event) => event.seq > after), lastSeq: Math.max(after, ...events.map((event) => event.seq)) }) });
  let clock = Date.parse('2026-11-06T12:00:00.000Z');
  const sync = () => syncTaskService({ service, spokes: SPOKES, cacheDir: dir, now: () => clock });
  await sync();
  // The feed names the project, and its board read fails.
  events = [...events, { seq: 2, projectId: PROJECT.projectId }];
  clock += 60_000; state.failBoards = true;
  const failed = await sync();
  assert.equal(failed.body.projects[0].ok, false);
  assert.equal((await readSyncState(dir, 'https://ntasks.example.com')).boards[PROJECT.projectId], undefined);
  calls.length = 0; clock += 60_000; state.failBoards = false;
  const next = await sync();
  assert.equal(boardCalls(calls).length, 2, 'the failed project is reread with no event naming it');
  assert.equal(next.body.projects[0].ok, true);
});

test('a board without a task list fails its project instead of reading as empty', async (t) => {
  assert.equal(summarizeTaskProject(SPOKES[0], boardReads({ epics: [] }, CLOSES)).ok, false);
  assert.match(summarizeTaskProject(SPOKES[0], boardReads(BOARD, { tasks: null })).error, /no valid closed list/u);
  // An answer without one is not kept, so the next tick asks again.
  const dir = await cacheDir(t);
  const { service, state } = ntasks({ feed: (after) => ({ events: after < 1 ? [{ seq: 1, projectId: PROJECT.projectId }] : [], lastSeq: 1 }) });
  state.boardBody = { project: 'example.com', prefix: 'ex', epics: [] };
  const result = await syncTaskService({ service, spokes: SPOKES, cacheDir: dir, now: () => Date.parse('2026-11-06T12:00:00.000Z') });
  assert.equal(result.body.projects[0].ok, false);
  assert.equal((await readSyncState(dir, 'https://ntasks.example.com')).boards[PROJECT.projectId], undefined);
});

for (const [name, service, reason] of [
  ['the ingest has never said where the tasks live', ntasks({ backend: 'unknown' }).service, /the ingest has not said whether tasks live in Ntasks/u],
  ['the ingest says no task service is connected', ntasks({ connected: false }).service, /no task service is connected/u],
  ['the runner has no task service', null, /no task service is connected/u],
]) {
  test(`every task lane stands down and files nothing while ${name}`, async (t) => {
    const dir = await cacheDir(t);
    const lines = [], posted = [], asked = [];
    const never = () => { throw new Error('must not run'); };
    const emit = (_level, text) => lines.push(text);
    const snapshot = await runTaskPoll({ running: true, ready: true }, { taskService: service, cacheDir: dir,
      readConfig: async () => JSON.stringify({ spokes: [SPOKES[0]] }), readToken: async () => 'operator-token',
      url: 'http://door.test/api/task-snapshot', post: async () => { posted.push(1); return { ok: true, status: 201, text: async () => '' }; },
      state: { skipping: null }, emit, stopped: () => false });
    assert.equal(snapshot, null);
    assert.deepEqual(posted, [], 'no task snapshot is filed');
    assert.match(lines.at(-1), reason);
    assert.equal(await runPanelReviewFiler({ running: true, ready: true }, { taskService: service, readConfig: never, get: never,
      state: { skipping: null, unmapped: new Set(), waiting: new Set() }, emit, stopped: () => false }), null);
    assert.match(lines.at(-1), reason);
    const readbacks = await runWatchReadbackFiler({ taskService: service, readToken: async () => 'operator-token', readConfig: never,
      fetchImpl: async (url, init = {}) => { asked.push(init.method ?? 'GET'); return Response.json({ pending: [{ windowId: 'w1', taskId: 'ex-1', asset: 'example.com' }], reviews: [] }); },
      emit });
    assert.deepEqual(readbacks, { posted: [], failed: [] });
    assert.deepEqual(asked, ['GET'], 'the queue stays as it is in the store');
    assert.match(lines.at(-1), /^watch readbacks wait — /u);
    assert.match(lines.at(-1), reason);
  });
}

test('the snapshot carries handoffs and panel triage from Ntasks, closes of any age included', async (t) => {
  const dir = await cacheDir(t);
  const handoff = task({ id: 'ex-20', status: 'closed', labels: ['noticeos-handoff'], closedAt: '2026-06-01T09:00:00.000Z',
    metadata: { noticeos_source: 'noticeos-handoff', noticeos_asset: 'example.com', noticeos_kind: 'finding', noticeos_rule: 'thin-content', noticeos_key: 'thin-content:/recipes' } });
  const legacy = task({ id: 'ex-21', labels: ['reindex-handoff'],
    metadata: { reindex_source: 'reindex-handoff', reindex_asset: 'example.com', reindex_kind: 'query', reindex_rule: 'striking-distance', reindex_key: 'striking:recipes' } });
  const review = task({ id: 'ex-22', status: 'closed', labels: ['panel-review'], closedAt: '2026-05-10T09:00:00.000Z', title: 'Triage the 2026-05-04 serp panel for example.com',
    dueAt: '2026-05-11T00:00:00.000Z', metadata: { noticeos_panel_date: '2026-05-04' } });
  const { service, calls } = ntasks({ labelled: { 'noticeos-handoff': [handoff], 'reindex-handoff': [legacy], 'panel-review': [review] } });
  const { body } = await syncTaskService({ service, spokes: SPOKES, cacheDir: dir, now: () => Date.parse('2026-11-06T12:00:00.000Z') });
  assert.equal(labelReads(calls).length, 3);
  const [entry] = body.projects;
  assert.deepEqual(entry.handoffs.map((row) => [row.beadId, row.status, row.key]).sort(),
    [['ex-20', 'closed', 'thin-content:/recipes'], ['ex-21', 'open', 'striking:recipes']]);
  assert.equal(entry.handoffs.find((row) => row.beadId === 'ex-20').closedAt, '2026-06-01T09:00:00.000Z', 'a close five months old');
  assert.ok(entry.panelReview, 'panel triage reads as asked');
  assert.equal(entry.panelReview.dueAt, '2026-05-11T00:00:00.000Z', 'the review keeps the due date Ntasks holds');
});

test('a label read Ntasks does not answer is shown as not asked, and the project still reads', async (t) => {
  const dir = await cacheDir(t);
  const { service } = ntasks({ labelStatus: 400 });
  const { body } = await syncTaskService({ service, spokes: SPOKES, cacheDir: dir, now: () => Date.parse('2026-11-06T12:00:00.000Z') });
  const [entry] = body.projects;
  assert.equal(entry.ok, true);
  assert.equal(Object.hasOwn(entry, 'handoffs'), false);
  assert.equal(Object.hasOwn(entry, 'panelReview'), false);
});

test('a label read follows the cursor Ntasks answers, and a task under both handoff labels reads once', async (t) => {
  const pages = { '': { tasks: [task({ id: 'ex-30' }), task({ id: 'ex-31' })], next: 'ex-31' }, 'ex-31': { tasks: [task({ id: 'ex-32' })], next: null } };
  const asked = [];
  const paged = { call: async ({ path: target }) => {
    const query = new URL(target, 'https://ntasks.example.com').searchParams;
    asked.push([query.get('label'), query.get('limit'), query.get('after')]);
    return { status: 200, body: pages[query.get('after') ?? ''] };
  } };
  assert.deepEqual((await readLabelled(paged, PROJECT.projectId, 'noticeos-handoff')).map((row) => row.id), ['ex-30', 'ex-31', 'ex-32']);
  assert.deepEqual(asked, [['noticeos-handoff', String(LABEL_PAGE), null], ['noticeos-handoff', String(LABEL_PAGE), 'ex-31']]);

  const dir = await cacheDir(t);
  const both = task({ id: 'ex-20', labels: ['noticeos-handoff', 'reindex-handoff'],
    metadata: { noticeos_source: 'noticeos-handoff', noticeos_asset: 'example.com', noticeos_kind: 'finding', noticeos_rule: 'thin-content', noticeos_key: 'thin-content:/recipes' } });
  const { service } = ntasks({ labelled: { 'noticeos-handoff': [both], 'reindex-handoff': [both] } });
  const { body } = await syncTaskService({ service, spokes: SPOKES, cacheDir: dir, now: () => Date.parse('2026-11-06T12:00:00.000Z') });
  assert.deepEqual(body.projects[0].handoffs.map((row) => row.beadId), ['ex-20']);
});

test('a label read past the page bound fails, and replaces the list kept before it', async (t) => {
  const endless = { call: async ({ path: target }) => ({ status: 200,
    body: { tasks: [task({ id: `ex-${new URL(target, 'https://ntasks.example.com').searchParams.get('after') ?? 0}9` })], next: 'ex-99' } }) };
  await assert.rejects(readLabelled(endless, PROJECT.projectId, 'panel-review', { pages: 2 }), /more than 400 tasks carry the panel-review label/u);

  const dir = await cacheDir(t);
  let events = [{ seq: 1, projectId: PROJECT.projectId }];
  const review = task({ id: 'ex-22', labels: ['panel-review'], title: 'Triage the 2026-11-02 serp panel for example.com', metadata: { noticeos_panel_date: '2026-11-02' } });
  const { service, calls, state } = ntasks({ labelled: { 'panel-review': [review] },
    feed: (after) => ({ events: events.filter((event) => event.seq > after), lastSeq: Math.max(after, ...events.map((event) => event.seq)) }) });
  let clock = Date.parse('2026-11-06T12:00:00.000Z');
  const sync = () => syncTaskService({ service, spokes: SPOKES, cacheDir: dir, now: () => clock });
  assert.ok((await sync()).body.projects[0].panelReview, 'the first read is kept');

  events = [...events, { seq: 2, projectId: PROJECT.projectId }];
  state.labelPage = () => ({ tasks: [review], next: 'ex-22' });
  calls.length = 0; clock += 60_000;
  const [entry] = (await sync()).body.projects;
  assert.equal(labelReads(calls).length, 2 * LABEL_PAGES, 'each read stops at the first label past the bound');
  assert.equal(entry.ok, true);
  assert.equal(Object.hasOwn(entry, 'panelReview'), false, 'a cut read is not shown as the earlier list');
  assert.equal(Object.hasOwn(entry, 'handoffs'), false);
  assert.equal((await readCached(dir, labelKey('example.com', 'panelReview'))).body, null);
});

test('the task service check runs while Ntasks is connected, and the backup adds Ntasks only then', async () => {
  const answering = (connected) => ({ connected: async () => connected, backend: async () => (connected ? 'ntasks' : 'none') });
  assert.equal((await taskServiceCheck(answering(true))).outcome, 'ran');
  assert.deepEqual(await taskServiceCheck(answering(false)), { outcome: 'skipped', detail: NO_TASK_SERVICE });
  assert.deepEqual(await taskServiceCheck(null), { outcome: 'skipped', detail: NO_TASK_SERVICE });
  // An ingest that cannot say is a check that ran and learned nothing, not a skip.
  const silent = await taskServiceCheck({ connected: async () => { throw new TaskServiceUnavailable('ingest'); } });
  assert.equal(silent.outcome, 'ran');
  assert.notEqual(silent.detail, (await taskServiceCheck(answering(true))).detail);
  // The backup asks the ingest itself: one that does not answer now holds it back, whatever it said before.
  const said = (connected) => ({ backend: async () => 'none', connected: async ({ fresh } = {}) => { assert.equal(fresh, true); return connected; } });
  assert.equal(await backupTaskHub(said(true)), 'ntasks');
  assert.equal(await backupTaskHub(said(false)), undefined);
  assert.equal(await backupTaskHub({ backend: async () => 'none', connected: async () => { throw new TaskServiceUnavailable('ingest'); } }), 'unknown');
  assert.equal(await backupTaskHub(null), undefined);
});
