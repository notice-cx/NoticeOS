import { buildAssetDetailPayload, buildAssetDetailView } from "./asset-detail-payload";
import { isAssetDetailView } from "../shared/asset-detail-views";
/** One payload dispatcher for stored reads in standalone and hosted profiles.
 * Its only refresh is an admitted read of the configured task service. */
import type { WorkspaceStore } from '@noticeos/postgres';
import { timeZoneEverSaved, type TowerConfig } from './config-source';
import { JSON_HEADERS, jsonError } from './http';
import { handleAlertDailyRequest } from "./alert-daily";
import { handleAlertHistoryRequest } from "./alert-history";
import { handleAlertRuleStatsRequest } from "./alert-rules";
import { timeZoneChosen } from "@noticeos/contract/time-zone-setting";
import { PeriodNotFound, buildFinancialsPayload } from "./financials-payload";
import { handleNoticeValueRequest } from "./notice-value";
import { BANKING_WITHHELD, loadBanking } from './banking';
import { buildIntegrationsMatrix, integrationsDeps } from "./integrations-payload";
import { buildSettingsPayload } from "./settings-payload";
import { listedAssets } from "./asset-registry";
import { readSiteCover } from "./site-cover";
import { buildWallPayload, type BuildOptions } from "./wall-payload";
import { readPortfolioSummary, type PortfolioSummaryStore } from './portfolio-summary';
import { handleWallFeedRequest } from "./wall-feed";
import { buildTaskBoard, buildTaskSourcePayload } from "./task-source";
import type { TaskSnapshotRefresh } from "./task-snapshot";
import { PERIOD_PATTERN } from "../shared/financials";

/** Every fixed path this dispatcher answers. Any other gets null, so a new
 * read works only once it is listed here, where the test of the hosted and
 * demo allow-lists finds it. */
export const STORED_READ_PATHS: readonly string[] = Object.freeze([
  "/api/alerts/daily", "/api/alerts/history", "/api/alerts/rules", "/api/financials", "/api/integrations",
  "/api/settings", "/api/task-source", "/api/wall", "/api/wall/feed", "/api/work",
]);
const ASSET_PATH = /^\/api\/assets\/[^/]+$/;

export async function handleStoredRead(request: Request, {
  store, config, compiledTimeZone, balances, reportGa4Today, portfolioSummary, refreshTaskSnapshot, backupPreview, requireSavedCap, hideBackups,
}: { store: WorkspaceStore; config: () => Promise<TowerConfig>; compiledTimeZone: string;
  reportGa4Today?: boolean; portfolioSummary?: PortfolioSummaryStore; refreshTaskSnapshot?: TaskSnapshotRefresh; backupPreview?: boolean;
  requireSavedCap?: boolean;
  hideBackups?: boolean;
  /** The reader holds `balances.read`. Left out, no bank data is read or sent. */
  balances?: boolean }): Promise<Response | null> {
  const url = new URL(request.url);
  if (!STORED_READ_PATHS.includes(url.pathname) && !ASSET_PATH.test(url.pathname)) return null;
  if (url.pathname === "/api/alerts/daily") {
    return handleAlertDailyRequest(request, store, new Date());
  }

  // What already closed, across the portfolio: a paged archive, kept out of
  // the Wall's 60-second poll.
  if (url.pathname === "/api/alerts/history") {
    return handleAlertHistoryRequest(request, url, store, { now: new Date(), hideBackups });
  }

  // What each rule has cost over the last quarter (alert-rules.ts).
  if (url.pathname === "/api/alerts/rules") {
    return handleAlertRuleStatsRequest(request, store, { now: new Date(), hideBackups });
  }

  // The portfolio's accounting, in full; the Wall's ROI card links here.
  if (url.pathname === "/api/financials") {
    // What Notice cost and achieved, or one run's cost: read only when opened.
    if (url.searchParams.has("view")) return handleNoticeValueRequest(request, url, store, config, new Date());
    // `?period=YYYY-MM` makes a month a link. Absent, the payload picks the
    // latest month with rows.
    const requestedPeriod = url.searchParams.get("period");
    // Both refusals carry the months that exist, so a dead bookmark lands on
    // a list of live months; a mistyped month and a missing one are one case.
    const malformed =
      requestedPeriod !== null && !PERIOD_PATTERN.test(requestedPeriod);
    const cfg = await config();
    const banking = async () => balances === true ? loadBanking(store) : BANKING_WITHHELD;
    try {
      const payload = await buildFinancialsPayload(store, {
        now: new Date(),
        domainOrders: cfg.domainOrders,
        recurringCosts: cfg.recurringCosts,
        period: malformed ? null : requestedPeriod,
        osTimeZone: cfg.osTimeZone,
      });
      if (malformed) {
        return jsonError("period_malformed", 400, { periods: payload.periods, banking: await banking() });
      }
      return Response.json({ ...payload, banking: await banking() }, { headers: JSON_HEADERS });
    } catch (err) {
      // A well-formed month the ledger has nothing for is a miss, not a failure.
      if (err instanceof PeriodNotFound) {
        return jsonError("period_not_found", 404, { periods: err.periods, banking: await banking() });
      }
      const message = err instanceof Error ? err.message : String(err);
      return new Response(
        JSON.stringify({ error: "financials_assembly_failed", message }),
        { status: 500, headers: JSON_HEADERS },
      );
    }
  }

  // Every portfolio-wide knob on one page. The pure builder
  // receives resolved store-first configuration, with compiled fallbacks, and
  // the bounded clock-selection read below. Missing evidence keeps the clock
  // chosen instead of inventing a proposal.
  if (url.pathname === "/api/settings") {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { Allow: 'GET' } });
    const views = url.searchParams.getAll('view');
    if ([...url.searchParams.keys()].some(key => key !== 'view') || views.length > 1 || (views.length === 1 && views[0] !== 'preferences')) {
      return jsonError('invalid_settings_view', 400);
    }
    const cfg = await config();
    // The one store read here, and a total one: an unanswered read leaves the
    // clock "chosen", so nothing is proposed.
    const everSaved = await timeZoneEverSaved(store);
    const clock = {
      owner: 'config/constants.json',
      timeZone: cfg.osTimeZone,
      chosen: everSaved === null ? true : timeZoneChosen(cfg.osTimeZone, compiledTimeZone, everSaved),
    };
    if (views[0] === 'preferences') return Response.json({ clock, operatorRateUsdPerMin: cfg.operatorRateUsdPerMin }, { headers: JSON_HEADERS });
    const payload = buildSettingsPayload({
      now: new Date(),
      discordRevenue: cfg.discordRevenue,
      osTimeZone: cfg.osTimeZone,
      timeZoneChosen: clock.chosen,
      monthlyCaps: cfg.monthlyCaps,
      portfolioReviewAssetIds: cfg.portfolioReviewAssetIds,
      assets: await listedAssets(store, cfg, 'display_name, asset_id'),
      operatorRateUsdPerMin: cfg.operatorRateUsdPerMin,
      findingFloorUsd: cfg.findingFloorUsd,
      flagDefaults: cfg.flagDefaults,
      signalPanels: cfg.signalPanels,
      pullConfig: cfg.pullConfig,
      integrations: cfg.integrations,
      dashboard: cfg.dashboard,
      entities: cfg.entities,
      beads: cfg.beads,
      schedules: cfg.schedules,
    });
    return Response.json(payload, { headers: JSON_HEADERS });
  }

  // The Wall's live feed: its own 30-second poll, apart
  // from `/api/wall`, so a slow union never delays the rest of the TV.
  if (url.pathname === "/api/wall/feed") {
    const cfg = await config();
    return handleWallFeedRequest(request, url, store, { hideBackups, now: new Date(), osTimeZone: cfg.osTimeZone });
  }

  if (url.pathname === "/api/wall") {
    const cfg = await config();
    try {
      const options: BuildOptions = {
        now: new Date(),
        constants: cfg.monthlyCaps,
        integrations: cfg.integrations,
        assetListSaved: cfg.assetListSaved,
        pullConfig: cfg.pullConfig,
        dashboard: cfg.dashboard,
        serpPanel: cfg.serpPanel,
        osTimeZone: cfg.osTimeZone,
        noNightlyReport: cfg.noNightlyReport,
        counters: cfg.counters,
        schedules: cfg.schedules,
        hideBackups,
        reportGa4Today,
        refreshTaskSnapshot,
        taskProjects: cfg.beads.spokes,
        backupPreview,
      };
      const payload = portfolioSummary
        ? (await readPortfolioSummary(store, portfolioSummary, options)).wall
        : await buildWallPayload(store, options);
      return Response.json(payload, { headers: JSON_HEADERS });
    } catch (err) {
      // Surface a clean error; the client keeps its last-good payload and
      // ages the badges rather than blanking.
      const message = err instanceof Error ? err.message : String(err);
      return new Response(JSON.stringify({ error: "wall_assembly_failed", message }), {
        status: 500,
        headers: JSON_HEADERS,
      });
    }
  }

  if (url.pathname === "/api/integrations") {
    const cfg = await config();
    try {
      // Reads only: the hourly tick records each source's day (tower-cron.ts).
      const payload = await buildIntegrationsMatrix(store, { ...integrationsDeps(cfg, new Date()), backupPreview, requireSavedCap });
      return Response.json(payload, { headers: JSON_HEADERS });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return new Response(JSON.stringify({ error: "integrations_assembly_failed", message }), {
        status: 500,
        headers: JSON_HEADERS,
      });
    }
  }

  // Which task source every task screen shows, and each source's row on
  // Integrations. Connected is derived from the
  // source's own reading (`./task-source`); the saved projects only tell a
  // row that is being set up from one nobody has started.
  if (url.pathname === "/api/task-source") {
    if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET" } });
    const cfg = await config();
    try {
      const payload = await buildTaskSourcePayload({ store, savedProjects: { snapshots: cfg.beads.spokes.length }, projects: cfg.beads.spokes });
      return Response.json(payload, { headers: JSON_HEADERS });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return new Response(JSON.stringify({ error: "task_source_failed", message }), {
        status: 500,
        headers: JSON_HEADERS,
      });
    }
  }

  // The task board (desk-only), through the connected task source: for the
  // snapshot source, the newest snapshot the local runner filed. An installation
  // with no task source connected gets an empty board.
  if (url.pathname === "/api/work") {
    try {
      const cfg = await config();
      const payload = await buildTaskBoard({ store, timeZone: cfg.osTimeZone, projects: cfg.beads.spokes, refreshTaskSnapshot }, new Date());
      return Response.json(payload, { headers: JSON_HEADERS });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return new Response(JSON.stringify({ error: "work_assembly_failed", message }), {
        status: 500,
        headers: JSON_HEADERS,
      });
    }
  }
  if (url.searchParams.has("cover") && ASSET_PATH.test(url.pathname)) {
    if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET" } });
    return readSiteCover(url, store, config);
  }

  // Desk-only asset drill-down. IDs contain dots (example.com) and are the
  // assets PK, so the whole remainder of the path is the id.
  if (request.method === "GET" && ASSET_PATH.test(url.pathname)) {
    const id = decodeURIComponent(url.pathname.slice("/api/assets/".length));
    if (!id || id.includes("/")) {
      return new Response(JSON.stringify({ error: "not_found" }), {
        status: 404,
        headers: JSON_HEADERS,
      });
    }
    // `?view=<tab>` is one tab's read (shared/asset-detail-views); no view is
    // the whole page.
    const view = url.searchParams.get("view");
    if (view !== null && !isAssetDetailView(view)) {
      return new Response(JSON.stringify({ error: "unknown_view", view }), {
        status: 400,
        headers: JSON_HEADERS,
      });
    }
    const cfg = await config();
    try {
      const deps = {
        now: new Date(),
        flagDefaults: cfg.flagDefaults,
        dashboard: cfg.dashboard,
        pullConfig: cfg.pullConfig,
        monthlyCaps: cfg.monthlyCaps,
        operatorRateUsdPerMin: cfg.operatorRateUsdPerMin,
        findingFloorUsd: cfg.findingFloorUsd,
        integrations: cfg.integrations,
        counters: cfg.counters,
        serpPanel: cfg.serpPanel,
        signalPanels: cfg.signalPanels,
        valueEvents: cfg.valueEvents,
        ga4EventParams: cfg.ga4EventParams,
        osTimeZone: cfg.osTimeZone,
        noNightlyReport: cfg.noNightlyReport,
        schedules: cfg.schedules,
        hideBackups,
        savedDocuments: cfg.saved,
        assetListSaved: cfg.assetListSaved,
        recurringCosts: cfg.recurringCosts,
        domainOrders: cfg.domainOrders,
        taskProjects: cfg.beads.spokes,
      };
      const payload = view === null
        ? await buildAssetDetailPayload(store, id, deps)
        : await buildAssetDetailView(store, id, deps, view);
      if (!payload) {
        return new Response(JSON.stringify({ error: "asset_not_found", id }), {
          status: 404,
          headers: JSON_HEADERS,
        });
      }
      return Response.json(payload, { headers: JSON_HEADERS });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return new Response(
        JSON.stringify({ error: "asset_detail_failed", message }),
        { status: 500, headers: JSON_HEADERS },
      );
    }
  }

  return null;
}
