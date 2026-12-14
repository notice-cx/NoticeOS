import type { GoalComparison } from "@shared/watch-windows";
import { cn } from "@/lib/utils";

// Direction comes from the registered goal. A drop can be an improvement.
// This describes the observed change, independent of the evaluator's verdict.
export function goalProgress({ actualPct, goalPct }: GoalComparison) {
  if (!Number.isFinite(actualPct) || !Number.isFinite(goalPct) || goalPct === 0) return null;
  const toward = actualPct * Math.sign(goalPct);
  if (toward >= Math.abs(goalPct)) return { state: "met", label: "Goal reached", color: "bg-healthy-soft text-healthy" };
  if (toward > 0) return { state: "partial", label: "Partway to goal", color: "bg-warn-soft text-warn" };
  if (toward < 0) return { state: "regressed", label: "Further from goal", color: "bg-error-soft text-error" };
  return { state: "flat", label: "No change", color: "bg-muted text-muted-foreground" };
}

const signed = new Intl.NumberFormat("en-US", { maximumFractionDigits: 6, signDisplay: "exceptZero" });

export function GoalResult({ comparison }: { comparison: GoalComparison }) {
  const progress = goalProgress(comparison);
  if (!progress) return null;
  const { actualPct, goalPct } = comparison;
  const { state, label, color } = progress;
  return (
    <span data-goal-result={state} className="inline-flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 align-middle text-sm leading-5 tabular-nums">
      <span className={cn("inline-flex items-baseline gap-1.5 rounded-xl px-2.5 py-1 font-medium", color)}>
        <strong className="text-base font-semibold tracking-tight">{signed.format(actualPct)}%</strong>
        <span className="text-xs">{label}</span>
      </span>
      <span className="whitespace-nowrap text-xs font-medium text-muted-foreground">Goal {signed.format(goalPct)}%</span>
    </span>
  );
}
