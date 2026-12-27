// Add work in the app frame, over a task service that answers as asked: what a
// person sees, and exactly what reaches Ntasks.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { toast } from "sonner";
import type { WallPayload } from "@shared/wall";

const stored = vi.hoisted(() => ({ wall: null as unknown, work: null as unknown, detail: null as unknown }));
const read = (data: unknown) => ({ data: data ?? undefined, isPending: false, isError: data === null, refetch: vi.fn() });
vi.mock("@/hooks/useWall", () => ({ useWall: () => read(stored.wall) }));
vi.mock("@/hooks/useWork", () => ({ useWork: () => read(stored.work) }));
vi.mock("@/hooks/useAssetDetail", () => ({ useAssetDetail: () => read(stored.detail) }));
vi.mock("@/hooks/useIntegrationProviders", () => ({ useIntegrationProviders: () => ({ data: undefined }) }));
vi.mock("@/hooks/useSiteIssues", () => ({ useUnreadSources: () => [] }));

import { AppShell } from "@/components/AppShell";
import { BrowserRuntimeProvider } from "@/lib/browser-context";
import { createBrowserRuntime } from "@/lib/browser-runtime";
import { AppToaster } from "@/lib/toaster";

const TRAIL = "trailnotes.example", CAMP = "camp.example";
const NOW = "2026-07-20T09:00:00.000Z";
const project = (logicalKey: string, displayName: string, prefix: string, projectId: string) => ({ logicalKey, displayName, prefix, projectId });
const TRAIL_PROJECT = project("trail", "Trail tasks", "tn", "55555555-5555-4555-8555-555555555555");
const CAMP_PROJECT = project("camp", "Camp tasks", "cl", "66666666-6666-4666-8666-666666666666");
const MAPPED = [{ asset: TRAIL, prefix: "tn", project: TRAIL_PROJECT }, { asset: CAMP, prefix: "cl", project: CAMP_PROJECT }];

const alert = (id: number, asset: string, message: string) => ({ id, asset, assetDisplayName: asset, severity: "warn", kind: "anomaly", message, metric: null,
  ruleId: "example-rule", ruleInputs: null, firedAt: NOW, firstFiredAt: "2026-07-01T06:00:00.000Z", occurrences: 1, correlatedChanges: [] });
const task = (id: string, title: string, status = "open") => ({ id, title, status, priority: 2, issueType: "task", assignee: null, updatedAt: NOW, closedAt: null,
  parent: null, deferUntil: null, description: "", acceptance: "", labels: [], ready: true, dependencies: [], comments: 0, metadata: null, awaitType: null });

beforeEach(() => {
  window.sessionStorage.clear();
  stored.wall = { assets: [{ id: TRAIL, displayName: "Trail Notes", status: "live", hasCollectedData: true, dataSources: [], findings: [] }, { id: CAMP, displayName: "Camp Log", status: "live", hasCollectedData: true, dataSources: [], findings: [] },
    { id: "old.example", displayName: "Old Atlas", status: "retired", dataSources: [], findings: [] }],
  attention: [alert(7, TRAIL, "Checkout conversion fell"), alert(8, CAMP, "Checkout conversion fell")], snoozed: [] } as unknown as WallPayload;
  stored.work = { capturedAt: NOW, projects: [] };
  stored.detail = { flags: { open: [alert(7, TRAIL, "Checkout conversion fell")], snoozed: [], notCurrent: [] }, executive: null };
});

type Answer = () => Response | Promise<Response>;
interface Desk {
  path?: string;
  role?: "standalone" | "owner" | "viewer";
  workspace?: string;
  service?: unknown;
  tasks?: Answer;
  /** One answer per create, in order; then each create succeeds. */
  creates?: Answer[];
}
const saved = () => Response.json({ id: "tn-new", project: "trail" }, { status: 201 });
const HOSTED = { mode: "hosted", principalId: "11111111-1111-4111-8111-111111111111", sessionId: "22222222-2222-4222-8222-222222222222", clientGeneration: 1 };

let close = () => {};
afterEach(() => { toast.dismiss(); close(); cleanup(); });

function openDesk({ path = "/assets?sort=name", role = "standalone", workspace = "33333333-3333-4333-8333-333333333333", service, tasks, creates = [] }: Desk = {}) {
  const sent: { key: string | null; body: Record<string, unknown> }[] = [], asked: string[] = [];
  const answers = [...creates];
  const hosted = role !== "standalone";
  const answer = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    asked.push(`${request.method} ${url.pathname}${url.search}`);
    if (url.pathname === "/api/tasks/capabilities") return Response.json({ live: true, writable: true, ...(hosted ? { projectSelection: true, operations: ["create"] } : {}) });
    if (url.pathname === "/api/tasks/service") return Response.json(service ?? { connected: true, origin: "https://ntasks.example.com", projects: MAPPED, required: true });
    if (url.pathname === "/api/tasks/projects") return Response.json({ projects: [TRAIL_PROJECT] });
    if (url.pathname === "/api/tasks" && request.method === "GET") {
      return tasks ? tasks() : Response.json({ project: "trail", prefix: "tn", repo: "", readAt: NOW, epics: null,
        tasks: [task("tn-1", "Rewrite the checkout form"), task("tn-2", "Checkout conversion check", "closed")] });
    }
    if (url.pathname === "/api/tasks" && request.method === "POST") {
      sent.push({ key: request.headers.get("idempotency-key"), body: await request.json() as Record<string, unknown> });
      return (answers.shift() ?? saved)();
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  };
  const runtime = createBrowserRuntime(hosted ? { ...HOSTED, workspaceId: workspace } : { mode: "standalone", clientGeneration: 0 }, { origin: location.origin,
    sendAnswer: async () => {}, fetch: vi.fn<typeof fetch>((input, init) => answer(new Request(new URL(String(input), location.origin), { ...init, mode: "cors" }))) });
  function Page() { const { pathname, search } = useLocation(); return <p data-testid="where">{pathname + search}</p>; }
  const view = render(<BrowserRuntimeProvider value={{ runtime, workspaceLabel: hosted ? "Trail workspace" : null, ...(hosted ? { workspaceRole: role } : {}) }}>
    <QueryClientProvider client={runtime.queries}><MemoryRouter initialEntries={[path]}><AppToaster />
      <Routes><Route element={<AppShell />}><Route path="*" element={<Page />} /></Route></Routes>
    </MemoryRouter></QueryClientProvider>
  </BrowserRuntimeProvider>);
  close = () => { view.unmount(); runtime.retire(); close = () => {}; };
  return { sent, asked, where: () => screen.getByTestId("where").textContent };
}

async function open() {
  fireEvent.click(screen.getAllByRole("button", { name: "Add work" })[0]!);
  return screen.findByRole("dialog", { name: "Add work" });
}
async function describeWork(text: string) {
  const dialog = await open();
  fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: text } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
  return dialog;
}
const fileButton = () => screen.findByRole("button", { name: "File investigation" });

it("asks which of two products the portfolio's words mean, then files one investigation and returns to the portfolio", async () => {
  const desk = openDesk();
  const dialog = await describeWork("Checkout conversion looks low since the new form");
  const choice = within(dialog).getByRole("group", { name: "Which product is this about?" });
  expect(within(choice).getAllByRole("radio").map((radio) => (radio as HTMLInputElement).checked)).toEqual([false, false]);
  expect(screen.queryByRole("button", { name: "File investigation" })).toBeNull();
  // An archived product is never offered.
  expect(within(dialog).queryByText("Old Atlas")).toBeNull();

  fireEvent.click(within(choice).getByRole("radio", { name: /Trail Notes/ }));
  const file = await fileButton();
  expect(within(dialog).getByText("Rewrite the checkout form")).toBeInTheDocument();
  expect(within(dialog).queryByText("Checkout conversion check")).toBeNull();
  expect(within(dialog).getByRole("checkbox", { name: /Checkout conversion fell/ })).toBeChecked();
  expect(desk.sent).toEqual([]);

  fireEvent.click(file);
  fireEvent.click(file);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(desk.sent).toHaveLength(1);
  const { key, body } = desk.sent[0]!;
  expect(key).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/);
  expect(Object.keys(body).sort()).toEqual(["acceptance", "description", "priority", "project", "title", "type"]);
  expect(body).toMatchObject({ project: TRAIL, title: "Investigate: Checkout conversion looks low since the new form" });
  expect(body.description).toContain("- Alert: Checkout conversion fell (First detected Jul 1, 2026; not confirmed since)");
  expect(body.description).toContain("no permission to change, publish or release");
  expect(desk.where()).toBe("/assets?sort=name");

  expect(await screen.findByText("Filed tn-new")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Open task" }));
  expect(desk.where()).toBe("/tasks/tn-new");
});

it("proposes the product whose page is open, and using an open task files nothing", async () => {
  const desk = openDesk({ path: `/assets/${TRAIL}/growth` });
  const dialog = await describeWork("The checkout form is confusing");
  expect(within(dialog).getByRole("radio", { name: /Trail Notes.*You are on its page/ })).toBeChecked();
  fireEvent.click(await within(dialog).findByRole("button", { name: "Use this task: Rewrite the checkout form" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(await screen.findByText("Using tn-1")).toBeInTheDocument();
  expect(desk.sent).toEqual([]);
  expect(desk.where()).toBe(`/assets/${TRAIL}/growth`);
  // The next piece of work starts empty.
  expect(within(await open()).getByRole("textbox")).toHaveValue("");
});

it("leaves out evidence the person clears", async () => {
  const desk = openDesk({ path: `/assets/${TRAIL}` });
  const dialog = await describeWork("Checkout conversion fell");
  fireEvent.click(await within(dialog).findByRole("checkbox", { name: /Checkout conversion fell/ }));
  fireEvent.click(await fileButton());
  await waitFor(() => expect(desk.sent).toHaveLength(1));
  expect(desk.sent[0]!.body.description).toContain("None was linked.");
});

it("sends the same request after a lost answer, a closed dialog and a reload", async () => {
  const lost = () => Response.json({ error: "task_service_unavailable", detail: "Ntasks did not answer. The change may have been saved." }, { status: 503 });
  const first = openDesk({ path: `/assets/${TRAIL}`, creates: [lost, () => Promise.reject(new TypeError("Failed to fetch"))] });
  await describeWork("Checkout conversion fell");
  fireEvent.click(await fileButton());
  expect(await screen.findByRole("alert")).toHaveTextContent("Ntasks did not answer. The change may have been saved.");
  // The words cannot change under the key they were sent with.
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Send again" }));
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("No answer arrived"));
  expect(first.sent).toHaveLength(2);
  close();

  const second = openDesk({ path: "/" });
  await open();
  fireEvent.click(await screen.findByRole("button", { name: "Send again" }));
  await screen.findByText("Filed tn-new");
  expect(second.sent).toHaveLength(1);
  expect(new Set([...first.sent, ...second.sent].map((request) => JSON.stringify(request))).size).toBe(1);
  expect(window.sessionStorage).toHaveLength(0);
});

it("lists a task that was saved without an answer before the words are filed as a new one", async () => {
  let kept = false;
  const board = () => Response.json({ project: "trail", prefix: "tn", repo: "", readAt: NOW, epics: null, tasks: kept ? [task("tn-9", "Investigate: Checkout conversion fell")] : [] });
  const desk = openDesk({ path: `/assets/${TRAIL}`, tasks: board, creates: [() => { kept = true; return Promise.reject(new TypeError("Failed to fetch")); }] });
  const dialog = await describeWork("Checkout conversion fell");
  fireEvent.click(await fileButton());
  fireEvent.click(await within(dialog).findByRole("button", { name: "Edit it as a new task" }));
  expect(within(dialog).getByRole("textbox")).toHaveValue("Checkout conversion fell");
  fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
  await fileButton();
  fireEvent.click(within(dialog).getByRole("button", { name: "Use this task: Investigate: Checkout conversion fell" }));
  expect(await screen.findByText("Using tn-9")).toBeInTheDocument();
  expect(desk.sent).toHaveLength(1);
});

it("says so when a request fails after the dialog was closed", async () => {
  let fail = (_error: Error) => {};
  openDesk({ path: `/assets/${TRAIL}`, creates: [() => new Promise<Response>((_, reject) => { fail = reject; })] });
  await describeWork("Checkout conversion fell");
  fireEvent.click(await fileButton());
  await screen.findByRole("button", { name: "Filing…" });
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  act(() => fail(new TypeError("Failed to fetch")));
  expect(await screen.findByText("Not filed yet")).toBeInTheDocument();
  expect(await within(await open()).findByRole("button", { name: "Send again" })).toBeEnabled();
});

it("keeps the words when Ntasks refuses, and sends them under a new key", async () => {
  const desk = openDesk({ path: `/assets/${TRAIL}`, creates: [() => Response.json({ error: "invalid_task", detail: "Ntasks refused the title." }, { status: 400 })] });
  const dialog = await describeWork("Checkout conversion fell");
  fireEvent.click(await fileButton());
  expect(await within(dialog).findByRole("alert")).toHaveTextContent("Ntasks refused the title.");
  fireEvent.click(within(dialog).getByRole("button", { name: "Edit" }));
  expect(within(dialog).getByRole("textbox")).toHaveValue("Checkout conversion fell");
  fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
  fireEvent.click(await fileButton());
  await waitFor(() => expect(desk.sent).toHaveLength(2));
  expect(desk.sent[1]!.key).not.toBe(desk.sent[0]!.key);
});

it.each([
  ["Ntasks is not connected", { service: { connected: false, origin: null, projects: null, required: true } }, "Tasks are not connected, so this cannot be filed yet.", "Open Task projects"],
  ["the product has no task project", { service: { connected: true, origin: "https://ntasks.example.com", projects: [], required: true } }, "Trail Notes has no task project yet.", "Open Task projects"],
  ["Ntasks has no project with its prefix", { service: { connected: true, origin: "https://ntasks.example.com", projects: [{ asset: TRAIL, prefix: "tn", project: null }], required: true } }, "Ntasks has no project with the task prefix saved for Trail Notes, “tn”.", "Open Task projects"],
  ["the open tasks cannot be read", { tasks: () => Response.json({ error: "task_service_unavailable" }, { status: 503 }) }, "Notice could not read the open tasks of Trail tasks", "Try again"],
] as [string, Desk, string, string][])("says so and keeps the words while %s", async (_when, over, reason, action) => {
  const desk = openDesk({ path: `/assets/${TRAIL}`, ...over });
  const dialog = await describeWork("Checkout conversion fell");
  const blocked = await waitFor(() => { const note = dialog.querySelector("[data-add-work-blocked]"); expect(note).toHaveTextContent(reason); return note as HTMLElement; }, { timeout: 4_000 });
  expect(within(blocked).getByRole(action === "Try again" ? "button" : "link", { name: action })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "File investigation" })).toBeNull();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(within(await open()).getByRole("textbox")).toHaveValue("Checkout conversion fell");
  expect(desk.sent).toEqual([]);
});

it("files a customer workspace's work into the project saved for the product, and nowhere else", async () => {
  const desk = openDesk({ role: "owner", path: `/assets/${TRAIL}` });
  await describeWork("Checkout conversion fell");
  fireEvent.click(await fileButton());
  await screen.findByText("Filed tn-new");
  expect(desk.sent).toEqual([{ key: expect.any(String), body: expect.objectContaining({ projectId: TRAIL_PROJECT.projectId }) }]);
  expect(desk.asked.filter((line) => line.startsWith("GET /api/tasks?"))).toEqual(expect.arrayContaining([`GET /api/tasks?project=${TRAIL_PROJECT.projectId}`]));
  fireEvent.click(screen.getByRole("button", { name: "Open task" }));
  expect(desk.where()).toBe("/tasks/tn-new?project=trail");
});

it("refuses a project this person cannot reach", async () => {
  const desk = openDesk({ role: "owner", path: `/assets/${CAMP}` });
  await describeWork("Checkout conversion fell");
  expect(await screen.findByText(/You cannot reach the Ntasks project saved for Camp Log/)).toBeInTheDocument();
  expect(desk.asked.some((line) => line.startsWith("GET /api/tasks?"))).toBe(false);
  expect(desk.sent).toEqual([]);
});

it("shows no control to a view-only member, and no other workspace's words to an owner", async () => {
  openDesk({ role: "viewer" });
  expect(screen.queryByRole("button", { name: "Add work" })).toBeNull();
  act(() => close());
  openDesk({ role: "owner" });
  await describeWork("Checkout conversion fell");
  act(() => close());
  openDesk({ role: "owner", workspace: "44444444-4444-4444-8444-444444444444" });
  expect(within(await open()).getByRole("textbox")).toHaveValue("");
});
