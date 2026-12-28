// How old saved tasks may be and still speak for now: one rule for every page
// and for the evidence the server gathers for a briefing.

import { isAmber } from "./freshness";
import { HOSTED_WALL_REFRESH_MS } from "./wall";
import { WORK_POLL_CADENCE_HOURS } from "./work";

/** How often an open page of a customer reads its tasks. */
export const CUSTOMER_TASK_READ_HOURS = HOSTED_WALL_REFRESH_MS / 3_600_000;

/**
 * Whether the tasks a report carries are too old to speak for now. A customer
 * server asks Ntasks behind one report and shows the answer with the next, so
 * good tasks are up to two reads old before others replace them. Past the
 * third, a read failed or Ntasks did not answer. `customer` has no default, so
 * that no caller applies the standalone limit to a customer unnoticed.
 */
export function tasksOutdated(capturedAt: string | null | undefined, nowMs: number, customer: boolean): boolean {
  return customer ? isAmber(nowMs, capturedAt, CUSTOMER_TASK_READ_HOURS, 3) : isAmber(nowMs, capturedAt, WORK_POLL_CADENCE_HOURS);
}
