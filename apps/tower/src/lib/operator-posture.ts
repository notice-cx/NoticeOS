// The operator's inbox posture: what the counts of tasks waiting on the
// operator can and cannot say, before the TV dashboard draws them.

import type { OperatorPosture } from "@shared/wall";
import { tasksOutdated } from "@shared/task-age";

/** What waits on the operator across every project. */
export interface WorkWaiting {
  count: number;
  urgent: number;
  /** Not every project was counted: the figures are lower bounds ("at least 3"). */
  partial?: boolean;
  /** The task snapshot is old: a zero is not drawn as calm. */
  stale?: boolean;
}

/**
 * What the operator's inbox posture IS, before anything renders it.
 *
 * `complete` says every photographed project supplied its count, `stale` says
 * the snapshot is too old (`tasksOutdated`), and `needsAttention` is
 * the one rule that decides warn tone versus healthy. A zero can read as calm
 * only when the snapshot earned it — an unmeasured or stale inbox is unknown,
 * never "nobody needs you".
 */
export function operatorState(operator: OperatorPosture | null | undefined, nowMs: number, customer: boolean) {
  if (!operator) return null;
  const complete =
    operator.capturedAt !== null &&
    operator.projectCount > 0 &&
    operator.measuredProjects === operator.projectCount;
  const urgentComplete =
    operator.capturedAt !== null &&
    operator.projectCount > 0 &&
    operator.urgentMeasuredProjects === operator.projectCount;
  const stale = tasksOutdated(operator.capturedAt, nowMs, customer);
  return {
    complete,
    urgentComplete,
    stale,
    needsAttention: operator.waiting > 0 || !complete || stale,
  };
}

/**
 * The inbox as a figure the Wall draws ("Waiting on you", the loop's Decide):
 * null when no snapshot counted a project, a lower bound when some project
 * went uncounted, and stale when the snapshot is old, so neither ever draws a
 * zero it did not measure.
 */
export function operatorWaiting(operator: OperatorPosture | null | undefined, nowMs: number, customer: boolean): WorkWaiting | null {
  const state = operatorState(operator, nowMs, customer);
  if (!state || !operator || operator.capturedAt === null || operator.projectCount === 0) return null;
  return {
    count: operator.waiting,
    urgent: operator.urgent,
    partial: !state.complete || !state.urgentComplete,
    stale: state.stale,
  };
}
