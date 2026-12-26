import { unreadDays } from './revenue-coverage';
import { DEFAULT_RANGE_DAYS, shiftLabel } from './surface';
import type { SignalTrend } from './wall';

export type DailyTrend = Pick<SignalTrend, 'series' | 'contextSeries' | 'provisionalFrom' | 'gapDates'>;
export interface DayWindow { start: string; end: string }

/** The days of a daily series its provider has finished counting. */
export const finishedDays = (trend: DailyTrend, end?: string): string[] => [...(trend.contextSeries ?? []), ...trend.series].map((point) => point.t)
  .filter((day) => (end === undefined || day <= end) && (trend.provisionalFrom === null || day < trend.provisionalFrom)).sort();

/** The 28 days a total adds, ending on the newest finished day of any series. */
export function lastFourWeeks(trends: readonly DailyTrend[]): DayWindow | null {
  const end = trends.flatMap((trend) => finishedDays(trend).at(-1) ?? []).sort().at(-1);
  return end === undefined ? null : { start: shiftLabel(end, -(DEFAULT_RANGE_DAYS - 1)), end };
}

/** The days a provider reported, and the newest day it has reported past; null
 * before its first. A day moved to another time zone can stand in for one never
 * reported. The newest day always does, for the day after it that is not
 * published yet. Several in a row hold a day the provider skipped. */
export function reportedDays(trend: DailyTrend, end?: string): { days: string[]; first: string; latest: string; past: string } | null {
  const finished = finishedDays(trend, end);
  const days = finished.filter((day) => !trend.gapDates?.includes(day));
  const [first, latest] = [days[0], days.at(-1)];
  if (first === undefined || latest === undefined) return null;
  const standIns = finished.filter((day) => day > latest);
  return { days, first, latest, past: standIns.length > 1 ? standIns.at(-1)! : latest };
}

/** The days a provider that states every day skipped. */
export function skippedDays(trend: DailyTrend, { start, end }: DayWindow): string[] {
  const read = reportedDays(trend, end);
  return read ? unreadDays({ everyDay: true, since: read.first, days: read.days, latest: read.past }, start, end)?.gaps ?? [] : [];
}
