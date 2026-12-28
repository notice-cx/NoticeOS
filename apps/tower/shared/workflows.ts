import type { WorkflowRun } from '@noticeos/contract';
import type { ScheduledJobsPayload } from './scheduled-jobs';
import { nameList } from './site-noun';
import type { BackupRunEvidence } from '../../../packages/contract/src/backup-evidence.mjs';
import { WORKFLOW_DEFINITIONS, type WorkflowDefinition } from '../../../scripts/workflow-definitions.mjs';
export * from '../../../scripts/workflow-definitions.mjs';

/**
 * The workflows this installation runs. One whose runner does not run the
 * host's lanes (the hosted scheduler) has only the `local` jobs
 * its runner lists; every other job is listed, and one its runner does not
 * report stays unconfirmed.
 */
export function installedWorkflows(data?: Pick<ScheduledJobsPayload, 'runtime'> & { workflows?: readonly { id: string }[] }, scheduledOnly = false): WorkflowDefinition[] {
  const runtime = data?.runtime;
  const recorded = (id: string) => data?.workflows?.some(workflow => workflow.id === id) ?? false;
  if (!runtime && data?.workflows) return WORKFLOW_DEFINITIONS.filter(workflow => recorded(workflow.id));
  if (runtime?.onlyListedJobs) return WORKFLOW_DEFINITIONS.filter(workflow =>
    (runtime.registeredJobs?.includes(workflow.id) ?? runtime.jobs.some(job => job.id === workflow.id)) || (!scheduledOnly && recorded(workflow.id)));
  if (runtime?.hostLanes !== false) return WORKFLOW_DEFINITIONS.filter(workflow => !workflow.customerOnly);
  return WORKFLOW_DEFINITIONS.filter((workflow) => !workflow.customerOnly && (!workflow.local || runtime.jobs.some((job) => job.id === workflow.id)));
}
/**
 * What System health's footer says this installation runs in the background:
 * collection and service checks always, then each installed job's own
 * `footer` phrase.
 */
export function backgroundWorkSummary(workflows: readonly Pick<WorkflowDefinition, 'footer'>[]): string {
  const parts = ['Collection', 'service checks', ...workflows.flatMap((workflow) => (workflow.footer ? [workflow.footer] : []))];
  return `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)!}`;
}
export type { WorkflowRun, WorkflowStepRun, WorkflowStepDefinition } from '@noticeos/contract';

import type { WorkflowSummary, WorkflowBucket } from '../../../scripts/workflow-history-view.mjs';
// This screen shares the result types; history construction stays in its reader.
export type { WorkflowSummary, WorkflowBucket };
export interface WorkflowsPayload extends ScheduledJobsPayload {
  generatedAt: string;
  historyAvailable: boolean;
  observationsFresh: boolean;
  workflows: WorkflowSummary[];
  selectedRun: WorkflowRun | null;
  /** `pathsHidden` marks evidence whose folder paths the server left out, for a
   * reader who has no access to that server. */
  backup?: { runId: string; evidence: BackupRunEvidence; source: 'execution' | 'report'; pathsHidden?: true } | null;
}

/** The run a job's state is about: a site's unresolved failure before a newer
 * run of another site. */
export const decidingRun = (summary: Pick<WorkflowSummary, 'latest' | 'unresolved'>): WorkflowRun | null =>
  summary.unresolved ?? summary.latest;

export type WorkflowState = WorkflowRun['state'] | 'paused' | 'unknown' | 'never';
export function workflowState(summary: WorkflowSummary, data: Pick<WorkflowsPayload, 'historyAvailable' | 'observationsFresh' | 'runtimeFresh' | 'runtime' | 'listedOnly'>): WorkflowState {
  if (!data.historyAvailable || !data.observationsFresh || !data.runtimeFresh) return 'unknown';
  if (summary.active) return 'running';
  const activeSchedule = data.runtime?.jobs.find((j) => j.id === summary.id);
  if (!activeSchedule) return 'unknown';
  if (!activeSchedule.enabled) return 'paused';
  if (data.listedOnly?.includes(summary.id)) return 'unknown';
  return decidingRun(summary)?.state ?? 'never';
}
/** The sites a job's state is about: those it is failing for, "Alpha, Beta and
 * 2 more", or the one whose run was cut off. Null where its runs name none, or
 * the job is well. */
export function failingSiteNames(summary: Pick<WorkflowSummary, 'failingSites' | 'latest' | 'unresolved'>): string | null {
  if (summary.failingSites?.length) return nameList(summary.failingSites);
  const run = decidingRun(summary);
  return run?.state === 'unknown' ? run.site ?? null : null;
}
export const WORKFLOW_STATE_LABEL: Record<WorkflowState, string> = {
  succeeded: 'Succeeded', failed: 'Failed', running: 'Running', skipped: 'Skipped',
  waiting: 'Awaiting approval', paused: 'Paused', unknown: 'Unknown', never: 'No runs',
};

const relativeTime = new Intl.RelativeTimeFormat('en', { numeric: 'always' });
export function workflowRunAge(startedAt: string, now: number): string {
  const elapsed = now - Date.parse(startedAt);
  if (!Number.isFinite(elapsed)) return 'Time unknown';
  if (elapsed < 60_000) return 'Just now';
  const unit = elapsed < 3_600_000 ? 'minute' : elapsed < 86_400_000 ? 'hour' : 'day';
  const divisor = unit === 'minute' ? 60_000 : unit === 'hour' ? 3_600_000 : 86_400_000;
  return relativeTime.format(-Math.floor(elapsed / divisor), unit);
}

export type WorkflowSurface = 'workflow' | 'system';
export function workflowBasePath(surface: WorkflowSurface): string { return surface === 'system' ? '/health/operations' : '/workflows'; }
