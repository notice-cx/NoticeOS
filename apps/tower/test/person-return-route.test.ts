// @vitest-environment node
// What Home remembers for a hosted person between visits: one change at a time
// on the newest stored state, for this person in this workspace only. Two
// devices never undo each other, and no change reaches a task.

import { describe, expect, it, vi } from "vitest";
import { REMINDER_LIMIT, RETURN_STATE_PATH, type ReturnState } from "../shared/return-state";
import { handleHostedPersonPreference, handlePersonReturnState } from "../worker/person-preference-route";
import type { WorkspaceContext } from "../../../scripts/workspace-admission.mjs";
import type { withWorkspaceEntry } from "../../../scripts/workspace-entry.mjs";
import { memoryPreferences } from "./person-preference-memory";
import { createTwoWorkspaceStores, postgresUnavailable } from "./postgres-store";

const ORIGIN = "https://tower.example.com";
const PERSON = "00000000-0000-4000-8000-0000000000aa";
const OTHER = "00000000-0000-4000-8000-0000000000bb";
const SESSION = "00000000-0000-4000-8000-0000000000cc";
const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const at = (days: number) => new Date(NOW + days * 86_400_000).toISOString();
const key = (index: number) => index.toString(16).padStart(14, "0");
const person = { principalKind: "person", principalId: PERSON, sessionId: SESSION } as const;
const other = { ...person, principalId: OTHER };

const get = () => new Request(ORIGIN + RETURN_STATE_PATH, { headers: { "sec-fetch-site": "same-origin" } });
const put = (body: unknown, headers: Record<string, string> = {}) => new Request(ORIGIN + RETURN_STATE_PATH, {
  method: "PUT", headers: { origin: ORIGIN, "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
const answer = async (response: Response) => ({ status: response.status, body: await response.json() as { state?: ReturnState; error?: string; detail?: string } });

describe("GET and PUT /api/me/preferences/return", () => {
  it("answers an empty state before the first visit, and one person's changes to that person only", async () => {
    const { rows, store } = memoryPreferences();
    const ask = async (request: Request, who: typeof person | typeof other = person) => answer(await handlePersonReturnState(request, who, store, NOW));
    expect(await ask(get())).toEqual({ status: 200, body: { state: { seenAt: null, reminders: [] } } });
    await ask(put({ seen: at(-1) }));
    // The laptop sets one reminder and the phone another; each keeps the other's.
    await ask(put({ remind: { item: key(1), until: at(1) } }));
    await ask(put({ remind: { item: key(2), until: at(3) } }));
    const state = { seenAt: at(-1), reminders: [{ item: key(1), until: at(1) }, { item: key(2), until: at(3) }] };
    expect((await ask(get())).body).toEqual({ state });
    expect((await ask(get(), other)).body).toEqual({ state: { seenAt: null, reminders: [] } });
    // Ended on one device, gone on every one. Every save added a row.
    expect((await ask(put({ forget: key(1) }))).body.state!.reminders).toEqual([{ item: key(2), until: at(3) }]);
    expect(rows.map((row) => [row.person_id, row.name])).toEqual(Array(4).fill([PERSON, "return"]));
  });

  it("holds one lock per person and workspace while it reads and saves", async () => {
    const { locks, store } = memoryPreferences();
    await handlePersonReturnState(put({ seen: at(-1) }), person, store, NOW);
    await handlePersonReturnState(put({ seen: at(-1) }), other, store, NOW);
    expect(new Set(locks).size).toBe(2);
    expect(locks[0]).toContain(PERSON);
  });

  it("stores nothing when a change changes nothing, so a repeated save adds no row", async () => {
    const { rows, store } = memoryPreferences();
    for (const seen of [at(-1), at(-1), at(-3)]) {
      expect((await answer(await handlePersonReturnState(put({ seen }), person, store, NOW))).body.state!.seenAt).toBe(at(-1));
    }
    expect(rows).toHaveLength(1);
  });

  it("refuses a reminder it cannot keep, in words for the person, and stores nothing", async () => {
    const { rows, store } = memoryPreferences();
    expect(await answer(await handlePersonReturnState(put({ remind: { item: key(1), until: at(-1) } }), person, store, NOW)))
      .toEqual({ status: 409, body: { error: "reminder_time", detail: "Choose a time in the next 90 days." } });
    rows.push({ workspace_id: "0000000a-0000-4000-8000-00000000000a", person_id: PERSON, preference_id: 1, name: "return",
      value: { seenAt: null, reminders: Array.from({ length: REMINDER_LIMIT }, (_, index) => ({ item: key(index), until: at(2) })) } });
    expect(await answer(await handlePersonReturnState(put({ remind: { item: key(99), until: at(1) } }), person, store, NOW)))
      .toMatchObject({ status: 409, body: { error: "reminder_limit" } });
    expect(rows).toHaveLength(1);
  });

  it("refuses anything but one change, another origin and another content type", async () => {
    const { rows, store } = memoryPreferences();
    for (const body of ["not json", "[]", {}, { seen: at(0), forget: key(1) }, { state: { seenAt: at(0), reminders: [] } }, { seen: "x".repeat(3000) }]) {
      expect((await answer(await handlePersonReturnState(put(body), person, store, NOW)))).toMatchObject({ status: 400, body: { error: "invalid_return_change" } });
    }
    expect((await handlePersonReturnState(put({ seen: at(0) }, { origin: "https://elsewhere.example.com" }), person, store, NOW)).status).toBe(403);
    expect((await handlePersonReturnState(put({ seen: at(0) }, { "content-type": "text/plain" }), person, store, NOW)).status).toBe(415);
    expect(rows).toHaveLength(0);
  });

  it("answers no agent or service, and never saves over a value it cannot read", async () => {
    const { rows, store } = memoryPreferences();
    for (const caller of [{ principalKind: "agent", principalId: PERSON, sessionId: undefined }, { principalKind: "person", principalId: PERSON, sessionId: undefined }] as const) {
      expect((await handlePersonReturnState(get(), caller, store, NOW)).status).toBe(403);
      expect((await handlePersonReturnState(put({ seen: at(0) }), caller, store, NOW)).status).toBe(403);
    }
    rows.push({ workspace_id: "0000000a-0000-4000-8000-00000000000a", person_id: PERSON, preference_id: 1, name: "return", value: { version: 9 } });
    expect((await handlePersonReturnState(get(), person, store, NOW)).status).toBe(503);
    expect((await handlePersonReturnState(put({ seen: at(0) }), person, store, NOW)).status).toBe(503);
    expect(rows).toHaveLength(1);
  });
});

it("the Worker answers it through admission, and 404 where there is no person", async () => {
  const { store } = memoryPreferences();
  const admit = vi.fn(async (_env: object, _proof: Request, work: Parameters<typeof withWorkspaceEntry>[2]) =>
    work({ context: person as unknown as WorkspaceContext, withStore: async (_ctx, use) => use(store as never), members: async () => [] })) as unknown as typeof withWorkspaceEntry;
  const ctx = { waitUntil() {} };
  for (const profile of ["standalone", "demo"] as const) expect((await handleHostedPersonPreference(get(), {}, ctx, profile, admit))?.status).toBe(404);
  expect(admit).not.toHaveBeenCalled();
  const seen = new Date(Date.now() - 1000).toISOString();
  expect((await handleHostedPersonPreference(put({ seen }), {}, ctx, "hosted", admit))?.status).toBe(200);
  expect(await (await handleHostedPersonPreference(get(), {}, ctx, "hosted", admit))!.json()).toEqual({ state: { seenAt: seen, reminders: [] } });
  // A database without the migration refuses the save; Home then says so.
  const older = { ...store, write: async () => { throw new Error("violates check constraint"); } };
  const entry = (async (_env: object, _proof: Request, work: Parameters<typeof withWorkspaceEntry>[2]) =>
    work({ context: person as unknown as WorkspaceContext, withStore: async (_ctx, use) => use(older as never), members: async () => [] })) as unknown as typeof withWorkspaceEntry;
  expect(await answer((await handleHostedPersonPreference(put({ seen }), {}, ctx, "hosted", entry))!)).toEqual({ status: 503, body: { error: "preference_unavailable" } });
});

describe.skipIf(postgresUnavailable())("on Postgres", () => {
  it("keeps every change of two devices saving at once, and each workspace's own", async () => {
    const { first, second } = await createTwoWorkspaceStores();
    const until = new Date(Date.now() + 86_400_000).toISOString();
    const seen = new Date(Date.now() - 60_000).toISOString();
    const saves = await Promise.all([put({ seen }), ...Array.from({ length: 8 }, (_, index) => put({ remind: { item: key(index), until } }))]
      .map((request) => handlePersonReturnState(request, person, first)));
    expect(saves.map((save) => save.status)).toEqual(Array(9).fill(200));
    const read = async (store: typeof first, who: typeof person | typeof other = person) => (await answer(await handlePersonReturnState(get(), who, store))).body.state!;
    const kept = await read(first);
    expect(kept.seenAt).toBe(seen);
    expect(kept.reminders.map((reminder) => reminder.item).sort()).toEqual(Array.from({ length: 8 }, (_, index) => key(index)));
    expect(await read(second)).toEqual({ seenAt: null, reminders: [] });
    expect(await read(first, other)).toEqual({ seenAt: null, reminders: [] });
  });
});
