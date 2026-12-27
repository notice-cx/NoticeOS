import { Activity, Cable, Check, CircleHelp, Plus } from "lucide-react";
import { useEffect, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { sourceReadings, type ConnectionReads } from "@shared/connection-status";
import { firstRunSite, firstRunSteps, sitePath, type FirstRunStep, type FirstRunStepKey } from "@shared/first-run";
import { viewCovers } from "@shared/asset-detail-views";
import { ageMs } from "@shared/freshness";
import { siteDisplayOf, sitesShownOn } from "@shared/site-display";
import { actorKey, actorName } from "@shared/tasks";
import { alertsInHand, measurementsRunning, taskReading } from "@shared/return-recap";
import { decisionKey, setAside } from "@shared/return-state";
import { DEFAULT_RANGE_DAYS } from "@shared/surface";
import type { AssetCard, WallPayload } from "@shared/wall";
import type { WallFeedPayload } from "@shared/wall-feed";
import type { WorkPayload } from "@shared/work";
import { AgentMark } from "@/components/AgentMark";
import { AddSiteButton } from "@/components/AddSite";
import { DataSourceIcons } from "@/components/DataSourceIcons";
import { PageHeader } from "@/components/PageHeader";
import { PropertyFavicon } from "@/components/PropertyFavicon";
import { ReadFailed } from "@/components/ReadFailed";
import { PageSkeleton } from "@/components/Skeleton";
import { SeverityDot } from "@/components/SeverityDot";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Card, CardContent } from "@/components/ui/card";
import { pillControlClass } from "@/components/ui/pill";
import { BarStrip } from "@/components/viz/BarStrip";
import { DecisionQueue, type QueueItem } from "@/components/viz/DecisionQueue";
import { EventTimeline } from "@/components/viz/EventTimeline";
import { IncidentList } from "@/components/viz/IncidentList";
import { PortfolioRows, type PortfolioRow } from "@/components/viz/PortfolioRows";
import { SectionLabel } from "@/components/surface/SectionLabel";
import { ReadingColumn } from "@/components/surface/SectionLayout";
import { StatTile } from "@/components/viz/StatTile";
import { WallHealthStamp } from "@/components/wall/WallHealthStamp";
import { useAssetDetail } from "@/hooks/useAssetDetail";
import { useConnections } from "@/hooks/useConnections";
import { useFirstDraw } from "@/hooks/useFirstDraw";
import { useNow } from "@/hooks/useNow";
import { usePortfolioBrief } from "@/hooks/usePortfolioBrief";
import { useReturnState, type ReturnStateRead } from "@/hooks/useReturnState";
import { useReturnVisit } from "@/hooks/useReturnVisit";
import { ExecutiveBrief } from "@/routes/home/ExecutiveBrief";
import { ReturnRecap } from "@/routes/home/ReturnRecap";
import { Today } from "@/routes/home/Today";
import { waitingRows, type WaitingRow } from "@/routes/assets/product-work";
import { HomeWeeklyReview } from "@/routes/home/HomeWeeklyReview";
import { useWall } from "@/hooks/useWall";
import { useWallFeed } from "@/hooks/useWallFeed";
import { useTasksLive } from "@/hooks/useTasks";
import { useWork } from "@/hooks/useWork";
import { formatInt, formatSeriesDate, formatUsd } from "@/lib/format";
import { AGENTS_ROUTE, INTEGRATIONS_ROUTE } from "@/components/nav-items";
import { useBrowserRuntime, useCanEditWorkspace, useWorkspaceReadOnlyReason } from "@/lib/browser-context";
import deskArt from "../pinwell.webp";
import { peopleInLast28Days } from "@/lib/home-brief";
import { homeMoney } from "@/lib/home-money";
import { openAlertsLabel } from "@/lib/severity";
import { siteHealth } from "@/lib/site-health";
import { taskPath } from "@/lib/task-path";
import { workLate, workOutdated } from "@/lib/work-age";
import { cn } from "@/lib/utils";
import { incidentsFromIssues, timelineFromWall } from "@/lib/viz-adapters";
import { portfolioAudience, yesterdayFigures } from "@/lib/sites-index";
import { type WallIssue } from "@/lib/wall-issues";
import { yesterdayTotal } from "@/lib/wall-revenue";
import { deskIssues, issueDestination, unreadProjects } from "@/lib/portfolio-issues";
import { comparablePortfolio, missedRevenueDay, readRevenue } from "@/lib/revenue-reading";
import { trafficCoverage, visitorSources } from "@/lib/traffic-reading";
import { OverviewNumbers, overviewMeasuresForSite } from "@/routes/asset-detail/OverviewNumbers";
import { SiteLead, siteLead } from "@/routes/asset-detail/SiteLead";
import type { AssetDetailFor } from "@shared/asset-detail-views";
import { demoViewer } from "@shared/demo-viewer";
import { ClockProposal } from "@/routes/home/ClockProposal";
import { MoneyHero } from "@/routes/home/MoneyHero";

/** A fresh workspace shows setup until a site reports its first measurement. */
export function HomeRoute() {
  const watch = useBrowserRuntime().owner.mode !== "hosted";
  const wall = useWall();
  const { data, isError, error, isFetching, refetch } = wall;
  const location = useLocation();
  const activity = location.hash === "#home-activity" || location.hash === "#home-timeline";
  const briefing = watch && location.hash === "#home-briefing";
  const feed = useWallFeed(activity);
  const connections = useConnections(watch);
  // Every read the first screen draws from starts now and the screen is drawn
  // once they have answered, so its counts do not change as reads land. The
  // task capability read starts with them; it only enables Decide's verbs.
  const work = useWork({ watch });
  const now = useNow(30_000, work.data?.generatedAt);
  const returning = useReturnState();
  useTasksLive();
  const drawn = useFirstDraw([wall, feed, connections.providers, connections.monitoring, work, returning.read]);
  // Setup is done at the first collected number; until then Home is the
  // guide, following the newest site.
  const guide = data ? firstRunSite(data.assets) : null;

  return (
    <div className="workspace-page">
      <PageHeader
        title={briefing ? "Portfolio briefing" : "Home"}
        documentTitle={null}
        actions={<>
          <HomeHelp setup={!!guide} />
          {data && drawn && (!guide || briefing) && <>
            <Link to={{ search: location.search, hash: activity || briefing ? "" : "#home-activity" }}
              className="inline-flex min-h-10 items-center text-sm font-medium text-accent-text underline-offset-4 hover:underline">
              {briefing ? "Back to Home" : activity ? "Close activity" : "Recent activity"}
            </Link>
            {connections.snapshot && connections.snapshot.state !== "saved" &&
              <WallHealthStamp snapshot={connections.snapshot} timeZone={data.osTimeZone} className="text-xs" />}
          </>}
        </>}
      />

      {!data || !drawn ? (
        isError && !data ? (
          <ReadFailed title="Couldn't load Home" subject="read:home" error={error} retrying={isFetching} onRetry={() => void refetch()} />
        ) : (
          <PageSkeleton subject="read:home" shape="board" />
        )
      ) : briefing ? (
        <LatestBrief assets={data.assets} />
      ) : guide ? (
        <FirstRun
          steps={firstRunSteps(
            guide.site,
            guide.site ? sourceReadings(guide.site.id, guide.site.dataSources, connections, now) : [],
          )}
          footer={<ClockProposal />}
        />
      ) : (
        <Board data={data} feed={feed.data ?? null} connections={connections} work={{ data: work.data, isError: work.isError, outdated: workOutdated(work, now, watch), late: workLate(work.data, now) }} nowMs={now} watch={watch}
          returning={returning} wallFailed={isError} />
      )}
    </div>
  );
}

function LatestBrief({ assets }: { assets: readonly AssetCard[] }) {
  const brief = usePortfolioBrief();
  // A viewer reads the briefing; only those who may run jobs start a new one.
  const canRefresh = useCanEditWorkspace();
  if (demoViewer()) return <ReadingColumn><p className="text-sm text-muted-foreground">This demo has no portfolio briefing.</p></ReadingColumn>;
  return <ReadingColumn>
    <ExecutiveBrief read={brief.data} readFailed={brief.isError} assets={assets}
      refresh={canRefresh ? { run: () => brief.refresh(), pending: brief.isRefreshing, error: brief.refreshError, notice: brief.refreshNotice } : undefined} />
  </ReadingColumn>;
}

function HomeHelp({ setup }: { setup: boolean }) {
  const heading = setup ? "Getting started" : "How decisions work";
  const link = "inline-flex min-h-11 items-center font-medium underline underline-offset-4";
  return <Popover>
    <PopoverTrigger asChild>
      <Button variant="ghost" size="sm"><CircleHelp aria-hidden />Help</Button>
    </PopoverTrigger>
    <PopoverContent aria-label={heading} align="end" className="space-y-2 text-sm">
      <h2 className="font-semibold">{heading}</h2>
      {setup ? (
        <p>Your portfolio appears here when a connected source sends its first report for a product.</p>
      ) : <>
        <p>Urgent problems come first, then approvals that hold up work, then other decisions.</p>
        <p>Each request includes the latest details and a place to answer. “Leave pending” keeps it out of the way for this visit, and “Remind me” until a day you pick. Neither changes the request for anyone else.</p>
        <p>After four hours away, Home lists what changed since your last visit until you mark it as read.</p>
      </>}
      <div className="flex flex-wrap gap-x-4 border-t">
        <Link className={link} to={INTEGRATIONS_ROUTE}>Integrations</Link>
        <Link className={link} to="/health">System health</Link>
      </div>
    </PopoverContent>
  </Popover>;
}

// --- the board ----------------------------------------------------------------

const cents = (value: number) => formatUsd(value, { cents: true });
const DAY_MS = 86_400_000;

function Board({ data, feed, connections, work, nowMs, watch, returning, wallFailed }: {
  data: WallPayload; feed: WallFeedPayload | null; connections: ConnectionReads;
  work: Pick<ReturnType<typeof useWork>, "data" | "isError"> & { outdated: boolean; late: boolean }; nowMs: number; watch: boolean;
  returning: ReturnStateRead; wallFailed: boolean;
}) {
  const location = useLocation();
  const linkedModule = location.hash === "#home-problems" ? "problems" : location.hash === "#home-timeline" || location.hash === "#home-activity" ? "timeline" : null;
  useEffect(() => {
    if (!linkedModule) return;
    const target = document.getElementById(location.hash.slice(1));
    target?.scrollIntoView({ block: "start" });
    target?.focus({ preventScroll: true });
  }, [linkedModule, location.hash, location.key]);
  const reading = readRevenue(data.portfolio.unreadRevenue, connections, nowMs, data.generatedAt);
  const issues = deskIssues({ assets: data.assets, attention: data.attention, connections, system: data.system, nowMs,
    portfolio: data.portfolio,
    // A failed task read says nothing newer than the last one the page has.
    unreadTasks: work.data ? unreadProjects(work.data) : data.operator?.unreadProjects });
  const requests = waitingRows(work.data);
  const own = setAside(requests, returning.state?.reminders ?? [], nowMs);
  const workOld = work.outdated || work.late;
  const current = taskReading(work.data, work.isError, workOld) === "current";
  const visit = useReturnVisit(returning, { nowMs, work: work.data, workFailed: work.isError, workOld, products: data.assets,
    productsAt: data.generatedAt, productsFailed: wallFailed, problems: issues, decisions: own.shown, asideCount: own.aside.length });
  const recapListsDecisions = visit.recap !== null && !visit.recap.quiet && !visit.read;
  const money = homeMoney(comparablePortfolio(data.portfolio, connections, nowMs), data.assets);
  const yesterday = yesterdayTotal(data.assets, nowMs, data.osTimeZone);
  // The site rows (the sites compared and the day's lanes)
  // draw the sites whose Home and Sites list switch is on. A hidden site's
  // problems are still counted and listed; the money stays the portfolio's.
  const listed = sitesShownOn(data.assets, siteDisplayOf(data), "list");
  const hiddenIds = new Set(data.assets.filter((asset) => !listed.includes(asset)).map((asset) => asset.id));
  const aboutHidden = (ids: readonly string[]) => ids.length > 0 && ids.every((id) => hiddenIds.has(id));
  const oneSite = data.assets.length === 1 && listed.length === 1 ? listed[0]! : null;
  const since = feed?.since ?? null;
  const recentIssues = issues.filter((issue) => since !== null && issue.since !== null && issue.since >= since);
  const timeline = linkedModule === "timeline" && timelineFromWall(
    data.assets.filter((asset) => listed.includes(asset) || recentIssues.some((issue) => issue.assets.includes(asset.id))),
    issues.filter((issue) => !aboutHidden(issue.assets) || recentIssues.includes(issue)),
    (feed?.items ?? []).filter((item) => item.asset === null || !aboutHidden([item.asset])),
    sitePath,
  );
  // What the materiality suite reads: every open condition Home stands for, so
  // a problem the Wall lists is drawn here too.
  const conditions = new Set<string>(["open-flags", "human-gates", "os-runner-health", "scheduled-lane-health", "signal-freshness", "budget-guardrail"]);
  for (const issue of issues) for (const condition of issue.conditions) conditions.add(condition);

  return (
    // Laid out by its own width, not the window's: the sidebar, a portrait
    // monitor or a narrow window all leave Home less than the viewport, and
    // the twelve columns need room to be twelve.
    <div className="@container flex flex-col gap-6 md:gap-8" data-home-brief={issues.length} data-material-condition={[...conditions].join(" ")}>
      <Today rows={own.shown} work={work.data} failed={work.isError} outdated={work.outdated} late={work.late} issues={issues}
        destination={issue => issueDestination(issue, data.assets)} nowMs={nowMs} systemId={data.system?.assetId}
        reminders={returning.state ? { aside: own.aside, due: own.due,
          remind: (row, until) => returning.change({ remind: { item: decisionKey(row), until } }),
          end: (key) => returning.change({ forget: key }) } : undefined}
        inHand={current && work.data ? alertsInHand(data.attention, work.data) : undefined}
        measuring={measurementsRunning(data.assets, nowMs)} />
      <ReturnRecap visit={visit} failed={returning.failed} nowMs={nowMs} />
      <ReadingColumn className="empty:hidden">
        <HomeWeeklyReview assets={listed.filter(asset => asset.id !== data.system?.assetId)}
          work={work.isError || work.outdated ? undefined : work.data} nowMs={nowMs} />
      </ReadingColumn>
      <div className="grid gap-8 @3xl:grid-cols-2 @6xl:grid-cols-12 [&>*]:min-w-0">
        {money ? (
          <div className="@3xl:col-span-2 @6xl:col-span-12" data-surface-hero="">
            <MoneyHero money={money} reading={reading} yesterday={yesterday}
              yesterdayUnread={yesterday?.basis ? missedRevenueDay(data.assets, yesterday.basis.date, connections, nowMs) : false} />
          </div>
        ) : null}
        <div id="home-activity" tabIndex={-1} className={cn("grid scroll-mt-6 content-start items-start gap-7 @3xl:gap-10 empty:hidden @3xl:col-span-2 @6xl:col-span-12 [&>*]:min-w-0",
          (issues.length > 0 || linkedModule) && "@5xl:grid-cols-2")} data-home-overview="">
          {timeline && <>
            <div className="min-w-0" data-home-visitors=""><VisitorsLast28Days assets={data.assets} connections={connections} nowMs={nowMs} /></div>
            <AgentsLine work={work.data} failed={work.isError} outdated={workOld} />
          </>}
          {/* The recap lists the open decisions itself. */}
          {!recapListsDecisions && <DecidePanel work={work.data} failed={work.isError} outdated={workOld} nowMs={nowMs} rows={own.shown} asideCount={own.aside.length} />}
          {(issues.length > 0 || linkedModule === "problems") && <IncidentList
            id="home-problems"
            tabIndex={-1}
            className="scroll-mt-6 outline-none"
            items={incidentsFromIssues(issues, { to: (issue) => issueDestination(issue, data.assets) })}
            nowMs={nowMs}
            marker={since}
            compact={linkedModule !== "problems"}
            action={{ label: "All alerts →", to: "/alerts" }}
            empty="Nothing is broken."
          />}
        </div>
        <div className="@3xl:col-span-2 @6xl:col-span-12" data-home-sites="">
          {oneSite ? <OneSiteLead site={oneSite} connections={connections} nowMs={nowMs} watch={watch} />
            : <Sites assets={listed} issues={issues} connections={connections} nowMs={nowMs} />}
        </div>
        {timeline && <section id="home-timeline" tabIndex={-1} aria-labelledby="home-timeline-title" className="flex scroll-mt-6 flex-col gap-4 outline-none @3xl:col-span-2 @6xl:col-span-12" data-home-timeline="">
          <SectionLabel id="home-timeline-title" title="Problems and activity" caption="Last 24 hours" />
          <EventTimeline
            lanes={timeline.lanes}
            spans={timeline.spans}
            events={timeline.events}
            window={{ from: new Date(nowMs - DAY_MS).toISOString(), to: new Date(nowMs).toISOString() }}
            nowMs={nowMs}
            marker={since ? { at: since, label: `Since ${sinceClock(since, nowMs)}` } : undefined}
            ariaLabel="What happened in the last 24 hours"
          />
        </section>}
      </div>
    </div>
  );
}

function VisitorsLast28Days({ assets, connections, nowMs }: { assets: readonly AssetCard[]; connections: ConnectionReads; nowMs: number }) {
  const people = peopleInLast28Days(assets);
  const { fault, note } = people
    ? trafficCoverage(visitorSources(assets, connections, nowMs), { start: people.series[0]!.t, end: people.date }, "sum")
    : { fault: null, note: null };
  const reported = people?.series.filter((point) => point.v !== null) ?? [];
  const usual = reported.length >= 3 ? reported.reduce((sum, day) => sum + (day.v ?? 0), 0) / reported.length : null;
  return (
    <StatTile
      label="Visitors in the last 28 days"
      value={fault ? null : people?.total ?? null}
      absent={fault ? "—" : "nothing reported yet"}
      format={formatInt}
      role="people"
      size="figure"
      to="/assets"
      history={people && people.series.length >= 3 ? (
        <BarStrip contributors={people.contributors} partial={people.partial} data={people.series} tone="text-traffic" baseline={usual !== null ? { value: usual, label: `usual ${formatInt(usual)}` } : null} ariaLabel="Daily visitors, last 28 days" className="h-20" />
      ) : null}
      context={fault ?? (people ? <>Daily counts added {note ?? `through ${formatSeriesDate(people.date)}`}</> : null)}
    />
  );
}

/** The sites at a glance: health, daily visitors as a small line and
 * yesterday's money. Portfolio adds their sources; Money splits the month. */
function Sites({ assets, issues, connections, nowMs }: {
  assets: readonly AssetCard[]; issues: readonly WallIssue[]; connections: ConnectionReads; nowMs: number;
}) {
  const rows: PortfolioRow[] = assets.map((asset) => {
    const health = siteHealth(asset, issues);
    return {
      id: asset.id,
      name: asset.displayName,
      icon: <PropertyFavicon domain={asset.id} icons={asset.icons} displayName={asset.displayName} className="size-9 text-sm" />,
      to: sitePath(asset),
      health: { word: health.word, tone: health.key === "off-track" ? "error" : health.key === "at-risk" ? "warn" : "quiet" },
      ...portfolioAudience(asset),
      ...yesterdayFigures(asset, connections, nowMs),
      sources: [],
    };
  });
  return <PortfolioRows rows={rows} formatMoney={cents} sharedDates showSources={false}
    action={{ label: "All products →", to: "/assets" }}
    className="h-full [&>header]:flex-wrap [&>header]:gap-y-1 [&>header>a]:whitespace-normal" />;
}

/** "6 PM yesterday" — the window's start as a clock reading, on the reader's
 * own clock, with the day only when it is not today. */
function sinceClock(since: string, nowMs: number): string {
  const at = new Date(since);
  const today = new Date(nowMs);
  const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: at.getMinutes() === 0 ? undefined : "2-digit" }).format(at);
  const sameDay = at.getFullYear() === today.getFullYear() && at.getMonth() === today.getMonth() && at.getDate() === today.getDate();
  if (sameDay) return clock;
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const wasYesterday = at.getFullYear() === yesterday.getFullYear() && at.getMonth() === yesterday.getMonth() && at.getDate() === yesterday.getDate();
  return wasYesterday ? `${clock} yesterday` : `${clock} ${new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(at)}`;
}

// --- decide -----------------------------------------------------------------

/** Home shows the most urgent decisions; Tasks holds the full queue. */
const DECIDE_ROWS = 3;

export { byWaitingUrgency } from "@/routes/assets/product-work";

/** The agents' completed and active work, from the same snapshot as Decisions. */
export function AgentsLine({ work, failed = false, outdated = false }: { work: WorkPayload | undefined; failed?: boolean; outdated?: boolean }) {
  const totals = new Map<string, { key: string; name: string; closed: number; active: number; models: Set<string> }>();
  const projects = work?.projects ?? [];
  for (const project of projects) {
    for (const worker of project.ok ? project.workers ?? [] : []) {
      const key = actorKey(worker.id);
      const entry = totals.get(key) ?? { key, name: actorName(worker.id), closed: 0, active: 0, models: new Set<string>() };
      if (worker.model !== null) entry.models.add(worker.model);
      totals.set(key, { ...entry, closed: entry.closed + worker.closedRecent, active: entry.active + worker.inProgress });
    }
  }
  const agents = [...totals.values()].filter((entry) => entry.models.size > 0).sort((a, b) => b.closed - a.closed || a.name.localeCompare(b.name));
  const hasSnapshot = work?.capturedAt != null;
  // A project that names no agents had none at work.
  const complete = projects.length > 0 && projects.every((project) => project.ok);
  const closed = agents.reduce((sum, entry) => sum + entry.closed, 0);
  const active = agents.reduce((sum, entry) => sum + entry.active, 0);
  const figure = (count: number) => complete ? formatInt(count) : "—";
  const empty = failed ? "Could not read agent activity." : work === undefined ? "Reading agent activity…" : !hasSnapshot ? "No agent activity read yet." : !complete ? "Agent activity not fully read." : "No agent activity reported.";
  return (
    <section aria-label="Agents" className="flex min-w-0 flex-col gap-4" data-home-agents="">
      <SectionLabel title="Agent activity" action={{ label: "Agents →", to: AGENTS_ROUTE }} />
      {!hasSnapshot || agents.length === 0 ? <p className="m-0 text-sm text-muted-foreground">{empty}</p> : (
        <>
          <div className="grid grid-cols-2 gap-4">
            <div><span className="block text-figure tabular-nums" data-agents-closed="">{figure(closed)}</span><span className="text-xs text-muted-foreground">Closed in 7 days</span></div>
            <div><span className="block text-figure tabular-nums" data-agents-active="">{figure(active)}</span><span className="text-xs text-muted-foreground">In progress</span></div>
          </div>
          {complete && (failed || outdated) ? <span className="text-xs text-muted-foreground">outdated</span> : null}
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {agents.slice(0, 3).map((entry) => (
              <li key={entry.key} className="flex min-w-0 items-center gap-2 text-xs" aria-label={`${entry.name}: ${figure(entry.closed)} closed, ${figure(entry.active)} in progress`}>
                <AgentMark name={entry.name} models={[...entry.models]} size="small" />
                <span className="min-w-0 flex-1 wrap-anywhere text-muted-foreground">{entry.name}</span>
                {complete ? <span aria-hidden className="h-1.5 w-16 overflow-hidden rounded-full bg-viz-track"><span className="block h-full rounded-full bg-muted-foreground/60" style={{ width: `${closed > 0 ? entry.closed / closed * 100 : 0}%` }} /></span> : null}
                <span className="w-10 text-end tabular-nums">{figure(entry.closed)}</span>
              </li>
            ))}
          </ul>
          {agents.length > 3 ? <span className="text-xs text-muted-foreground">{formatInt(agents.length - 3)} more {agents.length === 4 ? "agent" : "agents"}</span> : null}
        </>
      )}
    </section>
  );
}

function queueItem(row: WaitingRow, nowMs: number): QueueItem {
  const age = ageMs(nowMs, row.item.updatedAt);
  return {
    id: row.item.id,
    title: row.item.title,
    // The project, never the task's id, which is on the page the row opens;
    // the glyph and the verb say what the row asks.
    project: row.project,
    kind: row.item.issueType === "gate" ? "approval" : "question",
    ageDays: age === null ? null : age / DAY_MS,
    to: taskPath(row.item.id, row.asset),
  };
}

/** Home's bounded decision summary; full requests and their actions open on Tasks. */
export function DecidePanel({ work, failed, outdated, nowMs, rows, asideCount = 0 }: {
  work: WorkPayload | undefined; failed: boolean; outdated: boolean; nowMs: number;
  /** The requests to list; every one when absent. */
  rows?: readonly WaitingRow[];
  /** How many this person set aside, left out of the list and its count. */
  asideCount?: number;
}) {
  const location = useLocation();
  const projects = work?.projects ?? [];
  const ordered = rows ?? waitingRows(work);
  const unread = work ? unreadProjects(work).length : 0;
  const complete = projects.length > 0 && unread === 0;
  const total = Math.max(0, projects.reduce((sum, project) => sum + (project.counts.waiting ?? 0), 0) - asideCount);
  const hasSnapshot = work !== undefined && work.capturedAt !== null;
  const stale = hasSnapshot && outdated;
  if (!failed && hasSnapshot && !stale && complete && !total && !ordered.length) return null;
  const empty =
    failed && !hasSnapshot
      ? "Could not read your tasks."
      : work === undefined
        ? "Reading your tasks…"
        : !hasSnapshot
          ? "No tasks read yet."
          : !complete || stale || failed
            ? "Queue not fully read."
            : total > 0
              ? "No request details read."
              : "Nothing to decide.";
  const items = ordered.map((row) => ({ ...queueItem(row, nowMs), returnTo: `${location.pathname}${location.search}` }));

  return (
    <DecisionQueue
      items={items}
      total={!hasSnapshot ? 0 : unread > 0 ? null : total || items.length}
      totalNote={stale && complete ? "outdated" : undefined}
      title="Decisions"
      compact
      action={{ label: "All decisions →", to: "/tasks?view=waiting" }}
      headerAction={!failed && hasSnapshot && complete && !stale && total > 1 ? (
        <Button asChild variant="outline" className="rounded-lg">
          <Link to="/tasks/focus" state={{ returnTo: location.pathname + location.search }}>Review one at a time</Link>
        </Button>
      ) : null}
      limit={DECIDE_ROWS}
      empty={empty}
      className="flex-1"
    />
  );
}

// --- one site ---------------------------------------------------------------

/**
 * The one site's own lead: the Overview's strip and chart for that site, read
 * through the same view the Overview reads (so opening the site is instant),
 * over the default 28 days.
 */
function OneSiteLead({ site, connections, nowMs, watch }: {
  site: AssetCard; connections: ConnectionReads; nowMs: number; watch: boolean;
}) {
  const { data } = useAssetDetail(site.id, "overview", { watch });
  const to = `/assets/${encodeURIComponent(site.id)}`;
  const aside = (
    <>
      <SeverityDot severity={site.worstSeverity} title={openAlertsLabel(site.openError, site.openWarn)} />
      <DataSourceIcons sources={sourceReadings(site.id, site.dataSources, connections, nowMs)} />
      <Link
        to={to}
        className={cn("text-xs font-medium text-foreground underline-offset-4 hover:underline", pillControlClass, "max-sm:-my-2.5 max-sm:inline-flex max-sm:items-center")}
      >
        {site.displayName} →
      </Link>
    </>
  );
  return (
    <div data-one-site-lead={site.id}>
      {data && viewCovers(data, "overview") ? (
        <>
          <div className="mb-3 flex flex-wrap items-center justify-end gap-2">{aside}</div>
          <OneSiteNumbers data={data} connections={connections} nowMs={nowMs} />
        </>
      ) : (
        // Until the site's read arrives: the site itself, in the place its
        // numbers will take, so nothing below jumps when they land.
        <div className="flex min-h-[152px] flex-wrap items-start justify-end gap-2 py-3">
          {aside}
        </div>
      )}
    </div>
  );
}

function OneSiteNumbers({ data, connections, nowMs }: {
  data: AssetDetailFor<"overview">; connections: ConnectionReads; nowMs: number;
}) {
  const measures = overviewMeasuresForSite(data, DEFAULT_RANGE_DAYS, nowMs, connections);
  const report = siteLead(data, DEFAULT_RANGE_DAYS, nowMs);
  const usesStandaloneChart = report.kind === "clarity" || report.kind === "rankings";
  return <>
    {measures.length > 0 || !usesStandaloneChart ? <OverviewNumbers data={data} measures={measures} connections={connections} days={DEFAULT_RANGE_DAYS} nowMs={nowMs} /> : null}
    {usesStandaloneChart ? <SiteLead data={data} days={DEFAULT_RANGE_DAYS} nowMs={nowMs} /> : null}
  </>;
}

// --- first run --------------------------------------------------------------

/** First-run steps: add a site, connect its first source, see its first
 * number. `firstRunSteps` ticks what the store shows is done and makes the
 * next one the screen's one primary action. */
const FIRST_RUN_ICON: Record<FirstRunStepKey, typeof Plus> = {
  add: Plus,
  connect: Cable,
  number: Activity,
};

const FIRST_RUN_COPY = {
  add: ["What should Notice improve?", "You’ll choose a goal after adding your website or app."],
  connect: ["Choose what to measure", "Which report shows how people find or use your product?"],
  number: ["Waiting for the first report", null],
};

/** The current setup step follows the newest site until it reports a measurement. */
export function FirstRun({
  steps = firstRunSteps(null, []),
  footer,
}: {
  steps?: FirstRunStep[];
  /** A line under the steps: Home puts the clock proposal here, which draws
   * nothing once the clock is chosen. */
  footer?: ReactNode;
}) {
  const current = steps.find(step => step.state === "current")?.key ?? "add";
  const [title, description] = FIRST_RUN_COPY[current];
  const waiting = useWorkspaceReadOnlyReason() !== null && current !== "number";
  return (
    <Card className="@container" data-first-run>
      <div className="grid gap-6 @3xl:grid-cols-[minmax(0,1fr)_42%] @3xl:gap-10">
        <div className="relative h-28 overflow-hidden rounded-panel @sm:h-40 @3xl:order-last @3xl:h-auto">
          <img src={deskArt} alt="" className="absolute inset-0 size-full object-cover" />
        </div>
        <CardContent className="flex min-w-0 flex-col justify-center gap-6 p-0 @3xl:py-6">
          <div className="space-y-2">
            <h2 className="text-2xl font-semibold tracking-tight text-pretty @sm:text-3xl">{waiting ? "Waiting for setup" : title}</h2>
            {(waiting || description) && <p className="max-w-md text-sm leading-relaxed text-pretty text-muted-foreground">
              {waiting ? "The workspace owner can finish setup. Results will appear here when data arrives." : description}
            </p>}
          </div>
          {!waiting && <ol className="space-y-4">
            {steps.map((step, index) => {
              const Icon = step.state === "done" ? Check : FIRST_RUN_ICON[step.key];
              return (
                <li key={step.key} data-first-run-step={index + 1} data-first-run-state={step.state}
                  aria-current={step.state === "current" ? "step" : undefined} className="flex items-center gap-3">
                  <span aria-hidden className={cn("grid size-10 shrink-0 place-items-center rounded-control",
                    step.state === "next" ? "bg-muted text-muted-foreground" : "bg-accent-soft text-accent-text")}>
                    <Icon className="size-5" />
                  </span>
                  <div className="flex min-w-0 flex-col wrap-anywhere">
                    <span className="text-xs tabular-nums text-muted-foreground">Step {index + 1}</span>
                    <FirstRunAction step={step} />
                  </div>
                </li>
              );
            })}
          </ol>}
          {footer}
        </CardContent>
      </div>
    </Card>
  );
}

/** A step as the one thing it can be: said as done, the primary action, a
 * link, or — with nowhere to go yet — its title alone. */
function FirstRunAction({ step }: { step: FirstRunStep }) {
  if (step.state === "done") {
    return <span className="font-medium text-muted-foreground">{step.title}</span>;
  }
  if (step.state === "current") {
    return step.key === "add" || step.to === null ? (
      <AddSiteButton className="mt-1 h-auto min-h-11 max-w-full self-start whitespace-normal px-4 py-2 text-left text-sm">
        {step.title}
      </AddSiteButton>
    ) : (
      <Button asChild className="mt-1 h-auto min-h-11 max-w-full self-start whitespace-normal px-4 py-2 text-left text-sm">
        <Link to={step.to}>{step.title}</Link>
      </Button>
    );
  }
  return step.to === null ? (
    <span className="font-medium text-muted-foreground">{step.title}</span>
  ) : (
    <Link
      to={step.to}
      className="inline-flex min-h-11 items-center rounded-control font-medium text-accent-text underline-offset-4 outline-none hover:underline focus-visible:underline focus-visible:ring-2 focus-visible:ring-ring"
    >
      {step.title}
    </Link>
  );
}

export default HomeRoute;
