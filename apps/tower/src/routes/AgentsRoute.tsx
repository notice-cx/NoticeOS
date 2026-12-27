import { agentOutcome, agentReport, sameDayNote, sameDayOf } from "./agents/agent-report";
import { Button } from "@/components/ui/button";
import { CONNECTED_AGENTS_ITEM } from "@/components/nav-items";
import { PageHeader } from "@/components/PageHeader";
import { EmptyState } from "@/components/EmptyState";
import { RouteLoading } from "@/components/RouteLoading";
import { ConnectNtasks, TaskHubUnavailable } from "@/components/TaskSourceSection";
import { PageAnswer } from "@/components/surface/PageAnswer";
import { eyebrowClass } from "@/components/surface/SectionLabel";
import { SectionPair } from "@/components/surface/SectionLayout";
import { StatusBanner } from "@/components/surface/StatusBanner";
import { StackedWeeks } from "@/components/viz/StackedWeeks";
import { useAgentWork } from "@/hooks/useAgentWork";
import { useNow } from "@/hooks/useNow";
import { useWall } from "@/hooks/useWall";
import { useWork } from "@/hooks/useWork";
import { FactoryModule } from "@/routes/home/FactoryModule";
import { useNeedsNtasks } from "@/hooks/useTaskService";
import { type AgentStats } from "@noticeos/contract/agent-stats";
import { Link } from "react-router-dom";
import { formatInt } from "@/lib/format";
import { useHasConnectedAgents, useVerifiedDemoMode } from "@/lib/browser-context";
import { cn } from "@/lib/utils";
import { ConnectedAgentWork } from "./agents/ConnectedAgentWork";
import { PANEL, WorkerRows } from "./agents/agent-panels";
import { WorkHistory } from "./agents/WorkHistory";

/** Model activity from a dedicated server-side statistics read. */
export function AgentsRoute() {
  const read = useAgentWork();
  const needsNtasks = useNeedsNtasks();
  const connects = useHasConnectedAgents();
  const now = useNow();
  return (
    <div className="workspace-page">
      <PageHeader title="Agents" actions={<>
        {connects ? <Button asChild variant="outline" className="rounded-lg"><Link to={CONNECTED_AGENTS_ITEM.to}>Connect an agent</Link></Button> : null}
        {read.live && !needsNtasks && read.work ? (
          <Button asChild variant="outline" className="rounded-lg"><Link to="/tasks">Review tasks →</Link></Button>
        ) : null}
      </>} />
      {/* Runs are stored in Notice, so they show without a task source too. */}
      {connects ? <WorkHistory nowMs={now} tasks={!needsNtasks} /> : null}
      {!read.live ? (
        <div className={PANEL}><EmptyState title="Live task data is unavailable" /></div>
      ) : needsNtasks ? (
        <ConnectNtasks surface="agents" />
      ) : read.projects === 0 && !read.pending && !read.failed ? (
        <TaskHubUnavailable />
      ) : read.work === null ? (
        read.pending ? <RouteLoading /> : <div className={PANEL}><EmptyState title="Couldn't read any task project" hint={read.broken.join(", ")} /></div>
      ) : (
        <AgentsBoard work={read.work} broken={read.broken} complete={read.complete} failed={read.failed} assignments={!connects} />
      )}
    </div>
  );
}

function AgentsBoard({ work, broken, complete, failed, assignments }: {
  work: AgentStats; broken: readonly string[]; complete: boolean; failed: boolean;
  /** Whether to list current assignments: the work history already does. */
  assignments: boolean;
}) {
  const now = useNow();
  const wall = useWall();
  const snapshot = useWork({ watch: false });
  const presentation = agentReport(work);
  const outcome = agentOutcome(work);
  // The sample includes only seven days. Empty earlier buckets from the
  // statistics calculation do not establish that nobody closed a task.
  const sample = useVerifiedDemoMode();
  const change = !sample && complete && outcome.before !== null ? outcome.count - outcome.before : null;
  const weekly = !sample && work.velocity.weeks.some(week => week.total > 0);
  // Most tasks created and closed the same day are work an agent filed as it
  // started it, so the weeks say how many of their closes these are.
  const sameDay = sameDayNote(work.velocity.weeks);
  const weeks = work.velocity.weeks.map(week => {
    const count = sameDayOf(week);
    return count === null ? week : { ...week, note: `${formatInt(count)} created and closed the same day` };
  });
  return (
    <>
      <StatusBanner open={broken.length > 0} severity="warn" subject="agents:projects"
        lead={`${broken.length} ${broken.length === 1 ? "project" : "projects"} could not be read`}>
        {broken.join(", ")}: their work is missing from every figure below.
      </StatusBanner>
      <StatusBanner open={failed} severity="warn" subject="agents:refresh" lead="Couldn't refresh agent statistics">
        Showing the last successful read.
      </StatusBanner>
      {assignments ? <ConnectedAgentWork nowMs={now} work={snapshot.data} failed={failed || snapshot.isError} /> : null}
      <SectionPair>
        <div data-surface-hero="">
          <PageAnswer
            className="items-center [&_h2]:text-xl [&_dt]:text-xs [&_dd]:text-lg"
            answer={presentation.answer}
            detail={change !== null && outcome.before !== null ? change === 0 ? "Unchanged from the previous week"
              : `${formatInt(Math.abs(change))} ${change > 0 ? "more" : "fewer"} than the previous week (${formatInt(outcome.before)})` : undefined}
            figures={presentation.figures}
            marks={{ "data-agents-answer": "" }}
          />
        </div>
        <FactoryModule cards={wall.data?.assets ?? []} work={snapshot.data ?? null} nowMs={now} />
      </SectionPair>
      {weekly && (
        <section aria-label="Velocity" className={PANEL}>
          <header className="flex flex-wrap items-baseline gap-3">
            <h2 className={cn("m-0", eyebrowClass)}>Tasks closed each week</h2>
            <span className="text-xs text-muted-foreground">{broken.length > 0 ? "last 8 weeks · some projects are missing" : "last 8 weeks"}</span>
            {sameDay && <span data-agents-same-day="" className="text-xs text-muted-foreground">{sameDay}</span>}
          </header>
          <StackedWeeks weeks={weeks} keys={work.velocity.keys} names={work.velocity.names} unit="tasks"
            ariaLabel="Tasks closed a week, by model" className="min-h-44" />
        </section>
      )}
      {work.workers.length > 0 && <details>
        <summary className="-mx-2 cursor-pointer rounded-control px-2 py-3 text-sm font-semibold hover:bg-muted">
          Model details <span className="ml-1 text-muted-foreground tabular-nums">{formatInt(work.workers.length)}</span>
        </summary>
        <WorkerRows workers={work.workers} className="pt-3 [&>h2]:sr-only" />
      </details>}
    </>
  );
}

export default AgentsRoute;
