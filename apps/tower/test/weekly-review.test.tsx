import type { ReactElement } from "react";
import { fireEvent, render as mount, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { selectPortfolioWork, type PortfolioInput, type PortfolioProduct, type PortfolioTask } from "@noticeos/contract/portfolio-selection";
import { ApiError } from "@/lib/api";
import { WEEK_MS, WeeklyReview, type WeeklyResult } from "@/routes/home/WeeklyReview";
import type { WeeklyPlan } from "@shared/weekly-plan";

it.each([
  [4, 10, "partial", "text-warn"], [-4, -10, "partial", "text-warn"],
  [10, 10, "met", "text-healthy"], [-12, -10, "met", "text-healthy"],
  [-2, 10, "regressed", "text-error"], [2, -10, "regressed", "text-error"],
  [0, 10, "flat", "text-muted-foreground"],
] as const)("distinguishes a change of %s from a goal of %s", (actualPct, goalPct, state, tone) => {
  const { container } = render(<WeeklyReview {...review} results={[{
    id: "change", product: "Guide", detail: "Monthly clicks", verdict: "unclear",
    goalComparison: { actualPct, goalPct },
  }]} />);
  open();
  const result = container.querySelector(`[data-goal-result="${state}"]`)!;
  expect(result.querySelector("strong")?.parentElement).toHaveClass(tone);
  expect(result).toHaveTextContent(`${actualPct > 0 ? "+" : ""}${actualPct}%`);
  expect(result).toHaveTextContent(`${goalPct > 0 ? "+" : ""}${goalPct}%`);
});

const task = (taskId: string, title: string, priority: number, kind: PortfolioTask["kind"] = "improvement"): PortfolioTask =>
  ({ taskId, title, kind, priority, createdAt: null, card: null });
const compare = (id: string, name: string, tasks: PortfolioTask[], facts: Partial<PortfolioProduct> = {}): PortfolioProduct => ({ productId: id, name, read: true,
  monitorOnly: false, goal: null, suggestions: [], tasks, underway: [], setAside: [], measuring: null, parkedUntil: null, revenueUsd: null, ...facts });
const products = [{ id: "trail", name: "Trail Notes" }, { id: "pin", name: "Pinwell" }];
const [map, paper] = [task("tn-1", "Make the route easier to find", 1), task("pw-1", "Help readers save their first paper", 2)];
// A Tuesday, so a week later is always the next week.
const nowMs = Date.parse("2026-12-01T12:00:00Z");
const over = (...rows: PortfolioProduct[]): PortfolioInput => ({ products: rows, operatorRateUsdPerMin: 2, nowMs });
const both = over(compare("trail", "Trail Notes", [map]), compare("pin", "Pinwell", [paper]));
const review = { products, compared: both, ready: true, nowMs, results: [] };
const render = (ui: ReactElement) => mount(ui, { wrapper: MemoryRouter });
const choose = (name: string, product?: string) => {
  const target = product ? within(screen.getByRole("region", { name: product })) : screen;
  fireEvent.click(target.getByRole("button", { name }));
};
const open = () => fireEvent.click(screen.getByText("Weekly review"));
const first = () => screen.getAllByRole("region")[0]?.getAttribute("aria-label");
const label = (product: string) => screen.getByRole("region", { name: product }).firstElementChild!.textContent;

it("says what moves before a focus is saved, takes it back on request and drops it when the week ends", () => {
  const view = render(<WeeklyReview {...review} />);
  open();
  choose("Focus", "Pinwell");
  expect(screen.getByRole("status")).toHaveTextContent(map.title);
  expect(first()).toBe("Trail Notes");
  choose("Cancel");
  expect(first()).toBe("Trail Notes");
  choose("Focus", "Pinwell");
  choose("Save for this week");
  expect(first()).toBe("Pinwell");
  expect(label("Pinwell")).toContain("until Mon, Dec 7");
  choose("Undo last change");
  expect(first()).toBe("Trail Notes");
  choose("Focus", "Pinwell");
  choose("Save for this week");
  view.rerender(<WeeklyReview {...review} nowMs={nowMs + WEEK_MS} compared={{ ...both, nowMs: nowMs + WEEK_MS }} />);
  expect(first()).toBe("Trail Notes");
  expect(screen.queryByRole("button", { name: "Undo last change" })).toBeNull();
});

it("holds and stops products for the week, names what is left first and brings all of them back after it", () => {
  const view = render(<WeeklyReview {...review} />);
  open();
  choose("Hold", "Trail Notes");
  expect(screen.getByRole("status")).toHaveTextContent(paper.title);
  expect(screen.getByRole("status")).toHaveTextContent(/necessary upkeep for Trail Notes are never held back/);
  choose("Save for this week");
  expect(first()).toBe("Pinwell");
  choose("Stop", "Pinwell");
  expect(screen.getByRole("status")).toHaveTextContent("Nothing else is ready to start.");
  choose("Save for this week");
  expect(screen.getAllByRole("button", { name: "Clear choice" })).toHaveLength(2);
  choose("Clear choice", "Pinwell");
  choose("Save");
  expect(first()).toBe("Pinwell");
  expect(screen.getByRole("region", { name: "Trail Notes" })).toHaveTextContent("You put improvements here on hold.");
  view.rerender(<WeeklyReview {...review} nowMs={nowMs + WEEK_MS} compared={{ ...both, nowMs: nowMs + WEEK_MS }} />);
  expect(first()).toBe("Trail Notes");
  expect(screen.queryByRole("button", { name: "Clear choice" })).toBeNull();
});

it("withdraws a pending choice on fresh evidence and never requests a routine check-in", () => {
  const view = render(<WeeklyReview {...review} />);
  open();
  choose("Focus", "Pinwell");
  const results: WeeklyResult[] = [{ id: "w1", product: "Pinwell", verdict: "unclear", detail: "Too few first saves." }];
  view.rerender(<WeeklyReview {...review} results={results} />);
  expect(screen.queryByRole("button", { name: "Save for this week" })).toBeNull();
  expect(screen.getByText(/Too few first saves/)).toBeVisible();
  view.rerender(<WeeklyReview {...review} ready={false} results={results} />);
  expect(screen.queryByRole("button")).toBeNull();
  view.rerender(<WeeklyReview {...review} ready={false} />);
  expect(view.container).toBeEmptyDOMElement();
});

it("does not claim a save the server refused, and shows a viewer the plan without controls", async () => {
  const plan: WeeklyPlan = { week: "2026-11-30", until: "2026-12-07T00:00:00.000Z", revisit: "2026-12-07", version: 3, released: [], canUndo: true,
    mayPublish: false, choices: [{ productId: "trail", choice: "hold", until: "2026-12-07T00:00:00.000Z" }] };
  const save = vi.fn(async () => { throw new ApiError("Someone changed the plan.", 409); });
  const view = render(<WeeklyReview {...review} plan={plan} save={save} />);
  open();
  choose("Focus", "Trail Notes");
  choose("Save for this week");
  expect(await screen.findByRole("alert")).toHaveTextContent("Someone changed the plan.");
  expect(first()).toBe("Pinwell");
  expect(label("Trail Notes")).toContain("On hold");
  view.rerender(<WeeklyReview {...review} plan={plan} save={save} readOnly />);
  expect(screen.queryByRole("button")).toBeNull();
  expect(label("Trail Notes")).toContain("On hold until Mon, Dec 7");
  expect(save).toHaveBeenCalledTimes(1);
});

it("lists work already started when a product is stopped, instead of claiming to end it", () => {
  const started = compare("trail", "Trail Notes", [map, task("tn-3", "Renew the certificate", 1, "upkeep")],
    { underway: [{ taskId: "tn-9", title: "Redraw the trail map", kind: "improvement" }, { taskId: "tn-8", title: "Update the server", kind: "upkeep" }] });
  render(<WeeklyReview {...review} compared={over(started, both.products[1]!)} />);
  open();
  choose("Stop", "Trail Notes");
  const preview = screen.getByRole("status");
  expect(within(preview).getAllByRole("link").map(link => link.getAttribute("href"))).toEqual(["/tasks/tn-9?project=trail"]);
  expect(preview).toHaveTextContent(/still running.*End it in Ntasks.*including “Renew the certificate”/);
  choose("Save for this week");
  expect(label("Trail Notes")).toContain("Stopped until");
  // Upkeep still puts the product first.
  expect(first()).toBe("Trail Notes");
});

it.each(["focus", "hold", "stop"] as const)("previews the same first job Portfolio shows after %s is saved", choice => {
  const cases = [
    both,
    over(compare("trail", "Trail Notes", [map]), compare("pin", "Pinwell", [paper, task("pw-9", "Restore checkout", 0, "repair")])),
    over(compare("trail", "Trail Notes", [map]), compare("pin", "Pinwell", [task("pw-8", "Tidy old logs", 3, "upkeep")])),
  ];
  for (const compared of cases) {
    const view = render(<WeeklyReview {...review} compared={compared} />);
    open();
    choose({ focus: "Focus", hold: "Hold", stop: "Stop" }[choice], "Pinwell");
    const { next } = selectPortfolioWork({ ...compared, plan: [{ productId: "pin", choice, until: null }] });
    expect(screen.getByRole("status")).toHaveTextContent(`“${next!.title}”`);
    choose("Save for this week");
    expect(first()).toBe(next!.name);
    view.unmount();
  }
});

it("waits for the comparison before it offers a choice", () => {
  render(<WeeklyReview {...review} compared={null} />);
  open();
  expect(screen.getByRole("status")).toHaveTextContent("Comparing your products…");
  expect(screen.queryByRole("button")).toBeNull();
});

it("shows three products, the rest on request, and always the ones with a choice", () => {
  const many = Array.from({ length: 6 }, (_, index) => ({ id: `p${index}`, name: `Product ${index}` }));
  render(<WeeklyReview {...review} products={many} compared={over(...many.map(({ id, name }) => compare(id, name, [task(`${id}-1`, "Shorten the form", 2)])))} />);
  open();
  expect(screen.getAllByRole("region")).toHaveLength(3);
  choose("Hold", "Product 1");
  choose("Save for this week");
  expect(screen.getAllByRole("region").map(region => region.getAttribute("aria-label"))).toEqual(["Product 0", "Product 2", "Product 3", "Product 1"]);
  choose("Show 2 more products");
  expect(screen.getAllByRole("region")).toHaveLength(6);
});
