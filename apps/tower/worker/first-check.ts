import type { Transaction, WorkspaceStore } from "@noticeos/postgres";
import { savedChecks, type CheckDelivery, type CheckProposal, type SavedCheck } from "../shared/first-check";
import type { WorkspaceGoal } from "../shared/product-goal";
import { readWorkspaceGoal } from "./product-goal";
import { assetDocumentKey, lockCurrentAsset, readWorkspaceDocument, saveWorkspaceDocument, type AssetIdentity } from "./workspace-document";

const KIND = "first-check";
/** Goals whose hand-off is remembered. Forgetting one would let its check become a second task. */
const KEPT = 50;

export type SavedChecks = { version: number; checks: SavedCheck[] };
export type ApprovalRefused = "asset_not_found" | "missing_goal" | "goal_changed" | "first_check_changed";

async function readChecks(tx: Transaction, key: string): Promise<SavedChecks> {
  const document = await readWorkspaceDocument(tx, key);
  return document ? { version: document.version, checks: savedChecks(document.body) } : { version: 0, checks: [] };
}

/** One product's approvals with the goal they are read against. */
export async function loadFirstChecks(store: WorkspaceStore, asset: AssetIdentity, now: number): Promise<SavedChecks & { goal: WorkspaceGoal | null }> {
  const key = await assetDocumentKey(KIND, asset);
  return store.read(async tx => ({ ...await readChecks(tx, key), goal: await readWorkspaceGoal(tx, asset, now) }));
}

/** Records the approval before anything is sent. One goal has one hand-off, so
 * approving again answers with the check already on its way. */
export async function approveCheck(store: WorkspaceStore, asset: AssetIdentity,
  input: CheckProposal & { expect: number; goalVersion: number }, person: string, now: number): Promise<SavedCheck | ApprovalRefused> {
  const key = await assetDocumentKey(KIND, asset);
  return store.write(async tx => {
    if (!await lockCurrentAsset(tx, asset)) return "asset_not_found";
    const goal = await readWorkspaceGoal(tx, asset, now);
    if (!goal) return "missing_goal";
    const { version, checks } = await readChecks(tx, key);
    const existing = checks.find(item => item.goal === goal.goal);
    if (existing?.sent) return existing;
    if (input.goalVersion !== goal.version) return "goal_changed";
    const { expect, goalVersion, check, evidence, subject, source } = input;
    if (existing?.goalVersion === goalVersion && existing.check === check && existing.evidence === evidence) return existing;
    if (expect !== version) return "first_check_changed";
    const saved: SavedCheck = { id: crypto.randomUUID(), goal: goal.goal, goalVersion, check, evidence, subject, source,
      approvedAt: now, approvedBy: person, sent: null, refused: null, taskId: null };
    const kept = [...checks.filter(item => item.sent).slice(1 - KEPT), saved];
    return await saveWorkspaceDocument(tx, key, { checks: kept }, version, person) ? saved : "first_check_changed";
  });
}

/** Lets exactly one caller send the request that `seen` leads to, and records
 * it first. Null when another caller got there, or the goal has changed: then
 * a check Ntasks does not have goes back to waiting for a new approval. */
export async function claimDelivery(store: WorkspaceStore, asset: AssetIdentity, seen: SavedCheck,
  delivery: Omit<CheckDelivery, "attempts">, person: string): Promise<SavedCheck | null> {
  const key = await assetDocumentKey(KIND, asset);
  return store.write(async tx => {
    if (!await lockCurrentAsset(tx, asset)) return null;
    const { version, checks } = await readChecks(tx, key);
    const saved = checks.find(item => item.id === seen.id);
    const attempts = seen.sent?.attempts ?? 0;
    if (!saved || saved.taskId || (saved.sent?.attempts ?? 0) !== attempts) return null;
    const goal = await readWorkspaceGoal(tx, asset, delivery.at);
    const current = goal?.goal === saved.goal && goal.version === saved.goalVersion;
    if (!current && !saved.sent) return null;
    saved.sent = current ? { ...delivery, attempts: attempts + 1 } : null;
    saved.refused = null;
    return await saveWorkspaceDocument(tx, key, { checks }, version, person) && current ? saved : null;
  });
}

/** Records what became of a request: the task, or the refusal that created none.
 * A product retired in the meantime still keeps its task. */
export async function settleDelivery(store: WorkspaceStore, asset: AssetIdentity, id: string,
  outcome: { taskId: string; project: string } | { refused: number }, person: string): Promise<void> {
  const key = await assetDocumentKey(KIND, asset);
  await store.write(async tx => {
    await lockCurrentAsset(tx, asset);
    const { version, checks } = await readChecks(tx, key);
    const saved = checks.find(item => item.id === id);
    if (!saved?.sent || saved.taskId) return;
    if ("taskId" in outcome) {
      saved.taskId = outcome.taskId;
      saved.sent = { ...saved.sent, project: outcome.project, task: null };
    } else {
      saved.sent = null;
      saved.refused = outcome.refused;
    }
    await saveWorkspaceDocument(tx, key, { checks }, version, person);
  });
}
