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
import { downloadSignalDumps } from './signal-dumps-download.mjs';
import { createPanelStore } from './panel-store.mjs';
import { queryPanel } from './panel-query.mjs';
import { panelReportPath, panelReportRelativePath } from './signal-panel-paths.mjs';
import { freshnessReport, refreshAsset, refreshPanels, removePlainCopies, trendCsv } from './signal-panels-refresh.mjs';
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
      await fs.mkdir(path.dirname(file), { recursive: true });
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

/** A store of invented reports behind the door: `reports` is what it can give,
 * by key; `listed` is its own list, newest report per day; `window` the days
 * one pass asks for; `failing` the keys it answers HTTP 500 for. Every other
 * option is the fixture's. */
async function storeFixture(t) {
  const f = await fixture(t);
  const folder = path.join(f.options.downloadsRoot, ASSET);
  const door = { reports: new Map(), listed: new Map(), window: [], asked: [], failing: new Set() };
  const row = (report, reportDate, revision) => ({ ...SOURCE_ROW, report, reportDate, objectKey: `${report}-${reportDate}-${revision}` });
  const store = (report, reportDate, clicks, revision = 'a') => {
    const stored = row(report, reportDate, revision);
    const body = { ...archive(clicks), report, reportDate };
    if (report === 'page') Object.assign(body, { pages: [{ request: { dimensions: ['page'] },
      response: { rows: [{ keys: [`https://${ASSET}/a`], clicks, impressions: 100, ctr: clicks / 100, position: 4 }] } }] });
    door.reports.set(stored.objectKey, body);
    door.listed.set(`${report}/${reportDate}`, stored);
    return stored;
  };
  const deps = { ...f.deps,
    get: async (url) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname === '/api/panel-source') return Response.json({ asset: ASSET, manifest: door.window, trend: TREND });
      if (pathname === '/api/signal-archives') {
        const [from, to] = ['from', 'to'].map((name) => searchParams.get(name));
        return Response.json({ asset: ASSET, manifest: [...door.listed.values()].filter(({ reportDate }) => (!from || reportDate >= from) && (!to || reportDate <= to)) });
      }
      const key = searchParams.get('key');
      door.asked.push(key);
      if (door.failing.has(key)) return Response.json({ error: 'internal' }, { status: 500 });
      return door.reports.has(key) ? new Response(JSON.stringify(door.reports.get(key))) : Response.json({ error: 'unknown_object' }, { status: 404 });
    },
    fetchImpl: async () => Response.json({ ready: true, documents: [
      { file: 'config/signal-panels.json', version: 1, body: { assets: { [ASSET]: { enabled: true } } } }] }),
    readCollection: async () => ({ readAt: NOW, available: false }),
  };
  const file = ({ report, reportDate }) => path.join(folder, 'gsc', report, `${reportDate}.json`);
  return { ...f, folder, door, deps, store, file,
    /** One scheduled pass over the one site. */
    pass: (options = {}, overrides = {}) => refreshPanels({ ...f.options, asset: null, all: false, windowDays: null, ...options }, { ...deps, ...overrides }),
    /** `signals:download` by hand, of one day or of every day. */
    download: (day = null) => downloadSignalDumps({ asset: ASSET, from: day, to: day, integration: null, report: null, out: f.options.downloadsRoot, door: f.options.door }, deps),
    /** What an earlier version left: each report as a plain file, and the record. */
    async keepCopies(rows) {
      for (const stored of rows) {
        await fs.mkdir(path.dirname(file(stored)), { recursive: true });
        await fs.writeFile(file(stored), `${JSON.stringify(door.reports.get(stored.objectKey))}\n`);
      }
      await fs.writeFile(path.join(folder, 'manifest.json'), JSON.stringify({ source: 'panel-refresh', asset: ASSET,
        objects: rows.map((stored) => ({ ...stored, asset: ASSET })) }));
    },
    /** Every file in the site's folder, by its path there. */
    files: async () => (await fs.readdir(folder, { recursive: true })).filter((name) => name.endsWith('.json')).sort(),
    /** The panel's clicks of each day in the query report. */
    async clicks() {
      const [header, ...lines] = (await fs.readFile(path.join(f.output, 'gsc-query.csv'), 'utf8')).trim().split('\n').map((line) => line.split(','));
      return Object.fromEntries(lines.map((line) => [line[header.indexOf('report_date')], Number(line[header.indexOf('clicks')])]).sort());
    },
    /** The panel's files, without the folder this test runs in, and without the
     * checksums of files that name it. */
    panel: async () => (await published(f.output)).files.map(([name, text]) => [name,
      text.replaceAll(path.basename(f.root), 'ROOT').replace(/"sha256": "[a-f0-9]{64}"/gu, '"sha256": null')]),
  };
}

const EARLIER = ['2026-09-13', '2026-09-14', '2026-09-15', '2026-09-16', '2026-09-17', '2026-09-18'];

test('a panel is the same from stored reports as from the plain copies an earlier version kept, and no copy stays', async (t) => {
  const reports = (f) => EARLIER.flatMap((day, index) => [f.store('query', day, 10 + index), f.store('page', day, 20 + index)]);
  const upgraded = await storeFixture(t);
  const rows = reports(upgraded);
  await upgraded.keepCopies(rows);
  // As the earlier version made it: from the files, without the store.
  assert.equal((await publishSignalHistory({ asset: ASSET, input: upgraded.folder, output: path.join(upgraded.options.historyRoot, ASSET) },
    { now: () => NOW })).generation, 1);
  upgraded.door.window = rows.slice(-2);
  assert.deepEqual((await upgraded.pass()).failures, []);
  const first = await upgraded.panel();
  assert.equal(JSON.parse(Object.fromEntries(first)['report.json']).generation, 1, 'the same history, so no new generation');
  assert.deepEqual(await upgraded.clicks(), Object.fromEntries(EARLIER.map((day, index) => [day, 10 + index])));
  assert.deepEqual(await fs.readdir(upgraded.folder), ['manifest.json']);

  // Without the copies the next pass publishes the same panel. It reads the
  // newest reports for its notes and none of the older ones again.
  upgraded.door.asked.length = 0;
  assert.deepEqual((await upgraded.pass()).failures, []);
  assert.deepEqual(await upgraded.panel(), first);
  assert.deepEqual(upgraded.door.asked.filter((key) => key.includes(EARLIER[0]) || key.includes(EARLIER[1])), []);

  // An installation that never had a copy.
  const fresh = await storeFixture(t);
  fresh.door.window = reports(fresh);
  assert.deepEqual((await fresh.pass()).failures, []);
  assert.deepEqual(await fresh.panel(), first);
  assert.deepEqual(await fresh.files(), ['manifest.json']);
});

test('plain copies stay until a pass has published, and then each one the store has no equal of', async (t) => {
  const f = await storeFixture(t);
  const [same, revised, lost, edited, latest] = EARLIER.map((day, index) => f.store('query', day, 10 + index));
  await f.keepCopies([same, revised, lost, edited]);
  await fs.writeFile(f.file(edited), JSON.stringify({ ...f.door.reports.get(edited.objectKey), note: 'edited by hand' }));
  // A file no record names, such as one put there by hand.
  const own = { report: 'query', reportDate: '2026-09-01' };
  await fs.writeFile(f.file(own), JSON.stringify({ ...archive(1), reportDate: own.reportDate }));
  f.door.reports.delete(lost.objectKey);
  // The day was collected again after its copy was written.
  f.door.window = [f.store('query', revised.reportDate, 51, 'b'), latest];
  const kept = await f.files();
  const copies = async () => Promise.all((await f.files()).filter((name) => name !== 'manifest.json').map((name) => fs.readFile(path.join(f.folder, name), 'utf8')));
  const bytes = await copies();

  const failed = await f.pass({}, { analyze: async () => { throw new Error('analysis stopped'); } });
  assert.deepEqual(failed.failures.map(({ message }) => message), ['analysis stopped']);
  assert.deepEqual((await f.pass({}, { publish: async () => { throw new Error('the Tower did not answer'); } })).results, []);
  assert.deepEqual((await f.pass({ publish: false })).failures, []);
  assert.deepEqual(await removePlainCopies(ASSET, f.options, { ...f.deps, stopAt: 0 }), { deleted: 0, bytes: 0, kept: 0, waiting: 4 });
  assert.deepEqual(await f.files(), kept);
  assert.deepEqual(await copies(), bytes);

  const expected = { '2026-09-01': 1, [same.reportDate]: 10, [revised.reportDate]: 51, [lost.reportDate]: 12, [edited.reportDate]: 13, [latest.reportDate]: 14 };
  for (let passes = 0; passes < 2; passes++) {
    assert.deepEqual((await f.pass()).failures, []);
    assert.deepEqual(await f.files(), ['gsc/query/2026-09-01.json', `gsc/query/${lost.reportDate}.json`, `gsc/query/${edited.reportDate}.json`, 'manifest.json']);
    assert.deepEqual(await f.clicks(), expected);
  }
});

test('a file changed while the store answers stays, and no file stands in for a report once the record is lost', async (t) => {
  const f = await storeFixture(t);
  const [first, second] = EARLIER.slice(0, 2).map((day, index) => f.store('query', day, 10 + index));
  await f.keepCopies([first, second]);
  const get = async (url) => {
    const answer = await f.deps.get(url);
    if (url.includes(first.objectKey)) await fs.writeFile(f.file(first), 'own notes');
    return answer;
  };
  const { deleted, kept } = await removePlainCopies(ASSET, f.options, { ...f.deps, get });
  assert.deepEqual([deleted, kept], [1, 1]);
  assert.equal(await fs.readFile(f.file(first), 'utf8'), 'own notes');

  // The day was collected again, the record that says so is damaged, and the
  // store cannot give the new report: the file holds the older one.
  await f.keepCopies([first, second]);
  const again = f.store('query', first.reportDate, 51, 'b');
  await fs.writeFile(path.join(f.folder, 'manifest.json'), '{"objects": [');
  const answer = f.door.reports.get(again.objectKey);
  f.door.reports.delete(again.objectKey);
  assert.deepEqual((await f.pass()).failures.map(({ message }) => message), [`archive gsc/query/${first.reportDate} for ${ASSET} answered HTTP 404`]);
  f.door.reports.set(again.objectKey, answer);
  assert.deepEqual((await f.pass()).failures, []);
  assert.deepEqual(await f.clicks(), { [first.reportDate]: 51, [second.reportDate]: 11 });
  assert.deepEqual(await f.files(), [`gsc/query/${first.reportDate}.json`, 'manifest.json']);
});

test('an edited copy that an earlier version published gives way to the stored report and stops no pass', async (t) => {
  for (const marks of [true, false]) await t.test(marks ? 'from the first pass' : 'at the latest when its month is written again', async (t) => {
    const f = await storeFixture(t);
    const rows = EARLIER.slice(0, 3).map((day, index) => f.store('query', day, 10 + index));
    await f.keepCopies(rows);
    await fs.writeFile(f.file(rows[1]), JSON.stringify({ ...archive(99), reportDate: rows[1].reportDate }));
    const history = path.join(f.options.historyRoot, ASSET);
    await publishSignalHistory({ asset: ASSET, input: f.folder, output: history }, { now: () => NOW });
    if (!marks) await fs.rm(path.join(history, '.archive-marks.json'));
    f.door.window = [rows[2]];
    assert.deepEqual((await f.pass()).failures, []);
    const stored = { [rows[0].reportDate]: 10, [rows[1].reportDate]: 11, [rows[2].reportDate]: 12 };
    assert.deepEqual(await f.clicks(), marks ? stored : { ...stored, [rows[1].reportDate]: 99 });

    f.door.window = [f.store('query', DAY, 60)];
    assert.deepEqual((await f.pass()).failures, []);
    assert.deepEqual(await f.clicks(), { ...stored, [DAY]: 60 });
    assert.deepEqual(await f.files(), [`gsc/query/${rows[1].reportDate}.json`, 'manifest.json']);
    // The register holds the stored checksums now: nothing old is read again.
    f.door.asked.length = 0;
    f.door.window = [...f.door.window, ...EARLIER.slice(3).map((day) => f.store('page', day, 1))];
    assert.deepEqual((await f.pass()).failures, []);
    assert.equal(f.door.asked.filter((key) => key === rows[0].objectKey).length, 1, 'once for the notes on the newest four days');
  });
});

test('after a restored database the panel follows the store’s list, and a listed report the store cannot give stops the pass', async (t) => {
  const f = await storeFixture(t);
  const [first, gone, older, latest] = EARLIER.map((day, index) => f.store('query', day, 10 + index));
  f.store('query', older.reportDate, 52, 'b');
  f.door.window = [...f.door.listed.values()];
  assert.deepEqual((await f.pass()).failures, []);
  assert.deepEqual(await f.clicks(), { [first.reportDate]: 10, [gone.reportDate]: 11, [older.reportDate]: 52, [latest.reportDate]: 13, '2026-09-17': 14, '2026-09-18': 15 });

  // The backup was made before `gone` and before the second report of `older`.
  const whole = { reports: new Map(f.door.reports), listed: new Map(f.door.listed) };
  for (const key of [gone.objectKey, `query-${older.reportDate}-b`]) f.door.reports.delete(key);
  f.door.listed.delete(`query/${gone.reportDate}`);
  f.door.listed.set(`query/${older.reportDate}`, older);
  f.door.window = [f.store('query', '2026-09-19', 60)];
  const { results, failures } = await f.pass();
  assert.deepEqual([failures, results[0].reportsGone], [[], 1]);
  const after = { [first.reportDate]: 10, [older.reportDate]: 12, [latest.reportDate]: 13, '2026-09-17': 14, '2026-09-18': 15, '2026-09-19': 60 };
  assert.deepEqual(await f.clicks(), after);

  // The right database again: what left the panel returns, however many passes
  // later, and although no window asks for it.
  await f.pass();
  assert.deepEqual(await f.clicks(), after);
  for (const part of ['reports', 'listed']) f.door[part] = new Map([...f.door[part], ...whole[part]]);
  assert.deepEqual((await f.pass()).failures, []);
  Object.assign(after, { [gone.reportDate]: 11, [older.reportDate]: 52 });
  assert.deepEqual(await f.clicks(), after);
  assert.equal(JSON.parse(await fs.readFile(path.join(f.folder, 'manifest.json'), 'utf8')).notListed, undefined);

  // A record that is damaged or gone is made again from the same list.
  for (const lose of [() => fs.writeFile(path.join(f.folder, 'manifest.json'), '{"objects": ['), () => fs.rm(f.folder, { recursive: true })]) {
    await lose();
    assert.deepEqual((await f.pass()).failures, []);
    assert.deepEqual(await f.clicks(), after);
  }

  f.door.reports.delete(first.objectKey);
  f.door.window = [f.store('query', DAY, 61)];
  const stopped = await f.pass();
  assert.deepEqual(stopped.failures.map(({ message }) => message), [`archive gsc/query/${first.reportDate} for ${ASSET} answered HTTP 404`]);
  assert.deepEqual(await f.clicks(), after);
  assert.ok(JSON.parse(await fs.readFile(path.join(f.folder, 'manifest.json'), 'utf8')).objects.some((row) => row.objectKey === first.objectKey));
});

/** The store as an older backup had it: only the first two days. */
function olderStore(f) {
  const right = { reports: new Map(f.door.reports), listed: new Map(f.door.listed) };
  for (const day of EARLIER.slice(2)) {
    f.door.reports.delete(f.door.listed.get(`query/${day}`).objectKey);
    f.door.listed.delete(`query/${day}`);
  }
  f.door.window = [];
  return () => Object.assign(f.door, right);
}

for (const by of [null, 'one day', 'every day']) test(`days that left the panel follow the store’s list when it names them again, also with a newer report${by ? `, after a hand download of ${by}` : ''}`, async (t) => {
  t.mock.method(console, 'log', () => {});
  const f = await storeFixture(t);
  const expected = Object.fromEntries(EARLIER.map((day, index) => [day, 10 + index]));
  f.door.window = EARLIER.map((day, index) => f.store('query', day, 10 + index));
  assert.deepEqual((await f.pass()).failures, []);
  const right = olderStore(f);
  assert.deepEqual((await f.pass()).failures, []);
  assert.deepEqual(await f.clicks(), { [EARLIER[0]]: 10, [EARLIER[1]]: 11 });
  if (by) await f.download(by === 'one day' ? EARLIER[0] : null);
  right();
  f.store('query', EARLIER[2], 70, 'b');
  f.door.window = [f.door.listed.get(`query/${EARLIER[5]}`)];
  for (let passes = 0; passes < 2; passes++) {
    assert.deepEqual((await f.pass()).failures, []);
    assert.deepEqual(await f.clicks(), { ...expected, [EARLIER[2]]: 70 });
  }
  assert.deepEqual(await f.files(), ['manifest.json']);
});

test('a hand download of one day does not stand for the whole record when that is damaged or gone', async (t) => {
  t.mock.method(console, 'log', () => {});
  const f = await storeFixture(t), record = path.join(f.folder, 'manifest.json');
  const rows = EARLIER.map((day, index) => f.store('query', day, 10 + index));
  f.door.window = rows;
  assert.deepEqual((await f.pass()).failures, []);
  f.door.window = [rows[5]];
  for (const lose of [() => fs.rm(record), () => fs.writeFile(record, '{"objects": [')]) {
    await lose();
    for (const day of EARLIER.slice(0, 2)) await f.download(day);
    assert.deepEqual((await f.pass()).failures, []);
    assert.deepEqual(await f.clicks(), Object.fromEntries(EARLIER.map((day, index) => [day, 10 + index])));
    assert.deepEqual(await f.files(), ['manifest.json']);
  }
});

test('a new site starts with the days of its window and of a hand download', async (t) => {
  t.mock.method(console, 'log', () => {});
  const f = await storeFixture(t);
  const rows = EARLIER.map((day, index) => f.store('query', day, 10 + index));
  await f.download(EARLIER[0]);
  f.door.window = [rows[5]];
  for (let passes = 0; passes < 2; passes++) {
    assert.deepEqual((await f.pass()).failures, []);
    assert.deepEqual(await f.clicks(), { [EARLIER[0]]: 10, [EARLIER[5]]: 15 });
  }
});

test('an older copy never stands in for the newer report of a day that comes back', async (t) => {
  const f = await storeFixture(t);
  const rows = EARLIER.map((day, index) => f.store('query', day, 10 + index));
  await f.keepCopies(rows);
  const before = { reports: new Map(f.door.reports), listed: new Map(f.door.listed) };
  const publish = async () => { throw new Error('the Tower did not answer'); };
  // The day has a second report, and no pass publishes, so its first copy stays.
  f.door.window = [f.store('query', EARLIER[3], 52, 'b')];
  assert.equal((await f.pass({}, { publish })).failures.length, 1);
  const right = { reports: new Map(f.door.reports), listed: new Map(f.door.listed) };
  Object.assign(f.door, before, { window: [] });
  await f.pass({}, { publish });

  Object.assign(f.door, right, { window: [rows[5]] });
  f.door.failing.add(`query-${EARLIER[3]}-b`);
  assert.deepEqual((await f.pass()).failures.map(({ message }) => message), [`archive gsc/query/${EARLIER[3]} for ${ASSET} answered HTTP 500`]);
  f.door.failing.clear();
  assert.deepEqual((await f.pass()).failures, []);
  assert.equal((await f.clicks())[EARLIER[3]], 52);
  assert.deepEqual(await f.files(), ['manifest.json']);
});

test('the stored report takes the place of an edited copy that stood in for it once, also in a month that is over', async (t) => {
  const f = await storeFixture(t), over = '2026-08-20';
  const rows = [over, ...EARLIER.slice(0, 2)].map((day, index) => f.store('query', day, 10 + index));
  await f.keepCopies(rows);
  await fs.writeFile(f.file(rows[0]), JSON.stringify({ ...archive(99), reportDate: over }));
  f.door.window = [rows[2]];
  f.door.failing.add(rows[0].objectKey);
  assert.deepEqual((await f.pass()).failures, []);
  assert.equal((await f.clicks())[over], 99);
  f.door.failing.clear();
  assert.deepEqual((await f.pass()).failures, []);
  assert.deepEqual(await f.clicks(), { [over]: 10, [EARLIER[0]]: 11, [EARLIER[1]]: 12 });
  // One pass reads everything again, not every pass from then on.
  f.door.asked.length = 0;
  assert.deepEqual((await f.pass()).failures, []);
  assert.ok(f.door.asked.length < 2 * rows.length);
});

test('a pass that stopped on an edited copy leaves the next one to read every stored report', async (t) => {
  const f = await storeFixture(t), over = '2026-08-20';
  const rows = [over, ...EARLIER.slice(0, 2)].map((day, index) => f.store('query', day, 10 + index));
  await f.keepCopies(rows);
  await fs.writeFile(f.file(rows[0]), JSON.stringify({ ...archive(99), reportDate: over }));
  await publishSignalHistory({ asset: ASSET, input: f.folder, output: path.join(f.options.historyRoot, ASSET) }, { now: () => NOW });
  f.door.window = [rows[2]];
  let asked = 0;
  // Every second answer for that day fails, so its copy and its report take turns.
  f.door.failing = { has: (key) => key === rows[0].objectKey && ++asked % 2 === 1 };
  assert.match((await f.pass()).failures[0].message, /changed while this run read it/u);
  f.door.failing = new Set();
  assert.deepEqual((await f.pass()).failures, []);
  assert.deepEqual(await f.clicks(), { [over]: 10, [EARLIER[0]]: 11, [EARLIER[1]]: 12 });
});
