import { Link } from "react-router-dom";
import { actorIdentity } from "@noticeos/contract/actor-names";
import { ageMs, formatAge, isAmber } from "@shared/freshness";
import { WORK_POLL_CADENCE_HOURS, type WorkPayload } from "@shared/work";
import { taskPath } from "@/lib/task-path";
import { PANEL } from "./agent-panels";

interface Props {
  work?: Pick<WorkPayload, "capturedAt" | "projects">;
  nowMs: number;
  failed: boolean;
}

/** A task assignment is the last report from Ntasks. Only the tool running
 * the agent can confirm a pause, a change in direction or actual spend. */
export function ConnectedAgentWork({ work, failed, nowMs }: Props) {
  const rows = (work?.projects ?? []).flatMap(project => {
    if (!project.ok) return [];
    return [...(project.blocked ?? []), ...project.inProgress].flatMap(item => {
      const actor = item.assignee && actorIdentity(item.assignee);
      if (!actor || actor.kind !== "agent" || !["in_progress", "blocked"].includes(item.status)) return [];
      const age = item.updatedAt && Date.parse(item.updatedAt) <= nowMs ? ageMs(nowMs, item.updatedAt) : null;
      return [{ item, agent: actor.name, age, product: project.name, asset: project.asset }];
    });
  }).sort((a, b) => Number(b.item.status === "blocked") - Number(a.item.status === "blocked")
    || a.item.priority - b.item.priority || (a.age ?? Number.MAX_SAFE_INTEGER) - (b.age ?? Number.MAX_SAFE_INTEGER));
  if (!rows.length && !failed && !work?.projects.some(project => !project.ok)) return null;
  const stale = failed || isAmber(nowMs, work?.capturedAt, WORK_POLL_CADENCE_HOURS)
    || Date.parse(work?.capturedAt ?? "") > nowMs;
  const list = rows.map(({ item, agent, age, product, asset }) => (
    <li key={asset + "/" + item.id} className="grid gap-1 border-t border-border py-3 text-sm sm:grid-cols-[1fr_auto] sm:gap-x-5">
      <Link to={taskPath(item.id, asset)} className="break-words font-medium underline-offset-4 hover:underline">{item.title}</Link>
      <span className="text-xs text-muted-foreground">{stale ? "Status unknown" : item.status === "blocked" ? "Blocked" : "In progress"}</span>
      <span className="text-xs text-muted-foreground sm:col-span-2">
        {product} · {agent}{age !== null ? " · Updated " + formatAge(age) + " ago" : ""}
      </span>
    </li>
  ));
  return <section className={PANEL} aria-label="Connected agents">
    <h2 className="text-base font-semibold">Connected agents</h2>
    {stale ? <p role="status" className="text-sm text-warn">Current activity is unknown. Check the agent’s app before starting the same work again.</p>
      : work?.projects.some(project => !project.ok) && <p role="status" className="text-sm text-warn">Some products could not report their work.</p>}
    {list.length > 0 && <>
      <ul>{list.slice(0, 3)}</ul>
      {list.length > 3 && <details><summary className="cursor-pointer text-sm">View {list.length - 3} more tasks</summary>
        <ul>{list.slice(3)}</ul></details>}
      <details>
        <summary className="cursor-pointer text-sm">How to pause work or check costs</summary>
        <p className="mt-2 max-w-prose text-sm text-muted-foreground">Open the task for the latest update. Pause or redirect the agent in the app running it and wait for confirmation there. Ntasks reports task progress. Costs are unknown here.</p>
      </details>
    </>}
  </section>;
}
