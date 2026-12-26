import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { recordAnnotation } from '../src/deploy-checks.js';
import { recordProductDeploy, recordedWith } from '../src/product-deploys.js';
import { writeTaskSnapshot, type BeadsHandoffInput } from '../src/task-snapshots.js';
import { ASSET_TOKENS, OPERATOR_TOKEN } from './fixtures.js';
import { call, pgCount, pgRows, reset } from './helpers.js';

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
    ['a note past the limit', { note: 'x'.repeat(1_000) }, 'note'],
    ['a note with control characters', { note: 'Titles\u0000' }, 'note'],
    ['a note that turns the text around', { note: 'Titles \u202egnp.exe' }, 'note'],
    ['a note that poses as an imported release', { note: 'noticeos-release-v1:{}' }, 'note'],
    ['a date in the future', { at: new Date(Date.now() + DAY).toISOString() }, 'at'],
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

  it('stores a release sent twice with its own time once', async () => {
    const at = new Date(Date.now() - DAY).toISOString();
    expect((await post(deploy({ at }))).status).toBe(201);
    expect((await post(deploy({ at }))).status).toBe(200);
    expect(await events()).toHaveLength(1);
  });

  it('records going back to an older commit as a deploy of its own', async () => {
    const now = Date.now();
    for (const [index, ref] of [COMMIT, NEXT, COMMIT].entries()) {
      expect(await recordProductDeploy(env, MEADOW, deploy({ ref }), now - DAY + index * 60_000)).toMatchObject({ created: true });
    }
    expect((await events()).map((event) => event.ref)).toEqual([COMMIT, NEXT, COMMIT]);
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
    await tasks({ [MEADOW]: ['md-w1n.2'] });
    expect(await answer({ ...refs('md-w1n.2'), at: new Date(Date.now() - 60 * DAY).toISOString() })).toMatchObject({ created: true, check: 'too_old' });
    expect(await checks()).toEqual([]);
  });

  it('leaves a check that is there as it is, where the operator may start it earlier', async () => {
    await tasks({ [MEADOW]: ['md-w1n.2'] });
    await post(deploy(refs('md-w1n.2')));
    const before = await checks();
    const earlier = { ref: NEXT, ...refs('md-w1n.2'), at: new Date(Date.now() - 5 * DAY).toISOString() };
    const backdated = { ...earlier, at: new Date(Date.now() - 60 * DAY).toISOString() };
    expect(await answer(earlier)).toMatchObject({ created: true, check: 'exists' });
    expect(await answer(backdated)).toMatchObject({ created: true, check: 'exists' });
    expect(await checks()).toEqual(before);
    // The same event from the operator does move the start.
    expect(await recordAnnotation(env, { asset: MEADOW, kind: 'deploy', ref: 'md-w1n.2', at: earlier.at })).toMatchObject({ ok: true });
    expect(await checks()).not.toEqual(before);
    expect(await pgCount("SELECT COUNT(*) AS n FROM noticeos.watch_windows WHERE status = 'open'")).toBeLessThanOrEqual(1);
  });
});
