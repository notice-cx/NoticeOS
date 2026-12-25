import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { GA4_REPORTED_DAY_PATTERN, OS_TIME_ZONE } from '@noticeos/contract';
import {
  assumedTimeZoneEvent,
  googleTargets,
  parseGoogleTargets,
  runGoogleSignals,
} from '../src/google-signals.js';
import type { LaneRegister } from '../src/lane-mapping.js';
import { SignalError } from '../src/signal-store.js';
import { dateInTimeZone } from '../src/time-zone.js';
import { putCredential } from '../src/credentials.js';
import { EGRESS_DOWN_CODE, openEgressLaneRecord } from '../src/egress.js';
import { readGa4CoreReport } from '../src/ga4-core.js';
import { readPanelTrend } from '../src/panel-source.js';
import { WORKERD_TRANSPORT_ERROR, archiveAsset, credentialVerdict, cutUplink, openEgressFlags, pgRows, reset, storeSignalRun, storedCount, storedEgressChecks, storedHealthStates } from './helpers.js';

const NOW = Date.parse('2026-07-29T12:00:00.000Z');
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

/** The properties vitest.config.ts maps onto the test service account. Two,
 * so collecting every property and collecting the first one are different
 * numbers: a break-instead-of-continue regression is visible here. */
const GOOGLE_PROPERTIES = ['meadow.example', 'northwind.example'] as const;
/** One GA4 lane and one GSC lane per property. */
const GOOGLE_ATTEMPTS = GOOGLE_PROPERTIES.length * 2;
/** Daily observations one property's GA4 lane writes on a first collection. */
const GA4_OBSERVATIONS = 388;
const GSC_OBSERVATIONS = 388;

function googleFetch({
  ga4Status = 200,
  ga4Error = { message: 'GA4 property access denied' } as Record<string, unknown>,
  ga4Quota = null,
  gscStatus = 200,
  gscIncompleteDate = '2026-07-25',
  ga4TimeZone = null,
  ga4CurrentUsers,
}: {
  /** GA4's `metadata.timeZone`; null omits `metadata`, as the default fixture always has. */
  ga4TimeZone?: string | null;
  ga4CurrentUsers?: number;
  ga4Status?: number;
  /** The provider's `error` object, verbatim — its `status` is load-bearing. */
  ga4Error?: Record<string, unknown>;
  /** What the Data API reports the property has spent and has left. */
  ga4Quota?: { consumed: number; remaining: number } | null;
  gscStatus?: number;
  gscIncompleteDate?: string | null;
} = {}): { fetchImpl: typeof fetch; calls: { url: string; body: string }[] } {
  const calls: { url: string; body: string }[] = [];
  const fetchImpl = (async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const body =
      typeof init?.body === 'string'
        ? init.body
        : init?.body instanceof URLSearchParams
          ? init.body.toString()
          : '';
    calls.push({ url, body });
    if (url === TOKEN_URL) {
      return Response.json({ access_token: 'test-access-token', expires_in: 3600 });
    }
    if (url.includes('analyticsdata.googleapis.com')) {
      if (ga4Status !== 200) {
        return Response.json({ error: ga4Error }, { status: ga4Status });
      }
      return Response.json({
        dimensionHeaders: [{ name: 'date' }],
        metricHeaders: [
          { name: 'sessions' },
          { name: 'activeUsers' },
          { name: 'screenPageViews' },
          { name: 'eventCount' },
        ],
        rows: [
          {
            dimensionValues: [{ value: '20260726' }],
            metricValues: [{ value: '18' }, { value: '14' }, { value: '31' }, { value: '92' }],
          },
          {
            dimensionValues: [{ value: '20260727' }],
            metricValues: [{ value: '20' }, { value: '16' }, { value: '35' }, { value: '104' }],
          },
          ...(ga4CurrentUsers === undefined ? [] : [{
            dimensionValues: [{ value: '20260728' }],
            metricValues: ['0', String(ga4CurrentUsers), '0', '0'].map(value => ({ value })),
          }]),
        ],
        ...(ga4Quota
          ? {
              propertyQuota: {
                tokensPerDay: ga4Quota,
                tokensPerHour: { consumed: 2, remaining: 39_998 },
              },
            }
          : {}),
        ...(ga4TimeZone === null ? {} : { metadata: { timeZone: ga4TimeZone } }),
      });
    }
    if (url.includes('/searchAnalytics/query')) {
      if (gscStatus !== 200) {
        return Response.json(
          { error: { message: 'Search Console site access denied' } },
          { status: gscStatus },
        );
      }
      return Response.json({
        ...(gscIncompleteDate
          ? { metadata: { first_incomplete_date: gscIncompleteDate } }
          : {}),
        rows: [
          {
            keys: ['2026-07-25'],
            clicks: 9,
            impressions: 240,
            ctr: 0.0375,
            position: 8.2,
          },
          {
            keys: ['2026-07-26'],
            clicks: 12,
            impressions: 280,
            ctr: 0.0428,
            position: 7.8,
          },
        ],
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

beforeEach(reset);

describe('Google signal collector', () => {
  it('records only an explicit current property day, including a zero already stored by an older collector', async () => {
    const asset = GOOGLE_PROPERTIES[0];
    const nowMs = Date.parse('2026-07-29T02:00:00.000Z');
    const timeZone = 'America/Los_Angeles';
    const options = { nowMs, osTimeZone: 'UTC', assets: [asset], rawConfig: env.GOOGLE_SIGNAL_ACCOUNTS! };
    const read = (ga4CurrentUsers?: number, ga4Status?: number) => googleFetch({ ga4TimeZone: timeZone, ga4CurrentUsers, ga4Status });
    const hosted = { ...env, NOTICEOS_WORKSPACE_PROFILE: 'hosted' };
    const observed = () => pgRows<{ date: string; count: number }>(`SELECT o.observed_date AS date, o.value AS count
      FROM noticeos.signal_observations o JOIN noticeos.measurement_series s USING (workspace_id, series_id)
      WHERE s.integration = 'ga4' AND s.metric = 'active_users' AND o.observed_date >= '2026-07-25'
      ORDER BY o.observation_id`);
    const latest = () => pgRows<{ report_day: string | null; provisional_from: string | null; status: string }>(`SELECT
      substring(run_id FROM $1::text) AS report_day, provisional_from, status
      FROM noticeos.signal_runs WHERE integration = 'ga4' ORDER BY run_seq DESC LIMIT 1`, [GA4_REPORTED_DAY_PATTERN]);

    await runGoogleSignals(env, { ...options, ...read() });
    const previous = await observed();
    expect(previous).toContainEqual({ date: '2026-07-28', count: 0 });
    expect(previous).toContainEqual({ date: '2026-07-26', count: 14 });
    expect(previous).toContainEqual({ date: '2026-07-25', count: 0 });

    await runGoogleSignals(hosted, { ...options, ...read() });
    expect(await latest()).toEqual([{ report_day: null, provisional_from: '2026-07-27', status: 'success' }]);
    expect(await observed()).toEqual(previous);

    await runGoogleSignals(hosted, { ...options, ...read(0) });
    expect(await latest()).toEqual([{ report_day: '2026-07-28', provisional_from: '2026-07-27', status: 'success' }]);
    expect(await observed()).toEqual(previous);

    await runGoogleSignals(hosted, { ...options, ...read(23) });
    await runGoogleSignals(hosted, { ...options, ...read() });
    expect(await latest()).toEqual([{ report_day: null, provisional_from: '2026-07-27', status: 'success' }]);
    await runGoogleSignals(hosted, { ...options, ...read(17) });
    expect(await latest()).toEqual([{ report_day: '2026-07-28', provisional_from: '2026-07-27', status: 'success' }]);
    expect(await observed()).toEqual([...previous, { date: '2026-07-28', count: 23 }, { date: '2026-07-28', count: 17 }]);

    await runGoogleSignals(hosted, { ...options, ...read(undefined, 403) });
    expect(await latest()).toEqual([{ report_day: null, provisional_from: null, status: 'error' }]);
    expect(await observed()).toEqual([...previous, { date: '2026-07-28', count: 23 }, { date: '2026-07-28', count: 17 }]);
  });

  it.each([false, true])('keeps the longer GA4 deadline only when slow reports were saved in multiple hours (%s)', async (repeated) => {
    const hour = 3_600_000;
    const fixture = googleFetch();
    const timeouts = new WeakMap<AbortSignal, number>();
    const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
    const deadlines: number[][] = [];
    let time = NOW - hour;
    let delay = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => time);
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      const signal = originalTimeout(ms);
      timeouts.set(signal, ms);
      return signal;
    });
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith(':runReport') || url.endsWith('/searchAnalytics/query')) {
        deadlines.at(-1)!.push(timeouts.get(init!.signal!)!);
      }
      if (url.endsWith(':runReport')) time += delay;
      return fixture.fetchImpl(input, init);
    };
    const start = new Date(NOW).toISOString();
    const trialEnv = { ...env, GA4_DEADLINE_TRIAL_START: start };
    const run = async (offset: number, slow: boolean, scheduled = true) => {
      time = NOW + offset * hour;
      delay = slow ? 25_000 : 0;
      deadlines.push([]);
      const result = await runGoogleSignals(trialEnv, { scheduled, fetchImpl });
      expect(result.failed).toBe(0);
    };
    try {
      await run(-1, false);
      for (let index = 0; index < 6; index++) await run(index, index === 0 || (repeated && index === 5));
      await run(6, false);
      await run(7, false, false);
      const regular = [20_000, 20_000, 20_000, 20_000];
      const trial = [40_000, 40_000, 20_000, 20_000];
      expect(deadlines).toEqual([regular, ...Array(6).fill(trial), repeated ? trial : regular, regular]);
    } finally {
      clock.mockRestore();
      timeout.mockRestore();
    }
  });

  it('refreshes seven dates hourly and backfills both sources after a long gap', async () => {
    const fixture = googleFetch({ ga4TimeZone: 'UTC', gscIncompleteDate: null });
    const hour = 3_600_000;
    const day = 24 * hour;
    const firstAt = NOW + 12 * hour; // midnight UTC, still July 29 in Pacific time
    const run = (nowMs: number) => runGoogleSignals(env, { nowMs, scheduled: true, fetchImpl: fixture.fetchImpl, osTimeZone: 'UTC' });
    const ranges = () => ({
      ga4: fixture.calls.filter(call => call.url.endsWith(':runReport'))
        .map(call => JSON.parse(call.body).dateRanges[0]),
      gsc: fixture.calls.filter(call => call.url.endsWith('/searchAnalytics/query'))
        .map(call => {
          const { startDate, endDate, dataState } = JSON.parse(call.body);
          return { startDate, endDate, dataState };
        }),
    });
    const expectRanges = (offset: number, ga4Start: string, ga4End: string, gscStart: string, gscEnd: string) => {
      const calls = ranges();
      expect(calls.ga4.slice(offset)).toEqual(Array(2).fill({ startDate: ga4Start, endDate: ga4End }));
      expect(calls.gsc.slice(offset)).toEqual(Array(2).fill({ startDate: gscStart, endDate: gscEnd, dataState: 'all' }));
    };

    await run(firstAt);
    expectRanges(0, '2026-04-25', '2026-07-30', '2026-04-24', '2026-07-29');
    const skipped = await run(firstAt + 15 * 60_000);
    expect(skipped.deferred.map(entry => entry.reason)).toEqual(Array(4).fill('not-due'));
    expectRanges(0, '2026-04-25', '2026-07-30', '2026-04-24', '2026-07-29');

    await run(firstAt + hour);
    expectRanges(2, '2026-07-24', '2026-07-30', '2026-07-23', '2026-07-29');
    const history = await readPanelTrend(env, 'meadow.example', '2026-07-01');
    expect(history).toEqual(expect.arrayContaining([
      expect.objectContaining({ integration: 'ga4', date: '2026-07-01', metric: 'sessions', value: 0, provisional: 0 }),
      expect.objectContaining({ integration: 'gsc', date: '2026-07-01', metric: 'clicks', value: 0, provisional: 0 }),
      expect.objectContaining({ integration: 'gsc', date: '2026-07-29', metric: 'clicks', provisional: 1 }),
    ]));

    await run(firstAt + 9 * day);
    expectRanges(4, '2026-05-04', '2026-08-08', '2026-05-03', '2026-08-07');
  });

  it('rechecks all Search Console history when the last full read reaches a week', async () => {
    const fixture = googleFetch({ gscIncompleteDate: null });
    const day = 86_400_000;
    const run = (nowMs: number) => runGoogleSignals(env, { nowMs, scheduled: true, assets: ['meadow.example'], fetchImpl: fixture.fetchImpl });
    await run(NOW);
    await run(NOW + 6 * day);
    await run(NOW + 7 * day);
    expect(fixture.calls.filter(call => call.url.endsWith('/searchAnalytics/query'))
      .map(call => {
        const { startDate, endDate } = JSON.parse(call.body);
        return [startDate, endDate];
      })).toEqual([
      ['2026-04-24', '2026-07-29'],
      ['2026-07-29', '2026-08-04'],
      ['2026-05-01', '2026-08-05'],
    ]);
  });

  it('revisits a provider-reported provisional date before leaving it outside the hourly window', async () => {
    const early = googleFetch({ gscIncompleteDate: '2026-07-23' });
    await runGoogleSignals(env, { nowMs: NOW, scheduled: true, assets: ['meadow.example'], fetchImpl: early.fetchImpl });
    expect((await readPanelTrend(env, 'meadow.example', '2026-07-23'))
      .find(row => row.integration === 'gsc' && row.date === '2026-07-23' && row.metric === 'clicks'))
      .toMatchObject({ provisional: 1 });

    const settled = googleFetch({ gscIncompleteDate: '2026-07-29' });
    await runGoogleSignals(env, { nowMs: NOW + 86_400_000, scheduled: true, assets: ['meadow.example'], fetchImpl: settled.fetchImpl });
    const request = settled.calls.find(call => call.url.endsWith('/searchAnalytics/query'))!;
    expect(JSON.parse(request.body)).toMatchObject({ startDate: '2026-04-25', endDate: '2026-07-30' });
    expect((await readPanelTrend(env, 'meadow.example', '2026-07-23'))
      .find(row => row.integration === 'gsc' && row.date === '2026-07-23' && row.metric === 'clicks'))
      .toMatchObject({ provisional: 0 });
  });

  it('resolves a compiled per-account credential binding', () => {
    const encoded = btoa(
      JSON.stringify({
        client_email: 'signals@example.test',
        private_key: 'test-private-key',
      }),
    );
    const targets = parseGoogleTargets(
      JSON.stringify({
        'portfolio-signals': {
          service_account_binding: 'GOOGLE_SERVICE_ACCOUNT_PORTFOLIO_SIGNALS',
          properties: {
            'ferns.example': {
              ga4_property_id: '789',
              gsc_site_url: 'sc-domain:ferns.example',
            },
          },
        },
      }),
      (binding) =>
        binding === 'GOOGLE_SERVICE_ACCOUNT_PORTFOLIO_SIGNALS' ? encoded : undefined,
    );

    expect(targets.map(({ account, asset, integration, propertyRef }) => ({
      account,
      asset,
      integration,
      propertyRef,
    }))).toEqual([
      {
        account: 'portfolio-signals',
        asset: 'ferns.example',
        integration: 'ga4',
        propertyRef: '789',
      },
      {
        account: 'portfolio-signals',
        asset: 'ferns.example',
        integration: 'gsc',
        propertyRef: 'sc-domain:ferns.example',
      },
    ]);
  });

  it('reuses one scoped token per account and stores normalized daily snapshots', async () => {
    const { fetchImpl, calls } = googleFetch();
    const result = await runGoogleSignals(env, { nowMs: NOW, fetchImpl });

    expect(result).toMatchObject({
      attempted: GOOGLE_ATTEMPTS,
      succeeded: GOOGLE_ATTEMPTS,
      failed: 0,
    });
    // One token per account per SCOPE — two properties on one account still
    // mint two, which is the point of the account-centric credential map.
    expect(calls.filter((call) => call.url === TOKEN_URL)).toHaveLength(2);
    expect(calls.some((call) => call.body.includes('assertion='))).toBe(true);
    expect(await storedCount(`SELECT count(*)::int AS n FROM noticeos.signal_runs`)).toBe(GOOGLE_ATTEMPTS);
    expect(await storedCount(`SELECT count(*)::int AS n FROM noticeos.signal_observations`)).toBe(
      GOOGLE_PROPERTIES.length * (GA4_OBSERVATIONS + GSC_OBSERVATIONS),
    );

    // Every configured property collected, not just the first one.
    const collected = await env.STORE.read((tx) =>
      tx.query<{ asset: string; integration: string; propertyRef: string }>(
        `SELECT asset_id AS asset, integration, property_ref AS "propertyRef" FROM noticeos.signal_runs
          ORDER BY asset_id COLLATE "C", integration COLLATE "C"`,
      ),
    );
    expect(collected).toEqual([
      { asset: 'meadow.example', integration: 'ga4', propertyRef: '123456' },
      { asset: 'meadow.example', integration: 'gsc', propertyRef: 'sc-domain:meadow.example' },
      { asset: 'northwind.example', integration: 'ga4', propertyRef: '654321' },
      { asset: 'northwind.example', integration: 'gsc', propertyRef: 'sc-domain:northwind.example' },
    ]);

    const [ga4] = await env.STORE.read((tx) =>
      tx.query<{
        credentialRef: string;
        propertyRef: string;
        windowStart: string;
        windowEnd: string;
        dataState: string;
        provisionalFrom: string | null;
        providerRows: number;
        observationCount: number;
      }>(
        `SELECT credential_ref AS "credentialRef", property_ref AS "propertyRef",
                window_start AS "windowStart", window_end AS "windowEnd",
                data_state AS "dataState", provisional_from AS "provisionalFrom",
                provider_rows AS "providerRows", observation_count AS "observationCount"
           FROM noticeos.signal_runs WHERE integration = 'ga4' AND asset_id = 'meadow.example'`,
      ),
    );
    expect(ga4).toEqual({
      credentialRef: 'test-signals',
      propertyRef: '123456',
      windowStart: '2026-04-24',
      windowEnd: '2026-07-29',
      dataState: 'includes-provisional',
      // Yesterday too: GA4 has not finished attributing it.
      provisionalFrom: '2026-07-28',
      providerRows: 2,
      observationCount: GA4_OBSERVATIONS,
    });
    const [gsc] = await env.STORE.read((tx) =>
      tx.query<{ dataState: string; provisionalFrom: string | null }>(
        `SELECT data_state AS "dataState", provisional_from AS "provisionalFrom"
           FROM noticeos.signal_runs WHERE integration = 'gsc' AND asset_id = 'meadow.example'`,
      ),
    );
    expect(gsc).toEqual({
      dataState: 'includes-provisional',
      provisionalFrom: '2026-07-25',
    });

    const activeUsers = await env.STORE.read((tx) =>
      tx.query<{ asset: string; date: string; value: number }>(
        `SELECT s.asset_id AS asset, o.observed_date AS date, o.value
           FROM noticeos.signal_observations o
           JOIN noticeos.measurement_series s ON s.workspace_id = o.workspace_id AND s.series_id = o.series_id
          WHERE s.integration = 'ga4' AND s.metric = 'active_users' AND o.value > 0
          ORDER BY s.asset_id COLLATE "C", o.observed_date`,
      ),
    );
    expect(activeUsers).toEqual([
      { asset: 'meadow.example', date: '2026-07-26', value: 14 },
      { asset: 'meadow.example', date: '2026-07-27', value: 16 },
      { asset: 'northwind.example', date: '2026-07-26', value: 14 },
      { asset: 'northwind.example', date: '2026-07-27', value: 16 },
    ]);

    await runGoogleSignals(env, { nowMs: NOW, fetchImpl });
    expect(await storedCount(`SELECT count(*)::int AS n FROM noticeos.signal_runs`)).toBe(GOOGLE_ATTEMPTS * 2);
    expect(await storedCount(`SELECT count(*)::int AS n FROM noticeos.signal_observations`)).toBe(
      GOOGLE_PROPERTIES.length * (GA4_OBSERVATIONS + GSC_OBSERVATIONS),
    );
  });

  it('reads no property of an archived site and still collects the active one beside it', async () => {
    onTestFinished(await archiveAsset('northwind.example'));
    const { fetchImpl, calls } = googleFetch();
    const result = await runGoogleSignals(env, { nowMs: NOW, fetchImpl });

    expect(result).toMatchObject({ attempted: 2, succeeded: 2, failed: 0 });
    const collected = await pgRows<{ asset: string; integration: string }>(
      `SELECT asset_id AS asset, integration FROM noticeos.signal_runs ORDER BY integration COLLATE "C"`,
    );
    expect(collected).toEqual([
      { asset: 'meadow.example', integration: 'ga4' },
      { asset: 'meadow.example', integration: 'gsc' },
    ]);
    expect(calls.some((call) => call.url.includes('654321') || call.url.includes('northwind.example'))).toBe(false);
  });

  it('keeps a GA4 day provisional until it has been collected two days after it', async () => {
    // A day collected at D+1 can still carry a large share of its sessions as
    // "Unassigned" that a D+2 read attributes correctly. So yesterday is
    // provisional too, and the trend the panel publishes says so.
    const { fetchImpl } = googleFetch();
    await runGoogleSignals(env, { nowMs: NOW, fetchImpl });

    const trend = await readPanelTrend(env, 'meadow.example', '2026-07-26');
    const provisional = (date: string): number[] =>
      trend
        .filter((row) => row.integration === 'ga4' && row.date === date)
        .map((row) => row.provisional);
    // NOW is 2026-07-29 in the property's zone: today and yesterday are still
    // being processed, the day before yesterday has had its two days.
    expect(provisional('2026-07-29')).toEqual([1, 1, 1, 1]);
    expect(provisional('2026-07-28')).toEqual([1, 1, 1, 1]);
    expect(provisional('2026-07-27')).toEqual([0, 0, 0, 0]);
    // Search Console keeps its own, provider-stated boundary.
    expect(
      trend.filter((row) => row.integration === 'gsc' && row.date === '2026-07-26').map((row) => row.provisional),
    ).toEqual([1, 1, 1, 1]);
  });

  it('treats today as provisional when GSC omits incomplete-date metadata', async () => {
    const { fetchImpl } = googleFetch({ gscIncompleteDate: null });
    await runGoogleSignals(env, { nowMs: NOW, fetchImpl });
    const [gsc] = await env.STORE.read((tx) =>
      tx.query<{ dataState: string; provisionalFrom: string | null }>(
        `SELECT data_state AS "dataState", provisional_from AS "provisionalFrom"
           FROM noticeos.signal_runs WHERE integration = 'gsc' AND asset_id = 'meadow.example'`,
      ),
    );
    expect(gsc).toEqual({
      dataState: 'includes-provisional',
      provisionalFrom: '2026-07-29',
    });
  });

  it('uses provider reporting days before UTC rolls into a nonexistent tomorrow', async () => {
    const { fetchImpl } = googleFetch({ gscIncompleteDate: null });
    const lateAfternoonPacific = Date.parse('2026-07-30T00:30:00.000Z');
    await runGoogleSignals(env, { nowMs: lateAfternoonPacific, fetchImpl });
    const runs = await env.STORE.read((tx) =>
      tx.query<{
        integration: string;
        windowStart: string;
        windowEnd: string;
        provisionalFrom: string | null;
      }>(
        `SELECT DISTINCT integration COLLATE "C" AS integration, window_start AS "windowStart",
                window_end AS "windowEnd", provisional_from AS "provisionalFrom"
           FROM noticeos.signal_runs
          ORDER BY 1`,
      ),
    );
    // DISTINCT: the window is a property of the clock, so every property's run
    // must land on the same one — two rows here would be two different days.
    expect(runs).toEqual([
      {
        integration: 'ga4',
        windowStart: '2026-04-24',
        windowEnd: '2026-07-29',
        provisionalFrom: '2026-07-28',
      },
      {
        integration: 'gsc',
        windowStart: '2026-04-24',
        windowEnd: '2026-07-29',
        provisionalFrom: '2026-07-29',
      },
    ]);
    expect(await storedCount(`SELECT count(*)::int AS n FROM noticeos.signal_runs`)).toBe(GOOGLE_ATTEMPTS);
  });

  it('records one provider failure without blocking the other signal lane', async () => {
    const { fetchImpl } = googleFetch({ ga4Status: 403 });
    const result = await runGoogleSignals(env, { nowMs: NOW, fetchImpl });

    // The GA4 lane fails for BOTH properties and the GSC lane survives for
    // both: isolation is per (property, integration), not per integration.
    expect(result).toMatchObject({
      attempted: GOOGLE_ATTEMPTS,
      succeeded: GOOGLE_PROPERTIES.length,
      failed: GOOGLE_PROPERTIES.length,
    });
    const runs = await env.STORE.read((tx) =>
      tx.query<{
        asset: string;
        integration: string;
        status: string;
        errorCode: string | null;
        errorMessage: string | null;
        observationCount: number;
      }>(
        `SELECT asset_id AS asset, integration, status, error_code AS "errorCode",
                error_message AS "errorMessage", observation_count AS "observationCount"
           FROM noticeos.signal_runs ORDER BY asset_id COLLATE "C", integration COLLATE "C"`,
      ),
    );
    expect(runs).toEqual(
      GOOGLE_PROPERTIES.flatMap((asset) => [
        {
          asset,
          integration: 'ga4',
          status: 'error',
          errorCode: 'ga4_http_403',
          errorMessage: 'GA4 property access denied',
          observationCount: 0,
        },
        {
          asset,
          integration: 'gsc',
          status: 'success',
          errorCode: null,
          errorMessage: null,
          observationCount: GSC_OBSERVATIONS,
        },
      ]),
    );
  });

  it('records every failed property on the credential verdict', async () => {
    await putCredential(env, {
      provider: 'google',
      fields: { GOOGLE_SIGNAL_ACCOUNTS: env.GOOGLE_SIGNAL_ACCOUNTS! },
    });
    const { fetchImpl } = googleFetch({ ga4Status: 403, gscStatus: 403 });
    const result = await runGoogleSignals(env, { nowMs: NOW, fetchImpl });
    expect(result).toMatchObject({ attempted: GOOGLE_ATTEMPTS, succeeded: 0, failed: GOOGLE_ATTEMPTS });

    const stamped = await credentialVerdict('google');
    expect(stamped?.lastError?.match(/\d+/g)).toEqual([String(GOOGLE_ATTEMPTS), String(GOOGLE_ATTEMPTS)]);
  });

  describe('when the OS is what is down', () => {
    /** Everything a dead night may leave behind, in one read. */
    async function residue(): Promise<{ runs: number; health: number; egressFlags: number }> {
      return {
        runs: await storedCount(`SELECT count(*)::int AS n FROM noticeos.signal_runs`),
        health: (await storedHealthStates()).length,
        egressFlags: await openEgressFlags(),
      };
    }

    it('accuses no property when the token mint never reached Google', async () => {
      const result = await runGoogleSignals(env, {
        nowMs: NOW,
        fetchImpl: cutUplink(googleFetch().fetchImpl),
      });

      // The collections did not happen, so they still count as failed — but
      // nobody is blamed: no `request_failed` row, no degraded Health cell.
      expect(result).toMatchObject({
        attempted: GOOGLE_ATTEMPTS,
        succeeded: 0,
        failed: GOOGLE_ATTEMPTS,
      });
      for (const outcome of result.outcomes) {
        expect(outcome).toMatchObject({
          status: 'error',
          egressDown: true,
          errorCode: EGRESS_DOWN_CODE,
        });
      }
      expect(await residue()).toEqual({ runs: 0, health: 0, egressFlags: 1 });
      // One question for the whole run, one fact on the OS row.
      expect(result.egress).toMatchObject({
        up: false,
        probes: 1,
        fired: 1,
        unmeasuredAssets: [...GOOGLE_PROPERTIES],
      });
    });

    it('holds the same line when the uplink dies after the token was minted', async () => {
      const result = await runGoogleSignals(env, {
        nowMs: NOW,
        fetchImpl: cutUplink(googleFetch().fetchImpl, { through: (url) => url === TOKEN_URL }),
      });

      expect(result).toMatchObject({ succeeded: 0, failed: GOOGLE_ATTEMPTS });
      expect(result.outcomes.every((outcome) => outcome.egressDown === true)).toBe(true);
      expect(await residue()).toEqual({ runs: 0, health: 0, egressFlags: 1 });
    });

    it('still blames Google when the OS can reach the world', async () => {
      // The regression guard: a provider that never answers while the beacons
      // do is the provider's failure, recorded exactly as before.
      const result = await runGoogleSignals(env, {
        nowMs: NOW,
        fetchImpl: cutUplink(googleFetch().fetchImpl, {
          beaconUp: true,
          through: (url) => url === TOKEN_URL,
        }),
      });

      expect(result).toMatchObject({ succeeded: 0, failed: GOOGLE_ATTEMPTS });
      expect(result.outcomes.some((outcome) => outcome.egressDown)).toBe(false);
      expect(
        await storedCount(
          `SELECT count(*)::int AS n FROM noticeos.signal_runs
            WHERE status = 'error' AND error_code = 'request_failed' AND error_message = $1`,
          [WORKERD_TRANSPORT_ERROR],
        ),
      ).toBe(GOOGLE_ATTEMPTS);
      expect(result.egress).toMatchObject({ up: true, probes: 1, fired: 0 });
      expect(await openEgressFlags()).toBe(0);
    });

    it('keeps a quota-deferred property owed until collection can resume', async () => {
      const fetchImpl = googleFetch().fetchImpl;
      await runGoogleSignals(env, { nowMs: NOW, fetchImpl: cutUplink(fetchImpl) });
      expect(await openEgressFlags()).toBe(1);

      await readGa4CoreReport(env.STORE, '123456', async () =>
        Response.json({ error: { message: 'Exhausted server errors quota.' } }, { status: 429 }),
      {}, { clock: () => NOW, lane: 'signal-dumps', maxBytes: 1024 });
      const restored = cutUplink(fetchImpl, { beaconUp: true, through: () => true });
      const during = await runGoogleSignals(env, { nowMs: NOW + 900_000, fetchImpl: restored });
      expect(during.egress).toMatchObject({ up: true, resolved: 0 });
      expect((await openEgressLaneRecord(env, 'google-signals'))?.unmeasuredAssets).toEqual(['meadow.example']);

      const after = await runGoogleSignals(env, { nowMs: NOW + 3_600_000, fetchImpl: restored });
      expect(after.outcomes).toContainEqual(expect.objectContaining({ asset: 'meadow.example', integration: 'ga4', status: 'success' }));
      expect(await openEgressFlags()).toBe(0);
    });

    it('asks nothing on a healthy run', async () => {
      const result = await runGoogleSignals(env, { nowMs: NOW, fetchImpl: googleFetch().fetchImpl });
      expect(result.egress).toMatchObject({ checked: false, probes: 0 });
      expect(await storedEgressChecks()).toBe(0);
    });
  });

  describe('GA4 quota', () => {
    async function quotaFlag(): Promise<{ message: string; ruleInputs: string } | null> {
      const [row] = await pgRows<{ message: string; ruleInputs: string }>(
        `SELECT message, rule_inputs::text AS "ruleInputs" FROM noticeos.current_flags
          WHERE rule_id = 'ga4-quota-pressure' AND resolved_at IS NULL LIMIT 1`,
      );
      return row ?? null;
    }

    it('requests quota with each GA4 daily report', async () => {
      const { fetchImpl, calls } = googleFetch({ ga4Quota: { consumed: 100, remaining: 199_900 } });
      await runGoogleSignals(env, { nowMs: NOW, fetchImpl });

      const ga4 = calls.filter((call) => call.url.includes('analyticsdata.googleapis.com'));
      expect(ga4).toHaveLength(GOOGLE_PROPERTIES.length);
      for (const call of ga4) {
        expect(JSON.parse(call.body) as { returnPropertyQuota?: boolean }).toMatchObject({
          returnPropertyQuota: true,
        });
      }
      expect(await quotaFlag()).toBeNull();
    });

    it('flags a thin budget on the property spending it, then retracts when it refills', async () => {
      await runGoogleSignals(env, {
        nowMs: NOW,
        fetchImpl: googleFetch({ ga4Quota: { consumed: 10, remaining: 10_000 } }).fetchImpl,
      });

      // The budget is per property, so the flag is too — one on each, not one
      // portfolio-wide alert standing in for whichever property was read first.
      const flagged = await pgRows<{ asset: string }>(
        `SELECT asset_id AS asset FROM noticeos.current_flags WHERE rule_id = 'ga4-quota-pressure' ORDER BY asset_id COLLATE "C"`,
      );
      expect(flagged.map((row) => row.asset)).toEqual([...GOOGLE_PROPERTIES]);

      const flag = await quotaFlag();
      expect(JSON.parse(flag!.ruleInputs) as Record<string, unknown>).toMatchObject({
        lane: 'google-signals',
        tokensPerDay: { consumed: 10, remaining: 10_000 },
      });

      await runGoogleSignals(env, {
        nowMs: NOW + 900_000,
        fetchImpl: googleFetch({ ga4Quota: { consumed: 100, remaining: 199_900 } }).fetchImpl,
      });
      expect(await quotaFlag()).toBeNull();
    });

    it('tells an exhausted budget apart from an ordinary rate limit', async () => {
      const errorCode = async (): Promise<string | null> =>
        (
          await env.STORE.read((tx) =>
            tx.query<{ errorCode: string }>(
              `SELECT error_code AS "errorCode" FROM noticeos.signal_runs
                WHERE integration = 'ga4' AND status = 'error'
                ORDER BY finished_at DESC, run_seq LIMIT 1`,
            ),
          )
        )[0]?.errorCode ?? null;

      await runGoogleSignals(env, {
        nowMs: NOW,
        fetchImpl: googleFetch({
          ga4Status: 429,
          ga4Error: { code: 429, message: 'Too many concurrent requests.' },
        }).fetchImpl,
      });
      expect(await errorCode()).toBe('ga4_http_429');

      await runGoogleSignals(env, {
        nowMs: NOW + 5 * 60_000,
        fetchImpl: googleFetch({
          ga4Status: 429,
          ga4Error: {
            code: 429,
            status: 'RESOURCE_EXHAUSTED',
            message: 'Exhausted property tokens for today.',
          },
        }).fetchImpl,
      });
      expect(await errorCode()).toBe('ga4_quota_exhausted');
    });
  });
});

// Two ways in, one collector. Nothing below the auth layer knows which kind it
// holds: the same parse produces a target either way, and the same 401
// recovery runs for both.
describe('authenticating a pull', () => {
  const ACCOUNTS = JSON.stringify({
    'test-signals': {
      properties: {
        'meadow.example': { ga4_property_id: '123456', gsc_site_url: 'sc-domain:meadow.example' },
      },
    },
  });
  const GRANT = {
    clientId: '123-abc.apps.googleusercontent.com',
    clientSecret: 'SEKRIT-client',
    refreshToken: 'SEKRIT-refresh',
    account: 'ops@example.test',
    scopes: [],
  };

  it('authenticates a map entry with no key using the sign-in', () => {
    const targets = parseGoogleTargets(ACCOUNTS, undefined, 'store', GRANT);
    expect(targets).toHaveLength(2);
    for (const target of targets) {
      expect(target.auth.kind).toBe('oauth');
      if (target.auth.kind !== 'oauth') throw new Error('unreachable');
      expect(target.auth.grant.account).toBe('ops@example.test');
    }
  });

  it('refuses a map entry without a key or sign-in and names the missing field', () => {
    expect(() => parseGoogleTargets(ACCOUNTS)).toThrowError(/service_account_b64/);
  });

  it('prefers the entry OWN key over the sign-in, so a map keeps working', () => {
    const encoded = btoa(
      JSON.stringify({
        client_email: 'signals@example.test',
        private_key: 'test-private-key',
      }),
    );
    const targets = parseGoogleTargets(
      JSON.stringify({
        'test-signals': {
          service_account_b64: encoded,
          properties: { 'meadow.example': { ga4_property_id: '123456' } },
        },
      }),
      undefined,
      'store',
      GRANT,
    );
    expect(targets[0]!.auth.kind).toBe('service-account');
  });

  it('gets a fresh token and retries ONCE when a provider answers 401', async () => {
    // A pull over a large portfolio can outlive an hour-long token. One retry
    // fixes that; a second would turn a broken credential into a burst of
    // requests against Google. The refreshed token is then SHARED by the rest
    // of the account's properties rather than minted again for each.
    let ga4Calls = 0;
    const tokens: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === TOKEN_URL) {
        const token = `test-access-token-${tokens.length + 1}`;
        tokens.push(token);
        return Response.json({ access_token: token, expires_in: 3600 });
      }
      if (url.includes('analyticsdata.googleapis.com')) {
        ga4Calls += 1;
        // The FIRST minted token is refused; anything minted after that
        // refusal is served.
        if (new Headers(init?.headers).get('authorization') === 'Bearer test-access-token-1') {
          return Response.json({ error: { message: 'Invalid Credentials' } }, { status: 401 });
        }
        return Response.json({
          dimensionHeaders: [{ name: 'date' }],
          metricHeaders: [
            { name: 'sessions' },
            { name: 'activeUsers' },
            { name: 'screenPageViews' },
            { name: 'eventCount' },
          ],
          rows: [],
          metadata: { timeZone: 'America/Los_Angeles' },
        });
      }
      // Search Console answers plainly; this test is about the GA4 lane.
      return Response.json({ rows: [] });
    }) as typeof fetch;

    const result = await runGoogleSignals(env, { nowMs: NOW, fetchImpl });

    expect(result.failed).toBe(0);
    expect(result.attempted).toBe(GOOGLE_ATTEMPTS);
    // THREE GA4 calls across two properties: a refusal, its retry, and the
    // second property served straight off the token the retry earned.
    expect(ga4Calls).toBe(3);
    expect(tokens.length).toBeGreaterThanOrEqual(2);
  });
});

// A site added after the account map was written is mapped on its Data sources
// tab only. On an install with no sign-in, the map's service account has to
// collect it, or the tab reads "Mapped" while nothing is ever asked for.
describe('a register mapping on a service-account install', () => {
  const KEY = btoa(
    JSON.stringify({ client_email: 'signals@example.test', private_key: 'test-private-key' }),
  );
  const ONE_ACCOUNT = JSON.stringify({
    'test-signals': {
      service_account_b64: KEY,
      properties: {
        'meadow.example': { ga4_property_id: '123456', gsc_site_url: 'sc-domain:meadow.example' },
      },
    },
  });
  /** acorn.example is in no account map anywhere: the register alone maps it. */
  const ACORN: LaneRegister = {
    assets: {
      'acorn.example': {
        ga4: { propertyId: '777777' },
        gsc: { siteUrl: 'sc-domain:acorn.example' },
      },
    },
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('collects the register-mapped asset with the map’s service account', () => {
    const targets = googleTargets({ accounts: ONE_ACCOUNT, oauth: null }, 'store', undefined, ACORN);
    expect(
      targets.map(({ asset, integration, propertyRef, mappingSource }) =>
        `${asset} ${integration} ${propertyRef} ${mappingSource}`),
    ).toEqual([
      'meadow.example ga4 123456 credential',
      'meadow.example gsc sc-domain:meadow.example credential',
      'acorn.example ga4 777777 register',
      'acorn.example gsc sc-domain:acorn.example register',
    ]);
    for (const target of targets.filter((target) => target.asset === 'acorn.example')) {
      expect(target.auth.kind).toBe('service-account');
      if (target.auth.kind !== 'service-account') throw new Error('unreachable');
      expect(target.auth.account.clientEmail).toBe('signals@example.test');
      // signal_runs names the key that ran the pull, never a sign-in.
      expect(target.account).toBe('test-signals');
      expect(target.credentialRef).toBe('store:test-signals');
      expect(target.timeZoneAssumed).toBe(true);
    }
  });

  it('refuses an absent account map and sign-in with the missing binding identifier', () => {
    let thrown: unknown;
    try {
      googleTargets({ accounts: undefined, oauth: null }, 'env', undefined, ACORN);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SignalError);
    expect((thrown as SignalError).code).toBe('config_missing');
    expect((thrown as SignalError).message).toContain('GOOGLE_SIGNAL_ACCOUNTS');
  });

  it('adds nothing when the map holds no account to authenticate it', () => {
    expect(googleTargets({ accounts: '{}', oauth: null }, 'env', undefined, ACORN)).toEqual([]);
  });

  it('collects an asset the map names and the register overrides once, on the map’s account', () => {
    const both: LaneRegister = {
      assets: { ...ACORN.assets, 'meadow.example': { ga4: { propertyId: '999999' } } },
    };
    const targets = googleTargets({ accounts: ONE_ACCOUNT, oauth: null }, 'env', undefined, both);
    expect(targets).toHaveLength(4);
    const meadowGa4 = targets.filter(
      (target) => target.asset === 'meadow.example' && target.integration === 'ga4',
    );
    expect(meadowGa4).toHaveLength(1);
    expect(meadowGa4[0]).toMatchObject({
      account: 'test-signals',
      propertyRef: '999999',
      mappingSource: 'register',
    });
  });

  it('picks the account that already reads the data source when the map holds several, and says so', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const twoAccounts = JSON.stringify({
      'analytics-signals': {
        service_account_b64: KEY,
        properties: { 'meadow.example': { ga4_property_id: '123456' } },
      },
      'search-signals': {
        service_account_b64: KEY,
        properties: { 'northwind.example': { gsc_site_url: 'sc-domain:northwind.example' } },
      },
    });
    const targets = googleTargets({ accounts: twoAccounts, oauth: null }, 'env', undefined, ACORN);
    const acorn = Object.fromEntries(
      targets
        .filter((target) => target.asset === 'acorn.example')
        .map((target) => [target.integration, target.account]),
    );
    expect(acorn).toEqual({ ga4: 'analytics-signals', gsc: 'search-signals' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warn.mock.calls[0]![0]))).toEqual({
      event: 'google_register_account_chosen',
      choices: [
        { asset: 'acorn.example', integration: 'ga4', account: 'analytics-signals' },
        { asset: 'acorn.example', integration: 'gsc', account: 'search-signals' },
      ],
    });

    // The same choice again says nothing new; another one is said.
    googleTargets({ accounts: twoAccounts, oauth: null }, 'env', undefined, ACORN);
    expect(warn).toHaveBeenCalledTimes(1);

    // Neither account reads the data source: the first one is the answer.
    const ga4Only = JSON.stringify({
      'first-signals': { service_account_b64: KEY, properties: {} },
      'second-signals': {
        service_account_b64: KEY,
        properties: { 'meadow.example': { ga4_property_id: '123456' } },
      },
    });
    const gsc = googleTargets({ accounts: ga4Only, oauth: null }, 'env', undefined, ACORN)
      .find((target) => target.asset === 'acorn.example' && target.integration === 'gsc');
    expect(gsc?.account).toBe('first-signals');
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('asks Google for the register-mapped asset on a real run', async () => {
    // The suite's own GOOGLE_SIGNAL_ACCOUNTS binding names meadow.example and
    // northwind.example under a real generated key.
    const { fetchImpl, calls } = googleFetch();
    const result = await runGoogleSignals(env, { nowMs: NOW, fetchImpl, laneRegister: ACORN });
    expect(calls.some((call) => call.url.includes('/properties/777777:runReport'))).toBe(true);
    expect(
      calls.some((call) => call.url.includes(encodeURIComponent('sc-domain:acorn.example'))),
    ).toBe(true);
    expect(
      result.outcomes
        .filter((outcome) => outcome.asset === 'acorn.example')
        .map(({ integration, status, mappingSource }) => ({ integration, status, mappingSource })),
    ).toEqual([
      { integration: 'ga4', status: 'success', mappingSource: 'register' },
      { integration: 'gsc', status: 'success', mappingSource: 'register' },
    ]);
    expect(result.attempted).toBe(GOOGLE_ATTEMPTS + 2);
  });
});

// The day boundary a GA4 property is read in when its config entry names none.
// A literal zone in the Worker source would be a fact about one portfolio that
// a self-hoster in another zone could only change by editing TypeScript, and
// whose only symptom is rows landing on the wrong day.
describe('GA4 fallback reporting timezone', () => {
  /** The shipped fixture states no `time_zone` for either property, which is
   * exactly the case this fallback exists for. */
  function targets(timeZone?: string) {
    return parseGoogleTargets(
      JSON.stringify({
        'test-signals': {
          service_account_b64: btoa(
            JSON.stringify({
              client_email: 'signals@example.test',
              private_key: 'test-private-key',
            }),
          ),
          properties: {
            'meadow.example': {
              ga4_property_id: '123456',
              gsc_site_url: 'sc-domain:meadow.example',
              ...(timeZone === undefined ? {} : { time_zone: timeZone }),
            },
          },
        },
      }),
    );
  }

  it('falls back to the configured OS clock, not a literal', () => {
    const ga4 = targets().find((target) => target.integration === 'ga4')!;
    // The equality is the point: it holds only while the fallback is
    // OS_TIME_ZONE. Asserting a literal zone would break the day an operator
    // changes config/constants.json — the one case that has to keep working.
    expect(ga4.timeZone).toBe(OS_TIME_ZONE);
    expect(ga4.timeZoneAssumed).toBe(true);
  });

  it('never overrides a zone the config actually states', () => {
    const ga4 = targets('Europe/Warsaw').find((target) => target.integration === 'ga4')!;
    expect(ga4.timeZone).toBe('Europe/Warsaw');
    // Stated, so nothing was assumed and nothing is announced.
    expect(ga4.timeZoneAssumed).toBe(false);
    expect(assumedTimeZoneEvent(targets('Europe/Warsaw'))).toBeNull();
  });

  it('buckets a property that states no zone by the configured clock', async () => {
    const { fetchImpl, calls } = googleFetch();
    await runGoogleSignals(env, { nowMs: NOW, fetchImpl });

    const ga4Call = calls.find((call) => call.url.includes('analyticsdata.googleapis.com'))!;
    const range = (
      JSON.parse(ga4Call.body) as { dateRanges: { startDate: string; endDate: string }[] }
    ).dateRanges[0]!;
    // "Today" in the configured zone, computed the same way the collector does
    // rather than written down — so this stays true if the operator moves the
    // OS clock, which is the change the fallback was made configurable for.
    expect(range.endDate).toBe(dateInTimeZone(NOW, OS_TIME_ZONE));
  });

  it('announces the assumption once per pull, naming the zone and properties', () => {
    // Built apart from the printing because a test inside workerd cannot see the
    // lane's own console. GSC is excluded — its boundary is Google's documented
    // PT and was never a guess.
    expect(assumedTimeZoneEvent(targets())).toEqual({
      event: 'ga4_time_zone_assumed',
      timeZone: OS_TIME_ZONE,
      assets: ['meadow.example'],
    });
  });

  it('assumes the zone saved in Settings over the compiled one, and says which', async () => {
    // What dispatch.ts hands the lane from the config store on a cron fire.
    const saved = parseGoogleTargets(
      JSON.stringify({
        'test-signals': {
          service_account_b64: btoa(JSON.stringify({ client_email: 'signals@example.test', private_key: 'test-private-key' })),
          properties: { 'meadow.example': { ga4_property_id: '123456', gsc_site_url: 'sc-domain:meadow.example' } },
        },
      }),
      undefined, 'env', null, undefined, 'Pacific/Kiritimati',
    );
    expect(saved.find((target) => target.integration === 'ga4')).toMatchObject({ timeZone: 'Pacific/Kiritimati', timeZoneAssumed: true });
    expect(assumedTimeZoneEvent(saved)).toEqual({
      event: 'ga4_time_zone_assumed',
      timeZone: 'Pacific/Kiritimati',
      assets: ['meadow.example'],
    });

    const { fetchImpl, calls } = googleFetch();
    await runGoogleSignals(env, { nowMs: NOW, fetchImpl, osTimeZone: 'Pacific/Kiritimati' });
    const ga4Call = calls.find((call) => call.url.includes('analyticsdata.googleapis.com'))!;
    const range = (JSON.parse(ga4Call.body) as { dateRanges: { endDate: string }[] }).dateRanges[0]!;
    expect(range.endDate).toBe(dateInTimeZone(NOW, 'Pacific/Kiritimati'));
  });
});

// A moved day boundary is a change to one provider resource. Repointing the
// asset at a different GA4 property that happens to report in another zone is
// a new series, not a timezone change, and must file nothing.
describe('GA4 reporting-timezone change detection', () => {
  const PT = 'America/Los_Angeles';
  const ET = 'America/New_York';

  /** An earlier successful meadow.example GA4 run on `propertyRef`, in `timeZone`. */
  async function priorGa4Run(propertyRef: string, timeZone: string): Promise<void> {
    await storeSignalRun({
      id: crypto.randomUUID(),
      asset: 'meadow.example',
      integration: 'ga4',
      credential_ref: 'test-signals',
      property_ref: propertyRef,
      finished_at: '2026-07-28T12:00:00.000Z',
      window_start: '2026-07-01',
      window_end: '2026-07-28',
      provider_rows: 0,
      time_zone: timeZone,
    });
  }

  async function timeZoneAnnotations(): Promise<
    { asset: string; day: string; kind: string; ref: string }[]
  > {
    return pgRows<{ asset: string; day: string; kind: string; ref: string }>(
      `SELECT asset_id AS asset, (at AT TIME ZONE 'UTC')::date AS day, kind, ref FROM noticeos.annotations
        WHERE ref LIKE 'reporting-time-zone-changed:%' ORDER BY asset_id COLLATE "C"`,
    );
  }

  it('files a change when the same property reports a new zone', async () => {
    // '123456' is the property vitest.config.ts maps meadow.example's GA4 onto.
    await priorGa4Run('123456', PT);
    const { fetchImpl } = googleFetch({ ga4TimeZone: ET });
    await runGoogleSignals(env, { nowMs: NOW, fetchImpl });

    // northwind.example has no earlier run, so its first zone is a baseline, not a change.
    expect(await timeZoneAnnotations()).toEqual([
      {
        asset: 'meadow.example',
        day: dateInTimeZone(NOW, OS_TIME_ZONE),
        kind: 'config',
        ref: `reporting-time-zone-changed:ga4:${PT}->${ET}`,
      },
    ]);
  });

  it('files nothing when the asset was repointed at a property in another zone', async () => {
    await priorGa4Run('999999', PT);
    const { fetchImpl } = googleFetch({ ga4TimeZone: ET });
    await runGoogleSignals(env, { nowMs: NOW, fetchImpl });

    expect(await timeZoneAnnotations()).toEqual([]);
    // The new property's own first run still records the zone it reported.
    const [current] = await env.STORE.read((tx) =>
      tx.query<{ timeZone: string }>(
        `SELECT time_zone AS "timeZone" FROM noticeos.signal_runs
          WHERE asset_id = 'meadow.example' AND integration = 'ga4' AND property_ref = '123456'`,
      ),
    );
    expect(current?.timeZone).toBe(ET);
  });
});
