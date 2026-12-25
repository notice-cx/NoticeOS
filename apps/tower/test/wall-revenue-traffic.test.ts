// @vitest-environment node
// `projectRevenue` answers "no revenue" before it looks at traffic, so the Wall's
// second trend read is narrowed to the sites with saved daily revenue. The
// specification is the same builder without that narrowing, and the two
// payloads must be equal.

import type { WorkspaceStore } from "@noticeos/postgres";
import { describe, expect, it, vi } from "vitest";
import { writeMediavine, writeRevenue } from "./money";
import { monthRevenue } from "@/lib/wall-revenue";
import { homeMoney } from "@/lib/home-money";
import type { SignalTrendOptions } from "../worker/signal-trends";
import { buildWallPayload, type BuildOptions } from "../worker/wall-payload";
import { writeSignalRun } from "./collected-metrics";
import { createTestStore, type TestStore } from "./postgres-store";
import { addSites } from "./sites";
import { seedRevenueHistory, syntheticRevenueDay } from "./revenue-fixture";
import { shiftRevenueDate } from "../shared/revenue-projection";

/** When true, every trend read ignores `assets`: the unnarrowed Wall. */
const spec = vi.hoisted(() => ({ unnarrowed: false, calls: [] as SignalTrendOptions[] }));

vi.mock("../worker/signal-trends", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../worker/signal-trends")>();
  const read = (options: SignalTrendOptions) => {
    spec.calls.push(options);
    return spec.unnarrowed ? { ...options, assets: undefined } : options;
  };
  return {
    ...actual,
    loadSignalTrends: (store: WorkspaceStore, days?: number, options: SignalTrendOptions = {}) => actual.loadSignalTrends(store, days, read(options)),
    loadSignalTrendsWithTraffic: (store: WorkspaceStore, days?: number, options: SignalTrendOptions = {}) => actual.loadSignalTrendsWithTraffic(store, days, read(options)),
  };
});

const NOW = new Date("2026-09-09T15:00:00Z");
const ZONE = "America/Los_Angeles";
const OPTIONS: BuildOptions = {
  now: NOW,
  osTimeZone: ZONE,
  constants: { dataUsd: 25 },
  integrations: { catalog: [], assets: {} },
  pullConfig: [],
  dashboard: {},
  serpPanel: { assets: {} },
};

/** A site in both of the test's stores (test/sites.ts). */
async function asset(raw: TestStore, id: string): Promise<void> {
  await addSites(raw, [{ id, displayName: id, status: "live", senseOnly: 0, createdAt: NOW.toISOString() }]);
}

/** 84 days of GA4 sessions for an asset with no daily revenue. */
async function trafficOnly(store: WorkspaceStore, id: string): Promise<void> {
  const at = NOW.toISOString();
  const values = [];
  for (let t = Date.parse("2026-06-17T00:00:00Z"); t <= Date.parse("2026-09-08T00:00:00Z"); t += 86_400_000) {
    const date = new Date(t).toISOString().slice(0, 10);
    for (const metric of ["sessions", "active_users"]) values.push({ date, metric, value: 700 });
  }
  await writeSignalRun(store, {
    id: `${id}:traffic`, asset: id, integration: "ga4", credentialRef: "synthetic", propertyRef: "p", finishedAt: at,
    windowStart: "2026-06-17", windowEnd: "2026-09-08", providerRows: 84, observationCount: 168,
  }, values);
}

/** A few days of daily revenue and no traffic at all. */
async function revenueOnly(store: WorkspaceStore, id: string): Promise<void> {
  const days: [string, number][] = [];
  for (let day = 1; day <= 8; day += 1) days.push([`2026-09-0${day}`, 900]);
  await writeMediavine(store, [{ id: 'second-run', asset: id, siteId: 'second-site', start: '2026-09-01', end: '2026-09-08',
    attemptedAt: NOW.toISOString(), days }]);
}

/** Seeds Postgres sites before their signals, then compares both Wall reads. */
async function bothWalls(seed: (raw: TestStore) => Promise<void>, seedStore: (store: WorkspaceStore) => Promise<void> = async () => undefined) {
  const raw = await createTestStore();
  try {
    await seed(raw);
    const store = raw.call;
    await seedStore(store);
    spec.unnarrowed = false;
    spec.calls.length = 0;
    const shipped = await buildWallPayload(store, OPTIONS);
    const shippedCalls = [...spec.calls];
    spec.unnarrowed = true;
    const before = await buildWallPayload(store, OPTIONS);
    spec.unnarrowed = false;
    return { shipped, before, shippedCalls };
  } finally {
    await raw.close();
  }
}

describe("the Wall's revenue traffic is read only for assets with daily revenue", () => {
  it("draws the same Wall as reading every asset's traffic", async () => {
    const { shipped, before, shippedCalls } = await bothWalls(async (raw) => {
      for (const id of ["earning.test", "second.test", "traffic.test", "quiet.test"]) await asset(raw, id);
    }, async (store) => {
      await seedRevenueHistory(store, "earning.test", NOW.toISOString(), "2026-09-08");
      await revenueOnly(store, "second.test");
      await trafficOnly(store, "traffic.test");
    });
    expect(shipped).toEqual(before);
    // One asset projects from traffic, one has revenue and no traffic, and the
    // traffic-only asset still charts its users on the card while owing no projection.
    const card = (id: string) => shipped.assets.find((a) => a.id === id)!;
    expect(card("earning.test").revenueProjection).toMatchObject({ status: "ready" });
    expect(card("second.test").revenueProjection).toMatchObject({ status: "waiting-traffic" });
    expect(card("traffic.test").revenueProjection).toMatchObject({ status: "no-revenue" });
    expect(card("traffic.test").activeUsers.series.length).toBeGreaterThan(0);
    expect(shippedCalls.map((call) => call.assets)).toEqual([undefined, ["earning.test", "second.test"]]);
  });

  it("adds a late Stripe payment once to the existing forecast for its asset", async () => {
    const raw = await createTestStore();
    try {
      const id = "earning.test";
      await asset(raw, id);
      await seedRevenueHistory(raw.call, id, NOW.toISOString(), "2026-09-08");
      const before = await buildWallPayload(raw.call, OPTIONS);
      const original = monthRevenue(before.portfolio, before.assets)!;
      expect(original.pace).not.toBeNull();
      await writeRevenue(raw.call, [{
        asset: id, source: "stripe", date: "2026-09-09", item: "txn_late",
        amountMinor: 2_500, occurredAt: "2026-09-09T06:00:00Z",
      }]);
      const after = await buildWallPayload(raw.call, OPTIONS);
      const updated = monthRevenue(after.portfolio, after.assets)!;
      expect(updated.revenue).toBeCloseTo(original.revenue! + 25, 2);
      expect(updated.pace?.projected).toBeCloseTo(original.pace!.projected + 25, 2);
      const day = (model: typeof original) => model.pace?.points.find(point => point.date === "2026-09-08")?.observed;
      expect(day(updated)).toBeCloseTo(day(original)! + 25, 2);
      const home = homeMoney(after.portfolio, after.assets)!;
      expect(home.projected).toBeCloseTo(updated.pace!.projected, 2);
      const homeBefore = homeMoney(before.portfolio, before.assets)!;
      const localDay = (report: typeof home) => report.days.find(point => point.t === "2026-09-08")!.v!;
      expect(localDay(home)).toBeCloseTo(localDay(homeBefore) + 25, 2);
    } finally {
      await raw.close();
    }
  });

  it("forecasts the same month whatever time zone the workspace uses", async () => {
    const raw = await createTestStore();
    try {
      const id = "earning.test";
      const at = NOW.toISOString();
      await asset(raw, id);
      // Ad revenue and Google Analytics both count Pacific days. One day has
      // four times the traffic, so a day spread over its neighbours shows.
      const days: [string, number][] = [];
      const values = [];
      for (let date = "2026-06-17"; date <= "2026-09-08"; date = shiftRevenueDate(date, 1)) {
        const sessions = syntheticRevenueDay(date, new Set()).sessions * (date === "2026-08-18" ? 4 : 1);
        days.push([date, sessions * 2]);
        for (const metric of ["sessions", "active_users"]) values.push({ date, metric, value: sessions });
      }
      await writeMediavine(raw.call, [{ id: "pacific-revenue", asset: id, siteId: "pacific-site", start: days[0]![0], end: "2026-09-08", attemptedAt: at, days, recordedAt: at }]);
      await writeSignalRun(raw.call, { id: "pacific-traffic", asset: id, integration: "ga4", timeZone: ZONE, finishedAt: at,
        windowStart: days[0]![0], windowEnd: "2026-09-08", provisionalFrom: "2026-09-08" }, values);
      const forecast = async (osTimeZone: string) =>
        (await buildWallPayload(raw.call, { ...OPTIONS, osTimeZone })).assets.find((a) => a.id === id)!.revenueProjection;
      const pacific = await forecast(ZONE);
      expect(pacific).toMatchObject({ status: "ready", historyDays: 55 });
      expect(await forecast("UTC")).toEqual(pacific);
      expect(await forecast("Asia/Tokyo")).toEqual(pacific);
    } finally {
      await raw.close();
    }
  });

  it("makes no traffic read when no asset has daily revenue", async () => {
    const { shipped, before, shippedCalls } = await bothWalls(async (raw) => {
      await asset(raw, "traffic.test");
    }, async (store) => trafficOnly(store, "traffic.test"));
    expect(shipped).toEqual(before);
    expect(shippedCalls).toHaveLength(1); // the card trend read only
  });
});
