import { createExecutionContext, env } from 'cloudflare:test';
import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import type { CreateAnnotationInput, CreateWatchWindowInput } from '@noticeos/contract';
import { replacedCheckSql } from '@noticeos/contract/deploy-checks';
import IngestWorker from '../src/index.js';
import { OPERATOR_TOKEN } from './fixtures.js';
import { writeAnnotation } from '../src/annotations.js';
import { recordAnnotation } from '../src/deploy-checks.js';
import { writeWatchWindow } from '../src/routes/watch-windows.js';
import { writeTaskSnapshot, type BeadsHandoffInput } from '../src/task-snapshots.js';
import { readPendingWatchReadbacks } from '../src/watch-readbacks.js';
import { asOwner, call, pgCount, pgRows, reset, storeArchiveRun } from './helpers.js';

beforeEach(reset);

interface AnnotationBody {
  created: boolean;
  duplicate: boolean;
  annotation: {
    id: number;
    asset: string;
    at: string;
    kind: string;
    ref: string | null;
    note: string | null;
  };
}

function annotationRequest(body: unknown, opts: { token?: string; raw?: string } = {}): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  return new Request('https://ingest.local/api/annotations', {
    method: 'POST',
    headers,
    body: opts.raw ?? JSON.stringify(body),
  });
}

describe('POST /api/annotations — auth', () => {
  it('rejects a request without the operator token (401)', async () => {
    const res = await call(annotationRequest({ asset: 'meadow.example', kind: 'deploy' }));
    expect(res.status).toBe(401);
    expect(await pgCount(`SELECT COUNT(*) AS n FROM noticeos.annotations`)).toBe(0);
  });

  it('rejects a wrong operator token (401)', async () => {
    const res = await call(
      annotationRequest({ asset: 'meadow.example', kind: 'deploy' }, { token: 'nope' }),
    );
    expect(res.status).toBe(401);
  });
});

describe('POST /api/annotations — writes', () => {
  it('creates a deploy annotation and returns the row (201)', async () => {
    const res = await call(
      annotationRequest(
        {
          asset: 'meadow.example',
          kind: 'deploy',
          at: '2026-07-12T18:04:00.000Z',
          ref: 'a1b2c3d',
          note: 'July SEO batch — 240 recipe titles',
        },
        { token: OPERATOR_TOKEN },
      ),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as AnnotationBody;
    expect(body).toMatchObject({ created: true, duplicate: false });
    expect(body.annotation).toMatchObject({
      asset: 'meadow.example',
      at: '2026-07-12T18:04:00.000Z',
      kind: 'deploy',
      ref: 'a1b2c3d',
      note: 'July SEO batch — 240 recipe titles',
    });
    expect(body.annotation.id).toBeGreaterThan(0);
    expect(await pgCount(`SELECT COUNT(*) AS n FROM noticeos.annotations`)).toBe(1);
  });

  it('defaults `at` to now when it is omitted', async () => {
    const before = Date.now();
    const res = await call(
      annotationRequest({ asset: 'northwind.example', kind: 'config' }, { token: OPERATOR_TOKEN }),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as AnnotationBody;
    const at = Date.parse(body.annotation.at);
    expect(at).toBeGreaterThanOrEqual(before - 1000);
    expect(at).toBeLessThanOrEqual(Date.now() + 1000);
    expect(body.annotation.ref).toBeNull();
  });

  // A batch that shipped in July has results that land mid-August. Annotating
  // it truthfully means writing it at the ship time, not at the time somebody
  // got around to recording it.
  it('accepts a backdated `at`', async () => {
    const res = await call(
      annotationRequest(
        { asset: 'meadow.example', kind: 'deploy', at: '2026-07-02T09:00:00.000Z' },
        { token: OPERATOR_TOKEN },
      ),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as AnnotationBody;
    expect(body.annotation.at).toBe('2026-07-02T09:00:00.000Z');
  });
});

describe('POST /api/annotations — validation', () => {
  it('rejects an unparseable body (400)', async () => {
    const res = await call(annotationRequest(null, { token: OPERATOR_TOKEN, raw: 'not json' }));
    expect(res.status).toBe(400);
  });

  it('rejects a non-object body (400)', async () => {
    const res = await call(annotationRequest([{ asset: 'meadow.example' }], { token: OPERATOR_TOKEN }));
    expect(res.status).toBe(400);
  });

  it('rejects an unknown asset (422)', async () => {
    const res = await call(
      annotationRequest({ asset: 'ghost.site', kind: 'deploy' }, { token: OPERATOR_TOKEN }),
    );
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: 'unknown_asset', detail: 'ghost.site' });
    expect(await pgCount(`SELECT COUNT(*) AS n FROM noticeos.annotations`)).toBe(0);
  });

  it('rejects a kind outside the schema CHECK set (422)', async () => {
    const res = await call(
      annotationRequest({ asset: 'meadow.example', kind: 'refactor' }, { token: OPERATOR_TOKEN }),
    );
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: string; issues: { path: string; code: string }[] };
    expect(body.error).toBe('validation');
    expect(body.issues[0]).toMatchObject({ path: 'kind', code: 'invalid_value' });
    expect(await pgCount(`SELECT COUNT(*) AS n FROM noticeos.annotations`)).toBe(0);
  });

  it('rejects a future `at` (422)', async () => {
    const at = new Date(Date.now() + 86_400_000).toISOString();
    const res = await call(
      annotationRequest({ asset: 'meadow.example', kind: 'deploy', at }, { token: OPERATOR_TOKEN }),
    );
    expect(res.status).toBe(422);
    const body = (await res.json()) as { issues: { path: string; message: string }[] };
    expect(body.issues[0]).toMatchObject({ path: 'at' });
    expect(await pgCount(`SELECT COUNT(*) AS n FROM noticeos.annotations`)).toBe(0);
  });

  it('rejects a note past the length cap (422)', async () => {
    const res = await call(
      annotationRequest(
        { asset: 'meadow.example', kind: 'deploy', note: 'x'.repeat(1001) },
        { token: OPERATOR_TOKEN },
      ),
    );
    expect(res.status).toBe(422);
    const body = (await res.json()) as { issues: { path: string; code: string }[] };
    expect(body.issues[0]).toMatchObject({ path: 'note', code: 'too_big' });
  });

  it('reports every bad field at once', async () => {
    const res = await call(
      annotationRequest(
        { asset: 42, kind: 'nope', ref: 'x'.repeat(300) },
        { token: OPERATOR_TOKEN },
      ),
    );
    expect(res.status).toBe(422);
    const body = (await res.json()) as { issues: { path: string }[] };
    expect(body.issues.map((issue) => issue.path).sort()).toEqual(['asset', 'kind', 'ref']);
  });
});

describe('POST /api/annotations — idempotence', () => {
  const row = {
    asset: 'meadow.example',
    kind: 'deploy',
    at: '2026-07-12T18:04:00.000Z',
    ref: 'a1b2c3d',
    note: 'July SEO batch',
  };

  it('returns the existing row for an identical re-post instead of duplicating it', async () => {
    const first = await call(annotationRequest(row, { token: OPERATOR_TOKEN }));
    expect(first.status).toBe(201);
    const created = (await first.json()) as AnnotationBody;

    const second = await call(annotationRequest(row, { token: OPERATOR_TOKEN }));
    expect(second.status).toBe(200);
    const repeat = (await second.json()) as AnnotationBody;
    expect(repeat).toMatchObject({ created: false, duplicate: true });
    expect(repeat.annotation.id).toBe(created.annotation.id);
    expect(await pgCount(`SELECT COUNT(*) AS n FROM noticeos.annotations`)).toBe(1);
  });

  // Identity is (asset, at, kind, ref) — the note is prose about the event, not
  // what makes it a different event.
  it('treats a re-post with a different note as the same event', async () => {
    await call(annotationRequest(row, { token: OPERATOR_TOKEN }));
    const second = await call(
      annotationRequest({ ...row, note: 'reworded' }, { token: OPERATOR_TOKEN }),
    );
    const body = (await second.json()) as AnnotationBody;
    expect(body.duplicate).toBe(true);
    expect(body.annotation.note).toBe('July SEO batch');
    expect(await pgCount(`SELECT COUNT(*) AS n FROM noticeos.annotations`)).toBe(1);
  });

  it('collapses two ref-less events at the same instant, but keeps distinct refs apart', async () => {
    const refless = { asset: 'northwind.example', kind: 'incident', at: '2026-07-12T18:04:00.000Z' };
    await call(annotationRequest(refless, { token: OPERATOR_TOKEN }));
    await call(annotationRequest(refless, { token: OPERATOR_TOKEN }));
    expect(await pgCount(`SELECT COUNT(*) AS n FROM noticeos.annotations`)).toBe(1);

    await call(annotationRequest({ ...refless, ref: 'inc-9' }, { token: OPERATOR_TOKEN }));
    expect(await pgCount(`SELECT COUNT(*) AS n FROM noticeos.annotations`)).toBe(2);
  });

  // Postgres runs two writers side by side: the read and the insert hold the
  // event's identity, so posts of one event at once are one row and one answer.
  it('stores one row for one event posted several times at once', async () => {
    const posts = await Promise.all(
      Array.from({ length: 6 }, () => writeAnnotation(env, row as CreateAnnotationInput)),
    );
    const ids = posts.map((post) => (post.ok ? post.annotation.id : null));
    expect(new Set(ids)).toEqual(new Set([ids[0]]));
    expect(posts.filter((post) => post.ok && post.created)).toHaveLength(1);
    expect(await pgCount(`SELECT COUNT(*) AS n FROM noticeos.annotations`)).toBe(1);
  });

  it('refuses a stage move that no status change made', async () => {
    const res = await call(annotationRequest({ asset: 'meadow.example', kind: 'config', ref: 'lifecycle:live>retired' }, { token: OPERATOR_TOKEN }));
    expect(res.status).toBe(422);
    expect(((await res.json()) as { issues: { path: string; code: string }[] }).issues).toMatchObject([{ path: 'ref', code: 'reserved' }]);
    expect(await pgCount(`SELECT COUNT(*) AS n FROM noticeos.annotations`)).toBe(0);
  });

  it('keeps two different kinds at the same instant as separate rows', async () => {
    await call(annotationRequest(row, { token: OPERATOR_TOKEN }));
    const other = await call(
      annotationRequest({ ...row, kind: 'config' }, { token: OPERATOR_TOKEN }),
    );
    expect(other.status).toBe(201);
    expect(await pgCount(`SELECT COUNT(*) AS n FROM noticeos.annotations`)).toBe(2);
  });
});

// The Control Tower's lane. It cannot hold the operator bearer the HTTP route
// demands (it is served unauthenticated on the LAN), so it writes through the
// private Service Binding, where the binding itself is the capability. Same
// writer, same rules — these cases pin that.
describe('createAnnotation() RPC', () => {
  // The real WorkerEntrypoint over the real test store, constructed the way the
  // runtime constructs it for a Service Binding call. It is not reached through
  // a stub: this pool version's `SELF` is fetch-only and cannot carry RPC. What
  // that leaves untested here is the serialization hop, which the plain-data
  // contract (packages/contract/src/create-annotation.ts) is chosen to survive.
  const ingest = new IngestWorker(createExecutionContext(), env);

  it('writes the row a caller with the binding asks for (created)', async () => {
    const result = await ingest.createAnnotation({
      asset: 'meadow.example',
      kind: 'deploy',
      at: '2026-07-12T18:04:00.000Z',
      ref: 'a1b2c3d',
      note: 'July SEO batch — 240 recipe titles',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected a written annotation');
    expect(result.created).toBe(true);
    expect(result.annotation).toMatchObject({
      asset: 'meadow.example',
      at: '2026-07-12T18:04:00.000Z',
      kind: 'deploy',
      ref: 'a1b2c3d',
      note: 'July SEO batch — 240 recipe titles',
    });
    expect(result.annotation.id).toBeGreaterThan(0);
    expect(await pgCount(`SELECT COUNT(*) AS n FROM noticeos.annotations`)).toBe(1);
  });

  it('defaults `at` to now and leaves an omitted ref null', async () => {
    const before = Date.now();
    const result = await ingest.createAnnotation({ asset: 'northwind.example', kind: 'config' });
    if (!result.ok) throw new Error('expected a written annotation');
    const at = Date.parse(result.annotation.at);
    expect(at).toBeGreaterThanOrEqual(before - 1000);
    expect(at).toBeLessThanOrEqual(Date.now() + 1000);
    expect(result.annotation.ref).toBeNull();
  });

  it('reports a rejected field as a result, not an exception', async () => {
    // The Tower forwards what the browser typed, so an RPC argument is as
    // untrusted as an HTTP body and is validated the same way — the cast is
    // how a caller with a bad `kind` reaches the method at all.
    const result = await ingest.createAnnotation({
      asset: 'meadow.example',
      kind: 'refactor',
      note: 'x'.repeat(1001),
    } as unknown as CreateAnnotationInput);

    expect(result).toMatchObject({ ok: false, error: 'validation' });
    if (result.ok || result.error !== 'validation') throw new Error('expected validation');
    expect(result.issues.map((issue) => issue.path).sort()).toEqual(['kind', 'note']);
    expect(result.issues[0]).toMatchObject({ path: 'kind', code: 'invalid_value' });
    expect(await pgCount(`SELECT COUNT(*) AS n FROM noticeos.annotations`)).toBe(0);
  });

  it('rejects a future `at` and an unknown asset without writing', async () => {
    const future = await ingest.createAnnotation({
      asset: 'meadow.example',
      kind: 'deploy',
      at: new Date(Date.now() + 86_400_000).toISOString(),
    });
    if (future.ok || future.error !== 'validation') throw new Error('expected validation');
    expect(future.issues[0]?.path).toBe('at');

    const ghost = await ingest.createAnnotation({ asset: 'ghost.site', kind: 'deploy' });
    expect(ghost).toMatchObject({ ok: false, error: 'unknown_asset', asset: 'ghost.site' });
    expect(await pgCount(`SELECT COUNT(*) AS n FROM noticeos.annotations`)).toBe(0);
  });

  it('returns the existing row for a re-post instead of duplicating it', async () => {
    const input = {
      asset: 'meadow.example',
      kind: 'deploy',
      at: '2026-07-12T18:04:00.000Z',
      ref: 'a1b2c3d',
      note: 'July SEO batch',
    } as const;

    const first = await ingest.createAnnotation(input);
    if (!first.ok) throw new Error('expected a written annotation');
    expect(first.created).toBe(true);

    // A double-submitted composer, and then the same event reworded.
    const second = await ingest.createAnnotation(input);
    if (!second.ok) throw new Error('expected the existing annotation');
    expect(second.created).toBe(false);
    expect(second.annotation.id).toBe(first.annotation.id);

    const reworded = await ingest.createAnnotation({ ...input, note: 'reworded' });
    if (!reworded.ok) throw new Error('expected the existing annotation');
    expect(reworded.created).toBe(false);
    expect(reworded.annotation.note).toBe('July SEO batch');
    expect(await pgCount(`SELECT COUNT(*) AS n FROM noticeos.annotations`)).toBe(1);
  });

  // The point of the collapse: one table, one writer, one identity. An event
  // recorded from the Tower and the same event re-posted by an operator script
  // are the same row, not two.
  it('shares its identity rule with the operator HTTP lane', async () => {
    const written = await ingest.createAnnotation({
      asset: 'meadow.example',
      kind: 'incident',
      at: '2026-07-20T08:00:00.000Z',
    });
    if (!written.ok) throw new Error('expected a written annotation');

    const res = await call(
      annotationRequest(
        { asset: 'meadow.example', kind: 'incident', at: '2026-07-20T08:00:00.000Z' },
        { token: OPERATOR_TOKEN },
      ),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as AnnotationBody;
    expect(body).toMatchObject({ created: false, duplicate: true });
    expect(body.annotation.id).toBe(written.annotation.id);
    expect(await pgCount(`SELECT COUNT(*) AS n FROM noticeos.annotations`)).toBe(1);
  });
});

// A deploy that names a task filed from a page or a query opens that task's
// outcome check. What the task was filed about comes from the newest task
// snapshot, which is all ingest knows of a task.
describe('a deploy that names a task', () => {
  // Counted back from the clock: an old deploy opens nothing.
  const daysAgo = (days: number) => `${new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10)}T18:04:00.000Z`;
  const dayBefore = (at: string, days = 1) => new Date(Date.parse(at) - days * 86_400_000).toISOString().slice(0, 10);
  const DEPLOYED_AT = daysAgo(12);
  const COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9001122334';
  const PAGE = 'https://meadow.example/meal-plans';
  const pageTask: BeadsHandoffInput = { kind: 'page', key: PAGE, beadId: 'md-w1n.2', status: 'open', closedAt: null };

  async function snapshot(handoffs: Record<string, BeadsHandoffInput[]>): Promise<void> {
    const result = await writeTaskSnapshot(env, {
      projects: Object.entries(handoffs).map(([asset, tasks]) => ({
        asset, prefix: asset === 'meadow.example' ? 'md' : 'nw', ok: true, error: null,
        counts: { open: 1, highPriority: 0, ready: 1, inProgress: 0, blocked: 0, closedRecent: 0 },
        priorities: [0, 1, 0, 0, 0], ready: [], inProgress: [], recentlyClosed: [], handoffs: tasks,
      })),
    });
    expect(result.ok).toBe(true);
  }

  const deploy = (overrides: Record<string, unknown> = {}) => ({
    asset: 'meadow.example', kind: 'deploy', at: DEPLOYED_AT, ref: 'md-w1n.2', note: `Meal plan titles, commit ${COMMIT}`, ...overrides,
  });

  async function record(overrides: Record<string, unknown> = {}): Promise<AnnotationBody> {
    const res = await call(annotationRequest(deploy(overrides), { token: OPERATOR_TOKEN }));
    expect([200, 201]).toContain(res.status);
    return (await res.json()) as AnnotationBody;
  }

  /** The checks that count: every one but those replaced before a reading. */
  const checks = () => pgRows<Record<string, unknown>>(
    `SELECT window_id, asset_id, ref_kind, ref, metric_integration, metric, scope::text AS scope, baseline_start, baseline_end,
            check_offsets, thresholds::text AS thresholds, note, readback_bead, status
       FROM noticeos.watch_windows w WHERE NOT ${replacedCheckSql('w')} ORDER BY created_at, window_id`,
  );
  const replaced = () => pgCount(`SELECT COUNT(*) AS n FROM noticeos.watch_windows w WHERE ${replacedCheckSql('w')}`);

  it("opens one check on the page's Search Console clicks, linked to the task, the event and the commit", async () => {
    await snapshot({ 'meadow.example': [pageTask] });
    const { annotation } = await record();
    const stored = await checks();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      asset_id: 'meadow.example', ref_kind: 'annotation', ref: String(annotation.id),
      metric_integration: 'gsc', metric: 'clicks', baseline_start: dayBefore(DEPLOYED_AT, 28), baseline_end: dayBefore(DEPLOYED_AT),
      check_offsets: [7, 14, 28], readback_bead: 'md-w1n.2', status: 'open',
    });
    expect(JSON.parse(String(stored[0]!.scope))).toEqual({ page: PAGE });
    expect(JSON.parse(String(stored[0]!.thresholds))).toEqual({
      ship: { direction: 'up', min_delta_pct: 10 }, kill: { direction: 'down', min_delta_pct: 10 },
    });
    expect(stored[0]!.note).toContain(COMMIT);
  });

  it('reads the task from a Refs line when the event names its commit, and keeps that commit', async () => {
    await snapshot({ 'meadow.example': [pageTask] });
    const { annotation } = await record({ ref: COMMIT, note: 'Meal plan titles\nRefs: md-w1n.2' });
    const [check] = await checks();
    expect(check).toMatchObject({ ref: String(annotation.id), readback_bead: 'md-w1n.2' });
    expect(check!.note).toContain(COMMIT);
  });

  it.each([
    ['a note naming two tasks', { ref: COMMIT, note: 'Refs: md-w1n.2, md-w1n.3' }],
    ['a change that is not a deploy', { kind: 'config' }],
    ['a deploy that names no task', { ref: COMMIT, note: 'Meal plan titles' }],
  ])('opens nothing for %s', async (_name, overrides) => {
    await snapshot({ 'meadow.example': [pageTask, { ...pageTask, key: 'https://meadow.example/recipes', beadId: 'md-w1n.3' }] });
    await record(overrides);
    expect(await checks()).toEqual([]);
    expect(await pgCount(`SELECT COUNT(*) AS n FROM noticeos.annotations`)).toBe(1);
  });

  it('opens a check for each of two tasks about the same search', async () => {
    const about: BeadsHandoffInput = { ...pageTask, kind: 'query', key: 'quick dinner', rule: 'dataforseo-ranking-loss' };
    await snapshot({ 'meadow.example': [about, { ...about, beadId: 'md-w1n.3', rule: 'dataforseo-ranking-opportunity' }] });
    await record({ ref: COMMIT, note: 'Refs: md-w1n.2' });
    await record({ at: daysAgo(4), ref: COMMIT, note: 'Refs: md-w1n.3' });
    const opened = await checks();
    expect(opened.map((check) => check.readback_bead).sort()).toEqual(['md-w1n.2', 'md-w1n.3']);
    expect(opened.map((check) => JSON.parse(String(check.scope)))).toEqual([{ query: 'quick dinner' }, { query: 'quick dinner' }]);
  });

  it('opens no second check for later deploys of the same task', async () => {
    await snapshot({ 'meadow.example': [pageTask] });
    const first = await record();
    await record({ at: daysAgo(9) });
    await record({ at: daysAgo(4), ref: COMMIT, note: 'Refs: md-w1n.2' });
    await record();
    expect(await pgCount(`SELECT COUNT(*) AS n FROM noticeos.annotations`)).toBe(3);
    const stored = await checks();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ ref: String(first.annotation.id), baseline_end: dayBefore(DEPLOYED_AT) });
  });

  it('measures from the first deploy when only a later one opens the check', async () => {
    const first = await record({ ref: COMMIT, note: 'Meal plan titles\nRefs: md-w1n.2' });
    expect(await checks()).toEqual([]);
    await snapshot({ 'meadow.example': [pageTask] });
    await record({ at: daysAgo(2), note: 'Shorter titles' });
    const stored = await checks();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      ref: String(first.annotation.id), readback_bead: 'md-w1n.2',
      baseline_start: dayBefore(DEPLOYED_AT, 28), baseline_end: dayBefore(DEPLOYED_AT),
    });
    expect(stored[0]!.note).toContain('Meal plan titles');
    expect(stored[0]!.note).toContain(COMMIT);
  });

  it('measures from a first deploy that names other tasks too', async () => {
    await snapshot({ 'meadow.example': [pageTask] });
    const first = await record({ ref: COMMIT, note: 'Titles and hours\nRefs: md-w1n.2, md-7' });
    expect(await checks()).toEqual([]);
    await record({ at: daysAgo(3) });
    const stored = await checks();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      ref: String(first.annotation.id), readback_bead: 'md-w1n.2', baseline_end: dayBefore(DEPLOYED_AT),
    });
  });

  it('opens nothing when the first deploy is more than 28 days old, sent again or followed by a new one', async () => {
    await snapshot({ 'meadow.example': [pageTask] });
    const old = { at: daysAgo(30) };
    expect((await record(old)).created).toBe(true);
    expect((await record(old)).duplicate).toBe(true);
    await record({ at: daysAgo(1) });
    expect(await pgCount(`SELECT COUNT(*) AS n FROM noticeos.annotations`)).toBe(2);
    expect(await checks()).toEqual([]);
  });

  it('opens the check of a deploy recorded within 28 days', async () => {
    await snapshot({ 'meadow.example': [pageTask] });
    await record({ at: daysAgo(26) });
    expect(await checks()).toHaveLength(1);
  });

  it.each([
    ['the Refs line when the ref is a release name', { ref: 'release-42', note: 'Titles\nRefs: md-w1n.2' }],
    ["the ref when the Refs line names another project's task", { ref: 'md-w1n.2', note: 'Titles\nRefs: nw-4kq' }],
  ])('takes the task from %s', async (_name, overrides) => {
    await snapshot({ 'meadow.example': [pageTask] });
    const { annotation } = await record(overrides);
    const stored = await checks();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ ref: String(annotation.id), readback_bead: 'md-w1n.2' });
  });

  it('keeps the page of the first deploy when the task is filed about another page later', async () => {
    await snapshot({ 'meadow.example': [pageTask] });
    await record();
    await snapshot({ 'meadow.example': [{ ...pageTask, key: 'https://meadow.example/recipes' }] });
    await record({ at: daysAgo(9) });
    const stored = await checks();
    expect(stored).toHaveLength(1);
    expect(JSON.parse(String(stored[0]!.scope))).toEqual({ page: PAGE });
  });

  // Each writer's read, decision and insert hold the task, so two deploys of it
  // recorded at once on separate connections still open one check.
  it('opens one check when several deploys of one task are recorded at once', async () => {
    await snapshot({ 'meadow.example': [pageTask] });
    const results = await Promise.all(Array.from({ length: 6 }, (_, index) =>
      recordAnnotation(env, deploy({ at: daysAgo(12 - index) }) as CreateAnnotationInput)));
    expect(results.every((result) => result.ok && result.created)).toBe(true);
    expect(await pgCount(`SELECT COUNT(*) AS n FROM noticeos.annotations`)).toBe(6);
    const stored = await checks();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ status: 'open', baseline_end: dayBefore(daysAgo(12)) });
  });

  describe('when an earlier deploy is recorded after the check has opened', () => {
    beforeEach(() => snapshot({ 'meadow.example': [pageTask] }));
    const recordAll = async (days: number[]) => { for (const day of days) await record({ at: daysAgo(day) }); };

    it.each([
      ['oldest first', [20, 9, 3], 0],
      ['newest first', [3, 9, 20], 2],
      ['mixed', [9, 20, 3], 1],
    ])('ends with one check, from the first deploy, for deploys recorded %s', async (_name, days, closed) => {
      await recordAll(days);
      const [first] = await pgRows<{ n: number }>(`SELECT annotation_number::int AS n FROM noticeos.annotations ORDER BY at LIMIT 1`);
      const stored = await checks();
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({
        status: 'open', ref: String(first!.n), readback_bead: 'md-w1n.2',
        baseline_start: dayBefore(daysAgo(20), 28), baseline_end: dayBefore(daysAgo(20)),
      });
      expect(JSON.parse(String(stored[0]!.scope))).toEqual({ page: PAGE });
      expect(await replaced()).toBe(closed);
      // A replaced check is no result: nothing goes to the task and no alert opens.
      expect(await readPendingWatchReadbacks(env)).toEqual([]);
      expect(await pgCount(`SELECT COUNT(*) AS n FROM noticeos.flags`)).toBe(0);
    });

    it.each([['oldest first', [40, 20, 9, 3]], ['newest first', [3, 9, 20, 40]]])(
      'ends with none when the first deploy is more than 28 days old, for deploys recorded %s', async (_name, days) => {
        await recordAll(days);
        expect(await checks()).toEqual([]);
        await record({ at: daysAgo(1) });
        expect(await checks()).toEqual([]);
      });

    it('starts from an earlier deploy that names several tasks', async () => {
      await recordAll([3]);
      const { annotation } = await record({ at: daysAgo(12), ref: COMMIT, note: 'Titles\nRefs: md-7, md-w1n.2' });
      const stored = await checks();
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({ ref: String(annotation.id), baseline_end: dayBefore(daysAgo(12)) });
    });

    it("keeps the check's page when the task has left the snapshot", async () => {
      await recordAll([3]);
      await snapshot({ 'meadow.example': [] });
      await recordAll([12]);
      const stored = await checks();
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({ baseline_end: dayBefore(daysAgo(12)) });
      expect(JSON.parse(String(stored[0]!.scope))).toEqual({ page: PAGE });
    });

    it('keeps the check when the earlier deploy is of the same day', async () => {
      await recordAll([3]);
      const [before] = await checks();
      await record({ at: daysAgo(3).replace('T18:04', 'T09:00') });
      expect(await checks()).toEqual([before]);
      expect(await replaced()).toBe(0);
    });

    it('leaves a check that has a reading as it is', async () => {
      await recordAll([3]);
      const [before] = await checks();
      await env.STORE.write((tx) => tx.execute(
        `INSERT INTO noticeos.watch_window_readings (workspace_id, window_id, offset_days, check_date, checked_at, final, pre_change_days)
         VALUES ($1::uuid, $2, 7, current_date, now(), false, 0)`, [tx.workspaceId, String(before!.window_id)]));
      await recordAll([12, 40]);
      expect(await checks()).toEqual([before]);
    });

    it('leaves a check a person registered for the deploy as it is', async () => {
      await snapshot({ 'meadow.example': [] });
      const { annotation } = await record({ at: daysAgo(3) });
      const byHand = await writeWatchWindow(env, {
        asset: 'meadow.example', ref_kind: 'annotation', ref: String(annotation.id), metric_integration: 'gsc', metric: 'clicks',
        baseline_start: dayBefore(daysAgo(3), 28), baseline_end: dayBefore(daysAgo(3)), check_offsets: [7, 14, 28],
        scope: { page: PAGE }, readback_bead: 'md-w1n.2',
      });
      expect(byHand.ok && byHand.created).toBe(true);
      await snapshot({ 'meadow.example': [pageTask] });
      const before = await checks();
      await recordAll([12, 40]);
      expect(await checks()).toEqual(before);
    });

    it('lets a person register the comparison a replaced check had', async () => {
      const { annotation } = await record({ at: daysAgo(3) });
      await recordAll([40]);
      const byHand = await writeWatchWindow(env, {
        asset: 'meadow.example', ref_kind: 'annotation', ref: String(annotation.id), metric_integration: 'gsc', metric: 'clicks',
        baseline_start: dayBefore(daysAgo(3), 28), baseline_end: dayBefore(daysAgo(3)), check_offsets: [28], scope: { page: PAGE },
      });
      expect(byHand.ok && byHand.created).toBe(true);
    });
  });

  it('opens no second check once the closed result has moved to a new review task', async () => {
    await snapshot({ 'meadow.example': [pageTask] });
    await record({ ref: COMMIT, note: 'Meal plan titles\nRefs: md-w1n.2' });
    await env.STORE.write((tx) => tx.execute(
      `UPDATE noticeos.watch_windows SET status = 'closed', outcome = 'inconclusive', closed_at = now(), readback_bead = 'md-review'`,
    ));
    await record({ at: daysAgo(9) });
    expect(await checks()).toHaveLength(1);
  });

  it("leaves a check somebody already registered for the task as the task's check", async () => {
    await snapshot({ 'meadow.example': [pageTask] });
    const byHand = await writeWatchWindow(env, {
      asset: 'meadow.example', ref_kind: 'manual', ref: 'md-w1n.2', metric_integration: 'ga4', metric: 'sessions',
      baseline_start: '2026-06-14', baseline_end: '2026-07-11', check_offsets: [28],
    } satisfies CreateWatchWindowInput);
    expect(byHand.ok).toBe(true);
    await record();
    expect(await checks()).toHaveLength(1);
  });

  it.each([
    ["another asset's task", { 'northwind.example': [pageTask], 'meadow.example': [] }],
    ['a task filed from a finding that names a rule', { 'meadow.example': [{ ...pageTask, kind: 'finding' as const, key: 'page-movers' }] }],
    ['a task filed from an alert', { 'meadow.example': [{ ...pageTask, kind: 'alert' as const, key: '41' }] }],
    ['a page finding whose key is no address', { 'meadow.example': [{ ...pageTask, key: 'meal plans' }] }],
    ['a task the snapshot does not hold', { 'meadow.example': [] }],
  ])('records the event and opens nothing for %s', async (_name, handoffs) => {
    await snapshot(handoffs);
    expect((await record()).created).toBe(true);
    expect(await checks()).toEqual([]);
  });

  it('records the event and opens nothing before any task snapshot', async () => {
    expect((await record()).created).toBe(true);
    expect(await checks()).toEqual([]);
  });

  it('opens the check on a replay once the snapshot holds the task', async () => {
    await record();
    await snapshot({ 'meadow.example': [pageTask] });
    expect((await record()).duplicate).toBe(true);
    expect(await checks()).toHaveLength(1);
  });

  it('keeps the event when the registration rules refuse the check', async () => {
    // Longer than a stored scope may be; written straight to the store,
    // because the snapshot writer bounds a key more tightly than that.
    await env.STORE.write((tx) => tx.execute(
      `INSERT INTO noticeos.task_snapshots (workspace_id, captured_at, payload) VALUES ($1::uuid, now(), $2::jsonb)`,
      [tx.workspaceId, JSON.stringify({ projects: [{ asset: 'meadow.example', ok: true,
        handoffs: [{ ...pageTask, key: `/${'x'.repeat(2_000)}` }] }] })],
    ));
    expect((await record()).created).toBe(true);
    expect(await checks()).toEqual([]);
  });

  it('keeps the event when the check cannot be stored, and opens it on a replay', async () => {
    await snapshot({ 'meadow.example': [pageTask] });
    await asOwner('REVOKE INSERT ON noticeos.watch_windows FROM noticeos_app;');
    const restore = () => asOwner('GRANT INSERT ON noticeos.watch_windows TO noticeos_app;');
    onTestFinished(restore);
    expect((await record()).created).toBe(true);
    expect(await pgCount(`SELECT COUNT(*) AS n FROM noticeos.annotations`)).toBe(1);
    expect(await checks()).toEqual([]);
    await restore();
    expect((await record()).duplicate).toBe(true);
    expect(await checks()).toHaveLength(1);
  });

  it('opens nothing for a caller that may not register measurements', async () => {
    await snapshot({ 'meadow.example': [pageTask] });
    const result = await recordAnnotation(env, deploy() as CreateAnnotationInput, Date.now(), null, { mayRegister: false });
    expect(result).toMatchObject({ ok: true, created: true });
    expect(await checks()).toEqual([]);
  });

  it("opens a query's check at the smallest move its own history supports", async () => {
    await snapshot({ 'meadow.example': [{ ...pageTask, kind: 'query', key: 'high protein meal plan' }] });
    // The same clicks every day: no pair of months differed, so the smallest
    // whole percent above that history is 1.
    const today = Date.now();
    for (let back = 70; back >= 1; back -= 1) {
      await archiveQueryDay(new Date(today - back * 86_400_000).toISOString().slice(0, 10), 'high protein meal plan', 12);
    }
    await record({ at: new Date(today).toISOString() });
    const [check] = await checks();
    expect(JSON.parse(String(check!.scope))).toEqual({ query: 'high protein meal plan' });
    expect(check).toMatchObject({ metric_integration: 'gsc', metric: 'clicks' });
    expect(JSON.parse(String(check!.thresholds))).toEqual({
      ship: { direction: 'up', min_delta_pct: 1 }, kill: { direction: 'down', min_delta_pct: 1 },
    });
  });

  it("opens a query's check at the form's starting point without a usable history", async () => {
    await snapshot({ 'meadow.example': [{ ...pageTask, kind: 'query', key: 'high protein meal plan' }] });
    await record();
    const [check] = await checks();
    expect(JSON.parse(String(check!.thresholds))).toMatchObject({ ship: { min_delta_pct: 10 }, kill: { min_delta_pct: 10 } });
  });

  async function archiveQueryDay(date: string, query: string, clicks: number): Promise<void> {
    const envelope = {
      schemaVersion: 1, provider: 'google', integration: 'gsc', report: 'query', asset: 'meadow.example',
      credentialRef: 'test-account', propertyRef: 'sc-domain:meadow.example', reportDate: date,
      collectedAt: `${date}T12:15:00.000Z`, dataState: 'provider-final', providerRows: 1, providerTruncated: false,
      pages: [{
        request: { startDate: date, endDate: date, dimensions: ['query'], dataState: 'final' },
        response: { rows: [{ keys: [query], clicks, impressions: clicks * 10, ctr: 0.1, position: 8 }] },
      }],
    };
    const compressed = await new Response(
      new Blob([JSON.stringify(envelope)]).stream().pipeThrough(new CompressionStream('gzip')),
    ).arrayBuffer();
    const objectKey = `raw/google/gsc/meadow.example/query/${date}/test.json.gz`;
    await env.RAW_SIGNALS.put(objectKey, compressed);
    await storeArchiveRun({
      id: crypto.randomUUID(), asset: 'meadow.example', integration: 'gsc', report: 'query', credential_ref: 'test-account',
      property_ref: 'sc-domain:meadow.example', report_date: date, finished_at: `${date}T12:15:00.000Z`,
      data_state: 'provider-final', provider_rows: 1, request_count: 1, object_key: objectKey,
      content_sha256: 'b'.repeat(64), object_bytes: compressed.byteLength,
    });
  }
});
