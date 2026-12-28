// The File task form on a customer server, answered by the server's own rule
// for which requests reach the task route (scripts/hosted-task-request.mts).
import { afterEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { FileTaskButton } from "@/components/TaskComposer";
import { BrowserRuntimeProvider } from "@/lib/browser-context";
import { createBrowserRuntime } from "@/lib/browser-runtime";
import { hostedTaskProof, hostedTaskRequest } from "../../../scripts/hosted-task-request.mjs";
import { WORKSPACE_SELECTION_HEADER, WORKSPACE_SESSION_HEADER } from "../../../scripts/browser-request-policy.mjs";

const WORKSPACE = "33333333-3333-4333-8333-333333333333";
const SESSION = "22222222-2222-4222-8222-222222222222";
const TRAIL = "55555555-5555-4555-8555-555555555555";
// A project as Ntasks lists it. Its key may hold a dot.
const PROJECT = { projectId: TRAIL, logicalKey: "trail.example", displayName: "Trail Notes", prefix: "tn",
  deploys: false, disabled: false, websiteUrl: null, icon: null, darkIcon: null };

const LOST = "Ntasks did not answer. The change may have been saved.";

/** The page of a person with `role`, over a server whose Ntasks key can write when `keyWrites`. */
function openPage(role: "owner" | "viewer", { keyWrites = true, live = true, losesFirstAnswer = false } = {}) {
  const filed: { key: string | null; body: unknown }[] = [];
  const answer = async (request: Request) => {
    const { pathname } = new URL(request.url);
    const selected = hostedTaskRequest(request);
    if (!selected) return Response.json({ error: "workspace_entry_unavailable" }, { status: 403 });
    const proof = hostedTaskProof(request, selected);
    expect([proof.headers.get(WORKSPACE_SELECTION_HEADER), proof.headers.get(WORKSPACE_SESSION_HEADER)]).toEqual([WORKSPACE, SESSION]);
    if (pathname === "/api/tasks/capabilities") {
      return live ? Response.json({ live: true, writable: role === "owner" && keyWrites, projectSelection: true, operations: ["create"] })
        : Response.json({ error: "task_service_unavailable" }, { status: 503 });
    }
    if (pathname === "/api/tasks/service") return Response.json({ connected: true, origin: "https://ntasks.example.com", projects: [], required: true });
    if (pathname === "/api/tasks/projects") return Response.json({ projects: [PROJECT] });
    if (pathname === "/api/tasks" && request.method === "POST") {
      filed.push({ key: request.headers.get("idempotency-key"), body: await request.json() });
      if (losesFirstAnswer && filed.length === 1) return Response.json({ error: "task_service_unavailable", detail: LOST }, { status: 503 });
      return Response.json({ id: "tn-1a2b3c", project: PROJECT.logicalKey });
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  };
  const runtime = createBrowserRuntime({ mode: "hosted", principalId: "11111111-1111-4111-8111-111111111111", sessionId: SESSION,
    workspaceId: WORKSPACE, clientGeneration: 1 }, { origin: location.origin, sendAnswer: async () => {},
    fetch: vi.fn<typeof fetch>((input, init) => answer(new Request(input, { ...init, mode: "cors" }))) });
  const view = render(<BrowserRuntimeProvider value={{ runtime, workspaceLabel: "Trail workspace", workspaceRole: role }}>
    <QueryClientProvider client={runtime.queries}><MemoryRouter><FileTaskButton /></MemoryRouter></QueryClientProvider>
  </BrowserRuntimeProvider>);
  close = () => { view.unmount(); runtime.retire(); };
  return { filed, button: screen.getByRole("button", { name: "File task" }) };
}
let close = () => {};
afterEach(() => close());

it("lists the workspace's projects, files into the chosen one and sends a lost filing again as the same one", async () => {
  const page = openPage("owner", { losesFirstAnswer: true });
  await waitFor(() => expect(page.button).toBeEnabled());
  fireEvent.click(page.button);
  await screen.findByRole("option", { name: "Trail Notes (tn-)" });
  fireEvent.change(screen.getByLabelText("Project"), { target: { value: PROJECT.logicalKey } });
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Refresh the trail guides" } });
  const submit = screen.getByRole("dialog").querySelector("[data-composer-submit]")!;
  fireEvent.click(submit);
  await screen.findByText(LOST);
  expect(page.filed).toEqual([{ key: expect.any(String), body: { projectId: TRAIL, title: "Refresh the trail guides", type: "task", priority: 2 } }]);
  fireEvent.click(submit);
  await waitFor(() => expect(page.filed).toHaveLength(2));
  expect(page.filed[1]).toEqual(page.filed[0]);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it.each([
  ["a viewer", "viewer", {}, "A workspace owner or operator can file tasks."],
  ["an owner whose saved key only reads", "owner", { keyWrites: false }, "The saved Ntasks key can only read. Save one that can write in Settings → Task projects."],
  ["an owner while Ntasks does not answer", "owner", { live: false }, "Check the Ntasks connection in Settings → Task projects."],
] as const)("keeps the form closed for %s and says why", async (_who, role, server, reason) => {
  const page = openPage(role, server);
  await waitFor(() => expect(page.button).toHaveAttribute("title", reason));
  expect(page.button).toBeDisabled();
  fireEvent.click(page.button);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(page.filed).toEqual([]);
});
