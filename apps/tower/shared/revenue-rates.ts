import { minorToMajorUnits } from '@noticeos/contract/money';
import { operatorRevenueClock, revenueCalendarDate, type DailyRevenueHistory } from './daily-revenue';
import { calendarDayStart, reportingCalendarTrend } from './reporting-calendar';
import { revenueExpectedThrough, shiftRevenueDate } from './revenue-projection';
import type { SignalTrend, SignalTrendSet } from './wall';

/** The days both rates cover, and the days of the period before them. */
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
  /** Absent on an older payload. */
  change?: RevenueChange;
}

/** How revenue moved from the 28 days before the rates' period to the period
 * itself, split into the part more or fewer sessions account for and the part
 * earning more or less on each one does. It says which moved, not why. */
export interface RevenueChange {
  /** The earlier period. */
  from: string;
  to: string;
  /** In the currency's minor units, so `visits` and `perVisit` add up to
   * `total` exactly. Null when either period is not whole, or had no sessions. */
  amounts: { total: number; visits: number; perVisit: number } | null;
  /** How far revenue, sessions and revenue per session each moved, to a tenth
   * of a percent. Null with `amounts`, and where the earlier period had none. */
  percent: { total: number | null; visits: number | null; perVisit: number | null };
  /** Sources first reported after the earlier period began, each with that
   * day. Their revenue reads as earning more per session, although the site
   * may have earned it before the source was connected. */
  joined: { name: string; since: string }[];
  /** How many of the two periods' days have no complete figure. */
  missingDays: { revenue: number; sessions: number };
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

  const revenueByDay = new Map(history.days
    .filter((day) => Number.isSafeInteger(day.amountMinor) && !history.partialDates?.includes(day.date))
    .map((day) => [day.date, day.amountMinor]));
  const sessionsByDay = settledCounts(sessions);
  const revenue = overDays(days, revenueByDay);
  const views = overDays(days, settledCounts(pageViews));
  const visits = overDays(days, sessionsByDay);
  const earlier = days.map((date) => shiftRevenueDate(date, -RATE_DAYS));
  const before = { revenue: overDays(earlier, revenueByDay), visits: overDays(earlier, sessionsByDay) };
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
    change: {
      from: earlier[0]!,
      to: earlier[earlier.length - 1]!,
      ...splitChange(before, { revenue, visits }, currency !== null),
      joined: (history.bySource ?? []).filter(({ since }) => since > earlier[0]! && since <= to)
        .map(({ displayName, since }) => ({ name: displayName, since })),
      missingDays: { revenue: before.revenue.missing + revenue.missing, sessions: before.visits.missing + visits.missing },
    },
  };
}

interface Period { revenue: DayTotal; visits: DayTotal }

/** The visits part prices the change in sessions at the mean of the two
 * periods' revenue per session, and the rest is what each session earned more
 * or less, over the mean of their sessions. Pricing it at either period's own
 * rate would move money between the parts depending on which one is chosen. */
function splitChange(before: Period, after: Period, oneCurrency: boolean): Pick<RevenueChange, 'amounts' | 'percent'> {
  const totals = [before.revenue, before.visits, after.revenue, after.visits];
  if (!oneCurrency || totals.some(({ missing }) => missing > 0) || !(before.visits.total > 0 && after.visits.total > 0)) {
    return { amounts: null, percent: { total: null, visits: null, perVisit: null } };
  }
  const rate = { before: before.revenue.total / before.visits.total, after: after.revenue.total / after.visits.total };
  const total = after.revenue.total - before.revenue.total;
  // Adding zero turns a rounded −0 into 0.
  const visits = Math.round((after.visits.total - before.visits.total) * (rate.before + rate.after) / 2) + 0;
  const percent = (from: number, to: number) => from > 0 ? Math.round(((to - from) / from) * 1000) / 10 + 0 : null;
  return {
    amounts: { total, visits, perVisit: total - visits },
    percent: { total: percent(before.revenue.total, after.revenue.total), visits: percent(before.visits.total, after.visits.total),
      perVisit: percent(rate.before, rate.after) },
  };
}

/** A trend on the revenue calendar, unfinished from the day on which the
 * provider's first unfinished day begins. */
function onRevenueCalendar(reported: SignalTrend, timeZone: string): SignalTrend {
  const trend = reportingCalendarTrend(reported, timeZone);
  if (trend === reported || !reported.timeZone || !reported.provisionalFrom) return trend;
  return { ...trend, provisionalFrom: revenueCalendarDate(new Date(calendarDayStart(reported.provisionalFrom, reported.timeZone)), timeZone) };
}

interface DayTotal { total: number; missing: number }

function overDays(days: readonly string[], values: ReadonlyMap<string, number>): DayTotal {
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
