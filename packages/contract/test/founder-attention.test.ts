import { describe, expect, it } from 'vitest';
import { decidingCounts, evaluateAttention, foundersToDecide, shareRange } from '../src/founder-attention.js';
import { calendarOffset } from '../src/reporting-calendar.mjs';

const BASELINE = '2027-01-04', PILOT = '2027-02-08', EVERYTHING = ['notice-time', 'outside-time', 'interventions', 'results'];
type Rows = Record<string, unknown>[];
interface Sample {
  products?: number | null;
  consent?: Record<string, unknown>;
  evidence?: 'pilot' | 'rehearsal';
  /** Minutes directing Notice in each pilot week. Null leaves the week unrecorded. */
  minutes?: (number | null)[];
  /** Minutes of the same work in each week before Notice. */
  before?: number[];
  results?: Rows;
}

const span = (day: string, minutes: number) => ({ source: 'stated', from: `${day}T10:00:00Z`, to: new Date(Date.parse(`${day}T10:00:00Z`) + minutes * 60_000).toISOString() });

/** Four pilot weeks for each founder, with a verified improvement unless told otherwise. */
function pilot(samples: Record<string, Sample>, extra: Partial<Record<'coverage' | 'sessions' | 'interventions' | 'improvements', Rows>> = {}) {
  const founders: Rows = [], coverage: Rows = [], sessions: Rows = [], improvements: Rows = [];
  for (const [founder, sample] of Object.entries(samples)) {
    const mark = { founder, evidence: sample.evidence ?? 'pilot' };
    founders.push({ ...mark, products: sample.products === undefined ? 3 : sample.products, timeZone: 'UTC',
      consent: sample.consent ?? { status: 'given', on: '2027-01-01' }, baselineStart: sample.before ? BASELINE : null, pilotStart: PILOT });
    const add = (first: string, work: string, minutes: (number | null)[]) => minutes.forEach((value, index) => {
      const week = calendarOffset(first, index * 7);
      if (value === null) return;
      coverage.push({ ...mark, week, complete: EVERYTHING });
      if (value > 0) sessions.push({ ...mark, work, ...span(week, value) });
    });
    add(BASELINE, 'other', sample.before ?? []);
    add(PILOT, 'notice', sample.minutes ?? [10, 10, 10, 10]);
    for (const row of sample.results ?? [{}]) {
      improvements.push({ ...mark, id: `r${improvements.length}`, on: '2027-03-01', work: 'notice', result: 'improved', basis: 'comparison', ...row });
    }
  }
  return { schemaVersion: 1, asOf: '2027-04-01T00:00:00Z', baselineWeeks: 4, pilotWeeks: 4, founders,
    coverage: [...coverage, ...extra.coverage ?? []], sessions: [...sessions, ...extra.sessions ?? []],
    interventions: extra.interventions ?? [], improvements: [...improvements, ...extra.improvements ?? []] };
}
const many = (count: number, sample: Sample, prefix = 'founder') =>
  Object.fromEntries(Array.from({ length: count }, (_, index) => [`${prefix}-${index + 1}`, sample]));
const one = (sample: Sample, extra?: Parameters<typeof pilot>[1]) => evaluateAttention(pilot({ a: sample }, extra)).founders[0]!;
const mark = { founder: 'a', evidence: 'pilot' };
const touches = (device: string, ...clock: string[]) => ({ ...mark, work: 'notice', source: 'device', device, activity: clock.map(at => `${PILOT}T${at}Z`) });

describe('active time', () => {
  const firstWeek = (sessions: Rows) => one({ minutes: [0, 0, 0, 0] }, { sessions }).weeks[0]!.minutes;

  it('stops a minute after the last touch before a pause of more than five minutes', () => {
    expect(firstWeek([touches('laptop', '09:00:00', '09:05:00')])).toBe(6);
    expect(firstWeek([touches('laptop', '09:00:00', '09:05:01')])).toBe(2);
    expect(firstWeek([touches('laptop', '09:00:00')])).toBe(1);
  });

  it('counts two devices, a stated span and a repeated row once where they overlap', () => {
    const laptop = touches('laptop', '09:00:00', '09:04:00', '09:08:00');
    expect(firstWeek([laptop, laptop, touches('phone', '09:06:00', '09:11:00'),
      { ...mark, work: 'notice', source: 'stated', from: `${PILOT}T09:10:00Z`, to: `${PILOT}T09:20:00Z` }])).toBe(20);
  });

  it('splits time at midnight on Monday in the founder’s own time zone, across a clock change', () => {
    const file = pilot({ a: { minutes: [0, 0, 0, 0] } }, { sessions: [
      // Midnight in New York is 05:00 UTC before the change on 14 March and 04:00 after it.
      { ...mark, work: 'notice', source: 'stated', from: '2027-03-08T04:50:00Z', to: '2027-03-08T05:20:00Z' },
      { ...mark, work: 'notice', source: 'stated', from: '2027-03-15T03:55:00Z', to: '2027-03-15T04:10:00Z' },
    ] });
    Object.assign(file.founders[0]!, { timeZone: 'America/New_York', pilotStart: '2027-03-01' });
    file.coverage = ['2027-03-01', '2027-03-08', '2027-03-15', '2027-03-22'].map(week => ({ ...mark, week, complete: EVERYTHING }));
    expect(evaluateAttention(file).founders[0]!.weeks.map(week => week.minutes)).toEqual([10, 25, 10, 0]);
  });

  it('keeps other improvement work and time on the pilot out of time directing Notice', () => {
    const report = evaluateAttention(pilot({ a: { minutes: [0, 0, 0, 0] } }, { sessions: [
      { ...mark, work: 'other', ...span(PILOT, 40) }, { ...mark, work: 'study', ...span('2027-02-09', 30) },
    ] }));
    expect(report.founders[0]!.weeks[0]).toMatchObject({ minutes: 0, allMinutes: 40 });
    expect(report.leftOut.studyMinutes).toBe(30);
  });
});

describe('one founder', () => {
  it('meets the time part at exactly 15 minutes in the middle week and not above it', () => {
    expect(one({ minutes: [60, 15, 15, 5] }).standing).toBe('met');
    expect(one({ minutes: [60, 16, 15, 5] })).toMatchObject({ standing: 'not met', because: ['15.5 minutes in a typical week'] });
  });

  it('needs an improvement verified by a comparison, from work Notice did, inside the four weeks', () => {
    const refused = [{ result: 'reversed' }, { result: 'unclear' }, { basis: 'before-after' }, { basis: 'stated' }, { work: 'other' }, { on: '2027-03-08' }];
    for (const row of refused) {
      expect(one({ results: [row] })).toMatchObject({ standing: 'not met', because: ['no verified improvement in weeks 1 to 4'] });
    }
    expect(one({ results: [{ basis: 'before-after' }] }).unverifiedResults).toBe(1);
    expect(one({ minutes: [0, 0, 0, 0], results: [] }).standing).toBe('not met');
  });

  it('counts required and chosen interventions apart and leaves an unrecorded week unknown', () => {
    const kinds = ['approval', 'reconnect', 'priority'];
    const interventions = kinds.map((kind, index) => ({ ...mark, id: `i${index}`, at: `${PILOT}T10:0${index}:00Z`, kind }));
    const file = pilot({ a: {} }, { interventions: [...interventions, interventions[0]!] });
    file.coverage[1]!.complete = ['notice-time', 'outside-time', 'results'];
    const founder = evaluateAttention(file).founders[0]!;
    expect(founder.weeks.slice(0, 3).map(({ required, chosen }) => [required, chosen])).toEqual([[2, 1], [null, null], [0, 0]]);
    expect(founder.standing).toBe('met');
  });
});

describe('the denominator', () => {
  it('names everyone it leaves out of the count and never counts them either way', () => {
    const report = evaluateAttention(pilot({
      met: {}, busy: { minutes: [30, 30, 30, 30] }, gap: { minutes: [10, null, 10, 10] }, large: { products: 6 }, single: { products: 1 },
      declined: { consent: { status: 'declined' } }, left: { consent: { status: 'withdrawn' } }, unsized: { products: null },
    }));
    expect(report.denominator).toEqual({ enrolled: 8, outside: 2, inside: 6 });
    expect(report).toMatchObject({ met: 1, notMet: 1, missing: 4, best: { met: 5, of: 6 }, worst: { met: 2, of: 5 } });
    expect(Object.fromEntries(report.founders.map(row => [row.founder, [row.standing, ...row.because]]))).toEqual({
      met: ['met'], busy: ['not met', '30.0 minutes in a typical week'],
      gap: ['missing evidence', 'week of 2027-02-15: time in Notice, time outside Notice, results of changes'],
      large: ['outside the proposal', '6 products'], single: ['outside the proposal', '1 products'],
      declined: ['no consent', 'consent declined'], left: ['no consent', 'consent withdrawn'],
      unsized: ['missing evidence', 'number of products not recorded'],
    });
  });

  it('bounds a gap by what was recorded, so a missing week can’t rescue a founder who is already over', () => {
    const over = evaluateAttention(pilot({ a: { minutes: [30, 30, 30, null] } }));
    expect(over).toMatchObject({ met: 0, notMet: 0, missing: 1, best: { met: 0, of: 1 }, worst: { met: 0, of: 1 } });
    const partial = pilot({ a: { minutes: [30, 30, 30, 30] } });
    partial.coverage.forEach(row => { row.complete = ['notice-time', 'interventions', 'results']; });
    expect(evaluateAttention(partial)).toMatchObject({ missing: 1, best: { met: 0, of: 1 } });
    expect(evaluateAttention(partial).founders[0]!.weeks[0]).toMatchObject({ minutes: null, recordedMinutes: 30 });
  });

  it('works nothing out from records without consent or dated before it, and says to delete them', () => {
    const report = evaluateAttention(pilot({ a: { consent: { status: 'declined' }, minutes: [99, 99, 99, 99] }, b: { consent: { status: 'given', on: '2027-02-10' } } }));
    expect(report.founders[0]).toMatchObject({ weeks: [], typicalWeek: null, verified: [], unverifiedResults: 0 });
    expect(report.founders[1]).toMatchObject({ standing: 'missing evidence', weeks: [{ minutes: null, recordedMinutes: 0 }, { minutes: 10 }, {}, {}] });
    // All nine of the first founder's rows, and the first week's row and session of the second.
    expect(report.leftOut.withoutConsent).toBe(11);
  });

  it('treats a week that had not ended when the records were gathered as missing', () => {
    const file = { ...pilot({ a: {} }), asOf: '2027-03-07T23:59:00Z' };
    expect(evaluateAttention(file).founders[0]).toMatchObject({ standing: 'missing evidence', because: [expect.stringContaining('2027-03-01')] });
  });
});

describe('the answer', () => {
  const answer = (samples: Record<string, Sample>) => evaluateAttention(pilot(samples));

  it('has no pilot evidence in an empty file or in rehearsals', () => {
    const report = answer(many(20, { evidence: 'rehearsal' }));
    expect(report).toMatchObject({ answer: 'cannot be decided', denominator: { enrolled: 0 }, share: { low: 0, high: 1 }, founders: [] });
    expect(report.rehearsal).toMatchObject({ records: 180, minutes: 800 });
    expect(answer({})).toMatchObject({ answer: 'cannot be decided', met: 0 });
  });

  it('keeps a rehearsal by a pilot founder out of the pilot count', () => {
    const rehearsal = { ...mark, evidence: 'rehearsal', work: 'notice', ...span(PILOT, 600) };
    const report = evaluateAttention(pilot({ a: {} }, { sessions: [rehearsal] }));
    expect(report.founders[0]!.typicalWeek).toBe(10);
    expect(report.rehearsal).toMatchObject({ records: 1, minutes: 600 });
  });

  it('is supported only once chance is an unlikely explanation', () => {
    expect(answer(many(16, {}))).toMatchObject({ answer: 'cannot be decided', reason: expect.stringContaining('Too few founders') });
    expect(answer(many(17, {}))).toMatchObject({ answer: 'supported', met: 17 });
    expect(answer({ ...many(16, {}), z: { results: [] } }).answer).toBe('cannot be decided');
    expect(answer(many(3, { results: [] }))).toMatchObject({ answer: 'not supported', notMet: 3 });
  });

  it('says when missing evidence, not the number of founders, is what prevents an answer', () => {
    expect(answer({ ...many(17, {}), z: { minutes: [10, null, null, null] } }))
      .toMatchObject({ answer: 'cannot be decided', met: 17, missing: 1, reason: 'The answer depends on founders with missing evidence (1).' });
    // Enough founders met it for the gap not to matter.
    expect(answer({ ...many(29, {}), z: { consent: { status: 'withdrawn' } } })).toMatchObject({ answer: 'supported', missing: 1 });
  });

  it('shows the stricter and the looser reading without changing the answer', () => {
    const report = answer({ ...many(17, { minutes: [40, 5, 5, 5], results: [{}, { basis: 'before-after' }] }) });
    expect(report.answer).toBe('supported');
    expect(report.otherReadings.map(row => row.answer)).toEqual(['not supported', 'supported']);
    const loose = answer(many(17, { results: [{ basis: 'before-after' }] }));
    expect([loose.answer, ...loose.otherReadings.map(row => row.answer)]).toEqual(['not supported', 'not supported', 'supported']);
  });
});

describe('an alternative from the baseline', () => {
  const before = [60, 60, 60, 60];
  const compare = (samples: Record<string, Sample>) => evaluateAttention(pilot(samples)).baseline;

  it('is never suggested without a baseline or from too few founders', () => {
    expect(compare(many(20, {}))).toMatchObject({ alternative: null, alreadyWithin: { of: 0 }, reason: expect.stringContaining('No complete baseline') });
    expect(compare(many(16, { before }))).toMatchObject({ alternative: null, reason: expect.stringContaining('this few founders') });
  });

  it('is the cut that enough founders reached against their own weeks before Notice', () => {
    const samples = { ...many(16, { before, minutes: [12, 12, 12, 12] }), z: { before, minutes: [36, 36, 36, 36] } };
    expect(compare(samples).alternative).toMatchObject({ cut: 40, founders: 17 });
    expect(evaluateAttention(pilot(samples)).answer).toBe('cannot be decided');
  });

  it('doesn’t count less time without a verified improvement, nor a missing comparison', () => {
    for (const z of [{ before, results: [] }, { before, minutes: [5, 5, null, 5] }, {}]) {
      const { alternative, reason } = compare({ ...many(16, { before }), z });
      expect(alternative).toBeNull();
      expect(reason).toContain('16 of 17');
    }
    const fewer = { before, results: [{}, { on: '2027-01-12', work: 'other' }, { on: '2027-01-20', work: 'other' }] };
    expect(compare({ a: fewer }).founders[0]).toMatchObject({ cut: null, because: 'fewer verified improvements than before' });
  });

  it('shows when founders already met the time limit before Notice, and refuses a baseline that includes Notice', () => {
    expect(compare({ a: { before: [10, 10, 10, 10] }, b: { before } }).alreadyWithin).toEqual({ founders: 1, of: 2 });
    const used = evaluateAttention(pilot({ a: { before } }, { sessions: [{ ...mark, work: 'notice', ...span('2027-01-06', 5) }] }));
    expect(used.baseline.founders[0]).toMatchObject({ before: null, because: 'Notice was used during the baseline' });
  });
});

describe('a file that can’t be trusted', () => {
  it.each<[string, (file: ReturnType<typeof pilot>) => void]>([
    ['never a name or an email address', file => { file.founders[0]!.founder = 'person@example.com'; }],
    ['sessions.0.evidence', file => { delete file.sessions[0]!.evidence; }],
    ['start on a Monday', file => { file.coverage[0]!.week = '2027-02-09'; }],
    ['who isn\'t listed', file => { file.sessions[0]!.founder = 'b'; }],
    ['listed twice', file => { file.founders.push(file.founders[0]!); }],
    ['after the records were gathered', file => { file.asOf = '2027-02-09T00:00:00Z'; }],
    ['two different versions', file => { file.improvements.push({ ...file.improvements[0]!, result: 'worse' }); }],
    ['ends before it starts', file => { file.sessions[0]!.to = '2027-02-08T09:00:00Z'; }],
    ['rehearsal and can\'t have a pilot', file => { file.founders[0]!.evidence = 'rehearsal'; }],
    ['must end before the pilot starts', file => { file.founders[0]!.baselineStart = '2027-01-25'; }],
  ])('is refused: %s', (message, spoil) => {
    const file = pilot({ a: {} });
    spoil(file);
    expect(() => evaluateAttention(file)).toThrow(message);
  });
});

it('gives the exact range and the pilot sizes that follow from it', () => {
  const range = shareRange(9, 10);
  expect(range.low).toBeCloseTo(0.555, 3);
  expect(range.high).toBeCloseTo(0.9975, 4);
  expect(decidingCounts(10)).toEqual({ supportedFrom: null, notSupportedTo: 4 });
  expect(decidingCounts(30)).toEqual({ supportedFrom: 29, notSupportedTo: 18 });
  for (const of of [17, 30, 50]) {
    const { supportedFrom, notSupportedTo } = decidingCounts(of);
    expect([shareRange(supportedFrom!, of).low >= 0.8, shareRange(supportedFrom! - 1, of).low >= 0.8]).toEqual([true, false]);
    expect([shareRange(notSupportedTo!, of).high < 0.8, shareRange(notSupportedTo! + 1, of).high < 0.8]).toEqual([true, false]);
  }
  expect(foundersToDecide(0.95)).toBe(48);
  expect(foundersToDecide(0.8)).toBeNull();
});
