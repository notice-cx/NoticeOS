// What Home tells a person who comes back: what changed since they last read
// it, what is still being measured and what waits for their answer. Pure: it
// takes the last visit, the time and reads Home already has, and starts none
// of its own. Every group comes from the newest reads, so a problem or request
// somebody dealt with is not in it, and a read that failed, is old or left a
// project out is named in `gaps` instead of passing for "nothing happened".

import { TASK_BLOCKING_DEPENDENCIES } from "@noticeos/contract/task-gate";
import type { TaskResolution } from "@noticeos/contract/task-resolution";
import { isRetired } from "./asset-setup";
import { TASKS_CLOSED_WINDOW_DAYS } from "./tasks";
import type { AssetCard, AttentionItem, CardWatches } from "./wall";
import { countOpenChecks, openCheckTiming, type OpenCheckCounts, type OpenCheckTiming } from "./watch-windows";
import type { WorkItem, WorkPayload, WorkProject } from "./work";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** A person who was here less than this ago has not been away. */
export const RETURN_AFTER_MS = 4 * HOUR_MS;
/** While a person uses Home, their last visit moves at most this often. */
export const VISIT_STEP_MS = HOUR_MS;

/** An open request, as Home orders them. */
export interface DecisionRow {
  item: WorkItem;
  asset: string;
  project: string;
}

/** One open problem, as Home lists them. */
export interface ProblemRow {
  key: string;
  severity: "error" | "warn";
  site: string;
  line: string;
  since: string | null;
  conditions: readonly string[];
  flagId?: number;
}

export type RecapProduct = Pick<AssetCard, "id" | "displayName" | "status" | "watches">;

// --- the task read ------------------------------------------------------------

/** Whether the task read can speak for now. `never`: no task was ever read.
 * The page says when a read is `old`: how often it reads decides that. */
export type TaskReading = "current" | "stale" | "failed" | "never";

export function taskReading(work: WorkPayload | undefined, failed: boolean, old: boolean): TaskReading {
  if (failed) return "failed";
  if (!work?.capturedAt) return "never";
  return old ? "stale" : "current";
}

const after = (at: string | null | undefined, sinceMs: number) => Date.parse(at ?? "") > sinceMs;

/** The tasks of one project that closed since an instant. The read lists only
 * a project's newest closes, so when the list does not reach back that far the
 * daily counts answer: exactly when every day since is counted and none closed
 * on the day of the visit, else as a lower bound. */
function closedSince(project: WorkProject, sinceMs: number, capturedAt: string): { items: WorkItem[]; count: number; exact: boolean } {
  const items = project.recentlyClosed.filter((item) => after(item.closedAt, sinceMs));
  const reachesBack = project.recentlyClosed.some((item) => Date.parse(item.closedAt ?? "") <= sinceMs);
  // The read's week opens at midnight UTC, seven days before it was made.
  const readDay = Date.parse(`${capturedAt.slice(0, 10)}T00:00:00.000Z`);
  const week = readDay - TASKS_CLOSED_WINDOW_DAYS * DAY_MS;
  if (reachesBack || (sinceMs >= week && project.recentlyClosed.length >= project.counts.closedRecent)) {
    return { items, count: items.length, exact: true };
  }
  const visitDay = new Date(sinceMs).toISOString().slice(0, 10);
  const days = project.history.closed.filter((day) => day.t >= visitDay);
  const daily = days.reduce((sum, day) => (day.t > visitDay ? sum + day.v : sum), 0);
  const count = Math.max(items.length, sinceMs <= week ? project.counts.closedRecent : 0, daily);
  const everyDay = days.length === Math.round((readDay - Date.parse(`${visitDay}T00:00:00.000Z`)) / DAY_MS) + 1;
  return { items, count, exact: everyDay && count === daily && days.some((day) => day.t === visitDay && day.v === 0) };
}

// --- the recap ----------------------------------------------------------------

export interface ClosedTask {
  id: string;
  title: string;
  asset: string;
  project: string;
  at: string;
  /** How it ended when nothing shipped. */
  resolution?: Exclude<TaskResolution, "done">;
}

export interface AnsweredRequest {
  id: string;
  title: string;
  asset: string;
  by: string;
  label: string;
  at: string;
}

export interface EndedMeasurement {
  asset: string;
  product: string;
  ref: string;
  outcome: NonNullable<NonNullable<CardWatches["latest"]>["outcome"]>;
  at: string;
}

export interface RunningMeasurement {
  asset: string;
  product: string;
  open: number;
  /** The next check, or the overdue one that holds a result back. Null when
   * the product reports how many run but not when they are checked. */
  timing: OpenCheckTiming | null;
  checks: OpenCheckCounts;
}

/** What the recap could not read, said where it would otherwise look quiet. */
export type RecapGap =
  | { kind: "tasks"; reading: Exclude<TaskReading, "current">; asOf: string | null }
  | { kind: "projects"; names: string[] }
  /** No close was read, and the read does not reach back to the visit. */
  | { kind: "closes" }
  | { kind: "products"; asOf: string };

export interface ReturnRecap {
  /** The last visit. */
  since: string;
  changed: {
    /** Newest first. */
    closed: ClosedTask[];
    closedCount: number;
    /** False when more closed than the read can count. */
    closedExact: boolean;
    answered: AnsweredRequest[];
    /** The newest result of each product. */
    ended: EndedMeasurement[];
    /** Problems that began since and are still open. */
    problems: ProblemRow[];
  };
  measuring: RunningMeasurement[];
  /** As of the newest task read; null when no task was ever read. */
  decisions: { rows: (DecisionRow & { isNew: boolean })[]; total: number } | null;
  gaps: RecapGap[];
  /** Nothing changed and nothing was asked since, in what could be read, and
   * every project was read. `gaps` still says what the reads do not reach. */
  quiet: boolean;
}

export interface RecapInputs {
  seenAt: string | null;
  nowMs: number;
  work: WorkPayload | undefined;
  workFailed: boolean;
  /** The tasks are too old to say that nothing came after them. */
  workOld: boolean;
  products: readonly RecapProduct[];
  /** When the product and problem reads were made, and whether the newest failed. */
  productsAt: string;
  productsFailed: boolean;
  problems: readonly ProblemRow[];
  /** The open requests this person has not set aside, in Home's order. */
  decisions: readonly DecisionRow[];
  /** How many more they did set aside. */
  asideCount: number;
}

/** What is being measured now, the products with a late check first. */
export function measurementsRunning(products: readonly RecapProduct[], nowMs: number): RunningMeasurement[] {
  return products.flatMap((product): RunningMeasurement[] => {
    if (isRetired(product.status) || !product.watches?.open) return [];
    const timings = (product.watches.openChecks ?? []).map((check) => openCheckTiming(check, nowMs));
    const checks = countOpenChecks(timings);
    const timing = timings.find((entry) => entry.state === "overdue" && entry.check === "final")
      ?? timings.find((entry) => entry.state === "overdue") ?? timings.find((entry) => entry.state === "timely") ?? timings[0] ?? null;
    return [{ asset: product.id, product: product.displayName, open: product.watches.open, timing, checks }];
  }).sort((a, b) => b.checks.overdue - a.checks.overdue || (a.timing && "days" in a.timing ? a.timing.days : Infinity) - (b.timing && "days" in b.timing ? b.timing.days : Infinity) || a.product.localeCompare(b.product));
}

/** The recap for this visit, or null on a first visit and for a person who was
 * here a short while ago. */
export function returnRecap(inputs: RecapInputs): ReturnRecap | null {
  const { seenAt, nowMs, work } = inputs;
  const sinceMs = Date.parse(seenAt ?? "");
  if (seenAt === null || !Number.isFinite(sinceMs) || nowMs - sinceMs < RETURN_AFTER_MS) return null;

  const reading = taskReading(work, inputs.workFailed, inputs.workOld);
  const projects = work?.capturedAt ? work.projects.filter((project) => project.ok) : [];
  const unreadNames = [...work?.refusedProjects ?? [],
    ...(work?.projects ?? []).filter((project) => !project.ok || project.counts.waiting === null).map((project) => project.name)];
  const gaps: RecapGap[] = [
    ...(reading === "current" ? [] : [{ kind: "tasks" as const, reading, asOf: work?.capturedAt ?? null }]),
    ...(unreadNames.length > 0 ? [{ kind: "projects" as const, names: unreadNames }] : []),
    ...(inputs.productsFailed ? [{ kind: "products" as const, asOf: inputs.productsAt }] : []),
  ];

  const closes = projects.map((project) => ({ project, ...closedSince(project, sinceMs, work!.capturedAt!) }));
  const closedCount = closes.reduce((sum, entry) => sum + entry.count, 0);
  const closedExact = closes.every((entry) => entry.exact);
  if (closedCount === 0 && !closedExact) gaps.push({ kind: "closes" });
  const closed = closes.flatMap(({ project, items }) => items.map((item): ClosedTask => ({
    id: item.id, title: item.title, asset: project.asset, project: project.name, at: item.closedAt!,
    ...(item.resolution && item.resolution !== "done" ? { resolution: item.resolution } : {}),
  }))).sort((a, b) => b.at.localeCompare(a.at));
  const answered = projects.flatMap((project) => (project.recentWork ?? []).flatMap((event): AnsweredRequest[] =>
    event.kind === "chosen" && event.label && after(event.at, sinceMs)
      ? [{ id: event.taskId, title: event.title, asset: project.asset, by: event.by, label: event.label, at: event.at }] : []))
    .sort((a, b) => b.at.localeCompare(a.at));
  const ended = inputs.products.flatMap((product): EndedMeasurement[] => {
    const latest = isRetired(product.status) ? null : product.watches?.latest;
    return latest?.outcome && latest.closedAt && after(latest.closedAt, sinceMs) && Date.parse(latest.closedAt) <= nowMs
      ? [{ asset: product.id, product: product.displayName, ref: latest.ref, outcome: latest.outcome, at: latest.closedAt }] : [];
  }).sort((a, b) => b.at.localeCompare(a.at));
  const problems = inputs.problems.filter((problem) => after(problem.since, sinceMs));

  const rows = inputs.decisions.map((row) => ({ ...row, isNew: after(row.item.createdAt, sinceMs) }));
  const counted = (work?.projects ?? []).reduce((sum, project) => sum + (project.counts.waiting ?? 0), 0);
  return {
    since: seenAt,
    changed: { closed, closedCount, closedExact, answered, ended, problems },
    measuring: measurementsRunning(inputs.products, nowMs),
    decisions: work?.capturedAt ? { rows, total: Math.max(counted - inputs.asideCount, rows.length) } : null,
    gaps,
    quiet: closedCount === 0 && answered.length === 0 && ended.length === 0 && problems.length === 0
      && unreadNames.length === 0 && rows.every((row) => !row.isNew),
  };
}

// --- the visit ----------------------------------------------------------------

/** How far the reads on screen reach: marking Home as read never passes what
 * an old read could show, so the next recap still starts where it stopped.
 * Null when a read failed before it gave any time. */
export function readThrough({ work, workFailed, productsAt }: Pick<RecapInputs, "work" | "workFailed" | "productsAt">): string | null {
  if (!work || (workFailed && !work.capturedAt)) return null;
  // An installation that has never read a task has no task news to lose.
  return work.capturedAt !== null && Date.parse(work.capturedAt) < Date.parse(productsAt) ? work.capturedAt : productsAt;
}

/**
 * What to save when a person uses Home, or null for nothing. Only the person
 * moves their visit: a reload or a refresh never calls this, and while a recap
 * with something in it is open it waits for them to mark it as read.
 */
export function visitToSave(seenAt: string | null, through: string | null, recap: ReturnRecap | null): string | null {
  if (through === null || (recap !== null && !recap.quiet)) return null;
  return seenAt === null || Date.parse(through) - Date.parse(seenAt) >= VISIT_STEP_MS ? through : null;
}

// --- a decision left waiting --------------------------------------------------

export interface TaskLine {
  id: string;
  title: string;
  asset: string;
  project: string;
}

export interface Continuation {
  /** Tasks that wait for the answer, directly or through another task. */
  held: TaskLine[];
  /** False when the read lists only some of them; null when it does not say. */
  heldWhole: boolean | null;
  /** Tasks in progress that wait for no open request. */
  running: TaskLine[];
  /** Tasks in progress the read counts and does not list. */
  runningUnlisted: number;
  /** Tasks in progress whose links the read did not record. */
  unclear: TaskLine[];
  /** Projects whose tasks could not be read. */
  unread: string[];
}

const blocksOn = (item: WorkItem) => (item.dependencies ?? [])
  .filter((edge) => TASK_BLOCKING_DEPENDENCIES.includes(edge.type) && edge.status !== "closed").map((edge) => edge.id);

/**
 * What goes on while `left` stays unanswered, read from the task links alone.
 * `open` is every open request, so work that waits for another one is not said
 * to continue either. Only a current read may be passed: an old one says
 * nothing about what is in progress now.
 */
export function whatContinues(work: WorkPayload, open: readonly DecisionRow[], left: readonly DecisionRow[]): Continuation {
  const projects = work.projects.filter((project) => project.ok);
  const known = new Map<string, { item: WorkItem; line: TaskLine }>();
  const waitsOn = new Map<string, string[]>();
  for (const project of projects) {
    for (const item of [...project.waiting, ...project.ready, ...project.inProgress, ...(project.blocked ?? []), ...project.deferred]) {
      if (known.has(item.id)) continue;
      known.set(item.id, { item, line: { id: item.id, title: item.title, asset: project.asset, project: project.name } });
      for (const id of blocksOn(item)) waitsOn.set(id, [...waitsOn.get(id) ?? [], item.id]);
    }
  }
  const heldBy = (rows: readonly DecisionRow[]) => {
    const found = new Set<string>();
    const queue = rows.map((row) => row.item.id);
    for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
      for (const next of waitsOn.get(id) ?? []) if (!found.has(next)) { found.add(next); queue.push(next); }
    }
    return found;
  };
  const asks = new Set(projects.flatMap((project) => project.waiting.map((item) => item.id)));
  // The read puts the tasks a request holds first, so one listed after them
  // shows that none was left out.
  const whole = (asset: string): boolean | null => {
    const project = projects.find((entry) => entry.asset === asset);
    if (!project?.blocked || project.blocked.some((item) => item.dependencies === undefined)) return null;
    return project.blocked.length >= project.counts.blocked || project.blocked.some((item) => !blocksOn(item).some((id) => asks.has(id)));
  };
  const reach = left.map((row) => whole(row.asset));
  const waiting = heldBy(open);
  const inProgress = projects.flatMap((project) => project.inProgress.filter((item) => !waiting.has(item.id)).map((item) => known.get(item.id)!));
  return {
    held: [...heldBy(left)].map((id) => known.get(id)!)
      .filter(({ item }) => item.issueType !== "gate" && item.status !== "closed" && item.status !== "deferred").map(({ line }) => line),
    heldWhole: reach.includes(null) ? null : reach.every(Boolean),
    running: inProgress.filter(({ item }) => item.dependencies !== undefined).map(({ line }) => line),
    runningUnlisted: projects.reduce((sum, project) => sum + Math.max(0, project.counts.inProgress - project.inProgress.length), 0),
    unclear: inProgress.filter(({ item }) => item.dependencies === undefined).map(({ line }) => line),
    unread: [...work.refusedProjects ?? [], ...work.projects.filter((project) => !project.ok).map((project) => project.name)],
  };
}

/** Why the first of Home's ordered requests comes first: the rule that put it
 * there. Null when nothing competes with it or no rule told them apart. */
export function whyFirst(rows: readonly DecisionRow[]): string | null {
  const [first, next] = rows;
  if (!first || !next) return null;
  const gate = (row: DecisionRow) => row.item.issueType === "gate";
  if (gate(first) !== gate(next)) return "First because approvals that hold up work come before other requests.";
  if (first.item.priority !== next.item.priority) return "First because it has the highest priority.";
  return first.item.updatedAt && first.item.updatedAt !== next.item.updatedAt ? "First because it has gone longest without an update." : null;
}

// --- an interruption ----------------------------------------------------------

/** The alerts someone already works on: the task filed from the alert is in
 * progress and waits for no other task. Only a current read can show that. An
 * alert about several products stays with the person: one task may cover only
 * one of them. */
export function alertsInHand(attention: readonly Pick<AttentionItem, "id" | "handoffTasks" | "members">[], work: WorkPayload): ReadonlySet<number> {
  const active = new Set(work.projects.filter((project) => project.ok).flatMap((project) => project.inProgress)
    .filter((item) => item.assignee !== null && item.dependencies !== undefined && blocksOn(item).length === 0).map((item) => item.id));
  return new Set(attention.filter((alert) => (alert.members?.length ?? 0) < 2 && alert.handoffTasks?.some((task) => task.status === "open" && active.has(task.taskId))).map((alert) => alert.id));
}

/**
 * Whether a problem comes before the person's decisions: something is failing
 * now, so waiting adds to the harm, and nobody is on it. A weekly review past
 * its date harms nothing by itself, so it waits in the list of problems. A
 * recovery that failed always interrupts, whoever is on it.
 */
export function interrupts(problem: Pick<ProblemRow, "key" | "severity" | "conditions" | "flagId">, inHand: ReadonlySet<number>): boolean {
  if (problem.severity !== "error" || /^review-/u.test(problem.key)) return false;
  return problem.conditions.includes("rollback-failure") || problem.flagId === undefined || !inHand.has(problem.flagId);
}
