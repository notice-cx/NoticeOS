import { useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { ArrowRight, CheckCircle2, CircleAlert, Clock3, RotateCcw } from "lucide-react";
import { isAmber } from "@shared/freshness";
import { WORK_POLL_CADENCE_HOURS, type WorkItem, type WorkPayload } from "@shared/work";
import type { WallIssue } from "@/lib/wall-issues";
import { Button, buttonVariants } from "@/components/ui/button";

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
    label: problem.site, title: problem.line, to: destination(problem),
    action: "Review problem", urgent: problem.severity === "error",
    detail: problem.conditions.includes("rollback-failure")
      ? "Recovery failed. Check the affected product before making another change." : null,
  });
  if (urgent) return issue(urgent);
  const missing = !work?.projects.length || work.projects.some(project => !project.ok || project.counts.waiting === null);
  const old = isAmber(nowMs, work?.capturedAt, WORK_POLL_CADENCE_HOURS);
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
      label: project, title: item.choices?.question || item.title,
      detail: suggestion?.label, evidence: suggestion?.detail, related,
      wait: gate ? "This change waits for your approval." : "The request stays open until you answer.",
      // A work snapshot has no proposal version. Only the task page can
      // retrieve the current proposal, check authority and record an answer.
      to: "/tasks/" + encodeURIComponent(item.id), action: gate ? "Review approval" : "Review decision",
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
  return <section aria-labelledby="today-title" className="min-w-0 rounded-xl bg-card p-5 ring-1 ring-inset ring-border sm:p-7">
    <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
      <Icon aria-hidden className={focus.urgent ? "size-4 text-error" : "size-4 text-muted-foreground"} />
      Today <span className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">· {focus.label}</span>
    </div>
    <div aria-live="polite" aria-atomic="true" className="mt-3 max-w-3xl [overflow-wrap:anywhere]">
      <h2 id="today-title" className="line-clamp-3 text-balance text-2xl font-semibold tracking-tight sm:text-3xl">{focus.title}</h2>
      {focus.detail && <p className="mt-3 text-base">{hold && <strong>Recommended · </strong>}{focus.detail}</p>}
      {focus.evidence && <p className="mt-1 text-sm text-muted-foreground">{focus.evidence}</p>}
      {focus.wait && <p className="mt-2 text-sm text-muted-foreground">{focus.wait}</p>}
    </div>
    {focus.to && <div className="mt-5 flex flex-wrap items-center gap-3">
      <Link className={buttonVariants({ className: "h-10 px-4" })} to={focus.to}
        state={{ returnTo: location.pathname + location.search }}>{focus.action}<ArrowRight aria-hidden /></Link>
      {hold && <Button variant="outline" className="h-10 px-4" onClick={() => setLater(old => new Set(old).add(hold))}>Leave pending</Button>}
      {props.rows.some(row => later.has(identity(row))) &&
        <Button variant="ghost" className="h-10" onClick={() => setLater(new Set())}><RotateCcw aria-hidden />Show pending again</Button>}
    </div>}
    {!!focus.related?.length && <details className="mt-4 border-t border-border pt-3 text-sm">
      <summary className="cursor-pointer font-medium">Related decisions ({focus.related.length})</summary>
      {focus.related.map(({ item }) => <Link key={item.id} className="block py-2 underline [overflow-wrap:anywhere]"
        to={"/tasks/" + encodeURIComponent(item.id)}>{item.choices?.question || item.title}</Link>)}
    </details>}
  </section>;
}
