// How a stored outcome check says that a recorded deploy opened it, and that a
// later record replaced it. The store has no column for either, so ingest
// writes both into columns it has and every reader asks here. Zod-free.

/** Starts the id of a check a recorded deploy opened. A check somebody
 * registered has a plain UUID, and nothing but its readings ever changes it. */
export const DEPLOY_CHECK_ID_PREFIX = 'deploy-';

/**
 * SQL that is true for a check replaced before anything read it, because an
 * earlier deploy of its task was recorded. It was never a result: no page
 * lists it, and it is no longer its task's check. A deploy's check owes its
 * task a result from the start, so one that is closed and owes none was
 * replaced. `alias` is the `noticeos.watch_windows` row's.
 */
export function replacedCheckSql(alias: string): string {
  return `(${alias}.status = 'closed' AND ${alias}.readback_bead IS NULL AND starts_with(${alias}.window_id, '${DEPLOY_CHECK_ID_PREFIX}'))`;
}
