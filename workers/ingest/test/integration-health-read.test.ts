import { beginCollection, recordCollectedHealth, collectionMonitoring } from '../src/collection-attempt.js';
import type { JourneyDefinition } from '@noticeos/contract/journeys';
import { archiveCollectedDump, archiveDumpFailure, integrationArchivePlan } from '../src/signal-dumps.js';
import { journeyArchivePlans, runGa4Journeys } from '../src/ga4-journeys.js';
import { env } from 'cloudflare:test';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { asOwner, emptyTables, forgetConfigDocuments, pgExecute, refuseHealthStates, reset, setConnection, storeArchiveRun, storeArchiveRuns, storedCount, storedHealthEvents, storeSignalRun, WORKERD_TRANSPORT_ERROR } from './helpers.js';
import { DATAFORSEO_DEPTH_BOUNDED_REPORTS, POSTHOG_FAMILIES } from '@noticeos/contract';
import { EGRESS_BEACONS } from '../src/egress.js';
import { runPosthogDumps } from '../src/posthog-dumps.js';
import { BING_AI_CREDENTIAL_REF } from '../src/bing-ai-exports.js';
import { putCredential, resolveCredential } from '../src/credentials.js';
import { healthConnection, observeIntegration, observeIntegrationAttempt } from '../src/integration-health-context.js';
import { readIntegrationHealth } from '../src/integration-health-read.js';
import { recordSignalFailure, recordSignalSuccess, SignalError } from '../src/signal-store.js';
import { resolveGoogleCredential } from '../src/google-oauth.js';
import { googleTargets, googleCredentialResolver } from '../src/google-signals.js';
import { getConfigDocument, seedConfigDocuments, forgetConfigCache } from '../src/config-store.js';
import { dataForSeoCandidates, dataForSeoTarget } from '../src/dataforseo-dumps.js';
import type { LaneRegister } from '../src/lane-mapping.js';
const NOW = Date.now();
const PRIVATE = 'https://calendar.example.test/private-marker/basic.ics';
beforeEach(async () => {
  await reset();
  await emptyTables(['config_documents']);
  forgetConfigCache();
  const files = ['config/integrations.json', 'config/ga4-custom-dimensions.json', 'config/serp-panel.json'];
  const reads = await Promise.all(files.map(file => getConfigDocument(env, file)));
  await seedConfigDocuments(env, { documents: Object.fromEntries(reads.map(read => [read.file, read.body])), actor: 'test' });
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); forgetConfigCache(); });
it('separates alert and primary delivery in public health without exposing webhook URLs', async () => {
  const primary = 'https://example.com/api/webhooks/1/private-primary';
  const alerts = 'https://example.com/api/webhooks/2/private-alerts';
  await putCredential(env, { provider: 'discord', fields: { DISCORD_WEBHOOK_URL: primary, NOTIFICATION_WEBHOOKS: JSON.stringify({
    destinations: [{ id: 'default', label: 'General', format: 'discord', url: primary },
      { id: '86c1d38c-0163-4f00-9589-b3e612674ea5', label: 'Alerts', format: 'slack', url: alerts }],
    routes: { default: 'default', errors: '86c1d38c-0163-4f00-9589-b3e612674ea5' },
  }) } });
  const connection = await healthConnection(env, 'discord');
  const observedAt = new Date().toISOString();
  await observeIntegration(env, connection, { capability: 'discord-delivery', target: alerts, observedAt, ok: false, code: 'unauthorized' });
  await observeIntegration(env, connection, { capability: 'discord-delivery', target: primary, observedAt, ok: true });
  const health = await readIntegrationHealth(env, Date.now() + 1000);
  const items = health.items.filter(item => item.capability === 'discord-delivery');
  expect(new Set(items.map(item => item.id)).size).toBe(2);
  const failed = items.find(item => item.detail === 'Alerts')!;
  expect(failed.state).toBe('failing');
  expect(health.events.some(event => event.itemId === failed.id && event.kind === 'failed')).toBe(true);
  expect(JSON.stringify(health)).not.toContain('private-');
});

async function calendar() {
  await putCredential(env, { provider: 'calendar', fields: { CALENDAR_FEEDS: JSON.stringify({ Team: PRIVATE }) } });
  return healthConnection(env, 'calendar');
}
it('keeps realtime retries neutral, deduplicates the actual observer identity, and exposes only a confirmed failure and recovery', async () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Synthetic health must not fetch'));
  const register = (await getConfigDocument(env, 'config/integrations.json')).body as LaneRegister;
  const google = await resolveGoogleCredential(env);
  const target = googleTargets(google, google.source, googleCredentialResolver(env), register).find(target => target.integration === 'ga4')!;
  const connection = await healthConnection(env, 'google');
  const at = (offset: number) => new Date(NOW - 120_000 + offset).toISOString();
  const fail = (offset: number) => observeIntegrationAttempt(env, connection, { capability: 'ga4-realtime', asset: target.asset, target: target.propertyRef, observedAt: at(offset), ok: false, code: 'request_failed' });
  expect(await fail(0)).toEqual({ recorded: true, reconnecting: true });
  expect(await fail(0)).toEqual({ recorded: true, reconnecting: true });
  const first = await readIntegrationHealth(env, Date.parse(at(0)));
  expect(first.items.find(item => item.capability === 'ga4-realtime' && item.asset === target.asset)).toMatchObject({ state: 'reconnecting', failure: 'network', lastAttemptAt: at(0) });
  expect(first.events).toEqual([]);
  expect(await fail(60_000)).toEqual({ recorded: true, reconnecting: true });
  expect(await fail(120_000)).toEqual({ recorded: true, reconnecting: false });
  const confirmed = await readIntegrationHealth(env, NOW);
  expect(confirmed.items.find(item => item.capability === 'ga4-realtime' && item.asset === target.asset)).toMatchObject({ state: 'failing', failure: 'network', lastAttemptAt: at(120_000) });
  expect(confirmed.events.filter(item => item.kind === 'failed')).toEqual([expect.objectContaining({ at: at(120_000), since: at(0) })]);
  await observeIntegration(env, connection, { capability: 'ga4-realtime', asset: target.asset, target: target.propertyRef, observedAt: at(180_000), ok: true });
  const recovered = await readIntegrationHealth(env, NOW + 60_000);
  expect(recovered.items.find(item => item.capability === 'ga4-realtime' && item.asset === target.asset)).toMatchObject({ state: 'healthy', lastSuccessAt: at(180_000) });
  expect(recovered.events.map(item => item.kind).sort()).toEqual(['failed', 'recovered']);
  expect(fetchSpy).not.toHaveBeenCalled();
});
it('reads persistent per-feed failure and recovery without calling a provider or writing state', async () => {
  const connection = await calendar();
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Health must not fetch'));
  await observeIntegration(env, connection, { capability: 'calendar-feed', target: PRIVATE, family: 'Team', observedAt: new Date(NOW - 1000).toISOString(), ok: false, code: 'network' });
  const before = (await storedHealthEvents()).length;
  const first = await readIntegrationHealth(env, NOW);
  const second = await readIntegrationHealth(env, NOW + 86_400_000);
  expect(first.items.find(i => i.capability === 'calendar-feed')).toMatchObject({ state: 'failing', failure: 'network' });
  expect(second.items.find(i => i.capability === 'calendar-feed')?.state).toBe('failing');
  expect(await storedHealthEvents()).toHaveLength(before);
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(JSON.stringify(first)).not.toContain('private-marker');
  expect(JSON.stringify(first)).not.toContain(connection.revision);
  await observeIntegration(env, connection, { capability: 'calendar-test', observedAt: new Date(NOW).toISOString(), ok: true });
  expect((await readIntegrationHealth(env, NOW)).items.find(i => i.capability === 'calendar-feed')?.state).toBe('failing');
  await observeIntegration(env, connection, { capability: 'calendar-feed', target: PRIVATE, family: 'Team', observedAt: new Date(NOW + 1000).toISOString(), ok: true });
  const recovered = await readIntegrationHealth(env, NOW + 2000);
  expect(recovered.items.find(i => i.capability === 'calendar-feed')?.state).toBe('healthy');
  const recoveredFeed = recovered.items.find(i => i.capability === 'calendar-feed');
  expect(recovered.events).toContainEqual(expect.objectContaining({ kind: 'recovered', itemId: recoveredFeed!.id }));
});
it('does not stamp an old request as proof of a replaced connection', async () => {
  await calendar();
  const old = await resolveCredential(env, 'calendar');
  await setConnection('calendar', { updated_at: '2026-09-11T00:00:00Z' });
  const captured = await healthConnection(env, 'calendar', old);
  expect(captured.changedAt).toBe(old.revision?.updatedAt);
  expect(await observeIntegration(env, captured, { capability: 'calendar-feed', target: PRIVATE, family: 'Team', observedAt: new Date(NOW).toISOString(), ok: true })).toBe(false);
  expect((await readIntegrationHealth(env, NOW)).items.find(i => i.capability === 'calendar-feed')?.state).toBe('never-run');
});
it('removing a feed removes its incident from current health without deleting history', async () => {
  const connection = await calendar();
  await observeIntegration(env, connection, { capability: 'calendar-feed', target: PRIVATE, family: 'Team', observedAt: new Date(NOW).toISOString(), ok: false, code: 'provider' });
  await putCredential(env, { provider: 'calendar', fields: { CALENDAR_FEEDS: JSON.stringify({ 'New team': 'https://calendar.example.test/changed/basic.ics' }) } });
  const result = await readIntegrationHealth(env, NOW + 1000);
  expect(result.items.some(i => i.detail === 'Team')).toBe(false);
  expect(result.events).toEqual([]);
  expect(await storedHealthEvents()).toHaveLength(1);
});
it('monitoring storage failure makes observed health unknown instead of green', async () => {
  await calendar();
  await asOwner('ALTER TABLE noticeos.integration_capability_state RENAME TO held_health_state');
  try {
    const result = await readIntegrationHealth(env, NOW);
    expect(result.available).toBe(false);
    expect(result.items.find(i => i.capability === 'calendar-feed')?.state).toBe('unknown');
  } finally { await asOwner('ALTER TABLE noticeos.held_health_state RENAME TO integration_capability_state'); }
});
it('keeps copied and reconstructed target evidence attached, including a usable zero', async () => {
  const register = (await getConfigDocument(env, 'config/integrations.json')).body as LaneRegister;
  const google = await resolveGoogleCredential(env);
  const target = googleTargets(google, google.source, googleCredentialResolver(env), register).find(t => t.integration === 'ga4')!;
  const connection = await healthConnection(env, 'google');
  const monitoring = beginCollection(env.STORE, connection);
  const window = { start: '2026-09-10', end: '2026-09-11', dataState: 'final' as const, provisionalFrom: null };
  await recordSignalFailure(env, { ...target }, window, NOW - 1000, new SignalError('http_429', 'Quota refusal'), monitoring);

  let result = await readIntegrationHealth(env, Date.now() + 1000);
  expect(result.items.find(i => i.asset === target.asset && i.capability === 'ga4-daily')?.state).toBe('failing');
  await recordSignalSuccess(env, { asset: target.asset, integration: target.integration, credentialRef: target.credentialRef, propertyRef: target.propertyRef }, window, new Date(NOW).toISOString(), { observations: [], providerRows: 0, dataState: 'final', provisionalFrom: null }, monitoring);

  result = await readIntegrationHealth(env, Math.max(NOW, Date.now()) + 1000);
  expect(result.items.find(i => i.asset === target.asset && i.capability === 'ga4-daily')?.state).toBe('healthy');
  expect(result.items.find(i => i.asset === target.asset && i.capability === 'ga4-realtime')?.state).toBe('never-run');
});

it('keeps incomplete archives and failed report dates separate from other successful dates', async () => {
  const register = (await getConfigDocument(env, 'config/integrations.json')).body as LaneRegister;
  const google = await resolveGoogleCredential(env);
  const target = googleTargets(google, google.source, googleCredentialResolver(env), register).find(t => t.integration === 'ga4')!;
  const connection = await healthConnection(env, 'google');
  const monitoring = beginCollection(env.STORE, connection);
  const plan = await integrationArchivePlan(env.STORE, target, NOW);
  const first = plan[0]!;
  const observedAt = new Date(NOW).toISOString();
  await archiveDumpFailure(env.STORE, { monitoring, target, report: first.report, reportDate: first.date, requestedAt: observedAt, dataState: 'revision-window', error: new SignalError('http_429', 'Refused') });
  const run = { asset: target.asset, integration: target.integration, report: first.report, credential_ref: target.credentialRef, property_ref: target.propertyRef, data_state: 'revision-window' as const, request_count: 1, object_bytes: 10 };
  await storeArchiveRun({ ...run, id: 'truncated-fixture', report_date: first.date, finished_at: new Date(NOW + 1000).toISOString(), provider_rows: 1000, provider_truncated: true, object_key: 'object' });
  await recordCollectedHealth({ target: target, monitoring, attempt: { id: 'truncated-fixture', startedAt: new Date(NOW + 1000).toISOString(), finishedAt: new Date(NOW + 1000).toISOString(), source: 'signal_dump_runs', ok: false, code: 'incomplete-report', report: first.report, reportDate: first.date } });
  let result = await readIntegrationHealth(env, NOW + 2000);
  expect(result.items.find(i => i.asset === target.asset && i.detail === `${first.report} · ${first.date}`)).toMatchObject({ state: 'failing', failure: 'incomplete-report', report: first.report, reportDate: first.date });
  // The report and its day are fields: every item that is not one archive
  // report carries neither.
  expect(result.items.filter(i => i.report === null).every(i => i.reportDate === null)).toBe(true);
  expect(result.items.some(i => i.capability === 'ga4-daily' && i.report === null)).toBe(true);
  await storeArchiveRun({ ...run, id: 'other-date-fixture', report_date: '2026-01-01', finished_at: new Date(NOW + 1500).toISOString(), object_key: 'object2' });
  result = await readIntegrationHealth(env, NOW + 3000);
  expect(result.items.find(i => i.asset === target.asset && i.detail === `${first.report} · ${first.date}`)?.state).toBe('failing');
});

it('does not substitute bundled settings for missing saved inventory', async () => {
  await forgetConfigDocuments(['config/integrations.json']);
  forgetConfigCache();
  const result = await readIntegrationHealth(env);
  expect(result.available).toBe(false);
  expect(result.items).toEqual([]);
});
it('does not silently accept a malformed calendar configuration', async () => {
  const result = await readIntegrationHealth({ ...env, CALENDAR_FEEDS: '{broken' });
  expect(result.items.find(i => i.provider === 'calendar')?.state).toBe('unknown');
  expect(result.available).toBe(false);
});

/** A DataForSEO credential with no change time, so a run stored before the
 * read is this connection's evidence. */
const dfsEnv = () => ({ ...env, DATAFORSEO_LOGIN: 'op@example.test', DATAFORSEO_PASSWORD: 'fixture-password' });
/** One stored SERP panel run for meadow.example and its stored health, as
 * the collector records them. */
async function storedPanelRun(id: string, at: string, health: { ok: boolean; code?: string }, report = 'serp-panel') {
  const [candidate] = await dataForSeoCandidates(env.STORE, 'meadow.example');
  const target = dataForSeoTarget(candidate!);
  const monitoring = beginCollection(env.STORE, await healthConnection(dfsEnv(), 'dataforseo'));
  const reportDate = at.slice(0, 10);
  await storeArchiveRun({ id, asset: target.asset, integration: 'dataforseo', report, report_date: reportDate, finished_at: at,
    credential_ref: target.credentialRef, property_ref: target.propertyRef, provider_truncated: DATAFORSEO_DEPTH_BOUNDED_REPORTS.includes(report) });
  await recordCollectedHealth({ target, monitoring, attempt: { id, startedAt: at, finishedAt: at, source: 'signal_dump_runs', ...health, report, reportDate } });
  return target;
}
const panelItem = async (nowMs: number, report = 'serp-panel') => (await readIntegrationHealth(dfsEnv(), nowMs)).items
  .find(i => i.capability === 'dataforseo-research' && i.asset === 'meadow.example' && i.report === report);

it.each(['serp-panel', 'ranked-keywords'])('recovers retained %s health that failed only because of the configured depth', async (report) => {
  const at = new Date(NOW).toISOString();
  await storedPanelRun('panel-at-depth', at, { ok: false, code: 'incomplete-report' }, report);
  const panel = await panelItem(NOW + 1000, report);
  expect(panel).toMatchObject({ state: 'healthy', reportDate: at.slice(0, 10), failure: null });
  expect(panel?.lastSuccessAt).toBe(at);
});

it('treats a stored PostHog top-results cap as complete while preserving a later unfinished query', async () => {
  const keyMap = JSON.stringify({ 'meadow.example': 'synthetic-posthog-key' });
  await putCredential(env, { provider: 'posthog', fields: { POSTHOG_KEYS: keyMap } });
  await setConnection('posthog', { updated_at: new Date(NOW - 86_400_000).toISOString() });
  const { body } = await getConfigDocument(env, 'config/integrations.json');
  const config = structuredClone(body) as LaneRegister;
  config.assets['meadow.example'] = { ...config.assets['meadow.example'], posthog: { host: 'us', projectId: '424242' } };
  await emptyTables(['config_documents']);
  forgetConfigCache();
  const documents = Object.fromEntries(await Promise.all(
    ['config/ga4-custom-dimensions.json', 'config/serp-panel.json'].map(async file => [file, (await getConfigDocument(env, file)).body])));
  await seedConfigDocuments(env, { documents: { ...documents, 'config/integrations.json': config }, actor: 'test' });
  const monitoring = beginCollection(env.STORE, await healthConnection(env, 'posthog'));
  const target = { asset: 'meadow.example', integration: 'posthog' as const, propertyRef: 'us:424242', credentialRef: 'store:POSTHOG_KEYS' };
  const requestedAt = new Date(NOW).toISOString();
  const reportDate = requestedAt.slice(0, 10);
  await storeArchiveRun({ id: 'previous-depth', asset: target.asset, integration: target.integration, report: 'exceptions',
    report_date: reportDate, property_ref: target.propertyRef, finished_at: requestedAt, provider_truncated: true });
  await recordCollectedHealth({ target, monitoring, attempt: { id: 'previous-depth', startedAt: requestedAt, finishedAt: requestedAt,
    source: 'signal_dump_runs', ok: false, code: 'incomplete-report', report: 'exceptions', reportDate } });
  // Slow-tap reports stored as incomplete before their cap counted as depth.
  const earlierDate = new Date(NOW - 86_400_000).toISOString().slice(0, 10);
  await storeArchiveRun({ id: 'previous-slow-taps', asset: target.asset, integration: target.integration, report: 'inp-targets',
    report_date: earlierDate, property_ref: target.propertyRef, finished_at: requestedAt, provider_truncated: true });
  await recordCollectedHealth({ target, monitoring, attempt: { id: 'previous-slow-taps', startedAt: requestedAt, finishedAt: requestedAt,
    source: 'signal_dump_runs', ok: false, code: 'incomplete-report', report: 'inp-targets', reportDate: earlierDate } });
  for (const [report, providerRows] of [['events', 500], ['rageclicks', 100], ['inp-targets', 300], ['web-vitals', 300]] as const) {
    await archiveCollectedDump(env, { monitoring, provider: 'posthog', target, report, reportDate, requestedAt,
      dataState: 'provider-snapshot', collected: { pages: [{ request: {}, response: {} }], providerRows, providerTruncated: true } });
  }
  const archived = async () => (await readIntegrationHealth(env, Date.now() + 10_000)).items
    .filter(item => item.asset === target.asset && item.capability === 'posthog-archive');
  const reports = async () => (await archived()).filter(item => item.reportDate === reportDate);
  expect(await reports()).toEqual(expect.arrayContaining([
    expect.objectContaining({ report: 'exceptions', state: 'healthy', failure: null }),
    expect.objectContaining({ report: 'events', state: 'healthy', failure: null }),
    expect.objectContaining({ report: 'rageclicks', state: 'healthy', failure: null }),
    expect.objectContaining({ report: 'inp-targets', state: 'healthy', failure: null }),
    // Its rows are every segment of the top pages, so its cap cuts the report short.
    expect.objectContaining({ report: 'web-vitals', state: 'failing', failure: 'incomplete-report' }),
  ]));
  expect((await archived()).filter(item => item.report === 'inp-targets' && item.state === 'failing')).toEqual([]);
  await archiveDumpFailure(env.STORE, { monitoring, target, report: 'exceptions', reportDate,
    requestedAt: new Date(NOW + 1).toISOString(), dataState: 'provider-snapshot',
    error: new SignalError('posthog_incomplete_query', 'The query is unfinished.') });
  expect(await reports()).toContainEqual(expect.objectContaining({ report: 'exceptions', state: 'failing', failure: 'incomplete-report' }));
});

it.each([['serp-panel', 7], ['llm-mentions-google', 28], ['llm-mentions-chatgpt', 28]])('reads %s, due every %i days, overdue a day after it fell due, not before', async (report, days) => {
  const hour = 3_600_000;
  await storedPanelRun('last-read', new Date(NOW).toISOString(), { ok: true }, report);
  expect((await panelItem(NOW + days * 24 * hour + 23 * hour, report))?.state).toBe('healthy');
  expect((await panelItem(NOW + (days + 1) * 24 * hour + hour, report))?.state).toBe('stale');
});

it.each(['competitor-terms', 'competitor-questions'])('says nothing about %s before its first run, and judges it after', async (report) => {
  const hour = 3_600_000;
  expect(await panelItem(NOW, report)).toBeUndefined();
  expect(await panelItem(NOW, 'serp-competitors')).toBeDefined();
  await storedPanelRun('first-read', new Date(NOW).toISOString(), { ok: true }, report);
  expect((await panelItem(NOW + hour, report))?.state).toBe('healthy');
  expect((await panelItem(NOW + 29 * 24 * hour + hour, report))?.state).toBe('stale');
});

it('says nothing about ai-mode before its first run, then shows its outcome and never calls it overdue', async () => {
  const hour = 3_600_000;
  expect(await panelItem(NOW, 'ai-mode')).toBeUndefined();
  await storedPanelRun('first-read', new Date(NOW).toISOString(), { ok: true }, 'ai-mode');
  // The report can be switched off at any time, and this page cannot see that.
  for (const later of [hour, 60 * 24 * hour]) expect((await panelItem(NOW + later, 'ai-mode'))?.state).toBe('healthy');
  await storedPanelRun('second-read', new Date(NOW + hour).toISOString(), { ok: false, code: 'http_500' }, 'ai-mode');
  expect((await panelItem(NOW + 2 * hour, 'ai-mode'))?.state).toBe('failing');
});

it('a new environment credential cannot borrow prior collection success', async () => {
  const register = (await getConfigDocument(env, 'config/integrations.json')).body as LaneRegister;
  const google = await resolveGoogleCredential(env);
  const target = googleTargets(google, google.source, googleCredentialResolver(env), register).find(t => t.integration === 'ga4')!;
  await recordSignalSuccess(env, target, { start: '2026-09-10', end: '2026-09-11' }, new Date(NOW).toISOString(), { observations: [], providerRows: 0, dataState: 'final', provisionalFrom: null });
  const result = await readIntegrationHealth(env, Date.now() + 1000);
  expect(result.items.find(i => i.asset === target.asset && i.capability === 'ga4-daily')?.state).toBe('unknown');
});
it('the credit read appears once and remains idle until an actual sweep requests it', async () => {
  const result = await readIntegrationHealth({ ...env, DATAFORSEO_LOGIN: 'test@example.test', DATAFORSEO_PASSWORD: 'fixture' }, Date.now());
  const credit = result.items.filter(i => i.capability === 'dataforseo-credit');
  expect(credit).toHaveLength(1);
  expect(credit[0]?.state).toBe('idle');
});

it('overlapping old daily and new archive requests keep their actual connection', async () => {
  const register = (await getConfigDocument(env, 'config/integrations.json')).body as LaneRegister;
  const google = await resolveGoogleCredential(env);
  const target = googleTargets(google, google.source, googleCredentialResolver(env), register).find(t => t.integration === 'ga4')!;
  const current = await healthConnection(env, 'google');
  const oldTarget = { ...target };
  const oldMonitoring = beginCollection(env.STORE, { ...current, revision: 'previous-connection' });
  const monitoring = beginCollection(env.STORE, current);
  await recordSignalFailure(env, target, { start: '2026-09-10', end: '2026-09-11' }, NOW - 2000, new SignalError('http_403', 'Access refused'), monitoring);
  await recordSignalSuccess(env, oldTarget, { start: '2026-09-10', end: '2026-09-11' }, new Date(NOW - 1000).toISOString(), { observations: [], providerRows: 0, dataState: 'final', provisionalFrom: null }, oldMonitoring);
  const result = await readIntegrationHealth(env, Date.now() + 1000);
  expect(result.items.find(i => i.asset === target.asset && i.capability === 'ga4-daily')?.state).toBe('failing');
});
it('changes Google revision when a referenced service-account key changes', async () => {
  const fields = { GOOGLE_SIGNAL_ACCOUNTS: JSON.stringify({ test: { service_account_binding: 'TEST_GOOGLE_KEY', properties: {} } }) };
  const resolved = { workspaceId: await env.STORE.workspaceId(), connectionId: null, provider: 'google', source: 'env' as const, fields };
  const first = await healthConnection({ ...env, TEST_GOOGLE_KEY: 'first-fixture' } as IngestEnv, 'google', resolved);
  const second = await healthConnection({ ...env, TEST_GOOGLE_KEY: 'second-fixture' } as IngestEnv, 'google', resolved);
  expect(first.revision).not.toBe(second.revision);
});
it('includes the actual Google OAuth app snapshot in the connection identity', async () => {
  const resolved = { workspaceId: await env.STORE.workspaceId(), connectionId: null, provider: 'google', source: 'env' as const, fields: { GOOGLE_OAUTH_REFRESH_TOKEN: 'grant-fixture' } };
  const first = await healthConnection(env, 'google', resolved, ['client-fixture', 'first-fixture']);
  const second = await healthConnection(env, 'google', resolved, ['client-fixture', 'second-fixture']);
  expect(first.revision).not.toBe(second.revision);
});

it('invalidates an older green result when a newer source attempt could not be monitored', async () => {
  const register = (await getConfigDocument(env, 'config/integrations.json')).body as LaneRegister;
  const google = await resolveGoogleCredential(env);
  const target = googleTargets(google, google.source, googleCredentialResolver(env), register).find(t => t.integration === 'ga4')!;
  const monitoring = beginCollection(env.STORE, await healthConnection(env, 'google'));
  const window = { start: '2026-09-10', end: '2026-09-11' };
  await recordSignalSuccess(env, target, window, new Date(NOW - 2000).toISOString(), { observations: [], providerRows: 0, dataState: 'final', provisionalFrom: null }, monitoring);
  const undo = await refuseHealthStates();
  try { await recordSignalFailure(env, target, window, NOW - 1000, new SignalError('http_429', 'Refused'), monitoring); }
  finally { await undo(); }
  expect(collectionMonitoring(monitoring)).toEqual({ monitoringAvailable: false });
  expect(await storedCount('SELECT count(*)::int AS n FROM noticeos.signal_runs WHERE asset_id = $1', [target.asset])).toBe(2);
  const result = await readIntegrationHealth(env, Date.now() + 1000);
  expect(result.items.find(i => i.asset === target.asset && i.capability === 'ga4-daily')?.state).toBe('unknown');
});

it('keeps an unresolved archived failure when an unmonitored source success moves it outside the current plan', async () => {
  const register = (await getConfigDocument(env, 'config/integrations.json')).body as LaneRegister;
  const google = await resolveGoogleCredential(env);
  const target = googleTargets(google, google.source, googleCredentialResolver(env), register).find(t => t.integration === 'ga4')!;
  const monitoring = beginCollection(env.STORE, await healthConnection(env, 'google'));
  const first = (await integrationArchivePlan(env.STORE, target, NOW))[0]!;
  const date = '2026-01-01';
  await archiveDumpFailure(env.STORE, { monitoring, target, report: first.report, reportDate: date, requestedAt: new Date(NOW - 2000).toISOString(), dataState: 'provider-final', error: new SignalError('http_429', 'Refused') });
  await storeArchiveRun({ id: 'unmonitored-recovery', asset: target.asset, integration: target.integration, report: first.report, credential_ref: target.credentialRef,
    property_ref: target.propertyRef, report_date: date, finished_at: new Date(NOW - 1000).toISOString(), data_state: 'provider-final', request_count: 1, object_key: 'object', object_bytes: 10 });
  const result = await readIntegrationHealth(env, Date.now() + 1000);
  expect(result.items.find(i => i.asset === target.asset && i.detail === `${first.report} · ${date}`)?.state).toBe('failing');
  expect(result.events.some(event => event.kind === 'recovered')).toBe(false);
});

it('reports typed archive coverage at the 257-date boundary without inventing a report family', async () => {
  const register = (await getConfigDocument(env, 'config/integrations.json')).body as LaneRegister;
  const google = await resolveGoogleCredential(env);
  const target = googleTargets(google, google.source, googleCredentialResolver(env), register).find(t => t.integration === 'ga4')!;
  const report = (await integrationArchivePlan(env.STORE, target, NOW))[0]!.report;
  const day = (n: number) => new Date(Date.parse('2025-01-01T00:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);
  await storeArchiveRuns(Array.from({ length: 257 }, (_, n) => ({
    id: `failed-date-${n}`, asset: target.asset, integration: target.integration, report, credential_ref: target.credentialRef,
    property_ref: target.propertyRef, report_date: day(n), finished_at: new Date(NOW - 10_000 - n).toISOString(),
    data_state: 'provider-final', status: 'error', error_code: 'http_500', error_message: 'Refused',
  })));
  const result = await readIntegrationHealth(env, Date.now() + 1000);
  const overflow = result.items.filter(i => i.asset === target.asset && i.overflow);
  expect(overflow).toEqual([expect.objectContaining({ state: 'unknown', code: 'monitoring', detail: null, report: null, reportDate: null,
    overflow: { target: expect.stringMatching(/^[a-f0-9]{64}$/), shown: 256, total: 257, atLeast: false, unresolvedFailures: 257 } })]);
  expect(new Set(result.items.filter(i => i.asset === target.asset && i.capability === 'ga4-archive' && !i.overflow).map(i => i.report)))
    .toEqual(new Set((await integrationArchivePlan(env.STORE, target, NOW)).map(item => item.report)));
});

it('keeps independent Bing property overflow identities opaque and distinct', async () => {
  const refs = ['https://meadow.example/', 'https://www.meadow.example/'];
  const day = (n: number) => new Date(Date.parse('2025-01-01T00:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);
  await storeArchiveRuns(refs.flatMap((ref, target) => Array.from({ length: 257 }, (_, n) => ({
    id: `bing-overflow-${target}-${n}`, asset: 'meadow.example', integration: 'bing-webmaster', report: 'rank-traffic',
    credential_ref: 'env:BING_WEBMASTER_API_KEY', property_ref: ref, report_date: day(n), finished_at: new Date(NOW - 10_000 - n).toISOString(),
    data_state: 'provider-snapshot' as const, status: 'error' as const, error_code: 'http_500', error_message: 'Refused',
  }))));
  const result = await readIntegrationHealth(env, Date.now() + 1000);
  const overflow = result.items.filter(item => item.asset === 'meadow.example' && item.capability === 'bing-archive' && item.overflow);
  expect(overflow).toHaveLength(2);
  expect(new Set(overflow.map(item => item.id)).size).toBe(2);
  expect(new Set(overflow.map(item => item.overflow!.target)).size).toBe(2);
  for (const item of overflow) expect(item.overflow).toEqual({ target: expect.stringMatching(/^[a-f0-9]{64}$/),
    shown: 256, total: 257, atLeast: false, unresolvedFailures: 257 });
  expect(JSON.stringify(overflow.map(item => item.overflow))).not.toContain('meadow.example');
});

it('does not let thousands of resolved historical archive dates exhaust current health coverage', async () => {
  const register = (await getConfigDocument(env, 'config/integrations.json')).body as LaneRegister;
  const google = await resolveGoogleCredential(env);
  const target = googleTargets(google, google.source, googleCredentialResolver(env), register).find(t => t.integration === 'ga4')!;
  const monitoring = beginCollection(env.STORE, await healthConnection(env, 'google'));
  const report = (await integrationArchivePlan(env.STORE, target, NOW))[0]!.report;
  await recordCollectedHealth({ target: target, monitoring, attempt: { id: 'archive-template', startedAt: new Date(NOW - 1000).toISOString(), finishedAt: new Date(NOW - 1000).toISOString(), source: 'signal_dump_runs', ok: true, report: 'historical', reportDate: '2020-01-01' } });
  // 2,050 more resolved dates of the template's target, each a target of its own.
  await env.STORE.write((tx) => tx.execute(`WITH template AS (
      SELECT t.provider, t.connection_revision, t.capability, t.asset_id, t.target_id,
             s.attempt_id, s.started_at, s.finished_at, s.outcome, s.evidence_source, s.evidence_id
        FROM noticeos.capability_targets t
        JOIN noticeos.integration_capability_state s ON s.workspace_id = t.workspace_id AND s.target_seq = t.target_seq
       WHERE s.attempt_id = 'archive-template'
    ), made AS (
      INSERT INTO noticeos.capability_targets (workspace_id, provider, connection_revision, capability, asset_id, target_id, family)
      SELECT $1::uuid, provider, connection_revision, capability, asset_id, target_id, format('["historical",%s,"",""]', n)
        FROM template CROSS JOIN generate_series(1, 2050) AS n
      RETURNING target_seq
    )
    INSERT INTO noticeos.integration_capability_state (workspace_id, target_seq, attempt_id, started_at, finished_at, outcome, evidence_source, evidence_id)
    SELECT $1::uuid, made.target_seq, template.attempt_id, template.started_at, template.finished_at, template.outcome, template.evidence_source, template.evidence_id
      FROM made CROSS JOIN template`, [tx.workspaceId]));
  // 2,050 resolved report dates, one stored object between them.
  await storeArchiveRun({ id: 'old-source-object', asset: target.asset, integration: target.integration, report, credential_ref: target.credentialRef,
    property_ref: target.propertyRef, report_date: '2020-01-01', finished_at: new Date(NOW - 3000).toISOString(), data_state: 'provider-final',
    request_count: 1, object_key: 'object', object_bytes: 10 });
  await pgExecute(
    `INSERT INTO noticeos.archive_runs (workspace_id, run_id, asset_id, integration, report, credential_ref, property_ref, report_date,
       requested_at, finished_at, status, data_state, schema_version, provider_rows, request_count, provider_truncated, object_seq, cost_usd, cost_state)
     SELECT r.workspace_id, 'old-source-' || n, r.asset_id, r.integration, r.report, r.credential_ref, r.property_ref, date '2020-01-01' + n,
            r.requested_at, r.finished_at, 'success', 'provider-final', 1, 0, 1, false, r.object_seq, 0, 'reported'
       FROM noticeos.archive_runs r CROSS JOIN generate_series(1, 2050) AS n
      WHERE r.run_id = 'old-source-object'`,
  );
  await recordSignalSuccess(env, target, { start: '2026-09-10', end: '2026-09-11' }, new Date(NOW).toISOString(), { observations: [], providerRows: 0, dataState: 'final', provisionalFrom: null }, monitoring);
  const result = await readIntegrationHealth(env, Date.now() + 1000);
  expect(result.available).toBe(true);
  expect(result.items.some(i => i.asset === target.asset && i.capability === 'ga4-archive' && i.state === 'unknown')).toBe(false);
  expect(result.items.find(i => i.asset === target.asset && i.capability === 'ga4-daily')?.state).toBe('healthy');
});

it('retires a current-state network failure once a later attempt was answered — never a refusal, never a dated archive', async () => {
  const hour = (h: number) => new Date(NOW - (10 - h) * 3_600_000).toISOString();
  const collected = { pages: [{ request: {}, response: { d: [] } }], providerRows: 0, providerTruncated: false };
  const bing = beginCollection(env.STORE, await healthConnection(env, 'bing-webmaster'));
  const site = { asset: 'meadow.example', integration: 'bing-webmaster' as const, credentialRef: 'env:BING_WEBMASTER_API_KEY', propertyRef: 'https://meadow.example/' };
  // Filed under the bare domain: that night's site-list call never came back.
  const standIn = { ...site, propertyRef: 'meadow.example' };
  await archiveDumpFailure(env.STORE, { monitoring: bing, target: standIn, report: 'rank-traffic', reportDate: '2026-09-13', requestedAt: hour(1), dataState: 'provider-snapshot', error: new SignalError('request_failed', 'no answer') });
  await archiveDumpFailure(env.STORE, { monitoring: bing, target: site, report: 'crawl-stats', reportDate: '2026-09-13', requestedAt: hour(1), dataState: 'provider-snapshot', error: new SignalError('bwt_http_400', 'refused') });
  for (const report of ['rank-traffic', 'crawl-stats']) {
    await archiveCollectedDump(env, { monitoring: bing, provider: 'microsoft', target: site, report, reportDate: '2026-09-14', requestedAt: hour(2), dataState: 'provider-snapshot', collected });
  }

  const register = (await getConfigDocument(env, 'config/integrations.json')).body as LaneRegister;
  const google = await resolveGoogleCredential(env);
  const ga4 = googleTargets(google, google.source, googleCredentialResolver(env), register).find(t => t.integration === 'ga4')!;
  const googleMonitoring = beginCollection(env.STORE, await healthConnection(env, 'google'));
  const report = (await integrationArchivePlan(env.STORE, ga4, NOW))[0]!.report;
  await archiveDumpFailure(env.STORE, { monitoring: googleMonitoring, target: ga4, report, reportDate: '2026-01-01', requestedAt: hour(1), dataState: 'revision-window', error: new SignalError('request_failed', 'no answer') });
  await archiveCollectedDump(env, { monitoring: googleMonitoring, provider: 'google', target: ga4, report, reportDate: '2026-01-02', requestedAt: hour(2), dataState: 'revision-window', collected });

  const result = await readIntegrationHealth(env, Date.now() + 1000);
  const item = (detail: string) => result.items.find(i => i.detail === detail);
  // Bing can only answer "now": the later snapshot is the answer to that night.
  expect(item('rank-traffic · 2026-09-13 · meadow.example')).toBeUndefined();
  expect(item('rank-traffic · 2026-09-14 · https://meadow.example/')).toMatchObject({ failure: null, report: 'rank-traffic', reportDate: '2026-09-14' });
  // A refusal stays the provider's story until its own date succeeds.
  expect(item('crawl-stats · 2026-09-13 · https://meadow.example/')).toMatchObject({ state: 'failing', failure: 'provider' });
  // A dated archive is asked again instead, so its failure stays until it is.
  expect(result.items.find(i => i.asset === ga4.asset && i.detail === `${report} · 2026-01-01`)).toMatchObject({ state: 'failing', failure: 'network' });
});
it('uses retained weekly Bing snapshots as collection evidence on their saved property', async () => {
  await putCredential(env, { provider: 'bing-webmaster', fields: { BING_WEBMASTER_API_KEY: 'synthetic-bing-key' } });
  await setConnection('bing-webmaster', { updated_at: new Date(NOW - 3 * 86_400_000).toISOString() });
  const target = { asset: 'meadow.example', integration: 'bing-webmaster' as const,
    credentialRef: 'store:BING_WEBMASTER_API_KEY', propertyRef: 'https://meadow.example/' };
  const at = new Date(NOW - 2 * 86_400_000).toISOString();
  const reportDate = at.slice(0, 10);
  for (const report of ['pages', 'queries']) {
    await archiveCollectedDump(env, { provider: 'microsoft', target, report, reportDate, requestedAt: at,
      dataState: 'provider-snapshot', collected: { pages: [{ request: {}, response: { d: [] } }],
        providerRows: 0, providerTruncated: false } });
  }
  const weekly = (payload: Awaited<ReturnType<typeof readIntegrationHealth>>) => payload.items.filter(
    item => item.asset === target.asset && item.capability === 'bing-archive'
      && (item.report === 'pages' || item.report === 'queries') && item.reportDate === reportDate);
  const readAt = Date.now() + 1_000;
  const current = weekly(await readIntegrationHealth(env, readAt));
  expect(current.map(item => item.state)).toEqual(['healthy', 'healthy']);
  expect(current.every(item => item.lastSuccessAt !== null)).toBe(true);
  expect(weekly(await readIntegrationHealth(env, readAt + 15 * 86_400_000)).map(item => item.state)).toEqual(['stale', 'stale']);
  await setConnection('bing-webmaster', { updated_at: new Date(NOW - 86_400_000).toISOString() });
  expect(weekly(await readIntegrationHealth(env, readAt))).toEqual([]);
});

// The properties a Bing site was saved under come from its daily runs and its
// report runs, one statement over both: this site has daily runs alone.
it('finds a Bing site by the property its daily runs were saved under, when its archive has none', async () => {
  const bing = beginCollection(env.STORE, await healthConnection(env, 'bing-webmaster'));
  const site = { asset: 'meadow.example', integration: 'bing-webmaster' as const, credentialRef: 'env:BING_WEBMASTER_API_KEY', propertyRef: 'https://meadow.example/' };
  await recordSignalSuccess(env, site, { start: '2026-09-13', end: '2026-09-13' }, new Date(NOW - 1000).toISOString(),
    { observations: [], providerRows: 0, dataState: 'final', provisionalFrom: null }, bing);
  const result = await readIntegrationHealth(env, Date.now() + 1000);
  expect(result.items.filter(i => i.asset === 'meadow.example' && i.capability === 'bing-daily').map(i => i.detail))
    .toEqual(['https://meadow.example/']);
});
it('lists a Bing site\'s saved properties once each, in text order, from both kinds of run', async () => {
  const bing = beginCollection(env.STORE, await healthConnection(env, 'bing-webmaster'));
  const site = { asset: 'meadow.example', integration: 'bing-webmaster' as const, credentialRef: 'env:BING_WEBMASTER_API_KEY', propertyRef: 'https://meadow.example/' };
  const collected = { pages: [{ request: {}, response: { d: [] } }], providerRows: 0, providerTruncated: false };
  await storeSignalRun({ id: 'daily-www', asset: 'meadow.example', integration: 'bing-webmaster', property_ref: 'https://www.meadow.example/', finished_at: new Date(NOW - 3000).toISOString() });
  // A failure filed under the bare domain between the two: both addresses stay, it does not.
  await storeSignalRun({ id: 'daily-stand-in', asset: 'meadow.example', integration: 'bing-webmaster', property_ref: 'meadow.example', finished_at: new Date(NOW - 2500).toISOString(), status: 'error', error_code: 'request_timeout' });
  await storeSignalRun({ id: 'daily-bare', asset: 'meadow.example', integration: 'bing-webmaster', property_ref: 'https://meadow.example/', finished_at: new Date(NOW - 2000).toISOString() });
  await archiveCollectedDump(env, { monitoring: bing, provider: 'microsoft', target: site, report: 'rank-traffic', reportDate: '2026-09-14', requestedAt: new Date(NOW - 1000).toISOString(), dataState: 'provider-snapshot', collected });
  const result = await readIntegrationHealth(env, Date.now() + 1000);
  expect(result.items.filter(i => i.asset === 'meadow.example' && i.capability === 'bing-daily').map(i => i.detail))
    .toEqual(['https://meadow.example/', 'https://www.meadow.example/']);
});
const BING_FULL = 'https://meadow.example/';
// Where the Bing collectors file a failure when no verified address is known.
const BING_BARE = 'meadow.example';
const BING_DAILY_REPORTS = ['rank-traffic', 'crawl-stats', 'crawl-issues', 'feeds'];
const BING_WEEKLY_REPORTS = ['pages', 'queries'];
/** meadow.example's Bing collections under one long-standing connection, saved
 * and observed as its two jobs save them. A `code` makes the attempt a failure. */
async function bingSite() {
  await putCredential(env, { provider: 'bing-webmaster', fields: { BING_WEBMASTER_API_KEY: 'synthetic-bing-key' } });
  await setConnection('bing-webmaster', { updated_at: new Date(NOW - 90 * 86_400_000).toISOString() });
  let monitoring = beginCollection(env.STORE, await healthConnection(env, 'bing-webmaster'));
  const target = (propertyRef: string) => ({ asset: 'meadow.example', integration: 'bing-webmaster' as const, credentialRef: 'store:BING_WEBMASTER_API_KEY', propertyRef });
  const at = (daysAgo: number) => new Date(NOW - daysAgo * 86_400_000).toISOString();
  return {
    async replaceKey(daysAgo: number) {
      await putCredential(env, { provider: 'bing-webmaster', fields: { BING_WEBMASTER_API_KEY: 'synthetic-replacement-key' } });
      await setConnection('bing-webmaster', { updated_at: at(daysAgo) });
      monitoring = beginCollection(env.STORE, await healthConnection(env, 'bing-webmaster'));
    },
    /** One run of both jobs on one address. */
    async collect(ref: string, daysAgo: number, code?: string) {
      await this.daily(ref, daysAgo, code);
      await this.archive(ref, daysAgo, [...BING_DAILY_REPORTS, ...BING_WEEKLY_REPORTS], code);
    },
    async daily(ref: string, daysAgo: number, code?: string) {
      const window = { start: at(daysAgo).slice(0, 10), end: at(daysAgo).slice(0, 10) };
      if (code) await recordSignalFailure(env, target(ref), window, Date.parse(at(daysAgo)), new SignalError(code, 'Synthetic failure'), monitoring);
      else await recordSignalSuccess(env, target(ref), window, at(daysAgo), { observations: [], providerRows: 0, dataState: 'final', provisionalFrom: null }, monitoring);
    },
    async archive(ref: string, daysAgo: number, reports: string[], code?: string) {
      for (const report of reports) {
        const run = { monitoring, target: target(ref), report, reportDate: at(daysAgo).slice(0, 10), requestedAt: at(daysAgo), dataState: 'provider-snapshot' as const };
        if (code) await archiveDumpFailure(env.STORE, { ...run, error: new SignalError(code, 'Synthetic failure') });
        else await archiveCollectedDump(env, { ...run, provider: 'microsoft', collected: { pages: [{ request: {}, response: { d: [] } }], providerRows: 0, providerTruncated: false } });
      }
    },
    /** Each Bing item as its report ('daily' for the daily job), address and state. */
    async health() {
      const { items } = await readIntegrationHealth(env, Date.now() + 1000);
      return items.filter(item => item.asset === 'meadow.example' && (item.capability === 'bing-daily' || item.capability === 'bing-archive'))
        .map(item => `${item.report ?? 'daily'} ${item.detail?.split(' · ').at(-1)} ${item.state}`).sort();
    },
  };
}
const bingStates = (ref: string, state: string, reports: string[]) => reports.map(report => `${report} ${ref} ${state}`);
const ALL_BING = ['daily', ...BING_DAILY_REPORTS, ...BING_WEEKLY_REPORTS];

it('lists no bare-domain Bing item once the full address has collected since the failure filed there', async () => {
  const bing = await bingSite();
  // One day's site list never came back for the archive job, with no weekly report due.
  await bing.archive(BING_BARE, 20, BING_DAILY_REPORTS, 'request_failed');
  await bing.archive(BING_FULL, 5, BING_WEEKLY_REPORTS);
  await bing.daily(BING_FULL, 0.5);
  await bing.archive(BING_FULL, 0.4, BING_DAILY_REPORTS);
  expect(await bing.health()).toEqual(bingStates(BING_FULL, 'healthy', ALL_BING).sort());
});
it('clears every bare-domain Bing failure on the first later success, weekly reports alone included', async () => {
  const bing = await bingSite();
  await bing.daily(BING_BARE, 20, 'bwt_site_unverified');
  await bing.archive(BING_BARE, 20, [...BING_DAILY_REPORTS, ...BING_WEEKLY_REPORTS], 'bwt_site_unverified');
  await bing.archive(BING_FULL, 5, BING_WEEKLY_REPORTS);
  const health = await bing.health();
  expect(health.filter(item => item.includes(` ${BING_BARE} `))).toEqual([]);
  expect(health).toEqual(expect.arrayContaining(bingStates(BING_FULL, 'healthy', BING_WEEKLY_REPORTS)));
});
it.each([
  ['a refused key', 'bwt_http_401'],
  ['an unavailable site list', 'request_timeout'],
  ['a site no longer verified', 'bwt_site_unverified'],
])('keeps %s failing under the bare domain until the full address collects again', async (_, code) => {
  const bing = await bingSite();
  await bing.archive(BING_FULL, 5, BING_WEEKLY_REPORTS);
  await bing.daily(BING_FULL, 1.5);
  await bing.archive(BING_FULL, 1.4, BING_DAILY_REPORTS);
  await bing.daily(BING_BARE, 0.5, code);
  await bing.archive(BING_BARE, 0.4, BING_DAILY_REPORTS, code);
  // The weekly reports were not due, so nothing was asked for them: they are not "never run".
  expect(await bing.health()).toEqual([
    ...bingStates(BING_FULL, 'healthy', ALL_BING),
    ...bingStates(BING_BARE, 'failing', ['daily', ...BING_DAILY_REPORTS]),
  ].sort());

  await bing.daily(BING_FULL, 0.1);
  expect((await bing.health()).filter(item => item.includes(` ${BING_BARE} `))).toEqual([]);
});
it('shows only the newest bare-domain Bing failure, not one an earlier collection already answered', async () => {
  const bing = await bingSite();
  await bing.daily(BING_BARE, 20, 'bwt_http_401');
  await bing.archive(BING_BARE, 20, BING_DAILY_REPORTS, 'bwt_http_401');
  await bing.archive(BING_FULL, 5, BING_WEEKLY_REPORTS);
  await bing.daily(BING_FULL, 0.5);
  await bing.archive(BING_BARE, 0.4, ['feeds'], 'bwt_http_401');
  expect((await bing.health()).filter(item => item.includes(` ${BING_BARE} `))).toEqual(bingStates(BING_BARE, 'failing', ['feeds']));
});
const BING_WWW = 'https://www.meadow.example/';
it('lists only the new Bing address once the key was replaced and another address collected with it', async () => {
  const bing = await bingSite();
  await bing.collect(BING_WWW, 1.2);
  await bing.replaceKey(1);
  // Until something is collected with the new key, the old address is the only one known.
  expect(await bing.health()).toEqual(bingStates(BING_WWW, 'never-run', ALL_BING).sort());
  await bing.collect(BING_FULL, 0.5);
  expect(await bing.health()).toEqual(bingStates(BING_FULL, 'healthy', ALL_BING).sort());
});
it('lists only the new Bing address once the old one has been left alone long enough to be overdue', async () => {
  const bing = await bingSite();
  await bing.collect(BING_WWW, 4);
  await bing.collect(BING_FULL, 2.5);
  // One missed run is not a move yet.
  expect((await bing.health()).filter(item => item.includes(BING_WWW))).toHaveLength(ALL_BING.length);
  await bing.collect(BING_FULL, 0.5);
  expect(await bing.health()).toEqual(bingStates(BING_FULL, 'healthy', ALL_BING).sort());
});
it('lists two Bing addresses that are both still collected, also after a new key', async () => {
  const bing = await bingSite();
  for (const daysAgo of [4, 0.9]) for (const ref of [BING_WWW, BING_FULL]) await bing.collect(ref, daysAgo);
  const both = [...bingStates(BING_FULL, 'healthy', ALL_BING), ...bingStates(BING_WWW, 'healthy', ALL_BING)].sort();
  expect(await bing.health()).toEqual(both);
  await bing.replaceKey(0.8);
  await bing.collect(BING_WWW, 0.5);
  await bing.collect(BING_FULL, 0.4);
  expect(await bing.health()).toEqual(both);
});
it.each([[BING_WWW, BING_FULL], [BING_FULL, BING_WWW]])('keeps a current failure under %s visible while %s collects', async (failing, healthy) => {
  const bing = await bingSite();
  await bing.collect(healthy, 1.5);
  await bing.replaceKey(1);
  await bing.collect(failing, 0.6, 'bwt_http_401');
  await bing.collect(healthy, 0.5);
  expect(await bing.health()).toEqual([
    ...bingStates(failing, 'failing', ALL_BING), ...bingStates(healthy, 'healthy', ALL_BING)].sort());
});
it('lists no bare-domain Bing item for an AI report imported by hand', async () => {
  const bing = await bingSite();
  await bing.archive(BING_FULL, 5, BING_WEEKLY_REPORTS);
  await bing.daily(BING_FULL, 0.5);
  await bing.archive(BING_FULL, 0.4, BING_DAILY_REPORTS);
  await storeArchiveRun({ id: 'ai-import', asset: 'meadow.example', integration: 'bing-webmaster', report: 'ai-overview', credential_ref: BING_AI_CREDENTIAL_REF,
    property_ref: BING_BARE, report_date: new Date(NOW).toISOString().slice(0, 10), finished_at: new Date(NOW).toISOString() });
  expect(await bing.health()).toEqual(bingStates(BING_FULL, 'healthy', ALL_BING).sort());
});
it('keeps the bare domain as the Bing inventory of a site no full address was collected for', async () => {
  const bing = await bingSite();
  expect(await bing.health()).toEqual(bingStates(BING_BARE, 'never-run', ALL_BING).sort());
  await bing.daily(BING_BARE, 0.5, 'bwt_site_unverified');
  await bing.archive(BING_BARE, 0.4, BING_DAILY_REPORTS, 'bwt_site_unverified');
  expect(await bing.health()).toEqual([
    ...bingStates(BING_BARE, 'failing', ['daily', ...BING_DAILY_REPORTS]),
    ...bingStates(BING_BARE, 'never-run', BING_WEEKLY_REPORTS),
  ].sort());
});
it('reads a mapped Bing site under its mapping alone, whatever was saved under other addresses', async () => {
  const bing = await bingSite();
  await bing.daily(BING_FULL, 1.5);
  await bing.daily(BING_BARE, 0.5, 'bwt_site_unverified');
  const mapped = 'https://www.meadow.example/';
  const config = structuredClone((await getConfigDocument(env, 'config/integrations.json')).body) as LaneRegister;
  config.assets['meadow.example'] = { ...config.assets['meadow.example'], 'bing-webmaster': { ...config.assets['meadow.example']?.['bing-webmaster'], siteUrl: mapped } };
  await seedConfigDocuments(env, { documents: { 'config/integrations.json': config }, actor: 'test', force: ['config/integrations.json'], reason: 'test' });
  expect(await bing.health()).toEqual(bingStates(mapped, 'never-run', ALL_BING).sort());
});
it('shows no PostHog network failure once the next healthy run has asked the lost window again', async () => {
  await putCredential(env, { provider: 'posthog', fields: { POSTHOG_KEYS: JSON.stringify({ 'meadow.example': 'phx_health_read_fixture' }) } });
  // Connected long before the dark night.
  await setConnection('posthog', { updated_at: '2026-09-01T00:00:00.000Z' });
  const register = (await getConfigDocument(env, 'config/integrations.json')).body as LaneRegister;
  /** PostHog as the world sees it: the reference sites always answer, PostHog
   * only when `up` — a project in New York with nothing counted yet. */
  const posthog = (up: boolean): typeof fetch => (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if ((EGRESS_BEACONS as readonly string[]).includes(url)) return new Response('h=1');
    if (!up) throw new Error(WORKERD_TRANSPORT_ERROR);
    return init?.method === 'GET' ? Response.json({ id: 424242, timezone: 'America/New_York' }) : Response.json({ results: [] });
  }) as typeof fetch;
  const network = (payload: Awaited<ReturnType<typeof readIntegrationHealth>>) =>
    payload.items.filter(i => i.provider === 'posthog' && i.failure === 'network');

  // PostHog never answered, so every window ending 09-13 failed at the network.
  await runPosthogDumps(env, { nowMs: Date.parse('2026-09-14T12:30:00.000Z'), fetchImpl: posthog(false), laneRegister: register });
  // Read on today's clock: an attempt finishes when the test runs, and a read
  // dated before that would not count it yet.
  const stuck = await readIntegrationHealth(env, Date.now() + 1000);
  expect(network(stuck).map(i => i.detail).sort()).toEqual(POSTHOG_FAMILIES.map(family => `${family} · 2026-09-13`).sort());
  expect(network(stuck).every(i => i.state === 'failing')).toBe(true);

  // The next healthy run asks those windows again beside its own.
  const next = await runPosthogDumps(env, { nowMs: Date.parse('2026-09-15T12:30:00.000Z'), fetchImpl: posthog(true), laneRegister: register });
  expect(next.retried).toBe(POSTHOG_FAMILIES.length);
  const after = await readIntegrationHealth(env, Date.now() + 1000);
  expect(network(after)).toEqual([]);
  // Each family reads by today's window, not the one re-collected beside it,
  // and nothing about the lost night is left on the page.
  const items = after.items.filter(i => i.provider === 'posthog' && i.capability === 'posthog-archive');
  expect(items.map(i => i.detail).sort()).toEqual(POSTHOG_FAMILIES.map(family => `${family} · 2026-09-14`).sort());
  expect(items.every(i => i.failure === null)).toBe(true);
});

it('uses the saved realtime schedule pause and removes the retired hourly obligation', async () => {
  await env.STORE.write(tx => tx.execute(`INSERT INTO noticeos.config_documents
    (workspace_id, document_key, body, version, updated_at, updated_by)
    VALUES ($1::uuid,'constants',$2::json,1,now(),'fixture')
    ON CONFLICT(workspace_id,document_key) DO UPDATE SET body=excluded.body, version=noticeos.config_documents.version+1`,
  [tx.workspaceId, JSON.stringify({ schedules: { 'ga4-realtime': { enabled: false, cron: '* * * * *' } } })]));
  forgetConfigCache();
  const result = await readIntegrationHealth(env, NOW);
  const realtime = result.items.filter(item => item.capability === 'ga4-realtime' && item.asset);
  expect(realtime.length).toBeGreaterThan(0);
  expect(realtime.every(item => item.state === 'paused')).toBe(true);
  expect(result.items.some(item => item.capability === 'ga4-hourly')).toBe(false);
});

it('keeps manual briefing inference idle and ignores retired schedule pauses', async () => {
  const target = { ...env, NOTICEOS_WORKSPACE_PROFILE: 'standalone' };
  expect(await putCredential(target, { provider: 'local-model', fields: {
    LOCAL_MODEL_BASE_URL: 'http://127.0.0.1:1234/v1', LOCAL_MODEL_ID: 'synthetic-model',
  } })).toMatchObject({ ok: true });
  const connection = await healthConnection(target, 'local-model');
  await observeIntegration(target, connection, { capability: 'local-model-discovery', observedAt: new Date(NOW).toISOString(), ok: true });
  expect((await readIntegrationHealth(target, NOW)).items.find(item => item.capability === 'portfolio-brief')).toMatchObject({ state: 'idle', lastSuccessAt: null, lastAttemptAt: null });
  const noInference = await target.STORE.read(tx => tx.query(
    "SELECT 1 FROM noticeos.integration_capability_state s JOIN noticeos.capability_targets t USING(workspace_id,target_seq) WHERE t.capability = 'portfolio-brief'"));
  expect(noInference).toHaveLength(0);
  await observeIntegration(target, connection, { capability: 'portfolio-brief', observedAt: new Date(NOW).toISOString(), ok: true });
  expect((await readIntegrationHealth(target, NOW + 20 * 60_000)).items.find(item => item.capability === 'portfolio-brief')).toMatchObject({ state: 'idle', lastSuccessAt: new Date(NOW).toISOString() });
  expect((await readIntegrationHealth(target, NOW + 181 * 60_000)).items.find(item => item.capability === 'portfolio-brief')).toMatchObject({ state: 'idle', lastSuccessAt: new Date(NOW).toISOString() });
  await observeIntegration(target, connection, { capability: 'portfolio-brief', observedAt: new Date(NOW + 182 * 60_000).toISOString(), ok: false, code: 'provider' });
  expect((await readIntegrationHealth(target, NOW + 183 * 60_000)).items.find(item => item.capability === 'portfolio-brief')).toMatchObject({ state: 'failing' });
  await target.STORE.write(tx => tx.execute(`INSERT INTO noticeos.config_documents
    (workspace_id, document_key, body, version, updated_at, updated_by)
    VALUES ($1::uuid,'constants',$2::json,1,now(),'fixture')
    ON CONFLICT(workspace_id,document_key) DO UPDATE SET body=excluded.body, version=noticeos.config_documents.version+1`,
  [tx.workspaceId, JSON.stringify({ schedules: { 'portfolio-brief': { enabled: false, cron: '35 * * * *' } } })]));
  forgetConfigCache();
  const after = await readIntegrationHealth(target, NOW + 184 * 60_000);
  expect(after.items.find(item => item.capability === 'portfolio-brief')).toMatchObject({ state: 'failing' });
  expect(after.items.find(item => item.capability === 'local-model-discovery')).toMatchObject({ state: 'idle' });
});

const DAY = 86_400_000;
const journey = (id: string, label: string, eventName: string): JourneyDefinition => ({
  id, label, kind: 'funnel', status: 'active', goal: label, version: 1,
  steps: [{ id: 'view', label: 'View', alternatives: [{ eventName: 'page_view' }] }, { id: 'finish', label, alternatives: [{ eventName }] }],
});
/** A site with saved journeys, its collector and its journey status lines.
 * `answers` gives what Google returns per journey's last event: a count, null
 * for an answer without counts, or 'refused' for a refused request. */
async function journeySite(definitions: readonly JourneyDefinition[]) {
  const register = (await getConfigDocument(env, 'config/integrations.json')).body as LaneRegister;
  const google = await resolveGoogleCredential(env);
  const target = googleTargets(google, google.source, googleCredentialResolver(env), register).find(t => t.integration === 'ga4')!;
  const save = async (next: readonly JourneyDefinition[]) => {
    await forgetConfigDocuments(['config/value-events.json']);
    forgetConfigCache();
    await seedConfigDocuments(env, { documents: { 'config/value-events.json': { assets: { [target.asset]: { journeys: next } } } }, actor: 'test' });
    forgetConfigCache();
  };
  await save(definitions);
  const monitoring = beginCollection(env.STORE, await healthConnection(env, 'google'));
  const collect = async (nowMs: number, answers: Record<string, number | null | 'refused'>) => {
    const shared = { monitoring, target, requestedAt: new Date(nowMs).toISOString(), dataState: 'revision-window' as const };
    return runGa4Journeys({ env, target, definitions, nowMs, accessToken: 'test-token', budget: { remaining: 96 }, quota: async () => {},
      fetchImpl: async (url, init) => {
        if (String(url).endsWith(':runReport')) return Response.json({ metricHeaders: [{ name: 'activeUsers' }], rows: [{ metricValues: [{ value: '500' }] }] });
        const answer = Object.entries(answers).find(([event]) => String(init?.body).includes(event))![1];
        if (answer === 'refused') return Response.json({ error: { message: 'That parameter is not supported.' } }, { status: 400 });
        return Response.json({ funnelTable: { dimensionHeaders: [{ name: 'funnelStepName' }], metricHeaders: [{ name: 'activeUsers' }],
          rows: [['1. view', '100'], ...(answer === null ? [] : [['2. finish', String(answer)]])].map(([name, value]) => ({ dimensionValues: [{ value: name }], metricValues: [{ value }] })) } });
      },
      archive: (report, reportDate, dump) => archiveCollectedDump(env, { ...shared, provider: 'google', report, reportDate, collected: dump }),
      reuse: async () => { throw new Error('Nothing is reused here'); },
      failed: (report, reportDate, error) => archiveDumpFailure(env.STORE, { ...shared, report, reportDate, error: error as SignalError }) });
  };
  // A saved run finishes at the real time, so it is read from just after now.
  const lines = async (nowMs = Date.now() + 1000) => (await readIntegrationHealth(env, nowMs)).items
    .filter(item => item.asset === target.asset && item.report?.startsWith('journeys-'));
  return { target, monitoring, save, collect, lines };
}

it('shows one line per saved journey, never collected at first, and keeps yesterday\'s until today\'s run', async () => {
  const planned: JourneyDefinition = { ...journey('later', 'Later', 'later'), status: 'planned' };
  const site = await journeySite([journey('signup', 'Sign up', 'sign_up'), planned]);
  const yesterday = NOW - DAY;
  expect(await site.lines(NOW)).toEqual([expect.objectContaining({ capability: 'ga4-archive', report: 'journeys-signup', state: 'never-run', lastSuccessAt: null })]);

  expect(await site.collect(yesterday, { sign_up: 25 })).toHaveLength(12);
  const [line, ...others] = await site.lines();
  expect(others).toEqual([]);
  expect(line).toMatchObject({ report: 'journeys-signup', state: 'healthy', failure: null, lastAttemptAt: new Date(yesterday).toISOString() });
  expect(line!.lastSuccessAt).not.toBeNull();
  expect(line!.detail).toBe(`Sign up · ${line!.reportDate}`);
  expect(line).not.toHaveProperty('withoutCounts');
  // No collection since then is overdue, never a quiet pass.
  expect((await site.lines(NOW + 5 * DAY))[0]).toMatchObject({ state: 'stale' });
});

// A finished week is first due on a Tuesday, so on that day Monday's run has 11 of the 12 periods.
it.each([
  ['Monday', '2026-12-28T12:00:00Z', 12],
  ['Tuesday', '2026-12-29T12:00:00Z', 11],
])('keeps a refused journey apart from one collected without complete counts, read on a %s', async (_day, now, withoutCounts) => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(now) });
  const site = await journeySite([journey('signup', 'Sign up', 'sign_up'), journey('save', 'Save', 'plan_save'), journey('buy', 'Buy', 'purchase')]);
  await site.collect(Date.now() - DAY, { sign_up: 25, plan_save: null, purchase: 'refused' });
  const lines = new Map((await site.lines()).map(line => [line.report, line]));
  expect(lines.get('journeys-signup')).toMatchObject({ state: 'healthy', failure: null });
  expect(lines.get('journeys-signup')).not.toHaveProperty('withoutCounts');
  expect(lines.get('journeys-save')).toMatchObject({ state: 'healthy', failure: null, withoutCounts });
  expect(lines.get('journeys-buy')).toMatchObject({ state: 'failing', lastSuccessAt: null });
  expect(lines.get('journeys-buy')!.failure).not.toBeNull();
});

it('clears a journey\'s failure on the next day\'s success, though its failed rolling periods are never asked again', async () => {
  const site = await journeySite([journey('signup', 'Sign up', 'sign_up')]);
  await site.collect(NOW - DAY, { sign_up: 'refused' });
  expect((await site.lines())[0]).toMatchObject({ state: 'failing' });
  await site.collect(NOW - 1000, { sign_up: 25 });
  expect((await site.lines())[0]).toMatchObject({ state: 'healthy', failure: null });
});

it('never shows a superseded definition\'s failures, however many are stored', async () => {
  const old = journey('signup', 'Sign up', 'sign_up');
  const site = await journeySite([old]);
  await site.collect(NOW - DAY, { sign_up: 'refused' });
  // Every failed day leaves reports under names no later run asks for again.
  const { monitoring, target } = site;
  const at = new Date(NOW - DAY).toISOString();
  await Promise.all(Array.from({ length: 260 }, (_, n) => recordCollectedHealth({ target, monitoring, attempt: { id: `old-${n}`, startedAt: at, finishedAt: at,
    source: 'signal_dump_runs', ok: false, code: 'ga4_journey_400', report: `journeys-${n.toString(16).padStart(64, '0')}`, reportDate: '2026-01-01' } })));
  await site.save([{ ...old, version: 2, steps: [old.steps[0]!, { ...old.steps[1]!, alternatives: [{ eventName: 'account_created' }] }] }]);
  const items = (await readIntegrationHealth(env, Date.now() + 1000)).items.filter(item => item.asset === target.asset && item.capability === 'ga4-archive');
  expect(items.filter(item => item.overflow)).toEqual([]);
  expect(items.filter(item => item.state === 'failing')).toEqual([]);
  expect(items.filter(item => item.report?.startsWith('journeys-'))).toEqual([expect.objectContaining({ report: 'journeys-signup', state: 'never-run' })]);
});

it('looks for a journey under the report names its collector saves', async () => {
  const definitions = [journey('signup', 'Sign up', 'sign_up')];
  const site = await journeySite(definitions);
  const collected = (await site.collect(NOW - DAY, { sign_up: 25 })).map(({ report, reportDate }) => `${report} ${reportDate}`);
  const [plan] = await journeyArchivePlans(env.STORE, site.target, definitions, NOW - DAY);
  expect(plan!.periods.map(([due]) => `${due!.report} ${due!.date}`)).toEqual(collected);
});
