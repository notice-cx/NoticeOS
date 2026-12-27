import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssetDetailPayload, WatchWindowItem } from "@shared/asset-detail";
import type { MeasuredEffect } from "@noticeos/contract/release-plan";
import { AssetDetailRoute } from "@/routes/AssetDetailRoute";
import { everyTabPayload } from "./asset-detail-fixture";
import { cleanup, fireEvent, render, screen, waitFor, within } from "./render";

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const dayAgo = (days: number) => ago(days).slice(0, 10);

const open: WatchWindowItem = {
  id: "redesign", metricIntegration: "ga4", metric: "sessions", scope: null, refKind: "manual", ref: "Original redesign",
  registeredAt: ago(40), nextCheckDate: dayAgo(12), finalCheckDate: dayAgo(12), readings: 1, checks: 2, status: "open",
  outcome: null, outcomeNote: null, closedAt: null, note: null,
};
const PLAN = { expected_pct: 20, audience: "Every visitor", safety: "Signing up", comparison: { asset: "northwind.example" } };
const waiting: WatchWindowItem = {
  ...open, id: "plan-1", ref: "28-day signup test", registeredAt: ago(1), nextCheckDate: null, finalCheckDate: null, readings: 0,
  plan: PLAN, releasedAt: null, waiting: true,
};
const span = (total: number, days = 28) => ({ start: "2026-05-04", end: "2026-05-31", days, span_days: 28, total, per_day: total / 28 });
const result = (effect: Partial<MeasuredEffect>, over: Partial<WatchWindowItem> = {}): WatchWindowItem => ({
  ...open, id: "plan-2", ref: "Shorter signup form", status: "closed", outcome: "ship_confirmed", closedAt: ago(2), readings: 2,
  nextCheckDate: null, plan: PLAN, releasedAt: ago(30),
  effect: { method: "comparison", verdict: "benefit", reason: null, pct: 21.4, low: 8.2, high: 33, proven: true, ...effect },
  measured: { baseline: span(2_800), post: span(3_640), comparison: { baseline: span(5_600), post: span(5_610) }, overlapping: 0, others: 0 },
  ...over,
});

function show(watches: Partial<AssetDetailPayload["watches"]>, over: Partial<AssetDetailPayload> = {}) {
  const base = everyTabPayload();
  const detail = { ...base, annotations: { items: [], olderCount: 0 }, handoffTasks: [], watches: { open: [], closed: [], history: [], ...watches }, ...over };
  const wall = { assets: [{ id: base.asset.id, displayName: "Meadow Board", status: "live" }, { id: "northwind.example", displayName: "Northwind", status: "live" },
    { id: "old.example", displayName: "Old Site", status: "retired" }] };
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => new Response(
    JSON.stringify(init?.method === "POST" ? { ok: true } : detail),
    { status: init?.method === "POST" ? 201 : 200, headers: { "content-type": "application/json" } }));
  vi.stubGlobal("fetch", fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["wall"], wall);
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/assets/${base.asset.id}/activity`]}>
        <Routes><Route path="/assets/:id/:tab?" element={<AssetDetailRoute />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  const posted = (path: string) => {
    const write = fetchMock.mock.calls.find(([input, init]) => init?.method === "POST" && String(input).endsWith(path));
    return write && JSON.parse(String(write[1]!.body)) as Record<string, unknown>;
  };
  return { posted };
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("planning a change on Results", () => {
  it("saves the prediction, the comparison and the window before anything ships", async () => {
    const { posted } = show({});
    fireEvent.click(await screen.findByRole("button", { name: /log a change/i }));
    fireEvent.click(screen.getByRole("button", { name: "Plan a change" }));
    const save = screen.getByRole("button", { name: "Save prediction" });
    fireEvent.change(screen.getByLabelText("Name the change"), { target: { value: "Shorter signup form" } });
    // A prediction is the person's own: nothing is filled in for them.
    expect(save).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("Predict an improvement of at least 10%");
    fireEvent.change(screen.getByLabelText("Predicted improvement %"), { target: { value: "20" } });
    fireEvent.change(screen.getByLabelText("Who gets it"), { target: { value: "Every visitor" } });
    const compare = await screen.findByRole("option", { name: "Northwind" });
    // Neither this product nor an archived one can be the comparison.
    expect(within(compare.closest("select")!).getAllByRole("option").map((option) => option.textContent))
      .toEqual(["Nothing (before and after only)", "Northwind"]);
    fireEvent.change(compare.closest("select")!, { target: { value: "northwind.example" } });
    fireEvent.click(save);
    await waitFor(() => expect(posted("/watch-windows")).toMatchObject({
      ref_kind: "manual", ref: "Shorter signup form", baseline_end: dayAgo(1), check_offsets: [7, 14, 28],
      thresholds: { ship: { direction: "up", min_delta_pct: 10 } },
      plan: { expected_pct: 20, audience: "Every visitor", safety: null, comparison: { asset: "northwind.example" } },
    }));
  });

  it("warns that a running check would be disturbed", async () => {
    show({ open: [{ ...open, nextCheckDate: dayAgo(-9), finalCheckDate: dayAgo(-9) }, waiting] });
    const planned = await screen.findByRole("region", { name: "Planned changes" });
    expect(planned.querySelector('[data-plan-hold="redesign"]')).toHaveTextContent(/still being measured until/);
  });
});

describe("a planned change that has not shipped", () => {
  it("is listed apart from an overdue check on earlier work, and has no result", async () => {
    show({ open: [open, waiting] });
    const planned = await screen.findByRole("region", { name: "Planned changes" });
    const checks = screen.getByRole("region", { name: "Outcome checks" });
    expect(planned).toHaveTextContent("28-day signup test");
    expect(planned).toHaveTextContent("Predicted +20%");
    expect(planned).toHaveTextContent("Not shipped yet");
    expect(planned).not.toHaveTextContent(/[^\d]0%|Original redesign/);
    expect(within(checks).getAllByRole("listitem")).toHaveLength(1);
    expect(checks.querySelector('[data-check-state="overdue"]')).toHaveTextContent("final check 12 days overdue");
    expect(checks).not.toHaveTextContent("28-day signup test");
    expect(document.querySelector("[data-results]")).toHaveTextContent("1 final check overdue");
  });

  it("alone, says that nothing was measured", async () => {
    show({ open: [waiting] });
    await screen.findByRole("region", { name: "Planned changes" });
    const answer = document.querySelector('[data-results="planned"]')!;
    expect(answer).toHaveTextContent("1 planned change, not shipped yet");
    expect(answer).toHaveTextContent("No measured result yet");
    expect(screen.queryByRole("region", { name: "Outcome checks" })).toBeNull();
  });

  it("starts from a deploy recorded under its own name", async () => {
    const { posted } = show({ open: [waiting] });
    fireEvent.click(await screen.findByRole("button", { name: "Record the deploy of 28-day signup test" }));
    fireEvent.click(screen.getByRole("button", { name: "Record" }));
    await waitFor(() => expect(posted("/annotations")).toMatchObject({ kind: "deploy", ref: "28-day signup test" }));
  });
});

describe("the result of a planned change", () => {
  async function opened(watch: WatchWindowItem) {
    show({ closed: [watch] });
    const row = within(await screen.findByRole("region", { name: "Outcome checks" })).getByRole("button", { name: /Analytics sessions/i });
    const closed = row.textContent!;
    fireEvent.click(row);
    return { closed, body: document.querySelector("[data-planned-result]")! };
  }

  it("shows the measured effect beside the prediction, the range, the method and the totals", async () => {
    const { closed, body } = await opened(result({}));
    expect(closed).toContain("+21.4%");
    expect(closed).toContain("Predicted +20%");
    expect(closed).toContain("Better than the comparison");
    expect(body).toHaveTextContent("+8.2% to +33% (95%)");
    expect(body).toHaveTextContent("Measured against something that did not get the change.");
    expect(within(body as HTMLElement).getByRole("row", { name: /This product 2,800 3,640/ })).toBeInTheDocument();
    expect(within(body as HTMLElement).getByRole("row", { name: /5,600 5,610/ })).toHaveTextContent("Northwind");
  });

  it("says a rise with nothing to compare it with is not proven", async () => {
    const { closed, body } = await opened(result({ method: "before-after", verdict: "not-proven", reason: "no-comparison", low: null, high: null, proven: false },
      { plan: { ...PLAN, comparison: null } }));
    expect(closed).toContain("Effect not proven");
    expect(body).toHaveTextContent("Before and after only.");
    expect(body).not.toHaveTextContent("Likely range");
  });

  it("shows a missing comparison as not measured, never as zero or as the product's own rise", async () => {
    const { closed, body } = await opened(result({ verdict: "not-measured", reason: "comparison-missing", pct: null, low: null, high: null, proven: false }, {
      outcome: "unmeasurable",
      measured: { baseline: span(2_800), post: span(3_640), comparison: { baseline: span(0, 0), post: span(0, 0) }, overlapping: 0, others: 0 },
    }));
    expect(closed).toContain("Not measured");
    expect(closed).not.toMatch(/(^|[^\d])0%|\+30%/);
    expect(within(body as HTMLElement).getByRole("row", { name: /Northwind/ })).toHaveTextContent("NorthwindNot measuredNot measured");
  });

  it("marks an ordinary check's improvement as not proven too", async () => {
    show({ closed: [{ ...open, status: "closed", outcome: "ship_confirmed", closedAt: ago(2), goalComparison: { actualPct: 30, goalPct: 10 },
      effect: { method: "before-after", verdict: "not-proven", reason: "no-comparison", pct: 30, low: null, high: null, proven: false } }] });
    const checks = await screen.findByRole("region", { name: "Outcome checks" });
    expect(checks).toHaveTextContent("Effect not proven");
    expect(document.querySelector("[data-results]")).toHaveTextContent("Effect not proven");
  });
});
