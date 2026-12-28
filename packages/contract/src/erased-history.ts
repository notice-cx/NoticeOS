// Erasing a removed asset's history: the one database step the Tower's Erase
// history and the cleanup after it share, and what is still left of an erase.
//
// The rows go in one transaction. The asset's files, in the raw archive and in
// the data panel folders, cannot go with them, so they are deleted afterwards
// by passes that repeat until one finds nothing left. What a pass still owes is
// derived from the `asset.erase` change record, written in the transaction that
// deleted the rows and never edited, so an interrupted pass, a restart or a
// lost progress row leaves the work due rather than forgotten.

import { assetSpendToKeep, type MeteredSpendQuery, type MeteredSpendWrite } from './metered-spend.js';

export type EraseOutcome =
  | { outcome: 'erased'; deleted: number }
  | { outcome: 'unknown_asset' | 'system' | 'not_removed' };

function eraseOutcome(value: unknown): EraseOutcome {
  const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : value;
  if (!parsed || typeof parsed !== 'object') throw new Error('Erase returned no outcome.');
  const { outcome, deleted } = parsed as { outcome?: unknown; deleted?: unknown };
  if (outcome === 'unknown_asset' || outcome === 'system' || outcome === 'not_removed') return { outcome };
  if (outcome !== 'erased' || !deleted || typeof deleted !== 'object') throw new Error('Erase returned an unknown outcome.');
  const counts = Object.values(deleted as Record<string, unknown>);
  if (!counts.every((n): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)) {
    throw new Error('Erase returned an invalid count.');
  }
  return { outcome, deleted: counts.reduce((sum, n) => sum + n, 0) };
}

/** Empties every document of what people decided about the asset: its goal, its
 * corrections, its source answers, its approvals. The application may not delete
 * a document, and an empty one reads as none. The key ends in a hash of the
 * asset's id and creation time (apps/tower/worker/workspace-document.ts), so a
 * new kind of document is covered too. */
async function emptyAssetDocuments(tx: MeteredSpendWrite, asset: string): Promise<void> {
  await tx.execute(
    `UPDATE noticeos.config_documents d SET body = '{}'::json, version = d.version + 1, updated_at = now(), updated_by = NULL
       FROM noticeos.assets a
      WHERE a.asset_id = $1 AND d.workspace_id = a.workspace_id AND d.body::text <> '{}'
        AND d.document_key LIKE '%-' || encode(sha256(convert_to(
          format('["%s","%s"]', a.asset_id, to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')), 'UTF8')), 'hex')`,
    [asset]);
}

/** Delete every row a removed asset recorded, in the caller's transaction,
 * empty its documents, and keep what it spent on paid data this month without
 * its name. The store refuses an asset that is not removed. */
export async function eraseRemovedAsset(tx: MeteredSpendWrite, asset: string): Promise<EraseOutcome> {
  const keepSpend = await assetSpendToKeep(tx, asset);
  const [row] = await tx.query<{ result: unknown }>('SELECT noticeos.erase_removed_asset($1) AS result', [asset]);
  const erased = eraseOutcome(row?.result);
  if (erased.outcome === 'erased') {
    await emptyAssetDocuments(tx, asset);
    await keepSpend();
  }
  return erased;
}

/** Work started before an erase can still write for this long after it: the
 * longest collection or panel build is stopped at 15 minutes. An erase counts
 * as finished only after a pass that began later than this. */
export const ERASE_SETTLES_AFTER_MS = 30 * 60_000;

/** A collection of many assets can reach the erased one hours after it started.
 * Rows it writes within this time of the erase are deleted too. What a person
 * records for the removed asset later is theirs and stays. */
export const ERASE_LATE_WRITES_MS = 24 * 60 * 60_000;

/** Where the files of an erase stand. Kept as one `integration_leases` row an
 * asset, under {@link erasedFilesKey}, in that table's JSON column. */
export interface ErasedFilesProgress {
  /** The change record this progress is about. A later erase starts anew. */
  erase: string;
  /** When the latest pass began. */
  triedAt: string;
  /** The part of the latest pass that has not been confirmed done, or null. */
  left: 'archive' | 'folders' | null;
  /** The data panel folders were deleted once since the erase. A panel refresh
   * and that delete take the same lock, so what is built later is new. */
  foldersGone: boolean;
  /** A history folder holds archived tables with rows of every asset in the
   * workspace, and those stay (scripts/asset-folders.mjs). */
  tables: boolean;
  /** Set by the pass that found nothing left after the erase had settled. */
  finishedAt: string | null;
}

export const ERASED_FILES_OWNER = 'erase-history';
export const erasedFilesKey = (asset: string): string => `erased-files:${asset}`;

export interface ErasedFiles {
  asset: string;
  /** The number of the asset's latest `asset.erase` change record. */
  erase: string;
  erasedAt: string;
  /** When the asset first came back after this erase, or null. Since then it
   * records and stores again: only what is older than the erase is still owed. */
  restoredAt: string | null;
  /** The asset, never restored, has a report run or a paid request that
   * something already running wrote after the erase. */
  late: boolean;
  /** Null until the first pass over this erase. */
  progress: ErasedFilesProgress | null;
  finished: boolean;
}

function progressOf(value: string | null, erase: string): ErasedFilesProgress | null {
  if (value === null) return null;
  let row: Partial<Record<keyof ErasedFilesProgress, unknown>> | null;
  try { row = JSON.parse(value) as typeof row; } catch { return null; }
  if (!row || typeof row !== 'object' || row.erase !== erase || typeof row.triedAt !== 'string' || !Number.isFinite(Date.parse(row.triedAt))) return null;
  return {
    erase, triedAt: row.triedAt,
    left: row.left === null || row.left === 'folders' ? row.left : 'archive', foldersGone: row.foldersGone === true, tables: row.tables === true,
    finishedAt: typeof row.finishedAt === 'string' && Number.isFinite(Date.parse(row.finishedAt)) ? row.finishedAt : null,
  };
}

/** The latest erase of every asset that had one, or of one asset, with whether
 * its files are all gone. A late row makes a finished erase unfinished again. */
export async function readErasedFiles(tx: MeteredSpendQuery, asset: string | null = null): Promise<ErasedFiles[]> {
  const rows = await tx.query<{ asset: string; erase: string; at: string; restored: string | null; late: boolean; progress: string | null }>(
    `WITH erased AS (
       SELECT DISTINCT ON (c.asset_id) c.workspace_id, c.asset_id, c.mutation_id, c.recorded_at
         FROM noticeos.workspace_mutation_audit c
        WHERE c.event = 'asset.erase' ${asset === null ? '' : 'AND c.asset_id = $3'}
        ORDER BY c.asset_id, c.mutation_id DESC)
     SELECT e.asset_id AS asset, e.mutation_id::text AS erase,
            to_char(e.recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at,
            to_char(COALESCE((
              SELECT min(c.recorded_at) FROM noticeos.workspace_mutation_audit c
               WHERE c.workspace_id = e.workspace_id AND c.asset_id = e.asset_id AND c.mutation_id > e.mutation_id
                 AND c.event = 'asset.column' AND c.subject ->> 'column' = 'status'),
              CASE WHEN a.status <> 'retired' THEN e.recorded_at END) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS restored,
            (EXISTS (SELECT 1 FROM noticeos.archive_runs r
                      WHERE r.workspace_id = e.workspace_id AND r.asset_id = e.asset_id AND r.requested_at < e.recorded_at + $2::interval)
             OR EXISTS (SELECT 1 FROM noticeos.dataforseo_request_charges r
                         WHERE r.workspace_id = e.workspace_id AND r.asset_id = e.asset_id AND r.reserved_at < e.recorded_at + $2::interval)) AS late,
            l.sites::text AS progress
       FROM erased e
       JOIN noticeos.assets a ON a.workspace_id = e.workspace_id AND a.asset_id = e.asset_id
       LEFT JOIN noticeos.integration_leases l ON l.workspace_id = e.workspace_id AND l.lease_key = $1 || e.asset_id
      ORDER BY e.mutation_id`,
    [erasedFilesKey(''), `${ERASE_LATE_WRITES_MS} milliseconds`, ...(asset === null ? [] : [asset])]);
  return rows.map((row) => {
    const progress = progressOf(row.progress, row.erase), late = row.late && row.restored === null;
    return { asset: row.asset, erase: row.erase, erasedAt: row.at, restoredAt: row.restored, late, progress,
      finished: !late && progress !== null && progress.finishedAt !== null };
  });
}
