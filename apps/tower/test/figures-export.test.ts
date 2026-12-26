// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_CODEBASE_RULE_THRESHOLDS, evaluateCodebaseRules, evaluatePulse, pickComparisonReport } from "@noticeos/contract";
import type { WorkspaceStore } from "@noticeos/postgres";
import type { withWorkspaceEntry, WorkspaceEntryDependencies } from "../../../scripts/workspace-entry.mjs";
import { generateDemoScenario } from "../../../scripts/demo-scenario.mjs";
import { fillDemo } from "../../../scripts/demo-store.mjs";
import { buildAssetDetailPayload, type AssetDetailDeps } from "../worker/asset-detail-payload";
import { handleFiguresExportRequest, textCell } from "../worker/figures-export-route";
import worker, { type TowerEnv } from "../worker/index";
import type { SignalTrend } from "../shared/wall";
import { writeSignalRun } from "./collected-metrics";
import { bookLedger, writeRevenue } from "./money";
import { createTestStore, createTwoWorkspaceStores, recordingStore, type TestStore } from "./postgres-store";
import { addSites } from "./sites";

// Download CSV: the file an owner takes from a product's Settings. Who may ask
// for it is customer-mode-routes.test.ts and scripts/workspace-admission.test.mjs.

// Admission is the real one. Only the two reads behind it are doubles: the one
// workspace this person owns, and each workspace's own store.
const hosted = vi.hoisted(() => ({ owned: "", stores: new Map<string, unknown>(), opened: 0 }));
vi.mock("../../../scripts/workspace-entry.mjs", async (original) => {
  const actual = await original<{ withWorkspaceEntry: typeof withWorkspaceEntry }>();
  const adapters = {
    openIdentity: async () => ({
      admissionMembership: async (_headers: Headers, workspaceId: string) => (workspaceId !== hosted.owned ? null
        : { principalId: "00000000-0000-4000-8000-0000000000aa", sessionId: "00000000-0000-4000-8000-0000000000cc", workspaceId, role: "owner",
          workspaceStatus: "active", expiresAt: new Date(Date.now() + 60_000).toISOString() }),
      close: async () => {},
    }),
    withStore: async (options: { workspace: { workspaceId: string } }, _ctx: unknown, use: (store: unknown) => unknown) => {
      hosted.opened += 1;
      return use(hosted.stores.get(options.workspace.workspaceId));
    },
  } as unknown as WorkspaceEntryDependencies;
  return { ...actual, withWorkspaceEntry: (env: object, request: Request, work: Parameters<typeof withWorkspaceEntry>[2]) =>
    actual.withWorkspaceEntry(env, request, work, adapters) };
});

type Row = Record<"Product" | "Date" | "Type" | "Figure" | "Value" | "Currency" | "Source" | "Time zone" | "Status", string>;

/** A spreadsheet's reading of the file: quotes, doubled quotes, CRLF. */
function parse(text: string): Row[] {
  const lines = text.replace(/^\uFEFF/u, "").split("\r\n").filter(Boolean).map((line) =>
    [...line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/gu)].map((cell) => cell[1]?.replaceAll('""', '"') ?? cell[2]!));
  const [columns, ...rows] = lines;
  expect(columns).toEqual(["Product", "Date", "Type", "Figure", "Value", "Currency", "Source", "Time zone", "Status"]);
  expect(rows.every((row) => row.length === columns!.length)).toBe(true);
  return rows.map((row) => Object.fromEntries(columns!.map((name, i) => [name, row[i]!])) as Row);
}

const ask = (store: WorkspaceStore, asset: string, now: Date, osTimeZone = "UTC", init: RequestInit = {}) => {
  const url = new URL(`https://tower.example.com/api/assets/${asset}/figures`);
  return handleFiguresExportRequest(new Request(url, init), url, store, asset, { now,
    config: async () => ({ osTimeZone, recurringCosts: [{ id: "servers", label: "App servers", asset, family: "infra", amountUsdPerMonth: 5, from: "2026-08" }] }) });
};
async function exported(store: WorkspaceStore, asset: string, now: Date, osTimeZone = "UTC") {
  const response = await ask(store, asset, now, osTimeZone);
  expect(response.status).toBe(200);
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await response.arrayBuffer());
  return { response, text, rows: parse(text) };
}
const cents = (value: string) => Math.round(Number(value) * 100);
const total = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0);

describe("the demo's figures", () => {
  const INPUT = { seed: "portfolio-v1", cutoff: "2026-10-16T12:00:00.000Z", release: "1".repeat(40) };
  const NOW = new Date(INPUT.cutoff);
  const scenario = generateDemoScenario(INPUT);
  let fixture: TestStore;
  beforeAll(async () => {
    fixture = await createTestStore({ scope: "suite" });
    await fixture.call.write((tx) => fillDemo(tx, scenario, { evaluatePulse,
      codebaseRules: { evaluateCodebaseRules, pickComparisonReport, DEFAULT_CODEBASE_RULE_THRESHOLDS },
      developmentProfile: { setting: "noticeos.profile", value: "development" } }));
  }, 30_000);
  afterAll(async () => { await fixture?.close(); });

  it.each(["UTC", "Pacific/Auckland"])("add up to what the product's own page shows, in %s", async (osTimeZone) => {
    const deps: AssetDetailDeps = { now: NOW, osTimeZone, flagDefaults: {}, monthlyCaps: { dataUsd: 25 }, operatorRateUsdPerMin: 2,
      integrations: { catalog: [], assets: {} }, counters: { assets: {} }, pullConfig: [], serpPanel: { assets: {} },
      signalPanels: { assets: {} }, valueEvents: { assets: {} }, ga4EventParams: { assets: {} } };
    const compared = { traffic: 0, search: 0, revenue: 0, months: 0 };
    for (const asset of scenario.assets) {
      const page = (await buildAssetDetailPayload(fixture.call, asset.id, deps))!;
      const { rows } = await exported(fixture.call, asset.id, NOW, osTimeZone);
      expect(new Set(rows.map((row) => row.Product)).size).toBeLessThanOrEqual(1);

      const { performance } = page;
      for (const [type, figure, source, trend] of [
        ["Traffic", "Active users", "Google Analytics 4", performance.activeUsers],
        ["Traffic", "Sessions", "Google Analytics 4", performance.sessions],
        ["Traffic", "Page views", "Google Analytics 4", performance.pageViews],
        ["Traffic", "Events", "Google Analytics 4", performance.events],
        ["Search", "Clicks", "Google Search Console", performance.webSearchClicks.google],
        ["Search", "Impressions", "Google Search Console", performance.webSearchImpressions.google],
        ["Search", "Clicks", "Bing Webmaster Tools", performance.webSearchClicks.bing],
        ["Search", "Impressions", "Bing Webmaster Tools", performance.webSearchImpressions.bing],
      ] as const satisfies readonly (readonly [string, string, string, SignalTrend])[]) {
        const shown = trend.series;
        const from = shown[0]?.t ?? "9999";
        const file = rows.filter((row) => row.Type === type && row.Figure === figure && row.Source === source && row.Date >= from && row.Value !== "");
        expect(file.map((row) => [row.Date, Number(row.Value)]), `${asset.id} ${figure}`).toEqual(shown.map((point) => [point.t, point.v]));
        expect(total(file.map((row) => Number(row.Value)))).toBe(total(shown.map((point) => point.v)));
        compared[type === "Traffic" ? "traffic" : "search"] += shown.length;
      }

      const daily = page.dailyRevenue!;
      const revenue = rows.filter((row) => row.Type === "Daily revenue" && row.Date >= daily.from && row.Value !== "");
      expect(total(revenue.map((row) => cents(row.Value))), asset.id).toBe(total(daily.days.map((day) => day.amountMinor)));
      compared.revenue += revenue.length;

      for (const { period, booked, forecast } of page.ledger.periods) {
        const month = rows.filter((row) => row.Date === `${period}-01`);
        const sum = (type: string, status: string) => total(month.filter((row) => row.Type === type && row.Status === status).map((row) => cents(row.Value)));
        for (const [status, { figure }] of [["Booked", booked], ["Forecast", forecast]] as const) {
          expect([sum("Monthly revenue", status), sum("Monthly cost", status)], `${asset.id} ${period} ${status}`)
            .toEqual([Math.round((figure.revenue ?? 0) * 100), Math.round((figure.cost ?? 0) * 100)]);
          compared.months += 1;
        }
      }
      expect(new Set(rows.filter((row) => row.Type.startsWith("Monthly")).map((row) => row.Date.slice(0, 7))))
        .toEqual(new Set(page.ledger.periods.map((month) => month.period)));
    }
    // Every kind of figure was there to compare.
    for (const [kind, days] of Object.entries(compared)) expect(days, kind).toBeGreaterThan(100);
  }, 60_000);

  it("start at the first day kept, and leave a day the source missed empty", async () => {
    const missed = scenario.daily.find((day) => day.reportMissing)!;
    const { rows } = await exported(fixture.call, missed.asset, NOW, scenario.manifest.providerTimeZone);
    const sessions = rows.filter((row) => row.Figure === "Sessions");
    expect(sessions[0]!.Date).toBe(scenario.daily.filter((day) => day.asset === missed.asset)[0]!.date);
    expect(sessions.find((row) => row.Date === missed.date)).toMatchObject({ Value: "", Status: "No record" });
  });
});

describe("one product's file", () => {
  const NOW = new Date("2026-10-10T12:00:00Z");
  const site = (id: string, displayName = id) => ({ id, displayName, status: "live" });

  it("keeps each currency, a measured zero, a corrected refund and an empty day as they are", async () => {
    const ctx = await createTestStore();
    await addSites(ctx, [site("shop.example")]);
    await writeRevenue(ctx.call, [
      { asset: "shop.example", source: "mediavine", date: "2026-10-01", amountMinor: 1234 },
      { asset: "shop.example", source: "mediavine", date: "2026-10-02", amountMinor: 0 },
      { asset: "shop.example", source: "mediavine", date: "2026-10-04", amountMinor: -5 },
      { asset: "shop.example", source: "mediavine", date: "2026-10-04", amountMinor: -7 },
      { asset: "shop.example", source: "adsense", date: "2026-10-01", amountMinor: 1234, currency: "JPY" },
      { asset: "shop.example", source: "tempo-mpp", date: "2026-10-01", amountMinor: 1234, currency: "KWD", item: "sale-1" },
    ]);
    await bookLedger(ctx.call, [
      { kind: "cost", asset: "shop.example", period: "2026-08", family: "infra", amount_minor: 500, source: "recurring:servers", booking_state: "reconciled" },
      { kind: "cost", asset: "shop.example", period: "2026-08", family: "api", amount_minor: 70, source: "metered:dataforseo", booking_state: "reconciled" },
      { kind: "cost", asset: "shop.example", period: "2026-09", family: "infra", amount_minor: 1999, currency: "EUR", source: "Example Hosting", booking_state: "reconciled" },
      { kind: "cost", asset: "shop.example", period: "2026-10", family: "infra", amount_minor: 2099, currency: "EUR", source: null, booking_state: "estimated" },
    ]);
    const { rows, response } = await exported(ctx.call, "shop.example", NOW);
    const cells = (type: string, source: string) => rows.filter((row) => row.Type === type && row.Source === source)
      .map((row) => [row.Date, row.Value, row.Currency, row.Status]);
    expect(cells("Daily revenue", "Mediavine ad revenue")).toEqual([
      ["2026-10-01", "12.34", "USD", "Recorded"], ["2026-10-02", "0.00", "USD", "Recorded"],
      ["2026-10-03", "", "USD", "No record"], ["2026-10-04", "-0.07", "USD", "Recorded"]]);
    expect(cells("Daily revenue", "Google AdSense")).toEqual([["2026-10-01", "1234", "JPY", "Recorded"]]);
    expect(cells("Daily revenue", "Tempo MPP sales")).toEqual([["2026-10-01", "1.234", "KWD", "Recorded"]]);
    expect(cells("Monthly cost", "App servers")).toEqual([["2026-08-01", "5.00", "USD", "Booked"]]);
    expect(cells("Monthly cost", "DataForSEO")).toEqual([["2026-08-01", "0.70", "USD", "Booked"]]);
    expect(cells("Monthly cost", "Example Hosting")).toEqual([["2026-09-01", "19.99", "EUR", "Booked"]]);
    expect(cells("Monthly cost", "Not stated")).toEqual([["2026-10-01", "20.99", "EUR", "Forecast"]]);
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="shop.example-figures-2026-10-10.csv"');
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("still has the figures of a source that stopped collecting long ago", async () => {
    const ctx = await createTestStore();
    await addSites(ctx, [site("shop.example")]);
    await writeSignalRun(ctx.call, { id: "last", asset: "shop.example", integration: "gsc", finishedAt: "2026-02-03T05:00:00Z", windowStart: "2026-02-01", windowEnd: "2026-02-02" },
      [{ date: "2026-02-01", metric: "clicks", value: 0 }, { date: "2026-02-02", metric: "clicks", value: 8 }, { date: "2026-02-02", metric: "ctr", value: 0.0345 }]);
    const { rows } = await exported(ctx.call, "shop.example", NOW);
    expect(rows.map((row) => [row.Date, row.Figure, row.Value])).toEqual([
      ["2026-02-01", "Clicks", "0"], ["2026-02-02", "Clicks", "8"], ["2026-02-02", "Click rate (%)", "3.45"]]);
  });

  it("holds no other product, no other workspace and nothing that opens an account", async () => {
    const { first, second } = await createTwoWorkspaceStores();
    for (const [store, amount] of [[first, 111], [second, 99999]] as const) {
      await addSites({ call: store } as TestStore, [site("shop.example", store === first ? "Shop" : "Elsewhere"), site("other.example", "Other")]);
      await writeRevenue(store, [
        { asset: "shop.example", source: "mediavine", date: "2026-10-01", amountMinor: amount, account: "account-private", run: "run-private" },
        { asset: "other.example", source: "mediavine", date: "2026-10-01", amountMinor: 88888 },
      ]);
      await writeSignalRun(store, { id: "ga4", asset: "shop.example", integration: "ga4", finishedAt: "2026-10-02T05:00:00Z", windowEnd: "2026-10-01",
        credentialRef: "credential-private", propertyRef: "property-private" }, [{ date: "2026-10-01", metric: "sessions", value: amount }]);
      await bookLedger(store, [{ kind: "cost", asset: "shop.example", period: "2026-09", family: "api", amount_minor: amount, source: "Example API",
        ref: "ref-private", note: "note-private person@example.com", external_id: "external-private", booking_state: "reconciled" }]);
    }
    const { rows, text } = await exported(first, "shop.example", NOW);
    expect(rows.map((row) => [row.Product, row.Type, row.Value])).toEqual([
      ["Shop", "Traffic", "111"], ["Shop", "Daily revenue", "1.11"], ["Shop", "Monthly revenue", "1.11"], ["Shop", "Monthly cost", "1.11"]]);
    expect(text).not.toMatch(/private|@example|Elsewhere|Other|999|888/u);
    await addSites({ call: second } as TestStore, [site("theirs.example")]);
    expect((await ask(first, "theirs.example", NOW)).status).toBe(404);
  });

  it("writes text that starts like a formula as text, and leaves a negative amount a number", async () => {
    const ctx = await createTestStore();
    await addSites(ctx, [site("shop.example", '=HYPERLINK("https://example.com","Open")')]);
    await bookLedger(ctx.call, [
      { kind: "cost", asset: "shop.example", period: "2026-09", family: "api", amount_minor: -250, source: "@SUM(A1); =1+1", booking_state: "reconciled" }]);
    const { rows } = await exported(ctx.call, "shop.example", NOW);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ Product: `'=HYPERLINK("https://example.com","Open")`, Source: "'@SUM(A1); '=1+1", Value: "-2.50" });
  });

  it.each([["=1+1", "'=1+1"], ["+1", "'+1"], ["-1", "'-1"], ["@A1", "'@A1"], ["\t=1", "'=1"], ["\r\n=1", "'=1"], ["＝1", "'＝1"],
    ["a|=1", "a|'=1"], ["a,-1", `"a,'-1"`], ["Meadow Board", "Meadow Board"], ["wi-fi = fun", "wi-fi = fun"], ['a "b"', '"a ""b"""']])(
    "writes %j as %j", (value, cell) => { expect(textCell(value)).toBe(cell); });

  it("reads no figure for an unknown product, another verb or another origin, and never explains a failure", async () => {
    const ctx = await createTestStore();
    const sql: string[] = [];
    const store = recordingStore(ctx.call, sql);
    expect((await ask(store, "shop.example", NOW, "UTC", { method: "POST" })).status).toBe(405);
    expect((await ask(store, "shop.example", NOW, "UTC", { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect(sql).toEqual([]);
    expect((await ask(store, "shop.example", NOW)).status).toBe(404);
    expect(sql).toHaveLength(1);
    const broken = { ...ctx.call, read: async () => { throw new Error("connection refused at 192.0.2.1"); } } as unknown as WorkspaceStore;
    const failed = await ask(broken, "shop.example", NOW);
    expect([failed.status, await failed.json()]).toEqual([500, { error: "figures_export_failed" }]);
  });
});

describe("a hosted owner's request", () => {
  // What a build writes into the Worker. The saved settings below win over it.
  const BUILT_IN = { __MONTHLY_CAPS__: { dataUsd: 0 }, __FLAG_DEFAULTS__: {}, __OPERATOR_RATE__: 1, __FINDING_FLOOR__: 25, __OS_TIME_ZONE__: "UTC", __NO_NIGHTLY_REPORT__: null,
    __SCHEDULES__: null, __PULL_CONFIG__: [], __INTEGRATIONS__: { catalog: [], assets: {} }, __COUNTERS__: { assets: {} }, __DASHBOARD__: {}, __SERP_PANEL__: { assets: {} },
    __SIGNAL_PANELS__: { assets: {} }, __VALUE_EVENTS__: { assets: {} }, __GA4_EVENT_PARAMS__: { assets: {} }, __DOMAIN_COSTS__: [], __RECURRING_COSTS__: [],
    __ENTITIES__: [], __TASK_PROJECTS__: { spokes: [] } };
  beforeAll(() => { for (const [name, value] of Object.entries(BUILT_IN)) vi.stubGlobal(name, value); });
  afterAll(() => { vi.unstubAllGlobals(); });
  const COSTS = { costs: [{ id: "api", label: "Example API", asset: "shop.example", family: "api", amountUsdPerMonth: 1, from: "2026-09" }] };
  /** The settings read as the ingest answers it: only the recurring costs were ever saved. */
  const saved = async (files: string[]): Promise<unknown> => files.map((file) => (file === "config/recurring-costs.json"
    ? { file, body: COSTS, source: "store", version: 1, updatedAt: "2026-09-01T00:00:00Z", updatedBy: "settings" }
    : { file, body: null, source: "file", version: null, updatedAt: null, updatedBy: null }));
  async function open({ workspace = hosted.owned, getConfigDocuments = saved, ...bindings }:
    Partial<TowerEnv> & { workspace?: string; getConfigDocuments?: typeof saved } = {}) {
    const database = "postgres://reader:secret@database.example.com:5432/notice";
    const origin = bindings.NOTICEOS_WORKSPACE_ORIGIN ?? "https://tower.example.com";
    const env = { NOTICEOS_WORKSPACE_PROFILE: "hosted", NOTICEOS_WORKSPACE_ORIGIN: origin, NOTICEOS_WORKSPACE_DATABASE_URL: database,
      NOTICEOS_IDENTITY_DATABASE_URL: database, NOTICEOS_IDENTITY_SESSION_SECRET: "x".repeat(32), INGEST: { getConfigDocuments }, ...bindings };
    hosted.opened = 0;
    const response = await worker.fetch(new Request(`${origin}/api/assets/shop.example/figures`, { headers: { cookie: "session=example",
      "sec-fetch-site": "same-origin", "sec-fetch-mode": "same-origin", "sec-fetch-dest": "empty", "x-noticeos-workspace-id": workspace, "x-noticeos-local-peer-proof": "a".repeat(43),
      "x-noticeos-session-id": "00000000-0000-4000-8000-0000000000cc" } }), env as unknown as TowerEnv, { waitUntil: () => undefined });
    return { status: response.status, text: await response.text(), opened: hosted.opened };
  }

  it("gets their own workspace's file, and none when the check, the settings or a backup preview says no", async () => {
    const { first, second } = await createTwoWorkspaceStores();
    const ids: string[] = [];
    for (const [store, amount] of [[first, 111], [second, 99999]] as const) {
      await addSites({ call: store } as TestStore, [{ id: "shop.example", displayName: "Shop", status: "live" }]);
      await bookLedger(store, [{ kind: "cost", asset: "shop.example", period: "2026-09", family: "api", amount_minor: amount, source: "recurring:api", booking_state: "reconciled" }]);
      const id = await store.read(async (tx) => tx.workspaceId);
      ids.push(id);
      hosted.stores.set(id, store);
    }
    hosted.owned = ids[0]!;
    const own = await open();
    expect(own.status).toBe(200);
    expect(parse(own.text).map((row) => [row.Product, row.Source, row.Value])).toEqual([["Shop", "Example API", "1.11"]]);

    const refused = { status: 403, text: JSON.stringify({ error: "workspace_entry_unavailable" }) };
    expect(await open({ workspace: ids[1]! })).toEqual({ ...refused, opened: 0 });
    const local = { NOTICEOS_IDENTITY_EDGE: "local-loopback", NOTICEOS_LOCAL_PEER_PROOF: "a".repeat(43), NOTICEOS_WORKSPACE_ORIGIN: "http://127.0.0.1:16500" } as const;
    expect((await open(local)).status).toBe(200);
    expect(await open({ ...local, NOTICEOS_CUSTOMER_SHADOW: true })).toEqual({ ...refused, opened: 0 });
    // Never a file in the built-in time zone because the saved one was withheld.
    expect(await open({ getConfigDocuments: async () => { throw new Error("refused"); } })).toMatchObject(refused);
  });
});
