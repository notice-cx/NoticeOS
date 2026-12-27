import { useId, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { BarStrip } from "@/components/viz/BarStrip";
import { SeverityDot } from "@/components/SeverityDot";
import { PaceBar } from "@/components/viz/PaceBar";
import { formatMoney, formatPeriodMonth, formatPeriodMonthLong, formatPeriodMonthYear, formatSeriesDate, formatSignedMoney } from "@/lib/format";
import type { MonthDays, MonthEquation } from "@/lib/money-page";
import { coverageNote, faultText, sourcesPath, type RevenueReading } from "@/lib/revenue-reading";
import { cn } from "@/lib/utils";

export interface MonthHeroProps {
  equation: MonthEquation;
  /** The month's days as reported, or null when no daily source covers it. */
  days: MonthDays | null;
  lastMonth: { period: string; revenue: number | null };
  /** Where an open month is heading, the number Home and the TV state. */
  pace: { projected: number; daysLeft: number } | null;
  /** What its revenue sources have reported: `equation` states no revenue
   * while one failed. */
  reading: RevenueReading;
  className?: string;
}

/**
 * Money's lead: the month as one equation, revenue less cost is net, with the
 * net the largest figure on the screen; its days as bars against the usual
 * day; the month against last month's whole total (and, while it is open,
 * where it is heading).
 */
export function MonthHero({ equation, days, lastMonth, pace, reading, className }: MonthHeroProps) {
  const id = useId();
  const { currency, open, breakdown } = equation;
  const whole = (value: number) => formatMoney(value, currency);
  const cents = (value: number) => formatMoney(value, currency, { cents: true });
  const month = formatPeriodMonthLong(equation.period);
  const reported = days?.days.filter((day) => day.v !== null) ?? [];
  const lastReport = reported.at(-1);
  const parts = currency && breakdown ? (["revenue", "cost"] as const).flatMap(kind =>
    (["booked", "estimated"] as const).flatMap(state => {
      const amount = breakdown[state][kind];
      if (amount === null || amount === 0 || breakdown[state].currency !== currency) return [];
      if (reading.failed.length > 0 && kind === "revenue" && state === "estimated") return [];
      const value = Math.abs(amount) < 1 ? cents(amount) : whole(amount);
      return [<li key={kind + state}><b>{value}</b> {state === "booked" ? "confirmed" : "estimated"} {kind}</li>];
    })) : [];

  return (
    <section
      aria-labelledby={id}
      data-surface-hero=""
      data-money-answer={open ? "open" : "closed"}
      className={cn("@container relative flex min-w-0 flex-col gap-5", className)}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-5">
        <div className="flex min-w-0 flex-col gap-3 @max-xl:w-full">
          <h2 id={id} className="m-0 text-base font-semibold tracking-tight">
            {formatPeriodMonthYear(equation.period)}
            {open ? " so far" : ""}
            <Coverage reading={reading} />
          </h2>
          <Equation equation={equation} />
          <FailedSources reading={reading} products />
          {parts.length > 0 ? (
            <ul data-money-confirmed="" className="m-0 flex list-none flex-wrap gap-x-3 gap-y-1 p-0 text-sm text-muted-foreground [&_b]:font-semibold [&_b]:tabular-nums [&_b]:text-foreground">
              {parts}
              {open && pace ? <li><b>{pace.daysLeft}</b> {pace.daysLeft === 1 ? "day" : "days"} left</li> : null}
            </ul>
          ) : null}
        </div>
        {days && reported.length >= 3 && lastReport ? (
          <div className="flex min-w-0 flex-[1_1_18rem] flex-col gap-2 @4xl:max-w-md" data-money-days="">
            <span className="text-xs font-medium text-muted-foreground">Daily revenue through {formatSeriesDate(lastReport.t)}</span>
            <BarStrip
              data={days.days}
              partial={days.partial}
              tone="text-financial-revenue"
              baseline={days.usualDay !== null ? { value: days.usualDay, label: `usual ${cents(days.usualDay)} a day` } : null}
              format={cents}
              ariaLabel={`Revenue a day, ${month}`}
              className="h-24 [&_.text-spark]:text-financial-revenue/70"
            />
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
        <span className={cn("text-figure-sm @xl:text-figure", equation.revenue === null ? "text-muted-foreground" : "text-financial-revenue")}>{formatMoney(equation.revenue, currency)}</span>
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
        <span className={cn("text-4xl font-semibold tracking-tight @xl:text-5xl", equation.net === null || equation.net < 0 ? "text-muted-foreground" : "text-foreground")}>
          {formatSignedMoney(equation.net, currency)}
        </span>
        {equation.costRecorded || equation.net === null ? null : <span className="ms-2 text-sm font-medium text-muted-foreground">revenue only</span>}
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
      <dd className="m-0 flex min-w-0 flex-wrap content-end items-baseline [&>span]:min-w-0 justify-end text-end leading-none wrap-anywhere @xl:min-h-12 @xl:justify-start @xl:text-start">{children}</dd>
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

/** The last day a month covers while its newest days are not published yet. */
export function Coverage({ reading }: { reading: RevenueReading }) {
  const note = coverageNote(reading);
  return note ? <span className="font-normal whitespace-nowrap text-muted-foreground" data-revenue-coverage=""> · {note}</span> : null;
}

/** The sources a dash stands for, each a door to its connection. `products`
 * names whose source it is, where the page is about more than one. */
export function FailedSources({ reading, products = false }: { reading: RevenueReading; products?: boolean }) {
  if (reading.failed.length === 0) return null;
  // One read answers for every source, so its failure is stated once.
  if (reading.failed.every((failure) => failure.fault === "unchecked")) return (
    <p className="m-0 inline-flex items-center gap-1.5 text-sm text-secondary-foreground" data-revenue-failed="">
      <SeverityDot severity="warn" size="sm" />
      Could not check estimated revenue for missing days
    </p>
  );
  return (
    <ul className="m-0 flex list-none flex-wrap gap-x-4 gap-y-1 p-0 text-sm" data-revenue-failed="">
      {reading.failed.map((failure) => (
        <li key={`${failure.asset}:${failure.source}`} className="min-w-0">
          <Link to={sourcesPath([failure.asset], failure.source)}
            className="inline-flex min-w-0 items-center gap-1.5 text-secondary-foreground underline-offset-4 wrap-anywhere hover:text-foreground hover:underline max-sm:min-h-11">
            <SeverityDot severity={failure.fault === "failing" ? "error" : "warn"} size="sm" />
            <span>{products ? <><b className="font-semibold">{failure.product}</b> </> : null}{faultText(failure)}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
