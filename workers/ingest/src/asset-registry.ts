// Is this one of the installation's sites? Every lane that takes a site id
// from a request checks here first, so an unknown id is a clean refusal
// rather than a foreign-key failure deeper in. A retired (archived) site is
// still known: sites are retired, never deleted, and a retired site's history
// is still read. No collector writes new data for it: an archived site keeps
// its settings, so every collector that chooses its sites from a settings
// document leaves the archived ones out here.

import type { WorkspaceStore } from '@noticeos/postgres';

/** Whether the store holds a site with this id, retired or not. */
export async function assetKnown(store: WorkspaceStore, asset: string): Promise<boolean> {
  const rows = await store.read((tx) => tx.query(`SELECT 1 AS known FROM noticeos.assets WHERE asset_id = $1`, [asset]));
  return rows.length > 0;
}

/** Every site id the store holds, retired ones included. */
export async function knownAssetIds(store: WorkspaceStore): Promise<Set<string>> {
  const rows = await store.read((tx) => tx.query<{ asset_id: string }>(`SELECT asset_id FROM noticeos.assets`));
  return new Set(rows.map((row) => row.asset_id));
}

const ARCHIVED_ASSET_IDS = `SELECT asset_id FROM noticeos.assets WHERE status = 'retired'`;

/** The archived check as a SQL condition, for a collector that selects its rows
 * in SQL: true when the site `assetColumn` names is archived. A null site
 * (a flag about the installation itself) is not. The column must be qualified
 * (`f.asset_id`): a bare `asset_id` would name the subquery's own column. */
export function archivedAssetSql(assetColumn: string): string {
  if (!/^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)+$/u.test(assetColumn)) {
    throw new TypeError(`archivedAssetSql needs a qualified column, not ${assetColumn}`);
  }
  return `EXISTS (SELECT 1 FROM noticeos.assets archived WHERE archived.asset_id = ${assetColumn} AND archived.status = 'retired')`;
}

/** Every archived site id. */
export async function archivedAssetIds(store: WorkspaceStore): Promise<Set<string>> {
  const rows = await store.read((tx) => tx.query<{ asset_id: string }>(ARCHIVED_ASSET_IDS));
  return new Set(rows.map((row) => row.asset_id));
}

/** Whether this site is archived. An unknown site is not. */
export async function assetArchived(store: WorkspaceStore, asset: string): Promise<boolean> {
  const rows = await store.read((tx) => tx.query(`${ARCHIVED_ASSET_IDS} AND asset_id = $1`, [asset]));
  return rows.length > 0;
}

/** A collection's targets without an archived site's. */
export async function withoutArchived<T>(
  store: WorkspaceStore,
  targets: readonly T[],
  assetOf: (target: T) => string,
): Promise<T[]> {
  if (targets.length === 0) return [];
  const archived = await archivedAssetIds(store);
  return targets.filter((target) => !archived.has(assetOf(target)));
}
