// One asset's data panel folders on this computer, and how they are deleted
// after its history was erased.

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  HISTORY_FORMAT, LOCK, contentOf, generationFile, holdLock, listGenerations, pruneHistory, publishManifest, readCurrentGeneration, readGeneration,
} from './history-files.mjs';

async function found(file) {
  try { return await fs.lstat(file); } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

/** Whether a history folder holds archived table files, listed or not. */
async function hasTableFiles(folder) {
  const data = path.join(folder, 'data');
  return Boolean(await found(data)) && (await fs.readdir(data)).some((name) => name.startsWith('table-'));
}

/**
 * Delete one asset's history folder. It can also hold `tables`: rows of every
 * asset in the workspace that Postgres no longer keeps, archived once and with
 * no other copy. Those stay, in a generation of their own that names no asset,
 * and everything else goes. Nothing goes from a folder whose generations
 * cannot all be read, name another asset or list none of the tables it holds.
 */
async function deleteHistory(folder, asset) {
  const at = await found(folder);
  if (!at?.isDirectory()) {
    await fs.rm(folder, { force: true });
    return;
  }
  const release = await holdLock(path.join(folder, LOCK), () => new Error('Another run is writing this history.'));
  try {
    const manifests = [];
    for (const generation of await listGenerations(folder)) manifests.push(await readGeneration(folder, generation));
    if (manifests.some((manifest) => manifest.asset !== null && manifest.asset !== asset)) throw new Error('This history names another product.');
    const held = manifests.findLast((manifest) => manifest.tables);
    if (!held) {
      if (await hasTableFiles(folder)) throw new Error('This history holds tables that no generation names.');
      // The generations last: until then they say what the folder holds.
      await fs.rm(path.join(folder, 'data'), { recursive: true, force: true });
      await fs.rm(folder, { recursive: true, force: true });
      return;
    }
    const now = new Date().toISOString();
    let kept = manifests.at(-1);
    if (kept !== held || kept.asset !== null || kept.derivation || kept.sources || kept.datasets.length) {
      // No derivation, so a refresh of a restored asset reuses nothing of this one.
      kept = { format: HISTORY_FORMAT, asset: null, generation: kept.generation + 1, previous: kept.generation, publishedAt: now, content: null,
        derivation: null, sources: null, datasets: [], tables: held.tables };
      kept.content = contentOf(kept);
      await publishManifest(folder, kept);
    }
    for (const { generation } of manifests) {
      if (generation !== kept.generation) await fs.rm(path.join(folder, 'generations', generationFile(generation)), { force: true });
    }
    // Every data file the kept generation does not name.
    await pruneHistory(folder, now);
    for (const name of await fs.readdir(folder)) {
      if (name !== 'data' && name !== 'generations' && !name.startsWith(LOCK)) await fs.rm(path.join(folder, name), { recursive: true, force: true });
    }
  } finally { await release(); }
}

/** Whether a folder, or one below it, holds archived tables. A history folder is
 * not searched further: its data can be thousands of files. */
async function tablesBelow(folder) {
  if ((await readCurrentGeneration(folder))?.tables || await hasTableFiles(folder)) return true;
  const entries = await fs.readdir(folder, { withFileTypes: true });
  if (entries.some((entry) => entry.name === 'generations')) return false;
  for (const entry of entries) if (entry.isDirectory() && await tablesBelow(path.join(folder, entry.name))) return true;
  return false;
}

/** Whether archived tables, which hold rows of every asset, stay in any history
 * folder or in the installation's own folder. What cannot be read may hold them. */
async function holdsTables(history, installation) {
  try {
    for (const entry of await found(history) ? await fs.readdir(history, { withFileTypes: true }) : []) {
      const folder = path.join(history, entry.name);
      if (entry.isDirectory() && ((await readCurrentGeneration(folder))?.tables || await hasTableFiles(folder))) return true;
    }
    return Boolean(installation && await found(installation)) && await tablesBelow(installation);
  } catch { return true; }
}

/**
 * Delete one asset's data panel folders. `reports` holds the link to its latest
 * report and, beside it, the folder of every kept version; `history` holds its
 * Parquet files and the lock a panel refresh takes, which this takes too, so no
 * refresh writes a folder while it goes. `others` are the roots with one plain
 * folder an asset. A link is deleted, never followed. `installation` is the
 * installation's own folder: archived tables can lie in any folder inside it,
 * and only the backup's settings, which the app cannot always read, name which.
 * Answers whether archived tables, which can hold rows of this asset, stay.
 */
export async function deleteAssetFolders(asset, { reports, history, others = [], installation = null }) {
  // An id with any other character never had a folder (signal-panel-paths.mts).
  if (typeof asset !== 'string' || !/^[a-z0-9.-]+$/u.test(asset) || asset === '.' || asset === '..') return false;
  const release = await found(history)
    ? await holdLock(path.join(history, `${asset}.refresh.lock`), () => new Error('A panel refresh holds this folder.')) : null;
  try {
    // The link first, so a reader never finds a report with files missing.
    const latest = path.join(reports, asset), versions = `${latest}.reports`;
    // `<asset>.reports` is this asset's folder of versions, or the link of an
    // asset whose own id ends that way. Each is told apart by what it is.
    if (!(asset.endsWith('.reports') && (await found(latest))?.isDirectory())) await fs.rm(latest, { recursive: true, force: true });
    if ((await found(versions))?.isDirectory()) await fs.rm(versions, { recursive: true, force: true });
    for (const root of others) await fs.rm(path.join(root, asset), { recursive: true, force: true });
    await deleteHistory(path.join(history, asset), asset);
    return await holdsTables(history, installation);
  } finally { await release?.(); }
}
