import type { FindingTraffic, TrafficUnit } from '@noticeos/contract/finding-traffic';
import type { AssetDecision, ExecutiveInsight, ExecutiveInsightKind, ExecutiveSnapshot } from './asset-detail';
import { currencyMinorDigits } from '@noticeos/contract/money';
import type { RevenueRates } from './revenue-rates';

/** What a finding's estimated traffic is worth. An estimate over an estimate:
 * never a result, and never added to revenue. */
export interface FindingRevenue {
  /** Currency units a month, rounded as the page prints it. */
  perMonth: number;
  currency: string;
  /** The rate it was priced at: per session, or per 1,000 page views. */
  rate: number;
}

const UNITS_PER_RATE: Record<TrafficUnit, number> = { sessions: 1, pageViews: 1000 };

const KIND_RANK: Record<ExecutiveInsightKind, number> = { warning: 0, recommendation: 1, discovery: 2, insight: 3 };

/** Whole units of the currency, or its smallest unit where it is under ten:
 * the form is given the same figure the page prints. */
function printed(amount: number, currency: string): number {
  const digits = amount < 10 ? currencyMinorDigits(currency) ?? 0 : 0;
  return Number(amount.toFixed(digits));
}

/** Null where the product's own rate for that traffic is unknown, or not above
 * zero: a month whose refunds outweigh its sales says nothing about what more
 * visits would earn, and would turn every opportunity into a loss. */
function priceTraffic(traffic: FindingTraffic, rates: RevenueRates | null): FindingRevenue | null {
  const rate = traffic.unit === 'sessions' ? rates?.perSession : rates?.perThousandPageViews;
  if (rates === null || rates.currency === null || rate === null || rate === undefined || rate <= 0) return null;
  return { perMonth: printed((traffic.perMonth / UNITS_PER_RATE[traffic.unit]) * rate, rates.currency), currency: rates.currency, rate };
}

/** Largest estimated money first, then largest estimated traffic, then the
 * findings that estimate neither, the most severe kind first. */
export function compareFindings(left: ExecutiveInsight, right: ExecutiveInsight): number {
  return (right.revenue?.perMonth ?? -1) - (left.revenue?.perMonth ?? -1)
    || (right.traffic?.perMonth ?? 0) - (left.traffic?.perMonth ?? 0)
    || KIND_RANK[left.kind] - KIND_RANK[right.kind];
}

/** Each finding with the money its estimated traffic is worth, in the order
 * every surface lists them. A product with no revenue source gets no money. */
export function valueFindings(items: readonly ExecutiveInsight[], rates: RevenueRates | null): ExecutiveInsight[] {
  return items.map((item) => {
    const revenue = item.traffic ? priceTraffic(item.traffic, rates) : null;
    return revenue ? { ...item, revenue } : item;
  }).sort(compareFindings);
}

/** Whether a finding's estimate is under the workspace's floor. Only money in
 * US dollars can be: a finding with no estimate, or on a product with no
 * revenue source, never is. */
export function underFloor({ revenue }: ExecutiveInsight, floorUsd: number | undefined): boolean {
  return floorUsd !== undefined && revenue?.currency === 'USD' && revenue.perMonth < floorUsd;
}

/** The findings the floor leaves out of the list. One the operator marked
 * stays listed, and one they dismissed is already out of it. */
export function hiddenFindings(
  { items, floorUsd }: Pick<ExecutiveSnapshot, 'items' | 'floorUsd'>,
  decisions: readonly Pick<AssetDecision, 'kind' | 'key' | 'status'>[],
): ExecutiveInsight[] {
  const decided = new Set(decisions.filter(({ kind, status }) => kind === 'finding' && (status === 'marked' || status === 'dismissed')).map(({ key }) => key));
  return items.filter((item) => underFloor(item, floorUsd) && !decided.has(item.key));
}
