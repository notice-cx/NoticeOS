// The two lists about competitors: terms they rank for and questions whose AI
// answer names them. Both start from the competitor report of an earlier day.
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { DATAFORSEO_CHECKPOINT_PREFIX, DATAFORSEO_COMPETITOR_REPORTS, runDataForSeoDumps, runDataForSeoRecovery, type DataForSeoDumpsOptions } from '../src/dataforseo-dumps.js';
import { forgetConfigCache, seedConfigDocuments } from '../src/config-store.js';
import { putCredential, resolveCredential } from '../src/credentials.js';
import { runCustomerDataForSeo } from '../src/customer-dataforseo.js';
import { runCollectNow } from '../src/dispatch.js';
import { openEgressLaneRecord } from '../src/egress.js';
import { handleSignalCollect } from '../src/routes/signal-collect.js';
import { NOW, PANEL_QUERIES, panelCallCount, providerFetch, resetWithFernsLaunched, SERP_PATH, withoutPlans } from './dataforseo-dumps-fixture';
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
    // The terms may cost $0.072 and the questions $0.25, and $0.012 of this cap is spent.
    const capped = await sweep(4, fetchImpl, ALL, { monthlyCapUsd: 0.08 });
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
  const HOSTED_AND_DAILY = { ...HOSTED, recoveryFollows: true };
  const saveCap = () => seedConfigDocuments(env, { documents: { 'config/constants.json': { monthly_caps: { data_usd: 25 } } }, actor: 'config:seed' }, NOW);
  const collectNow = (days: number, fetchImpl: typeof fetch, families?: string[]) => handleSignalCollect(new Request('https://ingest.example/api/signal-collect', {
    method: 'POST', headers: { authorization: `Bearer ${env.OPERATOR_TOKEN}` }, body: JSON.stringify({ asset: SITE, families }) }),
  env, { nowMs: NOW + days * DAY, fetchImpl, login: 'operator-login', password: 'operator-password', retryBackoffMs: [] });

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

    const warned = vi.spyOn(console, 'warn');
    expect(await failing('get', isSavedAnswer, () => recovery(8, fetchImpl, terms, hosted))).toMatchObject({ attempted: 0, repairDiscoveryFailed: true });
    const entries = warned.mock.calls.map(([line]) => String(line));
    warned.mockRestore();
    expect(entries).toContainEqual(expect.stringContaining(
      `{"event":"dataforseo_saved_answers_unread","asset":"${SITE}","report":"competitor-terms","reportDate":"2026-08-03","code":`));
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

  it.each([[0.05, 0, false], [0.05, 0, true], [0.27, 3, false], [0.27, 3, true]])('starts the terms only when a cap of $%s has room for all of them: %i bought (customer server: %s)', async (monthlyCapUsd, bought, hosted) => {
    await saveCap();
    const { fetchImpl, take } = provider(), mode = hosted ? HOSTED : {}, terms = ['competitor-terms'];
    await sweep(0, fetchImpl, ['serp-competitors'], mode);
    expect((await sweep(7, fetchImpl, terms, { ...mode, monthlyCapUsd })).outcomes)
      .toMatchObject([{ errorCode: bought ? null : 'budget_exhausted', costUsd: expect.closeTo(bought * 0.024) as number }]);
    expect(take(TERMS)).toHaveLength(bought);
    await sweep(14, fetchImpl, terms, mode);
    boughtOnce(take(TERMS));
  });

  it.each([[0.071, 0], [0.072, 3]])('starts the terms from a press of Collect now only when a cap of $%s has room for all of them: %i bought', async (data_usd, bought) => {
    const { fetchImpl, take } = provider();
    await sweep(0, fetchImpl, ['serp-competitors'], { monthlyCapUsd: 25 });
    const cap = async (usd: number) => {
      expect((await seedConfigDocuments(env, { documents: { 'config/constants.json': { monthly_caps: { data_usd: usd } } },
        actor: 'config:seed', force: ['config/constants.json'], reason: 'fixture' }, NOW)).ok).toBe(true);
      forgetConfigCache();
    };
    await cap(data_usd);
    onTestFinished(() => cap(25));
    expect(await runCollectNow(env, { provider: 'dataforseo', assets: [SITE], families: ['competitor-terms'] }, { fetchImpl, nowMs: NOW + 7 * DAY }))
      .toMatchObject(bought ? { ok: true, sites: [{ asset: SITE, outcome: 'collected' }] } : { ok: false, error: 'over-cap' });
    expect(take(TERMS)).toHaveLength(bought);
  });

  // A stop before anything is asked for does not make what was paid for worthless.
  const LOGIN = { login: '' }, CAP = { monthlyCapUsd: 0.04 };
  /** DataForSEO answers every purchase with this, and charges nothing unless told. Without a code it is a gateway's own page.
   * With HTTP 200 the code is on the one task in the answer. */
  const refusing = (fetchImpl: typeof fetch, status: number, code?: number, cost = 0) => (async (input: RequestInfo | URL, init?: RequestInit) => !String(input).endsWith(TERMS)
    ? fetchImpl(input, init) : code === undefined ? new Response('<h1>Bad gateway</h1>', { status })
      : Response.json({ status_code: status === 200 ? 20000 : code, status_message: 'Refused.', cost,
        tasks: status === 200 ? [{ status_code: code, status_message: 'Refused.', cost, result: null }] : null }, { status })) as typeof fetch;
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
  ])('finishes half-bought terms after %s (customer server: %s)', async (stop, hosted, start) => {
    await saveCap();
    const { fetchImpl, take } = provider(), terms = ['competitor-terms'], mode = hosted ? HOSTED : {}, dead = cutUplink(fetchImpl);
    await sweep(0, fetchImpl, ['serp-competitors'], mode);
    await sweep(7, ((input, init) => (String(input).endsWith(TERMS) && take(TERMS).length === 0 ? fetchImpl : dead)(input, init)) as typeof fetch, terms, mode);
    await asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');
    expect(take(TERMS)).toHaveLength(1);

    await start(cutUplink(fetchImpl, { beaconUp: true, through: () => true }));
    expect(take(TERMS)).toHaveLength(1);
    // A person's collection leaves the list to the recovery, which finds it by its own record.
    expect((await owed())?.[SITE]).toEqual(stop.includes('person') ? undefined : terms);

    expect((await recovery(9, fetchImpl, terms, hosted)).outcomes).toContainEqual(expect.objectContaining({ report: 'competitor-terms', status: 'success' }));
    expect((await owed())?.[SITE]).toBeUndefined();
    await sweep(14, fetchImpl, terms, mode);
    boughtOnce(take(TERMS));
  });

  it.each([[0.071, 1, false], [0.071, 1, true], [0.072, 3, false], [0.072, 3, true]])('goes on with half-bought terms only when a cap of $%s has room for the two still missing: %i bought (customer server: %s)', async (monthlyCapUsd, bought, hosted) => {
    await saveCap();
    const { fetchImpl, take } = provider(), terms = ['competitor-terms'], limited = refusing(fetchImpl, 429, 40202);
    await sweep(0, fetchImpl, ['serp-competitors'], hosted ? HOSTED : {});
    await sweep(7, ((input, init) => (take(TERMS).length < 1 ? fetchImpl : limited)(input, init)) as typeof fetch, terms, hosted ? HOSTED_AND_DAILY : {});
    // $0.024 is spent in this month.
    await recovery(8, fetchImpl, terms, hosted, { monthlyCapUsd });
    expect(take(TERMS)).toHaveLength(bought);
    await recovery(9, fetchImpl, terms, hosted);
    await sweep(14, fetchImpl, terms, hosted ? HOSTED_AND_DAILY : {});
    boughtOnce(take(TERMS));
  });

  it.each([['fails at DataForSEO', false], ['fails at DataForSEO', true], ['gets no answer', true], ['gets an error page of a gateway', true]] as const)(
    'buys the other searches of an owed panel when one %s (customer server: %s)', async (fault, hosted) => {
      await saveCap();
      const { fetchImpl, asked } = provider(), panel = ['serp-panel'], live = { serpPanelDelivery: 'live' as const }, dead = cutUplink(fetchImpl);
      const searches = () => asked.filter(({ path }) => SERP_PATH.endsWith(path)).map(({ task }) => JSON.stringify(task));
      await sweep(0, ((input, init) => (searches().length === 0 ? fetchImpl : dead)(input, init)) as typeof fetch, panel, { ...live, ...(hosted ? HOSTED : {}) });
      await asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');
      expect([searches().length, await owed()]).toEqual([1, { [SITE]: panel }]);

      let failed: string | undefined;
      const oneFails = ((input, init) => {
        if (!String(input).endsWith(SERP_PATH)) return fetchImpl(input, init);
        failed ??= String(init?.body);
        if (failed !== init?.body) return fetchImpl(input, init);
        return fault === 'gets no answer' ? Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'))
          : fault === 'gets an error page of a gateway' ? Promise.resolve(new Response('<h1>Bad gateway</h1>', { status: 502 }))
          : Promise.resolve(Response.json({ status_code: 20000, cost: 0, tasks: [{ status_code: 50401, status_message: 'Timed out.', cost: 0, result: null }] }));
      }) as typeof fetch;
      const { outcomes } = await recovery(1, oneFails, panel, hosted, { ...live,
        ...(hosted ? { collection: { dueAt: new Date(NOW + DAY).toISOString(), part: 1, stopAtMs: Infinity, closing: false } } : {}) });
      expect(outcomes).toMatchObject([{ report: 'serp-panel', status: 'success' }]);
      expect(searches()).toHaveLength(panelCallCount(PANEL_QUERIES) - 1);
      expect(await owed()).toBeNull();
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

  it.each([false, true])('keeps half-bought terms owed for two weeks, and no longer (customer server: %s)', async (hosted) => {
    await saveCap();
    const { fetchImpl, take } = provider(), terms = ['competitor-terms'], mode = hosted ? HOSTED : {}, dead = cutUplink(fetchImpl);
    await sweep(0, fetchImpl, ['serp-competitors'], mode);
    await sweep(7, ((input, init) => (String(input).endsWith(TERMS) && take(TERMS).length === 0 ? fetchImpl : dead)(input, init)) as typeof fetch, terms, mode);
    await asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');
    for (const day of [14, 21]) await recovery(day, fetchImpl, terms, hosted, LOGIN);
    expect((await owed())?.[SITE]).toEqual(terms);
    await recovery(22, fetchImpl, terms, hosted, LOGIN);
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
      const { fetchImpl, take } = provider(), terms = ['competitor-terms'], mode = hosted ? HOSTED_AND_DAILY : {};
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

  const timesOut = (async () => { throw new DOMException('The operation timed out.', 'TimeoutError'); }) as typeof fetch;
  // A customer's server never sends a request without an answer again.
  it.each<[failure: string, competitor: string, hosted: boolean, storedOn: number, instead: (fetchImpl: typeof fetch) => typeof fetch]>([
    ['refuses as invalid', 'second.example', false, 7, (fetchImpl) => refusing(fetchImpl, 200, 40501)],
    ['fails on', 'second.example', false, 13, (fetchImpl) => refusing(fetchImpl, 200, 50401)],
    ...[false, true].flatMap((hosted): [string, string, boolean, number, (fetchImpl: typeof fetch) => typeof fetch][] => [
      ['fails on', 'first.example', hosted, 13, (fetchImpl) => refusing(fetchImpl, 200, 50401)],
      ['asks to submit again', 'first.example', hosted, 13, (fetchImpl) => refusing(fetchImpl, 200, 40103)],
      ['charges for and fails on', 'third.example', hosted, 13, (fetchImpl) => refusing(fetchImpl, 200, 50401, 0.024)],
      ['never answers for', 'first.example', hosted, hosted ? 7 : 13, () => timesOut],
      ['refuses as invalid', 'first.example', hosted, 7, (fetchImpl) => refusing(fetchImpl, 400, 40501)],
      ['answers with an error page for', 'first.example', hosted, hosted ? 8 : 13, (fetchImpl) => refusing(fetchImpl, 502)]]),
  ])('stores a list without the one competitor that DataForSEO %s, %s, at the end of the week, and asks for it once a day (customer server: %s, stored on day %i)',
    async (failure, competitor, hosted, storedOn, instead) => {
      await saveCap();
      const { fetchImpl: answers, take } = provider(), terms = ['competitor-terms'], mode = hosted ? HOSTED_AND_DAILY : {}, retries = { retryBackoffMs: /^(?:charges|never)/u.test(failure) ? [0, 0] : [] };
      const fetchImpl = cutUplink(answers, { beaconUp: true, through: () => true }), asked: number[] = [];
      const run = async (day: number) => {
        const never = ((input, init) => {
          if (!String(input).endsWith(TERMS) || !String(init?.body).includes(competitor)) return fetchImpl(input, init);
          asked.push(day);
          return instead(fetchImpl)(input, init);
        }) as typeof fetch;
        return day % 7 === 0 ? await sweep(day, never, terms, { ...mode, ...retries }) : await recovery(day, never, terms, hosted, retries);
      };
      await sweep(0, fetchImpl, ['serp-competitors'], mode);
      for (const day of [7, 8, 9, 10, 11, 12, 13].filter((one) => one < storedOn)) expect((await run(day)).outcomes).toMatchObject([{ status: 'error', reportDate: '2026-08-03' }]);
      expect((await run(storedOn)).outcomes).toMatchObject([{ status: 'success', reportDate: '2026-08-03', providerRows: 2 }]);
      for (const day of [9, 14].filter((one) => one > storedOn)) expect((await run(day)).attempted).toBe(0);
      expect(take(TERMS).map(({ target1 }) => target1)).toEqual(['first.example', 'second.example', 'third.example'].filter((one) => one !== competitor));
      expect(asked).toEqual(storedOn === 13 ? [7, 8, 9, 10, 11, 12, 13] : [7]);
    });

  it.each([false, true])('starts a list again in the next weekly run when DataForSEO charged for its only search and never answered it (customer server: %s)', async (hosted) => {
    await saveCap();
    const { fetchImpl, take } = provider({ rivals: () => [footprint('first.example', 400, 2_000)] }), terms = ['competitor-terms'], mode = hosted ? HOSTED_AND_DAILY : {}, charged = refusing(fetchImpl, 200, 50401, 0.024);
    let asked = 0;
    const failing = ((input, init) => { if (String(input).endsWith(TERMS)) asked += 1; return charged(input, init); }) as typeof fetch;
    await sweep(0, fetchImpl, ['serp-competitors'], mode);
    expect((await sweep(7, failing, terms, { ...mode, retryBackoffMs: [0] })).outcomes).toMatchObject([{ status: 'error', errorCode: 'dataforseo_task_50401', costUsd: expect.closeTo(0.048) as number }]);
    for (const day of [8, 13]) expect((await recovery(day, failing, terms, hosted)).attempted).toBe(0);
    expect(asked).toBe(2);
    expect((await sweep(14, fetchImpl, terms, mode)).outcomes).toMatchObject([{ status: 'success', reportDate: '2026-08-10', providerRows: 1 }]);
    await sweep(21, fetchImpl, terms, mode);
    expect(take(TERMS)).toHaveLength(1);
  });

  it.each([false, true])('goes on with a list the next day when only the second try of its last search was answered (customer server: %s)', async (hosted) => {
    await saveCap();
    const { fetchImpl, take } = provider(), terms = ['competitor-terms'], mode = hosted ? HOSTED_AND_DAILY : {}, charged = refusing(fetchImpl, 200, 50401, 0.024);
    let asked = 0;
    const failing = ((input, init) => (String(input).endsWith(TERMS) && ++asked <= 3 ? charged : fetchImpl)(input, init)) as typeof fetch;
    await sweep(0, fetchImpl, ['serp-competitors'], mode);
    expect((await sweep(7, failing, terms, { ...mode, retryBackoffMs: [0] })).outcomes).toMatchObject([{ status: 'error', errorCode: 'dataforseo_task_50401' }]);
    expect([asked, take(TERMS).map(({ target1 }) => target1)]).toEqual([4, ['third.example']]);
    expect((await recovery(8, fetchImpl, terms, hosted)).outcomes).toMatchObject([{ status: 'success', reportDate: '2026-08-03', providerRows: 3 }]);
    expect(take(TERMS).map(({ target1 }) => target1)).toEqual(['third.example', 'first.example', 'second.example']);
  });

  it.each([false, true])('asks once a day for a search that DataForSEO charges for when the only answer of the list cannot be used (customer server: %s)', async (hosted) => {
    await saveCap();
    const { fetchImpl } = provider({ rivals: () => RIVALS.slice(1, 3) }), terms = ['competitor-terms'], mode = hosted ? HOSTED_AND_DAILY : {}, charged = refusing(fetchImpl, 200, 50401, 0.024);
    const asked: string[] = [];
    const failing = ((input, init) => {
      if (!String(input).endsWith(TERMS)) return fetchImpl(input, init);
      asked.push(String(init?.body).includes('first.example') ? 'first' : 'second');
      return asked.at(-1) === 'second' ? charged(input, init)
        : Promise.resolve(Response.json({ status_code: 20000, cost: 0.024, tasks: [{ status_code: 20000, cost: 0.024, result_count: 1, result: [] }] }));
    }) as typeof fetch;
    await sweep(0, fetchImpl, ['serp-competitors'], mode);
    await sweep(7, failing, terms, mode);
    for (const day of [8, 9]) await recovery(day, failing, terms, hosted, { retryBackoffMs: [0, 0] });
    expect(asked).toEqual(['first', 'second', 'second', 'second']);
  });

  it.each([false, true])('finishes a list on the Tuesday after its week, and buys no search again, when the recovery missed the last day and that Monday (customer server: %s)', async (hosted) => {
    await saveCap();
    const { fetchImpl, take } = provider(), terms = ['competitor-terms'], mode = hosted ? HOSTED_AND_DAILY : {}, charged = refusing(fetchImpl, 200, 50401, 0.024);
    const halfway = ((input, init) => (String(init?.body).includes('first.example') ? fetchImpl : charged)(input, init)) as typeof fetch;
    await sweep(0, fetchImpl, ['serp-competitors'], mode);
    await sweep(7, halfway, terms, mode);
    for (const day of [8, 12]) expect((await recovery(day, halfway, terms, hosted)).outcomes).toMatchObject([{ status: 'error', reportDate: '2026-08-03' }]);
    expect((await sweep(14, fetchImpl, terms, mode)).outcomes).toEqual([]);
    expect((await recovery(15, fetchImpl, terms, hosted)).outcomes).toMatchObject([{ status: 'success', reportDate: '2026-08-03', providerRows: 3 }]);
    await sweep(21, fetchImpl, terms, mode);
    boughtOnce(take(TERMS));
  });

  it.each([false, true])('stores a list without the one competitor that DataForSEO never answers for when the recovery runs on Mondays only (customer server: %s)', async (hosted) => {
    await saveCap();
    const { fetchImpl, take } = provider(), terms = ['competitor-terms'], mode = hosted ? HOSTED_AND_DAILY : {}, failing = refusing(fetchImpl, 200, 50401);
    const never = ((input, init) => (String(init?.body).includes('second.example') ? failing : fetchImpl)(input, init)) as typeof fetch;
    await sweep(0, fetchImpl, ['serp-competitors'], mode);
    await sweep(7, never, terms, mode);
    // That job runs before the weekly collection.
    expect((await recovery(14, never, terms, hosted)).outcomes).toMatchObject([{ status: 'success', reportDate: '2026-08-03', providerRows: 2 }]);
    for (const day of [14, 21, 28]) {
      await sweep(day, never, terms, mode);
      await recovery(day + 7, never, terms, hosted);
    }
    expect(take(TERMS).map(({ target1 }) => target1)).toEqual(['first.example', 'third.example']);
  });

  it.each<[server: string, hosted: boolean, parts: boolean]>([['a standalone server', false, false], ['a customer server', true, false], ['a customer server that collects in parts', true, true]])(
    'stores a half-bought panel on the Monday after its week with what it has, and buys only the new one on %s', async (_server, hosted, parts) => {
      await saveCap();
      const { fetchImpl, asked } = provider(), panel = ['serp-panel'], all = panelCallCount(PANEL_QUERIES), mode = { serpPanelDelivery: 'live' as const, ...(hosted ? HOSTED_AND_DAILY : {}) };
      const searches = () => asked.filter(({ path }) => SERP_PATH.endsWith(path)).length;
      const part = (day: number) => (parts ? { collection: { dueAt: new Date(NOW + day * DAY).toISOString(), part: 1, stopAtMs: Infinity, closing: false } } : {});
      const limited = ((input, init) => (String(input).endsWith(SERP_PATH) && searches() >= 3
        ? Promise.resolve(Response.json({ status_code: 40202, status_message: 'Refused.', cost: 0, tasks: null }, { status: 429 })) : fetchImpl(input, init))) as typeof fetch;
      await sweep(7, limited, panel, mode);
      for (const day of [8, 12]) await recovery(day, limited, panel, hosted, mode);

      expect((await recovery(14, fetchImpl, panel, hosted, { ...mode, ...part(14) })).outcomes).toMatchObject([{ status: 'success', reportDate: '2026-08-03' }]);
      expect(searches()).toBe(3);
      expect((await pgAll<{ code: string }>(`SELECT error_code AS code FROM noticeos.archive_runs WHERE report = 'serp-panel' ORDER BY run_seq DESC LIMIT 1`)).results)
        .toMatchObject([{ code: 'dataforseo_partial_collection_incomplete' }]);
      expect((await sweep(14, fetchImpl, panel, { ...mode, ...part(14) })).outcomes).toMatchObject([{ status: 'success', reportDate: '2026-08-10' }]);
      for (const day of [14, 15]) await recovery(day, fetchImpl, panel, hosted, mode);
      expect(searches()).toBe(3 + all);
    });

  it.each([false, true])('does not buy an answer that it could not use again while it waits for another search of the list (customer server: %s)', async (hosted) => {
    await saveCap();
    const { fetchImpl, take } = provider(), terms = ['competitor-terms'], mode = hosted ? HOSTED_AND_DAILY : {}, failing = refusing(fetchImpl, 200, 50401);
    let unusable = 0;
    const answers = ((input, init) => {
      if (String(init?.body).includes('second.example')) return failing(input, init);
      if (!String(input).endsWith(TERMS) || !String(init?.body).includes('third.example')) return fetchImpl(input, init);
      unusable += 1;
      return Promise.resolve(Response.json({ status_code: 20000, cost: 0.024, tasks: [{ status_code: 20000, cost: 0.024, result_count: 1, result: [] }] }));
    }) as typeof fetch;
    await sweep(0, fetchImpl, ['serp-competitors'], mode);
    await sweep(7, answers, terms, mode);
    for (const day of [8, 9, 12]) expect((await recovery(day, answers, terms, hosted)).outcomes).toMatchObject([{ status: 'error', reportDate: '2026-08-03' }]);
    expect((await recovery(13, answers, terms, hosted)).outcomes).toMatchObject([{ status: 'success', reportDate: '2026-08-03', providerRows: 1 }]);
    expect([unusable, take(TERMS).map(({ target1 }) => target1)]).toEqual([1, ['first.example']]);
  });

  it.each<[stop: string, hosted: boolean, more: Partial<DataForSeoDumpsOptions>, instead: (fetchImpl: typeof fetch) => typeof fetch]>([false, true].flatMap((hosted) => [
    ['the cap stops', hosted, CAP, (fetchImpl) => fetchImpl],
    ['DataForSEO refuses the login for', hosted, {}, (fetchImpl) => refusing(fetchImpl, 401, 40100)],
    ['DataForSEO has no credit for', hosted, {}, (fetchImpl) => refusing(fetchImpl, 402)]]))(
    'stores the paid part of a list when %s the recovery on the last day of its week, and asks no further (customer server: %s)', async (_stop, hosted, more, instead) => {
      await saveCap();
      const { fetchImpl, take } = provider(), terms = ['competitor-terms'], mode = hosted ? HOSTED_AND_DAILY : {}, limited = refusing(fetchImpl, 429, 40202);
      await sweep(0, fetchImpl, ['serp-competitors'], mode);
      await sweep(7, ((input, init) => (take(TERMS).length < 1 ? fetchImpl : limited)(input, init)) as typeof fetch, terms, mode);
      let asked = 0;
      const refused = ((input, init) => { if (String(input).endsWith(TERMS)) asked += 1; return instead(fetchImpl)(input, init); }) as typeof fetch;
      expect((await recovery(13, refused, terms, hosted, more)).outcomes).toMatchObject([{ status: 'success', reportDate: '2026-08-03', providerRows: 1 }]);
      expect(asked).toBe(more === CAP ? 0 : 1);
      expect((await sweep(14, fetchImpl, terms, mode)).attempted).toBe(0);
      expect(take(TERMS).map(({ target1 }) => target1)).toEqual(['first.example']);
    });

  it.each<[first: string, then: string, start: (fetchImpl: typeof fetch) => Promise<unknown>, again: (fetchImpl: typeof fetch) => Promise<unknown>, date: string, next: number]>([
    ['the weekly run', 'a person collects the site two days later', (fetchImpl) => sweep(7, fetchImpl, ['competitor-terms']), (fetchImpl) => collectNow(9, fetchImpl), '2026-08-03', 10],
    ['a person', 'the weekly run follows five days later', (fetchImpl) => collectNow(9, fetchImpl, ['competitor-terms']), (fetchImpl) => sweep(14, fetchImpl, ['competitor-terms']), '2026-08-05', 15],
  ])('leaves a half-bought list that %s began to the daily recovery when %s, and pays for no search twice', async (_first, _then, start, again, date, next) => {
    await saveCap();
    const { fetchImpl, take } = provider(), terms = ['competitor-terms'], failing = refusing(fetchImpl, 200, 50401);
    const never = ((input, init) => (String(init?.body).includes('second.example') ? failing : fetchImpl)(input, init)) as typeof fetch;
    await sweep(0, fetchImpl, ['serp-competitors']);
    await start(never);
    const begun = take(TERMS).map(({ target1 }) => target1);
    expect(begun).toEqual(['first.example', 'third.example']);

    await again(never);
    const refusal = await collectNow(next, never, terms);
    expect([refusal.status, await refusal.json()]).toMatchObject([422, { families: terms, detail: expect.stringContaining('daily recovery finishes') as string }]);
    expect(take(TERMS)).toHaveLength(2);
    expect((await recovery(next, fetchImpl, terms, false)).outcomes).toMatchObject([{ status: 'success', reportDate: date, providerRows: 3 }]);
    expect(take(TERMS).map(({ target1 }) => target1)).toEqual([...begun, 'second.example']);
  });

  it.each([['an outage', 'was paused before', 'a person'], ['an outage', 'was paused before', 'the weekly run'], ['a rate limit', 'is paused afterwards', 'a person'],
    ['a rate limit', 'is paused afterwards', 'a press of Collect now'], ['a rate limit', 'is paused afterwards', 'the weekly run']])(
    'collects a list again that %s stopped halfway when the daily recovery %s and %s asks for it', async (stop, paused, who) => {
      const pause = async () => {
        expect((await seedConfigDocuments(env, { documents: { 'config/constants.json': { monthly_caps: { data_usd: 25 }, schedules: { 'signal-dumps': { enabled: false, cron: '15 12 * * *' } } } },
          actor: 'config:seed', force: ['config/constants.json'], reason: 'fixture' }, NOW)).ok).toBe(true);
        forgetConfigCache();
      };
      const { fetchImpl, take } = provider(), terms = ['competitor-terms'], then = stop === 'an outage' ? cutUplink(fetchImpl) : refusing(fetchImpl, 429, 40202);
      const halfway = ((input, init) => (take(TERMS).length < 1 ? fetchImpl : then)(input, init)) as typeof fetch;
      await sweep(0, fetchImpl, ['serp-competitors']);
      if (paused === 'was paused before') await pause();
      await sweep(9, halfway, [], { scheduledAssets: undefined, scope: { asset: SITE, families: terms }, recoveryFollows: paused !== 'was paused before' });
      await asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');
      expect(take(TERMS)).toHaveLength(1);

      if (paused === 'is paused afterwards') await pause();
      if (who === 'a person') expect((await collectNow(10, fetchImpl, terms)).status).toBe(200);
      else if (who === 'a press of Collect now') expect(await runCollectNow(env, { provider: 'dataforseo', assets: [SITE], families: terms }, { fetchImpl, nowMs: NOW + 10 * DAY }))
        .toMatchObject({ ok: true, sites: [{ asset: SITE, outcome: 'collected' }] });
      else expect((await sweep(14, fetchImpl, terms, { recoveryFollows: false })).succeeded).toBe(1);
      expect(take(TERMS).map(({ target1 }) => target1)).toEqual(['first.example', 'first.example', 'second.example', 'third.example']);
      const refusal = await collectNow(15, fetchImpl, terms);
      expect([refusal.status, await refusal.text()]).toEqual([422, expect.not.stringContaining('daily recovery')]);
      // Once it is on again, the recovery buys nothing for the run that the new list took over from.
      await recovery(15, fetchImpl, terms, false);
      expect(take(TERMS)).toHaveLength(4);
    });

  it('collects a list again on a customer server when the daily recovery that would finish it is paused', async () => {
    await saveCap();
    const { fetchImpl, take } = provider(), terms = ['competitor-terms'], limited = refusing(fetchImpl, 429, 40202);
    await sweep(0, fetchImpl, ['serp-competitors'], HOSTED);
    await sweep(9, ((input, init) => (take(TERMS).length < 1 ? fetchImpl : limited)(input, init)) as typeof fetch, terms, { ...HOSTED, recoveryFollows: true });
    expect(take(TERMS)).toHaveLength(1);
    expect(await sweep(14, fetchImpl, terms, { ...HOSTED, recoveryFollows: true })).toMatchObject({ attempted: 0 });

    const later = await sweep(14, fetchImpl, terms, { ...HOSTED, recoveryFollows: false });
    expect(later.outcomes.map(({ reportDate, errorCode }) => [reportDate, errorCode])).toEqual([['2026-08-05', 'dataforseo_checkpoint_incomplete'], ['2026-08-10', null]]);
    expect(take(TERMS).map(({ target1 }) => target1)).toEqual(['first.example', 'first.example', 'second.example', 'third.example']);
  });

  const timedOut = (async () => { throw new TypeError('Synthetic lost answer'); }) as typeof fetch;
  it.each<[why: string, instead: (fetchImpl: typeof fetch) => typeof fetch, moved?: boolean]>([
    ['DataForSEO fails on two of its searches', (fetchImpl) => refusing(fetchImpl, 200, 50401)],
    ['DataForSEO fails on two of its searches and charges for them', (fetchImpl) => refusing(fetchImpl, 200, 50401, 0.024)],
    ['two of its searches get no answer', () => timedOut],
    ['the credit runs out after its first search', (fetchImpl) => refusing(fetchImpl, 402, 40200)],
    ['the credit runs out after its first search and the country is changed', (fetchImpl) => refusing(fetchImpl, 402, 40200), true]])(
    'collects the whole list with the next weekly run on a customer server when %s, it is not stored and no recovery finishes it', async (_, instead, moved) => {
      await saveCap();
      const { fetchImpl, take } = provider(), terms = ['competitor-terms'];
      const now = moved ? { ...HOSTED_AND_DAILY, laneRegister: { assets: { [SITE]: { dataforseo: { locationCode: 2826, languageCode: 'en' } } } } } : { ...HOSTED, recoveryFollows: false };
      await sweep(0, fetchImpl, ['serp-competitors'], HOSTED);
      await failing('put', (key) => !isSavedAnswer(key), () => sweep(7, ((input, init) => (String(init?.body).includes('first.example') || !String(input).endsWith(TERMS) ? fetchImpl : instead(fetchImpl))(input, init)) as typeof fetch, terms, HOSTED_AND_DAILY));
      expect(take(TERMS).map(({ target1 }) => target1)).toEqual(['first.example']);
      if (moved) await recovery(8, fetchImpl, terms, true, now);
      expect((await sweep(14, fetchImpl, terms, now)).outcomes.at(-1)).toMatchObject({ status: 'success', reportDate: '2026-08-10', providerRows: 3 });
      expect((await pgAll(`SELECT report_date::text AS date, request_count::int AS searches FROM noticeos.archive_runs WHERE report = 'competitor-terms' AND status <> 'error'`)).results)
        .toEqual([{ date: '2026-08-10', searches: 3 }]);
      await sweep(21, fetchImpl, terms, now);
      expect(take(TERMS).map(({ target1 }) => target1)).toEqual(['first.example', 'first.example', 'second.example', 'third.example']);
    });

  it('leaves a half-bought list to the daily recovery when a second whole collection of the week repairs what it finds (customer server)', async () => {
    await saveCap();
    const { fetchImpl, take } = provider(), terms = ['competitor-terms'], failing = refusing(fetchImpl, 200, 50401);
    const never = ((input, init) => (String(init?.body).includes('second.example') ? failing : fetchImpl)(input, init)) as typeof fetch;
    await sweep(0, fetchImpl, ['serp-competitors'], HOSTED_AND_DAILY);
    await sweep(7, never, terms, HOSTED_AND_DAILY);
    expect((await sweep(9, never, terms, HOSTED_AND_DAILY)).attempted).toBe(0);
    expect((await recovery(10, fetchImpl, terms, true)).outcomes).toMatchObject([{ status: 'success', reportDate: '2026-08-03', providerRows: 3 }]);
    expect(take(TERMS).map(({ target1 }) => target1)).toEqual(['first.example', 'third.example', 'second.example']);
  });

  it.each([false, true])('stores a half-bought list on the last day of its week before the reports that a later outage left owed, and collects those the next day (customer server: %s)', async (hosted) => {
    await saveCap();
    const { fetchImpl, take } = provider(), terms = ['competitor-terms'], ranks = ['ranked-keywords'], mode = hosted ? HOSTED_AND_DAILY : {}, failing = refusing(fetchImpl, 200, 50401);
    const never = ((input, init) => (String(init?.body).includes('second.example') ? failing : fetchImpl)(input, init)) as typeof fetch;
    await sweep(0, fetchImpl, ['serp-competitors'], mode);
    await sweep(9, never, terms, mode);
    await sweep(14, cutUplink(fetchImpl), ranks, mode);
    await asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');

    expect((await recovery(15, never, [...terms, ...ranks], hosted)).outcomes).toMatchObject([{ report: terms[0], status: 'success', reportDate: '2026-08-05', providerRows: 2 }]);
    expect(await owed()).toEqual({ [SITE]: ranks });
    expect((await recovery(16, never, [...terms, ...ranks], hosted)).outcomes).toMatchObject([{ report: ranks[0], status: 'success', reportDate: '2026-08-10' }]);
    expect(await owed()).toBeNull();
    expect(take(TERMS).map(({ target1 }) => target1)).toEqual(['first.example', 'third.example']);
  });

  it('finishes a half-bought list while an outage left reports owed for a site that is no longer approved', async () => {
    await saveCap();
    const { fetchImpl, take } = provider(), terms = ['competitor-terms'], limited = refusing(fetchImpl, 429, 40202);
    await sweep(0, fetchImpl, ['serp-competitors'], HOSTED_AND_DAILY);
    await sweep(7, cutUplink(fetchImpl), [], { ...HOSTED_AND_DAILY, scheduledAssets: new Map([['ferns.example', ['ranked-keywords']]]) });
    await sweep(9, ((input, init) => (take(TERMS).length < 1 ? fetchImpl : limited)(input, init)) as typeof fetch, terms, HOSTED_AND_DAILY);
    expect((await recovery(10, fetchImpl, terms, true)).outcomes).toMatchObject([{ status: 'success', reportDate: '2026-08-05', providerRows: 3 }]);
    expect(await owed()).toEqual({ 'ferns.example': ['ranked-keywords'] });
    boughtOnce(take(TERMS));
  });

  it.each<[stop: string, hosted: boolean, more: Partial<DataForSeoDumpsOptions>, status: number, code: number]>([false, true].flatMap((hosted) => [
    ['missing credit, named on each search,', hosted, {}, 200, 40210], ['a rate limit', hosted, {}, 429, 40202], ['a server error', hosted, {}, 503, 50301], ['the cap', hosted, { monthlyCapUsd: 0.02 }, 200, 40210]]))(
    'stores the paid part of a search panel that %s stops all week on the last day of its week (customer server: %s)', async (_stop, hosted, more, status, code) => {
      await saveCap();
      const { fetchImpl, asked } = provider(), panel = ['serp-panel'], mode = { serpPanelDelivery: 'live' as const, ...(hosted ? HOSTED_AND_DAILY : {}) };
      const searches = () => asked.filter(({ path }) => SERP_PATH.endsWith(path)).length;
      let refusals = 0;
      const stopped = ((input, init) => {
        if (!String(input).endsWith(SERP_PATH) || searches() < 3) return fetchImpl(input, init);
        refusals += 1;
        return Promise.resolve(Response.json({ status_code: status === 200 ? 20000 : code, status_message: 'Refused.', cost: 0,
          tasks: status === 200 ? [{ status_code: code, status_message: 'Refused.', cost: 0, result: null }] : null }, { status }));
      }) as typeof fetch;
      expect((await sweep(7, stopped, panel, mode)).outcomes).toMatchObject([{ status: 'error' }]);
      expect((await recovery(12, stopped, panel, hosted, { ...mode, ...more })).outcomes).toMatchObject([{ status: 'error', reportDate: '2026-08-03' }]);
      refusals = 0;
      expect((await recovery(13, stopped, panel, hosted, { ...mode, ...more })).outcomes).toMatchObject([{ status: 'success', reportDate: '2026-08-03' }]);
      expect([searches(), refusals]).toEqual([3, 'monthlyCapUsd' in more ? 0 : 1]);
      expect((await pgAll<{ code: string }>(`SELECT error_code AS code FROM noticeos.archive_runs WHERE report = 'serp-panel' ORDER BY run_seq DESC LIMIT 1`)).results)
        .toMatchObject([{ code: expect.stringMatching(/^dataforseo_partial_/u) as string }]);
      expect((await recovery(13, stopped, panel, hosted, mode)).attempted).toBe(0);
    });

  // A customer's paid jobs always run in parts, and a part ends after three lost searches.
  it.each<[stop: string, stored: string, status: number, code: number, more: Partial<DataForSeoDumpsOptions>, refusals: number]>([
    ['a server error', 'after three more tries', 503, 50301, {}, 3], ['a rate limit', 'after one more try', 429, 40202, {}, 1], ['the cap', 'without another try', 200, 40210, { monthlyCapUsd: 0.02 }, 0]])(
    'stores the paid part of a search panel that %s stops all week %s when the customer server collects in parts', async (_stop, _stored, status, code, more, tries) => {
      await saveCap();
      const { fetchImpl, asked } = provider(), panel = ['serp-panel'], live = { serpPanelDelivery: 'live' as const };
      const searches = () => asked.filter(({ path }) => SERP_PATH.endsWith(path)).length;
      let refusals = 0;
      const stopped = ((input, init) => {
        if (!String(input).endsWith(SERP_PATH) || searches() < 3) return fetchImpl(input, init);
        refusals += 1;
        return Promise.resolve(Response.json({ status_code: status === 200 ? 20000 : code, status_message: 'Refused.', cost: 0,
          tasks: status === 200 ? [{ status_code: code, status_message: 'Refused.', cost: 0, result: null }] : null }, { status }));
      }) as typeof fetch;
      const part = (day: number, number: number, closing = false) => ({ collection: { dueAt: new Date(NOW + day * DAY).toISOString(), part: number, stopAtMs: Infinity, closing } });
      const stored = async () => (await pgAll<{ code: string | null }>(`SELECT error_code AS code FROM noticeos.archive_runs WHERE report = 'serp-panel' AND status <> 'error'`)).results.length;

      for (const [number, closing] of [[1, false], [2, false], [3, true]] as const) await sweep(7, stopped, panel, { ...HOSTED_AND_DAILY, ...live, ...part(7, number, closing) });
      for (const number of [1, 2]) await recovery(12, stopped, panel, true, { ...live, ...more, ...part(12, number) });
      expect([searches(), await stored()]).toEqual([3, 0]);

      refusals = 0;
      expect(await recovery(13, stopped, panel, true, { ...live, ...more, ...part(13, 1) })).toMatchObject({ unfinished: 0, outcomes: [{ status: 'success', reportDate: '2026-08-03' }] });
      expect([searches(), refusals]).toEqual([3, tries]);
      expect((await recovery(13, stopped, panel, true, { ...live, ...part(13, 2) })).attempted).toBe(0);
    });

  it('goes on with an owed panel that has no answer yet on the last day of its week, also after a part that lost three searches', async () => {
    await saveCap();
    const { fetchImpl } = provider(), panel = ['serp-panel'], live = { serpPanelDelivery: 'live' as const };
    const part = (number: number) => ({ ...live, collection: { dueAt: new Date(NOW + 13 * DAY).toISOString(), part: number, stopAtMs: Infinity, closing: false } });
    await sweep(7, cutUplink(fetchImpl), panel, { ...HOSTED_AND_DAILY, ...live });
    await asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');
    expect(await owed()).toEqual({ [SITE]: panel });
    const down = ((input, init) => (String(input).endsWith(SERP_PATH) ? Promise.resolve(Response.json({ status_code: 50301, status_message: 'Failed.', cost: 0, tasks: null }, { status: 503 }))
      : fetchImpl(input, init))) as typeof fetch;
    expect(await recovery(13, down, panel, true, part(1))).toMatchObject({ unfinished: 1, outcomes: [] });
    expect(await recovery(13, fetchImpl, panel, true, part(2))).toMatchObject({ unfinished: 0, outcomes: [{ status: 'success', reportDate: '2026-08-03' }] });
  });

  it('asks for every missing competitor of a list on its last day after another site lost searches in the same part', async () => {
    await saveCap();
    const { fetchImpl, take } = provider(), sites = [SITE, 'ferns.example'], terms = ['competitor-terms'], down = refusing(fetchImpl, 503, 50301);
    const scheduledAssets = (reports: string[]) => ({ scheduledAssets: new Map(sites.map((site) => [site, reports])) });
    await sweep(0, fetchImpl, [], { ...HOSTED_AND_DAILY, ...scheduledAssets(['serp-competitors']) });
    await sweep(7, ((input, init) => (String(init?.body).includes('first.example') ? fetchImpl : down)(input, init)) as typeof fetch, [], { ...HOSTED_AND_DAILY, ...scheduledAssets(terms) });
    expect(take(TERMS)).toHaveLength(2);

    // Only the last search of the second site gets an answer. The part ends just before it.
    let lost = 0;
    const lastOne = ((input, init) => (String(init?.body).includes('third.example') && lost >= 3 ? fetchImpl : (lost += Number(String(input).endsWith(TERMS)), down))(input, init)) as typeof fetch;
    const part = (number: number) => recovery(13, lastOne, terms, true, { ...scheduledAssets(terms), collection: { dueAt: new Date(NOW + 13 * DAY).toISOString(), part: number, stopAtMs: Infinity, closing: false } });
    expect(await part(1)).toMatchObject({ unfinished: 1, outcomes: [{ status: 'success', providerRows: 1 }] });
    expect(await part(2)).toMatchObject({ unfinished: 0, outcomes: [{ status: 'success', providerRows: 2 }] });
  });

  it.each([false, true])('asks for every missing search of a half-bought panel on its last day when DataForSEO fails on some of them by themselves (customer server in parts: %s)', async (hosted) => {
    await saveCap();
    const { fetchImpl, asked } = provider(), panel = ['serp-panel'], live = { serpPanelDelivery: 'live' as const }, mode = hosted ? HOSTED_AND_DAILY : {}, all = panelCallCount(PANEL_QUERIES);
    const searches = () => asked.filter(({ path }) => SERP_PATH.endsWith(path)).length;
    const limited = ((input, init) => (String(input).endsWith(SERP_PATH) && searches() >= 3
      ? Promise.resolve(Response.json({ status_code: 40202, status_message: 'Refused.', cost: 0, tasks: null }, { status: 429 })) : fetchImpl(input, init))) as typeof fetch;
    let failures = 0;
    const someFail = ((input, init) => (String(input).endsWith(SERP_PATH) && (failures += 1) <= 4
      ? Promise.resolve(Response.json({ status_code: 20000, cost: 0, tasks: [{ status_code: 50401, status_message: 'Failed.', cost: 0, result: null }] })) : fetchImpl(input, init))) as typeof fetch;
    await sweep(7, limited, panel, { ...mode, ...live });
    let last: Awaited<ReturnType<typeof recovery>> | undefined;
    for (let number = 1; number <= (hosted ? 4 : 1) && last?.outcomes.length !== 1; number++) {
      last = await recovery(13, someFail, panel, hosted, { ...live, ...(hosted ? { collection: { dueAt: new Date(NOW + 13 * DAY).toISOString(), part: number, stopAtMs: Infinity, closing: false } } : {}) });
    }
    expect(last?.outcomes).toMatchObject([{ status: 'success', reportDate: '2026-08-03' }]);
    expect(searches()).toBe(all - 4);
  });

  it.each<[report: string, hosted: boolean, alsoReport: boolean, outcome: Record<string, unknown>]>([false, true].flatMap((hosted) => [
    ['can be stored', hosted, false, { status: 'success', providerRows: 1 }], ['cannot be stored either', hosted, true, { errorCode: 'local_store_failed' }]]))(
    'buys no search of a list again when its answer cannot be saved, a rate limit stops the rest and the report %s (customer server: %s)', async (_report, hosted, alsoReport, outcome) => {
      await saveCap();
      const { fetchImpl, take } = provider(), terms = ['competitor-terms'], mode = hosted ? HOSTED_AND_DAILY : {}, limited = refusing(fetchImpl, 429, 40202);
      const halfway = () => { const before = take(TERMS).length; return ((input, init) => (take(TERMS).length === before ? fetchImpl : limited)(input, init)) as typeof fetch; };
      await sweep(0, fetchImpl, ['serp-competitors'], mode);
      await failing('put', (key) => alsoReport || isSavedAnswer(key), async () => {
        expect((await sweep(7, halfway(), terms, mode)).outcomes).toMatchObject([outcome]);
        for (const day of [8, 9, 13]) await recovery(day, halfway(), terms, hosted);
      });
      expect(take(TERMS).map(({ target1 }) => target1)).toEqual(['first.example']);
    });

  it.each<[then: string, hosted: boolean, status: number, code: number]>([false, true].flatMap((hosted) => [['a rate limit', hosted, 429, 40202], ['missing credit, named on each search,', hosted, 200, 40210]]))(
    'pays once for a search of a panel without a result while %s stops the panel (customer server: %s)', async (_then, hosted, status, code) => {
      await saveCap();
      const { fetchImpl, asked } = provider(), panel = ['serp-panel'], all = panelCallCount(PANEL_QUERIES), mode = { serpPanelDelivery: 'live' as const, ...(hosted ? HOSTED_AND_DAILY : {}) };
      const searches = () => asked.filter(({ path }) => SERP_PATH.endsWith(path)).length;
      let empty: string | undefined, paid = 0;
      const answers = (then: 'stops' | 'answers') => ((input, init) => {
        if (!String(input).endsWith(SERP_PATH)) return fetchImpl(input, init);
        const body = String(init?.body);
        if (body === (empty ??= body)) {
          paid += 1;
          return Promise.resolve(Response.json({ status_code: 20000, cost: 0.004, tasks: [{ status_code: 40102, status_message: 'No Search Results.', cost: 0.004, result: null }] }));
        }
        if (then === 'answers' || searches() < 3) return fetchImpl(input, init);
        return Promise.resolve(Response.json({ status_code: status === 200 ? 20000 : code, status_message: 'Refused.', cost: 0,
          tasks: status === 200 ? [{ status_code: code, status_message: 'Refused.', cost: 0, result: null }] : null }, { status }));
      }) as typeof fetch;
      await sweep(7, answers('stops'), panel, mode);
      for (const day of [8, 9, 10]) expect((await recovery(day, answers('stops'), panel, hosted, mode)).outcomes).toMatchObject([{ status: 'error', reportDate: '2026-08-03' }]);
      expect((await recovery(11, answers('answers'), panel, hosted, mode)).outcomes).toMatchObject([{ status: 'success', reportDate: '2026-08-03' }]);
      expect([paid, searches()]).toEqual([1, all - 1]);
    });

  it.each<[then: string, status: number, code: number]>([['a rate limit', 429, 40202], ['missing credit, named on each search,', 200, 40210], ['a server error', 503, 50301]])(
    'stores a panel with the answers it holds when they cannot be saved and %s stops the rest, and buys none again', async (_then, status, code) => {
      const { fetchImpl, asked } = provider(), panel = ['serp-panel'], live = { serpPanelDelivery: 'live' as const };
      const searches = () => asked.filter(({ path }) => SERP_PATH.endsWith(path)).length;
      const halfway = () => {
        const before = searches();
        return ((input, init) => (!String(input).endsWith(SERP_PATH) || searches() < before + 2 ? fetchImpl(input, init)
          : Promise.resolve(Response.json({ status_code: status === 200 ? 20000 : code, status_message: 'Refused.', cost: 0,
            tasks: status === 200 ? [{ status_code: code, status_message: 'Refused.', cost: 0, result: null }] : null }, { status })))) as typeof fetch;
      };
      await failing('put', isSavedAnswer, async () => {
        expect((await sweep(7, halfway(), panel, live)).outcomes).toMatchObject([{ status: 'success', reportDate: '2026-08-03' }]);
        for (const day of [8, 9, 13]) await recovery(day, halfway(), panel, false, live);
      });
      expect(searches()).toBe(2);
    });

  it.each(['a server error', 'an outage'])('saves the answer of a panel at the second try before %s ends the run, and buys only the rest the next day', async (stop) => {
    const { fetchImpl, asked } = provider(), panel = ['serp-panel'], live = { serpPanelDelivery: 'live' as const }, all = panelCallCount(PANEL_QUERIES);
    const searches = () => asked.filter(({ path }) => SERP_PATH.endsWith(path)).length;
    const down = (async () => Response.json({ status_code: 50301, status_message: 'Failed.', cost: 0, tasks: null }, { status: 503 })) as typeof fetch, then = stop === 'an outage' ? cutUplink(fetchImpl) : down;
    const halfway = ((input, init) => (String(input).endsWith(SERP_PATH) && searches() < 2 ? fetchImpl : then)(input, init)) as typeof fetch;
    let puts = 0;
    expect((await failing('put', (key) => isSavedAnswer(key) && (puts += 1) === 1, () => sweep(7, halfway, panel, live))).outcomes).toMatchObject([{ status: 'error' }]);
    await asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');
    expect((await recovery(8, fetchImpl, panel, false, live)).outcomes).toMatchObject([{ status: 'success', reportDate: '2026-08-03' }]);
    expect(searches()).toBe(all);
  });

  it('finishes only the newer of two half-bought panels of one site, and then a list that was stopped later', async () => {
    const { fetchImpl, asked, take } = provider(), live = { serpPanelDelivery: 'live' as const }, both = ['competitor-terms', 'serp-panel'], all = panelCallCount(PANEL_QUERIES);
    const searches = () => asked.filter(({ path }) => SERP_PATH.endsWith(path)).length;
    /** DataForSEO answers until `bought` calls of the run are paid for, and then has a rate limit. */
    const upTo = (bought: number) => {
      const before = asked.length;
      return ((input, init) => String(init?.body).startsWith('[') && asked.length - before >= bought
        ? Promise.resolve(Response.json({ status_code: 40202, status_message: 'Refused.', cost: 0, tasks: null }, { status: 429 })) : fetchImpl(input, init)) as typeof fetch;
    };
    await sweep(0, fetchImpl, ['serp-competitors']);
    await sweep(7, upTo(3), ['serp-panel'], live);
    await sweep(9, upTo(2), [], { ...live, scheduledAssets: undefined, scope: { asset: SITE, families: ['serp-panel'] } });
    await sweep(10, upTo(1), ['competitor-terms']);
    expect([searches(), take(TERMS).length]).toEqual([5, 1]);

    expect((await recovery(11, fetchImpl, both, false, live)).outcomes).toMatchObject([{ report: 'serp-panel', reportDate: '2026-08-05', status: 'success' }]);
    expect((await recovery(12, fetchImpl, both, false, live)).outcomes).toMatchObject([{ report: 'competitor-terms', reportDate: '2026-08-06', status: 'success' }]);
    expect((await recovery(13, fetchImpl, both, false, live)).attempted).toBe(0);
    expect(searches()).toBe(3 + all);
    boughtOnce(take(TERMS));
  });

  // Searches paid for on Monday and on Tuesday, what stopped each day, and the day that is finished.
  it.each<[monday: string, mondayPaid: number, tuesday: string, tuesdayPaid: number, finished: string]>([
    ['an outage', 3, 'a rate limit', 2, '2026-08-04'], ['an outage', 0, 'a rate limit', 2, '2026-08-04'],
    ['a rate limit', 3, 'an outage', 2, '2026-08-04'], ['a rate limit', 3, 'an outage', 0, '2026-08-03'],
  ])('finishes one of two panels of a site when %s stopped Monday\'s after %i searches and %s Tuesday\'s after %i', async (monday, mondayPaid, tuesday, tuesdayPaid, finished) => {
    const { fetchImpl, asked } = provider(), live = { serpPanelDelivery: 'live' as const }, panel = ['serp-panel'], ranks = ['ranked-keywords'];
    const searches = () => asked.filter(({ path }) => SERP_PATH.endsWith(path)).length;
    const limited = (async () => Response.json({ status_code: 40202, status_message: 'Refused.', cost: 0, tasks: null }, { status: 429 })) as typeof fetch;
    const upTo = (bought: number, then: string) => {
      const before = searches(), stop = then === 'an outage' ? cutUplink(fetchImpl) : limited;
      return ((input, init) => (searches() - before < bought && String(input).endsWith(SERP_PATH) ? fetchImpl : stop)(input, init)) as typeof fetch;
    };
    await sweep(7, upTo(mondayPaid, monday), panel, live);
    await sweep(8, upTo(tuesdayPaid, tuesday), [], { ...live, scheduledAssets: undefined, scope: { asset: SITE, families: panel } });
    await asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');
    // Tuesday's run takes over what Monday's outage left when nothing was paid for then.
    expect([searches(), await owed()]).toEqual([mondayPaid + tuesdayPaid, mondayPaid === 0 ? null : { [SITE]: panel }]);

    const daily = async (days: number) => (await recovery(days, fetchImpl, [...panel, ...ranks], false, live)).outcomes;
    expect(await daily(9)).toMatchObject([{ report: 'serp-panel', reportDate: finished, status: 'success' }]);
    expect([await daily(10), await daily(11), await owed()]).toEqual([[], [], null]);
    expect(searches()).toBe(panelCallCount(PANEL_QUERIES) + (finished === '2026-08-04' ? mondayPaid : 0));
  });

  /** Answers this many more purchases on a path, and then something else. */
  const upTo = (more: number, path: string, answers: typeof fetch, then: typeof fetch) => {
    let left = more;
    return ((input, init) => (String(input).endsWith(path) && left-- > 0 ? answers : then)(input, init)) as typeof fetch;
  };
  it.each([['competitor-terms', TERMS, 'a rate limit'], ['competitor-terms', TERMS, 'an outage'], ['serp-panel', SERP_PATH, 'a rate limit'], ['serp-panel', SERP_PATH, 'an outage']])(
    'keeps the day of a half-bought report (%s, %s, stopped by %s) when a later outage leaves other reports owed and the recovery loses the connection too', async (report, path, stop) => {
      const { fetchImpl, asked } = provider(), live = { serpPanelDelivery: 'live' as const }, ranks = ['ranked-keywords'], dead = cutUplink(fetchImpl);
      const online = cutUplink(fetchImpl, { beaconUp: true, through: () => true });
      const bought = () => asked.filter((call) => path.endsWith(call.path)).map(({ task }) => JSON.stringify(task));
      const settle = () => asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');
      const daily = async (days: number, answers: typeof fetch) => (await runDataForSeoRecovery(env, { nowMs: NOW + days * DAY, fetchImpl: answers, login: 'operator-login', password: 'operator-password', retryBackoffMs: [],
        ...live, scheduledAssets: new Map([[SITE, [report, ...ranks]]]) })).outcomes;
      await sweep(0, fetchImpl, ['serp-competitors']);
      await sweep(7, upTo(1, path, online, stop === 'an outage' ? dead : answersAll(40202, true)), [report], live);
      await settle();
      await sweep(8, dead, ranks, live);
      await daily(9, upTo(1, path, online, dead));
      await settle();
      expect(bought()).toHaveLength(2);

      expect(await daily(10, online)).toMatchObject([{ report, reportDate: '2026-08-03', status: 'success' }]);
      expect(await daily(11, online)).toMatchObject([{ report: ranks[0], reportDate: '2026-08-04', status: 'success' }]);
      expect([await daily(12, online), await owed()]).toEqual([[], null]);
      expect([bought().length, new Set(bought()).size]).toEqual(Array(2).fill(report === 'serp-panel' ? panelCallCount(PANEL_QUERIES) : 3));
    });

  it.each(['an outage', 'a rate limit'].flatMap((stop) => [['competitor-terms', TERMS, stop, true], ['serp-panel', SERP_PATH, stop, true], ['competitor-terms', TERMS, stop, false]] as const))(
    'leaves a half-bought report (%s, %s) that %s stops until the collection closes to the daily recovery, or stores it when none follows (a recovery follows: %s)', async (report, path, stop, follows) => {
      await saveCap();
      const { fetchImpl, asked } = provider(), mode = { ...HOSTED, recoveryFollows: follows, serpPanelDelivery: 'live' as const }, dueAt = new Date(NOW + 7 * DAY).toISOString();
      const bought = () => asked.filter((call) => path.endsWith(call.path)).map(({ task }) => JSON.stringify(task));
      const online = cutUplink(fetchImpl, { beaconUp: true, through: () => true }), stopped = stop === 'an outage' ? cutUplink(fetchImpl) : answersAll(40202, true);
      await sweep(0, fetchImpl, ['serp-competitors'], HOSTED);
      await sweep(7, upTo(1, path, online, stopped), [report], { ...mode, collection: { dueAt, part: 1, stopAtMs: Infinity, closing: false } });
      await sweep(7 + 23 / 24, stopped, [report], { ...mode, collection: { dueAt, part: 2, stopAtMs: Infinity, closing: true } });
      await asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');
      const stored = () => pgAll(`SELECT 1 FROM noticeos.archive_runs WHERE report = '${report}' AND status <> 'error'`).then(({ results }) => results.length);
      expect([bought().length, await stored()]).toEqual([1, follows ? 0 : 1]);

      const { outcomes } = await recovery(9, fetchImpl, [report], true, { serpPanelDelivery: 'live' });
      expect([outcomes.map(({ status, reportDate }) => [status, reportDate]), await owed()]).toEqual([follows ? [['success', '2026-08-03']] : [], null]);
      expect([bought().length, new Set(bought()).size]).toEqual(Array(2).fill(!follows ? 1 : report === 'serp-panel' ? panelCallCount(PANEL_QUERIES) : 3));
    });

  it('leaves a list that no recovery finished within two weeks, and finishes one that was stopped later', async () => {
    const { fetchImpl, take, asked } = provider(), live = { serpPanelDelivery: 'live' as const }, both = ['competitor-terms', 'serp-panel'], limited = refusing(fetchImpl, 429, 40202);
    const searches = () => asked.filter(({ path }) => SERP_PATH.endsWith(path)).length;
    await sweep(0, fetchImpl, ['serp-competitors']);
    await sweep(7, ((input, init) => (take(TERMS).length < 1 ? fetchImpl : limited)(input, init)) as typeof fetch, ['competitor-terms']);
    expect((await recovery(22, fetchImpl, ['competitor-terms'], false)).attempted).toBe(0);
    await sweep(17, ((input, init) => (searches() < 3 || !String(input).endsWith(SERP_PATH) ? fetchImpl(input, init)
      : Promise.resolve(Response.json({ status_code: 40202, status_message: 'Refused.', cost: 0, tasks: null }, { status: 429 })))) as typeof fetch, ['serp-panel'], live);
    expect((await recovery(22, fetchImpl, both, false, live)).outcomes).toMatchObject([{ report: 'serp-panel', reportDate: '2026-08-13', status: 'success' }]);
    expect(take(TERMS)).toHaveLength(1);
  });

  it.each([false, true])('finishes half-bought reports of two days one after the other (customer server: %s)', async (hosted) => {
    await saveCap();
    const { fetchImpl, asked, take } = provider(), live = { serpPanelDelivery: 'live' as const }, mode = { ...live, ...(hosted ? HOSTED_AND_DAILY : {}) };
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

  it('finishes a panel that a person started a few days after the weekly one', async () => {
    const { fetchImpl, asked } = provider(), panel = ['serp-panel'], all = panelCallCount(PANEL_QUERIES);
    const searches = () => asked.filter(({ path }) => SERP_PATH.endsWith(path)).map(({ task }) => JSON.stringify(task));
    await sweep(0, fetchImpl, panel, { serpPanelDelivery: 'live' });
    expect(searches()).toHaveLength(all);
    const outOfCredit = Response.json({ status_code: 20000, cost: 0, tasks: [{ status_code: 40210, status_message: 'Refused.', cost: 0, result: null }] });
    const halfway = ((input, init) => searches().length < all + 3 || !String(input).endsWith(SERP_PATH) ? fetchImpl(input, init) : Promise.resolve(outOfCredit.clone())) as typeof fetch;
    expect((await sweep(2, halfway, [], { scheduledAssets: undefined, scope: { asset: SITE, families: panel } })).outcomes).toMatchObject([{ errorCode: 'dataforseo_task_40210' }]);

    expect((await recovery(3, fetchImpl, panel, false)).outcomes).toMatchObject([{ status: 'success', reportDate: '2026-07-29' }]);
    expect((await recovery(4, fetchImpl, panel, false)).attempted).toBe(0);
    expect(searches()).toHaveLength(2 * all);
    expect(new Set(searches()).size).toBe(all);
  });

  it.each([[true, 3], [false, 1]])('stores a list that is paid for in full at no cost with the answers that were saved (all of them: %s), and finishes a later half-bought panel', async (saved, rows) => {
    const { fetchImpl, take, asked } = provider(), terms = ['competitor-terms'], live = { serpPanelDelivery: 'live' as const };
    const searches = () => asked.filter(({ path }) => SERP_PATH.endsWith(path)).length, limited = refusing(fetchImpl, 429, 40202);
    await sweep(0, fetchImpl, ['serp-competitors']);
    await sweep(7, ((input, init) => (take(TERMS).length < 1 ? fetchImpl : limited)(input, init)) as typeof fetch, terms);
    expect((await failing('put', (key) => !saved || !isSavedAnswer(key), () => recovery(8, fetchImpl, terms, false))).outcomes).toMatchObject([{ errorCode: 'local_store_failed' }]);
    await sweep(8, ((input, init) => (searches() < 3 || !String(input).endsWith(SERP_PATH) ? fetchImpl(input, init)
      : Promise.resolve(Response.json({ status_code: 40202, status_message: 'Refused.', cost: 0, tasks: null }, { status: 429 })))) as typeof fetch, ['serp-panel'], live);
    for (const day of [9, 10]) {
      expect((await recovery(day, fetchImpl, terms, false, live)).outcomes).toMatchObject([day === 9 ? { report: 'competitor-terms', reportDate: '2026-08-03', status: 'success', providerRows: rows, costUsd: 0 }
        : { report: 'serp-panel', reportDate: '2026-08-04', status: 'success' }]);
    }
    boughtOnce(take(TERMS));
  });

  // Two runs of one panel: the older one paid for three searches, the newer one for all of them, at once or after a stop.
  it.each([[false, false], [true, false], [false, true], [true, true]])('stores the newer of two panels at no cost when it is paid for in full, and buys nothing more for the older one (customer server: %s, stopped once: %s)', async (hosted, stopped) => {
    await saveCap();
    const { fetchImpl, asked } = provider(), panel = ['serp-panel'], mode = { serpPanelDelivery: 'live' as const, ...(hosted ? HOSTED_AND_DAILY : {}) }, all = panelCallCount(PANEL_QUERIES);
    const searches = () => asked.filter(({ path }) => SERP_PATH.endsWith(path)).length, limited = Response.json({ status_code: 40202, status_message: 'Refused.', cost: 0, tasks: null }, { status: 429 });
    const until = (bought: number) => ((input, init) => (searches() < bought || !String(input).endsWith(SERP_PATH) ? fetchImpl(input, init) : Promise.resolve(limited.clone()))) as typeof fetch;
    const person = { ...mode, scheduledAssets: undefined, scope: { asset: SITE, families: panel } };
    await sweep(7, until(3), panel, mode);
    if (stopped) await sweep(9, until(5), [], person);
    await failing('put', (key) => !isSavedAnswer(key), () => sweep(9, fetchImpl, [], person));
    expect(searches()).toBe(3 + all);

    await failing('put', (key) => !isSavedAnswer(key), () => recovery(10, fetchImpl, panel, hosted, mode));
    expect((await recovery(11, fetchImpl, panel, hosted, mode)).outcomes).toContainEqual(expect.objectContaining({ reportDate: '2026-08-05', status: 'success', costUsd: 0 }));
    await recovery(12, fetchImpl, panel, hosted, mode);
    expect(searches()).toBe(3 + all);
  });

  it.each([false, true])('stores a stopped panel from its paid answers when all its terms have ended since (customer server: %s)', async (hosted) => {
    await saveCap();
    const { fetchImpl, asked } = provider(), panel = ['serp-panel'], mode = { ...(hosted ? HOSTED_AND_DAILY : {}), serpPanelDelivery: 'live' as const,
      serpPanelConfig: { assets: { [SITE]: { queries: ['soup', 'stew'].map((query) => ({ query, until: '2026-08-03' })) } } } as NonNullable<DataForSeoDumpsOptions['serpPanelConfig']> };
    const halfway = ((input, init) => (asked.length < 2 || !String(input).endsWith(SERP_PATH) ? fetchImpl(input, init)
      : Promise.resolve(Response.json({ status_code: 40202, status_message: 'Refused.', cost: 0, tasks: null }, { status: 429 })))) as typeof fetch;
    await sweep(7, halfway, panel, mode);
    expect((await recovery(8, fetchImpl, panel, hosted, mode)).outcomes).toMatchObject([{ reportDate: '2026-08-03', status: 'success', costUsd: 0 }]);
    expect(asked).toHaveLength(2);
  });

  it('takes up a stopped list next to a panel that an outage left owed and whose terms have all ended since', async () => {
    const { fetchImpl, take } = provider(), dead = cutUplink(fetchImpl), panel = ['serp-panel'], mode = { serpPanelDelivery: 'live' as const,
      serpPanelConfig: { assets: { [SITE]: { queries: [{ query: 'soup', until: '2026-08-03' }] } } } as NonNullable<DataForSeoDumpsOptions['serpPanelConfig']> };
    await sweep(0, fetchImpl, ['serp-competitors']);
    await sweep(7, dead, panel, mode);
    await sweep(8, upTo(1, TERMS, fetchImpl, refusing(fetchImpl, 429, 40202)), ['competitor-terms']);
    await asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');
    expect(await owed()).toEqual({ [SITE]: panel });
    expect((await recovery(9, fetchImpl, [], false, mode)).outcomes).toMatchObject([{ report: 'competitor-terms', reportDate: '2026-08-04', status: 'success' }]);
    boughtOnce(take(TERMS));
    expect((await recovery(10, fetchImpl, [], false, mode)).attempted).toBe(0);
    expect(await owed()).toBeNull();
  });

  it.each([[1, 1], [1, 2]])('finishes the newer of two lists when the recovery was paused in between (%i and %i searches paid for)', async (older, newer) => {
    const { fetchImpl, take } = provider(), terms = ['competitor-terms'], dead = cutUplink(fetchImpl);
    await sweep(0, fetchImpl, ['serp-competitors']);
    await sweep(7, upTo(older, TERMS, fetchImpl, dead), terms);
    await sweep(9, upTo(newer, TERMS, fetchImpl, dead), [], { recoveryFollows: false, scheduledAssets: undefined, scope: { asset: SITE, families: terms } });
    await asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');
    expect((await recovery(10, fetchImpl, terms, false)).outcomes).toMatchObject([{ reportDate: '2026-08-05', status: 'success' }]);
    await recovery(11, fetchImpl, terms, false);
    boughtOnce(take(TERMS).slice(older));
  });

  it.each([['competitor-terms', TERMS, false], ['competitor-terms', TERMS, true], ['serp-panel', SERP_PATH, false], ['serp-panel', SERP_PATH, true]])(
    'stores a report (%s, %s) at no cost the day after it was paid for in full and could not be stored (customer server: %s)', async (report, path, hosted) => {
      await saveCap();
      const { fetchImpl, asked } = provider(), mode = { serpPanelDelivery: 'live' as const, ...(hosted ? HOSTED_AND_DAILY : {}) };
      const searches = () => asked.filter((call) => path.endsWith(call.path)).length;
      await sweep(0, fetchImpl, ['serp-competitors'], mode);
      await failing('put', (key) => !isSavedAnswer(key), () => sweep(7, fetchImpl, [report], mode));
      const paid = searches();
      expect(paid).toBe(report === 'serp-panel' ? panelCallCount(PANEL_QUERIES) : 3);
      expect((await recovery(8, fetchImpl, [report], hosted, mode)).outcomes).toMatchObject([{ report, reportDate: '2026-08-03', status: 'success', costUsd: 0 }]);
      expect((await recovery(9, fetchImpl, [report], hosted, mode)).outcomes).toEqual([]);
      expect(searches()).toBe(paid);
    });

  // After three answers that could not be saved, the collection buys no more searches of a report.
  it.each([['competitor-terms', TERMS, 2], ['serp-panel', SERP_PATH, 3]])(
    'buys no search of a report (%s, %s) again when the recovery runs on the day that %i of its answers were lost (standalone server)', async (report, path, lost) => {
      await saveCap();
      const { fetchImpl, asked } = provider(), mode = { serpPanelDelivery: 'live' as const }, searches = () => asked.filter((call) => path.endsWith(call.path)).map(({ task }) => JSON.stringify(task));
      await sweep(0, fetchImpl, ['serp-competitors'], mode);
      let first: string | undefined;
      await failing('put', (key) => !isSavedAnswer(key) || key !== (first ??= key), () => sweep(7, fetchImpl, [report], mode));
      expect(searches()).toHaveLength(1 + lost);
      expect((await recovery(7.1, fetchImpl, [report], false, mode)).outcomes).toMatchObject([{ report, reportDate: '2026-08-03', status: 'success' }]);
      for (const day of [8, 9]) expect((await recovery(day, fetchImpl, [report], false, mode)).outcomes).toEqual([]);

      const all = report === 'serp-panel' ? panelCallCount(PANEL_QUERIES) : 3;
      expect([searches().length, new Set(searches()).size]).toEqual([all, all]);
      expect((await pgAll(`SELECT request_count::int AS searches FROM noticeos.archive_runs WHERE report = '${report}' AND status <> 'error'`)).results).toEqual([{ searches: all - lost }]);
      expect((await pgAll(`SELECT error_message AS message FROM noticeos.archive_runs WHERE report = '${report}' AND error_code LIKE 'dataforseo_partial_%'`)).results)
        .toEqual([{ message: expect.stringContaining(`${lost} of ${all} calls unanswered`) as string }]);
    });

  it.each([['competitor-terms', TERMS, false], ['competitor-terms', TERMS, true], ['serp-panel', SERP_PATH, false], ['serp-panel', SERP_PATH, true]])(
    'stores a report (%s, %s) without the answer that was lost with it, and buys no search again (customer server: %s)', async (report, path, hosted) => {
      await saveCap();
      const { fetchImpl, asked } = provider(), mode = { serpPanelDelivery: 'live' as const, ...(hosted ? HOSTED_AND_DAILY : {}) };
      const searches = () => asked.filter((call) => path.endsWith(call.path)).length;
      await sweep(0, fetchImpl, ['serp-competitors'], mode);
      let lost: string | undefined;
      await failing('put', (key) => !isSavedAnswer(key) || key === (lost ??= key), () => sweep(7, fetchImpl, [report], mode));
      const paid = searches();
      expect(paid).toBe(report === 'serp-panel' ? panelCallCount(PANEL_QUERIES) : 3);
      expect((await recovery(8, fetchImpl, [report], hosted, mode)).outcomes).toMatchObject([{ report, reportDate: '2026-08-03', status: 'success', costUsd: 0 }]);
      expect((await pgAll(`SELECT request_count::int AS searches FROM noticeos.archive_runs WHERE report = '${report}' AND status <> 'error'`)).results).toEqual([{ searches: paid - 1 }]);
      expect((await pgAll(`SELECT error_message AS message FROM noticeos.archive_runs WHERE report = '${report}' AND error_code LIKE 'dataforseo_partial_%'`)).results)
        .toEqual([{ message: expect.stringContaining(`1 of ${paid} calls unanswered`) as string }]);
      expect((await recovery(9, fetchImpl, [report], hosted, mode)).outcomes).toEqual([]);
      expect(searches()).toBe(paid);
    });

  it.each<[server: string, hosted: boolean, repairs: 'weekly' | 'daily', unread: boolean]>([['a customer server', true, 'weekly', false], ['a customer server whose storage fails once more', true, 'weekly', true],
    ['a customer server with a daily recovery', true, 'daily', false], ['a standalone server', false, 'daily', false]])(
    'stores the paid terms of a report with a refused search whose archive was lost, on %s', async (_server, hosted, repairs, unread) => {
      await saveCap();
      const { fetchImpl, take } = provider({ refuses: 'second.example' }), terms = ['competitor-terms'], mode = hosted ? { ...HOSTED, recoveryFollows: repairs === 'daily' } : {};
      const next = (day: number) => repairs === 'weekly' ? sweep(7 + day * 7, fetchImpl, terms, mode) : recovery(7 + day, fetchImpl, terms, hosted, mode);
      await sweep(0, fetchImpl, ['serp-competitors'], mode);
      expect((await failing('put', (key) => !isSavedAnswer(key), () => sweep(7, fetchImpl, terms, mode))).outcomes).toMatchObject([{ errorCode: 'local_store_failed' }]);
      if (unread) expect((await failing('get', isSavedAnswer, () => next(1))).outcomes).toMatchObject([{ errorCode: 'local_store_failed', costUsd: 0 }]);
      expect((await next(unread ? 2 : 1)).outcomes).toMatchObject([{ report: 'competitor-terms', reportDate: '2026-08-03', status: 'success', costUsd: 0 }]);
      expect((await pgAll(`SELECT error_message AS message FROM noticeos.archive_runs WHERE report = 'competitor-terms' AND error_code LIKE 'dataforseo_partial_%'`)).results)
        .toEqual([{ message: expect.stringMatching(/^1 of 3 calls unanswered · 2 answered/u) as string }]);
      expect((await sweep(34, fetchImpl, terms, mode)).attempted).toBe(0);
      boughtOnce(take(TERMS));
    });

  it.each(['weekly', 'daily'])('stores reports at no cost that an earlier version paid for and could not store (repaired by the %s run)', async (repairs) => {
    await saveCap();
    const { fetchImpl, asked } = provider(), reports = [...DATAFORSEO_COMPETITOR_REPORTS, 'serp-panel'], mode = { ...HOSTED, recoveryFollows: repairs === 'daily' };
    await sweep(0, fetchImpl, ['serp-competitors'], mode);
    expect((await failing('put', (key) => !isSavedAnswer(key), () => sweep(7, fetchImpl, reports, mode))).outcomes.map(({ errorCode }) => errorCode)).toEqual(Array(3).fill('local_store_failed'));
    await withoutPlans();
    const paid = asked.length;
    const { outcomes } = await (repairs === 'daily' ? recovery(8, fetchImpl, reports, true, mode) : sweep(9, fetchImpl, reports, mode));
    expect(outcomes.map(({ report, reportDate, status, costUsd }) => [report, reportDate, status, costUsd]).toSorted())
      .toEqual(reports.toSorted().map((report) => [report, '2026-08-03', 'success', 0]));
    expect(await pgCount(`SELECT count(*) AS n FROM ${ARCHIVE_RUNS} WHERE error_code LIKE 'dataforseo_%'`)).toBe(0);
    expect(asked).toHaveLength(paid);
  });

  it('stores both lists from the answers paid for after an older competitor report was archived late', async () => {
    await saveCap();
    let rivals = RIVALS;
    const { fetchImpl, take } = provider({ rivals: () => rivals }), noArchive = <T>(work: () => Promise<T>) => failing('put', (key) => !isSavedAnswer(key), work);
    await sweep(0, fetchImpl, ['serp-competitors'], HOSTED);
    rivals = [footprint('newcomer.example', 900, 1_000)];
    await noArchive(() => sweep(28, fetchImpl, ['serp-competitors'], HOSTED));
    await noArchive(() => sweep(35, fetchImpl, ALL, HOSTED));
    expect([take(COMPETITORS).length, take(QUESTIONS).length]).toEqual([2, 1]);
    boughtOnce(take(TERMS));

    const { outcomes, costUsd } = await sweep(42, fetchImpl, ALL, HOSTED);
    expect(outcomes.map(({ report, reportDate, status }) => [report, reportDate, status])).toEqual(expect.arrayContaining([
      ['serp-competitors', '2026-08-24', 'success'], ['competitor-terms', '2026-08-31', 'success'], ['competitor-questions', '2026-08-31', 'success']]));
    expect([outcomes.length, costUsd]).toEqual([3, 0]);
    for (const day of [49, 56]) await sweep(day, fetchImpl, DATAFORSEO_COMPETITOR_REPORTS, HOSTED);
    expect([take(TERMS).length, take(QUESTIONS).length]).toEqual([3, 1]);
  });

  it.each([['competitor-terms', TERMS], ['serp-panel', SERP_PATH]].flatMap(([report, path]) => [1, 2].flatMap((short) => [[short, report, path, false], [short, report, path, true]] as [number, string, string, boolean][])))(
    'buys no search again whose answer was lost the day after it was refused for free (%i refused, %s, %s, customer server: %s)', async (short, report, path, hosted) => {
      await saveCap();
      const { fetchImpl, asked } = provider(), mode = { serpPanelDelivery: 'live' as const, ...(hosted ? HOSTED_AND_DAILY : {}) };
      const bought = () => asked.filter((call) => path.endsWith(call.path)).map(({ task }) => JSON.stringify(task));
      const all = report === 'serp-panel' ? panelCallCount(PANEL_QUERIES) : 3;
      const refused = (async () => Response.json({ status_code: 20000, cost: 0, tasks: [{ status_code: 40202, status_message: 'Refused.', cost: 0, result: null }] })) as typeof fetch;
      await sweep(0, fetchImpl, ['serp-competitors'], mode);
      await sweep(7, upTo(all - short, path, fetchImpl, refused), [report], mode);
      await failing('put', () => true, () => recovery(8, upTo(1, path, fetchImpl, refused), [report], hosted, mode));
      expect(bought()).toHaveLength(all - short + 1);
      await failing('put', () => true, () => recovery(9, refused, [report], hosted, mode));
      // A cap with room for each search of the list once.
      const cap = report === 'competitor-terms' ? { monthlyCapUsd: 0.072 } : {};
      expect((await recovery(10, fetchImpl, [report], hosted, { ...mode, ...cap })).outcomes).toMatchObject([{ report, reportDate: '2026-08-03', status: 'success' }]);
      expect((await recovery(11, fetchImpl, [report], hosted, mode)).outcomes).toEqual([]);
      expect(bought()).toHaveLength(all);
      expect(new Set(bought()).size).toBe(all);
    });

  it.each([false, true])('stores a list that is paid for in full without the answer it could not use, the day after it could not be stored (customer server: %s)', async (hosted) => {
    await saveCap();
    const { fetchImpl, take } = provider(), terms = ['competitor-terms'], failed = refusing(fetchImpl, 200, 50401);
    let unusable = 0, answered = false;
    const answers = ((input, init) => {
      if (String(init?.body).includes('second.example') && !answered) return failed(input, init);
      if (!String(input).endsWith(TERMS) || !String(init?.body).includes('third.example')) return fetchImpl(input, init);
      unusable += 1;
      return Promise.resolve(Response.json({ status_code: 20000, cost: 0.024, tasks: [{ status_code: 20000, cost: 0.024, result_count: 1, result: [] }] }));
    }) as typeof fetch;
    await sweep(0, fetchImpl, ['serp-competitors'], hosted ? HOSTED_AND_DAILY : {});
    await sweep(7, answers, terms, hosted ? HOSTED_AND_DAILY : {});
    answered = true;
    expect((await failing('put', (key) => !isSavedAnswer(key), () => recovery(8, answers, terms, hosted))).outcomes).toMatchObject([{ errorCode: 'local_store_failed' }]);
    expect((await recovery(9, answers, terms, hosted)).outcomes).toMatchObject([{ reportDate: '2026-08-03', status: 'success', providerRows: 2, costUsd: 0 }]);
    await sweep(14, answers, terms, hosted ? HOSTED_AND_DAILY : {});
    expect([unusable, take(TERMS).map(({ target1 }) => target1)]).toEqual([1, ['first.example', 'second.example']]);
  });

  it('finishes the newer of two lists when that one was stopped while the recovery was starting', async () => {
    const { fetchImpl, take } = provider(), terms = ['competitor-terms'];
    await sweep(0, fetchImpl, ['serp-competitors']);
    await sweep(7, upTo(1, TERMS, fetchImpl, refusing(fetchImpl, 429, 40202)), terms);
    // The newer run ends between the recovery's first look at the stopped reports and its turn.
    let looked = 0;
    const store = new Proxy(env.STORE, { get: (target, key) => key !== 'read' ? Reflect.get(target, key) as unknown
      : async (work: Parameters<typeof target.read>[0]) => {
        const before = looked;
        const rows = await target.read((tx) => work(new Proxy(tx, { get: (inner, name) => name !== 'query' ? Reflect.get(inner, name) as unknown
          : (...[sql, params]: Parameters<typeof tx.query>) => { if (sql.includes(') last_run')) looked += 1; return inner.query(sql, params); } })));
        if (before === 0 && looked === 1) {
          await sweep(9, upTo(1, TERMS, fetchImpl, cutUplink(fetchImpl)), [], { recoveryFollows: false, scheduledAssets: undefined, scope: { asset: SITE, families: terms } });
          await asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');
        }
        return rows;
      } });
    expect((await runDataForSeoRecovery({ ...env, STORE: store }, { nowMs: NOW + 10 * DAY, fetchImpl, login: 'operator-login', password: 'operator-password', retryBackoffMs: [] })).outcomes)
      .toMatchObject([{ reportDate: '2026-08-05', status: 'success' }]);
    await recovery(11, fetchImpl, terms, false);
    boughtOnce(take(TERMS).slice(1));
  });

  // Which day's record can't be read, what was paid for on Tuesday, and what the recovery buys meanwhile. The newer panel is the one to finish either way.
  it.each([['Monday', 1, 0, 0], ['Tuesday', 2, 2, 0], ['Monday', 1, 2, panelCallCount(PANEL_QUERIES) - 2]])(
    'pays for no panel twice while what was paid for on one of its two days (%s) cannot be read (%#)', async (_day, unread, tuesday, meanwhile) => {
    const { fetchImpl, asked } = provider(), panel = ['serp-panel'], live = { serpPanelDelivery: 'live' as const }, dead = cutUplink(fetchImpl);
    const searches = () => asked.filter(({ path }) => SERP_PATH.endsWith(path)).length;
    await sweep(7, upTo(3, SERP_PATH, fetchImpl, dead), panel, live);
    await sweep(8, upTo(tuesday, SERP_PATH, fetchImpl, dead), [], { ...live, scheduledAssets: undefined, scope: { asset: SITE, families: panel } });
    await asOwner('DELETE FROM noticeos.dataforseo_request_charges WHERE NOT provider_completed');
    const paid = searches();

    // One read of the purchase records fails, and those after it work again.
    let reads = 0;
    const store = new Proxy(env.STORE, { get: (target, key) => key !== 'read' ? Reflect.get(target, key) as unknown
      : (work: Parameters<typeof target.read>[0]) => target.read((tx) => work(new Proxy(tx, { get: (inner, name) => name !== 'query' ? Reflect.get(inner, name) as unknown
        : (...[sql, params]: Parameters<typeof tx.query>) => sql.includes('dataforseo_request_charges') && ++reads === unread ? Promise.reject(new Error('Synthetic read failure')) : inner.query(sql, params) }))) });
    const daily = (days: number, on = env) => runDataForSeoRecovery(on, { nowMs: NOW + days * DAY, fetchImpl: cutUplink(fetchImpl, { beaconUp: true, through: () => true }),
      login: 'operator-login', password: 'operator-password', retryBackoffMs: [], ...live });
    const stored = [{ report: 'serp-panel', reportDate: tuesday === 0 ? '2026-08-03' : '2026-08-04', status: 'success' }];
    expect(await daily(9, { ...env, STORE: store })).toMatchObject({ outcomes: meanwhile ? stored : [], repairDiscoveryFailed: true });
    expect([searches(), await owed()]).toEqual([paid + meanwhile, { [SITE]: panel }]);

    expect((await daily(10)).outcomes).toMatchObject(meanwhile ? [] : stored);
    await daily(11);
    expect([searches(), await owed()]).toEqual([panelCallCount(PANEL_QUERIES) + (tuesday === 0 ? 0 : 3), null]);
  });

  it.each([false, true])('fails a recovery that cannot read what was paid for, and finishes the list with the next one (customer server: %s)', async (hosted) => {
    await saveCap();
    const { fetchImpl, take } = provider(), terms = ['competitor-terms'], mode = hosted ? HOSTED_AND_DAILY : {}, stopped = refusing(fetchImpl, 200, 50401);
    await sweep(0, fetchImpl, ['serp-competitors'], mode);
    await sweep(7, ((input, init) => (take(TERMS).length < 1 ? fetchImpl : stopped)(input, init)) as typeof fetch, terms, mode);
    const restore = () => asOwner('GRANT SELECT ON noticeos.dataforseo_request_charges TO noticeos_app;');
    onTestFinished(restore);
    await asOwner('REVOKE SELECT ON noticeos.dataforseo_request_charges FROM noticeos_app;');
    const warned = vi.spyOn(console, 'warn');
    expect(await recovery(8, fetchImpl, terms, hosted)).toMatchObject({ attempted: 0, repairDiscoveryFailed: true });
    expect(warned.mock.calls.map(([line]) => String(line))).toContainEqual(
      expect.stringContaining(`{"event":"dataforseo_stopped_report_waits","asset":"${SITE}","report":"competitor-terms","reportDate":"2026-08-03","code":`));
    warned.mockRestore();
    await restore();
    expect((await recovery(9, fetchImpl, terms, hosted)).outcomes).toMatchObject([{ status: 'success', reportDate: '2026-08-03' }]);
    boughtOnce(take(TERMS));
  });

  it.each<[server: string, recovery: string, approved: boolean, paused: string | null, status: string]>([
    ['a server on its own', 'runs', true, null, 'error'], ['a server on its own', 'is paused with DataForSEO', true, 'dataforseo', 'success'],
    ['a server on its own', 'is paused with the archives', true, 'signal-dumps', 'success'], ['a customer server', 'runs', true, null, 'error'],
    ['a customer server', 'is not approved', false, null, 'success'], ['a customer server', 'is paused', true, 'dataforseo-recovery', 'success'],
  ])('leaves a list that is stopped halfway to the daily recovery only when that runs (%s, the recovery %s)', async (server, _recovery, approved, paused, status) => {
    expect((await seedConfigDocuments(env, { documents: { 'config/constants.json': { monthly_caps: { data_usd: 25 },
      ...(paused ? { schedules: { [paused]: { enabled: false, cron: '15 12 * * *' } } } : {}) } }, actor: 'config:seed',
      force: ['config/constants.json'], reason: 'fixture' }, NOW)).ok).toBe(true);
    forgetConfigCache();
    const { fetchImpl, take } = provider(), terms = ['competitor-terms'], stopped = refusing(fetchImpl, 200, 40210);
    const halfway = ((input, init) => (take(TERMS).length < 1 ? fetchImpl : stopped)(input, init)) as typeof fetch;
    await sweep(0, fetchImpl, ['serp-competitors']);
    if (server === 'a server on its own') {
      expect(await (await collectNow(7, halfway, terms)).json()).toMatchObject({ outcomes: [{ report: terms[0], status }] });
      return;
    }
    const customer = { ...env, NOTICEOS_WORKSPACE_PROFILE: 'hosted' };
    expect(await putCredential(customer, { provider: 'dataforseo', fields: { DATAFORSEO_LOGIN: 'fixture-login', DATAFORSEO_PASSWORD: 'fixture-password' } })).toMatchObject({ ok: true });
    const { connectionId, secretVersion } = await resolveCredential(customer, 'dataforseo', 'store-only');
    expect(await runCustomerDataForSeo(customer, { job: 'dataforseo', signal: new AbortController().signal, authorizePurchase: async () => undefined,
      approval: { workspaceId: await env.STORE.workspaceId(), connectionId: connectionId!, secretVersion: secretVersion!, approvedMonthlyCapUsd: 25,
        assets: [{ asset: SITE, families: terms }], weekly: true, recovery: approved } }, { fetchImpl: halfway, nowMs: NOW + 7 * DAY }))
      .toMatchObject({ outcomes: [{ report: terms[0], status }] });
  });

  it.each([[401, 40100, false, false], [401, 40100, true, false], [401, 40100, true, true], [429, 40202, true, true]])(
    'goes on the next day with a list that is refused with %i halfway under its new date (code %i, customer server: %s, in parts: %s)', async (status, code, hosted, parts) => {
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

      // The old date is over: the first search is bought again under the new one, and only once.
      for (const days of [22, 23, 24]) {
        await daily(days, until(2, refusing(fetchImpl, status, code)));
        expect([take(TERMS).length, (await owed())?.[SITE]]).toEqual([2, terms]);
      }
      await daily(25, fetchImpl);
      expect((await owed())?.[SITE]).toBeUndefined();
      await sweep(28, fetchImpl, terms, mode);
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
      ['the rate limit, named on each search,', hosted, {}, answersAll(40202, true)],
      ['the rate limit', hosted, {}, (async () => Response.json({ status_code: 40202, status_message: 'Refused.', cost: 0, tasks: null }, { status: 429 })) as typeof fetch]]),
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

  it.each([[false, 200, 40202], [true, 200, 40202], [true, 429, 40202], [false, 200, 40210], [true, 200, 40210]])('asks for the rest of a new search panel when DataForSEO refuses the account on the first search, and buys that one the next day (customer server: %s, HTTP %i, code %i)', async (hosted, status, code) => {
    await saveCap();
    const { fetchImpl, asked } = provider(), panel = ['serp-panel'], live = { serpPanelDelivery: 'live' as const };
    const limited = status === 200 ? answersAll(code, true) : (async () => Response.json({ status_code: code, status_message: 'Refused.', cost: 0, tasks: null }, { status })) as typeof fetch;
    const searches = () => asked.filter(({ path }) => SERP_PATH.endsWith(path)).map(({ task }) => JSON.stringify(task));
    let first = true;
    const briefly = ((input, init) => {
      const hit = first && String(input).endsWith(SERP_PATH);
      if (hit) first = false;
      return (hit ? limited : fetchImpl)(input, init);
    }) as typeof fetch;
    const inParts = (days: number) => hosted ? { collection: { dueAt: new Date(NOW + days * DAY).toISOString(), part: 1, stopAtMs: Infinity, closing: false } } : {};
    expect((await sweep(7, briefly, panel, { ...live, ...(hosted ? HOSTED_AND_DAILY : {}), ...inParts(7) })).outcomes).toMatchObject([{ status: 'error', errorCode: expect.stringMatching(/402[01][02]|429/u) as string }]);
    const bought = searches().length;
    expect(bought).toBeGreaterThan(1);
    expect((await recovery(8, fetchImpl, panel, hosted, { ...live, ...inParts(8) })).outcomes).toMatchObject([{ status: 'success', reportDate: '2026-08-03' }]);
    expect([searches().length, new Set(searches()).size]).toEqual([bought + 1, bought + 1]);
  });

  it.each<[status: number, code: number, hosted: boolean, follows: boolean]>([[200, 40202], [429, 40202], [200, 40210]].flatMap(([status, code]) => [false, true].flatMap((hosted) =>
    [true, false].map((follows): [number, number, boolean, boolean] => [status!, code!, hosted, follows]))))(
    'asks for the other competitors when DataForSEO refuses the account on the first one (HTTP %i, code %i, customer server: %s, a recovery follows: %s)', async (status, code, hosted, follows) => {
      await saveCap();
      const { fetchImpl, take } = provider(), terms = ['competitor-terms'], limited = refusing(fetchImpl, status, code);
      const briefly = ((input, init) => (String(init?.body).includes('first.example') ? limited : fetchImpl)(input, init)) as typeof fetch;
      await sweep(0, fetchImpl, ['serp-competitors'], hosted ? HOSTED : {});
      const { outcomes } = await sweep(7, briefly, terms, { ...(hosted ? HOSTED : {}), recoveryFollows: follows });
      expect(take(TERMS).map(({ target1 }) => target1)).toEqual(['second.example', 'third.example']);
      expect(outcomes).toMatchObject([follows ? { status: 'error' } : { status: 'success', providerRows: 2 }]);
      if (follows) expect((await recovery(8, fetchImpl, terms, hosted)).outcomes).toMatchObject([{ status: 'success', reportDate: '2026-08-03', providerRows: 3 }]);
      expect(take(TERMS)).toHaveLength(follows ? 3 : 2);
    });

  it.each([['competitor-terms', TERMS], ['serp-panel', SERP_PATH]])('asks for no more searches of a report (%s) when a rate limit comes after an answer, and buys the rest the next day', async (report, path) => {
    const { fetchImpl, asked } = provider(), live = { serpPanelDelivery: 'live' as const }, limited = answersAll(40202, true);
    const bought = () => asked.filter((call) => path.endsWith(call.path)).length;
    let refused = 0;
    const halfway = ((input, init) => (String(input).endsWith(path) && bought() === 1 ? (refused += 1, limited) : fetchImpl)(input, init)) as typeof fetch;
    await sweep(0, fetchImpl, ['serp-competitors']);
    expect((await sweep(7, halfway, [report], live)).outcomes).toMatchObject([{ status: 'error', errorCode: 'dataforseo_task_40202' }]);
    expect([bought(), refused]).toEqual([1, 1]);
    expect((await recovery(8, fetchImpl, [report], false, live)).outcomes).toMatchObject([{ status: 'success', reportDate: '2026-08-03' }]);
  });

  it.each([true, false])('leaves a list unfinished when the DataForSEO login is replaced halfway, and gets the rest after the new approval (a recovery follows: %s)', async (follows) => {
    await saveCap();
    const { fetchImpl, take } = provider(), terms = ['competitor-terms'], mode = { ...HOSTED, recoveryFollows: follows };
    const approve = async (password: string) => {
      expect(await putCredential(env, { provider: 'dataforseo', fields: { DATAFORSEO_LOGIN: 'fixture-login', DATAFORSEO_PASSWORD: password } })).toMatchObject({ ok: true });
      const { connectionId, secretVersion } = await resolveCredential(env, 'dataforseo', 'store-only');
      return { approvedCredential: { connectionId: connectionId!, secretVersion: secretVersion! } };
    };
    await sweep(0, fetchImpl, ['serp-competitors'], HOSTED);
    const old = await approve('fixture-password');
    let renewed = old;
    const replaced = (async (input, init) => {
      const answer = await fetchImpl(input, init);
      if (String(input).endsWith(TERMS)) renewed = await approve('fixture-password-2');
      return answer;
    }) as typeof fetch;
    expect((await sweep(7, replaced, terms, { ...mode, ...old })).outcomes).toMatchObject([{ status: 'error', errorCode: 'dataforseo_approval_changed' }]);
    expect(take(TERMS).map(({ target1 }) => target1)).toEqual(['first.example']);

    const { outcomes } = follows ? await recovery(8, fetchImpl, terms, true, renewed) : await sweep(14, fetchImpl, terms, { ...mode, ...renewed });
    expect(outcomes).toContainEqual(expect.objectContaining({ status: 'success', reportDate: follows ? '2026-08-03' : '2026-08-10', providerRows: 3 }));
    expect(take(TERMS)).toHaveLength(follows ? 3 : 4);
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
