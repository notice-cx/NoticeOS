import { expect, it } from "vitest";
import { betsFact, checkTiming, openCheck } from "@/routes/asset-detail/shared";

it("shows the oldest unread check in the summary and the same delay next to its date", () => {
  const now = Date.parse("2026-10-16T12:00:00Z");
  const open = ["2026-10-20", null, "2026-10-08", "2026-10-16"].map(nextCheckDate => ({ nextCheckDate }));
  const label = betsFact({ open }, now);
  expect(label).toBe("check 8 days overdue");
  expect(openCheck({ nextCheckDate: "2026-10-08", readings: 1, checks: 3 }, now))
    .toEqual({ value: "Oct 8, 2026", label });
});

it("changes status at UTC midnight, including the leap day", () => {
  const date = "2028-02-29";
  const start = Date.parse("2028-02-29T00:00:00Z");
  expect(checkTiming(date, start - 1)).toBe("check in 1 day");
  expect(checkTiming(date, start)).toBe("check due today");
  expect(checkTiming(date, Date.parse("2028-02-29T23:59:59.999Z"))).toBe("check due today");
  expect(checkTiming(date, Date.parse("2028-03-01T00:00:00Z"))).toBe("check 1 day overdue");
});

it("keeps a completed set of readings open until a result is recorded", () => {
  const now = Date.parse("2026-10-16T12:00:00Z");
  const watch = { nextCheckDate: null, readings: 3, checks: 3 };
  expect(openCheck(watch, now)).toEqual({ value: "3 of 3", label: "checks read" });
  expect(betsFact({ open: [watch] }, now)).toBe("1 open check");
  expect(betsFact({ open: [] }, now)).toBe("no open checks");
});
