// What Bot Detector says about a site's visits, and the arithmetic every reader
// of it shares: one range of days, a person's corrections, and direct visits.
//
// `scripts/bot-detector.mts` makes the verdicts while a panel is built. Nothing
// here judges a visit. A page, an alert or another finding that needs a bot
// count calls these functions, so no two places can count differently.

import { GONE_DAYS, absenceOf, burstNotes, certain } from './bot-bursts.mts';
import { botAnsweredRow, botCode, fitBotMark, readBotSeries, type BotAnswerOutdated } from './bot-corrections.mts';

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
  /** The parts of `visits` that the day counts as people, or as a bot's, although
   * this group is something else: a person said so about them while they had another
   * row. Each absent when none. */
  people?: number;
  bots?: number;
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
 * different or can be somebody else's. With `corrected` it
 * still holds for the other days, and these visits count as unclear. Without, it
 * covers none of the visits, and Notice shows its own verdict. */
export interface OutdatedCorrection {
  verdict: 'bot' | 'people';
  /** The first day it does not cover, and the visits of all such days. */
  from: string;
  visits: number;
  /** So many of these visits a new answer would leave out too, because the store has no
   * room for them. Absent when none. */
  noRoom?: number;
}

/** A person's answer that decides some visits of a row, and not what the row is. */
export interface BotEarlierAnswer {
  /** What it was given for. Taking it back has to name this id. */
  id: string;
  verdict: 'bot' | 'people';
  visits: number;
  /** As many visits as left the rows that the answer "real people" is about. They can
   * be these, and no report says which page a device opened. So they count as unclear
   * and not as a bot, until somebody answers about this row. Absent when none. */
  unsure?: number;
}

/**
 * What Google Analytics names in the visits of a row: a kind of device with its
 * system, a source or, for visits without one, a page. Notice can put the same visits
 * into another row tomorrow, and these still have their name. So a person's answer is
 * kept for them, and not for the row.
 */
export interface BotKind {
  /** `botCode` of its cleaned name. The report does not repeat the name, because a
   * small source can be somebody's own. */
  code: string;
  /** Its visits on each of the row's days, as `writeBotSeries` writes them. Absent when
   * they are all visits of the row. */
  visits?: string;
  /** How many of them were engaged. Absent when the report does not state it. */
  engaged?: string;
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
  /** The largest first. Visits without one have none that can be told, or are too few.
   * Absent for page crawls. */
  kinds?: BotKind[];
  /** As `writeBotSeries` writes them, the visits of kinds that are not listed, because no
   * row of the report has `LEAST_KIND_VISITS` of theirs. Absent when none. */
  unlisted?: string;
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
  /** As many of the visits in `bots` of its days were Direct at least. */
  directBots?: number;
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
  /** The id of the newest answer about it. Taking that back has to name this id. */
  answeredAs?: string;
  outdatedCorrection?: OutdatedCorrection;
  /** Newest first. Absent when there is none. */
  earlierAnswers?: BotEarlierAnswer[];
  /** As many visits as the answer that is used here decides in this row only. */
  onlyHere?: number;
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
   * absent when it is none, and the others as people. Once a person called it a bot,
   * the others are bots, except for `people`. `bots` as for a group. */
  days: { date: string; extra: number; unclear?: number; notChecked?: number; people?: number; bots?: number }[];
  kinds?: BotKind[];
  /** As for a group. */
  unlisted?: string;
  /** The Direct part of those visits, and how many of them were engaged. */
  direct: { visits: number; engaged: number | null };
  directBots?: number;
  provisional: boolean;
  corrected?: { from: BotVerdict };
  /** As for a group. The busy time of one answer can become two. */
  answeredAs?: string;
  outdatedCorrection?: OutdatedCorrection;
  earlierAnswers?: BotEarlierAnswer[];
  onlyHere?: number;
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
  /** The id of the answer, as `botAnswerKey` has it: a group or a crowd, and the report
   * on which it was given. The id of a group or a crowd alone will do too. */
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
  /** How many visits it showed on each day, without a gap, the last of them on `to`.
   * Every list below ends on that day too. */
  shown?: number[];
  /** The codes of its `BotKind`s, the largest first, and how many visits each had on
   * those days. What the others and `rest` leave of `shown` is the number of a single one
   * without, and of several together. Absent when the row has no kinds. */
  kinds?: { code: string; shown?: number[] }[];
  /** The visits of no listed kind. Absent when none. */
  rest?: number[];
  /** Other rows of that report with visits of the same kinds, by the `botCode` of their
   * `rowName`, and how many of each kind. The person did not answer about these. */
  beside?: { code: string; kind: string; shown: number[] }[];
  /** All visits of the other rows on those days. A row that got more since then can
   * have visits that this one lost. */
  near?: { code: string; shown?: number[] }[];
  /** The visits whose kind the report does not name. It decides them in this row, and
   * in no other one. */
  unnamed?: number;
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

/** Likely bots as a percentage of all visits, for every place that shows it. They
 * are a minimum, so it is never rounded up. Under 10% it has one decimal: "5%" for
 * almost 6% reads like a mistake. Null for less than 0.1%. */
export function likelyBotPercent(bots: number, visits: number): string | null {
  if (visits <= 0) return null;
  const tenths = Math.floor((bots * 1000) / visits);
  if (tenths < 1) return null;
  return tenths < 100 ? `${(tenths / 10).toFixed(1)}%` : `${Math.floor(tenths / 10)}%`;
}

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

const CAN_BE_PEOPLE = 'Somebody called as many visits of these days real people, and no report says which device those had.';
/** For a bot among whose visits are some that a person called real people, or can be. */
const NO_FIX_BESIDE_PEOPLE: BotFix = {
  ...NO_FIX_FOR_PEOPLE, text: 'Notice offers no rule, because some of these visits were called real people, or can be theirs.',
  affected: 'A rule for this device would leave them out too.',
};

// ---------------------------------------------------------------------------
// A person's corrections
// ---------------------------------------------------------------------------

/**
 * An answer is about what Google Analytics names in a row, its `BotKind`s, and about
 * the days on which the person saw them. It decides these visits in whatever row they
 * are later. Of several answers about one kind and day the newest decides.
 *   - "Real people" decides all visits of the kind on these days. Of those on a busy
 *     page or day it decides in other rows only as many as that had.
 *   - "A bot" decides on each day at most as many visits as the person saw.
 *
 * These numbers decide which later days an answer covers too. Nobody can ask who came
 * on those, and a school that a person cleared can share its device with a bot, or a
 * bot that a person named with a school. So the two answers are not treated alike:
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
  /** What an answer leaves out of a row is asked about again from so many visits on.
   * No smaller group gets a row of its own, and each morning's usual number moves a
   * busy day's by a few. */
  askAgain: 20,
};

/** One person can make a few visits. So an answer keeps nothing about a kind that has
 * fewer, except that its row had so many visits more, and a report names a kind only
 * when one of its rows has as many. */
export const LEAST_KIND_VISITS = 5;

/**
 * The signs of a device that ordinary readers do not have, as its evidence names
 * them. Only with such a device are the visits of a day that the person did not see
 * still the same bot's. An old or a hidden browser version is no such sign: the
 * laptops of a school have them too. A row without one of these signs does not go on,
 * and that includes every kind of row that is not made yet.
 */
const GOES_ON: ReadonlySet<string> = new Set(['square-screen', 'phone-screen', 'page-long-screen', 'changes-system']);

type Row = BotGroup | BotCrowd;
const isCrowd = (row: Row): row is BotCrowd => !('pages' in row);
const isDevice = (row: Row): boolean => row.kind === 'device';

/** Reads a stored report, so the evidence can be missing. */
const goesOn = ({ kind, evidence }: Row): boolean =>
  kind === 'device' && Array.isArray(evidence) && evidence.some(({ sign }) => GOES_ON.has(sign));

const dayBefore = (date: string, days: number): string => new Date(Date.parse(`${date}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
const daysFrom = (from: string, to: string): number => (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;

interface LookDay { date: string; visits: number; engaged: number | null; version: number | null; spread: number | null }

const lookOf = (row: Row): LookDay[] => (isCrowd(row)
  ? row.days.map((day) => ({ date: day.date, visits: day.extra, engaged: null, version: null, spread: null })) : row.days);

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

/** The ids of a source's visits: a campaign while nobody stays, and a crowd, named
 * after its first day, where somebody does. */
export const botCampaignId = (source: string): string => `campaign:${source}`;
export const botSourceId = (source: string, date: string): string => `source:${source}:${date}`;

/** What a row is called in every report: a crowd without its first day. That day can
 * leave the report, and the day before can turn out to be busy too. */
const rowName = (id: string): string => (/^(?:busy|page|source):/.test(id) ? id.slice(0, id.lastIndexOf(':')) : id);

/** What the name of a row says about each of its devices. Without a browser or a system,
 * the row can have any. */
function deviceIn(name: string): (string | undefined)[] {
  const [, before = '', screen, after = ''] = /^device:(.*):(\d+x\d+)(?::(.*))?$/.exec(name) ?? [];
  const [first, second] = before.split(':');
  if (after === 'no-pages') return [undefined, first, screen];
  return after === 'many-systems' ? [first, undefined, screen] : [first, second, screen, after.split(':')[0]].map((part) => part || undefined);
}

/** Whether two rows can have visits of one kind. */
function canShare(one: string, other: string): boolean {
  const [parts, others] = [deviceIn(one), deviceIn(other)];
  return one.startsWith('device:') === other.startsWith('device:') && parts.every((part, index) => !part || !others[index] || part === others[index]);
}

/** In place of a code for the visits of kinds that are too small to be listed. */
const UNLISTED = '';

/** The visits of one kind in a row on one day. Without a code, those whose kind Google
 * Analytics does not name. */
interface Cell {
  code: string | null;
  visits: number;
  engaged: number | null;
  /** No answer has decided these yet. */
  free: number;
  taken: Share[];
}

function cellsOf(row: Row): Map<string, Cell[]> {
  const listed: BotKind[] = [...row.kinds ?? []];
  if (row.unlisted !== undefined) {
    // The largest kinds come first, and these have at most four visits each.
    const index = listed.findIndex(({ visits }) => sum(readBotSeries(visits) ?? [Infinity]) < LEAST_KIND_VISITS);
    listed.splice(index < 0 ? listed.length : index, 0, { code: UNLISTED, visits: row.unlisted });
  }
  const kinds = listed.map(({ code, visits, engaged }) => ({ code, all: visits === undefined, visits: readBotSeries(visits), engaged: readBotSeries(engaged) }));
  const cell = (code: string | null, visits: number, engaged: number | null): Cell => ({ code, visits, engaged, free: visits, taken: [] });
  return new Map(lookOf(row).map((day, index) => {
    let left = day.visits;
    const cells = kinds.flatMap(({ code, all, visits, engaged }) => {
      const count = all ? left : Math.min(left, visits?.[index] ?? 0);
      left -= count;
      return count > 0 ? [cell(code, count, all ? day.engaged : engaged?.[index] ?? null)] : [];
    });
    return [day.date, left > 0 ? [...cells, cell(null, left, null)] : cells];
  }));
}

const visitsIn = (cells: readonly Cell[] | undefined, is: (code: string | null) => boolean = () => true): number =>
  sum((cells ?? []).filter(({ code }) => is(code)).map(({ visits }) => visits));

const freeIn = (cells: readonly Cell[] | undefined): number => sum((cells ?? []).map(({ free }) => free));

/** What a group or a crowd looks like to a person who answers now, or null when it has
 * no days. */
function markOf(row: Row, { groups, crowds }: BotReport, verdict: 'bot' | 'people'): BotMark | null {
  const days = lookOf(row);
  const [first] = days;
  const last = days[days.length - 1];
  if (!first || !last) return null;
  const dates: string[] = [];
  for (let date = first.date; date <= last.date; date = nextDay(date)) dates.push(date);
  const own = cellsOf(row);
  const all = [...own.values()].flat();
  const codes = (row.kinds ?? []).map(({ code }) => code).filter((code) => visitsIn(all, (one) => one === code) >= LEAST_KIND_VISITS);
  const isNamed = (code: string | null): boolean => code !== null && codes.includes(code);
  const rest = dates.map((date) => visitsIn(own.get(date), (code) => !isNamed(code)));
  const hasRest = rest.some((visits) => visits > 0);
  const unnamed = visitsIn(all, (code) => code === null);
  // The number of a single one is what `rest` leaves.
  const isCounted = codes.length > 1;
  const others = [...groups, ...crowds].filter((other) => rowName(other.id) !== rowName(row.id)).map((other) => ({ other, cells: cellsOf(other) }));
  const listed = (list: typeof others, is: (code: string | null) => boolean = () => true) => [...new Set(list.map(({ other }) => rowName(other.id)))]
    .map((name) => ({ code: botCode(name), shown: dates.map((date) => sum(list.filter(({ other }) => rowName(other.id) === name).map(({ cells }) => visitsIn(cells.get(date), is)))) }));
  const beside = codes.flatMap((kind) => listed(others.filter(({ cells }) => [...cells.values()].flat().some(({ code }) => code === kind)), (code) => code === kind).map((row) => ({ ...row, kind })));
  // A row of the same report names its own kinds, so it can only have those that had
  // no name.
  const near = verdict === 'bot' ? [] : listed(others.filter(({ other, cells }) => isDevice(other) !== isDevice(row) || hasRest || [...cells.values()].flat().some(({ code }) => code === null)))
    .filter(({ shown }) => shown.some((visits) => visits > 0));
  return {
    from: first.date, to: last.date, busiest: Math.max(...days.map((day) => day.visits)),
    engaged: rate(days), version: versionOf(days), spread: spreadOf(days),
    shown: dates.map((date) => visitsIn(own.get(date))),
    ...(row.kinds ? { kinds: codes.map((code) => (isCounted ? { code, shown: dates.map((date) => visitsIn(own.get(date), (one) => one === code)) } : { code })) } : {}),
    ...(row.kinds && hasRest ? { rest } : {}), ...(row.kinds && unnamed > 0 ? { unnamed } : {}), ...(beside.length > 0 ? { beside } : {}), ...(near.length > 0 ? { near } : {}),
  };
}

const rowIn = ({ groups, crowds }: BotReport, id: string): Row | null => [...groups, ...crowds].find((row) => row.id === id && Array.isArray(row.days)) ?? null;

/**
 * What to keep with an answer that a person gives now, or why it must not be
 * kept. An answer is about what the person saw, so its mark comes from `seen`,
 * the report on their page, and never from the newest one. `unknown`: that report
 * never had such a group or crowd.
 */
export function botAnswer(seen: BotReport, newest: BotReport, id: string, verdict: 'bot' | 'people'): { mark: BotMark } | { refused: BotAnswerOutdated | 'unknown' } {
  const shown = rowIn(seen, id);
  const mark = shown && markOf(shown, seen, verdict);
  if (!shown || !mark) return { refused: 'unknown' };
  if (seen === newest) return { mark };
  const now = rowIn(newest, id);
  const codes = new Set(shown.kinds?.map(({ code }) => code));
  const isThere = [...newest.groups, ...newest.crowds].some((row) => Array.isArray(row.days) && row.kinds?.some(({ code }) => codes.has(code)));
  if (!now) return { refused: isThere ? 'changed' : 'gone' };
  return looksTheSame(shown, now, mark) ? { mark } : { refused: 'changed' };
}

/** Whether a newer report still shows what a person saw: Notice says the same of
 * it, and neither all its visits nor those of the new days look like others. */
function looksTheSame(shown: Row, now: Row, mark: BotMark): boolean {
  const days = lookOf(now);
  const added = days.filter((day) => day.date > mark.to);
  const parts = sum(added.map((day) => day.visits)) >= LATER.visits ? [days, added] : [days];
  return shown.verdict === now.verdict && shown.leaning === now.leaning && !parts.some((part) => couldBeOthers(part, mark) || fewerStay(part, mark));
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

/** A person's answer about a row, ready to be laid over a report. */
interface Answer { id: string; row: string; name: string; verdict: 'bot' | 'people'; at: number; mark: BotMark | null }

/** The newest first. One that is not saved yet is the newest, and is about this very
 * report, as the store is going to keep it. */
function answersOf(report: BotReport, corrections: readonly BotCorrection[]): Answer[] {
  return corrections.flatMap(({ id, verdict, mark, at = '' }): Answer[] => {
    const about = botAnsweredRow(id);
    const answer = { id, row: about, name: rowName(about), verdict };
    if (mark !== undefined) return [{ ...answer, at: Date.parse(at) || 0, mark }];
    const row = rowIn(report, about);
    const seen = row && markOf(row, report, verdict);
    return seen ? [{ ...answer, at: Number.MAX_SAFE_INTEGER, mark: fitBotMark(seen) }] : [];
  }).sort((a, b) => b.at - a.at || b.verdict.localeCompare(a.verdict) || a.id.localeCompare(b.id));
}

const sees = ({ from, to }: BotMark, date: string): boolean => date >= from && date <= to;
/** Whether an answer was given about this row. One about a busy time is about every
 * part of it that has one of its days. */
const isOwn = ({ row: about, name, mark }: Answer, row: Row): boolean => rowName(row.id) === name &&
  (!isCrowd(row) || (mark ? row.days.some(({ date }) => sees(mark, date)) : row.id === about));

/** A number of a list in a mark, which ends on its last day. */
const onDay = (list: readonly number[] | undefined, { to }: BotMark, date: string): number => list?.[list.length - 1 - daysFrom(date, to)] ?? 0;
const shownOn = (mark: BotMark, date: string): number => onDay(mark.shown, mark, date);
const codesOf = ({ mark }: Answer): string[] => mark?.kinds?.map(({ code }) => code) ?? [];
/** How many visits of these kinds together a row had on a day. Of several without
 * numbers, each can have had all that the others leave. */
function kindsOn(mark: BotMark, codes: readonly (string | null)[], date: string): number {
  const all = mark.kinds ?? [];
  const numbered = (list: typeof all) => sum(list.map(({ shown }) => onDay(shown, mark, date)));
  const own = all.filter(({ code }) => codes.includes(code));
  return numbered(own) + (own.some(({ shown }) => !shown) ? Math.max(0, shownOn(mark, date) - onDay(mark.rest, mark, date) - numbered(all)) : 0);
}
const kindOn = (mark: BotMark, code: string | null, date: string): number => kindsOn(mark, [code], date);
/** The kinds whose numbers had no room in the stored answer. "Real people" decides them
 * in its own row only, and "a bot" nowhere. The number of a single one is what the others
 * leave. */
function unnumberedIn({ kinds = [] }: BotMark): string[] {
  const codes = kinds.filter(({ shown }) => !shown).map(({ code }) => code);
  return codes.length > 1 ? codes : [];
}
/** Whether an answer decides each kind by its own number: nobody knows how many visits of
 * a kind without one the person called a bot. Of a busy time and of a device that goes on
 * it decides the day. */
const isByKind = ({ verdict, mark }: Answer, row: Row): boolean => verdict === 'bot' && mark?.kinds !== undefined && !isCrowd(row) && !goesOn(row);
const besideOf = ({ mark }: Answer, name: string, code?: string) => mark?.beside?.find((row) => row.code === botCode(name) && (code === undefined || row.kind === code));
/** How many visits of a kind a row had on a day while the person looked at the other
 * one. Where no number is kept for the day, all of them can have stood there. */
function stoodOn(answer: Answer, mark: BotMark, name: string, code: string, date: string): number {
  const beside = besideOf(answer, name, code);
  return !beside ? 0 : daysFrom(date, mark.to) < beside.shown.length ? onDay(beside.shown, mark, date) : Infinity;
}

/** How many visits of a kind an answer and a newer one can both be about. None of them
 * stood in the other row when one of the two was given. Where nobody knows how many did,
 * "a bot" loses them all to the newer answer, and "real people" none. */
function inBoth(answer: Answer, newer: Answer, code: string, date: string): number {
  const [{ mark }, { mark: seen }] = [answer, newer];
  if (!mark || !seen) return 0;
  const [mine, theirs] = [kindOn(mark, code, date), kindOn(seen, code, date)];
  if (answer.name === newer.name) return Math.min(mine, theirs);
  const without = (visits: number, stood: number) => Math.max(0, visits - (stood === Infinity && answer.verdict === 'bot' ? 0 : stood));
  return Math.min(without(mine, stoodOn(newer, seen, answer.name, code, date)), without(theirs, stoodOn(answer, mark, newer.name, code, date)));
}

/** The days after those of an answer on which it still holds in one row. `days` are
 * those of the row or of one kind in it. */
function laterDays(row: Row, days: readonly LookDay[], verdict: 'bot' | 'people', mark: BotMark): Set<string> {
  const later = days.filter((day) => day.date > mark.to);
  if (verdict === 'bot' && !goesOn(row)) return new Set();
  if (isCrowd(row)) return new Set(later.map((day) => day.date));
  const holds = new Set<string>();
  let last = mark.to;
  // Visits that nothing but their pages describe can belong to anybody. People
  // who share a page come on days that follow each other.
  if (row.kind === 'page-crawl') {
    for (const { date } of later) if (date === nextDay(last)) holds.add(last = date);
    return holds;
  }
  let together: LookDay[] = [];
  for (const [index, day] of later.entries()) {
    together.push(day);
    const isPaused = verdict === 'bot' && daysFrom(last, together[0]?.date ?? last) > GONE_DAYS;
    const isEnough = sum(together.map((entry) => entry.visits)) >= LATER.visits;
    if (!isPaused && !isEnough && index < later.length - 1) continue;
    if (!isPaused && !(isEnough && (verdict === 'people' ? actsLikeBots : couldBeOthers)(together, mark))) {
      for (const { date } of together) holds.add(date);
      last = day.date;
    }
    together = [];
  }
  return holds;
}

/** A row while the answers are laid over it. */
interface Place {
  row: Row;
  name: string;
  on: Map<string, Cell[]>;
  /** Visits without a decision that can be real people's. They must not count as a bot. */
  held: Share[];
  /** How many of a day's visits of no listed kind can be real people's, for each kind. */
  hidden: Map<string, Map<string, number>>;
}
interface Share { answer: Answer; date: string; visits: number }

const heldIn = ({ on, held }: Place, date: string): number => Math.min(freeIn(on.get(date)), sum(held.filter((share) => share.date === date).map(({ visits }) => visits)));
/** All but the visits that an answer calls people. */
const openIn = (cells: readonly Cell[] = []): number => sum(cells.map(({ free, taken }) => free + sum(taken.filter(({ answer }) => answer.verdict === 'bot').map(({ visits }) => visits))));

function take(cell: Cell, answer: Answer, date: string, most: number): number {
  const visits = Math.max(0, Math.min(most, cell.free));
  const share = cell.taken.find((one) => one.answer === answer);
  if (share) share.visits += visits;
  else if (visits > 0) cell.taken.push({ answer, date, visits });
  cell.free -= visits;
  return visits;
}
function release(cell: Cell, share: Share, most: number): number {
  const visits = Math.max(0, Math.min(most, share.visits));
  share.visits -= visits;
  cell.free += visits;
  return visits;
}
/** Keeps visits of a day from being a bot, also those that an older answer calls one. */
function keep(place: Place, answer: Answer, date: string, visits: number): number {
  if (visits <= 0) return 0;
  place.held.push({ answer, date, visits });
  const cells = place.on.get(date) ?? [];
  let more = sum(place.held.filter((share) => share.date === date).map((share) => share.visits)) - freeIn(cells);
  for (const cell of cells) for (const share of cell.taken) if (share.answer.verdict === 'bot') more -= release(cell, share, more);
  return visits;
}

/** The days of one kind in a row, or of the whole row when it has no other. */
function daysOfKind({ row, on }: Place, code: string): LookDay[] {
  if (row.kinds?.length === 1 && row.kinds[0]?.visits === undefined) return lookOf(row);
  return [...on].flatMap(([date, cells]) => cells.filter((cell) => cell.code === code).map(({ visits, engaged }) => ({ date, visits, engaged, version: null, spread: null })));
}

/**
 * Lays the answers over the rows, the oldest first. Each one starts from what the ones
 * before it left. In the row that it is about it has the last word. In any other row "a
 * bot" gets only visits that nobody has decided and that cannot be confirmed people, and it
 * takes none of these away.
 */
function placesOf(report: BotReport, answers: readonly Answer[]): Place[] {
  const places = [...report.groups, ...report.crowds].map((row): Place => ({ row, name: rowName(row.id), on: cellsOf(row), held: [], hidden: new Map() }));
  const begins = report.days.find((day) => day.basis === 'devices')?.date ?? '';
  const named = new Set(places.flatMap(({ row }) => row.kinds?.map(({ code }) => code) ?? []));
  for (const [index, answer] of [...answers.entries()].reverse()) {
    const own = places.filter(({ row }) => isOwn(answer, row));
    if (answer.mark) {
      const laid = { answer, mark: answer.mark, older: answers.slice(index + 1), places, own, others: places.filter((place) => !own.includes(place)), begins, named };
      lay(laid);
      if (answer.verdict === 'people') hold(laid);
    } else if (answer.verdict === 'people') {
      // Nobody knows what was seen. So "real people" decides the row, and "a bot" nothing.
      for (const { on } of own) for (const [date, cells] of on) for (const cell of cells) take(cell, answer, date, cell.free);
    }
    for (const place of places) for (const date of new Set(place.held.map((share) => share.date))) {
      let more = freeIn(place.on.get(date));
      for (const share of place.held) if (share.date === date) more -= share.visits = Math.min(more, share.visits);
    }
  }
  return places;
}

/** `named`: the kinds that the report lists. `begins`: the first day by device. */
interface Laid { answer: Answer; mark: BotMark; older: readonly Answer[]; places: readonly Place[]; own: Place[]; others: Place[]; begins: string; named: ReadonlySet<string> }

/** Whether a row can have visits of an answer's kind without saying so, because no row
 * has enough of it to be listed. */
const canHide = ({ answer, named }: Laid, { row, name }: Place): boolean =>
  row.unlisted !== undefined && canShare(answer.name, name) && codesOf(answer).some((code) => !named.has(code));

/** Whether the person said the other thing about the same page, source or day when it was
 * busy again later. Then this answer does not go on to that day. */
const isApart = ({ answer, mark, older }: Laid, row: Row, date: string): boolean =>
  older.some((old) => old.verdict !== answer.verdict && old.mark !== null && old.mark.from > mark.to && sees(old.mark, date) && isOwn(old, row));

/** The last day on which these rows have such visits without a longer break since the
 * answer. */
function lastOf({ mark, begins }: Laid, code: string, rows: readonly Place[]): string {
  let last = mark.to < begins ? begins : mark.to;
  const dates = new Set(rows.flatMap(({ on }) => [...on].filter(([date, cells]) => date > mark.to && cells.some((cell) => cell.code === code)).map(([date]) => date)));
  for (const date of [...dates].sort()) {
    if (daysFrom(last, date) > GONE_DAYS) break;
    last = date;
  }
  return last;
}

function lay(laid: Laid): void {
  const { answer, mark, older, places, own, others, named } = laid;
  const { verdict, name, row: about } = answer;
  const isPeople = verdict === 'people';
  const codes = new Set<string | null>(codesOf(answer));
  const unnumbered = unnumberedIn(mark);
  const isFollowed = (code: string | null): code is string => code !== null && codes.has(code) && !unnumbered.includes(code);
  const isSeen = (date: string) => sees(mark, date);

  /** How many visits of a cell an older answer decides without having shown them. */
  const looseIn = ({ answer: { mark: old }, date, visits }: Share, code: string | null) =>
    Math.max(0, visits - (!old ? 0 : code ? kindOn(old, code, date) : onDay(old.rest, old, date)));
  /** How many of them this answer can be about too. */
  const shared = (share: Share, code: string | null) => (isFollowed(code) ? inBoth(share.answer, answer, code, share.date) + looseIn(share, code) : 0);
  /** Whether an answer that says the other thing ends here: this one saw the day, or neither
   * of the two did and this one is not about days on the other side. */
  const isOver = ({ mark: old }: Answer, date: string) => old !== null && (date > old.to ? mark.to >= old.to : date < old.from ? mark.from <= old.from : isSeen(date));
  /** Whether "real people" does not go on with a kind that the person called a bot last. */
  const isEnded = ({ answer: old, date }: Share, { name: place }: Place, code: string | null) => !isPeople && isFollowed(code) && old.mark !== null && !sees(old.mark, date) && !isSeen(date) &&
    isOver(old, date) && !besideOf(answer, place, code) && !besideOf(answer, old.name, code) && !besideOf(old, name, code);

  /** How many visits this answer is about that older ones call a bot already, for each of
   * them and together. */
  const known = new Map<string, number>();
  const count = (code: string | null, { answer: old, date }: Share, visits: number): number => {
    for (const key of old.verdict === 'bot' ? [`${code}|${date}`, `${code}|${date}|${old.id}`] : []) known.set(key, (known.get(key) ?? 0) + visits);
    return visits;
  };
  const drop = (cell: Cell, share: Share, most: number): number => count(cell.code, share, release(cell, share, most));
  const olderIn = (cell: Cell, as: 'bot' | 'people') => cell.taken.filter((share) => share.answer !== answer && share.answer.verdict === as);
  const other = isPeople ? 'bot' : 'people';

  // In other rows first, where only the kinds tell whose visits they are.
  const isPart = isPeople && /^(?:busy|page):/.test(about);
  const [budget, followed] = [new Map<string, number>(), new Map<string, number>()];
  for (const place of others) {
    const here = [...new Set(place.row.kinds?.map(({ code }) => code))].filter(isFollowed);
    const goOn = new Map(isPeople && isDevice(place.row) ? here.filter((code) => !besideOf(answer, place.name, code)).map((code) => {
      const last = lastOf(laid, code, places.filter((one) => !besideOf(answer, one.name, code)));
      return [code, new Set([...laterDays(place.row, daysOfKind(place, code), verdict, mark)].filter((date) => date <= last))];
    }) : []);
    for (const [date, cells] of here.length > 0 ? place.on : []) for (const cell of cells) {
      const { code } = cell;
      if (!isFollowed(code)) continue;
      /** These can be people or a bot, and count as neither. */
      const doubt = (share: Share, visits: number) => keep(place, share.answer, date, release(cell, share, visits));
      for (const share of olderIn(cell, 'people')) if (place.name !== name && !isOwn(share.answer, place.row) && isEnded(share, place, code)) doubt(share, share.visits);
      // Of a row that stood beside this one, only what it got since then.
      const stood = stoodOn(answer, mark, place.name, code, date);
      let most = cell.visits - stood;
      if (isPeople && !isPart) most = (date <= mark.to ? isSeen(date) || isDevice(place.row) : goOn.get(code)?.has(date)) ? most : 0;
      else {
        const key = `${code}|${date}`;
        const left = budget.get(key) ?? kindOn(mark, code, date) - sum(own.map(({ on }) => visitsIn(on.get(date), (kind) => kind === code)));
        most = Math.max(0, Math.min(left, most));
        budget.set(key, left - most);
        followed.set(date, (followed.get(date) ?? 0) + most);
      }
      if (most <= 0) continue;
      for (const share of olderIn(cell, other)) {
        const both = Math.min(most, shared(share, code));
        // For the days that it goes on to, "real people" has no number of its own.
        if (isPeople) drop(cell, share, isSeen(date) ? both : most);
        // Confirmed people stay, except where the person took back that very answer.
        else if (share.answer.name === name) doubt(share, both);
      }
      // Those that an older answer decides in the same way stay with it.
      let same = 0;
      for (const share of olderIn(cell, verdict)) {
        const both = count(code, share, Math.min(most, shared(share, code), share.visits));
        most -= both;
        if (isPeople && share.answer.name !== name) same += both;
      }
      // What came to this row since both answers can only be counted once.
      const there = cell.taken.filter((share) => !isOwn(share.answer, place.row) && share.visits > 0);
      const least = Math.min(stood, ...there.map((share) => (share.answer.mark ? stoodOn(share.answer, share.answer.mark, place.name, code, date) : 0)));
      take(cell, answer, date, Math.min(most, cell.visits - least - sum(there.map(({ visits }) => visits)), isPeople ? Infinity : freeIn(cells) - heldIn(place, date)));
      // They can be others too, and then they are people as well.
      keep(place, answer, date, Math.min(same, cell.free));
    }
  }

  /** As many of the visits that this answer follows as can be in other rows without saying so. */
  const followedUnlisted = (date: string): number => Math.min(
    sum(codesOf(answer).filter((code) => isFollowed(code) && !named.has(code)).map((code) => kindOn(mark, code, date))),
    sum(others.filter((place) => canHide(laid, place)).map(({ on }) => visitsIn(on.get(date), (code) => code === UNLISTED))));

  for (const place of own) {
    const { row, on } = place;
    // The name of a busy time is a page, a source or a day, so all of it is meant.
    const isWhole = isCrowd(row) || !mark.kinds;
    const isEach = isByKind(answer, row);
    const whole = laterDays(row, lookOf(row), verdict, mark);
    const later = new Map(isPeople && !isWhole ? codesOf(answer).map((code) => [code, laterDays(row, daysOfKind(place, code), verdict, mark)]) : []);
    place.held = place.held.filter((share) => share.answer.verdict === verdict || !isOwn(share.answer, row) || !isOver(share.answer, share.date));
    for (const [date, cells] of on) {
      for (const cell of cells) for (const share of olderIn(cell, other)) {
        const isSame = isOwn(share.answer, row);
        if (isSame ? isOver(share.answer, date) : isEnded(share, place, cell.code)) drop(cell, share, Infinity);
        else if (!isSame && isSeen(date)) drop(cell, share, shared(share, cell.code));
      }
      if (isApart(laid, row, date)) continue;
      const open = cells.filter(({ code }) => !(code === UNLISTED && isEach && canHide(laid, place)));
      /** With `isFirm` also visits that only other answers are about. */
      const give = (cell: Cell, most: number, isFirm: boolean): number => {
        let same = most;
        for (const share of olderIn(cell, verdict)) same -= drop(cell, share, Math.min(same, isOwn(share.answer, row) ? Infinity : shared(share, cell.code)));
        const visits = take(cell, answer, date, most);
        let more = isFirm ? most - visits : 0;
        for (const share of [...olderIn(cell, 'bot'), ...olderIn(cell, 'people')]) more -= drop(cell, share, more);
        return visits + (isFirm ? take(cell, answer, date, most - visits) : 0);
      };
      const giveEach = (most: number, list: Cell[], isFirm: boolean): void => { let more = most; for (const cell of list) more -= give(cell, more, isFirm); };
      if (isPeople) {
        // A report that looks back further shows days before those of an answer. Nobody
        // has said anything about those of a busy time.
        for (const cell of open) {
          const isIn = isSeen(date) ? isWhole || codes.has(cell.code)
            : date < mark.from ? !isCrowd(row) && (isWhole || codes.has(cell.code)) : isWhole ? whole.has(date) : later.get(cell.code ?? '')?.has(date);
          if (isIn) give(cell, cell.visits, true);
        }
        // Those that can be of its own kinds are kept from being a bot anyway.
        const isLast = ({ code }: Cell) => Number(code === UNLISTED && canHide(laid, place));
        if (!isWhole && isSeen(date)) giveEach(onDay(mark.rest, mark, date), open.filter(({ code }) => !codes.has(code)).sort((a, b) => isLast(a) - isLast(b)), true);
      } else if (isSeen(date)) {
        // Its own kinds first. In a busy time the others can be those that it does not name now.
        let most = shownOn(mark, date) - (isEach || goesOn(row) ? 0 : (followed.get(date) ?? 0) + followedUnlisted(date));
        for (const cell of open) if (isEach ? isFollowed(cell.code) : codes.has(cell.code)) most -= give(cell, Math.min(most, kindOn(mark, cell.code, date)), true);
        giveEach(isEach ? onDay(mark.rest, mark, date) : most, isEach ? open.filter(({ code }) => !codes.has(code)) : open, false);
      }
      // A device that goes on gets more visits than the person saw.
      if (!isPeople && goesOn(row) && (isSeen(date) || whole.has(date))) giveEach(freeIn(cells) - heldIn(place, date), open, false);
    }
  }

  // What "a bot" showed counts once, for the newest answer that can be about it.
  for (const old of older) for (const code of old.verdict === 'bot' ? codesOf(old) : []) for (const [back] of (mark.shown ?? []).entries()) {
    if (isPeople ? !codes.has(code) : !isFollowed(code)) break;
    const date = dayBefore(mark.to, back);
    const key = `${code}|${date}`;
    let more = Math.min(inBoth(old, answer, code, date) - (known.get(`${key}|${old.id}`) ?? 0), kindOn(mark, code, date) - (known.get(key) ?? 0));
    // What was still in its own row then is none of this answer's.
    const still = stoodOn(answer, mark, old.name, code, date);
    for (const { row, on } of more > 0 ? places : []) for (const cell of on.get(date) ?? []) for (const share of cell.taken) {
      const isMine = isOwn(old, row);
      if (share.answer === old) more -= count(code, share, release(cell, share, Math.min(more, cell.code === code ? share.visits - (isMine && still < Infinity ? still : 0) : isMine ? looseIn(share, cell.code) : 0)));
    }
  }
}

/**
 * No report says which page a device opened. So when visits that somebody called real
 * people are in none of their rows any more, they can be in a row that has grown since
 * then, or among those of their own row that have no name now. As many of these must
 * not count as a bot, until the person answers about that row.
 */
function hold(laid: Laid): void {
  const { answer, mark, older, places, own, others, named } = laid;
  const { name, verdict } = answer;
  const codes = new Set<string | null>(codesOf(answer));
  const unnumbered = unnumberedIn(mark);

  // A kind is not listed any more once no row has enough of it. So the visits of no
  // listed kind can be of these people. Of each kind a row has fewer than it takes to be
  // listed, and those that stood beside the answered row are not meant.
  const unlisted = codesOf(answer).filter((code) => !named.has(code));
  const hidden = places.filter((place) => canHide(laid, place));
  const until = lastOf(laid, UNLISTED, hidden.filter((place) => unlisted.some((code) => !besideOf(answer, place.name, code))));
  const mostHidden = (place: string, code: string, date: string, few: number): number => (date > mark.to && besideOf(answer, place, code) ? 0
    : Math.max(0, Math.min(few, LEAST_KIND_VISITS - 1) - stoodOn(answer, mark, place, code, date)));
  for (const place of hidden) {
    const isMine = own.includes(place);
    const isLost = isMine && ![...place.on.values()].flat().some(({ taken }) => taken.some((share) => share.answer === answer && share.visits > 0));
    for (const [date, cells] of place.on) {
      // In their own row these people hold also after a break.
      if (isMine ? isApart(laid, place.row, date) : date > until) continue;
      const known = place.hidden.get(date) ?? new Map<string, number>();
      const few = cells.filter(({ code }) => code === UNLISTED);
      const all = new Map(known);
      for (const code of unlisted) all.set(code, Math.max(known.get(code) ?? 0, mostHidden(place.name, code, date, visitsIn(few))));
      const most = (kinds: ReadonlyMap<string, number>) => Math.min(openIn(few), sum([...kinds.values()]));
      keep(place, answer, date, isLost ? openIn(cells) : most(all) - most(known));
      place.hidden.set(date, all);
    }
  }

  const isAboutDevice = name.startsWith('device:');
  const canBeBot = ({ row }: Place) => row.verdict === 'bot' ||
    older.some((old) => old.verdict === 'bot' && (isOwn(old, row) || row.kinds?.some(({ code }) => codesOf(old).includes(code))));
  for (const [back] of (mark.shown ?? []).entries()) {
    const date = dayBefore(mark.to, back);
    const inOwn = (is: (code: string | null) => boolean) => sum(own.map(({ on }) => visitsIn(on.get(date), is)));
    const gone = codesOf(answer).filter((code) => !unnumbered.includes(code)).map((code) => kindOn(mark, code, date) - inOwn((one) => one === code) -
      sum(others.map(({ name: place, on }) => Math.max(0, visitsIn(on.get(date), (one) => one === code) - stoodOn(answer, mark, place, code, date)))));
    const hadUnnamed = mark.kinds ? onDay(mark.rest, mark, date) : shownOn(mark, date);
    gone.push(hadUnnamed - inOwn((code) => code !== null && !codes.has(code) && !(code === UNLISTED && unlisted.length > 0)), kindsOn(mark, unnumbered, date) - inOwn((code) => code !== null && unnumbered.includes(code)));
    const missing = sum(gone.map((visits) => Math.max(0, visits)));
    // Those of an older answer can be the same, and are held already.
    const again = older.filter((old) => old.verdict === verdict).map((old) => Math.min(
      sum(places.flatMap(({ held }) => held.filter((share) => share.answer === old && share.date === date).map(({ visits }) => visits))),
      old.name === name ? Infinity : sum(codesOf(answer).map((code) => inBoth(old, answer, code, date)))));
    const most = missing - Math.max(0, ...again);
    // Only one row with the name of the answer can have this day.
    for (const place of own) keep(place, answer, date, Math.min(most, openIn(place.on.get(date)?.filter(({ code }) => code === null))));
    let lost = Math.min(missing - inOwn((code) => code === null), most);
    if (lost <= 0) continue;
    const rows = others.filter(canBeBot).map((place) => {
      const cells = place.on.get(date) ?? [];
      const can = cells.filter(({ code }) => isDevice(place.row) !== isAboutDevice || code === null || unnumbered.includes(code) || (hadUnnamed > 0 && !codes.has(code)));
      const grown = visitsIn(cells) - onDay(mark.near?.find(({ code }) => code === botCode(place.name))?.shown, mark, date);
      return { place, can, grown };
    }).filter(({ can, grown }) => can.length > 0 && grown > 0)
      .sort((a, b) => Number(b.place.row.verdict === 'bot') - Number(a.place.row.verdict === 'bot') || b.grown - a.grown || a.place.row.id.localeCompare(b.place.row.id));
    for (const { place, can, grown } of rows) lost -= keep(place, answer, date, Math.min(lost, grown, openIn(can), openIn(place.on.get(date)) - heldIn(place, date)));
  }
}

const PARTS = ['bots', 'unclear', 'people', 'notChecked'] as const;
type Parts = Record<typeof PARTS[number], number>;

/** Where a day counts the visits of a group or a crowd. */
function partsOf(verdict: BotVerdict, { visits, unclear = 0, notChecked = 0, people = 0, bots = 0 }: { visits: number } & Partial<Parts>): Parts {
  const rest = visits - unclear - notChecked - people - bots;
  return { bots: bots + (verdict === 'bot' ? rest : 0), unclear: unclear + (verdict === 'unclear' ? rest : 0), people: people + (verdict === 'people' ? rest : 0), notChecked };
}
/** Only the parts that have any visits. */
const someOf = (parts: Partial<Parts>): Partial<Parts> => Object.fromEntries(Object.entries(parts).filter(([, visits]) => visits > 0));

/** What the answers together say about a row. */
interface Word {
  /** The one that says what the row is, if any does. */
  word: Answer | undefined;
  /** Notice calls it a bot and the person agrees, so that is true of visits that the
   * answer does not cover too. */
  isAgreed: boolean;
  on: (date: string, verdict: 'bot' | 'people') => number;
  /** Visits that can be real people's, in a row that Notice calls a bot. */
  heldOn: (date: string) => number;
  isTouched: boolean;
  more: Pick<BotGroup, 'outdatedCorrection' | 'earlierAnswers' | 'onlyHere' | 'answeredAs'>;
}

/** As many of the visits of these days as no answer decides and a new one would leave
 * out too, because they do not fit into its note. */
function withoutRoom({ row, on }: Pick<Place, 'row' | 'on'>, { verdict, ...own }: Answer, dates: readonly string[], report: BotReport): number {
  const whole = markOf(row, report, verdict);
  if (!whole) return 0;
  const mark = fitBotMark(whole);
  const unnumbered = isByKind({ ...own, verdict, mark }, row) ? unnumberedIn(mark) : [];
  const isCut = (date: string) => daysFrom(date, mark.to) >= (mark.shown?.length ?? 0);
  return sum(dates.map((date) => freeIn(on.get(date)?.filter(({ code }) => isCut(date) || (code !== null && unnumbered.includes(code))))));
}

function wordOn(place: Place, answers: readonly Answer[], report: BotReport): Word {
  const { row, on } = place;
  const cells = [...on.values()].flat();
  const shares = cells.flatMap((cell) => cell.taken);
  const taken = shares.filter(({ visits }) => visits > 0);
  const own = answers.find((answer) => isOwn(answer, row));
  const takenBy = (answer: Answer) => sum(taken.filter((share) => share.answer === answer).map(({ visits }) => visits));
  const [newest] = answers.filter((answer) => takenBy(answer) > 0);
  const isAll = newest && freeIn(cells) === 0 && taken.every(({ answer }) => answer.verdict === newest.verdict) ? newest : undefined;
  const isSame = own?.verdict === 'bot' && row.verdict === 'bot';
  // Also when all its people can be a bot by now.
  const word = own && (takenBy(own) > 0 || (own.verdict === 'people' && shares.some(({ answer }) => answer === own))) ? own : isAll ?? (isSame ? own : undefined);
  const isAgreed = isSame && word === own;
  const heldOn = (date: string) => (row.verdict === 'bot' ? heldIn(place, date) : 0);

  const open = isAgreed ? [] : [...on].map(([date, list]) => ({ date, visits: freeIn(list) })).filter(({ visits }) => visits > 0).sort((a, b) => a.date.localeCompare(b.date));
  const [first] = open;
  const last = open[open.length - 1];
  const visits = sum(open.map((day) => day.visits));
  const isTold = own && first && last && (word === own || !word) && (visits >= LATER.askAgain || (own.verdict === 'bot' && goesOn(row)));
  const { mark } = own ?? {};
  const unnumbered = mark ? unnumberedIn(mark) : [];
  const isEach = own !== undefined && isByKind(own, row);
  // The row can have fewer days and kinds than it had then, so room is measured with an
  // answer that somebody gives now.
  const noRoom = isTold ? withoutRoom({ row, on }, own, open.map(({ date }) => date), report) : 0;
  const onlyHere = mark ? (mark.unnamed ?? 0) + (isEach ? 0 : sum((mark.shown ?? []).map((_, back) => kindsOn(mark, unnumbered, dayBefore(mark.to, back))))) : 0;
  const unsure = new Map<Answer, number>();
  for (const date of on.keys()) {
    let left = heldOn(date);
    for (const share of place.held.filter((one) => one.date === date)) {
      const count = Math.min(left, share.visits);
      left -= count;
      if (count > 0) unsure.set(share.answer, (unsure.get(share.answer) ?? 0) + count);
    }
  }
  // What the row itself says needs no second sentence.
  const earlier = answers.filter((answer) => answer !== word && answer.verdict !== word?.verdict).map((answer): BotEarlierAnswer =>
    ({ id: answer.id, verdict: answer.verdict, visits: takenBy(answer), ...(unsure.has(answer) ? { unsure: unsure.get(answer) ?? 0 } : {}) }))
    .filter((answer) => answer.visits > 0 || answer.unsure);
  const told = word ?? own;
  return {
    word, isAgreed, heldOn, isTouched: taken.length > 0 || unsure.size > 0 || word !== undefined,
    on: (date, verdict) => sum(taken.filter((share) => share.date === date && share.answer.verdict === verdict).map((share) => share.visits)),
    more: {
      ...(told ? { answeredAs: told.id } : {}),
      ...(isTold ? { outdatedCorrection: { verdict: own.verdict, from: first.date, visits, ...(noRoom > 0 ? { noRoom } : {}) } } : {}),
      ...(earlier.length > 0 ? { earlierAnswers: earlier } : {}),
      ...(word && word === own && onlyHere >= LATER.askAgain ? { onlyHere } : {}),
    },
  };
}

/**
 * The report as a person corrected it. Their word replaces Notice's in every
 * number. Pure, so leaving a correction out is the undo.
 *
 * Every visit is in one group or crowd at most, and each says where the day counts
 * its visits. So an answer moves exactly the visits that it is about, and two answers
 * never decide the same one. What an answer about a group does not cover is unclear,
 * and of a crowd it stays where it was. In any other row the rest stays what Notice
 * calls it.
 */
export function applyBotCorrections(report: BotReport, corrections: readonly BotCorrection[]): BotReport {
  if (corrections.length === 0) return report;
  const answers = answersOf(report, corrections);
  const places = new Map(placesOf(report, answers).map((place) => [place.row, place]));
  const wanted = new Map<string, 'bot' | 'people'>();
  let isMoved = false;
  // No report says which visits were Direct on a day, so what an answer covers is
  // the least that can be.
  const directBy = (apart: number, direct: BotGroup['direct']): BotGroup['direct'] =>
    (apart === 0 ? direct : { visits: Math.max(0, direct.visits - apart), engaged: null });
  /** The same of the bots in a row that is none as a whole. */
  const botsBy = (verdict: BotVerdict, { direct }: Row, now: readonly { visits?: number; extra?: number; bots?: number }[]): Pick<BotGroup, 'directBots'> => {
    const bots = sum(now.map((day) => day.bots ?? 0));
    if (verdict === 'bot' || bots === 0) return {};
    const least = direct.visits - (sum(now.map((day) => day.visits ?? day.extra ?? 0)) - bots);
    return least > 0 ? { directBots: least } : {};
  };
  const days = new Map(report.days.map((day) => [day.date, { ...day }]));
  /** `fromPages`: the page report found these visits, and not their device. */
  const move = (date: string, was: Parts, now: Parts, fromPages: boolean) => {
    const day = days.get(date);
    if (!day) return;
    for (const part of PARTS) if (now[part] !== was[part]) { day[part] = Math.max(0, (day[part] ?? 0) + now[part] - was[part]); isMoved = true; }
    if (fromPages && now.bots > 0 && day.basis === 'devices') day.botsFromPages = (day.botsFromPages ?? 0) + now.bots;
  };
  const groups = report.groups.map((group): BotGroup => {
    const place = places.get(group);
    if (!place) return group;
    const { word, isAgreed, on, heldOn, isTouched, more } = wordOn(place, answers, report);
    if (!isTouched) return { ...group, ...more };
    const verdict = word?.verdict ?? group.verdict;
    if (word) wanted.set(group.id, word.verdict);
    const isBot = group.verdict === 'bot';
    let apart = 0;
    const groupDays = group.days.map((day): BotGroupDay => {
      const { notChecked = 0, unclear, ...rest } = day;
      const [people, bots, held] = [on(day.date, 'people'), on(day.date, 'bot'), heldOn(day.date)];
      const open = day.visits - people - bots;
      const left = Math.min(open, isAgreed ? held : word || !isBot ? open : unclear + notChecked + held);
      const unchecked = Math.min(notChecked, left);
      const after = { ...rest, unclear: left - unchecked, ...someOf({ notChecked: unchecked, ...(verdict === 'people' ? {} : { people }), ...(verdict === 'unclear' || verdict === 'people' ? { bots } : {}) }) };
      apart += (verdict === 'people' ? 0 : people) + (verdict === 'bot' ? 0 : bots) + (word ? left : Math.min(left, held));
      move(day.date, partsOf(group.verdict, day), partsOf(verdict, after), group.kind === 'page-crawl');
      return after;
    });
    const isMixed = verdict === 'bot' && groupDays.some((day, index) => day.people || (heldOn(day.date) > 0 && day.unclear > (group.days[index]?.unclear ?? 0)));
    const row = { ...group, ...more, days: groupDays, direct: directBy(apart, group.direct), ...botsBy(verdict, group, groupDays), ...(isMixed ? { fix: NO_FIX_BESIDE_PEOPLE } : {}) };
    if (word) {
      return {
        ...row, verdict, certainty: null, leaning: null, corrected: { from: group.verdict },
        ...(isMixed ? {} : { fix: verdict === 'bot' ? group.fixIfBot ?? group.fix : NO_FIX_FOR_PEOPLE }),
      };
    }
    if (isBot && !groupDays.some((day) => certain(day) > 0)) {
      const decided = sum(groupDays.map((day) => (day.people ?? 0) + (day.bots ?? 0)));
      return { ...row, direct: directBy(decided, group.direct), verdict: 'unclear', certainty: null, leaning: 'bot', why: `${group.why} ${CAN_BE_PEOPLE}`, couldBeBot: group.why, couldBePeople: CAN_BE_PEOPLE };
    }
    return isMixed ? { ...row, certainty: group.certainty && 'medium' } : row;
  });
  const crowds = report.crowds.map((crowd): BotCrowd => {
    const place = places.get(crowd);
    if (!place) return crowd;
    const { word, on, isTouched, more } = wordOn(place, answers, report);
    if (!isTouched) return { ...crowd, ...more };
    const verdict = word?.verdict ?? crowd.verdict;
    if (word) wanted.set(crowd.id, word.verdict);
    let apart = 0;
    const crowdDays = crowd.days.map((day): BotCrowd['days'][number] => {
      const { date, extra, notChecked = 0 } = day;
      const was = partsOf('people', { ...day, visits: extra });
      const [people, bots] = [on(date, 'people'), on(date, 'bot')];
      const open = extra - people - bots;
      // What is left stays where it was, those who count as people before others.
      const stay = Math.min(open, was.people);
      const unchecked = Math.min(open - stay, notChecked);
      const after = { date, extra, ...someOf({ unclear: open - stay - unchecked, notChecked: unchecked, ...(verdict === 'bot' ? { people: people + stay } : { bots }) }) };
      apart += word ? extra - (verdict === 'bot' ? bots : people) : people + bots;
      move(date, was, partsOf(verdict === 'bot' ? 'bot' : 'people', { ...after, visits: extra }), true);
      return after;
    });
    return {
      ...crowd, ...more, days: crowdDays, direct: directBy(apart, crowd.direct), ...botsBy(verdict, crowd, crowdDays),
      ...(word ? { verdict, certainty: null, leaning: null, corrected: { from: crowd.verdict } } : {}),
    };
  });
  const corrected = { ...report, days: report.days.map((day) => days.get(day.date) ?? day), groups, crowds };
  if (wanted.size === 0 && !isMoved) return corrected;
  // A sentence about a burst counts every bot of its days, so any correction can
  // change it.
  const bursts = burstNotes(corrected);
  const kept = report.notes.filter((note) => note.kind !== 'bot-burst' &&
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
export const GONE_SHARE = 0.05;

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
  const botsOf = (item: Row) => (item.verdict === 'bot' ? item.direct.visits : item.directBots ?? 0);
  const bots = [...report.groups, ...report.crowds].filter((item) => botsOf(item) > 0);
  const total = (list: typeof bots) => sum(list.map(botsOf));
  const botVisits = total(bots.filter(isDevice));
  // The page report can count more extra visits than its day has in the device
  // report. The days hold what was there, and no finding may say more than they.
  const fromPages = Math.min(total(bots) - botVisits, sum(report.days.map((day) => day.botsFromPages ?? (day.basis === 'pages' ? day.bots ?? 0 : 0))));
  const botEngaged = bots.filter(isDevice).reduce((all: number | null, { direct: { engaged } }) => (all === null || engaged === null ? null : all + engaged), 0);
  const rest = direct.visits - botVisits;
  return {
    from: direct.from,
    to: direct.to,
    visits: direct.visits,
    bots: botVisits + fromPages,
    botsFromPages: fromPages,
    botGroups: bots.length,
    botDays: [...new Set(bots.flatMap((item) => item.days.filter((day) => (item.verdict !== 'bot' ? day.bots ?? 0 : 'extra' in day ? day.extra : certain(day)) > 0).map((day) => day.date)))].sort(),
    unclear: sum(report.groups.filter((group) => group.verdict === 'unclear').map((group) => group.direct.visits)) + unclearInCrowds(report.crowds),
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
