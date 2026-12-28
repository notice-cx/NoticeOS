// The weekly review on Home against a stand-in server and a stand-in Ntasks:
// what is saved, which task agents would take next, and what stays untouched.
import { afterEach, expect, it } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { HomeWeeklyReview } from "@/routes/home/HomeWeeklyReview";
import { PortfolioNext } from "@/routes/assets/PortfolioNext";
import { ProductGoal } from "@/routes/asset-detail/ProductGoal";
import { RecommendationEvidenceProvider } from "@/components/AnalysisEvidence";
import { useWeeklyPlan } from "@/hooks/useWeeklyPlan";
import { useWork } from "@/hooks/useWork";
import { BrowserRuntimeProvider } from "@/lib/browser-context";
import { createBrowserRuntime } from "@/lib/browser-runtime";
import { storageKey } from "@/lib/browser-storage";
import { productGoalKey } from "@/lib/product-start";
import { EMPTY_PLAN, planView, planWeek, productChoices, revisePlan, type PlanChange } from "@shared/weekly-plan";
import { emptyWorkHistory, type WorkItem, type WorkPayload } from "@shared/work";
import { wallFixturePayload } from "../e2e/wall-fixture";
import { everyTabPayload, viewOf } from "./asset-detail-fixture";

const id = (n: number) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const NOW = Date.parse("2026-12-24T12:00:00Z");
const PRODUCTS = [{ asset: "trail.example", prefix: "tn", name: "Trail Notes", projectId: id(5) }, { asset: "paper.example", prefix: "pw", name: "Pinwell", projectId: id(6) }];
const SPAN = planWeek(new Date(NOW), "UTC");

interface Task extends WorkItem { labels: string[]; nextPlace: { until: string | null; source: string | null } | null }
const task = (taskId: string, title: string, priority: number, issueType = "feature"): Task => ({
  id: taskId, title, priority, issueType, status: "open", assignee: null, updatedAt: null, closedAt: null, createdAt: "2026-12-01T00:00:00Z",
  parent: null, deferUntil: null, labels: [], nextPlace: null });

/** Ntasks, as far as Next goes: a change that names a plan acts only on that plan's own place. */
function ntasks() {
  const tasks = new Map([task("tn-1", "Show the route first", 1), task("pw-1", "Save the first paper", 2), task("pw-2", "Repair the sign-in page", 3, "bug")].map(row => [row.id, row]));
  const patches: { id: string; next: Record<string, unknown> }[] = [];
  return {
    tasks, patches, down: false,
    /** What an agent asking for work gets: Next first, then priority. */
    agentTakes: () => [...tasks.values()].filter(row => row.status === "open")
      .sort((a, b) => Number(b.labels.includes("ntasks:next")) - Number(a.labels.includes("ntasks:next")) || a.priority - b.priority)[0]!.id,
    answer(request: Request, body: { projectId?: string; next?: { queued: boolean; source: string; until?: string } } | null) {
      if (this.down) return Response.json({ error: "task_service_unavailable", detail: "Ntasks did not answer." }, { status: 503 });
      const row = tasks.get(new URL(request.url).pathname.split("/")[3]!)!;
      if (request.method === "GET") return Response.json({ task: row, comments: [] });
      expect(body!.projectId).toBe(PRODUCTS.find(product => row.id.startsWith(product.prefix))!.projectId);
      const next = body!.next!;
      patches.push({ id: row.id, next });
      const inNext = row.labels.includes("ntasks:next");
      if (inNext && row.nextPlace?.source !== next.source) return Response.json({ error: "task_refused", detail: "Another source set this place." }, { status: 409 });
      row.labels = next.queued ? ["ntasks:next"] : [];
      row.nextPlace = next.queued ? { until: next.until!, source: next.source } : null;
      return Response.json({ task: row });
    },
  };
}

function server(service = ntasks(), { operations = ["update", "next"], writable = true } = {}) {
  const state = { document: EMPTY_PLAN, version: 0, service, requests: [] as string[], tasksAt: NOW };
  const view = () => planView(state.document, SPAN, state.version, product => product);
  const project = (row: (typeof PRODUCTS)[number]) => {
    const own = [...service.tasks.values()].filter(item => item.id.startsWith(row.prefix));
    return { ...row, ok: true, error: null, history: emptyWorkHistory(), priorities: null, epics: null, recentlyClosed: [], deferred: [], waiting: [],
      counts: { open: own.length, highPriority: 0, ready: own.length, inProgress: 0, blocked: 0, closedRecent: 0, deferred: 0, waiting: 0 },
      ready: own.filter(item => item.status === "open").sort((a, b) => a.priority - b.priority), inProgress: own.filter(item => item.status === "in_progress") };
  };
  const answer = async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    state.requests.push(`${request.method} ${pathname}`);
    const body = request.method === "GET" ? null : await request.json();
    if (pathname === "/api/work") return Response.json({ generatedAt: new Date(NOW).toISOString(), capturedAt: new Date(state.tasksAt).toISOString(), pollCadenceHours: 1 / 60,
      owner: "config", historyDays: 0, projects: PRODUCTS.map(project), weeklyPlan: view() } satisfies WorkPayload);
    if (pathname === "/api/weekly-plan") {
      const { week, expect: from, ...change } = body as PlanChange & { week: string; expect: number };
      if (from !== state.version) return Response.json({ error: "plan_changed" }, { status: 409 });
      state.document = revisePlan(state.document, change, week, from + 1, product => product)!;
      state.version += 1;
      return Response.json(view());
    }
    if (pathname === "/api/tasks/capabilities") return Response.json({ live: true, writable, projectSelection: true, operations, reason: null });
    if (pathname === "/api/tasks/service") return Response.json({ connected: true, origin: "https://ntasks.example.com",
      projects: PRODUCTS.map(row => ({ asset: row.asset, prefix: row.prefix, project: { displayName: row.name, logicalKey: `key-${row.prefix}`, projectId: row.projectId } })) });
    if (pathname === "/api/tasks/projects") return Response.json({ projects: PRODUCTS.map(row => ({ projectId: row.projectId, logicalKey: `key-${row.prefix}`, displayName: row.name, prefix: row.prefix })) });
    if (/^\/api\/tasks\/[a-z]+-\d$/u.test(pathname)) return service.answer(request, body);
    if (pathname.startsWith("/api/assets/")) return Response.json(overview(pathname.split("/")[3]!));
    throw new Error(`Unexpected request: ${request.method} ${pathname}`);
  };
  return Object.assign(state, { answer });
}

const template = wallFixturePayload("one");
const assets = PRODUCTS.map(row => ({ ...template.assets[0]!, id: row.asset, displayName: row.name, status: "live", senseOnly: false, watches: undefined }));
const wall = { ...template, assets };
/** Home's review beside Portfolio's own section, fed the saved plan as that page feeds it. */
function Home({ nowMs }: { nowMs: number }) {
  const { data } = useWork();
  const plan = productChoices(useWeeklyPlan(), nowMs);
  return data ? <><HomeWeeklyReview wall={wall} assets={assets} work={data} outdated={false} nowMs={nowMs} /><PortfolioNext wall={wall} nowMs={nowMs} plan={plan} /></> : null;
}
/** A healthy product with no findings: only its tasks compete. */
function overview(asset: string) {
  const data = everyTabPayload();
  Object.assign(data, { asset: { ...data.asset, id: asset, displayName: asset }, executive: null, decisions: [], handoffTasks: [] });
  data.flags.open = [];
  data.watches.open = [];
  return viewOf(data, "overview");
}

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
async function openHome(state: ReturnType<typeof server>, role: "owner" | "viewer" | "standalone" = "owner", nowMs = NOW) {
  const runtime = createBrowserRuntime(role === "standalone" ? { mode: "standalone", clientGeneration: 1 }
    : { mode: "hosted", principalId: id(1), sessionId: id(2), workspaceId: id(3), clientGeneration: 1 }, {
    origin: location.origin, sendAnswer: async () => {}, fetch: (input, init) => state.answer(new Request(input, { ...init, mode: "cors" })) });
  const view = render(<BrowserRuntimeProvider value={{ runtime, workspaceLabel: "Trail workspace", ...(role === "standalone" ? {} : { workspaceRole: role }) }}>
    <QueryClientProvider client={runtime.queries}><MemoryRouter><Home nowMs={nowMs} /></MemoryRouter></QueryClientProvider>
  </BrowserRuntimeProvider>);
  let closed = false;
  const close = () => { if (!closed) { closed = true; view.unmount(); runtime.retire(); } };
  cleanups.push(close);
  const summary = await screen.findByText("Weekly review");
  fireEvent.click(summary);
  await waitFor(() => expect(summary.closest("details")).toHaveAttribute("open"));
  return close;
}
async function press(name: string, product?: string) {
  const button = (product ? within(screen.getByRole("region", { name: product })) : screen).getByRole("button", { name });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
}
const first = () => screen.getAllByRole("region")[0]!.getAttribute("aria-label");
/** Portfolio's one piece of work across every product, and what it says about the others. */
const portfolio = () => screen.getByRole("region", { name: "What to work on next" });
const source = (revision: number) => `Weekly review 2026-12-21 r${revision}`;

it("changes the task agents take next once the focus is saved, and changes it back on undo", async () => {
  const state = server();
  await openHome(state);
  expect(state.service.agentTakes()).toBe("tn-1");
  await press("Focus", "Pinwell");
  expect(within(portfolio()).getByRole("heading", { name: "Show the route first" })).toBeVisible();
  expect(await screen.findByText(/Adds “Save the first paper” to Next in Ntasks/)).toBeVisible();
  expect(screen.getByRole("status")).toHaveTextContent("“Show the route first” for Trail Notes moves later.");
  expect([state.version, state.service.patches]).toEqual([0, []]);
  await press("Save for this week");
  expect(await screen.findByText(/“Save the first paper” is in agents’ Next in Ntasks until Mon, Dec 28/)).toBeVisible();
  expect(state.service.agentTakes()).toBe("pw-1");
  expect(first()).toBe("Pinwell");
  expect(within(portfolio()).getByRole("heading", { name: "Save the first paper" })).toBeVisible();
  expect(portfolio()).toHaveTextContent("You put Pinwell first.");
  expect(state.service.patches).toEqual([{ id: "pw-1", next: { queued: true, source: source(1), until: SPAN.until } }]);
  await press("Undo last change");
  await waitFor(() => expect(state.service.agentTakes()).toBe("tn-1"));
  await waitFor(() => expect(first()).toBe("Trail Notes"));
  expect(within(portfolio()).getByRole("heading", { name: "Show the route first" })).toBeVisible();
  // The repair was never touched.
  expect(state.service.tasks.get("pw-2")).toMatchObject({ status: "open", priority: 3, labels: [] });
});

it("keeps the focus through a priority edit, lets a new customer problem go first and ends with the week", async () => {
  const state = server();
  const reopen = async (nowMs?: number) => { cleanups.pop()!(); await openHome(state, "owner", nowMs); await screen.findAllByRole("region"); };
  await openHome(state);
  await press("Focus", "Pinwell");
  await press("Save for this week");
  await waitFor(() => expect(state.service.agentTakes()).toBe("pw-1"));
  const next = (title: string) => waitFor(() => expect(within(portfolio()).getByRole("heading", { level: 3, name: title })).toBeVisible());

  // A person raises other work in Ntasks: the focus stands, and its own list order decides inside it.
  state.service.tasks.get("tn-1")!.priority = 0;
  state.service.tasks.set("pw-4", task("pw-4", "Shorten the sign-up", 1));
  await reopen();
  await next("Shorten the sign-up");
  expect(state.service.agentTakes()).toBe("pw-1");

  state.service.tasks.set("tn-9", task("tn-9", "Restore the map", 0, "bug"));
  await reopen();
  await next("Restore the map");
  expect(first()).toBe("Trail Notes");
  expect(screen.getByRole("region", { name: "Pinwell" })).toHaveTextContent("In focus until Mon, Dec 28");

  // The page still holds last week's plan, and none of it counts.
  state.service.tasks.delete("tn-9");
  state.tasksAt = Date.parse(SPAN.until);
  await reopen(state.tasksAt);
  await next("Show the route first");
  expect(screen.queryByText(/In focus until/)).toBeNull();
  expect(state.service.patches).toHaveLength(1);
  expect([...state.service.tasks.values()].every(row => row.status === "open")).toBe(true);
});

it("chooses no task from a list older than a customer's pages trust", async () => {
  const state = server();
  state.tasksAt = NOW - 14 * 60_000;
  await openHome(state);
  expect(await within(portfolio()).findByRole("heading", { name: "Show the route first" })).toBeVisible();
  cleanups.pop()!();
  state.tasksAt = NOW - 9 * 3_600_000;
  await openHome(state);
  expect(await within(portfolio()).findAllByText(/The task list is missing or out of date\./)).not.toEqual([]);
  expect(portfolio()).not.toHaveTextContent("Show the route first");
});

it("shows Portfolio's own reason and day for a product put on hold", async () => {
  const state = server();
  await openHome(state);
  await press("Hold", "Trail Notes");
  expect(screen.getByRole("status")).toHaveTextContent("“Save the first paper” for Pinwell comes first.");
  await press("Save for this week");
  await waitFor(() => expect(within(portfolio()).getByRole("heading", { name: "Save the first paper" })).toBeVisible());
  expect(portfolio()).toHaveTextContent(/You put improvements here on hold\..*Reconsidered on .*Dec 28.*when your choice ends/);
  expect(screen.getByRole("region", { name: "Trail Notes" })).toHaveTextContent("You put improvements here on hold.");
});

it("leaves a person's own place in Next alone, before and after the choice", async () => {
  const state = server();
  state.service.tasks.get("pw-1")!.labels = ["ntasks:next"];
  await openHome(state);
  await press("Focus", "Pinwell");
  await press("Save for this week");
  expect(await screen.findByText(/was already in agents’ Next in Ntasks. This plan leaves that as it is/)).toBeVisible();
  await press("Hold", "Pinwell");
  await press("Save for this week");
  await waitFor(() => expect(state.version).toBe(2));
  await waitFor(() => expect(first()).toBe("Trail Notes"));
  expect(state.service.patches).toEqual([]);
  expect(state.service.tasks.get("pw-1")!.labels).toEqual(["ntasks:next"]);
});

it("does not put a task back that somebody took out of Next, and offers the improvement that replaced a closed one", async () => {
  const state = server();
  const close = await openHome(state);
  await press("Focus", "Pinwell");
  await press("Save for this week");
  await waitFor(() => expect(state.service.agentTakes()).toBe("pw-1"));
  Object.assign(state.service.tasks.get("pw-1")!, { labels: [], nextPlace: null });
  close();
  await openHome(state);
  expect(await screen.findByText(/is not in agents’ Next in Ntasks/)).toBeVisible();
  await press("Hold", "Trail Notes");
  await press("Save for this week");
  await waitFor(() => expect(state.version).toBe(2));
  await screen.findByText(/On hold until/);
  expect(state.service.patches).toHaveLength(1);

  state.service.tasks.get("pw-1")!.status = "closed";
  state.service.tasks.set("pw-3", task("pw-3", "Explain saved papers", 2));
  cleanups.pop()!();
  await openHome(state);
  expect(await screen.findByText("“pw-1” is closed.")).toBeVisible();
  await press("Put “Explain saved papers” in Next");
  await waitFor(() => expect(state.service.agentTakes()).toBe("pw-3"));
});

it("keeps the saved plan when Ntasks does not answer, and shows what is left to take back", async () => {
  const state = server();
  const close = await openHome(state);
  await press("Focus", "Pinwell");
  await press("Save for this week");
  await waitFor(() => expect(state.service.agentTakes()).toBe("pw-1"));
  await screen.findByText(/is in agents’ Next in Ntasks until/);
  state.service.down = true;
  await press("Undo last change");
  expect(await screen.findByRole("alert")).toHaveTextContent("The plan is saved. Ntasks did not change Next for pw-1: Ntasks did not answer.");
  expect(state.document.choices).toEqual([]);
  state.service.down = false;
  close();
  await openHome(state);
  expect(await screen.findByText(/“Save the first paper” is still in agents’ Next from an earlier choice/)).toBeVisible();
  await press("Take out of Next");
  await waitFor(() => expect(state.service.agentTakes()).toBe("tn-1"));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Take out of Next" })).toBeNull());
});

it("refuses to overwrite a plan somebody else changed and then shows theirs", async () => {
  const state = server();
  await openHome(state);
  await press("Focus", "Pinwell");
  state.document = revisePlan(EMPTY_PLAN, { productId: "trail.example", choice: "stop" }, SPAN.week, 1, product => product)!;
  state.version = 1;
  await press("Save for this week");
  expect(await screen.findByRole("alert")).toHaveTextContent("Someone changed the plan since this page read it");
  expect(await screen.findByText(/Stopped until/)).toBeVisible();
  expect(state.service.patches).toEqual([]);
});

it.each([
  ["a saved key that only reads", "owner", { writable: false }, /The saved Ntasks key can only read, so agents’ Next stays as it is/],
  ["an Ntasks without plans in Next", "owner", { operations: ["update"] }, /can’t keep a plan’s place in Next/],
  ["an installation that cannot change tasks", "standalone", {}, /This installation can’t change Next in Ntasks/],
] as const)("saves the plan and says agents' order is unchanged with %s", async (_case, role, service, reason) => {
  const state = server(ntasks(), service as { writable?: boolean; operations?: string[] });
  await openHome(state, role);
  await press("Focus", "Pinwell");
  expect(await screen.findByText(reason)).toBeVisible();
  await press("Save for this week");
  await waitFor(() => expect(first()).toBe("Pinwell"));
  expect(await screen.findByText(reason)).toBeVisible();
  expect([state.version, state.service.patches]).toEqual([1, []]);
});

it("shows a viewer the plan without controls or task reads", async () => {
  const state = server();
  state.document = revisePlan(EMPTY_PLAN, { productId: "paper.example", choice: "focus", task: "pw-1" }, SPAN.week, 1, product => product)!;
  state.version = 1;
  await openHome(state, "viewer");
  const region = await screen.findByRole("region", { name: "Pinwell" });
  expect(region).toHaveTextContent("In focus until Mon, Dec 28");
  expect(within(region.closest("details")!).queryByRole("button")).toBeNull();
  expect(state.requests.filter(row => !row.startsWith("GET ") || (row.includes("/api/tasks/") && !row.endsWith("/capabilities")))).toEqual([]);
});

it("withholds a held product's improvement on its page until the week ends, and never its alert", async () => {
  const data = everyTabPayload();
  const now = Date.parse("2026-07-05T12:00:00Z");
  const finding = data.executive!.items[0]!;
  data.recommendationEvidence = { available: true, truncated: false, reports: finding.sources.map(row => ({
    source: row, status: "success", reportDate: finding.windowEnd, collectedAt: "2026-07-05T11:00:00.000Z" })) };
  const span = planWeek(new Date(now), "UTC");
  localStorage.setItem(storageKey(productGoalKey(data.asset)), "Increase impressions");
  const runtime = createBrowserRuntime({ mode: "standalone", clientGeneration: 1 }, { origin: location.origin, sendAnswer: async () => {},
    fetch: async () => { throw new Error("The page asks for nothing."); } });
  const plan = (choice: "hold") => runtime.queries.setQueryData(["work"], { weeklyPlan: planView(
    revisePlan(EMPTY_PLAN, { productId: data.asset.id, choice }, span.week, 1, product => product)!, span, 1, product => product) });
  const ui = (nowMs: number) => <BrowserRuntimeProvider value={{ runtime, workspaceLabel: null }}><MemoryRouter>
    <RecommendationEvidenceProvider data={data} nowMs={nowMs}><ProductGoal data={data} readings={[]} nowMs={nowMs} overview /></RecommendationEvidenceProvider>
  </MemoryRouter></BrowserRuntimeProvider>;
  const alerts = data.flags.open;
  data.flags.open = [];
  const view = render(ui(now));
  cleanups.push(() => { view.unmount(); runtime.retire(); localStorage.clear(); });
  expect(screen.getByRole("heading", { name: "Finding to explore" })).toBeVisible();
  plan("hold");
  expect(await screen.findByText(/You put improvements here on hold/)).toHaveTextContent(`“${finding.summary}” waits until Mon, Jul 6`);
  expect(screen.queryByRole("heading", { name: "Finding to explore" })).toBeNull();
  data.flags.open = alerts;
  view.rerender(ui(now + 1));
  expect(screen.getByRole("heading", { name: "Immediate risk" })).toBeVisible();
  view.rerender(ui(Date.parse(span.until)));
  expect(screen.queryByText(/on hold/)).toBeNull();
});
