// The tracked search terms of a site: what one costs, when one with an end
// date stops, and how a proposed set of terms is stored, accepted or declined.
// One rule for the collector, the settings write, the agent tools and the
// Tower.

import type { FileJsonDeleteOp, FileJsonInsertOp, FileJsonSetOp, JsonValue } from './configuration.mts';

/** The settings document that holds both lists: `/assets/<asset>/queries` is
 * what the collector asks for, `/proposals/<id>` is what waits for an answer. */
export const SEARCH_TERMS_FILE = 'config/serp-panel.json';

// ── what a term costs ───────────────────────────────────────────────────────

/** What the budget gate reserves for one report family before it calls. The
 * tracked-query panel reserves {@link serpPanelReserveUsd} instead. */
export const MAX_REPORT_COST_USD = 0.25;

/**
 * The devices every tracked query is collected on, in call order. Both,
 * because a phone result page is not a narrower desktop one: click-consuming
 * blocks appear on different queries. The order is not a contract: readers
 * that reduce the family to one row per query name the device they read
 * (`PANEL_SNAPSHOT_DEVICE` in `scripts/signal-insights.mjs`). `device` is a
 * documented request field, archived verbatim with every page.
 */
export const SERP_PANEL_DEVICES = ['mobile', 'desktop'] as const;

/** How many results of each page the panel asks for: two pages of ten. */
export const SERP_PANEL_DEPTH = 20;

/**
 * How DataForSEO is asked for the panel. `live` answers each search in the call
 * that asks for it. `queue` hands every search in and collects the answers
 * later, at less than a third of the price.
 */
export type SerpPanelDelivery = 'live' | 'queue';
/** How the weekly collection asks. A panel that a person collects by name is
 * always answered live, and so is what the daily recovery of a standalone
 * installation still has to buy. */
export const SERP_PANEL_DELIVERY: SerpPanelDelivery = 'queue';

/**
 * Whether DataForSEO checks each search for replaced ("poisoned") results and
 * puts the real ones back. It charges one more page for every search checked,
 * replaced results or not. Off, replaced results arrive as if they were real.
 */
export const SERP_PANEL_RESTORES_REPLACED = true;

/** The published price of one page of ten results. */
const SERP_PAGE_USD: Readonly<Record<SerpPanelDelivery, number>> = { live: 0.002, queue: 0.0006 };

/** The most one tracked search can cost: its pages, the check for replaced
 * results, and the page price that a loaded AI Overview adds. */
export function serpPanelCallUsd(delivery: SerpPanelDelivery = SERP_PANEL_DELIVERY, restoresReplaced: boolean = SERP_PANEL_RESTORES_REPLACED): number {
  const pages = SERP_PANEL_DEPTH / 10 + (restoresReplaced ? 1 : 0) + 1;
  return Number((pages * SERP_PAGE_USD[delivery]).toFixed(6));
}

/** What one search of the weekly collection costs at most. */
export const SERP_PANEL_CALL_USD = serpPanelCallUsd();

/** How many terms a panel may track. The collector enforces it. */
export const SERP_PANEL_QUERY_LIMIT = 31;

/** What one tracked term costs per weekly sweep: one metered result page per
 * device. The one place a surface reads "what does adding a query cost". */
export const SERP_PANEL_TERM_WEEKLY_USD = SERP_PANEL_DEVICES.length * SERP_PANEL_CALL_USD;

/** What the budget gate asks to be free before it starts a panel of `terms`
 * terms: the most that panel can cost, so one that starts can also finish. */
export function serpPanelReserveUsd(terms: number, delivery: SerpPanelDelivery = SERP_PANEL_DELIVERY): number {
  return Number((terms * SERP_PANEL_DEVICES.length * serpPanelCallUsd(delivery)).toFixed(6));
}

const WEEKS_PER_MONTH = 52 / 12;

export interface SearchTermCost { weeklyUsd: number; monthlyUsd: number }

/** The estimated bill for `terms` tracked terms. The panel is collected once a
 * week, so an average month holds 52/12 collections. */
export function searchTermCost(terms: number): SearchTermCost {
  const weeklyUsd = terms * SERP_PANEL_TERM_WEEKLY_USD;
  return { weeklyUsd, monthlyUsd: weeklyUsd * WEEKS_PER_MONTH };
}

/** About what one monthly keyword-ideas report costs. A site's first tracked
 * term starts it, whatever the number of terms, so it is stated beside
 * `searchTermCost` rather than added to it. */
export const KEYWORD_IDEAS_REPORT_USD = 0.02;

// ── what a term is ──────────────────────────────────────────────────────────

export const SEARCH_TERM_MAX_LENGTH = 120;
export const SEARCH_TERM_REASON_MAX_LENGTH = 400;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** A `YYYY-MM-DD` date that exists. */
function calendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const at = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === value;
}

/** Two spellings with one key are one Google search, billed twice. */
export function searchTermKey(term: string): string {
  return term.trim().toLowerCase();
}

/** The search a stored row asks for: the bare string, or its `query`. */
export function searchTermOf(row: unknown): string | null {
  const query = typeof row === 'string' ? row : record(row)?.query;
  return typeof query === 'string' && query.trim() !== '' ? query : null;
}

/** The last day a stored row is tracked; null when it has no end. */
export function searchTermUntil(row: unknown): string | null {
  const until = record(row)?.until;
  return calendarDate(until) ? until : null;
}

/** Whether a stored row's `until` is something other than a date. The
 * collector refuses the site's panel over one rather than guess. */
export function searchTermUntilUnreadable(row: unknown): boolean {
  const until = record(row)?.until;
  return until !== undefined && !calendarDate(until);
}

/**
 * Whether a term's end date is before `today`, the date in the workspace's
 * time zone. Asked wherever the list is read, so a term stops on time whether
 * or not anything has rewritten the list.
 */
export function searchTermEnded(row: unknown, today: string): boolean {
  const until = searchTermUntil(row);
  return until !== null && until < today;
}

/** The stored rows still tracked on `today`, in stored order. */
export function trackedSearchTerms<Row>(rows: readonly Row[], today: string): Row[] {
  return rows.filter((row) => !searchTermEnded(row, today));
}

function queriesOf(entry: unknown): readonly unknown[] | null {
  const queries = record(entry)?.queries;
  return Array.isArray(queries) ? queries : null;
}

/** Whether a site's entry still tracks a panel on `today`. An entry whose list
 * is missing or empty does: that is a mistake the collector reports, not a
 * panel that ended. */
export function searchPanelTracked(entry: unknown, today: string): boolean {
  if (entry === undefined || entry === null) return false;
  const queries = queriesOf(entry);
  return queries === null || queries.length === 0 || trackedSearchTerms(queries, today).length > 0;
}

/** Which sites track a panel, on a given date or today. A plain set of ids
 * answers the same question where every panel has no end. */
export interface SearchPanels { has(asset: string, on?: string): boolean }

export function searchPanels(assets: Readonly<Record<string, unknown>> | null | undefined, today: string): SearchPanels {
  const held = assets ?? {};
  return { has: (asset, on = today) => Object.hasOwn(held, asset) && searchPanelTracked(held[asset], on) };
}

/**
 * What is wrong with one site's list after a write, or null: a search listed
 * twice, or more tracked terms than one report's reserve buys. `before` is the
 * list the write started from, so a list that already broke a rule can still
 * be edited toward one that does not.
 */
export function searchTermListRefusal(rows: readonly unknown[], before: readonly unknown[], today: string): string | null {
  const repeated = (list: readonly unknown[]) => {
    const seen = new Set<string>();
    const twice = new Map<string, string>();
    for (const row of list) {
      const term = searchTermOf(row);
      if (term === null) continue;
      const key = searchTermKey(term);
      if (seen.has(key)) twice.set(key, term);
      seen.add(key);
    }
    return twice;
  };
  const known = repeated(before);
  for (const [key, term] of repeated(rows)) {
    if (!known.has(key)) return `Query ${JSON.stringify(term)} is already in this list`;
  }
  const tracked = trackedSearchTerms(rows, today).length;
  if (tracked > SERP_PANEL_QUERY_LIMIT && tracked > trackedSearchTerms(before, today).length) {
    return `${tracked} tracked terms · the limit is ${SERP_PANEL_QUERY_LIMIT}`;
  }
  return null;
}

// ── proposals ───────────────────────────────────────────────────────────────

/** One set of terms waiting for the owner, as stored under its id. A proposal
 * stays pending until it is accepted or declined, its end date included. */
export interface SearchTermProposal {
  asset: string;
  terms: string[];
  reason: string;
  /** The last day the terms are tracked once accepted; absent for no end. */
  until?: string;
  /** The instant it was proposed. */
  proposedAt: string;
}

export interface PendingSearchTerms extends SearchTermProposal { id: string }

/** What an agent sends. */
export interface SearchTermRequest { asset: string; terms: string[]; reason: string; until?: string }

/** The proposals a settings document holds, oldest first, for one site when
 * `asset` is given. A row of another shape is not a proposal anyone can
 * answer, and is left out. */
export function pendingSearchTerms(document: unknown, asset?: string): PendingSearchTerms[] {
  const held = record(record(document)?.proposals) ?? {};
  return Object.entries(held).flatMap(([id, value]) => {
    const row = record(value);
    if (row === null || typeof row.asset !== 'string' || typeof row.reason !== 'string' || typeof row.proposedAt !== 'string') return [];
    if (!Array.isArray(row.terms) || !row.terms.every((term): term is string => typeof term === 'string')) return [];
    if (row.until !== undefined && !calendarDate(row.until)) return [];
    if (asset !== undefined && row.asset !== asset) return [];
    return [{
      id, asset: row.asset, terms: row.terms, reason: row.reason, proposedAt: row.proposedAt,
      ...(row.until === undefined ? {} : { until: row.until }),
    }];
  }).sort((a, b) => a.proposedAt < b.proposedAt ? -1 : a.proposedAt > b.proposedAt ? 1 : a.id < b.id ? -1 : 1);
}

/** What is wrong with a proposal's own contents, or null. */
export function searchTermProposalRefusal(value: unknown): string | null {
  const row = record(value);
  if (row === null) return 'A proposal must be an object';
  const terms = row.terms;
  if (!Array.isArray(terms) || terms.length === 0) return 'Name at least one search term';
  if (terms.length > SERP_PANEL_QUERY_LIMIT) return `${terms.length} search terms · the limit is ${SERP_PANEL_QUERY_LIMIT}`;
  const seen = new Set<string>();
  for (const term of terms) {
    if (typeof term !== 'string' || term.trim() === '') return 'A search term must not be blank';
    if (term.length > SEARCH_TERM_MAX_LENGTH) return `A search term must be ${SEARCH_TERM_MAX_LENGTH} characters or fewer`;
    if (seen.has(searchTermKey(term))) return `${JSON.stringify(term)} is named twice`;
    seen.add(searchTermKey(term));
  }
  if (typeof row.reason !== 'string' || row.reason.trim() === '') return 'A proposal needs a reason';
  if (row.reason.length > SEARCH_TERM_REASON_MAX_LENGTH) return `The reason must be ${SEARCH_TERM_REASON_MAX_LENGTH} characters or fewer`;
  if (row.until !== undefined && !calendarDate(row.until)) return 'The end date must be a date, YYYY-MM-DD';
  return null;
}

/** A site's stored rows out of the settings document; null without an entry. */
function storedRows(document: unknown, asset: string): readonly JsonValue[] | null {
  const entry = record(record(document)?.assets)?.[asset];
  if (entry === undefined || entry === null) return null;
  return (queriesOf(entry) ?? []) as readonly JsonValue[];
}

export interface SkippedSearchTerm { term: string; because: 'tracked' | 'pending' }

export type SearchTermPlan =
  | { ok: true; proposal: SearchTermProposal; skipped: SkippedSearchTerm[] }
  | { ok: false; detail: string; skipped: SkippedSearchTerm[] };

/**
 * The proposal a request becomes against the document it is written into. A
 * term already tracked or already waiting is left out and named. Every waiting
 * term counts toward the limit, so what is waiting can always be accepted in
 * full while the tracked list stays as it is.
 */
export function planSearchTermProposal(document: unknown, request: SearchTermRequest, at: { today: string; now: string }): SearchTermPlan {
  const refused = (detail: string, skipped: SkippedSearchTerm[] = []): SearchTermPlan => ({ ok: false, detail, skipped });
  const invalid = searchTermProposalRefusal(request);
  if (invalid !== null) return refused(invalid);
  if (request.until !== undefined && request.until < at.today) return refused(`The end date ${request.until} has passed`);
  const tracked = trackedSearchTerms(storedRows(document, request.asset) ?? [], at.today);
  const waiting = pendingSearchTerms(document, request.asset).flatMap(({ terms }) => terms);
  const trackedKeys = new Set(tracked.map((row) => searchTermKey(searchTermOf(row) ?? '')));
  const waitingKeys = new Set(waiting.map(searchTermKey));
  const skipped: SkippedSearchTerm[] = [];
  const terms = request.terms.map((term) => term.trim()).filter((term) => {
    const because = trackedKeys.has(searchTermKey(term)) ? 'tracked' : waitingKeys.has(searchTermKey(term)) ? 'pending' : null;
    if (because !== null) skipped.push({ term, because });
    return because === null;
  });
  if (terms.length === 0) return refused('Every term is already tracked or waiting for an answer', skipped);
  const room = Math.max(0, SERP_PANEL_QUERY_LIMIT - tracked.length - waiting.length);
  if (terms.length > room) {
    return refused(`${terms.length} new terms, room for ${room} · the limit is ${SERP_PANEL_QUERY_LIMIT}, with ${tracked.length} tracked and ${waiting.length} waiting`, skipped);
  }
  return {
    ok: true, skipped,
    proposal: {
      asset: request.asset, terms, reason: request.reason.trim(),
      ...(request.until === undefined ? {} : { until: request.until }),
      proposedAt: at.now,
    },
  };
}

type TermOp = FileJsonSetOp | FileJsonInsertOp | FileJsonDeleteOp;

const token = (key: string) => key.replace(/~/gu, '~0').replace(/\//gu, '~1');
const proposalPointer = (id: string) => `/proposals/${token(id)}`;
const asJson = (proposal: SearchTermProposal): JsonValue => ({ ...proposal });
const stored = ({ id: _id, ...proposal }: PendingSearchTerms): JsonValue => asJson(proposal);

/** The write that files a proposal: its own key, or the whole map in a
 * document saved before proposals existed. */
export function proposeSearchTermsOp(document: unknown, id: string, proposal: SearchTermProposal): FileJsonInsertOp {
  const held = record(document)?.proposals;
  return held === undefined || held === null
    ? { kind: 'file-json-insert', file: SEARCH_TERMS_FILE, pointer: '/proposals', value: { [id]: asJson(proposal) } }
    : { kind: 'file-json-insert', file: SEARCH_TERMS_FILE, pointer: proposalPointer(id), value: asJson(proposal) };
}

export interface SearchTermChange { ops: TermOp[]; undo: TermOp[]; added: string[] }

/** The answer that adds nothing. */
export function declineSearchTermsChange(proposal: PendingSearchTerms): SearchTermChange {
  const pointer = proposalPointer(proposal.id);
  return {
    ops: [{ kind: 'file-json-delete', file: SEARCH_TERMS_FILE, pointer, expect: stored(proposal) }],
    undo: [{ kind: 'file-json-insert', file: SEARCH_TERMS_FILE, pointer, value: stored(proposal) }],
    added: [],
  };
}

/**
 * The answer that tracks the terms, as one guarded changeset, or why it cannot
 * be given now. `rows` is the site's stored list (null without an entry), which
 * can have changed since the proposal: a term tracked in the meantime is not
 * added again, and a term whose earlier end date has passed starts again in
 * its own row.
 */
export function acceptSearchTermsChange(
  proposal: PendingSearchTerms,
  rows: readonly JsonValue[] | null,
  today: string,
): { ok: true; change: SearchTermChange } | { ok: false; detail: string } {
  if (proposal.until !== undefined && proposal.until < today) return { ok: false, detail: 'End date passed' };
  const held = rows ?? [];
  const at = new Map(held.flatMap((row, index) => {
    const term = searchTermOf(row);
    return term === null ? [] : [[searchTermKey(term), { row, index }] as const];
  }));
  const wanted = proposal.terms.filter((term) => {
    const before = at.get(searchTermKey(term));
    return before === undefined || searchTermEnded(before.row, today);
  });
  if (wanted.length === 0) return { ok: false, detail: 'Already tracked' };
  const tracked = trackedSearchTerms(held, today).length;
  if (tracked + wanted.length > SERP_PANEL_QUERY_LIMIT) {
    return { ok: false, detail: `Over the limit · ${tracked + wanted.length}/${SERP_PANEL_QUERY_LIMIT}` };
  }
  const row = (term: string, label?: unknown): JsonValue =>
    proposal.until === undefined && typeof label !== 'string'
      ? term
      : { query: term, ...(typeof label === 'string' ? { label } : {}), ...(proposal.until === undefined ? {} : { until: proposal.until }) };
  const answered = declineSearchTermsChange(proposal);
  const entry = `/assets/${token(proposal.asset)}`;
  if (rows === null) {
    const value: JsonValue = { queries: wanted.map((term) => row(term)) };
    return { ok: true, change: {
      added: wanted,
      ops: [{ kind: 'file-json-insert', file: SEARCH_TERMS_FILE, pointer: entry, value }, ...answered.ops],
      undo: [{ kind: 'file-json-delete', file: SEARCH_TERMS_FILE, pointer: entry, expect: value }, ...answered.undo],
    } };
  }
  const ops: TermOp[] = [];
  const undo: TermOp[] = [];
  let end = held.length;
  for (const term of wanted) {
    const before = at.get(searchTermKey(term));
    if (before !== undefined) {
      const pointer = `${entry}/queries/${before.index}`;
      const value = row(term, record(before.row)?.label);
      ops.push({ kind: 'file-json-set', file: SEARCH_TERMS_FILE, pointer, expect: before.row, value });
      undo.push({ kind: 'file-json-set', file: SEARCH_TERMS_FILE, pointer, expect: value, value: before.row });
    } else {
      ops.push({ kind: 'file-json-insert', file: SEARCH_TERMS_FILE, pointer: `${entry}/queries/-`, value: row(term) });
      undo.push({ kind: 'file-json-delete', file: SEARCH_TERMS_FILE, pointer: `${entry}/queries/${end}`, expect: row(term) });
      end += 1;
    }
  }
  // Reversed, so the last row added leaves first and no delete moves another.
  return { ok: true, change: { added: wanted, ops: [...ops, ...answered.ops], undo: [...undo.reverse(), ...answered.undo] } };
}

/** Keeps a term past its end date: the same row without one. `index` is the
 * row's place in the stored list. */
export function keepSearchTermChange(asset: string, index: number, row: JsonValue): SearchTermChange {
  const { until: _until, ...rest } = record(row) ?? {};
  const kept = (Object.keys(rest).length === 1 && typeof rest.query === 'string' ? rest.query : rest) as JsonValue;
  const pointer = `/assets/${token(asset)}/queries/${index}`;
  return {
    ops: [{ kind: 'file-json-set', file: SEARCH_TERMS_FILE, pointer, expect: row, value: kept }],
    undo: [{ kind: 'file-json-set', file: SEARCH_TERMS_FILE, pointer, expect: kept, value: row }],
    added: [],
  };
}

/** Where the owner answers an asset's proposals, on the Tower. */
export function searchTermSettingsPath(asset: string): string {
  return `/assets/${encodeURIComponent(asset)}/settings#tracked-panels`;
}

// ── one site's terms, as an agent reads them ────────────────────────────────

export interface TrackedSearchTerm { term: string; label?: string; until?: string }
export interface SearchTermsReport {
  asset: string;
  /** The date an end date is compared with, in the workspace's time zone. */
  today: string;
  tracked: TrackedSearchTerm[];
  /** Terms still listed whose end date has passed; none is collected. */
  ended: TrackedSearchTerm[];
  pending: (PendingSearchTerms & { estimatedCost: SearchTermCost })[];
  limit: number;
  /** How many more terms can be proposed now. */
  room: number;
  estimatedCost: SearchTermCost;
  collection: { cadence: 'weekly'; devices: readonly string[]; resultsPerPage: number; estimatedUsdPerPage: number };
}

/** The bill a set of terms adds, and what it is a price for. */
export const SEARCH_TERM_COLLECTION: SearchTermsReport['collection'] = Object.freeze({
  cadence: 'weekly', devices: SERP_PANEL_DEVICES, resultsPerPage: SERP_PANEL_DEPTH, estimatedUsdPerPage: SERP_PANEL_CALL_USD,
});

export function searchTermsReport(document: unknown, asset: string, today: string): SearchTermsReport {
  const rows = storedRows(document, asset) ?? [];
  const named = (row: JsonValue): TrackedSearchTerm[] => {
    const term = searchTermOf(row), label = record(row)?.label, until = searchTermUntil(row);
    return term === null ? [] : [{ term, ...(typeof label === 'string' ? { label } : {}), ...(until === null ? {} : { until }) }];
  };
  const tracked = trackedSearchTerms(rows, today).flatMap(named);
  const pending = pendingSearchTerms(document, asset);
  const waiting = pending.reduce((count, { terms }) => count + terms.length, 0);
  return {
    asset, today, tracked,
    ended: rows.filter((row) => searchTermEnded(row, today)).flatMap(named),
    pending: pending.map((proposal) => ({ ...proposal, estimatedCost: searchTermCost(proposal.terms.length) })),
    limit: SERP_PANEL_QUERY_LIMIT, room: Math.max(0, SERP_PANEL_QUERY_LIMIT - tracked.length - waiting),
    estimatedCost: searchTermCost(tracked.length),
    collection: SEARCH_TERM_COLLECTION,
  };
}

/** One proposal as the Tower hands it to the ingest, with who is asking. A
 * hosted ingest reads that from the caller's own token instead. */
export interface ProposeSearchTermsInput extends SearchTermRequest { actor: string }

/** What filing a proposal answers. `conflict` is a settings save that landed
 * in between each time it was tried; nothing was filed. */
export type ProposeSearchTermsResult =
  | { ok: true; proposal: PendingSearchTerms; estimatedCost: SearchTermCost; skipped: SkippedSearchTerm[] }
  | { ok: false; error: 'unknown_asset' | 'invalid_proposal' | 'conflict'; detail: string; skipped: SkippedSearchTerm[] };
