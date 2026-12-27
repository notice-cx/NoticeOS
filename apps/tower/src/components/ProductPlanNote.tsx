import { Link } from "react-router-dom";
import { PLAN_HOLDS } from "@noticeos/contract/portfolio-selection";
import { activeChoices, offeredUnderPlan, revisitDay, type PlanChoice } from "@shared/weekly-plan";
import type { AssetDetailFor } from "@shared/asset-detail-views";
import { useWeeklyPlan } from "@/hooks/useWeeklyPlan";
import type { ProductSuggestion } from "@/lib/next-work";

/** What the owner chose for this product this week. */
export function useProductPlan(productId: string, nowMs: number): { choice: PlanChoice; revisit: string } | null {
  const plan = useWeeklyPlan();
  const chosen = activeChoices(plan, nowMs).find(item => item.productId === productId);
  return chosen ? { choice: chosen.choice, revisit: plan!.revisit } : null;
}

/** The suggestion the week's choice still allows. An alert or a warning is
 * about customers being affected, so no choice hides it. */
export function plannedSuggestion(data: AssetDetailFor<"overview">, work: ProductSuggestion | null, choice: PlanChoice | undefined) {
  if (!work) return null;
  const risk = work.source.kind === "alert" ||
    !!data.executive?.items.some(item => item.key === work.source.key && item.kind === "warning");
  return offeredUnderPlan(work, risk, choice) ? work : null;
}

export function ProductPlanNote({ plan, waiting }: { plan: NonNullable<ReturnType<typeof useProductPlan>>; waiting?: string }) {
  const until = revisitDay(plan.revisit);
  return <p className="max-w-3xl break-words text-sm text-muted-foreground">
    {plan.choice === "focus" ? `You put this product first until ${until}.`
      : `${PLAN_HOLDS[plan.choice]} ${waiting ? `“${waiting}” waits until ${until}.` : `That ends on ${until}.`}`}{" "}
    <Link className="font-medium underline underline-offset-4" to="/">Weekly review</Link>
  </p>;
}
