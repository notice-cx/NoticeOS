// @vitest-environment node
import { loadMeteredDataSpend } from "@noticeos/contract";
import type { WorkspaceStore } from "@noticeos/postgres";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RecurringCost } from "../shared/financials";
import type { NoticeRunPayload, NoticeValuePayload } from "../shared/notice-value";
import type { TowerConfig } from "../worker/config-source";
import { handleNoticeValueRequest, readNoticeRun, readNoticeValue } from "../worker/notice-value";
import { handleStoredRead } from "../worker/stored-read-route";
import { storeChange, storeWatchWindow, type StoredWindow } from "./change-rows";
import { bookLedger, type LedgerRow } from "./money";
import { createTestStore, createTwoWorkspaceStores, type TestStore } from "./postgres-store";
import { addSites } from "./sites";

const PRODUCT = "example.com";
const OTHER = "shop.example.com";
const SYSTEM = "notice.example.com";
const NOW = new Date("2026-12-10T12:00:00.000Z");
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const WORKFLOW = uuid(900);
const SHARED_WORKFLOW = uuid(901);

const settings = (recurringCosts: RecurringCost[] = []) =>
  ({ recurringCosts, beads: { spokes: [{ asset: PRODUCT, prefix: "ex", database: "ex" }] } }) as unknown as TowerConfig;

const cost = (more: Partial<LedgerRow>): LedgerRow =>
  ({ kind: "cost", asset: PRODUCT, period: "2026-11", family: "api", amount_minor: 100, booking_state: "estimated", ...more });

async function addWorkflow(store: WorkspaceStore, id: string, products: string[], name = "Weekly review") {
  await store.write((tx) => tx.execute(`INSERT INTO noticeos.analysis_workflows
    (workspace_id, workflow_id, create_key, name, template, asset_ids, trigger_config, created_by)
    VALUES ($1::uuid, $2::uuid, $3, $4, 'weekly-search-review', $5::text[], '{"kind":"manual"}', $2::uuid)`, [tx.workspaceId, id, `key-${id}`, name, products]));
}

async function addRun(store: WorkspaceStore, n: number, at: string, outcome: string | null, { workflow = WORKFLOW, retryOf = null as number | null } = {}) {
  await store.write((tx) => tx.execute(`INSERT INTO noticeos.analysis_workflow_runs
    (workspace_id, workflow_id, run_id, request_key, source, retry_of, input, created_by, created_at, result, completed_by, completed_at)
    VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::uuid, '{}', $2::uuid, $7::timestamptz, $8::jsonb,
            CASE WHEN $8::jsonb IS NULL THEN NULL ELSE $2::uuid END, CASE WHEN $8::jsonb IS NULL THEN NULL ELSE $7::timestamptz END)`,
  [tx.workspaceId, workflow, uuid(n), `manual:run-${n}`, retryOf === null ? "manual" : "retry", retryOf === null ? null : uuid(retryOf), at,
    outcome === null ? null : JSON.stringify({ outcome })]));
}

/** `cost` null: the provider has not confirmed a price. */
async function addRequest(store: WorkspaceStore, n: number, at: string, key: string, usd: number | null, answered = false, asset = PRODUCT) {
  await store.write((tx) => tx.execute(`INSERT INTO noticeos.dataforseo_request_charges
    (workspace_id, asset_id, attempt_id, request_key, reserved_at, reserve_usd, provider_cost_usd, provider_completed)
    VALUES ($1::uuid, $2, $3::uuid, $4, $5::timestamptz, 0.05, $6, $7)`,
  [tx.workspaceId, asset, uuid(n), key.repeat(64), at, usd, answered]));
}

/** A failed report run: it stored nothing, so it needs no archived object. */
async function addReport(store: WorkspaceStore, id: string, at: string, usd: number | null, accounted = 0) {
  await store.write((tx) => tx.execute(`INSERT INTO noticeos.archive_runs
    (workspace_id, run_id, asset_id, integration, report, credential_ref, property_ref, report_date, requested_at, finished_at, status, data_state,
     schema_version, provider_rows, request_count, provider_truncated, error_code, error_message, cost_usd, cost_state, dataforseo_cost_accounted_usd)
    VALUES ($1::uuid, $2, $3, 'dataforseo', 'ranked-keywords', 'shared', $3, $4::timestamptz::date, $4::timestamptz, $4::timestamptz + interval '1 hour',
            'error', 'provider-snapshot', 1, 0, 1, false, 'invented', 'Invented failure.', $5, CASE WHEN $5::numeric IS NULL THEN 'unknown' ELSE 'reported' END, $6)`,
  [tx.workspaceId, id, PRODUCT, at, usd, accounted]));
}

async function addResearch(store: WorkspaceStore, asset: string | null, at: string, usd: number, actor = "analyst") {
  await store.write((tx) => tx.execute(`INSERT INTO noticeos.research_log
    (workspace_id, asset_id, provider, endpoint, params_sha256, question, cost_usd, cost_state, actor, bought_at)
    VALUES ($1::uuid, $2, 'dataforseo', '/v3/example', repeat('a', 64), 'An invented question', $3, 'reported', $4, $5::timestamptz)`,
  [tx.workspaceId, asset, usd, actor, at]));
}

const window = (id: string, more: Partial<StoredWindow>): StoredWindow => ({ id, asset: PRODUCT, ref: `ex-${id}`, registeredAt: "2026-10-20T00:00:00.000Z",
  baselineStart: "2026-10-01", baselineEnd: "2026-10-19", offsets: [28], ...more });
const closed = (outcome: string, at = "2026-11-18T03:30:00.000Z") => ({ outcome, at });

let ctx: TestStore;
afterEach(() => { vi.useRealTimers(); });
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  ctx = await createTestStore();
  await addSites(ctx, [
    { id: SYSTEM, displayName: "Stored system name", status: "live", isOs: 1 },
    { id: PRODUCT, displayName: "Example", status: "live" },
    { id: OTHER, displayName: "Shop", status: "live" },
  ]);
});

const read = (period = "2026-11", config = settings(), now = NOW) => readNoticeValue(ctx.call, period, config, now);
const usd = (billed: number | null, pending: number | null = null) =>
  [{ currency: "USD", billed: billed === null ? null : billed * 1_000_000, pending: pending === null ? null : pending * 1_000_000 }];
const product = (payload: NoticeValuePayload, id: string) => payload.products.find((row) => row.product === id)!;

describe("charges", () => {
  it("counts provider requests once, each at its own price, and agrees with the spending limit's own sum", async () => {
    await addRequest(ctx.call, 1, "2026-11-03T10:00:00Z", "a", 0.01);
    await addRequest(ctx.call, 2, "2026-11-03T10:01:00Z", "a", 0.02, true);
    await addRequest(ctx.call, 3, "2026-11-04T10:00:00Z", "b", 0.03, true, OTHER);
    await addRequest(ctx.call, 4, "2026-12-01T00:00:00Z", "c", 9, true);
    // The report's cost already holds both requests; the older part has none.
    await addReport(ctx.call, "covered", "2026-11-03T09:59:00Z", 0.03, 0.03);
    await addReport(ctx.call, "older", "2026-11-02T09:00:00Z", 0.4);
    await addResearch(ctx.call, null, "2026-11-05T09:00:00Z", 0.5);
    await addResearch(ctx.call, PRODUCT, "2026-11-05T09:00:00Z", 7, "collector");
    // Made by the monthly import from the report runs above.
    await bookLedger(ctx.call, [cost({ source: "metered:dataforseo", amount_minor: 43 })]);

    const payload = await read();
    expect(product(payload, PRODUCT)).toMatchObject({ cost: { amounts: usd(0.43), unavailable: 0 },
      searches: { done: 1, failed: 1, recovered: 1, unconfirmed: 0, failedCost: { amounts: usd(0.01) } } });
    expect(product(payload, OTHER).cost.amounts).toEqual(usd(0.03));
    expect(payload.unassigned.cost.amounts).toEqual(usd(0.5));
    // An estimate counts where no request or report of that product is left.
    await bookLedger(ctx.call, [cost({ asset: OTHER, source: "metered:dataforseo", amount_minor: 3 }), cost({ asset: OTHER, period: "2026-10", source: "metered:dataforseo", amount_minor: 60 })]);
    expect(product(await read(), OTHER).cost.amounts).toEqual(usd(0.03));
    expect((await read("2026-10")).total.cost.amounts).toEqual(usd(null, 0.6));
    const limit = await loadMeteredDataSpend(ctx.call, "2026-11-15T00:00:00.000Z");
    expect(payload.total.cost.amounts[0]!.billed).toBe(Math.round(limit.spentUsd * 1_000_000));
  });

  it("keeps an unconfirmed request pending once, and a report without a price unknown", async () => {
    await addRequest(ctx.call, 1, "2026-11-03T10:30:00Z", "a", null);
    await addReport(ctx.call, "same", "2026-11-03T10:00:00Z", null);
    expect((await read()).total).toMatchObject({ cost: { amounts: usd(null, 0.05), unavailable: 0 }, searches: { unconfirmed: 1, failed: 0 } });
    await addReport(ctx.call, "other", "2026-11-09T10:00:00Z", null);
    expect((await read()).total.cost).toEqual({ amounts: usd(null, 0.05), unavailable: 1 });
  });

  it("lets a confirmed bill stand for the month's requests, for its own product alone", async () => {
    await addRequest(ctx.call, 1, "2026-11-03T10:00:00Z", "a", 0.01);
    await addRequest(ctx.call, 2, "2026-11-03T10:00:00Z", "b", 0.02, true, OTHER);
    await bookLedger(ctx.call, [cost({ source: "metered:dataforseo", amount_minor: 300, booking_state: "reconciled" })]);
    const payload = await read();
    expect(product(payload, PRODUCT)).toMatchObject({ cost: { amounts: usd(3) }, searches: { failed: 1, failedCost: { amounts: usd(0.01) } } });
    expect(product(payload, OTHER).cost.amounts).toEqual(usd(0.02));
  });

  it("counts a corrected ledger entry once and leaves a product's own hosting out", async () => {
    await bookLedger(ctx.call, [
      cost({ id: 1, family: "inference", source: "inference:example", amount_minor: 900 }),
      cost({ supersedes_id: 1, family: "inference", source: "inference:example", amount_minor: 850, booking_state: "reconciled" }),
      cost({ family: "infra", source: "recurring:hosting", amount_minor: 5000 }),
      cost({ asset: SYSTEM, family: "infra", source: "recurring:server", amount_minor: 1200, booking_state: "reconciled" }),
    ]);
    const payload = await read();
    expect(product(payload, PRODUCT).cost.amounts).toEqual(usd(8.5));
    expect(payload.unassigned).toMatchObject({ cost: { amounts: usd(12) }, sources: [{ source: "recurring:server" }] });
    expect(payload.products.map((row) => row.displayName)).toEqual(["Example", "Shop"]);
  });

  it("expects a declared subscription until it is booked, only in the months it runs", async () => {
    const plan: RecurringCost = { id: "plan", label: "Plan", asset: SYSTEM, family: "inference", amountUsdPerMonth: 20, from: "2026-11" };
    expect((await read("2026-11", settings([plan]))).unassigned.cost.amounts).toEqual(usd(null, 20));
    expect((await read("2026-10", settings([plan]))).total.cost).toEqual({ amounts: [], unavailable: 0 });
    expect((await read("2027-01", settings([plan]))).total.cost.amounts).toEqual([]);
    await bookLedger(ctx.call, [cost({ asset: SYSTEM, family: "inference", source: "recurring:plan", amount_minor: 2000 })]);
    expect((await read("2026-11", settings([plan]))).total.cost.amounts).toEqual(usd(null, 20));
  });
});

describe("workflow runs", () => {
  beforeEach(async () => {
    await addWorkflow(ctx.call, WORKFLOW, [PRODUCT]);
    await addWorkflow(ctx.call, SHARED_WORKFLOW, [PRODUCT, OTHER], "Both products");
  });

  it("shows a failed run and the retry that recovered it, each with the cost that names it", async () => {
    await addRun(ctx.call, 1, "2026-10-31T23:00:00Z", "failed");
    await addRun(ctx.call, 2, "2026-11-02T09:00:00Z", "failed", { retryOf: 1 });
    await addRun(ctx.call, 3, "2026-11-03T09:00:00Z", "findings", { retryOf: 2 });
    await addRun(ctx.call, 4, "2026-11-04T09:00:00Z", null);
    await bookLedger(ctx.call, [
      cost({ family: "inference", source: "inference:example", ref: uuid(2), amount_minor: 150, booking_state: "reconciled" }),
      cost({ family: "inference", source: "inference:second", ref: uuid(3), amount_minor: 40 }),
    ]);
    const payload = await read();
    expect(payload.runs.map(({ id, state, retry, recovered, basis, cost: own }) => [id, state, retry, recovered, basis, own.amounts])).toEqual([
      [uuid(4), "running", false, false, "waiting", []],
      [uuid(3), "done", true, true, "recorded", usd(null, 0.4)],
      [uuid(2), "failed", true, false, "recorded", usd(1.5)],
    ]);
    expect(product(payload, PRODUCT)).toMatchObject({ cost: { amounts: usd(1.5, 0.4), unavailable: 0 },
      runs: { done: 1, failed: 1, running: 1, recovered: 1, failedCost: { amounts: usd(1.5) } } });
  });

  it("does not guess a run's cost: unknown without any model usage, unsplit with some", async () => {
    await addRun(ctx.call, 1, "2026-11-02T09:00:00Z", "no-action");
    await addRun(ctx.call, 2, "2026-11-02T10:00:00Z", "findings", { workflow: SHARED_WORKFLOW });
    const before = await read();
    expect(before.runs.map(({ product: of, basis }) => [of, basis])).toEqual([[null, "missing"], [PRODUCT, "missing"]]);
    expect(before.total.cost).toEqual({ amounts: [], unavailable: 2 });
    expect(before.unassigned.cost.unavailable).toBe(1);

    // One product's own usage says nothing about a run that read two products.
    await bookLedger(ctx.call, [cost({ family: "inference", source: "inference:example", amount_minor: 4200 })]);
    const after = await read();
    expect(after.runs.map(({ basis }) => basis)).toEqual(["missing", "not-split"]);
    expect(after.total.cost).toEqual({ amounts: usd(null, 42), unavailable: 1 });
    expect(await readNoticeRun(ctx.call, uuid(1), settings(), NOW)).toMatchObject({ period: "2026-11",
      run: { id: uuid(1), basis: "not-split", cost: { amounts: [], unavailable: 1 } }, modelUsage: { amounts: usd(null, 42) } } satisfies DeepPartial<NoticeRunPayload>);
    expect(await readNoticeRun(ctx.call, uuid(77), settings(), NOW)).toBeNull();
  });
});

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

describe("results", () => {
  const goal = JSON.stringify({ ship: { direction: "up", min_delta_pct: 10 }, kill: { direction: "down", min_delta_pct: 10 } });
  const finalReading = (id: string, pct: number) => ctx.call.write((tx) => tx.execute(
    `INSERT INTO noticeos.watch_window_readings (workspace_id, window_id, offset_days, check_date, checked_at, final, delta_pct, pre_change_days)
     VALUES ($1::uuid, $2, 28, '2026-11-17', '2026-11-18T03:30:00Z', true, $3, 0)`, [tx.workspaceId, id, pct]));

  it("names each kind of result, and shows a month's spending when there is none", async () => {
    await storeWatchWindow(ctx.call, window("gain", { closed: closed("ship_confirmed"), thresholds: goal }));
    await storeWatchWindow(ctx.call, window("miss", { closed: closed("inconclusive"), thresholds: goal }));
    await storeWatchWindow(ctx.call, window("unclear", { closed: closed("inconclusive") }));
    await storeWatchWindow(ctx.call, window("loss", { closed: closed("kill_confirmed"), asset: OTHER }));
    await storeWatchWindow(ctx.call, window("thin", { closed: closed("unmeasurable") }));
    await storeWatchWindow(ctx.call, window("open", {}));
    await finalReading("gain", 14.5);
    await finalReading("miss", 2);
    await bookLedger(ctx.call, [cost({ period: "2026-10", family: "api", booking_state: "reconciled" }), cost({})]);

    const payload = await read();
    expect(payload.total).toMatchObject({ results: { improved: 1, missed: 1, unclear: 1, worse: 1, unmeasured: 1 }, measuring: 1 });
    expect(product(payload, OTHER).results).toMatchObject({ worse: 1, improved: 0 });
    expect(payload.changes.find((row) => row.result === "improved")).toMatchObject({ change: "ex-gain", product: PRODUCT, checks: [{ changePct: 14.5 }] });

    const quiet = await read("2026-10");
    expect(quiet).toMatchObject({ changes: [], total: { cost: { amounts: usd(1) }, results: { improved: 0, worse: 0 }, measuring: 6 } });
  });

  it("joins a release, its task and both checks into one change, and names a release without a check", async () => {
    const number = await storeChange(ctx.call, { asset: PRODUCT, at: "2026-11-01T08:00:00Z", kind: "deploy", ref: "abcdef1", note: "Refs: ex-12" });
    await storeChange(ctx.call, { asset: PRODUCT, at: "2026-11-02T08:00:00Z", kind: "deploy", ref: "ex-20" });
    await storeChange(ctx.call, { asset: PRODUCT, at: "2026-11-03T08:00:00Z", kind: "deploy", ref: "ex-20" });
    await storeChange(ctx.call, { asset: PRODUCT, at: "2026-11-03T08:00:00Z", kind: "config", ref: "ex-30" });
    await storeWatchWindow(ctx.call, window("a", { refKind: "annotation", ref: String(number), registeredAt: "2026-11-01T09:00:00Z", closed: closed("ship_confirmed", "2026-11-20T00:00:00Z") }));
    await storeWatchWindow(ctx.call, window("b", { ref: "ex-12", registeredAt: "2026-11-01T09:00:00Z", metric: "sessions", closed: closed("ship_confirmed", "2026-11-21T00:00:00Z") }));
    // Replaced before anything read it: it was never a result.
    await storeWatchWindow(ctx.call, window("deploy-old", { ref: "ex-40", closed: closed("unmeasurable") }));
    const payload = await read();
    expect(payload.changes).toMatchObject([{ change: "ex-12", result: "improved", checks: [{ id: "a" }, { id: "b" }] }]);
    expect(payload.total).toMatchObject({ results: { improved: 1, unmeasured: 0 }, unchecked: 1 });
  });

  it("counts each closed task once and says which days nobody recorded", async () => {
    const day = (date: string, ids: string[] | null) => ctx.call.write((tx) => tx.execute(`INSERT INTO noticeos.task_daily_counts
      (workspace_id, project, day, captured_at, open, in_progress, blocked, closed_ids) VALUES ($1::uuid, $2, $3::date, now(), 0, 0, 0, $4::jsonb)`,
    [tx.workspaceId, PRODUCT, date, ids === null ? null : JSON.stringify(ids)]));
    await day("2026-12-08", ["ex-1", "ex-2"]);
    await day("2026-12-09", null);
    await day("2026-12-10", ["ex-2", "ex-3"]);
    expect((await read("2026-12")).closedTasks).toEqual([{ product: PRODUCT, closed: 3, unreadDays: 8 }]);
    expect((await read()).closedTasks).toEqual([]);
  });
});

describe("GET /api/financials?view=", () => {
  const get = async (query: string, store = ctx.call, balances?: boolean) => {
    const response = await handleStoredRead(new Request(`https://tower.example/api/financials${query}`),
      { store, config: async () => settings(), compiledTimeZone: "UTC", balances });
    return { status: response!.status, body: await response!.json() as Record<string, unknown> };
  };

  it("answers a viewer with costs, and never with a bank reading or a credit balance", async () => {
    await bookLedger(ctx.call, [cost({ family: "inference", source: "inference:example" })]);
    const viewer = await get("?view=notice&period=2026-11", ctx.call, false);
    expect(viewer).toMatchObject({ status: 200, body: { period: "2026-11", open: false } });
    expect(Object.keys(viewer.body).sort()).toEqual(["changes", "closedTasks", "generatedAt", "open", "period", "products", "runs", "total", "unassigned"]);
    expect((await get("?view=notice&period=2026-11", ctx.call, true)).body.total).toEqual(viewer.body.total);
  });

  it.each([
    ["?view=notice", 400, "invalid_financials_view"],
    ["?view=balances&period=2026-11", 400, "invalid_financials_view"],
    ["?view=notice&period=2026-11&run=x", 400, "invalid_financials_view"],
    ["?view=notice&view=run&period=2026-11", 400, "invalid_financials_view"],
    ["?view=notice&period=2026-13", 400, "period_malformed"],
    ["?view=run&run=not-a-run", 400, "run_malformed"],
    [`?view=run&run=${uuid(5)}`, 404, "run_not_found"],
  ])("refuses %s", async (query, status, error) => {
    expect(await get(query)).toMatchObject({ status, body: { error } });
  });

  it("only reads", async () => {
    const url = "https://tower.example/api/financials?view=notice&period=2026-11";
    const response = await handleNoticeValueRequest(new Request(url, { method: "POST" }), new URL(url), ctx.call, async () => settings(), NOW);
    expect([response.status, response.headers.get("allow")]).toEqual([405, "GET"]);
  });

  it("answers one workspace from its own records alone", async () => {
    const { first, second } = await createTwoWorkspaceStores();
    for (const store of [first, second]) {
      await addSites({ call: store } as TestStore, [{ id: PRODUCT, displayName: "Example", status: "live" }]);
    }
    await addWorkflow(first, WORKFLOW, [PRODUCT]);
    await addRun(first, 1, "2026-11-02T09:00:00Z", "failed");
    await addRequest(first, 1, "2026-11-03T10:00:00Z", "a", 0.01);
    await addReport(first, "older", "2026-11-02T09:00:00Z", 0.4);
    await addResearch(first, null, "2026-11-05T09:00:00Z", 0.5);
    await bookLedger(first, [cost({ booking_state: "reconciled" })]);
    await storeChange(first, { asset: PRODUCT, at: "2026-11-02T08:00:00Z", kind: "deploy", ref: "ex-20" });
    await storeWatchWindow(first, window("gain", { closed: closed("ship_confirmed") }));

    const own = await readNoticeValue(first, "2026-11", settings(), NOW);
    expect(own.total).toMatchObject({ cost: { amounts: usd(1.91), unavailable: 1 }, results: { improved: 1 }, unchecked: 1 });
    const other = await readNoticeValue(second, "2026-11", settings(), NOW);
    expect(other).toMatchObject({ runs: [], changes: [], closedTasks: [],
      total: { cost: { amounts: [], unavailable: 0 }, results: { improved: 0 }, unchecked: 0, measuring: 0, searches: { done: 0, failed: 0 } } });
    expect(await get(`?view=run&run=${uuid(1)}`, first)).toMatchObject({ status: 200 });
    expect(await get(`?view=run&run=${uuid(1)}`, second)).toMatchObject({ status: 404, body: { error: "run_not_found" } });
  });
});
