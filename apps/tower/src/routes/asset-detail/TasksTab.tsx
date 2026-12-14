import { ArrowUpRight } from "lucide-react";
import { useProductTaskPath } from "@/lib/product-task-links";
import { Link } from "react-router-dom";
import type { AssetDetailFor } from "@shared/asset-detail-views";
import { Button } from "@/components/ui/button";
import { useTaskService } from "@/hooks/useTaskService";
import { useWork } from "@/hooks/useWork";
import { TASKS_ROUTE } from "@/components/nav-items";
import { TASK_SOURCES_PATH } from "@shared/task-source";

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * The Tasks tab: this asset's open work, counted on the server, and the way
 * into its project on the Tasks board, where tasks are read, decided and
 * changed as the person signed in to Ntasks.
 */
export function TasksTab({ data }: { data: AssetDetailFor<"tasks"> }) {
  const toTask = useProductTaskPath();
  const { data: work } = useWork();
  const { data: service } = useTaskService();
  const spoke = (work?.projects ?? []).find((project) => project.asset === data.asset.id) ?? null;
  const key = service?.projects?.find((entry) => entry.asset === data.asset.id)?.project?.logicalKey ?? null;
  const groups = spoke?.ok ? [
    { label: "Waiting for you", rows: spoke.waiting },
    { label: "In progress", rows: spoke.inProgress },
    { label: "Blocked", rows: spoke.blocked },
    { label: "Ready", rows: spoke.ready },
  ] : [];
  const seen = new Set<string>();
  const board = (view?: "waiting") => {
    const query = new URLSearchParams();
    if (key !== null) query.set("project", key);
    if (view) query.set("view", view);
    return query.size === 0 ? TASKS_ROUTE : `${TASKS_ROUTE}?${query}`;
  };
  const open = spoke?.ok ? spoke.counts.open : null;
  const waiting = spoke?.ok ? (spoke.counts.waiting ?? 0) : 0;
  if (work && spoke === null) {
    return (
      <section id="tasks" aria-label="Tasks" className="flex scroll-mt-4 flex-col items-start gap-3 rounded-panel bg-card p-5 ring-1 ring-inset ring-border" data-tasks-unwired="">
        <p className="m-0 text-sm font-medium">No task project for this asset</p>
        <Button asChild size="sm" variant="outline">
          <Link to={TASK_SOURCES_PATH}>Add a task project</Link>
        </Button>
      </section>
    );
  }
  return (
    <section id="tasks" aria-label="Tasks" className="flex scroll-mt-4 flex-col items-start gap-3 rounded-panel bg-card p-5 ring-1 ring-inset ring-border" data-asset-tasks="">
      {open === null ? null : (
        <p className="m-0 text-sm">
          {open === 0 ? "No open tasks." : `${plural(open, "open task")}${waiting > 0 ? `, ${waiting} for you to decide` : ""}.`}
        </p>
      )}
      {groups.map(({ label, rows }) => {
        const unique = (rows ?? []).filter(row => !seen.has(row.id) && seen.add(row.id)).slice(0, 4);
        return unique.length > 0 ? <div key={label} className="w-full">
          <h2 className="mb-1 text-base font-semibold tracking-tight">{label}</h2>
          <ul className="divide-y divide-border">
            {unique.map(row => <li key={row.id}>
              <Link to={toTask(row.id)} className="flex min-h-12 items-center gap-3 rounded-control py-3 pe-3 ps-2 text-sm font-medium outline-none hover:bg-accent-soft focus-visible:ring-2 focus-visible:ring-ring">
                <span className="min-w-0 flex-1 wrap-anywhere">{row.choices?.question || row.title}</span>
                <ArrowUpRight aria-hidden className="size-4 shrink-0 text-accent-text" />
              </Link>
            </li>)}
          </ul>
        </div> : null;
      })}
      <div className="flex flex-wrap gap-2">
        {waiting > 0 ? (
          <Button asChild size="sm">
            <Link to={board("waiting")}>Decide</Link>
          </Button>
        ) : null}
        <Button asChild size="sm" variant={waiting > 0 ? "outline" : "default"}>
          <Link to={board()}>Open in Tasks</Link>
        </Button>
      </div>
    </section>
  );
}
