/** The bounded first read for a weekly search review. Every input belongs to
 * one published version. Daily totals, top rows and revisions stay separate. */
import { PanelReadError, type PanelRef, type PanelTableInfo, type createPanelStore } from './panel-store.mts';
import { PanelQueryError, queryPanel } from './panel-query.mts';
import { searchTopics } from '../packages/contract/src/search-competitors.mts';

const DAY = 86_400_000;
const DAYS = 7;
const WEEKS = 4;
const MOVEMENTS = 5;
const LONG_MOVEMENTS = 10;
const ABSENT = 10;
const SERP_ROWS = 200;
const COMPETITOR_ROWS = 20;
const QUESTION_ROWS = 100;
const TABLES_PER_QUERY = 2;
const BING_REPORTS = ['bing_webmaster_pages', 'bing_webmaster_queries', 'bing_webmaster_ai_overview',
  'bing_webmaster_ai_pages', 'bing_webmaster_ai_queries', 'bing_webmaster_ai_topics', 'bing_webmaster_ai_opportunity_queries'] as const;

type Json = Record<string, unknown>;
type Store = ReturnType<typeof createPanelStore>;
type Day = { day: string; provisional?: boolean | null; truncated?: boolean | null; [key: string]: unknown };
type Daily = { reportDate?: string; measuredThrough?: string; days: Day[]; };
type Movement = { subject: string; priorClicks: number; currentClicks: number };
type Absent = { subject: string; priorClicks: number };
type Longer = { movements: Movement[] | null; absent: Absent[] | null; absentTotal: number };
type Detail = Daily & { movements: Movement[] | null; fourWeeks?: Longer };
type Weekly = { reportDate: string | null; measuredThrough: string | null; weeks: Day[] | null; movements: Movement[] | null; fourWeeks?: Longer };
type TrackedRow = { query: string; device: string; answered: boolean | null; trackedDepth: number | null };
type Tracked = { reportDate: string | null; rows: TrackedRow[]; totalRows: number };
type Pair = { query: string; device: string };
type Question = { question: string; searchVolume: number | null; platform: string | null; competitor: string | null; url: string | null };
type AiModeRow = { query: string; answerGiven: boolean | null; siteCited: boolean | null; citedUrl: string | null;
  otherDomains: string | null; unresolvedLinks: number | null };
type Source = { table: PanelTableInfo; section: string; sql: string };

/** Read optional archived metadata as an object. Arrays and older missing values are absent. */
const record = (value: unknown): Json | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : null;

/** Require a real calendar date before using it in a SQL date literal. */
function validDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

const shiftDay = (day: string, offset: number) => new Date(Date.parse(day) + offset * DAY).toISOString().slice(0, 10);
/** Report lag in whole days only when both dates are known. */
const lag = (newer: string | null | undefined, older: string | null | undefined) =>
  newer && older ? (Date.parse(newer) - Date.parse(older)) / DAY : null;
const date = (column: string) => `TRY_CAST(${column} AS DATE)`;
const count = (column: string) => `TRY_CAST(${column} AS BIGINT)`;
/** A flag missing from an older snapshot stays unknown. */
const flag = (table: PanelTableInfo, column: string) => table.columns.includes(column) ? `TRY_CAST(${column} AS BOOLEAN)` : 'NULL';
const payload = (name: string, sql: string) => `SELECT '${name}' AS section, CAST(result AS VARCHAR) AS payload FROM (${sql})`;

/** Use property totals only for dates with one click row and one impression row. */
function gscProperty(anchor: string) {
  return `WITH metrics AS (
    SELECT ${date('date')} AS day, metric, ${count('value')} AS value, TRY_CAST(provisional AS BOOLEAN) AS provisional
    FROM signal_trend_daily WHERE integration = 'gsc' AND metric IN ('clicks', 'impressions')
      AND ${date('date')} <= DATE '${anchor}'
  ), latest AS (SELECT MAX(day) AS measured_through FROM metrics),
  daily AS (
    SELECT day, MAX(value) FILTER (WHERE metric = 'clicks') AS clicks, MAX(value) FILTER (WHERE metric = 'impressions') AS impressions,
      CASE WHEN BOOL_OR(provisional) THEN TRUE WHEN COUNT(provisional) = 2 THEN FALSE ELSE NULL END AS provisional
    FROM metrics, latest WHERE day >= measured_through - 34 GROUP BY day
    HAVING COUNT(*) = 2 AND COUNT(DISTINCT metric) = 2
  )
  SELECT json_object('measuredThrough', measured_through, 'days', (SELECT list(daily ORDER BY day) FROM daily)) AS result FROM latest`;
}

/** Use one row per organic search day and exclude overlapping multi-day exports. */
function ga4Organic(anchor: string, table: PanelTableInfo) {
  return `WITH channel AS (
    SELECT ${date('report_date')} AS day, ${count('sessions')} AS sessions, ${count('engagedSessions')} AS engagedSessions,
      ${count('keyEvents')} AS keyEvents, TRY_CAST(provisional AS BOOLEAN) AS provisional, ${flag(table, 'provider_truncated')} AS truncated
    FROM ga4_traffic_acquisition WHERE sessionDefaultChannelGroup = 'Organic Search'
      AND ${date('report_date')} <= DATE '${anchor}'
      AND ${date('window_start')} = ${date('report_date')} AND ${date('window_end')} = ${date('report_date')}
  ), latest AS (SELECT MAX(day) AS measured_through FROM channel),
  daily AS (
    SELECT channel.* FROM channel, latest WHERE day >= measured_through - 34
    QUALIFY COUNT(*) OVER (PARTITION BY day) = 1
  )
  SELECT json_object('measuredThrough', measured_through, 'days', (SELECT list(daily ORDER BY day) FROM daily)) AS result FROM latest`;
}

/** Read measured days from the latest eligible export without mixing revisions. */
function bingTraffic(anchor: string, table: PanelTableInfo) {
  return `WITH latest AS (
    SELECT MAX(${date('report_date')}) AS report_day FROM bing_webmaster_rank_traffic WHERE ${date('report_date')} <= DATE '${anchor}'
  ), snapshot AS (
    SELECT ${date('provider_date')} AS day, ${count('clicks')} AS clicks, ${count('impressions')} AS impressions,
      FALSE AS provisional, ${flag(table, 'provider_truncated')} AS truncated
    FROM bing_webmaster_rank_traffic, latest WHERE ${date('report_date')} = report_day
      AND ${date('provider_date')} <= report_day
  ), measured AS (SELECT MAX(day) AS measured_through FROM snapshot),
  daily AS (
    SELECT snapshot.* FROM snapshot, measured WHERE day >= measured_through - 34
    QUALIFY COUNT(*) OVER (PARTITION BY day) = 1
  )
  SELECT json_object('reportDate', report_day, 'measuredThrough', measured_through,
    'days', (SELECT list(daily ORDER BY day) FROM daily)) AS result FROM latest, measured`;
}

/** Report when the latest eligible export was filed and the last day it measured, if recorded. */
function bingReport(anchor: string, table: PanelTableInfo) {
  const measured = table.columns.includes('provider_date') ? `MAX(${date('provider_date')})` : 'NULL';
  return `WITH latest AS (SELECT MAX(${date('report_date')}) AS report_day FROM ${table.table} WHERE ${date('report_date')} <= DATE '${anchor}')
  SELECT json_object('reportDate', report_day, 'measuredThrough', ${measured},
    'providerTruncated', BOOL_OR(${flag(table, 'provider_truncated')}::BOOLEAN)) AS result
  FROM latest LEFT JOIN ${table.table} ON ${date('report_date')} = report_day GROUP BY report_day`;
}

/** The rows of two adjacent windows of `periods` periods each, `step` days apart, ending on the latest period. */
function windowed(name: string, periods: number, step: number) {
  return `${name} AS (
    SELECT rows.*, period > measured_through - ${periods * step} AS current FROM rows, latest
    WHERE period > measured_through - ${2 * periods * step} AND (measured_through - period) % ${step} = 0
      AND subject IS NOT NULL AND subject <> ''
  )`;
}

/** Only subjects present exactly once in every period of both windows can move.
 * An omitted top row contributes neither a zero nor a total. */
function movers(name: string, from: string, periods: number, limit: number) {
  return `${name} AS (
    SELECT subject, SUM(clicks) FILTER (WHERE NOT current) AS "priorClicks", SUM(clicks) FILTER (WHERE current) AS "currentClicks",
      SUM(impressions) FILTER (WHERE NOT current) AS "priorImpressions", SUM(impressions) FILTER (WHERE current) AS "currentImpressions",
      ROUND(SUM(position * impressions) FILTER (WHERE NOT current) / NULLIF(SUM(impressions) FILTER (WHERE NOT current AND position IS NOT NULL), 0), 2) AS "priorPosition",
      ROUND(SUM(position * impressions) FILTER (WHERE current) / NULLIF(SUM(impressions) FILTER (WHERE current AND position IS NOT NULL), 0), 2) AS "currentPosition",
      SUM(CASE WHEN current THEN clicks ELSE -clicks END) AS "clickChange"
    FROM ${from} GROUP BY subject
    HAVING COUNT(*) = ${2 * periods} AND COUNT(DISTINCT period) = ${2 * periods}
      AND COUNT(clicks) = ${2 * periods} AND COUNT(impressions) = ${2 * periods}
      AND "clickChange" <> 0
    ORDER BY ABS("clickChange") DESC, subject LIMIT ${limit}
  )`;
}

/** Subjects present exactly once in every period of the earlier window and in none of the later one. */
function absent(name: string, from: string, periods: number) {
  return `${name} AS (
    SELECT subject, SUM(clicks) AS "priorClicks", SUM(impressions) AS "priorImpressions" FROM ${from} GROUP BY subject
    HAVING NOT BOOL_OR(current) AND COUNT(*) = ${periods} AND COUNT(DISTINCT period) = ${periods} AND COUNT(clicks) = ${periods}
  )`;
}

/** The movement lists over a `rows` CTE of one row per subject and period (`step` days long), as one
 * JSON object. `fourWeeks` adds the four-week windows and the subjects absent from the later one. */
function movementQuery(rows: string, step: number, periodsField: string, head: string, fourWeeks: boolean) {
  const week = DAYS / step;
  const long = WEEKS * week;
  const span = (fourWeeks ? WEEKS : 1) * 2 * DAYS;
  const ctes = [
    rows,
    `periods AS (SELECT period AS day, BOOL_OR(truncated::BOOLEAN) AS truncated, FALSE AS provisional FROM rows, latest
      WHERE period > measured_through - ${span} AND (measured_through - period) % ${step} = 0 GROUP BY period)`,
    windowed('week_rows', week, step), movers('week_movers', 'week_rows', week, MOVEMENTS),
    ...fourWeeks ? [windowed('long_rows', long, step), movers('long_movers', 'long_rows', long, LONG_MOVEMENTS),
      absent('long_absent', 'long_rows', long)] : [],
  ];
  const byChange = 'ABS("clickChange") DESC, subject';
  const longer = `, 'fourWeeks', json_object('movements', (SELECT list(long_movers ORDER BY ${byChange}) FROM long_movers),
    'absent', (SELECT list(top ORDER BY "priorClicks" DESC, subject) FROM (SELECT * FROM long_absent ORDER BY "priorClicks" DESC, subject LIMIT ${ABSENT}) AS top),
    'absentTotal', (SELECT COUNT(*) FROM long_absent))`;
  return `WITH ${ctes.join(',\n  ')}
  SELECT json_object(${head}'measuredThrough', measured_through, '${periodsField}', (SELECT list(periods ORDER BY day) FROM periods),
    'movements', (SELECT list(week_movers ORDER BY ${byChange}) FROM week_movers)${fourWeeks ? longer : ''}) AS result`;
}

/** Search Console top rows are daily; pages also get the four-week windows. */
function gscDetail(anchor: string, table: PanelTableInfo, key: 'query' | 'page') {
  const rows = `rows AS (
    SELECT ${date('report_date')} AS period, CAST(${key} AS VARCHAR) AS subject,
      ${count('clicks')} AS clicks, ${count('impressions')} AS impressions, TRY_CAST(position AS DOUBLE) AS position,
      ${flag(table, 'provider_truncated')} AS truncated
    FROM ${table.table} WHERE ${date('report_date')} <= DATE '${anchor}'
  ), latest AS (SELECT MAX(period) AS measured_through FROM rows)`;
  return `${movementQuery(rows, 1, 'days', '', key === 'page')} FROM latest`;
}

/** Bing top rows are weekly, each dated by the week's last day. Every week comes from the latest
 * eligible export, because a later export revises the weeks an earlier one reported. */
function bingDetail(anchor: string, table: PanelTableInfo, key: 'query' | 'page') {
  const position = table.columns.includes('avg_impression_position') ? 'TRY_CAST(avg_impression_position AS DOUBLE)' : 'NULL::DOUBLE';
  const rows = `filed AS (
    SELECT MAX(${date('report_date')}) AS report_day FROM ${table.table} WHERE ${date('report_date')} <= DATE '${anchor}'
  ), rows AS (
    SELECT ${date('provider_date')} AS period, CAST(${key} AS VARCHAR) AS subject,
      ${count('clicks')} AS clicks, ${count('impressions')} AS impressions, ${position} AS position,
      ${flag(table, 'provider_truncated')} AS truncated
    FROM ${table.table}, filed WHERE ${date('report_date')} = report_day AND ${date('provider_date')} <= report_day
  ), latest AS (SELECT MAX(period) AS measured_through FROM rows)`;
  return `${movementQuery(rows, DAYS, 'weeks', "'reportDate', report_day, ", key === 'page')} FROM filed, latest`;
}

/** Bound the returned evidence and count all snapshot rows so a cutoff stays visible. */
function trackedRows(anchor: string, table: PanelTableInfo) {
  const answered = table.columns.includes('organic_results') ? 'organic_results IS NOT NULL' : 'NULL';
  const depth = table.columns.includes('tracked_depth') ? count('tracked_depth') : 'NULL';
  return `WITH latest AS (SELECT MAX(${date('report_date')}) AS report_day FROM dataforseo_serp_panel WHERE ${date('report_date')} <= DATE '${anchor}'),
  pairs AS (
    SELECT CAST(query AS VARCHAR) AS query, CAST(device AS VARCHAR) AS device, ${answered} AS answered, ${depth} AS "trackedDepth"
    FROM dataforseo_serp_panel, latest WHERE ${date('report_date')} = report_day
    ORDER BY query, device LIMIT ${SERP_ROWS}
  )
  SELECT json_object('reportDate', report_day, 'rows', (SELECT list(pairs ORDER BY query, device) FROM pairs),
    'totalRows', (SELECT COUNT(*) FROM dataforseo_serp_panel WHERE ${date('report_date')} = report_day)) AS result FROM latest`;
}

/** The newest eligible report of one list, its rows already picked and ordered by `rows`. */
function newestList(anchor: string, table: PanelTableInfo, rows: string, order: string, limit: number) {
  return `WITH latest AS (SELECT MAX(${date('report_date')}) AS report_day FROM ${table.table} WHERE ${date('report_date')} <= DATE '${anchor}'),
  picked AS (${rows} ORDER BY ${order} LIMIT ${limit})
  SELECT json_object('reportDate', report_day, 'rows', (SELECT list(picked ORDER BY ${order}) FROM picked)) AS result FROM latest`;
}

/** The terms competitors rank for and the site does not, each with the best placed competitor. */
const competitorTerms = (anchor: string, table: PanelTableInfo) => newestList(anchor, table, `
    SELECT CAST(keyword AS VARCHAR) AS keyword, ${count('search_volume')} AS "searchVolume", ${count('keyword_difficulty')} AS difficulty,
      CAST(competitor_domain AS VARCHAR) AS competitor, ${count('competitor_rank')} AS position, CAST(competitor_url AS VARCHAR) AS url
    FROM ${table.table}, latest WHERE ${date('report_date')} = report_day
    QUALIFY ROW_NUMBER() OVER (PARTITION BY keyword ORDER BY ${count('competitor_rank')}, competitor_domain) = 1`,
'"searchVolume" DESC, keyword', COMPETITOR_ROWS);

/** Every wording asked where the AI answer names the competitor and not the site. */
const competitorQuestions = (anchor: string, table: PanelTableInfo) => newestList(anchor, table, `
    SELECT CAST(question AS VARCHAR) AS question, ${count('ai_search_volume')} AS "searchVolume", CAST(ai_platform AS VARCHAR) AS platform,
      CAST(competitor_domain AS VARCHAR) AS competitor, CAST(competitor_url AS VARCHAR) AS url
    FROM ${table.table}, latest WHERE ${date('report_date')} = report_day AND question IS NOT NULL`,
'"searchVolume" DESC, question, platform', QUESTION_ROWS);

/** What Google AI Mode answered for each tracked query, the unknown ones included. */
const aiModeAnswers = (anchor: string, table: PanelTableInfo) => newestList(anchor, table, `
    SELECT CAST(query AS VARCHAR) AS query, TRY_CAST(answer_given AS BOOLEAN) AS "answerGiven", TRY_CAST(site_cited AS BOOLEAN) AS "siteCited",
      NULLIF(CAST(cited_url AS VARCHAR), '') AS "citedUrl", CAST(other_domains AS VARCHAR) AS "otherDomains", ${count('unresolved_links')} AS "unresolvedLinks"
    FROM ${table.table}, latest WHERE ${date('report_date')} = report_day`,
'query', SERP_ROWS);

/** Wordings of one question as one topic, in its most searched wording. */
function questionTopics(rows: readonly Question[]) {
  return searchTopics(rows.map(row => ({ text: row.question, volume: row.searchVolume ?? 0, page: row.url ?? '', row })))
    .slice(0, COMPETITOR_ROWS).map(topic => ({ question: topic[0].text, searchVolume: topic[0].row.searchVolume,
      wordings: new Set(topic.map(wording => wording.text)).size, competitor: topic[0].row.competitor, url: topic[0].row.url,
      platforms: [...new Set(topic.map(wording => wording.row.platform))].sort() }));
}

/** Compare two consecutive weeks ending on the latest complete day and expose gaps. */
function matchedWeeks(data: Daily | undefined, metrics: readonly string[], latestObserved = data?.measuredThrough ?? null) {
  const rows = data?.days ?? [];
  const complete = rows.filter(row => row.provisional === false && metrics.every(metric => typeof row[metric] === 'number'));
  const end = complete.at(-1)?.day;
  const provisionalDates = rows.filter(row => row.provisional === true).map(row => row.day);
  const unknownFinalityDates = rows.filter(row => row.provisional == null).map(row => row.day);
  const info = { latestObserved, reportDate: data?.reportDate ?? null, provisionalDates, unknownFinalityDates };
  if (!end) return { ...info, status: data ? 'insufficient-coverage' : 'unavailable', prior: null, current: null };

  /** Sum a metric only when every day in the week has a finalized value. */
  function period(start: string, end: string) {
    const selected = complete.filter(row => row.day >= start && row.day <= end);
    const totals = selected.length === DAYS ? Object.fromEntries(metrics.map(metric =>
      [metric, selected.reduce((sum, row) => sum + (row[metric] as number), 0)])) : null;
    const covered = new Set(selected.map(row => row.day));
    const missingDates = Array.from({ length: DAYS }, (_, offset) => shiftDay(start, offset)).filter(day => !covered.has(day));
    const capFlags = rows.filter(row => row.day >= start && row.day <= end).map(row => row.truncated);
    const providerTruncated = capFlags.some(flag => flag === true) ? true
      : capFlags.length === DAYS && capFlags.every(flag => flag === false) ? false : null;
    return { start, end, completeDays: selected.length, missingDates, providerTruncated, totals };
  }

  const current = period(shiftDay(end, 1 - DAYS), end);
  const prior = period(shiftDay(end, 1 - 2 * DAYS), shiftDay(end, -DAYS));
  const status = current.completeDays === DAYS && prior.completeDays === DAYS ? 'comparable' : 'insufficient-coverage';
  return { ...info, status, prior, current };
}

/** Name the periods two adjacent windows of `periods` need, each `step` days long and ending on `end`,
 * and the ones the source has no row for. */
function windows<Missing extends string>(observed: readonly Day[], end: string, periods: number, step: number, missingKey: Missing) {
  const seen = new Map(observed.map(row => [row.day, row]));
  let gaps = 0;
  /** One window, `offset` periods before the latest. */
  function window(offset: number) {
    const ends = Array.from({ length: periods }, (_, index) => shiftDay(end, (index + 1 - periods - offset) * step));
    const flags = ends.map(day => seen.get(day)?.truncated);
    const providerTruncated = flags.some(flag => flag === true) ? true : flags.every(flag => flag === false) ? false : null;
    const missing = ends.filter(day => !seen.has(day));
    gaps += missing.length;
    return { start: shiftDay(ends[0]!, 1 - step), end: ends.at(-1)!, ...{ [missingKey]: missing } as Record<Missing, string[]>, providerTruncated };
  }
  const current = window(0);
  const prior = window(periods);
  return { status: gaps === 0 ? 'comparable' : 'insufficient-coverage', prior, current };
}

/** The four-week movements and absent subjects, withheld unless every period of both windows has rows. */
function fourWeeks<Missing extends string>(source: { fourWeeks?: Longer } | undefined, observed: readonly Day[],
  end: string | null | undefined, step: number, missingKey: Missing) {
  if (!end) return { status: source ? 'insufficient-coverage' : 'unavailable', prior: null, current: null, movements: null, absent: null, absentTotal: null };
  const coverage = windows(observed, end, WEEKS * DAYS / step, step, missingKey);
  const shown = coverage.status === 'comparable';
  return { ...coverage, movements: shown ? source?.fourWeeks?.movements ?? [] : null,
    absent: shown ? source?.fourWeeks?.absent ?? [] : null, absentTotal: shown ? source?.fourWeeks?.absentTotal ?? 0 : null };
}

/** Read the request roster saved with this version, when it exists. */
async function readRosters(store: Store, ref: PanelRef) {
  try { return record(await store.document(ref, 'freshness'))?.trackedSearchRosters; } catch (error) {
    if (error instanceof PanelReadError) return null;
    throw error;
  }
}

/** Isolate a failed query to its source so other sections can still be reviewed. */
async function readSources(folder: string, reads: Source[]) {
  const data = new Map<unknown, unknown>();
  const unavailable: { table: string; section: string; reason: string }[] = [];
  /** Collect one result per section and reject a response cut short by the query limit. */
  async function run(batch: Source[]) {
    const tables = new Map(batch.map(({ table }) => [table.table, { table: table.table, file: table.stored }]));
    const result = await queryPanel({
      folder, tables: [...tables.values()],
      sql: batch.map(({ section, sql }) => payload(section, sql)).join('\nUNION ALL\n'), maxRows: batch.length,
    });
    if (result.truncated) throw new PanelQueryError('The result exceeded its evidence limit.');
    for (const [name, body] of result.rows) data.set(name, JSON.parse(body as string));
  }

  // Keep CSV sniffing and scan buffers inside the existing query limits.
  const batches: Source[][] = [];
  for (let index = 0; index < reads.length; index += TABLES_PER_QUERY) batches.push(reads.slice(index, index + TABLES_PER_QUERY));
  const initial = await Promise.allSettled(batches.map(run));
  const retry = initial.flatMap((result, index) => {
    if (result.status === 'fulfilled') return [];
    if (!(result.reason instanceof PanelQueryError)) throw result.reason;
    const batch = batches[index]!;
    if (batch.length > 1) return batch;
    unavailable.push({ table: batch[0]!.table.table, section: batch[0]!.section, reason: result.reason.message });
    return [];
  });
  const isolated = await Promise.allSettled(retry.map(source => run([source])));
  isolated.forEach((result, index) => {
    if (result.status === 'fulfilled') return;
    if (!(result.reason instanceof PanelQueryError)) throw result.reason;
    unavailable.push({ table: retry[index]!.table.table, section: retry[index]!.section, reason: result.reason.message });
  });
  return { data, unavailable };
}

/** Compare same-date requests and results, withholding pair counts when the scan is incomplete. */
function coverage(tracked: Tracked | undefined, publishedRosters: unknown, quality: unknown, anchor: string) {
  const rosters = Array.isArray(publishedRosters) ? publishedRosters.map(record) : [];
  const latestRosterDate = rosters.map(entry => entry?.reportDate)
    .filter(validDay).filter(day => day <= anchor).sort().at(-1) ?? null;
  const observedDate = tracked?.reportDate ?? null;
  const reportDate = [latestRosterDate, observedDate].filter(validDay).sort().at(-1) ?? null;
  const observed = observedDate === reportDate ? tracked : undefined;
  const rows = observed?.rows ?? [];
  const pairKey = (pair: Pair) => JSON.stringify([pair.query, pair.device]);
  const pairs = new Map(rows.filter(row => row.query && row.device).map(row => [pairKey(row), row]));
  const roster = rosters.find(entry => entry?.reportDate === reportDate);
  const requests = Array.isArray(roster?.requests) ? roster.requests as Pair[] : null;
  const expected = requests && new Set(requests.map(pairKey));
  const overflow = (observed?.totalRows ?? 0) > rows.length;
  const pairsKnown = tracked !== undefined && reportDate !== null && !overflow;
  const observations = [...pairs.values()].map(({ query, device, answered }) => ({ query, device, answered }));
  return {
    reportDate, rosterSource: requests ? 'archived-requests' : 'unavailable',
    expectedPairs: requests?.length ?? null, requests,
    observedPairs: pairsKnown ? pairs.size : null, observedRows: tracked && reportDate ? observed?.totalRows ?? 0 : null,
    observations, observationsTruncated: overflow,
    duplicateRows: pairsKnown ? rows.filter(row => row.query && row.device).length - pairs.size : null,
    unansweredPairs: pairsKnown ? observations.filter(row => row.answered === false).map(({ query, device }) => ({ query, device })) : null,
    unknownAnswerPairs: pairsKnown ? observations.filter(row => row.answered === null).length : null,
    missingPairs: requests && pairsKnown ? requests.filter(pair => !pairs.has(pairKey(pair))) : null,
    unexpectedPairs: expected && pairsKnown ? observations.filter(pair => !expected.has(pairKey(pair))) : null,
    trackedDepths: [...new Set(rows.map(row => row.trackedDepth).filter(depth => depth !== null))].sort((a, b) => a - b),
    organicQuality: record(quality)?.reportDate === reportDate ? quality : null,
  };
}

/** Assemble reproducible evidence from one retained version through the chosen calendar date. */
export async function readSearchReview(store: Store, ref: PanelRef, asOf: string, requestedDate: string | null) {
  const panel = await store.describe(ref, asOf);
  const builtDay = panel.builtAt?.slice(0, 10);
  const reportDate = requestedDate ?? (validDay(builtDay) ? builtDay : asOf.slice(0, 10));
  if (!validDay(reportDate) || (validDay(builtDay) && reportDate > builtDay)) {
    throw new PanelReadError('report_date must be a calendar date (YYYY-MM-DD) no later than the panel build date.');
  }
  const tables = new Map(panel.tables.map(table => [table.table, table]));
  const reads: Source[] = [];
  const incompatible: { table: string; section: string; reason: string }[] = [];
  /** Queue a query only when its table has the columns required for this section. */
  function add(name: string, columns: readonly string[], sql: (table: PanelTableInfo) => string, section = name) {
    const table = tables.get(name);
    if (table === undefined) return;
    const missing = columns.filter(column => !table.columns.includes(column));
    if (missing.length) incompatible.push({ table: name, section, reason: `This version lacks: ${missing.join(', ')}.` });
    else reads.push({ table, section, sql: sql(table) });
  }
  add('dataforseo_serp_panel', ['report_date', 'query', 'device'], table => trackedRows(reportDate, table));
  add('signal_trend_daily', ['date', 'integration', 'metric', 'value', 'provisional'], () => gscProperty(reportDate));
  for (const key of ['page', 'query'] as const) {
    add(`gsc_${key}`, ['report_date', key, 'clicks', 'impressions', 'position'], table => gscDetail(reportDate, table, key));
  }
  add('ga4_traffic_acquisition', ['report_date', 'sessionDefaultChannelGroup', 'sessions', 'engagedSessions', 'keyEvents',
    'provisional', 'window_start', 'window_end'], table => ga4Organic(reportDate, table));
  add('bing_webmaster_rank_traffic', ['report_date', 'provider_date', 'clicks', 'impressions'], table => bingTraffic(reportDate, table));
  for (const [name, key, section] of [['bing_webmaster_pages', 'page', 'bingPages'], ['bing_webmaster_queries', 'query', 'bingQueries']] as const) {
    add(name, ['report_date', 'provider_date', key, 'clicks', 'impressions'], table => bingDetail(reportDate, table, key), section);
  }
  add('dataforseo_competitor_terms', ['report_date', 'keyword', 'search_volume', 'keyword_difficulty', 'competitor_domain', 'competitor_rank',
    'competitor_url'], table => competitorTerms(reportDate, table));
  add('dataforseo_competitor_questions', ['report_date', 'question', 'ai_platform', 'ai_search_volume', 'competitor_domain', 'competitor_url'],
    table => competitorQuestions(reportDate, table));
  add('dataforseo_ai_mode', ['report_date', 'query', 'answer_given', 'site_cited', 'cited_url', 'other_domains', 'unresolved_links'],
    table => aiModeAnswers(reportDate, table));
  for (const name of BING_REPORTS) add(name, ['report_date'], table => bingReport(reportDate, table));

  const { data, unavailable } = await readSources(ref.folder, reads);
  const tracked = data.get('dataforseo_serp_panel') as Tracked | undefined;
  const terms = data.get('dataforseo_competitor_terms') as { reportDate: string | null; rows: Json[] | null } | undefined;
  const questions = data.get('dataforseo_competitor_questions') as { reportDate: string | null; rows: Question[] | null } | undefined;
  const aiMode = data.get('dataforseo_ai_mode') as { reportDate: string | null; rows: AiModeRow[] | null } | undefined;
  const gsc = matchedWeeks(data.get('signal_trend_daily') as Daily | undefined, ['clicks', 'impressions']);
  const ga4 = matchedWeeks(data.get('ga4_traffic_acquisition') as Daily | undefined, ['sessions', 'engagedSessions', 'keyEvents']);
  const bing = matchedWeeks(data.get('bing_webmaster_rank_traffic') as Daily | undefined, ['clicks', 'impressions']);
  /** Show top-row movements for comparable weeks without treating them as property totals. */
  function detail(name: 'gsc_page' | 'gsc_query') {
    const source = data.get(name) as Detail | undefined;
    const comparison = matchedWeeks(source, []);
    return { ...comparison, scope: 'top-rows', grain: name === 'gsc_page' ? 'page-day' : 'query-day',
      prior: comparison.prior && { ...comparison.prior, totals: null },
      current: comparison.current && { ...comparison.current, totals: null },
      movements: comparison.status === 'comparable' ? source?.movements ?? [] : null,
      ...name === 'gsc_page' && { fourWeeks: fourWeeks(source, source?.days ?? [], source?.measuredThrough, 1, 'missingDates') } };
  }
  /** Compare the weeks of one Bing export as top rows, never as property totals. */
  function bingWeeks(section: 'bingPages' | 'bingQueries') {
    const source = data.get(section) as Weekly | undefined;
    const end = source?.measuredThrough;
    const week = end ? windows(source?.weeks ?? [], end, 1, DAYS, 'missingWeeks') : null;
    return { reportDate: source?.reportDate ?? null, latestObserved: end ?? null, measuredLagDays: lag(source?.reportDate, end),
      status: week?.status ?? (source ? 'insufficient-coverage' : 'unavailable'), prior: week?.prior ?? null, current: week?.current ?? null,
      scope: 'top-rows', grain: section === 'bingPages' ? 'page-week' : 'query-week',
      movements: week?.status === 'comparable' ? source?.movements ?? [] : null,
      ...section === 'bingPages' && { fourWeeks: fourWeeks(source, source?.weeks ?? [], end, DAYS, 'missingWeeks') } };
  }
  const searchFamily = (name: string) => /^(dataforseo-serp-panel|dataforseo-competitor-|dataforseo-ai-mode$|gsc-(page|query)$|ga4-traffic-acquisition|bing-webmaster-)/u.test(name);
  const attention = panel.attention.filter(note => note.family === null || searchFamily(note.family));
  const sources = panel.families.filter(source => searchFamily(source.family)).map(source => ({
    family: source.family, table: source.table, status: source.status, newestReportDate: source.newestReportDate, ageDays: source.ageDays,
  }));

  return {
    evidenceVersion: 2, asset: ref.asset, version: ref.version, latest: panel.latest, builtAt: panel.builtAt, reportDate,
    attention, sources, unavailableSources: [...incompatible, ...unavailable],
    trackedSearch: coverage(tracked, await readRosters(store, ref), record(panel)?.serpOrganicQuality, reportDate),
    // Null when the site has no such report: not collected is not an empty list.
    competitors: {
      terms: terms?.reportDate ? { reportDate: terms.reportDate, rows: terms.rows ?? [] } : null,
      questions: questions?.reportDate ? { reportDate: questions.reportDate, topics: questionTopics(questions.rows ?? []) } : null,
    },
    // Null for the same reason. An answer or a citation nobody could read is null, never false.
    aiMode: aiMode?.reportDate ? { reportDate: aiMode.reportDate,
      searches: (aiMode.rows ?? []).map(row => ({ ...row, otherDomains: row.otherDomains?.split('|').filter(Boolean) ?? [] })) } : null,
    comparisons: {
      gscProperty: { ...gsc, grain: 'property-day' }, gscPages: detail('gsc_page'), gscQueries: detail('gsc_query'),
      ga4OrganicSearch: { ...ga4, grain: 'channel-day' },
      bingRankTraffic: { ...bing, grain: 'provider-day', measuredLagDays: lag(bing.reportDate, bing.latestObserved) },
      bingPages: bingWeeks('bingPages'), bingQueries: bingWeeks('bingQueries'),
    },
    bingSnapshots: BING_REPORTS.map(name => {
      const snapshot = data.get(name) as { reportDate: string | null; measuredThrough: string | null; providerTruncated: boolean | null } | undefined;
      return { table: name, reportDate: snapshot?.reportDate ?? null, measuredThrough: snapshot?.measuredThrough ?? null,
        measuredLagDays: lag(snapshot?.reportDate, snapshot?.measuredThrough), providerTruncated: snapshot?.providerTruncated ?? null };
    }),
    drilldown: reads.map(({ table, section, sql }) => ({ table: table.table, section, sha256: table.sha256, sql })),
  };
}
