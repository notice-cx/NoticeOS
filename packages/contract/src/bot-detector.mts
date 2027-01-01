// What Bot Detector says about a site's visits, and the arithmetic every reader
// of it shares: one range of days, a person's corrections, and direct visits.
//
// `scripts/bot-detector.mts` makes the verdicts while a panel is built. Nothing
// here judges a visit. A page, an alert or another finding that needs a bot
// count calls these functions, so no two places can count differently.

import { burstNotes } from './bot-bursts.mts';

export type BotCertainty = 'high' | 'medium';

/** `unclear` is an answer: something is odd, and people could still explain it. */
export type BotVerdict = 'bot' | 'unclear' | 'people';

/** Which way an unclear group looks, or null when nothing says. */
export type BotLeaning = 'bot' | 'people' | null;

/** One fact behind a verdict. `context` is worth knowing and never a reason. */
export interface BotEvidence {
  sign: string;
  weight: 'strong' | 'supporting' | 'context';
  /** For a site owner. */
  text: string;
  /** The figures, for a reader who wants to check them. */
  detail: string | null;
  /** The reports the fact was read from. */
  reports: string[];
  /** True when two reports were put together to reach it. */
  concluded: boolean;
}

export interface BotGroupDay {
  date: string;
  visits: number;
  /** The part of `visits` that came from a known source and does not share the
   * group's behavior. It counts as unclear, also in a bot group. */
  unclear: number;
  /** Visits GA4 counted as engaged, or null when a row does not state it. */
  engaged: number | null;
  /** The main version of the browser that most visits had. */
  version: number | null;
}

export interface BotGroupPages {
  /** `read`: the page report names the group's screen. `concluded`: the pages
   * that got unusual visits on the same day fit the group's size. */
  basis: 'read' | 'concluded' | 'unknown';
  /** How many of any 100 of its visits opened a page that none of the others
   * opened, or null when the reports cannot say. */
  per100: number | null;
  text: string;
  /** Parts of the site by first path segment, largest first. `usual` is what the
   * same part gets on other days, or null where only the group's visits are known. */
  sections: { section: string; visits: number; usual: number | null }[];
  /** Pages the report names, largest first. */
  examples: { page: string; visits: number }[];
}

/** `quiet`: missing for a while, too short to call it gone. `unknown`: it could
 * still be here, below what the report lists. */
export type BotGroupState = 'active' | 'quiet' | 'gone' | 'unknown';

/** What a page could check to leave this group out of analytics. A rule is either
 * offered, with who it could wrongly affect, or not offered, with the reason. */
export interface BotFix {
  /** The rule in one sentence, or why there is none. */
  text: string;
  /** Null when no rule is offered. One exact screen size, and never a browser
   * version: a person's browser can report the same one. */
  conditions: { browsers: string[]; operatingSystems: string[]; screens: string[] } | null;
  /** The group's visits the conditions match. */
  catches: number;
  /** Other listed visits the conditions match: people a rule would leave out. */
  othersMatched: number;
  /** Every other listed visit with the same screen size, on any device. */
  sameScreen: number;
  /** Who the rule could wrongly affect, with the two counts in words. */
  affected: string;
  /** What to try once the rule is in place. Empty without a rule. */
  tests: string[];
}

/** A person's answer about something that looked different then. Notice shows its
 * own verdict again. */
export interface OutdatedCorrection { verdict: 'bot' | 'people' }

export interface BotGroup {
  /** Stays the same when the browser is updated and from one panel to the next.
   * At most 200 characters, like a crowd's. */
  id: string;
  kind: 'device' | 'page-crawl';
  name: string;
  verdict: BotVerdict;
  /** How sure Notice is that it is a bot. Null for every other verdict. */
  certainty: BotCertainty | null;
  leaning: BotLeaning;
  /** One sentence. */
  why: string;
  visits: number;
  firstSeen: string;
  lastSeen: string;
  days: BotGroupDay[];
  status: { state: BotGroupState; text: string };
  /** Dates of this group that GA4 was still counting. */
  provisionalDates: string[];
  evidence: BotEvidence[];
  missing: string[];
  pages: BotGroupPages;
  fix: BotFix;
  /** Only on an unclear group: what `fix` becomes when a person calls it a bot. */
  fixIfBot?: BotFix;
  /** The group's Direct visits, and how many of them GA4 counted as engaged. */
  direct: { visits: number; engaged: number | null };
  technical: {
    browsers: string[];
    versions: string[];
    operatingSystems: string[];
    screens: string[];
    languages: string[];
    channels: string[];
    pagesPerVisit: number | null;
    engagedShare: number | null;
    secondsPerVisit: number | null;
  };
  /** Set once a person has spoken: what Notice says. It can be the same. */
  corrected?: { from: BotVerdict };
  outdatedCorrection?: OutdatedCorrection;
}

/** A busy day, page or source that could be mistaken for a bot. */
export interface BotCrowd {
  id: string;
  kind: 'busy-days' | 'page' | 'source';
  title: string;
  from: string;
  to: string;
  page: string | null;
  source: string | null;
  visits: number;
  /** What the same days, page or source usually get. */
  usual: number;
  /** Only a person's correction makes a crowd a bot. */
  verdict: BotVerdict;
  /** How sure Notice is that they are people. Null for every other verdict. */
  certainty: BotCertainty | null;
  leaning: BotLeaning;
  why: string;
  evidence: BotEvidence[];
  missing: string[];
  /** The visits above the usual number, by day. */
  days: { date: string; extra: number }[];
  /** The Direct part of those visits, and how many of them were engaged. */
  direct: { visits: number; engaged: number | null };
  provisional: boolean;
  corrected?: { from: BotVerdict };
  outdatedCorrection?: OutdatedCorrection;
}

/** One day. Null is unknown, and never zero. */
export interface BotDay {
  date: string;
  /** `devices`: visits were sorted by device. `pages`: only landing pages are
   * known, so a visit is unsorted unless it belongs to a page crawl. */
  basis: 'devices' | 'pages';
  visits: number;
  /** Notice itself names bots by their device only. */
  bots: number | null;
  /** The part of `bots` that a person found in the page report, on a day that is
   * counted by device. Two reports never make one share. */
  botsFromPages?: number;
  unclear: number | null;
  /** Visits with no sign of automation. */
  people: number | null;
  /** Visits that could not be checked: the report adds them up without
   * describing them. They are part of no other number. */
  notChecked: number;
  provisional: boolean;
  /** GA4 cut the report, so the day had more visits than this. */
  truncated: boolean;
}

export interface BotNote {
  /** The first and last day it is about. */
  date: string;
  to: string;
  kind: 'bot-burst' | 'page-crawl' | 'crowd';
  text: string;
  /** The group or crowd it is about. */
  ref: string | null;
  /** True for a burst: a bot that Notice is at least fairly sure of, or a person
   * confirmed, was new and large from `date`. */
  alert: boolean;
}

export type BotReportState = 'ready' | 'not-enough-data' | 'not-collected';

export interface BotReport {
  version: 1;
  state: BotReportState;
  detail: string;
  window: { start: string; end: string } | null;
  days: BotDay[];
  groups: BotGroup[];
  /** Groups left out of `groups` to keep the report small. Their visits are in `days`. */
  groupsNotListed: { groups: number; visits: number };
  crowds: BotCrowd[];
  notes: BotNote[];
  /** Direct visits the device report describes, over its days. */
  direct: { from: string; to: string; visits: number; engaged: number | null } | null;
  missing: string[];
}

/** A stored report, or null when there is none this version can read. Null is
 * "not analyzed yet" and never "no bots". */
export function readBotReport(json: string | null | undefined): BotReport | null {
  let report: Partial<BotReport> | null;
  try {
    report = JSON.parse(json ?? 'null') as Partial<BotReport> | null;
  } catch {
    return null;
  }
  const lists = [report?.days, report?.groups, report?.crowds, report?.notes, report?.missing];
  return report?.version === 1 && typeof report.state === 'string' && lists.every(Array.isArray) ? report as BotReport : null;
}

export interface BotCorrection {
  /** The `id` of a group or a crowd. */
  id: string;
  verdict: 'bot' | 'people';
  /** What it looked like when the person answered. Without it the answer is
   * always applied. */
  mark?: BotMark | null;
}

/** What a group or a crowd looked like on the day of a person's answer. */
export interface BotMark {
  from: string;
  to: string;
  /** The visits of its busiest day. */
  busiest: number;
  engaged: number | null;
  version: number | null;
  per100: number | null;
}

export interface BotSummary {
  from: string;
  to: string;
  /** `not-known-yet`: every day by device is still being counted or was cut, and
   * no bot was found on them so far. */
  state: 'bots-found' | 'no-bots-found' | 'not-known-yet' | 'cannot-tell' | 'not-enough-data' | 'no-data';
  visits: number;
  bots: number | null;
  unclear: number | null;
  people: number | null;
  notChecked: number;
  /** Bots among the visits of one report. A floor, because some visits could not
   * be checked and some are unclear. Null when no day can say, and never zero
   * while bots were found on other days. */
  share: { value: number; bots: number; visits: number; days: number; basis: BotDay['basis'] } | null;
  /** Bots that the share cannot hold, with the reason in words. */
  outsideShare: { bots: number; dates: string[]; text: string } | null;
  provisionalDates: string[];
  /** Days that GA4 cut, so they had more visits than they state. */
  truncatedDates: string[];
  /** Days of the report's period for which nothing was collected. */
  missingDates: string[];
  /** Days without device data in the range. */
  pageOnlyDates: string[];
  groups: (BotGroup & { visitsInRange: number })[];
  crowds: BotCrowd[];
}

/** Under this many visits a share would move by whole points with each visit. */
export const BOT_MIN_VISITS_FOR_SHARE = 100;

const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0);

/** A sum that stays unknown when no day knows its part. */
function knownSum(days: BotDay[], field: 'bots' | 'unclear' | 'people'): number | null {
  const known = days.map((day) => day[field]).filter((value) => value !== null);
  return known.length === 0 ? null : sum(known);
}

const nextDay = (date: string): string => new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
const dayName = (date: string): string => new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/** The share of one report's days, and the bots that it cannot hold. */
function shareOf(days: BotDay[]): Pick<BotSummary, 'share' | 'outsideShare'> {
  // Days by device and days by page come from different reports, so a share never
  // mixes them. A day that GA4 cut had more visits than it states, so its share
  // would be too high.
  const byDevice = days.filter((day) => day.basis === 'devices');
  const basis = byDevice.length > 0 ? 'devices' : 'pages';
  const inside = (byDevice.length > 0 ? byDevice : days.filter((day) => day.bots !== null)).filter((day) => !day.truncated);
  const visits = sum(inside.map((day) => day.visits));
  const bots = sum(inside.map((day) => (day.bots ?? 0) - (day.botsFromPages ?? 0)));
  const outside = days.map((day) => ({ day, bots: inside.includes(day) ? day.botsFromPages ?? 0 : day.bots ?? 0 })).filter((entry) => entry.bots > 0);
  const [first] = outside;
  const last = outside[outside.length - 1];
  const reasons = [
    ...(outside.some(({ day }) => day.truncated) ? ['Google Analytics cut its report, so the day had more visits than it states'] : []),
    ...(outside.some(({ day }) => !day.truncated) ? ['only the page report shows them, and it counts visits differently'] : []),
  ];
  return {
    share: visits < BOT_MIN_VISITS_FOR_SHARE || (bots === 0 && outside.length > 0) ? null
      : { value: bots / visits, bots, visits, days: inside.length, basis },
    outsideShare: !first || !last ? null : {
      bots: sum(outside.map((entry) => entry.bots)),
      dates: outside.map(({ day }) => day.date),
      text: `${wholeNumber(sum(outside.map((entry) => entry.bots)))} bot visits ${first === last ? `on ${dayName(first.day.date)}` : `on ${outside.length} days from ${dayName(first.day.date)} to ${dayName(last.day.date)}`} are not part of a share: ${reasons.join(', or ')}.`,
    },
  };
}

/** One range of days, both ends included. */
export function summarizeBotReport(report: BotReport, from: string, to: string): BotSummary {
  const inRange = (date: string) => date >= from && date <= to;
  const days = report.days.filter((day) => inRange(day.date));
  const byDevice = days.filter((day) => day.basis === 'devices');
  const counted = byDevice.filter((day) => !day.provisional && !day.truncated);
  const { share, outsideShare } = shareOf(days);
  const bots = knownSum(days, 'bots');
  const missingDates: string[] = [];
  if (report.window) {
    const have = new Set(days.map((day) => day.date));
    const end = to < report.window.end ? to : report.window.end;
    for (let date = from > report.window.start ? from : report.window.start; date <= end; date = nextDay(date)) if (!have.has(date)) missingDates.push(date);
  }
  const groups = report.groups
    .map((group) => ({ ...group, visitsInRange: sum(group.days.filter((day) => inRange(day.date)).map((day) => day.visits)) }))
    .filter((group) => group.visitsInRange > 0)
    .sort((left, right) => right.visitsInRange - left.visitsInRange || left.id.localeCompare(right.id));
  const state: BotSummary['state'] =
    days.length === 0 ? 'no-data'
      : (bots ?? 0) > 0 ? 'bots-found'
        : byDevice.length === 0 ? 'cannot-tell'
          : counted.length === 0 ? 'not-known-yet'
            : sum(counted.map((day) => day.visits)) < BOT_MIN_VISITS_FOR_SHARE ? 'not-enough-data'
              : 'no-bots-found';
  return {
    from,
    to,
    state,
    visits: sum(days.map((day) => day.visits)),
    bots,
    unclear: knownSum(days, 'unclear'),
    people: knownSum(days, 'people'),
    notChecked: sum(days.map((day) => day.notChecked)),
    // Days that are still being counted say nothing about a site without bots.
    share: state === 'bots-found' || state === 'no-bots-found' ? share : null,
    outsideShare,
    provisionalDates: days.filter((day) => day.provisional).map((day) => day.date),
    truncatedDates: days.filter((day) => day.truncated).map((day) => day.date),
    missingDates,
    pageOnlyDates: days.filter((day) => day.basis === 'pages').map((day) => day.date),
    groups,
    crowds: report.crowds.filter((crowd) => crowd.from <= to && crowd.to >= from),
  };
}

const NO_FIX_FOR_PEOPLE: BotFix = {
  text: 'There is nothing to fix. A person said these are real people.', conditions: null,
  catches: 0, othersMatched: 0, sameScreen: 0, affected: 'A rule would leave out these people.', tests: [],
};

// ---------------------------------------------------------------------------
// A person's corrections
// ---------------------------------------------------------------------------

/** What of a group's look may move before an answer about it no longer fits. A
 * school that a person cleared and a bot that comes later can have the same
 * device, and then only this tells them apart. */
const CHANGED = {
  /** Its busiest day is three times as large, and by 50 visits. */
  size: 3, visits: 50,
  /** So many visits since the answer, to compare rates at all. */
  since: 20,
  /** Three visits in ten more, or fewer, were engaged. */
  engaged: 0.3,
  /** Browsers are updated and never go back by more than a version or two. */
  versions: 3,
  /** It opens far more, or far fewer, pages of their own. */
  per100: 40,
};

interface Look { days: { date: string; visits: number; engaged: number | null; version: number | null }[]; per100: number | null }

const lookOf = (item: BotGroup | BotCrowd): Look => ('pages' in item
  ? { days: item.days, per100: item.pages.per100 }
  : { days: item.days.map((day) => ({ date: day.date, visits: day.extra, engaged: null, version: null })), per100: null });

function rate(days: Look['days']): number | null {
  const visits = sum(days.map((day) => day.visits));
  const engaged = days.map((day) => day.engaged);
  return visits === 0 || engaged.includes(null) ? null : sum(engaged.map((value) => value ?? 0)) / visits;
}

/** The version of the day with the most visits. */
const versionOf = (days: Look['days']): number | null =>
  days.reduce((left: Look['days'][number] | null, right) => (left && left.visits >= right.visits ? left : right), null)?.version ?? null;

/** What to keep with a person's answer about a group or a crowd, or null when
 * the report does not have it. */
export function botMark(report: BotReport, id: string): BotMark | null {
  const item = report.groups.find((group) => group.id === id) ?? report.crowds.find((crowd) => crowd.id === id);
  if (!item) return null;
  const { days, per100 } = lookOf(item);
  const [first] = days;
  const last = days[days.length - 1];
  return !first || !last ? null
    : { from: first.date, to: last.date, busiest: Math.max(...days.map((day) => day.visits)), engaged: rate(days), version: versionOf(days), per100 };
}

const isFar = (left: number | null, right: number | null, by: number): boolean => left !== null && right !== null && Math.abs(left - right) >= by;

/** Whether what came after the answer looks like something else. */
function hasChanged(item: BotGroup | BotCrowd, mark: BotMark): boolean {
  const { days, per100 } = lookOf(item);
  const since = days.filter((day) => day.date > mark.to);
  // Visits that nothing but their pages describe can belong to anybody. An answer
  // about them covers the days it was given for, and the ones that follow on.
  if ('kind' in item && item.kind === 'page-crawl' && since.length > 0 && !followsOn(days, mark.to)) return true;
  if (sum(since.map((day) => day.visits)) < CHANGED.since) return false;
  const busiest = Math.max(...since.map((day) => day.visits));
  const [now, before] = [versionOf(since), mark.version];
  return (busiest >= mark.busiest * CHANGED.size && busiest >= mark.busiest + CHANGED.visits) ||
    isFar(rate(since), mark.engaged, CHANGED.engaged) ||
    (now !== null && before !== null && now <= before - CHANGED.versions) ||
    isFar(per100, mark.per100, CHANGED.per100);
}

function followsOn(days: { date: string }[], from: string): boolean {
  let last = from;
  for (const { date } of days.filter((day) => day.date > from)) {
    if (date !== nextDay(last)) return false;
    last = date;
  }
  return true;
}

/** A crowd is named after its first day. When that day has left the report, the
 * days that remain are still the crowd a person answered about. */
function answerFor(crowd: BotCrowd, corrections: readonly BotCorrection[]): BotCorrection | undefined {
  const nameOf = (id: string) => id.slice(0, id.lastIndexOf(':'));
  return corrections.find((correction) => correction.id === crowd.id) ??
    corrections.find(({ id, mark }) => mark && nameOf(id) === nameOf(crowd.id) && mark.from <= crowd.from && mark.to >= crowd.from);
}

/** Where a group's visits count on a day. */
function groupParts(verdict: BotVerdict, day: BotGroupDay) {
  if (verdict === 'bot') return { bots: day.visits - day.unclear, unclear: day.unclear, people: 0 };
  return verdict === 'unclear'
    ? { bots: 0, unclear: day.visits, people: 0 }
    : { bots: 0, unclear: 0, people: day.visits };
}

/**
 * The report as a person corrected it. Their word replaces Notice's in every
 * number. Pure, so leaving a correction out is the undo.
 *
 * A corrected group's visits move on every day, and "bot" is said of the whole
 * group, so nothing of it stays unclear. A crowd has no rows of its own in the
 * device report: calling it a bot moves its visits above the usual number, from
 * the people of that day first and then from the visits that could not be
 * checked. Two crowds of one day can be the same visits, so the larger counts.
 */
export function applyBotCorrections(report: BotReport, corrections: readonly BotCorrection[]): BotReport {
  if (corrections.length === 0) return report;
  const byId = new Map(corrections.map((correction) => [correction.id, correction]));
  const wanted = new Map<string, 'bot' | 'people'>();
  /** What a person says of it now, or a note that they said it of something else. */
  const answer = (item: BotGroup | BotCrowd, correction: BotCorrection): { outdatedCorrection: OutdatedCorrection } | null => {
    if (correction.mark && hasChanged(item, correction.mark)) return { outdatedCorrection: { verdict: correction.verdict } };
    wanted.set(correction.id, correction.verdict);
    return null;
  };
  const days = new Map(report.days.map((day) => [day.date, { ...day }]));
  const groups = report.groups.map((group): BotGroup => {
    const correction = byId.get(group.id);
    if (!correction) return group;
    const outdated = answer(group, correction);
    if (outdated) return { ...group, ...outdated };
    const { verdict } = correction;
    const groupDays = group.days.map((before) => {
      const after = { ...before, unclear: verdict === 'bot' ? 0 : before.unclear };
      const day = days.get(before.date);
      const was = groupParts(group.verdict, before);
      const now = groupParts(verdict, after);
      if (day) {
        for (const part of ['bots', 'unclear', 'people'] as const) {
          const change = now[part] - was[part];
          if (change !== 0) day[part] = Math.max(0, (day[part] ?? 0) + change);
        }
        if (group.kind === 'page-crawl' && now.bots > 0 && day.basis === 'devices') day.botsFromPages = (day.botsFromPages ?? 0) + now.bots;
      }
      return after;
    });
    const fix = verdict === 'bot' ? group.fixIfBot ?? group.fix : NO_FIX_FOR_PEOPLE;
    return { ...group, verdict, certainty: null, leaning: null, days: groupDays, fix, corrected: { from: group.verdict } };
  });
  const extra = new Map<string, number>();
  const renamed = new Map<string, string>();
  const crowds = report.crowds.map((crowd): BotCrowd => {
    const correction = answerFor(crowd, corrections);
    if (!correction) return crowd;
    const outdated = answer(crowd, correction);
    // It keeps the name it was answered under, so taking the answer back finds it.
    if (correction.id !== crowd.id) renamed.set(crowd.id, correction.id);
    if (outdated) return { ...crowd, id: correction.id, ...outdated };
    const { verdict } = correction;
    if (verdict === 'bot') {
      for (const day of crowd.days) extra.set(day.date, Math.max(extra.get(day.date) ?? 0, day.extra));
    }
    return { ...crowd, id: correction.id, verdict, certainty: null, leaning: null, corrected: { from: crowd.verdict } };
  });
  for (const [date, visits] of extra) {
    const day = days.get(date);
    if (!day) continue;
    const people = Math.min(visits, day.people ?? 0);
    const unchecked = Math.min(visits - people, day.notChecked);
    if (people > 0) day.people = (day.people ?? 0) - people;
    day.notChecked -= unchecked;
    day.bots = (day.bots ?? 0) + people + unchecked;
    if (day.basis === 'devices') day.botsFromPages = (day.botsFromPages ?? 0) + people + unchecked;
  }
  const corrected = { ...report, days: report.days.map((day) => days.get(day.date) ?? day), groups, crowds };
  if (wanted.size === 0) return corrected;
  // A sentence about a burst counts every bot of its days, so any correction can
  // change it.
  const bursts = burstNotes(corrected);
  const kept = report.notes.map((note) => (note.ref !== null && renamed.has(note.ref) ? { ...note, ref: renamed.get(note.ref) ?? note.ref } : note))
    .filter((note) => note.kind !== 'bot-burst' &&
      (note.ref === null || !wanted.has(note.ref) || wanted.get(note.ref) === (note.kind === 'crowd' ? 'people' : 'bot')) &&
      !(note.kind === 'page-crawl' && bursts.some((burst) => burst.date <= note.date && burst.to >= note.date)));
  return { ...corrected, notes: [...kept, ...bursts].sort((left, right) => left.date.localeCompare(right.date)) };
}

/** One side of a fix: the counted days, and the group's visits on them. */
export interface BotFixSide { from: string; to: string; days: number; visits: number }

export interface BotFixResult {
  /** `unknown`: there is nothing from before the fix to compare with, or the bot
   * could hide below what GA4 lists. */
  state: 'gone' | 'still-here' | 'too-early' | 'unknown';
  /** One or two plain sentences. */
  text: string;
  before: BotFixSide | null;
  after: BotFixSide | null;
  /** Days since the fix that GA4 is still counting. They prove nothing yet. */
  provisionalDates: string[];
}

/** Counted days needed after a fix. Fewer could be a bot's pause. */
const AFTER_FIX_DAYS = 3;
/** Gone means at most this part of its daily visits is left: a page that was
 * open before the fix still sends its visits. */
const GONE_SHARE = 0.05;

const wholeNumber = (value: number): string => Math.round(value).toLocaleString('en-US');
const perDay = (side: BotFixSide): string => {
  const visits = Math.round(side.visits / side.days);
  return `about ${wholeNumber(Math.max(1, visits))} ${visits <= 1 ? 'visit' : 'visits'} a day`;
};

/** What became of a group since a fix went live on a date (YYYY-MM-DD). The day
 * itself is on neither side, because it had both. */
export function compareBotFix(report: BotReport, groupId: string, fixedOn: string): BotFixResult {
  const group = report.groups.find((entry) => entry.id === groupId);
  const visits = new Map(group?.days.map((day) => [day.date, day.visits]));
  // A page crawl on days without device data is looked for on every day.
  const days = report.days.filter((day) => day.basis === 'devices' || group?.kind === 'page-crawl');
  const side = (part: BotDay[]): BotFixSide | null => {
    const [first] = part;
    const last = part[part.length - 1];
    return first && last
      ? { from: first.date, to: last.date, days: part.length, visits: sum(part.map((day) => visits.get(day.date) ?? 0)) }
      : null;
  };
  // From its first visit, so quiet weeks before the bot came do not make it look small.
  const before = side(days.filter((day) => day.date < fixedOn && group !== undefined && day.date >= group.firstSeen));
  const since = days.filter((day) => day.date > fixedOn);
  // A day that GA4 cut could hide it as well as one that is still being counted.
  const after = side(since.filter((day) => !day.provisional && !day.truncated));
  const provisionalDates = since.filter((day) => day.provisional).map((day) => day.date);
  const result = (state: BotFixResult['state'], text: string): BotFixResult => ({ state, text, before, after, provisionalDates });
  if (!group || !before || before.visits === 0) {
    return result('unknown', 'Notice has no visits of this bot from before the fix to compare with.');
  }
  const usual = perDay(before);
  // Seen again is an answer on any day: it does not need three.
  const daily = after ? after.visits / after.days : 0;
  const stays = daily > (before.visits / before.days) * GONE_SHARE;
  if (after && stays) return result('still-here', `It still makes ${perDay(after)}. Before the fix it made ${usual}.`);
  if (!after || after.days < AFTER_FIX_DAYS) {
    const counted = after?.days ?? 0;
    return result('too-early', `Before the fix it made ${usual}. Notice needs ${AFTER_FIX_DAYS} counted days after the fix and has ${counted === 0 ? 'none yet' : counted}.`);
  }
  if (group.status.state === 'unknown') {
    return result('unknown', `Google Analytics no longer lists it, but it was always small, so it could still be there. Before the fix it made ${usual}.`);
  }
  return result('gone', `It made ${usual} before the fix and ${after.visits === 0 ? 'none' : 'almost none'} since.`);
}

export interface DirectVisitReading {
  from: string;
  to: string;
  /** Direct visits the device report describes. */
  visits: number;
  /** Direct visits of every bot and of every unclear group, as Bot Detector counts
   * them. `fromPages` of them are known from the page report only. */
  bots: number;
  botsFromPages: number;
  botGroups: number;
  unclear: number;
  /** Engaged share of the described visits, and of the ones that do not look
   * automated. Null when GA4 did not state it. */
  engagedShare: number | null;
  engagedShareWithoutBots: number | null;
}

/** What the same verdicts say about Direct visits, or null when no device data
 * describes any. */
export function directVisitReading(report: BotReport): DirectVisitReading | null {
  const { direct } = report;
  if (!direct || direct.visits === 0) return null;
  const items = [...report.groups, ...report.crowds].filter((item) => item.direct.visits > 0);
  const isDevice = (item: BotGroup | BotCrowd) => item.kind === 'device';
  const bots = items.filter((item) => item.verdict === 'bot');
  const total = (list: typeof items) => sum(list.map((item) => item.direct.visits));
  const botVisits = total(bots.filter(isDevice));
  const botEngaged = bots.filter(isDevice).reduce((all: number | null, item) => (all === null || item.direct.engaged === null ? null : all + item.direct.engaged), 0);
  const rest = direct.visits - botVisits;
  return {
    from: direct.from,
    to: direct.to,
    visits: direct.visits,
    bots: total(bots),
    botsFromPages: total(bots) - botVisits,
    botGroups: bots.length,
    // A crowd that Notice cannot name is in no count of unclear visits.
    unclear: total(items.filter((item) => item.verdict === 'unclear' && (isDevice(item) || item.kind === 'page-crawl'))),
    engagedShare: direct.engaged === null ? null : direct.engaged / direct.visits,
    engagedShareWithoutBots: rest > 0 && direct.engaged !== null && botEngaged !== null ? (direct.engaged - botEngaged) / rest : null,
  };
}

const percent = (value: number | null): string => `${((value ?? 0) * 100).toFixed(1)}%`;

/** The finding about Direct visits, as far as Bot Detector speaks in it. */
export interface DirectVisitWords {
  /** The end of its summary. */
  summary: string;
  evidence: { label: string; value: string; detail: string }[];
  /** The value of its row "Possible causes". */
  causes: string;
}

const AUTOMATED_ROW = 'Automated visits';
const CAUSES_ROW = 'Possible causes';

export function directVisitWords(reading: DirectVisitReading | null): DirectVisitWords {
  const unknown = { summary: ' The reports measure this gap and do not show its cause.', causes: 'None confirmed' };
  if (!reading) return { ...unknown, evidence: [] };
  const described = `${wholeNumber(reading.visits)} direct visits that Google Analytics describes by device, ${reading.from} to ${reading.to}`;
  if (reading.bots === 0) {
    return {
      ...unknown,
      evidence: [{ label: AUTOMATED_ROW, value: 'None found',
        detail: `Bot Detector looked at ${described}.${reading.unclear > 0 ? ` It cannot tell for ${wholeNumber(reading.unclear)} of them.` : ''}` }],
    };
  }
  const change = reading.engagedShareWithoutBots === null || reading.botsFromPages === reading.bots ? ''
    : ` Without them ${percent(reading.engagedShareWithoutBots)} of the described visits were engaged instead of ${percent(reading.engagedShare)}.`;
  return {
    summary: ` At least ${wholeNumber(reading.bots)} direct visits look automated.`,
    causes: 'Partly automated visits',
    evidence: [{ label: AUTOMATED_ROW, value: `At least ${wholeNumber(reading.bots)}`,
      detail: `Bot Detector ${reading.botsFromPages === 0 ? `finds them among ${described}.`
        : reading.botsFromPages === reading.bots ? 'finds them in the report of landing pages.'
          : `finds ${wholeNumber(reading.bots - reading.botsFromPages)} of them among ${described}, and ${wholeNumber(reading.botsFromPages)} in the report of landing pages.`}${change}${reading.unclear > 0 ? ` It cannot tell for ${wholeNumber(reading.unclear)} more.` : ''}` }],
  };
}

/**
 * The findings of an analysis, with the one about Direct visits in step with a
 * person's corrections. The analysis is stored with Notice's own verdicts, so
 * that leaving a correction out stays the undo.
 */
export function correctDirectVisitFinding<Evidence extends { label: string; value: string; detail?: string }, Item extends { key: string; summary: string; evidence: Evidence[] }>(
  items: Item[], report: BotReport, corrections: readonly BotCorrection[],
): Item[] {
  if (corrections.length === 0) return items;
  const before = directVisitWords(directVisitReading(report));
  const after = directVisitWords(directVisitReading(applyBotCorrections(report, corrections)));
  return items.map((item) => (item.key !== 'direct-engagement-gap' ? item : {
    ...item,
    summary: item.summary.endsWith(before.summary) ? item.summary.slice(0, -before.summary.length) + after.summary : item.summary,
    evidence: item.evidence.map((row) => ({
      ...row,
      ...(row.label === AUTOMATED_ROW ? after.evidence[0] : row.label === CAUSES_ROW ? { value: after.causes } : {}),
    })),
  }));
}
