import type { AssetDetailPayload } from "@shared/asset-detail";
import { formatCalendarDate } from "@/lib/format";

export const SIGNED_IN_USERS = "signed_in_users";

function accountCount(value: number | null) {
  return value !== null && Number.isSafeInteger(value) && value >= 0;
}

// Only this explicit count represents signed-in accounts. Keep it in view
// even when the product sends more metrics than the overview strip can show.
export function reportMetrics({ metrics, wiring }: Pick<AssetDetailPayload, "metrics" | "wiring">) {
  const signed = metrics.find(metric => metric.name === SIGNED_IN_USERS);
  if (!signed) return metrics;
  const others = metrics.filter(metric => metric.name !== SIGNED_IN_USERS);
  if (!wiring.lastPulseDate || !accountCount(signed.last24h)) return others;
  return [{ ...signed, series: signed.series.filter(point => accountCount(point.v)) }, ...others];
}

export function signedInCaption(reportDate: string) {
  return `Distinct accounts in 24h · ${formatCalendarDate(reportDate)} report`;
}
