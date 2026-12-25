import type { BeadsProjectInput } from '../packages/contract/src/task-snapshot.mjs';
import type { MappedTaskProject } from './task-projects.mjs';
import { boardReads, LABEL_READS, readFeed, readLabels, type NtasksReads } from './ntasks-board.mjs';
import type { TaskClaim } from './task-claims.mjs';
import { summarizeTaskProject, TASK_CLOSES_DAYS, taskProjectError, tasksClosedSince, tasksClosesSince } from './task-snapshot-summary.mjs';
import { TaskServiceUnavailable } from './task-records.mjs';

const BOARD_BATCH = 2;

export function assertHostedTaskReadAccess(status: number | undefined): void {
  if (status === 401 || status === 403) throw new TaskServiceUnavailable('refused', status);
}

async function readTogether<T>(reads: readonly Promise<T>[]): Promise<T[]> {
  const replies = await Promise.allSettled(reads);
  // Once a refusal is known, an interruption of a separate read cannot hide it.
  const denial = replies.find(reply => reply.status === 'rejected'
    && reply.reason instanceof TaskServiceUnavailable && reply.reason.reason === 'refused');
  if (denial?.status === 'rejected') throw denial.reason;
  return replies.map(reply => {
    if (reply.status === 'rejected') throw reply.reason;
    return reply.value;
  });
}

/** An interrupted capture leaves the baseline, claims and cursor at their last
 * saved values. An expired cursor triggers a fresh read, with the same page cap. */
export async function hostedTaskChanges(service: NtasksReads, cursor: number, claims: readonly TaskClaim[] = []):
  Promise<{ changed: Set<string>; claims: readonly TaskClaim[]; cursor: number; complete: boolean; reset: boolean }> {
  const options = { pages: 3 };
  try { return { ...await readFeed(service, cursor, { ...options, claims }), reset: false }; }
  catch (error) {
    if (cursor === 0 || !(error instanceof TaskServiceUnavailable) || ![400, 410].includes(error.status ?? 0)) throw error;
    return { ...await readFeed(service, 0, options), reset: true };
  }
}

/** Limit concurrently retained boards and keep the published project order. */
export async function readHostedTaskBoards(service: NtasksReads, projects: readonly MappedTaskProject[], now: number,
  claims: readonly TaskClaim[] = []): Promise<BeadsProjectInput[]> {
  const reach = { closedSince: tasksClosedSince(now), closesSince: tasksClosesSince(now) };
  const read = async (project: MappedTaskProject) => {
    if (project.project === null) return taskProjectError(project, 'Ntasks has not granted access to this project.');
    const id = encodeURIComponent(project.project.projectId);
    const [board, closes] = await readTogether([`/api/tasks?project=${id}`, `/api/tasks?project=${id}&status=closed&closedDays=${TASK_CLOSES_DAYS}`]
      .map(path => service.call({ method: 'GET', path })));
    assertHostedTaskReadAccess(board?.status);
    assertHostedTaskReadAccess(closes?.status);
    if (board?.status !== 200 || closes?.status !== 200) throw new TaskServiceUnavailable('invalid-response');
    const labels = await readTogether(Object.entries(LABEL_READS).map(async ([key, names]) =>
      [key, await readLabels(service, project.project!.projectId, names)] as const));
    const entry = summarizeTaskProject(project, boardReads(board.body, closes.body, Object.fromEntries(labels), claims), reach);
    if (!entry.ok) throw new TaskServiceUnavailable('invalid-response');
    return entry;
  };
  const results: BeadsProjectInput[] = [];
  for (let i = 0; i < projects.length; i += BOARD_BATCH) {
    results.push(...await readTogether(projects.slice(i, i + BOARD_BATCH).map(read)));
  }
  return results;
}
