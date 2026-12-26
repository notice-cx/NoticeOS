import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "./render";
import type { ReactNode } from "react";
import { Link, MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssetDetailPayload } from "@shared/asset-detail";
import { revenueRates, type RevenueRates } from "@shared/revenue-rates";
import { shiftLabel } from "@shared/surface";
import type { SeriesPoint } from "@shared/wall";
import { AssetDetailRoute } from "@/routes/AssetDetailRoute";
import { leadMetric } from "@/routes/asset-detail/overview-metrics";
import { everyTabPayload, viewOf } from "./asset-detail-fixture";
import { cleanup, render as renderHosted } from "@testing-library/react";
import { BrowserRuntimeProvider } from "@/lib/browser-context";
import { createBrowserRuntime } from "@/lib/browser-runtime";
import { TASK_SERVICE_KEY } from "@/hooks/useTaskService";
import { assetDetailKey } from "@/hooks/useAssetDetail";
import { loadAssetTabs } from "./lazy-code";
import { resetTaskSourceMock, taskSourceMock } from "./task-source-mock";
import { stubJsonFetch } from "./stub-fetch";

vi.mock("@/hooks/useTaskSource", () => import("./task-source-mock"));

/**
 * The overview tab's rules: the figures drive the chart, the range re-derives every
 * number that follows it, a problem is drawn once where it lives, the prose is
 * behind the one disclosure, and the banner is there only while the setup is
 * open.
 */
vi.hoisted(() => {
  process.env.TZ = "UTC";
});

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

/** Noon on the day after the last day the fixture's providers reported. */
const NOW = Date.parse("2026-07-06T12:00:00.000Z");

const LAST_DAY = "2026-07-05";

function days(count: number, value: (index: number) => number): SeriesPoint[] {
  return Array.from({ length: count }, (_, index) => ({
    t: shiftLabel(LAST_DAY, index - (count - 1)),
    v: value(index),
  }));
}

/** Sixty days rising by two, so the mean over the last 28 complete days (91)
 * and over the last 7 (112) are different whole numbers. */
const ACTIVE_USERS = days(60, (index) => (index + 1) * 2);

function trend(series: SeriesPoint[], provisionalFrom: string | null = LAST_DAY) {
  return { series, provisionalFrom, collectedAt: null, timeZoneChanges: [] };
}

const emptyTrend = () => ({
  series: [],
  provisionalFrom: null,
  collectedAt: null,
  timeZoneChanges: [],
});

function payload(over: Partial<AssetDetailPayload> = {}): AssetDetailPayload {
  return {
    journeys: null,
    firstPartyFunnels: [],
    generatedAt: "2026-07-06T11:00:00.000Z",
    osTimeZone: "America/Los_Angeles",
    asset: {
      id: "meadow.example",
      displayName: "Meadow Board",
      domain: "meadow.example",
      status: "live",
      senseOnly: false,
      isOs: false,
      firstReportAt: "2026-05-07T02:00:00.000Z",
      reportDays: 28,
      createdAt: "2026-05-01T00:00:00.000Z",
      updatedAt: "2026-07-01T00:00:00.000Z",
      worstOpenSeverity: "info",
      openError: 0,
      openWarn: 0,
    },
    scheduledLanes: null,
    countersConfig: null,
    panelConfig: { trackedQueries: null, roster: null, proposals: [], today: "2026-08-06" },
    wiring: {
      mode: "push",
      modeOwner: "config/pull.json",
      cadence: "nightly",
      schedule: null,
      cadenceOwner: "workers/ingest",
      pull: null,
      push: {
        endpoint: "POST /api/pulse",
        endpointOwner: "workers/ingest",
        auth: "per-property bearer",
        authOwner: "workers/ingest/.dev.vars",
      },
      lastPulseReceivedAt: "2026-07-06T02:00:00.000Z",
      lastPulseDate: "2026-07-06",
      pullFailure: null,
      ingestFreshness: null,
    },
    rules: { scope: "portfolio-default", hasOverride: false, knobs: [] },
    portfolio: { owner: "config/constants.json", note: "portfolio-wide", knobs: [] },
    performance: {
      activeUsers: trend(ACTIVE_USERS),
      sessions: trend(days(60, () => 200)),
      pageViews: emptyTrend(),
      events: emptyTrend(),
      searchCtr: emptyTrend(),
      searchPosition: emptyTrend(),
      webSearchClicks: {
        google: trend(days(60, () => 10)),
        bing: trend(days(60, () => 5)),
      },
      webSearchImpressions: {
        google: trend(days(60, () => 400)),
        bing: emptyTrend(),
      },
    },
    executive: {
      schemaVersion: 1,
      asset: "meadow.example",
      generatedAt: "2026-07-06T10:00:00.000Z",
      windowStart: "2026-07-01",
      windowEnd: "2026-07-05",
      sourceArchiveCount: 12,
      items: [
        {
          key: "unattributed-sessions",
          kind: "warning",
          title: "11.3% of sessions are unattributed",
          summary: "Analytics reports them as Unassigned.",
          whyItMatters: "Past 10%, every channel split inherits that uncertainty.",
          primary: { value: "8,208", label: "sessions" },
          confidence: "high",
          windowStart: "2026-07-01",
          windowEnd: "2026-07-05",
          evidence: [{ label: "Unassigned share", value: "11.3%" }],
          sources: ["ga4/sessions"],
          caveat: "Sampling applies above 500k events.",
        },
        {
          key: "striking-distance",
          kind: "recommendation",
          title: "Move “weekly meal plan” into the top results",
          summary: "/meal-plan is visible at position 6.1.",
          whyItMatters: "The page already earns impressions below the click positions.",
          primary: { value: "1,003", label: "captured impressions" },
          confidence: "high",
          windowStart: "2026-07-01",
          windowEnd: "2026-07-05",
          evidence: [{ label: "Average position", value: "6.1" }],
          sources: ["gsc/page-query"],
          caveat: "GSC returns top rows.",
        },
      ],
      suppressedItems: [],
      searchQueries: null,
      searchPages: null,
      productUse: null,
      searchIntelligence: null,
      serpPanel: null,
      methodology: ["Missing rows remain unknown."],
    },
    counters: null,
    productGoal: null,
    productEvidence: { code: null, reportedAt: null, negativeFeedback: null },
    metrics: [
      {
        name: "signups",
        last24h: 59,
        avg7d: 122,
        total: 4233,
        series: days(30, (index) => 20 + index),
      },
      {
        name: "plansSaved",
        last24h: 31,
        avg7d: 30,
        total: 1907,
        series: days(30, () => 30),
      },
    ],
    flags: { open: [], notCurrent: [], snoozed: [], history: [], openError: 0, openWarn: 0 },
    ledger: {
      periods: [
        {
          period: "2026-07",
          booked: {
            figure: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
            revenueByFamily: [],
            costByFamily: [],
          },
          forecast: {
            figure: { currency: 'USD', revenue: 441, cost: 5, net: 436 },
            revenueByFamily: [{ currency: 'USD', family: "ads", amount: 441 }],
            costByFamily: [{ currency: 'USD', family: "inference", amount: 5 }],
          },
        },
        {
          period: "2026-06",
          booked: {
            figure: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
            revenueByFamily: [],
            costByFamily: [],
          },
          forecast: {
            figure: { currency: 'USD', revenue: 300, cost: 36, net: 264 },
            revenueByFamily: [{ currency: 'USD', family: "ads", amount: 300 }],
            costByFamily: [{ currency: 'USD', family: "inference", amount: 36 }],
          },
        },
      ],
      recentRows: [],
      empty: false,
      currency: "USD",
    },
    decisions: [],
    handoffTasks: [],
    operator: {
      capturedAt: "2026-07-06T11:00:00.000Z",
      waiting: 4,
      urgent: 2,
      items: [
        workItem("md-1", "Move every recurring charge off the closing card", 0),
        workItem("md-2", "File the dissolution before Sept 10", 1),
        workItem("md-3", "Apply to the ad network when the domain turns six months old", 2),
        workItem("md-4", "Write the sitemap regression check", 3),
      ],
    },
    annotations: {
      items: [
        {
          id: 41,
          at: "2026-07-02T09:00:00.000Z",
          kind: "deploy",
          ref: null,
          note: "July title batch",
        },
      ],
      olderCount: 0,
    },
    watches: { open: [], closed: [], history: [] },
    reclamation: null,
    hygiene: null,
    pageFaults: null,
    fetchFailures: [],
    codeLines: [],
    integrations: {
      sources: [],
      lanes: [],
      summary: {
        counts: { live: 4, degraded: 0, "needs-setup": 2, skipped: 0, "not-applicable": 0 },
        total: 6,
        needsAttention: 2,
      },
    },
    ga4Config: { valueEvents: null, eventParams: null },
    freshness: {
      pulseReceivedAt: "2026-07-06T02:00:00.000Z",
      ledgerRecordedAt: "2026-07-03T00:00:00.000Z",
      flagFiredAt: null,
      annotationAt: "2026-07-02T09:00:00.000Z",
    },
    ...over,
  };
}

function workItem(id: string, title: string, priority: number) {
  return {
    id,
    title,
    status: "open",
    priority,
    issueType: "task",
    assignee: null,
    updatedAt: "2026-07-03T00:00:00.000Z",
    closedAt: null,
    parent: null,
    deferUntil: null,
  };
}

/** An asset still being set up: the state the banner exists for. */
function onboarding(): AssetDetailPayload {
  const base = payload();
  return {
    ...base,
    asset: { ...base.asset, status: "onboarding", firstReportAt: null },
    integrations: {
      ...base.integrations,
      sources: [
        { id: "nightly-report", label: "Nightly report", state: "live" },
        { id: "gsc", label: "Google Search Console", state: "live" },
        { id: "ga4", label: "Google Analytics 4", state: "needs-setup" },
      ],
    },
    freshness: { ...base.freshness, pulseReceivedAt: null },
  };
}

function LocationProbe() {
  const location = useLocation();
  return <span data-testid="url" data-return-to={location.state?.returnTo}>{`${location.pathname}${location.search}`}</span>;
}

function renderOverview(beside: ReactNode = null) {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter initialEntries={["/assets/meadow.example"]}>
        <Routes>
          <Route path="/tasks/:id" element={<LocationProbe />} />
          <Route
            path="/assets/:id/:tab?"
            element={
              <>
                <AssetDetailRoute />
                {beside}
                <LocationProbe />
              </>
            }
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}


beforeAll(loadAssetTabs);

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  stubJsonFetch(payload());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.localStorage.clear();
  resetTaskSourceMock();
});

/** One figure in the hero row, by the measure it states. */
function measure(container: HTMLElement, key: string): HTMLElement {
  const node = container.querySelector<HTMLElement>(`[data-overview-numbers] [data-measure="${key}"]`);
  if (!node) throw new Error(`no ${key} figure`);
  return node;
}

/** The figure itself, or its named absence. */
function figureOf(node: HTMLElement): string {
  return (node.querySelector("[data-stat-figure]") ?? node.querySelector("[data-stat-absent]"))?.textContent ?? "";
}

function chartOf(container: HTMLElement): HTMLElement {
  const chart = container.querySelector<HTMLElement>("[data-overview-chart]");
  if (!chart) throw new Error("no chart");
  return chart;
}

/** A warning the signups rule raised, on the given onset. */
function signupsAlert(firstFiredAt: string) {
  return {
    ...everyTabPayload().flags.open[0]!,
    id: 71,
    severity: "warn" as const,
    metric: "signups",
    ruleId: "flow-poisson-low",
    ruleInputs: { metric: "signups", observed: 12, baselinePerDay: 40, alpha: 0.01 },
    firedAt: firstFiredAt,
    firstFiredAt,
  };
}

/** The same site with no Analytics, Search Console or Bing series at all. */
function noTraffic(): AssetDetailPayload {
  const body = payload();
  const none = { google: emptyTrend(), bing: emptyTrend() };
  body.performance = { ...body.performance, activeUsers: emptyTrend(), sessions: emptyTrend(),
    webSearchClicks: none, webSearchImpressions: none };
  return body;
}

/** A weekly ranking report: figures with no daily series. */
const WEEKLY_RANKINGS = {
  observedAt: "2026-07-01", costUsd: 0.1,
  rankings: { keywords: 312, top3: 4, top10: 21, top20: 60, estimatedVisits: 880, estimatedPaidTrafficCost: 410, aiOverviewReferences: 2 },
  backlinks: null, ai: { googleReadOn: null, chatgptReadOn: null, googleMentions: null, googleSearchVolume: null, chatgptMentions: null, chatgptSearchVolume: null },
  referringDomains: [], anchors: null, ideasReadOn: null, competitorsReadOn: null, keywordIdeas: [], competitors: [],
  competitorTermsReadOn: null, competitorQuestionsReadOn: null, competitorTerms: [], competitorQuestions: [],
};

/** Thirty days of ad revenue estimates ending on the fixture's last day,
 * $5.00 a day. */
function revenue() {
  const revenueDays = Array.from({ length: 30 }, (_, index) => ({ date: shiftLabel(LAST_DAY, index - 29), amountMinor: 500 }));
  return { from: shiftLabel(LAST_DAY, -89), to: LAST_DAY, days: revenueDays, reportedThrough: LAST_DAY };
}

/** The Overview of an asset earning $5.00 a day over 400 page views and `sessions`, with its rates derived as the Worker derives them. */
async function renderRates(sessions: (date: string) => number | null = () => 200) {
  const body = payload({ osTimeZone: "UTC", dailyRevenue: revenue() });
  const counts = days(60, () => 0).map(({ t }) => ({ t, v: sessions(t) }));
  body.performance = { ...body.performance,
    pageViews: trend(days(60, () => 400)),
    sessions: trend(counts.flatMap(({ t, v }) => (v === null ? [] : [{ t, v }]))) };
  body.revenueRates = revenueRates(body.dailyRevenue, body.performance, new Date(NOW), body.osTimeZone);
  stubJsonFetch(body);
  const view = renderOverview();
  await screen.findByRole("tablist");
  return view;
}
const rateText = (container: HTMLElement, key: string) => container.querySelector(`[data-revenue-rate="${key}"]`)?.textContent;

describe("Asset Overview — the asset's numbers over one chart", () => {
  it("encloses just the changing figures and chart with the period selector", async () => {
    const { container } = renderOverview();
    const period = await screen.findByRole("region", { name: "Traffic period" });
    expect(within(period).getByRole("button", { name: "28d" })).toHaveAttribute("aria-pressed", "true");
    for (const key of ["people", "search"]) {
      expect(period).toContainElement(measure(container, key));
      expect(measure(container, key).querySelector("[data-bar-strip]")).toBeNull();
    }
    expect(period).not.toContainElement(measure(container, "money"));
    expect(period).not.toContainElement(measure(container, "product"));
    fireEvent.click(measure(container, "product"));
    expect(period).toContainElement(chartOf(container));
    expect(chartOf(container)).toHaveAttribute("data-overview-chart", "product");
    // The product tile sits outside the period, so its chart still has a visible title.
    expect(chartOf(container).querySelector("figcaption span span")).not.toHaveClass("sr-only");
    expect(period.querySelector("[data-source-history]")).toBeNull();
  });

  it("states people as a daily mean and search clicks as Google and Bing added", async () => {
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    // A person who visits on two days is one person: 28 complete days rising
    // by two average 91, never a sum.
    expect(figureOf(measure(container, "people"))).toBe("91");
    // Clicks are Google plus Bing on the same days: 28 × (10 + 5).
    expect(figureOf(measure(container, "search"))).toBe("420");
    expect(figureOf(measure(container, "product"))).toBe("59");
  });

  it("keeps a zero signed-in count on its own report date, separate from daily visitors", async () => {
    const body = payload();
    body.wiring.lastPulseDate = LAST_DAY;
    body.metrics.push({ name: "signed_in_users", last24h: 0, avg7d: 8, total: 305, series: days(3, i => 2 - i) });
    stubJsonFetch(body);
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    expect(figureOf(measure(container, "people"))).toBe("91");
    const product = measure(container, "product");
    expect(figureOf(product)).toBe("0");
    expect(product).toHaveTextContent("Signed-in users");
    expect(product).toHaveTextContent("Distinct accounts in 24h · Jul 5, 2026 report");
    expect(screen.getByRole("region", { name: "Product use" })).not.toHaveTextContent("Signed-in users");
  });

  it("keeps the signed-in count in Product use when an alert leads the overview", async () => {
    const body = payload();
    body.wiring.lastPulseDate = LAST_DAY;
    body.metrics.push({ name: "signed_in_users", last24h: 32, avg7d: null, total: null, series: days(1, () => 32) });
    body.flags.open = [signupsAlert("2026-07-05T03:00:00.000Z")];
    stubJsonFetch(body);
    const { container } = renderOverview();
    const strip = await screen.findByRole("region", { name: "Product use" });
    expect(measure(container, "product")).toHaveTextContent("Signups");
    expect(strip).toHaveTextContent("Signed-in users");
    expect(strip).toHaveTextContent(/32\s*Distinct accounts in 24h · Jul 5, 2026 report/);
  });

  it("names the window each change is made against, and its direction", async () => {
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    const change = measure(container, "people").querySelector("[data-tone]")!;
    expect(change.getAttribute("data-tone")).toMatch(/^positive/);
    expect(change).toHaveAttribute("aria-label", expect.stringContaining("vs prior 28 days"));
  });

  it("re-derives every figure that follows the range, and leaves the month and the report alone", async () => {
    const { container, getByTestId } = renderOverview();
    await screen.findByRole("tablist");
    const money = figureOf(measure(container, "money"));
    // The default is the bare URL, not `?range=28`: one page, one address.
    expect(getByTestId("url").textContent).toBe("/assets/meadow.example");

    fireEvent.click(screen.getByRole("button", { name: "7d" }));

    // The figures count to their new readings.
    await waitFor(() => expect(figureOf(measure(container, "people"))).toBe("112"), { timeout: 3000 });
    await waitFor(() => expect(figureOf(measure(container, "search"))).toBe("105"), { timeout: 3000 });
    expect(chartOf(container).querySelectorAll("[data-overview-day]")).toHaveLength(7);
    expect(figureOf(measure(container, "money"))).toBe(money);
    expect(figureOf(measure(container, "product"))).toBe("59");
    expect(getByTestId("url").textContent).toBe("/assets/meadow.example?range=7");
  });

  it("states the accounting month's net to the cent, estimated, with what it is made of, and opens Money", async () => {
    const body = payload();
    body.ledger.periods[0]!.forecast = {
      figure: { currency: "USD", revenue: 441.37, cost: 5.18, net: 436.19 },
      revenueByFamily: [{ currency: "USD", family: "ads", amount: 441.37 }],
      costByFamily: [{ currency: "USD", family: "inference", amount: 5.18 }],
    };
    stubJsonFetch(body);
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    const money = measure(container, "money");
    expect(money).toHaveTextContent("+$436.19est.");
    expect(money).toHaveTextContent("ads $441.37 · costs $5.18");
    expect(money.querySelector("a")).toHaveAttribute("href", "/assets/meadow.example/financials");
    // Booked and estimated never join: one month on this side is no history.
    expect(money.querySelector("[data-bar-strip]")).toBeNull();
  });

  // Under one dollar it keeps its cents, so a real estimate never reads as $0.
  it.each([[1054, "$1,054"], [0.25, "$0.25"]])("says what a booked net leaves out, since Money counts it (%s)", async (amount, shown) => {
    const body = payload();
    body.ledger.periods[0]!.booked = { figure: { currency: "USD", revenue: 0, cost: 70, net: -70 }, revenueByFamily: [], costByFamily: [{ currency: "USD", family: "infra", amount: 70 }] };
    body.ledger.periods[0]!.forecast = { figure: { currency: "USD", revenue: amount, cost: 0, net: amount }, revenueByFamily: [{ currency: "USD", family: "ads", amount }], costByFamily: [] };
    stubJsonFetch(body);
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    const money = measure(container, "money");
    expect(money).toHaveTextContent("costs $70.00");
    expect(money).toHaveTextContent(`Leaves out ${shown} of estimated revenue`);
  });

  it("opens the chart on the first measure with days and moves it when another figure is pressed", async () => {
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    expect(chartOf(container)).toHaveAttribute("data-overview-chart", "people");
    expect(measure(container, "people")).toHaveAttribute("aria-pressed", "true");
    expect(chartOf(container)).toHaveTextContent("GA4");

    fireEvent.click(measure(container, "search"));
    expect(chartOf(container)).toHaveAttribute("data-overview-chart", "search");
    expect(chartOf(container)).toHaveTextContent("Google + Bing");
    expect(measure(container, "people")).toHaveAttribute("aria-pressed", "false");
    expect(container.querySelectorAll('[data-measure][aria-pressed="true"]')).toHaveLength(1);

    // The operator's pick survives a range change.
    fireEvent.click(screen.getByRole("button", { name: "7d" }));
    await waitFor(() => expect(chartOf(container).querySelectorAll("[data-overview-day]")).toHaveLength(7));
    expect(chartOf(container)).toHaveAttribute("data-overview-chart", "search");
  });

  it("names the best complete day at its bar and the lowest under the axis, and shows the unfinished day as still counting", async () => {
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    const chart = chartOf(container);
    // Jul 5 is still being counted, so Jul 4 is both the newest and the best.
    expect([...chart.querySelectorAll("[data-overview-landmark]")].map((label) => label.textContent)).toEqual([
      "Best · Jul 4 · 118",
    ]);
    expect(chart).toHaveTextContent("Lowest · Jun 8 · 66");
    expect(chart.querySelector('[data-overview-day="2026-07-05"]')).toHaveAttribute("data-state", "counting");
    expect(chart.querySelector('[data-overview-day="2026-07-04"]')).toHaveAttribute("data-state", "now");
    // The yardstick: the 28 days before, a day at a time, as a dashed level.
    expect(chart.querySelector("[data-overview-usual]")).not.toBeNull();
    // Its name stands above the plot, where it covers no bar.
    expect(chart.querySelector("figcaption")).toHaveTextContent("Prior average · 35 a day");
    expect(screen.getByRole("region", { name: "Traffic period" })).toHaveTextContent("vs prior 28 days");
  });

  it("marks every shipped change on the axis, each opening its own note", async () => {
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    expect(within(chartOf(container)).getByRole("button", { name: "Event on Jul 2, 2026: July title batch" })).toBeInTheDocument();
  });

  it("steps through the days from the keyboard with the same readout the pointer shows", async () => {
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    // The chart names the days it covers.
    const plot = within(chartOf(container)).getByRole("group", { name: "Daily visitors by day, Jun 8 to Jul 5" });
    fireEvent.focus(plot);
    expect(within(plot).getByRole("status")).toHaveTextContent("Jul 5120 visitors · still counting");
    fireEvent.keyDown(plot, { key: "ArrowLeft" });
    expect(within(plot).getByRole("status")).toHaveTextContent("Jul 4118 visitors");
    fireEvent.keyDown(plot, { key: "Escape" });
    expect(within(plot).queryByRole("status")).toBeNull();
  });

  it("draws a day only one search source reported as partial and a day neither did as missing, and names the hole", async () => {
    const body = payload();
    const gone = ["2026-06-29", "2026-06-30", "2026-07-01", "2026-07-02"];
    body.performance.webSearchClicks.google = trend(days(60, () => 10).filter((point) => !gone.includes(point.t)));
    body.performance.webSearchClicks.bing = trend(days(60, () => 5).filter((point) => point.t !== "2026-07-02"));
    stubJsonFetch(body);
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    fireEvent.click(measure(container, "search"));
    const chart = chartOf(container);
    expect(chart.querySelector('[data-overview-day="2026-06-30"]')).toHaveAttribute("data-state", "partial");
    expect(chart.querySelector('[data-overview-day="2026-07-02"]')).toHaveAttribute("data-state", "missed");
    expect(chart.querySelector('[data-overview-lane="gap"]')).toHaveTextContent("Google not reported · Jun 29–Jul 1 · 1 more");
    // A partial or missing day is never the lowest day.
    expect(chart).not.toHaveTextContent("Lowest · Jun 30");
  });

  it("shades a window being watched on the measure it watches, named by what changed", async () => {
    stubJsonFetch(payload({ watches: { open: [{
      id: "watch-1", metricIntegration: "ga4", metric: "active_users", scope: null, refKind: "annotation", ref: "41",
      registeredAt: "2026-07-02T12:00:00.000Z", nextCheckDate: "2026-07-10", readings: 0, checks: 3, status: "open",
      outcome: null, outcomeNote: null, closedAt: null, note: "July title batch",
    }], closed: [], history: [] } }));
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    expect(chartOf(container).querySelector('[data-overview-span="watch"]')).not.toBeNull();
    expect(chartOf(container).querySelector('[data-overview-lane="watch"]')).toHaveTextContent("Watching July title batch · check due Jul 10");
    fireEvent.click(measure(container, "search"));
    expect(chartOf(container).querySelector('[data-overview-span="watch"]')).toBeNull();
  });

  describe("open checks: due, overdue interim, overdue final and undated", () => {
    // Today is Jul 6. The chart's days end Jul 5, so every span is on it.
    const check = (id: string, registered: string, next: string | null, final: string | null, readings: number, checks = 3) => ({
      id, metricIntegration: "ga4", metric: "active_users", scope: null, refKind: "manual", ref: id,
      registeredAt: `${registered}T12:00:00.000Z`, nextCheckDate: next, finalCheckDate: final, readings, checks, status: "open",
      outcome: null, outcomeNote: null, closedAt: null, note: `Batch ${id}`,
    } as const);
    const OPEN = [
      check("due", "2026-06-22", "2026-07-06", "2026-07-20", 1),
      check("interim", "2026-06-20", "2026-07-04", "2026-07-18", 1),
      check("final", "2026-06-05", "2026-07-03", "2026-07-03", 2),
      check("undated", "2026-07-01", null, null, 0, 0),
    ];
    const OVERDUE = "1 final · 1 interim checks overdue";
    const row = (list: HTMLElement, id: string) => within(list).getByText(`Batch ${id}`).closest("li")!;
    const mark = (item: HTMLElement) => ({
      state: item.querySelector("[data-check-state]")!.getAttribute("data-check-state"),
      warns: item.querySelector(".text-warn") !== null,
      glyph: item.querySelector("span[aria-hidden]")!.textContent,
    });

    it("tells them apart on Overview: the count, each row, the chart and the Results tab", async () => {
      stubJsonFetch(payload({ watches: { open: [...OPEN], closed: [], history: [] } }));
      const { container } = renderOverview();
      await screen.findByRole("tablist");
      const list = screen.getByRole("region", { name: "Outcome checks" });
      // The count is above the rows, so a late check behind "Show 1 more" is still said.
      expect(list).toHaveTextContent(`4 open · ${OVERDUE}`);
      fireEvent.click(within(list).getByRole("button", { name: "Show 1 more" }));
      expect(row(list, "due")).toHaveTextContent("Jul 6, 2026check due today");
      expect(mark(row(list, "due"))).toEqual({ state: "timely", warns: false, glyph: "◦" });
      expect(row(list, "interim")).toHaveTextContent("Jul 4, 2026interim check 2 days overdue");
      expect(mark(row(list, "interim"))).toEqual({ state: "overdue", warns: true, glyph: "!" });
      expect(row(list, "final")).toHaveTextContent("Jul 3, 2026final check 3 days overdue");
      expect(mark(row(list, "final"))).toEqual({ state: "overdue", warns: true, glyph: "!" });
      expect(row(list, "undated")).toHaveTextContent("No date setcheck pending");
      expect(mark(row(list, "undated"))).toEqual({ state: "undated", warns: false, glyph: "◦" });

      const lanes = [...chartOf(container).querySelectorAll('[data-overview-lane="watch"]')];
      expect(lanes.map((lane) => [lane.textContent, lane.classList.contains("text-warn")])).toEqual([
        ["◦ Watching Batch due · check due Jul 6", false],
        ["! Watching Batch interim · interim check 2 days overdue", true],
        ["! Watching Batch final · final check 3 days overdue", true],
        ["◦ Watching Batch undated · no check date", false],
      ]);
      // A long note drops the words from the lane; the mark is outside them, so it stays.
      const words = lanes.map((lane) => lane.querySelector("[data-fit-label]")!.lastElementChild!.textContent);
      expect(words[2]).toBe("Watching Batch final · final check 3 days overdue");
      expect(words.filter((text) => /^[!◦]/u.test(text ?? ""))).toEqual([]);

      const tab = screen.getByRole("tab", { name: /^Results/ });
      expect(tab).toHaveAttribute("title", `4 open outcome checks — ${OVERDUE}`);
      expect(tab.querySelector('[data-severity-mark="warn"]')).toHaveAccessibleName(OVERDUE);
    });

    it("tells them apart on Results, and warns in its headline", async () => {
      stubJsonFetch(payload({ watches: { open: [...OPEN], closed: [], history: [] } }));
      const { container } = renderOverview();
      await screen.findByRole("tablist");
      fireEvent.click(screen.getByRole("tab", { name: /^Results/ }));
      const list = await screen.findByRole("region", { name: "Outcome checks" });
      await screen.findByRole("heading", { name: OVERDUE });
      expect(container.querySelector("[data-activity-answer] .text-warn")).not.toBeNull();
      expect(mark(row(list, "due"))).toMatchObject({ state: "timely", warns: false });
      expect(mark(row(list, "interim"))).toEqual({ state: "overdue", warns: true, glyph: "!" });
      expect(row(list, "interim")).toHaveTextContent("interim check 2 days overdue");
      expect(mark(row(list, "final"))).toEqual({ state: "overdue", warns: true, glyph: "!" });
      expect(row(list, "final")).toHaveTextContent("final check 3 days overdue");
      expect(mark(row(list, "undated"))).toMatchObject({ state: "undated", warns: false });
    });

    it("warns about nothing when no check is late", async () => {
      stubJsonFetch(payload({ watches: { open: [OPEN[0]!, OPEN[3]!], closed: [], history: [] } }));
      renderOverview();
      await screen.findByRole("tablist");
      const list = screen.getByRole("region", { name: "Outcome checks" });
      expect(list.querySelector(".text-warn")).toBeNull();
      expect(list).toHaveTextContent("2 open");
      expect(screen.getByRole("tab", { name: /^Results/ }).querySelector("[data-severity-mark]")).toBeNull();
    });
  });

  it("opens a closed bet's readback task and the task it watched from its row, as Activity does", async () => {
    stubJsonFetch(payload({ watches: { open: [], closed: [{
      id: "watch-2", metricIntegration: "gsc", metric: "clicks", scope: null, refKind: "decision", ref: "md-9k1",
      registeredAt: "2026-06-02T12:00:00.000Z", nextCheckDate: null, readings: 2, checks: 2, status: "closed",
      outcome: "inconclusive", outcomeNote: null, closedAt: "2026-07-01T04:00:00.000Z", note: "June title batch", readbackTaskId: "md-r4.1",
    }], history: [] } }));
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    const bet = container.querySelector<HTMLElement>('[data-subject="watch:watch-2"]')!;
    fireEvent.click(within(bet).getByRole("button", { name: /June title batch/ }));
    expect(within(bet).getByRole("link", { name: "Readback md-r4.1" })).toHaveAttribute("href", "/tasks/md-r4.1");
    expect(within(bet).getByRole("link", { name: "md-9k1" })).toHaveAttribute("href", "/tasks/md-9k1");
  });
});

describe("Asset Overview — an alert drawn on the series it is about", () => {
  it("lets a fresh alert take the chart: its onset, the rule's normal and its own words, linked to Alerts", async () => {
    const body = payload();
    body.flags = { ...body.flags, open: [signupsAlert("2026-07-05T03:00:00.000Z")], openWarn: 1 };
    stubJsonFetch(body);
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    const product = measure(container, "product");
    expect(product.querySelector("[data-stat]")).toHaveAttribute("data-stat-role", "warning");
    expect(product).toHaveTextContent("Alert since Jul 5 · normally ~40 a day");
    const chart = chartOf(container);
    expect(chart).toHaveAttribute("data-overview-chart", "product");
    expect(chart.querySelector('[data-overview-span="alert"]')).not.toBeNull();
    expect(chart.querySelector("[data-overview-normal]")).not.toBeNull();
    expect(chart).toHaveTextContent("normally ~40 a day · range 26–55");
    const alert = within(chart.querySelector<HTMLElement>('[data-overview-lane="alert"]')!).getByRole("link");
    expect(alert).toHaveTextContent("Signups well below normal — 12 vs ~40/day");
    expect(alert).toHaveAttribute("href", "/assets/meadow.example/alerts");
    // Drawn once: the alert list does not repeat it.
    expect(container.querySelector("[data-alert-current]")).toBeNull();
  });

  it("keeps a week-old alert on its figure and leaves the chart to the first measure", async () => {
    const body = payload();
    body.flags = { ...body.flags, open: [signupsAlert("2026-06-20T03:00:00.000Z")], openWarn: 1 };
    stubJsonFetch(body);
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    expect(chartOf(container)).toHaveAttribute("data-overview-chart", "people");
    expect(measure(container, "product").querySelector("[data-stat]")).toHaveAttribute("data-stat-role", "warning");
    expect(measure(container, "product")).toHaveTextContent("Alert since Jun 20");
  });

  it("lists the open alerts the page does not already draw, worst first, each linking to Alerts", async () => {
    const body = payload();
    const home = {
      ...everyTabPayload().flags.open[0]!, id: 72, severity: "error" as const, metric: "home", ruleId: "hygiene-home-unreachable",
      ruleInputs: { url: "https://meadow.example/", http_status: 503 }, firstFiredAt: "2026-07-06T09:00:00.000Z",
    };
    body.flags = { ...body.flags, open: [signupsAlert("2026-07-05T03:00:00.000Z"), home], openError: 1, openWarn: 1 };
    stubJsonFetch(body);
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    const list = container.querySelector<HTMLElement>("[data-alert-current]")!;
    const rows = list.querySelectorAll("[data-incident]");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveAttribute("data-state", "error");
    expect(rows[0]).toHaveTextContent("Home page");
    expect(within(list).getByRole("link", { name: /Home page/ })).toHaveAttribute("href", "/assets/meadow.example/alerts");
    expect(within(list).getByRole("link", { name: "All alerts →" })).toHaveAttribute("href", "/assets/meadow.example/alerts");
  });

  it("draws no alert box when nothing else is open", async () => {
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    expect(container.querySelector("[data-alert-current]")).toBeNull();
  });
});

describe("Asset Overview — leads with the numbers the asset has", () => {
  const clarity = { source: "clarity" as const, reportDate: LAST_DAY,
    collectedAt: "2026-07-05T11:00:00.000Z", windowHours: 72 as const, truncated: false,
    page: { url: "https://meadow.example/planner", sessions: 114, scriptErrors: 19 }, unattributedSessions: null };

  it.each([
    { title: "costs with unbooked revenue", booked: { currency: "USD", revenue: 0, cost: 20, net: -20 }, estimates: true, net: "−$20", unbooked: true },
    { title: "ordinary booked revenue", booked: { currency: "USD", revenue: 100, cost: 20, net: 80 }, estimates: true, net: "+$80", unbooked: true },
    { title: "booked costs without estimates", booked: { currency: "USD", revenue: 0, cost: 20, net: -20 }, estimates: false, net: "−$20", unbooked: false },
  ])("qualifies the booked net for $title", async ({ booked, estimates, net, unbooked }) => {
    const body = noTraffic();
    body.ledger.periods[0]!.booked.figure = booked;
    if (estimates) body.dailyRevenue = revenue();
    else delete body.dailyRevenue;
    stubJsonFetch(body);
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    const card = measure(container, "money");
    if (estimates) {
      expect(figureOf(card)).toBe("$140");
      const month = container.querySelector<HTMLElement>("[data-month-net]")!;
      expect(month).toHaveTextContent("July booked net so far");
      expect(month).toHaveTextContent(net);
      expect(screen.getByRole("region", { name: "Traffic period" })).not.toContainElement(month);
      expect(card).not.toHaveTextContent(net);
    } else {
      expect(figureOf(card)).toBe("−$20.00");
      expect(card).not.toHaveTextContent("est.");
    }
    expect(card.textContent?.includes("unbooked")).toBe(unbooked);
    expect(body.ledger.periods[0]!.booked.figure).toEqual(booked);
  });

  it("opens a revenue-only asset on its ad revenue, on the network's own days", async () => {
    stubJsonFetch({ ...noTraffic(), dailyRevenue: revenue() });
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    const money = measure(container, "money");
    // 28 days × $5.00, an estimate.
    expect(money.querySelector("[data-stat]")).toHaveAttribute("data-stat", "Ad revenue");
    expect(money).toHaveTextContent("$140est.");
    expect(container.querySelector("[data-month-net]")).toHaveTextContent(/July net\s*\+\$436\s*est\./);
    expect(chartOf(container)).toHaveAttribute("data-overview-chart", "money");
    const plot = within(chartOf(container));
    expect(plot.getByText("Ad revenue")).toHaveClass("sr-only");
    expect(plot.getByRole("group", { name: /^Ad revenue by day/ })).toBeInTheDocument();
    expect(container.querySelector('[data-measure="people"]')).toBeNull();
    // 7 × $5.00.
    fireEvent.click(screen.getByRole("button", { name: "7d" }));
    // The figure counts to its new reading.
    await waitFor(() => expect(figureOf(measure(container, "money"))).toBe("$35.00"), { timeout: 3000 });
  });

  it("states revenue per 1,000 page views and per session over its own 28 days, whatever range is picked", async () => {
    const { container } = await renderRates();
    // $5.00 a day over 400 page views and 200 sessions a day, through the last settled day.
    expect(rateText(container, "per-thousand-page-views")).toBe("Revenue per 1,000 page views, 28 days$12.50est.Jun 7–Jul 4");
    expect(rateText(container, "per-session")).toBe("Revenue per session, 28 days$0.025est.Jun 7–Jul 4");
    const period = screen.getByRole("region", { name: "Traffic period" });
    for (const tile of container.querySelectorAll<HTMLElement>("[data-revenue-rate]")) expect(period).not.toContainElement(tile);
    fireEvent.click(screen.getByRole("button", { name: "7d" }));
    await waitFor(() => expect(figureOf(measure(container, "money"))).toBe("$35.00"), { timeout: 3000 });
    expect(rateText(container, "per-session")).toContain("$0.025");
  });

  it("shows a dash and what is missing when a day of traffic or revenue is not in", async () => {
    const { container } = await renderRates((date) => (date === "2026-06-20" ? null : 200));
    expect(rateText(container, "per-session")).toBe("Revenue per session, 28 days—Jun 7–Jul 41 of 28 days of sessions missing");
    expect(rateText(container, "per-thousand-page-views")).toContain("$12.50");
  });

  it("names the currencies, and no missing days, when the sources report in more than one", async () => {
    const body = payload();
    body.revenueRates = { from: "2026-06-07", to: "2026-07-04", currency: null, perThousandPageViews: null, perSession: null,
      missingDays: { revenue: 28, pageViews: 0, sessions: 0 } };
    stubJsonFetch(body);
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    expect(rateText(container, "per-session")).toBe("Revenue per session, 28 days—Jun 7–Jul 4Revenue in more than one currency");
  });

  it.each([["no other report", undefined], ["only weekly rankings", WEEKLY_RANKINGS]])(
    "says why the rates are unknown on a site with a revenue source and %s", async (_, searchIntelligence) => {
      const body = noTraffic();
      body.metrics = [];
      body.ledger = { periods: [], recentRows: [], empty: true, currency: "USD" };
      if (searchIntelligence) body.executive = { ...body.executive!, searchIntelligence };
      body.revenueRates = { from: "2026-06-07", to: "2026-07-04", currency: "USD", perThousandPageViews: null, perSession: null,
        missingDays: { revenue: 28, pageViews: 28, sessions: 28 } };
      stubJsonFetch(body);
      const { container } = renderOverview();
      await screen.findByRole("tablist");
      expect(rateText(container, "per-session")).toContain("28 of 28 days of revenue missing · 28 of 28 days of sessions missing");
    });

  describe("the change in revenue", () => {
    const CHANGE = { from: "2026-05-10", to: "2026-06-06", percent: { total: -17, visits: -12, perVisit: -5.2 }, joined: [], missingDays: { revenue: 0, sessions: 0 } };
    async function changeTile(change: Partial<NonNullable<RevenueRates["change"]>>) {
      const body = payload();
      body.revenueRates = { from: "2026-06-07", to: "2026-07-04", currency: "USD", perThousandPageViews: 12.2, perSession: 0.024,
        missingDays: { revenue: 0, pageViews: 0, sessions: 0 }, change: { ...CHANGE, amounts: null, ...change } };
      stubJsonFetch(body);
      const { container } = renderOverview();
      await screen.findByRole("tablist");
      const tile = container.querySelector<HTMLElement>("[data-revenue-change]")!;
      return { tile, bar: within(tile).queryByRole("img"), segment: (key: string) => tile.querySelector<HTMLElement>(`[data-segment="${key}"]`)!,
        parts: Array.from(tile.querySelectorAll("[data-change-part]"), (part) => part.textContent) };
    }

    it("splits one bar between visits and revenue per visit while both point the same way", async () => {
      const { tile, bar, segment, parts } = await changeTile({ amounts: { total: -11_317, visits: -8_039, perVisit: -3_278 } });
      expect(tile).toHaveTextContent("Ad revenue change, 28 days−$113est.17%vs May 10–Jun 6");
      expect(bar).toHaveAccessibleName("−$80 from the change in visits, −$33 from the change in revenue per visit");
      expect(Number(segment("visits").style.flexGrow) / Number(segment("per-visit").style.flexGrow)).toBeCloseTo(8_039 / 3_278, 6);
      expect(parts).toEqual(["−$80Visits12%", "−$33Per visit5.2%"]);
    });

    it("draws a loss left and a gain right of a middle line, and prints parts that add up to the printed change", async () => {
      // Rounded alone the loss is $216, which would leave −$43.
      const { tile, bar, segment, parts } = await changeTile({ amounts: { total: -4_211, visits: 17_348, perVisit: -21_559 },
        percent: { total: -6.3, visits: 30, perVisit: -28 } });
      expect(tile).toHaveTextContent("−$42est.");
      expect(bar).toHaveAttribute("data-opposed-bar");
      expect(parts).toEqual(["−$215Per visit28%", "+$173Visits30%"]);
      expect(segment("per-visit").compareDocumentPosition(segment("visits"))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(segment("per-visit").style.width).toBe("100%");
      expect(parseFloat(segment("visits").style.width)).toBeCloseTo((17_348 / 21_559) * 100, 3);
    });

    it("says from which day a source that began inside the two periods is counted", async () => {
      const { tile } = await changeTile({ amounts: { total: 14_000, visits: 0, perVisit: 14_000 }, percent: { total: 50, visits: 0, perVisit: 50 },
        joined: [{ name: "Another network", since: "2026-06-21" }] });
      expect(tile).toHaveTextContent(/\+\$140Per visit50%Another network counted from Jun 21$/);
    });

    it("keeps the cents of a change under ten dollars", async () => {
      const { tile, parts } = await changeTile({ amounts: { total: 999, visits: 1_010, perVisit: -11 }, percent: { total: 2, visits: 2, perVisit: 0 } });
      expect(tile).toHaveTextContent("+$9.99est.");
      expect(parts).toEqual(["−$0.11Per visit0%", "+$10.10Visits2%"]);
    });

    it("shows a dash and names the days either period lacks", async () => {
      const { tile, bar } = await changeTile({ percent: { total: null, visits: null, perVisit: null }, missingDays: { revenue: 2, sessions: 1 } });
      expect(tile.textContent).toBe("Ad revenue change, 28 days—2 of 56 days of revenue missing · 1 of 56 days of sessions missing");
      expect(bar).toBeNull();
    });
  });

  it("shows neither rate for an asset with no revenue source", async () => {
    const body = payload();
    body.revenueRates = null;
    stubJsonFetch(body);
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    expect(container.querySelector("[data-overview-numbers]")).not.toBeNull();
    expect(container.querySelector("[data-revenue-rate]")).toBeNull();
  });

  it("shows daily visitors from PostHog when Google Analytics is missing", async () => {
    const body = noTraffic();
    const productDays = Array.from({ length: 28 }, (_, index) => ({ date: shiftLabel(LAST_DAY, index - 27), people: 100, pageviews: 500, sessions: 140 }));
    body.executive = { ...body.executive!, product: {
      source: "posthog", observedAt: LAST_DAY, collectedAt: null, families: [],
      webDaily: { windowStart: productDays[0]!.date, windowEnd: LAST_DAY, reportDate: LAST_DAY, days: productDays },
      funnels: [], vitals: null, exceptions: null, rageClicks: null, onceEvents: [], checks: [], caveat: "",
    } };
    stubJsonFetch(body);
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    expect(measure(container, "people").querySelector("[data-stat]")).toHaveAttribute("data-stat", "Daily visitors");
    expect(figureOf(measure(container, "people"))).toBe("100");
    expect(chartOf(container)).toHaveTextContent("PostHog");
  });

  it("keeps a session report beside the numbers, with its named page and its fixed 72 hours", async () => {
    const body = noTraffic();
    body.executive = { ...body.executive!, clarity: { ...clarity, truncated: true } };
    stubJsonFetch(body);
    renderOverview();
    const lead = await screen.findByRole("region", { name: "Session report · 72 hours" });
    expect(within(lead).getByRole("link", { name: "meadow.example/planner" })).toHaveAttribute("href", clarity.page.url);
    expect(lead).toHaveTextContent("Limited export");
    expect(lead.querySelector("[data-hero-chart]")).toBeNull();
  });

  it("keeps a weekly ranking beside the numbers, declaring there is no series", async () => {
    const body = noTraffic();
    body.executive = { ...body.executive!, searchIntelligence: WEEKLY_RANKINGS };
    stubJsonFetch(body);
    renderOverview();
    const lead = await screen.findByRole("region", { name: "Search position" });
    expect(lead.querySelectorAll('[data-series="unavailable"]')).toHaveLength(4);
  });

  it("names the absence and the way to the data sources when the asset has no numbers at all", async () => {
    const body = noTraffic();
    body.metrics = [];
    body.ledger = { periods: [], recentRows: [], empty: true, currency: "USD" };
    stubJsonFetch(body);
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    const empty = container.querySelector<HTMLElement>('[data-overview-numbers="empty"]')!;
    expect(empty).toHaveTextContent("No numbers reported yet");
    expect(within(empty).getByRole("link", { name: "Data sources →" })).toHaveAttribute("href", "/assets/meadow.example/sources");
    expect(container.querySelector("[data-overview-chart]")).toBeNull();
  });
});

describe("Asset Overview — data sources over thirty days", () => {
  const source = (id: string, label: string, state: "live" | "degraded", observedAt = "2026-07-06T09:00:00.000Z") =>
    ({ id, label, state, observedAt, verification: { kind: "collection-success" as const, laneId: id } });

  it("draws each source in use a cell per day, names the longest hole, and keeps the rest on one line", async () => {
    const body = payload();
    const hole = ["2026-06-20", "2026-06-21", "2026-06-22"];
    body.performance.webSearchClicks.google = trend(days(60, () => 10).filter((point) => !hole.includes(point.t)));
    body.performance.webSearchImpressions.google = trend(days(60, () => 400).filter((point) => !hole.includes(point.t)));
    body.integrations = { ...body.integrations, sources: [source("gsc", "Google Search Console", "live"), source("dataforseo", "DataForSEO", "live")] };
    stubJsonFetch(body);
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    const strip = container.querySelector<HTMLElement>("[data-source-history]")!;
    expect(strip).toHaveTextContent("Data sources · last 30 days");
    expect(strip.querySelector("[data-source-history-headline]")).toHaveTextContent("Search missed 3 days · Jun 20–22");
    const search = strip.querySelector<HTMLElement>('[data-source-row="gsc"]')!;
    expect(search.querySelectorAll("[data-source-day]")).toHaveLength(30);
    expect(search.querySelector('[data-source-day="2026-06-21"]')).toHaveAttribute("data-state", "missed");
    expect(search.querySelector('[data-source-day="2026-06-23"]')).toHaveAttribute("data-state", "reported");
    expect(within(search).getByRole("img")).toHaveAccessibleName(/^Google Search Console, Jun 7 to Jul 6: reported \d+ of \d+ days; missed Jun 20–22/);
    // The strip prints the days it covers.
    expect(strip).toHaveTextContent("Jun 7");
    expect(strip).toHaveTextContent("Jul 6");
    // A weekly source has no day-by-day record here, and keeps its state on one line.
    expect(strip.querySelector('[data-source-undaily] [data-source-row="dataforseo"]')).not.toBeNull();
    expect(within(strip).getByRole("link", { name: "Manage data sources" })).toHaveAttribute("href", "/assets/meadow.example/sources");
  });

  it("draws a nightly report that stopped arriving where it lives, and does not list its alert again", async () => {
    const body = payload();
    body.metrics = body.metrics.map((metric) => ({ ...metric, series: metric.series.filter((point) => point.t <= "2026-07-02") }));
    body.integrations = { ...body.integrations, sources: [source("nightly-report", "Nightly report", "degraded", "2026-07-02T02:00:00.000Z")] };
    body.flags = { ...body.flags, openWarn: 1, open: [{
      ...everyTabPayload().flags.open[0]!, id: 73, severity: "warn" as const, metric: "pulse", ruleId: "ingest-freshness",
      ruleInputs: { rule: "ingest-freshness", state: "stale", lastReceivedAt: "2026-07-02T02:00:00.000Z", ageHours: 82, thresholdHours: 48 },
      firstFiredAt: "2026-07-04T02:00:00.000Z",
    }] };
    stubJsonFetch(body);
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    const report = container.querySelector<HTMLElement>('[data-source-row="nightly-report"]')!;
    expect(report.querySelector('[data-source-day="2026-07-02"]')).toHaveAttribute("data-state", "reported");
    expect(report.querySelector('[data-source-day="2026-07-05"]')).toHaveAttribute("data-state", "late");
    expect(container.querySelector("[data-alert-current]")).toBeNull();
  });
});

/** The chart the one-site lead opens on, which Home still draws. */
describe("SiteLead — the chart it opens on", () => {
  it("derives the chart it opens on from the data, in the strip's own order", () => {
    const strip = (drawable: string[]) =>
      (["activeUsers", "sessions", "clicks", "impressions"] as const).map((key) => ({ key, selectable: drawable.includes(key) }));
    expect(leadMetric(strip(["activeUsers", "sessions", "clicks", "impressions"]))).toBe("activeUsers");
    expect(leadMetric(strip(["clicks", "impressions"]))).toBe("clicks");
    expect(leadMetric(strip([]))).toBeNull();
    expect(leadMetric(strip(["clicks", "impressions"]), "impressions")).toBe("impressions");
    expect(leadMetric(strip(["clicks", "impressions"]), "sessions")).toBe("clicks");
  });
});

describe("Asset Overview — explanations are disclosed, essential context stays visible", () => {
  it("keeps report freshness visible while hiding long explanatory paragraphs", async () => {
    const { container } = renderOverview();
    await screen.findByRole("tablist");

    const panel = container.querySelector('[role="tabpanel"]')!;
    const loose = [...panel.querySelectorAll("p")].filter(
      (paragraph) => !paragraph.closest("details:not([open])"),
    );
    expect(loose).toEqual([]);
    expect(screen.getByRole("button", { name: "About product reports" })).toHaveTextContent(/Report .*ago/);
    expect(screen.queryByText(/Report received/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "About product reports" }));
    expect(screen.getByRole("tooltip")).toHaveTextContent("Report received");
  });

  it("states the product figure once: the hero row has it, the product cells have the rest", async () => {
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    const product = screen.getByRole("region", { name: "Product use" });
    expect(product).toHaveTextContent(/plans saved/i);
    expect(product).not.toHaveTextContent(/signups/i);
    expect(measure(container, "product")).toHaveTextContent("Signups");
  });

  it("qualifies estimated financial readings", async () => {
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    expect(measure(container, "money")).toHaveTextContent("est.");
  });
});


// The site's all-time totals live on its own Overview.
describe("Asset Overview — the asset's all-time totals", () => {
  const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

  it("shows each total with its value and read age, amber past twice the counters cadence", async () => {
    stubJsonFetch({
      ...payload(),
      counters: {
        heading: "All-time totals",
        cadenceHours: 0.25,
        cards: [
          { metric: "accounts", label: "Accounts", value: 1284, observedAt: minutesAgo(10), source: "counters" },
          { metric: "leads", label: "Leads", value: 312, observedAt: minutesAgo(45), source: "counters" },
          { metric: "orders", label: "Orders", value: 97, observedAt: minutesAgo(600), source: "nightly" },
          { metric: "plans", label: "Plans saved", value: null, observedAt: null, source: null },
        ],
      },
    });
    const { container } = renderOverview();
    const section = await screen.findByRole("region", { name: "All-time totals" });
    expect(section).toHaveAttribute("data-site-totals");
    const cells = [...section.querySelectorAll<HTMLElement>("[data-measure]")];
    // A stale age says so to a screen reader, not only in amber.
    expect(cells.map((cell) => cell.textContent)).toEqual(["Accounts1,28410m", "Leads31245m · stale", "Orders97"]);
    const age = (index: number) => cells[index]!.querySelector("[data-age-state]")!;
    // 10 minutes is inside two 15-minute cadences; 45 is past it.
    expect(age(0).className).not.toContain("text-warn");
    expect(age(1).className).toContain("text-warn");
    expect(age(0).querySelector("[data-age-glyph]")).toHaveAttribute("data-age-glyph", "aged");
    expect(age(1).querySelector("[data-age-glyph]")).toHaveAttribute("data-age-glyph", "stale");
    expect(cells[2]!.querySelector("[data-age-state]")).toBeNull();
    expect(section.textContent).not.toContain("Plans saved");
    expect(container.querySelector("[data-site-totals]")).toBe(section);
  });

  it("draws nothing for an asset with no totals configured, or none with a number yet", async () => {
    stubJsonFetch({ ...payload(), counters: null });
    const first = renderOverview();
    await screen.findByRole("tablist");
    expect(first.container.querySelector("[data-site-totals]")).toBeNull();
    first.unmount();

    stubJsonFetch({ ...payload(), counters: { heading: "All-time totals", cadenceHours: 0.25,
      cards: [{ metric: "plans", label: "Plans saved", value: null, observedAt: null, source: null }] } });
    const second = renderOverview();
    await screen.findByRole("tablist");
    expect(second.container.querySelector("[data-site-totals]")).toBeNull();
  });
});

describe("Asset Overview — the setup banner", () => {
  it("says how far the setup has got and where to finish it", async () => {
    stubJsonFetch(onboarding());
    const { container } = renderOverview();
    await screen.findByRole("tablist");

    const banner = await screen.findByRole("status");
    expect(banner.textContent).toContain("Data setup");
    // A row of values: the fraction, then each step still to do by name. The
    // site has never sent a nightly report, so the report is no step to do.
    expect(banner.textContent).toMatch(/\d of 2 done · to do: .+/u);
    expect(banner.textContent?.toLowerCase()).not.toContain("nightly report");
    expect(banner.textContent).not.toContain("—");
    expect(
      within(banner).getByRole("link", { name: /Review data setup/ }),
    ).toHaveAttribute("href", "/assets/meadow.example/sources");
    expect(container.querySelector('#setup [role="status"]')).not.toBeNull();
  });

  it("disappears entirely once observed setup is complete", async () => {
    const { container } = renderOverview();
    await screen.findByRole("tablist");

    expect(screen.queryByRole("status")).toBeNull();
    expect(container.textContent).not.toContain("Data setup");
  });
});

describe("Asset Overview — the two lists", () => {
  it("keeps named workspace and mapped project on a recommendation, a decision and its measurement", async () => {
    const id = crypto.randomUUID();
    const runtime = createBrowserRuntime({ mode: "hosted", workspaceId: id, principalId: id,
      sessionId: crypto.randomUUID(), clientGeneration: 1 }, {
      origin: window.location.origin, fetch: vi.fn(async () => Response.json({})), sendAnswer: async () => {},
    });
    const data = payload();
    data.productGoal = { version: 1, goal: "More signups", history: [], active: null, mayPublish: false };
    data.flags.open = [{ ...signupsAlert("2026-07-06T11:00:00.000Z"), severity: "error" }];
    data.operator.capturedAt = new Date(NOW).toISOString();
    data.handoffTasks = [{ kind: "alert", key: "71", taskId: "md-42", status: "open", closedAt: null }];
    data.watches.closed = [{
      id: "change", metricIntegration: "gsc", metric: "clicks", scope: null, refKind: "decision", ref: "md-14",
      registeredAt: "2026-06-02T12:00:00.000Z", nextCheckDate: null, readings: 2, checks: 2, status: "closed",
      outcome: "inconclusive", outcomeNote: null, closedAt: "2026-07-01T04:00:00.000Z", note: "Title change", readbackTaskId: "md-14.1",
    }];
    runtime.queries.setQueryData(assetDetailKey(data.asset.id, "overview"), viewOf(data, "overview"));
    runtime.queries.setQueryData(TASK_SERVICE_KEY, { connected: true, projects: [
      { asset: "other.example", project: { logicalKey: "other" } },
      { asset: data.asset.id, project: { logicalKey: "meadow-web" } },
    ] });
    const view = renderHosted(<BrowserRuntimeProvider value={{ runtime, workspaceLabel: "East", workspaceRole: "operator" }}>
      <QueryClientProvider client={runtime.queries}>
        <MemoryRouter basename="/east" initialEntries={["/east/assets/meadow.example"]}>
          <Routes><Route path="/assets/:id/:tab?" element={<AssetDetailRoute />} /></Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </BrowserRuntimeProvider>);
    try {
      await screen.findByRole("tablist");
      const url = (task: string) => `/east/tasks/${task}?project=meadow-web`;
      expect(screen.getByRole("link", { name: /Open existing task md-42/ })).toHaveAttribute("href", url("md-42"));
      expect(screen.getByRole("link", { name: /Move every recurring charge/ })).toHaveAttribute("href", url("md-1"));
      fireEvent.click(screen.getByRole("button", { name: /Title change/ }));
      expect(screen.getByRole("link", { name: "Readback md-14.1" })).toHaveAttribute("href", url("md-14.1"));
      expect(screen.getByRole("link", { name: "md-14" })).toHaveAttribute("href", url("md-14"));
    } finally {
      view.unmount();
      runtime.retire();
    }
  });

  it("opens the exact waiting task and preserves the asset date range for return", async () => {
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    fireEvent.click(screen.getByRole("button", { name: "7d" }));
    const needs = within(container.querySelector<HTMLElement>('section[aria-label="Needs attention"]')!);
    const task = needs.getByRole("link", { name: /Move every recurring charge off the closing card/ });
    expect(task).toHaveAttribute("href", "/tasks/md-1");
    fireEvent.click(task);
    expect(await screen.findByTestId("url")).toHaveTextContent("/tasks/md-1");
    expect(screen.getByTestId("url")).toHaveAttribute("data-return-to", "/assets/meadow.example?range=7");
  });

  it("ranks the operator's queue urgent first and discloses the rest", async () => {
    const { container } = renderOverview();
    await screen.findByRole("tablist");

    const needs = within(
      container.querySelector<HTMLElement>('section[aria-label="Needs attention"]')!,
    );
    expect(needs.getByText("Last known: 2 urgent · 4 waiting")).toBeTruthy();
    const rows = container.querySelectorAll(
      'section[aria-label="Needs attention"] ul > li',
    );
    expect(rows).toHaveLength(3);
    expect(rows[0]!.textContent).toContain("Move every recurring charge off");
    // The fourth is disclosed, never dropped.
    expect(needs.getByRole("button", { name: "Show 1 more" })).toBeTruthy();
    expect(needs.getByRole("link", { name: /All tasks/ })).toHaveAttribute(
      "href",
      "/assets/meadow.example/tasks",
    );
  });

  it("draws every ask with the waiting mark at every priority, named by its kind", async () => {
    const base = payload();
    stubJsonFetch(payload({
      operator: {
        ...base.operator,
        items: [
          workItem("md-1", "Move every recurring charge off the closing card", 0),
          { ...workItem("md-g", "Approve the spend cap", 1), issueType: "gate" },
          workItem("md-3", "Apply to the ad network when the domain turns six months old", 2),
        ],
      },
    }));
    const { container } = renderOverview();
    await screen.findByRole("tablist");

    const rows = [...container.querySelectorAll('section[aria-label="Needs attention"] ul > li')];
    const marks = rows.map((row) => row.querySelector("svg[data-task-status]")!);
    // A task's priority is not a severity: every ask wears Precise's waiting
    // mark, a top one too, and its caption says whether it is an approval.
    expect(marks.map((mark) => mark.getAttribute("data-task-status"))).toEqual(["waiting", "waiting", "waiting"]);
    expect(rows.map((row) => row.textContent?.match(/Approval|Question/)?.[0])).toEqual(["Question", "Approval", "Question"]);
  });

  it("keeps core task surfaces visible with an honestly unread inbox", async () => {
    taskSourceMock.connected = null;
    stubJsonFetch(payload({ operator: { capturedAt: null, waiting: null, urgent: null, items: [] } }));
    const { container } = renderOverview();
    await screen.findByRole("tablist");

    const needs = within(container.querySelector<HTMLElement>('section[aria-label="Needs attention"]')!);
    expect(needs.getByText("Count unavailable")).toBeVisible();
    expect(needs.getByText("Tasks not read yet")).toBeVisible();
    expect(needs.queryByText("Nothing waiting")).toBeNull();
    expect(screen.getByRole("tab", { name: /^Tasks/ })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /^Results/ })).toBeInTheDocument();
    expect(container.querySelector("[data-file-task]")).not.toBeNull();
    expect(container.querySelector('section[aria-label="What matters"]')).not.toBeNull();
  });

  it("keeps insight and discovery marks distinct in Overview and All findings", async () => {
    const body = payload();
    const snapshot = body.executive!;
    snapshot.items = (["insight", "discovery"] as const).map((kind) => ({
      ...snapshot.items[0]!, key: kind, kind, title: `${kind} from the saved report`,
    }));
    stubJsonFetch(body);
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    const marks = [
      { kind: "insight", icon: "lucide-lightbulb", tone: "text-muted-foreground" },
      { kind: "discovery", icon: "lucide-search", tone: "text-info" },
    ];
    const overview = marks.map(({ kind, icon, tone }) => {
      const mark = container.querySelector(`[data-finding-row="${kind}"] svg.${icon}`);
      expect(mark).not.toBeNull();
      expect(mark).toHaveClass(tone);
      return mark!.innerHTML;
    });
    fireEvent.click(screen.getByText("All findings"));
    await waitFor(() => expect(container.querySelectorAll("[data-insight-kind]")).toHaveLength(2));
    marks.forEach(({ kind, icon, tone }, index) => {
      const mark = container.querySelector(`[data-insight-kind="${kind}"] svg.${icon}`);
      expect(mark).not.toBeNull();
      expect(mark).toHaveClass(tone);
      expect(mark!.innerHTML).toBe(overview[index]);
    });
  });

  it("leads the findings with the warning and opens the first one", async () => {
    const { container } = renderOverview();
    await screen.findByRole("tablist");

    const matters = container.querySelector<HTMLElement>(
      'section[aria-label="What matters"]',
    )!;
    const rows = matters.querySelectorAll("ul > li");
    expect(rows[0]!.textContent).toContain("11.3% of sessions are unattributed");
    // The first row is expanded, with its evidence and the three actions; the
    // finding's own paragraphs are behind All findings.
    expect(rows[0]!.textContent).toContain("Unassigned share");
    expect(rows[0]!.textContent).toContain("11.3%");
    expect(
      within(rows[0] as HTMLElement).getByRole("button", { name: "Dismiss" }),
    ).toBeTruthy();
    expect(
      within(rows[0] as HTMLElement).getByRole("button", { name: "Watch outcome" }),
    ).toBeTruthy();
  });

  describe("a finding with an estimate", () => {
    /** Three findings as the Worker sends them: the largest estimate first. */
    async function renderFindings(currency: "USD" | null, { floorUsd, ...over }: { floorUsd?: number } & Partial<AssetDetailPayload> = {}) {
      const body = { ...payload(), ...over };
      const [first] = body.executive!.items;
      const finding = (key: string, over: object) => ({ ...first!, key, title: `${key} finding`, kind: "recommendation" as const,
        primary: { value: "700", label: "Captured impressions" }, evidence: [{ label: "Average position", value: "6.0" }], ...over });
      const visits = (perMonth: number) => ({ traffic: { unit: "sessions" as const, perMonth, basis: "700 impressions brought 7 clicks." },
        ...(currency ? { revenue: { perMonth: perMonth * 0.04, currency, rate: 0.04 } } : {}) });
      body.executive!.items = [finding("large", visits(950)), finding("small", { ...visits(250), scope: { query: "small search" } }), finding("unpriced", { kind: "warning" })];
      if (floorUsd !== undefined) body.executive!.floorUsd = floorUsd;
      // The decisions the page writes are in its next read, as in the store.
      vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith("/decisions")) {
          const { key, status } = JSON.parse(String(init!.body)) as { key: string; status?: "marked" | "dismissed" };
          body.decisions = [...body.decisions.filter((item) => item.key !== key),
            ...(init!.method === "POST" ? [{ kind: "finding" as const, key, status: status!, decidedAt: body.generatedAt, updatedAt: body.generatedAt }] : [])];
        }
        const orchard = String(url).includes("orchard.example");
        return Response.json(orchard ? { ...body, asset: { ...body.asset, id: "orchard.example", displayName: "Orchard" }, decisions: [] }
          : { ...body, asset: { ...body.asset, displayName: "Meadow" } });
      }));
      const view = renderOverview(<><Link to="/assets/meadow.example">To meadow</Link><Link to="/assets/orchard.example">To orchard</Link></>);
      await screen.findByRole("tablist");
      const matters = view.container.querySelector<HTMLElement>('section[aria-label="What matters"]')!;
      return { ...view, matters, rows: [...matters.querySelectorAll<HTMLElement>("[data-finding-row]")], hidden: view.container.querySelector<HTMLElement>("[data-hidden-findings]") };
    }

    it("leads with dollars a month, called an estimate, and shows how they were reached", async () => {
      const { container, rows } = await renderFindings("USD");
      expect(rows.map((row) => row.dataset.findingRow)).toEqual(["large", "small", "unpriced"]);
      expect(rows[0]!.textContent).toContain("≈ $38a month, estimated");
      expect(rows[1]!.textContent).toContain("≈ $10a month, estimated");
      expect(rows[2]!.textContent).not.toMatch(/\$|estimated/);
      const facts = [...rows[0]!.querySelectorAll("dl > div")].map((row) => row.textContent);
      expect(facts).toEqual(["Extra visits in 30 days, estimated950", "Revenue per session, 28 days$0.040", "Captured impressions700", "Average position6.0"]);

      fireEvent.click(screen.getByText("All findings"));
      const groups = await waitFor(() => {
        const found = [...container.querySelectorAll<HTMLElement>("[data-finding-group]")];
        expect(found).toHaveLength(2);
        return found;
      });
      expect(groups[0]!.querySelector("h3")!.textContent).toBe("Largest estimated change first2");
      expect(groups[0]!.textContent).toContain("700 impressions brought 7 clicks.");
      expect(groups[1]!.dataset.findingGroup).toBe("warning");
    });

    it("shows visits and no money on a product with no revenue source", async () => {
      const { rows } = await renderFindings(null);
      expect(rows.map((row) => row.dataset.findingRow)).toEqual(["large", "small", "unpriced"]);
      expect(rows[0]!.textContent).toContain("≈ 950visits a month, estimated");
      expect([...rows[0]!.querySelectorAll("dl > div")].map((row) => row.textContent)).toEqual(["Captured impressions700", "Average position6.0"]);
      expect(rows.map((row) => row.textContent).join()).not.toContain("$");
    });

    const keysOf = (rows: HTMLElement[]) => rows.map((row) => row.dataset.findingRow);

    it("leaves out a finding under the floor, and one line counts it and opens it", async () => {
      const { container, rows, hidden } = await renderFindings("USD", { floorUsd: 25 });
      expect(keysOf(rows)).toEqual(["large", "unpriced"]);
      expect(container.textContent).not.toContain("small finding");

      fireEvent.click(screen.getByText("All findings"));
      const all = container.querySelector<HTMLElement>("[data-all-findings]")!;
      await waitFor(() => expect(all.textContent).toContain("large finding"));
      expect(all.textContent).not.toContain("small finding");

      expect(hidden!.textContent).toContain("1 finding under $25 a month");
      fireEvent.click(within(hidden!).getByText("1 finding under $25 a month"));
      await waitFor(() => expect(hidden!.textContent).toContain("small finding"));
      expect(hidden!.textContent).toContain("≈ $10");
      expect(hidden!.textContent).not.toContain("large finding");
      expect(within(hidden!).getByRole("link", { name: "Change the smallest finding to show" })).toHaveAttribute("href", "/settings#budget");
    });

    it("shows the task filed for the search of a finding under the floor", async () => {
      const { hidden } = await renderFindings("USD", { floorUsd: 25,
        handoffTasks: [{ kind: "query", key: "small search", rule: "small", taskId: "md-7", status: "open", closedAt: null }] });
      fireEvent.click(within(hidden!).getByText("1 finding under $25 a month"));
      await waitFor(() => expect(hidden!.querySelector("[data-handoff-task]")?.textContent).toContain("md-7"));
    });

    it("draws an outage, a failed page check and a finding with no estimate whatever the floor", async () => {
      const alert = (id: number, ruleId: string, ruleInputs: Record<string, unknown>) => ({ ...everyTabPayload().flags.open[0]!, id, ruleId, ruleInputs, metric: "home" });
      const open = [alert(201, "hygiene-home-unreachable", { http_status: 500 }), alert(202, "hygiene-page-structure", { path: "/pricing", failure_labels: ["HTTP 500"] })];
      const { container, rows, hidden } = await renderFindings("USD", { floorUsd: 1_000_000, flags: { ...payload().flags, open, openError: 2 } });
      expect(keysOf(rows)).toEqual(["unpriced"]);
      const alerts = [...container.querySelectorAll("[data-alert-current] li")].map((row) => row.textContent);
      expect(alerts).toHaveLength(2);
      expect(alerts.join()).toContain("Home page check failed");
      expect(alerts.join()).toContain("Page check failed on /pricing");
      expect(hidden!.textContent).toContain("2 findings under $1,000,000 a month");
    });

    it("draws every finding of a product with no revenue source", async () => {
      const { rows, hidden } = await renderFindings(null, { floorUsd: 25 });
      expect(keysOf(rows)).toEqual(["large", "small", "unpriced"]);
      expect(hidden).toBeNull();
    });

    it("answers in every list a choice made in one of them", async () => {
      const { container, matters } = await renderFindings("USD", { floorUsd: 25 });
      const under = () => container.querySelector<HTMLElement>("[data-hidden-findings]");
      const shown = () => keysOf([...matters.querySelectorAll<HTMLElement>("[data-finding-row]")]);
      const line = "1 finding under $25 a month";
      const press = (list: HTMLElement, name: string) => fireEvent.click(within(list).getAllByRole("button", { name })[0]!);
      const all = container.querySelector<HTMLElement>("[data-all-findings]")!;
      fireEvent.click(within(all).getByText("All findings"));
      fireEvent.click(within(under()!).getByText(line));

      await within(under()!).findByRole("button", { name: "Dismiss" });
      press(under()!, "Dismiss");
      await waitFor(() => expect(under()).toBeNull());
      fireEvent.click(await within(all).findByRole("button", { name: "Review 1 dismissed" }));
      press(all, "Restore");
      await waitFor(() => expect(under()!.textContent).toContain(line));

      press(under()!, "Mark");
      await waitFor(() => expect(shown()).toEqual(["large", "small", "unpriced"]));
      expect(under()).toBeNull();
      press(all, "Remove mark");
      await waitFor(() => expect(under()!.textContent).toContain(line));
      expect(within(under()!).getByRole("button", { name: "Mark" })).toBeTruthy();

      press(matters, "Dismiss");
      await waitFor(() => expect(shown()).toEqual(["unpriced"]));
      press(all, "Restore");
      await waitFor(() => expect(shown()).toEqual(["large", "unpriced"]));
    });

    it("keeps a choice to its own product when another one has the same finding", async () => {
      const { container } = await renderFindings("USD");
      const matters = () => container.querySelector<HTMLElement>('section[aria-label="What matters"]')!;
      const open = async (name: string, title: string) => {
        fireEvent.click(screen.getByRole("link", { name }));
        await waitFor(() => expect(container.querySelector("h1")!.textContent).toContain(title));
        await waitFor(() => expect(matters()).toBeTruthy());
      };
      // Both reads are cached from here on, so the page changes product in place.
      await open("To orchard", "Orchard");
      await open("To meadow", "Meadow");
      fireEvent.click(within(matters()).getAllByRole("button", { name: "Dismiss" })[0]!);
      await waitFor(() => expect(matters().textContent).not.toContain("large finding"));
      await open("To orchard", "Orchard");
      expect(matters().textContent).toContain("large finding");
    });

    it("keeps a marked finding listed, and does not count a dismissed one", async () => {
      const decided = (key: string, status: "marked" | "dismissed") => ({ kind: "finding" as const, key, status,
        decidedAt: "2026-07-05T00:00:00.000Z", updatedAt: "2026-07-05T00:00:00.000Z" });
      const { matters, rows, hidden } = await renderFindings("USD", { floorUsd: 50, decisions: [decided("small", "marked"), decided("unpriced", "dismissed")] });
      expect(keysOf(rows)).toEqual(["small"]);
      expect(hidden!.textContent).toContain("1 finding under $50 a month");

      cleanup();
      const none = await renderFindings("USD", { floorUsd: 50, decisions: [decided("unpriced", "dismissed")] });
      expect(keysOf(none.rows)).toEqual([]);
      expect(none.matters.lastElementChild!.textContent).toBe("No open findings at $50 a month or more");
      expect(none.hidden!.textContent).toContain("2 findings under $50 a month");
      expect(matters).not.toBe(none.matters);
    });
  });

  // An empty What matters is a state in the panel's own noun, never a
  // sentence about an internal job.
  it.each([
    ["no analysis saved yet", null, "No findings yet"],
    ["an analysis that found nothing", "empty", "Nothing found"],
    ["every finding dismissed", "dismissed", "All findings dismissed"],
  ] as const)("shows a state, not a sentence, with %s", async (_case, shape, state) => {
    const body = payload();
    if (shape === null) body.executive = null;
    else if (shape === "empty") body.executive = { ...body.executive!, items: [] };
    else {
      body.decisions = body.executive!.items.map((item) => ({
        kind: "finding" as const, key: item.key, status: "dismissed" as const,
        decidedAt: "2026-07-05T00:00:00.000Z", updatedAt: "2026-07-05T00:00:00.000Z",
      }));
    }
    stubJsonFetch(body);
    const { container } = renderOverview();
    await screen.findByRole("tablist");
    const matters = container.querySelector<HTMLElement>('section[aria-label="What matters"]')!;
    expect(matters.querySelector("ul")).toBeNull();
    const empty = matters.lastElementChild as HTMLElement;
    expect(empty.textContent).toBe(state);
  });
});
