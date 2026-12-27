import { isAmber } from "@shared/freshness";
import type { AssetCard } from "@shared/wall";
import { WORK_POLL_CADENCE_HOURS, type WorkPayload } from "@shared/work";
import { watchResultText } from "@shared/watch-windows";
import { useBrowserRuntime, useCanEditWorkspace, useOwnerPreferences } from "@/lib/browser-context";
import { browserOwnerKey } from "@/lib/browser-owner";
import { WEEK_MS, WeeklyReview, type WeeklyIdea, type WeeklyResult } from "./WeeklyReview";

interface Inputs {
  assets: readonly AssetCard[];
  work: WorkPayload | undefined;
  nowMs: number;
}

// Only discretionary changes compete here. Keep maintenance, approvals,
// live investigations and work already in progress out of the comparison.
function proposals({ assets, work, nowMs }: Inputs): WeeklyIdea[] {
  if (!work?.capturedAt || Date.parse(work.capturedAt) > nowMs ||
    isAmber(nowMs, work.capturedAt, WORK_POLL_CADENCE_HOURS) ||
    work.projects.some(p => !p.ok || p.counts.waiting === null)) return [];

  const products = new Map(assets.map(asset => [asset.id, asset]));
  const choices = work.projects.flatMap(project => {
    const product = products.get(project.asset);
    if (!product || product.status !== "live" || product.senseOnly || product.openError || product.watches?.open) return [];
    const item = project.ready.find(row =>
      (row.issueType === "feature" || (row.issueType === "task" && row.changeClass === "feature")) &&
      row.status === "open" && row.priority > 0 && !row.assignee && !row.closedAt && !row.deferUntil &&
      !row.choices && !project.waiting.some(request => request.id === row.id));
    if (!item) return [];
    return [{ item, product }];
  });

  return choices.sort((a, b) => a.item.priority - b.item.priority).slice(0, 3).map(({ item, product }) => ({
    id: JSON.stringify([product.id, item.id, item.createdAt]),
    task: { id: item.id, project: product.id },
    product: product.displayName,
    title: item.title,
    reason: item.card?.note?.trim() || "Ready to start. Suggested from its priority in Ntasks.",
    revisit: "Revisit if customers ask for this change or a new result supports it.",
  }));
}

function recentResults({ assets, nowMs }: Inputs): WeeklyResult[] {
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

export function HomeWeeklyReview(props: Inputs) {
  const preferences = useOwnerPreferences();
  const editable = useCanEditWorkspace();
  const { owner } = useBrowserRuntime();
  return <WeeklyReview key={browserOwnerKey(owner)} preferences={preferences} readOnly={!editable}
    ideas={proposals(props)} results={recentResults(props)} nowMs={props.nowMs} />;
}
