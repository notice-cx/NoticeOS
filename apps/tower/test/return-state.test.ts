// The stored half of a return visit: reading it back, one change at a time, and
// how a reminder finds its decision again.

import { describe, expect, it } from "vitest";
import { EMPTY_RETURN_STATE, REMINDER_LIMIT, REMINDER_MAX_DAYS, RETURN_STATE_PATH, applyReturnChange, decisionKey, parseReturnChange, parseReturnState, remindAt, setAside,
  type ReturnState } from "@shared/return-state";
import { PERSON_RETURN_PREFERENCE_PATH } from "../../../scripts/workspace-operations.mjs";
import { CHOICES, item } from "./tasks-next-fixtures";

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const DAY = 86_400_000;
const at = (days: number) => new Date(NOW + days * DAY).toISOString();
const key = (index: number) => index.toString(16).padStart(14, "0");
const state = (over: Partial<ReturnState> = {}): ReturnState => ({ ...EMPTY_RETURN_STATE, ...over });
const after = (before: ReturnState, change: Parameters<typeof applyReturnChange>[1]) => applyReturnChange(before, change, NOW) as ReturnState;

it("the browser asks the path the server admits", () => expect(RETURN_STATE_PATH).toBe(PERSON_RETURN_PREFERENCE_PATH));

describe("one change", () => {
  it("moves the last visit forward only, and never past now", () => {
    expect(after(state(), { seen: at(-1) }).seenAt).toBe(at(-1));
    expect(after(state({ seenAt: at(-1) }), { seen: at(-5) }).seenAt).toBe(at(-1));
    expect(after(state({ seenAt: at(-1) }), { seen: at(3) }).seenAt).toBe(at(0));
  });
  it("adds, moves and ends one reminder and leaves the others and the visit alone", () => {
    const one = after(state({ seenAt: at(-1) }), { remind: { item: key(1), until: at(1) } });
    const two = after(one, { remind: { item: key(2), until: at(3) } });
    const moved = after(two, { remind: { item: key(1), until: at(7) } });
    expect(moved).toEqual({ seenAt: at(-1), reminders: [{ item: key(2), until: at(3) }, { item: key(1), until: at(7) }] });
    expect(after(moved, { forget: key(2) }).reminders).toEqual([{ item: key(1), until: at(7) }]);
    expect(after(moved, { seen: at(0) }).reminders).toEqual(moved.reminders);
  });
  it("refuses a time that is past or too far, and one reminder too many", () => {
    for (const days of [0, -1, REMINDER_MAX_DAYS + 1]) {
      expect(applyReturnChange(state(), { remind: { item: key(1), until: at(days) } }, NOW)).toBe("reminder_time");
    }
    const full = state({ reminders: Array.from({ length: REMINDER_LIMIT }, (_, index) => ({ item: key(index), until: at(2) })) });
    expect(applyReturnChange(full, { remind: { item: key(99), until: at(1) } }, NOW)).toBe("reminder_limit");
    // One that is already kept can still move, and one that came due gives way.
    expect(after(full, { remind: { item: key(3), until: at(5) } }).reminders).toHaveLength(REMINDER_LIMIT);
    const due = state({ reminders: full.reminders.with(0, { item: key(0), until: at(-2) }) });
    expect(after(due, { remind: { item: key(99), until: at(1) } }).reminders.map((row) => row.item)).not.toContain(key(0));
  });
  it("fits the stored value's 2 KiB when full", () => {
    const full = state({ seenAt: at(-1), reminders: Array.from({ length: REMINDER_LIMIT }, (_, index) => ({ item: key(index), until: at(2) })) });
    // Indented, it is longer than the spaced text Postgres measures.
    expect(JSON.stringify(full, null, 1).length).toBeLessThan(2048);
  });
});

it.each([null, [], {}, { seenAt: "yesterday", reminders: [] }, { seenAt: null }, { seenAt: null, reminders: [{ item: "x", until: at(1) }] }])(
  "does not read %j as a stored state", (value) => expect(parseReturnState(value)).toBeNull());
it.each([null, {}, { seen: "soon" }, { seen: at(0), forget: key(1) }, { remind: { item: key(1) } }, { remind: { item: "md-1", until: at(1) } }, { forget: 3 }])(
  "does not read %j as a change", (value) => expect(parseReturnChange(value)).toBeNull());

describe("a reminder and its decision", () => {
  const ask = { asset: "meadow.example", item: item({ id: "md-c1", title: "Pick the day", choices: CHOICES }) };
  it("keeps to the decision through comments, and shows it again when the question changes", () => {
    const stored = decisionKey(ask);
    expect(stored).toMatch(/^[0-9a-f]{14}$/u);
    expect(decisionKey({ ...ask, item: { ...ask.item, updatedAt: at(0) } as typeof ask.item })).toBe(stored);
    for (const change of [{ title: "Pick the hour" }, { priority: 0 }, { choices: { ...CHOICES, question: "Which hour?" } }]) {
      expect(decisionKey({ ...ask, item: { ...ask.item, ...change } })).not.toBe(stored);
    }
    expect(decisionKey({ ...ask, asset: "other.example" })).not.toBe(stored);
  });
  it("hides it until the time, then says it was asked for; an answered one matches nothing", () => {
    const other = { asset: "meadow.example", item: item({ id: "md-a1" }) };
    const reminders = [{ item: decisionKey(ask), until: at(1) }, { item: key(7), until: at(2) }];
    expect(setAside([ask, other], reminders, NOW)).toMatchObject({ shown: [other], aside: [{ row: ask, until: at(1) }] });
    const later = setAside([ask, other], reminders, NOW + 2 * DAY);
    expect(later.shown).toEqual([ask, other]);
    expect([...later.due]).toEqual([decisionKey(ask)]);
  });
  it("comes back at 9 in the morning on the reader's clock", () => {
    const back = new Date(remindAt(3, NOW));
    expect([back.getHours(), back.getMinutes(), Math.round((back.getTime() - NOW) / DAY)]).toEqual([9, 0, 3]);
  });
});
