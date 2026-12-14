import { ArrowUpRight, CircleAlert, CircleDashed, CircleHelp } from "lucide-react";
import { AgentMark } from "@/components/AgentMark";
import { cn } from "@/lib/utils";
import { TASK_BLOCKING_DEPENDENCIES } from "@noticeos/contract/task-gate";
import { ProductCover } from "@/components/ProductCover";
import { Button } from "@/components/ui/button";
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

function updated(age: number | null) {
  if (age === null) return "";
  return age < 60_000 ? " · Updated just now" : ` · Updated ${formatAge(age)} ago`;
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
      return [{ item, waiting: project.waiting, agent: actor.name, age, product: project.name, asset: project.asset }];
    });
  }).sort((a, b) => Number(b.item.status === "blocked") - Number(a.item.status === "blocked")
    || a.item.priority - b.item.priority || (a.age ?? Number.MAX_SAFE_INTEGER) - (b.age ?? Number.MAX_SAFE_INTEGER));
  if (!rows.length && !failed && !work?.projects.some(project => !project.ok)) return null;
  const stale = failed || isAmber(nowMs, work?.capturedAt, WORK_POLL_CADENCE_HOURS)
    || Date.parse(work?.capturedAt ?? "") > nowMs;
  const lead = !stale && rows[0]?.item.status === "blocked" ? rows[0] : null;
  const request = lead?.waiting?.find(entry => !entry.closedAt && entry.status !== "closed" && !entry.choice &&
    lead.item.dependencies?.some(edge => edge.id === entry.id && edge.status !== "closed" && TASK_BLOCKING_DEPENDENCIES.includes(edge.type)));
  const list = (lead ? rows.slice(1) : rows).map(({ item, agent, age, product, asset }) => {
    const stuck = !stale && item.status === "blocked";
    const Icon = stale ? CircleHelp : stuck ? CircleAlert : CircleDashed;
    return (
      <li key={asset + "/" + item.id} className="border-t border-border">
        <Link to={taskPath(item.id, asset)}
          className="group -mx-2 grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 rounded-lg px-2 py-3 text-sm hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-ring sm:grid-cols-[auto_minmax(0,1fr)_auto_auto]">
          <AgentMark name={agent} />
          <span className="min-w-0 wrap-anywhere">
            <span className="block font-medium group-hover:underline">{item.title}</span>
            <span className="mt-1 block text-xs text-muted-foreground">
              {product} · {agent}{updated(age)}
            </span>
          </span>
          <span className={cn("flex items-center gap-1.5 justify-self-start rounded-tag px-2 py-1 text-xs font-medium max-sm:col-start-2 max-sm:row-start-2",
            stale ? "bg-muted text-muted-foreground" : stuck ? "bg-warn-soft text-warn" : "bg-accent-soft text-accent-text")}>
            <Icon aria-hidden className="size-3.5" />
            {stale ? "Status unknown" : stuck ? "Blocked" : "In progress"}
          </span>
          <ArrowUpRight aria-hidden className="size-4 text-muted-foreground" />
        </Link>
      </li>
    );
  });
  return <section className="flex min-w-0 flex-col gap-3" aria-label="Connected agents">
    {stale ? <p role="status" className="text-sm text-warn">Current activity is unknown. Check the agent’s app before starting the same work again.</p>
      : work?.projects.some(project => !project.ok) && <p role="status" className="text-sm text-warn">Some products could not report their work.</p>}
    {lead && <article className="grid overflow-hidden rounded-xl border border-border bg-card md:grid-cols-[minmax(0,1fr)_28%]">
      <ProductCover id={lead.asset} name={lead.product} className="md:col-start-2 md:row-start-1" />
      <div className="min-w-0 p-5 wrap-anywhere sm:p-6">
        <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
          <span className="inline-flex items-center gap-1.5 rounded-tag bg-warn-soft px-2 py-1 text-xs text-warn">
            <CircleAlert className="size-3.5" aria-hidden /> Blocked
          </span>
          {lead.product}
        </div>
        <h2 className="mt-3 text-balance text-xl leading-tight font-semibold tracking-tight sm:text-2xl">{lead.item.title}</h2>
        <p className="mt-2 text-sm text-muted-foreground">{lead.agent}{updated(lead.age)}</p>
        {request && <p className="mt-3 text-sm">Waiting for your decision · {request.choices?.question || request.title}</p>}
        <div className="mt-5 flex flex-wrap items-center gap-3">
          <Button asChild className="h-10 rounded-lg px-4">
            <Link to={taskPath(request?.id ?? lead.item.id, lead.asset)}>
              {request ? "Review decision" : "Review blocked task"}<ArrowUpRight aria-hidden />
            </Link>
          </Button>
          {request && <Button asChild variant="ghost"><Link to={taskPath(lead.item.id, lead.asset)}>Open task</Link></Button>}
        </div>
      </div>
    </article>}
    {list.length > 0 && <div className={cn(PANEL, "gap-2 pb-2 sm:pb-2")}>
      <h2 className="text-sm font-semibold">{lead ? "Other agent work" : "Connected agents"}</h2>
      <ul>{list.slice(0, 3)}</ul>
      {list.length > 3 && <details><summary className="cursor-pointer py-1 text-sm font-medium text-secondary-foreground hover:text-foreground max-sm:min-h-11 max-sm:py-3">
        View {list.length - 3} more {list.length === 4 ? "task" : "tasks"}
      </summary><ul>{list.slice(3)}</ul></details>}
    </div>}
    {rows.length > 0 && <p className="text-sm text-muted-foreground">
      Pause work, change instructions or check costs in the app running the agent. Confirm a pause there before restarting work.
    </p>}
  </section>;
}
