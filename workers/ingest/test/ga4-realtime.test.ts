import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { javascriptInstant, openWorkspaceStore } from '@noticeos/postgres';
import { forgetConfigCache } from '../src/config-store.js';
import { putCredential } from '../src/credentials.js';
import { readGa4CoreReport } from '../src/ga4-core.js';
import { parseGa4MinuteRows, runGa4Realtime, runHostedLiveTraffic, readGa4Realtime, refreshGa4Comparisons } from '../src/ga4-realtime.js';
import { archiveAsset, asOwner, pgRows, reset, storedCount, storedHealthEvents } from './helpers.js';
import { REALTIME_ATTEMPT_EVIDENCE } from '@noticeos/contract';
import { LONGEST_CACHED_READ_MS } from '@noticeos/contract/provider-requests';

const NOW = Date.parse('2026-07-29T12:00:00.000Z');
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
interface QuotaFixture { realtime?: unknown }
interface MinutesFixture { rows?: Array<[string, string]>; body?: unknown; status?: number }
const MINUTE_ROWS: Array<[string, string]> = [['00', '3'], ['01', '5'], ['04', '2'], ['12', '1'], ['29', '4']];
const isMinutesRequest = (body: string) => body.includes('"minutesAgo"');
function realtimeFetch(status = 200, quota: QuotaFixture = {}, _unused = {}, minutes: MinutesFixture = {}) {
  const calls: Array<{ url: string; body: string }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = String(init?.body ?? '');
    calls.push({ url, body });
    if (url === TOKEN_URL) return Response.json({ access_token: 'synthetic-realtime-token', expires_in: 3600 });
    if (url.endsWith(':runReport')) return Response.json({ dimensionHeaders: [{ name: 'dateHourMinute' }], metricHeaders: [{ name: 'activeUsers' }], rows: [], rowCount: 0, metadata: { timeZone: 'UTC' } });
    if (!url.endsWith(':runRealtimeReport')) throw new Error(`unexpected provider read: ${url}`);
    if (status !== 200) return Response.json({ error: { message: 'GA4 access denied' } }, { status });
    if (isMinutesRequest(body)) return Response.json(minutes.body ?? {
      dimensionHeaders: [{ name: 'minutesAgo' }], metricHeaders: [{ name: 'activeUsers' }],
      rows: (minutes.rows ?? MINUTE_ROWS).map(([minute, users]) => ({ dimensionValues: [{ value: minute }], metricValues: [{ value: users }] })),
      ...(quota.realtime === undefined ? {} : { propertyQuota: quota.realtime }),
    }, { status: minutes.status ?? 200 });
    return Response.json({ dimensionHeaders: [{ name: 'dateRange' }], metricHeaders: [{ name: 'activeUsers' }],
      rows: [['last_5_minutes', '7'], ['last_30_minutes', '26']].map(([range, users]) => ({ dimensionValues: [{ value: range }], metricValues: [{ value: users }] })),
      ...(quota.realtime === undefined ? {} : { propertyQuota: quota.realtime }),
    });
  };
  return { fetchImpl, calls };
}
beforeEach(reset);

describe('scheduled GA4 realtime collection', () => {
  it('removes readings older than nine days as it adds new ones, and still collects when it may not', async () => {
    const run = (nowMs: number, over: Partial<typeof env> = {}) => runGa4Realtime({ ...env, ...over }, { nowMs, fetchImpl: realtimeFetch().fetchImpl, tokenCache: null });
    const kept = async () => (await pgRows<{ at: string }>('SELECT DISTINCT observed_at AS at FROM noticeos.realtime_traffic_readings ORDER BY 1'))
      .map(row => (Date.parse(javascriptInstant(row.at)) - NOW) / 86_400_000);
    for (const day of [-10, -8]) await run(NOW + day * 86_400_000);
    expect(await kept()).toEqual([-10, -8]);
    // An installation whose migration has not run refuses the delete.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const refusing: typeof env.STORE = { ...env.STORE, write: work => env.STORE.write(tx => work({ ...tx,
      execute: (sql, params) => sql.startsWith('DELETE FROM noticeos.realtime_traffic_readings') ? Promise.reject(new Error('permission denied')) : tx.execute(sql, params) })) };
    const refused = await run(NOW - 60_000, { STORE: refusing });
    expect(refused.assets.map(asset => asset.status)).toEqual(['success', 'success']);
    expect(refused).toMatchObject({ unrecordedFailure: false });
    expect(warn).toHaveBeenCalledWith('ga4_realtime_readings_unswept');
    expect(await kept()).toHaveLength(3);
    expect((await run(NOW)).assets.map(asset => asset.status)).toEqual(['success', 'success']);
    expect(await kept()).toEqual([-8, -60_000 / 86_400_000, 0]);
  });

  it('adds no rows from hosted collection or a manual refresh', async () => {
    await putCredential(env, { provider: 'google', fields: { GOOGLE_SIGNAL_ACCOUNTS: env.GOOGLE_SIGNAL_ACCOUNTS! } });
    const legacy = realtimeFetch();
    const options = { fetchImpl: legacy.fetchImpl, nowMs: NOW, tokenCache: null };
    const stored = () => Promise.all([
      storedCount('SELECT count(*)::int AS n FROM noticeos.realtime_traffic_readings'),
      storedCount('SELECT count(*)::int AS n FROM noticeos.traffic_comparison_reports'),
    ]);
    await runGa4Realtime(env, options);
    expect(legacy.calls.filter(call => call.url.endsWith(':runRealtimeReport'))).toHaveLength(4);
    expect(legacy.calls.filter(call => call.url.endsWith(':runReport'))).toHaveLength(4);
    expect(await stored()).toEqual([2, 2]);

    const hosted = { ...env, NOTICEOS_WORKSPACE_PROFILE: 'hosted' };
    const customer = realtimeFetch();
    const later = { ...options, nowMs: NOW + 3_600_000, fetchImpl: customer.fetchImpl };
    expect((await runGa4Realtime(hosted, later)).assets).toEqual([]);
    expect(await refreshGa4Comparisons(hosted, later)).toEqual([]);
    expect(customer.calls).toEqual([]);
    expect(await stored()).toEqual([2, 2]);
  });

  it('keeps reading both live reports in successive clock minutes during Core quota backoff', async () => {
    await readGa4CoreReport(env.STORE, '123456', async () =>
      Response.json({ error: { message: 'Exhausted server errors quota.' } }, { status: 429 }),
    {}, { clock: () => NOW, lane: 'google-signals', maxBytes: 1024 });

    const fixture = realtimeFetch();
    const options = { fetchImpl: fixture.fetchImpl, tokenCache: new Map(), responseCache: await caches.open(crypto.randomUUID()) };
    const first = await runGa4Realtime(env, { ...options, nowMs: NOW + 5_000 });
    const second = await runGa4Realtime(env, { ...options, nowMs: NOW + 60_000 });
    expect(first.assets[0]?.status).toBe('success');
    expect(second.assets[0]).toMatchObject({ status: 'success', observedAt: new Date(NOW + 60_000).toISOString() });
    expect(fixture.calls.filter(call => call.url.endsWith('123456:runRealtimeReport'))).toHaveLength(4);
    expect(fixture.calls.filter(call => call.url.endsWith('123456:runReport'))).toHaveLength(0);
    expect(fixture.calls.filter(call => call.url.endsWith('654321:runReport'))).toHaveLength(2);
  });

  it('does not count cached network failures as new checks or erase the retained reading', async () => {
    let failed = false;
    const synthetic = realtimeFetch();
    const fetchImpl: typeof fetch = async (input, init) => {
      if (failed && String(input).endsWith(':runRealtimeReport')) throw new TypeError('synthetic network failure');
      return synthetic.fetchImpl(input, init);
    };
    const options = { fetchImpl, tokenCache: new Map(), responseCache: await caches.open(crypto.randomUUID()) };
    await runGa4Realtime(env, { ...options, nowMs: NOW });
    failed = true;
    const first = await runGa4Realtime(env, { ...options, nowMs: NOW + 60_000 });
    expect(first.assets.every(asset => asset.status === 'error' && asset.reconnecting)).toBe(true);
    await runGa4Realtime(env, { ...options, nowMs: NOW + 70_000 });
    const replay = await runGa4Realtime(env, { ...options, nowMs: NOW + 80_000 });
    expect(replay.assets.every(asset => asset.observedAt === new Date(NOW + 60_000).toISOString())).toBe(true);
    const raw = (await storedHealthEvents()).filter(event => event.evidence_source === REALTIME_ATTEMPT_EVIDENCE);
    expect(raw).toHaveLength(2);
    expect(new Set(raw.map(event => event.recorded_at))).toEqual(new Set([new Date(NOW + 60_000).toISOString()]));
    expect((await storedHealthEvents()).filter(event => event.capability === 'ga4-realtime' && event.evidence_source !== REALTIME_ATTEMPT_EVIDENCE)).toEqual([]);
    expect((await readGa4Realtime(env, NOW + 80_000)).assets[0]).toMatchObject({ status: 'success', observedAt: new Date(NOW).toISOString(), activeUsers5m: 7 });
    await runGa4Realtime(env, { ...options, nowMs: NOW + 120_000 });
    const confirmed = await runGa4Realtime(env, { ...options, nowMs: NOW + 180_000 });
    expect(confirmed.assets.every(asset => asset.status === 'error' && !asset.reconnecting)).toBe(true);
    failed = false;
    await runGa4Realtime(env, { ...options, nowMs: NOW + 240_000 });
    expect((await storedHealthEvents()).filter(event => event.capability === 'ga4-realtime' && event.evidence_source !== REALTIME_ATTEMPT_EVIDENCE).map(event => event.kind).sort()).toEqual(['failed', 'failed', 'recovered', 'recovered']);
  });
  it('keeps identical grants and provider results inside the calling workspace', async () => {
    const workspaceId = crypto.randomUUID();
    await asOwner(`INSERT INTO noticeos.workspaces (workspace_id, slug, display_name)
      VALUES ('${workspaceId}', 'realtime-fixture', 'Realtime fixture');
      INSERT INTO noticeos.assets (workspace_id, asset_id, domain, display_name, status, list_position)
      VALUES ('${workspaceId}', 'meadow.example', 'meadow.example', 'Meadow', 'live', 1),
             ('${workspaceId}', 'northwind.example', 'northwind.example', 'Northwind', 'live', 2);`);
    const store = openWorkspaceStore(env.POSTGRES.connectionString, { workspaceId });
    const tokenCache = new Map();
    const responseCache = await caches.open(crypto.randomUUID());
    function fixture(name: string, users: string) {
      const original = realtimeFetch(200, {}, {}, { rows: [['00', users]] });
      let refreshes = 0;
      const authorized: string[] = [];
      const fetchImpl: typeof fetch = async (input, init) => {
        if (String(input) === TOKEN_URL) {
          refreshes += 1;
          return Response.json({ access_token: `fixture-${name}`, expires_in: 3600 });
        }
        authorized.push(new Headers(init?.headers).get('authorization') ?? '');
        return original.fetchImpl(input, init);
      };
      return { fetchImpl, authorized, refreshes: () => refreshes };
    }
    const first = fixture('a', '3');
    const second = fixture('b', '9');
    const run = (target: IngestEnv, fetchImpl: typeof fetch) => runGa4Realtime(target, {
      nowMs: NOW, fetchImpl, tokenCache, responseCache,
    });
    function minutes(payload: Awaited<ReturnType<typeof run>>) {
      const reading = payload.assets[0];
      expect(reading?.status).toBe('success');
      if (reading?.status !== 'success') throw new Error('The fixture expected a successful reading');
      return reading.activeUsersByMinute;
    }
    try {
      const a = await run(env, first.fetchImpl);
      const b = await run({ ...env, STORE: store }, second.fetchImpl);
      expect(minutes(b)).not.toEqual(minutes(a));
      expect(minutes(await run(env, first.fetchImpl))).toEqual(minutes(a));
      expect(minutes(await run({ ...env, STORE: store }, second.fetchImpl))).toEqual(minutes(b));
      expect(first.refreshes()).toBe(1);
      expect(second.refreshes()).toBe(1);
      expect(first.authorized.length).toBeGreaterThan(0);
      expect(second.authorized.length).toBeGreaterThan(0);
      expect(first.authorized.every((value) => value === 'Bearer fixture-a')).toBe(true);
      expect(second.authorized.every((value) => value === 'Bearer fixture-b')).toBe(true);
    } finally {
      await store.close();
      forgetConfigCache();
      await asOwner(['integration_health_events', 'integration_capability_state', 'capability_targets',
        'integration_leases', 'realtime_traffic_readings', 'traffic_comparison_reports', 'assets', 'workspace_counters', 'workspaces'].map((table) =>
        `DELETE FROM noticeos.${table} WHERE workspace_id = '${workspaceId}';`).join('\n'));
    }
  });

  it('reuses the same grant but refreshes after an equal-length reconnection', async () => {
    const target = { ...env };
    delete (target as Partial<IngestEnv>).GOOGLE_SIGNAL_ACCOUNTS;
    expect((await putCredential(target, {
      provider: 'google-oauth-app',
      fields: { GOOGLE_OAUTH_CLIENT_ID: 'fixture.apps.googleusercontent.com', GOOGLE_OAUTH_CLIENT_SECRET: crypto.randomUUID() },
    })).ok).toBe(true);
    const tokens = [crypto.randomUUID(), crypto.randomUUID()];
    expect(tokens[0]!.length).toBe(tokens[1]!.length);
    const saveGrant = async (refreshToken: string) => {
      expect((await putCredential(target, {
        provider: 'google', fields: { GOOGLE_OAUTH_REFRESH_TOKEN: refreshToken },
        metadata: { account: 'reader@example.test', scopes: [], connectedAt: new Date(NOW).toISOString(), expiresAt: null, expirySource: null },
      })).ok).toBe(true);
    };
    const fixture = realtimeFetch();
    const refreshed: string[] = [];
    const authorized: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      if (String(input) === TOKEN_URL) {
        const token = new URLSearchParams(String(init?.body)).get('refresh_token');
        expect(token).not.toBeNull();
        refreshed.push(token!);
        return Response.json({ access_token: `fixture-access-${refreshed.length}`, expires_in: 3600 });
      }
      authorized.push(new Headers(init?.headers).get('authorization') ?? '');
      return fixture.fetchImpl(input, init);
    };
    const tokenCache = new Map();
    const rawConfig = JSON.stringify({ fixture: { properties: { 'meadow.example': { ga4_property_id: '123456' } } } });
    let nowMs = NOW;
    const run = () => runGa4Realtime(target, { nowMs, fetchImpl, tokenCache, rawConfig });
    await saveGrant(tokens[0]!);
    expect((await run()).assets[0]?.status).toBe('success');
    expect((await run()).assets[0]?.status).toBe('success');
    expect(refreshed.length).toBe(1);
    expect(refreshed[0] === tokens[0]).toBe(true);
    expect(authorized.every((value) => value === 'Bearer fixture-access-1')).toBe(true);
    authorized.length = 0;
    await saveGrant(tokens[1]!);
    nowMs += 60_000;
    expect((await run()).assets[0]?.status).toBe('success');
    expect(refreshed.length).toBe(2);
    expect(refreshed.every((value, index) => value === tokens[index])).toBe(true);
    expect(authorized.length).toBeGreaterThan(0);
    expect(authorized.every((value) => value === 'Bearer fixture-access-2')).toBe(true);
    for (const key of tokenCache.keys()) for (const token of tokens) expect(key).not.toContain(token);
  });

  it('claims a fresh lease for later properties after an earlier read is delayed', async () => {
    let now = NOW;
    let liveCalls = 0;
    const fixture = realtimeFetch();
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      // The windows request of each property; its per-minute twin is asked
      // for in the same breath, under the same lease.
      if (url.endsWith(':runRealtimeReport') && !isMinutesRequest(String(init?.body))) {
        liveCalls += 1;
        if (liveCalls === 1) now += 45_000;
        else {
          const rows = await env.STORE.read((tx) => tx.query<{ expires_at: string }>(
            "SELECT expires_at FROM noticeos.integration_leases WHERE lease_key LIKE 'ga4-read:%:realtime' AND expires_at > 'epoch'"));
          expect(rows.length).toBeGreaterThan(0);
          expect(rows.every((row) => Date.parse(javascriptInstant(row.expires_at)) > now)).toBe(true);
        }
      }
      return fixture.fetchImpl(input, init);
    };
    const result = await runGa4Realtime(env, { fetchImpl, responseCache: await caches.open(crypto.randomUUID()), tokenCache: new Map(), clock: () => now });
    expect(result.assets[1]?.observedAt).toBe(new Date(NOW + 45_000).toISOString());
  });
  it('shares realtime reads per minute and bounds Core backfills to one per property per hour', async () => {
    const fixture = realtimeFetch();
    const options = { fetchImpl: fixture.fetchImpl, tokenCache: new Map(), responseCache: await caches.open(crypto.randomUUID()) };
    await runGa4Realtime(env, { ...options, nowMs: NOW });
    await runGa4Realtime(env, { ...options, nowMs: NOW + 30_000 });
    expect(fixture.calls.filter(call => call.url.endsWith(':runRealtimeReport'))).toHaveLength(4);
    await runGa4Realtime(env, { ...options, nowMs: NOW + 60_000 });
    expect(fixture.calls.filter(call => call.url.endsWith(':runRealtimeReport'))).toHaveLength(8);
    // One backfill per property, read as two single-range reports.
    expect(fixture.calls.filter(call => call.url.endsWith(':runReport'))).toHaveLength(4);
  });

  it('reads no archived site and still reads the active one beside it', async () => {
    onTestFinished(await archiveAsset('northwind.example'));
    const { fetchImpl, calls } = realtimeFetch();
    const result = await runGa4Realtime(env, { nowMs: NOW, fetchImpl, tokenCache: null });
    expect(result.assets.map((asset) => asset.asset)).toEqual(['meadow.example']);
    expect(calls.some((call) => call.url.includes('654321'))).toBe(false);
    expect(calls.some((call) => call.url.includes('123456'))).toBe(true);
    expect((await refreshGa4Comparisons(env, { nowMs: NOW, fetchImpl, tokenCache: null })).map((entry) => entry.asset))
      .not.toContain('northwind.example');
    expect((await readGa4Realtime(env, NOW)).assets.map((asset) => asset.asset)).toEqual(['meadow.example']);
  });

  it('serves retained counters and a full-day chart without any provider calls', async () => {
    await runGa4Realtime(env, { nowMs: NOW, fetchImpl: realtimeFetch().fetchImpl });
    const fetch = vi.fn(() => { throw new Error('a display must not contact a provider'); });
    vi.stubGlobal('fetch', fetch);
    try {
      const first = await readGa4Realtime(env, NOW + 30_000);
      const second = await readGa4Realtime(env, NOW + 70_000);
      expect(fetch).not.toHaveBeenCalled();
      expect(first.assets[0]).toMatchObject({ status: 'success', activeUsers5m: 7, activeUsers30m: 26, observedAt: new Date(NOW).toISOString() });
      const reading = second.assets[0];
      if (reading?.status !== 'success') throw new Error('expected retained reading');
      expect(reading.activeUsersByMinute?.at(-1)).toBeNull();
      expect(reading.activeUsersByMinute?.slice(-6, -1)).toEqual([2, 0, 0, 5, 3]);
      const day = reading.realtimeDay!;
      const index = (NOW - Date.parse(day.startAt)) / 60_000;
      expect(day.minutes[index]).toBe(3);
      expect(day.minutes[index + 1]).toBeNull();
      expect(day.minutes[index - 29]).toBe(4);
    } finally { vi.unstubAllGlobals(); }
  });

  it('does not erase a retained chart or manufacture zero after a failed collection', async () => {
    await runGa4Realtime(env, { nowMs: NOW, fetchImpl: realtimeFetch().fetchImpl });
    const failed = await runGa4Realtime(env, { nowMs: NOW + 60_000, fetchImpl: realtimeFetch(403).fetchImpl });
    expect(failed.assets.every(reading => reading.status === 'error')).toBe(true);
    const saved = await readGa4Realtime(env, NOW + 60_000);
    expect(saved.assets[0]).toMatchObject({ status: 'success', activeUsers5m: 7, observedAt: new Date(NOW).toISOString() });
  });

  it('retains exact window counts without summing minute users and reports only Realtime quota', async () => {
    const result = await runGa4Realtime(env, { nowMs: NOW, fetchImpl: realtimeFetch(200, { realtime: {
      tokensPerDay: { consumed: 3, remaining: 199_997 }, tokensPerHour: { consumed: 3, remaining: 39_997 },
    } }).fetchImpl });
    expect(result.assets[0]).toMatchObject({ activeUsers5m: 7, activeUsers30m: 26, hourlyActiveUsers: null,
      quota: { core: null, realtime: { tokensPerDay: { consumed: 6, remaining: 199_997 } } } });
  });

  it('slows background collection while realtime quota is scarce', async () => {
    const fixture = realtimeFetch(200, { realtime: { tokensPerDay: { consumed: 8, remaining: 30_000 } } });
    await runGa4Realtime(env, { nowMs: NOW, fetchImpl: fixture.fetchImpl });
    await runGa4Realtime(env, { nowMs: NOW + 60_000, fetchImpl: fixture.fetchImpl });
    expect(fixture.calls.filter(call => call.url.endsWith(':runRealtimeReport'))).toHaveLength(4);
    await runGa4Realtime(env, { nowMs: NOW + 300_000, fetchImpl: fixture.fetchImpl });
    expect(fixture.calls.filter(call => call.url.endsWith(':runRealtimeReport'))).toHaveLength(8);
  });

  describe('when Google reports 0 tokens left', () => {
    const MINUTE = 60_000;
    async function reader() {
      const responseCache = await caches.open(crypto.randomUUID());
      return async (minute: number, remaining: number | 'refused') => {
        const fixture = remaining === 'refused' ? realtimeFetch(429)
          : realtimeFetch(200, { realtime: { tokensPerDay: { consumed: 44, remaining }, tokensPerHour: { consumed: 44, remaining: Math.min(remaining, 39_000) } } });
        const result = await runGa4Realtime(env, { nowMs: NOW + minute * MINUTE, fetchImpl: fixture.fetchImpl, responseCache });
        return { result, asked: fixture.calls.some(call => call.url.endsWith(':runRealtimeReport')) };
      };
    }
    const warnings = () => storedCount(`SELECT count(*)::int AS n FROM noticeos.flags
      WHERE rule_id = 'ga4-realtime-quota-pressure' AND asset_id = 'meadow.example'`);

    it('neither warns nor pauses live counts on one 0 between normal readings', async () => {
      const read = await reader();
      await read(0, 190_000);
      expect((await read(1, 0)).result.assets[0]).toMatchObject({ status: 'success', nextAttemptAt: new Date(NOW + 2 * MINUTE).toISOString() });
      expect((await read(2, 189_700)).asked).toBe(true);
      expect((await read(3, 189_600)).asked).toBe(true);
      expect(await warnings()).toBe(0);
    });

    it('warns and waits an hour once the next reading is 0 too', async () => {
      const read = await reader();
      await read(0, 190_000);
      await read(1, 0);
      expect(await warnings()).toBe(0);
      expect((await read(2, 0)).asked).toBe(true);
      expect(await warnings()).toBe(1);
      expect((await read(3, 0)).asked).toBe(false);
      expect((await read(61, 0)).asked).toBe(false);
      expect((await read(62, 190_000)).asked).toBe(true);
    });

    it('warns and waits at once when the readings were already falling', async () => {
      const read = await reader();
      await read(0, 30_000);
      expect(await warnings()).toBe(1);
      expect((await read(5, 0)).result.assets[0]).toMatchObject({ nextAttemptAt: new Date(NOW + 65 * MINUTE).toISOString() });
      expect((await read(6, 0)).asked).toBe(false);
      expect(await warnings()).toBe(1);
    });

    it('still reports a refused request as failing and holds the next one back', async () => {
      const read = await reader();
      await read(0, 190_000);
      await read(1, 0);
      const refused = await read(2, 'refused');
      expect(refused.asked).toBe(true);
      expect(refused.result.assets[0]).toMatchObject({ status: 'error', errorCode: 'ga4_realtime_http_429' });
      expect(await storedHealthEvents()).toContainEqual(expect.objectContaining({ capability: 'ga4-realtime', asset: 'meadow.example', kind: 'failed', failure_kind: 'rate-limit' }));
      expect((await read(3, 190_000)).asked).toBe(false);
      expect((await read(7, 190_000)).asked).toBe(true);
    });
  });

  it('refuses minute placement across a clock boundary while retaining the counters', async () => {
    let now = NOW + 59_000;
    const fixture = realtimeFetch();
    const result = await runGa4Realtime(env, { clock: () => now, fetchImpl: async (input, init) => {
      const response = await fixture.fetchImpl(input, init);
      if (isMinutesRequest(String(init?.body))) now += 2_000;
      return response;
    } });
    expect(result.assets[0]).toMatchObject({ status: 'success', activeUsers5m: 7, activeUsersByMinute: null });
  });

  it('returns an empty inventory for an unconfigured install and rejects malformed configuration', async () => {
    const target = { ...env };
    delete (target as Partial<IngestEnv>).GOOGLE_SIGNAL_ACCOUNTS;
    const fixture = realtimeFetch();
    expect((await runGa4Realtime(target, { nowMs: NOW, fetchImpl: fixture.fetchImpl })).assets).toEqual([]);
    expect(fixture.calls).toHaveLength(0);
    await expect(runGa4Realtime(env, { nowMs: NOW, fetchImpl: fixture.fetchImpl, rawConfig: '{' })).rejects.toThrow();
  });
});

// A customer server reads live: the Wall's read asks Google, and one cached
// reading per workspace and property answers every Wall for two minutes. It
// keeps each read's minutes for two days in its own table, never in the home
// history.
describe('live counts on a customer server', () => {
  const hosted = (target: IngestEnv = env) => ({ ...target, NOTICEOS_WORKSPACE_PROFILE: 'hosted' });
  const live = (calls: Array<{ url: string }>) => calls.filter(call => call.url.endsWith(':runRealtimeReport')).length;
  const processed = (calls: Array<{ url: string }>) => calls.filter(call => call.url.endsWith(':runReport')).length;
  /** Google's processed minutes: today's rows for a range ending today, last week's for the other. */
  function dayFetch(today: Array<[string, number]>, lastWeek: Array<[string, number]>, quota: unknown = { tokensPerHour: { consumed: 10, remaining: 39_000 } }, timeZone = 'UTC') {
    const fixture = realtimeFetch();
    const fetchImpl: typeof fetch = async (input, init) => {
      if (!String(input).endsWith(':runReport')) return fixture.fetchImpl(input, init);
      fixture.calls.push({ url: String(input), body: String(init?.body) });
      const rows = JSON.parse(String(init?.body)).dateRanges[0].endDate === 'today' ? today : lastWeek;
      return Response.json({ dimensionHeaders: [{ name: 'dateHourMinute' }], metricHeaders: [{ name: 'activeUsers' }], rowCount: rows.length,
        rows: rows.map(([stamp, users]) => ({ dimensionValues: [{ value: stamp }], metricValues: [{ value: String(users) }] })),
        metadata: { timeZone }, propertyQuota: quota });
    };
    return { fetchImpl, calls: fixture.calls };
  }
  const connectGoogle = async (target: IngestEnv) => expect((await putCredential(target, {
    provider: 'google', fields: { GOOGLE_SIGNAL_ACCOUNTS: env.GOOGLE_SIGNAL_ACCOUNTS! } })).ok).toBe(true);
  async function options(fetchImpl: typeof fetch) {
    return { fetchImpl, tokenCache: new Map(), responseCache: await caches.open(crypto.randomUUID()) };
  }

  it('asks Google when the Wall reads, answers from the cache for two minutes and adds nothing to the home history', async () => {
    // A history collected at home before the move is not what Cloud shows.
    await runGa4Realtime(env, { nowMs: NOW - 3_600_000, fetchImpl: realtimeFetch().fetchImpl, tokenCache: null });
    const stored = async () => [
      await storedCount('SELECT count(*)::int AS n FROM noticeos.realtime_traffic_readings'),
      await storedCount('SELECT count(*)::int AS n FROM noticeos.traffic_comparison_reports'),
      (await storedHealthEvents()).length,
    ];
    const before = await stored();
    expect(before[0]).toBe(2);
    await connectGoogle(env);
    const fixture = realtimeFetch();
    const reads = await options(fixture.fetchImpl);

    const first = await readGa4Realtime(hosted(), NOW, reads);
    expect(first.assets.map(asset => asset.asset)).toEqual(['meadow.example', 'northwind.example']);
    expect(first.assets[0]).toMatchObject({ status: 'success', activeUsers5m: 7, activeUsers30m: 26, hourlyActiveUsers: null,
      observedAt: new Date(NOW).toISOString(), nextAttemptAt: new Date(NOW + 120_000).toISOString() });
    expect(live(fixture.calls)).toBe(4);

    const later = await readGa4Realtime(hosted(), NOW + 90_000, reads);
    expect(live(fixture.calls)).toBe(4);
    const reading = later.assets[0];
    if (reading?.status !== 'success') throw new Error('expected the cached reading');
    expect(reading.observedAt).toBe(new Date(NOW).toISOString());
    // The minute since the read is one Google did not report: unknown, never zero.
    expect(reading.activeUsersByMinute?.at(-1)).toBeNull();
    expect(reading.activeUsersByMinute?.slice(-6, -1)).toEqual([2, 0, 0, 5, 3]);

    const refreshed = await readGa4Realtime(hosted(), NOW + 120_000, reads);
    expect(live(fixture.calls)).toBe(8);
    expect(refreshed.assets[0]).toMatchObject({ status: 'success', observedAt: new Date(NOW + 120_000).toISOString() });
    expect(await stored()).toEqual(before);
    // Each Google read, not each cached answer, keeps one reading per site.
    expect(await storedCount('SELECT count(*)::int AS n FROM noticeos.live_traffic_readings')).toBe(4);
  });

  it('waits longer while the property says its realtime quota is scarce', async () => {
    await connectGoogle(env);
    const fixture = realtimeFetch(200, { realtime: { tokensPerHour: { consumed: 8, remaining: 1_500 } } });
    const reads = await options(fixture.fetchImpl);
    const first = await readGa4Realtime(hosted(), NOW, reads);
    expect(first.assets[0]).toMatchObject({ status: 'success', nextAttemptAt: new Date(NOW + 15 * 60_000).toISOString() });
    await readGa4Realtime(hosted(), NOW + 5 * 60_000, reads);
    expect(live(fixture.calls)).toBe(4);
    await readGa4Realtime(hosted(), NOW + 15 * 60_000, reads);
    expect(live(fixture.calls)).toBe(8);
  });

  it('keeps its usual pace after one 0 Google cannot mean, and waits an hour after a second', async () => {
    await connectGoogle(env);
    const MINUTE = 60_000;
    const responseCache = await caches.open(crypto.randomUUID());
    const read = async (minute: number, remaining: number) => {
      const quota = { tokensPerDay: { consumed: 44, remaining }, tokensPerHour: { consumed: 44, remaining: Math.min(remaining, 39_000) } };
      const minutes = dayFetch([], [], quota);
      const counts = realtimeFetch(200, { realtime: quota });
      const fetchImpl: typeof fetch = (input, init) => (String(input).endsWith(':runReport') ? minutes : counts).fetchImpl(input, init);
      const [asset] = (await readGa4Realtime(hosted(), NOW + minute * MINUTE, { fetchImpl, tokenCache: new Map(), responseCache })).assets;
      return { next: asset?.status === 'success' ? asset.nextAttemptAt : null, live: live(counts.calls), day: processed(minutes.calls) };
    };
    const at = (minute: number) => new Date(NOW + minute * MINUTE).toISOString();
    expect(await read(0, 190_000)).toMatchObject({ next: at(2) });
    // One 0 for both budgets: the counts come back in two minutes, today's minutes in ten.
    expect(await read(10, 0)).toMatchObject({ next: at(12), day: 2 });
    expect(await read(20, 189_000)).toMatchObject({ next: at(22), live: 4, day: 2 });
    expect(await read(30, 0)).toMatchObject({ next: at(32) });
    expect(await read(40, 0)).toMatchObject({ next: at(100), live: 4, day: 2 });
    expect(await read(99, 0)).toMatchObject({ live: 0, day: 0 });
  });

  it('does not let a 0 from before the quota reset confirm one after it', async () => {
    await connectGoogle(env);
    const resetAt = Date.parse('2026-07-29T08:00:00Z');
    const responseCache = await caches.open(crypto.randomUUID());
    const read = async (at: number) => {
      const fixture = dayFetch([], [], { tokensPerDay: { consumed: 44, remaining: 0 } });
      await readGa4Realtime(hosted(), at, { fetchImpl: fixture.fetchImpl, tokenCache: new Map(), responseCache });
      return processed(fixture.calls);
    };
    expect(await read(resetAt - 10 * 60_000)).toBeGreaterThan(0);
    expect(await read(resetAt)).toBeGreaterThan(0);
    expect(await read(resetAt + 10 * 60_000)).toBeGreaterThan(0);
    expect(await read(resetAt + 20 * 60_000)).toBe(0);
  });

  it('draws Today from Google\'s minutes of today and last week, asking again only for today\'s', async () => {
    const stored = async () => [
      await storedCount('SELECT count(*)::int AS n FROM noticeos.realtime_traffic_readings'),
      await storedCount('SELECT count(*)::int AS n FROM noticeos.traffic_comparison_reports'),
    ];
    await connectGoogle(env);
    // Google has processed today through 11:00; the live window covers 11:31 to 11:59.
    const fixture = dayFetch([['202607290800', 6], ['202607291100', 4]], [['202607220800', 9]]);
    const reads = await options(fixture.fetchImpl);
    const first = await readGa4Realtime(hosted(), NOW, reads);
    const reading = first.assets[0];
    if (reading?.status !== 'success' || !reading.realtimeDay) throw new Error('expected a reading with its day');
    const day = reading.realtimeDay;
    expect(day).toMatchObject({ date: '2026-07-29', timeZone: reading.timeZone,
      comparisonObservedAt: new Date(NOW).toISOString(), comparisonError: null });
    const at = (iso: string) => (Date.parse(iso) - Date.parse(day.startAt)) / 60_000;
    expect(day.minutes[at('2026-07-29T08:00:00Z')]).toBe(6);
    expect(day.minutes[at('2026-07-29T10:59:00Z')]).toBe(0);
    // Google's newest minute is provisional, and the half hour before the
    // live window is one neither read covers: unknown, never zero.
    expect(day.minutes.slice(at('2026-07-29T11:00:00Z'), at('2026-07-29T11:31:00Z')).every(value => value === null)).toBe(true);
    expect(day.minutes.slice(at('2026-07-29T11:31:00Z'), at('2026-07-29T12:00:00Z')))
      .toEqual([4, ...Array(16).fill(0), 1, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 5]);
    // The minute the live read was taken in was still running.
    expect(day.minutes[at('2026-07-29T12:00:00Z')]).toBeNull();
    // Last week's minutes sit on today's clock.
    expect(day.sameDayLastWeek?.[at('2026-07-29T08:00:00Z')]).toBe(9);
    expect(day.sameDayLastWeek?.[at('2026-07-29T08:01:00Z')]).toBe(0);
    // Two properties, today's and last week's minutes for each.
    expect(processed(fixture.calls)).toBe(4);

    await readGa4Realtime(hosted(), NOW + 9 * 60_000, reads);
    expect(processed(fixture.calls)).toBe(4);
    const refreshed = await readGa4Realtime(hosted(), NOW + 10 * 60_000, reads);
    expect(processed(fixture.calls)).toBe(6);
    const asked = fixture.calls.filter(call => call.url.endsWith(':runReport')).at(-1)!;
    expect(JSON.parse(asked.body).dateRanges).toEqual([{ startDate: '2026-07-28', endDate: 'today' }]);
    const again = refreshed.assets[0];
    if (again?.status !== 'success') throw new Error('expected the refreshed reading');
    // Last week's minutes were reused, not asked for again.
    expect(again.realtimeDay?.sameDayLastWeek?.[at('2026-07-29T08:00:00Z')]).toBe(9);
    expect(await stored()).toEqual([0, 0]);
  });

  it.each<[where: string, day: string, lastWeek: Array<[string, number]>, known: (number | null)[]]>([
    ['at home', 'unknown without rows', [], [null]],
    ['at home', 'quiet around its one visit', [['202607220800', 9]], [0, 9]],
    ['on a customer server', 'unknown without rows', [], [null]],
    ['on a customer server', 'quiet around its one visit', [['202607220800', 9]], [0, 9]],
  ])('%s, reads last week as %s and asks for it once', async (where, _day, rows, known) => {
    await connectGoogle(env);
    const fixture = dayFetch([['202607290800', 6], ['202607291100', 4]], rows);
    const reads = await options(fixture.fetchImpl);
    const home = where === 'at home';
    // Home's own live reads a week ago found nobody on the site.
    if (home) await runGa4Realtime(env, { nowMs: NOW - 7 * 86_400_000, fetchImpl: realtimeFetch(200, {}, {}, { rows: [] }).fetchImpl, tokenCache: null });
    const lastWeek = async (nowMs: number) => {
      if (home) await runGa4Realtime(env, { ...reads, nowMs });
      const [reading] = (await readGa4Realtime(home ? env : hosted(), nowMs, home ? {} : reads)).assets;
      if (reading?.status !== 'success' || !reading.realtimeDay) throw new Error('expected a reading with its day');
      expect(reading.realtimeDay).toMatchObject({ comparisonObservedAt: new Date(nowMs).toISOString(), comparisonError: null });
      expect(reading.realtimeDay.minutes).toContain(6);
      return [...new Set(reading.realtimeDay.sameDayLastWeek)];
    };
    expect(await lastWeek(NOW)).toEqual(known);
    expect(processed(fixture.calls)).toBe(4);
    expect(await lastWeek(NOW + 3_600_000)).toEqual(known);
    // One more request for each of the two properties: today's minutes.
    expect(processed(fixture.calls)).toBe(6);
  });

  it('waits for Google in one reading no longer than the deletion of a customer waits for it', async () => {
    await connectGoogle(env);
    const limits = new Map<AbortSignal, number>(), timeout = AbortSignal.timeout.bind(AbortSignal), fixture = dayFetch([], []);
    const watched = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      const signal = timeout(ms);
      limits.set(signal, ms);
      return signal;
    });
    onTestFinished(() => watched.mockRestore());
    const asked: Array<{ url: string; ms: number }> = [];
    await readGa4Realtime(hosted(), NOW, await options(async (input, init) => {
      asked.push({ url: String(input), ms: limits.get(init!.signal!)! });
      return fixture.fetchImpl(input, init);
    }));
    // The first reading of a property's day: a token, then its reports one after the other.
    const property = asked.find(call => call.url.endsWith(':runReport'))!.url;
    const oneReading = [asked.find(call => call.url === TOKEN_URL)!, ...asked.filter(call => call.url === property)];
    expect(oneReading.reduce((sum, call) => sum + call.ms, 0)).toBe(LONGEST_CACHED_READ_MS);
    expect(Math.max(...asked.filter(call => call.url.endsWith(':runRealtimeReport')).map(call => call.ms))).toBeLessThan(LONGEST_CACHED_READ_MS);
  });

  it('keeps last week a quiet day when its only visit was in the hour the clock repeats, and asks for it once', async () => {
    await connectGoogle(env);
    // 01:30 came twice on November 1, 2026 in Los Angeles, so the visit's minute stays unknown.
    const fixture = dayFetch([], [['202611010130', 9]], undefined, 'America/Los_Angeles');
    const reads = await options(fixture.fetchImpl);
    const lastWeek = async (nowMs: number) => {
      const [reading] = (await readGa4Realtime(hosted(), nowMs, reads)).assets;
      if (reading?.status !== 'success' || !reading.realtimeDay) throw new Error('expected a reading with its day');
      return new Set(reading.realtimeDay.sameDayLastWeek);
    };
    const now = Date.parse('2026-11-08T12:00:00Z');
    expect(await lastWeek(now)).toEqual(new Set([0, null]));
    expect(processed(fixture.calls)).toBe(4);
    expect(await lastWeek(now + 3_600_000)).toEqual(new Set([0, null]));
    expect(processed(fixture.calls)).toBe(6);
  });

  it('fills today\'s line between Google\'s processed minutes and the live half hour from the readings it kept', async () => {
    await connectGoogle(env);
    // Google has processed today only through 09:40; its newest minute, 09:41, is provisional.
    const fixture = dayFetch([['202607290800', 6], ['202607290940', 7], ['202607290941', 1]], [['202607220800', 9]]);
    const reads = await options(fixture.fetchImpl);
    // No Wall is open: the background read runs at 10:00, 10:20, 10:40 and
    // 11:00. The server is off from 11:00 until the Wall's read at noon.
    for (const minutes of [120, 100, 80, 60]) {
      expect(await runHostedLiveTraffic(hosted(), { ...reads, nowMs: NOW - minutes * 60_000 }))
        .toMatchObject({ attempted: 2, succeeded: 2, failed: 0 });
    }
    expect(processed(fixture.calls)).toBe(0);
    const reading = (await readGa4Realtime(hosted(), NOW, reads)).assets[0];
    if (reading?.status !== 'success' || !reading.realtimeDay) throw new Error('expected a reading with its day');
    const day = reading.realtimeDay;
    const at = (iso: string) => (Date.parse(iso) - Date.parse(day.startAt)) / 60_000;
    const span = (from: string, to: string) => day.minutes.slice(at(from), at(to));
    expect(day.minutes[at('2026-07-29T08:00:00Z')]).toBe(6);
    // Each kept reading's minutes, as the live window lays them: 29 minutes
    // ago, 12, 4 and 1, and zero for the minutes Google left out.
    const read = [4, ...Array(16).fill(0), 1, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 5];
    // Google's processed minutes stand over the 10:00 reading's.
    expect(span('2026-07-29T09:31:00Z', '2026-07-29T09:41:00Z')).toEqual([...Array(9).fill(0), 7]);
    expect(span('2026-07-29T09:41:00Z', '2026-07-29T09:51:00Z')).toEqual(read.slice(10, 20));
    // The 20-minute reads overlap: the later one's minutes stand.
    expect(span('2026-07-29T09:51:00Z', '2026-07-29T10:00:00Z')).toEqual(read.slice(0, 9));
    expect(span('2026-07-29T10:31:00Z', '2026-07-29T11:00:00Z')).toEqual(read);
    // The server was off: a gap, never zeros.
    expect(span('2026-07-29T11:00:00Z', '2026-07-29T11:31:00Z').every(value => value === null)).toBe(true);
    expect(span('2026-07-29T11:31:00Z', '2026-07-29T12:00:00Z')).toEqual(read);
    expect(day.minutes[at('2026-07-29T12:00:00Z')]).toBeNull();
    expect(day.sameDayLastWeek?.[at('2026-07-29T08:00:00Z')]).toBe(9);
    expect(await storedCount('SELECT count(*)::int AS n FROM noticeos.live_traffic_readings')).toBe(10);
    expect(await storedCount('SELECT count(*)::int AS n FROM noticeos.realtime_traffic_readings')).toBe(0);
  });

  it('deletes kept readings older than two days, and never a reading of the home history', async () => {
    // A minute history from home, a month old, as a store moved to Cloud holds.
    await runGa4Realtime(env, { nowMs: NOW - 30 * 86_400_000, fetchImpl: realtimeFetch().fetchImpl, tokenCache: null });
    const home = () => pgRows('SELECT asset_id, property_ref, observed_at, minutes::text FROM noticeos.realtime_traffic_readings ORDER BY 1, 3');
    const before = await home();
    expect(before).toHaveLength(2);
    await connectGoogle(env);
    const fixture = realtimeFetch();
    for (const ago of [3 * 86_400_000, 86_400_000]) await runHostedLiveTraffic(hosted(), { ...(await options(fixture.fetchImpl)), nowMs: NOW - ago });
    const kept = async () => (await pgRows<{ observed_at: string }>('SELECT observed_at FROM noticeos.live_traffic_readings ORDER BY observed_at'))
      .map(row => Date.parse(javascriptInstant(row.observed_at)));
    expect(await kept()).toEqual([NOW - 3 * 86_400_000, NOW - 3 * 86_400_000, NOW - 86_400_000, NOW - 86_400_000]);
    // Old readings go even when Google refuses every site and nothing new is kept.
    expect(await runHostedLiveTraffic(hosted(), { ...(await options(realtimeFetch(403).fetchImpl)), nowMs: NOW }))
      .toMatchObject({ succeeded: 0, failed: 2, swept: 2 });
    expect(await kept()).toEqual([NOW - 86_400_000, NOW - 86_400_000]);
    // A kept reading deletes the older ones as it is written.
    await runHostedLiveTraffic(hosted(), { ...(await options(fixture.fetchImpl)), nowMs: NOW + 86_400_000 + 5 * 60_000 });
    expect(await kept()).toEqual([NOW + 86_400_000 + 5 * 60_000, NOW + 86_400_000 + 5 * 60_000]);
    // The job that sweeps the home history at home does nothing here.
    await runGa4Realtime(hosted(), { nowMs: NOW, fetchImpl: fixture.fetchImpl, tokenCache: null });
    expect(await home()).toEqual(before);
  });

  it('counts the background read\'s refused sites as failed and reads nothing at home', async () => {
    await connectGoogle(env);
    const refused = realtimeFetch(403);
    expect(await runHostedLiveTraffic(hosted(), { ...(await options(refused.fetchImpl)), nowMs: NOW }))
      .toEqual({ operation: 'ga4-realtime', attempted: 2, succeeded: 0, failed: 2, swept: 0 });
    const home = realtimeFetch();
    expect(await runHostedLiveTraffic(env, { ...(await options(home.fetchImpl)), nowMs: NOW }))
      .toEqual({ operation: 'ga4-realtime', attempted: 0, succeeded: 0, failed: 0, swept: 0 });
    expect(home.calls).toEqual([]);
    expect(await storedCount('SELECT count(*)::int AS n FROM noticeos.live_traffic_readings')).toBe(0);
  });

  it('asks for today\'s minutes once an hour while the property says its reporting quota is low', async () => {
    await connectGoogle(env);
    const fixture = dayFetch([['202607290800', 6]], [['202607220800', 9]], { tokensPerHour: { consumed: 10, remaining: 7_000 } });
    const reads = await options(fixture.fetchImpl);
    await readGa4Realtime(hosted(), NOW, reads);
    expect(processed(fixture.calls)).toBe(4);
    await readGa4Realtime(hosted(), NOW + 59 * 60_000, reads);
    expect(processed(fixture.calls)).toBe(4);
    await readGa4Realtime(hosted(), NOW + 60 * 60_000, reads);
    expect(processed(fixture.calls)).toBe(6);
  });

  it('keeps the live count and leaves the chart out when Google refuses the first report of the day', async () => {
    await connectGoogle(env);
    const original = realtimeFetch();
    const refusing: typeof fetch = async (input, init) => String(input).endsWith(':runReport')
      ? Response.json({ error: { message: 'GA4 access denied' } }, { status: 403 }) : original.fetchImpl(input, init);
    const result = await readGa4Realtime(hosted(), NOW, await options(refusing));
    expect(result.assets[0]).toMatchObject({ status: 'success', activeUsers5m: 7 });
    expect(result.assets[0]).not.toHaveProperty('realtimeDay');
  });

  it('keeps drawing the last chart while Google refuses a newer report, with the live minutes since', async () => {
    await connectGoogle(env);
    const fixture = dayFetch([['202607290800', 6], ['202607291100', 4]], [['202607220800', 9]]);
    const MINUTE = 60_000;
    let refuse = false;
    const reads = await options(async (input, init) => refuse && String(input).endsWith(':runReport')
      ? Response.json({ error: { message: 'Quota spent' } }, { status: 429 }) : fixture.fetchImpl(input, init));
    const dayAt = async (nowMs: number) => {
      const [reading] = (await readGa4Realtime(hosted(), nowMs, reads)).assets;
      if (reading?.status !== 'success' || !reading.realtimeDay) throw new Error('expected a reading with its day');
      const day = reading.realtimeDay;
      return { day, at: (ms: number) => day.minutes[(ms - Date.parse(day.startAt)) / MINUTE] };
    };
    await dayAt(NOW);
    refuse = true;
    // The refusal itself, then the wait it asks for.
    for (const minutes of [10, 12]) {
      const { day, at } = await dayAt(NOW + minutes * MINUTE);
      expect(day).toMatchObject({ comparisonObservedAt: new Date(NOW).toISOString(), comparisonError: 'ga4_comparison_http_429' });
      expect(day.sameDayLastWeek).toContain(9);
      expect(at(Date.parse('2026-07-29T08:00:00Z'))).toBe(6);
      // A minute since that report, from the live window.
      expect(at(NOW + (minutes - 1) * MINUTE)).toBe(5);
    }
    refuse = false;
    const asked = processed(fixture.calls);
    const { day } = await dayAt(NOW + 70 * MINUTE);
    expect(day).toMatchObject({ comparisonObservedAt: new Date(NOW + 70 * MINUTE).toISOString(), comparisonError: null });
    // Last week came with the kept report, so each of the two properties asks for today only.
    expect(processed(fixture.calls)).toBe(asked + 2);
  });

  it('holds a refusal for every Wall instead of asking Google again on each read', async () => {
    await connectGoogle(env);
    const fixture = realtimeFetch(403);
    const reads = await options(fixture.fetchImpl);
    const first = await readGa4Realtime(hosted(), NOW, reads);
    expect(first.assets.every(asset => asset.status === 'error' && asset.errorCode === 'ga4_realtime_http_403')).toBe(true);
    await readGa4Realtime(hosted(), NOW + 30_000, reads);
    expect(live(fixture.calls)).toBe(4);
  });

  it('answers the live counts without waiting for Today, with the last chart it has until a newer one is read', async () => {
    await connectGoogle(env);
    const fixture = dayFetch([['202607290800', 6]], [['202607220800', 9]]);
    const reads = await options(fixture.fetchImpl);
    let due = 0;
    const answer = async (nowMs: number) => {
      const [reading] = (await readGa4Realtime(hosted(), nowMs, { ...reads, whenDayDue: () => { due += 1; } })).assets;
      if (reading?.status !== 'success') throw new Error('expected the live counts');
      return { day: reading.realtimeDay, asked: processed(fixture.calls), due: due > 0 };
    };
    const MINUTE = 60_000;
    // Nothing read yet today: the counts stand alone, and Google is not asked for the day.
    expect(await answer(NOW)).toEqual({ day: undefined, asked: 0, due: true });
    await readGa4Realtime(hosted(), NOW, reads);
    due = 0;
    const drawn = await answer(NOW + MINUTE);
    expect(drawn).toMatchObject({ asked: 4, due: false, day: { comparisonObservedAt: new Date(NOW).toISOString() } });
    // A report ten minutes old is drawn as it is, and said to be due.
    expect(await answer(NOW + 10 * MINUTE)).toMatchObject({ asked: 4, due: true, day: { comparisonObservedAt: new Date(NOW).toISOString() } });
    await readGa4Realtime(hosted(), NOW + 10 * MINUTE, reads);
    due = 0;
    expect(await answer(NOW + 11 * MINUTE)).toMatchObject({ asked: 6, due: false, day: { comparisonObservedAt: new Date(NOW + 10 * MINUTE).toISOString() } });
  });

  it('asks Google nothing on a server whose host has not approved Google reads', async () => {
    await connectGoogle(env);
    const fixture = realtimeFetch();
    const host = { connect: ['google'], collect: [], webhooks: [], reports: [], models: [] };
    const result = await readGa4Realtime({ ...hosted(), NOTICEOS_CUSTOMER_CONNECTIONS: JSON.stringify(host) }, NOW, await options(fixture.fetchImpl));
    expect(result.assets).toEqual([]);
    expect(fixture.calls).toEqual([]);
  });

  it('keeps each workspace to its own Google connection, sites and readings', async () => {
    const workspaceId = crypto.randomUUID();
    await asOwner(`INSERT INTO noticeos.workspaces (workspace_id, slug, display_name)
      VALUES ('${workspaceId}', 'live-fixture', 'Live fixture');
      INSERT INTO noticeos.assets (workspace_id, asset_id, domain, display_name, status, list_position)
      VALUES ('${workspaceId}', 'meadow.example', 'meadow.example', 'Meadow', 'live', 1);`);
    const store = openWorkspaceStore(env.POSTGRES.connectionString, { workspaceId });
    const other = { ...env, STORE: store };
    const shared = { tokenCache: new Map(), responseCache: await caches.open(crypto.randomUUID()) };
    function fixture(name: string, users: string) {
      const original = realtimeFetch(200, {}, {}, { rows: [['00', users]] });
      const authorized: string[] = [];
      const fetchImpl: typeof fetch = async (input, init) => {
        if (String(input) === TOKEN_URL) return Response.json({ access_token: `fixture-${name}`, expires_in: 3600 });
        authorized.push(new Headers(init?.headers).get('authorization') ?? '');
        return original.fetchImpl(input, init);
      };
      return { fetchImpl, authorized };
    }
    const minute = (payload: Awaited<ReturnType<typeof readGa4Realtime>>) =>
      payload.assets.map(asset => asset.status === 'success' ? asset.activeUsersByMinute?.at(-1) : asset.errorCode);
    try {
      const a = fixture('a', '3');
      const b = fixture('b', '9');
      // Workspace B has a site but no Google connection of its own yet.
      expect((await readGa4Realtime(hosted(other), NOW, { ...shared, fetchImpl: b.fetchImpl })).assets).toEqual([]);
      await connectGoogle(env);
      await connectGoogle(other);
      expect(minute(await readGa4Realtime(hosted(), NOW, { ...shared, fetchImpl: a.fetchImpl }))).toEqual([3, 3]);
      // Same property, same grant, same cache: B still gets its own read, and
      // only for the one site it has.
      expect(minute(await readGa4Realtime(hosted(other), NOW, { ...shared, fetchImpl: b.fetchImpl }))).toEqual([9]);
      expect(minute(await readGa4Realtime(hosted(), NOW + 30_000, { ...shared, fetchImpl: b.fetchImpl }))).toEqual([3, 3]);
      // Two realtime and two processed reads for each property a workspace has.
      expect(a.authorized.length).toBe(8);
      expect(a.authorized.every(value => value === 'Bearer fixture-a')).toBe(true);
      expect(b.authorized.length).toBe(4);
      expect(b.authorized.every(value => value === 'Bearer fixture-b')).toBe(true);
      // Each workspace keeps and sees only its own readings.
      const kept = (target: IngestEnv) => target.STORE.read(tx => tx.query<{ asset_id: string; minutes: string }>(
        'SELECT asset_id, minutes::text FROM noticeos.live_traffic_readings ORDER BY asset_id'));
      expect((await kept(env)).map(row => row.asset_id)).toEqual(['meadow.example', 'northwind.example']);
      expect((await kept(other)).map(row => row.asset_id)).toEqual(['meadow.example']);
    } finally {
      await store.close();
      forgetConfigCache();
      await asOwner(['integration_leases', 'live_traffic_readings', 'connection_secrets', 'integration_connections', 'assets', 'workspace_counters', 'workspaces'].map(table =>
        `DELETE FROM noticeos.${table} WHERE workspace_id = '${workspaceId}';`).join('\n'));
    }
  });
});

// The per-minute rows behind the Wall's minute pulse are parsed as strictly as
// the windows, and refusing them never costs the reading its live figure.
describe('the per-minute realtime rows', () => {
  const report = (rows: unknown[], dimension = 'minutesAgo') => ({
    dimensionHeaders: [{ name: dimension }],
    metricHeaders: [{ name: 'activeUsers' }],
    rows,
  });
  const row = (minute: unknown, value: unknown) => ({
    dimensionValues: [{ value: minute }],
    metricValues: [{ value }],
  });

  const refusal = (record: Record<string, unknown> | null) => {
    try { parseGa4MinuteRows(record); } catch (error) { return (error as { code?: string }).code; }
    return null;
  };

  it('reads each minute GA4 reports, oldest last, and nothing it does not', () => {
    expect(parseGa4MinuteRows(report([row('12', '1'), row('00', '3'), row('29', '40')]))).toEqual([
      { minutesAgo: 0, activeUsers: 3 },
      { minutesAgo: 12, activeUsers: 1 },
      { minutesAgo: 29, activeUsers: 40 },
    ]);
    expect(parseGa4MinuteRows(report([]))).toEqual([]);
  });

  it('keeps every shown minute of a busy site whose answer reaches past the 30', () => {
    const rows = Array.from({ length: 32 }, (_, minute) => row(String(minute).padStart(2, '0'), String(minute + 1)));
    const minutes = parseGa4MinuteRows(report(rows));
    expect(minutes).toHaveLength(30);
    expect(minutes.at(0)).toEqual({ minutesAgo: 0, activeUsers: 1 });
    expect(minutes.at(-1)).toEqual({ minutesAgo: 29, activeUsers: 30 });
  });

  it.each([
    ['a one-digit minute', [row('5', '1')], 'ga4_minutes_malformed_minute'],
    ['a minute that is not a number', [row('ab', '1')], 'ga4_minutes_malformed_minute'],
    ['the same minute twice', [row('03', '1'), row('03', '2')], 'ga4_minutes_malformed_duplicate_minute'],
    ['a negative count', [row('03', '-1')], 'ga4_minutes_malformed_count'],
    ['a fractional count', [row('03', '1.5')], 'ga4_minutes_malformed_count'],
    ['a missing count', [{ dimensionValues: [{ value: '03' }], metricValues: [] }], 'ga4_minutes_malformed_row'],
    ['a missing minute', [{ dimensionValues: [], metricValues: [{ value: '1' }] }], 'ga4_minutes_malformed_row'],
    ['a row with an extra dimension', [{ dimensionValues: [{ value: '03' }, { value: 'x' }], metricValues: [{ value: '1' }] }], 'ga4_minutes_malformed_row'],
  ])('refuses %s under its own code', (_case, rows, code) => {
    expect(refusal(report(rows))).toBe(code);
  });

  it('refuses a report of anything but minutes', () => {
    expect(refusal(report([], 'dateRange'))).toBe('ga4_minutes_malformed_headers');
    expect(refusal({ ...report([]), metricHeaders: [{ name: 'eventCount' }] })).toBe('ga4_minutes_malformed_headers');
    expect(refusal(null)).toBe('ga4_minutes_malformed_headers');
  });

  it('retains the shown minutes of a busy site from a live read', async () => {
    const rows = Array.from({ length: 31 }, (_, minute): [string, string] => [String(minute).padStart(2, '0'), '2']);
    const { fetchImpl } = realtimeFetch(200, {}, {}, { rows });
    const result = await runGa4Realtime(env, { nowMs: NOW, fetchImpl, tokenCache: new Map() });
    const reading = result.assets[0];
    if (reading?.status !== 'success') throw new Error('expected a successful reading');
    expect(reading.activeUsersByMinute?.filter(value => value === 2)).toHaveLength(30);
  });

  it('keeps the live figure when the minutes are refused: no pulse, never a guessed one', async () => {
    for (const minutes of [{ body: report([row('03', '-2')]) }, { status: 500 }] satisfies MinutesFixture[]) {
      await reset();
      const { fetchImpl } = realtimeFetch(200, {}, {}, minutes);
      const result = await runGa4Realtime(env, { nowMs: NOW, fetchImpl, tokenCache: new Map() });
      expect(result.assets[0]).toMatchObject({
        status: 'success',
        activeUsers5m: 7,
        activeUsers30m: 26,
        activeUsersByMinute: null,
        errorCode: null,
      });
    }
  });
});
