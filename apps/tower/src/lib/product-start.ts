import { assetTypeOf } from "@noticeos/contract/configuration";
import type { AssetDetailFor } from "@shared/asset-detail-views";
import type { SourceReading } from "@shared/connection-status";
import { pulseAmber } from "@shared/freshness";
import { isGoalPlan, type Audience, type GoalPlan } from "@shared/goal-plan";
import { MAX_GOAL } from "@shared/product-goal";
import { actions, goalMeasurements, goalTopic } from "./goal-measures";
import { asAudience } from "./goal-work";
import { runningChecks } from "@shared/watch-windows";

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

/** A standalone installation keeps the plan beside the goal it was saved with. */
export function productPlanKey(asset: Identity) {
  return productGoalKey(asset) + ":plan";
}
export function readProductPlan(preferences: Preferences, asset: Identity, goal: string): GoalPlan | undefined {
  try {
    const saved = JSON.parse(preferences.read(productPlanKey(asset)) ?? "null") as { goal?: unknown; plan?: unknown } | null;
    return saved?.goal === goal && isGoalPlan(saved.plan) ? saved.plan : undefined;
  } catch { return undefined; }
}

type Snapshot = Pick<AssetDetailFor<"sources">, "asset" | "ga4Config" | "metrics" | "freshness" | "watches" | "productEvidence" | "osTimeZone">
  & Partial<Pick<AssetDetailFor<"sources">, "performance" | "executive">>;

export interface ProductStart {
  purpose: string;
  goal: string;
  /** Who the suggested goal is for. */
  audience: Audience;
  evidence: string;
  next: string;
  access: string | null;
  partial: boolean;
}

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
  signals = productSignals(data, nowMs), audience?: Audience): ProductStart {
  const { asset, watches } = data;
  const { reportTime, stale, journey, action, metric, feedback, failed } = signals;
  const website = assetTypeOf(asset) === "website";
  const purpose = journey?.steps.at(-1)?.label ?? action?.purpose ??
    (website ? "Find what to do next" : "Finish a first session");
  const known = journey?.goal ?? (action ? `Increase ${action.value} over the next 28 days` : null);
  const traffic = known ? null : goalMeasurements(data, nowMs).usable
    .map(item => item.baseline.measure).find(measure => measure === "gsc/clicks" || measure === "ga4/active_users");
  const proposal = known ?? (traffic === "gsc/clicks" ? "Get more visits from Google search over the next 28 days" :
    traffic ? "Get more visitors over the next 28 days" :
    website ? "Make the main action easier to find on a phone" : "Help new users finish their first session");
  const suggested: Audience = known || traffic ? "Everyone" : website ? "People on phones" : "First-time visitors";
  const aim = audience ?? (saved ? "Everyone" : suggested);
  const where = asAudience[aim], apart = aim === "Everyone" ? "" : ` ${where}`;
  const goal = saved ?? proposal;
  const basedOn = journey ? `Your saved journey “${journey.label}” ends at “${purpose}”.`
    : metric ? `The latest daily report counted ${metric.last24h} ${metric.name.replaceAll("_", " ")}.`
    : action ? `Your analytics setup lists ${action.value} as a useful action.`
    : traffic ? `${traffic === "gsc/clicks" ? "Google Search Console" : "Google Analytics"} has enough history to measure this.`
    : `Suggested from the product type · ${website ? "Website" : "App"}.`;
  const start = website ? "the home page" : "the first screen";
  const access = accessState(readings, !!reportTime || !!traffic);
  const partial = stale || access !== null || readings.some(row => row.kind === "not-connected");
  const plan = { purpose, goal, audience: suggested, access, partial };
  if (runningChecks(watches.open).length) return { ...plan, evidence: "A change is already being measured.",
    next: "Check its result before proposing another change to the same experience." };
  if (failed) return { ...plan, evidence: `The latest daily report counted ${failed.last24h} ${failed.name.replaceAll("_", " ")}.`,
    next: "Check which user actions the failures affect before trying an improvement." };
  if (feedback) return { ...plan, evidence: `The latest daily report counted ${feedback} negative responses.`,
    next: "Group those responses by where people got stuck and check the most common problem first." };
  if (stale) return { ...plan, evidence: "The last daily report is out of date.",
    next: "Check the reporting connection before using its numbers to choose a change." };
  const topic = goalTopic(goal);
  if (topic?.noun.startsWith("search")) return { ...plan, evidence: basedOn,
    next: `Search for this product ${where}. Does each result say what people will find?` };
  if (topic?.noun === "visitors") return { ...plan, evidence: basedOn,
    next: `Open the page most visitors land on ${where}. Is the next step clear?` };
  if (saved && saved !== proposal) return { ...plan, evidence: basedOn,
    next: /\bbookings?\b/iu.test(saved)
      ? `Check the booking form ${where}. Is anything missing before the confirmation step?`
      : `Try the action once from ${start}${apart}. Does it appear exactly once in the next report?` };
  if (journey && journey.steps.length > 1) return { ...plan, evidence: basedOn,
    next: `Check how many people reached “${purpose}” after “${journey.steps.at(-2)?.label}” in the last 28 days.` };
  if (metric && metric.avg7d !== null && metric.last24h !== null && metric.last24h < metric.avg7d) {
    return { ...plan, evidence: `${basedOn} The seven-day average was ${metric.avg7d.toFixed(1)}.`,
      next: `Try to ${purpose.toLowerCase()} ${where}. Check for a broken step before drawing conclusions from one day.` };
  }
  return { ...plan, evidence: basedOn, next: action
    ? `Check whether someone can ${purpose.toLowerCase()} from ${start}${apart} and confirm it counts once.`
    : `Check ${start} ${where}. Can ${aim === "Returning visitors" ? "someone" : "a new visitor"} tell what to do next without scrolling?` };
}
