import { currencyMinorDigits } from "@noticeos/contract/money";
import { CHECK_RESULTS, MICROS, withoutResult, type AttemptCounts, type CheckResult, type CostSum, type ValueTotals } from "@noticeos/contract/notice-value";
import type { NoticeRun, NoticeRunPayload } from "@shared/notice-value";
import { formatInt, formatMoney, formatPeriodMonthYear } from "@/lib/format";

const CENTS = { cents: true } as const;

export const countOf = (count: number, one: string, many: string): string => `${formatInt(count)} ${count === 1 ? one : many}`;

/** A cost to the cent. One that is smaller says so, because it is not zero. */
export function formatCost(micros: number, currency: string): string {
  const shown = formatMoney(micros / MICROS, currency, CENTS);
  return micros > 0 && shown === formatMoney(0, currency, CENTS)
    ? `Under ${formatMoney(1 / 10 ** (currencyMinorDigits(currency) ?? 2), currency, CENTS)}` : shown;
}

/** The sum in one state, one amount per currency; "None" when no charge has it. */
export function costInState(cost: CostSum, state: "billed" | "pending"): string {
  return cost.amounts.flatMap((amount) => amount[state] === null ? [] : [formatCost(amount[state], amount.currency)]).join(" + ") || "None";
}

/** Every part of a sum in words: "$1.50 billed and $0.40 expected". */
export function costText(cost: CostSum): string {
  const parts = [
    ...(["billed", "pending"] as const).flatMap((state) =>
      cost.amounts.some((amount) => amount[state] !== null) ? [`${costInState(cost, state)} ${state === "billed" ? "billed" : "expected"}`] : []),
    ...(cost.unavailable > 0 ? [countOf(cost.unavailable, "charge not available", "charges not available")] : []),
  ];
  return parts.join(" and ") || "None recorded";
}

const RESULT_WORDS: Record<CheckResult, string> = {
  improved: "improved", worse: "worse", missed: "goal not met", unclear: "no clear result", unmeasured: "could not be measured",
};

export function resultsText(totals: Pick<ValueTotals, "results" | "measuring" | "unchecked">): string {
  return [
    ...(withoutResult(totals) ? ["No result"] : CHECK_RESULTS.filter((result) => totals.results[result] > 0)
      .map((result) => `${formatInt(totals.results[result])} ${RESULT_WORDS[result]}`)),
    ...(totals.measuring > 0 ? [`${formatInt(totals.measuring)} still measuring`] : []),
    ...(totals.unchecked > 0 ? [`${formatInt(totals.unchecked)} without a check`] : []),
  ].join(" · ");
}

export const attemptCount = (counts: AttemptCounts): number => counts.done + counts.failed + counts.running + counts.unconfirmed;

export function workText({ runs, searches }: Pick<ValueTotals, "runs" | "searches">): string {
  return [
    ...(attemptCount(runs) > 0 ? [countOf(attemptCount(runs), "run", "runs") + (runs.failed > 0 ? `, ${formatInt(runs.failed)} failed` : "")] : []),
    ...(attemptCount(searches) > 0 ? [countOf(attemptCount(searches), "search request", "search requests")
      + (searches.failed > 0 ? `, ${formatInt(searches.failed)} failed` : "")] : []),
  ].join(" · ") || "None recorded";
}

export function hasRecord(totals: ValueTotals): boolean {
  return totals.cost.amounts.length > 0 || totals.cost.unavailable > 0 || !withoutResult(totals)
    || totals.measuring + totals.unchecked + attemptCount(totals.runs) + attemptCount(totals.searches) > 0;
}

export function runCostText({ basis, cost }: Pick<NoticeRun, "basis" | "cost">): string {
  if (basis === "recorded") return costText(cost);
  return basis === "waiting" ? "No result yet" : basis === "not-split" ? "Not split by run" : "Not available";
}

/** Why the run has the cost it shows. */
export function runCostReason({ run, period, modelUsage }: NoticeRunPayload): string {
  const month = formatPeriodMonthYear(period);
  if (run.basis === "recorded") return "Recorded costs that name this run.";
  if (run.basis === "waiting") return "This run has no result yet, so its cost is not known.";
  if (run.basis === "not-split") return `No charge names this run. Model usage for ${month} is ${costText(modelUsage)} in all, and it is not split by run.`;
  return `No charge names this run, and no model usage is recorded for ${month}. The cost is unknown, not zero.`;
}
