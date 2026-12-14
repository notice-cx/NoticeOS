import { javascriptInstant, type Transaction, type WorkspaceStore } from "@noticeos/postgres";
import { activeCorrection, isCorrection, MAX_GOAL, type Correction, type WorkspaceGoal } from "../shared/product-goal";
import { JSON_HEADERS, jsonError } from "./http";

type Identity = { id: string; createdAt: string };
type Document = { version: number; goal: string; changes: (Correction & { goal: string })[] };

// A re-created product can reuse a domain. It must never reuse the old instructions.
async function keyFor(asset: Identity) {
  const bytes = new TextEncoder().encode(JSON.stringify([asset.id, asset.createdAt]));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return "product-goal-" + Array.from(hash, value => value.toString(16).padStart(2, "0")).join("");
}

async function readDocument(tx: Transaction, key: string): Promise<Document | null> {
  const [row] = await tx.query<{ body: string; version: number }>(
    `SELECT body::text AS body, version FROM noticeos.config_documents
      WHERE workspace_id = $1 AND document_key = $2`, [tx.workspaceId, key]);
  if (!row) return null;
  const { goal, changes } = JSON.parse(row.body) as Document;
  if (typeof goal !== "string" || !goal.trim() || goal.length > MAX_GOAL || !Array.isArray(changes) ||
      !changes.every(entry => isCorrection(entry) && typeof entry.goal === "string" &&
        Number.isSafeInteger(entry.at) && entry.at > 0 && entry.at < 8e15)) {
    throw new Error("Invalid product goal.");
  }
  return { goal, changes, version: row.version };
}

function current({ goal, changes, version }: Document, now: number): WorkspaceGoal {
  const history = changes.filter(item => item.goal === goal)
    .map(({ at, audience, reason, previous }) => ({ at, audience, reason, previous }));
  const last = activeCorrection(history, now);
  const active = last && { reason: last.reason, audience: last.audience, at: last.at };
  return { goal, version, history, active, mayPublish: false };
}

export async function loadWorkspaceGoal(store: WorkspaceStore, asset: Identity, now: number) {
  const key = await keyFor(asset);
  const document = await store.read(tx => readDocument(tx, key));
  return document ? current(document, now) : null;
}

/** A hosted asset edit. Actor, workspace, clock and prior corrections are server facts. */
export async function writeWorkspaceGoal(request: Request, store: WorkspaceStore, id: string, principal: string) {
  const { createdAt, expect, goal, correction } = await request.json() as Record<string, unknown>;
  const text = typeof goal === "string" ? goal.trim() : "";
  if (typeof createdAt !== "string" || createdAt.length > 40 || typeof expect !== "number" || !Number.isSafeInteger(expect) || expect < 0 ||
      (goal !== undefined ? !text || text.length > MAX_GOAL || correction !== undefined :
        !isCorrection(correction) || correction.previous.length > 500 || Object.keys(correction).length !== 3)) {
    return jsonError("invalid_goal", 422);
  }
  const key = await keyFor({ id, createdAt });
  return store.write(async tx => {
    // Serialize even the first save, when the document itself has no row to lock.
    const [asset] = await tx.query<{ createdAt: string }>(
      `SELECT created_at AS "createdAt" FROM noticeos.assets WHERE workspace_id = $1 AND asset_id = $2
         AND status <> 'retired' AND NOT is_os FOR UPDATE`, [tx.workspaceId, id]);
    if (!asset || javascriptInstant(asset.createdAt) !== createdAt) return jsonError("asset_not_found", 404);
    const prior = await readDocument(tx, key);
    if ((prior?.version ?? 0) !== expect) return jsonError("goal_changed", 409);
    const changes = prior?.changes ?? [];
    if (isCorrection(correction)) {
      if (!prior) return jsonError("missing_goal", 409);
      const { reason, audience, previous } = correction;
      changes.push({ goal: prior.goal, at: Date.now(), reason, audience, previous });
    }
    const next = text || prior?.goal;
    if (!next) return jsonError("missing_goal", 409);
    const document = { goal: next, changes: changes.slice(-100), version: expect + 1 };
    const saved = await tx.execute(
      `INSERT INTO noticeos.config_documents AS d (workspace_id, document_key, body, version, updated_at, updated_by)
         VALUES ($1, $2, $3::json, $4, now(), $5)
         ON CONFLICT (workspace_id, document_key) DO UPDATE SET
           body = excluded.body, version = excluded.version, updated_at = excluded.updated_at, updated_by = excluded.updated_by
         WHERE d.version = $6`,
      [tx.workspaceId, key, JSON.stringify({ goal: document.goal, changes: document.changes }), document.version, principal, expect]);
    if (saved !== 1) return jsonError("goal_changed", 409);
    return Response.json(current(document, Date.now()), { headers: JSON_HEADERS });
  });
}
