import { afterEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { BrowserRuntimeProvider } from "@/lib/browser-context";
import { createBrowserRuntime } from "@/lib/browser-runtime";
import { createFixtureTasksApi } from "@notice-cx/ntasks-ui/fixture";
import { createSampleWork } from "@/demo/work";
import { TasksRoute } from "@/routes/TasksRoute";

afterEach(() => vi.unstubAllGlobals());
it.each([
  { base: "", page: "/tasks" },
  { base: "/east", page: "/tasks" },
  { base: "/east", page: "/tasks/web-b2r6?project=web" },
])("opens the embedded board or a direct task at $base$page", async ({ base, page }) => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const runtime = createBrowserRuntime({ mode: "demo", workspaceId: crypto.randomUUID(), clientGeneration: 1 },
    { origin: window.location.origin, fetch: vi.fn(), sendAnswer: async () => {} });
  const view = render(<BrowserRuntimeProvider value={{ runtime, workspaceLabel: "Example", sampleTasks: createFixtureTasksApi() }}>
    <MemoryRouter basename={base || "/"} initialEntries={[base + page]}>
      <Routes><Route path="/tasks/*" element={<TasksRoute />} /></Routes>
    </MemoryRouter>
  </BrowserRuntimeProvider>);
  try {
    if (page === "/tasks") {
      const link = await screen.findByRole("link", { name: /Fix the broken reset link/ });
      expect(link.getAttribute("href")).toBe(base + "/tasks/web-b2r6");
      fireEvent.click(link);
    }
    expect(await screen.findByRole("heading", { name: /Fix the broken reset link/ })).toBeTruthy();
  } finally {
    view.unmount();
    runtime.retire();
  }
});

const now = Date.parse("2026-10-16T12:00:00Z");
const trail = "trailnotes.example";
const request = (path: string) => new URL(path, location.origin);

it("runs the real sample decision page without sending requests or selecting a signed-in task workspace", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const network = vi.fn();
  vi.stubGlobal("fetch", network);
  localStorage.setItem("ntasks.workspace", "mine");
  const changed = vi.fn();
  const work = createSampleWork(changed, now);
  const runtime = createBrowserRuntime({ mode: "demo", workspaceId: crypto.randomUUID(), clientGeneration: 1 },
    { origin: window.location.origin, fetch: network, sendAnswer: async () => {} });
  const view = render(<BrowserRuntimeProvider value={{ runtime, workspaceLabel: "Demo", sampleTasks: work.api }}>
    <MemoryRouter basename="/demo" initialEntries={["/demo/tasks/tn-map1?project=" + trail]}>
      <Routes><Route path="/tasks/*" element={<TasksRoute />} /></Routes>
    </MemoryRouter>
  </BrowserRuntimeProvider>);
  try {
    expect(await screen.findByRole("heading", { level: 1, name: /Bluff Trail/ })).toBeVisible();
    const option = await screen.findByRole("radio", { name: /Test the map first/ });
    fireEvent.click(option);
    expect(option).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("button", { name: /^Answer/ }));
    fireEvent(window, new Event("pagehide"));
    await waitFor(() => expect(changed).toHaveBeenCalledOnce());
    expect((await work.api.task("tn-map1", trail)).task.choice?.option).toBe("a");
    expect(network).not.toHaveBeenCalled();
    expect(localStorage.getItem("ntasks.workspace")).toBe("mine");
  } finally {
    view.unmount();
    runtime.retire();
    work.reset();
    localStorage.removeItem("ntasks.workspace");
  }
});

it("keeps epic containers on the board and out of actionable counts and lists", async () => {
  const work = createSampleWork(vi.fn(), now);
  const home = async () => (await (await work.request(request("/api/work")))!.json()).projects[0];
  try {
    const before = await home();
    expect(before.counts).toMatchObject({ open: 2, blocked: 1, ready: 1 });
    const epic = await work.api.createTask({ project: trail, type: "epic", title: "Plan a new trail", priority: 0, labels: ["human"] });
    expect((await work.api.board(trail)).tasks.some(task => task.id === epic.id)).toBe(true);
    expect(await home()).toEqual(before);
    await work.api.closeTask(epic.id, trail, "Plan finished");
    expect(await home()).toEqual(before);
  } finally { work.reset(); }
});

it("keeps distinct visitor tasks and their comments through refresh, subtask creation and retries", async () => {
  const first = createSampleWork(vi.fn(), now);
  try {
    const original = await first.api.createTask({ project: trail, title: "Survey the route" });
    await first.api.comment(original.id, trail, "Bring a compass");
    const child = await first.api.createTask({ project: trail, title: "Check the gate", parent: original.id });
    const second = createSampleWork(vi.fn(), now);
    const input = { project: trail, title: "Mark the junction" };
    const retry = { idempotencyKey: "one-task" };
    const created = await second.api.createTask(input, retry);
    expect(created.id).not.toBe(original.id);
    expect(await second.api.createTask(input, retry)).toEqual(created);
    const third = createSampleWork(vi.fn(), now);
    const other = await third.api.createTask({ project: trail, title: "Check the bridge", parent: original.id });
    expect(other.id).not.toBe(child.id);
    const board = await third.api.board(trail);
    expect(new Set(board.tasks.map(task => task.id)).size).toBe(board.tasks.length);
    expect((await third.api.task(original.id, trail)).comments[0]?.text).toBe("Bring a compass");
    expect((await third.api.task(created.id, trail)).task.title).toBe(input.title);
  } finally { first.reset(); }
});

it("keeps agent work, decisions and the embedded board together across a refresh and reset", async () => {
  const changed = vi.fn();
  const work = createSampleWork(changed, now);
  const { api } = work;
  const agents = async () => (await (await work.request(request("/api/tasks/agent-stats")))!.json()).stats;
  const home = async () => (await (await work.request(request("/api/work")))!.json()).projects[0];
  try {
    expect(await api.workspaces()).toHaveLength(1);
    expect((await home()).waiting[0].id).toBe("tn-map1");
    const initial = await agents();
    await expect(api.choose("tn-map1", trail, "a", undefined, { proposalVersion: "old" })).rejects.toThrow();
    expect(changed).not.toHaveBeenCalled();
    const proposal = await api.task("tn-map1", trail);
    await api.choose("tn-map1", trail, "a", undefined, { proposalVersion: proposal.proposalVersion });
    await expect(api.choose("tn-map1", trail, "b", undefined, { proposalVersion: proposal.proposalVersion })).rejects.toThrow(/already/);
    expect(changed).toHaveBeenCalledOnce();
    expect((await home()).waiting).toEqual([]);
    expect((await home()).inProgress[0].id).toBe("tn-test");
    expect(await agents()).toMatchObject({ blocked: initial.blocked - 1, inHand: initial.inHand + 1 });
    const refreshed = createSampleWork(vi.fn(), now);
    expect((await refreshed.api.task("tn-map1", trail)).task.choice?.option).toBe("a");
    work.reset();
    await expect(api.choose("tn-map1", trail, "b", undefined, { proposalVersion: proposal.proposalVersion })).rejects.toThrow(/reset/);
    expect((await home()).waiting[0].id).toBe("tn-map1");
    const path = request("/api/tasks/tn-map1/choose");
    const body = { project: trail, option: "b", proposalVersion: proposal.proposalVersion };
    expect((await work.request(path, { method: "POST", body: JSON.stringify({ ...body, projectId: "other" }) }))?.ok).toBe(false);
    expect((await work.request(path, { method: "POST", body: JSON.stringify(body) }))?.ok).toBe(true);
    expect((await home()).inProgress).toEqual([]);
    expect((await home()).deferred[0].id).toBe("tn-test");
    expect(await work.request(request("/api/session"))).toBeUndefined();
  } finally { work.reset(); }
});
