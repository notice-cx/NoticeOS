// The Wall payload read into the visual kit's shapes, once, for every screen
// that draws them (Home, the Wall). Each function only re-reads what the
// payload and the connection reads already say; a state nobody recorded stays
// unknown and an onset nobody recorded stays null.
import { SYSTEM_NAME } from "@noticeos/contract/asset-name";
import { connectionLabel, sourceReadings, type ConnectionReads } from "@shared/connection-status";
import type { AssetCard } from "@shared/wall";
import type { WallFeedItem } from "@shared/wall-feed";
import type { TimelineEvent, TimelineEventKind, TimelineLane, TimelineSpan } from "@/components/viz/EventTimeline";
import { healthStateOf, type HealthCell, type HealthColumn, type HealthRow } from "@/components/viz/health-state";
import type { Incident } from "@/components/viz/IncidentList";
import { taskPath } from "@/lib/task-path";
import { sourceProblemSince, type WallIssue } from "@/lib/wall-issues";

/** Each source's short name. */
const SOURCE_SHORT: Readonly<Record<string, string>> = {
  "nightly-report": "Report",
  gsc: "Search",
  "bing-webmaster": "Bing",
  ga4: "GA4",
  clarity: "Clarity",
  posthog: "PostHog",
  dataforseo: "Ranks",
  uptime: "Uptime",
};

export const SYSTEM_ROW_ID = "system";

/** The sources as columns, in the payload's own slot order. */
export function sourceColumns(assets: readonly Pick<AssetCard, "dataSources">[]): HealthColumn[] {
  const seen = new Map<string, HealthColumn>();
  for (const asset of assets) {
    for (const source of asset.dataSources) {
      if (!seen.has(source.id)) seen.set(source.id, { id: source.id, label: source.label, short: SOURCE_SHORT[source.id] ?? source.label });
    }
  }
  return [...seen.values()];
}

/** A site's sources, each with its state and since when. */
export function siteHealthRow(asset: Pick<AssetCard, "id" | "displayName" | "dataSources">, connections: ConnectionReads, nowMs: number, href?: string): HealthRow {
  return {
    id: asset.id,
    name: asset.displayName,
    href,
    cells: sourceReadings(asset.id, asset.dataSources, connections, nowMs).map((reading): HealthCell => ({
      column: reading.id,
      state: healthStateOf(reading.kind),
      label: reading.kind === "not-applicable" ? undefined : connectionLabel(reading.kind, "key", reading.id),
      since: sourceProblemSince(reading, connections, nowMs),
      detail: reading.detail ?? reading.site?.failure?.detail ?? null,
      href: href ? `${href}?tab=sources` : undefined,
    })),
  };
}

/** Open problems as the problems list's rows. */
export function incidentsFromIssues(issues: readonly WallIssue[], options: { to?: (issue: WallIssue) => string | undefined } = {}): Incident[] {
  return issues.map((issue) => ({
    key: issue.key,
    severity: issue.severity,
    title: issue.line,
    site: issue.site,
    since: issue.since,
    to: options.to?.(issue),
  }));
}

const FEED_EVENT: Partial<Record<WallFeedItem["kind"], TimelineEventKind>> = {
  resolved: "resolved",
  "source-back": "resolved",
  "task-done": "win",
  deployed: "shipped",
  change: "shipped",
  revenue: "money",
  insights: "note",
  alert: "problem",
  "source-failed": "problem",
  "job-failed": "problem",
};

/** The timeline's rows, spans and marks: one row per site and one for the
 * System, every open problem as a span from its onset to now, and the feed's
 * stored events as marks on their site's row, a task's mark opening its page.
 * Housekeeping (collections, reports, saved settings) is not an event worth a
 * mark. */
export function timelineFromWall(
  assets: readonly AssetCard[],
  issues: readonly WallIssue[],
  feed: readonly WallFeedItem[],
  sitePath: (asset: AssetCard) => string,
): { lanes: TimelineLane[]; spans: TimelineSpan[]; events: TimelineEvent[] } {
  const lanes: TimelineLane[] = [
    ...assets.map((asset) => ({ id: asset.id, label: asset.displayName, href: sitePath(asset) })),
    { id: SYSTEM_ROW_ID, label: SYSTEM_NAME, href: "/health" },
  ];
  const known = new Set(assets.map((asset) => asset.id));
  const laneOf = (ids: readonly string[]) => ids.find((id) => known.has(id)) ?? SYSTEM_ROW_ID;
  const spans: TimelineSpan[] = issues.flatMap((issue) =>
    (issue.assets.length > 0 ? issue.assets : [SYSTEM_ROW_ID]).map((asset) => ({
      id: `${issue.key}:${asset}`,
      lane: known.has(asset) ? asset : laneOf(issue.assets),
      from: issue.since,
      to: null,
      severity: issue.severity,
      label: issue.line,
      conditions: issue.conditions,
    })),
  );
  const events: TimelineEvent[] = feed.flatMap((item) => {
    const kind = item.recovered ? "resolved" : FEED_EVENT[item.kind];
    if (!kind) return [];
    return [{
      id: item.id,
      lane: item.asset && known.has(item.asset) ? item.asset : SYSTEM_ROW_ID,
      at: item.at,
      kind,
      severity: kind === "problem" ? (item.tone === "warn" ? "warn" : "error") : undefined,
      label: item.site ? `${item.text}` : item.text,
      ...(item.task ? { href: taskPath(item.task) } : {}),
    }];
  });
  return { lanes, spans, events };
}
