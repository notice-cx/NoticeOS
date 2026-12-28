// Calendar events and visitor numbers that the app fetched for a customer's
// pages, as its local runtime keeps them on disk (the Cache API). They can all
// be fetched again. The runtime removes an old one only when the same key is
// asked for again, so the deletion of a customer (scripts/customer-delete.mjs)
// removes theirs.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LONGEST_CACHED_READ_MS } from '../packages/contract/src/provider-requests.mts';
import { CONNECTION_TIMEOUT_MS, storeLocation } from '../packages/postgres/src/store.mts';

const CACHE_STORE = 'miniflare-CacheObject';
const BATCH = 100; // About a millisecond of the lock.
/** The longest from the start of a reading until the app saves it: what the
 * providers may take, and one wait for a database connection. */
const LONGEST_READING_MS = LONGEST_CACHED_READ_MS + CONNECTION_TIMEOUT_MS;
/** Room for what has no limit of its own: a reading's queries and saving it. */
const ROOM_MS = 10_000;
/** How long a deletion waits for the last reading (lastReadingOver). */
export const LAST_READING_WAIT_MS = LONGEST_READING_MS + ROOM_MS;

/** The part between two slashes that every key of a workspace has, and no other
 * workspace's: a digest of the app's database address and the workspace's id
 * (cachedProviderRead in workers/ingest/src/provider-read-cache.ts). */
const keyPart = (databaseUrl, workspaceId) => createHash('sha256').update(JSON.stringify([storeLocation(databaseUrl), workspaceId])).digest('hex');

/** Waits until the app seems to be fetching no reading, of any workspace. It
 * takes a lease before it asks the provider and gives it back once the answer is
 * saved. A lease that ends with its cooldown is a finished one. A reading can
 * outlast its lease of 30 seconds, so this only makes it unlikely that another
 * workspace loses one. For the customer's own, see lastReadingOver. */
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

/** Waits until every reading of a workspace whose records are gone must be over.
 * None can begin any more, because its lease needs the workspace's record. One
 * that began before is still saved, also when its lease has ended. */
export async function lastReadingOver({ longest, say }) {
  say(`The workspace's records are gone. Waiting ${Math.ceil(longest / 1000)} seconds, because the app can take that long to save calendar events or visitor numbers that it was still fetching. The kept ones are deleted after that.`);
  await new Promise(resolve => setTimeout(resolve, longest));
}

/** Only a folder that is missing is an empty one. One that this account cannot
 * open or change stops the command, already when it counts. */
export function present(folder) {
  if (!fs.statSync(folder, { throwIfNoEntry: false })) return false;
  fs.accessSync(folder, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
  return true;
}

/** Counts, and on `commit` deletes, the cached readings of one workspace. The
 * bytes go before the entries that name them, so an interrupted run finds them
 * again. Every workspace's readings share one index. The app loses a reading that
 * it saves while the index is locked, and leaves its bytes without an entry. So
 * the workspace's own readings must be over first (lastReadingOver). For the
 * others, `quiet` waits for a moment without one before each batch, a batch holds
 * the lock for about a millisecond, and the lock never waits for the disk. */
export async function cachedReadings({ cache, databaseUrl, workspaceId, commit, quiet = async () => {}, before = async () => {} }) {
  const result = { files: 0, bytes: 0 }, stores = path.join(cache, CACHE_STORE);
  if (!present(stores)) return result;
  const folders = fs.readdirSync(cache).map(folder => path.join(cache, folder, 'blobs')).filter(present);
  const part = `/${keyPart(databaseUrl, workspaceId)}/`;
  for (const entry of fs.readdirSync(stores).filter(file => file.endsWith('.sqlite'))) {
    const store = new DatabaseSync(path.join(stores, entry), { readOnly: !commit });
    try {
      if (!store.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_mf_entries'").get()) continue;
      store.exec('PRAGMA busy_timeout = 30000; PRAGMA synchronous = NORMAL; PRAGMA secure_delete = ON;');
      const { files, bytes } = store.prepare(`SELECT count(*) AS files, coalesce(sum(json_extract(metadata, '$.size')), 0) AS bytes FROM _mf_entries WHERE instr(key, ?) > 0`).get(part);
      result.files += files; result.bytes += bytes;
      if (!commit) continue;
      const next = store.prepare(`SELECT key, blob_id FROM _mf_entries WHERE instr(key, ?) > 0 LIMIT ${BATCH}`);
      const remove = store.prepare('DELETE FROM _mf_entries WHERE key = ? AND blob_id = ?');
      for (let rows = next.all(part); rows.length; rows = next.all(part)) {
        for (const { blob_id: blob } of rows) for (const folder of folders) fs.rmSync(path.join(folder, path.basename(blob)), { force: true });
        await before('cached readings');
        await quiet();
        store.exec('BEGIN IMMEDIATE');
        for (const row of rows) remove.run(row.key, row.blob_id);
        store.exec('COMMIT');
      }
    } finally { store.close(); }
  }
  return result;
}
