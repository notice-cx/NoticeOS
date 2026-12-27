import { useState } from "react";
import type { AssetCard, WallPayload } from "@shared/wall";
import type { PlanChange } from "@shared/weekly-plan";
import type { WorkPayload } from "@shared/work";
import { watchResultText } from "@shared/watch-windows";
import { ApiError } from "@/lib/api";
import { useBrowserRuntime, useCanEditWorkspace } from "@/lib/browser-context";
import { browserOwnerKey } from "@/lib/browser-owner";
import { improvementReady, usePortfolioNext } from "@/routes/assets/portfolio-next";
import { useAgentsNext } from "./useAgentsNext";
import { WEEK_MS, WeeklyReview, type WeeklyResult } from "./WeeklyReview";

interface Inputs {
  wall: WallPayload;
  /** The products Home lists. The comparison also covers the ones it hides. */
  assets: readonly AssetCard[];
  work: WorkPayload | undefined;
  /** The tasks are too old to offer one. The saved plan still stands. */
  outdated: boolean;
  nowMs: number;
}

function recentResults({ assets, nowMs }: Pick<Inputs, "assets" | "nowMs">): WeeklyResult[] {
  return assets.flatMap(asset => {
    const check = asset.watches?.latest;
    if (!check?.outcome || !check.closedAt || asset.status !== "live") return [];
    const closed = Date.parse(check.closedAt);
    if (!Number.isFinite(closed) || closed > nowMs || closed <= nowMs - WEEK_MS) return [];
    const verdict: WeeklyResult["verdict"] = check.outcome === "ship_confirmed" ? (check.effect?.proven ? "met" : "unproven") :
      check.outcome === "kill_confirmed" ? "missed" : "unclear";
    return [{ id: check.id, product: asset.displayName, closed, verdict, goalComparison: check.goalComparison,
      detail: check.goalComparison ? check.ref : `${watchResultText(check) ?? "Result recorded"} · ${check.ref}.` }];
  }).sort((a, b) => b.closed - a.closed).slice(0, 3);
}

const refusals: Record<string, string> = {
  plan_changed: "Someone changed the plan since this page read it. Check it and choose again.",
  nothing_to_undo: "Someone changed the plan since this page read it. Check it and choose again.",
  week_ended: "The week this plan was for has ended. Check the new week and choose again.",
  asset_not_found: "This product is no longer in the workspace.",
};

function taskTitle(work: WorkPayload | undefined, id: string): string | undefined {
  for (const project of work?.projects ?? []) {
    const task = [...project.inProgress, ...project.ready, ...project.recentlyClosed].find(row => row.id === id);
    if (task) return task.title;
  }
}

export function HomeWeeklyReview(props: Inputs) {
  const { owner } = useBrowserRuntime();
  return <SharedReview key={browserOwnerKey(owner)} {...props} />;
}

function SharedReview({ wall, assets, work, outdated, nowMs }: Inputs) {
  const editable = useCanEditWorkspace();
  const { api, queries } = useBrowserRuntime();
  const [open, setOpen] = useState(false);
  const plan = work?.weeklyPlan;
  const agents = useAgentsNext(plan, nowMs, open && editable);
  // Every product's overview is read only for a review somebody opened.
  const { compared } = usePortfolioNext({ wall, nowMs, enabled: open });
  const products = assets.filter(card => card.status !== "retired" && !card.senseOnly);

  async function save(change: PlanChange) {
    if (!plan) return;
    try {
      const next = await api.saveWeeklyPlan({ ...change, week: plan.week, expect: plan.version });
      // A board read that left before the save would bring the old plan back.
      await queries.cancelQueries({ queryKey: ["work"] });
      queries.setQueryData<WorkPayload>(["work"], old => old && { ...old, weeklyPlan: next });
      // The task change that follows reports its own failure: the plan stands either way.
      void agents.follow(plan, next);
    } catch (error) {
      throw new Error(error instanceof ApiError && refusals[error.code ?? ""] || "Couldn’t save the plan. Try again.");
    } finally {
      void queries.invalidateQueries({ queryKey: ["work"] });
    }
  }
  return <WeeklyReview products={products.map(({ id, displayName }) => ({ id, name: displayName }))} compared={open ? compared : null}
    ready={!outdated && improvementReady(work, products)} results={recentResults({ assets, nowMs })} nowMs={nowMs}
    readOnly={!editable || !plan} plan={plan} save={save} agents={editable && plan ? agents : undefined}
    titleOf={id => taskTitle(work, id)} onOpen={setOpen} />;
}
