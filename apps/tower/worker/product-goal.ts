import type { Transaction, WorkspaceStore } from "@noticeos/postgres";
import {
  activeCorrection, correctionEnd, corrections, isCorrection, isCorrectionInput, MAX_GOAL, recordCorrection,
  type Correction, type WorkspaceGoal,
} from "../shared/product-goal";
import { isGoalPlan, type GoalPlan } from "../shared/goal-plan";
import { JSON_HEADERS, jsonError } from "./http";
import { assetDocumentKey, lockCurrentAsset, readWorkspaceDocument, saveWorkspaceDocument, type AssetIdentity, type StoredDocument } from "./workspace-document";

type Document = { version: number; goal: string; plan?: GoalPlan; changes: (Correction & { goal: string })[] };

const KIND = "product-goal";

function readDocument(row: StoredDocument | null): Document | null {
  if (!row?.body) return null;
  const { goal, changes, plan } = row.body as Document;
  if (typeof goal !== "string" || !goal.trim() || goal.length > MAX_GOAL || !Array.isArray(changes) ||
      !changes.every(entry => isCorrection(entry) && typeof entry.goal === "string" &&
        Number.isSafeInteger(entry.at) && entry.at > 0 && entry.at < 8e15)) {
    throw new Error("Invalid product goal.");
  }
  return { goal, changes, version: row.version, ...(isGoalPlan(plan) ? { plan } : {}) };
}

function current({ goal, changes, version, plan }: Document, now: number): WorkspaceGoal {
  const history = changes.filter(item => item.goal === goal)
    .map(({ at, audience, reason, previous, until, note }) => ({ at, audience, reason, previous,
      ...(until !== undefined && { until }), ...(note !== undefined && { note }) }));
  const last = activeCorrection(history, now);
  const active = last && { reason: last.reason, audience: last.audience, at: last.at, until: correctionEnd(last),
    ...(last.note !== undefined && { note: last.note }), instruction: corrections[last.reason].next };
  return { goal, version, ...(plan ? { plan } : {}), history, active, mayPublish: false };
}

export async function readWorkspaceGoal(tx: Transaction, asset: AssetIdentity, now: number): Promise<WorkspaceGoal | null> {
  const document = readDocument(await readWorkspaceDocument(tx, await assetDocumentKey(KIND, asset)));
  return document ? current(document, now) : null;
}

export async function loadWorkspaceGoal(store: WorkspaceStore, asset: AssetIdentity, now: number) {
  return store.read(tx => readWorkspaceGoal(tx, asset, now));
}

/** An older tab sends no plan. A baseline is measured, so it can't end after today. */
function isNewPlan(plan: unknown, now: number): plan is GoalPlan | undefined {
  return plan === undefined || (isGoalPlan(plan) && (!plan.baseline || Date.parse(plan.baseline.to) <= now + 86_400_000));
}

/** A hosted asset edit. Actor, workspace, clock and prior corrections are server facts. */
export async function writeWorkspaceGoal(request: Request, store: WorkspaceStore, id: string, principal: string) {
  const { createdAt, expect, goal, correction, plan } = await request.json() as Record<string, unknown>;
  const text = typeof goal === "string" ? goal.trim() : "";
  if (typeof createdAt !== "string" || createdAt.length > 40 || typeof expect !== "number" || !Number.isSafeInteger(expect) || expect < 0 ||
      (goal !== undefined ? !text || text.length > MAX_GOAL || correction !== undefined || !isNewPlan(plan, Date.now()) :
        plan !== undefined || !isCorrectionInput(correction))) {
    return jsonError("invalid_goal", 422);
  }
  const key = await assetDocumentKey(KIND, { id, createdAt });
  return store.write(async tx => {
    if (!await lockCurrentAsset(tx, { id, createdAt })) return jsonError("asset_not_found", 404);
    const row = await readWorkspaceDocument(tx, key), prior = readDocument(row), version = row?.version ?? 0;
    // Without a goal a page names version 0, also where an erase left the document.
    if ((prior?.version ?? 0) !== expect) return jsonError("goal_changed", 409);
    const changes = prior?.changes ?? [];
    if (isCorrectionInput(correction)) {
      if (!prior) return jsonError("missing_goal", 409);
      changes.push({ goal: prior.goal, ...recordCorrection(correction, Date.now()) });
    }
    const next = text || prior?.goal;
    if (!next) return jsonError("missing_goal", 409);
    // The baseline and target describe the goal they were saved with.
    const nextPlan = isGoalPlan(plan) ? plan : next === prior?.goal ? prior.plan : undefined;
    const document = { goal: next, changes: changes.slice(-100), version: version + 1, ...(nextPlan ? { plan: nextPlan } : {}) };
    if (!await saveWorkspaceDocument(tx, key, { goal: document.goal, changes: document.changes, plan: document.plan }, version, principal)) {
      return jsonError("goal_changed", 409);
    }
    return Response.json(current(document, Date.now()), { headers: JSON_HEADERS });
  });
}
