// The standalone app stopped in the middle of the weekly search collection, and
// started again. The runner's half is in scripts/runner-scheduler.test.mjs.
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SERP_PANEL_CALL_USD } from '@noticeos/contract';
import { forgetConfigCache, seedConfigDocuments } from '../src/config-store.js';
import { DATAFORSEO_DUMPS_CRON } from '../src/crons.js';
import { runDataForSeoRecovery } from '../src/dataforseo-dumps.js';
import { runCollectNow, runScheduledCron } from '../src/dispatch.js';
import { readIntegrationHealth } from '../src/integration-health-read.js';
import { forgetIsolateState } from '../src/isolate-state.js';
import constants from './fixture-config/constants.json';
import customDimensions from './fixture-config/ga4-custom-dimensions.json';
import integrations from './fixture-config/integrations.json';
import { NOW, providerFetch, resetWithFernsLaunched, SERP_PATH, throughQueue } from './dataforseo-dumps-fixture';
import { forgetConfigDocuments, pgRows } from './helpers.js';

const SITES = ['ferns.example', 'meadow.example', 'northwind.example'];
const SEARCHES = SITES.flatMap(site => [1, 2].flatMap(term => ['mobile', 'desktop'].map(device => `${site} ${term} ${device}`)));
const DUE = new Date(NOW).toISOString(), HOUR = 3_600_000;
const PANEL = { assets: Object.fromEntries(SITES.map(site => [site, { queries: [`${site} 1`, `${site} 2`] }])) };

beforeEach(async () => {
  await resetWithFernsLaunched();
  expect((await seedConfigDocuments(env, { documents: { 'config/constants.json': constants,
    'config/ga4-custom-dimensions.json': customDimensions, 'config/integrations.json': integrations, 'config/serp-panel.json': PANEL }, actor: 'config:seed' }, NOW)).ok).toBe(true);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

/** Monday's collection, started at `begin` and stopped during the second site's
 * second search. The answers about one site's ranked keywords cannot be used. */
async function stoppedMonday(begin = NOW) {
  const provider = providerFetch(), bought: string[] = [];
  let reached = () => {};
  const stopped = new Promise<void>(resolve => { reached = resolve; });
  const paid = () => provider.calls.filter(call => !call.url.endsWith('/user_data')).length;
  let stop = '';
  vi.stubGlobal('fetch', throughQueue(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.includes('dataforseo')) return new Response(null, { status: 204 });
    if (url.endsWith(SERP_PATH)) {
      const [task] = JSON.parse(String(init!.body)) as { keyword: string; device: string }[];
      bought.push(`${task!.keyword} ${task!.device}`);
      if (new Set(bought).size === 6 && !stop) {
        stop = bought.at(-1)!;
        reached();
        // The process is gone: nothing after this call runs.
        return new Promise<Response>(() => {});
      }
    }
    const answer = await provider.fetchImpl(input, init);
    if (!url.endsWith('/ranked_keywords/live') || !String(init!.body).includes(SITES[0]!)) return answer;
    return Response.json({ status_code: 20000, cost: 0.02, tasks: [{ status_code: 20000, cost: 0.02, result: [{ items: 'unusable' }] }] });
  }));
  vi.setSystemTime(begin);
  void runScheduledCron(DATAFORSEO_DUMPS_CRON, env, 'recovery', begin === NOW ? undefined : DUE);
  await stopped;
  forgetIsolateState();
  // Every search is handed in before the first answer is collected.
  expect(await panels()).toEqual([]);
  /** How often each report but the panels was bought. */
  const others = () => {
    const sent = provider.calls.filter(call => call.task && !call.url.endsWith(SERP_PATH) && !call.url.endsWith('/user_data')).map(call => `${call.url} ${JSON.stringify(call.task)}`);
    return [...new Set(sent)].map(request => sent.filter(other => other === request).length);
  };
  return { bought, stop, paid, others, async restart(at: number) {
    vi.setSystemTime(at);
    return runScheduledCron(DATAFORSEO_DUMPS_CRON, env, 'recovery', DUE);
  } };
}

const panels = () => pgRows(`SELECT asset_id AS site, status, error_code AS code, error_message AS message, provider_rows::int AS rows, report_date::text AS date
  FROM noticeos.archive_runs WHERE integration='dataforseo' AND report='serp-panel' ORDER BY run_seq`);
const health = async (at: number) => Object.fromEntries((await readIntegrationHealth(env, at)).items
  .filter(item => item.provider === 'dataforseo' && item.report === 'serp-panel' && SITES.includes(item.asset ?? '')).map(item => [item.asset, item.state]));

it('goes on with a stopped panel when the cap has room for the searches it still misses', async () => {
  const monday = await stoppedMonday();
  const [{ used }] = await pgRows<{ used: number }>('SELECT sum(coalesce(provider_cost_usd, reserve_usd))::float AS used FROM noticeos.dataforseo_request_charges') as [{ used: number }];
  // Three of the second site's four searches are missing. The third site needs room for four.
  await forgetConfigDocuments(['config/constants.json']);
  expect((await seedConfigDocuments(env, { documents: { 'config/constants.json': { ...constants,
    monthly_caps: { ...constants.monthly_caps, data_usd: Number((used + 3 * SERP_PANEL_CALL_USD).toFixed(6)) } } }, actor: 'config:seed' }, NOW)).ok).toBe(true);
  forgetConfigCache();
  await monday.restart(NOW + 3 * HOUR);
  const [, second, third] = [...new Set(monday.bought.map(search => search.split(' ')[0]!)), ...SITES].filter((site, index, all) => all.indexOf(site) === index);
  expect((await panels()).filter(({ site }) => site === second || site === third).sort((one, other) => String(other.status).localeCompare(String(one.status))))
    .toMatchObject([{ site: second, status: 'success', rows: 12 }, { site: third, status: 'error', code: 'budget_exhausted' }]);
  expect(monday.bought.filter(search => search.startsWith(third!))).toEqual([]);
});

it('collects the other sites on the same day, and buys nothing for the first one', async () => {
  const monday = await stoppedMonday();
  await monday.restart(NOW + 3 * HOUR);
  expect(await panels()).toMatchObject(monday.bought.map(search => search.split(' ')[0]!).filter((site, index, all) => all.indexOf(site) === index)
    .map(site => ({ site, status: 'success', code: null, date: '2026-07-27' })));
  expect([...new Set(monday.bought)].sort()).toEqual([...SEARCHES].sort());
  // Only the search the stop cut off was sent again.
  expect(monday.bought.filter((search, index) => monday.bought.indexOf(search) !== index)).toEqual([monday.stop]);
  // The paid answer that could not be used is not bought again either.
  expect(new Set(monday.others())).toEqual(new Set([1]));
  expect(Object.values(await health(NOW + 4 * HOUR))).toEqual(['healthy', 'healthy', 'healthy']);
});

it('buys nothing on a later day, shows the sites it did not finish as failing, with the reason, and leaves the half-bought panel to the daily recovery', async () => {
  const monday = await stoppedMonday();
  const [first, second, third] = [...new Set([...monday.bought.map(search => search.split(' ')[0]!), ...SITES])];
  const paid = monday.paid();
  await monday.restart(NOW + 20 * HOUR);
  expect(monday.paid()).toBe(paid);
  expect(await panels()).toMatchObject([{ site: first, status: 'success' }, ...[second, third].map(site =>
    ({ site, status: 'error', message: expect.stringMatching(/interrupted/u) as string, date: '2026-07-27' }))]);
  expect(await health(NOW + 21 * HOUR)).toEqual({ [first!]: 'healthy', [second!]: 'failing', [third!]: 'failing' });

  vi.setSystemTime(NOW + 23.5 * HOUR);
  expect(await runDataForSeoRecovery(env, { serpPanelConfig: PANEL })).toMatchObject({ attempted: 1, succeeded: 1 });
  expect((await panels()).at(-1)).toMatchObject({ site: second, status: 'success', rows: 12, date: '2026-07-27' });
  expect(monday.bought.filter((search, index) => monday.bought.indexOf(search) !== index)).toEqual([monday.stop]);
});

it('goes on with a late collection on the day it began, under the day it was due', async () => {
  const tuesday = await stoppedMonday(NOW + 24 * HOUR);
  await tuesday.restart(NOW + 26 * HOUR);
  expect(await panels()).toMatchObject(Array(3).fill({ status: 'success', date: '2026-07-27' }));
  expect(tuesday.bought.filter((search, index) => tuesday.bought.indexOf(search) !== index)).toEqual([tuesday.stop]);
});

it('buys nothing on the day after a late collection was cut off', async () => {
  const tuesday = await stoppedMonday(NOW + 24 * HOUR), paid = tuesday.paid();
  await tuesday.restart(NOW + 48 * HOUR);
  expect(tuesday.paid()).toBe(paid);
  expect(await panels()).toMatchObject([{ status: 'success' }, { status: 'error' }, { status: 'error' }]
    .map(row => ({ ...row, date: '2026-07-27' })));
});

/** The collection that a week without the app left to a later start. */
async function missedMonday(at: number) {
  const provider = providerFetch();
  vi.stubGlobal('fetch', throughQueue(async (input, init) => (input instanceof Request ? input.url : String(input)).includes('dataforseo')
    ? provider.fetchImpl(input, init) : new Response(null, { status: 204 })));
  vi.setSystemTime(at);
  await runScheduledCron(DATAFORSEO_DUMPS_CRON, env, 'recovery', DUE);
  vi.setSystemTime(NOW + 7 * 24 * HOUR);
  await runScheduledCron(DATAFORSEO_DUMPS_CRON, env, 'event');
  return (await panels()).map(({ status, date }) => [status, date]);
}

it('collects the next Monday as scheduled after a late collection', async () => {
  expect(await missedMonday(NOW + 5 * 24 * HOUR)).toEqual([...Array(3).fill(['success', '2026-07-27']), ...Array(3).fill(['success', '2026-08-03'])]);
});

it('buys one collection when the app comes back a week late, hours before the next one is due', async () => {
  expect(await missedMonday(NOW + 7 * 24 * HOUR - 3 * HOUR)).toEqual(Array(3).fill(['success', '2026-08-03']));
});

it('collects the other sites on a later day when only a person had bought anything since Monday', async () => {
  const provider = providerFetch();
  vi.stubGlobal('fetch', throughQueue(async (input, init) => (input instanceof Request ? input.url : String(input)).includes('dataforseo')
    ? provider.fetchImpl(input, init) : new Response(null, { status: 204 })));
  vi.setSystemTime(NOW + 24 * HOUR);
  expect(await runCollectNow(env, { provider: 'dataforseo', assets: [SITES[1]!] })).toMatchObject({ ok: true });
  vi.setSystemTime(NOW + 72 * HOUR);
  await runScheduledCron(DATAFORSEO_DUMPS_CRON, env, 'recovery', DUE);
  expect((await panels()).map(({ site, status, date }) => [site, status, date]).sort()).toEqual([
    [SITES[0], 'success', '2026-07-27'], [SITES[1], 'success', '2026-07-28'], [SITES[2], 'success', '2026-07-27']]);
  // The next Monday skips only what the person collected less than seven days before it.
  vi.setSystemTime(NOW + 7 * 24 * HOUR);
  await runScheduledCron(DATAFORSEO_DUMPS_CRON, env, 'event');
  expect((await panels()).filter(({ date }) => date === '2026-08-03').map(({ site, status }) => [site, status]).sort()).toEqual([[SITES[0], 'success'], [SITES[2], 'success']]);
});

it('buys nothing while the start of the collection cannot be saved', async () => {
  const provider = providerFetch();
  vi.stubGlobal('fetch', throughQueue(async (input, init) => (input instanceof Request ? input.url : String(input)).includes('dataforseo')
    ? provider.fetchImpl(input, init) : new Response(null, { status: 204 })));
  const put = env.RAW_SIGNALS.put.bind(env.RAW_SIGNALS);
  const refused = vi.spyOn(env.RAW_SIGNALS, 'put').mockImplementation((key, value, options) => key.includes('dataforseo-collection')
    ? Promise.reject(new Error('Synthetic storage failure')) : put(key, value, options));
  vi.setSystemTime(NOW);
  try { await runScheduledCron(DATAFORSEO_DUMPS_CRON, env, 'recovery').catch(() => undefined); }
  finally { refused.mockRestore(); }
  expect(provider.calls.filter(call => !call.url.endsWith('/user_data'))).toEqual([]);
  expect(await panels()).toMatchObject(Array(3).fill({ status: 'error', code: 'local_store_failed', message: expect.stringMatching(/was not bought/u) }));
});
