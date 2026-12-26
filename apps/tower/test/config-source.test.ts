// @vitest-environment node
import { describe, expect, it } from "vitest";
import { logicalTaskProjects } from "../shared/settings";
import { resolveTowerConfig, towerConfigResolver, type TowerConfigFallbacks, type ConfigDocumentReader } from "../worker/config-source";
import { handleConfigRequest } from "../worker/config-route";
import { assetRemoved } from "../shared/asset-removal";

const privateRow = { asset: "example.test", prefix: "ex", database: "ex", repo: "/private/checkout", extraHostField: "/private/other" };
const logicalRow = { asset: "example.test", prefix: "ex", database: "ex" };
function fallback(local = false): TowerConfigFallbacks {
  return {
    monthlyCaps: { dataUsd: 25 }, flagDefaults: {}, operatorRateUsdPerMin: 2, findingFloorUsd: 25, osTimeZone: "Etc/UTC",
    pullConfig: [], integrations: { catalog: [], assets: {} }, counters: { assets: {} }, dashboard: {}, serpPanel: { assets: {} },
    signalPanels: { assets: {} }, valueEvents: { assets: {} }, ga4EventParams: { assets: {} }, domainOrders: [], recurringCosts: [], entities: [],
    beads: { spokes: [privateRow], local },
  };
}
function reader(body: unknown): ConfigDocumentReader {
  return {
    getConfigDocuments: async () => [{ file: "config/beads.json", body, source: "store", version: 5, updatedAt: null, updatedBy: null, }],
    applyConfigOps: async () => ({ ok: true as const, applied: 0, documents: [] }),
  };
}

describe("configuration connection state", () => {
  it("resolves stored settings with only the read method and shares the request result", async () => {
    let reads = 0;
    const readOnly: Pick<ConfigDocumentReader, "getConfigDocuments"> = {
      async getConfigDocuments() {
        reads++;
        return [{ file: "config/constants.json", body: { monthly_caps: { data_usd: 101 } },
          source: "store", version: 1, updatedAt: null, updatedBy: null }];
      },
    };
    const resolve = towerConfigResolver(readOnly, fallback());
    const [first, second] = await Promise.all([resolve(), resolve()]);
    expect(first).toBe(second);
    expect(first.monthlyCaps).toEqual({ dataUsd: 101 });
    expect(first.storeAvailable).toBe(true);
    expect(reads).toBe(1);
  });

  it("shows built-in values and disables editing when the settings RPC fails", async () => {
    const down: ConfigDocumentReader = { ...reader(null), getConfigDocuments: async () => { throw new Error("private connection detail"); } };
    const config = await resolveTowerConfig(down, fallback());
    expect(config.storeAvailable).toBe(false);
    expect(config.storeFailure).not.toBeNull();
    expect(config.monthlyCaps).toEqual(fallback().monthlyCaps);
    expect(Object.values(config.sources).every(source => source === "file")).toBe(true);
    expect(Object.values(config.versions).every(version => version === null)).toBe(true);
    const response = await handleConfigRequest(new Request("https://tower.example/api/config"), {
      ingest: down, config: async () => config,
    });
    const payload = await response.json();
    expect(payload).toMatchObject({ writable: false, store: { ready: false, reason: config.storeFailure } });
    expect(JSON.stringify(payload)).not.toContain("private connection detail");
  });

  it("enables editing after a successful read, including an empty configuration", async () => {
    const empty: ConfigDocumentReader = { ...reader(null), getConfigDocuments: async () => [] };
    const config = await resolveTowerConfig(empty, fallback());
    expect(config.storeAvailable).toBe(true);
    expect(config.storeFailure).toBeNull();
  });

  it("counts an archived asset as removed only on the saved asset list", async () => {
    const withAssets = (body: unknown) => resolveTowerConfig({ ...reader(null), getConfigDocuments: async () => [
      { file: "config/integrations.json", body, source: "store" as const, version: 1, updatedAt: null, updatedBy: null }] }, fallback());
    const removed = (config: Awaited<ReturnType<typeof withAssets>>, asset: string) =>
      assetRemoved("retired", asset, config.integrations, config.assetListSaved);

    const saved = await withAssets({ catalog: [], assets: { "kept.example": {} } });
    expect(removed(saved, "kept.example")).toBe(false);
    expect(removed(saved, "gone.example")).toBe(true);

    // The built-in copy answers for a document without a catalog, and it holds
    // no asset: the saved entry is still there.
    const noCatalog = await withAssets({ assets: { "kept.example": {} } });
    expect(noCatalog.integrations).toEqual(fallback().integrations);
    expect(removed(noCatalog, "kept.example")).toBe(false);

    const unseeded = await resolveTowerConfig({ ...reader(null), getConfigDocuments: async () => [] }, fallback());
    expect(removed(unseeded, "kept.example")).toBe(false);
  });
});

describe("task configuration ownership", () => {
  it("allowlists only logical fields for compiled deployed rows", () => {
    expect(logicalTaskProjects([privateRow, null, { asset: "bad" }])).toEqual([logicalRow]);
  });
  it("strips host fields from stored, missing, malformed and unavailable deployed answers", async () => {
    const down: ConfigDocumentReader = { ...reader(null), getConfigDocuments: async () => { throw new Error("offline"); } };
    for (const ingest of [reader({ spokes: [privateRow], local: true }), reader({ spokes: null }), null, down]) {
      const config = await resolveTowerConfig(ingest, fallback());
      expect(config.beads).toEqual({ spokes: [logicalRow], local: false });
      expect(JSON.stringify(config.beads)).not.toContain("/private/");
    }
  });
  it("preserves local raw rows for guarded removal and Undo, without trusting a stored local flag", async () => {
    const config = await resolveTowerConfig(reader({ spokes: [privateRow], local: false }), fallback(true));
    expect(config.beads.spokes).toEqual([privateRow]);
    expect(config.beads.local).toBe(true);
  });
  it("keeps an acknowledged empty task roster empty", async () => {
    const config = await resolveTowerConfig(reader({ spokes: [] }), fallback());
    expect(config.beads.spokes).toEqual([]);
  });
});

describe("assets that send no nightly report", () => {
  function constantsReader(body: unknown): ConfigDocumentReader {
    return {
      getConfigDocuments: async () => [{ file: "config/constants.json", body, source: "store", version: 3, updatedAt: null, updatedBy: null, }],
      applyConfigOps: async () => ({ ok: true as const, applied: 0, documents: [] }),
    };
  }
  it("reads the saved list, and a saved document without one declares none", async () => {
    const withList = await resolveTowerConfig(constantsReader({ flag_defaults: {}, no_nightly_report: ["ferns.example"] }), { ...fallback(), noNightlyReport: ["compiled.test"] });
    expect(withList.noNightlyReport).toEqual(["ferns.example"]);
    const without = await resolveTowerConfig(constantsReader({ flag_defaults: {} }), { ...fallback(), noNightlyReport: ["compiled.test"] });
    expect(without.noNightlyReport).toBeNull();
  });
  it("falls back to the compiled list only when the store holds no constants", async () => {
    const config = await resolveTowerConfig(null, { ...fallback(), noNightlyReport: ["compiled.test"] });
    expect(config.noNightlyReport).toEqual(["compiled.test"]);
    expect((await resolveTowerConfig(null, fallback())).noNightlyReport).toBeNull();
  });
});

// A stored config/tower.json with one part the Tower cannot read must not be
// swallowed whole: a valid saved layout is kept beside a bad countdown.
describe("a saved TV document the Tower cannot read in one part", () => {
  function towerReader(body: unknown): ConfigDocumentReader {
    return {
      getConfigDocuments: async () => [{ file: "config/tower.json", body, source: "store", version: 4, updatedAt: null, updatedBy: null, }],
      applyConfigOps: async () => ({ ok: true as const, applied: 0, documents: [] }),
    };
  }
  const SITES_ONLY = { version: 1, rows: [{ id: "only", height: "fill", widgets: [{ id: "sites", type: "sites", width: 1 }] }] };
  const COUNTDOWN = { emoji: "🌁", label: "Trip", targetAt: "2026-10-01T07:00:00.000Z" };
  const compiled = { countdown: { emoji: "🧭", label: "Compiled", targetAt: "2026-12-01T00:00:00.000Z" } };

  it("an undrawable layout: the default in its place, the countdown kept, the refusal named with the stored value", async () => {
    const stored = { layout: { version: 1, rows: [] } };
    const config = await resolveTowerConfig(towerReader({ wall: stored, countdown: COUNTDOWN }), { ...fallback(), dashboard: compiled });
    expect(config.dashboard.wall).toBeUndefined();
    expect(config.dashboard.countdown).toEqual(COUNTDOWN);
    expect(config.dashboard.refused).toEqual({
      wall: { saved: stored, reason: expect.stringContaining("config/tower.json wall.layout") },
    });
  });

  it("a bad countdown beside a valid layout: the layout stands, the countdown is named", async () => {
    const wall = { layout: SITES_ONLY, history: [] };
    const countdown = { ...COUNTDOWN, emoji: "" };
    const config = await resolveTowerConfig(towerReader({ wall, countdown }), { ...fallback(), dashboard: compiled });
    expect(config.dashboard.wall).toEqual(wall);
    expect(config.dashboard.countdown).toBeUndefined();
    expect(config.dashboard.refused).toEqual({
      countdown: { saved: countdown, reason: expect.stringContaining("config/tower.json countdown.emoji") },
    });
  });

  it("only a document that is not an object at all falls back to the compiled copy", async () => {
    const config = await resolveTowerConfig(towerReader(["not", "an", "object"]), { ...fallback(), dashboard: compiled });
    expect(config.dashboard).toEqual(compiled);
  });
});

// Every portfolio setting reads store-first per key, as the ingest's detector
// does, so a saved rule set that lacks a key shows the compiled value, and
// its Save, guarded by that value, creates the key
// (scripts/config-documents.test.mjs).
describe("settings a saved constants document lacks", () => {
  function constantsReader(body: unknown): ConfigDocumentReader {
    return {
      getConfigDocuments: async () => [{ file: "config/constants.json", body, source: "store", version: 3, updatedAt: null, updatedBy: null, }],
      applyConfigOps: async () => ({ ok: true as const, applied: 0, documents: [] }),
    };
  }
  const compiled = { alpha: 0.01, max_window_days: 14 };
  it("shows a flag_defaults key the saved document lacks from the compiled copy, beside the saved ones", async () => {
    const config = await resolveTowerConfig(constantsReader({ flag_defaults: { alpha: 0.02 } }), { ...fallback(), flagDefaults: compiled });
    expect(config.flagDefaults).toEqual({ alpha: 0.02, max_window_days: 14 });
  });
  it("shows the compiled cap, rate and rules when the saved document has none of them", async () => {
    const config = await resolveTowerConfig(constantsReader({ os_time_zone: "UTC" }), { ...fallback(), flagDefaults: compiled });
    expect(config.flagDefaults).toEqual(compiled);
    expect(config.monthlyCaps).toEqual({ dataUsd: 25 });
    expect(config.operatorRateUsdPerMin).toBe(2);
    expect(config.findingFloorUsd).toBe(25);
  });
  it("reads the smallest finding to show from its own workspace's document, and the compiled one for an unusable amount", async () => {
    const floor = async (saved: unknown) => (await resolveTowerConfig(constantsReader({ finding_floor_usd_per_month: saved }), fallback())).findingFloorUsd;
    expect(await floor(5)).toBe(5);
    expect(await floor(0)).toBe(0);
    for (const unusable of ["5", -1, null]) expect(await floor(unusable)).toBe(25);
  });
});
