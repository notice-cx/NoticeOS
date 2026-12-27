import {
  AGENT_WORK_ORDER, agentCapacity, agentJobCents, agentMonth, decideAgentWork, newJobCents, weeklyTimesBetween,
  type AgentCapacity, type AgentJob, type AgentJobSize, type AgentMonth, type AgentWorkDecision,
} from "@noticeos/contract/agent-capacity";
import type { Transaction } from "@noticeos/postgres";
import type { AnalysisExtraAnswer, AnalysisResult, AnalysisRunSource, AnalysisTemplateId, AnalysisTrigger, AnalysisWaiting } from "../shared/analysis-workflows";
import { readWorkspaceDocument, saveWorkspaceDocument } from "./workspace-document";

// The included agent work of one workspace, read from what its runs did. A
// saved run is the commitment and its write-once result settles it, so there is
// no second account to drift from them. The document keeps only what the runs
// cannot say: which runs wait, and what an owner answered.

export const AGENT_CAPACITY_KEY = "agent-capacity";
const ALLOWED_KEPT = 200;
/** The schedule still starts a check this long after the time it missed. */
const CATCH_UP_MS = 24 * 60 * 60_000;

/** The weekly review is the included check. The visibility review looks for something to improve. */
const SIZE: Record<AnalysisTemplateId, AgentJobSize> = { "weekly-search-review": "check", "seo-ai-visibility": "improvement" };

export type RunRequest = { source: "manual"; key: string; retryOf?: string } | { source: "weekly"; scheduledAt: string };
/** One owner's answer. It covers this amount in this month and nothing else. */
interface Answer { value: AnalysisExtraAnswer["answer"]; month: string; cents: number; at: string; by: string }
export interface WaitingRun {
  workflowId: string;
  request: RunRequest;
  requestedAt: string;
  requestedBy: string;
  answer: Answer | null;
}
interface AllowedRun { runId: string; month: string; cents: number; at: string; by: string }

type Job = AgentJob & { runs: string[]; allowedCents: number };
type Workflow = { template: AnalysisTemplateId; enabled: boolean; updatedAt: string };
export interface AgentLedger {
  at: string;
  month: AgentMonth;
  capacity: AgentCapacity;
  jobs: ReadonlyMap<string, Job>;
  workflows: ReadonlyMap<string, Workflow>;
  waiting: WaitingRun[];
  allowed: AllowedRun[];
  version: number;
}

/** Held until the transaction ends by everything that takes agent work or
 * answers for it, so no two starts read one balance. Take it before any row. */
export async function lockAgentCapacity(tx: Transaction): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('noticeos.agent-capacity:' || $1::text, 0))", [tx.workspaceId]);
}

async function readDocument(tx: Transaction): Promise<Pick<AgentLedger, "waiting" | "allowed" | "version">> {
  const stored = await readWorkspaceDocument(tx, AGENT_CAPACITY_KEY);
  if (!stored) return { waiting: [], allowed: [], version: 0 };
  const { waiting, allowed } = stored.body as Partial<AgentLedger>;
  if (!Array.isArray(waiting) || !Array.isArray(allowed)) throw new Error("Invalid agent work record.");
  return { waiting, allowed, version: stored.version };
}

export const readWaitingRuns = async (tx: Transaction): Promise<WaitingRun[]> => (await readDocument(tx)).waiting;

type RunRow = { id: string; workflowId: string; source: AnalysisRunSource; createdAt: string; retryOf: string | null;
  template: AnalysisTemplateId; outcome: AnalysisResult["outcome"] | null };

/** A run and its repeats are one job. A repeat of an earlier month's run starts a job of its own. */
function jobsOf(rows: readonly RunRow[], allowed: readonly AllowedRun[]): Map<string, Job> {
  const byId = new Map(rows.map(row => [row.id, row]));
  const extra = new Map(allowed.map(item => [item.runId, item.cents]));
  const chains = new Map<string, RunRow[]>();
  for (const row of rows) {
    let root = row;
    for (let parent = byId.get(root.retryOf ?? ""); parent; parent = byId.get(root.retryOf ?? "")) root = parent;
    chains.set(root.id, [...chains.get(root.id) ?? [], row]);
  }
  const jobs = new Map<string, Job>();
  for (const [rootId, runs] of chains) {
    const first = byId.get(rootId)!.retryOf === null;
    const job: Job = {
      size: SIZE[runs[0]!.template], first, repeats: runs.length - (first ? 1 : 0),
      state: runs.some(run => run.outcome === null) ? "open" : runs.every(run => run.outcome === "failed") ? "failed" : "done",
      runs: runs.map(run => run.id), allowedCents: runs.reduce((sum, run) => sum + (extra.get(run.id) ?? 0), 0),
    };
    for (const id of job.runs) jobs.set(id, job);
  }
  return jobs;
}

/** A balance to act on needs {@link lockAgentCapacity} first. Without it, it is for display. */
export async function readAgentLedger(tx: Transaction, at: string): Promise<AgentLedger> {
  const month = agentMonth(new Date(at));
  const document = await readDocument(tx);
  const saved = await tx.query<Workflow & { id: string; trigger: string }>(`SELECT workflow_id AS id, template, enabled,
      updated_at AS "updatedAt", trigger_config AS trigger FROM noticeos.analysis_workflows WHERE workspace_id=$1::uuid`, [tx.workspaceId]);
  const rows = await tx.query<RunRow>(`SELECT r.run_id AS id, r.workflow_id AS "workflowId", r.source, r.created_at AS "createdAt",
        r.retry_of AS "retryOf", w.template, r.result->>'outcome' AS outcome
      FROM noticeos.analysis_workflow_runs r JOIN noticeos.analysis_workflows w USING (workspace_id, workflow_id)
      WHERE r.workspace_id=$1::uuid AND r.created_at >= $2::timestamptz AND r.created_at < $3::timestamptz`,
  [tx.workspaceId, month.start, month.end]);
  const [products] = await tx.query<{ count: number }>(`SELECT count(*)::int AS count FROM noticeos.assets
    WHERE workspace_id=$1::uuid AND status<>'retired' AND NOT is_os`, [tx.workspaceId]);
  const workflows = new Map(saved.map(({ id, template, enabled, updatedAt }) => [id, { template, enabled, updatedAt }]));
  const jobs = jobsOf(rows, document.allowed.filter(item => item.month === month.key));
  // Pausing a workflow cancels the scheduled time that waited, as it does for one that is due.
  const waiting = document.waiting.filter(({ workflowId, request }) => {
    const workflow = workflows.get(workflowId);
    return workflow && (request.source === "manual" || Date.parse(request.scheduledAt) >= Date.parse(workflow.updatedAt));
  });
  let checksAhead = 0;
  for (const { id, template, enabled, updatedAt, trigger } of saved) {
    const schedule = JSON.parse(trigger) as AnalysisTrigger;
    if (!enabled || SIZE[template] !== "check" || schedule.kind !== "weekly") continue;
    checksAhead += weeklyTimesBetween(schedule, new Date(at), new Date(month.end));
    // The latest check counts too while it waits, or is due and has not started.
    const since = Math.max(Date.parse(at) - CATCH_UP_MS, Date.parse(updatedAt));
    const due = weeklyTimesBetween(schedule, new Date(since), new Date(at)) > 0
      && !rows.some(run => run.workflowId === id && run.source === "weekly" && Date.parse(run.createdAt) >= since);
    if (due || waiting.some(item => item.workflowId === id && item.request.source === "weekly")) checksAhead++;
  }
  const capacity = agentCapacity({ products: products?.count ?? 0, jobs: [...new Set(jobs.values())], checksAhead, at: new Date(at) });
  return { ...document, waiting, at, month, capacity, jobs, workflows };
}

const retryOf = (request: RunRequest): string | null => request.source === "manual" ? request.retryOf ?? null : null;
const kindOf = ({ request }: Pick<WaitingRun, "request">, { template }: Workflow) => retryOf(request) ? "recovery" as const : SIZE[template];

/** What this request would add to what its job already holds. */
function centsOf(ledger: AgentLedger, request: RunRequest, size: AgentJobSize): number {
  const repeated = retryOf(request);
  if (!repeated) return newJobCents(size);
  const job = ledger.jobs.get(repeated);
  return job ? Math.max(0, agentJobCents({ ...job, repeats: job.repeats + 1, state: "open" }) - agentJobCents(job))
    : agentJobCents({ size, first: false, repeats: 1, state: "open" });
}

export const findWaiting = (ledger: Pick<AgentLedger, "waiting">, workflowId: string, repeated: string | null): WaitingRun | undefined =>
  ledger.waiting.find(item => item.workflowId === workflowId && retryOf(item.request) === repeated);
const answerNow = (ledger: AgentLedger, waiting?: WaitingRun): Answer | null =>
  waiting?.answer?.month === ledger.month.key ? waiting.answer : null;

export function decideRun(ledger: AgentLedger, workflowId: string, request: RunRequest): AgentWorkDecision {
  const workflow = ledger.workflows.get(workflowId);
  if (!workflow) throw new Error("Unknown analysis workflow.");
  const answer = answerNow(ledger, findWaiting(ledger, workflowId, retryOf(request)));
  return decideAgentWork(ledger.capacity, {
    kind: kindOf({ request }, workflow), scheduled: request.source === "weekly",
    cents: centsOf(ledger, request, SIZE[workflow.template]), allowedCents: answer?.value === "approved" ? answer.cents : 0,
  });
}

async function save(tx: Transaction, ledger: AgentLedger, principal: string): Promise<void> {
  const body = { waiting: ledger.waiting, allowed: ledger.allowed.slice(-ALLOWED_KEPT) };
  if (!await saveWorkspaceDocument(tx, AGENT_CAPACITY_KEY, body, ledger.version, principal)) throw new Error("The agent work record changed without its lock.");
  ledger.version++;
}

/** The run is saved in this transaction, so its request no longer waits. */
export async function recordStarted(tx: Transaction, ledger: AgentLedger, runId: string, workflowId: string, request: RunRequest,
  usesAllowance: boolean, principal: string): Promise<void> {
  const waiting = findWaiting(ledger, workflowId, retryOf(request));
  if (!waiting) return;
  const answer = answerNow(ledger, waiting);
  if (usesAllowance && answer) ledger.allowed.push({ runId, month: answer.month, cents: answer.cents, at: answer.at, by: answer.by });
  ledger.waiting = ledger.waiting.filter(item => item !== waiting);
  await save(tx, ledger, principal);
}

/** One request waits per workflow, or per run to repeat. What a person asked
 * for stays theirs when the timer asks again, and a later week replaces an earlier one. */
export async function recordWaiting(tx: Transaction, ledger: AgentLedger, workflowId: string, request: RunRequest, principal: string): Promise<AnalysisWaiting> {
  let waiting = findWaiting(ledger, workflowId, retryOf(request));
  if (!waiting) {
    waiting = { workflowId, request, requestedAt: ledger.at, requestedBy: principal, answer: null };
    ledger.waiting.push(waiting);
    await save(tx, ledger, principal);
  } else if (waiting.request.source === "weekly" && JSON.stringify(waiting.request) !== JSON.stringify(request)) {
    Object.assign(waiting, { request, requestedBy: principal });
    await save(tx, ledger, principal);
  }
  return waitingView(ledger, waiting);
}

export async function dropWaiting(tx: Transaction, dropped: WaitingRun, at: string): Promise<void> {
  await lockAgentCapacity(tx);
  const ledger = await readAgentLedger(tx, at);
  const kept = ledger.waiting.filter(item => JSON.stringify(item) !== JSON.stringify(dropped));
  if (kept.length === ledger.waiting.length) return;
  ledger.waiting = kept;
  await save(tx, ledger, dropped.requestedBy);
}

export type AnswerRefusal = "analysis_extra_closed" | "analysis_extra_expired" | "analysis_extra_changed" | "analysis_extra_answered";

/** Keeps the owner's answer. It changes how much agent work this month may
 * take, and touches no permission, task or product. Needs {@link lockAgentCapacity}. */
export async function recordAnswer(tx: Transaction, ledger: AgentLedger, waiting: WaitingRun | undefined, input: AnalysisExtraAnswer,
  principal: string): Promise<AnswerRefusal | null> {
  if (!waiting) return "analysis_extra_closed";
  if (input.month !== ledger.month.key) return "analysis_extra_expired";
  const answered = answerNow(ledger, waiting);
  if (answered) return answered.value === input.answer && answered.cents === input.cents ? null : "analysis_extra_answered";
  const decision = decideRun(ledger, waiting.workflowId, waiting.request);
  // Enough became free in the meantime, so nothing extra is needed.
  if (decision.kind === "start") return null;
  if (decision.kind === "wait") return "analysis_extra_closed";
  if (decision.cents !== input.cents) return "analysis_extra_changed";
  waiting.answer = { value: input.answer, month: input.month, cents: input.cents, at: ledger.at, by: principal };
  await save(tx, ledger, principal);
  return null;
}

export function waitingView(ledger: AgentLedger, waiting: WaitingRun): AnalysisWaiting {
  const decision = decideRun(ledger, waiting.workflowId, waiting.request);
  const answer = answerNow(ledger, waiting);
  return {
    workflowId: waiting.workflowId, retryOf: retryOf(waiting.request), requestedAt: waiting.requestedAt,
    reason: decision.kind === "start" ? "room" : decision.reason, month: ledger.month.key, nextMonthAt: ledger.month.end,
    extra: decision.kind === "ask" ? { cents: decision.cents, answer: answer?.value ?? null } : null,
  };
}

export const waitingRuns = (ledger: AgentLedger): AnalysisWaiting[] => ledger.waiting
  .filter(item => ledger.workflows.get(item.workflowId)?.enabled).map(item => waitingView(ledger, item));

/** The waiting runs that fit together now: checks first, then repeats, then
 * improvements, each group in the order it was asked for. */
export function waitingRunsThatFit(ledger: AgentLedger): WaitingRun[] {
  const enabled = ledger.waiting.filter(item => ledger.workflows.get(item.workflowId)?.enabled);
  const rank = (item: WaitingRun) => AGENT_WORK_ORDER.indexOf(kindOf(item, ledger.workflows.get(item.workflowId)!));
  let used = ledger.capacity.used;
  return enabled.sort((a, b) => rank(a) - rank(b) || a.requestedAt.localeCompare(b.requestedAt)).filter(item => {
    const decision = decideRun({ ...ledger, capacity: { ...ledger.capacity, used } }, item.workflowId, item.request);
    if (decision.kind !== "start") return false;
    const allowed = decision.usesAllowance ? answerNow(ledger, item)!.cents : 0;
    used += Math.max(0, centsOf(ledger, item.request, SIZE[ledger.workflows.get(item.workflowId)!.template]) - allowed);
    return true;
  });
}
