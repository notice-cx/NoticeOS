import { describe, expect, it } from 'vitest';
import { learnedPrediction, PREDICTION_LEARNING, readCheckedEffect, type GradedResult } from '../src/outcome-learning.js';
import { judgeEffect, type WatchPlan } from '../src/release-plan.js';

/** Results by the share of a 4% prediction each one delivered, oldest first. */
function results(shares: readonly number[], change: GradedResult['change'] = 'copy'): GradedResult[] {
  return shares.map((share, index) => ({
    id: `${change}-${index}`, change, closedAt: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
    expectedPct: 4, pct: share * 4,
  }));
}
const factor = (shares: readonly number[]) => learnedPrediction(results(shares), 'copy')?.factor ?? 1;

describe('a finished check', () => {
  const plan: WatchPlan = { expected_pct: 10, audience: null, safety: null, comparison: { asset: 'other.example' } };
  /** The effect the check itself stores, judged against a 5% goal. */
  const judged = (input: Partial<Parameters<typeof judgeEffect>[0]>) => judgeEffect({
    plan, goal: { direction: 'up', min_delta_pct: 5 }, beforeAfterPct: 80, compared: null, savedLate: false, overlapping: false, ...input });
  const range = (low: number, high: number) => ({ pct: (low + high) / 2, low, high });

  it('gives each settled comparison its own answer, with the prediction it was saved with', () => {
    const prior = (low: number, high: number) => readCheckedEffect(judged({ compared: range(low, high) }), plan)?.prior;
    expect([prior(6, 14), prior(-2, 2), prior(-14, -6), prior(-2, 14)]).toEqual(['gain', 'little-effect', 'harm', 'unclear']);
    expect(readCheckedEffect(judged({ compared: range(6, 14) }), plan)).toEqual({ prior: 'gain', pct: 10, low: 6, high: 14, expectedPct: 10 });
    for (const unpredicted of [undefined, { ...plan, expected_pct: 0 }]) {
      expect(readCheckedEffect(judged({ compared: range(6, 14) }), unpredicted)?.expectedPct).toBeNull();
    }
  });

  it('settles nothing that the check calls not proven, however large the difference', () => {
    const compared = range(60, 100);
    const effects = [
      judged({ plan: { ...plan, comparison: null } }), judged({ plan: null, compared }), judged({ compared, overlapping: true }),
      judged({ compared, savedLate: true }), judged({ compared: null }), judged({ compared, beforeAfterPct: null }),
    ];
    expect(effects.map(({ reason }) => reason)).toEqual(['no-comparison', 'no-comparison', 'overlapping-change',
      'saved-after-shipping', 'comparison-missing', 'source-missing']);
    const gain = judged({ compared });
    expect(readCheckedEffect(gain, plan)?.prior).toBe('gain');
    // A stored effect that contradicts itself is not believed either.
    for (const effect of [undefined, ...effects, { ...gain, proven: false }, { ...gain, reason: 'overlapping-change' as const },
      { ...gain, method: 'before-after' as const }, { ...gain, low: null }, { ...gain, low: 90 }]) {
      expect(readCheckedEffect(effect, plan)).toBeNull();
    }
  });
});

describe('the next prediction', () => {
  it('drops after repeated overestimates of the same kind of change, by half at most', () => {
    const history = [...results([0.25, 0.25, 0.25, 0.25]), ...results([1, 1, 1, 1], 'template')];
    const copy = learnedPrediction(history, 'copy', 0.7)!;
    expect(copy).toMatchObject({ stated: 0.7, results: ['copy-3', 'copy-2', 'copy-1', 'copy-0'] });
    expect(copy.factor).toBeCloseTo((4 + 0.75) / 7);
    expect(copy.adjusted).toBe(0.48);
    expect(copy.note).toContain('25%');
    expect(copy.note).toContain('down from 70%');
    expect(learnedPrediction(history, 'template', 0.7)).toBeNull();
    expect(learnedPrediction(history, 'infra', 0.7)).toBeNull();
    expect(factor(Array<number>(10).fill(-3))).toBe(PREDICTION_LEARNING.lowestFactor);
    expect(learnedPrediction(results([0, 0, 0, 0, 0]), 'copy', 0.01)!.adjusted).toBe(0.01);
  });

  it('waits for enough results, and counts a repeated one once', () => {
    expect(factor([0, 0])).toBe(1);
    expect(factor([0, 0, 0])).toBeLessThan(1);
    const [first, second] = results([0, 0]);
    expect(learnedPrediction([first!, second!, first!, second!], 'copy')).toBeNull();
  });

  it('reads a fall that was meant to be a fall, and ignores a result with no prediction or date', () => {
    const [a, b, c] = results([0, 0, 0]);
    const history = (last: GradedResult) => learnedPrediction([a!, b!, last], 'copy');
    expect(history(c!)).not.toBeNull();
    expect(history({ ...c!, expectedPct: 0 })).toBeNull();
    expect(history({ ...c!, closedAt: '' })).toBeNull();
    // An average position improves by falling.
    const falls = (pct: number) => results([1, 1, 1]).map(row => ({ ...row, expectedPct: -10, pct }));
    expect(learnedPrediction(falls(-10), 'copy')).toBeNull();
    expect(learnedPrediction(falls(10), 'copy')?.factor).toBeCloseTo(4 / 6);
  });

  it('is not swung by one lucky or unlucky result', () => {
    expect(factor([1, 1, 1, 1, 0])).toBe(1);
    // Ten times the predicted effect counts once, as a prediction that came true.
    expect(factor([0, 0, 0, 0, 10])).toBe(factor([0, 0, 0, 0, 1]));
    expect(factor([0, 0, 0, 0, 10])).toBeLessThan(0.7);
    for (const base of [[1, 1, 1], [0, 0, 0], [0.5, 0.5, 0.5], [0, 0.5, 1], [0.2, 0.9, 0.4, 0.6], [1, 0, 1, 0, 1, 0]]) {
      for (const next of [-5, 0, 0.5, 1, 20]) {
        expect(Math.abs(factor([...base, next]) - factor(base)), `${base} then ${next}`).toBeLessThanOrEqual(0.15);
      }
    }
  });

  it('is never raised, and recovers once newer results match their predictions', () => {
    expect(learnedPrediction(results([3, 3, 3, 3]), 'copy', 0.4)).toBeNull();
    const missed = [0, 0, 0, 0];
    expect(factor([...missed, 1, 1, 1])).toBeGreaterThan(factor(missed));
    expect(factor([...missed, ...Array<number>(PREDICTION_LEARNING.newest).fill(1)])).toBe(1);
  });
});
