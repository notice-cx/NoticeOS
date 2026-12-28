import type { Row, WorkspaceStore } from '@noticeos/postgres';
import { MANUAL_RUN_DETAIL, type WorkflowRun, type WorkflowStepRun } from '@noticeos/contract';
import { WORKFLOW_DEFINITIONS } from '../../../scripts/workflow-definitions.mjs';
import { summarizeWorkflowHistory } from '../../../scripts/workflow-history-view.mjs';
import { isWorkflowStepDiagnostics } from '../../../scripts/workflow-diagnostics.mjs';
import { isWorkflowStepOutput } from '../../../scripts/workflow-output.mjs';
import { jobRunName, manualScheduledJob, scheduleFor, schedulesRefusal, type ScheduleStatus, type ScheduleOverrides } from '../../../scripts/scheduled-jobs.mjs';
import { assetDisplayName } from '@noticeos/contract/asset-name';
import { withoutBackupPaths } from '../../../packages/contract/src/backup-evidence.mjs';
import { JSON_HEADERS } from './http';
import { jobSubjects } from './job-subjects';

const HOUR = 3_600_000;
const id = (row: Row): string => `${String(row.lane)}@${String(row.occurrence)}/${String(row.attempt)}`;
function refused(): never { throw new Error('Hosted workflow evidence unavailable'); }
function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}
function status(value: unknown): ScheduleStatus & { overrides: ScheduleOverrides | null } {
  if (!object(value) || value.onlyListedJobs !== true || !Array.isArray(value.jobs) || value.jobs.length > 64
    || !Array.isArray(value.registeredJobs) || value.registeredJobs.length > 64
    || new Set(value.registeredJobs).size !== value.registeredJobs.length
    || value.registeredJobs.some(id => typeof id !== 'string' || !WORKFLOW_DEFINITIONS.some(definition => definition.id === id))
    || value.manualJobs !== undefined && (!Array.isArray(value.manualJobs)
      || value.manualJobs.some(id => !(value.registeredJobs as unknown[]).includes(id)))
    || typeof value.updatedAt !== 'string' || !Number.isFinite(Date.parse(value.updatedAt))
    || ![null, 'held', 'waiting'].includes(value.error as null | string)
    || schedulesRefusal(value.overrides ?? {})) refused();
  const seen = new Set<string>();
  const jobs: ScheduleStatus['jobs'] = [];
  for (const job of value.jobs) {
    if (!object(job) || typeof job.id !== 'string' || seen.has(job.id)
      || !value.registeredJobs.includes(job.id)
      || schedulesRefusal({ [job.id]: { enabled: job.enabled, cron: job.cron,
        ...(job.timezone === undefined ? {} : { timezone: job.timezone }) } })
      || (job.nextRun !== null && (typeof job.nextRun !== 'string' || !Number.isFinite(Date.parse(job.nextRun))))) refused();
    seen.add(job.id);
    jobs.push({ id: job.id, enabled: job.enabled as boolean, cron: job.cron as string,
      ...(typeof job.timezone === 'string' ? { timezone: job.timezone } : {}),
      nextRun: job.nextRun as string | null });
  }
  // Return the public schedule fields, never arbitrary stored status metadata.
  return { updatedAt: value.updatedAt, error: value.error as null | 'held' | 'waiting', jobs,
    hostLanes: false, onlyListedJobs: true, registeredJobs: [...value.registeredJobs] as string[],
    ...(value.manualJobs === undefined ? {} : { manualJobs: [...value.manualJobs as string[]] }),
    overrides: (value.overrides ?? null) as ScheduleOverrides | null };
}
const state = (row: Row, fresh: boolean): WorkflowRun['state'] => {
  if (row.state === 'running') return row.expired || !fresh ? 'unknown' : 'running';
  if (row.state === 'uncertain') return 'unknown';
  if (row.state === 'blocked' || row.skipped === true) return 'skipped';
  if (row.state === 'succeeded') return 'succeeded';
  return 'failed';
};
const subjectOf = (occurrence: unknown): string => /[0-9a-f]{64}$/.exec(String(occurrence))?.[0] ?? '';
function trace(row: Row, fresh: boolean, sites: ReadonlyMap<string, string>): WorkflowRun {
  const site = sites.get(subjectOf(row.occurrence));
  return { id: id(row), workflowId: String(row.lane), definitionVersion: null,
    startedAt: String(row.started_at), ...(row.finished_at ? { finishedAt: String(row.finished_at) } : {}),
    state: state(row, fresh), ...(site ? { site } : {}), trigger: String(row.occurrence).startsWith('manual/') ? { kind: 'manual' } : { kind: 'schedule', reference: String(row.occurrence) }, steps: null };
}
/** The sentences `stepResult` and the job runner write for a backup. */
const BACKUP_SUMMARIES = ['Completed without a reported error.', 'No work was performed on this pass.', 'The operation reported a failure.', 'This step failed.'];
/** Every member of the workspace can read a run, and no workspace role can open
 * the server's folders. A backup therefore leaves here without its paths, and
 * without its diagnostics or any other sentence, whose free text can repeat them. Its journal step has
 * the job's name, while the page draws the stage that a local backup records. */
function steps(value: unknown, attempt: number, backup: boolean): WorkflowStepRun[] {
  const parsed: unknown = JSON.parse(String(value));
  if (!object(parsed) || Object.keys(parsed).length > 16) refused();
  return Object.entries(parsed).flatMap(([key, step]) => {
    if (!object(step) || !['succeeded', 'skipped', 'failed'].includes(String(step.state))
      || typeof step.attempt !== 'number' || !Number.isInteger(step.attempt) || step.attempt < 1 || step.attempt > attempt
      || typeof step.startedAt !== 'string' || typeof step.finishedAt !== 'string'
      || !Number.isFinite(Date.parse(step.startedAt)) || !Number.isFinite(Date.parse(step.finishedAt))) return [];
    return [{ id: backup ? 'execute' : key, attempt: step.attempt, state: step.state as 'succeeded' | 'skipped' | 'failed', startedAt: step.startedAt,
      finishedAt: step.finishedAt, ...(typeof step.summary === 'string' && (!backup || BACKUP_SUMMARIES.includes(step.summary)) ? { summary: step.summary.slice(0, 500) } : {}),
      ...(isWorkflowStepOutput(step.output) ? { output: step.output.backup
        ? { ...step.output, backup: withoutBackupPaths(step.output.backup) } : step.output } : {}),
      ...(!backup && isWorkflowStepDiagnostics(step.diagnostics) ? { diagnostics: step.diagnostics } : {}) }];
  });
}

/** One value for the connections, settings and sites the clock plans jobs from,
 * so it plans again as soon as one changes instead of within the hour. */
async function planInputs(store: WorkspaceStore): Promise<string> {
  const [row] = await store.read(tx => tx.query<{ inputs: string }>(`SELECT md5(concat_ws('|',
    (SELECT string_agg(connection_id || ':' || secret_version, ',' ORDER BY connection_id, secret_version)
      FROM noticeos.connection_secrets WHERE workspace_id=$1::uuid),
    (SELECT string_agg(document_key || ':' || version, ',' ORDER BY document_key) FROM noticeos.config_documents WHERE workspace_id=$1::uuid),
    (SELECT string_agg(concat_ws(':', asset_id, status, domain), ',' ORDER BY asset_id) FROM noticeos.assets WHERE workspace_id=$1::uuid))) AS inputs`,
  [tx.workspaceId]));
  return row!.inputs;
}

/** Stored evidence only. The caller has already admitted workflows.read and
 * bound this store; no file, service secret or executable registry is read. */
export async function handleHostedWorkflowRead(request: Request, store: WorkspaceStore, now = Date.now(),
  localClock?: { fetch(request: Request): Promise<Response> }, backupWorkspace?: string): Promise<Response | null> {
  const url = new URL(request.url);
  if (!['/api/workflows', '/api/scheduled-jobs'].includes(url.pathname)) return null;
  const selected = url.searchParams.get('run') ?? undefined;
  if (request.method !== 'GET' || request.body !== null || url.hash
    || [...url.searchParams].some(([key]) => key !== 'run' || url.pathname !== '/api/workflows')
    || url.searchParams.getAll('run').length > 1 || (selected !== undefined && (!selected || selected.length > 240))) {
    return Response.json({ error: 'invalid_workflow_read' }, { status: 400, headers: JSON_HEADERS });
  }
  // The native customer clock answers from memory only when an authorized
  // reader asks. It writes no heartbeat to keep an idle database awake.
  let snapshot: ReturnType<typeof status> | null = null;
  if (localClock) {
    try {
      const clock = await localClock.fetch(new Request(`https://schedule.internal/${await store.workspaceId()}?inputs=${await planInputs(store)}`));
      if (clock.ok) snapshot = status(await clock.json());
    } catch { /* History stays available after the clock disappears. */ }
  }
  const payload = await store.read(async tx => {
    const observations = localClock ? [] : await tx.query(`SELECT observed_at,running,payload::text FROM noticeos.hosted_scheduler_status
      WHERE workspace_id=$1::uuid`, [tx.workspaceId]);
    const observed = observations[0];
    const runtime = snapshot ?? (observed ? status(JSON.parse(String(observed.payload))) : null);
    const age = observed ? now - Date.parse(String(observed.observed_at)) : NaN;
    const fresh = snapshot !== null || observed?.running === true && age >= 0 && age < 45_000;
    let overrides = runtime?.overrides ?? null;
    if (localClock) {
      const [settings] = await tx.query<{ schedules: string | null }>(`SELECT (body->'schedules')::text AS schedules
        FROM noticeos.config_documents WHERE workspace_id=$1::uuid AND document_key='constants'`, [tx.workspaceId]);
      const saved: unknown = settings?.schedules ? JSON.parse(settings.schedules) : null;
      overrides = saved && !schedulesRefusal(saved) ? saved as ScheduleOverrides : null;
    }
    // A previous start may have recorded server backups in a substitute workspace.
    // Exclude them before reading history, including a direct request for a run id.
    const showBackup = tx.workspaceId === backupWorkspace;
    const visible = showBackup ? WORKFLOW_DEFINITIONS : WORKFLOW_DEFINITIONS.filter(job => job.id !== 'backup');
    if (!showBackup && runtime) {
      runtime.jobs = runtime.jobs.filter(job => job.id !== 'backup');
      runtime.registeredJobs = runtime.registeredJobs?.filter(job => job !== 'backup');
      if (runtime.manualJobs) runtime.manualJobs = runtime.manualJobs.filter(job => job !== 'backup');
    }
    // A server without a backup worker plans no backup. The workspace that had
    // them still gets the alert about a missed one, so the schedule stays listed
    // and its owner can pause it.
    let listedOnly: string[] | undefined;
    if (showBackup && runtime?.error === null && !runtime.registeredJobs?.includes('backup')
      && (await tx.query(`SELECT 1 FROM noticeos.job_runs WHERE workspace_id=$1::uuid AND job='backup' LIMIT 1`, [tx.workspaceId])).length) {
      runtime.registeredJobs = [...runtime.registeredJobs ?? [], 'backup'];
      runtime.jobs = [...runtime.jobs, { id: 'backup', ...scheduleFor(manualScheduledJob('backup')!, overrides ?? {}), nextRun: null }];
      listedOnly = ['backup'];
    }
    // Keep the workspace's saved settings intact. The editor compares the whole
    // schedules object on save, even for jobs this server no longer runs.
    const summary = { overrides, runtime, runtimeFresh: fresh, ...(listedOnly ? { listedOnly } : {}) };
    if (url.pathname === '/api/scheduled-jobs') return summary;
    // A manual collection can exist before any scheduler is configured. Keep
    // that recorded work visible without inventing timer registration/health.
    const bounds = [new Date(now - 30 * 24 * HOUR).toISOString(), new Date(now).toISOString()];
    const manual = await tx.query(`WITH ranked AS (
      SELECT job_run_id,job,started_at,finished_at,outcome,row_number() OVER(PARTITION BY job ORDER BY started_at DESC,job_run_id DESC) AS position
      FROM noticeos.job_runs WHERE workspace_id=$1::uuid AND detail=$2 AND job=ANY($3::text[])
        AND started_at>=$4::timestamptz AND started_at<=$5::timestamptz AND finished_at>=started_at)
      SELECT job_run_id::text,job,started_at,finished_at,outcome FROM ranked WHERE position<=30 OR ($6::text IS NOT NULL AND job_run_id::text=$6) ORDER BY started_at DESC,job_run_id DESC`,
    [tx.workspaceId, MANUAL_RUN_DETAIL, visible.map(jobRunName), ...bounds, selected?.split('@manual/')[1] ?? null]);
    const lanes = visible.map(definition => definition.id);
    // Bound rich detail separately from complete hourly counts. No arbitrary
    // job payload or all-history JSON is transferred to the Worker/browser.
    const rows = await tx.query(`WITH ranked AS (
      SELECT a.*,row_number() OVER(PARTITION BY lane ORDER BY started_at DESC,attempt DESC) AS position
      FROM noticeos.hosted_job_attempts a
      WHERE workspace_id=$1::uuid AND lane=ANY($2::text[]) AND started_at>=$3::timestamptz AND started_at<=$4::timestamptz)
      SELECT a.lane,a.occurrence,a.attempt,a.state,a.started_at,a.finished_at,
        j.lease_expires_at<=clock_timestamp() AS expired,
        a.state='succeeded' AND j.steps<>'{}'::jsonb AND NOT EXISTS
          (SELECT 1 FROM jsonb_each(j.steps) s WHERE s.value->>'state'<>'skipped') AS skipped
      FROM ranked a JOIN noticeos.hosted_job_occurrences j USING(workspace_id,lane,occurrence)
      WHERE a.position<=30 OR ($5::text IS NOT NULL AND a.lane || '@' || a.occurrence || '/' || a.attempt::text=$5) ORDER BY a.started_at DESC,a.attempt DESC`,
    [tx.workspaceId, lanes, ...bounds, selected ?? null]);
    // A job here runs once per site, so its newest run speaks for one site only.
    // Each site's (and each archive report's) own newest run that did
    // something, for the ones the job still covers: those in its last two
    // scheduled rounds or run by hand since, or all before its first round.
    // A run that was cut off settles nothing: a failure before it stays open.
    const failing = await tx.query(`WITH runs AS (
      SELECT a.lane AS job,a.occurrence,a.attempt,a.state,a.started_at,a.finished_at,
        coalesce(substring(a.occurrence FROM '[0-9a-f]{64}$'),'') AS subject,
        CASE WHEN a.occurrence LIKE 'manual/%' THEN NULL ELSE split_part(a.occurrence,'/',1) END AS round
      FROM noticeos.hosted_job_attempts a
      WHERE a.workspace_id=$1::uuid AND a.lane=ANY($2::text[]) AND a.started_at>=$3::timestamptz AND a.started_at<=$4::timestamptz),
      rounds AS (SELECT job,subject,round,dense_rank() OVER(PARTITION BY job ORDER BY round DESC) AS age FROM runs WHERE round IS NOT NULL),
      since AS (SELECT job,min(CASE WHEN round ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$' THEN round::timestamptz END) AS at
        FROM rounds WHERE age<=2 GROUP BY job),
      covered AS (SELECT job,subject FROM rounds WHERE age<=2
        UNION SELECT r.job,r.subject FROM runs r LEFT JOIN since s USING(job)
          WHERE r.round IS NULL AND (s.at IS NULL OR r.started_at>=s.at)),
      shared AS (SELECT job FROM covered GROUP BY job HAVING count(*)>1),
      ended AS (SELECT r.* FROM runs r
        JOIN noticeos.hosted_job_occurrences j ON j.workspace_id=$1::uuid AND j.lane=r.job AND j.occurrence=r.occurrence
        WHERE (r.subject<>'' OR r.job IN (SELECT job FROM shared)) AND r.state NOT IN ('running','blocked')
          AND NOT (r.state='succeeded' AND j.steps<>'{}'::jsonb AND NOT EXISTS
            (SELECT 1 FROM jsonb_each(j.steps) s WHERE s.value->>'state'<>'skipped'))),
      newest AS (SELECT DISTINCT ON (job,subject) * FROM ended ORDER BY job,subject,started_at DESC,attempt DESC),
      settled AS (SELECT DISTINCT ON (job,subject) * FROM ended WHERE state<>'uncertain' ORDER BY job,subject,started_at DESC,attempt DESC),
      unsolved AS (SELECT * FROM settled WHERE state<>'succeeded' UNION ALL SELECT * FROM newest WHERE state='uncertain')
      SELECT n.* FROM unsolved n JOIN covered USING(job,subject) ORDER BY n.started_at DESC,n.job,n.subject`,
    [tx.workspaceId, lanes, ...bounds]);
    const sites = new Map<string, string>();
    if ([...rows, ...failing].some(row => subjectOf(row.occurrence))) {
      const assets = await tx.query<{ id: string; name: string }>(`SELECT asset_id AS id,display_name AS name FROM noticeos.assets
        WHERE workspace_id=$1::uuid AND NOT is_os AND status<>'retired'`, [tx.workspaceId]);
      const names = new Map(assets.map(asset => [asset.id, assetDisplayName(false, asset.name)]));
      for (const [hash, subject] of jobSubjects([...names.keys()])) sites.set(hash, names.get(subject.asset)!);
    }
    const definitions = visible.filter(definition => runtime?.registeredJobs?.includes(definition.id)
      || rows.some(row => row.lane === definition.id) || manual.some(row => row.job === jobRunName(definition)));
    const manualRuns: WorkflowRun[] = manual.map(row => {
      const workflowId = definitions.find(definition => jobRunName(definition) === row.job)!.id;
      return { id: `${workflowId}@manual/${String(row.job_run_id)}`, workflowId, definitionVersion: null,
        startedAt: String(row.started_at), finishedAt: String(row.finished_at),
        state: row.outcome === 'ran' ? 'succeeded' : row.outcome === 'failed' ? 'failed' : 'skipped',
        trigger: { kind: 'manual' }, steps: null };
    });
    const all = [...rows.map(row => trace(row, fresh, sites)), ...manualRuns];
    const finished = all.filter(run => run.state !== 'running');
    const active = all.filter(run => run.state === 'running');
    const view = summarizeWorkflowHistory(finished, active, now, selected, definitions);
    for (const workflow of view.workflows) {
      // An archived site's last failure can never be followed by a success.
      const own = failing.filter(row => row.job === workflow.id && (!subjectOf(row.occurrence) || sites.has(subjectOf(row.occurrence))))
        .map(row => trace({ ...row, lane: row.job! }, fresh, sites));
      const failed = own.filter(run => run.state === 'failed');
      const worst = failed[0] ?? own[0];
      if (worst && workflow.latest?.state !== 'failed' && worst.id !== workflow.latest?.id) workflow.unresolved = worst;
      const named = [...new Set([...failed, ...(workflow.latest?.state === 'failed' ? [workflow.latest] : [])].flatMap(run => run.site ?? []))].sort((a, b) => a.localeCompare(b));
      if (named.length) workflow.failingSites = named;
    }
    const row = selected ? rows.find(candidate => id(candidate) === selected) : undefined;
    if (row && view.selectedRun) {
      // Earlier attempts do not inherit checkpoints subsequently committed by
      // a retry. Only the journal's current attempt has a rich step snapshot.
      const detail = await tx.query(`SELECT steps::text FROM noticeos.hosted_job_occurrences
        WHERE workspace_id=$1::uuid AND lane=$2 AND occurrence=$3 AND attempt=$4`,
      [tx.workspaceId, String(row.lane), String(row.occurrence), Number(row.attempt)]);
      if (detail[0]) view.selectedRun.steps = steps(detail[0].steps, Number(row.attempt), row.lane === 'backup');
    }
    const evidence = row?.lane === 'backup' && row.finished_at
      ? view.selectedRun?.steps?.find(step => step.output?.backup)?.output?.backup : undefined;
    const historyFrom = new Date(now - 30 * 24 * HOUR).toISOString();
    const buckets = await tx.query(`SELECT a.lane,
      min(a.started_at) AS first_run_at,
      count(*) FILTER(WHERE a.state IN ('running','uncertain'))::int AS unknown,
      coalesce(max(a.lane || '@' || a.occurrence || '/' || a.attempt::text) FILTER(WHERE a.state IN ('retryable','exhausted')),
        max(a.lane || '@' || a.occurrence || '/' || a.attempt::text)) AS run_id,(date_trunc('hour',a.started_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS hour,
      count(*) FILTER(WHERE a.state='succeeded' AND NOT
        (j.steps<>'{}'::jsonb AND NOT EXISTS(SELECT 1 FROM jsonb_each(j.steps) s WHERE s.value->>'state'<>'skipped')))::int AS succeeded,
      count(*) FILTER(WHERE a.state IN ('retryable','exhausted'))::int AS failed,
      count(*) FILTER(WHERE a.state='blocked' OR (a.state='succeeded' AND j.steps<>'{}'::jsonb
        AND NOT EXISTS(SELECT 1 FROM jsonb_each(j.steps) s WHERE s.value->>'state'<>'skipped')))::int AS skipped
      FROM noticeos.hosted_job_attempts a JOIN noticeos.hosted_job_occurrences j USING(workspace_id,lane,occurrence)
      WHERE a.workspace_id=$1::uuid AND a.lane=ANY($2::text[]) AND a.started_at>=$3::timestamptz
        AND a.started_at<=$4::timestamptz GROUP BY a.lane,(date_trunc('hour',a.started_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')`,
    [tx.workspaceId, lanes, historyFrom, new Date(now).toISOString()]);
    const manualBuckets = await tx.query(`SELECT job,
      min(started_at) AS first_run_at,
      coalesce(max(job_run_id::text) FILTER(WHERE outcome='failed'),max(job_run_id::text)) AS run_id,(date_trunc('hour',started_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS hour,
      count(*) FILTER(WHERE outcome='ran')::int AS succeeded,
      count(*) FILTER(WHERE outcome='failed')::int AS failed,
      count(*) FILTER(WHERE outcome='skipped')::int AS skipped
      FROM noticeos.job_runs WHERE workspace_id=$1::uuid AND detail=$2 AND job=ANY($3::text[])
        AND started_at>=$4::timestamptz AND started_at<=$5::timestamptz AND finished_at>=started_at
      GROUP BY job,(date_trunc('hour',started_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')`,
    [tx.workspaceId, MANUAL_RUN_DETAIL, definitions.map(jobRunName), historyFrom, new Date(now).toISOString()]);
    for (const workflow of view.workflows) {
      const daily = workflow.dailyHistory!;
      // Rich detail cannot establish the first execution or an older failure.
      daily.firstRunAt = null;
      for (const bucket of daily.buckets) Object.assign(bucket, { succeeded: 0, failed: 0, skipped: 0, unknown: 0, runId: null });
      const job = jobRunName(definitions.find(definition => definition.id === workflow.id)!);
      const aggregates: Row[] = [
        ...buckets.filter(row => row.lane === workflow.id),
        ...manualBuckets.filter(row => row.job === job).map(row => ({ ...row, run_id: `${workflow.id}@manual/${String(row.run_id)}` })),
      ];
      for (const full of aggregates) {
        const first = String(full.first_run_at);
        if (daily.firstRunAt === null || Date.parse(first) < Date.parse(daily.firstRunAt)) daily.firstRunAt = first;
        const dayAt = new Date(String(full.hour)).toISOString().slice(0, 10);
        const bucket = daily.buckets.find(bucket => bucket.at.startsWith(dayAt));
        if (!bucket) continue;
        if (bucket.runId === null || Number(full.failed) > 0 && bucket.failed === 0) bucket.runId = String(full.run_id);
        for (const outcome of ['succeeded', 'failed', 'skipped', 'unknown'] as const) bucket[outcome] += Number(full[outcome] ?? 0);
      }
      for (const bucket of workflow.history) {
        const own = aggregates.filter(row => Date.parse(String(row.hour)) === Date.parse(bucket.at));
        bucket.succeeded = own.reduce((sum, row) => sum + Number(row.succeeded), 0);
        bucket.failed = own.reduce((sum, row) => sum + Number(row.failed), 0);
        bucket.skipped = own.reduce((sum, row) => sum + Number(row.skipped), 0);
        bucket.runId = String(own.find(row => Number(row.failed) > 0)?.run_id ?? own[0]?.run_id ?? '') || null;
      }
    }
    return { ...summary, ...view, ...(evidence ? { backup: { runId: selected!, evidence, source: 'execution', pathsHidden: true } } : {}),
      historyAvailable: true, observationsFresh: fresh, generatedAt: new Date(now).toISOString() };
  });
  return Response.json(payload, { headers: JSON_HEADERS });
}
