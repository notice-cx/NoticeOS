import { FlowGraph } from "@/components/viz/FlowGraph";
import { systemFlow } from "@/lib/system-flow";
import { Link } from "react-router-dom";
import { TabPanel } from "@/components/Tabs";
import { HealthNavigation } from "./health/HealthNavigation";
import { JobRunGrid } from "./health/JobRunGrid";
import { ServiceOverview } from "./health/ServiceOverview";
import { useWorkflows } from "@/hooks/useWorkflows";
import { jobRunWeek } from "@/lib/health-job-runs";
import { IntegrationHealthPanel } from "@/components/IntegrationHealthPanel";
import { utcRunReference } from "@shared/scheduled-jobs";
import { Button } from "@/components/ui/button";
import { ChevronRight } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { CredentialSummary, IntegrationHealthItem } from "@noticeos/contract";
import {
  SITE_UNBLOCKER_KINDS,
  integrationLabel,
  unblockers,
  type DataSpendSummary,
  type IntegrationCatalogRow,
  type IntegrationCellBase,
  type IntegrationsHistory,
  type IntegrationsMatrix,
  type UnblockerKind,
  unusedWithoutConnectPath,
} from "@shared/integrations";
import { laneProvider, laneStatus, type ConnectionKind } from "@shared/connection-status";
import { legacyEnvProviders } from "@shared/integrations-page";
import { useBrowserRuntime } from "@/lib/browser-context";
import { formatAge } from "@shared/freshness";
import { evidenceInstant } from "@shared/signal-liveness";
import { productCount } from "@shared/site-noun";
import { IntegrationMatrix } from "@/components/IntegrationMatrix";
import { IntegrationSummaryStrip } from "@/components/IntegrationSummaryStrip";
import { PageHeader } from "@/components/PageHeader";
import { SegmentBar } from "@/components/SegmentBar";
import { DataBudgetRows } from "@/components/DataBudgetRows";
import { StateChip } from "@/components/StateChip";
import { HeroChart } from "@/components/surface/HeroChart";
import { Kpi, KpiStrip } from "@/components/surface/KpiStrip";
import { ListPanel, ListRow, type ListRowTone } from "@/components/surface/ListPanel";
import { SectionLabel, eyebrowClass } from "@/components/surface/SectionLabel";
import { SmallMultiple, SmallMultipleStrip } from "@/components/surface/SmallMultiple";
import { StatusBanner } from "@/components/surface/StatusBanner";
import { pillControlClass } from "@/components/ui/pill";
import { useConnections } from "@/hooks/useConnections";
import { useIntegrations } from "@/hooks/useIntegrations";
import { useNow } from "@/hooks/useNow";
import { formatPeriodMonth, formatUsd } from "@/lib/format";
import { cn } from "@/lib/utils";
import { connectionUrgency } from "@/routes/operating-views";
import { HealthModule } from "@/routes/home/HealthModule";
import { useSiteIssues } from "@/hooks/useSiteIssues";
import { useWall } from "@/hooks/useWall";
import { workflowRunAge } from "@shared/workflows";

function FreshnessChart({
  sources,
  nowMs,
}: {
  sources: IntegrationsHistory["sources"];
  nowMs: number;
}) {
  const worst = new Map<string, number>();
  for (const source of sources) {
    for (const point of source.points) {
      worst.set(point.t, Math.max(worst.get(point.t) ?? 0, point.v));
    }
  }
  const points = [...worst.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([t, v]) => ({ t, v }));
  // No history, or not enough of it for a line: the section says which, in
  // a state and a count, and draws nothing it cannot draw honestly.
  // A chart with too few days to be a line is not a card of its own: it
  // arrives when it has three days, and says nothing until then.
  if (points.length < MIN_HISTORY_POINTS) return null;
  const range = Math.min(28, Math.max(1, Math.round((Date.parse(points.at(-1)!.t) - Date.parse(points[0]!.t)) / 86_400_000) + 1));
  const shown = points.filter((point) => Date.parse(point.t) >= Date.parse(points.at(-1)!.t) - (range - 1) * 86_400_000).length;
  const missing = range - shown;

  return (
    <section className="space-y-3 rounded-xl border border-border bg-card p-4" aria-label="Source history">
    <p className="text-xs text-muted-foreground tabular-nums">{shown} daily snapshots · {missing ? `${missing} ${missing === 1 ? 'day' : 'days'} without a recorded snapshot` : 'No gaps in this period'}</p>
    <HeroChart
      series={[{ name: "Stalest source", points, tone: "neutral" }]}
      variant="step"
      range={range}
      showPoints
      height={180}
      provisionalFrom={todayOf(nowMs)}
      format={(hours) => formatAge(hours * 3_600_000)}
      ariaLabel="Hours since the stalest data source's newest evidence, by day"
      footnote="Includes failed attempts"
    />
    </section>
  );
}

const MIN_HISTORY_POINTS = 3;

function todayOf(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * System health, one status per connection: the Connections panel is where a
 * provider connection and its sites are read, in the connection model's
 * words; the rest of the page holds only what no provider collects (the
 * asset's own wiring, uptime, revenue) and the audit grid, in the same words.
 */
/** The System as one picture: where data comes from, where it goes, and the
 * part that is broken lit where it sits. */
function SystemMap({ credentials, items, nowMs }: { credentials: Parameters<typeof systemFlow>[0]["credentials"]; items: Parameters<typeof systemFlow>[0]["items"]; nowMs: number }) {
  const wall = useWall();
  const graph = systemFlow({ credentials, items, system: wall.data?.system ?? null, nowMs });
  return (
    <section aria-label="How the System runs" className="rounded-xl bg-card p-5 ring-1 ring-inset ring-border" data-surface-hero="" data-system-map="">
      <SectionLabel title="How the System runs" className="mb-4" />
      <FlowGraph nodes={graph.nodes} edges={graph.edges} nowMs={nowMs} ariaLabel="How the System runs: data sources, collectors, store, the Tower and backups" />
    </section>
  );
}

/** The week of scheduled runs under the map: the read Background operations
 * also draws, as one row per System job and one cell per day. */
function JobRuns({ nowMs }: { nowMs: number }) {
  const { data, isError, isPending } = useWorkflows();
  const week = data && data.historyAvailable ? jobRunWeek(data, nowMs) : null;
  return <JobRunGrid week={week} nowMs={nowMs} state={week ? "ready" : isPending && !isError ? "loading" : "unavailable"} />;
}

export function HealthRoute() {
  const { data, isPending, isError, refetch } = useIntegrations();
  const { providers, monitoring, credentials, items } = useConnections();
  const onEnv = legacyEnvProviders(providers.data, useBrowserRuntime().owner.mode === 'standalone');
  const now = useNow(5_000);
  const snapshotAge = data ? now - Date.parse(data.generatedAt) : null;
  const current = !isError && snapshotAge !== null && snapshotAge >= -10_000 && snapshotAge < 90_000;
  const wiring = data ? wiringCounts(data, now) : null;

  return (
    <div className="mx-auto flex w-full max-w-[1400px] flex-col gap-5 p-4 md:p-6">
      <PageHeader
        title="System health"
        actions={<Button asChild variant="outline"><Link to="/integrations">Manage integrations</Link></Button>}
      >
        <HealthNavigation />
      </PageHeader>
      <TabPanel idBase="health-view" id="health-view-panel" activeKey="overview" className="gap-5">
        <ServiceOverview dataCurrent={current} degraded={wiring?.failing ?? 0} unverified={wiring?.unchecked ?? 0}
          source={current && wiring?.failing === 1 ? wiring.source : null} setup={wiring?.setup ?? 0} integrations={monitoring.status} />
        {data && !current ? (
          <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-panel border border-warn/30 bg-warn/5 px-4 py-3 text-sm" data-status-for="snapshot:health">
            <StateChip tone="caution" label="Last recorded snapshot" subject="snapshot:health" />
            <span className="me-auto tabular-nums">{snapshotAge !== null && snapshotAge >= 1_000 ? `Connection data is ${formatAge(snapshotAge)} old.` : "Connection freshness is unknown."}</span>
            <Button size="sm" variant="outline" onClick={() => void refetch()}>Retry</Button>
          </div>
        ) : null}

        {!data ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-panel border border-border bg-card px-4 py-3 text-sm">
            <span>{isPending ? "Loading data connection health…" : "Data connection health is unavailable."}</span>
            {!isPending && <Button variant="outline" onClick={() => void refetch()}>Retry</Button>}
          </div>
        ) : null}

        <PortfolioAssetHealth nowMs={now} />
        <IntegrationHealthPanel data={monitoring.data} isError={monitoring.isError} nowMs={now} providers={providers.data?.providers} />
        <SystemMap credentials={credentials} items={items} nowMs={now} />
        <JobRuns nowMs={now} />
        {data && (
          <Layers
            matrix={data}
            nowMs={now}
            credentials={credentials}
            items={items}
            expiring={expiringCount(providers.data, now)}
            credentialCount={providers.data?.providers?.length ?? 0}
          />
        )}
        <StatusBanner
          open={onEnv.length > 0}
          subject="credentials:legacy"
          lead={
            onEnv.length === 1
              ? "One connection uses a legacy credential"
              : `${onEnv.length} connections use legacy credentials`
          }
          severity={null}
          action={{ label: "Manage connection", to: "/integrations" }}
        >
          {onEnv.join(", ")} — manage this connection in Integrations.
        </StatusBanner>
      </TabPanel>
    </div>
  );
}

function PortfolioAssetHealth({ nowMs }: { nowMs: number }) {
  const { data } = useWall();
  const issues = useSiteIssues();
  if (!data?.assets.length) return null;
  return <HealthModule cards={data.assets} issues={issues} nowMs={nowMs} />;
}

function expiringCount(
  payload: ReturnType<typeof useConnections>["providers"]["data"],
  nowMs: number,
): number | null {
  if (!payload) return null;
  let seen = 0;
  // `?? []` because this payload crosses the wire: a build that answers with a
  // shape this one has not seen is a dash, not a crash on a page whose whole
  // job is to say what is broken.
  for (const status of payload.providers ?? []) {
    const expires = status.credential.metadata?.expiresAt;
    if (typeof expires !== "string") continue;
    const remaining = Date.parse(expires) - nowMs;
    if (Number.isNaN(remaining)) continue;
    if (remaining <= 14 * 86_400_000) seen += 1;
  }
  return seen;
}

/** Every cell the page counts. A source nothing on Integrations connects is
 * not counted as "not set up" while that is all it is
 * (`unusedWithoutConnectPath`); the grid draws no row for it either. */
function allCells(matrix: IntegrationsMatrix): IntegrationCellBase[] {
  return [
    ...Object.values(matrix.cells).flat(),
    ...matrix.derivedLanes.flatMap((lane) => Object.values(lane.cells)),
  ].filter((cell) => !unusedWithoutConnectPath(cell));
}

/** Every lane, catalog and derived, by id. */
function lanesOf(matrix: IntegrationsMatrix): Map<string, IntegrationCatalogRow> {
  return new Map([...matrix.catalog, ...matrix.derivedLanes.map((lane) => lane.catalog)].map((lane) => [lane.id, lane]));
}

/** The sources no provider credential collects, as the register records them:
 * the counts the status summary speaks for beside the connections. */
function wiringCounts(matrix: IntegrationsMatrix, nowMs: number) {
  const counts = { failing: 0, unchecked: 0, setup: 0 };
  let source: { label: string; to: string } | null = null;
  const lanes = lanesOf(matrix);
  for (const cell of allCells(matrix)) {
    if (laneProvider(cell.laneId) !== null) continue;
    const kind = laneStatus({ laneId: cell.laneId, assetId: cell.assetId, cell, scope: lanes.get(cell.laneId)?.scope, credentials: undefined, items: null, nowMs }).kind;
    if (kind === "failing" || kind === "overdue") {
      counts.failing += 1;
      const product = matrix.assets.find(asset => asset.id === cell.assetId);
      const lane = lanes.get(cell.laneId);
      if (product && !product.isOs && lane) {
        const name = integrationLabel(cell.laneId, lane.label);
        source = {
          label: `${product.displayName} · ${name} ${kind === "overdue" ? "is late" : "failed"}`,
          to: `/assets/${encodeURIComponent(product.id)}/sources`,
        };
      }
    } else if (kind === "not-checked") counts.unchecked += 1;
    else if (kind === "not-connected") counts.setup += 1;
  }
  return { ...counts, source };
}

const SHORT_LANE_NAME: Record<string, string> = {
  gsc: "Search Console",
  ga4: "GA4",
  "bing-webmaster": "Bing",
  dataforseo: "DataForSEO",
  clarity: "Clarity",
  posthog: "PostHog",
  "nightly-report": "Nightly report",
  egress: "Internet connection",
  uptime: "Uptime",
  "ad-network": "Ad network",
  "affiliate-cj": "Affiliate — CJ",
  "affiliate-amazon": "Affiliate — Amazon",
  "deploy-annotations": "Deploy annotations",
  "github-app": "GitHub App",
  "discord-webhooks": "Discord",
};

function shortLaneName(id: string, label: string): string {
  return SHORT_LANE_NAME[id] ?? label.replace(/\s*\(.*\)\s*$/, "");
}

interface LaneReport {
  id: string;
  label: string;
  at: string;
}

function lastReports(matrix: IntegrationsMatrix, nowMs: number): LaneReport[] {
  const byLane = lanesOf(matrix);
  const newest = new Map<string, string>();
  for (const cell of allCells(matrix)) {
    for (const evidence of cell.evidence) {
      const at = evidenceInstant(evidence.at, nowMs);
      if (!at) continue;
      const held = newest.get(cell.laneId);
      if (held === undefined || at > held) newest.set(cell.laneId, at);
    }
  }

  return [...newest.entries()]
    .flatMap(([id, at]) => {
      const lane = byLane.get(id);
      if (!lane) return [];
      return [{ id, label: integrationLabel(id, lane.label), at }];
    })
    .sort((a, b) => a.at.localeCompare(b.at));
}

const UNBLOCKER_MARK: Record<UnblockerKind, { tone: ListRowTone; glyph: string }> = {
  degraded: { tone: "warn", glyph: "△" },
  "missing-status": { tone: "warn", glyph: "?" },
  "shared-credential": { tone: "info", glyph: "!" },
  "property-setup": { tone: "info", glyph: "◦" },
};

/**
 * What to do about the sources no provider credential collects: the asset's
 * own wiring, uptime, affiliate revenue, deploy history. A provider's sources
 * are the Connections panel's. A site with no status for a data source, a
 * provider's included, is named here too: the Connections panel cannot show
 * a source the register hides.
 */
function otherSources(matrix: IntegrationsMatrix) {
  const lanes = [...matrix.catalog, ...matrix.derivedLanes.map((lane) => lane.catalog)].filter((lane) => laneProvider(lane.id) === null);
  const keep = new Set(lanes.map((lane) => lane.id));
  const cells: Record<string, IntegrationCellBase[]> = {};
  for (const asset of matrix.assets) {
    cells[asset.id] = [
      ...(matrix.cells[asset.id] ?? []),
      ...matrix.derivedLanes.flatMap((lane) => (lane.cells[asset.id] ? [lane.cells[asset.id]!] : [])),
    ].filter((cell) => keep.has(cell.laneId));
  }
  return unblockers({ catalog: lanes, assets: matrix.assets, cells, undeclared: matrix.undeclared });
}

function Layers({
  matrix,
  nowMs,
  credentials,
  items,
  expiring,
  credentialCount,
}: {
  matrix: IntegrationsMatrix;
  nowMs: number;
  credentials: ReadonlyMap<string, CredentialSummary> | undefined;
  items: IntegrationHealthItem[] | null;
  expiring: number | null;
  credentialCount: number;
}) {
  const lanes = lanesOf(matrix);
  const statusOf = (cell: IntegrationCellBase): ConnectionKind | "not-applicable" =>
    laneStatus({ laneId: cell.laneId, assetId: cell.assetId, cell, scope: lanes.get(cell.laneId)?.scope, credentials, items, nowMs }).kind;
  const cells = allCells(matrix);
  const counts: Partial<Record<ConnectionKind | "not-applicable", number>> = {};
  for (const cell of cells) {
    const kind = statusOf(cell);
    counts[kind] = (counts[kind] ?? 0) + 1;
  }
  const applicable = cells.length - (counts["not-applicable"] ?? 0);
  const products = matrix.assets.filter(asset => !asset.isOs).length;
  const scope = [products ? productCount(products) : null, products < matrix.assets.length ? "System" : null].filter(Boolean).join(" + ");
  const todo = otherSources(matrix);
  const reports = lastReports(matrix, nowMs).sort((a, b) => {
    const urgency = (id: string) => Math.max(0, ...cells.filter((cell) => cell.laneId === id).map((cell) => connectionUrgency(statusOf(cell))));
    return urgency(b.id) - urgency(a.id) || a.at.localeCompare(b.at);
  });
  const spend = matrix.dataSpend;
  const heldUsd = spend.budget?.heldUsd ?? 0;
  const atCap = spend.capUsd > 0 && spend.spentUsd >= spend.capUsd;
  const heldAtCap = spend.capUsd > 0 && !atCap && heldUsd > 0 && spend.budget?.availableUsd === 0;

  return (
    <>
      <ListPanel
        title="Other sources"
        count={todo.length === 0 ? undefined : <span className="tabular-nums">{todo.length}</span>}
        limit={3}
        empty="Nothing to set up"
      >
        {todo.map((item) => {
          const mark = UNBLOCKER_MARK[item.kind];
          const onSite = SITE_UNBLOCKER_KINDS.includes(item.kind);
          return (
            <ListRow
              key={`${item.kind}:${item.key}`}
              tone={mark.tone}
              glyph={mark.glyph}
              title={item.action}
              caption={item.unlocks.join(" · ")}
              value={item.cells}
              valueLabel={item.cells === 1 ? "source" : "sources"}
              actions={<Link className="inline-flex min-h-11 items-center text-xs font-medium underline underline-offset-4" to={onSite ? `/assets/${encodeURIComponent(item.key)}/sources` : '/integrations'}>{onSite ? 'Open product sources' : 'Open integrations'}</Link>}
            />
          );
        })}
      </ListPanel>
      <FreshnessChart sources={matrix.history.sources} nowMs={nowMs} />

      {reports.length > 0 ? (
        <div className="flex flex-col gap-2">
          <SectionLabel title="Latest evidence" />
          <SmallMultipleStrip columns={5}>
            {reports.slice(0, 5).map((report) => (
              <SmallMultiple
                key={report.id}
                className="min-w-0 grid-cols-[minmax(0,1fr)]"
                label={
                  <span className="block break-words leading-snug" title={`${report.label} · ${utcRunReference(report.at)}`}>
                    {shortLaneName(report.id, report.label)}
                  </span>
                }
                value={workflowRunAge(report.at, nowMs).toLowerCase()}
              />
            ))}
          </SmallMultipleStrip>
        </div>
      ) : null}

      <Panel
        title={matrix.assets.length > 1 ? "Sources by product" : "Every source"}
        count={`${applicable} ${applicable === 1 ? "source" : "sources"}${scope ? ` · ${scope}` : ""}`}
        mark="audit"
      >
        <IntegrationSummaryStrip
          className="mb-3"
          counts={counts}
          sharedCredential={matrix.sharedCredential}
        />
        <IntegrationMatrix matrix={matrix} nowMs={nowMs} statusOf={statusOf} />
      </Panel>

      <Panel
        title="Credential expiry and data costs"
        count={formatPeriodMonth(spend.period)}
        mark="spend"
      >
        <KpiStrip columns={2}>
            <Kpi
              className="min-w-0 grid-cols-[minmax(0,1fr)]"
              label="Expiring"
              value={expiring === null ? "—" : expiring}
              valueTone={expiring !== null && expiring > 0 ? "warn" : "default"}
              caption={
                expiring === null
                  ? "the credential store has not answered"
                  : `of ${credentialCount} credentials, inside 14 days`
              }
              footer={
                <SegmentBar
                  className="mt-2"
                  ariaLabel={
                    expiring === null
                      ? "Nothing is known about credential expiry yet"
                      : `${expiring} of ${credentialCount} credentials expire within 14 days`
                  }
                  segments={[
                    { name: "expiring", value: expiring ?? 0, fill: "bg-warn" },
                    {
                      name: "rest",
                      value: Math.max(0, credentialCount - (expiring ?? 0)),
                      fill: "bg-muted-foreground/30",
                    },
                  ]}
                />
              }
            />
            <Kpi
              className="min-w-0 grid-cols-[minmax(0,1fr)]"
              label="Data spend"
              value={<>{formatUsd(spend.spentUsd, { cents: true })}<UnknownPriceCount count={spend.unknownPrices} /></>}
              valueTone={atCap || heldAtCap ? "warn" : "default"}
              caption={`of ${formatUsd(spend.capUsd)} in ${formatPeriodMonth(spend.period)}`}
              footer={<>
                <SegmentBar
                  className="mt-2"
                  ariaLabel={heldUsd > 0 ? "Data spend and holds against the monthly cap"
                    : `${formatUsd(spend.spentUsd, { cents: true })} of the ${formatUsd(spend.capUsd)} monthly cap is spent`}
                  segments={[
                    {
                      name: "spent",
                      value: spend.spentUsd,
                      fill: atCap ? "bg-warn" : "bg-foreground/70",
                    },
                    ...(heldUsd > 0 ? [{ name: "held", value: heldUsd, fill: "bg-warn" }] : []),
                    {
                      name: spend.budget ? "available" : "unspent",
                      value: spend.budget?.availableUsd ?? Math.max(0, spend.capUsd - spend.spentUsd),
                      fill: "bg-muted-foreground/25",
                    },
                  ]}
                />
                {spend.budget && heldUsd > 0 ? <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-2 text-xs"><DataBudgetRows budget={spend.budget} /></dl> : null}
              </>}
            />
        </KpiStrip>
        <DataSpend
          spend={spend}
          atCap={atCap}
          heldAtCap={heldAtCap}
          displayNames={new Map(matrix.assets.map((a) => [a.id, a.displayName]))}
        />
      </Panel>
    </>
  );
}

function Panel({
  title,
  count,
  children,
  mark,
}: {
  title: string;
  count?: ReactNode;
  children: ReactNode;
  mark?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <section
      className="rounded-xl border border-border bg-card"
      data-panel={mark}
      data-panel-open={open ? "" : undefined}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className={cn(
          "flex w-full cursor-pointer items-center gap-2.5 px-4 py-3 text-start",
          pillControlClass,
        )}
      >
        <ChevronRight
          aria-hidden
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground motion-safe:transition-transform",
            open && "rotate-90",
          )}
        />
        <span className={eyebrowClass}>{title}</span>
        {count ? (
          <span className="text-xs tabular-nums text-muted-foreground">{count}</span>
        ) : null}
      </button>
      {open ? <div className="border-t border-border/60 p-4">{children}</div> : null}
    </section>
  );
}

function DataSpend({
  spend,
  atCap,
  heldAtCap,
  displayNames,
}: {
  spend: DataSpendSummary;
  atCap: boolean;
  heldAtCap: boolean;
  displayNames: Map<string, string>;
}) {
  const rows = spend.byAsset.length > 0 || spend.unattributedUsd > 0 || spend.unattributedUnknownPrices > 0;
  return (
    <div className="flex flex-col gap-2">
            {rows ? (
        <ul className="flex flex-col gap-1" data-data-spend-by-asset>
          {spend.byAsset.map((row) => (
            <li
              key={row.asset}
              className="flex items-baseline justify-between gap-3 text-[13px]"
              data-spend-asset={row.asset}
            >
              <span className="min-w-0 break-words text-muted-foreground">
                {displayNames.get(row.asset) ?? row.asset}
              </span>
              <span className="shrink-0 tabular-nums text-foreground">
                {formatUsd(row.spentUsd, { cents: true })}
                <UnknownPriceCount count={row.unknownPrices} subject={`spend:${row.asset}`} />
              </span>
            </li>
          ))}
                    {spend.unattributedUsd > 0 || spend.unattributedUnknownPrices > 0 ? (
            <li
              className="flex items-baseline justify-between gap-3 text-[13px]"
              data-spend-unattributed
            >
              <span className="min-w-0 break-words text-muted-foreground">
                Unassigned research
              </span>
              <span className="shrink-0 tabular-nums text-foreground">
                {formatUsd(spend.unattributedUsd, { cents: true })}
                <UnknownPriceCount count={spend.unattributedUnknownPrices} subject="spend:unattributed" />
              </span>
            </li>
          ) : null}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">
          Nothing metered has been bought this month.
        </p>
      )}
      {atCap || heldAtCap ? (
        <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground" data-spend-capped>
          <StateChip tone="caution" label={heldAtCap ? "Budget held" : "Cap reached"} subject="budget:portfolio" />
          {heldAtCap ? "Purchases can resume when held funds are released." : "Metered pulls paused until next month"}
        </p>
      ) : null}
    </div>
  );
}

export default HealthRoute;
import { UnknownPriceCount } from "@/components/UnknownPriceCount";
