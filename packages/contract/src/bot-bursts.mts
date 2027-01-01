// The days on which bots change what a site's numbers say, and one sentence
// about each. The report's notes, the page and the alert read the same bursts,
// so they cannot disagree about when one began or how large it was.

import type { BotCertainty, BotDay, BotGroup, BotNote, BotReport } from './bot-detector.mts';

/** Bots change what a day says from one visit in five. Under 50 visits Notice is
 * never very sure of a bot, and the total of a small site moves that much alone. */
const LARGE = { visits: 50, share: 0.2 };
/** A bot is new when it makes twice its usual visits: those of the middle day of
 * the two weeks before. Fewer than seven earlier days do not say what is usual. */
const NEW = { timesUsual: 2, usualDays: 14, leastDays: 7 };
/** Five days in a row always hold at least three working days. */
export const GONE_DAYS = 5;

/** How long a bot may stay away before it counts as gone: twice its longest pause
 * so far, and at least `GONE_DAYS`. The days it came on, and the days that GA4
 * has finished counting, both oldest first. */
export function absenceOf(own: readonly string[], counted: readonly string[]): { longestPause: number; needed: number } {
  const [first = ''] = own;
  const last = own[own.length - 1] ?? '';
  let longestPause = 0;
  let pause = 0;
  for (const date of counted.filter((value) => value >= first && value <= last)) {
    pause = own.includes(date) ? 0 : pause + 1;
    longestPause = Math.max(longestPause, pause);
  }
  return { longestPause, needed: Math.max(GONE_DAYS, longestPause * 2) };
}

type BurstReport = Pick<BotReport, 'days' | 'groups'>;

export interface BotBurst {
  /** The first and last day on which it was large. */
  from: string;
  to: string;
  /** It has been away for `GONE_DAYS` counted days. */
  over: boolean;
  /** The bots' visits and all visits, on the days from `from` to `to` that can
   * show them. */
  bots: number;
  visits: number;
  /** Visits of every other bot on the same days. */
  others: number;
  /** The bots' visits on their busiest day. */
  peak: number;
  /** Largest first, each with the days on which it was part of the burst: one that
   * ends before the others can come back as a burst of its own. */
  groups: BurstGroup[];
  /** The least sure of its groups. Null when a person confirmed each. */
  certainty: BotCertainty | null;
  /** Its days that GA4 was still counting. */
  counting: string[];
  /** The days between that are in no number, because GA4 cut them or described no
   * device. */
  leftOut: string[];
}

export interface BurstGroup { group: BotGroup; visits: number; from: string; to: string }

const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0);

function middle(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const at = Math.floor(sorted.length / 2);
  const upper = sorted[at] ?? 0;
  return sorted.length % 2 === 1 ? upper : ((sorted[at - 1] ?? upper) + upper) / 2;
}

export const isLarge = (bots: number, day: BotDay): boolean => bots >= LARGE.visits && bots >= day.visits * LARGE.share;

/** Notice calls a group a bot by its device only. Page crawls are never one,
 * unless a person says so. */
export const isLikelyBot = (group: BotGroup): boolean => group.verdict === 'bot';

/** The visits of a group's day that share its verdict. */
export const certain = ({ visits, unclear, notChecked = 0, people = 0, bots = 0 }: BotGroup['days'][number]): number => visits - unclear - notChecked - people - bots;

/** How many of them are a bot's. In a row that a person called people, a newer answer
 * can call a part a bot. */
export const botsIn = (group: BotGroup, day: BotGroup['days'][number]): number => (group.verdict === 'bot' ? certain(day) : day.bots ?? 0);

/** Groups that are followed together, and the days that can show them. */
interface Track { groups: BotGroup[]; days: BotDay[]; on: Map<string, number> }

function track(groups: BotGroup[], days: BotDay[]): Track {
  const on = new Map<string, number>();
  for (const group of groups) for (const day of group.days) on.set(day.date, (on.get(day.date) ?? 0) + botsIn(group, day));
  // A day that GA4 cut had more visits than it states, so it cannot say how
  // much of it was bots.
  return { groups, days: days.filter((day) => !day.truncated), on };
}

const wasLarge = ({ days, on }: Track): boolean => days.some((day) => isLarge(on.get(day.date) ?? 0, day));

/** Each large bot is followed alone, because each has its own cause and its own
 * fix. Bots that are small one by one are followed as one: a bot that changes
 * its screen on every visit looks like many. Page crawls name no device, so all
 * of them are one too. */
function tracks(report: BurstReport, counts: (group: BotGroup) => boolean): Track[] {
  const byDevice = report.days.filter((day) => day.basis === 'devices');
  const devices = report.groups.filter((group) => group.kind !== 'page-crawl' && counts(group)).map((group) => track([group], byDevice));
  return [
    ...devices.filter(wasLarge),
    track(devices.filter((entry) => !wasLarge(entry)).flatMap((entry) => entry.groups), byDevice),
    track(report.groups.filter((group) => group.kind === 'page-crawl' && counts(group)), report.days),
  ].filter((entry) => entry.groups.length > 0);
}

/** Days on which a bot stayed large, without the short gaps in between. */
interface Stretch { from: string; to: string; over: boolean }

/** The stretches that these groups began as something new. */
function stretches({ groups, days, on }: Track, known: (groups: BotGroup[], date: string) => boolean): Stretch[] {
  const found: Stretch[] = [];
  let quiet = 0;
  for (const [index, day] of days.entries()) {
    const visits = on.get(day.date) ?? 0;
    const last = found.at(-1);
    const current = last && !last.over ? last : null;
    if (isLarge(visits, day)) {
      quiet = 0;
      if (current) {
        current.to = day.date;
        continue;
      }
      const before = days.slice(Math.max(0, index - NEW.usualDays), index).map((earlier) => on.get(earlier.date) ?? 0);
      const isNew = before.length >= NEW.leastDays && visits >= middle(before) * NEW.timesUsual;
      if (isNew || known(groups, day.date)) found.push({ from: day.date, to: day.date, over: false });
    } else if (current && !day.provisional) {
      quiet += 1;
      current.over = quiet >= GONE_DAYS;
    }
  }
  return found;
}

const ORDER: BotCertainty[] = ['medium', 'high'];

/**
 * Every burst in the report, oldest first. Bots that became large on the same
 * day are one burst. `known` says that a large day belongs to a burst somebody
 * was already told about: its first days leave the report one by one, and what
 * is left would look like a bot that was always there.
 */
export function botBursts(
  report: BurstReport,
  counts: (group: BotGroup) => boolean = isLikelyBot,
  known: (groups: BotGroup[], date: string) => boolean = () => false,
): BotBurst[] {
  const byStart = new Map<string, (Stretch & { track: Track })[]>();
  for (const entry of tracks(report, counts)) {
    for (const stretch of stretches(entry, known)) byStart.set(stretch.from, [...(byStart.get(stretch.from) ?? []), { ...stretch, track: entry }]);
  }
  return [...byStart].sort(([left], [right]) => left.localeCompare(right)).map(([from, parts]): BotBurst => {
    const to = parts.reduce((last, part) => (part.to > last ? part.to : last), from);
    const shows = (part: typeof parts[number], day: BotDay) => day.date >= part.from && day.date <= part.to && part.track.days.includes(day);
    const between = report.days.filter((day) => day.date >= from && day.date <= to);
    const days = between.filter((day) => parts.some((part) => shows(part, day)));
    const daily = days.map((day) => sum(parts.filter((part) => shows(part, day)).map((part) => part.track.on.get(day.date) ?? 0)));
    const groups = parts.flatMap((part) => part.track.groups.map((group): BurstGroup =>
      ({ group, visits: visitsOn(group, days.filter((day) => shows(part, day))), from: part.from, to: part.to })))
      .filter((entry) => entry.visits > 0).sort((left, right) => right.visits - left.visits || left.group.id.localeCompare(right.group.id));
    const sure = groups.flatMap(({ group }) => group.certainty ?? []);
    const bots = sum(daily);
    return {
      from, to, over: parts.every((part) => part.over),
      bots, visits: sum(days.map((day) => day.visits)), others: Math.max(0, sum(days.map((day) => day.bots ?? 0)) - bots), peak: Math.max(0, ...daily),
      groups, certainty: ORDER.find((level) => sure.includes(level)) ?? null,
      counting: days.filter((day) => day.provisional).map((day) => day.date),
      leftOut: between.filter((day) => !days.includes(day)).map((day) => day.date),
    };
  });
}

function visitsOn(group: BotGroup, days: readonly BotDay[]): number {
  const dates = new Set(days.map((day) => day.date));
  return sum(group.days.filter((day) => dates.has(day.date)).map((day) => botsIn(group, day)));
}

// ---------------------------------------------------------------------------
// In words
// ---------------------------------------------------------------------------

/** The section of pages that lie directly under the site's address. */
export const TOP_LEVEL = 'pages at the top level';

export const formatCount = (value: number): string => Math.round(value).toLocaleString('en-US');

export function listed(values: string[], most = 3): string {
  const shown = values.slice(0, most);
  const rest = values.length - shown.length;
  if (rest > 0) return `${shown.join(', ')} and ${rest} more`;
  return shown.length < 2 ? shown.join('') : `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}`;
}

export function describeSections(sections: { section: string; visits: number }[]): string {
  const total = sum(sections.map((entry) => entry.visits));
  const main: string[] = [];
  let covered = 0;
  for (const entry of sections) {
    if (covered >= total * 0.6 || main.length === 3) break;
    main.push(entry.section === TOP_LEVEL ? entry.section : `pages under ${entry.section}`);
    covered += entry.visits;
  }
  return listed(main).replace(/(?<=, |and )pages under /g, '');
}

/** What these groups did, out of all the visits of the same days, and what the
 * other bots added. */
function sentence(groups: { group: BotGroup; visits: number }[], all: number, others: number): string {
  const visits = sum(groups.map((entry) => entry.visits));
  const [first] = groups;
  const { pages } = first?.group ?? {};
  // A group's pages are known for all its days together, so they say something
  // about these days only when most of its visits fell on them.
  const where = groups.length === 1 && first && pages && pages.sections.length > 0 && first.visits >= first.group.visits / 2
    ? `, ${pages.basis === 'concluded' ? 'probably mostly' : 'mostly'} to ${describeSections(pages.sections)}` : '';
  const total = formatCount(all);
  const what = groups.every((entry) => entry.group.kind === 'page-crawl')
    ? `${formatCount(visits)} of ${total} visits look automated${where}. They went to many rarely visited pages, about one to each.`
    : `${groups.length === 1 ? 'One bot' : `${groups.length} bots`} made ${formatCount(visits)} of ${total} visits${where}.`;
  return others >= 1 ? `${what} Other bots made ${formatCount(others)}.` : what;
}

/** One note for each burst, and one for each other run of days that bots filled:
 * they were always there, or Notice is not sure enough to raise anything. */
export function burstNotes(report: BurstReport): BotNote[] {
  const bursts = botBursts(report);
  const notes = bursts.map((burst): BotNote => ({
    date: burst.from, to: burst.to, kind: 'bot-burst', ref: burst.groups[0]?.group.id ?? null, alert: true,
    text: sentence(burst.groups, burst.visits, burst.others),
  }));
  const runs: { from: string; to: string }[] = [];
  let last: string | null = null;
  const shown = report.days.filter((day) => !day.truncated);
  for (const day of shown) {
    const told = bursts.some((burst) => burst.from <= day.date && burst.to >= day.date);
    if (told || !isLarge(day.bots ?? 0, day)) last = null;
    else {
      const run = runs.at(-1);
      if (run && last !== null) run.to = day.date;
      else runs.push({ from: day.date, to: day.date });
      last = day.date;
    }
  }
  for (const { from, to } of runs) {
    const days = shown.filter((day) => day.date >= from && day.date <= to);
    const [top] = report.groups.filter((group) => group.verdict === 'bot').map((group) => ({ group, visits: visitsOn(group, days) }))
      .filter((entry) => entry.visits > 0).sort((left, right) => right.visits - left.visits);
    if (top) {
      const others = sum(days.map((day) => day.bots ?? 0)) - top.visits;
      notes.push({ date: from, to, kind: 'bot-burst', ref: top.group.id, alert: false, text: sentence([top], sum(days.map((day) => day.visits)), others) });
    }
  }
  return notes;
}
