import type { AssetDetailFor } from "@shared/asset-detail-views";
import type { SourceReading } from "@shared/connection-status";
import { pulseAmber } from "@shared/freshness";
import type { NextWork } from "@noticeos/contract/work-selection";
import { formatCalendarDate } from "./format";
import { deniedSource, productGoalKey, productSignals, productStart, type ProductStart } from "./product-start";

type Product = AssetDetailFor<"sources"> | AssetDetailFor<"overview">;
export const audiences = ["Everyone", "First-time visitors", "Returning visitors", "People on phones"] as const;
export const corrections = {
  measurement: {
    label: "The count looks wrong",
    next: "Check whether each completed action counts once before using these numbers.",
  },
  obstacle: {
    label: "People get stuck before finishing",
    next: "Follow the steps to completion. Identify the first place someone can get stuck.",
  },
  timing: {
    label: "This week is unusual",
    next: "Compare with a typical week before suggesting a change.",
  },
};
export type Correction = {
  audience: typeof audiences[number];
  reason: keyof typeof corrections | null;
  at: number;
  previous: string;
};

export function correctionKey(asset: Product["asset"], goal: string) {
  return productGoalKey(asset) + ":corrections:" + JSON.stringify(goal);
}

// A correction selects a bounded inspection. Stored prose is only ever historical context.
export function readCorrections(raw: string | null): Correction[] {
  try {
    const rows = JSON.parse(raw ?? "[]");
    return Array.isArray(rows) ? rows.filter(row => row && audiences.includes(row.audience) &&
      (row.reason === null || (typeof row.reason === "string" && Object.hasOwn(corrections, row.reason))) &&
      typeof row.previous === "string" && Number.isSafeInteger(row.at) && row.at > 0 && row.at < 8e15) : [];
  } catch { return []; }
}

const week = 7 * 86_400_000;
const date = (at: string | number) => new Date(at).toISOString().slice(0, 10);
type Observation = { source: string; day: string; detail: string };
type Plan = ProductStart & { inspectionOnly?: true };

export function understandProduct(data: Product, readings: SourceReading[], now: number, goal: string | null,
  history: Correction[], suggestion: NextWork | null = null) {
  const signals = productSignals(data, now);
  const start = productStart(data, readings, now, goal, signals);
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

  const previous = history.at(-1);
  const active = previous?.reason && previous.at <= now && previous.at + week > now ? previous : null;
  const denied = deniedSource(readings);
  const check = (next = start.next, evidence = start.evidence): Plan => ({ ...start, next, evidence, inspectionOnly: true });
  function advise(): Plan {
    if (denied) return check(`Check access to ${denied.label} before relying on its reports.`,
      "Past readings can’t confirm what’s happening now.");
    if (data.watches.open.length) return check();
    if (currentCode && (code.build === false || code.tests === false)) return check(
      "Identify which customer actions the failed check affects before planning improvements.",
      code.build === false ? "The latest build failed." : "The latest tests failed.");
    if (failed || stale) return check();
    if (active?.reason) {
      const instruction = corrections[active.reason];
      return check(`${active.audience} · ${instruction.next}`, `Your correction on ${formatCalendarDate(date(active.at))} · ${instruction.label}.`);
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
  const plan = work ? { ...advice, next: work.success, evidence: work.evidence } : advice;
  return {
    observations, plan, work, active, until: active ? date(active.at + week) : null,
    agent: { instruction: work ? `${work.title} ${plan.next} ${work.stop}` : plan.next, canPublish: false as const },
  };
}
