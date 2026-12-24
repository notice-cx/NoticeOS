import { expect, it } from "vitest";
import { countOpenChecks, openCheckText, openCheckTiming, overdueChecksText, type OpenCheckDates } from "@shared/watch-windows";
import { betsFact, checkTiming, openCheck } from "@/routes/asset-detail/shared";

it("shows the oldest unread check in the summary and the same delay next to its date", () => {
  const now = Date.parse("2026-10-16T12:00:00Z");
  const open = ["2026-10-20", null, "2026-10-08", "2026-10-16"].map(nextCheckDate => ({ nextCheckDate }));
  const label = betsFact({ open }, now);
  expect(label).toBe("check 8 days overdue");
  expect(openCheck({ nextCheckDate: "2026-10-08", readings: 1, checks: 3 }, now))
    .toEqual({ state: "overdue", value: "Oct 8, 2026", label });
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
  expect(openCheck(watch, now)).toEqual({ state: "undated", value: "3 of 3", label: "checks read" });
  expect(betsFact({ open: [watch] }, now)).toBe("1 open check");
  expect(betsFact({ open: [] }, now)).toBe("no open checks");
});

it.each<[string, OpenCheckDates, string, string | null]>([
  ["a later interim check", { nextCheckDate: "2026-10-20", finalCheckDate: "2026-11-08" }, "timely", "check in 4 days"],
  ["an interim check due today", { nextCheckDate: "2026-10-16", finalCheckDate: "2026-11-08" }, "timely", "check due today"],
  ["a final check due today, with an interim one unread", { nextCheckDate: "2026-10-09", finalCheckDate: "2026-10-16" }, "overdue", "interim check 7 days overdue"],
  ["a missed interim check", { nextCheckDate: "2026-10-15", finalCheckDate: "2026-11-08" }, "overdue", "interim check 1 day overdue"],
  ["a missed final check", { nextCheckDate: "2026-10-13", finalCheckDate: "2026-10-13" }, "overdue", "final check 3 days overdue"],
  // The final date is the later fact: every check before it was missed too.
  ["missed interim and final checks", { nextCheckDate: "2026-09-20", finalCheckDate: "2026-10-13" }, "overdue", "final check 3 days overdue"],
  ["a missed check from a payload without the final date", { nextCheckDate: "2026-10-13" }, "overdue", "check 3 days overdue"],
  ["no date", { nextCheckDate: null, finalCheckDate: null }, "undated", "no check date"],
  // The daily job skips an archived site's checks, so nothing is late.
  ["a passed date on an archived site", { nextCheckDate: "2026-10-13", finalCheckDate: "2026-10-13", archived: true }, "archived", "not read while archived"],
])("reads %s", (_name, dates, state, text) => {
  const timing = openCheckTiming(dates, Date.parse("2026-10-16T12:00:00Z"));
  expect(timing.state).toBe(state);
  expect(openCheckText(timing)).toBe(text);
});

it("counts overdue checks by kind and keeps an unknown kind out of both", () => {
  const now = Date.parse("2026-10-16T12:00:00Z");
  const count = (...dates: OpenCheckDates[]) => countOpenChecks(dates.map((one) => openCheckTiming(one, now)));
  const final = { nextCheckDate: "2026-10-13", finalCheckDate: "2026-10-13" };
  const interim = { nextCheckDate: "2026-10-13", finalCheckDate: "2026-11-08" };
  const timely = { nextCheckDate: "2026-10-20", finalCheckDate: "2026-11-08" };
  const mixed = count(final, interim, interim, timely, { nextCheckDate: null });
  expect(mixed).toEqual({ overdue: 3, final: 1, interim: 2, undated: 1 });
  expect(overdueChecksText(mixed)).toBe("1 final · 2 interim checks overdue");
  expect(overdueChecksText(count(final))).toBe("1 final check overdue");
  expect(overdueChecksText(count(final, { nextCheckDate: "2026-10-13" }))).toBe("2 checks overdue");
});
