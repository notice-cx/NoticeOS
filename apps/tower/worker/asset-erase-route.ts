// POST /api/assets/:id/erase — Erase history on a removed asset.
//
// The store decides everything: `noticeos.erase_removed_asset` erases only a
// removed asset (archived, and absent from the saved asset list) and deletes
// what it recorded in this transaction, and the change record names who did
// it. What the asset spent on paid data this month stays counted toward the
// monthly data cap, without its name. The change record is also what the
// deletion of the asset's files works from (@noticeos/contract/erased-history).
// The body repeats the asset id, so a request that does not name the asset it
// erases changes nothing.

import { eraseRemovedAsset, type EraseOutcome } from "@noticeos/contract/erased-history";
import type { WorkspaceStore } from "@noticeos/postgres";
import { recordMutation, type MutationActor } from "@noticeos/postgres/mutation-audit";
import { JSON_HEADERS, crossOrigin, isJsonRequest, jsonError } from "./http";
import { eraseProductBrief } from "./product-brief";

/**
 * 405 method_not_allowed · 403 forbidden · 415 unsupported_media_type ·
 * 400 bad_request · 422 invalid_erase · 404 asset_not_found ·
 * 409 asset_not_removed · 500 asset_erase_failed.
 */
export async function handleAssetEraseRequest(
  request: Request,
  url: URL,
  store: WorkspaceStore,
  asset: string,
  actor: MutationActor | null = null,
): Promise<Response> {
  if (request.method !== "POST") return jsonError("method_not_allowed", 405);
  if (crossOrigin(request, url)) return jsonError("forbidden", 403);
  if (!isJsonRequest(request)) return jsonError("unsupported_media_type", 415);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonError("bad_request", 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)
    || Object.keys(body).length !== 1 || (body as { confirm?: unknown }).confirm !== asset) {
    return jsonError("invalid_erase", 422, { field: "confirm", detail: "Name the product whose history is erased." });
  }

  let result: EraseOutcome;
  try {
    result = await store.write(async (tx) => {
      const erased = await eraseRemovedAsset(tx, asset);
      if (erased.outcome === "erased") {
        await eraseProductBrief(tx, asset);
        await recordMutation(tx, actor, { event: "asset.erase", assetId: asset, subject: { deletedCount: erased.deleted } });
      }
      return erased;
    });
  } catch {
    return jsonError("asset_erase_failed", 500);
  }

  if (result.outcome !== "erased") {
    if (result.outcome === "unknown_asset") return jsonError("asset_not_found", 404, { id: asset });
    if (result.outcome === "system") {
      return jsonError("invalid_erase", 422, { field: "asset", detail: "The System keeps its history." });
    }
    return jsonError("asset_not_removed", 409, { detail: "Remove the product before erasing its history." });
  }
  return Response.json({ ok: true, asset, deleted: result.deleted }, { headers: JSON_HEADERS });
}
