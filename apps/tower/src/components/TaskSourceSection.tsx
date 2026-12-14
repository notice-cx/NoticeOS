import { ArrowRight, FolderOpen } from "lucide-react";
import { Link } from "react-router-dom";

import {
  TASK_SOURCES_PATH,
  TASK_SNAPSHOTS,
  taskSourceConnection,
  type TaskSourcePayload,
} from "@shared/task-source";
import { IntegrationLogo } from "@/components/IntegrationLogo";
import { StateChip } from "@/components/StateChip";
import { Button } from "@/components/ui/button";
import { useNow } from "@/hooks/useNow";
import { useTaskSource } from "@/hooks/useTaskSource";

// Hub availability never controls whether Tasks exists; reads and writes
// keep their own failures.

export function TaskSourceRows({ payload, nowMs, anchor = "task-source-status" }: {
  payload: TaskSourcePayload;
  nowMs: number;
  anchor?: string;
}) {
  return (
    <section id={anchor} aria-label="Task database" className="flex flex-col gap-2">
      {payload.sources.map((status) => {
        const kind = taskSourceConnection(status, nowMs);
        const label = kind === "not-connected" ? "No projects" : kind === "collecting" ? "Waiting for first read" :
          kind === "overdue" ? "Stale" : kind === "failing" ? "Unavailable" : "Available";
        const tone = kind === "failing" ? "critical" : kind === "overdue" || kind === "not-connected" ? "caution" :
          kind === "working" ? "affirmative" : "na";
        return (
          <div key={status.id} className="flex flex-wrap items-center gap-3" data-task-hub-state={kind}>
            <span className="font-medium">Task database</span>
            <StateChip tone={tone} label={label} subject={`tasks:${status.id}`} />
            <span className="text-sm text-muted-foreground tabular-nums">{status.projects} {status.projects === 1 ? "project" : "projects"}</span>
            {status.failing > 0 && kind !== "failing" ? <span className="text-sm text-warn tabular-nums">{status.failing} unavailable</span> : null}
          </div>
        );
      })}
    </section>
  );
}

/** Status lives beside Task projects in Settings, separate from providers. */
export function TaskSourceSection() {
  const { data, isError } = useTaskSource();
  const now = useNow();
  return data ? <TaskSourceRows payload={data} nowMs={now} /> : (
    <StateChip tone={isError ? "caution" : "na"} label={isError ? "Task database status unavailable" : "Checking task database"} subject={`tasks:${TASK_SNAPSHOTS}`} />
  );
}

/** Only rendered before a connection or project is available. A failed
 * refresh with known work keeps its own view and recovery action. */
function ProjectSetup({ title, detail, projects = false }: {
  title: string;
  detail: string;
  projects?: boolean;
}) {
  return (
    <section aria-labelledby="work-setup" data-task-hub-unavailable={projects ? "" : undefined}
      className="@container/setup mx-auto mt-2 w-full max-w-4xl overflow-hidden rounded-panel border bg-card md:mt-8">
      <div className="grid @2xl/setup:grid-cols-[1fr_36%]">
        <div aria-hidden className="relative grid min-h-32 place-items-center overflow-hidden bg-accent-soft text-accent-text @2xl/setup:order-last">
          <svg viewBox="0 0 340 230" preserveAspectRatio="xMidYMid slice" className="absolute inset-0 size-full" fill="none" stroke="currentColor">
            {Array.from({ length: 18 }, (_, i) => (
              <path key={i} opacity=".26" d={`M-20 ${10 + i * 8} C110 ${-22 + i * 18} 111 115 170 115 S221 ${278 - i * 20} 360 ${228 - i * 9}`} />
            ))}
          </svg>
          <div className="relative grid size-20 place-items-center rounded-full border border-current/20 bg-card outline-1 outline-offset-8 outline-dashed outline-current/50">
            {projects ? <FolderOpen className="size-8" /> : <IntegrationLogo provider="ntasks" size="large" />}
          </div>
        </div>
        <div className="min-w-0 p-6 [overflow-wrap:anywhere] @2xl/setup:p-10">
          <h2 id="work-setup" className="text-balance text-2xl font-semibold leading-tight tracking-tight">{title}</h2>
          <p className="mt-3 max-w-md text-pretty leading-relaxed text-muted-foreground">{detail}</p>
          <Button asChild className="mt-6 h-auto min-h-11 max-w-full whitespace-normal px-4 py-2 text-sm">
            <Link to={TASK_SOURCES_PATH}>
              {projects ? "Manage task projects" : "Set up Ntasks"} <ArrowRight aria-hidden />
            </Link>
          </Button>
        </div>
      </div>
    </section>
  );
}

export function ConnectNtasks({ surface = "tasks" }: { surface?: "tasks" | "agents" }) {
  return surface === "agents" ? (
    <ProjectSetup title="Follow your agents’ work"
      detail="Connect Ntasks to see what shipped, what’s in progress and which decisions need you." />
  ) : (
    <ProjectSetup title="Bring your tasks into Notice"
      detail="Connect Ntasks to review requests, assign work and track progress across products." />
  );
}

export function TaskHubUnavailable() {
  return <ProjectSetup projects title="No task projects available"
    detail="Check which Ntasks projects this workspace can reach and how they link to your products." />;
}
