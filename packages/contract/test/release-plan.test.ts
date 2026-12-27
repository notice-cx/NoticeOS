import { describe, expect, it } from 'vitest';
import {
  comparedEffect,
  effectWords,
  judgeEffect,
  plannedRelease,
  planStartDay,
  savedAfterShipping,
  storedWatchEvidence,
  storedWatchPlan,
  type ComparedGroups,
  type MeasuredEffect,
  type WatchPlan,
} from '../src/release-plan.js';

const DAY = 86_400_000;
const day = (index: number) => new Date(Date.UTC(2026, 0, 1) + index * DAY).toISOString().slice(0, 10);
const span = (from: number, to: number, value: (index: number) => number | null) =>
  new Map(Array.from({ length: to - from + 1 }, (_, i) => from + i).flatMap((index) => {
    const at = value(index);
    return at === null ? [] : [[day(index), at] as const];
  }));

/** Four weeks before and four after; each side is a function of the day. */
function groups(changed: (index: number) => number | null, compared: (index: number) => number | null): ComparedGroups {
  return {
    before: { start: day(0), end: day(27), changed: span(0, 27, changed), compared: span(0, 27, compared) },
    after: { start: day(28), end: day(55), changed: span(28, 55, changed), compared: span(28, 55, compared) },
  };
}
/** A weekday pattern and a small wobble, so no two weeks are the same. */
const steady = (level: number) => (index: number) => Math.round(level * (index % 7 > 4 ? 0.6 : 1) * (1 + (((index * 7) % 5) - 2) / 100));
const after = (index: number, factor: number) => (index >= 28 ? factor : 1);

const plan = (comparison: WatchPlan['comparison'] = { asset: 'pine.example' }): WatchPlan =>
  ({ expected_pct: 20, audience: null, safety: null, comparison });
const up = { direction: 'up', min_delta_pct: 5 } as const;
const judged = (input: Partial<Parameters<typeof judgeEffect>[0]>) =>
  judgeEffect({ plan: plan(), goal: up, beforeAfterPct: 12, compared: null, savedLate: false, overlapping: false, ...input });

describe('the difference against a comparison', () => {
  it('takes a rise both sides share out of the effect', () => {
    const both = comparedEffect(groups((i) => steady(400)(i) * after(i, 1.3), (i) => steady(900)(i) * after(i, 1.3)), 'sum')!;
    expect(Math.abs(both.pct)).toBeLessThan(2);
    const ours = comparedEffect(groups((i) => steady(400)(i) * after(i, 1.3), steady(900)), 'sum')!;
    expect(ours.pct).toBeGreaterThan(27);
    expect(ours.pct).toBeLessThan(33);
    expect(ours.low).toBeGreaterThan(20);
  });

  it('never gives small counts a narrower range than the counts allow', () => {
    // Identical weeks vary by nothing, and thirty clicks a week still say little.
    const few = comparedEffect(groups((i) => (i >= 28 ? 5 : 4), () => 4), 'sum')!;
    expect(few.low).toBeLessThan(0);
    expect(few.high).toBeGreaterThan(50);
  });

  it('is unknown, not zero, when either side is missing', () => {
    expect(comparedEffect(groups(steady(400), () => null), 'sum')).toBeNull();
    expect(comparedEffect(groups(steady(400), () => 0), 'sum')).toBeNull();
    // Two whole weeks after the change cannot say how much weeks vary.
    expect(comparedEffect(groups((i) => (i >= 42 ? null : steady(400)(i)), steady(900)), 'sum')).toBeNull();
  });

  it('counts only the days both sides report', () => {
    const gap = (index: number) => (index % 7 === 3 ? null : steady(900)(index));
    const effect = comparedEffect(groups(steady(400), gap), 'sum')!;
    expect(Math.abs(effect.pct)).toBeLessThan(2);
  });
});

describe('what a final reading supports', () => {
  it.each([
    ['a benefit that clears the smallest move that counts', { pct: 20, low: 8, high: 33 }, 'benefit', true],
    ['a harmless miss', { pct: 1, low: -3, high: 4 }, 'small', true],
    ['harm', { pct: -14, low: -22, high: -2 }, 'harm', true],
    ['a noisy comparison', { pct: 9, low: -6, high: 26 }, 'unclear', false],
    ['a gain that may be too small to matter', { pct: 9, low: 2, high: 16 }, 'unclear', false],
  ] as const)('%s', (_name, compared, verdict, proven) => {
    expect(judged({ compared })).toEqual({ method: 'comparison', ...compared, verdict, proven, reason: null });
  });

  it('reads a fall as the improvement when a lower number is better', () => {
    const goal = { direction: 'down', min_delta_pct: 5 } as const;
    expect(judged({ goal, compared: { pct: -20, low: -30, high: -9 } }).verdict).toBe('benefit');
    expect(judged({ goal, compared: { pct: 20, low: 3, high: 40 } }).verdict).toBe('harm');
  });

  it('never proves an effect from before and after alone, however large', () => {
    expect(judged({ plan: plan(null), beforeAfterPct: 400 })).toEqual({
      method: 'before-after', pct: 400, low: null, high: null, proven: false, verdict: 'not-proven', reason: 'no-comparison',
    });
    expect(judged({ plan: null, beforeAfterPct: 400 })).toMatchObject({ verdict: 'not-proven', proven: false });
  });

  it('does not credit a change measured beside another one, or predicted after it shipped', () => {
    const compared = { pct: 20, low: 8, high: 33 };
    expect(judged({ compared, overlapping: true })).toMatchObject({ verdict: 'not-proven', reason: 'overlapping-change', proven: false, pct: 20 });
    expect(judged({ compared, savedLate: true })).toMatchObject({ verdict: 'not-proven', reason: 'saved-after-shipping', proven: false });
  });

  it('reports a missing measurement as not measured, with no number', () => {
    expect(judged({ beforeAfterPct: null })).toMatchObject({ verdict: 'not-measured', reason: 'source-missing', pct: null });
    // The product's own rise is not offered in place of the missing comparison.
    expect(judged({ beforeAfterPct: 12, compared: null })).toMatchObject({ verdict: 'not-measured', reason: 'comparison-missing', pct: null });
  });

  it('gives every answer its own guidance', () => {
    const answers: Pick<MeasuredEffect, 'verdict' | 'reason'>[] = [
      { verdict: 'benefit', reason: null }, { verdict: 'small', reason: null }, { verdict: 'harm', reason: null }, { verdict: 'unclear', reason: null },
      { verdict: 'not-proven', reason: 'no-comparison' }, { verdict: 'not-proven', reason: 'overlapping-change' },
      { verdict: 'not-proven', reason: 'saved-after-shipping' }, { verdict: 'not-measured', reason: 'comparison-missing' },
      { verdict: 'not-measured', reason: 'source-missing' },
    ];
    expect(new Set(answers.map((answer) => effectWords(answer).next)).size).toBe(answers.length);
  });
});

describe('the deploy a plan waits for', () => {
  const change = (id: number, input: Partial<Parameters<typeof plannedRelease>[1][number]>) =>
    ({ id, at: `2026-03-0${id}T10:00:00.000Z`, kind: 'deploy', ref: null, note: null, ...input });

  it('is the first one that names the plan or its task', () => {
    const changes = [
      change(1, { ref: 'Shorter signup form', kind: 'config' }),
      change(2, { note: 'Shorter signup form, half done' }),
      change(3, { ref: 'Shorter signup form' }),
      change(4, { ref: 'a1b2c3d', note: 'Refs: md-1w2' }),
    ];
    expect(plannedRelease({ ref: 'Shorter signup form', task: null }, changes)?.id).toBe(3);
    expect(plannedRelease({ ref: 'Another change', task: 'md-1w2' }, changes)?.id).toBe(4);
    expect(plannedRelease({ ref: 'Another change', task: null }, changes)).toBeNull();
  });

  it('starts the days at the deploy, or at the save when that came later', () => {
    expect(planStartDay('2026-03-01T09:00:00.000Z', '2026-03-09T10:00:00.000Z')).toBe('2026-03-09');
    expect(planStartDay('2026-03-12T09:00:00.000Z', '2026-03-09T10:00:00.000Z')).toBe('2026-03-12');
    expect(savedAfterShipping('2026-03-12T09:00:00.000Z', '2026-03-09T10:00:00.000Z')).toBe(true);
    // A deploy logged by hand has no seconds.
    expect(savedAfterShipping('2026-03-12T09:00:41.000Z', '2026-03-12T09:00:00.000Z')).toBe(false);
  });
});

describe('what the store holds', () => {
  it('reads a plan back, and reads anything else as no plan', () => {
    const stored = (value: unknown) => storedWatchPlan(JSON.stringify({ ship: up, plan: value }));
    expect(stored({ expected_pct: 20, audience: ' ', comparison: { page: '/guides' } }))
      .toEqual({ expected_pct: 20, audience: null, safety: null, comparison: { page: '/guides' } });
    expect(stored({ expected_pct: '20' })).toBeNull();
    // A comparison it cannot read is not quietly dropped to before and after.
    expect(stored({ expected_pct: 20, comparison: { segment: 'new' } })).toBeNull();
    expect(storedWatchPlan(JSON.stringify({ ship: up }))).toBeNull();
    expect(storedWatchPlan('not json')).toBeNull();
    expect(storedWatchPlan(null)).toBeNull();
  });

  it('reads evidence only when it knows the answer', () => {
    const stored = (effect: unknown) => storedWatchEvidence(JSON.stringify({ evidence: { release: { id: 1, at: '2026-03-09T10:00:00.000Z' }, effect, overlapping: [], others: 0, comparison: null } }));
    expect(stored(judged({ compared: { pct: 20, low: 8, high: 33 } }))?.effect.verdict).toBe('benefit');
    expect(stored({ verdict: 'excellent' })).toBeNull();
    expect(stored({ verdict: 'not-proven', reason: 'because' })).toBeNull();
    expect(storedWatchEvidence('{"days":28}')).toBeNull();
  });
});
