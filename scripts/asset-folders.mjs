// One asset's data panel folders on this computer, and how they are deleted
// after its history was erased.

import fs from 'node:fs/promises';
import path from 'node:path';
import { holdLock } from './history-files.mjs';

async function found(file) {
  try { return await fs.lstat(file); } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Delete one asset's data panel folders. `reports` holds the link to its latest
 * report and, beside it, the folder of every kept version; `history` holds its
 * Parquet files and the lock a panel refresh takes, which this takes too, so no
 * refresh writes a folder while it goes. `others` are the roots with one plain
 * folder an asset. A link is deleted, never followed.
 */
export async function deleteAssetFolders(asset, { reports, history, others = [] }) {
  // An id with any other character never had a folder (signal-panel-paths.mts).
  if (typeof asset !== 'string' || !/^[a-z0-9.-]+$/u.test(asset) || asset === '.' || asset === '..') return;
  const release = await found(history)
    ? await holdLock(path.join(history, `${asset}.refresh.lock`), () => new Error('A panel refresh holds this folder.')) : null;
  try {
    // The link first, so a reader never finds a report with files missing.
    const latest = path.join(reports, asset), versions = `${latest}.reports`;
    // `<asset>.reports` is this asset's folder of versions, or the link of an
    // asset whose own id ends that way. Each is told apart by what it is.
    if (!(asset.endsWith('.reports') && (await found(latest))?.isDirectory())) await fs.rm(latest, { recursive: true, force: true });
    if ((await found(versions))?.isDirectory()) await fs.rm(versions, { recursive: true, force: true });
    for (const root of [history, ...others]) await fs.rm(path.join(root, asset), { recursive: true, force: true });
  } finally { await release?.(); }
}
