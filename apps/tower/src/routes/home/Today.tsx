import { SamplePanels } from "@/lib/browser-context";
import { useContext, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { ArrowRight, CheckCircle2, CircleAlert, Clock3, RotateCcw } from "lucide-react";
import { taskPath } from "@/lib/task-path";
import { cn } from "@/lib/utils";
import { interrupts, whatContinues, whyFirst, type RunningMeasurement } from "@shared/return-recap";
import { decisionKey } from "@shared/return-state";
import type { WorkPayload } from "@shared/work";
import type { WaitingRow } from "@/routes/assets/product-work";
import { shortHeadline } from "@/lib/alerts-board";
import type { WallIssue } from "@/lib/wall-issues";
import { Button, buttonVariants } from "@/components/ui/button";
import { ProductCover } from "@/components/ProductCover";
import { PropertyFavicon } from "@/components/PropertyFavicon";
import { useSiteIcons } from "@/hooks/useSiteIcons";
import { dayLabel } from "./moment";
import { RemindMe, SetAsideList, WhatContinues, waitingCost, type Reminders } from "./WhileYouWait";

export type { WaitingRow } from "@/routes/assets/product-work";

function identity({ asset, item }: WaitingRow) {
  // A new proposal or newly observed version requires fresh attention even
  // if the owner put the previous version aside on this visit.
  return JSON.stringify([asset, item.id, item.updatedAt, item.title, item.choices]);
}

interface FocusProps {
  /** The open requests, without the ones this person set aside. */
  rows: WaitingRow[];
  work?: WorkPayload;
  failed: boolean;
  /** The tasks are too old to speak for now. */
  outdated: boolean;
  /** The tasks can name a decision, but not say that none is waiting. */
  late: boolean;
  issues: WallIssue[];
  destination: (issue: WallIssue) => string;
  nowMs: number;
  /** The installation's own row: it has problems, never a product picture. */
  systemId?: string | null;
  /** This person's reminders; absent where nothing remembers them. */
  reminders?: Reminders;
  /** Alerts somebody already works on: they stay in the list of problems. */
  inHand?: ReadonlySet<number>;
  /** What is being measured now. */
  measuring?: readonly RunningMeasurement[];
}

const NONE: ReadonlySet<number> = new Set();

interface Focus {
  label: string;
  asset?: string;
  title: string;
  detail?: string | null;
  to: string | null;
  action: string | null;
  urgent?: boolean;
  /** The decision on screen, when it is one. */
  row?: WaitingRow;
  /** Why this decision comes before the others. */
  why?: string | null;
  related?: WaitingRow[];
  evidence?: string;
  wait?: string;
}

/** The figures a problem's line keeps behind its dash, as their own sentence. */
function issueFigures(line: string): string | null {
  const rest = line.slice(shortHeadline(line).length).replace(/^ — /, "");
  return rest ? `${rest.charAt(0).toUpperCase()}${rest.slice(1)}.` : null;
}

function todayFocus({ work, failed, outdated, late, issues, rows, destination, systemId, reminders, inHand = NONE }: FocusProps, later: Set<string>): Focus {
  const urgent = issues.find(issue => interrupts(issue, inHand));
  const waits = issues[0];
  const issue = (problem: WallIssue) => ({
    label: problem.site,
    asset: problem.assets.length === 1 && problem.assets[0] !== systemId ? problem.assets[0] : undefined,
    title: shortHeadline(problem.line), to: destination(problem),
    action: "Review problem", urgent: problem === urgent,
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
  const left = rows.filter(candidate => !later.has(identity(candidate)));
  const row = left[0];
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
      row, why: whyFirst(left),
    };
  }
  if (late) return unsure("Checking for new decisions");
  if (waits) return issue(waits);
  const aside = reminders?.aside ?? [];
  const count = work?.projects.reduce((sum, project) => sum + (project.counts.waiting ?? 0), 0) ?? 0;
  if (count > rows.length + aside.length) return {
    label: "More requests", title: "Check the remaining decisions", detail: "Only part of your list was available here.",
    to: "/tasks?view=waiting", action: "Open decisions",
  };
  if (rows.length) return {
    label: "Pending", title: "You left these decisions for later",
    detail: "They’re still in your list. No answer was sent.", to: "/tasks?view=waiting", action: "Open decisions",
  };
  if (aside.length) return {
    label: "Set aside", title: "Nothing needs your decision now",
    detail: `You set ${aside.length === 1 ? "1 decision" : `${aside.length} decisions`} aside. ${aside.length === 1 ? "It comes" : "The first comes"} back ${dayLabel(aside[0]!.until)}.`,
    to: "/tasks?view=waiting", action: "Open decisions",
  };
  return { label: "Up to date", title: "Nothing needs your decision", detail: null, to: null, action: null };
}

/** What the last press did with a decision, said under the lead. */
interface Said { text: string; failed?: boolean }

export function Today(props: FocusProps) {
  const [later, setLater] = useState(new Set<string>());
  const [said, setSaid] = useState<Said | null>(null);
  const [continues, setContinues] = useState(false);
  const location = useLocation();
  const iconsOf = useSiteIcons();
  const focus = todayFocus(props, later);
  const Icon = focus.urgent ? CircleAlert : focus.to ? Clock3 : CheckCircle2;
  const { row } = focus;
  const recommended = row && focus.detail;
  const { work, reminders, measuring = [] } = props;
  const aside = reminders?.aside ?? [];
  const open = [...props.rows, ...aside.map(entry => entry.row)];
  // A late list can name a decision, but the links behind it speak for now
  // only in a whole, current one.
  const links = work && !props.late && (row || focus.label === "Pending" || focus.label === "Set aside") ? work : null;
  const leave = (left: WaitingRow) => {
    setLater(old => new Set(old).add(identity(left)));
    setContinues(true);
    setSaid({ text: `“${left.item.choices?.question || left.item.title}” is left pending. No answer was sent.` });
  };
  const remind = (left: WaitingRow, until: string) => {
    const title = left.item.choices?.question || left.item.title;
    reminders?.remind(left, until).then(
      () => { setContinues(true); setSaid({ text: `“${title}” comes back to your Home ${dayLabel(until)}. It stays open for everyone else.` }); },
      (error: unknown) => setSaid({ failed: true, text: `The reminder wasn’t saved. ${error instanceof Error ? error.message : ""}`.trim() }),
    );
  };
  const panels = useContext(SamplePanels);
  if (panels && row && focus.to === panels.decisionPath) {
    return <panels.Decision href={focus.to} later={() => leave(row)} />;
  }
  return <section aria-labelledby="today-title" className={cn(
    "grid min-w-0 gap-5 @3xl:gap-x-10 [overflow-wrap:anywhere]",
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
            focus.urgent ? "text-error" : row ? "text-accent-text" : "text-muted-foreground")}>
            <Icon aria-hidden className="size-4" />
            {focus.urgent ? "Needs attention" : row ? "Your decision" : "Today"}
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
        {row && links && <p className="mt-2 max-w-[60ch] text-sm text-muted-foreground" data-waiting-cost="">
          {reminders?.due.has(decisionKey(row)) && "You asked to see this again. "}
          {focus.why && `${focus.why} `}
          {waitingCost(whatContinues(links, open, [row]), row.item.card)}
        </p>}
      </div>
      {focus.to && <div className="flex w-full min-w-0 flex-wrap items-center gap-2 [&>*]:max-w-full [&>*]:whitespace-normal">
        <Link className={buttonVariants({ className: "h-auto min-h-11 py-2 gap-3 px-4 text-sm" })} to={focus.to}
          state={{ returnTo: location.pathname + location.search }}>{focus.action}<ArrowRight aria-hidden /></Link>
        {row && <Button variant="ghost" className="h-auto min-h-11 py-2 px-3" onClick={() => leave(row)}>Leave pending</Button>}
        {row && reminders && <RemindMe nowMs={props.nowMs} pick={until => remind(row, until)} />}
        {props.rows.some(row => later.has(identity(row))) &&
          <Button variant="ghost" className="h-auto min-h-11 py-2" onClick={() => { setLater(new Set()); setSaid(null); }}><RotateCcw aria-hidden />Show pending again</Button>}
      </div>}
      {!!focus.related?.length && <details className="w-full text-sm">
        <summary className="cursor-pointer py-1 font-medium text-muted-foreground">Related decisions ({focus.related.length})</summary>
        {focus.related.map(({ item, asset }) => <Link key={item.id} className="block py-2 underline"
          to={taskPath(item.id, asset)}>{item.choices?.question || item.title}</Link>)}
      </details>}
    </div>
    {(said || links) && <div className="flex min-w-0 flex-col gap-3 @3xl:col-span-full">
      {said && <p role={said.failed ? "alert" : "status"} className={cn("m-0 text-sm", said.failed ? "text-error" : "text-secondary-foreground")}>{said.text}</p>}
      {links && <WhatContinues continuation={whatContinues(links, open, open)} measuring={measuring} open={continues} onOpenChange={setContinues} />}
      {reminders && links && <SetAsideList aside={aside} end={key => reminders.end(key).then(() => setSaid(null))} />}
    </div>}
  </section>;
}
