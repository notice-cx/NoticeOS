// Calendar events and visitor numbers that the app fetched for a customer's
// pages, as its local runtime keeps them on disk (the Cache API). They can all
// be fetched again. The runtime removes an old one only when the same key is
// asked for again, so the deletion of a customer (scripts/customer-delete.mjs)
// removes theirs.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { storeLocation } from '../packages/postgres/src/store.mjs';

const CACHE_STORE = 'miniflare-CacheObject';
const BATCH = 100; // About a millisecond of the lock.

/** The part between two slashes that every key of a workspace has, and no other
 * workspace's: a digest of the app's database address and the workspace's id
 * (cachedProviderRead in workers/ingest/src/provider-read-cache.ts). */
const keyPart = (databaseUrl, workspaceId) => createHash('sha256').update(JSON.stringify([storeLocation(databaseUrl), workspaceId])).digest('hex');

/** Waits until the app is about to save no reading, of any workspace. It holds
 * a lease from before it asks the provider until after it has saved the answer,
 * for 30 seconds at most. A lease that ends with its cooldown is a finished one. */
export async function noReadingUnderWay(live, { minutes, pause, say, refuse }) {
  const underWay = () => live.sql(`SELECT 1 FROM noticeos.integration_leases WHERE (starts_with(lease_key, 'calendar-read:') OR starts_with(lease_key, 'ga4-read:'))
    AND expires_at > clock_timestamp() AND expires_at IS DISTINCT FROM cooldown_until LIMIT 1`).length > 0;
  const until = Date.now() + minutes * 60_000;
  for (let told = false; underWay(); told = true) {
    if (!told) say('Waiting for calendar events or visitor numbers that the app is fetching.');
    if (Date.now() > until) refuse(`The app was still fetching calendar events or visitor numbers after ${minutes} minutes. Run the same command again to finish the deletion.`);
    await new Promise(resolve => setTimeout(resolve, pause));
  }
}

/** Counts, and on `commit` deletes, the cached readings of one workspace. The
 * bytes go before the entries that name them, so an interrupted run finds them
 * again. Every workspace's readings share one index, and the app silently loses
 * a reading that it saves while the index is locked. So `quiet` waits for a
 * moment without one before each batch, and the lock never waits for the disk.
 * `late` is the second look, which leaves the index alone when nothing new is
 * in it. */
export async function cachedReadings({ cache, databaseUrl, workspaceId, commit, late = false, quiet = async () => {}, before = async () => {} }) {
  const result = { files: 0, bytes: 0 }, stores = cache && path.join(cache, CACHE_STORE);
  if (!stores || !fs.existsSync(stores)) return result;
  const folders = fs.readdirSync(cache).map(folder => path.join(cache, folder, 'blobs')).filter(folder => fs.existsSync(folder));
  const part = `/${keyPart(databaseUrl, workspaceId)}/`;
  for (const entry of fs.readdirSync(stores).filter(file => file.endsWith('.sqlite'))) {
    const store = new DatabaseSync(path.join(stores, entry), { readOnly: !commit });
    try {
      if (!store.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_mf_entries'").get()) continue;
      store.exec('PRAGMA busy_timeout = 30000; PRAGMA synchronous = NORMAL; PRAGMA secure_delete = ON;');
      const { files, bytes } = store.prepare(`SELECT count(*) AS files, coalesce(sum(json_extract(metadata, '$.size')), 0) AS bytes FROM _mf_entries WHERE instr(key, ?) > 0`).get(part);
      result.files += files; result.bytes += bytes;
      if (!commit || (late && !files)) continue;
      const next = store.prepare(`SELECT key, blob_id FROM _mf_entries WHERE instr(key, ?) > 0 LIMIT ${BATCH}`);
      const remove = store.prepare('DELETE FROM _mf_entries WHERE key = ? AND blob_id = ?');
      let rows = next.all(part);
      do {
        for (const { blob_id: blob } of rows) for (const folder of folders) fs.rmSync(path.join(folder, path.basename(blob)), { force: true });
        await before('cached readings');
        await quiet();
        store.exec('BEGIN IMMEDIATE');
        for (const row of rows) remove.run(row.key, row.blob_id);
        store.exec('COMMIT');
        // The customer's own last reading may have been saved during the wait.
        rows = next.all(part);
      } while (rows.length);
    } finally { store.close(); }
  }
  return result;
}
