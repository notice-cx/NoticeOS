import type { AssetCard } from "@shared/wall";
import { tasksOutdated } from "@shared/task-age";
import type { WorkItem, WorkPayload } from "@shared/work";
import { useWork } from "@/hooks/useWork";
import { useCustomerServer } from "@/lib/browser-context";
import { workOutdated } from "@/lib/work-age";

export interface WaitingRow {
  item: WorkItem;
  project: string;
  asset: string;
}

export function waitingRows(work?: WorkPayload) {
  return (work?.projects ?? []).filter(project => project.ok).flatMap(project =>
    project.waiting.filter(item => !item.choice && item.status !== "closed")
      .map(item => ({ item, project: project.name, asset: project.asset }))).sort(byWaitingUrgency);
}

/** Epoch ms of a task's last activity; unknown sorts LAST, because "we have no
 * timestamp" is not the same claim as "this has waited longest". */
function updatedMs(item: WorkItem): number {
  const parsed = item.updatedAt ? Date.parse(item.updatedAt) : Number.NaN;
  return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed;
}

/**
 * Gate first, then priority, then oldest.
 *
 * A gate is HOLDING work out of the ready queue until the operator answers,
 * so it leads regardless of its own priority. After that it is the task
 * database's own ranking, and age breaks the tie — the thing that has waited
 * longest is the thing most likely to have been forgotten.
 */
export function byWaitingUrgency(a: WaitingRow, b: WaitingRow): number {
  const gate = Number(b.item.issueType === "gate") - Number(a.item.issueType === "gate");
  if (gate !== 0) return gate;
  if (a.item.priority !== b.item.priority) return a.item.priority - b.item.priority;
  return updatedMs(a.item) - updatedMs(b.item);
}

// A product report can predate the task connection. A fresh report from the
// board can fill missing work, without overriding an existing product count.
// These pages give the board's tasks no age, so a customer's first answer after
// a night away stays out until the next one brings what Ntasks says now.
export function useRecentWork(enabled: boolean, now: number) {
  const customer = useCustomerServer();
  const work = useWork({ enabled, watch: false });
  if (!enabled || work.isError || !work.data?.capturedAt || workOutdated(work, now, !customer)
    || tasksOutdated(work.data.capturedAt, now, customer)) return;
  return work.data;
}

export function withReportedWork(cards: AssetCard[], work?: WorkPayload): AssetCard[] {
  if (!work?.capturedAt) return cards;
  const { capturedAt } = work;
  const projects = new Map(work.projects.filter(p => p.ok).map(p => [p.asset, p]));
  return cards.map(card => {
    const project = projects.get(card.id);
    if (card.work || !project) return card;
    return { ...card, work: { ...project.counts, capturedAt, priorities: project.priorities } };
  });
}
