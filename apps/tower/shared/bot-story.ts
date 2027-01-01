// What the page tells about one bot beside its figures: what happened on which
// days, and whether it still comes. Every figure is about the days that a reader
// sees, so a bot that began earlier never shows more visits than all bots do.

import { botBursts, describeSections, formatCount } from "@noticeos/contract/bot-bursts";
import type { BotGroup, BotNote, BotReport } from "@noticeos/contract/bot-detector";

export interface BotStory {
  /** The group or crowd it is about. */
  ref: string | null;
  /** Its days among those shown. */
  from: string;
  to: string;
  /** The day its bots first came, when days before `from` are left out. */
  began: string | null;
  /** What happened then. Follows "On Jun 29, ". */
  text: string;
}

const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);

/** What is a bot's own on a day: a person's answer can leave some visits open, and
 * of those some have no device details. */
const own = (day: BotGroup["days"][number]): number => day.visits - day.unclear - (day.notChecked ?? 0);

/** The report's notes, and one for each crowd that a person called a bot: the
 * detection takes its note back and has no sentence for the days that are left. */
export function botNotes(report: BotReport): BotNote[] {
  const marked = report.crowds.filter((crowd) => crowd.verdict === "bot")
    .map((crowd): BotNote => ({ date: crowd.from, to: crowd.to, kind: "bot-burst", ref: crowd.id, alert: true, text: "" }));
  return [...report.notes, ...marked];
}

/** A note about bots, told for the days from `start` to `end` alone. Null when it
 * is about none of them. */
export function tellNote(report: BotReport, note: BotNote, start: string, end: string): BotStory | null {
  const from = note.date > start ? note.date : start;
  const to = note.to < end ? note.to : end;
  if (from > to) return null;
  const within = <T extends { date: string }>(days: readonly T[]): T[] => days.filter((day) => day.date >= from && day.date <= to);
  const [then, of] = from === to ? ["that day", "that day's "] : ["in these days", ""];
  const story = { ref: note.ref, from, to, began: null };
  const crowd = report.crowds.find((entry) => entry.id === note.ref);
  if (crowd) {
    return { ...story, text: `there were ${formatCount(sum(within(crowd.days).map((day) => day.extra)))} more visits than usual, marked as a bot.` };
  }
  const named = report.groups.filter((group) => group.id === note.ref);
  const burst = botBursts(report).find((entry) => entry.from === note.date && entry.to === note.to && entry.groups.some(({ group }) => group.id === note.ref));
  const groups = burst?.groups.map(({ group }) => group) ?? named;
  const [first] = groups;
  const made = sum(groups.map((group) => sum(within(group.days).map(own))));
  // Without the groups, only the detection's own sentence is left.
  if (note.kind !== "bot-burst" || !first || made <= 0) return { ...story, text: note.text.charAt(0).toLowerCase() + note.text.slice(1) };
  const days = within(report.days);
  const all = `${of}${formatCount(sum(days.map((day) => day.visits)))} visits`;
  const others = sum(days.map((day) => day.bots ?? 0)) - made;
  // Its pages are known for all its days together, so they say something about
  // these only when most of its visits are theirs.
  const where = groups.length === 1 && first.pages.sections.length > 0 && made >= first.visits / 2
    ? `, ${first.pages.basis === "concluded" ? "probably mostly" : "mostly"} to ${describeSections(first.pages.sections)}` : "";
  const what = groups.every((group) => group.kind === "page-crawl")
    ? `${formatCount(made)} of ${all} look automated${where}. They went to many rarely visited pages, about one to each.`
    : `${groups.length === 1 ? "one bot" : `${groups.length} bots`} made ${formatCount(made)} of ${all}${where}.`;
  const firstSeen = groups.reduce((day, group) => (group.firstSeen < day ? group.firstSeen : day), first.firstSeen);
  return {
    ...story,
    began: note.date < start ? firstSeen : null,
    text: others >= 1 ? `${what} Other bots made ${formatCount(others)} ${then}.` : what,
  };
}

/** Whether the bot that the page is about still comes. */
export interface BotComing {
  state: "coming" | "stopped" | "too-early" | "unknown";
  lastSeen: string;
  /** Its visits on that day while it still comes: a few after a burst are not the
   * burst. Null where the line is about more than one bot. */
  visits: number | null;
  /** Other bots that still come although this one does not. */
  others: number;
}

/** Finished days needed after a bot was last seen before the page says that it
 * stopped. The detection waits longer before it calls one gone. */
export const MIN_DAYS_SINCE = 3;

const stoppedOn = (report: BotReport, lastSeen: string): boolean =>
  report.days.filter((day) => day.date > lastSeen && day.basis === "devices" && !day.truncated && !day.provisional).length >= MIN_DAYS_SINCE;

type Seen = Pick<BotComing, "state" | "lastSeen">;

function seenOf(report: BotReport, group: BotGroup): Seen {
  const lastSeen = group.days.findLast((day) => own(day) > 0)?.date ?? group.lastSeen;
  const { state } = group.status;
  // Its later visits can be somebody else's.
  if (lastSeen < group.lastSeen || state === "unknown") return { state: "unknown", lastSeen };
  if (state === "gone" || (state === "quiet" && stoppedOn(report, lastSeen))) return { state: "stopped", lastSeen };
  return { state: state === "active" && lastSeen === report.window?.end ? "coming" : "too-early", lastSeen };
}

/** The state of the bot with this id, or of all these bots together when the page
 * names none. */
export function comingOf(report: BotReport, bots: readonly BotGroup[], ref: string | null): BotComing | null {
  const seen = bots.map((group) => ({ id: group.id, ...seenOf(report, group) }));
  const crowd = report.crowds.find((entry) => entry.id === ref);
  const newest = bots.find((group) => group.id === ref)?.days.findLast((day) => own(day) > 0);
  const named: Seen | undefined = crowd ? {
    lastSeen: crowd.to,
    state: crowd.to === report.window?.end ? "coming" : stoppedOn(report, crowd.to) ? "stopped" : "too-early",
  } : seen.find((entry) => entry.id === ref);
  const still = seen.filter((entry) => entry.state === "coming");
  if (named) {
    const comes = named.state === "coming";
    return { state: named.state, lastSeen: named.lastSeen, visits: comes && newest ? own(newest) : null, others: comes ? 0 : still.length };
  }
  const [first] = seen;
  if (!first) return null;
  const counted = still.length > 0 ? still : seen;
  return {
    state: still.length > 0 ? "coming" : seen.every((entry) => entry.state === first.state) ? first.state : "too-early",
    lastSeen: counted.reduce((day, entry) => (entry.lastSeen > day ? entry.lastSeen : day), ""),
    visits: null,
    others: 0,
  };
}
