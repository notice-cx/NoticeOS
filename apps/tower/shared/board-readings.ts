import { actorIdentity, actorKey, modelIdentity } from "@noticeos/contract/actor-names";
import { TASK_BLOCKING_DEPENDENCIES } from "@noticeos/contract/task-gate";
import type { AssetOperatorPosture } from "./asset-detail";
import type { WorkItem, WorkProject, WorkWeeks } from "./work";
import {
  unreadOperatorPosture, wallDecisionAsk, type OperatorPosture, type WallAgents,
  type WallAgentStanding, type WallDecision, type WallNextUp, type WallWorking,
  type WallAttentionTasks, type WorkSummary,
} from "./wall";

// Both the persisted task snapshot and a complete in-memory board can answer
// these questions without importing any store or server code in the browser.
type SnapshotProject = Pick<WorkProject,
  "asset" | "ok" | "counts" | "priorities" | "ready" | "waiting" | "inProgress" |
  "blocked" | "workers" | "recentWork"
> & {
  waitingUrgent: number | null;
  attentionTasks?: { items: (WorkItem & { decision: boolean })[]; complete: boolean };
};

export interface TaskReading {
  capturedAt: string;
  projects: SnapshotProject[];
}

/** Portfolio-wide human intervention from the same photograph that feeds each
 * card's work shape. Partial reads preserve their known lower bound and expose
 * the missing coverage; they never collapse to an exact zero. */
export function snapshotNeedsYou(snapshot: TaskReading | null): OperatorPosture {
  if (!snapshot) {
    return unreadOperatorPosture();
  }

  let waiting = 0;
  let urgent = 0;
  let measuredProjects = 0;
  let urgentMeasuredProjects = 0;
  for (const project of snapshot.projects) {
    if (!project.ok) continue;
    if (project.counts.waiting === null) {
      // One half of the operator read may still have answered. Its bounded
      // rows are a lower bound, never proof this project's inbox was measured.
      waiting += project.waiting.length;
      urgent += project.waiting.filter((item) => item.issueType === "gate" || item.priority <= 1).length;
      continue;
    }
    waiting += project.counts.waiting;
    measuredProjects += 1;
    if (project.waitingUrgent !== null) {
      urgent += project.waitingUrgent;
      urgentMeasuredProjects += 1;
    }
  }

  return {
    waiting,
    urgent,
    measuredProjects,
    urgentMeasuredProjects,
    projectCount: snapshot.projects.length,
    capturedAt: snapshot.capturedAt,
  };
}

/** The asset page's one trustworthy answer to "does this asset need me?".
 *
 * `counts.waiting` alone is not sufficient: the long-running local poller can
 * predate the blocker-aware inbox correction while still writing that field.
 * `waitingUrgent` arrived with the corrected contract, so it is the generation
 * marker. New partial reads omit both exact counts but preserve known rows;
 * legacy exact-count/no-urgency lists still cannot prove actionable items.
 */
export function snapshotInbox(snapshot: TaskReading | null, asset: string): AssetOperatorPosture {
  const project = snapshot?.projects.find((entry) => entry.asset === asset);
  const measured =
    project?.ok === true &&
    project.counts.waiting !== null &&
    project.waitingUrgent !== null;
  return {
    capturedAt: snapshot?.capturedAt ?? null,
    waiting: measured ? project.counts.waiting : null,
    urgent: measured ? project.waitingUrgent : null,
    items: project?.ok === true && (measured || project.counts.waiting === null) ? project.waiting : [],
  };
}

/**
 * Each asset's open work, keyed by asset id, from the same newest snapshot the
 * Tasks page reads. A project the poller could not read
 * (`ok: false`) is absent, not zeroed, and an asset with no entry never lands
 * in the map; both become `work: null` on the card. There is no path here
 * that produces a zero the store did not observe. A count the poller did not
 * measure travels as null and is dropped one chip at a time rather than
 * costing the asset its whole widget.
 */
export function cardWorkOf(snapshot: TaskReading | null, weeks: ReadonlyMap<string, WorkWeeks> = new Map()): Map<string, WorkSummary> {
  const out = new Map<string, WorkSummary>();
  if (!snapshot) return out;
  for (const project of snapshot.projects) {
    if (!project.ok) continue;
    const { open, highPriority, inProgress, blocked, closedRecent } = project.counts;
    const week = weeks.get(project.asset);
    out.set(project.asset, {
      open,
      highPriority,
      inProgress,
      blocked,
      closedRecent,
      priorities: project.priorities,
      capturedAt: snapshot.capturedAt,
      ...(week ? { weeks: week } : {}),
    });
  }
  return out;
}

/** The Agents widget's standings from the newest snapshot: each agent and
 * model's closes and held work summed across the projects read, every
 * spelling of one agent and of one model as one standing. Null until a
 * worker has named a model. */
export function wallAgentsOf(snapshot: TaskReading | null): WallAgents | null {
  if (!snapshot) return null;
  const rows = snapshot.projects.filter((project) => project.ok).flatMap((project) => project.workers ?? []);
  const agents = new Set(rows.filter((row) => row.model !== null).map((row) => actorKey(row.id)));
  if (agents.size === 0) return null;
  const merged = new Map<string, WallAgentStanding>();
  for (const row of rows) {
    const id = actorKey(row.id);
    if (!agents.has(id)) continue;
    const model = modelIdentity(row.model);
    const key = `${id}\0${model?.id ?? model?.name ?? ""}`;
    const entry = merged.get(key) ?? { id, name: actorIdentity(row.id).name, model: model?.name ?? null, closed: 0, inProgress: 0 };
    merged.set(key, { ...entry, closed: entry.closed + row.closedRecent, inProgress: entry.inProgress + row.inProgress });
  }
  const standings = [...merged.values()].sort((a, b) => b.closed - a.closed || b.inProgress - a.inProgress || a.name.localeCompare(b.name));
  return {
    standings: standings.slice(0, WALL_AGENT_ROWS),
    closed: standings.reduce((sum, entry) => sum + entry.closed, 0),
    inProgress: standings.reduce((sum, entry) => sum + entry.inProgress, 0),
    capturedAt: snapshot.capturedAt,
  };
}
/** The most standings a Wall's Agents widget draws. */
export const WALL_AGENT_ROWS = 6;

/** The most decisions and held tasks Next up lists. */
export const WALL_NEXT_DECISIONS = 5;
export const WALL_NEXT_WORKING = 3;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** Whole units since an instant, or null when there is no readable instant. */
function wholeSince(at: string | null | undefined, nowMs: number, unitMs: number): number | null {
  const parsed = Date.parse(at ?? "");
  return Number.isFinite(parsed) ? Math.max(0, Math.floor((nowMs - parsed) / unitMs)) : null;
}

/** Which of two inbox rows blocks more: a gate, then the higher priority, then
 * the older filing; a row with no filing date ranks after one with a date. */
function blocksFirst(a: WorkItem, b: WorkItem): number {
  const gate = Number(b.issueType === "gate") - Number(a.issueType === "gate");
  if (gate !== 0) return gate;
  if (a.priority !== b.priority) return a.priority - b.priority;
  const filed = (item: WorkItem) => {
    const parsed = Date.parse(item.createdAt ?? "");
    return Number.isFinite(parsed) ? parsed : Infinity;
  };
  return filed(a) - filed(b);
}

/**
 * How many open, unparked tasks the project's lists hold that wait on the
 * decision: null when the decision's row records no links, as a snapshot an
 * older poller wrote does. The lists are the snapshot's first rows, so a task
 * waiting on it that the snapshot does not list is not counted.
 */
function holdsOf(project: SnapshotProject, decision: WorkItem): number | null {
  if (decision.dependencies === undefined) return null;
  const open = new Map([...project.waiting, ...project.ready, ...project.inProgress, ...(project.blocked ?? [])]
    .map((item) => [item.id, item]));
  return [...open.values()].filter((item) => item.id !== decision.id && item.issueType !== "gate"
    && item.status !== "closed" && item.status !== "deferred"
    && (item.dependencies ?? []).some((edge) => edge.id === decision.id && TASK_BLOCKING_DEPENDENCIES.includes(edge.type))).length;
}

/**
 * Next up from the newest snapshot: the operator's decisions across every
 * project read, and the work held now. Each project's `waiting` list is
 * already most-blocking first, so the projects are merged by their heads and
 * no project's own order is changed.
 */
export function wallNextUpOf(snapshot: TaskReading | null, now: Date): WallNextUp | null {
  if (!snapshot) return null;
  const nowMs = now.getTime();
  const read = snapshot.projects.filter((project) => project.ok);

  const queues = read.map((project) => ({ project, items: [...project.waiting] }));
  const decisions: WallDecision[] = [];
  while (decisions.length < WALL_NEXT_DECISIONS) {
    let next: (typeof queues)[number] | null = null;
    for (const queue of queues) {
      const head = queue.items[0];
      if (head && (next === null || blocksFirst(head, next.items[0]!) < 0)) next = queue;
    }
    const item = next?.items.shift();
    if (!next || !item) break;
    decisions.push({
      id: item.id,
      title: item.title,
      asset: next.project.asset,
      ask: wallDecisionAsk(item),
      ageDays: wholeSince(item.createdAt, nowMs, DAY_MS),
      releases: holdsOf(next.project, item),
    });
  }
  const ages = read.flatMap((project) => project.waiting)
    .map((item) => wholeSince(item.createdAt, nowMs, DAY_MS))
    .filter((age): age is number => age !== null);

  const working: WallWorking[] = read.flatMap((project) => project.inProgress.map((item) => {
    // The newest claim of this task the snapshot's recent work recorded.
    const claim = (project.recentWork ?? [])
      .filter((event) => event.kind === "claimed" && event.taskId === item.id)
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
    return {
      id: item.id,
      title: item.title,
      asset: project.asset,
      who: item.assignee ?? claim?.by ?? null,
      sinceHours: wholeSince(claim?.at, nowMs, HOUR_MS),
      urgent: item.priority <= 1,
    };
  }));
  // Stable: rows that tie keep the snapshot's order.
  working.sort((a, b) =>
    Number(b.urgent) - Number(a.urgent) || (b.sinceHours ?? -1) - (a.sinceHours ?? -1));

  return {
    decisions,
    oldestAgeDays: ages.length > 0 ? Math.max(...ages) : null,
    working: working.slice(0, WALL_NEXT_WORKING),
    capturedAt: snapshot.capturedAt,
  };
}

/** Complete attention rows come from the snapshot's uncapped derivation.
 * Older snapshots retain their known rows without claiming full coverage. */
export function wallAttentionTasksOf(snapshot: TaskReading | null): WallAttentionTasks {
  const items: WallAttentionTasks['items'] = [];
  let measuredProjects = 0;
  const ids = new Set<string>();
  for (const project of snapshot?.projects ?? []) {
    if (!project.ok) continue;
    if (project.attentionTasks?.complete) measuredProjects++;
    const decisions = new Set(project.waiting.map(item => item.id));
    const rows = project.attentionTasks?.items ?? [...project.ready, ...project.inProgress, ...(project.blocked ?? []), ...project.waiting]
      .map(item => ({ ...item, decision: decisions.has(item.id) }));
    for (const item of rows) {
      if (ids.has(item.id) || item.status === 'closed' || item.status === 'deferred' || item.issueType === 'epic'
        || (!item.decision && item.priority > 1)) continue;
      ids.add(item.id);
      items.push({ id: item.id, title: item.title, asset: project.asset, priority: item.priority,
        ask: item.decision ? wallDecisionAsk(item) : null, updatedAt: item.updatedAt });
    }
  }
  return { items, capturedAt: snapshot?.capturedAt ?? null, measuredProjects, projectCount: snapshot?.projects.length ?? 0 };
}
