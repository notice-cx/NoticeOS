import type { Transaction, WorkspaceStore } from "@noticeos/postgres";
import {
  activeCorrection, correctionEnd, corrections, isCorrection, isCorrectionInput, MAX_GOAL, recordCorrection,
  type Correction, type WorkspaceGoal,
} from "../shared/product-goal";
import { JSON_HEADERS, jsonError } from "./http";
import { assetDocumentKey, lockCurrentAsset, readWorkspaceDocument, saveWorkspaceDocument, type AssetIdentity } from "./workspace-document";

type Document = { version: number; goal: string; changes: (Correction & { goal: string })[] };

const KIND = "product-goal";

async function readDocument(tx: Transaction, key: string): Promise<Document | null> {
  const row = await readWorkspaceDocument(tx, key);
  if (!row) return null;
  const { goal, changes } = row.body as Document;
  if (typeof goal !== "string" || !goal.trim() || goal.length > MAX_GOAL || !Array.isArray(changes) ||
      !changes.every(entry => isCorrection(entry) && typeof entry.goal === "string" &&
        Number.isSafeInteger(entry.at) && entry.at > 0 && entry.at < 8e15)) {
    throw new Error("Invalid product goal.");
  }
  return { goal, changes, version: row.version };
}

function current({ goal, changes, version }: Document, now: number): WorkspaceGoal {
  const history = changes.filter(item => item.goal === goal)
    .map(({ at, audience, reason, previous, until, note }) => ({ at, audience, reason, previous,
      ...(until !== undefined && { until }), ...(note !== undefined && { note }) }));
  const last = activeCorrection(history, now);
  const active = last && { reason: last.reason, audience: last.audience, at: last.at, until: correctionEnd(last),
    ...(last.note !== undefined && { note: last.note }), instruction: corrections[last.reason].next };
  return { goal, version, history, active, mayPublish: false };
}

export async function readWorkspaceGoal(tx: Transaction, asset: AssetIdentity, now: number): Promise<WorkspaceGoal | null> {
  const document = await readDocument(tx, await assetDocumentKey(KIND, asset));
  return document ? current(document, now) : null;
}

export async function loadWorkspaceGoal(store: WorkspaceStore, asset: AssetIdentity, now: number) {
  return store.read(tx => readWorkspaceGoal(tx, asset, now));
}

/** A hosted asset edit. Actor, workspace, clock and prior corrections are server facts. */
export async function writeWorkspaceGoal(request: Request, store: WorkspaceStore, id: string, principal: string) {
  const { createdAt, expect, goal, correction } = await request.json() as Record<string, unknown>;
  const text = typeof goal === "string" ? goal.trim() : "";
  if (typeof createdAt !== "string" || createdAt.length > 40 || typeof expect !== "number" || !Number.isSafeInteger(expect) || expect < 0 ||
      (goal !== undefined ? !text || text.length > MAX_GOAL || correction !== undefined :
        !isCorrectionInput(correction))) {
    return jsonError("invalid_goal", 422);
  }
  const key = await assetDocumentKey(KIND, { id, createdAt });
  return store.write(async tx => {
    if (!await lockCurrentAsset(tx, { id, createdAt })) return jsonError("asset_not_found", 404);
    const prior = await readDocument(tx, key);
    if ((prior?.version ?? 0) !== expect) return jsonError("goal_changed", 409);
    const changes = prior?.changes ?? [];
    if (isCorrectionInput(correction)) {
      if (!prior) return jsonError("missing_goal", 409);
      changes.push({ goal: prior.goal, ...recordCorrection(correction, Date.now()) });
    }
    const next = text || prior?.goal;
    if (!next) return jsonError("missing_goal", 409);
    const document = { goal: next, changes: changes.slice(-100), version: expect + 1 };
    if (!await saveWorkspaceDocument(tx, key, { goal: document.goal, changes: document.changes }, expect, principal)) {
      return jsonError("goal_changed", 409);
    }
    return Response.json(current(document, Date.now()), { headers: JSON_HEADERS });
  });
}
