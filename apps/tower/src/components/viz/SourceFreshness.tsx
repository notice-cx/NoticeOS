import { useId } from "react";
import { InfoTooltip } from "@/components/InfoTooltip";
import { SectionLabel } from "@/components/surface/SectionLabel";
import { SmallMultiple, SmallMultipleStrip } from "@/components/surface/SmallMultiple";
import { Sparkline } from "@/components/surface/Sparkline";
import { formatSeriesDate } from "@/lib/format";
import { formatAge } from "@shared/freshness";
import { utcRunReference } from "@shared/scheduled-jobs";
import { workflowRunAge } from "@shared/workflows";
import { hasFreshnessChart, MIN_HISTORY_POINTS, type SourceFreshnessRow } from "./source-freshness";

const DAY_HOURS = 24;

const age = (hours: number) => formatAge(hours * 3_600_000);

export interface SourceFreshnessProps {
  rows: readonly SourceFreshnessRow[];
  /** The days every chart covers, oldest first. */
  days: readonly string[];
  nowMs: number;
}

/**
 * How old each data source's newest evidence was, one small chart per source.
 * The dates are the same on every chart. The height is not: one height for
 * all would press an hourly source flat against a source a month behind.
 */
export function SourceFreshness({ rows, days, nowMs }: SourceFreshnessProps) {
  const titleId = useId();
  if (rows.length === 0) return null;
  const charted = rows.some(hasFreshnessChart);
  return (
    <section aria-labelledby={titleId} data-source-freshness="" className="grid min-w-0 gap-3 py-2">
      <SectionLabel
        id={titleId}
        title="Freshness by source"
        caption={charted ? (
          <span className="inline-flex flex-wrap items-center gap-x-1.5">
            Age of each source’s newest data, by day
            <InfoTooltip label="About these charts">
              Every chart covers the same dates. Each has its own height scale, from 0 to that source’s oldest age rounded
              up to whole days, so a source that updates hourly stays readable beside one that is weeks behind. A day
              without a recorded age is a gap. A hollow point is today, still being recorded.
            </InfoTooltip>
          </span>
        ) : `A daily chart for each source starts after ${MIN_HISTORY_POINTS} recorded days`}
      />
      <SmallMultipleStrip columns={Math.min(Math.max(rows.length, 3), 5)}>
        {rows.map((row) => (
          <SmallMultiple
            key={row.id}
            className="min-w-0 grid-cols-[minmax(0,1fr)]"
            label={
              <span className="block break-words leading-snug" title={row.at ? `${row.label} · ${utcRunReference(row.at)}` : row.label}>
                {row.name}
              </span>
            }
            value={row.at ? workflowRunAge(row.at, nowMs).toLowerCase() : "Unknown"}
          >
            {hasFreshnessChart(row) ? <FreshnessTrend row={row} days={days} nowMs={nowMs} /> : charted ? (
              <span className="text-xs tabular-nums text-muted-foreground" data-freshness-short="">
                {row.recorded === 0 ? "No days" : row.recorded === 1 ? "1 day" : `${row.recorded} days`} recorded. A chart needs {MIN_HISTORY_POINTS}.
              </span>
            ) : null}
          </SmallMultiple>
        ))}
      </SmallMultipleStrip>
    </section>
  );
}

function FreshnessTrend({ row, days, nowMs }: { row: SourceFreshnessRow; days: readonly string[]; nowMs: number }) {
  const readings = row.points.filter((point): point is { t: string; v: number } => point.v !== null);
  const oldest = readings.reduce((worst, point) => (point.v > worst.v ? point : worst));
  // Never under a day: the ages are read once a day, and a source that stays
  // within one is a low flat line rather than its noise at full height.
  const top = Math.max(1, Math.ceil(oldest.v / DAY_HOURS)) * DAY_HOURS;
  const start = formatSeriesDate(days[0]!);
  const end = formatSeriesDate(days.at(-1)!);
  return (
    <div data-freshness-chart={row.id} className="mt-1.5 grid grid-cols-[minmax(1.75rem,max-content)_minmax(0,1fr)] gap-x-1.5 text-micro tabular-nums text-muted-foreground">
      <span aria-hidden className="-my-1.5 flex flex-col items-end justify-between">
        <span data-freshness-top="">{age(top)}</span>
        <span>0</span>
      </span>
      <Sparkline
        data={row.points}
        size="tall"
        average={false}
        stepped
        scaleTop={top}
        area
        readout
        provisionalFrom={new Date(nowMs).toISOString().slice(0, 10)}
        format={age}
        valueLabel="Age"
        gapLabel="No recorded age"
        ariaLabel={`${row.label}: age of its newest data by day, ${start} to ${end}. ${
          row.at ? `Newest data ${workflowRunAge(row.at, nowMs).toLowerCase()}` : "Current age unknown"
        }. Oldest ${age(oldest.v)} on ${formatSeriesDate(oldest.t)}. ${readings.length} of ${days.length} days recorded.`}
      />
      <span aria-hidden className="col-start-2 flex flex-wrap justify-between gap-x-2">
        <time dateTime={days[0]!}>{start}</time>
        <time dateTime={days.at(-1)!}>{end}</time>
      </span>
    </div>
  );
}
