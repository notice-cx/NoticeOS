import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "./render";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssetCard, WallPayload } from "@shared/wall";
import type { SiteDisplay } from "@shared/site-display";
import { CHOICES, item, payload as taskBoard, project } from "./tasks-next-fixtures";

const state = vi.hoisted(() => ({
  data: null as WallPayload | null,
  work: undefined as ReturnType<typeof taskBoard> | undefined,
  generatedAt: "2026-08-01T12:00:00.000Z",
  isPending: false,
  readOnly: null as string | null,
}));

vi.mock("@/lib/browser-context", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/browser-context")>(),
  useWorkspaceReadOnlyReason: () => state.readOnly,
}));

vi.mock("@/hooks/useWall", () => ({
  useWall: () => ({ data: state.data, isPending: state.isPending, isError: false }),
}));

vi.mock("@/hooks/useWork", () => ({
  useWork: () => ({ data: state.work, isError: false }),
}));

vi.mock("@/hooks/useNow", () => ({
  useNow: () => Date.parse("2026-08-01T12:00:00.000Z"),
}));

// The connection reads have not answered: every source is unknown, never
// "not connected".
vi.mock("@/hooks/useConnections", () => ({
  useConnections: () => ({ credentials: undefined, items: null }),
}));

import { AssetsRoute } from "@/routes/AssetsRoute";

function assetCard(overrides: Partial<AssetCard> & { id: string }): AssetCard {
  return { netByMonthCurrency: 'USD',
    displayName: overrides.id,
    status: "live",
    senseOnly: false,
    worstSeverity: null,
    openError: 0,
    openWarn: 0,
    booked: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
    forecast: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
    netPeriod: "2026-08",
    pulseReceivedAt: "2026-08-01T11:00:00.000Z",
    firstReportAt: null,
    dataSources: [],
    searchClicks: { series: [], provisionalFrom: null, collectedAt: null, timeZoneChanges: [] },
    netByMonth: [],
    netByMonthProvisionalFrom: null,
    activeUsers: {
      series: [],
      provisionalFrom: null,
      collectedAt: null,
      timeZoneChanges: [],
    },
    work: null,
    panelReview: null,
    latestPanelDate: null,
    ...overrides,
  };
}

/** One finished day of people, the 31st of July. */
const users = (v: number): AssetCard["activeUsers"] => ({
  series: [{ t: "2026-07-31", v }],
  provisionalFrom: null,
  collectedAt: null,
  timeZoneChanges: [],
});

/**
 * Four sites that differ on every axis the page filters and orders by, in the
 * payload's saved order. Read the fixture as the answer key:
 *
 *   Meadow Board  live        1 error   900 people
 *   Northwind     live        2 warns   500 people   monitor only
 *   Areas         baselining  clear     100 people
 *   Fin           onboarding  clear     no people    never reported
 */
const ASSETS: AssetCard[] = [
  assetCard({
    id: "meadow.example",
    displayName: "Meadow Board",
    worstSeverity: "error",
    openError: 1,
    activeUsers: users(900),
    dataSources: [
      { id: "ga4", label: "Google Analytics", state: "live" },
      { id: "clarity", label: "Session recordings", state: "skipped" },
    ],
  }),
  assetCard({
    id: "northwind.example",
    displayName: "Northwind",
    senseOnly: true,
    worstSeverity: "warn",
    openWarn: 2,
    activeUsers: users(500),
    pulseReceivedAt: "2026-08-01T10:00:00.000Z",
  }),
  assetCard({
    id: "acorn.example",
    displayName: "Areas",
    status: "baselining",
    activeUsers: users(100),
    pulseReceivedAt: "2026-08-01T10:00:00.000Z",
  }),
  assetCard({
    id: "ferns.example",
    displayName: "Fin",
    status: "onboarding",
    pulseReceivedAt: null,
  }),
];

/** Only the slices `/assets` reads; every other band is another page's business. */
function payload(assets: AssetCard[]): WallPayload {
  return {
    generatedAt: state.generatedAt,
    portfolio: { netTrendCurrency: 'USD', netTrendAllCurrency: 'USD',
      period: "2026-08",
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
      daysIn: 1,
    },
    system: {
      assetId: "root-os",
      hasPulse: true,
      spendTodayUsd: 1,
      dailyCapUsd: 2,
      ingest: { fresh: 2, stale: 0, notExpected: 0, expected: 2 },
      scheduledLanes: [],
    },
    dashboard: {
      countdown: { emoji: "🌁", label: "SF", targetAt: "2026-09-01T07:00:00.000Z" },
    },
    assets,
    attention: [],
    snoozed: [],
    operator: {
      waiting: 0,
      urgent: 0,
      measuredProjects: 1,
      urgentMeasuredProjects: 1,
      projectCount: 1,
      capturedAt: "2026-08-01T11:59:30.000Z",
    },
    ledgerRecordedAt: null,
  };
}

function renderAssets(url = "/assets", assets: AssetCard[] = ASSETS, sites?: SiteDisplay, controls = false, next?: WallPayload["next"]) {
  const read = { ...payload(assets), next };
  state.data = sites === undefined ? read : { ...read, dashboard: { ...read.dashboard, sites } };
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[url]}>
        <Routes>
          <Route path="/assets" element={<>{controls ? <PathProbe /> : null}<AssetsRoute /></>} />
          <Route path="/assets/*" element={<p>Asset page</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** The comparison's order, read off the rows themselves. */
function shown(container: HTMLElement): string[] {
  return [...container.querySelectorAll("[data-portfolio-row]")].map((row) => row.getAttribute("data-portfolio-row") ?? "");
}

function row(container: HTMLElement, id: string): HTMLElement {
  return container.querySelector<HTMLElement>(`[data-portfolio-row="${id}"]`)!;
}

function pressed(group: string): string[] {
  return within(screen.getByRole("group", { name: group }))
    .getAllByRole("button")
    .filter((button) => button.getAttribute("aria-pressed") === "true")
    .map((button) => button.textContent ?? "");
}

afterEach(() => {
  state.data = null;
  state.work = undefined;
  state.generatedAt = "2026-08-01T12:00:00.000Z";
  state.isPending = false;
  state.readOnly = null;
  window.localStorage.clear();
});

describe("/assets — which asset needs attention, and how each is doing", () => {
  it("draws one row per asset in the saved order, each with its one health word, its name opening the asset", () => {
    const { container } = renderAssets();

    expect(screen.getByRole("heading", { level: 1, name: "Portfolio" })).toBeInTheDocument();
    expect(shown(container)).toEqual(["meadow.example", "northwind.example", "acorn.example", "ferns.example"]);
    expect(row(container, "meadow.example")).toHaveTextContent("Off track");
    expect(row(container, "northwind.example")).toHaveTextContent("At risk");
    expect(row(container, "acorn.example")).toHaveTextContent("On track");
    expect(within(row(container, "meadow.example")).getByRole("link", { name: /^Meadow Board/ })).toHaveAttribute("href", "/assets/meadow.example");
    expect(within(row(container, "meadow.example")).getByRole("link", { name: "Data sources: 0 of 1 live" })).toHaveAttribute("href", "/assets/meadow.example/sources");
    // A site with no number yet has an empty Overview, so its row opens its Data sources.
    expect(within(row(container, "ferns.example")).getByRole("link")).toHaveAttribute("href", "/assets/ferns.example/sources");
    fireEvent.click(within(row(container, "meadow.example")).getByRole("link", { name: /^Meadow Board/ }));
    expect(screen.getByText("Asset page")).toBeVisible();
  });

  it("states each asset's people, money and sources, and names what nobody reported", () => {
    const { container } = renderAssets();

    expect(row(container, "meadow.example")).toHaveTextContent("Not reported");
    expect(row(container, "ferns.example")).toHaveTextContent("no visitors reported");
    // A source the site does not use is not owed; the reads have not answered,
    // so the one owed source is not counted live.
    expect(within(row(container, "meadow.example")).getByText("0 of 1 data sources live; 1 not read")).toBeInTheDocument();
    expect(row(container, "ferns.example")).toHaveTextContent("No data sources listed for use");
  });

  it("offers Add a product as the page's one primary action, opened over the page", () => {
    const { container } = renderAssets();

    // A button, not a link (test/add-site.test.tsx pins what it opens).
    const action = screen.getByRole("button", { name: "Add a product" });
    expect(action).toHaveAttribute("data-add-site-open");
    expect(container.querySelector("[data-page-header]")?.contains(action)).toBe(true);
    expect(screen.getAllByRole("button", { name: "Add a product" })).toHaveLength(1);
  });

  it("keeps the first listed decision scoped to visible products and preserves its project", () => {
    const decision = { ask: "approve" as const, title: "Try a shorter form?", ageDays: 1, releases: 2 };
    const next = { capturedAt: "2026-08-01T11:59:30.000Z", oldestAgeDays: 1, working: [], decisions: [
      { ...decision, asset: "meadow.example", id: "hidden" },
      { ...decision, asset: "northwind.example", id: "review/me" },
      { ...decision, asset: "acorn.example", id: "later" },
    ] };
    const hidden = { "meadow.example": { list: false } };
    const { unmount } = renderAssets("/assets", ASSETS, hidden, false, next);
    expect(screen.getByRole("link", { name: "Review" })).toHaveAttribute("href", "/tasks/review%2Fme?project=northwind.example");
    expect(screen.getByRole("link", { name: "All decisions" })).toHaveAttribute("href", "/tasks?view=waiting");
    unmount();

    const narrowed = renderAssets("/assets?product=unlisted-product", ASSETS, hidden, false, next);
    expect(screen.queryByRole("link", { name: "Review" })).toBeNull();
    narrowed.unmount();
    const urgent = renderAssets("/assets", ASSETS, undefined, false, next);
    expect(screen.queryByRole("link", { name: "Review" })).toBeNull();
    urgent.unmount();
    renderAssets("/assets", ASSETS, hidden, false, { ...next, capturedAt: "2026-07-20T12:00:00Z" });
    expect(screen.queryByRole("link", { name: "Review" })).toBeNull();
  });

  it("fills missing reports from a fresh successful task read, without reviving closed or stale decisions", () => {
    const cards = [assetCard({ id: "meadow.example" }), assetCard({ id: "pine.example" })];
    const reading = taskBoard([
      project({ counts: { ...project().counts, waiting: 1 }, waiting: [
        item({ id: "md-closed", status: "closed", priority: 0 }), item({ choices: CHOICES }),
      ] }),
      project({ asset: "pine.example", ok: false }),
    ]);
    state.work = reading;
    const { container, unmount } = renderAssets("/assets", cards);
    expect(screen.getByRole("heading", { name: CHOICES.question })).toBeVisible();
    expect(screen.getByRole("link", { name: "Review" })).toHaveAttribute("href", "/tasks/md-1w2?project=meadow.example");
    expect(row(container, "meadow.example")).toHaveTextContent("1 in progress");
    expect(row(container, "pine.example")).toHaveTextContent("not measured");
    unmount();
    state.work = { ...reading, capturedAt: "2026-07-30T12:00:00.000Z" };
    renderAssets("/assets", cards);
    expect(screen.queryByRole("link", { name: "Review" })).toBeNull();
  });

  it("opens with one answer: which assets need attention, each named a way in", () => {
    const { container } = renderAssets();

    const answer = container.querySelector<HTMLElement>("[data-sites-answer]")!;
    expect(answer).toHaveAttribute("data-surface-hero");
    expect(answer).toHaveAttribute("data-sites-answer", "needs-you");
    expect(within(answer).getByRole("heading", { level: 2 })).toHaveTextContent("2 of 4 need attention");
    expect([...answer.querySelectorAll("a[data-sites-answer-site]")].map((link) => link.textContent)).toEqual(["Meadow Board", "Northwind"]);
    expect(answer.querySelector("[data-visitors-figure]")).toHaveTextContent("1,500");
  });

  it("says All on track when no asset needs attention, regardless of manual stage", () => {
    const calm = [assetCard({ id: "one.example" }), assetCard({ id: "two.example" })];
    const { container, unmount } = renderAssets("/assets", calm);
    expect(container.querySelector("[data-sites-answer]")).toHaveTextContent("All 2 on track");
    expect(container.querySelector("[data-health-split]")).toBeNull();
    expect(screen.getByRole("table", { name: "Portfolio" })).toBeInTheDocument();
    expect(screen.getAllByRole("heading", { name: "Portfolio" })).toHaveLength(1);
    unmount();
    const young = [assetCard({ id: "one.example" }), assetCard({ id: "two.example", status: "baselining" })];
    const second = renderAssets("/assets", young);
    expect(second.container.querySelector("[data-sites-answer]")).toHaveTextContent("All 2 on track");
  });

  it("includes a late reporting asset in attention counts during baselining", () => {
    const late = assetCard({ id: "late.example", status: "baselining", pulseReceivedAt: "2026-07-30T10:00:00.000Z" });
    const { container } = renderAssets("/assets", [late, assetCard({ id: "fine.example" })]);
    expect(row(container, late.id)).toHaveTextContent("At risk");
    expect(container.querySelector("[data-sites-answer]")).toHaveTextContent("1 of 2 at risk");
    expect(screen.queryByRole("button", { name: /setting up/i })).toBeNull();
  });

  it("answers for the portfolio, not the narrowed view", () => {
    const { container } = renderAssets("/assets?status=live");

    expect(container.querySelector("[data-sites-answer]")).toHaveTextContent("2 of 4 need attention");
    expect(container.querySelector("[data-assets-summary]")).toHaveTextContent("2 of 4 · stage: live");
  });

  it("leaves tasks, search clicks, the ledger and the traffic period to each asset's own page", () => {
    const { container } = renderAssets();

    expect(screen.queryByRole("group", { name: "Traffic period" })).toBeNull();
    expect(screen.queryByText(/open|urgent|No task data|Search clicks|Net ·/u)).toBeNull();
    expect(container.querySelector("table")).toBeNull();
  });
});

describe("/assets — the health split is the Health filter", () => {
  it("splits the whole portfolio by health word, worst first, with each count in its legend", () => {
    const { container } = renderAssets();

    const bar = screen.getByRole("img", { name: "Product health: 1 off track, 1 at risk, 2 on track" });
    expect([...bar.querySelectorAll("[data-segment]")].map((segment) => segment.getAttribute("data-segment"))).toEqual([
      "off-track", "at-risk", "on-track",
    ]);
    expect(bar.querySelector('[data-segment="off-track"]')!.className).toContain("bg-error");
    expect(bar.querySelector('[data-segment="on-track"]')!.className).not.toMatch(/bg-(error|warn)/u);
    expect(within(screen.getByRole("group", { name: "Health" })).getAllByRole("button").map((button) => button.textContent)).toEqual([
      "1 off track", "1 at risk", "2 on track",
    ]);
    expect(pressed("Health")).toEqual([]);
    expect(container.querySelector("[data-assets-summary]")).toBeNull();
  });

  it("shows only a word's assets on a press, and all of them on a second", () => {
    const { container } = renderAssets();

    fireEvent.click(screen.getByRole("button", { name: "2 on track" }));
    expect(shown(container)).toEqual(["acorn.example", "ferns.example"]);
    expect(pressed("Health")).toEqual(["2 on track"]);
    expect(container.querySelector('[data-segment="off-track"]')!.className).toContain("opacity-25");
    expect(container.querySelector("[data-assets-summary]")).toHaveTextContent("2 of 4 · health: on track");

    fireEvent.click(screen.getByRole("button", { name: "2 on track" }));
    expect(shown(container)).toHaveLength(4);
    expect(pressed("Health")).toEqual([]);
  });

  it("reads its filters from the URL, so a narrowed list is a link, and keeps a picked word nobody wears pressable", () => {
    const { container } = renderAssets("/assets?status=live&health=at-risk");
    expect(shown(container)).toEqual(["northwind.example"]);
    expect(screen.getByLabelText("Stage")).toHaveValue("live");
    expect(pressed("Health")).toEqual(["1 at risk"]);
    expect(container.querySelector("[data-assets-summary]")).toHaveTextContent("1 of 4 · stage: live · health: at risk");

    const nobody = renderAssets("/assets?health=monitor-only");
    expect(within(nobody.container.querySelector<HTMLElement>("[data-health-split]")!).getByRole("button", { name: "0 monitor only" }))
      .toHaveAttribute("aria-pressed", "true");
    expect(nobody.container.querySelector("[data-assets-summary]")).toHaveTextContent("0 of 4 · health: monitor only");
  });
});

describe("/assets — the stage", () => {
  it("counts every stage against the whole portfolio, not against the other filter", () => {
    renderAssets("/assets?health=off-track");

    expect(within(screen.getByLabelText("Stage")).getAllByRole("option").map((option) => option.textContent)).toEqual([
      "All stages",
      "Pre-launch · 0",
      "Onboarding · 1",
      "Live · 2",
      "Retired · 0",
    ]);
  });

  it("says nothing matches, and never calls it an empty portfolio", () => {
    const { container } = renderAssets("/assets?status=retired");

    expect(screen.getByText("No products match these filters")).toBeInTheDocument();
    expect(screen.queryByText("No products yet")).toBeNull();
    expect(shown(container)).toEqual([]);
    const summary = container.querySelector<HTMLElement>("[data-assets-summary]")!;
    expect(summary).toHaveTextContent("0 of 4 · stage: retired");
    expect(within(summary).getByRole("link", { name: "Clear" })).toBeInTheDocument();
  });

  it("combines name or domain search with stage, remembers it by URL, and clears only filters", () => {
    const { container } = renderAssets("/assets?product=BOARD&status=live&sort=name", ASSETS, undefined, true);
    expect(shown(container)).toEqual(["meadow.example"]);
    const search = screen.getByRole("searchbox", { name: "Find a product" });
    fireEvent.change(search, { target: { value: "northwind.example" } });
    expect(shown(container)).toEqual(["northwind.example"]);
    expect(screen.getByTestId("portfolio-path")).toHaveTextContent("product=northwind.example");
    fireEvent.change(search, { target: { value: "all" } });
    expect(shown(container)).toEqual([]);
    fireEvent.click(screen.getByRole("link", { name: "Clear" }));
    expect(screen.getByTestId("portfolio-path")).toHaveTextContent("/assets?sort=name");
    expect(search).toHaveValue("");
    expect(shown(container)).toHaveLength(4);
  });

  it("clears both filters at once and keeps the order", () => {
    const { container } = renderAssets("/assets?status=live&health=off-track&sort=name");
    expect(shown(container)).toEqual(["meadow.example"]);

    fireEvent.click(screen.getByRole("link", { name: "Clear" }));

    expect(shown(container)).toEqual(["acorn.example", "ferns.example", "meadow.example", "northwind.example"]);
    expect(screen.getByLabelText("Stage")).toHaveValue("all");
    expect(screen.getByRole("combobox", { name: "Sort by" })).toHaveDisplayValue("A–Z");
    expect(container.querySelector("[data-assets-summary]")).toBeNull();
  });

  /** On a phone the order and the stage wait behind one press; the health
   * legend is the picture's own and stays in view. */
  it("folds the order and the stage behind one phone control, counting only the stage", () => {
    const { container } = renderAssets("/assets?status=live&health=at-risk&sort=name");
    const control = screen.getByRole("button", { name: "Order & stage, 1 on" });
    expect(control).toHaveClass("sm:hidden");
    const filters = container.querySelector("[data-assets-filters]")!;
    expect(filters).toHaveClass("max-sm:hidden");
    expect(filters).toContainElement(screen.getByRole("combobox", { name: "Sort by" }));
    expect(filters).not.toContainElement(screen.getByRole("group", { name: "Health" }));
    fireEvent.click(control);
    expect(filters).not.toHaveClass("max-sm:hidden");
  });
});

describe("/assets — the orderings", () => {
  it("keeps the saved order by default, with nothing to clear", () => {
    renderAssets();
    expect(screen.getByRole("combobox", { name: "Sort by" })).toHaveDisplayValue("Your order");
    expect(screen.queryByRole("link", { name: "Clear" })).toBeNull();
  });

  it("orders from the URL: who needs attention, people and name", () => {
    const byHealth = renderAssets("/assets?sort=health");
    expect(shown(byHealth.container)).toEqual(["meadow.example", "northwind.example", "acorn.example", "ferns.example"]);
    expect(screen.getByRole("combobox", { name: "Sort by" })).toHaveDisplayValue("Needs attention");
    byHealth.unmount();

    // A site with no finished day sinks below every measured one.
    const byPeople = renderAssets("/assets?sort=users", [ASSETS[3]!, ...ASSETS.slice(0, 3)]);
    expect(shown(byPeople.container)).toEqual(["meadow.example", "northwind.example", "acorn.example", "ferns.example"]);
    byPeople.unmount();

    const byName = renderAssets("/assets?sort=name");
    expect(shown(byName.container)).toEqual(["acorn.example", "ferns.example", "meadow.example", "northwind.example"]);
  });

  it("falls back to the saved order when the URL carries an ordering it cannot name", () => {
    for (const old of ["whatever-an-old-bookmark-said", "work", "trend", "net"]) {
      const { container, unmount } = renderAssets(`/assets?sort=${old}`);
      expect(shown(container)).toEqual(["meadow.example", "northwind.example", "acorn.example", "ferns.example"]);
      expect(screen.getByRole("combobox", { name: "Sort by" })).toHaveDisplayValue("Your order");
      unmount();
    }
  });

  it("switches between name and saved order", () => {
    const { container } = renderAssets();

    fireEvent.change(screen.getByRole("combobox", { name: "Sort by" }), { target: { value: "name" } });
    expect(shown(container)).toEqual(["acorn.example", "ferns.example", "meadow.example", "northwind.example"]);
    fireEvent.change(screen.getByRole("combobox", { name: "Sort by" }), { target: { value: "seed" } });
    expect(shown(container)).toEqual(["meadow.example", "northwind.example", "acorn.example", "ferns.example"]);
  });
});

/** A site whose Home and Sites list switch is off is listed nowhere here and
 * counted as hidden; an archived site stays off until restored. */
describe("/assets — assets hidden by their own switch", () => {
  it("leaves a list-off asset out of the rows, the answer and the stage counts, and says how many are hidden", () => {
    const { container } = renderAssets("/assets", ASSETS, { "northwind.example": { list: false } });
    expect(shown(container)).toEqual(["meadow.example", "acorn.example", "ferns.example"]);
    expect(container.querySelector("[data-sites-answer]")).toHaveTextContent("1 of 3 off track");
    expect(container.querySelector("[data-assets-summary]")).toHaveTextContent(/^3 shown\s*·\s*1 hidden$/u);
    expect(container.querySelector("[data-assets-hidden]")).toHaveAttribute("data-assets-hidden", "1");
    expect(screen.getByRole("option", { name: "Live · 1" })).toBeInTheDocument();
  });

  it("keeps archived assets hidden even with a saved list switch", () => {
    const retired = ASSETS.map((card) => (card.id === "acorn.example" ? { ...card, status: "retired" } : card));
    const off = renderAssets("/assets", retired);
    expect(shown(off.container)).toEqual(["meadow.example", "northwind.example", "ferns.example"]);
    expect(off.container.querySelector("[data-assets-hidden]")).toHaveAttribute("data-assets-hidden", "1");
    off.unmount();
    const on = renderAssets("/assets", retired, { "acorn.example": { list: true } });
    expect(shown(on.container)).toEqual(["meadow.example", "northwind.example", "ferns.example"]);
    expect(on.container.querySelector("[data-assets-hidden]")).toHaveAttribute("data-assets-hidden", "1");
  });

  it("excludes archived assets from rows, answer and health bar", () => {
    const retired = ASSETS.map((card) => (card.id === "meadow.example" ? { ...card, status: "retired" } : card));
    const { container } = renderAssets("/assets", retired, { "meadow.example": { list: true } });
    expect(row(container, "meadow.example")).toBeNull();
    // Northwind at risk, of the three watched sites.
    expect(container.querySelector("[data-sites-answer]")).toHaveTextContent("1 of 3 at risk");
    expect(container.querySelector("[data-health-split]")).not.toHaveTextContent("Retired");
  });

  it("says every asset is hidden rather than that there are none", () => {
    const { container } = renderAssets("/assets", ASSETS.slice(0, 2), { "meadow.example": { list: false }, "northwind.example": { list: false } });
    expect(screen.getByText("Every product is hidden")).toBeInTheDocument();
    expect(screen.queryByText("No products yet")).toBeNull();
    expect(container.querySelector("[data-assets-hidden]")).toHaveTextContent("2 hidden");
  });
});

/** The answer, the split and the controls are how sites are compared; over
 * one site they would sort a single row. */
describe("/assets — the comparison arrives with a second site", () => {
  function machinery(container: HTMLElement) {
    return {
      answer: container.querySelector("[data-sites-answer]"),
      split: container.querySelector("[data-health-split]"),
      filters: container.querySelector("[data-assets-filters]"),
      order: screen.queryByRole("combobox", { name: "Sort by" }),
      stage: screen.queryByLabelText("Stage"),
      summary: container.querySelector("[data-assets-summary]"),
    };
  }
  const none = { answer: null, split: null, filters: null, order: null, stage: null, summary: null };

  it("with no assets, is its header, Add a product and one empty state", () => {
    const { container } = renderAssets("/assets", []);
    expect(machinery(container)).toEqual(none);
    expect(screen.getByText("No products yet")).toBeInTheDocument();
    expect(container.querySelector("[data-assets-empty]")).toHaveAttribute("data-surface-hero");
    expect(screen.getAllByRole("button")).toEqual([screen.getByRole("button", { name: "Add a product" })]);
    expect(container.querySelector("[data-assets-age]")).toBeNull();
  });

  it("with one asset, is that asset's row and nothing to filter, order or add up", () => {
    const { container } = renderAssets("/assets?status=retired&health=at-risk", [ASSETS[0]!]);
    expect(machinery(container)).toEqual(none);
    expect(shown(container)).toEqual(["meadow.example"]);
    expect(screen.queryByText("No products match these filters")).toBeNull();
    expect(container.querySelector("[data-assets-age]")).toHaveTextContent("Updated just now");
  });

  it.each([
    ["2026-08-01T11:59:01.000Z", "Updated just now"],
    ["2026-08-01T11:59:00.000Z", "Updated 1m ago"],
    ["2026-08-01T12:01:00.000Z", "Update time unknown"],
    ["", "Update time unknown"],
  ])("uses the report clock without treating invalid times as recent (%s)", (generatedAt, label) => {
    state.generatedAt = generatedAt;
    const { container } = renderAssets();
    expect(container.querySelector("[data-assets-age]")).toHaveTextContent(label);
  });

  it("with two assets, compares them", () => {
    const { container } = renderAssets("/assets", ASSETS.slice(0, 2));
    const shownMachinery = machinery(container);
    expect(shownMachinery.answer).toHaveTextContent("2 of 2 need attention");
    expect(shownMachinery.split).not.toBeNull();
    expect(shownMachinery.order).not.toBeNull();
    expect(shownMachinery.stage).not.toBeNull();
    expect(shown(container)).toEqual(["meadow.example", "northwind.example"]);
  });
});

function PathProbe() {
  const location = useLocation();
  return <output data-testid="portfolio-path">{location.pathname}{location.search}{location.hash}</output>;
}

function comparisonColumns(container: HTMLElement): string[] {
  return [...container.querySelectorAll('[role="columnheader"][data-portfolio-column]')].map((cell) => cell.getAttribute("data-portfolio-column")!);
}

describe("Portfolio reports", () => {
  it("combines measured channel shares and keeps an opportunity actionable", () => {
    const channel = (sessions: number, direct: number) => ({ windowStart: "2026-07-04", windowEnd: "2026-07-31", rows: [
      { channel: "Organic Search", sessions, share: sessions / (sessions + direct) },
      { channel: "Direct", sessions: direct, share: direct / (sessions + direct) },
    ] });
    const { container } = renderAssets("/assets", [
      { ...ASSETS[0]!, channels: channel(30, 10), findings: [{ key: "concentration-risk", title: "Diversify search referrals", kind: "opportunity" }] },
      { ...ASSETS[1]!, channels: channel(45, 15) },
    ]);
    expect(container.querySelector('[data-channel="Organic Search"]')).toHaveAttribute("data-channel-share", "0.7500");
    expect(container.querySelector('[data-channel="Direct"]')).toHaveAttribute("data-channel-share", "0.2500");
    const gaps = container.querySelector<HTMLElement>("[data-home-gaps]")!;
    const more = within(gaps).queryByRole("button", { name: /show \d+ more/i });
    if (more) fireEvent.click(more);
    expect(within(gaps).getByRole("button", { name: "Make a task for Diversify search referrals" })).toBeInTheDocument();
  });

  it.each([false, true])("shows a permitted next step when saved channel data is missing (read-only: %s)", restricted => {
    state.readOnly = restricted ? "Viewer access" : null;
    renderAssets("/assets", [ASSETS[0]!]);
    const growth = screen.getByRole("region", { name: "Where visitors come from" });
    if (restricted) {
      expect(within(growth).getByText(/owner or operator/u)).toBeVisible();
      expect(within(growth).queryByRole("link")).toBeNull();
    } else {
      const source = within(growth).getByRole("link", { name: "Review data sources for Meadow Board" });
      expect(source).toHaveAttribute("href", "/assets/meadow.example/sources");
      fireEvent.click(source);
      expect(screen.getByText("Asset page")).toBeVisible();
    }
  });

  it("keeps a reported zero out of channel setup guidance", () => {
    renderAssets("/assets", [{ ...ASSETS[0]!, channels: { windowStart: "2026-07-04", windowEnd: "2026-07-31",
      rows: [{ channel: "Organic Search", sessions: 0, share: 0 }] } }]);
    const growth = screen.getByRole("region", { name: "Where visitors come from" });
    expect(within(growth).getByRole("listitem")).toHaveTextContent("0%");
    expect(within(growth).queryByRole("link")).toBeNull();
  });

  it("retains filters, unrelated query state, and an explicit saved order when clearing filters", () => {
    const { container } = renderAssets("/assets?status=live&health=at-risk&sort=seed&range=7#comparison", ASSETS, undefined, true);
    expect(shown(container)).toEqual(["northwind.example"]);
    expect(screen.getByRole("combobox", { name: "Sort by" })).toHaveDisplayValue("Your order");
    expect(screen.getByRole("combobox", { name: "Stage" })).toHaveValue("live");
    expect(screen.getByTestId("portfolio-path")).toHaveTextContent("/assets?status=live&health=at-risk&sort=seed&range=7#comparison");
    fireEvent.click(screen.getByRole("link", { name: "Clear" }));
    expect(screen.getByTestId("portfolio-path")).toHaveTextContent("/assets?sort=seed&range=7");
    expect(shown(container)).toEqual(ASSETS.map((asset) => asset.id));
  });

  it("records an explicit Your order selection in the address", () => {
    const { container } = renderAssets("/assets", [ASSETS[2]!, ASSETS[0]!, ASSETS[1]!], undefined, true);
    fireEvent.change(screen.getByRole("combobox", { name: "Sort by" }), { target: { value: "seed" } });
    expect(screen.getByTestId("portfolio-path")).toHaveTextContent("sort=seed");
    expect(shown(container)).toEqual(["acorn.example", "meadow.example", "northwind.example"]);
  });

  it("compares measured delivery counts and leaves unmeasured work unknown", () => {
    const work = { open: 4, highPriority: null, inProgress: 2, blocked: 3, closedRecent: 5, priorities: null, capturedAt: "2026-08-01T11:00:00Z" };
    const { container } = renderAssets("/assets", [ASSETS[2]!, { ...ASSETS[0]!, work }], undefined, true);
    expect(shown(container)).toEqual(["acorn.example", "meadow.example"]);
    expect(comparisonColumns(container)).toEqual(["people", "revenue", "sources", "work"]);
    expect(row(container, "meadow.example")).toHaveTextContent("2 in progress");
    expect(row(container, "meadow.example")).toHaveTextContent(/3 blocked\s*5 done in 7 days/);
    expect(row(container, "acorn.example")).toHaveTextContent("not measured");
  });

  it("counts finished tasks over the same calendar week as the TV", () => {
    const done = { now: 3, notDone: 0, lastWeek: 4, lastWeekTotal: 6, lastMonday: 1 };
    const work = { open: 4, highPriority: null, inProgress: 2, blocked: 0, closedRecent: 5, priorities: null, capturedAt: "2026-08-01T11:00:00Z",
      weeks: { weekStart: "2026-07-27", daysIn: 6, done } as never };
    const { container } = renderAssets("/assets", [{ ...ASSETS[0]!, work }, ASSETS[2]!], undefined, true);
    expect(row(container, "meadow.example")).toHaveTextContent("3 done this week");
  });
});
