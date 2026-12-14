import { Link } from "react-router-dom";
import { SegmentBar } from "@/components/SegmentBar";
import { BarStrip } from "@/components/viz/BarStrip";
import { PaceBar } from "@/components/viz/PaceBar";
import { formatPercent, formatPeriodMonth, formatPeriodMonthLong, formatPeriodMonthYear, formatSeriesDate, formatUsd } from "@/lib/format";
import type { HomeMoney } from "@/lib/home-money";
import type { YesterdayTotal } from "@/lib/wall-revenue";
import { cn } from "@/lib/utils";

const usd = (value: number) => formatUsd(value);
const cents = (value: number) => formatUsd(value, { cents: true });

/** The month's split by site, largest first: one revenue ink stepping down. */
export const SHARE_FILL = ["bg-financial-revenue", "bg-financial-revenue/65", "bg-financial-revenue/40", "bg-financial-revenue/25"] as const;

/**
 * Home's lead: the month so far as the largest figure on the screen, where it
 * is heading against last month's total, the month's days as bars with the
 * usual day dashed, and which sites earned it. Raised, because it is the one
 * region the screen leads with.
 */
export function MoneyHero({ money, yesterday, className, assetSharesInTable = false }: { money: HomeMoney; yesterday: YesterdayTotal | null; className?: string; assetSharesInTable?: boolean }) {
  const month = formatPeriodMonthLong(money.period);
  const label = money.periodIsCurrent ? `Revenue, ${month} so far` : `Revenue, ${formatPeriodMonthYear(money.period)}`;
  const { excludedRevenue } = money;
  const mixed = excludedRevenue !== null && excludedRevenue !== 0;
  const contributors = money.contributors ?? [];
  // Colours follow product identity, so even a subset can reuse a colour.
  const totalsOnly = new Set(contributors.map(source => source.tone)).size < contributors.length;
  const partialDays = money.days
    .filter(({ v, contributions }) => v !== null && contributions && contributors.some(({ id }) => contributions[id] === undefined))
    .map(day => day.t);
  const total = money.bySite.reduce((sum, site) => sum + site.amount, 0);
  const shareFill = (id: string, index: number) => money.contributors?.find((source) => source.id === id)?.tone ?? SHARE_FILL[Math.min(index, SHARE_FILL.length - 1)]!;
  return (
    <section
      aria-label={label}
      data-money-hero=""
      className={cn("@container/money relative flex min-w-0 flex-col gap-5 rounded-panel bg-financial-revenue/[0.055] p-5 sm:px-7 sm:py-6", className)}
    >
      <div className={cn("grid min-w-0 items-center gap-5 @3xl/money:gap-12",
        money.days.length >= 3 && "@3xl/money:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]")}>
        <div className="flex min-w-0 flex-col gap-1 [overflow-wrap:anywhere]">
          <span className="text-sm font-medium text-secondary-foreground">{label}</span>
          {money.soFar === null ? (
            <span className="text-figure-sm text-muted-foreground" data-money-figure="">not reported yet</span>
          ) : (
            <span className="flex flex-wrap items-baseline gap-x-2" data-money-figure="">
              <span className="text-display tabular-nums text-foreground">{usd(money.soFar)}</span>
              <span className="text-sm font-medium text-muted-foreground">{money.estimated ? "estimated" : "confirmed"}</span>
            </span>
          )}
          {mixed && money.periodIsCurrent && money.projected !== null ? (
            <span className="text-sm text-muted-foreground">Projected for {month} <b className="font-semibold tabular-nums text-foreground">{usd(money.projected)}</b></span>
          ) : null}
          {mixed ? (
            <Link to={`/financials?period=${money.period}`} className="text-sm text-secondary-foreground underline underline-offset-4 hover:text-foreground">
              Excludes {Math.abs(excludedRevenue) < 1 ? cents(excludedRevenue) : usd(excludedRevenue)} in {money.estimated ? "confirmed" : "estimated"} revenue
            </Link>
          ) : null}
          <YesterdayRevenue total={yesterday} />
          {money.projected === null && money.waiting ? <span className="text-xs text-muted-foreground">{money.waiting}</span> : null}
          {!mixed && money.soFar !== null && (money.projected !== null || money.previousTotal !== null) ? (
            <PaceBar
              value={money.soFar}
              label={label}
              previousAtSameDay={null}
              previousTotal={money.previousTotal}
              previousLabel={money.previousPeriod ? formatPeriodMonth(money.previousPeriod) : "Last month"}
              projected={money.projected}
              tone="text-financial-revenue"
              format={usd}
              showValue={false}
              className="mt-2 gap-0 [&_.whitespace-nowrap]:whitespace-normal"
            />
          ) : null}
        </div>
        {money.days.length >= 3 ? (
          <div className="min-w-0">
            <BarStrip
              data={money.days}
              contributors={totalsOnly ? undefined : contributors}
              partial={partialDays}
              tone="text-financial-revenue"
              baseline={money.usualDay !== null ? { value: money.usualDay, label: `usual ${cents(money.usualDay)} a day` } : null}
              format={cents}
              ariaLabel={`Revenue a day, ${month}`}
              className="h-20 @3xl/money:h-28"
            />
          </div>
        ) : null}
      </div>
      {!assetSharesInTable && money.bySite.length >= 2 && total > 0 ? (
        <div className="flex flex-col gap-2 border-t border-border/60 pt-4" data-money-by-site="">
          <span className="text-xs font-medium text-muted-foreground">Where {month} came from</span>
          <SegmentBar
            ariaLabel={`${month} revenue by product: ${money.bySite.map((site) => `${site.name} ${usd(site.amount)}`).join(", ")}`}
            className="h-2"
            segments={money.bySite.map((site, index) => ({ name: site.id, value: site.amount, fill: cn("bg-current", shareFill(site.id, index)) }))}
          />
          <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs tabular-nums text-muted-foreground">
            {money.bySite.map((site, index) => (
              <span key={site.id} className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-1.5 [overflow-wrap:anywhere]">
                <span className={cn("size-2 rounded-full bg-current", shareFill(site.id, index))} />
                {site.name} <b className="font-semibold text-foreground">{usd(site.amount)}</b> · {formatPercent((site.amount / total) * 100)}%
              </span>
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function YesterdayRevenue({ total }: { total: YesterdayTotal | null }) {
  const basis = total?.basis;
  const title = basis ? `${formatSeriesDate(basis.date)} · ${basis.label ?? basis.timeZone}` : undefined;
  return (
    <Link to="/financials" title={title} className="text-sm tabular-nums text-muted-foreground underline-offset-4 hover:text-foreground hover:underline" data-home-yesterday="">
      Yesterday {total?.amount != null ? (
        <>
          <b className="font-semibold text-foreground">{cents(total.amount)}</b> est.
          {total.reported < total.sites ? ` · ${total.reported} of ${total.sites} products` : null}
        </>
      ) : "· not reported yet"}
    </Link>
  );
}
