// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { reportAgedNow, translateAlert, type AlertFacts } from "@shared/alert-language";

// Dates in headlines are the reader's local day.
vi.hoisted(() => {
  process.env.TZ = "UTC";
});

const facts = (over: Partial<AlertFacts>): AlertFacts => ({
  ruleId: null, metric: null, message: "", ruleInputs: null, ...over,
} as AlertFacts);

describe("a failed backup", () => {
  const ruleInputs = { failedAt: "2026-12-20T04:00:00Z", lastGoodAt: "2026-12-19T12:00:00Z", copy: "The database was copied." };

  it("says what failed and when the last complete backup was, once", () => {
    const { headline, evidence } = translateAlert(facts({ ruleId: "backup-failed", ruleInputs,
      message: "Backup failed. Last complete backup 2026-12-19T12:00:00Z. The database was copied." }));
    expect(headline).toBe("Backup failed — last complete backup Dec\u00a019");
    expect(evidence.map((item) => [item.source, item.detail])).toEqual([
      ["Backup failed", ""], ["Last complete backup", ""], ["Copies", "The database was copied"],
    ]);
  });

  it("says that the last complete backup is only on this machine", () => {
    const { headline, evidence } = translateAlert(facts({ ruleId: "backup-failed",
      ruleInputs: { failedAt: "2026-12-20T04:00:00Z", lastGoodAt: "2026-12-20T04:00:00Z", lastGoodOnlyLocal: true },
      message: "Offsite copy failed. Last complete backup 2026-12-20 04:00 UTC, only on this machine." }));
    expect(headline).toBe("Offsite copy failed — last complete backup Dec\u00a020, only on this machine");
    expect(evidence.at(-1)).toMatchObject({ source: "Last complete backup", detail: "only on this machine" });
  });

  it("keeps the stored cause, and says when no complete backup is on record", () => {
    expect(translateAlert(facts({ ruleId: "backup-failed", ruleInputs: { ...ruleInputs, lastGoodAt: null },
      message: "Cloudflare check returned HTTP 404. No complete backup is recorded." })).headline)
      .toBe("Cloudflare check returned HTTP 404 — no complete backup in the last 30 days");
    expect(translateAlert(facts({ ruleId: "backup-failed", ruleInputs: { missedAt: "2026-12-20T04:00:00Z" }, message: "" })).headline)
      .toContain("Scheduled backup did not finish");
  });
});

it("names the workspace, the date and the renewal of a collection permission about to end", () => {
  const guide = "https://example.com/renew";
  const { headline, hint, evidence } = translateAlert(facts({ ruleId: "collection-permission-ending",
    ruleInputs: { workspace: "Alder Studio", expiresAt: "2027-12-21T08:00:00Z", guide, urgent: false } }));
  expect(headline).toBe("Scheduled collection for Alder Studio stops on Dec 21, 2027");
  expect(hint).toBe("renew its permission to keep it running");
  expect(evidence.map((item) => [item.source, item.detail, item.at])).toEqual([
    ["Permission ends", "", "2027-12-21T08:00:00Z"], ["Renew on the server", guide, null],
  ]);
});

it.each([
  ["codebase-duplication", "9.5% of the code is repeated.", "9.5% of the code is repeated"],
  ["codebase-growth", "The code grew 32% in 32 days (48,097 → 63,717 lines).", "The code grew 32% in 32 days — 48,097 → 63,717 lines"],
])("titles a %s alert with its sentence, never the measurement's name", (ruleId, message, headline) => {
  expect(translateAlert(facts({ ruleId, message, metric: "duplication_percent" })).headline).toBe(headline);
});

it("leads a compared check's result with the comparison, never with the product's own rise", () => {
  const headline = (pct: number | null) => translateAlert(facts({ ruleId: "watch-window-closed", metric: "sessions", ruleInputs: {
    outcome: pct === null ? "unmeasurable" : "ship_confirmed", integration: "ga4", metric: "sessions",
    reading: { delta_pct: 45, evidence: { effect: { method: "comparison", pct } } } } })).headline;
  expect(headline(21)).toContain("21% higher than the comparison");
  expect(headline(-21)).toContain("21% lower than the comparison");
  for (const pct of [21, null]) expect(headline(pct)).not.toContain("45");
});

describe("a late report's age", () => {
  const now = Date.parse("2026-12-20T12:30:00Z");
  const late = facts({ ruleId: "ingest-freshness", ruleInputs: { state: "stale", ageHours: 25, lastReceivedAt: "2026-12-17T16:00:00Z" } });

  it("is counted to now, whenever the rule last read it", () => {
    expect(translateAlert(late).headline).toBe("No nightly report in 25h");
    expect(translateAlert(reportAgedNow(late, now)).headline).toBe("No nightly report for 2 days");
  });

  it.each([
    [47, "No nightly report in 47h"],
    [47.6, "No nightly report for 2 days"],
    [71, "No nightly report for 2 days"],
    [72, "No nightly report for 3 days"],
    [4151, "No nightly report for 172 days"],
  ])("reads in whole days from two days on: %s hours", (ageHours, headline) => {
    expect(translateAlert(facts({ ruleId: "ingest-freshness", ruleInputs: { state: "stale", ageHours } })).headline).toBe(headline);
  });

  it("stays as stored without one usable arrival", () => {
    for (const over of [{ lastReceivedAt: null }, { lastReceivedAt: "2026-12-21T00:00:00Z" }, { state: "missing" }]) {
      const row = { ...late, ruleInputs: { ...late.ruleInputs, ...over } };
      expect(reportAgedNow(row, now)).toBe(row);
    }
  });
});

describe("a page check on a missing or hidden page", () => {
  const reason = (expected_by?: string) => translateAlert(facts({ ruleId: "hygiene-page-structure", metric: "/guide",
    ruleInputs: { url: "https://meadow.example/guide", failures: ["http-404"], failure_labels: ["HTTP 404"], expected_by } }))
    .evidence.find((row) => row.source === "Why it should work")?.detail;

  it("says why the page should work, when the check recorded a reason", () => {
    expect(reason("sitemap")).toBe("The sitemap lists this page");
    expect(reason("earlier-check")).toBe("An earlier check found this page without the fault");
    expect(reason()).toBeUndefined();
  });
});

it("names the search report whose review is missing by its own day, and where to file it", () => {
  const { headline, hint, evidence } = translateAlert(facts({
    ruleId: "search-review-missing", message: "The 2026-12-14 search report has no review task",
    ruleInputs: { reportDate: "2026-12-14", landedAt: "2026-12-14T12:47:31Z", newestReviewDate: "2026-12-07", tasksReadAt: "2026-12-16T03:59:00Z" },
  }));
  expect(headline).toBe("No review task for the Dec\u00a014 search report");
  expect(hint).toBe("run Search review tasks on Workflows");
  expect(evidence.map((item) => [item.source, item.detail, item.at])).toEqual([
    ["Report collected", "", "2026-12-14T12:47:31Z"],
    ["Newest review", "for the Dec\u00a07 report", null],
    ["Tasks read", "", "2026-12-16T03:59:00Z"],
  ]);
});
