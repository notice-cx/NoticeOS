import { describe, expect, it } from "vitest";
import type { AssetCard } from "@shared/wall";
import { siteHealthRow, timelineFromWall } from "@/lib/viz-adapters";
import { wallIssues } from "@/lib/wall-issues";
import type { CredentialSummary, IntegrationHealthItem, IntegrationHealthEvent } from "@noticeos/contract";
import type { ConnectionReads } from "@shared/connection-status";

const NOW = Date.parse("2026-10-14T16:00:00.000Z");

describe("the timeline's marks from the feed", () => {
  it("opens a task's page from its mark, and leaves any other mark unlinked", () => {
    const card = { id: "example.com", displayName: "Example" } as unknown as AssetCard;
    const line = { at: "2026-10-14T12:00:00.000Z", label: "Task done", asset: "example.com", site: "Example", count: 1, tone: "healthy" as const };
    const { events } = timelineFromWall([card], [], [
      { ...line, id: "task:1", kind: "task-done", text: "Faster sign-up page", task: "ex-1w2" },
      { ...line, id: "deploy:1", kind: "deployed", label: "Deployed", text: "Shipped the header" },
    ], () => "/assets/example.com");
    expect(events.map((event) => [event.id, event.href ?? null])).toEqual([["task:1", "/tasks/ex-1w2"], ["deploy:1", null]]);
  });

  it("names the task an overdue review owes as the problem's task", () => {
    const card = { id: "example.com", displayName: "Example", status: "live", pulseReceivedAt: null, dataSources: [], latestPanelDate: "2026-10-06",
      panelReview: { taskId: "ex-4a2", panelDate: "2026-10-06", dueAt: "2026-10-09T00:00:00.000Z", status: "open", closedAt: null, panel: true } } as unknown as AssetCard;
    const connections: ConnectionReads = { credentials: new Map(), items: [], events: [] };
    const review = wallIssues({ assets: [card], attention: [], connections, nowMs: NOW }).find((issue) => issue.key === "review-example.com");
    expect(review?.task).toBe("ex-4a2");
  });
});

describe("observed source onset across health, problem rows and timeline spans", () => {
  const retry = "2026-10-14T15:00:00.000Z";
  const onset = "2026-10-09T15:00:00.000Z";
  const prior = "2026-10-08T15:00:00.000Z";
  const card = { id: "example.com", displayName: "Example", status: "live", pulseReceivedAt: null,
    dataSources: [{ id: "ga4", label: "Analytics", state: "live", observedAt: retry }], panelReview: null } as unknown as AssetCard;
  const credential: CredentialSummary = { provider: "google", source: "store", fields: [], assetsHeld: [], missingFields: [], auth: null, metadata: null,
    keyVersion: 1, createdAt: prior, updatedAt: prior, lastUsedAt: null, lastOkAt: null, lastError: null };
  const failure: IntegrationHealthItem = { id: "daily", provider: "google", capability: "ga4-daily", label: "Daily reports", asset: card.id,
    detail: null, report: null, reportDate: null, state: "failing", lastAttemptAt: retry, lastSuccessAt: null,
    nextAttemptAt: null, failure: "access", code: "access", action: "Review", coverage: "monitored" };
  const event = (at: string, kind: IntegrationHealthEvent["kind"] = "failed", itemId = failure.id): IntegrationHealthEvent =>
    ({ id: `${kind}:${at}`, itemId, provider: "google", label: "Daily reports", asset: card.id, at, kind });
  function expectOnset(items: IntegrationHealthItem[], events: IntegrationHealthEvent[], since: string | null) {
    const connections: ConnectionReads = { credentials: new Map([["google", credential]]), items, events };
    const issues = wallIssues({ assets: [card], attention: [], connections, nowMs: NOW });
    expect(issues).toHaveLength(1);
    expect(issues[0]?.since).toBe(since);
    expect(siteHealthRow(card, connections, NOW).cells[0]?.since).toBe(since);
    expect(timelineFromWall([card], issues, [], () => "/assets/example.com").spans[0]?.from).toBe(since);
  }
  it("keeps a never-successful retried source unknown without a failure transition", () => {
    expectOnset([failure], [], null);
    expectOnset([{ ...failure, lastAttemptAt: new Date(NOW).toISOString() }], [], null);
    expectOnset([{ ...failure, lastSuccessAt: prior }], [], null);
  });
  it("retains a known first failure across retries, including failure reason changes", () => {
    expectOnset([failure], [event(onset), event(retry, "changed")], onset);
    expectOnset([{ ...failure, lastSuccessAt: prior }], [event(onset)], onset);
  });
  it("ignores another source, invalid/future times, and a failure closed by recovery", () => {
    expectOnset([failure], [event(onset, "failed", "other"), event("invalid"), event("2099-01-01")], null);
    expectOnset([failure], [event(prior), event(onset, "recovered"), event(retry)], retry);
    expectOnset([{ ...failure, lastSuccessAt: onset }], [event(prior)], null);
  });
});
