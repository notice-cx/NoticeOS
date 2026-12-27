import { describe, expect, it } from "vitest";
import { isGoalPlan, type GoalPlan } from "@shared/goal-plan";
import { audiences } from "@shared/product-goal";
import { shiftLabel } from "@shared/surface";
import { baselineGap } from "@/lib/goal-gap";
import { goalMeasurements, matchMeasure, planGoal, suggestTarget, type Measurements } from "@/lib/goal-measures";
import { goalWork } from "@/lib/goal-work";
import { productStart } from "@/lib/product-start";
import { understandProduct } from "@/lib/product-understanding";
import { everyTabPayload } from "./asset-detail-fixture";

const now = Date.parse("2026-07-05T14:00:00Z"), today = "2026-07-05";
const none = () => ({ series: [], provisionalFrom: null, collectedAt: null, timeZoneChanges: [] });
/** `count` days ending on `to`; a null leaves the day unreported. */
const daily = (count: number, value: (back: number) => number | null, to = "2026-07-02") =>
  Array.from({ length: count }, (_, index) => ({ t: shiftLabel(to, index + 1 - count), v: value(count - 1 - index) }))
    .filter((point): point is { t: string; v: number } => point.v !== null);
function product() {
  const data = everyTabPayload();
  data.metrics = [];
  data.performance = { ...data.performance, activeUsers: none(),
    webSearchClicks: { google: none(), bing: none() }, webSearchImpressions: { google: none(), bing: none() } };
  return data;
}
function clicks(series: { t: string; v: number }[]) {
  const data = product();
  data.performance.webSearchClicks.google = { ...none(), series };
  return data;
}
const pick = (goal: string, measurements: Measurements) => matchMeasure(goal, measurements)?.baseline ?? null;

describe("a baseline", () => {
  it("is a weekly rate over whole reported weeks, dated by its last settled day", () => {
    const data = clicks([...daily(28, () => 10), { t: "2026-07-03", v: 0 }]);
    data.performance.webSearchClicks.google.provisionalFrom = "2026-07-03";
    expect(pick("More search clicks", goalMeasurements(data, now)))
      .toEqual({ measure: "gsc/clicks", value: 70, from: "2026-06-05", to: "2026-07-02", days: 28 });
  });

  it("averages visitors by day, because one person can visit on two days", () => {
    const data = product();
    data.performance.activeUsers = { ...none(), series: daily(28, () => 12) };
    expect(pick("More visitors", goalMeasurements(data, now))).toMatchObject({ measure: "ga4/active_users", value: 12 });
  });

  it("keeps a measured zero and leaves unreported days out instead of counting them as zero", () => {
    expect(pick("More search clicks", goalMeasurements(clicks(daily(28, () => 0)), now))?.value).toBe(0);
    const gaps = goalMeasurements(clicks(daily(28, back => back % 9 === 4 ? null : 10)), now);
    expect(pick("More search clicks", gaps)).toMatchObject({ value: 70, days: 25 });
    const rare = goalMeasurements(clicks(daily(28, back => back === 3 ? 0.1 : 0)), now);
    expect(pick("More search clicks", rare)?.value).toBeGreaterThan(0);
  });

  it("is withheld for too few, too old, estimated, sampled or absent readings", () => {
    expect(goalMeasurements(product(), now)).toEqual({ usable: [], short: [] });
    const few = goalMeasurements(clicks(daily(6, () => 10)), now);
    expect(few.usable).toEqual([]);
    expect(few.short).toEqual([{ measure: "gsc/clicks", state: "short", days: 6, through: "2026-07-02", readyOn: "2026-07-11" }]);
    const old = goalMeasurements(clicks(daily(28, () => 10, "2026-06-20")), now);
    expect(old.usable).toEqual([]);
    expect(old.short[0]).toMatchObject({ state: "stale", through: "2026-06-20" });
    const estimated = clicks(daily(28, () => 10));
    estimated.performance.webSearchClicks.google.estimatedDates = daily(20, () => 0).map(point => point.t);
    expect(goalMeasurements(estimated, now).usable).toEqual([]);
    expect(goalMeasurements(clicks(daily(28, () => 10, "2026-08-20")), now).usable).toEqual([]);
  });

  it("uses fewer whole weeks when a source started recently", () => {
    expect(pick("More search clicks", goalMeasurements(clicks(daily(16, () => 10)), now)))
      .toMatchObject({ value: 70, from: "2026-06-19", days: 14 });
  });

  it("never offers a counter whose growth could be harmful", () => {
    const data = product();
    data.metrics = ["errors", "failed_downloads", "signups"].map(name =>
      ({ name, last24h: 2, avg7d: 2, total: 9, series: daily(28, () => 2) }));
    expect(goalMeasurements(data, now).usable.map(item => item.baseline.measure)).toEqual(["nightly-report/signups"]);
  });
});

describe("a suggested target", () => {
  const from = (value: number, best: number | null) =>
    suggestTarget({ baseline: { measure: "gsc/clicks", value, from: "2026-06-05", to: "2026-07-02", days: 28 }, best });
  it("is a week the product already had, or a modest step", () => {
    expect(from(70, 80)).toEqual({ value: 80, from: "best" });
    expect(from(70, 400)).toEqual({ value: 77, from: "step" });
    expect(from(70, 70)).toEqual({ value: 77, from: "step" });
    expect(from(0, 0)).toEqual({ value: 1, from: "step" });
    expect(from(1.2, null).value).toBe(2);
  });
});

describe("the plan for a goal", () => {
  const measurements = goalMeasurements(clicks(daily(28, () => 10)), now);
  const plan = (goal: string, draft = {}, saved: { goal: string; plan?: GoalPlan } | null = null, measured = measurements) =>
    planGoal({ goal, draft, saved, suggested: "Everyone", measurements: measured, today });

  it("adds an audience, a baseline, a target and a date the readings can reach", () => {
    const { plan: value } = plan("More search clicks");
    expect(value).toMatchObject({ audience: "Everyone", target: 77, checkOn: "2026-08-05", baseline: { value: 70 } });
    expect(isGoalPlan(value)).toBe(true);
  });

  it("invents nothing for a goal that nothing measures, or that asks for less of something", () => {
    for (const goal of ["Improve bookings", "Reduce wasted search clicks", "Make the menu clearer"]) {
      expect(plan(goal).plan).toEqual({ audience: "Everyone", baseline: null, target: null, checkOn: null });
    }
    expect(plan("Reduce wasted search clicks", { measure: "gsc/clicks" }).plan).toMatchObject({ baseline: { value: 70 }, target: null });
  });

  it("holds the saved baseline while its source moves on, and starts again when the goal changes", () => {
    const saved = { goal: "More search clicks", plan: plan("More search clicks").plan };
    const later = goalMeasurements(clicks(daily(28, () => 20)), now);
    expect(plan(saved.goal, { audience: "Returning visitors" }, saved, later).plan)
      .toEqual({ ...saved.plan, audience: "Returning visitors" });
    expect(plan("Double search clicks", {}, saved, later).plan.baseline?.value).toBe(140);
    expect(plan(saved.goal, { measure: "" }, saved, later).plan.baseline).toBeNull();
    expect(plan(saved.goal, { target: "", checkOn: "" }, saved, later).plan).toMatchObject({ target: null, checkOn: null });
  });
});

describe("a stored plan", () => {
  const good: GoalPlan = { audience: "Everyone", target: 77, checkOn: "2026-08-05",
    baseline: { measure: "gsc/clicks", value: 70, from: "2026-06-05", to: "2026-07-02", days: 28 } };
  const base = good.baseline!;
  it.each([
    ["release permission", { ...good, mayPublish: true }],
    ["permission inside the baseline", { ...good, baseline: { ...base, mayPublish: true } }],
    ["an unknown audience", { ...good, audience: "Robots" }],
    ["a target without a baseline", { ...good, baseline: null }],
    ["an unknown measure", { ...good, baseline: { ...base, measure: "constructor" } }],
    ["a missing value", { ...good, baseline: { ...base, value: null } }],
    ["too few reported days", { ...good, baseline: { ...base, days: 3 } }],
    ["more days than its period holds", { ...good, baseline: { ...base, days: 29 } }],
    ["a date that doesn't exist", { ...good, baseline: { ...base, to: "2026-02-31" } }],
    ["a check too soon to compare", { ...good, checkOn: "2026-07-10" }],
  ])("refuses %s", (_name, value) => { expect(isGoalPlan(value)).toBe(false); });
  it("accepts a complete one and one with no measurement", () => {
    expect(isGoalPlan(good)).toBe(true);
    expect(isGoalPlan({ audience: "Everyone", baseline: null, target: null, checkOn: null })).toBe(true);
  });
});

describe("without a baseline", () => {
  const gap = (goal: string, measurements: Measurements = { usable: [], short: [] }, readings: Parameters<typeof baselineGap>[0]["readings"] = []) =>
    baselineGap({ goal, measurements, sources: [], readings, asset: "example.com", editing: true });
  it("says what is missing and how to get it, without a number standing in for the baseline", () => {
    expect(gap("Improve bookings").text).toMatch(/^Nothing counts bookings yet\. Send a daily count in the nightly report/);
    expect(gap("Improve bookings").link?.to).toBe("/assets/example.com/settings#data-collection");
    expect(gap("More search clicks")).toMatchObject({ text: expect.stringContaining("Connect Google Search Console"), link: { label: "Connect Google" } });
    expect(gap("Make it clearer").text).toMatch(/^Nothing measures this product yet/);
    expect(gap("More search clicks", goalMeasurements(clicks(daily(6, () => 10)), now)).text)
      .toBe("Google Search Console reported Google search clicks on 6 of the last 14 days. A baseline could be ready on Jul 11, 2026.");
    expect(gap("More search clicks", goalMeasurements(clicks(daily(28, () => 10, "2026-06-20")), now)).text).toContain("last reported");
    const waiting = { id: "gsc", provider: "google", kind: "working", label: "Search", observedAt: null, detail: null, site: null } as const;
    expect(gap("More search clicks", undefined, [waiting])).toMatchObject({ text: expect.stringMatching(/^Waiting for the first reports/), link: null });
  });
});

describe("who and what the goal is for", () => {
  it("changes the first check, the agent's instruction and both kinds of proposed work", () => {
    const data = product();
    const goal = "Improve bookings";
    const start = (audience: GoalPlan["audience"]) => understandProduct(data, [], now, goal, [], null, audience);
    expect(start("Returning visitors").agent.instruction).not.toBe(start("First-time visitors").agent.instruction);
    expect(start("Returning visitors").agent.canPublish).toBe(false);
    const work = (plan: GoalPlan) => goalWork({ goal, plan, purpose: "Find what to do next", website: true, measuring: false, urgent: false });
    const unmeasured = { baseline: null, target: null, checkOn: null };
    const first = work({ audience: "First-time visitors", ...unmeasured });
    const returning = work({ audience: "Returning visitors", ...unmeasured });
    expect(first.map(item => item.text)).not.toEqual(returning.map(item => item.text));
    expect(first.every((item, index) => item.text !== returning[index]!.text)).toBe(true);
    // Upkeep starts without a measurement; an improvement waits for one.
    expect(first.map(item => item.waits)).toEqual([null, "Waits for a baseline"]);
    const measured = planGoal({ goal: "More search clicks", draft: {}, saved: null, suggested: "Everyone", today,
      measurements: goalMeasurements(clicks(daily(28, () => 10)), now) }).plan;
    expect(work(measured)[1]).toMatchObject({ waits: null });
    expect(goalWork({ goal, plan: measured, purpose: "x", website: true, measuring: true, urgent: false })[1]!.waits).toMatch(/outcome check/);
  });

  it("changes both kinds of work with the result the goal asks for, for every audience", () => {
    for (const audience of audiences) {
      const texts = ["Improve bookings", "More signups", "More search clicks", "More visitors", "Clearer menus"].map(goal =>
        goalWork({ goal, plan: { audience, baseline: null, target: null, checkOn: null }, purpose: "Find what to do next",
          website: true, measuring: false, urgent: false }).map(item => item.text));
      expect(new Set(texts.map(([maintain]) => maintain)).size).toBe(5);
      expect(new Set(texts.map(([, improve]) => improve)).size).toBe(5);
    }
  });

  it("suggests a measured goal over a guess, and only when the history can support it", () => {
    const suggest = (days: number) => productStart(clicks(daily(days, () => 10)), [], now, null).goal;
    expect(suggest(28)).toMatch(/Google search/);
    expect(suggest(6)).toBe(productStart(product(), [], now, null).goal);
  });

  it("checks what the goal is about, whether or not a source measures it", () => {
    const next = (goal: string) => productStart(product(), [], now, goal).next;
    expect(new Set(["More search clicks", "More visitors", "Improve bookings", "Clearer menus"].map(next)).size).toBe(4);
    const measured = productStart(clicks(daily(28, () => 10)), [], now, null);
    expect(measured.access).toBeNull();
  });
});
