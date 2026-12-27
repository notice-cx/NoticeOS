// How a stored outcome check says that a recorded deploy opened it, that a plan
// is waiting for its deploy, and that a later record replaced it. The store has
// no column for these, so ingest writes them into columns it has and every
// reader asks here. Zod-free.

/** Starts the id of a check a recorded deploy opened. A check somebody
 * registered has a plain UUID, and nothing but its readings ever changes it. */
export const DEPLOY_CHECK_ID_PREFIX = 'deploy-';

/** Starts the id of a check saved with a plan before its change shipped. */
export const PLAN_CHECK_ID_PREFIX = 'plan-';

/**
 * SQL that is true for a check replaced before anything read it, because an
 * earlier deploy of its task was recorded. It was never a result: no page
 * lists it, and it is no longer its task's check. A deploy's check owes its
 * task a result from the start, so one that is closed and owes none was
 * replaced. A plan may owe nobody a result, so a replaced one is told by never
 * having been checked. `alias` is the `noticeos.watch_windows` row's.
 */
export function replacedCheckSql(alias: string): string {
  return `(${alias}.status = 'closed' AND (
    (${alias}.readback_bead IS NULL AND starts_with(${alias}.window_id, '${DEPLOY_CHECK_ID_PREFIX}'))
    OR (${alias}.last_checked_at IS NULL AND starts_with(${alias}.window_id, '${PLAN_CHECK_ID_PREFIX}'))))`;
}
