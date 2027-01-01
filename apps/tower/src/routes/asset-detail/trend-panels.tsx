import type { ReactNode } from "react";
import type { AssetDetailPayload } from "@shared/asset-detail";
import {
  deltaMeaning,
  periodDelta,
  windowSeries,
  type PeriodDelta,
  type RangeDays,
  type SurfaceAnnotation,
} from "@shared/surface";
import {
  windowSpansTimeZoneChange,
  distortedDayNote,
  type SignalTrend,
  type TimeZoneChangePoint,
  type WebSearchTrends,
} from "@shared/wall";
import { DeltaChip, performanceTone } from "@/components/DeltaChip";
import { InfoTooltip } from "@/components/InfoTooltip";
import { HeroChart, type HeroSeries } from "@/components/surface/HeroChart";
import { SectionLabel, type SectionLabelAction } from "@/components/surface/SectionLabel";
import type { SeriesTone } from "@/components/surface/Sparkline";
import { formatCalendarRange, formatCompact, formatInt } from "@/lib/format";
import { trafficCoverage, type TrafficLane, type TrafficStates } from "@/lib/traffic-reading";
import { cn } from "@/lib/utils";
import { metricWindow, type Aggregate } from "@/routes/asset-detail/overview-metrics";

/**
 * The Growth tab's chart panels, shared: the Search tab draws the same search
 * pair when the site has search numbers but tracks no terms yet, so a site's
 * clicks are one rendering on both tabs.
 */

/** The search pair: clicks and impressions, Google and Bing added, one line
 * each. */
export function SearchPair({
  performance,
  states,
  days,
  asset,
  timeline,
  action,
}: {
  performance: AssetDetailPayload["performance"];
  states: TrafficStates;
  days: RangeDays;
  /** The site's name, for each chart's accessible name. */
  asset: string;
  timeline: readonly SurfaceAnnotation[];
  action?: SectionLabelAction;
}) {
  const search = [
    ...searchTrends(performance.webSearchClicks),
    ...searchTrends(performance.webSearchImpressions),
  ].map((one) => one.trend);
  return (
    <section id="search-performance" className="@container scroll-mt-4 flex flex-col gap-2">
      <SectionLabel
        title="Search"
        caption={
          <SectionCaption
            label="About search charts"
            text="Google and Bing added, one line each"
            // One statement for the pair: a reporting timezone moves for a
            // whole property, so a Search Console change lands on clicks and
            // impressions at once.
            caveat={sectionCaveat(search, days)}
          />
        }
        action={action}
      />
      <div className="grid min-w-0 gap-6 @4xl:grid-cols-2">
        <TrendPanel
          title="Clicks"
          trends={searchTrends(performance.webSearchClicks)}
          states={states}
          days={days}
          aggregate="sum"
          unit="from search"
          format={formatInt}
          asset={asset}
          timeline={timeline}
        />
        <TrendPanel
          title="Impressions"
          trends={searchTrends(performance.webSearchImpressions)}
          states={states}
          days={days}
          aggregate="sum"
          unit="appearances"
          // `formatCompact`, matching the Overview's strip: 1.4M is the same
          // number as 1,401,254 and a reader comparing the two tabs must not
          // have to work that out.
          format={formatCompact}
          asset={asset}
          timeline={timeline}
        />
      </div>
    </section>
  );
}

/** One chart's providers, in the order the legend reads them. Google leads
 * because every decision on the Search tab is about Google organic; the chart
 * draws Bing only where it has reported something. */
export function searchTrends(trends: WebSearchTrends): TrendInput[] {
  return [
    { name: "Google", lane: "gsc", tone: "primary", trend: trends.google },
    { name: "Bing", lane: "bing-webmaster", tone: "bing", trend: trends.bing },
  ];
}

export interface TrendInput {
  name: string;
  lane: TrafficLane;
  tone: SeriesTone;
  trend: SignalTrend;
}

// --- what happened on a day, as marks on the axis --------------------------

/** The mark a reporting-timezone day wears, so a caption can tell the two kinds
 * apart: one changes how the numbers may be read, the other says what happened.
 */
const TIMEZONE_GLYPH = "\u26a0";

/**
 * A chart's x-axis marks: reporting-timezone changes and recorded deploys.
 * Per chart, because a reporting timezone belongs to one provider's property.
 * A move marks two days: shifting a day boundary by N hours moves N hours from
 * one day to its neighbour.
 */
export function chartAnnotations(
  /** Structural rather than `SignalTrend`, so a merged pair of providers can
   * ask the same question of its own union of changes. */
  trend: { timeZoneChanges: readonly TimeZoneChangePoint[] },
  timeline: readonly SurfaceAnnotation[],
  provider: string,
): SurfaceAnnotation[] {
  const marks: SurfaceAnnotation[] = [];
  for (const change of trend.timeZoneChanges) {
    const dayBefore = new Date(`${change.effectiveOn}T00:00:00.000Z`);
    dayBefore.setUTCDate(dayBefore.getUTCDate() - 1);
    for (const date of [dayBefore.toISOString().slice(0, 10), change.effectiveOn]) {
      marks.push({
        date,
        glyph: TIMEZONE_GLYPH,
        label: `${provider}: reporting timezone changed`,
        detail: distortedDayNote(change, date),
      });
    }
  }
  return [...marks, ...timeline];
}

// --- the chart pairs -------------------------------------------------------

/**
 * One 180px chart with its headline: what the window totals, which way it
 * moved, and the shape that produced both. The figure comes from
 * `metricWindow`, the same derivation the Overview's KPI strip reads, so
 * "search clicks" is one number on this asset whichever tab states it. The
 * chart still draws each provider as its own line with its own toggle, because
 * a single merged line would hide which of them moved.
 */
export function TrendPanel({
  title,
  trends: read,
  states = {},
  days,
  aggregate,
  unit,
  format,
  asset,
  timeline,
  compared = true,
  control,
}: {
  title: string;
  trends: TrendInput[];
  states?: TrafficStates;
  days: RangeDays;
  aggregate: Aggregate;
  unit: string;
  format: (value: number) => string;
  asset: string;
  timeline: readonly SurfaceAnnotation[];
  /** False where one window cannot be read against the one before it. */
  compared?: boolean;
  /** A switch for this chart alone, beside its title. */
  control?: ReactNode;
}) {
  // A source with nothing to draw can still be the failed one.
  const trends = read.filter((one, index) => index === 0 || one.trend.series.length > 0);
  const { merged, value, delta, completedWindow, reportedWindow } = metricWindow(
    trends.map((one) => one.trend),
    days,
    aggregate,
  );
  const { fault, note } = completedWindow
    ? trafficCoverage(read.map(({ lane, trend }) => ({ lane, trend, ...states[lane] })), completedWindow, aggregate)
    : { fault: null, note: null };
  const visible = new Set(windowSeries(merged.series, days).map((point) => point.t));
  const series: HeroSeries[] = trends.flatMap((one): HeroSeries[] => {
    if (!one.trend.series.some((point) => visible.has(point.t))) return [];
    // HeroChart windows after calculating averages. Earlier reports must reach
    // it as calculation context, without joining the visible range or totals.
    const points = [...(one.trend.contextSeries ?? []), ...one.trend.series];
    return [{ name: one.name, points, tone: one.tone, provisionalFrom: one.trend.provisionalFrom }];
  });
  const differentPeriods = reportedWindow !== null && reportedWindow.end !== completedWindow?.end;
  // The combined total can cover every day even when a provider missed some.
  const coverage = completedWindow && trends.length > 1
    ? trends.map(({ name, trend }) => ({
        name,
        count: trend.series.filter(({ t }) => t >= completedWindow.start && t <= completedWindow.end).length,
      }))
    : [];

  return (
    <article
      className="min-w-0 border-t border-border/60 pt-3"
      data-growth-chart={title}
    >
      <div className="flex flex-wrap items-baseline gap-x-3.5 gap-y-1">
        <h3 className="text-[13px] font-semibold">{title}</h3>
        {control}
        <span className="ml-auto inline-flex items-center gap-1.5 text-xs tabular-nums text-muted-foreground">
          {fault !== null || value === null ? (
            <span aria-label={fault === null ? "Not enough completed reports" : "Total unknown"}>—</span>
          ) : (
            <span className="text-foreground">
              {format(value)} {unit}
            </span>
          )}
          {compared ? <Movement delta={fault === null ? delta : null} /> : null}
        </span>
      </div>
      <div className="mt-1 flex flex-wrap gap-x-1 text-xs tabular-nums text-muted-foreground"
        data-growth-headline-period
        data-window-start={completedWindow?.start}
        data-window-end={completedWindow?.end}>
        {completedWindow ? <>
          <span>{formatCalendarRange(completedWindow.start, completedWindow.end)}</span>
          {fault ?? note ? <span>· {fault ?? note}</span> : null}
        </> : <span>No completed reports</span>}
      </div>
      <HeroChart
        title={differentPeriods ? `Chart · ${formatCalendarRange(reportedWindow.start, reportedWindow.end)}` : undefined}
        series={series}
        range={days}
        rangeShown
        height={180}
        annotations={trends.flatMap((one) => chartAnnotations(one.trend, timeline, one.name))}
        provisionalFrom={merged.provisionalFrom}
        format={format}
        className="mt-2.5"
        emptyLabel="No reports in this window yet"
        ariaLabel={`${asset} ${title.toLocaleLowerCase("en-US")} over the last ${days} days`}
        footnote={coverage.some(({ count }) => count < days) ? (
          <span data-provider-coverage>
            {coverage.map(({ name, count }) => (
              <span key={name} className="block tabular-nums">
                {name} · {count} of {days} days
              </span>
            ))}
          </span>
        ) : undefined}
      />
    </article>
  );
}

/**
 * The period-over-period move, withheld wherever the two windows cannot be
 * compared honestly. No ⚠ here: a reporting timezone moves for a whole
 * property, so the withdrawal is per chip and the statement of it is per
 * section (`sectionCaveat` below).
 */
export function Movement({ delta }: { delta: PeriodDelta | null }) {
  if (delta === null || (delta.comparable && delta.percent === null)) return null;
  return (
    <span className="inline-flex items-center gap-1" data-growth-delta>
      <MovementChip delta={delta} percent={delta.percent} className="text-xs" />
    </span>
  );
}

export function MovementChip({ delta, percent, className }: {
  delta: PeriodDelta;
  percent: number | null;
  className: string;
}) {
  if (!delta.comparable) return <span data-tone="neutral" className={cn("text-muted-foreground", className)}
    aria-label={`Not comparable: ${deltaMeaning(delta)}`}>Not comparable</span>;
  if (percent === null) return null;
  return <DeltaChip value={percent} render={(value) => `${Math.round(value)}%`}
    tone={performanceTone(percent)} meaning={deltaMeaning(delta)} className={className} />;
}

/** Identify estimated timezone boundaries inside the section's comparison. */
export function sectionCaveat(
  trends: readonly SignalTrend[],
  days: RangeDays,
): { trend: SignalTrend; window: { start: string; end: string }; change: TimeZoneChangePoint } | null {
  for (const trend of trends) {
    const delta = periodDelta(
      trend.series,
      days,
      trend.timeZoneChanges,
      trend.provisionalFrom,
    );
    if (delta === null) continue;
    // The whole span the comparison covers, both sides — a change on the prior
    // window's days distorts the comparison exactly as much as one on this
    // window's. `TimeZoneCaveat` asks the same predicate of the same span, so
    // the glyph and this decision can never disagree.
    const window = { start: delta.priorWindow.start, end: delta.window.end };
    const change = windowSpansTimeZoneChange(trend.timeZoneChanges, window);
    if (change) {
      return { trend, window, change };
    }
  }
  return null;
}

/** The caption a section carries beside its eyebrow: what the section is, and
 * the one caveat that changes how every number under it may be read. */
export function SectionCaption({
  label,
  text,
  caveat,
}: {
  label: string;
  text: string;
  caveat: ReturnType<typeof sectionCaveat>;
}) {
  return (
    <span className="inline-flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
      <InfoTooltip label={label}>{text}</InfoTooltip>
      {caveat ? (
        <span className="text-muted-foreground" data-time-zone-caveat={caveat.change.effectiveOn}>Timezone adjusted · estimated boundaries</span>
      ) : null}
    </span>
  );
}
