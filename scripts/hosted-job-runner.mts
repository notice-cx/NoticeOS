import { createHash, randomUUID } from 'node:crypto';
import type { Transaction, WorkspaceStore } from '../packages/postgres/src/store.mjs';
import type { WorkspaceServiceGrant } from '../packages/postgres/src/service-grant.mjs';
import { createWorkspaceAdmission, type WorkspaceAction, type WorkspaceContext, type WorkspaceAdmission } from './workspace-admission.mjs';
import { boundWorkflowRunDiagnostics, captureWorkflowDiagnostic } from './workflow-diagnostics.mjs';
import { captureWorkflowOutput } from './workflow-output.mjs';
import { stepResult } from './workflow-trace.mjs';
import type { WorkflowStepDiagnostics, WorkflowStepOutput } from '../packages/contract/src/workflows.js';
import { ALL_SCHEDULED_JOBS, jobRunName } from './scheduled-jobs.mjs';
import { hostedJobDefinitionHash } from './hosted-job-definition.mjs';

/** The registry is executable deployment code, never a request or saved config.
 * Inputs are validated by that code; redacted bounded diagnostics accompany
 * their digest. Retrying requires supplying the identical validated input again. */
export type JobInput = null | boolean | number | string | readonly JobInput[] | { readonly [key: string]: JobInput };
interface StepCall {
  readonly context: WorkspaceContext;
  readonly occurrence: string;
  readonly input: JobInput;
  /** Adapters must honor cancellation and await their owned resource cleanup. */
  readonly signal: AbortSignal;
}
export type HostedJobStep = {
  readonly key: string;
  readonly action: WorkspaceAction;
} & (
  | { readonly kind: 'database'; readonly run: (call: StepCall, tx: Transaction) => Promise<unknown> }
  | { readonly kind: 'effect'; readonly run: (call: StepCall) => Promise<unknown>;
      /** This adapter's structured failure reports completed observation work. */
      readonly terminalReportedFailure?: true;
      /** A bounded, secret-free reason for the job record, read after this step fails. */
      readonly failureDetail?: () => string | null }
);
/** Projectors select fields safe for operator history; omit credentials and raw provider bodies. */
export interface HostedDiagnosticPolicy {
  readonly input: (input: JobInput) => unknown;
  readonly output: (value: unknown) => unknown;
  readonly error: (error: unknown) => unknown;
}
export interface HostedJobDefinition {
  readonly key: string;
  /** Change when the implementation or its interpretation of input changes. */
  readonly version: string;
  readonly parseInput: (input: unknown) => JobInput;
  readonly diagnostics: HostedDiagnosticPolicy | false;
  readonly steps: readonly HostedJobStep[];
}
type State = 'running' | 'retryable' | 'succeeded' | 'uncertain' | 'blocked' | 'exhausted';
interface Evidence {
  readonly state: 'succeeded' | 'skipped' | 'failed';
  readonly summary: string;
  readonly attempt?: number;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly output?: WorkflowStepOutput;
  readonly diagnostics?: WorkflowStepDiagnostics;
}
export interface HostedJobReceipt {
  readonly state: State | 'busy';
  readonly attempt: number;
  readonly steps: Readonly<Record<string, Evidence>>;
}
export interface HostedJobRunner {
  run(lane: string, occurrence: string, input: unknown): Promise<HostedJobReceipt>;
  close(): Promise<void>;
}
/** Why a clean-up failed, in a fixed word: its error may quote rows, so it is never passed on. */
export type HostedJobTrimFailure = 'timeout' | 'locked' | 'refused' | 'not-migrated' | 'failed';
const TRIM_FAILURES: Readonly<Record<string, HostedJobTrimFailure>> = {
  '57014': 'timeout', '55P03': 'locked', '23514': 'refused', '42883': 'not-migrated', '42P01': 'not-migrated',
};
function trimFailure(error: unknown): HostedJobTrimFailure {
  for (let item = error, depth = 0; item && typeof item === 'object' && depth < 4; item = (item as { cause?: unknown }).cause, depth++) {
    const code = (item as { code?: unknown }).code;
    if (typeof code === 'string' && Object.hasOwn(TRIM_FAILURES, code)) return TRIM_FAILURES[code]!;
  }
  return 'failed';
}
export class HostedJobRefused extends Error {
  override name = 'HostedJobRefused';
  constructor() { super('Hosted job refused.'); }
}
function refuse(): never { throw new HostedJobRefused(); }
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value);
const key = (value: unknown): value is string => typeof value === 'string' && /^[a-z][a-z0-9._-]{0,63}$/u.test(value);
const occurrenceKey = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u.test(value);
const digest = (value: string): string => createHash('sha256').update(value).digest('hex');
const ATTEMPTS = 5;
const EFFECT_MS = 30_000;
const LEASE_SECONDS = 120;
/** Runs and feed rows one clean-up removes; a backlog clears over later runs. */
const TRIM_RUNS = 100;
const TRIM_FEED_ROWS = 200;

/** Canonical JSON without toJSON/getters/prototypes, depth or allocation bombs. */
function inputCopy(value: unknown): { input: JobInput; hash: string } {
  let entries = 0, bytes = 0;
  const visit = (item: unknown, depth: number): JobInput => {
    if (++entries > 2048 || depth > 12) refuse();
    if (item === null || typeof item === 'boolean') return item;
    if (typeof item === 'number' && Number.isFinite(item)) return Object.is(item, -0) ? 0 : item;
    if (typeof item === 'string') {
      bytes += Buffer.byteLength(item); if (bytes > 16_384) refuse(); return item;
    }
    if (!item || typeof item !== 'object') refuse();
    const array = Array.isArray(item);
    if (!array && ![Object.prototype, null].includes(Object.getPrototypeOf(item) as object | null)) refuse();
    const keys = Reflect.ownKeys(item);
    if (keys.length > 2049) refuse();
    if (array) {
      const values: JobInput[] = [];
      for (let i = 0; i < item.length; i++) {
        const property = Object.getOwnPropertyDescriptor(item, String(i));
        if (!property || !('value' in property)) refuse();
        values.push(visit(property.value, depth + 1));
      }
      if (keys.some(name => name !== 'length' && (typeof name !== 'string' || !/^(0|[1-9][0-9]*)$/u.test(name)))) refuse();
      return Object.freeze(values);
    }
    const result: Record<string, JobInput> = Object.create(null) as Record<string, JobInput>;
    for (const name of keys.sort((a, b) => String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0)) {
      if (typeof name !== 'string') refuse();
      bytes += Buffer.byteLength(name); if (bytes > 16_384) refuse();
      const property = Object.getOwnPropertyDescriptor(item, name);
      if (!property || !('value' in property)) refuse();
      result[name] = visit(property.value, depth + 1);
    }
    return Object.freeze(result);
  };
  const input = visit(value, 0), encoded = JSON.stringify(input);
  if (Buffer.byteLength(encoded) > 16_384) refuse();
  return { input, hash: digest(encoded) };
}

interface Stored {
  state: State; attempt: number; lease_id: string; expired: boolean;
  definition_hash: string; input_hash: string; service_id: string;
  effect_step: string | null; steps: Record<string, Evidence>;
}
const SELECT = `SELECT state,attempt,lease_id::text,
  lease_expires_at<=clock_timestamp() AS expired,definition_hash,input_hash,service_id::text,
  effect_step,steps::text FROM noticeos.hosted_job_occurrences
  WHERE workspace_id=$1::uuid AND lane=$2 AND occurrence=$3 FOR UPDATE NOWAIT`;
async function locked(tx: Transaction, lane: string, occurrence: string): Promise<Stored | null> {
  const rows = await tx.query(SELECT, [tx.workspaceId, lane, occurrence]);
  if (rows.length === 0) return null;
  const row = rows[0]!;
  return { ...row, attempt: Number(row.attempt), steps: JSON.parse(String(row.steps)) as Record<string, Evidence> } as unknown as Stored;
}
function receipt(row: Stored, state: HostedJobReceipt['state'] = row.state): HostedJobReceipt {
  return Object.freeze({ state, attempt: row.attempt, steps: Object.freeze(structuredClone(row.steps)) });
}
function diagnostics(policy: HostedDiagnosticPolicy | false, input: JobInput, value: unknown, hasValue: boolean, error?: unknown): WorkflowStepDiagnostics | undefined {
  if (policy === false) return undefined;
  const result: WorkflowStepDiagnostics = {};
  for (const [key, project, source] of [['input', policy.input, input], ...(hasValue ? [['output', policy.output, value]] : []),
    ...(error !== undefined ? [['error', policy.error, error]] : [])] as const) {
    try {
      const projected = (project as (value: unknown) => unknown)(source);
      if (projected !== undefined) result[key as keyof WorkflowStepDiagnostics] = captureWorkflowDiagnostic(projected, { maxBytes: 8192 });
    } catch { /* deployment projections fail closed without affecting the job */ }
  }
  return Object.keys(result).length ? result : undefined;
}
function boundEvidence(steps: Record<string, Evidence>): void {
  boundWorkflowRunDiagnostics(Object.values(steps));
}
function observed(value: unknown, startedAt: string, input: JobInput, policy: HostedDiagnosticPolicy | false): Evidence {
  const result = stepResult(value);
  if (!['succeeded', 'skipped'].includes(result.state) || typeof result.summary !== 'string') refuse();
  const output = captureWorkflowOutput(value);
  const evidence: Evidence = { state: result.state === 'skipped' ? 'skipped' : 'succeeded', summary: result.summary,
    startedAt, finishedAt: new Date().toISOString(), ...(output ? { output } : {}) };
  if (Buffer.byteLength(JSON.stringify(evidence)) > 32_768) refuse();
  return { ...evidence, diagnostics: diagnostics(policy, input, value, true) };
}

/** Owns the supplied store/grant, which deployment must bind to this workspace.
 * Only this registry's callbacks receive fresh action contexts. No platform,
 * operator session, filesystem root or bearer proof is accepted by run(). */
export function createHostedJobRunner(options: {
  /** Permit a longer bounded effect, with a lease long enough to commit it. */
  readonly effectTimeoutMs?: number;
  readonly workspaceId: string;
  readonly serviceId: string;
  readonly grant: WorkspaceServiceGrant;
  readonly store: WorkspaceStore;
  readonly definitions: readonly HostedJobDefinition[];
  /** After each run, remove a batch of this job's successful runs past the
   * 30 days the store keeps in full, and the feed rows that mirror them. The
   * store's triggers decide which runs may leave and summarize each one. */
  readonly trimHistory?: boolean;
  /** Told why a clean-up failed. The run's own outcome never depends on it. */
  readonly onTrimFailure?: (cause: HostedJobTrimFailure) => void;
}): HostedJobRunner {
  const { workspaceId, serviceId, grant, store } = options;
  const effectTimeoutMs = options.effectTimeoutMs ?? EFFECT_MS;
  if (!Number.isInteger(effectTimeoutMs) || effectTimeoutMs < 1 || effectTimeoutMs > 15 * 60_000) refuse();
  const leaseSeconds = Math.max(LEASE_SECONDS, Math.ceil(effectTimeoutMs / 1000) + 30);
  if (!uuid(workspaceId) || !uuid(serviceId) || !grant || !store
    || !Array.isArray(options.definitions) || options.definitions.length > 64
    || ![undefined, true, false].includes(options.trimHistory)
    || !(options.onTrimFailure === undefined || typeof options.onTrimFailure === 'function')) refuse();
  const definitions = new Map<string, HostedJobDefinition & { hash: string }>();
  for (const source of options.definitions) {
    if (!key(source.key) || !key(source.version) || definitions.has(source.key) || typeof source.parseInput !== 'function'
      || !(source.diagnostics === false || source.diagnostics && ['input', 'output', 'error'].every(key => typeof (source.diagnostics as unknown as Record<string, unknown>)[key] === 'function'))
      || !Array.isArray(source.steps) || source.steps.length === 0 || source.steps.length > 16) refuse();
    const steps: readonly HostedJobStep[] = source.steps.map((step: HostedJobStep) => {
      if (!key(step.key) || !['database', 'effect'].includes(step.kind) || typeof step.run !== 'function' || typeof step.action !== 'string') refuse();
      if (step.kind === 'effect' && step.terminalReportedFailure !== undefined && step.terminalReportedFailure !== true) refuse();
      return Object.freeze({ key: step.key, kind: step.kind, action: step.action, run: step.run,
        ...(step.kind === 'effect' && step.terminalReportedFailure ? { terminalReportedFailure: true } : {}),
        ...(step.kind === 'effect' && step.failureDetail ? { failureDetail: step.failureDetail } : {}) }) as HostedJobStep;
    });
    if (new Set(steps.map(step => step.key)).size !== steps.length) refuse();
    const hash = hostedJobDefinitionHash(source.version, steps);
    definitions.set(source.key, Object.freeze({ key: source.key, version: source.version, parseInput: source.parseInput, diagnostics: source.diagnostics === false ? false : Object.freeze({ ...source.diagnostics }), steps: Object.freeze(steps), hash }));
  }
  const admission: WorkspaceAdmission = createWorkspaceAdmission({ kind: 'service', profile: Symbol('hosted jobs'), authority: async () => {
    const facts = await grant.facts();
    if (!facts || facts.principalId !== serviceId || facts.workspaceId !== workspaceId) refuse();
    return facts;
  } });
  let closed = false, closing: Promise<void> | undefined;
  const pending = new Set<Promise<HostedJobReceipt>>();
  const controllers = new Set<AbortController>();
  const write = <T,>(work: (tx: Transaction) => Promise<T>): Promise<T> => store.write(async tx => {
    await tx.query(`SELECT pg_catalog.set_config('lock_timeout','1000',true),
      pg_catalog.set_config('statement_timeout','30000',true),
      pg_catalog.set_config('idle_in_transaction_session_timeout','60000',true)`);
    return work(tx);
  });
  const fresh = <T,>(action: WorkspaceAction, correlationId: string, work: (context: WorkspaceContext) => Promise<T>): Promise<T> =>
    admission.withAdmission(action, { requestedWorkspaceId: workspaceId, correlationId }, new Request('https://noticeos.internal/job', { method: 'POST' }), async context => {
      if (closed || await store.workspaceId() !== workspaceId) refuse();
      admission.assertContext(context, action); return work(context);
    });

  // Clean-up runs after a run's outcome is recorded, in its own transaction,
  // and the run's result waits for it: it skips rows another transaction
  // holds, waits at most 100 ms for a lock and 5 s per statement, and a
  // failure only leaves rows for next time.
  const trim = async (lane: string): Promise<void> => {
    if (closed) return;
    const scheduledJob = ALL_SCHEDULED_JOBS.find(job => job.id === lane);
    await store.write(async tx => {
      await tx.query(`SELECT pg_catalog.set_config('lock_timeout','100',true),
        pg_catalog.set_config('statement_timeout','5000',true),
        pg_catalog.set_config('idle_in_transaction_session_timeout','10000',true)`);
      const leaving = (await tx.query(`SELECT occurrence FROM noticeos.hosted_job_occurrences
        WHERE workspace_id=$1::uuid AND lane=$2 AND state='succeeded' AND updated_at<now()-interval '30 days'
          AND noticeos.hosted_job_run_may_leave(workspace_id,lane,occurrence)
        ORDER BY created_at LIMIT ${TRIM_RUNS} FOR UPDATE SKIP LOCKED`, [workspaceId, lane])).map(row => String(row.occurrence));
      if (leaving.length) {
        await tx.execute(`DELETE FROM noticeos.hosted_job_attempts
          WHERE workspace_id=$1::uuid AND lane=$2 AND occurrence=ANY($3::text[])`, [workspaceId, lane, leaving]);
        await tx.execute(`DELETE FROM noticeos.hosted_job_occurrences
          WHERE workspace_id=$1::uuid AND lane=$2 AND occurrence=ANY($3::text[])`, [workspaceId, lane, leaving]);
      }
      if (!scheduledJob) return;
      // Only the feed rows this runner wrote. A failure stays, and so do the
      // job's newest row and newest row that ran: readers date "last ran" and
      // "failing since" from them. Each newest time is read once, so the cost
      // does not grow with the square of the old rows.
      await tx.execute(`DELETE FROM noticeos.job_runs WHERE workspace_id=$1::uuid AND job_run_id IN (
          SELECT j.job_run_id FROM noticeos.job_runs j
           WHERE j.workspace_id=$1::uuid AND j.job=$2 AND j.detail LIKE 'hosted:%' AND j.outcome IN ('ran','skipped')
             AND j.started_at<now()-interval '30 days'
             AND j.started_at<CASE j.outcome
               WHEN 'ran' THEN (SELECT max(n.started_at) FROM noticeos.job_runs n
                 WHERE n.workspace_id=$1::uuid AND n.job=$2 AND n.detail LIKE 'hosted:%' AND n.outcome='ran')
               ELSE (SELECT max(n.started_at) FROM noticeos.job_runs n
                 WHERE n.workspace_id=$1::uuid AND n.job=$2 AND n.detail LIKE 'hosted:%') END
           ORDER BY j.started_at LIMIT ${TRIM_FEED_ROWS})`, [workspaceId, jobRunName(scheduledJob)]);
    });
  };

  async function execute(lane: string, occurrence: string, raw: unknown): Promise<HostedJobReceipt> {
    const result = await runOnce(lane, occurrence, raw);
    if (options.trimHistory === true && result.state !== 'busy') {
      await trim(lane).catch((error: unknown) => {
        try { options.onTrimFailure?.(trimFailure(error)); } catch { /* reporting never fails the run */ }
      });
    }
    return result;
  }

  async function runOnce(lane: string, occurrence: string, raw: unknown): Promise<HostedJobReceipt> {
    if (closed || !key(lane) || !occurrenceKey(occurrence)) refuse();
    const definition = definitions.get(lane); if (!definition) refuse();
    const { input, hash: inputHash } = inputCopy(definition.parseInput(raw));
    const token = randomUUID(), correlation = token;
    const selected = [workspaceId, lane, occurrence] as const;
    const scheduledJob = ALL_SCHEDULED_JOBS.find(job => job.id === lane);
    const publishAttempts = async (tx: Transaction, row: Stored, detail: string | null = null): Promise<void> => {
      if (!scheduledJob) return;
      // Same transaction as terminal attempt evidence: retrying delivery cannot
      // turn one firing into two feed entries or lose its operational outcome.
      const skipped = Object.values(row.steps).length > 0 && Object.values(row.steps).every(step => step.state === 'skipped');
      await tx.execute(`INSERT INTO noticeos.job_runs
        (workspace_id,job,scheduled_at,started_at,finished_at,outcome,detail,recorded_at)
        SELECT workspace_id,$4,NULL,started_at,finished_at,
          CASE WHEN state='succeeded' THEN CASE WHEN $5::boolean THEN 'skipped' ELSE 'ran' END
            WHEN state='blocked' THEN 'skipped' ELSE 'failed' END,
          'hosted:'||state||CASE WHEN attempt=$6::int THEN coalesce(' · '||$7::text,'') ELSE '' END,clock_timestamp()
        FROM noticeos.hosted_job_attempts
        WHERE workspace_id=$1::uuid AND lane=$2 AND occurrence=$3 AND finished_at IS NOT NULL
        ON CONFLICT(workspace_id,job,started_at) DO NOTHING`, [...selected, jobRunName(scheduledJob), skipped, row.attempt, detail]);
    };
    const same = (row: Stored): void => {
      if (row.service_id !== serviceId || row.definition_hash !== definition.hash || row.input_hash !== inputHash) refuse();
    };
    const owns = (row: Stored | null): Stored => {
      if (!row || row.lease_id !== token || row.state !== 'running') refuse(); same(row); return row;
    };
    const finish = async (state: State, failedStep?: { key: string; evidence: Evidence; detail: string | null }): Promise<HostedJobReceipt> => write(async tx => {
      let row = owns(await locked(tx, lane, occurrence));
      if (failedStep) {
        const steps = { ...row.steps, [failedStep.key]: { ...failedStep.evidence, attempt: row.attempt } };
        boundEvidence(steps);
        await tx.execute(`UPDATE noticeos.hosted_job_occurrences SET steps=$4::jsonb
          WHERE workspace_id=$1::uuid AND lane=$2 AND occurrence=$3`, [...selected, JSON.stringify(steps)]);
        row = { ...row, steps };
      }
      await tx.execute(`UPDATE noticeos.hosted_job_occurrences SET state=$4,updated_at=clock_timestamp()
        WHERE workspace_id=$1::uuid AND lane=$2 AND occurrence=$3`, [...selected, state]);
      await tx.execute(`UPDATE noticeos.hosted_job_attempts SET state=$4,finished_at=clock_timestamp()
        WHERE workspace_id=$1::uuid AND lane=$2 AND occurrence=$3 AND lease_id=$5::uuid`, [...selected, state, token]);
      await publishAttempts(tx, row, failedStep?.detail);
      return receipt({ ...row, state });
    });
    const start = await fresh('workflows.run', correlation, async () => write(async tx => {
      // A conflicting insert may wait for another tiny claim transaction. Its
      // ownership is checked again under the row lock before any effect starts.
      await tx.execute(`INSERT INTO noticeos.hosted_job_occurrences
        (workspace_id,lane,occurrence,service_id,definition_hash,input_hash,state,attempt,lease_id,lease_expires_at)
        VALUES($1::uuid,$2,$3,$4::uuid,$5,$6,'retryable',0,$7::uuid,clock_timestamp())
        ON CONFLICT(workspace_id,lane,occurrence) DO NOTHING`, [...selected, serviceId, definition.hash, inputHash, token]);
      const row = await locked(tx, lane, occurrence); if (!row) refuse(); same(row);
      if (['succeeded', 'uncertain', 'exhausted'].includes(row.state)) return receipt(row);
      if (row.state === 'running' && !row.expired) return receipt(row, 'busy');
      if (row.effect_step !== null || row.attempt >= ATTEMPTS) {
        const state = row.effect_step !== null ? 'uncertain' : 'exhausted';
        await tx.execute(`UPDATE noticeos.hosted_job_occurrences SET state=$4,updated_at=clock_timestamp()
          WHERE workspace_id=$1::uuid AND lane=$2 AND occurrence=$3`, [...selected, state]);
        await tx.execute(`UPDATE noticeos.hosted_job_attempts SET state=$4,finished_at=clock_timestamp()
          WHERE workspace_id=$1::uuid AND lane=$2 AND occurrence=$3 AND finished_at IS NULL`, [...selected, state]);
        await publishAttempts(tx, row);
        return receipt({ ...row, state });
      }
      await tx.execute(`UPDATE noticeos.hosted_job_attempts SET state='retryable',finished_at=clock_timestamp()
        WHERE workspace_id=$1::uuid AND lane=$2 AND occurrence=$3 AND finished_at IS NULL`, selected);
      await publishAttempts(tx, row);
      await tx.execute(`UPDATE noticeos.hosted_job_occurrences SET state='running',attempt=attempt+1,
        lease_id=$4::uuid,lease_expires_at=clock_timestamp()+$5::int*interval '1 second',updated_at=clock_timestamp()
        WHERE workspace_id=$1::uuid AND lane=$2 AND occurrence=$3`, [...selected, token, leaseSeconds]);
      await tx.execute(`INSERT INTO noticeos.hosted_job_attempts(workspace_id,lane,occurrence,attempt,lease_id,state)
        VALUES($1::uuid,$2,$3,$4,$5::uuid,'running')`, [...selected, row.attempt + 1, token]);
      return null;
    }));
    if (start) return start;
    for (const step of definition.steps) {
      const controller = new AbortController(); controllers.add(controller);
      const timer = setTimeout(() => controller.abort(), step.kind === 'effect' ? effectTimeoutMs : EFFECT_MS);
      const startedAt = new Date().toISOString();
      let effectStarted = false, startAttempted = false, admitted = false;
      let returned: unknown, hasReturned = false;
      try {
        await fresh(step.action, correlation, async context => {
          admitted = true;
          const call: StepCall = { context, occurrence, input, signal: controller.signal };
          const mark = async (tx: Transaction, row: Stored, evidence: Evidence): Promise<void> => {
            const steps = { ...row.steps, [step.key]: { ...evidence, attempt: row.attempt } };
            boundEvidence(steps);
            await tx.execute(`UPDATE noticeos.hosted_job_occurrences SET steps=$4::jsonb,effect_step=NULL,
              lease_expires_at=clock_timestamp()+$5::int*interval '1 second',updated_at=clock_timestamp()
              WHERE workspace_id=$1::uuid AND lane=$2 AND occurrence=$3`, [...selected, JSON.stringify(steps), leaseSeconds]);
          };
          if (step.kind === 'database') {
            await write(async tx => {
              const row = owns(await locked(tx, lane, occurrence));
              if (row.steps[step.key] && row.steps[step.key]!.state !== 'failed') return;
              if (row.effect_step !== null) refuse();
              if (controller.signal.aborted) refuse();
              const value = await step.run(call, tx);
              returned = value; hasReturned = true;
              if (controller.signal.aborted) refuse();
              await mark(tx, row, observed(value, startedAt, input, definition.diagnostics));
            });
          } else {
            const shouldRun = await write(async tx => {
              const row = owns(await locked(tx, lane, occurrence));
              if (row.steps[step.key] && row.steps[step.key]!.state !== 'failed') return false;
              if (row.effect_step !== null) refuse();
              // A lost COMMIT acknowledgement must not be called retryable.
              startAttempted = true;
              await tx.execute(`UPDATE noticeos.hosted_job_occurrences SET effect_step=$4,
                lease_expires_at=clock_timestamp()+$5::int*interval '1 second',updated_at=clock_timestamp()
                WHERE workspace_id=$1::uuid AND lane=$2 AND occurrence=$3`, [...selected, step.key, leaseSeconds]);
              return true;
            });
            if (!shouldRun) return;
            effectStarted = true;
            if (controller.signal.aborted) refuse();
            const value = await step.run(call);
            returned = value; hasReturned = true;
            if (controller.signal.aborted) refuse();
            const evidence = observed(value, startedAt, input, definition.diagnostics);
            await write(async tx => {
              const row = owns(await locked(tx, lane, occurrence));
              if (row.effect_step !== step.key) refuse();
              await mark(tx, row, evidence);
            });
          }
        });
      } catch (error) {
        // Failure after an outside start cannot prove no effect. Diagnostics
        // record only redacted arguments and the observed error, never authority.
        let verdict: ReturnType<typeof stepResult> | null = null;
        if (hasReturned) {
          try { verdict = stepResult(returned); } catch { /* Keep the original classification failure. */ }
        }
        const reportedFailure = effectStarted && step.kind === 'effect' && step.terminalReportedFailure === true
          && !controller.signal.aborted && verdict?.state === 'failed';
        let output: WorkflowStepOutput | undefined;
        if (reportedFailure) {
          try { output = captureWorkflowOutput(returned); } catch { /* The verdict can be recorded without output. */ }
        }
        return finish(reportedFailure ? 'exhausted' : effectStarted || startAttempted ? 'uncertain' : admitted ? 'retryable' : 'blocked', admitted ? {
          key: step.key, detail: step.kind === 'effect' ? step.failureDetail?.() ?? null : null, evidence: { state: 'failed', summary: verdict?.state === 'failed' ? verdict.summary ?? 'This step failed.' : 'This step failed.', startedAt, finishedAt: new Date().toISOString(),
            ...(output ? { output } : {}),
            diagnostics: diagnostics(definition.diagnostics, input, returned, hasReturned,
              verdict?.state === 'failed' ? undefined : error) },
        } : undefined);
      } finally { clearTimeout(timer); controllers.delete(controller); }
    }
    return finish('succeeded');
  }
  return Object.freeze({
    run(lane: string, occurrence: string, input: unknown) {
      const work = execute(lane, occurrence, input).catch(() => refuse()); pending.add(work);
      void work.then(() => pending.delete(work), () => pending.delete(work));
      return work;
    },
    close() {
      if (closing) return closing;
      closed = true; for (const controller of controllers) controller.abort();
      closing = (async () => {
        await Promise.allSettled([...pending]);
        const results = await Promise.allSettled([
          Promise.resolve().then(() => store.close()), Promise.resolve().then(() => grant.close()),
        ]);
        if (results.some(result => result.status === 'rejected')) refuse();
      })();
      return closing;
    },
  });
}
