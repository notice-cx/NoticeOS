import { afterEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { BrowserRuntimeProvider } from "@/lib/browser-context";
import { createBrowserRuntime } from "@/lib/browser-runtime";
import { createFixtureTasksApi } from "@notice-cx/ntasks-ui/fixture";
import { createSampleWork } from "@/demo/work";
import { FactoryModule } from "@/routes/home/FactoryModule";
import { TasksRoute } from "@/routes/TasksRoute";
import type { WorkPayload } from "@shared/work";
import { loadNtasksPages } from "./ntasks-pages";

await loadNtasksPages();

afterEach(() => vi.unstubAllGlobals());
it.each([
  ["", "/tasks"],
  ["/east", "/tasks"],
  ["/east", "/tasks/web-b2r6?project=web"],
])("opens the embedded board or a direct task at %s%s", async (base, page) => {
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
const pinwell = "pinwell.example";
const request = (path: string) => new URL(path, location.origin);

it("follows a completed comparison to the sample decision without sending requests or selecting a signed-in task workspace", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const network = vi.fn();
  vi.stubGlobal("fetch", network);
  localStorage.setItem("ntasks.workspace", "mine");
  const changed = vi.fn();
  const work = createSampleWork(changed, now);
  const runtime = createBrowserRuntime({ mode: "demo", workspaceId: crypto.randomUUID(), clientGeneration: 1 },
    { origin: window.location.origin, fetch: network, sendAnswer: async () => {} });
  const view = render(<BrowserRuntimeProvider value={{ runtime, workspaceLabel: "Demo", sampleTasks: work.api }}>
    <MemoryRouter basename="/demo" initialEntries={["/demo/tasks/tn-done?project=" + trail]}>
      <Routes><Route path="/tasks/*" element={<TasksRoute />} /></Routes>
    </MemoryRouter>
  </BrowserRuntimeProvider>);
  try {
    const comparison = await screen.findByRole("table");
    expect(within(comparison).getAllByRole("cell").map(cell => cell.textContent)).toEqual(["8,000", "6,000", "−2,000"]);
    const detail = await work.api.task("tn-done", trail);
    expect(detail.task.closedBy).toBe(detail.task.assignee);
    expect(detail.comments.length).toBeGreaterThan(0);
    for (const note of detail.comments) {
      expect(note.createdAt! > detail.task.startedAt! && note.createdAt! < detail.task.closedAt!).toBe(true);
    }
    const decision = await work.api.task("tn-map1", trail);
    const test = await work.api.task("tn-test", trail);
    for (const { task } of [decision, test]) {
      expect(task.createdAt! > detail.task.startedAt! && task.createdAt! <= detail.task.closedAt!).toBe(true);
      expect(detail.task.dependencies).toContainEqual(expect.objectContaining({ id: task.id, type: "related" }));
    }
    expect(test.task.status).toBe("blocked");
    fireEvent.click(await screen.findByRole("link", { name: name => name.includes(decision.task.title) }));
    expect(await screen.findByRole("heading", { name: decision.task.choices!.question })).toBeVisible();
    const followUp = () => document.querySelector<HTMLAnchorElement>(`a[href^="/demo/tasks/${test.task.id}"]`)!;
    await waitFor(() => expect(within(followUp()).getByRole("img", { name: "Blocked" })).toBeVisible());
    fireEvent.click(await screen.findByRole("radio", { name: /Keep directions first/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Answer/ }));
    const answer = await screen.findByText(/^Chose .*Keep directions first/u, { selector: "[data-sonner-toast] [data-title]" });
    const toastItem = answer.closest<HTMLElement>("[data-sonner-toast]")!;
    fireEvent.click(within(toastItem).getByRole("button", { name: "Undo" }));
    fireEvent(window, new Event("pagehide"));
    expect((await work.api.task("tn-test", trail)).task.status).toBe("blocked");
    expect(changed).not.toHaveBeenCalled();
    const option = await screen.findByRole("radio", { name: /Test the map first/ });
    fireEvent.click(option);
    expect(option).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("button", { name: /^Answer/ }));
    fireEvent(window, new Event("pagehide"));
    await waitFor(() => expect(changed).toHaveBeenCalledOnce());
    expect((await work.api.task("tn-map1", trail)).task.choice?.option).toBe("a");
    await waitFor(() => expect(within(followUp()).getByRole("img", { name: "In progress" })).toBeVisible());
    expect((await work.api.task("tn-done", trail)).task.dependencies).toContainEqual(
      expect.objectContaining({ id: "tn-test", status: "in_progress" }),
    );
    expect(screen.queryByText("Still waiting")).toBeNull();
    expect(network).not.toHaveBeenCalled();
    expect(localStorage.getItem("ntasks.workspace")).toBe("mine");
  } finally {
    view.unmount();
    runtime.retire();
    work.reset();
    localStorage.removeItem("ntasks.workspace");
  }
});

it("keeps each product’s ongoing checks separate from the work an answer releases", async () => {
  const work = createSampleWork(vi.fn(), now);
  try {
    const projects = await work.projects();
    expect(projects.map(project => project.asset)).toEqual([trail, pinwell]);
    expect(projects.flatMap(project => project.waiting.map(row => row.id))).toEqual(["tn-map1", "pw-help"]);
    const active = (board: typeof projects) => board.flatMap(project => project.inProgress.map(row => row.id));
    expect(active(projects)).toEqual(["tn-search", "pw-saves"]);
    for (const project of projects) {
      expect(project.counts).toMatchObject({ ready: 1, blocked: 1, waiting: 1, closedRecent: 3 });
      expect(project.recentlyClosed.every(row => row.closedAt && Date.parse(row.closedAt) > now - 7 * 86_400_000)).toBe(true);
    }
    const { proposalVersion } = await work.api.task("pw-help", pinwell);
    await work.api.choose("pw-help", pinwell, "a", undefined, { proposalVersion });
    const resumed = createSampleWork(vi.fn(), now);
    const updated = await resumed.projects();
    expect(active(updated).sort()).toEqual(["pw-saves", "pw-test", "tn-search"]);
    expect(updated[0]).toEqual(projects[0]);
    expect(updated[1]!.waiting).toEqual([]);
    resumed.reset();
    await resumed.api.choose("pw-help", pinwell, "b", undefined, { proposalVersion });
    const held = await resumed.projects();
    expect(active(held)).toEqual(active(projects));
    expect(held[1]!.deferred.map(row => row.id)).toEqual(["pw-test"]);
  } finally { work.reset(); }
});

it("names each agent's results behind the week's totals, and no answered decision, held work or older result", async () => {
  const visit = createSampleWork(vi.fn(), now);
  try {
    const { proposalVersion } = await visit.api.task("pw-help", pinwell);
    await visit.api.choose("pw-help", pinwell, "b", undefined, { proposalVersion });
    const key = "notice:demo:tasks:1", saved = JSON.parse(sessionStorage.getItem(key)!);
    const older = saved.tasks.find((row: { id: string }) => row.id === "tn-done");
    saved.tasks.push({ ...older, id: "tn-older", title: "Last month's check", closedAt: new Date(now - 7 * 86_400_000).toISOString() });
    sessionStorage.setItem(key, JSON.stringify(saved));

    const work = createSampleWork(vi.fn(), now);
    const read = async (path: string) => (await work.request(request(path)))!.json();
    const board: WorkPayload = await read("/api/work");
    const results = board.projects.flatMap(project => project.recentWork!.map(event => [event.by, project.asset, event.taskId]));
    expect(results).toEqual([
      ...["tn-done", "tn-phone", "tn-route"].map(id => ["agent:Codex", trail, id]),
      ...["pw-done", "pw-link", "pw-guide"].map(id => ["agent:Claude", pinwell, id]),
    ]);
    const { stats } = await read("/api/tasks/agent-stats");
    expect(stats.workers.map((row: { name: string; week: number }) => [row.name, row.week]).sort()).toEqual([["Claude Sonnet 4", 3], ["GPT-5", 3]]);

    const view = render(<MemoryRouter><FactoryModule cards={[]} work={board} nowMs={now} /></MemoryRouter>);
    const lines = () => within(view.container).getAllByRole("listitem").map(line =>
      [within(line).getByRole("link").getAttribute("href"), /(Trail Notes|Pinwell) · (Codex|Claude Code|Claude) · /u.exec(line.textContent)?.slice(1).join(" ")]);
    expect(lines()).toHaveLength(3);
    fireEvent.click(within(view.container).getByRole("button", { name: "Show 3 more" }));
    expect(lines()).toEqual(["tn-done", "pw-done", "tn-phone", "pw-link", "tn-route", "pw-guide"].map(id => id.startsWith("tn")
      ? [`/tasks/${id}?project=${trail}`, "Trail Notes Codex"] : [`/tasks/${id}?project=${pinwell}`, "Pinwell Claude"]));
    view.unmount();
  } finally { visit.reset(); }
});

it("starts a fresh board when the saved visit includes retired projects", async () => {
  const work = createSampleWork(vi.fn(), now);
  try {
    await work.api.comment("pw-help", pinwell, "From a previous visit");
    const key = "notice:demo:tasks:1";
    const previous = JSON.parse(sessionStorage.getItem(key)!);
    previous.tasks.push({ ...previous.tasks[0], project: "retired.example", id: "old-visit" });
    sessionStorage.setItem(key, JSON.stringify(previous));
    const fresh = createSampleWork(vi.fn(), now);
    expect((await fresh.api.task("pw-help", pinwell)).comments).toEqual([]);
    expect((await fresh.projects()).map(project => project.asset)).toEqual([trail, pinwell]);
  } finally { work.reset(); }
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
    expect(initial).toMatchObject({ inHand: 2, blocked: 2, week: 6 });
    await expect(api.choose("tn-map1", trail, "a", undefined, { proposalVersion: "old" })).rejects.toThrow();
    expect(changed).not.toHaveBeenCalled();
    const proposal = await api.task("tn-map1", trail);
    await api.choose("tn-map1", trail, "a", undefined, { proposalVersion: proposal.proposalVersion });
    await expect(api.choose("tn-map1", trail, "b", undefined, { proposalVersion: proposal.proposalVersion })).rejects.toThrow(/already/);
    expect(changed).toHaveBeenCalledOnce();
    expect((await home()).waiting).toEqual([]);
    expect((await home()).inProgress).toContainEqual(expect.objectContaining({ id: "tn-test" }));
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
    expect((await home()).inProgress).toEqual([expect.objectContaining({ id: "tn-search" })]);
    expect((await home()).deferred[0].id).toBe("tn-test");
    expect(await work.request(request("/api/session"))).toBeUndefined();
  } finally { work.reset(); }
});

it("restores an earlier approval with its handoff and keeps visitor comments across reloads", async () => {
  const work = createSampleWork(vi.fn(), now);
  try {
    const key = "notice:demo:tasks:1";
    await work.api.comment("tn-test", trail, "Check the guide on my phone");
    const saved = JSON.parse(sessionStorage.getItem(key)!);
    const row = (id: string) => saved.tasks.find((task: { id: string }) => task.id === id);
    const at = new Date(now).toISOString();
    Object.assign(row("tn-map1"), { status: "closed", closedAt: at, choice: { option: "a", label: "Test the map first", by: "visitor", at } });
    Object.assign(row("tn-test"), { status: "in_progress", startedAt: at });
    delete saved.followUp;
    sessionStorage.setItem(key, JSON.stringify(saved));

    const resumed = createSampleWork(vi.fn(), now);
    expect(resumed.stage()).toBe(0);
    expect((await resumed.api.task("tn-test", trail)).task.assignee).toBe("agent:Claude");
    await resumed.advance(7);
    const next = createSampleWork(vi.fn(), now);
    const { comments } = await next.api.task("tn-test", trail);
    expect(comments.filter(c => c.id.startsWith("trail-"))).toHaveLength(3);
    expect(comments.some(c => c.text === "Check the guide on my phone")).toBe(true);
    await next.advance(28);
    expect((await next.api.task("tn-test", trail)).task.closedBy).toBe("agent:Claude");
  } finally { work.reset(); }
});

it("carries one approved map test through both readings to a new decision, including after reload", async () => {
  const work = createSampleWork(vi.fn(), now);
  try {
    expect(await work.advance(7)).toBe(false);
    const { task } = await work.api.task("tn-map1", trail);
    await work.api.choose(task.id, trail, "a", undefined, { proposalVersion: task.proposalVersion });
    expect(work.stage()).toBe(0);
    expect((await work.api.task("tn-test", trail)).comments.map(c => c.author).sort())
      .toEqual(["agent:Claude", "agent:Codex"]);
    expect(await work.advance(28)).toBe(false);
    expect(await work.advance(7)).toBe(true);
    expect(await work.advance(7)).toBe(false);
    const week = createSampleWork(vi.fn(), now);
    expect(week.stage()).toBe(7);
    expect((await week.api.task("tn-test", trail)).task).toMatchObject({
      status: "in_progress", description: expect.stringContaining("63.6%"),
    });
    expect(await week.advance(28)).toBe(true);
    expect(await week.advance(28)).toBe(false);
    const final = createSampleWork(vi.fn(), now);
    expect(final.stage()).toBe(28);
    expect((await final.api.task("tn-test", trail)).task).toMatchObject({
      status: "closed", closeReason: expect.stringContaining("62.4%"),
    });
    const next = (await final.api.task("tn-button", trail)).task;
    expect(next.choices?.options).toHaveLength(2);
    await final.api.choose(next.id, trail, "a", undefined, { proposalVersion: next.proposalVersion });
    expect((await final.api.task("tn-taps", trail)).task.status).toBe("in_progress");
    const added = await final.api.createTask({ project: trail, title: "Inspect a route" });
    // Earlier releases replay every new root in tasks as a visitor creation.
    const key = "notice:demo:tasks:1";
    const saved = JSON.parse(sessionStorage.getItem(key)!);
    expect(saved.tasks.filter((row: { id: string }) => ["tn-button", "tn-taps"].includes(row.id))).toEqual([]);
    delete saved.followUp;
    sessionStorage.setItem(key, JSON.stringify(saved));
    const previous = createSampleWork(vi.fn(), now);
    expect((await previous.api.task(added.id, trail)).task.title).toBe("Inspect a route");
    expect((await previous.api.createTask({ project: pinwell, title: "Check a guide" })).id).toBeTruthy();
    final.reset();
    expect(final.stage()).toBe("waiting");
    expect((await final.api.board(trail)).tasks.some(t => t.id === next.id)).toBe(false);
  } finally { work.reset(); }
});
