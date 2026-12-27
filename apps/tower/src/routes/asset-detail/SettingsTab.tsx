import { ASSET_TYPES, ASSET_TYPE_LABEL, assetTypeOf, isAssetType, type AssetType } from "@noticeos/contract/configuration";
import { siteDisplayChange, siteDisplayOf } from "@shared/site-display";
import { useStructuralSave } from "@/hooks/useConfigSave";
import { useConfigWritable } from "@/hooks/useConfigWritable";
import { changesetSlug } from "@shared/changeset";
import { fieldClass } from "@/components/ui/field";
import { useWall } from "@/hooks/useWall";
import { useBrowserRuntime, useCanEditWorkspace, useDemoReadonly, useOwnerMutation, useTowerApi } from '@/lib/browser-context';
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { CollectNowResult } from "@noticeos/contract";
import type { AssetDetailFor } from "@shared/asset-detail-views";
import { type ReactNode, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ASSET_STATUS_LABEL as STATUS_LABEL } from "@shared/asset-detail";
import { isRetired } from "@shared/asset-setup";
import type {
  AssetInfo,
  AssetPanelConfig,
  PortfolioConfig,
  RulesInForce,
  Wiring,
} from "@shared/asset-detail";
import { COLLECT_REFUSAL_LABEL } from "@shared/site-discovery";
import { type AssetIntegrations } from "@shared/integrations";
import {
  FIXED_FIELD_LABEL,
  configRegister,
  liveSearchLaneRefusal,
  rowValue,
} from "@shared/config-registers";
import {
  DATAFORSEO_PANEL_REPORT,
  SERP_PANEL_DEVICES,
  SERP_PANEL_QUERY_LIMIT,
  serpPanelReserveUsd,
} from "@noticeos/contract/dataforseo";
import { searchTermCost, searchTermUntil, trackedSearchTerms } from "@noticeos/contract/search-terms";
import { ArrowRight, Check, ChevronRight, Lock, Pencil, TriangleAlert } from "lucide-react";
import { scheduleLabel, scheduleTimezone } from "@shared/scheduled-jobs";
import { CollectionEditor } from "@/components/CollectionEditor";
import { ReadingColumn } from "@/components/surface/SectionLayout";
import { Meter } from "@/components/Meter";
import { formatCalendarDate, formatInt, formatUsd } from "@/lib/format";
import { UnknownPriceCount } from "@/components/UnknownPriceCount";
import { DataBudgetRows } from "@/components/DataBudgetRows";
import {
  entityLabel,
  entityMoveOps,
  entityOfAsset,
} from "@shared/entities";
import {
  type EditableFile,
  type JsonValue,
  type SettingOp,
  type StoreColumn,
  toPointer,
} from "@shared/changeset";
import { CADENCE_HOURS } from "@shared/wall";
import { ageMs, formatAge } from "@shared/freshness";
import { AgeBadge } from "@/components/AgeBadge";
import { KnobEditor } from "@/components/KnobEditor";
import { SavesPaused } from "@/components/SavesPaused";
import { KnobRow } from "@/components/KnobRow";
import { SeverityDot } from "@/components/SeverityDot";
import { StateChip } from "@/components/StateChip";
import { Button } from "@/components/ui/button";
import { validateDisplayLabel, validateUrl } from "@/lib/knob-validators";
import { useSettings } from "@/hooks/useSettings";
import { SectionLabel } from "@/components/surface/SectionLabel";
import { Hero, Panel } from "@/routes/asset-detail/shared";
import { CardTotalsCard, FetchEndpointEditor } from "@/routes/asset-detail/CollectionSetup";
import { ArchiveCard } from "@/routes/asset-detail/AssetRetirement";
import { DelegationPanel } from "@/routes/asset-detail/Delegation";
import { DownloadFigures } from "@/routes/asset-detail/DownloadFigures";
import { useAssetLifecycle } from "@/hooks/useAssetLifecycle";
import { NightlyReportScope, declaresNoReport } from "@/routes/asset-detail/NightlyReportSwitch";
import { WhereItShowsCard } from "@/routes/asset-detail/WhereItShows";
import { SiteIconsSection } from "@/routes/asset-detail/SiteIcons";
import { hasJourneys, hasSearch, missesProductFunnels } from "./optional-sections";
import { SiteReportSetup } from "./SiteReportSetup";
import { KeepSearchTerm, SearchTermProposals } from "./SearchTermProposals";

// --- edit op builders (what a Save writes) ---------------------------------
/** A file-json-set op factory: `expect` is baked to the current value the UI
 * saw (the concurrency guard both write lanes check); the factory's arg
 * becomes the new value. */
function fileOp(file: EditableFile, pointer: string, expect: JsonValue) {
  return (value: JsonValue): SettingOp => ({ kind: "file-json-set", file, pointer, expect, value });
}

function storeOp(asset: string, column: StoreColumn, expect: JsonValue) {
  return (value: JsonValue): SettingOp => ({ kind: "store-asset-set", asset, column, expect, value });
}

function modeChip(mode: "pull" | "push", assetId: string): ReactNode {
  return (
    <StateChip
      tone="neutral"
      label={mode === "pull" ? "We fetch it" : "The product sends it"}
      subject={`collection:${assetId}`}
      title={
        mode === "pull"
          ? "Notice collects data from this product on a schedule."
          : "This product sends its nightly report to Notice."
      }
    />
  );
}

// --- configuration panel (secondary; collapsed until the operator needs it) -
/**
 * The Settings tab: only what belongs to this asset. What it is called, where
 * it is in its lifecycle, whether the OS may act on it, how its data is
 * collected, and how to retire it. Portfolio-wide numbers live on `/settings`,
 * and this page points at them in one line each.
 */
export function AssetSettingsPanel({
  data,
  nowMs,
}: {
  data: AssetDetailFor<"settings">;
  nowMs: number;
}) {
  const { wiring, rules, asset } = data;
  const runtime = useBrowserRuntime();
  const canEdit = useCanEditWorkspace();
  const archive = (
    <ArchiveCard
      asset={asset}
      timeline={data.annotations}
      removal={data.removal}
      removalLeftovers={data.removalLeftovers}
      settingsRestore={data.settingsRestore}
      trackedTerms={trackedSearchTerms(data.panelConfig.trackedQueries ?? [], data.panelConfig.today).length}
    />
  );
  // A removed asset has no settings entry for the cards below to edit: what
  // is left is who it is and the way back.
  if (asset.removed === true) {
    return (
      <ReadingColumn id="configuration" className="flex scroll-mt-4 flex-col gap-8">
        <SavesPaused />
        <Hero>
          <IdentityCard asset={asset} nowMs={nowMs} />
        </Hero>
        <DownloadFigures asset={asset} />
        {archive}
      </ReadingColumn>
    );
  }
  return (
    <ReadingColumn id="configuration" className="flex scroll-mt-4 flex-col gap-8">
      {/* When saves are paused the tab says so once; each editor below shows
          only its lock. */}
      <SavesPaused />
      {!canEdit && <p className="m-0 text-sm text-muted-foreground">Product settings are read-only.</p>}
      {/* Identity is the hero: it is what the operator came to change nine
          times out of ten, and it is the only card whose fields name the asset
          itself rather than the machinery around it. */}
      <Hero>
        <IdentityCard asset={asset} nowMs={nowMs} />
      </Hero>
      <LifecycleCard asset={asset} />
      {/* The System is no site of the list: it has no place and no switches. */}
      {asset.isOs ? null : <WhereItShowsCard assetId={asset.id} />}
      <AutomationCard asset={asset} />
      <DelegationPanel key={runtime.ownerKey + '/' + asset.id + asset.createdAt} asset={asset} delegation={data.delegation} nowMs={nowMs} />
      <DataCollectionCard wiring={wiring} asset={asset} nowMs={nowMs} />
      {/* A customer workspace issues its own token to a site that sends. */}
      {runtime.owner.mode === 'hosted' && wiring.mode !== 'pull' && !declaresNoReport(asset, wiring)
        ? <SiteReportSetup key={runtime.ownerKey + '/' + asset.id} asset={asset.id} /> : null}
      <CardTotalsCard asset={asset.id} stored={data.countersConfig} />
      <AlertRulesCard rules={rules} />
      <PanelSettings
        assetId={asset.id}
        panelConfig={data.panelConfig}
        portfolio={data.portfolio}
        integrations={data.integrations}
      />
      {canEdit && !asset.isOs && !isRetired(asset.status) ? <MoreSectionsCard data={data} /> : null}
      <DownloadFigures asset={asset} />
      {canEdit || isRetired(asset.status) ? archive : null}
    </ReadingColumn>
  );
}

/** The sections this product does not have yet, each with the one step that
 * adds it. */
function MoreSectionsCard({ data }: { data: AssetDetailFor<"settings"> }) {
  const base = `/assets/${encodeURIComponent(data.asset.id)}`;
  const missing = [
    ...(hasJourneys(data) ? [] : [{ label: "Journeys", step: "Create a journey", to: `${base}/journeys` }]),
    // Tracked search terms, above, asks for the source where nothing is live.
    ...(hasSearch(data) || asksForSearchSource(data.panelConfig, data.integrations) ? []
      : [{ label: "Search", step: "Connect a search source", to: `${base}/sources` }]),
    ...(missesProductFunnels(data) ? [{ label: "Product funnels", step: "Connect PostHog", to: `${base}/sources` }] : []),
  ];
  if (missing.length === 0) return null;
  return (
    <Panel id="more-sections" title="More sections">
      {missing.map(({ label, step, to }) => (
        <KnobRow
          key={label}
          label={label}
          value={
            <Link to={to} className="inline-flex min-h-11 items-center gap-1 text-foreground underline-offset-4 hover:underline sm:min-h-0">
              {step}
              <ArrowRight aria-hidden className="size-3 text-muted-foreground" />
            </Link>
          }
        />
      ))}
    </Panel>
  );
}

/** A value that cannot change here: the value, a lock, and the state in words,
 * the same "Fixed once added" a register's locked column wears. */
function FixedValue({ field, children }: { field: string; children: ReactNode }) {
  // Each lock is a fact about ITS field, so the status names that field as its
  // subject: two locks on one card are two facts, not one repeated state.
  return (
    <span
      className="inline-flex flex-wrap items-center justify-end gap-2"
      data-fixed-value
    >
      {children}
      <StateChip
        tone="na"
        glyph={<Lock className="size-3" aria-hidden />}
        label={FIXED_FIELD_LABEL}
        subject={`field:${field}`}
      />
    </span>
  );
}

/** Which secret authenticates, and that it is never shown: its name, a lock
 * and the state in two words. The name is a plain word ("Site token"), never
 * the environment binding's expression. */
function SecretPointer({ children }: { children: ReactNode }) {
  return (
    <span
      className="inline-flex min-w-0 flex-wrap items-center justify-end gap-2"
      data-secret-pointer
    >
      <span className="wrap-anywhere">{children}</span>
      <StateChip tone="na" glyph={<Lock className="size-3" aria-hidden />} label="Never shown" subject="field:auth-source" />
    </span>
  );
}

/**
 * Identity: the display name is editable (a store column, so it saves in every
 * deployment); the domain and id cannot move, because every observation and
 * all history are filed under them; and the icons read from the site's pages.
 * The OS's own row has no name field and no icons.
 */
function IdentityCard({ asset, nowMs }: { asset: AssetInfo; nowMs: number }) {
  const canEdit = useCanEditWorkspace();
  const wall = useWall();
  const display = siteDisplayOf(wall.data);
  const assetType = assetTypeOf(wall.data === undefined ? asset : display?.[asset.id]);
  const saveType = useStructuralSave();
  const writable = useConfigWritable();
  const [savingType, setSavingType] = useState(false);
  const [askedType, setAskedType] = useState<AssetType | null>(null);
  useEffect(() => setAskedType(null), [asset.id, assetType, wall.dataUpdatedAt]);
  async function changeType(value: string) {
    if (!isAssetType(value) || value === assetType || savingType || !wall.data || !writable.writable) return;
    setSavingType(true);
    setAskedType(value);
    try {
      const saved = await saveType({ ...siteDisplayChange(display, asset.id, "assetType", value),
        label: "Product type", slug: changesetSlug(asset.id, "assetType") });
      if (!saved) setAskedType(null);
    } finally { setSavingType(false); }
  }
  return (
    <Panel title="Identity">
      {asset.isOs ? null : !canEdit ? <KnobRow label="Product type" value={ASSET_TYPE_LABEL[assetType]} /> : (
        <KnobRow label="Product type" value={
          <select aria-label="Product type" value={askedType ?? assetType} className={fieldClass}
            disabled={savingType || !writable.writable || wall.data === undefined || wall.data.dashboard?.refused?.sites !== undefined}
            onChange={(event) => void changeType(event.target.value)}>
            {ASSET_TYPES.map((type) => <option key={type} value={type}>{ASSET_TYPE_LABEL[type]}</option>)}
          </select>
        } />
      )}
      {asset.isOs ? null : !canEdit ? <KnobRow label="Display name" value={asset.displayName} /> : (
        <KnobEditor
          statesReadOnly={false}
          label="Display name"
          assetId={asset.id}
          current={asset.displayName}
          format={(v) => String(v)}
          makeOp={storeOp(asset.id, "display_name", asset.displayName)}
          control={{ type: "text", validate: validateDisplayLabel }}
        />
      )}
      <OwningEntity asset={asset} />
      <div>
        {asset.domain && asset.domain !== asset.id && <KnobRow
          label="Domain"
          value={
            <FixedValue field="domain">
              <span className="font-mono text-xs wrap-anywhere">{asset.domain}</span>
            </FixedValue>
          }
        />}
        <KnobRow
          label={asset.domain === asset.id ? "Domain and product ID" : "Product ID"}
          value={
            <FixedValue field="asset-id">
              <span className="font-mono text-xs wrap-anywhere">{asset.id}</span>
            </FixedValue>
          }
        />
      </div>
      {/* Icons are the daily read's, which covers the sites with a domain
          that are not retired, the System aside. An archived site's tab opens
          at Restore, which this section would push down while it loads. */}
      {asset.domain && !asset.isOs && !isRetired(asset.status) ? (
        <SiteIconsSection assetId={asset.id} siteName={asset.displayName} nowMs={nowMs} />
      ) : null}
    </Panel>
  );
}

/**
 * Which entity owns this asset. Stored once, as this asset's id on the
 * entity's list in `config/entities.json`, so a change moves the id between
 * two lists in one guarded write. With no entity declared it points at the
 * page that declares one rather than showing an empty picker.
 */
function OwningEntity({ asset }: { asset: AssetInfo }) {
  const canEdit = useCanEditWorkspace();
  const { data: settings } = useSettings();
  // `?.` on a field the payload declares: a poll that lands mid-restart, and
  // every test fixture that builds the slice it cares about, both hand over a
  // payload this key is not on yet — and a card that threw would take the whole
  // Settings tab with it.
  const rows = settings?.entities?.rows ?? [];
  if (!canEdit) {
    const owner = entityOfAsset(rows, asset.id);
    return owner ? <KnobRow label="Owning entity" value={entityLabel(owner)} /> : null;
  }

  // No entity declared yet: the row's value is the way to declare one, a link
  // to Settings' Ownership list. While the list is still being read, a dash.
  if (settings === undefined || rows.length === 0) {
    return (
      <KnobRow
        label="Owning entity"
        value={
          settings === undefined ? (
            <span className="text-muted-foreground">—</span>
          ) : (
            <Link
              to="/settings#entities"
              className="inline-flex min-h-11 items-center gap-1 text-foreground underline-offset-4 hover:underline sm:min-h-0"
            >
              Add an owner
              <ArrowRight aria-hidden className="size-3 text-muted-foreground" />
            </Link>
          )
        }
      />
    );
  }

  const owner = entityOfAsset(rows, asset.id);
  return (
    <KnobEditor
      statesReadOnly={false}
      label="Owning entity"
      assetId={asset.id}
      current={owner?.slug ?? ""}
      format={(value) => rows.find((row) => row.slug === value)?.name ?? "Nobody has said"}
      makeOp={(value) =>
        entityMoveOps(rows, asset.id, value === "" ? null : String(value))
      }
      control={{
        type: "select",
        options: [
          { value: "", label: "Nobody has said" },
          ...rows.map((row) => ({ value: row.slug, label: entityLabel(row) })),
        ],
      }}
      // A slug is kebab-case and the same for every asset: an asset id carries
      // dots, which the changeset's own rule refuses, and the changeset already
      // names the asset in its ops.
      slug="entity-owner"
    />
  );
}

function LifecycleCard({ asset }: { asset: AssetInfo }) {
  const { writable } = useConfigWritable();
  const moveStage = useAssetLifecycle(asset.id);
  const [saving, setSaving] = useState(false);
  const stored = asset.storedStatus ?? asset.status;
  return (
    <Panel title="Lifecycle">
      <KnobRow label="Stage" value={STATUS_LABEL[asset.status]} />
      <p className="text-sm text-muted-foreground">Determined from collected data. Live after the first collection.</p>
      {asset.status === "pre-launch" ? (
        <Button type="button" variant="outline" size="sm" disabled={saving || !writable}
          onClick={() => {
            if (!writable) return;
            setSaving(true);
            void moveStage(stored, "onboarding", "Begin monitoring").finally(() => setSaving(false));
          }}>
          {saving ? "Starting…" : "Begin monitoring"}
        </Button>
      ) : null}
    </Panel>
  );
}

function AutomationCard({ asset }: { asset: AssetInfo }) {
  const canEdit = useCanEditWorkspace();
  return (
    <Panel title="Automation">
      {!canEdit ? <KnobRow label="Mode" value={asset.senseOnly ? "Monitor only" : "Automation enabled"} /> : <KnobEditor
        statesReadOnly={false}
        label="Mode"
        assetId={asset.id}
        current={asset.senseOnly ? 1 : 0}
        format={(v) => (v === 1 ? "Monitor only" : "Automation enabled")}
        makeOp={storeOp(asset.id, "sense_only", asset.senseOnly ? 1 : 0)}
        control={{
          type: "toggle",
          onValue: 1,
          offValue: 0,
          onLabel: "Monitor only",
          offLabel: "Automation enabled",
          onTone: "declined",
          offTone: "affirmative",
        }}
      />}
    </Panel>
  );
}


function DataCollectionCard({ wiring, asset, nowMs }: { wiring: Wiring; asset: AssetInfo; nowMs: number }) {
  const canEdit = useCanEditWorkspace();
  const pull = wiring.mode === "pull" ? wiring.pull : null;
  return (
    <Panel id="data-collection" title="Data collection">
      <NightlyReportScope asset={asset} wiring={wiring} statesReadOnly={false}>
        <div>
          <KnobRow
            label="Report delivery"
            value={modeChip(wiring.mode, asset.id)}
          />

          {pull ? (
            <>
              <KnobEditor
                statesReadOnly={false}
                label="Metrics endpoint"
                assetId={asset.id}
                current={pull.url}
                format={(v) => String(v)}
                makeOp={fileOp("config/pull.json", toPointer([pull.index, "url"]), pull.url)}
                control={{ type: "text", validate: validateUrl, mono: true, placeholder: "https://…" }}
              />
              <KnobEditor
                statesReadOnly={false}
                label="Nightly fetch"
                assetId={asset.id}
                current={pull.enabled}
                format={(v) => (v ? "Enabled" : "Paused")}
                makeOp={fileOp("config/pull.json", toPointer([pull.index, "enabled"]), pull.enabled)}
                control={{
                  type: "toggle",
                  onValue: true,
                  offValue: false,
                  onLabel: "Enabled",
                  offLabel: "Paused",
                  onTone: "affirmative",
                  offTone: "declined",
                }}
              />
              <KnobRow
                label="Wire format"
                value={pull.format}
              />
              <KnobRow
                label="Auth source"
                value={<SecretPointer>{pull.auth}</SecretPointer>}
              />
            </>
          ) : null}

          {wiring.mode === "push" && wiring.push ? (
            <>
              <KnobRow
                label="Report endpoint"
                value={<span className="font-mono text-xs">{wiring.push.endpoint}</span>}
              />
              <KnobRow
                label="Auth source"
                value={<SecretPointer>{wiring.push.auth}</SecretPointer>}
              />
            </>
          ) : null}
          {wiring.mode === "push" && !asset.isOs && canEdit ? <FetchEndpointEditor asset={asset.id} /> : null}

          {/* The schedule as saved, and the way to change it: the job's row in
              Settings → Data collection is one pick away. A pushing asset
              sends on its own clock and has no job to move. */}
          <KnobRow
            label="Schedule"
            value={
              wiring.schedule ? (
                <Link
                  to="/settings#data-collection"
                  className="inline-flex min-h-11 items-center gap-1 tabular-nums text-foreground underline-offset-4 hover:underline sm:min-h-0"
                >
                  {wiring.schedule.enabled
                    ? scheduleLabel(wiring.schedule.cron, scheduleTimezone(wiring.schedule))
                    : "Paused"}
                  <Pencil aria-hidden className="size-3 text-muted-foreground" />
                </Link>
              ) : (
                "Nightly"
              )
            }
          />

          <KnobRow
            label="Last report"
            value={
              wiring.lastPulseReceivedAt ? (
                <span className="inline-flex items-center gap-2">
                  {wiring.lastPulseDate}
                  <AgeBadge
                    iso={wiring.lastPulseReceivedAt}
                    cadenceHours={CADENCE_HOURS.pulse}
                    nowMs={nowMs}
                  />
                </span>
              ) : (
                <span className="text-muted-foreground">None received yet</span>
              )
            }
          />
        </div>

        <div className="mt-3 flex flex-col gap-3">
          {pull?.metricMap ? <MetricMap map={pull.metricMap} /> : null}
          <WiringHealth wiring={wiring} nowMs={nowMs} />
        </div>
      </NightlyReportScope>
    </Panel>
  );
}

function MetricMap({
  map,
}: {
  map: { metric: string; counter: string }[];
}) {
  return (
    <div className="flex flex-col gap-1.5 border-t border-border pt-3">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-foreground">Metric mapping</span>
      </div>
      <ul className="flex flex-col gap-0.5">
        {map.map((m) => (
          <li key={m.metric} className="flex items-center gap-2 font-mono text-xs">
            <span className="text-foreground">{m.metric}</span>
            <span aria-hidden className="text-muted-foreground">
              ←
            </span>
            <span className="text-muted-foreground">{m.counter}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function WiringHealth({ wiring, nowMs }: { wiring: Wiring; nowMs: number }) {
  const { pullFailure, ingestFreshness, lastPulseReceivedAt } = wiring;
  if (!pullFailure && !ingestFreshness) {
    // Before the first report there is nothing to be late: Last report above
    // already reads "None received yet", so this says nothing a second time.
    if (!lastPulseReceivedAt) return null;
    return (
      <KnobRow
        label="Freshness alerts"
        value={
          <span className="inline-flex items-center gap-2">
            <SeverityDot severity={null} />
            None open
          </span>
        }
      />
    );
  }
  return (
    <div className="flex flex-col gap-1.5">
      {ingestFreshness ? (
        <div className="flex items-start gap-2 text-sm">
          <SeverityDot severity="error" className="mt-1" />
          <span>
            <span className="font-medium text-error">Data is stale</span> —{" "}
            {ingestFreshness.message ?? "the nightly report has not arrived"} ·{" "}
            <span className="tabular-nums text-muted-foreground">
              {formatAge(ageMs(nowMs, ingestFreshness.firedAt))} ago
            </span>
          </span>
        </div>
      ) : null}
      {pullFailure ? (
        <div className="flex items-start gap-2 text-sm">
          <SeverityDot severity="warn" className="mt-1" />
          <span>
            <span className="font-medium text-warn">Fetch failing</span> —{" "}
            {pullFailure.message ?? "the last fetch did not succeed"} ·{" "}
            <span className="tabular-nums text-muted-foreground">
              {formatAge(ageMs(nowMs, pullFailure.firedAt))} ago
            </span>
          </span>
        </div>
      ) : null}
    </div>
  );
}

/** Which alert rules are in force here: read-only, because they are
 * portfolio-wide, and one line saying where they are changed. */
function AlertRulesCard({ rules }: { rules: RulesInForce }) {
  return (
    <Panel
      title="Alert rules in force"
      count={rules.hasOverride ? "Custom rules" : "Portfolio defaults"}
      // Where every site's rules change: the header's "All →" slot.
      action={
        <Link
          to="/settings#alert-rules"
          className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline max-sm:-my-2.5 max-sm:inline-flex max-sm:min-h-11 max-sm:items-center"
        >
          Portfolio rules →
        </Link>
      }
    >
      <div>
        {/* No `explain` here: the values stay visible where they act, and the
            editors, with their one-line effects, live on Settings. */}
        {rules.knobs.map((k) => (
          <KnobRow
            key={k.key}
            label={k.label}
            value={k.value}
          />
        ))}
      </div>
    </Panel>
  );
}
// --- what the panel buys, editable -----------------------------------------

/** The sources a panel refresh reads (`SEARCH_LANES`, scripts/config-registers.mts). */
const SEARCH_LANE_IDS: ReadonlySet<string> = new Set(["gsc", "ga4", "bing-webmaster"]);

/** Nothing saved about search terms: no term, no proposal, no daily refresh. */
function noTermsYet({ trackedQueries, proposals, roster }: AssetPanelConfig): boolean {
  const refreshOn = typeof roster === "object" && roster !== null && !Array.isArray(roster) && roster.enabled === true;
  return (trackedQueries?.length ?? 0) === 0 && proposals.length === 0 && !refreshOn;
}

/** Nothing to set until there is search: with no live source and nothing
 * saved, the one next step is the source. */
function asksForSearchSource(panelConfig: AssetPanelConfig, integrations: AssetIntegrations): boolean {
  return noTermsYet(panelConfig) &&
    !integrations.lanes.some((lane) => SEARCH_LANE_IDS.has(lane.catalog.id) && lane.cell.declared === "live");
}

/**
 * Which terms this asset buys, and whether its local directory is kept
 * current. The spend is stated where it is decided: a term is a standing
 * weekly bill and review, guarded by the portfolio's monthly data cap.
 */
function PanelSettings({
  assetId,
  panelConfig,
  portfolio,
  integrations,
}: {
  assetId: string;
  panelConfig: AssetPanelConfig;
  portfolio: PortfolioConfig;
  integrations: AssetIntegrations;
}) {
  const canEdit = useCanEditWorkspace();
  const { trackedQueries: queries, proposals, today } = panelConfig;
  // The fact the roster rule turns on, in the shape the declaration judges:
  // each data source's status as the file holds it (`declared`), never the
  // health the Tower derives (config/signal-panels.README.md).
  const laneStatuses = Object.fromEntries(
    integrations.lanes.map((lane) => [lane.catalog.id, lane.cell.declared]),
  );
  const tracked = trackedSearchTerms(queries ?? [], today).length;
  const listed = queries?.length ?? 0;
  const dataCapUsd =
    portfolio.knobs.find((knob) => knob.key === "monthly_caps.data_usd")?.value ??
    null;

  if (!canEdit && noTermsYet(panelConfig)) return null;
  if (asksForSearchSource(panelConfig, integrations)) {
    return (
      <Panel id="tracked-panels" title="Tracked search terms">
        <p className="text-sm text-muted-foreground">This product has no active search source.</p>
        <Link
          to={`/assets/${encodeURIComponent(assetId)}/sources`}
          className="inline-flex min-h-11 items-center text-sm font-medium text-foreground underline-offset-4 hover:underline sm:min-h-0"
          data-tracked-terms-needs-search
        >
          Connect a search source →
        </Link>
      </Panel>
    );
  }

  return (
    <Panel
      id="tracked-panels"
      title="Tracked search terms"
      count={`${formatInt(tracked)} of ${formatInt(SERP_PANEL_QUERY_LIMIT)} terms · ${formatUsd(
        searchTermCost(tracked).weeklyUsd,
        { cents: true },
      )} a week`}
    >
      <div className="flex flex-col gap-5">
        <SearchTermProposals proposals={proposals} tracked={queries} today={today} />
        <div className="flex flex-col gap-3">
          <div
            className="flex flex-col gap-1.5"
            data-panel-spend
          >
            {tracked > 0 && <Meter
              value={tracked}
              max={SERP_PANEL_QUERY_LIMIT}
              ariaLabel={`${tracked} tracked terms against the ${SERP_PANEL_QUERY_LIMIT}-term panel ceiling`}
            />}
            {/* The bill as facts: when a term is bought, on how many devices,
                and the cap it is bought against, as a link to where that cap
                is edited. The weekly total is the header's count; the meter
                is the room left. */}
            <span className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground" data-panel-bill>
              Mondays · {SERP_PANEL_DEVICES.length} devices
              <Link
                to="/settings#budget"
                className="inline-flex min-h-11 items-center text-xs font-medium text-foreground underline-offset-4 hover:underline sm:min-h-0"
              >
                {dataCapUsd === null ? "Data cap" : `Data cap ${formatUsd(dataCapUsd)} / month`} →
              </Link>
            </span>
          </div>

          {canEdit && tracked > 0 ? <CollectPanelNow assetId={assetId} terms={tracked} /> : null}

          {(canEdit || listed > 0) && <details className="group">
            {/* The disclosure owns the control, the eyebrow owns the type:
                `SectionLabel` never renders a `<summary>`, so the summary
                keeps the control chrome and the header inside it is the
                vocabulary's. */}
            <summary className="inline-flex min-h-11 cursor-pointer list-none items-center gap-1.5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
              <ChevronRight
                aria-hidden
                className="size-3.5 shrink-0 group-open:rotate-90 motion-safe:transition-transform"
              />
              <SectionLabel title={!canEdit ? "View search terms" : listed === 0 ? "Add a search term" : "Manage search terms"} />
            </summary>
            <CollectionEditor
              statesReadOnly={false}
              register="serp-panel-queries"
              params={{ asset: assetId }}
              rows={queries}
              // The bets this panel already names, as a picker: grouping is an
              // exact string match, and a refusal an operator can only satisfy
              // by retyping a string they cannot see is the friction the
              // picker removes.
              fieldOptions={panelClusters(queries)}
              refuseAdd={(rows) =>
                trackedSearchTerms(rows.map((row) => row.stored), today).length >= SERP_PANEL_QUERY_LIMIT
                  ? `Panel full at ${SERP_PANEL_QUERY_LIMIT} terms — remove one first`
                  : null
              }
              rowActions={(queries ?? []).some((row) => searchTermUntil(row) !== null)
                ? (row, disabled) => (
                    <KeepSearchTerm asset={assetId} index={Number(row.token)} row={row.stored} today={today} disabled={disabled} />
                  )
                : undefined}
              slug="tracked-queries"
            />
          </details>}
        </div>

        <CollectionEditor
          statesReadOnly={false}
          register="signal-panels"
          params={{ asset: assetId }}
          rows={panelConfig.roster === null ? {} : { [assetId]: panelConfig.roster }}
          oneRow
          // Turning this row on is a claim about another file, and the rule is
          // that file's README's: an asset is on the roster when at least one
          // of its Search Console / Analytics / Bing Webmaster data sources is
          // live in config/integrations.json. A refresh pass over an asset with
          // none writes an empty panel directory, indistinguishable on disk
          // from a collapsed one.
          refuseField={(field, value) =>
            liveSearchLaneRefusal(field, laneStatuses, value)
          }
          slug="panel-refresh-roster"
          // Low risk and free (a refresh pass makes no provider call), so the
          // row saves as it is picked, with Undo under the cell. The tracked
          // terms above cost money per week and keep their Save.
          commit="auto"
          title="Panel refresh"
          describe="Rebuilt daily"
          emptyHint="Daily refresh is not set up"
        />
      </div>
    </Panel>
  );
}

/**
 * The tracked terms collected now, priced before the press: the panel's last
 * run for this site and the month's spend against the cap, read from the OS's
 * own records when the operator opens it. The press runs only this site's
 * panel, through the collector and budget gate the Monday run uses. Over the
 * cap it is not offered, and the ingest refuses it too.
 */
function CollectPanelNow({ assetId, terms }: { assetId: string; terms: number }) {
  const reserveUsd = serpPanelReserveUsd(terms);
  const demoReadonly = useDemoReadonly();
  const { fetchProviderSites, collectProviderSites } = useTowerApi();
  const cache = useQueryClient();
  const [open, setOpen] = useState(false);
  const [ran, setRan] = useState<CollectNowResult | null>(null);
  // Read each time the estimate opens, never polled: it prices one press.
  const priced = useQuery({
    queryKey: ["collect-panel-cost", assetId],
    queryFn: () => fetchProviderSites("dataforseo"),
    enabled: open,
    staleTime: 0,
    gcTime: 0,
    retry: 0,
    refetchOnWindowFocus: false,
  });
  const collect = useOwnerMutation({
    mutationFn: () => collectProviderSites("dataforseo", [assetId], [DATAFORSEO_PANEL_REPORT]),
    onSuccess: async (result: CollectNowResult) => {
      setRan(result);
      setOpen(false);
      // The panel's board and the site's data sources read the new run.
      await cache.invalidateQueries({ queryKey: ["asset-detail", assetId] });
    },
  });

  if (!open) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={demoReadonly}
          onClick={() => {
            setRan(null);
            collect.reset();
            setOpen(true);
          }}
        >
          Collect now
        </Button>
        {ran ? <CollectedLine assetId={assetId} result={ran} /> : null}
      </div>
    );
  }
  const spend = priced.data?.spend ?? null;
  const budget = spend?.budget;
  const last = spend?.panelRuns[assetId] ?? null;
  const estimateUsd = last?.costUsd ?? null;
  const overCap = budget !== undefined && budget.availableUsd < reserveUsd;
  return (
    <div className="flex flex-col gap-2 border-t border-border pt-3" data-collect-estimate>
      {spend && budget ? (
        <>
          <Meter
            value={spend.spentUsd + budget.heldUsd + (estimateUsd ?? reserveUsd)}
            max={spend.capUsd}
            ariaLabel="This month's data spend with this collection"
          />
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
            <dt className="text-muted-foreground">
              {estimateUsd === null || last === null ? "At most" : `Last run · ${formatCalendarDate(last.reportDate)}`}
            </dt>
            <dd className="text-end tabular-nums" data-collect-cost>
              {estimateUsd === null ? formatUsd(reserveUsd, { cents: true }) : `≈ ${formatUsd(estimateUsd, { cents: true })}`}
            </dd>
            <dt className="text-muted-foreground">This month</dt>
            <dd className="text-end tabular-nums" data-collect-month>
              {formatUsd(spend.spentUsd, { cents: true })} of {formatUsd(spend.capUsd)}
              <UnknownPriceCount count={spend.unknownPrices} />
            </dd>
            {budget.heldUsd > 0 ? <DataBudgetRows budget={budget} /> : null}
          </dl>
        </>
      ) : priced.isError || priced.data ? (
        <p role="alert" className="m-0 text-sm text-error">
          Cost not available · try again
        </p>
      ) : (
        <p role="status" data-status-for={`serp-panel-collect:${assetId}`} className="m-0 text-sm text-muted-foreground">
          Reading the cost…
        </p>
      )}
      {overCap ? <CollectRefusal assetId={assetId} error="over-cap" capDisabled={spend?.capUsd === 0} /> : null}
      {collect.isError ? (
        <p role="alert" className="m-0 text-sm text-error">
          Collection failed · try again
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" disabled={demoReadonly || !budget || overCap || collect.isPending} onClick={() => collect.mutate()}>
          {collect.isPending ? "Collecting…" : "Collect"}
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={collect.isPending} onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** How a press ended, in one line beside Collect now. */
function CollectedLine({ assetId, result }: { assetId: string; result: CollectNowResult }) {
  if (!result.ok) return <CollectRefusal assetId={assetId} error={result.error} />;
  const site = result.sites.find((entry) => entry.asset === assetId) ?? null;
  if (site?.outcome === "collected") {
    return (
      <span role="status" data-status-for={`serp-panel-collect:${assetId}`} className="inline-flex items-center gap-1.5 text-sm text-foreground tabular-nums" data-collect-result="collected">
        <Check className="size-4 shrink-0" aria-hidden />
        {site.costUsd === undefined ? "Collected" : `Collected · ${formatUsd(site.costUsd, { cents: true })}`}
      </span>
    );
  }
  const label = site?.outcome === "failed" ? "Collection failed" : site?.outcome === "unmeasured" ? "Not reached" : "Nothing to collect";
  return (
    <span role="status" data-status-for={`serp-panel-collect:${assetId}`} className="text-sm text-error" data-collect-result={site?.outcome ?? "skipped"}>
      {label}
    </span>
  );
}

function CollectRefusal({ assetId, error, capDisabled }: { assetId: string; error: keyof typeof COLLECT_REFUSAL_LABEL; capDisabled?: boolean }) {
  return (
    <p role="status" data-status-for={`serp-panel-collect:${assetId}`} className="m-0 flex flex-wrap items-center gap-2 text-sm text-warn" data-collect-refusal={error}>
      <TriangleAlert className="size-4 shrink-0" aria-hidden />
      {capDisabled ? "Collection is paused because the monthly data cap is $0." : COLLECT_REFUSAL_LABEL[error]}
      {error === "over-cap" ? (
        <Link to="/settings#budget" className="text-xs underline underline-offset-4">
          Data cap
        </Link>
      ) : null}
    </p>
  );
}

/** The cluster labels this panel's own terms already carry, in file order and
 * without repeats. The catalog decides what the list means; this only gathers
 * it. */
function panelClusters(
  queries: JsonValue[] | null,
): Record<string, string[]> | undefined {
  const register = configRegister("serp-panel-queries");
  const cluster = register.clusterField;
  if (cluster === undefined || queries === null) return undefined;
  const labels: string[] = [];
  for (const row of queries) {
    const label = rowValue(register, row)[cluster];
    if (
      typeof label === "string" &&
      label.trim() !== "" &&
      !labels.includes(label)
    ) {
      labels.push(label);
    }
  }
  return labels.length === 0 ? undefined : { [cluster]: labels };
}
