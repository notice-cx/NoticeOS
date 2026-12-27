import { isTaskChangeClass, TASK_CHANGE_CLASS_LABELS, type TaskChangeClass } from './task-change-class.mjs';

// What follows when a release harms a product: one bounded undo, or one request
// for the owner. Nothing here reaches a product. The saved record holds what
// people observed and what the owner answered; every status is derived from it.

/** No prepared undo covers a release that changes one of these. */
export const OWNER_ONLY_AREAS = ['sign-in', 'billing', 'consent', 'tracking', 'security headers', 'the database',
  'holdout groups', 'alert thresholds'] as const;

export const RECOVERY_ACTION_MAX = 120;
export const RECOVERY_VERSION_MAX = 100;
/** Days between a restored version working and the last check of its recovery. */
export const RECOVERY_FOLLOW_UP_DAYS = 7;
const DAY = 86_400_000;

/** One release on a product's timeline. `version` is null when the record names no commit. */
export interface RecordedRelease {
  readonly id: number;
  readonly version: string | null;
  readonly title: string | null;
  readonly at: string;
}

/** An observation or answer as a person sends it. null always means "not known". */
export type RecoveryStep =
  | { readonly type: 'check'; readonly releaseWorks: boolean | null; readonly previousWorks: boolean | null;
      /** The release changes one of `OWNER_ONLY_AREAS`. */
      readonly ownerOnly: boolean | null;
      /** Versions a person names when the timeline records none. */
      readonly named: { readonly release: string | null; readonly previous: string | null } }
  | { readonly type: 'answer'; readonly allow: boolean }
  /** What was found after somebody carried out the undo outside Notice. */
  | { readonly type: 'result'; readonly previousRuns: boolean | null; readonly works: boolean | null; readonly numbers: boolean | null }
  | { readonly type: 'clear' };
export type RecoveryEvent = RecoveryStep & { readonly at: number; readonly by: string };
type Check = Extract<RecoveryEvent, { type: 'check' }>;
type Result = Extract<RecoveryEvent, { type: 'result' }>;

/** One release's record. The action and the kind of change are fixed when it is
 * opened, so no later entry can move a suspension to another kind. */
export interface RecoveryCase {
  readonly release: RecordedRelease;
  readonly previous: RecordedRelease | null;
  readonly action: string;
  readonly kind: TaskChangeClass;
  readonly events: readonly RecoveryEvent[];
}

/** Read from the store each time, never from the saved record. */
export interface RecoveryFacts {
  readonly newest: RecordedRelease | null;
  /** Somebody has checked the newest release. */
  readonly newestChecked: boolean;
  /** An outcome check on this release closed past the decline agreed when it was registered. */
  readonly declined: boolean;
}

/** The one thing a person has to do next. */
export type RecoveryAsk = 'check' | 'approve' | 'scope' | 'versions' | 'newer' | 'owner-only' | 'verify' | 'clear';

export interface UndoPlan {
  readonly releaseId: number;
  readonly reverses: string;
  readonly restores: string;
  readonly allowed: { readonly by: string; readonly at: number } | null;
  readonly checks: readonly string[];
  /** The plan records a decision. It carries no credential and starts nothing. */
  readonly mayPublish: false;
}

export interface RecoveryStatus {
  readonly state: 'working' | 'ask' | 'ready' | 'kept' | 'restored' | 'recovered' | 'failed' | 'unverified' | 'closed';
  readonly ask: RecoveryAsk | null;
  readonly summary: string;
  readonly next: string;
  /** Do not show this release to more people. */
  readonly hold: boolean;
  readonly undo: UndoPlan | null;
  /** When the last check of a restored version is due, in milliseconds. */
  readonly checkFrom: number | null;
}

type Harm = 'none' | 'unknown' | 'once' | 'conflicting' | 'decline' | 'confirmed';

/** Two failed checks in a row, with the earlier version working both times,
 * confirm harm. A decline after a release is only a signal: other changes can
 * cause it, so it never counts as confirmed. */
function harmOf(checks: readonly Check[], declined: boolean): Harm {
  const last = checks.at(-1), before = checks.at(-2);
  if (!last || last.releaseWorks === null || ((!last.releaseWorks || declined) && last.previousWorks !== true)) return 'unknown';
  if (last.releaseWorks) return before?.releaseWorks === false ? 'conflicting' : declined ? 'decline' : 'none';
  return before?.releaseWorks === false && before.previousWorks === true ? 'confirmed' : 'once';
}

const status = (state: RecoveryStatus['state'], ask: RecoveryAsk | null, summary: string, next: string,
  more: Partial<Pick<RecoveryStatus, 'undo' | 'checkFrom'>> = {}): RecoveryStatus => ({
  state, ask, summary, next, hold: !['working', 'recovered', 'closed'].includes(state), undo: null, checkFrom: null, ...more,
});

/** A release that reached its agreed decline and has no check since. `running`
 * is false when a newer release is live, and that one is checked instead. */
export const uncheckedDecline = (running: boolean): RecoveryStatus => status('ask', running ? 'check' : 'newer',
  'The numbers fell past the limit set for this release.',
  running ? 'Hold the rollout and check whether customers can still complete what it changed.' : 'Check whether customers can still complete what it changed on the release that is live now.');

/** The first undo result that shows the recovery did not work. */
const failedResult = (results: readonly Result[]) =>
  results.find(({ previousRuns, works, numbers }) => previousRuns === false || works === false || numbers === false);
const verified = (result: Result | undefined) => result?.previousRuns === true && result.works === true;
const resultsOf = (item: RecoveryCase) => item.events.filter((event): event is Result => event.type === 'result');
/** How a sentence names a version: a commit by its first seven characters. */
export const versionName = (version: string) => /^[0-9a-f]{12,40}$/iu.test(version) ? version.slice(0, 7) : version;
const changes = (kind: TaskChangeClass) => `${TASK_CHANGE_CLASS_LABELS[kind].toLowerCase()} changes`;

function afterUndo(item: RecoveryCase, results: readonly Result[], undo: UndoPlan | null, declined: boolean): RecoveryStatus {
  const failed = failedResult(results), last = results.at(-1);
  if (failed) {
    return status('failed', 'clear', failed.previousRuns === false ? 'The previous version is not running after the undo.'
      : failed.works === false ? `“${item.action}” still fails after the undo.`
      : 'The numbers that fell have not recovered after the undo.',
    `Find the cause before ${changes(item.kind)} are allowed again. Do not repeat the undo.`, { undo });
  }
  if (!verified(last)) {
    return status('unverified', 'verify', 'Nobody has confirmed that the undo worked.',
      `Check which version is running and whether “${item.action}” works.`, { undo });
  }
  const checkFrom = results.find(verified)!.at + RECOVERY_FOLLOW_UP_DAYS * DAY;
  if (last!.at >= checkFrom && (!declined || last!.numbers === true)) {
    return status('recovered', null, `“${item.action}” still works on the previous version.`,
      'Find out what failed before releasing the change again.', { undo });
  }
  return status('restored', 'verify', `The previous version is running and “${item.action}” works.`,
    declined ? 'Check it again with the numbers that fell.' : 'Check it again later.', { undo, checkFrom });
}

export function releaseRecovery(item: RecoveryCase, facts: RecoveryFacts): RecoveryStatus {
  const { release, previous, action, events } = item;
  const checks = events.filter((event): event is Check => event.type === 'check');
  const last = events.at(-1);
  const named = checks.at(-1)?.named;
  const reverses = release.version ?? named?.release ?? null, restores = previous?.version ?? named?.previous ?? null;
  const results = resultsOf(item);
  const answer = results.length ? events[events.indexOf(results[0]!) - 1] : last;
  const allowed = answer?.type === 'answer' && answer.allow ? { by: answer.by, at: answer.at } : null;
  const undo: UndoPlan | null = reverses && restores && reverses !== restores ? {
    releaseId: release.id, reverses, restores, allowed, mayPublish: false,
    checks: [`${versionName(restores)} is running.`, `“${action}” works.`,
      facts.declined ? `Both still hold ${RECOVERY_FOLLOW_UP_DAYS} days later, and the numbers that fell are back.`
        : `Both still hold ${RECOVERY_FOLLOW_UP_DAYS} days later.`],
  } : null;

  if (last?.type === 'clear') return status('closed', null, 'The owner cleared this recovery.', `The owner allowed ${changes(item.kind)} again.`);
  if (results.length) return afterUndo(item, results, undo, facts.declined);

  const harm = harmOf(checks, facts.declined);
  if (harm === 'none') return status('working', null, `“${action}” works on this release.`, 'Nothing to undo.');
  // A new record of the previous version is the undo itself.
  const newer = facts.newest !== null && facts.newest.id !== release.id
    && !(allowed && facts.newest.version !== null && facts.newest.version === restores);
  if (newer) {
    if (facts.newestChecked && !allowed) return status('closed', null, 'A newer release replaced this one.', 'Follow the newer release instead.');
    return status('ask', 'newer', allowed ? 'A release was recorded after this undo was allowed.' : 'A newer release is running.',
      allowed ? 'Find out whether it was the undo. Record the result only if it was.' : `Check “${action}” on the newer release before undoing anything.`, { undo });
  }
  if (harm === 'unknown') return status('ask', 'check', `“${action}” has not been confirmed on both versions.`, 'Hold the rollout. Check this release and the version before it.');
  if (harm === 'once') return status('ask', 'check', `“${action}” failed once on this release.`, 'Hold the rollout and check both versions again.');
  if (harm === 'conflicting') return status('ask', 'check', `“${action}” failed, then worked.`, 'Hold the rollout and check both versions again.');

  const checked = checks.at(-1)!;
  if (checked.ownerOnly === true) return status('ask', 'owner-only', 'This release changes something only the owner may reverse.', 'Decide how to recover it. Notice prepares no undo.');
  if (checked.ownerOnly === null) return status('ask', 'scope', 'Nobody has confirmed what this release changes.', `Find out whether it changes ${OWNER_ONLY_AREAS.slice(0, -1).join(', ')} or ${OWNER_ONLY_AREAS.at(-1)}.`);
  if (!undo) return status('ask', 'versions', 'The version to restore is not on record.', 'Name both versions when you record the next check.');

  const summary = harm === 'decline' ? `“${action}” works, but the numbers fell past the limit set for this release.`
    : `“${action}” failed twice on this release. The previous version works.`;
  if (allowed) return status('ready', null, summary, `Restore ${versionName(undo.restores)}, then record whether customers recovered.`, { undo });
  if (last?.type === 'answer') return status('kept', null, summary, 'The owner left this release running. Fix it in a new release.', { undo });
  return status('ask', 'approve', summary, harm === 'decline'
    ? `Decide whether to restore ${versionName(undo.restores)}. Something else may have caused the fall.` : `Decide whether to restore ${versionName(undo.restores)}.`, { undo });
}

/** Whether a step fits the record as it stands. The caller checks who sent it. */
export function admitsRecoveryStep(current: RecoveryStatus, step: RecoveryStep, now: number): boolean {
  const { state, ask, undo, checkFrom } = current;
  if (step.type === 'check') return ask !== 'newer' && ['working', 'ask', 'ready', 'kept'].includes(state);
  // An allowed undo can be withdrawn until somebody records its result.
  if (step.type === 'answer') return ask === 'approve' || (step.allow ? state === 'kept' : !!undo?.allowed && (state === 'ready' || state === 'ask'));
  if (step.type === 'clear') return state === 'failed' || state === 'unverified';
  // The numbers cannot have recovered before the follow-up is due.
  return !!undo?.allowed && state !== 'failed' && state !== 'recovered'
    && (step.numbers === null || (checkFrom !== null && now >= checkFrom));
}

/** Only an owner allows an undo, withdraws that, or lifts a suspension. */
export const ownerStep = (step: RecoveryStep): boolean => step.type === 'answer' || step.type === 'clear';

// --- suspension -------------------------------------------------------------

export interface SuspendedChange {
  readonly kind: TaskChangeClass;
  readonly releaseId: number;
  readonly since: number;
  readonly reason: 'failed' | 'unverified';
}
/** `known: false` means the record could not be read. Ask `changeSuspended`
 * instead of reading `kinds`, so an unreadable record never looks clear. */
export type ChangeSuspension = { readonly known: true; readonly kinds: readonly SuspendedChange[] } | { readonly known: false };

/** The kinds of change a failed or unconfirmed recovery holds on this product.
 * A failure lasts until the owner clears it, whatever is observed afterwards. */
export function changeSuspension(cases: readonly RecoveryCase[] | null): ChangeSuspension {
  if (!cases) return { known: false };
  return { known: true, kinds: cases.flatMap((item): SuspendedChange[] => {
    const results = resultsOf(item), failed = failedResult(results), last = results.at(-1);
    if (!last || item.events.at(-1)?.type === 'clear' || (!failed && verified(last))) return [];
    return [{ kind: item.kind, releaseId: item.release.id, since: (failed ?? last).at, reason: failed ? 'failed' : 'unverified' }];
  }) };
}

/** Whether to hold a change. Missing or unreadable state holds every change, and
 * a change of no known kind is held while any kind is. */
export function changeSuspended(suspension: ChangeSuspension | null | undefined, kind: unknown): boolean {
  if (!suspension || suspension.known !== true || !Array.isArray(suspension.kinds)) return true;
  return isTaskChangeClass(kind) ? suspension.kinds.some(item => item.kind === kind) : suspension.kinds.length > 0;
}

// --- reading what was sent or saved -----------------------------------------

function fields(input: unknown, names: readonly string[]): Record<string, unknown> | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const row = input as Record<string, unknown>;
  return Object.keys(row).length === names.length && names.every(name => Object.hasOwn(row, name)) ? row : null;
}
const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= max;
const known = (value: unknown): value is boolean | null => value === null || typeof value === 'boolean';
const instant = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0 && (value as number) < 8e15;
const STEP_FIELDS = {
  check: ['releaseWorks', 'previousWorks', 'ownerOnly', 'named'], answer: ['allow'], result: ['previousRuns', 'works', 'numbers'], clear: [],
} as const;

/** An exact step, or null. An unexpected field is refused, never dropped. */
export function readRecoveryStep(input: unknown, extra: readonly string[] = []): RecoveryStep | null {
  const type = input && typeof input === 'object' ? (input as { type?: unknown }).type : null;
  if (typeof type !== 'string' || !Object.hasOwn(STEP_FIELDS, type)) return null;
  const row = fields(input, ['type', ...STEP_FIELDS[type as RecoveryStep['type']], ...extra]);
  if (!row) return null;
  if (type === 'clear') return { type };
  if (type === 'answer') return typeof row.allow === 'boolean' ? { type, allow: row.allow } : null;
  if (type === 'result') {
    const { previousRuns, works, numbers } = row;
    return known(previousRuns) && known(works) && known(numbers) ? { type, previousRuns, works, numbers } : null;
  }
  const { releaseWorks, previousWorks, ownerOnly } = row, names = fields(row.named, ['release', 'previous']);
  if (!names || !known(releaseWorks) || !known(previousWorks) || !known(ownerOnly)) return null;
  const { release, previous } = names;
  return (release === null || text(release, RECOVERY_VERSION_MAX)) && (previous === null || text(previous, RECOVERY_VERSION_MAX))
    ? { type: 'check', releaseWorks, previousWorks, ownerOnly, named: { release, previous } } : null;
}

export function readRecoverySubject(input: unknown): Pick<RecoveryCase, 'action' | 'kind'> | null {
  const row = fields(input, ['action', 'kind']);
  return row && text(row.action, RECOVERY_ACTION_MAX) && isTaskChangeClass(row.kind) ? { action: row.action, kind: row.kind } : null;
}

function readRelease(input: unknown): RecordedRelease | null {
  const row = fields(input, ['id', 'version', 'title', 'at']);
  if (!row) return null;
  const { id, version, title, at } = row;
  return Number.isSafeInteger(id) && (version === null || typeof version === 'string') && (title === null || typeof title === 'string')
    && typeof at === 'string' && Number.isFinite(Date.parse(at)) ? { id: id as number, version, title, at } : null;
}

/** The order a record can have been written in: checks and answers, then an
 * allowed undo's results, then the owner's clearance. */
const ORDER = /^c[cyn]*(?:yr+x?)?$/u;

function readCase(input: unknown): RecoveryCase | null {
  const row = fields(input, ['release', 'previous', 'action', 'kind', 'events']);
  const release = row && readRelease(row.release), previous = row && row.previous !== null ? readRelease(row.previous) : null;
  const subject = row && readRecoverySubject({ action: row.action, kind: row.kind });
  if (!row || !release || (row.previous !== null && !previous) || !subject || !Array.isArray(row.events)) return null;
  const events = row.events.map((entry: unknown): RecoveryEvent | null => {
    const step = readRecoveryStep(entry, ['at', 'by']);
    const { at, by } = (entry ?? {}) as Record<string, unknown>;
    return step && instant(at) && text(by, 200) ? { ...step, at, by } : null;
  });
  if (events.some(event => event === null)) return null;
  const read = events as RecoveryEvent[];
  const order = read.map(event => event.type === 'answer' ? event.allow ? 'y' : 'n' : { check: 'c', result: 'r', clear: 'x' }[event.type]).join('');
  return ORDER.test(order) ? { release, previous, ...subject, events: read } : null;
}

/** The saved cases, or null when any part is unreadable: a dropped case could
 * hide a suspension. */
export function readRecoveryCases(body: unknown): RecoveryCase[] | null {
  const row = fields(body, ['cases']);
  if (!row || !Array.isArray(row.cases)) return null;
  const cases = row.cases.map(readCase);
  const ids = new Set(cases.map(item => item?.release.id));
  return cases.every(item => item !== null) && ids.size === cases.length ? cases as RecoveryCase[] : null;
}
