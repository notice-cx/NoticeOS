import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { selectPortfolioWork, type PortfolioPlanEntry } from "@noticeos/contract/portfolio-selection";
import type { AssetDetailFor } from "@shared/asset-detail-views";
import { NO_READS, sourceReadings } from "@shared/connection-status";
import type { AssetCard } from "@shared/wall";
import { productGoalKey } from "@/lib/product-start";
import { correctionKey } from "@/lib/product-understanding";
import { findSources } from "@/lib/source-matches";
import { PortfolioNext } from "@/routes/assets/PortfolioNext";
import { portfolioProduct } from "@/routes/assets/portfolio-next";
import { wallFixturePayload } from "../e2e/wall-fixture";
import { everyTabPayload, viewOf } from "./asset-detail-fixture";
import { cleanup, fireEvent, render, screen, within } from "./render";
import { CARD, item, payload, project } from "./tasks-next-fixtures";

const now = Date.parse("2026-07-05T12:00:00Z");
const goal = "Increase impressions";

/** One healthy product whose newest finding matches its goal. */
function detail(id: string, edit: (data: ReturnType<typeof everyTabPayload>) => void = () => {}): AssetDetailFor<"overview"> {
  const data = everyTabPayload();
  data.asset = { ...data.asset, id, displayName: id };
  data.flags.open = [];
  const finding = data.executive!.items[0]!;
  data.executive!.asset = id;
  data.recommendationEvidence = { available: true, truncated: false, reports: finding.sources.map(source => ({
    source, status: "success", reportDate: finding.windowEnd, collectedAt: "2026-07-05T11:00:00.000Z" })) };
  edit(data);
  return viewOf(data, "overview") as AssetDetailFor<"overview">;
}

const board = (projects: Parameters<typeof payload>[0]) =>
  ({ ...payload(projects), generatedAt: "2026-07-05T12:00:00.000Z", capturedAt: "2026-07-05T11:59:00.000Z" });
const ready = (asset: string, ...rows: Parameters<typeof item>[0][]) => project({ asset, ready: rows.map(row => item(row)) });

const alert = () => everyTabPayload().flags.open[0]!;
const card = (id: string, over: Partial<AssetCard> = {}) => ({ id, displayName: id, senseOnly: false, ...over });
const read = (id: string, over: Partial<Parameters<typeof portfolioProduct>[0]> = {}) =>
  portfolioProduct({ card: card(id), detail: detail(id), goal, work: board([ready(id)]), revenueUsd: null, customer: false, ...over });
const choose = (...products: ReturnType<typeof read>[]) => selectPortfolioWork({ products, operatorRateUsdPerMin: 2, nowMs: now });

it("puts a failing journey before the same product's experiment and names what it delays", () => {
  const result = choose(
    read("shop.example", { detail: detail("shop.example", data => { data.flags.open = [alert()]; }) }),
    read("blog.example", { work: board([ready("blog.example", { id: "bl-1", title: "Test a new title", issueType: "feature", card: { ...CARD, at: null, note: null } as never })]) }),
  );
  expect(result.next).toMatchObject({ productId: "shop.example", urgency: "incident", mayPublish: false });
  expect(result.waiting.map(({ productId, why }) => [productId, why])).toEqual(expect.arrayContaining([
    ["shop.example", "A customer problem on shop.example comes first."],
    ["blog.example", "A customer problem on shop.example comes first."],
  ]));
});

it("leaves out the findings and tasks of a source marked as not this product", () => {
  const id = "shop.example", data = detail(id);
  const work = board([ready(id, { id: "x-1", title: "Shorten the form" })]);
  const from = data.executive!.items[0]!.sources[0]!.split("/")[0]!;
  const product = (...rejected: string[]) => read(id, { detail: data, work, decisions:
    findSources(data, sourceReadings(id, data.integrations.sources, NO_READS, now), [])
      .filter(row => rejected.includes(row.source)).map(({ source, ref }) => ({ source, ref, match: false, at: now })) });
  expect(product().suggestions).toHaveLength(1);
  expect(product(from).suggestions).toEqual([]);
  expect(product(from).tasks).toHaveLength(1);
  expect(product("tasks").tasks).toEqual([]);
  expect(choose(product(from, "tasks")).next).toBeNull();
});

it("counts a planned change as measured only once it has shipped", () => {
  const measuring = (waiting: boolean) => read("shop.example", { detail: detail("shop.example", data => {
    data.watches.open = [{ ...everyTabPayload().watches.open[0]!, nextCheckDate: waiting ? null : "2026-07-20", ...(waiting && { waiting }) }];
  }) }).measuring;
  expect(measuring(true)).toBeNull();
  expect(measuring(false)).toEqual({ next: "2026-07-20" });
});

it("keeps a failed check in the running when no alert was raised for it", () => {
  const metric = (name: string) => ({ name, last24h: 3, avg7d: 0, total: null, series: [] }) as never;
  const failing = (name: string) => read("shop.example", { detail: detail("shop.example", data => { data.metrics.push(metric(name)); }) });
  expect(choose(failing("tests_failed")).next).toMatchObject({ urgency: "risk", evidence: "The latest daily report counted 3 tests failed." });
  expect(choose(failing("complaints")).next).toMatchObject({ urgency: "risk", evidence: "The latest daily report counted 3 negative responses." });
  expect(choose(failing("exports")).next).toMatchObject({ urgency: "improvement" });
});

it("offers only work nobody has taken, answered for or parked", () => {
  const rows = [
    { id: "x-1", title: "Free" }, { id: "x-2", title: "Taken", assignee: "agent" }, { id: "x-3", title: "Group", issueType: "epic" },
    { id: "x-4", title: "Asked" }, { id: "x-5", title: "Broken form", issueType: "bug" }, { id: "x-6", title: "Renew", issueType: "chore" },
  ];
  const product = read("shop.example", { work: board([{ ...ready("shop.example", ...rows),
    waiting: [item({ id: "x-4" })],
    deferred: [item({ id: "x-7", deferUntil: "2026-08-02T00:00:00Z" }), item({ id: "x-8", deferUntil: "2026-07-20T00:00:00Z" })],
    inProgress: [item({ id: "x-9", updatedAt: "2026-07-04T00:00:00Z" }), item({ id: "x-10", updatedAt: "2026-06-01T00:00:00Z" })],
    recentlyClosed: [item({ id: "x-11", closedAt: "2026-07-01T00:00:00Z", resolution: "done" }), item({ id: "x-12", closedAt: "2026-07-01T00:00:00Z", resolution: "wont-do" })],
  }]) });
  expect(product.tasks?.map(({ taskId, kind }) => [taskId, kind])).toEqual([["x-1", "improvement"], ["x-5", "repair"], ["x-6", "upkeep"]]);
  expect(product.underway.map(({ taskId }) => taskId)).toEqual(["x-9"]);
  expect(product.setAside.map(({ taskId }) => taskId)).toEqual(["x-12"]);
  expect(product.parkedUntil).toBe("2026-07-20T00:00:00Z");
});

it("keeps tasks of a kind held by the product's recovery record out", () => {
  const work = board([ready("shop.example", { id: "x-1", title: "Reword the banner", changeClass: "copy" })]);
  const pick = (suspension: unknown) => choose(read("shop.example", { work,
    detail: detail("shop.example", data => { data.executive = null; Object.assign(data, { releaseRecovery: { suspension } }); }) }));
  const suspended = (kind: string) => ({ known: true, kinds: [{ kind, releaseId: 7, since: now, reason: "failed" }] });
  expect(pick(suspended("copy"))).toMatchObject({ next: null, waiting: [{ state: "held", taskId: "x-1", why: expect.stringContaining("on hold") }] });
  expect(pick({ known: false }).next).toBeNull();
  expect(pick(suspended("template")).next).toMatchObject({ taskId: "x-1" });
});

it("keeps the task of a dismissed finding out, and a closed duplicate says nothing against the original", () => {
  const work = board([{ ...ready("shop.example", { id: "x-2", title: "Shorten the form" }),
    recentlyClosed: [item({ id: "x-3", title: "Shorten the form", closedAt: "2026-07-01T00:00:00Z", resolution: "duplicate" })] }]);
  const shop = (status: "dismissed" | null) => read("shop.example", { work, detail: detail("shop.example", data => {
    const { key } = data.executive!.items[0]!;
    data.handoffTasks = [{ kind: "finding", key, taskId: "x-2", status: "open", closedAt: null }];
    if (status) data.decisions.push({ kind: "finding", key, status, updatedAt: data.generatedAt, decidedAt: data.generatedAt });
  }) });
  expect(choose(shop(null)).next).toMatchObject({ taskId: "x-2" });
  expect(choose(shop("dismissed"))).toMatchObject({ next: null, waiting: [{ taskId: "x-2", why: "This idea was set aside before." }] });
});

it("says a task list is missing when it failed or was never read, not that it is empty", () => {
  const id = "shop.example";
  for (const work of [undefined, board([]), board([{ ...ready(id), ok: false }]), { ...board([ready(id)]), capturedAt: null }]) {
    expect(read(id, { work }).tasks).toBeNull();
  }
  expect(read(id).tasks).toEqual([]);
});

const originalFetch = globalThis.fetch;
beforeEach(() => localStorage.clear());
afterEach(() => { globalThis.fetch = originalFetch; vi.restoreAllMocks(); });

/** The section over a portfolio whose every read is answered here. */
function open(details: Record<string, AssetDetailFor<"overview"> | null>, work: ReturnType<typeof board> | null = board([]), plan?: PortfolioPlanEntry[], status = "live") {
  const requests: { method: string; url: string }[] = [];
  globalThis.fetch = vi.fn(async (request: RequestInfo | URL, init?: RequestInit) => {
    const url = String(request instanceof Request ? request.url : request);
    requests.push({ method: init?.method ?? "GET", url });
    const id = /\/api\/assets\/([^?/]+)/.exec(url)?.[1];
    const body = id ? details[id] : url.includes("/api/work") ? work : null;
    return body ? new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }) : new Response("{}", { status: 500 });
  }) as typeof fetch;
  const wall = wallFixturePayload("one");
  wall.assets = Object.keys(details).map(id => ({ ...wall.assets[0]!, id, displayName: id, senseOnly: false, status }));
  for (const each of Object.values(details)) if (each) localStorage.setItem(`noticeos:${productGoalKey(each.asset)}`, goal);
  const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 1 } } });
  render(<QueryClientProvider client={client}><MemoryRouter><PortfolioNext wall={wall} nowMs={now} plan={plan} /></MemoryRouter></QueryClientProvider>);
  return requests;
}
const section = () => screen.findByRole("button", { name: /waiting/ }).then(() => screen.getByRole("region", { name: "What to work on next" }));

it("shows the job, why it is first, what waits and when each is looked at again", async () => {
  const day = "2026-07-20";
  const requests = open({
    "a.example": detail("a.example"),
    "b.example": detail("b.example", data => { data.flags.open = [alert()]; }),
    "c.example": detail("c.example"),
    "d.example": null,
    "e.example": detail("e.example", data => { data.executive = null; }),
  }, board(["a", "b", "c", "e"].map(name => ready(`${name}.example`))), [{ productId: "c.example", choice: "hold", until: day }]);
  expect(screen.getByRole("status")).toHaveTextContent("Comparing your products");
  const region = await section();
  expect(region).toHaveAttribute("data-portfolio-next", "b.example");
  expect(region).toHaveTextContent("Customer problem");
  expect(within(region).getByRole("link", { name: "Open b.example" })).toHaveAttribute("href", "/assets/b.example");

  fireEvent.click(within(region).getByRole("button", { name: /Show all/ }));
  const row = (id: string) => region.querySelector(`[data-portfolio-waiting="${id}"]`);
  expect(row("a.example")).toHaveTextContent("A customer problem on b.example comes first.");
  expect(row("c.example")).toHaveTextContent(/on hold.*Jul 20/);
  expect(row("d.example")).toHaveTextContent("couldn’t be read");
  expect(row("e.example")).toHaveTextContent("nothing to work on");

  // Reading the choice sends nothing, and no control here approves, assigns or spends.
  expect(requests.every(({ method }) => method === "GET")).toBe(true);
  expect(within(region).queryAllByRole("textbox")).toEqual([]);
  expect(within(region).getAllByRole("button").map(button => button.textContent)).toEqual(["Show fewer"]);
});

it("offers a task from a recent list, and says when the list is old or could not be read", async () => {
  const quiet = (id: string) => detail(id, data => { data.executive = null; });
  const details = { "a.example": quiet("a.example"), "b.example": quiet("b.example") };
  const saved = { ...board([ready("a.example", { id: "x-2", title: "Shorten the form" }), ready("b.example")]), capturedAt: new Date(now - 90_000).toISOString() };
  open(details, saved);
  expect(await screen.findByRole("link", { name: "Open task x-2" })).toBeInTheDocument();
  cleanup();

  for (const list of [{ ...saved, capturedAt: new Date(now - 180_000).toISOString() }, null]) {
    open(details, list);
    expect(await screen.findAllByText(/The task list is missing or out of date\./)).not.toEqual([]);
    expect(screen.queryByRole("link", { name: "Open task x-2" })).toBeNull();
    cleanup();
  }
});

it("settles without a read when every product is retired", () => {
  const requests = open({ "a.example": null, "b.example": null }, undefined, undefined, "retired");
  expect(screen.getByRole("region")).toHaveTextContent("No work is ready on any product.");
  expect(requests.filter(({ url }) => url.includes("/api/assets/"))).toEqual([]);
});

it("leaves a task alone while a correction pauses it, and offers it again once the correction is undone", async () => {
  const shop = detail("a.example", data => {
    data.handoffTasks = [{ kind: "finding", key: data.executive!.items[0]!.key, taskId: "x-2", status: "open", closedAt: null }];
  });
  const correct = (reason: "measurement" | null, at: string) => ({ audience: "Everyone", reason, at: Date.parse(at), previous: "" });
  const key = `noticeos:${correctionKey(shop.asset, goal)}`;
  const quiet = detail("b.example", data => { data.executive = null; });
  const work = board([ready("a.example", { id: "x-2", title: "Shorten the form" }), ready("b.example")]);

  localStorage.setItem(key, JSON.stringify([correct("measurement", "2026-07-04T00:00:00Z")]));
  open({ "a.example": shop, "b.example": quiet }, work);
  const row = await screen.findByText(/The count looks wrong/);
  expect(row.closest("li")).toHaveTextContent(/Reconsidered on .*Jul 11.*when your correction ends/);
  expect(screen.getByRole("region")).toHaveTextContent("No work is ready on any product.");
  cleanup();

  localStorage.setItem(key, JSON.stringify([correct("measurement", "2026-07-04T00:00:00Z"), correct(null, "2026-07-04T01:00:00Z")]));
  open({ "a.example": shop, "b.example": quiet }, work);
  expect(await screen.findByRole("link", { name: "Open task x-2" })).toBeInTheDocument();
});
