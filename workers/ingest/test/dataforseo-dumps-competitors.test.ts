// The two lists about competitors: terms they rank for and questions whose AI
// answer names them. Both start from the competitor report of an earlier day.
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DATAFORSEO_CHECKPOINT_PREFIX, DATAFORSEO_COMPETITOR_REPORTS, runDataForSeoDumps, runDataForSeoRecovery, type DataForSeoDumpsOptions } from '../src/dataforseo-dumps.js';
import { seedConfigDocuments } from '../src/config-store.js';
import { runCollectNow } from '../src/dispatch.js';
import { openEgressLaneRecord } from '../src/egress.js';
import { handleSignalCollect } from '../src/routes/signal-collect.js';
import { NOW, providerFetch, resetWithFernsLaunched } from './dataforseo-dumps-fixture';
import { ARCHIVE_RUNS, asOwner, cutUplink, pgAll, pgCount } from './helpers.js';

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
function provider(options: { rivals?: () => unknown[]; refuses?: string; unusable?: boolean } = {}) {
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
    if (path === QUESTIONS) return answer(0.2, { status_code: 20000, result_count: 1,
      result: options.unusable ? ['not a result'] : [{ items_count: 1, items: [{ question: 'is soup healthy' }] }] });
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

  it('records an empty report without asking for a site whose competitors are all too small', async () => {
    const { fetchImpl, take } = provider({ rivals: () => [footprint('tiny.example', 9, 10)] });
    await sweep(0, fetchImpl, ALL);
    // The empty report keeps an older list from reading as late.
    expect(await sweep(7, fetchImpl, ALL)).toMatchObject({ attempted: 2, succeeded: 2, costUsd: 0 });
    expect(await pgAll(`SELECT DISTINCT provider_rows::int AS rows, cost_state AS cost FROM ${ARCHIVE_RUNS} WHERE report LIKE 'competitor-%'`))
      .toMatchObject({ results: [{ rows: 0, cost: 'reported' }] });
    expect((await sweep(14, fetchImpl, ALL)).attempted).toBe(0);
    expect([take(TERMS), take(QUESTIONS)]).toEqual([[], []]);
  });

  // On its own a server names a purchase one way, and a customer server another.
  it.each([false, true])('does not pay again within twenty-eight days for an answer it could not use (customer server: %s)', async (fenceUnsettled) => {
    await seedConfigDocuments(env, { documents: { 'config/constants.json': { monthly_caps: { data_usd: 25 } } }, actor: 'config:seed' }, NOW);
    const { fetchImpl, take } = provider({ unusable: true });
    const mode = fenceUnsettled ? { fenceUnsettled: true as const, monthlyCapUsd: 25 } : {};
    const questions = ['competitor-questions'];
    await sweep(0, fetchImpl, ['serp-competitors'], mode);
    expect((await sweep(7, fetchImpl, questions, mode)).outcomes).toMatchObject([{ errorCode: 'dataforseo_invalid_response', costUsd: 0.2 }]);
    const byName = { ...mode, scheduledAssets: undefined, scope: { asset: SITE, families: questions } };
    for (const days of [7, 14, 34]) {
      expect((await sweep(days, fetchImpl, [], byName)).attempted).toBe(0);
      expect((await sweep(days, fetchImpl, questions, mode)).attempted).toBe(0);
    }
    // Nor when the competitor report cannot be read at first.
    const read = vi.spyOn(env.RAW_SIGNALS, 'get').mockRejectedValueOnce(new Error('Synthetic storage read failure'));
    try { expect((await sweep(14, fetchImpl, questions, mode)).attempted).toBe(0); }
    finally { read.mockRestore(); }
    expect(take(QUESTIONS)).toHaveLength(1);
    await sweep(35, fetchImpl, questions, mode);
    expect(take(QUESTIONS)).toHaveLength(2);
  });

  /** While `work` runs, these keys cannot be read from storage or written to it. */
  async function failing<T>(operation: 'get' | 'put', matches: (key: string) => boolean, work: () => Promise<T>): Promise<T> {
    const real = env.RAW_SIGNALS[operation].bind(env.RAW_SIGNALS) as (...args: unknown[]) => unknown;
    const broken = vi.spyOn(env.RAW_SIGNALS, operation).mockImplementation(((...args: unknown[]) =>
      matches(args[0] as string) ? Promise.reject(new Error(`Synthetic storage ${operation} failure`)) : real(...args)) as never);
    try { return await work(); } finally { broken.mockRestore(); }
  }
  const isSavedAnswer = (key: string) => key.includes(`${DATAFORSEO_CHECKPOINT_PREFIX}/`);
  const HOSTED = { fenceUnsettled: true as const, monthlyCapUsd: 25 };
  const saveCap = () => seedConfigDocuments(env, { documents: { 'config/constants.json': { monthly_caps: { data_usd: 25 } } }, actor: 'config:seed' }, NOW);
  const collectNow = (days: number, fetchImpl: typeof fetch, families: string[]) => handleSignalCollect(new Request('https://ingest.example/api/signal-collect', {
    method: 'POST', headers: { authorization: `Bearer ${env.OPERATOR_TOKEN}` }, body: JSON.stringify({ asset: SITE, families }) }),
  env, { nowMs: NOW + days * DAY, fetchImpl, login: 'operator-login', password: 'operator-password' });

  it.each(DATAFORSEO_COMPETITOR_REPORTS.flatMap((report) => [[report, false], [report, true]] as const))(
    'finishes a paid %s report the same day from its saved answers (customer server: %s)', async (report, hosted) => {
      await saveCap();
      const { fetchImpl, take } = provider();
      const mode = hosted ? HOSTED : {};
      await sweep(0, fetchImpl, ['serp-competitors'], mode);
      expect((await failing('put', (key) => !isSavedAnswer(key), () => sweep(7, fetchImpl, [report], mode))).outcomes)
        .toMatchObject([{ errorCode: 'local_store_failed' }]);
      const bought = [...take(TERMS), ...take(QUESTIONS)];
      expect(bought).toHaveLength(report === 'competitor-terms' ? 3 : 1);
      expect(await failing('get', isSavedAnswer, () => sweep(7, fetchImpl, [report], mode))).toMatchObject({ attempted: 0, costUsd: 0 });
      if (hosted) expect(await sweep(7, fetchImpl, [report], mode)).toMatchObject({ succeeded: 1, costUsd: 0 });
      else {
        const answer = await collectNow(7, fetchImpl, [report]);
        expect([answer.status, await answer.json()]).toMatchObject([200, { succeeded: 1, costUsd: 0 }]);
      }
      expect([...take(TERMS), ...take(QUESTIONS)]).toEqual(bought);
      expect((await sweep(8, fetchImpl, [report], mode)).attempted).toBe(0);
    });

  it('stores the questions when the copy of their answer cannot be saved', async () => {
    const { fetchImpl, take } = provider();
    await sweep(0, fetchImpl, ['serp-competitors']);
    expect(await failing('put', isSavedAnswer, () => sweep(7, fetchImpl, ['competitor-questions']))).toMatchObject({ succeeded: 1, failed: 0 });
    expect(take(QUESTIONS)).toHaveLength(1);
  });

  it.each(['works', 'fails first'] as const)('archives the paid terms of a report with a refused search, when the storage %s in the next collection', async (storage) => {
    await saveCap();
    const { fetchImpl, take } = provider({ refuses: 'second.example' });
    const terms = ['competitor-terms'];
    await sweep(0, fetchImpl, ['serp-competitors'], HOSTED);
    expect((await failing('put', (key) => !isSavedAnswer(key), () => sweep(7, fetchImpl, terms, HOSTED))).outcomes).toMatchObject([{ errorCode: 'local_store_failed' }]);
    if (storage === 'fails first') {
      expect((await failing('get', isSavedAnswer, () => sweep(14, fetchImpl, terms, HOSTED))).outcomes).toMatchObject([{ errorCode: 'local_store_failed', costUsd: 0 }]);
    }
    expect((await sweep(storage === 'works' ? 14 : 21, fetchImpl, terms, HOSTED)).outcomes)
      .toMatchObject([{ report: 'competitor-terms', reportDate: '2026-08-03', status: 'success', costUsd: 0 }]);
    const runs = (await pgAll<{ status: string; requests: number; message: string | null }>(`SELECT status, request_count::int AS requests, error_message AS message
      FROM ${ARCHIVE_RUNS} WHERE report = 'competitor-terms' AND (status <> 'error' OR error_code = 'dataforseo_partial_40501')`)).results;
    expect(runs).toHaveLength(2);
    expect(runs).toEqual(expect.arrayContaining([{ status: 'success', requests: 3, message: null },
      { status: 'error', requests: 0, message: expect.stringMatching(/^1 of 3 calls unanswered · 2 answered/u) as string }]));
    expect((await sweep(34, fetchImpl, terms, HOSTED)).attempted).toBe(0);
    expect(take(TERMS)).toHaveLength(3);
  });

  // A server on its own repairs no past day.
  it('does not pay again within twenty-eight days for terms it could not store when one search was refused', async () => {
    const { fetchImpl, take } = provider({ refuses: 'second.example' });
    await sweep(0, fetchImpl, ['serp-competitors']);
    await failing('put', (key) => !isSavedAnswer(key), () => sweep(7, fetchImpl, ['competitor-terms']));
    expect((await sweep(34, fetchImpl, ['competitor-terms'])).attempted).toBe(0);
    expect(take(TERMS)).toHaveLength(3);
  });

  it.each(['had failed at DataForSEO before', 'was never asked for before'] as const)(
    'keeps an owed list that %s when the competitor report cannot be read, and collects it with the next recovery', async (before) => {
      await saveCap();
      const { fetchImpl, take } = provider();
      const questions = ['competitor-questions'], isCompetitorReport = (key: string) => key.includes('/serp-competitors/');
      await sweep(0, fetchImpl, ['serp-competitors'], HOSTED);
      if (before.startsWith('had failed')) {
        const refusing = (async () => Response.json({ status_code: 40501, status_message: 'Invalid Field: target.', cost: 0, tasks: [] })) as typeof fetch;
        expect((await sweep(7, refusing, questions, HOSTED)).outcomes).toMatchObject([{ errorCode: 'dataforseo_40501', costUsd: 0 }]);
      }
      await sweep(14, cutUplink(fetchImpl), questions, HOSTED);
      // The connection was gone before the request, so nothing was paid.
      await asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');
      const owed = async () => (await openEgressLaneRecord(env, 'dataforseo'))?.parts ?? null;
      expect(await owed()).toEqual({ [SITE]: questions });

      const connected = cutUplink(fetchImpl, { beaconUp: true, through: () => true });
      const recovery = (days: number) => runDataForSeoRecovery(env, { nowMs: NOW + days * DAY, fetchImpl: connected, login: 'operator-login',
        password: 'operator-password', retryBackoffMs: [], scheduledAssets: new Map([[SITE, questions]]), ...HOSTED });
      expect(await failing('get', isCompetitorReport, () => recovery(15))).toMatchObject({ attempted: 0, repairDiscoveryFailed: true });
      expect(await owed()).toEqual({ [SITE]: questions });
      expect(take(QUESTIONS)).toEqual([]);

      expect(await recovery(16)).toMatchObject({ attempted: 1, succeeded: 1, outcomes: [{ report: 'competitor-questions', reportDate: '2026-08-10' }] });
      expect(take(QUESTIONS)).toHaveLength(1);
      expect(await owed()).toBeNull();
    });

  it('says that the competitor report cannot be read, not that the twenty-eight days are not over', async () => {
    await saveCap();
    const { fetchImpl, take } = provider();
    await sweep(0, fetchImpl, ['serp-competitors']);
    const refusing = (async () => Response.json({ status_code: 40501, status_message: 'Invalid Field: target.', cost: 0, tasks: [] })) as typeof fetch;
    await sweep(7, refusing, ['competitor-questions']);
    const unread = <T>(work: () => Promise<T>) => failing('get', (key) => key.includes('/serp-competitors/'), work);
    const answer = await unread(() => collectNow(14, fetchImpl, ['competitor-questions']));
    expect([answer.status, await answer.json()]).toMatchObject([503, { error: 'saved_report_unreadable', families: ['competitor-questions'],
      detail: expect.not.stringContaining('28 days') as string }]);
    expect(await unread(() => runCollectNow(env, { provider: 'dataforseo', assets: [SITE], families: ['competitor-questions'] }, { fetchImpl, nowMs: NOW + 14 * DAY })))
      .toMatchObject({ ok: true, sites: [{ asset: SITE, outcome: 'failed', code: 'local_store_failed' }] });
    expect(take(QUESTIONS)).toEqual([]);
  });

  it.each(DATAFORSEO_COMPETITOR_REPORTS.flatMap((report) => [[report, 'recorded nothing', 'works'], [report, 'recorded nothing', 'comes back during it'],
    [report, 'recorded its failure', 'comes back during it']] as const))('archives a paid %s report and never buys it again when the first collection %s and the storage %s in the next', async (report, record, storage) => {
    await seedConfigDocuments(env, { documents: { 'config/constants.json': { monthly_caps: { data_usd: 25 } } }, actor: 'config:seed' }, NOW);
    const { fetchImpl, take } = provider();
    const mode = { fenceUnsettled: true as const, monthlyCapUsd: 25 };
    const weekly = (days: number, signal?: AbortSignal, reports = [report]) => sweep(days, fetchImpl, reports, { ...mode, signal,
      collection: { dueAt: new Date(NOW + days * DAY).toISOString(), part: 1, stopAtMs: Infinity, closing: false } });
    await sweep(0, fetchImpl, ['serp-competitors'], mode);
    const stopped = new AbortController();
    const put = env.RAW_SIGNALS.put.bind(env.RAW_SIGNALS);
    const broken = vi.spyOn(env.RAW_SIGNALS, 'put').mockImplementation((key, value, settings) => {
      if (key.includes(`${DATAFORSEO_CHECKPOINT_PREFIX}/`)) return put(key, value, settings);
      if (record === 'recorded nothing') stopped.abort();
      throw new Error('Synthetic archive write failure');
    });
    try { expect(await weekly(7, stopped.signal).then(({ failed }) => failed, () => 'stopped')).toBe(record === 'recorded nothing' ? 'stopped' : 1); }
    finally { broken.mockRestore(); }
    const bought = [...take(TERMS), ...take(QUESTIONS)];
    expect(bought.length).toBeGreaterThan(0);
    if (storage !== 'works') {
      const get = env.RAW_SIGNALS.get.bind(env.RAW_SIGNALS);
      let answers = false;
      // The storage answers again once the report before it is collected.
      const unreadable = vi.spyOn(env.RAW_SIGNALS, 'get').mockImplementation((key, settings) =>
        (answers ||= key.includes('/ranked-keywords/')) ? get(key, settings) : Promise.reject(new Error('Synthetic storage read failure')));
      try { expect(await weekly(14, undefined, ['ranked-keywords', report])).toMatchObject({ succeeded: 1, failed: 1 }); }
      finally { unreadable.mockRestore(); }
      expect(answers).toBe(true);
    }
    const repaired = storage === 'works' ? 14 : 21;
    expect(await weekly(repaired)).toMatchObject({ attempted: 1, succeeded: 1, costUsd: 0 });
    expect((await weekly(repaired + 7)).attempted).toBe(0);
    expect([...take(TERMS), ...take(QUESTIONS)]).toEqual(bought);
  });

  it('closes a failed date whose competitor report is gone', async () => {
    const { fetchImpl, take } = provider();
    await seedConfigDocuments(env, { documents: { 'config/constants.json': { monthly_caps: { data_usd: 25 } } }, actor: 'config:seed' }, NOW);
    const mode = { fenceUnsettled: true as const, monthlyCapUsd: 25 };
    await sweep(0, fetchImpl, ['serp-competitors'], mode);
    const saved = (await pgAll<{ key: string }>(`SELECT object_key AS key FROM noticeos.archive_objects`)).results;
    await env.RAW_SIGNALS.delete(saved.map(({ key }) => key));
    expect((await sweep(7, fetchImpl, ALL, mode)).outcomes).toMatchObject([{ errorCode: 'local_store_failed' }, { errorCode: 'local_store_failed' }]);
    const repair = (days: number) => runDataForSeoRecovery(env, { nowMs: NOW + days * DAY, fetchImpl, login: 'operator-login', password: 'operator-password',
      retryBackoffMs: [], scheduledAssets: new Map([[SITE, ALL]]), ...mode });
    expect((await repair(8)).outcomes).toMatchObject([{ errorCode: 'dataforseo_checkpoint_incomplete' }, { errorCode: 'dataforseo_checkpoint_incomplete' }]);
    expect((await repair(9)).attempted).toBe(0);
    expect([take(TERMS), take(QUESTIONS)]).toEqual([[], []]);
  });
});
