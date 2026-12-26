import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { ActivityTab } from "@/routes/asset-detail/ActivityTab";
import { everyTabPayload } from "./asset-detail-fixture";
import { fireEvent, render, screen } from "./render";

// A product writes its release's note with its own key, so the words can be
// anybody's who holds that key.
it("shows a release's note as plain text, titled by its first line", () => {
  const title = '<img src="x" onerror="alert(1)"> <a href="https://evil.example">Win</a> **titles**';
  const payload = everyTabPayload();
  const item = {
    id: 9001, at: "2026-09-15T12:00:00.000Z", kind: "deploy" as const, ref: "a1b2c3d4e5f6",
    note: `${title}\nRefs: md-w1n.2\nRecorded with the key of meadow.example`,
  };
  const data = { ...payload, annotations: { ...payload.annotations, items: [item], total: 1, unchecked: [{ changeId: 9001, taskId: "md-w1n.2" }] } };
  const { container } = render(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ActivityTab data={data} nowMs={Date.parse("2026-09-16T12:00:00.000Z")} seed={null} onWatch={vi.fn()} onSeedDone={vi.fn()} />
      </QueryClientProvider>
    </MemoryRouter>,
  );
  // Once on the timeline and once in the list of deploys without a check.
  const titles = screen.getAllByText(title);
  expect(titles).toHaveLength(2);
  for (const row of container.querySelectorAll("[aria-expanded='false']")) fireEvent.click(row);
  expect(screen.getByText(/^Refs: md-w1n\.2\s+Recorded with the key of meadow\.example$/)).toBeInTheDocument();
  expect(container.querySelector("img, a[href*='evil']")).toBeNull();
});
