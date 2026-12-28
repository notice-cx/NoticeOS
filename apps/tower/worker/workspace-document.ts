import { javascriptInstant, type Transaction } from "@noticeos/postgres";

export type AssetIdentity = { id: string; createdAt: string };
export type StoredDocument = { body: unknown; version: number };

/** The document key of one product's settings of one kind. A re-created product
 * can reuse a domain, so its creation time is part of the key and it never
 * inherits the earlier product's instructions. A removed product that is
 * restored keeps its creation time, so Erase history empties what these keys
 * hold (packages/contract/src/erased-history.ts reads this key format). */
export async function assetDocumentKey(kind: string, { id, createdAt }: AssetIdentity): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([id, createdAt]));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return kind + "-" + Array.from(hash, value => value.toString(16).padStart(2, "0")).join("");
}

/** What Erase history leaves of a document. It reads as no document. */
const ERASED = "{}";

/** The caller validates the body: it can come from an earlier release. */
export async function readWorkspaceDocument(tx: Transaction, key: string): Promise<StoredDocument | null> {
  const [row] = await tx.query<{ body: string; version: number }>(
    `SELECT body::text AS body, version FROM noticeos.config_documents
      WHERE workspace_id = $1 AND document_key = $2`, [tx.workspaceId, key]);
  return row && row.body !== ERASED ? { body: JSON.parse(row.body), version: row.version } : null;
}

/** Holds one current product for this transaction. This serializes even the
 * first save of a document, which has no row of its own to lock yet. False when
 * the product was retired, or removed and added again, since the page was read. */
export async function lockCurrentAsset(tx: Transaction, { id, createdAt }: AssetIdentity): Promise<boolean> {
  const [asset] = await tx.query<{ createdAt: string }>(
    `SELECT created_at AS "createdAt" FROM noticeos.assets WHERE workspace_id = $1 AND asset_id = $2
       AND status <> 'retired' AND NOT is_os FOR UPDATE`, [tx.workspaceId, id]);
  return !!asset && javascriptInstant(asset.createdAt) === createdAt;
}

/** Saves version `expect + 1`, or returns false and changes nothing when another
 * save came first. The first save after an erase is version 1 again. `principal` is the admitted session's person, never a value
 * from the request. */
export async function saveWorkspaceDocument(tx: Transaction, key: string, body: unknown, expect: number, principal: string): Promise<boolean> {
  const values = [tx.workspaceId, key, JSON.stringify(body), principal];
  return (expect === 0
    ? await tx.execute(
      `INSERT INTO noticeos.config_documents (workspace_id, document_key, body, version, updated_at, updated_by)
         VALUES ($1, $2, $3::json, 1, now(), $4)
         ON CONFLICT (workspace_id, document_key) DO UPDATE
           SET body = excluded.body, version = 1, updated_at = excluded.updated_at, updated_by = excluded.updated_by
           WHERE config_documents.body::text = '${ERASED}'`, values)
    : await tx.execute(
      `UPDATE noticeos.config_documents
          SET body = $3::json, version = version + 1, updated_at = now(), updated_by = $4
        WHERE workspace_id = $1 AND document_key = $2 AND version = $5`, [...values, expect])) === 1;
}
