import {
  DELEGATION_DAYS, DELEGATION_LEVELS, DELEGATION_LEVEL_LABELS, chooseDelegation, incidentKinds, mayProceed, narrowDelegation, readSavedDelegation,
  type Delegation, type DelegationDecision, type DelegationIncident, type DelegationLevel, type DelegationQuestion, type ProductDelegation, type SavedDelegation,
} from "@noticeos/contract/delegation";
import { TASK_CHANGE_CLASSES, TASK_CHANGE_CLASS_LABELS, isTaskChangeClass, type TaskChangeClass } from "@noticeos/contract/task-change-class";
import { javascriptInstant, type Transaction, type WorkspaceStore } from "@noticeos/postgres";
import { JSON_HEADERS, jsonError } from "./http";
import { assetDocumentKey, lockCurrentAsset, readWorkspaceDocument, saveWorkspaceDocument, type AssetIdentity } from "./workspace-document";

const KIND = "delegation";
const HISTORY_LIMIT = 20;
const DAY_MS = 86_400_000;

interface Product { createdAt: string; monitorOnly: boolean }

/** `lock` holds the product row, the lock every writer here takes first, so no
 * choice can change between a check and the effect that follows it. */
async function readProduct(tx: Transaction, id: string, lock: boolean): Promise<Product | null> {
  const [row] = await tx.query<{ createdAt: string; monitorOnly: boolean }>(
    `SELECT created_at AS "createdAt", sense_only AS "monitorOnly" FROM noticeos.assets
      WHERE workspace_id = $1 AND asset_id = $2 AND NOT is_os ${lock ? "FOR UPDATE" : ""}`, [tx.workspaceId, id]);
  return row ? { createdAt: javascriptInstant(row.createdAt), monitorOnly: row.monitorOnly } : null;
}

async function readDelegation(tx: Transaction, key: string, monitorOnly: boolean): Promise<Delegation> {
  const row = await readWorkspaceDocument(tx, key);
  const version = row?.version ?? 0;
  const saved = !row ? null : row.body ? readSavedDelegation(row.body, version) : { version, choices: {}, holds: {} };
  return { version, saved, monitorOnly };
}

async function present(tx: Transaction, key: string, asset: string, delegation: Delegation): Promise<ProductDelegation> {
  // Erase history keeps the change record, so what came before it is left out here.
  const history = await tx.query<{ at: string; text: string | null }>(
    `SELECT changed_at AS at, reason AS text FROM noticeos.config_changes
      WHERE workspace_id = $1 AND document_key = $2 AND changed_at > COALESCE((SELECT max(recorded_at)
        FROM noticeos.workspace_mutation_audit WHERE workspace_id = $1 AND asset_id = $3 AND event = 'asset.erase'), '-infinity')
      ORDER BY changed_at DESC, change_id DESC LIMIT $4`,
    [tx.workspaceId, key, asset, HISTORY_LIMIT]);
  return { ...delegation, history: history.map(({ at, text }) => ({ at: javascriptInstant(at), text: text ?? "Changed" })), mayPublish: false };
}

/** The document and its line in the append-only change record land together. */
async function save(tx: Transaction, key: string, expect: number, next: SavedDelegation, op: object, text: string, principal: string): Promise<boolean> {
  if (!await saveWorkspaceDocument(tx, key, next, expect, principal)) return false;
  await tx.execute(
    `INSERT INTO noticeos.config_changes (workspace_id, document_key, ops, reason, actor, version_before, version_after, changed_at)
       VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, now())`,
    [tx.workspaceId, key, JSON.stringify([op]), text, principal, expect, next.version]);
  return true;
}

export async function loadDelegation(store: WorkspaceStore, asset: AssetIdentity): Promise<ProductDelegation | null> {
  const key = await assetDocumentKey(KIND, asset);
  return store.read(async tx => {
    const product = await readProduct(tx, asset.id, false);
    if (product?.createdAt !== asset.createdAt) return null;
    return present(tx, key, asset.id, await readDelegation(tx, key, product.monitorOnly));
  });
}

/** Records an owner's choice for one kind of change. The hosted route admits
 * owners only; the actor and the clock are server facts. Nothing is started. */
export async function writeDelegation(request: Request, store: WorkspaceStore, id: string, principal: string): Promise<Response> {
  const { createdAt, expect, kind, level, days } = await request.json() as Record<string, unknown>;
  const wider = level !== "observe";
  if (typeof createdAt !== "string" || createdAt.length > 40 || typeof expect !== "number" || !Number.isSafeInteger(expect) || expect < 0
      || !isTaskChangeClass(kind) || !(DELEGATION_LEVELS as readonly unknown[]).includes(level)
      || (wider ? !(DELEGATION_DAYS as readonly unknown[]).includes(days) : days !== undefined)) {
    return jsonError("invalid_delegation", 422);
  }
  const chosen = level as DelegationLevel;
  const key = await assetDocumentKey(KIND, { id, createdAt });
  return store.write(async tx => {
    if (!await lockCurrentAsset(tx, { id, createdAt })) return jsonError("asset_not_found", 404);
    const product = await readProduct(tx, id, false);
    if (!product) return jsonError("asset_not_found", 404);
    const before = await readDelegation(tx, key, product.monitorOnly);
    if (before.version !== expect) return jsonError("delegation_changed", 409);
    const until = wider ? Date.now() + (days as number) * DAY_MS : null;
    const next = chooseDelegation(before, { kind, level: chosen, until });
    const text = `An owner chose ${DELEGATION_LEVEL_LABELS[chosen]} for ${TASK_CHANGE_CLASS_LABELS[kind]}${wider ? `, for ${days as number} days` : ""}`;
    if (!await save(tx, key, expect, next, { kind: "delegation-choice", change: kind, level, until }, text, principal)) {
      return jsonError("delegation_changed", 409);
    }
    return Response.json(await present(tx, key, id, { ...before, version: next.version, saved: next }), { headers: JSON_HEADERS });
  });
}

/** Narrows a product after an incident, inside the caller's transaction. It
 * takes no version, so an open page or a concurrent save cannot make it miss,
 * and it applies to a retired product too, whose choices return if it does.
 * False when the workspace has no such product. */
export async function narrowForIncident(tx: Transaction, id: string, incident: DelegationIncident, principal: string): Promise<boolean> {
  const product = await readProduct(tx, id, true);
  if (!product) return false;
  const key = await assetDocumentKey(KIND, { id, createdAt: product.createdAt });
  const before = await readDelegation(tx, key, product.monitorOnly);
  const next = narrowDelegation(before, incident);
  const kinds = incidentKinds(incident.kinds);
  const to = incident.to === "prepare" ? "prepare" : "observe";
  const text = `An incident limited ${kinds.length === TASK_CHANGE_CLASSES.length ? "every kind of change" : kinds.map(kind => TASK_CHANGE_CLASS_LABELS[kind]).join(", ")} to ${DELEGATION_LEVEL_LABELS[to]}`;
  // The product row is locked, so only a writer that skipped the lock gets here.
  if (!await save(tx, key, before.version, next, { kind: "delegation-incident", changes: kinds, to }, text, principal)) throw new Error("The delegation changed during an incident.");
  return true;
}

/** Holds one kind of change at Prepare after its undo failed, so a repair can
 * still be drafted. A product whose owner never chose anything has nothing to narrow. */
export async function narrowForFailedUndo(tx: Transaction, asset: AssetIdentity, kind: TaskChangeClass, at: number, principal: string): Promise<void> {
  if (!(await readWorkspaceDocument(tx, await assetDocumentKey(KIND, asset)))?.body) return;
  await narrowForIncident(tx, asset.id, { kinds: [kind], to: "prepare", at, reason: "An undo of this kind of change failed." }, principal);
}

/** The answer at the moment of an effect. Call it in the transaction that makes
 * the effect, immediately before it: the settings stay locked until that ends. */
export async function checkDelegation(tx: Transaction, asset: AssetIdentity, question: DelegationQuestion): Promise<DelegationDecision> {
  const product = await lockCurrentAsset(tx, asset) ? await readProduct(tx, asset.id, false) : null;
  const delegation = product && await readDelegation(tx, await assetDocumentKey(KIND, asset), product.monitorOnly);
  return mayProceed(delegation, question, Date.now());
}
