import { actorIdentity } from "@notice-cx/ntasks-ui/actors";
import { TASK_BLOCKING_DEPENDENCIES } from "@noticeos/contract/task-gate";
import { TASK_RESOLUTION_LABELS } from "@noticeos/contract/task-resolution";
import { closedTaskState, runState, TASK_SILENT_MS, WORK_STATES, type AgentRun, type AgentWorkResponse, type SeenAgent,
  type TaskCheck, type WorkGroup, type WorkState } from "@shared/agent-runs";
import { tasksOutdated } from "@shared/task-age";
import type { WorkItem, WorkPayload, WorkProject } from "@shared/work";
import type { WorkflowsPayload } from "@shared/workflows";
import { taskPath } from "@/lib/task-path";
import { analysisWorkflowHref } from "@/routes/workflows/analysis-workflow-links";

/** One piece of work, whoever does it. */
export interface WorkEntry {
  key: string;
  kind: "run" | "task" | "notice";
  state: WorkState;
  title: string;
  /** Who does it, or null when Notice has heard from nobody. */
  who: string | null;
  products: readonly string[];
  /** The last thing Notice knows happened, and what it was. */
  at: number | null;
  atLabel: string;
  /** How long ago that was, on the clock that recorded it. */
  age: number | null;
  facts: readonly { label: string; value: string }[];
  /** What a person should know before trusting the state. */
  notes: readonly string[];
  next: string;
  href: string;
  linkLabel: string;
  run?: AgentRun;
}

/** The unanswered request that holds a blocked task up, where one is listed. */
export function blockingDecision(project: Pick<WorkProject, "waiting">, item: WorkItem): WorkItem | undefined {
  return item.status !== "blocked" ? undefined : project.waiting?.find(entry =>
    !entry.closedAt && entry.status !== "closed" && !entry.choice && item.dependencies?.some(edge =>
      edge.id === entry.id && edge.status !== "closed" && TASK_BLOCKING_DEPENDENCIES.includes(edge.type)));
}

const CANNOT_PUBLISH = "Cannot publish. Notice gives no connected agent that permission.";
const instant = (value: string | null | undefined) => { const at = Date.parse(value ?? ""); return Number.isFinite(at) ? at : null; };

const RUN_NEXT: Partial<Record<WorkState, string>> = {
  waiting: "Give it to an agent, or open the run and record a result yourself.",
  working: "Wait for the result, or change who does it.",
  stale: "Check the agent’s own app. Then take the work over or hand it on.",
  paused: "Resume agent work when it may continue.",
  yours: "Record a result on the run, or hand the work to an agent.",
  "stop-requested": "Stop the agent in its own app as well. If it cannot answer, take the work over.",
  stopped: "Nothing. The work ended without a result.",
  failed: "Read why it ended, then retry it.",
  replaced: "Follow the run that replaced it.",
};

function runEntry(run: AgentRun, pause: AgentWorkResponse["pause"], now: number, nameOf: (agent: Omit<SeenAgent, "at">) => string, connected: (agent: SeenAgent) => boolean): Omit<WorkEntry, "age"> {
  const state = runState(run, pause, now);
  const { control } = run;
  const { seen, earlier } = control;
  const person = (own: boolean) => own ? "You" : "Another person";
  const taken = control.events.findLast(event => event.kind === "take-over");
  const holder = control.agent ?? seen;
  const who = run.finishedBy ? run.finishedBy.kind === "person" ? person(run.finishedBy.own) : nameOf(run.finishedBy)
    : control.holder === "person" ? person(taken?.own ?? false) : holder ? nameOf(holder) : null;
  const open = run.outcome === null && control.holder !== "replaced";
  const notes = [
    state === "stop-requested" ? "Notice refuses every result except confirmation that the agent stopped. That confirmation has not arrived." : null,
    state === "failed" && control.stopRequestedAt !== null ? "More than one agent opened this work, and only one confirmed that it stopped." : null,
    open && seen && !connected(seen) ? `${nameOf(seen)} is disconnected, so Notice refuses its calls. That does not confirm that it stopped.` : null,
    open && earlier ? `${nameOf(earlier)} opened an earlier assignment and may still be running. Notice refuses its results.` : null,
    open && run.taskId && control.assignment > 1 ? "Its task in Ntasks still has its earlier assignee. Change that in Ntasks too." : null,
    control.direction && open ? `Direction for the agent: ${control.direction}` : null,
    state === "paused" && control.agent === null && !seen ? "No agent has opened it yet." : null,
  ];
  const checks = run.outcome === "findings" ? "Notice checked that every finding cites a saved reading. Nobody has verified the findings."
    : run.outcome ? "Notice checked the result’s format only." : "None yet.";
  const [at, atLabel] = run.completedAt ? [instant(run.completedAt), "Ended"] : control.holder === "person" && taken ? [taken.at, "Taken over"] : seen ? [seen.at, "Opened"] : [instant(run.createdAt), "Created"];
  return { key: `run:${run.id}`, kind: "run", state, title: run.name, who, products: run.products, at, atLabel,
    facts: [
      { label: "Purpose", value: run.purpose || "Not recorded" },
      ...(run.summary ? [{ label: "Reported result", value: run.summary }] : []),
      { label: "Changed files", value: "None. This work only reads saved reports." },
      { label: "Evidence", value: run.evidence === 1 ? "1 report saved with the run" : `${run.evidence} reports saved with the run` },
      { label: "Checks", value: checks },
      { label: "Approval limits", value: CANNOT_PUBLISH },
      { label: "Spending", value: "Not reported to Notice" },
    ],
    notes: notes.filter(note => note !== null),
    next: state === "waiting" && run.taskId ? "Its task is filed in Ntasks. Check that an agent has picked it up."
      : state === "reported" ? run.outcome === "findings" ? "Review the findings and decide what to do." : "Nothing. The agent recommends no change."
      : state === "failed" && !run.workflowEnabled ? "Resume the paused workflow, then retry it." : RUN_NEXT[state] ?? "Open the run.",
    href: analysisWorkflowHref(run.workflowId, control.replacedBy ?? run.id), linkLabel: control.replacedBy ? "Open the replacement" : "Open run", run };
}

const CHECK_WORDS: Record<NonNullable<TaskCheck["outcome"]>, string> = {
  ship_confirmed: "met its target", kill_confirmed: "missed its target", inconclusive: "ended without a clear answer", unmeasurable: "could not be measured",
};
const checkWords = (check: TaskCheck | undefined) => !check ? "Notice has no outcome check for this task."
  : `Notice’s outcome check on ${check.asset} ${check.outcome ? CHECK_WORDS[check.outcome] : "has not finished"}.`;

function taskEntry(project: WorkProject, item: WorkItem, name: string, state: WorkState, check: TaskCheck | undefined): Omit<WorkEntry, "age"> {
  const closed = WORK_STATES[state].group === "finished";
  const decision = state === "decision" ? blockingDecision(project, item) : undefined;
  const evidence = project.recentWork?.find(event => event.kind === "closed" && event.taskId === item.id)?.evidence;
  const resolution = item.resolution && item.resolution !== "done" ? TASK_RESOLUTION_LABELS[item.resolution] : null;
  return { key: `task:${project.asset}/${item.id}`, kind: "task", state, title: item.title, who: name, products: [project.asset],
    at: instant(closed ? item.closedAt : item.updatedAt), atLabel: closed ? "Closed" : "Updated",
    facts: [
      { label: "Purpose", value: item.card?.note ?? "Open the task to read it." },
      ...(resolution ? [{ label: "Closed as", value: resolution }] : []),
      { label: "Changed files", value: "Not reported to Notice" },
      { label: "Evidence", value: evidence ?? (closed ? "Not reported to Notice" : "None yet") },
      { label: "Checks", value: checkWords(check) },
      { label: "Approval limits", value: CANNOT_PUBLISH },
      { label: "Spending", value: "Not reported to Notice" },
    ],
    notes: closed ? [] : ["Notice cannot pause, stop or redirect this agent. Do that in the app running it, and confirm it there. Assign the task to someone else in Ntasks."],
    next: decision ? decision.choices?.question || decision.title
      : state === "blocked" ? "Open the task to see what holds it up."
        : state === "unknown" ? "Check the agent’s app before starting the same work again."
          : state === "stale" ? "Check the agent’s app, then reassign the task if it stopped."
            : state === "missed" ? "Decide whether to undo or change it." : closed ? "Nothing." : "Wait, or open the task to follow it.",
    href: taskPath(decision?.id ?? item.id, project.asset), linkLabel: decision ? "Review decision" : "Open task" };
}

/** `runs` holds the tasks that carry a saved run: the run is the entry. */
function taskEntries(work: Pick<WorkPayload, "capturedAt" | "projects">, failed: boolean, checks: ReadonlyMap<string, TaskCheck>, runs: ReadonlySet<string | null>, now: number, customer: boolean): Omit<WorkEntry, "age">[] {
  const captured = instant(work.capturedAt);
  const current = !failed && captured !== null && captured <= now && !tasksOutdated(work.capturedAt, now, customer);
  return work.projects.filter(project => project.ok).flatMap(project => [...(project.blocked ?? []), ...project.inProgress, ...project.recentlyClosed].flatMap(item => {
    const actor = item.assignee && actorIdentity(item.assignee);
    if (!actor || actor.kind !== "agent" || runs.has(item.id)) return [];
    const check = checks.get(item.id), updated = instant(item.updatedAt);
    const state: WorkState | null = item.closedAt || item.status === "closed" ? item.resolution && item.resolution !== "done" ? "failed" : closedTaskState(check)
      : item.status !== "in_progress" && item.status !== "blocked" ? null
        : !current ? "unknown" : item.status === "blocked" ? blockingDecision(project, item) ? "decision" : "blocked"
          : updated === null || updated > now || now - updated > TASK_SILENT_MS ? "stale" : "working";
    return state ? [taskEntry(project, item, actor.name, state, check)] : [];
  }));
}

/** The jobs in which Notice itself uses a connected model. */
const BUILT_IN = "portfolio-brief";
const BUILT_IN_SHOWN = 3;
function noticeEntries(data: Pick<WorkflowsPayload, "workflows">): Omit<WorkEntry, "age">[] {
  const summary = data.workflows.find(({ id }) => id === BUILT_IN);
  return (summary?.runs ?? []).slice(0, BUILT_IN_SHOWN).flatMap(run => {
    const state: WorkState | null = run.state === "succeeded" ? "completed" : run.state === "failed" ? "errored" : run.state === "skipped" ? null
      : run.state === "running" && summary?.active?.id === run.id ? "running" : "unknown";
    return state ? [{ key: `notice:${run.id}`, kind: "notice" as const, state, title: "Portfolio briefing", who: "Notice", products: [],
      at: instant(run.finishedAt ?? run.startedAt), atLabel: run.finishedAt ? "Ended" : "Started",
      facts: [
        { label: "Purpose", value: "Compares saved product and task evidence and writes a cited briefing with the connected model." },
        { label: "Changed files", value: "None. This work only reads saved reports." },
        { label: "Checks", value: "Notice ran this itself and recorded each step." },
        { label: "Approval limits", value: "Cannot publish or change a product." },
        { label: "Spending", value: "Not recorded with the run" },
      ],
      notes: state === "running" ? ["This run cannot be stopped from here. It ends on its own."] : [],
      next: state === "errored" ? run.failure?.action ?? "Open the run to see why it failed." : state === "unknown" ? "Open the run to see how far it got." : "Nothing.",
      href: `/workflows/${BUILT_IN}?run=${encodeURIComponent(run.id)}`, linkLabel: "Open run" }] : [];
  });
}

export const GROUPS: readonly { id: WorkGroup; label: string }[] = [
  { id: "stalled", label: "Stalled" }, { id: "active", label: "Active" }, { id: "waiting", label: "Waiting" }, { id: "finished", label: "Finished" },
];

/** One history of every agent’s work, newest first within each group. */
export function workEntries({ agentWork, readAgo = 0, work, workFailed, workflows, agents, now, customer }: {
  agentWork?: AgentWorkResponse;
  /** How long ago `agentWork` was read. Runs are timed on the server’s clock:
   * this browser’s may differ enough to call a working agent silent. */
  readAgo?: number;
  work?: Pick<WorkPayload, "capturedAt" | "projects">;
  workFailed: boolean;
  workflows?: Pick<WorkflowsPayload, "workflows">;
  /** The signed-in person’s own connections, or undefined until they are read. */
  agents?: readonly { clientId: string; name: string }[];
  now: number;
  /** Whether this is a customer server, where good tasks are older. */
  customer: boolean;
}): Record<WorkGroup, WorkEntry[]> {
  const names = new Map(agents?.map(({ clientId, name }) => [clientId, name]));
  const nameOf = ({ clientId, own }: Omit<SeenAgent, "at">) => own ? names.get(clientId ?? "") ?? (agents ? "A disconnected agent" : "Your agent") : "Another person’s agent";
  const connected = ({ clientId, own }: SeenAgent) => !own || !agents || names.has(clientId ?? "");
  const checks = new Map(agentWork?.checks.map(check => [check.taskId, check]));
  const serverNow = agentWork ? Date.parse(agentWork.generatedAt) + Math.max(0, readAgo) : now;
  const aged = (clock: number) => (entry: Omit<WorkEntry, "age">): WorkEntry => ({ ...entry, age: entry.at === null ? null : Math.max(0, clock - entry.at) });
  const entries = [
    ...(agentWork?.runs.map(run => runEntry(run, agentWork.pause, serverNow, nameOf, connected)).map(aged(serverNow)) ?? []),
    ...(work ? taskEntries(work, workFailed, checks, new Set(agentWork?.runs.map(({ taskId }) => taskId)), now, customer).map(aged(now)) : []),
    ...(workflows ? noticeEntries(workflows).map(aged(now)) : []),
  ].sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  return Object.fromEntries(GROUPS.map(({ id }) => [id, entries.filter(({ state }) => WORK_STATES[state].group === id)])) as Record<WorkGroup, WorkEntry[]>;
}
