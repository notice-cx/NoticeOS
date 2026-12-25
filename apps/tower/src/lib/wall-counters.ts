import type { AssetCard, CounterCard } from "@shared/wall";
import type { WallWidgetSettings } from "@shared/wall-layout";

export type WallPulseMetrics = WallWidgetSettings["pulseMetrics"];

/** The metrics a saved layout chose for an asset; absent means its defaults, [] none. */
function selectedPulseMetrics(asset: AssetCard, choices: WallPulseMetrics): readonly string[] {
  return choices && Object.hasOwn(choices, asset.id)
    ? choices[asset.id]!
    : asset.counters?.defaultMetrics ?? [];
}

export function visiblePulseCounters(asset: AssetCard, choices: WallPulseMetrics): CounterCard[] {
  const cards = new Map((asset.counters?.cards ?? []).map((card) => [card.metric, card]));
  return selectedPulseMetrics(asset, choices).flatMap((metric) => {
    const card = cards.get(metric);
    return card?.value != null ? [card] : [];
  });
}
