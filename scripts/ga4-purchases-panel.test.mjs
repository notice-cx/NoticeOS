import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { NO_PURCHASES, archiveRows, parseArchive } from './signal-archive.mjs';
import { analyzeSignalHistory } from './signal-history-analyze.mjs';
import { refreshAsset } from './signal-panels-refresh.mjs';
import { openStandaloneMcp } from './standalone-mcp.mjs';

// Google's purchase and refund totals from the archive to a cited panel version:
// a zero day, an unknown day and "not available" must never read alike.
// Invented figures only.

const ASSET = 'example.com';
const WORKSPACE = '5f42e967-bb21-4e9b-9c69-8b082e8491a6';
const METRICS = ['ecommercePurchases', 'grossPurchaseRevenue', 'refundAmount', 'purchaseRevenue'];
const REASON = { code: 'nothing-reported', reason: 'No purchase or refund reported yet.' };

/** One archived report day: `rows` are [purchase_kind, ...metric values]. */
function archive(reportDate, rows, { metadata = {}, zeroSince } = {}) {
  const dimensions = [{ name: 'customEvent:purchase_kind' }], metrics = METRICS.map((name) => ({ name }));
  return { schemaVersion: 1, asset: ASSET, integration: 'ga4', report: 'purchases', reportDate,
    collectedAt: '2026-09-30T12:15:00.000Z', dataState: 'revision-window', providerRows: rows.length, providerTruncated: false,
    pages: [{ request: { dateRanges: [{ startDate: reportDate, endDate: reportDate }], dimensions, metrics },
      response: { ...(rows.length ? { dimensionHeaders: dimensions, metricHeaders: metrics,
        rows: rows.map(([kind, ...values]) => ({ dimensionValues: [{ value: kind }], metricValues: values.map((value) => ({ value: String(value) })) })) } : {}),
      metadata: { currencyCode: 'USD', timeZone: 'America/New_York', ...metadata } },
      ...(zeroSince ? { zeroSince } : {}) }] };
}
const rowsOf = (envelope, confirmations = new Map()) =>
  archiveRows(parseArchive(JSON.stringify(envelope), { asset: ASSET, source: 'test' }), confirmations);

/** Publish one panel version from these archives and open the tools over it. */
async function published(t, archives, { notAvailable, items = [] } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'noticeos-purchases-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const now = '2026-10-01T06:00:00.000Z';
  const options = { door: 'http://fixture.invalid', downloadsRoot: path.join(root, 'downloads'), historyRoot: path.join(root, 'history'),
    analysisRoot: path.join(root, 'reports'), publish: false };
  const manifest = archives.map(({ reportDate, providerRows }) => ({ integration: 'ga4', report: 'purchases', reportDate, objectKey: reportDate,
    contentSha256: 'a'.repeat(64), providerRows, finishedAt: '2026-09-30T12:15:00.000Z', providerTruncated: 0 }));
  const { version } = await refreshAsset(ASSET, options, {
    token: 'fixture-operator', windowDays: 35, freshnessMaxAgeDays: 7, now: () => now,
    collection: { readAt: now, available: true, items: items.map((item) => ({ capability: 'ga4-archive', asset: ASSET, report: 'purchases', ...item })) },
    get: async (url) => {
      const { pathname, searchParams } = new URL(url);
      return pathname === '/api/panel-source' ? Response.json({ asset: ASSET, manifest, trend: [], ...(notAvailable ? { notAvailable } : {}) })
        : Response.json(archives.find(({ reportDate }) => reportDate === searchParams.get('key')));
    },
    analyze: (input) => analyzeSignalHistory({ ...input, readValueEvents: async () => ({ assets: {} }), now }),
  });
  const mcp = await openStandaloneMcp({ store: { onlyWorkspace: async () => WORKSPACE, close: async () => {} },
    panelRoot: options.analysisRoot, fetch: async () => Response.json({}) });
  const call = async (name, args = {}) => {
    const response = await mcp.handle(new Request('http://localhost/api/mcp', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { workspace: WORKSPACE, asset: ASSET, ...args } } }) }));
    const { result } = await response.json();
    return result.isError ? { error: result.content[0].text } : result.structuredContent;
  };
  return { version, call };
}
const purchasesIn = (panel) => panel.families.find(({ family }) => family === 'ga4-purchases');

test('purchase and refund totals by purchase_kind are read from a cited panel version, each day in its own currency', async (t) => {
  const { version, call } = await published(t, [
    archive('2026-09-24', [['first', 2, 40, 0, 40], ['renewal', 1, 20, 0, 20], ['(not set)', 1, 15, 0, 15]]),
    archive('2026-09-25', [['first', 0, 0, 20, -20]]),
    archive('2026-09-26', [], { zeroSince: '2026-09-24' }),
    archive('2026-09-27', []),
    archive('2026-09-28', [['trial_conversion', 1, 18.5, 0, 18.5]], { metadata: { currencyCode: 'EUR' } }),
  ], { items: [{ reportDate: '2026-09-28', state: 'healthy', lastSuccessAt: '2026-09-29T12:15:00.000Z' }] });

  const panel = await call('get_panel');
  assert.equal(panel.version, version);
  assert.deepEqual([purchasesIn(panel).table, purchasesIn(panel).status, purchasesIn(panel).notAvailable], ['ga4_purchases', 'ok', undefined]);
  const read = await call('query_panel', { sql: `SELECT CAST(report_date AS VARCHAR), purchase_kind, ${METRICS.join(', ')}, currency, property_time_zone, provisional
    FROM ga4_purchases ORDER BY report_date, purchaseRevenue DESC` });
  assert.equal(read.version, version);
  assert.deepEqual(read.rows, [
    ['2026-09-24', 'first', 2, 40, 0, 40, 'USD', 'America/New_York', 0],
    ['2026-09-24', 'renewal', 1, 20, 0, 20, 'USD', 'America/New_York', 0],
    ['2026-09-24', '(not set)', 1, 15, 0, 15, 'USD', 'America/New_York', 0],
    // A refund on a day without a purchase is its own row, below zero after refunds.
    ['2026-09-25', 'first', 0, 0, 20, -20, 'USD', 'America/New_York', 0],
    // A measured zero has a row; the unknown day after it has none.
    ['2026-09-26', NO_PURCHASES, 0, 0, 0, 0, 'USD', 'America/New_York', 0],
    ['2026-09-28', 'trial_conversion', 1, 18.5, 0, 18.5, 'EUR', 'America/New_York', 0],
  ]);
});

test('before the first purchase the family is not available with its reason, and nobody is asked to act', async (t) => {
  const { call } = await published(t, [archive('2026-09-28', []), archive('2026-09-29', [])], {
    notAvailable: [{ integration: 'ga4', report: 'purchases', ...REASON }],
    items: [{ reportDate: '2026-09-29', state: 'healthy', lastSuccessAt: '2026-09-30T12:15:00.000Z' }] });
  const panel = await call('get_panel');
  assert.deepEqual([purchasesIn(panel).status, purchasesIn(panel).newestReportDate, purchasesIn(panel).notAvailable], ['not-available', '2026-09-29', REASON]);
  assert.deepEqual(panel.attention.filter(({ family }) => family === 'ga4-purchases'), []);
  assert.deepEqual((await call('query_panel', { sql: 'SELECT count(*) FROM ga4_purchases' })).rows, [[0]]);
});

test('an asset whose dimension Google refuses lists the family, its reason and the failing day', async (t) => {
  const { call } = await published(t, [], {
    notAvailable: [{ integration: 'ga4', report: 'purchases', code: 'dimension-unregistered', reason: 'Google has no such dimension.' }],
    items: [{ reportDate: '2026-09-29', state: 'failing', failure: 'configuration', code: 'ga4_custom_dimension_unregistered', lastSuccessAt: null }] });
  const panel = await call('get_panel');
  assert.deepEqual([purchasesIn(panel).status, purchasesIn(panel).table, purchasesIn(panel).newestReportDate], ['not-available', null, null]);
  assert.match(panel.attention.find(({ family }) => family === 'ga4-purchases').detail, /no such dimension\. Failing days: 2026-09-29 \(ga4_custom_dimension_unregistered\)/u);
});

test('a failed read is failing, not "not available"', async (t) => {
  const { call } = await published(t, [archive('2026-09-28', [])], { notAvailable: [],
    items: [{ reportDate: '2026-09-29', state: 'failing', failure: 'quota', code: 'ga4_quota_exhausted', lastSuccessAt: '2026-09-29T12:15:00.000Z' }] });
  const panel = await call('get_panel');
  assert.equal(purchasesIn(panel).status, 'failing');
  assert.equal(purchasesIn(panel).notAvailable, undefined);
  assert.match(panel.attention.find(({ family }) => family === 'ga4-purchases').detail, /ga4_quota_exhausted/u);
});

test('amounts Google withholds are empty, on days with rows and on zero days', () => {
  const metadata = { schemaRestrictionResponse: { activeMetricRestrictions: METRICS.slice(1).map((metricName) => ({ metricName, restrictedMetricTypes: ['REVENUE_DATA'] })) } };
  for (const envelope of [archive('2026-09-24', [['first', 2, 0, 0, 0]], { metadata }), archive('2026-09-25', [], { metadata, zeroSince: '2026-09-24' })]) {
    const [row, ...others] = rowsOf(envelope);
    assert.deepEqual(others, []);
    assert.equal(row.ecommercePurchases, envelope.providerRows ? '2' : '0');
    assert.deepEqual(METRICS.slice(1).map((metric) => row[metric]), ['', '', '']);
  }
});

test('a day read once, the morning after, is provisional until a later read confirms it', () => {
  const envelope = { ...archive('2026-09-29', [['first', 1, 20, 0, 20]]), collectedAt: '2026-09-30T12:15:00.000Z' };
  assert.equal(rowsOf(envelope)[0].provisional, 1);
  assert.equal(rowsOf(envelope, new Map([['ga4\0purchases\x002026-09-29', '2026-10-03T12:15:00.000Z']]))[0].provisional, 0);
});
