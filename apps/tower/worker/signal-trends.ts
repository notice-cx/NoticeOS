// Signal trends — every asset's charted GA4, Search Console and Bing series,
// read from the append-only log of collection runs and the values they
// changed (`noticeos.signal_runs`, `measurement_series`,
// `signal_observations`). The Wall's asset cards and the asset page's
// performance section both call `loadSignalTrends`; the asset page only
// narrows the same SQL to one asset.

import { javascriptInstant, type WorkspaceStore } from "@noticeos/postgres";
import { GA4_REPORTED_DAY_PATTERN } from '@noticeos/contract';
import { signalEvidenceFloor } from "./integration-evidence";
import type { ReportedGa4Day, SignalTrend, SignalTrendSet, TimeZoneChangePoint } from "../shared/wall";
import { reportingCalendarTrend } from '../shared/reporting-calendar';
import { revenueCalendarDate } from '../shared/daily-revenue';

/** Compact asset cards keep four complete weeks legible at every viewport.
 * This is the drawn window. */
export const WALL_SIGNAL_CHART_DAYS = 28;
/** The days carried before the drawn window, as `SignalTrend.contextSeries`:
 * sixty-two, so context plus chart is the desk's ninety-day range. `series`
 * stays exactly the Wall's four weeks; a desk surface reads
 * `[...contextSeries, ...series]` and windows it. */
const SIGNAL_CHART_CONTEXT_DAYS = 62;

type SignalSeriesRow = {
  asset: string;
  integration: "ga4" | "gsc" | "bing-webmaster";
  finishedAt: string;
  provisionalFrom: string | null;
  timeZone: string | null;
  date: string;
  metric: string;
  value: number;
};

function toNum(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Options for the shared trend loader. The filters are in the SQL, not a
 * post-pass, so neither caller pays to read rows it would drop.
 * `includeWebSearch`: Google/Bing clicks and impressions.
 * `includeSecondarySeries`: the GA4 volume metrics and the two Search Console
 * rate metrics, which only the asset page's supporting row reads. */
export interface SignalTrendOptions {
  /** The operator-selected calendar used by displayed daily metrics. */
  timeZone?: string;
  includeWebSearch?: boolean;
  includeSecondarySeries?: boolean;
  /** GA4 sessions and page views, the traffic an asset's revenue is read against. */
  includeSessions?: boolean;
  /** One asset, narrowed in the SQL: the same query with one more equality,
   * deliberately not a second query. Absent means the whole portfolio. */
  asset?: string;
  /** Several assets, narrowed the same way. Ignored when `asset` is given; an
   * empty list reads nothing. */
  assets?: readonly string[];
  /** When "now" is, for the evidence floor below. Defaults to the wall clock so
   * a caller that does not care need not thread it. */
  nowMs?: number;
  /** Read sources whose newest collection is as old as this, in place of the
   * evidence floor: a file of what is kept, never a screen of what is current. */
  collectedFrom?: string;
  /** Last permissible collection when reproducing a dated analysis. */
  collectedThrough?: string;
}

/** Page views and sessions as the provider dated them, on no other calendar. */
export type ReportedTraffic = Pick<SignalTrendSet, 'pageViews' | 'sessions'>;

/** An untouched set: every series present, every series empty. */
export function emptySignalTrendSet(): SignalTrendSet {
  const empty = (): SignalTrend => ({
    contextSeries: [],
    series: [],
    provisionalFrom: null,
    collectedAt: null,
    timeZoneChanges: [],
  });
  return {
    activeUsers: empty(),
    webSearchClicks: { google: empty(), bing: empty() },
    webSearchImpressions: { google: empty(), bing: empty() },
    sessions: empty(),
    pageViews: empty(),
    events: empty(),
    searchCtr: empty(),
    searchPosition: empty(),
  };
}

/** Which series one observation belongs to, or null when the caller did not
 * ask for that metric. */
function trendFor(
  set: SignalTrendSet,
  integration: SignalSeriesRow["integration"],
  metric: string,
): SignalTrend | null {
  if (integration === "ga4") {
    if (metric === "active_users") return set.activeUsers;
    if (metric === "sessions") return set.sessions;
    if (metric === "page_views") return set.pageViews;
    if (metric === "event_count") return set.events;
    return null;
  }
  if (integration === "gsc") {
    if (metric === "clicks") return set.webSearchClicks.google;
    if (metric === "impressions") return set.webSearchImpressions.google;
    if (metric === "ctr") return set.searchCtr;
    if (metric === "position") return set.searchPosition;
    return null;
  }
  if (metric === "clicks") return set.webSearchClicks.bing;
  if (metric === "impressions") return set.webSearchImpressions.bing;
  return null;
}

/**
 * Every series in the set, each paired with the integration that reported it.
 * A reporting timezone is a setting on one provider's property, so a change
 * filed for GA4 must never be stamped onto a Search Console line.
 */
function everyTrend(
  set: SignalTrendSet,
): { trend: SignalTrend; integration: SignalSeriesRow["integration"] }[] {
  return [
    { trend: set.activeUsers, integration: "ga4" },
    { trend: set.sessions, integration: "ga4" },
    { trend: set.pageViews, integration: "ga4" },
    { trend: set.events, integration: "ga4" },
    { trend: set.webSearchClicks.google, integration: "gsc" },
    { trend: set.webSearchImpressions.google, integration: "gsc" },
    { trend: set.searchCtr, integration: "gsc" },
    { trend: set.searchPosition, integration: "gsc" },
    { trend: set.webSearchClicks.bing, integration: "bing-webmaster" },
    { trend: set.webSearchImpressions.bing, integration: "bing-webmaster" },
  ];
}

/**
 * The reporting-timezone changes filed on a UTC day after `earliestPoint`
 * ($1), for the assets in $2 when the read is narrowed (`narrowedTo` > 0), or
 * for every asset. A change is kept for a series only when it is dated after
 * that series' first point, so the read starts there as a range seek on the
 * annotations' (site, time) index per site (`LATERAL`; `OFFSET 0` keeps each
 * site's read its own, where Postgres would flatten the join into one pass).
 * The change's number breaks a tie between two filed at the same instant.
 */
export function timeZoneChangesSql(narrowedTo: number, dated = false): string {
  const cutoff = `$${narrowedTo ? 3 : 2}::timestamptz`;
  return `SELECT a.asset_id AS asset, (n.at AT TIME ZONE 'UTC')::date AS "effectiveOn", n.ref AS ref
           FROM noticeos.assets a
           CROSS JOIN LATERAL (
             SELECT c.at, c.ref, c.annotation_number
               FROM noticeos.annotations c
              WHERE c.workspace_id = a.workspace_id AND c.asset_id = a.asset_id
                AND c.at >= (($1::date + 1)::timestamp AT TIME ZONE 'UTC')
                ${dated ? `AND c.at <= ${cutoff} AND c.created_at <= ${cutoff}` : ""}
                AND c.kind = 'config' AND c.ref LIKE 'reporting-time-zone-changed:%'
             OFFSET 0) n
          ${narrowedTo > 0 ? "WHERE a.asset_id = ANY($2::text[])" : ""}
          ORDER BY n.at ASC, n.annotation_number ASC`;
}

/** One lookup key for a fact filed against an asset's ONE provider property.
 * The separator is the annotation ref's own `::`, and the integration half
 * comes from a closed three-name set, so no two pairs can collide. */
function timeZoneChangeKey(asset: string, integration: string): string {
  return `${asset}::${integration}`;
}

/**
 * The trend read's statement, for the metrics a caller asked for. `$1` is
 * the evidence floor, `$2` the days before a lane's newest window end the
 * read reaches back, and `$3`, when `narrowed`, the sites it is narrowed to.
 * The lanes are spelled out so each (site, lane) pair is one seek. The values
 * come through the series of the latest run's property, a seek per series on
 * its (series, day) index, kept only when the run succeeded and finished
 * inside the window. Each step is LATERAL on the one before and fenced
 * (`OFFSET 0`), so Postgres takes them in that order whatever its statistics
 * say. Text is ordered byte by byte.
 */
export function signalTrendsSql(options: {
  includeWebSearch: boolean;
  includeSecondarySeries: boolean;
  includeSessions: boolean;
  narrowed: boolean;
  dated?: boolean;
}): string {
  const webSearchClause = options.includeWebSearch
    ? `OR (latest.integration IN ('gsc', 'bing-webmaster') AND s.metric IN ('clicks', 'impressions'))`
    : "";
  const ga4Metrics = options.includeSecondarySeries
    ? `s.metric IN ('active_users', 'sessions', 'page_views', 'event_count')`
    : options.includeSessions ? `s.metric IN ('active_users', 'sessions', 'page_views')` : `s.metric = 'active_users'`;
  // CTR and average position are rates, so they belong to no provider-comparison
  // chart; only the asset page's supporting row reads them.
  const searchRateMetrics = options.includeSecondarySeries
    ? `OR (latest.integration = 'gsc' AND s.metric IN ('ctr', 'position'))`
    : "";
  return `WITH latest_success AS MATERIALIZED (
  SELECT a.asset_id AS asset, lanes.integration, run.finished_at AS "finishedAt", run.window_end AS "windowEnd",
         run.provisional_from AS "provisionalFrom", run.property_ref AS "propertyRef", run.time_zone AS "timeZone"
    FROM noticeos.assets a
   CROSS JOIN (VALUES ('ga4'), ('gsc'), ('bing-webmaster')) AS lanes(integration)
    JOIN LATERAL (
      SELECT candidate.finished_at, candidate.window_end, candidate.provisional_from, candidate.property_ref, candidate.time_zone
        FROM noticeos.signal_runs candidate
       WHERE candidate.workspace_id = a.workspace_id
         AND candidate.asset_id = a.asset_id
         AND candidate.integration = lanes.integration
         AND candidate.status = 'success'
         AND candidate.finished_at >= $1::timestamptz
         ${options.dated ? `AND candidate.finished_at <= $${options.narrowed ? 4 : 3}::timestamptz` : ""}
       ORDER BY candidate.finished_at DESC, candidate.run_seq DESC
       LIMIT 1
    ) run ON true${options.narrowed ? `\n   WHERE a.asset_id = ANY($3::text[])` : ""}
)
SELECT DISTINCT ON (latest.asset COLLATE "C", latest.integration COLLATE "C", written.date, series.metric COLLATE "C")
       latest.asset, latest.integration, latest."finishedAt", latest."provisionalFrom", latest."timeZone",
       written.date, series.metric, written.value
  FROM latest_success latest
 CROSS JOIN LATERAL (
       SELECT s.workspace_id, s.series_id, s.metric
         FROM noticeos.measurement_series s
        WHERE s.asset_id = latest.asset AND s.integration = latest.integration AND s.property_ref = latest."propertyRef"
          AND ((latest.integration = 'ga4' AND ${ga4Metrics})
               ${webSearchClause}
               ${searchRateMetrics})
       OFFSET 0) series
 CROSS JOIN LATERAL (
       SELECT o.observed_date AS date, o.value, o.observation_id, run.finished_at
         FROM noticeos.signal_observations o
        CROSS JOIN LATERAL (
              SELECT r.finished_at
                FROM noticeos.signal_runs r
               WHERE r.workspace_id = o.workspace_id AND r.run_seq = o.run_seq
                 AND r.status = 'success'
                 AND r.finished_at <= latest."finishedAt"
                 AND r.finished_at >= latest."windowEnd" - $2::integer
              OFFSET 0) run
        WHERE o.workspace_id = series.workspace_id AND o.series_id = series.series_id
          AND o.observed_date >= latest."windowEnd" - $2::integer
          AND o.observed_date <= latest."windowEnd"
       OFFSET 0) written
 ORDER BY latest.asset COLLATE "C", latest.integration COLLATE "C", written.date, series.metric COLLATE "C",
          written.finished_at DESC, written.observation_id DESC`;
}

/**
 * Every asset's charted signal series, keyed by asset id — or one asset's,
 * when `asset` is given. Two bounds make this affordable over a log that only
 * grows: the latest successful run per (asset, lane) is a `LIMIT 1` seek down
 * `signal_runs_latest`, floored at `signalEvidenceFloor`; and the self-join
 * back over that pair's prior runs (the change log) is floored at the day the
 * observation window starts, which is exact, since a run's observations never
 * cover dates after the day it finished.
 *
 * One provider resource per series: the self-join reads only prior runs of
 * the latest successful run's `property_ref`, so an asset repointed at another
 * property drops the old one's days rather than splicing them in.
 * `credential_ref` is not part of this (rotating a key keeps the series), and
 * neither is `time_zone` (a change stays one series, marked by the dated
 * annotations).
 *
 * The newest write of a day is the one whose run finished last, then the one
 * written last: `ORDER BY r.finished_at DESC, o.observation_id DESC`, kept
 * once per (asset, lane, day, metric) with `DISTINCT ON`.
 */
export async function loadSignalTrends(
  ...read: Parameters<typeof loadSignalTrendsWithTraffic>
): Promise<Map<string, SignalTrendSet>> {
  return (await loadSignalTrendsWithTraffic(...read)).trends;
}

/** `loadSignalTrends`, and beside it each asset's page views and sessions on
 * the days Google Analytics counted them. A figure on a third calendar is
 * converted from those: converting the charted days again would spread one
 * day's traffic over its neighbours. */
export async function loadSignalTrendsWithTraffic(
  store: WorkspaceStore,
  chartDays = WALL_SIGNAL_CHART_DAYS,
  {
    includeWebSearch = true,
    includeSecondarySeries = false,
    includeSessions = false,
    asset,
    assets,
    nowMs = Date.now(),
    collectedFrom,
    collectedThrough,
    timeZone,
  }: SignalTrendOptions = {},
): Promise<{ trends: Map<string, SignalTrendSet>; traffic: Map<string, ReportedTraffic> }> {
  // The assets the read is narrowed to, or null for the whole portfolio.
  const narrowed: readonly string[] | null = asset ? [asset] : (assets ?? null);
  if (narrowed?.length === 0) return { trends: new Map(), traffic: new Map() };
  const narrowedTo = narrowed?.length ?? 0;
  const boundedChartDays = Number.isFinite(chartDays)
    ? Math.max(1, Math.floor(chartDays))
    : WALL_SIGNAL_CHART_DAYS;
  const historyDays = boundedChartDays + SIGNAL_CHART_CONTEXT_DAYS;
  const floor = collectedFrom ?? signalEvidenceFloor(nowMs);
  const rows = (
    await store.read((tx) =>
      tx.query<SignalSeriesRow>(
        signalTrendsSql({ includeWebSearch, includeSecondarySeries, includeSessions, narrowed: narrowedTo > 0, dated: !!collectedThrough }),
        [floor, historyDays - 1, ...(narrowed === null ? [] : [narrowed]), ...(collectedThrough ? [collectedThrough] : [])],
      ),
    )
  ).map((row) => ({ ...row, finishedAt: javascriptInstant(row.finishedAt) }));

  // The reporting-timezone changes the collector filed on the timeline, read
  // rather than the runs because that is where the change is dated to the day
  // the two day-definitions diverged. Keyed by asset and integration: the ref
  // names the provider whose property moved. Only changes after a series'
  // first point are ever kept, so the read starts at the earliest first point.
  const timeZoneChanges = new Map<string, TimeZoneChangePoint[]>();
  const earliestPoint = rows.reduce<string | null>(
    (earliest, row) => (earliest === null || row.date < earliest ? row.date : earliest),
    null,
  );
  const changeRows =
    earliestPoint === null
      ? []
      : await store.read((tx) =>
          tx.query<{ asset: string; effectiveOn: string; ref: string }>(
            timeZoneChangesSql(narrowedTo, !!collectedThrough),
            [earliestPoint, ...(narrowed === null ? [] : [narrowed]), ...(collectedThrough ? [collectedThrough] : [])],
          ),
        );
  for (const row of changeRows) {
    // ref shape: reporting-time-zone-changed:<integration>:<from>-><to>
    const [, integration, transition] = row.ref.split(':');
    const [from, to] = (transition ?? '').split('->');
    if (!integration || !from || !to) continue;
    const key = timeZoneChangeKey(row.asset, integration);
    const list = timeZoneChanges.get(key) ?? [];
    list.push({ effectiveOn: row.effectiveOn, from, to });
    timeZoneChanges.set(key, list);
  }

  const map = new Map<string, SignalTrendSet>();
  for (const row of rows) {
    const entry = map.get(row.asset) ?? emptySignalTrendSet();
    const trend = trendFor(entry, row.integration, row.metric);
    if (!trend) continue;
    trend.series.push({ t: row.date, v: toNum(row.value) ?? 0 });
    trend.provisionalFrom = row.provisionalFrom;
    trend.collectedAt = row.finishedAt;
    if (row.timeZone) trend.timeZone = row.timeZone;
    map.set(row.asset, entry);
  }
  const traffic = new Map<string, ReportedTraffic>();
  for (const [assetId, entry] of map.entries()) {
    const reported = emptySignalTrendSet();
    traffic.set(assetId, { pageViews: reported.pageViews, sessions: reported.sessions });
    for (const { trend, integration } of everyTrend(entry)) {
      // This provider's changes and no other's, then only the ones inside
      // this series' own range.
      const changes =
        timeZoneChanges.get(timeZoneChangeKey(assetId, integration)) ?? [];
      const first = trend.series[0]?.t;
      trend.timeZoneChanges = first
        ? changes.filter((change) => change.effectiveOn > first)
        : [];
      if (trend === entry.pageViews) Object.assign(reported.pageViews, trend);
      if (trend === entry.sessions) Object.assign(reported.sessions, trend);
      Object.assign(trend, reportingCalendarTrend(trend, timeZone ?? trend.timeZone,
        trend === entry.searchCtr || trend === entry.searchPosition ? 'average' : 'total'));
      if (timeZone && trend.timeZone === timeZone) trend.calendarAdjusted = true;
      const bounded = trend.series.slice(-historyDays);
      const visibleStart = Math.max(0, bounded.length - boundedChartDays);
      trend.contextSeries = bounded.slice(
        Math.max(0, visibleStart - SIGNAL_CHART_CONTEXT_DAYS),
        visibleStart,
      );
      trend.series = bounded.slice(visibleStart);
    }
  }
  return { trends: map, traffic };
}

/** Today's count stays on the property's own calendar. The newest successful
 * run proves whether the date was returned, even if the count did not change. */
export async function loadReportedGa4Days(store: WorkspaceStore, assets: readonly string[], now: Date): Promise<Map<string, ReportedGa4Day>> {
  if (assets.length === 0) return new Map();
  const rows = await store.read(tx => tx.query<{
    asset: string; reportedDate: string | null; timeZone: string | null;
    value: number | null; checkedAt: string | null; checkFailed: boolean;
  }>(`SELECT a.asset_id AS asset, run.time_zone AS "timeZone", run.finished_at AS "checkedAt",
            substring(run.run_id FROM $2::text) AS "reportedDate", reported.value,
            EXISTS (SELECT 1 FROM noticeos.signal_runs failure
                     WHERE failure.workspace_id = a.workspace_id AND failure.asset_id = a.asset_id
                       AND failure.integration = 'ga4' AND failure.status = 'error'
                       AND (run.run_seq IS NULL OR (failure.finished_at, failure.run_seq) > (run.finished_at, run.run_seq))) AS "checkFailed"
       FROM noticeos.assets a
       LEFT JOIN LATERAL (
         SELECT r.run_seq, r.run_id, r.property_ref, r.time_zone, r.finished_at, r.window_start, r.window_end
           FROM noticeos.signal_runs r
          WHERE r.workspace_id = a.workspace_id AND r.asset_id = a.asset_id
            AND r.integration = 'ga4' AND r.status = 'success'
          ORDER BY r.finished_at DESC, r.run_seq DESC LIMIT 1
       ) run ON true
       LEFT JOIN LATERAL (
         SELECT o.value FROM noticeos.measurement_series s
           JOIN noticeos.signal_observations o ON o.workspace_id = s.workspace_id AND o.series_id = s.series_id
           JOIN noticeos.signal_runs written ON written.workspace_id = o.workspace_id AND written.run_seq = o.run_seq
          WHERE s.workspace_id = a.workspace_id AND s.asset_id = a.asset_id AND s.integration = 'ga4'
            AND s.property_ref = run.property_ref AND s.time_zone = run.time_zone AND s.metric = 'active_users'
            AND o.observed_date BETWEEN run.window_start AND run.window_end
            AND o.observed_date::text = substring(run.run_id FROM $2::text)
            AND (written.finished_at, written.run_seq) <= (run.finished_at, run.run_seq)
          ORDER BY written.finished_at DESC, o.observation_id DESC LIMIT 1
       ) reported ON true
      WHERE a.asset_id = ANY($1::text[])`, [assets, GA4_REPORTED_DAY_PATTERN]));
  return new Map(rows.map(row => {
    let date: string | null = null;
    try { if (row.timeZone) date = revenueCalendarDate(now, row.timeZone); } catch { /* Unknown property clock. */ }
    const value = toNum(row.value);
    return [row.asset, {
      date,
      timeZone: date ? row.timeZone : null,
      activeUsers: date !== null && date === row.reportedDate && !row.checkFailed && value !== null && value >= 0 ? value : null,
      checkedAt: row.checkedAt === null ? null : javascriptInstant(row.checkedAt),
      checkFailed: row.checkFailed,
    }];
  }));
}
