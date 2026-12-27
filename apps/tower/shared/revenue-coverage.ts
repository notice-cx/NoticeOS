import { MEDIAVINE_REVENUE_SOURCE, STRIPE_REVENUE_SOURCE } from '@noticeos/contract/revenue-sources';
import { archivedOn, type ArchivedStretch } from './daily-revenue';
import { shiftRevenueDate } from './revenue-projection';

/** The days of a stretch a revenue source owes and has not reported. */
export interface UnreadDays {
  /** The newest owed day it reported; null when it reported none. */
  through: string | null;
  /** The newest day it owes. */
  due: string;
  /** Owed days it skipped: no later report brings them. */
  gaps: string[];
  /** Whether owed days are missing after everything it has reported. */
  late: boolean;
}

/** A source behind a month's revenue total that has not reported all of it. */
export interface UnreadRevenue extends UnreadDays {
  asset: string;
  /** The product's name. */
  product: string;
  source: string;
  /** The connected provider that reports it. */
  provider: string;
  /** The clock its days are counted on. */
  timeZone: string;
  scan?: SourceScan | null;
  /** Its days could not be read, so which of them are missing is unknown. */
  unchecked?: true;
}

/** The last read of a source the connection checks do not cover, as the store
 * keeps it. Null once nothing reads the source for the product. */
export interface SourceScan {
  state: 'working' | 'failing' | 'overdue';
  /** When it last read everything there was. */
  completedAt: string | null;
}

/** The days a source that leaves out quiet ones was read for. */
export interface SourceReads {
  /** The newest day a read asked for. */
  through: string;
  /** The stretches before it that no read asked for. */
  skipped: { from: string; to: string }[];
}

/** What a source has reported, of revenue or of traffic. */
export interface ReportedDays {
  /** Whether it states every day, zero included: a day it left out was then
   * never read. Another source leaves out a day with nothing in it, or is read
   * in order, so only a day after its newest whole one is unread. */
  everyDay: boolean;
  /** Its first reported day: it owes none before it. */
  since: string;
  /** The days it reported, in any order. */
  days: Iterable<string>;
  /** The newest day it has reported, when `days` can stop earlier. */
  latest: string | null;
  /** Days left out all the same: by one of its accounts while another reported
   * them, or between two reads. */
  skipped?: ReadonlySet<string>;
  archived?: readonly ArchivedStretch[];
}

/** The revenue sources that state a day with no earnings. */
export const EVERY_DAY_SOURCES: readonly string[] = [MEDIAVINE_REVENUE_SOURCE];

export const statesEveryDay = (source: string) => EVERY_DAY_SOURCES.includes(source);

/** Whether its newest days can be days with no earnings: its connection, not
 * its days, says when it was last read. */
export const omitsQuietDays = (source: string) => !statesEveryDay(source) && source !== STRIPE_REVENUE_SOURCE;

export function eachDay({ from, to }: { from: string; to: string }): string[] {
  const days: string[] = [];
  for (let date = from; date <= to; date = shiftRevenueDate(date, 1)) days.push(date);
  return days;
}

/** The newest day a source answered for: read, or with earnings on it. */
export const answeredThrough = (reported: string | null, reads: SourceReads | undefined): string | null =>
  reads && (reported === null || reads.through > reported) ? reads.through : reported;

/** What a source owes from `from` through `due` and has not reported, or null
 * when nothing is missing. */
export function unreadDays(source: ReportedDays, from: string, due: string): UnreadDays | null {
  const { latest } = source;
  const reported = new Set(source.days);
  const read = (date: string) => !source.skipped?.has(date) && (source.everyDay ? reported.has(date) : latest !== null && date <= latest);
  const owed: string[] = [];
  for (let date = source.since > from ? source.since : from; date <= due; date = shiftRevenueDate(date, 1)) {
    if (!archivedOn(source.archived, date)) owed.push(date);
  }
  const missing = owed.filter(date => !read(date));
  if (missing.length === 0) return null;
  const passed = (date: string) => source.skipped?.has(date) || (latest !== null && date < latest);
  return {
    through: owed.filter(read).at(-1) ?? null, due: owed.at(-1)!,
    gaps: missing.filter(passed), late: !missing.every(passed),
  };
}
