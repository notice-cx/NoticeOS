import { expect, it } from "vitest";
import type { SourceReading } from "@shared/connection-status";
import { createOwnerStorage } from "@/lib/browser-storage";
import { productGoalKey, productStart, readProductGoal } from "@/lib/product-start";
import { everyTabPayload } from "./asset-detail-fixture";

const now = Date.parse("2026-07-05T14:00:00Z");
function input() {
  const data = everyTabPayload();
  data.metrics = [{ name: "route_downloads", last24h: 0, avg7d: 34, total: 250, series: [] }];
  return data;
}

it("keeps a measured zero, discards old observations and lets a correction change the next check", () => {
  const data = input();
  const recommendation = productStart(data, [], now, null);
  expect(recommendation.evidence).toContain("0 route downloads");
  expect(recommendation.goal).toMatch(/downloads/);
  const corrected = productStart(data, [], now, "Increase bookings");
  expect(corrected.goal).toBe("Increase bookings");
  expect(corrected.next).not.toBe(recommendation.next);
  const late = productStart(data, [], now + 7 * 86_400_000, corrected.goal);
  expect(late.goal).toBe(corrected.goal);
  expect(late.partial).toBe(true);
  expect(late.evidence).not.toContain("route downloads");
  expect(late.next).not.toBe(corrected.next);
});

it("does not optimize an unknown failure counter", () => {
  const data = input();
  const original = productStart(data, [], now, null);
  data.metrics[0]!.name = "failed_downloads";
  expect(productStart(data, [], now, null).goal).not.toBe(original.goal);
});

it("prioritizes failing checks and negative feedback without making either a growth goal", () => {
  const data = input();
  const previous = productStart(data, [], now, null);
  data.metrics.push({ ...data.metrics[0]!, name: "negative_feedback", last24h: 12 });
  const feedback = productStart(data, [], now, previous.goal);
  expect(feedback.evidence).toContain("12");
  data.metrics.push({ ...data.metrics[0]!, name: "tests_failed", last24h: 8 });
  const broken = productStart(data, [], now, null);
  expect(broken.evidence).toContain("8");
  expect(broken.next).not.toBe(feedback.next);
  expect(broken.goal).toBe(previous.goal);
});

it("uses the current source's access facts and drops a revoked warning after reconnection", () => {
  const data = input();
  const source: SourceReading = {
    id: "ga4", provider: "google", kind: "failing", label: "Analytics", observedAt: null, detail: null,
    site: {
      key: data.asset.id, asset: data.asset.id, kind: "failing", missing: 0, incomplete: 0, overdue: 0,
      lastSuccessAt: null, works: [], failure: {
        id: "failure", provider: "google", capability: "ga4-daily", label: "Analytics", asset: data.asset.id,
        detail: null, report: null, reportDate: null, state: "failing", lastAttemptAt: data.generatedAt,
        lastSuccessAt: null, nextAttemptAt: null, failure: "access", code: "google_oauth_revoked", action: "", coverage: "monitored",
      },
    },
  };
  expect(productStart(data, [source], now, null).access).toMatch(/revoked/);
  const restored: SourceReading = { ...source, kind: "working", site: { ...source.site!, kind: "working", failure: null } };
  expect(productStart(data, [restored], now, null).access).toBeNull();
  restored.site!.incomplete = 1;
  expect(productStart(data, [restored], now, null).access).toMatch(/incomplete/);
});

it("keeps a goal within the signed-in owner, workspace and product lifetime", () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  };
  const owner = { mode: "hosted", principalId: crypto.randomUUID(), workspaceId: crypto.randomUUID(),
    sessionId: crypto.randomUUID(), clientGeneration: 0 };
  const prefs = createOwnerStorage(owner, storage);
  const { asset } = input();
  prefs.write(productGoalKey(asset), "Finish a booking");
  expect(readProductGoal(createOwnerStorage(owner, storage), asset)).toBe("Finish a booking");
  expect(readProductGoal(prefs, { ...asset, createdAt: "2026-07-06" })).toBeNull();
  for (const field of ["principalId", "workspaceId", "sessionId"]) {
    const other = createOwnerStorage({ ...owner, [field]: crypto.randomUUID() }, storage);
    expect(readProductGoal(other, asset)).toBeNull();
  }
});
