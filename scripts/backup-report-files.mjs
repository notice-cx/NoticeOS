// The report files of a local backup set: each one kept as a file under
// `report-files/`, with a list of their SHA-256 hashes beside the folder. A file
// that the previous set already holds is a hard link to that copy, so it takes
// no new space and stays on disk until the last set that holds it is removed.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileDigest } from './backup-archive.mjs';
import { backupSetDay, isBackupRetry } from './backup-retention.mjs';

/** The folder a set's report files are in, and the folder its archive unpacks to. */
export const REPORT_FILES = 'report-files';
/** One line per file, as `sha256sum` writes and checks them from the set's folder. */
export const REPORT_FILES_LIST = `${REPORT_FILES}.sha256`;
/** The same folder as one file, in an offsite copy and in a set of an older version. */
export const REPORT_FILES_ARCHIVE = `${REPORT_FILES}.tar.gz`;

/** The report files folder of the newest set under `root` that recorded one, or null. */
export async function previousReportFiles(root, { io = fs } = {}) {
  let newest = null;
  for (const entry of await io.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || (backupSetDay(entry.name) === null && !isBackupRetry(entry.name))) continue;
    let record;
    try { record = JSON.parse(await io.readFile(path.join(root, entry.name, 'backup.json'), 'utf8')); }
    catch { continue; } // Nothing to share with: every file is copied instead.
    const startedAt = Date.parse(record?.startedAt);
    if (record?.reportFiles?.folder !== REPORT_FILES || !Number.isFinite(startedAt)) continue;
    if (newest === null || startedAt > newest.startedAt) newest = { startedAt, folder: path.join(root, entry.name, REPORT_FILES) };
  }
  return newest?.folder ?? null;
}

/**
 * Keep `source` as `output`: a hard link to `previous` when that copy has the
 * same bytes, else a new copy. Either way `output` is read back and must match
 * `source`, so a damaged copy is never carried into the new set. With `owner`,
 * a copy with another owner or mode is not shared: correcting it would change
 * the earlier set too. Returns the file's size and SHA-256.
 */
export async function keepReportFile(source, output, previous, { io = fs, owner = null } = {}) {
  const wanted = await fileDigest(source, { io });
  const matches = async () => {
    const kept = await fileDigest(output, { io });
    return kept.bytes === wanted.bytes && kept.sha256 === wanted.sha256;
  };
  if (previous !== null) {
    try {
      const stat = await io.lstat(previous);
      const shareable = stat.isFile() && (!owner
        || (stat.uid === owner.operatorUid && stat.gid === owner.operatorGid && (stat.mode & 0o777) === 0o600));
      if (shareable) {
        await io.link(previous, output);
        if (await matches()) return wanted;
      }
    } catch { /* Not in the previous set, or this disk has no hard links: copied below. */ }
    await io.rm(output, { force: true });
  }
  await io.copyFile(source, output);
  if (!await matches()) throw new Error('The copy differs from its source');
  return wanted;
}

/** Write the list of `files` (name to size and SHA-256) and return what `backup.json` records about them. */
export async function writeReportFilesList(set, files, { io = fs } = {}) {
  let list = '', bytes = 0;
  for (const [name, file] of files) {
    // `sha256sum` marks such a name with a different line format.
    if (/[\\\r\n]/u.test(name)) throw new Error('A report file has a name that the list cannot hold');
    list += `${file.sha256}  ${REPORT_FILES}/${name.split(path.sep).join('/')}\n`;
    bytes += file.bytes;
  }
  const output = path.join(set, REPORT_FILES_LIST);
  await io.writeFile(output, list, { flag: 'wx', mode: 0o600 });
  return { files: files.size, bytes, list: { file: REPORT_FILES_LIST, sha256: (await fileDigest(output, { io })).sha256 } };
}
