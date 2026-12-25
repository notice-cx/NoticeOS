import { describe, expect, it } from 'vitest';
import { countCoverage, countsItsDay, periodsMeet } from '../src/count-period.js';

const REPORTED = '2026-07-05T03:00:00.000Z';
const period = (start: string, end: string, complete = true) => ({ period: { start, end, complete } });
const wholeDay = period('2026-07-04T00:00:00Z', '2026-07-05T00:00:00Z');

describe('countCoverage', () => {
  it.each([
    ['the day before the report', wholeDay, 'whole-day'],
    ['the 24 hours up to the report', period('2026-07-04T03:00:00Z', REPORTED), 'whole-day'],
    ['a local day of 23 hours, when the clocks change', period('2026-07-04T00:00:00+01:00', '2026-07-05T00:00:00+02:00'), 'whole-day'],
    ['a local day of 25 hours', period('2026-07-04T00:00:00+02:00', '2026-07-05T00:00:00+01:00'), 'whole-day'],
    ['a day the reporter could not measure in full', period('2026-07-04T00:00:00Z', '2026-07-05T00:00:00Z', false), 'incomplete'],
    ['a day still running when the report was made', period('2026-07-05T00:00:00Z', '2026-07-06T00:00:00Z'), 'incomplete'],
    ['the first hours of a day', period('2026-07-05T00:00:00Z', REPORTED), 'other-period'],
    ['a week', period('2026-06-28T00:00:00Z', '2026-07-05T00:00:00Z'), 'other-period'],
    ['a day of last week', period('2026-06-28T00:00:00Z', '2026-06-29T00:00:00Z'), 'other-period'],
    ['no period', {}, 'not-stated'],
  ] as const)('reads %s', (_, metric, coverage) => {
    expect(countCoverage(metric, REPORTED)).toBe(coverage);
    expect(countsItsDay(metric, REPORTED)).toBe(coverage === 'whole-day' || coverage === 'not-stated');
  });
});

describe('periodsMeet', () => {
  it('adds two days only when nothing is counted twice or left out', () => {
    expect(periodsMeet(period('2026-07-03T00:00:00Z', '2026-07-04T00:00:00Z'), wholeDay)).toBe(true);
    expect(periodsMeet(period('2026-07-03T12:00:00Z', '2026-07-04T12:00:00Z'), wholeDay)).toBe(false);
    expect(periodsMeet(period('2026-07-02T00:00:00Z', '2026-07-03T00:00:00Z'), wholeDay)).toBe(false);
    expect(periodsMeet({}, wholeDay)).toBe(true);
  });
});
