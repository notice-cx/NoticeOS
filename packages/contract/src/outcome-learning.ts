// What a finished check says about the next piece of work: whether to extend,
// drop, compare again or back away from an idea, and how far to trust the next
// prediction about the same kind of change (docs/04). Pure reads of stored
// results. Nothing here grants permission to publish.

import { TASK_CARD_LIMITS } from './task-card.mjs';
import { TASK_CHANGE_CLASS_LABELS, type TaskChangeClass } from './task-change-class.mjs';

export type PriorResult = 'gain' | 'little-effect' | 'unclear' | 'unmeasured' | 'harm';

/** The stored check an answer was read from, so a person can open it. */
export interface PastResult {
  id: string;
  /** What was measured and when, in one or two sentences. */
  summary: string;
  /** Measured beside a group that did not get the change. */
  compared: boolean;
  /** The tasks this result already answers. An open task that is not one of
   * them is a new request to try again. Empty when they are not known. */
  tasks: readonly string[];
}

/** What a finished check found, in percent of the metric's own value. */
export interface CheckedEffect {
  prior: PriorResult;
  pct: number;
  low: number;
  high: number;
  /** Null when nobody recorded a prediction. */
  expectedPct: number | null;
}

const PRIOR_OF: Readonly<Record<string, PriorResult>> = { benefit: 'gain', small: 'little-effect', harm: 'harm', unclear: 'unclear' };
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** Reads the effect and the plan stored with a check. Null for anything short of
 * a whole comparison with something that did not get the change: a before and
 * after figure, a missing range, or an answer the check itself calls unproven. */
export function readCheckedEffect(effect: unknown, plan: unknown): CheckedEffect | null {
  const { method, verdict, proven, pct, low, high } = record(effect);
  const prior = typeof verdict === 'string' && Object.hasOwn(PRIOR_OF, verdict) ? PRIOR_OF[verdict]! : null;
  if (method !== 'comparison' || !prior || (prior !== 'unclear' && proven !== true)) return null;
  if (!finite(pct) || !finite(low) || !finite(high) || !(low <= pct && pct <= high)) return null;
  const { expected_pct: expected } = record(plan);
  return { prior, pct, low, high, expectedPct: finite(expected) && expected !== 0 ? expected : null };
}

/** One settled comparison whose size was predicted before the change shipped.
 * Both figures carry the metric's own sign. */
export interface GradedResult {
  id: string;
  change: TaskChangeClass;
  closedAt: string;
  expectedPct: number;
  pct: number;
}

export const PREDICTION_LEARNING = Object.freeze({
  /** Fewer graded results than this leave a prediction as it was written. */
  minResults: 3,
  /** Older results stop counting, so a kind of change can earn trust back. */
  newest: 10,
  /** How many accurate results the starting trust is worth. */
  startingWeight: 4,
  /** The most that history can take off a prediction is half. */
  lowestFactor: 0.5,
  /** A smaller shortfall than this is within the noise of the measurements. */
  highestFactor: 0.95,
});

export interface Prediction {
  change: TaskChangeClass;
  /** What later predictions of this kind are multiplied by, 0.5 to 0.95. */
  factor: number;
  /** The chance of paying off as written on the task; null when it has none. */
  stated: number | null;
  adjusted: number | null;
  /** The checks behind the factor, newest first. */
  results: readonly string[];
  note: string;
}

const percent = (share: number) => `${Math.round(share * 100)}%`;

/**
 * How far repeated overestimates lower the next prediction about one kind of
 * change, or null when the record gives no reason to change it.
 *
 * Each result counts as the share of its predicted effect that was measured,
 * from none to all. The worst one is left out, so a single unlucky release
 * never lowers anything, and a share above all of it counts as all of it, so a
 * single lucky one cannot make up for several misses. A prediction is never
 * raised: gains measured on small groups overstate the real effect (docs/03).
 */
export function learnedPrediction(
  history: readonly GradedResult[], change: TaskChangeClass, stated: number | null = null,
): Prediction | null {
  const { minResults, newest, startingWeight, lowestFactor, highestFactor } = PREDICTION_LEARNING;
  const seen = new Set<string>();
  const graded = history.flatMap(row => {
    const share = row.pct / row.expectedPct;
    if (row.change !== change || !Number.isFinite(share) || !Number.isFinite(Date.parse(row.closedAt))) return [];
    if (seen.has(row.id)) return [];
    seen.add(row.id);
    return [{ id: row.id, at: Date.parse(row.closedAt), share: Math.min(Math.max(share, 0), 1) }];
  }).sort((a, b) => b.at - a.at || a.id.localeCompare(b.id)).slice(0, newest);
  if (graded.length < minResults) return null;
  const total = graded.reduce((sum, row) => sum + row.share, 0);
  const worst = Math.min(...graded.map(row => row.share));
  const kept = graded.length - 1;
  const factor = Math.max((startingWeight + total - worst) / (startingWeight + kept), lowestFactor);
  if (factor > highestFactor) return null;
  const adjusted = stated === null ? null
    : Math.max(Math.round(stated * factor * 100) / 100, TASK_CARD_LIMITS.likelihood.min);
  const shortfall = `The last ${graded.length} compared changes of this kind (${TASK_CHANGE_CLASS_LABELS[change]}) delivered ${
    percent(total / graded.length)} of what was predicted on average.`;
  return {
    change, factor, stated, adjusted, results: graded.map(row => row.id),
    note: `${shortfall} Similar ideas now rank lower.${stated === null || adjusted === null || percent(stated) === percent(adjusted) ? ''
      : ` The chance that this pays off is now ${percent(adjusted)}, down from ${percent(stated)}.`}`,
  };
}

/** A kind of change nobody may prepare after an incident. The list holds what is
 * on hold now. Whoever keeps the incident decides when a hold ends; nothing
 * learned from results does. */
export interface HeldChange {
  change: TaskChangeClass;
  /** What happened, in a sentence a person can check. */
  reason: string;
}
