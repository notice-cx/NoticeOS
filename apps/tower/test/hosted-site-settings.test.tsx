// A customer workspace's site Settings tab keeps the standalone Data collection
// card, and offers a report token only to a site that sends its own report.

import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { AssetDetailPayload } from "@shared/asset-detail";
import { assetDetailKey } from "@/hooks/useAssetDetail";
import { BrowserRuntimeProvider } from "@/lib/browser-context";
import { createBrowserRuntime } from "@/lib/browser-runtime";
import { AssetDetailRoute } from "@/routes/AssetDetailRoute";
import { everyTabPayload, viewOf } from "./asset-detail-fixture";
import { loadAssetTabs } from "./lazy-code";

const runtimes: ReturnType<typeof createBrowserRuntime>[] = [];
beforeAll(loadAssetTabs);
afterEach(() => { for (const runtime of runtimes.splice(0)) runtime.retire(); });

function settingsOf(data: AssetDetailPayload, role: "operator" | "viewer" = "operator") {
  const id = crypto.randomUUID();
  const runtime = createBrowserRuntime({ mode: "hosted", workspaceId: id, principalId: id,
    sessionId: crypto.randomUUID(), clientGeneration: 1 }, {
    origin: window.location.origin, sendAnswer: async () => {},
    fetch: vi.fn(async () => Response.json({ issued: false, mayIssue: role === "operator", mayRevoke: role === "operator" })),
  });
  runtime.queries.setDefaultOptions({ queries: { retry: false } });
  runtime.queries.setQueryData(assetDetailKey(data.asset.id, "settings"), viewOf(data, "settings"));
  runtimes.push(runtime);
  render(<BrowserRuntimeProvider value={{ runtime, workspaceLabel: "East", workspaceRole: role }}>
    <QueryClientProvider client={runtime.queries}>
      <MemoryRouter initialEntries={[`/assets/${data.asset.id}/settings`]}>
        <Routes><Route path="/assets/:id/:tab?" element={<AssetDetailRoute />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>
  </BrowserRuntimeProvider>);
}

const card = (title: string) => screen.getByRole("heading", { name: title }).closest("section") as HTMLElement;

it("shows a sending site its report token beside the Data collection card", async () => {
  settingsOf(everyTabPayload());
  await screen.findByRole("heading", { name: "Data collection" });
  expect(within(card("Data collection")).getByText("Report delivery")).toBeInTheDocument();
  expect(await within(card("Daily reports")).findByRole("button", { name: "Create token" })).toBeInTheDocument();
});

it("lets an operator change a fetched site's address and pause its nightly fetch, with no token to issue", async () => {
  const data = everyTabPayload();
  data.wiring = { ...data.wiring, mode: "pull", push: null, pull: {
    index: 0, url: "https://meadow.example/metrics", enabled: true, format: "prometheus", metricMap: null,
    auth: "Product token", authOwner: "workers/ingest",
  } };
  settingsOf(data);
  const collection = await screen.findByRole("heading", { name: "Data collection" }).then(() => card("Data collection"));
  const address = within(collection).getByLabelText("Metrics endpoint");
  expect(address).toHaveValue("https://meadow.example/metrics");
  expect(address).toBeEnabled();
  expect(within(collection).getByText("Nightly fetch")).toBeInTheDocument();
  expect(screen.queryByRole("heading", { name: "Daily reports" })).toBeNull();
});
