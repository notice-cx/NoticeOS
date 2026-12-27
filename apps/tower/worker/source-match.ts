import type { Transaction, WorkspaceStore } from "@noticeos/postgres";
import { answerSource, isSourceAnswer, readDecisions, type SourceMatches } from "../shared/source-match";
import { JSON_HEADERS, jsonError } from "./http";
import { assetDocumentKey, lockCurrentAsset, readWorkspaceDocument, saveWorkspaceDocument, type AssetIdentity } from "./workspace-document";

const KIND = "source-match";

async function readMatches(tx: Transaction, key: string): Promise<SourceMatches | null> {
  const row = await readWorkspaceDocument(tx, key);
  if (!row) return null;
  const decisions = readDecisions((row.body as { decisions?: unknown }).decisions);
  if (!decisions) throw new Error("Invalid source matches.");
  return { version: row.version, decisions };
}

export async function loadSourceMatches(store: WorkspaceStore, asset: AssetIdentity) {
  const key = await assetDocumentKey(KIND, asset);
  return store.read(tx => readMatches(tx, key));
}

/** Records whether a source is this product's. It changes no connection and no
 * collection: only what the goal may draw on. */
export async function writeSourceMatch(request: Request, store: WorkspaceStore, id: string, principal: string) {
  const { createdAt, expect, source, ref, match } = await request.json() as Record<string, unknown>;
  const answer = { source, ref, match };
  if (typeof createdAt !== "string" || createdAt.length > 40 || typeof expect !== "number" ||
      !Number.isSafeInteger(expect) || expect < 0 || !isSourceAnswer(answer)) {
    return jsonError("invalid_source_match", 422);
  }
  const key = await assetDocumentKey(KIND, { id, createdAt });
  return store.write(async tx => {
    if (!await lockCurrentAsset(tx, { id, createdAt })) return jsonError("asset_not_found", 404);
    const prior = await readMatches(tx, key);
    if ((prior?.version ?? 0) !== expect) return jsonError("source_match_changed", 409);
    const decisions = answerSource(prior?.decisions ?? [], answer, Date.now());
    if (!await saveWorkspaceDocument(tx, key, { decisions }, expect, principal)) {
      return jsonError("source_match_changed", 409);
    }
    return Response.json({ version: expect + 1, decisions } satisfies SourceMatches, { headers: JSON_HEADERS });
  });
}
