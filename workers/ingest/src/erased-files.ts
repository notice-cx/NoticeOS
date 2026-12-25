// What is left of a removed asset after Erase history: its files in the raw
// archive, and rows a collection already running wrote after the erase. One
// pass deletes both and names the assets whose data panel folders the host
// deletes next; the host answers whether they went. An erase is finished by
// the first pass that began after ERASE_SETTLES_AFTER_MS and left nothing.
//
// A pass can stop anywhere. What is owed is read from the change record
// (@noticeos/contract/erased-history), and every delete can run again.

import {
  ERASED_FILES_OWNER, ERASE_LATE_WRITES_MS, ERASE_SETTLES_AFTER_MS, eraseRemovedAsset, erasedFilesKey, readErasedFiles,
  type ErasedFiles, type ErasedFilesProgress,
} from '@noticeos/contract/erased-history';
import { lockMeteredBudget } from '@noticeos/contract/metered-spend';
import type { Transaction } from '@noticeos/postgres';
import { DATAFORSEO_CHECKPOINT_PREFIX, DATAFORSEO_REFUSED_PREFIX } from './dataforseo-dumps.js';
import { legacyArchiveThrough } from './legacy-archive.js';
import { isRecord } from './shared.js';
import { signalObjectScope, type SignalObjectScope } from './signal-objects.js';
import { boundedResponseJson } from './signal-store.js';

/** The wait after a pass that failed or was never confirmed. */
export const ERASED_FILES_RETRY_MS = 10 * 60_000;
const PAGE = 500;
const REPORT_BYTES = 32 * 1024 * 1024;

type ArchiveEnv = Parameters<typeof signalObjectScope>[0] & Pick<IngestEnv, 'RAW_SIGNALS'>;

/** One asset's pass, as the host is told of it and as it answers. */
export interface ErasedFilesPass { asset: string; triedAt: string }
export interface ErasedFolders extends ErasedFilesPass {
  deleted: boolean;
  /** Archived tables with rows of every asset stay in a history folder. */
  tables?: boolean;
}
export interface ErasedFilesAnswer {
  /** The assets whose data panel folders this pass still has to delete. */
  folders: ErasedFilesPass[];
  /** Erases not finished yet, waiting ones included. */
  unfinished: number;
}

function due(erased: ErasedFiles, nowMs: number): boolean {
  if (erased.finished) return false;
  const { progress } = erased;
  if (!progress) return true;
  const retry = Date.parse(progress.triedAt) + ERASED_FILES_RETRY_MS;
  // A complete pass before the erase settled is repeated once it has.
  return nowMs >= (progress.left === null && !erased.late ? Math.max(retry, Date.parse(erased.erasedAt) + ERASE_SETTLES_AFTER_MS) : retry);
}

async function saveProgress(tx: Transaction, asset: string, progress: ErasedFilesProgress): Promise<void> {
  await tx.execute(
    `INSERT INTO noticeos.integration_leases (workspace_id, lease_key, owner, expires_at, sites, sites_checked_at)
     VALUES ($1::uuid, $2, $3, $4::timestamptz, $5::jsonb, $4::timestamptz)
     ON CONFLICT (workspace_id, lease_key) DO UPDATE
       SET owner = excluded.owner, expires_at = excluded.expires_at, sites = excluded.sites, sites_checked_at = excluded.sites_checked_at`,
    [tx.workspaceId, erasedFilesKey(asset), ERASED_FILES_OWNER, new Date(progress.triedAt), JSON.stringify(progress)]);
}

/** A removed asset's folders go in every pass. One that came back keeps the
 * folders it has filled since: they go once, and only within a day of its
 * return, while they hold little beside the history that was erased. */
function owesFolders({ restoredAt, progress }: ErasedFiles, nowMs: number): boolean {
  return restoredAt === null || !progress?.foldersGone && nowMs < Date.parse(restoredAt) + ERASE_LATE_WRITES_MS;
}

/** Take the pass over one asset, or null when another took it. The asset row's
 * lock is the one the erase and a restore take, so neither crosses this. The
 * budget lock comes first, as in a paid request, so the two never wait for
 * each other. */
async function claimPass(env: ArchiveEnv, asset: string, nowMs: number): Promise<{ triedAt: string; folders: boolean } | null> {
  return env.STORE.write(async tx => {
    await lockMeteredBudget(tx);
    await tx.query('SELECT 1 AS locked FROM noticeos.assets WHERE asset_id = $1 FOR UPDATE', [asset]);
    const [erased] = await readErasedFiles(tx, asset);
    if (!erased || !due(erased, nowMs)) return null;
    if (erased.restoredAt === null && (erased.late || nowMs < Date.parse(erased.erasedAt) + ERASE_LATE_WRITES_MS)) await eraseRemovedAsset(tx, asset);
    const triedAt = new Date(nowMs).toISOString();
    await saveProgress(tx, asset, { erase: erased.erase, triedAt, left: 'archive', foldersGone: erased.progress?.foldersGone ?? false,
      tables: erased.progress?.tables ?? false, finishedAt: null });
    return { triedAt, folders: owesFolders(erased, nowMs) };
  });
}

/** Move the pass `triedAt` on. A pass another one replaced changes nothing. */
async function advance(env: ArchiveEnv, pass: ErasedFilesPass & Partial<ErasedFolders>, from: 'archive' | 'folders', nowMs: number, folders = false): Promise<void> {
  await env.STORE.write(async tx => {
    await tx.query('SELECT 1 AS locked FROM noticeos.assets WHERE asset_id = $1 FOR UPDATE', [pass.asset]);
    const [erased] = await readErasedFiles(tx, pass.asset);
    const progress = erased?.progress;
    if (!erased || !progress || progress.triedAt !== pass.triedAt || progress.left !== from) return;
    const settled = Date.parse(pass.triedAt) >= Date.parse(erased.erasedAt) + ERASE_SETTLES_AFTER_MS;
    await saveProgress(tx, pass.asset, folders ? { ...progress, left: 'folders' }
      : { ...progress, left: null, foldersGone: progress.foldersGone || from === 'folders', tables: from === 'folders' ? pass.tables === true : progress.tables,
        finishedAt: settled ? new Date(nowMs).toISOString() : null });
  });
}

async function folders(bucket: R2Bucket, prefix: string): Promise<string[]> {
  const found: string[] = [];
  let cursor: string | undefined;
  do {
    const page: R2Objects = await bucket.list({ prefix, delimiter: '/', ...(cursor ? { cursor } : {}) });
    found.push(...page.delimitedPrefixes);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return found;
}

/** The keys a stored record still names: another asset's report, or a report
 * this asset collected after it was restored. */
async function namedKeys(env: ArchiveEnv, scope: SignalObjectScope, keys: readonly string[]): Promise<Set<string>> {
  // A copy of an older file is named by the older file's own key.
  const recorded = new Map(keys.map(key => [scope.legacyArchiveSource(key) ?? key, key]));
  const rows = await env.STORE.read(tx => tx.query<{ key: string }>(
    `SELECT o.object_key AS key FROM noticeos.archive_objects o
      WHERE o.object_key = ANY($1::text[])
        AND EXISTS (SELECT 1 FROM noticeos.archive_runs r WHERE r.workspace_id = o.workspace_id AND r.object_seq = o.object_seq)
     UNION
     SELECT l.object_key FROM noticeos.research_log l WHERE l.object_key = ANY($1::text[])`,
    [[...recorded.keys(), ...keys]]));
  return new Set(rows.flatMap(row => [row.key, recorded.get(row.key) ?? row.key]));
}

/** Throws once the pass may no longer delete here: its workspace was closed, or
 * the host stopped waiting. */
type StillAllowed = () => Promise<void>;

/** The asset a saved report names in its own content, or null when the content
 * cannot be read as a report. A storage failure throws: the pass runs again. */
async function assetInside(bucket: R2Bucket, key: string): Promise<string | null> {
  const bytes = await (await bucket.get(key))?.arrayBuffer();
  if (!bytes) return null;
  try {
    const report = await boundedResponseJson(new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))), 'Older report', REPORT_BYTES);
    return isRecord(report) && typeof report.asset === 'string' ? report.asset : null;
  } catch { return null; }
}

/** Delete the erased asset's files from the raw archive. A file goes only when
 * it lies in this workspace's folder for this asset and its own label says
 * nothing else, no stored record names it and, for a restored asset, it is
 * older than the erase. An older file has no such folder: its label, or the
 * report inside, must name the asset, because an asset may be called what
 * another one's key contains. */
async function deleteArchivedFiles(env: ArchiveEnv, asset: string, stillAllowed: StillAllowed): Promise<{ deleted: number; kept: number }> {
  const bucket = env.RAW_SIGNALS, scope = await signalObjectScope(env);
  const own = `workspaces/${scope.workspaceId}/`, name = encodeURIComponent(asset);
  const tally = { deleted: 0, kept: 0 };
  const remove = async (objects: readonly R2Object[]) => {
    if (!objects.length) return;
    // Read after the files were listed: a file stored since the asset came back
    // can be listed before the row that names it is written, and by then the
    // return is on record.
    const [erased] = await env.STORE.read(tx => readErasedFiles(tx, asset));
    if (!erased) throw new Error('The erase is no longer on record.');
    const until = erased.restoredAt === null ? Infinity : Date.parse(erased.erasedAt);
    const named = await namedKeys(env, scope, objects.map(object => object.key));
    const going = objects.filter(({ key, uploaded, customMetadata: label }) => !named.has(key) && uploaded.getTime() <= until
      && (!label?.workspaceId || label.workspaceId === scope.workspaceId) && (!label?.asset || label.asset === asset));
    if (going.length) {
      await stillAllowed();
      await bucket.delete(going.map(object => object.key));
    }
    tally.deleted += going.length;
    tally.kept += objects.length - going.length;
  };
  const removeUnder = async (prefix: string) => {
    let cursor: string | undefined;
    do {
      const page: R2Objects = await bucket.list({ prefix, limit: PAGE, include: ['customMetadata'], ...(cursor ? { cursor } : {}) });
      await remove(page.objects);
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  };

  // raw/<provider>/<integration>/<asset>/…
  for (const provider of await folders(bucket, `${own}raw/`)) {
    if (provider === `${own}raw/legacy/`) continue;
    for (const integration of await folders(bucket, provider)) await removeUnder(`${integration}${name}/`);
  }
  for (const paid of [DATAFORSEO_CHECKPOINT_PREFIX, DATAFORSEO_REFUSED_PREFIX]) await removeUnder(`${own}${paid}/${name}/`);

  // Files from before each workspace had its own folder carry no workspace in
  // their key. The workspace that owns them lists every report among them, and
  // that list, not the bucket, names the candidates.
  const older = await scope.ownsLegacyArchive() || await legacyArchiveThrough(env, scope) !== null;
  if (older) await removeUnder(`${DATAFORSEO_CHECKPOINT_PREFIX}/${name}/`);
  const listed = await env.STORE.read(tx => tx.query<{ key: string }>(
    `SELECT object_key AS key FROM noticeos.archive_objects
      WHERE (object_key LIKE 'raw/%' OR object_key LIKE 'signals/%') AND strpos(object_key, $1) > 0 ORDER BY object_seq`, [`/${name}/`]));
  for (let index = 0; index < listed.length; index += PAGE) {
    const keys = listed.slice(index, index + PAGE).flatMap(({ key }) => [...(older ? [key] : []), scope.legacyArchiveCopy(key)])
      .filter(key => key !== null);
    const objects: R2Object[] = [];
    for (let at = 0; at < keys.length; at += 25) {
      const found = await Promise.all(keys.slice(at, at + 25).map(key => bucket.head(key)));
      for (const object of found) {
        if (!object) continue;
        if ((object.customMetadata?.asset || await assetInside(bucket, object.key)) === asset) objects.push(object);
        else tally.kept++;
      }
    }
    await remove(objects);
  }
  return tally;
}

/** Run every pass that is due in this workspace. One asset's failure leaves it
 * due and does not hold back another's. A workspace closed meanwhile ends the
 * whole run before the next group of files, and names no folder. */
export async function deleteErasedFiles(env: ArchiveEnv, nowMs: number = Date.now(), stillAllowed: StillAllowed = async () => {}): Promise<ErasedFilesAnswer> {
  const waiting = (await env.STORE.read(tx => readErasedFiles(tx))).filter(erased => !erased.finished);
  const answer: ErasedFilesAnswer = { folders: [], unfinished: waiting.length };
  for (const { asset } of waiting.filter(erased => due(erased, nowMs))) {
    await stillAllowed();
    let claimed: Awaited<ReturnType<typeof claimPass>> = null;
    try {
      claimed = await claimPass(env, asset, nowMs);
      if (!claimed) continue;
      const files = await deleteArchivedFiles(env, asset, stillAllowed);
      await advance(env, { asset, triedAt: claimed.triedAt }, 'archive', nowMs, claimed.folders);
      // Counts only: this line outlives the asset's history.
      if (files.deleted || files.kept) console.log(JSON.stringify({ event: 'erased_files', ...files }));
    } catch (error) {
      console.error(JSON.stringify({ event: 'erased_files_failed', part: 'archive', error: error instanceof Error ? error.name : 'unknown' }));
    }
    if (claimed?.folders) answer.folders.push({ asset, triedAt: claimed.triedAt });
  }
  if (!answer.folders.length) return recordErasedFolders(env, [], nowMs);
  await stillAllowed();
  return answer;
}

/** Record what the host did with the folders a pass named. */
export async function recordErasedFolders(env: ArchiveEnv, done: readonly ErasedFolders[], nowMs: number = Date.now()): Promise<ErasedFilesAnswer> {
  for (const pass of done) if (pass.deleted) await advance(env, pass, 'folders', nowMs);
  const waiting = (await env.STORE.read(tx => readErasedFiles(tx))).filter(erased => !erased.finished);
  return { folders: [], unfinished: waiting.length };
}

/** The host's request: nothing to run what is due, or the folders it handled.
 * Null when it is neither. */
export function erasedFoldersOf(value: unknown): ErasedFolders[] | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { folders: rows = [], ...rest } = value as { folders?: unknown };
  if (Object.keys(rest).length || !Array.isArray(rows) || rows.length > 1000) return null;
  return rows.every((row): row is ErasedFolders => !!row && typeof row === 'object'
    && typeof (row as ErasedFolders).asset === 'string' && typeof (row as ErasedFolders).triedAt === 'string'
    && typeof (row as ErasedFolders).deleted === 'boolean' && ['boolean', 'undefined'].includes(typeof (row as ErasedFolders).tables)) ? rows : null;
}

export async function answerErasedFiles(env: ArchiveEnv, done: readonly ErasedFolders[], stillAllowed?: StillAllowed): Promise<ErasedFilesAnswer> {
  return done.length ? recordErasedFolders(env, done) : deleteErasedFiles(env, Date.now(), stillAllowed);
}
