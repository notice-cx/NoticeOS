// The host's half of deleting what an erased asset left behind. The ingest
// Worker keeps what is owed and deletes the asset's files from the raw archive
// (workers/ingest/src/erased-files.ts); a Worker has no disk, so the process
// beside it deletes the data panel folders (asset-folders.mjs) and reports each
// one.
//
// Nothing is remembered here. A run that stops anywhere, or a folder that
// cannot be deleted, leaves the erase unfinished in the store, and a later run
// is told about it again.

/** How often the host asks. The Worker decides when each erase is due. */
export const ERASED_FILES_EVERY_MS = 5 * 60_000;
/** One request deletes the archive files of every erase that is due. */
export const ERASED_FILES_TIMEOUT_MS = 10 * 60_000;

/**
 * Run what is due: `call` sends one request to the Worker and answers with its
 * JSON, `deleteFolders` deletes one asset's folders and answers whether archived
 * tables of the whole workspace stay. Answers how many erases are not finished
 * yet, how many assets' folders could not be deleted and for how many such
 * tables stay.
 */
export async function finishErasedFiles({ call, deleteFolders }) {
  let answer = await call({}), failed = 0, tables = 0;
  if (!Array.isArray(answer?.folders) || !Number.isInteger(answer.unfinished)) throw new Error('The erased files answer is unreadable.');
  for (const { asset, triedAt } of answer.folders) {
    let deleted = true, stay = false;
    try { stay = await deleteFolders(asset); } catch { deleted = false; failed++; }
    if (stay) tables++;
    answer = await call({ folders: [{ asset, triedAt, deleted, tables: stay }] });
  }
  return { unfinished: answer.unfinished, failed, tables };
}
