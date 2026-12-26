import type { SalesBreakdown } from '@noticeos/contract/stripe-report';
import type { RevenueDay, RevenueReportingClock } from './revenue-projection';
import { revenueExpectedThrough, shiftRevenueDate } from './revenue-projection';
import type { SourceScan, UnreadRevenue } from './revenue-coverage';

/** The clock a revenue source counts its days on, as the store's revenue
 * source vocabulary (`noticeos_ref.revenue_sources`) states it, with the name
 * people read for it. */
export interface RevenueClock extends RevenueReportingClock {
  readonly label: string;
}

/** A revenue source as the store's vocabulary describes it. */
export interface RevenueSource {
  source: string;
  /** The connected provider that reports it. */
  provider: string;
  /** Its revenue family: ads, affiliate, subs or licensing. */
  family: string;
  /** The name readers show, such as "Mediavine Journey ad revenue". */
  displayName: string;
  clock: RevenueClock;
}

/** One source's saved figures for one site, summed per day, in its currency. */
export interface RevenueSourceHistory extends RevenueSource {
  currency: string;
  /** Its first reported day: it owes no day before it. */
  since: string;
  days: (RevenueDay & { sales?: SalesBreakdown })[];
  reportedThrough: string | null;
  /** Collected amounts on days whose full interval is still pending. */
  partialDates?: string[];
  scan?: SourceScan | null;
}

/** The clock a site with no revenue source dates its empty window on: the
 * operator's, whose day ends at midnight. It names no source's reporting day,
 * so a history built on it carries no `clock`. */
export function operatorRevenueClock(timeZone: string): RevenueClock {
  return { timeZone, label: timeZone, readyAfterMinute: 0 };
}

/** The one clock several sources' days are read on: theirs when they share it,
 * otherwise the one whose expected report is oldest at `now`, so its
 * yesterday is a day every source has finished. Null for no source. */
export function commonRevenueClock(clocks: readonly RevenueClock[], now: Date): RevenueClock | null {
  let chosen: RevenueClock | null = null;
  for (const clock of clocks) {
    if (chosen === null || revenueExpectedThrough(now, clock) < revenueExpectedThrough(now, chosen)) chosen = clock;
  }
  return chosen;
}

/** The zone a site's revenue days are counted on: its history's clock, or
 * the operator's for a payload that states none. */
export function revenueTimeZone(history: Pick<DailyRevenueHistory, 'clock'> | undefined, operatorTimeZone: string): string {
  return history?.clock?.timeZone ?? operatorTimeZone;
}

/** What a site's revenue is called on a screen: ad revenue while every source
 * behind it is an ad source, revenue otherwise. */
export function revenueNoun(sources: readonly Pick<RevenueSource, 'family'>[] | undefined): 'Ad revenue' | 'Revenue' {
  return (sources ?? []).every(source => source.family === 'ads') ? 'Ad revenue' : 'Revenue';
}

/** Provider-reported estimates, separate from reconciled monthly accounting. */
export interface DailyRevenueSummary {
  date: string;
  amountMinor: number | null;
  reportedThrough: string | null;
  /** The source's reporting clock. A reader checking whether this still
   * describes yesterday uses the same clock, never the operator's preference. */
  timeZone: string;
  /** The name people read for that clock, such as "Pacific". Absent on an
   * older payload. */
  timeZoneLabel?: string;
}

/** Saved provider estimates in source-currency minor units. The aggregate has
 * no currency or uniform reporting calendar guarantee; inspect `bySource`
 * before comparing amounts. An absent date is not zero. */
export interface DailyRevenueHistory {
  from: string;
  to: string;
  /** Each day's figures summed across the sources behind them. */
  days: RevenueDay[];
  reportedThrough: string | null;
  /** The clock the days are counted on: the sources' own
   * (`commonRevenueClock`). Absent when no source reports, whose empty window
   * is dated on the operator's clock, and on an older payload. */
  clock?: RevenueClock;
  /** Each source behind `days`. Absent on an older payload. */
  bySource?: RevenueSourceHistory[];
  /** Days a source the site owes did not report: `days` holds only what the
   * others did. Absent on an older payload. */
  partialDates?: string[];
  /** The sources behind the shown ledger month that have not reported every
   * day of it they owe: the Money page's month, or a site's newest one.
   * Absent on an older payload. */
  unread?: UnreadRevenue[];
  /** The stretches one site was archived: its sources owed no day then. */
  archived?: ArchivedStretch[];
}

/** A site's history as the Worker reads it now: its sources and partial days
 * always present, and its clock whenever a source reports. */
export type SiteRevenueHistory = DailyRevenueHistory & Required<Pick<DailyRevenueHistory, 'bySource' | 'partialDates'>>;

/** Days an asset owes no report: from its archive day through `to`, the day
 * before its restore. `to` is absent while it is still archived. */
export interface ArchivedStretch { from: string; to?: string }

/** Whether `date` falls in one of the asset's archived stretches. */
export function archivedOn(stretches: readonly ArchivedStretch[] | undefined, date: string): boolean {
  return stretches?.some((stretch) => stretch.from <= date && (stretch.to === undefined || date <= stretch.to)) ?? false;
}

/** Whether the asset is archived now. Nothing reads its sources any more, so a
 * day they left out can no longer arrive. */
export const archivedNow = (stretches: readonly ArchivedStretch[] | undefined): boolean =>
  stretches?.some((stretch) => stretch.to === undefined) ?? false;

export interface PortfolioDailyRevenue extends DailyRevenueHistory {
  /** Each source owed at least one day of the window. `since` is its first
   * reported day: it owes no day before it. `archived` lists the stretches
   * that meet the window in which an archived, removed or restored asset owes
   * none. */
  sources: { asset: string; displayName: string; since: string; archived?: ArchivedStretch[] }[];
  /** Per day: the number of complete assets and which assets have an overdue
   * report or are still waiting. Resolve names through `sources`. */
  coverage: { date: string; reported: number; missingAssets: string[]; pendingAssets?: string[] }[];
}

/** The window's days a source owed, from its first report on, outside the
 * stretches it was archived and the days it is still waiting on, with how
 * many of them it reported. */
export function sourceCoverage(history: PortfolioDailyRevenue, source: PortfolioDailyRevenue['sources'][number]): { owed: number; reported: number } {
  const owed = history.coverage.filter((day) => day.date >= source.since
    && !archivedOn(source.archived, day.date) && !day.pendingAssets?.includes(source.asset));
  return { owed: owed.length, reported: owed.filter((day) => !day.missingAssets.includes(source.asset)).length };
}

/** A subtotal can be shown while some of the day's reports are outstanding. */
export function portfolioPartialDates(history: PortfolioDailyRevenue): string[] {
  const observed = new Set(history.days.map(day => day.date));
  return history.coverage.filter(day => observed.has(day.date) && (day.missingAssets.length || day.pendingAssets?.length))
    .map(day => day.date);
}

export function revenueWindowDays(from: string, to: string): number {
  return Math.max(0, Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000) + 1);
}

export function dailyRevenueWindow(history: DailyRevenueHistory, range: number): DailyRevenueHistory {
  const from = shiftRevenueDate(history.to, -(range - 1));
  return { ...history, from, days: history.days.filter(day => day.date >= from && day.date <= history.to) };
}

/** A calendar date on an explicit clock. Provider reports pass their declared
 * clock; ledger-period callers pass the saved operator clock. No default. */
export function revenueCalendarDate(now: Date, timeZone: string): string {
  return calendarDateIn(timeZone)(now);
}

/** `revenueCalendarDate` for many instants on one clock, with one formatter. */
export function calendarDateIn(timeZone: string): (at: Date) => string {
  const format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return (at) => format.format(at);
}

/** One site's saved estimates over the page's range, ending yesterday on the
 * source's reporting clock — what the site's Financials tab and, for a site
 * whose first source is ad revenue, its Overview draw. A site with no history
 * yet gets the same window, empty. */
export function siteRevenueWindow(
  history: DailyRevenueHistory | undefined,
  nowMs: number,
  timeZone: string,
  range: number,
): DailyRevenueHistory {
  const to = shiftRevenueDate(revenueCalendarDate(new Date(nowMs), timeZone), -1);
  return dailyRevenueWindow(history ?? { from: shiftRevenueDate(to, -89), to, days: [], reportedThrough: null }, range);
}

/** An older report never substitutes for yesterday. Zero is a recorded value. */
export function yesterdayRevenue(now: Date, timeZone: string, days: readonly RevenueDay[]): DailyRevenueSummary {
  const date = shiftRevenueDate(revenueCalendarDate(now, timeZone), -1);
  const observed = days.filter(day => day.date <= date && Number.isSafeInteger(day.amountMinor));
  return {
    date,
    amountMinor: observed.find(day => day.date === date)?.amountMinor ?? null,
    reportedThrough: observed.map(day => day.date).sort().at(-1) ?? null,
    timeZone,
  };
}
