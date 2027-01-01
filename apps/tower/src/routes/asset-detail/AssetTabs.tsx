import { useState } from "react";
import { ChevronDown, UserRoundCheck } from "lucide-react";
import { NavLink, useLocation } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { type AssetDetailCore, RESTORE_HASH } from "@shared/asset-detail-views";
import { sourceReadings, sourcesSummary } from "@shared/connection-status";
import { countOpenChecks, openCheckTiming, overdueChecksText } from "@shared/watch-windows";
import { SeverityDot } from "@/components/SeverityDot";
import { isTabActive, Tabs, type TabSpec } from "@/components/Tabs";
import { useConnections } from "@/hooks/useConnections";
import { useWork } from "@/hooks/useWork";
import { hasJourneys, hasSearch } from "./optional-sections";
import { DEFAULT_RANGE, rangeFromParam } from "./useRange";

// --- the tabs --------------------------------------------------------------
/** The asset tabs, in the operator's reading order: what state is this asset
 * in, which way the numbers went, which term, whether it is up, fast and
 * error-free, what is wrong, what is being done, what has happened, where the
 * numbers come from, how it is set up. `overview` is the index tab: it has no segment of its own, so
 * `/assets/:id` is the Overview. */
const SECTIONS = [
  { title: "Performance", keys: ["overview", "growth", "journeys", "financials", "search"] },
  { title: "Operations", keys: ["health", "alerts", "tasks", "activity", "bot-detector"] },
  { title: "Setup", keys: ["sources", "settings"] },
] as const;

export const ASSET_TABS = SECTIONS.flatMap(section => [...section.keys]);

export type AssetTab = (typeof ASSET_TABS)[number];

const TAB_LABEL: Record<AssetTab, string> = {
  overview: "Overview",
  growth: "Growth",
  journeys: "Journeys",
  financials: "Money",
  search: "Search",
  "bot-detector": "Bot Detector",
  health: "Health",
  alerts: "Alerts",
  tasks: "Tasks",
  activity: "Results",
  sources: "Data sources",
  settings: "Settings",
};

export const TAB_IDS = "asset-tab";

export const TAB_PANEL_ID = "asset-tab-panel";

/** The URL of one tab on one asset. Overview is the bare asset URL. */
export function tabPath(assetId: string, tab: AssetTab, search = ""): string {
  const base = `/assets/${encodeURIComponent(assetId)}`;
  const path = tab === "overview" ? base : `${base}/${tab}`;
  const days = rangeFromParam(new URLSearchParams(search).get("range"));
  // Only the shared time window travels. Task filters and form state belong
  // to the tab that owns them, not to the next destination.
  return days === DEFAULT_RANGE ? path : `${path}?range=${days}`;
}

export function useAssetTabPath() {
  const { search } = useLocation();
  return (assetId: string, tab: AssetTab) => tabPath(assetId, tab, search);
}

/** A URL segment the router handed us → a tab. Anything unrecognized reads as
 * Overview: a mistyped tab is still an asset the operator asked for. */
export function tabFromParam(param: string | undefined): AssetTab {
  return (ASSET_TABS as readonly string[]).includes(param ?? "")
    ? (param as AssetTab)
    : "overview";
}

/**
 * Where a deep link lands: the hash→tab map. A section only exists while its
 * tab is mounted, so a hash selects the tab first (a `replace` navigation, so
 * Back still leaves the page) and the scroll happens once that panel has
 * rendered. A hash that is not in here is left alone.
 */
export const HASH_TAB: Record<string, AssetTab> = {
  "#setup": "overview",
  "#insights": "overview",
  "#query-visibility": "overview",
  "#page-decisions": "overview",
  "#growth-evidence": "growth",
  "#performance": "growth",
  "#sessions": "growth",
  "#search-performance": "growth",
  "#panel-scoreboard": "growth",
  "#product-use": "growth",
  "#journeys": "journeys",
  // Anchors linked from a task page's "where this came from" and from saved
  // bookmarks keep resolving whichever tab their section is on now; a hash
  // that stopped working would be a broken link on every task ever filed from
  // one.
  "#search-evidence": "search",
  "#serp-panel": "search",
  "#search-moves": "search",
  "#search-context": "search",
  // The panel's register editors are on Settings, so the hash follows them.
  "#tracked-panels": "settings",
  // The nightly report's address and its No report switch, where the setup
  // checklist's optional "Nightly report" step lands.
  "#data-collection": "settings",
  "#alerts": "alerts",
  "#alert-history": "alerts",
  "#tasks": "tasks",
  "#timeline": "activity",
  "#mediavine": "financials",
  "#pnl": "financials",
  "#ledger": "financials",
  "#details": "sources",
  "#integrations": "sources",
  "#configuration": "settings",
  // An archived site's Restore card: where Add a site's "Already added" lands
  // when the site holding the domain is archived.
  [RESTORE_HASH]: "settings",
};

/** Saved anchors whose evidence now has a different section name. */
export const HASH_ANCHOR: Readonly<Record<string, string>> = {
  "#details": "integrations",
  "#query-visibility": "search-movers",
  "#page-decisions": "search-movers",
};

// --- the tab bar -----------------------------------------------------------
/**
 * The asset page's tabs, each carrying its own state: Alerts how many are
 * open and how bad the worst one is, Tasks how many are open here and whether
 * any is waiting on the operator, Activity how many outcome checks are still
 * running, Sources how much of the evidence is working. A tab with nothing to
 * say carries nothing. The Tasks count comes from the task-hub snapshot
 * (`useWork`), not from the asset payload: tasks are coordination state and
 * never enter the pulse envelope. An asset with no spoke in
 * `config/beads.json` carries no count at all, because unknown is not zero.
 */
export function AssetTabs({
  data,
  assetId,
  nowMs,
  onPrefetch,
}: {
  data: AssetDetailCore;
  assetId: string;
  nowMs: number;
  /** Fetch a tab's code before it is opened: the page hands this in, since
   * the tab code is the page's to load, not the bar's. */
  onPrefetch?: (tab: AssetTab) => void;
}) {
  const pathFor = useAssetTabPath();
  const { pathname } = useLocation();
  const { data: work } = useWork();
  const { credentials, items } = useConnections();
  const [open, setOpen] = useState(false);
  const openAlerts = data.flags.open.length;
  const openWatches = data.watches.open.length;
  const worst = data.asset.worstOpenSeverity;
  // `?? []` rather than a bare index: a snapshot that has never been filed, or
  // one written by a poller a generation behind, must leave the tab quiet rather
  // than crash the page around it.
  const spoke = (work?.projects ?? []).find((project) => project.asset === data.asset.id) ?? null;
  const openTasks = spoke?.ok ? spoke.counts.open : null;
  const waitingOnYou = spoke?.ok ? (spoke.counts.waiting ?? 0) : 0;

  function tabFor(key: AssetTab): TabSpec {
    const base: TabSpec = {
      key,
      to: pathFor(assetId, key),
      label: TAB_LABEL[key],
      end: key === "overview",
      onIntent: onPrefetch ? () => onPrefetch(key) : undefined,
    };
    if (key === "alerts" && openAlerts > 0) {
      return {
        ...base,
        count: openAlerts,
        glyph: <SeverityDot severity={worst} size="sm" />,
        title: `${openAlerts} open alert${openAlerts === 1 ? "" : "s"} on this product`,
      };
    }
    if (key === "tasks" && openTasks !== null && (openTasks > 0 || waitingOnYou > 0)) {
      return {
        ...base,
        count: openTasks,
        // The inbox glyph the board and Home already use for the same fact, in
        // the same warn register: the operator being the blocker is a call for
        // attention, not a failure. Shown only when something IS waiting, so a
        // queue nobody is blocked on stays a plain number.
        glyph:
          waitingOnYou > 0 ? (
            <UserRoundCheck className="size-3.5 shrink-0 text-warn" aria-hidden />
          ) : undefined,
        title:
          waitingOnYou > 0
            ? `${openTasks} open task${openTasks === 1 ? "" : "s"} — ${waitingOnYou} for you to decide`
            : `${openTasks} open task${openTasks === 1 ? "" : "s"} in this product's project`,
      };
    }
    if (key === "activity" && openWatches > 0) {
      const counts = countOpenChecks(data.watches.open.map((watch) => openCheckTiming(watch, nowMs)));
      const overdue = counts.overdue > 0 ? overdueChecksText(counts) : null;
      return {
        ...base,
        count: openWatches,
        glyph: overdue ? <SeverityDot severity="warn" size="sm" title={overdue} /> : undefined,
        title: `${openWatches} open outcome ${openWatches === 1 ? "check" : "checks"}${overdue ? ` — ${overdue}` : ""}`,
      };
    }
    if (key === "sources") {
      // The pip is the worst source status the tab's own rows show: a failing
      // source red, an overdue one amber.
      const summary = sourcesSummary(sourceReadings(data.asset.id, data.integrations.sources, { credentials, items }, nowMs));
      return {
        ...base,
        glyph: summary.attention ? <SeverityDot severity={summary.attention} size="sm" /> : undefined,
        title: summary.tally || undefined,
      };
    }
    return base;
  }

  // A section with nothing to show for this product is left out until its
  // address opens it: a deep link must still have a selected tab labelling the
  // panel.
  const empty = new Set<string>([...(hasJourneys(data) ? [] : ["journeys"]), ...(hasSearch(data) ? [] : ["search"]),
    // The system itself has no visitors.
    ...(data.asset.isOs ? ["bot-detector"] : [])]);
  const groups = SECTIONS.map(({ title, keys }) => ({
    title,
    tabs: keys.map(tabFor).filter(tab => !empty.has(tab.key) || isTabActive(pathname, tab.to, tab.end)),
  }));
  const all = groups.flatMap(group => group.tabs);
  const selected = all.find(tab => isTabActive(pathname, tab.to, tab.end));
  const daily = ["overview", "growth", "financials", "tasks", "activity", "bot-detector"];
  const visible = all.filter(tab => daily.includes(tab.key) || tab === selected ||
    (tab.key === "alerts" && openAlerts > 0) || (tab.key === "sources" && tab.glyph) ||
    (["journeys", "search"].includes(selected?.key ?? "") && ["journeys", "search"].includes(tab.key)));
  return (
    <div className="flex items-center gap-2">
      <Tabs
        className="min-w-0 flex-1 [&_[role=tablist]]:gap-1 [&_[role=tab]]:min-h-11 [&_[role=tab]]:px-3"
        label="Product sections"
        tabs={visible}
        idBase={TAB_IDS}
        panelId={TAB_PANEL_ID}
      />
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button variant="ghost" aria-label="All sections" className="min-h-11 bg-muted text-sm">
            <span>All<span className="max-sm:sr-only"> sections</span></span> <ChevronDown aria-hidden />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" aria-label="All product sections" className="w-[min(25rem,calc(100vw-1rem))] space-y-2 p-2">
          {groups.map(group => <div key={group.title}>
            <h2 className="px-2 py-1 text-xs font-semibold text-muted-foreground">{group.title}</h2>
            <div className="grid grid-cols-2 gap-x-1">
              {group.tabs.map(tab => (
                <NavLink key={tab.key} to={tab.to} end={tab.end} title={tab.title}
                  onPointerEnter={tab.onIntent} onFocus={tab.onIntent}
                  onClick={() => setOpen(false)}
                  className="flex min-h-11 items-center gap-1.5 rounded-control px-2 text-sm font-medium outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-[current=page]:bg-accent-soft aria-[current=page]:text-accent-text">
                  {tab.label}
                  {tab.glyph}
                  {tab.count !== undefined && <span className="text-xs tabular-nums">{tab.count}</span>}
                </NavLink>
              ))}
            </div>
          </div>)}
        </PopoverContent>
      </Popover>
    </div>
  );
}
