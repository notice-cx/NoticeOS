// @vitest-environment node
import { describe, expect, it } from "vitest";
import { openWorkspaceStore } from "@noticeos/postgres";
import type { AssetDetailDeps } from "../worker/asset-detail-payload";
import { buildAssetDetailView } from "../worker/asset-detail-payload";
import { parseMeasures, readCodeLines, readLatestChecks } from "../worker/codebase-history";
import { importCodebaseHistory } from "../../../workers/ingest/src/codebase-history";
import { CODEBASE_TOOLS, codebaseReport, dayBefore, storeCodebaseReports, weeklyMeasures, weeklyStoredReports } from "./codebase-fixture";
import { createTestStore, postgresUnavailable, type TestStore } from "./postgres-store";
import { addSites } from "./sites";

/** What the Tower reads from stored code reports: lines of code for Health,
 * the newest build and test result for Overview, and imported releases on the
 * asset's timeline. */

const NOW = new Date("2026-07-05T12:00:00.000Z");
const TODAY = "2026-07-05";
const ASSET = "meadow.example";

const DEPS: AssetDetailDeps = {
  now: NOW,
  flagDefaults: { alpha: 0.01, max_window_days: 14 },
  pullConfig: [],
  monthlyCaps: { dataUsd: 25 },
  operatorRateUsdPerMin: 2,
  integrations: { catalog: [], assets: {} },
  counters: { assets: {} },
  serpPanel: { assets: {} },
  signalPanels: { assets: {} },
  valueEvents: { assets: {} },
  ga4EventParams: { assets: {} },
  osTimeZone: "UTC",
};

it("keeps only known measures with a number the contract accepts, so anything else is unmeasured", () => {
  expect(parseMeasures({ code_lines: 10, duplication_percent: 4.5, unknown: 3, files: -1, functions: "12", test_ratio: null, languages: 2.5, duplicate_blocks: Infinity }))
    .toEqual({ code_lines: 10, duplication_percent: 4.5 });
  // A pass or fail crosses only as 1 or 0.
  expect(parseMeasures({ build_passed: 1, tests_passed: 2, vulnerable_dependencies: 3 })).toEqual({ build_passed: 1, vulnerable_dependencies: 3 });
  expect(parseMeasures({ build_passed: 0, tests_passed: 0.5 })).toEqual({ build_passed: 0 });
  expect(parseMeasures(null)).toEqual({});
  expect(parseMeasures([1, 2])).toEqual({});
});

describe.skipIf(postgresUnavailable() !== null)("stored code reports on Postgres", () => {
  async function seeded(): Promise<TestStore> {
    const ctx = await createTestStore();
    await addSites(ctx, [
      { id: ASSET, displayName: "Meadow Board", status: "live", createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "ferns.example", displayName: "Ferns", status: "live", createdAt: "2026-01-01T00:00:00.000Z" },
    ]);
    return ctx;
  }

  it("reads the lines of each day's newest revision over ninety days, oldest first, for one asset only", async () => {
    const ctx = await seeded();
    const weekly = weeklyStoredReports(ASSET, TODAY);
    const uncounted = codebaseReport(ASSET, dayBefore(TODAY, 1), { files: 3 });
    await storeCodebaseReports(ctx.call, [
      { asset: ASSET, date: dayBefore(TODAY, 120), report: codebaseReport(ASSET, dayBefore(TODAY, 120), { code_lines: 1 }) },
      ...weekly,
      { asset: ASSET, date: dayBefore(TODAY, 1), report: uncounted },
      // The day's resend is revision 2, and the newer one is read.
      { asset: ASSET, date: TODAY, report: codebaseReport(ASSET, TODAY, { ...weeklyMeasures(0), code_lines: 48_999, tests_passed: 0 }), receivedAt: `${TODAY}T05:00:00.000Z` },
      { asset: "ferns.example", date: TODAY, report: codebaseReport("ferns.example", TODAY) },
    ]);

    const lines = await readCodeLines(ctx.call, ASSET, NOW);
    expect(lines.map((report) => report.date)).toEqual([...weekly.slice(0, -1).map((row) => row.date), dayBefore(TODAY, 1), TODAY]);
    expect(lines[0]).toEqual({ date: dayBefore(TODAY, 84), lines: weeklyMeasures(12).code_lines });
    // A report that counted no lines is unknown, never zero.
    expect(lines.at(-2)).toEqual({ date: dayBefore(TODAY, 1), lines: null });
    expect(lines.at(-1)).toEqual({ date: TODAY, lines: 48_999 });
    expect(await readLatestChecks(ctx.call, ASSET)).toEqual({ generatedAt: `${TODAY}T03:12:44.000Z`, build: true, tests: false });

    const health = (await buildAssetDetailView(ctx.call, ASSET, DEPS, "health"))!;
    expect(health.codeLines).toEqual(lines);
  });

  it("keeps the newest result when it is older than the window, and is empty for an asset that never sent one", async () => {
    const ctx = await seeded();
    await storeCodebaseReports(ctx.call, [{ asset: ASSET, date: dayBefore(TODAY, 100), report: codebaseReport(ASSET, dayBefore(TODAY, 100)) }]);
    expect(await readCodeLines(ctx.call, ASSET, NOW)).toEqual([]);
    expect(await readLatestChecks(ctx.call, ASSET)).toMatchObject({ build: true, tests: true });
    expect(await readCodeLines(ctx.call, "ferns.example", NOW)).toEqual([]);
    expect(await readLatestChecks(ctx.call, "ferns.example")).toBeNull();
  });

  it("shows an imported release on the asset's timeline once, before and after its deploy is confirmed, in its own workspace", async () => {
    const ctx = await seeded();
    const day = dayBefore(TODAY, 30);
    const instruments = { ...CODEBASE_TOOLS, image: `example.com/measure@sha256:${"a".repeat(64)}`, profile: "b".repeat(64) };
    const current = { ...codebaseReport(ASSET, TODAY, { code_lines: 2000 }), tools: instruments };
    await storeCodebaseReports(ctx.call, [{ asset: ASSET, date: TODAY, report: current }]);
    const baseline = { ...codebaseReport(ASSET, day, { code_lines: 1000 }), tools: instruments,
      history: { effectiveAt: `${day}T23:59:59Z`, selectionRef: "main" }, generatedAt: NOW.toISOString() };
    const release = { source: "releases.jsonl", sequence: 0, id: "c".repeat(64), commit: baseline.repository.commit, recordedAt: `${day}T12:00:00Z`, supersedes: [] };
    const bundle = { version: 1 as const, asset: ASSET, reports: [baseline], releases: [release] };
    expect(await importCodebaseHistory(ctx.call, bundle, false, NOW)).toMatchObject({ reports: 1, releases: 1, alertsChanged: 0 });
    expect(await readCodeLines(ctx.call, ASSET, NOW)).toEqual([{ date: day, lines: 1000 }, { date: TODAY, lines: 2000 }]);

    const view = await buildAssetDetailView(ctx.call, ASSET, DEPS, "activity");
    expect(view?.annotations.items).toHaveLength(1);
    expect(view?.annotations.items[0]?.note).toContain("deployment time unconfirmed");
    expect(view?.annotations.items[0]?.release?.source).toBe("releases.jsonl");
    const deployedAt = `${day}T12:05:00.000Z`;
    await ctx.call.write(tx => tx.execute(`INSERT INTO noticeos.annotations (workspace_id, asset_id, at, kind, ref, note)
      VALUES ($1::uuid, $2, $3::timestamptz, 'deploy', $4, 'Added saved plans')`, [tx.workspaceId, ASSET, deployedAt, baseline.repository.commit]));
    const confirmed = await buildAssetDetailView(ctx.call, ASSET, DEPS, "activity");
    expect(confirmed?.annotations.items).toHaveLength(1);
    expect(confirmed?.annotations.items[0]?.release?.deployedAt).toBe(deployedAt);
    expect(confirmed?.annotations.items[0]?.note).toBe("Added saved plans");

    const foreign = openWorkspaceStore(ctx.url, { workspaceId: "00000000-0000-4000-8000-000000000099" });
    try {
      expect(await readCodeLines(foreign, ASSET, NOW)).toEqual([]);
      await expect(importCodebaseHistory(foreign, bundle, false, NOW)).rejects.toThrow();
      expect(await foreign.read(tx => tx.query("SELECT * FROM noticeos.annotations"))).toEqual([]);
    } finally { await foreign.close(); }
  });
});
