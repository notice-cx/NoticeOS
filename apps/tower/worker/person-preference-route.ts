// A signed-in person's own view of the Tower, kept per person in a hosted
// workspace so it follows them to every sign-in and device:
//
//   GET /api/me/preferences/view  → { choice: ViewChoice | null }, the newest
//                                   saved choice of this person in this workspace
//   PUT /api/me/preferences/view  ← a ViewChoice ({ view, focus }); saves one row
//                                   and answers { choice } as stored
//   GET /api/me/preferences/return → { state: ReturnState }: when this person
//                                   last read Home, and their reminders
//   PUT /api/me/preferences/return ← one ReturnChange ({ seen }, { remind } or
//                                   { forget }); applies it to the newest state
//                                   and answers { state } as stored
//
// Neither value touches a task: a reminder is the person's alone, and no other
// member, agent or task service reads it. The person is the admitted session's (`preferences.self`), never a path
// segment or body field. Rows in noticeos.person_preferences are append-only
// and the newest wins, so there is no DELETE: a reset is a PUT of the default
// choice, `{ "view": "overview", "focus": [] }` or the workspace's default.
// The CHECKs on `name` and on the value's object shape and size are the whole
// storage contract; `parseViewChoice` is the whole body contract.
//
// Standalone has no person and keeps both in the browser: these paths are
// not routed there (404), and the demo answers 404 too.

import type { CallContext, Transaction, WorkspaceStore } from "@noticeos/postgres";
import { parseViewChoice, serializeViewChoice, type ViewChoice } from "@noticeos/contract/views";
import { PERSON_RETURN_PREFERENCE_PATH, PERSON_VIEW_PREFERENCE_PATH, personPreferenceRequest } from "../../../scripts/workspace-operations.mjs";
import { withWorkspaceEntry, type WorkspaceProfile } from "../../../scripts/workspace-entry.mjs";
import type { WorkspaceContext } from "../../../scripts/workspace-admission.mjs";
import {
  EMPTY_RETURN_STATE, REMINDER_LIMIT, REMINDER_MAX_DAYS, applyReturnChange, parseReturnChange, parseReturnState,
  type ReturnRefusal, type ReturnState,
} from "../shared/return-state";
import { JSON_HEADERS, crossOrigin, isJsonRequest, jsonError } from "./http";

export { PERSON_RETURN_PREFERENCE_PATH, PERSON_VIEW_PREFERENCE_PATH };

/** Matches the column's CHECK: a stored value is at most 2 KiB. */
const MAX_BODY_BYTES = 2048;

type PreferenceStore = Pick<WorkspaceStore, "read" | "write">;
type Person = Pick<WorkspaceContext, "principalKind" | "principalId" | "sessionId">;

/** A stored value read back: jsonb arrives parsed, or as text from a driver that does not parse it. */
function storedChoice(value: unknown): ViewChoice | null {
  if (typeof value === "string") {
    try { return parseViewChoice(JSON.parse(value)); } catch { return null; }
  }
  return parseViewChoice(value);
}

async function readBody(request: Request, what: string): Promise<{ body: unknown } | { reason: string }> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > MAX_BODY_BYTES) return { reason: `The ${what} is longer than 2 KiB.` };
  let text: string;
  try { text = await request.text(); } catch { return { reason: "The body could not be read." }; }
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) return { reason: `The ${what} is longer than 2 KiB.` };
  try { return { body: JSON.parse(text) as unknown }; } catch { return { reason: "The body is not JSON." }; }
}

/** What every save is held to before its body is read; null when it may go on. */
function refusedSave(request: Request): Response | null {
  if (request.method !== "PUT") return jsonError("method_not_allowed", 405);
  if (crossOrigin(request, new URL(request.url))) return jsonError("forbidden", 403);
  return isJsonRequest(request) ? null : jsonError("unsupported_media_type", 415);
}

/** The route itself, after admission: `person` is the admitted context and
 * `store` the workspace's store opened for this same call. */
export async function handlePersonViewPreference(request: Request, person: Person,
  store: PreferenceStore): Promise<Response> {
  if (person.principalKind !== "person" || !person.sessionId) return jsonError("person_required", 403);
  if (request.method === "GET") {
    const rows = await store.read((tx) => tx.query<{ value: unknown }>(
      `SELECT value FROM noticeos.person_preferences
        WHERE workspace_id = $1 AND person_id = $2 AND name = 'view'
        ORDER BY preference_id DESC LIMIT 1`,
      [tx.workspaceId, person.principalId],
    ));
    return Response.json({ choice: rows[0] ? storedChoice(rows[0].value) : null }, { headers: JSON_HEADERS });
  }
  const refused = refusedSave(request);
  if (refused) return refused;
  const body = await readBody(request, "choice");
  if ("reason" in body) return jsonError("invalid_view_choice", 400, { reason: body.reason });
  const choice = parseViewChoice(body.body);
  if (!choice) return jsonError("invalid_view_choice", 400, { reason: "The body is not a view choice: { view, focus }." });
  await store.write((tx) => tx.execute(
    `INSERT INTO noticeos.person_preferences (workspace_id, person_id, name, value)
     VALUES ($1, $2, 'view', $3::jsonb)`,
    [tx.workspaceId, person.principalId, serializeViewChoice(choice)],
  ));
  return Response.json({ choice }, { headers: JSON_HEADERS });
}

/** This person's newest state; empty before their first visit. Null for a
 * stored value this release cannot read, which must not be saved over. */
async function readReturnState(tx: Transaction, personId: string): Promise<ReturnState | null> {
  const [row] = await tx.query<{ value: unknown }>(
    `SELECT value FROM noticeos.person_preferences
      WHERE workspace_id = $1 AND person_id = $2 AND name = 'return'
      ORDER BY preference_id DESC LIMIT 1`,
    [tx.workspaceId, personId],
  );
  if (!row) return EMPTY_RETURN_STATE;
  if (typeof row.value !== "string") return parseReturnState(row.value);
  try { return parseReturnState(JSON.parse(row.value)); } catch { return null; }
}

const RETURN_REFUSALS: Readonly<Record<ReturnRefusal, string>> = {
  reminder_time: `Choose a time in the next ${REMINDER_MAX_DAYS} days.`,
  reminder_limit: `You already have ${REMINDER_LIMIT} reminders. End one to add another.`,
};

/** When this person last read Home, and their reminders, after admission. */
export async function handlePersonReturnState(request: Request, person: Person,
  store: PreferenceStore, nowMs = Date.now()): Promise<Response> {
  if (person.principalKind !== "person" || !person.sessionId) return jsonError("person_required", 403);
  if (request.method === "GET") {
    const state = await store.read((tx) => readReturnState(tx, person.principalId));
    return state ? Response.json({ state }, { headers: JSON_HEADERS }) : jsonError("preference_unreadable", 503);
  }
  const refused = refusedSave(request);
  if (refused) return refused;
  const body = await readBody(request, "change");
  if ("reason" in body) return jsonError("invalid_return_change", 400, { reason: body.reason });
  const change = parseReturnChange(body.body);
  if (!change) return jsonError("invalid_return_change", 400, { reason: "The body is not one change: { seen }, { remind } or { forget }." });
  const saved = await store.write(async (tx) => {
    // One change at a time per person, so two devices never save over each other.
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [`noticeos.person_preferences:return:${tx.workspaceId}:${person.principalId}`]);
    const state = await readReturnState(tx, person.principalId);
    if (!state) return null;
    const next = applyReturnChange(state, change, nowMs);
    if (typeof next === "string" || JSON.stringify(next) === JSON.stringify(state)) return next;
    await tx.execute(
      `INSERT INTO noticeos.person_preferences (workspace_id, person_id, name, value)
       VALUES ($1, $2, 'return', $3::jsonb)`,
      [tx.workspaceId, person.principalId, JSON.stringify(next)],
    );
    return next;
  });
  if (saved === null) return jsonError("preference_unreadable", 503);
  if (typeof saved === "string") return jsonError(saved, 409, { detail: RETURN_REFUSALS[saved] });
  return Response.json({ state: saved }, { headers: JSON_HEADERS });
}

/** The Worker's entry for both paths: null for any other path. Hosted only;
 * every call is admitted afresh as `preferences.self`. */
export async function handleHostedPersonPreference(request: Request, env: object, ctx: CallContext,
  profile: WorkspaceProfile, entry: typeof withWorkspaceEntry = withWorkspaceEntry): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (pathname !== PERSON_VIEW_PREFERENCE_PATH && pathname !== PERSON_RETURN_PREFERENCE_PATH) return null;
  if (profile !== "hosted") return jsonError("not_found", 404);
  if (!personPreferenceRequest(request)) {
    return ["GET", "PUT"].includes(request.method) ? jsonError("not_found", 404) : jsonError("method_not_allowed", 405);
  }
  try {
    const proof = request.clone(), message = proof.clone();
    return await entry(env, proof, async (call) => {
      if (call.context.principalKind !== "person" || !call.context.sessionId) return jsonError("person_required", 403);
      const handle = pathname === PERSON_RETURN_PREFERENCE_PATH ? handlePersonReturnState : handlePersonViewPreference;
      try { return await call.withStore(ctx, (store) => handle(message, call.context, store)); }
      // A failed hosted read or write exposes no query or connection detail.
      catch { return jsonError("preference_unavailable", 503); }
    });
  } catch {
    return jsonError("workspace_entry_unavailable", 403);
  }
}
