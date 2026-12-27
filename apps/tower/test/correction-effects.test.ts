import { expect, it } from "vitest";
import { appliesTo, describeWork, namedAudiences, pauseConflicts, queuedTasks, type QueuedTask } from "@shared/correction-effects";
import {
  activeCorrection, correctionEnd, isCorrection, isCorrectionInput, MAX_NOTE, recordCorrection, type Correction,
} from "@shared/product-goal";
import { everyTabPayload } from "./asset-detail-fixture";

const now = Date.parse("2026-07-05T12:00:00Z");
const DAY = 86_400_000;
const task = (taskId: string, fields: Partial<QueuedTask> = {}): QueuedTask =>
  ({ taskId, title: taskId, audiences: [], concern: "improvement", ...fields });
const ids = (list: readonly { taskId: string }[]) => list.map(({ taskId }) => taskId);

it("pauses only work for the corrected audience and says why", () => {
  const queue = [
    task("phones", { audiences: ["People on phones"] }),
    task("returning", { audiences: ["Returning visitors"] }),
    task("computers", { audiences: ["People on computers"] }),
    task("both", { audiences: ["People on phones", "People on computers"] }),
    task("anyone"),
  ];
  const { paused, continuing } = pauseConflicts({ audience: "People on phones", reason: "measurement" }, queue);
  expect(ids(paused)).toEqual(["phones", "both", "anyone"]);
  expect(ids(continuing)).toEqual(["returning", "computers"]);
  expect(paused[0]!.why).toMatch(/count looks wrong/u);
  expect(paused[0]!.why).not.toMatch(/doesn’t say/u);
  expect(paused[2]!.why).toMatch(/doesn’t say who it affects.*people on phones/u);
  expect(ids(pauseConflicts({ audience: "Everyone", reason: "timing" }, queue).paused)).toEqual(ids(queue));
});

it("never pauses a current customer problem, or a check the correction agrees with", () => {
  const queue = [task("incident", { concern: "harm" }), task("report", { concern: "risk" }), task("idea"), task("unknown", { concern: null })];
  expect(ids(pauseConflicts({ audience: "Everyone", reason: "obstacle" }, queue).paused)).toEqual(["idea", "unknown"]);
  expect(ids(pauseConflicts({ audience: "Everyone", reason: "measurement" }, queue).paused)).toEqual(["report", "idea", "unknown"]);
  expect(pauseConflicts(null, queue)).toEqual({ paused: [], continuing: queue });
});

it("ends on the chosen date, keeps seven days for a correction saved without one, and stops when undone", () => {
  const input = { audience: "Everyone", reason: "timing", previous: "Earlier check" } as const;
  for (const days of [1, 7, 30, 90] as const) {
    const entry = recordCorrection({ ...input, days }, now);
    expect(activeCorrection([entry], now + days * DAY - 1)).toMatchObject({ reason: "timing" });
    expect(activeCorrection([entry], now + days * DAY)).toBeNull();
  }
  const earlier: Correction = { ...input, at: now };
  expect(correctionEnd(earlier)).toBe(now + 7 * DAY);
  expect(activeCorrection([earlier], now + 7 * DAY)).toBeNull();
  const undo = recordCorrection({ ...input, reason: null, days: 90, note: "ignored" }, now + 1);
  expect(undo).toEqual({ ...input, reason: null, at: now + 1 });
  expect(activeCorrection([recordCorrection(input, now), undo], now + 2)).toBeNull();
});

it("accepts a note and a listed length, and refuses dates, permissions or anything else", () => {
  const input = { audience: "Everyone", reason: "timing", previous: "Earlier check" };
  expect(isCorrectionInput({ ...input, days: 30, note: "Holiday week" })).toBe(true);
  for (const extra of [{ days: 0 }, { days: 365 }, { days: "7" }, { note: "x".repeat(MAX_NOTE + 1) }, { note: 4 },
    { until: now + DAY }, { at: now }, { mayPublish: true }, { canPublish: true }, { previous: "x".repeat(501) }]) {
    expect(isCorrectionInput({ ...input, ...extra }), JSON.stringify(extra).slice(0, 60)).toBe(false);
  }
  expect(isCorrection({ ...input, until: "soon" })).toBe(false);
  expect(recordCorrection({ audience: "Everyone", reason: "timing", previous: "", note: " One\n two\u0000 " }, now).note).toBe("One two");
});

it("reads who a task is for from the finding or alert it was filed from", () => {
  expect(namedAudiences("Mobile visitors click half as often as desktop")).toEqual(["People on phones", "People on computers"]);
  expect(namedAudiences("Shorten the phone number field")).toEqual([]);
  expect(namedAudiences("Help new customers and repeat visitors")).toEqual(["First-time visitors", "Returning visitors"]);
  expect(appliesTo({ audience: "Returning visitors" }, { audiences: namedAudiences("Improve recipes") })).toBe(true);

  const data = everyTabPayload();
  const finding = data.executive!.items[0]!;
  finding.kind = "recommendation";
  finding.title = "Phone visitors rarely finish";
  finding.scope = { page: "/book" };
  const alert = data.flags.open[0]!;
  data.handoffTasks = [
    { kind: "page", key: "/book", rule: finding.key, taskId: "ex-1", status: "open", closedAt: null },
    { kind: "alert", key: String(alert.id), taskId: "ex-2", status: "open", closedAt: null },
    { kind: "finding", key: finding.key, taskId: "ex-3", status: "closed", closedAt: null },
    { kind: "query", key: "gone from the analysis", taskId: "ex-4", status: "open", closedAt: null },
  ];
  expect(queuedTasks(data)).toMatchObject([
    { taskId: "ex-1", title: finding.title, audiences: ["People on phones"], concern: "improvement" },
    { taskId: "ex-2", concern: "harm" },
    { taskId: "ex-4", title: "gone from the analysis", audiences: [], concern: null },
  ]);
  alert.severity = "warn";
  expect(describeWork(data, { kind: "alert", key: String(alert.id) }).concern).toBe("risk");
  data.handoffTasks = null;
  expect(queuedTasks(data)).toBeNull();
});
