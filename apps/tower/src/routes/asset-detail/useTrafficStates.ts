import { sourceReadings } from "@shared/connection-status";
import type { AssetDetailPayload } from "@shared/asset-detail";
import { useConnections } from "@/hooks/useConnections";
import { trafficStates, type TrafficStates } from "@/lib/traffic-reading";

/** The traffic sources of one site that report no newer days, from the
 * connection reads its Overview uses. */
export function useTrafficStates(data: Pick<AssetDetailPayload, "asset" | "integrations">, nowMs: number): TrafficStates {
  const { credentials, items } = useConnections();
  return trafficStates(data.asset, sourceReadings(data.asset.id, data.integrations.sources, { credentials, items }, nowMs), nowMs);
}
