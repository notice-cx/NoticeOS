import { afterEach, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { SourceReading } from "@shared/connection-status";
import type { GoalPlan } from "@shared/goal-plan";
import type { WorkspaceGoal } from "@shared/product-goal";
import type { SourceMatches } from "@shared/source-match";
import { EMPTY_PLAN, planView, planWeek, revisePlan, type PlanChoice } from "@shared/weekly-plan";
import { shiftLabel } from "@shared/surface";
import { RecommendationEvidenceProvider } from "@/components/AnalysisEvidence";
import { BrowserRuntimeProvider } from "@/lib/browser-context";
import { createBrowserRuntime } from "@/lib/browser-runtime";
import { ProductGoal } from "@/routes/asset-detail/ProductGoal";
import { everyTabPayload } from "./asset-detail-fixture";

const now = Date.parse("2026-07-05T14:00:00Z");
const search: SourceReading = { id: "gsc", provider: "google", kind: "working", label: "Google Search Console",
  observedAt: null, detail: null, site: null };
const clicks = { series: Array.from({ length: 28 }, (_, index) => ({ t: shiftLabel("2026-06-05", index), v: 10 })),
  provisionalFrom: null, collectedAt: null, timeZoneChanges: [] };
function product(siteUrl = "https://meadow.example/") {
  const data = everyTabPayload();
  data.metrics = [];
  data.performance.webSearchClicks.google = clicks;
  data.integrations.lanes = [{ ...data.integrations.lanes[0]!, mapping: [{ name: "siteUrl", value: siteUrl }], mappingSource: "register" }];
  return data;
}
type Data = ReturnType<typeof product>;

let retire = () => {};
afterEach(() => { cleanup(); retire(); window.localStorage.clear(); });

function open(data: Data, { fetch, overview = false, at = now, choice }: {
  fetch?: (url: string, body: Record<string, unknown>) => Response; overview?: boolean; at?: number; choice?: PlanChoice;
} = {}) {
  const id = crypto.randomUUID();
  const runtime = createBrowserRuntime(fetch
    ? { mode: "hosted", workspaceId: id, principalId: id, sessionId: crypto.randomUUID(), clientGeneration: 1 }
    : { mode: "standalone", clientGeneration: 1 }, {
    origin: window.location.origin, sendAnswer: async () => {},
    storage: window.localStorage,
    fetch: async (url, init) => {
      if (!fetch) throw new Error("A standalone goal is saved in the browser.");
      return fetch(String(url), JSON.parse(String(init?.body)));
    },
  });
  retire = () => runtime.retire();
  if (choice) {
    const span = planWeek(new Date(now), "UTC");
    runtime.queries.setQueryData(["work"], { weeklyPlan: planView(
      revisePlan(EMPTY_PLAN, { productId: data.asset.id, choice }, span.week, 1, product => product)!, span, 1, product => product) });
  }
  return render(<BrowserRuntimeProvider value={{ runtime, workspaceLabel: "Example", ...(fetch ? { workspaceRole: "operator" as const } : {}) }}>
    <MemoryRouter><RecommendationEvidenceProvider data={data} nowMs={at}>
      <ProductGoal data={data} readings={[search]} nowMs={at} overview={overview} />
    </RecommendationEvidenceProvider></MemoryRouter>
  </BrowserRuntimeProvider>);
}
const plan = (change: Partial<GoalPlan> = {}): GoalPlan => ({ audience: "Everyone", target: 77, checkOn: "2026-08-05",
  baseline: { measure: "gsc/clicks", value: 70, from: "2026-06-05", to: "2026-07-02", days: 28 }, ...change });
const baseline = () => screen.getByRole("group", { name: "Baseline" }).textContent;
const work = () => [...document.querySelectorAll("[data-goal-work]")].map(item => item.textContent);

it("suggests a dated baseline, a target and a check date, and saves what the person changed", async () => {
  const sent: Record<string, unknown>[] = [];
  open(product(), { fetch: (_url, body) => {
    sent.push(body);
    const { goal, plan: saved } = body as { goal: string; plan: GoalPlan };
    return Response.json({ version: 1, goal, plan: saved, history: [], active: null, mayPublish: false } satisfies WorkspaceGoal);
  } });
  expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toMatch(/Google search/);
  expect(baseline()).toContain("70 Google search clicks a week");
  expect(baseline()).toMatch(/Google Search Console · .*Jun 5.*Jul 2.* · all 28 days reported/);
  expect(screen.getByLabelText<HTMLInputElement>("Weekly target").value).toBe("77");
  expect(screen.getByLabelText<HTMLInputElement>("Check on").value).toBe("2026-08-05");
  fireEvent.change(screen.getByLabelText("Who is it for?"), { target: { value: "People on phones" } });
  expect(screen.getByText("This count includes everyone, not only people on phones.")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Weekly target"), { target: { value: "90" } });
  fireEvent.click(screen.getByRole("button", { name: "Save goal" }));
  expect(await screen.findByRole("button", { name: "Edit goal" })).toBeTruthy();
  expect(sent[0]).toMatchObject({ expect: 0, plan: plan({ audience: "People on phones", target: 90 }) });
  expect(screen.getByText("90 a week")).toBeTruthy();
});

it("shows no number when nothing measures the goal, and leaves upkeep free to start", () => {
  open(product());
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Improve bookings" } });
  expect(baseline()).toMatch(/^No baseline yetNothing counts bookings yet/);
  expect(baseline()).not.toMatch(/\b0\b/);
  expect(screen.queryByLabelText(/target$/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Save goal" }));
  expect(screen.getByText("No baseline yet")).toBeTruthy();
  expect(work()[0]).toContain("Can start now");
  expect(work()[1]).toContain("Waits for a baseline");
});

it("keeps the plan in this browser, and a new audience or priority changes both kinds of work after reopening", () => {
  const first = open(product());
  fireEvent.click(screen.getByRole("button", { name: "Save goal" }));
  const before = work();
  first.unmount();
  open(product());
  expect(work()).toEqual(before);
  fireEvent.click(screen.getByRole("button", { name: "Edit goal" }));
  fireEvent.change(screen.getByLabelText("Who is it for?"), { target: { value: "Returning visitors" } });
  fireEvent.click(screen.getByRole("button", { name: "Save goal" }));
  cleanup();
  open(product());
  expect(screen.getByText("Returning visitors")).toBeTruthy();
  const after = work();
  expect(after).toHaveLength(2);
  for (const [index, text] of after.entries()) expect(text).not.toBe(before[index]);
  fireEvent.click(screen.getByRole("button", { name: "Edit goal" }));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Improve bookings" } });
  fireEvent.click(screen.getByRole("button", { name: "Save goal" }));
  cleanup();
  open(product());
  expect(screen.getByText("Improve bookings")).toBeTruthy();
  for (const [index, text] of work().entries()) expect(text).not.toBe(after[index]);
});

it("stops using a source the person rejects, without touching its connection", async () => {
  const sent: [string, Record<string, unknown>][] = [];
  open(product(), { fetch: (url, body) => {
    sent.push([url, body]);
    const { source, ref, match } = body as { source: "gsc"; ref: string; match: boolean };
    return Response.json({ version: 1, decisions: [{ source, ref, match, at: now }] } satisfies SourceMatches);
  } });
  fireEvent.click(screen.getByText("Sources for this product"));
  fireEvent.click(await screen.findByRole("button", { name: "Google Search Console is not this product" }));
  expect(await screen.findByRole("button", { name: /^Undo: Google Search Console/ })).toBeTruthy();
  expect(sent).toHaveLength(1);
  expect(sent[0]![0]).toMatch(/\/api\/assets\/meadow\.example\/source-match$/);
  expect(sent[0]![1]).toMatchObject({ expect: 0, source: "gsc", ref: "siteUrl=https://meadow.example/", match: false });
  expect(screen.queryByText(/70 Google search clicks/)).toBeNull();
  expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).not.toMatch(/Google search/);
});

it("asks before using a source that covers other products", () => {
  const data = product("sc-domain:example.com");
  data.asset = { ...data.asset, id: "shop.example.com", domain: "shop.example.com" };
  open(data);
  expect(baseline()).toContain("Confirm that Google Search Console reads this product");
  fireEvent.click(screen.getByRole("button", { name: "Use Google Search Console for this product" }));
  expect(baseline()).toContain("70 Google search clicks a week");
});

it("reports a refused answer and keeps the source in use", async () => {
  open(product(), { fetch: () => Response.json({ error: "source_match_changed" }, { status: 409 }) });
  fireEvent.click(screen.getByText("Sources for this product"));
  fireEvent.click(await screen.findByRole("button", { name: "Google Search Console is not this product" }));
  expect((await screen.findByRole("alert")).textContent).toMatch(/Couldn’t save the answer/);
  expect(baseline()).toContain("70 Google search clicks a week");
});

it("compares a due goal with a later period without claiming a cause, and drops a rejected source's numbers", () => {
  const data = product();
  data.productGoal = { version: 3, goal: "More search clicks", plan: plan(), history: [], active: null, mayPublish: false };
  const refuse = () => new Response(null, { status: 500 });
  const at = Date.parse("2026-08-06T14:00:00Z");
  const view = open(data, { fetch: refuse, at });
  expect(screen.getByText("Check due")).toBeTruthy();
  expect(screen.getByText("No complete period since the baseline.")).toBeTruthy();
  view.unmount();
  data.performance.webSearchClicks.google = { ...clicks, series: Array.from({ length: 60 }, (_, index) =>
    ({ t: shiftLabel("2026-06-05", index), v: index < 28 ? 10 : 12 })) };
  const later = open(data, { fetch: refuse, at });
  expect(screen.getByText("84 Google search clicks a week")).toBeTruthy();
  expect(screen.getByText(/doesn’t show what caused a difference/)).toBeTruthy();
  later.unmount();
  // An early check compares the shorter period there is, never days the baseline already covers.
  data.productGoal = { ...data.productGoal, plan: plan({ checkOn: "2026-07-17" }) };
  const early = open(data, { fetch: refuse, at: Date.parse("2026-07-18T14:00:00Z") });
  expect(screen.getByText("84 Google search clicks a week").nextElementSibling?.textContent).toMatch(/Jul 5–18.*all 14 days/);
  early.unmount();
  data.sourceMatches = { version: 1, decisions: [{ source: "gsc", ref: "siteUrl=https://meadow.example/", match: false, at: now }] };
  open(data, { fetch: refuse, at });
  expect(screen.getByText(/Google Search Console was marked as not this product/)).toBeTruthy();
  expect(screen.queryByText("70 Google search clicks a week")).toBeNull();
});

it("loads a goal saved without a plan", () => {
  const data = product();
  data.productGoal = { version: 1, goal: "Improve bookings", history: [], active: null, mayPublish: false };
  open(data, { fetch: () => new Response(null, { status: 500 }) });
  expect(within(screen.getByRole("region", { name: "Your goal" })).getByText("Improve bookings")).toBeTruthy();
  expect(screen.queryByText("For")).toBeNull();
  expect(work()).toHaveLength(2);
});

it("holds the goal's improvement and never its upkeep while the week's plan holds the product back", () => {
  const data = product();
  data.productGoal = { version: 1, goal: "Improve bookings", history: [], active: null, mayPublish: false, plan: plan() };
  data.watches.open = [];
  const refuse = () => new Response(null, { status: 500 });
  const states = (choice?: PlanChoice, at?: number) => {
    const view = open(data, { fetch: refuse, choice, at });
    const found = work();
    view.unmount();
    return found;
  };
  const free = states();
  expect(free[1]).toContain("Can start now");
  expect(states("focus")).toEqual(free);
  for (const [choice, why] of [["hold", "You put improvements here on hold."], ["stop", "You stopped improvements here."]] as const) {
    expect(states(choice)).toEqual([free[0], expect.stringContaining(why)]);
  }
  expect(states("hold", Date.parse("2026-07-06T00:00:00Z"))[1]).toContain("Can start now");
});
