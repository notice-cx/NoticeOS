import { BOT_MIN_VISITS_FOR_SHARE, type BotCertainty, type BotGroup, type BotGroupPages, type BotLeaning } from "@noticeos/contract/bot-detector";
import type { BotAnswer, BotParts, BotShareDay } from "@shared/bot-detector";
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

/** People and the visits nobody could check, which could be people too. */
export const upToPeople = (parts: BotParts): number => parts.people + parts.notChecked;

/** "Jun 7 to Jul 4". */
export function dayRange(from: string, to: string): string {
  return from === to ? formatSeriesDate(from) : `${formatSeriesDate(from)} to ${formatSeriesDate(to)}`;
}

/** The days an answer's figures are about: those with device data, when any. */
export const answerDays = (answer: BotAnswer): string | null => {
  const from = answer.parts?.from ?? answer.from;
  const to = answer.parts?.to ?? answer.to;
  return from && to ? dayRange(from, to) : null;
};

/** The one sentence. */
export function botHeadline(answer: BotAnswer): string {
  if (answer.state === "none") return "No bots found";
  if (answer.state === "few") return "Too few visits to tell";
  if (answer.state === "cannot-tell" || answer.state === "not-collected") return "Not known yet";
  const { parts } = answer;
  if (!parts || parts.bots === 0) return `At least ${countVisits(answer.bots)} ${answer.bots === 1 ? "looks" : "look"} automated`;
  const share = parts.visits >= BOT_MIN_VISITS_FOR_SHARE ? floorPercent(parts.bots, parts.visits) : null;
  return share
    ? `At least ${share} of visits look automated`
    : `At least ${formatInt(parts.bots)} of ${countVisits(parts.visits)} ${parts.bots === 1 ? "looks" : "look"} automated`;
}

/** The burst that explains the figures, dated. */
export function burstSentence(answer: BotAnswer): string | null {
  return answer.burst ? `${dayRange(answer.burst.date, answer.burst.to)}: ${answer.burst.text}` : null;
}

/** The share strip in words: the highest day against the others. */
export function shareSentence(shares: readonly BotShareDay[]): { peak: string; day: string; rest: string | null } | null {
  const known = shares.filter((day): day is BotShareDay & { share: number } => day.share !== null);
  const top = known.reduce<(typeof known)[number] | null>((best, day) => (best === null || day.share > best.share ? day : best), null);
  if (!top || top.share === 0) return null;
  const others = known.filter((day) => day !== top).map((day) => Math.floor(day.share * 100));
  const low = Math.min(...others);
  const high = Math.max(...others);
  return {
    day: top.date,
    peak: `${Math.floor(top.share * 100)}% on ${formatSeriesDate(top.date)}.`,
    rest: others.length === 0 ? null : low === high ? `${low}% on the other days.` : `${low}% to ${high}% on the other days.`,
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
