import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { ASSET_ID_MAX, CONFIG_ASSET_KEY_RE } from "@noticeos/contract/configuration";
import { SITE_COVER_BYTE_LIMIT, SITE_COVER_ID } from "@noticeos/contract/site-icons";
import type { WorkspaceStore } from "@noticeos/postgres";
import type { TowerConfig } from "./config-source";
import { jsonError } from "./http";

// A repeated read stores only the digest. The latest reachable page decides
// what can be previewed, while the bytes may belong to an earlier read.
const COVER_SQL = `
WITH latest AS (
  SELECT detail->'cover' AS cover FROM noticeos.asset_icons
   WHERE workspace_id = $1 AND asset_id = $2 AND outcome <> 'unreachable'
   ORDER BY read_at DESC LIMIT 1
)
SELECT i.detail->'cover'->>'mime' AS mime, i.detail->'cover'->>'bytes' AS bytes
  FROM noticeos.assets a
  JOIN noticeos.asset_icons i USING (workspace_id, asset_id)
 WHERE a.workspace_id = $1 AND a.asset_id = $2 AND i.outcome <> 'unreachable'
   AND i.detail->'cover'->>'domain' = a.domain AND i.detail->'cover'->>'id' = $3
   AND ($4::boolean OR EXISTS (
     SELECT 1 FROM latest WHERE cover->>'domain' = a.domain AND cover->>'id' = $3
   ))
   AND octet_length(i.detail->'cover'->>'bytes') BETWEEN 1 AND $5
 ORDER BY i.read_at DESC LIMIT 1`;

export async function readSiteCover(url: URL, store: WorkspaceStore, config: () => Promise<TowerConfig>) {
  const asset = url.pathname.slice("/api/assets/".length);
  const digest = url.searchParams.get("cover");
  if (asset.length > ASSET_ID_MAX || !CONFIG_ASSET_KEY_RE.test(asset) ||
      [...url.searchParams.keys()].length !== 1 || !digest || !SITE_COVER_ID.test(digest)) {
    return jsonError("invalid_cover", 400);
  }

  try {
    const pinned = (await config()).dashboard.sites?.[asset]?.cover === digest;
    const [row] = await store.read(async tx => {
      const [table] = await tx.query<{ present: boolean }>("SELECT to_regclass('noticeos.asset_icons') IS NOT NULL AS present");
      if (!table?.present) return [];
      return tx.query<{ mime: string; bytes: string }>(COVER_SQL,
        [tx.workspaceId, asset, digest, pinned, Math.ceil(SITE_COVER_BYTE_LIMIT / 3) * 4]);
    });
    if (!row || !["image/jpeg", "image/png", "image/webp"].includes(row.mime)) return jsonError("cover_not_found", 404);
    const bytes = Buffer.from(row.bytes, "base64");
    if (!bytes.length || bytes.length > SITE_COVER_BYTE_LIMIT || bytes.toString("base64") !== row.bytes ||
        createHash("sha256").update(bytes).digest("hex") !== digest) return jsonError("cover_not_found", 404);
    return new Response(bytes, { headers: {
      "content-type": row.mime, "cache-control": "private, no-store", "x-content-type-options": "nosniff",
    } });
  } catch {
    return jsonError("cover_unavailable", 503);
  }
}
