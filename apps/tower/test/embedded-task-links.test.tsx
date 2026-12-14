import { afterEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { BrowserRuntimeProvider } from "@/lib/browser-context";
import { createBrowserRuntime } from "@/lib/browser-runtime";
import { TasksRoute } from "@/routes/TasksRoute";

vi.mock("@notice-cx/ntasks-ui", async importOriginal => {
  const ui = await importOriginal<typeof import("@notice-cx/ntasks-ui")>();
  const { createFixtureTasksApi } = await import("@notice-cx/ntasks-ui/fixture");
  return { ...ui, NtasksApp: (props: React.ComponentProps<typeof ui.NtasksApp>) =>
    <ui.NtasksApp {...props} api={createFixtureTasksApi()} /> };
});

afterEach(() => vi.unstubAllGlobals());
it.each([
  { base: "", page: "/tasks" },
  { base: "/east", page: "/tasks" },
  { base: "/east", page: "/tasks/web-b2r6?project=web" },
])("opens the embedded board or a direct task at $base$page", async ({ base, page }) => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const runtime = createBrowserRuntime({ mode: "demo", workspaceId: crypto.randomUUID(), clientGeneration: 1 },
    { origin: window.location.origin, fetch: vi.fn(), sendAnswer: async () => {} });
  const view = render(<BrowserRuntimeProvider value={{ runtime, workspaceLabel: "Example" }}>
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
