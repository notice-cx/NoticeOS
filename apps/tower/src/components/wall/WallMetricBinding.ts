import { createContext, createElement, useContext, type ReactNode } from "react";
import type { WallMetricTile } from "@shared/wall-layout";

/** The saved tile a metric draws: its title, size and which marks it shows. */
interface MetricBinding { tile: WallMetricTile; assetId?: string; configured?: boolean }
const Binding = createContext<MetricBinding | null>(null);

export function WallMetricBinding({ children, ...binding }: MetricBinding & { children: ReactNode }) {
  return createElement(Binding.Provider, { value: binding }, children);
}

/** The binding above this tile; null for a tile drawn without a saved one. */
export function useWallMetricBinding(): MetricBinding | null {
  return useContext(Binding);
}
