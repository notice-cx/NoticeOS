// How far the owner lets Notice go with each kind of change to one product.
//
// `mayProceed` is the one answer to "may this kind of change take this step
// now, and why". Anything missing, unreadable, unknown or out of date answers
// as the narrowest choice. A yes means only that the step is within the owner's
// choice: it adds to a step's own checks and replaces none of them, and it is
// never kept. Ask again before every effect.
//
// Only `chooseDelegation`, which records an owner's own decision, can widen
// anything. `narrowDelegation` cannot, and nothing here reads a track record.

import { TASK_CHANGE_CLASSES, isTaskChangeClass, type TaskChangeClass } from "./task-change-class.mjs";

/** Narrowest first. Each includes the ones before it. */
export const DELEGATION_LEVELS = ["observe", "prepare", "ship-approved", "maintain"] as const;
export type DelegationLevel = (typeof DELEGATION_LEVELS)[number];

export const DELEGATION_LEVEL_LABELS: Readonly<Record<DelegationLevel, string>> = {
  observe: "Observe",
  prepare: "Prepare",
  "ship-approved": "Ship approved changes",
  maintain: "Maintain",
};

/** The furthest any change can go in this release. People run asset agents by
 * hand, and the one action that would stop them is neither built nor drilled
 * (docs/06). Raising this is a reviewed release change, never a setting. */
export const RELEASE_LIMIT: DelegationLevel = "prepare";

/** Never delegated, whatever an owner chooses for the kind of change. */
export const PROTECTED_AREAS = {
  "sign-in": "sign-in",
  billing: "billing",
  "security-headers": "security headers",
  "database-migrations": "database migrations",
  consent: "consent",
  tracking: "analytics and tracking",
  holdouts: "holdouts",
  "guardrail-thresholds": "guardrail thresholds",
} as const;
export type ProtectedArea = keyof typeof PROTECTED_AREAS;

/** How long a choice above Observe can last before it lapses. */
export const DELEGATION_DAYS = [30, 90, 180] as const;

/** `since` is the saved version that last changed this kind, so work begun
 * before a change can be told from work begun after it. */
export interface DelegationChoice { level: DelegationLevel; until: number | null; since: number }
export interface DelegationHold { to: "observe" | "prepare"; at: number; reason: string; since: number }

export interface SavedDelegation {
  /** Repeats the stored row's own version. A copy put back from a backup has
   * another one, and an old choice must not come back that way. */
  version: number;
  choices: Partial<Record<TaskChangeClass, DelegationChoice>>;
  holds: Partial<Record<TaskChangeClass, DelegationHold>>;
}

export interface Delegation {
  /** The version the next save must name. 0: nothing was ever saved. */
  version: number;
  /** Null when nothing was saved, or when what is stored cannot be trusted. */
  saved: SavedDelegation | null;
  /** The product's own Monitor only setting, which outranks every choice. */
  monitorOnly: boolean;
}

export interface ProductDelegation extends Delegation {
  /** Newest first, in the words each was recorded with. */
  history: { at: string; text: string }[];
  mayPublish: false;
}

export type DelegationLimit = "unknown-change" | "not-chosen" | "unreadable" | "expired" | "incident" | "monitor-only";
export type DelegationReason = DelegationLimit | "within-choice" | "unchecked" | "protected" | "outside-choice" | "stale-work" | "not-approved" | "no-stop-control";

const REASONS: Readonly<Record<DelegationReason, string>> = {
  "within-choice": "The owner's choice for this kind of change allows it.",
  "unknown-change": "This kind of change is not one the owner can delegate.",
  unchecked: "Nobody has checked whether the change touches a protected area.",
  protected: "The change touches a protected area. Only the owner makes it.",
  "not-chosen": "The owner has not delegated this kind of change.",
  unreadable: "The saved choices could not be read.",
  expired: "The owner's choice for this kind of change has ended.",
  incident: "An incident narrowed this kind of change. Only the owner can widen it again.",
  "monitor-only": "The product is set to Monitor only.",
  "outside-choice": "This goes further than the owner's choice for this kind of change.",
  "stale-work": "The owner's choice changed after this work started. Start again.",
  "not-approved": "The owner has not approved this change.",
  "no-stop-control": "Notice cannot publish in this release. The control that stops it is not built.",
};

export interface DelegationQuestion {
  kind: string;
  step: DelegationLevel;
  /** The protected areas the change touches. Null when nobody has checked. */
  touches: readonly string[] | null;
  /** The delegation version the work began under. Null only when it has not begun. */
  startedAt: number | null;
  /** Whether the owner approved this exact change. */
  approved: boolean;
}
export interface DelegationDecision { allowed: boolean; reason: DelegationReason; why: string }

const rank = (level: DelegationLevel) => DELEGATION_LEVELS.indexOf(level);
const isLevel = (value: unknown): value is DelegationLevel => (DELEGATION_LEVELS as readonly unknown[]).includes(value);
const narrower = <L extends DelegationLevel>(a: L, b: L): L => (rank(a) <= rank(b) ? a : b);

export interface DelegationScope {
  /** What the saved settings allow now. */
  level: DelegationLevel;
  /** The same, limited to what this release can do. */
  today: DelegationLevel;
  /** Why `level` is below the owner's choice, or why there is no choice. */
  limit: DelegationLimit | null;
}

export function delegationScope(delegation: Delegation | null | undefined, kind: string, now: number): DelegationScope {
  const observe = (limit: DelegationLimit): DelegationScope => ({ level: "observe", today: "observe", limit });
  if (!isTaskChangeClass(kind)) return observe("unknown-change");
  if (!delegation || delegation.version === 0) return observe("not-chosen");
  if (!delegation.saved) return observe("unreadable");
  const choice = delegation.saved.choices[kind];
  if (!choice) return observe("not-chosen");
  const hold = delegation.saved.holds[kind];
  const limits: [DelegationLevel, DelegationLimit][] = [
    ...(hold ? [[hold.to, "incident"] as [DelegationLevel, DelegationLimit]] : []),
    ...(delegation.monitorOnly === false ? [] : [["observe", "monitor-only"] as [DelegationLevel, DelegationLimit]]),
    // Written so an unusable clock counts as past the end.
    ...(choice.until !== null && now < choice.until ? [] : [["observe", "expired"] as [DelegationLevel, DelegationLimit]]),
  ];
  let level = choice.level;
  let limit: DelegationLimit | null = null;
  for (const [to, why] of limits) if (rank(to) < rank(level)) { level = to; limit = why; }
  return { level, today: narrower(level, RELEASE_LIMIT), limit };
}

export function mayProceed(delegation: Delegation | null | undefined, question: DelegationQuestion, now: number): DelegationDecision {
  const answer = (reason: DelegationReason): DelegationDecision =>
    ({ allowed: reason === "within-choice", reason, why: REASONS[reason] });
  const { kind, step, touches, startedAt, approved } = question;
  if (step === "observe") return answer("within-choice");
  if (!isTaskChangeClass(kind) || !isLevel(step)) return answer("unknown-change");
  if (!Array.isArray(touches)) return answer("unchecked");
  // Any entry counts, so an area this release has no name for stays protected.
  if (touches.length > 0) return answer("protected");
  const scope = delegationScope(delegation, kind, now);
  if (rank(scope.level) < rank(step)) return answer(scope.limit ?? "outside-choice");
  const publishes = rank(step) > rank("prepare");
  if (startedAt === null ? publishes
    : !Number.isSafeInteger(startedAt) || startedAt < delegation!.saved!.choices[kind]!.since
      || startedAt < (delegation!.saved!.holds[kind]?.since ?? 0) || startedAt > delegation!.version) return answer("stale-work");
  if (step === "ship-approved" && approved !== true) return answer("not-approved");
  if (rank(step) > rank(RELEASE_LIMIT)) return answer("no-stop-control");
  return answer("within-choice");
}

/** An owner's decision about one kind of change. It ends that kind's hold. */
export function chooseDelegation(
  { version, saved }: Delegation,
  { kind, level, until }: { kind: TaskChangeClass; level: DelegationLevel; until: number | null },
): SavedDelegation {
  const next = version + 1;
  const holds = { ...saved?.holds };
  delete holds[kind];
  return { version: next, holds, choices: { ...saved?.choices, [kind]: { level, until: level === "observe" ? null : until, since: next } } };
}

export interface DelegationIncident {
  /** The kinds of change the incident is about. "all" when that is not known. */
  kinds: readonly string[] | "all";
  /** Prepare still lets an agent draft the repair. Observe is the default. */
  to?: "observe" | "prepare";
  at: number;
  reason: string;
}

/** Which kinds an incident narrows: every kind when it names none, or one this
 * release does not know, because the damage may be wider than the name. */
export function incidentKinds(kinds: DelegationIncident["kinds"]): readonly TaskChangeClass[] {
  return kinds !== "all" && kinds.length > 0 && kinds.every(isTaskChangeClass) ? [...new Set(kinds)] : TASK_CHANGE_CLASSES;
}

export const MAX_HOLD_REASON = 200;

/** Never wider than before, for any kind at any time. */
export function narrowDelegation({ version, saved }: Delegation, incident: DelegationIncident): SavedDelegation {
  const next = version + 1;
  const holds = { ...saved?.holds };
  for (const kind of incidentKinds(incident.kinds)) {
    const to = incident.to === "prepare" ? "prepare" : "observe";
    holds[kind] = { to: narrower(to, holds[kind]?.to ?? to), at: incident.at, since: next,
      reason: incident.reason.trim().slice(0, MAX_HOLD_REASON) || "An incident was recorded." };
  }
  return { version: next, choices: { ...saved?.choices }, holds };
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const hasExactly = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const isInstant = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value < 8e15;

/** The stored body, or null when any part of it is not what this release
 * writes. A field from another release could be a limit this one would miss. */
export function readSavedDelegation(body: unknown, version: number): SavedDelegation | null {
  if (!isObject(body) || !hasExactly(body, ["version", "choices", "holds"]) || body.version !== version) return null;
  const { choices, holds } = body;
  if (!isObject(choices) || !isObject(holds)) return null;
  const isSince = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= version;
  const sound = Object.entries(choices).every(([kind, row]) => isTaskChangeClass(kind) && isObject(row)
      && hasExactly(row, ["level", "until", "since"]) && isLevel(row.level) && isSince(row.since)
      && (row.level === "observe" ? row.until === null : isInstant(row.until)))
    && Object.entries(holds).every(([kind, row]) => isTaskChangeClass(kind) && isObject(row)
      && hasExactly(row, ["to", "at", "reason", "since"]) && (row.to === "observe" || row.to === "prepare")
      && isInstant(row.at) && isSince(row.since)
      && typeof row.reason === "string" && row.reason.length > 0 && row.reason.length <= MAX_HOLD_REASON);
  return sound ? { version, choices, holds } : null;
}

/** What an owner's page sends. The server sets the end date from `days`. */
export type DelegationWrite = { createdAt: string; expect: number; kind: TaskChangeClass }
  & ({ level: "observe" } | { level: Exclude<DelegationLevel, "observe">; days: (typeof DELEGATION_DAYS)[number] });
