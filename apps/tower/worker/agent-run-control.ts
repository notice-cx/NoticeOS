// Who holds each saved analysis run, and whether agent work is paused. The
// decisions are pure (shared/agent-runs.ts); this keeps them in the workspace
// document store and checks them in the transaction that writes.

import type { Transaction, WorkspaceStore } from "@noticeos/postgres";
import { agentBrief, agentRefusal, applyRunCommand, assignRefusal, isRunControl, MAX_DIRECTION, newRunControl, noteAgentCall, personRefusal, replaceRun, runControlView,
  RUN_ACTIONS, isPaused, type AgentRun, type AgentWorkPause, type AgentWorkResponse, type RunAgent, type RunCommand, type RunControl, type RunRefusal,
  type TaskCheck } from "../shared/agent-runs";
import type { AnalysisResult, AnalysisRunSource } from "../shared/analysis-workflows";
import { readWorkspaceDocument, saveWorkspaceDocument } from "./workspace-document";

const RUN_KEY = "agent-run-";
const PAUSE_KEY = "agent-work-pause";
const PAUSE_CHANGES_KEPT = 100;
const OPEN_RUNS = 40;
const FINISHED_RUNS = 20;
const CHECKS = 200;

export class AgentRunRefused extends Error {
  constructor(readonly status: 400 | 404 | 409, readonly code: string, readonly rule?: string) { super(code); }
}
const refuse = (status: AgentRunRefused["status"], { code, rule }: { code: string; rule?: string }): never => { throw new AgentRunRefused(status, code, rule); };

async function readControl(tx: Transaction, runId: string): Promise<{ control: RunControl; version: number }> {
  const saved = await readWorkspaceDocument(tx, RUN_KEY + runId);
  if (!saved) return { control: newRunControl(), version: 0 };
  if (!isRunControl(saved.body)) throw new Error("Invalid agent run control.");
  return { control: saved.body, version: saved.version };
}
/** The caller holds the run's row, so no other save of this document can come first. */
async function saveControl(tx: Transaction, runId: string, control: RunControl, version: number, by: string): Promise<void> {
  if (!await saveWorkspaceDocument(tx, RUN_KEY + runId, control, version, by)) refuse(409, { code: "analysis_run_changed" });
}

type PauseBody = { all: boolean; products: string[]; changes: { at: number; by: string; paused: boolean; product: string | null }[] };
async function readPause(tx: Transaction): Promise<PauseBody & { version: number }> {
  const saved = await readWorkspaceDocument(tx, PAUSE_KEY);
  if (!saved) return { all: false, products: [], changes: [], version: 0 };
  const { all, products, changes } = saved.body as PauseBody;
  if (typeof all !== "boolean" || !Array.isArray(products) || !products.every(product => typeof product === "string") || !Array.isArray(changes))
    throw new Error("Invalid agent work pause.");
  return { all, products, changes, version: saved.version };
}
const pauseView = ({ version, all, products }: AgentWorkPause): AgentWorkPause => ({ version, all, products });
/** Agent writes share this lock and a pause takes it alone, so once a pause is
 * answered no write that began before it can still commit. */
const PAUSE_LOCK = "hashtextextended('agent-work-pause/' || $1::text, 0)";
async function readPauseForWrite(tx: Transaction): Promise<PauseBody> {
  await tx.query(`SELECT pg_advisory_xact_lock_shared(${PAUSE_LOCK})`, [tx.workspaceId]);
  return readPause(tx);
}

/** Refuses a result from anyone who no longer holds the run. The caller already
 * holds the run's row, and has found no result on it. */
export async function assertRunHolder(tx: Transaction, run: { id: string; products: readonly string[] },
  write: { assignment: number; outcome: unknown; principalId: string; clientId?: string }): Promise<void> {
  let refusal: RunRefusal | null;
  if (write.clientId === undefined) refusal = personRefusal((await readControl(tx, run.id)).control, write.assignment);
  else {
    const pause = await readPauseForWrite(tx);
    refusal = agentRefusal((await readControl(tx, run.id)).control, isPaused(pause, run.products),
      { assignment: write.assignment, outcome: write.outcome, agent: { clientId: write.clientId, principalId: write.principalId } });
  }
  if (refusal) refuse(409, refusal);
}

/** Refuses to file a task for a run while agent work on it is paused or was
 * asked to stop. The caller holds the run's row. */
export async function assertRunAssignable(tx: Transaction, run: { id: string; products: readonly string[] }): Promise<void> {
  const pause = await readPauseForWrite(tx);
  const refusal = assignRefusal((await readControl(tx, run.id)).control, isPaused(pause, run.products));
  if (refusal) refuse(409, refusal);
}

/** The same answer for a write: no pause can be answered until it ends. */
export async function agentWorkPausedForWrite(tx: Transaction, product: string): Promise<boolean> {
  return isPaused(await readPauseForWrite(tx), [product]);
}

/** Whether a person paused agent work for this product. */
export async function agentWorkPaused(store: WorkspaceStore, product: string): Promise<boolean> {
  return store.read(async tx => isPaused(await readPause(tx), [product]));
}

/** A retry takes an open run's place, so its earlier session can no longer
 * finish it, and keeps what a person asked for. The caller holds the earlier
 * run's row. `assignment` is the one the person saw while the run was open, the
 * first where a page names none, so neither a finished nor a reassigned run is
 * replaced unseen. */
export async function retryRunControl(tx: Transaction, prior: { id: string; finished: boolean }, runId: string, by: string, assignment?: number): Promise<void> {
  const { control, version } = await readControl(tx, prior.id);
  if (control.holder === "replaced") refuse(409, { code: "analysis_run_replaced" });
  if (prior.finished ? assignment !== undefined : (assignment ?? 1) !== control.assignment) refuse(409, { code: "analysis_run_reassigned" });
  if (!prior.finished) await saveControl(tx, prior.id, replaceRun(control, by, runId, Date.now()), version, by);
  if (control.direction !== null) await saveControl(tx, runId, { ...newRunControl(), direction: control.direction }, 0, by);
}

export async function readRunControlView(tx: Transaction, runId: string, viewer: string) {
  return runControlView((await readControl(tx, runId)).control, viewer);
}

/** Answers what an agent should do and, with `note`, records that it opened the
 * run: only the token's own client and person and this server's clock. */
export async function openRunForAgent(tx: Transaction, run: { id: string; products: readonly string[]; finished: boolean }, agent: RunAgent, note: boolean) {
  const { control, version } = await readControl(tx, run.id);
  const paused = isPaused(await readPause(tx), run.products);
  const noted = run.finished || !note ? null : noteAgentCall(control, agent, Date.now());
  if (noted) await saveControl(tx, run.id, noted, version, agent.principalId);
  return agentBrief(noted ?? control, paused, agent, run.finished);
}

const only = (body: Record<string, unknown>, fields: readonly string[]) => Object.keys(body).every(key => fields.includes(key));
const plainText = (value: string) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ud800-\udfff]/u.test(value);

function commandOf(body: Record<string, unknown>, principalId: string): { assignment: number; command: RunCommand } | null {
  const { action, assignment, direction = null, clientId = null } = body;
  if (!only(body, ["action", "assignment", ...(action === "hand-over" ? ["direction", "clientId"] : [])]) || !RUN_ACTIONS.some(name => name === action)
    || typeof assignment !== "number" || !Number.isSafeInteger(assignment) || assignment < 1) return null;
  if (action === "stop" || action === "take-over") return { assignment, command: { action } };
  if (direction !== null && (typeof direction !== "string" || !direction.trim() || direction.length > MAX_DIRECTION || !plainText(direction))
    || clientId !== null && (typeof clientId !== "string" || !clientId || clientId.length > 512 || !plainText(clientId))) return null;
  // A person hands work to an agent of their own: nobody else's is theirs to name.
  return { assignment, command: { action: "hand-over", direction: direction === null ? null : direction.trim(), agent: clientId === null ? null : { clientId, principalId } } };
}

/** One person's decision about one run, made against the assignment they saw. */
export async function controlAgentRun(store: WorkspaceStore, workflowId: string, runId: string, body: Record<string, unknown>, principalId: string) {
  const input = commandOf(body, principalId);
  if (!input) return refuse(400, { code: "invalid_run_control" });
  return store.write(async tx => {
    const [run] = await tx.query<{ finished: boolean }>(`SELECT result IS NOT NULL AS finished FROM noticeos.analysis_workflow_runs
      WHERE workspace_id=$1::uuid AND workflow_id=$2::uuid AND run_id=$3::uuid FOR UPDATE`, [tx.workspaceId, workflowId, runId]);
    if (!run) return refuse(404, { code: "analysis_run_not_found" });
    if (run.finished) return refuse(409, { code: "analysis_run_finished" });
    const { control, version } = await readControl(tx, runId);
    if (control.assignment !== input.assignment) return refuse(409, { code: "analysis_run_reassigned" });
    const changed = applyRunCommand(control, input.command, principalId, Date.now());
    if (!changed) return refuse(409, { code: "analysis_run_reassigned" });
    if (changed !== control) await saveControl(tx, runId, changed, version, principalId);
    return runControlView(changed, principalId);
  });
}

/** Pauses or resumes agent work, everywhere or for one product. */
export async function setAgentWorkPause(store: WorkspaceStore, body: Record<string, unknown>, principalId: string): Promise<AgentWorkPause> {
  const { expect, paused, product = null } = body;
  if (!only(body, ["expect", "paused", "product"]) || typeof expect !== "number" || !Number.isSafeInteger(expect) || expect < 0
    || typeof paused !== "boolean" || product !== null && (typeof product !== "string" || !product || product.length > 253))
    return refuse(400, { code: "invalid_agent_pause" });
  return store.write(async tx => {
    await tx.query(`SELECT pg_advisory_xact_lock(${PAUSE_LOCK})`, [tx.workspaceId]);
    const current = await readPause(tx);
    if (current.version !== expect) return refuse(409, { code: "agent_pause_changed" });
    if (product !== null && paused) {
      const [asset] = await tx.query("SELECT 1 FROM noticeos.assets WHERE workspace_id=$1::uuid AND asset_id=$2 AND NOT is_os", [tx.workspaceId, product]);
      if (!asset) return refuse(404, { code: "asset_not_found" });
    }
    const rest = current.products.filter(entry => entry !== product);
    const next: PauseBody = { all: product === null ? paused : current.all, products: product === null || !paused ? rest : [...rest, product],
      changes: [...current.changes, { at: Date.now(), by: principalId, paused, product }].slice(-PAUSE_CHANGES_KEPT) };
    if (!await saveWorkspaceDocument(tx, PAUSE_KEY, next, expect, principalId)) return refuse(409, { code: "agent_pause_changed" });
    return pauseView({ ...next, version: expect + 1 });
  });
}

type RunRow = {
  run_id: string; workflow_id: string; enabled: boolean; name: string | null; purpose: string | null; products: string[]; source: AnalysisRunSource;
  retry_of: string | null; created_at: string; completed_at: string | null; outcome: AnalysisResult["outcome"] | null; summary: string | null;
  findings: number; evidence: number; completed_by: string | null; completed_client_id: string | null; task_id: string | null; control: string | null;
};

/** Null where the saved decisions cannot be read: one such run must not take
 * the whole list, and with it the way to pause agent work, off the page. */
function runFrom(row: RunRow, viewer: string): AgentRun | null {
  const saved: unknown = row.control === null ? newRunControl() : JSON.parse(row.control);
  if (!isRunControl(saved)) return null;
  const own = row.completed_by === viewer;
  return { id: row.run_id, workflowId: row.workflow_id, workflowEnabled: row.enabled, name: row.name ?? "Saved analysis", purpose: row.purpose ?? "",
    products: row.products, source: row.source, retryOf: row.retry_of, createdAt: new Date(row.created_at).toISOString(),
    completedAt: row.completed_at && new Date(row.completed_at).toISOString(), outcome: row.outcome, summary: row.summary, findings: row.findings, evidence: row.evidence,
    finishedBy: row.completed_by === null ? null : { kind: row.completed_client_id === null ? "person" : "agent", clientId: own ? row.completed_client_id : null, own },
    taskId: row.task_id, control: runControlView(saved, viewer), mayPublish: false };
}

type CheckRow = { task: string; asset: string; outcome: TaskCheck["outcome"]; at: string };
/** One answer for each task. A missed target or a check still running outweighs
 * a met one, so a task reads as verified only when nothing contradicts it. */
const WEIGHT: readonly TaskCheck["outcome"][] = ["kill_confirmed", null, "ship_confirmed", "inconclusive", "unmeasurable"];
function taskChecks(rows: readonly CheckRow[]): TaskCheck[] {
  const kept = new Map<string, TaskCheck>();
  for (const { task, asset, outcome, at } of rows) {
    const prior = kept.get(task);
    if (!prior || WEIGHT.indexOf(outcome) < WEIGHT.indexOf(prior.outcome)) kept.set(task, { taskId: task, asset, outcome, at: new Date(at).toISOString() });
  }
  return [...kept.values()];
}

/** The newest runs with and without a result, with the outcome checks that name
 * a task. The person's own agents are the only ones identified. */
export async function readAgentWork(store: WorkspaceStore, viewer: string, now = new Date()): Promise<AgentWorkResponse> {
  return store.read(async tx => {
    const columns = `r.run_id,r.workflow_id,w.enabled,r.input #>> '{workflow,name}' AS name,r.input #>> '{runbook,question}' AS purpose,w.asset_ids AS products,
      r.source,r.retry_of,r.created_at::text,r.completed_at::text,r.result->>'outcome' AS outcome,r.result->>'summary' AS summary,
      COALESCE(jsonb_array_length(r.result->'findings'),0) AS findings,COALESCE(jsonb_array_length(r.input #> '{evidence,citations}'),0) AS evidence,
      r.completed_by,r.completed_client_id,a.task_id,d.body::text AS control`;
    const from = `noticeos.analysis_workflow_runs r JOIN noticeos.analysis_workflows w USING (workspace_id,workflow_id)
      LEFT JOIN noticeos.analysis_workflow_assignments a USING (workspace_id,workflow_id,run_id)
      LEFT JOIN noticeos.config_documents d ON d.workspace_id=r.workspace_id AND d.document_key='${RUN_KEY}' || r.run_id::text
      WHERE r.workspace_id=$1::uuid`;
    const read = (open: boolean, limit: number) => tx.query<RunRow>(`SELECT ${columns} FROM ${from} AND r.result IS ${open ? "" : "NOT "}NULL
      ORDER BY r.created_at DESC,r.run_id DESC LIMIT ${limit}`, [tx.workspaceId]);
    const open = await read(true, OPEN_RUNS + 1), finished = await read(false, FINISHED_RUNS + 1);
    const checks = await tx.query<CheckRow>(`SELECT readback_bead AS task,asset_id AS asset,outcome,COALESCE(closed_at,registered_at)::text AS at
      FROM noticeos.watch_windows WHERE workspace_id=$1::uuid AND readback_bead IS NOT NULL ORDER BY registered_at DESC LIMIT ${CHECKS}`, [tx.workspaceId]);
    const listed = [...open.slice(0, OPEN_RUNS), ...finished.slice(0, FINISHED_RUNS)];
    const runs = listed.map(row => runFrom(row, viewer)).filter(run => run !== null);
    return { generatedAt: now.toISOString(), runs,
      more: { open: open.length > OPEN_RUNS, finished: finished.length > FINISHED_RUNS, unread: runs.length < listed.length },
      checks: taskChecks(checks),
      pause: pauseView(await readPause(tx)) };
  });
}
