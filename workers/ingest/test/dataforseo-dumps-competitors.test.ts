// The two lists about competitors: terms they rank for and questions whose AI
// answer names them. Both start from the competitor report of an earlier day.
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DATAFORSEO_CHECKPOINT_PREFIX, DATAFORSEO_COMPETITOR_REPORTS, runDataForSeoDumps, runDataForSeoRecovery, type DataForSeoDumpsOptions } from '../src/dataforseo-dumps.js';
import { seedConfigDocuments } from '../src/config-store.js';
import { runCollectNow } from '../src/dispatch.js';
import { openEgressLaneRecord } from '../src/egress.js';
import { handleSignalCollect } from '../src/routes/signal-collect.js';
import { NOW, providerFetch, resetWithFernsLaunched, SERP_PATH } from './dataforseo-dumps-fixture';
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
    try { expect(await sweep(14, fetchImpl, questions, mode)).toMatchObject({ failed: 1, repairDiscoveryFailed: true, outcomes: [{ errorCode: 'local_store_failed', costUsd: 0 }] }); }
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
  const collectNow = (days: number, fetchImpl: typeof fetch, families?: string[]) => handleSignalCollect(new Request('https://ingest.example/api/signal-collect', {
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
      expect(await failing('get', isSavedAnswer, () => sweep(7, fetchImpl, [report], mode)))
        .toMatchObject({ failed: 1, repairDiscoveryFailed: true, outcomes: [{ errorCode: 'local_store_failed', costUsd: 0 }] });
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

  const owed = async () => (await openEgressLaneRecord(env, 'dataforseo'))?.parts ?? null;
  /** A daily recovery with the connection back. A server on its own passes no list of approved reports. */
  const recovery = (days: number, fetchImpl: typeof fetch, reports: string[], hosted: boolean, more: Partial<DataForSeoDumpsOptions> = {}) => runDataForSeoRecovery(env, { nowMs: NOW + days * DAY,
    fetchImpl: cutUplink(fetchImpl, { beaconUp: true, through: () => true }), login: 'operator-login', password: 'operator-password', retryBackoffMs: [],
    ...(hosted ? { scheduledAssets: new Map([[SITE, reports]]), ...HOSTED } : {}), ...more });

  it.each(['had failed at DataForSEO before', 'was never asked for before'].flatMap((before) => [[before, false], [before, true]] as const))(
    'keeps an owed list that %s when the competitor report cannot be read, and collects it with the next recovery (customer server: %s)', async (before, hosted) => {
      await saveCap();
      const { fetchImpl, take } = provider();
      const questions = ['competitor-questions'], isCompetitorReport = (key: string) => key.includes('/serp-competitors/'), mode = hosted ? HOSTED : {};
      await sweep(0, fetchImpl, ['serp-competitors'], mode);
      if (before.startsWith('had failed')) {
        const refusing = (async () => Response.json({ status_code: 40501, status_message: 'Invalid Field: target.', cost: 0, tasks: [] })) as typeof fetch;
        expect((await sweep(7, refusing, questions, mode)).outcomes).toMatchObject([{ errorCode: 'dataforseo_40501', costUsd: 0 }]);
      }
      await sweep(14, cutUplink(fetchImpl), questions, mode);
      // The connection was gone before the request, so nothing was paid.
      await asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');
      expect(await owed()).toEqual({ [SITE]: questions });

      expect(await failing('get', isCompetitorReport, () => recovery(15, fetchImpl, questions, hosted))).toMatchObject({ attempted: 0, repairDiscoveryFailed: true });
      expect(await owed()).toEqual({ [SITE]: questions });
      expect(take(QUESTIONS)).toEqual([]);

      expect(await recovery(16, fetchImpl, questions, hosted)).toMatchObject({ attempted: 1, succeeded: 1, outcomes: [{ report: 'competitor-questions', reportDate: '2026-08-10' }] });
      expect(take(QUESTIONS)).toHaveLength(1);
      expect(await owed()).toBeNull();
    });

  it.each([false, true])('keeps half-bought terms owed when a saved answer cannot be read, and the next recovery buys only the missing ones (customer server: %s)', async (hosted) => {
    await saveCap();
    const { fetchImpl, take } = provider(), terms = ['competitor-terms'], mode = hosted ? HOSTED : {};
    await sweep(0, fetchImpl, ['serp-competitors'], mode);
    const dead = cutUplink(fetchImpl);
    await sweep(7, ((input, init) => (String(input).endsWith(TERMS) && take(TERMS).length === 0 ? fetchImpl : dead)(input, init)) as typeof fetch, terms, mode);
    expect(take(TERMS)).toHaveLength(1);
    // The connection was gone before the second request, so it was not paid for.
    await asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');
    expect(await owed()).toEqual({ [SITE]: terms });

    expect(await failing('get', isSavedAnswer, () => recovery(8, fetchImpl, terms, hosted))).toMatchObject({ attempted: 0, repairDiscoveryFailed: true });
    expect(await owed()).toEqual({ [SITE]: terms });
    expect(take(TERMS)).toHaveLength(1);

    expect(await recovery(9, fetchImpl, terms, hosted)).toMatchObject({ attempted: 1, succeeded: 1, outcomes: [{ report: 'competitor-terms', reportDate: '2026-08-03' }] });
    expect(take(TERMS).map(({ target1 }) => target1)).toEqual([...new Set(take(TERMS).map(({ target1 }) => target1))]);
    expect(take(TERMS)).toHaveLength(3);
    expect(await owed()).toBeNull();
  });

  it('keeps a half-bought search panel owed on a standalone server when a saved answer cannot be read, and buys no search twice', async () => {
    await saveCap();
    const { fetchImpl, asked } = provider(), panel = ['serp-panel'];
    const searches = () => asked.filter(({ path }) => path.startsWith('/serp/')).map(({ task }) => JSON.stringify(task));
    const dead = cutUplink(fetchImpl);
    await sweep(0, ((input, init) => (searches().length === 0 ? fetchImpl : dead)(input, init)) as typeof fetch, panel);
    expect(searches()).toHaveLength(1);
    await asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');
    expect(await owed()).toEqual({ [SITE]: panel });

    expect(await failing('get', isSavedAnswer, () => recovery(1, fetchImpl, panel, false))).toMatchObject({ attempted: 0, repairDiscoveryFailed: true });
    expect(await owed()).toEqual({ [SITE]: panel });
    expect(searches()).toHaveLength(1);

    expect(await recovery(2, fetchImpl, panel, false)).toMatchObject({ attempted: 1, succeeded: 1, outcomes: [{ report: 'serp-panel' }] });
    expect(searches().length).toBeGreaterThan(1);
    expect(new Set(searches()).size).toBe(searches().length);
    expect(await owed()).toBeNull();
  });

  it('records a list as failed in the last part of a collection when the competitor report cannot be read, and leaves it to a later part before', async () => {
    await saveCap();
    const { fetchImpl, take } = provider(), questions = ['competitor-questions'];
    await sweep(0, fetchImpl, ['serp-competitors'], HOSTED);
    const refusing = (async () => Response.json({ status_code: 40501, status_message: 'Invalid Field: target.', cost: 0, tasks: [] })) as typeof fetch;
    await sweep(7, refusing, questions, HOSTED);
    const part = (closing: boolean) => failing('get', (key) => key.includes('/serp-competitors/'), () => sweep(14, fetchImpl, questions, { ...HOSTED,
      collection: { dueAt: new Date(NOW + 14 * DAY).toISOString(), part: closing ? 2 : 1, stopAtMs: Infinity, closing } }));
    expect(await part(false)).toMatchObject({ attempted: 0, unfinished: 1, backOff: true, repairDiscoveryFailed: true });
    expect(await part(true)).toMatchObject({ unfinished: 0, failed: 1, outcomes: [{ report: 'competitor-questions', errorCode: 'local_store_failed', costUsd: 0 }] });
    expect(take(QUESTIONS)).toEqual([]);
    expect(await sweep(21, fetchImpl, questions, HOSTED)).toMatchObject({ succeeded: 1 });
  });

  // Every way a collection can start. What it had owed stays owed: a recovery can still finish it from what was paid for.
  const person = (families?: string[]) => runCollectNow(env, { provider: 'dataforseo', assets: [SITE], ...(families ? { families } : {}) },
    { fetchImpl: provider().fetchImpl, nowMs: NOW + 15 * DAY });
  const request = async (families?: string[]) => (await handleSignalCollect(new Request('https://ingest.example/api/signal-collect', {
    method: 'POST', headers: { authorization: `Bearer ${env.OPERATOR_TOKEN}` }, body: JSON.stringify({ asset: SITE, ...(families ? { families } : {}) }) }),
  env, { nowMs: NOW + 15 * DAY, fetchImpl: provider().fetchImpl, login: 'operator-login', password: 'operator-password', retryBackoffMs: [] })).json();
  const LIST = ['competitor-questions'], everySite = { scheduledAssets: undefined };
  const inPart = (closing: boolean) => ({ collection: { dueAt: new Date(NOW + 15 * DAY).toISOString(), part: 2, stopAtMs: Infinity, closing } });
  it.each<[way: string, hosted: boolean, start: (fetchImpl: typeof fetch) => Promise<unknown>, recorded: string | null]>([
    ['the weekly run of a standalone server', false, (fetchImpl) => sweep(15, fetchImpl, [], everySite), 'local_store_failed'],
    ['its start on a later day after a stop', false, (fetchImpl) => sweep(15, fetchImpl, [], { ...everySite, ...inPart(true) }), 'local_store_failed'],
    ['its daily recovery', false, (fetchImpl) => recovery(15, fetchImpl, LIST, false), null],
    ['a part of a customer server\'s weekly collection', true, (fetchImpl) => sweep(15, fetchImpl, LIST, { ...HOSTED, ...inPart(false) }), null],
    ['the last part of it', true, (fetchImpl) => sweep(15, fetchImpl, LIST, { ...HOSTED, ...inPart(true) }), 'local_store_failed'],
    ['its daily recovery', true, (fetchImpl) => recovery(15, fetchImpl, LIST, true), null],
    ['Collect for a site', false, () => person(), 'local_store_failed'],
    ['Collect for the list', false, () => person(LIST), null],
    ['a request for a site', false, () => request(), 'local_store_failed'],
    ['a request for the list', false, () => request(LIST), null],
    ['a run whose login is missing', false, (fetchImpl) => sweep(15, fetchImpl, [], { ...everySite, login: '' }), 'config_missing'],
    ['a run whose monthly cap is used up', false, (fetchImpl) => sweep(15, fetchImpl, [], { ...everySite, monthlyCapUsd: 0.01 }), 'budget_exhausted'],
  ])('%s keeps an owed list that cannot be checked (customer server: %s)', async (_way, hosted, start, recorded) => {
    await saveCap();
    const { fetchImpl, take } = provider(), mode = hosted ? HOSTED : {};
    await sweep(0, fetchImpl, ['serp-competitors'], mode);
    const refusing = (async () => Response.json({ status_code: 40501, status_message: 'Invalid Field: target.', cost: 0, tasks: [] })) as typeof fetch;
    await sweep(7, refusing, LIST, mode);
    await sweep(14, cutUplink(fetchImpl), LIST, mode);
    await asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');
    await failing('get', (key) => key.includes('/serp-competitors/'), () => start(cutUplink(fetchImpl, { beaconUp: true, through: () => true })));
    const failures = (await pgAll<{ code: string }>(`SELECT error_code AS code FROM ${ARCHIVE_RUNS}
      WHERE report = 'competitor-questions' AND asset = '${SITE}' AND report_date > '2026-08-03'`)).results.map(({ code }) => code);
    expect(failures).toEqual(recorded === null ? [] : [recorded]);
    expect((await owed())?.[SITE]).toEqual(LIST);
    expect(take(QUESTIONS)).toEqual([]);
    // Once the storage can be read, the next recovery buys it once and nothing is owed.
    expect((await recovery(16, fetchImpl, LIST, hosted)).outcomes).toContainEqual(expect.objectContaining({ report: LIST[0], status: 'success', costUsd: 0.2 }));
    expect((await owed())?.[SITE]).toBeUndefined();
    expect((await recovery(17, fetchImpl, LIST, hosted)).attempted).toBe(0);
    expect(take(QUESTIONS)).toHaveLength(1);
  });

  it('collects half-bought terms once, when a person collects the site while the competitor report cannot be read', async () => {
    await saveCap();
    const { fetchImpl, take } = provider(), terms = ['competitor-terms'], dead = cutUplink(fetchImpl);
    await sweep(0, fetchImpl, ['serp-competitors']);
    await sweep(7, ((input, init) => (String(input).endsWith(TERMS) && take(TERMS).length === 0 ? fetchImpl : dead)(input, init)) as typeof fetch, terms);
    await asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');
    expect(take(TERMS)).toHaveLength(1);

    // The Collect action names no report.
    const pressed = await failing('get', (key) => key.includes('/serp-competitors/'), () =>
      sweep(8, cutUplink(fetchImpl, { beaconUp: true, through: () => true }), [], { scheduledAssets: undefined, scope: { asset: SITE } }));
    expect(pressed.outcomes).toContainEqual(expect.objectContaining({ report: 'competitor-terms', errorCode: 'local_store_failed', costUsd: 0 }));
    expect(await owed()).toEqual({ [SITE]: terms });

    expect(await recovery(9, fetchImpl, terms, false)).toMatchObject({ attempted: 1, succeeded: 1 });
    await sweep(14, fetchImpl, [], { scheduledAssets: undefined });
    const bought = take(TERMS).map(({ target1 }) => target1);
    expect([bought.length, new Set(bought).size]).toEqual([3, 3]);
    expect(await owed()).toBeNull();
  });

  /** While `work` runs, the answer to the second search cannot be saved. `also` names what else cannot be written. */
  const losingSecondAnswer = <T>(work: () => Promise<T>, also: (key: string) => boolean = () => false) => {
    const saved: string[] = [];
    return failing('put', (key) => {
      if (isSavedAnswer(key) && !saved.includes(key)) saved.push(key);
      return key === saved[1] || also(key);
    }, work);
  };
  const boughtOnce = (tasks: Task[]) => expect(tasks.map(({ target1 }) => target1)).toEqual(['first.example', 'second.example', 'third.example']);

  it.each([false, true])('stores the terms when one paid answer cannot be saved, and pays for none twice (customer server: %s)', async (hosted) => {
    await saveCap();
    const { fetchImpl, take } = provider(), mode = hosted ? HOSTED : {}, terms = ['competitor-terms'];
    await sweep(0, fetchImpl, ['serp-competitors'], mode);
    expect((await losingSecondAnswer(() => sweep(7, fetchImpl, terms, mode))).outcomes).toMatchObject([{ status: 'success', costUsd: expect.closeTo(0.072) as number }]);
    expect((await collectNow(7, fetchImpl, terms)).status).toBe(422);
    for (const days of [8, 14]) expect((await sweep(days, fetchImpl, terms, mode)).attempted).toBe(0);
    boughtOnce(take(TERMS));
  });

  it.each([false, true])('pays for no terms twice when neither an answer nor the report can be stored (customer server: %s)', async (hosted) => {
    await saveCap();
    const { fetchImpl, take } = provider(), mode = hosted ? HOSTED : {}, terms = ['competitor-terms'];
    await sweep(0, fetchImpl, ['serp-competitors'], mode);
    expect((await losingSecondAnswer(() => sweep(7, fetchImpl, terms, mode), (key) => !isSavedAnswer(key))).outcomes).toMatchObject([{ errorCode: 'local_store_failed', costUsd: expect.closeTo(0.072) as number }]);
    expect((await collectNow(7, fetchImpl, terms)).status).toBe(422);
    for (const days of [8, 14, 21]) await sweep(days, fetchImpl, terms, mode);
    boughtOnce(take(TERMS));
  });

  it.each([false, true])('finishes the terms at no cost when the storage works again by the end of the run (customer server: %s)', async (hosted) => {
    await saveCap();
    const { fetchImpl, take } = provider(), mode = hosted ? HOSTED : {}, terms = ['competitor-terms'];
    await sweep(0, fetchImpl, ['serp-competitors'], mode);
    let refused = 0;
    expect((await failing('put', (key) => !isSavedAnswer(key) || refused++ === 1, () => sweep(7, fetchImpl, terms, mode))).outcomes)
      .toMatchObject([{ errorCode: 'local_store_failed' }]);
    const finished = await sweep(hosted ? 14 : 7, fetchImpl, terms, mode);
    expect(finished).toMatchObject({ succeeded: 1, costUsd: 0 });
    boughtOnce(take(TERMS));
  });

  // A stop before anything is asked for does not make what was paid for worthless.
  const LOGIN = { login: '' }, CAP = { monthlyCapUsd: 0.04 };
  /** DataForSEO answers every purchase with this and charges nothing. Without a code it is a gateway's own page.
   * With HTTP 200 the code is on the one task in the answer. */
  const refusing = (fetchImpl: typeof fetch, status: number, code?: number) => (async (input: RequestInfo | URL, init?: RequestInit) => !String(input).endsWith(TERMS)
    ? fetchImpl(input, init) : code === undefined ? new Response('<h1>Bad gateway</h1>', { status })
      : Response.json({ status_code: status === 200 ? 20000 : code, status_message: 'Refused.', cost: 0,
        tasks: status === 200 ? [{ status_code: code, status_message: 'Refused.', cost: 0, result: null }] : null }, { status })) as typeof fetch;
  const REFUSALS = [['refuses the login', 401, 40100], ['has no credit for it', 402, 40200], ['takes no more calls', 429, 40202], ['is down', 503, 50301],
    ['runs out of time on one search', 200, 50401], ['has no credit for one search', 200, 40210], ['asks to submit one search again', 200, 40103]] as const;
  /** A recovery that another report made longer than one part. */
  const inTwoParts = async (fetchImpl: typeof fetch, stop: Partial<DataForSeoDumpsOptions>, days = 8) => {
    for (const part of [1, 2]) await recovery(days, fetchImpl, ['competitor-terms'], true, { ...stop,
      collection: { dueAt: new Date(NOW + days * DAY).toISOString(), part, stopAtMs: Infinity, closing: false } });
  };
  it.each<[stop: string, hosted: boolean, start: (fetchImpl: typeof fetch) => Promise<unknown>]>([
    ['the cap stops the daily recovery', false, (fetchImpl) => recovery(8, fetchImpl, ['competitor-terms'], false, CAP)],
    ['the cap stops the daily recovery', true, (fetchImpl) => recovery(8, fetchImpl, ['competitor-terms'], true, CAP)],
    ['the login is missing in the daily recovery', false, (fetchImpl) => recovery(8, fetchImpl, ['competitor-terms'], false, LOGIN)],
    ['the login is missing in the daily recovery', true, (fetchImpl) => recovery(8, fetchImpl, ['competitor-terms'], true, LOGIN)],
    ['the cap stops the first of two parts of the daily recovery', true, (fetchImpl) => inTwoParts(fetchImpl, CAP)],
    ['the login is missing in both parts of the daily recovery', true, (fetchImpl) => inTwoParts(fetchImpl, LOGIN)],
    ...REFUSALS.flatMap(([reason, status, code]) => [false, true].map((hosted): [string, boolean, (fetchImpl: typeof fetch) => Promise<unknown>] =>
      [`DataForSEO ${reason} in the daily recovery`, hosted, (fetchImpl) => recovery(8, refusing(fetchImpl, status, code), ['competitor-terms'], hosted)])),
    ...REFUSALS.map(([reason, status, code]): [string, boolean, (fetchImpl: typeof fetch) => Promise<unknown>] =>
      [`DataForSEO ${reason} in both parts of the daily recovery`, true, (fetchImpl) => inTwoParts(refusing(fetchImpl, status, code), {})]),
    ...[401, 402, 403, 429, 502].map((status): [string, boolean, (fetchImpl: typeof fetch) => Promise<unknown>] =>
      [`a gateway answers ${status} for DataForSEO in the daily recovery`, false, (fetchImpl) => recovery(8, refusing(fetchImpl, status), ['competitor-terms'], false)]),
    ['DataForSEO does not answer in the daily recovery', false, (fetchImpl) => recovery(8, ((input, init) =>
      String(input).endsWith(TERMS) ? Promise.reject(new DOMException('The operation timed out.', 'TimeoutError')) : fetchImpl(input, init)) as typeof fetch, ['competitor-terms'], false)],
    ['the cap stops a person', false, (fetchImpl) => sweep(8, fetchImpl, [], { scheduledAssets: undefined, scope: { asset: SITE }, ...CAP })],
    ['the login is missing when a person collects', false, (fetchImpl) => sweep(8, fetchImpl, [], { scheduledAssets: undefined, scope: { asset: SITE }, ...LOGIN })],
  ])('finishes half-bought terms after %s (customer server: %s)', async (_stop, hosted, start) => {
    await saveCap();
    const { fetchImpl, take } = provider(), terms = ['competitor-terms'], mode = hosted ? HOSTED : {}, dead = cutUplink(fetchImpl);
    await sweep(0, fetchImpl, ['serp-competitors'], mode);
    await sweep(7, ((input, init) => (String(input).endsWith(TERMS) && take(TERMS).length === 0 ? fetchImpl : dead)(input, init)) as typeof fetch, terms, mode);
    await asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');
    expect(take(TERMS)).toHaveLength(1);

    await start(cutUplink(fetchImpl, { beaconUp: true, through: () => true }));
    expect(take(TERMS)).toHaveLength(1);
    expect((await owed())?.[SITE]).toEqual(terms);

    expect((await recovery(9, fetchImpl, terms, hosted)).outcomes).toContainEqual(expect.objectContaining({ report: 'competitor-terms', status: 'success' }));
    expect((await owed())?.[SITE]).toBeUndefined();
    await sweep(14, fetchImpl, terms, mode);
    boughtOnce(take(TERMS));
  });

  it('buys a search again in a later part of the daily recovery when DataForSEO had failed on it before the outage', async () => {
    await saveCap();
    const { fetchImpl, take } = provider(), terms = ['competitor-terms'], dead = cutUplink(fetchImpl), failing = refusing(fetchImpl, 200, 50401);
    await sweep(0, fetchImpl, ['serp-competitors'], HOSTED);
    let asked = 0;
    await sweep(7, ((input, init) => (!String(input).endsWith(TERMS) ? dead : [fetchImpl, failing][asked++] ?? dead)(input, init)) as typeof fetch, terms, HOSTED);
    await asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');
    expect([take(TERMS).length, (await owed())?.[SITE]]).toEqual([1, terms]);
    expect((await recovery(8, fetchImpl, terms, true, { collection: { dueAt: new Date(NOW + 8 * DAY).toISOString(), part: 2, stopAtMs: Infinity, closing: false } })).outcomes)
      .toMatchObject([{ status: 'success' }]);
    boughtOnce(take(TERMS));
  });

  it.each([false, true])('stores owed terms without a competitor that DataForSEO refuses, and buys nothing again (customer server: %s)', async (hosted) => {
    await saveCap();
    const { fetchImpl, take } = provider({ refuses: 'second.example' }), terms = ['competitor-terms'], mode = hosted ? HOSTED : {}, dead = cutUplink(fetchImpl);
    await sweep(0, fetchImpl, ['serp-competitors'], mode);
    await sweep(7, ((input, init) => (String(input).endsWith(TERMS) && take(TERMS).length === 0 ? fetchImpl : dead)(input, init)) as typeof fetch, terms, mode);
    await asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');
    expect((await recovery(8, fetchImpl, terms, hosted)).outcomes).toMatchObject([{ status: 'success' }]);
    expect((await owed())?.[SITE]).toBeUndefined();
    await sweep(14, fetchImpl, terms, mode);
    boughtOnce(take(TERMS));
  });

  it.each([false, true])('keeps half-bought terms owed until a week after their date, and no longer (customer server: %s)', async (hosted) => {
    await saveCap();
    const { fetchImpl, take } = provider(), terms = ['competitor-terms'], mode = hosted ? HOSTED : {}, dead = cutUplink(fetchImpl);
    await sweep(0, fetchImpl, ['serp-competitors'], mode);
    await sweep(7, ((input, init) => (String(input).endsWith(TERMS) && take(TERMS).length === 0 ? fetchImpl : dead)(input, init)) as typeof fetch, terms, mode);
    await asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');
    await recovery(13, fetchImpl, terms, hosted, LOGIN);
    expect((await owed())?.[SITE]).toEqual(terms);
    await recovery(14, fetchImpl, terms, hosted, LOGIN);
    expect((await owed())?.[SITE]).toBeUndefined();
    expect(take(TERMS)).toHaveLength(1);
  });

  it('stores a list short when a rate limit stops the weekly run in parts, and buys nothing of it again', async () => {
    await saveCap();
    const { fetchImpl, take } = provider(), terms = ['competitor-terms'], limited = refusing(fetchImpl, 429, 40202);
    await sweep(0, fetchImpl, ['serp-competitors'], HOSTED);
    for (const part of [1, 2]) await sweep(7, ((input, init) => (take(TERMS).length < 1 ? fetchImpl : limited)(input, init)) as typeof fetch, terms,
      { ...HOSTED, collection: { dueAt: new Date(NOW + 7 * DAY).toISOString(), part, stopAtMs: Infinity, closing: false } });
    await sweep(14, fetchImpl, terms, HOSTED);
    expect(take(TERMS).map(({ target1 }) => target1)).toEqual(['first.example']);
  });

  it.each<[stop: string, hosted: boolean, stopped: (fetchImpl: typeof fetch) => typeof fetch]>([false, true].flatMap((hosted) => [
    ['a rate limit', hosted, (fetchImpl) => refusing(fetchImpl, 429, 40202)],
    ['an error on one search', hosted, (fetchImpl) => refusing(fetchImpl, 200, 50401)]]))(
    'finishes a list that %s stops in the middle of the weekly run the next day, and pays for no search twice (customer server: %s)', async (_stop, hosted, stopped) => {
      await saveCap();
      const { fetchImpl, take } = provider(), terms = ['competitor-terms'], mode = hosted ? { ...HOSTED, recoveryFollows: true } : {};
      const halfway = ((input, init) => (take(TERMS).length < 1 ? fetchImpl : stopped(fetchImpl))(input, init)) as typeof fetch;
      await sweep(0, fetchImpl, ['serp-competitors'], mode);
      for (const part of hosted ? [1, 2] : [1]) await sweep(7, halfway, terms,
        { ...mode, ...(hosted ? { collection: { dueAt: new Date(NOW + 7 * DAY).toISOString(), part, stopAtMs: Infinity, closing: false } } : {}) });
      expect([take(TERMS).length, await owed()]).toEqual([1, null]);

      expect((await recovery(8, fetchImpl, terms, hosted)).outcomes).toMatchObject([{ status: 'success', reportDate: '2026-08-03' }]);
      expect((await recovery(9, fetchImpl, terms, hosted)).attempted).toBe(0);
      await sweep(14, fetchImpl, terms, mode);
      boughtOnce(take(TERMS));
    });

  it('stores a list without the one competitor that DataForSEO still fails on at the end of the week', async () => {
    const { fetchImpl, take } = provider(), terms = ['competitor-terms'], failing = refusing(fetchImpl, 200, 50401);
    const never = ((input, init) => (String(init?.body).includes('second.example') ? failing : fetchImpl)(input, init)) as typeof fetch;
    await sweep(0, fetchImpl, ['serp-competitors']);
    await sweep(7, never, terms);
    for (const day of [8, 9, 10, 11, 12]) expect((await recovery(day, never, terms, false)).outcomes).toMatchObject([{ errorCode: 'dataforseo_task_50401' }]);
    expect((await recovery(13, never, terms, false)).outcomes).toMatchObject([{ status: 'success', reportDate: '2026-08-03' }]);
    await sweep(14, never, terms);
    expect(take(TERMS).map(({ target1 }) => target1)).toEqual(['first.example', 'third.example']);
  });

  it.each([false, true])('finishes half-bought reports of two days one after the other (customer server: %s)', async (hosted) => {
    await saveCap();
    const { fetchImpl, asked, take } = provider(), live = { serpPanelDelivery: 'live' as const }, mode = { ...live, ...(hosted ? { ...HOSTED, recoveryFollows: true } : {}) };
    const searches = () => asked.filter(({ path }) => SERP_PATH.endsWith(path)).map(({ task }) => JSON.stringify(task));
    const limited = (async () => Response.json({ status_code: 40202, status_message: 'Refused.', cost: 0, tasks: null }, { status: 429 })) as typeof fetch;
    const daily = async (days: number) => (await recovery(days, fetchImpl, ['competitor-terms', 'serp-panel'], hosted, live)).outcomes;
    await sweep(0, fetchImpl, ['serp-competitors'], mode);
    await sweep(7, ((input, init) => (take(TERMS).length < 1 ? fetchImpl : limited)(input, init)) as typeof fetch, ['competitor-terms'], mode);
    await sweep(8, ((input, init) => (searches().length < 3 ? fetchImpl : limited)(input, init)) as typeof fetch, ['serp-panel'], mode);
    expect([take(TERMS).length, searches().length]).toEqual([1, 3]);

    expect(await daily(9)).toMatchObject([{ report: 'competitor-terms', reportDate: '2026-08-03', status: 'success' }]);
    expect(await daily(10)).toMatchObject([{ report: 'serp-panel', reportDate: '2026-08-04', status: 'success' }]);
    expect(await daily(11)).toEqual([]);
    boughtOnce(take(TERMS));
    expect(searches().length).toBeGreaterThan(3);
    expect(new Set(searches()).size).toBe(searches().length);
  });

  it.each([[401, 40100, false, false], [401, 40100, true, false], [401, 40100, true, true], [429, 40202, true, true]])(
    'goes on the next day with a list that is refused with %i halfway in its new week (code %i, customer server: %s, in parts: %s)', async (status, code, hosted, parts) => {
      await saveCap();
      const { fetchImpl, take } = provider(), terms = ['competitor-terms'], mode = hosted ? HOSTED : {};
      /** DataForSEO answers until this many searches are paid for, and then does something else. */
      const until = (bought: number, then: typeof fetch) =>
        ((input, init) => (String(input).endsWith(TERMS) && take(TERMS).length < bought ? fetchImpl : then)(input, init)) as typeof fetch;
      const daily = (days: number, answers: typeof fetch) => parts ? inTwoParts(answers, {}, days) : recovery(days, answers, terms, hosted);
      await sweep(0, fetchImpl, ['serp-competitors'], mode);
      await sweep(7, until(1, cutUplink(fetchImpl)), terms, mode);
      await asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');
      expect((await owed())?.[SITE]).toEqual(terms);

      // The week is over: the first search is bought again under the new date, and only once.
      for (const days of [14, 15, 16]) {
        await daily(days, until(2, refusing(fetchImpl, status, code)));
        expect([take(TERMS).length, (await owed())?.[SITE]]).toEqual([2, terms]);
      }
      await daily(17, fetchImpl);
      expect((await owed())?.[SITE]).toBeUndefined();
      await sweep(21, fetchImpl, terms, mode);
      expect(take(TERMS).map(({ target1 }) => target1)).toEqual(['first.example', 'first.example', 'second.example', 'third.example']);
    });

  it('leaves what another run saved for a search when its own answer could not be saved', async () => {
    const { fetchImpl } = provider(), others = 'the answer of the run that took over';
    await sweep(0, fetchImpl, ['serp-competitors']);
    const put = env.RAW_SIGNALS.put.bind(env.RAW_SIGNALS);
    let taken: string | undefined;
    const broken = vi.spyOn(env.RAW_SIGNALS, 'put').mockImplementation((async (key: string, value: string, options?: R2PutOptions) => {
      if (taken !== undefined || !isSavedAnswer(key)) return put(key, value, options);
      taken = key;
      await put(key, others);
      throw new Error('Synthetic storage write failure');
    }) as never);
    try { await sweep(7, fetchImpl, ['competitor-terms']); } finally { broken.mockRestore(); }
    expect(await (await env.RAW_SIGNALS.get(taken!))?.text()).toBe(others);
  });

  /** Every search gets this answer, on the one task in it or on the whole. */
  const answersAll = (code: number, onTask: boolean) => (async () => Response.json(onTask
    ? { status_code: 20000, cost: 0, tasks: [{ status_code: code, status_message: 'Refused.', cost: 0, result: null }] }
    : { status_code: code, status_message: 'Refused.', cost: 0, tasks: null })) as typeof fetch;
  it.each<[stop: string, hosted: boolean, more: Partial<DataForSeoDumpsOptions>, instead?: typeof fetch]>([
    ['the cap', false, { monthlyCapUsd: 0.02 }],
    ...[false, true].flatMap((hosted): [string, boolean, Partial<DataForSeoDumpsOptions>, typeof fetch][] => [
      ['missing credit', hosted, {}, answersAll(40210, false)], ['missing credit, named on each search,', hosted, {}, answersAll(40210, true)],
      ['the rate limit, named on each search,', hosted, {}, answersAll(40202, true)]]),
  ])('finishes a half-bought search panel after %s stops the daily recovery (customer server: %s)', async (_stop, hosted, more, instead) => {
    await saveCap();
    const { fetchImpl, asked } = provider(), panel = ['serp-panel'], live = { serpPanelDelivery: 'live' as const }, dead = cutUplink(fetchImpl);
    const searches = () => asked.filter(({ path }) => SERP_PATH.endsWith(path)).map(({ task }) => JSON.stringify(task));
    await sweep(7, ((input, init) => (searches().length < 3 ? fetchImpl : dead)(input, init)) as typeof fetch, panel, { ...live, ...(hosted ? HOSTED : {}) });
    await asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');
    const daily = (days: number, answers: typeof fetch, part: number, options: Partial<DataForSeoDumpsOptions>) => recovery(days, answers, panel, hosted, { ...live, ...options,
      ...(hosted ? { collection: { dueAt: new Date(NOW + days * DAY).toISOString(), part, stopAtMs: Infinity, closing: false } } : {}) });
    for (const part of hosted ? [1, 2] : [1]) await daily(8, instead ?? fetchImpl, part, more);
    expect([searches().length, (await owed())?.[SITE]]).toEqual([3, panel]);
    expect((await daily(9, fetchImpl, 1, {})).outcomes).toMatchObject([{ status: 'success' }]);
    expect(await owed()).toBeNull();
    expect(searches().length).toBeGreaterThan(3);
    expect(new Set(searches()).size).toBe(searches().length);
  });

  // Only a run that no daily recovery follows saves such a failure.
  it('saves an answer once more in place of the failure that the run began with', async () => {
    await saveCap();
    const { fetchImpl, take } = provider(), terms = ['competitor-terms'], dead = cutUplink(fetchImpl);
    const inTurn = (...answers: (typeof fetch)[]) => ((input, init) => (String(input).endsWith(TERMS) ? answers.shift() ?? dead : fetchImpl)(input, init)) as typeof fetch;
    await sweep(0, fetchImpl, ['serp-competitors'], HOSTED);
    const first = inTurn(fetchImpl, refusing(fetchImpl, 200, 50401));
    await sweep(7, ((input, init) => (String(input).endsWith(TERMS) ? first : dead)(input, init)) as typeof fetch, terms, HOSTED);
    await asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');
    expect((await owed())?.[SITE]).toEqual(terms);

    let refused = 0;
    await failing('put', (key) => isSavedAnswer(key) && refused++ === 0, () => recovery(8, inTurn(fetchImpl, refusing(fetchImpl, 429, 40202)), terms, true));
    expect(refused).toBe(2);
    expect((await recovery(9, fetchImpl, terms, true)).outcomes).toMatchObject([{ status: 'success' }]);
    boughtOnce(take(TERMS));
  });

  it.each([LOGIN, CAP])('leaves a list that nothing was paid for to the next weekly run after a stop (%o)', async (stop) => {
    await saveCap();
    const { fetchImpl, take } = provider(), terms = ['competitor-terms'];
    await sweep(0, fetchImpl, ['serp-competitors']);
    await sweep(7, cutUplink(fetchImpl), terms);
    await asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');
    expect((await owed())?.[SITE]).toEqual(terms);
    await recovery(8, cutUplink(fetchImpl, { beaconUp: true, through: () => true }), terms, false, stop);
    expect(await owed()).toBeNull();
    expect((await sweep(14, fetchImpl, terms)).succeeded).toBe(1);
    boughtOnce(take(TERMS));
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
    // A request for everything the site is due counts the list as failed and collects the rest.
    const everything = await (await unread(() => collectNow(14, fetchImpl))).json() as { families: string[]; failed: number; succeeded: number; outcomes: { report: string; errorCode: string | null }[] };
    expect(everything.families).toContain('competitor-questions');
    expect(everything.outcomes).toContainEqual(expect.objectContaining({ report: 'competitor-questions', errorCode: 'local_store_failed', costUsd: 0 }));
    expect(everything.failed).toBe(everything.outcomes.filter(({ errorCode }) => errorCode !== null).length);
    expect(everything.succeeded).toBeGreaterThan(0);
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
