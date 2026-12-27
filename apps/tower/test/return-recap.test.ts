// What a person who comes back to a busy portfolio is told, for four absences:
// quiet, urgent, stale and two weeks. The recap is worked out from the newest
// reads alone, so whatever was resolved while they were away is not in it.

import { describe, expect, it } from "vitest";
import { alertsInHand, interrupts, measurementsRunning, readThrough, returnRecap, taskReading, visitToSave, whatContinues, whyFirst,
  type DecisionRow, type ProblemRow, type RecapInputs, type RecapProduct } from "@shared/return-recap";
import { emptyWorkHistory, type WorkItem, type WorkPayload, type WorkProject } from "@shared/work";
import { item, payload, project } from "./tasks-next-fixtures";

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const day = (daysAgo: number) => ago(daysAgo * DAY).slice(0, 10);

const daily = (closes: Record<number, number>, days = 30) => ({ ...emptyWorkHistory(),
  closed: Array.from({ length: days }, (_, index) => ({ t: day(days - 1 - index), v: closes[days - 1 - index] ?? 0 })) });

/** Sixteen products: agents at work in most, checks running in some, three
 * requests that were already open a month ago. */
function portfolio(change: (projects: WorkProject[]) => void = () => {}): WorkPayload {
  const projects = Array.from({ length: 16 }, (_, index) => project({
    asset: `product-${index}.example`, name: `Product ${index}`, prefix: `p${index}`, history: daily({}),
    counts: { open: 4, highPriority: 0, ready: 1, inProgress: index < 12 ? 1 : 0, blocked: 0, closedRecent: 0, deferred: 0, waiting: index < 3 ? 1 : 0 },
    waiting: index < 3 ? [item({ id: `p${index}-ask`, title: `Question ${index}`, createdAt: ago(30 * DAY), updatedAt: ago((20 - index) * DAY), dependencies: [] })] : [],
    inProgress: index < 12 ? [item({ id: `p${index}-work`, title: `Work ${index}`, status: "in_progress", assignee: "agent", dependencies: [] })] : [],
    blocked: [],
  }));
  change(projects);
  return { ...payload(projects), capturedAt: ago(30_000) };
}
const products = (change: (list: RecapProduct[]) => void = () => {}): RecapProduct[] => {
  const list = Array.from({ length: 16 }, (_, index): RecapProduct => ({ id: `product-${index}.example`, displayName: `Product ${index}`, status: "live",
    watches: index < 2 ? { open: 1, openChecks: [{ nextCheckDate: day(-5 - index), finalCheckDate: day(-20) }], latest: null } : { open: 0, latest: null } }));
  change(list);
  return list;
};
const asked = (work: WorkPayload): DecisionRow[] => work.projects.flatMap((entry) => entry.ok ? entry.waiting.map((request) => ({ item: request, asset: entry.asset, project: entry.name })) : []);
function inputs(over: Partial<RecapInputs> = {}): RecapInputs {
  const work = over.work ?? portfolio();
  return { seenAt: ago(3 * DAY), nowMs: NOW, work, workFailed: false, products: products(), productsAt: ago(20_000), productsFailed: false,
    problems: [], decisions: asked(work), asideCount: 0, ...over };
}
const closed = (id: string, ms: number, over: Partial<WorkItem> = {}) => item({ id, title: `Closed ${id}`, status: "closed", closedAt: ago(ms), ...over });
const problem = (over: Partial<ProblemRow> = {}): ProblemRow => ({ key: "alert-1", severity: "error", site: "Product 4", line: "Clicks down 40%",
  since: ago(2 * HOUR), conditions: ["open-flags"], flagId: 1, ...over });

describe("four absences from sixteen products", () => {
  it("quiet: says nothing changed, and still what is measured and open", () => {
    const recap = returnRecap(inputs())!;
    expect(recap.quiet).toBe(true);
    expect(recap.gaps).toEqual([]);
    expect(recap.measuring.map((row) => row.product)).toEqual(["Product 0", "Product 1"]);
    expect(recap.decisions).toMatchObject({ total: 3, rows: [{ isNew: false }, { isNew: false }, { isNew: false }] });
  });

  it("urgent: lists a problem that began since and is still open, not one that was open before", () => {
    const recap = returnRecap(inputs({ problems: [problem(), problem({ key: "alert-2", flagId: 2, since: ago(10 * DAY) }), problem({ key: "source-x", since: null })] }))!;
    expect(recap.quiet).toBe(false);
    expect(recap.changed.problems.map((row) => row.key)).toEqual(["alert-1"]);
  });

  it.each([
    ["an old read", { work: { ...portfolio(), capturedAt: ago(2 * DAY) } }, { kind: "tasks", reading: "stale", asOf: ago(2 * DAY) }],
    ["a failed read", { workFailed: true }, { kind: "tasks", reading: "failed", asOf: ago(30_000) }],
    ["no read ever", { work: { ...payload([]), capturedAt: null } }, { kind: "tasks", reading: "never", asOf: null }],
    ["a failed product read", { productsFailed: true }, { kind: "products", asOf: ago(20_000) }],
  ] as const)("stale: %s is named, never passed off as nothing changed", (_name, over, gap) => {
    const recap = returnRecap(inputs(over))!;
    expect(recap.gaps).toEqual([gap]);
  });

  it("stale: a project that could not be read is named and keeps the recap open", () => {
    const work = portfolio((projects) => { projects[5] = project({ name: "Product 5", ok: false }); });
    const recap = returnRecap(inputs({ work: { ...work, refusedProjects: ["Private"] } }))!;
    expect(recap.gaps).toEqual([{ kind: "projects", names: ["Private", "Product 5"] }]);
    expect(recap.quiet).toBe(false);
  });

  it("two weeks: counts every close the daily counts hold, lists the newest and groups the rest", () => {
    const work = portfolio((projects) => {
      Object.assign(projects[0]!, { history: daily({ 13: 4, 9: 3, 2: 2 }), recentlyClosed: [closed("a", 2 * DAY), closed("b", 2 * DAY, { resolution: "wont-do" })],
        recentWork: [{ kind: "chosen", taskId: "p0-old", title: "Which plan?", by: "sam", model: null, at: ago(5 * DAY), evidence: null, label: "Monthly" }] });
      projects[0]!.counts.closedRecent = 2;
      projects[1]!.waiting.push(item({ id: "p1-new", title: "New question", createdAt: ago(3 * DAY) }));
      projects[1]!.counts.waiting = 2;
    });
    const recap = returnRecap(inputs({ seenAt: ago(14 * DAY), work, products: products((list) => {
      list[2]!.watches = { open: 0, latest: { id: "w1", ref: "New headline", outcome: "ship_confirmed", nextCheckDate: null, closedAt: ago(6 * DAY) } };
      list[3]!.watches = { open: 0, latest: { id: "w2", ref: "Older test", outcome: "inconclusive", nextCheckDate: null, closedAt: ago(20 * DAY) } };
    }) }))!;
    expect(recap.changed).toMatchObject({ closedCount: 9, closedExact: true, answered: [{ id: "p0-old", label: "Monthly", by: "sam" }],
      ended: [{ product: "Product 2", outcome: "ship_confirmed" }] });
    expect(recap.changed.closed.map((row) => [row.id, row.resolution])).toEqual([["a", undefined], ["b", "wont-do"]]);
    expect(recap.decisions!.rows.filter((row) => row.isNew).map((row) => row.item.id)).toEqual(["p1-new"]);
    expect(recap.quiet).toBe(false);
  });

  it("two weeks: says at least when a day is uncounted or tasks closed on the day of the visit", () => {
    const some = (history: WorkProject["history"]) => returnRecap(inputs({ seenAt: ago(14 * DAY),
      work: portfolio((projects) => { projects[0]!.history = history; }) }))!;
    expect(some(daily({ 14: 5, 3: 2 })).changed).toMatchObject({ closedCount: 2, closedExact: false });
    expect(some(daily({ 3: 2 }, 10)).changed).toMatchObject({ closedCount: 2, closedExact: false });
    // Nothing counted, and the read cannot say nothing closed.
    expect(some(daily({ 14: 5 }))).toMatchObject({ gaps: [{ kind: "closes" }], changed: { closedCount: 0 } });
  });
});

describe("the closed count inside the read's own week", () => {
  const with5 = (closedRecent: number, ages: number[]) => portfolio((projects) => {
    projects[0]!.recentlyClosed = ages.map((ms, index) => closed(`c${index}`, ms));
    projects[0]!.counts.closedRecent = closedRecent;
    projects[0]!.history = emptyWorkHistory();
  });
  it("is exact when the list reaches back past the visit, or holds the whole week", () => {
    expect(returnRecap(inputs({ work: with5(40, [HOUR, 2 * DAY, 4 * DAY]) }))!.changed).toMatchObject({ closedCount: 2, closedExact: true });
    expect(returnRecap(inputs({ work: with5(2, [HOUR, 2 * DAY]) }))!.changed).toMatchObject({ closedCount: 2, closedExact: true });
  });
  it("is a lower bound when more closed than the list carries", () => {
    expect(returnRecap(inputs({ work: with5(40, [HOUR, 2 * HOUR]) }))!.changed).toMatchObject({ closedCount: 2, closedExact: false });
  });
});

describe("what counts as a visit", () => {
  it("gives no recap on a first visit or within four hours", () => {
    expect(returnRecap(inputs({ seenAt: null }))).toBeNull();
    expect(returnRecap(inputs({ seenAt: ago(4 * HOUR - 1) }))).toBeNull();
    expect(returnRecap(inputs({ seenAt: ago(4 * HOUR) }))).not.toBeNull();
  });
  it("waits for the person to mark a recap that lists something, and moves with use otherwise", () => {
    const through = ago(30_000);
    const news = returnRecap(inputs({ problems: [problem()] }))!;
    expect(visitToSave(news.since, through, news)).toBeNull();
    expect(visitToSave(ago(3 * DAY), through, returnRecap(inputs()))).toBe(through);
    expect(visitToSave(null, through, null)).toBe(through);
    expect(visitToSave(ago(20 * 60_000), through, null)).toBeNull();
    expect(visitToSave(ago(2 * HOUR), null, null)).toBeNull();
  });
  it("never reaches past what the oldest read could show", () => {
    const work = portfolio();
    const productsAt = ago(20_000);
    expect(readThrough({ work, workFailed: false, productsAt })).toBe(work.capturedAt);
    expect(readThrough({ work: { ...work, capturedAt: ago(9 * DAY) }, workFailed: false, productsAt })).toBe(ago(9 * DAY));
    expect(readThrough({ work: { ...work, capturedAt: null }, workFailed: false, productsAt })).toBe(productsAt);
    expect(readThrough({ work: undefined, workFailed: true, productsAt })).toBeNull();
  });
});

describe("what continues while a decision waits", () => {
  const waits = (on: string) => [{ id: on, type: "blocks", status: "open" }];
  const work = portfolio((projects) => {
    const [first, second] = [projects[0]!, projects[1]!];
    first.blocked = [item({ id: "p0-a", title: "Build it", status: "blocked", dependencies: waits("p0-ask") }),
      item({ id: "p0-b", title: "Announce it", status: "blocked", dependencies: waits("p0-a") })];
    first.counts.blocked = 2;
    first.inProgress.push(item({ id: "p0-held", title: "Half done", status: "in_progress", dependencies: waits("p0-ask") }));
    first.counts.inProgress = 2;
    // Waits for another open question, so it is not said to continue either.
    second.inProgress = [item({ id: "p1-held", title: "Waits for question 1", status: "in_progress", dependencies: waits("p1-ask") })];
    projects[2]!.inProgress = [item({ id: "p2-old", title: "No links recorded", status: "in_progress" })];
    projects[3]!.counts.inProgress = 14;
  });
  const open = asked(work);

  it("lists what the answer holds up, through other tasks too, and only work no question holds", () => {
    const left = whatContinues(work, open, [open[0]!]);
    expect(left.held.map((task) => task.id).sort()).toEqual(["p0-a", "p0-b", "p0-held"]);
    expect(left.heldWhole).toBe(true);
    expect(left.running.map((task) => task.id)).toEqual(Array.from({ length: 9 }, (_, index) => `p${index + 3}-work`).toSpliced(0, 0, "p0-work"));
    expect(left.runningUnlisted).toBe(13);
    expect(left.unclear.map((task) => task.id)).toEqual(["p2-old"]);
  });
  it("does not count a closed blocker or a plain relation", () => {
    const loose = portfolio((projects) => {
      projects[0]!.blocked = [item({ id: "x", dependencies: [{ id: "p0-ask", type: "related", status: "open" }] }),
        item({ id: "y", dependencies: [{ id: "p0-ask", type: "blocks", status: "closed" }] })];
    });
    expect(whatContinues(loose, asked(loose), [asked(loose)[0]!]).held).toEqual([]);
  });
  it("says when the read lists only some held tasks, or none of their links", () => {
    const cut = portfolio((projects) => {
      projects[0]!.blocked = [item({ id: "x", dependencies: waits("p0-ask") })];
      projects[0]!.counts.blocked = 30;
      projects[1]!.blocked = undefined;
    });
    const rows = asked(cut);
    expect(whatContinues(cut, rows, [rows[0]!]).heldWhole).toBe(false);
    expect(whatContinues(cut, rows, [rows[1]!]).heldWhole).toBeNull();
    expect(whatContinues(cut, rows, rows).heldWhole).toBeNull();
  });
});

describe("the order and the interruption", () => {
  const row = (over: Partial<WorkItem>): DecisionRow => ({ asset: "a.example", project: "A", item: item(over) });
  it("names the rule that put a decision first, or none", () => {
    expect(whyFirst([row({ issueType: "gate" }), row({})])).toMatch(/approvals/u);
    expect(whyFirst([row({ priority: 0 }), row({ priority: 2 })])).toMatch(/highest priority/u);
    expect(whyFirst([row({ updatedAt: ago(9 * DAY) }), row({ updatedAt: ago(DAY) })])).toMatch(/longest/u);
    expect(whyFirst([row({}), row({})])).toBeNull();
    expect(whyFirst([row({})])).toBeNull();
  });
  it("interrupts only for a failing thing nobody is on", () => {
    const none = new Set<number>();
    expect(interrupts(problem(), none)).toBe(true);
    expect(interrupts(problem(), new Set([1]))).toBe(false);
    expect(interrupts(problem({ conditions: ["open-flags", "rollback-failure"] }), new Set([1]))).toBe(true);
    expect(interrupts(problem({ severity: "warn" }), none)).toBe(false);
    expect(interrupts(problem({ key: "review-product-4.example", flagId: undefined, conditions: [] }), none)).toBe(false);
    expect(interrupts(problem({ key: "source-google", flagId: undefined, conditions: ["signal-freshness"] }), none)).toBe(true);
  });
  it("counts an alert as in hand only while its task is claimed, in progress and unblocked", () => {
    const task = (over: Partial<WorkItem>) => portfolio((projects) => { projects[0]!.inProgress = [item({ id: "fix", status: "in_progress", assignee: "agent", dependencies: [], ...over })]; });
    const alert = { id: 1, handoffTasks: [{ kind: "alert", key: "k", taskId: "fix", status: "open", closedAt: null }] } as unknown as Parameters<typeof alertsInHand>[0][number];
    expect([...alertsInHand([alert], task({}))]).toEqual([1]);
    expect([...alertsInHand([alert], task({ assignee: null }))]).toEqual([]);
    expect([...alertsInHand([alert], task({ dependencies: [{ id: "p0-ask", type: "blocks", status: "open" }] }))]).toEqual([]);
    expect([...alertsInHand([alert], task({ id: "other" }))]).toEqual([]);
    expect([...alertsInHand([{ ...alert, members: [{}, {}] } as typeof alert], task({}))]).toEqual([]);
  });
});

it("puts an overdue check first and leaves out retired products", () => {
  const rows = measurementsRunning(products((list) => {
    list[6]!.watches = { open: 2, openChecks: [{ nextCheckDate: day(3), finalCheckDate: day(1) }, { nextCheckDate: day(-2) }], latest: null };
    list[7]!.watches = { open: 1, latest: null };
    list[0]!.status = "retired" as RecapProduct["status"];
  }), NOW);
  expect(rows.map((row) => [row.product, row.checks.overdue, row.timing?.state ?? null])).toEqual([["Product 6", 1, "overdue"], ["Product 1", 0, "timely"], ["Product 7", 0, null]]);
});

it("reads the task snapshot's age as Home does", () => {
  const work = portfolio();
  expect([taskReading(work, false, NOW), taskReading(work, true, NOW), taskReading(undefined, false, NOW),
    taskReading({ ...work, capturedAt: ago(HOUR) }, false, NOW), taskReading({ ...work, capturedAt: ago(-HOUR) }, false, NOW)])
    .toEqual(["current", "failed", "never", "stale", "stale"]);
});
