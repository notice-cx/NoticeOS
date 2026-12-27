import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { summarizeNoticeValue, type ValueAttempt, type ValueCharge, type ValueCheck } from "@noticeos/contract/notice-value";
import type { NoticeRun, NoticeRunPayload, NoticeValuePayload } from "@shared/notice-value";
import { formatCost } from "@/lib/notice-value-text";
import { NoticeValue } from "@/routes/financials/NoticeValue";
import { RunCost } from "@/routes/workflows/RunCost";
import { fireEvent, render, screen, within } from "./render";

const PRODUCT = "meadow.example";
const IDLE = "grove.example";
const names: Record<string, string> = { [PRODUCT]: "Meadow", [IDLE]: "Grove" };

type Records = { charges?: ValueCharge[]; attempts?: ValueAttempt[]; checks?: ValueCheck[] };
/** A payload as the Worker builds one, through the same summary. */
function payload({ charges = [], attempts = [], checks = [] }: Records, more: Partial<NoticeValuePayload> = {}): NoticeValuePayload {
  const value = summarizeNoticeValue({ since: "2026-11-01T00:00:00.000Z", until: "2026-12-01T00:00:00.000Z",
    products: [PRODUCT, IDLE], charges, attempts, checks, releases: [] });
  return {
    generatedAt: "2026-12-10T12:00:00.000Z", period: "2026-11", open: false, total: value.total, unassigned: value.unassigned,
    products: value.products.map((totals) => ({ ...totals, displayName: names[totals.product!]! })),
    runs: value.attempts.map((attempt): NoticeRun => ({ id: attempt.id, workflowId: "weekly", name: `Review ${attempt.id}`, product: attempt.product,
      at: attempt.at, state: attempt.state, retry: attempt.retry, recovered: attempt.recovered,
      basis: attempt.cost.amounts.length > 0 ? "recorded" : "missing", cost: attempt.cost })),
    changes: value.changes.map(({ change, product, result, countedBefore, checks: ids }) => ({ change, product, result, countedBefore,
      checks: ids.map((id) => ({ id, measure: "Google clicks", scope: null, changePct: 12.5, closedAt: "2026-11-20T00:00:00.000Z" })) })),
    closedTasks: [], ...more,
  };
}

const charge = (id: string, micros: number | null, more: Partial<ValueCharge> = {}): ValueCharge => ({ id, product: PRODUCT, source: "inference:example",
  state: micros === null ? "unavailable" : "billed", micros, currency: micros === null ? null : "USD", ...more });
const run = (id: string, day: string, state: ValueAttempt["state"]): ValueAttempt => ({ id, work: "one", kind: "run", product: PRODUCT, at: `2026-11-${day}T09:00:00.000Z`, state });

const asked: string[] = [];
function answer(...responses: { status?: number; body: unknown }[]) {
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    asked.push(path);
    const { status = 200, body } = responses.length > 1 ? responses.shift()! : responses[0]!;
    return Response.json(body, { status });
  }));
}
function show(ui: React.ReactNode) {
  return render(<QueryClientProvider client={new QueryClient()}><MemoryRouter>{ui}</MemoryRouter></QueryClientProvider>);
}
const panel = () => show(<NoticeValue period="2026-11" recurringCosts={[]} />);
const row = (name: string) => screen.getByRole("cell", { name }).closest("tr")!;

afterEach(() => { vi.unstubAllGlobals(); asked.length = 0; });

describe("what Notice cost and achieved", () => {
  it("shows a month's spending beside no result, and calls a sum with an unknown part partial", async () => {
    answer({ body: payload({ charges: [charge("a", 4_200_000), charge("b", null), charge("c", 20_000_000, { product: null, state: "pending" })] }) });
    panel();
    expect(await screen.findByText(/^Partial total\. 1 charge has/)).toBeVisible();
    expect(asked).toEqual(["/api/financials?view=notice&period=2026-11"]);
    expect(within(row("Meadow")).getAllByRole("cell").map((cell) => cell.textContent)).toEqual(["Meadow", "$4.20", "None", "1 charge", "No result", "None recorded"]);
    expect(within(row("Not assigned to a product")).getAllByRole("cell").slice(1, 4).map((cell) => cell.textContent)).toEqual(["None", "$20.00", "None"]);
    expect(screen.getByText("No result in November 2026.")).toBeVisible();
    expect(screen.queryByRole("cell", { name: "Grove" })).toBeNull();
    expect(screen.getByText("Nothing recorded for Grove.")).toBeVisible();
  });

  it("lists a failed run and the run that recovered it, each with its own cost", async () => {
    answer({ body: payload({ attempts: [run("first", "02", "failed"), run("second", "03", "done")],
      charges: [charge("a", 1_500_000, { attempt: "first" }), charge("b", 400_000, { attempt: "second" })] }) });
    const { container } = panel();
    await screen.findByRole("link", { name: "Review first" });
    const text = (id: string) => container.querySelector(`[data-notice-run="${id}"]`)!.textContent;
    expect(text("first")).toMatch(/Failed · Cost: \$1\.50 billed$/);
    expect(text("second")).toMatch(/Finished after a failed run · Cost: \$0\.40 billed$/);
    expect(screen.getByText("2 workflow runs: 1 finished, 1 failed ($1.50 billed). 1 worked after a failure.")).toBeVisible();
    expect(screen.queryByText(/Partial total/)).toBeNull();
  });

  it("counts only a confirmed improvement as one, and says when an earlier month already did", async () => {
    const check = (id: string, change: string, result: ValueCheck["result"], closedAt = "2026-11-20T00:00:00.000Z"): ValueCheck =>
      ({ id, change, product: PRODUCT, measure: "clicks", openedAt: "2026-10-01T00:00:00.000Z", closedAt, result });
    answer({ body: payload({ checks: [check("1", "md-1", "improved"), check("2", "md-2", "missed"), check("3", "md-3", "worse"),
      check("4", "md-4", "improved", "2026-10-20T00:00:00.000Z"), check("5", "md-4", "improved")] }) });
    panel();
    const results = await screen.findByRole("region", { name: "Measured results" });
    const labelled = (label: string) => within(results).queryAllByText(label).length;
    expect(["Improvement confirmed", "Goal not met", "Decline confirmed", "No clear result"].map(labelled)).toEqual([2, 1, 1, 0]);
    expect(within(results).getAllByText(/counted in an earlier month/)).toHaveLength(1);
    expect(screen.getByText("Confirmed improvements").parentElement!.querySelector("dd")).toHaveTextContent(/^1$/);
    expect(within(row("Meadow")).getAllByRole("cell")[4]).toHaveTextContent("1 improved · 1 worse · 1 goal not met");
  });

  it("reports a failed read and tries again, and refuses an answer for another month", async () => {
    answer({ status: 500, body: { error: "notice_value_failed" } }, { body: payload({}) });
    panel();
    fireEvent.click(await screen.findByRole("button", { name: /Try again/ }));
    expect(await screen.findByText("No work recorded in November 2026.")).toBeVisible();
    vi.unstubAllGlobals();
    answer({ body: payload({}, { period: "2026-10" }) });
    panel();
    expect(await screen.findByText("Couldn’t load what Notice cost")).toBeVisible();
  });

  it("never shows a cost below a cent as zero", () => {
    expect([formatCost(0, "USD"), formatCost(1_200, "USD"), formatCost(6_000, "USD"), formatCost(1_200, "JPY")]).toEqual(["$0.00", "Under $0.01", "$0.01", "Under ¥1"]);
  });
});

describe("what one run cost", () => {
  const cost = (basis: NoticeRun["basis"], more: Partial<NoticeRunPayload> = {}): NoticeRunPayload => ({ period: "2026-11",
    run: { id: "run-1", workflowId: "weekly", name: "Review", product: PRODUCT, at: "2026-11-02T09:00:00.000Z", state: "done", retry: false, recovered: false, basis,
      cost: { amounts: [], unavailable: 1 } }, modelUsage: { amounts: [], unavailable: 0 }, ...more });

  it.each([
    ["an unknown cost", cost("missing"), "Not available", /unknown, not zero/],
    ["usage nobody split by run", cost("not-split", { modelUsage: { amounts: [{ currency: "USD", billed: null, pending: 42_000_000 }], unavailable: 0 } }),
      "Not split by run", /November 2026 is \$42\.00 expected in all/],
  ])("explains %s, and only when asked", async (_, body, shown, reason) => {
    answer({ body });
    show(<RunCost runId="run-1" />);
    expect(asked).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "What this run cost" }));
    expect(await screen.findByText(shown)).toBeVisible();
    expect(screen.getByText(reason)).toBeVisible();
    expect(asked).toEqual(["/api/financials?view=run&run=run-1"]);
  });
});
