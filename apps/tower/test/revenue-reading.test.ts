// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { CredentialSummary, IntegrationHealthItem } from "@noticeos/contract";
import { NO_READS, siteStatus, type ConnectionReads } from "@shared/connection-status";
import type { ArchivedStretch, DailyRevenueHistory } from "@shared/daily-revenue";
import { reportingCalendarTrend } from "@shared/reporting-calendar";
import { omitsQuietDays, unreadDays, type DayStretch, type UnreadRevenue } from "@shared/revenue-coverage";
import type { AssetCard, CardDataSource, PortfolioBand, SignalTrend } from "@shared/wall";
import { deskIssues, issueDestination } from "@/lib/portfolio-issues";
import { comparablePortfolio, coverageNote, faultText, missedRevenueDay, readRevenue, revenueIssues, unreadWindow } from "@/lib/revenue-reading";
import { trafficStates, trafficCoverage, visitorSources, type TrafficLane, type TrafficSource } from "@/lib/traffic-reading";
import { wallYesterdayRevenue } from "../worker/daily-revenue";

const NOW = Date.parse("2026-09-23T15:00:00.000Z");
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => `2026-09-${String(from + index).padStart(2, "0")}`);

/** One provider's saved credential and its revenue read, in the given state. */
function connected(provider: string, state: IntegrationHealthItem["state"], ok: string | null = "2026-09-20T12:00:00.000Z"): ConnectionReads {
  const created = "2026-09-01T12:00:00.000Z";
  const credential: CredentialSummary = {
    provider: "mediavine", source: "store", fields: ["KEY"], assetsHeld: [], missingFields: [], auth: null, metadata: null, keyVersion: 1,
    createdAt: created, updatedAt: created, lastUsedAt: ok, lastOkAt: ok, lastError: null,
  };
  return {
    credentials: new Map([[provider, credential]]),
    items: [{
      id: "read", provider, capability: `${provider}-revenue`, label: "Daily revenue", asset: "meadow.example", detail: null, report: null, reportDate: null, state,
      lastAttemptAt: state === "healthy" ? ok : "2026-09-23T12:00:00.000Z", lastSuccessAt: ok, nextAttemptAt: null,
      failure: state === "failing" ? "network" : null, code: state === "failing" ? "network" : null, action: "Review.", coverage: "monitored",
    }],
  };
}

const unread = (over: Partial<UnreadRevenue> = {}): UnreadRevenue => ({
  asset: "meadow.example", product: "Meadow Board", source: "mediavine-journey", provider: "mediavine", timeZone: "UTC",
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
      expect(revenueIssues(reading.failed)).toEqual([]);
    }
  });

  it.each([["failing", "failing", "error"], ["overdue", "stale", "warn"]] as const)("leaves the total unknown when the newest days are missing from a source that is %s", (word, state, severity) => {
    const reading = readRevenue([unread()], connected("mediavine", state), NOW);
    expect(reading.failed).toHaveLength(1);
    expect(faultText(reading.failed[0]!)).toBe(`Mediavine ${word} · last day Sep 20`);
    expect(coverageNote(reading)).toBeNull();
    expect(revenueIssues(reading.failed)).toMatchObject([{ severity, site: "Meadow Board", line: `Mediavine revenue ${word} — last day Sep 20`, assets: ["meadow.example"] }]);
  });

  it("leaves the total unknown over a gap, however well the source works now", () => {
    const reading = readRevenue([unread({ through: "2026-09-22", gaps: ["2026-09-10"], late: false })], connected("mediavine", "healthy"), NOW);
    expect(faultText(reading.failed[0]!)).toBe("Mediavine missing for Sep 10");
    expect(revenueIssues(reading.failed)).toMatchObject([{ severity: "warn", line: "Mediavine revenue missing for Sep 10" }]);
    expect(faultText({ ...reading.failed[0]!, gaps: ["2026-09-04", "2026-09-10"] })).toBe("Mediavine missing for 2 days · the first is Sep 4");
  });

  it("leaves a month whose days were not checked unknown, unless the product stopped using the source before it", () => {
    const faults = (over: Partial<UnreadRevenue>, reads: ConnectionReads) =>
      readRevenue([unread({ through: null, unchecked: true, ...over })], reads, NOW).failed.map(({ fault }) => fault);
    const removed: ConnectionReads = { credentials: new Map(), items: [] };
    expect(faults({}, removed)).toEqual([]);
    // It reported some of that month, or a later one.
    expect(faults({ late: false }, removed)).toEqual(["unchecked"]);
    for (const reads of [connected("mediavine", "healthy"), connected("mediavine", "failing"), { credentials: undefined, items: null }]) {
      expect(faults({}, reads)).toEqual(["unchecked"]);
    }
    // Tempo has no connection to ask.
    expect(faults({ source: "tempo-mpp", provider: "tempo-mpp" }, removed)).toEqual(["unchecked"]);
  });

  it("reads yesterday by the days of each source it takes in, whatever month the totals show", () => {
    // Midnight in UTC falls inside the source's day: Sep 21 begins on its Sep 20.
    const at = new Date("2026-09-22T23:30:00.000Z");
    const day = (days: string[], timeZone = "UTC", archived?: ArchivedStretch[]) => wallYesterdayRevenue({
      from: "2026-08-01", to: "2026-09-21", reportedThrough: days.at(-1)!, days: [], partialDates: [],
      bySource: [{ source: "mediavine-journey", provider: "mediavine", family: "ads", displayName: "Mediavine", currency: "USD", since: "2026-08-01",
        clock: { timeZone: "America/Los_Angeles", label: "Pacific", readyAfterMinute: 16 * 60 }, days: days.map((date) => ({ date, amountMinor: 1_300 })), reportedThrough: days.at(-1)! }],
    }, "2026-09-22", timeZone, at, archived)!;
    const missed = (days: string[], state: IntegrationHealthItem["state"], status = "live") =>
      missedRevenueDay([{ id: "meadow.example", displayName: "Meadow Board", status, wallDailyRevenue: day(days) }], "2026-09-21", connected("mediavine", state), at.getTime());
    expect(day(range(1, 21))).toMatchObject({ complete: true });
    expect(day(range(1, 21)).unread).toBeUndefined();
    expect([missed([...range(1, 19), "2026-09-21"], "healthy"), missed([...range(1, 18), ...range(20, 21)], "healthy")]).toEqual([true, false]);
    // Its newest day is missing: still publishing, failed, or read by nobody.
    expect([missed(range(1, 20), "healthy"), missed(range(1, 20), "failing"), missed(range(1, 20), "failing", "retired")]).toEqual([false, true, false]);
    expect(missedRevenueDay([{ id: "meadow.example", displayName: "Meadow Board", status: "live", wallDailyRevenue: day(range(1, 20)) }], "2026-09-22", connected("mediavine", "failing"), NOW)).toBe(false);
    // Restored since: it owes none of the days it was archived.
    expect(day(range(1, 9), "UTC", [{ from: "2026-09-10", to: "2026-09-21" }]).unread).toBeUndefined();
    expect(day(range(1, 9), "UTC", [{ from: "2026-09-10", to: "2026-09-19" }]).unread).toMatchObject([{ due: "2026-09-21", late: true }]);
  });

  it("measures nothing against a last month that was short of a day", () => {
    const portfolio = (over: Partial<UnreadRevenue>) => ({ previousRevenue: { period: "2026-08", amount: 500, currency: "USD" }, unreadPreviousRevenue: [unread(over)] }) as PortfolioBand;
    expect(comparablePortfolio(portfolio({ gaps: ["2026-08-10"], late: false }), connected("mediavine", "healthy"), NOW).previousRevenue).toMatchObject({ amount: null });
    expect(comparablePortfolio(portfolio({}), connected("mediavine", "healthy"), NOW).previousRevenue).toMatchObject({ amount: 500 });
  });

  it("does not wait on a source nobody uses, or on quiet days", () => {
    const whole = { failed: [], through: null, waiting: [] };
    expect(readRevenue([unread()], { credentials: new Map(), items: [] }, NOW)).toEqual(whole);
    expect(readRevenue([unread({ source: "adsense", provider: "adsense" })], connected("adsense", "healthy", "2026-09-23T10:00:00.000Z"), NOW)).toEqual(whole);
    // Before its connection is read, nothing tells a quiet day from an unread one.
    expect(readRevenue([unread({ source: "adsense", provider: "adsense" })], NO_READS, NOW)).toEqual(whole);
    expect(readRevenue([unread({ source: "adsense", provider: "adsense" })], connected("adsense", "failing"), NOW).failed).toHaveLength(1);
  });

  it("names the last day a working source that leaves out quiet days was read for", () => {
    const read = (readAt: string, over: Partial<UnreadRevenue> = {}, others: UnreadRevenue[] = []) =>
      readRevenue([unread({ source: "adsense", provider: "adsense", through: "2026-09-02", ...over }), ...others], connected("adsense", "healthy", readAt), NOW);
    expect(read("2026-09-16T10:00:00.000Z")).toEqual({ failed: [], through: "2026-09-15", waiting: [] });
    // The earliest day of all the sources counts.
    expect(read("2026-09-16T10:00:00.000Z", {}, [unread({ source: "tempo-mpp", provider: "tempo-mpp", through: "2026-09-02", scan: { state: "working", completedAt: "2026-09-12T10:00:00.000Z" } })]).through).toBe("2026-09-11");
    // It earned nothing this month, or was not read in it at all.
    expect(read("2026-09-16T10:00:00.000Z", { through: null }).through).toBe("2026-09-15");
    expect(read("2026-08-31T10:00:00.000Z", { through: null })).toEqual({ failed: [], through: null, waiting: ["Google AdSense"] });
  });

  it("waits for a total older than the read that brought its source back", () => {
    const quiet = [unread({ source: "adsense", provider: "adsense" })];
    const at = (state: IntegrationHealthItem["state"], asOf: string) => readRevenue(quiet, connected("adsense", state, "2026-09-23T14:00:00.000Z"), NOW, asOf);
    expect(at("healthy", "2026-09-23T13:58:00.000Z")).toEqual({ failed: [], through: null, waiting: ["Google AdSense"] });
    expect(at("failing", "2026-09-23T13:58:00.000Z")).toEqual({ failed: [], through: null, waiting: ["Google AdSense"] });
    expect(at("healthy", "2026-09-23T14:01:00.000Z")).toEqual({ failed: [], through: null, waiting: [] });
    // Tempo's scan is read with the total, so the total holds what it found.
    const scanned = unread({ source: "tempo-mpp", provider: "tempo-mpp", scan: { state: "working", completedAt: "2026-09-23T14:00:00.000Z" } });
    expect(readRevenue([scanned], NO_READS, NOW, "2026-09-23T13:59:59.000Z")).toEqual({ failed: [], through: null, waiting: [] });
  });

  it.each([["failing", "failing"], ["overdue", "stale"]] as const)("asks a source that leaves out quiet days only for days after its last completed read (%s)", (word, state) => {
    // Its last earnings are weeks old; the reads after them found none.
    const quiet = unread({ source: "adsense", provider: "adsense", timeZone: "America/Los_Angeles", through: "2026-09-02" });
    // Read at 7 in the morning there: it asked for every day before.
    expect(readRevenue([quiet], connected("adsense", state, "2026-09-23T14:00:00.000Z"), NOW)).toEqual({ failed: [], through: null, waiting: [] });
    const reading = readRevenue([quiet], connected("adsense", state, "2026-09-22T14:00:00.000Z"), NOW);
    expect(reading.failed.map(faultText)).toEqual([`Google AdSense ${word} · last day Sep 21`]);
    // One that states every day never read the days it left out.
    expect(readRevenue([unread()], connected("mediavine", state, "2026-09-23T10:00:00.000Z"), NOW).failed).toHaveLength(1);
  });

  it("reads a source by its saved scan where the connection checks do not cover it", () => {
    const scanned = (scan: UnreadRevenue["scan"]) => readRevenue([unread({ source: "tempo-mpp", provider: "tempo-mpp", scan })], NO_READS, NOW);
    const reading = scanned({ state: "failing", completedAt: "2026-09-22T04:22:00.000Z" });
    expect(reading.failed.map(faultText)).toEqual(["Tempo MPP failing · last day Sep 21"]);
    expect(issueDestination(revenueIssues(reading.failed)[0]!, [])).toBe("/integrations?provider=tempo-mpp");
    expect(scanned({ state: "overdue", completedAt: null }).failed.map(faultText)).toEqual(["Tempo MPP overdue · last day Sep 20"]);
    // Read today before it failed, working, or switched off: no owed day is unread.
    for (const scan of [{ state: "failing", completedAt: "2026-09-23T04:22:00.000Z" }, { state: "working", completedAt: null }, null] as const) {
      expect(scanned(scan).failed).toEqual([]);
    }
  });

  it("names a source with nothing in the month yet, and lists one source once for several products", () => {
    const waiting = readRevenue([unread({ through: null })], connected("mediavine", "healthy"), NOW);
    expect(coverageNote(waiting)).toBe("waiting for Mediavine");
    const gap = { gaps: ["2026-09-10"], late: false };
    const reading = readRevenue([unread(gap), unread({ ...gap, asset: "second.example", product: "Second" })], connected("mediavine", "healthy"), NOW);
    expect(revenueIssues(reading.failed)).toMatchObject([{ site: "2 products", assets: ["meadow.example", "second.example"] }]);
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

  it("takes a window's quiet days from the reads of its source, and its unread days too", () => {
    type Reads = { readThrough: string; skipped: DayStretch[] };
    const history = (reads?: Reads): DailyRevenueHistory => {
      const days = range(1, 9).map((date) => ({ date, amountMinor: 100 }));
      return { from: "2026-09-01", to: "2026-09-22", reportedThrough: "2026-09-09", days, bySource: [{ source: "adsense", provider: "adsense", family: "ads",
        displayName: "AdSense", currency: "USD", since: "2026-08-01", clock: { timeZone: "UTC", label: "UTC", readyAfterMinute: 0 }, days, reportedThrough: "2026-09-09", ...reads }] };
    };
    const reading = (reads?: Reads) => readRevenue(unreadWindow({ id: "meadow.example", displayName: "Meadow Board" }, history(reads), NOW),
      connected("adsense", "healthy", "2026-09-23T14:00:00.000Z"), NOW);
    expect(reading({ readThrough: "2026-09-22", skipped: [] })).toEqual({ failed: [], through: null, waiting: [] });
    expect(reading({ readThrough: "2026-09-22", skipped: [{ from: "2026-09-10", to: "2026-09-12" }] }).failed.map(faultText))
      .toEqual(["Google AdSense missing for 3 days · the first is Sep 10"]);
    // The day before a move to another site, which the new site's read passed.
    expect(reading({ readThrough: "2026-09-22", skipped: [{ from: "2026-09-22", to: "2026-09-22" }] }).failed.map(faultText)).toEqual(["Google AdSense missing for Sep 22"]);
    // An earlier release saved no reads.
    expect(reading()).toEqual({ failed: [], through: null, waiting: [] });
  });
});

const analytics = (capability: string, state: IntegrationHealthItem["state"], lastSuccessAt: string | null, asset = "meadow.example"): IntegrationHealthItem => ({
  id: `${asset}-${capability}`, provider: "google", capability, label: capability, asset, detail: null, report: null, reportDate: null, state,
  lastAttemptAt: state === "failing" ? "2026-09-23T14:00:00.000Z" : lastSuccessAt, lastSuccessAt, nextAttemptAt: null,
  failure: state === "failing" ? "network" : null, code: state === "failing" ? "network" : null, action: "Review.", coverage: "monitored",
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

  it.each(["America/New_York", "Europe/Warsaw"])("finds a day skipped just before the newest one, moved to %s", (timeZone) => {
    const moved = (days: string[]) => reportingCalendarTrend({ ...trend(days), timeZone: "UTC" }, timeZone);
    expect(read([{ lane: "ga4", trend: moved([...range(1, 20), "2026-09-22"]) }]).fault).toMatch(/^GA4 missing for (?:Sep 21|2 days · the first is Sep 20)$/);
    // The newest day takes in part of the one after it, which nobody has published.
    expect(read([{ lane: "ga4", trend: moved(range(1, 22)) }]).fault).toBeNull();
    expect(read([{ lane: "ga4", trend: moved(range(1, 20)) }]).fault).toBeNull();
    // A new source: two days around a skipped one, then a third. One day alone skips none.
    expect(read([{ lane: "ga4", trend: moved(["2026-09-19", "2026-09-21"]) }]).fault).toMatch(/^GA4 missing for 2 days · the first is Sep (?:19|20)$/);
    expect(read([{ lane: "ga4", trend: moved(["2026-09-18", "2026-09-20", "2026-09-21"]) }]).fault).toMatch(/^GA4 missing for 2 days · the first is Sep (?:18|19)$/);
    expect(read([{ lane: "ga4", trend: moved(["2026-09-20"]) }]).fault).toBeNull();
    expect(read([{ lane: "ga4", trend: moved(["2026-09-20", "2026-09-21"]) }]).fault).toBeNull();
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
    expect(read([first, { ...second, state: "overdue" }, { ...second, product: "Third", state: "overdue" }]).fault).toBe("Second and Third · GA4 overdue · last day Sep 20");
  });

  it("counts a source that only just failed once its provider has a newer day for another product", () => {
    const first = { lane: "ga4" as const, trend: trend(range(1, 22)), product: "Meadow Board" };
    const failed = (to: number, others: TrafficSource[]) => read([...others, { lane: "ga4", trend: trend(range(1, to)), product: "Second", state: "just-failed" }]);
    expect(failed(21, [first]).fault).toBe("Second · GA4 failing · last day Sep 21");
    expect(failed(22, [first])).toEqual({ fault: null, note: null });
    // Another provider's newer day says nothing of when this one publishes.
    expect(failed(21, [{ lane: "gsc", trend: trend(range(1, 22)) }])).toEqual({ fault: null, note: "through Sep 21" });
  });

  it("waits for no more days of a source nobody reads, and names no day before the window", () => {
    const first = { lane: "ga4" as const, trend: trend(range(1, 22)), product: "Meadow Board" };
    const stopped = (days: string[], over = {}) => read([first, { lane: "ga4", trend: trend(days), product: "Second", ...over }]);
    expect(stopped(range(1, 18), { state: "unused" })).toEqual({ fault: null, note: null });
    expect(stopped(["2026-03-04", "2026-03-05"], { state: "unused" })).toEqual({ fault: null, note: null });
    expect(stopped(["2026-03-04", "2026-03-05"])).toEqual({ fault: null, note: null });
    expect(stopped([...range(1, 17), ...range(19, 22)], { state: "unused" })).toEqual({ fault: null, note: null });
  });

  it("leaves a total unknown when a failed source has no day at all", () => {
    const google = { lane: "gsc" as const, trend: trend(range(1, 22)) };
    // Bing was read once and had nothing to count: the days it failed can hold some.
    expect(read([google, { lane: "bing-webmaster", trend: trend([]), state: "failing" }]).fault).toBe("Bing failing");
    for (const state of ["unused", undefined] as const) expect(read([google, { lane: "bing-webmaster", trend: trend([]), state }]).fault).toBeNull();
  });

  it("waits for no source the product was never there to read, until a day of it is reported", () => {
    const states = (id: TrafficLane, items: IntegrationHealthItem[], kind: "failing" | "overdue" = "failing") =>
      trafficStates({ status: "live" }, [{ id, kind, site: items.length > 0 ? siteStatus("meadow.example", items) : null }], NOW)[id];
    const total = (lane: TrafficLane, state: ReturnType<typeof states>, days: string[] = []) =>
      read([{ lane: lane === "gsc" ? "bing-webmaster" : "gsc", trend: trend(range(1, 22)) }, { lane, trend: trend(days), ...state }]).fault;
    // Bing is asked for every product and refuses the ones its account does not list.
    const unlisted = states("bing-webmaster", [analytics("bing-daily", "failing", null)]);
    expect(total("bing-webmaster", unlisted)).toBeNull();
    expect(total("bing-webmaster", unlisted, range(1, 18))).toBe("Bing failing · last day Sep 18");
    expect(total("bing-webmaster", states("bing-webmaster", [analytics("bing-daily", "stale", null)], "overdue"))).toBeNull();
    expect(total("bing-webmaster", states("bing-webmaster", [analytics("bing-daily", "failing", "2026-09-19T12:00:00.000Z")]))).toBe("Bing failing");
    // A refused key fails every product; Google is asked only for the ones matched to it.
    for (const lane of ["bing-webmaster", "gsc"] as const) expect(total(lane, states(lane, []))).toBeNull();
    expect(total("gsc", states("gsc", [analytics("gsc-daily", "failing", null)]))).toBe("Search Console failing");
  });

  it("counts a failure once it has cost a day", () => {
    const ga4 = (kind: "failing" | "working" | "not-using" | "not-connected", lastSuccessAt: string | null, status = "live") =>
      trafficStates({ status }, [{ id: "ga4", kind, site: siteStatus("meadow.example", [
        analytics("ga4-daily", kind === "failing" ? "failing" : "healthy", lastSuccessAt), analytics("ga4-realtime", "healthy", "2026-09-23T14:59:00.000Z"),
      ]) }], NOW).ga4?.state;
    expect(ga4("failing", "2026-09-23T12:00:00.000Z")).toBe("just-failed");
    expect(ga4("failing", "2026-09-21T12:00:00.000Z")).toBe("failing");
    expect(ga4("working", "2026-09-01T12:00:00.000Z")).toBeUndefined();
    expect([ga4("failing", "2026-09-21T12:00:00.000Z", "retired"), ga4("not-using", null), ga4("not-connected", null)]).toEqual(["unused", "unused", "unused"]);
  });
});

describe("the problems behind a desk total", () => {
  const ga4: CardDataSource = { id: "ga4", label: "Google Analytics", state: "live", observedAt: null };
  const card = (id: string, days: string[], dataSources: CardDataSource[] = [ga4]) => ({ id, displayName: id, status: "live", dataSources, noNightlyReport: true, pulseReceivedAt: null,
    activeUsers: { series: days.map((t) => ({ t, v: 5 })), provisionalFrom: null, collectedAt: null, timeZoneChanges: [] } }) as unknown as AssetCard;
  const google = (items: IntegrationHealthItem[]): ConnectionReads => {
    const { credentials } = connected("google", "healthy");
    return { credentials, items };
  };
  const issues = (assets: AssetCard[], connections: ConnectionReads, unreadRevenue: UnreadRevenue[] = []) =>
    deskIssues({ assets, attention: [], connections, nowMs: NOW, portfolio: { unreadRevenue } }).map(({ key, line, assets: about }) => ({ key, line, about }));

  it("names a visitor source read too long ago, and a day of visitors it skipped", () => {
    const reads = google([
      analytics("ga4-daily", "stale", "2026-09-21T12:00:00.000Z"), analytics("ga4-realtime", "healthy", "2026-09-23T14:59:00.000Z"),
      analytics("ga4-daily", "healthy", "2026-09-23T12:00:00.000Z", "second.example"),
    ]);
    expect(issues([card("meadow.example", range(1, 20)), card("second.example", [...range(1, 9), ...range(11, 22)])], reads)).toEqual([
      { key: "traffic-ga4-overdue", line: "GA4 overdue", about: ["meadow.example"] },
      { key: "traffic-ga4-missing", line: "GA4 visitors missing for Sep 10", about: ["second.example"] },
    ]);
    expect(issues([card("meadow.example", range(1, 20)), card("second.example", range(1, 22))], NO_READS)).toEqual([]);
  });

  it("names a day Google Search Console skipped, unless nothing reads it", () => {
    const gsc = (state: CardDataSource["state"]): CardDataSource => ({ id: "gsc", label: "Google Search Console", state, observedAt: null });
    const short = (id: string, state: CardDataSource["state"] = "live", over: Partial<AssetCard> = {}) => ({ ...card(id, range(1, 22), [gsc(state)]), searchGaps: ["2026-09-10"], ...over }) as AssetCard;
    expect(issues([short("meadow.example"), short("second.example"), card("third.example", range(1, 22), [gsc("live")])], NO_READS))
      .toEqual([{ key: "traffic-gsc-missing", line: "Search Console missing for Sep 10", about: ["meadow.example", "second.example"] }]);
    expect(issues([short("meadow.example", "live", { status: "retired" })], NO_READS)).toEqual([]);
    expect(issues([short("meadow.example", "skipped")], NO_READS)).toEqual([]);
  });

  it("counts an archived product's days, and waits for none of them", () => {
    const window = { start: "2026-09-01", end: "2026-09-22" };
    const archived = { ...card("old.example", [...range(1, 9), ...range(11, 19)], []), status: "retired" } as AssetCard;
    const cards = [archived, card("meadow.example", range(20, 22))];
    expect(trafficCoverage(visitorSources(cards, NO_READS, NOW), window, "sum")).toEqual({ fault: null, note: null });
    expect(trafficCoverage(visitorSources(cards.slice(1), NO_READS, NOW), window, "sum").note).toBe("since Sep 20");
  });

  it("opens the provider for a source several products share", () => {
    const overdue = (assets: string[]) => ({ key: "traffic-ga4-overdue", severity: "warn" as const, assets, site: "", line: "", mark: "", since: null, conditions: [] });
    const cards = [card("meadow.example", []), card("second.example", [])];
    expect(issueDestination(overdue(["meadow.example"]), cards)).toBe("/assets/meadow.example/sources");
    expect(issueDestination(overdue(["meadow.example", "second.example"]), cards)).toBe("/integrations?provider=google");
    expect(issueDestination({ ...overdue(["meadow.example", "second.example"]), key: "revenue-mediavine-missing" }, cards)).toBe("/integrations?provider=mediavine");
  });

  it("names the source behind yesterday's dash when the month shown is another", () => {
    const { asset: _asset, product: _product, ...source } = unread({ through: "2026-08-30", due: "2026-08-31" });
    const earned = { ...card("meadow.example", []), wallDailyRevenue: { date: "2026-08-31", timeZone: "UTC", amountMinor: 900, complete: false, estimated: false, unread: [source] } } as AssetCard;
    expect(issues([earned], connected("mediavine", "failing"))).toEqual([{ key: "revenue-mediavine-failing", line: "Mediavine revenue failing — last day Aug 30", about: ["meadow.example"] }]);
    expect(issues([earned], connected("mediavine", "healthy"))).toEqual([]);
    // In the month shown it is one problem, not two.
    expect(issues([earned], connected("mediavine", "failing"), [unread()])).toHaveLength(1);
  });

  it("still lists Bing for a product its account does not list", () => {
    const { credentials } = connected("bing-webmaster", "healthy");
    const items = [{ ...analytics("bing-daily", "failing", null), provider: "bing-webmaster" }];
    expect(issues([card("meadow.example", range(1, 22), [{ id: "bing-webmaster", label: "Bing", state: "live", observedAt: null }])], { credentials, items }))
      .toMatchObject([{ line: "Bing collection failing", about: ["meadow.example"] }]);
  });

  it("names a source no dollar total adds", () => {
    expect(deskIssues({ assets: [card("meadow.example", [])], attention: [], connections: NO_READS, nowMs: NOW,
      portfolio: { unreadRevenue: [], unreadOtherRevenue: [unread({ late: false, gaps: ["2026-09-10"] })] } })).toMatchObject([{ line: "Mediavine revenue missing for Sep 10" }]);
  });

  it("lists a failing revenue connection once, whether or not it has cost a day", () => {
    const listed = (provider: string, state: IntegrationHealthItem["state"], lastSuccessAt: string | null, unreadRevenue: UnreadRevenue[], status = "live") =>
      issues([{ ...card("meadow.example", []), status } as AssetCard], connected(provider, state, lastSuccessAt), unreadRevenue).map(({ line }) => line);
    expect(listed("mediavine", "failing", "2026-09-20T10:00:00.000Z", [unread()])).toEqual(["Mediavine revenue failing — last day Sep 20"]);
    expect(listed("mediavine", "failing", "2026-09-23T10:00:00.000Z", [])).toEqual(["Mediavine collection failing"]);
    // Refused from its first run, so no revenue names it.
    expect(listed("stripe", "failing", null, [])).toEqual(["Stripe collection failing"]);
    expect(listed("stripe", "failing", null, [], "retired")).toEqual([]);
    // Payments are read, and the subscription report beside them is refused.
    const { credentials, items } = connected("stripe", "healthy");
    const report: IntegrationHealthItem = { ...connected("stripe", "failing").items![0]!, id: "report", capability: "stripe-subscriptions" };
    expect(issues([card("meadow.example", [])], { credentials, items: [...items!, report] })).toMatchObject([{ line: "Stripe collection failing" }]);
    // Late, it is listed once a day it owes is missing.
    expect(listed("mediavine", "stale", "2026-09-20T10:00:00.000Z", [unread()])).toEqual(["Mediavine revenue overdue — last day Sep 20"]);
    expect(listed("mediavine", "stale", "2026-09-22T10:00:00.000Z", [])).toEqual([]);
  });
});
