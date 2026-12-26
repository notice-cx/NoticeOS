import { minorToMajorUnits } from "@noticeos/contract/money";
import { dailyChartSources } from "@/lib/money-chart";
import { useId, type ReactNode } from 'react';
import type { DailyRevenueHistory } from '@shared/daily-revenue';
import type { SurfaceAnnotation } from '@shared/surface';
import { revenueNoun } from '@shared/daily-revenue';
import { HeroChart } from '@/components/surface/HeroChart';
import { Kpi, KpiStrip } from '@/components/surface/KpiStrip';
import { SectionLabel } from '@/components/surface/SectionLabel';
import { InfoTooltip } from '@/components/InfoTooltip';
import { formatCalendarDate, formatMoney } from '@/lib/format';

/**
 * Daily observations are estimates; monthly accounting owns booked money.
 * A partial day is an outlined bar. The caller can provide a next step for
 * an empty history.
 */
export function DailyRevenuePanel({ history, range, title = 'Daily revenue', context, notesByDate, partialDates = [], emptyDetail, aside, totals = true, splitSources = false, annotations }: {
  history: DailyRevenueHistory;
  range: number;
  title?: string;
  /** The end of the header row — Home's one-site lead puts the site there. */
  aside?: ReactNode;
  /** One line under the dates: the portfolio's per-source coverage. */
  context?: ReactNode;
  notesByDate?: Readonly<Record<string, string>>;
  partialDates?: readonly string[];
  /** Report-specific guidance when nothing has ever reported. */
  emptyDetail?: ReactNode;
  /** The panel's own three figures. A page that states the month elsewhere
   * passes false, so no total appears twice. */
  totals?: boolean;
  splitSources?: boolean;
  /** Recorded changes, marked on their days. */
  annotations?: readonly SurfaceAnnotation[];
}) {
  const id = useId();
  const chartId = `${id}-chart`;
  const total = history.days.reduce((sum, day) => sum + day.amountMinor, 0);
  const count = history.days.length;
  const latest = history.days.at(-1);
  const sources = splitSources ? dailyChartSources(history) : [];
  const chartCurrency = sources.length ? history.bySource?.[0]?.currency ?? 'USD' : 'USD';
  const major = (minor: number) => minorToMajorUnits(minor, chartCurrency);
  const currency = (value: number) => formatMoney(value, chartCurrency, { cents: true });
  const noun = revenueNoun(history.bySource);
  const estimate = `Estimated ${noun.toLowerCase()}`;
  return <section aria-labelledby={id} className="min-w-0 py-2">
    {/* The kind of revenue, not a source's name; the reporting day's clock is one press away. */}
    <SectionLabel id={id} title={title} caption={<>{noun} · estimates{history.clock ? <> <InfoTooltip label="About the reporting day">{`Days end at midnight ${history.clock.label} time`}</InfoTooltip></> : null}</>}>{aside}</SectionLabel>
    <p className="pt-1 text-xs text-muted-foreground">{range === 0 ? 'Reporting has not started for this period.' : <>{formatCalendarDate(history.from)} – {formatCalendarDate(history.to)}</>}</p>
    {context ? <div className="pt-2 text-xs text-muted-foreground">{context}</div> : null}
    {count > 0 ? <>
      {totals ? <KpiStrip columns={3}>
        <Kpi label={partialDates.length ? 'Reported subtotal' : 'Reported earnings'} value={currency(major(total))} caption={`${count} of ${range} days reported`} improvement="none" seriesChartId={chartId} />
        <Kpi label="Average / reported day" value={partialDates.length ? '—' : currency(major(total) / count)} caption={partialDates.length ? 'Incomplete product coverage' : 'Excludes missing days'} improvement="none" seriesChartId={chartId} />
        <Kpi label={partialDates.includes(latest!.date) ? 'Latest day · partial' : 'Latest reported day'} value={currency(major(latest!.amountMinor))} caption={formatCalendarDate(latest!.date)} improvement="none" seriesChartId={chartId} />
      </KpiStrip> : null}
      <div id={chartId}>
        <HeroChart variant="bars" range={range} rangeShown end={history.to} height={240}
          seriesLabelShown={sources.length ? undefined : estimate}
          stacked={sources.length > 0}
          series={sources.length ? sources.map(source => ({ id: source.id, name: source.name, colorClass: source.tone, points: source.points }))
            : [{ name: estimate, tone: 'revenue', points: history.days.map(day => ({ t: day.date, v: day.amountMinor / 100 })) }]}
          notesByDate={notesByDate} partialDates={partialDates} annotations={annotations}
          format={value => formatMoney(value, chartCurrency)} formatValue={currency} ariaLabel={`${title} by day`}
          footnote={<>Saved estimates may be revised. Missing dates are gaps, not $0.</>} />
      </div>
    </> : <div className="py-8">
      <p className="text-sm font-medium">{range === 0 ? 'No completed reporting days yet' : 'No daily revenue reports in this period'}</p>
      {history.reportedThrough
        ? <p className="mt-1 text-sm tabular-nums text-muted-foreground">Last report {formatCalendarDate(history.reportedThrough)}</p>
        : range > 0 && emptyDetail ? <div className="mt-2">{emptyDetail}</div> : null}
    </div>}
  </section>;
}
