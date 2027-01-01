// What the page tells about one bot beside its figures: what happened on which
// days, and whether it still comes. Every figure is about the days that a reader
// sees, so a bot that began earlier never shows more visits than all bots do.

import { botBursts, certain, describeSections, formatCount } from "@noticeos/contract/bot-bursts";
import { GONE_SHARE, type BotCrowd, type BotGroup, type BotNote, type BotReport } from "@noticeos/contract/bot-detector";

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
  /** What other bots made on the same days, as a sentence of its own. */
  others: string | null;
}

const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);

/** The same of a busy time that a person called a bot. What their answer leaves
 * out stays where it was, mostly among the people of the day, and the crowd does
 * not say how many those are. So it has no more than the day's bots do without
 * the groups'. */
function marked(report: BotReport, day: BotCrowd["days"][number]): number {
  const bots = report.days.find(({ date }) => date === day.date)?.bots ?? 0;
  const ofGroups = report.groups.filter((group) => group.verdict === "bot").flatMap((group) => group.days.filter(({ date }) => date === day.date));
  return Math.max(0, Math.min(day.extra - (day.unclear ?? 0) - (day.notChecked ?? 0), bots - sum(ofGroups.map(certain))));
}

/** The visits that a group or a busy time made on a day, or those of a bot that
 * are its own. */
export function madeOn(report: BotReport, ref: string | null, date: string): number {
  const group = report.groups.find((entry) => entry.id === ref);
  const crowd = report.crowds.find((entry) => entry.id === ref);
  const made = group?.days.find((day) => day.date === date);
  const extra = crowd?.days.find((day) => day.date === date);
  if (made) return group?.verdict === "bot" ? certain(made) : made.visits;
  return !extra ? 0 : crowd?.verdict === "bot" ? marked(report, extra) : extra.extra;
}

const markedDays = (report: BotReport, crowd: BotCrowd): string[] => crowd.days.filter((day) => marked(report, day) > 0).map((day) => day.date);

/** The report's notes, and one for each crowd that a person called a bot: the
 * detection takes its note back and has no sentence for the days that are left. */
export function botNotes(report: BotReport): BotNote[] {
  const answered = report.crowds.filter((crowd) => crowd.verdict === "bot").flatMap((crowd): BotNote[] => {
    const days = markedDays(report, crowd);
    const [date, to] = [days[0], days.at(-1)];
    return date && to ? [{ date, to, kind: "bot-burst", ref: crowd.id, alert: true, text: "" }] : [];
  });
  return [...report.notes, ...answered];
}

/** A note about bots, told for the days from `start` to `end` alone. Null when it
 * is about none of them. */
export function tellNote(report: BotReport, note: BotNote, start: string, end: string): BotStory | null {
  const from = note.date > start ? note.date : start;
  const to = note.to < end ? note.to : end;
  if (from > to) return null;
  const within = <T extends { date: string }>(days: readonly T[]): T[] => days.filter((day) => day.date >= from && day.date <= to);
  const [then, of] = from === to ? ["that day", "that day's "] : ["in these days", ""];
  const story = { ref: note.ref, from, to, began: null, others: null };
  const crowd = report.crowds.find((entry) => entry.id === note.ref);
  if (crowd) {
    const extra = sum(within(crowd.days).map((day) => marked(report, day)));
    return extra > 0 ? { ...story, text: `there were ${formatCount(extra)} more visits than usual, marked as a bot.` } : null;
  }
  const named = report.groups.filter((group) => group.id === note.ref);
  const burst = botBursts(report).find((entry) => entry.from === note.date && entry.to === note.to && entry.groups.some(({ group }) => group.id === note.ref));
  const groups = burst?.groups.map(({ group }) => group) ?? named;
  const [first] = groups;
  // A day that is in none of the burst's numbers is in none of these either, and
  // what one of its bots does later is told by that bot's next note.
  const days = within(report.days).filter((day) => !day.truncated && !burst?.leftOut.includes(day.date));
  if (note.kind === "bot-burst" && days.length === 0) return null;
  const counted = new Set(days.map((day) => day.date));
  const parts = burst?.groups ?? named.map((group) => ({ group, from, to }));
  const made = sum(parts.map((part) => sum(part.group.days.filter((day) => counted.has(day.date) && day.date >= part.from && day.date <= part.to).map(certain))));
  // Without the groups, only the detection's own sentence is left.
  if (note.kind !== "bot-burst" || !first || made <= 0) return { ...story, text: note.text.charAt(0).toLowerCase() + note.text.slice(1) };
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
    text: what,
    others: others >= 1 ? `Other bots made ${formatCount(others)} ${then}.` : null,
  };
}

/** Whether the bot that the page is about still comes, or any bot where the page
 * names none. */
export interface BotComing {
  state: "coming" | "stopped" | "too-early" | "unknown";
  lastSeen: string;
  /** Its visits on that day while it still comes: a few after a burst are not the
   * burst. */
  visits: number;
  /** Its largest day, when no more than a trace of that came on the newest one. */
  largest: { date: string; visits: number } | null;
  /** Other bots that still come although this one does not, or hardly does. */
  others: number;
  /** What those made on the newest day. */
  othersVisits: number;
}

/** Finished days needed after a bot was last seen before the page says that it
 * stopped. The detection waits longer before it calls one gone. */
export const MIN_DAYS_SINCE = 3;

const stoppedOn = (report: BotReport, lastSeen: string): boolean =>
  report.days.filter((day) => day.date > lastSeen && day.basis === "devices" && !day.truncated && !day.provisional).length >= MIN_DAYS_SINCE;

type Seen = Pick<BotComing, "state" | "lastSeen">;

function seenOf(report: BotReport, group: BotGroup): Seen {
  const lastSeen = group.days.findLast((day) => certain(day) > 0)?.date ?? group.lastSeen;
  const { state } = group.status;
  // Its later visits can be somebody else's.
  if (lastSeen < group.lastSeen || state === "unknown") return { state: "unknown", lastSeen };
  if (state === "gone" || (state === "quiet" && stoppedOn(report, lastSeen))) return { state: "stopped", lastSeen };
  return { state: state === "active" && lastSeen === report.window?.end ? "coming" : "too-early", lastSeen };
}

/** The same of a busy time that a person called a bot, or null when no visit of it
 * is counted as one. */
function crowdSeenOf(report: BotReport, crowd: BotCrowd): Seen | null {
  const lastSeen = markedDays(report, crowd).at(-1);
  if (!lastSeen) return null;
  return {
    lastSeen,
    state: lastSeen < crowd.to ? "unknown" : lastSeen === report.window?.end ? "coming" : stoppedOn(report, lastSeen) ? "stopped" : "too-early",
  };
}

/** The state of the bot with this id, or of all these bots together when the page
 * names none. A busy time that is a bot and still comes counts with them. The
 * largest day is one of those that the page shows, from `from` on. */
export function comingOf(report: BotReport, bots: readonly BotGroup[], ref: string | null, from = ""): BotComing | null {
  const groups = bots.map((group) => ({ id: group.id, ...seenOf(report, group) }));
  const crowds = report.crowds.filter((crowd) => crowd.verdict === "bot").flatMap((crowd) => {
    const found = crowdSeenOf(report, crowd);
    return found ? [{ id: crowd.id, ...found }] : [];
  });
  const named = [...groups, ...crowds].find((entry) => entry.id === ref);
  const still = [...groups, ...crowds].filter((entry) => entry.state === "coming");
  const on = (date: string, of: readonly { id: string }[]) => sum(of.map(({ id }) => madeOn(report, id, date)));
  /** What came on the newest day, which all that still come have in common. */
  const size = (of: readonly (Seen & { id: string })[]): Pick<BotComing, "visits" | "largest"> => {
    const visits = of[0] ? on(of[0].lastSeen, of) : 0;
    const largest = report.days.filter(({ date }) => date >= from).map(({ date }) => ({ date, visits: on(date, of) }))
      .reduce((best, day) => (day.visits > best.visits ? day : best), { date: "", visits: 0 });
    return { visits, largest: visits > 0 && visits <= largest.visits * GONE_SHARE ? largest : null };
  };
  if (named) {
    const own = size(still.filter((entry) => entry === named));
    const others = own.visits > 0 && !own.largest ? [] : still.filter((entry) => entry !== named);
    return { state: named.state, lastSeen: named.lastSeen, ...own, others: others.length, othersVisits: size(others).visits };
  }
  const [first] = groups;
  const counted = still.length > 0 ? still : groups;
  if (counted.length === 0) return null;
  return {
    state: still.length > 0 ? "coming" : groups.every((entry) => entry.state === first?.state) ? first?.state ?? "unknown" : "too-early",
    lastSeen: counted.reduce((day, entry) => (entry.lastSeen > day ? entry.lastSeen : day), ""),
    ...size(still),
    others: 0,
    othersVisits: 0,
  };
}
