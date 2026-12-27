import { useState } from "react";
import { isAmber } from "@shared/freshness";
import type { AssetCard } from "@shared/wall";
import { isImprovement, type PlanChange, type WeeklyPlan } from "@shared/weekly-plan";
import { WORK_POLL_CADENCE_HOURS, type WorkPayload } from "@shared/work";
import { OUTCOME_WORDS } from "@/lib/agents-week";
import { ApiError } from "@/lib/api";
import { useBrowserRuntime, useCanEditWorkspace } from "@/lib/browser-context";
import { browserOwnerKey } from "@/lib/browser-owner";
import { useAgentsNext } from "./useAgentsNext";
import { WEEK_MS, WeeklyReview, type WeeklyIdea, type WeeklyResult } from "./WeeklyReview";

interface Inputs {
  assets: readonly AssetCard[];
  work: WorkPayload | undefined;
  nowMs: number;
}

// Only improvements compete here. A product with an open problem or a running
// comparison has none to offer, and a list that is late or incomplete offers
// none for anybody, because the order between products would be a guess.
function products({ assets, work, nowMs }: Inputs): WeeklyIdea[] {
  const current = !!work?.capturedAt && Date.parse(work.capturedAt) <= nowMs &&
    !isAmber(nowMs, work.capturedAt, WORK_POLL_CADENCE_HOURS) &&
    !work.projects.some(p => !p.ok || p.counts.waiting === null);
  const projects = new Map(current ? work.projects.map(project => [project.asset, project]) : []);

  return assets.filter(product => product.status === "live" && !product.senseOnly).map(product => {
    const project = projects.get(product.id);
    const blocked = product.openError ? "An open problem comes first."
      : product.watches?.open ? "A change is being measured, so improvements wait for its result." : null;
    const item = blocked ? undefined : project?.ready.find(row => isImprovement(row) &&
      row.status === "open" && !row.assignee && !row.closedAt && !row.deferUntil &&
      !row.choices && !project.waiting.some(request => request.id === row.id));
    const link = (row: { id: string; title: string }) => ({ id: row.id, title: row.title, project: product.id });
    return { priority: item?.priority ?? Infinity, idea: {
      id: JSON.stringify([product.id, item?.id, item?.createdAt]),
      productId: product.id,
      product: product.displayName,
      title: item?.title ?? null,
      ...(item ? { task: { id: item.id, project: product.id } } : {}),
      reason: item ? item.card?.note?.trim() || "Ready to start. Suggested from its priority in Ntasks."
        : blocked ?? (!current ? "Its tasks can’t be compared until the task list is complete and up to date."
          : project ? "No improvement is ready to start." : "No task project is connected."),
      started: project?.inProgress.filter(isImprovement).map(link) ?? [],
      keeps: [...project?.inProgress ?? [], ...project?.ready ?? []].find(row => !isImprovement(row))?.title,
    } };
  }).sort((a, b) => a.priority === b.priority ? 0 : a.priority - b.priority).map(({ idea }) => idea);
}

function recentResults({ assets, nowMs }: Inputs): WeeklyResult[] {
  return assets.flatMap(asset => {
    const check = asset.watches?.latest;
    if (!check?.outcome || !check.closedAt || asset.status !== "live") return [];
    const closed = Date.parse(check.closedAt);
    if (!Number.isFinite(closed) || closed > nowMs || closed <= nowMs - WEEK_MS) return [];
    const verdict: WeeklyResult["verdict"] = check.outcome === "ship_confirmed" ? "met" :
      check.outcome === "kill_confirmed" ? "missed" : "unclear";
    return [{ id: check.id, product: asset.displayName, closed, verdict, goalComparison: check.goalComparison,
      detail: check.goalComparison ? check.ref : `${OUTCOME_WORDS[check.outcome]} · ${check.ref}.` }];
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

function SharedReview(props: Inputs) {
  const editable = useCanEditWorkspace();
  const { api, queries } = useBrowserRuntime();
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState<WeeklyPlan>();
  const read = props.work?.weeklyPlan;
  // The board's next read can still carry the plan from before this page's own save.
  const plan = saved && read && saved.week === read.week && saved.version > read.version ? saved : read;
  const agents = useAgentsNext(plan, props.nowMs, open && editable);

  async function save(change: PlanChange) {
    if (!plan) return;
    try {
      const next = await api.saveWeeklyPlan({ ...change, week: plan.week, expect: plan.version });
      setSaved(next);
      // The task change that follows reports its own failure: the plan stands either way.
      void agents.follow(plan, next);
    } catch (error) {
      throw new Error(error instanceof ApiError && refusals[error.code ?? ""] || "Couldn’t save the plan. Try again.");
    } finally {
      void queries.invalidateQueries({ queryKey: ["work"] });
    }
  }
  return <WeeklyReview ideas={products(props)} results={recentResults(props)} nowMs={props.nowMs}
    readOnly={!editable || !plan} plan={plan} save={save} agents={editable && plan ? agents : undefined}
    titleOf={id => taskTitle(props.work, id)} onOpen={setOpen} />;
}
