import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { chooseDelegation, narrowDelegation, type ProductDelegation } from "@noticeos/contract/delegation";
import { BrowserRuntimeProvider } from "@/lib/browser-context";
import type { BrowserOwner } from "@/lib/browser-owner";
import { createBrowserRuntime } from "@/lib/browser-runtime";
import { DelegationPanel } from "@/routes/asset-detail/Delegation";
import { everyTabPayload } from "./asset-detail-fixture";

const ID = "11111111-1111-4111-8111-111111111111";
const HOSTED: BrowserOwner = { mode: "hosted", principalId: ID, sessionId: ID, workspaceId: ID, clientGeneration: 1 };
const now = Date.UTC(2026, 9, 1, 12);
const until = now + 30 * 86_400_000;
const asset = { ...everyTabPayload().asset, senseOnly: false };
const nothing: ProductDelegation = { version: 0, saved: null, monitorOnly: false, history: [], mayPublish: false };
const withSaved = (before: ProductDelegation, saved: ReturnType<typeof chooseDelegation>): ProductDelegation => ({ ...before, version: saved.version, saved });
const retire: (() => void)[] = [];

afterEach(() => { for (const stop of retire.splice(0)) stop(); });

function show(delegation: ProductDelegation | null, { owner = HOSTED, workspaceRole, answer, senseOnly = false }: {
  owner?: BrowserOwner; workspaceRole?: "owner" | "operator" | "viewer"; answer?: () => Response; senseOnly?: boolean;
} = {}) {
  const writes: unknown[] = [];
  const runtime = createBrowserRuntime(owner, { origin: window.location.origin, sendAnswer: async () => {},
    fetch: async (url, init) => { writes.push([new URL(String(url), window.location.origin).pathname, JSON.parse(String(init?.body))]); return answer!(); } });
  retire.push(runtime.retire);
  const ui = (value: ProductDelegation | null) => <BrowserRuntimeProvider value={{ runtime, workspaceLabel: "Example", ...(workspaceRole ? { workspaceRole } : {}) }}>
    <QueryClientProvider client={runtime.queries}><DelegationPanel asset={{ ...asset, senseOnly }} delegation={value} nowMs={now} /></QueryClientProvider>
  </BrowserRuntimeProvider>;
  const view = render(ui(delegation));
  return { writes, update: (value: ProductDelegation) => view.rerender(ui(value)) };
}
const row = (kind: string) => document.querySelector<HTMLElement>(`[data-delegation="${kind}"]`)!;

it("lets an owner choose per kind of change and says what the choice allows today", async () => {
  const saved = withSaved(nothing, chooseDelegation(nothing, { kind: "copy", level: "maintain", until }));
  const { writes } = show(nothing, { workspaceRole: "owner", answer: () => Response.json(saved) });
  expect(screen.getByText(/Notice publishes\s+nothing, and the control that would stop an agent is not built/)).toBeTruthy();
  expect(screen.getByText(/sign-in, billing, security headers, database migrations, consent, analytics and tracking, holdouts, and guardrail thresholds/)).toBeTruthy();
  expect(row("copy").textContent).toContain("Nothing chosen yet");
  fireEvent.click(screen.getByRole("button", { name: "Change Copy" }));
  expect(screen.queryByRole("combobox")).toBeNull();
  fireEvent.click(screen.getByRole("radio", { name: /^Maintain/ }));
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "90" } });
  fireEvent.click(screen.getByRole("button", { name: "Save choice" }));
  await waitFor(() => expect(row("copy").textContent).toContain("Maintain chosen until Oct 31, 2026, but it is not available yet."));
  expect(within(row("copy")).getByText("Prepare")).toBeTruthy();
  expect(writes).toEqual([["/api/assets/" + encodeURIComponent(asset.id) + "/delegation",
    { createdAt: asset.createdAt, expect: 0, kind: "copy", level: "maintain", days: 90 }]]);
  expect(row("feature").textContent).toContain("Nothing chosen yet");
});

it("refuses to save over a change made while the form was open", async () => {
  const first = withSaved(nothing, chooseDelegation(nothing, { kind: "copy", level: "prepare", until }));
  const { writes, update } = show(first, { workspaceRole: "owner", answer: () => Response.json({ error: "delegation_changed" }, { status: 409 }) });
  fireEvent.click(screen.getByRole("button", { name: "Change Copy" }));
  update(withSaved(first, narrowDelegation(first, { kinds: "all", at: now, reason: "Checkout failed" })));
  expect(row("copy").textContent).toContain("An incident on Oct 1, 2026 limited this to Observe until an owner chooses again. Recorded: Checkout failed");
  fireEvent.click(screen.getByRole("button", { name: "Save choice" }));
  expect((await screen.findByRole("alert")).textContent).toContain("This changed while you were editing");
  expect(writes[0]).toMatchObject([expect.any(String), { expect: 1 }]);
  expect(row("copy").textContent).toContain("limited this to Observe");
});

it.each(["operator", "viewer", undefined] as const)("shows the choices to a person who is not an owner (%s) without a way to change them", workspaceRole => {
  const saved = withSaved(nothing, chooseDelegation(nothing, { kind: "copy", level: "prepare", until }));
  show(saved, workspaceRole ? { workspaceRole } : { owner: { mode: "demo", workspaceId: ID, clientGeneration: 1 } });
  expect(row("copy").textContent).toContain("Prepare chosen until Oct 31, 2026");
  expect(screen.getByText("Only an owner can change this.")).toBeTruthy();
  expect(within(row("copy")).queryByRole("button")).toBeNull();
});

it("says why a saved choice does not apply", () => {
  const ended = withSaved(nothing, chooseDelegation(nothing, { kind: "copy", level: "prepare", until: now }));
  const { update } = show(ended, { workspaceRole: "owner" });
  expect(row("copy").textContent).toContain("Prepare chosen, ended Oct 1, 2026. Limited to Observe until an owner chooses again.");
  update({ ...ended, version: 7, saved: null });
  expect(screen.getByRole("status").textContent).toContain("couldn’t be read, so Notice only observes");
  show(withSaved(nothing, chooseDelegation(nothing, { kind: "infra", level: "prepare", until })), { senseOnly: true });
  expect(screen.getByText("Prepare chosen. Limited to Observe while this product is set to Monitor only.")).toBeTruthy();
});

it("is absent where no owner signs in and for a product nothing can be delegated for", () => {
  show(nothing, { owner: { mode: "standalone", clientGeneration: 0 } });
  show(null, { workspaceRole: "owner" });
  expect(screen.queryByText("How far Notice may go")).toBeNull();
});
