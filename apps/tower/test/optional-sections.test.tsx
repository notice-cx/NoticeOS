// A product's Journeys and Search are among its sections only once it has a
// journey or a search source. Their addresses open either way, and Settings
// lists each missing one with the step that adds it.

import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AssetDetailPayload } from "@shared/asset-detail";
import type { AssetDetailView } from "@shared/asset-detail-views";
import type { AssetIntegrations } from "@shared/integrations";
import { assetDetailKey } from "@/hooks/useAssetDetail";
import { BrowserRuntimeProvider } from "@/lib/browser-context";
import { createBrowserRuntime } from "@/lib/browser-runtime";
import { AssetDetailRoute } from "@/routes/AssetDetailRoute";
import { hasJourneys, hasSearch, missesProductFunnels } from "@/routes/asset-detail/optional-sections";
import { everyTabPayload, viewOf, withEverySection } from "./asset-detail-fixture";
import { loadAssetTabs } from "./lazy-code";

type Lane = AssetIntegrations["lanes"][number];

const runtimes: ReturnType<typeof createBrowserRuntime>[] = [];
beforeAll(loadAssetTabs);
afterEach(() => { for (const runtime of runtimes.splice(0)) runtime.retire(); });

function lane(id: string, cell: Partial<Lane["cell"]> = {}): Lane {
  const base = everyTabPayload().integrations.lanes[0]!;
  return { ...base, catalog: { ...base.catalog, id, label: id }, cell: { ...base.cell, laneId: id, ...cell } };
}
const live = (id: string) => lane(id, { declared: "live", effective: "live", mapped: true });

/** A content site: Google Analytics and an ad network, and nothing else. */
function contentSite(...more: Lane[]): AssetDetailPayload {
  const data = everyTabPayload();
  data.panelConfig = { ...data.panelConfig, trackedQueries: null, roster: null };
  data.ga4Config = { ...data.ga4Config, valueEvents: ["sign_up"] };
  data.integrations = { ...data.integrations, lanes: [live("ga4"), live("ad-network"), lane("gsc"), lane("posthog"), ...more]
    .filter(({ catalog }, index, all) => all.findLastIndex((other) => other.catalog.id === catalog.id) === index) };
  const nothing = { series: [], provisionalFrom: null, collectedAt: null, timeZoneChanges: [] };
  data.performance = { ...data.performance,
    webSearchClicks: { google: nothing, bing: nothing }, webSearchImpressions: { google: nothing, bing: nothing } };
  data.executive = null;
  data.flags = { ...data.flags, open: [], openError: 0 };
  return data;
}

function open(data: AssetDetailPayload, view: AssetDetailView, role: "operator" | "viewer" = "operator") {
  const id = crypto.randomUUID();
  const runtime = createBrowserRuntime({ mode: "hosted", workspaceId: id, principalId: id,
    sessionId: crypto.randomUUID(), clientGeneration: 1 }, {
    origin: window.location.origin, sendAnswer: async () => {}, fetch: vi.fn(async () => Response.json({})),
  });
  runtime.queries.setDefaultOptions({ queries: { retry: false } });
  runtime.queries.setQueryData(assetDetailKey(data.asset.id, view), viewOf(data, view));
  runtimes.push(runtime);
  return render(<BrowserRuntimeProvider value={{ runtime, workspaceLabel: "East", workspaceRole: role }}>
    <QueryClientProvider client={runtime.queries}>
      <MemoryRouter initialEntries={[`/assets/${data.asset.id}${view === "overview" ? "" : `/${view}`}`]}>
        <Routes><Route path="/assets/:id/:tab?" element={<AssetDetailRoute />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>
  </BrowserRuntimeProvider>);
}

const named = (role: "tab" | "link", area: Pick<typeof screen, "getAllByRole">) =>
  area.getAllByRole(role).map((item) => item.textContent!.replace(/\d+$/, "").trim());
const bar = () => named("tab", screen);
function allSections() {
  fireEvent.click(screen.getByRole("button", { name: "All sections" }));
  return named("link", within(screen.getByRole("dialog", { name: "All product sections" })));
}

describe("a product's own sections", () => {
  it("leaves Journeys and Search out for a product that connects only analytics and an ad network", async () => {
    open(contentSite(), "overview");
    await screen.findByRole("tab", { name: "Overview" });
    expect(bar()).toEqual(["Overview", "Growth", "Money", "Tasks", "Results", "Bot Detector"]);
    expect(allSections()).toEqual([
      "Overview", "Growth", "Money", "Health", "Alerts", "Tasks", "Results", "Bot Detector", "Data sources", "Settings",
    ]);
  });

  it("lists them once the product has a journey and a tracked term", async () => {
    open(withEverySection(contentSite()), "overview");
    await screen.findByRole("tab", { name: "Overview" });
    expect(allSections()).toEqual(expect.arrayContaining(["Journeys", "Search"]));
  });

  it.each([
    ["journeys", "Journeys", "Create journey"],
    ["search", "Search", "No search numbers yet"],
  ] as const)("still opens the %s address of a product without it", async (view, label, step) => {
    const { container } = open(contentSite(), view);
    expect(await screen.findByText(step)).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: label })).toHaveAttribute("aria-selected", "true");
    expect(container.querySelector('[role="tabpanel"]')).toHaveAttribute("aria-labelledby", `asset-tab-${view}`);
    expect(allSections()).toContain(label);
  });
});

describe("what counts as having a section", () => {
  // The newest attempt is the only one a cell's evidence describes.
  const failed: Partial<Lane["cell"]> = { effective: "degraded", evidence: [{
    polarity: "against", source: "Search Console failed", detail: "HTTP 403", at: "2026-07-05T02:00:00.000Z",
  }] };
  const off: Partial<Lane["cell"]> = { declared: "skipped", effective: "skipped" };
  it.each<[string, boolean, Lane]>([
    ["never connected", false, lane("gsc")],
    ["live", true, live("bing-webmaster")],
    ["connected and waiting for its first numbers", true, lane("gsc", { mapped: true })],
    ["connected, its newest update failed", true, lane("gsc", { ...failed, mapped: true })],
    ["with numbers, its newest update failed", true, lane("gsc", { ...failed, collected: true })],
    ["turned off before it collected anything", false, lane("gsc", { ...off, mapped: true })],
    ["turned off after a failed update, with numbers from before", true, lane("gsc", { ...failed, ...off, collected: true })],
    ["of another kind, with numbers", false, lane("ga4", { ...live("ga4").cell, collected: true })],
  ])("reads a source %s as search: %s", (_, expected, source) => {
    expect(hasSearch(contentSite(source))).toBe(expected);
  });

  it("counts a tracked term with no source", () => {
    expect(hasSearch(withEverySection(contentSite()))).toBe(true);
  });

  it("counts a saved journey, not an emptied list", () => {
    const data = contentSite();
    expect(hasJourneys(data)).toBe(false);
    expect(hasJourneys({ ga4Config: { ...data.ga4Config, journeys: [] } })).toBe(false);
    expect(hasJourneys(withEverySection(data))).toBe(true);
  });

  it("offers product funnels only where product analytics can still be connected", () => {
    expect(missesProductFunnels(contentSite())).toBe(true);
    expect(missesProductFunnels(contentSite(live("posthog")))).toBe(false);
    expect(missesProductFunnels(contentSite(lane("posthog", { mapped: true })))).toBe(false);
    expect(missesProductFunnels(contentSite(lane("posthog", { declared: "skipped", effective: "skipped" })))).toBe(false);
  });
});

describe("More sections, on Settings", () => {
  const steps = () => within(screen.getByRole("heading", { name: "More sections" }).closest("section")!)
    .getAllByRole("link").map((link) => [link.textContent, link.getAttribute("href")]);

  it("names the one step that adds each missing section", async () => {
    open(contentSite(), "settings");
    await screen.findByRole("heading", { name: "More sections" });
    expect(steps()).toEqual([
      ["Create a journey", "/assets/meadow.example/journeys"],
      ["Connect a search source", "/assets/meadow.example/sources"],
      ["Connect PostHog", "/assets/meadow.example/sources"],
    ]);
  });

  it("leaves the search step to Tracked search terms when that card already asks for the source", async () => {
    const data = contentSite();
    data.integrations = { ...data.integrations, lanes: [lane("gsc"), lane("posthog")] };
    const { container } = open(data, "settings");
    await screen.findByRole("heading", { name: "More sections" });
    expect(steps().map(([step]) => step)).toEqual(["Create a journey", "Connect PostHog"]);
    expect(container.querySelector("[data-tracked-terms-needs-search]")).toHaveAttribute("href", "/assets/meadow.example/sources");
  });

  it("goes away once nothing is missing, and is never shown to a viewer", async () => {
    const { unmount } = open(withEverySection(contentSite(live("posthog"))), "settings");
    await screen.findByRole("heading", { name: "Tracked search terms" });
    expect(screen.queryByRole("heading", { name: "More sections" })).toBeNull();
    unmount();

    open(contentSite(), "settings", "viewer");
    await screen.findByRole("tab", { name: "Settings" });
    expect(screen.queryByRole("heading", { name: "More sections" })).toBeNull();
  });
});
