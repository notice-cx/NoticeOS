import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { DuckDBInstance } from '@duckdb/node-api';

const workerRequire = createRequire(new URL('../workers/ingest/package.json', import.meta.url));
const { build } = createRequire(workerRequire.resolve('wrangler/package.json'))('esbuild');

// Translate function names and dialect differences only: the production
// aggregation, joins, grouping and session eligibility execute unchanged
// against fixtures.
// This checks arithmetic semantics, not acceptance by PostHog's HogQL parser.
function duckSql(sql) {
  return sql.replace(/\bPREWHERE\b/g, 'WHERE')
    .replace(/\bproperties\.\$/g, 'properties.')
    .replace(/\bmatch\(/g, 'regexp_matches(')
    .replace(/\bextract\(/g, 'firstGroup(')
    .replace(/\bquantileExact\(0\.75\)\(/g, 'quantileExact75(')
    .replace(/\bJSONExtract(?:Raw|String)\(properties, '\$web_vitals_INP_event', 'attribution', '(\w+)'\)/g, 'properties.attribution.$1');
}

const EVENT_PROPERTIES = ['sample_weight', 'session_id', 'pathname', 'device_type', 'os', 'web_vitals_LCP_value', 'web_vitals_INP_value', 'web_vitals_CLS_value', 'web_vitals_FCP_value'];
const INP_ATTRIBUTION = ['interactionTarget', 'interactionType', 'inputDelay', 'processingDuration', 'presentationDelay'];

const literal = (value) => value === null || value === undefined ? 'NULL' : `'${String(value).replaceAll("'", "''")}'`;
const numeric = (row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, typeof value === 'bigint' ? Number(value) : value]));

/** Runs `check` with a reader of one day's rows from the production query of a
 * family, over `fixtures` stored as that day's PostHog events. */
async function withEvents(fixtures, check) {
  const dir = await mkdtemp(path.join(tmpdir(), 'posthog-weighting-'));
  let instance;
  let connection;
  try {
    const outfile = path.join(dir, 'queries.mjs');
    await build({ entryPoints: [fileURLToPath(new URL('../workers/ingest/src/posthog-queries.ts', import.meta.url))], outfile, bundle: true, platform: 'node', format: 'esm', logLevel: 'silent' });
    const { posthogQuery } = await import(pathToFileURL(outfile).href);
    instance = await DuckDBInstance.create(':memory:');
    connection = await instance.connect();
    for (const sql of [
      'CREATE MACRO toString(x) AS CAST(x AS VARCHAR)',
      'CREATE MACRO toDate(x) AS CAST(x AS DATE)',
      'CREATE MACRO toDateTime(x) AS CAST(x AS TIMESTAMP)',
      'CREATE MACRO toFloatOrZero(x) AS coalesce(try_cast(x AS DOUBLE), 0)',
      'CREATE MACRO uniq(x) AS count(DISTINCT x)',
      // With no matching event ClickHouse answers NULL for sumIf over a nullable
      // column and 0 for countIf; DuckDB's own countIf answers NULL when every
      // condition is NULL.
      'CREATE MACRO sumIf(x, matched) AS sum(x) FILTER (WHERE matched)',
      'CREATE MACRO countIf(matched) AS count(*) FILTER (WHERE matched)',
      'CREATE MACRO splitByChar(separator, x) AS string_split(x, separator)',
      'CREATE MACRO firstGroup(x, pattern) AS regexp_extract(x, pattern, 1)',
      'CREATE MACRO toFloat(x) AS try_cast(x AS DOUBLE)',
      // The mergeable form of uniq: the distinct values themselves, then the
      // number of distinct values across the merged groups.
      'CREATE MACRO uniqState(x) AS list(DISTINCT x)',
      'CREATE MACRO uniqMerge(states) AS len(list_distinct(flatten(list(states))))',
      // ClickHouse's exact quantile is the value at position level × count.
      'CREATE MACRO quantileExact75(x) AS list_sort(list(x) FILTER (WHERE x IS NOT NULL))[CAST(floor(0.75 * count(x)) AS INTEGER) + 1]',
      `CREATE TABLE events (timestamp TIMESTAMP, event VARCHAR, person_id VARCHAR, elements_chain VARCHAR, properties STRUCT(${EVENT_PROPERTIES.map((name) => `${name} VARCHAR`).join(', ')}, attribution STRUCT(${INP_ATTRIBUTION.map((name) => `${name} VARCHAR`).join(', ')})))`,
    ]) await connection.run(sql);
    for (const { event, person, session, weight, date = '2026-01-01', path: pathname, device, os, element, vitals = {}, attribution = {} } of fixtures) {
      const values = { sample_weight: weight, session_id: session, pathname, device_type: device, os, web_vitals_LCP_value: vitals.lcp, web_vitals_INP_value: vitals.inp, web_vitals_CLS_value: vitals.cls, web_vitals_FCP_value: vitals.fcp };
      const properties = EVENT_PROPERTIES.map((name) => `'${name}': ${literal(values[name])}`).join(', ');
      const interaction = INP_ATTRIBUTION.map((name) => `'${name}': ${literal(attribution[name])}`).join(', ');
      await connection.run(`INSERT INTO events VALUES (${literal(`${date} 12:00:00`)}, ${literal(event)}, ${literal(person)}, ${literal(element)}, {${properties}, 'attribution': {${interaction}}})`);
    }
    await check(async (family) => (await connection.runAndReadAll(duckSql(posthogQuery(family, { start: '2026-01-01', end: '2026-01-01' }).text))).getRowObjectsJS().map(numeric));
  } finally {
    connection?.closeSync();
    instance?.closeSync();
    await rm(dir, { recursive: true, force: true });
  }
}

test('generated PostHog queries weight additive totals and deduplicate eligible pageview sessions', async () => {
  const fixtures = [
    // Repeated sampled pageviews count individually, but their session once.
    ['$pageview', 'sampled', 'sampled', 5],
    ['$pageview', 'sampled', 'sampled', 5],
    // A fully collected non-pageview must not reduce pageview inclusion weight.
    ['login', 'sampled', 'sampled', 1],
    ['$pageview', 'mixed', 'mixed', 5],
    ['$pageview', 'mixed', 'mixed', 1],
    ['$pageview', 'missing', 'missing', undefined],
    // Missing and empty session IDs remain excluded from session totals.
    ['$pageview', 'no-id', null, 5],
    ['$pageview', 'empty-id', '', 1],
    // Fully collected events without a pageview do not establish eligibility.
    ['login', 'login-only', 'login-only', 1],
    ...[0, -5, 1.5, 'bad', 1000000, '05'].map((weight, index) => ['$pageview', `invalid-${index}`, `invalid-${index}`, weight]),
    ['$pageview', 'outside', 'outside', 5, '2026-01-02'],
  ].map(([event, person, session, weight, date]) => ({ event, person, session, weight, date }));
  await withEvents(fixtures, async (query) => {
    assert.deepEqual(await query('web-daily'), [{
      date: '2026-01-01', pageviews: 13, people: 11, sessions: 9,
      estimated_pageviews: 29, sampled_events: 4, estimated_sessions: 13,
    }]);
    assert.deepEqual(await query('events'), [
      { event: '$pageview', count: 13, people: 11, first_seen: '2026-01-01', last_seen: '2026-01-01', estimated_count: 29, sampled_events: 4 },
      { event: 'login', count: 2, people: 2, first_seen: '2026-01-01', last_seen: '2026-01-01', estimated_count: 2, sampled_events: 0 },
    ]);
  });
});

test('the rage-click query counts a device with no clicks as zero, never null', async () => {
  const click = { event: '$rageclick', path: '/calculator', element: 'button.next:text="Next"attr__id="next";form' };
  await withEvents([
    { ...click, person: 'sampled', device: 'Mobile', weight: 5 },
    { ...click, person: 'full', device: 'Mobile' },
    // An event that names no device belongs to none of the three.
    { ...click, person: 'unnamed', element: 'label:text="Age"', weight: 3 },
    { event: '$pageview', person: 'sampled', path: '/calculator', device: 'Mobile' },
  ], async (query) => {
    const shared = { path: '/calculator', desktop_clicks: 0, tablet_clicks: 0, page_people: 1, estimated_desktop_clicks: 0, estimated_tablet_clicks: 0, sampled_events: 1 };
    assert.deepEqual(await query('rageclicks'), [
      { ...shared, tag: 'button', text: 'Next', attr: 'next', clicks: 2, people: 2, mobile_clicks: 2, estimated_clicks: 6, estimated_mobile_clicks: 6 },
      { ...shared, tag: 'label', text: 'Age', attr: null, clicks: 1, people: 1, mobile_clicks: 0, estimated_clicks: 3, estimated_mobile_clicks: 0 },
    ]);
  });
});

test('a person seen in two sessions of a day counts once, and an uncounted session keeps its pageviews', async () => {
  await withEvents([
    { event: '$pageview', person: 'returning', session: 'morning', weight: 5 },
    { event: '$pageview', person: 'returning', session: 'evening' },
    { event: '$pageview', person: 'returning', session: null, weight: 3 },
    // Two people can share one session, as when a visitor signs in.
    { event: '$pageview', person: 'signed-in', session: 'evening', weight: 2 },
  ], async (query) => {
    assert.deepEqual(await query('web-daily'), [{
      date: '2026-01-01', pageviews: 4, people: 2, sessions: 2,
      estimated_pageviews: 11, sampled_events: 3, estimated_sessions: 6,
    }]);
  });
});

test('page speed keeps the twenty busiest pages, ranked by every measurement on the page', async () => {
  const reading = { event: '$web_vitals', person: 'visitor', device: 'Mobile', os: 'iOS' };
  const repeat = (count, event) => Array.from({ length: count }, () => event);
  const slow = { interactionTarget: 'button.next', interactionType: 'pointer', inputDelay: 10, processingDuration: 200, presentationDelay: 30 };
  await withEvents([
    // The busiest page: four readings of one device with an INP value on three,
    // and one of another device.
    ...[100, 400, 200].map((inp) => ({ ...reading, path: '/busy', vitals: { inp, lcp: inp * 10 }, attribution: slow })),
    { ...reading, path: '/busy', vitals: { lcp: 9000 } },
    { ...reading, path: '/busy', device: 'Desktop', vitals: { cls: 0.1 } },
    // Eighteen pages with three events each fill places two to nineteen.
    ...Array.from({ length: 18 }, (_, index) => repeat(3, { ...reading, path: `/page-${String(index).padStart(2, '0')}`, vitals: { fcp: 1000 } })).flat(),
    // Events that name no page hold place twenty and are left out of the report.
    ...repeat(2, { ...reading, path: null, vitals: { inp: 900 }, attribution: slow }),
    // Place twenty-one, though it has the slowest interaction.
    { ...reading, path: '/quiet', vitals: { inp: 5000 }, attribution: slow },
    // Another event on a page is not a measurement of it.
    ...repeat(9, { event: '$pageview', person: 'visitor', path: '/quiet' }),
  ], async (query) => {
    const speed = await query('web-vitals');
    assert.equal(new Set(speed.map((row) => row.path)).size, 19);
    assert.ok(speed.every((row) => row.path !== null && row.path !== '/quiet'));
    assert.deepEqual(speed.filter((row) => row.path === '/busy'), [
      { path: '/busy', device: 'Mobile', os: 'iOS', lcp_p75: 9000, inp_p75: 400, cls_p75: null, fcp_p75: null, measurements: 4 },
      { path: '/busy', device: 'Desktop', os: 'iOS', lcp_p75: null, inp_p75: null, cls_p75: 0.1, fcp_p75: null, measurements: 1 },
    ]);
    assert.deepEqual(await query('inp-targets'), [{
      path: '/busy', device: 'Mobile', os: 'iOS', target: 'button.next', interaction_type: 'pointer', measurements: 3,
      inp_p75: 400, input_delay_p75: 10, processing_p75: 200, presentation_delay_p75: 30,
    }]);
  });
});
