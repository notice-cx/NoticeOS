// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { WorkspaceStore } from "@noticeos/postgres";
import { handleAssetEraseRequest } from "../worker/asset-erase-route";

// POST /api/assets/:id/erase: the route checks the request and names the
// asset back; the store function decides what is erased
// (scripts/postgres-erase.test.mjs proves that on a throwaway database, and
// asset-erase-spend.test.ts what stays counted toward the data cap). What
// is asserted here is the boundary: which requests reach the store, how each
// outcome is answered, and that an erase is recorded with who did it.

const ASSET = "meadow.example";
const URL_ = new URL(`https://tower.local/api/assets/${ASSET}/erase`);
const WORKSPACE = "0000000a-0000-4000-8000-00000000000a";
const ACTOR = Object.freeze({
  workspaceId: WORKSPACE,
  principalId: "11111111-1111-4111-8111-111111111111",
  sessionId: "22222222-2222-4222-8222-222222222222",
});

function fakeStore(result: unknown) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const executes: { sql: string; params: unknown[] }[] = [];
  const tx = {
    workspaceId: WORKSPACE,
    async query(sql: string, params: unknown[] = []) {
      queries.push({ sql, params });
      if (result instanceof Error) throw result;
      if (sql.includes('AS "createdAt"')) return [{ createdAt: "2026-01-05T00:00:00.000Z" }];
      if (sql.includes("AS spent")) return [{ spent: "0", held: "0", unknown: "0" }];
      return [{ result }];
    },
    async execute(sql: string, params: unknown[] = []) {
      executes.push({ sql, params });
      return 1;
    },
  };
  const store = {
    where: "test",
    async workspaceId() { return WORKSPACE; },
    async read<T>(work: (t: typeof tx) => Promise<T>) { return work(tx); },
    async write<T>(work: (t: typeof tx) => Promise<T>) { return work(tx); },
    async close() {},
  } as unknown as WorkspaceStore;
  return { store, queries, executes };
}

function post(body: unknown, headers: Record<string, string> = {}, method = "POST") {
  return new Request(URL_, {
    method,
    headers: { "content-type": "application/json", origin: URL_.origin, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("POST /api/assets/:id/erase", () => {
  it("erases a removed asset and records who did it with the number of rows deleted", async () => {
    const { store, queries, executes } = fakeStore({ outcome: "erased", deleted: { pulses: 3, flags: 1, annotations: 0 } });
    const response = await handleAssetEraseRequest(post({ confirm: ASSET }), URL_, store, ASSET, ACTOR);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, asset: ASSET, deleted: 4 });
    expect(queries).toContainEqual({ sql: "SELECT noticeos.erase_removed_asset($1) AS result", params: [ASSET] });
    // The spend it keeps, the brief it empties, then who erased it.
    expect(executes).toHaveLength(3);
    const params = executes[2]!.params;
    expect(params.slice(1, 6)).toEqual(["person", ACTOR.principalId, ACTOR.sessionId, "asset.erase", ASSET]);
    expect(JSON.parse(String(params[6]))).toEqual({ deletedCount: 4 });
  });

  it.each([
    [{ outcome: "unknown_asset" }, 404, "asset_not_found"],
    [{ outcome: "system" }, 422, "invalid_erase"],
    [{ outcome: "not_removed" }, 409, "asset_not_removed"],
  ])("answers %o with %i and records nothing", async (result, status, error) => {
    const { store, executes } = fakeStore(result);
    const response = await handleAssetEraseRequest(post({ confirm: ASSET }), URL_, store, ASSET, ACTOR);
    expect(response.status).toBe(status);
    expect((await response.json()).error).toBe(error);
    expect(executes).toEqual([]);
  });

  it.each([
    ["no confirmation", {}],
    ["another asset's name", { confirm: "other.example" }],
    ["an extra field", { confirm: ASSET, asset: "other.example" }],
    ["a list", [ASSET]],
  ])("refuses %s before reaching the store", async (_label, body) => {
    const { store, queries } = fakeStore({ outcome: "erased", deleted: {} });
    const response = await handleAssetEraseRequest(post(body), URL_, store, ASSET, ACTOR);
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: "invalid_erase", field: "confirm" });
    expect(queries).toEqual([]);
  });

  it("refuses another verb, another origin and a body that is not JSON", async () => {
    const { store, queries } = fakeStore({ outcome: "erased", deleted: {} });
    expect((await handleAssetEraseRequest(post({ confirm: ASSET }, {}, "PUT"), URL_, store, ASSET)).status).toBe(405);
    expect((await handleAssetEraseRequest(post({ confirm: ASSET }, { origin: "https://other.example" }), URL_, store, ASSET)).status).toBe(403);
    expect((await handleAssetEraseRequest(post({ confirm: ASSET }, { "content-type": "text/plain" }), URL_, store, ASSET)).status).toBe(415);
    expect((await handleAssetEraseRequest(post("{"), URL_, store, ASSET)).status).toBe(400);
    expect(queries).toEqual([]);
  });

  it("answers a store failure or an unknown answer with a code and no detail", async () => {
    for (const result of [new Error("connection refused at 10.0.0.1"), { outcome: "erased", deleted: { pulses: -1 } }, null]) {
      const { store } = fakeStore(result);
      const response = await handleAssetEraseRequest(post({ confirm: ASSET }), URL_, store, ASSET);
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "asset_erase_failed" });
    }
  });
});
