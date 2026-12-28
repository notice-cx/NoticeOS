// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadMeteredDataBudget } from "@noticeos/contract";
import type { WorkspaceStore } from "@noticeos/postgres";
import { canReserveDataForSeo, reserveDataForSeo, settleDataForSeo } from "../../../workers/ingest/src/dataforseo-budget";
import { handleAssetEraseRequest } from "../worker/asset-erase-route";
import { loadDataForSeoSpend, loadProviderMeter } from "../worker/metered-spend";
import { FEED_RESEARCH_SQL } from "../worker/wall-feed";
import { createTestStore, postgresUnavailable, type TestStore } from "./postgres-store";
import { writeArchiveRun, writeResearch } from "./provider-reports";
import { addSites } from "./sites";

// Erasing a removed product's history deletes the rows its paid data is
// counted from. The month's cap is one amount for the whole workspace, so what
// the product already spent has to stay in it.

const NOW = new Date("2026-09-15T12:00:00.000Z");
const ERASED = "meadow.example";
const KEPT = "northwind.example";
const CAP = 25;

const unavailable = postgresUnavailable();

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"], now: NOW }); });
afterEach(() => { vi.useRealTimers(); });

/** Two products, the first removed: archived, with the saved asset list in
 * force and naming only the second. */
async function removedProduct(): Promise<TestStore> {
  const ctx = await createTestStore();
  await addSites(ctx, [
    { id: ERASED, displayName: "Meadow Board", status: "retired" },
    { id: KEPT, displayName: "Northwind Tools", status: "live" },
  ]);
  await ctx.call.write((tx) => tx.execute(
    `INSERT INTO noticeos.config_documents (workspace_id, document_key, body, version, updated_at, updated_by)
     VALUES ($1::uuid, 'integrations', $2, 1, now(), 'config:seed')`,
    [tx.workspaceId, JSON.stringify({ assets: { [KEPT]: {} }, catalog: [] })],
  ));
  return ctx;
}

async function charge(store: WorkspaceStore, asset: string, key: string, costUsd: number | null, reserveUsd = 0.25): Promise<string> {
  const reserved = await reserveDataForSeo(store, {
    asset, requestKey: key.repeat(64), requestClock: () => Date.now(), reserveUsd, capUsd: 1_000, fenceUnsettled: true,
  });
  if (reserved.kind !== "reserved") throw new Error(reserved.kind);
  if (costUsd !== null) await settleDataForSeo(store, reserved.attemptId, costUsd, true);
  return reserved.attemptId;
}

function report(asset: string, id: string, at: string, costUsd: number) {
  return { id, asset, integration: "dataforseo", report: "ranked-keywords", report_date: at.slice(0, 10), finished_at: at, provider_cost_usd: costUsd };
}

async function erase(store: WorkspaceStore, asset = ERASED): Promise<Response> {
  const url = new URL(`https://tower.local/api/assets/${asset}/erase`);
  return handleAssetEraseRequest(new Request(url, {
    method: "POST", headers: { "content-type": "application/json", origin: url.origin }, body: JSON.stringify({ confirm: asset }),
  }), url, store, asset);
}

const budget = (store: WorkspaceStore) => loadMeteredDataBudget(store, new Date(), CAP);
const canSpend = (store: WorkspaceStore, usd: number) => canReserveDataForSeo(store, Date.now(), usd, CAP);

it.skipIf(unavailable !== null)("keeps what an erased product spent this month in the cap, whichever record held it", async () => {
  const { call } = await removedProduct();
  await writeArchiveRun(call, report(ERASED, "erased-report", "2026-09-02T06:00:00.000Z", 6));
  await writeResearch(call, [{ asset: ERASED, cost_usd: 4, bought_at: "2026-09-03T06:00:00.000Z", question: "meadow board demand" }]);
  await charge(call, ERASED, "a", 5);
  // Earlier months have no bearing on this month's cap.
  await writeArchiveRun(call, report(ERASED, "erased-august", "2026-08-20T06:00:00.000Z", 9));
  expect((await budget(call)).budget).toEqual({ heldUsd: 0, availableUsd: 10 });

  expect((await erase(call)).status).toBe(200);

  const after = await budget(call);
  expect(after).toMatchObject({ spentUsd: 15, unattributedUsd: 15, byAsset: [], budget: { heldUsd: 0, availableUsd: 10 } });
  expect(await canSpend(call, 10)).toBe(true);
  expect(await canSpend(call, 10.01)).toBe(false);
  // The Tower's own readers state the sum the cap check uses.
  expect((await loadDataForSeoSpend(call, new Date())).spentUsd).toBe(15);
  expect(await loadProviderMeter(call, { window: "portfolio-month", countedFrom: "dataforseo" }, new Date(), CAP))
    .toMatchObject({ spentUsd: 15, budget: { availableUsd: 10 } });

  // A second erase finds nothing more to count.
  expect((await erase(call)).status).toBe(200);
  expect((await budget(call)).spentUsd).toBe(15);
  // The next month starts at zero.
  vi.setSystemTime(new Date("2026-10-01T00:00:00.000Z"));
  expect((await budget(call)).budget).toEqual({ heldUsd: 0, availableUsd: CAP });
});

it.skipIf(unavailable !== null)("keeps counting an erased product's unconfirmed purchase and its calls without a price", async () => {
  const { call } = await removedProduct();
  await charge(call, ERASED, "a", 2);
  await charge(call, ERASED, "b", null, 3);
  await writeResearch(call, [
    { asset: ERASED, cost_usd: 0, bought_at: "2026-09-03T06:00:00.000Z" },
    { asset: ERASED, cost_usd: 0, bought_at: "2026-09-04T06:00:00.000Z" },
  ]);
  await charge(call, KEPT, "c", 1);
  const before = await budget(call);
  expect(before).toMatchObject({ unknownPrices: 2, budget: { heldUsd: 3, availableUsd: 19 } });

  expect((await erase(call)).status).toBe(200);

  const after = await budget(call);
  expect(after.budget.availableUsd).toBe(19);
  expect(after).toMatchObject({ unknownPrices: 2, unattributedUsd: 5, byAsset: [{ asset: KEPT, spentUsd: 1, unknownPrices: 0 }] });
  expect(await canSpend(call, 19)).toBe(true);
  expect(await canSpend(call, 19.01)).toBe(false);
});

it.skipIf(unavailable !== null)("keeps the amount and the month, and nothing that names the product or what it looked up", async () => {
  const { call } = await removedProduct();
  await writeResearch(call, [{
    asset: ERASED, cost_usd: 4, bought_at: "2026-09-14T06:07:08.000Z", endpoint: "keywords/meadow", question: "meadow board demand",
    params_sha256: "ab".repeat(32), object_key: "raw/meadow.example/answer.json", actor: "meadow-agent",
  }]);
  await charge(call, ERASED, "c", 1);
  expect((await erase(call)).status).toBe(200);

  const rows = await call.read((tx) => tx.query<{ row: string; cost: string; at: string }>(
    `SELECT (to_jsonb(r) - 'workspace_id')::text AS row, r.cost_usd::text AS cost, to_char(r.bought_at, 'YYYY-MM-DD HH24:MI:SS') AS at FROM noticeos.research_log r`));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ cost: "5.000000", at: "2026-09-01 00:00:00" });
  expect(rows[0]!.row).not.toMatch(/meadow|abab|cccc|14T06/i);
  const left = await call.read((tx) => tx.query<{ n: number }>(
    `SELECT (SELECT count(*) FROM noticeos.archive_runs)::int + (SELECT count(*) FROM noticeos.dataforseo_request_charges)::int AS n`));
  expect(left).toEqual([{ n: 0 }]);
  // The TV's Live feed lists purchases; the kept amount is not one.
  expect(await call.read((tx) => tx.query(FEED_RESEARCH_SQL, ["2026-08-31T00:00:00.000Z", 10]))).toEqual([]);
});

it.skipIf(unavailable !== null)("adds no spend for a product that is not erased or bought nothing this month", async () => {
  const { call } = await removedProduct();
  await writeArchiveRun(call, report(ERASED, "erased-august", "2026-08-20T06:00:00.000Z", 9));
  await charge(call, KEPT, "a", 2);
  expect((await erase(call, KEPT)).status).toBe(409);
  expect(await budget(call)).toMatchObject({ spentUsd: 2, unattributedUsd: 0 });
  expect((await erase(call)).status).toBe(200);
  expect(await budget(call)).toMatchObject({ spentUsd: 2, unattributedUsd: 0 });
  expect(await call.read((tx) => tx.query("SELECT 1 AS row FROM noticeos.research_log"))).toEqual([]);
});

it.skipIf(unavailable !== null)("counts each purchase once when one is confirmed and another reserved while the erase runs", async () => {
  const { call } = await removedProduct();
  const attempt = await charge(call, ERASED, "a", null, 3);
  let release!: () => void, holding!: () => void;
  const released = new Promise<void>((done) => { release = done; });
  const erasing = new Promise<void>((done) => { holding = done; });
  // Stopped after the spend is read and before the rows are deleted.
  const paused: WorkspaceStore = { ...call, write: (work) => call.write((tx) => work({ ...tx, async query(sql, params) {
    if (sql.includes("erase_removed_asset")) {
      holding();
      await released;
    }
    return tx.query(sql, params);
  } })) };
  const running = erase(paused);
  await erasing;
  const settling = settleDataForSeo(call, attempt, 2, true).then(() => "settled", () => "refused");
  const reserving = charge(call, ERASED, "b", null, 1);
  const first = await Promise.race([settling, reserving.then(() => "reserved"), new Promise((done) => setTimeout(done, 150, "both wait"))]);
  release();
  expect(first).toBe("both wait");
  expect((await running).status).toBe(200);
  // The erased purchase keeps its reserved amount; the later one is its own row.
  expect(await settling).toBe("refused");
  await reserving;
  expect((await budget(call)).budget).toEqual({ heldUsd: 1, availableUsd: 21 });
});
