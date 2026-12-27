// @vitest-environment node
import { describe, expect, it } from "vitest";
import { TEMPO_MPP_TESTNET, TOWER_CONFIG_FILES, type TempoMppSettings } from "@noticeos/contract/configuration";
import { tempoMppScope } from "@noticeos/contract/tempo-mpp";
import { configDocumentKey } from "../../../scripts/config-documents.mjs";
import { loadRevenueCoverage } from "../worker/unread-revenue";
import { addSites } from "./sites";
import { bookLedger, writeRevenue, type LedgerRow, type RevenueRow } from "./money";
import { createTestStore } from "./postgres-store";

const ASSET = "meadow.example";
const OTHER = "northwind.example";
const NOW = new Date("2026-09-23T20:00:00.000Z");
const days = (from: number, to: number, over: Partial<RevenueRow> = {}): RevenueRow[] =>
  Array.from({ length: to - from + 1 }, (_, index) => ({ asset: ASSET, date: `2026-09-${String(from + index).padStart(2, "0")}`, amountMinor: 1_000, ...over }));

const booked: LedgerRow = { kind: "revenue", asset: ASSET, period: "2026-09", family: "ads", amount_minor: 20_000, booking_state: "reconciled", source: "mediavine-journey" };

const tempo: TempoMppSettings = {
  chainId: TEMPO_MPP_TESTNET, wallet: `0x${"01".repeat(20)}`, token: `0x${"02".repeat(20)}`, startBlock: 100, enabled: true,
  mappings: [{ realm: "paid.example.com", asset: ASSET }],
};
type Scan = { failed: boolean; attempted: string; completed: string | null; settings?: TempoMppSettings };

type Seed = { book?: LedgerRow; scan?: Scan; status?: string; timeZone?: string };

const unread = async (rows: RevenueRow[], options: Seed = {}) => Object.values((await coverage(rows, options))("2026-09")).flat();

async function coverage(rows: RevenueRow[], options: Seed = {}) {
  const ctx = await createTestStore();
  try {
    await addSites(ctx, [{ id: ASSET, displayName: "Meadow Board", status: options.status ?? "live", updatedAt: NOW.toISOString() }, { id: OTHER, displayName: "Northwind", status: "live" }]);
    await writeRevenue(ctx.call, rows);
    if (options.book) await bookLedger(ctx.call, [options.book]);
    const { scan } = options;
    if (scan) {
      await ctx.call.write(async (tx) => {
        await tx.execute(`INSERT INTO noticeos.config_documents (workspace_id, document_key, body, version, updated_at, updated_by)
          VALUES ($1::uuid, $2, $3::json, 1, now(), 'settings')`,
        [tx.workspaceId, configDocumentKey(TOWER_CONFIG_FILES.integrations), JSON.stringify({ tempoMpp: scan.settings ?? tempo })]);
        await tx.execute(`INSERT INTO noticeos.tempo_mpp_scans (workspace_id, scope, next_block, completed_at, last_attempt_at, failed)
          VALUES ($1::uuid, $2, 100, $3::timestamptz, $4::timestamptz, $5)`,
        [tx.workspaceId, tempoMppScope(tempo), scan.completed, scan.attempted, scan.failed]);
      });
    }
    return await loadRevenueCoverage(ctx.call, { now: NOW, osTimeZone: options.timeZone ?? "UTC" });
  } finally { await ctx.close(); }
}

describe("the revenue sources a month's total is missing", () => {
  it("names none once every day owed is in", async () => {
    expect(await unread(days(1, 22))).toEqual([]);
  });

  it("tells a skipped day from the newest days", async () => {
    expect(await unread([...days(1, 9), ...days(11, 20)])).toEqual([{
      asset: ASSET, product: "Meadow Board", source: "mediavine-journey", provider: "mediavine",
      timeZone: "America/Los_Angeles", through: "2026-09-20", due: "2026-09-22", gaps: ["2026-09-10"], late: true,
    }]);
  });

  it("asks a booked month for no daily report", async () => {
    expect(await unread([...days(1, 9), ...days(11, 20)], { book: booked })).toEqual([]);
  });

  it("asks it still when the entry is another provider's", async () => {
    const adsense = [{ asset: ASSET, date: "2026-08-31", amountMinor: 1_000, source: "adsense" }];
    const estimate: LedgerRow = { ...booked, booking_state: "estimated" };
    expect(await unread(adsense, { book: estimate })).toMatchObject([{ source: "adsense", through: null }]);
    expect(await unread(adsense, { book: { ...estimate, source: "adsense-report" } })).toEqual([]);
  });

  it("does not count a Stripe day that was read only in part", async () => {
    const read = (until: string): RevenueRow[] => [
      { asset: ASSET, date: "2026-09-22", amountMinor: 900, source: "stripe", item: "txn_1", occurredAt: "2026-09-22T09:00:00.000Z" },
      { asset: ASSET, date: "2026-09-22", amountMinor: 0, source: "stripe", item: "read", coverage: { from: "2026-09-20T00:00:00.000Z", until } },
    ];
    expect(await unread(read("2026-09-22T13:00:00.000Z"))).toMatchObject([{ source: "stripe", due: "2026-09-22", gaps: [], late: true }]);
    expect(await unread(read("2026-09-23T00:00:00.000Z"))).toEqual([]);
  });

  it("finds the day one account skipped, though the product's other account reported it", async () => {
    const second = (from: number, to: number) => days(from, to, { account: "second-site" });
    expect(await unread([...days(1, 9), ...days(11, 22), ...second(5, 22)])).toMatchObject([{ gaps: ["2026-09-10"], late: false }]);
    // A product that moved from one account to the other owes the first no more days.
    expect(await unread([...days(1, 9), ...second(10, 22)])).toEqual([]);
    expect(await unread([...days(1, 9), ...second(11, 22)])).toMatchObject([{ gaps: ["2026-09-10"] }]);
  });

  /** What one Stripe read covered, filed on the first day of it. */
  const stripeRead = (from: string, until: string, asset = ASSET, account = "acct_1"): RevenueRow =>
    ({ asset, account, date: from.slice(0, 10), amountMinor: 0, source: "stripe", item: `read-${from}`, coverage: { from, until } });

  it("finds the days of a Stripe outage longer than one read goes back", async () => {
    const reads = [stripeRead("2026-07-01T00:00:00.000Z", "2026-08-11T00:00:00.000Z"), stripeRead("2026-09-14T00:00:00.000Z", "2026-09-23T00:00:00.000Z")];
    const month = await coverage(reads);
    const gaps = (period: string) => month(period).usd.map((source) => [source.gaps[0], source.gaps.at(-1), source.gaps.length]);
    expect(gaps("2026-07")).toEqual([]);
    expect(gaps("2026-08")).toEqual([["2026-08-11", "2026-08-31", 21]]);
    expect(gaps("2026-09")).toEqual([["2026-09-01", "2026-09-13", 13]]);
    // A day read only in part, on the operator's clock, was not read either.
    const eastern = await coverage(reads, { timeZone: "America/New_York" });
    expect(eastern("2026-08").usd[0]!.gaps[0]).toBe("2026-08-10");
    // One read picked up where the last ended.
    expect(await unread([reads[0]!, stripeRead("2026-08-11T00:00:00.000Z", "2026-09-23T00:00:00.000Z")])).toEqual([]);
  });

  it("asks a product for no Stripe day from before it was added, nor one its account was read for", async () => {
    const account = [stripeRead("2026-07-01T00:00:00.000Z", "2026-08-11T00:00:00.000Z", OTHER), stripeRead("2026-09-14T00:00:00.000Z", "2026-09-23T00:00:00.000Z", OTHER)];
    const month = await coverage([...account, stripeRead("2026-09-14T00:00:00.000Z", "2026-09-23T00:00:00.000Z")]);
    expect(month("2026-09").usd.map(({ asset }) => asset)).toEqual([OTHER]);
    const whole = await coverage([stripeRead("2026-07-01T00:00:00.000Z", "2026-09-23T00:00:00.000Z", OTHER),
      stripeRead("2026-07-01T00:00:00.000Z", "2026-08-11T00:00:00.000Z"), stripeRead("2026-09-14T00:00:00.000Z", "2026-09-23T00:00:00.000Z")]);
    expect(whole("2026-09").usd).toEqual([]);
  });

  it("finds the days between a product's two Stripe accounts that neither was read for", async () => {
    const until = (end: string) => stripeRead("2026-07-01T00:00:00.000Z", end);
    const next = stripeRead("2026-08-20T00:00:00.000Z", "2026-09-23T00:00:00.000Z", ASSET, "acct_2");
    const gaps = async (rows: RevenueRow[]) => (await coverage(rows))("2026-08").usd.map((source) => [source.gaps[0], source.gaps.at(-1), source.gaps.length, source.late]);
    expect(await gaps([until("2026-08-11T00:00:00.000Z"), next])).toEqual([["2026-08-11", "2026-08-19", 9, false]]);
    expect(await gaps([until("2026-08-20T00:00:00.000Z"), next])).toEqual([]);
    expect(await gaps([until("2026-08-25T00:00:00.000Z"), next])).toEqual([]);
    // Another product's reads of the old account say nothing of this one's.
    expect(await gaps([until("2026-08-11T00:00:00.000Z"), next, stripeRead("2026-07-01T00:00:00.000Z", "2026-09-23T00:00:00.000Z", OTHER)]))
      .toEqual([["2026-08-11", "2026-08-19", 9, false]]);
  });

  it("says when Tempo was last scanned, as nothing else records it", async () => {
    const sale = [{ asset: ASSET, date: "2026-09-12", amountMinor: 500, source: "tempo-mpp", item: "sale-1" }];
    const scanned = async (scan: Scan) => (await unread(sale, { scan })).map((source) => source.scan);
    const completed = "2026-09-21T04:22:00.000Z";
    expect(await scanned({ failed: true, attempted: "2026-09-23T19:22:00.000Z", completed })).toEqual([{ state: "failing", completedAt: completed }]);
    expect(await scanned({ failed: false, attempted: "2026-09-23T19:22:00.000Z", completed: null })).toEqual([{ state: "working", completedAt: null }]);
    expect(await scanned({ failed: false, attempted: completed, completed })).toEqual([{ state: "overdue", completedAt: completed }]);
    expect(await scanned({ failed: true, attempted: completed, completed, settings: { ...tempo, enabled: false } })).toEqual([null]);
  });

  it("waits for no day of an archived product, which nothing reads any more", async () => {
    expect(await unread([...days(1, 9), ...days(11, 20)], { status: "retired" })).toEqual([]);
  });

  it("keeps a source out of the dollar total it is not in", async () => {
    const euros = [...days(1, 9, { currency: "EUR" }), ...days(11, 22, { currency: "EUR" })];
    expect((await coverage(euros))("2026-09")).toMatchObject({ usd: [], other: [{ gaps: ["2026-09-10"] }] });
    expect((await coverage([...days(1, 9), ...days(11, 22)]))("2026-09")).toMatchObject({ usd: [{ gaps: ["2026-09-10"] }], other: [] });
  });

  it("answers for an earlier month from the same read", async () => {
    const month = await coverage([{ asset: ASSET, date: "2026-08-29", amountMinor: 1_000 }, { asset: ASSET, date: "2026-08-31", amountMinor: 1_000 }, ...days(1, 22)]);
    expect(["2026-07", "2026-08", "2026-09", "2026-10"].map((period) => month(period).usd.map(({ gaps, late }) => ({ gaps, late }))))
      .toEqual([[], [{ gaps: ["2026-08-30"], late: false }], [], []]);
  });

  it("names a source that has reported nothing in the month yet", async () => {
    expect(await unread([{ asset: ASSET, date: "2026-08-31", amountMinor: 1_000 }])).toMatchObject([{ through: null, gaps: [], late: true }]);
  });
});
