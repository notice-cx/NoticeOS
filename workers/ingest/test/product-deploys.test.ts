import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { recordAnnotation } from '../src/deploy-checks.js';
import { recordProductDeploy, recordedWith } from '../src/product-deploys.js';
import { writeWatchWindow } from '../src/routes/watch-windows.js';
import { writeTaskSnapshot, type BeadsHandoffInput } from '../src/task-snapshots.js';
import { ASSET_TOKENS, OPERATOR_TOKEN } from './fixtures.js';
import { call, pgRows, reset } from './helpers.js';

const MEADOW = 'meadow.example';
const KEY = ASSET_TOKENS[MEADOW]!;
const COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9001122334';
const NEXT = 'b2c3d4e5f60718293a4b5c6d7e8f900112233445';
const PAGE = 'https://meadow.example/meal-plans';
const DAY = 86_400_000;

beforeEach(reset);

const post = (body: unknown, token: string | null = KEY, path = '/api/annotations', method = 'POST') =>
  call(new Request(`https://ingest.local${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token === null ? {} : { authorization: `Bearer ${token}` }) },
    ...(method === 'GET' ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  }));
const deploy = (overrides: Record<string, unknown> = {}) => ({ asset: MEADOW, kind: 'deploy', ref: COMMIT, note: 'Meal plan titles', ...overrides });
const events = () => pgRows<{ asset_id: string; kind: string; ref: string; note: string }>(
  'SELECT asset_id, kind, ref, note FROM noticeos.annotations ORDER BY annotation_number');
const checks = () => pgRows<{ window_id: string; asset_id: string; readback_bead: string; status: string; note: string; baseline_end: string }>(
  'SELECT window_id, asset_id, readback_bead, status, note, baseline_end::text AS baseline_end FROM noticeos.watch_windows ORDER BY created_at, window_id');

/** The newest reading of each product's task list, with its findings that became tasks. */
async function tasks(handoffs: Record<string, string[]>): Promise<void> {
  const result = await writeTaskSnapshot(env, {
    projects: Object.entries(handoffs).map(([asset, ids]) => ({
      asset, prefix: asset === MEADOW ? 'md' : 'nw', ok: true, error: null,
      counts: { open: 1, highPriority: 0, ready: 1, inProgress: 0, blocked: 0, closedRecent: 0 },
      priorities: [0, 1, 0, 0, 0], ready: [], inProgress: [], recentlyClosed: [],
      handoffs: ids.map((beadId): BeadsHandoffInput => ({ kind: 'page', key: PAGE, beadId, status: 'open', closedAt: null })),
    })),
  });
  expect(result.ok).toBe(true);
}

describe("POST /api/annotations with a product's own key", () => {
  it('records a deploy of the product the key belongs to, and says whose key it was', async () => {
    const res = await post(deploy());
    expect(res.status).toBe(201);
    // Nothing of the stored event comes back: the key reads nothing.
    expect(await res.json()).toEqual({ created: true, duplicate: false, check: 'no_task' });
    expect(await events()).toEqual([{ asset_id: MEADOW, kind: 'deploy', ref: COMMIT, note: `Meal plan titles\n${recordedWith(MEADOW)}` }]);
  });

  it('refuses a request that names another product, whether or not that product exists', async () => {
    const answers = [];
    for (const asset of ['northwind.example', 'acorn.example', 'ghost.example', '__proto__', '', 7, null]) {
      const res = await post(deploy({ asset }));
      answers.push(res.status);
    }
    expect(new Set(answers)).toEqual(new Set([401]));
    const [known, unknown] = await Promise.all(['northwind.example', 'ghost.example'].map(async (asset) => (await post(deploy({ asset }))).text()));
    expect(known).toBe(unknown);
    expect(await events()).toEqual([]);
  });

  it('refuses a missing, wrong or unreadable request', async () => {
    expect((await post(deploy(), null)).status).toBe(401);
    expect((await post(deploy(), 'nope')).status).toBe(401);
    expect((await post('not json')).status).toBe(401);
    expect((await post(deploy({ note: 'x'.repeat(20_000) }))).status).toBe(401);
    expect(await events()).toEqual([]);
  });

  it.each(['config', 'incident', 'model-change', 'autonomy-change', 'external', undefined])('records no %s event', async (kind) => {
    expect((await post(deploy({ kind }))).status).toBe(403);
    expect(await events()).toEqual([]);
  });

  it('neither changes nor removes an event that is there', async () => {
    const operator = await post({ asset: MEADOW, kind: 'deploy', ref: COMMIT, note: 'Recorded by hand' }, OPERATOR_TOKEN);
    expect(operator.status).toBe(201);
    const before = await events();
    const again = await post(deploy({ note: 'Another story' }));
    expect(again.status).toBe(200);
    expect(await again.text()).not.toContain('by hand');
    for (const method of ['PUT', 'PATCH', 'DELETE', 'GET']) expect((await post(deploy(), KEY, '/api/annotations', method)).status).toBe(404);
    expect(await events()).toEqual(before);
  });

  it.each([
    ['POST', '/api/anomaly-refresh'], ['POST', '/api/ga4-comparison-refresh'], ['POST', '/api/revenue'],
    ['POST', '/api/reclamation-targets'], ['GET', '/api/reclamation-targets'], ['POST', '/api/watch-windows'],
    ['GET', '/api/watch-readbacks'], ['POST', '/api/watch-readbacks'], ['POST', '/api/credentials/rotate-key'],
    ['POST', '/api/task-snapshot'], ['POST', '/api/job-runs'], ['GET', '/api/job-runs'], ['POST', '/api/insight-snapshot'],
    ['POST', '/api/asset-state'], ['GET', `/api/asset-state?asset=${MEADOW}`], ['POST', '/api/signal-collect'],
    ['POST', '/api/bing-ai-export'], ['POST', '/api/research-log/lookup'], ['POST', '/api/research-log'],
    ['GET', '/api/provider-spend'], ['GET', '/api/serp-panel-landings'], ['GET', '/api/panel-source'],
    ['GET', '/api/signal-archives'], ['GET', '/api/panel-object'], ['GET', '/api/os-asset'],
    ['POST', '/api/erased-files'], ['GET', '/api/capacity'], ['GET', '/api/config-documents'],
    ['POST', '/api/task-service'], ['POST', '/api/task-service/app'], ['POST', '/api/legacy-archives'],
  ])('still refuses the key at %s %s', async (method, path) => {
    expect([401, 403]).toContain((await post(deploy(), KEY, path, method)).status);
  });
});

describe('what a product may write', () => {
  it.each([
    ['no commit', { ref: undefined }, 'ref'],
    ['a version instead of a commit', { ref: 'v1.4.0' }, 'ref'],
    ['a commit longer than one', { ref: `${COMMIT}0` }, 'ref'],
    ['a short commit, a second name for the same release', { ref: COMMIT.slice(0, 12) }, 'ref'],
    ['a note past the limit', { note: 'x'.repeat(1_000) }, 'note'],
    ['a note with control characters', { note: 'Titles\u0000' }, 'note'],
    ['a note that turns the text around', { note: 'Titles \u202egnp.exe' }, 'note'],
    ['a note with a left-to-right mark', { note: 'Titles\u200e' }, 'note'],
    ['a note with a right-to-left mark', { note: 'Titles\u200f' }, 'note'],
    ['a note with an Arabic letter mark', { note: 'Titles\u061c' }, 'note'],
    ['a note that poses as an imported release', { note: 'noticeos-release-v1:{}' }, 'note'],
    ['a date in the future', { at: new Date(Date.now() + DAY).toISOString() }, 'at'],
    ['a date in the past', { at: new Date(Date.now() - DAY).toISOString() }, 'at'],
  ])('refuses %s', async (_name, overrides, field) => {
    const res = await post(deploy(overrides));
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: 'validation', issues: [{ path: field }] });
    expect(await events()).toEqual([]);
  });

  it('keeps markup as the text it is', async () => {
    const note = '<img src=x onerror=alert(1)> **titles**';
    await post(deploy({ note }));
    expect((await events())[0]!.note).toBe(`${note}\n${recordedWith(MEADOW)}`);
  });
});

describe('one record for one release', () => {
  it('stores a release sent twice once, however much later the second arrives', async () => {
    const now = Date.now();
    expect(await recordProductDeploy(env, MEADOW, deploy(), now - DAY)).toMatchObject({ ok: true, created: true });
    const res = await post(deploy());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ created: false, duplicate: true });
    expect(await events()).toHaveLength(1);
  });

  it('stores a release sent several times at once, once', async () => {
    const answers = await Promise.all(Array.from({ length: 5 }, () => post(deploy())));
    expect(answers.map((res) => res.status).sort()).toEqual([200, 200, 200, 200, 201]);
    expect(await events()).toHaveLength(1);
  });

  it('records going back to an older commit as a deploy of its own', async () => {
    const now = Date.now();
    for (const [index, ref] of [COMMIT, NEXT, COMMIT].entries()) {
      expect(await recordProductDeploy(env, MEADOW, deploy({ ref }), now - DAY + index * 60_000)).toMatchObject({ created: true });
    }
    expect((await events()).map((event) => event.ref)).toEqual([COMMIT, NEXT, COMMIT]);
  });

  it('counts an imported release without a deployment time as one in between, and never as the deploy itself', async () => {
    const now = Date.now();
    const daysAgo = (days: number) => new Date(now - days * DAY).toISOString();
    const imported = (commit: string, sequence: number, days: number, deployed: boolean) => ({ source: 'releases.jsonl', sequence,
      id: String(sequence).repeat(64), commit, recordedAt: daysAgo(days), ...(deployed ? { deployedAt: daysAgo(days) } : {}), supersedes: [] });
    const bring = async (...releases: unknown[]) => expect((await post(
      { version: 1, asset: MEADOW, reports: [], releases }, KEY, '/api/codebase-history?apply=true')).status).toBe(201);
    const send = async (ref: string, days: number) => {
      const result = await recordProductDeploy(env, MEADOW, deploy({ ref }), now - days * DAY);
      return result.ok && result.created;
    };
    await bring(imported(COMMIT, 1, 20, true));
    expect(await send(COMMIT, 19)).toBe(false);
    await bring(imported(NEXT, 2, 12, false));
    expect(await send(COMMIT, 10)).toBe(true);
    expect(await send(COMMIT, 9)).toBe(false);
    await bring(imported(NEXT, 3, 8, false));
    expect(await send(NEXT, 7)).toBe(true);
    expect(await send(NEXT, 6)).toBe(false);
    expect((await events()).map(({ kind, ref }) => [kind, ref])).toEqual([
      ['deploy', COMMIT], ['external', NEXT], ['deploy', COMMIT], ['external', NEXT], ['deploy', NEXT],
    ]);
  });
});

describe('the outcome check of the task a product names', () => {
  const refs = (list: string) => ({ note: `Meal plan titles\nRefs: ${list}` });
  const answer = async (overrides: Record<string, unknown>) => (await post(deploy(overrides))).json();

  it('opens the check, titled with what shipped, and says so', async () => {
    await tasks({ [MEADOW]: ['md-w1n.2'] });
    expect(await answer(refs('md-w1n.2'))).toEqual({ created: true, duplicate: false, check: 'opened' });
    expect(await checks()).toMatchObject([{ asset_id: MEADOW, readback_bead: 'md-w1n.2', status: 'open', note: `Meal plan titles · Commit ${COMMIT}` }]);
    expect(await answer(refs('md-w1n.2'))).toEqual({ created: false, duplicate: true, check: 'exists' });
    expect(await checks()).toHaveLength(1);
  });

  it("gives one answer for another product's task, an unknown task and a task with no finding", async () => {
    await tasks({ [MEADOW]: ['md-w1n.2'], 'northwind.example': ['nw-7gd'] });
    const answers = [];
    for (const [index, task] of ['nw-7gd', 'nw-none', 'md-none'].entries()) {
      const res = await post(deploy({ ref: `${index}${COMMIT.slice(1)}`, ...refs(task) }));
      answers.push([res.status, await res.text()]);
    }
    expect(new Set(answers.map((entry) => JSON.stringify(entry))).size).toBe(1);
    expect(JSON.parse(String(answers[0]![1]))).toEqual({ created: true, duplicate: false, check: 'no_finding' });
    expect(await events()).toHaveLength(3);
    expect(await checks()).toEqual([]);
  });

  it('opens none for several tasks, and says so', async () => {
    await tasks({ [MEADOW]: ['md-w1n.2', 'md-w1n.3'] });
    expect(await answer(refs('md-w1n.2, md-w1n.3'))).toMatchObject({ created: true, check: 'several_tasks' });
    expect(await checks()).toEqual([]);
  });

  it('opens none for a first deploy past the age a check opens for, and says so', async () => {
    // It shipped before the task list was read, so nothing opened then.
    await recordProductDeploy(env, MEADOW, deploy(refs('md-w1n.2')), Date.now() - 60 * DAY);
    await tasks({ [MEADOW]: ['md-w1n.2'] });
    expect(await answer({ ref: NEXT, ...refs('md-w1n.2') })).toMatchObject({ created: true, check: 'too_old' });
    expect(await checks()).toEqual([]);
  });

  it.each([5, 60, 95])("cannot get the operator's check closed with a deploy dated %i days ago", async (days) => {
    await tasks({ [MEADOW]: ['md-w1n.2'] });
    const operator = (ref: string) => post(deploy({ ref, ...refs('md-w1n.2') }), OPERATOR_TOKEN);
    expect(await (await operator(COMMIT)).json()).toMatchObject({ check: 'opened' });
    const before = await checks();
    expect((await post(deploy({ ref: NEXT, ...refs('md-w1n.2'), at: new Date(Date.now() - days * DAY).toISOString() }))).status).toBe(422);
    // The task's next deploy looks for its first one, whoever recorded that.
    expect(await (await operator(NEXT)).json()).toMatchObject({ created: true, check: 'exists' });
    expect(await checks()).toEqual(before);
    expect(before).toMatchObject([{ status: 'open' }]);
  });

  it.each([5, 60])("cannot get the operator's check moved or closed with an imported release from %i days ago", async (days) => {
    await tasks({ [MEADOW]: ['md-w1n.2'] });
    const operator = (ref: string) => post(deploy({ ref, ...refs('md-w1n.2') }), OPERATOR_TOKEN);
    await operator(COMMIT);
    const before = await checks();
    const at = new Date(Date.now() - days * DAY).toISOString();
    const release = { source: 'releases.jsonl', sequence: 0, id: 'c'.repeat(64), commit: 'c'.repeat(40), recordedAt: at, deployedAt: at,
      branch: 'Refs: md-w1n.2 x', supersedes: [] };
    expect((await post({ version: 1, asset: MEADOW, reports: [], releases: [release] }, KEY, '/api/codebase-history?apply=true')).status).toBe(201);
    expect(await events()).toHaveLength(2);
    expect(await (await operator(NEXT)).json()).toMatchObject({ created: true, check: 'exists' });
    expect(await checks()).toEqual(before);
    expect(before).toMatchObject([{ status: 'open' }]);
  });

  it.each([[5, ['closed', 'open']], [60, ['closed']]])('leaves a check that is there as it is, also when a deploy from %i days ago calls for another start', async (days, moved) => {
    await tasks({ [MEADOW]: ['md-w1n.2'] });
    await post(deploy(refs('md-w1n.2')));
    const before = await checks();
    // Somebody who may write the timeline but not register checks adds the earlier deploy.
    const at = new Date(Date.now() - days * DAY).toISOString();
    await recordAnnotation(env, { asset: MEADOW, kind: 'deploy', ref: 'md-w1n.2', at }, Date.now(), null, { mayRegister: false });
    expect(await answer({ ref: NEXT, ...refs('md-w1n.2') })).toMatchObject({ created: true, check: 'exists' });
    expect(await checks()).toEqual(before);
    // The operator's next deploy does move the start.
    await recordAnnotation(env, { asset: MEADOW, kind: 'deploy', ref: 'md-w1n.2' });
    expect((await checks()).map((check) => check.status)).toEqual(moved);
  });

  it('leaves a check that opened while the deploy was being read as it is', async () => {
    await tasks({ [MEADOW]: ['md-w1n.2'] });
    await post(deploy(refs('md-w1n.2')));
    const before = await checks();
    const day = (offset: number) => new Date(Date.now() - offset * DAY).toISOString().slice(0, 10);
    const earlier = {
      asset: MEADOW, ref_kind: 'annotation' as const, ref: '1', metric_integration: 'gsc' as const, metric: 'clicks', scope: { page: PAGE },
      baseline_start: day(33), baseline_end: day(6), check_offsets: [7, 14, 28], readback_bead: 'md-w1n.2',
      thresholds: { ship: { direction: 'up' as const, min_delta_pct: 10 }, kill: { direction: 'down' as const, min_delta_pct: 10 } },
    };
    const write = (mayReplace: boolean) => writeWatchWindow(env, earlier, Date.now(), null, { fromDeploy: true, mayReplace });
    expect(await write(false)).toMatchObject({ ok: true, created: false, watchWindow: { id: before[0]!.window_id } });
    expect(await checks()).toEqual(before);
    expect(await write(true)).toMatchObject({ ok: true, created: true });
  });

  it('says when the release is there already with other tasks, and a deploy by hand then opens the check', async () => {
    await tasks({ [MEADOW]: ['md-w1n.2', 'md-w1n.3'] });
    await post(deploy({ note: 'Meal plan titles\nNo task named' }));
    const before = await events();
    expect(await answer(refs('md-w1n.2'))).toEqual({ created: false, duplicate: true, check: 'other_tasks' });
    expect(await events()).toEqual(before);
    expect(await checks()).toEqual([]);
    expect(await (await post({ asset: MEADOW, kind: 'deploy', ref: 'md-w1n.2' }, OPERATOR_TOKEN)).json()).toMatchObject({ check: 'opened' });

    await post(deploy({ ref: NEXT, ...refs('md-w1n.3') }));
    // The check that is there belongs to md-w1n.3, not to the task sent now.
    expect(await answer({ ref: NEXT, ...refs('md-w1n.2') })).toMatchObject({ created: false, check: 'other_tasks' });
    expect(await answer({ ref: NEXT, ...refs('md-w1n.3') })).toMatchObject({ created: false, check: 'exists' });
  });

  it('answers about the stored release when a repeat names fewer of its tasks, or none', async () => {
    await tasks({ [MEADOW]: ['md-w1n.2'] });
    await post(deploy(refs('md-w1n.2, md-w1n.3')));
    for (const note of ['Meal plan titles\nRefs: md-w1n.3', 'Meal plan titles\nNo task named']) {
      expect(await answer({ note })).toEqual({ created: false, duplicate: true, check: 'several_tasks' });
    }
    expect(await answer(refs('md-w1n.3, md-w1n.4'))).toMatchObject({ created: false, check: 'other_tasks' });
  });
});
