import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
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

const ideas = [
  { id: "trail", product: "Trail Notes", title: "Make the route easier to find",
    reason: "Hikers miss the map on phones.", revisit: "Revisit if more hikers report missing the map." },
  { id: "pin", product: "Pinwell", title: "Help readers save their first paper",
    reason: "Readers leave before saving.", revisit: "Revisit when first saves fall again." },
];
// A Tuesday, so a week later is always the next week.
const nowMs = Date.parse("2026-12-01T12:00:00Z");
const review = { ideas, nowMs, results: [] };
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
  expect(screen.getByRole("status")).toHaveTextContent(ideas[0]!.title);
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
  view.rerender(<WeeklyReview {...review} nowMs={nowMs + WEEK_MS} />);
  expect(first()).toBe("Trail Notes");
  expect(screen.queryByRole("button", { name: "Undo last change" })).toBeNull();
});

it("holds and stops products for the week, names what is left first and brings all of them back after it", () => {
  const view = render(<WeeklyReview {...review} />);
  open();
  choose("Hold", "Trail Notes");
  expect(screen.getByRole("status")).toHaveTextContent(ideas[1]!.title);
  expect(screen.getByRole("status")).toHaveTextContent(/maintenance for Trail Notes keep running/);
  choose("Save for this week");
  expect(first()).toBe("Pinwell");
  choose("Stop", "Pinwell");
  expect(screen.getByRole("status")).toHaveTextContent(ideas[1]!.revisit);
  choose("Save for this week");
  expect(screen.getAllByRole("button", { name: "Clear choice" })).toHaveLength(2);
  choose("Clear choice", "Pinwell");
  choose("Save");
  expect(first()).toBe("Pinwell");
  view.rerender(<WeeklyReview {...review} nowMs={nowMs + WEEK_MS} />);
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
  view.rerender(<WeeklyReview {...review} ideas={[]} results={results} />);
  expect(screen.queryByRole("button")).toBeNull();
  view.rerender(<WeeklyReview {...review} ideas={[]} />);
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
  const started = [{ id: "tn-9", project: "trail.example", title: "Redraw the trail map" }];
  render(<MemoryRouter><WeeklyReview {...review} ideas={[{ ...ideas[0]!, started, keeps: "Renew the certificate" }, ideas[1]!]} /></MemoryRouter>);
  open();
  choose("Stop", "Trail Notes");
  const preview = screen.getByRole("status");
  expect(within(preview).getByRole("link", { name: "Redraw the trail map" })).toHaveAttribute("href", "/tasks/tn-9?project=trail.example");
  expect(preview).toHaveTextContent(/still running.*End it in Ntasks.*including “Renew the certificate”/);
  choose("Save for this week");
  expect(label("Trail Notes")).toContain("Stopped until");
});

it("shows three products, the rest on request, and always the ones with a choice", () => {
  const many = Array.from({ length: 6 }, (_, index) => ({ ...ideas[0]!, id: `p${index}`, product: `Product ${index}` }));
  render(<WeeklyReview {...review} ideas={many} />);
  open();
  expect(screen.getAllByRole("region")).toHaveLength(3);
  choose("Hold", "Product 1");
  choose("Save for this week");
  expect(screen.getAllByRole("region").map(region => region.getAttribute("aria-label"))).toEqual(["Product 0", "Product 2", "Product 3", "Product 1"]);
  choose("Show 2 more products");
  expect(screen.getAllByRole("region")).toHaveLength(6);
});
