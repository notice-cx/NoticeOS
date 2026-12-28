// Proposed search terms, from an agent's request to the collector: what is
// filed, what the owner's answer writes, and which terms are paid for on a day.
import { env } from 'cloudflare:test';
import { acceptSearchTermsChange, declineSearchTermsChange, pendingSearchTerms, searchTermsReport, SERP_PANEL_QUERY_LIMIT, type SearchTermChange } from '@noticeos/contract';
import type { Transaction } from '@noticeos/postgres';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setAgentWorkPause } from '../../../apps/tower/worker/agent-run-control.js';
import { applyConfigOps, forgetConfigCache, getConfigDocument, seedConfigDocuments } from '../src/config-store.js';
import { dataForSeoFamiliesFor, runDataForSeoDumps, trackedQueries, type SerpPanelConfig } from '../src/dataforseo-dumps.js';
import { proposeSearchTerms } from '../src/search-terms.js';
import { SERP_PATH, providerFetch } from './dataforseo-dumps-fixture';
import { emptyTables, pgAll, pgCount, reset } from './helpers.js';
import { changeSites } from './sites';

const FILE = 'config/serp-panel.json';
const ASSET = 'meadow.example';
const AGENT = { actor: 'codex:triage' };
/** 13:00 on Nov 12 in UTC, and already Nov 13 in Auckland. */
const NOW = Date.parse('2026-11-12T13:00:00.000Z');
const request = { asset: ASSET, terms: ['meadow map', 'meadow hours'], reason: 'Decide whether the map page keeps its title.', until: '2026-12-31' };

beforeEach(async () => {
  await reset();
  await emptyTables(['config_documents', 'config_changes']);
  forgetConfigCache();
  await changeSites([ASSET], { status: 'live' });
});
afterEach(() => forgetConfigCache());

async function seed(queries: unknown[] | null, timeZone = 'UTC'): Promise<void> {
  const result = await seedConfigDocuments(env, { actor: 'config:seed', documents: {
    [FILE]: { assets: queries === null ? {} : { [ASSET]: { queries } } },
    'config/constants.json': { os_time_zone: timeZone },
    'config/integrations.json': { catalog: [], assets: { [ASSET]: {} } },
  } }, NOW);
  expect(result.ok).toBe(true);
}
async function saved(): Promise<SerpPanelConfig> {
  return (await getConfigDocument(env, FILE, { fresh: true })).body as SerpPanelConfig;
}
const answer = (change: SearchTermChange) => applyConfigOps(env, { ops: change.ops, actor: 'operator' }, NOW);

describe('proposing search terms', () => {
  it('files one pending request with its terms, reason, end date and cost, and tracks nothing', async () => {
    await seed(['tracked']);
    const result = await proposeSearchTerms(env, { ...request, terms: [...request.terms, 'Tracked'] }, AGENT, NOW);

    if (!result.ok) throw new Error(result.detail);
    expect(result.proposal).toMatchObject({ ...request, proposedAt: '2026-11-12T13:00:00.000Z' });
    expect(result.skipped).toEqual([{ term: 'Tracked', because: 'tracked' }]);
    // Two terms on two devices at $0.008 a search, once a week.
    expect(result.estimatedCost.weeklyUsd).toBeCloseTo(0.032, 5);
    expect(result.estimatedCost.monthlyUsd).toBeCloseTo(0.032 * 52 / 12, 5);
    const document = await saved();
    expect(pendingSearchTerms(document, ASSET)).toEqual([result.proposal]);
    expect(document.assets).toEqual({ [ASSET]: { queries: ['tracked'] } });
    expect((await pgAll('SELECT actor FROM noticeos.config_changes ORDER BY change_id')).results.at(-1)).toEqual({ actor: AGENT.actor });
  });

  it('writes nothing for an asset that is not collected, or a request with no new term', async () => {
    await seed(['meadow map', 'meadow hours']);
    const before = await pgCount('SELECT count(*) AS n FROM noticeos.config_changes');
    expect(await proposeSearchTerms(env, { ...request, asset: 'elsewhere.example' }, AGENT, NOW)).toMatchObject({ ok: false, error: 'unknown_asset' });
    expect(await proposeSearchTerms(env, request, AGENT, NOW)).toMatchObject({ ok: false, error: 'invalid_proposal', skipped: [{ because: 'tracked' }, { because: 'tracked' }] });
    expect(await pgCount('SELECT count(*) AS n FROM noticeos.config_changes')).toBe(before);
  });

  it('keeps two proposals made at once from repeating a term or passing the limit', async () => {
    await seed(Array.from({ length: SERP_PANEL_QUERY_LIMIT - 3 }, (_, index) => `filler ${index}`));
    const results = await Promise.all([
      proposeSearchTerms(env, request, AGENT, NOW),
      proposeSearchTerms(env, { ...request, terms: ['meadow map', 'meadow parking', 'meadow gate'] }, AGENT, NOW),
    ]);
    expect(results.some((result) => result.ok)).toBe(true);
    const waiting = pendingSearchTerms(await saved(), ASSET).flatMap(({ terms }) => terms);
    expect(new Set(waiting).size).toBe(waiting.length);
    expect(waiting.length).toBeLessThanOrEqual(3);
  });

  it('files nothing from an agent once a person has paused its work, even a request already being saved', async () => {
    await seed([]);
    const agent = { ...AGENT, agent: true };
    let version = 0;
    const pause = async (paused: boolean, product?: string) => { ({ version } = await setAgentWorkPause(env.STORE,
      { expect: version, paused, ...(product ? { product } : {}) }, '00000000-0000-4000-8000-000000000003')); };
    const paused = { ok: false, error: 'agent_work_paused', detail: expect.stringMatching(/^agent_work_paused: /) };
    // The person answers between this request's read of the settings and its write.
    const late = { ...env, STORE: { ...env.STORE, write: async <T>(work: (tx: Transaction) => Promise<T>) => { await pause(true, ASSET); return env.STORE.write(work); } } };
    expect(await proposeSearchTerms(late, request, agent, NOW)).toMatchObject(paused);
    await pause(false, ASSET);
    await pause(true);
    expect(await proposeSearchTerms(env, request, agent, NOW)).toMatchObject(paused);
    expect(pendingSearchTerms(await saved(), ASSET)).toEqual([]);
    // The pause is for agents: whoever runs this Notice can still propose.
    expect((await proposeSearchTerms(env, request, { actor: 'owner' }, NOW)).ok).toBe(true);
    await pause(false);
    expect((await proposeSearchTerms(env, { ...request, terms: ['meadow gate'] }, agent, NOW)).ok).toBe(true);
  });

  it('reads the end date against the workspace’s own day', async () => {
    await seed([], 'Pacific/Auckland');
    expect(await proposeSearchTerms(env, { ...request, until: '2026-11-12' }, AGENT, NOW)).toMatchObject({ ok: false, detail: expect.stringContaining('has passed') });
    expect((await proposeSearchTerms(env, { ...request, until: '2026-11-13' }, AGENT, NOW)).ok).toBe(true);
  });
});

describe('answering a proposal', () => {
  async function propose() {
    const result = await proposeSearchTerms(env, request, AGENT, NOW);
    if (!result.ok) throw new Error(result.detail);
    return result.proposal;
  }

  it('accepting adds the terms to the asset’s tracked list', async () => {
    await seed(['tracked']);
    const accepted = acceptSearchTermsChange(await propose(), ['tracked'], '2026-11-12');
    if (!accepted.ok) throw new Error(accepted.detail);
    expect(await answer(accepted.change)).toMatchObject({ ok: true });

    const report = searchTermsReport(await saved(), ASSET, '2026-11-12');
    expect(report.tracked).toEqual([{ term: 'tracked' }, { term: 'meadow map', until: '2026-12-31' }, { term: 'meadow hours', until: '2026-12-31' }]);
    expect(report.pending).toEqual([]);
    // The proposal is answered once: the same press again finds it gone.
    expect(await answer(accepted.change)).toMatchObject({ ok: false });
  });

  it('declining adds nothing', async () => {
    await seed(['tracked']);
    expect(await answer(declineSearchTermsChange(await propose()))).toMatchObject({ ok: true });
    expect(await saved()).toEqual({ assets: { [ASSET]: { queries: ['tracked'] } }, proposals: {} });
  });

  it('is refused when the list filled up or took a term since the page was read', async () => {
    await seed([]);
    const accepted = acceptSearchTermsChange(await propose(), [], '2026-11-12');
    if (!accepted.ok) throw new Error(accepted.detail);
    const track = (terms: string[]) => applyConfigOps(env, { actor: 'operator', ops: terms.map((value) => (
      { kind: 'file-json-insert', file: FILE, pointer: `/assets/${ASSET}/queries/-`, value })) }, NOW);
    expect(await track(['Meadow Map'])).toMatchObject({ ok: true });
    expect(await answer(accepted.change)).toMatchObject({ ok: false, error: 'invalid_changeset', detail: expect.stringContaining('already in this list') });
    expect((await saved()).assets[ASSET]!.queries).toEqual(['Meadow Map']);
    expect(pendingSearchTerms(await saved(), ASSET)).toHaveLength(1);
  });
});

describe('the end of a tracked term', () => {
  const panel: SerpPanelConfig = { assets: { [ASSET]: { queries: ['always', { query: 'to the 12th', until: '2026-11-12' }, { query: 'to the 13th', until: '2026-11-13' }] } } };
  const bought = async (serpPanelConfig: SerpPanelConfig, options: Partial<Parameters<typeof runDataForSeoDumps>[1]> = {}) => {
    const { fetchImpl, calls } = providerFetch();
    const result = await runDataForSeoDumps(env, { nowMs: NOW, fetchImpl, login: 'login', password: 'password', serpPanelConfig, osTimeZone: 'UTC',
      scope: { asset: ASSET, families: ['serp-panel', 'keyword-ideas'] }, ...options });
    return { result, terms: [...new Set(calls.filter((call) => call.url.endsWith(SERP_PATH)).map((call) => call.task.keyword))],
      seeds: calls.filter((call) => call.url.endsWith('/keyword_ideas/live')).map((call) => call.task.keywords) };
  };

  it('drops off the tracked list the day after its end date', () => {
    const on = (today: string) => trackedQueries(panel, ASSET, today).map(({ keyword }) => keyword);
    expect(on('2026-11-12')).toEqual(['always', 'to the 12th', 'to the 13th']);
    expect(on('2026-11-13')).toEqual(['always', 'to the 13th']);
    expect(on('2026-11-14')).toEqual(['always']);
  });

  it('is not paid for once that day has passed in the workspace’s time zone', async () => {
    expect(await bought(panel)).toMatchObject({ terms: ['always', 'to the 12th', 'to the 13th'], seeds: [['always', 'to the 12th', 'to the 13th']] });
    await reset();
    expect(await bought(panel, { osTimeZone: 'Pacific/Auckland' })).toMatchObject({ terms: ['always', 'to the 13th'], seeds: [['always', 'to the 13th']] });
  });

  it('is not paid for when the sweep reaches it after midnight', async () => {
    // Each call takes a minute, and midnight falls during the second one.
    let at = Date.parse('2026-11-12T23:58:30.000Z');
    const provider = providerFetch();
    const late = await bought({ assets: { [ASSET]: { queries: [{ query: 'first', until: '2026-11-12' }, { query: 'second', until: '2026-11-12' }, 'third'] } } }, {
      nowMs: at, requestClock: () => at, scope: { asset: ASSET, families: ['serp-panel'] },
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await provider.fetchImpl(input, init);
        at += 60_000;
        return response;
      }) as typeof fetch });
    expect(provider.calls.filter((call) => call.url.endsWith(SERP_PATH)).map((call) => call.task.keyword)).toEqual(['first', 'first', 'third', 'third']);
    // The money set aside for the terms that were not bought is given back.
    expect(late.result).toMatchObject({ failed: 0, costUsd: 0.016 });
    expect(await pgCount(`SELECT count(*) AS n FROM noticeos.dataforseo_request_charges WHERE provider_cost_usd IS NULL`)).toBe(0);
  });

  it('is not paid for again the same day, when the day ended after an answer that could not be used', async () => {
    const ending: SerpPanelConfig = { assets: { [ASSET]: { queries: ['always', { query: 'to the 12th', until: '2026-11-12' }] } } };
    let calls = 0;
    const sweep = async (at: string) => {
      const before = calls;
      const nowMs = Date.parse(at);
      const result = await runDataForSeoDumps(env, { nowMs, requestClock: () => nowMs, login: 'login', password: 'password', serpPanelConfig: ending,
        osTimeZone: 'Pacific/Auckland', scheduledAssets: new Map([[ASSET, ['serp-panel', 'keyword-ideas']]]),
        fetchImpl: (async (input: RequestInfo | URL) => {
          if (!String(input).endsWith('/live') && !String(input).endsWith(SERP_PATH)) return providerFetch().fetchImpl(input);
          calls += 1;
          return Response.json({ status_code: 20000, cost: 0.02, tasks: [{ status_code: 20000, cost: 0.02, result: ['unusable'] }] });
        }) as typeof fetch });
      return { result, bought: calls - before };
    };
    // 11 at night on the 12th in Auckland: two terms on two devices, and one request for ideas.
    expect(await sweep('2026-11-12T10:00:00.000Z')).toMatchObject({ bought: 5, result: { attempted: 2, failed: 2 } });
    // An hour into the 13th there, and still the same report date.
    expect(await sweep('2026-11-12T12:00:00.000Z')).toMatchObject({ bought: 0, result: { attempted: 0, costUsd: 0 } });
  });

  it('ends the panel itself when its last term ends, with no request and no failed report', async () => {
    const ended: SerpPanelConfig = { assets: { [ASSET]: { queries: [{ query: 'to the 11th', until: '2026-11-11' }] } } };
    expect(dataForSeoFamiliesFor(ASSET, '2026-11-11', ended)).toEqual(expect.arrayContaining(['serp-panel', 'keyword-ideas']));
    const families = dataForSeoFamiliesFor(ASSET, '2026-11-12', ended);
    expect(families).not.toContain('serp-panel');
    expect(families).not.toContain('keyword-ideas');
    expect(await bought(ended)).toMatchObject({ terms: [], seeds: [], result: { attempted: 0, failed: 0, costUsd: 0 } });
  });

  it('refuses a panel whose end date cannot be read, rather than guess', async () => {
    const unreadable = { assets: { [ASSET]: { queries: ['always', { query: 'someday', until: 'December' }] } } };
    const { result, terms } = await bought(unreadable, { scope: { asset: ASSET, families: ['serp-panel'] } });
    expect(terms).toEqual([]);
    expect(result.outcomes).toMatchObject([{ status: 'error', errorCode: 'config_invalid', costUsd: 0 }]);
  });
});
