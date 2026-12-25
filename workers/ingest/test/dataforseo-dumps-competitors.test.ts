// The two lists about competitors: terms they rank for and questions whose AI
// answer names them. Both start from the competitor report of an earlier day.
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { DATAFORSEO_COMPETITOR_REPORTS, runDataForSeoDumps, type DataForSeoDumpsOptions } from '../src/dataforseo-dumps.js';
import { handleSignalCollect } from '../src/routes/signal-collect.js';
import { NOW, providerFetch, resetWithFernsLaunched, scheduledReports } from './dataforseo-dumps-fixture';
import { ARCHIVE_RUNS, pgAll, pgCount } from './helpers.js';

const DAY = 86_400_000;
const SITE = 'meadow.example';
const TERMS = '/dataforseo_labs/google/domain_intersection/live';
const QUESTIONS = '/ai_optimization/llm_mentions/search_mentions/live';
const COMPETITORS = '/dataforseo_labs/google/competitors_domain/live';

type Task = Record<string, unknown>;

beforeEach(resetWithFernsLaunched);

const footprint = (domain: string, intersections: number, count: number) =>
  ({ domain, intersections, full_domain_metrics: { organic: { count } } });
const RIVALS = [
  footprint('encyclopedia.example', 9_000, 40_000_000), footprint('second.example', 300, 3_000),
  footprint('first.example', 400, 2_000), footprint('third.example', 50, 1_000), footprint('fourth.example', 10, 5_000),
];

/** The suite's provider, which also names competitors and answers for them. */
function provider(options: { rivals?: () => unknown[]; refuses?: string } = {}) {
  const base = providerFetch();
  const asked: { path: string; task: Task }[] = [];
  const answer = (cost: number, task: Task) => Response.json({ status_code: 20000, cost, tasks: [{ cost, ...task }] });
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname.replace('/v3', '');
    if (typeof init?.body !== 'string') return base.fetchImpl(input, init);
    const task = (JSON.parse(init.body) as Task[])[0]!;
    asked.push({ path, task });
    if (path === COMPETITORS) {
      const items = (options.rivals ?? (() => RIVALS))();
      return answer(0.012, { status_code: 20000, result: [{ items_count: items.length, items }] });
    }
    if (path === TERMS) {
      return task.target1 === options.refuses
        ? answer(0, { status_code: 40501, status_message: 'Invalid Field: target1.', result: null })
        : answer(0.024, { status_code: 20000, result: [{ items_count: 1, items: [{ keyword_data: { keyword: 'soup' } }] }] });
    }
    if (path === QUESTIONS) return answer(0.2, { status_code: 20000, result: [{ items_count: 1, items: [{ question: 'is soup healthy' }] }] });
    return base.fetchImpl(input, init);
  }) as typeof fetch;
  return { fetchImpl, asked, take: (path: string) => asked.filter((call) => call.path === path).map((call) => call.task) };
}

/** One automated sweep `days` after the first, for one site. */
const sweep = (days: number, fetchImpl: typeof fetch, reports: readonly string[], more: Partial<DataForSeoDumpsOptions> = {}) =>
  runDataForSeoDumps(env, {
    nowMs: NOW + days * DAY, fetchImpl, login: 'operator-login', password: 'operator-password', retryBackoffMs: [],
    scheduledAssets: new Map([[SITE, reports]]), ...more,
  });
const ALL = ['serp-competitors', ...DATAFORSEO_COMPETITOR_REPORTS];
const reportsOf = (result: { outcomes: { report: string }[] }) => result.outcomes.map(({ report }) => report);

describe('the lists about competitors', () => {
  it('waits for a competitor report of an earlier day, and until then asks nothing and records nothing', async () => {
    const { fetchImpl, take } = provider();
    expect(reportsOf(await sweep(0, fetchImpl, ALL))).toEqual(['serp-competitors']);
    // The report of the same day names nobody yet, so the week decides, not the order of the sweep.
    expect((await sweep(0, fetchImpl, ALL)).attempted).toBe(0);
    expect([take(TERMS), take(QUESTIONS)]).toEqual([[], []]);
    expect(await pgCount(`SELECT count(*) AS n FROM ${ARCHIVE_RUNS} WHERE report LIKE 'competitor-%'`)).toBe(0);

    const next = await sweep(7, fetchImpl, ALL);
    expect(reportsOf(next)).toEqual(['competitor-terms', 'competitor-questions']);
    expect(next).toMatchObject({ succeeded: 2, failed: 0 });
    expect(next.costUsd).toBeCloseTo(3 * 0.024 + 0.2);
  });

  it('asks for the terms of the three closest competitors and the questions of the closest', async () => {
    const { fetchImpl, take } = provider();
    await sweep(0, fetchImpl, ALL);
    await sweep(7, fetchImpl, ALL);
    expect(take(TERMS).map((task) => task.target1)).toEqual(['first.example', 'second.example', 'third.example']);
    expect(take(TERMS)[0]).toMatchObject({ target2: SITE, intersections: false, location_code: 2840, language_code: 'en',
      include_clickstream_data: false, limit: 100, item_types: ['organic'], tag: `${SITE}:competitor-terms` });
    // Eight conditions are the provider's limit for one request.
    expect((take(TERMS)[0]!.filters as unknown[]).filter(Array.isArray).length).toBeLessThanOrEqual(8);
    expect(take(QUESTIONS)).toEqual([expect.objectContaining({
      target: [
        expect.objectContaining({ domain: 'first.example', search_filter: 'include', search_scope: ['sources'] }),
        expect.objectContaining({ domain: SITE, search_filter: 'exclude', search_scope: ['sources'] }),
      ],
      limit: 100, order_by: ['ai_search_volume,desc'],
    })]);
  });

  it('buys each list at most every twenty-eight days, whoever asks', async () => {
    const { fetchImpl, asked } = provider();
    await sweep(0, fetchImpl, ALL);
    await sweep(7, fetchImpl, ALL);
    const bought = asked.length;
    // The sweep of day 34 is due nothing but the competitor report itself.
    expect(reportsOf(await sweep(34, fetchImpl, ALL))).toEqual(['serp-competitors']);
    // A named request forces any other report. These it does not.
    expect(await sweep(34, fetchImpl, [], { scheduledAssets: undefined, scope: { asset: SITE, families: DATAFORSEO_COMPETITOR_REPORTS } }))
      .toMatchObject({ attempted: 0, costUsd: 0 });
    const request = new Request('https://ingest.example/api/signal-collect', { method: 'POST',
      headers: { authorization: `Bearer ${env.OPERATOR_TOKEN}` }, body: JSON.stringify({ asset: SITE, families: ['competitor-terms'] }) });
    const refused = await handleSignalCollect(request, env, { nowMs: NOW + 34 * DAY, fetchImpl, login: 'operator-login', password: 'operator-password' });
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({ error: 'family_unavailable', families: ['competitor-terms'], detail: expect.stringContaining('once every 28 days') as string });
    expect(asked).toHaveLength(bought + 1);

    expect(reportsOf(await sweep(35, fetchImpl, ALL))).toEqual([...DATAFORSEO_COMPETITOR_REPORTS]);
  });

  it('does not ask when the answer could cross the monthly cap', async () => {
    const { fetchImpl, take } = provider();
    await sweep(0, fetchImpl, ALL);
    // One report may cost $0.25, and $0.012 of this cap is spent.
    const capped = await sweep(4, fetchImpl, ALL, { monthlyCapUsd: 0.26 });
    expect(capped.outcomes).toMatchObject([{ errorCode: 'budget_exhausted', costUsd: 0 }, { errorCode: 'budget_exhausted', costUsd: 0 }]);
    expect([take(TERMS), take(QUESTIONS)]).toEqual([[], []]);

    // Room for the terms, and then not for the questions.
    const partly = await sweep(4, fetchImpl, ALL, { monthlyCapUsd: 0.33 });
    expect(partly.outcomes).toMatchObject([{ report: 'competitor-terms', status: 'success' }, { report: 'competitor-questions', errorCode: 'budget_exhausted' }]);
    expect(take(TERMS)).toHaveLength(3);
    expect(take(QUESTIONS)).toEqual([]);
  });

  it('keeps the terms of the other competitors when one is refused', async () => {
    const { fetchImpl, take } = provider({ refuses: 'second.example' });
    await sweep(0, fetchImpl, ALL);
    const result = await sweep(7, fetchImpl, ['competitor-terms']);
    expect(result.outcomes).toMatchObject([{ status: 'success' }]);
    expect(take(TERMS)).toHaveLength(3);
    const runs = (await pgAll<{ status: string; code: string | null }>(
      `SELECT status, error_code AS code FROM ${ARCHIVE_RUNS} WHERE report = 'competitor-terms' ORDER BY status DESC`)).results;
    expect(runs).toEqual([{ status: 'success', code: null }, { status: 'error', code: 'dataforseo_partial_40501' }]);
  });

  it('takes the competitors of an earlier day even when the same day brings new ones', async () => {
    let rivals = RIVALS;
    const { fetchImpl, take } = provider({ rivals: () => rivals });
    await sweep(0, fetchImpl, ['serp-competitors']);
    rivals = [footprint('newcomer.example', 900, 1_000)];
    expect(reportsOf(await sweep(28, fetchImpl, ALL))).toEqual(ALL);
    expect(take(TERMS).map((task) => task.target1)).toEqual(['first.example', 'second.example', 'third.example']);
    await sweep(56, fetchImpl, ALL);
    expect(take(TERMS).slice(3).map((task) => task.target1)).toEqual(['newcomer.example']);
  });

  it('asks nothing for a site whose competitors are all too small or too far', async () => {
    const { fetchImpl, take } = provider({ rivals: () => [footprint('tiny.example', 9, 10)] });
    await sweep(0, fetchImpl, ALL, { scheduledAssets: scheduledReports(...ALL) });
    expect(await sweep(7, fetchImpl, ALL, { scheduledAssets: scheduledReports(...ALL) })).toMatchObject({ attempted: 0, costUsd: 0 });
    expect([take(TERMS), take(QUESTIONS)]).toEqual([[], []]);
  });
});
