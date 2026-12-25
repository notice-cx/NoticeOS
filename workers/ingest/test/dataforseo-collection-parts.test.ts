// A paid collection that needs longer than one run may take, collected in parts.
import { env } from 'cloudflare:test';
import { loadMeteredDataSpend } from '@noticeos/contract';
import { beforeEach, expect, it } from 'vitest';
import { forgetConfigCache, seedConfigDocuments } from '../src/config-store.js';
import { runDataForSeoDumps } from '../src/dataforseo-dumps.js';
import { emptyTables, pgRows, reset } from './helpers.js';

const DUE = Date.parse('2026-08-03T23:50:00.000Z');
const SEARCH_MS = 81_000;
const SITES = ['meadow.example', 'northwind.example'];

beforeEach(async () => {
  await reset();
  await emptyTables(['config_documents']);
  forgetConfigCache();
});

/** One Monday's collection of two sites, `terms` searched on two devices each. */
async function collection({ terms = 4, cap = 25, answer = () => undefined }: {
  terms?: number; cap?: number; answer?: (keyword: string) => Response | Error | undefined;
} = {}) {
  expect((await seedConfigDocuments(env, { documents: { 'config/constants.json': { monthly_caps: { data_usd: cap } } },
    actor: 'config:seed' }, DUE)).ok).toBe(true);
  let now = DUE;
  const searches: string[] = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    if (init?.method !== 'POST') return new Response(null, { status: 204 });
    const [task] = JSON.parse(String(init.body)) as { keyword: string; device: string }[];
    searches.push(`${task!.keyword} ${task!.device}`);
    now += SEARCH_MS;
    const other = answer(`${task!.keyword} ${task!.device}`);
    if (other instanceof Error) throw other;
    return other ?? Response.json({ status_code: 20000, cost: 0.004, tasks: [{ status_code: 20000, cost: 0.004,
      result: [{ items_count: 1, items: [{ type: 'organic', rank_absolute: 1 }] }] }] });
  };
  let part = 0;
  return {
    searches,
    get now() { return now; },
    wait(ms: number) { now += ms; },
    run: ({ calls = Infinity, closing = false } = {}) => runDataForSeoDumps(env, {
      nowMs: now, requestClock: () => now, fetchImpl, login: 'fixture', password: 'fixture', retryBackoffMs: [0], monthlyCapUsd: cap,
      fenceUnsettled: true, scheduledAssets: new Map(SITES.map(site => [site, ['serp-panel']])),
      serpPanelConfig: { assets: Object.fromEntries(SITES.map(site => [site,
        { queries: Array.from({ length: terms }, (_, index) => `${site} ${index + 1}`) }])) },
      collection: { dueAt: new Date(DUE).toISOString(), part: ++part, stopAtMs: now + calls * SEARCH_MS, closing },
    }),
  };
}

const archives = () => pgRows(`SELECT asset_id AS site, status, error_code AS code, error_message AS message, provider_rows::int AS rows,
  report_date::text AS date, cost_usd::float AS cost FROM noticeos.archive_runs WHERE integration='dataforseo' ORDER BY run_seq`);

it('finishes every site in parts, across midnight, and buys no search twice', async () => {
  const monday = await collection();
  // Three searches fit in a part, and a site has eight.
  expect(await monday.run({ calls: 3 })).toMatchObject({ attempted: 0, unfinished: 2 });
  expect(await archives()).toEqual([]);
  expect(await monday.run({ calls: 3 })).toMatchObject({ attempted: 0, unfinished: 2 });
  expect(await monday.run({ calls: 3 })).toMatchObject({ attempted: 1, succeeded: 1, unfinished: 1 });
  monday.wait(20 * 60_000);
  expect(new Date(monday.now).toISOString()).toMatch(/^2026-08-04/);
  expect(await monday.run()).toMatchObject({ attempted: 1, succeeded: 1, unfinished: 0 });
  expect(await monday.run()).toMatchObject({ attempted: 0, unfinished: 0 });
  expect(monday.searches).toHaveLength(16);
  expect(new Set(monday.searches).size).toBe(16);
  expect(await archives()).toEqual(SITES.map(site =>
    ({ site, status: 'success', code: null, message: null, rows: 8, date: '2026-08-03', cost: 0.032 })));
  expect((await loadMeteredDataSpend(env.STORE, new Date(monday.now))).spentUsd).toBeCloseTo(0.064);
});

it('keeps a panel whose search was lost, marks it partial, and never sends that search again', async () => {
  const lost = `${SITES[0]} 2 desktop`;
  const monday = await collection({ answer: search => search === lost ? new TypeError('fixture connection lost') : undefined });
  expect(await monday.run({ calls: 5 })).toMatchObject({ attempted: 0, unfinished: 2 });
  expect(await monday.run()).toMatchObject({ attempted: 2, succeeded: 2, unfinished: 0,
    outcomes: [{ asset: SITES[0], unconfirmedCost: true }, { asset: SITES[1] }] });
  expect(monday.searches.filter(search => search === lost)).toHaveLength(1);
  expect(await archives()).toMatchObject([
    { site: SITES[0], status: 'success', rows: 7 },
    { site: SITES[0], status: 'error', code: 'dataforseo_partial_uncertain', message: expect.stringMatching(/^1 of 8 calls unanswered/u) },
    { site: SITES[1], status: 'success', rows: 8 },
  ]);
  expect(await monday.run()).toMatchObject({ attempted: 0, unfinished: 0 });
});

it('stops buying a panel after three lost searches and still collects the next site', async () => {
  const monday = await collection({ answer: search => search.startsWith(`${SITES[0]} `) && !search.startsWith(`${SITES[0]} 1 `)
    ? new TypeError('fixture connection lost') : undefined });
  expect(await monday.run()).toMatchObject({ attempted: 2, succeeded: 2, unfinished: 0 });
  // Two answered, three lost, three not bought.
  expect(monday.searches.filter(search => search.startsWith(SITES[0]!))).toHaveLength(5);
  expect((await archives())[1]).toMatchObject({ site: SITES[0], status: 'error', message: expect.stringMatching(/^6 of 8 calls unanswered/u) });
});

it('holds the cap across parts, counting a search whose price never came', async () => {
  const lost = `${SITES[0]} 1 mobile`;
  // Room for one panel, but not for the whole of a second one.
  const monday = await collection({ cap: 0.28, answer: search => search === lost ? new TypeError('fixture connection lost') : undefined });
  while ((await monday.run({ calls: 3 })).unfinished) { /* the next part goes on */ }
  expect(monday.searches).toHaveLength(8);
  expect(await archives()).toMatchObject([{ status: 'success', rows: 7 }, { status: 'error', code: 'dataforseo_partial_uncertain' },
    { site: SITES[1], status: 'error', code: 'budget_exhausted' }]);
  const [held] = await pgRows(`SELECT sum(coalesce(provider_cost_usd,reserve_usd))::float AS usd FROM noticeos.dataforseo_request_charges`);
  expect(held!.usd).toBeCloseTo(0.032);
});

it('records what an interrupted collection never reached once its time is over, and buys nothing then', async () => {
  const monday = await collection();
  await monday.run({ calls: 3 });
  monday.wait(23 * 3_600_000);
  expect(await monday.run({ closing: true })).toMatchObject({ attempted: 2, unfinished: 0 });
  expect(monday.searches).toHaveLength(3);
  expect(await archives()).toMatchObject([
    { site: SITES[0], status: 'success', rows: 3, date: '2026-08-03' },
    { site: SITES[0], status: 'error', code: 'dataforseo_partial_collection_incomplete', message: expect.stringMatching(/^5 of 8 calls unanswered.*interrupted/u) },
    { site: SITES[1], status: 'error', code: 'dataforseo_collection_incomplete', message: expect.stringContaining('interrupted') },
  ]);
});
