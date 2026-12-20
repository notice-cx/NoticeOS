// The demo's Tasks page is the installed Ntasks UI reading the demo's own
// Ntasks through the demo server. Every address the page asks for must reach
// the task routes (scripts/demo-ntasks.mts) and be answered there; an address
// they refuse shows "Couldn't load Home" to every visitor. A signed-in Cloud
// workspace mounts the same page, so its task list must allow each one too.
import { afterEach, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { BrowserRuntimeProvider } from "@/lib/browser-context";
import { createBrowserRuntime } from "@/lib/browser-runtime";
import { TasksRoute } from "@/routes/TasksRoute";
import { createDemoTaskGateway, demoTaskAddress } from "../../../scripts/demo-ntasks.mjs";
import { hostedTaskAuthorization, hostedTaskRequest } from "../../../scripts/hosted-task-request.mjs";

const AREA = { areaId: "6279b4c3-630f-4169-8355-0b323d484391", key: "tn", name: "Trail Notes", prefix: "tn" };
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
      model: "Opus 5.5", at: "2026-12-20T09:00:00.000Z", kind: "closed", summary: null, proof: null }],
    canDecide: false, canManageAreas: false,
  },
};

afterEach(() => vi.unstubAllGlobals());

it("reads only addresses the demo's task routes answer, each of which a signed-in Cloud workspace may read too", async () => {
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
  try {
    expect(await screen.findByRole("heading", { name: "Should Trail Notes roll back the trail page redesign?" })).toBeVisible();
    expect(screen.getAllByText("Trail Notes").length).toBeGreaterThan(0);
    expect(screen.getByText("Restore the nightly trail report")).toBeVisible();
    expect(screen.queryByText("Couldn't load Home")).toBeNull();
    expect(read.map(address => address.split("?")[0])).toEqual(expect.arrayContaining(["/api/home", "/api/areas"]));
    expect(refused).toEqual([]);
    const authorization = `Bearer ${hostedTaskAuthorization(workspaceId, crypto.randomUUID(), null)}`;
    expect(read.filter(address => !hostedTaskRequest(new Request(location.origin + address, { headers: { authorization } })))).toEqual([]);
  } finally {
    view.unmount();
    runtime.retire();
  }
});
