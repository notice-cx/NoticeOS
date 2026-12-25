// What an outcome check is proposed with: the baseline, the check days, the
// smallest move that counts and, where a series' own history supports one, the
// threshold calibrated from it. The Tower's form prefills from here and ingest
// registers a deploy's check from here, so the two propose the same check.
// Zod-free: browser code imports it.

import {
  WATCH_MIN_WINDOW_COVERAGE,
  type WatchRecordedChangeCalendar,
  type WatchSeries,
  type WatchThresholdInput,
} from './create-watch-window.js';

/** The baseline a check is proposed with: four whole weeks. Long enough to
 * survive one bad week, short enough that the final check is not a season
 * away. */
export const WATCH_BASELINE_DAYS = 28;

/** How long until the verdict, offered as whole windows rather than a free
 * number: the final check must be at least the baseline's length or its post
 * window reaches back over the change, so these are the honest choices for a
 * 28-day baseline and the form re-checks the constraint after any edit. */
export const WATCH_VERDICT_DAYS = [28, 56, 90] as const;

/**
 * The predicate to fall back on when this asset's own archives cannot supply
 * one: symmetric, "call it a win at +10%, a loss at −10%". A last resort, used
 * when a series has no usable history, and the form says which of the two it is
 * showing.
 */
export const WATCH_DEFAULT_DELTA_PCT = 10;

/** The thresholds one smallest move registers: the same percentage each way. Direction
 * is literal on the metric's own value: an improvement in average search
 * position is a decrease. */
export function watchThresholdPair(
  series: WatchSeries,
  minDeltaPct: number,
): { ship: WatchThresholdInput; kill: WatchThresholdInput } {
  const improve = series.improvesWhen;
  return {
    ship: { direction: improve, min_delta_pct: minDeltaPct },
    kill: { direction: improve === 'up' ? 'down' : 'up', min_delta_pct: minDeltaPct },
  };
}

/**
 * The baseline for a change that happened on `changeDay`: the whole
 * `WATCH_BASELINE_DAYS` ending the day BEFORE it.
 *
 * The day of the change is excluded on purpose. A change ships at some hour, so
 * its own day is part before and part after — including it puts a slice of the
 * thing being measured inside the window it is measured against.
 */
export function watchBaselineFor(changeDay: string): {
  start: string;
  end: string;
} {
  const end = shiftDay(changeDay, -1);
  return { start: shiftDay(end, -(WATCH_BASELINE_DAYS - 1)), end };
}

/**
 * The checks a verdict horizon implies: the final one, plus reads at a quarter
 * and a half of the way there.
 *
 * The interim reads are not verdicts and the evaluator says so — an offset
 * shorter than the baseline necessarily reaches back over the change, and each
 * reading records how far. They exist so a window that is going badly is
 * visible before its final date, not so it can be closed early.
 */
export function watchCheckOffsets(verdictDays: number): number[] {
  const interims = [Math.round(verdictDays / 4), Math.round(verdictDays / 2)];
  const offsets = new Set<number>();
  for (const day of interims) {
    if (day >= 1 && day < verdictDays) offsets.add(day);
  }
  offsets.add(verdictDays);
  return [...offsets].sort((a, b) => a - b);
}

/** Whole days from `start` to `end` inclusive — the same span the ingest route
 * measures a baseline in, so the two agree about what "28 days" is. */
export function watchDaySpan(start: string, end: string): number {
  return Math.round((dayMs(end) - dayMs(start)) / 86_400_000) + 1;
}

/**
 * One asset's own daily values for one measurable series, as the calibration
 * reads them. Dense by calendar day, `null` where the asset has no
 * observation: the evaluator's per-day figure divides by the days it observed
 * and its coverage rule counts the holes.
 */
export interface WatchSeriesHistory {
  integration: string;
  metric: string;
  /** The calendar day `values[0]` belongs to. */
  firstDay: string;
  values: (number | null)[];
  /** Present only when the full annotation-ledger range was queried. Older
   * payloads omit it and therefore cannot claim a change-filtered floor. */
  recordedChanges?: WatchRecordedChangeCalendar;
}

/**
 * What this asset's own numbers do outside pairs that cross recorded changes
 * — the floor a registered threshold has to clear to mean anything. An older
 * payload without the full annotation calendar remains measurable but is
 * labelled historical-only, never change-filtered.
 */
export interface WatchCalibration {
  /** The window length the floor was measured at: the baseline's own span,
   * never a fixed number, because a floor measured at another length describes
   * a different comparison. */
  windowDays: number;
  /** Adjacent window pairs the floor was measured over. They overlap, so this
   * is a count of comparisons, not of independent samples. */
  comparisons: number;
  /** Median absolute percent change across those historical pairs. */
  typicalPct: number;
  /** The 90th percentile: nine in ten historical pairs moved less than this. */
  floorPct: number;
  /** The smallest whole percent above the floor — what the form prefills. */
  suggestedPct: number;
  /** The observed span the floor was read from, for the sentence that says
   * where the number came from. */
  firstDay: string;
  lastDay: string;
  /** Bounds of the annotation-ledger query used to remove confounded pairs. */
  changeCalendarFirstDay: string | null;
  changeCalendarLastDay: string | null;
  /** Distinct calendar days carrying at least one recorded change. */
  recordedChangeDays: number;
  /** Candidate pairs rejected because one of those days fell inside them. */
  excludedComparisons: number;
  /** True only when the calendar covers this history from first through last. */
  changeCalendarComplete: boolean;
}

/**
 * Derive the noise floor for one series at one window length, using the
 * evaluator's own arithmetic (workers/ingest/src/watch-windows.ts): mean daily
 * value over the post window against mean daily value over the baseline, as a
 * percent of the baseline, made over every adjacent pair of `windowDays`-long
 * windows the history holds. Every pair crossing a day in the supplied
 * annotation calendar is excluded before the percentiles are taken; without a
 * complete calendar the result records that it is historical-only.
 *
 * Three rules are the evaluator's, not this function's: a window under
 * `WATCH_MIN_WINDOW_COVERAGE` is skipped, a zero baseline is skipped, and the
 * per-day figure is the mean over observed days. `null` when the history
 * cannot support even one comparison.
 */
export function watchCalibration(
  history: WatchSeriesHistory | null | undefined,
  windowDays: number,
): WatchCalibration | null {
  if (!history || !Number.isFinite(windowDays) || windowDays < 2) return null;
  const { values } = history;
  const needed = windowDays * 2;
  if (values.length < needed) return null;

  const historyLastDay = shiftDay(history.firstDay, values.length - 1);
  const calendar = history.recordedChanges;
  const changeCalendarComplete = Boolean(
    calendar?.complete &&
      calendar.firstDay <= history.firstDay &&
      calendar.lastDay >= historyLastDay,
  );
  const changeOffsets = new Set(
    (calendar?.days ?? []).flatMap((day) => {
      const offset = Math.round(
        (Date.parse(`${day}T00:00:00.000Z`) -
          Date.parse(`${history.firstDay}T00:00:00.000Z`)) /
          86_400_000,
      );
      return Number.isInteger(offset) && offset >= 0 && offset < values.length
        ? [offset]
        : [];
    }),
  );
  const changeOffsetList = [...changeOffsets];

  const deltas: number[] = [];
  let excludedComparisons = 0;
  for (let end = values.length; end >= needed; end -= 1) {
    const start = end - needed;
    if (changeOffsetList.some((offset) => offset >= start && offset < end)) {
      excludedComparisons += 1;
      continue;
    }
    const baseline = values.slice(end - needed, end - windowDays);
    const post = values.slice(end - windowDays, end);
    const before = windowPerDay(baseline);
    const after = windowPerDay(post);
    if (before === null || after === null || before === 0) continue;
    deltas.push(Math.abs(((after - before) / before) * 100));
  }
  if (deltas.length === 0) return null;

  deltas.sort((a, b) => a - b);
  const floorPct = percentile(deltas, 0.9);
  return {
    windowDays,
    comparisons: deltas.length,
    typicalPct: round1(percentile(deltas, 0.5)),
    floorPct: round1(floorPct),
    // Strictly above the floor: a threshold equal to it fires on the historical
    // pair that produced it. `Math.floor(x) + 1` clears an exact integer floor
    // too, which `Math.ceil` would not.
    suggestedPct: Math.max(1, Math.floor(floorPct) + 1),
    firstDay: shiftDay(history.firstDay, firstObserved(values)),
    lastDay: shiftDay(history.firstDay, lastObserved(values)),
    changeCalendarFirstDay: calendar?.firstDay ?? null,
    changeCalendarLastDay: calendar?.lastDay ?? null,
    recordedChangeDays: changeOffsets.size,
    excludedComparisons,
    changeCalendarComplete,
  };
}

/** The evaluator's window figure: mean over the days actually observed, or null
 * when the window is too full of holes to judge. */
function windowPerDay(window: (number | null)[]): number | null {
  const observed = window.filter((value): value is number => value !== null);
  if (window.length === 0) return null;
  if (observed.length / window.length < WATCH_MIN_WINDOW_COVERAGE) return null;
  if (observed.length === 0) return null;
  return observed.reduce((sum, value) => sum + value, 0) / observed.length;
}

/** Nearest-rank on a sorted ascending array. No interpolation: the samples are
 * overlapping windows rather than independent draws, and a value between two
 * observed moves would be a precision this estimate has not earned. */
function percentile(sorted: number[], fraction: number): number {
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(fraction * sorted.length) - 1),
  );
  return sorted[index]!;
}

function firstObserved(values: (number | null)[]): number {
  return values.findIndex((value) => value !== null);
}

function lastObserved(values: (number | null)[]): number {
  for (let i = values.length - 1; i >= 0; i -= 1) {
    if (values[i] !== null) return i;
  }
  return 0;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function dayMs(day: string): number {
  return Date.parse(`${day}T00:00:00.000Z`);
}

/** Calendar-day arithmetic in UTC, so the viewer's timezone cannot move a
 * baseline edge by a day. */
function shiftDay(day: string, delta: number): string {
  return new Date(dayMs(day) + delta * 86_400_000).toISOString().slice(0, 10);
}
