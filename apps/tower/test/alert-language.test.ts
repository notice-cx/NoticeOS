// @vitest-environment node
// The translation layer's contract: a stored alert (rule_id + rule_inputs +
// the rule's own message) becomes a sentence an operator can act on. Every
// case is a real rule_inputs shape as workers/ingest persists it.

import { describe, expect, it } from "vitest";
import type { AnnotationItem } from "@shared/annotations";
import {
  CORRELATION_WINDOW_HOURS,
  changesLabel,
  correlateChanges,
  humanizeMetric,
  pullFailureCause,
  translateAlert,
  type AlertFacts,
} from "@shared/alert-language";

/** Everything the headline must never contain: the rule's arithmetic. */
function assertNoStatistics(text: string) {
  expect(text).not.toMatch(/avg7d|P\(<=|pLowerTail|lambda|alpha|last24h|baselinePerDay/i);
}

describe("humanizeMetric — envelope names become words", () => {
  it("splits camelCase and lowercases", () => {
    expect(humanizeMetric("plansSaved")).toBe("plans saved");
    expect(humanizeMetric("ledgerRows")).toBe("ledger rows");
    expect(humanizeMetric("receiptVisits")).toBe("receipt visits");
  });

  it("leaves a single lowercase word alone", () => {
    expect(humanizeMetric("signups")).toBe("signups");
    expect(humanizeMetric("feedback")).toBe("feedback");
  });

  it("keeps acronym runs readable and normalizes separators", () => {
    expect(humanizeMetric("gscURLClicks")).toBe("gsc url clicks");
    expect(humanizeMetric("food_log")).toBe("food log");
  });
});

describe("flow-poisson-low — the single-day drop", () => {
  const signups: AlertFacts = {
    ruleId: "flow-poisson-low",
    metric: "signups",
    message: "22 in last24h (avg7d 39.3, P(<=22)~=0.0020)",
    ruleInputs: {
      metric: "signups",
      observed: 22,
      baselinePerDay: 39.285714285714285,
      alpha: 0.01,
      minBaselinePerDay: 3,
      windowHours: 24,
      lambda: 39.285714285714285,
      pLowerTail: 0.001958382423585121,
    },
  };

  it("leads with what happened and its magnitude, rounded to what you'd say out loud", () => {
    const a = translateAlert(signups);
    expect(a.headline).toBe("Signups well below normal — 22 vs ~39/day");
    assertNoStatistics(a.headline);
  });

  it("offers no next step for a plain drop — an invented one would be noise", () => {
    expect(translateAlert(signups).hint).toBeUndefined();
  });

  it("moves the statistics into evidence, as labels and values", () => {
    const a = translateAlert(signups);
    expect(a.evidence.map((e) => e.source)).toEqual([
      "Arrived",
      "Normal · 7-day average",
      "Chance if nothing changed",
    ]);
    expect(a.evidence[0]!.detail).toBe("22 in 24h");
    expect(a.evidence[1]!.detail).toBe("39.3/day");
    expect(a.evidence[2]!.detail).toBe("0.2% · fires below 1%");
  });

  it("names the matching-weekday baseline when central history supplied it", () => {
    const a = translateAlert({
      ...signups,
      ruleInputs: {
        ...signups.ruleInputs,
        baselineSource: "same-weekday-4w",
        baselineComparisonDates: [
          "2026-06-28",
          "2026-06-21",
          "2026-06-14",
          "2026-06-07",
        ],
      },
    });
    expect(a.evidence[1]!.source).toBe("Normal · same weekday");
    expect(a.evidence[1]!.detail).not.toContain("7 days");
    expect(a.evidence[1]!.detail).toBe("39.3/day · 2026-06-28, 2026-06-21, 2026-06-14, 2026-06-07");
  });

  it("keeps every evidence note supporting, so the glyph never restates severity", () => {
    expect(translateAlert(signups).evidence.every((e) => e.polarity === "supporting")).toBe(true);
  });

  it("a zero on an active baseline is its own sentence, with a next step", () => {
    const a = translateAlert({
      ruleId: "flow-poisson-low",
      metric: "plansSaved",
      message: "0 in last24h (avg7d 6.5, P(<=0)~=0.0015)",
      ruleInputs: { metric: "plansSaved", observed: 0, baselinePerDay: 6.5, alpha: 0.01, pLowerTail: 0.0015034 },
    });
    expect(a.headline).toBe("Plans saved hit zero — normally ~7/day");
    expect(a.hint).toBe("flow may be broken");
  });

  it("never rounds a sub-1 baseline down to zero — that would read as 'normally nothing'", () => {
    const a = translateAlert({
      ruleId: "flow-poisson-low",
      metric: "signups",
      message: "0 in last24h",
      ruleInputs: { metric: "signups", observed: 0, baselinePerDay: 0.43 },
    });
    expect(a.headline).toBe("Signups hit zero — normally ~0.4/day");
  });

  it("falls back to the stored message when the inputs are unusable", () => {
    const a = translateAlert({
      ruleId: "flow-poisson-low",
      metric: "signups",
      message: "22 in last24h (avg7d 39.3)",
      ruleInputs: null,
    });
    expect(a.headline).toBe("Signups — 22 in last24h (avg7d 39.3)");
  });
});

describe("flow-lowvol-window — the multi-day window", () => {
  const ledgerRows: AlertFacts = {
    ruleId: "flow-lowvol-window",
    metric: "ledgerRows",
    message: "0 in last72h (baseline 7.3, P(<=0)~=0.00069)",
    ruleInputs: {
      metric: "ledgerRows",
      windowObserved: 0,
      baselinePerDay: 2.4285714285714284,
      alpha: 0.01,
      windowHours: 72,
      lambda: 7.285714285714285,
      windowDays: 3,
      pLowerTail: 0.0006852585910790803,
    },
  };

  it("names the window in days and the baseline per day", () => {
    const a = translateAlert(ledgerRows);
    expect(a.headline).toBe("Ledger rows hit zero — none in 3 days, normally ~2/day");
    assertNoStatistics(a.headline);
  });

  it("states the pooled window's expected count — the skeptic's first question", () => {
    const a = translateAlert(ledgerRows);
    const why = a.evidence.find((e) => e.source === "Expected in 3-day window");
    expect(why?.detail).toBe("~7 · low volume, days pooled");
  });

  it("counts a non-zero window against the same per-day baseline", () => {
    const a = translateAlert({
      ...ledgerRows,
      ruleInputs: { ...ledgerRows.ruleInputs, windowObserved: 1 },
    });
    expect(a.headline).toBe("Ledger rows well below normal — 1 in 3 days, normally ~2/day");
    expect(a.hint).toBeUndefined();
  });

  it("states a window that isn't whole days in hours", () => {
    const a = translateAlert({
      ...ledgerRows,
      ruleInputs: { ...ledgerRows.ruleInputs, windowHours: 36, windowObserved: 0 },
    });
    expect(a.headline).toBe("Ledger rows hit zero — none in 36h, normally ~2/day");
  });
});

describe("flow-pct-drop — the percentage tripwire", () => {
  it("leads with the drop and the two numbers behind it", () => {
    const a = translateAlert({
      ruleId: "flow-pct-drop",
      metric: "items",
      message: "30 in last24h is 33% below avg7d 42.6",
      ruleInputs: {
        metric: "items",
        observed: 30,
        baselinePerDay: 42.6,
        minDropFraction: 0.3,
        minAbsoluteCount: 5,
        dropFraction: 0.3286,
      },
    });
    expect(a.headline).toBe("Items down 33% — 30 vs ~43/day");
    assertNoStatistics(a.headline);
    expect(a.evidence.find((e) => e.source === "Drop")?.detail).toBe("33% · fires at 30%+");
  });

  it("uses the zero sentence when the drop bottomed out", () => {
    const a = translateAlert({
      ruleId: "flow-pct-drop",
      metric: "items",
      message: "0 in last24h is 100% below avg7d 42.6",
      ruleInputs: { metric: "items", observed: 0, baselinePerDay: 42.6, dropFraction: 1 },
    });
    expect(a.headline).toBe("Items hit zero — normally ~43/day");
    expect(a.hint).toBe("flow may be broken");
  });
});

describe("ingest-freshness — the report that never arrived", () => {
  const stale: AlertFacts = {
    ruleId: "ingest-freshness",
    metric: "pulse",
    message: "no pulse in 41h (> 36h threshold)",
    ruleInputs: {
      rule: "ingest-freshness",
      lastReceivedAt: "2026-07-24T03:04:00.000Z",
      thresholdHours: 36,
      ageHours: 41,
      evaluatedAt: "2026-07-25T20:00:00.000Z",
    },
  };

  it("says it in the lexicon's words (pulse → nightly report), with a next step", () => {
    const a = translateAlert(stale);
    expect(a.headline).toBe("No nightly report in 41h");
    expect(a.headline).not.toContain("pulse");
    expect(a.hint).toBe("reporting may have stopped");
  });

  it("hangs the threshold and the last accepted report on the evidence, dated", () => {
    const a = translateAlert(stale);
    const last = a.evidence.find((e) => e.source === "Last report accepted")!;
    expect(last.at).toBe("2026-07-24T03:04:00.000Z");
    expect(a.evidence.find((e) => e.source === "Fires after")?.detail).toBe("36h without a report");
  });

  // A flag that fired despite dark-hour credit carries osDarkHours, and the
  // surface reads the exculpation without re-litigating the decision.
  const staleAcrossOutage: AlertFacts = {
    ruleId: "ingest-freshness",
    metric: "pulse",
    message: "no pulse in 80h (> 48h threshold) · OS offline 10h",
    ruleInputs: {
      rule: "ingest-freshness",
      lastReceivedAt: "2026-08-07T02:30:00.000Z",
      thresholdHours: 48,
      ageHours: 80,
      osDarkHours: 10,
      evaluatedAt: "2026-08-10T10:30:00.000Z",
    },
  };

  it("credits the OS's own outage against the asset, as the one row that argues back", () => {
    const a = translateAlert(staleAcrossOutage);
    expect(a.headline).toBe("No nightly report in 80h");
    const dark = a.evidence.find((e) => e.source === "OS offline, not counted")!;
    expect(dark.polarity).toBe("against");
    expect(dark.detail).toBe("10h of 80h · 70h unexplained");
    // The mitigation is the evidence row, whose "against" polarity turns the
    // panel's glyph amber.
    expect(a.hint).toBe("reporting may have stopped");
  });

  it("carries no offline row when the store evidenced no outage", () => {
    const a = translateAlert(stale);
    expect(a.evidence.find((e) => e.source === "OS offline, not counted")).toBeUndefined();
    expect(a.evidence.every((e) => e.polarity === "supporting")).toBe(true);
    expect(a.hint).toBe("reporting may have stopped");
  });

  // The same rule also fires for an asset that has never reported. It has no
  // age to state, and the fix is a different one.
  const neverReported: AlertFacts = {
    ruleId: "ingest-freshness",
    metric: "pulse",
    message: "no pulse ever received (registered 2026-07-05T00:00:00.000Z)",
    ruleInputs: {
      rule: "ingest-freshness",
      state: "never-reported",
      lastReceivedAt: null,
      registeredAt: "2026-07-05T00:00:00.000Z",
      thresholdHours: 36,
      sinceRegistrationHours: 60,
      evaluatedAt: "2026-07-07T12:00:00.000Z",
    },
  };

  it("separates 'never arrived' from 'stopped arriving' — different lane, different fix", () => {
    const a = translateAlert(neverReported);
    expect(a.headline).toBe("No nightly report has EVER arrived");
    expect(a.headline).not.toContain("pulse");
    expect(a.hint).toBe("reporting may never have been wired up");
  });

  it("dates the obligation from registration, since there is no last report to cite", () => {
    const a = translateAlert(neverReported);
    expect(a.evidence.find((e) => e.source === "Last report accepted")).toBeUndefined();
    expect(a.evidence.find((e) => e.source === "Registered, never reported")?.at).toBe(
      "2026-07-05T00:00:00.000Z",
    );
  });

  // Four assets that have never reported are one fact about the portfolio,
  // not four sentences to read.
  const members = [
    { assetDisplayName: "Fern Index" },
    { assetDisplayName: "Puffin Post" },
    { assetDisplayName: "Acorn Atlas" },
    { assetDisplayName: "Pebble Works" },
  ];

  it("states a cross-asset group once, with the count spelled out", () => {
    const a = translateAlert({ ...neverReported, members });
    expect(a.headline).toBe("Four assets have no nightly reports");
    expect(a.hint).toBe("their nightly reporting may never have been wired up");
  });

  it("spells the count to nine and uses digits past it", () => {
    const nine = translateAlert({
      ...neverReported,
      members: Array.from({ length: 9 }, (_, i) => ({ assetDisplayName: `A${i}` })),
    });
    const ten = translateAlert({
      ...neverReported,
      members: Array.from({ length: 10 }, (_, i) => ({ assetDisplayName: `A${i}` })),
    });
    expect(nine.headline).toBe("Nine assets have no nightly reports");
    expect(ten.headline).toBe("10 assets have no nightly reports");
  });

  it("names the assets in evidence and drops the representative's registration date", () => {
    const a = translateAlert({ ...neverReported, members });
    // A registration date belongs to one asset; printing the representative's
    // beside a plural headline would attribute it to all four.
    expect(a.evidence.find((e) => e.source === "Registered, never reported")).toBeUndefined();
    expect(a.evidence.find((e) => e.source === "Assets with no nightly reports")?.detail).toBe(
      "Fern Index, Puffin Post, Acorn Atlas, Pebble Works",
    );
  });

  it("keeps the singular sentence for a group of one — no plural over one asset", () => {
    const a = translateAlert({ ...neverReported, members: [{ assetDisplayName: "Fern Index" }] });
    expect(a.headline).toBe("No nightly report has EVER arrived");
  });
});

describe("asset-pull-failed — the fetch the OS could not make", () => {
  const base = {
    ruleId: "asset-pull-failed",
    metric: null,
    message: "pull failed: 401 unauthorized — token expired",
  };

  it("counts the nights it has been failing and names the latest cause", () => {
    const a = translateAlert({
      ...base,
      ruleInputs: {
        rule: "asset-pull-failed",
        url: "https://northwind.example/api/os/report",
        status: 401,
        error: "401 unauthorized — token expired",
        providerError: "unauthorized",
        providerMessage: "token expired",
        failureCount: 5,
        lastFailedAt: "2026-07-25T02:30:00.000Z",
      },
    });
    expect(a.headline).toBe("Nightly report fetch failing 5 nights — latest: 401 unauthorized");
    expect(a.hint).toBe("the fetch credentials may have expired");
    expect(a.evidence.find((e) => e.source === "Failed fetches")?.detail).toBe("5 since the first");
    expect(a.evidence.find((e) => e.source === "Endpoint")?.detail).toBe("https://northwind.example/api/os/report");
  });

  it("reads as a single failure on the first night", () => {
    const a = translateAlert({
      ...base,
      message: "pull failed: non-200 response (503)",
      ruleInputs: {
        rule: "asset-pull-failed",
        url: "https://northwind.example/api/os/report",
        status: 503,
        error: "non-200 response (503)",
        failureCount: 1,
        lastFailedAt: "2026-07-25T02:30:00.000Z",
      },
    });
    expect(a.headline).toBe("Nightly report fetch failed — non-200 response (503)");
    expect(a.hint).toBe("the asset's endpoint is erroring");
    expect(a.evidence.some((e) => e.source === "Failed fetches")).toBe(false);
  });

  it("reads a missing status as unreachable rather than inventing one", () => {
    const a = translateAlert({
      ...base,
      message: "pull failed: fetch failed",
      ruleInputs: {
        rule: "asset-pull-failed",
        url: "https://northwind.example/api/os/report",
        status: null,
        error: "fetch failed",
        failureCount: 2,
        lastFailedAt: "2026-07-25T02:30:00.000Z",
      },
    });
    expect(a.headline).toBe("Nightly report fetch failing 2 nights — latest: fetch failed");
    expect(a.hint).toBe("the endpoint may be unreachable");
  });

  // Each failed night is a stored reading; the Evidence lists them.
  it("lists each stored night in the response's own words, newest first, instead of the latest alone", () => {
    const night = (at: string, status: number, error: string, providerError?: string) => ({
      at,
      message: `pull failed: ${error}`,
      ruleInputs: { rule: "asset-pull-failed", status, error, ...(providerError ? { providerError } : {}) },
    });
    const readings = [
      night("2026-07-25T02:30:00.000Z", 401, "401 unauthorized — token expired", "unauthorized"),
      night("2026-07-24T02:30:00.000Z", 503, "503 unconfigured — set CF_ACCOUNT_ID", "unconfigured"),
    ];
    const a = translateAlert({
      ...base,
      readings,
      ruleInputs: {
        rule: "asset-pull-failed",
        url: "https://northwind.example/api/os/report",
        status: 401,
        error: "401 unauthorized — token expired",
        providerError: "unauthorized",
        failureCount: 2,
        lastFailedAt: "2026-07-25T02:30:00.000Z",
      },
    });
    expect(a.headline).toBe("Nightly report fetch failing 2 nights — latest: 401 unauthorized");
    expect(a.evidence.filter((e) => e.source === "Failed fetch")).toEqual([
      { polarity: "supporting", source: "Failed fetch", detail: "401 unauthorized — token expired", at: "2026-07-25T02:30:00.000Z" },
      { polarity: "supporting", source: "Failed fetch", detail: "503 unconfigured — set CF_ACCOUNT_ID", at: "2026-07-24T02:30:00.000Z" },
    ]);
    expect(a.evidence.some((e) => e.source === "Latest response")).toBe(false);
  });

  it("names a night's cause the same way on the alert and on the asset's list", () => {
    expect(pullFailureCause({ status: 401, providerError: "unauthorized", error: "401 unauthorized — x" })).toBe("401 unauthorized");
    expect(pullFailureCause({ status: 502, error: "non-200 response (502): gateway" })).toBe("non-200 response (502): gateway");
    expect(pullFailureCause({ status: 504 })).toBe("HTTP 504");
    expect(pullFailureCause(null)).toBeNull();
  });
});

describe("asset-declared — the asset's own words", () => {
  it("translates Northwind's bounded poisson signature and keeps every number as evidence", () => {
    const a = translateAlert({
      ruleId: "asset-declared",
      metric: "apiRequests",
      message: "last24h 51 vs avg7d 86.4 (rule poisson-24h, P<=0.000026)",
      ruleInputs: {
        source: "envelope",
        severity: "warn",
        kind: "anomaly",
        metric: "apiRequests",
        msg: "last24h 51 vs avg7d 86.4 (rule poisson-24h, P<=0.000026)",
      },
    });

    expect(a.headline).toBe("Api requests well below normal — 51 vs ~86/day");
    assertNoStatistics(a.headline);
    expect(a.evidence.map((row) => row.source)).toEqual([
      "Arrived",
      "Normal · asset's 7-day average",
      "Asset's own rule · poisson-24h",
    ]);
    expect(a.evidence[0]!.detail).toBe("51 in 24h");
    expect(a.evidence[1]!.detail).toBe("86.4/day");
    expect(a.evidence[2]!.detail).toContain("P≤0.000026");
  });

  it("keeps scientific-notation probability exact instead of rounding it to zero", () => {
    const a = translateAlert({
      ruleId: "asset-declared",
      metric: "apiRequests",
      message: "last24h 35 vs avg7d 84.0 (rule poisson-24h, P<=1.2e-9)",
      ruleInputs: {
        metric: "apiRequests",
        msg: "last24h 35 vs avg7d 84.0 (rule poisson-24h, P<=1.2e-9)",
      },
    });
    expect(a.headline).toBe("Api requests well below normal — 35 vs ~84/day");
    expect(a.evidence[2]!.detail).toContain("P≤1.2e-9");
    expect(a.evidence[2]!.detail).toContain("less than 0.01%");
  });

  it("passes the asset's sentence through untouched", () => {
    const a = translateAlert({
      ruleId: "asset-declared",
      metric: "signups",
      message: "4300 signups",
      ruleInputs: { source: "envelope", severity: "info", kind: "milestone", metric: "signups", msg: "4300 signups" },
    });
    expect(a.headline).toBe("4300 signups");
    expect(a.hint).toBeUndefined();
    expect(a.evidence[0]!.source).toBe("Raised by");
    expect(a.evidence[0]!.detail).toBe("the asset's own nightly report · no statistics attached");
  });

  it("does not half-parse a malformed or different asset declaration", () => {
    const a = translateAlert({
      ruleId: "asset-declared",
      metric: "apiRequests",
      message: "last24h unclear vs avg7d 86.4 (rule poisson-24h)",
      ruleInputs: null,
    });
    expect(a.headline).toBe(
      "last24h unclear vs avg7d 86.4 (rule poisson-24h)",
    );
    expect(a.evidence).toHaveLength(1);
    expect(a.evidence[0]!.source).toBe("Raised by");
  });
});

describe("hygiene failures — the check result, not its collector vocabulary", () => {
  it("turns a blocked home-page check into a short decision and keeps the URL in evidence", () => {
    const a = translateAlert({
      ruleId: "hygiene-home-unreachable",
      metric: "html-depth",
      message: "home page did not serve: https://northwind.example/ answered HTTP 403",
      ruleInputs: {
        rule: "hygiene-home-unreachable",
        check: "html-depth",
        occurrences: 2,
        lastObservedAt: "2026-08-05T04:00:00.040Z",
        url: "https://northwind.example/",
        http_status: 403,
        error: "non-200 response (403)",
      },
    });
    expect(a.headline).toBe("Home page check failed — HTTP 403");
    expect(a.hint).toBe("the asset may be blocking the checker");
    expect(a.headline).not.toMatch(/html depth|https?:/i);
    expect(a.evidence.find((row) => row.source === "URL checked")?.detail).toBe(
      "https://northwind.example/",
    );
    expect(a.evidence.find((row) => row.source === "Checks in a row")?.detail).toBe("2");
  });

  it("names a missing sitemap without printing its URL in the headline", () => {
    const a = translateAlert({
      ruleId: "hygiene-sitemap",
      metric: "sitemap",
      message:
        "sitemap unreachable at https://puffin.example/sitemap.xml (non-200 response (404))",
      ruleInputs: {
        rule: "hygiene-sitemap",
        check: "sitemap",
        occurrences: 4,
        url: "https://puffin.example/sitemap.xml",
        http_status: 404,
        error: "non-200 response (404)",
      },
    });
    expect(a.headline).toBe("Sitemap check failed — HTTP 404");
    expect(a.hint).toBe("the sitemap may be missing or moved");
    expect(a.headline).not.toContain("puffin.example");
  });

  // A success status quoted beside the word FAILED reads as a contradiction:
  // the sitemap answered; it just was not a sitemap.
  it("never quotes a success status beside the word failed", () => {
    const a = translateAlert({
      ruleId: "hygiene-sitemap",
      metric: "sitemap",
      message:
        "sitemap at https://northwind.example/sitemap.xml is not parseable XML (no <urlset>/<sitemapindex> root)",
      ruleInputs: {
        rule: "hygiene-sitemap",
        check: "sitemap",
        reason: "unparseable",
        url: "https://northwind.example/sitemap.xml",
        http_status: 200,
        content_type: "text/html; charset=utf-8",
        bytes: 41_233,
      },
    });
    expect(a.headline).toBe("Sitemap returned 200 but did not parse");
    expect(a.headline).not.toContain("failed");
    expect(a.hint).toBe("the URL may be serving a page instead of XML");
  });

  it("says what a 200 sitemap actually did wrong, per stored reason", () => {
    const collapsed = translateAlert({
      ruleId: "hygiene-sitemap",
      metric: "sitemap",
      message: "sitemap URL count collapsed: 12 URLs vs 4200 on 2026-08-30",
      ruleInputs: {
        rule: "hygiene-sitemap",
        reason: "count-collapse",
        url: "https://northwind.example/sitemap.xml",
        http_status: 200,
        urls: 12,
        previous_urls: 4200,
      },
    });
    expect(collapsed.headline).toBe("Sitemap shrank to 12 URLs — was 4,200");
    expect(collapsed.hint).toBe("Resolve accepts this size if the reduction was intentional");

    const children = translateAlert({
      ruleId: "hygiene-sitemap",
      metric: "sitemap",
      message: "sitemap index points at 2 child sitemap(s) that could not be read",
      ruleInputs: {
        rule: "hygiene-sitemap",
        reason: "child-unreachable",
        url: "https://northwind.example/sitemap.xml",
        http_status: 200,
        children_failed: ["https://northwind.example/sitemap-1.xml", "https://northwind.example/sitemap-2.xml"],
      },
    });
    expect(children.headline).toBe("Sitemap index has 2 child sitemaps the OS could not read");
    expect(children.headline).not.toContain("HTTP 200");
    // The unreadable children are a value, not the stored sentence.
    expect(children.evidence).toContainEqual(
      expect.objectContaining({ source: "First unreadable", detail: "https://northwind.example/sitemap-1.xml · +1 more" }),
    );
  });
});

// The store keeps a short headline with its values, and the row draws the
// figures as label · value evidence.
describe("asset checks and quota — a headline and its values, never the rule's sentence", () => {
  const AT = "2026-09-06T04:30:00.000Z";

  it("hygiene-html-depth: the words served against the median", () => {
    const a = translateAlert({
      ruleId: "hygiene-html-depth",
      metric: "html-depth",
      message: "home page HTML fell to 120 words (median 860)",
      ruleInputs: {
        rule: "hygiene-html-depth", check: "html-depth", lastObservedAt: AT, url: "https://example.com/",
        http_status: 200, words: 120, baseline_median: 860, baseline_readings: 14, threshold_ratio: 0.5,
      },
    });
    expect(a.headline).toBe("Home page HTML fell to 120 words — was 860");
    expect(a.evidence.map((row) => [row.source, row.detail])).toEqual([
      ["Words served", "120"],
      ["Normal · median", "860 over 14 readings"],
      ["Fires at", "50% of the median"],
      ["URL checked", "https://example.com/"],
    ]);
  });

  it("hygiene-robots-ai: a robots.txt that stopped being served, and newly blocked crawlers", () => {
    const vanished = translateAlert({
      ruleId: "hygiene-robots-ai",
      metric: "robots-ai-access",
      message: "robots.txt no longer served (HTTP 404) · allowed 5 of 7 AI crawlers",
      ruleInputs: {
        rule: "hygiene-robots-ai", lastObservedAt: AT, url: "https://example.com/robots.txt", http_status: 404,
        present: false, robots_vanished: true, lost_bots: [], previous_observed_on: "2026-09-05",
        previous_bots: { GPTBot: true, ClaudeBot: true, PerplexityBot: true, "Google-Extended": true, CCBot: true, Bytespider: false, "Applebot-Extended": false },
      },
    });
    expect(vanished.headline).toBe("robots.txt no longer served — HTTP 404");
    expect(vanished.evidence).toContainEqual(expect.objectContaining({ source: "Allowed before", detail: "5 of 7 AI crawlers" }));

    const lost = translateAlert({
      ruleId: "hygiene-robots-ai",
      metric: "robots-ai-access",
      message: "AI crawler access lost: GPTBot, ClaudeBot newly disallowed by robots.txt",
      ruleInputs: { rule: "hygiene-robots-ai", lastObservedAt: AT, http_status: 200, present: true, robots_vanished: false, lost_bots: ["GPTBot", "ClaudeBot"] },
    });
    expect(lost.headline).toBe("GPTBot and ClaudeBot newly blocked by robots.txt");
    expect(lost.evidence).toContainEqual(expect.objectContaining({ source: "Newly disallowed", detail: "GPTBot, ClaudeBot" }));
  });

  it("hygiene-page-directives and page-structure: the count, then one row per page", () => {
    const pages = [
      { url: "https://example.com/guide", read: true, blocking: ["noindex"], faults: ["title-missing"] },
      { url: "https://example.com/tools?x=1", read: false, blocking: [], faults: [] },
      { url: "https://example.com/about", read: true, blocking: [], faults: [] },
    ];
    const directives = translateAlert({
      ruleId: "hygiene-page-directives",
      metric: "robots-ai-access",
      message: "crawler directives closed 2 of 3 sampled pages",
      ruleInputs: { rule: "hygiene-page-directives", lastObservedAt: AT, pages, pages_sampled: 3, blocked_urls: ["https://example.com/guide", "https://example.com/tools?x=1"] },
    });
    expect(directives.headline).toBe("Crawler directives closed 2 of 3 sampled pages");
    expect(directives.evidence.map((row) => [row.source, row.detail])).toEqual([
      ["/guide", "noindex"],
      ["/tools?x=1", "not re-checked"],
    ]);

    const structure = translateAlert({
      ruleId: "hygiene-page-structure",
      metric: "page-structure",
      message: "page structure regressed on 1 of 3 sampled pages",
      ruleInputs: { rule: "hygiene-page-structure", lastObservedAt: AT, pages, pages_sampled: 3, faulty_urls: ["https://example.com/guide"] },
    });
    expect(structure.headline).toBe("Page structure regressed on 1 of 3 sampled pages");
    expect(structure.evidence.map((row) => [row.source, row.detail])).toEqual([["/guide", "title-missing"]]);
  });

  it("ga4-quota-pressure: remaining tokens, reserve and pool without an inferred percentage", () => {
    const a = translateAlert({
      ruleId: "ga4-quota-pressure",
      metric: "ga4-quota",
      message: "GA4 daily quota at 5% for properties/123",
      ruleInputs: {
        rule: "ga4-quota-pressure", lane: "google-signals", propertyRef: "properties/123", lastObservedAt: AT,
        pool: "core",
        pressured: [
          { bucket: "tokensPerDay", consumed: 10, remaining: 10_000, threshold: 40_000 },
          { bucket: "tokensPerHour", consumed: 10, remaining: 6_000, threshold: 8_000 },
        ],
      },
    });
    expect(a.headline).toBe("GA4 daily quota low — 10,000 tokens left");
    expect(a.evidence.map((row) => [row.source, row.detail])).toEqual([
      ["Tokens left", "10,000"],
      ["Warns at", "40,000 tokens"],
      ["Quota", "Core"],
      ["Spent by", "Google"],
      ["GA4 property", "properties/123"],
    ]);
  });

  it("keeps funnel quota distinct from ordinary GA4 reports", () => {
    const result = translateAlert({
      ruleId: "ga4-funnel-quota-pressure", metric: "ga4-quota", message: "Quota low",
      ruleInputs: {
        lane: "ga4-journeys", pool: "funnel", lastObservedAt: AT,
        pressured: [{ bucket: "tokensPerProjectPerHour", consumed: 12, remaining: 100, threshold: 2800 }],
      },
    });
    expect(result.headline).toBe("GA4 hourly quota low — 100 tokens left");
    expect(result.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: "Quota", detail: "Funnel" }),
      expect.objectContaining({ source: "Spent by", detail: "Journey reports" }),
    ]));
  });

  it("falls back to the stored headline when a row carries no inputs, never a blank", () => {
    for (const ruleId of ["hygiene-html-depth", "hygiene-robots-ai", "hygiene-page-directives", "hygiene-page-structure", "ga4-quota-pressure"]) {
      expect(translateAlert({ ruleId, metric: null, message: "stored words", ruleInputs: {} }).headline).toBe("stored words");
    }
  });
});

describe("hygiene-page-structure — per-page check with dollars at risk", () => {
  const OBSERVED_AT = "2026-04-12T04:00:00Z";

  it("names the failing page, failures, and estimated daily dollars at risk", () => {
    const a = translateAlert({
      ruleId: "hygiene-page-structure",
      metric: "/recipes/tomato-soup",
      message: "page check failed on /recipes/tomato-soup: HTTP 500 · est. $42.50/day at risk",
      ruleInputs: {
        url: "https://example.com/recipes/tomato-soup",
        path: "/recipes/tomato-soup",
        failure_labels: ["HTTP 500"],
        sessions_28d: 5_000,
        asset_sessions_28d: 20_000,
        mean_daily_revenue_usd: 170,
        estimated_daily_usd_at_risk: 42.5,
        estimated: true,
        lastObservedAt: OBSERVED_AT,
      },
    });
    expect(a.headline).toBe("Page check failed on /recipes/tomato-soup — HTTP 500 · est. $43/day at risk");
    expect(a.evidence.map((row) => [row.source, row.detail])).toEqual([
      ["URL checked", "https://example.com/recipes/tomato-soup"],
      ["Failures", "HTTP 500"],
      ["Traffic share (28d)", "5,000 of 20,000 sessions (25%)"],
      ["Daily revenue (28d avg)", "$170/day"],
      ["Estimated at risk", "~$43/day (estimate)"],
    ]);
  });

  it("omits the dollar figure when estimated_daily_usd_at_risk is null", () => {
    const a = translateAlert({
      ruleId: "hygiene-page-structure",
      metric: "/guides/setup",
      message: "page check failed on /guides/setup: missing canonical",
      ruleInputs: {
        url: "https://example.com/guides/setup",
        path: "/guides/setup",
        failure_labels: ["missing <title>", "missing canonical"],
        estimated_daily_usd_at_risk: null,
        estimated: false,
        lastObservedAt: OBSERVED_AT,
      },
    });
    expect(a.headline).toBe("Page check failed on /guides/setup — missing <title>, missing canonical");
    expect(a.evidence.some((row) => row.source === "Estimated at risk")).toBe(false);
  });
});

describe("hygiene-security-headers — a header the home page stopped sending", () => {
  it("names the header, what it was, and how many are sent now", () => {
    const a = translateAlert({
      ruleId: "hygiene-security-headers",
      metric: "security-headers",
      message: "home page stopped sending content-security-policy",
      ruleInputs: {
        rule: "hygiene-security-headers",
        lastObservedAt: "2026-07-21T04:00:00.000Z",
        url: "https://example.com/",
        present: 2,
        of: 6,
        missing_headers: ["content-security-policy"],
        previous_headers: { "content-security-policy": "default-src 'self'" },
        previous_observed_on: "2026-07-20",
      },
    });
    expect(a.headline).toBe("Home page stopped sending Content-Security-Policy");
    expect(a.evidence.map((row) => [row.source, row.detail])).toEqual([
      ["Content-Security-Policy", "was default-src 'self'"],
      ["Sent now", "2 of 6 headers"],
      ["URL checked", "https://example.com/"],
    ]);
  });

  it("counts several missing headers and falls back to the stored words without inputs", () => {
    const several = translateAlert({
      ruleId: "hygiene-security-headers",
      metric: null,
      message: "stored",
      ruleInputs: { missing_headers: ["x-frame-options", "referrer-policy"] },
    });
    expect(several.headline).toBe("Home page stopped sending 2 security headers");
    expect(translateAlert({ ruleId: "hygiene-security-headers", metric: null, message: "stored words", ruleInputs: {} }).headline).toBe("stored words");
  });
});

describe("os-egress-down — the outage that is the OS's own", () => {
  const outage: AlertFacts = {
    ruleId: "os-egress-down",
    metric: null,
    message: "OS egress down — 3 assets unmeasured",
    ruleInputs: {
      rule: "os-egress-down",
      beacons: [
        {
          url: "https://www.cloudflare.com/cdn-cgi/trace",
          error: "internal error; reference = 0d9f4a2c",
        },
        {
          url: "https://www.google.com/generate_204",
          error: "internal error; reference = 4b71e0aa",
        },
      ],
      unmeasuredAssets: ["meadow.example", "northwind.example", "ferns.example"],
      failureCount: 2,
      lastFailedAt: "2026-08-09T04:00:00.000Z",
      evaluatedAt: "2026-08-09T04:00:00.000Z",
    },
  };

  it("says whose fault tonight's silence is, before anything else", async () => {
    const a = translateAlert(outage);
    expect(a.headline).toBe("OS is offline — 3 assets not checked");
    expect(a.headline).not.toMatch(/egress/i);
    expect(a.hint).toBe("check this machine's internet connection");
    assertNoStatistics(a.headline);
  });

  it("keeps the reference assets' own errors verbatim — they are the whole argument", () => {
    const a = translateAlert(outage);
    const beacons = a.evidence.find((e) => e.source === "Reference websites that could not be reached")!;
    // Two unrelated operators failing the same way is what licenses
    // suppressing the asset alerts; a paraphrase would not be evidence.
    expect(beacons.detail).toContain("cloudflare.com");
    expect(beacons.detail).toContain("google.com");
    expect(beacons.detail).toContain("internal error; reference = 0d9f4a2c");
    expect(beacons.at).toBe("2026-08-09T04:00:00.000Z");
  });

  it("counts the checks it has been down for and names the assets it stood in for", () => {
    const a = translateAlert(outage);
    expect(a.evidence.find((e) => e.source === "Failed connectivity checks")?.detail).toBe(
      "2 since the first",
    );
    const skipped = a.evidence.find((e) => e.source === "Not checked tonight")!;
    expect(skipped.detail).toBe("meadow.example, northwind.example, ferns.example");
  });

  it("drops the duration row on the first observation", () => {
    const a = translateAlert({
      ...outage,
      ruleInputs: { ...outage.ruleInputs, failureCount: 1 },
    });
    expect(a.evidence.some((e) => e.source === "Failed connectivity checks")).toBe(false);
  });

  it("falls back to the stored message when the inputs are unreadable", () => {
    const a = translateAlert({ ...outage, ruleInputs: null });
    expect(a.headline).toBe("OS egress down — 3 assets unmeasured");
    expect(a.evidence).toEqual([]);
  });

  it("says the connection is back while collectors still owe a re-check", () => {
    // Open only for the gaps the outage left: pointing the operator at the
    // router now would send them to fix something that is already fine.
    const a = translateAlert({
      ...outage,
      message: "OS connection back — 2 properties not yet re-checked",
      ruleInputs: {
        ...outage.ruleInputs,
        unmeasuredAssets: ["northwind.example", "ferns.example"],
        connectionBackAt: "2026-08-09T12:15:00.000Z",
      },
    });
    expect(a.headline).toBe("OS connection back — 2 assets not yet re-checked");
    expect(a.hint).toBe("no action needed");
    expect(a.hint).not.toContain("connection is out");
    expect(a.evidence.find((e) => e.source === "Connection answered again")).toMatchObject({
      polarity: "against",
      at: "2026-08-09T12:15:00.000Z",
    });
    expect(a.evidence.find((e) => e.source === "Not checked tonight")!.detail).toContain(
      "northwind.example, ferns.example",
    );
  });

  it("names the collectors still owed a re-run instead of explaining the wait", () => {
    const a = translateAlert({
      ...outage,
      message: "OS connection back — 2 properties not yet re-checked",
      ruleInputs: {
        ...outage.ruleInputs,
        unmeasuredAssets: ["northwind.example", "ferns.example"],
        connectionBackAt: "2026-08-09T12:15:00.000Z",
        lanes: { "google-signals": { unmeasured: ["northwind.example"] }, dataforseo: { unmeasured: ["ferns.example"] } },
      },
    });
    expect(a.evidence.find((e) => e.source === "Connection answered again")!.detail).toBe(
      "Waiting on Google, search rankings",
    );
  });
});

describe("watch-window-closed — a verdict becomes a clear next decision", () => {
  const watch = {
    ruleId: "watch-window-closed",
    metric: "clicks",
    message: "watch window kill_confirmed — gsc/clicks at +7d: 10/day → 7/day (-30%)",
    ruleInputs: {
      outcome: "kill_confirmed",
      refKind: "decision",
      ref: "md-123",
      integration: "gsc",
      metric: "clicks",
      registeredAt: "2026-07-01T03:30:00.000Z",
      evaluatedAt: "2026-07-08T03:30:00.000Z",
      reading: { delta_pct: -30 },
    },
  } satisfies AlertFacts;

  it("states the revert decision without pretending rollback already happened", () => {
    const a = translateAlert(watch);
    expect(a.headline).toBe("Revert decision needed — Clicks down 30%");
    expect(a.headline).not.toMatch(/rollback|reverted/i);
    expect(a.hint).toContain("decide whether to revert");
    expect(a.evidence).toEqual([
      {
        polarity: "supporting",
        source: "Watched change",
        detail: "decision md-123",
        at: "2026-07-01T03:30:00.000Z",
        // The task the evidence names, which the panel links.
        task: "md-123",
      },
      {
        polarity: "supporting",
        source: "Outcome signal",
        detail: "gsc · clicks · down 30%",
        at: "2026-07-08T03:30:00.000Z",
      },
    ]);
  });

  it("names no task for a watched change that is an annotation, whose ref is the change's own id", () => {
    const evidence = translateAlert({ ...watch, ruleInputs: { ...watch.ruleInputs, refKind: "annotation", ref: "md-2" } }).evidence;
    expect(evidence[0]).toMatchObject({ source: "Watched change", detail: "annotation md-2" });
    expect(evidence[0]).not.toHaveProperty("task");
  });

  it("keeps the other registered outcomes visually distinct", () => {
    expect(
      translateAlert({ ...watch, ruleInputs: { ...watch.ruleInputs, outcome: "ship_confirmed", reading: { delta_pct: 18.5 } } }).headline,
    ).toBe("Growth threshold met — Clicks up 18.5%");
    expect(
      translateAlert({ ...watch, ruleInputs: { ...watch.ruleInputs, outcome: "inconclusive", reading: { delta_pct: 2 } } }).headline,
    ).toBe("Outcome remains inconclusive — Clicks up 2%");
    expect(
      translateAlert({ ...watch, ruleInputs: { ...watch.ruleInputs, outcome: "unmeasurable", reading: null } }).headline,
    ).toBe("Outcome could not be measured");
  });

  // A search position that rises is a search position that got worse, and
  // the headline must not make the operator work that out from the metric's name.
  describe("a metric where up is bad never reads 'up'", () => {
    const position = {
      ...watch,
      metric: "position",
      ruleInputs: {
        ...watch.ruleInputs,
        metric: "position",
        reading: { delta_pct: 10.14 },
      },
    } satisfies AlertFacts;

    it("says the position WORSENED when the number rose", () => {
      const a = translateAlert(position);
      expect(a.headline).toBe("Revert decision needed — Position worsened 10.14%");
      expect(a.headline).not.toMatch(/\bup\b/i);
    });

    it("says the position IMPROVED when the number fell", () => {
      expect(
        translateAlert({
          ...position,
          ruleInputs: { ...position.ruleInputs, outcome: "ship_confirmed", reading: { delta_pct: -6 } },
        }).headline,
      ).toBe("Growth threshold met — Position improved 6%");
    });

    it("carries the same words into the outcome evidence", () => {
      const signal = translateAlert(position).evidence.find(
        (row) => row.source === "Outcome signal",
      );
      expect(signal?.detail).toBe("gsc · position · worsened 10.14%");
    });

    // The polarity table is `WATCH_SERIES`, but a rule can fire on a metric it
    // has never listed.
    it("refuses 'up' on an unregistered rank metric too", () => {
      const headline = translateAlert({
        ...position,
        metric: "avgSerpRank",
        ruleInputs: {
          ...position.ruleInputs,
          integration: "dataforseo",
          metric: "avgSerpRank",
          reading: { delta_pct: 4 },
        },
      }).headline;
      expect(headline).toBe("Revert decision needed — Avg serp rank worsened 4%");
      expect(headline).not.toMatch(/\bup\b/i);
    });

    it("leaves higher-is-better metrics reading up and down", () => {
      expect(translateAlert(watch).headline).toBe("Revert decision needed — Clicks down 30%");
      expect(
        translateAlert({
          ...watch,
          ruleInputs: { ...watch.ruleInputs, integration: "ga4", metric: "sessions", outcome: "ship_confirmed", reading: { delta_pct: 12 } },
        }).headline,
      ).toBe("Growth threshold met — Sessions up 12%");
    });

    it("stays flat at zero on either polarity", () => {
      expect(
        translateAlert({ ...position, ruleInputs: { ...position.ruleInputs, reading: { delta_pct: 0 } } }).headline,
      ).toBe("Revert decision needed — Position flat");
      expect(
        translateAlert({ ...watch, ruleInputs: { ...watch.ruleInputs, reading: { delta_pct: 0 } } }).headline,
      ).toBe("Revert decision needed — Clicks flat");
    });
  });
});

describe("unknown rules — degrade, never blank", () => {
  it("falls back to the stored message, keeping the metric as context", () => {
    const a = translateAlert({
      ruleId: "serp-position-loss",
      metric: "avgPosition",
      message: "slipped from 4.1 to 9.7 for 12 tracked terms",
      ruleInputs: { whatever: true },
    });
    expect(a.headline).toBe("Avg position — slipped from 4.1 to 9.7 for 12 tracked terms");
    expect(a.evidence).toEqual([]);
  });

  it("still says something when even the message is missing", () => {
    const mystery = { ruleId: "mystery", ruleInputs: null };
    expect(translateAlert({ ...mystery, metric: "leads", message: null }).headline).toBe(
      "Leads alert",
    );
    expect(translateAlert({ ...mystery, metric: null, message: "  " }).headline).toBe("Alert fired");
  });
});

// --- correlated changes -----------------------------------------------------

const FIRED = "2026-07-26T02:30:00.000Z";
const hoursBefore = (h: number): string => new Date(Date.parse(FIRED) - h * 3_600_000).toISOString();

function change(id: number, at: string, kind: AnnotationItem["kind"], ref: string): AnnotationItem {
  return { id, at, kind, ref, note: null };
}

describe("correlateChanges", () => {
  it("keeps only what landed inside the window BEFORE the alert", () => {
    const changes = [
      change(1, hoursBefore(14), "deploy", "inside"),
      change(2, hoursBefore(CORRELATION_WINDOW_HOURS + 1), "deploy", "too-old"),
      change(3, hoursBefore(-2), "deploy", "after-the-alert"),
    ];
    expect(correlateChanges(changes, FIRED).map((c) => c.ref)).toEqual(["inside"]);
  });

  it("orders nearest the alert first", () => {
    const changes = [
      change(1, hoursBefore(40), "deploy", "far"),
      change(2, hoursBefore(2), "config", "near"),
    ];
    expect(correlateChanges(changes, FIRED).map((c) => c.ref)).toEqual(["near", "far"]);
  });

  it("returns nothing for an unparseable fired_at rather than guessing", () => {
    expect(correlateChanges([change(1, hoursBefore(1), "deploy", "x")], "not-a-date")).toEqual([]);
  });
});

describe("changesLabel", () => {
  it("names a single change and dates it against the alert", () => {
    expect(changesLabel([change(1, hoursBefore(14), "deploy", "a1b2c3d")], FIRED)).toBe(
      "deploy 14h before",
    );
    expect(changesLabel([change(1, hoursBefore(3), "model-change", "opus")], FIRED)).toBe(
      "model change 3h before",
    );
  });

  it("counts several of one kind", () => {
    const two = [change(1, hoursBefore(4), "deploy", "a"), change(2, hoursBefore(20), "deploy", "b")];
    expect(changesLabel(two, FIRED)).toBe("2 deploys in the 2 days before");
  });

  it("collapses mixed kinds rather than listing them", () => {
    const mixed = [change(1, hoursBefore(4), "deploy", "a"), change(2, hoursBefore(20), "config", "b")];
    expect(changesLabel(mixed, FIRED)).toBe("2 changes in the 2 days before");
  });

  it("says nothing at all when nothing correlates", () => {
    expect(changesLabel([], FIRED)).toBeNull();
  });
});


describe("versioned count predictions", () => {
  const facts: AlertFacts = { ruleId: "flow-lowvol-window", metric: "signups", message: "Stored count comparison",
    ruleInputs: { metric: "signups", windowObserved: 3, windowHours: 72, baselinePerDay: 11, alpha: 0.01,
      baselineComparisonDates: ["2026-06-28", "2026-06-21"], prediction: { model: "weekday-log-predictive-v1", lower: 6, upper: 120, comparisonCounts: [30, 34] } } };
  it("shows the tested count, actual prediction and comparison counts", () => {
    const result = translateAlert(facts);
    expect(result.headline).toBe("Signups below expected range — 3 in 3 days");
    expect(result.evidence.find((r) => r.source === "Predicted range")!.detail).toContain("6–120");
    expect(result.evidence.find((r) => r.source === "Comparable periods")!.detail).toContain("2026-06-28: 30");
    expect(JSON.stringify(result)).not.toMatch(/Chance if nothing changed|Confirmed/);
  });
  it("does not interpret unknown or malformed prediction evidence as legacy Poisson evidence", () => {
    for (const prediction of [null, "future", { model: "future" }, { model: "weekday-log-predictive-v1", lower: 10, upper: 1 }]) {
      const result = translateAlert({ ...facts, ruleInputs: { ...facts.ruleInputs, prediction } });
      expect(result.headline).toBe("Signups — Stored count comparison");
      expect(result.evidence).toEqual([]);
    }
  });
});
