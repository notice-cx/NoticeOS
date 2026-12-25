export interface CalendarSeriesPoint { t: string; v: number }
export interface CalendarTimeZoneChange { effectiveOn: string; from: string; to: string }
export interface ReportingCalendarTrend {
  series: CalendarSeriesPoint[];
  contextSeries?: CalendarSeriesPoint[];
  timeZone?: string;
  timeZoneChanges: CalendarTimeZoneChange[];
  calendarAdjusted?: true;
  estimatedDates?: string[];
  /** Adjusted days that overlap a day the provider did not report: that part is an average.
   * The days a timezone change moved are not gaps. */
  gapDates?: string[];
  provisionalFrom?: string | null;
}

const DAY = 86_400_000;
export const calendarOffset = (date: string, days: number) => new Date(Date.parse(`${date}T12:00:00Z`) + days * DAY).toISOString().slice(0, 10);

function calendarDate(at: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at);
  return ['year', 'month', 'day'].map(type => parts.find(part => part.type === type)!.value).join('-');
}

/** Midnight on a named calendar, including the offset in effect on that date. */
export function calendarDayStart(date: string, timeZone: string): number {
  const target = Date.parse(`${date}T00:00:00Z`);
  const formatter = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  let at = target;
  for (let pass = 0; pass < 3; pass++) {
    const parts = formatter.formatToParts(at);
    const part = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find(value => value.type === type)!.value);
    const clock = Date.UTC(part('year'), part('month') - 1, part('day'), part('hour') % 24, part('minute'), part('second'));
    const next = at + target - clock;
    if (next === at) break;
    at = next;
  }
  return at;
}

function reportingZone(date: string, current: string, changes: readonly CalendarTimeZoneChange[]): string {
  const latest = changes.filter(change => change.effectiveOn <= date).sort((a, b) => b.effectiveOn.localeCompare(a.effectiveOn))[0];
  return latest?.to ?? [...changes].sort((a, b) => a.effectiveOn.localeCompare(b.effectiveOn))[0]?.from ?? current;
}

/** Estimate a missing day from neighbouring same weekdays, then nearby days. */
export function averageCalendarDay(points: readonly CalendarSeriesPoint[], date: string): number | null {
  const at = Date.parse(`${date}T12:00:00Z`);
  const candidates = points.filter(point => Number.isFinite(point.v) && point.t !== date)
    .map(point => ({ ...point, distance: Math.abs(Date.parse(`${point.t}T12:00:00Z`) - at) / DAY }))
    .filter(point => point.distance <= 28).sort((a, b) => a.distance - b.distance);
  const weekdays = candidates.filter(point => point.distance % 7 === 0).slice(0, 4);
  const neighbours = weekdays.length ? weekdays : candidates.slice(0, 7);
  return neighbours.length ? neighbours.reduce((sum, point) => sum + point.v, 0) / neighbours.length : null;
}

/** Derived display values use one calendar. Provider records are never edited;
 * partial boundary days assume a uniform rate and timezone gaps use averages. */
export function reportingCalendarTrend<T extends ReportingCalendarTrend>(trend: T, timeZone = trend.timeZone ?? trend.timeZoneChanges.at(-1)?.to, kind: 'total' | 'average' = 'total'): T & ReportingCalendarTrend {
  const source = trend.timeZone ?? trend.timeZoneChanges.at(-1)?.to;
  if (!source || !timeZone || (trend.calendarAdjusted && timeZone === source)) return trend;
  if (source === timeZone && trend.timeZoneChanges.length === 0) return trend;
  const points = [...new Map([...(trend.contextSeries ?? []), ...trend.series]
    .filter(point => /^\d{4}-\d{2}-\d{2}$/.test(point.t) && Number.isFinite(point.v))
    .map(point => [point.t, point])).values()].sort((a, b) => a.t.localeCompare(b.t));
  const values = new Map(points.map(point => [point.t, point.v]));
  const first = points[0]?.t, last = points.at(-1)?.t;
  if (!first || !last) return trend;
  const changes = trend.calendarAdjusted ? [] : trend.timeZoneChanges;
  const boundary = new Set(changes.flatMap(change => [calendarOffset(change.effectiveOn, -1), change.effectiveOn]));
  const calibration = points.filter(point => !boundary.has(point.t) && (!trend.provisionalFrom || point.t < trend.provisionalFrom));
  const estimated = new Set(trend.estimatedDates ?? []);
  const sourceGaps = new Set(trend.gapDates ?? []), gaps = new Set<string>();
  const adjusted: CalendarSeriesPoint[] = [];
  const starts = new Map<string, number>();
  const midnight = (date: string, zone: string) => {
    const key = `${date}:${zone}`;
    if (!starts.has(key)) starts.set(key, calendarDayStart(date, zone));
    return starts.get(key)!;
  };
  try {
    const displayFirst = calendarDate(midnight(first, reportingZone(first, source, changes)), timeZone);
    const afterLast = calendarOffset(last, 1);
    const displayLast = calendarDate(midnight(afterLast, reportingZone(afterLast, source, changes)) - 1, timeZone);
    for (let date = displayFirst; date <= displayLast; date = calendarOffset(date, 1)) {
      const start = midnight(date, timeZone), end = midnight(calendarOffset(date, 1), timeZone);
      let total = 0, covered = 0, observedOverlap = 0, estimatedDay = false, gapDay = false;
      for (let offset = -2; offset <= 2; offset++) {
        const on = calendarOffset(date, offset), next = calendarOffset(on, 1);
        const zone = reportingZone(on, source, changes);
        const from = midnight(on, zone), to = midnight(next, reportingZone(next, source, changes));
        const overlap = Math.max(0, Math.min(end, to) - Math.max(start, from));
        if (!overlap) continue;
        let value = values.get(on);
        if (value !== undefined) observedOverlap += overlap;
        if (boundary.has(on)) {
          value = averageCalendarDay(calibration, on) ?? value;
          estimatedDay = true;
        }
        if (value === undefined && (boundary.has(on) || on < first || on > last || zone !== timeZone || source !== timeZone)) {
          value = averageCalendarDay(calibration.length ? calibration : points.filter(point => !boundary.has(point.t)), on) ?? undefined;
          estimatedDay = true;
        }
        if (value === undefined) continue;
        gapDay ||= sourceGaps.has(on) || (!values.has(on) && !boundary.has(on));
        const duration = to - from;
        total += kind === 'total' ? value * overlap / duration : value * overlap;
        covered += overlap;
        estimatedDay ||= overlap !== duration || duration !== DAY || estimated.has(on);
      }
      if (covered < end - start || (observedOverlap === 0 && !boundary.has(date))) continue;
      adjusted.push({ t: date, v: kind === 'total' ? Math.round(total) : total / covered });
      if (estimatedDay) estimated.add(date);
      if (gapDay) gaps.add(date);
    }
  } catch {
    // Invalid legacy metadata cannot erase otherwise usable date-keyed history.
    return trend;
  }
  const visible = trend.series[0]?.t ?? first;
  return { ...trend, timeZone, calendarAdjusted: true, estimatedDates: [...estimated].sort(), gapDates: [...gaps].sort(),
    contextSeries: adjusted.filter(point => point.t < visible), series: adjusted.filter(point => point.t >= visible) };
}
