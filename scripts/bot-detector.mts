// Bot Detector: which visits are people, which look automated, and which nobody
// can tell, from the GA4 reports a panel is built from.
//
// A wrong "bot" label costs a site owner real visitors, so a missed bot is the
// smaller mistake. Volume, one device, one popular page, low engagement, a
// missing source, an old browser, one page per visit, many rare pages: people
// produce each of them, and all of them together (an exam, a library, codes on
// the objects of a museum). They make a group `unclear`, and say which way it
// leans.
//
// `bot` needs evidence that people do not produce:
//   1. One phone-size screen that names three systems or more, each with a
//      changing mix of old browser versions, all of them shortened.
//   2. One rare screen on which twelve or more shortened versions come in a week,
//      none of them in half of the visits, and on which nobody reads.
//   3. A square screen in a size that is not known to be sold, or one taller than
//      any monitor, on which nobody reads and which hardly ever opens a page twice
//      on a site whose visitors keep coming to the same pages.
// GA4's remainder row is `notChecked`, which is neither.
//
// Every other finding that says something about bots reads this report.

import type {
  BotCertainty, BotCrowd, BotDay, BotEvidence, BotFix, BotGroup, BotGroupDay, BotGroupPages, BotGroupState,
  BotLeaning, BotNote, BotReport,
} from '../packages/contract/src/bot-detector.mts';
import { BOT_MIN_VISITS_FOR_SHARE } from '../packages/contract/src/bot-detector.mts';
import { GONE_DAYS, burstNotes, describeSections, formatCount, listed } from '../packages/contract/src/bot-bursts.mts';
import {
  VisitorPages, cleanBrowser, cleanChannel, cleanLanguage, cleanSource, cleanSystem, cleanVersion, codeOf, nameId,
} from './visitor-text.mts';

// ---------------------------------------------------------------------------
// Thresholds
// ---------------------------------------------------------------------------

/** Under 20 visits one visitor moves a rate by five points or more, so nothing
 * smaller is called a bot. On a small site odd visits therefore stay unclear. */
const MIN_BOT_VISITS = 20;
/** Under 50 visits a verdict is never "high": a rate is good to about 14 points. */
const MIN_HIGH_CERTAINTY_VISITS = 50;
/** An ordinary device needs more: at 100 visits a rate is good to ten points. */
const MIN_ORDINARY_VISITS = 100;
/** At most one visit in twenty opened a second page. Visitors of one page still
 * reload it or follow a link more often than that. */
const ONE_PAGE_PER_VISIT = 1.05;
/** One reader who stays a minute among twenty visits already makes 3 seconds. */
const NOBODY_READ_SECONDS = 3;
/** Links opened inside messaging apps, where GA4 loses most reading time, still
 * leave about a quarter of the visits engaged. */
const NOBODY_READ_ENGAGED = 0.2;
/** GA4 counts a visit as engaged after ten seconds, which a program can wait. A
 * part of the group that also opens more pages reads like people. */
const READS = { engaged: 0.3, pagesPerVisit: 1.3 };
/** A part of a group in which every second visit was engaged. It clears a group
 * of everything but the evidence that people do not produce. */
const STAYED = 0.5;
/** Fewer visits from known sources than this say nothing about what is usual. */
const MIN_KNOWN_VISITS = 50;
/** A shortened version is odd only where at most one known visitor in ten has
 * one. Some privacy browsers report it too, and some sites attract them. */
const SHORT_VERSION_USUAL = 0.1;
/** A version at most one known visitor in fifty has is not in normal use here. */
const RARE_VERSION_SHARE = 0.02;
/** A version is behind when three in four known visits have a newer one. It is
 * counted over all older versions together, so one visitor more or less with the
 * same version does not decide it. */
const BEHIND = 0.25;
/** A group is described by a version only when nearly all of it has one. */
const NEARLY_ALL = 0.8;
/** One phone-size screen that names three systems, each in a tenth of its visits
 * and at least ten times. A phone's browser can name two: its own, and a
 * computer's for "desktop site". People who set this screen by hand have the
 * version of their computers, which is one, or two while an update spreads. So
 * each system must show three versions, and none in more than three quarters, and
 * most of them must be old here: in a normal week most people have the newest.
 *
 * Two such systems are enough when one is iOS, and the third then needs old
 * versions only. Chromium's documentation says that it does not shorten the
 * version on Apple's phones, so no iPhone is behind those visits. */
const MANY_SYSTEMS = { systems: 3, withIos: 2, share: 0.1, visits: 10, versions: 3, versionShare: 0.05, topVersion: 0.75, old: 0.5 };
/** Twelve versions are at least half a year of browser releases. Machines that
 * nobody updates, such as the displays of a chain of shops, have a few. */
const MANY_VERSIONS = { visits: 50, versions: 12, topVersion: 0.5 };
/** Both are looked for within a week: over months people have many versions. */
const WEEK = 7;
/** Known sources in at most one visit in twenty with the same screen. */
const NO_SOURCE_SHARE = 0.95;
/** A screen that at most one known visitor in 200 has, where at least 200 are
 * known. A crowd with odd browsers has the usual screens too. */
const RARE_SCREEN = { share: 0.005, minKnown: 200 };
/** Phones are up to 500 wide and one and a half to two and a half times as tall.
 * Bar-shaped shop displays have 480 x 1920 or 360 x 1920 when they stand upright. */
const PHONE_SCREEN = { maxWidth: 500, minTall: 1.5, maxTall: 2.5 };
/** The square monitor for offices that is on sale has 1920 x 1920, and Windows
 * reports less when it enlarges its text by 125%, 150%, 175% or 200%. */
const SOLD_SQUARES = new Set([1920, 1536, 1280, 1097, 960]);
/** An 8K monitor on its side is 7,680 tall. */
const PAGE_LONG_HEIGHT = 8000;
/** Of 100 visits, a machine that walks through a site opens at least 90 different
 * pages. People do that too where everybody looks something up, so it counts only
 * on a site where 100 known visitors open at most 75. With 50 to 99 visits both
 * are measured on 50. */
const SPREAD = { sample: 100, smallSample: 50, machine: 0.9, people: 0.75 };
/** Few pages: under half of the visits went to a page of their own. */
const FEW_PAGES = 0.5;
/** A screen's pages belong to a group that makes four fifths of its visits. */
const SCREEN_IS_THE_GROUP = 0.8;
/** Two reports count the same visits when they agree to within a quarter. */
const REPORTS_AGREE = 1.25;
/** Visits without a page view: under one view in two visits. */
const NO_PAGE_VIEWS = 0.5;
/** Another group goes on for one that ended when it makes half of its visits. */
const TAKES_OVER = 0.5;

/** A page crawl. A page is usually quiet when it got a visit without a known
 * source on at most one other day in ten; at least a week of other days says
 * what is usual. 200 extra pages is more than a newsletter or a post links to,
 * three times the usual number is outside a normal week, and a page that people
 * share collects far more than three visits. Under about 200 pages a site can
 * never show it. */
const CRAWL = { quietDays: 0.1, minReferenceDays: 7, minPages: 200, timesUsual: 3, visitsPerPage: 3, visitsOnDay: 10 };
/** A part of the site that got half of a crawl names it. */
const MAIN_PART = 0.5;
/** A group's size and the crawl's extra visits fit from half to one and a half. */
const SIZES_FIT = { from: 0.5, to: 1.5 };

/** A busy day has half as many visits again as the middle day, and bots made less
 * than a fifth of the rise. */
const BUSY = { timesUsual: 1.5, extra: 100, automated: 0.2 };
/** One page or source: five times its usual day, and a tenth of the whole day. */
const PEAK = { timesUsual: 5, extra: 100, dayShare: 0.1 };
/** What crowds of people do. Any one of these alone could be a bot. */
const PEOPLE_SIGNS = { knownSource: 0.6, engaged: 0.5, pagesPerVisit: 1.2, devices: 5, topDevice: 0.5, needed: 2 };

/** A rule may match one other visit for each hundred of the group. */
const WRONGLY_AFFECTED = 0.01;


/** Groups in the report. Bots are what the owner acts on, so they get the room. */
const LISTED = { bot: 40, unclear: 20, crowds: 20, examples: 5, sections: 5, technical: 8 };

const DEVICES = 'Google Analytics visitors by device';
const LANDINGS = 'Google Analytics visitors by landing page and screen';
const ACQUISITION = 'Google Analytics landing pages by source';
const POSTHOG = 'PostHog daily visits';

// ---------------------------------------------------------------------------
// Reading rows
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : value === null || value === undefined ? '' : String(value);
}

function count(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

const isTrue = (value: unknown): boolean => value === true || value === 'true' || value === 1 || value === '1';
const isRemainder = (row: Row): boolean => row.row_grain === 'remainder';

/** GA4's words for a value it does not have. `(other)` adds up many values. */
const UNKNOWN_VALUES = new Set(['', '(not set)', '(other)', '(data not available)', '(remaining rows)', 'unassigned']);
const isKnown = (value: string): boolean => !UNKNOWN_VALUES.has(value.toLowerCase());
const hasSource = (channel: string): boolean => isKnown(channel) && channel.toLowerCase() !== 'direct';

/** What a set of visits did. A figure is null once one row does not state it. */
interface Totals { visits: number; engaged: number | null; views: number | null; seconds: number | null }

const noVisits = (): Totals => ({ visits: 0, engaged: 0, views: 0, seconds: 0 });
const plus = (left: number | null, right: number | null) => (left === null || right === null ? null : left + right);

function add(totals: Totals, row: Totals): Totals {
  totals.visits += row.visits;
  totals.engaged = plus(totals.engaged, row.engaged);
  totals.views = plus(totals.views, row.views);
  totals.seconds = plus(totals.seconds, row.seconds);
  return totals;
}

const totalsOf = (rows: Totals[]): Totals => rows.reduce(add, noVisits());
const per = (value: number | null, visits: number): number | null => (value === null || visits === 0 ? null : value / visits);
const engagedShare = (totals: Totals) => per(totals.engaged, totals.visits);
const pagesPerVisit = (totals: Totals) => per(totals.views, totals.visits);
const secondsPerVisit = (totals: Totals) => per(totals.seconds, totals.visits);

interface DeviceRow extends Totals {
  date: string;
  /** Names as they may be shown, and as they are told apart. */
  browser: string;
  browserId: string;
  os: string;
  osId: string;
  version: string;
  language: string;
  screen: string;
  width: number;
  height: number;
  channel: string;
  sourced: boolean;
  provisional: boolean;
}

/** `page` is a number from `VisitorPages`: no address travels with a row. */
interface LandingRow extends Totals {
  date: string;
  page: number;
  screen: string;
  sourced: boolean;
}

interface AcquisitionRow {
  date: string;
  page: number;
  channel: string;
  /** The first half of GA4's "source / medium", unchanged. Only for comparing. */
  source: string;
  sourced: boolean;
  visits: number;
  engaged: number | null;
}

function measured(row: Row): Totals | null {
  const visits = count(row.sessions);
  return visits === null || visits === 0 ? null : {
    visits,
    engaged: count(row.engagedSessions),
    views: count(row.screenPageViews),
    seconds: count(row.userEngagementDuration),
  };
}

function screenSize(screen: string): { width: number; height: number } | null {
  const match = /^(\d+)x(\d+)$/.exec(screen);
  return match ? { width: Number(match[1]), height: Number(match[2]) } : null;
}

interface DayMarks {
  provisional: boolean;
  truncated: boolean;
  visits: number;
  /** Visits in rows that do not describe a device. */
  undescribed: number;
  /** The smallest listed row when the report cut the rest off, or null. */
  cutoff: number | null;
}

function dayMarks(rows: Row[], describes: (row: Row) => boolean): Map<string, DayMarks> {
  const days = new Map<string, DayMarks>();
  const smallest = new Map<string, number>();
  const cut = new Set<string>();
  for (const row of rows) {
    const date = text(row.report_date);
    const visits = count(row.sessions);
    if (!date || visits === null) continue;
    const day = days.get(date) ?? { provisional: false, truncated: false, visits: 0, undescribed: 0, cutoff: null };
    day.provisional ||= isTrue(row.provisional);
    day.truncated ||= isTrue(row.provider_truncated);
    day.visits += visits;
    if (!describes(row)) day.undescribed += visits;
    if (isRemainder(row)) cut.add(date);
    else smallest.set(date, Math.min(smallest.get(date) ?? Infinity, visits));
    days.set(date, day);
  }
  for (const date of cut) {
    const day = days.get(date);
    if (day) day.cutoff = smallest.get(date) ?? null;
  }
  return days;
}

function readDevices(rows: Row[]): DeviceRow[] {
  return rows.flatMap((row) => {
    const totals = measured(row);
    const size = screenSize(text(row.screenResolution));
    if (!totals || !size || !describesDevice(row)) return [];
    const [browser, os, channel] = [text(row.browser), text(row.operatingSystem), text(row.sessionDefaultChannelGroup)];
    return [{
      ...totals, ...size,
      date: text(row.report_date), browser: cleanBrowser(browser), browserId: nameId(cleanBrowser(browser), browser),
      os: cleanSystem(os), osId: nameId(cleanSystem(os), os), version: cleanVersion(text(row.browserVersion)),
      language: cleanLanguage(text(row.languageCode)), screen: `${size.width}x${size.height}`,
      channel: cleanChannel(channel), sourced: hasSource(channel), provisional: isTrue(row.provisional),
    }];
  });
}

/** Without a browser, a system or a screen there is nothing to look into. */
function describesDevice(row: Row): boolean {
  return !isRemainder(row) && isKnown(text(row.browser)) && isKnown(text(row.operatingSystem)) &&
    screenSize(text(row.screenResolution)) !== null;
}

function readLandings(rows: Row[], pages: VisitorPages): LandingRow[] {
  return rows.flatMap((row) => {
    const totals = measured(row);
    const size = screenSize(text(row.screenResolution));
    return !totals || isRemainder(row) ? [] : [{
      ...totals, date: text(row.report_date), page: pages.numberOf(text(row.landingPage)),
      screen: size ? `${size.width}x${size.height}` : '(not set)', sourced: hasSource(text(row.sessionDefaultChannelGroup)),
    }];
  });
}

/** This report has neither page views nor reading time, only engaged visits. */
function readAcquisition(rows: Row[], pages: VisitorPages): AcquisitionRow[] {
  return rows.flatMap((row) => {
    const visits = count(row.sessions);
    if (visits === null || visits === 0 || !text(row.report_date)) return [];
    const channel = text(row.sessionDefaultChannelGroup);
    return [{
      visits, channel: cleanChannel(channel), date: text(row.report_date), page: pages.numberOf(text(row.landingPage)),
      source: text(row.sessionSourceMedium).split(' / ')[0]?.trim() ?? '', sourced: hasSource(channel), engaged: count(row.engagedSessions),
    }];
  });
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** At least one item, so its first one exists. */
type Some<T> = [T, ...T[]];
const some = <T,>(items: T[]): Some<T> | null => (items.length > 0 ? items as Some<T> : null);

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, Some<T>> {
  const groups = new Map<string, Some<T>>();
  for (const item of items) {
    const at = key(item);
    const group = groups.get(at);
    if (group) group.push(item);
    else groups.set(at, [item]);
  }
  return groups;
}

const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0);
const visitsOf = (rows: { visits: number }[]): number => sum(rows.map((row) => row.visits));

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] ?? 0;
  return sorted.length % 2 === 1 ? upper : ((sorted[middle - 1] ?? upper) + upper) / 2;
}

/** Visits by a value, largest first. */
function ranked<T extends { visits: number }>(rows: T[], key: (row: T) => string): [string, number][] {
  const totals = new Map<string, number>();
  for (const row of rows) totals.set(key(row), (totals.get(key(row)) ?? 0) + row.visits);
  return [...totals].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]));
}

const formatShare = (value: number): string =>
  value > 0 && value < 0.1 ? `${(value * 100).toFixed(1)}%` : `${Math.round(value * 100)}%`;
const formatScreen = (screen: string): string => screen.replace('x', ' × ');
const plural = (value: number, noun: string): string => `${formatCount(value)} ${noun}${Math.round(value) === 1 ? '' : 's'}`;

function formatDay(date: string): string {
  const parsed = new Date(`${date}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) ? date
    : parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

const formatDays = (from: string, to: string): string => (from === to ? formatDay(from) : `${formatDay(from)} to ${formatDay(to)}`);

const SYSTEM_NAMES: Record<string, string> = {
  Windows: 'a Windows computer', Macintosh: 'a Mac', Linux: 'a Linux computer', iOS: 'an iPhone or iPad', Android: 'an Android device', 'Chrome OS': 'a Chromebook',
};
const systemName = (os: string): string => SYSTEM_NAMES[os] ?? `a ${os} device`;

const dayAfter = (date: string, days: number): string =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// What a device says about itself
// ---------------------------------------------------------------------------

const COMPUTERS = new Set(['Windows', 'Macintosh', 'Linux', 'Chrome OS']);
/** Browsers that say they are a computer when a phone asks for the desktop site
 * only ever claim a Mac or Linux. */
const NEVER_A_PHONE = new Set(['Windows', 'Chrome OS']);
/** They send a full version unless something hides it. */
const CHROMIUM = new Set(['Chrome', 'Edge', 'Opera']);

type Contradiction = 'phone-screen' | 'square-screen' | 'page-long-screen';

const isPhoneScreen = ({ width, height }: { width: number; height: number }): boolean =>
  width > 0 && width <= PHONE_SCREEN.maxWidth && height >= width * PHONE_SCREEN.minTall && height <= width * PHONE_SCREEN.maxTall;

/** The way a device contradicts itself, or null. Each one also has an honest
 * explanation, so none of them makes a bot alone:
 *   - a phone's screen on Windows: the phone view of the developer tools;
 *   - a square screen: EIZO sold a 1920 x 1920 monitor, and kiosks have them;
 *   - a page-long screen: a tool that takes pictures of whole pages.
 * What is left out on purpose: an iPad says it is a Mac, and reports sizes such
 * as 1080 x 678 in a window; a phone that asks for the desktop site says Mac or
 * Linux; Firefox can report its window; and 800 x 600 is the size of many old
 * remote desktops as well as of browsers without a window. */
function contradiction(row: { os: string; browser: string; width: number; height: number }): Contradiction | null {
  if (row.width === 0 || row.height === 0) return null;
  if (row.height >= PAGE_LONG_HEIGHT) return 'page-long-screen';
  if (NEVER_A_PHONE.has(row.os) && isPhoneScreen(row)) return 'phone-screen';
  return COMPUTERS.has(row.os) && row.width === row.height && row.browser !== 'Firefox' ? 'square-screen' : null;
}

const CONTRADICTIONS: Record<Contradiction, { text: (row: DeviceRow) => string; short: (row: DeviceRow) => string; who: string }> = {
  'phone-screen': {
    text: (row) => `Its screen is ${formatScreen(row.screen)}, the size of a phone, but it says it is ${systemName(row.os)}. The phone view of a browser's developer tools does that too.`,
    short: (row) => `it says it is ${systemName(row.os)}, but its screen has the size of a phone`,
    who: 'people who look at the site in the phone view of their browser\'s developer tools, set to exactly this size, such as its own developers',
  },
  'square-screen': {
    text: (row) => `Its screen is exactly square, ${formatScreen(row.screen)}. Square monitors exist, but few people have one.`,
    short: () => 'its screen is exactly square, which is rare',
    who: 'people with a square screen of exactly this size, such as a kiosk or an office with square monitors',
  },
  'page-long-screen': {
    text: (row) => `Its screen is ${formatScreen(row.screen)}, taller than an 8K monitor on its side. Tools that take pictures of whole pages report such sizes.`,
    short: () => 'its screen is taller than an 8K monitor on its side',
    who: 'tools that take pictures of whole pages, which you may use yourself',
  },
};

const major = (version: string): string => /^\d+/.exec(version)?.[0] ?? '';
const isShort = (row: { browser: string; version: string }): boolean =>
  CHROMIUM.has(row.browser) && /^\d+\.0\.0\.0$/.test(row.version);

/** What visitors from known sources do, the site's own measure of "usual". */
interface Usual {
  /** Share of known Chrome, Edge and Opera visits with a shortened version, or
   * null with too few of them. */
  shortShare: number | null;
  /** Unknown is not odd: a site that cannot tell does not use the sign. */
  shortIsOdd: boolean;
  /** Whether nearly nobody with a known source has this version. */
  isRare: (row: DeviceRow) => boolean;
  /** Whether most visitors with a known source have a newer version. */
  isBehind: (row: DeviceRow) => boolean;
  /** Whether nearly nobody with a known source has this screen. */
  isRareScreen: (screen: string) => boolean;
  /** Visits from known sources on each page, over all counted days. */
  perPage: number[];
}

function usualVisitors(rows: DeviceRow[], pages: { page: number; visits: number }[]): Usual {
  const known = rows.filter((row) => row.sourced && !row.provisional);
  const chromium = known.filter((row) => CHROMIUM.has(row.browser));
  const chromiumVisits = visitsOf(chromium);
  const versions = new Map<string, { common: Set<string>; newest: number; all: [version: number, share: number][] }>();
  const learn = (key: (row: DeviceRow) => string) => {
    for (const [name, members] of groupBy(known, key)) {
      const total = visitsOf(members);
      if (total < MIN_KNOWN_VISITS) continue;
      const all = ranked(members, (row) => major(row.version)).filter(([version]) => version !== '');
      const common = all.filter(([, visits]) => visits / total > RARE_VERSION_SHARE).map(([value]) => value);
      versions.set(name, { common: new Set(common), newest: Math.max(0, ...common.map(Number)), all: all.map(([version, visits]) => [Number(version), visits / total]) });
    }
  };
  // Few known visitors run Linux. The other systems then say what is usual.
  const own = (row: DeviceRow) => `${row.browserId}|${row.osId}`;
  learn(own);
  learn((row) => row.browserId);
  const shortShare = chromiumVisits < MIN_KNOWN_VISITS ? null : visitsOf(chromium.filter(isShort)) / chromiumVisits;
  const knownVisits = visitsOf(known);
  const screens = new Map(ranked(known, (row) => row.screen));
  const usualFor = (row: DeviceRow) => versions.get(own(row)) ?? versions.get(row.browserId);
  return {
    shortShare,
    shortIsOdd: shortShare !== null && shortShare <= SHORT_VERSION_USUAL,
    isRare: (row) => {
      const usual = usualFor(row);
      const version = major(row.version);
      // A version newer than every common one has just come out.
      return usual !== undefined && version !== '' && !usual.common.has(version) && Number(version) < usual.newest;
    },
    isBehind: (row) => {
      const usual = usualFor(row);
      const version = major(row.version);
      return usual !== undefined && version !== '' && sum(usual.all.filter(([other]) => other <= Number(version)).map(([, share]) => share)) <= BEHIND;
    },
    isRareScreen: (screen) => knownVisits >= RARE_SCREEN.minKnown && (screens.get(screen) ?? 0) <= knownVisits * RARE_SCREEN.share,
    perPage: ranked(pages, (row) => String(row.page)).map(([, visits]) => visits),
  };
}

// ---------------------------------------------------------------------------
// The pages of a group
// ---------------------------------------------------------------------------

/** The part of `sample` visits, picked at random, that open a page none of the
 * others opens. It does not grow with the number of visits, so a small group and
 * a whole site can be compared. */
function differentPages(perPage: number[], sample: number): number | null {
  const total = sum(perPage);
  if (total < sample) return null;
  let different = 0;
  for (const [visits, pages] of groupBy(perPage.map((value) => ({ value })), (entry) => String(entry.value))) {
    let missed = 1;
    for (let pick = 0; pick < sample; pick += 1) missed *= Math.max(0, (total - Number(visits) - pick) / (total - pick));
    different += pages.length * (1 - missed);
  }
  return different / sample;
}

/** Where the visits of a group landed. */
interface Landed {
  /** Visits of the group on days the page report covers. */
  visits: number;
  listedVisits: number;
  /** At least this many different pages. */
  pages: number;
  rows: LandingRow[];
  /** `differentPages` of the group and of known visitors, or null when there are
   * too few visits to say. */
  different: number | null;
  usual: number | null;
}

/**
 * Where the visits of a screen landed. The page report knows the screen and not
 * the browser, so this answers for a group only when the group makes nearly all
 * of the screen's visits without a known source, and the two reports agree.
 *
 * The page report lists the largest rows of a day and adds up the rest. Visits
 * it did not list were in rows no larger than the smallest listed one, which
 * says how many different pages they reached at least.
 */
function landedOn(members: Some<DeviceRow>, all: DeviceRow[], landings: Map<string, Some<LandingRow>>, marks: Map<string, DayMarks>, usual: Usual): Landed | null {
  const screen = members[0].screen;
  const own = members.filter((row) => !row.sourced);
  const ownDays = groupBy(own, (row) => row.date);
  const onScreen = all.filter((row) => row.screen === screen && !row.sourced && ownDays.has(row.date));
  if (own.length === 0 || visitsOf(own) < visitsOf(onScreen) * SCREEN_IS_THE_GROUP) return null;
  const rows: LandingRow[] = [];
  let visits = 0;
  let unlistedVisits = 0;
  let unlistedPages = 0;
  for (const [date, dayRows] of ownDays) {
    const mark = marks.get(date);
    if (!mark) continue;
    const found = landings.get(`${date}|${screen}`) ?? [];
    const dayVisits = visitsOf(dayRows);
    const listedVisits = visitsOf(found);
    if (mark.cutoff === null && listedVisits * REPORTS_AGREE < dayVisits) return null;
    const unlisted = Math.max(0, dayVisits - listedVisits);
    // Direct and Unassigned visits to one page are two rows.
    const channels = new Set(dayRows.map((row) => row.channel)).size;
    // The unlisted pages of two days can be the same ones.
    if (mark.cutoff !== null) unlistedPages = Math.max(unlistedPages, unlisted / (mark.cutoff * channels));
    unlistedVisits += unlisted;
    visits += dayVisits;
    rows.push(...found);
  }
  const listedVisits = visitsOf(rows);
  if (visits === 0 || listedVisits > visitsOf(onScreen) * REPORTS_AGREE) return null;
  const perPage = ranked(rows, (row) => String(row.page)).map(([, value]) => value);
  const listedPages = perPage.length;
  if (unlistedPages >= 1) perPage.push(...Array<number>(Math.floor(unlistedPages)).fill(unlistedVisits / Math.floor(unlistedPages)));
  else if (unlistedVisits > 0) perPage.push(unlistedVisits);
  const sample = visits >= SPREAD.sample ? SPREAD.sample : SPREAD.smallSample;
  return {
    visits, listedVisits, rows, pages: listedPages + unlistedPages,
    different: differentPages(perPage, sample), usual: differentPages(usual.perPage, sample),
  };
}

const walks = (landed: Landed | null): boolean =>
  landed !== null && landed.different !== null && landed.different >= SPREAD.machine;
/** A spread that this site's own visitors do not show. */
const walksUnlikePeople = (landed: Landed | null): boolean =>
  walks(landed) && landed !== null && landed.usual !== null && landed.usual <= SPREAD.people;
const staysOnFewPages = (landed: Landed | null): boolean =>
  landed !== null && landed.different !== null && landed.different < FEW_PAGES;

// ---------------------------------------------------------------------------
// Page crawls
// ---------------------------------------------------------------------------

interface Crawl {
  date: string;
  extraPages: number;
  extraVisits: number;
  usualPages: number;
  /** The part of the site that got half of the extra visits, or null. */
  mainPart: string | null;
  sections: { section: string; visits: number; usual: number }[];
  /** The rarely visited pages of the day, most visits first. */
  pages: { page: number; visits: number }[];
  /** The Direct part of their visits, and how many of those were engaged. */
  direct: { share: number; engaged: number | null };
  provisional: boolean;
}

interface PageDay { quiet: Map<number, number>; familiar: number; allPages: number }

const byPage = (rows: { page: number; visits: number }[]): [number, number][] =>
  ranked(rows, (row) => String(row.page)).map(([page, visits]) => [Number(page), visits]);

/**
 * Days on which many pages that rarely get a visit without a known source each
 * got about one. A normal busy day opens more of the usual pages as well, so the
 * usual number of quiet pages grows with those. A day GA4 lost its sources on
 * looks the same without any new page, so the pages of all sources must rise too.
 *
 * It says that something unusual happened, and not who it was: people who each
 * look something up leave the same trace.
 */
function findCrawls(rows: AcquisitionRow[], marks: Map<string, DayMarks>, pages: VisitorPages): Crawl[] {
  const byDate = groupBy(rows, (row) => row.date);
  const settled = [...byDate.keys()].filter((date) => !marks.get(date)?.provisional && !marks.get(date)?.truncated);
  const settledSet = new Set(settled);
  const pageVisits = new Map<string, Map<number, number>>();
  const seenOn = new Map<number, number>();
  for (const [date, dayRows] of byDate) {
    const visits = new Map(byPage(dayRows.filter((row) => !row.sourced && pages.isKnown(row.page))));
    pageVisits.set(date, visits);
    if (settledSet.has(date)) for (const page of visits.keys()) seenOn.set(page, (seenOn.get(page) ?? 0) + 1);
  }
  const days = new Map<string, PageDay>();
  for (const [date, visits] of pageVisits) {
    const self = settledSet.has(date) ? 1 : 0;
    const others = settled.length - self;
    const rare = new Map([...visits].filter(([page]) => (seenOn.get(page) ?? 0) - self <= others * CRAWL.quietDays));
    days.set(date, {
      quiet: new Map([...rare].filter(([, count]) => count <= CRAWL.visitsOnDay)),
      familiar: visits.size - rare.size,
      allPages: new Set((byDate.get(date) ?? []).map((row) => row.page)).size,
    });
  }
  const crawls: Crawl[] = [];
  for (const [date, day] of days) {
    const others = settled.filter((other) => other !== date).map((other) => days.get(other)).filter((other) => other !== undefined);
    if (others.length < CRAWL.minReferenceDays) continue;
    const growth = Math.max(1, day.familiar / Math.max(1, median(others.map((other) => other.familiar))));
    const usualPages = median(others.map((other) => other.quiet.size)) * growth;
    const usualVisits = median(others.map((other) => sum([...other.quiet.values()]))) * growth;
    const extraPages = day.quiet.size - usualPages;
    const extraVisits = sum([...day.quiet.values()]) - usualVisits;
    const newPages = day.allPages - median(others.map((other) => other.allPages));
    if (extraPages < CRAWL.minPages || day.quiet.size < usualPages * CRAWL.timesUsual ||
        extraVisits > extraPages * CRAWL.visitsPerPage || newPages < extraPages / 2) continue;
    const inSection = (quiet: Map<number, number>) =>
      new Map(ranked([...quiet].map(([page, visits]) => ({ page, visits })), (entry) => pages.section(entry.page)));
    const usualSections = others.map((other) => inSection(other.quiet));
    const sections = [...inSection(day.quiet)]
      .map(([name, visits]) => {
        const usual = Math.round(median(usualSections.map((other) => other.get(name) ?? 0)) * growth);
        return { section: name, visits: visits - usual, usual };
      })
      .filter((entry) => entry.visits > 0)
      .sort((left, right) => right.visits - left.visits || left.section.localeCompare(right.section));
    const [main] = sections;
    const quietRows = (byDate.get(date) ?? []).filter((row) => !row.sourced && day.quiet.has(row.page));
    const direct = quietRows.filter((row) => row.channel === 'Direct');
    crawls.push({
      date, sections, extraPages, extraVisits, usualPages,
      mainPart: main && main.visits >= visitsOf(sections) * MAIN_PART ? main.section : null,
      pages: [...day.quiet].map(([page, visits]) => ({ page, visits })).sort((left, right) => right.visits - left.visits || left.page - right.page),
      direct: { share: visitsOf(direct) / Math.max(1, visitsOf(quietRows)), engaged: per(direct.map((row) => row.engaged).reduce(plus, 0), Math.max(1, visitsOf(direct))) },
      provisional: marks.get(date)?.provisional ?? false,
    });
  }
  return crawls.sort((left, right) => left.date.localeCompare(right.date));
}

// ---------------------------------------------------------------------------
// PostHog, where a site has it
// ---------------------------------------------------------------------------

/** Whether PostHog saw nothing unusual on a day that GA4 counted a rise.
 * PostHog drops browsers that say they are automated, so a rise only GA4 saw
 * supports a verdict. Anything else says nothing, for or against. */
type PosthogCheck = (date: string, extraVisits: number) => BotEvidence | null;

/** PostHog must miss at least half of the extra visits, and see a smaller part of
 * GA4's visits than on each of the days around, by a tenth of its usual part. */
const POSTHOG_MISSED = { ofExtra: 0.5, ofUsual: 0.9, daysAround: 3 };

/** GA4's two reports count the same day up to an eighth apart, which is more than
 * the tenth looked for. So one of them speaks for all the days compared. */
function posthogCheck(rows: Row[], reports: { name: string; marks: Map<string, DayMarks> }[]): PosthogCheck {
  const visits = new Map<string, number>();
  // Later rows come from newer collections of the same day.
  for (const row of [...rows].sort((left, right) => text(left.report_date).localeCompare(text(right.report_date)))) {
    const value = count(row.estimated_sessions) ?? count(row.sessions);
    if (value !== null && text(row.date)) visits.set(text(row.date), value);
  }
  return (date, extraVisits) => {
    for (const { name, marks } of reports) {
      const partOf = (day: string): number | null => {
        const mark = marks.get(day);
        const seen = visits.get(day);
        return mark && !mark.truncated && mark.visits > 0 && seen !== undefined ? seen / mark.visits : null;
      };
      const around = [-3, -2, -1, 1, 2, 3].map((step) => partOf(dayAfter(date, step))).filter((part) => part !== null);
      const here = partOf(date);
      if (here === null || around.length < POSTHOG_MISSED.daysAround) continue;
      const usual = median(around);
      const missed = (usual - here) * (marks.get(date)?.visits ?? 0);
      if (here > usual * POSTHOG_MISSED.ofUsual || here >= Math.min(...around) || missed < usual * extraVisits * POSTHOG_MISSED.ofExtra) return null;
      return evidence('posthog-did-not-see-it', 'supporting',
        `PostHog did not see these visits on ${formatDay(date)}. It leaves out browsers that say a program runs them.`,
        `PostHog counted ${formatShare(here)} as many visits as Google Analytics on that day, and ${formatShare(usual)} on the days around it.`,
        [POSTHOG, name], true);
    }
    return null;
  };
}

// ---------------------------------------------------------------------------
// Judging a group of visits with one kind of device
// ---------------------------------------------------------------------------

interface Judged {
  verdict: 'bot' | 'unclear';
  certainty: BotCertainty | null;
  leaning: BotLeaning;
  evidence: BotEvidence[];
  missing: string[];
  why: string;
}

type VisitsOn = (date: string) => number;

interface Candidate {
  id: string;
  name: string;
  rows: Some<DeviceRow>;
  judged: Judged;
  landed: Landed | null;
  /** The most visits that one page got from this screen on each day, whoever
   * else has the screen. */
  onePageOn: VisitsOn;
}

function evidence(sign: string, weight: BotEvidence['weight'], plain: string, detail: string | null = null, reports = [DEVICES], concluded = false): BotEvidence {
  return { sign, weight, text: plain, detail, reports, concluded };
}

const sentence = (words: string): string => `${words.charAt(0).toUpperCase()}${words.slice(1)}.`;
const hasSign = ({ evidence: found }: Judged, sign: string): boolean => found.some((item) => item.sign === sign);

/** The ways a group can fall into parts. A few readers among many machines must
 * not disappear in an average, and neither must a machine among readers. */
const PARTS: ((row: DeviceRow) => string)[] = [
  () => '', (row) => row.version, (row) => row.osId, (row) => row.language, (row) => row.date, (row) => `${row.version}|${row.date}`,
];
const somePart = (rows: DeviceRow[], test: (totals: Totals) => boolean): boolean =>
  PARTS.some((key) => [...groupBy(rows, key).values()].some((part) => visitsOf(part) >= MIN_BOT_VISITS && test(totalsOf(part))));

/** The signs every kind of group is read for. */
interface Behavior {
  totals: Totals;
  /** A visit with no page view at all is a gap in measuring, not one page. */
  onePage: boolean;
  /** Both figures are known, and both are low. */
  unread: boolean;
  /** In some part every second visit was engaged. */
  stayed: boolean;
  /** Every second visit of the whole group was. */
  mostlyStayed: boolean;
  /** Some part stayed and opened more pages. */
  reads: boolean;
  /** Nearly all versions are shortened, or old here. */
  oddVersion: boolean;
  found: BotEvidence[];
}

function behavior(rows: DeviceRow[], usual: Usual, landed: Landed | null): Behavior {
  const totals = totalsOf(rows);
  const pages = pagesPerVisit(totals);
  const seconds = secondsPerVisit(totals);
  const engaged = engagedShare(totals);
  const short = usual.shortIsOdd ? visitsOf(rows.filter(isShort)) / totals.visits : 0;
  const rare = visitsOf(rows.filter(usual.isRare)) / totals.visits;
  const signs = {
    totals,
    onePage: pages !== null && pages >= NO_PAGE_VIEWS && pages <= ONE_PAGE_PER_VISIT,
    unread: seconds !== null && engaged !== null && seconds <= NOBODY_READ_SECONDS && engaged <= NOBODY_READ_ENGAGED,
    stayed: somePart(rows, (part) => (engagedShare(part) ?? 0) >= STAYED),
    mostlyStayed: (engaged ?? 0) >= STAYED,
    reads: somePart(rows, (part) => (engagedShare(part) ?? 0) >= READS.engaged && (pagesPerVisit(part) ?? 0) >= READS.pagesPerVisit),
    oddVersion: short >= NEARLY_ALL || rare >= NEARLY_ALL,
  };
  const found: BotEvidence[] = [];
  if (short >= NEARLY_ALL) {
    found.push(evidence('short-version', 'supporting', 'It hides its full browser version.',
      `${formatShare(usual.shortShare ?? 0)} of the Chrome, Edge and Opera visits from known sources do this. Some privacy browsers do it too.`));
  }
  if (rare >= NEARLY_ALL) {
    const versions = ranked(rows.filter(usual.isRare), (row) => major(row.version)).map(([value]) => value);
    found.push(evidence('rare-version', 'supporting', `Its browser is an old version that visitors from known sources rarely have here: ${listed(versions)}.`,
      `Each version is in at most ${formatShare(RARE_VERSION_SHARE)} of the visits from known sources with the same browser.`));
  }
  if (signs.onePage) found.push(evidence('one-page', 'supporting', 'Almost no visit opened a second page.', `${(pages ?? 0).toFixed(2)} pages per visit.`));
  if (signs.unread) {
    found.push(evidence('nobody-read', 'supporting', 'Almost nobody stayed to read.',
      `${(seconds ?? 0).toFixed(1)} seconds per visit. Google Analytics counts ${formatShare(engaged ?? 0)} of the visits as engaged.`));
  }
  return { ...signs, found: [...found, ...spreadEvidence(landed)] };
}

/** How the group moved through the site, next to how known visitors do. */
function spreadEvidence(landed: Landed | null): BotEvidence[] {
  if (landed === null || landed.different === null) return [];
  const [own, people] = [landed.different, landed.usual].map((value) => (value === null ? null : Math.round(value * 100)));
  const known = people === null ? '' : ` Of 100 visits from known sources about ${people} do.`;
  const detail = `${formatCount(landed.visits)} visits to at least ${formatCount(landed.pages)} different pages. ` +
    (landed.listedVisits < landed.visits * 0.9
      ? `The page report lists ${formatCount(landed.listedVisits)} of them. The rest were in rows too small to list, so they went to many different pages.`
      : 'The page report lists them by screen size.');
  if (walks(landed)) {
    return [evidence('one-visit-per-page', walksUnlikePeople(landed) ? 'strong' : 'context',
      `It hardly ever opened a page twice: of 100 of its visits about ${own} went to different pages.${known}`, detail, [DEVICES, LANDINGS, ACQUISITION], true)];
  }
  return staysOnFewPages(landed)
    ? [evidence('few-pages', 'context', 'Its visits went to the same pages again and again, as when people follow one link.', detail, [DEVICES, LANDINGS], true)] : [];
}

const channelsOf = (rows: DeviceRow[]): string =>
  ranked(rows, (row) => row.channel).slice(0, 3).map(([channel, visits]) => `${channel || '(not set)'} ${formatCount(visits)}`).join(', ');

/** Facts that are true of many bots and of many people. */
function context(rows: DeviceRow[], totals: Totals): BotEvidence[] {
  const without = visitsOf(rows.filter((row) => !row.sourced)) / totals.visits;
  const engaged = engagedShare(totals);
  return [
    ...(without >= 0.5 ? [evidence('no-known-source', 'context',
      `Google Analytics does not know where ${without >= 0.995 ? 'the visits' : `${formatShare(without)} of the visits`} came from. This proves nothing by itself: a shared link looks the same.`,
      channelsOf(rows))] : []),
    ...(engaged !== null && engaged >= STAYED ? [evidence('counted-as-engaged', 'context',
      `Google Analytics counts ${formatShare(engaged)} of the visits as engaged, which means that they lasted ten seconds or more. People do that, and a program can wait too.`)] : []),
  ];
}

const NO_NETWORK = 'Google Analytics does not share the network of a visitor, so Notice cannot check who runs it.';
const SHARED_SCREEN = 'Other visitors have the same screen, and Google Analytics lists pages by screen only, so Notice cannot say which pages it opened.';

/** What Notice could not see, for every kind of group. */
function gaps(rows: DeviceRow[], { totals }: Behavior, landed: Landed | null): string[] {
  const counting = visitsOf(rows.filter((row) => row.provisional));
  return [
    NO_NETWORK,
    ...(landed === null ? [SHARED_SCREEN] : []),
    ...(landed !== null && landed.usual === null && landed.different !== null ? ['Too few visits came from known sources to say how people move through this site.'] : []),
    ...(totals.engaged === null || totals.seconds === null ? ['Google Analytics did not state for every visit whether anybody stayed to read.'] : []),
    ...(counting > 0 ? [`Google Analytics is still counting ${plural(counting, 'visit')} of this group. How many people read can still change.`] : []),
  ];
}

/** Whether most of a group's visits are on days that GA4 has finished. */
const isCounted = (rows: DeviceRow[]): boolean => visitsOf(rows.filter((row) => !row.provisional)) >= visitsOf(rows) / 2;

/** Systems that each make a real part of the visits. */
const systemsOf = (rows: DeviceRow[], share = MANY_SYSTEMS.share): string[] => {
  const visits = visitsOf(rows);
  return ranked(rows, (row) => row.os).filter(([, value]) => value >= visits * share).map(([os]) => os);
};

/** The seven days with the most visits. */
function busiestWeek(rows: DeviceRow[]): DeviceRow[] {
  const dates = [...new Set(rows.map((row) => row.date))].sort();
  const weeks = dates.map((date) => rows.filter((row) => row.date >= date && row.date < dayAfter(date, WEEK)));
  return weeks.reduce((left, right) => (visitsOf(right) > visitsOf(left) ? right : left), weeks[0] ?? []);
}

/** Chrome on an iPhone with a shortened version, which iPhones do not send. */
const isNoIphone = (row: DeviceRow): boolean => row.browser === 'Chrome' && row.os === 'iOS' && isShort(row);

/** Whether one system's visits switch between versions as one computer does not. */
function switchesVersions(system: DeviceRow[]): boolean {
  const visits = visitsOf(system);
  const versions = ranked(system, (row) => major(row.version));
  return (versions[0]?.[1] ?? visits) <= visits * MANY_SYSTEMS.topVersion &&
    versions.filter(([, value]) => value >= visits * MANY_SYSTEMS.versionShare).length >= MANY_SYSTEMS.versions;
}

/** One phone-size screen that names many systems with a changing mix of old,
 * shortened versions. `rows` are the visits that shorten their version. */
function mixesSystems(rows: DeviceRow[], usual: Usual): boolean {
  const week = busiestWeek(rows);
  const visits = visitsOf(week);
  const old = [...groupBy(week, (row) => row.osId).values()].filter((system) => {
    const own = visitsOf(system);
    return own >= MANY_SYSTEMS.visits && own >= visits * MANY_SYSTEMS.share && visitsOf(system.filter(usual.isBehind)) > own * MANY_SYSTEMS.old;
  });
  const switching = old.filter(switchesVersions);
  const needed = switching.some(([row]) => isNoIphone(row)) ? MANY_SYSTEMS.withIos : MANY_SYSTEMS.systems;
  return visits >= MIN_BOT_VISITS && old.length >= MANY_SYSTEMS.systems && old.some(([row]) => NEVER_A_PHONE.has(row.os)) && switching.length >= needed;
}

function judgeSystems(rows: Some<DeviceRow>, usual: Usual, landed: Landed | null): Judged {
  const signs = behavior(rows, usual, landed);
  const { totals } = signs;
  const isBot = signs.onePage && !signs.reads;
  const systems = ranked(rows, (row) => row.os);
  const versions = ranked(rows, (row) => major(row.version));
  return {
    verdict: isBot ? 'bot' : 'unclear',
    certainty: !isBot ? null : signs.unread && isCounted(rows) && totals.visits >= MIN_HIGH_CERTAINTY_VISITS ? 'high' : 'medium',
    leaning: isBot ? null : signs.reads ? 'people' : 'bot',
    missing: gaps(rows, signs, landed),
    evidence: [
      evidence('changes-system', 'strong',
        `It always has the same browser and the same phone-size screen, ${formatScreen(rows[0].screen)}, but says it runs on ${listed(systems.map(([os]) => systemName(os)), 5)}.`,
        systems.map(([os, visits]) => `${os} ${formatCount(visits)}`).join(', ')),
      evidence('changes-version', 'strong',
        `It keeps switching between browser versions that are old here: ${listed(versions.map(([version]) => version), 6)}. People who set such a screen by hand all have the version of their own computer.${
          rows.some(isNoIphone) ? ' Part of it says it is Chrome on an iPhone and shortens its version, which Chrome does not do there.' : ''}`,
        versions.slice(0, LISTED.technical).map(([version, visits]) => `${version}: ${formatCount(visits)}`).join(', ')),
      ...signs.found, ...context(rows, totals),
    ],
    why: isBot
      ? `One phone-size screen says it runs on ${listed(systems.map(([os]) => plainSystem(os)), 5)}, and it keeps switching between old browser versions.`
      : `One phone-size screen names many systems. But ${signs.reads ? 'some of its visitors read several pages, as people do' : 'what it did on the site does not settle it'}.`,
  };
}

/** Many shortened versions at once on one rare screen. */
function mixesVersions(rows: Some<DeviceRow>, all: DeviceRow[], usual: Usual): boolean {
  const [{ os, screen }] = rows;
  if (!COMPUTERS.has(os) || isPhoneScreen(rows[0]) || !usual.isRareScreen(screen)) return false;
  const known = visitsOf(all.filter((row) => row.screen === screen && row.sourced));
  if (known > visitsOf(rows) * (1 - NO_SOURCE_SHARE)) return false;
  const week = busiestWeek(rows);
  const visits = visitsOf(week);
  const versions = ranked(week, (row) => major(row.version));
  return visits >= MANY_VERSIONS.visits && versions.length >= MANY_VERSIONS.versions && (versions[0]?.[1] ?? visits) <= visits * MANY_VERSIONS.topVersion;
}

/** Whether people are known to have the device. A phone's screen on Windows is
 * what the phone view of every browser shows, and one square monitor is sold for
 * offices. People with either can each open a page of their own. */
const isKnownDevice = (kind: Contradiction, { os, width }: DeviceRow): boolean =>
  kind === 'phone-screen' || (kind === 'square-screen' && SOLD_SQUARES.has(width) && os !== 'Macintosh') || (kind === 'square-screen' && width === 1920);

/** A group whose device contradicts itself. */
function judgeContradiction(rows: Some<DeviceRow>, usual: Usual, landed: Landed | null): Judged {
  const kind = contradiction(rows[0]) ?? 'square-screen';
  const words = CONTRADICTIONS[kind];
  // A few real visitors with the same device must not speak for the group, and
  // they are the ones GA4 has a source for. They count as unclear later.
  const unsourced = rows.filter((row) => !row.sourced);
  const signs = behavior(visitsOf(unsourced) >= MIN_BOT_VISITS ? unsourced : rows, usual, landed);
  const totals = totalsOf(rows);
  const isBot = !isKnownDevice(kind, rows[0]) && walksUnlikePeople(landed) && signs.onePage && signs.unread && !signs.stayed && !signs.reads;
  const few = totals.visits < MIN_BOT_VISITS;
  const missing = gaps(rows, signs, landed);
  return {
    verdict: isBot ? 'bot' : 'unclear',
    certainty: !isBot ? null : signs.oddVersion && isCounted(rows) ? 'high' : 'medium',
    leaning: isBot ? null : signs.mostlyStayed || signs.reads ? 'people' : signs.unread && !signs.stayed && !staysOnFewPages(landed) ? 'bot' : null,
    missing: few ? [...missing, `A verdict needs at least ${MIN_BOT_VISITS} visits.`] : missing,
    evidence: [evidence(kind, isBot ? 'strong' : 'supporting', words.text(rows[0]), `${plural(totals.visits, 'visit')}.`), ...signs.found, ...context(rows, totals)],
    why: isBot
      ? `${sentence(words.short(rows[0]))} It opened at least ${formatCount(landed?.pages ?? 0)} pages, hardly ever one of them twice, and almost nobody stayed to read.`
      : `${sentence(words.short(rows[0]))} ${signs.reads ? 'But some of its visitors read several pages, as people do.'
        : signs.stayed ? `But ${signs.mostlyStayed ? 'many' : 'some'} of its visitors stayed, as people do.`
          : few ? 'There are too few visits to say more.'
            : staysOnFewPages(landed) ? 'But it kept coming to the same pages, as a kiosk or an office does.'
              : 'People have such screens too, and what it did on the site does not settle it.'}`,
  };
}

type Kind = 'short-version' | 'old-version' | 'unread';

/** A group on an ordinary device. An old version, one page per visit, no reading
 * and no source are weak signs, also together, so it is a bot only when its
 * browser keeps changing. Null when nothing about it is odd enough to leave the
 * people. */
function judgeOrdinary(rows: Some<DeviceRow>, all: DeviceRow[], usual: Usual, landed: Landed | null, kind: Kind): Judged | null {
  const signs = behavior(rows, usual, landed);
  const { totals } = signs;
  if (totals.visits < (kind === 'unread' ? MIN_ORDINARY_VISITS : MIN_BOT_VISITS) || !signs.onePage) return null;
  const somePeople = signs.reads || signs.stayed;
  const isBot = kind === 'short-version' && signs.unread && !somePeople && !staysOnFewPages(landed) && totals.visits >= MIN_ORDINARY_VISITS && mixesVersions(rows, all, usual);
  // An old phone that gets no updates has a rare version and is still a person's.
  if (!isBot && kind !== 'short-version' && !signs.unread) return null;
  const versions = ranked(rows, (row) => major(row.version));
  const oddness = kind === 'short-version' ? 'it hides its full browser version' : kind === 'old-version' ? 'its browser is an old version that visitors here rarely have' : 'its device is an ordinary one';
  const did = signs.unread ? 'almost nobody stayed to read' : 'almost no visit opened a second page';
  return {
    verdict: isBot ? 'bot' : 'unclear', certainty: isBot ? 'medium' : null,
    leaning: isBot ? null : signs.mostlyStayed ? 'people'
      : signs.unread && !somePeople && !staysOnFewPages(landed) && (kind !== 'unread' || walksUnlikePeople(landed)) ? 'bot' : null,
    missing: gaps(rows, signs, landed),
    evidence: [
      ...(isBot ? [evidence('changes-version', 'strong',
        `It used ${versions.length} browser versions, many of them in the same week, on one screen that visitors from known sources do not have. Browsers update themselves, so in one week most people have the same version.`,
        versions.slice(0, LISTED.technical).map(([version, visits]) => `${version}: ${formatCount(visits)}`).join(', '))] : []),
      ...signs.found, ...context(rows, totals),
    ],
    why: isBot
      ? `One rare screen came with ${versions.length} different browser versions, many of them in the same week. People's browsers update themselves, so most have the same version.`
      : kind === 'unread' ? 'Almost nobody stayed to read, but the device is an ordinary one. Links that people open inside an app can look the same.'
        : `${sentence(`${oddness}, and ${did}`)} But ${somePeople ? 'some of its visitors stayed, as people do' : 'people can have such a device too'}.`,
  };
}

/** Visits that GA4 counted without a page view. */
function judgeNoPageViews(rows: Some<DeviceRow>): Judged | null {
  const totals = totalsOf(rows);
  const pages = pagesPerVisit(totals);
  if (totals.visits < MIN_BOT_VISITS || pages === null || pages >= NO_PAGE_VIEWS) return null;
  const sourced = visitsOf(rows.filter((row) => row.sourced)) / totals.visits;
  return {
    verdict: 'unclear', certainty: null, leaning: sourced >= 0.5 ? 'people' : null,
    evidence: [
      evidence('no-page-views', 'supporting', 'Google Analytics counted most of these visits without a page.', `${pages.toFixed(2)} pages per visit.`),
      ...(sourced >= 0.5 ? [evidence('known-source', 'context', `${formatShare(sourced)} of the visits came from a known source.`, channelsOf(rows))] : []),
      ...context(rows, totals),
    ],
    missing: ['Without pages Notice cannot see what these visitors did.'],
    why: 'Google Analytics counted the visits but almost no pages. That is more often a gap in measuring than a bot.',
  };
}

const DEVICE_NAMES: Record<string, string> = {
  Windows: 'Windows PC', Macintosh: 'Mac', Linux: 'Linux computer', 'Chrome OS': 'Chromebook', iOS: 'iPhone or iPad', Android: 'Android device',
};
const plainSystem = (os: string): string => (os === 'Macintosh' ? 'Mac' : os);
const deviceName = (os: string): string => DEVICE_NAMES[os] ?? 'Device';

/** A short name a site owner can say out loud. */
function groupName([{ os }]: Some<DeviceRow>, judged: Judged): string {
  const device = deviceName(os);
  if (hasSign(judged, 'changes-system')) return 'Phone screen that keeps changing its system';
  if (hasSign(judged, 'phone-screen')) return `${device} with a phone's screen`;
  if (hasSign(judged, 'square-screen')) return `${device} with a square screen`;
  if (hasSign(judged, 'page-long-screen')) return `${device} with a page-long screen`;
  if (hasSign(judged, 'no-page-views')) return `${device} that opens almost no pages`;
  if (hasSign(judged, 'changes-version')) return `${device} that keeps changing its browser`;
  if (hasSign(judged, 'short-version')) return `${device} that hides its browser version`;
  return hasSign(judged, 'rare-version') ? `${device} with an old browser` : `${device} that reads nothing`;
}

const firstOf = (rows: DeviceRow[]): string => rows.reduce((first, row) => (row.date < first ? row.date : first), rows[0]?.date ?? '');
const lastDay = (rows: DeviceRow[]): string => rows.reduce((last, row) => (row.date > last ? row.date : last), '');

/**
 * Every device row in at most one group. What is left has no sign and counts as
 * people.
 *
 * A group is one kind of visitor: one browser, system, screen and language, and
 * one kind of evidence, because pupils and a bot can share a common device. Its
 * id is made of these and of nothing that moves from day to day.
 */
function groupDevices(all: DeviceRow[], usual: Usual, landings: LandingRow[], landingMarks: Map<string, DayMarks>): Candidate[] {
  const landingIndex = groupBy(landings.filter((row) => !row.sourced), (row) => `${row.date}|${row.screen}`);
  const candidates: Candidate[] = [];
  const taken = new Set<DeviceRow>();
  const take = (id: string, rows: Some<DeviceRow>, judge: (landed: Landed | null) => Judged | null) => {
    const landed = landedOn(rows, all, landingIndex, landingMarks, usual);
    const judged = judge(landed);
    if (!judged) return;
    for (const row of rows) taken.add(row);
    const onePageOn: VisitsOn = (date) => Math.max(0, ...ranked(landingIndex.get(`${date}|${rows[0].screen}`) ?? [], (row) => String(row.page)).map(([, visits]) => visits));
    candidates.push({ id, rows, judged, landed, onePageOn, name: groupName(rows, judged) });
  };
  const deviceOf = (row: DeviceRow) => `${row.browserId}:${row.osId}:${row.screen}:${row.language}`;

  const shortened = all.filter((row) => !row.sourced && isPhoneScreen(row) && isShort(row));
  for (const rows of groupBy(shortened, (row) => `${row.browserId}:${row.screen}`).values()) {
    if (mixesSystems(rows, usual)) take(`device:${rows[0].browserId}:${rows[0].screen}:many-systems`, rows, (landed) => judgeSystems(rows, usual, landed));
  }

  for (const [device, rows] of groupBy(all.filter((row) => !taken.has(row) && contradiction(row) !== null), deviceOf)) {
    take(`device:${device}`, rows, (landed) => judgeContradiction(rows, usual, landed));
  }

  const plain = all.filter((row) => !taken.has(row) && !row.sourced);
  const kindOf = (row: DeviceRow): Kind | null =>
    isShort(row) && (usual.shortIsOdd || usual.isRare(row)) ? 'short-version' : usual.isRare(row) ? 'old-version' : null;
  const unread = groupBy(plain.filter((row) => kindOf(row) === null), deviceOf);
  for (const [device, rows] of unread) {
    // On a common device the readers of other days would hide one unread day.
    const isUnread = (part: Some<DeviceRow>) => judgeOrdinary(part, all, usual, null, 'unread') !== null;
    const days = isUnread(rows) ? rows : some([...groupBy(rows, (row) => row.date).values()].filter(isUnread).flat());
    if (days) unread.set(device, days);
    else unread.delete(device);
  }
  for (const [key, rows] of groupBy(plain.filter((row) => kindOf(row) !== null), (row) => `${deviceOf(row)}|${kindOf(row) ?? ''}`)) {
    const [device = '', name = ''] = key.split('|');
    const kind: Kind = name === 'short-version' ? name : 'old-version';
    // An unread group that starts on the same device within days of this one's
    // end is this one after an update.
    const next = unread.get(device);
    const goesOn = next !== undefined && !mixesVersions(rows, all, usual) &&
      firstOf(next) > lastDay(rows) && firstOf(next) <= dayAfter(lastDay(rows), GONE_DAYS);
    const joined: Some<DeviceRow> = goesOn ? [...rows, ...next] : rows;
    if (goesOn) unread.delete(device);
    take(`device:${device}:${kind}`, joined, (landed) => judgeOrdinary(joined, all, usual, landed, kind));
  }

  // The missing page views are the device's, so its browsers are one group.
  for (const rows of groupBy(all.filter((row) => !taken.has(row)), (row) => `${row.osId}|${row.screen}`).values()) {
    const members = some([...groupBy(rows, (row) => row.browserId).values()].filter((browser) => (pagesPerVisit(totalsOf(browser)) ?? 1) < NO_PAGE_VIEWS).flat());
    if (members) take(`device:${rows[0].osId}:${rows[0].screen}:no-pages`, members, () => judgeNoPageViews(members));
  }

  for (const [device, rows] of unread) {
    const members = some(rows.filter((row) => !taken.has(row)));
    if (members) take(`device:${device}:unread`, members, (landed) => judgeOrdinary(members, all, usual, landed, 'unread'));
  }
  return candidates;
}

// ---------------------------------------------------------------------------
// Devices and page crawls together
// ---------------------------------------------------------------------------

/** The crawls a group could account for: its visits of the day are about as many
 * as the extra ones, nearly all of the day's visits that could have made them,
 * and the page report does not show them on one page. */
function crawlsOf({ rows, onePageOn }: Candidate, crawls: Crawl[], rivals: VisitsOn): { crawls: Crawl[]; visits: number } {
  const own = groupBy(rows, (row) => row.date);
  const fitting = crawls.filter((crawl) => {
    const visits = visitsOf(own.get(crawl.date) ?? []);
    const fit = crawl.extraVisits / Math.max(1, visits);
    return visits >= rivals(crawl.date) * SCREEN_IS_THE_GROUP && fit >= SIZES_FIT.from && fit <= SIZES_FIT.to &&
      onePageOn(crawl.date) <= visits * FEW_PAGES;
  });
  return { crawls: fitting, visits: sum(fitting.map((crawl) => visitsOf(own.get(crawl.date) ?? []))) };
}

/** An unread group of the size of a page crawl on the same day may have made it.
 * Two reports that agree in size are a hint, so this moves no verdict. */
function leanWithCrawls(candidates: Candidate[], crawls: Crawl[]): Candidate[] {
  const unread = candidates.filter(({ judged }) => hasSign(judged, 'nobody-read'));
  const byDate = groupBy(unread.flatMap((candidate) => candidate.rows), (row) => row.date);
  const rivals: VisitsOn = (date) => visitsOf(byDate.get(date) ?? []);
  return candidates.map((candidate) => {
    const { judged, rows } = candidate;
    if (judged.verdict === 'bot' || !unread.includes(candidate) || judged.leaning === 'people' || visitsOf(rows) < MIN_ORDINARY_VISITS) return candidate;
    const found = crawlsOf(candidate, crawls, rivals);
    if (found.visits < visitsOf(rows) / 2) return candidate;
    return {
      ...candidate,
      judged: {
        ...judged, leaning: 'bot',
        evidence: [...judged.evidence, evidence('fits-page-crawl', 'supporting',
          `On ${describeDates(found.crawls.map((crawl) => crawl.date))}, hundreds of rarely visited pages each got about one visit, and this group is about as large. No report names both, so this is a comparison of two sizes.`,
          `${formatCount(sum(found.crawls.map((crawl) => crawl.extraVisits)))} extra visits in the page report, ${formatCount(found.visits)} visits of this group in the device report.`,
          [DEVICES, ACQUISITION], true)],
      },
    };
  });
}

// ---------------------------------------------------------------------------
// From a judged group to the report
// ---------------------------------------------------------------------------

/** Visits with a known source count as unclear in a bot group, unless they are
 * enough to show the same behavior themselves: a bot can invent its source. */
function sourcedAreBots(rows: DeviceRow[], usual: Usual): boolean {
  const sourced = rows.filter((row) => row.sourced);
  if (visitsOf(sourced) < MIN_BOT_VISITS) return false;
  const signs = behavior(sourced, usual, null);
  return signs.onePage && signs.unread && !signs.stayed;
}

function groupDays(rows: Some<DeviceRow>, allBots: boolean): Some<BotGroupDay> {
  const days = [...groupBy(rows, (row) => row.date)]
    .map(([date, members]): BotGroupDay => ({
      date,
      visits: visitsOf(members),
      unclear: allBots ? 0 : visitsOf(members.filter((row) => row.sourced)),
      engaged: totalsOf(members).engaged,
      version: Number(ranked(members, (row) => major(row.version))[0]?.[0]) || null,
    }))
    .sort((left, right) => left.date.localeCompare(right.date));
  return some(days) ?? [{ date: rows[0].date, visits: visitsOf(rows), unclear: 0, engaged: null, version: null }];
}

const lastOf = <T,>(items: Some<T>): T => items[items.length - 1] ?? items[0];

/** The days a report has, by what they can show. */
interface SeenDays { all: string[]; counted: string[] }
const seenDays = (marks: Map<string, DayMarks>): SeenDays => ({
  all: [...marks.keys()].sort(),
  counted: [...marks].filter(([, mark]) => !mark.provisional && !mark.truncated).map(([date]) => date).sort(),
});

/** Why a group that is no longer seen may still be there. */
type Doubt = 'small' | 'goes-on' | null;

/** Whether a group is still coming, judged by its own rhythm. A day that GA4 is
 * still counting, or that it cut, cannot show that somebody stayed away. */
function groupStatus(days: Some<{ date: string }>, seen: SeenDays, doubt: Doubt): { state: BotGroupState; text: string } {
  const own = new Set(days.map((day) => day.date));
  const last = lastOf(days).date;
  const quiet = seen.counted.filter((date) => date > last).length;
  let longestPause = 0;
  let pause = 0;
  for (const date of seen.counted.filter((value) => value >= days[0].date && value <= last)) {
    pause = own.has(date) ? 0 : pause + 1;
    longestPause = Math.max(longestPause, pause);
  }
  const lastSeen = `Last seen on ${formatDay(last)}`;
  if (last === seen.all[seen.all.length - 1]) return { state: 'active', text: 'Seen on the newest day.' };
  if (quiet === 0) return { state: 'quiet', text: `${lastSeen}. Google Analytics is still counting the days since.` };
  if (doubt === 'goes-on') {
    return { state: 'unknown', text: `${lastSeen}. Since then about as many other visits came with the same browser and screen, so it may go on with another version.` };
  }
  if (quiet <= longestPause) return { state: 'active', text: `${lastSeen}. It has paused this long before.` };
  if (quiet < Math.max(GONE_DAYS, longestPause * 2)) {
    return { state: 'quiet', text: `${lastSeen}. ${plural(quiet, 'day')} without it ${quiet === 1 ? 'is' : 'are'} too few to call it gone.` };
  }
  return doubt === 'small'
    ? { state: 'unknown', text: `${lastSeen}. It was always small, so Google Analytics may still count it without listing it.` }
    : { state: 'gone', text: `${lastSeen}. Not seen in the ${plural(quiet, 'day')} since.` };
}

/** A group whose usual rows are as small as the smallest listed one can slip
 * under the list without leaving, and one whose browser was updated comes back as
 * other visits with the same browser and screen. */
function doubtAbout(rows: Some<DeviceRow>, all: DeviceRow[], marks: Map<string, DayMarks>): Doubt {
  const last = lastDay(rows);
  const own = new Set(rows);
  const dates = [...marks.keys()];
  const ownDates = new Set(rows.map((row) => row.date));
  const after = dates.filter((date) => date > last);
  const [{ browserId, screen }] = rows;
  const others = groupBy(all.filter((row) => row.browserId === browserId && row.screen === screen && !row.sourced && !own.has(row)), (row) => row.date);
  const perDay = (days: string[]) => sum(days.map((date) => visitsOf(others.get(date) ?? []))) / Math.max(1, days.length);
  if (after.length > 0 && perDay(after) - perDay([...ownDates]) >= (visitsOf(rows) / ownDates.size) * TAKES_OVER) return 'goes-on';
  const cutoffs = after.map((date) => marks.get(date)?.cutoff ?? null).filter((cutoff) => cutoff !== null);
  return cutoffs.length > 0 && median(rows.map((row) => row.visits)) <= median(cutoffs) * 2 ? 'small' : null;
}

function pagesOf(candidate: Candidate, crawls: Crawl[], rivals: VisitsOn, pages: VisitorPages): BotGroupPages {
  const { landed } = candidate;
  const total = visitsOf(candidate.rows);
  const per100 = landed === null || landed.different === null ? null : Math.round(landed.different * 100);
  if (landed && landed.listedVisits >= total / 2) {
    const sections = ranked(landed.rows, (row) => pages.section(row.page)).map(([name, visits]) => ({ section: name, visits, usual: null }));
    return {
      basis: 'read', per100,
      text: `${sentence(`mostly ${describeSections(sections)}`)} Google Analytics lists the pages of ${formatCount(Math.min(landed.listedVisits, total))} of its ${formatCount(total)} visits by screen size.`,
      sections: sections.slice(0, LISTED.sections),
      examples: examplesOf(landed.rows, pages),
    };
  }
  const found = crawlsOf(candidate, crawls, rivals);
  if (found.visits >= total / 2) {
    const sections = mergeSections(found.crawls);
    const extra = sum(found.crawls.map((crawl) => crawl.extraVisits));
    return {
      basis: 'concluded', per100,
      text: `Probably mostly ${describeSections(sections)}. On ${describeDates(found.crawls.map((crawl) => crawl.date))}, rarely visited pages got ` +
        `${formatCount(extra)} more visits than usual, close to the ${formatCount(found.visits)} visits of this group. ` +
        'No report names both the device and the page, so Notice compared two reports.',
      sections: sections.slice(0, LISTED.sections),
      examples: examplesOf(found.crawls.flatMap((crawl) => crawl.pages), pages),
    };
  }
  return {
    basis: 'unknown', per100, sections: [], examples: [],
    text: landed === null ? SHARED_SCREEN
      : `Notice cannot say which pages it opened. Google Analytics lists the pages of ${landed.listedVisits === 0 ? 'none' : `only ${formatCount(landed.listedVisits)}`} of its ${formatCount(total)} visits.`,
  };
}

function mergeSections(crawls: Crawl[]): BotGroupPages['sections'] {
  return [...groupBy(crawls.flatMap((crawl) => crawl.sections), (entry) => entry.section)]
    .map(([name, entries]) => ({ section: name, visits: visitsOf(entries), usual: sum(entries.map((entry) => entry.usual)) }))
    .sort((left, right) => right.visits - left.visits || left.section.localeCompare(right.section));
}

const examplesOf = (rows: { page: number; visits: number }[], pages: VisitorPages): BotGroupPages['examples'] =>
  byPage(rows).slice(0, LISTED.examples).map(([page, visits]) => ({ page: pages.label(page), visits }));

const noFix = (why: string, affected: string, counts: Partial<BotFix> = {}): BotFix =>
  ({ text: why, conditions: null, catches: 0, othersMatched: 0, sameScreen: 0, affected, tests: [], ...counts });

/**
 * What a page could check to leave this group out of analytics, or why Notice
 * offers nothing. Only a device that contradicts itself makes a rule, for one
 * exact screen size, and only after counting every other visit with that size.
 */
function fixFor({ rows, judged }: Candidate, all: DeviceRow[], notDescribed: number, isSure: boolean): BotFix {
  const [{ browser, screen }] = rows;
  const total = visitsOf(rows);
  const kind = contradiction(rows.find((row) => contradiction(row) !== null) ?? rows[0]);
  const size = formatScreen(screen);
  if (kind === null) {
    return noFix('Notice offers no rule, because people use the same browser, system and screen.', 'A rule would also leave out people with this device.');
  }
  if (!isSure) {
    return noFix('Notice offers a rule only for a bot that it is very sure of.', `A rule could leave out ${CONTRADICTIONS[kind].who}.`);
  }
  const systems = systemsOf(rows.filter((row) => contradiction(row) !== null));
  const device = `${browser} on ${listed(systems.map(systemName), 5)} with a ${size} screen`;
  const own = new Set<DeviceRow>(rows);
  const matches = (row: DeviceRow) => row.browser === browser && row.screen === screen && systems.includes(row.os);
  const catches = visitsOf(rows.filter((row) => matches(row) && !row.sourced));
  const sameScreen = visitsOf(all.filter((row) => row.screen === screen && (row.sourced || !own.has(row))));
  const othersMatched = visitsOf(all.filter((row) => matches(row) && (row.sourced || !own.has(row))));
  const counted = `In all the days of this report Google Analytics lists ${plural(sameScreen, 'other visit')} with a ${size} screen, and the rule would leave out ${othersMatched === 0 ? 'none' : formatCount(othersMatched)} of them.` +
    (notDescribed > 0 ? ` This covers listed visits only: Google Analytics gave no device details for ${plural(notDescribed, 'more visit')}, and some of those can match too.` : '');
  if (othersMatched > catches * WRONGLY_AFFECTED) {
    return noFix('Notice offers no rule, because visitors outside this group have the same browser, system and screen.',
      `A rule for ${device} would also leave out ${plural(othersMatched, 'visit')} that do not belong to this group.`, { othersMatched, sameScreen });
  }
  const uncovered = total - catches;
  return {
    conditions: { browsers: [browser], operatingSystems: [...systems].sort(), screens: [screen] },
    catches, othersMatched, sameScreen,
    text: `Do not count a visit when the browser is ${browser}, the system is ${systems.map(plainSystem).join(' or ')} and the screen is exactly ${size}.` +
      (uncovered >= total * 0.1 ? ` This covers ${formatCount(catches)} of its ${formatCount(total)} visits.${hasSign(judged, 'changes-system') ? ' On its other systems real phones have the same screen.' : ''}` : ''),
    affected: `The rule would also leave out ${CONTRADICTIONS[kind].who}. ${counted}`,
    tests: [
      `Open the site with the browser's developer tools set to ${device}. The visit is not counted.`,
      'Open it on an ordinary computer and on a phone. Both visits are counted.',
    ],
  };
}

function technical(rows: DeviceRow[]): BotGroup['technical'] {
  const totals = totalsOf(rows);
  const top = (key: (row: DeviceRow) => string) => ranked(rows, key).slice(0, LISTED.technical).map(([value, visits]) => `${value || '(not set)'} (${formatCount(visits)})`);
  const round = (value: number | null) => (value === null ? null : Math.round(value * 1000) / 1000);
  return {
    browsers: top((row) => row.browser), versions: top((row) => row.version), operatingSystems: top((row) => row.os),
    screens: top((row) => row.screen), languages: top((row) => row.language), channels: top((row) => row.channel),
    pagesPerVisit: round(pagesPerVisit(totals)), engagedShare: round(engagedShare(totals)), secondsPerVisit: round(secondsPerVisit(totals)),
  };
}

/** Direct visits and how many of them were engaged. */
const directOf = (rows: DeviceRow[]): BotGroup['direct'] => {
  const totals = totalsOf(rows.filter((row) => row.channel === 'Direct'));
  return { visits: totals.visits, engaged: totals.engaged };
};

interface CountedCrawl { crawl: Crawl; visits: number }

const SEVERAL_PARTS = 'several-parts';

/** Crawls of the same part of the site are one group. Its name comes from the
 * pages, so it stays when the first day leaves the report. */
function crawlGroups(crawls: CountedCrawl[], seen: SeenDays, posthog: PosthogCheck, hasDevices: (date: string) => boolean, usualSpread: number | null, pages: VisitorPages): BotGroup[] {
  // Where known visitors spread out in the same way, a crawl looks like them.
  const peopleSpread = usualSpread !== null && usualSpread > SPREAD.people;
  return [...groupBy(crawls, (entry) => entry.crawl.mainPart ?? SEVERAL_PARTS)].map(([part, run]): BotGroup => {
    const largest = run.reduce((left, right) => (right.visits > left.visits ? right : left)).crawl;
    const count = Math.round(largest.extraPages);
    const sections = mergeSections(run.map((entry) => entry.crawl));
    const support = posthog(largest.date, largest.extraVisits);
    const days = run.map(({ crawl, visits }): BotGroupDay => ({ date: crawl.date, visits, unclear: visits, engaged: null, version: null })) as Some<BotGroupDay>;
    const perPage = largest.extraVisits / largest.extraPages;
    const each = perPage < 1.25 ? 'about one visit' : perPage < 2.5 ? 'one or two visits' : 'a few visits';
    const direct = run.map(({ crawl, visits }) => ({ visits: Math.round(visits * crawl.direct.share), engaged: crawl.direct.engaged }));
    return {
      id: `pages:${part.replace(/ /g, '-')}`, kind: 'page-crawl',
      name: `Visits to ${formatCount(count)} rarely visited pages`,
      verdict: 'unclear', certainty: null, leaning: peopleSpread ? null : 'bot',
      why: `On ${formatDay(largest.date)} about ${formatCount(count)} rarely visited pages each got ${each}. ` + (peopleSpread
        ? 'Visitors from known sources spread out here in the same way, so these can be people who each look something up.'
        : 'A program that walks through a site does that, and so do people who each look up a page of their own.'),
      visits: visitsOf(run), firstSeen: days[0].date, lastSeen: lastOf(days).date, days,
      status: groupStatus(days, seen, null),
      provisionalDates: run.filter((entry) => entry.crawl.provisional).map((entry) => entry.crawl.date),
      evidence: [
        evidence('one-visit-per-page', 'supporting',
          'Far more pages than usual got a visit without a known source, and most got only one or two.',
          `${formatCount(largest.extraPages + largest.usualPages)} rarely visited pages on ${formatDay(largest.date)}, against about ${formatCount(largest.usualPages)} on a comparable day.`, [ACQUISITION]),
        evidence('parts', 'context', `The visits went mostly to ${describeSections(sections)}.`,
          sections.slice(0, LISTED.sections).map((entry) => `${entry.section} ${formatCount(entry.visits)}, usually ${formatCount(entry.usual ?? 0)}`).join('; '), [ACQUISITION]),
        ...(support ? [support] : []),
      ],
      missing: [
        run.some((entry) => hasDevices(entry.crawl.date))
          ? 'The device report does not show one device behind these visits.'
          : 'Google Analytics device data was not collected for these days, so Notice cannot see what the visitors used.',
        'This report has no reading time and no page views, so Notice cannot see what the visitors did.',
        'The number of visits is an estimate: what came on top of a usual day.',
      ],
      pages: {
        basis: 'read', per100: null, text: sentence(`mostly ${describeSections(sections)}`), sections: sections.slice(0, LISTED.sections),
        examples: examplesOf(largest.pages, pages),
      },
      fix: noFix('Notice offers no rule. It knows the pages of these visits and not their device.', 'A rule on pages would also leave out the people who read them.'),
      direct: {
        visits: visitsOf(direct),
        engaged: direct.reduce((total: number | null, entry) => plus(total, entry.engaged === null ? null : Math.round(entry.engaged * entry.visits)), 0),
      },
      technical: {
        browsers: [], versions: [], operatingSystems: [], screens: [], languages: [], channels: [],
        pagesPerVisit: null, engagedShare: null, secondsPerVisit: null,
      },
    };
  });
}

// ---------------------------------------------------------------------------
// Crowds of people
// ---------------------------------------------------------------------------

interface CrowdInput {
  rows: AcquisitionRow[];
  marks: Map<string, DayMarks>;
  devices: DeviceRow[];
  landings: LandingRow[];
  /** Visits that a bot, a group that looks like one, or a page crawl explains. */
  automated: VisitsOn;
  /** Screens whose visits without a known source belong to a bot. */
  botScreens: Set<string>;
  pages: VisitorPages;
}

const SOURCE_NAMES: Record<string, string> = {
  google: 'Google', bing: 'Bing', duckduckgo: 'DuckDuckGo', yahoo: 'Yahoo', 'classroom.google.com': 'Google Classroom',
};
/** A link can name any source, so only the cleaned name is shown. */
const sourceName = (source: string): string => SOURCE_NAMES[source] ?? cleanSource(source);
const sourceId = (source: string): string => (cleanSource(source) === source ? source : `${cleanSource(source)}~${codeOf(source)}`);

/** One day's visits, by what the signs need. */
interface DayVisits { visits: number; known: number; engaged: number | null; sources: Map<string, number> }

function byDay(rows: AcquisitionRow[]): Map<string, DayVisits> {
  const days = new Map<string, DayVisits>();
  for (const row of rows) {
    const day = days.get(row.date) ?? { visits: 0, known: 0, engaged: 0, sources: new Map<string, number>() };
    day.visits += row.visits;
    day.engaged = plus(day.engaged, row.engaged);
    if (row.sourced) {
      day.known += row.visits;
      day.sources.set(row.source, (day.sources.get(row.source) ?? 0) + row.visits);
    }
    days.set(row.date, day);
  }
  return days;
}

/** Signs that people make together. A bot can hide in a busy day, and the usual
 * visitors of that day would vouch for it, so every sign is read from what came
 * on top of a usual day. */
function crowdSigns(byDate: Map<string, DayVisits>, days: string[], dates: string[]): BotEvidence[] {
  const reference = dates.filter((date) => !days.includes(date));
  const extraOf = (value: (day: DayVisits | undefined) => number): number => {
    const usual = median(reference.map((date) => value(byDate.get(date))));
    return sum(days.map((date) => value(byDate.get(date)) - usual));
  };
  const extra = extraOf((day) => day?.visits ?? 0);
  const found: BotEvidence[] = [];
  const known = extraOf((day) => day?.known ?? 0);
  if (known >= extra * PEOPLE_SIGNS.knownSource) {
    const top = [...new Set(days.flatMap((date) => [...(byDate.get(date)?.sources.keys() ?? [])]))]
      .filter(isKnown)
      .map((source) => ({ source, visits: extraOf((day) => day?.sources.get(source) ?? 0) }))
      .filter((entry) => entry.visits >= extra * 0.05)
      .sort((left, right) => right.visits - left.visits || left.source.localeCompare(right.source));
    found.push(evidence('known-source', 'supporting',
      top.length > 0 ? `They came from ${listed(top.map((entry) => sourceName(entry.source)))}.` : 'They came from many known places.',
      `${formatShare(Math.min(1, known / extra))} of the extra visits have a known source.${top.length > 0 ? ` ${top.slice(0, 3).map((entry) => `${sourceName(entry.source)} ${formatCount(entry.visits)}`).join(', ')}.` : ''}`, [ACQUISITION]));
  }
  if ([...byDate.values()].every((day) => day.engaged !== null)) {
    const engaged = extraOf((day) => day?.engaged ?? 0);
    if (engaged >= extra * PEOPLE_SIGNS.engaged) {
      found.push(evidence('stayed', 'supporting', 'Most of them stayed to read.', `Google Analytics counts ${formatShare(Math.min(1, engaged / extra))} of the extra visits as engaged.`, [ACQUISITION]));
    }
  }
  return found;
}

/** Many devices and more than one page: what a page or device report adds. */
function describedSigns(described: { visits: number; views: number | null; kind: string }[], from: string): BotEvidence[] {
  const visits = visitsOf(described);
  const found: BotEvidence[] = [];
  const views = described.every((row) => row.views !== null) ? sum(described.map((row) => row.views ?? 0)) / visits : null;
  if (views !== null && views >= PEOPLE_SIGNS.pagesPerVisit) {
    found.push(evidence('several-pages', 'supporting', 'Many of them read more than one page.', `${views.toFixed(2)} pages per visit.`, [from]));
  }
  const kinds = ranked(described, (row) => row.kind);
  const top = kinds[0]?.[1] ?? 0;
  if (kinds.length >= PEOPLE_SIGNS.devices && top <= visits * PEOPLE_SIGNS.topDevice) {
    found.push(evidence('many-devices', 'supporting', 'They used many different devices.',
      `At least ${formatCount(kinds.length)} kinds. The most common one made ${formatShare(top / visits)} of the visits.`, [from]));
  }
  return found;
}

const NO_DEVICE_DATA = 'Google Analytics device data was not collected for these days, so Notice cannot see what the visitors used.';

function judgeCrowd(signs: BotEvidence[], withDevices: boolean, provisional: boolean): Pick<BotCrowd, 'verdict' | 'certainty' | 'leaning' | 'why' | 'provisional' | 'missing' | 'evidence'> {
  // Staying and fading can both be made by a script. One of the other signs has
  // to be there.
  const people = signs.length >= PEOPLE_SIGNS.needed && signs.some((item) => ['known-source', 'several-pages', 'many-devices'].includes(item.sign));
  const parts = signs.slice(0, 3).map((item) => item.text).join(' ');
  return {
    verdict: people ? 'people' : 'unclear',
    certainty: !people ? null : signs.length > PEOPLE_SIGNS.needed && withDevices && !provisional ? 'high' : 'medium',
    leaning: people || signs.length === 0 ? null : 'people',
    why: people ? parts : signs.length > 0 ? `${parts} Nothing looks automated, so they are probably people.` : 'Nothing looks automated, but nothing shows who they were.',
    provisional, evidence: signs, missing: withDevices ? [] : [NO_DEVICE_DATA],
  };
}

/** Consecutive days as one run. */
function runsOf(dates: string[]): Some<string>[] {
  const runs: Some<string>[] = [];
  for (const date of dates) {
    const run = runs[runs.length - 1];
    if (run && dayAfter(lastOf(run), 1) === date) run.push(date);
    else runs.push([date]);
  }
  return runs;
}

/** The Direct part of a crowd's visits above the usual number. */
function directPart(rows: AcquisitionRow[], extra: number): BotCrowd['direct'] {
  const direct = rows.filter((row) => row.channel === 'Direct');
  const [visits, engaged] = [visitsOf(direct), direct.map((row) => row.engaged).reduce(plus, 0)];
  const part = Math.round(Math.max(0, extra) * (visits / Math.max(1, visitsOf(rows))));
  return { visits: part, engaged: engaged === null ? null : Math.round(part * (engaged / Math.max(1, visits))) };
}

function findCrowds(input: CrowdInput): BotCrowd[] {
  const byDate = groupBy(input.rows, (row) => row.date);
  const dates = [...byDate.keys()].sort();
  if (dates.length - 1 < CRAWL.minReferenceDays) return [];
  const totals = new Map([...byDate].map(([date, rows]) => [date, visitsOf(rows)]));
  const totalOn: VisitsOn = (date) => totals.get(date) ?? 0;
  const usualDay = median(dates.map(totalOn));
  const isProvisional = (date: string) => input.marks.get(date)?.provisional ?? false;
  const devicesOn = groupBy(input.devices, (row) => row.date);
  const crowds: BotCrowd[] = [];

  const busy = dates.filter((date) => {
    const extra = totalOn(date) - usualDay;
    return totalOn(date) >= usualDay * BUSY.timesUsual && extra >= BUSY.extra && input.automated(date) < extra * BUSY.automated;
  });
  const busyDays = new Set(busy);
  const everyDay = byDay(input.rows);
  for (const run of runsOf(busy)) {
    const found = crowdSigns(everyDay, run, dates);
    const withDevices = run.every((date) => devicesOn.has(date));
    const when = formatDays(run[0], lastOf(run));
    crowds.push({
      ...judgeCrowd(found, withDevices, run.some(isProvisional)),
      id: `busy:${run[0]}`, kind: 'busy-days', from: run[0], to: lastOf(run), page: null, source: null,
      title: `${run.length === 1 ? 'Busy day' : 'Busy days'}, ${when}`,
      visits: sum(run.map(totalOn)), usual: Math.round(usualDay * run.length),
      days: run.map((date) => ({ date, extra: Math.round(totalOn(date) - usualDay) })),
      direct: directPart(run.flatMap((date) => byDate.get(date) ?? []), sum(run.map(totalOn)) - usualDay * run.length),
    });
  }

  const landingIndex = groupBy(input.landings, (row) => `${row.date}|${row.page}`);
  const pagePeaks: { crowd: BotCrowd; page: number }[] = [];
  const peaks = (kind: 'page' | 'source', key: (row: AcquisitionRow) => string, rows: AcquisitionRow[], told: (date: string, value: string) => boolean) => {
    for (const [value, members] of groupBy(rows, key)) {
      const page = kind === 'page' ? Number(value) : null;
      if (!(page === null ? isKnown(value) : input.pages.isKnown(page)) || visitsOf(members) < PEAK.extra) continue;
      const label = page === null ? sourceName(value) : input.pages.label(page);
      const own = groupBy(members, (row) => row.date);
      const visitsOn: VisitsOn = (date) => visitsOf(own.get(date) ?? []);
      const usual = median(dates.map(visitsOn));
      const high = dates.filter((date) => {
        const extra = visitsOn(date) - usual;
        // On a busy day everything rises. A page is news when it made most of it.
        return visitsOn(date) >= usual * PEAK.timesUsual && extra >= PEAK.extra && visitsOn(date) >= totalOn(date) * PEAK.dayShare &&
          (!busyDays.has(date) || extra >= (totalOn(date) - usualDay) / 2) && !told(date, value);
      });
      for (const run of runsOf(high)) {
        const [date] = run;
        const landings = kind === 'page' ? run.flatMap((day) => landingIndex.get(`${day}|${value}`) ?? []) : [];
        const fromBots = visitsOf(landings.filter((row) => input.botScreens.has(row.screen) && !row.sourced));
        const visits = sum(run.map(visitsOn));
        if (fromBots >= visits / 2) continue;
        const found = crowdSigns(byDay(members), run, dates);
        // The page report lists only its larger rows, so it speaks for a page
        // when it covers half of the visits.
        const described = visitsOf(landings) >= visits / 2;
        if (described) found.push(...describedSigns(landings.map((row) => ({ visits: row.visits, views: row.views, kind: row.screen })), LANDINGS));
        const peak = Math.max(...run.map(visitsOn));
        const peakDay = run.find((day) => visitsOn(day) === peak) ?? date;
        const after = [1, 2, 3].map((step) => dayAfter(peakDay, step)).filter((day) => byDate.has(day)).map(visitsOn);
        const [next = 0, second = 0] = after;
        if (after.length >= 2 && next >= Math.max(peak * 0.05, usual * 2) && next < peak && second <= next && second >= usual) {
          found.push(evidence('fades', 'supporting', 'The visits faded over the next days, as they do when people pass a link on.',
            `${formatCount(peak)}, then ${after.map(formatCount).join(', ')}.`, [ACQUISITION]));
        }
        const judged = judgeCrowd(found, described, run.some(isProvisional));
        // As many bot visits on the same days explain the rise better.
        if (judged.verdict !== 'people' && sum(run.map(input.automated)) >= (visits - usual * run.length) / 2) continue;
        const crowd: BotCrowd = {
          ...judged,
          id: `${kind}:${page === null ? sourceId(value) : input.pages.idOf(page)}:${date}`, kind, from: date, to: lastOf(run),
          page: page === null ? null : label, source: page === null ? label : null,
          title: `Many visits ${page === null ? 'from' : 'to'} ${label}, ${formatDays(date, lastOf(run))}`,
          visits, usual: Math.round(usual * run.length),
          days: run.map((day) => ({ date: day, extra: Math.round(visitsOn(day) - usual) })),
          direct: directPart(run.flatMap((day) => own.get(day) ?? []), visits - usual * run.length),
        };
        crowds.push(crowd);
        if (page !== null) pagePeaks.push({ crowd, page });
      }
    }
  };
  peaks('page', (row) => String(row.page), input.rows, () => false);
  peaks('source', (row) => row.source, input.rows.filter((row) => row.sourced), (date, value) => {
    const visits = (byDate.get(date) ?? []).filter((row) => row.sourced && row.source === value);
    return pagePeaks.some(({ crowd, page }) => crowd.from <= date && crowd.to >= date &&
      visitsOf(visits.filter((row) => row.page === page)) >= visitsOf(visits) / 2);
  });
  // A page or a source that made most of a busy time says it better.
  const extra = (crowd: BotCrowd) => crowd.visits - crowd.usual;
  const explained = (crowd: BotCrowd) => crowd.kind === 'busy-days' &&
    crowds.some((other) => other.kind !== 'busy-days' && other.from <= crowd.to && other.to >= crowd.from && extra(other) >= extra(crowd) / 2);
  return crowds.filter((crowd) => !explained(crowd))
    .sort((left, right) => (right.visits - right.usual) - (left.visits - left.usual) || left.id.localeCompare(right.id))
    .slice(0, LISTED.crowds)
    .sort((left, right) => left.from.localeCompare(right.from) || left.id.localeCompare(right.id));
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

export type BotFamilies = ReadonlyMap<string, readonly Row[]>;

/** Everything Notice can say about who visited, from a panel's report families. */
export function detectBots(families: BotFamilies): BotReport {
  const read = (name: string): Row[] => [...(families.get(name) ?? [])];
  const deviceRows = read('ga4-visitor-devices');
  const landingRows = read('ga4-visitor-landings');
  const acquisitionRows = read('ga4-landing-page-acquisition');
  const deviceMarks = dayMarks(deviceRows, describesDevice);
  const landingMarks = dayMarks(landingRows, () => true);
  const pageMarks = dayMarks(acquisitionRows, () => true);
  const deviceDays = seenDays(deviceMarks);
  const dates = [...new Set([...deviceDays.all, ...pageMarks.keys()])].sort();
  const [start] = dates;
  const end = dates[dates.length - 1];
  if (start === undefined || end === undefined) {
    return {
      version: 1, state: 'not-collected', detail: 'No Google Analytics visits have been collected yet.', window: null,
      days: [], groups: [], groupsNotListed: { groups: 0, visits: 0 }, crowds: [], notes: [], direct: null, missing: [],
    };
  }

  const pages = new VisitorPages();
  const devices = readDevices(deviceRows);
  const landings = readLandings(landingRows, pages);
  const acquisition = readAcquisition(acquisitionRows, pages);
  // How known visitors move through the site: from the report that lists every
  // page, or from the listed rows of the other one.
  const known = (rows: { page: number; visits: number; sourced: boolean; date: string }[], marks: Map<string, DayMarks>) =>
    rows.filter((row) => row.sourced && !marks.get(row.date)?.provisional && pages.isKnown(row.page));
  const usual = usualVisitors(devices, acquisition.length > 0 ? known(acquisition, pageMarks) : known(landings, landingMarks));
  const posthog = posthogCheck(read('posthog-web-daily'), [{ name: ACQUISITION, marks: pageMarks }, { name: DEVICES, marks: deviceMarks }]);
  const crawls = findCrawls(acquisition, pageMarks, pages);
  const candidates = nameApart(leanWithCrawls(groupDevices(devices, usual, landings, landingMarks), crawls));
  const notDescribed = sum([...deviceMarks.values()].map((mark) => mark.undescribed));
  // Groups that may have made a page crawl: nobody read, and the page report does
  // not show them on a few pages.
  const walkers = groupBy(candidates.filter(({ judged, landed }) => (judged.verdict === 'bot' || hasSign(judged, 'nobody-read')) && !staysOnFewPages(landed))
    .flatMap((candidate) => candidate.rows), (row) => row.date);
  const walkersOn: VisitsOn = (date) => visitsOf(walkers.get(date) ?? []);

  const deviceGroups = candidates.map((candidate): BotGroup => {
    const { rows, judged } = candidate;
    const isBot = judged.verdict === 'bot';
    const days = groupDays(rows, isBot && sourcedAreBots(rows, usual));
    const last = lastOf(days).date;
    const largest = days.reduce((left, right) => (right.visits > left.visits ? right : left));
    const support = isBot && largest.visits >= MIN_ORDINARY_VISITS ? posthog(largest.date, largest.visits) : null;
    return {
      id: candidate.id, kind: 'device', name: candidate.name,
      verdict: judged.verdict, certainty: judged.certainty, leaning: judged.leaning, why: judged.why,
      visits: visitsOf(rows), firstSeen: days[0].date, lastSeen: last, days,
      status: groupStatus(days, deviceDays, doubtAbout(rows, devices, deviceMarks)),
      provisionalDates: days.filter((day) => deviceMarks.get(day.date)?.provisional).map((day) => day.date),
      evidence: [...judged.evidence, ...(support ? [support] : [])],
      missing: judged.missing,
      pages: pagesOf(candidate, crawls, walkersOn, pages),
      ...(isBot ? { fix: fixFor(candidate, devices, notDescribed, judged.certainty === 'high') } : {
        fix: noFix('Notice offers no rule while it cannot tell what this is.', 'A rule could leave out people.'),
        fixIfBot: fixFor(candidate, devices, notDescribed, true),
      }),
      direct: directOf(rows),
      technical: technical(rows),
    };
  });

  // A crawl that a device already explains is not counted twice.
  const counted = crawls.flatMap((crawl): CountedCrawl[] => {
    const left = Math.round(crawl.extraVisits - walkersOn(crawl.date));
    return !deviceMarks.has(crawl.date) ? [{ crawl, visits: Math.round(crawl.extraVisits) }]
      : left >= Math.max(MIN_ORDINARY_VISITS, crawl.extraVisits / 2) ? [{ crawl, visits: left }] : [];
  });
  const pageGroups = crawlGroups(counted, seenDays(pageMarks), posthog, (date) => deviceMarks.has(date), differentPages(usual.perPage, SPREAD.sample), pages);
  const days = sortDays(dates, deviceMarks, pageMarks, deviceGroups, counted);

  const all = [...deviceGroups, ...pageGroups].sort((left, right) => right.visits - left.visits || left.id.localeCompare(right.id));
  const groups = [
    ...all.filter((group) => group.verdict === 'bot').slice(0, LISTED.bot),
    ...all.filter((group) => group.verdict === 'unclear' && group.visits >= MIN_BOT_VISITS).slice(0, LISTED.unclear),
  ];
  const shown = new Set(groups);
  const hidden = all.filter((group) => !shown.has(group));
  const suspectsOn = new Map(ranked(all.filter((group) => group.verdict === 'bot' || group.leaning === 'bot').flatMap((group) => group.days), (day) => day.date));
  const crowds = findCrowds({
    rows: acquisition, marks: pageMarks, devices, landings, pages,
    automated: (date) => suspectsOn.get(date) ?? 0,
    botScreens: new Set(candidates.filter((candidate) => candidate.judged.verdict === 'bot' && candidate.landed).map((candidate) => candidate.rows[0].screen)),
  });

  const visits = visitsOf(days);
  const direct = directOf(devices);
  const pageOnly = days.filter((day) => day.basis === 'pages').length;
  const absent = datesBetween(start, end).filter((date) => !deviceMarks.has(date) && !pageMarks.has(date));
  const cut = days.filter((day) => day.truncated).map((day) => day.date);
  const [firstDeviceDate] = deviceDays.all;
  return {
    version: 1,
    state: visits < BOT_MIN_VISITS_FOR_SHARE ? 'not-enough-data' : 'ready',
    detail: `${plural(visits, 'visit')} in ${plural(days.length, 'day')}.` +
      (visits < BOT_MIN_VISITS_FOR_SHARE ? ` Notice needs ${BOT_MIN_VISITS_FOR_SHARE} to say how many look automated.` : ''),
    window: { start, end },
    days, groups, crowds,
    groupsNotListed: { groups: hidden.length, visits: visitsOf(hidden) },
    notes: notesFor(days, groups, crowds, crawls),
    direct: direct.visits === 0 || firstDeviceDate === undefined ? null
      : { from: firstDeviceDate, to: deviceDays.all[deviceDays.all.length - 1] ?? firstDeviceDate, ...direct },
    missing: [
      ...(absent.length > 0 ? [`No visits were collected for ${describeDates(absent)}. Notice cannot know whether bots came then.`] : []),
      ...(cut.length > 0 ? [`Google Analytics cut its report for ${describeDates(cut)}, so there were more visits than shown.`] : []),
      ...(pageOnly > 0 ? [`${plural(pageOnly, 'day')} without device data. There Notice sees only which pages were opened.`] : []),
      ...(notDescribed > 0 ? [`Google Analytics gave no device details for ${plural(notDescribed, 'visit')}, so there can be more bots.`] : []),
      ...(usual.shortShare === null && deviceDays.all.length > 0 ? [`Fewer than ${MIN_KNOWN_VISITS} visits came from known sources with Chrome, Edge or Opera, so Notice does not know which browser versions are usual here.`] : []),
      ...(landingMarks.size === 0 && deviceDays.all.length > 0 ? ['Google Analytics pages by screen size were not collected, so Notice cannot say which pages a group opened.'] : []),
    ],
  };
}

function datesBetween(from: string, to: string): string[] {
  const dates: string[] = [];
  for (let date = from; date <= to; date = dayAfter(date, 1)) dates.push(date);
  return dates;
}

/** "Nov 30 to Dec 4 and Dec 8". */
const describeDates = (dates: string[]): string => listed(runsOf(dates).map((run) => formatDays(run[0], lastOf(run))), 6);

/** Groups with one name also say their screen, and then their language. */
function nameApart(candidates: Candidate[]): Candidate[] {
  const apart = (list: Candidate[], more: (row: DeviceRow) => string): Candidate[] => {
    const names = groupBy(list.filter((candidate) => visitsOf(candidate.rows) >= MIN_BOT_VISITS), (candidate) => candidate.name);
    return list.map((candidate) => ((names.get(candidate.name)?.length ?? 0) > 1
      ? { ...candidate, name: `${candidate.name}, ${more(candidate.rows[0])}` } : candidate));
  };
  return apart(apart(candidates, (row) => formatScreen(row.screen)), (row) => `language ${row.language}`);
}

/** Every visit of a day in exactly one place. */
function sortDays(dates: string[], deviceMarks: Map<string, DayMarks>, pageMarks: Map<string, DayMarks>, groups: BotGroup[], crawls: CountedCrawl[]): BotDay[] {
  const sorted = new Map<string, { bots: number; unclear: number }>();
  for (const group of groups) {
    for (const day of group.days) {
      const at = sorted.get(day.date) ?? { bots: 0, unclear: 0 };
      const bots = group.verdict === 'bot' ? day.visits - day.unclear : 0;
      sorted.set(day.date, { bots: at.bots + bots, unclear: at.unclear + day.visits - bots });
    }
  }
  const crawlOn = new Map(crawls.map((entry) => [entry.crawl.date, entry]));
  return dates.map((date): BotDay => {
    const crawl = crawlOn.get(date);
    const mark = deviceMarks.get(date);
    if (mark) {
      const { bots, unclear } = sorted.get(date) ?? { bots: 0, unclear: 0 };
      const people = mark.visits - mark.undescribed - bots - unclear;
      // No row names a crawl's visits, so they come out of the unchecked first.
      const fromUnchecked = Math.min(crawl?.visits ?? 0, mark.undescribed);
      const fromPeople = Math.min((crawl?.visits ?? 0) - fromUnchecked, people);
      return {
        date, basis: 'devices', visits: mark.visits,
        bots, unclear: unclear + fromUnchecked + fromPeople, people: people - fromPeople, notChecked: mark.undescribed - fromUnchecked,
        provisional: mark.provisional, truncated: mark.truncated,
      };
    }
    const page = pageMarks.get(date);
    const visits = page?.visits ?? 0;
    return {
      date, basis: 'pages', visits,
      bots: null,
      unclear: crawl?.visits ?? null,
      people: null, notChecked: visits - (crawl?.visits ?? 0),
      provisional: page?.provisional ?? false, truncated: page?.truncated ?? false,
    };
  });
}

/** One plain sentence for each day, or run of days, a reader would ask about. */
function notesFor(days: BotDay[], groups: BotGroup[], crowds: BotCrowd[], crawls: Crawl[]): BotNote[] {
  const notes = burstNotes({ days, groups });
  const told = (date: string) => notes.some((note) => note.kind === 'bot-burst' && note.date <= date && note.to >= date);
  for (const crawl of crawls.filter((entry) => !told(entry.date))) {
    const group = groups.find((entry) => entry.kind === 'page-crawl' && entry.days.some((day) => day.date === crawl.date));
    notes.push({
      date: crawl.date, to: crawl.date, kind: 'page-crawl', ref: group?.id ?? null, alert: false,
      text: `About ${formatCount(crawl.extraPages)} rarely visited pages got visits without a known source, mostly ${describeSections(crawl.sections)}. ` +
        'Notice cannot tell who it was.',
    });
  }
  for (const crowd of crowds) {
    notes.push({ date: crowd.from, to: crowd.to, kind: 'crowd', ref: crowd.id, alert: false, text: `${crowd.title}. ${crowd.why}` });
  }
  return notes.sort((left, right) => left.date.localeCompare(right.date));
}
