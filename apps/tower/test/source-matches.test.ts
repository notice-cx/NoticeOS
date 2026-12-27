import { expect, it } from "vitest";
import type { SourceReading } from "@shared/connection-status";
import { answerSource, isSourceAnswer, readDecisions } from "@shared/source-match";
import { shiftLabel } from "@shared/surface";
import { goalMeasurements } from "@/lib/goal-measures";
import { baselineGap } from "@/lib/goal-gap";
import { findSources, ownEvidence, savedDecisions } from "@/lib/source-matches";
import { everyTabPayload } from "./asset-detail-fixture";

const now = Date.parse("2026-07-05T14:00:00Z");
const reading = (id: string, kind: SourceReading["kind"] = "working"): SourceReading =>
  ({ id, kind, provider: "google", label: id, observedAt: null, detail: null, site: null });
function product(siteUrl: string, domain = "shop.example.com") {
  const data = everyTabPayload();
  data.asset = { ...data.asset, id: domain, domain };
  const lane = data.integrations.lanes.find(row => row.cell.laneId === "gsc")!;
  data.integrations = { ...data.integrations, lanes: [{ ...lane, mapping: [{ name: "siteUrl", value: siteUrl }], mappingSource: "register" }] };
  data.performance.webSearchClicks.google = { series: Array.from({ length: 28 }, (_, index) => ({ t: shiftLabel("2026-06-05", index), v: 10 })),
    provisionalFrom: null, collectedAt: null, timeZoneChanges: [] };
  return data;
}
const find = (data: ReturnType<typeof product>, decisions: ReturnType<typeof savedDecisions> = []) =>
  findSources(data, [reading("gsc")], decisions);
const measured = (data: ReturnType<typeof product>, decisions?: ReturnType<typeof savedDecisions>) =>
  goalMeasurements(ownEvidence(data, find(data, decisions)), now).usable.some(item => item.baseline.measure === "gsc/clicks");

it("uses a source at the product's own address and asks about a wider or different one", () => {
  expect(find(product("https://shop.example.com/"))).toContainEqual(expect.objectContaining({ source: "gsc", unclear: false }));
  expect(measured(product("https://shop.example.com/"))).toBe(true);
  for (const site of ["sc-domain:example.com", "https://staging.example.com/", "https://shop.example.com.example.net/"]) {
    const data = product(site), row = find(data).find(item => item.source === "gsc")!;
    expect(row).toMatchObject({ unclear: true, answer: null });
    expect(measured(data)).toBe(false);
    expect(baselineGap({ goal: "More search clicks", measurements: { usable: [], short: [] }, sources: find(data),
      readings: [], asset: data.asset.id, editing: true }).text).toMatch(/^Confirm that Google Search Console/);
    expect(measured(data, answerSource([], { ...row, match: true }, now))).toBe(true);
  }
});

it("drops everything a rejected source supplied, keeps the rest, and can be undone", () => {
  const data = product("https://shop.example.com/");
  data.metrics = [{ name: "signups", last24h: 3, avg7d: 3, total: 9, series: [] }];
  const before = structuredClone(data);
  const row = find(data).find(item => item.source === "gsc")!;
  const rejected = answerSource([], { ...row, match: false }, now);
  const own = ownEvidence(data, find(data, rejected));
  expect(own.performance.webSearchClicks.google.series).toEqual([]);
  expect(own.executive?.items.filter(item => item.sources.some(source => source.startsWith("gsc/")))).toEqual([]);
  expect(baselineGap({ goal: "More search clicks", measurements: goalMeasurements(own, now), sources: find(data, rejected),
    readings: [], asset: data.asset.id, editing: false }).link).toEqual({ label: "Change Google Search Console",
    to: "/integrations?connect=google&asset=shop.example.com" });
  expect(own.metrics).toEqual(data.metrics);
  expect(own.flags).toBe(data.flags);
  // A result measured by the rejected source says nothing about this product.
  const check = { id: "older", metricIntegration: "gsc", metric: "clicks", scope: null, refKind: "manual", ref: "older", registeredAt: "2026-06-01T00:00:00Z",
    nextCheckDate: null, readings: 1, checks: 1, status: "closed", outcome: "inconclusive", outcomeNote: null, closedAt: "2026-07-01T00:00:00Z", note: null } as const;
  const other = { ...check, id: "other", metricIntegration: "ga4" } as const;
  const watches = { open: [], history: [], closed: [check, other], earlier: [check, other] };
  expect(ownEvidence({ ...data, watches }, find(data, rejected)).watches).toEqual({ ...watches, closed: [other], earlier: [other] });
  expect(data).toEqual(before);
  expect(ownEvidence(data, find(data, answerSource(rejected, { ...row, match: null }, now)))).toBe(data);

  const report = find(data).find(item => item.source === "nightly-report")!;
  const silent = ownEvidence(data, find(data, answerSource([], { ...report, match: false }, now)));
  expect(silent.metrics).toEqual([]);
  expect(silent.freshness.pulseReceivedAt).toBeNull();
  expect(silent.productEvidence.negativeFeedback).toBeNull();
});

it("asks again when the source is pointed somewhere else", () => {
  const first = product("sc-domain:example.com");
  const confirmed = answerSource([], { ...find(first).find(item => item.source === "gsc")!, match: true }, now);
  expect(measured(first, confirmed)).toBe(true);
  expect(measured(product("https://other.example.com/"), confirmed)).toBe(false);
});

it("lists no source that isn't connected, and reads a damaged save as no answer", () => {
  const data = product("https://shop.example.com/");
  const listed = () => findSources(data, [reading("gsc", "not-connected")], []).map(row => row.source);
  // The history a disconnected source left still counts, so it can still be rejected.
  expect(listed()).toContain("gsc");
  data.performance.webSearchClicks.google = { ...data.performance.webSearchClicks.google, series: [] };
  expect(listed()).not.toContain("gsc");
  for (const raw of [null, "{", "{}", JSON.stringify([{ source: "gsc", ref: "x", match: null, at: 1 }]), JSON.stringify([{ source: "billing", ref: "x", match: true, at: 1 }])]) {
    expect(savedDecisions(raw)).toEqual([]);
  }
  expect(isSourceAnswer({ source: "gsc", ref: "x".repeat(301), match: true })).toBe(false);
  expect(readDecisions([{ source: "gsc", ref: "x", match: true, at: now }])).toHaveLength(1);
});
