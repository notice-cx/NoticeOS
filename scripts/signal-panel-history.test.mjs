import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { archiveComparisonEvidence } from './signal-archive.mjs';
import { analyzeSignalHistory } from './signal-history-analyze.mjs';
import { publishSignalHistory } from './signal-history.mjs';
import { createPanelStore } from './panel-store.mjs';
import { queryPanel } from './panel-query.mjs';
import { panelReportPath, panelReportRelativePath } from './signal-panel-paths.mjs';
import { freshnessReport, refreshAsset, trendCsv } from './signal-panels-refresh.mjs';
import { runPanelRefresh } from './runner/panel-refresh.mjs';

const ASSET = 'meadow.example';
const NOW = '2026-09-22T06:00:00.000Z';
const DAY = '2026-09-20';
const SOURCE_ROW = { integration: 'gsc', report: 'query', reportDate: DAY,
  objectKey: 'synthetic-query', contentSha256: 'a'.repeat(64), providerRows: 1,
  finishedAt: '2026-09-21T12:15:00.000Z', providerTruncated: 0 };
const TREND = [{ date: DAY, integration: 'gsc', metric: 'clicks', value: 7, provisional: 0 }];
const valueEvents = async () => ({ assets: {} });

function archive(clicks = 7) {
  return { schemaVersion: 1, asset: ASSET, integration: 'gsc', report: 'query', reportDate: DAY,
    providerRows: 1, providerTruncated: false, pages: [{ request: { dimensions: ['query'] },
      response: { rows: [{ keys: ['sample query'], clicks, impressions: 100, ctr: clicks / 100, position: 4 }] } }] };
}

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'noticeos-panel-history-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const options = { door: 'http://fixture.invalid', downloadsRoot: path.join(root, 'downloads'),
    historyRoot: path.join(root, 'history'), analysisRoot: path.join(root, 'reports'), publish: true };
  const publications = [];
  const deps = {
    token: 'fixture-operator', windowDays: 35, freshnessMaxAgeDays: 7, now: () => NOW,
    get: async (url) => {
      const parsed = new URL(url);
      assert.equal(parsed.origin, options.door);
      if (parsed.pathname === '/api/panel-source') return Response.json({ asset: ASSET, manifest: [SOURCE_ROW], trend: TREND });
      if (parsed.pathname === '/api/panel-object') return new Response(JSON.stringify(archive()));
      throw new Error(`Unexpected fixture request: ${url}`);
    },
    analyze: (input) => analyzeSignalHistory({ ...input, readValueEvents: valueEvents, now: NOW }),
    publish: async ({ snapshot }) => {
      const output = panelReportPath(ASSET, options.analysisRoot);
      assert.deepEqual(JSON.parse(await fs.readFile(path.join(output, 'executive.json'), 'utf8')), snapshot);
      await fs.access(path.join(output, 'report.json'));
      await fs.access(path.join(output, 'freshness.json'));
      await fs.access(path.join(output, 'signal-trend-daily.csv'));
      publications.push(snapshot);
      return { id: 'fixture-snapshot', created: true };
    },
  };
  return { root, options, deps, publications, output: panelReportPath(ASSET, options.analysisRoot) };
}

async function published(output) {
  return { link: await fs.readlink(output), files: await Promise.all((await fs.readdir(output)).sort()
    .map(async (name) => [name, await fs.readFile(path.join(output, name), 'utf8')])) };
}

test('cutover leaves old plain analysis intact and publishes equivalent report, trend and freshness from one pinned generation', async (t) => {
  const f = await fixture(t);
  const legacy = path.join(f.root, 'analysis', ASSET);
  await fs.mkdir(legacy, { recursive: true });
  await fs.writeFile(path.join(legacy, 'executive.json'), 'previous plain output');
  assert.equal(panelReportRelativePath(ASSET), `.local/signal-dumps/reports/${ASSET}`);
  // A newer history is published after this refresh pins its input. Its rows
  // must not leak into the analysis of the returned generation.
  const result = await refreshAsset(ASSET, f.options, { ...f.deps,
    analyze: async (input) => {
      assert.equal(input.generation, 1);
      const file = path.join(f.options.downloadsRoot, ASSET, 'gsc', 'query', `${DAY}.json`);
      await fs.writeFile(file, JSON.stringify(archive(99)));
      assert.equal((await publishSignalHistory({ asset: ASSET, input: path.dirname(path.dirname(path.dirname(file))), output: input.history })).generation, 2);
      return f.deps.analyze(input);
    },
  });
  assert.equal(result.publication.status, 'published');
  assert.equal(f.publications.length, 1);
  assert.equal(JSON.parse(await fs.readFile(path.join(f.output, 'report.json'), 'utf8')).generation, 1);
  assert.equal(await fs.readFile(path.join(legacy, 'executive.json'), 'utf8'), 'previous plain output');
  assert.deepEqual(await fs.readdir(legacy), ['executive.json']);
  assert.equal(await fs.readFile(path.join(f.output, 'signal-trend-daily.csv'), 'utf8'), trendCsv(TREND));
  const { stability, ...freshness } = JSON.parse(await fs.readFile(path.join(f.output, 'freshness.json'), 'utf8'));
  assert.deepEqual(freshness,
    freshnessReport({ asset: ASSET, manifest: [{ ...SOURCE_ROW, asset: ASSET }], maxAgeDays: 7, refreshedAt: NOW }));
  assert.equal(stability.asset, ASSET);
  assert.equal(stability.families[0].latest.reportDate, DAY);
  assert.equal(stability.families[0].latest.resultHash, archiveComparisonEvidence(archive()).resultHash);
  assert.deepEqual(stability.families[0].comparisons, []);

  // Frozen before retirement against the old command on this exact fixture.
  // These are actual reader files, not a second derivation of the findings.
  const reference = JSON.parse(await fs.readFile(new URL('./fixture-history-analysis.json', import.meta.url), 'utf8'));
  for (const [name, originalHash] of Object.entries(reference.panelFiles)) {
    const hash = reference.panelCopyFiles?.[name] ?? originalHash;
    assert.equal(createHash('sha256').update(await fs.readFile(path.join(f.output, name))).digest('hex'), hash, name);
  }
});

test('stored page speed becomes a table by day and device, and a family with its collection state', async (t) => {
  const f = await fixture(t);
  const url = 'https://meadow.example', period = { periodStart: '2026-08-22', periodEnd: '2026-09-18' };
  const none = { lcpP75: null, inpP75: null, clsP75: null, periodStart: null, periodEnd: null, state: 'not-enough-data' };
  const pageSpeed = [
    { reportDate: '2026-09-20', scope: 'site', url, device: 'mobile', ...none },
    { reportDate: '2026-09-21', scope: 'site', url, device: 'mobile', lcpP75: 2900, inpP75: 240, clsP75: 0, state: 'measured', ...period },
    { reportDate: '2026-09-21', scope: 'site', url, device: 'desktop', lcpP75: 1800, inpP75: 90, clsP75: 0.03, state: 'measured', ...period },
    { reportDate: '2026-09-21', scope: 'page', url: `${url}/soup,cold`, device: 'mobile', ...none, state: 'not-read' },
  ];
  const item = { asset: ASSET, provider: 'crux', capability: 'crux-daily', report: null, reportDate: null, failure: null, code: null };
  const refresh = (rows, health) => refreshAsset(ASSET, f.options, { ...f.deps,
    collection: { readAt: NOW, available: true, items: health },
    get: async (request) => new URL(request).pathname === '/api/panel-source'
      ? Response.json({ asset: ASSET, manifest: [SOURCE_ROW], trend: TREND, pageSpeed: rows }) : f.deps.get(request) });
  const store = createPanelStore(f.options.analysisRoot);
  const read = async () => {
    const panel = await store.describe(await store.resolve(ASSET), NOW);
    return { panel, family: panel.families.find((entry) => entry.family === 'crux-page-speed'),
      table: panel.tables.find((entry) => entry.table === 'crux_page_speed') };
  };

  await refresh(pageSpeed, [{ ...item, state: 'healthy', lastSuccessAt: '2026-09-21T04:15:00.000Z' }]);
  const { family, table } = await read();
  assert.deepEqual([family.table, family.status, family.newestReportDate, family.ageDays], ['crux_page_speed', 'ok', '2026-09-21', 1]);
  const { rows } = await queryPanel({ folder: (await store.resolve(ASSET)).folder, tables: [{ table: table.table, file: table.stored }], maxRows: 10,
    sql: 'SELECT CAST(report_date AS VARCHAR), scope, url, device, lcp_p75, inp_p75, cls_p75, state FROM crux_page_speed' });
  assert.deepEqual(rows.map((row) => row.map((cell) => cell === null ? null : typeof cell === 'object' ? String(cell) : cell)), [
    ['2026-09-20', 'site', url, 'mobile', null, null, null, 'not-enough-data'],
    ['2026-09-21', 'site', url, 'mobile', 2900, 240, 0, 'measured'],
    ['2026-09-21', 'site', url, 'desktop', 1800, 90, 0.03, 'measured'],
    ['2026-09-21', 'page', `${url}/soup,cold`, 'mobile', null, null, null, 'not-read'],
  ]);
  // Page speed has no archive, so it is no source: the panel's own `fresh` stays about the archives.
  const freshness = JSON.parse(await fs.readFile(path.join(f.output, 'freshness.json'), 'utf8'));
  assert.deepEqual(freshness.sources.map((source) => source.key), ['gsc']);

  // Expected and never read: the family says so, and no table stands in for it.
  await refresh([], [{ ...item, state: 'failing', failure: 'access', code: 'access', lastSuccessAt: null }]);
  const missing = await read();
  assert.deepEqual([missing.family.table, missing.family.status, missing.table], [null, 'missing', undefined]);
  assert.match(missing.panel.attention.find((entry) => entry.family === 'crux-page-speed').detail, /collection is failing/u);

  // Not connected: nothing expects page speed and nothing is listed.
  await refresh([], []);
  assert.equal((await read()).family, undefined);
});

test('interruption at each stage and exhausted staging/time limits preserve the complete report and previous store snapshot', async (t) => {
  const f = await fixture(t);
  await refreshAsset(ASSET, f.options, f.deps);
  const before = await published(f.output);
  const failingDeps = { ...f.deps, now: () => '2026-09-23T06:00:00.000Z' };
  for (const stage of ['reading', 'writing', 'publishing']) {
    await assert.rejects(refreshAsset(ASSET, f.options, { ...failingDeps,
      analyze: (input) => analyzeSignalHistory({ ...input, readValueEvents: valueEvents, now: NOW },
        { onStage: (reached) => reached === stage ? 'kill' : undefined }),
    }), /was stopped/);
    assert.deepEqual(await published(f.output), before, stage);
  }
  // Companion files consume the same staged-disk budget as every report file.
  await assert.rejects(refreshAsset(ASSET, { ...f.options, limits: { tempDiskMb: 1 } }, { ...failingDeps,
    analyze: (input) => f.deps.analyze({ ...input, reportFiles: { ...input.reportFiles, 'signal-trend-daily.csv': 'x'.repeat(1024 * 1024) } }),
  }), /temporary disk/);
  await assert.rejects(refreshAsset(ASSET, { ...f.options, limits: { timeLimitSeconds: 1 } }, { ...failingDeps,
    analyze: (input) => analyzeSignalHistory({ ...input, readValueEvents: valueEvents, now: NOW },
      { onStage: () => new Promise(() => {}) }),
  }), /1-second limit/);
  assert.deepEqual(await published(f.output), before);
  assert.equal(f.publications.length, 1);
  assert.equal(JSON.parse(await fs.readFile(path.join(f.output, 'freshness.json'), 'utf8')).refreshedAt, NOW);
  assert.deepEqual((await fs.readdir(`${f.output}.reports`)).filter((name) => name.startsWith('.')), []);
});

test('overlap refuses before reading sources while the bounded analysis and supervisor leave the fixture server responsive', async (t) => {
  const f = await fixture(t);
  let reached;
  const atReading = new Promise((resolve) => { reached = resolve; });
  let proceed;
  const gate = new Promise((resolve) => { proceed = resolve; });
  const server = http.createServer((_request, response) => response.end('fixture healthy'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const state = { skipping: null, running: false };
  const job = runPanelRefresh({ running: true, ready: true }, { state, stopped: () => false, emit: () => {},
    run: async (_command, _args, config) => {
      assert.equal(config.timeoutMs, 15 * 60_000);
      await refreshAsset(ASSET, f.options, { ...f.deps,
        analyze: (input) => analyzeSignalHistory({ ...input, readValueEvents: valueEvents, now: NOW },
          { onStage: (stage) => { if (stage === 'reading') { reached(); return gate; } } }),
      });
      return { code: 0 };
    },
  });
  await atReading;
  try {
    await assert.rejects(refreshAsset(ASSET, f.options, { ...f.deps,
      get: () => { throw new Error('Overlapping pass read a source'); },
    }), /Another panel refresh/);
    assert.equal(await runPanelRefresh({ running: true, ready: true }, { state, stopped: () => false, emit: () => {} }), null);
    assert.equal(await (await fetch(`http://127.0.0.1:${server.address().port}`)).text(), 'fixture healthy');
    assert.equal(f.publications.length, 0);
  } finally { proceed(); }
  assert.equal((await job).code, 0);
  assert.equal(f.publications.length, 1);
  assert.equal(state.running, false);
});

test('explicit plain output is refused without changing its files or publishing a snapshot', async (t) => {
  const f = await fixture(t);
  await fs.mkdir(f.output, { recursive: true });
  await fs.writeFile(path.join(f.output, 'freshness.json'), 'previous freshness');
  await assert.rejects(refreshAsset(ASSET, f.options, f.deps), /not a report link this command made/);
  assert.equal(await fs.readFile(path.join(f.output, 'freshness.json'), 'utf8'), 'previous freshness');
  assert.deepEqual(await fs.readdir(f.output), ['freshness.json']);
  assert.deepEqual(f.publications, []);
});

test('past days older than the panel’s window are in the next panel, and stay once the source stops listing them', async (t) => {
  const f = await fixture(t);
  const days = ['2026-07-01', '2026-07-02'];
  const cells = (values) => values.map((value) => ({ value: String(value) }));
  const visitors = (reportDate) => ({ schemaVersion: 1, asset: ASSET, integration: 'ga4', report: 'visitor-devices', reportDate,
    collectedAt: '2026-09-21T15:00:00.000Z', providerRows: 5, providerTruncated: false, pages: [{
      request: { dateRanges: [{ startDate: reportDate, endDate: reportDate }] },
      response: { dimensionHeaders: ['screenResolution', 'browser', 'sessionDefaultChannelGroup'].map((name) => ({ name })),
        metricHeaders: ['sessions', 'engagedSessions'].map((name) => ({ name })),
        rows: [{ dimensionValues: cells(['1366x1366', 'Chrome', 'Direct']), metricValues: cells([90, 1]) },
          { dimensionValues: cells(['390x844', 'Safari', 'Organic Search']), metricValues: cells([30, 20]) }] },
      remainder: { rows: 3, metricValues: cells([10, 4]) } }] });
  const late = days.map((reportDate, index) => ({ integration: 'ga4', report: 'visitor-devices', reportDate, objectKey: `visitors-${reportDate}`,
    contentSha256: String(index).repeat(64), providerRows: 5, finishedAt: '2026-09-21T15:00:00.000Z', providerTruncated: 0 }));
  let manifest = [SOURCE_ROW, ...late];
  const get = async (url) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === '/api/panel-source') return Response.json({ asset: ASSET, manifest, trend: TREND });
    const key = searchParams.get('key');
    return new Response(JSON.stringify(key === SOURCE_ROW.objectKey ? archive() : visitors(key.slice('visitors-'.length))));
  };
  const read = async () => {
    const store = createPanelStore(path.dirname(f.output));
    const ref = await store.resolve(ASSET);
    const { rows } = await queryPanel({ folder: ref.folder, tables: await store.tables(ref), maxRows: 20, sql: `SELECT report_date::VARCHAR AS day, row_grain, screenResolution AS screen, sum(sessions::INT)::INT AS sessions,
      sum(combinations::INT)::INT AS combinations, max(provisional::INT) AS provisional FROM ga4_visitor_devices GROUP BY ALL ORDER BY ALL` });
    return rows;
  };
  const expected = days.flatMap((day) => [[day, 'detail', '1366x1366', 90, 1, 0], [day, 'detail', '390x844', 30, 1, 0], [day, 'remainder', '(remaining rows)', 10, 3, 0]]);
  await refreshAsset(ASSET, f.options, { ...f.deps, get });
  assert.deepEqual(await read(), expected);
  manifest = [SOURCE_ROW];
  const next = '2026-09-23T06:00:00.000Z';
  await refreshAsset(ASSET, f.options, { ...f.deps, get, now: () => next,
    analyze: (input) => analyzeSignalHistory({ ...input, readValueEvents: valueEvents, now: next }) });
  assert.equal(f.publications.length, 2);
  assert.deepEqual(await read(), expected);
});
