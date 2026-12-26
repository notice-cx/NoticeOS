import { ProductGoal } from "./ProductGoal";
import { useCanEditWorkspace, useCustomerServer } from '@/lib/browser-context';
import type { AssetDetailFor } from "@shared/asset-detail-views";
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import type {
  AssetGa4Config,
  FetchFailure,
  PulseMetric,
} from "@shared/asset-detail";
import { assetSetupChecklist } from "@shared/asset-setup";
import { revenueCalendarDate } from "@shared/daily-revenue";
import { productReportSummary } from "@shared/product-reports";
import { sourceHistory } from "./overview-measures";
import { sourceHistoryHeadline, sourceHistoryRowSummary } from "./source-history-presentation";
import { reportMetrics, SIGNED_IN_USERS } from "./report-metrics";
import { NIGHTLY_REPORT_LANE_ID, PROPERTY_DATA_SOURCE_IDS, UPTIME_LANE_ID, integrationLabel, type AssetIntegrationLane, type AssetIntegrations, type IntegrationEvidence } from "@shared/integrations";
import { ageMs, formatAge } from "@shared/freshness";
import { integrationFailureMessage, type IntegrationHealthItem } from "@noticeos/contract/integration-health";
import { integrationProvider } from "@noticeos/contract/integrations";
import { STRIPE_REVENUE_LANE } from "@noticeos/contract/configuration";
import { connectionFacts, laneStatus, sourceReadings, type ConnectionKind } from "@shared/connection-status";
import { connectable, connectHref, connectsInPanel, firstToConnect, providerName } from "@shared/connect-panel";
import { connectBlockers } from "@shared/integrations-page";
import { ProviderConnectPanel, providerPanelOpening, type ProviderPanelOpening } from "@/routes/integrations/ProviderConnectPanel";
import { INTEGRATION_HEALTH_KEY } from "@/hooks/useIntegrationHealth";
import { INTEGRATION_PROVIDERS_KEY, useIntegrationProviders } from "@/hooks/useIntegrationProviders";
import { useWall } from "@/hooks/useWall";
import { useSettings } from "@/hooks/useSettings";
import { formatNextRun, nextCollectionRun, utcRunReference } from "@shared/scheduled-jobs";
import { CADENCE_HOURS } from "@shared/wall";
import { SavesPaused } from "@/components/SavesPaused";
import { InfoTooltip } from "@/components/InfoTooltip";
import { IntegrationLogo } from "@/components/IntegrationLogo";
import { IntegrationStateChip } from "@/components/IntegrationStateChip";
import { useConnections } from "@/hooks/useConnections";
import { ScheduledLanesPanel } from "@/components/ScheduledLanes";
import type { StatusSubject } from "@/components/StateChip";
import { Sparkline } from "@/components/surface/Sparkline";
import { SourceHistory } from "@/components/viz/SourceHistory";
import { showSourceStatus } from "@/components/viz/source-history";
import { ListPanel, ListRow } from "@/components/surface/ListPanel";
import { ReadingColumn, SectionPair } from "@/components/surface/SectionLayout";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { humanizeMetric, pullFailureCause, READINGS_SHOWN } from "@shared/alert-language";
import { formatInt, formatSeriesDate, formatTimestamp } from "@/lib/format";
import { siteHealthRow, sourceColumns } from "@/lib/viz-adapters";
import { cn } from "@/lib/utils";
import { Hero, Panel, LaneAge } from "@/routes/asset-detail/shared";
import { SetupChecklistPanel } from "@/routes/asset-detail/SetupChecklist";
import {
  GA4_LANE_ID,
  Ga4LaneConfig,
  LaneConfig,
  LanePostureAction,
  NotApplicableLanes,
} from "@/routes/asset-detail/LaneConfig";
import { declineReason, declineReasonLabel } from "@shared/lane-decline";

/**
 * The Sources tab: where this asset's numbers come from. The setup checklist
 * is the hero while the asset is still being set up and renders nothing on a
 * live asset, where the data sources take the first screen. What this source's
 * own record says is inside its row; what is still owed stays on the face of
 * the row, because that is the next action rather than an explanation.
 */
export function SourcesTab({
  data,
  nowMs,
}: {
  data: AssetDetailFor<"sources">;
  nowMs: number;
}) {
  const { credentials, items } = useConnections();
  const readings = sourceReadings(data.asset.id, data.integrations.sources, { credentials, items }, nowMs);
  const setup = assetSetupChecklist({
    id: data.asset.id,
    displayName: data.asset.displayName,
    status: data.asset.status,
    sources: readings,
    firstReportAt: data.asset.firstReportAt,
    reportDays: data.asset.reportDays,
    latestReportAt: data.freshness.pulseReceivedAt,
    noNightlyReport: data.asset.noNightlyReport,
    nowMs,
  });
  const metrics = reportMetrics(data);
  // Each metric stacks into four lines in a narrow column. Keep longer tables
  // and the System's automation grid at full width, in report order.
  const compact = data.scheduledLanes === null && metrics.length <= 3;
  // A source read here keeps the state its row above has.
  const visible = new Set(readings.filter(showSourceStatus).map((reading) => reading.id));
  const card = { id: data.asset.id, displayName: data.asset.displayName,
    dataSources: data.integrations.sources.filter((source) => visible.has(source.id)) };
  const history = sourceHistory(data, siteHealthRow(card, { credentials, items }, nowMs), sourceColumns([card]),
    revenueCalendarDate(new Date(nowMs), data.osTimeZone));
  const failures = data.wiring.pull ? (
    <ReadingColumn><FetchFailuresPanel failures={data.fetchFailures} nowMs={nowMs} /></ReadingColumn>
  ) : null;
  const daily = data.metrics.length > 0 || data.freshness.pulseReceivedAt !== null ? (
    <PulseMetricsSection
      metrics={metrics}
      reportDate={data.wiring.lastPulseDate}
      pulseReceivedAt={data.freshness.pulseReceivedAt}
      nowMs={nowMs}
    />
  ) : null;
  return (
    <div className="flex flex-col gap-8">
      <SavesPaused />
      <ProductGoal data={data} readings={readings} nowMs={nowMs} />
      <SectionPair>
        <div className="flex min-w-0 flex-col gap-4">
          <Hero>
            <IntegrationsSection
              integrations={data.integrations}
              asset={data.asset.id}
              ga4Config={data.ga4Config}
              nowMs={nowMs}
            />
          </Hero>
          {setup ? <SetupChecklistPanel setup={setup} /> : null}
          {compact && failures}
        </div>
        {compact && daily}
      </SectionPair>
      {history.rows.length > 0 ? (
        <SourceHistory
          rows={history.rows.map((row) => ({ ...row, summary: sourceHistoryRowSummary(row) }))}
          headline={sourceHistoryHeadline(history.rows, nowMs)}
          domain={history.domain}
          nowMs={nowMs}
        />
      ) : null}
      {data.scheduledLanes !== null ? (
        <ScheduledLanesPanel lanes={data.scheduledLanes} nowMs={nowMs} />
      ) : null}
      {!compact && failures}
      {!compact && daily}
    </div>
  );
}

// --- integrations (observed health + file-backed applicability) -------------

/** Attention first, then the settled ones. A source that needs something is the
 * reason this panel exists; a working one is a tick you scroll past. */
const KIND_RANK: Record<ConnectionKind | "not-applicable", number> = {
  reconnecting: 2,
  failing: 0, overdue: 1, unknown: 2, "not-checked": 3, collecting: 4, "key-accepted": 5, working: 6,
  "not-connected": 7, "not-using": 8, "not-applicable": 9,
};

type LaneReading = ReturnType<typeof laneStatus>;

/**
 * The asset's data sources, each row wearing the one status the connection
 * model gives this asset's site, so a source never reads Not connected here
 * while its provider reads Working on Integrations. A row opens in place on
 * what it needs. `limit` is seven, the direct sources an asset has: a panel
 * showing three of six has hidden half the work.
 */
function IntegrationsSection({
  integrations,
  asset,
  ga4Config,
  nowMs,
}: {
  integrations: AssetIntegrations;
  /** Whose page this is — the `{asset}` a per-asset config register is scoped to. */
  asset: string;
  ga4Config: AssetGa4Config;
  nowMs: number;
}) {
  const canEdit = useCanEditWorkspace();
  const { credentials, items } = useConnections();
  // The connect panel opens over this page, with this site first; every other
  // provider still links to its own page.
  const providers = useIntegrationProviders();
  const wall = useWall();
  const queryClient = useQueryClient();
  // Where the panel opened is fixed when it opens: a key accepted in it makes
  // the provider connected, and the panel must go on to that key's sites.
  const [connecting, setConnecting] = useState<{ provider: string; opened: ProviderPanelOpening } | null>(null);
  const panel = (providers.data?.providers ?? []).find((status) => status.provider.id === connecting?.provider) ?? null;
  const blockers = providers.data ? connectBlockers(providers.data) : [];
  // Until the providers are read, a row's Connect is the link to the same
  // panel on Integrations — never a press that does nothing.
  const openPanel = providers.data && canEdit ? (provider: string) => {
    const status = providers.data.providers.find((entry) => entry.provider.id === provider);
    if (status) setConnecting({ provider, opened: providerPanelOpening(status) });
  } : undefined;
  const names = new Map((wall.data?.assets ?? []).map((entry) => [entry.id, entry.displayName]));
  const changed = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: INTEGRATION_PROVIDERS_KEY }),
      queryClient.invalidateQueries({ queryKey: INTEGRATION_HEALTH_KEY }),
      queryClient.invalidateQueries({ queryKey: ["asset-detail", asset] }),
    ]);
  };
  const read = (lane: AssetIntegrationLane) => laneStatus({
    laneId: lane.catalog.id, assetId: asset, cell: lane.cell, scope: lane.catalog.scope, credentials, items, nowMs,
  });
  const entries = integrations.lanes
    .filter((l) => l.cell.declared !== "not-applicable")
    .map((lane) => ({ lane, reading: read(lane) }))
    .sort((a, b) => KIND_RANK[a.reading.kind] - KIND_RANK[b.reading.kind] || a.lane.catalog.label.localeCompare(b.lane.catalog.label));
  const applicable = entries.filter(({ lane: { cell }, reading }) => {
    if (reading.kind === "not-using" || reading.kind === "not-applicable") return false;
    // The automatic uptime slot may be declared before the first check.
    if (cell.laneId === UPTIME_LANE_ID && reading.kind === "not-checked" &&
      !cell.evidence.some(item => item.at) && !cell.note?.trim()) return false;
    return reading.kind !== "not-connected" || canEdit || cell.mapped || cell.evidence.length > 0;
  });
  const skipped = entries.filter(({ reading }) => reading.kind === "not-using");
  const notApplicable = integrations.lanes.filter((l) => l.cell.declared === "not-applicable" && l.cell.note?.trim());
  // Keep a source's editor mounted when a status refresh changes its position.
  // Editors also have a second list for setup. Viewers see the configured sources together.
  const direct = applicable.filter(({ lane }) => !canEdit || PROPERTY_DATA_SOURCE_IDS.has(lane.catalog.id) || lane.catalog.id === NIGHTLY_REPORT_LANE_ID);
  const optional = applicable.filter(entry => !direct.includes(entry));
  const working = direct.filter(({ reading }) => reading.kind === "working").length;
  const otherWorking = optional.filter(({ reading }) => reading.kind === "working").length;
  const allWorking = working > 0 && working === direct.length;
  // The first source still to connect carries the page's one primary action;
  // every other Connect is the outline weight. The same rule picks Home's
  // next first-run step (`firstToConnect`).
  const firstConnect = firstToConnect(direct.map(({ lane, reading }) => ({
    id: lane.cell.laneId, label: lane.catalog.label, kind: reading.kind, provider: reading.provider,
  })))?.id ?? null;
  const row = ({ lane, reading }: (typeof entries)[number]) => (
    <LaneRow key={lane.cell.laneId} lane={lane} reading={reading} asset={asset} ga4Config={ga4Config} nowMs={nowMs} primary={lane.cell.laneId === firstConnect} onConnect={openPanel} />
  );
  return (
    <div id="integrations" className="flex scroll-mt-4 flex-col gap-3 [&>details+details]:-mt-3">
      <ListPanel
        regionLabel="Data sources"
        title={allWorking ? `${working} ${working === 1 ? "source" : "sources"} working` : "Connections"}
        count={!allWorking && working > 0 ? `${working} working` : undefined}
        limit={7}
        empty="No active sources yet."
        // Every row carries its own Connect; this is the way to all of them.
        action={{ label: "All integrations", to: "/integrations" }}
      >
        {direct.map(row)}
      </ListPanel>
      {/* The sources beyond the site's own data, revenue and deploys, as a
          second list. `ListPanel` keeps three rows and discloses the rest. */}
      {optional.length > 0 ? (
        <ListPanel title="More sources" count={otherWorking > 0 ? `${otherWorking} working` : undefined} limit={3}>
          {optional.map(row)}
        </ListPanel>
      ) : null}
      {skipped.length > 0 && (
        <details className="border-t border-border">
          <summary className="cursor-pointer py-3 text-sm font-medium focus-visible:outline-ring">Sources turned off</summary>
          <ul className="-mx-2 divide-y divide-border pb-2">
            {skipped.map(({ lane, reading }) => <LaneRow key={lane.cell.laneId} lane={lane} reading={reading} asset={asset} ga4Config={ga4Config} nowMs={nowMs} />)}
          </ul>
        </details>
      )}
      {notApplicable.length > 0 && <NotApplicableLanes lanes={notApplicable} />}
      {canEdit && panel && connecting ? (
        <ProviderConnectPanel
          status={panel}
          opened={connecting.opened}
          asset={asset}
          // This page has no blocker banner, so the panel says why Connect is
          // off, once, with the command that clears it.
          canConnect={blockers.length === 0}
          blockers={blockers}
          items={items ?? []}
          names={names}
          onClose={() => setConnecting(null)}
          onChanged={changed}
        />
      ) : null}
    </div>
  );
}

function LaneRow({
  lane,
  reading,
  asset,
  ga4Config,
  nowMs,
  primary = false,
  onConnect,
}: {
  lane: AssetIntegrationLane;
  reading: LaneReading;
  asset: string;
  ga4Config: AssetGa4Config;
  nowMs: number;
  /** This row's Connect is the page's one primary action. */
  primary?: boolean;
  /** Open a provider's connect panel over this page. */
  onConnect?: (provider: string) => void;
}) {
  const canEdit = useCanEditWorkspace();
  const { catalog, cell } = lane;
  const { kind, site, provider } = reading;
  const subject: StatusSubject = `source:${asset}:${catalog.id}`;
  const failure: IntegrationHealthItem | null = site?.failure ?? null;
  const label = integrationLabel(catalog.id, catalog.label);
  const facts = site ? connectionFacts(site) : [];
  const uptime = catalog.id === UPTIME_LANE_ID && cell.evidence[0]?.at ? cell.evidence[0] : null;
  const note = cell.declared !== "skipped" && cell.note?.trim() && !declineReason(cell.note) ? cell.note : null;
  const blocker = note && !failure && (kind === "failing" || kind === "overdue") && catalog.id !== "ad-network" ? note : null;
  const identity = [cell.ref, cell.since ? `since ${cell.since}` : null].filter(Boolean).join(" · ");
  const context = cell.evidence.filter((entry) => entry !== uptime);
  const details = facts.length > 0 || uptime !== null || identity || (note && !blocker) || context.length > 0 ? (
    <InfoTooltip label={`${label} details`}>
      {facts.map((fact) => <span key={fact.key}>{fact.label}</span>)}
      {uptime ? <UptimeCheck evidence={uptime} nowMs={nowMs} /> : null}
      {identity ? <span>{identity}</span> : null}
      {note && !blocker ? <span data-lane-note>{note}</span> : null}
      {context.map((item, index) => <span key={index}>{item.source} · {item.detail}</span>)}
    </InfoTooltip>
  ) : null;
  const spec = provider ? integrationProvider(provider) : null;
  const stripe = catalog.id === STRIPE_REVENUE_LANE;
  const central = spec?.id === "google" || spec?.id === "posthog" || spec?.id === "mediavine" || spec?.id === "adsense" || stripe;
  const manage = central && spec && !connectable(reading) ? (
    <Button asChild size="sm" variant="ghost">
      <Link to={canEdit ? connectHref(spec.id, asset) : `/integrations?provider=${spec.id}`}
        aria-label={`${canEdit ? "Manage" : "View"} ${providerName(spec)}`}>
        {canEdit ? "Manage" : "View"}
      </Link>
    </Button>
  ) : undefined;
  // One action on the face: a source whose provider is not connected shows
  // Connect where its status would be, and it goes straight to the connect
  // panel for this asset without opening the row first. It carries the status
  // it stands for, so every status reader still finds this source Not connected.
  const stands = { "aria-label": `Connect ${spec ? providerName(spec) : ""}`, "data-source-connect": catalog.id, "data-status-for": subject, "data-connection": "not-connected" };
  const connect = canEdit && spec && connectable(reading) ? (
    // A provider that connects in the panel opens it over this page; any
    // other opens its own page on Integrations.
    !central && connectsInPanel(spec) && onConnect ? (
      <Button type="button" size="sm" variant={primary ? "default" : "outline"} onClick={() => onConnect(spec.id)} {...stands}>
        Connect
      </Button>
    ) : (
      <Button asChild size="sm" variant={primary ? "default" : "outline"}>
        <Link to={connectHref(spec.id, asset)} {...stands}>
          Connect
        </Link>
      </Button>
    )
  ) : undefined;
  // A failing source's one action is Fix, beside its Failing chip: the
  // connection itself, in the panel over this page for a provider that
  // connects there, else the provider's own page.
  const fix = canEdit && kind === "failing" && spec ? (
    !central && connectsInPanel(spec) && onConnect ? (
      <Button type="button" size="sm" variant="outline" onClick={() => onConnect(spec.id)} aria-label={`Fix ${providerName(spec)}`}>
        Fix
      </Button>
    ) : (
      <Button asChild size="sm" variant="outline">
        <Link to={central ? connectHref(spec.id, asset) : `/integrations?provider=${spec.id}`} aria-label={`Fix ${providerName(spec)}`}>Fix</Link>
      </Button>
    )
  ) : undefined;
  const action = connect ?? fix ?? manage;
  const declined = kind === "not-using" && cell.note ? declineReasonLabel(declineReason(cell.note) ?? cell.note) : null;
  const mediavineMoney = canEdit && spec?.id === "mediavine" && cell.mapped && !connect && kind !== "failing"
    ? <Link className="w-fit text-sm underline-offset-4 hover:underline" to={`/assets/${encodeURIComponent(asset)}/financials#mediavine`}>Revenue controls</Link>
    : null;
  const mapping = canEdit && !central && cell.since !== "" && lane.mapping.length > 0 ? <LaneConfig lane={lane} asset={asset} /> : null;
  const measurement = canEdit && cell.laneId === GA4_LANE_ID ? (
    <details className="text-sm">
      <summary className="min-h-9 cursor-pointer text-muted-foreground">Measurement settings</summary>
      <Ga4LaneConfig asset={asset} config={ga4Config} />
    </details>
  ) : null;
  const nightly = kind === "not-connected" && cell.laneId === NIGHTLY_REPORT_LANE_ID
    ? <Link to="/health" className="inline-flex min-h-11 w-fit items-center text-sm font-medium underline underline-offset-4">Nightly report in System health →</Link>
    : null;
  const status = connect || kind === "not-using" ? undefined : <IntegrationStateChip state={kind} subject={subject} lane={catalog.id} />;
  const summarized = kind === "working" && catalog.id !== UPTIME_LANE_ID;
  return (
    <ListRow
      hideMarker
      marks={{ "data-subject": subject }}
      rowActions={details || action ? <>{action}{details}</> : undefined}
      rowActionsInline={!stripe}
      title={<>
        {stripe ? <span className="inline-flex items-center gap-2"><IntegrationLogo provider="stripe" size="small" />{label}</span> : label}
        {summarized && <span className="sr-only"> {status}</span>}
      </>}
      caption={
        declined ? <span data-lane-reason>{declined}</span> : kind === "failing" && failure ? <span className="text-error">{integrationFailureMessage(failure)}</span>
          : uptime?.polarity === "against" ? <span className="text-error">{uptime.detail || "Home page could not be reached"}</span>
            : blocker ? <span data-lane-note>{blocker}</span>
              : kind === "collecting" && site === null && provider ? <NextRun provider={provider} nowMs={nowMs} />
                : undefined
      }
      value={summarized ? undefined : status}
      // The one decision the file owns, in use or Not using with a reason
      // chip, as the expanded row's action. A derived source has no cell to
      // decide on.
      actions={!canEdit || stripe || cell.since === "" ? undefined : <LanePostureAction lane={lane} asset={asset} />}
    >
      {mediavineMoney || mapping || measurement || nightly ? <>{mediavineMoney}{mapping}{measurement}{nightly}</> : null}
    </ListRow>
  );
}

/**
 * When the collection that asks for a newly mapped source next runs, from the
 * saved schedule. Nothing while the schedule is read; First run pending when
 * no run is scheduled.
 */
function NextRun({ provider, nowMs }: { provider: string; nowMs: number }) {
  const settings = useSettings();
  const customerServer = useCustomerServer();
  if (!settings.data && !settings.isError) return null;
  const next = settings.data ? nextCollectionRun(provider, settings.data.collection.schedules, nowMs, customerServer) : null;
  if (next === null) return <span data-next-run="">First run pending</span>;
  return (
    <span className="tabular-nums" data-next-run={next}>
      Next run <time dateTime={next} title={utcRunReference(next)}>{formatNextRun(next)}</time>
    </span>
  );
}

/**
 * When the OS last looked: the uptime row's one fact beside its Up or Down,
 * the check's age, and for a site that did not answer, what it answered with.
 * An Up whose first try failed says so after the age: "checked 12m ago · 1
 * failed try".
 */
function UptimeCheck({ evidence, nowMs }: { evidence: IntegrationEvidence; nowMs: number }) {
  const age = formatAge(ageMs(nowMs, evidence.at));
  const down = evidence.polarity === "against";
  // The check may be awaiting confirmation even when NoticeOS is online.
  const unverified = !down && evidence.verification === undefined;
  return (
    <span className={cn("tabular-nums", down && "text-error")}>
      {down ? `${evidence.detail} · checked ${age} ago`
        : unverified ? `${evidence.source} · ${age} ago`
          : evidence.detail ? `checked ${age} ago · ${evidence.detail}` : `checked ${age} ago`}
    </span>
  );
}

/**
 * Every failed nightly fetch, one line each: a mark, the cause in the
 * provider's own words, and when. A red mark is the outage still open, a muted
 * one a past outage. The full response rides the cause's hover.
 */
function FetchFailuresPanel({ failures, nowMs }: { failures: FetchFailure[]; nowMs: number }) {
  const rows = failures;
  return (
    <ListPanel
      title="Failed fetches"
      count={rows.length > 0 ? <span className="tabular-nums">{rows.length}</span> : undefined}
      limit={READINGS_SHOWN}
      empty="No record yet"
    >
      {rows.map((failure) => {
        const cause = pullFailureCause(failure.ruleInputs) ?? failure.message ?? "Fetch failed";
        const response = typeof failure.ruleInputs?.error === "string" ? failure.ruleInputs.error : cause;
        return (
          <ListRow
            key={failure.at}
            tone={failure.ongoing ? "error" : "info"}
            glyph="✗"
            marks={{ "data-fetch-failure": failure.ongoing ? "ongoing" : "past" }}
            title={<span title={response}>{cause}</span>}
            value={
              <time dateTime={failure.at} title={formatTimestamp(failure.at)} className="tabular-nums">
                {formatAge(ageMs(nowMs, failure.at))} ago
              </time>
            }
          />
        );
      })}
    </ListPanel>
  );
}

// --- daily metrics ---------------------------------------------------------
function PulseMetricsSection({
  metrics,
  reportDate,
  pulseReceivedAt,
  nowMs,
}: {
  metrics: PulseMetric[];
  reportDate: string | null;
  pulseReceivedAt: string | null;
  nowMs: number;
}) {
  return (
    <Panel
      title="Daily metrics"
      count={
        <LaneAge iso={pulseReceivedAt} nowMs={nowMs} cadenceHours={CADENCE_HOURS.pulse} />
      }
    >
      {metrics.length === 0 ? (
        <span className="text-xs text-muted-foreground">
          Metrics appear after this product’s first nightly report.
        </span>
      ) : (
        // `stacked`: a metric row without its 30-day trend is a number with no
        // direction, and the trend would otherwise be off the edge at 390px.
        <Table stacked>
          <TableHeader>
            <TableRow>
              <TableHead>Metric</TableHead>
              <TableHead className="text-right">Latest report · 24h{reportDate ? <> <span className="block text-xs font-normal">{formatSeriesDate(reportDate)}</span></> : null}</TableHead>
              <TableHead className="text-right">Prior reports · avg / day</TableHead>
              <TableHead className="w-36">History · daily counts</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {metrics.map((m) => {
              const summary = productReportSummary(m, reportDate);
              return (
              <TableRow key={m.name}>
                {/* The operator's words, not the envelope's key. `humanizeMetric`
                    is the same one `translateAlert` puts in every alert
                    headline. The raw key stays the row's React key and the
                    hover title, because it is what the operator greps the
                    envelope for. */}
                <TableCell className="font-medium" title={m.name}>
                  <span className="inline-flex min-w-0 max-w-full items-center gap-1.5 wrap-anywhere">{metricLabel(m.name)}
                    <InfoTooltip label={`${metricLabel(m.name)} report details`}>
                      <span className="block">Latest count: the last reported 24-hour period, not a live rolling total.</span>
                      <span className="block">{summary.previousMean === null ? "No prior reports to compare." : `Comparison: ${summary.previousCount} observed reports, ${formatSeriesDate(summary.previousFirst!)}–${formatSeriesDate(summary.previousLast!)}; the latest report is excluded.`}</span>
                      <span className="block">{summary.first && summary.last ? `Chart: daily counts · ${formatSeriesDate(summary.first)}–${formatSeriesDate(summary.last)} · UTC report dates` : "No report history."}</span>
                    </InfoTooltip>
                  </span>
                </TableCell>
                <TableCell label={`Latest report · 24h${reportDate ? ` · ${formatSeriesDate(reportDate)}` : ""}`} className="text-right tabular-nums">
                  {numOrDash(m.last24h)}
                </TableCell>
                <TableCell
                  label="Prior reports · avg / day"
                  className="text-right tabular-nums text-muted-foreground"
                >
                  {summary.previousMean === null ? "No prior reports" : <>
                    <span className="block">{summary.previousMean.toFixed(1)} · {summary.previousCount} {summary.previousCount === 1 ? "report" : "reports"}</span>
                  </>}
                </TableCell>
                <TableCell label="History · daily counts">
                  <Sparkline
                    data={summary.series}
                    size="cell"
                    average={false}
                    readout
                    ariaLabel={`${metricLabel(m.name)} daily report counts`}
                  />
                  {summary.missingDays > 0 ? <span className="block text-xs text-muted-foreground">{summary.missingDays} missing {summary.missingDays === 1 ? "day" : "days"}</span> : null}
                </TableCell>
              </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
    </Panel>
  );
}

function numOrDash(n: number | null): string {
  return n === null ? "—" : formatInt(n);
}

/** The envelope's metric key as a sentence subject — "plansSaved" → "Plans
 * saved". One humaniser for the desk: this is `translateAlert`'s. */
function metricLabel(metric: string): string {
  if (metric === SIGNED_IN_USERS) return "Signed-in users";
  const words = humanizeMetric(metric);
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : metric;
}
