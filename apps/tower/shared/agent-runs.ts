import type { AnalysisResult, AnalysisRunSource } from "./analysis-workflows";

/** How long after an agent last opened its work Notice still calls it current.
 * Notice hears from an agent only when it calls, so silence proves nothing. */
export const AGENT_SILENT_MS = 60 * 60_000;
/** Ntasks records a change to a task, not each step of the work, so a task may
 * go longer without one before Notice stops calling it current. */
export const TASK_SILENT_MS = 24 * 60 * 60_000;
export const MAX_DIRECTION = 1_000;

/** Who may finish a run. `replaced`: a retry took its place and nobody may. */
export type RunHolder = "agent" | "person" | "replaced";
export const RUN_ACTIONS = ["stop", "take-over", "hand-over"] as const;
export type RunAction = typeof RUN_ACTIONS[number];

/** One connected agent: a client acting for the person who allowed it. */
export interface RunAgent { clientId: string; principalId: string }
export interface RunEvent {
  at: number;
  kind: RunAction | "opened" | "replaced";
  /** The assignment in force once this happened. */
  assignment: number;
  by: string;
  clientId?: string;
  direction?: string;
}

/** What people decided about one run, and when its agent last called.
 * `assignment` rises whenever the work changes hands. Every write names the one
 * it was made under, so a session that began earlier can no longer finish it. */
export interface RunControl {
  assignment: number;
  holder: RunHolder;
  /** The one agent that may finish it, or null for any that may review. */
  agent: RunAgent | null;
  direction: string | null;
  stop: { at: number; by: string } | null;
  /** The last call from an agent under this assignment. */
  seen: (RunAgent & { at: number }) | null;
  /** The last call under an earlier assignment that nobody confirmed ended. */
  earlier: (RunAgent & { at: number }) | null;
  replacedBy: string | null;
  events: RunEvent[];
}
export const newRunControl = (): RunControl => ({
  assignment: 1, holder: "agent", agent: null, direction: null, stop: null, seen: null, earlier: null, replacedBy: null, events: [],
});

const EVENTS_KEPT = 50;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const time = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value < 8e15;
const text = (value: unknown, max: number) => typeof value === "string" && value.length > 0 && value.length <= max;
const agent = (value: unknown) => value === null || record(value) && text(value.clientId, 512) && text(value.principalId, 128);
const call = (value: unknown) => value === null || agent(value) && time((value as Record<string, unknown>).at);

/** A saved control that this release can read in full. Anything else is refused
 * rather than read as an open run. */
export function isRunControl(value: unknown): value is RunControl {
  return record(value) && Number.isSafeInteger(value.assignment) && (value.assignment as number) >= 1
    && ["agent", "person", "replaced"].includes(value.holder as string) && agent(value.agent)
    && (value.direction === null || text(value.direction, MAX_DIRECTION))
    && (value.stop === null || record(value.stop) && time(value.stop.at) && text(value.stop.by, 128))
    && call(value.seen) && call(value.earlier) && (value.replacedBy === null || text(value.replacedBy, 64))
    && Array.isArray(value.events) && value.events.every(event => record(event) && time(event.at)
      && [...RUN_ACTIONS, "opened", "replaced"].includes(event.kind as RunAction) && Number.isSafeInteger(event.assignment) && text(event.by, 128));
}

const same = (left: RunAgent | null, right: RunAgent) => left?.clientId === right.clientId && left.principalId === right.principalId;
const withEvent = (control: RunControl, event: Omit<RunEvent, "assignment">): RunControl =>
  ({ ...control, events: [...control.events, { ...event, assignment: control.assignment }].slice(-EVENTS_KEPT) });
/** The work changes hands: the next assignment starts with no stop request and
 * no call of its own, and keeps who called last under the earlier one. */
const next = (control: RunControl, change: Partial<RunControl>): RunControl =>
  ({ ...control, assignment: control.assignment + 1, agent: null, direction: null, stop: null, seen: null, earlier: control.seen ?? control.earlier, ...change });

export type RunCommand =
  | { action: "stop" }
  | { action: "take-over" }
  | { action: "hand-over"; direction: string | null; agent: RunAgent | null };

/** The run after a person's decision, or null where it changes nothing they
 * could still mean: a stop for work no agent holds, or any change to a replaced run. */
export function applyRunCommand(control: RunControl, command: RunCommand, by: string, at: number): RunControl | null {
  if (control.holder === "replaced") return null;
  if (command.action === "stop") {
    if (control.holder !== "agent") return null;
    return control.stop ? control : withEvent({ ...control, stop: { at, by } }, { at, by, kind: "stop" });
  }
  if (command.action === "take-over") {
    return control.holder === "person" ? null : withEvent(next(control, { holder: "person" }), { at, by, kind: "take-over" });
  }
  const { direction, agent } = command;
  return withEvent(next(control, { holder: "agent", direction, agent }), { at, by, kind: "hand-over",
    ...(direction ? { direction } : {}), ...(agent ? { clientId: agent.clientId } : {}) });
}
export function replaceRun(control: RunControl, by: string, replacedBy: string, at: number): RunControl {
  return withEvent(next(control, { holder: "replaced", replacedBy }), { at, by, kind: "replaced" });
}

/** Every agent that opened the work under the current assignment. */
const openers = (control: RunControl): RunEvent[] => control.events.filter(event => event.kind === "opened" && event.assignment === control.assignment);
const opened = (control: RunControl, agent: RunAgent) => openers(control).some(event => event.clientId === agent.clientId && event.by === agent.principalId);

/** The control with this agent's call recorded, or null when it holds no part
 * of the work or called moments ago. After a stop request only the agent it was
 * meant for is noted, so a newcomer cannot answer in its place. */
export function noteAgentCall(control: RunControl, agent: RunAgent, at: number): RunControl | null {
  if (control.holder !== "agent" || control.agent && !same(control.agent, agent)) return null;
  const known = same(control.seen, agent);
  if (known && at - control.seen!.at < 60_000 || control.stop && control.seen && !known) return null;
  const seen = { ...control, seen: { clientId: agent.clientId, principalId: agent.principalId, at } };
  return opened(control, agent) ? seen : withEvent(seen, { at, by: agent.principalId, kind: "opened", clientId: agent.clientId });
}

export interface RunRefusal { code: string; rule: string }
const REASSIGNED: RunRefusal = { code: "analysis_run_reassigned",
  rule: "This work was handed on after you opened it. Stop work on it. Read the run again to see whether it is still yours." };
const STOPPING: RunRefusal = { code: "analysis_run_stop_requested",
  rule: "A person asked for this work to stop. Stop now, then submit the outcome failed under the same assignment to confirm that you stopped." };
const PAUSED: RunRefusal = { code: "agent_work_paused",
  rule: "A person paused agent work here. Stop until they resume it, then submit again." };

/** Why an agent may not finish this run, or null when it may. A stop request
 * leaves one answer open: confirmation from the agent that was working on it. */
export function agentRefusal(control: RunControl, paused: boolean, write: { assignment: number; agent: RunAgent; outcome: unknown }): RunRefusal | null {
  if (control.holder !== "agent" || control.assignment !== write.assignment || control.agent && !same(control.agent, write.agent)) return REASSIGNED;
  if (control.stop) {
    if (control.seen && !same(control.seen, write.agent)) return REASSIGNED;
    return write.outcome === "failed" ? null : STOPPING;
  }
  return paused ? PAUSED : null;
}
/** Why a run cannot become a task for an agent now. One that a person holds can:
 * they may be asking a colleague. */
export function assignRefusal(control: RunControl, paused: boolean): RunRefusal | null {
  return control.holder === "replaced" ? REASSIGNED : control.stop ? STOPPING : paused ? PAUSED : null;
}
/** A person takes the work over before finishing it under a stop request, so
 * that request never reads as answered by someone else. */
export function personRefusal(control: RunControl, assignment: number): RunRefusal | null {
  if (control.holder === "replaced" || control.assignment !== assignment) return { code: "analysis_run_reassigned", rule: "This run changed hands. Refresh it first." };
  return control.stop ? { code: "analysis_run_stop_requested", rule: "Take this run over before recording a result." } : null;
}

/** What an agent reads beside a run: the assignment to submit under and what a
 * person asked for. */
export function agentBrief(control: RunControl, paused: boolean, agent: RunAgent, finished: boolean) {
  const refusal = finished ? null : agentRefusal(control, paused, { assignment: control.assignment, agent, outcome: null });
  const state = finished ? "finished" : refusal === null ? "open" : refusal === REASSIGNED ? "not-yours" : refusal === STOPPING ? "stop-requested" : "paused";
  const mine = state !== "not-yours" && state !== "finished";
  return { state, assignment: mine ? control.assignment : null, direction: mine ? control.direction : null,
    instruction: finished ? "This run already has a result. Change nothing."
      : state === "not-yours" ? "Another holder has this work. Do not work on it and submit nothing." : refusal?.rule ?? "Submit your result under this assignment." };
}

export interface AgentWorkPause { version: number; all: boolean; products: string[] }
export const isPaused = (pause: Pick<AgentWorkPause, "all" | "products">, products: readonly string[]) =>
  pause.all || products.some(product => pause.products.includes(product));

// --- what a person reads ---------------------------------------------------

/** An agent as this person may see it. Only their own connections are named. */
export interface SeenAgent { clientId: string | null; own: boolean; at: number }
export interface RunControlView {
  assignment: number;
  holder: RunHolder;
  agent: { clientId: string | null; own: boolean } | null;
  direction: string | null;
  stopRequestedAt: number | null;
  seen: SeenAgent | null;
  earlier: SeenAgent | null;
  /** How many agents opened the work under this assignment. */
  openers: number;
  replacedBy: string | null;
  events: { at: number; kind: RunEvent["kind"]; assignment: number; own: boolean; clientId: string | null; direction: string | null }[];
}
export function runControlView(control: RunControl, viewer: string): RunControlView {
  const named = (value: RunAgent) => ({ clientId: value.principalId === viewer ? value.clientId : null, own: value.principalId === viewer });
  const seen = (value: RunControl["seen"]) => value && { ...named(value), at: value.at };
  return { assignment: control.assignment, holder: control.holder, agent: control.agent && named(control.agent), direction: control.direction,
    stopRequestedAt: control.stop?.at ?? null, seen: seen(control.seen), earlier: seen(control.earlier), openers: openers(control).length, replacedBy: control.replacedBy,
    events: control.events.map(event => ({ at: event.at, kind: event.kind, assignment: event.assignment, own: event.by === viewer,
      clientId: event.by === viewer ? event.clientId ?? null : null, direction: event.direction ?? null })) };
}

export interface AgentRun {
  id: string;
  workflowId: string;
  workflowEnabled: boolean;
  name: string;
  purpose: string;
  products: string[];
  source: AnalysisRunSource;
  retryOf: string | null;
  createdAt: string;
  completedAt: string | null;
  outcome: AnalysisResult["outcome"] | null;
  summary: string | null;
  findings: number;
  /** Report readings saved with the run, the only ones a finding may cite. */
  evidence: number;
  finishedBy: { kind: "agent" | "person"; clientId: string | null; own: boolean } | null;
  taskId: string | null;
  control: RunControlView;
  mayPublish: false;
}
/** An outcome check that names a task: Notice's own later reading, apart from
 * anything the agent said when it closed the task. */
export interface TaskCheck {
  taskId: string;
  asset: string;
  outcome: "ship_confirmed" | "kill_confirmed" | "inconclusive" | "unmeasurable" | null;
  at: string;
}
export interface AgentWorkResponse {
  generatedAt: string;
  runs: AgentRun[];
  /** Whether runs were left out: older ones without a result, older finished
   * ones, and ones whose saved decisions this release cannot read. */
  more: { open: boolean; finished: boolean; unread: boolean };
  checks: TaskCheck[];
  pause: AgentWorkPause;
}

export type WorkState = "running" | "completed" | "errored" | "working" | "stale" | "waiting" | "paused" | "yours" | "decision" | "blocked" | "stop-requested"
  | "stopped" | "reported" | "failed" | "replaced" | "verified" | "missed" | "unknown";
export type WorkGroup = "active" | "waiting" | "stalled" | "finished";
export const WORK_STATES: Readonly<Record<WorkState, { group: WorkGroup; label: string }>> = {
  running: { group: "active", label: "Running in Notice" },
  working: { group: "active", label: "Reported in progress" },
  yours: { group: "active", label: "Taken over by a person" },
  "stop-requested": { group: "active", label: "Stop requested" },
  waiting: { group: "waiting", label: "Waiting for an agent" },
  paused: { group: "waiting", label: "Paused" },
  decision: { group: "waiting", label: "Waiting for you" },
  blocked: { group: "waiting", label: "Blocked" },
  stale: { group: "stalled", label: "No recent report" },
  unknown: { group: "stalled", label: "Status unknown" },
  stopped: { group: "finished", label: "Confirmed stopped" },
  reported: { group: "finished", label: "Reported finished" },
  failed: { group: "finished", label: "Reported unfinished" },
  replaced: { group: "finished", label: "Replaced by a retry" },
  completed: { group: "finished", label: "Finished in Notice" },
  errored: { group: "finished", label: "Failed in Notice" },
  verified: { group: "finished", label: "Verified by Notice" },
  missed: { group: "finished", label: "Checked: missed its target" },
};

/** Only the agent working on it can confirm a stop, and only for itself: where
 * two opened the work, one answer does not end both. Silence, a lost connection
 * and a person's own decision never count as one. */
export function runState(run: Pick<AgentRun, "outcome" | "finishedBy" | "control" | "products">, pause: Pick<AgentWorkPause, "all" | "products">, now: number): WorkState {
  const { control } = run;
  if (run.outcome) {
    if (control.stopRequestedAt !== null && run.outcome === "failed" && run.finishedBy?.kind === "agent" && control.openers <= 1) return "stopped";
    return run.outcome === "failed" ? "failed" : "reported";
  }
  if (control.holder === "replaced") return "replaced";
  if (control.stopRequestedAt !== null) return "stop-requested";
  if (control.holder === "person") return "yours";
  if (isPaused(pause, run.products)) return "paused";
  if (!control.seen) return "waiting";
  // A call dated ahead of this clock says nothing about now.
  const silent = now - control.seen.at;
  return silent < 0 || silent > AGENT_SILENT_MS ? "stale" : "working";
}
/** A closed task is the agent's report until an outcome check settles it. A
 * check without a verdict settles nothing. */
export function closedTaskState(check: Pick<TaskCheck, "outcome"> | undefined): WorkState {
  return check?.outcome === "ship_confirmed" ? "verified" : check?.outcome === "kill_confirmed" ? "missed" : "reported";
}

export type RunControlName = RunAction | "retry";
/** The controls the server will carry out for this run now. */
export function runControls(run: Pick<AgentRun, "outcome" | "control" | "workflowEnabled">): RunControlName[] {
  const { control } = run;
  const retry: RunControlName[] = run.workflowEnabled ? ["retry"] : [];
  if (run.outcome) return run.outcome === "failed" ? retry : [];
  if (control.holder === "replaced") return [];
  if (control.holder === "person") return ["hand-over", ...retry];
  return [...(control.stopRequestedAt === null ? ["stop" as const] : []), "take-over", "hand-over", ...retry];
}
