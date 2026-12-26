import { sumMoneyFigures } from "@noticeos/contract/money";
import { STRIPE_REVENUE_SOURCE } from "@noticeos/contract/revenue-sources";
import { useId, type CSSProperties } from "react";
import { REVENUE_FAMILY_LABEL, type FinancialRevenueLine } from "@shared/financials";
import { SectionLabel } from "@/components/surface/SectionLabel";
import { formatMoney, formatPeriodMonthLong } from "@/lib/format";
import { cn } from "@/lib/utils";

/** A revenue family in the page's words; an unknown one as the ledger files it. */
export function revenueFamilyLabel(family: string): string {
  return REVENUE_FAMILY_LABEL[family] ?? family;
}

/**
 * The revenue side of the month, by source: each source ranked by what it
 * earned, its bar the share of the month's revenue in the same currency, with
 * its family in words. A source's name is its vocabulary row's; a row booked
 * with no source is named by its family.
 */
export function RevenueComposition({
  lines,
  period,
  unread = [],
  className,
}: {
  lines: readonly FinancialRevenueLine[];
  period: string;
  /** The sources that could not be read: their amounts, and every share of
   * the total, are unknown. */
  unread?: readonly string[];
  className?: string;
}) {
  const id = useId();
  const total = sumMoneyFigures(lines.map((line) => ({ currency: line.currency, revenue: line.amount, cost: 0, net: line.amount })));
  const ranked = [...lines].sort((a, b) => b.amount - a.amount);
  return (
    <section aria-labelledby={id} data-revenue-composition="" className={cn("@container flex min-w-0 flex-col gap-4", className)}>
      <SectionLabel
        id={id}
        className="[&_h2]:text-base"
        title="By source"
        caption={unread.length > 0 ? formatPeriodMonthLong(period)
          : <span className="tabular-nums">{formatMoney(total.revenue, total.currency, { cents: true })} in {formatPeriodMonthLong(period)}</span>}
      />
      <ul className="m-0 grid list-none gap-x-10 gap-y-3.5 p-0 @2xl:grid-cols-2">
        {ranked.map((line, index) => {
          const share = unread.length === 0 && total.currency !== null && total.currency === line.currency && total.revenue > 0 ? Math.max(0, line.amount) / total.revenue : null;
          const family = revenueFamilyLabel(line.family);
          const stripe = line.source === STRIPE_REVENUE_SOURCE;
          const failed = line.source !== null && unread.includes(line.source);
          const label = stripe ? "Stripe revenue" : line.label ?? line.source ?? family;
          return (
            <li key={`${line.family}:${line.source ?? "none"}:${line.currency}`} className="flex min-w-0 flex-col gap-1.5" data-revenue-line={line.source ?? ""}>
              <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <span className="min-w-0 text-sm font-medium wrap-anywhere text-foreground" title={label}>
                  {label}
                  {line.rows > 1 ? <span className="ms-1.5 text-xs font-normal tabular-nums text-muted-foreground">×{line.rows}</span> : null}
                </span>
                <span className={cn("min-w-0 text-sm font-semibold wrap-anywhere tabular-nums", failed ? "text-muted-foreground" : "text-foreground")}>{formatMoney(failed ? null : line.amount, line.currency, { cents: true })}</span>
              </div>
              {stripe || label === family ? null : <span className="text-xs wrap-anywhere text-muted-foreground" data-revenue-family={line.family}>{family}</span>}
              {share !== null && <span aria-hidden className="h-2 overflow-hidden rounded-tag bg-viz-track">
                <span className="viz-grow-x block h-full bg-financial-revenue/85" style={{ width: `${share * 100}%`, "--viz-i": index } as CSSProperties} />
              </span>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
