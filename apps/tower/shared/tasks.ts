// The tasks contract: what the live lane returns, as against the snapshot
// board's `shared/work.ts`. The snapshot is a bounded summary the poller
// POSTs to the store; the live read asks the connected Ntasks for the project
// and hands back the rows unbounded, with the fields a task page needs. It exists only where
// the lane does; a deployed build has `live: false` and keeps the snapshot
// board. `LiveTask` extends `WorkItem` rather than restating it. Tasks are
// coordination state, not signals.

import { actorIdentity, actorKey, modelIdentity } from "@notice-cx/ntasks-ui/actors";
import { recordsClose, TASK_METADATA } from "@noticeos/contract/task-metadata";
import type { TaskCardShipped } from "@noticeos/contract/task-card";
import type { WorkItem } from "./work";

/** Closed history is bounded in time, never sampled by row count. */
export const TASKS_CLOSED_WINDOW_DAYS = 7;
/** The Agents page's closed read: eight weeks, asked for separately so the
 * board's own read stays a week. The task servers refuse a longer one. */
export const TASKS_CLOSED_HISTORY_DAYS = 56;

export { isTaskId } from "@noticeos/contract/deploy-references";

/** One dependency edge, flattened. A board row carries a plain edge and a
 * task's own read the other task's title and status; the lane normalizes both
 * to this. */
export interface TaskDependency {
  /** The task on the other end. */
  id: string;
  /** `blocks`, `parent-child`, `discovered-from`, … — Ntasks's own vocabulary,
   * not an enum: it accepts types this build has never heard of. */
  type: string;
  /** Present only when the read carried it (a task's own read); null on a list row. */
  title: string | null;
  /** The other task's own status, when the read embedded the whole issue
   * (a task's own read); null on a plain edge. A closed blocker is no longer in the
   * way, and the task page has to be able to say so. */
  status: string | null;
  projectId?: string;
  project?: string;
  projectName?: string;
}

/** One task as the lane reads it live: everything `WorkItem` has, plus what
 * a task page and a filterable index need. */
export interface LiveTask extends WorkItem {
  /** Empty string when the task carries none. A project's list read carries
   * these only on a task that waits on the operator; a task's own read
   * (`LiveTaskDetail`) always carries them. */
  description: string;
  acceptance: string;
  labels: string[];
  /** Its place in Next, the list agents take work from first, when that place
   * ends at a time or was set by a plan. Absent from an older Ntasks. */
  nextPlace?: { until: string | null; source: string | null } | null;
  /** Claimable now: Ntasks marked it ready in the same read, which is
   * blocker-aware in a way the stored `status` is not. */
  ready: boolean;
  dependencies: TaskDependency[];
  /** How many comments the task carries. The bodies come from the detail
   * read only. */
  comments: number;
  /** `noticeos_*` handoff metadata when the task was filed from a Tower
   * finding (config/beads.README.md §Handoff metadata), null otherwise. */
  metadata: Record<string, unknown> | null;
  createdAt: string | null;
  /** When somebody claimed it (Ntasks's `startedAt`), null while nobody has.
   * Distinct from `updatedAt`, which any later edit moves. */
  startedAt: string | null;
  /** Why it was closed — the completion evidence, which is the one thing a
   * closed row is for. */
  closeReason: string | null;
  /** `human`, `timer`, `gh:run`, … on an approval task; null on everything
   * else. */
  awaitType: string | null;
  /** The card as it stood when the task first closed as done, which no
   * writer edits; null when it carries none, absent from a row read before
   * shipped cards existed. */
  cardShipped?: TaskCardShipped | null;
}

/** One container task with its all-time child progress (the board's `epics`) —
 * the only honest denominator, since a list read is a window. */
export interface LiveEpic {
  id: string;
  title: string;
  status: string;
  priority: number;
  total: number;
  closed: number;
  /** Ntasks's own judgment that every child is done and the container could be
   * closed. Surfaced rather than re-derived. */
  eligibleForClose: boolean;
}

/** One project's live board. */
export interface LiveTasksPayload {
  /** Current selected-workspace presentation facts. Absent on standalone;
   * IDs in task rows remain the immutable source of attribution. */
  actors?: readonly TaskActor[];
  /** The asset id — the `config/beads.json` project this was read from. */
  project: string;
  prefix: string;
  /** The project's repo path as configured (relative to the repo root). */
  repo: string;
  /** When the lane read Ntasks. Not a snapshot age: this read is live, and the
   * stamp is here so a stale tab can tell. */
  readAt: string;
  /** UTC lower boundary used by the complete closed-task query. Older cached
   * clients may omit it; current lane replies always include it. */
  closedSince?: string;
  tasks: LiveTask[];
  /** null when Ntasks gave no epics for this project — the board
   * falls back to flat lists. */
  epics: LiveEpic[] | null;
  /** Present when the task service could not be reached and this is the copy
   * it last gave: `readAt` is when it read it, `reason` why it is not newer. */
  cached?: TaskReadCached;
}

/** GET /api/tasks/service: whether this installation's tasks live in Ntasks,
 * and the Ntasks project each saved task project maps to (by its prefix).
 * `connected` is null when the installation's ingest cannot say. */
export interface TaskServiceStatus {
  connected: boolean | null;
  /** Whether this hosted session may file or edit tasks through the connection. */
  writable?: boolean;
  origin: string | null;
  projects: { asset: string; prefix: string; project: { displayName: string; logicalKey: string; projectId: string } | null }[] | null;
  /** Why `projects` is null while connected. */
  reason?: string;
  /** True on a Tower served from this machine (an installation, the
   * synthetic viewer), whose tasks live only in its task service; absent on a
   * deployed Tower, whose tasks come from elsewhere. */
  required?: true;
  /** The Tower as a connected app of this Ntasks, when its client id is
   * saved: what a person's browser signs in to Ntasks with, so their
   * decisions are recorded under their own name. */
  app?: { clientId: string; workspaceId: string | null } | null;
}
export const TASK_SERVICE_STATUS_PATH = "/api/tasks/service";
/** POST: the Tower's client id as a connected app of this installation's
 * Ntasks, registering the Tower there first when none is saved. */
export const TASK_SERVICE_APP_PATH = "/api/tasks/service/app";
/** Where Ntasks returns a person's browser after sign-in: the address the Tower registers. */
export const NTASKS_SIGNED_IN_PATH = "/tasks/signed-in";
/** The error a task route answers while no task service is connected. */
export const TASK_SERVICE_NOT_CONNECTED = "task_service_not_connected";

/** A task read answered from the copy kept on this machine (vite/task-service-lane.ts). */
export interface TaskReadCached {
  reason: string;
}

export interface TaskComment {
  id: string;
  author: string;
  text: string;
  createdAt: string | null;
}

export interface TaskActor {
  readonly principalId: string;
  readonly displayName: string;
}
/** The name an actor is shown under: an agent by its product, a service
 * acting for an agent as that agent (`@notice-cx/ntasks-ui/actors`). The
 * recorded actor stays in the task's history and is what a write sends.
 * Counting and filtering go by `actorKey`, which keeps a person and an agent
 * of the same name apart. */
export function actorName(actor: string): string {
  return actorIdentity(actor).name;
}
export { actorKey };

/** A holder's label among others: its name, with its kind beside it when a
 * holder of another kind is shown by the same name, so a person and an agent
 * both called `nightly-triage` read apart. */
export function holderLabel(actor: string, name: string, others: readonly (readonly [actor: string, name: string])[]): string {
  const { kind } = actorIdentity(actor);
  return others.some(([other, otherName]) => otherName === name && actorIdentity(other).kind !== kind) ? `${name} (${kind})` : name;
}

/** The sender a filter's assignee names among the recorded holders: its own
 * key, or, for a bare name no holder is recorded under, the holder shown by
 * that name, as a link from before `actorKey` wrote an agent's name alone. */
export function assigneeFilterKey(assignee: string, recorded: readonly string[]): string {
  const own = actorKey(assignee);
  if (recorded.some(actor => actorKey(actor) === own)) return own;
  const shown = recorded.find(actor => actorName(actor) === assignee);
  return shown === undefined ? own : actorKey(shown);
}

/** The name a model is shown under, or null when none was named. */
export function modelName(model: string | null | undefined): string | null {
  return modelIdentity(model)?.name ?? null;
}

/** A name never changes authority. Unavailable hosted UUIDs have no guessed
 * person/service identity; every other actor goes by `actorName`. */
export function taskActorLabel(actor: string, actors?: readonly TaskActor[]): string {
  if (actors === undefined) return actorName(actor);
  const found = actors.find(person => person.principalId === actor);
  if (found?.displayName.trim()) return found.displayName;
  return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(actor) ? 'Unknown actor' : actorName(actor);
}

/** Who closed a task as recorded, and the model they named by its display
 * name, when the server recorded it for this close. A task closed again
 * since, without a record, shows its close and no closer rather than an
 * earlier one's. */
export function closeAttribution(task: Pick<LiveTask, "status" | "closedAt" | "metadata">): { by: string; model: string | null } | null {
  if (task.status !== "closed" || !recordsClose(task.metadata, task.closedAt)) return null;
  const by = metadataText(task.metadata, TASK_METADATA.closedBy.name);
  return by === null ? null : { by, model: modelName(metadataText(task.metadata, TASK_METADATA.closedModel.name)) };
}

/** The model a task's claimer named when it claimed the task, by its display name, or null. */
export function claimedModel(task: Pick<LiveTask, "metadata">): string | null {
  return modelName(metadataText(task.metadata, TASK_METADATA.claimedModel.name));
}

function metadataText(metadata: Record<string, unknown> | null, name: string): string | null {
  const value = metadata?.[name];
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/** One task and its conversation — the task page's read. */
export interface LiveTaskDetail {
  actors?: readonly TaskActor[];
  project: string;
  prefix: string;
  repo: string;
  readAt: string;
  task: LiveTask;
  comments: TaskComment[];
  cached?: TaskReadCached;
}

/** What `POST /api/tasks` answers with: the id the hub minted. */
export interface TaskCreated {
  id: string;
  project: string;
}

/** Why a deployment cannot write tasks, as a state code rather than a
 * sentence; the Tower renders it as one Read-only chip and
 * `READ_ONLY_TASKS_HINT`. */
export type TasksReadOnlyReason = "read_only_deployment";
export const READ_ONLY_DEPLOYMENT: TasksReadOnlyReason = "read_only_deployment";

/** Can this deployment reach the task hub? `true` only where the local lane
 * is serving. A deployed Worker answers `false` with `reason:
 * "read_only_deployment"`; `null` with `live: false` means the question went
 * unanswered, which the board treats the same way. */
export interface TasksCapabilities {
  live: boolean;
  /** Older servers omit this; their existing live lane remains writable. */
  writable?: boolean;
  /** Hosted commands select an owned logical project explicitly. */
  projectSelection?: boolean;
  /** Omitted by older standalone servers, whose full lane is unchanged. */
  operations?: readonly string[];
  editableFields?: readonly string[];
  reason: TasksReadOnlyReason | null;
}

export interface TaskProject {
  projectId: string;
  logicalKey: string;
  displayName: string;
  prefix: string;
}

export function taskOperationAvailable(capabilities: TasksCapabilities, operation: string): boolean {
  return taskWritesAvailable(capabilities) && (capabilities.operations === undefined || capabilities.operations.includes(operation));
}
export function taskFieldAvailable(capabilities: TasksCapabilities, field: string): boolean {
  return taskOperationAvailable(capabilities, 'update') && (capabilities.editableFields === undefined || capabilities.editableFields.includes(field));
}

/** Live detail reads remain available when the runtime limits task writes. */
export function taskWritesAvailable(capabilities: TasksCapabilities): boolean {
  return capabilities.live && capabilities.writable !== false;
}

/** Where task projects are added and repaired — the Settings tab, so a
 * surface with no task project links to the fix rather than describing it. */
export const TASK_PROJECTS_PATH = "/settings/task-projects";

/** The one line a read-only task surface shows beside its Read-only chip —
 * what to do, since the chip already says what happened. */
export const READ_ONLY_TASKS_HINT = "Open your local Notice installation to make changes.";
/** Why a control is off on a page showing the task service's kept copy. */
export const TASK_SERVICE_OFFLINE_HINT = "Changes can be sent when Ntasks answers.";

/** The verbs the lane will run, as the operator's own words. The client
 * renders it and the lane enforces it. `respond` closes a decision and hands
 * any other task back to ready work; `choose` records one of a task's choices,
 * then does the same. */
export const TASK_ACTIONS = ["close", "comments", "respond", "dismiss", "choose", "dispute"] as const;
export type TaskAction = (typeof TASK_ACTIONS)[number];
