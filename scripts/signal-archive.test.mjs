import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import { buildExecutiveSnapshot } from './signal-insights.mjs';
import {
  archiveComparisonEvidence,
  comparablePeriodStability,
  INDEX_COVERAGE_FAMILY,
  INDEX_COVERAGE_SOURCES,
  PROVENANCE_COLUMNS,
  archiveFamily,
  archiveRows,
  compareReportDates,
  indexCoverageRows,
  manifestConfirmations,
  parseArchive,
  reportDayKey,
  resolveFamily,
  resolvesAcrossReportDays,
} from './signal-archive.mjs';
import { FIXTURE_ASSET, fixtureArchives, fixtureManifest } from './signal-archive-fixture.mjs';
import { DATAFORSEO_QUEUE_PATHS, DATAFORSEO_REPORT_PATHS } from './customer-dataforseo-egress.mjs';

// The one reading of the provider archive, shared by the
// analyzer and the analytical-file writer. These pin the rules a second reader
// relies on — through the module's own functions, with no analyzer in the way.

const EXPECTED_ANALYSIS = new URL('./fixture-archive-analysis/', import.meta.url);
const NO_MANIFEST = new Map();

function envelope(integration, report, reportDate, pages, fields = {}) {
  return {
    schemaVersion: 1,
    asset: 'meadow.example',
    integration,
    report,
    reportDate,
    collectedAt: `${reportDate}T23:00:00.000Z`,
    dataState: 'provider-snapshot',
    providerTruncated: false,
    pages,
    ...fields,
  };
}

function read(archive, confirmations = NO_MANIFEST) {
  const checked = parseArchive(JSON.stringify(archive), { asset: 'meadow.example', source: 'test' });
  return archiveRows(checked, confirmations);
}

/** Archives read in the order given, then resolved as one family. */
function readFamily(archives, confirmations = NO_MANIFEST) {
  const rows = archives.flatMap((archive) => read(archive, confirmations));
  return resolveFamily(archiveFamily(archives[0]), rows);
}

function gscQuery(reportDate, rows, fields) {
  return envelope('gsc', 'query', reportDate, [
    { request: { dimensions: ['query'] }, response: { rows } },
  ], fields);
}

function posthogDaily(reportDate, rows, body = {}) {
  return envelope('posthog', 'web-daily', reportDate, [{
    response: {
      projectTimeZone: 'America/Los_Angeles',
      window: { start: '2026-08-25', end: reportDate },
      rowLimit: 100,
      truncated: false,
      rows,
      ...body,
    },
  }]);
}

function bingAiOverview(exportDate, rows) {
  return envelope('bing-webmaster', 'ai-overview', exportDate, [{ response: { rows } }]);
}

function bingCrawlStats(reportDate, rows) {
  return envelope('bing-webmaster', 'crawl-stats', reportDate, [{ response: { d: rows } }]);
}

function ga4Channels(reportDate, collectedAt) {
  return envelope('ga4', 'traffic-acquisition', reportDate, [{
    request: {},
    response: {
      dimensionHeaders: [{ name: 'sessionDefaultChannelGroup' }],
      metricHeaders: [{ name: 'sessions' }],
      rows: [{ dimensionValues: [{ value: 'Direct' }], metricValues: [{ value: '10' }] }],
    },
  }], { collectedAt });
}

/** One day of a GA4 visitor report, as the collector stores it: its largest
 * rows, and `rest` for the rows it added up. */
function ga4Visitors(report, reportDate, dimensions, rows, rest, collectedAt = `${reportDate}T23:00:00.000Z`) {
  const cells = (values) => values.map((value) => ({ value: String(value) }));
  return envelope('ga4', report, reportDate, [{
    request: { dateRanges: [{ startDate: reportDate, endDate: reportDate }] },
    response: { dimensionHeaders: dimensions.map((name) => ({ name })), metricHeaders: [{ name: 'sessions' }, { name: 'engagedSessions' }],
      rows: rows.map(([values, metrics]) => ({ dimensionValues: cells(values), metricValues: cells(metrics) })) },
    remainder: { rows: rest.rows, metricValues: cells(rest.metrics) },
  }], { collectedAt });
}

/** RFC 4180, as the analyzer writes it. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char !== '"') cell += char;
      else if (text[index + 1] === '"') {
        cell += '"';
        index++;
      } else quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === ',') {
      row.push(cell);
      cell = '';
    } else if (char === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += char;
  }
  return rows;
}

test('a second reader using only these rules reads every row the analyzer wrote', async () => {
  // Path order, as the analyzer discovers files; rows in archive order.
  const archives = fixtureArchives().sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const confirmations = manifestConfirmations(fixtureManifest());
  const families = new Map();
  for (const [source, value] of archives) {
    const archive = parseArchive(JSON.stringify(value), { asset: FIXTURE_ASSET, source });
    const family = archiveFamily(archive);
    families.set(family, [...(families.get(family) ?? []), ...archiveRows(archive, confirmations)]);
  }
  for (const [family, rows] of families) families.set(family, resolveFamily(family, rows));
  families.set(INDEX_COVERAGE_FAMILY, indexCoverageRows(families));

  const written = (await fs.readdir(EXPECTED_ANALYSIS)).filter((name) => name.endsWith('.csv'));
  assert.deepEqual([...families.keys()].map((family) => `${family}.csv`).sort(), written.sort());
  for (const [family, rows] of families) {
    const [header = [], ...lines] = parseCsv(await fs.readFile(new URL(`${family}.csv`, EXPECTED_ANALYSIS), 'utf8'));
    assert.equal(lines.length, rows.length, family);
    rows.forEach((row, index) => {
      assert.deepEqual(
        Object.fromEntries(header.map((column) => [column, String(row[column] ?? '')])),
        Object.fromEntries(header.map((column, cell) => [column, lines[index][cell]])),
        `${family} row ${index}`,
      );
      // Every row starts with its provenance, in one order.
      assert.deepEqual(Object.keys(row).slice(0, PROVENANCE_COLUMNS.length), PROVENANCE_COLUMNS, family);
    });
  }
});

test('the lists about competitors name the competitor of each answer, which only the request says', () => {
  const answer = (items, cost) => ({ status_code: 20000, cost, tasks: [{ status_code: 20000, result: items && [{ items }] }] });
  const terms = (competitor, items) => ({
    request: { path: '/dataforseo_labs/google/domain_intersection/live', body: { target1: competitor, target2: 'meadow.example' } },
    response: answer(items, 0.024),
  });
  const rows = readFamily([envelope('dataforseo', 'competitor-terms', '2026-09-21', [
    terms('recipes.example', [{
      keyword_data: { keyword: 'meal plan template', keyword_info: { search_volume: 1900, cpc: 0.7 }, keyword_properties: { keyword_difficulty: 22 }, search_intent_info: { main_intent: 'informational' } },
      first_domain_serp_element: { type: 'organic', rank_group: 3, url: 'https://recipes.example/template' },
    }, null]),
    // The provider holds nothing for this competitor, and could not answer for that one.
    terms('quiet.example', []),
    terms('refused.example', null),
    terms('plans.example', [{ keyword_data: { keyword: 'weekly plan' }, first_domain_serp_element: null }]),
  ])]);
  assert.deepEqual(rows.map(({ competitor_domain, keyword, search_volume, keyword_difficulty, competitor_rank, competitor_url, provider_cost_usd }) =>
    [competitor_domain, keyword, search_volume, keyword_difficulty, competitor_rank, competitor_url, provider_cost_usd]), [
    ['recipes.example', 'meal plan template', 1900, 22, 3, 'https://recipes.example/template', 0.024],
    // What the provider did not say stays empty, never zero.
    ['plans.example', 'weekly plan', '', '', '', '', 0.024],
  ]);

  const source = (url) => ({ domain: new URL(url).hostname, url, title: 'Plans' });
  const questions = readFamily([envelope('dataforseo', 'competitor-questions', '2026-09-21', [{
    request: { body: { target: [{ domain: 'recipes.example', search_filter: 'include' }, { domain: 'meadow.example', search_filter: 'exclude' }] } },
    response: answer([
      { platform: 'google', question: 'how many meals in a weekly plan', ai_search_volume: 480, last_response_at: '2026-09-02 00:00:00 +00:00',
        sources: [source('https://notrecipes.example/plans'), source('https://www.recipes.example/weekly')] },
      { platform: 'chat_gpt', question: 'soup or stew', ai_search_volume: 40, sources: null },
    ], 0.102),
  }])]);
  assert.deepEqual(questions.map(({ competitor_domain, question, ai_platform, ai_search_volume, competitor_url }) =>
    [competitor_domain, question, ai_platform, ai_search_volume, competitor_url]), [
    ['recipes.example', 'how many meals in a weekly plan', 'google', 480, 'https://www.recipes.example/weekly'],
    ['recipes.example', 'soup or stew', 'chat_gpt', 40, ''],
  ]);
});

test('an AI Mode answer says whether it links to the site, with which page, and to which other sites', () => {
  const search = (keyword, result, task = {}) => ({
    request: { path: '/serp/google/ai_mode/live/advanced', attempts: 1, body: { keyword, device: 'desktop' } },
    response: { cost: 0.004, tasks: [{ status_code: 20000, status_message: 'Ok.', result: result && [{ keyword, item_types: ['ai_overview'], ...result }], ...task }] },
  });
  const link = (url, type = 'ai_overview_reference') => ({ type, url, domain: new URL(url).hostname, title: 'A page' });
  const answer = (fields) => ({ items: [{ type: 'ai_overview', markdown: 'An answer.', ...fields }] });
  const read = (...pages) => readFamily([envelope('dataforseo', 'ai-mode', '2026-12-28', pages, { propertyRef: 'meadow.example' })]);
  const facts = (row) => [row.answer_given, row.site_cited, row.cited_url, row.cited_pages, row.other_domains, row.unresolved_links, row.google_links];

  const [cited] = read(search('meal plan', answer({
    references: [link('https://recipes.example/weekly#:~:text=plan'), link('https://www.meadow.example/plan'), link('https://notmeadow.example/')],
    items: [
      { type: 'ai_overview_element', text: 'Eat well.', links: [link('https://www.recipes.example/weekly', 'link_element'), link('https://help.meadow.example/start', 'link_element')],
        references: [link('https://recipes.example/weekly')] },
      { type: 'ai_overview_expanded_element', components: [{ type: 'ai_overview_expanded_component', links: null, references: [link('https://plans.example/a')] }] },
      { type: 'ai_overview_video_element', url: 'https://videos.example/watch', domain: 'videos.example' },
      // Google's own shopping page, a product offer and an advert are not sites the answer cites.
      { type: 'ai_overview_element', links: [link('https://www.google.com/search?ibp=oshop', 'link_element')] },
      { type: 'ai_overview_shopping', items: [{ type: 'ai_overview_shopping_element', url: 'https://shop.example/pan', domain: 'shop.example' }] },
      { type: 'ai_overview_paid', items: [{ type: 'ai_overview_paid_element', url: 'https://advert.example/', domain: 'advert.example' }] },
    ],
  })));
  assert.deepEqual(facts(cited), [true, true, 'https://www.meadow.example/plan', 2, 'recipes.example|notmeadow.example|plans.example|videos.example', 0, 1]);
  assert.deepEqual([cited.query, cited.device, cited.provider_cost_usd, cited.provider_status, cited.report_date], ['meal plan', 'desktop', 0.004, '', '2026-12-28']);

  // A redirect that stays unresolved names no page: counted, never a competitor, and the site may be behind it.
  const redirect = link('https://www.google.com/goto?url=CAES');
  assert.deepEqual(read(search('a', answer({ references: [redirect, redirect, link('https://recipes.example/')] })),
    search('b', answer({ references: [redirect, link('https://meadow.example/plan')] })),
    search('c', answer({ references: [link('https://recipes.example/')] })),
    // The answer has no link at all, or the search has no answer.
    search('d', answer({ references: null })),
    search('e', { item_types: [], items: null }),
    search('empty', null, { result_count: 0, result: [] })).map(facts), [
    [true, '', '', 0, 'recipes.example', 1, 0],
    [true, true, 'https://meadow.example/plan', 1, '', 1, 0],
    [true, false, '', 0, 'recipes.example', 0, 0],
    [true, false, '', 0, '', 0, 0],
    [false, '', '', 0, '', 0, 0],
    [false, '', '', 0, '', 0, 0],
  ]);

  // A failed search, or an answer that arrived without its text, is unknown and never "not cited".
  const unread = read(search('f', null, { status_code: 40501, status_message: 'Invalid Field.' }),
    search('g', null, { status_code: 40102, status_message: 'No Search Results.' }), search('h', null),
    search('contradiction', null, { result_count: 1, result: [] }), search('i', { items: null }), { request: { body: { keyword: 'j', device: 'desktop' } }, response: null });
  assert.deepEqual(unread.map((row) => [row.query, row.answer_given, row.site_cited, row.provider_status]), [
    ['f', '', '', 'Invalid Field.'], ['g', '', '', 'No Search Results.'], ['h', '', '', 'Provider returned no result.'],
    ['contradiction', '', '', 'Provider returned no result.'],
    ['i', '', '', ''], ['j', '', '', 'No answer arrived.'],
  ]);
});

test('the rules keep what they are given: a report day delivered twice is the reader’s to drop', () => {
  // The downloads layout holds one file per report day, so a re-delivery
  // replaces the file. A reader that can see both copies must keep one itself:
  // where rows add, the rules would count the day twice.
  const day = gscQuery('2026-09-20', [{ keys: ['meal plan'], clicks: 4, impressions: 90 }]);
  assert.equal(readFamily([day, day]).length, 2);
  // Where a family resolves days, the copy read last is the one kept.
  const first = posthogDaily('2026-09-21', [{ date: '2026-09-21', pageviews: 900, people: 300, sessions: 400 }]);
  const corrected = posthogDaily('2026-09-21', [{ date: '2026-09-21', pageviews: 950, people: 300, sessions: 400 }]);
  assert.deepEqual(readFamily([first, corrected]).map((row) => row.pageviews), [950]);
  assert.deepEqual(readFamily([corrected, first]).map((row) => row.pageviews), [900]);
});

test('a revision of a day is resolved to the newest report, and history it does not reach survives', () => {
  const july = bingAiOverview('2026-07-12', [
    { date: '2026-07-10', citations: 9000, citedPages: 40 },
    { date: '2026-07-11', citations: 9100, citedPages: 41 },
  ]);
  const august = bingAiOverview('2026-08-04', [
    { date: '2026-07-11', citations: 9250, citedPages: 43 },
    // One day twice in one export: the later row is kept.
    { date: '2026-08-03', citations: 1, citedPages: 1 },
    { date: '2026-08-03', citations: 11000, citedPages: 52 },
  ]);
  // Read out of order on purpose: the report date decides, not the reading order.
  const days = readFamily([august, july]);
  assert.deepEqual(days.map((row) => [row.provider_date, row.citations, row.report_date]), [
    ['2026-07-10', 9000, '2026-07-12'],
    ['2026-07-11', 9250, '2026-08-04'],
    ['2026-08-03', 11000, '2026-08-04'],
  ]);

  // PostHog re-sends its trailing window: the newest archive's day wins, and a
  // row it dated nothing is placed on no day.
  const earlier = posthogDaily('2026-09-20', [{ date: '2026-09-19', pageviews: 900, people: 1, sessions: 1 }]);
  const later = posthogDaily('2026-09-21', [
    { date: '2026-09-19', pageviews: 905, people: 1, sessions: 1 },
    { date: '', pageviews: 7, people: 1, sessions: 1 },
  ]);
  assert.deepEqual(readFamily([earlier, later]).map((row) => [row.date, row.pageviews]), [['2026-09-19', 905]]);

  // Bing's crawl series: every collection kept in its own family, one row per
  // measured day in the derived index coverage.
  const legacy = (day) => `/Date(${Date.parse(`${day}T00:00:00.000Z`)})/`;
  const stats = readFamily([
    bingCrawlStats('2026-09-20', [{ Date: legacy('2026-09-18'), InIndex: 2600 }, { Date: null, InIndex: 1 }]),
    bingCrawlStats('2026-09-21', [{ Date: legacy('2026-09-18'), InIndex: 2622 }, { Date: legacy('2026-09-19'), InIndex: 2641 }]),
  ]);
  assert.equal(stats.length, 4);
  const coverage = indexCoverageRows(new Map([['bing-webmaster-crawl-stats', stats]]));
  assert.deepEqual(coverage.map((row) => [row.provider_date, row.pages_in_index]), [['2026-09-18', 2622], ['2026-09-19', 2641]]);
});

test('a GA4 attribution day stays provisional until a collection two days after it confirmed it', () => {
  const day = ga4Channels('2026-09-19', '2026-09-20T12:15:00.000Z');
  assert.equal(read(day)[0].provisional, 1);
  // The manifest's unchanged re-collection at D+2 settles it.
  const confirmations = manifestConfirmations({
    objects: [{ integration: 'ga4', report: 'traffic-acquisition', reportDate: '2026-09-19', finishedAt: '2026-09-21T12:16:02.000Z' }],
  });
  assert.equal(read(day, confirmations)[0].provisional, 0);
  // Neither date readable: unknown, never a guess. No manifest is not an error.
  assert.equal(read(ga4Channels('latest', 'not recorded'))[0].provisional, '');
  assert.deepEqual(manifestConfirmations(null), new Map());
  // Other GA4 families carry no such column.
  assert.equal('provisional' in read({ ...day, report: 'pages-screens' })[0], false);
});

test('missing and truncated reads stay unknown rather than becoming zero', () => {
  // No pages, or a page with no answer: no rows, not a row of zeros.
  assert.deepEqual(read(envelope('gsc', 'country', '2026-09-20', undefined)), []);
  assert.deepEqual(read(envelope('gsc', 'country', '2026-09-20', [{ request: { dimensions: ['country'] }, response: {} }])), []);
  // A billed SERP call the provider could not answer is still one row, all unknown.
  const [unanswered] = read(envelope('dataforseo', 'serp-panel', '2026-09-14', [{
    request: { attempts: 3, body: { keyword: 'meal plan', depth: 20 } },
    response: { cost: 0.004, tasks: [{ status_message: 'Invalid Field: keyword.', result: null }] },
  }], { propertyRef: 'meadow.example' }));
  assert.deepEqual(
    [unanswered.best_rank, unanswered.aio_present, unanswered.aio_cites_us, unanswered.provider_status],
    ['', '', '', 'Invalid Field: keyword.'],
  );
  // A read cut at the provider's limit says so on every row, whichever place said it.
  assert.equal(read(gscQuery('2026-09-20', [{ keys: ['a'] }, { keys: ['b'] }], { providerTruncated: true }))
    .every((row) => row.provider_truncated === true), true);
  assert.equal(read(posthogDaily('2026-09-21', [{ date: '2026-09-21' }], { truncated: true }))[0].provider_truncated, true);
  // A value the provider did not send is empty.
  const [row] = read(posthogDaily('2026-09-21', [{ date: '2026-09-21', pageviews: null }]));
  assert.deepEqual([row.pageviews, row.people], ['', '']);
});

test('time zones: a Bing date is read as its UTC day, a collection time as the date it was written with', () => {
  const [crossing, legacy] = read(bingCrawlStats('2026-09-19', [
    { Date: '2026-09-17T20:00:00-07:00', InIndex: 1 },
    { Date: `/Date(${Date.parse('2026-09-17T00:00:00.000Z')}-0700)/`, InIndex: 1 },
  ]));
  assert.equal(crossing.provider_date, '2026-09-18');
  assert.equal(legacy.provider_date, '2026-09-17');
  // 2026-09-21T01:30+09:00 is 09-20 in UTC, but the settle check counts the
  // date the timestamp was written with: two days after 09-19, so settled.
  assert.equal(read(ga4Channels('2026-09-19', '2026-09-21T01:30:00+09:00'))[0].provisional, 0);
  // PostHog's window is in its project's own zone, carried as it came.
  const [daily] = read(posthogDaily('2026-09-21', [{ date: '2026-09-21' }]));
  assert.deepEqual([daily.project_time_zone, daily.window_end], ['America/Los_Angeles', '2026-09-21']);
});

test('ordering is deterministic: report date first, then the order the rows were read', () => {
  const rows = [
    { report_date: '2026-09-21', order: 1 },
    { report_date: '2026-09-20', order: 2 },
    { report_date: '2026-09-21', order: 3 },
    { report_date: '2026-09-20', order: 4 },
  ];
  assert.deepEqual(resolveFamily('gsc-query', rows.map((row) => ({ ...row }))).map((row) => row.order), [2, 4, 1, 3]);
  // The same archives read twice read the same.
  const archives = fixtureArchives().map(([, archive]) => archive).filter((archive) => archive.asset === FIXTURE_ASSET);
  const once = archives.map((archive) => read(archive));
  assert.deepEqual(archives.map((archive) => read(archive)), once);
});

/** The fixture's archives in reading order, each checked and keyed. */
function fixtureReadings() {
  const confirmations = manifestConfirmations(fixtureManifest());
  return fixtureArchives()
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([source, value]) => {
      const archive = parseArchive(JSON.stringify(value), { asset: FIXTURE_ASSET, source });
      return { family: archiveFamily(archive), archive, rows: archiveRows(archive, confirmations) };
    });
}

test('a family that does not resolve across report days reads the same one report day at a time', () => {
  // What lets a writer rewrite one period of a family without the rest: each
  // report day resolved alone, report days in compareReportDates order, is the
  // whole family resolved. A family whose revisions reach across report days
  // must be resolved whole, and says so.
  const byFamily = new Map();
  for (const reading of fixtureReadings()) {
    byFamily.set(reading.family, [...(byFamily.get(reading.family) ?? []), reading]);
  }
  const acrossDays = [];
  for (const [family, readings] of byFamily) {
    const whole = resolveFamily(family, readings.flatMap((reading) => reading.rows.map((row) => ({ ...row }))));
    const days = new Map();
    for (const reading of readings) {
      const day = reading.archive.reportDate;
      days.set(day, [...(days.get(day) ?? []), ...reading.rows.map((row) => ({ ...row }))]);
    }
    const dayByDay = [...days.keys()]
      .sort(compareReportDates)
      .flatMap((day) => resolveFamily(family, days.get(day)));
    // Every row of an archive carries its report date.
    for (const reading of readings) {
      assert.equal(reading.rows.every((row) => row.report_date === reading.archive.reportDate), true, family);
    }
    if (resolvesAcrossReportDays(family)) {
      acrossDays.push(family);
      assert.notDeepEqual(dayByDay, whole, `${family} resolves across report days, so one day at a time differs`);
    } else {
      assert.deepEqual(dayByDay, whole, family);
    }
  }
  assert.deepEqual(acrossDays.sort(), ['bing-webmaster-ai-overview', 'posthog-web-daily']);
});

test('index coverage reads only its sources, each row from exactly one of them', () => {
  const families = new Map();
  for (const reading of fixtureReadings()) {
    families.set(reading.family, [...(families.get(reading.family) ?? []), ...reading.rows]);
  }
  for (const [family, rows] of families) families.set(family, resolveFamily(family, rows));
  const all = indexCoverageRows(families);
  assert.ok(all.length > 0);
  // Only the named sources are read…
  assert.deepEqual(indexCoverageRows(new Map(INDEX_COVERAGE_SOURCES.map((family) => [family, families.get(family)]))), all);
  // …and the rows are each source's own, in the order the sources are named.
  assert.deepEqual(
    INDEX_COVERAGE_SOURCES.flatMap((family) => indexCoverageRows(new Map([[family, families.get(family)]]))),
    all,
  );
});

test('a report day is one (integration, report, report date), for an archive and a manifest row alike', () => {
  const archive = { integration: 'gsc', report: 'query', reportDate: '2026-09-20', pages: [] };
  const row = { integration: 'gsc', report: 'query', reportDate: '2026-09-20', finishedAt: '2026-09-21T00:00:00.000Z' };
  assert.equal(reportDayKey(archive), reportDayKey(row));
  assert.notEqual(reportDayKey(archive), reportDayKey({ ...row, report: 'page' }));
  assert.equal(manifestConfirmations({ objects: [row] }).get(reportDayKey(archive)), row.finishedAt);
});

test('an archive the rules cannot read is refused by name', () => {
  const good = gscQuery('2026-09-20', []);
  const refusal = (value, source = 'raw/gsc/query/2026-09-20.json') => () =>
    parseArchive(typeof value === 'string' ? value : JSON.stringify(value), { asset: 'meadow.example', source });
  assert.throws(refusal({ ...good, asset: 'northwind.example' }), { message: 'Unsupported or wrong-asset signal archive: raw/gsc/query/2026-09-20.json' });
  assert.throws(refusal({ ...good, schemaVersion: 2 }), /Unsupported or wrong-asset/);
  assert.throws(refusal([good]), /Unsupported or wrong-asset/);
  assert.throws(refusal({ ...good, integration: 'matomo' }), { message: 'Malformed signal archive: raw/gsc/query/2026-09-20.json' });
  assert.throws(refusal({ ...good, report: 7 }), /Malformed signal archive/);
  assert.throws(refusal(JSON.stringify(good).slice(0, 40)), SyntaxError);
  // The GA4 settle rule cannot be skipped by forgetting the manifest.
  assert.throws(() => archiveRows(good, undefined), TypeError);
});

test('later Bing collections preserve old provider dates without a merge or summed snapshot', () => {
  const raw = { Date: '/Date(1788307200000)/', Query: 'meal plan', Impressions: 500, Clicks: 10, AvgImpressionPosition: 9 };
  const archives = ['2026-09-20', '2026-09-21', '2026-09-22'].map((day) => envelope(
    'bing-webmaster', 'queries', day,
    [{ request: { method: 'GetQueryStats', siteUrl: 'https://meadow.example/' }, response: { d: [raw] } }],
  ));
  const rows = readFamily(archives);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((row) => row.provider_date), ['2026-09-02', '2026-09-02', '2026-09-02']);
  assert.deepEqual(rows.map((row) => row.report_date), archives.map((archive) => archive.reportDate));
  assert.deepEqual(rows.map((row) => row.collected_at), archives.map((archive) => archive.collectedAt));
  const snapshot = buildExecutiveSnapshot({ asset: 'meadow.example',
    families: new Map([['bing-webmaster-queries', rows]]), archives });
  assert.equal(snapshot.items.find((item) => item.key === 'bing-search-opportunity').primary.value, '500');
  const assessment = comparablePeriodStability(archives.map(archiveComparisonEvidence));
  assert.deepEqual(assessment.comparisons.map((period) => period.state), ['repeated', 'repeated']);
});

function stabilityArchive(day, over = {}) {
  return envelope('bing-webmaster', 'queries', day, [{
    request: { method: 'GetQueryStats', siteUrl: 'https://meadow.example/' },
    response: { request_id: day, elapsed: 123, d: [
      { Date: '2026-09-01', Query: 'soup', Impressions: 300, Clicks: 4 },
      { Date: '2026-09-01', Query: 'salad', Impressions: 200, Clicks: 6 },
    ] },
  }], over);
}

function compareRaw(first, second) {
  return comparablePeriodStability([first, second].map(archiveComparisonEvidence)).comparisons[0].state;
}

test('stability ignores volatile envelopes and ordering but compares full normalized row multisets', () => {
  const first = stabilityArchive('2026-09-20');
  const later = stabilityArchive('2026-09-21', { collectedAt: '2026-09-22T11:00:00Z', cost: 7 });
  later.pages[0].request.attempts = 3;
  later.pages[0].response.d.reverse();
  later.pages[0].response.d[0].__type = 'volatile-provider-type';
  assert.equal(compareRaw(first, later), 'repeated');
  later.pages[0].response.d[0].Clicks = 5;
  later.pages[0].response.d[1].Clicks = 5;
  assert.equal(compareRaw(first, later), 'changed', 'equal totals do not imply equal query results');
  later.pages[0].response.d = [...first.pages[0].response.d, first.pages[0].response.d[0]];
  assert.equal(compareRaw(first, later), 'changed', 'duplicate rows remain evidence');
});

test('stability compares only the same known resource, window, query, market and device', () => {
  const first = stabilityArchive('2026-09-20');
  for (const [key, value] of Object.entries({ siteUrl: 'https://other.example/', query: 'soup', market: 'en-US', device: 'mobile', window: { start: '2026-09-01', end: '2026-09-02' } })) {
    const later = stabilityArchive('2026-09-21');
    later.pages[0].request[key] = value;
    assert.equal(compareRaw(first, later), 'noncomparable', key);
  }
  const later = stabilityArchive('2026-09-21');
  later.pages[0].response.d[0].Date = '2026-09-02';
  assert.equal(compareRaw(first, later), 'noncomparable', 'provider reporting dates changed');
  for (const providerTruncated of [true, undefined]) {
    assert.equal(compareRaw(first, stabilityArchive('2026-09-21', { providerTruncated })), 'noncomparable');
  }
  const missing = stabilityArchive('2026-09-21');
  delete missing.pages[0].request.siteUrl;
  assert.equal(compareRaw(first, missing), 'unknown');
  const undated = stabilityArchive('2026-09-21');
  for (const row of undated.pages[0].response.d) delete row.Date;
  assert.equal(compareRaw(first, undated), 'unknown');
});

test('stability bounds comparisons and excludes same-report-date replacements', () => {
  const readings = Array.from({ length: 9 }, (_, i) => archiveComparisonEvidence(stabilityArchive(`2026-09-${20 + i}`)));
  readings.push(readings.at(-1));
  const assessment = comparablePeriodStability(readings);
  assert.equal(assessment.latest.reportDate, '2026-09-28');
  assert.deepEqual(assessment.comparisons.map((row) => row.reportDate), ['2026-09-27', '2026-09-26', '2026-09-25']);
});


test('unsupported or empty normalized responses cannot establish repetition', () => {
  const archives = ['2026-09-20', '2026-09-21'].map((day) => envelope('dataforseo', 'unsupported-report', day,
    [{ request: { body: { target: 'meadow.example', date_from: '2026-09-01', date_to: '2026-09-02' } },
      response: { tasks: [{ result: [{ unrelated: day }] }] } }]));
  assert.equal(compareRaw(...archives), 'unknown');
});

test('a GA4 visitor report reads as its largest rows and one row for the rest, which add up to the day', () => {
  const dimensions = ['landingPage', 'screenResolution'];
  const rows = readFamily([
    ga4Visitors('visitor-landings', '2026-09-18', dimensions, [[['/', '1366x1366'], [90, 2]], [['/soup', '(not set)'], [40, 30]]], { rows: 7, metrics: [11, 5] }, '2026-09-20T12:15:00.000Z'),
    ga4Visitors('visitor-landings', '2026-09-19', dimensions, [[['/', '390x844'], [3, 3]]], { rows: 0, metrics: [0, 0] }, '2026-09-20T12:15:00.000Z'),
  ]);
  assert.deepEqual(rows.map((row) => [row.report_date, row.row_grain, row.combinations, row.landingPage, row.screenResolution, row.sessions, row.engagedSessions, row.provisional]), [
    ['2026-09-18', 'detail', 1, '/', '1366x1366', '90', '2', 0],
    ['2026-09-18', 'detail', 1, '/soup', '(not set)', '40', '30', 0],
    ['2026-09-18', 'remainder', 7, '(remaining rows)', '(remaining rows)', '11', '5', 0],
    ['2026-09-19', 'detail', 1, '/', '390x844', '3', '3', 1],
  ]);
  // A family that keeps every row has neither column.
  assert.ok(!('row_grain' in read(ga4Channels('2026-09-18', '2026-09-20T12:15:00.000Z'))[0]));
});

test('a tracked search from the provider queue reads as a live one, at the price that was paid', () => {
  const items = [
    { type: 'ai_overview', rank_absolute: 1, references: [{ domain: 'meadow.example', url: 'https://meadow.example/planner' }] },
    { type: 'organic', rank_group: 1, rank_absolute: 2, domain: 'other.example', url: 'https://other.example/' },
    { type: 'organic', rank_group: 2, rank_absolute: 3, domain: 'meadow.example', url: 'https://meadow.example/planner' },
  ];
  const panel = (day, request, cost, rank = 2) => envelope('dataforseo', 'serp-panel', day, ['mobile', 'desktop'].map((device, index) => ({
    request: { attempts: 1, label: 'planning', body: { keyword: 'meal plan', device, depth: 20 }, ...request(index) },
    response: { status_code: 20000, cost, tasks: [{ status_code: 20000, result: [{ keyword: 'meal plan',
      items: items.map((item) => (item.rank_group === 2 ? { ...item, rank_group: rank } : item)) }] }] },
  })), { propertyRef: 'meadow.example' });
  const live = (day, rank) => panel(day, () => ({ path: DATAFORSEO_REPORT_PATHS.panel }), 0.008, rank);
  const queued = (day, rank) => panel(day, (index) => ({ path: DATAFORSEO_QUEUE_PATHS.handIn, taskId: `${day}-${index}`, costUsd: 0.0024 }), 0, rank);
  const [row] = read(live('2026-09-14'));
  assert.deepEqual([row.best_rank, row.aio_present, row.aio_cites_us], [2, true, true]);
  assert.deepEqual(read(queued('2026-09-14')), read(live('2026-09-14')).map((item) => ({ ...item, provider_cost_usd: 0.0024 })));
  // Neither a new task each week nor the change from live searches makes two weeks incomparable.
  for (const earlier of [live, queued]) {
    assert.equal(compareRaw(queued('2026-09-21'), earlier('2026-09-14')), 'repeated');
    assert.equal(compareRaw(queued('2026-09-21', 5), earlier('2026-09-14')), 'changed');
  }
});
