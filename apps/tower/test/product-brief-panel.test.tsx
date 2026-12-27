import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssetDetailFor } from "@shared/asset-detail-views";
import type { Belief, ProductBriefView, SavedBrief } from "@shared/product-brief";
import { BrowserRuntimeProvider } from "@/lib/browser-context";
import { createBrowserRuntime } from "@/lib/browser-runtime";
import type { FindingDecisions } from "@/components/ExecutiveFindingsList";
import { ProductBrief } from "@/routes/asset-detail/ProductBrief";
import { everyTabPayload, viewOf } from "./asset-detail-fixture";

const PATH = "/api/assets/example.com/brief";
const ID = "11111111-1111-4111-8111-111111111111";
const CREATED = "2026-01-05T00:00:00.000Z";
const NOW = "2026-07-06T12:00:00.000Z";

const belief = (over: Partial<Belief> & Pick<Belief, "key" | "section" | "kind" | "statement">): Belief => ({
  sources: [{ id: "stripe/revenue", label: "Stripe", from: "2026-06-08", at: "2026-07-05", scope: "Whole product", detail: "USD 120.00 reported" }],
  since: "2026-07-01T08:00:00.000Z", recheck: [], contradictedBy: [], ...over,
});
const stated = belief({ key: "business.founder", section: "business", kind: "instruction", statement: "Readers pay nothing; ads pay for it.", by: "Casey Lee",
  models: ["ads"], contradictedBy: ["business.revenue.subs"],
  sources: [{ id: "founder/business", label: "Casey’s instruction", at: "2026-07-01T08:00:00.000Z", scope: "Whole product", detail: "Stated in this brief" }] });
const earned = belief({ key: "business.revenue.subs", section: "business", kind: "observation", statement: "It earns subscription and sales revenue.",
  contradictedBy: ["business.founder"] });
const likely = belief({ key: "customers.purpose", section: "customers", kind: "inference", statement: "Customers likely come to: book a table.",
  recheck: [{ code: "release", label: "Version 4", at: "2026-07-05T09:00:00.000Z" }] });

function view(over: Partial<ProductBriefView> = {}): ProductBriefView {
  const first = { version: 1, savedAt: "2026-07-01T08:00:00.000Z", cause: "person" as const, by: "Casey Lee", changes: [] };
  return { version: 1, saved: first, versions: [first],
    changes: [{ key: "customers.purpose", section: "customers", change: "recheck", statement: likely.statement }],
    current: { asOf: NOW, beliefs: [likely, stated, earned], conflicts: [["business.founder", "business.revenue.subs"]],
      unknown: [{ section: "tests", answer: "Open an outcome check when a change ships." }] }, ...over };
}

type Role = "owner" | "operator" | "viewer";
type Answer = { status?: number; body: unknown };

function open(answers: (url: URL, init?: RequestInit) => Answer, { role = "owner", dismissed = [] as string[], showAllFindings = vi.fn() } = {}) {
  const requests: { url: URL; method: string; body: unknown }[] = [];
  const runtime = createBrowserRuntime<(keepalive: boolean) => Promise<void>>(
    { mode: "hosted", principalId: ID, sessionId: ID, workspaceId: ID, clientGeneration: 1 }, {
      origin: location.origin, storage: null, sendAnswer: (_api, send, keepalive) => send(keepalive),
      async fetch(input, init) {
        const url = new URL(String(input), location.origin);
        requests.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
        const { status = 200, body } = answers(url, init);
        return Response.json(body, { status });
      },
    });
  const base = viewOf(everyTabPayload(), "overview") as AssetDetailFor<"overview">;
  const finding = (key: string, title: string, sources: string[]) => ({ key, title, sources });
  const data = { ...base, asset: { ...base.asset, id: "example.com", createdAt: CREATED, isOs: false, status: "live" },
    executive: { items: [finding("price", "Raise the yearly price", ["stripe/revenue"]), finding("speed", "Shorten the menu page", ["ga4/pages"])] },
  } as unknown as AssetDetailFor<"overview">;
  const decisions = { current: [], decisionOf: (key: string) => dismissed.includes(key) ? "dismissed" : null } as unknown as FindingDecisions;
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const shown = render(<MemoryRouter><QueryClientProvider client={queries}>
    <BrowserRuntimeProvider value={{ runtime, workspaceLabel: "Example", workspaceRole: role as Role }}>
      <ProductBrief data={data} decisions={decisions} showAllFindings={showAllFindings} />
    </BrowserRuntimeProvider>
  </QueryClientProvider></MemoryRouter>);
  return { ...shown, requests, showAllFindings };
}

const row = (key: string) => document.querySelector<HTMLElement>(`[data-belief="${key}"]`)!;
const loaded = () => screen.findByText("Not known yet.");

afterEach(cleanup);

describe("reading the brief", () => {
  it("names who said what, why a conclusion is in doubt and what is not known, and saves nothing", async () => {
    const { requests } = open(() => ({ body: view() }));
    await loaded();
    expect(within(row("business.founder")).getByText("Founder instruction")).toBeVisible();
    expect(within(row("business.founder")).getByText("Casey Lee")).toBeVisible();
    expect(within(row("business.revenue.subs")).getByText("Observation")).toBeVisible();
    expect(within(row("customers.purpose")).getByText("Inference")).toBeVisible();
    expect(row("customers.purpose")).toHaveTextContent("Needs another look. Version 4 shipped on Jul 5, 2026, after this evidence.");
    expect(row("business.founder")).toHaveTextContent("Contradicted by: It earns subscription and sales revenue.");
    expect(document.querySelector('[data-brief-section="tests"]')).toHaveTextContent("Not known yet. Open an outcome check when a change ships.");
    expect(requests.map(({ method, url }) => method + url.pathname)).toEqual(["GET" + PATH]);
  });

  it("shows both sides of a disagreement with the recommendations that rest on it, and leaves out a dismissed one", async () => {
    open(() => ({ body: view() }));
    await loaded();
    const conflict = screen.getByRole("region", { name: "Conflicting evidence" });
    expect(conflict).toHaveTextContent("Readers pay nothing; ads pay for it.");
    expect(conflict).toHaveTextContent("USD 120.00 reported");
    expect(within(conflict).getByRole("link", { name: "Raise the yearly price" })).toHaveAttribute("href", expect.stringMatching(/example\.com\/?.*#insights$/u));
    expect(within(conflict).queryByText("Shorten the menu page")).toBeNull();
    cleanup();
    open(() => ({ body: view() }), { dismissed: ["price"] });
    await loaded();
    expect(screen.getByRole("region", { name: "Conflicting evidence" })).toHaveTextContent("No listed recommendation uses this evidence.");
  });

  it("opens the full list when the recommendation is not one of those shown", async () => {
    const { showAllFindings } = open(() => ({ body: view() }));
    await loaded();
    const target = document.createElement("article");
    target.dataset.finding = "price";
    target.innerHTML = "<button>Raise it</button>";
    showAllFindings.mockImplementation(() => document.body.append(target));
    fireEvent.click(within(screen.getByRole("region", { name: "Conflicting evidence" })).getByRole("link"));
    expect(showAllFindings).toHaveBeenCalledOnce();
    expect(target.querySelector("button")).toHaveFocus();
    target.remove();
  });

  it("reads an earlier version only when it is opened, as it was saved", async () => {
    const old: SavedBrief = { ...view().versions[0]!, brief: { asOf: "2026-07-01T08:00:00.000Z", conflicts: [], unknown: [],
      beliefs: [{ ...likely, recheck: [], statement: "Customers likely come to: read the menu." }] } };
    const { requests } = open(url => ({ body: url.search ? old : view() }));
    await loaded();
    expect(requests).toHaveLength(1);
    fireEvent.click(screen.getByText(/^Saved versions/u));
    fireEvent.click(screen.getByText(/^Version 1$/u));
    expect(await screen.findByText("Customers likely come to: read the menu.")).toBeInTheDocument();
    expect(requests.at(-1)!.url.search).toBe("?version=1");
  });

  it("offers a viewer no change", async () => {
    open(() => ({ body: view() }), { role: "viewer" });
    await loaded();
    expect(screen.queryByRole("button", { name: /Save|State|Edit|Withdraw|Remove/u })).toBeNull();
  });

  it("says a failed read failed, and reads again when asked", async () => {
    let fails = true;
    open(() => fails ? { status: 500, body: { error: "brief_unavailable" } } : { body: view() });
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t read the product brief.");
    fails = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await loaded();
  });
});

describe("changing the brief", () => {
  it("states an instruction with the chosen business model", async () => {
    const { requests } = open((_, init) => ({ body: view({ version: init?.method === "POST" ? 2 : 1 }) }));
    await loaded();
    fireEvent.click(screen.getByRole("button", { name: "State an instruction" }));
    fireEvent.change(screen.getByLabelText("About"), { target: { value: "business" } });
    expect(screen.getByLabelText("What is true, in your words")).toHaveValue(stated.statement);
    expect(screen.getByLabelText("Ads")).toBeChecked();
    fireEvent.click(screen.getByLabelText("Subscriptions and sales"));
    fireEvent.change(screen.getByLabelText("What is true, in your words"), { target: { value: " Ads and a paid plan. " } });
    fireEvent.click(screen.getByRole("button", { name: "Save instruction" }));
    await waitFor(() => expect(screen.queryByRole("form")).toBeNull());
    expect(requests.at(-1)!.body).toEqual({ createdAt: CREATED, expect: 1, statement: { section: "business", text: "Ads and a paid plan.", models: ["ads", "subs"] } });
  });

  it("keeps the words when somebody else saved first, and answers the newest version next", async () => {
    let version = 1;
    const { requests } = open((_, init) => {
      if (init?.method !== "POST") return { body: view({ version }) };
      if (JSON.parse(String(init.body)).expect === version && version > 1) return { body: view({ version: version + 1 }) };
      version = 2;
      return { status: 409, body: { error: "brief_changed" } };
    });
    await loaded();
    fireEvent.click(screen.getByRole("button", { name: "State an instruction" }));
    fireEvent.change(screen.getByLabelText("What is true, in your words"), { target: { value: "Families." } });
    fireEvent.click(screen.getByRole("button", { name: "Save instruction" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Someone else saved this brief first.");
    expect(screen.getByLabelText("What is true, in your words")).toHaveValue("Families.");
    fireEvent.click(screen.getByRole("button", { name: "Save instruction" }));
    await waitFor(() => expect(screen.queryByRole("form")).toBeNull());
    expect(requests.filter(({ method }) => method === "POST").map(({ body }) => (body as { expect: number }).expect)).toEqual([1, 2]);
  });

  it("withdraws an instruction, and removes only a conclusion whose source is gone", async () => {
    const gone = { ...likely, carried: true as const, recheck: [{ code: "missing" as const, label: "Saved journey" }] };
    const base = view();
    const { requests } = open(() => ({ body: { ...base, current: { ...base.current, beliefs: [gone, stated, earned] } } }));
    await loaded();
    for (const key of [gone.key, stated.key, earned.key]) fireEvent.click(row(key).querySelector("summary")!);
    expect(within(row(earned.key)).queryByRole("button")).toBeNull();
    fireEvent.click(within(row(gone.key)).getByRole("button", { name: "Remove from the brief" }));
    await waitFor(() => expect(requests.at(-1)!.body).toEqual({ createdAt: CREATED, expect: 1, remove: gone.key }));
    await waitFor(() => expect(within(row(stated.key)).getByRole("button", { name: "Withdraw" })).toBeEnabled());
    fireEvent.click(within(row(stated.key)).getByRole("button", { name: "Withdraw" }));
    await waitFor(() => expect(requests.at(-1)!.body).toEqual({ createdAt: CREATED, expect: 1, withdraw: "business" }));
  });
});
