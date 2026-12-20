import type {
  AssetInfo,
  SearchPageMover,
  SearchPageTrends,
} from "@shared/asset-detail";
import { pageFaultLabel, type FaultyPage, type PageSearchEvidence } from "@shared/page-faults";
import { formatInt, formatPercent } from "@/lib/format";
import { taskHandoffSection } from "@/lib/task-handoff";
import { recommendationHandoffCaveat, type RecommendationValidity } from "@shared/recommendation-validity";

type PageDecisionLane = "act" | "investigate" | "protect" | "wait";

/** The evidence line a page decision names as the likely cause of its click
 * move. Structured, so the row can tag the line and this brief can name it
 * without either carrying a sentence. */
export type PageDecisionCause =
  | { kind: "release"; at: string; note: string | null }
  | { kind: "ranking" }
  | { kind: "demand" }
  | { kind: "result-page" };

export interface PageDecisionMarkdownAssessment {
  lane: PageDecisionLane;
  /** The decision kind: the rule id the filed task carries. */
  kind?: string;
  /** What happened. */
  label: string;
  /** What to do. */
  action: string;
  /** A page fault's repair, as a second step. */
  repair?: string | null;
  cause: PageDecisionCause | null;
}

/**
 * One page decision as a self-contained brief: the page-grain twin of
 * `queryDecisionMarkdown`, structurally identical on purpose. The key is the
 * page URL, not its path: two assets can share a path, and the URL is what
 * `gsc-page` reports and what the next comparison joins on.
 */
export function pageDecisionMarkdown({
  page,
  row,
  fault = null,
  assessment,
  pages,
  asset,
  validity,
}: {
  page: PageIdentity;
  /** Null for a faulty page the analysis holds no comparison for. */
  row: SearchPageMover | null;
  fault?: (FaultyPage & { observedAt: string }) | null;
  assessment: PageDecisionMarkdownAssessment;
  pages: SearchPageTrends | null;
  asset: Pick<AssetInfo, "id" | "displayName" | "domain">;
  validity?: RecommendationValidity;
}): string {
  const propertyIdentity = asset.domain
    ? `${asset.displayName} (\`${asset.domain}\`)`
    : `${asset.displayName} (\`${asset.id}\`)`;

  return [
    `# Page decision: ${page.path}`,
    "",
    `- **Asset:** ${propertyIdentity}`,
    `- **Page:** ${page.page}`,
    `- **What to do:** ${laneLabel(assessment.lane)}`,
    `- **Decision:** ${assessment.label}`,
    ...(assessment.cause
      ? [`- **Likely cause:** ${causeLine(assessment.cause)}`]
      : []),
    `- **Applicability review:** ${recommendationHandoffCaveat(validity)}`,
    "",
    "## Suggested next step",
    "",
    assessment.action,
    ...(assessment.repair ? ["", `Also: ${assessment.repair}`] : []),
    "",
    "## Evidence",
    "",
    ...(fault ? faultLines(fault, row === null) : []),
    ...(row && pages ? comparisonLines(row, pages) : []),
    "",
    "## Source context and limitations",
    "",
    ...(pages ? [`- **Google (\`${pages.source}\`):** ${pages.caveat}`] : []),
    ...(fault
      ? ["- **Page check:** It reads up to ten of the most-visited pages each night. Confirm the fault on the live page before editing."]
      : []),
    "- **Decision limit:** This is deterministic triage over two stored weeks, not a guaranteed SEO outcome. Open the page and the live result page before editing.",
    "",
    ...taskHandoffSection(pageTaskHandoff({ page, assessment, asset, validity })),
  ].join("\n");
}

/** The page a decision is about: the address its task is keyed on, and the
 * shorter form shown to the operator. */
export interface PageIdentity {
  page: string;
  path: string;
}

/** Impressions for a page without a comparison. Each state names what the
 * export said, so an unmeasured page never reads as one nobody sees. */
export function pageSearchLine(search: PageSearchEvidence): string {
  switch (search.state) {
    case "none":
      return "none reported in the last two weeks";
    case "at-most":
      return `${formatInt(search.impressions)} or fewer a week`;
    case "one-week":
      return search.currentImpressions > 0
        ? `${formatInt(search.currentImpressions)} in the latest week, not reported the week before`
        : `not reported in the latest week, ${formatInt(search.previousImpressions)} the week before`;
    case "compared":
      return `${formatInt(search.row.currentImpressions)} in the latest week`;
    case "unknown":
      return "not in the saved analysis";
  }
}

function faultLines(
  fault: FaultyPage & { observedAt: string },
  withSearch: boolean,
): string[] {
  return [
    "### Nightly page check",
    "",
    `- **Found:** ${pageFaultLabel(fault.faults)}`,
    `- **Read on:** ${fault.observedAt.slice(0, 10)}`,
    `- **Address read:** ${fault.url}`,
    ...(fault.visits28d === null
      ? []
      : [`- **Visits from all sources, 28 days:** ${formatInt(fault.visits28d)}`]),
    ...(withSearch
      ? [`- **Google impressions:** ${pageSearchLine(fault.search)}`]
      : [""]),
  ];
}

function comparisonLines(row: SearchPageMover, pages: SearchPageTrends): string[] {
  return [
    `### Google page comparison · ${pages.source}`,
    "",
    `- **Current window:** ${pages.currentStart} to ${pages.currentEnd}`,
    `- **Previous window:** ${pages.previousStart} to ${pages.previousEnd}`,
    `- **Reports per window:** ${formatInt(pages.daysPerWindow)}`,
    `- **Clicks:** ${formatInt(row.previousClicks)} → ${formatInt(row.currentClicks)} (${signedInt(row.clickDelta)}${
      row.clickDeltaPercent === null
        ? ", no percentage from a week with no clicks"
        : `, ${signedPercent(row.clickDeltaPercent)}`
    })`,
    `- **Impressions:** ${formatInt(row.previousImpressions)} → ${formatInt(row.currentImpressions)} (${signedInt(row.impressionDelta)}, ${signedPercent(row.impressionDeltaPercent)})`,
    `- **CTR:** ${formatPercent(row.previousCtr * 100)}% → ${formatPercent(row.currentCtr * 100)}%`,
    `- **Average position:** ${positionPair(row)}`,
    ...(row.leadingQuery
      ? [
          `- **Leading query (largest by impressions):** “${row.leadingQuery.query}” — ${formatInt(row.leadingQuery.impressions)} impressions, ${formatInt(row.leadingQuery.clicks)} clicks${
            row.leadingQuery.position === null
              ? ""
              : `, position ${row.leadingQuery.position.toFixed(1)}`
          }`,
          ...(row.leadingQuery.aioDevices.length > 0
            ? [`- **Tracked SERP panel:** ${trackedPanelLabel(row)}`]
            : []),
        ]
      : [
          "- **Leading query:** not covered by the page/query export in this window — unknown, not “this page ranks for nothing”.",
        ]),
    // What the lane states about its own series before it ranked anything. It
    // travels with the copy so the task this becomes can show which checks ran.
    ...pages.evidence.map(
      (entry) =>
        `- **${entry.label}:** ${entry.value}${entry.detail ? ` — ${entry.detail}` : ""}`,
    ),
  ];
}

/** Per device, because the surfaces are the finding: an overview can consume the
 * click on the phone and be absent on the desktop. Named only where the panel
 * read more than one — a device column that never varies is noise. */
function trackedPanelLabel(row: SearchPageMover): string {
  const readings = row.leadingQuery?.aioDevices ?? [];
  const named = readings.length > 1;
  return readings
    .map((reading) => {
      const prefix = named ? `${deviceNoun(reading.device)}: ` : "";
      if (reading.aioPresent === null) {
        return `${prefix}read, but the overview did not load — unknown, never “no overview”`;
      }
      if (reading.aioPresent === false) {
        return `${prefix}${named ? "n" : "N"}o AI Overview on the live result page`;
      }
      return reading.aioCitesUs === true
        ? `${prefix}AI Overview fires and cites this asset — do not wash out the cited content`
        : `${prefix}AI Overview fires and does not cite this asset — the click is largely consumed inline`;
    })
    .join("; ");
}

function deviceNoun(device: string): string {
  if (device === "mobile") return "Phone";
  if (device === "desktop") return "Desktop";
  return device.charAt(0).toUpperCase() + device.slice(1);
}

/** The task this decision becomes in the asset's own repo. `kind: "page"` is
 * one of the four handoff kinds every list carries (the poller's
 * `HANDOFF_KINDS`, the ingest validator's `BEADS_HANDOFF_KINDS`, the Tower's
 * own reader); `scripts/handoff-kinds.test.mjs` fails when those lists
 * disagree. Exported because the copied command and the row's File task
 * button file the same task. */
export function pageTaskHandoff({
  page,
  assessment,
  asset,
  validity,
}: {
  page: PageIdentity;
  assessment: PageDecisionMarkdownAssessment;
  asset: Pick<AssetInfo, "id" | "displayName" | "domain">;
  validity?: RecommendationValidity;
}) {
  const key = page.page.trim();
  if (!key) return null;
  return {
    asset: asset.id,
    kind: "page" as const,
    key,
    rule: assessment.kind || assessment.lane,
    title: `${LANE_IMPERATIVE[assessment.lane]} ${page.path}`,
    summary: `From the Notice saved page decision for ${asset.id}: ${assessment.label}. Original suggested step: ${assessment.action}${assessment.repair ? `. Also: ${assessment.repair}` : ""}`,
    applicabilityReview: recommendationHandoffCaveat(validity),
    priority: LANE_PRIORITY[assessment.lane],
  };
}

/** The cause as the evidence it points at. A cause is where to look first,
 * never proof of what happened. */
function causeLine(cause: PageDecisionCause): string {
  if (cause.kind === "ranking") return "ranking — average position moved by a full position or more";
  if (cause.kind === "demand") return "demand — impressions moved by a fifth or more";
  if (cause.kind === "release") {
    return `the release recorded ${cause.at}${cause.note ? ` (“${cause.note}”)` : ""}; ranking and impressions held`;
  }
  return "the result page — ranking and impressions held while click-through moved";
}

/** The lane as an order, not a category — a task title is a thing to do. */
const LANE_IMPERATIVE: Record<PageDecisionLane, string> = {
  act: "Act on",
  investigate: "Investigate",
  protect: "Protect",
  wait: "Hold",
};

/** Task priority, 0 highest. Acting and protecting are both time-sensitive: one
 * is losable ground, the other is holdable ground. */
const LANE_PRIORITY: Record<PageDecisionLane, number> = {
  act: 1,
  protect: 1,
  investigate: 2,
  wait: 3,
};

function positionPair(row: SearchPageMover): string {
  if (row.currentPosition === null) return "not reported";
  const previous =
    row.previousPosition === null
      ? "not reported"
      : row.previousPosition.toFixed(1);
  const movement =
    row.positionImprovement === null
      ? ""
      : row.positionImprovement > 0
        ? ` (${row.positionImprovement.toFixed(1)} positions better)`
        : row.positionImprovement < 0
          ? ` (${Math.abs(row.positionImprovement).toFixed(1)} positions worse)`
          : " (unchanged)";
  return `${previous} → ${row.currentPosition.toFixed(1)}${movement}`;
}

function signedPercent(value: number): string {
  if (value > 0) return `+${formatPercent(value)}%`;
  return `${formatPercent(value)}%`;
}

function signedInt(value: number): string {
  if (value > 0) return `+${formatInt(value)}`;
  return formatInt(value);
}

function laneLabel(lane: PageDecisionLane): string {
  if (lane === "act") return "Act next";
  if (lane === "investigate") return "Investigate";
  if (lane === "protect") return "Protect";
  return "Wait";
}
