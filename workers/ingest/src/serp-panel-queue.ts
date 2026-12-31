import type { WorkspaceStore } from '@noticeos/postgres';
import { DATAFORSEO_QUEUE_PATHS } from '../../../scripts/customer-dataforseo-egress.mts';
import { openDataForSeoAttempt, settleDataForSeo } from './dataforseo-budget.js';
import { envelopeStatusOf, isTransientResponse, refusesAccount, taskMayBeResubmitted, taskStatusOf } from './dataforseo-status.js';
import { arrayField, asRecord, stringField } from './shared.js';
import type { SignalObjectScope } from './signal-objects.js';
import { SignalError } from './signal-store.js';

// A tracked search in DataForSEO's Standard queue. It is paid for once, when it
// is handed in; its result is free to collect for 30 days. Three records hold
// one search:
//
// - its spend reservation, written before the search is sent. The reservation's
//   id is the task's tag, so DataForSEO's own list names a search whose answer
//   was lost, once it is finished;
// - the ticket in object storage, with the provider's task id;
// - the saved answer, the same object a live search leaves.
//
// Nothing about a search is held in memory between passes, so a restart goes on
// from these.

/** How often one search may be handed in when DataForSEO reports that it could
 * not do the task. A lost answer is not such a report. */
const HAND_IN_LIMIT = 3;
/** How long after it was handed in a search may stay unfinished. DataForSEO
 * names five minutes on average and 45 at most. */
export const QUEUE_ANSWER_LIMIT_MS = 3 * 3_600_000;
/** How long DataForSEO keeps the answer to a search that was handed in. */
export const QUEUE_ANSWER_KEPT_MS = 30 * 24 * 3_600_000;
/** A search that DataForSEO's list does not name this long after it was handed in
 * counts as never accepted. The list names a search only once it is finished, which
 * DataForSEO says takes 45 minutes at most. */
const LIST_COMPLETE_MS = 60 * 60_000;
/** Allows for this server's clock running ahead of DataForSEO's. */
const LIST_MARGIN_MS = 5 * 60_000;
const LIST_PAGE = 1_000;
const LIST_PAGES = 5;
export const QUEUE_TICKET_PREFIX = 'checkpoints/dataforseo-queue';
const TASK_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

/** The error of a search DataForSEO accepted and did not finish in its time. */
export const QUEUE_UNFINISHED_ERROR = 'dataforseo_queue_unfinished';

/** A search that was handed in and paid for. */
export interface QueueTicket {
  schemaVersion: 1;
  asset: string;
  reportDate: string;
  requestHash: string;
  taskId: string;
  /** From 1: how often this search has been handed in. */
  attempt: number;
  postedAt: string;
  /** What DataForSEO stated for every hand-in of this search, together. That is
   * the most they cost: it can give part of it back when the search is finished. */
  costUsd: number;
  /** `QueuedSearch.identity`, by which a reader that lists the tickets finds the search. */
  identity?: string;
  /** Left out when the run that handed the search in did not know every search of the report. */
  plan?: ReportPlan;
}

/** Every search of a report, as one run planned it, by identity. `requests` has what each of
 * them asks, in the same order. */
export interface ReportPlan {
  madeAt: string;
  searches: string[];
  requests?: { body: Record<string, unknown>; label?: string }[];
}

/** Past this the search is given up, whatever DataForSEO still says about it. */
const ticketIsLate = (ticket: QueueTicket, nowMs: number): boolean =>
  nowMs >= Date.parse(ticket.postedAt) + QUEUE_ANSWER_LIMIT_MS;

export interface QueuedSearch {
  asset: string;
  reportDate: string;
  requestHash: string;
  /** What the search asks, on its date: the base of its spend records' keys. */
  identity: string;
  ticket: QueueTicket | null;
  /** Its term has ended: what was handed in is collected, and nothing more is handed in. */
  ended?: boolean;
}

/** The searches DataForSEO accepted from one moment to another and finished, by tag. */
interface AcceptedList { fromMs: number; untilMs: number; tasks: Map<string, { id: string; costUsd: number | null }> }

/** What one pass over the queued searches of a run knows. */
export interface QueuePass {
  /** The last pass hands nothing in, and what has no answer stays without. */
  ending: boolean;
  /** DataForSEO's list, read at most once in a pass. */
  accepted?: AcceptedList;
  /** Free calls without an answer: after a few the pass asks nothing more. */
  lost?: number;
}

export interface SearchQueue {
  store: WorkspaceStore;
  bucket: R2Bucket;
  objects: SignalObjectScope;
  clock: () => number;
  pass: QueuePass;
  /** Kept with each ticket, for a repair: the settings can have changed by then. */
  plan?: ReportPlan;
  /** A free call. Null when no answer came. */
  ask(path: string, question?: Record<string, unknown>): Promise<{ status: number; body: unknown } | null>;
  /** Pays for one search and sends it. `lost` when DataForSEO's answer never
   * came or says nothing; `ended` when the tracked term has ended, so nothing was
   * sent; `refused` holds an answer that turned the search down. */
  handIn(requestKey: string): Promise<{ taskId: string; costUsd: number } | { refused: unknown } | 'lost' | 'ended'>;
}

/** `costUsd` is what the search cost in all, over every hand-in. */
export type QueueStep =
  | { kind: 'waiting' }
  /** The term ended before the search was handed in, or handed in again. */
  | { kind: 'ended'; costUsd: number }
  /** `status` and `body` are the provider's own, also for a task it could not do. */
  | { kind: 'answered'; status: number; body: unknown; attempts: number; costUsd: number; taskId?: string }
  /** `neverAccepted`: DataForSEO does not have it, so it can be bought another way. */
  | { kind: 'unanswered'; error: SignalError; costUsd: number; costUnconfirmed?: true; neverAccepted?: true };

/** Every hand-in has a key of its own, so that one answered as failed can be
 * paid for again and one whose answer was lost cannot. */
export const queueRequestKey = (identity: string, attempt: number): string => `${identity}:queue:${attempt}`;
export const queueRequestKeys = (identity: string): string[] =>
  Array.from({ length: HAND_IN_LIMIT }, (_, index) => queueRequestKey(identity, index + 1));

export const queueTag = (asset: string, attemptId: string): string => `${asset}:serp-panel:${attemptId}`;

/** The id of the task this answer says was created. */
export function createdTaskId(body: unknown): string | null {
  const id = stringField(asRecord(arrayField(asRecord(body), 'tasks')[0]), 'id');
  return envelopeStatusOf(body) === 20000 && taskStatusOf(body) === 20100 && id !== null && TASK_ID.test(id) ? id : null;
}

/** The folder of the tickets of one property and date. */
export const queueTicketFolder = (objects: SignalObjectScope, asset: string, reportDate: string): string =>
  objects.key(`${QUEUE_TICKET_PREFIX}/${encodeURIComponent(asset)}/${reportDate}`) + '/';
const ticketKey = (objects: SignalObjectScope, { asset, reportDate, requestHash }: Omit<QueuedSearch, 'ticket' | 'identity'>) =>
  `${queueTicketFolder(objects, asset, reportDate)}${requestHash}.json`;

export async function readQueueTicket(bucket: R2Bucket, objects: SignalObjectScope,
  search: Omit<QueuedSearch, 'ticket' | 'identity'>): Promise<QueueTicket | null> {
  const object = await bucket.get(ticketKey(objects, search));
  if (!object) return null;
  let value: Partial<QueueTicket> | null;
  try { value = JSON.parse(await object.text()) as Partial<QueueTicket> | null; }
  catch { return null; }
  // A ticket that cannot be used is as good as none: the list names the task again.
  return value?.schemaVersion === 1 && value.asset === search.asset && value.reportDate === search.reportDate
    && value.requestHash === search.requestHash && typeof value.taskId === 'string' && TASK_ID.test(value.taskId)
    && Number.isSafeInteger(value.attempt) && value.attempt! >= 1 && Number.isFinite(value.costUsd)
    && Number.isFinite(Date.parse(value.postedAt ?? '')) ? value as QueueTicket : null;
}

async function keepTicket(queue: SearchQueue, search: QueuedSearch, ticket: QueueTicket): Promise<void> {
  try {
    const { identity } = search, { plan } = queue;
    await queue.bucket.put(ticketKey(queue.objects, search), JSON.stringify({ ...ticket, identity, plan }), {
      httpMetadata: { contentType: 'application/json' },
      customMetadata: { asset: ticket.asset, reportDate: ticket.reportDate, workspaceId: queue.objects.workspaceId },
    });
  } catch {
    // The spend record is settled, so the next pass finds the task in the list.
    console.warn(JSON.stringify({ event: 'dataforseo_queue_ticket_not_kept', asset: ticket.asset, reportDate: ticket.reportDate }));
  }
}

const listTime = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19).replace('T', ' ')} +00:00`;

/** Asks DataForSEO which of the searches it accepted since `sinceMs` are finished.
 * Null when it did not say, or named more than this reads: a search may then be
 * missing for that reason alone. */
async function acceptedSince(queue: SearchQueue, sinceMs: number): Promise<AcceptedList | null> {
  if (queue.pass.accepted && queue.pass.accepted.fromMs <= sinceMs) return queue.pass.accepted;
  const tasks: AcceptedList['tasks'] = new Map();
  // The list refuses a time that is still to come on DataForSEO's own clock.
  const untilMs = queue.clock() - 60_000;
  for (let page = 0; page < LIST_PAGES; page++) {
    const answer = await queue.ask(DATAFORSEO_QUEUE_PATHS.accepted, {
      datetime_from: listTime(sinceMs - LIST_MARGIN_MS), datetime_to: listTime(untilMs),
      limit: LIST_PAGE, offset: page * LIST_PAGE, sort: 'asc', include_metadata: true });
    if (!answer || answer.status !== 200 || envelopeStatusOf(answer.body) !== 20000 || taskStatusOf(answer.body) !== 20000) return null;
    const rows = arrayField(asRecord(arrayField(asRecord(answer.body), 'tasks')[0]), 'result');
    for (const row of rows) {
      const entry = asRecord(row), id = stringField(entry, 'id'), tag = stringField(asRecord(entry?.metadata), 'tag');
      if (id !== null && tag !== null && TASK_ID.test(id)) {
        tasks.set(tag, { id, costUsd: typeof entry?.cost === 'number' && entry.cost >= 0 ? entry.cost : null });
      }
    }
    if (rows.length < LIST_PAGE) return queue.pass.accepted = { fromMs: sinceMs, untilMs, tasks };
  }
  return null;
}

/** Takes one search as far as it can go now: hands it in, collects its result,
 * or finds out what became of a hand-in whose answer was lost. */
export async function advanceQueuedSearch(queue: SearchQueue, search: QueuedSearch, plannedUsd: number): Promise<QueueStep> {
  let { ticket } = search;
  const { ending } = queue.pass;
  for (;;) {
    // What DataForSEO said about a search that is not handed in again.
    let failure: QueueStep | null = null;
    if (ticket) {
      const last = ending || ticketIsLate(ticket, queue.clock());
      const answer = await queue.ask(`${DATAFORSEO_QUEUE_PATHS.result}${ticket.taskId}`);
      const says = answer && verdict(answer);
      if (!says || says === 'in queue') {
        // A call that failed says nothing about the search, so only the last pass gives up on one.
        return ending || says && last ? { kind: 'unanswered', error: unfinished(), costUsd: ticket.costUsd } : { kind: 'waiting' };
      }
      const said: QueueStep = { kind: 'answered', ...answer, attempts: ticket.attempt, costUsd: ticket.costUsd, taskId: ticket.taskId };
      if (says === 'answered' || ticket.attempt >= HAND_IN_LIMIT) return said;
      if (last) failure = said;
    }
    const attempt = ticket ? ticket.attempt + 1 : 1;
    const requestKey = queueRequestKey(search.identity, attempt);
    const before = ticket?.costUsd ?? 0;
    const record = (task: { id: string; costUsd: number }, postedAtMs: number): QueueTicket => ({ schemaVersion: 1, asset: search.asset,
      reportDate: search.reportDate, requestHash: search.requestHash, taskId: task.id, attempt,
      postedAt: new Date(postedAtMs).toISOString(), costUsd: Number((before + task.costUsd).toFixed(6)) });
    // It can have been handed in again already, by a run that could not keep the new ticket.
    const open = await openDataForSeoAttempt(queue.store, requestKey);
    if (open) {
      const list = await acceptedSince(queue, open.reservedAtMs);
      const task = list?.tasks.get(queueTag(search.asset, open.attemptId));
      if (task) {
        const costUsd = open.costUsd ?? task.costUsd ?? plannedUsd;
        if (open.costUsd === null) await settleDataForSeo(queue.store, open.attemptId, costUsd, true);
        ticket = record({ id: task.id, costUsd }, open.reservedAtMs);
        await keepTicket(queue, search, ticket);
        continue;
      }
      // By the time of the list: a pass can go on for long after it read it.
      const complete = list && list.untilMs >= open.reservedAtMs + LIST_COMPLETE_MS;
      if (!complete && !ending) return { kind: 'waiting' };
      // Paid for, and DataForSEO does not name it: buying it again would be a second purchase.
      if (!complete || open.costUsd !== null) {
        return { kind: 'unanswered', error: unconfirmed(), costUsd: before + (open.costUsd ?? 0), ...(open.costUsd === null ? { costUnconfirmed: true } : {}) };
      }
      await settleDataForSeo(queue.store, open.attemptId, 0);
    }
    if (failure) return failure;
    if (search.ended) return { kind: 'ended', costUsd: before };
    if (ending) return { kind: 'unanswered', error: unfinished(), costUsd: before, neverAccepted: true };
    const sent = await queue.handIn(requestKey);
    if (sent === 'lost') return { kind: 'waiting' };
    if (sent === 'ended') return { kind: 'ended', costUsd: before };
    if ('refused' in sent) return { kind: 'answered', status: 200, body: sent.refused, attempts: attempt, costUsd: before };
    await keepTicket(queue, search, record({ id: sent.taskId, costUsd: sent.costUsd }, queue.clock()));
    return { kind: 'waiting' };
  }
}

/** What a result call says about its search. Null when it is about the call. */
function verdict({ status, body }: { status: number; body: unknown }): 'in queue' | 'answered' | 'failed' | null {
  if (status !== 200 || envelopeStatusOf(body) !== 20000) {
    if (isTransientResponse(status, body)) return null;
    // A refused account is no search's answer either, but it fails the report as it does a live one. Any
    // other refusal is about this one result: DataForSEO has it and can still give it to a later call.
    return refusesAccount(`dataforseo_${status === 200 ? envelopeStatusOf(body) : `http_${status}`}`) ? 'answered' : 'in queue';
  }
  // 20100 created, 40601 handed over, 40602 in the queue. 40401, task not found,
  // is kept waiting too: this id was accepted.
  if ([20100, 40601, 40602, 40401].includes(taskStatusOf(body) ?? 0)) return 'in queue';
  return taskMayBeResubmitted(body) ? 'failed' : 'answered';
}

const unfinished = () => new SignalError(QUEUE_UNFINISHED_ERROR, 'DataForSEO returned no result for this search in time.');
const unconfirmed = () => new SignalError('dataforseo_uncertain', 'DataForSEO did not confirm that it accepted this search.');
