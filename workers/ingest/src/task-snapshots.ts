// The task snapshot writer: one photograph of what every task project has in
// flight, produced by the runner's poller and read by the Tower's board (the
// newest row only) and the Wall's feed (the last day's photographs).
//
// A snapshot is a cache of a third-party tracker's state, so this validator
// enforces shape and size and nothing more: `asset` is not checked against the
// `assets` table (a drifted id should surface as an unrecognized project, not
// cost the other projects their snapshot), and `status` is not pinned to an
// enum (`bd` lets an operator add custom ones). A new count field must be
// optional on the way in for at least one release: the poller keeps running
// the code it started with until restarted, so a validator that rejects what
// its own producer is sending is the outage. Tolerant is not lossy: an absent
// count is stored absent, never defaulted to 0.

import { BEADS_HANDOFF_KINDS } from '@noticeos/contract/task-snapshot';
import { BEADS_ATTENTION_TASKS_MAX, BEADS_CLOSES_MAX, BEADS_DEPENDENCIES_MAX, BEADS_PRIORITY_MAX } from '@noticeos/contract/task-snapshot';
import { TASK_CHOICE_KEYS, TASK_CHOICE_LIMITS, taskChoiceOf, taskChoicesOf, type TaskChoice, type TaskChoiceKey, type TaskChoices } from '@noticeos/contract/task-choices';
import { isTaskResolution, TASK_RESOLUTIONS, type TaskResolution } from '@noticeos/contract/task-resolution';
import type { TaskClaim } from '../../../scripts/task-claims.mjs';
import { TASK_CARD_LIMITS, taskCardOf, type TaskCard } from '@noticeos/contract/task-card';
import { isTaskChangeClass, TASK_CHANGE_CLASSES, type TaskChangeClass } from '@noticeos/contract/task-change-class';
import type { BeadsIssueInput, BeadsEpicInput, BeadsCountsInput, BeadsProjectInput, BeadsPanelReviewInput, BeadsHandoffInput, BeadsSnapshotInput, BeadsHandoffKind, BeadsWorkerInput, BeadsWorkEventInput } from '@noticeos/contract/task-snapshot';
export type { BeadsIssueInput, BeadsEpicInput, BeadsCountsInput, BeadsProjectInput, BeadsPanelReviewInput, BeadsHandoffInput, BeadsSnapshotInput, BeadsHandoffKind } from '@noticeos/contract/task-snapshot';
import { javascriptInstant } from '@noticeos/postgres';
import { rollUpTaskDay, type TaskDailyProject } from './task-daily.js';
import {
  ASSET_ID_MAX,
  FUTURE_SKEW_MS,
  Issues,
  enumValue,
  isoDate,
  nonNegativeInteger,
  optionalString,
  pastInstant,
  requiredString,
} from './routes/validate.js';
import { isRecord } from './shared.js';

/** How much history the table keeps. The Tower reads the newest row; the one
 * reader of older rows is the Wall's feed, which reaches at most
 * `WALL_FEED_REACH_HOURS` back. Two days covers that with margin. */
export const TASK_SNAPSHOT_RETENTION_DAYS = 2;

/** The farthest back the Wall's feed reads a photograph, in hours: 6 PM the day
 * before, seen just before the next local midnight, plus a DST hour. A mirror
 * of `feedWindowStart` (apps/tower/shared/wall-feed.ts), which this workerd
 * module cannot import; a test on each side pins the 31. */
export const WALL_FEED_REACH_HOURS = 31;

/**
 * What a photograph keeps once a newer one replaces it: per project, only what
 * is still read from an old row (the Wall's feed and the daily rollup's
 * backfill). The queues, epics and lists are read only from the newest row,
 * which is never compacted. An unreadable payload is returned as it is:
 * compaction must never turn a damaged row into a plausible one.
 */
export function supersededPayload(payload: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return payload;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.projects)) return payload;
  const projects = parsed.projects.filter(isRecord).map((project) => {
    const closed = Array.isArray(project.recentlyClosed) ? project.recentlyClosed : [];
    const created = Array.isArray(project.recentlyCreated) ? project.recentlyCreated : undefined;
    return {
      asset: project.asset,
      ok: project.ok,
      counts: project.counts,
      recentlyClosed: closed
        .filter(isRecord)
        .map((item) => ({ id: item.id, title: item.title, closedAt: item.closedAt ?? null,
          ...(item.resolution === undefined ? {} : { resolution: item.resolution }) })),
      ...(created === undefined
        ? {}
        : {
            recentlyCreated: created
              .filter(isRecord)
              .map((item) => ({ id: item.id, title: item.title, createdAt: item.createdAt ?? null,
                ...(item.filedBy === undefined ? {} : { filedBy: item.filedBy }),
                ...(item.filedModel === undefined ? {} : { filedModel: item.filedModel }) })),
          }),
    };
  });
  return JSON.stringify({ projects });
}

/** A sanity bound on a malformed body, not a portfolio limit. */
export const TASK_SNAPSHOT_MAX_PROJECTS = 64;
/** The outer bound on what the poller may send per list. */
export const TASK_SNAPSHOT_MAX_ITEMS = 50;
export const TASK_ID_MAX = 128;
export const TASK_TITLE_MAX = 512;
export const TASK_ASSIGNEE_MAX = 128;
export const TASK_STATUS_MAX = 64;
export const TASK_TYPE_MAX = 64;
/** `bd` uses P0–P4; the headroom keeps a custom scale from failing the write. */
export { BEADS_PRIORITY_MAX } from '@noticeos/contract/task-snapshot';
export const TASK_SNAPSHOT_ERROR_MAX = 500;
export const TASK_PREFIX_MAX = 32;
/** How many priority bands a queue-shape array carries (`bd` ships P0–P4). */
export const TASK_PRIORITY_BANDS = 5;
/** A sanity bound on a malformed body. */
export const TASK_SNAPSHOT_MAX_EPICS = 100;
export const TASK_PANEL_REVIEW_STATUSES = ['open', 'closed'] as const;
/**
 * The Tower surfaces that file work, as the emitter writes them
 * (`apps/tower/src/lib/task-handoff.ts`). Wider than `decisions.kind`: a page
 * decision and an alert file a task but keep no operator display state.
 * `parseHandoff` drops an unrecognized kind's own row and stores the rest,
 * because a kind a later Tower invents must not blank the board.
 */
export { BEADS_HANDOFF_KINDS } from '@noticeos/contract/task-snapshot';
export const TASK_HANDOFF_STATUSES = ['open', 'closed'] as const;
/** The poller ranks and truncates before it gets here; this is the same ceiling
 * every other per-project list carries. */
export const TASK_SNAPSHOT_MAX_HANDOFFS = TASK_SNAPSHOT_MAX_ITEMS;
/** A normalized query or a card key. */
export const TASK_KEY_MAX = 512;
/** As long as Ntasks lets a task's `noticeos_rule` be. */
const TASK_RULE_MAX = 2048;
export type TaskSnapshotResult =
  | {
      ok: true;
      capturedAt: string;
      projects: number;
      pruned: number;
      /** The board was the same as the latest row's, whose captured_at was
       * touched instead of inserting a duplicate. */
      unchanged?: true;
      /** How many calendar days the daily rollup holds after this capture. */
      historyDays: number;
    }
  | { ok: false; error: 'validation'; issues: { path: string; code: string; message: string }[] };

/** Private refresh state stored with the summary so a failed publication never
 * advances the cursor. It has no service token or raw board rows. */
export interface HostedTaskSnapshotSource {
  readonly mapping: string;
  readonly cursor: number;
  /** The claims read up to `cursor`, which no later read returns again. */
  readonly claims: readonly TaskClaim[];
  readonly checkedAt: string;
  readonly boardReadAt: string;
}

/** The normalized row body. Normalizing rather than storing the caller's object
 * means an extra key the poller grows tomorrow cannot silently become part of
 * the Tower's contract. */
interface StoredIssue {
  id: string;
  title: string;
  status: string;
  priority: number;
  issueType: string;
  assignee: string | null;
  updatedAt: string | null;
  closedAt: string | null;
  parent: string | null;
  deferUntil: string | null;
  /** Present only when the poller sent it. */
  createdAt?: string;
  /** Who filed it and the model they named; present only when the poller sent them. */
  filedBy?: string;
  filedModel?: string;
  /** The options a person picks from and the pick; present only when the poller sent them. */
  choices?: TaskChoices;
  choice?: TaskChoice;
  /** Why the task is worth doing and the kind of change it makes; present
   * only when the poller sent them, so an older poller's row reads as not
   * recorded rather than as a task with no card. */
  card?: TaskCard;
  changeClass?: TaskChangeClass;
  /** How a close that is not done ended, and the task a duplicate names;
   * present only when the poller sent them. */
  resolution?: NotDone;
  duplicateOf?: string;
  /** The task's links; present only when the poller sent them, so a row from
   * an older poller never reads as a task with no links. */
  dependencies?: StoredDependency[];
}

/** One link: `status` is a key only when the poller knew the other task's. */
interface StoredDependency {
  id: string;
  type: string;
  status?: string;
}

/** A close's resolution as a snapshot carries it: done is the absence of one. */
type NotDone = Exclude<TaskResolution, 'done'>;
function optionalResolution(issues: Issues, value: unknown, path: string): NotDone | null {
  if (value === undefined || value === null) return null;
  if (isTaskResolution(value) && value !== 'done') return value;
  issues.add(path, 'custom', `${path} must be one of ${TASK_RESOLUTIONS.filter(entry => entry !== 'done').join(', ')}`);
  return null;
}

interface StoredEpic {
  id: string;
  title: string;
  status: string;
  priority: number;
  total: number;
  closed: number;
  counts: { open: number; inProgress: number; blocked: number; deferred: number };
  priorities: number[];
}

/** The normalized review. `dueAt` and `closedAt` are always present as keys so
 * a reader never has to tell `undefined` from `null`. */
interface StoredPanelReview {
  beadId: string;
  panelDate: string;
  dueAt: string | null;
  status: 'open' | 'closed';
  closedAt: string | null;
  /** Present only when the poller sent it. */
  newestPanelDate?: string;
}

/** The normalized handoff. `closedAt` is always a key; null unless closed. */
interface StoredHandoff {
  kind: BeadsHandoffKind;
  key: string;
  /** Present only when the poller sent it. */
  rule?: string;
  beadId: string;
  status: 'open' | 'closed';
  closedAt: string | null;
  changeClass?: TaskChangeClass;
  likelihood?: number;
}

/** Who did the work, normalized: `model` is always a key, null when none was named. */
type StoredWorker = Omit<BeadsWorkerInput, 'model'> & { model: string | null };
/** A pick carries its option and label; a claim or close carries neither key. */
type StoredWorkEvent = Omit<BeadsWorkEventInput, 'model' | 'evidence' | 'option' | 'label' | 'resolution'>
  & { model: string | null; evidence: string | null; option?: TaskChoiceKey; label?: string; resolution?: NotDone };
export const TASK_SNAPSHOT_MAX_WORKERS = 20;
export const TASK_SNAPSHOT_MAX_WORK = 12;
export const TASK_MODEL_MAX = 128;
export const TASK_EVIDENCE_MAX = 300;

interface StoredProject {
  asset: string;
  prefix: string;
  ok: boolean;
  error: string | null;
  counts: BeadsCountsInput;
  priorities?: number[];
  epics?: StoredEpic[];
  deferred?: StoredIssue[];
  recentlyCreated?: StoredIssue[];
  waiting?: StoredIssue[];
  waitingUrgent?: number;
  attentionTasks?: { items: (StoredIssue & { decision: boolean })[]; complete: boolean };
  panelReview?: StoredPanelReview | null;
  handoffs?: StoredHandoff[];
  workers?: StoredWorker[];
  recentWork?: StoredWorkEvent[];
  closes?: StoredCloses;
  ready: StoredIssue[];
  inProgress: StoredIssue[];
  blocked?: StoredIssue[];
  recentlyClosed: StoredIssue[];
}

/** Every close one closed read returned: a done close carries no resolution key. */
interface StoredCloses {
  since: string;
  items: { at: string; resolution?: NotDone }[];
}

function asObjectArray(
  issues: Issues,
  value: unknown,
  path: string,
  maxLength: number,
): Record<string, unknown>[] | null {
  if (!Array.isArray(value)) {
    issues.add(path, 'invalid_type', `${path} must be an array`);
    return null;
  }
  if (value.length > maxLength) {
    issues.add(path, 'too_big', `${path} must hold at most ${maxLength} items`);
    return null;
  }
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < value.length; i++) {
    const entry = value[i];
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      issues.add(`${path}.${i}`, 'invalid_type', `${path}.${i} must be an object`);
      return null;
    }
    out.push(entry as Record<string, unknown>);
  }
  return out;
}

/** An ISO instant that may be absent. Tolerates a future value: `updated_at`
 * comes from the hub's clock, not ours. */
function optionalInstant(issues: Issues, value: unknown, path: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    issues.add(path, 'invalid_type', `${path} must be an ISO-8601 datetime string`);
    return null;
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    issues.add(path, 'invalid_format', `${path} must be an ISO-8601 datetime`);
    return null;
  }
  return new Date(parsed).toISOString();
}

/** A task's links, or undefined when this poller does not send them. Present,
 * the list must be whole: a link left out would let a held task read as free. */
function parseDependencies(issues: Issues, value: unknown, path: string): StoredDependency[] | null | undefined {
  if (value === undefined || value === null) return undefined;
  const rows = asObjectArray(issues, value, path, BEADS_DEPENDENCIES_MAX);
  if (!rows) return null;
  const out: StoredDependency[] = [];
  for (const [index, raw] of rows.entries()) {
    const at = `${path}.${index}`;
    const id = requiredString(issues, raw.id, `${at}.id`, TASK_ID_MAX);
    const type = requiredString(issues, raw.type, `${at}.type`, TASK_TYPE_MAX);
    const status = optionalString(issues, raw.status, `${at}.status`, TASK_STATUS_MAX);
    if (id === null || type === null) return null;
    out.push({ id, type, ...(status === null ? {} : { status }) });
  }
  return out;
}

function parseIssue(issues: Issues, raw: Record<string, unknown>, path: string): StoredIssue | null {
  const id = requiredString(issues, raw.id, `${path}.id`, TASK_ID_MAX);
  const title = requiredString(issues, raw.title, `${path}.title`, TASK_TITLE_MAX);
  const status = requiredString(issues, raw.status, `${path}.status`, TASK_STATUS_MAX);
  const issueType = requiredString(issues, raw.issueType, `${path}.issueType`, TASK_TYPE_MAX);
  const priority = nonNegativeInteger(issues, raw.priority, `${path}.priority`, BEADS_PRIORITY_MAX);
  const assignee = optionalString(issues, raw.assignee, `${path}.assignee`, TASK_ASSIGNEE_MAX);
  const updatedAt = optionalInstant(issues, raw.updatedAt, `${path}.updatedAt`);
  const closedAt = optionalInstant(issues, raw.closedAt, `${path}.closedAt`);
  const parent = optionalString(issues, raw.parent, `${path}.parent`, TASK_ID_MAX);
  const deferUntil = optionalInstant(issues, raw.deferUntil, `${path}.deferUntil`);
  const createdAt = optionalInstant(issues, raw.createdAt, `${path}.createdAt`);
  const filedBy = optionalString(issues, raw.filedBy, `${path}.filedBy`, TASK_ASSIGNEE_MAX);
  const filedModel = optionalString(issues, raw.filedModel, `${path}.filedModel`, TASK_MODEL_MAX);
  // The shape's rules are the contract's (task-choices.mts), the ones the task tools enforce.
  const choices = raw.choices === undefined || raw.choices === null ? null : taskChoicesOf(raw.choices);
  if (raw.choices !== undefined && raw.choices !== null && choices === null) {
    issues.add(`${path}.choices`, 'custom', `${path}.choices must be a question with two to six options, one recommended`);
  }
  const choice = raw.choice === undefined || raw.choice === null ? null : taskChoiceOf(raw.choice);
  if (raw.choice !== undefined && raw.choice !== null && (choice === null || choice.by.length > TASK_ASSIGNEE_MAX
    || choice.label.length > TASK_CHOICE_LIMITS.label || (choice.note?.length ?? 0) > TASK_CHOICE_LIMITS.note)) {
    issues.add(`${path}.choice`, 'custom', `${path}.choice must be a recorded pick: option, label, by and at`);
  }
  // The card's rules are the contract's (task-card.mts), the ones the task tools enforce.
  const card = raw.card === undefined || raw.card === null ? null : taskCardOf(raw.card);
  if (raw.card !== undefined && raw.card !== null && card === null) {
    issues.add(`${path}.card`, 'custom', `${path}.card must be a task card: valuePerMonth, likelihood, reviewMinutes, daysToSignal and measurability`);
  }
  const changeClass = isTaskChangeClass(raw.changeClass) ? raw.changeClass : null;
  if (raw.changeClass !== undefined && raw.changeClass !== null && changeClass === null) {
    issues.add(`${path}.changeClass`, 'custom', `${path}.changeClass must be one of ${TASK_CHANGE_CLASSES.join(', ')}`);
  }
  const resolution = optionalResolution(issues, raw.resolution, `${path}.resolution`);
  const duplicateOf = optionalString(issues, raw.duplicateOf, `${path}.duplicateOf`, TASK_ID_MAX);
  if (duplicateOf !== null && resolution !== 'duplicate') {
    issues.add(`${path}.duplicateOf`, 'custom', `${path}.duplicateOf goes with resolution duplicate only`);
  }
  const dependencies = parseDependencies(issues, raw.dependencies, `${path}.dependencies`);

  if (id === null || title === null || status === null || issueType === null || priority === null || dependencies === null) {
    return null;
  }
  return {
    id, title, status, priority, issueType, assignee, updatedAt, closedAt, parent, deferUntil,
    // No key at all from an older poller, so its photographs stay byte-identical.
    ...(createdAt === null ? {} : { createdAt }),
    ...(filedBy === null ? {} : { filedBy }),
    ...(filedModel === null ? {} : { filedModel }),
    ...(choices === null ? {} : { choices }),
    ...(choice === null ? {} : { choice }),
    ...(card === null ? {} : { card }),
    ...(changeClass === null ? {} : { changeClass }),
    ...(resolution === null ? {} : { resolution }),
    ...(duplicateOf === null || resolution !== 'duplicate' ? {} : { duplicateOf }),
    ...(dependencies === undefined ? {} : { dependencies }),
  };
}

function parseIssueList(
  issues: Issues,
  value: unknown,
  path: string,
): StoredIssue[] | null {
  const rows = asObjectArray(issues, value, path, TASK_SNAPSHOT_MAX_ITEMS);
  if (!rows) return null;
  const out: StoredIssue[] = [];
  for (let i = 0; i < rows.length; i++) {
    const parsed = parseIssue(issues, rows[i]!, `${path}.${i}`);
    if (!parsed) return null;
    out.push(parsed);
  }
  return out;
}

function parseCounts(
  issues: Issues,
  value: unknown,
  path: string,
): BeadsCountsInput | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    issues.add(path, 'invalid_type', `${path} must be an object`);
    return null;
  }
  const raw = value as Record<string, unknown>;
  const open = nonNegativeInteger(issues, raw.open, `${path}.open`);
  const ready = nonNegativeInteger(issues, raw.ready, `${path}.ready`);
  const inProgress = nonNegativeInteger(issues, raw.inProgress, `${path}.inProgress`);
  const blocked = nonNegativeInteger(issues, raw.blocked, `${path}.blocked`);
  const closedRecent = nonNegativeInteger(issues, raw.closedRecent, `${path}.closedRecent`);

  // Absent is tolerated (a poller one generation behind); present-but-wrong is
  // not (a poller that is broken).
  const optional = (value: unknown, key: string) =>
    value === undefined || value === null
      ? undefined
      : nonNegativeInteger(issues, value, `${path}.${key}`);
  const highPriority = optional(raw.highPriority, 'highPriority');
  const deferred = optional(raw.deferred, 'deferred');
  const waiting = optional(raw.waiting, 'waiting');

  if (
    open === null ||
    ready === null ||
    inProgress === null ||
    blocked === null ||
    closedRecent === null ||
    highPriority === null ||
    deferred === null ||
    waiting === null
  ) {
    return null;
  }
  // An absent count must leave no key behind, so a reader sees "not measured"
  // instead of a zero.
  return {
    open,
    ...(highPriority === undefined ? {} : { highPriority }),
    ready,
    inProgress,
    blocked,
    closedRecent,
    ...(deferred === undefined ? {} : { deferred }),
    ...(waiting === undefined ? {} : { waiting }),
  };
}

/** The queue-shape array, or undefined when this poller does not send one. A
 * short or long array is a producer bug, not skew, so it is rejected rather
 * than padded into a confident distribution. */
function parsePriorities(
  issues: Issues,
  value: unknown,
  path: string,
): number[] | null | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    issues.add(path, 'invalid_type', `${path} must be an array`);
    return null;
  }
  if (value.length !== TASK_PRIORITY_BANDS) {
    issues.add(
      path,
      'invalid_format',
      `${path} must hold exactly ${TASK_PRIORITY_BANDS} bands`,
    );
    return null;
  }
  const out: number[] = [];
  for (let i = 0; i < value.length; i++) {
    const band = nonNegativeInteger(issues, value[i], `${path}.${i}`);
    if (band === null) return null;
    out.push(band);
  }
  return out;
}

/** One epic grouping row: the shape is enforced, the vocabulary is not. */
function parseEpic(issues: Issues, raw: Record<string, unknown>, path: string): StoredEpic | null {
  const id = requiredString(issues, raw.id, `${path}.id`, TASK_ID_MAX);
  const title = requiredString(issues, raw.title, `${path}.title`, TASK_TITLE_MAX);
  const status = requiredString(issues, raw.status, `${path}.status`, TASK_STATUS_MAX);
  const priority = nonNegativeInteger(issues, raw.priority, `${path}.priority`, BEADS_PRIORITY_MAX);
  const total = nonNegativeInteger(issues, raw.total, `${path}.total`);
  const closed = nonNegativeInteger(issues, raw.closed, `${path}.closed`);
  const priorities = parsePriorities(issues, raw.priorities, `${path}.priorities`);

  const rawCounts = raw.counts;
  if (rawCounts === null || typeof rawCounts !== 'object' || Array.isArray(rawCounts)) {
    issues.add(`${path}.counts`, 'invalid_type', `${path}.counts must be an object`);
    return null;
  }
  const c = rawCounts as Record<string, unknown>;
  const open = nonNegativeInteger(issues, c.open, `${path}.counts.open`);
  const inProgress = nonNegativeInteger(issues, c.inProgress, `${path}.counts.inProgress`);
  const blocked = nonNegativeInteger(issues, c.blocked, `${path}.counts.blocked`);
  const deferred = nonNegativeInteger(issues, c.deferred, `${path}.counts.deferred`);

  if (
    id === null || title === null || status === null || priority === null ||
    total === null || closed === null || open === null || inProgress === null ||
    blocked === null || deferred === null || priorities === null || priorities === undefined
  ) {
    if (priorities === undefined) {
      issues.add(`${path}.priorities`, 'invalid_type', `${path}.priorities is required on an epic`);
    }
    return null;
  }
  return {
    id, title, status, priority, total, closed,
    counts: { open, inProgress, blocked, deferred },
    priorities,
  };
}

function parseEpicList(
  issues: Issues,
  value: unknown,
  path: string,
): StoredEpic[] | null | undefined {
  if (value === undefined || value === null) return undefined;
  const rows = asObjectArray(issues, value, path, TASK_SNAPSHOT_MAX_EPICS);
  if (!rows) return null;
  const out: StoredEpic[] = [];
  for (let i = 0; i < rows.length; i++) {
    const parsed = parseEpic(issues, rows[i]!, `${path}.${i}`);
    if (!parsed) return null;
    out.push(parsed);
  }
  return out;
}

/**
 * The panel-review state, three-valued: `undefined` means the key was absent
 * (this poller did not look), `null` that it looked and found none. A
 * malformed one records issues and fails the whole write: "the reviewer's
 * state is garbled" must not be stored as "there is nothing to review".
 */
function parsePanelReview(
  issues: Issues,
  value: unknown,
  path: string,
): StoredPanelReview | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    issues.add(path, 'invalid_type', `${path} must be an object or null`);
    return null;
  }
  const raw = value as Record<string, unknown>;
  const beadId = requiredString(issues, raw.beadId, `${path}.beadId`, TASK_ID_MAX);
  const panelDate = isoDate(issues, raw.panelDate, `${path}.panelDate`);
  const status = enumValue(issues, raw.status, `${path}.status`, TASK_PANEL_REVIEW_STATUSES);
  const dueAt = optionalInstant(issues, raw.dueAt, `${path}.dueAt`);
  const closedAt = optionalInstant(issues, raw.closedAt, `${path}.closedAt`);
  const newestPanelDate = raw.newestPanelDate === undefined || raw.newestPanelDate === null
    ? null : isoDate(issues, raw.newestPanelDate, `${path}.newestPanelDate`);

  if (beadId === null || panelDate === null || status === null) return null;
  // An open review with a close time is a contradiction, not skew: stored as-is
  // it would let a card render "reviewed" over work nobody has finished.
  if (status === 'open' && closedAt !== null) {
    issues.add(`${path}.closedAt`, 'custom', `${path}.closedAt must be absent on an open review`);
    return null;
  }
  return { beadId, panelDate, dueAt, status, closedAt, ...(newestPanelDate === null ? {} : { newestPanelDate }) };
}

/** One handoff row this validator has no vocabulary for. Held so a snapshot
 * reports its unknown kinds in one line instead of one per row. */
export interface DroppedHandoff {
  /** The project the row came from, so the line names a repo to go and look in. */
  asset: string;
  kind: string;
  beadId: string;
}

export interface DroppedHandoffEvent {
  event: 'task_handoff_kind_unknown';
  dropped: DroppedHandoff[];
}

/** Built apart from the printing so the suite can pin its shape. */
export function droppedHandoffEvent(dropped: DroppedHandoff[]): DroppedHandoffEvent {
  return { event: 'task_handoff_kind_unknown', dropped };
}

/** What `parseHandoff` returns for a kind it has never heard of. Distinct from
 * `null`, which still fails the whole write. */
const UNKNOWN_KIND = 'unknown-kind';

/**
 * One handoff task. `kind` and `status` are pinned to enums because both are
 * the OS's own vocabulary, but they fail differently: an unrecognized `status`
 * is a producer bug (the poller computes it) and fails the write; an
 * unrecognized `kind` is the ordinary sound of a newer Tower surface arriving,
 * and costs its own row rather than the project's whole list. A kind that is
 * absent, not a string, or empty still fails. An open task carrying a close
 * time is a contradiction rather than skew.
 */
function parseHandoff(
  issues: Issues,
  raw: Record<string, unknown>,
  path: string,
  asset: string,
  dropped: DroppedHandoff[],
): StoredHandoff | null | typeof UNKNOWN_KIND {
  if (
    typeof raw.kind === 'string' &&
    raw.kind !== '' &&
    !(BEADS_HANDOFF_KINDS as readonly string[]).includes(raw.kind)
  ) {
    dropped.push({
      asset,
      kind: raw.kind,
      beadId: typeof raw.beadId === 'string' ? raw.beadId : '',
    });
    return UNKNOWN_KIND;
  }
  const kind = enumValue(issues, raw.kind, `${path}.kind`, BEADS_HANDOFF_KINDS);
  const key = requiredString(issues, raw.key, `${path}.key`, TASK_KEY_MAX, { preserveWhitespace: true });
  const rule = optionalString(issues, raw.rule, `${path}.rule`, TASK_RULE_MAX);
  const beadId = requiredString(issues, raw.beadId, `${path}.beadId`, TASK_ID_MAX);
  const status = enumValue(issues, raw.status, `${path}.status`, TASK_HANDOFF_STATUSES);
  const closedAt = optionalInstant(issues, raw.closedAt, `${path}.closedAt`);

  if (kind === null || key === null || beadId === null || status === null) return null;
  if (status === 'open' && closedAt !== null) {
    issues.add(`${path}.closedAt`, 'custom', `${path}.closedAt must be absent on an open task`);
    return null;
  }
  // Facts a later result is learned by, never what joins the task to its row:
  // one this Worker cannot read is left out and the row stands.
  const { min, max } = TASK_CARD_LIMITS.likelihood;
  const likelihood = typeof raw.likelihood === 'number' && raw.likelihood >= min && raw.likelihood <= max ? raw.likelihood : null;
  return { kind, key, ...(rule === null ? {} : { rule }), beadId, status, closedAt,
    ...(isTaskChangeClass(raw.changeClass) ? { changeClass: raw.changeClass } : {}),
    ...(likelihood === null ? {} : { likelihood }) };
}

/** The handoff list, or undefined when this poller does not send one. Absent
 * and empty are different facts and both survive. A row whose kind this Worker
 * does not know is skipped; every other malformation still fails the write. */
function parseHandoffList(
  issues: Issues,
  value: unknown,
  path: string,
  asset: string,
  dropped: DroppedHandoff[],
): StoredHandoff[] | null | undefined {
  if (value === undefined || value === null) return undefined;
  const rows = asObjectArray(issues, value, path, TASK_SNAPSHOT_MAX_HANDOFFS);
  if (!rows) return null;
  const out: StoredHandoff[] = [];
  for (let i = 0; i < rows.length; i++) {
    const parsed = parseHandoff(issues, rows[i]!, `${path}.${i}`, asset, dropped);
    if (parsed === UNKNOWN_KIND) continue;
    if (!parsed) return null;
    out.push(parsed);
  }
  return out;
}

/** An OPTIONAL issue list — absent stays absent, present must be valid. */
function parseWorkers(issues: Issues, value: unknown, path: string): StoredWorker[] | null | undefined {
  if (value === undefined || value === null) return undefined;
  const rows = asObjectArray(issues, value, path, TASK_SNAPSHOT_MAX_WORKERS);
  if (!rows) return null;
  const out: StoredWorker[] = [];
  for (const [index, raw] of rows.entries()) {
    const at = `${path}.${index}`;
    const id = requiredString(issues, raw.id, `${at}.id`, TASK_ASSIGNEE_MAX);
    const model = optionalString(issues, raw.model, `${at}.model`, TASK_MODEL_MAX);
    const closedRecent = nonNegativeInteger(issues, raw.closedRecent, `${at}.closedRecent`);
    const inProgress = nonNegativeInteger(issues, raw.inProgress, `${at}.inProgress`);
    if (id === null || closedRecent === null || inProgress === null) return null;
    out.push({ id, model, closedRecent, inProgress });
  }
  return out;
}

function parseRecentWork(issues: Issues, value: unknown, path: string): StoredWorkEvent[] | null | undefined {
  if (value === undefined || value === null) return undefined;
  const rows = asObjectArray(issues, value, path, TASK_SNAPSHOT_MAX_WORK);
  if (!rows) return null;
  const out: StoredWorkEvent[] = [];
  for (const [index, raw] of rows.entries()) {
    const at = `${path}.${index}`;
    const kind = raw.kind === 'claimed' || raw.kind === 'closed' || raw.kind === 'chosen' ? raw.kind : null;
    if (kind === null) issues.add(`${at}.kind`, 'custom', `${at}.kind must be claimed, closed or chosen`);
    const taskId = requiredString(issues, raw.taskId, `${at}.taskId`, TASK_ID_MAX);
    const title = requiredString(issues, raw.title, `${at}.title`, TASK_TITLE_MAX);
    const by = requiredString(issues, raw.by, `${at}.by`, TASK_ASSIGNEE_MAX);
    const model = optionalString(issues, raw.model, `${at}.model`, TASK_MODEL_MAX);
    const instant = optionalInstant(issues, raw.at, `${at}.at`);
    const evidence = optionalString(issues, raw.evidence, `${at}.evidence`, TASK_EVIDENCE_MAX);
    // A pick names the option and its label; nothing else does.
    const option = kind === 'chosen' && (TASK_CHOICE_KEYS as readonly unknown[]).includes(raw.option) ? raw.option as TaskChoiceKey : null;
    const label = kind === 'chosen' ? requiredString(issues, raw.label, `${at}.label`, TASK_CHOICE_LIMITS.label) : null;
    if (kind === 'chosen' && option === null) issues.add(`${at}.option`, 'custom', `${at}.option must be one of a to f`);
    // A close names how it ended when it is not done; nothing else does.
    const resolution = optionalResolution(issues, raw.resolution, `${at}.resolution`);
    if (resolution !== null && kind !== 'closed') issues.add(`${at}.resolution`, 'custom', `${at}.resolution goes with a close only`);
    if (kind === null || taskId === null || title === null || by === null || instant === null) return null;
    if (kind === 'chosen' && (option === null || label === null)) return null;
    out.push({ kind, taskId, title, by, model, at: instant, evidence, ...(option === null || label === null ? {} : { option, label }),
      ...(resolution === null || kind !== 'closed' ? {} : { resolution }) });
  }
  return out;
}

/** The closes behind the week counts. Optional: absent from an older poller.
 * Present, it must be whole, or the week counts would read short. */
function parseCloses(issues: Issues, value: unknown, path: string): StoredCloses | null | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) {
    issues.add(path, 'invalid_type', `${path} must be an object`);
    return null;
  }
  const since = isoDate(issues, value.since, `${path}.since`);
  const rows = asObjectArray(issues, value.items, `${path}.items`, BEADS_CLOSES_MAX);
  if (since === null || rows === null) return null;
  const items: StoredCloses['items'] = [];
  for (const [index, raw] of rows.entries()) {
    const at = optionalInstant(issues, raw.at, `${path}.items.${index}.at`);
    const resolution = optionalResolution(issues, raw.resolution, `${path}.items.${index}.resolution`);
    if (at === null) {
      issues.add(`${path}.items.${index}.at`, 'custom', `${path}.items.${index}.at is required`);
      return null;
    }
    items.push({ at, ...(resolution === null ? {} : { resolution }) });
  }
  return { since, items };
}

function parseOptionalIssueList(
  issues: Issues,
  value: unknown,
  path: string,
): StoredIssue[] | null | undefined {
  if (value === undefined || value === null) return undefined;
  return parseIssueList(issues, value, path);
}

function parseAttentionTasks(issues: Issues, value: unknown, path: string): StoredProject['attentionTasks'] | null {
  if (value === undefined) return undefined;
  if (!isRecord(value) || typeof value.complete !== 'boolean') {
    issues.add(path, 'invalid_type', `${path} must carry items and complete coverage`);
    return null;
  }
  const rows = asObjectArray(issues, value.items, `${path}.items`, BEADS_ATTENTION_TASKS_MAX);
  if (rows === null) return null;
  const items: NonNullable<StoredProject['attentionTasks']>['items'] = [];
  const ids = new Set<string>();
  for (const [index, raw] of rows.entries()) {
    const itemPath = `${path}.items.${index}`;
    const item = parseIssue(issues, raw, itemPath);
    if (!item || typeof raw.decision !== 'boolean' || item.status === 'closed' || item.status === 'deferred' || item.issueType === 'epic'
      || (!raw.decision && item.priority > 1) || ids.has(item.id)) {
      issues.add(itemPath, 'custom', `${itemPath} must be a distinct active urgent task or human decision`);
      return null;
    }
    ids.add(item.id);
    items.push({ ...item, decision: raw.decision });
  }
  return { items, complete: value.complete };
}

function parseProject(
  issues: Issues,
  raw: Record<string, unknown>,
  path: string,
  dropped: DroppedHandoff[],
): StoredProject | null {
  const asset = requiredString(issues, raw.asset, `${path}.asset`, ASSET_ID_MAX);
  const prefix = requiredString(issues, raw.prefix, `${path}.prefix`, TASK_PREFIX_MAX);
  if (typeof raw.ok !== 'boolean') {
    issues.add(`${path}.ok`, 'invalid_type', `${path}.ok must be a boolean`);
    return null;
  }
  const error = optionalString(issues, raw.error, `${path}.error`, TASK_SNAPSHOT_ERROR_MAX);
  const counts = parseCounts(issues, raw.counts, `${path}.counts`);
  const priorities = parsePriorities(issues, raw.priorities, `${path}.priorities`);
  const epics = parseEpicList(issues, raw.epics, `${path}.epics`);
  const deferred = parseOptionalIssueList(issues, raw.deferred, `${path}.deferred`);
  const recentlyCreated = parseOptionalIssueList(issues, raw.recentlyCreated, `${path}.recentlyCreated`);
  const waitingList = parseOptionalIssueList(issues, raw.waiting, `${path}.waiting`);
  const attentionTasks = parseAttentionTasks(issues, raw.attentionTasks, `${path}.attentionTasks`);
  const waitingUrgent =
    raw.waitingUrgent === undefined || raw.waitingUrgent === null
      ? undefined
      : nonNegativeInteger(issues, raw.waitingUrgent, `${path}.waitingUrgent`);
  const panelReview = parsePanelReview(issues, raw.panelReview, `${path}.panelReview`);
  const handoffs = parseHandoffList(
    issues,
    raw.handoffs,
    `${path}.handoffs`,
    // The path is the fallback only when the asset id itself failed to parse.
    asset ?? path,
    dropped,
  );
  const workers = parseWorkers(issues, raw.workers, `${path}.workers`);
  const recentWork = parseRecentWork(issues, raw.recentWork, `${path}.recentWork`);
  const closes = parseCloses(issues, raw.closes, `${path}.closes`);
  const ready = parseIssueList(issues, raw.ready, `${path}.ready`);
  const inProgress = parseIssueList(issues, raw.inProgress, `${path}.inProgress`);
  const blocked = parseOptionalIssueList(issues, raw.blocked, `${path}.blocked`);
  const recentlyClosed = parseIssueList(issues, raw.recentlyClosed, `${path}.recentlyClosed`);

  if (
    asset === null ||
    prefix === null ||
    !counts ||
    priorities === null ||
    epics === null ||
    deferred === null ||
    recentlyCreated === null ||
    waitingList === null ||
    attentionTasks === null ||
    waitingUrgent === null ||
    handoffs === null ||
    workers === null ||
    recentWork === null ||
    closes === null ||
    !ready ||
    !inProgress ||
    blocked === null ||
    !recentlyClosed
  ) {
    return null;
  }
  if (
    waitingUrgent !== undefined &&
    (counts.waiting === undefined || waitingUrgent > counts.waiting)
  ) {
    issues.add(
      `${path}.waitingUrgent`,
      'custom',
      `${path}.waitingUrgent must be no greater than counts.waiting`,
    );
    return null;
  }
  // A failed project must not also claim work, or a half-read repo would
  // quietly look healthy on the board.
  if (
    !raw.ok &&
    (ready.length > 0 ||
      inProgress.length > 0 ||
      (blocked?.length ?? 0) > 0 ||
      recentlyClosed.length > 0 ||
      (deferred?.length ?? 0) > 0 ||
      (recentlyCreated?.length ?? 0) > 0 ||
      (waitingList?.length ?? 0) > 0 ||
      (attentionTasks?.items.length ?? 0) > 0 ||
      attentionTasks?.complete === true ||
      (handoffs?.length ?? 0) > 0 ||
      (workers?.length ?? 0) > 0 ||
      (recentWork?.length ?? 0) > 0 ||
      (closes?.items.length ?? 0) > 0 ||
      (epics?.length ?? 0) > 0)
  ) {
    issues.add(`${path}.ok`, 'custom', `${path} reported an error but still carried issues`);
    return null;
  }
  if (!raw.ok && error === null) {
    issues.add(`${path}.error`, 'custom', `${path}.error is required when ok is false`);
    return null;
  }
  return {
    asset,
    prefix,
    ok: raw.ok,
    error,
    counts,
    ...(priorities === undefined ? {} : { priorities }),
    ...(epics === undefined ? {} : { epics }),
    ready,
    inProgress,
    ...(blocked === undefined ? {} : { blocked }),
    recentlyClosed,
    ...(deferred === undefined ? {} : { deferred }),
    ...(recentlyCreated === undefined ? {} : { recentlyCreated }),
    ...(waitingList === undefined ? {} : { waiting: waitingList }),
    ...(attentionTasks === undefined ? {} : { attentionTasks }),
    ...(waitingUrgent === undefined ? {} : { waitingUrgent }),
    // `null` is a value here, not an absence.
    ...(panelReview === undefined ? {} : { panelReview }),
    // Absent leaves no key; `[]` is stored as `[]`, because "asked, nobody has
    // filed anything" is the only measurement that lets a card say untouched.
    ...(handoffs === undefined ? {} : { handoffs }),
    ...(workers === undefined ? {} : { workers }),
    ...(recentWork === undefined ? {} : { recentWork }),
    ...(closes === undefined ? {} : { closes }),
  };
}

/**
 * Validate one snapshot and store it, then drop everything older than the
 * retention window. `capturedAt` defaults to now and may be backdated, but not
 * post-dated: a snapshot from the future would sit at the top of the board
 * forever and make a dead poller look fresh.
 */
export async function writeTaskSnapshot(
  env: Pick<IngestEnv, 'STORE'>,
  input: BeadsSnapshotInput,
  nowMs: number = Date.now(),
  source?: HostedTaskSnapshotSource,
): Promise<TaskSnapshotResult> {
  const issues = new Issues();

  const capturedAt =
    input.capturedAt === undefined || input.capturedAt === null
      ? new Date(nowMs).toISOString()
      : pastInstant(issues, input.capturedAt, 'capturedAt', nowMs, FUTURE_SKEW_MS);

  const rawProjects = asObjectArray(issues, input.projects, 'projects', TASK_SNAPSHOT_MAX_PROJECTS);
  const projects: StoredProject[] = [];
  const dropped: DroppedHandoff[] = [];
  if (rawProjects) {
    for (let i = 0; i < rawProjects.length; i++) {
      const parsed = parseProject(issues, rawProjects[i]!, `projects.${i}`, dropped);
      if (parsed) projects.push(parsed);
    }
  }

  if (!issues.ok || !capturedAt || !rawProjects) {
    return { ok: false, error: 'validation', issues: issues.list };
  }

  // One line per snapshot naming every kind this Worker skipped, not one per
  // row: the poller runs once a minute. Silence would be worse than noise: the
  // surface degrades invisibly, and this line is where the skew shows.
  if (dropped.length > 0) {
    console.warn(JSON.stringify(droppedHandoffEvent(dropped)));
  }

  const payload = JSON.stringify({ projects, ...(source ? { ntasks: source } : {}) });

  // One transaction, one writer at a time: a capture reads the newest row and
  // then touches, replaces or compacts it, so each takes the workspace's
  // snapshot lock first.
  return env.STORE.write(async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended('noticeos.task_snapshots:' || $1, 0))`, [tx.workspaceId]);

    // An unchanged board touches the latest row's captured_at instead of
    // inserting a duplicate: the Tower ages the board off the newest
    // captured_at and retention prunes by it, while the history keeps one row
    // per distinct state. The store compares the two as jsonb values. The same
    // order the Tower's reader uses (apps/tower/worker/task-snapshot.ts).
    const [latest] = await tx.query<{ snapshot_id: bigint; captured_at: string; payload: string; same: boolean }>(
      `SELECT snapshot_id, captured_at, payload::text AS payload, (payload - 'ntasks') = ($1::jsonb - 'ntasks') AS same
         FROM noticeos.task_snapshots
        ORDER BY captured_at DESC, snapshot_id DESC
        LIMIT 1`,
      [payload],
    );

    // The day's rollup runs on every capture, the deduplicated touch included:
    // an unchanged board still moves the day on at midnight, and a quiet day's
    // flat line is the interesting one.
    const rollup = await rollUpTaskDay(
      tx,
      projects.map(
        (project): TaskDailyProject => ({
          asset: project.asset,
          ok: project.ok,
          counts: project.counts,
          recentlyClosed: project.recentlyClosed.map((item) => ({
            id: item.id,
            closedAt: item.closedAt,
          })),
        }),
      ),
      capturedAt,
      nowMs,
    );
    const historyDays = rollup.days;
    const cutoff = new Date(nowMs - TASK_SNAPSHOT_RETENTION_DAYS * 86_400_000).toISOString();

    if (latest?.same) {
      // Never backwards: a backdated tick that saw the same board says nothing
      // newer, and walking the newest row behind an older one would hand the
      // Tower a compacted photograph.
      await tx.execute(
        `UPDATE noticeos.task_snapshots SET
           payload = CASE WHEN $1::timestamptz >= captured_at THEN $3::jsonb ELSE payload END,
           captured_at = GREATEST(captured_at, $1::timestamptz) WHERE snapshot_id = $2`,
        [capturedAt, latest.snapshot_id, payload],
      );
      // Retention still sweeps on a touch, so a long-unchanged board does not
      // exempt its older distinct states from the window.
      const pruned = await tx.execute(
        `DELETE FROM noticeos.task_snapshots WHERE captured_at < $1::timestamptz AND snapshot_id <> $2`,
        [cutoff, latest.snapshot_id],
      );
      return { ok: true, capturedAt, projects: projects.length, pruned, unchanged: true, historyDays } as const;
    }

    // Only the newest row keeps the whole photograph: the row this capture
    // replaces is compacted (`supersededPayload`), and a backdated capture that
    // lands behind the newest row is stored compacted from the start.
    const isNewest = latest === undefined || capturedAt >= javascriptInstant(latest.captured_at);
    const [inserted] = await tx.query<{ snapshot_id: bigint }>(
      `INSERT INTO noticeos.task_snapshots (workspace_id, captured_at, payload)
       VALUES ($1::uuid, $2::timestamptz, $3::jsonb)
       RETURNING snapshot_id`,
      [tx.workspaceId, capturedAt, isNewest ? payload : supersededPayload(payload)],
    );
    if (!inserted) {
      throw new Error('task_snapshot_write_failed: insert returned no row');
    }
    if (latest && isNewest) {
      // Left alone when compacting changes nothing (the store compares values).
      await tx.execute(
        `UPDATE noticeos.task_snapshots SET payload = $1::jsonb WHERE snapshot_id = $2 AND payload <> $1::jsonb`,
        [supersededPayload(latest.payload), latest.snapshot_id],
      );
    }

    // Bounded history, enforced on the way in. The row just written is excluded
    // explicitly, so a heavily backdated snapshot is not deleted by its own
    // insert; so is the newest row when this one landed behind it.
    const newestId = isNewest || !latest ? inserted.snapshot_id : latest.snapshot_id;
    const pruned = await tx.execute(
      `DELETE FROM noticeos.task_snapshots WHERE captured_at < $1::timestamptz AND snapshot_id NOT IN ($2, $3)`,
      [cutoff, inserted.snapshot_id, newestId],
    );

    return { ok: true, capturedAt, projects: projects.length, pruned, historyDays } as const;
  });
}
