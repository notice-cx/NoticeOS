// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { WorkspaceStore } from "@noticeos/postgres";
import { TEMPO_MPP_TESTNET, TOWER_CONFIG_FILES, type TempoMppSettings } from "@noticeos/contract/configuration";
import { tempoMppScope } from "@noticeos/contract/tempo-mpp";
import { configDocumentKey } from "../../../scripts/config-documents.mjs";
import { loadRevenueCoverage } from "../worker/unread-revenue";
import { addSites } from "./sites";
import { bookLedger, writeReads, writeRevenue, type LedgerRow, type ReadRow, type RevenueRow } from "./money";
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

type Seed = { book?: LedgerRow; scan?: Scan; reads?: ReadRow[]; status?: string; timeZone?: string };

const unread = async (rows: RevenueRow[], options: Seed = {}) => Object.values((await coverage(rows, options))("2026-09")).flat();

async function coverage(rows: RevenueRow[], options: Seed = {}) {
  const ctx = await createTestStore();
  try {
    await addSites(ctx, [{ id: ASSET, displayName: "Meadow Board", status: options.status ?? "live", updatedAt: NOW.toISOString() }, { id: OTHER, displayName: "Northwind", status: "live" }]);
    await writeRevenue(ctx.call, rows);
    if (options.book) await bookLedger(ctx.call, [options.book]);
    if (options.reads) await writeReads(ctx.call, options.reads);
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
    // A database from before the table that keeps the reads.
    const store: WorkspaceStore = options.reads ? ctx.call : { ...ctx.call, read: (work) => ctx.call.read((tx) => work({ ...tx,
      query: (text, params) => tx.query(text.replace("to_regclass('noticeos.revenue_reads')", "to_regclass('noticeos.no_such_table')"), params) })) };
    return await loadRevenueCoverage(store, { now: NOW, osTimeZone: options.timeZone ?? "UTC" });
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

  describe("of AdSense, which leaves out quiet days", () => {
    const OLD_SITE = "accounts/pub-1/sites/old";
    const NEW_SITE = "accounts/pub-1/sites/new";
    const earned = (rows: RevenueRow[]) => rows.map((row) => ({ ...row, source: "adsense", account: OLD_SITE }));
    /** One read on a September day: the previous month and this one, up to the day before. */
    const read = (day: number, account = OLD_SITE, hour = "15"): ReadRow => ({ asset: ASSET, account, at: `2026-09-${String(day).padStart(2, "0")}T${hour}:35:00.000Z`,
      from: "2026-08-01", through: day === 1 ? "2026-08-31" : `2026-09-${String(day - 1).padStart(2, "0")}` });
    /** The run on that day found that the product had left the site, and its last read of it, if that worked. */
    const left = (day: number, account = OLD_SITE, hour = "15"): ReadRow => ({ asset: ASSET, account, at: read(day, account, hour).at.replace("35:00.000", "34:59.999"), leftOn: `2026-09-${day}` });
    const last = (day: number, account = OLD_SITE, hour = "15"): ReadRow => ({ ...read(day, account, hour), leftOn: `2026-09-${day}` });
    const gaps = async (reads: ReadRow[]) => (await unread(earned(days(1, 9)), { reads })).map((source) => [source.gaps[0], source.gaps.at(-1), source.late]);

    it("owes nothing for two weeks without earnings", async () => {
      expect(await gaps([read(10), read(23)])).toEqual([]);
      // The newest day waits for the next read.
      expect(await unread(earned(days(1, 9)), { reads: [read(10), read(22)] })).toMatchObject([{ through: "2026-09-21", due: "2026-09-22", gaps: [], late: true }]);
    });

    it("misses the days up to the one the product was found to have left the site", async () => {
      expect(await gaps([read(10), left(20), read(20, NEW_SITE), read(23, NEW_SITE)])).toEqual([["2026-09-10", "2026-09-19", false]]);
      expect(await gaps([read(22), left(23), read(23, NEW_SITE)])).toEqual([["2026-09-22", "2026-09-22", false]]);
      // Left after that day's read.
      expect(await gaps([read(23), left(23, OLD_SITE, "17"), read(23, NEW_SITE, "18")])).toEqual([]);
    });

    it("misses nothing when the site is read again", async () => {
      // Back on the day it left, collected then or on the next day.
      expect(await gaps([read(22), left(23), read(23, OLD_SITE, "18")])).toEqual([]);
      expect(await gaps([read(21), left(22), read(23)])).toEqual([]);
      // Back after the new site, whose own last days were not read.
      expect(await gaps([read(10), left(23), read(23, NEW_SITE), read(23, OLD_SITE, "18")])).toEqual([]);
      expect(await gaps([read(10), left(20), read(20, NEW_SITE), left(23, NEW_SITE), read(23)])).toEqual([["2026-09-20", "2026-09-22", false]]);
    });

    it("misses nothing when the last read of the site worked", async () => {
      expect(await gaps([read(19), left(20), last(20), read(20, NEW_SITE), read(23, NEW_SITE)])).toEqual([]);
      // Read a day late, because it refused at first.
      expect(await gaps([read(18), left(19), read(19, NEW_SITE), last(20), read(20, NEW_SITE), read(23, NEW_SITE)])).toEqual([]);
      // To the new site, briefly back, and to the new one again.
      expect(await gaps([read(20), read(21, NEW_SITE), left(21, NEW_SITE, "16"), last(21, NEW_SITE, "17"), read(21, OLD_SITE, "18"),
        left(23), last(23), read(23, NEW_SITE)])).toEqual([]);
    });

    it("owes nothing for the months a product took a break from it", async () => {
      const january = earned([{ asset: ASSET, date: "2026-01-02", amountMinor: 1_000 }, { asset: ASSET, date: "2026-01-09", amountMinor: 1_000 }]);
      const usual = { ...read(23), at: "2026-01-10T16:35:00.000Z", from: "2025-12-01", through: "2026-01-09" };
      const found = { asset: ASSET, account: OLD_SITE, at: "2026-01-11T16:34:59.999Z", leftOn: "2026-01-11" };
      const missing = async (reads: ReadRow[]) => {
        const month = await coverage(january, { reads });
        return ["2026-01", "2026-02", "2026-07", "2026-08", "2026-09"].map((period) => month(period).usd.map((source) => source.gaps.length));
      };
      for (const site of [OLD_SITE, NEW_SITE]) {
        // Its last read never worked: only the day before it was found is missing.
        expect(await missing([usual, found, read(23, site)])).toEqual([[1], [], [], [], []]);
        expect(await missing([usual, found, { ...usual, at: "2026-01-11T16:35:00.000Z", through: "2026-01-10", leftOn: "2026-01-11" }, read(23, site)])).toEqual([[], [], [], [], []]);
      }
      // Collection that failed all that time is no break.
      expect(await missing([usual, read(23)])).toEqual([[22], [28], [31], [], []]);
    });

    it("misses the days older than the first read after an outage asks for", async () => {
      const july = earned([{ asset: ASSET, date: "2026-07-01", amountMinor: 1_000 }, { asset: ASSET, date: "2026-07-09", amountMinor: 1_000 }]);
      const later = read(23);
      const month = await coverage(july, { reads: [{ ...later, at: "2026-07-10T15:35:00.000Z", from: "2026-06-01", through: "2026-07-09" }, later] });
      expect(["2026-07", "2026-08", "2026-09"].map((period) => month(period).usd.map((source) => [source.gaps[0], source.gaps.length])))
        .toEqual([[["2026-07-10", 22]], [], []]);
      // An earlier release saved no reads: its months stay as they were.
      const before = await coverage(july, { reads: [later] });
      expect(["2026-07", "2026-08", "2026-09"].map((period) => before(period).usd)).toEqual([[], [], []]);
      // Without the table, only the connection says when it was last read.
      expect((await coverage(july))("2026-07").usd).toMatchObject([{ through: "2026-07-09", gaps: [], late: true }]);
    });
  });

  it("asks a product for no Stripe day between leaving one account and joining another", async () => {
    const month = await coverage([stripeRead("2026-06-01T00:00:00.000Z", "2026-07-11T00:00:00.000Z"),
      stripeRead("2026-06-01T00:00:00.000Z", "2026-09-23T00:00:00.000Z", OTHER, "acct_2"),
      stripeRead("2026-09-10T00:00:00.000Z", "2026-09-23T00:00:00.000Z", ASSET, "acct_2")]);
    expect(["2026-07", "2026-08", "2026-09"].flatMap((period) => month(period).usd)).toEqual([]);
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
