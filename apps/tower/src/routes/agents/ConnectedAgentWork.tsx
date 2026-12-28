import { Activity, ArrowRight, ArrowUpRight, CircleAlert, CircleHelp } from "lucide-react";
import { useId } from "react";
import { Link } from "react-router-dom";
import { actorIdentity } from "@notice-cx/ntasks-ui/actors";
import { TASK_BLOCKING_DEPENDENCIES } from "@noticeos/contract/task-gate";
import { ageMs, formatAge } from "@shared/freshness";
import type { WorkItem, WorkPayload } from "@shared/work";
import type { AssetCard } from "@shared/wall";
import { AgentMark } from "@/components/AgentMark";
import { ProductCover } from "@/components/ProductCover";
import { PropertyFavicon } from "@/components/PropertyFavicon";
import { ReadingColumn } from "@/components/surface/SectionLayout";
import { Button } from "@/components/ui/button";
import { useCachedSite } from "@/hooks/useSiteIcons";
import { useCustomerServer, useVerifiedDemoMode } from "@/lib/browser-context";
import { taskPath } from "@/lib/task-path";
import { cn } from "@/lib/utils";
import { tasksOutdated } from "@shared/task-age";
import { PANEL } from "./agent-panels";

interface Props {
  work?: Pick<WorkPayload, "capturedAt" | "projects">;
  nowMs: number;
  failed: boolean;
}

interface Assignment {
  item: WorkItem;
  decision?: WorkItem;
  asset: string;
  product: string;
  site: AssetCard | null;
  age: number | null;
}

function AssignmentRow({ row, stale }: { row: Assignment; stale: boolean }) {
  const { item, decision, age, product, asset } = row;
  const titleId = useId();
  const active = !stale && item.status === "in_progress";
  const StatusIcon = stale ? CircleHelp : active ? Activity : CircleAlert;
  const status = stale ? "Status unknown" : active ? "In progress" : decision ? "Waiting for you" : "Blocked";
  return <li className="min-w-0 wrap-anywhere">
    <Link to={taskPath(item.id, asset)} aria-label={decision ? "Open task" : undefined}
      aria-describedby={decision ? titleId : undefined}
      className="group grid w-fit max-w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-[min(0.75rem,3.2vw)] gap-y-2 rounded-control p-3 hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-ring">
      <span className="col-span-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        <span className={cn("inline-flex items-center gap-1.5 font-semibold",
          stale ? "text-muted-foreground" : active ? "text-healthy" : "text-warn")}>
          <StatusIcon aria-hidden className="size-4 shrink-0" />{status}
        </span>
        {age !== null && <span className="text-muted-foreground">{age < 60_000 ? "Updated just now" : `Updated ${formatAge(age)} ago`}</span>}
      </span>
      {row.site ? <PropertyFavicon domain={asset} displayName={product} icons={row.site.icons} className="size-[min(2.5rem,12.5vw)] self-start rounded-control text-sm" />
        : <ProductCover id={asset} name={product} className="size-[min(2.5rem,12.5vw)] min-h-0 self-start rounded-control [&_[data-initial]]:text-base" />}
      <span className="min-w-0" id={titleId}>
        <span className="block text-xs font-medium text-muted-foreground">{product}</span>
        <span className="mt-0.5 block text-base font-semibold leading-snug tracking-tight group-hover:underline">{item.title}</span>
      </span>
      <ArrowUpRight aria-hidden className="size-[min(1rem,5vw)] text-muted-foreground group-hover:text-foreground" />
    </Link>
    {decision && <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3 pb-3">
      <span className="min-w-0 text-sm text-secondary-foreground">{decision.choices?.question || decision.title}</span>
      <Button variant="outline" asChild className="h-auto min-h-11 max-w-full gap-2 whitespace-normal py-2 text-accent-text">
        <Link to={taskPath(decision.id, asset)} aria-describedby={titleId}>Review decision<ArrowRight aria-hidden /></Link>
      </Button>
    </div>}
  </li>;
}

function AgentAssignments({ agent, rows, stale }: { agent: string; rows: Assignment[]; stale: boolean }) {
  const titleId = useId();
  // Reserve room for a blocker even when this agent has many active tasks.
  const preview = rows.slice(0, 4);
  const held = rows.find(row => row.item.status === "blocked");
  if (held && !preview.includes(held)) preview[preview.length - 1] = held;
  const rest = rows.filter(row => !preview.includes(row));
  const list = (items: Assignment[]) => <ul className="grid min-w-0 gap-1.5">
    {items.map(row => <AssignmentRow key={row.asset + "/" + row.item.id} row={row} stale={stale} />)}
  </ul>;
  return <article aria-labelledby={titleId} className={cn(PANEL, "gap-3")}>
    <h2 id={titleId} className="flex items-center gap-2.5 text-xl font-semibold tracking-tight wrap-anywhere">
      <AgentMark name={agent} />{agent}
    </h2>
    {list(preview)}
    {rest.length > 0 && <details>
      <summary className="cursor-pointer rounded-control px-3 py-3 text-sm font-medium text-accent-text hover:bg-muted">
        View {rest.length} more {rest.length === 1 ? "task" : "tasks"}
      </summary>
      {list(rest)}
    </details>}
  </article>;
}

/** Assignments come from the task board. Only the tool running the agent
 * can confirm a pause, a change in direction or actual spend. */
export function ConnectedAgentWork({ work, failed, nowMs }: Props) {
  const demo = useVerifiedDemoMode();
  const customer = useCustomerServer();
  const siteFor = useCachedSite();
  const stale = failed || tasksOutdated(work?.capturedAt, nowMs, customer)
    || Date.parse(work?.capturedAt ?? "") > nowMs;
  const agents = new Map<string, Assignment[]>();
  for (const project of work?.projects ?? []) {
    if (!project.ok) continue;
    const site = siteFor(project.asset);
    for (const item of [...(project.blocked ?? []), ...project.inProgress]) {
      const actor = item.assignee && actorIdentity(item.assignee);
      if (!actor || actor.kind !== "agent" || !["in_progress", "blocked"].includes(item.status)) continue;
      const age = item.updatedAt && Date.parse(item.updatedAt) <= nowMs ? ageMs(nowMs, item.updatedAt) : null;
      const decision = !stale && item.status === "blocked" ? project.waiting?.find(entry =>
        !entry.closedAt && entry.status !== "closed" && !entry.choice && item.dependencies?.some(edge =>
          edge.id === entry.id && edge.status !== "closed" && TASK_BLOCKING_DEPENDENCIES.includes(edge.type))) : undefined;
      const assignments = agents.get(actor.name) ?? [];
      assignments.push({ item, decision, age, site, product: project.name, asset: project.asset });
      agents.set(actor.name, assignments);
    }
  }
  const missing = work?.projects.some(project => !project.ok);
  if (!agents.size && !failed && !missing) return null;
  for (const rows of agents.values()) {
    rows.sort((a, b) => Number(b.item.status === "in_progress") - Number(a.item.status === "in_progress")
      || Number(!!b.decision) - Number(!!a.decision) || a.item.priority - b.item.priority
      || (a.age ?? Number.MAX_SAFE_INTEGER) - (b.age ?? Number.MAX_SAFE_INTEGER));
  }
  return <section className="@container flex min-w-0 flex-col gap-3" aria-label="Connected agents">
    {stale ? <p role="status" className="text-sm text-warn">Current activity is unknown. Check the agent’s app before starting the same work again.</p>
      : missing && <p role="status" className="text-sm text-warn">Some products could not report their work.</p>}
    <div className={cn("grid min-w-0 items-start gap-6 @5xl:gap-10 empty:hidden",
      agents.size > 1 && "@5xl:grid-cols-2", agents.size > 2 && "@6xl:grid-cols-3")}>
      {[...agents].map(([name, rows]) => <ReadingColumn key={name}>
        <AgentAssignments agent={name} rows={rows} stale={stale} />
      </ReadingColumn>)}
    </div>
    {!demo && agents.size > 0 && <p className="max-w-prose text-sm text-muted-foreground">
      Pause work, change instructions or check costs in the app running the agent. Confirm a pause there before restarting work.
    </p>}
  </section>;
}
