import type { WorkspaceStore } from '@noticeos/postgres';
import { customerDataForSeoRequestKey } from './dataforseo-budget.js';
import { queueRequestKeys } from './serp-panel-queue.js';

/** One time that a search was sent to DataForSEO, as its spend record has it. */
export interface SearchPurchase {
  /** Handed in to the queue, and not asked live. */
  queue: boolean;
  /** Recorded by a server that sends nothing again whose price is not confirmed. */
  fenced: boolean;
  /** DataForSEO did the search, or took it into its queue. */
  completed: boolean;
  /** Null while DataForSEO has not confirmed the price. */
  costUsd: number | null;
  sentAtMs: number;
}

/** Every purchase of these searches, the oldest first. A search is named by what it asks on its
 * date. Its records have other keys on a customer server, and one for each time it was handed in
 * to the queue. */
export async function readPurchases(store: WorkspaceStore, asset: string, searches: Iterable<string>): Promise<Map<string, SearchPurchase[]>> {
  const purchases = new Map<string, SearchPurchase[]>();
  const keys = new Map<string, { search: string; queue: boolean; fenced: boolean }>();
  for (const search of searches) {
    purchases.set(search, []);
    keys.set(search, { search, queue: false, fenced: false });
    keys.set(await customerDataForSeoRequestKey(search), { search, queue: false, fenced: true });
    for (const key of queueRequestKeys(search)) keys.set(await customerDataForSeoRequestKey(key), { search, queue: true, fenced: true });
  }
  if (keys.size === 0) return purchases;
  const rows = await store.read((tx) => tx.query<{ key: string; completed: boolean; cost: string | null; at: string }>(
    `SELECT request_key AS key, provider_completed AS completed, provider_cost_usd::text AS cost, (extract(epoch FROM reserved_at) * 1000)::text AS at
       FROM noticeos.dataforseo_request_charges
      WHERE asset_id=$1 AND request_key=ANY($2::text[]) ORDER BY reserved_at, attempt_id`, [asset, [...keys.keys()]]));
  for (const { key, completed, cost, at } of rows) {
    const { search, queue, fenced } = keys.get(key)!;
    purchases.get(search)!.push({ queue, fenced, completed, costUsd: cost === null ? null : Number(cost), sentAtMs: Math.floor(Number(at)) });
  }
  return purchases;
}

/** The UTC days since `since` on which something was sent for these properties that DataForSEO did or
 * took. A request whose price is not confirmed counts too: the answer to it can have been lost. */
export async function purchaseDays(store: WorkspaceStore, assets: readonly string[], since: string): Promise<{ asset: string; date: string }[]> {
  return store.read((tx) => tx.query<{ asset: string; date: string }>(
    `SELECT DISTINCT asset_id AS asset, (reserved_at AT TIME ZONE 'UTC')::date::text AS date
       FROM noticeos.dataforseo_request_charges
      WHERE asset_id = ANY($1::text[]) AND (provider_completed OR provider_cost_usd IS NULL)
        AND reserved_at >= $2::date::timestamp AT TIME ZONE 'UTC'`, [assets, since]));
}
