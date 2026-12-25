import { ProductGoal } from "./ProductGoal";
import { useCanEditWorkspace, useCustomerServer } from '@/lib/browser-context';
import type { AssetDetailFor } from "@shared/asset-detail-views";
import { Ban, Check } from "lucide-react";
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import type {
  AssetGa4Config,
  FetchFailure,
  HygieneCheckHistory,
  HygieneHistory,
  HygienePageSpeed,
  HygieneSecurityHeaders,
  HygieneStatus,
  PulseMetric,
} from "@shared/asset-detail";
import { assetSetupChecklist } from "@shared/asset-setup";
import { productReportSummary } from "@shared/product-reports";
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
import type { SeriesPointOrGap } from "@shared/surface";
import { SavesPaused } from "@/components/SavesPaused";
import { AgeBadge } from "@/components/AgeBadge";
import { InfoTooltip } from "@/components/InfoTooltip";
import { IntegrationLogo } from "@/components/IntegrationLogo";
import { IntegrationStateChip } from "@/components/IntegrationStateChip";
import { useConnections } from "@/hooks/useConnections";
import { ScheduledLanesPanel } from "@/components/ScheduledLanes";
import { StateChip, type StateTone, type StatusSubject } from "@/components/StateChip";
import { Sparkline } from "@/components/surface/Sparkline";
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
import { cn } from "@/lib/utils";
import { Eyebrow, Hero, Panel, LaneAge } from "@/routes/asset-detail/shared";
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
      {data.scheduledLanes !== null ? (
        <ScheduledLanesPanel lanes={data.scheduledLanes} nowMs={nowMs} />
      ) : null}
      {!compact && failures}
      {!compact && daily}
      <SiteHealthSection hygiene={data.hygiene} nowMs={nowMs} />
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

/**
 * The four hygiene statuses, in words and in colour.
 *
 * `error` and `unreachable` stay apart, exactly as they are at rest: "the origin
 * answered, but not with anything usable" is evidence about the asset, and
 * "we never reached the origin" is evidence about the fetch. Only the first is
 * an accusation, so only the first takes the error tone; a night we could not
 * look reads muted, because a gap in observation is not a finding.
 */
const HYGIENE_STATE: Record<HygieneStatus, { label: string; tone: StateTone }> = {
  ok: { label: "Fine", tone: "affirmative" },
  warn: { label: "Flagged", tone: "caution" },
  error: { label: "Bad response", tone: "critical" },
  unreachable: { label: "Not reached", tone: "na" },
};

/** A series of fewer than three points is a number, not a shape. */
const HYGIENE_MIN_SERIES = 3;

/**
 * One check's measured series, as a number and — when there is enough of it to
 * be a shape — a line.
 *
 * A failed check retains its dated empty position rather than becoming zero
 * or disappearing between successful checks.
 */
function HygieneSeries({
  history,
  unit,
  ariaLabel,
  nowMs,
}: {
  history: HygieneCheckHistory;
  unit: string;
  ariaLabel: string;
  nowMs: number;
}) {
  const points: SeriesPointOrGap[] = history.readings.map((reading) => ({ t: reading.date, v: reading.value }));
  const observations = points.filter((point) => point.v !== null).length;
  const latest = history.latest;
  const state = latest ? HYGIENE_STATE[latest.status] : null;
  return (
    <div
      className="min-w-0 border-t border-border/60 pt-3"
      data-hygiene-check={history.check}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <Eyebrow>{ariaLabel}</Eyebrow>
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {state ? <StateChip label={state.label} tone={state.tone} subject={`hygiene:${history.check}`} /> : null}
          <AgeBadge
            iso={latest?.observedAt ?? null}
            cadenceHours={CADENCE_HOURS.hygiene}
            nowMs={nowMs}
          />
        </div>
      </div>
      {/* The small-multiple value: `text-xl` and not the 28px KPI type,
          because three of these sit in one strip. */}
      <div className="mt-2 flex flex-col gap-0.5">
        <span className="text-xl font-semibold tabular-nums">
          {latest?.value !== null && latest?.value !== undefined
            ? formatInt(latest.value)
            : "—"}
        </span>
        <span className="text-xs text-muted-foreground">
          {latest ? unit : "never checked"}
        </span>
      </div>
      {/* The full-width sparkline: the line is the shape; the number above it
          is the number. */}
      {observations >= HYGIENE_MIN_SERIES ? (
        <Sparkline
          className="mt-2"
          data={points}
          size="wide"
          area
          readout
          format={(value) => `${formatInt(value)} ${unit}`}
          ariaLabel={`${ariaLabel} over the stored nightly history`}
        />
      ) : null}
      {observations >= HYGIENE_MIN_SERIES ? (
        <InfoTooltip className="mt-1" label={`${ariaLabel} trend details`} trigger="7-day average">{formatSeriesDate(points[0]!.t)}–{formatSeriesDate(points.at(-1)!.t)} · observed checks only</InfoTooltip>
      ) : null}
    </div>
  );
}

/** Header names as sites write them. */
const SECURITY_HEADER_LABELS: Record<string, string> = {
  "strict-transport-security": "Strict-Transport-Security",
  "content-security-policy": "Content-Security-Policy",
  "x-content-type-options": "X-Content-Type-Options",
  "x-frame-options": "X-Frame-Options",
  "referrer-policy": "Referrer-Policy",
  "permissions-policy": "Permissions-Policy",
};

/** Which of the six security headers the home page sent on its newest judged
 * reading, the missing ones named. */
function SecurityHeadersTile({
  history,
  headers,
  nowMs,
}: {
  history: HygieneCheckHistory | undefined;
  headers: HygieneSecurityHeaders | null;
  nowMs: number;
}) {
  const latest = history?.latest ?? null;
  const state = latest ? HYGIENE_STATE[latest.status] : null;
  const sent = headers?.headers.filter((header) => header.present).length ?? 0;
  const missing = headers?.headers.filter((header) => !header.present) ?? [];
  return (
    <div className="min-w-0 border-t border-border/60 pt-3" data-hygiene-check="security-headers">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <Eyebrow>Security headers</Eyebrow>
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {state ? <StateChip label={state.label} tone={state.tone} subject="hygiene:security-headers" /> : null}
          <AgeBadge iso={latest?.observedAt ?? null} cadenceHours={CADENCE_HOURS.hygiene} nowMs={nowMs} />
        </div>
      </div>
      <div className="mt-2 flex flex-col gap-0.5">
        <span className="text-xl font-semibold tabular-nums">
          {headers ? `${sent} of ${headers.headers.length}` : "—"}
        </span>
        <span className="text-xs text-muted-foreground">
          {headers ? "sent by the home page" : latest ? "not read yet" : "never checked"}
        </span>
      </div>
      {missing.length > 0 ? (
        <p className="mt-2 mb-0 break-words text-xs text-muted-foreground" data-hygiene-missing-headers>
          Missing: {missing.map((header) => SECURITY_HEADER_LABELS[header.name] ?? header.name).join(", ")}
        </p>
      ) : null}
    </div>
  );
}

type VitalRating = "good" | "needs improvement" | "poor";

/** Google's published thresholds for each p75: good at or under the first,
 * poor over the second. */
const VITAL_THRESHOLDS = { lcp: [2500, 4000], inp: [200, 500], cls: [0.1, 0.25] } as const;

function vitalRating(metric: keyof typeof VITAL_THRESHOLDS, value: number): VitalRating {
  const [good, poor] = VITAL_THRESHOLDS[metric];
  return value <= good ? "good" : value > poor ? "poor" : "needs improvement";
}

const VITAL_INK: Record<VitalRating, string> = {
  good: "text-foreground",
  "needs improvement": "text-warn",
  poor: "text-error",
};

const VITAL_ROWS = [
  { metric: "lcp", label: "Largest paint (LCP)", format: (v: number) => `${(v / 1000).toFixed(1)} s` },
  { metric: "inp", label: "Response to input (INP)", format: (v: number) => `${formatInt(v)} ms` },
  { metric: "cls", label: "Layout shift (CLS)", format: (v: number) => v.toFixed(2) },
] as const;

/** The site's page speed as real Chrome users saw it: the 75th percentile of
 * each vital, with its rating word. */
function PageSpeedTile({ speed, nowMs }: { speed: HygienePageSpeed | null; nowMs: number }) {
  const vitals = speed?.vitals ?? null;
  return (
    <div className="min-w-0 border-t border-border/60 pt-3" data-hygiene-check="crux-vitals">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <Eyebrow>Page speed</Eyebrow>
        <AgeBadge iso={speed?.observedAt ?? null} cadenceHours={CADENCE_HOURS.hygiene} nowMs={nowMs} />
      </div>
      {speed === null ? (
        <span className="mt-2 block text-xs text-muted-foreground">not measured yet</span>
      ) : vitals === null ? (
        <span className="mt-2 block text-xs text-muted-foreground">Too few Chrome visits to measure</span>
      ) : (
        <>
          <ul className="mt-2 flex flex-col gap-1">
            {VITAL_ROWS.map(({ metric, label, format }) => {
              const value = vitals[metric];
              const rating = value === null ? null : vitalRating(metric, value);
              return (
                <li key={metric} className="flex items-center justify-between gap-2 text-xs" data-hygiene-vital={metric}>
                  <span className="min-w-0 break-words text-muted-foreground">{label}</span>
                  <span className="flex shrink-0 items-baseline gap-1.5">
                    <span className="font-medium tabular-nums">{value === null ? "—" : format(value)}</span>
                    {rating ? <span className={cn("font-medium", VITAL_INK[rating])}>{rating}</span> : null}
                  </span>
                </li>
              );
            })}
          </ul>
          <span className="mt-2 block text-xs text-muted-foreground">
            75th percentile · {speed.formFactor === "DESKTOP" ? "desktops" : "phones"}
          </span>
        </>
      )}
    </div>
  );
}

/**
 * The nightly served-layer history. A rule fires on a step change; only the
 * history shows a slope. Read-only and absent when empty: the Tower cannot run
 * a check, so a section with no readings is a dead end rather than an
 * invitation.
 */
function SiteHealthSection({
  hygiene,
  nowMs,
}: {
  hygiene: HygieneHistory | null;
  nowMs: number;
}) {
  // The hourly uptime check writes the home-page reading on its own; this
  // section is the nightly sweep's history, so it waits for that sweep rather
  // than drawing two "never" tiles on a new site.
  if (!hygiene || (hygiene.robots.latest === null && hygiene.sitemap.latest === null && !hygiene.pageSpeed)) return null;
  const robotsState = hygiene.robots.latest
    ? HYGIENE_STATE[hygiene.robots.latest.status]
    : null;
  return (
    <Panel title="Product health" count={`last ${hygiene.windowDays} days`}>
      <div className="grid gap-6 sm:grid-cols-3">
        <HygieneSeries
          history={hygiene.htmlDepth}
          unit="words of visible text"
          ariaLabel="Served home page"
          nowMs={nowMs}
        />

        <div
          className="min-w-0 border-t border-border/60 pt-3"
          data-hygiene-check="robots-ai-access"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <Eyebrow>AI crawler access</Eyebrow>
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              {robotsState ? (
                <StateChip label={robotsState.label} tone={robotsState.tone} subject="hygiene:robots-ai-access" />
              ) : null}
              <AgeBadge
                iso={hygiene.robots.latest?.observedAt ?? null}
                cadenceHours={CADENCE_HOURS.hygiene}
                nowMs={nowMs}
              />
            </div>
          </div>
          {hygiene.bots.length === 0 ? (
            <span className="mt-2 block text-xs text-muted-foreground">
              No robots.txt to resolve — nothing is claimed about any crawler.
            </span>
          ) : (
            <ul className="mt-2 flex flex-col gap-1">
              {hygiene.bots.map((bot) => (
                <li
                  key={bot.bot}
                  className="flex items-center justify-between gap-2 text-xs"
                  data-hygiene-bot={bot.bot}
                >
                  <span className="min-w-0 break-words text-muted-foreground">{bot.bot}</span>
                  {/* Glyph and word: allowed/blocked survives a screenshot with
                      the colour stripped. */}
                  <span
                    className={cn(
                      "flex shrink-0 items-center gap-1 font-medium",
                      bot.allowed ? "text-foreground" : "text-error",
                    )}
                  >
                    {bot.allowed ? (
                      <Check className="size-3.5" aria-hidden />
                    ) : (
                      <Ban className="size-3.5" aria-hidden />
                    )}
                    {bot.allowed ? "allowed" : "blocked"}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>

        <HygieneSeries
          history={hygiene.sitemap}
          unit="URLs listed"
          ariaLabel="Sitemap"
          nowMs={nowMs}
        />

        <SecurityHeadersTile history={hygiene.securityHeaders} headers={hygiene.headers ?? null} nowMs={nowMs} />

        <PageSpeedTile speed={hygiene.pageSpeed ?? null} nowMs={nowMs} />
      </div>
    </Panel>
  );
}
