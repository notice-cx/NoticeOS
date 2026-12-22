import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { API_VERSION } from "@notice-cx/ntasks-ui";
import { BrowserRuntimeProvider } from "@/lib/browser-context";
import { createBrowserRuntime } from "@/lib/browser-runtime";
import { createOwnerStorage } from "@/lib/browser-storage";
import { keepApp } from "@/lib/ntasks-sign-in";
import { useNtasksSignIn } from "@/hooks/useNtasksSignIn";
import { SignInToNtasks } from "@/routes/tasks/ntasks-sign-in";
import { TasksRoute } from "@/routes/TasksRoute";

afterEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("uses the verified hosted client and reloads it when registration changes the id", async () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const origin = "https://ntasks.example.com";
  const owner = { mode: "hosted", workspaceId: id, principalId: id, sessionId: id, clientGeneration: 1 };
  const storage = createOwnerStorage({ ...owner, clientGeneration: 0 }, localStorage);
  keepApp(storage, origin, { clientId: "stale-browser-client", held: true });
  storage.write("ntasks-person:" + origin + ":stale-browser-client",
    JSON.stringify({ access: "old-person-token", expiresAt: Number.MAX_SAFE_INTEGER, refresh: null, name: "Old client" }));
  let current = "saved-workspace-client";
  const calls: string[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(String(input));
    calls.push((init?.method ?? "GET") + " " + url.pathname);
    if (url.pathname === "/api/tasks/service") {
      return Response.json({ connected: true, origin, projects: [], app: { clientId: current, workspaceId: id } });
    }
    if (url.pathname === "/api/tasks/service/app") {
      current = "replacement-workspace-client";
      return Response.json({ clientId: current, held: false });
    }
    throw new Error("Unexpected Tower request");
  });
  const runtime = createBrowserRuntime(owner, { origin: window.location.origin, fetch, sendAnswer: async () => {} });
  const assign = vi.fn();
  vi.stubGlobal("location", { ...window.location, assign, origin: window.location.origin });
  vi.stubGlobal("fetch", vi.fn(async input => {
    expect(String(input)).toBe(origin + "/api/version");
    return Response.json({ version: API_VERSION });
  }));
  function App() {
    const state = useNtasksSignIn();
    return <>
      <output>{state.kind === "signed-out" || state.kind === "signed-in" ? state.kind + " " + state.app.clientId : state.kind}</output>
      <SignInToNtasks />
    </>;
  }
  const view = render(<BrowserRuntimeProvider value={{ runtime, workspaceLabel: "Fixture" }}>
    <QueryClientProvider client={runtime.queries}><MemoryRouter><App /></MemoryRouter></QueryClientProvider>
  </BrowserRuntimeProvider>);
  try {
    expect(await screen.findByText("signed-out saved-workspace-client")).toBeVisible();
    expect(view.container.querySelector("[data-ntasks-address-held]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Sign in to Ntasks" }));
    await waitFor(() => expect(assign).toHaveBeenCalledOnce());
    expect(new URL(String(assign.mock.calls[0]![0])).searchParams.get("client_id")).toBe(current);
    expect(await screen.findByText("signed-out replacement-workspace-client")).toBeVisible();
    expect(calls).toEqual(["GET /api/tasks/service", "POST /api/tasks/service/app", "GET /api/tasks/service"]);
  } finally { view.unmount(); runtime.retire(); }
});

const TASK = { id: "tn-one", status: "open", issueType: "task", awaitType: null, labels: [] as string[], ready: true, choice: null };
const HUMAN = { ...TASK, labels: ["human"] };
it.each([
  { shows: "nothing on a task that waits for nobody", page: "/tasks/tn-one", task: TASK, prompt: null },
  { shows: "nothing on a task blocked before a person's turn", page: "/tasks/tn-one", task: { ...HUMAN, ready: false }, prompt: null },
  { shows: "nothing on Home, whose requests open their own page", page: "/tasks", asks: 1, prompt: null },
  { shows: "nothing on an empty list of requests", page: "/tasks/focus", asks: 0, prompt: null },
  { shows: "nothing once signed in", page: "/tasks/tn-one", task: HUMAN, signedIn: true, prompt: null },
  { shows: "nothing to someone who may not change tasks", page: "/tasks/tn-one", task: HUMAN, writable: false, prompt: null },
  { shows: "the sign-in on a task that waits for a person", page: "/tasks/tn-one", task: HUMAN, prompt: /This task is waiting for you/ },
  { shows: "the sign-in on an open approval", page: "/tasks/tn-one", task: { ...TASK, issueType: "gate", awaitType: "human" }, prompt: /This task is waiting for you/ },
  { shows: "the sign-in on a list with requests", page: "/tasks?view=waiting", asks: 2, prompt: /answer these requests/ },
  { shows: "nothing on the empty list of someone who reaches only some projects", page: "/tasks/focus", asks: null, task: TASK, prompt: null },
  { shows: "the sign-in on the list of someone who reaches only some projects", page: "/tasks/focus", asks: null, task: HUMAN, prompt: /answer these requests/ },
])("a hosted Tasks page shows $shows", async ({ page, task, asks = 0, signedIn = false, writable = true, prompt }) => {
  const id = "11111111-1111-4111-8111-111111111111";
  const origin = "https://ntasks.example.com";
  const owner = { mode: "hosted", workspaceId: id, principalId: id, sessionId: id, clientGeneration: 1 };
  if (signedIn) createOwnerStorage({ ...owner, clientGeneration: 0 }, localStorage).write(`ntasks-person:${origin}:client`,
    JSON.stringify({ access: "person-token", expiresAt: Number.MAX_SAFE_INTEGER, refresh: null, name: "Sam" }));
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const read: string[] = [];
  // The Ntasks pages and the prompt read through the same address and authorization.
  vi.stubGlobal("fetch", vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const { pathname } = new URL(String(input), location.origin);
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer noticeos-tasks/${id}/${id}${signedIn ? "/person-token" : ""}`);
    read.push(pathname);
    if (pathname === "/api/tasks/tn-one") return Response.json({ task });
    if (pathname === "/api/tasks/projects") return Response.json({ projects: ["tn", "pw"].map((key) => ({ projectId: `${key}-id`, logicalKey: key, prefix: key, displayName: key })) });
    // A second project that never answers hides no request the first one has.
    if (pathname === "/api/tasks" && task === HUMAN && new URL(String(input), location.origin).searchParams.get("project") === "pw-id") return await new Promise<Response>(() => {});
    if (pathname === "/api/tasks") return Response.json({ tasks: [task], epics: [] });
    if (pathname === "/api/home" && asks !== null) return Response.json({ asks: Array.from({ length: asks }, () => ({})) });
    return Response.json({ error: "not_found" }, { status: 404 });
  }));
  const runtime = createBrowserRuntime(owner, { origin: location.origin, sendAnswer: async () => {},
    fetch: async () => Response.json({ connected: true, writable, origin, projects: [], app: { clientId: "client", workspaceId: id } }) });
  const view = render(<BrowserRuntimeProvider value={{ runtime, workspaceLabel: "Fixture" }}>
    <QueryClientProvider client={runtime.queries}><MemoryRouter initialEntries={[page]}>
      <Routes><Route path="/tasks/*" element={<TasksRoute />} /></Routes>
    </MemoryRouter></QueryClientProvider>
  </BrowserRuntimeProvider>);
  try {
    if (prompt) {
      const section = await screen.findByRole("region", { name: "Sign in to answer" });
      expect(section).toHaveTextContent(prompt);
      expect(section).toContainElement(screen.getByRole("button", { name: "Sign in to Ntasks" }));
    } else {
      await waitFor(() => expect(read.length).toBeGreaterThan(0));
      await waitFor(() => expect(runtime.queries.isFetching()).toBe(0));
      expect(screen.queryByRole("button", { name: "Sign in to Ntasks" })).toBeNull();
    }
  } finally { view.unmount(); runtime.retire(); }
});
