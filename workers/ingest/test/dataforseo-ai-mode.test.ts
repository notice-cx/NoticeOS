// The weekly AI Mode report: which sites are asked about, when, and what the
// monthly cap leaves for it. Every day and hour here is set by the test.
import { env } from 'cloudflare:test';
import { loadMeteredDataSpend } from '@noticeos/contract';
import { beforeEach, expect, it, vi } from 'vitest';
import { forgetConfigCache, seedConfigDocuments } from '../src/config-store.js';
import { DATAFORSEO_CHECKPOINT_PREFIX, dataForSeoFamiliesFor, runDataForSeoDumps, runDataForSeoRecovery, type DataForSeoDumpsOptions,
  type SerpPanelQuery } from '../src/dataforseo-dumps.js';
import { putCredential, resolveCredential } from '../src/credentials.js';
import { runCustomerDataForSeo } from '../src/customer-dataforseo.js';
import { EgressGate } from '../src/egress.js';
import { handleSignalCollect } from '../src/routes/signal-collect.js';
import { LOCAL_STORE_FAILED } from '../src/signal-dumps.js';
import { withoutPlans } from './dataforseo-dumps-fixture';
import { emptyTables, pgRows, reset } from './helpers.js';

const HOUR = 3_600_000, DAY = 24 * HOUR;
const MONDAY = Date.parse('2026-12-28T12:45:00.000Z');
const SEARCH_MS = 60_000;
const SITES = ['meadow.example', 'northwind.example'] as const;
const PANEL = '/v3/serp/google/organic/live/advanced', AI_MODE = '/v3/serp/google/ai_mode/live/advanced';
const BOTH = ['serp-panel', 'ai-mode'];

type Task = { keyword?: string; device?: string; tag: string } & Record<string, unknown>;
interface Sent { path: string; site: string; task: Task; heldUsd: number }

async function empty() {
  await reset();
  await emptyTables(['config_documents']);
  forgetConfigCache();
}
beforeEach(empty);

const answered = (cost: number) => Response.json({ status_code: 20000, cost, tasks: [{ status_code: 20000, cost,
  result: [{ items_count: 1, items: [{ type: 'ai_overview', markdown: 'An answer.' }] }] }] });
const refused = () => Response.json({ status_code: 20000, cost: 0,
  tasks: [{ status_code: 40501, status_message: 'Invalid Field.', cost: 0, result: null }] });

/** A server with two sites, `terms` tracked searches each, and an invented
 * provider. `reports` is what the settings approve for each site. */
async function server({ terms = 2, cap = 25, panelUsd = 0.008, answer = () => undefined, weeklySchedule }: {
  terms?: number; cap?: number; panelUsd?: number; answer?: (sent: Sent) => Response | Error | undefined;
  weeklySchedule?: DataForSeoDumpsOptions['weeklySchedule'];
} = {}) {
  expect((await seedConfigDocuments(env, { documents: { 'config/constants.json': { monthly_caps: { data_usd: cap } } },
    actor: 'config:seed' }, MONDAY)).ok).toBe(true);
  let now = MONDAY, dueAt = MONDAY, part = 0;
  let reports: Partial<Record<string, readonly string[]>> = {};
  const queries = new Map<string, SerpPanelQuery[]>(SITES.map(site => [site, Array.from({ length: terms }, (_, index) => `${site} ${index + 1}`)]));
  const sent: Sent[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    if (init?.method !== 'POST') return new Response(null, { status: 204 });
    const path = new URL(String(input)).pathname, [task] = JSON.parse(String(init.body)) as [Task];
    const [held] = await pgRows('SELECT coalesce(sum(reserve_usd),0)::float AS usd FROM noticeos.dataforseo_request_charges WHERE provider_cost_usd IS NULL');
    const call = { path, site: task.tag.split(':')[0]!, task, heldUsd: held!.usd as number };
    sent.push(call);
    now += SEARCH_MS;
    const other = answer(call);
    if (other instanceof Error) throw other;
    return other ?? answered(path === AI_MODE ? 0.004 : panelUsd);
  };
  const options = (): DataForSeoDumpsOptions => ({ nowMs: now, requestClock: () => now, fetchImpl, login: 'fixture', password: 'fixture',
    retryBackoffMs: [], monthlyCapUsd: cap, osTimeZone: 'UTC', weeklySchedule,
    serpPanelConfig: { assets: Object.fromEntries([...queries].map(([site, list]) => [site, { queries: list }])) } });
  const customer = () => ({ ...options(), fenceUnsettled: true as const, recoveryFollows: true,
    scheduledAssets: new Map(Object.entries(reports).map(([site, list]) => [site, list!])) });
  return {
    sent, options,
    /** The searches sent in AI Mode, by site. */
    asked: () => sent.filter(({ path }) => path === AI_MODE).map(({ site }) => site),
    approve(next: typeof reports) { reports = next; },
    track(site: string, list: SerpPanelQuery[]) { queries.set(site, list); },
    at(time: number) { now = time; },
    /** One part of the weekly collection due at `due`, with time for `calls` requests. */
    weekly({ due = dueAt, calls = Infinity, failedParts = 0 }: { due?: number; calls?: number; failedParts?: number } = {}) {
      if (due !== dueAt) { dueAt = due; part = 0; }
      return runDataForSeoDumps(env, { ...customer(),
        collection: { dueAt: new Date(due).toISOString(), part: ++part, failedParts, stopAtMs: now + calls * SEARCH_MS, closing: false } });
    },
    recovery: () => runDataForSeoRecovery(env, { ...customer(),
      collection: { dueAt: new Date(now).toISOString(), part: 1, stopAtMs: Infinity, closing: false } }),
  };
}

const archives = () => pgRows(`SELECT asset_id AS site, report, status, error_code AS code, error_message AS message, provider_rows::int AS rows,
  report_date::text AS date, cost_usd::float AS cost FROM noticeos.archive_runs WHERE integration='dataforseo' ORDER BY run_seq`);
/** The searches in a stored report, in its order. */
async function stored(outcome: { objectKey: string | null } | undefined) {
  const { pages } = await new Response((await env.RAW_SIGNALS.get(outcome!.objectKey!))!.body.pipeThrough(new DecompressionStream('gzip')))
    .json<{ pages: { request: { path: string; body: Task; label?: string }; response: unknown }[] }>();
  return pages;
}
const order = (sent: Sent[]) => sent.map(({ path, site }) => `${site} ${path === AI_MODE ? 'ai-mode' : 'rankings'}`);

it('asks each tracked search once for a site whose settings name the report, after the rankings of every site', async () => {
  const cloud = await server();
  cloud.approve({ 'meadow.example': BOTH, 'northwind.example': ['serp-panel'] });
  expect(await cloud.weekly()).toMatchObject({ attempted: 3, succeeded: 3, unfinished: 0 });
  expect(order(cloud.sent)).toEqual([...Array<string>(4).fill('meadow.example rankings'), ...Array<string>(4).fill('northwind.example rankings'),
    ...Array<string>(2).fill('meadow.example ai-mode')]);
  expect(cloud.sent.slice(-2).map(({ task }) => task)).toEqual([1, 2].map(index => ({ keyword: `meadow.example ${index}`, location_code: 2840, language_code: 'en',
    device: 'desktop', resolve_goto_urls: true, tag: 'meadow.example:ai-mode' })));
  // Its price is held under the cap before each request leaves.
  expect(cloud.sent.slice(-2).map(({ heldUsd }) => heldUsd)).toEqual([0.004, 0.004]);
  expect((await archives()).at(-1)).toMatchObject({ site: 'meadow.example', report: 'ai-mode', status: 'success', rows: 2, date: '2026-12-28', cost: 0.008 });
});

it('is left out of every run that does not name it', async () => {
  const cloud = await server();
  cloud.approve({ 'meadow.example': ['serp-panel'], 'northwind.example': ['serp-panel'] });
  await cloud.weekly();
  // A server without a list of reports collects every other one.
  const { options } = cloud;
  await runDataForSeoDumps(env, options());
  await runDataForSeoDumps(env, { ...options(), scope: { asset: 'meadow.example' } });
  expect(dataForSeoFamiliesFor('meadow.example', '2026-12-28', options().serpPanelConfig)).not.toContain('ai-mode');
  expect(cloud.asked()).toEqual([]);
  // An outage that names no report owes every report of the site but this one.
  const down = new EgressGate(env, { lane: 'dataforseo', fetchImpl: async () => { throw new TypeError('fixture has no connection'); },
    at: new Date(MONDAY).toISOString(), reportDate: '2026-12-28' });
  await down.isDown();
  down.recordUnmeasured('meadow.example');
  await down.finalize();
  cloud.approve({ 'meadow.example': BOTH });
  cloud.at(MONDAY + DAY);
  await cloud.recovery();
  expect(cloud.asked()).toEqual([]);
});

it('can be asked for by hand, by name, for a site with tracked searches', async () => {
  const own = await server();
  const press = async (asset: string, families?: string[]) => {
    const response = await handleSignalCollect(new Request('https://ingest.example/api/signal-collect', { method: 'POST',
      headers: { authorization: `Bearer ${env.OPERATOR_TOKEN}` }, body: JSON.stringify({ asset, ...(families ? { families } : {}) }) }), env, own.options());
    return { status: response.status, body: await response.json() as { families: string[]; costUsd: number } };
  };
  expect(await press('meadow.example', ['ai-mode'])).toMatchObject({ status: 200, body: { families: ['ai-mode'], costUsd: 0.008 } });
  expect(own.asked()).toEqual(['meadow.example', 'meadow.example']);
  expect(await press('ferns.example', ['ai-mode'])).toMatchObject({ status: 422 });
  expect((await press('northwind.example')).body.families).not.toContain('ai-mode');
  expect(own.asked()).toHaveLength(2);
});

it('buys nothing when it is switched on after a finished weekly collection, until the next one', async () => {
  const cloud = await server();
  cloud.approve({ 'meadow.example': ['serp-panel'], 'northwind.example': ['serp-panel'] });
  expect(await cloud.weekly()).toMatchObject({ succeeded: 2, unfinished: 0 });
  const bought = cloud.sent.length;

  cloud.approve({ 'meadow.example': BOTH, 'northwind.example': BOTH });
  // The daily recovery runs at 12:15 UTC, on the next Monday too: before the new collection.
  for (let day = 1; day <= 7; day++) {
    cloud.at(MONDAY + day * DAY - HOUR / 2);
    expect(await cloud.recovery()).toMatchObject({ attempted: 0, costUsd: 0 });
  }
  expect(cloud.sent).toHaveLength(bought);

  cloud.at(MONDAY + 7 * DAY);
  expect(await cloud.weekly({ due: MONDAY + 7 * DAY })).toMatchObject({ attempted: 4, succeeded: 4, unfinished: 0 });
  expect(order(cloud.sent.slice(bought))).toEqual([...SITES.flatMap(site => Array<string>(4).fill(`${site} rankings`)),
    ...SITES.flatMap(site => Array<string>(2).fill(`${site} ai-mode`))]);
});

it('goes on after an interruption without buying a search twice', async () => {
  const cloud = await server({ terms: 3 });
  cloud.approve({ 'meadow.example': BOTH, 'northwind.example': ['serp-panel'] });
  // Twelve searches are the rankings, and two of three AI Mode searches fit.
  expect(await cloud.weekly({ calls: 14 })).toMatchObject({ succeeded: 2, unfinished: 1 });
  expect(await cloud.weekly()).toMatchObject({ succeeded: 1, unfinished: 0 });
  expect(await cloud.weekly()).toMatchObject({ attempted: 0, unfinished: 0 });
  expect(cloud.sent).toHaveLength(15);
  expect(new Set(cloud.sent.map(({ path, task }) => `${path} ${JSON.stringify(task)}`)).size).toBe(15);
});

it('stays behind the rankings that are still owed after failed parts', async () => {
  const cloud = await server({ answer: ({ path, site }) => path === PANEL && site === 'meadow.example'
    ? Response.json({ status_code: 50000, cost: 0, tasks: [] }, { status: 429, headers: { 'retry-after': '3600' } }) : undefined });
  cloud.approve({ 'meadow.example': BOTH, 'northwind.example': BOTH });
  // Three failed parts move the failing site behind the other one, and never behind AI Mode.
  for (const failedParts of [0, 3, 6]) expect(await cloud.weekly({ failedParts })).toMatchObject({ backOff: true });
  expect(cloud.asked()).toEqual([]);
  expect((await archives()).map(({ site, report, status }) => [site, report, status])).toEqual([['northwind.example', 'serp-panel', 'success']]);
});

it('is the report that a cap without room for everything stops, also for the later weeks of the month', async () => {
  // Rankings cost at most $0.032 a site and week, and AI Mode $0.008.
  const january = Date.parse('2027-01-11T12:45:00.000Z');
  const week = async (cap: number, monday = january, others = ['serp-panel']) => {
    await empty();
    const cloud = await server({ cap });
    cloud.approve({ 'meadow.example': BOTH, 'northwind.example': others });
    cloud.at(monday);
    await cloud.weekly({ due: monday });
    return { asked: cloud.asked().length, runs: (await archives()).map(({ report, status, code, message }) => ({ report, status, code, message })) };
  };
  const rankings = [{ report: 'serp-panel', status: 'success' }, { report: 'serp-panel', status: 'success' }];
  // Two more Mondays in January need $0.128 for the rankings.
  expect(await week(0.064 + 0.128 + 0.007)).toMatchObject({ asked: 0,
    runs: [...rankings, { report: 'ai-mode', status: 'error', code: 'budget_exhausted', message: expect.stringContaining('0.13 USD of it is kept for this week') }] });
  expect(await week(0.064 + 0.128 + 0.008)).toMatchObject({ asked: 2, runs: [...rankings, { report: 'ai-mode', status: 'success' }] });

  // On the last Monday nothing is left for later weeks. A site's rankings that no longer fit
  // still keep the room they lack, and so does another weekly report.
  const last = january + 14 * DAY;
  const exhausted = (report: string) => ({ report, status: 'error', code: 'budget_exhausted' });
  expect(await week(0.064 + 0.008, last)).toMatchObject({ asked: 2 });
  expect(await week(0.032 + 0.031, last)).toMatchObject({ asked: 0, runs: [rankings[0], exhausted('serp-panel'), exhausted('ai-mode')] });
  expect(await week(0.24, last, ['ranked-keywords'])).toMatchObject({ asked: 0,
    runs: [exhausted('ranked-keywords'), rankings[0], exhausted('ai-mode')] });
});

it('keeps room for the rankings of the next Mondays also when a person starts the run between two of them', async () => {
  // Every Monday's rankings of the two sites cost $0.064, and AI Mode $0.008.
  const press = async ({ monday, day, cap, weeklySchedule }: { monday: string; day: string; cap: number; weeklySchedule?: DataForSeoDumpsOptions['weeklySchedule'] }) => {
    await empty();
    const cloud = await server({ cap, weeklySchedule });
    const at = (date: string) => Date.parse(`${date}T12:45:00.000Z`);
    cloud.approve({ 'meadow.example': ['serp-panel'], 'northwind.example': ['serp-panel'] });
    cloud.at(at(monday));
    expect(await cloud.weekly({ due: at(monday) })).toMatchObject({ succeeded: 2 });
    cloud.approve({ 'meadow.example': BOTH, 'northwind.example': ['serp-panel'] });
    cloud.at(at(day));
    await cloud.weekly({ due: at(day) });
    return cloud.asked().length;
  };
  // March 29, 2027 is a Monday, and the last one of its month.
  const friday = { monday: '2027-03-22', day: '2027-03-26' };
  expect(await press({ ...friday, cap: 0.064 + 0.064 + 0.007 })).toBe(0);
  expect(await press({ ...friday, cap: 0.064 + 0.064 + 0.008 })).toBe(2);
  // After Friday, March 5 four Mondays are left.
  const early = { monday: '2027-03-01', day: '2027-03-05' };
  expect(await press({ ...early, cap: 0.064 + 4 * 0.064 + 0.007 })).toBe(0);
  expect(await press({ ...early, cap: 0.064 + 4 * 0.064 + 0.008 })).toBe(2);
  // The rankings of March 22 are due again on March 29. With the weekly run on Thursdays that is April 1.
  expect(await press({ ...friday, cap: 0.064 + 0.008, weeklySchedule: { cron: '45 12 * * 4' } })).toBe(2);
});

it('counts the weekly runs that are left on the day that the workspace saved for them', async () => {
  const site = 'meadow.example', customer = { ...env, NOTICEOS_WORKSPACE_PROFILE: 'hosted' };
  // The rankings of Friday, March 12, 2027 are due again on March 19. Then two Mondays are left, and one Thursday.
  const nowMs = Date.parse('2027-03-12T12:45:00.000Z'), rankings = 0.032;
  expect((await seedConfigDocuments(env, { actor: 'config:seed', documents: {
    'config/constants.json': { monthly_caps: { data_usd: 2 * rankings + 0.008 }, schedules: { dataforseo: { enabled: true, cron: '45 12 * * 4' } } },
    'config/serp-panel.json': { assets: { [site]: { queries: ['meal plan', 'soup'] } } } } }, nowMs)).ok).toBe(true);
  expect(await putCredential(customer, { provider: 'dataforseo', fields: { DATAFORSEO_LOGIN: 'fixture', DATAFORSEO_PASSWORD: 'fixture' } })).toMatchObject({ ok: true });
  const { connectionId, secretVersion } = await resolveCredential(customer, 'dataforseo', 'store-only');
  const fetchImpl: typeof fetch = async (input, init) => init?.method === 'POST' ? answered(String(input).includes('ai_mode') ? 0.004 : 0.008) : new Response(null, { status: 204 });
  const { outcomes } = await runCustomerDataForSeo(customer, { job: 'dataforseo', signal: new AbortController().signal, authorizePurchase: async () => undefined,
    approval: { workspaceId: await env.STORE.workspaceId(), connectionId: connectionId!, secretVersion: secretVersion!, approvedMonthlyCapUsd: 25, weekly: true, recovery: true,
      assets: [{ asset: site, families: BOTH }] } }, { fetchImpl, nowMs });
  expect(outcomes).toMatchObject([{ report: 'serp-panel', status: 'success' }, { report: 'ai-mode', status: 'success', costUsd: 0.008 }]);
});

it('keeps a search whose answer never arrived in the report, without an answer, and does not send it again', async () => {
  const cloud = await server({ terms: 3, answer: ({ path, task }) =>
    path === AI_MODE && task.keyword === 'meadow.example 2' ? new TypeError('fixture lost the answer') : undefined });
  cloud.approve({ 'meadow.example': ['ai-mode'] });
  const { outcomes, unfinished } = await cloud.weekly();
  expect(unfinished).toBe(0);
  expect(cloud.sent.map(({ task }) => task.keyword)).toEqual([1, 2, 3].map(index => `meadow.example ${index}`));
  expect((await archives()).at(-1)).toMatchObject({ report: 'ai-mode', status: 'error', message: expect.stringMatching(/^1 of 3 calls unanswered/u) });

  const pages = await stored(outcomes[0]);
  expect(pages.map(({ request, response }) => [request.body.keyword, response === null])).toEqual([
    ['meadow.example 1', false], ['meadow.example 3', false], ['meadow.example 2', true]]);
  expect(pages.at(-1)!.request).toEqual({ path: '/serp/google/ai_mode/live/advanced', body: cloud.sent[1]!.task });
});

it('keeps the answers next to a failed search, and marks the report as partial', async () => {
  const cloud = await server({ terms: 3, answer: ({ path, task }) => path === AI_MODE && task.keyword === 'meadow.example 2' ? refused() : undefined });
  cloud.approve({ 'meadow.example': ['ai-mode'] });
  expect(await cloud.weekly()).toMatchObject({ attempted: 1, unfinished: 0 });
  expect(await archives()).toMatchObject([{ report: 'ai-mode', status: 'success', rows: 2 },
    { report: 'ai-mode', status: 'error', code: 'dataforseo_partial_40501', message: expect.stringMatching(/^1 of 3 calls unanswered/u) }]);
  expect((await loadMeteredDataSpend(env.STORE, new Date(MONDAY + HOUR))).spentUsd).toBeCloseTo(0.008);
});

it.each(['this', 'an earlier'])('restores a report that could not be stored at no cost, with every search that has no answer (answers saved by %s version)', async (version) => {
  const site = 'meadow.example', lost = 'meadow.example 2';
  const cloud = await server({ answer: ({ task }) => task.keyword === 'meadow.example 3' ? refused() : undefined });
  cloud.track(site, ['meadow.example 1', { query: lost, label: 'visits' }, 'meadow.example 3']);
  cloud.approve({ [site]: ['ai-mode'] });
  const put = env.RAW_SIGNALS.put.bind(env.RAW_SIGNALS);
  // Neither the report nor the paid answer for one search can be stored.
  const storage = vi.spyOn(env.RAW_SIGNALS, 'put').mockImplementation((key, value, options) => {
    const isAnswer = key.includes(`${DATAFORSEO_CHECKPOINT_PREFIX}/`);
    if (isAnswer && (JSON.parse(String(value)) as { page: { request: { body: Task } } }).page.request.body.keyword !== lost) return put(key, value, options);
    return Promise.reject(new Error('Synthetic storage failure'));
  });
  try { await cloud.weekly(); } finally { storage.mockRestore(); }
  expect((await archives()).at(-1)).toMatchObject({ report: 'ai-mode', status: 'error', code: LOCAL_STORE_FAILED });

  // An answer that names the searches of its report outlives the terms. One of an earlier version goes by the settings.
  if (version === 'this') cloud.track(site, ['meadow parking']);
  else await withoutPlans();
  cloud.at(MONDAY + DAY - HOUR / 2);
  const { outcomes, costUsd } = await cloud.recovery();
  expect(costUsd).toBe(0);
  expect((await archives()).slice(-2)).toMatchObject([{ status: 'success', date: '2026-12-28', rows: 1 },
    { status: 'error', code: 'dataforseo_partial_checkpoint_incomplete', message: expect.stringMatching(/^2 of 3 calls unanswered/u) }]);
  const pages = await stored(outcomes[0]);
  expect(pages.map(({ request }) => request.body.keyword)).toEqual(['meadow.example 1', lost, 'meadow.example 3']);
  expect(pages[1]).toEqual({ request: { path: '/serp/google/ai_mode/live/advanced', body: cloud.sent[1]!.task, label: 'visits' }, response: null });
  expect(pages[2]!.response).toMatchObject({ tasks: [{ status_message: 'Invalid Field.' }] });
  expect(cloud.sent).toHaveLength(3);
});

it('lists a search that was added the same day and lost its paid answer as one without an answer', async () => {
  const site = 'meadow.example', added = 'meadow parking', cloud = await server();
  cloud.approve({ [site]: ['ai-mode'] });
  const put = env.RAW_SIGNALS.put.bind(env.RAW_SIGNALS);
  // No report can be stored, nor an answer for the added search.
  const storage = vi.spyOn(env.RAW_SIGNALS, 'put').mockImplementation((key, value, options) =>
    key.includes(`${DATAFORSEO_CHECKPOINT_PREFIX}/`) && !String(value).includes(added) ? put(key, value, options) : Promise.reject(new Error('Synthetic storage failure')));
  try {
    await cloud.weekly();
    cloud.track(site, ['meadow.example 1', 'meadow.example 2', added]);
    cloud.at(MONDAY + HOUR);
    await cloud.weekly({ due: MONDAY + HOUR });
  } finally { storage.mockRestore(); }
  expect(cloud.sent).toHaveLength(3);
  cloud.at(MONDAY + DAY - HOUR / 2);
  const { outcomes, costUsd } = await cloud.recovery();
  expect((await stored(outcomes[0])).map(({ request, response }) => [request.body.keyword, response === null]))
    .toEqual([['meadow.example 1', false], ['meadow.example 2', false], [added, true]]);
  expect((await archives()).at(-1)).toMatchObject({ code: 'dataforseo_partial_checkpoint_incomplete', message: expect.stringMatching(/^1 of 3 calls unanswered/u) });
  expect([costUsd, cloud.sent.length]).toEqual([0, 3]);
});

/** Answers this many searches in AI Mode, until `credit.left` is raised. */
const outOfCredit = (credit: { left: number }) => ({ path }: Sent) => path === AI_MODE && credit.left-- <= 0
  ? Response.json({ status_code: 40200, status_message: 'Payment Required.', cost: 0, tasks: [] }, { status: 402 }) : undefined;

it.each([
  ['buys only the missing search the next day', 1, [false, false, false], 'success'],
  ['stores what it has, and buys no more of that week, when the server was off for a week', 9, [false, false, true], 'error'],
] as const)('goes on with a report that ran out of credit: %s', async (_, days, unanswered, last) => {
  const credit = { left: 2 }, cloud = await server({ terms: 3, answer: outOfCredit(credit) });
  cloud.approve({ 'meadow.example': ['ai-mode'] });
  await cloud.weekly();
  expect(await archives()).toMatchObject([{ report: 'ai-mode', status: 'error', code: 'dataforseo_http_402', date: '2026-12-28' }]);
  credit.left = Infinity;

  cloud.at(MONDAY + days * DAY - HOUR / 2);
  const { outcomes } = await cloud.recovery();
  expect((await stored(outcomes[0])).map(({ request, response }) => [request.body.keyword, response === null]))
    .toEqual(unanswered.map((none, index) => [`meadow.example ${index + 1}`, none]));
  expect((await archives()).at(-1)).toMatchObject({ report: 'ai-mode', status: last, date: '2026-12-28' });
  // The third search was refused once. Only the first case asks for it again.
  const bought = days === 1 ? 4 : 3;
  expect(cloud.sent).toHaveLength(bought);

  cloud.at(MONDAY + 9 * DAY);
  await cloud.weekly({ due: MONDAY + 7 * DAY });
  expect((await archives()).at(-1)).toMatchObject({ report: 'ai-mode', status: 'success', date: '2027-01-04', rows: 3 });
  expect(cloud.sent).toHaveLength(bought + 3);
});

it('is finished by the daily recovery on a server without a list of reports, when a person asked for it by name', async () => {
  const credit = { left: 1 }, own = await server({ answer: outOfCredit(credit) });
  await runDataForSeoDumps(env, { ...own.options(), scope: { asset: 'meadow.example', families: ['ai-mode'] } });
  expect(await archives()).toMatchObject([{ report: 'ai-mode', status: 'error', code: 'dataforseo_http_402' }]);
  credit.left = Infinity;
  own.at(MONDAY + DAY - HOUR / 2);
  expect(await runDataForSeoRecovery(env, own.options())).toMatchObject({ attempted: 1, succeeded: 1,
    outcomes: [{ asset: 'meadow.example', report: 'ai-mode', reportDate: '2026-12-28', status: 'success', costUsd: 0.004 }] });
  expect(own.sent.map(({ task }) => task.keyword)).toEqual(['meadow.example 1', 'meadow.example 2', 'meadow.example 2']);
});
