// Which daily counts of a report can be compared. A reporter can state the
// period a count covers and whether it measured all of it (`CountPeriod`); a
// count of part of a day is lower than the day's, and reads as a fall that
// never happened. No zod here: browser code may import this module.

import type { Metric } from './schema.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** A local day has 23 or 25 hours when the clocks change, and a nightly report
 * does not leave at the same second every night. */
const SLACK_MS = HOUR_MS;

/**
 * - `whole-day`: the count covers the day the report is about.
 * - `incomplete`: the reporter did not measure all of the period, or the period
 *   had not ended when the report was made.
 * - `other-period`: the period is not about a day long, or ended more than a
 *   day before the report.
 * - `not-stated`: the report states no period. Whether the count is complete
 *   is unknown, and it is used as the reporter sent it.
 */
export type CountCoverage = 'whole-day' | 'incomplete' | 'other-period' | 'not-stated';

export function countCoverage(metric: Pick<Metric, 'period'>, generatedAt: string): CountCoverage {
  if (!metric.period) return 'not-stated';
  const start = Date.parse(metric.period.start);
  const end = Date.parse(metric.period.end);
  const reported = Date.parse(generatedAt);
  if (!metric.period.complete || end > reported + SLACK_MS) return 'incomplete';
  const aboutADay = Math.abs(end - start - DAY_MS) <= SLACK_MS;
  return aboutADay && end >= reported - DAY_MS - SLACK_MS ? 'whole-day' : 'other-period';
}

/** Whether a count can stand for its day: false for a count known to cover
 * something else, which is then unknown and never a zero. */
export function countsItsDay(metric: Pick<Metric, 'period'>, generatedAt: string): boolean {
  const coverage = countCoverage(metric, generatedAt);
  return coverage === 'whole-day' || coverage === 'not-stated';
}

/** Whether the counts of two neighbouring days can be added: the later period
 * starts where the earlier one ends, so nothing is counted twice or left out.
 * Two counts are taken as neighbours when either states no period. */
export function periodsMeet(earlier: Pick<Metric, 'period'>, later: Pick<Metric, 'period'>): boolean {
  if (!earlier.period || !later.period) return true;
  return Math.abs(Date.parse(later.period.start) - Date.parse(earlier.period.end)) <= SLACK_MS;
}
