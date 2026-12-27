// @vitest-environment node
import { beforeEach, expect, it } from "vitest";
import { activeChoices, EMPTY_PLAN, firstInPlan, isImprovement, offeredUnderPlan, placeChanges, planOrder, planView, planWeek,
  productChoices, readPlanDocument, revisePlan, type PlanChange, type WeeklyPlan } from "../shared/weekly-plan";
import { handleWeeklyPlanRequest, loadWeeklyPlan, writeWeeklyPlan } from "../worker/weekly-plan";
import { createTestStore, type TestStore } from "./postgres-store";
import { addSites } from "./sites";

it("ends a week at midnight on the installation's clock, also when the clocks change", () => {
  expect(planWeek(new Date("2026-12-24T12:00:00Z"), "UTC")).toEqual({ week: "2026-12-21", revisit: "2026-12-28", until: "2026-12-28T00:00:00.000Z" });
  // Still Sunday in New York while UTC is already on Monday.
  expect(planWeek(new Date("2026-12-28T03:00:00Z"), "America/New_York")).toMatchObject({ week: "2026-12-21", until: "2026-12-28T05:00:00.000Z" });
  expect(planWeek(new Date("2026-10-23T12:00:00Z"), "Europe/London")).toMatchObject({ week: "2026-10-19", until: "2026-10-26T00:00:00.000Z" });
  expect(planWeek(new Date("2026-03-25T12:00:00Z"), "Europe/London")).toMatchObject({ week: "2026-03-23", until: "2026-03-29T23:00:00.000Z" });
});

const span = planWeek(new Date("2026-12-24T12:00:00Z"), "UTC");
const added = (id: string) => id === "gone.example" ? undefined : "2026-01-01T00:00:00.000Z";
function follow(changes: PlanChange[]) {
  let document = EMPTY_PLAN;
  const plans: WeeklyPlan[] = [];
  for (const [index, change] of changes.entries()) {
    document = revisePlan(document, change, span.week, index + 1, added)!;
    plans.push(planView(document, span, index + 1, added));
  }
  return plans;
}

it("stops every choice at the end of the week and gives a portfolio comparison only what counts", () => {
  const plan = follow([{ productId: "trail.example", choice: "focus", task: "tn-1" }, { productId: "paper.example", choice: "hold" }]).at(-1)!;
  const last = Date.parse(span.until) - 1;
  expect(productChoices(plan, last)).toEqual([
    { productId: "trail.example", choice: "focus", until: span.until }, { productId: "paper.example", choice: "hold", until: span.until }]);
  expect(activeChoices(plan, last + 1)).toEqual([]);
  expect(productChoices(undefined, last)).toEqual([]);
});

it("moves the first improvement with the choice and only leaves out held and stopped products", () => {
  const products = ["a", "b", "c", "d"].map(productId => ({ productId, title: productId === "d" ? null : productId }));
  expect(firstInPlan(products, [])?.productId).toBe("a");
  const choices = [{ productId: "c", choice: "focus" as const }, { productId: "a", choice: "stop" as const }];
  expect(planOrder(products, choices).map(item => item.productId)).toEqual(["c", "b", "d", "a"]);
  expect(firstInPlan(products, choices)?.productId).toBe("c");
  expect(firstInPlan(products, [{ productId: "d", choice: "focus" }])?.productId).toBe("a");
  expect(firstInPlan(products, ["a", "b", "c"].map(productId => ({ productId, choice: "hold" as const })))).toBeNull();
});

it("never treats fixes, upkeep, approvals, top priority or unclear work as an improvement that can wait", () => {
  const item = (issueType: string, changeClass: "feature" | "maintenance" | null = null, priority = 2) =>
    isImprovement({ issueType, priority, changeClass: changeClass as never });
  expect([item("feature"), item("task", "feature")]).toEqual([true, true]);
  expect([item("bug"), item("chore"), item("gate"), item("task"), item("task", "maintenance"), item("bug", "feature"),
    item("feature", null, 0), item("something-new")]).toEqual(Array(8).fill(false));
});

it("withholds only improvements, whatever is chosen", () => {
  const offered = (choice: "focus" | "hold" | "stop" | undefined, risk = false) =>
    (["protect", "check", "prepare", "wait"] as const).filter(mode => offeredUnderPlan({ mode }, risk, choice));
  const everything = ["protect", "check", "prepare", "wait"];
  expect([offered(undefined), offered("focus"), offered("hold", true), offered("stop", true)]).toEqual(Array(4).fill(everything));
  expect(offered("hold")).toEqual(["protect", "check", "wait"]);
  expect(offered("stop")).toEqual(["protect", "wait"]);
});

it("names every place in Next after its own revision, so taking one back never reaches a later one", () => {
  const plans = follow([
    { productId: "trail.example", choice: "focus", task: "tn-1" },
    { productId: "paper.example", choice: "hold" },
    { productId: "trail.example", choice: "stop" },
    { undo: true },
  ]);
  const place = (revision: number) => ({ productId: "trail.example", task: "tn-1", source: `Weekly review 2026-12-21 r${revision}` });
  expect(placeChanges(undefined, plans[0]!)).toEqual({ add: [place(1)], remove: [] });
  expect(placeChanges(plans[0], plans[1]!)).toEqual({ add: [], remove: [] });
  expect(placeChanges(plans[1], plans[2]!)).toEqual({ add: [], remove: [place(1)] });
  expect(placeChanges(plans[2], plans[3]!)).toEqual({ add: [place(4)], remove: [place(1)] });
  expect(plans[3]).toMatchObject({ canUndo: false, mayPublish: false });
  expect(plans[3]!.choices.map(item => [item.productId, item.choice])).toEqual([["paper.example", "hold"], ["trail.example", "focus"]]);
});

it("reads a damaged choice as no choice", () => {
  const good = { productId: "trail.example", createdAt: added("trail.example"), choice: "hold" };
  expect(readPlanDocument({ choices: [good, { ...good, choice: "publish" }, { ...good, choice: "focus", task: "tn-1" }, null], undo: { productId: 4 } }))
    .toEqual({ choices: [good], released: [], undo: null });
  expect(readPlanDocument("nonsense")).toEqual(EMPTY_PLAN);
});

let db: TestStore;
const now = new Date("2026-12-28T03:00:00Z");
beforeEach(async () => {
  db = await createTestStore();
  await addSites(db, [
    { id: "root-os", domain: null, displayName: "System", status: "live", isOs: 1 },
    { id: "trail.example", displayName: "Trail Notes", status: "live", createdAt: "2026-07-01T00:00:00.000Z" },
    { id: "paper.example", displayName: "Pinwell", status: "live", createdAt: "2026-07-01T00:00:00.000Z" },
    { id: "old.example", displayName: "Old", status: "retired", createdAt: "2026-07-01T00:00:00.000Z" },
  ]);
});
const request = (body: unknown, headers: Record<string, string> = {}) => new Request("https://tower.example.com/api/weekly-plan", {
  method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const save = async (body: unknown, at = now) => {
  const response = await writeWeeklyPlan(request(body), db.call, "UTC", "person-1", at);
  return { status: response.status, body: await response.json() as WeeklyPlan & { error?: string } };
};

it("keeps one plan a week on the saved time zone and refuses a stale or finished one", async () => {
  await db.call.write(tx => tx.execute(`INSERT INTO noticeos.config_documents (workspace_id, document_key, body, version, updated_at)
    VALUES ($1, 'constants', '{"os_time_zone":"America/New_York"}', 1, now())
    ON CONFLICT (workspace_id, document_key) DO UPDATE SET body = excluded.body`, [tx.workspaceId]));
  const change = { week: "2026-12-21", productId: "trail.example", choice: "focus", task: "tn-1" };
  expect(await save({ ...change, week: "2026-12-28", expect: 0 })).toMatchObject({ status: 409, body: { error: "week_ended" } });
  expect(await save({ ...change, expect: 0 })).toMatchObject({ status: 200, body: { version: 1, until: "2026-12-28T05:00:00.000Z", mayPublish: false } });
  expect(await save({ ...change, choice: "stop", task: undefined, expect: 0 })).toMatchObject({ status: 409, body: { error: "plan_changed" } });
  expect((await loadWeeklyPlan(db.call, now, "America/New_York")).choices).toEqual([{ productId: "trail.example", choice: "focus", until: "2026-12-28T05:00:00.000Z",
    place: { productId: "trail.example", task: "tn-1", source: "Weekly review 2026-12-21 r1" } }]);
  // The new week starts with a plan of its own.
  expect(await loadWeeklyPlan(db.call, new Date("2026-12-28T06:00:00Z"), "America/New_York"))
    .toMatchObject({ week: "2026-12-28", version: 0, choices: [], canUndo: false });
});

it("undoes the last change once, for whoever opens the plan next", async () => {
  const week = "2026-12-28";
  await save({ week, expect: 0, productId: "trail.example", choice: "hold" });
  await save({ week, expect: 1, productId: "trail.example", choice: null });
  expect(await loadWeeklyPlan(db.call, now, "UTC")).toMatchObject({ choices: [], canUndo: true, version: 2 });
  expect((await save({ week, expect: 2, undo: true })).body).toMatchObject({ choices: [{ productId: "trail.example", choice: "hold" }], canUndo: false, version: 3 });
  expect(await save({ week, expect: 3, undo: true })).toMatchObject({ status: 409, body: { error: "nothing_to_undo" } });
});

it("plans only current products, and one added again starts without a choice", async () => {
  const week = "2026-12-28";
  for (const productId of ["old.example", "root-os", "missing.example"]) {
    expect(await save({ week, expect: 0, productId, choice: "focus" })).toMatchObject({ status: 404 });
  }
  await save({ week, expect: 0, productId: "trail.example", choice: "stop" });
  // As if the choice had been saved for an earlier product at this address.
  await db.call.write(tx => tx.execute(`UPDATE noticeos.config_documents SET body = replace(body::text, '2026-07-01', '2026-06-01')::json
    WHERE workspace_id = $1 AND document_key = 'weekly-plan-2026-12-28'`, [tx.workspaceId]));
  expect((await loadWeeklyPlan(db.call, now, "UTC")).choices).toEqual([]);
  expect((await save({ week, expect: 1, productId: "paper.example", choice: "hold" })).body.choices).toMatchObject([{ productId: "paper.example" }]);
});

it.each([
  [{ expect: 0, choice: "publish" }], [{ expect: 0, choice: "hold", task: "tn-1" }], [{ expect: 0, choice: "focus", task: "not a task" }],
  [{ expect: -1, choice: "hold" }], [{ expect: 0, undo: true, choice: "hold" }], [{ expect: 0 }],
])("refuses %j", async body => {
  expect(await save({ week: "2026-12-28", productId: "trail.example", ...body })).toMatchObject({ status: 422 });
});

it("saves on an installation without sign-in, and refuses another site's page", async () => {
  const { week } = planWeek(new Date(), "UTC");
  const send = (init: Request) => handleWeeklyPlanRequest(init, new URL(init.url), db.call, "UTC");
  const body = { week, expect: 0, productId: "trail.example", choice: "hold" };
  expect((await send(request(body, { origin: "https://other.example" }))).status).toBe(403);
  expect((await send(new Request("https://tower.example.com/api/weekly-plan"))).status).toBe(405);
  expect((await send(request(body))).status).toBe(200);
  expect((await loadWeeklyPlan(db.call, new Date(), "UTC")).choices).toMatchObject([{ productId: "trail.example", choice: "hold" }]);
});
