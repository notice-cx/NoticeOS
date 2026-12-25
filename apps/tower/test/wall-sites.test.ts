// @vitest-environment node
// A site's last four weeks, and whether a saved hourly reading is still today's.

import { describe, expect, it } from "vitest";
import type { SeriesPoint, SignalTrend } from "@shared/wall";
import { FOUR_WEEKS, currentHourlyReading, fourWeeks } from "@/lib/wall-sites";
import { WALL_FIXTURE_NOW, wallFixtureRealtime } from "../e2e/wall-fixture";

const NOW = Date.parse(WALL_FIXTURE_NOW);
const snapshot = () => wallFixtureRealtime().assets[0]!;

// A site's line is the last four finished weeks over the four before,
// weekday under weekday, and its % compares the same two spans.
describe("four weeks against the four before", () => {
  const END = "2026-09-21";
  /** `values` as consecutive days ending on `last`. */
  const dated = (values: number[], last = END): SeriesPoint[] => {
    const endMs = Date.parse(`${last}T00:00:00.000Z`);
    return values.map((v, i) => ({ t: new Date(endMs - (values.length - 1 - i) * 86_400_000).toISOString().slice(0, 10), v }));
  };
  /** A trend as the payload carries it: the last 28 days drawn, the rest
   * before them; a provisional today when one is given. */
  const trend = (values: number[], options: { today?: number; timeZoneChanges?: SignalTrend["timeZoneChanges"] } = {}): SignalTrend => {
    const all = options.today === undefined ? dated(values) : dated([...values, options.today], "2026-09-22");
    return {
      contextSeries: all.slice(0, Math.max(0, all.length - FOUR_WEEKS)),
      series: all.slice(-FOUR_WEEKS),
      provisionalFrom: options.today === undefined ? null : "2026-09-22",
      collectedAt: null,
      timeZoneChanges: options.timeZoneChanges ?? [],
    };
  };
  const flat = (before: number, after: number) => [...Array<number>(FOUR_WEEKS).fill(before), ...Array<number>(FOUR_WEEKS).fill(after)];

  it("compares the last 28 finished days' total with the 28 before, each day beside the same weekday", () => {
    const weeks = fourWeeks(trend(flat(100, 118)))!;
    expect(weeks.days).toHaveLength(FOUR_WEEKS);
    expect(weeks.days[0]).toEqual({ date: "2026-08-25", value: 118, prior: 100 });
    expect(weeks.days.at(-1)).toEqual({ date: END, value: 118, prior: 100 });
    expect(weeks.hasPrior).toBe(true);
    expect(weeks.change!.percent).toBeCloseTo(18, 6);
    expect(weeks.change!.tone).toBe("positive");
  });

  it("leaves the day still being counted out of the line and the %", () => {
    const weeks = fourWeeks(trend(flat(100, 100), { today: 3 }))!;
    expect(weeks.days.at(-1)!.date).toBe(END);
    expect(weeks.days.some((day) => day.value === 3)).toBe(false);
    expect(weeks.change).toEqual({ percent: 0, tone: "neutral" });
  });

  it("draws no dashed weeks and states no % with fewer than 56 finished days — never a fake 0", () => {
    const young = fourWeeks(trend(Array<number>(40).fill(100)))!;
    expect(young.days.filter((day) => day.value !== null)).toHaveLength(FOUR_WEEKS);
    expect(young.hasPrior).toBe(false);
    expect(young.change).toBeNull();
    // One unreported day in the earlier span is not a whole span either.
    const gap = trend(flat(100, 100));
    gap.contextSeries = gap.contextSeries!.filter((point) => point.t !== "2026-08-01");
    expect(fourWeeks(gap)).toMatchObject({ hasPrior: false, change: null });
    // Four weeks of zeros before have no percent to be compared with.
    expect(fourWeeks(trend(flat(0, 5)))!.change).toBeNull();
  });

  it("keeps the comparison and its direction color across adjusted timezone boundaries", () => {
    const move = (effectiveOn: string) => [{ effectiveOn, from: "America/New_York", to: "America/Los_Angeles" }];
    const adjusted = fourWeeks(trend(flat(100, 80), { timeZoneChanges: move("2026-08-10") }))!.change!;
    expect(adjusted.percent).toBeLessThan(-18);
    expect(adjusted.tone).toBe('negative');
    // A move before the window splits nothing in it.
    expect(fourWeeks(trend(flat(100, 80), { timeZoneChanges: move("2026-07-20") }))!.change!.tone).toBe("negative");
  });

  it("is absent with no finished day at all", () => {
    expect(fourWeeks({ series: [], provisionalFrom: null, collectedAt: null, timeZoneChanges: [] })).toBeNull();
  });
});

describe("the hourly reading", () => {
  it("keeps valid current-day hourly mode, including measured zero and stale same-day reads", () => {
    const read = snapshot();
    if (read.status !== "success") throw new Error("expected hourly fixture");
    expect(currentHourlyReading(read, NOW)).toBe(read);
    const stale = { ...read, observedAt: new Date(NOW - 20 * 60_000).toISOString(), hourlyObservedAt: new Date(NOW - 20 * 60_000).toISOString() };
    expect(currentHourlyReading(stale, NOW)).toBe(stale);
    const zero = { ...read, hourlyActiveUsers: read.hourlyActiveUsers!.map(hour => ({ ...hour, today: hour.today === null ? null : 0 })) };
    expect(currentHourlyReading(zero, NOW)).toBe(zero);
  });

  it("uses the hourly observation's own calendar date, not a newer realtime timestamp", () => {
    const read = snapshot();
    if (read.status !== "success") throw new Error("expected hourly fixture");
    const previous = { ...read, hourlyObservedAt: "2026-09-21T12:00:00Z", observedAt: WALL_FIXTURE_NOW };
    expect(currentHourlyReading(previous, NOW)).toBeNull();
    const midnight = { ...read, timeZone: "America/Los_Angeles", hourlyObservedAt: "2026-09-22T06:00:00Z" };
    expect(currentHourlyReading(midnight, Date.parse("2026-09-22T06:30:00Z"))).toBe(midnight);
    expect(currentHourlyReading(midnight, Date.parse("2026-09-22T07:30:00Z"))).toBeNull();
    expect(currentHourlyReading({ ...read, timeZone: "not-a-zone" }, NOW)).toBeNull();
  });

  it("requires genuine hourly data rather than an empty successful response", () => {
    const read = snapshot();
    if (read.status !== "success") throw new Error("expected hourly fixture");
    expect(currentHourlyReading(undefined, NOW)).toBeNull();
    expect(currentHourlyReading({ ...read, hourlyActiveUsers: null }, NOW)).toBeNull();
    expect(currentHourlyReading({ ...read, hourlyActiveUsers: read.hourlyActiveUsers!.map(hour => ({ ...hour, today: null })) }, NOW)).toBeNull();
  });
});
