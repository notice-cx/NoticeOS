/** When each task was claimed, from Ntasks's change feed. A task's own row
 * says when work on it first started, which is not when its present holder took
 * it; only the change that put it in their name says that. The board reads keep
 * these claims beside the feed's position, so a restart loses none and a change
 * read twice still counts once.
 */
import { taskInstant, taskRecord, taskText } from './task-snapshot-values.mjs';

/** One task's newest claim. `version` is the task's version the claim made;
 * Ntasks's boards name the version that began the hold in effect as its
 * `assignment`. */
export interface TaskClaim {
  readonly task: string;
  readonly by: string;
  readonly at: string;
  readonly version: number;
}

/** At most this many claims are kept, the newest first. */
export const TASK_CLAIMS_KEPT = 300;

type Row = Record<string, unknown>;

function versionOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** The claim one change made: it put the task in progress in someone's name.
 * A holder named beforehand claims a task by starting it, which Ntasks records
 * as its first start. A task filed as held was claimed then only if work
 * started as it was filed; an imported one keeps an earlier start and says
 * nothing of its claim. */
function claimOf(event: Row, changes: Row): TaskClaim | null {
  const task = taskText(event.taskId), at = taskInstant(event.at), version = versionOf(event.version);
  const started = taskInstant(changes.startedAt) === at;
  const by = Object.hasOwn(changes, 'assignee') ? taskText(changes.assignee) : started ? taskText(event.actor) : '';
  if (task === '' || by === '' || at === null || version === null || changes.status !== 'in_progress') return null;
  return event.kind === 'created' && !started ? null : { task, by, at, version };
}

/** `kept` after these changes, oldest first: a claim replaces the task's
 * earlier one, and any other change of holder ends it. */
export function claimsAfter(kept: readonly TaskClaim[], events: readonly unknown[]): TaskClaim[] {
  const claims = new Map(kept.map((claim) => [claim.task, claim]));
  for (const value of events) {
    const event = taskRecord(value), changes = taskRecord(event?.changes);
    if (event === null || changes === null) continue;
    const claim = claimOf(event, changes);
    if (claim !== null) claims.set(claim.task, claim);
    else if (Object.hasOwn(changes, 'assignee')) claims.delete(taskText(event.taskId));
  }
  return [...claims.values()].sort((a, b) => b.at.localeCompare(a.at) || a.task.localeCompare(b.task)).slice(0, TASK_CLAIMS_KEPT);
}

/** Kept claims as they were stored; an entry that does not read as one is left out. */
export function storedClaims(value: unknown): TaskClaim[] {
  return (Array.isArray(value) ? value : []).flatMap((entry) => {
    const row = taskRecord(entry);
    const task = taskText(row?.task), by = taskText(row?.by), at = taskInstant(row?.at), version = versionOf(row?.version);
    return task === '' || by === '' || at === null || version === null ? [] : [{ task, by, at, version }];
  }).slice(0, TASK_CLAIMS_KEPT);
}

/** When each board task's present holder claimed it, or null when no change
 * read so far says so. A claim counts for the hold the board names, not for an
 * earlier one; an Ntasks that names none is matched by the holder's name. */
export function claimTimes(claims: readonly TaskClaim[]): (task: Row) => string | null {
  const byTask = new Map(claims.map((claim) => [claim.task, claim]));
  return (task) => {
    const claim = byTask.get(taskText(task.id));
    if (claim === undefined || claim.by !== taskText(task.assignee)) return null;
    const hold = task.assignment === undefined ? 0 : versionOf(task.assignment) ?? Infinity;
    return claim.version >= hold ? claim.at : null;
  };
}
