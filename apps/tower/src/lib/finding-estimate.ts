import { ESTIMATE_DAYS } from "@noticeos/contract/finding-traffic";
import type { ExecutiveEvidence, ExecutiveInsight } from "@shared/asset-detail";
import { RATE_DAYS } from "@shared/revenue-rates";
import { formatInt, formatMoney, formatMoneyRate, formatUsd } from "./format";

const TRAFFIC = { sessions: "visits", pageViews: "page views" } as const;
const RATE = { sessions: "session", pageViews: "1,000 page views" } as const;

/** What a finding could change in a month, as the figure its row leads with:
 * money where the product's revenue rate is known, traffic where it is not.
 * Null for a finding that estimates neither. */
export function findingEstimate({ traffic, revenue }: ExecutiveInsight): { value: string; label: string } | null {
  if (!traffic) return null;
  return revenue
    ? { value: `≈ ${formatMoney(revenue.perMonth, revenue.currency, { cents: !Number.isInteger(revenue.perMonth) })}`, label: "a month, estimated" }
    : { value: `≈ ${formatInt(traffic.perMonth)}`, label: `${TRAFFIC[traffic.unit]} a month, estimated` };
}

/** How that figure was reached, so a reader can work it out again. */
export function estimateEvidence({ traffic, revenue }: ExecutiveInsight): ExecutiveEvidence[] {
  if (!traffic) return [];
  return [
    { label: `Extra ${TRAFFIC[traffic.unit]} in ${ESTIMATE_DAYS} days, estimated`, value: formatInt(traffic.perMonth), detail: traffic.basis },
    ...(revenue ? [{ label: `Revenue per ${RATE[traffic.unit]}, ${RATE_DAYS} days`, value: formatMoneyRate(revenue.rate, revenue.currency) }] : []),
  ];
}

/** The finding's facts, led by how its estimate was reached. Its own figure
 * joins them where the estimate has taken that figure's place. */
export function findingFacts(insight: ExecutiveInsight): ExecutiveEvidence[] {
  if (!insight.traffic) return insight.evidence;
  const rows = [...estimateEvidence(insight), insight.primary, ...insight.evidence];
  return rows.filter((row, index) => rows.findIndex((other) => other.label === row.label && other.value === row.value) === index);
}

/** The workspace's floor as the lines about it print it. */
export function findingFloor(floorUsd: number): string {
  return `${formatUsd(floorUsd, { cents: !Number.isInteger(floorUsd) })} a month`;
}

/** What an empty list says when the floor, not a dismissal, emptied it. */
export function noFindingsOverFloor(floorUsd: number): string {
  return `No open findings at ${findingFloor(floorUsd)} or more`;
}
