import { agentOutcome, agentReport } from "./agents/agent-report";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/PageHeader";
import { EmptyState } from "@/components/EmptyState";
import { RouteLoading } from "@/components/RouteLoading";
import { ConnectNtasks, TaskHubUnavailable } from "@/components/TaskSourceSection";
import { PageAnswer } from "@/components/surface/PageAnswer";
import { eyebrowClass } from "@/components/surface/SectionLabel";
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
import { cn } from "@/lib/utils";
import { ConnectedAgentWork } from "./agents/ConnectedAgentWork";
import { PANEL, WorkerRows } from "./agents/agent-panels";

/** Model activity from a dedicated server-side statistics read. */
export function AgentsRoute() {
  const read = useAgentWork();
  const needsNtasks = useNeedsNtasks();
  return (
    <div className="mx-auto flex w-full max-w-[1400px] flex-col gap-4 p-4 md:p-6">
      <PageHeader title="Agents" actions={read.live && !needsNtasks && read.work ? (
        <Button asChild variant="outline" className="rounded-lg"><Link to="/tasks">Review tasks →</Link></Button>
      ) : null} />
      {!read.live ? (
        <div className={PANEL}><EmptyState title="Not available in the read-only snapshot" hint="Open Agents in the local Notice app." /></div>
      ) : needsNtasks ? (
        <ConnectNtasks surface="agents" />
      ) : read.projects === 0 && !read.pending && !read.failed ? (
        <TaskHubUnavailable />
      ) : read.work === null ? (
        read.pending ? <RouteLoading /> : <div className={PANEL}><EmptyState title="Couldn't read any task project" hint={read.broken.join(", ")} /></div>
      ) : (
        <AgentsBoard work={read.work} broken={read.broken} complete={read.complete} failed={read.failed} />
      )}
    </div>
  );
}

function AgentsBoard({ work, broken, complete, failed }: {
  work: AgentStats; broken: readonly string[]; complete: boolean; failed: boolean;
}) {
  const now = useNow();
  const wall = useWall();
  const snapshot = useWork({ watch: false });
  const presentation = agentReport(work);
  const outcome = agentOutcome(work);
  const change = outcome.count - outcome.before;
  const weekly = work.velocity.weeks.some(week => week.total > 0);
  return (
    <>
      <StatusBanner open={broken.length > 0} severity="warn" subject="agents:projects"
        lead={`${broken.length} ${broken.length === 1 ? "project" : "projects"} could not be read`}>
        {broken.join(", ")}: their work is missing from every figure below.
      </StatusBanner>
      <StatusBanner open={failed} severity="warn" subject="agents:refresh" lead="Couldn't refresh agent statistics">
        Showing the last successful read.
      </StatusBanner>
      <ConnectedAgentWork nowMs={now} work={snapshot.data} failed={failed || snapshot.isError} />
      <div data-surface-hero="" className="mt-2 border-t border-border pt-5">
        <PageAnswer
          className="items-center [&_h2]:text-lg [&_dt]:text-xs [&_dd]:text-base"
          answer={presentation.answer}
          detail={complete ? change === 0 ? "Unchanged from the previous week"
            : `${formatInt(Math.abs(change))} ${change > 0 ? "more" : "fewer"} than the previous week (${formatInt(outcome.before)})` : undefined}
          figures={presentation.figures}
          marks={{ "data-agents-answer": "" }}
        />
      </div>
      <div className="@container flex flex-col gap-4">
        <div className={cn("grid gap-4 empty:hidden", weekly && work.workers.length > 0 && "@min-[68rem]:grid-cols-[minmax(0,1fr)_minmax(0,1.35fr)]")}>
          {weekly ? (
            <section aria-label="Velocity" className={PANEL}>
              <header className="flex flex-wrap items-baseline justify-between gap-3">
                <h2 className={cn("m-0", eyebrowClass)}>Tasks closed each week</h2>
                <span className="text-xs text-muted-foreground">{broken.length > 0 ? "last 8 weeks · some projects are missing" : "last 8 weeks"}</span>
              </header>
              <StackedWeeks weeks={work.velocity.weeks} keys={work.velocity.keys} names={work.velocity.names} unit="tasks"
                ariaLabel="Tasks closed a week, by model" className="min-h-44" />
            </section>
          ) : null}
          {work.workers.length > 0 ? <WorkerRows workers={work.workers} /> : null}
        </div>
        <FactoryModule cards={wall.data?.assets ?? []} work={snapshot.data ?? null} nowMs={now} />
      </div>
    </>
  );
}

export default AgentsRoute;
