import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { dates, MEDIAVINE_REPORTING_CLOCK, type Period } from '@noticeos/mediavine';
import { MEDIAVINE_REVENUE_SOURCE } from '@noticeos/contract/revenue-sources';
import { discoverMediavineSites, withMediavineLease } from '../src/mediavine-connection.js';
import { disconnectMediavine, mediavineStatus, persistReport, putMediavineCredential, runMediavine, saveMediavineSettings, syncMediavine, UNPUBLISHED_RETRY_MS } from '../src/mediavine.js';
import { connectCredential } from '../src/credential-connect.js';
import { discoverSites } from '../src/site-discovery.js';
import { runCollectNow } from '../src/dispatch.js';
import { connectionState, mediavineSyncOn } from '@noticeos/contract';
import { credentialSummary, putCredential, resolveCredential, saveMediavineSession, rotateCredentialKeys } from '../src/credentials.js';
import { probeCredential } from '../src/credential-probes.js';
import { applyConfigOps, forgetConfigCache, getConfigDocument, seedConfigDocuments } from '../src/config-store.js';
import { archiveAsset, bookEntry, call, credentialVerdict, reset, emptyTables, storedCount, storedCredential, storedHealthStates } from './helpers.js';
import { OPERATOR_TOKEN } from './fixtures.js';
import { runNotifier } from '../src/notifier.js';
import { readIntegrationHealth } from '../src/integration-health-read.js';
import { healthConnection, observeIntegration } from '../src/integration-health-context.js';

const NOW = Date.parse('2026-09-09T13:10:00Z');
const ASSET = 'meadow.example';
const SITE = { id: 'synthetic-site', title: 'Test publisher', domain: 'example.test' };
const SECRET = 'synthetic-private-password';
const reportPeriod = (value: string) => `${value.slice(6)}-${value.slice(0, 2)}-${value.slice(3, 5)}`;
function transport(options: { sites?: readonly typeof SITE[]; revenue?: number | null; revenueOn?: (date: string) => number | null; status?: number; retryAfter?: string } = {}) {
  const sites = options.sites ?? [SITE];
  return vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, string | null> };
    if (body.query.includes('unidashSignIn')) return Response.json({ data: { unidashSignIn: { accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh', expiresIn: 3600, twoFactorRequired: false } } });
    if (body.query.includes('unidashRefreshToken')) return Response.json({ data: { unidashRefreshToken: { accessToken: 'rotated-access', refreshToken: 'rotated-refresh', expiresIn: 3600 } } });
    if (body.query.includes('NoticeOSDailyRevenue')) {
      if (options.status) return new Response('', { status: options.status, headers: options.retryAfter ? { 'retry-after': options.retryAfter } : undefined });
      const date = reportPeriod(body.variables.date!);
      const earnings = options.revenueOn ? options.revenueOn(date) : options.revenue === undefined ? 1.25 : options.revenue;
      return Response.json({ data: { sitesForUser: { edges: sites.map(node => ({ node: { ...node, daily: { earnings } } })),
        pageInfo: { hasNextPage: false } } } });
    }
    if (body.query.includes('sitesForUser')) {
      const edges = sites.map(node => ({ node }));
      return Response.json({ data: { sitesForUser: { edges, pageInfo: { hasNextPage: false, endCursor: null } } } });
    }
    if (options.status) return new Response('', { status: options.status, headers: options.retryAfter ? { 'retry-after': options.retryAfter } : undefined });
    const reportSite = sites.find(site => site.id === body.variables.siteId);
    if (!reportSite) return new Response('', { status: 403 });
    const period: Period = { start: reportPeriod(body.variables.startDate!), end: reportPeriod(body.variables.endDate!) };
    const days = dates(period);
    const value = options.revenue === undefined ? 1.25 : options.revenue;
    const on = options.revenueOn ?? (() => value);
    const earnings = days.map(date => ({ date: date.replaceAll('-', '/'), revenue: on(date) }));
    return Response.json({ data: { internalSite: reportSite, metricsSummary: { summary: { earnings: earnings.reduce((sum, day) => sum + (day.revenue ?? 0), 0) + 0.02 } }, earningsReport: { earnings } } });
  });
}
async function connect() {
  expect((await putMediavineCredential(env, { provider: 'mediavine', fields: { MEDIAVINE_USER: 'fake@example.test', MEDIAVINE_PASSWORD: SECRET } })).ok).toBe(true);
  const fetchImpl = transport();
  expect((await discoverMediavineSites(env, { fetchImpl, nowMs: NOW })).ok).toBe(true);
  const saved = await saveMediavineSettings(env, { asset: ASSET, siteId: SITE.id, enabled: true });
  if (!saved.ok) throw new Error(saved.message);
  return fetchImpl;
}
/** The site's ad-revenue cell, read fresh from the store. */
async function adRevenueCell(asset = ASSET) {
  forgetConfigCache(env.STORE);
  const body = (await getConfigDocument(env, 'config/integrations.json')).body as { assets: Record<string, Record<string, Record<string, unknown>>> };
  return body.assets[asset]!['ad-network']!;
}
/** The Ad revenue row's Not using, as it writes it: the reason and the
 * posture in one changeset (`declineOps`, apps/tower/shared/lane-decline.ts). */
async function declineAdRevenue(asset = ASSET, reason = 'REASON: Replaced by another tool') {
  const cell = await adRevenueCell(asset);
  const op = (field: string, value: string) => ({ kind: 'file-json-set' as const, file: 'config/integrations.json',
    pointer: `/assets/${asset}/ad-network/${field}`, value,
    ...(cell[field] === undefined ? { expectAbsent: true as const } : { expect: cell[field] as string }) });
  const result = await applyConfigOps(env, { actor: 'operator', ops: [op('note', reason), op('status', 'skipped')] });
  expect(result.ok, JSON.stringify(result)).toBe(true);
}
/** Every ad-network cell the store holds as `skipped`, and its note. */
async function skippedAdRevenue() {
  forgetConfigCache(env.STORE);
  const body = (await getConfigDocument(env, 'config/integrations.json')).body as { assets: Record<string, Record<string, { status?: string; note?: string }>> };
  return Object.entries(body.assets).flatMap(([asset, lanes]) =>
    lanes['ad-network']?.status === 'skipped' ? [{ asset, note: lanes['ad-network'].note ?? '' }] : []);
}
async function count(table: 'revenue_observations' | 'mediavine_runs') {
  return storedCount(`SELECT count(*)::int AS n FROM noticeos.${table}`);
}
/** The site's revenue as every financial page reads it: its sum in exact cents, and its rows. */
async function total() {
  const [row] = await env.STORE.read((tx) => tx.query<{ amount: bigint | null; rows: number }>(
    `SELECT SUM(amount_minor)::bigint AS amount, count(*)::int AS rows FROM noticeos.financial_ledger WHERE asset_id = $1 AND kind = 'revenue'`, [ASSET]));
  return { amount: row?.amount === null || row?.amount === undefined ? null : Number(row.amount), rows: row?.rows ?? 0 };
}
/** The site's retry state, as the store keeps it. */
async function retryState() {
  return (await env.STORE.read((tx) => tx.query('SELECT * FROM noticeos.mediavine_state WHERE asset_id = $1', [ASSET])))[0] ?? null;
}
/** The site's first ledger entry's amount, in cents. */
async function firstEntryMinor() {
  const [row] = await env.STORE.read((tx) => tx.query<{ amount_minor: bigint }>(
    'SELECT amount_minor FROM noticeos.ledger_entries ORDER BY entry_id LIMIT 1'));
  return row === undefined ? null : Number(row.amount_minor);
}
beforeEach(async () => {
  await reset();
  await emptyTables(['config_changes']);
  await emptyTables(['config_documents']);
});
afterEach(() => vi.restoreAllMocks());
describe('Mediavine encrypted connection and controls', () => {
  it('saves the forecast calendar without making provider requests or clearing sync limits', async () => {
    const fetchImpl = await connect();
    await syncMediavine(env, { asset: ASSET }, { fetchImpl, nowMs: NOW });
    const before = await retryState();
    const calls = fetchImpl.mock.calls.length;
    const result = await saveMediavineSettings(env, { asset: ASSET, siteId: SITE.id, enabled: true, holidayCalendar: 'US' });
    expect(result).toMatchObject({ ok: true, value: { holidayCalendar: 'US', enabled: true } });
    expect(fetchImpl).toHaveBeenCalledTimes(calls);
    expect(await retryState()).toEqual(before);
  });
  it('discovers assets through the default native fetch and an isolated outbound service', async () => {
    const response = await (env as typeof env & { NATIVE_MEDIAVINE: Fetcher }).NATIVE_MEDIAVINE.fetch('https://test.invalid/');
    expect(await response.json()).toEqual([SITE]);
    expect(response.status).toBe(200);
  });
  it('authenticates and imports using request options accepted by the native Worker runtime', async () => {
    await putMediavineCredential(env, { provider: 'mediavine', fields: { MEDIAVINE_USER: 'fake@example.test', MEDIAVINE_PASSWORD: SECRET } });
    const source = transport();
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      // Exercise workerd's native request validation before the synthetic response.
      // A plain fetch mock misses unsupported options such as redirect: 'error'.
      new Request(url, init);
      return source(url, init);
    });
    expect((await discoverMediavineSites(env, { fetchImpl, nowMs: NOW })).ok).toBe(true);
    expect((await saveMediavineSettings(env, { asset: ASSET, siteId: SITE.id, enabled: true })).ok).toBe(true);
    expect((await syncMediavine(env, { asset: ASSET }, { fetchImpl, nowMs: NOW })).ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(await count('revenue_observations')).toBe(8);
  });
  it('files each day in the revenue ledger under Mediavine Journey, naming the asset and the run, on the collector\'s clock', async () => {
    const fetchImpl = await connect();
    expect((await syncMediavine(env, { asset: ASSET }, { fetchImpl, nowMs: NOW })).ok).toBe(true);
    const filed = await env.STORE.read((tx) => tx.query<{ source: string; account_ref: string; run_ref: string; currency: string; item_ref: string | null }>(
      'SELECT DISTINCT source, account_ref, run_ref, currency, item_ref FROM noticeos.revenue_observations WHERE asset_id = $1', [ASSET]));
    const runs = await env.STORE.read((tx) => tx.query<{ run_id: string }>(
      "SELECT run_id FROM noticeos.mediavine_runs WHERE asset_id = $1 AND outcome = 'success'", [ASSET]));
    expect(filed).toEqual([{ source: MEDIAVINE_REVENUE_SOURCE, account_ref: SITE.id, run_ref: runs[0]!.run_id, currency: 'USD', item_ref: null }]);
    // The vocabulary row every reader takes the reporting day from is the
    // clock this collector schedules by.
    const [row] = await env.STORE.read((tx) => tx.query<{ provider: string; family: string; time_zone: string; ready_after_minute: number }>(
      'SELECT provider, family, time_zone, ready_after_minute FROM noticeos_ref.revenue_sources WHERE source = $1', [MEDIAVINE_REVENUE_SOURCE]));
    expect(row).toEqual({ provider: 'mediavine', family: 'ads', time_zone: MEDIAVINE_REPORTING_CLOCK.timeZone,
      ready_after_minute: MEDIAVINE_REPORTING_CLOCK.readyAfterMinute });
  });
  it('key rotation cannot overwrite a concurrently refreshed session', async () => {
    await connect();
    const next = { ...env, CREDENTIALS_KEY_PREVIOUS: env.CREDENTIALS_KEY,
      CREDENTIALS_KEY: btoa('0123456789abcdef0123456789abcdef') };
    const original = crypto.subtle.encrypt.bind(crypto.subtle);
    let interrupted = false;
    const spy = vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (algorithm, key, data) => {
      if (!interrupted) {
        interrupted = true;
        await saveMediavineSession(next, JSON.stringify({ accessToken: 'new-access', refreshToken: 'new-refresh', expiresAt: NOW + 3_600_000 }));
      }
      return original(algorithm, key, data);
    });
    try {
      const rotated = await rotateCredentialKeys(next);
      expect(rotated.contended).toContain('mediavine');
      expect((await resolveCredential(next, 'mediavine')).fields.MEDIAVINE_SESSION).toContain('new-refresh');
    } finally { spy.mockRestore(); }
  });
  it('does not restamp cached or busy probes and throttles failed probes', async () => {
    await connect(); const fetchImpl = transport();
    const cached = await probeCredential(env, 'mediavine', { fetchImpl, nowMs: NOW + 500 });
    expect(cached.checkedAt).toBe(new Date(NOW).toISOString());
    await withMediavineLease(env, async () => {
      expect((await probeCredential(env, 'mediavine', { fetchImpl, nowMs: NOW + 500 })).ok).toBe(false);
    }, { nowMs: NOW });
    expect(await credentialVerdict('mediavine')).toEqual({ lastError: null, lastOkAt: new Date(NOW).toISOString() });
    const refused = vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 503 }));
    await discoverMediavineSites(env, { fetchImpl: refused, nowMs: NOW + 3_600_000 });
    await discoverMediavineSites(env, { fetchImpl: refused, nowMs: NOW + 3_600_001 });
    expect(refused).toHaveBeenCalledTimes(1);
  });
  it('sees a pause from another isolate despite a warm configuration cache', async () => {
    await connect();
    const config = await getConfigDocument(env, 'config/integrations.json');
    // A pause is the site's Not using.
    const changed = structuredClone(config.body) as { assets: Record<string, Record<string, { status: string }>> };
    changed.assets[ASSET]!['ad-network']!.status = 'skipped';
    await env.STORE.write((tx) => tx.execute("UPDATE noticeos.config_documents SET body = $1::json WHERE document_key = 'integrations'", [JSON.stringify(changed)]));
    const fetchImpl = transport(); await runMediavine(env, { fetchImpl, nowMs: NOW });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('checks pause again after token refresh, before requesting the report', async () => {
    await connect();
    const source = transport();
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      const response = await source(url, init);
      const config = await getConfigDocument(env, 'config/integrations.json');
      const changed = structuredClone(config.body) as { assets: Record<string, Record<string, { status: string }>> };
      changed.assets[ASSET]!['ad-network']!.status = 'skipped';
      await env.STORE.write((tx) => tx.execute("UPDATE noticeos.config_documents SET body = $1::json WHERE document_key = 'integrations'", [JSON.stringify(changed)]));
      return response;
    });
    await runMediavine(env, { fetchImpl, nowMs: NOW + 86_400_000 });
    expect(fetchImpl).toHaveBeenCalledTimes(1); expect(await count('revenue_observations')).toBe(0);
  });
  it('stores session encrypted, reuses it across fresh clients, and caches asset discovery', async () => {
    const fetchImpl = await connect();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await discoverMediavineSites(env, { fetchImpl, nowMs: NOW + 1 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const stored = await storedCredential('mediavine');
    expect(new TextDecoder().decode(stored!.ciphertext)).not.toContain(SECRET);
    // The session is the store's own: sealed with the login, never named in the clear.
    expect(stored!.field_names).toEqual(['MEDIAVINE_USER', 'MEDIAVINE_PASSWORD']);
    expect(JSON.stringify(stored)).not.toContain('synthetic-access');
    const result = await syncMediavine(env, { asset: ASSET }, { fetchImpl, nowMs: NOW });
    expect(result.ok).toBe(true); expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(result)).not.toMatch(/synthetic-(access|refresh|private)/);
    expect((await resolveCredential(env, 'mediavine')).fields.MEDIAVINE_SESSION).toContain('synthetic-refresh');
  });
  it('allows only one provider operation at a time', async () => {
    await connect();
    const fetchImpl = transport();
    await withMediavineLease(env, async () => {
      expect((await syncMediavine(env, { asset: ASSET }, { fetchImpl, nowMs: NOW })).ok).toBe(false);
      expect((await discoverMediavineSites(env, { fetchImpl, nowMs: NOW })).ok).toBe(false);
    }, { nowMs: NOW });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('pause stops scheduled calls, preserves history, and disconnect removes credentials/session', async () => {
    await connect(); const fetchImpl = transport();
    await syncMediavine(env, { asset: ASSET }, { fetchImpl, nowMs: NOW });
    // A pause is the site's Not using, with its reason.
    await declineAdRevenue();
    fetchImpl.mockClear(); await runMediavine(env, { fetchImpl, nowMs: NOW + 86_400_000 });
    expect(fetchImpl).not.toHaveBeenCalled(); expect(await count('revenue_observations')).toBe(8);
    await disconnectMediavine(env);
    expect((await resolveCredential(env, 'mediavine')).source).toBe('none');
    expect(await count('revenue_observations')).toBe(8);
  });
  // Switching a running sync off here would record a decline nobody explained.
  // The settings door starts a sync and never writes `skipped`; stopping is
  // the row's Not using, which saves the reason with it.
  it('never switches a running sync off, and no skipped ad revenue cell is ever written without its reason', async () => {
    await connect();
    const before = await adRevenueCell();
    expect(before.status).toBe('needs-setup');
    const refused = await saveMediavineSettings(env, { asset: ASSET, siteId: SITE.id, enabled: false });
    expect(refused).toMatchObject({ ok: false, message: expect.stringMatching(/Not using/) });
    expect(await adRevenueCell()).toEqual(before);
    expect(await skippedAdRevenue()).toEqual([]);

    // The row's Not using, then a forecast-calendar save on the stopped site:
    // the posture and its reason stay exactly as the row wrote them.
    await declineAdRevenue();
    const saved = await saveMediavineSettings(env, { asset: ASSET, siteId: SITE.id, enabled: false, holidayCalendar: 'US' });
    expect(saved).toMatchObject({ ok: true, value: { enabled: false, holidayCalendar: 'US' } });
    expect(await adRevenueCell()).toMatchObject({ status: 'skipped', note: 'REASON: Replaced by another tool', revenueHolidayCalendar: 'US' });

    // Starting it again is this door's to do, and writes no decline.
    expect((await saveMediavineSettings(env, { asset: ASSET, siteId: SITE.id, enabled: true })).ok).toBe(true);
    expect((await adRevenueCell()).status).toBe('needs-setup');
    for (const cell of await skippedAdRevenue()) expect(cell.note).toMatch(/reason/i);
  });
  it('does not import Mediavine environment credentials after disconnect', async () => {
    const legacy = { ...env, MEDIAVINE_USER: 'legacy', MEDIAVINE_PASSWORD: SECRET };
    const result = await resolveCredential(legacy, 'mediavine');
    expect(result.source).toBe('none'); expect(result.fields).toEqual({});
  });
  it('refuses an asset outside the discovered account', async () => {
    await connect();
    expect((await saveMediavineSettings(env, { asset: ASSET, siteId: 'not-authorized', enabled: true })).ok).toBe(false);
  });
});
describe('daily accounting', () => {
  it('fills earlier holes on the next day that needs a reading', async () => {
    await connect();
    await syncMediavine(env, { asset: ASSET, start: '2026-09-08', end: '2026-09-08' }, { fetchImpl: transport(), nowMs: NOW });
    expect((await runMediavine(env, { fetchImpl: transport(), nowMs: NOW + 86_400_000 })).outcome).toBe('ran');
    expect(await count('revenue_observations')).toBe(9);
  });
  it('collects no revenue for an archived site and still collects the active one beside it', async () => {
    const other = { id: 'synthetic-site-2', title: 'Second publisher', domain: 'second.example.test' };
    const sites = [SITE, other];
    expect((await putMediavineCredential(env, { provider: 'mediavine', fields: { MEDIAVINE_USER: 'fake@example.test', MEDIAVINE_PASSWORD: SECRET } })).ok).toBe(true);
    expect((await discoverMediavineSites(env, { fetchImpl: transport({ sites }), nowMs: NOW })).ok).toBe(true);
    for (const [asset, siteId] of [[ASSET, SITE.id], ['northwind.example', other.id]] as const) {
      const saved = await saveMediavineSettings(env, { asset, siteId, enabled: true });
      expect(saved.ok, JSON.stringify(saved)).toBe(true);
    }
    onTestFinished(await archiveAsset(ASSET));
    expect((await runMediavine(env, { fetchImpl: transport({ sites }), nowMs: NOW })).outcome).toBe('ran');
    const collected = await env.STORE.read((tx) => tx.query<{ asset: string }>(
      'SELECT DISTINCT asset_id AS asset FROM noticeos.revenue_observations ORDER BY 1'));
    expect(collected).toEqual([{ asset: 'northwind.example' }]);
  });
  it('refuses a manual sync for an archived site before any provider request', async () => {
    await connect();
    const restore = await archiveAsset(ASSET);
    onTestFinished(restore);
    const fetchImpl = transport();
    const refused = await syncMediavine(env, { asset: ASSET }, { fetchImpl, nowMs: NOW });
    expect(refused).toMatchObject({ ok: false, message: 'This product is archived. Restore it to sync its Mediavine revenue.' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await count('revenue_observations')).toBe(0);
    await restore();
    expect((await syncMediavine(env, { asset: ASSET }, { fetchImpl, nowMs: NOW })).ok).toBe(true);
  });
  it('recognizes a payment under another source through its original estimate', async () => {
    await connect();
    const estimate = await bookEntry({ kind: 'revenue', asset: ASSET, period: '2026-09', family: 'ads', amountMinor: 1000, source: 'mediavine-journey', bookingState: 'estimated' });
    await bookEntry({ kind: 'revenue', asset: ASSET, period: '2026-09', family: 'ads', amountMinor: 1100, source: 'bank-payment', bookingState: 'reconciled', supersedesId: estimate.entryId });
    await syncMediavine(env, { asset: ASSET }, { fetchImpl: transport(), nowMs: NOW });
    expect(await total()).toEqual({ amount: 1100, rows: 1 });
  });
  it('refuses history reassignment through generic config edits before provider requests', async () => {
    await connect();
    await syncMediavine(env, { asset: ASSET }, { fetchImpl: transport(), nowMs: NOW });
    const config = await getConfigDocument(env, 'config/integrations.json');
    const changed = structuredClone(config.body) as { assets: Record<string, Record<string, { mediavineSiteId?: string; mediavineEnabled?: boolean }>> };
    delete changed.assets[ASSET]!['ad-network']!.mediavineSiteId;
    changed.assets['northwind.example']!['ad-network']!.mediavineSiteId = SITE.id;
    changed.assets['northwind.example']!['ad-network']!.mediavineEnabled = true;
    await env.STORE.write((tx) => tx.execute("UPDATE noticeos.config_documents SET body = $1::json WHERE document_key = 'integrations'", [JSON.stringify(changed)]));
    const fetchImpl = transport();
    const result = await syncMediavine(env, { asset: 'northwind.example' }, { fetchImpl, nowMs: NOW + 3_600_000 });
    expect(result.ok).toBe(false); expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('books current-month coverage once, then fetches only the next yesterday after a refresh', async () => {
    await connect(); const fetchImpl = transport();
    await runMediavine(env, { fetchImpl, nowMs: NOW });
    expect(await count('revenue_observations')).toBe(8); expect(await total()).toEqual({ amount: 1000, rows: 1 });
    expect((await runMediavine(env, { fetchImpl, nowMs: NOW + 3_600_000 })).outcome).toBe('skipped');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await runMediavine(env, { fetchImpl, nowMs: NOW + 86_400_000 });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(JSON.parse(String(fetchImpl.mock.calls[2]![1]!.body)).variables).toEqual({ date: '09/09/2026' });
    expect(await total()).toEqual({ amount: 1125, rows: 1 });
  });
  it('replays unchanged rows once and appends revisions, including a return to an older value', async () => {
    await connect();
    for (const [i, revenue] of [1.25, 1.25, 2, 1.25].entries()) {
      expect((await syncMediavine(env, { asset: ASSET, start: '2026-09-08', end: '2026-09-08' }, { fetchImpl: transport({ revenue }), nowMs: NOW + i * 3_600_000 })).ok).toBe(true);
    }
    expect(await count('revenue_observations')).toBe(3);
    expect(await total()).toEqual({ amount: 125, rows: 1 });
    expect(await count('mediavine_runs')).toBe(4);
  });
  it('retains a partial CSV until daily coverage includes every old day, without double-counting', async () => {
    await connect();
    // Booked as an import books it: the note's coverage (through 09-07) is stored as its coverage end.
    await bookEntry({ kind: 'revenue', asset: ASSET, period: '2026-09', family: 'ads', amountMinor: 900, source: 'mediavine-journey', bookingState: 'estimated', note: 'Mediavine Journey, 7/30 days — PARTIAL, covers 2026-09-01..2026-09-07' });
    await syncMediavine(env, { asset: ASSET, start: '2026-09-08', end: '2026-09-08' }, { fetchImpl: transport(), nowMs: NOW });
    expect(await total()).toEqual({ amount: 900, rows: 1 });
    await syncMediavine(env, { asset: ASSET, start: '2026-09-01', end: '2026-09-08' }, { fetchImpl: transport(), nowMs: NOW + 3_600_000 });
    expect(await total()).toEqual({ amount: 1000, rows: 1 });
    expect(await firstEntryMinor()).toBe(900);
  });
  it.each([
    'Mediavine Journey, 7/30 days — PARTIAL, covers 2026-09-01..2026-09-07',
    'Dashboard description with different wording',
  ])('uses explicit partial coverage for daily replacement regardless of note wording (%s)', async (note) => {
    await connect();
    const posted = await call(new Request('https://ingest.local/api/revenue', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${OPERATOR_TOKEN}` },
      body: JSON.stringify([{ kind: 'revenue', asset: ASSET, period: '2026-09', family: 'ads', amount: 9, source: 'mediavine-journey', booking_state: 'estimated',
        note, coverage_start: '2026-09-01', coverage_end: '2026-09-07', coverage_complete: false }]),
    }));
    expect(posted.status).toBe(200);
    expect(await storedCount("SELECT count(*)::int AS n FROM noticeos.ledger_entries WHERE coverage_end = '2026-09-07'")).toBe(1);
    await syncMediavine(env, { asset: ASSET, start: '2026-09-08', end: '2026-09-08' }, { fetchImpl: transport(), nowMs: NOW });
    expect(await total()).toEqual({ amount: 900, rows: 1 });
    await syncMediavine(env, { asset: ASSET, start: '2026-09-01', end: '2026-09-08' }, { fetchImpl: transport(), nowMs: NOW + 3_600_000 });
    expect(await total()).toEqual({ amount: 1000, rows: 1 });
  });
  it('keeps reconciled payments authoritative and includes unrelated revenue with no source', async () => {
    await connect();
    await syncMediavine(env, { asset: ASSET }, { fetchImpl: transport(), nowMs: NOW });
    const posted = await call(new Request('https://ingest.local/api/revenue', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${OPERATOR_TOKEN}` },
      body: JSON.stringify([
        { kind: 'revenue', asset: ASSET, period: '2026-09', family: 'ads', amount: 9, source: 'mediavine-journey', booking_state: 'estimated',
          external_id: 'coverage-estimate', coverage_start: '2026-09-01', coverage_end: '2026-09-07', coverage_complete: false },
        { kind: 'revenue', asset: ASSET, period: '2026-09', family: 'ads', amount: 12, source: 'bank-payment', booking_state: 'reconciled',
          external_id: 'coverage-payment', supersedes_external_id: 'mediavine-journey:coverage-estimate',
          coverage_start: '2026-09-01', coverage_end: '2026-09-30', coverage_complete: true, note: 'Payment received' },
      ]),
    }));
    expect(await posted.json()).toMatchObject({ inserted: 2, failed: 0 });
    expect(await storedCount(`SELECT count(*)::int AS n FROM noticeos.ledger_entries
      WHERE external_id = 'bank-payment:coverage-payment' AND coverage_start = '2026-09-01'
        AND coverage_end = '2026-09-30' AND coverage_complete = true AND supersedes_id IS NOT NULL`)).toBe(1);
    await bookEntry({ kind: 'revenue', asset: ASSET, period: '2026-09', family: 'affiliate', amountMinor: 99, bookingState: 'estimated' });
    expect(await total()).toEqual({ amount: 1299, rows: 2 });
  });
  it('requires full-month coverage before replacing a CSV with unknown coverage', async () => {
    await connect();
    await bookEntry({ kind: 'revenue', asset: ASSET, period: '2026-08', family: 'ads', amountMinor: 5000, source: 'mediavine', bookingState: 'estimated' });
    await syncMediavine(env, { asset: ASSET, start: '2026-08-02', end: '2026-08-31' }, { fetchImpl: transport(), nowMs: NOW });
    expect(await total()).toEqual({ amount: 5000, rows: 1 });
    await syncMediavine(env, { asset: ASSET, start: '2026-08-01', end: '2026-08-01' }, { fetchImpl: transport(), nowMs: NOW + 3_600_000 });
    expect(await total()).toEqual({ amount: 3875, rows: 1 });
  });
  it('does not overwrite saved revenue with an incomplete report', async () => {
    await connect();
    await syncMediavine(env, { asset: ASSET }, { fetchImpl: transport(), nowMs: NOW });
    const result = await syncMediavine(env, { asset: ASSET, start: '2026-09-01', end: '2026-09-08' }, { fetchImpl: transport({ revenue: null }), nowMs: NOW + 3_600_000 });
    expect(result.ok).toBe(false); expect(await total()).toEqual({ amount: 1000, rows: 1 });
  });
});
// Mediavine answers $0, not null, for a day it has not published yet. At NOW
// (06:10 Pacific on 09-09) its newest reporting day is 09-08.
describe('a day Mediavine has not published yet', () => {
  const YESTERDAY = '2026-09-08';
  const HOUR = 3_600_000;
  const reports = (fetchImpl: ReturnType<typeof transport>) =>
    fetchImpl.mock.calls.filter(([, init]) => /earningsReport|NoticeOSDailyRevenue/u.test(String(init?.body))).length;
  async function storedDays() {
    const rows = await env.STORE.read((tx) => tx.query<{ date: string; amount: bigint }>(
      'SELECT revenue_date::text AS date, amount_minor AS amount FROM noticeos.current_revenue WHERE asset_id = $1 ORDER BY revenue_date', [ASSET]));
    return rows.map((row) => [row.date, Number(row.amount)]);
  }

  it('skips scheduled requests when yesterday is already stored, even with older gaps', async () => {
    await connect();
    await persistReport(env, ASSET, {
      site: SITE, period: { start: YESTERDAY, end: YESTERDAY }, daily: [{ date: YESTERDAY, revenueMinor: 0 }],
      summaryMinor: 0, dailyMinor: 0, differenceMinor: 0, complete: true, missingDates: [], unpublishedDates: [],
      fetchedAt: new Date(NOW).toISOString(),
    });
    expect(await storedDays()).toEqual([[YESTERDAY, 0]]);

    const fetchImpl = transport();
    expect((await runMediavine(env, { fetchImpl, nowMs: NOW + HOUR })).outcome).toBe('skipped');
    expect(fetchImpl).not.toHaveBeenCalled();

    expect((await syncMediavine(env, { asset: ASSET, start: '2026-09-01', end: '2026-09-07' },
      { fetchImpl, nowMs: NOW + HOUR })).ok).toBe(true);
    expect(await storedDays()).toHaveLength(8);
  });

  it('stores the days before it, keeps it unknown, and asks again each hour until its figure arrives', async () => {
    await connect();
    expect(await applyConfigOps(env, { actor: 'operator', ops: [{
      kind: 'file-json-set', file: 'config/constants.json', pointer: '/discord_mediavine_revenue', expect: false, value: true,
    }] })).toMatchObject({ ok: true });
    const queuedYesterday = () => storedCount(
      "SELECT count(*)::int AS n FROM noticeos.notification_events WHERE notification_type = 'daily-mediavine-revenue' AND occurrence = '2026-09-08'");
    let published = false;
    const fetchImpl = transport({ revenueOn: (date) => (date === YESTERDAY && !published ? 0 : 1.25) });
    expect((await runMediavine(env, { fetchImpl, nowMs: NOW })).outcome).toBe('ran');
    expect((await storedDays()).map(([date]) => date)).toEqual(dates({ start: '2026-09-01', end: '2026-09-07' }));
    expect(await mediavineStatus(env, ASSET)).toMatchObject({ reportedThrough: '2026-09-07',
      nextAttemptAt: new Date(NOW + UNPUBLISHED_RETRY_MS).toISOString(), error: expect.stringContaining(YESTERDAY) });
    await runMediavine(env, { fetchImpl, nowMs: NOW + 20 * 60_000 });
    expect(reports(fetchImpl)).toBe(1);
    // An hour on Mediavine still shows $0: asked again, nothing stored, and the scheduled job has not failed.
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect((await runMediavine(env, { fetchImpl, nowMs: NOW + HOUR })).outcome).toBe('skipped');
    expect(JSON.parse(String(log.mock.lastCall?.[0]))).toMatchObject({ event: 'mediavine_sync', asset: ASSET, outcome: 'waiting' });
    expect(reports(fetchImpl)).toBe(2);
    expect(await storedDays()).toHaveLength(7);
    expect(await queuedYesterday()).toBe(0);
    published = true;
    expect((await runMediavine(env, { fetchImpl, nowMs: NOW + 2 * HOUR })).outcome).toBe('ran');
    expect(await storedDays()).toContainEqual([YESTERDAY, 125]);
    expect(await queuedYesterday()).toBe(1);
    await runMediavine(env, { fetchImpl, nowMs: NOW + 3 * HOUR });
    expect(reports(fetchImpl)).toBe(3);
  });

  it('shows pending publication without a failed or successful health observation', async () => {
    await connect();
    const documents = await Promise.all(['config/ga4-custom-dimensions.json', 'config/serp-panel.json']
      .map(file => getConfigDocument(env, file)));
    await seedConfigDocuments(env, { documents: Object.fromEntries(documents.map(read => [read.file, read.body])), actor: 'test' });
    const { changedAt } = await healthConnection(env, 'mediavine');
    const start = Date.parse(changedAt!.slice(0, 10) + 'T15:10:00Z') + 24 * HOUR;
    const nextDate = new Intl.DateTimeFormat('sv-SE', { timeZone: MEDIAVINE_REPORTING_CLOCK.timeZone,
      year: 'numeric', month: '2-digit', day: '2-digit' }).format(start);
    await runMediavine(env, { fetchImpl: transport(), nowMs: start });
    const read = async (nowMs: number) => {
      const health = await readIntegrationHealth(env, nowMs + 1_000);
      const item = health.items.find(row => row.asset === ASSET && row.capability === 'mediavine-revenue');
      return { item, events: health.events.filter(event => event.itemId === item?.id) };
    };
    const failedAt = start + 24 * HOUR;
    expect((await runMediavine(env, { fetchImpl: transport({ status: 503 }), nowMs: failedAt })).outcome).toBe('failed');
    const failed = await read(failedAt);
    expect(failed.item).toMatchObject({ state: 'failing', lastAttemptAt: new Date(failedAt).toISOString() });
    expect(failed.events.map(event => event.kind)).toEqual(['failed']);

    const waitingAt = failedAt + HOUR;
    const empty = transport({ revenueOn: date => date === nextDate ? 0 : 1.25 });
    expect((await runMediavine(env, { fetchImpl: empty, nowMs: waitingAt })).outcome).toBe('skipped');
    const waiting = await read(waitingAt);
    expect(waiting.item).toMatchObject({ state: 'waiting', failure: null, reportDate: nextDate,
      lastAttemptAt: new Date(waitingAt).toISOString(), lastSuccessAt: failed.item?.lastSuccessAt,
      nextAttemptAt: new Date(waitingAt + UNPUBLISHED_RETRY_MS).toISOString() });
    expect(waiting.events).toEqual(failed.events);
    expect((await storedHealthStates()).find(row => row.capability === 'mediavine-revenue')?.safe_code).not.toBe('incomplete-report');

    const legacyId = (await env.STORE.read(tx => tx.query<{ run_id: string }>(
      "SELECT run_id FROM noticeos.mediavine_runs WHERE outcome = 'incomplete' ORDER BY attempted_at DESC LIMIT 1")))[0]!.run_id;
    await observeIntegration(env, await healthConnection(env, 'mediavine'), { capability: 'mediavine-revenue',
      asset: ASSET, target: SITE.id, observedAt: new Date(waitingAt).toISOString(), attemptId: legacyId, evidenceSource: 'mediavine_runs',
      ok: false, code: 'incomplete' });
    expect(await read(waitingAt)).toEqual(waiting);
    expect((await read(waitingAt + 37 * HOUR)).item).toMatchObject({ state: 'stale',
      reportDate: nextDate, lastAttemptAt: new Date(waitingAt).toISOString(), lastSuccessAt: failed.item?.lastSuccessAt, failure: null });

    const publishedAt = waitingAt + HOUR;
    expect((await runMediavine(env, { fetchImpl: transport(), nowMs: publishedAt })).outcome).toBe('ran');
    const published = await read(publishedAt);
    expect(published.item).toMatchObject({ state: 'healthy', lastSuccessAt: new Date(publishedAt).toISOString(), failure: null });
    expect(published.events.map(event => event.kind)).toEqual(['recovered', 'failed']);
  });

  it('reports a collect-now press that finds yesterday unpublished as skipped, not a provider failure', async () => {
    await connect();
    // 04:10 Pacific: the days before yesterday are stored first.
    await syncMediavine(env, { asset: ASSET, start: '2026-09-01', end: '2026-09-07' }, { fetchImpl: transport(), nowMs: NOW - 2 * HOUR });
    const fetchImpl = transport({ revenueOn: (date) => (date === YESTERDAY ? 0 : 1.25) });
    expect(await runCollectNow(env, { provider: 'mediavine', assets: [ASSET] }, { fetchImpl, nowMs: NOW }))
      .toMatchObject({ ok: true, sites: [{ asset: ASSET, outcome: 'skipped', code: 'unpublished' }] });
    expect(reports(fetchImpl)).toBe(1);
    expect((await storedDays()).map(([date]) => date)).not.toContain(YESTERDAY);
  });

  it('stores a $0 on a day before yesterday as a reported zero', async () => {
    await connect();
    const result = await syncMediavine(env, { asset: ASSET, start: '2026-09-07', end: '2026-09-07' }, { fetchImpl: transport({ revenue: 0 }), nowMs: NOW });
    expect(result.ok).toBe(true);
    expect(await storedDays()).toEqual([['2026-09-07', 0]]);
  });

  it('keeps asking past three tries, stops when Mediavine’s reporting day ends, and the next morning stores the day as Mediavine then reports it', async () => {
    await connect();
    const fetchImpl = transport({ revenueOn: (date) => (date === YESTERDAY ? 0 : 1.25) });
    for (const hours of [0, 1, 2, 3, 17]) await runMediavine(env, { fetchImpl, nowMs: NOW + hours * HOUR });
    expect(reports(fetchImpl)).toBe(5);
    expect((await storedDays()).map(([date]) => date)).not.toContain(YESTERDAY);
    // 00:10 and 05:10 Pacific on 09-10: Mediavine's 09-09 has ended and the next report is not due yet.
    for (const hours of [18, 23]) await runMediavine(env, { fetchImpl, nowMs: NOW + hours * HOUR });
    expect(reports(fetchImpl)).toBe(5);
    // 06:10 on 09-10: 09-08 is no longer the newest day, so its $0 is Mediavine's figure.
    expect((await runMediavine(env, { fetchImpl, nowMs: NOW + 24 * HOUR })).outcome).toBe('ran');
    expect(await storedDays()).toEqual(expect.arrayContaining([[YESTERDAY, 0], ['2026-09-09', 125]]));
    expect(JSON.parse(String(fetchImpl.mock.calls.at(-1)![1]!.body)).variables).toMatchObject({ startDate: '09/08/2026', endDate: '09/09/2026' });
  });
});
describe('portfolio daily collection', () => {
  it('honors the portfolio retry deadline for other sites and manual refreshes', async () => {
    const otherAsset = 'northwind.example';
    const otherSite = { id: 'second-site', title: 'Second publisher', domain: otherAsset };
    const source = transport({ sites: [SITE, otherSite] });
    await putMediavineCredential(env, { provider: 'mediavine', fields: { MEDIAVINE_USER: 'fake@example.test', MEDIAVINE_PASSWORD: SECRET } });
    expect((await discoverMediavineSites(env, { fetchImpl: source, nowMs: NOW })).ok).toBe(true);
    for (const [asset, siteId] of [[ASSET, SITE.id], [otherAsset, otherSite.id]] as const) {
      expect((await saveMediavineSettings(env, { asset, siteId, enabled: true })).ok).toBe(true);
    }
    expect((await syncMediavine(env, { asset: ASSET, start: '2026-09-01', end: '2026-09-07' },
      { fetchImpl: source, nowMs: NOW - 3_600_000 })).ok).toBe(true);
    const fetchImpl = transport({ status: 429, retryAfter: '7200' });
    expect((await runMediavine(env, { fetchImpl, nowMs: NOW })).outcome).toBe('failed');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(await retryState()).toMatchObject({ next_attempt_at: expect.stringContaining('15:10:00') });
    expect((await syncMediavine(env, { asset: otherAsset }, { fetchImpl, nowMs: NOW + 3_600_000 })).outcome).toBe('skipped');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect((await syncMediavine(env, { asset: otherAsset }, { fetchImpl: source, nowMs: NOW + 7_200_000 })).outcome).toBe('ran');
  });

  it('keeps collecting only for the mapping whose yesterday reading is missing', async () => {
    const otherAsset = 'northwind.example';
    const otherSite = { id: 'second-site', title: 'Second publisher', domain: otherAsset };
    const prior = { start: '2026-09-01', end: '2026-09-07' };
    const now = NOW + 3_600_000;
    const source = transport({ sites: [SITE, otherSite] });
    await putMediavineCredential(env, { provider: 'mediavine', fields: { MEDIAVINE_USER: 'fake@example.test', MEDIAVINE_PASSWORD: SECRET } });
    expect((await discoverMediavineSites(env, { fetchImpl: source, nowMs: NOW })).ok).toBe(true);
    expect((await saveMediavineSettings(env, { asset: ASSET, siteId: SITE.id, enabled: true })).ok).toBe(true);
    expect((await saveMediavineSettings(env, { asset: otherAsset, siteId: otherSite.id, enabled: true })).ok).toBe(true);
    expect((await syncMediavine(env, { asset: ASSET, start: '2026-09-08', end: '2026-09-08' }, { fetchImpl: source, nowMs: NOW })).ok).toBe(true);
    expect((await syncMediavine(env, { asset: otherAsset, ...prior }, { fetchImpl: source, nowMs: NOW })).ok).toBe(true);
    await saveMediavineSession(env, JSON.stringify({ accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh', expiresAt: now + 7_200_000 }));
    const fetchImpl = transport({ sites: [SITE, otherSite] });

    expect((await runMediavine(env, { fetchImpl, nowMs: now })).outcome).toBe('ran');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0]?.[1]?.body)).toContain('NoticeOSDailyRevenue');
    expect((await mediavineStatus(env, ASSET)).daily.map(day => day.date)).toEqual(['2026-09-08']);
    expect((await mediavineStatus(env, otherAsset)).reportedThrough).toBe('2026-09-08');
  });

  it('uses one request and sends the published projects together, even with another delivery consumer', async () => {
    const otherAsset = 'northwind.example';
    const otherSite = { id: 'second-site', title: 'Second publisher', domain: otherAsset };
    const waitingAsset = 'pebble.example';
    const waitingSite = { id: 'waiting-site', title: 'Waiting publisher', domain: waitingAsset };
    const source = transport({ sites: [SITE, otherSite, waitingSite] });
    await putMediavineCredential(env, { provider: 'mediavine', fields: { MEDIAVINE_USER: 'fake@example.test', MEDIAVINE_PASSWORD: SECRET } });
    expect((await discoverMediavineSites(env, { fetchImpl: source, nowMs: NOW })).ok).toBe(true);
    for (const [asset, siteId] of [[ASSET, SITE.id], [otherAsset, otherSite.id], [waitingAsset, waitingSite.id]] as const) {
      expect((await saveMediavineSettings(env, { asset, siteId, enabled: true })).ok).toBe(true);
      expect((await syncMediavine(env, { asset, start: '2026-09-01', end: '2026-09-07' }, { fetchImpl: source, nowMs: NOW - 3_600_000 })).ok).toBe(true);
    }
    expect(await applyConfigOps(env, { actor: 'operator', ops: [{
      kind: 'file-json-set', file: 'config/constants.json', pointer: '/discord_mediavine_revenue', expect: false, value: true,
    }] })).toMatchObject({ ok: true });
    await putCredential(env, { provider: 'discord', fields: { DISCORD_WEBHOOK_URL: 'https://discord.test/api/webhooks/1/portfolio-fixture' } });
    await saveMediavineSession(env, JSON.stringify({ accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh', expiresAt: NOW + 7_200_000 }));
    let waitingEarnings = 0;
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      expect(JSON.parse(String(init?.body)).variables).toEqual({ date: '09/08/2026' });
      return Response.json({ data: { sitesForUser: { edges: [
        { node: { ...otherSite, daily: { earnings: 7.5 } } },
        { node: { ...SITE, daily: { earnings: 1.25 } } },
        { node: { ...waitingSite, daily: { earnings: waitingEarnings } } },
      ], pageInfo: { hasNextPage: false } } } });
    });
    expect((await runMediavine(env, { fetchImpl, nowMs: NOW })).outcome).toBe('ran');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect((await mediavineStatus(env, ASSET)).daily.at(-1)).toEqual({ date: '2026-09-08', amountMinor: 125 });
    expect((await mediavineStatus(env, otherAsset)).daily.at(-1)).toEqual({ date: '2026-09-08', amountMinor: 750 });
    expect((await mediavineStatus(env, waitingAsset)).reportedThrough).toBe('2026-09-07');
    const discord = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 204 }));
    await Promise.all([
      runNotifier(env, { nowMs: NOW, fetchImpl: discord }),
      runNotifier(env, { nowMs: NOW, fetchImpl: discord }),
    ]);
    expect(discord).toHaveBeenCalledTimes(1);
    const amounts = (call: number) => {
      const message = JSON.parse(String(discord.mock.calls[call]![1]?.body)) as { embeds: { description: string }[] };
      return message.embeds.map(embed => embed.description.split(' · ')[1]).sort();
    };
    expect(amounts(0)).toEqual(['**$1.25**', '**$7.50**']);
    waitingEarnings = 2;
    expect((await runMediavine(env, { fetchImpl, nowMs: NOW + 3_600_000 })).outcome).toBe('ran');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await runNotifier(env, { nowMs: NOW + 3_600_000, fetchImpl: discord });
    expect(discord).toHaveBeenCalledTimes(2);
    expect(amounts(1)).toEqual(['**$2.00**']);
  });
});
describe('request budget and scheduling', () => {
  it('stops automatic requests after permission denial without trying to reauthenticate', async () => {
    await connect(); const fetchImpl = transport({ status: 403 });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect((await runMediavine(env, { fetchImpl, nowMs: NOW })).outcome).toBe('failed');
    expect(JSON.parse(String(log.mock.lastCall?.[0]))).toMatchObject({ event: 'mediavine_sync', asset: ASSET, outcome: 'failed' });
    expect((await runMediavine(env, { fetchImpl, nowMs: NOW + 86_400_000 })).outcome).toBe('skipped');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(await retryState()).toMatchObject({ auth_blocked: true });
    const [account] = await env.STORE.read(tx => tx.query('SELECT auth_blocked FROM noticeos.integration_leases WHERE lease_key = $1', ['mediavine']));
    expect(account).toMatchObject({ auth_blocked: false });
  });
  it('keeps a refused site paused while another site stores revenue with the same connected account', async () => {
    const otherAsset = 'northwind.example';
    const otherSite = { id: 'second-site', title: 'Second publisher', domain: otherAsset };
    const source = transport({ sites: [SITE, otherSite] });
    await putMediavineCredential(env, { provider: 'mediavine', fields: { MEDIAVINE_USER: 'fake@example.test', MEDIAVINE_PASSWORD: SECRET } });
    expect((await discoverMediavineSites(env, { fetchImpl: source, nowMs: NOW })).ok).toBe(true);
    for (const [asset, siteId] of [[ASSET, SITE.id], [otherAsset, otherSite.id]] as const) {
      expect((await saveMediavineSettings(env, { asset, siteId, enabled: true })).ok).toBe(true);
    }
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init?.body)) as { query: string; variables: { siteId?: string } };
      return body.query.includes('earningsReport') && body.variables.siteId === SITE.id
        ? Response.json({ errors: [{ extensions: { code: 'FORBIDDEN' } }] })
        : source(url, init);
    });
    const refused = await syncMediavine(env, { asset: ASSET }, { fetchImpl, nowMs: NOW });
    expect(refused.ok).toBe(false);
    expect(await retryState()).toMatchObject({ auth_blocked: true, last_error: expect.any(String) });
    expect((await mediavineStatus(env, ASSET)).error).toEqual(refused.ok ? null : refused.message);
    const [account] = await env.STORE.read(tx => tx.query('SELECT auth_blocked, last_error FROM noticeos.integration_leases WHERE lease_key = $1', ['mediavine']));
    expect(account).toEqual({ auth_blocked: false, last_error: null });
    const connection = await credentialSummary(env, 'mediavine');
    expect(connection).not.toBeNull();
    expect(connectionState(connection!)).toBe('connected');
    expect((await syncMediavine(env, { asset: otherAsset }, { fetchImpl, nowMs: NOW })).ok).toBe(true);
    const other = await mediavineStatus(env, otherAsset);
    expect(other.daily).toHaveLength(8);
    expect(other.daily.every(day => day.amountMinor === 125)).toBe(true);
    expect(other.error).toBeNull();
    expect(await count('revenue_observations')).toBe(8);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
  it.each(['sign-in', 'site listing'])('blocks the account after a permission refusal of %s', async operation => {
    await connect();
    if (operation === 'sign-in') await saveMediavineSession(env, null);
    const source = transport();
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      const query = String(init?.body);
      const refused = operation === 'sign-in' ? query.includes('unidashSignIn') : query.includes('sitesForUser');
      return refused ? new Response('', { status: 403 }) : source(url, init);
    });
    const result = operation === 'sign-in'
      ? await syncMediavine(env, { asset: ASSET }, { fetchImpl, nowMs: NOW })
      : await discoverMediavineSites(env, { fetchImpl, nowMs: NOW + 3_600_000 });
    expect(result.ok).toBe(false);
    const [account] = await env.STORE.read(tx => tx.query('SELECT auth_blocked FROM noticeos.integration_leases WHERE lease_key = $1', ['mediavine']));
    expect(account).toMatchObject({ auth_blocked: true });
    const calls = fetchImpl.mock.calls.length;
    expect((await syncMediavine(env, { asset: ASSET }, { fetchImpl, nowMs: NOW + 7_200_000 })).ok).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(calls);
  });
  it.each([401, 'UNAUTHENTICATED'])('blocks the account after a report authentication refusal %s', async refusal => {
    await connect();
    const source = transport();
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url, init) => String(init?.body).includes('earningsReport')
      ? typeof refusal === 'number' ? new Response('', { status: refusal }) : Response.json({ errors: [{ extensions: { code: refusal } }] })
      : source(url, init));
    expect((await syncMediavine(env, { asset: ASSET }, { fetchImpl, nowMs: NOW })).ok).toBe(false);
    const [account] = await env.STORE.read(tx => tx.query('SELECT auth_blocked FROM noticeos.integration_leases WHERE lease_key = $1', ['mediavine']));
    expect(account).toMatchObject({ auth_blocked: true });
    const calls = fetchImpl.mock.calls.length;
    expect((await syncMediavine(env, { asset: ASSET }, { fetchImpl, nowMs: NOW + 86_400_000 })).ok).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(calls);
  });
  it('makes no provider call before 6:10 Pacific', async () => {
    await connect(); const fetchImpl = transport();
    await runMediavine(env, { fetchImpl, nowMs: NOW - 1 }); expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('stops after three failures in one day and respects durable backoff across fresh clients', async () => {
    await connect(); const fetchImpl = transport({ status: 503 });
    for (const minutes of [0, 1, 20, 30, 60, 120, 300]) await runMediavine(env, { fetchImpl, nowMs: NOW + minutes * 60_000 });
    const reports = fetchImpl.mock.calls.filter(([, init]) => String(init?.body).includes('earningsReport'));
    expect(reports).toHaveLength(3); expect(await count('mediavine_runs')).toBe(3);
  });
  it('honors Retry-After for manual probes and subsequent scheduled attempts', async () => {
    await connect(); const fetchImpl = transport({ status: 429, retryAfter: '7200' });
    await runMediavine(env, { fetchImpl, nowMs: NOW });
    await runMediavine(env, { fetchImpl, nowMs: NOW + 3_600_000 });
    expect((await discoverMediavineSites(env, { fetchImpl, nowMs: NOW + 3_600_000 })).ok).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

// The connect panel: the login is shown to Mediavine before it is kept, the
// account's sites are listed without a second sign-in, Start's one write — the
// site id — is what starts the sync, and Disconnect forgets the login and
// nothing else.
describe('Mediavine in the connect panel', () => {
  const LOGIN = { MEDIAVINE_USER: 'fake@example.test', MEDIAVINE_PASSWORD: SECRET };
  // A site the older switch never touched: its entry holds no Mediavine field.
  const SITE_ASSET = 'northwind.example';
  /** What the panel's Start writes — the site id, and nothing else — through
   * the store's own guarded write; `extra` adds the row's own Not using. */
  async function mapSite(asset = SITE_ASSET, extra: Record<string, string> = {}) {
    const file = 'config/integrations.json';
    forgetConfigCache(env.STORE);
    const lane = ((await getConfigDocument(env, file)).body as { assets: Record<string, Record<string, Record<string, unknown>>> }).assets[asset]!['ad-network']!;
    expect(lane.mediavineEnabled).toBeUndefined();
    const ops = Object.entries({ mediavineSiteId: SITE.id, ...extra }).filter(([field, value]) => lane[field] !== value).map(([field, value]) => ({
      kind: 'file-json-set' as const, file, pointer: `/assets/${asset}/ad-network/${field}`, value,
      ...(lane[field] === undefined ? { expectAbsent: true as const } : { expect: lane[field] as string }),
    }));
    const result = await applyConfigOps(env, { actor: 'operator', ops });
    expect(result.ok, JSON.stringify(result)).toBe(true);
  }

  it('keeps a refused login out of the store, and says refused, not unreachable', async () => {
    const refusing = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ errors: [{ message: 'Unauthenticated', extensions: { code: 'UNAUTHENTICATED' } }] }));
    const answer = await connectCredential(env, { provider: 'mediavine', fields: LOGIN }, { fetchImpl: refusing, nowMs: NOW });
    expect(answer).toMatchObject({ ok: true, verdict: 'refused' });
    expect((await resolveCredential(env, 'mediavine')).source).toBe('none');
    const down = vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 503 }));
    expect(await connectCredential(env, { provider: 'mediavine', fields: LOGIN }, { fetchImpl: down, nowMs: NOW })).toMatchObject({ ok: true, verdict: 'unreachable' });
    expect((await resolveCredential(env, 'mediavine')).source).toBe('none');
  });

  it('keeps every site on an accepted login so the panel can match each one without signing in again', async () => {
    const sites = [SITE, { id: 'second-site', title: 'Second publisher', domain: 'second.example' },
      { id: 'third-site', title: 'Third publisher', domain: 'third.example' }];
    const fetchImpl = transport({ sites });
    const answer = await connectCredential(env, { provider: 'mediavine', fields: LOGIN }, { fetchImpl, nowMs: NOW });
    expect(answer).toMatchObject({ ok: true, verdict: 'accepted', facts: { sites: 3 } });
    expect(JSON.stringify(answer)).not.toContain(SECRET);
    expect(fetchImpl).toHaveBeenCalledTimes(2); // sign in, list sites
    const stored = await resolveCredential(env, 'mediavine');
    expect(stored.source).toBe('store');
    expect(stored.fields.MEDIAVINE_SESSION).toContain('synthetic-refresh');
    const listed = await discoverSites(env, 'mediavine', { fetchImpl, nowMs: NOW + 1000 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(listed).toMatchObject({ ok: true, kind: 'account', sites: sites.map(({ id, domain }) => ({
      lane: 'ad-network', ref: id, label: domain, host: domain, mapping: { mediavineSiteId: id }, ready: true,
    })) });
  });

  it('lists the assets without stamping a verdict or an observation, and says a refused login is refused', async () => {
    await putMediavineCredential(env, { provider: 'mediavine', fields: LOGIN });
    const before = await credentialVerdict('mediavine');
    const listed = await discoverSites(env, 'mediavine', { fetchImpl: transport(), nowMs: NOW });
    expect(listed.ok).toBe(true);
    expect(await credentialVerdict('mediavine')).toEqual(before);
    expect(await storedHealthStates()).toEqual([]);
    await putMediavineCredential(env, { provider: 'mediavine', fields: LOGIN });
    const refusing = vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 401 }));
    expect(await discoverSites(env, 'mediavine', { fetchImpl: refusing, nowMs: NOW })).toMatchObject({ ok: false, reason: 'refused' });
  });

  it("syncs an asset once its id is saved — Start's one write — and stops at its Not using", async () => {
    const newSite = { id: 'new-journey-site', domain: SITE_ASSET, title: 'New Journey publisher' };
    const fetchImpl = transport({ sites: [SITE, newSite], revenueOn: date => date === '2026-09-08' ? 0.02 : 0 });
    await connectCredential(env, { provider: 'mediavine', fields: LOGIN }, { fetchImpl, nowMs: NOW });
    await mapSite(SITE_ASSET, { mediavineSiteId: newSite.id });
    const run = await runCollectNow(env, { provider: 'mediavine', assets: [SITE_ASSET] }, { fetchImpl, nowMs: NOW });
    expect(run).toMatchObject({ ok: true, job: 'mediavine', sites: [{ asset: SITE_ASSET, outcome: 'collected', code: null }] });
    expect(await count('revenue_observations')).toBe(8);
    expect(await mediavineStatus(env, SITE_ASSET)).toMatchObject({ siteId: newSite.id, reportedThrough: '2026-09-08' });
    const latest = await env.STORE.read(tx => tx.query(
      'SELECT asset_id, account_ref, amount_minor::int AS amount FROM noticeos.revenue_observations WHERE revenue_date = $1', ['2026-09-08']));
    expect(latest).toEqual([{ asset_id: SITE_ASSET, account_ref: newSite.id, amount: 2 }]);
    await mapSite(SITE_ASSET, { mediavineSiteId: newSite.id, status: 'skipped', note: 'Not using: Replaced by another tool' });
    const declined = await runCollectNow(env, { provider: 'mediavine', assets: [SITE_ASSET] }, { fetchImpl, nowMs: NOW + 3_600_000 });
    expect(declined).toMatchObject({ ok: false, error: 'no-sites' });
    expect(mediavineSyncOn({ mediavineSiteId: SITE.id, status: 'needs-setup' })).toBe(true);
    expect(mediavineSyncOn({ mediavineSiteId: SITE.id, status: 'skipped' })).toBe(false);
    expect(mediavineSyncOn({ status: 'needs-setup' })).toBe(false);
  });

  it('collects through the day before yesterday when pressed before 6:10 a.m. Pacific', async () => {
    await connectCredential(env, { provider: 'mediavine', fields: LOGIN }, { fetchImpl: transport(), nowMs: NOW });
    await mapSite();
    const fetchImpl = transport();
    // 05:00 Pacific on 2026-09-09: Mediavine has reported through 09-07.
    const early = Date.parse('2026-09-09T12:00:00Z');
    const run = await runCollectNow(env, { provider: 'mediavine', assets: [SITE_ASSET] }, { fetchImpl, nowMs: early });
    expect(run).toMatchObject({ ok: true, sites: [{ outcome: 'collected' }] });
    const report = fetchImpl.mock.calls.find(([, init]) => String(init?.body).includes('earningsReport'));
    expect(JSON.parse(String(report![1]!.body)).variables).toMatchObject({ startDate: '09/01/2026', endDate: '09/07/2026' });
    // The schedule still waits for 6:10.
    const scheduled = transport();
    await runMediavine(env, { fetchImpl: scheduled, nowMs: early + 60_000 });
    expect(scheduled).not.toHaveBeenCalled();
  });

  it('turns a press away while a sync holds the Mediavine lease', async () => {
    await connectCredential(env, { provider: 'mediavine', fields: LOGIN }, { fetchImpl: transport(), nowMs: NOW });
    await mapSite();
    await withMediavineLease(env, async () => {
      expect(await runCollectNow(env, { provider: 'mediavine', assets: [SITE_ASSET] }, { fetchImpl: transport(), nowMs: NOW }))
        .toMatchObject({ ok: false, error: 'in-flight' });
      expect(await connectCredential(env, { provider: 'mediavine', fields: LOGIN }, { fetchImpl: transport(), nowMs: NOW }))
        .toMatchObject({ ok: true, verdict: 'unreachable' });
    }, { nowMs: NOW });
  });

  it('forgets the login on Disconnect and leaves the asset mapped, not Not using', async () => {
    await connectCredential(env, { provider: 'mediavine', fields: LOGIN }, { fetchImpl: transport(), nowMs: NOW });
    await mapSite();
    await disconnectMediavine(env);
    expect((await resolveCredential(env, 'mediavine')).source).toBe('none');
    forgetConfigCache(env.STORE);
    const lane = ((await getConfigDocument(env, 'config/integrations.json')).body as { assets: Record<string, Record<string, Record<string, unknown>>> }).assets[SITE_ASSET]!['ad-network']!;
    expect(lane).toMatchObject({ mediavineSiteId: SITE.id, status: 'needs-setup' });
    const fetchImpl = transport();
    expect((await runMediavine(env, { fetchImpl, nowMs: NOW })).outcome).toBe('skipped');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
