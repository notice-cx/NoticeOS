// What the product page and its server share about Bot Detector: which days the
// answer is about, a person's corrections, and the small readings that Overview
// and Growth carry. The verdicts come from the saved report
// (`@noticeos/contract/bot-detector`); nothing here judges a visit.

import {
  applyBotCorrections,
  readBotReport as readStoredReport,
  summarizeBotReport,
  type BotDay,
  type BotGroup,
  type BotNote,
  type BotReport,
  type BotSummary,
} from "@noticeos/contract/bot-detector";
import { botCorrections } from "@noticeos/contract/bot-corrections";
import type { AssetDecision } from "./asset-detail";
import { shiftLabel } from "./surface";

/** The days the page draws, ending on the report's last one. */
export const BOT_PAGE_DAYS = 28;

/** A bot that left takes the answer with it when it made at least this part of
 * the likely bot visits: with it in the figures, they describe the past. */
const LARGE_BOT_SHARE = 0.25;
/** Days needed after a bot was last seen before they can answer alone, or before
 * the page says first that it has not come. */
const MIN_DAYS_SINCE = 3;

/** The saved report, or null when the newest analysis has none this page can
 * read. Null is "not analyzed yet" and never "no bots". */
export function readBotReport(value: string | null | undefined): BotReport | null {
  const report = readStoredReport(value);
  // Page addresses and browser names are what visitors sent. A character that
  // turns the direction of a line or breaks it would change the text around it.
  return report && (JSON.parse(JSON.stringify(report), (_key, entry: unknown) =>
    (typeof entry === "string" ? entry.replace(/[\p{Cc}\p{Cf}]+/gu, " ") : entry)) as BotReport);
}

/** What the site's Bot Detector tab is drawn from. */
export interface BotReading {
  /** When the reports behind it were last analyzed. */
  analyzedAt: string;
  report: BotReport;
}

/** The visits of the days with device data, split. Each visit is in one part,
 * and the four add up to `visits`. A day whose report GA4 cut had more visits than it says, so a share
 * with it in would be too high: it is left out and named. */
export interface BotParts {
  from: string;
  to: string;
  days: number;
  visits: number;
  /** No sign of automation. */
  people: number;
  /** Counted without a device, so nobody can say what they are. */
  notChecked: number;
  unclear: number;
  bots: number;
}

/** The days of a range that are not clean, each named for what it is. */
export interface BotDayGaps {
  /** No report at all. */
  missing: string[];
  /** There were more visits than GA4's report about devices lists. */
  cut: string[];
  /** GA4 was still counting when the report was read. */
  counting: string[];
}

export interface BotShareDay {
  date: string;
  /** Likely bots among the day's visits. Null: no device data that day, or a
   * report that does not list every visit. */
  share: number | null;
  visits: number;
  /** Those Notice cannot tell although it has their details. */
  unclear: number;
  provisional: boolean;
}

export interface BotAnswer {
  state: "bots" | "none" | "cannot-tell" | "few" | "not-collected";
  /** The days the figures are about. */
  from: string | null;
  to: string | null;
  /** Set when the figures start after the largest bot was last seen. */
  left: { id: string; name: string; lastSeen: string } | null;
  /** Null when no day in the range has device data. */
  parts: BotParts | null;
  /** Every likely bot visit in the range, days without device data included. */
  bots: number;
  visits: number;
  /** The part of `visits` on finished, whole days with device data. Only these
   * can say that there were no bots. */
  settled: number;
  gaps: BotDayGaps;
  /** What made the day with the highest share. Without a share on any day, the
   * newest burst the detection calls large enough to change the totals. */
  burst: BotNote | null;
  /** The share of likely bots on each of these days. */
  shares: BotShareDay[];
}

/** The first day with the highest share of likely bots, or null without one. */
export function peakShare(shares: readonly BotShareDay[]): (BotShareDay & { share: number }) | null {
  const known = shares.filter((day): day is BotShareDay & { share: number } => day.share !== null && day.share > 0);
  return known.reduce<(typeof known)[number] | null>((best, day) => (best === null || day.share > best.share ? day : best), null);
}

/** The report's notes, and one for each crowd that a person called a bot: the
 * detection takes its note back and has no sentence for the days that are left. */
export function botNotes(report: BotReport): BotNote[] {
  const marked = report.crowds.filter((crowd) => crowd.verdict === "bot").map((crowd): BotNote => ({
    date: crowd.from,
    to: crowd.to,
    kind: "bot-burst",
    ref: crowd.id,
    alert: true,
    text: `${crowd.days.reduce((sum, day) => sum + day.extra, 0).toLocaleString("en-US")} more visits than usual, marked as a bot.`,
  }));
  return [...report.notes, ...marked];
}

/** The visits that the subject of a note made on one day. */
function madeOn(report: BotReport, note: BotNote, date: string): number {
  return report.groups.find((group) => group.id === note.ref)?.days.find((day) => day.date === date)?.visits
    ?? report.crowds.find((crowd) => crowd.id === note.ref)?.days.find((day) => day.date === date)?.extra ?? 0;
}

/** The sentence beside the figures is about the day that the small chart marks.
 * Two different days there would be two stories. */
function storyOf(report: BotReport, from: string, to: string, shares: readonly BotShareDay[]): BotNote | null {
  const notes = botNotes(report).filter((note) => note.kind !== "crowd" && note.date <= to && note.to >= from);
  const peak = peakShare(shares)?.date;
  const [story] = peak
    ? notes.filter((note) => note.date <= peak && note.to >= peak).sort((a, b) => madeOn(report, b, peak) - madeOn(report, a, peak))
    : notes.filter((note) => note.alert).sort((a, b) => b.to.localeCompare(a.to));
  return story ?? null;
}

/** The days the page draws, or null for a report without days. */
export function botPageDays(report: BotReport): { from: string; to: string } | null {
  if (!report.window) return null;
  const from = shiftLabel(report.window.end, -(BOT_PAGE_DAYS - 1));
  return { from: from > report.window.start ? from : report.window.start, to: report.window.end };
}

/** Whether a share of the day's visits can be said. */
const hasShare = (day: BotDay): boolean => day.basis === "devices" && !day.truncated;

const onShareDays = (report: BotReport): BotReport => ({ ...report, days: report.days.filter(hasShare) });

function partsOf(report: BotReport, from: string, to: string): BotParts | null {
  const days = report.days.filter((day) => day.date >= from && day.date <= to && hasShare(day));
  const first = days[0];
  const last = days.at(-1);
  if (!first || !last) return null;
  const summary = summarizeBotReport(onShareDays(report), from, to);
  return {
    from: first.date,
    to: last.date,
    days: days.length,
    visits: summary.visits,
    people: summary.people ?? 0,
    notChecked: summary.notChecked,
    unclear: summary.unclear ?? 0,
    bots: summary.bots ?? 0,
  };
}

export function botDayGaps(report: BotReport, from: string, to: string): BotDayGaps {
  const known = new Map(report.days.map((day) => [day.date, day]));
  const gaps: BotDayGaps = { missing: [], cut: [], counting: [] };
  for (let date = from; date <= to; date = shiftLabel(date, 1)) {
    const day = known.get(date);
    if (!day) gaps.missing.push(date);
    else if (day.truncated) gaps.cut.push(date);
    else if (day.provisional) gaps.counting.push(date);
  }
  return gaps;
}

/** The split of the days since a bot was last seen, or null until GA4 has
 * finished counting several of them. */
export function partsSince(report: BotReport, { lastSeen }: BotGroup): BotParts | null {
  const finished = report.days.filter((day) => day.date > lastSeen && hasShare(day) && !day.provisional);
  return report.window && finished.length >= MIN_DAYS_SINCE ? partsOf(report, shiftLabel(lastSeen, 1), report.window.end) : null;
}

/** Whether a bot has not come for several days, although the detection cannot
 * call it gone yet. */
export const isAway = (report: BotReport, group: BotGroup): boolean =>
  (group.status.state === "quiet" || group.status.state === "unknown") && partsSince(report, group) !== null;

/** The large bot that left last, when the days since can answer alone. */
function largeBotThatLeft(report: BotReport, summary: BotSummary): BotGroup | null {
  const [left] = summary.groups
    .filter((group) => group.verdict === "bot" && group.status.state === "gone"
      && group.visitsInRange >= (summary.bots ?? 0) * LARGE_BOT_SHARE)
    .sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
  if (!left) return null;
  const since = summarizeBotReport(onShareDays(report), shiftLabel(left.lastSeen, 1), summary.to);
  return (since.share?.days ?? 0) >= MIN_DAYS_SINCE ? left : null;
}

const STATES: Record<BotSummary["state"], BotAnswer["state"]> = {
  "bots-found": "bots",
  "no-bots-found": "none",
  "not-known-yet": "cannot-tell",
  "cannot-tell": "cannot-tell",
  "not-enough-data": "few",
  "no-data": "few",
};

/** The site's current answer. Pass the report with its corrections applied. */
export function botAnswer(report: BotReport): BotAnswer {
  const days = botPageDays(report);
  if (report.state === "not-collected" || !days) {
    return {
      state: report.state === "not-collected" ? "not-collected" : "few",
      from: days?.from ?? null, to: days?.to ?? null, left: null, parts: null,
      bots: 0, visits: 0, settled: 0, gaps: { missing: [], cut: [], counting: [] }, burst: null, shares: [],
    };
  }
  const whole = summarizeBotReport(report, days.from, days.to);
  const gone = largeBotThatLeft(report, whole);
  const from = gone ? shiftLabel(gone.lastSeen, 1) : days.from;
  const summary = gone ? summarizeBotReport(report, from, days.to) : whole;
  const inRange = report.days.filter((day) => day.date >= from && day.date <= days.to);
  const shares = inRange.map((day) => ({
    date: day.date,
    share: hasShare(day) && day.bots !== null && day.visits > 0 ? day.bots / day.visits : null,
    visits: day.visits,
    unclear: day.unclear ?? 0,
    provisional: day.provisional,
  }));
  return {
    state: STATES[summary.state],
    from,
    to: days.to,
    left: gone ? { id: gone.id, name: gone.name, lastSeen: gone.lastSeen } : null,
    parts: partsOf(report, from, days.to),
    bots: summary.bots ?? 0,
    visits: summary.visits,
    settled: inRange.reduce((sum, day) => sum + (hasShare(day) && !day.provisional ? day.visits : 0), 0),
    gaps: botDayGaps(report, from, days.to),
    burst: storyOf(report, from, days.to, shares),
    shares,
  };
}

/** Overview's reading: the answer alone, never the whole report. */
export function readBotAnswer(report: BotReport | null, decisions: readonly AssetDecision[]): BotAnswer | null {
  return report && botAnswer(applyBotCorrections(report, botCorrections(decisions)));
}

/** Growth's reading: the days, so "People only" can redraw the visits. */
export function readBotDays(report: BotReport | null, decisions: readonly AssetDecision[]): BotDay[] | null {
  return report && report.state === "ready"
    ? applyBotCorrections(report, botCorrections(decisions)).days
    : null;
}
