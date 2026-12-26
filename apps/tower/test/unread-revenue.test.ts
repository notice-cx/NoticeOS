// @vitest-environment node
import { describe, expect, it } from "vitest";
import { loadUnreadRevenue } from "../worker/unread-revenue";
import { addSites } from "./sites";
import { bookLedger, writeRevenue, type RevenueRow } from "./money";
import { createTestStore } from "./postgres-store";

const ASSET = "meadow.example";
const NOW = new Date("2026-09-23T20:00:00.000Z");
const days = (from: number, to: number, over: Partial<RevenueRow> = {}): RevenueRow[] =>
  Array.from({ length: to - from + 1 }, (_, index) => ({ asset: ASSET, date: `2026-09-${String(from + index).padStart(2, "0")}`, amountMinor: 1_000, ...over }));

async function unread(rows: RevenueRow[], options: { currency?: string; book?: boolean; period?: string; status?: string } = {}) {
  const ctx = await createTestStore();
  try {
    await addSites(ctx, [{ id: ASSET, displayName: "Meadow Board", status: options.status ?? "live", updatedAt: NOW.toISOString() }]);
    await writeRevenue(ctx.call, rows);
    if (options.book) {
      await bookLedger(ctx.call, [{ kind: "revenue", asset: ASSET, period: "2026-09", family: "ads", amount_minor: 20_000,
        booking_state: "reconciled", source: "mediavine-journey" }]);
    }
    return await loadUnreadRevenue(ctx.call, options.period ?? "2026-09", { now: NOW, osTimeZone: "UTC", currency: options.currency });
  } finally { await ctx.close(); }
}

describe("the revenue sources a month's total is missing", () => {
  it("names none once every day owed is in", async () => {
    expect(await unread(days(1, 22))).toEqual([]);
  });

  it("tells a skipped day from the newest days", async () => {
    expect(await unread([...days(1, 9), ...days(11, 20)])).toEqual([{
      asset: ASSET, product: "Meadow Board", source: "mediavine-journey", provider: "mediavine",
      clock: { timeZone: "America/Los_Angeles", readyAfterMinute: 370 }, through: "2026-09-20", due: "2026-09-22", gaps: ["2026-09-10"], late: true,
    }]);
  });

  it("asks a booked month for no daily report", async () => {
    expect(await unread([...days(1, 9), ...days(11, 20)], { book: true })).toEqual([]);
  });

  it("waits for no day of an archived product, which nothing reads any more", async () => {
    expect(await unread([...days(1, 9), ...days(11, 20)], { status: "retired" })).toEqual([]);
  });

  it("counts a source only in its own currency's total", async () => {
    const euros = [...days(1, 9, { currency: "EUR" }), ...days(11, 22, { currency: "EUR" })];
    expect(await unread(euros, { currency: "USD" })).toEqual([]);
    expect(await unread(euros)).toMatchObject([{ gaps: ["2026-09-10"] }]);
  });

  it("names a source that has reported nothing in the month yet", async () => {
    expect(await unread([{ asset: ASSET, date: "2026-08-31", amountMinor: 1_000 }])).toMatchObject([{ through: null, gaps: [], late: true }]);
  });
});
