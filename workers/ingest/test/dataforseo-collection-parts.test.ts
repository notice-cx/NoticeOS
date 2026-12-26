// A paid collection that needs longer than one run may take, collected in parts.
import { env } from 'cloudflare:test';
import { loadMeteredDataSpend } from '@noticeos/contract';
import { beforeEach, expect, it } from 'vitest';
import { forgetConfigCache, seedConfigDocuments } from '../src/config-store.js';
import { runDataForSeoDumps, runDataForSeoRecovery } from '../src/dataforseo-dumps.js';
import { openEgressLaneRecord } from '../src/egress.js';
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
async function collection({ terms = 4, families = ['serp-panel'], cap = 25, answer = () => undefined, lastDay = () => undefined }: {
  terms?: number; families?: string[]; cap?: number; answer?: (search: string) => Response | Error | undefined;
  lastDay?: (term: string) => string | undefined;
} = {}) {
  expect((await seedConfigDocuments(env, { documents: { 'config/constants.json': { monthly_caps: { data_usd: cap } } },
    actor: 'config:seed' }, DUE)).ok).toBe(true);
  let now = DUE, online = true;
  const searches: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    if (init?.method !== 'POST') {
      if (!online) throw new TypeError('fixture has no connection');
      return new Response(null, { status: 204 });
    }
    const [task] = JSON.parse(String(init.body)) as { keyword?: string; device?: string; target?: string }[];
    const search = task!.keyword ? `${task!.keyword} ${task!.device}` : `${String(input)} ${task!.target}`;
    searches.push(search);
    now += SEARCH_MS;
    const other = online ? answer(search) : new TypeError('fixture has no connection');
    if (other instanceof Error) throw other;
    return other ?? Response.json({ status_code: 20000, cost: 0.004, tasks: [{ status_code: 20000, cost: 0.004,
      result: [{ items_count: 1, items: [{ type: 'organic', rank_absolute: 1 }] }] }] });
  };
  let part = 0;
  const options = () => ({ nowMs: now, requestClock: () => now, fetchImpl, login: 'fixture', password: 'fixture', retryBackoffMs: [0], monthlyCapUsd: cap,
    osTimeZone: 'UTC', fenceUnsettled: true as const, scheduledAssets: new Map(SITES.map(site => [site, families])),
    serpPanelConfig: { assets: Object.fromEntries(SITES.map(site => [site,
      { queries: Array.from({ length: terms }, (_, index) => `${site} ${index + 1}`)
        .map(query => ({ query, ...(lastDay(query) ? { until: lastDay(query)! } : {}) })) }])) } });
  return {
    searches,
    get now() { return now; },
    wait(ms: number) { now += ms; },
    connect(up: boolean) { online = up; },
    run: ({ calls = Infinity, closing = false, failedParts = 0, personWaiting }:
      { calls?: number; closing?: boolean; failedParts?: number; personWaiting?: () => Promise<boolean> } = {}) => runDataForSeoDumps(env, { ...options(),
      collection: { dueAt: new Date(DUE).toISOString(), part: ++part, failedParts, stopAtMs: now + calls * SEARCH_MS, closing, personWaiting } }),
    recover: () => runDataForSeoRecovery(env, { ...options(),
      collection: { dueAt: new Date(now).toISOString(), part: 1, stopAtMs: Infinity, closing: false } }),
  };
}

const archives = () => pgRows(`SELECT asset_id AS site, status, error_code AS code, error_message AS message, provider_rows::int AS rows,
  report_date::text AS date, cost_usd::float AS cost FROM noticeos.archive_runs WHERE integration='dataforseo' ORDER BY run_seq`);

it('ends a part after its current search when a person waits, and always buys one search first', async () => {
  const monday = await collection();
  let asked = false;
  const personWaiting = async () => asked || monday.searches.length === 3;
  expect(await monday.run({ personWaiting })).toMatchObject({ attempted: 0, unfinished: 2 });
  expect(monday.searches).toHaveLength(3);
  // A person who asks again and again slows the collection down, and never stops it.
  asked = true;
  for (let part = 0; part < 5; part++) await monday.run({ personWaiting });
  expect(monday.searches).toHaveLength(8);
  asked = false;
  expect(await monday.run({ personWaiting })).toMatchObject({ unfinished: 0 });
  expect(monday.searches).toHaveLength(16);
  expect(new Set(monday.searches).size).toBe(16);
  expect((await archives()).map(({ site, status, rows }) => [site, status, rows])).toEqual(SITES.map(site => [site, 'success', 8]));
});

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

it('goes on with a panel that a rate limit stops every day after its week, and buys no search of the new week twice', async () => {
  const DAY = 86_400_000, paid: string[] = [];
  let left = Infinity;
  const monday = await collection({ terms: 8, answer: (search) => {
    if (left-- <= 0) return Response.json({ status_code: 40202, cost: 0, tasks: null }, { status: 429 });
    paid.push(search);
    return undefined;
  } });
  await monday.run({ calls: 3 });
  monday.connect(false);
  await monday.run();
  const reportDate = async () => (await openEgressLaneRecord(env, 'dataforseo'))?.reportDate;
  expect([paid.length, await reportDate()]).toEqual([3, '2026-08-03']);

  // The week is over, so the panels are bought for a new one: none on the first day, then four searches a day.
  monday.connect(true);
  monday.wait(7 * DAY);
  paid.length = 0;
  for (const day of [0, 1, 2, 3]) {
    left = day === 0 ? 0 : 4;
    await monday.recover();
    expect([paid.length, new Set(paid).size, await reportDate()]).toEqual([4 * day, 4 * day, '2026-08-10']);
    monday.wait(DAY);
  }
  left = Infinity;
  await monday.recover();
  expect([paid.length, new Set(paid).size, await reportDate()]).toEqual([32, 32, undefined]);
  expect((await archives()).filter(({ status }) => status === 'success')).toMatchObject(SITES.map(site => ({ site, rows: 16, date: '2026-08-10' })));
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

/** Monday is the last day of the first site's first two terms and of every term of the second site. */
const endsMonday = (term: string) => term.startsWith(SITES[1]!) || /[12]$/u.test(term) ? '2026-08-03' : undefined;

it('keeps the pages it paid for when a term ends between two parts, buys no more of it, and owes nothing for a panel that ended', async () => {
  const monday = await collection({ lastDay: endsMonday });
  expect(await monday.run({ calls: 3 })).toMatchObject({ attempted: 0, unfinished: 2 });
  monday.wait(20 * 60_000);
  expect(await monday.run()).toMatchObject({ attempted: 1, succeeded: 1, unfinished: 0 });
  expect(monday.searches).toEqual([['1', 'mobile'], ['1', 'desktop'], ['2', 'mobile'], ['3', 'mobile'], ['3', 'desktop'], ['4', 'mobile'], ['4', 'desktop']]
    .map(([term, device]) => `${SITES[0]} ${term} ${device}`));
  expect(await archives()).toMatchObject([{ site: SITES[0], status: 'success', rows: 7, date: '2026-08-03', cost: 0.028 }]);
});

it('does not count a term that ended as missing when the collection closes', async () => {
  const monday = await collection({ lastDay: endsMonday });
  await monday.run({ calls: 3 });
  monday.wait(23 * 3_600_000);
  expect(await monday.run({ closing: true })).toMatchObject({ attempted: 1, unfinished: 0 });
  expect(await archives()).toMatchObject([{ site: SITES[0], status: 'success', rows: 3 },
    { site: SITES[0], status: 'error', message: expect.stringMatching(/^4 of 7 calls unanswered/u) }]);
});

it('waits out a lost connection, then finishes the same collection', async () => {
  const monday = await collection();
  await monday.run({ calls: 3 });
  monday.connect(false);
  expect(await monday.run()).toMatchObject({ attempted: 0, unfinished: 2, backOff: true });
  expect(await openEgressLaneRecord(env, 'dataforseo')).toMatchObject({ unmeasuredAssets: SITES });
  // The search the outage cut off may have been billed. No other one is sent until the connection is back.
  expect(await monday.run()).toMatchObject({ attempted: 0, unfinished: 2, backOff: true });
  expect(monday.searches).toHaveLength(4);
  expect(await archives()).toEqual([]);
  monday.wait(2 * 3_600_000);
  monday.connect(true);
  const back = await monday.run();
  expect(back).toMatchObject({ attempted: 2, succeeded: 2, unfinished: 0 });
  expect(back.backOff).toBeUndefined();
  expect(await archives()).toMatchObject([{ site: SITES[0], status: 'success', rows: 7 }, { site: SITES[0], status: 'error', code: 'dataforseo_partial_uncertain' },
    { site: SITES[1], status: 'success', rows: 8 }]);
  // The next day's outage recovery has nothing left to buy.
  expect(await openEgressLaneRecord(env, 'dataforseo')).toBeNull();
  monday.wait(12 * 3_600_000);
  expect(await monday.recover()).toMatchObject({ attempted: 0 });
  expect(monday.searches).toHaveLength(16);
  expect(new Set(monday.searches).size).toBe(16);
});

it('files what the recovery buys after a day without a connection under the day the collection was due', async () => {
  const monday = await collection();
  await monday.run({ calls: 3 });
  monday.connect(false);
  await monday.run();
  monday.wait(24 * 3_600_000);
  expect(await monday.run({ closing: true })).toMatchObject({ unfinished: 0 });
  monday.connect(true);
  monday.wait(12 * 3_600_000);
  expect(await monday.recover()).toMatchObject({ attempted: 1, succeeded: 1 });
  expect((await archives()).map(({ site, status, rows, date }) => [site, status, rows, date])).toEqual([[SITES[0], 'success', 3, '2026-08-03'],
    [SITES[0], 'error', 0, '2026-08-03'], [SITES[1], 'error', 0, '2026-08-03'], [SITES[1], 'success', 8, '2026-08-03']]);
  expect(new Set(monday.searches).size).toBe(monday.searches.length);
});

it('does not count the searches a part had no time for as lost', async () => {
  const monday = await collection({ answer: search => search === `${SITES[0]} 2 desktop` ? new TypeError('fixture connection lost') : undefined });
  // The part's last search is the lost one.
  expect(await monday.run({ calls: 4 })).toMatchObject({ attempted: 0, unfinished: 2 });
  expect(await monday.run()).toMatchObject({ attempted: 2, succeeded: 2, unfinished: 0 });
  expect(await archives()).toMatchObject([{ site: SITES[0], status: 'success', rows: 7 },
    { site: SITES[0], status: 'error', message: expect.stringMatching(/^1 of 8 calls unanswered/u) }, { site: SITES[1], status: 'success', rows: 8 }]);
});

it('ends a part after three lost searches, and later parts go on with the same site', async () => {
  const monday = await collection({ answer: search => search.startsWith(`${SITES[0]} `) && !search.startsWith(`${SITES[0]} 1 `)
    ? new TypeError('fixture connection lost') : undefined });
  expect(await monday.run()).toMatchObject({ attempted: 0, unfinished: 2, backOff: true });
  expect(monday.searches).toHaveLength(5);
  // The three lost before do not count again, and the last three end the site.
  expect(await monday.run()).toMatchObject({ attempted: 1, succeeded: 1, unfinished: 1, backOff: true });
  expect(monday.searches).toHaveLength(8);
  expect(await monday.run()).toMatchObject({ attempted: 1, succeeded: 1, unfinished: 0 });
  expect(monday.searches).toHaveLength(16);
  expect(new Set(monday.searches).size).toBe(16);
  expect(await archives()).toMatchObject([{ site: SITES[0], status: 'success', rows: 2 },
    { site: SITES[0], status: 'error', message: expect.stringMatching(/^6 of 8 calls unanswered/u) }, { site: SITES[1], status: 'success', rows: 8 }]);
});

it('gives up three reports, not all of them, when the provider fails for a while', async () => {
  let failing = true;
  const monday = await collection({ families: ['backlinks-summary', 'backlinks-anchors', 'backlinks-referring-domains'],
    answer: () => failing ? new Response(null, { status: 500 }) : undefined });
  expect(await monday.run()).toMatchObject({ attempted: 3, failed: 3, unfinished: 3, backOff: true });
  failing = false;
  expect(await monday.run()).toMatchObject({ attempted: 3, succeeded: 3, unfinished: 0, failedBefore: 3 });
  expect(monday.searches).toHaveLength(6);
  expect(new Set(monday.searches).size).toBe(6);
});

/** DataForSEO's answer when a live search passes its time: a failed task with a stated price. */
const timedOut = () => Response.json({ status_code: 20000, cost: 0.004,
  tasks: [{ status_code: 50401, status_message: 'Internal Error - Timeout.', cost: 0.004, result: null }] });

it('asks a timed-out search again, in the next part when this one has no time left', async () => {
  const slow = `${SITES[0]} 2 desktop`;
  let left = 1;
  const monday = await collection({ answer: search => search === slow && left-- > 0 ? timedOut() : undefined });
  // The timed-out search is the last this part has time for.
  expect(await monday.run({ calls: 4 })).toMatchObject({ attempted: 0, unfinished: 2 });
  expect(await monday.run()).toMatchObject({ attempted: 2, succeeded: 2, unfinished: 0 });
  expect(monday.searches.filter(search => search === slow)).toHaveLength(2);
  expect(await archives()).toMatchObject([{ site: SITES[0], status: 'success', rows: 8 }, { site: SITES[1], status: 'success', rows: 8 }]);
  // Both attempts count against the monthly limit.
  expect((await loadMeteredDataSpend(env.STORE, new Date(monday.now))).spentUsd).toBeCloseTo(17 * 0.004);
});

it('ends a part after three searches that never answered, and asks none of them again', async () => {
  const slow = [1, 2, 3, 4].map(index => `${SITES[0]} ${index} desktop`);
  const monday = await collection({ answer: search => slow.includes(search) ? timedOut() : undefined });
  expect(await monday.run()).toMatchObject({ attempted: 0, unfinished: 2, backOff: true });
  expect(await monday.run()).toMatchObject({ attempted: 2, succeeded: 2, unfinished: 0 });
  // The fixture allows one retry.
  for (const search of slow) expect(monday.searches.filter(sent => sent === search)).toHaveLength(2);
  expect(monday.searches).toHaveLength(16 + 4);
  expect(await archives()).toMatchObject([{ site: SITES[0], status: 'success' },
    { site: SITES[0], status: 'error', code: 'dataforseo_partial_50401', message: expect.stringMatching(/^4 of 8 calls unanswered/u) },
    { site: SITES[1], status: 'success', rows: 8 }]);
});

it('holds the cap across parts, counting a search whose price never came', async () => {
  const lost = `${SITES[0]} 1 mobile`;
  // Room for one panel, but not for the whole of a second one.
  const monday = await collection({ cap: 0.09, answer: search => search === lost ? new TypeError('fixture connection lost') : undefined });
  let last;
  do last = await monday.run({ calls: 3 }); while (last.unfinished);
  expect(monday.searches).toHaveLength(8);
  expect(await archives()).toMatchObject([{ status: 'success', rows: 7 }, { status: 'error', code: 'dataforseo_partial_uncertain' },
    { site: SITES[1], status: 'error', code: 'budget_exhausted' }]);
  const [held] = await pgRows(`SELECT sum(coalesce(provider_cost_usd,reserve_usd))::float AS usd FROM noticeos.dataforseo_request_charges`);
  expect(held!.usd).toBeCloseTo(0.036);
});

it('starts a panel only when the cap has room for every one of its searches', async () => {
  const full = () => Response.json({ status_code: 20000, cost: 0.008, tasks: [{ status_code: 20000, cost: 0.008,
    result: [{ items_count: 1, items: [{ type: 'organic', rank_absolute: 1 }] }] }] });
  // 44 searches at $0.008 cost $0.352. After the first site $0.298 is left.
  const monday = await collection({ terms: 22, cap: 0.65, answer: full });
  expect(await monday.run()).toMatchObject({ unfinished: 0 });
  expect(monday.searches).toHaveLength(44);
  expect(await archives()).toMatchObject([{ site: SITES[0], status: 'success', rows: 44 },
    { site: SITES[1], status: 'error', code: 'budget_exhausted', cost: 0 }]);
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

it('starts at the next site after three failed parts, and keeps its order until then', async () => {
  const monday = await collection({ answer: search => search.startsWith(`${SITES[0]} `)
    ? Response.json({ status_code: 50000, cost: 0, tasks: [] }, { status: 429, headers: { 'retry-after': '3600' } }) : undefined });
  for (const failedParts of [0, 1, 2]) {
    expect(await monday.run({ failedParts })).toMatchObject({ attempted: 0, unfinished: 2, backOff: true });
    expect(new Set(monday.searches.splice(0).map(search => search.split(' ')[0]))).toEqual(new Set([SITES[0]]));
  }
  // The other site is collected first, and the failing one is still tried after it.
  expect(await monday.run({ failedParts: 3 })).toMatchObject({ attempted: 1, succeeded: 1, unfinished: 1, backOff: true, outcomes: [{ asset: SITES[1] }] });
  expect(monday.searches.map(search => search.split(' ')[0])).toEqual([...Array<string>(8).fill(SITES[1]!), ...Array<string>(3).fill(SITES[0]!)]);
});
