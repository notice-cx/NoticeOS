// What the product page and its server share about Bot Detector: which days the
// answer is about, a person's corrections, and the small readings that Overview
// and Growth carry. The verdicts come from the saved report
// (`@noticeos/contract/bot-detector`); nothing here judges a visit.

import {
  applyBotCorrections,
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
/** Days needed after it left before they can answer alone. */
const MIN_DAYS_SINCE = 3;

/** The saved report, or null when the newest analysis has none this page can
 * read. Null is "not analyzed yet" and never "no bots". */
export function readBotReport(value: string | null | undefined): BotReport | null {
  if (!value) return null;
  let report: Partial<BotReport> | null;
  try {
    // Page addresses and browser names are what visitors sent. A character that
    // turns the direction of a line or breaks it would change the text around it.
    report = JSON.parse(value, (_key, entry: unknown) => (typeof entry === "string" ? entry.replace(/[\p{Cc}\p{Cf}]+/gu, " ") : entry)) as Partial<BotReport> | null;
  } catch {
    return null;
  }
  const lists = [report?.days, report?.groups, report?.crowds, report?.notes, report?.missing];
  return report?.version === 1 && typeof report.state === "string" && lists.every(Array.isArray)
    ? report as BotReport
    : null;
}

/** What the site's Bot Detector tab is drawn from. */
export interface BotReading {
  /** When the reports behind it were last analyzed. */
  analyzedAt: string;
  report: BotReport;
}

/** The visits of the days with device data, split. The four parts add up to
 * `visits`. A day whose report GA4 cut had more visits than it says, so a share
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
  /** GA4 cut the report, so there were more visits than it says. */
  cut: string[];
  /** GA4 was still counting when the report was read. */
  counting: string[];
}

export interface BotShareDay {
  date: string;
  /** Likely bots among the day's visits. Null: no device data that day, or a
   * report that GA4 cut. */
  share: number | null;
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
  gaps: BotDayGaps;
  /** The newest burst the detection calls large enough to change the totals. */
  burst: BotNote | null;
  /** The share of likely bots on each day the page draws. */
  shares: BotShareDay[];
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
      bots: 0, visits: 0, gaps: { missing: [], cut: [], counting: [] }, burst: null, shares: [],
    };
  }
  const whole = summarizeBotReport(report, days.from, days.to);
  const gone = largeBotThatLeft(report, whole);
  const from = gone ? shiftLabel(gone.lastSeen, 1) : days.from;
  const summary = gone ? summarizeBotReport(report, from, days.to) : whole;
  const state = STATES[summary.state];
  // Only a finished, whole day can say that there were no bots.
  const clean = report.days.some((day) => day.date >= from && day.date <= days.to && hasShare(day) && !day.provisional);
  return {
    state: state !== "bots" && !clean ? "cannot-tell" : state,
    from,
    to: days.to,
    left: gone ? { id: gone.id, name: gone.name, lastSeen: gone.lastSeen } : null,
    parts: partsOf(report, from, days.to),
    bots: summary.bots ?? 0,
    visits: summary.visits,
    gaps: botDayGaps(report, from, days.to),
    burst: report.notes
      .filter((note) => note.alert && note.to >= from && note.date <= days.to)
      .sort((a, b) => b.to.localeCompare(a.to))[0] ?? null,
    shares: report.days
      .filter((day) => day.date >= days.from && day.date <= days.to)
      .map((day) => ({
        date: day.date,
        share: hasShare(day) && day.bots !== null && day.visits > 0 ? day.bots / day.visits : null,
        provisional: day.provisional,
      })),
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
