/** Pure execution-history projection, shared by standalone files and hosted rows. */
import type { WorkflowRun } from '../packages/contract/src/workflows.js';
import { backupFailureLabel, readBackupFailureDetail } from '../packages/contract/src/backup-evidence.mjs';
import { PORTFOLIO_BRIEF_FAILURES } from './portfolio-brief-failure.mjs';
import { boundWorkflowRunDiagnostics, isWorkflowStepDiagnostics } from './workflow-diagnostics.mjs';
import { isWorkflowStepOutput } from './workflow-output.mjs';
import { jobRunName } from './scheduled-jobs.mjs';
import { WORKFLOW_DEFINITIONS, type WorkflowDefinition } from './workflow-definitions.mjs';

const STANDALONE_WORKFLOWS = WORKFLOW_DEFINITIONS.filter(workflow => !workflow.customerOnly);
export interface WorkflowBucket {
  at: string; succeeded: number; failed: number; skipped: number; runId: string | null;
}
export interface WorkflowDailyHistory {
  timeZone: 'UTC'; from: string; through: string; firstRunAt: string | null;
  buckets: (WorkflowBucket & { unknown: number })[];
}
export interface WorkflowSummary {
  id: string; latest: WorkflowRun | null; active: WorkflowRun | null;
  /** Sites whose own newest run failed, where a job runs once per site. */
  failingSites?: string[];
  /** An older run that still decides the job's state: another site's newest
   * run, which failed or was cut off. */
  unresolved?: WorkflowRun;
  history: WorkflowBucket[]; runs: WorkflowRun[];
  dailyHistory?: WorkflowDailyHistory;
}
const HOUR = 3_600_000;
export const WORKFLOW_RECENT_RUN_LIMIT = 30;
const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object');

function validTrace(value: unknown, definitions: readonly WorkflowDefinition[]): value is WorkflowRun {
  if (!isObject(value) || typeof value.id !== 'string' || typeof value.workflowId !== 'string' ||
      !definitions.some((w) => w.id === value.workflowId) ||
      typeof value.startedAt !== 'string' || !Number.isFinite(Date.parse(value.startedAt)) ||
      (value.finishedAt !== undefined && (typeof value.finishedAt !== 'string' || !Number.isFinite(Date.parse(value.finishedAt)))) ||
      (value.definitionVersion !== null && (!Number.isInteger(value.definitionVersion) || Number(value.definitionVersion) < 1)) ||
      !['running', 'succeeded', 'failed', 'skipped', 'unknown'].includes(String(value.state)) || !Array.isArray(value.steps)) return false;
  return value.steps.length <= 100 && value.steps.every((step: unknown) => isObject(step) &&
    typeof step.id === 'string' && Number.isInteger(step.attempt) && Number(step.attempt) > 0 && typeof step.startedAt === 'string' && Number.isFinite(Date.parse(step.startedAt)) &&
    (step.summary === undefined || typeof step.summary === 'string') &&
    ['running', 'succeeded', 'failed', 'skipped', 'waiting'].includes(String(step.state)) &&
    (step.finishedAt === undefined || (typeof step.finishedAt === 'string' && Number.isFinite(Date.parse(step.finishedAt)))));
}

function readTrigger(value: unknown): WorkflowRun['trigger'] {
  if (!isObject(value) || !['schedule', 'event', 'recovery', 'manual'].includes(String(value.kind))) return undefined;
  return { kind: value.kind as NonNullable<WorkflowRun['trigger']>['kind'] };
}

function projectTrace(value: unknown, definitions: readonly WorkflowDefinition[]): WorkflowRun[] {
  if (!validTrace(value, definitions)) return [];
  return [{ id: value.id, workflowId: value.workflowId, definitionVersion: value.definitionVersion, startedAt: value.startedAt,
    ...(value.finishedAt ? { finishedAt: value.finishedAt } : {}), state: value.state,
    ...(readTrigger(value.trigger) ? { trigger: readTrigger(value.trigger) } : {}),
    steps: value.steps!.map((step) => ({ id: step.id, attempt: step.attempt, startedAt: step.startedAt, state: step.state,
      ...(step.finishedAt ? { finishedAt: step.finishedAt } : {}), ...(step.summary ? { summary: step.summary.slice(0, 500) } : {}),
      ...(isWorkflowStepOutput(step.output) ? { output: step.output } : {}),
      ...(isWorkflowStepDiagnostics(step.diagnostics) ? { diagnostics: step.diagnostics } : {}),
    })),
  }];
}

const traceCache = new WeakMap<object, { fingerprint: string; definitions: string; result: WorkflowRun[] }>();
function freezeProjection<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) freezeProjection(item);
    Object.freeze(value);
  }
  return value;
}
function readTrace(value: unknown, definitions: readonly WorkflowDefinition[]): WorkflowRun[] {
  if (!value || typeof value !== 'object') return [];
  let fingerprint: string;
  try { fingerprint = JSON.stringify(value); } catch { return []; }
  const definitionIds = definitions.map(definition => definition.id).join('|');
  const cached = traceCache.get(value);
  if (cached?.fingerprint === fingerprint && cached.definitions === definitionIds) return cached.result;
  const result = JSON.parse(JSON.stringify(projectTrace(value, definitions))) as WorkflowRun[];
  for (const run of result) if (run.steps) boundWorkflowRunDiagnostics(run.steps);
  freezeProjection(result);
  traceCache.set(value, { fingerprint, definitions: definitionIds, result });
  return result;
}

/**
 * A manual firing as the run history reads it: a job
 * step a person ran now from the connect panel, recorded by the ingest in
 * `job_runs` (`GET /api/job-runs?trigger=manual`) because the runner that
 * writes the file below never saw it. Shaped as a file record, marked manual.
 */
export function manualRecords(runs: unknown): unknown[] {
  if (!Array.isArray(runs)) return [];
  return runs.flatMap((run) => {
    if (!isObject(run) || typeof run.job !== 'string' || typeof run.startedAt !== 'string' || typeof run.finishedAt !== 'string') return [];
    const at = Date.parse(run.startedAt);
    const ms = Date.parse(run.finishedAt) - at;
    if (!Number.isFinite(at) || !Number.isFinite(ms) || ms < 0) return [];
    return [{ job: run.job, at: new Date(at).toISOString(), ms, outcome: run.outcome, trigger: 'manual' }];
  });
}

// Only exact fixed briefing diagnostics survive coarse reconstruction; arbitrary
// detail can contain subprocess/provider output and never enters this projection.
export function buildWorkflowHistory(records: unknown[], traces: unknown[], active: unknown[], now: number, selectedId?: string, definitions: readonly WorkflowDefinition[] = STANDALONE_WORKFLOWS) {
  const byTrace = new Map(traces.flatMap(value => readTrace(value, definitions)).map((r) => [r.id, r]));
  const names = new Map(definitions.map((w) => [jobRunName(w), w.id]));
  const seenRuns = new Set<string>();
  const runs: WorkflowRun[] = records.flatMap((record) => {
    if (!isObject(record) || typeof record.job !== 'string' || typeof record.at !== 'string' ||
      !['ran', 'failed', 'skipped'].includes(String(record.outcome)) || typeof record.ms !== 'number' || !Number.isFinite(record.ms) || record.ms < 0) return [];
    const workflowId = names.get(record.job);
    const at = Date.parse(record.at);
    if (!workflowId || !Number.isFinite(at) || at > now || at < now - 30 * 24 * HOUR) return [];
    const id = `${workflowId}@${record.trigger === 'manual' ? 'manual/' : ''}${new Date(at).toISOString()}`;
    if (seenRuns.has(id)) return [];
    seenRuns.add(id);
    const trace = byTrace.get(id);
    const failed = record.outcome === 'failed' || record.workflowState === 'failed';
    const failure = workflowId === 'portfolio-brief' && !trace?.steps?.length && failed
      ? Object.values(PORTFOLIO_BRIEF_FAILURES).find(failure => failure.summary === record.detail) : undefined;
    const backupFailure = workflowId === 'backup' && failed ? readBackupFailureDetail(record.detail) : null;
    return [{ id, workflowId, definitionVersion: trace?.definitionVersion ?? null, startedAt: new Date(at).toISOString(),
      finishedAt: new Date(at + record.ms).toISOString(), state: record.outcome === 'failed' || record.workflowState === 'failed' || trace?.state === 'failed' ? 'failed' : record.outcome === 'skipped' || record.workflowState === 'skipped' || trace?.state === 'skipped' ? 'skipped' : 'succeeded',
      ...(record.trigger === 'manual' ? { trigger: { kind: 'manual' as const } } : trace?.trigger ? { trigger: trace.trigger } : {}),
      ...(failure ? { failure: { summary: failure.summary, action: failure.action } }
        : backupFailure ? { failure: { summary: backupFailureLabel(backupFailure) } } : {}),
      steps: trace?.steps ?? null } satisfies WorkflowRun];
  });
  const recordedIds = new Set(runs.map((run) => run.id));
  // A failed ledger write can itself be observed. Keep that trace visible even
  // when the coarse append is absent; never fall back to an earlier green run.
  for (const trace of byTrace.values()) {
    const at = Date.parse(trace.startedAt);
    if (!recordedIds.has(trace.id) && trace.finishedAt && trace.state !== 'running' && at <= now && at >= now - 30 * 24 * HOUR) runs.push(trace);
  }
  return summarizeWorkflowHistory(runs, active.flatMap(value => readTrace(value, definitions)), now, selectedId, definitions);
}

/** UTC calendar counts stay complete independently of the rich-detail cap.
 * The first bucket may be partial; explicit coverage prevents treating it as
 * a complete day. Unknown outcomes never turn into successful empty days. */
export function workflowDailyHistory(records: readonly WorkflowRun[], now: number): WorkflowDailyHistory {
  const day = 24 * HOUR;
  const from = now - 30 * day;
  const firstDay = Math.floor(from / day) * day;
  const buckets = Array.from({ length: 31 }, (_, index) => ({
    at: new Date(firstDay + index * day).toISOString(), succeeded: 0, failed: 0, skipped: 0, unknown: 0, runId: null as string | null,
  }));
  let firstRunAt: string | null = null;
  for (const run of [...records].sort((a, b) => b.startedAt.localeCompare(a.startedAt))) {
    const at = Date.parse(run.startedAt);
    if (!Number.isFinite(at) || at < from || at > now) continue;
    if (firstRunAt === null || run.startedAt < firstRunAt) firstRunAt = run.startedAt;
    const bucket = buckets[Math.floor((at - firstDay) / day)]!;
    const outcome = run.state === 'succeeded' || run.state === 'failed' || run.state === 'skipped' ? run.state : 'unknown';
    bucket[outcome]++;
    if (bucket.runId === null || outcome === 'failed' && bucket.failed === 1) bucket.runId = run.id;
  }
  return { timeZone: 'UTC', from: new Date(from).toISOString(), through: new Date(now).toISOString(), firstRunAt, buckets };
}

/** Callers validate their source and can replace bucket counts with complete
 * database aggregates when the retained detail page is deliberately bounded. */
export function summarizeWorkflowHistory(records: readonly WorkflowRun[], active: readonly WorkflowRun[],
  now: number, selectedId?: string, definitions: readonly WorkflowDefinition[] = STANDALONE_WORKFLOWS) {
  const runs = [...records].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const completedIds = new Set(runs.map((run) => run.id));
  const activeRuns = active.filter((run) => run.state === 'running' && !run.finishedAt && !completedIds.has(run.id) && Date.parse(run.startedAt) <= now);
  const firstHour = Math.floor(now / HOUR) * HOUR - 23 * HOUR;
  const workflows: WorkflowSummary[] = definitions.map((workflow) => {
    const own = runs.filter((run) => run.workflowId === workflow.id);
    const history: WorkflowBucket[] = Array.from({ length: 24 }, (_, i) => ({ at: new Date(firstHour + i * HOUR).toISOString(), succeeded: 0, failed: 0, skipped: 0, runId: null }));
    for (const run of own) {
      const bucket = history[Math.floor((Date.parse(run.startedAt) - firstHour) / HOUR)];
      if (!bucket || (run.state !== 'succeeded' && run.state !== 'failed' && run.state !== 'skipped')) continue;
      bucket[run.state]++;
      if (!bucket.runId || run.state === 'failed') bucket.runId = run.id;
    }
    return { id: workflow.id, latest: own[0] ?? null, active: activeRuns.find((r) => r.workflowId === workflow.id) ?? null,
      history, dailyHistory: workflowDailyHistory([...own, ...activeRuns.filter(run => run.workflowId === workflow.id)], now), runs: own.slice(0, WORKFLOW_RECENT_RUN_LIMIT).map((run) => ({ ...run, steps: null })) };
  });
  return { workflows, selectedRun: selectedId ? runs.find((r) => r.id === selectedId) ?? activeRuns.find((r) => r.id === selectedId) ?? null : null };
}
