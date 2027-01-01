import { BOT_MIN_VISITS_FOR_SHARE, likelyBotPercent, type BotCertainty, type BotCrowd, type BotDay, type BotGroup, type BotGroupPages, type BotLeaning } from "@noticeos/contract/bot-detector";
import { answerRange, botDayGaps, botsApart, peakShare, type BotAnswer, type BotDayGaps, type BotParts, type BotShareDay } from "@shared/bot-detector";
import type { BotComing, BotStory } from "@shared/bot-story";
import { shiftLabel } from "@shared/surface";
import { formatInt, formatSeriesDate } from "@/lib/format";

// The words and the rounding around what Bot Detector found. Likely bots are a
// floor, so they round down and say "at least". Nothing here judges a visit.

/** The switch over the visits on Growth is kept in the address, like the period,
 * so a link can open the chart with the likely bots left out. */
export const VISITS_PARAM = "visits";

/** The two names on that switch, wherever Notice says them. */
export const VISITS_CHOICE = { all: "All visits", people: "People only" } as const;

export function peopleOnlyPath(growth: string): string {
  return `${growth}${growth.includes("?") ? "&" : "?"}${VISITS_PARAM}=people#sessions`;
}

export const CERTAINTY_WORD: Record<BotCertainty, string> = {
  high: "Very sure",
  medium: "Fairly sure",
};

export const visitsWord = (visits: number): string => (visits === 1 ? "visit" : "visits");

export const countVisits = (visits: number): string => `${formatInt(visits)} ${visitsWord(visits)}`;

/** What the share of likely bots says when there are some, but too few for a number:
 * "at least 0%" would say there are none. */
const FEW_BOTS = "under 0.1%";

/** A share that is no floor, rounded to the nearest percent. What is there is
 * never 0%, and what is not everything is never 100%. */
export function roundPercent(part: number, whole: number): string | null {
  if (whole <= 0 || part <= 0) return null;
  const percent = Math.round((part * 100) / whole);
  return percent === 0 ? "under 1%" : percent >= 100 && part < whole ? "over 99%" : `${percent}%`;
}

/** The four parts in percent, each rounded by itself: somebody who divides the two
 * numbers on the page finds the same share, and the four can add up to 99 or 101.
 * Likely bots round down, as in the headline. */
export function partPercents({ visits, people, notChecked, unclear, bots }: BotParts): Record<"people" | "notChecked" | "unclear" | "bots", string | null> {
  return {
    people: roundPercent(people, visits),
    notChecked: roundPercent(notChecked, visits),
    unclear: roundPercent(unclear, visits),
    bots: likelyBotPercent(bots, visits) ?? (bots > 0 ? FEW_BOTS : null),
  };
}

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
    cut.length > 0 ? `${dayList(cut)} ${cut.length === 1 ? "is" : "are"} left out: Google Analytics does not list every visit of ${cut.length === 1 ? "that day" : "those days"} by device.` : null,
    counting.length > 0 ? `Google Analytics is still counting ${dayList(counting)}.` : null,
  ].filter(Boolean).join(" ");
}

export const answerDays = (answer: BotAnswer): string | null => {
  const range = answerRange(answer);
  return range && dayRange(range.from, range.to);
};

/** From one visit in five, what the odd visits turn out to be changes what the
 * totals say. The detection raises its alert about bots from the same part of a
 * day, so a site is not warned at one size and told that all is well at it. */
const LARGE_ODD_SHARE = 0.2;

const isLargePart = (odd: number, visits: number): boolean => visits >= BOT_MIN_VISITS_FOR_SHARE && odd >= visits * LARGE_ODD_SHARE;

export const manyAreOdd = ({ unclear, visits }: BotParts): boolean => isLargePart(unclear, visits);

/** Whether so many visits are odd that the answer has to open with them. Not
 * beside more likely bots than that: then the bots are the news. A group that is
 * larger than all known visitors together is always named with its size, also
 * where the finished days are too few to say anything about bots. */
export function oddIsLarge({ state, parts, large }: BotAnswer): boolean {
  if (large) return true;
  return (state === "none" || state === "bots") && parts !== null
    && parts.unclear > parts.bots && manyAreOdd(parts);
}

/** Whether Notice cannot tell for most of the visits. A small share of likely bots,
 * or none, would sound like good news there. */
const mostAreUnknown = ({ visits, notChecked, unclear }: BotParts): boolean => (notChecked + unclear) * 2 > visits;

/** Whether the headline says so. Where it is about odd visits, or about bots on
 * days that are in no share, the sentence under it does. */
const headlineSaysUnknown = (answer: BotAnswer): boolean => answer.parts !== null && mostAreUnknown(answer.parts)
  && !oddIsLarge(answer) && (answer.state === "none" || (answer.state === "bots" && answer.parts.bots > 0));

/** What the page opens with when Bot Detector stopped with an error. */
export const CHECK_FAILED = "The last check for bots failed";

const looksOdd = (visits: number): string => `${visits === 1 ? "looks" : "look"} odd`;

/** The one sentence. "No bots found" would be good news, which visits that
 * Notice cannot tell are not. */
export function botHeadline(answer: BotAnswer): string {
  const found = foundHeadline(answer);
  if (headlineSaysUnknown(answer)) return `${found}, but Notice cannot tell for over half${answer.state === "none" ? " of the visits" : ""}`;
  if (!oddIsLarge(answer)) return found;
  const { parts, large } = answer;
  const odd = (parts?.unclear ?? 0) + (large?.apart ?? 0);
  const share = parts && manyAreOdd(parts) ? partPercents(parts).unclear : null;
  if (answer.state === "bots") return `${found}, and ${share ? `${share} look odd` : `${countVisits(odd)} ${looksOdd(odd)}`}`;
  const many = !parts || !share ? countVisits(odd) : parts.unclear * 2 > parts.visits ? "Most visits" : `${share} of visits`;
  return `${many} look odd, and Notice cannot tell who made them`;
}

function foundHeadline(answer: BotAnswer): string {
  if (answer.state === "none") return answer.unsure || (answer.parts && answer.parts.unclear > 0) ? "No clear bots found" : "No bots found";
  if (answer.state === "few") return "Too few visits to tell";
  if (answer.state === "failed") return CHECK_FAILED;
  if (answer.state === "cannot-tell" || answer.state === "not-collected") return "Not known yet";
  const { parts } = answer;
  if (!parts || parts.bots === 0) return `At least ${countVisits(answer.bots)} ${answer.bots === 1 ? "looks" : "look"} automated`;
  const share = parts.visits >= BOT_MIN_VISITS_FOR_SHARE ? likelyBotPercent(parts.bots, parts.visits) : null;
  return share
    ? `At least ${share} of visits look automated`
    : `At least ${formatInt(parts.bots)} of ${countVisits(parts.visits)} ${parts.bots === 1 ? "looks" : "look"} automated`;
}

/** The split in words: every visit is in it once. `most` names a rest of more than
 * half, where the headline does not. */
function splitSentence(parts: BotParts, most = mostAreUnknown(parts)): string {
  const { visits, people, bots } = parts;
  const rest = visits - people - bots;
  const other = `the other ${formatInt(rest)}${most ? ", which is more than half" : ""}`;
  const who = people === visits ? `All ${countVisits(visits)} look like people` : `${formatInt(people)} of ${countVisits(visits)} ${people === 1 ? "looks" : "look"} like people`;
  const found = `at least ${formatInt(bots)} ${bots === 1 ? "looks" : "look"} automated`;
  if (bots === 0) return rest > 0 ? `${who}. Notice cannot tell for ${other}, so bots could still be among them.` : `${who}.`;
  return rest > 0 ? `${who}, ${found}, and Notice cannot tell for ${other}.` : `${who}, and ${found}.`;
}

/** The same split where the odd visits are the news: they come first. */
function oddSentence(parts: BotParts): string {
  const { visits, people, notChecked, unclear, bots } = parts;
  const odd = `${looksOdd(unclear)}: people or bots could have made them.`;
  const first = bots > 0 ? `At least ${formatInt(bots)} of ${countVisits(visits)} ${bots === 1 ? "looks" : "look"} automated. ${formatInt(unclear)} ${odd}`
    : `${formatInt(unclear)} of ${countVisits(visits)} ${odd}`;
  const most = mostAreUnknown(parts) && unclear * 2 <= visits ? ", so Notice cannot tell for more than half of the visits" : "";
  const unseen = `For ${formatInt(notChecked)}, Google Analytics gave no device details${most}.`;
  return [first, people > 0 ? `${formatInt(people)} ${people === 1 ? "looks" : "look"} like people.` : null, notChecked > 0 ? unseen : null].filter(Boolean).join(" ");
}

/** How many visits look like people, how many look automated, and for how many
 * Notice cannot tell. */
export function answerSentence(answer: BotAnswer): string {
  const { parts, large } = answer;
  const odd = large?.apart ?? 0;
  if (odd === 0) return splitInWords(answer);
  if (botsApart(answer) > 0 || (parts && parts.unclear > 0)) {
    return `${splitInWords(answer)} Another ${countVisits(odd)} ${looksOdd(odd)} on days that Google Analytics did not report in full.`;
  }
  const alone = `${countVisits(odd)} ${looksOdd(odd)}: people or bots could have made them. They came on days that Google Analytics did not report in full, so Notice cannot say what share that is.`;
  return parts ? `${alone} On the other days, ${splitSentence(parts).replace(/^All/, "all")}` : alone;
}

function splitInWords(answer: BotAnswer): string {
  const { parts } = answer;
  const apart = botsApart(answer);
  const most = parts !== null && mostAreUnknown(parts) && !headlineSaysUnknown(answer);
  if (apart === 0) return !parts ? "" : oddIsLarge(answer) ? oddSentence(parts) : splitSentence(parts, most);
  if (parts && parts.bots > 0) {
    return `${splitSentence(parts, most)} Another ${countVisits(apart)} ${apart === 1 ? "looks" : "look"} automated on days that Google Analytics did not report in full.`;
  }
  const cannotShare = `${apart === 1 ? "It" : "They"} came on days that Google Analytics did not report in full, so Notice cannot say what share that is.`;
  if (!parts) return cannotShare;
  return `${cannotShare} On the other days, ${splitSentence(parts).replace(/^All/, "all")}`;
}

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** What a story is about, with the day its bot first came when the days shown
 * leave out some of it. */
function storyText({ text, began }: BotStory, others: string | null): string {
  return [text, others, began ? `It first came on ${formatSeriesDate(began)}.` : null].filter(Boolean).join(" ");
}

const storyDays = ({ from, to }: BotStory): string => (from === to ? `On ${formatSeriesDate(from)}` : `From ${dayRange(from, to)}`);

/** What happened on which days, in the figures of those days, for the answer at the
 * top. What other bots made then is left to the chart: near the line about the bots
 * that still come, it would read as the same number with another day. */
export const storySentence = (story: BotStory | null): string | null => story && `${storyDays(story)}, ${storyText(story, null)}`;

/** The same for the chart, with the other bots. */
export const wholeStory = (story: BotStory | null): string | null => story && `${storyDays(story)}, ${storyText(story, story.others)}`;

/** The whole story under its days as a heading. */
export const storyNote = (story: BotStory): { title: string; text: string } => ({ title: `${dayRange(story.from, story.to)}:`, text: capital(storyText(story, story.others)) });

const COMING: Record<BotComing["state"], string> = {
  coming: "Still coming",
  stopped: "Stopped",
  "too-early": "Too early to tell if it stopped",
  unknown: "Not known if it still comes",
};

/** Whether it is over, in one line. A few visits after a large day are not called
 * "still coming", and the line has both numbers. A bot that left before the
 * figures begin is only named where they have no other. */
export function comingLine({ state, coming, left, to }: BotAnswer): { word: string; rest: string } | null {
  if (coming) {
    const { visits, largest, others, othersVisits } = coming;
    const day = formatSeriesDate(coming.lastSeen);
    const more = others === 0 ? "" : ` ${others === 1 ? "Another bot still comes" : `${formatInt(others)} other bots still come`}, with ${countVisits(othersVisits)} on ${formatSeriesDate(to!)}.`;
    return largest ? { word: "Almost gone", rest: `${countVisits(visits)} on ${day}, after ${formatInt(largest.visits)} on ${formatSeriesDate(largest.date)}.${more}` }
      : { word: COMING[coming.state], rest: `last seen on ${day}${visits > 0 ? `, with ${countVisits(visits)}` : ""}.${more}` };
  }
  return left && state === "none" ? { word: "An earlier bot stopped", rest: `last seen on ${formatSeriesDate(left.lastSeen)}.` } : null;
}

/** The shares of the days the answer is about, and of no other day. */
export function answerShares(answer: BotAnswer): BotShareDay[] {
  const range = answerRange(answer);
  return range ? answer.shares.filter((day) => day.date >= range.from && day.date <= range.to) : [];
}

/** The day or days a bot is known by, when the sentence beside the figures is
 * about it: "the Jun 29 bot". Null for any other bot. */
export function knownByDay(bot: Pick<BotGroup, "id">, { story }: Pick<BotAnswer, "story">): string | null {
  if (!story || story.ref !== bot.id) return null;
  return story.from === story.to ? `the ${formatSeriesDate(story.from)} bot` : `the bot of ${dayRange(story.from, story.to)}`;
}

/** One day stands out when its share is at least twice any other day's, and by
 * this much. */
const STANDS_OUT = 0.05;
/** Days without bots at the end of the strip that are worth a sentence. */
const DAYS_WITHOUT = 3;

const shareWord = (share: number): string => (share === 0 ? "0%" : likelyBotPercent(share, 1) ?? FEW_BOTS);

/** One day's share by itself, under the pointer and for a screen reader. */
export function dayShare(share: number): string {
  const percent = likelyBotPercent(share, 1);
  return percent ? `at least ${percent}` : share > 0 ? FEW_BOTS : "none found";
}

function shareRange(shares: readonly number[]): string {
  const [low, high] = [shareWord(Math.min(...shares)), shareWord(Math.max(...shares))];
  return low === high || high === FEW_BOTS ? high : `${low} to ${high}`;
}

/** The share strip in words. A day is named and marked only when it stands out:
 * a mark on one of many like it would ask what happened then. */
export function shareSentence(shares: readonly BotShareDay[]): { day: string | null; main: string; rest: string | null } | null {
  const top = peakShare(shares);
  if (!top) return null;
  const known = shares.filter((day): day is BotShareDay & { share: number } => day.share !== null);
  const others = known.filter((day) => day.date !== top.date).map((day) => day.share);
  const next = Math.max(0, ...others);
  if (next === 0 || (top.share >= next * 2 && top.share - next >= STANDS_OUT)) {
    return {
      day: top.date,
      main: `${capital(shareWord(top.share))} on ${formatSeriesDate(top.date)}.`,
      rest: others.length === 0 ? null : next === 0 ? "None found on the other days." : `${capital(shareRange(others))} on the other days.`,
    };
  }
  const found = known.filter((day) => day.share > 0);
  const range = shareRange(found.map((day) => day.share));
  const low = Math.min(...found.map((day) => day.share));
  const steady = top.share - low <= STANDS_OUT || top.share <= low * 1.5;
  const since = known.slice(known.indexOf(found.at(-1)!) + 1);
  const visits = since.reduce((sum, day) => sum + day.visits, 0);
  const odd = since.reduce((sum, day) => sum + day.unclear, 0);
  // Without likely bots is not yet with people only.
  const but = isLargePart(odd, visits) ? `, but ${roundPercent(odd, visits)} of the visits since then look odd` : "";
  const ended = since.length >= DAYS_WITHOUT ? ` None found since ${formatSeriesDate(since[0]!.date)}${but}.` : "";
  if (found.length < known.length) return { day: null, main: `Found on ${found.length} of ${known.length} days.`, rest: `${capital(range)} ${found.length === 1 ? "then" : "on each of them"}.${ended}` };
  return steady ? { day: null, main: "About the same every day:", rest: `${range}.` } : { day: null, main: `${capital(range)} a day.`, rest: null };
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

export const firstSentence = (text: string): string => /^.*?\.(?=\s|$)/s.exec(text)?.[0] ?? text;

/** The first sentence of what is known about its pages. */
export function whereItWent(pages: BotGroupPages): string {
  return pages.basis === "unknown" ? "Pages not known" : firstSentence(pages.text).replace(/\.$/, "");
}

/** The visits of a busy time that count as unclear. The others are those that the
 * days always have, or people who stayed. */
export function unclearIn({ days }: Pick<BotCrowd, "days">, from = "", to = "9"): number {
  return days.reduce((sum, day) => sum + (day.date >= from && day.date <= to ? day.unclear ?? 0 : 0), 0);
}

/** The visits of a group that are counted under "No device details", and not under
 * what the group is. */
export function withoutDetails({ days }: Pick<BotGroup, "days">, from: string, to: string): number {
  return days.reduce((sum, day) => sum + (day.date >= from && day.date <= to ? day.notChecked ?? 0 : 0), 0);
}

/** The visits of an unclear group that count as unclear: not those without device
 * details, nor those that a person has called real people or a bot. */
export function oddIn({ days }: Pick<BotGroup, "days">, from: string, to: string): number {
  return days.reduce((sum, day) => sum + (day.date >= from && day.date <= to ? day.visits - (day.notChecked ?? 0) - (day.people ?? 0) - (day.bots ?? 0) : 0), 0);
}

/** The visits of a group on the days that its row does not show. An answer decides
 * these too. */
export function onOtherDays({ days }: Pick<BotGroup, "days">, from: string, to: string): { visits: number; from: string; to: string } | null {
  const others = days.filter((day) => day.visits > 0 && (day.date < from || day.date > to));
  const [first, last] = [others[0], others.at(-1)];
  return first && last ? { visits: others.reduce((sum, day) => sum + day.visits, 0), from: first.date, to: last.date } : null;
}

/** What stands beside "Unclear": a hint, which is often wrong, and no verdict. */
export function leaningHint(leaning: BotLeaning): string | null {
  return leaning === "bot" ? "maybe a bot" : leaning === "people" ? "maybe people" : null;
}

/** The first day of the unbroken run up to the newest one that Google Analytics
 * is still counting. */
export function countingFrom(days: readonly Pick<BotDay, "date" | "provisional">[]): string | null {
  const first = days.findIndex((_, index) => days.slice(index).every((day) => day.provisional));
  return days[first]?.date ?? null;
}

/** The newest `range` days whose bots are known, and what leaving those out
 * leaves. `gaps` are the days between that are in none of these numbers, and those
 * that can still change. Null when there is no day to show. */
export function withoutBots(all: readonly BotDay[], range: number) {
  const end = all.at(-1)?.date;
  if (!end) return null;
  const start = shiftLabel(end, 1 - range);
  const days = all.filter((day) => day.date >= start && day.basis === "devices" && !day.truncated);
  const from = days[0]?.date;
  const to = days.at(-1)?.date;
  if (!from || !to) return null;
  const total = (part: "visits" | "bots" | "unclear" | "notChecked") => days.reduce((sum, day) => sum + (day[part] ?? 0), 0);
  const { missing } = botDayGaps({ days: all }, from, to);
  const tail = countingFrom(days);
  const gaps: BotDayGaps = {
    missing,
    cut: all.filter((day) => day.date > from && day.date < to && !days.includes(day)).map((day) => day.date),
    // The chart itself marks the newest ones.
    counting: days.filter((day) => day.provisional && (tail === null || day.date < tail)).map((day) => day.date),
  };
  return {
    days, from, to, gaps, length: (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1,
    visits: total("visits"), bots: total("bots"), unclear: total("unclear"), notChecked: total("notChecked"),
  };
}
