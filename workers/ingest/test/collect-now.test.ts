// Start collecting runs the scheduled step, not a second collector.
//
// The connect panel's one press collects the confirmed sites at once. These
// tests hold it to the promise written in `scripts/scheduled-jobs.mts`
// (`collectNow`): the step runs through dispatch's own lane calls, on the
// stored config, inside the lane's own membership rule, lease and budget gate,
// and refuses — before any provider call — while its job is paused.
//
// And the listing half (`discoverSites`): one free read, nothing stored, every
// site the account holds listed, unverified ones included.

import { env } from 'cloudflare:test';
import { siteHost } from '@noticeos/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import constantsJson from './fixture-config/constants.json';
import integrationsJson from './fixture-config/integrations.json';
import { bingSiteMapping, getBingVerifiedSites } from '../src/bing-client.js';
import { forgetConfigCache, seedConfigDocuments } from '../src/config-store.js';
import { DATAFORSEO_DUMPS_CRON } from '../src/crons.js';
import { manualRunOutcome, runCollectNow, runCron } from '../src/dispatch.js';
import { handleSignalCollect } from '../src/routes/signal-collect.js';
import { cronRunSuccessValue, latestJobRuns } from '../src/job-runs.js';
import { bingSites, discoverSites } from '../src/site-discovery.js';
import { jobRunName, collectNowStep } from '../../../scripts/scheduled-jobs.mts';
import { OPERATOR_TOKEN } from './fixtures.js';
import { ARCHIVE_RUNS, call, emptyTables, pgCount, reset, storeArchiveRun, storedCount, storedHealthStates } from './helpers.js';
import { throughQueue } from './dataforseo-dumps-fixture';
import { runDataForSeoDumps } from './panel-asked-live';

const NOW = Date.parse('2026-09-23T15:00:00.000Z');
const MAPPED = 'https://www.meadow.example/';

/** A Bing that lists every seeded property (and one it never verified) and
 * answers a day of traffic for whatever site it is asked about. */
function bing(): { fetchImpl: typeof fetch; asked: string[]; calls: string[] } {
  const asked: string[] = [];
  const calls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    calls.push(url.pathname);
    if (url.pathname.endsWith('/GetUserSites')) {
      return Response.json({ d: [
        { Url: 'https://meadow.example/', IsVerified: true },
        { Url: 'https://northwind.example/', IsVerified: true },
        { Url: 'https://unverified.example/', IsVerified: false },
      ] });
    }
    asked.push(url.searchParams.get('siteUrl') ?? '');
    return Response.json({ d: [{ Date: '2026-09-22', Clicks: 12, Impressions: 340 }] });
  }) as typeof fetch;
  return { fetchImpl, asked, calls };
}

/** A DataForSEO that answers every family with one row at a known price. */
function dataForSeo(): { fetchImpl: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    return Response.json({
      status_code: 20000, status_message: 'Ok.', cost: 0.011,
      tasks: [{ status_code: 20000, status_message: 'Ok.', cost: 0.011, result: [{ items_count: 1, items: [{ ok: true }] }] }],
    });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

/** The stored documents a Save on the Sources tab would leave: meadow.example's
 * Bing site mapped, and — optionally — a paused job. */
async function seed({ paused = null as string | null, dataCapUsd }: { paused?: string | null; dataCapUsd?: number } = {}) {
  const integrations = structuredClone(integrationsJson) as unknown as {
    assets: Record<string, Record<string, Record<string, unknown>>>;
  };
  integrations.assets['meadow.example']!['bing-webmaster']!.siteUrl = MAPPED;
  const constants: Record<string, unknown> = dataCapUsd === undefined
    ? structuredClone(constantsJson) : { monthly_caps: { data_usd: dataCapUsd } };
  if (paused) constants.schedules = { [paused]: { enabled: false, cron: '30 2 * * *' } };
  const seeded = await seedConfigDocuments(env, {
    documents: {
      'config/integrations.json': integrations as unknown as Record<string, unknown>,
      'config/constants.json': constants,
    },
    actor: 'config:seed',
  }, NOW);
  expect(seeded.ok, JSON.stringify(seeded)).toBe(true);
}

describe('collect now runs the job step for the confirmed assets', () => {
  beforeEach(async () => {
    await reset();
    await emptyTables(['config_documents']);
    forgetConfigCache();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('collects Bing for the named asset only, asking for the asset its stored mapping names', async () => {
    await seed();
    const provider = bing();
    const result = await runCollectNow(env, { provider: 'bing-webmaster', assets: ['meadow.example'] }, { fetchImpl: provider.fetchImpl, nowMs: NOW });

    expect(result).toMatchObject({ ok: true, provider: 'bing-webmaster', job: 'pull', sites: [{ asset: 'meadow.example', outcome: 'collected', code: null }] });
    expect(provider.asked).toEqual([MAPPED]);
    expect(await storedCount(`SELECT count(*)::int AS n FROM noticeos.signal_runs WHERE integration = 'bing-webmaster' AND status = 'success'`)).toBe(1);
    expect(await storedCount(`SELECT count(*)::int AS n FROM noticeos.signal_runs WHERE asset_id = 'northwind.example'`)).toBe(0);
    // …and the monitoring result the connection model reads Working from.
    expect((await storedHealthStates()).filter((row) => row.provider === 'bing-webmaster' && row.asset === 'meadow.example' && row.outcome === 'success')).toHaveLength(1);
  });

  // With a cap only, the saved settings have no alert rules.
  it.each([undefined, 25])('refuses before any provider call while the job is paused on its schedule (saved cap: %s)', async (dataCapUsd) => {
    await seed({ paused: 'pull', dataCapUsd });
    const provider = bing();
    const result = await runCollectNow(env, { provider: 'bing-webmaster', assets: ['meadow.example'] }, { fetchImpl: provider.fetchImpl, nowMs: NOW });
    expect(result).toEqual({ ok: false, provider: 'bing-webmaster', error: 'paused', job: 'pull' });
    expect(provider.calls).toEqual([]);
    expect(await storedCount(`SELECT count(*)::int AS n FROM noticeos.signal_runs`)).toBe(0);
  });

  it('refuses a provider no job step collects, and a press that names no asset', async () => {
    expect(await runCollectNow(env, { provider: 'calendar', assets: ['meadow.example'] })).toEqual({ ok: false, provider: 'calendar', error: 'not-supported' });
    expect(await runCollectNow(env, { provider: 'bing-webmaster', assets: [] })).toEqual({ ok: false, provider: 'bing-webmaster', error: 'no-sites', job: 'pull' });
  });

  it('collects one asset of DataForSEO through the weekly lane, and never one the lane would not collect', async () => {
    const provider = dataForSeo();
    const result = await runCollectNow(env, { provider: 'dataforseo', assets: ['northwind.example', 'ferns.example'] }, { fetchImpl: provider.fetchImpl, nowMs: NOW });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.job).toBe('dataforseo');
    // ferns.example is pre-launch: outside the collector's own membership rule.
    expect(result.sites.map((site) => site.asset)).toEqual(['northwind.example']);
    expect(result.sites[0]).toMatchObject({ outcome: 'collected', code: null });
    expect(result.sites[0]!.reports).toBeGreaterThan(0);
    expect(result.sites[0]!.costUsd).toBeGreaterThan(0);
    expect(await pgCount(`SELECT count(*) AS n FROM ${ARCHIVE_RUNS} WHERE integration = 'dataforseo' AND asset = 'ferns.example'`)).toBe(0);
    const onlyPreLaunch = await runCollectNow(env, { provider: 'dataforseo', assets: ['ferns.example'] }, { fetchImpl: provider.fetchImpl, nowMs: NOW });
    expect(onlyPreLaunch).toEqual({ ok: false, provider: 'dataforseo', error: 'no-sites', job: 'dataforseo' });
  });

  it('collects only the named family for the named asset, even when it is not due', async () => {
    const provider = dataForSeo();
    const result = await runCollectNow(env, { provider: 'dataforseo', assets: ['northwind.example'], families: ['serp-panel'] }, { fetchImpl: provider.fetchImpl, nowMs: NOW });
    expect(result).toMatchObject({ ok: true, job: 'dataforseo', sites: [{ asset: 'northwind.example', outcome: 'collected', code: null, reports: 1 }] });
    expect(provider.calls.length).toBeGreaterThan(0);
    expect(provider.calls.every((url) => url.endsWith('/serp/google/organic/live/advanced'))).toBe(true);
    expect(await pgCount(`SELECT count(*) AS n FROM ${ARCHIVE_RUNS} WHERE integration = 'dataforseo' AND report <> 'serp-panel'`)).toBe(0);
    expect(await pgCount(`SELECT count(*) AS n FROM ${ARCHIVE_RUNS} WHERE integration = 'dataforseo' AND report = 'serp-panel' AND asset = 'northwind.example'`)).toBe(1);
  });

  it('buys nothing for a named-family press the monthly cap cannot hold, and records no failure', async () => {
    // $24.80 of the $25 cap spent this month: the panel's $0.25 reserve would cross it.
    await storeArchiveRun({
      id: 'spent', asset: 'northwind.example', integration: 'dataforseo', report: 'ranked-keywords',
      report_date: '2026-09-21', finished_at: '2026-09-21T12:46:00.000Z', provider_cost_usd: 24.8,
    });
    const provider = dataForSeo();
    const result = await runCollectNow(env, { provider: 'dataforseo', assets: ['northwind.example'], families: ['serp-panel'] }, { fetchImpl: provider.fetchImpl, nowMs: NOW });
    expect(result).toEqual({ ok: false, provider: 'dataforseo', error: 'over-cap', job: 'dataforseo' });
    expect(provider.calls).toEqual([]);
    expect(await pgCount(`SELECT count(*) AS n FROM ${ARCHIVE_RUNS} WHERE integration = 'dataforseo'`)).toBe(1);
    expect(await storedCount(`SELECT count(*)::int AS n FROM noticeos.job_runs`)).toBe(0);
  });

  it('enforces the saved monthly cap without the flag defaults in the scheduled lane and both manual paths', async () => {
    await seed({ dataCapUsd: 1 });
    await storeArchiveRun({ id: 'spent-under-old-cap', asset: 'northwind.example', integration: 'dataforseo', report: 'ranked-keywords',
      report_date: '2026-09-21', finished_at: '2026-09-21T12:46:00.000Z', provider_cost_usd: 0.999 });
    const provider = dataForSeo();
    vi.spyOn(globalThis, 'fetch').mockImplementation(throughQueue(provider.fetchImpl));
    const options = { fetchImpl: provider.fetchImpl, nowMs: NOW };
    const request = { asset: 'northwind.example', families: ['backlinks-summary'] };
    const press = () => runCollectNow(env, { provider: 'dataforseo', assets: [request.asset], families: request.families }, options);
    const collect = () => handleSignalCollect(new Request('https://fixture.example.test/api/signal-collect', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${OPERATOR_TOKEN}` }, body: JSON.stringify(request),
    }), env, options);
    expect(await press()).toMatchObject({ ok: false, error: 'over-cap' });
    expect(await (await collect()).json()).toMatchObject({ outcomes: [{ errorCode: 'budget_exhausted' }] });
    vi.setSystemTime(NOW);
    try { await runCron(DATAFORSEO_DUMPS_CRON, env); }
    finally { vi.useRealTimers(); }
    expect(provider.calls).toEqual([]);
    expect(await pgCount(`SELECT count(*) AS n FROM ${ARCHIVE_RUNS} WHERE integration = 'dataforseo' AND error_code = 'budget_exhausted'`)).toBeGreaterThan(1);

    await emptyTables(['config_documents']);
    forgetConfigCache();
    expect(await press()).toMatchObject({ ok: true, sites: [{ outcome: 'collected' }] });
    expect(await (await collect()).json()).toMatchObject({ unchanged: 1, failed: 0 });
    vi.setSystemTime(NOW);
    try { await runCron(DATAFORSEO_DUMPS_CRON, env); }
    finally { vi.useRealTimers(); }
    expect(provider.calls.length).toBeGreaterThan(2);
  });

  it('refuses families another provider does not have, a family DataForSEO does not collect, and an asset without the family', async () => {
    const provider = dataForSeo();
    const press = (input: { provider: string; assets: string[]; families?: string[] }) => runCollectNow(env, input, { fetchImpl: provider.fetchImpl, nowMs: NOW });
    expect(await press({ provider: 'bing-webmaster', assets: ['meadow.example'], families: ['serp-panel'] })).toEqual({ ok: false, provider: 'bing-webmaster', error: 'not-supported', job: 'pull' });
    expect(await press({ provider: 'dataforseo', assets: ['northwind.example'], families: ['gsc-query'] })).toEqual({ ok: false, provider: 'dataforseo', error: 'not-supported', job: 'dataforseo' });
    expect(await press({ provider: 'dataforseo', assets: ['northwind.example'], families: [] })).toEqual({ ok: false, provider: 'dataforseo', error: 'not-supported', job: 'dataforseo' });
    // A stored panel that tracks nothing for this site: it has no SERP panel to collect.
    const seeded = await seedConfigDocuments(env, { documents: { 'config/serp-panel.json': { assets: {} } }, actor: 'config:seed' }, NOW);
    expect(seeded.ok, JSON.stringify(seeded)).toBe(true);
    forgetConfigCache();
    expect(await press({ provider: 'dataforseo', assets: ['northwind.example'], families: ['serp-panel'] })).toEqual({ ok: false, provider: 'dataforseo', error: 'no-sites', job: 'dataforseo' });
    expect(provider.calls).toEqual([]);
  });

  // In its job's run history: the press is one firing of the job's step,
  // recorded marked manual, read back through the door the Workflows page
  // reads (GET /api/job-runs?trigger=manual) — and left out of the scheduled
  // read, so cron health cannot be moved by a press.
  it('records the press once in its job\'s run history, marked manual, and nowhere a scheduled firing is read', async () => {
    await seed();
    const provider = bing();
    const result = await runCollectNow(env, { provider: 'bing-webmaster', assets: ['meadow.example'] }, { fetchImpl: provider.fetchImpl, nowMs: NOW });
    expect(result.ok).toBe(true);

    const job = jobRunName(collectNowStep('bing-webmaster')!.job);
    const response = await call(new Request('https://ingest.local/api/job-runs?trigger=manual', { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } }));
    expect(response.status).toBe(200);
    const { runs } = await response.json() as { runs: { job: string; startedAt: string; finishedAt: string; outcome: string }[] };
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ job, startedAt: new Date(NOW).toISOString(), outcome: 'ran' });
    expect(Date.parse(runs[0]!.finishedAt)).toBeGreaterThanOrEqual(NOW);
    expect(await storedCount(`SELECT count(*)::int AS n FROM noticeos.job_runs WHERE detail = 'trigger:manual'`)).toBe(1);
    // The scheduled read never sees it: no lane's last run, no cron verdict.
    expect(await latestJobRuns(env)).toEqual([]);
    expect(cronRunSuccessValue(await latestJobRuns(env), NOW)).toBeNull();
    // The door answers the operator only, and only this one read.
    expect((await call(new Request('https://ingest.local/api/job-runs?trigger=manual'))).status).toBe(401);
    expect((await call(new Request('https://ingest.local/api/job-runs', { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } }))).status).toBe(400);
  });

  it('records nothing for a press that ran nothing', async () => {
    await seed({ paused: 'pull' });
    const provider = bing();
    await runCollectNow(env, { provider: 'bing-webmaster', assets: ['meadow.example'] }, { fetchImpl: provider.fetchImpl, nowMs: NOW });
    expect(await storedCount(`SELECT count(*)::int AS n FROM noticeos.job_runs`)).toBe(0);
  });

  it('reads a press as ran, failed or skipped in the runner\'s own words', () => {
    expect(manualRunOutcome([{ asset: 'a', outcome: 'failed', code: 'x' }, { asset: 'b', outcome: 'collected', code: null }])).toBe('ran');
    expect(manualRunOutcome([{ asset: 'a', outcome: 'failed', code: 'x' }, { asset: 'b', outcome: 'skipped', code: null }])).toBe('failed');
    expect(manualRunOutcome([{ asset: 'a', outcome: 'unmeasured', code: null }])).toBe('skipped');
  });

  it('buys nothing while another DataForSEO run holds the lane', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const holding = new Promise<void>((resolve) => { started = resolve; });
    const slow = dataForSeo();
    const weekly = runDataForSeoDumps(env, {
      nowMs: NOW,
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => { started(); await gate; return slow.fetchImpl(input, init); }) as typeof fetch,
    });
    await holding;
    const press = dataForSeo();
    const result = await runCollectNow(env, { provider: 'dataforseo', assets: ['northwind.example'] }, { fetchImpl: press.fetchImpl, nowMs: NOW });
    expect(result).toEqual({ ok: false, provider: 'dataforseo', error: 'in-flight', job: 'dataforseo' });
    expect(press.calls).toEqual([]);
    release();
    await weekly;
  });
});

describe('discoverSites lists what the connected account holds', () => {
  beforeEach(async () => {
    await reset();
    forgetConfigCache();
  });

  it('lists every Bing site, the unverified one included and marked not ready, with the mapping it writes', async () => {
    const provider = bing();
    const found = await discoverSites(env, 'bing-webmaster', { fetchImpl: provider.fetchImpl, nowMs: NOW });
    expect(found).toMatchObject({ ok: true, kind: 'account', checkedAt: new Date(NOW).toISOString() });
    if (!found.ok) return;
    expect(found.sites).toEqual([
      { lane: 'bing-webmaster', ref: 'https://meadow.example/', label: 'https://meadow.example/', host: 'meadow.example', mapping: { siteUrl: 'https://meadow.example/' }, ready: true },
      { lane: 'bing-webmaster', ref: 'https://northwind.example/', label: 'https://northwind.example/', host: 'northwind.example', mapping: { siteUrl: 'https://northwind.example/' }, ready: true },
      { lane: 'bing-webmaster', ref: 'https://unverified.example/', label: 'https://unverified.example/', host: 'unverified.example', mapping: { siteUrl: 'https://unverified.example/' }, ready: false },
    ]);
    // A listing is not evidence: nothing about the credential or health moved.
    expect(await storedHealthStates()).toEqual([]);
  });

  it("says Bing rejected the key rather than listing nothing", async () => {
    const refusing = (async () => Response.json({ ErrorCode: 3, Message: 'InvalidApiKey' }, { status: 401 })) as typeof fetch;
    expect(await discoverSites(env, 'bing-webmaster', { fetchImpl: refusing, nowMs: NOW }))
      .toEqual({ ok: false, provider: 'bing-webmaster', checkedAt: new Date(NOW).toISOString(), reason: 'refused' });
  });

  it('lists the assets the DataForSEO weekly lane covers, by its own membership rule', async () => {
    const found = await discoverSites(env, 'dataforseo', { nowMs: NOW });
    expect(found.ok).toBe(true);
    if (!found.ok) return;
    expect(found.kind).toBe('portfolio');
    const assets = found.sites.map((site) => site.asset);
    expect(assets).toContain('northwind.example');
    expect(assets).not.toContain('ferns.example');
    expect(assets).not.toContain('root-os');
  });

  it('answers not-supported for a provider this panel cannot list yet', async () => {
    expect(await discoverSites(env, 'calendar', { nowMs: NOW })).toMatchObject({ ok: false, reason: 'not-supported' });
  });

  it('matches a www. Bing site and a Search Console domain property to the bare stored asset', async () => {
    const stored = 'example.com';
    const listsWww = (async () => Response.json({ d: [{ Url: 'https://www.example.com/', IsVerified: true }] })) as typeof fetch;

    // The connect panel ticks a listed site whose host equals the stored site's.
    const found = await discoverSites(env, 'bing-webmaster', { fetchImpl: listsWww, nowMs: NOW });
    expect(found.ok).toBe(true);
    if (!found.ok) return;
    expect(found.sites.map((site) => site.host)).toEqual([siteHost(stored)]);
    // The Bing collector asks for the www. site the account holds.
    expect(bingSiteMapping(stored, stored, await getBingVerifiedSites('bing-key', listsWww))).toEqual({
      value: 'https://www.example.com/', source: 'domain-match',
    });
    // Google lists a domain property with this host (`discoverGoogleSites`).
    expect(siteHost('sc-domain:example.com')).toBe(siteHost(stored));
    expect(siteHost(stored)).toBe('example.com');
    expect(bingSites(['https://northwind.example/', 'https://northwind.example/'])).toHaveLength(1);
  });
});
