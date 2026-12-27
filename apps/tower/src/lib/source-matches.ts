import { siteHost } from "@noticeos/contract/site-discovery";
import type { AssetDetailFor } from "@shared/asset-detail-views";
import { isUnusedSource, type SourceReading } from "@shared/connection-status";
import { integrationLabel } from "@shared/integrations";
import { readDecisions, type MatchedSource, type SourceDecision } from "@shared/source-match";
import type { SignalTrend } from "@shared/wall";

type Page = AssetDetailFor<"sources"> | AssetDetailFor<"overview">;
/** What a first goal looks for, in the order it is listed. */
export const sourceUses = ["Visitors", "Search", "Customer feedback", "Code", "Existing work"] as const;
export type SourceUse = typeof sourceUses[number] | "Daily counts";

export interface FoundSource {
  source: MatchedSource;
  label: string;
  uses: SourceUse[];
  /** The mapping an answer is about. */
  ref: string;
  /** What it reads and why Notice took it for this product. */
  reads: string;
  /** Its address belongs to something wider or different, so a person decides. */
  unclear: boolean;
  answer: SourceDecision | null;
}

export function sourceMatchKey({ id, createdAt }: { id: string; createdAt: string }) {
  return "source-match:" + JSON.stringify([id, createdAt]);
}
export function savedDecisions(raw: string | null): SourceDecision[] {
  try { return readDecisions(JSON.parse(raw ?? "[]")) ?? []; } catch { return []; }
}

const CONNECTIONS: [MatchedSource, SourceUse[]][] = [
  ["ga4", ["Visitors"]], ["posthog", ["Visitors"]], ["gsc", ["Search"]], ["bing-webmaster", ["Search"]],
];

function connection(data: Page, source: MatchedSource) {
  const lane = data.integrations.lanes.find(row => row.cell.laneId === source);
  const mapped = lane?.mapping.filter(field => field.value !== null && field.value !== "") ?? [];
  const field = (name: string) => mapped.find(item => item.name === name)?.value;
  const own = siteHost(data.asset.domain ?? data.asset.id);
  const ref = mapped.map(item => `${item.name}=${item.value}`).join(" ").slice(0, 300) || "account";
  const siteUrl = field("siteUrl"), property = field("propertyId"), project = field("projectId");
  if (siteUrl !== undefined) {
    const host = siteHost(String(siteUrl));
    if (host && host === own) return { ref, unclear: false, reads: `${siteUrl} · Same address` };
    return { ref, unclear: true, reads: host && own?.endsWith("." + host)
      ? `${siteUrl} · Covers all of ${host}, which can include other products`
      : `${siteUrl} · A different address from ${own ?? data.asset.id}` };
  }
  return { ref, unclear: false, reads: property !== undefined ? `GA4 property ${property} · Chosen in Data sources`
    : project !== undefined ? `Project ${project} · Chosen in Data sources`
    : source === "bing-webmaster" ? `${own ?? data.asset.id} · Same address`
    : "Matched through the connected account" };
}

function hasHistory({ performance, executive }: Page, source: MatchedSource) {
  if (source === "posthog") return !!executive?.product;
  const trend = source === "ga4" ? performance.activeUsers
    : source === "gsc" ? performance.webSearchClicks.google : performance.webSearchClicks.bing;
  return trend.series.length > 0;
}

/** The sources that already supply this product, with why each was matched. */
export function findSources(data: Page, readings: SourceReading[], decisions: SourceDecision[]): FoundSource[] {
  const found: Omit<FoundSource, "answer" | "label">[] = [];
  for (const [source, uses] of CONNECTIONS) {
    const reading = readings.find(row => row.id === source);
    // A disconnected source still supplies the history it left.
    if ((!reading || isUnusedSource(reading.kind)) && !hasHistory(data, source)) continue;
    found.push({ source, uses, ...connection(data, source) });
  }
  const { reportedAt, negativeFeedback, code } = data.productEvidence;
  if (reportedAt || data.freshness.pulseReceivedAt) {
    const feedback = negativeFeedback !== null || data.metrics.some(row => /^(?:negative_feedback|complaints)$/.test(row.name));
    found.push({ source: "nightly-report", uses: ["Daily counts", ...(feedback ? ["Customer feedback" as const] : [])],
      ref: data.wiring.mode, unclear: false, reads: "Sent for this product" });
  }
  if (code) found.push({ source: "code-checks", uses: ["Code"], ref: "report", unclear: false, reads: "Reported for this product" });
  if (data.handoffTasks) found.push({ source: "tasks", uses: ["Existing work"], ref: "project", unclear: false, reads: "Linked to this product in Settings" });
  return found.map(row => ({
    ...row,
    label: row.source === "code-checks" ? "Code checks" : row.source === "tasks" ? "Task project" : integrationLabel(row.source, row.source),
    answer: decisions.find(item => item.source === row.source && item.ref === row.ref) ?? null,
  }));
}

const empty: SignalTrend = { series: [], provisionalFrom: null, collectedAt: null, timeZoneChanges: [] };

/** The page's evidence without the sources a person said belong to something
 * else. An unclear source supplies no measurement until someone confirms it.
 * Alerts and the data itself are untouched. */
export function ownEvidence<T extends Page>(data: T, sources: FoundSource[]): T {
  const rejected = new Set<string>(sources.filter(row => row.answer?.match === false).map(row => row.source));
  const unmeasured = new Set<string>([...rejected, ...sources.filter(row => row.unclear && !row.answer).map(row => row.source)]);
  if (!unmeasured.size) return data;
  const { performance, executive, watches } = data;
  const kept = <W extends { metricIntegration: string }>(checks: W[]) => checks.filter(check => !rejected.has(check.metricIntegration));
  const analytics = unmeasured.has("ga4"), google = unmeasured.has("gsc"), bing = unmeasured.has("bing-webmaster");
  const report = rejected.has("nightly-report");
  return {
    ...data,
    performance: {
      ...performance,
      ...(analytics ? { activeUsers: empty, sessions: empty, pageViews: empty, events: empty } : {}),
      ...(google ? { searchCtr: empty, searchPosition: empty } : {}),
      webSearchClicks: { google: google ? empty : performance.webSearchClicks.google, bing: bing ? empty : performance.webSearchClicks.bing },
      webSearchImpressions: { google: google ? empty : performance.webSearchImpressions.google,
        bing: bing ? empty : performance.webSearchImpressions.bing },
    },
    executive: executive && {
      ...executive,
      items: executive.items.filter(item => !item.sources.some(source => rejected.has(source.split("/")[0]!))),
      ...(rejected.has("posthog") ? { product: null } : {}),
    },
    // A running check still protects what it measures.
    watches: { ...watches, closed: kept(watches.closed), ...(watches.earlier && { earlier: kept(watches.earlier) }) },
    ...(report ? { metrics: [], freshness: { ...data.freshness, pulseReceivedAt: null } } : {}),
    productEvidence: {
      code: rejected.has("code-checks") ? null : data.productEvidence.code,
      reportedAt: report ? null : data.productEvidence.reportedAt,
      negativeFeedback: report ? null : data.productEvidence.negativeFeedback,
    },
    ...(rejected.has("tasks") ? { handoffTasks: null } : {}),
  };
}
