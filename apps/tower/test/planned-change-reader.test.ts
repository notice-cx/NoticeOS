// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MeasuredEffect } from "@noticeos/contract/release-plan";
import { readPortfolioWatches, readWatchWindows } from "../worker/watch-window-reader";
import { storeChange, storeWatchWindow, type StoredWindow } from "./change-rows";
import { createTestStore, type TestStore } from "./postgres-store";
import { addSites } from "./sites";

const SITE = "meadow.example";
const PLAN = { expected_pct: 20, audience: "Every visitor", safety: "Signing up", comparison: { asset: "northwind.example" } };
const span = (start: string, end: string, total: number) => ({ start, end, days: 28, span_days: 28, total, per_day: total / 28 });
const BASELINE = span("2026-05-04", "2026-05-31", 2_800);
const POST = span("2026-06-11", "2026-07-08", 3_640);
const BENEFIT: MeasuredEffect = { method: "comparison", verdict: "benefit", reason: null, pct: 30, low: 26, high: 34, proven: true };

describe("reading a planned change", () => {
  let ctx: TestStore;
  beforeEach(async () => {
    ctx = await createTestStore();
    await addSites(ctx, [SITE, "northwind.example", "pebble.example"].map((id) => ({
      id, displayName: id, status: "live", senseOnly: 0, createdAt: "2026-01-01T00:00:00.000Z",
    })));
  });
  afterEach(() => ctx.close());

  const plan = (over: Partial<StoredWindow> & { id: string }): Promise<void> => storeWatchWindow(ctx.call, {
    asset: SITE, ref: "Shorter signup form", metric: "sessions", registeredAt: "2026-06-01T12:00:00.000Z",
    baselineStart: "2026-05-04", baselineEnd: "2026-05-31", offsets: [7, 28],
    thresholds: JSON.stringify({ ship: { direction: "up", min_delta_pct: 5 }, plan: PLAN }), ...over,
  });
  const reading = (id: string, post: unknown) => ctx.call.write((tx) => tx.execute(
    `INSERT INTO noticeos.watch_window_readings
       (workspace_id, window_id, offset_days, check_date, checked_at, final, baseline, post, delta_pct, pre_change_days)
     VALUES ($1::uuid, $2, 28, '2026-07-08', '2026-07-08T03:30:00Z', true, $3::jsonb, $4::jsonb, 30, 0)`,
    [tx.workspaceId, id, JSON.stringify(BASELINE), JSON.stringify(post)]));

  it("waits without a date, then counts from the deploy, then shows the effect beside the plan", async () => {
    await plan({ id: "plan-a" });
    let [watch] = (await readWatchWindows(ctx.call, SITE)).open;
    expect(watch).toMatchObject({ plan: PLAN, releasedAt: null, waiting: true, nextCheckDate: null, finalCheckDate: null, outcome: null });
    expect(watch).not.toHaveProperty("effect");
    // The product is not being measured yet, so its card has no check.
    expect((await readPortfolioWatches(ctx.call)).get(SITE)).toBeUndefined();

    // Another product's deploy of the same name does not start it.
    await storeChange(ctx.call, { asset: "northwind.example", at: "2026-06-05T09:00:00Z", kind: "deploy", ref: "Shorter signup form" });
    await storeChange(ctx.call, { asset: SITE, at: "2026-06-10T09:00:00Z", kind: "deploy", ref: "Shorter signup form" });
    [watch] = (await readWatchWindows(ctx.call, SITE)).open;
    expect(watch).toMatchObject({ releasedAt: "2026-06-10T09:00:00.000Z", nextCheckDate: "2026-06-17", finalCheckDate: "2026-07-08" });
    expect(watch).not.toHaveProperty("waiting");
    expect((await readPortfolioWatches(ctx.call)).get(SITE)).toEqual({
      open: 1, openChecks: [{ nextCheckDate: "2026-06-17", finalCheckDate: "2026-07-08" }], latest: null,
    });

    await reading("plan-a", { ...POST, evidence: {
      release: { id: 2, at: "2026-06-10T09:00:00.000Z" }, effect: BENEFIT, overlapping: [], others: 1,
      comparison: { baseline: span("2026-05-04", "2026-05-31", 5_600), post: span("2026-06-11", "2026-07-08", 5_610) },
    } });
    await ctx.call.write((tx) => tx.execute(
      `UPDATE noticeos.watch_windows SET status = 'closed', outcome = 'ship_confirmed', closed_at = '2026-07-08T03:30:00Z', last_checked_at = '2026-07-08T03:30:00Z' WHERE window_id = 'plan-a'`, []));
    const [closed] = (await readWatchWindows(ctx.call, SITE)).closed;
    expect(closed).toMatchObject({
      plan: PLAN, releasedAt: "2026-06-10T09:00:00.000Z", outcome: "ship_confirmed", effect: BENEFIT,
      measured: { baseline: BASELINE, post: POST, comparison: { post: { total: 5_610 } }, overlapping: 0, others: 1 },
    });
    // The product's own rise is not offered as the result of a comparison.
    expect(closed).not.toHaveProperty("goalComparison");
    expect((await readPortfolioWatches(ctx.call)).get(SITE)!.latest).toMatchObject({ outcome: "ship_confirmed", effect: BENEFIT });
  });

  it("says a before and after result is not proven, and that a closed check with no reading measured nothing", async () => {
    const asset = "pebble.example";
    const thresholds = JSON.stringify({ ship: { direction: "up", min_delta_pct: 5 } });
    const at = "2026-07-08T03:30:00Z";
    const offsets = [28];
    await plan({ id: "before-after", asset, offsets, thresholds, closed: { outcome: "ship_confirmed", at } });
    await reading("before-after", POST);
    await plan({ id: "thin", asset, offsets, ref: "Thin", thresholds, closed: { outcome: "unmeasurable", at } });
    await reading("thin", { ...POST, days: 3 });
    await plan({ id: "unread", asset, offsets, ref: "Unread", thresholds, closed: { outcome: "unmeasurable", at } });
    const closed = new Map((await readWatchWindows(ctx.call, asset)).closed.map((watch) => [watch.id, watch]));
    expect(closed.get("before-after")).toMatchObject({ outcome: "ship_confirmed", goalComparison: { actualPct: 30, goalPct: 5 },
      effect: { method: "before-after", verdict: "not-proven", reason: "no-comparison", pct: 30, proven: false } });
    // The stored percentage came from three days, so it is not repeated.
    expect(closed.get("thin")!.effect).toMatchObject({ verdict: "not-measured", reason: "source-missing", pct: null });
    expect(closed.get("unread")).not.toHaveProperty("effect");
    for (const watch of closed.values()) expect(watch).not.toHaveProperty("plan");
  });

  it("never lists a plan that was replaced before it shipped", async () => {
    await plan({ id: "plan-old", asset: "northwind.example", ref: "Old plan", closed: { outcome: "unmeasurable", at: "2026-06-02T09:00:00Z" } });
    expect(await readWatchWindows(ctx.call, "northwind.example")).toMatchObject({ open: [], closed: [] });
    expect((await readPortfolioWatches(ctx.call)).get("northwind.example")).toBeUndefined();
  });
});
