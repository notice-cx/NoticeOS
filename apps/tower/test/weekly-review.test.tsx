import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { WEEK_MS, WeeklyReview, type WeeklyResult } from "@/routes/home/WeeklyReview";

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
const nowMs = Date.parse("2026-12-01T12:00:00Z");
const review = { ideas, nowMs, results: [] };
const choose = (name: string, product?: string) => {
  const target = product ? within(screen.getByRole("region", { name: product })) : screen;
  fireEvent.click(target.getByRole("button", { name }));
};
const open = () => fireEvent.click(screen.getByText("Weekly review"));
const first = () => screen.getAllByRole("region")[0]?.getAttribute("aria-label");

it("shows the displaced idea before switching, supports undo and expires a temporary priority", () => {
  const view = render(<WeeklyReview {...review} />);
  open();
  choose("Put first", "Pinwell");
  expect(screen.getByRole("status")).toHaveTextContent(ideas[0]!.title);
  expect(first()).toBe("Trail Notes");
  choose("Cancel");
  expect(first()).toBe("Trail Notes");
  choose("Put first", "Pinwell");
  choose("Update draft");
  expect(first()).toBe("Pinwell");
  choose("Undo");
  expect(first()).toBe("Trail Notes");
  choose("Put first", "Pinwell");
  choose("Update draft");
  view.rerender(<WeeklyReview {...review} nowMs={nowMs + WEEK_MS} />);
  expect(first()).toBe("Trail Notes");
});

it("remembers only placement and time, returns deferred ideas after a week and keeps stopped ones out", () => {
  const stored = new Map<string, string>();
  const preferences = { read: (key: string) => stored.get(key) ?? null,
    write: (key: string, value: string) => { stored.set(key, value); } };
  const view = render(<WeeklyReview {...review} preferences={preferences} />);
  open();
  choose("Wait a week", "Trail Notes");
  choose("Update draft");
  expect(first()).toBe("Pinwell");
  choose("Stop idea", "Pinwell");
  expect(screen.getByRole("status")).toHaveTextContent(ideas[1]!.revisit);
  choose("Update draft");
  expect(screen.getAllByRole("button", { name: "Bring back" })).toHaveLength(2);
  expect([...stored.values()].join()).not.toContain(ideas[1]!.title);
  view.unmount();
  render(<WeeklyReview {...review} nowMs={nowMs + WEEK_MS} preferences={preferences} />);
  open();
  expect(first()).toBe("Trail Notes");
  expect(screen.getAllByRole("button", { name: "Bring back" })).toHaveLength(1);
  choose("Bring back", "Pinwell");
  choose("Update draft");
  expect(screen.queryByRole("button", { name: "Bring back" })).toBeNull();
});

it("withdraws a pending switch on fresh evidence and never requests a routine check-in", () => {
  const view = render(<WeeklyReview {...review} />);
  open();
  choose("Put first", "Pinwell");
  const results: WeeklyResult[] = [{ id: "w1", product: "Pinwell", verdict: "unclear", detail: "Too few first saves." }];
  view.rerender(<WeeklyReview {...review} results={results} />);
  expect(screen.queryByRole("button", { name: "Update draft" })).toBeNull();
  expect(screen.getByText(/Too few first saves/)).toBeVisible();
  view.rerender(<WeeklyReview {...review} ideas={[]} results={results} />);
  expect(screen.queryByRole("button")).toBeNull();
  view.rerender(<WeeklyReview {...review} ideas={[]} />);
  expect(view.container).toBeEmptyDOMElement();
});

it("does not claim to save on storage refusal and shows no controls to viewers", () => {
  const preferences = { read: () => "corrupt", write: vi.fn() };
  const view = render(<WeeklyReview {...review} preferences={preferences} />);
  open();
  choose("Put first", "Pinwell");
  choose("Update draft");
  expect(screen.getByRole("alert")).toBeVisible();
  expect(first()).toBe("Trail Notes");
  view.rerender(<WeeklyReview {...review} readOnly preferences={preferences} />);
  expect(screen.queryByRole("button")).toBeNull();
  expect(preferences.write).toHaveBeenCalledTimes(1);
});
