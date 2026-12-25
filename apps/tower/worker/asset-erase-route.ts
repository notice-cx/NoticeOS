// POST /api/assets/:id/erase — Erase history on a removed asset.
//
// The store decides everything: `noticeos.erase_removed_asset` erases only a
// removed asset (archived, and absent from the saved asset list) and deletes
// what it recorded in this transaction, and the change record names who did
// it. What the asset spent on paid data this month stays counted toward the
// monthly data cap, without its name. The body repeats the asset id, so a
// request that does not name the asset it erases changes nothing.

import { assetSpendToKeep } from "@noticeos/contract/metered-spend";
import type { WorkspaceStore } from "@noticeos/postgres";
import { recordMutation, type MutationActor } from "@noticeos/postgres/mutation-audit";
import { JSON_HEADERS, crossOrigin, isJsonRequest, jsonError } from "./http";

type EraseOutcome =
  | { outcome: "erased"; deleted: Record<string, number> }
  | { outcome: "unknown_asset" | "system" | "not_removed" };

function eraseOutcome(value: unknown): EraseOutcome {
  const parsed: unknown = typeof value === "string" ? JSON.parse(value) : value;
  if (!parsed || typeof parsed !== "object") throw new Error("Erase returned no outcome.");
  const { outcome, deleted } = parsed as { outcome?: unknown; deleted?: unknown };
  if (outcome === "unknown_asset" || outcome === "system" || outcome === "not_removed") return { outcome };
  if (outcome !== "erased" || !deleted || typeof deleted !== "object") throw new Error("Erase returned an unknown outcome.");
  const counts = Object.entries(deleted as Record<string, unknown>);
  if (counts.some(([, n]) => typeof n !== "number" || !Number.isSafeInteger(n) || n < 0)) {
    throw new Error("Erase returned an invalid count.");
  }
  return { outcome, deleted: Object.fromEntries(counts) as Record<string, number> };
}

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
      const keepSpend = await assetSpendToKeep(tx, asset);
      const [row] = await tx.query<{ result: unknown }>("SELECT noticeos.erase_removed_asset($1) AS result", [asset]);
      const erased = eraseOutcome(row?.result);
      if (erased.outcome === "erased") {
        await keepSpend();
        const deletedCount = Object.values(erased.deleted).reduce((sum, n) => sum + n, 0);
        await recordMutation(tx, actor, { event: "asset.erase", assetId: asset, subject: { deletedCount } });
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
  const deleted = Object.values(result.deleted).reduce((sum, n) => sum + n, 0);
  return Response.json({ ok: true, asset, deleted }, { headers: JSON_HEADERS });
}
