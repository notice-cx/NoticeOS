import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { recordCorrection, type CorrectionInput, type WorkspaceGoal } from "@shared/product-goal";
import { RecommendationEvidenceProvider } from "@/components/AnalysisEvidence";
import { BrowserRuntimeProvider } from "@/lib/browser-context";
import { createBrowserRuntime } from "@/lib/browser-runtime";
import { compareReviews, understandProduct } from "@/lib/product-understanding";
import { nextProductWork } from "@/lib/next-work";
import { recommendationValidity } from "@shared/recommendation-validity";
import { ProductGoal } from "@/routes/asset-detail/ProductGoal";
import { everyTabPayload } from "./asset-detail-fixture";

const now = Date.parse("2026-07-05T12:00:00Z");
const DAY = 86_400_000;
const goal = "Increase impressions";
let runtime: ReturnType<typeof createBrowserRuntime> | undefined;
afterEach(() => { cleanup(); runtime?.retire(); });

/** Two findings with an open task each: one names phones, the other names returning visitors. */
function input() {
  const data = everyTabPayload();
  data.flags.open = [];
  const [first] = data.executive!.items;
  const about = (key: string, title: string) => ({ ...first!, key, title, summary: title, kind: "recommendation" as const, scope: undefined });
  data.executive!.items = [about("phone", "Shorten the form on phones"), about("returning", "Greet returning visitors by name")];
  data.recommendationEvidence = { available: true, truncated: false, reports: first!.sources.map(source => ({
    source, status: "success", reportDate: first!.windowEnd, collectedAt: "2026-07-05T11:00:00.000Z" })) };
  data.handoffTasks = [
    { kind: "finding", key: "phone", taskId: "ex-1", status: "open", closedAt: null },
    { kind: "finding", key: "returning", taskId: "ex-2", status: "open", closedAt: null },
  ];
  const pick = () => nextProductWork(data, goal, now, subject => recommendationValidity(subject, {
    generatedAt: data.executive!.generatedAt, sources: data.recommendationEvidence!, handoffs: data.handoffTasks,
    taskSnapshotAt: data.operator.capturedAt, annotations: data.annotations, decisions: data.decisions,
  }, now, false), false);
  return { data, pick };
}
const correct = (fields: Partial<CorrectionInput> = {}, at = now) =>
  recordCorrection({ audience: "People on phones", reason: "obstacle", previous: "Earlier check", ...fields }, at);
const ids = (list: readonly { taskId: string }[]) => list.map(({ taskId }) => taskId);

it("changes the next check and pauses tasks only where the correction is relevant, until it ends or is undone", () => {
  const { data, pick } = input();
  const review = (history: Parameters<typeof understandProduct>[4], at = now) =>
    understandProduct(data, [], at, goal, history, pick());
  const start = review([]);
  expect(start.work).toMatchObject({ task: { taskId: "ex-1" } });

  const corrected = review([correct({ days: 1, note: "The keyboard covers the button" })]);
  expect(corrected.work).toBeNull();
  expect(corrected.agent.instruction).toMatch(/^People on phones · Follow the steps.*“The keyboard covers the button”$/u);
  expect(corrected.agent.canPublish).toBe(false);
  expect(ids(corrected.paused)).toEqual(["ex-1"]);
  expect(ids(corrected.continuing)).toEqual(["ex-2"]);
  expect(corrected.observations).toEqual(start.observations);

  const other = review([correct({ audience: "Returning visitors" })]);
  expect(other.plan).toEqual(start.plan);
  expect(other.agent).toEqual(start.agent);
  expect(other.later).toMatch(/^Returning visitors · Follow the steps/u);
  expect(ids(other.paused)).toEqual(["ex-2"]);

  const history = [correct({ days: 1 })];
  expect(review(history, now + DAY - 1).paused).toHaveLength(1);
  for (const after of [review(history, now + DAY), review([...history, correct({ reason: null })])]) {
    expect(after).toMatchObject({ active: null, until: null, paused: [], later: null });
    expect(after.agent).toEqual(start.agent);
  }

  expect(compareReviews(corrected, other)).toMatchObject({ next: start.plan.next, resumed: [{ taskId: "ex-1" }], paused: [{ taskId: "ex-2" }] });
  data.handoffTasks = null;
  expect(review([correct()])).toMatchObject({ tasks: "unread", paused: [] });
});

function show(data: ReturnType<typeof input>["data"], hosted: { fetch: typeof fetch } | null) {
  const id = crypto.randomUUID();
  const store = new Map<string, string>();
  runtime = createBrowserRuntime(hosted
    ? { mode: "hosted", workspaceId: id, principalId: id, sessionId: crypto.randomUUID(), clientGeneration: 1 }
    : { mode: "standalone", clientGeneration: 1 }, {
    origin: window.location.origin, sendAnswer: async () => {}, fetch: hosted?.fetch ?? vi.fn(),
    storage: { getItem: key => store.get(key) ?? null, setItem: (key, value) => { store.set(key, value); }, removeItem: key => { store.delete(key); } },
  });
  const value = hosted ? { runtime, workspaceLabel: "Example", workspaceRole: "operator" as const } : { runtime, workspaceLabel: null };
  const ui = (at: number, overview: boolean) => <BrowserRuntimeProvider value={value}><MemoryRouter>
    <RecommendationEvidenceProvider data={data} nowMs={at}>
      <ProductGoal data={data} readings={[]} nowMs={at} overview={overview} />
    </RecommendationEvidenceProvider>
  </MemoryRouter></BrowserRuntimeProvider>;
  const view = render(ui(now, !!hosted));
  return { rerender: (at: number, overview = true) => view.rerender(ui(at, overview)) };
}
const choose = (name: string, value: string) => fireEvent.change(screen.getByRole("combobox", { name }), { target: { value } });
const effects = () => screen.getByRole("region", { name: "What saving changes" });

it("shows what a correction would change before it is saved, and lifts the pause when it ends", () => {
  const { data } = input();
  const { rerender } = show(data, null);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: goal } });
  fireEvent.click(screen.getByRole("button", { name: "Save goal" }));
  rerender(now);
  fireEvent.click(screen.getByRole("button", { name: "Correct this" }));
  expect(effects().textContent).toContain("Pauses 2 open tasks");
  choose("Who does this affect?", "Returning visitors");
  choose("What should Notice account for?", "obstacle");
  choose("How long does it apply?", "1");
  expect(effects().textContent).toMatch(/until Jul 6, 2026.*Stays the same.*Pauses one open task.*ex-2.*Not affected · ex-1/u);
  expect(screen.queryByRole("region", { name: "Paused tasks" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Save correction" }));
  const paused = screen.getByRole("region", { name: "Paused tasks" });
  expect(within(paused).getByRole("link", { name: "ex-2" }).getAttribute("href")).toBe("/tasks/ex-2");
  expect(paused.textContent).toMatch(/People get stuck before finishing/u);
  expect(screen.getByRole("link", { name: "Open existing task ex-1" })).toBeTruthy();
  rerender(now + DAY);
  expect(screen.queryByRole("region", { name: "Paused tasks" })).toBeNull();
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.getByText(/Until Jul 6, 2026/u)).toBeTruthy();
});

it("sends only the person's choices to the workspace, and keeps them on screen when someone else saved first", async () => {
  const { data } = input();
  const remote: WorkspaceGoal = { version: 4, goal, history: [], active: null, mayPublish: false };
  data.productGoal = remote;
  const writes: Record<string, unknown>[] = [];
  show(data, { fetch: async (_url, init) => {
    writes.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return Response.json({ error: "goal_changed" }, { status: 409 });
  } });
  fireEvent.click(screen.getByRole("button", { name: "Correct this" }));
  choose("How long does it apply?", "30");
  fireEvent.change(screen.getByRole("textbox", { name: /own words/u }), { target: { value: " The form sends twice " } });
  fireEvent.click(screen.getByRole("button", { name: "Save correction" }));
  expect(await screen.findByRole("alert")).toBeTruthy();
  await waitFor(() => expect(writes).toHaveLength(1));
  const { previous, ...sent } = writes[0]!.correction as CorrectionInput;
  expect(sent).toEqual({ audience: "Everyone", reason: "measurement", days: 30, note: "The form sends twice" });
  expect(previous).toBeTruthy();
  expect(writes[0]).toMatchObject({ createdAt: data.asset.createdAt, expect: 4 });
  expect(effects().textContent).toContain("Aug 4, 2026");
  expect(screen.queryByRole("region", { name: "Paused tasks" })).toBeNull();
});
