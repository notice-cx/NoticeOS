import { Banknote, Users } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { minorToMajorUnits } from "@noticeos/contract/money";
import type { AssetDetailFor } from "@shared/asset-detail-views";
import { sourceReadings, type ConnectionReads } from "@shared/connection-status";
import { revenueNoun } from "@shared/daily-revenue";
import { RATE_DAYS, type RevenueChange, type RevenueRates } from "@shared/revenue-rates";
import type { RangeDays, SurfaceSpan } from "@shared/surface";
import { DeltaChip, performanceTone } from "@/components/DeltaChip";
import { SegmentBar } from "@/components/SegmentBar";
import { BarStrip } from "@/components/viz/BarStrip";
import { DailyMeasureChart } from "@/components/viz/DailyMeasureChart";
import { StatTile, type StatRole } from "@/components/viz/StatTile";
import { dateRange, formatInt, formatMoney, formatMoneyRate, formatPercent, formatPeriodMonthLong, formatSignedMoney, formatSeriesDate } from "@/lib/format";
import { cn } from "@/lib/utils";
import { faultText, readRevenue } from "@/lib/revenue-reading";
import { failedTraffic } from "@/lib/traffic-reading";
import { siteHealthRow } from "@/lib/viz-adapters";
import { PeriodSection } from "./PeriodSection";
import { useAssetTabPath } from "./AssetTabs";
import { ledgerMonth } from "./overview-metrics";
import { SIGNED_IN_USERS, signedInCaption } from "./report-metrics";
import { chartedMeasure, landmarks, overviewMeasures, type Measure, type MeasureKey } from "./overview-measures";
import { spanCheckText, timelineAnnotations, watchSpans } from "./shared";
import { watchSeriesLabel } from "@shared/watch-windows";

const quietLink = "whitespace-nowrap rounded-sm text-xs font-medium text-muted-foreground underline-offset-4 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring";

export function overviewMeasuresForSite(data: AssetDetailFor<"overview">, days: RangeDays, nowMs: number,
  connections: ConnectionReads): Measure[] {
  const row = siteHealthRow({ id: data.asset.id, displayName: data.asset.displayName, dataSources: data.integrations.sources }, connections, nowMs);
  const report = row.cells.find((cell) => cell.column === "nightly-report");
  const reportLate = report?.state === "failing" || report?.state === "overdue";
  const readings = sourceReadings(data.asset.id, data.integrations.sources, connections, nowMs);
  return overviewMeasures(data, days, nowMs, reportLate, { connections, failed: failedTraffic(data.asset, readings, nowMs) });
}

// --- the site's numbers ------------------------------------------------------

const COLUMNS: Record<number, string> = {
  1: "@md:grid-cols-1",
  2: "@md:grid-cols-2",
  3: "@md:grid-cols-2 @3xl:grid-cols-3",
  4: "@md:grid-cols-2 @3xl:grid-cols-4",
  5: "@md:grid-cols-2 @3xl:grid-cols-3",
  6: "@md:grid-cols-2 @3xl:grid-cols-3",
};

const ROLE: Record<MeasureKey, StatRole> = { money: "money", people: "people", search: "people", product: "context" };
const INK: Record<MeasureKey, string> = { money: "text-financial-revenue", people: "text-traffic", search: "text-traffic", product: "text-foreground" };

const SERIES_INK: Record<MeasureKey, string> = {
  money: "[--spark:var(--financial-revenue)]",
  people: "[--spark:var(--traffic)]",
  search: "[--spark:var(--traffic)]",
  product: "[--spark:var(--foreground)]",
};

/** A report can have a fixed headline and a selectable daily history.
 * Keep those controls separate from the report value and the monthly ledger. */
export function OverviewNumbers({ data, measures, connections, rates, days, nowMs, selectable = false }: {
  data: AssetDetailFor<"overview">;
  connections: ConnectionReads;
  selectable?: boolean;
  measures: readonly Measure[];
  /** Revenue against traffic over its own 28 days, whatever range is selected. */
  rates?: RevenueRates | null;
  days: RangeDays;
  nowMs: number;
}) {
  const [picked, onPick] = useState<MeasureKey | null>(null);
  const charted = chartedMeasure(measures, picked, nowMs);
  const assetTabPath = useAssetTabPath();
  const id = data.asset.id;
  const link: Record<MeasureKey, { label: string; to: string }> = {
    money: { label: "Money →", to: assetTabPath(id, "financials") },
    people: { label: "Growth →", to: assetTabPath(id, "growth") },
    search: { label: "Search →", to: assetTabPath(id, "search") },
    product: { label: "Growth →", to: assetTabPath(id, "growth") },
  };
  if (measures.length === 0 && !rates) {
    return (
      <section aria-label="Product metrics" data-overview-numbers="empty" className="flex flex-wrap items-center justify-between gap-3 py-2">
        <span className="text-sm text-muted-foreground">No numbers reported yet</span>
        <Link to={assetTabPath(id, "sources")} className={quietLink}>Data sources →</Link>
      </section>
    );
  }
  const watches = chartWatches(data, charted?.key ?? null, nowMs);
  const month = ledgerMonth(data.ledger);
  const daily = measures.filter((measure) => measure.key !== "product" && measure.days.length > 0);
  const fixed = measures.filter((measure) => !daily.includes(measure));
  const showNet = !!month?.period && daily.some((measure) => measure.key === "money");
  const failed = readRevenue(data.dailyRevenue?.unread, connections, nowMs).failed;
  const netUnread = month?.booking === "forecast" && failed.length > 0;
  // The daily figure beside it already names a source that left both unknown.
  const named = measures.some((measure) => measure.key === "money" && measure.value === null && measure.note !== null);

  function tile(measure: Measure) {
    const grouped = daily.includes(measure);
    const role: StatRole = measure.alert ? (measure.alert.severity === "error" ? "problem" : "warning") : ROLE[measure.key];
    const stat = (
      <StatTile
        label={grouped ? measure.name : `${measure.name}, ${measure.window}`}
        value={measure.value}
        format={measure.format}
        absent={measure.absent}
        note={measure.estimated ? (measure.key === "money" && month?.booking === "booked" ? "est. · unbooked" : "est.") : undefined}
        comparison={grouped && measure.comparison ? { ...measure.comparison, sharedBaseline: true } : measure.comparison}
        history={measure.days.length === 0 && measure.history.length >= 3 ? (
          <BarStrip
            data={measure.history}
            tone={INK[measure.key]}
            provisionalFrom={measure.provisionalFrom}
            format={measure.format}
            ariaLabel={measure.name}
            className="h-14"
          />
        ) : undefined}
        context={measureContext(measure, data, failed.length > 0)}
        role={role}
        to={measure.days.length === 0 ? link[measure.key].to : undefined}
        className={cn("h-full gap-2 [overflow-wrap:anywhere] motion-safe:transition-colors",
          SERIES_INK[measure.key], grouped && "rounded-control px-3", !measure.alert && "before:hidden",
          grouped && (charted?.key === measure.key ? "bg-accent-soft ring-1 ring-inset ring-primary/30" : "hover:bg-muted"))}
      />
    );
    return measure.days.length === 0 ? (
      <div key={measure.key} data-measure={measure.key} className="min-w-0">{stat}</div>
    ) : (
      <button
        key={measure.key}
        type="button"
        data-measure={measure.key}
        aria-pressed={charted?.key === measure.key}
        onClick={() => onPick(measure.key)}
        className="min-w-0 rounded-control text-start outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {stat}
      </button>
    );
  }

  const charts = charted && (
    <>
      {daily.length > 0 && <div className={cn("grid gap-2 @3xl:gap-3", COLUMNS[daily.length])}>
        {daily.map(tile)}
      </div>}
      <div className={cn("min-w-0", SERIES_INK[charted.key])} data-surface-hero="">
        <DailyMeasureChart
          measure={charted}
          labelledByTile={daily.includes(charted)}
          landmarks={landmarks(charted)}
          tone={INK[charted.key]}
          changes={timelineAnnotations(data.annotations.items, data.osTimeZone)}
          watches={watches}
          alertTo={assetTabPath(id, "alerts")}
          action={<Link to={link[charted.key].to} className={quietLink}>{link[charted.key].label}</Link>}
        />
      </div>
    </>
  );
  return (
    <section aria-label="Product metrics" data-overview-numbers="" className="flex flex-col gap-4">
      {(fixed.length > 0 || showNet || rates) && (
        <div className={cn("grid gap-x-6 gap-y-2 @3xl:gap-x-8", COLUMNS[fixed.length + Number(showNet) + (rates ? rates.change ? 3 : 2 : 0)])}>
          {showNet && month && (
            <div data-month-net="">
              <StatTile label={`${formatPeriodMonthLong(month.period)} ${month.booking === "booked" ? "booked net so far" : "net"}`}
                to={link.money.to} value={netUnread ? null : month.net} absent={netUnread ? "—" : undefined}
                format={(value) => formatSignedMoney(value, month.currency)}
                note={month.booking === "forecast" ? "est." : undefined}
                context={month.booking === "booked" ? estimateLeftOut(data, month.period, failed.length > 0)
                  : netUnread && !named ? failed.map(faultText).join(" · ") : undefined}
                className="h-full gap-2 before:hidden" />
            </div>
          )}
          {rates && <RevenueRateTiles rates={rates} />}
          {rates?.change && <RevenueChangeTile change={rates.change} currency={rates.currency} noun={revenueNoun(data.dailyRevenue?.bySource)} />}
          {fixed.map(tile)}
        </div>
      )}
      {charts && (selectable ? (
        <PeriodSection label="Traffic period" comparison={daily.some((measure) => measure.comparison !== null)}>{charts}</PeriodSection>
      ) : (
        <section aria-label={`Product metrics · last ${days} days`} className="flex flex-col gap-4">
          <h2 className="text-base font-semibold">Last {days} days{daily.some((measure) => measure.comparison) &&
            <span className="ml-2 text-xs font-normal text-muted-foreground">vs previous {days} days</span>}</h2>
          {charts}
        </section>
      ))}
    </section>
  );
}

/** What a thousand page views and one session earn, so a change in traffic can
 * be read as money. A dash names the days or the traffic it is missing. */
function RevenueRateTiles({ rates }: { rates: RevenueRates }) {
  const { currency, missingDays } = rates;
  const tiles = [
    { key: "per-thousand-page-views", label: "Revenue per 1,000 page views", value: rates.perThousandPageViews, traffic: "page views", missing: missingDays.pageViews },
    { key: "per-session", label: "Revenue per session", value: rates.perSession, traffic: "sessions", missing: missingDays.sessions },
  ];
  return tiles.map(({ key, label, value, traffic, missing }) => {
    const why = unknownRate(currency, RATE_DAYS, missingDays.revenue, missing, traffic);
    return (
      <div key={key} data-revenue-rate={key}>
        <StatTile label={`${label}, ${RATE_DAYS} days`} value={value} format={(amount) => formatMoneyRate(amount, currency!)}
          absent="—" note="est." context={<>{dateRange(rates.from, rates.to)}{value === null && <span className="block">{why}</span>}</>}
          className="h-full gap-2 before:hidden" />
      </div>
    );
  });
}

/** Why a figure over `days` days of revenue and traffic is unknown. */
function unknownRate(currency: string | null, days: number, revenueMissing: number, trafficMissing: number, traffic: string): string {
  const gap = (missing: number, of: string) => missing > 0 ? `${missing} of ${days} days of ${of} missing` : null;
  // Days in several currencies are never summed, so their count is not a gap.
  return [currency === null ? "Revenue in more than one currency" : gap(revenueMissing, "revenue"), gap(trafficMissing, traffic)]
    .filter((reason) => reason !== null).join(" · ") || `No ${traffic}`;
}

/** The change as it is printed: whole units of the currency, or cents where it
 * is under ten of them. Revenue per visit takes up the rounding, so the two
 * printed parts still add up to the printed change. */
function printedChange(amounts: NonNullable<RevenueChange["amounts"]>, currency: string) {
  const exact = { total: minorToMajorUnits(amounts.total, currency), visits: minorToMajorUnits(amounts.visits, currency),
    perVisit: minorToMajorUnits(amounts.perVisit, currency) };
  if (Math.abs(exact.total) < 10) return { ...exact, cents: true };
  const [total, visits] = [Math.round(exact.total), Math.round(exact.visits)];
  return { total, visits, perVisit: total - visits, cents: false };
}

/** What moved revenue since the 28 days before: what the change in visits is
 * worth and what the change in revenue per visit is. They split one bar while
 * they point the same way. Where one eats up the other, the loss runs left
 * from a middle line and the gain right, on one scale. Each amount and its
 * cause stand under its own side. */
function RevenueChangeTile({ change, currency, noun }: { change: RevenueChange; currency: string | null; noun: string }) {
  const { amounts, percent, missingDays } = change;
  const printed = amounts && printedChange(amounts, currency!);
  const money = (amount: number) => formatSignedMoney(amount, currency, { cents: printed?.cents });
  const parts = amounts && printed && [
    { key: "visits", name: "Visits", Icon: Users, size: amounts.visits, amount: printed.visits, moved: percent.visits, fill: "bg-traffic", ink: "text-traffic" },
    { key: "per-visit", name: "Per visit", Icon: Banknote, size: amounts.perVisit, amount: printed.perVisit, moved: percent.perVisit, fill: "bg-financial-revenue", ink: "text-financial-revenue" },
  ];
  const opposed = amounts !== null && amounts.visits * amounts.perVisit < 0;
  const ariaLabel = printed ? `${money(printed.visits)} from the change in visits, ${money(printed.perVisit)} from the change in revenue per visit` : "";
  if (opposed) parts?.sort((a, b) => a.size - b.size);
  return (
    <div data-revenue-change="">
      <StatTile
        label={`${noun} change, ${RATE_DAYS} days`}
        value={printed && printed.total}
        format={money}
        absent="—"
        note="est."
        comparison={printed && percent.total !== null ? { percent: percent.total,
          change: printed.total, against: `vs ${dateRange(change.from, change.to)}` } : null}
        history={parts && (opposed ? (
          <OpposedBar ariaLabel={ariaLabel} loss={parts[0]!} gain={parts[1]!} />
        ) : (
          <SegmentBar
            className="h-2.5 gap-0.5 rounded-sm bg-transparent"
            ariaLabel={ariaLabel}
            segments={parts.map(({ key, size, fill }) => ({ name: key, value: Math.abs(size), fill }))}
          />
        ))}
        context={parts ? (
          <>
            <span className="flex flex-wrap justify-between gap-x-3 gap-y-1">
              {parts.map(({ key, name, Icon, amount, moved, ink }) => (
                <span key={key} data-change-part={key} className="flex flex-col gap-0.5 last:items-end">
                  <b className="text-sm tabular-nums">{money(amount)}</b>
                  <span className="inline-flex flex-wrap items-center gap-x-1">
                    <Icon className={cn("size-3.5", ink)} aria-hidden />
                    {name}
                    {moved !== null && <DeltaChip value={moved} render={(size) => `${formatPercent(size)}%`} tone={performanceTone(moved)} className="text-xs" />}
                  </span>
                </span>
              ))}
            </span>
            {change.joined.map(({ name, since }) => (
              <span key={name} className="mt-1 block">
                {name} counted from {formatSeriesDate(since)}
              </span>
            ))}
          </>
        ) : unknownRate(currency, 2 * RATE_DAYS, missingDays.revenue, missingDays.sessions, "sessions")}
        className="h-full gap-2 before:hidden"
      />
    </div>
  );
}

interface BarPart { key: string; size: number; fill: string }

/** A loss and a gain on one scale, left and right of a middle line. */
function OpposedBar({ loss, gain, ariaLabel }: { loss: BarPart; gain: BarPart; ariaLabel: string }) {
  const longest = Math.max(-loss.size, gain.size);
  const width = (part: BarPart) => ({ width: `${(Math.abs(part.size) / longest) * 100}%`, minWidth: "3px" });
  return (
    <div role="img" aria-label={ariaLabel} data-opposed-bar="" className="relative my-1 grid h-2.5 grid-cols-2">
      <span data-segment={loss.key} className={cn("h-full justify-self-end rounded-s-sm", loss.fill)} style={width(loss)} />
      <span data-segment={gain.key} className={cn("h-full rounded-e-sm", gain.fill)} style={width(gain)} />
      <span aria-hidden className="absolute -inset-y-1 start-1/2 w-0.5 -translate-x-1/2 rounded-full bg-foreground" />
    </div>
  );
}

/** What a booked net leaves out, in words: Money counts the month's estimates
 * too, so its figure for the same month is another one. */
function estimateLeftOut(data: AssetDetailFor<"overview">, period: string, revenueUnread: boolean): ReactNode {
  const figure = data.ledger.periods.find((candidate) => candidate.period === period)?.forecast.figure;
  if (!figure || figure.currency === null) return undefined;
  const parts = ([["revenue", figure.revenue], ["cost", figure.cost]] as const).filter(([kind, amount]) => amount && !(kind === "revenue" && revenueUnread));
  return parts.length ? <>Leaves out {parts.map(([kind, amount], index) => <span key={kind}>{index ? " and " : ""}<b>{formatMoney(amount, figure.currency, { cents: Math.abs(amount) < 1 })}</b> of estimated {kind}</span>)}</> : undefined;
}

function measureContext(measure: Measure, data: AssetDetailFor<"overview">, revenueUnread: boolean): ReactNode {
  if (measure.key === "money" && !measure.days.length && !measure.note) {
    const month = ledgerMonth(data.ledger);
    const leftOut = month?.booking === "booked" ? estimateLeftOut(data, month.period, revenueUnread) : null;
    return month && (month.composition || leftOut) ? <>{month.composition}{month.composition && leftOut ? <br /> : null}{leftOut}</> : null;
  }
  if (measure.key === "product") {
    const asOf = !measure.asOf ? null : measure.metric === SIGNED_IN_USERS
      ? signedInCaption(measure.asOf) : <>Latest report <b>{formatSeriesDate(measure.asOf)}</b></>;
    if (measure.alert) {
      return <>{asOf}{asOf ? " · " : null}Alert since <b>{formatSeriesDate(measure.alert.onset)}</b>{!asOf && measure.usual ? <> · normally <b>~{formatInt(Math.round(measure.usual.value))}</b> a day</> : null}</>;
    }
    if (asOf) return asOf;
    return measure.usual ? null : "No earlier reports to compare";
  }
  return measure.note;
}

/** The windows being watched on the charted measure, named by what changed. */
function chartWatches(data: AssetDetailFor<"overview">, key: MeasureKey | null, nowMs: number): SurfaceSpan[] {
  const measured = (integration: string) =>
    integration === "ga4" ? "people" : integration === "gsc" || integration === "bing-webmaster" ? "search" : null;
  const open = data.watches.open.filter((watch) => measured(watch.metricIntegration) === key);
  return watchSpans(open, nowMs).map((span, index) => {
    const watch = open[index]!;
    return {
      ...span,
      label: `Watching ${watch.note ?? watchSeriesLabel(watch.metricIntegration, watch.metric)} · ${spanCheckText(watch, nowMs)}`,
    };
  });
}
