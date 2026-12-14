import { expect, it } from "vitest";
import type { SourceReading } from "@shared/connection-status";
import { createOwnerStorage } from "@/lib/browser-storage";
import { productGoalKey, productStart, readProductGoal } from "@/lib/product-start";
import { correctionKey, readCorrections, understandProduct } from "@/lib/product-understanding";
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
  const revoked = understandProduct(data, [source], now, null, []);
  const reconnected = understandProduct(data, [restored], now, null, []);
  expect(revoked.plan.inspectionOnly).toBe(true);
  expect(revoked.agent.instruction).not.toBe(reconnected.agent.instruction);
  expect(revoked.observations).toEqual(reconnected.observations);
  restored.site!.incomplete = 1;
  expect(productStart(data, [restored], now, null).access).toMatch(/incomplete/);
});

it("separates dated evidence and competing interpretations, with failed checks taking priority", () => {
  const data = input();
  data.metrics[0]!.last24h = 63;
  const start = understandProduct(data, [], now, null, []);
  data.productEvidence.negativeFeedback = 5;
  const conflict = understandProduct(data, [], now, null, []);
  expect(conflict.agent.instruction).not.toBe(start.agent.instruction);
  expect(conflict.plan.inspectionOnly).toBe(true);
  expect(conflict.observations.map(row => row.day)).toEqual(["2026-07-05", "2026-07-05"]);
  data.productEvidence.code = { tests: false, build: true, generatedAt: new Date(now).toISOString() };
  const broken = understandProduct(data, [], now, null, []);
  expect(broken.observations).toHaveLength(3);
  expect(broken.agent.instruction).not.toBe(conflict.agent.instruction);
  data.productEvidence.code.generatedAt = "2026-06-01T00:00:00.000Z";
  expect(understandProduct(data, [], now, null, []).agent).toEqual(conflict.agent);
  data.productEvidence.reportedAt = data.productEvidence.code.generatedAt;
  const stale = understandProduct(data, [], now, null, []);
  expect(stale.plan.inspectionOnly).toBe(true);
  expect(stale.observations).toHaveLength(2);
  expect(stale.agent.instruction).not.toBe(conflict.agent.instruction);
});

it("keeps evidence when changing, undoing or expiring a correction and never grants release permission", () => {
  const data = input();
  const start = understandProduct(data, [], now, null, []);
  const goal = start.plan.goal;
  const prior = { previous: start.plan.next, audience: "First-time visitors", reason: "obstacle", at: now - 1 };
  const current = { ...prior, reason: "timing", at: now, canPublish: true };
  const history = readCorrections(JSON.stringify([prior, current]));
  const reviewed = understandProduct(data, [], now, goal, history);
  expect(reviewed.plan.inspectionOnly).toBe(true);
  expect(reviewed.agent.instruction).toContain(current.audience);
  expect(reviewed.agent.instruction).not.toBe(understandProduct(data, [], now, goal, history.slice(0, 1)).agent.instruction);
  expect(reviewed.observations).toEqual(start.observations);
  expect(reviewed.agent.canPublish).toBe(false);
  const undone = understandProduct(data, [], now, goal, [...history, { ...history[1]!, reason: null }]);
  expect(undone.agent).toEqual(start.agent);
  expect(understandProduct(data, [], now + 7 * 86_400_000, goal, history).active).toBeNull();
  expect(readCorrections(JSON.stringify([{ ...prior, reason: "publish" }, { ...prior, reason: "constructor" }]))).toEqual([]);
  const key = correctionKey(data.asset, goal);
  expect(correctionKey({ ...data.asset, id: "other.example" }, goal)).not.toBe(key);
  expect(correctionKey(data.asset, "A changed goal")).not.toBe(key);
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
