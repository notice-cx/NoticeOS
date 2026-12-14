import { Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { viewCovers, type AssetDetailResponse } from "@shared/asset-detail-views";
import type { WatchSeed } from "@shared/watch-windows";
import { ReadFailed } from "@/components/ReadFailed";
import { PageSkeleton } from "@/components/Skeleton";
import { RouteLoading } from "@/components/RouteLoading";
import { StatusBanner } from "@/components/surface/StatusBanner";
import { TabPanel } from "@/components/Tabs";
import { RecommendationEvidenceProvider } from "@/components/AnalysisEvidence";
import { useAssetDetail, usePrefetchAssetDetail } from "@/hooks/useAssetDetail";
import { useNow } from "@/hooks/useNow";
import { useTaskService } from "@/hooks/useTaskService";
import { useBrowserRuntime } from "@/lib/browser-context";
import { mappedTaskProject, ProductTaskProject } from "@/lib/product-task-links";
import { ApiError } from "@/lib/api";
import { Header } from "@/routes/asset-detail/AssetHeader";
import {
  ASSET_TABS,
  AssetTabs,
  HASH_TAB,
  HASH_ANCHOR,
  TAB_IDS,
  TAB_PANEL_ID,
  tabFromParam,
  tabPath,
  type AssetTab,
} from "@/routes/asset-detail/AssetTabs";
// Each tab's code arrives when the tab is opened; these are the lazy
// stand-ins, not the tab modules. See `asset-detail/lazy-tabs.ts`.
import {
  ActivityTab,
  AlertsTab,
  AssetSettingsPanel,
  CodebaseTab,
  FinancialsTab,
  GrowthTab,
  JourneysTab,
  HealthTab,
  OverviewTab,
  SearchTab,
  SourcesTab,
  TasksTab,
  preloadAssetTab,
} from "@/routes/asset-detail/lazy-tabs";
import { NotFound } from "@/routes/asset-detail/RouteStates";

// The tab identity — which tabs exist, where each one lives in the URL, and
// which hash selects which — is `asset-detail/AssetTabs.tsx`'s, and re-exported
// here because this module is the page's public name: App.tsx routes at it and
// the route tests address tabs through it.
export { ASSET_TABS, type AssetTab };


export function AssetDetailRoute() {
  const { id = "", tab: tabParam } = useParams();
  const now = useNow();
  const { hash, search, key: locationKey } = useLocation();
  const navigate = useNavigate();
  const tab = tabFromParam(tabParam);
  // Deep links land here with a hash: a matrix cell click as #integrations, an
  // alert's change chip as #timeline. The section only exists while its tab is
  // mounted, so select the tab first (replace: the hash's tab is not a step in
  // the operator's history).
  const hashTab = HASH_TAB[hash] ?? null;
  // The tab this page is about to show. A hash that names a tab is where the
  // page is going, not the segment it is leaving.
  const showing = hashTab ?? tab;
  // One read per tab: the poll asks for the view of the tab on screen, and a
  // pointer resting on another tab starts that tab's read.
  const { data, isFetching, error, refetch } = useAssetDetail(id, showing);
  const prefetchView = usePrefetchAssetDetail(id);
  const hosted = useBrowserRuntime().owner.mode === "hosted";
  const { data: service } = useTaskService(hosted && !!data);
  const project = hosted && data ? mappedTaskProject(service, data.asset.id)?.logicalKey : undefined;

  // A check some other section asked to open. It lives at the route, the one
  // component across every tab, so the seed survives the switch to Activity.
  const [watchSeed, setWatchSeed] = useState<WatchSeed | null>(null);

  /** A query row lives on Search and a finding on Overview; the composer lives
   * in the Timeline section on Activity. Switch tabs FIRST, then hand over the
   * seed — otherwise the click opens a form on a panel nobody is looking at. */
  function openWatch(seed: WatchSeed) {
    if (tab !== "activity") navigate(tabPath(id, "activity", search));
    setWatchSeed(seed);
  }

  const notFound = error instanceof ApiError && error.status === 404;
  // A failed poll can leave a previous read on screen.
  const lastGood = Boolean(error) && Boolean(data);

  useEffect(() => {
    if (hashTab === null || hashTab === tab) return;
    navigate(`${tabPath(id, hashTab, search)}${hash}`, { replace: true });
  }, [hashTab, tab, id, hash, search, navigate]);

  // `Tabs` matches on the path, so `/assets/:id/nonsense` would show Overview
  // with no tab selected: canonicalise the URL (keeping query and hash) with
  // `replace`. A mapped hash outranks this while it still has a tab to select.
  const canonical =
    tabParam !== undefined &&
    tabParam !== tab &&
    (hashTab === null || hashTab === tab);
  useEffect(() => {
    if (!canonical) return;
    navigate(`${tabPath(id, tab)}${search}${hash}`, { replace: true });
  }, [canonical, hash, id, navigate, search, tab]);

  // Start fetching the code of the tab this page is about to show while the
  // asset's report is still on its way. Until the redirect above has moved the
  // URL to a hash's tab, the panel holds its neutral frame rather than
  // downloading a tab nobody asked to see.
  const leaving = showing !== tab;
  useEffect(() => {
    void preloadAssetTab(showing);
  }, [showing]);

  return (
    <div className="asset-detail-root mx-auto flex w-full max-w-[1600px] flex-col gap-4 p-4 md:p-6">
      {notFound ? (
        <NotFound id={id} />
      ) : !data ? (
        error ? (
          <ReadFailed title="Couldn't load this asset" subject="read:site" detail={<span className="font-mono">{id}</span>} error={error} retrying={isFetching} onRetry={() => void refetch()} />
        ) : (
          <PageSkeleton subject="read:site" shape="board" />
        )
      ) : (
        <ProductTaskProject.Provider value={project}>
          <Header
            asset={data.asset}
            integrations={data.integrations}
            pulseReceivedAt={data.freshness.pulseReceivedAt}
            nowMs={now}
            lastGood={lastGood}
            rangeLabel={tab === "financials" ? "Revenue period" : tab === 'codebase' ? 'Chart period' : "Traffic period"}
            showRange={tab === "overview" || tab === "growth" || tab === "financials" || tab === 'codebase'}
            showSources={tab !== "sources"}
          />
          <AssetTabs
            data={data}
            assetId={id}
            nowMs={now}
            onPrefetch={(key) => {
              void preloadAssetTab(key);
              prefetchView(key);
            }}
          />
          <TabPanel id={TAB_PANEL_ID} idBase={TAB_IDS} activeKey={tab}>
            {tab === "sources" && !leaving && lastGood && viewCovers(data, "sources") ? (
              <StatusBanner
                className="mb-3"
                severity="warn"
                subject="read:sources"
                lead="Couldn't refresh data sources"
                action={isFetching ? undefined : { label: "Try again", onClick: () => void refetch() }}
              >
                Showing the last successful read.
              </StatusBanner>
            ) : null}
            {/* One boundary for every tab, and never keyed by tab: switching
                tabs is a router transition, and React keeps an already-drawn
                boundary on screen through one, so the tab being left stays
                until the next tab's code is here. */}
            <Suspense fallback={<RouteLoading surface="panel" />}>
              {leaving ? (
                <RouteLoading surface="panel" />
              ) : (
                tabContent(tab, data, {
                  nowMs: now,
                  onWatch: openWatch,
                  watchSeed,
                  onSeedDone: () => setWatchSeed(null),
                }) ??
                // The read on screen was cut for another tab and does not carry
                // this one's sections: the header and tab bar keep their facts
                // while this tab's own read arrives, or say it failed.
                (error ? (
                  <ReadFailed title="Couldn't load this asset" subject="read:site" detail={<span className="font-mono">{id}</span>} error={error} retrying={isFetching} onRetry={() => void refetch()} />
                ) : (
                  <RouteLoading surface="panel" />
                ))
              )}
              <ScrollToSection key={locationKey} data={data} hash={hash} landed={hashTab !== null && hashTab === tab} />
            </Suspense>
          </TabPanel>
        </ProductTaskProject.Provider>
      )}
    </div>
  );
}

/**
 * …then bring a deep link's section into view, once its tab has drawn it. SPA
 * navigation doesn't auto-scroll to a hash. It rides inside the tab panel's
 * `<Suspense>`, beside the tab: React commits a boundary's children together,
 * so this effect runs only once the tab's code has arrived and the section
 * exists. As a plain effect on the page it would run before a lazily fetched
 * tab had drawn anything, find no section, and never look again.
 */
function ScrollToSection({
  data,
  hash,
  landed,
}: {
  data: AssetDetailResponse;
  hash: string;
  /** The hash names a section on the tab now showing. */
  landed: boolean;
}) {
  const interrupted = useRef(false);
  useEffect(() => {
    if (!landed || interrupted.current) return;
    const target = document.getElementById(HASH_ANCHOR[hash] ?? hash.slice(1));
    if (!target) return;
    let frame: number;
    const align = () => {
      if (interrupted.current) return;
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        if (target.isConnected) target.scrollIntoView({ behavior: "instant", block: "start" });
      });
    };
    // A late read can expand a section above the anchor. Keep the landing
    // aligned until the person interacts, then leave their position alone.
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(align);
    const panel = target.closest('[role="tabpanel"]');
    if (panel) observer?.observe(panel);
    const events = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    const stop = () => {
      interrupted.current = true;
      cleanUp();
    };
    const cleanUp = () => {
      observer?.disconnect();
      window.cancelAnimationFrame(frame);
      for (const event of events) window.removeEventListener(event, stop, true);
    };
    for (const event of events) window.addEventListener(event, stop, { passive: true, capture: true });
    align();
    return cleanUp;
  }, [data, hash, landed]);
  return null;
}

interface TabHandlers {
  nowMs: number;
  onWatch: (seed: WatchSeed) => void;
  watchSeed: WatchSeed | null;
  onSeedDone: () => void;
}

/**
 * The tab, drawn from a read that carries its sections, or null when the read
 * on screen does not. Each branch asks `viewCovers` for its own tab, so every
 * tab is typed on exactly the read it may use. The recommendation-evidence
 * provider sits inside the panel's one `<Suspense>`, so the boundary above
 * stays the same element whichever tab is open.
 */
function tabContent(tab: AssetTab, data: AssetDetailResponse, handlers: TabHandlers): ReactNode | null {
  const { nowMs, onWatch, watchSeed, onSeedDone } = handlers;
  switch (tab) {
    case "overview":
      return viewCovers(data, "overview") ? (
        <RecommendationEvidenceProvider data={data} nowMs={nowMs}>
          <OverviewTab data={data} nowMs={nowMs} onWatch={onWatch} />
        </RecommendationEvidenceProvider>
      ) : null;
    case "growth":
      return viewCovers(data, "growth") ? (
        <RecommendationEvidenceProvider data={data} nowMs={nowMs}>
          <GrowthTab data={data} nowMs={nowMs} onWatch={onWatch} />
        </RecommendationEvidenceProvider>
      ) : null;
    case "financials":
      return viewCovers(data, "financials") ? <FinancialsTab data={data} nowMs={nowMs} /> : null;
    case "journeys":
      return viewCovers(data, "journeys") ? <JourneysTab data={data} /> : null;
    case "search":
      return viewCovers(data, "search") ? (
        <RecommendationEvidenceProvider data={data} nowMs={nowMs}>
          <SearchTab data={data} nowMs={nowMs} onWatch={onWatch} />
        </RecommendationEvidenceProvider>
      ) : null;
    case "codebase":
      return viewCovers(data, "codebase") ? <CodebaseTab data={data} nowMs={nowMs} /> : null;
    case "health":
      return viewCovers(data, "health") ? <HealthTab data={data} nowMs={nowMs} /> : null;
    case "alerts":
      return viewCovers(data, "alerts") ? <AlertsTab data={data} nowMs={nowMs} /> : null;
    case "tasks":
      return viewCovers(data, "tasks") ? <TasksTab data={data} /> : null;
    case "activity":
      return viewCovers(data, "activity") ? (
        <ActivityTab data={data} nowMs={nowMs} seed={watchSeed} onSeedDone={onSeedDone} />
      ) : null;
    case "sources":
      return viewCovers(data, "sources") ? <SourcesTab data={data} nowMs={nowMs} /> : null;
    case "settings":
      return viewCovers(data, "settings") ? (
        <AssetSettingsPanel data={data} nowMs={nowMs} />
      ) : null;
  }
}

export default AssetDetailRoute;
