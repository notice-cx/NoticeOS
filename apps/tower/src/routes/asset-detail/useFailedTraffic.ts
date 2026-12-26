import { sourceReadings } from "@shared/connection-status";
import type { AssetDetailPayload } from "@shared/asset-detail";
import { useConnections } from "@/hooks/useConnections";
import { failedTraffic, type FailedTraffic } from "@/lib/traffic-reading";

/** The traffic sources of one site whose newest days are unread, from the
 * connection reads its Overview uses. */
export function useFailedTraffic(data: Pick<AssetDetailPayload, "asset" | "integrations">, nowMs: number): FailedTraffic {
  const { credentials, items } = useConnections();
  return failedTraffic(data.asset, sourceReadings(data.asset.id, data.integrations.sources, { credentials, items }, nowMs), nowMs);
}
