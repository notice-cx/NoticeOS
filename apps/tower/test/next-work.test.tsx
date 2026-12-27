import { expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { recommendationValidity, type RecommendationSubject } from "@shared/recommendation-validity";
import { RecommendationEvidenceProvider } from "@/components/AnalysisEvidence";
import { BrowserRuntimeProvider } from "@/lib/browser-context";
import { createBrowserRuntime } from "@/lib/browser-runtime";
import { understandProduct } from "@/lib/product-understanding";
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

it("finds the task filed for the search a finding names, and not one filed for another search", () => {
  const { data, finding, assess } = input();
  data.flags.open = [];
  finding.scope = { query: "weekly meal plan" };
  const filed = (key: string) => {
    data.handoffTasks = [{ kind: "query", key, taskId: "ex-3", status: "open", closedAt: null }];
    return nextProductWork(data, goal, now, assess);
  };
  expect(filed("weekly meal plan")).toMatchObject({ source: { kind: "finding", key: finding.key }, task: { taskId: "ex-3" } });
  expect(filed("soup recipes")).toMatchObject({ source: { kind: "finding", key: finding.key }, task: null });
});

it("names the task closed last, also when an older one is keyed by the finding", () => {
  const { data, finding, assess } = input();
  data.flags.open = [];
  finding.scope = { query: "weekly meal plan" };
  data.handoffTasks = [
    { kind: "finding", key: finding.key, taskId: "ex-1", status: "closed", closedAt: "2026-07-20T09:00:00.000Z" },
    { kind: "query", key: "weekly meal plan", rule: finding.key, taskId: "ex-2", status: "closed", closedAt: "2026-07-28T09:00:00.000Z" },
  ];
  expect(nextProductWork(data, goal, now, assess)).toMatchObject({ task: { taskId: "ex-2" } });
});

it("suggests no finding the floor hides, and still leaves the one being measured alone", () => {
  const { data, finding, assess } = input();
  const pick = () => nextProductWork(data, goal, now, assess);
  data.flags.open = [];
  finding.revenue = { perMonth: 10, currency: "USD", rate: 0.04 };
  data.executive!.floorUsd = 5;
  expect(pick()).toMatchObject({ source: { kind: "finding", key: finding.key } });
  data.executive!.floorUsd = 25;
  expect(pick()).toBeNull();

  // A check on the hidden finding is known, so it holds back no other work.
  data.executive!.items.push({ ...finding, key: "another", revenue: { ...finding.revenue, perMonth: 40 } });
  const other = pick();
  expect(other).toMatchObject({ source: { kind: "finding", key: "another" } });
  data.watches.open.push({
    id: "trial", metricIntegration: "gsc", metric: "impressions", scope: null,
    refKind: "decision", ref: finding.key, registeredAt: "2026-06-01T00:00:00Z",
    nextCheckDate: "2026-07-06", readings: 0, checks: 1, status: "open",
    outcome: null, outcomeNote: null, closedAt: null, note: null,
  });
  expect(pick()).toEqual(other);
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
  const previous = data.watches.closed.at(-1)!;
  previous.readbackTaskId = "ex-2.1";
  for (const refKind of ["annotation", "decision"] as const) {
    previous.refKind = refKind;
    expect(nextProductWork(data, "Improve bookings", now, assess)).toMatchObject({ mode: "check", mayPublish: false });
    expect(pick()?.mode).toBe("check");
  }
});

it("holds the measured search, offers inspection elsewhere and remembers the outcome by task", () => {
  const { data, finding, assess } = input();
  data.flags.open = [];
  finding.scope = { query: "weekly meal plan" };
  const pick = () => nextProductWork(data, goal, now, assess);
  const review = () => understandProduct(data, [], now, goal, [], pick());
  data.watches.open.push({
    id: "window", metricIntegration: "gsc", metric: "clicks", scope: { query: "soup recipes" },
    refKind: "annotation", ref: "123", readbackTaskId: "ex-3", registeredAt: "2026-06-10T00:00:00Z",
    nextCheckDate: "2026-07-08", readings: 1, checks: 2, status: "open",
    outcome: null, outcomeNote: null, closedAt: null, note: null,
  });
  const watch = data.watches.open[0]!;
  expect(review()).toMatchObject({ work: { mode: "check", source: { key: finding.key }, mayPublish: false },
    plan: { inspectionOnly: true }, agent: { canPublish: false } });
  watch.scope = { query: "Weekly  meal plan" };
  expect(pick()?.mode).toBe("wait");
  expect(review().work).toBeNull();
  watch.scope = null;
  expect(pick()?.mode).toBe("wait");
  watch.scope = { page: "/soup" };
  expect(pick()?.mode).toBe("wait");
  finding.scope = { page: "https://example.com/soup/" };
  expect(pick()?.mode).toBe("wait");
  finding.scope = { page: "/salad" };
  expect(pick()?.mode).toBe("check");
  data.annotations.items.unshift({ id: 123, at: watch.registeredAt, kind: "deploy", ref: "abcdef0", note: "Refs: ex-2" });
  expect(pick()?.mode).toBe("wait");
  data.annotations.items.shift();
  watch.readbackTaskId = "ex-2";
  expect(pick()?.mode).toBe("wait");
  data.watches.closed.unshift({ ...data.watches.open.pop()!, status: "closed", outcome: "kill_confirmed", closedAt: data.generatedAt });
  const after = () => nextProductWork(data, "Improve bookings", now, assess);
  expect(after()).toMatchObject({ mode: "check", mayPublish: false });
  data.watches.closed[0]!.readbackTaskId = "ex-2.1";
  expect(after()).toBeNull();
  data.annotations.items.unshift({ id: 123, at: watch.registeredAt, kind: "deploy", ref: "ex-2", note: null });
  expect(after()).toMatchObject({ mode: "check", mayPublish: false });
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
    const offered = () => screen.queryByRole("link", { name: "Open existing task ex-2" });
    const paused = () => screen.queryByRole("region", { name: "Paused tasks" })?.textContent;
    expect(offered()).toBeNull();
    expect(paused()).toMatch(/ex-2.*count looks wrong/u);
    data.flags.open = [incident];
    view.rerender(ui(true));
    expect(screen.getByRole("link", { name: /ex-1/ })).toBeTruthy();
    expect(paused()).not.toContain("ex-1");
    data.flags.open = [];
    view.rerender(ui(true));
    expect(offered()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Undo correction" }));
    expect(offered()).toBeTruthy();
    expect(paused()).toBeUndefined();
    const finding = data.executive!.items[0]!;
    finding.scope = { query: "weekly meal plan" };
    data.watches.open.push({
      id: "deploy", metricIntegration: "gsc", metric: "clicks", scope: { query: "soup recipes" },
      refKind: "annotation", ref: "123", readbackTaskId: "ex-3", registeredAt: "2026-06-10T00:00:00Z",
      nextCheckDate: "2026-07-08", readings: 1, checks: 2, status: "open",
      outcome: null, outcomeNote: null, closedAt: null, note: null,
    });
    view.rerender(ui(true));
    expect(screen.getByRole("link", { name: /ex-2/ })).toBeTruthy();
    data.watches.open[0]!.scope = finding.scope;
    view.rerender(ui(true));
    expect(screen.queryByRole("link", { name: /ex-2/ })).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    runtime.retire();
  }
});

it("retains the version the owner started editing and shows a conflict without claiming success", async () => {
  const { data } = input();
  const id = crypto.randomUUID();
  const remote = { version: 1, goal, history: [], active: null, mayPublish: false as const };
  const writes: unknown[] = [];
  const runtime = createBrowserRuntime({ mode: "hosted", workspaceId: id, principalId: id,
    sessionId: crypto.randomUUID(), clientGeneration: 1 }, {
    origin: window.location.origin, sendAnswer: async () => {},
    fetch: async (_url, init) => {
      writes.push(JSON.parse(String(init?.body)));
      return writes.length === 1 ? Response.json(remote) : Response.json({ error: "goal_changed" }, { status: 409 });
    },
  });
  const ui = () => <BrowserRuntimeProvider value={{ runtime, workspaceLabel: "Example", workspaceRole: "operator" }}>
    <MemoryRouter><RecommendationEvidenceProvider data={data} nowMs={now}>
      <ProductGoal data={data} readings={[]} nowMs={now} />
    </RecommendationEvidenceProvider></MemoryRouter>
  </BrowserRuntimeProvider>;
  const view = render(ui());
  try {
    fireEvent.change(screen.getByRole("textbox"), { target: { value: goal } });
    fireEvent.click(screen.getByRole("button", { name: "Save goal" }));
    expect(await screen.findByText(goal, { selector: "p" })).toBeTruthy();
    expect(writes[0]).toEqual({ createdAt: data.asset.createdAt, expect: 0, goal,
      plan: { audience: "Everyone", baseline: null, target: null, checkOn: null } });
    fireEvent.click(screen.getByRole("button", { name: "Edit goal" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "A different goal" } });
    data.productGoal = { ...remote, version: 2, goal: "A newer change" };
    view.rerender(ui());
    fireEvent.click(screen.getByRole("button", { name: "Save goal" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(writes[1]).toMatchObject({ expect: 1 });
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("A different goal");
  } finally {
    view.unmount();
    runtime.retire();
  }
});
