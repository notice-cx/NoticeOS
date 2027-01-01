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
// `bot` needs evidence that people are not known to produce together. Nobody
// stays, no visit opens a second page, on some day the group makes more visits
// than all visitors from known sources that GA4 describes by device, and its device
// is one of these:
//   1. One phone-size screen that names three systems or more, each with a mix of
//      shortened versions that were old at the time. Every visit must open
//      another page, on a site whose visitors keep coming to the same pages.
//   2. A square or page-long screen that hides its browser version, in a size
//      that is not known to be sold, and that no known visitor of the site has.
//      It must not keep coming to the same pages either, as far as GA4 lists them.
//      An old version is not enough: a streaming program shows a page in any size
//      that somebody types, in an old browser that states its full version.
//
// It is `high`, and gets a rule, only when the device also says what none can: a
// part of the first kind claims to be Chrome on an iPhone as no iPhone does, and
// no text size turns a square screen that is sold into one of the second kind.
//
// Visits are called people only when somebody stayed. Where nobody did, or where
// GA4 knows no device, they are `unclear` or `notChecked`, and not bots either.
//
// A page is known only where GA4 lists it. GA4 lists the largest rows of a day,
// so the pages of a group can be unknown, and then nothing is said about them.
// GA4's remainder row is `notChecked`, which is neither bot nor people.
//
// Every visit is shown in one place at most, so a person's answer about one row
// decides nothing about another: a group of devices, a campaign, or a busy page,
// source or day (`giveEachOnePlace`).
//
// Every other finding that says something about bots reads this report.

import type {
  BotCertainty, BotCrowd, BotDay, BotEvidence, BotFix, BotGroup, BotGroupDay, BotGroupPages, BotGroupState,
  BotKind, BotLeaning, BotNote, BotReport,
} from '../packages/contract/src/bot-detector.mts';
import { BOT_MIN_VISITS_FOR_SHARE, LEAST_KIND_VISITS, botCampaignId, botSourceId } from '../packages/contract/src/bot-detector.mts';
import { GONE_DAYS, absenceOf, burstNotes, describeSections, formatCount, listed } from '../packages/contract/src/bot-bursts.mts';
import { botCode, readBotSeries, writeBotSeries } from '../packages/contract/src/bot-corrections.mts';
import {
  VisitorPages, cleanBrowser, cleanChannel, cleanLanguage, cleanSource, cleanSystem, cleanVersion, codeOf, isOwnName, nameId,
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
/** What is usual is read from the two weeks that end with a visit's own day, so
 * it stays what it was when later days arrive. The first days of a report have
 * no such weeks before them and use the first two weeks there are. */
const USUAL_DAYS = 14;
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
 * computer's for "desktop site". Most people who set this screen by hand have a
 * current version. So each system must show three versions, and none in more than
 * three quarters, and most of them must be old at the time. Computers of schools
 * that are updated at different times do that too, so it names nobody alone.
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
/** Square displays that are sold: small ones for devices and terminals, a monitor
 * for offices with 1920 x 1920, one for air traffic control with 2048 x 2048, and
 * one with 2160 x 2160. A system that enlarges its text reports fewer pixels: in
 * steps of a quarter, and on Windows by any whole percentage up to 500. Other
 * sizes exist too. This list only says which are known.
 *
 * Windows rounds, and reports 1366 for 2048 at 150%. A Mac has no percentage. It
 * offers other resolutions, in whole pixels, so there 1366 is not that display. */
const SOLD_SQUARES = { widths: [480, 720, 800, 1080, 1440, 1920, 2048, 2160], wholeOnMac: 2048, steps: [100, 125, 150, 175, 200], maxPercent: 500 };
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
/** A group's pages are known when GA4 lists at least half of its visits. */
const PAGES_KNOWN = 0.5;
/** One day's visits are compared twenty at a time. */
const DAY_SAMPLE = 20;
/** Known visitors do not have a screen when it makes at most one known visit for
 * each hundred of the group. */
const KNOWN_WITH_SCREEN = 0.01;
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

/** A busy day has half as many visits again as the middle one of the same weekday,
 * where three others say what that is, and bots made less than a fifth of the
 * rise. Two more like it in other weeks make it a normal one. */
const BUSY = { timesUsual: 1.5, extra: 100, automated: 0.2, sameWeekdays: 3, repeated: 2 };
/** One page or source: five times its usual day, and a tenth of the whole day. */
const PEAK = { timesUsual: 5, extra: 100, dayShare: 0.1 };
/** What crowds of people do. Any one of these alone could be a bot. */
const PEOPLE_SIGNS = { knownSource: 0.6, engaged: 0.5, pagesPerVisit: 1.2, devices: 5, topDevice: 0.5, needed: 2 };
/** GA4 names no browser, system or screen for half of a crowd. */
const NO_DEVICE = 0.5;

/** A rule may match one other visit for each hundred of the group. */
const WRONGLY_AFFECTED = 0.01;

/** Groups in the report. Bots are what the owner acts on, so they get the room. */
const LISTED = { bot: 40, unclear: 20, crowds: 20, examples: 5, sections: 5, technical: 8, kinds: 60 };
/** Notice stores an analysis only up to a million bytes, and a group grows with
 * each day it comes. This leaves half of them to the other sections. */
const REPORT_BYTES = 500_000;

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
  /** Those of them in rows of their own. The others are in the remainder row,
   * whose devices GA4 knows and only adds up. */
  noDevice: number;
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
    const day = days.get(date) ?? { provisional: false, truncated: false, visits: 0, undescribed: 0, noDevice: 0, cutoff: null };
    day.provisional ||= isTrue(row.provisional);
    day.truncated ||= isTrue(row.provider_truncated);
    day.visits += visits;
    if (!describes(row)) day.undescribed += visits;
    if (!describes(row) && !isRemainder(row)) day.noDevice += visits;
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

/** Visits of a row on one day. They have one device, one source or one page, and no
 * name where no report says which. */
interface KindPart { name: string | null; date: string; visits: number; engaged?: number | null }

/** What Google Analytics names in a row, the largest first. A row can have another
 * name in the next report, and these keep theirs. */
function kindsOf(dates: string[], parts: KindPart[]): BotKind[] {
  const named = parts.flatMap((part) => (part.name === null ? [] : [{ ...part, name: part.name }]));
  const kinds = ranked(named, (part) => part.name);
  const [largest] = kinds;
  if (largest && largest[1] === visitsOf(parts)) return [{ code: botCode(largest[0]) }];
  const own = groupBy(named, (part) => part.name);
  const write = (days: { date: string; visits: number }[]): string => {
    const on = new Map(ranked(days, (day) => day.date));
    return writeBotSeries(dates.map((date) => on.get(date) ?? 0));
  };
  return kinds.slice(0, LISTED.kinds).map(([name]): BotKind => {
    const days = own.get(name) ?? [];
    return {
      code: botCode(name), visits: write(days),
      ...(days.every(({ engaged }) => engaged != null) ? { engaged: write(days.map(({ date, engaged }) => ({ date, visits: engaged ?? 0 }))) } : {}),
    };
  });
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

const weekdayOf = (date: string): number => new Date(`${date}T00:00:00Z`).getUTCDay();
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
 *   - a square screen: EIZO sold a 1920 x 1920 monitor, kiosks have them, and a
 *     streaming program reports the size that somebody typed;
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

/** `people`: what speaks for people, when nothing that they did does. */
const CONTRADICTIONS: Record<Contradiction, { text: (row: DeviceRow) => string; short: (row: DeviceRow) => string; people: string; who: string }> = {
  'phone-screen': {
    text: (row) => `Its screen is ${formatScreen(row.screen)}, the size of a phone, but it says it is ${systemName(row.os)}. The phone view of a browser's developer tools does that too.`,
    short: (row) => `it says it is ${systemName(row.os)}, but its screen has the size of a phone`,
    people: 'People who look at the site in the phone view of a browser have the same screen.',
    who: 'people who look at the site in the phone view of their browser\'s developer tools, set to exactly this size, such as its own developers',
  },
  'square-screen': {
    text: (row) => `Its screen is exactly square, ${formatScreen(row.screen)}. Square monitors exist, but few people have one.`,
    short: () => 'its screen is exactly square, which is rare',
    people: 'People have such screens too, and a streaming program shows a page in any size that somebody types.',
    who: 'people with a square screen of exactly this size, such as a kiosk or an office with square monitors, and people who show the page in a streaming program at this size',
  },
  'page-long-screen': {
    text: (row) => `Its screen is ${formatScreen(row.screen)}, taller than an 8K monitor on its side. Tools that take pictures of whole pages report such sizes.`,
    short: () => 'its screen is taller than an 8K monitor on its side',
    people: 'You or somebody else may take pictures of whole pages with such a tool.',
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
  /** Whether a row hides its version at a time when few known visitors did.
   * Unknown is not odd: a site that cannot tell does not use the sign. */
  isOddlyShort: (row: DeviceRow) => boolean;
  /** Whether nearly nobody with a known source had this version then. */
  isRare: (row: DeviceRow) => boolean;
  /** Whether most visitors with a known source had a newer version then. */
  isBehind: (row: DeviceRow) => boolean;
  /** Known visits up to a day: all of them, and those with a screen. */
  knownUntil: (date: string, screen: string) => { visits: number; withScreen: number };
  knownOn: VisitsOn;
  /** `differentPages` of known visitors around the days of a group, or null. */
  spread: (from: string, to: string, sample: number) => number | null;
}

type Versions = Map<string, { common: Set<string>; newest: number; all: [version: number, share: number][] }>;

/** One kind of device, as it is told apart in ids. */
const deviceOf = (row: DeviceRow) => `${row.browserId}:${row.osId}:${row.screen}:${row.language}`;
const ownSystem = (row: DeviceRow) => `${row.browserId}|${row.osId}`;

/** The versions that known visitors of some days had, by browser and system. Few
 * of them run Linux. The other systems then say what is usual. */
function versionsOf(known: DeviceRow[]): Versions {
  const versions: Versions = new Map();
  for (const key of [ownSystem, (row: DeviceRow) => row.browserId]) {
    for (const [name, members] of groupBy(known, key)) {
      const total = visitsOf(members);
      if (total < MIN_KNOWN_VISITS) continue;
      const all = ranked(members, (row) => major(row.version)).filter(([version]) => version !== '');
      const common = all.filter(([, visits]) => visits / total > RARE_VERSION_SHARE).map(([value]) => value);
      versions.set(name, { common: new Set(common), newest: Math.max(0, ...common.map(Number)), all: all.map(([version, visits]) => [Number(version), visits / total]) });
    }
  }
  return versions;
}

function shortShareOf(known: DeviceRow[]): number | null {
  const chromium = known.filter((row) => CHROMIUM.has(row.browser));
  const visits = visitsOf(chromium);
  return visits < MIN_KNOWN_VISITS ? null : visitsOf(chromium.filter(isShort)) / visits;
}

function usualVisitors(rows: DeviceRow[], pages: { page: number; visits: number; date: string }[]): Usual {
  const known = rows.filter((row) => row.sourced && !row.provisional);
  const byDate = groupBy(known, (row) => row.date);
  const pagesByDate = groupBy(pages, (row) => row.date);
  const knownByDate = new Map(ranked(rows.filter((row) => row.sourced), (row) => row.date));
  /** The first and last day that say what was usual from one day to another. */
  const around = (from: string, to: string, first: string): [string, string] => {
    const start = [from, dayAfter(to, 1 - USUAL_DAYS)].sort()[0] ?? from;
    return start >= first ? [start, to] : [first, [to, dayAfter(first, USUAL_DAYS - 1)].sort()[1] ?? to];
  };
  const firstDevices = firstOf(rows);
  const firstPages = [...pagesByDate.keys()].sort()[0] ?? '';
  const within = <T,>(days: Map<string, Some<T>>, [from, to]: [string, string]): T[] =>
    [...days].filter(([date]) => date >= from && date <= to).flatMap(([, members]) => members);
  const times = new Map<string, { versions: Versions; shortIsOdd: boolean }>();
  const at = ({ date }: DeviceRow) => {
    const days = around(date, date, firstDevices);
    const found = times.get(days[1]);
    if (found) return found;
    const then = within(byDate, days);
    const share = shortShareOf(then);
    const time = { versions: versionsOf(then), shortIsOdd: share !== null && share <= SHORT_VERSION_USUAL };
    times.set(days[1], time);
    return time;
  };
  const usualFor = (row: DeviceRow) => {
    const { versions } = at(row);
    return versions.get(ownSystem(row)) ?? versions.get(row.browserId);
  };
  const spreads = new Map<string, number | null>();
  return {
    shortShare: shortShareOf(known),
    isOddlyShort: (row) => isShort(row) && at(row).shortIsOdd,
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
    knownUntil: (date, screen) => {
      const until = known.filter((row) => row.date <= date);
      return { visits: visitsOf(until), withScreen: visitsOf(until.filter((row) => row.screen === screen)) };
    },
    knownOn: (date) => knownByDate.get(date) ?? 0,
    spread: (from, to, sample) => {
      const days = around(from, to, firstPages);
      const key = `${days.join()}|${sample}`;
      const found = spreads.get(key);
      if (found !== undefined) return found;
      const spread = differentPages(ranked(within(pagesByDate, days), (row) => String(row.page)).map(([, visits]) => visits), sample);
      spreads.set(key, spread);
      return spread;
    },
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

/** Where the visits of a group landed, as far as the page report lists them. */
interface Landed {
  /** Visits of the group on days the page report covers. */
  visits: number;
  listedVisits: number;
  /** Different pages among the listed visits. */
  pages: number;
  rows: LandingRow[];
  /** The least and the most that `differentPages` of the group can be, or null
   * when its pages are not known or its visits are too few. */
  different: { least: number; most: number } | null;
  /** The same of known visitors around those days. */
  usual: number | null;
  /** `differentPages` of each day whose pages are known. */
  byDay: Map<string, number>;
  /** The day with the most different pages among those with enough visits to
   * measure it alone, or null. It stays what it was when later days arrive. */
  widest: { date: string; least: number } | null;
}

interface LandedDay { date: string; visits: number; unlisted: number; listed: Map<string, number>; cutoff: number; channels: number }

/** The visits of each page if the unlisted ones went to as few pages as they can
 * have: a row that is not listed is no larger than the smallest listed one, and
 * the Direct and Unassigned visits to one page are two rows. */
function onFewestPages(days: LandedDay[]): number[] {
  const pages = new Map<string, number>();
  for (const day of days) for (const [page, visits] of day.listed) pages.set(page, (pages.get(page) ?? 0) + visits);
  for (const day of days) {
    let left = day.unlisted;
    const put = (page: string, rows: number) => {
      const visits = Math.min(left, rows * day.cutoff);
      if (visits > 0) pages.set(page, (pages.get(page) ?? 0) + visits);
      left -= visits;
    };
    for (const [page] of [...pages].sort((one, other) => other[1] - one[1])) {
      if (left <= 0) break;
      put(page, day.listed.has(page) ? day.channels - 1 : day.channels);
    }
    for (let next = pages.size; left > 0; next += 1) put(`unlisted ${next}`, day.channels);
  }
  return [...pages.values()];
}

/** The same if every unlisted visit went to a page of its own. */
const onMostPages = (days: LandedDay[]): number[] => [
  ...ranked(days.flatMap((day) => [...day.listed].map(([page, visits]) => ({ page, visits }))), (row) => row.page).map(([, visits]) => visits),
  ...Array<number>(Math.round(sum(days.map((day) => day.unlisted)))).fill(1),
];

/** The least and the most different pages, or null when they are not known. A
 * smallest listed row without any visit says nothing about the rows that are not
 * listed, so the pages of its day are not known either. */
function spreadOf(days: LandedDay[], sample: number): Landed['different'] {
  const visits = visitsOf(days);
  if (days.some((day) => day.unlisted > 0 && day.cutoff <= 0)) return null;
  if (visits - sum(days.map((day) => day.unlisted)) < visits * PAGES_KNOWN) return null;
  const least = differentPages(onFewestPages(days), sample);
  const most = differentPages(onMostPages(days), sample);
  return least === null || most === null ? null : { least, most };
}

/**
 * Where the visits of a screen landed. The page report knows the screen and not
 * the browser, so this answers for a group only when the group makes nearly all
 * of the screen's visits without a known source, and the two reports agree.
 *
 * The page report lists the largest rows of a day and adds up the rest. What it
 * did not list is not known, so it is never stated, and where it is most of the
 * group, nothing is said about the group's pages at all.
 */
function landedOn(members: Some<DeviceRow>, all: DeviceRow[], landings: Map<string, Some<LandingRow>>, marks: Map<string, DayMarks>, usual: Usual): Landed | null {
  const screen = members[0].screen;
  const own = members.filter((row) => !row.sourced);
  const ownDays = groupBy(own, (row) => row.date);
  const onScreen = all.filter((row) => row.screen === screen && !row.sourced && ownDays.has(row.date));
  if (own.length === 0 || visitsOf(own) < visitsOf(onScreen) * SCREEN_IS_THE_GROUP) return null;
  const rows: LandingRow[] = [];
  const days: LandedDay[] = [];
  for (const [date, dayRows] of ownDays) {
    const mark = marks.get(date);
    if (!mark) continue;
    const found = landings.get(`${date}|${screen}`) ?? [];
    const visits = visitsOf(dayRows);
    const unlisted = Math.max(0, visits - visitsOf(found));
    if (mark.cutoff === null && visitsOf(found) * REPORTS_AGREE < visits) return null;
    days.push({
      date, visits, unlisted, listed: new Map(ranked(found, (row) => String(row.page))),
      cutoff: mark.cutoff ?? 1, channels: new Set(dayRows.map((row) => row.channel)).size,
    });
    rows.push(...found);
  }
  const visits = visitsOf(days);
  const listedVisits = visitsOf(rows);
  if (visits === 0 || listedVisits > visitsOf(onScreen) * REPORTS_AGREE) return null;
  const sample = visits >= SPREAD.sample ? SPREAD.sample : SPREAD.smallSample;
  const different = spreadOf(days, sample);
  const [widest = null] = days.flatMap((day) => {
    const spread = spreadOf([day], SPREAD.sample);
    return spread ? [{ date: day.date, least: spread.least }] : [];
  }).sort((left, right) => right.least - left.least || left.date.localeCompare(right.date));
  return {
    visits, listedVisits, rows, different, widest, pages: new Set(rows.map((row) => row.page)).size,
    usual: different && usual.spread(firstOf(own), lastDay(own), sample),
    byDay: new Map(days.flatMap((day): [string, number][] => {
      const spread = spreadOf([day], DAY_SAMPLE);
      return spread ? [[day.date, (spread.least + spread.most) / 2]] : [];
    })),
  };
}

/** Every visit opened another page, whatever the unlisted ones did: on all its
 * days together, or on one of them while the others still spread widely. A
 * program that walks through a site for weeks comes back to some pages. */
const walks = (landed: Landed | null): boolean => landed !== null && landed.different !== null &&
  (landed.different.least >= SPREAD.machine || ((landed.widest?.least ?? 0) >= SPREAD.machine && landed.different.least >= SPREAD.people));
/** A spread that this site's own visitors do not show. */
const walksUnlikePeople = (landed: Landed | null): boolean => walks(landed) && (landed?.usual ?? 1) <= SPREAD.people;
const staysOnFewPages = (landed: Landed | null): boolean => (landed?.different?.most ?? 1) < FEW_PAGES;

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
  /** Only the days that GA4 is still counting keep the certainty from `high`. */
  sureOnceCounted?: boolean;
  leaning: BotLeaning;
  evidence: BotEvidence[];
  missing: string[];
  why: string;
  /** What speaks for each side of a group that stays unclear. */
  sides?: { bot: string; people: string };
}

/** Both sides of an unclear group, each in sentences that stand alone, and the
 * sentence that joins them. */
const both = (bot: string, people: string): Required<Pick<Judged, 'why' | 'sides'>> =>
  ({ why: `${bot} But ${people.charAt(0).toLowerCase()}${people.slice(1)}`, sides: { bot, people } });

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
const hasSign = ({ evidence: found }: Pick<Judged, 'evidence'>, sign: string): boolean => found.some((item) => item.sign === sign);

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
  /** Nearly all versions are shortened, where few known visitors do that. */
  hidesVersion: boolean;
  found: BotEvidence[];
}

function behavior(rows: DeviceRow[], usual: Usual, landed: Landed | null): Behavior {
  const totals = totalsOf(rows);
  const pages = pagesPerVisit(totals);
  const seconds = secondsPerVisit(totals);
  const engaged = engagedShare(totals);
  const short = visitsOf(rows.filter(usual.isOddlyShort)) / totals.visits;
  const rare = visitsOf(rows.filter(usual.isRare)) / totals.visits;
  const signs = {
    totals,
    onePage: pages !== null && pages >= NO_PAGE_VIEWS && pages <= ONE_PAGE_PER_VISIT,
    unread: seconds !== null && engaged !== null && seconds <= NOBODY_READ_SECONDS && engaged <= NOBODY_READ_ENGAGED,
    stayed: somePart(rows, (part) => (engagedShare(part) ?? 0) >= STAYED),
    mostlyStayed: (engaged ?? 0) >= STAYED,
    reads: somePart(rows, (part) => (engagedShare(part) ?? 0) >= READS.engaged && (pagesPerVisit(part) ?? 0) >= READS.pagesPerVisit),
    hidesVersion: short >= NEARLY_ALL,
  };
  const found: BotEvidence[] = [];
  if (signs.hidesVersion) {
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
  const known = landed.usual === null ? '' : ` Of 100 visits from known sources about ${Math.round(landed.usual * 100)} do.`;
  const all = landed.listedVisits >= landed.visits;
  const detail = `The page report lists ${all ? 'the pages of all its visits by screen size' : `${formatCount(landed.listedVisits)} of its ${formatCount(landed.visits)} visits by screen size`}: ` +
    `${plural(landed.pages, 'different page')}.${all ? '' : ' The others were in rows too small to list.'}`;
  if (walks(landed)) {
    return [evidence('one-visit-per-page', walksUnlikePeople(landed) ? 'strong' : 'context',
      `It hardly ever opened a page twice: of 100 of its visits at least ${Math.floor(landed.different.least * 100)} went to different pages${
        landed.different.least < SPREAD.machine && landed.widest ? `, and on ${formatDay(landed.widest.date)} at least ${Math.floor(landed.widest.least * 100)}` : ''}.${known}`, detail, [DEVICES, LANDINGS, ACQUISITION], true)];
  }
  return staysOnFewPages(landed)
    ? [evidence('few-pages', 'context', 'Its visits went to the same pages again and again, as when people follow one link.', detail, [DEVICES, LANDINGS], true)] : [];
}

/** A group next to all visitors from known sources. Volume alone names nobody,
 * because a shared link brings many visits too. */
interface Outnumbered { date: string; visits: number; known: number }

/** The largest day on which it made more visits than all known visitors, if there
 * is one. Both counts are from the device report, on a day that GA4 did not cut. */
function outnumbersKnown(rows: DeviceRow[], usual: Usual, isWhole: (date: string) => boolean): Outnumbered | null {
  const days = ranked(rows.filter((row) => isWhole(row.date)), (row) => row.date).map(([date, visits]) => ({ date, visits, known: usual.knownOn(date) }));
  return days.find(({ visits, known }) => visits >= MIN_ORDINARY_VISITS && known >= MIN_BOT_VISITS && visits > known) ?? null;
}

/** Whether visitors from known sources do not have this screen. Counted up to the
 * group's last day, so one who comes weeks later does not change the answer. */
function nobodyKnownHas(rows: Some<DeviceRow>, usual: Usual): { visits: number; withScreen: number } | null {
  const known = usual.knownUntil(lastDay(rows), rows[0].screen);
  return known.visits >= RARE_SCREEN.minKnown && known.withScreen <= visitsOf(rows) * KNOWN_WITH_SCREEN ? known : null;
}

/** The page report can know more of them, so a sentence says which ones it counts. */
const KNOWN_BY_DEVICE = 'all visitors from known sources that Google Analytics describes by device';
const outnumberEvidence = ({ date, visits, known }: Outnumbered): BotEvidence => evidence('outnumbers-known-visitors', 'strong',
  `On ${formatDay(date)} it made more visits than ${KNOWN_BY_DEVICE}.`, `${formatCount(visits)} visits, against ${formatCount(known)}.`);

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

const pagesNotKnown = (listedVisits: number, visits: number): string =>
  `Notice cannot say which pages it opened. Google Analytics lists the pages of ${listedVisits === 0 ? 'none' : `only ${formatCount(listedVisits)}`} of its ${formatCount(visits)} visits.`;

/** What Notice could not see, for every kind of group. */
function gaps(rows: DeviceRow[], { totals }: Behavior, landed: Landed | null): string[] {
  const counting = visitsOf(rows.filter((row) => row.provisional));
  return [
    NO_NETWORK,
    ...(landed === null ? [SHARED_SCREEN] : []),
    ...(landed !== null && landed.listedVisits < landed.visits * PAGES_KNOWN ? [pagesNotKnown(landed.listedVisits, landed.visits)] : []),
    ...(landed !== null && landed.usual === null && landed.different !== null ? ['Too few visits came from known sources to say how people move through this site.'] : []),
    ...(totals.engaged === null || totals.seconds === null ? ['Google Analytics did not state for every visit whether anybody stayed to read.'] : []),
    ...(counting > 0 ? [`Google Analytics is still counting ${plural(counting, 'visit')} of this group. How many people read can still change.`] : []),
  ];
}

/** How sure Notice is of a bot. `isBeyondPeople` says that it did what no known
 * crowd does, which is more than a verdict needs. */
function sureness(rows: DeviceRow[], isBot: boolean, isBeyondPeople: boolean): Pick<Judged, 'certainty' | 'sureOnceCounted'> {
  const isSure = isBot && isBeyondPeople && visitsOf(rows) >= MIN_HIGH_CERTAINTY_VISITS;
  return { certainty: !isBot ? null : isSure && isCounted(rows) ? 'high' : 'medium', sureOnceCounted: isSure && !isCounted(rows) };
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

/** The visits on one phone-size screen that carry the evidence, or null without
 * it. `rows` shorten their version and have no known source.
 *
 * People can have the same phone. So only versions that were old at the time
 * count, and only days on which the screen also says what no phone says. */
function mixesSystems(rows: DeviceRow[], usual: Usual): Some<DeviceRow> | null {
  const isNoPhone = (row: DeviceRow) => NEVER_A_PHONE.has(row.os) || isNoIphone(row);
  const mixed = [...groupBy(rows, (row) => row.date).values()].filter((day) => {
    const old = day.filter(usual.isBehind);
    return old.some(isNoPhone) && new Set(old.map((row) => row.osId)).size > 1;
  }).flat();
  const week = busiestWeek(mixed);
  const visits = visitsOf(week);
  const old = [...groupBy(week, (row) => row.osId).values()].filter((system) => {
    const own = visitsOf(system);
    return own >= MANY_SYSTEMS.visits && own >= visits * MANY_SYSTEMS.share && visitsOf(system.filter(usual.isBehind)) > own * MANY_SYSTEMS.old;
  });
  const switching = old.filter(switchesVersions);
  const needed = switching.some(([row]) => isNoIphone(row)) ? MANY_SYSTEMS.withIos : MANY_SYSTEMS.systems;
  return visits >= MIN_BOT_VISITS && old.length >= MANY_SYSTEMS.systems && old.some(([row]) => NEVER_A_PHONE.has(row.os)) && switching.length >= needed
    ? some(mixed.filter(usual.isBehind)) : null;
}

type Leaning = Pick<Behavior, 'mostlyStayed' | 'reads' | 'unread' | 'stayed'>;

/** Which way an unclear group with an odd device looks. */
const leaningOf = (signs: Leaning, landed: Landed | null): BotLeaning =>
  (signs.mostlyStayed || signs.reads ? 'people' : signs.unread && !signs.stayed && !staysOnFewPages(landed) ? 'bot' : null);

/** Nobody stayed, no part of it did, and no visit opened a second page. */
const didNothing = (signs: Behavior): boolean => signs.onePage && signs.unread && !signs.stayed && !signs.reads;

/** What people did that a program rarely does, for the sentence about a group. */
const didLikePeople = (signs: Behavior): string =>
  (signs.reads ? 'Some of its visitors read several pages, as people do.' : `${signs.mostlyStayed ? 'Many' : 'Some'} of its visitors stayed, as people do.`);

function judgeSystems(rows: Some<DeviceRow>, usual: Usual, landed: Landed | null, isWhole: (date: string) => boolean): Judged {
  const signs = behavior(rows, usual, landed);
  const { totals } = signs;
  const outnumbered = outnumbersKnown(rows, usual, isWhole);
  const isBot = outnumbered !== null && didNothing(signs) && walksUnlikePeople(landed);
  const falseIphones = visitsOf(rows.filter(isNoIphone));
  const systems = ranked(rows, (row) => row.os);
  const versions = ranked(rows, (row) => major(row.version));
  return {
    verdict: isBot ? 'bot' : 'unclear',
    ...sureness(rows, isBot, falseIphones >= totals.visits * MANY_SYSTEMS.share),
    leaning: isBot ? null : leaningOf(signs, landed),
    missing: gaps(rows, signs, landed),
    evidence: [
      evidence('changes-system', 'strong',
        `It always has the same browser and the same phone-size screen, ${formatScreen(rows[0].screen)}, but says it runs on ${listed(systems.map(([os]) => systemName(os)), 5)}.`,
        systems.map(([os, visits]) => `${os} ${formatCount(visits)}`).join(', ')),
      evidence('changes-version', 'strong',
        `It keeps switching between browser versions that were already old: ${listed(versions.map(([version]) => version), 6)}. Most people who set such a screen by hand have a current version.`,
        versions.slice(0, LISTED.technical).map(([version, visits]) => `${version}: ${formatCount(visits)}`).join(', ')),
      ...(falseIphones > 0 ? [evidence('false-iphone', 'strong',
        'Part of it says it is Chrome on an iPhone and shortens its version, which Chrome does not do there.', `${plural(falseIphones, 'visit')}.`)] : []),
      ...(outnumbered ? [outnumberEvidence(outnumbered)] : []),
      ...signs.found, ...context(rows, totals),
    ],
    ...(isBot
      ? { why: `One phone-size screen says it runs on ${listed(systems.map(([os]) => plainSystem(os)), 5)}, with old browser versions. It hardly ever opened a page twice, and almost nobody stayed to read.` }
      : both('One phone-size screen names many systems with old browser versions.', signs.reads || signs.stayed ? didLikePeople(signs)
        : staysOnFewPages(landed) ? 'It kept coming to the same pages, as a class with one link does.'
          : 'People who try out the phone view on many computers can look the same.')),
  };
}

/** Many shortened versions at once on one rare screen. Computers that are updated
 * at different times, in shops or libraries, look the same. */
function mixesVersions(rows: Some<DeviceRow>, usual: Usual): boolean {
  if (!COMPUTERS.has(rows[0].os) || isPhoneScreen(rows[0])) return false;
  const known = usual.knownUntil(lastDay(rows), rows[0].screen);
  if (known.visits < RARE_SCREEN.minKnown || known.withScreen > Math.min(known.visits * RARE_SCREEN.share, visitsOf(rows) * (1 - NO_SOURCE_SHARE))) return false;
  const week = busiestWeek(rows);
  const visits = visitsOf(week);
  const versions = ranked(week, (row) => major(row.version));
  return visits >= MANY_VERSIONS.visits && versions.length >= MANY_VERSIONS.versions && (versions[0]?.[1] ?? visits) <= visits * MANY_VERSIONS.topVersion;
}

/** The percentage by which a system enlarged its text on a square screen that is
 * sold, when that leaves this width. Systems round to a pixel. */
const textSizes = ({ os, width }: DeviceRow): number[] => SOLD_SQUARES.widths.flatMap((sold) => {
  const percent = Math.round((sold * 100) / width);
  const size = (sold * 100) / percent;
  const fits = os === 'Macintosh' && sold === SOLD_SQUARES.wholeOnMac ? size === width : Math.abs(size - width) < 1;
  return percent >= 100 && percent <= SOLD_SQUARES.maxPercent && fits ? [percent] : [];
});

/** How well people are known to have a device. `common`: a phone's screen on
 * Windows is what the phone view of every browser shows, and some square screens
 * are sold. `possible`: a person can have set an unusual text size on one. */
function deviceIsKnown(kind: Contradiction, row: DeviceRow): 'common' | 'possible' | null {
  if (kind === 'phone-screen') return 'common';
  if (kind !== 'square-screen') return null;
  const sizes = textSizes(row);
  return sizes.some((percent) => SOLD_SQUARES.steps.includes(percent)) ? 'common' : sizes.length > 0 ? 'possible' : null;
}

/** A group whose device contradicts itself. */
function judgeContradiction(rows: Some<DeviceRow>, usual: Usual, landed: Landed | null, isWhole: (date: string) => boolean): Judged {
  const kind = contradiction(rows[0]) ?? 'square-screen';
  const words = CONTRADICTIONS[kind];
  // A few real visitors with the same device must not speak for the group, and
  // they are the ones GA4 has a source for. They count as unclear later.
  const unsourced = some(rows.filter((row) => !row.sourced));
  const judgedRows = unsourced && visitsOf(unsourced) >= MIN_BOT_VISITS ? unsourced : rows;
  const signs = behavior(judgedRows, usual, landed);
  const totals = totalsOf(rows);
  const known = nobodyKnownHas(rows, usual);
  const outnumbered = outnumbersKnown(judgedRows, usual, isWhole);
  const device = deviceIsKnown(kind, rows[0]);
  const isListed = landed !== null && landed.listedVisits >= landed.visits * PAGES_KNOWN;
  const isBot = device !== 'common' && known !== null && outnumbered !== null && signs.hidesVersion && didNothing(signs) &&
    landed !== null && (!isListed || walksUnlikePeople(landed));
  const few = totals.visits < MIN_BOT_VISITS;
  const missing = gaps(rows, signs, landed);
  return {
    verdict: isBot ? 'bot' : 'unclear',
    ...sureness(rows, isBot, device === null),
    leaning: isBot ? null : leaningOf(signs, landed),
    missing: few ? [...missing, `A verdict needs at least ${MIN_BOT_VISITS} visits.`] : missing,
    evidence: [
      evidence(kind, isBot ? 'strong' : 'supporting', words.text(rows[0]), `${plural(totals.visits, 'visit')}.`),
      ...(known ? [evidence('unknown-screen', isBot ? 'strong' : 'supporting',
        known.withScreen === 0 ? 'No visitor from a known source had this screen.' : 'Almost no visitor from a known source had this screen.',
        `${formatCount(known.withScreen)} of ${formatCount(known.visits)} visits from known sources up to ${formatDay(lastDay(rows))}.`)] : []),
      ...(outnumbered ? [outnumberEvidence(outnumbered)] : []),
      ...signs.found, ...context(rows, totals),
    ],
    ...(isBot
      ? { why: `${sentence(words.short(rows[0]))} On ${formatDay(outnumbered.date)} it made more visits than ${KNOWN_BY_DEVICE}. Almost nobody stayed to read.` }
      : both(`${sentence(words.short(rows[0]))}${signs.unread ? ' Almost nobody stayed to read.' : ''}`, signs.reads || signs.stayed ? didLikePeople(signs)
        : few ? 'There are too few visits to say more, and people have such screens too.'
          : staysOnFewPages(landed) ? 'It kept coming to the same pages, as a kiosk or an office does.'
            : words.people)),
  };
}

type Kind = 'short-version' | 'old-version' | 'unread';

/** A group on an ordinary device. An old version, many versions, one page per
 * visit, no reading and no source are weak signs, also together, so it is never
 * a bot. Null when nothing about it is odd enough to leave the people. */
function judgeOrdinary(rows: Some<DeviceRow>, usual: Usual, landed: Landed | null, kind: Kind): Judged | null {
  const signs = behavior(rows, usual, landed);
  const { totals } = signs;
  if (totals.visits < (kind === 'unread' ? MIN_ORDINARY_VISITS : MIN_BOT_VISITS) || !signs.onePage) return null;
  // An old phone that gets no updates has a rare version and is still a person's.
  if (kind !== 'short-version' && !signs.unread) return null;
  const versions = ranked(rows, (row) => major(row.version));
  const manyVersions = kind === 'short-version' && mixesVersions(rows, usual);
  const oddness = manyVersions ? `one rare screen came with ${versions.length} browser versions`
    : kind === 'short-version' ? 'it hides its full browser version' : 'its browser is an old version that visitors here rarely have';
  const did = signs.unread ? 'almost nobody stayed to read' : 'almost no visit opened a second page';
  const leaning = leaningOf({ ...signs, reads: false }, landed);
  return {
    verdict: 'unclear', certainty: null,
    leaning: leaning === 'bot' && (signs.reads || (kind === 'unread' && !walksUnlikePeople(landed))) ? null : leaning,
    missing: gaps(rows, signs, landed),
    evidence: [
      ...(manyVersions ? [evidence('changes-version', 'supporting',
        `It used ${versions.length} browser versions, many of them in the same week, on one screen that visitors from known sources rarely have. Computers that are updated at different times do that too, such as those of a chain of shops.`,
        versions.slice(0, LISTED.technical).map(([version, visits]) => `${version}: ${formatCount(visits)}`).join(', '))] : []),
      ...signs.found, ...context(rows, totals),
    ],
    ...(kind === 'unread' ? both('Almost nobody stayed to read.', 'The device is an ordinary one, and links that people open inside an app can look the same.')
      : both(sentence(`${oddness}, and ${did}`), signs.reads || signs.stayed ? 'Some of its visitors stayed, as people do.' : 'People can have such a device too.')),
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
    ...both('Google Analytics counted the visits but almost no pages. A program that only pretends to visit does that.', 'A gap in measuring is the more common reason.'),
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
 *
 * `fromCampaigns` are the rows with a source in which nobody stayed. One campaign
 * comes on many devices, so these make no groups here: `giveEachOnePlace` puts
 * them under the name of their source.
 */
function groupDevices(all: DeviceRow[], usual: Usual, landings: LandingRow[], landingMarks: Map<string, DayMarks>, isWhole: (date: string) => boolean): { candidates: Candidate[]; fromCampaigns: DeviceRow[] } {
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

  const shortened = all.filter((row) => !row.sourced && isPhoneScreen(row) && isShort(row));
  for (const [device, members] of groupBy(shortened, (row) => `${row.browserId}:${row.screen}`)) {
    const rows = mixesSystems(members, usual);
    if (rows) take(`device:${device}:many-systems`, rows, (landed) => judgeSystems(rows, usual, landed, isWhole));
  }

  for (const [device, rows] of groupBy(all.filter((row) => !taken.has(row) && contradiction(row) !== null), deviceOf)) {
    take(`device:${device}`, rows, (landed) => judgeContradiction(rows, usual, landed, isWhole));
  }

  const plain = all.filter((row) => !taken.has(row) && !row.sourced);
  const kindOf = (row: DeviceRow): Kind | null =>
    usual.isOddlyShort(row) || (isShort(row) && usual.isRare(row)) ? 'short-version' : usual.isRare(row) ? 'old-version' : null;
  const isUnread = (part: Some<DeviceRow>) => judgeOrdinary(part, usual, null, 'unread') !== null;
  // On a common device the readers of other days would hide one unread day.
  const unreadDays = (rows: Some<DeviceRow>) => (isUnread(rows) ? rows : some([...groupBy(rows, (row) => row.date).values()].filter(isUnread).flat()));
  const unread = groupBy(plain.filter((row) => kindOf(row) === null), deviceOf);
  for (const [device, rows] of unread) {
    const days = unreadDays(rows);
    if (days) unread.set(device, days);
    else unread.delete(device);
  }
  for (const [key, rows] of groupBy(plain.filter((row) => kindOf(row) !== null), (row) => `${deviceOf(row)}|${kindOf(row) ?? ''}`)) {
    const [device = '', name = ''] = key.split('|');
    const kind: Kind = name === 'short-version' ? name : 'old-version';
    // An unread group that starts on the same device within days of this one's
    // end is this one after an update.
    const next = unread.get(device);
    const goesOn = next !== undefined && !mixesVersions(rows, usual) &&
      firstOf(next) > lastDay(rows) && firstOf(next) <= dayAfter(lastDay(rows), GONE_DAYS);
    const joined: Some<DeviceRow> = goesOn ? [...rows, ...next] : rows;
    if (goesOn) unread.delete(device);
    take(`device:${device}:${kind}`, joined, (landed) => judgeOrdinary(joined, usual, landed, kind));
  }

  // The missing page views are the device's, so its browsers are one group.
  for (const rows of groupBy(all.filter((row) => !taken.has(row)), (row) => `${row.osId}|${row.screen}`).values()) {
    const members = some([...groupBy(rows, (row) => row.browserId).values()].filter((browser) => (pagesPerVisit(totalsOf(browser)) ?? 1) < NO_PAGE_VIEWS).flat());
    if (members) take(`device:${rows[0].osId}:${rows[0].screen}:no-pages`, members, () => judgeNoPageViews(members));
  }

  for (const [device, rows] of unread) {
    const members = some(rows.filter((row) => !taken.has(row)));
    if (members) take(`device:${device}:unread`, members, (landed) => judgeOrdinary(members, usual, landed, 'unread'));
  }

  // A visit can name any source, and nobody has to be behind it.
  const sourced = all.filter((row) => !taken.has(row) && row.sourced);
  const fromCampaigns = [...groupBy(sourced, (row) => `${deviceOf(row)}|${row.channel}`).values()].flatMap((rows) => unreadDays(rows) ?? []);
  return { candidates: sayHowEmpty(candidates, all), fromCampaigns };
}

/** Nobody stays in it, and it looks more like a bot. */
const looksEmpty = ({ judged }: Candidate): boolean => judged.verdict === 'unclear' && judged.leaning === 'bot' && hasSign(judged, 'nobody-read');

/** An empty group that is larger than all known visitors together says so first.
 * It stays unclear, and an owner must not read it like a class that Notice is in
 * doubt about. One wave in two languages is two groups, so groups of one browser,
 * system and screen are added up. */
function sayHowEmpty(candidates: Candidate[], all: DeviceRow[]): Candidate[] {
  const known = visitsOf(all.filter((row) => row.sourced));
  const deviceOf = ({ rows: [row] }: Candidate) => `${row.browserId}|${row.osId}|${row.screen}`;
  const alike = groupBy(candidates.filter(looksEmpty), deviceOf);
  return candidates.map((candidate) => {
    const { judged, rows } = candidate;
    const visits = visitsOf(rows);
    const together = looksEmpty(candidate) ? sum((alike.get(deviceOf(candidate)) ?? []).map((other) => visitsOf(other.rows))) : 0;
    if (!judged.sides || known < MIN_BOT_VISITS || together <= known) return candidate;
    const more = `more than ${KNOWN_BY_DEVICE}, on all days of this report`;
    const size = `It made ${formatCount(visits)} visits, and on average a visit lasted ${(secondsPerVisit(totalsOf(rows)) ?? 0).toFixed(1)} seconds. ` +
      (visits > known ? `That is ${more}.` : `All groups like it on the same screen made ${formatCount(together)} visits, ${more}.`);
    return {
      ...candidate,
      judged: {
        ...judged, ...both(`${size} ${judged.sides.bot}`, judged.sides.people),
        evidence: [evidence('larger-than-all-known', 'supporting', size,
          `${formatCount(together)} visits on this screen, against ${formatCount(known)} from known sources that Google Analytics describes by device.`), ...judged.evidence],
      },
    };
  });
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
function leanWithCrawls(candidates: Candidate[], crawls: Crawl[], fromCampaigns: DeviceRow[]): Candidate[] {
  const unread = candidates.filter(({ judged }) => hasSign(judged, 'nobody-read'));
  const byDate = groupBy([...unread.flatMap((candidate) => candidate.rows), ...fromCampaigns], (row) => row.date);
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
 * enough to show the same behavior themselves and no part of them reads: a bot can
 * invent its source. */
function sourcedAreBots(rows: DeviceRow[], usual: Usual): boolean {
  const sourced = rows.filter((row) => row.sourced);
  if (visitsOf(sourced) < MIN_BOT_VISITS) return false;
  return didNothing(behavior(sourced, usual, null));
}

function groupDays(rows: Some<DeviceRow>, allBots: boolean, landed: Landed | null): Some<BotGroupDay> {
  const days = [...groupBy(rows, (row) => row.date)]
    .map(([date, members]): BotGroupDay => ({
      date,
      visits: visitsOf(members),
      unclear: allBots ? 0 : visitsOf(members.filter((row) => row.sourced)),
      engaged: totalsOf(members).engaged,
      version: Number(ranked(members, (row) => major(row.version))[0]?.[0]) || null,
      spread: landed?.byDay.has(date) ? Math.round((landed.byDay.get(date) ?? 0) * 100) : null,
    }))
    .sort((left, right) => left.date.localeCompare(right.date));
  return some(days) ?? [{ date: rows[0].date, visits: visitsOf(rows), unclear: 0, engaged: null, version: null, spread: null }];
}

const lastOf = <T,>(items: Some<T>): T => items[items.length - 1] ?? items[0];

/** The days a report has, by what they can show. `end` is the newest day of all
 * reports together. On a day that is not `whole`, visits are missing, and the
 * group can be among them. */
interface SeenDays { all: string[]; whole: Set<string>; counted: string[]; end: string }
const seenDays = (marks: Map<string, DayMarks>, end: string, missingOn: Map<string, number> = new Map()): SeenDays => {
  const all = [...marks.keys()].sort();
  const whole = new Set(all.filter((date) => !marks.get(date)?.truncated && !missingOn.has(date)));
  return { end, all, whole, counted: all.filter((date) => whole.has(date) && !marks.get(date)?.provisional) };
};

/** Why a group that is no longer seen may still be there. */
type Doubt = 'small' | 'goes-on' | null;

/** Whether a group is still coming, judged by its own rhythm. A day that GA4 is
 * still counting, or that has no list of all its visits, cannot show that somebody
 * stayed away. */
function groupStatus(days: Some<{ date: string }>, seen: SeenDays, doubt: Doubt): { state: BotGroupState; text: string } {
  const last = lastOf(days).date;
  const quiet = seen.counted.filter((date) => date > last).length;
  const { longestPause, needed } = absenceOf(days.map((day) => day.date), seen.counted);
  const lastSeen = `Last seen on ${formatDay(last)}`;
  if (last === seen.all[seen.all.length - 1]) {
    return last === seen.end ? { state: 'active', text: 'Seen on the newest day.' }
      : { state: 'unknown', text: `${lastSeen}, the newest day in the device report. Notice cannot see whether it still comes.` };
  }
  if (quiet === 0) {
    return { state: 'quiet', text: seen.all.every((date) => date <= last || seen.whole.has(date)) ? `${lastSeen}. Google Analytics is still counting the days since.`
      : `${lastSeen}. Visits are missing from the reports of the days since, so Notice cannot see whether it still comes.` };
  }
  if (doubt === 'goes-on') {
    return { state: 'unknown', text: `${lastSeen}. Since then about as many other visits came with the same browser and screen, so it may go on with another version.` };
  }
  if (quiet <= longestPause) return { state: 'active', text: `${lastSeen}. It has paused this long before.` };
  if (quiet < needed) {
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
  const { least, most } = landed?.different ?? { least: 0, most: 1 };
  // One number only where the unlisted visits cannot move it by much.
  const per100 = most - least <= 0.1 ? Math.round(((least + most) / 2) * 100) : null;
  if (landed && landed.listedVisits >= total * PAGES_KNOWN) {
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
      : pagesNotKnown(landed.listedVisits, total),
  };
}

function mergeSections(crawls: Crawl[]): BotGroupPages['sections'] {
  return [...groupBy(crawls.flatMap((crawl) => crawl.sections), (entry) => entry.section)]
    .map(([name, entries]) => ({ section: name, visits: visitsOf(entries), usual: sum(entries.map((entry) => entry.usual)) }))
    .sort((left, right) => right.visits - left.visits || left.section.localeCompare(right.section));
}

const examplesOf = (rows: { page: number; visits: number }[], pages: VisitorPages): BotGroupPages['examples'] =>
  byPage(rows).slice(0, LISTED.examples).map(([page, visits]) => ({ page: pages.label(page), visits }));

const noFix = (why: string, affected: string, more: Partial<BotFix> = {}): BotFix =>
  ({ text: why, conditions: null, ruleCanFollow: false, catches: 0, othersMatched: 0, sameScreen: 0, affected, tests: [], ...more });

const matcher = ({ browsers, operatingSystems, screens }: NonNullable<BotFix['conditions']>) => (row: DeviceRow): boolean =>
  browsers.includes(row.browser) && operatingSystems.includes(row.os) && screens.includes(row.screen);

/**
 * What a page could check to leave this group out of analytics, or why Notice
 * offers nothing. Only a device that contradicts itself makes a rule, for one
 * exact screen size, and only after counting every other visit with that size.
 */
function fixFor({ rows, judged }: Pick<Candidate, 'rows' | 'judged'>, all: DeviceRow[], notDescribed: number, isSure: boolean): BotFix {
  const [{ browser, screen }] = rows;
  const total = visitsOf(rows);
  const kind = contradiction(rows.find((row) => contradiction(row) !== null) ?? rows[0]);
  const size = formatScreen(screen);
  if (kind === null) {
    return noFix('Notice offers no rule, because people use the same browser, system and screen.', 'A rule would also leave out people with this device.');
  }
  const systems = systemsOf(rows.filter((row) => contradiction(row) !== null)).filter(isOwnName);
  if (!isOwnName(browser) || systems.length === 0) {
    return noFix('Notice offers no rule, because it does not know the name of this browser or system.', 'A rule has to name the exact browser, system and screen.');
  }
  if (!isSure) {
    // With finished numbers like these it gets a rule, unless the rule itself
    // would match other visitors.
    const isPossible = fixFor({ rows, judged }, all, notDescribed, true).conditions !== null;
    const ruleCanFollow = judged.sureOnceCounted === true && isPossible;
    return noFix(ruleCanFollow ? 'Notice offers a rule once Google Analytics has finished counting these days, if the numbers stay like this.'
      : isPossible ? 'Notice is not sure enough to offer a rule by itself. It offers one when a person says that this is a bot.'
        : 'Notice offers a rule only for a bot that it is very sure of.', `A rule could leave out ${CONTRADICTIONS[kind].who}.`, { ruleCanFollow });
  }
  const device = `${browser} on ${listed(systems.map(systemName), 5)} with a ${size} screen`;
  const own = new Set<DeviceRow>(rows);
  const conditions = { browsers: [browser], operatingSystems: [...systems].sort(), screens: [screen] };
  const matches = matcher(conditions);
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
    conditions, ruleCanFollow: false, catches, othersMatched, sameScreen,
    text: `Do not count a visit when the browser is ${browser}, the system is ${systems.map(plainSystem).join(' or ')} and the screen is exactly ${size}.` +
      (uncovered >= total * 0.1 ? ` This covers ${formatCount(catches)} of its ${formatCount(total)} visits.${hasSign(judged, 'changes-system') ? ' On its other systems real phones have the same screen.' : ''}` : ''),
    affected: `The rule would also leave out ${CONTRADICTIONS[kind].who}. ${counted}`,
    tests: [
      `Open the site with the browser's developer tools set to ${device}. The visit is not counted.`,
      'Open it on an ordinary computer and on a phone. Both visits are counted.',
    ],
  };
}

/** The visits that a rule matches, as a group of their own, or nothing when the
 * rule matches all of them. */
function ruledPart(rows: Some<DeviceRow>, { conditions }: BotFix, statusOf: (days: Some<BotGroupDay>, rows: Some<DeviceRow>) => BotGroup['status']): Pick<BotGroup, 'ruled'> {
  const matches = conditions && matcher(conditions);
  const part = matches ? some(rows.filter(matches)) : null;
  if (!part || part.length === rows.length) return {};
  const days = groupDays(part, true, null);
  return { ruled: { visits: visitsOf(part), firstSeen: days[0].date, lastSeen: lastOf(days).date, status: statusOf(days, part), days: days.map(({ date, visits }) => ({ date, visits })) } };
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

/** The sentences of a judged group as the report has them. */
const inReport = ({ why, sides }: Pick<Judged, 'why' | 'sides'>): Pick<BotGroup, 'why' | 'couldBeBot' | 'couldBePeople'> =>
  ({ why, ...(sides ? { couldBeBot: sides.bot, couldBePeople: sides.people } : {}) });

interface CountedCrawl { crawl: Crawl; visits: number }

const SEVERAL_PARTS = 'several-parts';

/** Crawls of the same part of the site are one group. Its name comes from the
 * pages, so it stays when the first day leaves the report. */
function crawlGroups(crawls: CountedCrawl[], seen: SeenDays, posthog: PosthogCheck, hasDevices: (date: string) => boolean, usual: Usual, pages: VisitorPages): BotGroup[] {
  return [...groupBy(crawls, (entry) => entry.crawl.mainPart ?? SEVERAL_PARTS)].map(([part, run]): BotGroup => {
    const largest = run.reduce((left, right) => (right.visits > left.visits ? right : left)).crawl;
    // Where known visitors spread out in the same way, a crawl looks like them.
    const peopleSpread = (usual.spread(largest.date, largest.date, SPREAD.sample) ?? 0) > SPREAD.people;
    const count = Math.round(largest.extraPages);
    const sections = mergeSections(run.map((entry) => entry.crawl));
    const support = posthog(largest.date, largest.extraVisits);
    const days = run.map(({ crawl, visits }): BotGroupDay => ({ date: crawl.date, visits, unclear: visits, engaged: null, version: null, spread: null })) as Some<BotGroupDay>;
    const perPage = largest.extraVisits / largest.extraPages;
    const each = perPage < 1.25 ? 'about one visit' : perPage < 2.5 ? 'one or two visits' : 'a few visits';
    const direct = run.map(({ crawl, visits }) => ({ visits: Math.round(visits * crawl.direct.share), engaged: crawl.direct.engaged }));
    return {
      id: `pages:${part.replace(/ /g, '-')}`, kind: 'page-crawl',
      name: `Visits to ${formatCount(count)} rarely visited pages`,
      verdict: 'unclear', certainty: null, leaning: peopleSpread ? null : 'bot',
      ...inReport(both(`On ${formatDay(largest.date)} about ${formatCount(count)} rarely visited pages each got ${each}. A program that walks through a site does that.`, peopleSpread
        ? 'Visitors from known sources spread out here in the same way, so these can be people who each look something up.'
        : 'People who each look up a page of their own do that too.')),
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
  /** Visits for which GA4 knows no device. */
  noDevice: VisitsOn;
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
const sourceKind = (source: string): string | null => (isKnown(source) ? `source:${sourceId(source)}` : null);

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

/** Signs that people make together, and which part of the crowd was engaged, or
 * null when GA4 does not state it. A bot can hide in a busy day, and the usual
 * visitors of that day would vouch for it, so every sign is read from what came
 * on top of a usual day. */
function crowdSigns(byDate: Map<string, DayVisits>, days: string[], referenceFor: (date: string) => string[]): { found: BotEvidence[]; engaged: number | null } {
  const extraOf = (value: (day: DayVisits | undefined) => number): number =>
    sum(days.map((date) => value(byDate.get(date)) - median(referenceFor(date).map((other) => value(byDate.get(other))))));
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
  const isStated = [...byDate.values()].every((day) => day.engaged !== null);
  const engaged = isStated ? Math.min(1, Math.max(0, extraOf((day) => day?.engaged ?? 0) / Math.max(1, extra))) : null;
  if (engaged !== null && engaged >= PEOPLE_SIGNS.engaged) {
    found.push(evidence('stayed', 'supporting', 'Most of them stayed to read.', `Google Analytics counts ${formatShare(engaged)} of the extra visits as engaged.`, [ACQUISITION]));
  }
  return { found, engaged };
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

/** Why a crowd cannot be called people, whatever else speaks for it: visits that
 * somebody makes up and sends to GA4 have a source, and fade like a shared link. */
function nobodySeen(engaged: number | null, noDevice: number): BotEvidence | null {
  if (engaged !== null && engaged <= NOBODY_READ_ENGAGED) {
    return evidence(NOBODY_STAYED, 'supporting', 'Almost none of them stayed.', `Google Analytics counts ${formatShare(engaged)} of the extra visits as engaged.`, [ACQUISITION]);
  }
  if (noDevice >= NO_DEVICE) {
    return evidence('no-device', 'supporting', 'Google Analytics knows no device for most of them.', 'It names no browser, system or screen for them.', [DEVICES], true);
  }
  return engaged === null ? evidence('stayed-not-known', 'context', 'Google Analytics does not say whether they stayed.', null, [ACQUISITION]) : null;
}

const NOBODY_STAYED = 'nobody-stayed';

function judgeCrowd(found: BotEvidence[], against: BotEvidence | null, withDevices: boolean, provisional: boolean): Pick<BotCrowd, 'verdict' | 'certainty' | 'leaning' | 'why' | 'provisional' | 'missing' | 'evidence'> {
  // Visits that nobody stayed in can fade too, and it says nothing about them.
  const signs = against ? found.filter((item) => item.sign !== 'fades') : found;
  // Staying and fading can both be made by a script. One of the other signs has
  // to be there.
  const people = against === null && signs.length >= PEOPLE_SIGNS.needed && signs.some((item) => ['known-source', 'several-pages', 'many-devices'].includes(item.sign));
  const parts = signs.slice(0, 3).map((item) => item.text).join(' ');
  return {
    verdict: people ? 'people' : 'unclear',
    certainty: !people ? null : signs.length > PEOPLE_SIGNS.needed && withDevices && !provisional ? 'high' : 'medium',
    leaning: people || against || signs.length === 0 ? null : 'people',
    why: people ? parts
      : against ? `${parts ? `${parts} ` : ''}${against.text} Notice cannot tell who they were.`
        : signs.length > 0 ? `${parts} Nothing looks automated, so they are probably people.` : 'Nothing looks automated, but nothing shows who they were.',
    provisional, evidence: against ? [against, ...signs] : signs, missing: withDevices ? [] : [NO_DEVICE_DATA],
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

/** A crowd before its visits are told apart from those of other rows: `days` have
 * all visits above the usual number. */
interface FoundCrowd {
  crowd: BotCrowd;
  holds: (row: AcquisitionRow) => boolean;
  /** The days that say what is usual for a day, and its usual visits. */
  reference: (date: string) => string[];
  usualOn: VisitsOn;
  title: (from: string, to: string) => string;
}

function findCrowds(input: CrowdInput): FoundCrowd[] {
  const byDate = groupBy(input.rows, (row) => row.date);
  const dates = [...byDate.keys()].sort();
  if (dates.length - 1 < CRAWL.minReferenceDays) return [];
  const totals = new Map([...byDate].map(([date, rows]) => [date, visitsOf(rows)]));
  const totalOn: VisitsOn = (date) => totals.get(date) ?? 0;
  // A school week is busy every week, so a day is compared with the same weekday.
  const referenceFor = (date: string): string[] => {
    const same = dates.filter((other) => other !== date && weekdayOf(other) === weekdayOf(date));
    return same.length >= BUSY.sameWeekdays ? same : dates.filter((other) => other !== date);
  };
  const usualOn: VisitsOn = (date) => median(referenceFor(date).map(totalOn));
  /** What happens on several weeks is normal, also when a holiday lowers the rest. */
  const isRepeated = (date: string) => dates.filter((other) => other !== date && weekdayOf(other) === weekdayOf(date) && totalOn(other) * BUSY.timesUsual > totalOn(date)).length >= BUSY.repeated;
  const isProvisional = (date: string) => input.marks.get(date)?.provisional ?? false;
  const devicesOn = groupBy(input.devices, (row) => row.date);
  const usualNoDevice = median(dates.map(input.noDevice));
  const usualAutomated = median(dates.map(input.automated));
  /** The part of a crowd for which GA4 knows no device. */
  const noDeviceIn = (run: string[], extra: number) => sum(run.map((date) => Math.max(0, input.noDevice(date) - usualNoDevice))) / Math.max(1, extra);
  const crowds: FoundCrowd[] = [];

  const busy = dates.filter((date) => {
    const extra = totalOn(date) - usualOn(date);
    return totalOn(date) >= usualOn(date) * BUSY.timesUsual && extra >= BUSY.extra && input.automated(date) < extra * BUSY.automated && !isRepeated(date);
  });
  const busyDays = new Set(busy);
  const everyDay = byDay(input.rows);
  for (const run of runsOf(busy)) {
    const { found, engaged } = crowdSigns(everyDay, run, referenceFor);
    const usual = sum(run.map(usualOn));
    const withDevices = run.every((date) => devicesOn.has(date));
    const title = (from: string, to: string) => `${from === to ? 'Busy day' : 'Busy days'}, ${formatDays(from, to)}`;
    const extra = run.map((date) => ({ date, extra: Math.round(totalOn(date) - usualOn(date)) }));
    crowds.push({
      holds: () => true, reference: referenceFor, usualOn, title,
      crowd: {
        ...judgeCrowd(found, nobodySeen(engaged, noDeviceIn(run, sum(run.map(totalOn)) - usual)), withDevices, run.some(isProvisional)),
        id: `busy:${run[0]}`, kind: 'busy-days', from: run[0], to: lastOf(run), page: null, source: null,
        title: title(run[0], lastOf(run)), visits: sum(extra.map((day) => day.extra)), usual: Math.round(usual), days: extra, direct: { visits: 0, engaged: 0 },
      },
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
          (!busyDays.has(date) || extra >= (totalOn(date) - usualOn(date)) / 2) && !told(date, value);
      });
      for (const run of runsOf(high)) {
        const [date] = run;
        const landings = kind === 'page' ? run.flatMap((day) => landingIndex.get(`${day}|${value}`) ?? []) : [];
        const fromBots = visitsOf(landings.filter((row) => input.botScreens.has(row.screen) && !row.sourced));
        const visits = sum(run.map(visitsOn));
        if (fromBots >= visits / 2) continue;
        const { found, engaged } = crowdSigns(byDay(members), run, () => dates.filter((day) => !run.includes(day)));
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
        const judged = judgeCrowd(found, nobodySeen(engaged, noDeviceIn(run, visits - usual * run.length)), described, run.some(isProvisional));
        // As many bot visits on the same days explain the rise better, as far as
        // they are more than the bots make on any other day. Where nobody stayed,
        // what the bots leave over must not pass for people.
        const extra = visits - usual * run.length;
        const fromOthers = sum(run.map((day) => Math.max(0, input.automated(day) - usualAutomated)));
        if (judged.verdict !== 'people' && fromOthers >= (hasSign(judged, NOBODY_STAYED) ? extra - PEAK.extra : extra / 2)) continue;
        const days = run.map((day) => ({ date: day, extra: Math.round(visitsOn(day) - usual) }));
        const title = (from: string, to: string) => `Many visits ${page === null ? 'from' : 'to'} ${label}, ${formatDays(from, to)}`;
        const crowd: BotCrowd = {
          ...judged,
          id: page === null ? botSourceId(sourceId(value), date) : `page:${input.pages.idOf(page)}:${date}`, kind, from: date, to: lastOf(run),
          page: page === null ? null : label, source: page === null ? label : null,
          title: title(date, lastOf(run)), visits: sum(days.map((day) => day.extra)), usual: Math.round(usual * run.length), days, direct: { visits: 0, engaged: 0 },
        };
        crowds.push({
          crowd, title, reference: () => dates, usualOn: () => usual,
          holds: page === null ? (row) => row.sourced && row.source === value : (row) => row.page === page,
        });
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
  const explained = ({ crowd }: FoundCrowd) => crowd.kind === 'busy-days' &&
    crowds.some(({ crowd: other }) => other.kind !== 'busy-days' && other.from <= crowd.to && other.to >= crowd.from && other.visits >= crowd.visits / 2);
  return crowds.filter((found) => !explained(found))
    .sort(({ crowd: left }, { crowd: right }) => right.visits - left.visits || left.id.localeCompare(right.id))
    .slice(0, LISTED.crowds)
    .sort(({ crowd: left }, { crowd: right }) => left.from.localeCompare(right.from) || left.id.localeCompare(right.id));
}

// ---------------------------------------------------------------------------
// One place for every visit
// ---------------------------------------------------------------------------
//
// A group of devices and a busy page can be the same visits, and no report says
// so. A person who answers about one of them must not decide the other, or a
// reader who came on the same day. So each visit is shown once:
//   1. in the group of its device;
//   2. if it has a known source and nobody stayed: in the campaign of that source;
//   3. if it came on top of a usual day, and is in neither: in the crowd of its
//      page or source, and else in that of its day.
// What belongs to a crowd is known exactly, because the page report lists every
// page and source. Which of its visits a group has is not known, so as many as can
// be are left to the group.

/** The visits of one page from one source, by day. */
interface Cell { row: AcquisitionRow; on: Map<string, { visits: number; engaged: number | null }> }

interface PlaceInput {
  days: BotDay[];
  crowds: FoundCrowd[];
  rows: AcquisitionRow[];
  devices: DeviceRow[];
  landings: LandingRow[];
  landingMarks: Map<string, DayMarks>;
  candidates: Candidate[];
  crawls: BotGroup[];
  fromCampaigns: DeviceRow[];
  usual: Usual;
  pages: VisitorPages;
  seen: SeenDays;
  marks: Map<string, DayMarks>;
  /** `missingInChannel` */
  missing: (key: string) => number;
}

/** A crowd whose visits are all in another row, and the id of that row. */
interface HiddenCrowd { crowd: BotCrowd; shownIn: string | null }

/** Visits of a crowd on one day that no other row has, from one cell: how many the
 * day counts as people, and how many as not checked. */
interface Left { date: string; cell: Cell; people: number; notChecked: number }

/** Visits of a crowd from one cell that are in no other row. */
interface Rest { cell: Cell; visits: number }

/** What belongs to a crowd on one day, as the page report counts it. */
interface Claim { date: string; extra: number; own: { key: string; cell: Cell; visits: number }[] }

/** What a campaign gets from a day. */
interface CampaignDay { visits: number; notChecked: number; engaged: number | null }

/** Without a source, the small ones of a channel together. */
interface Campaign { source: string | null; channel: string; days: Map<string, CampaignDay>; parts: KindPart[] }

/** Takes amounts out of a store that runs empty, so nothing is given away twice. */
class Stock {
  private readonly left = new Map<string, number>();
  private readonly first: (key: string) => number;
  constructor(first: (key: string) => number) { this.first = first; }
  has(key: string): number {
    const known = this.left.get(key);
    if (known !== undefined) return known;
    const first = Math.max(0, Math.round(this.first(key)));
    this.left.set(key, first);
    return first;
  }
  take(key: string, wanted: number): number {
    const taken = Math.min(wanted, this.has(key));
    this.left.set(key, this.has(key) - taken);
    return taken;
  }
}

/** Visits without a known source are compared as one kind. */
const channelOf = (row: { channel: string; sourced: boolean }): string => (row.sourced ? row.channel : '');
/** Few visits say little about a source, so one that left at once is not worse
 * than hundreds of which a few stayed. */
const stayedOf = ({ visits, engaged }: { visits: number; engaged: number | null }): number => ((engaged ?? visits / 2) + 1) / (visits + 2);

const dayAndChannel = (row: { date: string; channel: string; sourced: boolean }): string => `${row.date}|${channelOf(row)}`;

/**
 * How many visits of a day and channel the page report counts and the device report
 * does not have, also not among those without details. They have no place in a day,
 * and nobody knows whose they are. So they are taken off what is worked out from the
 * page report, a crawl or a crowd, and never off the other people of the day.
 */
function missingInChannel(rows: AcquisitionRow[], devices: DeviceRow[], marks: Map<string, DayMarks>): (key: string) => number {
  const dateOf = (key: string) => key.slice(0, key.indexOf('|'));
  const described = new Map(ranked(devices, dayAndChannel));
  const gaps = ranked(rows.filter((row) => marks.has(row.date)), dayAndChannel).map(([key, visits]) => ({ key, visits: Math.max(0, visits - (described.get(key) ?? 0)) }));
  const gapOf = new Map(gaps.map(({ key, visits }) => [key, visits]));
  const gapOn = new Map(ranked(gaps, ({ key }) => dateOf(key)));
  return (key) => {
    const gap = gapOf.get(key) ?? 0;
    return gap * (1 - Math.min(1, (marks.get(dateOf(key))?.undescribed ?? 0) / Math.max(1, gapOn.get(dateOf(key)) ?? 0)));
  };
}

function giveEachOnePlace(input: PlaceInput): { days: BotDay[]; campaigns: BotGroup[]; crowds: BotCrowd[]; hiddenCrowds: HiddenCrowd[] } {
  const { pages } = input;
  const days = new Map(input.days.map((day) => [day.date, { ...day }]));
  const cells = new Map<string, Cell>();
  for (const row of input.rows) {
    const key = `${row.page}|${row.channel}|${row.source}`;
    const cell = cells.get(key) ?? { row, on: new Map<string, { visits: number; engaged: number | null }>() };
    const at = cell.on.get(row.date) ?? { visits: 0, engaged: 0 };
    cell.on.set(row.date, { visits: at.visits + row.visits, engaged: plus(at.engaged, row.engaged) });
    cells.set(key, cell);
  }
  const cellsOn = new Map<string, [string, Cell][]>();
  for (const entry of cells) for (const date of entry[1].on.keys()) {
    const here = cellsOn.get(date);
    if (here) here.push(entry);
    else cellsOn.set(date, [entry]);
  }

  // The unread visits of a channel, given to the sources of that day in which the
  // fewest stayed. Only the page report knows a source, and only the other report
  // a device.
  const campaignOf = new Map<string, Map<string, number>>();
  const unplaced: { channel: string; date: string; visits: number }[] = [];
  for (const rows of groupBy(input.fromCampaigns, (row) => `${row.date}|${row.channel}`).values()) {
    const [{ date, channel }] = rows;
    let left = visitsOf(rows);
    const here = (cellsOn.get(date) ?? []).filter(([, { row }]) => row.sourced && row.channel === channel)
      .map(([key, cell]) => ({ key, source: cell.row.source, visits: cell.on.get(date)?.visits ?? 0, engaged: cell.on.get(date)?.engaged ?? null }));
    const sources = new Map([...groupBy(here, (entry) => entry.source)].map(([source, members]) =>
      [source, stayedOf({ visits: visitsOf(members), engaged: members.map((entry) => entry.engaged).reduce(plus, 0) })]));
    here.sort((one, other) => (sources.get(one.source) ?? 0) - (sources.get(other.source) ?? 0) || one.source.localeCompare(other.source) || stayedOf(one) - stayedOf(other) || one.key.localeCompare(other.key));
    for (const { key, visits } of here) {
      const given = Math.min(left, visits);
      if (given === 0) continue;
      campaignOf.set(key, (campaignOf.get(key) ?? new Map<string, number>()).set(date, given));
      left -= given;
    }
    if (left > 0) unplaced.push({ channel, date, visits: left });
  }

  const inCampaign = (key: string, date: string): number => campaignOf.get(key)?.get(date) ?? 0;
  const above = (date: string, reference: string[], on: VisitsOn): number => on(date) - median(reference.map(on));

  // First what belongs to each crowd. A page or a source comes before the busy day
  // that it is a part of.
  const order = [...input.crowds].sort(({ crowd: one }, { crowd: other }) =>
    Number(one.kind === 'busy-days') - Number(other.kind === 'busy-days') || other.visits - one.visits || one.id.localeCompare(other.id));
  const originOf = (row: AcquisitionRow): string => (row.sourced ? `${row.channel}|${row.source}` : '');
  const claimed = new Map<string, number>();
  /** On any day some pages are busier by chance. So the extra visits are first
   * looked for where a source brought more than usual, and then on its pages. */
  const claim = ({ holds, reference }: FoundCrowd, { date, extra }: BotCrowd['days'][number], fromOrigin: Map<string, number>): Claim => {
    const usualDays = reference(date);
    const own = (cellsOn.get(date) ?? []).filter(([, cell]) => holds(cell.row)).map(([key, cell]) => {
      const taken = claimed.get(`${key}|${date}`) ?? 0;
      const rise = Math.max(0, Math.round(above(date, usualDays, (other) => cell.on.get(other)?.visits ?? 0)));
      return { key, cell, origin: originOf(cell.row), taken, free: (cell.on.get(date)?.visits ?? 0) - taken, rise: Math.max(0, rise - taken), visits: 0 };
    });
    const risen = new Map([...groupBy(own, (entry) => entry.origin)].map(([origin, entries]) =>
      [origin, Math.max(0, Math.round(above(date, usualDays, (other) => fromOrigin.get(`${other}|${origin}`) ?? 0)) - sum(entries.map((entry) => entry.taken)))]));
    const risenIn = ({ origin }: { origin: string }): number => risen.get(origin) ?? 0;
    own.sort((one, other) => risenIn(other) - risenIn(one) || one.origin.localeCompare(other.origin) || other.rise - one.rise || one.key.localeCompare(other.key));
    let open = Math.max(0, extra - sum(own.map((entry) => entry.taken)));
    const inOrigin = new Stock((origin) => risen.get(origin) ?? 0);
    for (const [limit, isInOrigin] of [['rise', true], ['free', true], ['rise', false], ['free', false]] as const) {
      for (const entry of own) {
        const wanted = Math.max(0, Math.min(open, entry[limit] - entry.visits));
        const more = isInOrigin ? inOrigin.take(entry.origin, wanted) : wanted;
        entry.visits += more;
        open -= more;
      }
    }
    for (const entry of own) claimed.set(`${entry.key}|${date}`, entry.taken + entry.visits);
    return { date, extra, own: own.filter((entry) => entry.visits > 0) };
  };
  const claims = order.map((found) => {
    const fromOrigin = new Map(ranked(input.rows.filter(found.holds), (row) => `${row.date}|${originOf(row)}`));
    return { found, perDay: found.crowd.days.map((day) => claim(found, day, fromOrigin)) };
  });

  // Then where the day counts these visits. Each store runs empty, so that no two
  // crowds get the same visit.
  const deviceDates = [...input.marks.keys()];
  const people = new Stock((date) => days.get(date)?.people ?? 0);
  const notChecked = new Stock((date) => days.get(date)?.notChecked ?? 0);
  const usualNotChecked = median(deviceDates.map((date) => days.get(date)?.notChecked ?? 0));
  const moreNotChecked = new Stock((date) => (days.get(date)?.notChecked ?? 0) - usualNotChecked);
  // Where the visits without a device run out, what is left of a crowd must not
  // come out of the people of another channel.
  const grouped = new Set([...input.candidates.flatMap((candidate) => candidate.rows), ...input.fromCampaigns]);
  const ordinary = new Map(ranked(input.devices.filter((row) => !grouped.has(row)), dayAndChannel));
  const peopleFrom = new Stock((key) => ordinary.get(key) ?? 0);
  const missing = new Stock(input.missing);

  // What each group of devices has on a day, by channel.
  const groupVisits = input.candidates.map(({ id, rows }) => ({ id, screen: rows[0].screen, on: new Map(ranked(rows, dayAndChannel)) }));
  const groupsOn = groupBy(groupVisits.flatMap((group, index) => [...group.on.keys()].map((key) => ({ key, group, index }))), (entry) => entry.key);
  const groupLeft = new Stock((key) => {
    const [index = '', ...rest] = key.split('|');
    return groupVisits[Number(index)]?.on.get(rest.join('|')) ?? 0;
  });
  const crawlLeft = new Stock((key) => {
    const [index = '', date = ''] = key.split('|');
    return input.crawls[Number(index)]?.days.find((day) => day.date === date)?.visits ?? 0;
  });
  const onScreen = new Map(ranked(input.landings.filter((row) => !row.sourced), (row) => `${row.date}|${row.page}|${row.screen}`));
  /** The most visits without a source that one page got from one screen. A row that
   * is not listed is no larger than the smallest listed one, and Direct and
   * Unassigned visits are two rows. */
  const mostOn = (date: string, page: number, screen: string): number => {
    const mark = input.landingMarks.get(date);
    return mark ? (onScreen.get(`${date}|${page}|${screen}`) ?? (mark.cutoff === null ? 0 : mark.cutoff * 2)) : Infinity;
  };

  /** What a crowd has on a day beside the other rows. What another row has on top of
   * a usual day is measured on the days that the crowd is compared with, or a group
   * that comes on most days would leave readers to the crowd in its place. A day
   * without device details counts as none, which leaves the crowd fewer. */
  const besideRows = ({ crowd, reference }: FoundCrowd, { date, own }: Claim, elsewhere: Map<string, number>): Rest[] => {
    const usualDays = reference(date);
    return own.map(({ key, cell, visits }) => {
      const { row } = cell;
      const unread = Math.min(visits, Math.max(0, Math.round(above(date, usualDays, (other) => inCampaign(key, other)))));
      if (unread > 0) tell(elsewhere, botCampaignId(sourceId(row.source)), unread);
      let left = visits - unread;
      for (const { key: on, group, index } of groupsOn.get(`${date}|${channelOf(row)}`) ?? []) {
        const more = Math.round(above(date, usualDays, (other) => group.on.get(`${other}|${channelOf(row)}`) ?? 0));
        const taken = (group.on.get(on) ?? 0) - groupLeft.has(`${index}|${on}`);
        const inGroup = groupLeft.take(`${index}|${on}`, Math.max(0, Math.min(left, more - taken,
          crowd.kind === 'page' && !row.sourced ? mostOn(date, row.page, group.screen) : Infinity)));
        if (inGroup > 0) tell(elsewhere, group.id, inGroup);
        left -= inGroup;
      }
      if (crowd.kind === 'busy-days' && !row.sourced) {
        for (const [index, { id }] of input.crawls.entries()) {
          const inCrawl = crawlLeft.take(`${index}|${date}`, left);
          if (inCrawl > 0) tell(elsewhere, id, inCrawl);
          left -= inCrawl;
        }
      }
      return { cell, visits: left };
    });
  };

  /** Where the day counts what a crowd has beside the other rows. */
  const leftOf = (isEmpty: boolean, date: string, extra: number, rest: Rest[]): Left[] => {
    const total = visitsOf(rest);
    // The reports never agree to the last visit.
    if (total < extra && total < MIN_BOT_VISITS) return [];
    const byDevice = days.get(date)?.basis === 'devices';
    // A crowd with many devices fills GA4's remainder first.
    const unknown = byDevice ? moreNotChecked.take(date, total) : total;
    let toGive = unknown;
    const left = rest.map(({ cell, visits }): Left => {
      const first = notChecked.take(date, Math.min(toGive, Math.ceil((unknown * visits) / Math.max(1, total))));
      toGive -= first;
      const known = byDevice ? people.take(date, peopleFrom.take(`${date}|${channelOf(cell.row)}`, visits - first)) : 0;
      return { date, cell, people: known, notChecked: first + notChecked.take(date, visits - first - known) };
    });
    if (isEmpty && sum(left.map((entry) => entry.people)) < MIN_BOT_VISITS) for (const entry of left) entry.people = 0;
    return left.filter((entry) => entry.people + entry.notChecked > 0);
  };

  const rests = claims.map(({ found, perDay }) => {
    const elsewhere = new Map<string, number>();
    return { found, perDay, elsewhere, left: perDay.map((claimed) => besideRows(found, claimed, elsewhere)) };
  });
  // The crowd that is known best, by its page or source, loses the fewest of them.
  for (const { perDay, left } of [...rests].reverse()) {
    for (const [index, { date }] of perDay.entries()) for (const entry of left[index] ?? []) entry.visits -= missing.take(`${date}|${channelOf(entry.cell.row)}`, entry.visits);
  }

  const unreadBy = new Map(ranked([...campaignOf].flatMap(([key, on]) => sum([...on.values()]) > 0 ? [{ source: cells.get(key)?.row.source ?? '', visits: sum([...on.values()]) }] : []), (entry) => entry.source));
  const absorbed: Left[] = [];
  const kept: BotCrowd[] = [];
  const hiddenCrowds: HiddenCrowd[] = [];
  for (const { found, perDay, elsewhere, left: besideOthers } of rests) {
    const { crowd } = found;
    const isEmpty = hasSign(crowd, NOBODY_STAYED);
    const bySource = new Map(ranked(perDay.flatMap(({ own }) => own).filter(({ cell }) => cell.row.sourced).map(({ cell, visits }) => ({ source: cell.row.source, visits })), (entry) => entry.source));
    const isCampaign = ({ row }: Cell) => isEmpty && row.sourced && isKnown(row.source) &&
      Math.max(bySource.get(row.source) ?? 0, unreadBy.get(row.source) ?? 0) >= MIN_ORDINARY_VISITS;
    const own: Left[] = [];
    for (const [index, { date, extra }] of perDay.entries()) {
      const left = leftOf(isEmpty, date, extra, besideOthers[index] ?? []);
      const [toCampaign, here] = [left.filter((entry) => isCampaign(entry.cell)), left.filter((entry) => !isCampaign(entry.cell))];
      for (const entry of toCampaign) {
        absorbed.push(entry);
        tell(elsewhere, botCampaignId(sourceId(entry.cell.row.source)), entry.people + entry.notChecked);
      }
      // So few that a campaign leaves over are its page's usual visitors.
      const isLeftover = toCampaign.length > 0 && sum(here.map((entry) => entry.people + entry.notChecked)) < MIN_BOT_VISITS;
      if (!isLeftover) own.push(...here);
      const day = days.get(date);
      if (!isEmpty || !day) continue;
      // Where nobody stayed, nobody is called people.
      const unread = sum((isLeftover ? toCampaign : left).map((entry) => entry.people));
      if (unread > 0) Object.assign(day, { people: (day.people ?? 0) - unread, unclear: (day.unclear ?? 0) + unread });
    }
    const placed = inPlace(found, own, isEmpty, elsewhere, pages);
    if (placed) kept.push(placed);
    else hiddenCrowds.push({ crowd, shownIn: [...elsewhere].sort((one, other) => other[1] - one[1] || one[0].localeCompare(other[0]))[0]?.[0] ?? null });
  }

  // A source with few unread visits is not a campaign that anybody ran. Those of
  // one channel are one row.
  const campaigns = new Map<string, Campaign>();
  const addTo = (source: string | null, channel: string, date: string, part: CampaignDay, of = source) => {
    const key = source === null ? `channel|${channel}` : `source|${source}`;
    const campaign = campaigns.get(key) ?? { source, channel, days: new Map<string, CampaignDay>(), parts: [] };
    campaign.parts.push({ name: of === null ? null : sourceKind(of), date, visits: part.visits });
    const at = campaign.days.get(date) ?? { visits: 0, notChecked: 0, engaged: 0 };
    campaign.days.set(date, { visits: at.visits + part.visits, notChecked: at.notChecked + part.notChecked, engaged: plus(at.engaged, part.engaged) });
    campaigns.set(key, campaign);
  };
  const absorbedBy = new Set(absorbed.map(({ cell }) => cell.row.source));
  const unreadRows = groupBy(input.fromCampaigns, (row) => `${row.date}|${row.channel}`);
  /** How many of some unread visits of a channel stayed, as the devices say. */
  const stayedIn = (date: string, channel: string, visits: number): number | null => {
    const totals = totalsOf(unreadRows.get(`${date}|${channel}`) ?? []);
    const share = engagedShare(totals);
    return share === null ? null : Math.round(share * visits);
  };
  for (const [key, on] of campaignOf) {
    const row = cells.get(key)?.row;
    if (!row) continue;
    const isOne = isKnown(row.source) && ((unreadBy.get(row.source) ?? 0) >= MIN_ORDINARY_VISITS || absorbedBy.has(row.source));
    for (const [date, visits] of on) addTo(isOne ? row.source : null, row.channel, date, { visits, notChecked: 0, engaged: stayedIn(date, row.channel, visits) }, row.source);
  }
  for (const { channel, date, visits } of unplaced) addTo(null, channel, date, { visits, notChecked: 0, engaged: stayedIn(date, channel, visits) });
  for (const { date, cell, people: some, notChecked: unknown } of absorbed) {
    const at = cell.on.get(date);
    const visits = some + unknown;
    addTo(cell.row.source, cell.row.channel, date, { visits, notChecked: unknown, engaged: at?.engaged == null ? null : Math.round((at.engaged / at.visits) * visits) });
  }
  return {
    days: input.days.map((day) => days.get(day.date) ?? day),
    campaigns: [...campaigns.values()].map((campaign) => campaignGroup(campaign, { ...input, unreadRows, pages })),
    crowds: input.crowds.flatMap(({ crowd }) => kept.filter((entry) => entry.id === crowd.id)),
    hiddenCrowds,
  };
}

const tell = (told: Map<string, number>, id: string, visits: number): unknown => told.set(id, (told.get(id) ?? 0) + visits);

/** A crowd with the visits that only it has, or null when it has none. */
function inPlace({ crowd, usualOn, title }: FoundCrowd, left: Left[], isEmpty: boolean, elsewhere: Map<string, number>, pages: VisitorPages): BotCrowd | null {
  const days = [...groupBy(left, (entry) => entry.date)].map(([date, entries]): BotCrowd['days'][number] => {
    const [known, unknown] = [sum(entries.map((entry) => entry.people)), sum(entries.map((entry) => entry.notChecked))];
    return { date, extra: known + unknown, ...(isEmpty && known > 0 ? { unclear: known } : {}), ...(unknown > 0 ? { notChecked: unknown } : {}) };
  }).sort((one, other) => one.date.localeCompare(other.date));
  const [first] = days;
  if (!first) return null;
  const { date: to } = days[days.length - 1] ?? first;
  const direct = left.filter((entry) => entry.cell.row.channel === 'Direct').map(({ date, cell, people, notChecked }) => {
    const at = cell.on.get(date);
    return { visits: people + notChecked, engaged: at?.engaged == null ? null : ((people + notChecked) * at.engaged) / at.visits };
  });
  const engaged = direct.map((entry) => entry.engaged).reduce(plus, 0);
  const others = sum([...elsewhere.values()]);
  const kinds = kindsOf(days.map((day) => day.date), left.map(({ date, cell: { row }, people, notChecked }) =>
    ({ name: row.sourced ? sourceKind(row.source) : pages.isKnown(row.page) ? `page:${pages.idOf(row.page)}` : null, date, visits: people + notChecked })));
  return {
    ...crowd, kinds, from: first.date, to, title: title(first.date, to), days, visits: sum(days.map((day) => day.extra)),
    usual: Math.round(sum(days.map((day) => usualOn(day.date)))), direct: { visits: visitsOf(direct), engaged: engaged === null ? null : Math.round(engaged) },
    evidence: others === 0 ? crowd.evidence : [...crowd.evidence, evidence('in-other-rows', 'context',
      `${plural(others, 'more visit')} on top of the usual number ${others === 1 ? 'has a row' : 'have rows'} of ${others === 1 ? 'its' : 'their'} own. An answer here does not decide ${others === 1 ? 'it' : 'them'}.`, null, [DEVICES, ACQUISITION], true)],
  };
}

/** A campaign as a row of the report: one source, whatever devices it came on. */
function campaignGroup(
  { source, channel, days: byDate, parts }: Campaign,
  { rows, unreadRows, usual, pages, seen, days: reportDays }: PlaceInput & { unreadRows: Map<string, Some<DeviceRow>> },
): BotGroup {
  const name = source === null ? channel : sourceName(source);
  const days = [...byDate].map(([date, { visits, notChecked, engaged }]): BotGroupDay =>
    ({ date, visits, unclear: visits - notChecked, ...(notChecked > 0 ? { notChecked } : {}), engaged, version: null, spread: null }))
    .sort((one, other) => one.date.localeCompare(other.date)) as Some<BotGroupDay>;
  const visits = visitsOf(days);
  const own = rows.filter((row) => row.sourced && byDate.has(row.date) && (source === null ? row.channel === channel : row.source === source));
  // The devices of a channel are those of this source on days on which it made
  // nearly all of the channel's unread visits.
  const channels = new Set(own.map((row) => row.channel).concat(source === null ? channel : []));
  const devices = days.flatMap(({ date, visits: made }) => {
    const here = [...channels].flatMap((entry) => unreadRows.get(`${date}|${entry}`) ?? []);
    return made >= visitsOf(here) * NEARLY_ALL ? here : [];
  });
  const engagedOf = days.map((day) => day.engaged).reduce(plus, 0);
  const stayed = evidence('nobody-read', 'supporting', 'Almost nobody stayed to read.',
    engagedOf === null ? null : `Google Analytics counts ${formatShare(engagedOf / visits)} of the visits as engaged.`, [DEVICES, ACQUISITION]);
  const signs = devices.length > 0 ? behavior(devices, usual, null).found.filter((item) => ['one-page', 'nobody-read'].includes(item.sign)) : [];
  const perSource = ranked(own, (row) => row.source).filter(([value]) => isKnown(value));
  const from = source !== null ? `They came from ${name}.` : perSource.length > 0 ? `They came from ${listed(perSource.map(([value]) => sourceName(value)))}.` : null;
  const kinds = new Set(devices.map((row) => `${row.osId}|${row.screen}`)).size;
  const sections = ranked(own, (row) => pages.section(row.page)).map(([section, value]) => ({ section, visits: value, usual: null }));
  const isMost = visits >= visitsOf(own) * NEARLY_ALL;
  const fix = noFix('Notice offers no rule while it cannot tell what this is.', 'A rule could leave out people.');
  return {
    id: source === null ? `campaign-of-channel:${nameId(channel, channel)}` : botCampaignId(sourceId(source)), kind: 'campaign',
    name: `Visits from ${name} that read nothing`, verdict: 'unclear', certainty: null, leaning: null,
    ...inReport(both('Almost nobody stayed to read, and a program can name any source.', 'People who tap a link or an ad inside an app can look the same.')),
    visits, firstSeen: days[0].date, lastSeen: lastOf(days).date, days, kinds: kindsOf(days.map((day) => day.date), parts), status: groupStatus(days, seen, null),
    provisionalDates: days.map((day) => day.date).filter((date) => reportDays.some((day) => day.date === date && day.provisional)),
    evidence: [
      ...(signs.some((item) => item.sign === 'nobody-read') ? signs : [...signs, stayed]),
      ...(from === null ? [] : [evidence('known-source', 'context', from,
        `The page report counts ${listed(ranked(own, (row) => row.channel).map(([value, count]) => `${plural(count, 'visit')} from ${value}`))} on these days. No report names both a source and a device, so Notice compared two reports.`, [ACQUISITION, DEVICES], true)]),
      ...(kinds > 1 ? [evidence('many-devices', 'context', `They used ${kinds} kinds of device.`, null)] : []),
    ],
    missing: [NO_NETWORK, 'Anybody can name this source in a link, and Google Analytics does not check it.',
      ...(days.some((day) => day.notChecked) ? [`Google Analytics gave no device details for ${plural(sum(days.map((day) => day.notChecked ?? 0)), 'visit')} of these.`] : [])],
    pages: own.length === 0 ? { basis: 'unknown', per100: null, sections: [], examples: [], text: 'Notice cannot say which pages it opened.' } : {
      basis: isMost ? 'read' : 'concluded', per100: null,
      text: `${isMost ? 'Mostly' : 'Probably mostly'} ${describeSections(sections)}.${isMost ? '' : ` These are the pages of all visits from ${name} on these days.`}`,
      sections: sections.slice(0, LISTED.sections), examples: examplesOf(own, pages),
    },
    fix, fixIfBot: noFix('Notice offers no rule, because people use the same devices and can follow the same links.', `A rule for this source would also leave out the people who come from ${name}.`),
    direct: { visits: 0, engaged: 0 },
    technical: devices.length > 0 ? technical(devices) : {
      browsers: [], versions: [], operatingSystems: [], screens: [], languages: [], channels: [...channels], pagesPerVisit: null, engagedShare: null, secondsPerVisit: null,
    },
  };
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

export type BotFamilies = ReadonlyMap<string, readonly Row[]>;

const bytesOf = (part: unknown): number => new TextEncoder().encode(JSON.stringify(part)).length;

/**
 * The report for a panel. A fault in here costs this section only, and never the
 * rest of the site's analysis. The report then says that it failed, which no
 * reader can take for "no bots". `onFailure` gets the fault, so it is not silent.
 */
export function botReportFor(families: BotFamilies, onFailure: (error: unknown) => void, detect: typeof detectBots = detectBots): BotReport {
  try {
    return detect(families);
  } catch (error) {
    onFailure(error);
    return {
      version: 1, state: 'failed', detail: 'Bot Detector stopped with an error, so Notice does not know whether bots came. The rest of this analysis is complete.', window: null,
      days: [], groups: [], groupsNotListed: { groups: 0, visits: 0 }, crowds: [], notes: [], direct: null, missing: ['Bot Detector could not read these visits. Notice tries again with the next analysis.'],
    };
  }
}

/** Everything Notice can say about who visited, from a panel's report families. */
export function detectBots(families: BotFamilies): BotReport {
  const read = (name: string): Row[] => [...(families.get(name) ?? [])];
  const deviceRows = read('ga4-visitor-devices');
  const landingRows = read('ga4-visitor-landings');
  const acquisitionRows = read('ga4-landing-page-acquisition');
  const deviceMarks = dayMarks(deviceRows, describesDevice);
  const landingMarks = dayMarks(landingRows, () => true);
  const pageMarks = dayMarks(acquisitionRows, () => true);
  const dates = [...new Set([...deviceMarks.keys(), ...pageMarks.keys()])].sort();
  const [start] = dates;
  const end = dates[dates.length - 1];
  if (start === undefined || end === undefined) {
    return {
      version: 1, state: 'not-collected', detail: 'No Google Analytics visits have been collected yet.', window: null,
      days: [], groups: [], groupsNotListed: { groups: 0, visits: 0 }, crowds: [], notes: [], direct: null, missing: [],
    };
  }

  assertDays(start, end);
  const missingOn = missingVisits(deviceMarks, pageMarks);
  const deviceDays = seenDays(deviceMarks, end, missingOn);
  const isWhole = (date: string) => !deviceMarks.has(date) || deviceDays.whole.has(date);
  const pages = new VisitorPages();
  const devices = readDevices(deviceRows);
  const landings = readLandings(landingRows, pages);
  const acquisition = readAcquisition(acquisitionRows, pages);
  // How known visitors move through the site: from the report that lists every
  // page, or from the other one if it listed every row of its days too.
  const known = (rows: { page: number; visits: number; sourced: boolean; date: string }[], marks: Map<string, DayMarks>) =>
    rows.filter((row) => row.sourced && !marks.get(row.date)?.provisional && pages.isKnown(row.page));
  const listsAll = [...landingMarks.values()].every((mark) => mark.cutoff === null && !mark.truncated);
  const usual = usualVisitors(devices, acquisition.length > 0 ? known(acquisition, pageMarks) : listsAll ? known(landings, landingMarks) : []);
  const posthog = posthogCheck(read('posthog-web-daily'), [{ name: ACQUISITION, marks: pageMarks }, { name: DEVICES, marks: deviceMarks }]);
  const crawls = findCrawls(acquisition, pageMarks, pages);
  const { candidates: grouped, fromCampaigns } = groupDevices(devices, usual, landings, landingMarks, isWhole);
  const candidates = nameApart(leanWithCrawls(grouped, crawls, fromCampaigns));
  const notDescribed = sum([...deviceMarks.values()].map((mark) => mark.undescribed));
  // Groups that may have made a page crawl: nobody read, and the page report does
  // not show them on a few pages.
  const walkers = groupBy(candidates.filter(({ judged, landed }) => (judged.verdict === 'bot' || hasSign(judged, 'nobody-read')) && !staysOnFewPages(landed))
    .flatMap((candidate) => candidate.rows).concat(fromCampaigns), (row) => row.date);
  const walkersOn: VisitsOn = (date) => visitsOf(walkers.get(date) ?? []);

  const deviceGroups = candidates.map((candidate): BotGroup => {
    const { rows, judged } = candidate;
    const isBot = judged.verdict === 'bot';
    const days = groupDays(rows, isBot && sourcedAreBots(rows, usual), candidate.landed);
    const last = lastOf(days).date;
    const largest = days.reduce((left, right) => (right.visits > left.visits ? right : left));
    const support = isBot && largest.visits >= MIN_ORDINARY_VISITS ? posthog(largest.date, largest.visits) : null;
    const statusOf = (on: Some<BotGroupDay>, own: Some<DeviceRow>) => groupStatus(on, deviceDays, doubtAbout(own, devices, deviceMarks));
    const surely = fixFor(candidate, devices, notDescribed, true);
    return {
      id: candidate.id, kind: 'device', name: candidate.name,
      verdict: judged.verdict, certainty: judged.certainty, leaning: judged.leaning, ...inReport(judged),
      visits: visitsOf(rows), firstSeen: days[0].date, lastSeen: last, days,
      kinds: kindsOf(days.map((day) => day.date), rows.map((row) => ({ name: `device:${deviceOf(row)}`, date: row.date, visits: row.visits, engaged: row.engaged }))),
      status: statusOf(days, rows),
      provisionalDates: days.filter((day) => deviceMarks.get(day.date)?.provisional).map((day) => day.date),
      evidence: [...judged.evidence, ...(support ? [support] : [])],
      missing: judged.missing,
      pages: pagesOf(candidate, crawls, walkersOn, pages),
      fix: judged.certainty === 'high' && isBot ? surely : isBot ? fixFor(candidate, devices, notDescribed, false)
        : noFix('Notice offers no rule while it cannot tell what this is.', 'A rule could leave out people.'),
      ...(judged.certainty === 'high' ? {} : { fixIfBot: surely }),
      ...ruledPart(rows, surely, statusOf),
      direct: directOf(rows),
      technical: technical(rows),
    };
  });

  // No report names both the device and the page. So a crawl's visits can be in
  // any group that is not known to stay on a few pages, and only what is larger
  // than these groups is counted once more.
  const sorted = groupBy(candidates.filter(({ landed }) => !staysOnFewPages(landed)).flatMap((candidate) => candidate.rows.filter((row) => !row.sourced)), (row) => row.date);
  const missing = missingInChannel(acquisition, devices, deviceMarks);
  const inGroups = new Set(candidates.flatMap((candidate) => candidate.rows));
  const withoutGroup = new Map(ranked(devices.filter((row) => !row.sourced && !inGroups.has(row)), (row) => row.date));
  const counted = crawls.flatMap((crawl): CountedCrawl[] => {
    const mark = deviceMarks.get(crawl.date);
    if (!mark) return [{ crawl, visits: Math.round(crawl.extraVisits) }];
    const left = Math.round(crawl.extraVisits - visitsOf(sorted.get(crawl.date) ?? []));
    if (left < Math.max(MIN_ORDINARY_VISITS, crawl.extraVisits / 2)) return [];
    const inDay = Math.min(left - Math.round(missing(`${crawl.date}|`)), (withoutGroup.get(crawl.date) ?? 0) + mark.undescribed);
    return inDay >= MIN_BOT_VISITS ? [{ crawl, visits: inDay }] : [];
  });
  const pageGroups = crawlGroups(counted, seenDays(pageMarks, end), posthog, (date) => deviceMarks.has(date), usual, pages);

  const suspectsOn = new Map(ranked([...deviceGroups, ...pageGroups].filter((group) => group.verdict === 'bot' || group.leaning === 'bot').flatMap((group) => group.days), (day) => day.date));
  const { days, campaigns, crowds, hiddenCrowds } = giveEachOnePlace({
    days: sortDays(dates, deviceMarks, pageMarks, deviceGroups, counted, missingOn, fromCampaigns),
    crowds: findCrowds({
      rows: acquisition, marks: pageMarks, devices, landings, pages,
      automated: (date) => suspectsOn.get(date) ?? 0,
      noDevice: (date) => deviceMarks.get(date)?.noDevice ?? 0,
      botScreens: new Set(candidates.filter((candidate) => candidate.judged.verdict === 'bot' && candidate.landed).map((candidate) => candidate.rows[0].screen)),
    }),
    rows: acquisition, devices, landings, landingMarks, candidates, crawls: pageGroups, fromCampaigns, usual, pages,
    seen: deviceDays.all.length > 0 ? deviceDays : seenDays(pageMarks, end), marks: deviceMarks, missing,
  });
  const all = [...deviceGroups, ...campaigns, ...pageGroups].sort((left, right) => right.visits - left.visits || left.id.localeCompare(right.id));
  // The kinds in a row get only the room that the rows leave.
  const withoutKinds = <Listed extends BotGroup | BotCrowd>(row: Listed): Listed => ({ ...row, kinds: undefined });
  let room = REPORT_BYTES - bytesOf([days, crowds.map(withoutKinds)]);
  const fits = (group: BotGroup): boolean => {
    const bytes = bytesOf(withoutKinds(group));
    if (bytes > room) return false;
    room -= bytes;
    return true;
  };
  const groups = [
    ...all.filter((group) => group.verdict === 'bot').slice(0, LISTED.bot),
    ...all.filter((group) => group.verdict === 'unclear' && group.visits >= MIN_BOT_VISITS).slice(0, LISTED.unclear),
  ].filter(fits);
  const shown = new Set(groups);
  const hidden = all.filter((group) => !shown.has(group));
  const visitsOnDays = (row: BotGroup | BotCrowd, kind: BotKind): number[] =>
    readBotSeries(kind.visits) ?? row.days.map((day) => ('extra' in day ? day.extra : day.visits));
  // A few visits can be one person's, and then the code of an address would be in the
  // report. A kind with more in one row is listed wherever it is, as in a saved answer.
  const named = new Set([...groups, ...crowds].flatMap((row) => (row.kinds ?? []).filter((kind) => sum(visitsOnDays(row, kind)) >= LEAST_KIND_VISITS).map(({ code }) => code)));
  const withKinds = <Listed extends BotGroup | BotCrowd>(row: Listed): Listed => {
    if (!row.kinds) return row;
    const kinds = row.kinds.filter(({ code }) => named.has(code));
    const small = row.kinds.filter(({ code }) => !named.has(code)).map((kind) => visitsOnDays(row, kind));
    const listed: Listed = { ...row, kinds, ...(small.length > 0 ? { unlisted: writeBotSeries(row.days.map((_, index) => sum(small.map((on) => on[index] ?? 0)))) } : {}) };
    const bytes = () => bytesOf([listed.kinds, listed.unlisted]);
    while (kinds.length > 0 && bytes() > room) kinds.pop();
    room -= bytes();
    return listed;
  };

  const visits = visitsOf(days);
  const direct = directOf(devices);
  const pageOnly = days.filter((day) => day.basis === 'pages').length;
  const absent = datesBetween(start, end).filter((date) => !deviceMarks.has(date) && !pageMarks.has(date));
  const cut = days.filter((day) => day.truncated && !day.missingVisits).map((day) => day.date);
  const short = days.filter((day) => day.missingVisits);
  const [firstDeviceDate] = deviceDays.all;
  return {
    version: 1,
    state: visits < BOT_MIN_VISITS_FOR_SHARE ? 'not-enough-data' : 'ready',
    detail: `${plural(visits, 'visit')} in ${plural(days.length, 'day')}.` +
      (visits < BOT_MIN_VISITS_FOR_SHARE ? ` Notice needs ${BOT_MIN_VISITS_FOR_SHARE} to say how many look automated.` : ''),
    window: { start, end },
    days, groups: groups.map(withKinds), crowds: crowds.map(withKinds),
    groupsNotListed: { groups: hidden.length, visits: visitsOf(hidden) },
    notes: notesFor(days, groups, crowds, hiddenCrowds, crawls),
    direct: direct.visits === 0 || firstDeviceDate === undefined ? null
      : { from: firstDeviceDate, to: deviceDays.all[deviceDays.all.length - 1] ?? firstDeviceDate, ...direct },
    missing: [
      ...(absent.length > 0 ? [`No visits were collected for ${describeDates(absent)}. Notice cannot know whether bots came then.`] : []),
      ...(cut.length > 0 ? [`Google Analytics cut its report for ${describeDates(cut)}, so there were more visits than shown.`] : []),
      ...(short.length > 0 ? [`On ${describeDates(short.map((day) => day.date))} the device report has ${plural(visitsOf(short), 'visit')}, and the page report has at least ${formatCount(sum(short.map((day) => day.missingVisits ?? 0)))} more. Notice cannot check the missing ones, so bots can be among them.`] : []),
      ...(pageOnly > 0 ? [`${plural(pageOnly, 'day')} without device data. There Notice sees only which pages were opened.`] : []),
      ...(notDescribed > 0 ? [`Google Analytics gave no device details for ${plural(notDescribed, 'visit')}, so there can be more bots.`] : []),
      ...(usual.shortShare === null && deviceDays.all.length > 0 ? [`Fewer than ${MIN_KNOWN_VISITS} visits came from known sources with Chrome, Edge or Opera, so Notice does not know which browser versions are usual here.`] : []),
      ...(landingMarks.size === 0 && deviceDays.all.length > 0 ? ['Google Analytics pages by screen size were not collected, so Notice cannot say which pages a group opened.'] : []),
    ],
  };
}

/** Every day of a report is gone through one by one, so the first and the last
 * have to be real days, and not thousands of years apart. */
const MOST_DAYS = 2000;
function assertDays(...dates: [string, string]): void {
  const times = dates.map((date) => {
    const at = new Date(`${date}T00:00:00Z`);
    if (Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== date) throw new Error('a report date is not a day');
    return at.getTime();
  });
  if ((times[1] ?? 0) - (times[0] ?? 0) > MOST_DAYS * 86_400_000) throw new Error('the report dates are too far apart');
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

/** The days on which the page report counts many visits that the device report
 * does not have, and how many. The two usually agree to within an eighth. */
function missingVisits(deviceMarks: Map<string, DayMarks>, pageMarks: Map<string, DayMarks>): Map<string, number> {
  return new Map([...deviceMarks].flatMap(([date, { visits }]): [string, number][] => {
    const missing = (pageMarks.get(date)?.visits ?? 0) - visits;
    return missing >= MIN_BOT_VISITS && missing > visits * (REPORTS_AGREE - 1) ? [[date, missing]] : [];
  }));
}

/** Every visit of a day in exactly one place. */
function sortDays(dates: string[], deviceMarks: Map<string, DayMarks>, pageMarks: Map<string, DayMarks>, groups: BotGroup[], crawls: CountedCrawl[], missingOn: Map<string, number>, fromCampaigns: DeviceRow[]): BotDay[] {
  const sorted = new Map<string, { bots: number; unclear: number }>();
  for (const group of groups) {
    for (const day of group.days) {
      const at = sorted.get(day.date) ?? { bots: 0, unclear: 0 };
      const bots = group.verdict === 'bot' ? day.visits - day.unclear : 0;
      sorted.set(day.date, { bots: at.bots + bots, unclear: at.unclear + day.visits - bots });
    }
  }
  for (const [date, visits] of ranked(fromCampaigns, (row) => row.date)) {
    const at = sorted.get(date) ?? { bots: 0, unclear: 0 };
    sorted.set(date, { ...at, unclear: at.unclear + visits });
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
        provisional: mark.provisional, truncated: mark.truncated || missingOn.has(date),
        ...(missingOn.has(date) ? { missingVisits: missingOn.get(date) ?? 0 } : {}),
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
function notesFor(days: BotDay[], groups: BotGroup[], crowds: BotCrowd[], hiddenCrowds: HiddenCrowd[], crawls: Crawl[]): BotNote[] {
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
  // A busy page still explains its days when all its visits have rows elsewhere.
  for (const { crowd, shownIn } of hiddenCrowds) {
    const ref = groups.some((group) => group.id === shownIn) ? shownIn : null;
    notes.push({ date: crowd.from, to: crowd.to, kind: 'crowd', ref, alert: false, text: `${crowd.title}. ${crowd.why}` });
  }
  return notes.sort((left, right) => left.date.localeCompare(right.date));
}
