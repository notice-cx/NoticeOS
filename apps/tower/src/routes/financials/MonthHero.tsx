import { useId, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { BarStrip } from "@/components/viz/BarStrip";
import { PaceBar } from "@/components/viz/PaceBar";
import { formatMoney, formatPeriodMonth, formatPeriodMonthLong, formatPeriodMonthYear, formatSignedMoney } from "@/lib/format";
import type { MonthDays, MonthEquation } from "@/lib/money-page";
import { cn } from "@/lib/utils";
export interface MonthHeroProps {
  equation: MonthEquation;
  /** The month's days as reported, or null when no daily source covers it. */
  days: MonthDays | null;
  lastMonth: { period: string; revenue: number | null };
  /** Where an open month is heading, the number Home and the TV state. */
  pace: { projected: number; daysLeft: number } | null;
  className?: string;
}

/**
 * Money's lead: the month as one equation, revenue less cost is net, with the
 * net the largest figure on the screen; its days as bars against the usual
 * day; the month against last month's whole total (and, while it is open,
 * where it is heading).
 */
export function MonthHero({ equation, days, lastMonth, pace, className }: MonthHeroProps) {
  const id = useId();
  const { currency, open } = equation;
  const whole = (value: number) => formatMoney(value, currency);
  const cents = (value: number) => formatMoney(value, currency, { cents: true });
  const month = formatPeriodMonthLong(equation.period);
  const reported = days?.days.filter((day) => day.v !== null).length ?? 0;
  const context: ReactNode[] = [
    open && pace ? <><b>{pace.daysLeft}</b> {pace.daysLeft === 1 ? "day" : "days"} left</> : null,
    currency !== null && equation.confirmed !== null && equation.turnover !== null && equation.turnover > 0
      ? <span data-money-confirmed="">{equation.confirmed === 0
        ? "Monthly totals are estimates"
        : <><b>{whole(equation.confirmed)}</b> of {whole(equation.turnover)} confirmed{equation.confirmed < equation.turnover ? " so far" : ""}</>}</span>
      : null,
  ].filter((part) => part !== null);

  return (
    <section
      aria-labelledby={id}
      data-surface-hero=""
      data-money-answer={open ? "open" : "closed"}
      className={cn("@container relative flex min-w-0 flex-col gap-5 overflow-hidden rounded-panel bg-card bg-linear-to-br from-financial-revenue/12 via-transparent to-financial-cost/5 p-5 ring-1 ring-inset ring-border @md:p-7", className)}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-5">
        <div className="flex min-w-0 flex-col gap-3 @max-xl:w-full">
          <h2 id={id} className="m-0 text-base font-semibold tracking-tight">
            {formatPeriodMonthYear(equation.period)}
            {open ? " so far" : ""}
          </h2>
          <Equation equation={equation} />
          {context.length > 0 ? (
            <p className="m-0 flex flex-wrap gap-x-1.5 text-sm text-muted-foreground [&_b]:font-semibold [&_b]:text-foreground">
              {context.map((part, index) => (
                <span key={index} className="min-w-0">
                  {index > 0 ? "· " : null}
                  {part}
                </span>
              ))}
            </p>
          ) : null}
        </div>
        {days && reported >= 3 ? (
          <div className="flex min-w-0 flex-[1_1_18rem] flex-col gap-2 @4xl:max-w-md" data-money-days="">
            <span className="text-xs font-medium text-muted-foreground">Daily revenue</span>
            <BarStrip
              data={days.days}
              partial={days.partial}
              tone="text-financial-revenue"
              baseline={days.usualDay !== null ? { value: days.usualDay, label: `usual ${cents(days.usualDay)} a day` } : null}
              format={cents}
              ariaLabel={`Revenue a day, ${month}`}
              className="h-24 [&_.text-spark]:text-financial-revenue/70"
            />
            {days.short.length > 0 ? <ShortSources short={days.short} /> : null}
          </div>
        ) : null}
      </div>

      {equation.revenue !== null && currency !== null && (lastMonth.revenue !== null || (open && pace)) ? (
        <PaceBar
          value={equation.revenue}
          label={`${formatPeriodMonth(equation.period)} revenue${open ? " so far" : ""}`}
          previousAtSameDay={null}
          previousTotal={lastMonth.revenue}
          previousLabel={formatPeriodMonth(lastMonth.period)}
          projected={open ? pace?.projected ?? null : null}
          tone="text-financial-revenue"
          format={whole}
        />
      ) : null}

    </section>
  );
}

/**
 * Revenue − cost = net. The net is the answer, so it is the largest figure;
 * the two inputs share their colours with their breakdowns below. A cost
 * nobody recorded is named, and the net then says it is revenue only.
 */
export function Equation({ equation }: { equation: MonthEquation }) {
  const { currency } = equation;
  return (
    <dl className="m-0 flex flex-col gap-y-1 tabular-nums @xl:flex-row @xl:flex-wrap @xl:items-end @xl:gap-x-4" data-money-equation="">
      <Term mark="money-revenue" label="Revenue">
        <span className="text-figure-sm text-financial-revenue @xl:text-figure">{formatMoney(equation.revenue, currency)}</span>
      </Term>
      <Operator>−</Operator>
      <Term mark="money-cost" label="Cost">
        {equation.costRecorded ? (
          <span className="text-figure-sm text-financial-cost @xl:text-figure">{formatMoney(equation.cost, currency)}</span>
        ) : (
          <span className="text-sm font-medium text-muted-foreground">none recorded</span>
        )}
      </Term>
      <Operator>=</Operator>
      <Term mark="money-net" label="Net">
        <span className={cn("text-4xl font-semibold tracking-tight @xl:text-5xl", equation.net !== null && equation.net < 0 ? "text-muted-foreground" : "text-foreground")}>
          {formatSignedMoney(equation.net, currency)}
        </span>
        {equation.costRecorded ? null : <span className="ms-2 text-sm font-medium text-muted-foreground">revenue only</span>}
      </Term>
    </dl>
  );
}

function Term({ mark, label, children }: { mark: string; label: string; children: ReactNode }) {
  return (
    <div className={cn(
      "flex min-w-0 items-center justify-between gap-2 @xl:flex-col @xl:items-start @xl:gap-1",
      mark === "money-net" && "@max-xl:mt-1.5 @max-xl:border-t @max-xl:border-border @max-xl:pt-2",
    )} {...{ [`data-${mark}`]: "" }}>
      <dt className="text-sm font-medium text-muted-foreground">{label}</dt>
      {/* Every figure sits in a box as tall as the net's, so the three labels
          share one line however different the figures' sizes. */}
      <dd className="m-0 flex min-w-0 flex-wrap content-end items-baseline [&>span]:min-w-0 justify-end text-end leading-none wrap-anywhere @xl:min-h-[2.9rem] @xl:justify-start @xl:text-start">{children}</dd>
    </div>
  );
}

function Operator({ children }: { children: ReactNode }) {
  return (
    <div aria-hidden className="hidden pb-1.5 text-figure-sm leading-none font-normal text-muted-foreground/70 @xl:block">
      {children}
    </div>
  );
}

/** Which source missed the outlined days, and how many it reported: each a
 * door to that site's own money. */
function ShortSources({ short }: { short: MonthDays["short"] }) {
  return (
    <ul className="m-0 flex list-none flex-wrap gap-x-3 gap-y-0.5 p-0 text-micro text-muted-foreground" data-money-short-sources="">
      {short.map((source) => (
        <li key={source.asset}>
          <Link
            to={`/assets/${encodeURIComponent(source.asset)}/financials`}
            className="inline-flex items-baseline gap-1 whitespace-nowrap hover:text-foreground max-sm:min-h-11 max-sm:items-center"
          >
            {source.name}
            <span className="font-medium tabular-nums text-warn">
              {source.reported}/{source.owed} days
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
