// What Bot Detector says about a site's visits, and the arithmetic every reader
// of it shares: one range of days, a person's corrections, and direct visits.
//
// `scripts/bot-detector.mts` makes the verdicts while a panel is built. Nothing
// here judges a visit. A page, an alert or another finding that needs a bot
// count calls these functions, so no two places can count differently.

import { GONE_DAYS, absenceOf, burstNotes, certain } from './bot-bursts.mts';
import { ANY_ROW, type BotAnswerOutdated } from './bot-corrections.mts';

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
  /** The part of `visits` that counts as unclear whatever the group's verdict is:
   * those from a known source that do not share its behavior, and those that a
   * person's answer does not cover. */
  unclear: number;
  /** The part of `visits` that the day counts as not checked: the page report
   * knows them, and GA4 gives no device details for them. Absent when none. */
  notChecked?: number;
  /** The part of `visits` that a person called real people while they were in another
   * row. The day counts them as people, whatever this group is. Absent when none. */
  calledPeople?: number;
  /** Visits GA4 counted as engaged, or null when a row does not state it. */
  engaged: number | null;
  /** The main version of the browser that most visits had. */
  version: number | null;
  /** How many of 100 of its visits, taken twenty at a time, opened different
   * pages. Null under twenty visits, and where GA4 does not list most of them. */
  spread: number | null;
}

export interface BotGroupPages {
  /** `read`: the page report names the group's screen. `concluded`: the pages
   * that got unusual visits on the same day fit the group's size. */
  basis: 'read' | 'concluded' | 'unknown';
  /** How many of any 100 of its visits opened a page that none of the others
   * opened, or null when the reports cannot say: GA4 lists too few of its visits,
   * or they are too few. */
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
  /** True when there is no rule yet and only the days that GA4 is still counting
   * keep Notice from offering one. */
  ruleCanFollow: boolean;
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

/** A person's answer that does not cover every visit, because later ones look
 * different or cannot be told apart from other visitors. With `corrected` it
 * still holds for the other days, and these visits count as unclear. Without, it
 * covers none of the visits, and Notice shows its own verdict. */
export interface OutdatedCorrection {
  verdict: 'bot' | 'people';
  /** The first day it does not cover, and the visits of all such days. */
  from: string;
  visits: number;
}

/** A person's answer about some visits of a row, given while they were in another
 * one. "Real people" still decides them. "A bot" decides none here, because the
 * person never saw the rest of this row: the page names it and asks again. */
export interface BotEarlierAnswer {
  /** What it was given for. Taking it back has to name this id. */
  id: string;
  verdict: 'bot' | 'people';
  /** 0 when none of them is in the report any more. */
  visits: number;
  /** Visits after the days of the answer, in the row of a whole screen. They can be
   * the same people, and no report says which system each had. So Notice calls them
   * unclear and not a bot, until somebody answers about this row. Absent when none. */
  later?: number;
}

export interface BotGroup {
  /** Stays the same when the browser is updated and from one panel to the next.
   * At most 200 characters, like a crowd's. */
  id: string;
  /** `campaign`: visits from one named source in which nobody stayed, on whatever
   * device. */
  kind: 'device' | 'campaign' | 'page-crawl';
  name: string;
  verdict: BotVerdict;
  /** How sure Notice is that it is a bot. Null for every other verdict. */
  certainty: BotCertainty | null;
  leaning: BotLeaning;
  /** In one or two sentences. For an unclear group it joins the two below. */
  why: string;
  /** Why an unclear group could be a bot, and why it could be people. Sentences
   * that stand alone. Absent when Notice itself calls the group a bot. */
  couldBeBot?: string;
  couldBePeople?: string;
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
  /** What `fix` becomes when a person calls it a bot. Absent when Notice is very
   * sure itself. */
  fixIfBot?: BotFix;
  /** The visits that the rule of either matches, when those are not all: a fix can
   * stop only these. Absent without a rule, and where it matches every visit. */
  ruled?: Pick<BotGroup, 'visits' | 'firstSeen' | 'lastSeen' | 'status'> & { days: { date: string; visits: number }[] };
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
  /** The id under which a person gave the answer that is used here, when these
   * visits had another one then. Taking the answer back has to name this id. */
  answeredAs?: string;
  outdatedCorrection?: OutdatedCorrection;
  /** Newest first. Absent when there is none. */
  earlierAnswers?: BotEarlierAnswer[];
}

/** A busy day, page or source that could be mistaken for a bot. It has only the
 * visits that no group and no other crowd has, so an answer about it decides
 * nothing else. */
export interface BotCrowd {
  id: string;
  kind: 'busy-days' | 'page' | 'source';
  title: string;
  from: string;
  to: string;
  page: string | null;
  source: string | null;
  /** The visits on top of the usual number that an answer decides: `extra` of all
   * its days. */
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
  /** The visits above the usual number, by day, and where the day counts them:
   * `unclear` because nobody stayed, `notChecked` without device details, each
   * absent when it is none, and the others as people. */
  days: { date: string; extra: number; unclear?: number; notChecked?: number }[];
  /** The Direct part of those visits, and how many of them were engaged. */
  direct: { visits: number; engaged: number | null };
  provisional: boolean;
  corrected?: { from: BotVerdict };
  /** As for a group: the busy time of one answer can become two. */
  answeredAs?: string;
  outdatedCorrection?: OutdatedCorrection;
  earlierAnswers?: BotEarlierAnswer[];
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
   * counted by device. They were counted as people or as not checked before, so
   * they are part of the day's visits and of every share. */
  botsFromPages?: number;
  unclear: number | null;
  /** Visits with no sign of automation. */
  people: number | null;
  /** Visits that could not be checked: the report adds them up without
   * describing them. They are part of no other number. */
  notChecked: number;
  provisional: boolean;
  /** The day had more visits than this: GA4 cut the report, or the page report
   * counts many more. Such a day is part of no share. */
  truncated: boolean;
  /** How many more visits the page report has, when they are many. */
  missingVisits?: number;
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

/** `failed`: Bot Detector stopped with an error, so nothing is known about bots. */
export type BotReportState = 'ready' | 'not-enough-data' | 'not-collected' | 'failed';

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
  /** What it looked like when the person answered. Left out, the answer is about
   * this very report, as on a page that has not saved it yet. Null for an answer
   * that was saved without, or whose note is damaged: "a bot" then decides nothing,
   * and "real people" everything, because neither may call a person a bot. */
  mark?: BotMark | null;
  /** When it was given. The newest answer about a day decides it. */
  at?: string;
}

/** What a group or a crowd looked like in the report that a person answered about. */
export interface BotMark {
  from: string;
  to: string;
  /** The visits of its busiest day. */
  busiest: number;
  engaged: number | null;
  version: number | null;
  /** `BotGroupDay.spread` over its days. */
  spread: number | null;
  /** Other groups of that report that could be taken for the same visitors: with
   * the same device, or for busy days of a source, with that source. They were not
   * answered about, so the answer never moves to them. Absent when there is none,
   * and `ANY_ROW` alone when there are too many to keep. */
  beside?: string[];
  /** Every other row of that report that visits of this one could move to, in short: a
   * `codeOf` for each. */
  stood?: string;
  /** How many visits it showed on each day, without a gap, the last of them on
   * `to`. Ordinary readers can look the same, so "a bot" decides these visits and
   * no others, except for a device that goes on, see `GOES_ON`. When some of them
   * are in another row later, the answer is still about so many. */
  shown?: number[];
}

export interface BotSummary {
  from: string;
  to: string;
  /** `not-known-yet`: every day by device is still being counted or was cut, and
   * no bot was found on them so far. `failed`: the report has no days, because Bot
   * Detector stopped with an error. */
  state: 'bots-found' | 'no-bots-found' | 'not-known-yet' | 'cannot-tell' | 'not-enough-data' | 'no-data' | 'failed';
  visits: number;
  bots: number | null;
  unclear: number | null;
  people: number | null;
  notChecked: number;
  /** Bots among the visits of one report, with those that a person found in the
   * page report. A floor, because some visits could not be checked and some are
   * unclear. Null when no day can say, and never zero while bots were found on
   * other days. */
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

/** The share of one report's days, and the bots on days that it cannot hold. */
function shareOf(days: BotDay[]): Pick<BotSummary, 'share' | 'outsideShare'> {
  // Days by device and days by page count visits differently, so a share has one
  // kind of day. A day with more visits than it states would make it too high.
  const byDevice = days.filter((day) => day.basis === 'devices');
  const basis = byDevice.length > 0 ? 'devices' : 'pages';
  const inside = (byDevice.length > 0 ? byDevice : days.filter((day) => day.bots !== null)).filter((day) => !day.truncated);
  const visits = sum(inside.map((day) => day.visits));
  const bots = sum(inside.map((day) => day.bots ?? 0));
  const outside = days.filter((day) => !inside.includes(day) && (day.bots ?? 0) > 0);
  const [first] = outside;
  const last = outside[outside.length - 1];
  const reasons = [
    ...(outside.some((day) => day.truncated) ? ['the day had more visits than Google Analytics states by device'] : []),
    ...(outside.some((day) => !day.truncated) ? ['only the page report has the day, and it counts visits differently'] : []),
  ];
  const apart = sum(outside.map((day) => day.bots ?? 0));
  return {
    share: visits < BOT_MIN_VISITS_FOR_SHARE || (bots === 0 && outside.length > 0) ? null
      : { value: bots / visits, bots, visits, days: inside.length, basis },
    outsideShare: !first || !last ? null : {
      bots: apart,
      dates: outside.map((day) => day.date),
      text: `${wholeNumber(apart)} bot visits ${first === last ? `on ${dayName(first.date)}` : `on ${outside.length} days from ${dayName(first.date)} to ${dayName(last.date)}`} are not part of a share: ${reasons.join(', or ')}.`,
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
    report.state === 'failed' ? 'failed' : days.length === 0 ? 'no-data'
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
  text: 'There is nothing to fix. A person said these are real people.', conditions: null, ruleCanFollow: false,
  catches: 0, othersMatched: 0, sameScreen: 0, affected: 'A rule would leave out these people.', tests: [],
};

const CAN_BE_PEOPLE = 'Earlier visits with this device were called real people.';
/** For a bot among whose visits are some that a person called real people, or can be. */
const NO_FIX_BESIDE_PEOPLE: BotFix = {
  ...NO_FIX_FOR_PEOPLE, text: 'Notice offers no rule, because visits with this device were called real people.',
  affected: 'A rule for this device would leave them out too.',
};

// ---------------------------------------------------------------------------
// A person's corrections
// ---------------------------------------------------------------------------

/**
 * An answer decides a row while its visits keep that row, or get one that
 * `crowdAnswers`, `crowdsAnswered` or `movedAnswers` finds. In any other row
 * (`movedInto`) "real people" still decides these visits, and "a bot" none. These
 * numbers decide which later days an answer covers too. Nobody can ask who the later
 * visitors are, and a school that a person cleared can share its device with a bot,
 * or a bot that a person named with a school. So the two answers are not treated
 * alike:
 *   - "real people" goes on, however many come and whatever they are updated to,
 *     until nobody stays any more, or each visit opens a page of its own;
 *   - "a bot" goes on only for a device in `GOES_ON`, without a break, and while
 *     nothing about it changes. Everywhere else it decides the visits it was given
 *     for.
 */
const LATER = {
  /** So many visits at once, to compare rates at all. Whole days are added up. */
  visits: 50,
  /** Of 100 visits, as in `BotGroupDay.spread`: each its own page, or few pages. */
  ownPages: 90, fewPages: 50,
  /** People: at most one visit in five is engaged, and three in ten fewer. */
  nobodyStays: 0.2, fewerStay: 0.3,
  /** A bot: this many more are engaged, its busiest day is three times as large
   * and by 50 visits, its version went back by three, or its pages changed. */
  moreStay: 0.15, size: 3, growth: 50, versions: 3, spread: 40,
  /** What "a bot" leaves out of a row that does not go on is asked about again from
   * so many visits on. No smaller group gets a row of its own, and each morning's
   * usual number moves a busy day's by a few. */
  askAgain: 20,
};

/**
 * The signs of a device that ordinary readers do not have, as its evidence names
 * them. Only such a device is still the same visitor on a day that the person did
 * not see. An old or a hidden browser version is no such sign: the laptops of a
 * school have them too. A row without one of these signs does not go on, and that
 * includes every kind of row that is not made yet.
 */
const GOES_ON: ReadonlySet<string> = new Set(['square-screen', 'phone-screen', 'page-long-screen', 'changes-system']);

/** Reads a stored report, so the evidence can be missing. */
const goesOn = ({ kind, evidence }: BotGroup | BotCrowd): boolean =>
  kind === 'device' && Array.isArray(evidence) && evidence.some(({ sign }) => GOES_ON.has(sign));

interface LookDay { date: string; visits: number; engaged: number | null; version: number | null; spread: number | null }

const lookOf = (item: BotGroup | BotCrowd): LookDay[] => ('pages' in item ? item.days
  : item.days.map((day) => ({ date: day.date, visits: day.extra, engaged: null, version: null, spread: null })));

function rate(days: LookDay[]): number | null {
  const visits = sum(days.map((day) => day.visits));
  const engaged = days.map((day) => day.engaged);
  return visits === 0 || engaged.includes(null) ? null : sum(engaged.map((value) => value ?? 0)) / visits;
}

/** The version of the day with the most visits. */
const versionOf = (days: LookDay[]): number | null =>
  days.reduce((left: LookDay | null, right) => (left && left.visits >= right.visits ? left : right), null)?.version ?? null;

/** Known when the days whose pages are known have half of the visits. */
function spreadOf(days: LookDay[]): number | null {
  const known = days.filter((day) => day.spread !== null);
  const visits = sum(known.map((day) => day.visits));
  return visits === 0 || visits * 2 < sum(days.map((day) => day.visits)) ? null
    : Math.round(sum(known.map((day) => (day.spread ?? 0) * day.visits)) / visits);
}

/** What a group or a crowd looks like, or null when it has no days. */
function markOf(item: BotGroup | BotCrowd, { groups, crowds }: BotReport): BotMark | null {
  const days = lookOf(item);
  const [first] = days;
  const last = days[days.length - 1];
  const source = item.id.startsWith('source:') ? sourceOf(item.id) : null;
  const beside = groups.filter((other) => other.id !== item.id && (canBeSame(other.id, item.id) || (source !== null && sourceOf(other.id) === source))).map((other) => other.id);
  const on = new Set(days.map((day) => day.date));
  const stood = [...groups, ...crowds].filter((other) => other.id !== item.id && !beside.includes(other.id) && canMoveTo(item.id, other) && other.days.some((day) => on.has(day.date)));
  return !first || !last ? null : {
    from: first.date, to: last.date, busiest: Math.max(...days.map((day) => day.visits)),
    engaged: rate(days), version: versionOf(days), spread: spreadOf(days), ...(beside.length > 0 ? { beside } : {}),
    ...(stood.length > 0 ? { stood: stood.map((other) => codeOf(other.id)).join('') } : {}), shown: shownBy(days, first.date, last.date),
  };
}

function shownBy(days: LookDay[], from: string, to: string): number[] {
  const shown = new Array<number>(daysFrom(from, to) + 1).fill(0);
  for (const { date, visits } of days) shown[daysFrom(from, date)] = visits;
  return shown;
}

/** A group or a crowd by its id. A crowd keeps the name it was answered under, so
 * earlier answers can have renamed it. */
function itemIn(report: BotReport, id: string, corrections: readonly BotCorrection[]): BotGroup | BotCrowd | null {
  const find = ({ groups, crowds }: BotReport) => [...groups, ...crowds].find((item) => item.id === id && Array.isArray(item.days));
  return find(report) ?? (corrections.some((correction) => correction.id === id) ? find(applyBotCorrections(report, corrections)) : undefined) ?? null;
}

/**
 * What to keep with an answer that a person gives now, or why it must not be
 * kept. An answer is about what the person saw, so its mark comes from `seen`,
 * the report on their page, and never from the newest one. `unknown`: that report
 * never had such a group or crowd.
 */
export function botAnswer(seen: BotReport, newest: BotReport, id: string, corrections: readonly BotCorrection[]): { mark: BotMark } | { refused: BotAnswerOutdated | 'unknown' } {
  const shown = itemIn(seen, id, corrections);
  const mark = shown && markOf(shown, seen);
  if (!shown || !mark) return { refused: 'unknown' };
  if (seen === newest) return { mark };
  const now = itemIn(newest, id, corrections);
  const source = sourceOf(id);
  if (!now) return { refused: source !== null && [...newest.groups, ...newest.crowds].some((item) => sourceOf(item.id) === source) ? 'changed' : 'gone' };
  return looksTheSame(shown, now, mark) ? { mark } : { refused: 'changed' };
}

/** Whether a newer report still shows what a person saw: Notice says the same of
 * it, and neither all its visits nor those of the new days look like others. */
function looksTheSame(shown: BotGroup | BotCrowd, now: BotGroup | BotCrowd, mark: BotMark): boolean {
  const said = (item: BotGroup | BotCrowd) => item.corrected?.from ?? item.verdict;
  // A corrected item no longer says which way it looked.
  const leansTheSame = shown.corrected || now.corrected || shown.leaning === now.leaning;
  const days = lookOf(now);
  const added = days.filter((day) => day.date > mark.to);
  const parts = sum(added.map((day) => day.visits)) >= LATER.visits ? [days, added] : [days];
  return said(shown) === said(now) && Boolean(leansTheSame) && !parts.some((part) => couldBeOthers(part, mark) || fewerStay(part, mark));
}

/** Whether later visits do what the people of an answer did not. */
function actsLikeBots(days: LookDay[], mark: BotMark): boolean {
  const [stay, spread] = [rate(days), spreadOf(days)];
  return (stay !== null && mark.engaged !== null && stay <= LATER.nobodyStays && mark.engaged - stay >= LATER.fewerStay) ||
    (spread !== null && mark.spread !== null && spread >= LATER.ownPages && mark.spread <= LATER.fewPages);
}

/** Whether clearly fewer stayed than when the person looked. */
function fewerStay(days: LookDay[], mark: BotMark): boolean {
  const stay = rate(days);
  return stay !== null && mark.engaged !== null && mark.engaged - stay >= LATER.moreStay;
}

/** Whether later visits could be somebody else than the bot of an answer. */
function couldBeOthers(days: LookDay[], mark: BotMark): boolean {
  const [stay, spread, version] = [rate(days), spreadOf(days), versionOf(days)];
  const busiest = Math.max(...days.map((day) => day.visits));
  return (busiest >= mark.busiest * LATER.size && busiest >= mark.busiest + LATER.growth) ||
    (stay !== null && mark.engaged !== null && stay - mark.engaged >= LATER.moreStay) ||
    (version !== null && mark.version !== null && version <= mark.version - LATER.versions) ||
    // Pages that became known show that many visits share one.
    (spread !== null && (mark.spread === null ? spread < LATER.fewPages : Math.abs(spread - mark.spread) >= LATER.spread));
}

const shownOn = ({ to, shown = [] }: BotMark, date: string): number => shown[shown.length - 1 - daysFrom(date, to)] ?? 0;

/** The visits of a group or a crowd that a person's answer does not cover, on each
 * day that has any. */
function notCovered(item: BotGroup | BotCrowd, { id, verdict, mark }: BotCorrection): Map<string, number> {
  const left = new Map<string, number>();
  const leave = ({ date, visits }: LookDay) => left.set(date, visits);
  // Real people who come later, or on a day in between, can look the same as the
  // bot. So only what the person saw is a bot.
  if (verdict === 'bot' && mark !== undefined && (mark === null || !goesOn(item))) {
    for (const day of lookOf(item)) {
      const open = day.visits - (mark ? shownOn(mark, day.date) : 0);
      if (open > 0) leave({ ...day, visits: open });
    }
    return left;
  }
  if (!mark) return left;
  const later = lookOf(item).filter((day) => day.date > mark.to);
  // A report that looks back further shows days before those of "a bot", and an
  // answer about some busy days says nothing about earlier ones.
  if (verdict === 'bot' || (item.kind !== 'device' && id !== item.id)) for (const day of lookOf(item)) if (day.date < mark.from) leave(day);
  // Visits that nothing but their pages describe can belong to anybody. People
  // who share a page come on days that follow each other.
  if (item.kind === 'page-crawl') {
    let last = mark.to;
    for (const day of later) {
      if (day.date === nextDay(last)) last = day.date;
      else leave(day);
    }
    return left;
  }
  if (item.kind !== 'device' && item.kind !== 'campaign') return left;
  let last = mark.to;
  let together: LookDay[] = [];
  for (const [index, day] of later.entries()) {
    together.push(day);
    const isPaused = verdict === 'bot' && daysFrom(last, together[0]?.date ?? last) > GONE_DAYS;
    const isEnough = sum(together.map((entry) => entry.visits)) >= LATER.visits;
    if (!isPaused && !isEnough && index < later.length - 1) continue;
    if (isPaused || (isEnough && (verdict === 'people' ? actsLikeBots : couldBeOthers)(together, mark))) together.forEach(leave);
    else last = day.date;
    together = [];
  }
  return left;
}

/** When an answer was given. One that is not saved yet is the newest. */
const timeOf = ({ mark, at = '' }: BotCorrection): number => (mark === undefined ? Number.MAX_SAFE_INTEGER : Date.parse(at) || 0);

/** Whether a person saw this day when they answered. */
const isAbout = ({ verdict, mark }: BotCorrection, date: string): boolean =>
  (mark ? date >= mark.from && date <= mark.to : mark === undefined || verdict === 'people');

/** Answers about one row, the newest first. */
function inOrder(item: BotGroup | BotCrowd, answers: readonly BotCorrection[]): BotCorrection[] {
  const shared = (answer: BotCorrection) => item.days.filter(({ date }) => isAbout(answer, date)).length;
  return [...answers].sort((a, b) => timeOf(b) - timeOf(a) || Number(b.id === item.id) - Number(a.id === item.id) || shared(b) - shared(a) || a.id.localeCompare(b.id));
}

/** A crowd's id without its first day: what its visits have in common. */
const crowdName = (id: string): string => id.slice(0, id.lastIndexOf(':'));

/** What a person said about the days of a crowd. It is named after its first day.
 * That day can leave the report, and the day before can turn out to be busy too.
 * The days that were answered stay answered. */
function crowdAnswers(crowd: BotCrowd, { crowds }: BotReport, corrections: readonly BotCorrection[]): BotCorrection[] {
  const name = crowdName(crowd.id);
  return corrections.filter((correction) => {
    if (correction.id === crowd.id) return true;
    if (crowdName(correction.id) !== name || correction.mark === null) return false;
    if (correction.mark) return crowd.days.some(({ date }) => isAbout(correction, date));
    // Not saved yet, so a row of this page has that name from an earlier answer.
    const from = correction.id.slice(name.length + 1);
    return !crowds.some((other) => crowdName(other.id) === name && other.to >= from && other.to < crowd.to) && crowd.to >= from;
  });
}

/** The visits of a row that the answers about it do not cover, newest answer first.
 * Two answered rows can become one: then the row says what the newest answer says,
 * and an earlier one that says the same still holds for its days. The newest answer
 * about a day decides it, so a day that was called people last is never a bot. */
function openIn(item: BotGroup | BotCrowd, answers: readonly BotCorrection[]): Map<string, number> {
  const verdict = answers[0]?.verdict;
  const left = new Map(answers.filter((answer) => answer.verdict === verdict).map((answer) => [answer, notCovered(item, answer)]));
  return new Map(lookOf(item).flatMap(({ date, visits }): [string, number][] => {
    // What was said before the other answer about this day does not hold any more.
    const other = answers.findIndex((answer) => answer.verdict !== verdict && isAbout(answer, date));
    const newer = other < 0 ? answers : answers.slice(0, other);
    const isLast = other >= 0 && !newer.some((answer) => isAbout(answer, date));
    const open = isLast ? visits : Math.min(...newer.flatMap((answer) => { const days = left.get(answer); return days ? [days.get(date) ?? 0] : []; }));
    return open > 0 ? [[date, open]] : [];
  }));
}

const MANY_SYSTEMS = 'many-systems';

/** The parts of a device group's id, `device:browser:system:screen:language` and
 * what is odd about it, or `device:browser:screen:many-systems`. */
function deviceOf(id: string): { device: string; visitors: string | null } | null {
  const [kind, browser, ...rest] = id.split(':');
  const at = rest.findIndex((part) => /^\d+x\d+$/.test(part));
  if (kind !== 'device' || at < 0) return null;
  return { device: `${browser ?? ''}:${rest[at] ?? ''}`, visitors: rest[at + 1] === MANY_SYSTEMS ? null : `${rest.slice(0, at).join(':')}:${rest[at + 1] ?? ''}` };
}

/** Whether two ids can name the same visitors: the same device that is odd in
 * another way, or one of the systems of a screen that names many. */
function canBeSame(left: string, right: string): boolean {
  const [one, other] = [deviceOf(left), deviceOf(right)];
  return one !== null && other !== null && one.device === other.device &&
    (one.visitors === null || other.visitors === null || one.visitors === other.visitors);
}

/** Whether the second is the row of a whole screen, and the first was about one of
 * its systems. Then the row has visits of other systems too. */
const isJoined = (id: string, row: string): boolean => canBeSame(id, row) && deviceOf(row)?.visitors === null && deviceOf(id)?.visitors !== null;

/** Four signs for the id of a row: two of a report hardly ever have the same. */
function codeOf(id: string): string {
  let code = 0x811c9dc5;
  for (const sign of id) code = Math.imul(code ^ (sign.codePointAt(0) ?? 0), 0x01000193);
  return ((code >>> 0) % 36 ** 4).toString(36).padStart(4, '0');
}

const stoodBeside = ({ beside = [], stood = '' }: BotMark, id: string): boolean =>
  beside.includes(id) || beside.includes(ANY_ROW) || (stood.match(/.{4}/g)?.includes(codeOf(id)) ?? false);

/** "Real people" goes on when the same visitors get another id without a break.
 * Only that answer does: an answer "a bot" must not reach people under an id
 * nobody judged. Two groups that were seen on one day, or in the report that the
 * person looked at, are two kinds of visitors, so nothing moves between them. A
 * group that was there when the report begins can be older. Of a row that joins the
 * systems of a screen only the answered visits are theirs, see `movedInto`. */
function movedAnswers(group: BotGroup, report: BotReport, corrections: readonly BotCorrection[]): BotCorrection[] {
  if (group.kind !== 'device') return [];
  const begins = report.days.find((day) => day.basis === 'devices')?.date ?? group.firstSeen;
  const own = new Set(group.days.map((day) => day.date));
  return corrections.filter(({ id, verdict, mark }) => {
    if (verdict !== 'people' || !mark || !canBeSame(id, group.id) || isJoined(id, group.id) || stoodBeside(mark, group.id) || actsLikeBots(group.days, mark)) return false;
    const before = report.groups.find((other) => other.id === id);
    if (before?.days.some((day) => own.has(day.date))) return false;
    const last = before && before.lastSeen > mark.to ? before.lastSeen : mark.to;
    return daysFrom(last, group.firstSeen) <= GONE_DAYS || daysFrom(begins, group.firstSeen) <= GONE_DAYS;
  });
}

/** The ids of a source's visits: a campaign while nobody stays, and a crowd, named
 * after its first day, where somebody does. */
export const botCampaignId = (source: string): string => `campaign:${source}`;
export const botSourceId = (source: string, date: string): string => `source:${source}:${date}`;
function sourceOf(id: string): string | null {
  return id.startsWith('campaign:') ? id.slice('campaign:'.length) : id.startsWith('source:') ? id.slice('source:'.length, id.lastIndexOf(':')) : null;
}

/** An answer about busy days of a source goes on when by newer numbers nobody
 * stayed on them, which makes them a campaign. The crowd had shown all of them.
 * A campaign that stood beside the crowd, or that now has days with it, is other
 * visits. The other way round nothing moves: a campaign never showed who stayed. */
function crowdsAnswered(group: BotGroup, report: BotReport, corrections: readonly BotCorrection[]): BotCorrection[] {
  if (group.kind !== 'campaign') return [];
  const source = sourceOf(group.id);
  const own = new Set(group.days.map((day) => day.date));
  if (report.crowds.some((crowd) => crowd.kind === 'source' && sourceOf(crowd.id) === source && crowd.days.some((day) => own.has(day.date)))) return [];
  return corrections.filter(({ id, mark }) => mark && id.startsWith('source:') && sourceOf(id) === source && !stoodBeside(mark, group.id) &&
    group.days.some((day) => day.date >= mark.from && day.date <= mark.to));
}

/** Whether visits of an answered row can be in this one later. A visit keeps its
 * device, its source and its page, and which of them names its row can change. */
function canMoveTo(id: string, row: BotGroup | BotCrowd): boolean {
  if (id.startsWith('device:') && row.kind === 'device') return canBeSame(id, row.id);
  if (id.startsWith('page:') && row.kind === 'page') return crowdName(id) === crowdName(row.id);
  const [one, other] = [sourceOf(id), sourceOf(row.id)];
  return one === null || other === null || one === other;
}

/** Whether two answers are about the same visitors: one busy time with two first
 * days, or one device that got another id. Neither row stood beside the other. */
function isAboutSame(one: BotCorrection, other: BotCorrection): boolean {
  const isCrowd = [one, other].every(({ id }) => /:\d{4}-\d{2}-\d{2}$/.test(id));
  return (isCrowd ? crowdName(one.id) === crowdName(other.id) : canBeSame(one.id, other.id)) &&
    !(one.mark && stoodBeside(one.mark, other.id)) && !(other.mark && stoodBeside(other.mark, one.id));
}

/** What names a row: a device, a page, a source, or the days or pages alone. */
const namedBy = (id: string): string => (sourceOf(id) === null ? id.slice(0, id.indexOf(':')) : 'source');

/** Visits of a day in a busy time that Notice calls people, for which an answer
 * "real people" from another kind of row can be needed. Those who count as people
 * need none, so they never use it up. */
const openOn = (row: BotCrowd, date: string): number => {
  const { unclear = 0, notChecked = 0 } = row.days.find((day) => day.date === date) ?? {};
  return unclear + notChecked;
};

/** An answer that is about some visits of another row now, on each day. */
interface Moved { answer: BotCorrection; visits: ReadonlyMap<string, number> }
interface Later { answer: BotCorrection; visits: number }

/** The answers whose visits left the row they were given for, by the row that has
 * them now. On each day no more can have moved than that row has lost, and none into
 * a row that the person saw beside it. A row with the same device, page or source
 * comes first. Of the others, and of two such rows, "real people" goes to one that
 * Notice or a person calls a bot before the rest, because those people must not
 * count as one. `given` has the answers about a row itself. */
function movedInto(report: BotReport, corrections: readonly BotCorrection[], given: ReadonlyMap<string, readonly BotCorrection[]>): Map<string, Moved[]> {
  const rows = [...report.groups, ...report.crowds];
  const free = new Map(rows.map((row) => [row.id, new Map(lookOf(row).map((day) => [day.date, day.visits]))]));
  const into = new Map<string, Moved[]>();
  // People first: a visit that can be theirs is never named as a bot's.
  const inTurn = [...corrections].sort((a, b) => b.verdict.localeCompare(a.verdict) || timeOf(b) - timeOf(a) || a.id.localeCompare(b.id));
  for (const answer of inTurn) {
    const { id, verdict, mark } = answer;
    if (!mark?.shown) continue;
    const isOwn = (row: BotGroup | BotCrowd) => given.get(row.id)?.includes(answer) ?? false;
    const lost = new Map(report.days.map(({ date }) => [date, shownOn(mark, date)]));
    const take = (from: Map<string, number> | undefined, date: string, visits: number) => from?.set(date, (from.get(date) ?? 0) - visits);
    for (const row of rows.filter(isOwn)) for (const { date, visits } of lookOf(row)) take(lost, date, visits);
    // A newer answer about the same visitors decides those that it showed.
    for (const newer of corrections) if (newer.mark && timeOf(newer) > timeOf(answer) && isAboutSame(newer, answer)) for (const date of lost.keys()) take(lost, date, shownOn(newer.mark, date));
    const others = rows.filter((row) => !isOwn(row) && canMoveTo(id, row) && !stoodBeside(mark, row.id));
    const isNamesake = (row: BotGroup | BotCrowd) => namedBy(row.id) === namedBy(id);
    const isBot = (row: BotGroup | BotCrowd) => row.verdict === 'bot' || (given.get(row.id)?.some((one) => one.verdict === 'bot') ?? false);
    const turn = (row: BotGroup | BotCrowd) => (isNamesake(row) ? 0 : 2) + (verdict === 'people' && isBot(row) ? 0 : 1);
    for (const row of others.sort((a, b) => turn(a) - turn(b) || b.visits - a.visits || a.id.localeCompare(b.id))) {
      const left = free.get(row.id);
      const isPeople = verdict === 'people' && !('pages' in row) && row.verdict === 'people' && !isBot(row) && !isNamesake(row);
      const visits = new Map(lookOf(row).map(({ date, visits: all }): [string, number] => {
        const here = left?.get(date) ?? 0;
        return [date, Math.min(lost.get(date) ?? 0, isPeople ? here - all + openOn(row, date) : here)];
      }).filter(([, count]) => count > 0));
      // A usual number moves by a few each morning. In a row that Notice calls a bot,
      // even those few stay people.
      const isFew = !id.startsWith('device:') && sum([...visits.values()]) < LATER.askAgain;
      if (visits.size === 0 || (isFew && (verdict === 'bot' || row.verdict !== 'bot'))) continue;
      for (const [date, count] of visits) for (const from of [lost, left]) take(from, date, count);
      into.set(row.id, [...into.get(row.id) ?? [], { answer, visits }]);
    }
  }
  return into;
}

/** The visits of a whole screen that came after somebody called one of its systems
 * real people, by day, with that answer. `own` is a newer word about the row. */
function laterOf(item: BotGroup | BotCrowd, own: BotCorrection | undefined, corrections: readonly BotCorrection[]): Map<string, Later> {
  const about = inOrder(item, corrections.filter((answer) => answer.verdict === 'people' && answer.mark && isJoined(answer.id, item.id) &&
    !stoodBeside(answer.mark, item.id) && (own === undefined || timeOf(own) < timeOf(answer))));
  return new Map(lookOf(item).flatMap(({ date, visits }): [string, Later][] => {
    const answer = about.find(({ mark }) => mark && date > mark.to);
    return answer ? [[date, { answer, visits }]] : [];
  }));
}

/** What the answers that moved into a row say there. An answer about the row itself
 * that is newer has seen them, except for those that a day got since then. */
function saidEarlier(item: BotGroup | BotCrowd, own: BotCorrection | undefined, moved: readonly Moved[]): { people: Map<string, number>; earlier: BotEarlierAnswer[] } {
  const people = new Map<string, number>();
  const since = new Map(lookOf(item).map(({ date, visits }) => [date, own?.mark ? Math.max(0, visits - shownOn(own.mark, date)) : visits]));
  const earlier = [...moved].sort((a, b) => timeOf(b.answer) - timeOf(a.answer)).flatMap(({ answer, visits }): BotEarlierAnswer[] => {
    const { id, verdict } = answer;
    const isSeen = own !== undefined && timeOf(own) >= timeOf(answer);
    if (isSeen && (verdict === 'bot' || own.mark === undefined)) return [];
    const here = lookOf(item).map(({ date }): [string, number] => {
      const left = since.get(date) ?? 0;
      const count = isSeen ? Math.min(visits.get(date) ?? 0, left) : visits.get(date) ?? 0;
      if (isSeen) since.set(date, left - count);
      return [date, count];
    });
    if (verdict === 'people') for (const [date, count] of here) if (count > 0) people.set(date, (people.get(date) ?? 0) + count);
    const all = sum(here.map(([, count]) => count));
    return all > 0 ? [{ id, verdict, visits: all }] : [];
  });
  return { people, earlier };
}

const daysFrom = (from: string, to: string): number => (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;

const PARTS = ['bots', 'unclear', 'people', 'notChecked'] as const;
type Parts = Record<typeof PARTS[number], number>;

/** Where a day counts the visits of a group or a crowd. */
function partsOf(verdict: BotVerdict, { visits, unclear, notChecked = 0, calledPeople = 0 }: Pick<BotGroupDay, 'visits' | 'unclear' | 'notChecked' | 'calledPeople'>): Parts {
  const rest = visits - unclear - notChecked - calledPeople;
  return {
    bots: verdict === 'bot' ? rest : 0, unclear: verdict === 'unclear' ? rest + unclear : unclear,
    people: calledPeople + (verdict === 'people' ? rest : 0), notChecked,
  };
}
const answered = (verdict: 'bot' | 'people', visits: number): Parts => partsOf(verdict, { visits, unclear: 0 });

/**
 * The report as a person corrected it. Their word replaces Notice's in every
 * number. Pure, so leaving a correction out is the undo.
 *
 * Every visit is in one group or crowd at most, and each says where the day counts
 * its visits. So an answer moves exactly the visits that the person saw: no other
 * group or crowd changes, and two answers never decide the same visit. What the
 * answer does not cover of a group is unclear, and of a crowd it stays where it was.
 * Visits that a person called real people stay people in whatever row they are later,
 * and the rest of that row stays what Notice calls it.
 */
export function applyBotCorrections(report: BotReport, corrections: readonly BotCorrection[]): BotReport {
  if (corrections.length === 0) return report;
  const wanted = new Map<string, 'bot' | 'people'>();
  let isMoved = false;
  /** What a person's answer leaves out, or nothing when it covers everything. */
  const outdatedBy = (left: Map<string, number>, verdict: 'bot' | 'people'): { outdatedCorrection?: OutdatedCorrection } => {
    const [from] = [...left.keys()].sort();
    return from === undefined ? {} : { outdatedCorrection: { verdict, from, visits: sum([...left.values()]) } };
  };
  // No report says which visits were Direct on a day, so what an answer covers is
  // the least that can be.
  const directBy = (others: Map<string, number>[], direct: BotGroup['direct']): BotGroup['direct'] => {
    const left = sum(others.flatMap((visits) => [...visits.values()]));
    return left === 0 ? direct : { visits: Math.max(0, direct.visits - left), engaged: null };
  };
  const days = new Map(report.days.map((day) => [day.date, { ...day }]));
  /** `fromPages`: the page report found these visits, and not their device. */
  const move = (date: string, was: Parts, now: Parts, fromPages: boolean) => {
    const day = days.get(date);
    if (!day) return;
    for (const part of PARTS) if (now[part] !== was[part]) { day[part] = Math.max(0, (day[part] ?? 0) + now[part] - was[part]); isMoved = true; }
    if (fromPages && now.bots > 0 && day.basis === 'devices') day.botsFromPages = (day.botsFromPages ?? 0) + now.bots;
  };
  const given = new Map<string, readonly BotCorrection[]>([
    ...report.groups.map((group): [string, readonly BotCorrection[]] => {
      const named = [...corrections.filter(({ id }) => id === group.id), ...crowdsAnswered(group, report, corrections)];
      return [group.id, named.length > 0 ? named : movedAnswers(group, report, corrections)];
    }),
    ...report.crowds.map((crowd): [string, readonly BotCorrection[]] => [crowd.id, crowdAnswers(crowd, report, corrections)]),
  ]);
  const into = movedInto(report, corrections, given);
  /** What every answer together says about a row. `answer` decides what the whole row
   * is, `open` has the visits that it leaves out, and `people` those that stay people
   * inside a row that is something else. */
  const wordOn = (item: BotGroup | BotCrowd) => {
    const answers = inOrder(item, given.get(item.id) ?? []);
    const [own] = answers;
    const { people, earlier } = saidEarlier(item, own, into.get(item.id) ?? []);
    // A bot that Notice names itself needs no answer to go on.
    const out = own && (own.verdict === 'people' || item.verdict !== 'bot') ? openIn(item, answers) : new Map<string, number>();
    const later = laterOf(item, own, corrections);
    if (own?.verdict === 'bot') for (const [date, { visits }] of later) out.set(date, visits);
    const isUsed = own !== undefined && ((own.verdict === 'people' && people.size > 0) || lookOf(item).some(({ date, visits }) => (out.get(date) ?? 0) < visits));
    // Visits that came from another row, with an answer of their own, are not open.
    const open = new Map([...out].map(([date, visits]): [string, number] => [date, visits - (people.get(date) ?? 0)]).filter(([, visits]) => visits > 0));
    const moved = earlier.find(({ verdict }) => verdict === 'people');
    const isAll = lookOf(item).every(({ date, visits }) => (people.get(date) ?? 0) >= visits);
    const answer = isUsed ? own : moved && isAll ? moved : undefined;
    const isFew = isUsed && own.verdict === 'bot' && !goesOn(item) && sum([...open.values()]) < LATER.askAgain;
    // Nobody has answered about the visits of these days, and Notice calls them a bot.
    const late = new Map(answer || item.verdict !== 'bot' ? [] : [...later].map(([date, one]): [string, Later] => [date, { ...one, visits: one.visits - (people.get(date) ?? 0) }]).filter(([, { visits }]) => visits > 0));
    for (const { answer: { id }, visits } of late.values()) {
      let told = earlier.find((one) => one.id === id && one.verdict === 'people');
      if (!told) earlier.push(told = { id, verdict: 'people', visits: 0 });
      told.later = (told.later ?? 0) + visits;
    }
    // What the row itself says needs no second sentence.
    const others = earlier.filter(({ verdict }) => verdict !== answer?.verdict);
    return {
      own, answer, open: isUsed ? open : new Map<string, number>(), people: answer?.verdict === 'people' ? new Map<string, number>() : people,
      late: new Map([...late].map(([date, { visits }]) => [date, visits])), isShared: people.size > 0 || later.size > 0,
      more: {
        ...(own && !isFew && late.size === 0 && (isUsed || !answer) ? outdatedBy(open, own.verdict) : {}),
        ...(others.length > 0 ? { earlierAnswers: others } : {}),
      },
    };
  };
  const groups = report.groups.map((group): BotGroup => {
    const { answer, open, people, late, isShared, more } = wordOn(group);
    if (!answer && people.size === 0 && late.size === 0) return { ...group, ...more };
    const verdict = answer?.verdict ?? group.verdict;
    if (answer) wanted.set(group.id, answer.verdict);
    const groupDays = group.days.map((day): BotGroupDay => {
      const { notChecked = 0, ...rest } = day;
      const called = people.get(day.date) ?? 0;
      const left = answer ? open.get(day.date) ?? 0 : late.get(day.date) ?? Math.min(day.unclear + notChecked, day.visits - called);
      const unchecked = Math.min(notChecked, left);
      const after = { ...rest, unclear: left - unchecked, ...(unchecked > 0 ? { notChecked: unchecked } : {}), ...(called > 0 ? { calledPeople: called } : {}) };
      move(day.date, partsOf(group.verdict, day), partsOf(verdict, after), group.kind === 'page-crawl');
      return after;
    });
    const isMixed = verdict === 'bot' && isShared;
    const row = { ...group, ...more, days: groupDays, direct: directBy([open, people, late], group.direct), ...(isMixed ? { fix: NO_FIX_BESIDE_PEOPLE } : {}) };
    if (!answer && late.size > 0 && !groupDays.some((day) => certain(day) > 0)) {
      return {
        ...row, direct: directBy([people], group.direct), verdict: 'unclear', certainty: null, leaning: 'bot',
        why: `${group.why} ${CAN_BE_PEOPLE}`, couldBeBot: group.why, couldBePeople: CAN_BE_PEOPLE,
      };
    }
    if (!answer) return { ...row, certainty: group.certainty && 'medium' };
    return {
      ...row, verdict, certainty: null, leaning: null, corrected: { from: group.verdict },
      ...(isMixed ? {} : { fix: verdict === 'bot' ? group.fixIfBot ?? group.fix : NO_FIX_FOR_PEOPLE }),
      ...(answer.id === group.id ? {} : { answeredAs: answer.id }),
    };
  });
  const renamed = new Map<string, string>();
  const crowds = report.crowds.map((crowd): BotCrowd => {
    const { own, answer, open, people, more } = wordOn(crowd);
    // It keeps the name it was answered under, so taking the answer back finds it.
    // Only one of two can.
    const id = own && ![...renamed.values(), ...report.crowds.map((other) => other.id)].includes(own.id) ? own.id : crowd.id;
    if (id !== crowd.id) renamed.set(crowd.id, id);
    const word = answer ?? own;
    const row = { ...crowd, id, ...(word && word.id !== id ? { answeredAs: word.id } : {}), ...more };
    if (!answer && people.size === 0) return row;
    const verdict = answer?.verdict ?? 'people';
    if (answer) wanted.set(id, verdict);
    const crowdDays = crowd.days.map(({ date, extra, unclear = 0, notChecked = 0 }): BotCrowd['days'][number] => {
      const was = partsOf('people', { visits: extra, unclear, notChecked });
      const now = answered(verdict, extra);
      const called = people.get(date) ?? 0;
      if (verdict === 'bot') {
        now.bots -= called;
        now.people += called;
      }
      // What is left stays where it was, those who count as people before others.
      let left = answer ? open.get(date) ?? 0 : extra - called;
      for (const part of ['people', 'notChecked', 'unclear'] as const) {
        const kept = Math.min(left, was[part]);
        left -= kept;
        now[part] += kept;
        now[verdict === 'bot' ? 'bots' : 'people'] -= kept;
      }
      move(date, was, now, true);
      return { date, extra, ...(now.unclear > 0 ? { unclear: now.unclear } : {}), ...(now.notChecked > 0 ? { notChecked: now.notChecked } : {}) };
    });
    return {
      ...row, days: crowdDays, direct: directBy([open, people], crowd.direct),
      ...(answer ? { verdict, certainty: null, leaning: null, corrected: { from: crowd.verdict } } : {}),
    };
  });
  const corrected = { ...report, days: report.days.map((day) => days.get(day.date) ?? day), groups, crowds };
  if (wanted.size === 0 && !isMoved) return corrected;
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
  /** True when the visits that the rule matches are gone and others of the bot
   * still come. */
  partly: boolean;
  /** In plain sentences. */
  text: string;
  /** Only the visits that the rule matches, when it cannot match all. */
  before: BotFixSide | null;
  after: BotFixSide | null;
  /** Days since the fix that GA4 is still counting. They prove nothing yet. */
  provisionalDates: string[];
}

/** Gone means at most this part of its daily visits is left: a page that was
 * open before the fix still sends its visits. */
const GONE_SHARE = 0.05;

const wholeNumber = (value: number): string => Math.round(value).toLocaleString('en-US');
const perDay = (side: BotFixSide): string => {
  const visits = Math.round(side.visits / side.days);
  return `about ${wholeNumber(Math.max(1, visits))} ${visits <= 1 ? 'visit' : 'visits'} a day`;
};

/** What became of a group since a fix went live on a date (YYYY-MM-DD). The day
 * itself is on neither side, because it had both. A rule that matches a part of the
 * group is judged by that part: the others come whether it works or not. The part is
 * that of the newest rule. A bot that names another system since the fix still comes
 * in a way that a rule can stop, so it needs a fix again. */
export function compareBotFix(report: BotReport, groupId: string, fixedOn: string): BotFixResult {
  const whole = report.groups.find((entry) => entry.id === groupId);
  const group = whole && { ...whole, ...whole.ruled };
  const visits = new Map(group?.days.map((day) => [day.date, day.visits]));
  const all = new Map(whole?.days.map((day) => [day.date, day.visits]));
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
  const earlier = days.filter((day) => day.date < fixedOn && group !== undefined && day.date >= group.firstSeen);
  const before = side(earlier);
  const since = days.filter((day) => day.date > fixedOn);
  // A day that GA4 cut could hide it as well as one that is still being counted.
  const counted = since.filter((day) => !day.provisional && !day.truncated);
  const after = side(counted);
  const provisionalDates = since.filter((day) => day.provisional).map((day) => day.date);
  const perDayOf = (part: BotDay[], on: ReadonlyMap<string, number>) => sum(part.map((day) => on.get(day.date) ?? 0)) / Math.max(1, part.length);
  const result = (state: BotFixResult['state'], text: string): BotFixResult => {
    const newest = counted.slice(-GONE_DAYS);
    const partly = state === 'gone' && perDayOf(newest, all) - perDayOf(newest, visits) > perDayOf(earlier, all) * GONE_SHARE;
    const rule = whole?.ruled && before?.visits
      ? `The rule matches ${wholeNumber(whole.ruled.visits)} of its ${wholeNumber(whole.visits)} visits, and only those are counted here. ` : '';
    return { state, partly, text: `${rule}${text}${partly ? ' The others still come.' : ''}`, before, after, provisionalDates };
  };
  if (!group || !before || before.visits === 0) {
    return result('unknown', 'Notice has no visits of this bot from before the fix to compare with.');
  }
  const usual = perDay(before);
  // The bot's own status waits as long before it says that the bot is gone.
  const { needed } = absenceOf(group.days.map((day) => day.date).filter((date) => date <= fixedOn),
    days.filter((day) => !day.provisional && !day.truncated).map((day) => day.date));
  const isMore = (part: BotFixSide): boolean => part.visits / part.days > (before.visits / before.days) * GONE_SHARE;
  // The days right after the fix must not count against a bot that is gone by now.
  if (after && isMore(after) && group.status.state === 'gone') {
    return result('gone', `It made ${usual} before the fix. It was last seen on ${dayName(group.lastSeen)}.`);
  }
  // Seen again is an answer on any day.
  if (after && isMore(after)) return result('still-here', `It still makes ${perDay(after)}. Before the fix it made ${usual}.`);
  // Empty weeks must not hide a bot that came back.
  const newest = side(counted.slice(-needed));
  if (newest && isMore(newest)) {
    return result('still-here', `It came back: ${perDay(newest)} on the newest ${newest.days} counted days. Before the fix it made ${usual}.`);
  }
  if (!after || after.days < needed) {
    const counted = after?.days ?? 0;
    return result('too-early', `Before the fix it made ${usual}. Notice needs ${needed} counted days after the fix and has ${counted === 0 ? 'none yet' : counted}.`);
  }
  if (group.status.state === 'unknown') {
    return result('unknown', `Before the fix it made ${usual}. ${group.status.text}`);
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
  /** The days on which those bots came, oldest first. */
  botDays: string[];
  unclear: number;
  /** Engaged share of the described visits, and of the ones that do not look
   * automated. Null when GA4 did not state it. */
  engagedShare: number | null;
  engagedShareWithoutBots: number | null;
}

/** The Direct visits of crowds in which nobody stayed, as far as the days count
 * them as unclear. Of any other crowd that Notice cannot name, none are. */
const unclearInCrowds = (crowds: BotCrowd[]): number =>
  sum(crowds.filter((crowd) => crowd.verdict === 'unclear').map((crowd) => Math.min(crowd.direct.visits, sum(crowd.days.map((day) => day.unclear ?? 0)))));

/** What the same verdicts say about Direct visits, or null when no device data
 * describes any. */
export function directVisitReading(report: BotReport): DirectVisitReading | null {
  const { direct } = report;
  if (!direct || direct.visits === 0) return null;
  const items = [...report.groups, ...report.crowds.filter((crowd) => crowd.verdict === 'bot')].filter((item) => item.direct.visits > 0);
  const isDevice = (item: BotGroup | BotCrowd) => item.kind === 'device';
  const bots = items.filter((item) => item.verdict === 'bot');
  const total = (list: typeof items) => sum(list.map((item) => item.direct.visits));
  const botVisits = total(bots.filter(isDevice));
  // The page report can count more extra visits than its day has in the device
  // report. The days hold what was there, and no finding may say more than they.
  const fromPages = Math.min(total(bots) - botVisits, sum(report.days.map((day) => day.botsFromPages ?? (day.basis === 'pages' ? day.bots ?? 0 : 0))));
  const botEngaged = bots.filter(isDevice).reduce((all: number | null, item) => (all === null || item.direct.engaged === null ? null : all + item.direct.engaged), 0);
  const rest = direct.visits - botVisits;
  return {
    from: direct.from,
    to: direct.to,
    visits: direct.visits,
    bots: botVisits + fromPages,
    botsFromPages: fromPages,
    botGroups: bots.length,
    botDays: [...new Set(bots.flatMap((item) => item.days.filter((day) => ('extra' in day ? day.extra : certain(day)) > 0).map((day) => day.date)))].sort(),
    unclear: total(items.filter((item) => item.verdict === 'unclear')) + unclearInCrowds(report.crowds),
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

/** `compared`: the days on which the finding compares Direct visits with others. The
 * device report can reach further back, and a bot of other days explains nothing
 * about these. */
export function directVisitWords(reading: DirectVisitReading | null, compared?: { start: string; end: string } | null): DirectVisitWords {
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
  const isCompared = (date: string) => !compared || (date >= compared.start && date <= compared.end);
  const isPart = reading.botDays.some(isCompared);
  const isWhole = reading.botDays.every(isCompared);
  const change = reading.engagedShareWithoutBots === null || reading.botsFromPages === reading.bots ? ''
    : ` Without them ${percent(reading.engagedShareWithoutBots)} of the described visits were engaged instead of ${percent(reading.engagedShare)}.`;
  return {
    summary: isPart ? ` At least ${wholeNumber(reading.bots)} direct visits${isWhole ? '' : ` from ${reading.from} to ${reading.to}`} look automated.` : unknown.summary,
    causes: isPart ? 'Partly automated visits' : unknown.causes,
    evidence: [{ label: AUTOMATED_ROW, value: isPart ? `At least ${wholeNumber(reading.bots)}` : 'None on the compared days',
      detail: `${isPart ? '' : `At least ${wholeNumber(reading.bots)} came on other days. `}Bot Detector ${reading.botsFromPages === 0 ? `finds them among ${described}.`
        : reading.botsFromPages === reading.bots ? 'finds them in the report of landing pages.'
          : `finds ${wholeNumber(reading.bots - reading.botsFromPages)} of them among ${described}, and ${wholeNumber(reading.botsFromPages)} in the report of landing pages.`}${change}${reading.unclear > 0 ? ` It cannot tell for ${wholeNumber(reading.unclear)} more.` : ''}` }],
  };
}

/**
 * The findings of an analysis, with the one about Direct visits in step with a
 * person's corrections. The analysis is stored with Notice's own verdicts, so
 * that leaving a correction out stays the undo.
 */
export function correctDirectVisitFinding<Evidence extends { label: string; value: string; detail?: string }, Item extends { key: string; summary: string; evidence: Evidence[]; windowStart?: string; windowEnd?: string }>(
  items: Item[], report: BotReport, corrections: readonly BotCorrection[],
): Item[] {
  if (corrections.length === 0) return items;
  const corrected = applyBotCorrections(report, corrections);
  return items.map((item) => {
    if (item.key !== 'direct-engagement-gap') return item;
    const compared = item.windowStart && item.windowEnd ? { start: item.windowStart, end: item.windowEnd } : null;
    const before = directVisitWords(directVisitReading(report), compared);
    const after = directVisitWords(directVisitReading(corrected), compared);
    return {
      ...item,
      summary: item.summary.endsWith(before.summary) ? item.summary.slice(0, -before.summary.length) + after.summary : item.summary,
      evidence: item.evidence.map((row) => ({
        ...row,
        ...(row.label === AUTOMATED_ROW ? after.evidence[0] : row.label === CAUSES_ROW ? { value: after.causes } : {}),
      })),
    };
  });
}
