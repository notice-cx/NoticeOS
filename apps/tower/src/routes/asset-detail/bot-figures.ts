import { BOT_MIN_VISITS_FOR_SHARE, type BotCertainty, type BotDay, type BotGroup, type BotGroupPages, type BotLeaning } from "@noticeos/contract/bot-detector";
import type { BotAnswer, BotDayGaps, BotParts, BotShareDay } from "@shared/bot-detector";
import { shiftLabel } from "@shared/surface";
import { formatInt, formatSeriesDate } from "@/lib/format";

// The words and the rounding around what Bot Detector found. Likely bots are a
// floor, so they round down and say "at least"; people are a ceiling, so they
// round up and say "up to". Nothing here judges a visit.

export const CERTAINTY_WORD: Record<BotCertainty, string> = {
  high: "Very sure",
  medium: "Fairly sure",
  low: "Less sure",
};

export const visitsWord = (visits: number): string => (visits === 1 ? "visit" : "visits");

export const countVisits = (visits: number): string => `${formatInt(visits)} ${visitsWord(visits)}`;

/** A floor in percent, with one decimal under 1%. Null when even that is 0:
 * "at least 0%" would say there are none. */
export function floorPercent(part: number, whole: number): string | null {
  if (whole <= 0 || part <= 0) return null;
  const percent = (part * 100) / whole;
  if (percent >= 1) return `${Math.floor(percent)}%`;
  const tenths = Math.floor(percent * 10) / 10;
  return tenths > 0 ? `${tenths}%` : null;
}

/** A ceiling in percent. Short of everything it never says 100%. */
export function ceilPercent(part: number, whole: number): string | null {
  if (whole <= 0) return null;
  const percent = (part * 100) / whole;
  if (part >= whole || Math.ceil(percent) < 100) return `${Math.ceil(percent)}%`;
  const tenths = Math.ceil(percent * 10) / 10;
  return tenths < 100 ? `${tenths}%` : null;
}

export function roundPercent(part: number, whole: number): string | null {
  if (whole <= 0) return null;
  const percent = Math.round((part * 100) / whole);
  if (percent === 0 && part > 0) return "under 1%";
  if (percent === 100 && part < whole) return "over 99%";
  return `${percent}%`;
}

/** Everything but the likely bots: a visit that is unclear or could not be
 * checked can be a person too, and a ceiling without them would be too low. */
export const upToPeople = (parts: BotParts): number => parts.visits - parts.bots;

/** Likely bots on days that cannot be part of a share. */
export const botsApart = (answer: BotAnswer): number => Math.max(0, answer.bots - (answer.parts?.bots ?? 0));

/** "Jun 7 to Jul 4". */
export function dayRange(from: string, to: string): string {
  return from === to ? formatSeriesDate(from) : `${formatSeriesDate(from)} to ${formatSeriesDate(to)}`;
}

/** Days as ranges, or their number once a list would be long. */
export function dayList(dates: readonly string[]): string {
  const ranges = dates.reduce<[string, string][]>((all, date) => {
    const last = all.at(-1);
    if (last && shiftLabel(last[1], 1) === date) last[1] = date;
    else all.push([date, date]);
    return all;
  }, []).map(([from, to]) => dayRange(from, to));
  if (ranges.length > 3) return `${dates.length} days`;
  return ranges.length > 1 ? `${ranges.slice(0, -1).join(", ")} and ${ranges.at(-1)}` : ranges[0] ?? "";
}

/** What is not whole about the answer's days, in one line. */
export function gapSentence({ missing, cut, counting }: BotDayGaps): string {
  return [
    missing.length > 0 ? `Notice has no report for ${dayList(missing)}.` : null,
    cut.length > 0 ? `${dayList(cut)} ${cut.length === 1 ? "is" : "are"} left out: Google Analytics cut ${cut.length === 1 ? "that report" : "those reports"} short.` : null,
    counting.length > 0 ? `Google Analytics is still counting ${dayList(counting)}.` : null,
  ].filter(Boolean).join(" ");
}

/** The days an answer is about: those with a share, unless bots came on others
 * or no day can answer. */
export function answerRange(answer: BotAnswer): { from: string; to: string } | null {
  const { from, to } = answer.parts && botsApart(answer) === 0 && answer.state !== "cannot-tell" ? answer.parts : answer;
  return from && to ? { from, to } : null;
}

export const answerDays = (answer: BotAnswer): string | null => {
  const range = answerRange(answer);
  return range && dayRange(range.from, range.to);
};

/** The one sentence. */
export function botHeadline(answer: BotAnswer): string {
  if (answer.state === "none") return answer.parts && answer.parts.unclear > 0 ? "No clear bots found" : "No bots found";
  if (answer.state === "few") return "Too few visits to tell";
  if (answer.state === "cannot-tell" || answer.state === "not-collected") return "Not known yet";
  const { parts } = answer;
  if (!parts || parts.bots === 0) return `At least ${countVisits(answer.bots)} ${answer.bots === 1 ? "looks" : "look"} automated`;
  const share = parts.visits >= BOT_MIN_VISITS_FOR_SHARE ? floorPercent(parts.bots, parts.visits) : null;
  return share
    ? `At least ${share} of visits look automated`
    : `At least ${formatInt(parts.bots)} of ${countVisits(parts.visits)} ${parts.bots === 1 ? "looks" : "look"} automated`;
}

/** The burst that explains the figures, dated. One that began before them has a
 * total of its own, which beside theirs would read as a contradiction. */
export function burstSentence(answer: BotAnswer): string | null {
  const { burst } = answer;
  const range = answerRange(answer);
  if (!burst || !range || burst.date < range.from || burst.to > range.to) return null;
  return `${dayRange(burst.date, burst.to)}: ${burst.text}`;
}

/** The share strip in words: the highest day against the others. */
export function shareSentence(shares: readonly BotShareDay[]): { peak: string; day: string; rest: string | null } | null {
  const known = shares.filter((day): day is BotShareDay & { share: number } => day.share !== null);
  const top = known.reduce<(typeof known)[number] | null>((best, day) => (best === null || day.share > best.share ? day : best), null);
  if (!top || top.share === 0) return null;
  const others = known.filter((day) => day !== top).map((day) => day.share).sort((a, b) => a - b);
  const said = (share: number) => (share === 0 ? "0%" : share < 0.01 ? "Under 1%" : `${Math.floor(share * 100)}%`);
  const low = said(others[0] ?? 0);
  const high = said(others.at(-1) ?? 0);
  return {
    day: top.date,
    peak: `${said(top.share)} on ${formatSeriesDate(top.date)}.`,
    rest: others.length === 0 ? null : high === "0%" ? "None found on the other days."
      : low === high ? `${low} on the other days.` : `${low} to ${high === "Under 1%" ? "under 1%" : high} on the other days.`,
  };
}

/** When a group came, from its days in the range. `reportDays` is how many days
 * the report could have listed it on. */
export function whenItCame(group: Pick<BotGroup, "days">, from: string, to: string, reportDays: number): string {
  const days = group.days.filter((day) => day.visits > 0 && day.date >= from && day.date <= to);
  const [first] = days;
  if (!first) return "Not in these days";
  if (days.length === 1) return formatSeriesDate(first.date);
  const total = days.reduce((sum, day) => sum + day.visits, 0);
  const peak = days.reduce((best, day) => (day.visits > best.visits ? day : best), first);
  if (peak.visits >= total * 0.6) {
    return `${formatInt(peak.visits)} on ${formatSeriesDate(peak.date)}, ${formatInt(total - peak.visits)} on all other days`;
  }
  if (days.length < reportDays) return `On ${days.length} of ${reportDays} days`;
  const low = Math.min(...days.map((day) => day.visits));
  return low === peak.visits ? `Every day, ${countVisits(low)}` : `Every day, ${formatInt(low)} to ${countVisits(peak.visits)}`;
}

/** The first sentence of what is known about its pages. */
export function whereItWent(pages: BotGroupPages): string {
  if (pages.basis === "unknown") return "Pages not known";
  return /^.*?\.(?=\s|$)/s.exec(pages.text)?.[0].replace(/\.$/, "") ?? pages.text;
}

export function leaningWord(leaning: BotLeaning): string {
  return leaning === "bot" ? "Maybe a bot" : leaning === "people" ? "Maybe people" : "Unclear";
}

/** The first day of the unbroken run up to the newest one that Google Analytics
 * is still counting. */
export function countingFrom(days: readonly Pick<BotDay, "date" | "provisional">[]): string | null {
  const first = days.findIndex((_, index) => days.slice(index).every((day) => day.provisional));
  return days[first]?.date ?? null;
}

/** The newest `range` days whose bots are known, and what leaving those out
 * leaves. Null when there is no such day. */
export function withoutBots(all: readonly BotDay[], range: number) {
  const end = all.at(-1)?.date;
  if (!end) return null;
  const start = shiftLabel(end, 1 - range);
  const days = all.filter((day) => day.date >= start && day.basis === "devices" && !day.truncated);
  const from = days[0]?.date;
  const to = days.at(-1)?.date;
  if (!from || !to) return null;
  const total = (part: "visits" | "bots" | "unclear" | "notChecked") => days.reduce((sum, day) => sum + (day[part] ?? 0), 0);
  return {
    days, from, to, length: (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1,
    visits: total("visits"), bots: total("bots"), unclear: total("unclear"), notChecked: total("notChecked"),
  };
}
