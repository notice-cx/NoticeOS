import { env } from 'cloudflare:test';
import type { CreateWatchWindowInput } from '@noticeos/contract';
import type { WatchEvidence } from '@noticeos/contract/release-plan';
import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { writeWatchWindow } from '../src/routes/watch-windows.js';
import { runWatchWindows } from '../src/watch-windows.js';
import { OPERATOR_TOKEN } from './fixtures.js';
import { archiveAsset, call, insertAnnotation, pgCount, pgRows, reset, storeSignalRun } from './helpers.js';

beforeEach(reset);

// One change on Meadow, saved on 1 June against the four weeks before it and
// shipped on 10 June. Its checks are read 7 and 28 days after the deploy.
// Northwind did not get the change.
const SAVED = Date.parse('2026-06-01T12:00:00.000Z');
const SHIPPED = '2026-06-10T09:30:00.000Z';
const NAME = 'Shorter signup form';
const WEEK_CHECK = Date.parse('2026-06-17T03:30:00.000Z');
const LAST_CHECK = Date.parse('2026-07-08T03:30:00.000Z');
const DAY = 86_400_000;

const plan = (overrides: Partial<NonNullable<CreateWatchWindowInput['plan']>> = {}): NonNullable<CreateWatchWindowInput['plan']> =>
  ({ expected_pct: 20, audience: 'Every visitor', safety: 'Signing up', comparison: { asset: 'northwind.example' }, ...overrides });

const input = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  asset: 'meadow.example',
  ref_kind: 'manual',
  ref: NAME,
  metric_integration: 'ga4',
  metric: 'sessions',
  baseline_start: '2026-05-04',
  baseline_end: '2026-05-31',
  check_offsets: [7, 28],
  thresholds: { ship: { direction: 'up', min_delta_pct: 5 }, kill: { direction: 'down', min_delta_pct: 5 } },
  plan: plan(),
  ...overrides,
});

const save = (overrides: Record<string, unknown> = {}, nowMs = SAVED) =>
  writeWatchWindow(env, input(overrides) as unknown as CreateWatchWindowInput, nowMs);

async function saved(overrides: Record<string, unknown> = {}, nowMs = SAVED): Promise<string> {
  const result = await save(overrides, nowMs);
  if (!result.ok) throw new Error(JSON.stringify(result));
  expect(result.created).toBe(true);
  return result.watchWindow.id;
}

const ship = (overrides: Partial<Parameters<typeof insertAnnotation>[0]> = {}) =>
  insertAnnotation({ asset: 'meadow.example', at: SHIPPED, kind: 'deploy', ref: NAME, ...overrides });

/** Daily sessions from 4 May through 8 July: a weekday pattern, a small wobble,
 * and `factor` from the day after the deploy. */
async function sessions(asset: string, level: number, factor = 1, keep: (date: string) => boolean = () => true): Promise<void> {
  const days: { date: string; metric: string; value: number }[] = [];
  for (let ms = Date.parse('2026-05-04T00:00:00.000Z'), i = 0; ms <= Date.parse('2026-07-08T00:00:00.000Z'); ms += DAY, i += 1) {
    const date = new Date(ms).toISOString().slice(0, 10);
    const value = Math.round(level * (i % 7 > 4 ? 0.6 : 1) * (1 + (((i * 11) % 7) - 3) / 100) * (date > '2026-06-10' ? factor : 1));
    if (keep(date)) days.push({ date, metric: 'sessions', value });
  }
  await storeSignalRun({ id: crypto.randomUUID(), asset, integration: 'ga4', credential_ref: 'test-account', property_ref: `property-${asset}`,
    finished_at: '2026-07-08T02:45:00.000Z', window_start: '2026-05-04', window_end: '2026-07-08' }, days);
}

async function stored(id: string) {
  const [row] = await pgRows<{ status: string; outcome: string | null; note: string | null; thresholds: string; checked: string | null }>(
    `SELECT status, outcome, outcome_note AS note, thresholds::text AS thresholds, last_checked_at AS checked
       FROM noticeos.watch_windows WHERE window_id = $1`, [id]);
  const readings = await pgRows<{ offset_days: number; check_date: string; final: boolean; delta_pct: number | null; evidence: string | null }>(
    `SELECT offset_days, check_date, final, delta_pct, (post -> 'evidence')::text AS evidence
       FROM noticeos.watch_window_readings WHERE window_id = $1 ORDER BY offset_days`, [id]);
  const final = readings.find((reading) => reading.final);
  return { ...row!, readings, evidence: final?.evidence ? JSON.parse(final.evidence) as WatchEvidence : null };
}

describe('saving a prediction before the change ships', () => {
  it('keeps the prediction, the comparison and the window in the registration', async () => {
    const id = await saved();
    expect(id).toMatch(/^plan-/);
    expect(JSON.parse((await stored(id)).thresholds)).toEqual({
      ship: { direction: 'up', min_delta_pct: 5 }, kill: { direction: 'down', min_delta_pct: 5 }, plan: plan(),
    });
  });

  it('takes another prediction until the change ships, and none after', async () => {
    const first = await saved();
    expect(await save()).toMatchObject({ ok: true, created: false, watchWindow: { id: first } });

    const second = await saved({ plan: plan({ expected_pct: 12 }) });
    // The first stays in the store: closed, never read, and no result.
    expect(await stored(first)).toMatchObject({ status: 'closed', outcome: 'unmeasurable', checked: null, readings: [] });

    await ship();
    const later = Date.parse('2026-06-11T12:00:00.000Z');
    for (const change of [{ plan: plan({ expected_pct: 40 }) }, { plan: plan({ comparison: null }) }, { check_offsets: [28, 56] },
      { baseline_start: '2026-05-11' }, { thresholds: { ship: { direction: 'up', min_delta_pct: 1 } } }]) {
      expect(await save(change, later)).toEqual({ ok: false, error: 'already_shipped' });
    }
    expect(await save({ plan: plan({ expected_pct: 12 }) }, later)).toMatchObject({ ok: true, created: false, watchWindow: { id: second } });
    expect(JSON.parse((await stored(second)).thresholds).plan.expected_pct).toBe(12);
    expect(await pgCount('SELECT COUNT(*) AS n FROM noticeos.watch_windows')).toBe(2);
  });

  it('gives the application no way to change a saved prediction in the store', async () => {
    await saved();
    await expect(env.STORE.write((tx) => tx.execute(
      `UPDATE noticeos.watch_windows SET thresholds = '{}'::jsonb`, []))).rejects.toThrow(/permission denied/i);
  });

  it('refuses the first prediction for a change that already shipped, by name or by task', async () => {
    await ship({ ref: 'a1b2c3d', note: 'Signup\nRefs: md-1w2' });
    expect(await save({ readback_bead: 'md-1w2' }, Date.parse('2026-06-11T12:00:00.000Z'))).toEqual({ ok: false, error: 'already_shipped' });
    const response = await call(new Request('https://ingest.local/api/watch-windows', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${OPERATOR_TOKEN}` },
      body: JSON.stringify(input({ readback_bead: 'md-1w2' })),
    }));
    expect(response.status).toBe(409);
    expect(await pgCount('SELECT COUNT(*) AS n FROM noticeos.watch_windows')).toBe(0);
  });

  it.each([
    ['a request to publish', { plan: { ...plan(), mayPublish: true } }, 'plan'],
    ['a backdated plan', { registered_at: '2026-05-31T12:00:00.000Z' }, 'registered_at'],
    ['a recorded change as its subject', { ref_kind: 'annotation', ref: '41' }, 'ref_kind'],
    ['a baseline that runs into today', { baseline_end: '2026-06-01', baseline_start: '2026-05-05' }, 'baseline_end'],
    ['no smallest improvement', { thresholds: { kill: { direction: 'down', min_delta_pct: 5 } } }, 'thresholds.ship'],
    ['a prediction in the wrong direction', { plan: plan({ expected_pct: -20 }) }, 'plan.expected_pct'],
    ['a prediction below what counts', { plan: plan({ expected_pct: 2 }) }, 'plan.expected_pct'],
    ['itself as the comparison', { plan: plan({ comparison: { asset: 'meadow.example' } }) }, 'plan.comparison'],
    ['a page beside a whole product', { plan: plan({ comparison: { page: '/guides' } }) }, 'plan.comparison'],
    ['a product it does not have', { plan: plan({ comparison: { asset: 'elsewhere.example' } }) }, 'plan.comparison'],
  ])('refuses %s', async (_name, change, path) => {
    const result = await save(change);
    expect(result).toMatchObject({ ok: false, error: 'validation' });
    expect(!result.ok && result.error === 'validation' && result.issues.map((issue) => issue.path)).toContain(path);
    expect(await pgCount('SELECT COUNT(*) AS n FROM noticeos.watch_windows')).toBe(0);
  });

  it('does not take an archived product as the comparison', async () => {
    onTestFinished(await archiveAsset('northwind.example'));
    expect(await save()).toMatchObject({ ok: false, error: 'validation' });
  });

  it("is the one check of its task, so the task's deploy opens no second one", async () => {
    const id = await saved({ readback_bead: 'md-1w2' });
    const deploy = await writeWatchWindow(env, input({ ref: '7', ref_kind: 'annotation', plan: undefined, readback_bead: 'md-1w2',
      baseline_start: '2026-05-13', baseline_end: '2026-06-09' }) as unknown as CreateWatchWindowInput, Date.parse(SHIPPED), undefined, { fromDeploy: true });
    expect(deploy).toMatchObject({ ok: true, created: false, watchWindow: { id } });
  });
});

describe('reading a planned change', () => {
  it('waits for the deploy: nothing is read and nothing is overdue', async () => {
    const id = await saved();
    await sessions('meadow.example', 400);
    await insertAnnotation({ asset: 'meadow.example', at: SHIPPED, kind: 'deploy', ref: 'Something else' });
    await insertAnnotation({ asset: 'northwind.example', at: SHIPPED, kind: 'deploy', ref: NAME });
    const sweep = await runWatchWindows(env, LAST_CHECK + 90 * DAY);
    expect(sweep).toMatchObject({ readings: 0, closed: [], overdue: [] });
    expect(await stored(id)).toMatchObject({ status: 'open', outcome: null, readings: [] });
  });

  it('counts the check days from the deploy, not from the day it was saved', async () => {
    const id = await saved();
    await ship();
    await sessions('meadow.example', 400);
    await sessions('northwind.example', 900);
    // 7 days after it was saved is before it shipped.
    await runWatchWindows(env, Date.parse('2026-06-10T03:30:00.000Z'));
    expect((await stored(id)).readings).toEqual([]);
    await runWatchWindows(env, WEEK_CHECK);
    expect((await stored(id)).readings).toMatchObject([{ offset_days: 7, check_date: '2026-06-17', final: false, evidence: null }]);
    await runWatchWindows(env, LAST_CHECK);
    expect((await stored(id)).readings).toMatchObject([{ offset_days: 7 }, { offset_days: 28, check_date: '2026-07-08', final: true }]);
  });

  /** Save, ship, and read the last check. */
  async function read(overrides: Record<string, unknown> = {}) {
    const id = await saved(overrides);
    await ship();
    await runWatchWindows(env, LAST_CHECK);
    return stored(id);
  }

  it('proves an improvement the other product did not have', async () => {
    await sessions('meadow.example', 400, 1.3);
    await sessions('northwind.example', 900);
    const { outcome, note, evidence, readings } = await read();
    expect(evidence!.effect).toMatchObject({ method: 'comparison', verdict: 'benefit', proven: true, reason: null });
    expect(evidence!.effect.pct).toBeGreaterThan(25);
    expect(evidence!.effect.low).toBeGreaterThan(5);
    expect(evidence!.comparison).toMatchObject({ baseline: { days: 28 }, post: { start: '2026-06-11', end: '2026-07-08', days: 28 } });
    expect(evidence!.release.at).toBe(SHIPPED);
    expect(readings.at(-1)!.delta_pct).toBeGreaterThan(25);
    expect(outcome).toBe('ship_confirmed');
    expect(note).toContain('against the comparison');
  });

  it('credits nothing when both products rose, though before and after shows a rise', async () => {
    await sessions('meadow.example', 400, 1.3);
    await sessions('northwind.example', 900, 1.3);
    const { outcome, evidence, readings } = await read();
    expect(readings.at(-1)!.delta_pct).toBeGreaterThan(25);
    expect(evidence!.effect).toMatchObject({ verdict: 'small', proven: true });
    expect(outcome).toBe('inconclusive');
  });

  it('reports harm when the product fell and the other did not', async () => {
    await sessions('meadow.example', 400, 0.75);
    await sessions('northwind.example', 900);
    const { outcome, evidence } = await read();
    expect(evidence!.effect).toMatchObject({ verdict: 'harm', proven: true });
    expect(outcome).toBe('kill_confirmed');
  });

  it('leaves a noisy comparison open to doubt', async () => {
    await sessions('meadow.example', 4, 1.2);
    await sessions('northwind.example', 4);
    const { outcome, evidence } = await read();
    expect(evidence!.effect).toMatchObject({ verdict: 'unclear', proven: false });
    expect(outcome).toBe('inconclusive');
  });

  it('is not measured when the other product has no numbers', async () => {
    await sessions('meadow.example', 400, 1.3);
    const { outcome, evidence } = await read();
    expect(evidence!.effect).toEqual({ method: 'comparison', verdict: 'not-measured', reason: 'comparison-missing', pct: null, low: null, high: null, proven: false });
    expect(outcome).toBe('unmeasurable');
  });

  it('is not measured when its own numbers are missing', async () => {
    await sessions('northwind.example', 900);
    const id = await saved();
    await ship();
    await runWatchWindows(env, LAST_CHECK);
    const { outcome, evidence } = await stored(id);
    expect(outcome).toBe('unmeasurable');
    expect(evidence!.effect).toMatchObject({ verdict: 'not-measured', reason: 'source-missing', pct: null });
  });

  it('never proves an effect without a comparison, however large the rise', async () => {
    await sessions('meadow.example', 400, 2);
    const { outcome, evidence } = await read({ plan: plan({ comparison: null }) });
    expect(evidence!.effect).toMatchObject({ method: 'before-after', verdict: 'not-proven', reason: 'no-comparison', proven: false });
    expect(evidence!.comparison).toBeNull();
    // The goal for the number itself was met; that is all it says.
    expect(outcome).toBe('ship_confirmed');
  });

  it.each(['meadow.example', 'northwind.example'])('does not credit the change when another one shipped on %s', async (asset) => {
    await sessions('meadow.example', 400, 1.3);
    await sessions('northwind.example', 900);
    const other = await insertAnnotation({ asset, at: '2026-06-20T10:00:00.000Z', kind: 'config', note: 'New cache rule' });
    const { outcome, evidence } = await read();
    expect(evidence!.overlapping).toEqual([{ id: other, asset, at: '2026-06-20T10:00:00.000Z' }]);
    expect(evidence!.effect).toMatchObject({ verdict: 'not-proven', reason: 'overlapping-change', proven: false });
    expect(outcome).toBe('inconclusive');
  });

  it('does not count the same deploy recorded twice, or an outside event, as another change', async () => {
    await sessions('meadow.example', 400, 1.3);
    await sessions('northwind.example', 900);
    const id = await saved();
    await ship();
    await ship({ at: '2026-06-10T11:00:00.000Z', note: 'Logged by hand' });
    await insertAnnotation({ asset: 'meadow.example', at: '2026-06-20T10:00:00.000Z', kind: 'external', note: 'A holiday' });
    await runWatchWindows(env, LAST_CHECK);
    expect((await stored(id)).evidence!.effect.verdict).toBe('benefit');
  });

  it('does not credit a prediction saved after a deploy that was logged later with its real date', async () => {
    await sessions('meadow.example', 400, 1.3);
    await sessions('northwind.example', 900);
    const id = await saved({ check_offsets: [28] }, Date.parse('2026-06-10T12:00:00.000Z'));
    await ship({ at: '2026-06-09T09:00:00.000Z' });
    await runWatchWindows(env, LAST_CHECK);
    const { evidence, readings } = await stored(id);
    expect(readings).toMatchObject([{ offset_days: 28, check_date: '2026-07-08' }]);
    expect(evidence!.effect).toMatchObject({ verdict: 'not-proven', reason: 'saved-after-shipping', proven: false });
  });

  it('keeps an overdue check on earlier work apart from a planned one', async () => {
    // Read on its last day and never closed: the state an overdue check is in.
    await env.STORE.write(async (tx) => {
      await tx.execute(
        `INSERT INTO noticeos.watch_windows (workspace_id, window_id, asset_id, ref_kind, ref, metric_integration, metric,
           registered_at, baseline_start, baseline_end, check_offsets)
         VALUES ($1::uuid, 'redesign', 'meadow.example', 'manual', 'Original redesign', 'ga4', 'sessions',
           '2026-05-01T12:00:00Z', '2026-04-03', '2026-04-30', '{28}')`, [tx.workspaceId]);
      await tx.execute(
        `INSERT INTO noticeos.watch_window_readings (workspace_id, window_id, offset_days, check_date, checked_at, final, pre_change_days)
         VALUES ($1::uuid, 'redesign', 28, '2026-05-29', '2026-05-29T03:30:00Z', true, 0)`, [tx.workspaceId]);
    });
    const planned = await saved({ ref: 'Follow-up test' });
    const sweep = await runWatchWindows(env, LAST_CHECK);
    expect(sweep.overdue).toEqual(['redesign']);
    expect(await stored(planned)).toMatchObject({ status: 'open', outcome: null, readings: [] });
  });
});
