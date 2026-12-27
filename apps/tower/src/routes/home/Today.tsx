import { SamplePanels } from "@/lib/browser-context";
import { useContext, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { ArrowRight, CheckCircle2, CircleAlert, Clock3, RotateCcw } from "lucide-react";
import { taskPath } from "@/lib/task-path";
import { cn } from "@/lib/utils";
import type { WorkPayload } from "@shared/work";
import type { WaitingRow } from "@/routes/assets/product-work";
import { shortHeadline } from "@/lib/alerts-board";
import type { WallIssue } from "@/lib/wall-issues";
import { Button, buttonVariants } from "@/components/ui/button";
import { ProductCover } from "@/components/ProductCover";
import { PropertyFavicon } from "@/components/PropertyFavicon";
import { useSiteIcons } from "@/hooks/useSiteIcons";

export type { WaitingRow } from "@/routes/assets/product-work";

function identity({ asset, item }: WaitingRow) {
  // A new proposal or newly observed version requires fresh attention even
  // if the owner put the previous version aside on this visit.
  return JSON.stringify([asset, item.id, item.updatedAt, item.title, item.choices]);
}

interface FocusProps {
  rows: WaitingRow[];
  work?: WorkPayload;
  failed: boolean;
  /** The tasks are too old to speak for now. */
  outdated: boolean;
  /** The tasks can name a decision, but not say that none is waiting. */
  late: boolean;
  issues: WallIssue[];
  destination: (issue: WallIssue) => string;
  /** The installation's own row: it has problems, never a product picture. */
  systemId?: string | null;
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

/** The figures a problem's line keeps behind its dash, as their own sentence. */
function issueFigures(line: string): string | null {
  const rest = line.slice(shortHeadline(line).length).replace(/^ — /, "");
  return rest ? `${rest.charAt(0).toUpperCase()}${rest.slice(1)}.` : null;
}

function todayFocus({ work, failed, outdated, late, issues, rows, destination, systemId }: FocusProps, later: Set<string>): Focus {
  const urgent = issues.find(issue => issue.severity === "error");
  const warning = issues.find(issue => issue.severity === "warn");
  const issue = (problem: WallIssue) => ({
    label: problem.site,
    asset: problem.assets.length === 1 && problem.assets[0] !== systemId ? problem.assets[0] : undefined,
    title: shortHeadline(problem.line), to: destination(problem),
    action: "Review problem", urgent: problem.severity === "error",
    detail: problem.conditions.includes("rollback-failure")
      ? [issueFigures(problem.line), "Recovery failed. Check the affected product before making another change."].filter(Boolean).join(" ")
      : issueFigures(problem.line),
  });
  if (urgent) return issue(urgent);
  const missing = !work?.projects.length || work.projects.some(project => !project.ok || project.counts.waiting === null);
  const unsure = (title: string) => ({ label: "Decisions", title, to: "/tasks?view=waiting", action: "Check requests" });
  if (failed || outdated || missing) {
    return unsure(failed ? "Couldn’t check your decisions" :
      outdated && work?.capturedAt ? "The last task update is out of date" : "Some decisions may be missing");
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
      wait: gate ? "This change waits for your approval." : undefined,
      // A work snapshot has no proposal version. Only the task page can
      // retrieve the current proposal, check authority and record an answer.
      to: taskPath(item.id, asset), action: gate ? "Review approval" : "Review decision",
      hold: identity(row),
    };
  }
  if (late) return unsure("Checking for new decisions");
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
  const iconsOf = useSiteIcons();
  const focus = todayFocus(props, later);
  const Icon = focus.urgent ? CircleAlert : focus.to ? Clock3 : CheckCircle2;
  const hold = focus.hold;
  const recommended = hold && focus.detail;
  const panels = useContext(SamplePanels);
  if (panels && hold && focus.to === panels.decisionPath) {
    return <panels.Decision href={focus.to} later={() => setLater(old => new Set(old).add(hold))} />;
  }
  return <section aria-labelledby="today-title" className={cn(
    "grid min-w-0 gap-5 @3xl:gap-10 [overflow-wrap:anywhere]",
    focus.asset && "@3xl:grid-cols-[minmax(0,1fr)_38%] @5xl:grid-cols-[minmax(0,1fr)_42%]",
  )}>
    {focus.asset && <ProductCover id={focus.asset} name={focus.label}
      className="h-32 rounded-panel @sm:h-44 data-[website-cover]:aspect-[1.91] data-[website-cover]:h-auto data-[website-cover]:w-full @3xl:col-start-2 @3xl:row-start-1 @3xl:h-auto @3xl:min-h-56">
      <PropertyFavicon domain={focus.asset} icons={iconsOf(focus.asset)} displayName={focus.label}
        className="relative size-14 rounded-control bg-card text-3xl shadow-raise" />
    </ProductCover>}
    <div className="flex min-w-0 flex-col items-start justify-center gap-5 @3xl:py-5 @5xl:py-7">
      <div className="min-w-0 max-w-full" aria-live="polite" aria-atomic="true">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm font-semibold">
          <span className={cn("inline-flex items-center gap-1.5",
            focus.urgent ? "text-error" : hold ? "text-accent-text" : "text-muted-foreground")}>
            <Icon aria-hidden className="size-4" />
            {focus.urgent ? "Needs attention" : hold ? "Your decision" : "Today"}
          </span>
          <span className="min-w-0 text-secondary-foreground">{focus.label}</span>
        </div>
        <h2 id="today-title" className={cn("mt-3 max-w-3xl text-balance font-semibold leading-[1.08] tracking-[-0.043em]",
          focus.asset || focus.urgent ? "text-[1.75rem] @max-[14rem]:text-[1.375rem] @sm:text-[2rem] @5xl:text-[2.5rem] @7xl:text-[2.875rem]" : "text-2xl @3xl:text-3xl")}>{focus.title}</h2>
        {recommended && <p className="mt-5 flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className="text-sm font-medium text-accent-text">Recommended</span>
          <strong className="text-base font-semibold tracking-tight">{focus.detail}</strong>
        </p>}
        {(recommended ? focus.evidence : focus.detail) &&
          <p className={cn("max-w-[54ch] text-pretty text-[0.9375rem] leading-relaxed text-secondary-foreground @5xl:text-base",
            recommended ? "mt-1" : "mt-3")}>{recommended ? focus.evidence : focus.detail}</p>}
        {focus.wait && <p className="mt-2 text-sm text-muted-foreground">{focus.wait}</p>}
      </div>
      {focus.to && <div className="flex w-full min-w-0 flex-wrap items-center gap-2 [&>*]:max-w-full [&>*]:whitespace-normal">
        <Link className={buttonVariants({ className: "h-auto min-h-11 py-2 gap-3 px-4 text-sm" })} to={focus.to}
          state={{ returnTo: location.pathname + location.search }}>{focus.action}<ArrowRight aria-hidden /></Link>
        {hold && <Button variant="ghost" className="h-auto min-h-11 py-2 px-3" onClick={() => setLater(old => new Set(old).add(hold))}>Leave pending</Button>}
        {props.rows.some(row => later.has(identity(row))) &&
          <Button variant="ghost" className="h-auto min-h-11 py-2" onClick={() => setLater(new Set())}><RotateCcw aria-hidden />Show pending again</Button>}
      </div>}
      {!!focus.related?.length && <details className="w-full text-sm">
        <summary className="cursor-pointer py-1 font-medium text-muted-foreground">Related decisions ({focus.related.length})</summary>
        {focus.related.map(({ item, asset }) => <Link key={item.id} className="block py-2 underline"
          to={taskPath(item.id, asset)}>{item.choices?.question || item.title}</Link>)}
      </details>}
    </div>
  </section>;
}
