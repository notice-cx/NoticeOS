import type { AssetDetailCore } from "@shared/asset-detail-views";
import { productConnection } from "@shared/product";

// The sections a product has only once it has something to show in them. A
// connected Google Analytics turns none of them on: it counts visits, and says
// nothing about what the product is for.

/** The data sources a product's search numbers come from. */
const SEARCH_LANE_IDS: ReadonlySet<string> = new Set(["gsc", "bing-webmaster", "dataforseo"]);

export function hasJourneys(data: Pick<AssetDetailCore, "ga4Config">): boolean {
  return (data.ga4Config.journeys?.length ?? 0) > 0;
}

/** A search source that collected something, one connected here and still in
 * use, or a tracked term. A failed update takes nothing away: what was
 * collected before it is still drawn. */
export function hasSearch(data: Pick<AssetDetailCore, "integrations" | "panelConfig">): boolean {
  return (data.panelConfig.trackedQueries?.length ?? 0) > 0 || data.integrations.lanes.some(({ catalog, cell }) =>
    SEARCH_LANE_IDS.has(catalog.id) &&
    (cell.collected === true || (cell.declared !== "skipped" && cell.declared !== "not-applicable" &&
      (cell.declared === "live" || cell.mapped === true))));
}

/** Product analytics can be connected here and is not: neither connected and
 * waiting for its first report, nor turned off for this product. */
export function missesProductFunnels(data: Pick<AssetDetailCore, "integrations">): boolean {
  const { lanes } = data.integrations;
  const posthog = lanes.find(({ catalog }) => catalog.id === "posthog");
  return posthog !== undefined && posthog.cell.mapped !== true && productConnection(lanes) === "not-connected";
}
