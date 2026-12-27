import { SAVED_COLUMN_LAYOUT } from "./saved-wall-layout";
import { monthFigure } from "@/lib/home-brief";
import { readRevenue } from "@/lib/revenue-reading";
import { NO_READS } from "@shared/connection-status";
import type { WallLayout } from "@shared/wall-layout";
import { integrationStatus } from '@shared/integration-status';
import { INTEGRATION_PROVIDERS } from "@noticeos/contract";
import { fireEvent, render, screen, waitFor, within } from "./render";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UnreadRevenue } from "@shared/revenue-coverage";
import type { AttentionItem, CardDataSource, PortfolioBand, WallPayload } from "@shared/wall";
import { emptyWorkHistory, type WorkItem, type WorkPayload, type WorkProject } from "@shared/work";

vi.mock("@/hooks/useWallWeather", () => ({ useWallWeather: () => undefined }));

const payload = vi.hoisted(
  (): WallPayload => ({
    generatedAt: "2026-07-29T12:00:00.000Z",
    portfolio: { netTrendCurrency: 'USD', netTrendAllCurrency: 'USD',
      period: "2026-07",
      periodIsCurrent: true,
      booked: { currency: 'USD', revenue: 100, cost: 20, net: 80 },
      forecast: { currency: 'USD', revenue: 45, cost: 0, net: 45 },
      netTrend: [{ t: "2026-07", v: 80 }],
      netTrendAll: [{ t: "2026-07", v: 80 }],
      trendGranularity: "monthly",
      bookedDelta: null,
      residue: {
        booked: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
        forecast: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
      },
      firstRun: false,
      daysIn: 30,
    },
    system: {
      assetId: "root-os",
      hasPulse: true,
      spendTodayUsd: 1,
      dailyCapUsd: 2,
      ingest: { fresh: 1, stale: 0, notExpected: 0, expected: 1 },
      scheduledLanes: [
        { job: "backup", outcome: "ran", startedAt: "2026-07-29T11:00:00.000Z", lastRanAt: "2026-07-29T11:00:00.000Z", failedRuns: 0, failingSince: null },
      ],
    },
    dashboard: {
      countdown: {
        emoji: "🌁",
        label: "Team offsite - August 2026",
        targetAt: "2026-08-01T07:00:00.000Z",
      },
    },
    // One asset, carrying work but no signals: enough for the card's work
    // widget to render on both routes.
    assets: [
      { netByMonthCurrency: 'USD',
        id: "meadow.example",
        displayName: "Meadow Board",
        status: "live",
        senseOnly: false,
        worstSeverity: null,
        openError: 0,
        openWarn: 0,
        booked: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
        forecast: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
        netPeriod: "2026-07",
        pulseReceivedAt: "2026-07-29T11:00:00.000Z",
        firstReportAt: null,
        dataSources: [],
        activeUsers: { series: [], provisionalFrom: null, collectedAt: null, timeZoneChanges: [] },
        work: {
          open: 12,
          highPriority: 3,
          inProgress: 2,
          blocked: 1,
          closedRecent: 4,
          priorities: [1, 2, 8, 3, 1],
          capturedAt: "2026-07-29T12:04:50.000Z",
        },
        // No entry in config/serp-panel.json: this asset buys no tracked panel.
        panelReview: null,
        searchClicks: { series: [], provisionalFrom: null, collectedAt: null, timeZoneChanges: [] },
        netByMonth: [],
        netByMonthProvisionalFrom: null,
        latestPanelDate: null,
      },
    ],
    attention: [],
    snoozed: [],
    operator: {
      waiting: 0,
      urgent: 0,
      measuredProjects: 1,
      urgentMeasuredProjects: 1,
      projectCount: 1,
      capturedAt: "2026-07-29T12:04:50.000Z",
    },
    ledgerRecordedAt: "2026-07-29T12:00:00.000Z",
  }),
);

/** The work board's own poll. Home flattens `projects[].waiting`; the Wall does
 * not read it at all, which is why it is a separate mock the Wall tests ignore. */
const workState = vi.hoisted(() => ({
  isError: false,
  data: undefined as WorkPayload | undefined,
}));

vi.mock("@/hooks/useWall", () => ({
  useWall: () => ({
    data: payload,
    isError: false,
    isPending: false,
  }),
}));

// The two reads every source status comes from: the stored credentials and
// the monitoring items. By default neither has answered, which the model
// reads as Unknown; a case about a source's status says what they answered.
const reads = vi.hoisted(() => ({
  providers: undefined as import("@shared/integrations-page").IntegrationCredentialsPayload | undefined,
  health: undefined as import("@noticeos/contract").IntegrationHealthPayload | undefined,
}));
vi.mock("@/hooks/useIntegrationProviders", () => ({
  INTEGRATION_PROVIDERS_KEY: ["integration-providers"],
  useIntegrationProviders: () => ({ data: reads.providers, isPending: reads.providers === undefined, isError: false }),
}));
vi.mock("@/hooks/useIntegrationHealth", () => ({
  INTEGRATION_HEALTH_KEY: ["integration-health"],
  useIntegrationHealth: () => ({
    data: reads.health, isError: false,
    status: integrationStatus(reads.health, false, Date.parse("2026-07-29T12:05:00.000Z")),
  }),
}));

vi.mock("@/hooks/useWork", () => ({
  useWork: () => ({
    data: workState.data,
    isError: workState.isError,
    isPending: workState.data === undefined,
  }),
}));

// With one site Home leads with that site's Overview lead, read through the
// Overview's own view. It has not answered unless a case says what it answered.
const detail = vi.hoisted(() => ({
  data: undefined as import("@shared/asset-detail-views").AssetDetailResponse | undefined,
  asked: [] as string[],
}));
vi.mock("@/hooks/useAssetDetail", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useAssetDetail")>()),
  useAssetDetail: (id: string, view: string) => {
    detail.asked.push(`${id}:${view}`);
    return { data: detail.data, isFetching: false, error: null };
  },
}));

vi.mock("@/hooks/useNow", () => ({
  useNow: () => Date.parse("2026-07-29T12:05:00.000Z"),
}));

vi.mock("@/hooks/useGa4Realtime", () => ({
  useGa4Realtime: () => ({
    data: { generatedAt: "2026-07-29T12:05:00.000Z", assets: [] },
    isError: false,
    isPending: false,
  }),
}));

// A meeting that is already running at the mocked instant, so the assertion
// does not depend on which local day 12:05Z falls on for the machine.
vi.mock("@/hooks/useCalendarUpcoming", () => ({
  useCalendarUpcoming: () => ({
    data: {
      fetchedAt: "2026-07-29T12:05:00.000Z",
      feedsConfigured: 2,
      feedsOk: 2,
      calendars: [
        { id: "work", color: null, status: "ok" },
        { id: "personal", color: null, status: "ok" },
      ],
      meetings: [
        {
          calendar: "work",
          title: "Standup",
          startsAt: "2026-07-29T11:45:00.000Z",
          endsAt: "2026-07-29T12:30:00.000Z",
          allDay: false,
          location: null,
        },
      ],
    },
    isError: false,
    isPending: false,
  }),
}));

// The Wall's live feed polls on its own; here it has answered with a quiet
// evening, so the column draws its empty state.
vi.mock("@/hooks/useWallFeed", () => ({
  useWallFeed: () => ({
    data: { generatedAt: "2026-07-29T12:05:00.000Z", since: "2026-07-29T01:00:00.000Z", items: [], limit: 50 },
    isError: false,
  }),
}));

// The clock proposal on the first-run screen: the saved clock, the browser's
// zone, and the one save it makes. Nothing is saved until a case presses.
const clockState = vi.hoisted(() => ({
  settings: undefined as { clock: { owner: string; timeZone: string; chosen: boolean } } | undefined,
  browser: "UTC",
  ops: [] as unknown[][],
  undone: 0,
}));
vi.mock("@/hooks/useSettings", () => ({ useSettings: () => ({ data: clockState.settings }) }));
vi.mock("@/hooks/useConfigWritable", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useConfigWritable")>()),
  useConfigWritable: () => ({ writable: true, reason: null, sources: {} }),
}));
vi.mock("@/hooks/useConfigSave", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useConfigSave")>()),
  useFieldConfigSave: () => async ({ ops }: { ops: unknown[] }) => {
    clockState.ops.push(ops);
    return { saved: true, undo: async () => { clockState.undone += 1; return { undone: true }; } };
  },
}));
vi.mock("@shared/scheduled-jobs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@shared/scheduled-jobs")>()),
  localTimezone: () => clockState.browser,
}));

import { Sidebar } from "@/components/AppShell";
import { HomeRoute } from "@/routes/HomeRoute";
import { WallRoute } from "@/routes/WallRoute";
import { resetTaskSourceMock, taskSourceMock } from "./task-source-mock";
import { everyTabPayload, viewOf } from "./asset-detail-fixture";
import { backupLane, backupNight } from "./backup-lanes";
import { storageKey } from "@/lib/browser-storage";

vi.mock("@/hooks/useTaskSource", () => import("./task-source-mock"));

const OPEN_ATTENTION = payload.attention;
const POPULATED_PORTFOLIO = payload.portfolio;
const SEEDED_ASSETS = payload.assets;
const SEEDED_SYSTEM = payload.system;
const SEEDED_DASHBOARD = payload.dashboard;

/** A second site beside the seeded one: Home's several-site view. */
function withSecondSite() {
  payload.assets = [...payload.assets, {
    ...SEEDED_ASSETS[0]!, id: "second.example", displayName: "Second Example",
    work: null, pulseReceivedAt: null,
  }];
}

afterEach(() => {
  vi.unstubAllGlobals();
  payload.attention = OPEN_ATTENTION;
  payload.portfolio = POPULATED_PORTFOLIO;
  payload.assets = SEEDED_ASSETS;
  payload.system = SEEDED_SYSTEM;
  payload.dashboard = SEEDED_DASHBOARD;
  payload.attentionTasks = undefined;
  workState.data = undefined;
  workState.isError = false;
  reads.providers = undefined;
  reads.health = undefined;
  detail.data = undefined;
  detail.asked.length = 0;
  clockState.settings = undefined;
  clockState.browser = "UTC";
  clockState.ops.length = 0;
  clockState.undone = 0;
  window.localStorage.removeItem(storageKey("view"));
});

/** The person's own view choice, stored the way the Tower stores it. */
function storeView(view: string, focus: string[] = []) {
  window.localStorage.setItem(storageKey("view"), JSON.stringify({ view, focus }));
}

/** Home with the query client Decide's verbs need: an answer goes through the
 * Tasks board's own path, which refreshes the task reads (useTaskRefresh). */
function homeTree(entry = "/") {
  return (
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[entry]}>
        <HomeRoute />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

function renderHome(entry = "/") {
  return render(homeTree(entry));
}

function renderWall(layout?: WallLayout) {
  if (layout) payload.dashboard = { ...payload.dashboard, wall: { layout, history: [] } };
  return render(
    <MemoryRouter>
      <WallRoute />
    </MemoryRouter>,
  );
}

/** The reads answered: Google connected, and these monitoring items. */
function googleAnswers(items: { capability: string; state: "healthy" | "failing" }[]) {
  const at = "2026-07-29T12:00:00.000Z";
  const credential = {
    provider: "google" as const, source: "store" as const, fields: [], assetsHeld: [], missingFields: [], auth: "oauth" as const,
    metadata: null, keyVersion: 1, createdAt: at, updatedAt: at, lastUsedAt: at, lastOkAt: at, lastError: null,
  };
  reads.providers = {
    generatedAt: at, keyPresent: true, keyReason: null,
    blockers: [],
    providers: [{ provider: INTEGRATION_PROVIDERS.find((entry) => entry.id === "google")!, credential, assets: [] }],
  };
  reads.health = {
    generatedAt: "2026-07-29T12:05:00.000Z", available: true, events: [],
    items: items.map(({ capability, state }, index) => ({
      id: `item-${index}`, provider: "google", capability, label: capability, asset: "meadow.example", detail: null, report: null, reportDate: null, state,
      lastAttemptAt: at, lastSuccessAt: state === "healthy" ? at : null, nextAttemptAt: null,
      failure: state === "failing" ? "access" : null, code: state === "failing" ? "access" : null,
      action: "Review the property connection.", coverage: "monitored",
    })),
  };
}

// Home keeps each source's one status; the Wall draws no icon row, and a
// failing source appears in the Wall's attention ticker and timeline.
describe("Home shows each source's one status, and the Wall marks only a failing one", () => {
  const ga4: CardDataSource = { id: "ga4", label: "Google Analytics", state: "live", observedAt: "2026-07-29T12:00:00Z", verification: { kind: "collection-success", laneId: "ga4" } };
  const nightly: CardDataSource = { id: "nightly-report", label: "Nightly report", state: "live", observedAt: "2026-07-29T11:00:00Z", verification: { kind: "collection-success", laneId: "nightly-report" } };
  const statusOn = (container: HTMLElement, label: string) =>
    [...container.querySelectorAll('[role="img"]')].find((mark) => mark.getAttribute("aria-label")?.startsWith(`${label}: `))?.getAttribute("aria-label");
  const siteHealthOn = (container: HTMLElement) => container.querySelector('[data-status-for="asset:meadow.example"][data-site-health]');
  const timelineOn = (container: HTMLElement) => container.querySelector("[data-wall-timeline]")!;

  it.each([
    ["configuration only", { ...nightly, observedAt: null, verification: undefined }],
    ["a dated outcome without success proof", { ...nightly, verification: undefined }],
    ["an old success", { ...nightly, observedAt: "2026-07-26T12:00:00Z" }],
    ["a future success", { ...nightly, observedAt: "2026-07-30T12:00:00Z" }],
    ["another source's success", { ...nightly, verification: { kind: "collection-success", laneId: "gsc" } }],
  ] satisfies [string, CardDataSource][])("keeps a nightly report with %s unproven on Home, and the Wall draws no icon for it", (_name, source) => {
    payload.assets = [{ ...SEEDED_ASSETS[0]!, dataSources: [source] }];
    const home = renderHome();
    expect(statusOn(home.container, "Nightly report")).toBe("Nightly report: Not checked");
    home.unmount();
    const wall = renderWall(SAVED_COLUMN_LAYOUT);
    expect(statusOn(wall.container, "Nightly report")).toBeUndefined();
    expect(siteHealthOn(wall.container)).toBeNull();
    expect(timelineOn(wall.container)).toHaveAttribute("data-wall-timeline", "calm");
  });

  it("never shows a provider's source Working before the monitoring read answers", () => {
    payload.assets = [{ ...SEEDED_ASSETS[0]!, dataSources: [ga4] }];
    const home = renderHome();
    expect(statusOn(home.container, "Google Analytics")).toBe("Google Analytics: Unknown");
    home.unmount();
    const wall = renderWall(SAVED_COLUMN_LAYOUT);
    expect(statusOn(wall.container, "Google Analytics")).toBeUndefined();
    expect(siteHealthOn(wall.container)).toBeNull();
    expect(timelineOn(wall.container)).toHaveAttribute("data-wall-timeline", "calm");
    expect(wall.container.querySelector("[data-system-state]")).toBeNull();
  });

  it("shows the monitoring model's Failing on Home, and the Wall's ticker and timeline despite a successful 15-minute run", () => {
    googleAnswers([{ capability: "ga4-daily", state: "healthy" }, { capability: "ga4-archive", state: "failing" }]);
    payload.assets = [{ ...SEEDED_ASSETS[0]!, dataSources: [ga4] }];
    const home = renderHome();
    expect(statusOn(home.container, "Google Analytics")).toBe("Google Analytics: Failing");
    home.unmount();
    const wall = renderWall(SAVED_COLUMN_LAYOUT);
    expect(statusOn(wall.container, "Google Analytics")).toBeUndefined();
    expect(siteHealthOn(wall.container)).toBeNull();
    expect(timelineOn(wall.container)).toHaveAttribute("data-wall-timeline", "problems");
    expect(timelineOn(wall.container).querySelector('[data-span^="source-ga4"]')).toHaveAttribute("data-severity", "error");
    expect(timelineOn(wall.container).querySelector("[data-event-timeline-list]")).toHaveTextContent("GA4 collection failing");
    expect(wall.container.querySelector("[data-system-state]")).toBeNull();
    wall.unmount();
    payload.dashboard = { ...SEEDED_DASHBOARD, sites: { "meadow.example": { tv: false } } };
    const hidden = renderWall();
    expect(hidden.container.querySelector('[data-site-row="meadow.example"]')).toBeNull();
    const ticker = hidden.container.querySelector('[data-wall-attention-ticker] [data-attention-copy="original"]')!;
    expect(ticker).toHaveTextContent("GA4 collection failing");
    expect(ticker.querySelector('[data-attention-item^="problem:source-ga4"] a')).toHaveAttribute("href", "/assets/meadow.example/sources");
  });

  it("shows a working source as a working check on Home, and the Wall's identity header without a concern", () => {
    googleAnswers([{ capability: "ga4-daily", state: "healthy" }]);
    payload.assets = [{ ...SEEDED_ASSETS[0]!, dataSources: [ga4, nightly] }];
    const home = renderHome();
    expect(statusOn(home.container, "Google Analytics")).toBe("Google Analytics: Working");
    expect(statusOn(home.container, "Nightly report")).toBe("Nightly report: Working");
    home.unmount();
    const wall = renderWall(SAVED_COLUMN_LAYOUT);
    expect(wall.container.querySelector("[data-source]")).toBeNull();
    expect(siteHealthOn(wall.container)).toBeNull();
    expect(timelineOn(wall.container)).toHaveAttribute("data-wall-timeline", "calm");
  });
});

/** A panel by its title: the accessible name it gives its own section.
 * The assertions reach for the vocabulary's own marks rather than a route's
 * private class names, so they break only when the composition does. */
function panelFor(name: string): HTMLElement {
  return screen.getByRole("region", { name });
}

/** An open flag whose rule the translator has never heard of, so its headline
 * is the store's own message. */
function alert(overrides: Partial<AttentionItem> = {}): AttentionItem {
  return {
    id: 1,
    asset: "meadow.example",
    assetDisplayName: "Meadow Board",
    severity: "warn",
    kind: "anomaly",
    message: "Signups well below normal",
    firedAt: "2026-07-29T09:00:00.000Z",
    metric: null,
    ruleId: "rule-the-translator-does-not-know",
    ruleInputs: null,
    correlatedChanges: [],
    occurrences: 1,
    firstFiredAt: "2026-07-29T09:00:00.000Z",
    ...overrides,
  };
}

function waiting(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    id: "md-1w2",
    title: "Decide the recipe schema",
    status: "open",
    priority: 2,
    issueType: "task",
    assignee: null,
    updatedAt: "2026-07-29T11:00:00.000Z",
    closedAt: null,
    parent: null,
    deferUntil: null,
    ...overrides,
  };
}

function project(name: string, inbox: WorkItem[]): WorkProject {
  return {
    asset: name.toLowerCase(),
    prefix: name.slice(0, 2).toLowerCase(),
    name,
    ok: true,
    error: null,
    counts: {
      open: 3,
      highPriority: 0,
      ready: 2,
      inProgress: 1,
      blocked: 0,
      closedRecent: 0,
      deferred: 0,
      waiting: inbox.length,
    },
    history: emptyWorkHistory(),
    priorities: null,
    epics: null,
    ready: [],
    inProgress: [],
    recentlyClosed: [],
    deferred: [],
    waiting: inbox,
  };
}

function workPayload(projects: WorkProject[], capturedAt: string | null = "2026-07-29T12:04:50.000Z"): WorkPayload {
  return {
    generatedAt: "2026-07-29T12:05:00.000Z",
    capturedAt,
    pollCadenceHours: 1 / 60,
    owner: "config/beads.json",
    projects,
    historyDays: 0,
  };
}

/** The page a stranger sees the first time they start NoticeOS against an empty
 * store. */
describe("Home — a fresh install", () => {
  /** An empty store: no asset rows, so no alerts and no assets either. */
  function emptyStore() {
    payload.assets = [];
    payload.attention = [];
  }

  it("says what NoticeOS does, then the three steps to a first asset", () => {
    emptyStore();

    const { container } = renderHome();

    expect(
      screen.getByRole("heading", { level: 1, name: "Home" }),
    ).toBeInTheDocument();
    expect(container.querySelector("[data-first-run]")).not.toBeNull();
    expect(screen.getByRole("heading", { level: 2 })).toBeInTheDocument();

    const steps = container.querySelectorAll<HTMLElement>("[data-first-run-step]");
    expect(steps).toHaveLength(3);
    // Step 1 is the screen's one primary action, and it opens Add a site over
    // Home. What it opens is pinned in test/add-site.test.tsx.
    expect(screen.getByRole("button", { name: "Add your first product" })).toHaveAttribute("data-add-site-open");
    expect(screen.queryByRole("link", { name: /Add a/ })).toBeNull();
    expect(screen.queryByRole("dialog", { name: "Add a product" })).toBeNull();
    expect(
      screen.getByRole("link", { name: "Connect a source" }),
    ).toHaveAttribute("href", "/integrations");
    expect(screen.getByRole("link", { name: "Connect a source" }).tabIndex).toBe(0);

    expect([...steps].map((step) => step.textContent)).toEqual([
      "Step 1Add your first product",
      "Step 2Connect a source",
      "Step 3Check for data",
    ]);
    expect([...steps].map((step) => step.getAttribute("data-first-run-state"))).toEqual(["current", "next", "next"]);
    expect(container.querySelector('[aria-current="step"]')).toBe(steps[0]);
  });

  it("names the arrival step by the number it ends on and sends it nowhere before an asset exists", () => {
    emptyStore();

    const { container } = renderHome();
    const arrivalStep = container.querySelector<HTMLElement>("[data-first-run-step='3']")!;

    expect(arrivalStep).toHaveTextContent("Check for data");
    expect(within(arrivalStep).queryByRole("link")).toBeNull();
    expect(container.querySelector('[data-first-run] a[href="/health"]')).toBeNull();
  });

  it("renders no strip, no list and no table around it", () => {
    emptyStore();

    const { container } = renderHome();

    // The whole strip is gone, not four KPIs reading zero: a zero claims
    // something was measured.
    expect(container.querySelector("[data-kpi-strip]")).toBeNull();
    expect(container.querySelector("[data-surface-hero]")).toBeNull();
    expect(screen.queryAllByText("Decide")).toHaveLength(0);
    expect(container.querySelector("table")).toBeNull();
    // Not even the table's own empty state: one first-run state, not six.
    expect(container.querySelector("[data-no-sites]")).toBeNull();
    expect(screen.queryAllByText("No products yet")).toHaveLength(0);
    expect(container.querySelector("[data-portfolio-census]")).toBeNull();
    expect(container.querySelector("[data-about]")).toBeNull();
  });

  it("stays out of the way once an asset has reported", () => {
    const { container } = renderHome();

    expect(container.querySelector("[data-first-run]")).toBeNull();
    expect(container.querySelector("[data-home-brief]")).not.toBeNull();
    expect(container.querySelector('[data-one-site-lead="meadow.example"]')).not.toBeNull();
    expect(container.querySelectorAll("[data-asset-row]")).toHaveLength(0);
  });

  /** The product ships UTC. Until somebody chooses a clock, the first run
   * shows the one in effect and one press to use the browser's, with Undo
   * beside it; a page view alone saves nothing. */
  it("offers the browser's clock with one press while nobody has chosen one, with Undo beside it", async () => {
    emptyStore();
    clockState.settings = { clock: { owner: "config/constants.json", timeZone: "UTC", chosen: false } };
    clockState.browser = "America/New_York";

    const { container } = renderHome();
    const row = container.querySelector<HTMLElement>("[data-first-run] [data-clock-proposal]")!;
    expect(row.querySelector("[data-clock-in-effect]")).toHaveTextContent("UTC");
    expect(clockState.ops).toHaveLength(0);

    fireEvent.click(within(row).getByRole("button", { name: "Use America / New York" }));
    await waitFor(() => expect(row.querySelector('[data-save-state="saved"]')).not.toBeNull());
    expect(clockState.ops).toEqual([[
      { kind: "file-json-set", file: "config/constants.json", pointer: "/os_time_zone", expect: "UTC", value: "America/New_York" },
    ]]);
    expect(row.querySelector("[data-clock-in-effect]")).toHaveTextContent("America / New York");
    expect(within(row).queryByRole("button", { name: /^Use / })).toBeNull();

    fireEvent.click(within(row).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(row.querySelector("[data-clock-in-effect]")).toHaveTextContent("UTC"));
    expect(clockState.undone).toBe(1);
    expect(within(row).getByRole("button", { name: "Use America / New York" })).toBeInTheDocument();
  });

  it("offers no clock once one is chosen, or when the browser reads the same one", () => {
    emptyStore();
    clockState.browser = "America/New_York";
    clockState.settings = { clock: { owner: "config/constants.json", timeZone: "UTC", chosen: true } };
    const chosen = renderHome();
    expect(chosen.container.querySelector("[data-clock-proposal]")).toBeNull();
    chosen.unmount();

    clockState.settings = { clock: { owner: "config/constants.json", timeZone: "America/New_York", chosen: false } };
    expect(renderHome().container.querySelector("[data-clock-proposal]")).toBeNull();
  });
});

/** The guide stays until the first number arrives. */
describe("Home — an asset still being set up", () => {
  const at = "2026-07-29T12:00:00.000Z";
  const bingSource: CardDataSource = { id: "bing-webmaster", label: "Bing Webmaster Tools", state: "needs-setup" };
  const gscSource: CardDataSource = { id: "gsc", label: "Google Search Console", state: "needs-setup" };
  const emptySeries = { series: [], provisionalFrom: null, collectedAt: null, timeZoneChanges: [] };
  /** A site just added: nothing reported, nothing collected, no money. */
  function newSite(id: string, displayName: string) {
    return { ...SEEDED_ASSETS[0]!, id, displayName, status: "onboarding", pulseReceivedAt: null, firstReportAt: null,
      activeUsers: emptySeries, searchClicks: emptySeries, netByMonth: [], work: null,
      booked: { currency: 'USD', revenue: 0, cost: 0, net: 0 }, forecast: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
      dataSources: [gscSource, bingSource],
    };
  }
  /** The reads answered: Bing's key accepted or not, and, once this site's
   * collection was started, its daily work scheduled but not yet run, which
   * the status model reads as Collecting. */
  function bingAnswers(connected: boolean, startedFor: string | null = null) {
    const credential = {
      provider: "bing-webmaster" as const, source: "store" as const, fields: [], assetsHeld: [], missingFields: [], auth: null,
      metadata: null, keyVersion: 1, createdAt: at, updatedAt: at, lastUsedAt: at, lastOkAt: at, lastError: null,
    };
    reads.providers = {
      generatedAt: at, keyPresent: true, keyReason: null,
      blockers: [],
      providers: connected
        ? [{ provider: INTEGRATION_PROVIDERS.find((entry) => entry.id === "bing-webmaster")!, credential, assets: [] }]
        : [],
    };
    reads.health = {
      generatedAt: "2026-07-29T12:05:00.000Z", available: true, events: [],
      items: startedFor === null ? [] : [{
        id: "bing-daily", provider: "bing-webmaster", capability: "bing-daily", label: "Bing daily reports", asset: startedFor,
        detail: null, report: null, reportDate: null, state: "never-run", lastAttemptAt: null, lastSuccessAt: null, nextAttemptAt: null, failure: null, code: null,
        action: "Check in Bing that the domain is verified, then check the connection.", coverage: "monitored",
      }],
    };
  }
  function steps(container: HTMLElement) {
    return [...container.querySelectorAll<HTMLElement>("[data-first-run-step]")].map((step) => ({
      state: step.getAttribute("data-first-run-state"),
      text: step.textContent,
    }));
  }

  it("ticks the added asset and makes its first source's Connect the one action", () => {
    payload.assets = [newSite("journey.example", "Journey Example")];
    payload.attention = [];
    bingAnswers(false);

    const { container } = renderHome();

    expect(steps(container)).toEqual([
      { state: "done", text: "Step 1Journey Example added" },
      { state: "current", text: "Step 2Connect Bing Webmaster Tools" },
      { state: "next", text: "Step 3Check for data" },
    ]);
    expect(screen.getByRole("link", { name: "Connect Bing Webmaster Tools" }))
      .toHaveAttribute("href", "/integrations?connect=bing-webmaster&asset=journey.example");
    expect(screen.getByRole("link", { name: "Check for data" })).toHaveAttribute("href", "/assets/journey.example");
    expect(screen.getByRole("link", { name: "Check for data" }).tabIndex).toBe(0);
    expect(container.querySelector('[data-first-run-state="current"]')).toBe(container.querySelector("[data-first-run-step='2']"));
    expect(screen.queryByRole("button", { name: "Add your first product" })).toBeNull();
    expect(container.querySelector("[data-kpi-strip]")).toBeNull();
    expect(container.querySelector("table")).toBeNull();
    expect(container.querySelector("[data-portfolio-census]")).toBeNull();
    expect(screen.queryAllByText("Decide")).toHaveLength(0);
  });

  it("keeps Connect as the one action while the key is saved but this asset is not collecting", () => {
    payload.assets = [newSite("journey.example", "Journey Example")];
    payload.attention = [];
    bingAnswers(true);

    const { container } = renderHome();

    expect(steps(container).map((step) => step.state)).toEqual(["done", "current", "next"]);
    expect(screen.getByRole("link", { name: "Connect Bing Webmaster Tools" }))
      .toHaveAttribute("href", "/integrations?connect=bing-webmaster&asset=journey.example");
  });

  it("ticks the connection and makes the first number the one action while it is collected", () => {
    payload.assets = [newSite("journey.example", "Journey Example")];
    payload.attention = [];
    bingAnswers(true, "journey.example");

    const { container } = renderHome();

    expect(steps(container).map((step) => step.state)).toEqual(["done", "done", "current"]);
    expect(steps(container)[1]!.text).toBe("Step 2Bing Webmaster Tools connected");
    const number = screen.getByRole("link", { name: "Check for data" });
    expect(number).toHaveAttribute("href", "/assets/journey.example");
    expect(number.closest("[data-first-run-step]")).toHaveAttribute("data-first-run-state", "current");
    expect(container.querySelector("[data-kpi-strip]")).toBeNull();
  });

  it("follows the newest of several assets still being set up", () => {
    payload.assets = [newSite("first.example", "First Example"), newSite("second.example", "Second Example")];
    payload.attention = [];
    bingAnswers(false);

    const { container } = renderHome();

    expect(steps(container)[0]!.text).toBe("Step 1Second Example added");
    expect(screen.getByRole("link", { name: "Connect Bing Webmaster Tools" }))
      .toHaveAttribute("href", "/integrations?connect=bing-webmaster&asset=second.example");
  });

  it.each([
    ["a day of search clicks", { searchClicks: { ...emptySeries, series: [{ t: "2026-07-28", v: 21 }] } }],
    ["a day of users", { activeUsers: { ...emptySeries, series: [{ t: "2026-07-28", v: 9 }] } }],
    ["a nightly report", { firstReportAt: at, pulseReceivedAt: at }],
    ["money on the ledger", { forecast: { currency: 'USD', revenue: 12, cost: 0, net: 12 } }],
    ["a recorded collection", { dataSources: [{ ...bingSource, state: "live" as const, verification: { kind: "collection-success" as const, laneId: "bing-webmaster" } }] }],
  ])("gives way to the dashboard at the first number: %s", (_name, number) => {
    payload.assets = [newSite("first.example", "First Example"), { ...newSite("second.example", "Second Example"), ...number }];
    bingAnswers(true);

    const { container } = renderHome();

    expect(container.querySelector("[data-first-run]")).toBeNull();
    expect(container.querySelector("[data-home-brief]")).not.toBeNull();
    expect([...container.querySelectorAll("[data-portfolio-row]")].map((row) => row.getAttribute("data-portfolio-row")))
      .toEqual(["first.example", "second.example"]);
  });
});

// Missing core hub readings are unknown, never an absent capability or all-clear.
describe("Home and the Wall with an unread core task hub", () => {
  afterEach(resetTaskSourceMock);

  it("keeps the brief and an unread Decide visible before any project has been read", () => {
    const prior = payload.operator;
    payload.operator = null;
    taskSourceMock.connected = null;
    withSecondSite();
    const { container } = renderHome();
    payload.operator = prior;

    expect(container.querySelector("[data-home-brief]")).not.toBeNull();
    expect(panelFor("Decisions")).toHaveTextContent("Reading your tasks…");
    expect(screen.getByRole("link", { name: "All decisions →" })).toHaveAttribute("href", "/tasks?view=waiting");
  });

  it("shows the Wall's tasks as unknown while keeping specific non-task concerns covered", () => {
    const prior = payload.operator;
    payload.operator = null;
    payload.attention = [];
    const { container } = renderWall(SAVED_COLUMN_LAYOUT);
    payload.operator = prior;

    // The inbox is unread, so the work chart's waiting figure says so; the
    // site's own snapshot still counts its work.
    const waiting = container.querySelector('[data-wall-work] [data-material-condition~="human-gates"]')!;
    expect(waiting).toHaveTextContent("not read");
    expect(waiting.querySelector(".wall-metric-value")).toHaveTextContent("—");
    expect(waiting.querySelector(".wall-metric-value")?.textContent).not.toMatch(/\d/);
    // Every non-task concern is still evaluated, and calm.
    const timeline = container.querySelector("[data-wall-timeline]")!;
    expect(timeline.getAttribute("data-material-condition")?.split(" ")).toEqual([
      "open-flags", "rollback-failure", "signal-freshness", "os-runner-health", "scheduled-lane-health", "budget-guardrail",
    ]);
    expect(timeline.querySelector("[data-timeline-status]")).toHaveTextContent("Nothing broken");
    expect(container.querySelector('[data-flow-node="decide"]')).toHaveTextContent("not read");
    expect(container.textContent).not.toContain("0 urgent");
  });
});

/** With one site the portfolio is that site, so Home draws the site's own
 * figures under the money, never a site list of one row. */
describe("Home — one asset leads with its own numbers", () => {
  it("draws the asset's own figures under the money, and no one-row asset list", () => {
    detail.data = viewOf(everyTabPayload(), "overview");
    const { container } = renderHome();

    expect(detail.asked).toContain("meadow.example:overview");
    const hero = container.querySelector<HTMLElement>("[data-surface-hero]")!;
    expect(hero.closest("[data-home-brief]")).not.toBeNull();
    const lead = container.querySelector<HTMLElement>('[data-one-site-lead="meadow.example"]')!;
    expect(hero.compareDocumentPosition(lead) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    const numbers = within(lead).getByRole("region", { name: "Product metrics · last 28 days" });
    expect(numbers.querySelector('[data-measure="people"] a')).toHaveAttribute("href", "/assets/meadow.example/growth");
    expect(numbers.querySelector('[data-measure="search"] a')).toHaveAttribute("href", "/assets/meadow.example/growth#search-performance");
    expect(within(lead).getByRole("link", { name: "Meadow Board →" })).toHaveAttribute("href", "/assets/meadow.example");

    expect(container.querySelector("table")).toBeNull();
    expect(container.querySelector("[data-portfolio-rows]")).toBeNull();
    expect(screen.queryByRole("link", { name: "All products →" })).toBeNull();
    expect(container.querySelector("[data-portfolio-census]")).toBeNull();
    expect(container.textContent).not.toMatch(/portfolio|1 site/i);
    expect(panelFor("Decisions")).toBeInTheDocument();
  });

  it("leads with the one asset's revenue when revenue is what it has", () => {
    const body = everyTabPayload();
    const empty = { series: [], provisionalFrom: null, collectedAt: null, timeZoneChanges: [] };
    body.performance = { ...body.performance, activeUsers: empty, sessions: empty,
      webSearchClicks: { google: empty, bing: empty }, webSearchImpressions: { google: empty, bing: empty } };
    body.dailyRevenue = { from: "2026-05-01", to: "2026-07-28", reportedThrough: "2026-07-28",
      days: [{ date: "2026-07-27", amountMinor: 400 }, { date: "2026-07-28", amountMinor: 600 }] };
    detail.data = viewOf(body, "overview");
    const { container } = renderHome();
    const lead = container.querySelector<HTMLElement>('[data-one-site-lead="meadow.example"]')!;
    const revenue = lead.querySelector<HTMLElement>('[data-measure="money"]')!;
    expect(revenue.querySelector("[data-stat-figure]")).toHaveTextContent("$10.00");
    expect(revenue.querySelector("a")).toHaveAttribute("href", "/assets/meadow.example/financials");
    expect(within(lead).getByRole("link", { name: "Meadow Board →" })).toHaveAttribute("href", "/assets/meadow.example");
  });

  it("keeps the ranking snapshot when the site has no daily series", () => {
    const body = everyTabPayload();
    const empty = { series: [], provisionalFrom: null, collectedAt: null, timeZoneChanges: [] };
    body.performance = { ...body.performance, activeUsers: empty, sessions: empty,
      webSearchClicks: { google: empty, bing: empty }, webSearchImpressions: { google: empty, bing: empty } };
    body.dailyRevenue = undefined;
    body.metrics = [];
    body.ledger = { ...body.ledger, periods: [], recentRows: [], empty: true };
    detail.data = viewOf(body, "overview");
    const { container } = renderHome();
    const lead = container.querySelector<HTMLElement>('[data-one-site-lead="meadow.example"]')!;
    const rankings = lead.querySelector('[data-site-lead="rankings"]')!;
    expect(rankings.querySelector('[data-kpi="Keywords"]')).toHaveTextContent("184");
    expect(rankings.querySelector('[data-kpi="Top 10"]')).toHaveTextContent("21");
    expect(lead.querySelector("[data-overview-numbers]")).toBeNull();
  });

  it("holds the asset's place, with its state and its link, until its numbers arrive", () => {
    const { container } = renderHome();
    const lead = container.querySelector<HTMLElement>('[data-one-site-lead="meadow.example"]')!;
    expect(lead.querySelector("[data-kpi]")).toBeNull();
    expect(within(lead).getByRole("link", { name: "Meadow Board →" })).toBeInTheDocument();
    expect(container.querySelector("table")).toBeNull();
  });

  it("lists the assets, and reads no single asset, from two assets", () => {
    withSecondSite();
    detail.data = viewOf(everyTabPayload(), "overview");
    const { container } = renderHome();

    expect(container.querySelector("[data-one-site-lead]")).toBeNull();
    expect(detail.asked).toEqual([]);
    expect(container.querySelectorAll("[data-portfolio-rows] [data-portfolio-row]")).toHaveLength(2);
    expect(screen.queryByRole("region", { name: "Traffic · last 28 days" })).toBeNull();
    expect(container.querySelector("[data-home-brief] [data-surface-hero]")).not.toBeNull();
  });
});

describe("Home — the answer, the money and what is broken", () => {
  const incidentKeys = (container: HTMLElement) =>
    [...container.querySelectorAll("[data-incident-list] [data-incident]")].map((row) => row.getAttribute("data-incident"));

  it("keeps urgent actions and money on Home and opens the activity view on demand", () => {
    withSecondSite();
    const { container } = renderHome();

    expect(screen.getByRole("heading", { level: 1, name: "Home" })).toBeInTheDocument();
    expect(container.querySelector("[data-portfolio-census]")).toBeNull();

    const hero = container.querySelector<HTMLElement>("[data-surface-hero]")!;
    const money = hero.querySelector<HTMLElement>("[data-money-hero]")!;
    expect(money).toHaveAccessibleName("Revenue, July so far");
    // The month's ledger rows are an estimate, and the figure says so.
    expect(money.querySelector("[data-money-figure]")).toHaveTextContent("$45estimated");
    expect(container.querySelector('[data-stat="Revenue, yesterday"]')).toBeNull();
    expect(within(money).getByRole("link", { name: "Yesterday · not reported yet" })).toHaveAttribute("href", "/financials");
    expect(container.querySelector("[data-home-visitors], [data-home-agents], [data-home-timeline], [data-executive-brief]")).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: "Recent activity" }));
    expect(container.querySelector('[data-stat="Visitors in the last 28 days"]')).toHaveAttribute("href", "/assets");

    expect(container.querySelector("[data-kpi-strip]")).toBeNull();
    expect(container.querySelector("[data-about]")).toBeNull();

    // The page ends on the last day drawn on a time axis.
    const regions = [...container.querySelectorAll("[data-home-brief] section[aria-label], [data-home-brief] section[aria-labelledby]")];
    expect(regions.at(-1)).toHaveAttribute("data-home-timeline");
    expect(screen.getByRole("heading", { name: "Problems and activity" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Problems and activity" })).toHaveTextContent("Last 24 hours");

    expect(container.querySelector("[data-incident-list]")).toBeNull();
    expect(screen.getByRole("link", { name: "All decisions →" })).toHaveAttribute("href", "/tasks?view=waiting");
    expect(screen.getByRole("link", { name: "All products →" })).toHaveAttribute("href", "/assets");
  });

  it("opens all retained problems at a bookmarked destination", () => {
    payload.attention = Array.from({ length: 5 }, (_, index) => alert({ id: index + 1, severity: "error" }));
    const { container } = renderHome("/?period=2026-07#home-problems");
    expect(incidentKeys(container)).toHaveLength(5);
    expect(screen.getByRole("link", { name: "All alerts →" })).toHaveAttribute("href", "/alerts");
    expect(document.activeElement).toBe(container.querySelector("#home-problems"));
  });

  it("opens a bookmarked activity destination with a legacy preference", () => {
    const view = "delivery";
    storeView(view);
    payload.attention = [alert({ severity: "error" })];
    const { container } = renderHome("/#home-timeline");
    const timeline = container.querySelector('[data-home-timeline]')!;
    expect(document.activeElement).toBe(timeline);
    expect(timeline.querySelector('[data-span^="alert-1:"]')).not.toBeNull();
    expect(JSON.parse(window.localStorage.getItem(storageKey("view"))!)).toEqual({ view, focus: [] });
  });

  it("includes a hidden asset's recent change at a bookmarked activity destination", () => {
    withSecondSite();
    payload.dashboard = { ...SEEDED_DASHBOARD, sites: { "meadow.example": { list: false } } };
    payload.attention = [alert({ severity: "error" })];
    const { container } = renderHome("/?period=2026-07#home-timeline");
    expect(container.querySelector('[data-home-timeline] [data-span="alert-1:meadow.example"]')).not.toBeNull();
    expect(container.querySelectorAll("[data-portfolio-row]")).toHaveLength(1);
  });

  // On the first days of a month the payload falls back to the latest month
  // that has ledger rows, and the money names that month.
  it("names the fallback month on the money hero and in the answer when the newest ledger rows are not this month's", () => {
    payload.portfolio = { ...POPULATED_PORTFOLIO, period: "2026-08", periodIsCurrent: false,
      wallRevenueUsd: { forecast: 45, booked: 12 } };
    const { container } = renderHome();
    expect(container.querySelector("[data-money-hero]")).toHaveAccessibleName("Revenue, August 2026");
    expect(screen.getByRole("link", { name: /Excludes \$12 in confirmed revenue/ })).toHaveAttribute("href", "/financials?period=2026-08");
    expect(screen.queryByText("August 2026 · latest month on the ledger")).toBeNull();
    const tv = renderWall().container.querySelector("[data-wall-revenue]");
    expect(tv).toHaveAccessibleName("August 2026 estimated revenue");
    expect(tv).toHaveTextContent("Excludes $12 confirmed");
    expect(monthFigure(payload.portfolio, [], { failed: [], through: null, waiting: [] })).toMatchObject({ value: "$45", note: "Excludes $12 confirmed" });
  });

  describe("a month whose revenue was only partly read", () => {
    const estimates = { ...POPULATED_PORTFOLIO, booked: { currency: "USD", revenue: 0, cost: 0, net: 0 }, wallRevenueUsd: { forecast: 45, booked: 0 } };
    const short = (over: Partial<UnreadRevenue> = {}): UnreadRevenue => ({
      asset: "meadow.example", product: "Meadow Board", source: "mediavine-journey", provider: "mediavine", timeZone: "UTC",
      through: "2026-07-26", due: "2026-07-28", gaps: [], late: true, ...over,
    });
    const GAP = { through: "2026-07-28", gaps: ["2026-07-10"], late: false };
    function mediavineAnswers(state: "healthy" | "failing") {
      const at = "2026-07-27T12:00:00.000Z";
      reads.providers = { generatedAt: at, keyPresent: true, keyReason: null, blockers: [], providers: [{
        provider: INTEGRATION_PROVIDERS.find((entry) => entry.id === "mediavine")!, assets: [],
        credential: { provider: "mediavine", source: "store", fields: [], assetsHeld: [], missingFields: [], auth: null, metadata: null,
          keyVersion: 1, createdAt: at, updatedAt: at, lastUsedAt: at, lastOkAt: at, lastError: null },
      }] };
      reads.health = { generatedAt: "2026-07-29T12:05:00.000Z", available: true, events: [], items: [{
        id: "mediavine", provider: "mediavine", capability: "mediavine-revenue", label: "Daily revenue", asset: "meadow.example", detail: null,
        report: null, reportDate: null, state, lastAttemptAt: "2026-07-29T12:00:00.000Z", lastSuccessAt: at, nextAttemptAt: null,
        failure: state === "failing" ? "network" : null, code: state === "failing" ? "network" : null, action: "Review.", coverage: "monitored",
      }] };
    }
    const hero = (container: HTMLElement) => container.querySelector<HTMLElement>("[data-money-hero]")!;
    const problems = (container: HTMLElement) => container.querySelector<HTMLElement>("#home-problems")!;

    it("shows a dash over a gap and names the source once, in the problem list", () => {
      payload.portfolio = { ...estimates, unreadRevenue: [short(GAP)] };
      mediavineAnswers("healthy");
      const { container } = renderHome();
      expect(hero(container).querySelector("[data-money-figure]")).toHaveTextContent("—Total unknown");
      expect(hero(container)).not.toHaveTextContent(/\$45|Mediavine/);
      expect(within(hero(container)).getByRole("link", { name: "See the problem" })).toHaveAttribute("href", "/#home-problems");
      expect(within(problems(container)).getByRole("link", { name: /Mediavine revenue missing for Jul 10/ })).toHaveAttribute("href", "/assets/meadow.example/sources");
      expect(container.textContent!.match(/Mediavine/g)).toHaveLength(1);
    });

    it("keeps the total through its last day while the newest days are not published yet", () => {
      payload.portfolio = { ...estimates, unreadRevenue: [short()] };
      mediavineAnswers("healthy");
      const { container } = renderHome();
      expect(hero(container).querySelector("[data-money-figure]")).toHaveTextContent("$45estimated · through Jul 26");
      expect(problems(container)).toBeNull();
    });

    it("shows a dash when the newest days are missing because the source fails", () => {
      payload.portfolio = { ...estimates, unreadRevenue: [short()] };
      mediavineAnswers("failing");
      const { container } = renderHome();
      expect(hero(container).querySelector("[data-money-figure]")).toHaveTextContent("—Total unknown");
      expect(problems(container)).toHaveTextContent(/Mediavine revenue failing — last day Jul 26/);
    });

    it("keeps the confirmed total of a booked month, and the confirmed part of an estimated one", () => {
      payload.portfolio = { ...POPULATED_PORTFOLIO, wallRevenueUsd: { forecast: null, booked: 100 }, unreadRevenue: [short(GAP)] };
      const booked = renderHome();
      expect(hero(booked.container).querySelector("[data-money-figure]")).toHaveTextContent("$100confirmed");
      booked.unmount();
      payload.portfolio = { ...estimates, wallRevenueUsd: { forecast: 45, booked: 12 }, unreadRevenue: [short(GAP)] };
      const mixed = hero(renderHome().container);
      expect(mixed.querySelector("[data-money-figure]")).toHaveTextContent("—Total unknown");
      expect(within(mixed).getByRole("link", { name: "$12 in confirmed revenue" })).toHaveAttribute("href", "/financials?period=2026-07");
    });

    it("names every product and source the month waits for beside Portfolio's dash", () => {
      const note = (...unread: UnreadRevenue[]) => monthFigure(estimates, [], readRevenue(unread, NO_READS, Date.parse("2026-07-29T12:05:00.000Z")));
      const second = { asset: "northwind.example", product: "Northwind" };
      expect(note(short(GAP))).toMatchObject({ value: "—", note: "Meadow Board · Mediavine missing for Jul 10" });
      expect(note(short(GAP), short({ ...GAP, ...second }))).toMatchObject({ value: "—", note: "Meadow Board and Northwind · Mediavine missing for Jul 10" });
      expect(note(short(GAP), short({ ...GAP, ...second, gaps: ["2026-07-12"] })))
        .toMatchObject({ value: "—", note: "Meadow Board · Mediavine missing for Jul 10; Northwind · Mediavine missing for Jul 12" });
      expect(note(short(GAP), short({ ...GAP, source: "mediavine-second" }))).toMatchObject({ note: "Meadow Board · Mediavine missing for Jul 10" });
    });

    it("changes nothing on the TV", () => {
      mediavineAnswers("failing");
      payload.portfolio = estimates;
      const before = renderWall();
      const drawn = before.container.innerHTML;
      before.unmount();
      payload.portfolio = { ...estimates, unreadRevenue: [short(GAP)] };
      const operator = payload.operator!;
      payload.operator = { ...operator, unreadProjects: ["Meadow Board"] };
      try { expect(renderWall().container.innerHTML).toBe(drawn); }
      finally { payload.operator = operator; }
    });
  });

  it("carries no clock, countdown, meeting, asset card or attention table", () => {
    const { container } = renderHome();
    expect(screen.queryByText("Local time")).toBeNull();
    expect(screen.queryByText("Team offsite - August 2026")).toBeNull();
    expect(screen.queryByRole("button", { name: "Configure" })).toBeNull();
    expect(container.querySelector("[data-strip-meeting]")).toBeNull();
    expect(container.querySelector("[data-property-grid]")).toBeNull();
    expect(container.querySelector("[data-property-card]")).toBeNull();
    expect(container.querySelector("table")).toBeNull();
    expect(screen.queryByRole("button", { name: "Mark alert read" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Resolve alert" })).toBeNull();
  });

  it("counts backups failing two nights as one broken thing and lists it under Problems", () => {
    const now = Date.parse("2026-07-29T12:05:00.000Z");
    payload.system = { ...SEEDED_SYSTEM, scheduledLanes: [backupLane(now, 1, backupNight(now, 1))] };
    const oneNight = renderHome();
    expect(oneNight.container.querySelector("[data-home-health]")).toBeNull();
    expect(incidentKeys(oneNight.container)).not.toContain("system-backups-failing");
    oneNight.unmount();

    payload.system = { ...SEEDED_SYSTEM, scheduledLanes: [backupLane(now, 12, backupNight(now, 12))] };
    const { container } = renderHome();
    expect(incidentKeys(container)).toContain("system-backups-failing");
    const link = container.querySelector('[data-incident="system-backups-failing"] a')!;
    expect(link).toHaveAttribute("href", "/health");
    expect(link).toHaveAccessibleName(/Backups/);
  });

  it("ranks errors above warnings and bounds the Problems preview to three links", () => {
    payload.attention = Array.from({ length: 7 }, (_, index) =>
      alert({
        id: index + 1,
        message: index === 6 ? "A long problem title ".repeat(40) : `Alert ${index + 1}`,
        severity: index % 2 === 0 ? "error" : "warn",
        firedAt: `2026-07-2${index + 1}T09:00:00.000Z`,
        firstFiredAt: `2026-07-2${index + 1}T09:00:00.000Z`,
      }),
    );
    const { container } = renderHome();
    const list = container.querySelector<HTMLElement>("[data-incident-list]")!;
    expect(list).toHaveTextContent("4 broken3 at risk");
    expect(incidentKeys(container)).toEqual(["alert-7", "alert-5", "alert-3"]);
    expect(list).toHaveTextContent("Showing 3 of 7 problems");
    expect(within(list).queryAllByRole("button")).toHaveLength(0);
    const first = list.querySelector('[data-incident="alert-7"] a')!;
    expect(first).toHaveAttribute("href", "/assets/meadow.example");
    const title = within(first as HTMLElement).getByText(/A long problem title/);
    expect(title).toHaveTextContent("A long problem title ".repeat(40).trim());
    expect(title).toHaveAttribute("title", "A long problem title ".repeat(40).trim());
    expect(within(list).getByRole("link", { name: "All alerts →" })).toHaveAttribute("href", "/alerts");
  });

  it("keeps source failures in Problems when the Data sources module is absent", () => {
    googleAnswers([{ capability: "ga4-daily", state: "failing" }]);
    const ga4: CardDataSource = { id: "ga4", label: "Google Analytics", state: "live", observedAt: "2026-07-29T12:00:00Z", verification: { kind: "collection-success", laneId: "ga4" } };
    payload.assets = [{ ...SEEDED_ASSETS[0]!, dataSources: [ga4] }];
    payload.attention = [alert({ id: 5, severity: "warn" })];
    const { container } = renderHome();
    expect(container.querySelector("[data-home-health]")).toBeNull();
    expect(incidentKeys(container)).toEqual(["source-ga4", "alert-5"]);
    expect(container.querySelector('[data-incident="source-ga4"] a')).toHaveAttribute("href", "/assets/meadow.example/sources");
  });

  it("opens an overdue review's task from its problem row", () => {
    payload.assets = [{ ...SEEDED_ASSETS[0]!, latestPanelDate: "2026-07-20",
      panelReview: { taskId: "md-4a2", panelDate: "2026-07-20", dueAt: "2026-07-22T00:00:00.000Z", status: "open", closedAt: null, panel: true } }];
    payload.attention = [];
    const { container } = renderHome();
    expect(container.querySelector('[data-incident="review-meadow.example"] a')).toHaveAttribute("href", "/tasks/md-4a2?project=meadow.example");
  });

  /** A site with no number yet opens on its Data sources, as the sidebar sends it. */
  it("opens an asset with no number yet on its Data sources from its problem row", () => {
    const empty = { series: [], provisionalFrom: null, collectedAt: null, timeZoneChanges: [] };
    payload.assets = [...SEEDED_ASSETS, { ...SEEDED_ASSETS[0]!, id: "fresh.example", displayName: "Fresh Example",
      pulseReceivedAt: null, firstReportAt: null, activeUsers: empty, searchClicks: empty,
      netByMonth: [], booked: { currency: 'USD', revenue: 0, cost: 0, net: 0 }, forecast: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
      dailyRevenue: undefined, dataSources: [], work: null,
    }];
    payload.attention = [alert({ id: 4, asset: "fresh.example", assetDisplayName: "Fresh Example" })];

    const { container } = renderHome();
    expect(container.querySelector('[data-incident="alert-4"] a')).toHaveAttribute("href", "/assets/fresh.example/sources");
  });

  /** One fact about four sites is one problem, and the way through is `/alerts`. */
  it("lists assets that have never reported as ONE problem, pointing at Alerts", () => {
    payload.attention = [
      alert({
        id: 31, asset: "ferns.example", assetDisplayName: "Fern Index", severity: "error",
        ruleId: "ingest-freshness", ruleInputs: { rule: "ingest-freshness", state: "never-reported" },
        occurrences: 4, firstFiredAt: "2026-07-05T09:00:00.000Z",
        members: [
          { id: 31, asset: "ferns.example", assetDisplayName: "Fern Index", firedAt: "2026-07-05T09:00:00.000Z" },
          { id: 32, asset: "puffin.example", assetDisplayName: "Puffin Post", firedAt: "2026-07-06T09:00:00.000Z" },
          { id: 33, asset: "acorn.example.net", assetDisplayName: "Acorn Atlas", firedAt: "2026-07-07T09:00:00.000Z" },
          { id: 34, asset: "pebble.example", assetDisplayName: "Pebble Works", firedAt: "2026-07-08T09:00:00.000Z" },
        ],
      }),
    ];

    const { container } = renderHome();
    const list = container.querySelector<HTMLElement>("[data-incident-list]")!;
    const rows = list.querySelectorAll<HTMLElement>("[data-incident]");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent("Four products have no nightly reports");
    expect(rows[0]!.textContent).not.toContain("recurred");
    expect(rows[0]!.querySelector("a")).toHaveAttribute("href", "/alerts");
  });

  it("shows the last 28 completed days' visitors beside the money, with each asset's contributions", () => {
    const days = Array.from({ length: 30 }, (_, index) => ({ t: new Date(Date.UTC(2026, 6, index + 1)).toISOString().slice(0, 10), v: index === 29 ? 9999 : 100 }));
    payload.assets = [
      { ...SEEDED_ASSETS[0]!, activeUsers: { series: days.slice(2), contextSeries: days.slice(0, 2), provisionalFrom: "2026-07-30", collectedAt: null, timeZoneChanges: [] } },
      { ...SEEDED_ASSETS[0]!, id: "second.example", displayName: "Second Site", activeUsers: { series: days.slice(0, 28).map((day) => ({ ...day, v: 50 })), provisionalFrom: null, collectedAt: null, timeZoneChanges: [] } },
    ];

    const { container } = renderHome("/#home-timeline");
    const tile = container.querySelector<HTMLElement>('[data-stat="Visitors in the last 28 days"]')!;
    expect(tile.querySelector("[data-stat-figure]")).toHaveTextContent("4,150");
    expect(within(tile).getByRole("img", { name: /^Daily visitors, last 28 days, Jul 2 to Jul 29/ })).toBeInTheDocument();
    expect(tile.querySelectorAll("[data-bar]")).toHaveLength(28);
    expect(tile.querySelector('[data-bar="2026-07-29"]')).toHaveAttribute("data-state", "partial");
    expect(tile.querySelectorAll('[data-bar="2026-07-28"] [data-contributor]')).toHaveLength(2);
    expect(tile.querySelector("[data-bar-legend]")).toHaveTextContent("Second Site");
    // One site's newest day is not in yet: the sum stands through the last day both have.
    expect(tile).toHaveTextContent(/Daily counts added through Jul 28$/);
    expect(tile).not.toHaveTextContent("vs a week before");
  });

  it("adds an archived product's visitors and waits for no more of them", () => {
    const days = (count: number) => Array.from({ length: count }, (_, index) => ({ t: new Date(Date.UTC(2026, 6, index + 1)).toISOString().slice(0, 10), v: 10 }));
    const users = (series: { t: string; v: number }[]) => ({ series, provisionalFrom: null, collectedAt: null, timeZoneChanges: [] });
    payload.assets = [
      { ...SEEDED_ASSETS[0]!, activeUsers: users(days(28)) },
      { ...SEEDED_ASSETS[0]!, id: "second.example", displayName: "Second Site", status: "retired", activeUsers: users(days(20).filter((day) => day.t !== "2026-07-10")) },
    ];
    const { container } = renderHome("/#home-timeline");
    const tile = container.querySelector<HTMLElement>('[data-stat="Visitors in the last 28 days"]')!;
    expect(tile.querySelector("[data-stat-figure]")).toHaveTextContent("470");
    expect(tile).toHaveTextContent(/Daily counts added through Jul 28$/);
  });

  it("waits for no more days of a product that stopped using Google Analytics", () => {
    const users = (count: number) => ({ provisionalFrom: null, collectedAt: null, timeZoneChanges: [],
      series: Array.from({ length: count }, (_, index) => ({ t: new Date(Date.UTC(2026, 6, index + 1)).toISOString().slice(0, 10), v: 10 })) });
    payload.assets = [
      { ...SEEDED_ASSETS[0]!, activeUsers: users(28) },
      { ...SEEDED_ASSETS[0]!, id: "second.example", displayName: "Second Site", activeUsers: users(20),
        dataSources: [{ id: "ga4", label: "Google Analytics", state: "skipped", observedAt: null }] },
    ];
    const { container } = renderHome("/#home-timeline");
    expect(container.querySelector('[data-stat="Visitors in the last 28 days"]')).toHaveTextContent(/480.*Daily counts added through Jul 28$/);
  });

  it("gives every asset one row with its health word, in seed order, that opens its page", () => {
    withSecondSite();
    payload.attention = [alert({ id: 9, severity: "error" })];

    const { container } = renderHome();
    const rows = [...container.querySelectorAll<HTMLElement>("[data-portfolio-row]")];
    expect(rows.map((row) => row.getAttribute("data-portfolio-row"))).toEqual(["meadow.example", "second.example"]);
    expect(rows[0]).toHaveTextContent("Off track");
    expect(rows[1]).toHaveTextContent("On track");
    expect(within(rows[0]!).getByRole("link", { name: /Meadow Board/ })).toHaveAttribute("href", "/assets/meadow.example");
    expect(rows[0]).toHaveTextContent("no visitors reported");
    expect(container.querySelector("[data-home-health]")).toBeNull();
    expect(container.querySelector("[data-home-overview]")?.nextElementSibling).toHaveAttribute("data-home-sites");
    expect(container.textContent).not.toContain("Automation enabled");
    expect(container.textContent).not.toContain("12 open");
  });

  // Archived sites contribute neither rows nor problems, including saved list overrides.
  it("keeps archived assets out of rows and counts despite saved visibility", () => {
    withSecondSite();
    payload.assets = [...payload.assets, { ...SEEDED_ASSETS[0]!, id: "old.example", displayName: "Old Example", status: "retired", work: null }];
    payload.attention = [alert({ id: 9, severity: "error" }), alert({ id: 10, severity: "error", asset: "old.example", assetDisplayName: "Old Example" })];
    const rows = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>("[data-portfolio-row]")];

    const hidden = renderHome();
    expect(rows(hidden.container).map((row) => row.getAttribute("data-portfolio-row"))).toEqual(["meadow.example", "second.example"]);
    expect(incidentKeys(hidden.container)).toEqual(["alert-9"]);
    hidden.unmount();

    payload.dashboard = { ...SEEDED_DASHBOARD, sites: { "old.example": { list: true } } };
    const shown = renderHome();
    expect(rows(shown.container).some(row => row.getAttribute("data-portfolio-row") === "old.example")).toBe(false);
  });

  // Hiding a site from Home takes its rows away, never its problems: a source
  // failing on a hidden site is listed, because no grid row draws it.
  it("leaves an asset whose Home and Portfolio switch is off out of its rows, and still lists its problems", () => {
    googleAnswers([{ capability: "ga4-daily", state: "failing" }]);
    const ga4: CardDataSource = { id: "ga4", label: "Google Analytics", state: "live", observedAt: "2026-07-29T12:00:00Z", verification: { kind: "collection-success", laneId: "ga4" } };
    withSecondSite();
    payload.assets = [{ ...payload.assets[0]!, dataSources: [ga4] }, payload.assets[1]!];
    payload.attention = [alert({ id: 9, severity: "error" })];
    payload.dashboard = { ...SEEDED_DASHBOARD, sites: { "meadow.example": { list: false } } };

    const { container } = renderHome();
    expect([...container.querySelectorAll("[data-portfolio-row]")].map((row) => row.getAttribute("data-portfolio-row"))).toEqual(["second.example"]);
    expect(container.querySelector("[data-home-health]")).toBeNull();
    expect(container.querySelector('[data-lane="meadow.example"]')).toBeNull();
    expect(incidentKeys(container)).toEqual(expect.arrayContaining(["alert-9", expect.stringMatching(/^source-/u)]));
    expect(container.querySelector("[data-portfolio-census]")).toBeNull();
  });
});

describe("Home — Today", () => {
  function portfolio() {
    const projects = Array.from({ length: 16 }, (_, i) => project(`Product ${i + 1}`, []));
    const first = waiting({ id: "md-change", issueType: "gate", parent: "md-layout", choices: {
      question: "Move the map?",
      options: [{ key: "a", label: "Try it for four weeks", recommended: true, detail: "Hikers see the route first." },
        { key: "b", label: "Keep the directions first" }],
    } });
    projects[0] = project("Hiking", [first, waiting({ id: "md-other", priority: 2, parent: first.parent })]);
    projects[1] = project("Papers", [waiting({ id: "pw-rename", title: "Change the welcome message?", priority: 0 })]);
    payload.assets = projects.map((project, index) => {
      project.asset = index === 0 ? "meadow.example" : `product-${index}.example`;
      return { ...SEEDED_ASSETS[0]!, id: project.asset, displayName: project.name, work: null };
    });
    return projects;
  }
  it("offers no approval or maintenance to choose for and uses only recent measured results", async () => {
    withSecondSite();
    const projects = portfolio();
    projects[0]!.ready = [
      waiting({ title: "Keep backups running", issueType: "chore", priority: 1 }),
      waiting({ title: "Rebuild search", issueType: "feature", assignee: "agent" }),
      waiting({ title: "Try a saved map", issueType: "feature", id: "md-saved" }),
    ];
    const latest = { id: "watch-1", ref: "Save a paper", outcome: "inconclusive" as const,
      closedAt: "2026-07-27T10:00:00Z", nextCheckDate: null };
    payload.assets[1]!.watches = { open: 0, latest };
    payload.assets[2]!.watches = { open: 0, latest: { ...latest, id: "watch-2", ref: "Earlier trial", closedAt: "2026-06-20T10:00:00Z" } };
    workState.data = workPayload(projects);
    vi.stubGlobal("fetch", async (request: Request | string) => {
      const id = /\/api\/assets\/([^?/]+)/u.exec(String(request instanceof Request ? request.url : request))?.[1];
      if (!id) return new Response("{}", { status: 500 });
      const overview = everyTabPayload();
      Object.assign(overview, { asset: { ...overview.asset, id }, executive: null, handoffTasks: [] });
      overview.flags.open = [];
      overview.watches.open = [];
      return Response.json(viewOf(overview, "overview"));
    });
    const home = renderHome();
    const summary = screen.getByText("Weekly review");
    fireEvent.click(summary);
    const review = summary.closest("details")!;
    expect(await within(review).findByRole("link", { name: "Try a saved map" })).toHaveAttribute("href", "/tasks/md-saved?project=meadow.example");
    expect(within(review).getAllByRole("heading", { level: 3 }).map(heading => heading.textContent)).toEqual(["What we learned", "Try a saved map"]);
    expect(review).toHaveTextContent("“Keep backups running” comes first here. Necessary upkeep comes before improvements.");
    expect(review).toHaveTextContent("No clear result");
    expect(review).not.toHaveTextContent(/Earlier trial|Move the map|Rebuild search/u);
    home.unmount();
    workState.data = workPayload(projects, null);
    renderHome();
    const stale = screen.getByText("Weekly review").closest("details")!;
    expect(stale).toHaveTextContent("No clear result");
    expect(stale.querySelector("button")).toBeNull();
  });

  it("shows one request, groups its siblings and leaves the verified choice on the task", () => {
    withSecondSite();
    payload.attention = [];
    workState.data = workPayload(portfolio());
    const { container } = renderHome();
    const focus = container.querySelector("#today-title")!.closest("section")!;
    expect(container.querySelectorAll("[data-portfolio-row]")).toHaveLength(16);
    expect(focus).toHaveTextContent("Move the map?");
    expect(focus).toHaveTextContent("Hikers see the route first.");
    expect(focus.querySelector("details a")).toHaveAttribute("href", "/tasks/md-other?project=meadow.example");
    expect(focus.querySelector("a")).toHaveAttribute("href", "/tasks/md-change?project=meadow.example");
    fireEvent.click(within(focus).getByRole("button", { name: "Leave pending" }));
    expect(focus.querySelector("a")).toHaveAttribute("href", "/tasks/pw-rename?project=product-1.example");
    expect(panelFor("Decisions").querySelector('[data-queue-item="md-change"]')).not.toBeNull();
    fireEvent.click(within(focus).getByRole("button", { name: "Show pending again" }));
    expect(focus.querySelector("a")).toHaveAttribute("href", "/tasks/md-change?project=meadow.example");
  });
  it("offers connection and diagnostic links without replacing the current decision", async () => {
    withSecondSite();
    payload.attention = [];
    workState.data = workPayload(portfolio());
    const { container } = renderHome();
    const first = () => container.querySelector("section[aria-labelledby='today-title'] a")?.getAttribute("href");
    const before = first();
    const help = screen.getByRole("button", { name: "Help" });
    fireEvent.click(help);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("link", { name: "Integrations" })).toHaveAttribute("href", "/integrations");
    expect(within(dialog).getByRole("link", { name: "System health" })).toHaveAttribute("href", "/health");
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(help).toHaveFocus());
    expect(first()).toBe(before);
  });
  it("distinguishes a quiet portfolio from a partly observed one", () => {
    withSecondSite();
    payload.attention = [];
    const projects = portfolio().map(({ name, asset }) => ({ ...project(name, []), asset }));
    workState.data = workPayload(projects);
    const home = renderHome();
    expect(home.container.querySelector("[data-incident-list]")).toBeNull();
    const focus = home.container.querySelector("#today-title")!.closest("section")!;
    expect(focus.querySelector("a, button")).toBeNull();
    home.unmount();
    projects[15]!.ok = false;
    workState.data = workPayload(projects);
    const partial = renderHome();
    expect(partial.container.querySelector("#today-title")!.closest("section")!.querySelector("a")).toHaveAttribute("href", "/tasks?view=waiting");
  });
  it("sends an urgent failure ahead of the queue even with a stale task read", () => {
    withSecondSite();
    payload.attention = [alert({ id: 9, severity: "error" })];
    workState.data = workPayload(portfolio(), null);
    const { container } = renderHome();
    const focus = container.querySelector("#today-title")!.closest("section")!;
    expect(focus.querySelector("a")?.pathname).not.toMatch(/^\/tasks\/md-/u);
    expect(within(focus).getByRole("link", { name: "Review problem" })).toBeVisible();
  });
  it("offers a current read instead of a recommendation when the snapshot is stale", () => {
    withSecondSite();
    payload.attention = [];
    workState.data = workPayload(portfolio(), "2026-07-29T00:00:00.000Z");
    const { container } = renderHome();
    const focus = container.querySelector("#today-title")!.closest("section")!;
    expect(focus.querySelector("a")).toHaveAttribute("href", "/tasks?view=waiting");
    expect(focus.querySelector("button")).toBeNull();
  });
});

describe("Home — Decide", () => {
  it("returns from a decision to Home with the current query parameters", () => {
    workState.data = workPayload([project("Meadow Board", [waiting({ id: "md-return", title: "Review the change" })])]);
    function NavigationState() {
      return <output data-testid="navigation-state">{JSON.stringify(useLocation().state)}</output>;
    }
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter initialEntries={["/?range=7"]}>
      <HomeRoute /><NavigationState />
    </MemoryRouter></QueryClientProvider>);
    fireEvent.click(within(panelFor("Decisions")).getByRole("link", { name: "Review the change" }));
    expect(screen.getByTestId("navigation-state")).toHaveTextContent('"returnTo":"/?range=7"');
  });

  it("puts an open gate above a higher-priority ask and links each to its task", () => {
    workState.data = workPayload([
      project("Meadow Board", [waiting({ id: "md-9k1", priority: 0, title: "Top-priority ask" })]),
      project("System", [waiting({ id: "ro-3z7", priority: 3, issueType: "gate", title: "Approve the spend cap" })]),
    ]);

    renderHome();

    const rows = within(panelFor("Decisions")).getAllByRole("listitem");
    // A gate holds work out of the ready queue, so it leads regardless of its
    // own priority band.
    expect(rows.map((row) => row.getAttribute("data-queue-item"))).toEqual(["ro-3z7", "md-9k1"]);
    expect(rows[0]).toHaveTextContent("Approve the spend cap");
    expect(rows[0]).toHaveTextContent("Approval · System");
    expect(rows[0]!.textContent).not.toContain("· gate");
    expect(rows[0]!.textContent).not.toContain("ro-3z7");
    expect(within(rows[0]!).queryAllByRole("button")).toHaveLength(0);
    expect(within(rows[0]!).getByRole("link")).toHaveAttribute("href", "/tasks/ro-3z7?project=system");
    expect(rows[1]).toHaveTextContent("Top-priority ask");
    expect(rows[1]).toHaveTextContent(/Question · /);
    expect(within(rows[1]!).queryAllByRole("button")).toHaveLength(0);
    expect(screen.getByRole("link", { name: "Review one at a time" })).toHaveAttribute("href", "/tasks/focus");
  });

  it("tells an empty inbox apart from an inbox it has never seen", () => {
    workState.data = workPayload([project("Meadow Board", [])]);
    const clear = renderHome();
    expect(clear.container.querySelector("[data-decision-queue]")).toBeNull();
    expect(screen.getByRole("heading", { name: "Nothing needs your decision" })).toBeInTheDocument();
    clear.unmount();

    workState.data = workPayload([project("Meadow Board", [])], null);
    renderHome();
    expect(screen.getByText("No tasks read yet.")).toBeInTheDocument();
    expect(screen.queryByText("Nothing to decide.")).toBeNull();
  });

  it("counts 100+ waiting requests and shows the first three decisions with complete names", () => {
    const longTitle = "Approve this detailed change ".repeat(40);
    const capped = project("Meadow Board", Array.from({ length: 110 }, (_, index) =>
      waiting({ id: `md-${index}`, title: index === 0 ? longTitle : `Request ${index + 1}` }),
    ));
    capped.counts.waiting = 120;
    workState.data = workPayload([capped]);
    renderHome();
    const panel = panelFor("Decisions");
    expect(within(panel).getByText("120")).toBeVisible();
    const rows = within(panel).getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    const title = within(rows[0]!).getByRole("link");
    expect(title).not.toHaveClass("line-clamp-2");
    expect(title).toHaveTextContent(longTitle.trim());
    expect(title).toHaveAttribute("title", longTitle);
    expect(within(panel).queryAllByRole("button")).toHaveLength(0);
    expect(within(panel).getByRole("link", { name: "All decisions →" })).toHaveAttribute("href", "/tasks?view=waiting");
  });

  it("shows a dash for the decision total when a project is unread, lists the rows it read and names the project once", () => {
    const unread = project("Unread project", []);
    unread.ok = false;
    unread.counts.waiting = null;
    workState.data = workPayload([project("Meadow Board", [waiting()]), unread]);
    const { container } = renderHome();
    const panel = panelFor("Decisions");
    expect(panel.querySelector("[data-queue-total]")).toHaveTextContent(/^—Total unknown$/);
    expect(within(panel).getAllByRole("listitem")).toHaveLength(1);
    expect(panel).not.toHaveTextContent(/at least|partial read|count unknown|Nothing to decide/);
    const problem = within(container.querySelector<HTMLElement>("#home-problems")!).getByRole("link", { name: /Tasks could not be read/ });
    expect(problem).toHaveAttribute("href", "/settings/task-projects");
    expect(container.querySelector("#home-problems")!.textContent!.match(/Unread project/g)).toHaveLength(1);
    // The read is a minute old; the failure can be a week old.
    expect(container.querySelector("#home-problems")).toHaveTextContent("?");
  });

  it("shows a dash and names the projects when Ntasks refused them all", () => {
    workState.data = { ...workPayload([]), refusedProjects: ["Meadow Board", "Northwind"] };
    const { container } = renderHome();
    expect(panelFor("Decisions").querySelector("[data-queue-total]")).toHaveTextContent(/^—Total unknown$/);
    expect(container.querySelector("#home-problems")).toHaveTextContent(/Tasks could not be readMeadow Board and Northwind/);
  });

  it("keeps the projects the last read could not count when the task read itself fails", () => {
    const operator = payload.operator!;
    payload.operator = { ...operator, unreadProjects: ["Meadow Board"] };
    workState.data = undefined;
    workState.isError = true;
    try { expect(renderHome().container.querySelector("#home-problems")).toHaveTextContent(/Tasks could not be readMeadow Board/); }
    finally { payload.operator = operator; workState.isError = false; }
  });

  it("labels the last update without claiming when the wait started", () => {
    workState.data = workPayload([project("Meadow Board", [waiting({ updatedAt: "2026-07-01T12:05:00.000Z" })])]);
    renderHome();
    const panel = panelFor("Decisions");
    expect(panel.querySelector("button button, a button")).toBeNull();
    const row = within(panel).getByRole("listitem");
    expect(row).toHaveTextContent("Updated 28d ago");
  });

  it.each(["failed project", "unmeasured inbox", "no projects", "stale snapshot", "failed refresh"])(
    "does not claim a clear inbox after a %s",
    (failure) => {
      const emptyProject = project("Meadow Board", []);
      if (failure === "failed project") emptyProject.ok = false;
      if (failure === "unmeasured inbox") emptyProject.counts.waiting = null;
      workState.data = workPayload(failure === "no projects" ? [] : [emptyProject],
        failure === "stale snapshot" ? "2026-07-29T11:00:00.000Z" : undefined);
      workState.isError = failure === "failed refresh";
      renderHome();
      const panel = panelFor("Decisions");
      expect(panel).not.toHaveTextContent("Nothing to decide.");
      expect(panel).toHaveTextContent(/not fully read|unknown/);
      expect(panel.textContent!.match(/outdated/g)?.length ?? 0).toBeLessThanOrEqual(1);
    },
  );

  it("names a stale count outdated, once, beside the count", () => {
    workState.data = workPayload([project("Meadow Board", [waiting()])], "2026-07-29T11:00:00.000Z");
    renderHome();
    const panel = panelFor("Decisions");
    expect(panel).toHaveTextContent("1 · outdated");
    expect(panel.textContent!.match(/outdated/g)).toHaveLength(1);
  });

  it("adds nothing up when one project is unreadable", () => {
    const known = project("Meadow Board", [waiting()]);
    known.counts.waiting = 12;
    const failed = project("System", []);
    failed.ok = false;
    failed.counts.waiting = 99;
    workState.data = workPayload([known, failed]);
    renderHome();
    const panel = panelFor("Decisions");
    expect(panel.querySelector("[data-queue-total]")).toHaveTextContent(/^—Total unknown$/);
    expect(panel).not.toHaveTextContent(/12|111/);
  });

  it("keeps an authoritative nonzero queue visible even when no rows were captured", () => {
    const emptyPreview = project("Meadow Board", []);
    emptyPreview.counts.waiting = 12;
    workState.data = workPayload([emptyPreview]);
    renderHome();
    const panel = panelFor("Decisions");
    expect(within(panel).getByText("12")).toBeVisible();
    expect(panel).toHaveTextContent("No request details read.");
    expect(panel).not.toHaveTextContent("Nothing to decide.");
  });

  it("recovers from a failed initial read to an evidenced empty inbox", () => {
    workState.isError = true;
    const view = renderHome();
    expect(panelFor("Decisions")).toHaveTextContent("Could not read your tasks.");
    workState.isError = false;
    workState.data = workPayload([project("Meadow Board", [])]);
    view.rerender(homeTree());
    expect(view.container.querySelector("[data-decision-queue]")).toBeNull();
    expect(screen.getByRole("heading", { name: "Nothing needs your decision" })).toBeInTheDocument();
  });

  it("draws every row with the waiting mark at every priority, named by its kind", () => {
    workState.data = workPayload([
      project("System", [waiting({ id: "ro-3z7", priority: 3, issueType: "gate", title: "Approve the cap" })]),
      project("Meadow Board", [
        waiting({ id: "md-9k1", priority: 0, title: "Top-priority ask" }),
        waiting({ id: "md-2b4", priority: 1, title: "High-priority ask" }),
        waiting({ id: "md-7c3", priority: 2, title: "Default-priority ask" }),
      ]),
    ]);

    renderHome();

    const rows = within(panelFor("Decisions")).getAllByRole("listitem");
    const glyphs = rows.map((row) => row.querySelector("svg[data-task-status]")!);
    // Every row is waiting for you, whatever its priority: Precise's one mark
    // for it, the same as on the Tasks board.
    expect(glyphs.map((glyph) => glyph.getAttribute("data-task-status"))).toEqual(["waiting", "waiting", "waiting"]);
    // Never colour-only: each row's words say which kind it is.
    expect(rows.map((row) => row.textContent?.match(/Approval|Question/)?.[0])).toEqual(["Approval", "Question", "Question"]);
    expect(within(rows[0]!).queryAllByRole("button")).toHaveLength(0);
    expect(within(panelFor("Decisions")).queryAllByRole("button")).toHaveLength(0);
  });
});

describe("the nav's asset dot names its open alerts, never a bare severity", () => {
  it("reads '1 open error alert' and '2 open warning alerts' in its name and hover", () => {
    const saved = payload.assets;
    const [site] = saved;
    payload.assets = [
      { ...site!, id: "alpha.example", displayName: "Alpha", worstSeverity: "error", openError: 1, openWarn: 0 },
      { ...site!, id: "beta.example", displayName: "Beta", worstSeverity: "warn", openError: 0, openWarn: 2 },
      { ...site!, id: "gamma.example", displayName: "Gamma", worstSeverity: null, openError: 0, openWarn: 0 },
    ];
    try {
      const { container } = render(
        <MemoryRouter>
          <Sidebar theme="dark" onToggleTheme={() => {}} />
        </MemoryRouter>,
      );
      const dot = (id: string) => container.querySelector(`[data-nav-asset="${id}"] [role="img"]`);
      expect(dot("alpha.example")).toHaveAccessibleName("1 open error alert");
      expect(dot("alpha.example")).toHaveAttribute("title", "1 open error alert");
      expect(dot("beta.example")).toHaveAccessibleName("2 open warning alerts");
      expect(dot("beta.example")).toHaveAttribute("title", "2 open warning alerts");
      expect(dot("gamma.example")).toBeNull();
      expect(container.querySelector('[data-nav-asset="alpha.example"]')!.textContent).toBe("Alpha");
    } finally {
      payload.assets = saved;
    }
  });
});

describe("Home and Wall phase scoping", () => {
  it("sends the desk to Health, the page's own name and path", () => {
    // That nav is the shell's sidebar rather than Home's own header, and Home
    // must not carry a second copy of it.
    const shell = render(
      <MemoryRouter>
        <Sidebar theme="dark" onToggleTheme={() => {}} />
      </MemoryRouter>,
    );

    expect(screen.getByRole("link", { name: "System health" })).toHaveAttribute("href", "/health");
    expect(screen.queryByRole("link", { name: "Data sources" })).toBeNull();
    shell.unmount();

    renderHome();
    expect(screen.queryByRole("link", { name: "System health" })).toBeNull();
    expect(screen.queryByRole("link", { name: "TV dashboard" })).toBeNull();
  });

  // Unsaved placement has the ticker between Work and Portfolio.
  it("draws work and attention above assets beside revenue and the feed", () => {
    const { container } = renderWall();

    // Each widget sits in its slot, which is no box at the TV's width and
    // places it in the one column below it.
    const strip = container.querySelector("[data-wall-row='strip'] > [data-wall-slot] > [data-wall-strip]");
    expect(strip).not.toBeNull();
    const body = container.querySelector("[data-wall-row='body']")!;
    expect(body).toHaveAttribute("data-wall-row-height", "fill");
    expect(container.querySelector("[data-wall-loop], [data-wall-timeline]")).toBeNull();
    const business = body.querySelector(":scope > [data-wall-column='business']")!;
    const side = body.querySelector(":scope > [data-wall-column='side']")!;
    expect(business.querySelector("[data-wall-row='work'] > [data-wall-slot] > [data-wall-work]")).not.toBeNull();
    expect(business.querySelector("[data-wall-row='sites'] > [data-wall-slot] > [data-wall-sites]")).not.toBeNull();
    expect(side.querySelector("[data-wall-row='money'] > [data-wall-slot] > [data-wall-revenue]")).not.toBeNull();
    expect(business.querySelector("[data-wall-needs]")).not.toBeNull();
    expect(side.querySelector("[data-wall-needs]")).toBeNull();
    expect(side.querySelector("[data-wall-feed]")).not.toBeNull();
    expect(strip!.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(strip!.textContent).toContain("Team offsite - August 2026");
    expect(strip!.querySelector("[data-strip-meeting-distance]")).toHaveTextContent("25M left");
    expect(strip!.querySelector("[data-strip-meeting-cue]")).toHaveTextContent("Now");
    expect(strip!.querySelector("[data-strip-clock-group]")).not.toBeNull();
    expect(strip!.querySelector("[data-strip-agenda]")).not.toBeNull();
    expect(strip!.querySelector("[data-strip-countdown-value]")).not.toBeNull();
    expect(strip!.querySelector("[data-system-state]")).toBeNull();
    expect(business.querySelector("[data-wall-needs]")).toHaveTextContent("Task status unavailable");
    expect(container.querySelector(".wall-root")).toHaveClass("md:px-wall-inset-x", "md:py-wall-inset-y");
    expect(screen.queryByRole("button", { name: "Configure" })).not.toBeInTheDocument();
  });

  it("draws no header row: no Tasks legend, no Integrations link, no refresh age while polls succeed", () => {
    const { container } = renderWall();

    expect(container.querySelector("[data-wall-header]")).toBeNull();
    expect(container.querySelector("[data-work-flow-legend]")).toBeNull();
    // The work chart is the Wall's one task surface, in its own region.
    expect(container.querySelectorAll("[data-wall-work]")).toHaveLength(1);
    expect(container.textContent).not.toMatch(/View refreshed|Refreshed .* ago/);
    expect(container.querySelector("[data-strip-held]")).toBeNull();
    expect(screen.queryByText("Local time")).toBeNull();
    expect(container.querySelector("[data-attention-rail]")).toBeNull();
    expect(container.querySelector("[data-system-posture]")).toBeNull();
    expect(screen.queryByText("Monthly net")).toBeNull();
    expect(container.querySelectorAll('[data-widget-shell="frameless"]')).toHaveLength(0);
  });

  it("qualifies partial decision counts and withholds comparisons and the all-clear", () => {
    const prior = payload.operator;
    payload.operator = { ...prior!, waiting: 12, urgent: 1, projectCount: 2, measuredProjects: 1, urgentMeasuredProjects: 1 };
    try {
      const { container } = renderWall();
      const decisions = container.querySelector('[data-wall-work] [data-material-condition~="human-gates"]')!;
      expect(decisions.querySelector(".wall-metric-qualifier")).toHaveTextContent("At least");
      expect(decisions.querySelector(".wall-metric-value")).toHaveTextContent("12");
      expect(decisions).toHaveTextContent("at least 1 urgent");
      expect(decisions.querySelector(".wall-metric-movement")).toBeNull();
      const ticker = container.querySelector("[data-wall-needs]")!;
      expect(ticker).toHaveTextContent("Task status unavailable");
      expect(ticker).not.toHaveTextContent("Nothing needs attention");
    } finally {
      payload.operator = prior;
    }
  });

  it("cannot call the Wall calm while urgent human work exists", () => {
    const prior = payload.operator;
    payload.operator = {
      waiting: 12,
      urgent: 4,
      measuredProjects: 1,
      urgentMeasuredProjects: 1,
      projectCount: 1,
      capturedAt: "2026-07-29T12:04:50.000Z",
    };
    payload.attentionTasks = {
      items: Array.from({ length: 4 }, (_, index) => ({ id: `ro-urgent${index}`, title: `Urgent decision ${index + 1}`, asset: "meadow.example", priority: 1, ask: "answer" as const, updatedAt: "2026-07-29T12:04:50.000Z" })),
      capturedAt: "2026-07-29T12:04:50.000Z", measuredProjects: 1, projectCount: 1,
    };
    const { container } = renderWall();
    payload.operator = prior;

    const waiting = container.querySelector('[data-wall-work] [data-material-condition~="human-gates"]')!;
    expect(waiting).toHaveTextContent("12");
    expect(waiting).toHaveTextContent("4 urgent");
    const ticker = container.querySelector("[data-wall-needs]")!;
    for (let index = 1; index <= 4; index++) expect(ticker).toHaveTextContent(`Answer: Urgent decision ${index}`);
    expect(ticker).not.toHaveTextContent("Nothing needs attention");
  });

  it("keeps the strip's brand as its one Home link, with no strip controls", () => {
    const { container } = renderWall();

    const home = screen.getByRole("link", { name: "Notice home" });
    expect(home).toHaveAttribute("href", "/");
    expect(home.closest("[data-wall-strip]")).not.toBeNull();
    const strip = container.querySelector("[data-wall-strip]")!;
    expect(strip.querySelectorAll("a")).toHaveLength(1);
    expect(strip.querySelectorAll("button")).toHaveLength(0);
  });

  /** Absence is the render for an asset with no tracked SERP panel. Asserted
   * at route level because that is where a "nothing to review" placeholder
   * would appear on every card. */
  it("leaves no trace of a panel review on an asset that has no panel", () => {
    for (const Route of [HomeRoute, WallRoute]) {
      const { container, unmount } = render(
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter>
            <Route />
          </MemoryRouter>
        </QueryClientProvider>,
      );
      expect(container.querySelector("[data-panel-review]")).toBeNull();
      expect(container.querySelector('[aria-label*="SERP panel"]')).toBeNull();
      expect(container.textContent).not.toContain("SERP panel");
      unmount();
    }
  });

  it("puts the work on the Wall as a chart with no way into the tasks, and leaves the tasks themselves to the desk", () => {
    const wall = renderWall();
    // Portfolio carries the per-asset work counts beside the aggregate tiles.
    const work = wall.container.querySelector("[data-wall-work]")!;
    expect(work).not.toBeNull();
    const assetWork = wall.container.querySelector('[data-site-work="meadow.example"]')!;
    expect(assetWork.querySelector('[data-task-status="open"]')).toHaveTextContent("12");
    expect(assetWork.querySelector('[data-task-status="in-progress"]')).toHaveTextContent("2");
    expect(assetWork.querySelector('[data-task-status="blocked"]')).toHaveTextContent("1");
    // Counts only: no task's own words, and nothing to press through to them.
    expect(wall.container.textContent).not.toContain("Active bet");
    expect(wall.container.textContent).not.toContain("Homepage answer-card experiment");
    expect(wall.container.querySelector('a[href="/tasks"], a[href="/work"]')).toBeNull();
    expect(wall.container.querySelector("[data-wall-work] a, [data-wall-work] button")).toBeNull();
    wall.unmount();

    withSecondSite();
    const home = renderHome();
    expect(home.container.querySelector('a[href="/tasks?view=waiting"]')).not.toBeNull();
    expect(home.container.querySelector('a[href="/work"]')).toBeNull();
  });
});

/** A month with no ledger row is one quiet line on the TV while the rest of
 * the Wall draws; on Home the money gives its place to the visitors. */
describe("Portfolio card with no ledger row at all", () => {
  const nothing: PortfolioBand = { netTrendCurrency: 'USD', netTrendAllCurrency: 'USD',
    period: "2026-07",
    periodIsCurrent: true,
    booked: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
    forecast: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
    netTrend: [],
    netTrendAll: [],
    trendGranularity: "monthly",
    bookedDelta: null,
    residue: {
      booked: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
      forecast: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
    },
    firstRun: true,
    daysIn: 3,
  };

  it("is one quiet line on the Wall, and the rest of the surface is intact", () => {
    payload.portfolio = nothing;

    const { container } = renderWall();

    expect(container.querySelector("[data-wall-revenue]")).toHaveAttribute("data-wall-revenue", "none");
    expect(container.querySelector("[data-wall-revenue]")?.textContent).toBe("No revenue source");
    expect(
      screen.queryByText(/P&L starts with the first reconciled month/),
    ).not.toBeInTheDocument();
    for (const region of ["strip", "needs", "feed", "sites", "work"]) {
      expect(container.querySelector(`[data-wall-${region}]`)).not.toBeNull();
    }
  });

  it("draws no money on Home rather than a $0 nobody counted, and shows visitors once in the overview without a revenue source", () => {
    payload.portfolio = nothing;

    const { container } = renderHome("/#home-timeline");

    // No money hero, no revenue tile, no $0, and no estimate word over nothing.
    expect(container.querySelector("[data-money-hero]")).toBeNull();
    expect(container.querySelector('[data-stat="Revenue, yesterday"]')).toBeNull();
    expect(container.textContent).not.toContain("$0");
    expect(screen.queryByText(/· estimated|est\./)).toBeNull();
    // The overview retains one visitor card without a duplicate money lead.
    const visitors = container.querySelectorAll('[data-stat="Visitors in the last 28 days"]');
    expect(visitors).toHaveLength(1);
    expect(visitors[0]!.closest("[data-home-overview]")).not.toBeNull();
    expect(container.querySelector("[data-surface-hero]")).toBeNull();
  });

  it("brings the month's figure back on the first forecast-only row", () => {
    payload.portfolio = { ...nothing, forecast: { currency: 'USD', revenue: 45, cost: 0, net: 45 } };

    const { container } = renderWall();

    const revenue = container.querySelector("[data-wall-revenue]")!;
    expect(revenue.querySelector("[data-revenue-figure]")?.textContent).toBe("$45");
    expect(revenue.querySelector("h3")).toHaveTextContent("estimated revenue");
    expect(revenue.querySelector("[data-revenue-pace]")).toBeNull();
  });
});

