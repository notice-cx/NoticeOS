// @vitest-environment node
import { beforeEach, describe, expect, it } from "vitest";
import type { WorkspaceStore } from "@noticeos/postgres";
import type { Belief, ProductBriefView, SavedBrief } from "@shared/product-brief";
import { answerProductBrief, briefAsset, recordBriefChanges } from "../worker/product-brief";
import { handleAssetEraseRequest } from "../worker/asset-erase-route";
import { createTwoWorkspaceStores } from "./postgres-store";

// Two workspaces hold a product at the same address. Everything one of them
// states, saves or reads has to stay its own.

const ASSET = "shop.example.com";
const CREATED = "2026-01-05T00:00:00.000Z";
const NOW = new Date("2026-03-20T09:00:00.000Z");
const ORIGIN = "https://tower.example.com";
const people = (id: string, displayName: string) => async () => [{ principalId: id, displayName, status: "active" }] as never;
const ANA = "11111111-1111-4111-8111-111111111111", BO = "22222222-2222-4222-8222-222222222222";

let first: WorkspaceStore, second: WorkspaceStore;

async function seed(store: WorkspaceStore, dailyMinor: number) {
  await store.write(async tx => {
    await tx.execute(`INSERT INTO noticeos.assets (workspace_id, asset_id, display_name, domain, status, created_at, updated_at)
      VALUES ($1, $2, 'Example shop', $2, 'live', $3::timestamptz, $3::timestamptz)`, [tx.workspaceId, ASSET, CREATED]);
    await revenue(tx, "2026-03-17", dailyMinor);
    await revenue(tx, "2026-03-18", dailyMinor);
  });
}
type Tx = Parameters<Parameters<WorkspaceStore["write"]>[0]>[0];
const revenue = (tx: Tx, date: string, amountMinor: number) => tx.execute(
  `INSERT INTO noticeos.revenue_observations (workspace_id, asset_id, source, account_ref, revenue_date, amount_minor, currency, run_ref, recorded_at)
   VALUES ($1, $2, 'mediavine', 'account-one', $3::date, $4, 'USD', 'run', $3::date + 1)`, [tx.workspaceId, ASSET, date, amountMinor]);
const release = (store: WorkspaceStore, at: string, commit: string) => store.write(tx => tx.execute(
  `INSERT INTO noticeos.annotations (workspace_id, asset_id, at, kind, ref) VALUES ($1, $2, $3::timestamptz, 'deploy', $4)`, [tx.workspaceId, ASSET, at, commit]));
const report = (store: WorkspaceStore, date: string, pages: { page: string; count: number }[]) => store.write(tx => tx.execute(
  `INSERT INTO noticeos.pulses (workspace_id, asset_id, pulse_date, revision, received_at, envelope) VALUES ($1, $2, $3::date, 1, $4::timestamptz, $5::json)`,
  [tx.workspaceId, ASSET, date, `${date}T02:05:00Z`, JSON.stringify({ asset: ASSET, generatedAt: `${date}T02:00:00Z`, capabilities: [], metrics: {}, negativeByPage: pages })]));

const path = `/api/assets/${ASSET}/brief`;
const ask = (store: WorkspaceStore, body?: object, { by = ANA, name = "Ana Example", now = NOW, headers = {}, query = "" } = {}) =>
  answerProductBrief(new Request(ORIGIN + path + query, body && { method: "POST", body: JSON.stringify({ createdAt: CREATED, ...body }),
    headers: { "content-type": "application/json", origin: ORIGIN, ...headers } }), store, ASSET, by, people(by, name), now);
async function view(answer: Promise<Response>): Promise<ProductBriefView> {
  const response = await answer;
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json() as Promise<ProductBriefView>;
}
const saved = async (store: WorkspaceStore, version: number) => {
  const response = await ask(store, undefined, { query: `?version=${version}` });
  expect(response.status).toBe(200);
  return response.json() as Promise<SavedBrief>;
};
const at = (beliefs: Belief[], key: string) => beliefs.find(row => row.key === key);
const documents = (store: WorkspaceStore) => store.read(tx => tx.query<{ key: string; body: string; version: number }>(
  `SELECT document_key AS key, body::text AS body, version FROM noticeos.config_documents WHERE document_key LIKE 'product-brief-%' ORDER BY document_key`));

beforeEach(async () => {
  ({ first, second } = await createTwoWorkspaceStores());
  await seed(first, 1_500);
  await seed(second, 0);
});

describe("one product address in two workspaces", () => {
  it("keeps each workspace's facts, statements, versions and people apart", async () => {
    const mine = await view(ask(first, { expect: 0, statement: { section: "business", text: "People pay for a plan.", models: ["subs"] } }));
    expect(mine.version).toBe(1);
    expect(mine.current.conflicts).toEqual([["business.founder", "business.revenue.ads"]]);
    expect(at(mine.current.beliefs, "business.founder")).toMatchObject({ kind: "instruction", by: "Ana Example", since: NOW.toISOString() });

    const theirs = await view(ask(second));
    expect(theirs).toMatchObject({ version: 0, saved: null, versions: [] });
    expect(theirs.current.conflicts).toEqual([]);
    expect(at(theirs.current.beliefs, "business.revenue.ads")!.statement).toBe("Its sources reported no ad revenue in this period.");
    expect(JSON.stringify(theirs)).not.toMatch(/pay for a plan|Ana Example|USD 30/u);
    expect((await ask(second, undefined, { query: "?version=1" })).status).toBe(404);

    await view(ask(second, { expect: 0, statement: { section: "customers", text: "People planning a move." } }, { by: BO, name: "Bo Example" }));
    const again = await view(ask(first));
    expect(again.version).toBe(1);
    expect(JSON.stringify(again)).not.toMatch(/planning a move|Bo Example/u);
    expect((await documents(first)).map(row => row.key)).toEqual((await documents(second)).map(row => row.key));
  });

  it("saves the hourly check in the workspace it ran for and no other", async () => {
    for (const store of [first, second]) {
      await report(store, "2026-03-20", [{ page: "/checkout", count: 4 }]);
      await view(ask(store, { expect: 0, save: true }));
    }
    await release(first, "2026-03-20T10:00:00Z", "a".repeat(40));
    const later = new Date("2026-03-20T11:00:00.000Z");
    expect(await recordBriefChanges(first, later)).toEqual({ attempted: 1, saved: 1, failed: [] });
    expect(await recordBriefChanges(second, later)).toEqual({ attempted: 1, saved: 0, failed: [] });
    expect((await view(ask(second, undefined, { now: later }))).version).toBe(1);
  });
});

describe("versions", () => {
  it("revisits a conclusion a release can change, in a new version, and leaves the earlier one as it was", async () => {
    await report(first, "2026-03-20", [{ page: "/checkout", count: 4 }]);
    await view(ask(first, { expect: 0, save: true }));
    const before = await documents(first), original = await saved(first, 1);
    await release(first, "2026-03-20T10:00:00Z", "a".repeat(40));
    const later = new Date("2026-03-20T11:00:00.000Z");

    const pending = await view(ask(first, undefined, { now: later }));
    expect(pending.version).toBe(1);
    expect(pending.changes).toEqual([{ key: "journeys.feedback", section: "journeys", change: "recheck", statement: "Customers report the most problems on /checkout." }]);
    await recordBriefChanges(first, later);

    const next = await view(ask(first, undefined, { now: later }));
    expect(next).toMatchObject({ version: 2, changes: [], saved: { cause: "schedule", by: "Hourly check", savedAt: later.toISOString() } });
    expect(next.versions.map(row => row.version)).toEqual([2, 1]);
    expect(at(next.current.beliefs, "journeys.feedback")!.recheck).toEqual([{ code: "release", label: "Release aaaaaaa", at: "2026-03-20T10:00:00.000Z" }]);
    expect(at(next.current.beliefs, "business.revenue.ads")!.recheck).toEqual([]);
    expect(await saved(first, 1)).toEqual(original);
    expect((await documents(first)).find(row => row.key.endsWith("-v1"))).toEqual(before.find(row => row.key.endsWith("-v1")));
    // The next hour finds nothing new to say, so it adds no version.
    expect(await recordBriefChanges(first, new Date("2026-03-20T12:00:00.000Z"))).toEqual({ attempted: 1, saved: 0, failed: [] });
  });

  it("keeps a conclusion whose reports stopped, until a person removes it", async () => {
    await view(ask(first, { expect: 0, save: true }));
    const june = new Date("2026-06-20T09:00:00.000Z");
    const missing = await view(ask(first, undefined, { now: june }));
    expect(at(missing.current.beliefs, "business.revenue.ads")).toMatchObject({ statement: "It earns ad revenue.", since: NOW.toISOString(),
      sources: [{ at: "2026-03-18", detail: "USD 30.00 reported" }] });
    expect(at(missing.current.beliefs, "business.revenue.ads")!.recheck.map(reason => reason.code)).toEqual(["old", "missing"]);
    expect((await ask(first, { expect: 1, remove: "tests.none" }, { now: june })).status).toBe(409);
    const removed = await view(ask(first, { expect: 1, remove: "business.revenue.ads" }, { now: june }));
    expect(removed).toMatchObject({ version: 2, saved: { changes: [{ key: "business.revenue.ads", change: "ended" }] } });
    expect(removed.current.unknown.map(row => row.section)).toContain("business");
    expect(at((await saved(first, 1)).brief.beliefs, "business.revenue.ads")).toBeDefined();
  });

  it("replaces and withdraws a founder's statement without losing the earlier words", async () => {
    await view(ask(first, { expect: 0, statement: { section: "customers", text: "Families." } }));
    const replaced = await view(ask(first, { expect: 1, statement: { section: "customers", text: "  Families who order\n on a phone. " } }));
    expect(at(replaced.current.beliefs, "customers.founder")).toMatchObject({ statement: "Families who order on a phone.", replaced: { statement: "Families." } });
    const withdrawn = await view(ask(first, { expect: 2, withdraw: "customers" }));
    expect(at(withdrawn.current.beliefs, "customers.founder")).toBeUndefined();
    expect(withdrawn.versions.map(row => row.changes.map(change => change.change))).toEqual([["ended"], ["replaced"], expect.arrayContaining(["new"])]);
    expect(at((await saved(first, 1)).brief.beliefs, "customers.founder")!.statement).toBe("Families.");
    expect((await ask(first, { expect: 3, withdraw: "customers" })).status).toBe(409);
  });

  it("lets one of two people who save at once through, and saves nothing twice", async () => {
    const answers = await Promise.all(["Families.", "Offices."].map(text => ask(first, { expect: 0, statement: { section: "customers", text } })));
    expect(answers.map(response => response.status).sort()).toEqual([200, 409]);
    expect((await view(ask(first))).version).toBe(1);
    expect((await ask(first, { expect: 0, save: true })).status).toBe(409);
    // A repeated save with nothing new answers the version there is.
    expect((await view(ask(first, { expect: 1, save: true }))).version).toBe(1);
    expect(await documents(first)).toHaveLength(2);
  });

  it("starts again for a product that was removed and added at the same address", async () => {
    await view(ask(first, { expect: 0, statement: { section: "customers", text: "Families." } }));
    await first.write(tx => tx.execute("UPDATE noticeos.assets SET status = 'retired' WHERE asset_id = $1", [ASSET]));
    expect((await ask(first)).status).toBe(404);
    expect((await ask(first, { expect: 1, save: true })).status).toBe(404);
    expect(await recordBriefChanges(first, NOW)).toEqual({ attempted: 0, saved: 0, failed: [] });
    expect((await ask(second, { expect: 0, createdAt: "2025-01-01T00:00:00.000Z", save: true })).status).toBe(404);
  });
});

it("empties every version when the product's history is erased, and leaves the other workspace's alone", async () => {
  for (const store of [first, second]) {
    await view(ask(store, { expect: 0, statement: { section: "customers", text: "Families." } }));
    await view(ask(store, { expect: 1, withdraw: "customers" }));
  }
  await first.write(async tx => {
    await tx.execute("UPDATE noticeos.assets SET status = 'retired' WHERE asset_id = $1", [ASSET]);
    await tx.execute(`INSERT INTO noticeos.config_documents (workspace_id, document_key, body, version, updated_at, updated_by)
      VALUES ($1, 'integrations', '{"assets":{},"catalog":[]}', 1, now(), 'test')`, [tx.workspaceId]);
  });
  const url = new URL(`${ORIGIN}/api/assets/${ASSET}/erase`);
  const erased = await handleAssetEraseRequest(new Request(url, { method: "POST", body: JSON.stringify({ confirm: ASSET }),
    headers: { "content-type": "application/json", origin: ORIGIN } }), url, first, ASSET);
  expect(erased.status, await erased.clone().text()).toBe(200);
  const left = await documents(first);
  expect(left).toHaveLength(3);
  for (const { body } of left) expect(body).not.toMatch(/Families|ad revenue|USD/u);
  expect((await documents(second)).filter(row => row.body.includes("Families."))).toHaveLength(3);

  // Restored, the product starts its brief again after the versions it had.
  await first.write(tx => tx.execute("UPDATE noticeos.assets SET status = 'live' WHERE asset_id = $1", [ASSET]));
  const restored = await view(ask(first));
  expect(restored).toMatchObject({ version: 2, saved: { by: "Erase history" } });
  expect((await view(ask(first, { expect: 2, save: true }))).version).toBe(3);
});

describe("the boundary", () => {
  it("writes nothing when the page is opened, even when the brief has changed", async () => {
    await view(ask(first, { expect: 0, save: true }));
    await release(first, "2026-03-20T08:00:00Z", "b".repeat(40));
    const readOnly: WorkspaceStore = { ...first, write: async () => { throw new Error("Opening a brief must not write."); } };
    const opened = await view(ask(readOnly));
    expect(opened.version).toBe(1);
    await saved(readOnly, 1);
    expect(await documents(first)).toHaveLength(2);
  });

  it.each([
    ["an unknown section", { expect: 0, statement: { section: "tests", text: "x" } }],
    ["an empty statement", { expect: 0, statement: { section: "customers", text: "  " } }],
    ["a statement that is too long", { expect: 0, statement: { section: "customers", text: "a".repeat(401) } }],
    ["another person's name", { expect: 0, statement: { section: "customers", text: "x", by: BO } }],
    ["a business model outside its section", { expect: 0, statement: { section: "customers", text: "x", models: ["ads"] } }],
    ["no revenue beside a revenue model", { expect: 0, statement: { section: "business", text: "x", models: ["none", "ads"] } }],
    ["two changes at once", { expect: 0, save: true, withdraw: "customers" }],
    ["no version to compare", { save: true }],
  ])("refuses %s", async (_label, body) => {
    expect((await ask(first, body)).status).toBe(422);
    expect(await documents(first)).toEqual([]);
  });

  it("refuses another origin, another verb, another media type and an unknown version", async () => {
    expect((await ask(first, { expect: 0, save: true }, { headers: { origin: "https://other.example.com" } })).status).toBe(403);
    expect((await ask(first, { expect: 0, save: true }, { headers: { "content-type": "text/plain" } })).status).toBe(415);
    expect((await answerProductBrief(new Request(ORIGIN + path, { method: "DELETE" }), first, ASSET, ANA)).status).toBe(405);
    for (const query of ["?version=0", "?version=1&version=2", "?workspace=other"]) expect((await ask(first, undefined, { query })).status).toBe(400);
    expect((await ask(first, undefined, { query: "?version=9" })).status).toBe(404);
  });

  it("answers a failed read with a code and no detail", async () => {
    const failed: WorkspaceStore = { ...first, read: async () => { throw new Error("connection refused at 192.0.2.1"); } };
    const response = await ask(failed);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "brief_unavailable" });
  });

  it("names the product only for its own path", () => {
    expect(briefAsset(path)).toBe(ASSET);
    expect(["/api/assets/a/brief/", "/api/assets/brief", "/api/assets/a/b/brief", "/api/assets/%zz/brief"].map(briefAsset)).toEqual([null, null, null, null]);
  });
});
