import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { LOCAL_STORE_FAILED, runSignalDumps } from '../src/signal-dumps.js';
import { ga4CoreCooldown } from '../src/ga4-core.js';
import { runGoogleSignals } from '../src/google-signals.js';
import { EGRESS_DOWN_CODE } from '../src/egress.js';
import { healthFailure } from '../src/integration-health-store.js';
import {
  ARCHIVE_RUNS,
  WORKERD_TRANSPORT_ERROR,
  cutUplink,
  openEgressFlags,
  pgCount,
  pgFirst,
  pgRows,
  redirectLoop,
  reset,
  storeArchiveRun,
  storedHealthStates,
} from './helpers.js';
import {
  NOW,
  BING_ATTEMPTS,
  TOKEN_URL,
  GOOGLE_PROPERTIES,
  GOOGLE_FAMILIES,
  EXPECTED_ATTEMPTS,
  onlySignalSource,
  type FetchFixture,
  providerDumpFetch,
} from './signal-dumps-fixture';

beforeEach(reset);

describe('analysis-grade signal dumps', () => {
  it('stops the archive on a property quota refusal and shares its retry time with daily reports', async () => {
    const fixture = providerDumpFetch();
    const target = '123456:runReport';
    let refused = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      if (String(input).endsWith(target)) {
        refused++;
        return Response.json({ error: { message: 'Exhausted server errors quota.', status: 'RESOURCE_EXHAUSTED' } },
          { status: 429, headers: { 'Retry-After': '7200' } });
      }
      return fixture.fetchImpl(input, init);
    };
    const first = await runSignalDumps(env, { nowMs: NOW, fetchImpl, revisionDays: 1, laneRegister: onlySignalSource('ga4') });
    expect(refused).toBe(1);
    expect(first.outcomes.filter(outcome => outcome.integration === 'ga4' && outcome.asset === 'meadow.example'))
      .toEqual([expect.objectContaining({ status: 'error', errorCode: 'ga4_quota_exhausted' })]);
    expect(first.outcomes.some(outcome => outcome.integration === 'ga4' && outcome.asset === 'northwind.example' && outcome.status === 'success')).toBe(true);
    const nextAttemptAt = new Date(NOW + 7_200_000).toISOString();
    expect(await ga4CoreCooldown(env.STORE, '123456', NOW)).toBe(nextAttemptAt);

    const daily: typeof fetch = async (input, init) => {
      if (String(input).endsWith(target)) throw new Error('a cooled-down property must not reach the provider');
      return fixture.fetchImpl(input, init);
    };
    const during = await runGoogleSignals(env, { nowMs: NOW + 3_600_000, fetchImpl: daily, assets: ['meadow.example'] });
    expect(during.deferred).toEqual([{ asset: 'meadow.example', reason: 'ga4_core_quota_backoff', nextAttemptAt }]);
    expect(during.outcomes.map(outcome => outcome.integration)).toEqual(['gsc']);
    const next = await runSignalDumps(env, { nowMs: NOW + 7_200_000, fetchImpl: fixture.fetchImpl, revisionDays: 1, laneRegister: onlySignalSource('ga4') });
    expect(next.outcomes.some(outcome => outcome.integration === 'ga4' && outcome.asset === 'meadow.example' && outcome.status === 'success')).toBe(true);
  });

  it('reuses saved interim GA4 archives and collects a missing date and the final revision', async () => {
    const day = 86_400_000;
    // Start with a full scheduled sweep. A single-property collection must
    // reuse the same saved revisions on subsequent days.
    const archive = (nowMs: number) => runSignalDumps(env, {
      nowMs, scheduled: true, fetchImpl: providerDumpFetch().fetchImpl,
      googleArchive: nowMs === NOW ? undefined : { asset: 'meadow.example', integration: 'ga4', report: 'pages-screens' },
    });
    const dates = (run: Awaited<ReturnType<typeof archive>>) => run.outcomes
      .filter(outcome => outcome.asset === 'meadow.example' && outcome.integration === 'ga4' && outcome.report === 'pages-screens')
      .map(outcome => outcome.reportDate).sort();
    expect(dates(await archive(NOW))).toEqual(['2026-07-25', '2026-07-26', '2026-07-27', '2026-07-28']);
    expect(dates(await archive(NOW + day))).toEqual(['2026-07-26', '2026-07-29']);
    expect(dates(await archive(NOW + 3 * day))).toEqual(['2026-07-27', '2026-07-28', '2026-07-30', '2026-07-31']);
  });

  it('reads a date again for its final numbers when the final read fell into an outage', async () => {
    const day = 86_400_000;
    const archive = async (nowMs: number) => (await runSignalDumps(env, {
      nowMs, scheduled: true, fetchImpl: providerDumpFetch().fetchImpl,
      googleArchive: { asset: 'meadow.example', integration: 'ga4', report: 'pages-screens' },
    })).outcomes.map(outcome => outcome.reportDate).sort();
    expect(await archive(NOW)).toEqual(['2026-07-25', '2026-07-26', '2026-07-27', '2026-07-28']);
    expect(await archive(NOW + day)).toEqual(['2026-07-26', '2026-07-29']);
    expect(await archive(NOW + 2 * day)).toEqual(['2026-07-27', '2026-07-30']);
    // Down from August 1 to 5: 07-28 and 07-29 have only their early read, and nothing read 07-31 to 08-04.
    expect(await archive(NOW + 8 * day)).toEqual(['2026-07-28', '2026-07-29', '2026-07-30',
      '2026-07-31', '2026-08-01', '2026-08-02', '2026-08-03', '2026-08-04', '2026-08-05']);
    expect(await archive(NOW + 9 * day)).toEqual(['2026-08-03', '2026-08-06']);
  });

  it.each([
    ['asks for an early read’s date', '2026-07-12T12:15:00.000Z', ['2026-07-10']],
    ['leaves it alone when the report ran on the day the final read was due', '2026-07-14T12:15:00.000Z', []],
  ])('%s', async (_, lastRun, again) => {
    const run = { asset: 'meadow.example', integration: 'ga4', report: 'pages-screens', property_ref: '123456', status: 'success' } as const;
    await storeArchiveRun({ ...run, id: crypto.randomUUID(), report_date: '2026-07-10', finished_at: '2026-07-11T12:15:00.000Z' });
    await storeArchiveRun({ ...run, id: crypto.randomUUID(), report_date: '2026-07-08', finished_at: lastRun });
    const result = await runSignalDumps(env, { nowMs: NOW, scheduled: true, fetchImpl: providerDumpFetch().fetchImpl,
      googleArchive: { asset: 'meadow.example', integration: 'ga4', report: 'pages-screens' } });
    expect(result.outcomes.map(outcome => outcome.reportDate).filter(date => date < '2026-07-22')).toEqual(again);
  });

  it('reuses Search Console archives, revisits early empty dates and recovers an exact failed date', async () => {
    const day = 86_400_000;
    const emptyDate = '2026-07-28';
    const failedDate = '2026-07-26';
    const archive = async (nowMs: number) => {
      const fixture = providerDumpFetch();
      const requests: string[] = [];
      const provider: typeof fetch = async (input, init) => {
        if (String(input).includes('meadow.example/searchAnalytics/query')) {
          const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
          if (body?.type === 'web' && body.dimensions?.join(',') === 'query') {
            requests.push(body.startDate);
            expect(body).toMatchObject({ endDate: body.startDate, dataState: 'final' });
            if (nowMs === NOW && body.startDate === emptyDate) return Response.json({});
            if (nowMs === NOW && body.startDate === failedDate) throw new DOMException('deadline elapsed', 'TimeoutError');
          }
        }
        return fixture.fetchImpl(input, init);
      };
      const run = await runSignalDumps(env, { nowMs, scheduled: true,
        googleArchive: { asset: 'meadow.example', integration: 'gsc', report: 'query' },
        fetchImpl: cutUplink(provider, { beaconUp: true, through: () => true }) });
      const outcomes = run.outcomes.filter(o => o.asset === 'meadow.example' && o.integration === 'gsc' && o.report === 'query');
      expect(requests.sort()).toEqual(outcomes.map(o => o.reportDate).sort());
      return outcomes;
    };
    expect(await archive(NOW)).toEqual(expect.arrayContaining([
      expect.objectContaining({ reportDate: failedDate, status: 'error', errorCode: 'request_timeout' }),
      expect.objectContaining({ reportDate: emptyDate, status: 'success', providerRows: 0 }),
    ]));
    expect((await archive(NOW + day)).map(o => o.reportDate).sort()).toEqual(['2026-07-26', '2026-07-29']);
    const recovered = await archive(NOW + 2 * day);
    expect(recovered.map(o => o.reportDate).sort()).toEqual(['2026-07-27', emptyDate, '2026-07-30']);
    expect(recovered.find(o => o.reportDate === emptyDate)).toMatchObject({ status: 'success', providerRows: 1 });
    expect((await archive(NOW + 4 * day)).map(o => o.reportDate).sort()).toEqual([emptyDate, '2026-07-29', '2026-07-31', '2026-08-01']);
  });

  it('retries a timed-out Search Console appearance request once and keeps a persistent failure', async () => {
    const provider = providerDumpFetch();
    const detailCalls = new Map<string, AbortSignal[]>();
    const fetchImpl = (async (input, init) => {
      const url = String(input);
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
      if (url.includes('/searchAnalytics/query') && body?.dimensionFilterGroups) {
        const asset = url.includes('meadow.example') ? 'meadow.example' : 'northwind.example';
        const signals = detailCalls.get(asset) ?? [];
        signals.push(init!.signal!);
        detailCalls.set(asset, signals);
        if (asset === 'northwind.example') {
          return new Response(new ReadableStream({
            start: controller => controller.error(new DOMException('deadline elapsed', 'TimeoutError')),
          }));
        }
        if (signals.length === 1) throw new DOMException('deadline elapsed', 'TimeoutError');
      }
      return provider.fetchImpl(input, init);
    }) as typeof fetch;
    const result = await runSignalDumps(env, {
      nowMs: NOW, revisionDays: 1, laneRegister: onlySignalSource('gsc'),
      fetchImpl: cutUplink(fetchImpl, { beaconUp: true, through: () => true }),
    });
    const appearance = result.outcomes.filter(outcome => outcome.report === 'search-appearance-pages');
    expect(appearance.map(({ asset, status, errorCode }) => ({ asset, status, errorCode }))).toEqual([
      { asset: 'meadow.example', status: 'success', errorCode: null },
      { asset: 'northwind.example', status: 'error', errorCode: 'request_timeout' },
    ]);
    for (const signals of detailCalls.values()) {
      expect(signals).toHaveLength(2);
      expect(signals[0]).not.toBe(signals[1]);
    }
    expect(provider.calls.filter(call => call.body?.dimensions?.toString() === 'searchAppearance')).toHaveLength(2);
  });

  describe('Bing’s site list', () => {
    /** Bing answers the nth call for the site list with `answer(n)`, or as usual when that is null. */
    async function archive(answer: (call: number) => Response | null) {
      const fixture = providerDumpFetch();
      let lists = 0;
      const provider: typeof fetch = async (input, init) =>
        (String(input).includes('/GetUserSites') ? answer(++lists) : null) ?? fixture.fetchImpl(input, init);
      const result = await runSignalDumps(env, { nowMs: NOW, revisionDays: 1, laneRegister: onlySignalSource('bing-webmaster'),
        fetchImpl: cutUplink(provider, { beaconUp: true, through: () => true }) });
      return { result, lists };
    }

    it('is asked for once more after a call that got no answer', async () => {
      const { result, lists } = await archive(call => { if (call === 1) throw new Error(WORKERD_TRANSPORT_ERROR); return null; });
      expect(lists).toBe(2);
      expect(result).toMatchObject({ succeeded: BING_ATTEMPTS, failed: 0 });
    });

    it.each([401, 429, 503])('is not asked for again after a refusal with HTTP %i', async (status) => {
      const { result, lists } = await archive(() => Response.json({ Message: 'Refused' }, { status }));
      expect(lists).toBe(1);
      expect(result).toMatchObject({ succeeded: 0, failed: BING_ATTEMPTS });
      expect(result.outcomes[0]).toMatchObject({ errorCode: `bwt_http_${status}` });
    });
  });

  it.each(['GetUserSites', 'GetQueryStats'])('keeps the Bing key out of the reason when %s redirects in a loop', async (method) => {
    const result = await runSignalDumps(env, { nowMs: NOW, revisionDays: 1, laneRegister: onlySignalSource('bing-webmaster'),
      fetchImpl: redirectLoop(cutUplink(providerDumpFetch().fetchImpl, { beaconUp: true, through: () => true }),
        url => url.includes(`/${method}?`)) });
    expect(result.failed).toBeGreaterThan(0);
    expect(await pgRows(`SELECT DISTINCT error_message AS reason FROM ${ARCHIVE_RUNS} WHERE status = 'error'`))
      .toEqual([{ reason: 'Too many redirects.' }]);
    expect(JSON.stringify(result)).not.toContain('test-bing-key');
  });

  describe('when the OS is what is down', () => {
    const ALL_PROPERTIES = [
      'meadow.example',
      'northwind.example',
      'pebble.example',
      'puffin.example',
      'acorn.example',
      'ferns.example',
    ];

    async function residue(): Promise<{
      manifests: number;
      objects: number;
      health: number;
      egressFlags: number;
    }> {
      return {
        manifests: await pgCount(`SELECT count(*) AS n FROM ${ARCHIVE_RUNS}`),
        objects: (await env.RAW_SIGNALS.list()).objects.length,
        health: (await storedHealthStates()).length,
        egressFlags: await openEgressFlags(),
      };
    }

    it('writes no manifest flood for a dead night — one OS fact instead', async () => {
      // The full four-date revision window: the shape that would otherwise write
      // a `request_failed` manifest per target x family x date.
      const result = await runSignalDumps(env, {
        nowMs: NOW,
        fetchImpl: cutUplink(providerDumpFetch().fetchImpl),
      });

      expect(result.attempted).toBeGreaterThan(EXPECTED_ATTEMPTS);
      expect(result).toMatchObject({ succeeded: 0, unchanged: 0, failed: result.attempted });
      for (const outcome of result.outcomes) {
        expect(outcome).toMatchObject({ egressDown: true, errorCode: EGRESS_DOWN_CODE });
      }
      expect(await residue()).toEqual({ manifests: 0, objects: 0, health: 0, egressFlags: 1 });
      expect(result.egress).toMatchObject({ up: false, probes: 1, fired: 1 });
      expect([...result.egress.unmeasuredAssets].sort()).toEqual([...ALL_PROPERTIES].sort());
    });

    it('holds the same line when the uplink dies after the token and the asset list', async () => {
      const result = await runSignalDumps(env, {
        nowMs: NOW,
        fetchImpl: cutUplink(providerDumpFetch().fetchImpl, {
          through: (url) => url === TOKEN_URL || url.includes('/GetUserSites'),
        }),
        revisionDays: 1,
      });

      expect(result).toMatchObject({
        attempted: EXPECTED_ATTEMPTS,
        succeeded: 0,
        failed: EXPECTED_ATTEMPTS,
      });
      expect(result.outcomes.every((outcome) => outcome.egressDown === true)).toBe(true);
      expect(await residue()).toEqual({ manifests: 0, objects: 0, health: 0, egressFlags: 1 });
    });

    it('leaves every family due, so the next run collects it all', async () => {
      await runSignalDumps(env, {
        nowMs: NOW,
        fetchImpl: cutUplink(providerDumpFetch().fetchImpl),
        revisionDays: 1,
      });

      // The uplink is back: the beacons answer and so does every provider.
      const result = await runSignalDumps(env, {
        nowMs: NOW,
        fetchImpl: cutUplink(providerDumpFetch().fetchImpl, { beaconUp: true, through: () => true }),
        revisionDays: 1,
      });

      // Weekly Bing families included: a night nobody measured bought no week
      // of silence. And the first run that gets through retracts the flag.
      expect(result).toMatchObject({
        attempted: EXPECTED_ATTEMPTS,
        succeeded: EXPECTED_ATTEMPTS,
        failed: 0,
        skipped: 0,
      });
      expect(result.egress).toMatchObject({ up: true, resolved: 1 });
      expect(await openEgressFlags()).toBe(0);
    });

    it('still records a provider that never answers while the OS can reach the world', async () => {
      const result = await runSignalDumps(env, {
        nowMs: NOW,
        fetchImpl: cutUplink(providerDumpFetch().fetchImpl, {
          beaconUp: true,
          through: (url) => url === TOKEN_URL,
        }),
        revisionDays: 1,
      });

      expect(result).toMatchObject({ succeeded: 0, failed: EXPECTED_ATTEMPTS });
      expect(result.outcomes.some((outcome) => outcome.egressDown)).toBe(false);
      expect(
        await pgCount(
          `SELECT count(*) AS n FROM ${ARCHIVE_RUNS}
            WHERE status = 'error' AND error_code = 'request_failed' AND error_message = $1`,
          [WORKERD_TRANSPORT_ERROR],
        ),
      ).toBe(EXPECTED_ATTEMPTS);
      expect(result.egress).toMatchObject({ up: true, fired: 0 });
      expect(await openEgressFlags()).toBe(0);
    });
  });

  describe('re-collecting what an outage cost', () => {
    const pages = { asset: 'meadow.example', integration: 'ga4', report: 'pages-screens' } as const;
    /** The run that never reached Google. */
    const OUTAGE_RUN = '2026-09-14T12:15:00.000Z';
    /** A scheduled run ten days on: its own window is 2026-09-23 alone. */
    const LATER = Date.parse('2026-09-24T12:15:00.000Z');
    const GOOGLE_REF: Record<string, Record<string, string>> = {
      'meadow.example': { ga4: '123456', gsc: 'sc-domain:meadow.example' },
      'northwind.example': { ga4: '654321', gsc: 'sc-domain:northwind.example' },
    };

    /** One manifest row, written the way the lane writes an error. */
    async function failedDump(
      asset: string,
      integration: 'ga4' | 'gsc',
      report: string,
      reportDate: string,
      code: string,
      requestedAt = OUTAGE_RUN,
    ): Promise<void> {
      await storeArchiveRun({
        id: crypto.randomUUID(), asset, integration, report, credential_ref: 'test-signals',
        property_ref: GOOGLE_REF[asset]![integration], report_date: reportDate, finished_at: requestedAt,
        status: 'error', data_state: integration === 'gsc' ? 'provider-final' : 'revision-window',
        error_code: code, error_message: 'fixture',
      });
    }

    /** Every provider answering AND the reference sites too — the shape of the
     * run after an outage, which asks the beacons once to close the flag. */
    const reachable = (fixture: FetchFixture): typeof fetch =>
      cutUplink(fixture.fetchImpl, { beaconUp: true, through: () => true });

    /** The newest manifest status for one report date. */
    async function latest(asset: string, integration: string, report: string, reportDate: string) {
      return pgFirst<{ status: string; errorCode: string | null }>(`SELECT status, error_code AS "errorCode" FROM ${ARCHIVE_RUNS}
          WHERE asset = $1 AND integration = $2 AND report = $3 AND report_date = $4
          ORDER BY requested_at DESC, finished_at DESC LIMIT 1`, [asset, integration, report, reportDate]);
    }

    /** Google data requests for one report date (a GA4 range ENDING on it, or a
     * GSC day), whatever family asked. */
    function askedFor(fixture: FetchFixture, reportDate: string) {
      return fixture.calls.filter((call) => {
        if (call.url.includes('/searchAnalytics/query')) return call.body?.endDate === reportDate;
        if (!call.url.includes('analyticsdata.googleapis.com')) return false;
        const ranges = call.body?.dateRanges;
        return Array.isArray(ranges) && (ranges[0] as { endDate?: string }).endDate === reportDate;
      });
    }

    it('asks a network-failed date again on the next run, and it reads collected afterwards', async () => {
      // The three shapes the outage left: a family's oldest window date, a GSC
      // day that timed out, and the rolling family asked for its newest date only.
      await failedDump('meadow.example', 'ga4', 'pages-screens', '2026-09-10', 'request_failed');
      await failedDump('northwind.example', 'gsc', 'page-query', '2026-09-10', 'request_timeout');
      await failedDump('meadow.example', 'ga4', 'events-28d', '2026-09-13', 'request_failed');

      const fixture = providerDumpFetch();
      const result = await runSignalDumps(env, { nowMs: LATER, fetchImpl: fixture.fetchImpl, revisionDays: 1 });

      expect(result.retried).toBe(3);
      expect(result.attempted).toBe(EXPECTED_ATTEMPTS + 3);
      expect(result.failed).toBe(0);
      expect(await latest('meadow.example', 'ga4', 'pages-screens', '2026-09-10')).toMatchObject({ status: 'success' });
      expect(await latest('northwind.example', 'gsc', 'page-query', '2026-09-10')).toMatchObject({ status: 'success' });
      expect(await latest('meadow.example', 'ga4', 'events-28d', '2026-09-13')).toMatchObject({ status: 'success' });
      // The exact question the dark night owed: that date, not today's.
      const rolling = askedFor(fixture, '2026-09-13');
      expect(rolling).toHaveLength(1);
      expect(rolling[0]?.body).toMatchObject({ dateRanges: [{ startDate: '2026-08-17', endDate: '2026-09-13' }] });
      expect(askedFor(fixture, '2026-09-10')).toHaveLength(2);
      // And a gap once filled is not asked for again.
      const next = await runSignalDumps(env, {
        nowMs: LATER + 86_400_000,
        fetchImpl: providerDumpFetch().fetchImpl,
        revisionDays: 1,
      });
      expect(next.retried).toBe(0);
    });

    it('re-asks a quota refusal and leaves permanent provider refusals alone', async () => {
      await failedDump('meadow.example', 'gsc', 'page-query', '2026-09-10', 'gsc_dump_http_403');
      await failedDump('meadow.example', 'ga4', 'pages-screens', '2026-09-10', 'ga4_quota_exhausted');
      // Network first, then the provider's own answer: the LATEST attempt decides.
      await failedDump('northwind.example', 'ga4', 'events', '2026-09-10', 'request_failed', '2026-09-14T12:15:00.000Z');
      await failedDump('northwind.example', 'ga4', 'events', '2026-09-10', 'ga4_dump_http_400', '2026-09-15T12:15:00.000Z');

      const fixture = providerDumpFetch();
      const result = await runSignalDumps(env, { nowMs: LATER, fetchImpl: fixture.fetchImpl, revisionDays: 1 });

      expect(result.retried).toBe(1);
      expect(askedFor(fixture, '2026-09-10')).toHaveLength(1);
      expect(await latest('meadow.example', 'ga4', 'pages-screens', '2026-09-10')).toMatchObject({ status: 'success' });
      expect(await latest('meadow.example', 'gsc', 'page-query', '2026-09-10')).toMatchObject({ errorCode: 'gsc_dump_http_403' });
    });

    it('names a date this machine failed to save as its own fault, and never asks Google again for it', async () => {
      // Google answered pages-screens for meadow.example; the file store refused it.
      const refusing = new Proxy(env.RAW_SIGNALS, {
        get(target, prop) {
          if (prop === 'put') {
            return (key: string, ...rest: unknown[]) =>
              key.includes('/ga4/meadow.example/pages-screens/')
                ? Promise.reject(new Error('R2 put failed: we encountered an internal error'))
                : (target.put as (...args: unknown[]) => Promise<unknown>)(key, ...rest);
          }
          const value = Reflect.get(target, prop, target) as unknown;
          return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      });
      const first = await runSignalDumps({ ...env, RAW_SIGNALS: refusing }, {
        nowMs: LATER,
        fetchImpl: providerDumpFetch().fetchImpl,
        revisionDays: 1, googleArchive: pages,
      });
      expect(first.failed).toBe(1);
      expect(await latest('meadow.example', 'ga4', 'pages-screens', '2026-09-23')).toMatchObject({
        status: 'error',
        errorCode: LOCAL_STORE_FAILED,
      });
      // NoticeOS's fault on the Integrations page — not "Google could not be reached".
      expect(healthFailure(LOCAL_STORE_FAILED).failure).toBe('monitoring');

      const fixture = providerDumpFetch();
      const next = await runSignalDumps(env, { nowMs: LATER + 86_400_000, fetchImpl: fixture.fetchImpl, revisionDays: 1, googleArchive: pages });
      expect(next.retried).toBe(0);
      expect(askedFor(fixture, '2026-09-24')).toHaveLength(1);
      expect(askedFor(fixture, '2026-09-23')).toHaveLength(0);
    });

    it('never re-asks a date newer than the run could call complete', async () => {
      // A manual run before 12:15 UTC calls 2026-09-22 its newest completed
      // date; 2026-09-23 may still be open on the US west coast.
      await failedDump('meadow.example', 'ga4', 'pages-screens', '2026-09-23', 'request_failed', '2026-09-24T12:15:00.000Z');

      const fixture = providerDumpFetch();
      const result = await runSignalDumps(env, {
        nowMs: Date.parse('2026-09-24T08:00:00.000Z'),
        fetchImpl: fixture.fetchImpl,
        revisionDays: 1, googleArchive: pages,
      });

      expect(result.retried).toBe(0);
      expect(askedFor(fixture, '2026-09-22')).toHaveLength(1);
      expect(askedFor(fixture, '2026-09-23')).toHaveLength(0);
    });

    it('asks no more than its bound per run — oldest first, the rest on the next runs', async () => {
      for (const date of ['2026-09-05', '2026-09-06', '2026-09-07', '2026-09-08', '2026-09-09']) {
        await failedDump('meadow.example', 'ga4', 'pages-screens', date, 'request_failed');
      }

      const asked: string[][] = [];
      for (let day = 0; day < 4; day += 1) {
        const fixture = providerDumpFetch();
        const result = await runSignalDumps(env, {
          nowMs: LATER + day * 86_400_000,
          fetchImpl: fixture.fetchImpl,
          revisionDays: 1, googleArchive: pages,
          retryLimit: 2,
        });
        // Keep checking the regular day's report even after the backlog is empty.
        expect(result.attempted).toBe(result.retried + 1);
        asked.push(
          result.outcomes
            .filter((outcome) => outcome.reportDate < '2026-09-10')
            .map((outcome) => outcome.reportDate),
        );
        expect(result.retried).toBe(asked.at(-1)!.length);
      }
      expect(asked).toEqual([
        ['2026-09-05', '2026-09-06'],
        ['2026-09-07', '2026-09-08'],
        ['2026-09-09'],
        [],
      ]);
    });

    it('asks nothing while the outage is still on, and leaves every date owed', async () => {
      await failedDump('meadow.example', 'ga4', 'pages-screens', '2026-09-10', 'request_failed');
      await failedDump('northwind.example', 'gsc', 'page-query', '2026-09-10', 'request_failed');

      const dark = await runSignalDumps(env, {
        nowMs: LATER,
        fetchImpl: cutUplink(providerDumpFetch().fetchImpl),
        revisionDays: 1,
      });
      expect(dark.retried).toBe(0);
      expect(dark.outcomes.some((outcome) => outcome.reportDate === '2026-09-10')).toBe(false);

      // The uplink dying after the token: ONE ask meets the wall, and the pass
      // stops there instead of spending a request per owed date against it.
      const midway = await runSignalDumps(env, {
        nowMs: LATER,
        fetchImpl: cutUplink(providerDumpFetch().fetchImpl, { through: (url) => url === TOKEN_URL }),
        revisionDays: 1,
      });
      expect(midway.retried).toBe(1);
      expect(midway.outcomes.filter((outcome) => outcome.reportDate === '2026-09-10')).toMatchObject([
        { egressDown: true },
      ]);
      // Nothing was written against either date: both are still owed.
      expect(
        await pgCount(`SELECT count(*) AS n FROM ${ARCHIVE_RUNS} WHERE report_date = '2026-09-10'`),
      ).toBe(2);

      const back = await runSignalDumps(env, {
        nowMs: LATER,
        fetchImpl: reachable(providerDumpFetch()),
        revisionDays: 1,
      });
      expect(back.retried).toBe(2);
      expect(await latest('meadow.example', 'ga4', 'pages-screens', '2026-09-10')).toMatchObject({ status: 'success' });
      expect(await latest('northwind.example', 'gsc', 'page-query', '2026-09-10')).toMatchObject({ status: 'success' });
    });

    it('stops after one ask when the provider still drops the connection', async () => {
      for (const date of ['2026-09-08', '2026-09-09', '2026-09-10']) {
        await failedDump('meadow.example', 'ga4', 'pages-screens', date, 'request_failed');
      }
      // The world answers, Google's data endpoints do not.
      const result = await runSignalDumps(env, {
        nowMs: LATER,
        fetchImpl: cutUplink(providerDumpFetch().fetchImpl, {
          beaconUp: true,
          through: (url) => !url.includes('analyticsdata.googleapis.com'),
        }),
        revisionDays: 1, googleArchive: pages,
      });
      expect(result.retried).toBe(1);
      // Recorded as the provider's network failure, so it is still owed.
      expect(await latest('meadow.example', 'ga4', 'pages-screens', '2026-09-08')).toMatchObject({
        status: 'error',
        errorCode: 'request_failed',
      });
    });

    it('fills the dates a dead night swallowed that the next window no longer covers', async () => {
      // Window 2026-07-27..28, none of it collected: no manifest, one flag.
      const outage = await runSignalDumps(env, {
        nowMs: NOW,
        fetchImpl: cutUplink(providerDumpFetch().fetchImpl),
        revisionDays: 2,
      });
      expect(outage.egress).toMatchObject({ up: false, fired: 1 });
      expect(await pgCount(`SELECT count(*) AS n FROM ${ARCHIVE_RUNS}`)).toBe(0);

      // The next day's window is 07-28..29. 07-27 fell out of it for every
      // daily family, and the rolling family only ever asks its newest date —
      // so without the flag naming the dates, both were gone for good.
      const next = await runSignalDumps(env, {
        nowMs: NOW + 86_400_000,
        fetchImpl: reachable(providerDumpFetch()),
        revisionDays: 2,
      });
      const DAILY_FAMILIES = GOOGLE_FAMILIES - 1;
      expect(next.retried).toBe(GOOGLE_PROPERTIES.length * (DAILY_FAMILIES + 1));
      expect(
        next.outcomes.filter((outcome) => outcome.reportDate === '2026-07-27' && outcome.status === 'success'),
      ).toHaveLength(GOOGLE_PROPERTIES.length * DAILY_FAMILIES);
      for (const asset of GOOGLE_PROPERTIES) {
        expect(await latest(asset, 'ga4', 'events-28d', '2026-07-28')).toMatchObject({ status: 'success' });
      }
      // Every owed date collected, so the outage's flag is finally closed.
      expect(next.egress).toMatchObject({ up: true, resolved: 1 });
      expect(await openEgressFlags()).toBe(0);
    });

    it('keeps the outage flag open while its dates are still owed', async () => {
      await runSignalDumps(env, {
        nowMs: NOW,
        fetchImpl: cutUplink(providerDumpFetch().fetchImpl),
        revisionDays: 2,
      });
      const bounded = await runSignalDumps(env, {
        nowMs: NOW + 86_400_000,
        fetchImpl: reachable(providerDumpFetch()),
        revisionDays: 2,
        retryLimit: 5,
      });
      expect(bounded.retried).toBe(5);
      expect(bounded.egress.resolved).toBe(0);
      expect(await openEgressFlags()).toBe(1);
    });
  });
});
