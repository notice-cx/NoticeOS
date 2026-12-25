import { describe, expect, it } from "vitest";
import { render } from "./render";
import type { WallWidget } from "@shared/wall-layout";
import { SiteRows } from "@/components/wall/SiteRows";
import { WallWork } from "@/components/wall/WallWork";
import { RevenueHero } from "@/components/wall/RevenueHero";
import { WALL_FIXTURE_NOW, wallFixturePayload, wallFixtureRealtime } from "../e2e/wall-fixture";

const nowMs = Date.parse(WALL_FIXTURE_NOW);
const data = () => wallFixturePayload();
const portfolio: WallWidget = { id: "portfolio", type: "sites", width: 1, settings: { metrics: [
  { id: "counts", source: "product-counts", display: "multi", size: "wide" },
  { id: "live", source: "momentum", display: "number", size: "narrow", title: "People now", icon: false },
  { id: "trend", source: "four-weeks", display: "compare", size: "standard", reference: false, axes: false },
] } };

function rows(widget = portfolio) {
  return <SiteRows assets={data().assets} ga4Realtime={wallFixtureRealtime()} nowMs={nowMs} widget={widget} />;
}

describe("configured Wall metrics", () => {
  it.each([false, true])("applies the shared Portfolio row separator choice without changing tiles or tracks (configured=%s)", configured => {
    const shown: WallWidget = { id: "portfolio", type: "sites", width: 1, settings: { ...(configured ? portfolio.settings : {}) } };
    const view = render(rows(shown));
    const tiles = () => [...view.container.querySelectorAll("[data-wall-metric]")].map(tile => [tile.getAttribute("data-wall-metric"), tile.getAttribute("data-metric-size")]);
    const before = tiles();
    const tracks = [...view.container.querySelectorAll<HTMLElement>("[data-site-row]")].map(row => row.style.getPropertyValue("--wall-metric-tracks"));
    expect(view.container.querySelector("[data-wall-sites]")).not.toHaveAttribute("data-row-separators");
    view.rerender(rows({ ...shown, settings: { ...shown.settings, rowBackground: false } }));
    expect(view.container.querySelector("[data-wall-sites]")).toHaveAttribute("data-row-separators", "hidden");
    expect(tiles()).toEqual(before);
    expect([...view.container.querySelectorAll<HTMLElement>("[data-site-row]")].map(row => row.style.getPropertyValue("--wall-metric-tracks"))).toEqual(tracks);
    view.rerender(rows({ ...shown, settings: { ...shown.settings, rowBackground: true } }));
    expect(view.container.querySelector("[data-wall-sites]")).not.toHaveAttribute("data-row-separators");
  });
  it("preserves saved positions for individual product counters", () => {
    const asset = data().assets.find(asset => asset.counters?.cards.length)!;
    const card = asset.counters!.cards[0]!;
    const widget: WallWidget = { id: "portfolio", type: "sites", width: 1, settings: { metrics: [
      { id: "count", source: "product-count", metricKey: card.metric, display: "number", size: "standard" },
      { id: "live", source: "momentum", display: "momentum", size: "standard" },
    ] } };
    const { container } = render(<SiteRows assets={[asset]} ga4Realtime={wallFixtureRealtime()} nowMs={nowMs} widget={widget} />);
    expect([...container.querySelectorAll("[data-wall-metric]")].map(tile => tile.getAttribute("data-wall-metric"))).toEqual(["count", "live"]);
  });
  it("applies one portfolio template to asset-specific readings and reserves the same tracks when product counts are absent", () => {
    const { container } = render(rows());
    const assetRows = [...container.querySelectorAll<HTMLElement>("[data-site-row]")];
    expect(new Set(assetRows.map(row => row.style.getPropertyValue("--wall-metric-tracks"))).size).toBe(1);
    for (const row of assetRows) {
      expect(row.firstElementChild).toHaveAttribute("data-site-name");
      expect(row.querySelectorAll("[data-wall-metric-cell]")).toHaveLength(3);
      const tiles = [...row.querySelectorAll("[data-wall-metric]")];
      expect(tiles.slice(0, 2).map(tile => tile.getAttribute("data-wall-metric"))).toEqual(["live", "trend"]);
      const live = row.querySelector('[data-wall-metric="live"]')!;
      expect(live).toHaveAttribute("data-metric-size", "narrow");
      expect(live.querySelector("h3")).toHaveTextContent("People now");
      expect(live.querySelector("h3 svg")).toBeNull();
      expect(live.querySelector(".wall-metric-bars")).toBeNull();
    }
    const mosaic = container.querySelector('[data-site-row="mosaic.example"]')!;
    expect(mosaic.querySelector('[data-live-count]')).toHaveTextContent("21");
    expect(mosaic.querySelector('[data-wall-metric="counts"]')).not.toBeNull();
    const missing = assetRows.find(row => !row.querySelector('[data-wall-metric="counts"]'));
    expect(missing).toBeDefined();
    expect(container.querySelector("button")).toBeNull();
  });

  it("removes the reference line and marks hidden axes while keeping the current series", () => {
    const { container } = render(rows());
    const trend = container.querySelector('[data-site-row="mosaic.example"] [data-wall-metric="trend"]')!;
    expect(trend).toHaveAttribute("data-metric-axes", "hidden");
    expect(trend.querySelector("[data-prior-weeks]")).toBeNull();
    expect(trend.querySelector("[data-trend-line]")).not.toBeNull();
  });

  it("renders a selected product count with its own label and preserves unknown readings", () => {
    const payload = data();
    const asset = payload.assets.find(asset => asset.counters?.cards.length)!;
    const card = asset.counters!.cards[0]!;
    card.value = null;
    const widget: WallWidget = { id: "portfolio", type: "sites", width: 1, settings: { metrics: [{ id: "count", source: "product-count", metricKey: card.metric, display: "number", size: "standard" }] } };
    const { container } = render(<SiteRows assets={[asset]} nowMs={nowMs} widget={widget} />);
    expect(container.querySelector('[data-wall-metric="count"]')).toHaveAccessibleName(card.label);
    expect(container.querySelector('[aria-label="Unavailable"]')).not.toBeNull();
    expect(container.querySelector(".wall-metric-value")).not.toHaveTextContent("0");
  });

  it("uses the configured work order and converts cumulative totals to number displays without inventing history", () => {
    const payload = data();
    const widget: WallWidget = { id: "work", type: "work", width: 1, settings: { metrics: [
      { id: "done", source: "done", display: "number", size: "narrow", title: "Completed" },
      { id: "blocked", source: "blocked", display: "number", size: "wide" },
    ] } };
    const { container } = render(<WallWork projects={payload.assets.map(asset => asset.work)} operator={payload.operator} nowMs={nowMs} widget={widget} />);
    expect([...container.querySelectorAll("[data-wall-metric]")].map(tile => tile.getAttribute("data-wall-metric"))).toEqual(["done", "blocked"]);
    expect(container.querySelector('[data-wall-metric="done"]')).toHaveAccessibleName("Completed");
    expect(container.querySelector(".wall-metric-plot")).toBeNull();
  });

  it("removes the revenue reference from the plotted data and preserves the expanded tile", () => {
    const payload = data();
    const widget: WallWidget = { id: "revenue", type: "revenue", width: 1, settings: { metrics: [{ id: "income", source: "revenue", display: "cumulative", size: "wide", reference: false, title: "Income" }] } };
    const { container } = render(<RevenueHero assets={payload.assets} portfolio={payload.portfolio} nowMs={nowMs} widget={widget} />);
    const tile = container.querySelector('[data-wall-metric="income"]');
    expect(tile).toHaveAccessibleName("Income");
    expect(tile).toHaveAttribute("data-metric-expanded");
    expect(tile?.querySelector("[data-metric-previous-total]")).toBeNull();
    expect(tile?.querySelector(".wall-metric-chart svg")).not.toBeNull();
  });
});
