import { isAmber } from "@shared/freshness";
import { HOSTED_WALL_REFRESH_MS } from "@shared/wall";
import { WORK_POLL_CADENCE_HOURS, type WorkPayload } from "@shared/work";

/** How often a surface that watches the tasks reads them. */
export const WORK_READ_MS = 30_000;
const PASSIVE_READ_HOURS = HOSTED_WALL_REFRESH_MS / 3_600_000;

/**
 * Whether the tasks a report carries are too old to speak for now. A customer
 * server asks Ntasks behind one report and shows the answer with the next, so
 * good tasks are up to two reads old before others replace them. Past the
 * third, a read failed or Ntasks did not answer.
 */
export function tasksOutdated(capturedAt: string | null | undefined, nowMs: number, customer: boolean): boolean {
  return customer ? isAmber(nowMs, capturedAt, PASSIVE_READ_HOURS, 3) : isAmber(nowMs, capturedAt, WORK_POLL_CADENCE_HOURS);
}

/** `lateSince` is when answers began to carry tasks older than a passive
 * surface reads them, null while they are recent. A customer server answers
 * with the tasks it saved and asks Ntasks behind that answer, so the first
 * late answer says only that nobody looked for a while. */
export type WorkAnswer = WorkPayload & { lateSince: string | null };

const answeredLate = (work: WorkPayload) =>
  work.projects.length > 0 && isAmber(Date.parse(work.generatedAt), work.capturedAt, PASSIVE_READ_HOURS);

export function datedWork(work: WorkPayload, held: WorkAnswer | undefined): WorkAnswer {
  const answeredMs = Date.parse(work.generatedAt);
  // An answer from before the page was left says nothing about this visit.
  const since = held && !isAmber(answeredMs, held.generatedAt, PASSIVE_READ_HOURS) ? held.lateSince : null;
  return { ...work, lateSince: answeredLate(work) ? since ?? work.generatedAt : null };
}

/**
 * Whether the tasks a surface holds are too old to speak for now. A surface
 * that watches them judges the snapshot against the clock. A passive one reads
 * less often than snapshots are taken, so their age alone says nothing: they
 * are out of date once Ntasks has left the server without an answer, or while
 * the browser is offline and a read cannot run.
 */
export function workOutdated({ data, fetchStatus }: { data: WorkAnswer | undefined; fetchStatus: "fetching" | "paused" | "idle" }, nowMs: number, watch: boolean): boolean {
  if (watch || !data) return Date.parse(data?.capturedAt ?? "") > nowMs || tasksOutdated(data?.capturedAt, nowMs, false);
  return fetchStatus === "paused"
    || (data.lateSince !== null && Date.parse(data.generatedAt) - Date.parse(data.lateSince) >= WORK_READ_MS);
}

/**
 * Whether tasks may have been filed since the ones a surface holds: Ntasks is
 * still being asked behind a late answer, or no answer has come for longer
 * than a passive surface waits. What such a list names can be shown. That
 * nothing else waits cannot be said from it. Read from the answer's own times,
 * which the change stream moves without a read, and not from `lateSince`.
 */
export function workLate(data: WorkAnswer | undefined, nowMs: number): boolean {
  return data !== undefined && (answeredLate(data) || isAmber(nowMs, data.capturedAt, PASSIVE_READ_HOURS, 3));
}
