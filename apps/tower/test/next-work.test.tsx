import { expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { recommendationValidity, type RecommendationSubject } from "@shared/recommendation-validity";
import { RecommendationEvidenceProvider } from "@/components/AnalysisEvidence";
import { BrowserRuntimeProvider } from "@/lib/browser-context";
import { createBrowserRuntime } from "@/lib/browser-runtime";
import { nextProductWork } from "@/lib/next-work";
import { ProductGoal } from "@/routes/asset-detail/ProductGoal";
import { everyTabPayload } from "./asset-detail-fixture";

const now = Date.parse("2026-07-05T12:00:00Z");
const goal = "Increase impressions";
function input() {
  const data = everyTabPayload();
  const finding = data.executive!.items[0]!;
  data.recommendationEvidence = {
    available: true, truncated: false,
    reports: finding.sources.map(source => ({
      source, status: "success", reportDate: finding.windowEnd, collectedAt: "2026-07-05T11:00:00.000Z",
    })),
  };
  data.handoffTasks = [
    { kind: "finding", key: finding.key, taskId: "ex-2", status: "open", closedAt: null },
    { kind: "alert", key: String(data.flags.open[0]!.id), taskId: "ex-1", status: "open", closedAt: null },
  ];
  const assess = (subject: RecommendationSubject) => recommendationValidity(subject, {
    generatedAt: data.executive!.generatedAt, sources: data.recommendationEvidence!,
    handoffs: data.handoffTasks, taskSnapshotAt: data.operator.capturedAt,
    annotations: data.annotations, decisions: data.decisions,
  }, now);
  return { data, finding, assess };
}

it("rechecks the goal, available evidence, prior decisions and freshness of existing work", () => {
  const { data, finding, assess } = input();
  const pick = () => nextProductWork(data, goal, now, assess);
  expect(pick()).toMatchObject({ mode: "protect", task: { taskId: "ex-1" } });
  data.flags.open = [];
  expect(nextProductWork(data, "Improve bookings", now, assess)).toBeNull();
  expect(pick()).toMatchObject({ mode: "prepare", task: { taskId: "ex-2" } });
  data.recommendationEvidence!.truncated = true;
  expect(pick()?.mode).toBe("check");
  data.operator.capturedAt = "2026-06-01T00:00:00Z";
  expect(pick()).toMatchObject({ mode: "check", task: null });
  data.decisions.push({ kind: "finding", key: finding.key, status: "dismissed",
    updatedAt: data.generatedAt, decidedAt: data.generatedAt });
  expect(pick()).toBeNull();
});

it("keeps a comparison intact and checks an adverse result before suggesting another test", () => {
  const { data, finding, assess } = input();
  const pick = () => nextProductWork(data, goal, now, assess);
  data.watches.open.push({
    id: "trial", metricIntegration: "gsc", metric: "impressions", scope: null,
    refKind: "decision", ref: finding.key, registeredAt: "2026-06-01T00:00:00Z",
    nextCheckDate: "2026-07-06", readings: 0, checks: 1, status: "open",
    outcome: null, outcomeNote: null, closedAt: null, note: null,
  });
  expect(pick()?.mode).toBe("protect");
  data.flags.open = [];
  expect(pick()?.mode).toBe("wait");
  data.watches.closed.push({ ...data.watches.open.pop()!, refKind: "annotation", ref: "ex-2",
    status: "closed", outcome: "kill_confirmed", closedAt: data.generatedAt });
  expect(nextProductWork(data, "Improve bookings", now, assess)).toMatchObject({ mode: "check", mayPublish: false });
});

it("moves from a saved goal to one linked task, changing focus as the issue clears, without requesting a release", () => {
  const { data } = input();
  const fetch = vi.fn();
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  };
  const runtime = createBrowserRuntime({ mode: "standalone", clientGeneration: 1 }, {
    origin: window.location.origin, storage, fetch, sendAnswer: async () => {},
  });
  const ui = (overview: boolean) => <BrowserRuntimeProvider value={{ runtime, workspaceLabel: null }}>
    <MemoryRouter>
      <RecommendationEvidenceProvider data={data} nowMs={now}>
        <ProductGoal data={data} readings={[]} nowMs={now} overview={overview} />
      </RecommendationEvidenceProvider>
    </MemoryRouter>
  </BrowserRuntimeProvider>;
  const view = render(ui(false));
  try {
    fireEvent.change(screen.getByRole("textbox"), { target: { value: goal } });
    fireEvent.click(screen.getByRole("button", { name: "Save goal" }));
    view.rerender(ui(true));
    expect(screen.getByText(goal)).toBeTruthy();
    expect(screen.getByRole("link", { name: /ex-1/ }).getAttribute("href")).toBe("/tasks/ex-1");
    expect(screen.queryByRole("link", { name: /ex-2/ })).toBeNull();
    const incident = data.flags.open[0]!;
    data.flags.open = [];
    view.rerender(ui(true));
    expect(screen.getByRole("link", { name: /ex-2/ }).getAttribute("href")).toBe("/tasks/ex-2");
    const panel = screen.getByText("Why this check?");
    fireEvent.click(panel);
    fireEvent.click(screen.getByRole("button", { name: "Correct this" }));
    fireEvent.click(screen.getByRole("button", { name: "Save correction" }));
    expect(screen.queryByRole("link", { name: /ex-2/ })).toBeNull();
    data.flags.open = [incident];
    view.rerender(ui(true));
    expect(screen.getByRole("link", { name: /ex-1/ })).toBeTruthy();
    data.flags.open = [];
    view.rerender(ui(true));
    expect(screen.queryByRole("link", { name: /ex-2/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Undo correction" }));
    expect(screen.getByRole("link", { name: /ex-2/ })).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    runtime.retire();
  }
});
