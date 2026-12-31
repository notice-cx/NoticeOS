// The weekly tracked searches, handed in to DataForSEO's Standard queue and
// collected in later passes. The provider here is invented and has a clock,
// a list of finished tasks and a bill of its own.
import { env } from 'cloudflare:test';
import { loadMeteredDataSpend, SERP_PANEL_DELIVERY, serpPanelCallUsd } from '@noticeos/contract';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DATAFORSEO_QUEUE_PATHS } from '../../../scripts/customer-dataforseo-egress.mts';
import { forgetConfigCache, seedConfigDocuments } from '../src/config-store.js';
import { credentialSummary, putCredential } from '../src/credentials.js';
import { DATAFORSEO_CHECKPOINT_PREFIX, runDataForSeoDumps, runDataForSeoRecovery } from '../src/dataforseo-dumps.js';
import { forgetIsolateState } from '../src/isolate-state.js';
import { LOCAL_STORE_FAILED } from '../src/signal-dumps.js';
import { ARCHIVE_RUNS, emptyTables, pgFirst, pgRows, reset } from './helpers.js';

const DUE = Date.parse('2026-08-03T12:45:00.000Z');
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const SITES = ['meadow.example', 'northwind.example'];
// A search costs less than was stated when it was handed in, once it is finished.
const PRICE = serpPanelCallUsd('queue'), FINAL_PRICE = 0.0018;
const LIVE_PATH = '/serp/google/organic/live/advanced';

beforeEach(async () => {
  await reset();
  await emptyTables(['config_documents']);
  forgetConfigCache();
});
afterEach(() => { vi.restoreAllMocks(); });

interface Task { id: string; search: string; tag: string; acceptedAt: number; readyAt: number }
type Fate = 'answer lost' | 'never arrived' | 'fails' | 'stuck' | 'withheld' | 'login refused' | 'refused' | undefined;

/** Two sites, each with two terms on two devices, and one invented provider. */
async function weekly({ sites = SITES, terms = 2, cap = 25, standalone = false, readyAfter = 5 * MINUTE, lastDay, timeZone = 'UTC', storedLogin = false }: {
  sites?: string[]; terms?: number; cap?: number; standalone?: boolean; readyAfter?: number;
  /** The last day on which the second term of each site is tracked. */
  lastDay?: string;
  timeZone?: string;
  /** Read the login from the store, whose state the Integrations page shows. */
  storedLogin?: boolean;
} = {}) {
  expect((await seedConfigDocuments(env, { documents: { 'config/constants.json': { monthly_caps: { data_usd: cap } } },
    actor: 'config:seed' }, DUE)).ok).toBe(true);
  let now = DUE, online = true, part = 0, credit = Infinity, answering = true;
  const tasks: Task[] = [], bodies: Record<string, unknown>[] = [], live: string[] = [], asked: string[] = [];
  let lists = 0, accepts: (count: number) => void = () => {}, asks: () => void = () => {};
  const fates = new Map<string, Fate[]>();
  const envelope = (task: Record<string, unknown>, cost = 0) => Response.json({ status_code: 20000, cost, tasks: [{ cost, ...task }] });
  const result = (search: string) => [{ keyword: search, items_count: 2, items: [{ type: 'ai_overview', rank_absolute: 1 },
    { type: 'organic', rank_absolute: 2, domain: 'other.example', url: 'https://other.example/' }] }];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input)), path = url.pathname.replace('/v3', '');
    now += 1_000;
    if (!online) throw new TypeError('fixture has no connection');
    if (url.hostname !== 'api.dataforseo.com') return new Response(null, { status: 204 });
    if (path.startsWith(DATAFORSEO_QUEUE_PATHS.result)) {
      const id = path.slice(DATAFORSEO_QUEUE_PATHS.result.length), task = tasks.find(item => item.id === id);
      asked.push(id);
      asks();
      if (!answering) return Response.json({ status_code: 50000, status_message: 'Internal Error.', tasks: [] }, { status: 500 });
      // DataForSEO keeps an answer for 30 days.
      if (!task || now >= task.acceptedAt + 30 * DAY) return envelope({ status_code: 40401, status_message: 'Task Not Found.', result: null });
      const fate = fates.get(task.search)?.[tasks.filter(item => item.search === task.search).indexOf(task)];
      if (fate === 'withheld') return Response.json({ status_code: 40400, status_message: 'Not Found.', tasks: [] }, { status: 404 });
      if (fate === 'login refused') return Response.json({ status_code: 40100, status_message: 'You are not authorized.', tasks: [] }, { status: 401 });
      if (now < task.readyAt || fate === 'stuck') return envelope({ id, status_code: 40602, status_message: 'Task In Queue.', result: null });
      if (fate === 'fails') return envelope({ id, status_code: 40101, status_message: 'Internal SE Error.', result: null });
      return envelope({ id, status_code: 20000, result: result(task.search) }, FINAL_PRICE);
    }
    const [body] = JSON.parse(String(init!.body)) as [Record<string, unknown>];
    if (path === DATAFORSEO_QUEUE_PATHS.accepted) {
      lists++;
      if (!answering) return Response.json({ status_code: 50000, status_message: 'Internal Error.', tasks: [] }, { status: 500 });
      const at = (value: unknown) => Date.parse(String(value).replace(' ', 'T').replace(' +00:00', 'Z'));
      if (at(body.datetime_to) > now) return envelope({ status_code: 40501, status_message: "Invalid Field: 'datetime_to'.", result: null });
      const rows = tasks.filter(task => task.acceptedAt >= at(body.datetime_from) && task.acceptedAt <= at(body.datetime_to) && now >= task.readyAt);
      return envelope({ status_code: 20000, result: rows.slice(Number(body.offset), Number(body.offset) + Number(body.limit))
        .map(task => ({ id: task.id, cost: FINAL_PRICE, metadata: { tag: task.tag } })) });
    }
    const search = `${String(body.keyword)} ${String(body.device)}`;
    if (path === LIVE_PATH) {
      live.push(search);
      if (fates.get(search)?.[0] === 'answer lost') throw new TypeError('fixture connection lost');
      const cost = serpPanelCallUsd('live');
      return envelope({ status_code: 20000, result: result(search) }, cost);
    }
    expect(path).toBe(DATAFORSEO_QUEUE_PATHS.handIn);
    if (tasks.length >= credit) return Response.json({ status_code: 40200, status_message: 'Payment Required.', cost: 0, tasks: [] }, { status: 402 });
    bodies.push(body);
    const fate = fates.get(search)?.[bodies.filter(item => `${String(item.keyword)} ${String(item.device)}` === search).length - 1];
    if (fate === 'never arrived') throw new TypeError('fixture connection lost');
    if (fate === 'refused') return envelope({ status_code: 40501, status_message: "Invalid Field: 'keyword'.", result: null });
    const task = { id: crypto.randomUUID(), search, tag: String(body.tag), acceptedAt: now, readyAt: now + readyAfter };
    tasks.push(task);
    accepts(tasks.length);
    init!.signal?.throwIfAborted();
    if (fate === 'answer lost') throw new TypeError('fixture connection lost');
    return envelope({ id: task.id, status_code: 20100, status_message: 'Task Created.', result: null }, PRICE);
  };
  /** Without `delivery` the collection asks as it ships. */
  const options = (delivery?: 'live' | 'queue') => ({ nowMs: now, requestClock: () => now, fetchImpl, retryBackoffMs: [0],
    ...(storedLogin ? {} : { login: 'fixture', password: 'fixture' }),
    monthlyCapUsd: cap, osTimeZone: timeZone, serpPanelDelivery: delivery, scheduledAssets: new Map(sites.map(site => [site, ['serp-panel']])),
    queueWait: async () => { now += 5 * MINUTE; },
    ...(standalone ? {} : { fenceUnsettled: true as const }),
    serpPanelConfig: { assets: Object.fromEntries(sites.map(site => [site, { queries: Array.from({ length: terms }, (_, index) =>
      index === 1 && lastDay ? { query: `${site} 2`, until: lastDay } : `${site} ${index + 1}`) }])) } });
  return {
    tasks, bodies, live, asked,
    get now() { return now; },
    get lists() { return lists; },
    /** Called with the count each time the provider accepts a search, before it answers. */
    set accepts(hook: typeof accepts) { accepts = hook; },
    /** Called each time the provider is asked for a result, before it answers. */
    set asks(hook: typeof asks) { asks = hook; },
    /** The searches handed in, in order, as often as each was. */
    get handedIn() { return bodies.map(body => `${String(body.keyword)} ${String(body.device)}`); },
    /** What becomes of each hand-in of one search, the first one first. */
    fate(search: string, ...each: Fate[]) { fates.set(search, each); },
    wait(ms: number) { now += ms; },
    connect(up: boolean) { online = up; },
    /** Whether DataForSEO hands out results and its list. */
    set answering(works: boolean) { answering = works; },
    /** How many searches the account can still pay for in all. */
    set credit(searches: number) { credit = searches; },
    /** How many terms the settings of each site have from now on. */
    set terms(count: number) { terms = count; },
    /** One part of a customer server's collection. The process ends after it. */
    async part({ closing = false, stopAtMs = Infinity, signal, personWaiting, delivery, dueAt = DUE, recoveryFollows }: { recoveryFollows?: boolean; closing?: boolean; stopAtMs?: number; signal?: AbortSignal;
      personWaiting?: () => Promise<boolean>; delivery?: 'live' | 'queue'; dueAt?: number } = {}) {
      forgetIsolateState();
      return runDataForSeoDumps(env, { ...options(delivery), signal, recoveryFollows,
        collection: { dueAt: new Date(dueAt).toISOString(), part: ++part, stopAtMs, closing, personWaiting } });
    },
    /** The first part of the weekly collection that was due at `dueAt`. */
    async first(dueAt: number) {
      part = 0;
      return this.part({ dueAt });
    },
    /** A whole sweep of the standalone app. */
    async sweep(more: Partial<Parameters<typeof runDataForSeoDumps>[1]> = {}) {
      forgetIsolateState();
      return runDataForSeoDumps(env, { ...options(), ...more });
    },
    /** The daily recovery of the standalone app. */
    async daily(more: Partial<Parameters<typeof runDataForSeoRecovery>[1]> = {}) {
      forgetIsolateState();
      return runDataForSeoRecovery(env, { ...options(), ...more });
    },
    /** One part of the customer server's recovery that was due at `dueAt`. */
    async recover(dueAt: number, number: number) {
      forgetIsolateState();
      return runDataForSeoRecovery(env, { ...options(), collection: { dueAt: new Date(dueAt).toISOString(), part: number, stopAtMs: Infinity, closing: false } });
    },
  };
}

const archives = () => pgRows(`SELECT asset_id AS site, status, error_code AS code, error_message AS message, provider_rows::int AS rows,
  report_date::text AS date, cost_usd::float AS cost FROM noticeos.archive_runs WHERE integration='dataforseo' ORDER BY run_seq`);
const charges = () => pgRows<{ cost: number | null; completed: boolean }>(`SELECT provider_cost_usd::float AS cost, provider_completed AS completed
  FROM noticeos.dataforseo_request_charges ORDER BY reserved_at`);
const spent = async (at: number) => (await loadMeteredDataSpend(env.STORE, new Date(at))).spentUsd;
const landed = (rows: number, cost: number, date = '2026-08-03') => SITES.map(site => ({ site, status: 'success', code: null, message: null, rows, date, cost }));
/** While `work` runs, the storage takes nothing whose key has one of these in it. */
async function refusing<T>(parts: string[], work: () => Promise<T>, saved = 0): Promise<T> {
  const put = env.RAW_SIGNALS.put.bind(env.RAW_SIGNALS);
  let left = saved;
  const storage = vi.spyOn(env.RAW_SIGNALS, 'put').mockImplementation(((key: string, ...rest: [never, never]) =>
    parts.some(part => key.includes(part)) && left-- <= 0 ? Promise.reject(new Error('fixture storage is full')) : put(key, ...rest)) as typeof put);
  try { return await work(); } finally { storage.mockRestore(); }
}
type Monday = Awaited<ReturnType<typeof weekly>>;
/** The whole weekly collection, with a daily recovery to follow. */
async function collectAll(monday: Monday, standalone: boolean) {
  if (standalone) return monday.sweep();
  let last = await monday.part({ recoveryFollows: true });
  while (last.unfinished && monday.now < DUE + 4 * HOUR) { monday.wait(5 * MINUTE); last = await monday.part({ recoveryFollows: true }); }
  return last;
}
/** The daily recovery so many days later. That of a customer server never has a closing part. */
async function recoverOn(monday: Monday, standalone: boolean, day: number) {
  monday.wait(DUE - 30 * MINUTE + day * DAY - monday.now);
  return standalone ? monday.daily() : monday.recover(monday.now, 1);
}
const SEARCHES = SITES.flatMap(site => [1, 2].flatMap(term => ['mobile', 'desktop'].map(device => `${site} ${term} ${device}`))).sort();

it.each(['customer server', 'standalone installation'] as const)('buys the weekly collection of a %s through the queue, stores every panel whole and pays for no search twice', async (kind) => {
  const standalone = kind === 'standalone installation', monday = await weekly({ standalone });
  if (standalone) expect(await monday.sweep()).toMatchObject({ attempted: 2, succeeded: 2 });
  else {
    expect(await monday.part()).toMatchObject({ attempted: 0, unfinished: 2, waiting: true });
    monday.wait(5 * MINUTE);
    expect(await monday.part()).toMatchObject({ attempted: 2, succeeded: 2, unfinished: 0 });
  }
  expect([SERP_PANEL_DELIVERY, monday.live]).toEqual(['queue', []]);
  expect(monday.handedIn.toSorted()).toEqual(SEARCHES);
  expect((await archives()).toSorted((one, other) => String(one.site).localeCompare(String(other.site)))).toEqual(landed(8, 4 * PRICE));
  expect(await charges()).toEqual(Array(8).fill({ cost: PRICE, completed: true }));
  // Neither the recovery of the next day nor a new start of the same week buys anything.
  monday.wait(DAY);
  expect(await (standalone ? monday.daily() : monday.recover(monday.now, 1))).toMatchObject({ attempted: 0 });
  expect(await (standalone ? monday.sweep() : monday.first(DUE))).toMatchObject({ attempted: 0 });
  expect([monday.handedIn.length, monday.live.length]).toEqual([8, 0]);
});

it('hands each search in once and collects the same tasks in a later pass', async () => {
  const monday = await weekly();
  expect(await monday.part()).toMatchObject({ attempted: 0, unfinished: 2, waiting: true });
  expect(await archives()).toEqual([]);
  // The bill is settled at the hand-in, before any result.
  expect(await spent(monday.now)).toBeCloseTo(8 * PRICE);
  monday.wait(5 * MINUTE);
  const second = await monday.part();
  expect(second).toMatchObject({ attempted: 2, succeeded: 2, unfinished: 0 });
  expect(second.waiting).toBeUndefined();
  expect(monday.handedIn.toSorted()).toEqual(SEARCHES);
  expect(new Set(monday.asked)).toEqual(new Set(monday.tasks.map(task => task.id)));
  expect(new Set(monday.bodies.map(body => body.tag)).size).toBe(8);
  expect(monday.bodies[0]).toMatchObject({ resolve_poisoned_results: true });
  expect([monday.live, monday.lists]).toEqual([[], 0]);
  expect(await archives()).toEqual(landed(8, 4 * PRICE));
  expect(await charges()).toEqual(Array(8).fill({ cost: PRICE, completed: true }));
  // Fresh for the week: neither the same day nor the day after buys it again.
  expect(await monday.part()).toMatchObject({ attempted: 0, unfinished: 0 });
  monday.wait(DAY);
  expect(await monday.sweep()).toMatchObject({ attempted: 0 });
  monday.wait(6 * DAY);
  expect(await monday.sweep()).toMatchObject({ attempted: 2, succeeded: 2 });
  expect(monday.bodies).toHaveLength(16);
  expect(await spent(monday.now)).toBeCloseTo(16 * PRICE);
});

it('goes on with the same tasks after the process stopped in the middle of handing in', async () => {
  const monday = await weekly();
  const stop = new AbortController();
  // The process dies while it waits for the answer to its fourth search, which DataForSEO accepted.
  monday.accepts = count => { if (count === 4) stop.abort(new Error('fixture process stopped')); };
  await expect(monday.part({ signal: stop.signal })).rejects.toThrow('fixture process stopped');
  expect(monday.tasks).toHaveLength(4);
  monday.wait(5 * MINUTE);
  await monday.part();
  monday.wait(5 * MINUTE);
  expect(await monday.part()).toMatchObject({ unfinished: 0 });
  expect(monday.handedIn.toSorted()).toEqual(SEARCHES);
  // The fourth was found in DataForSEO's list, which states the final price.
  const [first, second] = landed(8, 4 * PRICE);
  expect(await archives()).toEqual([{ ...first, cost: 3 * PRICE + FINAL_PRICE }, second]);
  expect((await charges()).map(({ cost, completed }) => [cost, completed])).toEqual(Array.from({ length: 8 }, (_, index) => [index === 3 ? FINAL_PRICE : PRICE, true]));
});

it('finds a task whose number could not be saved', async () => {
  const monday = await weekly();
  const put = env.RAW_SIGNALS.put.bind(env.RAW_SIGNALS);
  const full = vi.spyOn(env.RAW_SIGNALS, 'put').mockImplementation((key, value, more) => key.includes('dataforseo-queue')
    ? Promise.reject(new Error('fixture storage is full')) : put(key, value as string, more));
  expect(await monday.part()).toMatchObject({ unfinished: 2, waiting: true });
  full.mockRestore();
  monday.wait(5 * MINUTE);
  expect(await monday.part()).toMatchObject({ attempted: 2, succeeded: 2, unfinished: 0 });
  expect([monday.handedIn.length, monday.lists]).toEqual([8, 1]);
  expect(await archives()).toEqual(landed(8, 4 * PRICE));
  expect(await spent(monday.now)).toBeCloseTo(8 * PRICE);
});

it.each([8, 45])('collects a search whose answer was lost and that took %i minutes, and pays for it once', async (minutes) => {
  const monday = await weekly();
  monday.fate(SEARCHES[2]!, 'answer lost');
  expect(await monday.part()).toMatchObject({ unfinished: 2, waiting: true });
  const lost = monday.tasks.find(task => task.search === SEARCHES[2])!;
  lost.readyAt = lost.acceptedAt + minutes * MINUTE;
  // Its money stays reserved while nobody knows, and DataForSEO's list does not name it before it is finished.
  expect((await charges()).filter(charge => charge.cost === null)).toHaveLength(1);
  monday.wait(5 * MINUTE);
  let last = await monday.part();
  expect(last).toMatchObject({ unfinished: 1, waiting: true });
  while (last.unfinished && monday.now < DUE + 2 * HOUR) { monday.wait(5 * MINUTE); last = await monday.part(); }
  expect(last).toMatchObject({ unfinished: 0, succeeded: 1 });
  expect(monday.now).toBeLessThan(lost.readyAt + 6 * MINUTE);
  expect(monday.handedIn.toSorted()).toEqual(SEARCHES);
  expect((await archives()).map(({ site, rows, cost }) => [site, rows, cost]).toSorted()).toEqual([[SITES[0], 8, 3 * PRICE + FINAL_PRICE], [SITES[1], 8, 4 * PRICE]]);
  expect((await charges()).toSorted((a, b) => a.cost! - b.cost!)).toEqual([FINAL_PRICE, ...Array<number>(7).fill(PRICE)].map(cost => ({ cost, completed: true })));
});

it('sends a search again only when DataForSEO never got it', async () => {
  const monday = await weekly();
  monday.fate(SEARCHES[2]!, 'never arrived');
  await monday.part();
  // A list that does not name it proves nothing for the first hour.
  for (let pass = 0; pass < 11; pass++) { monday.wait(5 * MINUTE); await monday.part(); }
  expect(monday.bodies).toHaveLength(8);
  monday.wait(6 * MINUTE);
  await monday.part();
  expect(monday.handedIn.toSorted()).toEqual([...SEARCHES, SEARCHES[2]!].toSorted());
  monday.wait(5 * MINUTE);
  expect(await monday.part()).toMatchObject({ unfinished: 0 });
  expect(monday.tasks).toHaveLength(8);
  expect((await archives()).map(({ rows, cost }) => [rows, cost])).toEqual([[8, 4 * PRICE], [8, 4 * PRICE]]);
  expect(await spent(monday.now)).toBeCloseTo(8 * PRICE);
});

it('waits for a slow search whose answer was lost, also when the computer sleeps for an hour after the list was read', async () => {
  const monday = await weekly({ standalone: true, readyAfter: 45 * MINUTE });
  // The first one has the list read. The last one is judged after the sleep.
  monday.fate(SEARCHES[0]!, 'answer lost');
  monday.fate(SEARCHES[7]!, 'answer lost');
  let slept = false;
  monday.asks = () => {
    if (!slept && monday.lists === 1) monday.wait(HOUR);
    slept ||= monday.lists === 1;
  };
  expect(await monday.sweep()).toMatchObject({ attempted: 2, succeeded: 2 });
  expect(slept).toBe(true);
  expect(monday.handedIn.toSorted()).toEqual(SEARCHES);
  expect((await archives()).map(({ rows, code }) => [rows, code])).toEqual([[8, null], [8, null]]);
  expect(await charges()).toHaveLength(8);
});

it.each(['the daily recovery', 'the weekly collection'] as const)('stores the answers of a day on which the server stopped before any answer to a hand-in arrived, in %s', async (job) => {
  const monday = await weekly({ sites: SITES.slice(0, 1), terms: 1 }), daily = job === 'the daily recovery';
  for (const device of ['mobile', 'desktop']) monday.fate(`meadow.example 1 ${device}`, 'answer lost');
  await monday.part({ recoveryFollows: daily });
  expect([await archives(), (await charges()).map(({ cost }) => cost)]).toEqual([[], [null, null]]);
  const repair = () => daily ? monday.recover(monday.now, 1) : monday.first(monday.now);
  monday.wait(3 * DAY);
  monday.answering = false;
  expect(await repair()).toMatchObject({ attempted: 0, repairDiscoveryFailed: true });
  expect([monday.handedIn.length, await archives()]).toEqual([2, []]);
  monday.answering = true;
  monday.wait(DAY);
  expect(await repair()).toMatchObject({ succeeded: 1, costUsd: 0, outcomes: [{ reportDate: '2026-08-03' }] });
  expect(await archives()).toMatchObject([{ status: 'success', rows: 4, date: '2026-08-03' }]);
  expect([monday.handedIn.length, monday.live.length]).toEqual([2, 0]);
  expect(await spent(monday.now)).toBeCloseTo(2 * FINAL_PRICE);
});

it('records nothing for a day on which no hand-in reached DataForSEO', async () => {
  const monday = await weekly({ sites: SITES.slice(0, 1), terms: 1 });
  for (const device of ['mobile', 'desktop']) monday.fate(`meadow.example 1 ${device}`, 'never arrived');
  await monday.part({ recoveryFollows: true });
  monday.wait(DAY);
  const { repairDiscoveryFailed, attempted } = await monday.recover(monday.now, 1);
  expect([repairDiscoveryFailed, attempted, await archives(), await spent(monday.now)]).toEqual([undefined, 0, [], 0]);
  expect(await charges()).toEqual(Array(2).fill({ cost: 0, completed: false }));
});

it.each(['customer server', 'standalone server'] as const)('fetches the second try of a search that failed when its place in the queue could not be saved, the next day on a %s', async (kind) => {
  const monday = await weekly({ sites: SITES.slice(0, 1), standalone: kind === 'standalone server' });
  monday.fate('meadow.example 2 mobile', 'fails');
  if (kind === 'standalone server') {
    // The four places are saved, and nothing after them.
    expect(await refusing(['checkpoints/', '/raw/'], () => monday.sweep(), 4)).toMatchObject({ failed: 1, outcomes: [{ errorCode: LOCAL_STORE_FAILED }] });
  } else {
    await monday.part({ recoveryFollows: true });
    monday.wait(5 * MINUTE);
    expect(await refusing(['dataforseo-queue'], () => monday.part({ recoveryFollows: true }))).toMatchObject({ unfinished: 1 });
  }
  expect(monday.handedIn).toHaveLength(5);
  monday.wait(DAY);
  expect(await (kind === 'standalone server' ? monday.daily() : monday.recover(monday.now, 1))).toMatchObject({ succeeded: 1, failed: 0 });
  expect((await archives()).at(-1)).toMatchObject({ status: 'success', code: null, rows: 8, date: '2026-08-03' });
  expect([monday.handedIn.length, monday.live.length]).toEqual([5, 0]);
});

it.each(['its result', 'its result, which it asks for first', 'the list that names it'] as const)('stores a panel without a search 30 days after the hand-in when DataForSEO keeps refusing %s', async (refused) => {
  const first = refused === 'its result, which it asks for first';
  const monday = await weekly({ sites: SITES.slice(0, 1) }), search = first ? 'meadow.example 1 mobile' : 'meadow.example 2 desktop';
  if (refused !== 'the list that names it') {
    await monday.part();
    monday.wait(5 * MINUTE);
    // The report is not saved, nor is the answer to this search and to any after it.
    await refusing(['checkpoints/dataforseo/', '/raw/'], () => monday.part(), first ? 0 : 3);
    monday.fate(search, 'withheld');
  } else {
    monday.fate(search, 'answer lost');
    await monday.part();
    monday.tasks.find(task => task.search === search)!.readyAt = DUE + HOUR;
    monday.wait(5 * MINUTE);
    await monday.part();
    monday.answering = false;
    monday.wait(23 * HOUR);
    await refusing(['/raw/'], () => monday.part({ closing: true }));
  }
  expect(await archives()).toMatchObject([{ status: 'error', code: LOCAL_STORE_FAILED, date: '2026-08-03' }]);
  for (const day of [2, 29]) {
    monday.wait(DUE + day * DAY - monday.now);
    expect(await monday.recover(monday.now, 1)).toMatchObject({ attempted: 0, repairDiscoveryFailed: true });
  }
  monday.wait(DAY + HOUR);
  expect(await monday.recover(monday.now, 1)).toMatchObject({ succeeded: 1, costUsd: 0 });
  expect((await archives()).slice(1)).toMatchObject([{ status: 'success', rows: 6, date: '2026-08-03' }, { status: 'error', code: 'dataforseo_partial_checkpoint_incomplete' }]);
  const { repairDiscoveryFailed, attempted } = await monday.recover(monday.now, 1);
  expect([repairDiscoveryFailed, attempted, monday.handedIn.length, monday.live.length]).toEqual([undefined, 0, 4, 0]);
});

it.each(['customer server', 'standalone installation'] as const)('stores a panel without the one search whose result DataForSEO refuses, in the last daily recovery of its week on a %s', async (kind) => {
  const standalone = kind === 'standalone installation', monday = await weekly({ sites: SITES.slice(0, 1), standalone, storedLogin: true });
  await putCredential(env, { provider: 'dataforseo', fields: { DATAFORSEO_LOGIN: 'fixture', DATAFORSEO_PASSWORD: 'fixture' } });
  monday.fate('meadow.example 1 mobile', 'withheld');
  await collectAll(monday, standalone);
  // The login is not what failed.
  expect((await credentialSummary(env, 'dataforseo'))!.lastError).toBeNull();
  expect(await archives()).toMatchObject([{ status: 'error', code: standalone ? 'dataforseo_queue_unfinished' : 'dataforseo_collection_incomplete' }]);
  for (let day = 1; day <= 5; day++) await recoverOn(monday, standalone, day);
  expect((await archives()).filter(({ status }) => status !== 'error')).toEqual([]);
  await recoverOn(monday, standalone, 6);
  expect((await archives()).slice(-2)).toMatchObject([{ status: 'success', rows: 6, date: '2026-08-03' }, { status: 'error', code: expect.stringMatching(/^dataforseo_partial_/u) }]);
  await recoverOn(monday, standalone, 7);
  expect([monday.handedIn.length, monday.live.length, await spent(monday.now)]).toEqual([4, 0, expect.closeTo(4 * PRICE)]);
});

it.each(['customer server', 'customer server that stopped on that day', 'standalone installation'] as const)('stores a panel whole when DataForSEO refuses every result for seven days and gives them on the eighth, on a %s', async (kind) => {
  const standalone = kind === 'standalone installation', monday = await weekly({ sites: SITES.slice(0, 1), standalone });
  const panel = SEARCHES.filter(search => search.startsWith(SITES[0]!));
  for (const search of panel) monday.fate(search, 'withheld');
  if (kind === 'customer server that stopped on that day') await monday.part({ recoveryFollows: true });
  else await collectAll(monday, standalone);
  for (let day = 1; day <= 6; day++) await recoverOn(monday, standalone, day);
  expect((await archives()).filter(({ status }) => status !== 'error')).toEqual([]);
  for (const search of panel) monday.fate(search);
  await recoverOn(monday, standalone, 7);
  expect((await archives()).at(-1)).toMatchObject({ status: 'success', code: null, rows: 8, date: '2026-08-03' });
  expect([monday.handedIn.length, monday.live.length, await spent(monday.now)]).toEqual([4, 0, expect.closeTo(4 * PRICE)]);
});

it('fails a panel at once when DataForSEO refuses the login for a result, and finishes it the next day', async () => {
  const monday = await weekly({ sites: SITES.slice(0, 1), standalone: true });
  monday.fate('meadow.example 1 desktop', 'login refused');
  expect(await monday.sweep()).toMatchObject({ failed: 1, outcomes: [{ errorCode: 'dataforseo_http_401' }] });
  expect(monday.now).toBeLessThan(DUE + 10 * MINUTE);
  monday.fate('meadow.example 1 desktop');
  await recoverOn(monday, true, 1);
  expect((await archives()).at(-1)).toMatchObject({ status: 'success', rows: 8, date: '2026-08-03' });
  expect([monday.handedIn.length, monday.live.length]).toEqual([4, 0]);
});

it('hands a search DataForSEO could not do in at most three times, each with its own reservation', async () => {
  const monday = await weekly({ sites: [SITES[0]!] });
  const [once, always] = ['meadow.example 1 mobile', 'meadow.example 2 desktop'];
  monday.fate(once!, 'fails');
  monday.fate(always!, 'fails', 'fails', 'fails', 'fails');
  let last = await monday.part();
  for (let pass = 0; pass < 6 && last.unfinished; pass++) { monday.wait(5 * MINUTE); last = await monday.part(); }
  expect(last).toMatchObject({ unfinished: 0, attempted: 1, succeeded: 1 });
  expect([once, always].map(search => monday.handedIn.filter(item => item === search).length)).toEqual([2, 3]);
  expect(await charges()).toHaveLength(7);
  expect(await archives()).toMatchObject([{ status: 'success', rows: 6, cost: 7 * PRICE },
    { status: 'error', code: 'dataforseo_partial_40101', message: expect.stringMatching(/^1 of 4 calls unanswered after 3 attempts · 3 answered/u), cost: 0 }]);
});

it('names a panel incomplete when DataForSEO does not finish a search in three hours', async () => {
  const monday = await weekly({ sites: [SITES[0]!] });
  monday.fate('meadow.example 1 desktop', 'stuck');
  await monday.part();
  let last = await monday.part();
  while (last.unfinished && monday.now < DUE + 4 * HOUR) { monday.wait(5 * MINUTE); last = await monday.part(); }
  expect(monday.now - DUE).toBeLessThan(3.2 * HOUR);
  expect(await archives()).toMatchObject([{ status: 'success', rows: 6, cost: 4 * PRICE },
    { status: 'error', code: 'dataforseo_partial_queue_unfinished', message: '1 of 4 calls unanswered · 3 answered · DataForSEO returned no result for this search in time.' }]);
  // Three answers cost three collecting calls: a saved one is not asked for again.
  expect(new Set(monday.asked).size).toBe(4);
  expect(monday.asked.filter(id => monday.tasks.find(task => task.id === id)!.search !== 'meadow.example 1 desktop').length).toBeLessThanOrEqual(6);
  expect(monday.bodies).toHaveLength(4);
});

it('collects for free what is ready when the time for the whole collection is over, and hands nothing in', async () => {
  const monday = await weekly();
  // Time for three searches of the first site.
  expect(await monday.part({ stopAtMs: DUE + 2_500 })).toMatchObject({ unfinished: 2 });
  expect(monday.bodies).toHaveLength(3);
  monday.wait(23 * HOUR);
  expect(await monday.part({ closing: true })).toMatchObject({ unfinished: 0, attempted: 2 });
  expect(monday.bodies).toHaveLength(3);
  expect(await archives()).toMatchObject([{ site: SITES[0], status: 'success', rows: 6, date: '2026-08-03', cost: 3 * PRICE },
    { site: SITES[0], status: 'error', code: 'dataforseo_partial_collection_incomplete' }, { site: SITES[1], status: 'error', code: 'dataforseo_collection_incomplete', date: '2026-08-03' }]);
});

it('leaves a panel that ran out of time to a daily recovery that follows, which hands in only the rest', async () => {
  const monday = await weekly({ sites: [SITES[0]!] });
  await monday.part({ stopAtMs: DUE + 2_500, recoveryFollows: true });
  monday.wait(23 * HOUR);
  expect(await monday.part({ closing: true, recoveryFollows: true })).toMatchObject({ unfinished: 0, attempted: 1 });
  expect(await archives()).toMatchObject([{ status: 'error', code: 'dataforseo_collection_incomplete', date: '2026-08-03' }]);
  monday.wait(12 * HOUR);
  const dueAt = monday.now;
  expect(await monday.recover(dueAt, 1)).toMatchObject({ unfinished: 1, waiting: true });
  monday.wait(5 * MINUTE);
  expect(await monday.recover(dueAt, 2)).toMatchObject({ succeeded: 1, unfinished: 0 });
  expect((await archives()).at(-1)).toMatchObject({ status: 'success', rows: 8, date: '2026-08-03' });
  expect(monday.handedIn.toSorted()).toEqual(SEARCHES.filter(search => search.startsWith(SITES[0]!)));
});

it('hands nothing in when the month has no room for the whole panel', async () => {
  const monday = await weekly({ cap: 6 * PRICE + 0.0001 });
  expect(await monday.part()).toMatchObject({ failed: 1, unfinished: 1, waiting: true });
  expect(new Set(monday.handedIn.map(search => search.split(' ')[0]))).toEqual(new Set([SITES[0]]));
  monday.wait(5 * MINUTE);
  expect(await monday.part()).toMatchObject({ unfinished: 0, succeeded: 1 });
  expect(await archives()).toMatchObject([{ site: SITES[1], status: 'error', code: 'budget_exhausted', cost: 0 }, { site: SITES[0], status: 'success', rows: 8 }]);
  expect(await spent(monday.now)).toBeCloseTo(4 * PRICE);
});

it('keeps the paid searches when one is refused, and names it', async () => {
  const monday = await weekly({ sites: [SITES[0]!] });
  monday.fate('meadow.example 1 mobile', 'refused');
  await monday.part();
  monday.wait(5 * MINUTE);
  expect(await monday.part()).toMatchObject({ unfinished: 0 });
  expect(monday.bodies).toHaveLength(4);
  expect(await archives()).toMatchObject([{ status: 'success', rows: 6, cost: 3 * PRICE }, { status: 'error', code: 'dataforseo_partial_40501' }]);
});

it('waits out a lost connection without losing or repeating a search', async () => {
  const monday = await weekly();
  await monday.part();
  monday.connect(false);
  monday.wait(5 * MINUTE);
  expect(await monday.part()).toMatchObject({ attempted: 0, unfinished: 2, backOff: true });
  monday.connect(true);
  monday.wait(4 * HOUR);
  expect(await monday.part()).toMatchObject({ succeeded: 2, unfinished: 0 });
  expect(monday.bodies).toHaveLength(8);
  expect(await archives()).toEqual(landed(8, 4 * PRICE));
});

it('gives way to a person between two calls, and goes on', async () => {
  const monday = await weekly();
  let waiting = true;
  expect(await monday.part({ personWaiting: async () => waiting })).toMatchObject({ unfinished: 2 });
  expect(monday.bodies).toHaveLength(1);
  waiting = false;
  await monday.part();
  monday.wait(5 * MINUTE);
  expect(await monday.part({ personWaiting: async () => waiting })).toMatchObject({ unfinished: 0 });
  expect(monday.bodies).toHaveLength(8);
});

it('waits for its own searches in a standalone sweep, and closes a stopped one the next day', async () => {
  const monday = await weekly({ standalone: true });
  expect(await monday.sweep()).toMatchObject({ attempted: 2, succeeded: 2 });
  expect(monday.handedIn.toSorted()).toEqual(SEARCHES);
  expect(await archives()).toEqual(landed(8, 4 * PRICE));

  monday.wait(7 * DAY);
  const dueAt = new Date(monday.now).toISOString(), stop = new AbortController();
  await expect(monday.sweep({ signal: stop.signal, queueWait: async () => { stop.abort(new Error('fixture process stopped')); } })).rejects.toThrow('fixture process stopped');
  monday.wait(20 * HOUR);
  expect(await monday.sweep({ collection: { dueAt, part: 2, stopAtMs: Infinity, closing: true } })).toMatchObject({ succeeded: 2, unfinished: 0 });
  expect(monday.bodies).toHaveLength(16);
  expect((await archives()).slice(2)).toEqual(landed(8, 4 * PRICE, '2026-08-10'));
});

// West of UTC the workspace's midnight falls inside one UTC report date.
it.each([['UTC', '2026-08-03T23:50:00Z'], ['Pacific/Honolulu', '2026-08-04T09:50:00Z']])(
  'keeps the paid searches of a term that ended while a standalone sweep waited past midnight in %s', async (timeZone, start) => {
    const monday = await weekly({ standalone: true, readyAfter: 15 * MINUTE, lastDay: '2026-08-03', timeZone });
    monday.wait(Date.parse(start) - DUE);
    expect(await monday.sweep()).toMatchObject({ attempted: 2, succeeded: 2 });
    expect(monday.now).toBeGreaterThan(Date.parse(start) + 10 * MINUTE);
    expect(monday.handedIn.toSorted()).toEqual(SEARCHES);
    expect(await archives()).toEqual(landed(8, 4 * PRICE, start.slice(0, 10)));
  });

it('ends a standalone sweep after three hours and names what is missing', async () => {
  const monday = await weekly({ standalone: true, sites: [SITES[0]!] });
  monday.fate('meadow.example 2 mobile', 'stuck');
  await monday.sweep();
  expect(monday.now - DUE).toBeLessThan(3.2 * HOUR);
  expect(await archives()).toMatchObject([{ status: 'success', rows: 6 }, { status: 'error', code: 'dataforseo_partial_queue_unfinished' }]);
});

it('never buys live what the queue holds, and lets a person repair what the queue gave up', async () => {
  const monday = await weekly({ standalone: true, sites: [SITES[0]!] });
  monday.fate('meadow.example 1 mobile', 'stuck');
  const stop = new AbortController();
  await expect(monday.sweep({ signal: stop.signal, queueWait: async () => { stop.abort(new Error('fixture process stopped')); } })).rejects.toThrow('fixture process stopped');
  const press = { scope: { asset: SITES[0]!, families: ['serp-panel'] }, scheduledAssets: undefined };
  expect(await monday.sweep(press)).toMatchObject({ failed: 1, costUsd: 0, outcomes: [{ errorCode: 'dataforseo_queue_unfinished' }] });
  expect([monday.live, await archives()]).toEqual([[], []]);
  // Once its time is over, what DataForSEO finished is used and only the rest is bought.
  monday.wait(4 * HOUR);
  expect(await monday.sweep(press)).toMatchObject({ succeeded: 1 });
  expect(monday.live).toEqual(['meadow.example 1 mobile']);
  expect(await archives()).toMatchObject([{ status: 'success', rows: 8, cost: expect.closeTo(4 * PRICE + serpPanelCallUsd('live')) }]);
  expect(monday.bodies).toHaveLength(4);
});

it('goes on with the searches already in the queue after the switch is turned back to live', async () => {
  const monday = await weekly();
  await monday.part({ stopAtMs: DUE + 5_500 });
  monday.wait(5 * MINUTE);
  expect(await monday.part({ delivery: 'live' })).toMatchObject({ succeeded: 2, unfinished: 0 });
  expect([monday.bodies.length, monday.live.length]).toEqual([6, 2]);
  expect([...monday.handedIn, ...monday.live].toSorted()).toEqual(SEARCHES);
});

it.each(['to the queue', 'back to live'] as const)('goes on with a collection that an update moves %s: what was sent is neither lost nor bought again, and only the rest is bought the new way', async (way) => {
  const [before, after] = way === 'to the queue' ? ['live', 'queue'] as const : ['queue', 'live'] as const;
  const monday = await weekly({ sites: SITES.slice(0, 1) });
  const [answered, lost, ...rest] = ['1 mobile', '1 desktop', '2 mobile', '2 desktop'].map(search => `meadow.example ${search}`);
  monday.fate(lost!, 'answer lost');
  expect(await monday.part({ delivery: before, stopAtMs: monday.now + 1_500 })).toMatchObject({ attempted: 0, unfinished: 1 });
  expect([...monday.live, ...monday.handedIn]).toEqual([answered, lost]);
  for (let part = 0; part < 3 && (await archives()).length === 0; part++) {
    monday.wait(5 * MINUTE);
    await monday.part({ delivery: after });
  }
  const sent = { live: monday.live, queue: monday.handedIn };
  expect(sent[before]).toEqual([answered, lost]);
  expect(sent[after]).toEqual(rest);
  // DataForSEO's list brings back an answer that was lost at the hand-in. Nothing brings back one asked live.
  expect((await archives())[0]).toMatchObject({ status: 'success', rows: way === 'to the queue' ? 6 : 8 });
});

it('collects in parts what an outage kept from the collection, under the day it was due', async () => {
  const monday = await weekly();
  await monday.part({ stopAtMs: DUE + 2_500 });
  monday.connect(false);
  monday.wait(5 * MINUTE);
  await monday.part();
  monday.wait(23 * HOUR);
  await monday.part({ closing: true });
  monday.connect(true);
  monday.wait(12 * HOUR);
  const dueAt = monday.now;
  // Three searches of the first site were paid for on Monday, and their results are still there.
  expect(await monday.recover(dueAt, 1)).toMatchObject({ unfinished: 2, waiting: true });
  monday.wait(5 * MINUTE);
  expect(await monday.recover(dueAt, 2)).toMatchObject({ succeeded: 2, unfinished: 0 });
  expect((await archives()).filter(row => row.status === 'success')).toMatchObject(landed(8, 0).map(({ site, rows, date }) => ({ site, rows, date })));
  expect(monday.handedIn.toSorted()).toEqual(SEARCHES);
});

it.each([
  ['when the collection itself ends it', true, true, { rows: 8, code: null }],
  ['when DataForSEO can only be reached the day after that', true, false, { rows: 8, code: null }],
  ['when a repair comes first', false, true, { rows: 8, code: null }],
] as const)('stores a panel at no further cost after the server stopped before the last answer was collected, %s', async (_, ends, reached, { rows, code }) => {
  const monday = await weekly({ sites: SITES.slice(0, 1) });
  await monday.part({ recoveryFollows: true });
  monday.tasks[3]!.readyAt = monday.now + HOUR;
  monday.wait(5 * MINUTE);
  expect(await monday.part({ recoveryFollows: true })).toMatchObject({ unfinished: 1 });
  monday.wait(DAY);
  monday.connect(reached);
  if (ends) await monday.part({ closing: true, recoveryFollows: true });
  monday.connect(true);
  monday.wait(12 * HOUR);
  await monday.recover(monday.now, 1);
  expect((await archives()).filter(row => row.status === 'success')).toMatchObject([{ rows, date: '2026-08-03' }]);
  expect((await archives()).at(-1)!.code).toBe(code);
  expect([monday.bodies.length, monday.live.length]).toEqual([4, 0]);
  expect(await spent(monday.now)).toBeCloseTo(4 * PRICE);
});

it.each(['the daily recovery', 'the weekly collection'] as const)('leaves a panel to a later repair when %s cannot reach DataForSEO for its last answer', async (job) => {
  const monday = await weekly({ sites: SITES.slice(0, 1) }), daily = job === 'the daily recovery';
  await monday.part({ recoveryFollows: daily });
  monday.tasks[3]!.readyAt = monday.now + HOUR;
  monday.wait(5 * MINUTE);
  await monday.part({ recoveryFollows: daily });
  const repair = () => daily ? monday.recover(monday.now, 1) : monday.first(monday.now);
  for (const cut of ['connection', 'results'] as const) {
    monday.wait(3 * DAY);
    if (cut === 'connection') monday.connect(false); else monday.answering = false;
    expect(await repair()).toMatchObject({ attempted: 0, repairDiscoveryFailed: true });
    expect(await archives()).toEqual([]);
    monday.connect(true);
    monday.answering = true;
  }
  monday.wait(HOUR);
  expect(await repair()).toMatchObject({ succeeded: 1, costUsd: 0, outcomes: [{ reportDate: '2026-08-03' }] });
  expect(await archives()).toMatchObject([{ status: 'success', rows: 8, date: '2026-08-03' }]);
  expect([monday.handedIn.length, monday.live.length]).toEqual([4, 0]);
  expect(await spent(monday.now)).toBeCloseTo(4 * PRICE);
});

it('repairs a panel whole when a term left the settings while its answers waited, and leaves out one that DataForSEO never finished', async () => {
  const monday = await weekly({ sites: SITES.slice(0, 1) });
  await monday.part();
  monday.terms = 1;
  monday.wait(DAY);
  expect(await monday.recover(monday.now, 1)).toMatchObject({ succeeded: 1 });
  expect(await archives()).toMatchObject([{ status: 'success', rows: 8, date: '2026-08-03' }]);

  monday.terms = 2;
  monday.wait(6 * DAY);
  monday.fate('meadow.example 1 mobile', undefined, 'stuck');
  await monday.first(monday.now);
  monday.wait(DAY);
  expect(await monday.recover(monday.now, 1)).toMatchObject({ succeeded: 1 });
  expect((await archives()).slice(1)).toMatchObject([{ status: 'success', rows: 6, date: '2026-08-10' }, { code: 'dataforseo_partial_checkpoint_incomplete' }]);
  expect([monday.handedIn.length, monday.live.length]).toEqual([8, 0]);
});

it.each([
  ['nothing could be saved', 8, ['/checkpoints/', '/raw/'], 0],
  ['only its places in the queue could be saved', 8, ['checkpoints/dataforseo/', '/raw/'], 0],
  ['one answer was saved, and the credit ended after four searches', 4, ['checkpoints/dataforseo/', '/raw/'], 1],
] as const)('collects on a standalone server what waits in the queue for a panel that could not be stored, when %s', async (_, credit, parts, saved) => {
  const monday = await weekly({ standalone: true, sites: SITES.slice(0, 1), terms: 4 });
  monday.credit = credit;
  expect(await refusing([...parts], () => monday.sweep(), saved)).toMatchObject({ failed: 1, outcomes: [{ errorCode: LOCAL_STORE_FAILED }] });
  expect(monday.tasks).toHaveLength(credit);
  monday.credit = Infinity;
  // Added since, so it waits for the next weekly collection.
  if (credit < 8) monday.terms = 5;
  monday.wait(DAY);
  expect(await monday.daily()).toMatchObject({ succeeded: 1, failed: 0 });
  const stored = (await archives()).filter(row => row.date === '2026-08-03' && row.code !== LOCAL_STORE_FAILED);
  expect(stored).toMatchObject([{ status: 'success', rows: 16 }]);
  // What was never sent is asked live, and nothing is bought twice.
  expect([monday.handedIn.length, monday.live.length, new Set([...monday.handedIn, ...monday.live]).size]).toEqual([credit, 8 - credit, 8]);
  expect(await charges()).toHaveLength(credit < 8 ? 9 : 8);
  expect(await spent(monday.now)).toBeCloseTo(credit * PRICE + (8 - credit) * serpPanelCallUsd('live'));
  monday.wait(DAY);
  expect(await monday.daily()).toMatchObject({ attempted: 0 });
});

it('collects the next day what a standalone sweep could not ask for, and what DataForSEO finished after the sweep had ended', async () => {
  const monday = await weekly({ standalone: true });
  await monday.sweep({ queueWait: async () => {
    monday.wait(5 * MINUTE);
    // The first site's answers are ready and DataForSEO does not hand them out. The second site's take all night.
    monday.answering = false;
    for (const task of monday.tasks.slice(4)) task.readyAt = DUE + 12 * HOUR;
  } });
  expect(await archives()).toMatchObject(SITES.map(() => ({ status: 'error', code: 'dataforseo_queue_unfinished', date: '2026-08-03' })));
  monday.answering = true;
  monday.wait(DAY);
  expect(await monday.daily()).toMatchObject({ succeeded: 2, failed: 0 });
  expect((await archives()).slice(2)).toMatchObject(SITES.map(site => ({ site, status: 'success', rows: 8, date: '2026-08-03' })));
  expect([monday.handedIn.length, monday.live.length]).toEqual([8, 0]);
  expect(await spent(monday.now)).toBeCloseTo(8 * PRICE);
});

it('asks live for the rest of a panel the day after the credit ran out, and for nothing that waits in the queue when the switch is turned back', async () => {
  const monday = await weekly({ standalone: true, sites: SITES.slice(0, 1) });
  monday.credit = 2;
  expect(await monday.sweep()).toMatchObject({ failed: 1, outcomes: [{ errorCode: 'dataforseo_http_402' }] });
  monday.credit = Infinity;
  monday.wait(DAY);
  expect(await monday.daily()).toMatchObject({ succeeded: 1, failed: 0 });
  expect((await archives()).at(-1)).toMatchObject({ status: 'success', rows: 8, date: '2026-08-03' });
  expect([...monday.handedIn, ...monday.live].toSorted()).toEqual(SEARCHES.filter(search => search.startsWith(SITES[0]!)));
  expect([monday.handedIn.length, monday.live.length]).toEqual([2, 2]);

  monday.wait(6 * DAY);
  await refusing(['checkpoints/dataforseo/', '/raw/'], () => monday.sweep());
  monday.wait(DAY);
  expect(await monday.daily({ serpPanelDelivery: 'live' })).toMatchObject({ succeeded: 1, failed: 0 });
  expect((await archives()).at(-1)).toMatchObject({ status: 'success', rows: 8, date: '2026-08-10' });
  expect([monday.handedIn.length, monday.live.length]).toEqual([6, 2]);
});

it('has the daily recovery of a standalone installation done before the weekly collection starts, also when DataForSEO is slow', async () => {
  const monday = await weekly({ standalone: true, readyAfter: 45 * MINUTE });
  // The day before, one site was collected until the credit ran out.
  monday.wait(-DAY);
  monday.credit = 2;
  expect(await monday.sweep({ scheduledAssets: new Map([[SITES[0]!, ['serp-panel']]]) })).toMatchObject({ failed: 1, outcomes: [{ errorCode: 'dataforseo_http_402' }] });
  monday.credit = Infinity;
  // The recovery is due 30 minutes before the weekly collection, which is refused while it runs.
  monday.wait(DUE - 30 * MINUTE - monday.now);
  expect(await monday.daily()).toMatchObject({ succeeded: 1, failed: 0, outcomes: [{ reportDate: '2026-08-02' }] });
  expect(monday.now).toBeLessThan(DUE - 25 * MINUTE);
  expect([monday.tasks.length, monday.live.length]).toEqual([2, 2]);
  monday.wait(DUE - monday.now);
  expect(await monday.sweep()).toMatchObject({ succeeded: 1, failed: 0 });
  expect((await archives()).filter(({ status }) => status === 'success')).toMatchObject([
    { site: SITES[0], rows: 8, date: '2026-08-02' }, { site: SITES[1], rows: 8, date: '2026-08-03' }]);
  expect([...monday.tasks.map(({ search }) => search), ...monday.live].toSorted()).toEqual(SEARCHES);
});

it('asks live, once, for a search whose hand-in answer was lost on the day of an outage and that DataForSEO then failed on', async () => {
  const monday = await weekly({ standalone: true, sites: SITES.slice(0, 1) }), search = 'meadow.example 1 desktop';
  monday.accepts = count => { if (count === 2) monday.connect(false); };
  monday.fate(search, 'answer lost');
  await monday.sweep();
  expect(monday.tasks.map(task => task.search)).toEqual(['meadow.example 1 mobile', search]);
  monday.connect(true);
  monday.fate(search, 'fails');
  await recoverOn(monday, true, 1);
  expect((await archives()).at(-1)).toMatchObject({ status: 'success', rows: 8, date: '2026-08-03' });
  expect([monday.tasks.length, monday.live.toSorted()]).toEqual([2, ['meadow.example 1 desktop', 'meadow.example 2 desktop', 'meadow.example 2 mobile']]);
});

it('collects the day after an outage what a standalone sweep had handed in, and asks the rest live, also what never arrived', async () => {
  const monday = await weekly({ standalone: true });
  monday.accepts = count => { if (count === 3) monday.connect(false); };
  await monday.sweep();
  expect(monday.tasks).toHaveLength(3);
  // Two more were sent and never arrived, which Notice cannot know yet.
  expect((await charges()).filter(({ cost }) => cost === null)).toHaveLength(2);
  monday.connect(true);
  monday.wait(DAY);
  expect(await monday.daily()).toMatchObject({ succeeded: 2, failed: 0 });
  expect((await archives()).filter(({ status }) => status === 'success')).toMatchObject(SITES.map(site => ({ site, rows: 8, date: '2026-08-03' })));
  expect([monday.tasks.length, monday.live.length]).toEqual([3, 5]);
  expect([...monday.tasks.map(({ search }) => search), ...monday.live].toSorted()).toEqual(SEARCHES);
  expect(await spent(monday.now)).toBeCloseTo(3 * PRICE + 5 * serpPanelCallUsd('live'));
});

it.each(['live', 'queue'] as const)('buys a panel paid for through the queue no second time %s while its saved answers cannot be read', async (delivery) => {
  const monday = await weekly({ sites: SITES.slice(0, 1) });
  await monday.part();
  monday.wait(5 * MINUTE);
  const put = env.RAW_SIGNALS.put.bind(env.RAW_SIGNALS), get = env.RAW_SIGNALS.get.bind(env.RAW_SIGNALS);
  const archive = vi.spyOn(env.RAW_SIGNALS, 'put').mockImplementation(((key: string, ...rest: [never, never]) =>
    key.includes('checkpoints/') ? put(key, ...rest) : Promise.reject(new Error('fixture storage is full'))) as typeof put);
  expect(await monday.part()).toMatchObject({ failed: 1, outcomes: [{ errorCode: LOCAL_STORE_FAILED }] });
  archive.mockRestore();

  monday.wait(3 * DAY);
  const saved = vi.spyOn(env.RAW_SIGNALS, 'get').mockImplementation(((key: string, ...rest: []) =>
    key.includes(DATAFORSEO_CHECKPOINT_PREFIX) ? Promise.reject(new Error('fixture storage cannot be read')) : get(key, ...rest)) as typeof get);
  expect(await monday.part({ dueAt: monday.now, delivery })).toMatchObject({ attempted: 0, unfinished: 1, backOff: true, repairDiscoveryFailed: true });
  saved.mockRestore();
  monday.wait(DAY);
  expect(await monday.recover(monday.now, 1)).toMatchObject({ succeeded: 1, costUsd: 0, outcomes: [{ reportDate: '2026-08-03' }] });
  expect([monday.bodies.length, monday.live.length]).toEqual([4, 0]);
  expect(await spent(monday.now)).toBeCloseTo(4 * PRICE);
});

it('uses a search that a person already bought live', async () => {
  const monday = await weekly({ standalone: true });
  await monday.sweep({ scope: { asset: SITES[0]!, families: ['serp-panel'] }, scheduledAssets: undefined });
  expect(monday.live).toHaveLength(4);
  await monday.sweep();
  expect(new Set(monday.handedIn.map(search => search.split(' ')[0]))).toEqual(new Set([SITES[1]]));
});

it('collects what was handed in for a term that has ended since, and hands in nothing more for it', async () => {
  const monday = await weekly({ lastDay: '2026-08-03' });
  monday.fate('meadow.example 2 mobile', 'never arrived');
  await monday.part();
  monday.connect(false);
  monday.wait(12 * HOUR);
  monday.connect(true);
  expect(await monday.part()).toMatchObject({ attempted: 2, succeeded: 2, unfinished: 0 });
  // Seven searches were paid for and all seven are in the reports. The eighth belongs to a term that ended.
  expect(monday.handedIn.toSorted()).toEqual(SEARCHES);
  expect(await archives()).toEqual([{ ...landed(6, 3 * PRICE)[0] }, { ...landed(8, 4 * PRICE)[1] }]);
  expect(await spent(monday.now)).toBeCloseTo(7 * PRICE);
});

it('hands in nothing for a term that ended before the collection reached it', async () => {
  const monday = await weekly({ lastDay: '2026-08-02' });
  await monday.part();
  monday.wait(5 * MINUTE);
  expect(await monday.part()).toMatchObject({ attempted: 2, succeeded: 2, unfinished: 0 });
  expect(monday.handedIn.toSorted()).toEqual(SEARCHES.filter(search => search.includes(' 1 ')));
  expect(await archives()).toEqual(landed(4, 2 * PRICE));
});

it('saves the same questions and answers as a live collection, with the price stated at the hand-in', async () => {
  const monday = await weekly({ sites: SITES.slice(0, 1), terms: 1 });
  const pages = async () => {
    const row = await pgFirst<{ key: string }>(`SELECT object_key AS key FROM ${ARCHIVE_RUNS} WHERE integration='dataforseo' ORDER BY run_seq DESC LIMIT 1`);
    const object = await env.RAW_SIGNALS.get(row!.key);
    const saved = await new Response(object!.body.pipeThrough(new DecompressionStream('gzip'))).json<{
      pages: { request: Record<string, unknown>; response: { cost: number; tasks: { data?: unknown; result: unknown }[] } }[] }>();
    return saved.pages;
  };
  await monday.part();
  monday.wait(5 * MINUTE);
  await monday.part();
  const queued = await pages();
  expect([await spent(monday.now), (await archives())[0]!.cost]).toEqual([2 * PRICE, 2 * PRICE]);
  monday.wait(7 * DAY);
  await monday.sweep({ serpPanelDelivery: 'live' });
  const live = await pages();
  expect(live).toHaveLength(2);
  expect(queued.map(({ response }) => response.tasks[0]!.result)).toEqual(live.map(({ response }) => response.tasks[0]!.result));
  // `scripts/signal-archive.test.mjs` reads a page of this shape into panel rows.
  expect(queued.map(({ request }) => request)).toEqual(live.map(({ request }, index) => ({ ...request,
    path: DATAFORSEO_QUEUE_PATHS.handIn, taskId: monday.tasks[index]!.id, costUsd: PRICE })));
  expect(queued.map(({ response }) => response.cost)).toEqual([FINAL_PRICE, FINAL_PRICE]);
});
