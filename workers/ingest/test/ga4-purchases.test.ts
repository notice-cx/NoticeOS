// The daily GA4 purchase and refund totals: what is asked, when an empty day is
// a measured zero, and which of the reasons for having nothing yet applies.
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { customerArchives } from '../../../scripts/customer-collection.mjs';
import { seedConfigDocuments } from '../src/config-store.js';
import { purchasesNotAvailable } from '../src/ga4-purchases.js';
import { integrationArchivePlan, runSignalDumps } from '../src/signal-dumps.js';
import { ARCHIVE_RUNS, forgetConfigDocuments, pgCount, reset } from './helpers.js';
import { NOW, onlySignalSource, providerDumpFetch } from './signal-dumps-fixture';

const DIMENSIONS = 'config/ga4-custom-dimensions.json';
beforeEach(async () => { await reset(); await forgetConfigDocuments([DIMENSIONS]); });
const ASSET = 'meadow.example';
const DAY_MS = 86_400_000;
const laneRegister = onlySignalSource('ga4');
const registered: { assets: Record<string, { eventParams: string[] }> } = { assets: { [ASSET]: { eventParams: ['purchase_kind'] } } };
const METRICS = ['ecommercePurchases', 'grossPurchaseRevenue', 'refundAmount', 'purchaseRevenue'];

type Row = [kind: string, purchases: string, gross: string, refunded: string, net: string];
interface GaRequest { dimensions: { name: string }[]; metrics: { name: string }[]; dateRanges: { startDate: string }[]; dimensionFilter?: unknown }

/** The shared fake Google, with purchase answers by day. A day it does not name is empty. */
function google(days: Record<string, Row[]>, { metadata = {}, fail }: {
  metadata?: Record<string, unknown>; fail?: (date: string) => Response | null;
} = {}) {
  const base = providerDumpFetch();
  const requests: GaRequest[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const body = typeof init?.body === 'string' && init.body.startsWith('{') ? JSON.parse(init.body) as GaRequest : null;
    if (!body?.dimensions?.some(({ name }) => name === 'customEvent:purchase_kind')) return base.fetchImpl(input, init);
    requests.push(body);
    const date = body.dateRanges[0]!.startDate;
    const failure = fail?.(date);
    if (failure) return failure;
    const rows = days[date] ?? [];
    return Response.json({
      dimensionHeaders: body.dimensions, metricHeaders: body.metrics,
      ...(rows.length ? { rowCount: rows.length, rows: rows.map(([kind, ...values]) => ({
        dimensionValues: [{ value: kind }], metricValues: values.map((value) => ({ value })) })) } : {}),
      metadata: { currencyCode: 'USD', timeZone: 'America/Los_Angeles', ...metadata },
    });
  };
  return { fetchImpl, requests };
}

const collect = (fetchImpl: typeof fetch, options: Partial<Parameters<typeof runSignalDumps>[1]> = {}) =>
  runSignalDumps(env, { nowMs: NOW, fetchImpl, laneRegister, revisionDays: 1, ga4CustomDimensions: registered, ...options });

async function archivedPage(objectKey: string | null) {
  const object = await env.RAW_SIGNALS.get(objectKey!);
  return JSON.parse(await new Response(object!.body.pipeThrough(new DecompressionStream('gzip'))).text()).pages[0];
}
const purchasesOf = (result: Awaited<ReturnType<typeof collect>>) => result.outcomes.filter((row) => row.report === 'purchases');
const declare = (documents = registered) => seedConfigDocuments(env, { documents: { [DIMENSIONS]: documents }, actor: 'test' });

describe('the daily GA4 purchase report', () => {
  it('asks for purchase and refund totals of one day by purchase_kind and keeps every row Google sends', async () => {
    const rows: Row[] = [['first', '2', '40', '0', '40'], ['renewal', '1', '20', '20', '0'], ['(not set)', '1', '20', '0', '20']];
    const { fetchImpl, requests } = google({ '2026-07-28': rows });
    const [outcome, ...others] = purchasesOf(await collect(fetchImpl));
    expect(others).toEqual([]);
    expect(outcome).toMatchObject({ asset: ASSET, reportDate: '2026-07-28', status: 'success', providerRows: 3 });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      dateRanges: [{ startDate: '2026-07-28', endDate: '2026-07-28' }],
      dimensions: [{ name: 'customEvent:purchase_kind' }], metrics: METRICS.map((name) => ({ name })),
      dimensionFilter: { filter: { fieldName: 'eventName', inListFilter: { values: ['purchase', 'refund'] } } },
    });
    const page = await archivedPage(outcome!.objectKey);
    expect(page.response.rows.map((row: { dimensionValues: { value: string }[] }) => row.dimensionValues[0]!.value)).toEqual(['first', 'renewal', '(not set)']);
    expect(page.response.metadata).toMatchObject({ currencyCode: 'USD', timeZone: 'America/Los_Angeles' });
    expect(page.zeroSince).toBeUndefined();
  });

  it('marks an empty day as zero only from the first day with a purchase or refund on', async () => {
    const { fetchImpl } = google({ '2026-07-26': [['first', '1', '20', '0', '20']] });
    const outcomes = purchasesOf(await collect(fetchImpl, { revisionDays: 4 }));
    expect(outcomes.map((row) => row.reportDate)).toEqual(['2026-07-25', '2026-07-26', '2026-07-27', '2026-07-28']);
    const marks = await Promise.all(outcomes.map(async (row) => (await archivedPage(row.objectKey)).zeroSince));
    expect(marks).toEqual([undefined, undefined, '2026-07-26', '2026-07-26']);
  });

  it('corrects a day read as unknown once an earlier sale arrives late', async () => {
    await collect(google({}).fetchImpl);
    const late = google({ '2026-07-27': [['renewal', '1', '20', '0', '20']] });
    const outcomes = purchasesOf(await collect(late.fetchImpl, { revisionDays: 2 }));
    expect(outcomes.map((row) => [row.reportDate, row.status])).toEqual([['2026-07-27', 'success'], ['2026-07-28', 'success']]);
    expect((await archivedPage(outcomes[1]!.objectKey)).zeroSince).toBe('2026-07-27');
  });

  it('leaves an empty day unknown where Google withheld rows', async () => {
    await collect(google({ '2026-07-28': [['first', '1', '20', '0', '20']] }).fetchImpl);
    const { fetchImpl } = google({}, { metadata: { subjectToThresholding: true } });
    const [outcome] = purchasesOf(await collect(fetchImpl, { nowMs: NOW + DAY_MS }));
    expect((await archivedPage(outcome!.objectKey)).zeroSince).toBeUndefined();
  });

  it('spends no request on an asset that does not record the dimension', async () => {
    const { fetchImpl, requests } = google({});
    const result = await collect(fetchImpl, { ga4CustomDimensions: { assets: { [ASSET]: { eventParams: ['source'] } } } });
    expect(requests).toEqual([]);
    expect(purchasesOf(result)).toEqual([]);
    expect(result.failed).toBe(0);
  });

  it('is among the reports a hosted workspace plans, which are all the collector has, and runs there alone', async () => {
    const planned = customerArchives().flatMap((archive) => archive.provider === 'ga4' && archive.report !== 'journeys' ? [archive.report] : []);
    const target = { asset: ASSET, integration: 'ga4', account: 'test-signals', propertyRef: '123456', credentialRef: 'google:test-signals' };
    const known = await integrationArchivePlan(env.STORE, target as Parameters<typeof integrationArchivePlan>[1], NOW,
      { assets: { [ASSET]: { eventParams: ['message', 'source', 'state', 'purchase_kind'] } } });
    expect(new Set(planned)).toEqual(new Set(known.map(({ report }) => report)));

    const { fetchImpl, requests } = google({ '2026-07-28': [['first', '1', '20', '0', '20']] });
    const result = await collect(fetchImpl, { googleArchive: { asset: ASSET, integration: 'ga4', report: 'purchases' } });
    expect(result.outcomes).toMatchObject([{ report: 'purchases', reportDate: '2026-07-28', status: 'success', providerRows: 1 }]);
    expect(requests).toHaveLength(1);
  });

  it('records a dimension Google does not have without failing another report', async () => {
    const { fetchImpl, requests } = google({}, { fail: () => Response.json({ error: { code: 400, status: 'INVALID_ARGUMENT',
      message: 'Field customEvent:purchase_kind is not a valid dimension.' } }, { status: 400 }) });
    const result = await collect(fetchImpl);
    expect(requests).toHaveLength(1);
    expect(purchasesOf(result)).toMatchObject([{ status: 'error', errorCode: 'ga4_custom_dimension_unregistered', objectKey: null }]);
    expect(result.outcomes.filter((row) => row.status === 'error')).toHaveLength(1);
    expect(result.succeeded).toBeGreaterThan(10);
  });
});

describe('why there are no purchase totals yet', () => {
  const unregistered = () => Response.json({ error: { code: 400, status: 'INVALID_ARGUMENT',
    message: 'Field customEvent:purchase_kind is not a valid dimension.' } }, { status: 400 });

  it('names the missing registration, then the wait for a first purchase, then nothing once one is seen', async () => {
    expect(await purchasesNotAvailable(env, ASSET)).toMatchObject({ integration: 'ga4', report: 'purchases', code: 'dimension-not-recorded' });
    await declare();
    // Registered and not read yet: the first read is due, so there is no reason to state.
    expect(await purchasesNotAvailable(env, ASSET)).toBeNull();

    await collect(google({}, { fail: unregistered }).fetchImpl);
    expect(await purchasesNotAvailable(env, ASSET)).toMatchObject({ code: 'dimension-unregistered' });

    await collect(google({}).fetchImpl, { nowMs: NOW + 1000 });
    expect(await purchasesNotAvailable(env, ASSET)).toMatchObject({ code: 'nothing-reported' });

    await collect(google({ '2026-07-29': [['first', '1', '20', '0', '20']] }).fetchImpl, { nowMs: NOW + DAY_MS });
    expect(await purchasesNotAvailable(env, ASSET)).toBeNull();
    // An empty day, a removed registration and a refused read change nothing after that.
    await collect(google({}).fetchImpl, { nowMs: NOW + 2 * DAY_MS });
    expect(await purchasesNotAvailable(env, ASSET)).toBeNull();
    await collect(google({}, { fail: unregistered }).fetchImpl, { nowMs: NOW + 3 * DAY_MS });
    expect(await purchasesNotAvailable(env, ASSET)).toBeNull();
  });

  it.each([
    ['an exhausted allowance', 429, 'RESOURCE_EXHAUSTED', 'Exhausted property tokens per day.'],
    ['a provider failure', 503, 'UNAVAILABLE', 'The service is currently unavailable.'],
  ])('leaves %s to collection health instead of calling it "not available"', async (_name, code, status, message) => {
    await declare();
    await collect(google({}).fetchImpl);
    const failed = await collect(google({}, { fail: () => Response.json({ error: { code, status, message } }, { status: code }) }).fetchImpl, { nowMs: NOW + 1000 });
    expect(purchasesOf(failed)).toMatchObject([{ status: 'error' }]);
    expect(purchasesOf(failed)[0]!.errorCode).not.toBe('ga4_custom_dimension_unregistered');
    expect(await purchasesNotAvailable(env, ASSET)).toBeNull();
    expect(await pgCount(`SELECT count(*) AS n FROM ${ARCHIVE_RUNS} WHERE report = 'purchases' AND status = 'success' AND provider_rows = 0`)).toBe(1);
  });

  it('keeps one asset\'s purchases apart from another\'s', async () => {
    await declare({ assets: { ...registered.assets, 'northwind.example': { eventParams: ['purchase_kind'] } } });
    await collect(google({ '2026-07-28': [['first', '1', '20', '0', '20']] }).fetchImpl);
    expect(await purchasesNotAvailable(env, ASSET)).toBeNull();
    await collect(google({}).fetchImpl, { ga4CustomDimensions: { assets: { 'northwind.example': { eventParams: ['purchase_kind'] } } } });
    expect(await purchasesNotAvailable(env, 'northwind.example')).toMatchObject({ code: 'nothing-reported' });
  });
});
