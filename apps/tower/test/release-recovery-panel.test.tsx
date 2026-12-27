import { releaseRecovery, type RecoveryCase } from "@noticeos/contract/release-recovery";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it } from "vitest";
import type { ReleaseRecoveryView } from "@shared/release-recovery";
import { BrowserRuntimeProvider } from "@/lib/browser-context";
import { createBrowserRuntime } from "@/lib/browser-runtime";
import { RecoveryNotice, ReleaseRecovery } from "@/routes/asset-detail/ReleaseRecovery";
import { everyTabPayload } from "./asset-detail-fixture";

const now = Date.parse("2026-07-05T12:00:00Z");
const previous = { id: 4, version: "1111111", title: null, at: "2026-07-01T00:00:00.000Z" };
const release = { id: 7, version: "2222222", title: "Save first", at: "2026-07-04T00:00:00.000Z" };
const failed = { type: "check", releaseWorks: false, previousWorks: true, ownerOnly: false, named: { release: null, previous: null }, by: "one" } as const;
const item: RecoveryCase = { release, previous, action: "Open Directions", kind: "template", events: [{ ...failed, at: now - 2000 }, { ...failed, at: now - 1000 }] };
const asked: ReleaseRecoveryView = {
  version: 2, latest: release, previous, suspension: { known: true, kinds: [] }, mayPublish: false,
  items: [{ release, previous, action: item.action, kind: item.kind, check: null,
    status: releaseRecovery(item, { newest: release, newestChecked: true, declined: false }) }],
};

let close = () => {};
afterEach(() => close());

function show(role: "owner" | "operator" | "viewer", recovery: ReleaseRecoveryView) {
  const data = { ...everyTabPayload(), releaseRecovery: recovery }, id = crypto.randomUUID(), writes: unknown[] = [];
  const runtime = createBrowserRuntime({ mode: "hosted", workspaceId: id, principalId: id, sessionId: crypto.randomUUID(), clientGeneration: 1 }, {
    origin: window.location.origin, sendAnswer: async () => {},
    fetch: async (_url, init) => { writes.push(JSON.parse(String(init?.body))); return Response.json({ error: "recovery_changed" }, { status: 409 }); },
  });
  const view = render(<BrowserRuntimeProvider value={{ runtime, workspaceLabel: "Example", workspaceRole: role }}>
    <MemoryRouter><RecoveryNotice data={data} /><ReleaseRecovery data={data} nowMs={now} /></MemoryRouter>
  </BrowserRuntimeProvider>);
  close = () => { view.unmount(); runtime.retire(); };
  return { data, writes };
}

it("lets only an owner answer, and says so when the answer was not saved", async () => {
  const { data, writes } = show("owner", asked);
  fireEvent.click(screen.getByRole("button", { name: "Allow this undo" }));
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Couldn’t save."));
  expect(writes).toEqual([{ createdAt: data.asset.createdAt, expect: 2, release: 7, step: { type: "answer", allow: true } }]);
  expect(screen.getByText("Nobody yet")).toBeTruthy();
});

it("shows the request without an answer to anyone else", () => {
  for (const role of ["operator", "viewer"] as const) {
    show(role, asked);
    expect(screen.getByText("Decide whether to restore 1111111.")).toBeTruthy();
    expect(screen.getByText("A workspace owner has to answer.")).toBeTruthy();
    expect(screen.queryAllByRole("button")).toEqual([]);
    close();
  }
});

it("says every change is held when the record cannot be read", () => {
  show("owner", { ...asked, items: [], suspension: { known: false } });
  expect(screen.getAllByText(/Hold every change to this product until it can/)).toHaveLength(2);
  expect(screen.queryAllByRole("button")).toEqual([]);
});
