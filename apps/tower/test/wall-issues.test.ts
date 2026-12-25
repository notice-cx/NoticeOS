// @vitest-environment node
// What the Wall lists as broken: one ordered list that Needs attention states as
// sentences and a site row as one short mark.

import { describe, expect, it } from "vitest";
import type { CredentialSummary, IntegrationHealthItem } from "@noticeos/contract";
import { NO_READS, type ConnectionReads } from "@shared/connection-status";
import type { AssetCard, AttentionItem, CardDataSource } from "@shared/wall";
import { alertMark, needsYouRows, siteMark, wallIssues } from "@/lib/wall-issues";

const NOW = Date.parse("2026-09-22T19:30:00.000Z");
const MINUTE = 60_000;
const HOUR = 3_600_000;
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const ZERO = { currency: 'USD', revenue: 0, cost: 0, net: 0 };
const NO_TREND = { series: [], provisionalFrom: null, collectedAt: null, timeZoneChanges: [] };

function source(id: string, state: CardDataSource["state"] = "live"): CardDataSource {
  return { id, label: id, state, observedAt: ago(20 * MINUTE) };
}

function asset(id: string, displayName: string, over: Partial<AssetCard> = {}): AssetCard {
  return { netByMonthCurrency: 'USD',
    id, displayName, status: "live", senseOnly: false, worstSeverity: null, openError: 0, openWarn: 0,
    booked: ZERO, forecast: ZERO, netPeriod: "2026-09",
    pulseReceivedAt: ago(17 * HOUR), firstReportAt: ago(80 * 24 * HOUR), reportDays: 28,
    dataSources: [source("nightly-report"), source("ga4")],
    activeUsers: NO_TREND, searchClicks: NO_TREND, netByMonth: [], netByMonthProvisionalFrom: null,
    work: null, panelReview: null, latestPanelDate: null,
    ...over,
  };
}

let nextId = 100;
function alert(over: Partial<AttentionItem>): AttentionItem {
  nextId += 1;
  return {
    id: nextId, asset: "meadow.example", assetDisplayName: "Meadow Board", severity: "warn", kind: "anomaly",
    message: "19 in last24h", firedAt: ago(2 * HOUR), metric: "plansSaved", ruleId: "flow-poisson-low",
    ruleInputs: { metric: "plansSaved", observed: 19, baselinePerDay: 58.2, alpha: 0.01, pLowerTail: 0.000004 },
    correlatedChanges: [], occurrences: 1, firstFiredAt: ago(2 * HOUR),
    ...over,
  };
}

const homeDown = (asset: string, name: string, minutesAgo: number) =>
  alert({
    asset, assetDisplayName: name, severity: "error", ruleId: "hygiene-home-unreachable", metric: "home",
    message: "home page did not serve", ruleInputs: { url: `https://${asset}/`, http_status: 503 },
    firedAt: ago(minutesAgo * MINUTE), firstFiredAt: ago(minutesAgo * MINUTE),
  });

const neverReported = (members: [string, string][]) =>
  alert({
    asset: members[0]![0], assetDisplayName: members[0]![1], severity: "error", ruleId: "ingest-freshness",
    metric: "pulse", message: "no pulse ever received", ruleInputs: { rule: "ingest-freshness", state: "never-reported" },
    firstFiredAt: ago(20 * 24 * HOUR), occurrences: members.length,
    members: members.map(([id, name], index) => ({ id: 500 + index, asset: id, assetDisplayName: name, firedAt: ago(20 * 24 * HOUR) })),
  });

const SITES = [asset("meadow.example", "Meadow Board"), asset("northwind.example", "Northwind"), asset("acorn.example", "Acorn Atlas")];

describe("the Wall's issue list", () => {
  it("alerts calendar failures, warns on partial reads, and stays quiet while loading", () => {
    const input = { assets: [], attention: [], connections: NO_READS, nowMs: NOW };
    expect(wallIssues({ ...input, calendarState: "failed" })).toEqual([
      expect.objectContaining({ key: "calendar-read", severity: "error", site: "Calendar", assets: [] }),
    ]);
    expect(wallIssues({ ...input, calendarState: "partial" })).toEqual([
      expect.objectContaining({ key: "calendar-read", severity: "warn" }),
    ]);
    expect(wallIssues({ ...input, calendarState: "loading" })).toEqual([]);
    expect(wallIssues({ ...input, calendarState: "retrying" })).toEqual([]);
    expect(wallIssues(input)).toEqual([]);
  });
  it("puts errors before warnings and the newest first within each", () => {
    const issues = wallIssues({
      assets: SITES,
      attention: [alert({}), homeDown("acorn.example", "Acorn Atlas", 25), homeDown("northwind.example", "Northwind", 90)],
      connections: NO_READS,
      nowMs: NOW,
    });
    expect(issues.map((issue) => [issue.severity, issue.site])).toEqual([
      ["error", "Acorn Atlas"],
      ["error", "Northwind"],
      ["warn", "Meadow Board"],
    ]);
    expect(issues[0]).toMatchObject({ line: expect.stringContaining("Home page"), mark: "Home page down" });
  });

  it("keeps a multi-asset alert as one row about every asset it names", () => {
    const issues = wallIssues({
      assets: SITES,
      attention: [neverReported([["northwind.example", "Northwind"], ["acorn.example", "Acorn Atlas"]])],
      connections: NO_READS,
      nowMs: NOW,
    });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      site: "2 products",
      assets: ["northwind.example", "acorn.example"],
      mark: "Report alert",
      conditions: ["open-flags"],
    });
    expect(siteMark(issues, "acorn.example")).toEqual({ severity: "error", label: "Report alert", more: 0 });
  });

  it("shows the top three and counts the rest", () => {
    const issues = wallIssues({
      assets: SITES,
      attention: [alert({}), alert({ firedAt: ago(HOUR), firstFiredAt: ago(HOUR) }), homeDown("northwind.example", "Northwind", 10), homeDown("acorn.example", "Acorn Atlas", 5)],
      connections: NO_READS,
      nowMs: NOW,
    });
    const rows = needsYouRows(issues);
    expect(rows.total).toBe(4);
    expect(rows.shown.map((issue) => issue.site)).toEqual(["Acorn Atlas", "Northwind", "Meadow Board"]);
  });

  it("names a rollback failure as its own condition", () => {
    const issues = wallIssues({
      assets: SITES,
      attention: [alert({ severity: "error", ruleId: "watch-window-closed", metric: "clicks", ruleInputs: { outcome: "kill_confirmed" } })],
      connections: NO_READS,
      nowMs: NOW,
    });
    expect(issues[0]).toMatchObject({ mark: "Revert decision", conditions: ["open-flags", "rollback-failure"] });
  });

  it("marks a late nightly report, unless an alert already says so", () => {
    const late = asset("ferns.example", "Fern Index", { pulseReceivedAt: ago(62 * HOUR) });
    const alone = wallIssues({ assets: [late], attention: [], connections: NO_READS, nowMs: NOW });
    expect(alone).toEqual([
      expect.objectContaining({ severity: "warn", site: "Fern Index", mark: "Report late", line: "No nightly report in 62h" }),
    ]);
    const flagged = wallIssues({
      assets: [late],
      attention: [alert({ asset: "ferns.example", assetDisplayName: "Fern Index", ruleId: "ingest-freshness", metric: "pulse", ruleInputs: { rule: "ingest-freshness", state: "stale", ageHours: 62, thresholdHours: 48 } })],
      connections: NO_READS,
      nowMs: NOW,
    });
    expect(flagged.map((issue) => issue.mark)).toEqual(["Report late"]);
    expect(flagged[0]?.key.startsWith("alert-")).toBe(true);
  });

  it("never marks an asset that declared it sends no nightly report for a missing one", () => {
    const declared = asset("acorn.example", "Acorn Atlas", { noNightlyReport: true, pulseReceivedAt: ago(9 * 24 * HOUR) });
    const issues = wallIssues({
      assets: [asset("northwind.example", "Northwind"), declared],
      attention: [
        alert({ asset: "acorn.example", assetDisplayName: "Acorn Atlas", ruleId: "ingest-freshness", metric: "pulse", ruleInputs: { state: "stale" } }),
        neverReported([["northwind.example", "Northwind"], ["acorn.example", "Acorn Atlas"]]),
      ],
      connections: NO_READS,
      nowMs: NOW,
    });
    expect(siteMark(issues, "acorn.example")).toBeNull();
    // The group keeps the member that does owe a report, and says so of it alone.
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ site: "Northwind", assets: ["northwind.example"] });
  });

  it("counts nothing about a retired asset: its own alerts, its share of a group, its late report", () => {
    const retired = asset("acorn.example", "Acorn Atlas", { status: "retired", pulseReceivedAt: ago(9 * 24 * HOUR) });
    const issues = wallIssues({
      assets: [asset("meadow.example", "Meadow Board"), asset("northwind.example", "Northwind"), retired],
      attention: [
        homeDown("acorn.example", "Acorn Atlas", 30),
        homeDown("meadow.example", "Meadow Board", 20),
        neverReported([["acorn.example", "Acorn Atlas"], ["northwind.example", "Northwind"]]),
      ],
      connections: NO_READS,
      nowMs: NOW,
    });
    expect(issues.map((issue) => issue.assets)).toEqual([["meadow.example"], ["northwind.example"]]);
    // The group narrowed to its one watched member names that site.
    expect(issues[1]).toMatchObject({ site: "Northwind" });
    expect(siteMark(issues, "acorn.example")).toBeNull();
  });

  it("marks a failing source by its short name, once for every asset it fails on", () => {
    const credential: CredentialSummary = {
      provider: "google", source: "store", fields: [], assetsHeld: [], missingFields: [], auth: null, metadata: null,
      keyVersion: 1, createdAt: ago(40 * 24 * HOUR), updatedAt: ago(40 * 24 * HOUR), lastUsedAt: ago(HOUR), lastOkAt: ago(HOUR), lastError: null,
    };
    const failing = (asset: string): IntegrationHealthItem => ({
      id: `ga4-${asset}`, provider: "google", capability: "ga4-daily", label: "Analytics daily reports", asset, detail: null, report: null, reportDate: null,
      state: "failing", lastAttemptAt: ago(10 * MINUTE), lastSuccessAt: ago(3 * HOUR), nextAttemptAt: null,
      failure: "access", code: "access", action: "Review.", coverage: "monitored",
    });
    const connections: ConnectionReads = {
      credentials: new Map([["google", credential]]),
      items: [failing("northwind.example"), failing("acorn.example")],
    };
    const issues = wallIssues({ assets: SITES, attention: [], connections, nowMs: NOW });
    expect(issues).toEqual([
      expect.objectContaining({ severity: "error", site: "2 products", line: "GA4 collection failing", mark: "GA4 failing", since: null }),
    ]);
    expect(siteMark(issues, "northwind.example")).toEqual({ severity: "error", label: "GA4 failing", more: 0 });
    expect(siteMark(issues, "meadow.example")).toBeNull();
  });

  it("lists a failed comparison separately even when another asset's live traffic fails", () => {
    const credential: CredentialSummary = {
      provider: "google", source: "store", fields: [], assetsHeld: [], missingFields: [], auth: null, metadata: null,
      keyVersion: 1, createdAt: ago(HOUR), updatedAt: ago(HOUR), lastUsedAt: ago(HOUR), lastOkAt: ago(HOUR), lastError: null,
    };
    const reading = (asset: string, capability: string, failure: IntegrationHealthItem["failure"] = null): IntegrationHealthItem => ({
      id: `${capability}:${asset}`, provider: "google", capability, label: capability, asset,
      detail: null, report: null, reportDate: null, state: failure ? "failing" : "healthy", lastAttemptAt: ago(MINUTE),
      lastSuccessAt: ago(HOUR), nextAttemptAt: null, failure,
      code: null, action: "Review.", coverage: "monitored",
    });
    const connections: ConnectionReads = {
      credentials: new Map([["google", credential]]),
      items: [
        reading("northwind.example", "ga4-realtime"),
        reading("northwind.example", "ga4-comparison", "incomplete-report"),
        reading("acorn.example", "ga4-realtime", "access"),
        reading("acorn.example", "ga4-comparison", "access"),
      ],
    };
    const issues = wallIssues({ assets: SITES, attention: [], connections, nowMs: NOW });
    expect(issues.map(({ line, assets }) => ({ line, assets }))).toEqual([
      { line: "Activity comparison failing", assets: ["northwind.example", "acorn.example"] },
      { line: "GA4 collection failing", assets: ["acorn.example"] },
    ]);
    expect(siteMark(issues, "northwind.example")).toEqual({ severity: "error", label: "Activity comparison failing", more: 0 });
  });

  it("gives an asset one mark for its worst, newest problem and counts the rest", () => {
    const issues = wallIssues({
      assets: SITES,
      attention: [alert({ asset: "acorn.example", assetDisplayName: "Acorn Atlas" }), homeDown("acorn.example", "Acorn Atlas", 25)],
      connections: NO_READS,
      nowMs: NOW,
    });
    expect(siteMark(issues, "acorn.example")).toEqual({ severity: "error", label: "Home page down", more: 1 });
    expect(siteMark(issues, "meadow.example")).toBeNull();
  });

  it("derives the mark from a flow metric or a security rule", () => {
    expect(alertMark(alert({}))).toBe("Plans saved low");
    expect(alertMark(alert({ ruleId: "hygiene-security-headers" }))).toBe("Headers changed");
    expect(alertMark(alert({ ruleId: "search-review-missing" }))).toBe("Review missing");
  });
});
