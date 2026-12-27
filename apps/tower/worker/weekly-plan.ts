// The owner's plan for one week: one versioned workspace document per week, so
// a new week starts without choices and two people cannot overwrite each other.

import { javascriptInstant, type Transaction, type WorkspaceStore } from "@noticeos/postgres";
import { savedOsTimeZone } from "@noticeos/contract/time-zone-setting";
import { isTaskId } from "../shared/tasks";
import { isPlanChoice, planView, planWeek, readPlanDocument, revisePlan, type PlanChange, type WeeklyPlan } from "../shared/weekly-plan";
import { CONFIG_ACTOR } from "./config-route";
import { JSON_HEADERS, crossOrigin, isJsonRequest, jsonError } from "./http";
import { readWorkspaceDocument, saveWorkspaceDocument } from "./workspace-document";

export const WEEKLY_PLAN_PATH = "/api/weekly-plan";
const KIND = "weekly-plan-";

/** When each current product was added: the products a plan may name. */
async function currentProducts(tx: Transaction): Promise<(productId: string) => string | undefined> {
  const rows = await tx.query<{ id: string; createdAt: string }>(
    `SELECT asset_id AS id, created_at AS "createdAt" FROM noticeos.assets
      WHERE workspace_id = $1 AND status <> 'retired' AND NOT is_os`, [tx.workspaceId]);
  const added = new Map(rows.map(item => [item.id, javascriptInstant(item.createdAt)]));
  return id => added.get(id);
}

export async function loadWeeklyPlan(store: WorkspaceStore, now: Date, timeZone: string): Promise<WeeklyPlan> {
  const span = planWeek(now, timeZone);
  return store.read(async tx => {
    const saved = await readWorkspaceDocument(tx, KIND + span.week);
    return planView(readPlanDocument(saved?.body), span, saved?.version ?? 0, await currentProducts(tx));
  });
}

function readChange(body: Record<string, unknown>): PlanChange | null {
  const { undo, productId, choice, task } = body;
  if (undo !== undefined) return undo === true && productId === undefined && choice === undefined && task === undefined ? { undo } : null;
  if (typeof productId !== "string" || !productId || productId.length > 255) return null;
  if (choice === null) return task === undefined ? { productId, choice } : null;
  if (!isPlanChoice(choice)) return null;
  if (task === undefined) return { productId, choice };
  return choice === "focus" && typeof task === "string" && task.length <= 255 && isTaskId(task) ? { productId, choice, task } : null;
}

/** Saves one choice, or takes the last one back. The week, the person and what
 * was chosen before are the server's facts; the request names only the version
 * it was made from. */
export async function writeWeeklyPlan(request: Request, store: WorkspaceStore, compiledTimeZone: string, principal: string, now = new Date()) {
  const body: unknown = await request.json().catch(() => null);
  const { week, expect, ...rest } = (body ?? {}) as Record<string, unknown>;
  const change = readChange(rest);
  if (!change || typeof week !== "string" || typeof expect !== "number" || !Number.isSafeInteger(expect) || expect < 0) {
    return jsonError("invalid_plan", 422);
  }
  return store.write(async tx => {
    const span = planWeek(now, savedOsTimeZone((await readWorkspaceDocument(tx, "constants"))?.body, compiledTimeZone));
    if (week !== span.week) return jsonError("week_ended", 409);
    const products = await currentProducts(tx);
    if (!("undo" in change) && products(change.productId) === undefined) return jsonError("asset_not_found", 404);
    const key = KIND + span.week;
    const saved = await readWorkspaceDocument(tx, key);
    if ((saved?.version ?? 0) !== expect) return jsonError("plan_changed", 409);
    const next = revisePlan(readPlanDocument(saved?.body), change, span.week, expect + 1, products);
    if (!next) return jsonError("nothing_to_undo", 409);
    if (!await saveWorkspaceDocument(tx, key, next, expect, principal)) return jsonError("plan_changed", 409);
    return Response.json(planView(next, span, expect + 1, products), { headers: JSON_HEADERS });
  });
}

/** The same save on an installation that has one operator and no sign-in. */
export async function handleWeeklyPlanRequest(request: Request, url: URL, store: WorkspaceStore, compiledTimeZone: string) {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  if (crossOrigin(request, url)) return jsonError("forbidden", 403);
  if (!isJsonRequest(request)) return jsonError("unsupported_media_type", 415);
  return writeWeeklyPlan(request, store, compiledTimeZone, CONFIG_ACTOR);
}
