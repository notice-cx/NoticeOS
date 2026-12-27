// Where a watch window lives. A window is one `noticeos.watch_windows` row:
// its registration, fixed, and its close, one-way. Each offset the sweep has
// read is one `noticeos.watch_window_readings` row, and that table's key
// (window, offset) is what stops a re-run from reading an offset twice. Every
// caller speaks `WatchWindowRow` (@noticeos/contract); this module turns the
// store's rows into that shape and back, and nothing else does.

import type { WatchWindowRow } from '@noticeos/contract';
import { DEPLOY_CHECK_ID_PREFIX, PLAN_CHECK_ID_PREFIX, replacedCheckSql } from '@noticeos/contract/deploy-checks';
import { deployReferences } from '@noticeos/contract/deploy-references';
import { javascriptInstant, type Transaction } from '@noticeos/postgres';
import { annotationsMentioning } from './annotations.js';
import type { WatchReading } from './watch-windows.js';

/** A window's own columns, as the store keeps them. */
interface WindowRecord extends Record<string, unknown> {
  window_id: string;
  asset_id: string;
  ref_kind: string;
  ref: string;
  metric_integration: string;
  metric: string;
  scope: string | null;
  registered_at: string;
  baseline_start: string;
  baseline_end: string;
  check_offsets: number[];
  thresholds: string | null;
  status: string;
  outcome: string | null;
  last_checked_at: string | null;
  closed_at: string | null;
  note: string | null;
  outcome_note: string | null;
  created_at: string;
  readback_bead: string | null;
  readback_posted_at: string | null;
}

interface ReadingRecord extends Record<string, unknown> {
  window_id: string;
  offset_days: number;
  check_date: string;
  checked_at: string;
  final: boolean;
  baseline: string | null;
  post: string | null;
  delta_pct: number | null;
  pre_change_days: number;
}

const WINDOW_COLUMNS = `window_id, asset_id, ref_kind, ref, metric_integration, metric, scope::text AS scope,
       registered_at, baseline_start, baseline_end, check_offsets, thresholds::text AS thresholds,
       status, outcome, last_checked_at, closed_at, note, outcome_note, created_at,
       readback_bead, readback_posted_at`;

/** `jsonb` text as `JSON.stringify` writes it. */
function compactJson(text: string | null): string | null {
  return text === null ? null : JSON.stringify(JSON.parse(text));
}

function instantOrNull(value: string | null): string | null {
  return value === null ? null : javascriptInstant(value);
}

/** A window as a `WatchWindowRow`, its readings in offset order. */
function asRow(record: WindowRecord, readings: readonly WatchReading[]): WatchWindowRow {
  return {
    id: record.window_id,
    asset: record.asset_id,
    ref_kind: record.ref_kind,
    ref: record.ref,
    metric_integration: record.metric_integration,
    metric: record.metric,
    scope_json: compactJson(record.scope),
    registered_at: javascriptInstant(record.registered_at),
    baseline_start: record.baseline_start,
    baseline_end: record.baseline_end,
    check_offsets_json: JSON.stringify(record.check_offsets),
    thresholds_json: compactJson(record.thresholds),
    readings_json: JSON.stringify(readings),
    status: record.status,
    outcome: record.outcome,
    last_checked_at: instantOrNull(record.last_checked_at),
    closed_at: instantOrNull(record.closed_at),
    note: record.note,
    outcome_note: record.outcome_note,
    created_at: javascriptInstant(record.created_at),
    readback_bead: record.readback_bead,
    readback_posted_at: instantOrNull(record.readback_posted_at),
  };
}

function asReading(record: ReadingRecord): WatchReading {
  // A planned check's evidence has no column of its own: it is kept inside `post`.
  const { evidence, ...post } = record.post === null ? {} as Record<string, unknown> : JSON.parse(record.post);
  return {
    offset_days: record.offset_days,
    check_date: record.check_date,
    checked_at: javascriptInstant(record.checked_at),
    final: record.final,
    baseline: record.baseline === null ? null : JSON.parse(record.baseline),
    post: record.post === null ? null : post,
    delta_pct: record.delta_pct,
    pre_change_days: record.pre_change_days,
    ...(evidence ? { evidence } : {}),
  };
}

/** These windows with their readings, in the order the records came. */
async function withReadings(tx: Transaction, records: WindowRecord[]): Promise<WatchWindowRow[]> {
  if (records.length === 0) return [];
  const rows = await tx.query<ReadingRecord>(
    `SELECT window_id, offset_days, check_date, checked_at, final, baseline::text AS baseline,
            post::text AS post, delta_pct, pre_change_days
       FROM noticeos.watch_window_readings
      WHERE window_id = ANY($1::text[])
      ORDER BY window_id, offset_days`,
    [records.map((record) => record.window_id)],
  );
  const byWindow = new Map<string, WatchReading[]>();
  for (const row of rows) {
    const list = byWindow.get(row.window_id) ?? [];
    list.push(asReading(row));
    byWindow.set(row.window_id, list);
  }
  return records.map((record) => asRow(record, byWindow.get(record.window_id) ?? []));
}

/** Every open window, oldest registration first (ties by id: Postgres keeps
 * no insertion order). */
export async function readOpenWindows(tx: Transaction): Promise<WatchWindowRow[]> {
  const records = await tx.query<WindowRecord>(
    `SELECT ${WINDOW_COLUMNS}
       FROM noticeos.watch_windows
      WHERE status = 'open'
      ORDER BY registered_at ASC, window_id COLLATE "C" ASC`,
  );
  return withReadings(tx, records);
}

/** What makes two registrations the same bet. */
export interface WatchBet {
  asset: string;
  refKind: string;
  ref: string;
  integration: string;
  metric: string;
  /** The scope as JSON text, or null for the whole site. */
  scopeJson: string | null;
}

/**
 * Hold one bet until the transaction ends, so two registrations of it at once
 * are one window: each reads, decides and writes under it.
 */
export async function holdBet(tx: Transaction, bet: WatchBet): Promise<void> {
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    `noticeos.watch-bet:${tx.workspaceId}:${JSON.stringify([bet.asset, bet.refKind, bet.ref, bet.integration, bet.metric, bet.scopeJson])}`,
  ]);
}

/** The window already holding this bet, the first registered, or null. A
 * scope is the same scope when it is the same JSON value. A replaced window
 * answered nothing, so its bet is free. */
export async function findBet(tx: Transaction, bet: WatchBet): Promise<WatchWindowRow | null> {
  const records = await tx.query<WindowRecord>(
    `SELECT ${WINDOW_COLUMNS}
       FROM noticeos.watch_windows w
      WHERE asset_id = $1 AND ref_kind = $2 AND ref = $3
        AND metric_integration = $4 AND metric = $5
        AND scope IS NOT DISTINCT FROM $6::jsonb
        AND NOT ${replacedCheckSql('w')}
      ORDER BY created_at ASC, window_id COLLATE "C" ASC
      LIMIT 1`,
    [bet.asset, bet.refKind, bet.ref, bet.integration, bet.metric, bet.scopeJson],
  );
  const [row] = await withReadings(tx, records);
  return row ?? null;
}

/**
 * Hold one task's checks on one asset until the transaction ends. Every
 * registration that names a task takes it before its bet, so a check opened by
 * hand and one registered from the task's deploy each see the other's.
 */
export async function holdTaskChecks(tx: Transaction, asset: string, task: string): Promise<void> {
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    `noticeos.watch-task:${tx.workspaceId}:${JSON.stringify([asset, task])}`,
  ]);
}

/**
 * The first check registered for a task on this asset, or null: one that owes
 * the task its result, one registered against the task's id, or one registered
 * against a change that names the task. The change is asked too because a
 * closed check's result can be handed to a new review task. A replaced check
 * is no longer the task's.
 */
export async function findTaskCheck(tx: Transaction, asset: string, task: string): Promise<WatchWindowRow | null> {
  const mentions = await annotationsMentioning(tx, asset, task);
  const changes = mentions.filter((change) => change.ref === task || deployReferences(change).task === task);
  const records = await tx.query<WindowRecord>(
    `SELECT ${WINDOW_COLUMNS}
       FROM noticeos.watch_windows w
      WHERE asset_id = $1
        AND (readback_bead = $2 OR ref = $2 OR (ref_kind = 'annotation' AND ref = ANY($3::text[])))
        AND NOT ${replacedCheckSql('w')}
      ORDER BY created_at ASC, window_id COLLATE "C" ASC
      LIMIT 1`,
    [asset, task, changes.map((change) => String(change.id))],
  );
  const [row] = await withReadings(tx, records);
  return row ?? null;
}

/** One new window's registration. */
export interface NewWindow extends WatchBet {
  id: string;
  registeredAt: string;
  baselineStart: string;
  baselineEnd: string;
  offsets: number[];
  /** JSON text, or null. */
  thresholdsJson: string | null;
  note: string | null;
  readbackTask: string | null;
}

/** Register a window; the stored row. */
export async function insertWindow(tx: Transaction, window: NewWindow): Promise<WatchWindowRow | null> {
  const records = await tx.query<WindowRecord>(
    `INSERT INTO noticeos.watch_windows
       (workspace_id, window_id, asset_id, ref_kind, ref, metric_integration, metric, scope,
        registered_at, baseline_start, baseline_end, check_offsets, thresholds, note, readback_bead)
     VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::timestamptz, $10::date, $11::date,
             $12::integer[], $13::jsonb, $14, $15)
     RETURNING ${WINDOW_COLUMNS}`,
    [
      tx.workspaceId,
      window.id,
      window.asset,
      window.refKind,
      window.ref,
      window.integration,
      window.metric,
      window.scopeJson,
      window.registeredAt,
      window.baselineStart,
      window.baselineEnd,
      window.offsets,
      window.thresholdsJson,
      window.note,
      window.readbackTask,
    ],
  );
  const [row] = await withReadings(tx, records);
  return row ?? null;
}

/** Append readings a sweep took; an offset already read is kept as it was. */
export async function appendReadings(tx: Transaction, windowId: string, readings: readonly WatchReading[]): Promise<void> {
  for (const reading of readings) {
    await tx.execute(
      `INSERT INTO noticeos.watch_window_readings
         (workspace_id, window_id, offset_days, check_date, checked_at, final, baseline, post, delta_pct, pre_change_days)
       VALUES ($1::uuid, $2, $3, $4::date, $5::timestamptz, $6, $7::jsonb, $8::jsonb, $9, $10)
       ON CONFLICT DO NOTHING`,
      [
        tx.workspaceId,
        windowId,
        reading.offset_days,
        reading.check_date,
        reading.checked_at,
        reading.final,
        reading.baseline === null ? null : JSON.stringify(reading.baseline),
        reading.post === null ? null : JSON.stringify(reading.evidence ? { ...reading.post, evidence: reading.evidence } : reading.post),
        reading.delta_pct,
        reading.pre_change_days,
      ],
    );
  }
}

/** Stamp an open window's check, holding its row to the end of the
 * transaction; false when the window is no longer open. */
export async function markChecked(tx: Transaction, windowId: string, at: string): Promise<boolean> {
  const changed = await tx.execute(
    `UPDATE noticeos.watch_windows SET last_checked_at = $2::timestamptz
      WHERE window_id = $1 AND status = 'open'`,
    [windowId, at],
  );
  return changed > 0;
}

const unread = (window: WatchWindowRow) => window.status === 'open' && window.readings_json === '[]';

/** Whether a recorded deploy opened this check and nothing has read it yet: the
 * only kind an earlier deploy may replace. */
export function isUnreadDeployCheck(window: WatchWindowRow): boolean {
  return window.id.startsWith(DEPLOY_CHECK_ID_PREFIX) && unread(window);
}

/** Whether this check was saved with a plan and nothing has read it yet. Its
 * change may still have shipped: ask for its deploy before replacing it. */
export function isUnreadPlan(window: WatchWindowRow): boolean {
  return window.id.startsWith(PLAN_CHECK_ID_PREFIX) && unread(window);
}

/**
 * Close a deploy's check or a plan that nothing has read, as replaced: it owes
 * its task no result and no page lists it. False when it is no longer such a check. The
 * row is held first, so a sweep's readings are either seen here or refused by
 * the close.
 */
export async function closeReplacedCheck(tx: Transaction, windowId: string, at: string, reason: string): Promise<boolean> {
  const held = await tx.query(
    `SELECT window_id FROM noticeos.watch_windows
      WHERE window_id = $1 AND status = 'open' AND last_checked_at IS NULL
        AND (starts_with(window_id, '${DEPLOY_CHECK_ID_PREFIX}') OR starts_with(window_id, '${PLAN_CHECK_ID_PREFIX}')) FOR UPDATE`,
    [windowId],
  );
  if (held.length === 0) return false;
  const changed = await tx.execute(
    `UPDATE noticeos.watch_windows w
        SET status = 'closed', outcome = 'unmeasurable', closed_at = $2::timestamptz, outcome_note = $3, readback_bead = NULL
      WHERE window_id = $1
        AND NOT EXISTS (SELECT 1 FROM noticeos.watch_window_readings r
                         WHERE r.workspace_id = w.workspace_id AND r.window_id = w.window_id)`,
    [windowId, at, reason],
  );
  return changed > 0;
}

/** Close an open window with its verdict, holding its row to the end of the
 * transaction; false when another sweep closed it first. */
export async function markClosed(
  tx: Transaction,
  windowId: string,
  verdict: { outcome: string; note: string },
  at: string,
): Promise<boolean> {
  const changed = await tx.execute(
    `UPDATE noticeos.watch_windows
        SET status = 'closed', outcome = $2, closed_at = $3::timestamptz,
            outcome_note = $4, last_checked_at = $3::timestamptz
      WHERE window_id = $1 AND status = 'open'`,
    [windowId, verdict.outcome, at, verdict.note],
  );
  return changed > 0;
}
