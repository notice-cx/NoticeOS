// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { CredentialSummary, IntegrationHealthItem } from "@noticeos/contract";
import type { ConnectionReads } from "@shared/connection-status";
import type { DailyRevenueHistory } from "@shared/daily-revenue";
import { omitsQuietDays, unreadDays, type UnreadRevenue } from "@shared/revenue-coverage";
import type { AssetCard, SignalTrend } from "@shared/wall";
import { coverageNote, faultText, missedDay, missedRevenueDay, readRevenue, revenueIssues, unreadWindow } from "@/lib/revenue-reading";
import { trafficStates, trafficCoverage, type TrafficSource } from "@/lib/traffic-reading";

const NOW = Date.parse("2026-09-23T15:00:00.000Z");
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => `2026-09-${String(from + index).padStart(2, "0")}`);

/** One provider's saved credential and its revenue read, in the given state. */
function connected(provider: string, state: IntegrationHealthItem["state"], ok = "2026-09-20T12:00:00.000Z"): ConnectionReads {
  const credential: CredentialSummary = {
    provider: "mediavine", source: "store", fields: ["KEY"], assetsHeld: [], missingFields: [], auth: null, metadata: null, keyVersion: 1,
    createdAt: ok, updatedAt: ok, lastUsedAt: ok, lastOkAt: ok, lastError: null,
  };
  return {
    credentials: new Map([[provider, credential]]),
    items: [{
      id: "read", provider, capability: `${provider}-revenue`, label: "Daily revenue", asset: "meadow.example", detail: null, report: null, reportDate: null, state,
      lastAttemptAt: "2026-09-23T12:00:00.000Z", lastSuccessAt: ok, nextAttemptAt: null,
      failure: state === "failing" ? "network" : null, code: state === "failing" ? "network" : null, action: "Review.", coverage: "monitored",
    }],
  };
}

const unread = (over: Partial<UnreadRevenue> = {}): UnreadRevenue => ({
  asset: "meadow.example", product: "Meadow Board", source: "mediavine-journey", provider: "mediavine", clock: { timeZone: "UTC", readyAfterMinute: 0 },
  through: "2026-09-20", due: "2026-09-22", gaps: [], late: true, ...over,
});

describe("the days a source owes", () => {
  const reported = (days: string[], over = {}) => ({ everyDay: true, since: "2026-08-01", days, latest: days.at(-1) ?? null, ...over });

  it("owes nothing once every day is in, and nothing before its first report", () => {
    expect(unreadDays(reported(range(1, 22)), "2026-09-01", "2026-09-22")).toBeNull();
    expect(unreadDays(reported(range(10, 22), { since: "2026-09-10" }), "2026-09-01", "2026-09-22")).toBeNull();
  });

  it("tells a day it reported past from the newest days it has not reached", () => {
    expect(unreadDays(reported([...range(1, 9), ...range(11, 20)]), "2026-09-01", "2026-09-22"))
      .toEqual({ through: "2026-09-20", due: "2026-09-22", gaps: ["2026-09-10"], late: true });
    expect(unreadDays(reported(range(1, 20)), "2026-09-01", "2026-09-22"))
      .toEqual({ through: "2026-09-20", due: "2026-09-22", gaps: [], late: true });
  });

  it("calls a hole a missed report only for a source that states every day", () => {
    const holes = [...range(1, 9), ...range(11, 22)];
    expect(unreadDays(reported(holes, { everyDay: false }), "2026-09-01", "2026-09-22")).toBeNull();
    expect(["mediavine-journey", "stripe", "adsense", "tempo-mpp"].map(omitsQuietDays)).toEqual([false, false, true, true]);
  });

  it("owes no day the product was archived", () => {
    const archived = [{ from: "2026-09-08", to: "2026-09-12" }];
    expect(unreadDays(reported([...range(1, 7), ...range(13, 22)], { archived }), "2026-09-01", "2026-09-22")).toBeNull();
    expect(unreadDays(reported([...range(1, 7), ...range(14, 22)], { archived }), "2026-09-01", "2026-09-22")?.gaps).toEqual(["2026-09-13"]);
  });

  it("reads days a month behind the newest report as missing", () => {
    expect(unreadDays(reported(range(1, 3), { latest: "2026-10-02" }), "2026-09-01", "2026-09-04")?.gaps).toEqual(["2026-09-04"]);
  });
});

describe("whether a revenue total stands", () => {
  it("keeps the total and names its last day while a working source has not published the newest days", () => {
    for (const reads of [connected("mediavine", "healthy"), { credentials: undefined, items: null }]) {
      const reading = readRevenue([unread()], reads, NOW);
      expect(reading.failed).toEqual([]);
      expect(coverageNote(reading)).toBe("through Sep 20");
      expect(revenueIssues(reading)).toEqual([]);
    }
  });

  it.each([["failing", "failing", "error"], ["overdue", "stale", "warn"]] as const)("leaves the total unknown when the newest days are missing from a source that is %s", (word, state, severity) => {
    const reading = readRevenue([unread()], connected("mediavine", state), NOW);
    expect(reading.failed).toHaveLength(1);
    expect(faultText(reading.failed[0]!)).toBe(`Mediavine ${word} · last day Sep 20`);
    expect(coverageNote(reading)).toBeNull();
    expect(revenueIssues(reading)).toMatchObject([{ severity, site: "Meadow Board", line: `Mediavine revenue ${word} — last day Sep 20`, assets: ["meadow.example"] }]);
    expect([missedDay(reading, "2026-09-20"), missedDay(reading, "2026-09-21")]).toEqual([false, true]);
  });

  it("leaves the total unknown over a gap, however well the source works now", () => {
    const reading = readRevenue([unread({ through: "2026-09-22", gaps: ["2026-09-10"], late: false })], connected("mediavine", "healthy"), NOW);
    expect(faultText(reading.failed[0]!)).toBe("Mediavine missing for Sep 10");
    expect(revenueIssues(reading)).toMatchObject([{ severity: "warn", line: "Mediavine revenue missing for Sep 10" }]);
    expect(faultText({ ...reading.failed[0]!, gaps: ["2026-09-04", "2026-09-10"] })).toBe("Mediavine missing for 2 days · the first is Sep 4");
  });

  it("counts a day as missed when the reader's day takes in a missed day of the source", () => {
    const { failed } = readRevenue([unread({ through: "2026-09-22", gaps: ["2026-09-20"], late: false })], connected("mediavine", "healthy"), NOW);
    const asset = unread().asset;
    const read = (over: Partial<NonNullable<AssetCard["wallDailyRevenue"]>>, id = asset) =>
      missedRevenueDay({ failed }, [{ id, wallDailyRevenue: { date: "2026-09-21", timeZone: "UTC", amountMinor: 2_600, complete: false, estimated: true, ...over } }], "2026-09-21");
    expect(read({})).toBe(true);
    // Whole, on the source's own clock, or another product's: the gap is outside it.
    expect([read({ complete: true }), read({ estimated: false }), read({}, "orchard.example")]).toEqual([false, false, false]);
  });

  it("does not wait on a source nobody uses, or on quiet days", () => {
    const whole = { failed: [], through: null, waiting: [] };
    expect(readRevenue([unread()], { credentials: new Map(), items: [] }, NOW)).toEqual(whole);
    expect(readRevenue([unread({ source: "adsense", provider: "adsense" })], connected("adsense", "healthy"), NOW)).toEqual(whole);
    expect(readRevenue([unread({ source: "adsense", provider: "adsense" })], connected("adsense", "failing"), NOW).failed).toHaveLength(1);
  });

  it.each([["failing", "failing"], ["overdue", "stale"]] as const)("asks a source that leaves out quiet days only for days after its last completed read (%s)", (word, state) => {
    // Its last earnings are weeks old; the reads after them found none.
    const quiet = unread({ source: "adsense", provider: "adsense", through: "2026-09-02" });
    expect(readRevenue([quiet], connected("adsense", state, "2026-09-23T10:00:00.000Z"), NOW)).toEqual({ failed: [], through: null, waiting: [] });
    const reading = readRevenue([quiet], connected("adsense", state, "2026-09-22T10:00:00.000Z"), NOW);
    expect(reading.failed.map(faultText)).toEqual([`Google AdSense ${word} · last day Sep 21`]);
    expect([missedDay(reading, "2026-09-21"), missedDay(reading, "2026-09-22")]).toEqual([false, true]);
    // One that states every day never read the days it left out.
    expect(readRevenue([unread()], connected("mediavine", state, "2026-09-23T10:00:00.000Z"), NOW).failed).toHaveLength(1);
  });

  it("names a source with nothing in the month yet, and lists one source once for several products", () => {
    const waiting = readRevenue([unread({ through: null })], connected("mediavine", "healthy"), NOW);
    expect(coverageNote(waiting)).toBe("waiting for Mediavine");
    const gap = { gaps: ["2026-09-10"], late: false };
    const reading = readRevenue([unread(gap), unread({ ...gap, asset: "second.example", product: "Second" })], connected("mediavine", "healthy"), NOW);
    expect(revenueIssues(reading)).toMatchObject([{ site: "2 products", assets: ["meadow.example", "second.example"] }]);
  });

  it("asks a window only for days a source has had time to publish", () => {
    const history = (days: string[]): DailyRevenueHistory => ({
      from: "2026-09-16", to: "2026-09-22", reportedThrough: days.at(-1)!, days: days.map((date) => ({ date, amountMinor: 100 })),
      bySource: [{ source: "mediavine-journey", provider: "mediavine", family: "ads", displayName: "Mediavine", currency: "USD", since: "2026-08-01",
        clock: { timeZone: "UTC", label: "UTC", readyAfterMinute: 16 * 60 }, days: days.map((date) => ({ date, amountMinor: 100 })), reportedThrough: days.at(-1)! }],
    });
    const site = { id: "meadow.example", displayName: "Meadow Board" };
    expect(unreadWindow(site, history(range(1, 21)), NOW)).toEqual([]);
    expect(unreadWindow(site, history(range(1, 21)), NOW + 3_600_000)).toMatchObject([{ through: "2026-09-21", gaps: [], late: true }]);
    // An archived product is not read any more; a restored one is.
    const archived = (to?: string) => unreadWindow(site, { ...history(range(1, 21)), archived: [{ from: "2026-09-10", ...(to ? { to } : {}) }] }, NOW + 3_600_000);
    expect(archived()).toEqual([]);
    expect(archived("2026-09-12")).toHaveLength(1);
  });
});

describe("whether a traffic figure stands", () => {
  const trend = (days: string[], over: Partial<SignalTrend> = {}): SignalTrend =>
    ({ series: days.map((t) => ({ t, v: 5 })), provisionalFrom: null, collectedAt: null, timeZoneChanges: [], ...over });
  const week = { start: "2026-09-16", end: "2026-09-22" };
  const read = (sources: TrafficSource[], kind: "sum" | "mean" = "sum") => trafficCoverage(sources, week, kind);

  it("needs no note over a whole window, and says since when a new source counts", () => {
    expect(read([{ lane: "ga4", trend: trend(range(1, 22)) }])).toEqual({ fault: null, note: null });
    expect(read([{ lane: "ga4", trend: trend(range(18, 22)) }])).toEqual({ fault: null, note: "since Sep 18" });
  });

  it("leaves a total unknown over a skipped day, and an average standing on the days there are", () => {
    const skipped = trend([...range(1, 18), ...range(20, 22)]);
    expect(read([{ lane: "gsc", trend: skipped }])).toEqual({ fault: "Search Console missing for Sep 19", note: null });
    expect(read([{ lane: "ga4", trend: skipped }], "mean")).toEqual({ fault: null, note: "6-day average" });
    expect(read([{ lane: "gsc", trend: trend(range(1, 22), { gapDates: ["2026-09-19"] }) }]).fault).toBe("Search Console missing for Sep 19");
  });

  it("reads a day Bing left out as a day with nothing in it", () => {
    const google = { lane: "gsc" as const, trend: trend(range(1, 22)) };
    expect(read([google, { lane: "bing-webmaster", trend: trend(["2026-09-02", "2026-09-17"]) }])).toEqual({ fault: null, note: null });
    expect(read([google, { lane: "bing-webmaster", trend: trend(["2026-09-02", "2026-09-17"]), state: "failing" }]).fault).toBe("Bing failing · last day Sep 17");
  });

  it("names the last day every product has, and the product whose source failed", () => {
    const first = { lane: "ga4" as const, trend: trend(range(1, 22)), product: "Meadow Board" };
    const second = { lane: "ga4" as const, trend: trend(range(1, 20)), product: "Second" };
    expect(read([first, second])).toEqual({ fault: null, note: "through Sep 20" });
    expect(read([first, { ...second, state: "overdue" }])).toEqual({ fault: "Second · GA4 overdue · last day Sep 20", note: null });
  });

  it("waits for no more days of a source nobody reads, and names no day before the window", () => {
    const first = { lane: "ga4" as const, trend: trend(range(1, 22)), product: "Meadow Board" };
    const stopped = (days: string[], over = {}) => read([first, { lane: "ga4", trend: trend(days), product: "Second", ...over }]);
    expect(stopped(range(1, 18), { state: "unused" })).toEqual({ fault: null, note: null });
    expect(stopped(["2026-03-04", "2026-03-05"], { state: "unused" })).toEqual({ fault: null, note: null });
    expect(stopped(["2026-03-04", "2026-03-05"])).toEqual({ fault: null, note: null });
  });

  it("counts a failure once it has cost a day", () => {
    const ga4 = (kind: "failing" | "working" | "not-using" | "not-connected", lastSuccessAt: string | null, status = "live") =>
      trafficStates({ status }, [{ id: "ga4", kind, site: { lastSuccessAt } as never }], NOW).ga4;
    expect(ga4("failing", "2026-09-23T12:00:00.000Z")).toBeUndefined();
    expect(ga4("failing", "2026-09-21T12:00:00.000Z")).toBe("failing");
    expect(ga4("working", "2026-09-01T12:00:00.000Z")).toBeUndefined();
    expect([ga4("failing", "2026-09-21T12:00:00.000Z", "retired"), ga4("not-using", null), ga4("not-connected", null)]).toEqual(["unused", "unused", "unused"]);
  });
});
