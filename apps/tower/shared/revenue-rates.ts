import { minorToMajorUnits } from '@noticeos/contract/money';
import { operatorRevenueClock, revenueCalendarDate, type DailyRevenueHistory } from './daily-revenue';
import { calendarDayStart, reportingCalendarTrend } from './reporting-calendar';
import { revenueExpectedThrough, shiftRevenueDate } from './revenue-projection';
import type { SignalTrend, SignalTrendSet } from './wall';

/** The days both rates cover. */
export const RATE_DAYS = 28;

/** How many days the period may end before the newest due revenue day while
 * Google Analytics finishes counting: it settles a day on its second collection
 * after that day, plus one day for a missed collection. Traffic whose day
 * begins on the revenue calendar's day before settles one more day late. Past
 * that the period stays put, and the days traffic has not settled count as missing. */
const TRAFFIC_SETTLE_DAYS = 3;

/** What an asset earns per 1,000 page views and per session. An estimate:
 * provider-reported revenue over Google Analytics counts. */
export interface RevenueRates {
  /** The period, on the revenue sources' reporting clock. */
  from: string;
  to: string;
  /** Null when the sources report in more than one currency. */
  currency: string | null;
  /** In whole currency units. Null when the period is not whole, or had no page views. */
  perThousandPageViews: number | null;
  perSession: number | null;
  /** How many of the period's days have no complete figure. */
  missingDays: { revenue: number; pageViews: number; sessions: number };
}

/**
 * Revenue over the last 28 settled days, divided by the page views and by the
 * sessions of the same days: the one derivation every surface reads. Null for
 * an asset with no revenue source.
 *
 * Every day of the period needs revenue from each source that owed it and a
 * count Google Analytics has finished with. One missing day leaves the rate
 * unknown, because revenue and traffic would no longer cover the same days.
 * Reported zeros count.
 *
 * `traffic` is dated as Google Analytics counted it (`ReportedTraffic`), so it
 * is put on the revenue calendar once.
 */
export function revenueRates(
  history: DailyRevenueHistory | null | undefined,
  traffic: Pick<SignalTrendSet, 'pageViews' | 'sessions'>,
  now: Date,
  operatorTimeZone: string,
): RevenueRates | null {
  // A payload from before sources were listed held US dollars only.
  const currencies = history?.bySource ? new Set(history.bySource.map((source) => source.currency)) : new Set(['USD']);
  if (!history || (history.bySource ? currencies.size === 0 : history.days.length === 0)) return null;
  const currency = currencies.size === 1 ? [...currencies][0]! : null;

  const clock = history.clock ?? operatorRevenueClock(operatorTimeZone);
  const pageViews = onRevenueCalendar(traffic.pageViews, clock.timeZone);
  const sessions = onRevenueCalendar(traffic.sessions, clock.timeZone);
  const due = revenueExpectedThrough(now, clock);
  const settled = [pageViews, sessions].flatMap(({ provisionalFrom }) => provisionalFrom === null ? [] : [shiftRevenueDate(provisionalFrom, -1)]);
  const startsEarlier = (pageViews.provisionalFrom ?? '') < (traffic.pageViews.provisionalFrom ?? '')
    || (sessions.provisionalFrom ?? '') < (traffic.sessions.provisionalFrom ?? '');
  const earliest = shiftRevenueDate(due, -TRAFFIC_SETTLE_DAYS - Number(startsEarlier));
  const newest = [due, ...settled].sort()[0]!;
  const to = newest < earliest ? earliest : newest;
  const days = Array.from({ length: RATE_DAYS }, (_, index) => shiftRevenueDate(to, index - (RATE_DAYS - 1)));

  const revenue = overDays(days, new Map(history.days
    .filter((day) => Number.isSafeInteger(day.amountMinor) && !history.partialDates?.includes(day.date))
    .map((day) => [day.date, day.amountMinor])));
  const views = overDays(days, settledCounts(pageViews));
  const visits = overDays(days, settledCounts(sessions));
  const earned = revenue.missing === 0 && currency !== null ? minorToMajorUnits(revenue.total, currency) : Number.NaN;
  const per = (count: typeof views, units: number) =>
    Number.isFinite(earned) && count.missing === 0 && count.total > 0 ? (earned / count.total) * units : null;
  return {
    from: days[0]!,
    to,
    currency,
    perThousandPageViews: per(views, 1000),
    perSession: per(visits, 1),
    missingDays: { revenue: revenue.missing, pageViews: views.missing, sessions: visits.missing },
  };
}

/** A trend on the revenue calendar, unfinished from the day on which the
 * provider's first unfinished day begins. */
function onRevenueCalendar(reported: SignalTrend, timeZone: string): SignalTrend {
  const trend = reportingCalendarTrend(reported, timeZone);
  if (trend === reported || !reported.timeZone || !reported.provisionalFrom) return trend;
  return { ...trend, provisionalFrom: revenueCalendarDate(new Date(calendarDayStart(reported.provisionalFrom, reported.timeZone)), timeZone) };
}

function overDays(days: readonly string[], values: ReadonlyMap<string, number>): { total: number; missing: number } {
  return {
    total: days.reduce((sum, date) => sum + (values.get(date) ?? 0), 0),
    missing: days.filter((date) => !values.has(date)).length,
  };
}

/** The days the provider reported and has finished counting. */
function settledCounts(trend: SignalTrend): Map<string, number> {
  const gaps = new Set(trend.gapDates);
  return new Map([...(trend.contextSeries ?? []), ...trend.series]
    .filter((point) => Number.isFinite(point.v) && point.v >= 0 && !gaps.has(point.t)
      && (trend.provisionalFrom === null || point.t < trend.provisionalFrom))
    .map((point) => [point.t, point.v]));
}
