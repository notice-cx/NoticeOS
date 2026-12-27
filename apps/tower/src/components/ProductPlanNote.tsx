import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { activeChoices, offeredUnderPlan, revisitDay, type PlanChoice } from "@shared/weekly-plan";
import type { AssetDetailFor } from "@shared/asset-detail-views";
import type { WorkPayload } from "@shared/work";
import type { ProductSuggestion } from "@/lib/next-work";
import { useBrowserRuntime } from "@/lib/browser-context";

/** What the owner chose for this product this week, from the task board this
 * page already reads: it asks for nothing itself. */
export function useProductPlan(productId: string, nowMs: number): { choice: PlanChoice; revisit: string } | null {
  const { api, queries } = useBrowserRuntime();
  const { data } = useQuery<WorkPayload>({ queryKey: ["work"], queryFn: ({ signal }) => api.fetchWork(signal), enabled: false }, queries);
  const chosen = activeChoices(data?.weeklyPlan, nowMs).find(item => item.productId === productId);
  return chosen ? { choice: chosen.choice, revisit: data!.weeklyPlan!.revisit } : null;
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
    {plan.choice === "focus" ? `In focus until ${until}.` : `${plan.choice === "hold" ? "On hold" : "Stopped"} until ${until}.`}
    {waiting && ` “${waiting}” waits until then.`}
    {plan.choice !== "focus" && " Fixes, incidents and maintenance keep running."}{" "}
    <Link className="font-medium underline underline-offset-4" to="/">Weekly review</Link>
  </p>;
}
