// What Home remembers for one person between visits: when they last read it and
// which decisions they asked to see later. A hosted workspace keeps it per
// person, so it follows them to every device; a standalone installation keeps
// it in the browser. It is never task state: a reminder hides a row for the
// person who set it, and the request, its order and its claim stay as they are.

import { SNOOZE_MAX_DAYS } from "./snooze";
import type { WorkItem } from "./work";

/** Where a hosted person's own state is read (GET) and changed (PUT, one
 * `ReturnChange` body). */
export const RETURN_STATE_PATH = "/api/me/preferences/return";

export interface Reminder {
  /** `decisionKey` of the decision that is set aside. */
  item: string;
  /** ISO instant the decision comes back at. */
  until: string;
}

export interface ReturnState {
  /** Everything up to this instant has been read; null before the first visit. */
  seenAt: string | null;
  reminders: readonly Reminder[];
}

export const EMPTY_RETURN_STATE: ReturnState = Object.freeze({ seenAt: null, reminders: Object.freeze([]) });

export type ReturnChange =
  /** The person has read Home up to this instant. */
  | { seen: string }
  | { remind: Reminder }
  /** Ends one reminder, so its decision shows again. */
  | { forget: string };

const DAY_MS = 86_400_000;
/** Reminders kept at once: the stored value is at most 2 KiB. */
export const REMINDER_LIMIT = 20;
/** The furthest a reminder reaches: as far as an alert may be snoozed. */
export const REMINDER_MAX_DAYS = SNOOZE_MAX_DAYS;
/** How long a reminder that came due is remembered, so a person back from two
 * weeks away still sees which decision they had asked for. */
const DUE_KEPT_DAYS = 30;

const ITEM_KEY = /^[0-9a-f]{14}$/u;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function isInstant(value: unknown): value is string {
  return typeof value === "string" && INSTANT.test(value) && Number.isFinite(Date.parse(value));
}
function only(value: Record<string, unknown>, ...keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => key in value);
}
function readReminder(value: unknown): Reminder | null {
  return isRecord(value) && only(value, "item", "until") && typeof value.item === "string" && ITEM_KEY.test(value.item)
    && isInstant(value.until) ? { item: value.item, until: value.until } : null;
}

/** A stored value read back. Null for a value this release cannot read, which
 * is not the same as a person who has never visited. */
export function parseReturnState(value: unknown): ReturnState | null {
  if (!isRecord(value) || !(value.seenAt === null || isInstant(value.seenAt)) || !Array.isArray(value.reminders)) return null;
  const reminders = value.reminders.map(readReminder);
  return reminders.every((reminder) => reminder !== null) ? { seenAt: value.seenAt, reminders } : null;
}

/** One change as a request body carries it, or null for anything else. */
export function parseReturnChange(value: unknown): ReturnChange | null {
  if (!isRecord(value)) return null;
  if (only(value, "seen")) return isInstant(value.seen) ? { seen: value.seen } : null;
  if (only(value, "forget")) return typeof value.forget === "string" && ITEM_KEY.test(value.forget) ? { forget: value.forget } : null;
  if (!only(value, "remind")) return null;
  const remind = readReminder(value.remind);
  return remind ? { remind } : null;
}

export type ReturnRefusal = "reminder_time" | "reminder_limit";

/**
 * The state after one change. Changes from two devices are applied one after
 * the other to the newest state, so neither undoes the other:
 * the last visit only moves forward, never past now, and a reminder is added
 * or ended by itself.
 */
export function applyReturnChange(state: ReturnState, change: ReturnChange, nowMs: number): ReturnState | ReturnRefusal {
  const kept = state.reminders.filter((reminder) => Date.parse(reminder.until) > nowMs - DUE_KEPT_DAYS * DAY_MS);
  if ("seen" in change) {
    const seen = Math.min(Date.parse(change.seen), nowMs);
    const before = state.seenAt === null ? -Infinity : Date.parse(state.seenAt);
    return { seenAt: seen > before ? new Date(seen).toISOString() : state.seenAt, reminders: kept };
  }
  if ("forget" in change) return { seenAt: state.seenAt, reminders: kept.filter((reminder) => reminder.item !== change.forget) };
  const until = Date.parse(change.remind.until);
  if (until <= nowMs || until > nowMs + REMINDER_MAX_DAYS * DAY_MS) return "reminder_time";
  const others = kept.filter((reminder) => reminder.item !== change.remind.item);
  // Reminders that already came due give way to a new one; waiting ones never do.
  const waiting = others.filter((reminder) => Date.parse(reminder.until) > nowMs);
  if (waiting.length >= REMINDER_LIMIT) return "reminder_limit";
  const due = others.filter((reminder) => Date.parse(reminder.until) <= nowMs)
    .sort((a, b) => b.until.localeCompare(a.until)).slice(0, REMINDER_LIMIT - 1 - waiting.length);
  return { seenAt: state.seenAt, reminders: [...due, ...waiting, change.remind] };
}

/** 53-bit string hash (cyrb53), as 14 hexadecimal digits: short enough to keep
 * many reminders in one stored value, with no task title in it. */
function shortHash(text: string): string {
  let high = 0xdeadbeef;
  let low = 0x41c6ce57;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    high = Math.imul(high ^ code, 2654435761);
    low = Math.imul(low ^ code, 1597334677);
  }
  high = Math.imul(high ^ (high >>> 16), 2246822507) ^ Math.imul(low ^ (low >>> 13), 3266489909);
  low = Math.imul(low ^ (low >>> 16), 2246822507) ^ Math.imul(high ^ (high >>> 13), 3266489909);
  return (4294967296 * (2097151 & low) + (high >>> 0)).toString(16).padStart(14, "0");
}

/** Names one decision as it was asked. A new question, other options or another
 * priority is a different decision, so it shows again before its reminder is
 * due. A comment on the task changes nothing. */
export function decisionKey({ asset, item }: { asset: string; item: Pick<WorkItem, "id" | "title" | "priority" | "choices"> }): string {
  return shortHash(JSON.stringify([asset, item.id, item.title, item.priority, item.choices ?? null]));
}

/** 9 in the morning, `days` days from now, on the clock of whoever asks. */
export function remindAt(days: number, nowMs: number): string {
  const at = new Date(nowMs);
  at.setDate(at.getDate() + days);
  at.setHours(9, 0, 0, 0);
  return at.toISOString();
}

export interface SetAside<Row> {
  /** Shown to this person now. */
  shown: Row[];
  /** Hidden from this person until a later time, soonest first. */
  aside: { row: Row; key: string; until: string }[];
  /** Keys of shown decisions whose reminder came due. */
  due: ReadonlySet<string>;
}

/** Splits the open decisions by this person's reminders. A reminder whose
 * decision was answered matches nothing, so it never shows. */
export function setAside<Row extends Parameters<typeof decisionKey>[0]>(rows: readonly Row[], reminders: readonly Reminder[], nowMs: number): SetAside<Row> {
  const until = new Map(reminders.map((reminder) => [reminder.item, reminder.until]));
  const out: SetAside<Row> & { due: Set<string> } = { shown: [], aside: [], due: new Set() };
  for (const row of rows) {
    const key = decisionKey(row);
    const at = until.get(key);
    if (at !== undefined && Date.parse(at) > nowMs) out.aside.push({ row, key, until: at });
    else {
      out.shown.push(row);
      if (at !== undefined) out.due.add(key);
    }
  }
  out.aside.sort((a, b) => a.until.localeCompare(b.until));
  return out;
}
