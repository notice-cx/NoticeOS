// The standalone app stopped in the middle of the weekly search collection, and
// started again. The runner's half is in scripts/runner-scheduler.test.mjs.
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { seedConfigDocuments } from '../src/config-store.js';
import { DATAFORSEO_DUMPS_CRON } from '../src/crons.js';
import { runScheduledCron } from '../src/dispatch.js';
import { readIntegrationHealth } from '../src/integration-health-read.js';
import { forgetIsolateState } from '../src/isolate-state.js';
import constants from './fixture-config/constants.json';
import customDimensions from './fixture-config/ga4-custom-dimensions.json';
import integrations from './fixture-config/integrations.json';
import { NOW, providerFetch, resetWithFernsLaunched, SERP_PATH } from './dataforseo-dumps-fixture';
import { pgRows } from './helpers.js';

const SITES = ['ferns.example', 'meadow.example', 'northwind.example'];
const SEARCHES = SITES.flatMap(site => [1, 2].flatMap(term => ['mobile', 'desktop'].map(device => `${site} ${term} ${device}`)));
const DUE = new Date(NOW).toISOString(), HOUR = 3_600_000;

beforeEach(async () => {
  await resetWithFernsLaunched();
  expect((await seedConfigDocuments(env, { documents: { 'config/constants.json': constants,
    'config/ga4-custom-dimensions.json': customDimensions, 'config/integrations.json': integrations, 'config/serp-panel.json': {
    assets: Object.fromEntries(SITES.map(site => [site, { queries: [`${site} 1`, `${site} 2`] }])) } }, actor: 'config:seed' }, NOW)).ok).toBe(true);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

/** Monday's collection, stopped during the second site's second search. */
async function stoppedMonday() {
  const provider = providerFetch(), bought: string[] = [];
  let reached = () => {};
  const stopped = new Promise<void>(resolve => { reached = resolve; });
  const paid = () => provider.calls.filter(call => !call.url.endsWith('/user_data')).length;
  let stop = '';
  vi.stubGlobal('fetch', (async (input, init) => {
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
    return provider.fetchImpl(input, init);
  }) as typeof fetch);
  vi.setSystemTime(NOW);
  void runScheduledCron(DATAFORSEO_DUMPS_CRON, env);
  await stopped;
  forgetIsolateState();
  expect(await panels()).toEqual([{ site: bought[0]!.split(' ')[0], status: 'success', code: null, message: null, rows: 12, date: '2026-07-27' }]);
  return { bought, stop, paid, async restart(at: number) {
    vi.setSystemTime(at);
    return runScheduledCron(DATAFORSEO_DUMPS_CRON, env, 'recovery', DUE);
  } };
}

const panels = () => pgRows(`SELECT asset_id AS site, status, error_code AS code, error_message AS message, provider_rows::int AS rows, report_date::text AS date
  FROM noticeos.archive_runs WHERE integration='dataforseo' AND report='serp-panel' ORDER BY run_seq`);
const health = async (at: number) => Object.fromEntries((await readIntegrationHealth(env, at)).items
  .filter(item => item.provider === 'dataforseo' && item.report === 'serp-panel' && SITES.includes(item.asset ?? '')).map(item => [item.asset, item.state]));

it('collects the other sites on the same day, and buys nothing for the first one', async () => {
  const monday = await stoppedMonday();
  await monday.restart(NOW + 3 * HOUR);
  expect(await panels()).toMatchObject(monday.bought.map(search => search.split(' ')[0]!).filter((site, index, all) => all.indexOf(site) === index)
    .map(site => ({ site, status: 'success', code: null, date: '2026-07-27' })));
  expect([...new Set(monday.bought)].sort()).toEqual([...SEARCHES].sort());
  // Only the search the stop cut off was sent again.
  expect(monday.bought.filter((search, index) => monday.bought.indexOf(search) !== index)).toEqual([monday.stop]);
  expect(Object.values(await health(NOW + 4 * HOUR))).toEqual(['healthy', 'healthy', 'healthy']);
});

it('buys nothing on a later day, and shows the sites it did not reach as failing, with the reason', async () => {
  const monday = await stoppedMonday();
  const [first, second, third] = [...new Set([...monday.bought.map(search => search.split(' ')[0]!), ...SITES])];
  const paid = monday.paid();
  await monday.restart(NOW + 20 * HOUR);
  expect(monday.paid()).toBe(paid);
  expect(await panels()).toMatchObject([{ site: first, status: 'success' }, { site: second, status: 'success', rows: 3 },
    { site: second, status: 'error', message: expect.stringMatching(/^3 of 4 calls unanswered .*interrupted/u), date: '2026-07-27' },
    { site: third, status: 'error', message: expect.stringMatching(/interrupted/u), date: '2026-07-27' }]);
  expect(await health(NOW + 21 * HOUR)).toEqual({ [first!]: 'healthy', [second!]: 'failing', [third!]: 'failing' });
});
