// Calendar events and visitor numbers that the app fetched for its pages stay
// on disk for a day (the Cache API of its local runtime). After that the
// runtime never answers with them, but it deletes one only when a page asks
// for the same key again. The key of a day's visitor chart has the date in it,
// and a changed calendar has a new key, so most of them would stay for good.
import { existsSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Delete every entry whose time has passed, with its file. For the start of the
 * app, before its runtime opens the folder: then no page is reading a file, and
 * no lock on the index can make the app lose a reading. The files go before the
 * entries that name them, so the next start finishes a run that was cut off.
 * What can't be deleted is reported, not thrown: the app starts all the same.
 *
 * @param {string} state The runtime's folder (`.wrangler/state/v3`).
 * @param {{ warn?: (line: string) => void, hostFolder?: string }} [io]
 */
export function removeExpiredReadings(state, { warn = console.warn, hostFolder = process.env.NOTICEOS_HOST_FOLDER } = {}) {
  const cache = path.join(state, 'cache'), indexes = path.join(cache, 'miniflare-CacheObject'), now = Date.now();
  try {
    if (!existsSync(indexes)) return;
    const folders = readdirSync(cache).map(name => path.join(cache, name, 'blobs')).filter(folder => existsSync(folder));
    for (const file of readdirSync(indexes).filter(name => name.endsWith('.sqlite'))) {
      const index = new DatabaseSync(path.join(indexes, file), { timeout: 1000 });
      try {
        // The runtime keeps a file of its own beside the index.
        if (!index.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_mf_entries'").get()) continue;
        for (const { blob_id: blob } of index.prepare('SELECT blob_id FROM _mf_entries WHERE expiration <= ?').all(now)) {
          for (const folder of folders) rmSync(path.join(folder, path.basename(blob)), { force: true });
        }
        index.prepare('DELETE FROM _mf_entries WHERE expiration <= ?').run(now);
      } finally { index.close(); }
    }
  } catch (error) {
    // A path inside the container means nothing on the server.
    const named = hostFolder ? path.join(hostFolder, 'state', '.wrangler', 'state', 'v3', 'cache') : cache;
    warn(`[expired-readings] could not delete old calendar events and visitor numbers in ${named} (${error?.errstr ?? error?.code ?? 'unknown error'}). The app starts all the same. If this comes back at the next start, stop the app and delete that folder: the app fetches what it needs again.`);
  }
}
