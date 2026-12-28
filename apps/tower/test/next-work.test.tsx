import { expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { recommendationValidity, type RecommendationSubject } from "@shared/recommendation-validity";
import { RecommendationEvidenceProvider } from "@/components/AnalysisEvidence";
import { BrowserRuntimeProvider } from "@/lib/browser-context";
import { createBrowserRuntime } from "@/lib/browser-runtime";
import { understandProduct } from "@/lib/product-understanding";
import { judgeEffect } from "@noticeos/contract/release-plan";
import type { WatchWindowItem } from "@shared/asset-detail";
import { nextProductWork, type Learned } from "@/lib/next-work";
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
  }, now, false);
  return { data, finding, assess };
}

it("rechecks the goal, available evidence, prior decisions and freshness of existing work", () => {
  const { data, finding, assess } = input();
  const pick = () => nextProductWork(data, goal, now, assess, false);
  expect(pick()).toMatchObject({ mode: "protect", task: { taskId: "ex-1" } });
  data.flags.open = [];
  expect(nextProductWork(data, "Improve bookings", now, assess, false)).toBeNull();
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
    return nextProductWork(data, goal, now, assess, false);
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
  expect(nextProductWork(data, goal, now, assess, false)).toMatchObject({ task: { taskId: "ex-2" } });
});

it("suggests no finding the floor hides, and still leaves the one being measured alone", () => {
  const { data, finding, assess } = input();
  const pick = () => nextProductWork(data, goal, now, assess, false);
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
  const pick = () => nextProductWork(data, goal, now, assess, false);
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
    expect(nextProductWork(data, "Improve bookings", now, assess, false)).toMatchObject({ mode: "check", mayPublish: false });
    expect(pick()?.mode).toBe("check");
  }
});

it("holds the measured search, offers inspection elsewhere and remembers the outcome by task", () => {
  const { data, finding, assess } = input();
  data.flags.open = [];
  finding.scope = { query: "weekly meal plan" };
  const pick = () => nextProductWork(data, goal, now, assess, false);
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
  const after = () => nextProductWork(data, "Improve bookings", now, assess, false);
  expect(after()).toMatchObject({ mode: "check", mayPublish: false });
  data.watches.closed[0]!.readbackTaskId = "ex-2.1";
  expect(after()).toBeNull();
  data.annotations.items.unshift({ id: 123, at: watch.registeredAt, kind: "deploy", ref: "ex-2", note: null });
  expect(after()).toMatchObject({ mode: "check", mayPublish: false });
});

it("lets other work go ahead while a planned change waits for its deploy", () => {
  const { data, finding, assess } = input();
  data.flags.open = [];
  const plan: WatchWindowItem = {
    id: "plan-1", metricIntegration: "ga4", metric: "sessions", scope: null, refKind: "manual", ref: "Shorter booking form",
    registeredAt: "2026-07-01T00:00:00Z", nextCheckDate: null, readings: 0, checks: 1, status: "open",
    outcome: null, outcomeNote: null, closedAt: null, note: null, waiting: true,
  };
  data.watches.open = [plan];
  const review = () => understandProduct(data, [], now, goal, [], nextProductWork(data, goal, now, assess, false));
  const measured = "A change is already being measured.";
  expect(review()).toMatchObject({ work: { source: { key: finding.key } } });
  expect(review().work?.mode).not.toBe("wait");
  expect(review().plan.evidence).not.toBe(measured);
  delete plan.waiting;
  expect(review()).toMatchObject({ work: null, plan: { evidence: measured } });
});

const closedCheck = (id: string, more: Partial<WatchWindowItem> = {}): WatchWindowItem => ({
  id, metricIntegration: "gsc", metric: "clicks", scope: null, refKind: "annotation", ref: "ex-2", registeredAt: "2026-06-01T00:00:00Z",
  nextCheckDate: null, readings: 3, checks: 3, status: "closed", outcome: "ship_confirmed", outcomeNote: null,
  closedAt: "2026-07-01T00:00:00Z", note: null, ...more,
});
/** A check as it is stored, judged against a 1% goal. */
const measured = (pct: number, expected = 10, facts: Partial<Parameters<typeof judgeEffect>[0]> = {}) => {
  const plan = { expected_pct: expected, audience: null, safety: null, comparison: { page: "/other" } };
  return { plan, effect: judgeEffect({ plan, goal: { direction: "up", min_delta_pct: 1 }, beforeAfterPct: 80,
    compared: { pct, low: pct - 0.5, high: pct + 0.5 }, savedLate: false, overlapping: false, ...facts }) };
};

it("gives each past result its own next step and says which check it came from", () => {
  const { data, finding, assess } = input();
  data.flags.open = [];
  data.handoffTasks = [{ kind: "finding", key: finding.key, taskId: "ex-2", status: "closed", closedAt: "2026-06-01T00:00:00Z" }];
  const after = (...checks: WatchWindowItem[]) => {
    data.watches.closed = checks;
    return nextProductWork(data, goal, now, assess, false)!;
  };
  const gain = after(closedCheck("gain", measured(3)));
  expect(gain).toMatchObject({ mode: "prepare", past: { id: "gain", compared: true }, mayPublish: false });
  expect(gain.why).toContain("+3% against something that did not get the change (likely between +2.5% and +3.5%)");
  expect(after(closedCheck("miss", measured(0)))).toMatchObject({ mode: "wait", past: { id: "miss" }, mayPublish: false });
  const harm = after(closedCheck("harm", measured(-3)));
  expect(harm).toMatchObject({ mode: "check", past: { id: "harm" }, mayPublish: false });
  expect(harm.why).toContain("On Jul 1, 2026, Google clicks measured −3%");

  // A rise with nothing to compare against is not a gain, however large.
  const rise = after(closedCheck("rise", { goalComparison: { actualPct: 80, goalPct: 10 } }));
  expect(rise).toMatchObject({ mode: "check", past: { id: "rise", compared: false } });
  expect(rise.why).toContain("rose 80% after the change. Nothing without the change was measured beside it.");
  for (const [facts, why] of [[{ plan: null }, "Nothing without the change was measured beside it."], [{ overlapping: true }, "Another change was recorded in the same days."],
    [{ savedLate: true }, "The prediction was saved after the change shipped."]] as const) {
    expect(after(closedCheck("unproven", measured(80, 10, facts)))).toMatchObject({ mode: "check", success: rise.success, why: expect.stringContaining(why), past: { compared: false } });
  }
  const missing = after(closedCheck("missing", { outcome: "unmeasurable" }));
  expect(missing.why).toContain("couldn’t be measured");
  expect(new Set([gain, harm, rise, missing].map(work => work.success)).size).toBe(4);
});

it("keeps an earlier harm or miss when a later check can't tell, also after newer checks push it off the list", () => {
  const { data, finding, assess } = input();
  data.flags.open = [];
  data.handoffTasks = [{ kind: "finding", key: finding.key, taskId: "ex-2", status: "closed", closedAt: "2026-06-01T00:00:00Z" }];
  const pick = () => nextProductWork(data, goal, now, assess, false)!;
  const missing = closedCheck("missing", { outcome: "unmeasurable" }), unclear = closedCheck("unclear");
  data.watches.closed = [missing, unclear, closedCheck("miss", measured(0))];
  expect(pick()).toMatchObject({ mode: "wait", past: { id: "miss" } });
  data.watches.closed = [missing, unclear, closedCheck("gain", measured(3))];
  expect(pick()).toMatchObject({ mode: "check", past: { id: "unclear" } });
  data.watches.closed = ["a", "b", "c", "d"].map(id => closedCheck(id, { ref: "ex-9" }));
  data.watches.earlier = [closedCheck("miss", measured(0))];
  expect(pick()).toMatchObject({ mode: "wait", past: { id: "miss" } });
  // Someone filed the finding again after the result.
  data.handoffTasks = [{ kind: "finding", key: finding.key, taskId: "ex-5", status: "open", closedAt: null }];
  data.watches.earlier[0]!.refKind = "decision";
  data.watches.earlier[0]!.ref = finding.key;
  data.watches.earlier[0]!.readbackTaskId = "ex-2";
  expect(pick()).toMatchObject({ mode: "check", past: { id: "miss" }, task: { taskId: "ex-5" } });
});

it("lowers the prediction after three overestimates of one kind of change, and holds a kind the owner has not cleared", () => {
  const { data, finding, assess } = input();
  data.flags.open = [];
  const task = { kind: "query" as const, status: "closed" as const, closedAt: "2026-06-01T00:00:00Z", rule: "another" };
  data.handoffTasks = [
    { kind: "finding", key: finding.key, taskId: "ex-2", status: "open", closedAt: null, changeClass: "copy", likelihood: 0.6 },
    ...["ex-3", "ex-4", "ex-5"].map(taskId => ({ ...task, key: taskId, taskId, changeClass: "copy" as const })),
  ];
  const checks = ["ex-3", "ex-4", "ex-5"].map(ref => closedCheck(ref, { ref, ...measured(0, 4) }));
  const pick = (learned?: Learned) => nextProductWork(data, goal, now, assess, false, learned)!;
  data.watches.closed = checks.slice(1);
  expect(pick()).toMatchObject({ mode: "prepare" });
  expect(pick().prediction).toBeUndefined();
  // The third can be another product's: predictions are kept by kind of change.
  const elsewhere = { id: "elsewhere", change: "copy" as const, closedAt: "2026-06-20T00:00:00Z",
    expectedPct: 4, pct: 0 };
  expect(pick({ history: [elsewhere] }).prediction).toMatchObject({ stated: 0.6, adjusted: 0.4 });
  data.watches.closed = checks;
  expect(pick()).toMatchObject({ mode: "prepare", prediction: { stated: 0.6, adjusted: 0.4 }, mayPublish: false });
  // A result whose kind of change nobody recorded grades nothing.
  delete data.handoffTasks[3]!.changeClass;
  expect(pick().prediction).toBeUndefined();

  const reason = "Bookings failed after the headline change on Jul 2.";
  expect(pick({ held: [{ change: "copy", reason }] })).toMatchObject({ mode: "wait", why: expect.stringContaining(reason), mayPublish: false });
  expect(pick({ held: [{ change: "infra", reason }] }).mode).toBe("prepare");
  expect(pick({ held: [] }).mode).toBe("prepare");

  // The product's own recovery record holds the same way, and an unreadable one never looks clear.
  const recorded = (releaseRecovery: unknown) => {
    Object.assign(data, { releaseRecovery });
    return pick();
  };
  const suspended = (kind: string, reason = "failed") => ({ suspension: { known: true, kinds: [{ kind, releaseId: 7, since: Date.parse("2026-07-02T09:00:00Z"), reason }] } });
  expect(recorded(suspended("copy"))).toMatchObject({ mode: "wait", why: expect.stringContaining("Undoing a release didn’t work. That was recorded on Jul 2, 2026.") });
  expect(recorded(suspended("copy", "unverified")).why).toContain("Nobody has confirmed that undoing a release worked.");
  expect(recorded(suspended("infra")).mode).toBe("prepare");
  for (const unread of [{ suspension: { known: false } }, {}, undefined]) expect(recorded(unread).mode).toBe("wait");
  for (const clear of [null, { suspension: { known: true, kinds: [] } }]) expect(recorded(clear).mode).toBe("prepare");
});

it("shows what was set aside and why, beside the next idea, with a way to the result", () => {
  const { data, finding } = input();
  // Saved goals are kept per product and creation time for the whole page.
  data.asset.createdAt = "2026-01-02T00:00:00Z";
  data.flags.open = [];
  const other = { ...finding, key: "another", summary: "Shorten the guide titles" };
  data.executive!.items.push(other);
  data.handoffTasks = [
    { kind: "finding", key: finding.key, taskId: "ex-2", status: "closed", closedAt: "2026-06-01T00:00:00Z" },
    { kind: "finding", key: other.key, taskId: "ex-6", status: "open", closedAt: null },
  ];
  data.watches.closed = [closedCheck("miss", measured(0))];
  const store = new Map<string, string>();
  const runtime = createBrowserRuntime({ mode: "standalone", clientGeneration: 1 }, {
    origin: window.location.origin, fetch: vi.fn(), sendAnswer: async () => {},
    storage: { getItem: key => store.get(key) ?? null, setItem: (key, value) => { store.set(key, value); }, removeItem: key => { store.delete(key); } },
  });
  const ui = (overview: boolean) => <BrowserRuntimeProvider value={{ runtime, workspaceLabel: null }}>
    <MemoryRouter><RecommendationEvidenceProvider data={data} nowMs={now}>
      <ProductGoal data={data} readings={[]} nowMs={now} overview={overview} />
    </RecommendationEvidenceProvider></MemoryRouter>
  </BrowserRuntimeProvider>;
  const view = render(ui(false));
  try {
    fireEvent.change(screen.getByRole("textbox"), { target: { value: goal } });
    fireEvent.click(screen.getByRole("button", { name: "Save goal" }));
    view.rerender(ui(true));
    expect(screen.getByRole("link", { name: /ex-6/ })).toBeTruthy();
    expect(screen.getByText(/^Not repeating/).textContent).toContain(finding.summary);
    expect(screen.getByRole("link", { name: "See past results" }).getAttribute("href")).toBe(`/assets/${data.asset.id}/activity`);
  } finally {
    view.unmount();
    runtime.retire();
  }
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
