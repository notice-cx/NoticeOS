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
 * JSON, `deleteFolders` deletes one asset's folders. Answers how many erases
 * are not finished yet and how many folders could not be deleted.
 */
export async function finishErasedFiles({ call, deleteFolders }) {
  let answer = await call({}), failed = 0;
  if (!Array.isArray(answer?.folders) || !Number.isInteger(answer.unfinished)) throw new Error('The erased files answer is unreadable.');
  for (const { asset, triedAt } of answer.folders) {
    let deleted = true;
    try { await deleteFolders(asset); } catch { deleted = false; failed++; }
    answer = await call({ folders: [{ asset, triedAt, deleted }] });
  }
  return { unfinished: answer.unfinished, failed };
}
