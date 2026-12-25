// An ongoing condition: something wrong on an asset that stays wrong until it
// is seen right again, such as a pull that keeps failing. It has one alert
// from onset to recovery, and every observation of it goes through
// `observeCondition`. The detector decides what an observation means; this
// module decides what the store then holds:
//
//   firing   nothing open: raise the alert. One open: append a reading, which
//            the alert then reads as, while `fired_at` keeps dating the onset.
//   clear    resolve the open alert, unless its onset or a reading it holds is
//            newer than the observation: two lanes, or a scheduled and a
//            requested run, can observe one condition at once, and the one that
//            started first can finish last. The next firing is a new alert.
//   unknown  change nothing: not having measured is never a recovery.
//
// An alert the operator acknowledged, snoozed or tuned is still open here, so
// it takes the readings and keeps the decision; one the operator resolved is
// closed, so a condition that still holds raises a new one.
//
// Observations of one condition take turns. Each runs in a transaction that
// holds the condition's lock from before its alert is read until commit, so a
// second observer waits and then reads what the first one wrote. The operator
// takes turns with them too: a Resolve lands before an observation, which then
// finds nothing open, or after its reading is kept, never between. Nothing here
// retries: a transaction that fails changes nothing and its error reaches the
// caller.

import type { Transaction } from '@noticeos/postgres';
import {
  appendReading,
  appendReadingToOpen,
  holdCondition,
  holdOpenAlerts,
  raiseAlertUnlessOpen,
  readOpenAlert,
  resolveOpen,
} from './alert-store.js';
import { isRecord } from './shared.js';

export interface OngoingCondition {
  asset: string;
  ruleId: string;
  /** Set when the rule holds a condition per metric on the asset, such as one
   * per page. Left out, the asset and the rule are the whole identity. */
  metric?: string | null;
  /** Every observation leaves a reading at its own instant, the onset included.
   * Otherwise the alert is the onset's record, and each later reading is
   * stamped by the store's clock, because two runs can observe at one instant. */
  keepsEveryReading?: boolean;
  /** For readings the store stamps: the input in which the detector writes the
   * instant of the run that found the condition holding. A recovery is compared
   * with it, never with the store's stamp, which is later than the run that
   * took the reading and would refuse that same run's recovery. Left out, a
   * recovery is compared with the onset alone. */
  runInstant?: string;
}

/** The inputs of the condition's open alert, as its newest reading states them. */
export type ConditionInputs = Readonly<Record<string, unknown>>;

/** What the detector makes of one observation. */
export type Observation =
  | {
      state: 'firing';
      severity: 'warn' | 'error';
      message: string;
      inputs: object;
      /** The metric a new alert is filed under when the condition names none. */
      metric?: string | null;
    }
  | { state: 'clear' }
  | { state: 'unknown' };

/** What one observation did to the condition's alert. */
export interface ConditionChange {
  /** Alerts raised. */
  fired: number;
  /** Open alerts the observation reached, one that already held a reading at
   * its instant included. */
  refreshed: number;
  resolved: number;
}

const UNCHANGED: ConditionChange = { fired: 0, refreshed: 0, resolved: 0 };

/** Stored inputs may be any JSON value; anything but an object reads as empty. */
export function parseInputs(ruleInputs: string | null): ConditionInputs {
  if (ruleInputs === null) return {};
  const inputs: unknown = JSON.parse(ruleInputs);
  return isRecord(inputs) ? inputs : {};
}

/**
 * Record one observation of a condition, made at `at`. `observe` is given the
 * open alert's inputs, empty when none is open, so a detector can carry a count
 * forward or judge a recovery against what fired.
 *
 * `applies` is asked under the condition's lock, before its alert is read;
 * false makes the observation unknown.
 */
export async function observeCondition(
  env: Pick<IngestEnv, 'STORE'>,
  condition: OngoingCondition,
  at: string,
  observe: (prior: ConditionInputs) => Observation,
  applies?: (tx: Transaction) => Promise<boolean>,
): Promise<ConditionChange> {
  const { asset, ruleId, metric, keepsEveryReading = false, runInstant } = condition;
  return env.STORE.write(async (tx) => {
    await holdCondition(tx, asset, ruleId, metric);
    if (applies && !(await applies(tx))) return UNCHANGED;
    await holdOpenAlerts(tx, asset, ruleId, metric);
    const open = await readOpenAlert(tx, asset, ruleId, metric);
    const observation = observe(parseInputs(open?.ruleInputs ?? null));

    if (observation.state === 'unknown') return UNCHANGED;
    if (observation.state === 'clear') {
      if (open === null) return UNCHANGED;
      const notBefore = keepsEveryReading ? 'every-reading' : runInstant === undefined ? 'onset' : { runInstant };
      return { ...UNCHANGED, resolved: await resolveOpen(tx, asset, ruleId, at, metric, notBefore) };
    }

    const { severity, message } = observation;
    const ruleInputs = JSON.stringify(observation.inputs);
    const reading = { observedAt: keepsEveryReading ? at : null, severity, message, ruleInputs };
    if (open !== null) {
      return { ...UNCHANGED, refreshed: await appendReadingToOpen(tx, asset, ruleId, reading, metric) };
    }
    const flagId = await raiseAlertUnlessOpen(
      tx,
      {
        asset,
        firedAt: at,
        severity,
        kind: 'anomaly',
        metric: metric === undefined ? (observation.metric ?? null) : metric,
        message,
        ruleId,
        ruleInputs,
      },
      metric !== undefined,
    );
    if (flagId === null) return UNCHANGED;
    if (keepsEveryReading) await appendReading(tx, [flagId], reading);
    return { ...UNCHANGED, fired: 1 };
  });
}

/** The condition's open alert's inputs, or null when none is open. */
export async function readCondition(
  env: Pick<IngestEnv, 'STORE'>,
  { asset, ruleId, metric }: OngoingCondition,
): Promise<ConditionInputs | null> {
  const open = await env.STORE.read((tx) => readOpenAlert(tx, asset, ruleId, metric));
  return open === null ? null : parseInputs(open.ruleInputs);
}

/** A running count an alert's inputs carry under `field`; 0 when they hold none. */
export function priorCount(inputs: ConditionInputs, field: string): number {
  const count = inputs[field];
  return typeof count === 'number' && Number.isFinite(count) ? count : 0;
}
