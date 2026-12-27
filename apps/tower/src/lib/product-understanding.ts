import type { AssetDetailFor } from "@shared/asset-detail-views";
import type { SourceReading } from "@shared/connection-status";
import { pulseAmber } from "@shared/freshness";
import type { Audience } from "@shared/goal-plan";
import type { ProductSuggestion } from "./next-work";
import { formatCalendarDate } from "./format";
import { deniedSource, productGoalKey, productSignals, productStart, type ProductStart } from "./product-start";

import { appliesTo, correctionCheck, describeWork, pauseConflicts, queuedTasks } from "@shared/correction-effects";
import { activeCorrection, correctionEnd, corrections, isCorrection, type Correction } from "@shared/product-goal";
import { runningChecks } from "@shared/watch-windows";
export { audiences, corrections, type Correction } from "@shared/product-goal";

type Product = AssetDetailFor<"sources"> | AssetDetailFor<"overview">;

export function correctionKey(asset: Product["asset"], goal: string) {
  return productGoalKey(asset) + ":corrections:" + JSON.stringify(goal);
}

// A correction selects a bounded inspection. Stored prose is only ever historical context.
export function readCorrections(raw: string | null): Correction[] {
  try {
    const rows = JSON.parse(raw ?? "[]");
    return Array.isArray(rows) ? rows.filter(row =>
      Number.isSafeInteger(row?.at) && row.at > 0 && row.at < 8e15 && isCorrection(row)) : [];
  } catch { return []; }
}

const date = (at: string | number) => new Date(at).toISOString().slice(0, 10);
type Observation = { source: string; day: string; detail: string };
type Plan = ProductStart & { inspectionOnly?: true; note?: string };

export function understandProduct(data: Product, readings: SourceReading[], now: number, goal: string | null,
  history: Correction[], suggestion: ProductSuggestion | null = null, audience?: Audience) {
  const signals = productSignals(data, now);
  const start = productStart(data, readings, now, goal, signals, audience);
  const { reportTime, stale, metric, feedback, failed } = signals;
  const code = data.productEvidence?.code;
  const observations: Observation[] = [];
  const currentCode = code && !pulseAmber(now, code.generatedAt) && Date.parse(code.generatedAt) <= now;
  if (code && Number.isFinite(Date.parse(code.generatedAt))) {
    const status = (value: boolean | null) => value === null ? "unknown" : value ? "passed" : "failed";
    observations.push({ source: "Code checks", day: date(code.generatedAt),
      detail: `Build ${status(code.build)} · Tests ${status(code.tests)}${currentCode ? "" : " · Out of date"}` });
  }
  if (reportTime && Number.isFinite(Date.parse(reportTime))) {
    const day = date(reportTime);
    if (stale) observations.push({ source: "Daily report", day, detail: "Out of date" });
    if (metric) observations.push({ source: "Use", day, detail: `${metric.last24h} ${metric.name.replaceAll("_", " ")}` +
      (metric.avg7d === null ? "" : ` · Daily average ${metric.avg7d.toFixed(1)} over seven days`) });
    if (feedback != null) observations.push({ source: "Customer feedback", day, detail: `${feedback} negative responses` });
    if (failed) observations.push({ source: "Daily checks", day, detail: `${failed.last24h} ${failed.name.replaceAll("_", " ")}` });
  }
  if ("decisions" in data) {
    const decision = data.decisions.find(row => row.kind === "finding" && Date.parse(row.decidedAt) <= now &&
      data.executive?.items.some(item => item.key === row.key));
    const finding = data.executive?.items.find(item => item.key === decision?.key);
    if (decision && finding) observations.push({ source: "Past decision", day: date(decision.decidedAt),
      detail: decision.status === "dismissed" ? `Set aside · ${finding.summary}` : `Marked for review · ${finding.summary}` });
  }

  const active = activeCorrection(history, now);
  const tasks = queuedTasks(data);
  const { paused, continuing } = pauseConflicts(active, tasks ?? []);
  // Work for other people keeps its place as the next check.
  const relevant = !!active && (!suggestion || appliesTo(active, describeWork(data, suggestion.source)));
  const denied = deniedSource(readings);
  const check = (next = start.next, evidence = start.evidence): Plan => ({ ...start, next, evidence, inspectionOnly: true });
  const correctedCheck = active && correctionCheck(active);
  function advise(): Plan {
    if (denied) return check(`Check access to ${denied.label} before relying on its reports.`,
      "Past readings can’t confirm what’s happening now.");
    if (runningChecks(data.watches.open).length && !suggestion?.separateInspection) return check();
    if (currentCode && (code.build === false || code.tests === false)) return check(
      "Identify which customer actions the failed check affects before planning improvements.",
      code.build === false ? "The latest build failed." : "The latest tests failed.");
    if (failed || stale) return check();
    if (active && correctedCheck && relevant) {
      const evidence = `Your correction on ${formatCalendarDate(date(active.at))} · ${corrections[active.reason].label}.`;
      return { ...check(correctedCheck, evidence), note: active.note };
    }
    if (feedback && metric && metric.last24h !== null && metric.avg7d !== null && metric.last24h > metric.avg7d) {
      return check("Check which customers reported trouble and whether they could finish.",
        `${metric.last24h} ${metric.name.replaceAll("_", " ")} exceeded the weekly average. Customers also reported problems.`);
    }
    return feedback ? check() : start;
  }
  const advice = advise();
  // A fresh incident still needs attention when an owner is correcting an interpretation.
  const work = suggestion?.mode === "protect" || (!advice.inspectionOnly && !advice.access) ? suggestion : null;
  const plan = work ? { ...advice, next: work.success, evidence: work.evidence,
    ...(work.separateInspection ? { inspectionOnly: true as const } : {}) } : advice;
  return {
    observations, plan, work, active,
    // An incident, a lost source or work for other people can come first. The correction's own check still waits its turn.
    later: plan.next === correctedCheck ? null : correctedCheck,
    until: active ? date(correctionEnd(active)) : null,
    paused, continuing, tasks: "handoffTasks" in data ? tasks ? "read" as const : "unread" as const : "elsewhere" as const,
    agent: {
      instruction: work ? `${work.title} ${plan.next} ${work.stop}`
        : plan.note ? `${plan.next} The person who corrected this wrote: “${plan.note}”` : plan.next,
      canPublish: false as const,
    },
  };
}
export type ProductReview = ReturnType<typeof understandProduct>;

/** What saving a correction would change, from the same rules that apply it once saved. */
export function compareReviews(before: ProductReview, after: ProductReview) {
  return {
    next: after.plan.next === before.plan.next ? null : after.plan.next,
    later: after.later, until: after.until, tasks: after.tasks, paused: after.paused, continuing: after.continuing,
    resumed: before.paused.filter(task => !after.paused.some(({ taskId }) => taskId === task.taskId)),
  };
}
