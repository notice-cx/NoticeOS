// A site's traffic as numbers: its finished days, its last four weeks, and
// whether a saved hourly reading is still today's. This file only reads the
// payload the Worker already built.

import type { Ga4RealtimeAsset } from "@noticeos/contract";
import { revenueCalendarDate } from "@shared/daily-revenue";
import type { SeriesPoint, SignalTrend } from "@shared/wall";
import { performanceTone, type PerformanceTone } from "@/components/DeltaChip";
import { shiftDate } from "@/lib/series";
import { reportingCalendarTrend } from '@shared/reporting-calendar';

export type HourlyActiveUsers = NonNullable<Extract<Ga4RealtimeAsset, { status: "success" }>["hourlyActiveUsers"]>;

/** A percent against an earlier span, and the tone its direction colours. */
export interface WeeklyChange {
  percent: number;
  tone: PerformanceTone;
}

const CALENDAR_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The days a provider has finished counting: the day still filling left out. */
export function completeDays(trend: SignalTrend): SeriesPoint[] {
  return trend.series.filter((point) => trend.provisionalFrom === null || point.t < trend.provisionalFrom);
}

/** Four weeks: a site row's line, and each of the two spans its % compares.
 * Weekday to weekday: 28 days back is the same day of the week. */
export const FOUR_WEEKS = 28;

/** One day of the four weeks a line draws, beside the same weekday four weeks
 * earlier. `null` is a day the provider reported nothing — never a zero. */
export interface FourWeekDay {
  date: string;
  value: number | null;
  prior: number | null;
}

/**
 * The last four complete weeks against the four before. `days` are the 28
 * days ending on the newest day the provider has finished counting.
 * `hasPrior` is true only when all 28 earlier days were reported. `change`
 * compares the two spans' totals, exists only when both are whole and the
 * earlier one is not zero. Timezone changes retain the comparison and colour.
 */
export interface FourWeeks {
  days: FourWeekDay[];
  hasPrior: boolean;
  change: WeeklyChange | null;
}

export function fourWeeks(trend: SignalTrend): FourWeeks | null {
  trend = reportingCalendarTrend(trend);
  const finished = [...(trend.contextSeries ?? []), ...trend.series].filter(
    (point) => CALENDAR_DAY.test(point.t) && (trend.provisionalFrom === null || point.t < trend.provisionalFrom),
  );
  const end = finished.at(-1)?.t;
  if (end === undefined) return null;
  const value = new Map(finished.map((point) => [point.t, point.v]));
  const days = Array.from({ length: FOUR_WEEKS }, (_, index) => {
    const date = shiftDate(end, index - (FOUR_WEEKS - 1));
    return { date, value: value.get(date) ?? null, prior: value.get(shiftDate(date, -FOUR_WEEKS)) ?? null };
  });
  const hasPrior = days.every((day) => day.prior !== null);
  const whole = hasPrior && days.every((day) => day.value !== null);
  const now = days.reduce((sum, day) => sum + (day.value ?? 0), 0);
  const before = days.reduce((sum, day) => sum + (day.prior ?? 0), 0);
  const percent = whole && before > 0 ? ((now - before) / before) * 100 : null;
  return {
    days,
    hasPrior,
    change: percent === null ? null : { percent, tone: performanceTone(percent) },
  };
}

/** Hourly buckets belong to the saved clock's date when they were observed.
 * A retained prior-day snapshot cannot supply a chart labelled Today. */
export function currentHourlyReading(
  snapshot: Ga4RealtimeAsset | undefined,
  nowMs: number,
): Extract<Ga4RealtimeAsset, { status: "success" }> | null {
  if (snapshot?.status !== "success" || !snapshot.hourlyActiveUsers?.some((hour) => hour.today !== null)) return null;
  try {
    const observed = new Date(snapshot.hourlyObservedAt ?? snapshot.observedAt);
    return revenueCalendarDate(observed, snapshot.timeZone) === revenueCalendarDate(new Date(nowMs), snapshot.timeZone)
      ? snapshot : null;
  } catch {
    return null;
  }
}
