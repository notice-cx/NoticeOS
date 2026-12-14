import { useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { ArrowRight, CheckCircle2, CircleAlert, Clock3, RotateCcw } from "lucide-react";
import { taskPath } from "@/lib/task-path";
import { cn } from "@/lib/utils";
import { isAmber } from "@shared/freshness";
import { WORK_POLL_CADENCE_HOURS, type WorkItem, type WorkPayload } from "@shared/work";
import type { WallIssue } from "@/lib/wall-issues";
import { Button, buttonVariants } from "@/components/ui/button";
import { ProductCover } from "@/components/ProductCover";

export interface WaitingRow {
  item: WorkItem;
  project: string;
  asset: string;
}

function identity({ asset, item }: WaitingRow) {
  // A new proposal or newly observed version requires fresh attention even
  // if the owner put the previous version aside on this visit.
  return JSON.stringify([asset, item.id, item.updatedAt, item.title, item.choices]);
}

interface FocusProps {
  rows: WaitingRow[];
  work?: WorkPayload;
  failed: boolean;
  issues: WallIssue[];
  destination: (issue: WallIssue) => string;
  nowMs: number;
}

interface Focus {
  label: string;
  asset?: string;
  title: string;
  detail?: string | null;
  to: string | null;
  action: string | null;
  urgent?: boolean;
  hold?: string;
  related?: WaitingRow[];
  evidence?: string;
  wait?: string;
}

function todayFocus({ work, failed, issues, rows, nowMs, destination }: FocusProps, later: Set<string>): Focus {
  const urgent = issues.find(issue => issue.severity === "error");
  const warning = issues.find(issue => issue.severity === "warn");
  const issue = (problem: WallIssue) => ({
    label: problem.site, asset: problem.assets.length === 1 ? problem.assets[0] : undefined,
    title: problem.line, to: destination(problem),
    action: "Review problem", urgent: problem.severity === "error",
    detail: problem.conditions.includes("rollback-failure")
      ? "Recovery failed. Check the affected product before making another change." : null,
  });
  if (urgent) return issue(urgent);
  const missing = !work?.projects.length || work.projects.some(project => !project.ok || project.counts.waiting === null);
  const old = Date.parse(work?.capturedAt ?? "") > nowMs || isAmber(nowMs, work?.capturedAt, WORK_POLL_CADENCE_HOURS);
  if (failed || old || missing) {
    return {
      label: "Decisions", title: failed ? "Couldn’t check your decisions" :
        old && work?.capturedAt ? "The last task update is out of date" : "Some decisions may be missing",
      detail: "Check the latest requests before choosing what to do.",
      to: "/tasks?view=waiting", action: "Check requests",
    };
  }
  const row = rows.find(candidate => !later.has(identity(candidate)));
  if (row) {
    const { item, project, asset } = row;
    const suggestion = item.choices?.options.find(option => option.recommended);
    const related = item.parent ? rows.filter(other =>
      other.asset === asset && other.item.id !== item.id && other.item.parent === item.parent) : [];
    const gate = item.issueType === "gate";
    return {
      label: project, asset, title: item.choices?.question || item.title,
      detail: suggestion?.label, evidence: suggestion?.detail, related,
      wait: gate ? "This change waits for your approval." : "The request stays open until you answer.",
      // A work snapshot has no proposal version. Only the task page can
      // retrieve the current proposal, check authority and record an answer.
      to: taskPath(item.id, asset), action: gate ? "Review approval" : "Review decision",
      hold: identity(row),
    };
  }
  if (warning) return issue(warning);
  const count = work?.projects.reduce((sum, project) => sum + (project.counts.waiting ?? 0), 0) ?? 0;
  if (count > rows.length) return {
    label: "More requests", title: "Check the remaining decisions", detail: "Only part of your list was available here.",
    to: "/tasks?view=waiting", action: "Open decisions",
  };
  if (rows.length) return {
    label: "Pending", title: "You left these decisions for later",
    detail: "They’re still in your list. No answer was sent.", to: "/tasks?view=waiting", action: "Open decisions",
  };
  return { label: "Up to date", title: "Nothing needs your decision", detail: null, to: null, action: null };
}

export function Today(props: FocusProps) {
  const [later, setLater] = useState(new Set<string>());
  const location = useLocation();
  const focus = todayFocus(props, later);
  const Icon = focus.urgent ? CircleAlert : focus.to ? Clock3 : CheckCircle2;
  const hold = focus.hold;
  const split = Boolean(hold && focus.detail);
  return <section aria-labelledby="today-title" className={cn(
    "grid min-w-0 overflow-hidden rounded-2xl bg-card ring-1 ring-inset [overflow-wrap:anywhere]",
    focus.asset && "@3xl:grid-cols-[24%_minmax(0,1fr)]",
    focus.urgent ? "ring-error/40" : hold ? "ring-primary/25" : "ring-border",
  )}>
    {focus.asset && <ProductCover id={focus.asset} name={focus.label} className="h-20 @sm:h-28 @3xl:row-span-2 @3xl:h-auto" />}
    <div className={cn("grid min-w-0 items-center gap-5 p-5 sm:p-7", split && "@5xl:grid-cols-[1.15fr_1fr] @5xl:gap-x-7")}>
      <div className="min-w-0" aria-live="polite" aria-atomic="true">
        <div className="flex flex-wrap items-center gap-3 text-sm font-medium">
          <span className={cn("inline-flex items-center gap-1.5 rounded-tag px-2 py-1 text-xs",
            focus.urgent ? "bg-error-soft text-error" : hold ? "bg-accent-soft text-accent-text" : "bg-muted text-muted-foreground")}>
            <Icon aria-hidden className="size-3.5" />
            {focus.urgent ? "Needs attention" : hold ? "Your decision" : "Today"}
          </span>
          <span className="min-w-0 font-semibold">{focus.label}</span>
        </div>
        <h2 id="today-title" className="mt-3 max-w-3xl text-balance text-2xl font-semibold leading-tight tracking-tight sm:text-3xl">{focus.title}</h2>
        {!split && focus.detail && <p className="mt-3 max-w-2xl text-base">{focus.detail}</p>}
        {!split && focus.wait && <p className="mt-2 text-sm text-muted-foreground">{focus.wait}</p>}
      </div>
      {split && <div className="min-w-0 rounded-xl bg-accent-soft p-4 @5xl:col-start-2 @5xl:row-span-2 @5xl:row-start-1 @5xl:p-5">
        <p className="text-xs font-medium text-accent-text">Recommended</p>
        <p className="mt-1 text-base font-semibold">{focus.detail}</p>
        {focus.evidence && <p className="mt-2 text-sm leading-relaxed">{focus.evidence}</p>}
        <p className="mt-3 text-sm text-muted-foreground">{focus.wait}</p>
      </div>}
      {focus.to && <div className="flex min-w-0 flex-wrap items-center gap-3">
        <Link className={buttonVariants({ className: "h-10 px-4" })} to={focus.to}
          state={{ returnTo: location.pathname + location.search }}>{focus.action}<ArrowRight aria-hidden /></Link>
        {hold && <Button variant="outline" className="h-10 px-4" onClick={() => setLater(old => new Set(old).add(hold))}>Leave pending</Button>}
        {props.rows.some(row => later.has(identity(row))) &&
          <Button variant="ghost" className="h-10" onClick={() => setLater(new Set())}><RotateCcw aria-hidden />Show pending again</Button>}
      </div>}
    </div>
    {!!focus.related?.length && <details className="mx-5 border-t border-border py-3 text-sm sm:mx-7">
      <summary className="cursor-pointer py-1 font-medium text-muted-foreground">Related decisions ({focus.related.length})</summary>
      {focus.related.map(({ item, asset }) => <Link key={item.id} className="block py-2 underline"
        to={taskPath(item.id, asset)}>{item.choices?.question || item.title}</Link>)}
    </details>}
  </section>;
}
