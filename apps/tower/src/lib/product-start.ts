import { assetTypeOf } from "@noticeos/contract/configuration";
import type { AssetDetailFor } from "@shared/asset-detail-views";
import type { SourceReading } from "@shared/connection-status";
import { pulseAmber } from "@shared/freshness";
import { MAX_GOAL } from "@shared/product-goal";

type Identity = { id: string; createdAt: string };
type Preferences = { read(key: string): string | null };
export { MAX_GOAL };

/** Scope the draft to an asset lifetime as well as the browser's verified owner. */
export function productGoalKey({ id, createdAt }: Identity) {
  return "product-goal:" + JSON.stringify([id, createdAt]);
}

export function readProductGoal(preferences: Preferences, asset: Identity) {
  const saved = preferences.read(productGoalKey(asset))?.trim();
  return saved && saved.length <= MAX_GOAL ? saved : null;
}

type Snapshot = Pick<AssetDetailFor<"sources">, "asset" | "ga4Config" | "metrics" | "freshness" | "watches" | "productEvidence">;

export interface ProductStart {
  purpose: string;
  goal: string;
  evidence: string;
  next: string;
  access: string | null;
  partial: boolean;
}

// Only known actions can supply a direction. Growing a counter like "errors"
// or guessing at the meaning of a custom event would be a harmful default.
const actions = [
  { pattern: /^(?:sign_?ups?|registrations?)$/, value: "signups", purpose: "Create an account" },
  { pattern: /^(?:purchase|order)s?$/, value: "completed orders", purpose: "Buy a product" },
  { pattern: /^(?:(?:route|file|guide|app)_)?downloads?$/, value: "downloads", purpose: "Download a resource" },
  { pattern: /^(?:(?:source|recipe|item)_)?saves?$/, value: "saves", purpose: "Save something for later" },
  { pattern: /^(?:brief_)?exports?$/, value: "exports", purpose: "Export work" },
  { pattern: /^(?:subscriptions?|subscribes?)$/, value: "subscriptions", purpose: "Subscribe" },
];

export function deniedSource(readings: SourceReading[]) {
  return readings.find(row => row.provider && row.kind !== "not-applicable" && row.kind !== "not-using" &&
    (row.site?.failure?.failure === "access" || row.site?.failure?.code === "google_oauth_revoked"));
}

function accessState(readings: SourceReading[], hasReport: boolean) {
  const sources = readings.filter(row => row.provider && row.kind !== "not-applicable" && row.kind !== "not-using");
  const denied = deniedSource(sources);
  const behind = sources.find(row => row.kind === "overdue");
  const broken = sources.find(row => row.kind === "failing");
  const working = sources.filter(row => row.kind === "working");
  const partial = working.some(row => row.site?.incomplete || row.site?.missing || row.site?.overdue);
  if (denied) return denied.site?.failure?.code === "google_oauth_revoked"
    ? `${denied.label} access was revoked. Reconnect to use it again.`
    : `${denied.label} denied access. Check its permissions.`;
  if (behind) return `${behind.label} is overdue. Its older numbers are excluded.`;
  if (broken) return `${broken.label} is unavailable. Check its connection in Data sources.`;
  if (partial) return "Some reports are incomplete. Wait for a full comparison before judging a change.";
  if (working.length > 0 || hasReport) return null;
  if (sources.some(row => row.kind === "unknown")) return "Source status is still unknown.";
  if (sources.some(row => row.kind !== "not-connected")) return "Waiting for the first reports.";
  return "No connected reports yet.";
}

export function productSignals({ ga4Config, metrics, freshness, productEvidence }: Snapshot, nowMs: number) {
  const reportTime = productEvidence?.reportedAt ?? freshness.pulseReceivedAt;
  const stale = !!reportTime && (pulseAmber(nowMs, reportTime) || Date.parse(reportTime) > nowMs);
  const report = reportTime && !stale ? metrics.filter(m => m.last24h !== null) : [];
  const journey = ga4Config.journeys?.find(item => item.status === "active" && item.kind === "funnel");
  const action = actions.find(item => report.some(m => item.pattern.test(m.name)) ||
    ga4Config.valueEvents?.some(name => item.pattern.test(name)));
  const metric = action && report.find(m => action.pattern.test(m.name));
  const counts = report.filter(m => /^(?:negative_feedback|complaints)$/.test(m.name)).map(m => m.last24h);
  if (reportTime && !stale && productEvidence?.negativeFeedback != null) counts.push(productEvidence.negativeFeedback);
  // An aggregate can include the per-page responses. Never add them twice.
  const feedback = counts.length ? Math.max(...counts.map(n => n ?? 0)) : null;
  const failed = report.find(m => /^(?:tests_failed|failed_builds)$/.test(m.name) && (m.last24h ?? 0) > 0);
  return { reportTime, stale, journey, action, metric, feedback, failed };
}

/** An inspection suggestion only. Never creates work, changes tracking, or authorizes a release. */
export function productStart(data: Snapshot, readings: SourceReading[], nowMs: number, saved: string | null,
  signals = productSignals(data, nowMs)): ProductStart {
  const { asset, watches } = data;
  const { reportTime, stale, journey, action, metric, feedback, failed } = signals;
  const website = assetTypeOf(asset) === "website";
  const purpose = journey?.steps.at(-1)?.label ?? action?.purpose ??
    (website ? "Find what to do next" : "Finish a first session");
  const proposal = journey?.goal ?? (action ? `Increase ${action.value} over the next 28 days` :
    website ? "Make the main action easier to find on a phone" : "Help new users finish their first session");
  const goal = saved ?? proposal;
  const basedOn = journey ? `Your saved journey “${journey.label}” ends at “${purpose}”.`
    : metric ? `The latest daily report counted ${metric.last24h} ${metric.name.replaceAll("_", " ")}.`
    : action ? `Your analytics setup lists ${action.value} as a useful action.`
    : `Suggested from the product type · ${website ? "Website" : "App"}.`;
  const start = website ? "the home page" : "the first screen";
  const access = accessState(readings, !!reportTime);
  const partial = stale || access !== null || readings.some(row => row.kind === "not-connected");
  const plan = { purpose, goal, access, partial };
  if (watches.open.length) return { ...plan, evidence: "A change is already being measured.",
    next: "Check its result before proposing another change to the same experience." };
  if (failed) return { ...plan, evidence: `The latest daily report counted ${failed.last24h} ${failed.name.replaceAll("_", " ")}.`,
    next: "Check which user actions the failures affect before trying an improvement." };
  if (feedback) return { ...plan, evidence: `The latest daily report counted ${feedback} negative responses.`,
    next: "Group those responses by where people got stuck and check the most common problem first." };
  if (stale) return { ...plan, evidence: "The last daily report is out of date.",
    next: "Check the reporting connection before using its numbers to choose a change." };
  if (saved && saved !== proposal) return { ...plan, evidence: basedOn,
    next: /\bbookings?\b/iu.test(saved)
      ? "Check the booking form on a phone. Is anything missing before the confirmation step?"
      : `Start on ${start}. Find the first action that counts toward this goal and check whether it’s recorded.` };
  if (journey && journey.steps.length > 1) return { ...plan, evidence: basedOn,
    next: `Check how many people reached “${purpose}” after “${journey.steps.at(-2)?.label}” in the last 28 days.` };
  if (metric && metric.avg7d !== null && metric.last24h !== null && metric.last24h < metric.avg7d) {
    return { ...plan, evidence: `${basedOn} The seven-day average was ${metric.avg7d.toFixed(1)}.`,
      next: `Try to ${purpose.toLowerCase()} on a phone. Check for a broken step before drawing conclusions from one day.` };
  }
  return { ...plan, evidence: basedOn, next: action
    ? `Check whether someone can ${purpose.toLowerCase()} from ${start} and confirm it counts once.`
    : `Check ${start} on a phone. Can a new visitor tell what to do next without scrolling?` };
}
