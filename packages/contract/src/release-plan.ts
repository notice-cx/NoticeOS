// A change measured against the prediction saved before it shipped: which deploy
// starts the check, how large the effect was beside a comparison, and what that
// supports. Ingest judges and stores the answer at the final check; the Tower
// reads the stored answer. Zod-free: browser code imports it.

import type { WatchComparisonInput, WatchThresholdInput } from './create-watch-window.js';
import { deployReferences } from './deploy-references.js';

export type WatchComparison = WatchComparisonInput;

/** A stored plan. */
export interface WatchPlan {
  expected_pct: number;
  audience: string | null;
  safety: string | null;
  comparison: WatchComparison | null;
}

/** How the measured effect was obtained, and what it supports. */
export interface MeasuredEffect {
  /** `comparison`: set against something that did not get the change.
   * `before-after`: the days after against the baseline, and nothing else. */
  method: 'comparison' | 'before-after';
  /** `not-proven`: a number exists and does not show what caused it.
   * `not-measured`: there is no number. */
  verdict: 'benefit' | 'small' | 'harm' | 'unclear' | 'not-proven' | 'not-measured';
  /** Why the verdict is `not-proven` or `not-measured`. */
  reason: 'no-comparison' | 'overlapping-change' | 'saved-after-shipping' | 'comparison-missing' | 'source-missing' | null;
  /** Percent change on the metric's own value. Null is unknown, never zero. */
  pct: number | null;
  /** The 95% range of `pct`; null where nothing supports one. */
  low: number | null;
  high: number | null;
  /** Whether the comparison settled the question. Before and after never does. */
  proven: boolean;
}

/** One window of a series, as a reading stores it. */
export interface WatchSpan {
  start: string;
  end: string;
  days: number;
  span_days: number;
  total: number | null;
  per_day: number;
}

/** What a planned check's final reading stores beside its own two windows. */
export interface WatchEvidence {
  /** The recorded deploy the check days are counted from. */
  release: { id: number; at: string };
  effect: MeasuredEffect;
  comparison: { baseline: WatchSpan; post: WatchSpan } | null;
  /** Other recorded changes that could explain the difference. */
  overlapping: { id: number; asset: string; at: string }[];
  /** Recorded changes on the product that name neither side. */
  others: number;
}

export interface RecordedChange {
  id: number;
  at: string;
  kind: string;
  ref: string | null;
  note: string | null;
}

/** The first deploy that names the plan, by its name or by its task. `changes`
 * are oldest first. */
export function plannedRelease<T extends RecordedChange>(
  plan: { ref: string; task: string | null },
  changes: readonly T[],
): T | null {
  return changes.find((change) => change.kind === 'deploy' && namesPlan(plan, change)) ?? null;
}

export function namesPlan(plan: { ref: string; task: string | null }, change: RecordedChange): boolean {
  if (change.ref?.trim() === plan.ref) return true;
  const { tasks } = deployReferences(change);
  return tasks.includes(plan.ref) || (plan.task !== null && tasks.includes(plan.task));
}

/** The calendar day a planned check counts from. A plan saved after its deploy
 * counts from the day it was saved, so no check reads days already seen. */
export function planStartDay(registeredAt: string, releasedAt: string): string {
  const [saved, released] = [registeredAt.slice(0, 10), releasedAt.slice(0, 10)];
  return released > saved ? released : saved;
}

/** Whether a plan was saved after its change shipped. A deploy recorded by hand
 * carries the minute and not the second, so the same minute is not late. */
export function savedAfterShipping(registeredAt: string, releasedAt: string): boolean {
  const minute = 60_000;
  return Date.parse(releasedAt) < Math.floor(Date.parse(registeredAt) / minute) * minute;
}

const WEEK = 7;
/** A week missing more days than this is not a week. */
const WEEK_MIN_DAYS = 6;
/** Fewer whole weeks on either side cannot say how much the weeks vary. */
export const COMPARISON_MIN_WEEKS = 3;

/** Two-sided 95% points of Student's t, by degrees of freedom. A value between
 * two rows takes the smaller row's, which widens the range. */
const T95: readonly (readonly [number, number])[] = [
  [4, 2.776], [5, 2.571], [6, 2.447], [7, 2.365], [8, 2.306], [9, 2.262], [10, 2.228], [12, 2.179], [14, 2.145],
  [16, 2.12], [18, 2.101], [20, 2.086], [24, 2.064], [30, 2.042], [40, 2.021], [60, 2],
];

export type DailyValues = ReadonlyMap<string, number>;
export interface ComparedGroups {
  before: { start: string; end: string; changed: DailyValues; compared: DailyValues };
  after: { start: string; end: string; changed: DailyValues; compared: DailyValues };
}

/**
 * How far the changed side moved relative to the side that did not change, in
 * percent, with a 95% range. Each whole week gives one ratio between the two
 * sides over the days both report, so a season, a weekday pattern or a gap that
 * reaches both cancels out. The range comes from how much that ratio varies from
 * week to week; for counts it is never narrower than the counts themselves
 * allow. Null when either side has too few usable weeks or a week with nothing
 * in it.
 */
export function comparedEffect(
  { before, after }: ComparedGroups,
  aggregation: 'sum' | 'mean',
): { pct: number; low: number; high: number } | null {
  const a = weeklyRatios(before);
  const b = weeklyRatios(after);
  if (!a || !b || a.length < COMPARISON_MIN_WEEKS || b.length < COMPARISON_MIN_WEEKS) return null;
  const mean = (weeks: readonly { log: number }[]) => weeks.reduce((sum, week) => sum + week.log, 0) / weeks.length;
  const [meanBefore, meanAfter] = [mean(a), mean(b)];
  const squares = [...a.map((week) => (week.log - meanBefore) ** 2), ...b.map((week) => (week.log - meanAfter) ** 2)];
  const freedom = a.length + b.length - 2;
  const observed = squares.reduce((sum, value) => sum + value, 0) / freedom;
  const counting = aggregation === 'sum'
    ? [...a, ...b].reduce((sum, week) => sum + week.countVariance, 0) / (a.length + b.length)
    : 0;
  const t = T95.findLast(([degrees]) => degrees <= freedom)![1];
  const half = t * Math.sqrt(Math.max(observed, counting) * (1 / a.length + 1 / b.length));
  const move = meanAfter - meanBefore;
  const pct = (log: number) => Math.round((Math.exp(log) - 1) * 1000) / 10;
  const effect = { pct: pct(move), low: pct(move - half), high: pct(move + half) };
  return Object.values(effect).every(Number.isFinite) ? effect : null;
}

/** One log ratio for each whole week, counted back from the window's end. Null
 * when a week is empty on either side: a ratio to nothing is not a number. */
function weeklyRatios({ start, end, changed, compared }: ComparedGroups['before']): { log: number; countVariance: number }[] | null {
  const weeks: { log: number; countVariance: number }[] = [];
  const first = dayMs(start);
  for (let last = dayMs(end); last - (WEEK - 1) * DAY_MS >= first; last -= WEEK * DAY_MS) {
    let days = 0, left = 0, right = 0;
    for (let back = 0; back < WEEK; back += 1) {
      const day = new Date(last - back * DAY_MS).toISOString().slice(0, 10);
      const [ours, theirs] = [changed.get(day), compared.get(day)];
      if (ours === undefined || theirs === undefined) continue;
      days += 1;
      left += ours;
      right += theirs;
    }
    if (days < WEEK_MIN_DAYS) continue;
    if (!(left > 0) || !(right > 0)) return null;
    weeks.push({ log: Math.log(left / right), countVariance: 1 / left + 1 / right });
  }
  return weeks;
}

/**
 * What a final reading supports. `beforeAfterPct` is null when the product's own
 * numbers could not be read. A range has to clear the smallest move that counts
 * to be a benefit; it is harm as soon as all of it is on the wrong side and it
 * reaches past that move, because a loss should not wait for certainty about its
 * size.
 */
export function judgeEffect({ plan, goal, beforeAfterPct, compared, savedLate, overlapping }: {
  plan: WatchPlan | null;
  /** The registered improvement: its direction and the smallest move that counts. */
  goal: WatchThresholdInput | null;
  beforeAfterPct: number | null;
  compared: { pct: number; low: number; high: number } | null;
  savedLate: boolean;
  overlapping: boolean;
}): MeasuredEffect {
  const method = plan?.comparison ? 'comparison' : 'before-after';
  const none = { method, pct: null, low: null, high: null, proven: false } as const;
  if (beforeAfterPct === null) return { ...none, verdict: 'not-measured', reason: 'source-missing' };
  if (method === 'comparison' && !compared) return { ...none, verdict: 'not-measured', reason: 'comparison-missing' };
  const measured = compared && method === 'comparison'
    ? { method, ...compared, proven: false } as const
    : { ...none, pct: beforeAfterPct };
  const blocked = savedLate ? 'saved-after-shipping' : overlapping ? 'overlapping-change' : method === 'before-after' ? 'no-comparison' : null;
  if (blocked || !compared) return { ...measured, verdict: 'not-proven', reason: blocked };
  const settled = (verdict: 'benefit' | 'small' | 'harm') => ({ ...measured, proven: true, verdict, reason: null });
  if (!goal) return { ...measured, verdict: 'unclear', reason: null };
  const limit = Math.abs(goal.min_delta_pct);
  const [worst, best] = goal.direction === 'up' ? [compared.low, compared.high] : [-compared.high, -compared.low];
  if (worst > limit) return settled('benefit');
  if (best < 0 && worst < -limit) return settled('harm');
  if (worst > -limit && best < limit) return settled('small');
  return { ...measured, verdict: 'unclear', reason: null };
}

/** What a measured effect is called, why, and what to do about it. */
export interface EffectWords {
  label: string;
  how: string;
  next: string;
}

const COMPARED = 'Measured against something that did not get the change.';
const SETTLED: Record<Exclude<MeasuredEffect['verdict'], 'not-proven' | 'not-measured'>, EffectWords> = {
  benefit: { label: 'Better than the comparison', how: COMPARED, next: 'Keep the change and review whether to extend it.' },
  small: { label: 'No meaningful difference', how: COMPARED, next: 'Leave it as it is and move on to the next customer problem.' },
  harm: { label: 'Worse than the comparison', how: COMPARED, next: 'Hold the rollout and review restoring the earlier version.' },
  unclear: { label: 'Too uncertain to call', how: COMPARED, next: 'Keep the change limited and review whether a longer check is worth it.' },
};
const UNSETTLED: Record<NonNullable<MeasuredEffect['reason']>, EffectWords> = {
  'no-comparison': {
    label: 'Effect not proven',
    how: 'Before and after only. Nothing shows what would have happened without the change.',
    next: 'Save a comparison with the next change before expanding this one.',
  },
  'overlapping-change': {
    label: 'Effect not proven',
    how: 'Another change was recorded in the same days.',
    next: 'Check what else changed, then measure this change alone.',
  },
  'saved-after-shipping': {
    label: 'Effect not proven',
    how: 'The prediction was saved after the change shipped.',
    next: 'Save the next prediction before the change ships.',
  },
  'comparison-missing': {
    label: 'Not measured',
    how: 'The comparison has too few complete weeks to measure against.',
    next: 'Find the missing days, or choose a comparison with more data.',
  },
  'source-missing': {
    label: 'Not measured',
    how: 'The numbers for one of the two periods are missing.',
    next: 'Check the source and the missing dates before planning another check.',
  },
};

export function effectWords({ verdict, reason }: Pick<MeasuredEffect, 'verdict' | 'reason'>): EffectWords {
  return verdict === 'not-proven' || verdict === 'not-measured' ? UNSETTLED[reason ?? 'no-comparison'] : SETTLED[verdict];
}

/** The plan stored inside a check's `thresholds`. An older check has none, and a
 * value that is not a whole plan is treated as none. */
export function storedWatchPlan(thresholdsJson: string | null): WatchPlan | null {
  const plan = record(record(parse(thresholdsJson))?.plan);
  if (!plan || !finite(plan.expected_pct)) return null;
  const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value : null);
  const comparison = plan.comparison === null || plan.comparison === undefined ? null : storedComparison(plan.comparison);
  if (comparison === undefined) return null;
  return { expected_pct: plan.expected_pct, audience: text(plan.audience), safety: text(plan.safety), comparison };
}

function storedComparison(value: unknown): WatchComparison | undefined {
  const entries = Object.entries(record(value) ?? {});
  const [key, selected] = entries[0] ?? [];
  if (entries.length !== 1 || typeof selected !== 'string' || !selected.trim()) return undefined;
  return key === 'page' ? { page: selected } : key === 'query' ? { query: selected } : key === 'asset' ? { asset: selected } : undefined;
}

/** The evidence stored inside a reading's `post`, or null when it has none or
 * holds something this release does not understand. */
export function storedWatchEvidence(postJson: string | null): WatchEvidence | null {
  const evidence = record(record(parse(postJson))?.evidence);
  const release = record(evidence?.release);
  const effect = record(evidence?.effect);
  if (!evidence || !release || !effect || typeof release.at !== 'string' || !Array.isArray(evidence.overlapping)
    || typeof effect.verdict !== 'string') return null;
  const known = effect.verdict === 'not-proven' || effect.verdict === 'not-measured'
    ? typeof effect.reason === 'string' && Object.hasOwn(UNSETTLED, effect.reason) : Object.hasOwn(SETTLED, effect.verdict);
  return known ? evidence as unknown as WatchEvidence : null;
}

const DAY_MS = 86_400_000;
const dayMs = (day: string) => Date.parse(`${day}T00:00:00.000Z`);
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function parse(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
