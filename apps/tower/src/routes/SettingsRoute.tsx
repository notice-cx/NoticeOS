import { PortfolioReviewPanel } from '@/routes/settings/PortfolioReviewPanel';
import "../../public/brand/workspace.css";
import {
  Ban,
  CalendarPlus,
  Check,
  CircleDashed,
  Globe,
  Lock,
  TriangleAlert,
  X,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Link, Navigate, useLocation, useParams } from "react-router-dom";
import { FINDING_FLOOR_KEY } from "@noticeos/contract/configuration";
import { BACKTESTABLE_RULE_IDS } from "@noticeos/contract/rule-backtest";
import { MAX_WINDOW_DAYS_LIMIT } from "@noticeos/contract/rules";
import { ruleLabel } from "@shared/alert-rules";
import type { EditableFile, JsonValue, SettingOp } from "@shared/changeset";
import type { KnobFact, PortfolioKnob } from "@shared/asset-detail";
import { configKnob, knobSetOp, type RegisterField } from "@shared/config-registers";
import type { DashboardConfig } from "@shared/dashboard";
import { revenueCalendarDate } from "@shared/daily-revenue";
import { entityAssets, entityOfAsset, type EntityRow } from "@shared/entities";
import { shiftRevenueDate } from "@shared/revenue-projection";
import type {
  KnobValueSetting,
  SettingsPayload,
} from "@shared/settings";
import { localTimezone, localTimezoneLabel, settingsCollections } from "@shared/scheduled-jobs";
import { installationCommand, updateState, type InstallationFacts } from "@shared/installation";
import type { IntegrationAssetRef } from "@shared/integrations";
import type { AssetCard } from "@shared/wall";
import { CollectionEditor } from "@/components/CollectionEditor";
import { CountdownEditor, CountdownWidget } from "@/components/DashboardWidgets";
import { KnobEditor, type KnobControl } from "@/components/KnobEditor";
import { InfoTooltip } from "@/components/InfoTooltip";
import { KnobRow } from "@/components/KnobRow";
import { CopyCommand } from "@/components/CopyCommand";
import { OwnerChip } from "@/components/OwnerChip";
import { Meter } from "@/components/Meter";
import { PageHeader } from "@/components/PageHeader";
import { ReadingColumn } from "@/components/surface/SectionLayout";
import { ReadFailed } from "@/components/ReadFailed";
import { PageSkeleton } from "@/components/Skeleton";
import { SavesPaused } from "@/components/SavesPaused";
import { LiveSiteArrange } from "@/components/SiteArrange";
import { PropertyFavicon } from "@/components/PropertyFavicon";
import {
  RulePreview,
  backtestableKnobs,
  useRulePreview,
} from "@/components/RuleTune";
import { StateChip } from "@/components/StateChip";
import { TabPanel } from "@/components/Tabs";
import { TaskSourceSection } from "@/components/TaskSourceSection";
import { TuneRate } from "@/components/TuneRate";
import { Button } from "@/components/ui/button";
import { pillClass, pillControlClass, pillPickerStateClass } from "@/components/ui/pill";
import { useAlertRuleStats } from "@/hooks/useAlertRuleStats";
import { useInstallation } from "@/hooks/useInstallation";
import { useConfigWritable } from "@/hooks/useConfigWritable";
import { useIntegrations } from "@/hooks/useIntegrations";
import { useNow } from "@/hooks/useNow";
import { useSettings } from "@/hooks/useSettings";
import { useSiteIcons } from "@/hooks/useSiteIcons";
import { useWall } from "@/hooks/useWall";
import { ScheduleRows } from "@/routes/workflows/ScheduleEditor";
import { backupMark, backupStatus, lastGoodCopy } from "@/lib/backups";
import { cn } from "@/lib/utils";
import { useCanManageMembers, useBrowserContext, useHasConnectedAgents, useInstallationOperator } from "@/lib/browser-context";
import { MembersSection } from "@/routes/settings/MembersSection";
import { CollectionSourcesPanel } from "@/routes/settings/CollectionSourcesPanel";
import { CustomerWorkspacesSection } from "@/routes/settings/CustomerWorkspacesSection";
import { ConnectedAgentsSection } from "@/routes/settings/ConnectedAgentsSection";
import { PanelLock, SettingsPanel } from "@/routes/settings/SettingsPanel";
import { WallLayoutPanel } from "@/routes/settings/WallLayoutPanel";
import { NtasksConnection, ntasksProjectColumn } from "@/routes/settings/TaskServicePanel";
import { useTaskService } from "@/hooks/useTaskService";
import { NotificationsPanel } from "@/routes/settings/NotificationsPanel";
import {
  SETTINGS_TABS,
  SETTINGS_TAB_IDS,
  SETTINGS_TAB_PANEL_ID,
  SettingsTabs,
  settingsHashDestination,
  settingsPath,
  settingsTabFromParam,
} from "@/routes/settings/SettingsTabs";
import {
  formatCalendarDate,
  formatPeriodMonth,
  formatPeriodMonthYear,
  formatUsd,
  formatZoneName,
} from "@/lib/format";
import {
  FLAG_DEFAULT_VALIDATOR,
  validateRegisterField,
  validateUsd,
  type Validated,
} from "@/lib/knob-validators";

/**
 * /settings: every portfolio-wide setting, one tab per group, with General
 * first. The tab is the URL (`/settings/<tab>`, General the bare
 * `/settings`), drawn by the same tab bar a site's page uses. Which settings
 * are editable is what the configuration store's guarded write allows, not a
 * design choice. Every quantity carries its visual and nothing on the page
 * needs a paragraph.
 */
export function SettingsRoute() {
  const context = useBrowserContext();
  const { runtime, workspaceLabel } = context;
  const managesMembers = useCanManageMembers();
  const hasAgents = useHasConnectedAgents();
  const operator = useInstallationOperator();
  // Only a standalone installation has a folder, ports and versions of its own to show.
  const showsInstallation = runtime.owner.mode === 'standalone';
  const shown = SETTINGS_TABS.filter(
    (key) => (key !== 'members' || managesMembers) && (key !== 'agents' || hasAgents) && (key !== 'installation' || showsInstallation)
      && (key !== 'customer-workspaces' || operator),
  );
  const { tab: tabParam } = useParams();
  const { hash, search } = useLocation();
  const tab = settingsTabFromParam(tabParam, shown);
  const { data, isError, error, isFetching, refetch } = useSettings();

  // An old section hash lands on its tab; a tab this installation does not
  // show, or a mistyped one, is General.
  const moved = settingsHashDestination(hash, tab);
  if (moved !== null) return <Navigate to={moved} replace />;
  if (tabParam !== undefined && tabParam !== tab) {
    return <Navigate to={`${settingsPath(tab)}${search}${hash}`} replace />;
  }

  // Members, Connected agents, Customer workspaces and Installation read their own data; every other tab is drawn
  // from the settings read, and a failed first read is the desk's one failure
  // state, never a sentence of this page's own.
  const body =
    tab === 'members' ? (
      <MembersSection />
    ) : tab === 'agents' ? (
      <ConnectedAgentsSection />
    ) : tab === 'customer-workspaces' ? (
      <CustomerWorkspacesSection />
    ) : tab === 'installation' ? (
      <InstallationSection />
    ) : !data ? (
      isError ? (
        <ReadFailed title="Couldn't load settings" subject="read:settings" error={error} retrying={isFetching} onRetry={() => void refetch()} />
      ) : (
        <PageSkeleton subject="read:settings" shape="form" />
      )
    ) : tab === 'general' ? (
      <GeneralSection settings={data} anchor={hash.slice(1)} />
    ) : tab === 'ai' ? (
      <PortfolioReviewPanel settings={data.portfolioReview} />
    ) : tab === 'alert-rules' ? (
      <AlertRulesSection settings={data} />
    ) : tab === 'notifications' ? (
      <NotificationsPanel dailyRevenue={data.discordRevenue} />
    ) : tab === 'data-collection' ? (
      <CollectionSection settings={data} />
    ) : tab === 'tv-dashboard' ? (
      <TvDashboardSection dashboard={data.dashboard} />
    ) : tab === 'ownership' ? (
      <EntitiesSection settings={data} />
    ) : runtime.owner.mode === "demo" && "sampleTasks" in context && context.sampleTasks ? (
      <BoardProjects />
    ) : (
      <TaskHubSection settings={data} />
    );

  return (
    <div className="@container workspace-page">
      <PageHeader title="Settings" description={runtime.owner.mode === 'hosted'
        ? workspaceLabel || 'Customer workspace' : showsInstallation ? 'Standalone installation' : undefined} />
      {/* When saves are paused the page says so once: every editor below shows
          only its lock (`statesReadOnly={false}`). */}
      <SavesPaused />
      <div className="grid min-w-0 items-start gap-5 @4xl:grid-cols-[12rem_minmax(0,1fr)] @5xl:gap-9">
        <SettingsTabs shown={shown} current={tab} />
        <TabPanel id={SETTINGS_TAB_PANEL_ID} idBase={SETTINGS_TAB_IDS} activeKey={tab} className="w-full min-w-0">
          <ReadingColumn id={tab} className="flex flex-col gap-4" data-settings-tab={tab}>
            {body}
          </ReadingColumn>
        </TabPanel>
      </div>
    </div>
  );
}

/** A field and the visual that makes its value legible, side by side. The field
 * keeps its own layout; the visual is a fixed column beside it so three fields
 * in a panel line their meters up rather than each finding its own width. */
function FieldWithVisual({
  children,
  visual,
}: {
  children: ReactNode;
  visual?: ReactNode;
}) {
  return (
    <div className={cn("flex flex-col gap-2 border-b border-border py-3 last:border-0 sm:flex-row sm:items-start sm:gap-6", PANEL_ROW)}>
      <div className="min-w-0 flex-1">{children}</div>
      {visual ? <div className="shrink-0 sm:w-56">{visual}</div> : null}
    </div>
  );
}

/** A hairline row inside a panel: no extra gap under the panel's header or
 * above its bottom edge. */
const PANEL_ROW = "first:pt-1 last:pb-0";

/** The op a file-owned knob writes: the file, the exact pointer, and the value
 * the field was rendered from as the concurrency guard. */
function fileOp(file: EditableFile, pointer: string, expect: JsonValue) {
  return (value: JsonValue): SettingOp => ({
    kind: "file-json-set",
    file,
    pointer,
    expect,
    value,
  });
}

// --- 1. General -----------------------------------------------------------
/** Old Clock and Budget bookmarks scroll to the same settings. */
function GeneralSection({
  settings,
  anchor,
}: {
  settings: SettingsPayload;
  /** The hash the page was opened at: a row's old address scrolls to it. */
  anchor: string;
}) {
  useEffect(() => {
    if (anchor !== "clock" && anchor !== "budget") return;
    // Optional-called: jsdom has no layout to scroll.
    document.getElementById(anchor)?.scrollIntoView?.({ block: "start" });
  }, [anchor]);
  return (
    <>
      <section data-selection-group="time-zone" id="clock" aria-label="Clock" className="@container overflow-hidden rounded-panel border border-border bg-card">
        <ClockField settings={settings} />
      </section>
      <details id="budget" open={anchor === "budget" || undefined} className="border-t border-border">
        <summary className="cursor-pointer py-4 text-base font-semibold marker:text-accent-text">Data costs, review time and findings</summary>
        <div className="space-y-4 pb-4"><BudgetFields settings={settings} /></div>
      </details>
    </>
  );
}

/**
 * The one zone the whole OS reads in. Its visual is the clock the setting
 * produces, which is the only check that answers "is this the zone I meant",
 * and what the zone decides (yesterday's revenue day, the current month) is
 * shown as values that move with it. Choosing a zone is the save, with Undo
 * beside the picker. This device's zone leads the list; Home's first-run
 * proposal (`ClockProposal`) offers the same zone in one press.
 */
function ClockField({ settings }: { settings: SettingsPayload }) {
  const { clock } = settings;
  const [previewZone, setPreviewZone] = useState<string | null>(null);
  return (
    <>
      <ZonePreview timeZone={previewZone ?? clock.timeZone} />
      <div className="border-t border-border p-5 @xl:p-6">
        <KnobEditor
          statesReadOnly={false}
          className="border-0 py-0"
          label="Time zone"
          current={clock.timeZone}
          onDraft={(value) => setPreviewZone(typeof value === "string" ? value : null)}
          format={(v) => String(v)}
          slug="os-time-zone"
          makeOp={fileOp("config/constants.json", "/os_time_zone", clock.timeZone)}
          autosave
          control={{ type: "select", options: zoneOptions(clock.timeZone, localTimezone()) }}
        />
        <p className="mt-2 text-sm text-muted-foreground">Reporting days start at midnight in this time zone.</p>
      </div>
    </>
  );
}

/** Every zone the runtime knows, sorted, with this device's own zone first and
 * named as such — unless it is the one already saved, which the field shows. */
function zoneOptions(saved: string, device: string | null): { value: string; label: string }[] {
  const all = [...new Set([saved, "UTC", ...Intl.supportedValuesOf("timeZone")])].sort();
  const options = all.map((zone) => ({ value: zone, label: formatZoneName(zone) }));
  if (!device || device === saved || !all.includes(device)) return options;
  return [
    { value: device, label: `${formatZoneName(device)} · this device` },
    ...options.filter((option) => option.value !== device),
  ];
}

/** The date `nowMs` falls on in `timeZone` (YYYY-MM-DD), the same reading the
 * revenue days use — or null for a zone the runtime cannot resolve. */
function zoneDate(nowMs: number, timeZone: string): string | null {
  try {
    return revenueCalendarDate(new Date(nowMs), timeZone);
  } catch {
    return null;
  }
}

/**
 * What the zone decides, as values: the time there now, the date that counts as
 * yesterday's revenue, and the current month (Home, the TV and Financials).
 *
 * A zone the runtime cannot resolve is shown as a critical chip and the values
 * in UTC, which is what the charts would fall back to — the field's validator
 * refuses to save such a zone, so this is a belt for a file edited by hand.
 */
function ZonePreview({ timeZone }: { timeZone: string }) {
  // Its own clock: only the preview repaints each second, not the page.
  const nowMs = useNow(1_000);
  const known = zoneDate(nowMs, timeZone) !== null;
  const zone = known ? timeZone : "UTC";
  const today = zoneDate(nowMs, zone) ?? "";
  const time = new Intl.DateTimeFormat(undefined, {
    timeZone: zone,
    hour: "numeric",
    minute: "2-digit",
    weekday: "short",
  }).format(nowMs);
  // Intl names UTC "GMT"; the chip and the option both say UTC, so this does.
  const short =
    zone === "UTC"
      ? "UTC"
      : (new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "shortGeneric" })
          .formatToParts(nowMs)
          .find((part) => part.type === "timeZoneName")?.value ?? zone);
  const hour = Number(new Intl.DateTimeFormat("en", { timeZone: zone, hour: "numeric", hourCycle: "h23" }).format(nowMs));
  const night = hour < 6 || hour >= 18;
  const rows: [string, string][] = [
    ["Yesterday's revenue", formatCalendarDate(shiftRevenueDate(today, -1))],
    ["Current month", formatPeriodMonthYear(today.slice(0, 7))],
  ];
  return (
    <div data-zone-clock={known ? timeZone : "unresolved"}>
      <div className="workspace-daylight flex min-h-36 flex-col justify-center gap-2 overflow-hidden p-5 @xl:min-h-44 @xl:p-7" data-night={night || undefined}>
        <svg aria-hidden viewBox="0 0 440 180">
          <circle cx="298" cy="72" r="66" fill="none" stroke="var(--orb)" opacity=".35" />
          <circle cx="298" cy="72" r="90" fill="none" stroke="var(--orb)" opacity=".22" />
          {night ? <path fill="var(--brand-ink)" opacity=".8" d="M314 102a36 36 0 1 1 11-60a32 32 0 0 0-11 60M374 53l3-8 3 8 7 3-7 3-3 7-3-7-7-3z" />
            : <circle cx="298" cy="72" r="35" fill="var(--orb)" />}
          <path fill="var(--sky)" opacity=".36" d="M0 162Q65 128 126 134T252 99T411 95L440 88V180H0Z" />
          <path fill="var(--brand-accent)" opacity=".42" d="M0 144Q114 98 210 127T345 124T440 91V180H0Z" />
          <path fill="var(--sky)" opacity=".6" d="M0 178Q100 171 196 157T301 155T440 108V180H0Z" />
          <path fill="var(--brand-canvas)" opacity=".4" d="M0 180Q127 143 226 166T440 146V180Z" />
        </svg>
        <h2 className="text-sm font-medium text-secondary-foreground">Workspace time</h2>
        <p className="text-[clamp(1.625rem,5cqi,2.5rem)] leading-tight font-semibold tracking-tight wrap-anywhere tabular-nums" data-zone-value="Now">{time} {short}</p>
        {known ? null : <StateChip tone="critical" label="Unknown zone · UTC used" subject="field:portfolio:Time zone" className="self-start" />}
      </div>
      <dl className="m-0 flex flex-wrap gap-x-12 gap-y-4 border-t border-border p-5 @xl:px-7">
        {rows.map(([label, value]) => (
          <div key={label} className="flex min-w-0 flex-col gap-1 wrap-anywhere">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="m-0 text-sm font-semibold tabular-nums text-foreground" data-zone-value={label}>
              {value}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

// --- TV dashboard -----------------------------------------------------------
/**
 * The television, from the desk: which arrangement it draws, the products on
 * it and in what order, and its countdown. The tab renders whether or not a
 * countdown is configured, because every install has a TV layout.
 */
function TvDashboardSection({ dashboard }: { dashboard: DashboardConfig }) {
  const { countdown } = dashboard;
  // A saved countdown the Tower refused.
  const refused = dashboard.refused?.countdown ?? null;
  // The countdown counts down in minutes; a slower clock would leave a stale
  // figure sitting under the editor that changes it. Its own clock, so the
  // rest of Settings does not repaint with it.
  const nowMs = useNow(1_000);
  const { writable } = useConfigWritable();
  return (
    <>
      <WallLayoutPanel dashboard={dashboard} />
      {/* The same list as Arrange on the Sites page: the order Home, Sites
          and the TV use, and where each site shows. */}
      <SettingsPanel id="sites" title="Products" aside={writable ? undefined : <PanelLock data-sites-locked />} data-settings-sites>
        <LiveSiteArrange statesReadOnly={false} />
      </SettingsPanel>
      <SettingsPanel title="Countdown">
        {countdown ? (
          <CountdownWidget config={countdown} nowMs={nowMs} interactive statesReadOnly={false} />
        ) : refused ? (
          // Saved, and refused: not "No countdown set", because the store holds
          // one and the form saves over it.
          <div className="flex flex-col gap-2" data-settings-countdown-refused>
            <span className="self-start">
              <StateChip
                label="Saved countdown is invalid"
                tone="critical"
                glyph={<TriangleAlert className="size-3" aria-hidden />}
                title={refused.reason}
                subject="wall:countdown"
              />
            </span>
            <CountdownEditor refused={refused} nowMs={nowMs} statesReadOnly={false} />
          </div>
        ) : (
          <NoCountdown nowMs={nowMs} />
        )}
      </SettingsPanel>
    </>
  );
}

/**
 * No countdown yet, and the way to make the first one. A countdown is optional
 * and most installs have none, so this is a sentence and a button rather than
 * an open three-field form; the form it opens is the same `CountdownEditor`
 * the configured card shows.
 */
function NoCountdown({ nowMs }: { nowMs: number }) {
  const [open, setOpen] = useState(false);
  const { writable } = useConfigWritable();

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 text-xs leading-snug text-muted-foreground">
          No countdown set.
        </p>
        {open ? null : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="shrink-0"
            disabled={!writable}
            onClick={() => setOpen(true)}
          >
            <CalendarPlus className="size-4" />
            Set a countdown
          </Button>
        )}
      </div>
      {open ? <CountdownEditor nowMs={nowMs} statesReadOnly={false} /> : null}
    </div>
  );
}

// --- the budget, General's money rows ----------------------------------------
const BUDGET_EXPLAIN: Record<string, string> = {
  operator_rate_usd_per_min: "USD per minute of your review time",
  [FINDING_FLOOR_KEY]: "USD per month, estimated. A product’s Overview hides the findings under it",
};

function BudgetFields({ settings }: { settings: SettingsPayload }) {
  const { data: matrix } = useIntegrations();
  const spend = matrix?.dataSpend ?? null;
  const { budget } = settings;

  return (
    <>
      {budget.knobs.map((knob) => (
        <FieldWithVisual key={knob.key} visual={budgetVisual(knob, spend)}>
          {/* Label, unit and effect in one line, the control, and the state
              beside it, with no help tooltip. */}
          <KnobEditor
            statesReadOnly={false}
            className="border-0 py-0"
            label={knob.label}
            explain={BUDGET_EXPLAIN[knob.key] ?? "USD per month across all products"}
            current={knob.value}
            format={(v) => formatKnobValue(v, knob.unit)}
            makeOp={fileOp("config/constants.json", knob.pointer, knob.value)}
            control={{
              type: "number",
              validate: validateUsd,
              step: knob.unit === "usd_per_min" ? "0.5" : "1",
            }}
          />
        </FieldWithVisual>
      ))}
    </>
  );
}

/** What the eye reads beside each budget field. A cap is a ceiling, so it gets
 * the meter of what has been spent against it; a rate is not a ceiling, so it
 * gets the hourly figure the per-minute number hides instead of a bar with no
 * maximum to draw. */
function budgetVisual(
  knob: PortfolioKnob,
  spend: DataSpendSummary | null,
) {
  if (knob.key === "monthly_caps.data_usd") {
    return <DataSpendMeter cap={knob.value} spend={spend} />;
  }
  if (knob.key === "operator_rate_usd_per_min") {
    return (
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="text-muted-foreground">Per hour</span>
        <span className="shrink-0 tabular-nums text-foreground">{formatUsd(knob.value * 60)}</span>
      </div>
    );
  }
  return undefined;
}

function DataSpendMeter({
  cap,
  spend,
}: {
  cap: number;
  spend: DataSpendSummary | null;
}) {
  const budget = spend?.budget;
  const heldUsd = budget?.heldUsd ?? 0;
  const limit = spend?.capUsd ?? cap;
  return (
    <div data-budget-meter="data">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs wrap-anywhere">
        <span className="text-muted-foreground">
          {spend ? `Spent in ${formatPeriodMonth(spend.period)}` : "Spent this month"}
        </span>
        <span className="tabular-nums text-foreground">
          {/* Never a fabricated zero: a spend nobody has read yet is unread, not
              nothing. */}
          {spend ? `${formatUsd(spend.spentUsd, { cents: true })} of ${formatUsd(limit)}` : "not read yet"}
          {spend ? <UnknownPriceCount count={spend.unknownPrices} /> : null}
        </span>
      </div>
      <Meter
        className="mt-1.5"
        value={(spend?.spentUsd ?? 0) + heldUsd}
        max={limit}
        ariaLabel={heldUsd > 0 ? "Data spend and holds against the monthly cap" : "Metered data spend this month against the monthly cap"}
      />
      {budget && heldUsd > 0 ? <dl className="mt-1.5 grid grid-cols-[auto_1fr] gap-x-2 text-xs"><DataBudgetRows budget={budget} /></dl> : null}
      {/* What happens at the cap, as a state beside the meter rather than a
          sentence under it. */}
      <div className="mt-1.5 flex items-center gap-1">
        <StateChip tone="neutral" label="Stops at the budget" glyph={<Ban className="size-3" />} subject="budget:portfolio" className="min-w-0 font-normal whitespace-normal wrap-anywhere" />
        <InfoTooltip label="How data spend is counted">Includes scheduled DataForSEO collection and one-off research bought on the same account.</InfoTooltip>
      </div>
    </div>
  );
}

function formatKnobValue(v: JsonValue, unit: PortfolioKnob["unit"]): string {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return String(v);
  if (unit === "usd") return formatUsd(n);
  if (unit === "usd_per_min") return `${formatUsd(n)}/min`;
  return String(n);
}

// --- 2. Alert rules --------------------------------------------------------
/** The conventional significance ceiling. Alpha above it is a deliberately
 * loose rule that will fire often — which is exactly what the meter's over-cap
 * amber is for. */
const ALPHA_CONVENTIONAL_CEILING = 0.05;

function AlertRulesSection({ settings }: { settings: SettingsPayload }) {
  const { alertRules } = settings;
  const { data: wall } = useWall();
  const assets = replayableAssets(wall?.assets ?? []);

  // What the operator is currently looking at, per setting — the value the
  // preview must be a picture of. `null` while a field holds something the
  // detector would refuse, which the shared hook turns into its own sentence.
  const [drafts, setDrafts] = useState<Record<string, JsonValue | null>>({});

  return (
    <>
      {alertRules.knobs.length === 0 ? null : (
        <SettingsPanel
          title="Thresholds"
          // The one fact the fields cannot show: they judge every site.
          aside={<StateChip tone="neutral" label="All products" glyph={<Globe className="size-3" />} subject="alert-rules:portfolio" />}
        >
          {alertRules.knobs.map((knob) => (
            <FieldWithVisual key={knob.key} visual={alertRuleVisual(knob)}>
              <KnobEditor
                statesReadOnly={false}
                className="border-0 py-0"
                label={knob.label}
                help={knob.explain}
                current={knob.raw}
                format={(v) => String(v)}
                makeOp={fileOp("config/constants.json", knob.pointer, knob.raw)}
                control={{
                  type: "number",
                  validate: FLAG_DEFAULT_VALIDATOR[knob.key] ?? validateUsd,
                  step: knob.key === "alpha" ? "0.001" : "1",
                }}
                onDraft={(value) =>
                  setDrafts((current) => ({ ...current, [knob.key]: value }))
                }
              />
            </FieldWithVisual>
          ))}
        </SettingsPanel>
      )}

      <SettingsPanel title="Test rules on past reports">
        {assets.length === 0 ? (
          <p
            className="flex items-center gap-1.5 text-xs text-muted-foreground"
            data-alert-rule-preview-empty
          >
            <CircleDashed className="size-3.5 shrink-0" aria-hidden />
            No reports to replay yet
          </p>
        ) : (
          <AlertRulePreview
            assets={assets}
            knobs={backtestableKnobs(alertRules.knobs)}
            drafts={drafts}
          />
        )}
      </SettingsPanel>

      <AlertRuleRecord />
    </>
  );
}

/**
 * What each rule has cost: how many of its firings the operator tuned away.
 * It is a second read, not a field on the settings payload, which is a pure
 * builder over config so an unreachable store cannot blank the page an
 * operator opens to fix things; a store that cannot answer costs this block
 * and nothing else. Only rules that have fired get a row: a line of zeros
 * would read as "never a problem", a claim from silence.
 */
function AlertRuleRecord() {
  const { data, isError } = useAlertRuleStats();

  // Not yet answered is not the same as nothing to say: an empty block while the
  // read is in flight beats a "no firings yet" the store never confirmed.
  if (!data) {
    return isError ? (
      <SettingsPanel title="Alerts that led to rule changes" data-alert-rule-record="unavailable">
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <CircleDashed className="size-3.5 shrink-0" aria-hidden />
          Tuning history unavailable
        </p>
      </SettingsPanel>
    ) : null;
  }

  return (
    <SettingsPanel title="Alerts that led to rule changes" caption={`last ${data.windowDays} days`} data-alert-rule-record>
      {data.rules.length === 0 ? (
        <p
          className="flex items-center gap-1.5 text-xs leading-snug text-muted-foreground"
        >
          <CircleDashed className="size-3.5 shrink-0" aria-hidden />
          No rule has fired
        </p>
      ) : (
        <ul className="flex flex-col divide-y divide-border/60">
          {data.rules.map((stat) => (
            <li
              key={stat.ruleId}
              className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-1.5"
              data-alert-rule-row={stat.ruleId}
            >
              {/* The rule id is evidence and rides in the hover, never as the
                  headline, except for a rule nothing has a name for, where the
                  id is the only honest identity there is. */}
              <span className="text-xs text-foreground" title={stat.ruleId}>
                {ruleLabel(stat.ruleId)}
              </span>
              <TuneRate stat={stat} windowDays={data.windowDays} windowInHeading />
            </li>
          ))}
        </ul>
      )}
    </SettingsPanel>
  );
}

/** The two rules these settings steer, in the operator's words; the choice is
 * the operator's because which one an asset can answer depends on its volume.
 * The ids come from `BACKTESTABLE_RULE_IDS` and the words from
 * `shared/alert-rules.ts`, so the picker, the record below and the Tune panel
 * cannot call one rule three different things. */
const REPLAYABLE_RULES = BACKTESTABLE_RULE_IDS.map((id) => ({ id, label: ruleLabel(id) }));

/**
 * What these settings would have done, on the page they are edited on. The
 * replay is scoped by parameter, not by surface, so this is the same preview
 * the alert row shows (`useRulePreview`, `RulePreview`); what this page lacks
 * is an asset, so it asks for one, and the caption names the asset and the
 * values replayed so the picker reads as a choice of what to look at rather
 * than a scope the settings apply to.
 */
function AlertRulePreview({
  assets,
  knobs,
  drafts,
}: {
  assets: readonly AssetCard[];
  knobs: readonly KnobFact[];
  drafts: Record<string, JsonValue | null>;
}) {
  // Absent until the operator picks: the default follows the payload, so an
  // asset that goes quiet between polls cannot strand the strip on a choice
  // nobody made.
  const [picked, setPicked] = useState<string | null>(null);
  const [ruleId, setRuleId] = useState<string>(BACKTESTABLE_RULE_IDS[0]);
  const asset = assets.find((a) => a.id === picked) ?? assets[0]!;
  const preview = useRulePreview({
    asset: asset.id,
    ruleId,
    // The whole asset, not one metric: the settings page has no alert in front
    // of it, so it has no metric to be about either.
    metric: null,
    knobs,
    drafts,
  });

  if (preview.state === "unavailable") return <RulePreview preview={preview} />;
  return (
    <div className="flex flex-col gap-2" data-alert-rule-preview>
      <div role="group" aria-label="Replay against" className="flex flex-wrap items-center gap-1">
        {assets.map((candidate) => (
          <button
            key={candidate.id}
            type="button"
            aria-pressed={candidate.id === asset.id}
            onClick={() => setPicked(candidate.id)}
            data-replay-asset={candidate.id}
            /* The box, the thumb floor and the pressed state are `ui/pill.ts`.
               This row pays its 18px rather than claiming them back with a
               negative margin: these pills draw a border and a fill and are
               the whole control, so claiming would put this row's target
               inside the preset row's below it. */
            className={cn(
              pillClass,
              pillControlClass,
              pillPickerStateClass(candidate.id === asset.id),
            )}
          >
            <PropertyFavicon
              domain={candidate.id}
              icons={candidate.icons}
              displayName={candidate.displayName}
              className="size-4"
            />
            {candidate.displayName}
          </button>
        ))}
      </div>

      <div role="group" aria-label="Rule" className="flex flex-wrap items-center gap-1">
        {REPLAYABLE_RULES.map((rule) => (
          <button
            key={rule.id}
            type="button"
            aria-pressed={rule.id === ruleId}
            onClick={() => setRuleId(rule.id)}
            title={rule.id}
            data-replay-rule={rule.id}
            /* The same three reads as the asset picker above: this row and that
               one are one pill. */
            className={cn(pillClass, pillControlClass, pillPickerStateClass(rule.id === ruleId))}
          >
            {rule.label}
          </button>
        ))}
      </div>

      <RulePreview preview={preview} />

      {/* The values the strip above is a picture OF. Without it the reader has
          to trust that the fields above are what was replayed — and after one
          edit and no Save, they would be trusting the wrong ones. That the
          settings judge every site is the Thresholds panel's "All sites" chip. */}
      <p className="text-[11px] leading-snug text-muted-foreground" data-replay-caption>
        {asset.displayName} · last 30 days ·{" "}
        <span className="tabular-nums">
          {knobs
            .map((knob) => `${knob.label.toLowerCase()} ${replayedValue(knob, drafts)}`)
            .join(" · ")}
        </span>
      </p>
    </div>
  );
}

/** What the replay was told for one setting: the edited value while a field is
 * being typed into, the saved one otherwise — the same precedence the request
 * itself uses, so the sentence cannot describe a different replay from the one
 * that ran. */
function replayedValue(
  knob: KnobFact,
  drafts: Record<string, JsonValue | null>,
): string {
  const draft = knob.key in drafts ? drafts[knob.key] : undefined;
  const value = String(draft ?? knob.raw);
  if (knob.key !== "max_window_days") return value;
  return value === "1" ? "1 day" : `${value} days`;
}

/**
 * The assets a replay can honestly serve, noisiest first: filtered to those
 * that have filed a report, sorted by open alerts because the operator on this
 * page is here to quieten something.
 */
function replayableAssets(assets: readonly AssetCard[]): AssetCard[] {
  return assets
    .filter((asset) => asset.pulseReceivedAt !== null)
    .slice()
    .sort((a, b) => b.openError + b.openWarn - (a.openError + a.openWarn));
}

/** The replay derives eligibility from complete history and predictive uncertainty. */
function alertRuleVisual(knob: KnobFact) {
  const n = typeof knob.raw === "number" ? knob.raw : Number(knob.raw);
  if (!Number.isFinite(n)) return undefined;

  if (knob.key === "alpha") {
    return (
      <div data-rule-scale="alpha">
        <div className="flex items-baseline justify-between gap-2 text-xs">
          <span className="text-muted-foreground">Stricter · looser</span>
          <span className="shrink-0 tabular-nums text-foreground">
            {`of ${ALPHA_CONVENTIONAL_CEILING}`}
          </span>
        </div>
        <Meter
          className="mt-1.5"
          value={n}
          max={ALPHA_CONVENTIONAL_CEILING}
          ariaLabel="Anomaly sensitivity against the conventional 0.05 ceiling"
        />
      </div>
    );
  }

  if (knob.key === "max_window_days") {
    return (
      <div data-rule-scale="longest-window">
        <div className="flex items-baseline justify-between gap-2 text-xs">
          <span className="text-muted-foreground">Of four weeks</span>
          <span className="shrink-0 tabular-nums text-foreground">
            {`${n} ${n === 1 ? "day" : "days"}`}
          </span>
        </div>
        <Meter
          className="mt-1.5"
          value={n}
          max={MAX_WINDOW_DAYS_LIMIT}
          ariaLabel="Longest window as a share of four weeks"
        />
        <p className="mt-1.5 text-xs text-muted-foreground">
          Requires enough history and a drop outside the predicted range
        </p>
      </div>
    );
  }

  return undefined;
}

// --- 3. Data collection ----------------------------------------------------
/**
 * How often the OS reads and how far back it looks: the declared knobs, in
 * declaration order, each with what changing it costs. A knob added to
 * `CONFIG_KNOBS` appears as a row; one whose block a config does not carry is
 * not in the payload and draws nothing, never a zero nobody configured.
 */
function CollectionSection({ settings }: { settings: SettingsPayload }) {
  const { collection } = settings;
  const { writable } = useConfigWritable();
  const byKey = new Map(collection.knobs.map((knob) => [knob.key, knob] as const));
  const historyWindow = byKey.get("panel-refresh-window");
  const { knobs } = collection;
  const [zone] = useState(localTimezone);
  const now = useNow(60_000);
  const iconsOf = useSiteIcons();

  return (
    <>
      <CollectionSourcesPanel />
      {/* When a collection no connection feeds runs, edited here: one row per
          collection and one pick, saved beside the row with its Undo. A
          collection a connection feeds is changed on that connection's Manage
          panel on Integrations instead (`connectionCollections`). System
          health keeps the runner's own view and links to wherever the job's
          one editor is (`scheduleHref`). */}
      <SettingsPanel
        title="Schedule"
        caption={`Local time · ${localTimezoneLabel(now, zone)}`}
        aside={writable ? undefined : <PanelLock data-schedules-locked />}
      >
        {/* The rows sit on the panel's own rhythm: no extra gap under the
            header or above the panel's edge. */}
        <div className="[&_[data-schedule-row]:first-child]:pt-1 [&_[data-schedule-row]:last-child]:pb-0">
          <ScheduleRows
            jobs={settingsCollections()}
            overrides={collection.schedules}
            writable={writable}
            headed={false}
          />
        </div>
      </SettingsPanel>
      {knobs.length > 0 ? (
        <SettingsPanel title="Tracked search terms">
          {knobs.map((knob) => {
            const declared = configKnob(knob.key);
            return (
              <FieldWithVisual
                key={knob.key}
                visual={collectionVisual(knob, numberOf(historyWindow?.value))}
              >
                {/* What changing it COSTS is the visual beside it — the price per
                    pass, the fit inside the window — not the declaration's
                    consequence paragraph, which said the same in 40 words. */}
                <KnobEditor
                  statesReadOnly={false}
                  className="border-0 py-0"
                  label={declared.label}
                  help={declared.field.describe}
                  explain={declared.unit}
                  current={knob.value}
                  format={(v) => String(v)}
                  slug={knob.key}
                  makeOp={(value) => knobSetOp(declared, knob.value, value)}
                  control={knobControl(declared.field)}
                />
              </FieldWithVisual>
            );
          })}
        </SettingsPanel>
      ) : null}

      <SettingsPanel title="Nightly report pulls">
        {collection.pullAssets.length === 0 ? (
          // A state, not a sentence: nothing is fetched, so every asset sends its own.
          <p data-pull-none>
            <StateChip tone="na" label="Products send their own reports" subject="collection:portfolio" className="whitespace-normal" />
          </p>
        ) : (
          collection.pullAssets.map((entry) => (
            <div
              key={entry.asset}
              className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-border py-2.5 first:pt-0 last:border-0 last:pb-0"
              data-pull-asset={entry.asset}
            >
              <div className="flex min-w-0 items-center gap-2">
                <PropertyFavicon domain={entry.asset} icons={iconsOf(entry.asset)} displayName={entry.asset} />
                <div className="flex min-w-0 flex-col">
                  <span className="text-sm font-medium text-foreground">{entry.asset}</span>
                  <span className="break-all font-mono text-[11px] text-muted-foreground">{entry.url}</span>
                </div>
              </div>
              <StateChip
                // Deliberately not the connected green: that token means a
                // collector run succeeded, and this is a switch in a file. A lane
                // can be enabled and failing, and this chip must never be read as
                // health.
                label={entry.enabled ? "Enabled" : "Paused"}
                tone={entry.enabled ? "affirmative" : "na"}
                subject={`collection:${entry.asset}`}
              />
            </div>
          ))
        )}
      </SettingsPanel>
    </>
  );
}

// --- the collection knobs' controls and visuals -----------------------------

/**
 * The control a declared field gets, chosen by its TYPE — the same rule
 * `CollectionEditor` follows for a table cell, so a knob and a column of the
 * same type are edited the same way.
 * The cast is safe: `validateRegisterField` has already refused anything but
 * a number before the callback sees it.
 */
function knobControl(field: RegisterField): KnobControl {
  const validate = validateRegisterField(field);
  if (field.type === "number" || field.type === "integer") {
    return {
      type: "number",
      step: field.type === "integer" ? "1" : "any",
      validate: validate as (raw: string) => Validated<number>,
    };
  }
  if (field.type === "enum") {
    return {
      type: "select",
      options: (field.values ?? []).map((value) => ({ value, label: value })),
    };
  }
  return { type: "text", validate: validate as (raw: string) => Validated<string> };
}

/** A stored knob value as a number, or null when it is not one. */
function numberOf(value: JsonValue | undefined): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * What the eye reads beside a cadence field: the figure the number hides. A
 * read interval in minutes hides how many reads a day; a history window in
 * days hides how many weeks; the freshness bar has to fit inside the window,
 * so it gets the meter of itself against it.
 */
function collectionVisual(knob: KnobValueSetting, windowDays: number | null) {
  const n = numberOf(knob.value);
  if (n === null || n <= 0) return undefined;

  if (knob.key === "panel-refresh-window") {
    const weeks = Math.round((n / 7) * 10) / 10;
    // Two label/value rows: how much history a pass asks for, and what a
    // pass costs — a refresh pass makes zero provider calls.
    return (
      <dl className="m-0 flex flex-col gap-1 text-xs" data-collection-scale="panel-refresh-window">
        <div className="flex items-baseline justify-between gap-2">
          <dt className="text-muted-foreground">Each refresh reads</dt>
          <dd className="m-0 shrink-0 tabular-nums text-foreground">
            {weeks} {weeks === 1 ? "week" : "weeks"}
          </dd>
        </div>
        <div className="flex items-baseline justify-between gap-2">
          <dt className="text-muted-foreground">Cost per refresh</dt>
          <dd className="m-0 shrink-0 tabular-nums text-foreground" data-collection-cost>
            {formatUsd(0, { cents: true })}
          </dd>
        </div>
      </dl>
    );
  }

  if (knob.key === "panel-freshness-bar" && windowDays !== null) {
    // The one invariant here, the bar must fit inside the window, as a meter
    // and a ✓/✕ chip.
    const fits = n <= windowDays;
    return (
      <div data-collection-scale="panel-freshness-bar">
        <div className="flex items-baseline justify-between gap-2 text-xs">
          <span className="text-muted-foreground">Of the history read</span>
          <span className="shrink-0 tabular-nums text-foreground">
            {n} of {windowDays} d
          </span>
        </div>
        <Meter
          className="mt-1.5"
          value={n}
          max={windowDays}
          ariaLabel="Days until stale as a share of the history each refresh reads"
        />
        <StateChip
          className="mt-1.5"
          tone={fits ? "affirmative" : "critical"}
          label={fits ? "Within the history" : "Longer than the history"}
          glyph={fits ? <Check className="size-3" /> : <X className="size-3" />}
          subject={`field:portfolio:${knob.key}`}
        />
      </div>
    );
  }

  return undefined;
}

// --- 5. Ownership -----------------------------------------------------------
/**
 * Who owns what: the table over `config/entities.json`. Membership is edited
 * on the asset page, because a list typed into two rows here could claim one
 * asset twice. Removing an entity leaves its assets unowned.
 */
function EntitiesSection({ settings }: { settings: SettingsPayload }) {
  const { entities } = settings;
  const { data: matrix } = useIntegrations();
  const { writable } = useConfigWritable();
  const products = new Map(matrix?.assets.map((asset) => [asset.id, asset]));

  return (
    <>
      <SettingsPanel title="Legal entities" aside={writable ? undefined : <PanelLock data-collection-locked />}>
        <CollectionEditor
          statesReadOnly={false}
          register="entities"
          rows={entities.rows as unknown as JsonValue[]}
          // The asset list is read below and changed on the asset's own page.
          columns={["slug", "name", "form", "jurisdiction"]}
          addFields={["slug", "name", "form", "jurisdiction"]}
          headed={false}
          slug="declare-an-entity"
          commit="auto"
        />
      </SettingsPanel>
      <EntityOwnership rows={entities.rows} products={products} />
    </>
  );
}

/**
 * The map: one line per entity, plus the assets nobody has claimed. It is a
 * read of the same field the asset pages write; every asset here links to the
 * Identity card that owns the change. The unowned line renders only when the
 * matrix has answered, because an empty asset list means "nothing said", not
 * "every asset is owned".
 */
function EntityOwnership({
  rows,
  products,
}: {
  rows: EntityRow[];
  products: ReadonlyMap<string, IntegrationAssetRef>;
}) {
  const unowned = [...products.keys()].filter((id) => !products.get(id)?.isOs && entityOfAsset(rows, id) === null);
  if (rows.length === 0 && unowned.length === 0) return null;
  return (
    <SettingsPanel title="Products by owner" data-entity-ownership={rows.length}>
      <div className="flex flex-col gap-2">
        {rows.map((row) => {
          const owned = entityAssets(row).filter((id) => !products.get(id)?.isOs);
          return (
            <div key={row.slug} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
              <span className="font-medium text-foreground">{row.name}</span>
              {owned.length === 0 ? (
                <span className="text-muted-foreground">has no products yet</span>
              ) : (
                <AssetLinks ids={owned} products={products} />
              )}
            </div>
          );
        })}
        {/* Unowned is the one line that needs the operator, so it wears the
            caution chip; every asset in it is the link to where it is assigned.
            Removing an entity moves its assets here at once — the map shows the
            consequence instead of a footnote warning about it. */}
        {unowned.length > 0 ? (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs" data-entity-unowned={unowned.length}>
            <StateChip tone="caution" label="No owner" subject="entity:unowned" />
            <AssetLinks ids={unowned} products={products} />
          </div>
        ) : null}
      </div>
    </SettingsPanel>
  );
}

/** The assets on one line, each a link to the Identity card that changes it. */
function AssetLinks({ ids, products }: { ids: string[]; products: ReadonlyMap<string, IntegrationAssetRef> }) {
  const iconsOf = useSiteIcons();
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
      {ids.map((id) => (
        <Link
          key={id}
          to={`/assets/${encodeURIComponent(id)}/settings`}
          className="inline-flex items-center gap-1 text-foreground underline-offset-2 hover:underline"
        >
          <PropertyFavicon domain={id} icons={iconsOf(id)} displayName={products.get(id)?.displayName || id} />
          <span className="wrap-anywhere">{products.get(id)?.displayName || id}</span>
        </Link>
      ))}
    </span>
  );
}

// --- 6. Task projects -----------------------------------------------------------
/**
 * The map from an asset to its Ntasks project, which shares its prefix. A row
 * is a mapping, not a project: making the project is a step in Ntasks.
 */
/** A path or command the row cannot shorten: it wraps within this width rather than squeezing the row's label. */
const LONG_VALUE = "block max-w-md";

/** Who can reach the Tower at the address it listens on. */
function towerReach(address: string): string {
  if (address === "127.0.0.1") return "This machine only.";
  if (address === "0.0.0.0") return "Every device on your network.";
  return `Devices that reach ${address}.`;
}

/** Whether a newer version is published, and the command that moves to it. */
function UpdateValue({ facts }: { facts: InstallationFacts }) {
  const state = updateState(facts);
  if (state === "available") {
    return (
      <span className="flex flex-col items-end gap-1.5">
        <StateChip tone="caution" label="Newer version published" subject="installation:update" />
        <span className={LONG_VALUE}><CopyCommand command={installationCommand(facts, "update")} mark={{ "data-installation-command": "update" }} /></span>
      </span>
    );
  }
  if (state === "current") return <StateChip tone="connected" label="Current" subject="installation:update" />;
  return <StateChip tone="na" label={state === "live" ? "Live source" : "Unknown"} subject="installation:update" />;
}

/**
 * Where this installation lives and what it runs, as its host sees it. It is
 * read-only: installation.env and the commands change it, and every row a
 * command changes says which.
 */
function InstallationSection() {
  const { data: facts, isError, error, isFetching, refetch } = useInstallation();
  const { data: wall } = useWall();
  const nowMs = useNow(60_000);
  if (!facts) {
    return isError ? (
      <ReadFailed title="Couldn't read the installation" subject="read:installation" error={error} retrying={isFetching} onRetry={() => void refetch()} />
    ) : (
      <PageSkeleton subject="read:installation" shape="form" />
    );
  }
  const backup = backupStatus(wall?.system.scheduledLanes ?? [], nowMs, wall?.system.backupSchedule, wall?.system.backupLastGoodAt, wall?.system.backupLastGoodFailure);
  const backupFailed = backup.state === "missed" || backup.state === "failing";
  const update = updateState(facts);
  return (
    <>
      <SettingsPanel title="Where it runs">
        <KnobRow
          className={PANEL_ROW}
          label="Folder"
          value={<span className={LONG_VALUE}>{facts.folder ? <OwnerChip path={facts.folder} /> : <CopyCommand command={installationCommand(facts, "apply")} mark={{ "data-installation-command": "apply" }} />}</span>}
          explain={facts.folder ? "Holds installation.env and everything this installation keeps." : "Apply the current settings to show the folder and ports here."}
        />
        {facts.tower ? (
          <KnobRow className={PANEL_ROW} label="Tower" value={<span className="font-mono text-sm tabular-nums">{facts.tower.address}:{facts.tower.port}</span>} explain={towerReach(facts.tower.address)} />
        ) : null}
        {facts.postgresPort !== null ? (
          <KnobRow
            className={PANEL_ROW}
            label="Databases"
            value={<span className="text-sm tabular-nums">Postgres {facts.postgresPort}</span>}
            explain="Open to tools on this machine."
          />
        ) : null}
      </SettingsPanel>
      <SettingsPanel title="Version">
        <KnobRow
          className={PANEL_ROW}
          label="Installed revision"
          value={facts.commit ? <code className="font-mono text-xs">{facts.commit.slice(0, 12)}</code> : <span className="text-sm text-muted-foreground">Unknown</span>}
          explain={facts.live ? "Live source from a checkout; git updates it." : undefined}
        />
        <KnobRow
          className={PANEL_ROW}
          label="Updates"
          value={<UpdateValue facts={facts} />}
          explain={update === "available" && !facts.launcher ? "Pull main in the checkout first." : update === "unknown" ? "The image registry did not say." : undefined}
        />
      </SettingsPanel>
      <SettingsPanel title="Upkeep">
        <KnobRow
          className={PANEL_ROW}
          label="Last good backup"
          value={
            <span className="flex items-center gap-2">
              {backupFailed ? <StateChip tone={backup.state === "failing" ? "critical" : "caution"} label={backup.failedAfterSaving ? backupMark(backup) : backup.state === "missed" ? "Missed" : "Failed"} subject="installation:backup" /> : null}
              {backup.state === "off" ? <span className="text-sm text-muted-foreground">Off</span> : <span className="text-sm text-muted-foreground">{lastGoodCopy(backup, nowMs)}</span>}
            </span>
          }
        />
        <KnobRow
          className={PANEL_ROW}
          label="Commands"
          value={<span className={LONG_VALUE}><CopyCommand command={installationCommand(facts, "status")} mark={{ "data-installation-command": "status" }} /></span>}
          explain="Status, logs, apply and update run in a terminal on this machine."
        />
      </SettingsPanel>
    </>
  );
}

/** A project's site by its on-screen name, beside the Site cell that edits its id. */
function ProjectSite({ id, name }: { id: string; name: string | undefined }) {
  const iconsOf = useSiteIcons();
  return (
    <span className="flex items-center gap-1.5" data-task-project-site={id}>
      <PropertyFavicon domain={id} icons={iconsOf(id)} displayName={name ?? id} />
      {name === undefined ? null : <span className="max-w-40 wrap-anywhere text-sm font-medium text-foreground">{name}</span>}
    </span>
  );
}

/** The embedded board owns its own projects. It has no external task database. */
function BoardProjects() {
  const query = useTaskService();
  const projects = query.data?.projects;
  return <SettingsPanel title="Project prefixes" aside={<Button asChild variant="outline" size="sm"><Link to="/tasks">Open tasks</Link></Button>}>
    {query.isError || !query.isPending && !projects ? <ReadFailed title="Couldn't load task projects" subject="read:task-service"
      error={query.error} retrying={query.isFetching} onRetry={() => void query.refetch()} />
      : !projects ? <p role="status" className="text-sm text-muted-foreground">Loading projects…</p>
      : projects.length === 0 ? <p className="text-sm text-muted-foreground">No projects on this board.</p>
      : <ul className="divide-y divide-border">
        {projects.map(({ asset, project, prefix }) => <li key={asset} className="flex flex-wrap items-center justify-between gap-3 py-3">
          <ProjectSite id={asset} name={project?.displayName ?? asset} />
          <span className="rounded-tag bg-muted px-2 py-1 text-xs text-secondary-foreground">
            <span className="sr-only">Task prefix </span>{prefix}
          </span>
        </li>)}
      </ul>}
  </SettingsPanel>;
}

function TaskHubSection({ settings }: { settings: SettingsPayload }) {
  const { taskHub } = settings;
  const { data: matrix } = useIntegrations();
  const { writable } = useConfigWritable();

  // Every asset the OS knows, minus the ones already mapped. An empty list is
  // "the matrix has not answered", and offers no picker rather than an empty one
  // — the same distinction the budget meter makes about unread spend.
  const mapped = new Set(taskHub.spokes.map((spoke) => spoke.asset));
  const known = (matrix?.assets ?? []).map((asset) => asset.id);
  const unclaimed = known.filter((id) => !mapped.has(id));
  const siteNames = new Map((matrix?.assets ?? []).map((asset) => [asset.id, asset.displayName]));

  // While tasks live in Ntasks, each row shows its Ntasks project.
  const { data: service } = useTaskService();
  const inNtasks = service?.connected === true;

  return (
    <>
      <SettingsPanel title="Connection">
        {/* At the panel's row size, as every other row on the page. */}
        <div className="flex flex-col gap-2 text-sm">
          {!taskHub.local ? null : <NtasksConnection />}
          <TaskSourceSection />
          {service?.connected === null && service.reason
            ? <p role="alert" className="m-0 text-sm text-error" data-task-service-reason>{service.reason}</p> : null}
        </div>
      </SettingsPanel>
      <SettingsPanel
        title="Projects"
        // A deployed view cannot reach the machine the projects live on: the
        // panel says so as a chip, and the rows are a plain list rather than an
        // editor that would refuse every save.
        aside={
          !taskHub.local ? (
            <StateChip tone="na" label="Read-only here" glyph={<Lock className="size-3" />} subject="tasks:projects" />
          ) : writable ? undefined : <PanelLock data-collection-locked />
        }
      >
        {!taskHub.local ? (
          <div data-task-projects-read-only>
            {taskHub.spokes.length === 0 ? <p className="text-sm text-muted-foreground">No task projects configured.</p> : taskHub.spokes.map((spoke) => {
              const name = siteNames.get(spoke.asset);
              return (
                <KnobRow key={spoke.asset} className={PANEL_ROW} label={name ?? spoke.asset} value={spoke.prefix}
                  explain={name === undefined ? `Task database: ${spoke.database}` : `${spoke.asset} · Task database: ${spoke.database}`} />
              );
            })}
          </div>
        ) : (
          <CollectionEditor
            statesReadOnly={false}
            register="task-hub-spokes"
            columns={["asset", "prefix", "database"]}
            addFields={["asset", "prefix", "database"]}
            rows={taskHub.spokes as unknown as JsonValue[]}
            headed={false}
            emptyHint="Tasks board empty"
            slug="map-a-project"
            fieldOptions={known.length === 0 ? undefined : { asset: unclaimed }}
            rowGlyph={(row) => <ProjectSite id={row.key} name={siteNames.get(row.key)} />}
            derived={inNtasks ? [ntasksProjectColumn(service)] : undefined}
            commit="auto"
          />
        )}
      </SettingsPanel>
    </>
  );
}

export default SettingsRoute;
import { UnknownPriceCount } from "@/components/UnknownPriceCount";
import { DataBudgetRows } from "@/components/DataBudgetRows";
import type { DataSpendSummary } from "@shared/integrations";
