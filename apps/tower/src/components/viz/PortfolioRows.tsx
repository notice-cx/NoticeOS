import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import type { SeriesPointOrGap } from "@shared/surface";
import type { WorkSummary, SeriesPoint } from "@shared/wall";
import { DeltaChip, performanceTone } from "@/components/DeltaChip";
import { eyebrowClass } from "@/components/surface/SectionLabel";
import { Sparkline } from "@/components/surface/Sparkline";
import { dateRange, formatInt, formatPercent, formatSeriesDate } from "@/lib/format";
import { cn } from "@/lib/utils";

// The sites side by side, one full-width row each, every row ruled to the same
// columns so the eye runs down a column to compare: the site, its people over
// the last weeks as a line, yesterday's money with its change, and how many of
// its data sources are live. The health word is quiet unless it is a problem.
// A squeezed column drops before a name is touched, and a name too long for
// what is left wraps between its words, never cut.

export interface PortfolioSource {
  /** Source label for the tooltip: "Bing". */
  label: string;
  state: "working" | "collecting" | "overdue" | "failing" | "not-connected" | "not-using" | "unknown";
}

export interface PortfolioRow {
  id: string;
  name: string;
  icon?: ReactNode;
  to?: string;
  health: { word: string; tone: "quiet" | "warn" | "error" };
  /** Daily visitors over the recent weeks; empty when nothing reported yet. */
  people: readonly SeriesPoint[];
  peopleProvisionalFrom?: string | null;
  /** The latest settled day's people, or null. */
  peopleLatest: number | null;
  signedIn?: SeriesPoint;
  latestVisitorDate?: string;
  /** Signed percent of that day against the same weekday a week before; null when not comparable. */
  peopleChange?: number | null;
  /** Yesterday's revenue, or null without a report. A measured zero stays zero. */
  revenue: number | null;
  /** A source failed, so part of yesterday's revenue was never read: a dash. */
  revenueUnread?: boolean;
  /** Signed percent against the same weekday last week; null when not comparable. */
  revenueChange?: number | null;
  sources: readonly PortfolioSource[];
  /** Where the site's own sources are drawn in full. */
  sourcesTo?: string;
  work?: WorkSummary | null;
}

type PortfolioColumn = "people" | "revenue" | "sources" | "work";

export interface PortfolioRowsProps {
  rows: PortfolioRow[];
  formatMoney: (value: number) => string;
  title?: string;
  /** Portfolio already names the table and reports its count above the filters. */
  showHeader?: boolean;
  action?: { label: string; to: string };
  /** Every line over the same days, dated once in the header instead of under
   * each line. */
  sharedDates?: boolean;
  /** Off where the same screen already draws each source. */
  showSources?: boolean;
  className?: string;
  showWork?: boolean;
}

/** The ruled columns; literal so the stylesheet generator sees every one. */
const COLUMNS = {
  work: "grid-cols-[minmax(0,1fr)_auto] @lg:grid-cols-[minmax(8rem,1fr)_minmax(10rem,1.2fr)_7rem] @4xl:grid-cols-[minmax(9rem,1.2fr)_minmax(10rem,1.6fr)_7rem_7rem_7rem]",
  sources: "grid-cols-[minmax(0,1fr)_auto] @lg:grid-cols-[minmax(8rem,1fr)_minmax(10rem,1.2fr)_7rem] @3xl:grid-cols-[minmax(9rem,1.2fr)_minmax(10rem,1.6fr)_7rem_7rem]",
  // One money width keeps the lines equally wide in every row on a phone, and
  // leaves them room when the text is enlarged.
  plain: "grid-cols-[minmax(0,1fr)_min(6.5rem,36cqw)] @lg:grid-cols-[minmax(8rem,1fr)_minmax(11rem,1.4fr)_7rem]",
} as const;

// Working is the quiet default; only a source that needs the operator takes a
// colour, so one red mark in a column of grey is found without reading.
const SOURCE_FILL: Record<PortfolioSource["state"], string> = {
  working: "bg-muted-foreground/60",
  collecting: "bg-muted-foreground/35",
  overdue: "bg-warn",
  failing: "bg-error",
  "not-connected": "bg-transparent ring-1 ring-inset ring-muted-foreground/35",
  "not-using": "bg-transparent ring-1 ring-inset ring-muted-foreground/20",
  unknown: "bg-transparent ring-1 ring-inset ring-dashed ring-muted-foreground/50",
};

const SOURCE_WORD: Record<PortfolioSource["state"], string> = {
  working: "working",
  collecting: "collecting",
  overdue: "late",
  failing: "failing",
  "not-connected": "not connected",
  "not-using": "not used",
  unknown: "not read",
};

/** "5 of 7 data sources live; Bing failing, GA4 late": what the count says, in words. */
export function sourcesSentence(sources: readonly PortfolioSource[]): string {
  const { live, owed } = sourcesLive(sources);
  if (owed === 0) return "No data sources listed for use";
  const named = sourcesMissing(sources).map((group) => group.words).join(", ");
  return `${live} of ${owed} data sources live${named ? `; ${named}` : ""}`;
}

/** What needs a look beside the count, the worst first. A source nobody
 * connected is in the count alone: the site's own Data sources names it.
 * Sources not read yet are counted, not named: while the reads are still out
 * that is all of them. */
function sourcesMissing(sources: readonly PortfolioSource[]): { state: PortfolioSource["state"]; words: string }[] {
  return (["failing", "overdue", "unknown"] as const).flatMap((state) => {
    const names = sources.filter((source) => source.state === state).map((source) => source.label);
    return names.length === 0 ? [] : [{ state, words: `${state === "unknown" ? formatInt(names.length) : names.join(", ")} ${SOURCE_WORD[state]}` }];
  });
}

/** Live of the sources a site owes (anything it does not use is left out). */
export function sourcesLive(sources: readonly PortfolioSource[]): { live: number; owed: number; failing: number } {
  const owed = sources.filter((source) => source.state !== "not-using");
  return {
    live: owed.filter((source) => source.state === "working" || source.state === "collecting").length,
    owed: owed.length,
    failing: owed.filter((source) => source.state === "failing").length,
  };
}

export function PortfolioRows({ rows, formatMoney, title = "Portfolio", showHeader = true, action, sharedDates = false, showSources = true, className, showWork = false }: PortfolioRowsProps) {
  const columns: PortfolioColumn[] = ["people", "revenue", ...(showSources ? ["sources" as const] : []), ...(showWork ? ["work" as const] : [])];
  const layout = COLUMNS[showWork ? "work" : showSources ? "sources" : "plain"];
  const span = sharedDates ? visitorSpan(rows) : null;
  return (
    <section aria-label={title} data-portfolio-rows="" className={cn("@container flex min-w-0 flex-col py-2", className)}>
      {showHeader && <header className="flex items-baseline justify-between gap-3 pb-2">
        <div className="flex items-baseline gap-3">
          <h2 className={cn("m-0", eyebrowClass)}>{title}</h2>
          <span className="text-sm tabular-nums text-muted-foreground">{formatInt(rows.length)}</span>
        </div>
        {action ? (
          <Link to={action.to} className="whitespace-nowrap text-xs font-medium text-muted-foreground underline-offset-4 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring">
            {action.label}
          </Link>
        ) : null}
      </header>}
      <div role="table" aria-label={title} className={cn("flex flex-col", !showHeader && "pt-4")}>
        <div role="row" className={cn("grid gap-x-4 border-b border-border/60 pb-1.5 text-micro font-medium text-muted-foreground", layout)}>
          <span role="columnheader">Product{span ? <span className="@lg:hidden"> · Daily visitors, {dateRange(span.from, span.to)}</span> : null}</span>
          {columns.map((key) => (
            <span key={key} role="columnheader" data-portfolio-column={key} className={columnVisibility(key, showWork, true)}>
              {key === "people" ? <><span>Daily visitors{span ? <span className="font-normal" data-portfolio-span=""> {dateRange(span.from, span.to)}</span> : null}</span><span className="w-14 text-end">Latest</span></> : key === "revenue" ? "Revenue yesterday" : key === "work" ? "Delivery" : "Sources"}
            </span>
          ))}
        </div>
        {rows.map((row, index) => (
          <SiteRow key={row.id} row={row} formatMoney={formatMoney} index={index} columns={columns} layout={layout} span={span} showSources={showSources} showWork={showWork} />
        ))}
      </div>
    </section>
  );
}

function percentage(value: number): string {
  return value > 0 && value < 0.1 ? "<0.1%" : `${formatPercent(value)}%`;
}

function WeeklyDelta({ value }: { value: number }) {
  const amount = percentage(Math.abs(value)).replace("<", "less than ");
  const change = value === 0 ? "Unchanged" : `${value > 0 ? "Up" : "Down"} ${amount}`;
  return (
    <DeltaChip
      value={value}
      render={percentage}
      tone={performanceTone(value)}
      meaning={`${change} from the same day last week`}
      className="text-micro"
    />
  );
}

/** The days a visitors line draws. It ends on the last finished day: a day
 * still being counted would draw every product as falling. */
function finishedDays({ people, peopleProvisionalFrom: open }: PortfolioRow): readonly SeriesPoint[] {
  return open ? people.filter(({ t }) => t < open) : people;
}

/** Fewer finished days than this are printed one by one: two points are no line. */
const LINE_DAYS = 3;

/** The first and the last day any line in the list draws. */
function visitorSpan(rows: readonly PortfolioRow[]): { from: string; to: string } | null {
  const days = rows.map(finishedDays).filter((line) => line.length >= LINE_DAYS).flatMap((line) => line.map(({ t }) => t)).sort();
  return days.length > 0 ? { from: days[0]!, to: days.at(-1)! } : null;
}

/** One line over the list's days: the days it lacks at either end stay empty,
 * so a newer product's line starts later and the same day is at the same place
 * in every row. */
function overSpan(line: readonly SeriesPoint[], span: { from: string; to: string }): SeriesPointOrGap[] {
  return [
    ...(line[0]!.t > span.from ? [{ t: span.from, v: null }] : []),
    ...line,
    ...(line.at(-1)!.t < span.to ? [{ t: span.to, v: null }] : []),
  ];
}

function SiteRow({ row, formatMoney, index, columns, layout, span, showSources, showWork }: { row: PortfolioRow; formatMoney: (value: number) => string; index: number; columns: readonly PortfolioColumn[]; layout: string; span: { from: string; to: string } | null; showSources: boolean; showWork: boolean }) {
  const { live, owed, failing } = sourcesLive(row.sources);
  const sentence = sourcesSentence(row.sources);
  const missing = sourcesMissing(row.sources);
  const name = (
    <span className="flex min-w-0 items-center gap-2.5">
      {row.icon ? <span className="shrink-0">{row.icon}</span> : null}
      <span className="flex min-w-0 flex-col">
        <span className="text-sm font-medium text-foreground [overflow-wrap:anywhere]" title={row.name}>{row.name}</span>
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-micro">
          <span
            className={cn(
              row.health.tone === "error" ? "font-semibold text-error" : row.health.tone === "warn" ? "font-semibold text-warn" : "text-muted-foreground",
            )}
          >
            {row.health.word}
          </span>
          {/* Without room for the sources column, its count rides with the
              health word so a failing source still shows on a narrow screen. */}
          {showSources && owed > 0 ? (
            <span aria-hidden className={cn("tabular-nums", showWork ? "@4xl:hidden" : "@3xl:hidden", failing ? "font-semibold text-error" : "text-muted-foreground")}>
              · {live} of {owed} sources live
            </span>
          ) : null}
        </span>
      </span>
    </span>
  );
  const finished = finishedDays(row);
  const first = finished[0]?.t;
  const last = finished.at(-1)?.t;
  // Without one span for the list, every line carries its own dates: a new
  // site's line is shorter than its neighbours', and a line nobody can place
  // in time answers nothing.
  const visitors = finished.length >= LINE_DAYS && first && last ? (
    <>
      <span className="flex min-w-0 flex-1 flex-col">
        <Sparkline
          data={span ? overSpan(finished, span) : finished}
          tone="traffic"
          area
          average={false}
          ariaLabel={`${row.name}: daily visitors, ${formatSeriesDate(first)} to ${formatSeriesDate(last)}`}
          size="wide"
          className="min-w-0"
        />
        {span ? null : <span aria-hidden className="flex flex-wrap justify-between gap-x-2 text-micro tabular-nums text-muted-foreground [&>time]:whitespace-nowrap" data-portfolio-dates="">
          <time dateTime={first}>{formatSeriesDate(first)}</time>
          <time dateTime={last}>{formatSeriesDate(last)}</time>
        </span>}
      </span>
      <span className="flex min-w-14 shrink-0 flex-col items-end tabular-nums">
        {row.latestVisitorDate && row.latestVisitorDate !== (span?.to ?? last) && (
          <time className="text-micro text-muted-foreground" dateTime={row.latestVisitorDate}>{formatSeriesDate(row.latestVisitorDate)}</time>
        )}
        <span className="text-xs text-foreground">{row.peopleLatest === null ? "" : formatInt(row.peopleLatest)}</span>
        {row.peopleChange != null ? (
          <WeeklyDelta value={row.peopleChange} />
        ) : null}
      </span>
    </>
  ) : row.people.length > 0 ? (
    <span className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs tabular-nums">
      {row.people.map(({ t, v }) => (
        <span key={t}>
          <time dateTime={t} className="text-muted-foreground">{formatSeriesDate(t)}</time>{" "}
          {formatInt(v)} {v === 1 ? "visitor" : "visitors"}
          {row.peopleProvisionalFrom && t >= row.peopleProvisionalFrom ? " (still counting)" : null}
        </span>
      ))}
    </span>
  ) : (
    <span className="text-xs text-muted-foreground">no visitors reported</span>
  );
  const people = (
    <span className="flex min-w-0 flex-1 flex-col gap-1">
      <span className={cn("@lg:hidden", span ? "sr-only" : "text-micro font-medium text-muted-foreground")}>Daily visitors</span>
      <span className="flex min-w-0 items-center gap-2">{visitors}</span>
      {row.signedIn && <span className="flex flex-wrap items-baseline justify-between gap-x-1 text-micro tabular-nums text-accent-text"
        title="Distinct accounts active while signed in during the product’s 24-hour report. Visitors can include the same people.">
        <span>Signed-in users <time className="text-muted-foreground" dateTime={row.signedIn.t}>{formatSeriesDate(row.signedIn.t)}</time></span>
        <strong className="text-xs font-semibold">{formatInt(row.signedIn.v)}</strong>
      </span>}
    </span>
  );
  // The calendar week the TV and the Tasks page count; seven days only where no week was read.
  const doneWeek = row.work?.weeks?.done.now;
  const work = row.work
    ? <>
        <span className="whitespace-nowrap">{formatInt(row.work.inProgress)} in progress</span>
        {row.work.blocked > 0 && <span className="whitespace-nowrap text-micro font-medium text-warn">{formatInt(row.work.blocked)} blocked</span>}
        <span className="whitespace-nowrap text-micro text-muted-foreground">{formatInt(doneWeek ?? row.work.closedRecent)} done {doneWeek == null ? "in 7 days" : "this week"}</span>
      </>
    : <span className="text-muted-foreground">not measured</span>;
  const cells: Record<PortfolioColumn, ReactNode> = {
        people: (<span role="cell" key="people" data-portfolio-column="people" className={columnVisibility("people", showWork)}>
        {people}
      </span>),
        revenue: (<span role="cell" key="revenue" data-portfolio-column="revenue" className={columnVisibility("revenue", showWork)}>
        {row.revenueUnread ? (
          <span className="text-end text-sm text-muted-foreground"><span aria-hidden>—</span><span className="sr-only">Unknown</span></span>
        ) : row.revenue === null ? (
          <span className="text-end text-xs text-muted-foreground">Not reported</span>
        ) : (
          <>
            <span className="text-sm font-semibold text-foreground">{formatMoney(row.revenue)}</span>
            {row.revenueChange != null ? (
              <WeeklyDelta value={row.revenueChange} />
            ) : null}
          </>
        )}
      </span>),
        work: (<span role="cell" key="work" data-portfolio-column="work" className={cn(columnVisibility("work", showWork), "flex-col text-balance text-xs")}>
          {work}
        </span>),
        sources: (<span role="cell" key="sources" data-portfolio-column="sources" className={columnVisibility("sources", showWork)} title={sentence}>
        {/* A mark for each source the product uses and the count in words; the
            product's own Data sources holds the list. */}
        {owed === 0 ? <span aria-hidden className="text-xs text-muted-foreground">None</span> : (
          <SourcesLink to={row.sourcesTo} label={`Data sources: ${live} of ${owed} live`}>
            <span aria-hidden className="flex gap-0.5">
              {row.sources.filter((source) => source.state !== "not-using").map((source) => (
                <span key={source.label} title={`${source.label}: ${SOURCE_WORD[source.state]}`} className={cn("h-3 w-1.5 rounded-xs", SOURCE_FILL[source.state])} />
              ))}
            </span>
            <span aria-hidden className="whitespace-nowrap text-micro tabular-nums text-muted-foreground">{live} of {owed} live</span>
            {missing.map(({ state, words }) => (
              <span key={state} aria-hidden className={cn("text-balance text-micro",
                state === "failing" ? "font-medium text-error" : state === "overdue" ? "font-medium text-warn" : "text-muted-foreground")}>
                {words}
              </span>
            ))}
          </SourcesLink>
        )}
      </span>)
  };
  return (
    <div
      role="row"
      data-portfolio-row={row.id}
      className={cn("viz-arrive grid items-center gap-x-4 border-b border-border/40 py-2.5 last:border-b-0 hover:bg-muted/30", layout)}
      style={{ ["--viz-i" as string]: index }}
    >
      <span role="cell" className="min-w-0">
        {row.to ? (
          <Link to={row.to} className="block min-w-0 rounded-control outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring">{name}</Link>
        ) : name}
        {/* Too narrow for its own column, the people line rides under the name
            rather than leaving the row with no time in it at all. */}
        <span className="mt-1.5 flex min-w-0 items-center gap-2 @lg:hidden">{people}</span>
        {showWork && row.work ? <span className="mt-1.5 flex flex-wrap items-center gap-x-2 text-xs @4xl:hidden">{work}</span> : null}
        {showSources ? <span className="sr-only">{sentence}</span> : null}
      </span>
      {columns.map((key) => cells[key])}
    </div>
  );
}

function SourcesLink({ to, label, children }: { to: string | undefined; label: string; children: ReactNode }) {
  const className = "flex flex-col items-end gap-0.5";
  return to
    ? <Link to={to} aria-label={label} className={cn(className, "rounded-control outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring")}>{children}</Link>
    : <span className={className}>{children}</span>;
}

function columnVisibility(key: PortfolioColumn, showWork: boolean, header = false): string {
  const wide = showWork ? (header ? "@4xl:block" : "@4xl:flex") : (header ? "@3xl:block" : "@3xl:flex");
  switch (key) {
    case "people": return header ? "hidden justify-between gap-2 whitespace-nowrap @lg:flex" : "hidden min-w-0 items-center gap-2 @lg:flex";
    case "revenue": return header ? "text-end @lg:whitespace-nowrap" : "flex flex-col items-end tabular-nums";
    case "sources": return cn("hidden flex-col items-end gap-0.5 text-end", wide);
    case "work": return cn("hidden items-end text-end", wide);
  }
}
