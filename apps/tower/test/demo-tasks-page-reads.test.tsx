// The demo's Tasks page is the installed Ntasks UI reading the demo's own
// Ntasks through the demo server. Every address the page asks for must reach
// the task routes (scripts/demo-ntasks.mts) and be answered there; an address
// they refuse shows a load error to every visitor. A signed-in Cloud
// workspace mounts the same page, so its task list must allow each one too.
import { afterEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { BrowserRuntimeProvider } from "@/lib/browser-context";
import { createBrowserRuntime } from "@/lib/browser-runtime";
import { TasksRoute } from "@/routes/TasksRoute";
import { createDemoTaskGateway, demoTaskAddress } from "../../../scripts/demo-ntasks.mjs";
import { hostedTaskAuthorization, hostedTaskRequest } from "../../../scripts/hosted-task-request.mjs";
import { loadNtasksPages } from "./ntasks-pages";

await loadNtasksPages();

const AREA = { areaId: "6279b4c3-630f-4169-8355-0b323d484391", key: "tn", name: "Trail Notes", prefix: "tn" };
const AT = "2026-12-20T09:00:00.000Z";
const GOAL = { id: "c5d44c16-a10b-4589-afeb-05a18f68acf2", areaId: AREA.areaId, title: "Grow trail guide visits", version: 1, criterionVersion: 1,
  criterion: { measure: "Trail guide visits", population: "All visitors", unit: "visits a week", comparison: "gte", target: 5000 },
  latestObservation: null, attainment: "unassessed", createdAt: AT, updatedAt: AT };
const PROGRESS = { done: 2, total: 3, retired: 0, inProgress: 1 };
const PROJECT = { id: "tn-d7b125", areaId: AREA.areaId, title: "Search recovery for trail guides", status: "open", progress: PROGRESS,
  description: "Search clicks to the trail guides have fallen since July.", phases: [] };
const CHILD = { id: "tn-96ee5f", title: "Refresh the twenty biggest trail guides", type: "task", status: "in_progress", assignee: "claude",
  resolution: null, ready: false, awaitingHuman: false, hasChildren: false, progress: null };
const AREA_PATH = `/api/areas/${AREA.areaId}`;
/** What the demo's Ntasks answers a visitor, as the pinned Ntasks shapes it. */
const ANSWERS: Readonly<Record<string, unknown>> = {
  "/api/tasks/capabilities": { live: true, writable: false, areaSearch: true, areas: true, projectSelection: true, decisionImpact: true,
    boundedProjects: true, projectTaskVisibility: true, acceptanceChecks: true, areaOverview: true, goals: true, home: true, rules: false,
    operations: [], editableFields: [] },
  "/api/areas": { areas: [{ ...AREA, deploys: false, disabled: false, websiteUrl: null, iconUrl: null, darkIconUrl: null }] },
  "/api/home": {
    asks: [{ taskId: "tn-254f5b", areaKey: "tn", areaName: "Trail Notes", title: "Decide whether to roll back the trail redesign", kind: "choose",
      question: "Should Trail Notes roll back the trail page redesign?", filedBy: "Mara", context: null, recommendation: null, impact: [],
      createdAt: "2026-12-13T14:00:00.000Z", project: null, canDecide: false }],
    moreAsks: false, hasTasks: true,
    areas: [{ id: AREA.areaId, key: "tn", name: "Trail Notes", prefix: "tn", iconUrl: null, darkIconUrl: null, goal: null, project: null,
      standalone: { id: "tn-74195c", title: "Trail redesign: keep or roll back", status: "open", assignee: "Mara" } }],
    outcomes: [{ seq: 7, taskId: "tn-9a1c2e", areaKey: "tn", areaName: "Trail Notes", title: "Restore the nightly trail report", actor: "claude",
      model: "Opus 5.5", at: AT, kind: "closed", summary: null, proof: null }],
    canDecide: false, canManageAreas: false,
  },
  "/api/tasks": { project: "tn", prefix: "tn", repo: "", readAt: AT, closedSince: "2026-12-13", tasks: [], epics: [], actors: [], lastSeq: 9 },
  [`${AREA_PATH}/overview`]: { areaId: AREA.areaId, goals: [{ goal: GOAL, roots: { items: [], nextCursor: null } }], nextCursor: null,
    loose: { items: [{ id: PROJECT.id, title: PROJECT.title, type: "epic", status: "open", resolution: null, project: PROJECT },
      { id: "tn-2c0786", title: "Add trail difficulty filters", type: "task", status: "open", resolution: null, project: null }],
    nextCursor: null, moreProjects: false }, changes: [], lastSeq: 9, updatedAt: AT },
  [`${AREA_PATH}/goals/${GOAL.id}`]: { goal: GOAL, history: [{ kind: "criterion", version: 1, criterionVersion: 1, actor: "Mara", recordedAt: AT,
    criterion: GOAL.criterion }], next: null },
  [`${AREA_PATH}/projects`]: { projects: [], nextCursor: null },
  [`${AREA_PATH}/projects/${PROJECT.id}`]: { children: [CHILD], nextCursor: null, lastSeq: 9,
    project: { id: PROJECT.id, title: PROJECT.title, description: PROJECT.description, acceptance: "", status: "open", areaId: AREA.areaId,
      progress: { ...PROGRESS, needsVerification: false }, goal: null },
    decisions: [], decisionCount: 0, changes: [] },
};

afterEach(() => vi.unstubAllGlobals());

/** The Tasks page at `/tasks`, its reads answered as the demo server answers them. */
function openTasksPage() {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const workspaceId = crypto.randomUUID();
  let forwarded = 0;
  const gateway = createDemoTaskGateway({ workspaceId, ntasks: {
    async call(_method, pathAndQuery) {
      forwarded++;
      const answer = ANSWERS[new URL(pathAndQuery, location.origin).pathname];
      return answer === undefined ? { status: 404, body: { error: "not_found" } } : { status: 200, body: answer };
    },
    tool: async () => null,
  } });
  const read: string[] = [], refused: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(new URL(String(input), location.origin), init);
    const { pathname, search } = new URL(request.url);
    read.push(pathname + search);
    const before = forwarded;
    const response = demoTaskAddress(pathname) ? await gateway(request) : Response.json({ error: "not_found" }, { status: 404 });
    if (!response.ok && forwarded === before) refused.push(`${request.method} ${pathname}`);
    return response;
  });
  const runtime = createBrowserRuntime({ mode: "demo", workspaceId, clientGeneration: 1 },
    { origin: location.origin, fetch: vi.fn(), sendAnswer: async () => {} });
  const view = render(<BrowserRuntimeProvider value={{ runtime, workspaceLabel: "Synthetic demo" }}>
    <MemoryRouter initialEntries={["/tasks"]}>
      <Routes><Route path="/tasks/*" element={<TasksRoute />} /></Routes>
    </MemoryRouter>
  </BrowserRuntimeProvider>);
  return {
    read, refused,
    /** The reads a signed-in Cloud workspace's task list would refuse. */
    cloudRefuses() {
      const authorization = `Bearer ${hostedTaskAuthorization(workspaceId, crypto.randomUUID(), null)}`;
      return read.filter(address => !hostedTaskRequest(new Request(location.origin + address, { headers: { authorization } })));
    },
    close() { view.unmount(); runtime.retire(); },
  };
}

/** Follows the page's own link to `href`, as a click does. */
async function follow(href: string) {
  const link = await vi.waitFor(() => {
    const found = screen.getAllByRole("link").find(candidate => candidate.getAttribute("href") === href);
    if (!found) throw new Error(`No link to ${href}`);
    return found;
  });
  fireEvent.click(link);
}

it("reads only addresses the demo's task routes answer, each of which a signed-in Cloud workspace may read too", async () => {
  const page = openTasksPage();
  try {
    expect(await screen.findByRole("heading", { name: "Should Trail Notes roll back the trail page redesign?" })).toBeVisible();
    expect(screen.getAllByText("Trail Notes").length).toBeGreaterThan(0);
    expect(screen.getByText("Restore the nightly trail report")).toBeVisible();
    expect(screen.queryByText(/Couldn't load/u)).toBeNull();
    // The Tower's own Home keeps that name to itself.
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(/^Tasks$/u);
    expect(document.title).toMatch(/^Tasks\b/u);
    expect(screen.queryByRole("link", { name: "Home" })).toBeNull();
    expect(page.read.map(address => address.split("?")[0])).toEqual(expect.arrayContaining(["/api/home", "/api/areas"]));
    expect(page.refused).toEqual([]);
    expect(page.cloudRefuses()).toEqual([]);
  } finally { page.close(); }
});

it("opens an area from the Tasks page, then its goal and its project, reading only addresses the demo and Cloud answer", async () => {
  const page = openTasksPage();
  try {
    await follow("/tasks/areas/tn");
    expect(await screen.findByText("Search recovery for trail guides")).toBeVisible();
    expect(screen.getByText("Add trail difficulty filters")).toBeVisible();
    expect(screen.queryByText(/Couldn't load/u)).toBeNull();
    await follow(`/tasks/areas/tn/goals/${GOAL.id}`);
    expect(await screen.findByRole("article", { name: "Grow trail guide visits" })).toBeVisible();
    expect(screen.queryByText(/Couldn't load/u)).toBeNull();
    await follow("/tasks/areas/tn");
    await follow(`/tasks/areas/tn/projects/${PROJECT.id}`);
    expect(await screen.findByText("Refresh the twenty biggest trail guides")).toBeVisible();
    expect(screen.queryByText(/Couldn't load/u)).toBeNull();
    expect(page.read.map(address => address.split("?")[0])).toEqual(expect.arrayContaining([`${AREA_PATH}/overview`,
      `${AREA_PATH}/goals/${GOAL.id}`, `${AREA_PATH}/projects/${PROJECT.id}`]));
    expect(page.refused).toEqual([]);
    expect(page.cloudRefuses()).toEqual([]);
  } finally { page.close(); }
});

it("offers Ntasks's task templates to a person who may file tasks in a Cloud workspace", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const id = "11111111-1111-4111-8111-111111111111", refused: string[] = [];
  const answers: Readonly<Record<string, unknown>> = { ...ANSWERS,
    "/api/workspaces": { workspaces: [{ workspaceId: id, name: "Task workspace", role: "member" }] },
    "/api/tasks/capabilities": { ...ANSWERS["/api/tasks/capabilities"] as object, writable: true, writableAreas: ["tn"], taskTemplates: true, operations: ["create"] },
    "/api/tasks/projects": { projects: [{ projectId: AREA.areaId, logicalKey: "tn", displayName: "Trail Notes", prefix: "tn" }] },
    "/api/task-templates": { templates: ["tn", "other"].map(area => ({ name: `${area}_check`, areas: [area],
      task: { type: "task", title: "", labels: [], description: "What to check.", acceptance: "", fields: {} } })) } };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(new URL(String(input), location.origin), init), { pathname } = new URL(request.url);
    if (!hostedTaskRequest(request)) {
      refused.push(pathname);
      return Response.json({ error: "workspace_entry_unavailable" }, { status: 403 });
    }
    return Response.json(answers[pathname] ?? { error: "not_found" }, { status: answers[pathname] ? 200 : 404 });
  });
  const runtime = createBrowserRuntime({ mode: "hosted", workspaceId: id, principalId: id, sessionId: id, clientGeneration: 1 },
    { origin: location.origin, sendAnswer: async () => {},
      fetch: async () => Response.json({ connected: true, writable: true, origin: "https://ntasks.example.com", projects: [], app: null }) });
  const view = render(<BrowserRuntimeProvider value={{ runtime, workspaceLabel: "Trail workspace", workspaceRole: "owner" }}>
    <QueryClientProvider client={runtime.queries}><MemoryRouter initialEntries={["/tasks/areas/tn"]}>
      <Routes><Route path="/tasks/*" element={<TasksRoute />} /></Routes>
    </MemoryRouter></QueryClientProvider>
  </BrowserRuntimeProvider>);
  try {
    fireEvent.click(await screen.findByRole("link", { name: "New task" }));
    const choice = await screen.findByLabelText("Template");
    expect([...choice.querySelectorAll("option")].map(option => option.textContent)).toEqual(["None", "Tn check"]);
    expect(refused).toEqual([]);
  } finally { view.unmount(); runtime.retire(); }
});
