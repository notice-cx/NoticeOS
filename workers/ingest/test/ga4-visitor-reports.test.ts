import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import type { PastDaysResult } from '@noticeos/contract/signal-families';
import { handleSignalCollect } from '../src/routes/signal-collect.js';
import { openEgressLaneRecord } from '../src/egress.js';
import { collectGa4PastDays, failedPastDays, runSignalDumps } from '../src/signal-dumps.js';
import { OPERATOR_TOKEN } from './fixtures.js';
import { ARCHIVE_RUNS, WORKERD_TRANSPORT_ERROR, archiveAsset, call, pgAll, pgCount, reset } from './helpers.js';
import { onlySignalSource, TOKEN_URL } from './signal-dumps-fixture';

const SITE = 'northwind.example';
const NOW = Date.parse('2026-12-22T15:00:00.000Z');
const laneRegister = onlySignalSource('ga4');

beforeEach(reset);

interface Ga4Request {
  dimensions: { name: string }[];
  metrics: { name: string }[];
  dateRanges: { startDate: string; endDate: string }[];
  dimensionFilter?: unknown;
  orderBys?: unknown;
  limit: string;
  offset: string;
}

/** A property whose every day has `rows` combinations: row `i` has `rows - i`
 * sessions, 2 engaged, 10 seconds and 3 views. */
function property({ rows = 3, remaining = 199_000, cost, answer }: {
  rows?: number | ((day: string) => number);
  /** The day's tokens left, as each answer reports them. */
  remaining?: number | ((read: number) => number);
  /** What a visitor read costs of the 14,000 tokens an hour one project gets,
   * where any other read costs 10 and Google refuses once they are spent. */
  cost?: number;
  /** Another answer for the nth visitor read, or null for the usual one. */
  answer?: (read: number, day: string) => Response | Error | null;
} = {}) {
  const reads: Ga4Request[] = [];
  let hour = 14_000;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === TOKEN_URL) return Response.json({ access_token: 'visitor-access-token', expires_in: 3600 });
    if (!url.includes('analyticsdata.googleapis.com')) return new Response('ok');
    const request = JSON.parse(String(init?.body)) as Ga4Request;
    const visitors = request.dimensions.some(({ name }) => name === 'screenResolution');
    if (visitors) {
      reads.push(request);
      const other = answer?.(reads.length, request.dateRanges[0]!.startDate) ?? null;
      if (other instanceof Error) throw other;
      if (other) return other;
    }
    if (cost !== undefined && (hour -= visitors ? cost : 10) < 0) {
      return Response.json({ error: { status: 'RESOURCE_EXHAUSTED', message: 'Exhausted property tokens per project per hour.' } }, { status: 429 });
    }
    const total = !visitors ? 0 : typeof rows === 'number' ? rows : rows(request.dateRanges[0]!.startDate);
    const offset = Number(request.offset);
    return Response.json({
      dimensionHeaders: request.dimensions,
      metricHeaders: request.metrics,
      rows: Array.from({ length: Math.min(total - offset, Number(request.limit)) }, (_, index) => ({
        dimensionValues: request.dimensions.map(({ name }) => ({ value: `${name}-${String(offset + index).padStart(5, '0')}` })),
        metricValues: [total - offset - index, 2, 10, 3].slice(0, request.metrics.length).map((value) => ({ value: String(value) })),
      })),
      rowCount: total,
      propertyQuota: { tokensPerDay: { consumed: 5, remaining: typeof remaining === 'number' ? remaining : remaining(reads.length) }, tokensPerHour: { consumed: 5, remaining: 39_000 },
        ...(cost === undefined ? {} : { tokensPerProjectPerHour: { consumed: visitors ? cost : 10, remaining: hour } }) },
    });
  }) as typeof fetch;
  return { fetchImpl, reads, hourLeft: () => hour };
}

interface Envelope {
  pages: { request: Ga4Request; response: { rows: { dimensionValues: { value: string }[]; metricValues: { value: string }[] }[] };
    remainder?: { rows: number; metricValues: { value: string }[] } }[];
  providerRows: number;
}

async function archives(report: string): Promise<{ day: string; status: string; objectKey: string }[]> {
  return (await pgAll<{ day: string; status: string; objectKey: string }>(`SELECT report_date::text AS day, status, object_key AS "objectKey"
     FROM ${ARCHIVE_RUNS} WHERE integration = 'ga4' AND asset = $1 AND report = $2 ORDER BY run_seq`, [SITE, report])).results;
}

async function envelope(key: string): Promise<Envelope> {
  const object = await env.RAW_SIGNALS.get(key);
  return JSON.parse(await new Response(object!.body.pipeThrough(new DecompressionStream('gzip'))).text()) as Envelope;
}

const total = ({ pages }: Envelope, metric: number) => pages.reduce((sum, page) => sum
  + page.response.rows.reduce((rows, row) => rows + Number(row.metricValues[metric]!.value), 0)
  + Number(page.remainder?.metricValues[metric]?.value ?? 0), 0);

const pastDays = (options: Partial<Parameters<typeof collectGa4PastDays>[1]> = {}) => collectGa4PastDays(env, {
  asset: SITE, report: 'visitor-devices', start: '2026-11-18', end: '2026-11-22', laneRegister, clock: () => NOW, ...options });

describe('the daily GA4 visitor reports', () => {
  const daily = (fetchImpl: typeof fetch) => runSignalDumps(env, { laneRegister, nowMs: NOW, fetchImpl, revisionDays: 1 });

  it.each([
    ['visitor-devices', 150, ['screenResolution', 'browser', 'browserVersion', 'operatingSystem', 'languageCode', 'deviceCategory', 'sessionDefaultChannelGroup']],
    ['visitor-landings', 250, ['landingPage', 'screenResolution', 'sessionDefaultChannelGroup', 'sessionSourceMedium']],
  ])('%s keeps a day’s %i largest rows and one sum of the rest, which add up to every row', async (report, kept, dimensions) => {
    await daily(property({ rows: 600 }).fetchImpl);
    const [stored] = await archives(report);
    const archive = await envelope(stored!.objectKey);
    const [page] = archive.pages;
    expect(page!.request.dimensions.map(({ name }) => name)).toEqual(dimensions);
    expect(page!.response.rows).toHaveLength(kept);
    expect(page!.response.rows.map((row) => Number(row.metricValues[0]!.value))).toEqual(Array.from({ length: kept }, (_, index) => 600 - index));
    expect(page!.remainder!.rows).toBe(600 - kept);
    expect(archive.providerRows).toBe(600);
    // Sessions 600 + 599 + … + 1, then 2, 10 and 3 a row.
    expect([0, 1, 2, 3].map((metric) => total(archive, metric))).toEqual([180_300, 1_200, 6_000, 1_800]);
  });

  it('reads every row of a busy day across pages, in one order, and archives one page of them', async () => {
    const { fetchImpl, reads } = property({ rows: 5_200 });
    await daily(fetchImpl);
    const devices = reads.filter(({ dimensions }) => dimensions[1]!.name === 'browser' ).slice(0, 2);
    expect(devices.map(({ offset }) => offset)).toEqual(['0', '5000']);
    expect(devices[0]!.orderBys).toEqual([{ metric: { metricName: 'sessions' }, desc: true },
      ...devices[0]!.dimensions.map(({ name }) => ({ dimension: { dimensionName: name } }))]);
    const archive = await envelope((await archives('visitor-devices'))[0]!.objectKey);
    expect(archive.pages.map((page) => page.response.rows.length)).toEqual([150, 0]);
    expect(total(archive, 0)).toBe(5_200 * 5_201 / 2);
  });

  it('archives the same bytes again when nothing changed, and says a small day left nothing out', async () => {
    await daily(property().fetchImpl);
    await daily(property({ remaining: 150_000 }).fetchImpl);
    const runs = await archives('visitor-devices');
    expect(runs.map(({ status }) => status)).toEqual(['success', 'unchanged']);
    const archive = await envelope(runs[0]!.objectKey);
    expect(archive.pages[0]!.response.rows).toHaveLength(3);
    expect(archive.pages[0]!.remainder).toEqual({ rows: 0, metricValues: [{ value: '0' }, { value: '0' }, { value: '0' }, { value: '0' }] });
  });

  it('records a refused combination on its own report and still collects the others', async () => {
    const { fetchImpl } = property({ answer: () => Response.json({ error: { code: 400, status: 'INVALID_ARGUMENT',
      message: 'The dimensions and metrics are incompatible.' } }, { status: 400 }) });
    const result = await daily(fetchImpl);
    const failed = result.outcomes.filter(({ status }) => status === 'error');
    expect(new Set(failed.map(({ report, errorCode }) => `${report} ${errorCode}`)))
      .toEqual(new Set(['visitor-devices ga4_dump_http_400', 'visitor-landings ga4_dump_http_400']));
    expect(result.succeeded).toBeGreaterThan(0);
  });
});

describe('past days of a GA4 visitor report', () => {
  it('collects each day once: a second request reads nothing', async () => {
    const first = property();
    expect(await pastDays({ fetchImpl: first.fetchImpl })).toEqual({ asset: SITE, report: 'visitor-devices',
      start: '2026-11-18', end: '2026-11-22', alreadySaved: 0, collected: 5, missing: [], stopped: null, code: null });
    expect(first.reads.map(({ dateRanges: [range] }) => [range!.startDate, range!.endDate])).toEqual(
      ['2026-11-18', '2026-11-19', '2026-11-20', '2026-11-21', '2026-11-22'].map((day) => [day, day]));
    const second = property();
    expect(await pastDays({ fetchImpl: second.fetchImpl })).toMatchObject({ alreadySaved: 5, collected: 0, missing: [] });
    expect(second.reads).toEqual([]);
    expect((await archives('visitor-devices')).map(({ day }) => day)).toEqual(
      ['2026-11-18', '2026-11-19', '2026-11-20', '2026-11-21', '2026-11-22']);
  });

  it('names a day Google refused, goes on, and the next request reads only that day', async () => {
    const first = property({ answer: (read) => read === 2 ? Response.json({ error: { message: 'Internal error.' } }, { status: 500 }) : null });
    const refused = await pastDays({ fetchImpl: first.fetchImpl });
    expect(refused).toMatchObject({ collected: 4, missing: ['2026-11-19'], stopped: null, code: 'ga4_dump_http_500' });
    expect(failedPastDays(refused!)).toBe(0);
    const second = property();
    expect(await pastDays({ fetchImpl: second.fetchImpl })).toMatchObject({ alreadySaved: 4, collected: 1, missing: [], code: null });
    expect(second.reads.map(({ dateRanges }) => dateRanges[0]!.startDate)).toEqual(['2026-11-19']);
    expect((await archives('visitor-devices')).filter(({ status }) => status === 'success').map(({ day }) => day).sort())
      .toEqual(['2026-11-18', '2026-11-19', '2026-11-20', '2026-11-21', '2026-11-22']);
  });

  it('gives up after three refused days in a row and keeps the rest for later', async () => {
    const { fetchImpl, reads } = property({ answer: () => Response.json({ error: { message: 'Incompatible.' } }, { status: 400 }) });
    const result = await pastDays({ fetchImpl });
    expect(result).toMatchObject({ collected: 0, stopped: 'refused', code: 'ga4_dump_http_400',
      missing: ['2026-11-18', '2026-11-19', '2026-11-20', '2026-11-21', '2026-11-22'] });
    expect(failedPastDays(result!)).toBe(5);
    expect(reads).toHaveLength(3);
  });

  it('stops after the day whose answer shows a low Google allowance', async () => {
    const { fetchImpl, reads } = property({ remaining: 39_000 });
    expect(await pastDays({ fetchImpl })).toMatchObject({ collected: 1, stopped: 'allowance',
      missing: ['2026-11-19', '2026-11-20', '2026-11-21', '2026-11-22'] });
    expect(reads).toHaveLength(1);
  });

  it('stops while enough of this project’s hour is left for the daily reports', async () => {
    const { fetchImpl, reads } = property({ cost: 500 });
    expect(await pastDays({ fetchImpl, end: '2026-12-12' })).toMatchObject({ collected: 23, stopped: 'allowance', missing: ['2026-12-11', '2026-12-12'] });
    expect(reads).toHaveLength(23);
    const daily = await runSignalDumps(env, { laneRegister, nowMs: NOW, fetchImpl, revisionDays: 1 });
    expect(daily.outcomes.filter(({ status }) => status === 'error')).toEqual([]);
    expect(reads).toHaveLength(27);
  });

  it('stops between two pages of a day while the hour’s reserve is left, and the daily reports still run', async () => {
    const { fetchImpl, reads, hourLeft } = property({ cost: 300, rows: (day) => day < '2026-12-21' ? 60_000 : 3 });
    const result = await pastDays({ fetchImpl, end: '2026-12-02' });
    expect(result).toMatchObject({ collected: 3, stopped: 'allowance', code: null });
    expect(result!.missing).toHaveLength(12);
    expect(result!.missing[0]).toBe('2026-11-21');
    expect(hourLeft()).toBeGreaterThanOrEqual(2_800 - 300);
    reads.length = 0;
    const daily = await runSignalDumps(env, { laneRegister, nowMs: NOW, fetchImpl, revisionDays: 1 });
    expect(daily).toMatchObject({ failed: 0, deferredByQuota: 0 });
    expect(reads).toHaveLength(4);
  });

  it('leaves the daily job’s requests as they are when the allowance is low', async () => {
    const { fetchImpl, reads } = property({ rows: 5_200, remaining: 30_000 });
    const daily = await runSignalDumps(env, { laneRegister, nowMs: NOW, fetchImpl, revisionDays: 1 });
    expect(daily.failed).toBe(0);
    expect(reads.map(({ offset }) => offset)).toEqual(['0', '5000', '0', '5000', '0', '5000', '0', '5000']);
  });

  it('goes on after one answer with 0 tokens left that the answer before it does not explain', async () => {
    const { fetchImpl } = property({ remaining: (read) => read === 2 ? 0 : 199_000 });
    expect(await pastDays({ fetchImpl })).toMatchObject({ collected: 5, missing: [], stopped: null });
  });

  it.each([
    ['stops after a day’s first page that is already low', 30_000, 'allowance', 0],
    ['goes on when nothing on a day’s first page explains the 0 on its last', 199_000, null, 2],
  ])('%s', async (_, first, stopped, collected) => {
    const { fetchImpl } = property({ rows: 5_200, remaining: (read) => read === 1 ? first : read === 2 ? 0 : 199_000 });
    expect(await pastDays({ fetchImpl, end: '2026-11-19' })).toMatchObject({ collected, stopped });
  });

  it('stops when Google says the allowance is spent, and asks nothing more while that lasts', async () => {
    const spent = property({ answer: (read) => read === 2 ? Response.json({ error: { status: 'RESOURCE_EXHAUSTED',
      message: 'Exhausted property tokens per hour.' } }, { status: 429 }) : null });
    expect(await pastDays({ fetchImpl: spent.fetchImpl })).toMatchObject({ collected: 1, stopped: 'allowance', code: 'ga4_quota_exhausted' });
    expect(spent.reads).toHaveLength(2);
    const waiting = property();
    expect(await pastDays({ fetchImpl: waiting.fetchImpl })).toMatchObject({ alreadySaved: 1, collected: 0, stopped: 'allowance' });
    expect(waiting.reads).toEqual([]);
  });

  it('stops on a dead connection instead of failing every day', async () => {
    const { fetchImpl, reads } = property({ answer: (read) => read > 1 ? new Error(WORKERD_TRANSPORT_ERROR) : null });
    const result = await pastDays({ fetchImpl });
    expect(result).toMatchObject({ collected: 1, stopped: 'connection' });
    expect(result!.missing).toHaveLength(4);
    expect(failedPastDays(result!)).toBe(4);
    expect(reads.length).toBeLessThan(5);
  });

  it('starts no day after its time is up and names the days left', async () => {
    let at = NOW;
    const { fetchImpl } = property({ answer: () => { at += 5 * 60_000; return null; } });
    expect(await pastDays({ fetchImpl, clock: () => at })).toMatchObject({ collected: 2, stopped: 'time',
      missing: ['2026-11-20', '2026-11-21', '2026-11-22'] });
  });

  it('stops between two pages of a day when its time is up, and saves nothing of that day', async () => {
    let at = NOW;
    const { fetchImpl, reads } = property({ rows: 5_200, answer: () => { at += 3 * 60_000; return null; } });
    expect(await pastDays({ fetchImpl, clock: () => at })).toMatchObject({ collected: 1, stopped: 'time', code: null,
      missing: ['2026-11-19', '2026-11-20', '2026-11-21', '2026-11-22'] });
    expect(reads.map(({ offset }) => offset)).toEqual(['0', '5000', '0']);
    expect((await archives('visitor-devices')).map(({ day }) => day)).toEqual(['2026-11-18']);
  });

  it('leaves a day an internet outage interrupted to the daily job until it is read', async () => {
    const offline = () => {
      const { fetchImpl, reads } = property();
      return (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (reads.length > 0) throw new Error(WORKERD_TRANSPORT_ERROR);
        return fetchImpl(input, init);
      }) as typeof fetch;
    };
    const owed = async () => (await openEgressLaneRecord(env, 'signal-dumps'))?.parts ?? null;
    expect(await pastDays({ fetchImpl: offline() })).toMatchObject({ collected: 1, stopped: 'connection' });
    expect(await pastDays({ fetchImpl: offline(), report: 'visitor-landings' })).toMatchObject({ collected: 1, stopped: 'connection' });
    const devices = 'ga4:visitor-devices:2026-11-19', landings = 'ga4:visitor-landings:2026-11-19';
    expect(await owed()).toEqual({ [SITE]: [devices, landings] });
    expect(await pastDays({ fetchImpl: property().fetchImpl })).toMatchObject({ collected: 4, missing: [] });
    expect(await owed()).toEqual({ [SITE]: [landings] });
  });

  it('records an outage during sign-in as one, on the first day it would have read', async () => {
    const offline = (async () => { throw new Error(WORKERD_TRANSPORT_ERROR); }) as typeof fetch;
    const result = await pastDays({ fetchImpl: offline });
    expect(result).toMatchObject({ collected: 0, stopped: 'connection' });
    expect(result!.missing).toHaveLength(5);
    expect((await openEgressLaneRecord(env, 'signal-dumps'))?.parts).toEqual({ [SITE]: ['ga4:visitor-devices:2026-11-18'] });
  });

  it('collects nothing for a site it does not know, one with no property or an archived one', async () => {
    const { fetchImpl, reads } = property();
    expect(await pastDays({ fetchImpl, asset: 'unknown.example' })).toBeNull();
    expect(await pastDays({ fetchImpl, laneRegister: onlySignalSource('gsc') })).toBeNull();
    onTestFinished(await archiveAsset(SITE));
    expect(await pastDays({ fetchImpl })).toBeNull();
    expect(reads).toEqual([]);
  });

  it('is in the panel’s next source list although the day is older than the panel’s window', async () => {
    // The run is recorded at the real time, as the panel's window is counted from it.
    const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);
    await pastDays({ fetchImpl: property().fetchImpl, clock: Date.now, start: day(60), end: day(59) });
    const response = await call(new Request(`https://ingest.local/api/panel-source?asset=${SITE}`,
      { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } }));
    const { manifest, from } = await response.json() as { from: string; manifest: { report: string; reportDate: string }[] };
    expect(day(59) < from).toBe(true);
    expect(manifest.map(({ report, reportDate }) => [report, reportDate])).toEqual([['visitor-devices', day(60)], ['visitor-devices', day(59)]]);
  });
});

describe('POST /api/signal-collect with past days', () => {
  const ask = async (body: Record<string, unknown>, { token = OPERATOR_TOKEN, fetchImpl = property().fetchImpl }: { token?: string; fetchImpl?: typeof fetch } = {}) => {
    const response = await handleSignalCollect(new Request('https://ingest.local/api/signal-collect', { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) }), env,
    { pastDays: { fetchImpl, laneRegister, clock: () => NOW } });
    return { status: response.status, body: await response.json() as PastDaysResult & { error?: string } };
  };
  const good = { asset: SITE, families: ['visitor-landings'], start: '2026-11-18', end: '2026-11-19' };

  it('collects the days asked for', async () => {
    expect(await ask(good)).toMatchObject({ status: 200, body: { report: 'visitor-landings', collected: 2, missing: [] } });
  });

  it.each([
    ['a reversed window', { start: '2026-11-19', end: '2026-11-18' }],
    ['a day that is not over', { start: '2026-12-20', end: '2026-12-22' }],
    ['32 days', { start: '2026-11-01', end: '2026-12-02' }],
    ['a date that does not exist', { start: '2026-11-31', end: '2026-12-02' }],
    ['no dates', { start: undefined, end: undefined }],
    ['two reports at once', { families: ['visitor-devices', 'visitor-landings'] }],
    ['another report beside it', { families: ['visitor-devices', 'pages-screens'] }],
  ])('refuses %s and asks Google nothing', async (_, wrong) => {
    const { fetchImpl, reads } = property();
    expect(await ask({ ...good, ...wrong }, { fetchImpl })).toMatchObject({ status: 422, body: { error: 'validation' } });
    expect(reads).toEqual([]);
  });

  it('takes 31 days', async () => {
    expect(await ask({ ...good, start: '2026-11-01', end: '2026-12-01' })).toMatchObject({ status: 200, body: { collected: 31 } });
  });

  it('refuses another GA4 report, an unknown site and a caller without the operator token', async () => {
    expect((await ask({ ...good, families: ['pages-screens'] })).status).toBe(422);
    expect(await ask({ ...good, asset: 'unknown.example' })).toMatchObject({ status: 422, body: { error: 'site_not_collected' } });
    expect((await ask(good, { token: 'wrong' })).status).toBe(401);
    expect(await pgCount(`SELECT count(*) AS n FROM ${ARCHIVE_RUNS} WHERE integration = 'ga4'`)).toBe(0);
  });
});
