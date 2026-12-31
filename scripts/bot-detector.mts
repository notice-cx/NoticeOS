// Bot Detector: which visits are people, which look automated, and which nobody
// can tell, from the GA4 reports a panel is built from.
//
// A wrong "bot" label costs a site owner real visitors, so a verdict needs signs
// that people cannot produce together. Volume, a shared network, a common device,
// one popular page, low engagement and a missing source are never such a sign:
// a class opening one link produces all of them. They appear as context at most.
//
// There are two ways to a "bot" verdict from device data and one from pages:
//   1. The device contradicts itself (a phone's screen on Windows), and at least
//      two more signs agree.
//   2. An ordinary device, where an unusual browser version, no reading at all,
//      no known source and one visit on each of many pages all come together.
//   3. Without device data: hundreds of pages that rarely get such visits each
//      get about one on the same day, across unrelated parts of the site.
// Anything odd that falls short is `unclear`. GA4's remainder row is
// `notChecked`, which is neither.
//
// Every other finding that says something about bots reads this report.

import type {
  BotCertainty, BotCrowd, BotDay, BotEvidence, BotFix, BotGroup, BotGroupDay, BotGroupPages, BotGroupState,
  BotLeaning, BotNote, BotReport,
} from '../packages/contract/src/bot-detector.mts';
import { BOT_MIN_VISITS_FOR_SHARE } from '../packages/contract/src/bot-detector.mts';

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
/** A group that stays and moves around the site reads like people, whatever its
 * device says. Both are needed: a script can make a visit count as engaged. */
const READS_LIKE_PEOPLE = { engaged: 0.3, pagesPerVisit: 1.3 };
/** Fewer visits from known sources than this say nothing about what is usual. */
const MIN_KNOWN_VISITS = 50;
/** A shortened version is odd only where at most one known visitor in ten has
 * one. Some privacy browsers report it too, and some sites attract them. */
const SHORT_VERSION_USUAL = 0.1;
/** A version at most one known visitor in fifty has is not in normal use here. */
const RARE_VERSION_SHARE = 0.02;
/** A group is described by a version only when nearly all of it has one. */
const NEARLY_ALL = 0.8;
/** One device type that names three systems, each in a tenth of its visits. A
 * phone's browser can show two: its own, and a computer's for "desktop site". */
const CHANGING_SYSTEMS = { systems: 3, share: 0.1 };
/** No phone is wider than this in its upright position. */
const PHONE_MAX_WIDTH = 500;
/** The widest iPad, held upright. */
const IPAD_MAX_WIDTH = 1100;
/** The narrowest monitor on its side is 3.6 times as tall as wide. */
const PAGE_LONG_SCREEN = 4;
/** One visit on each page: up to one and a half a day, on at least 50 different
 * pages. A few machines with their own start pages also make one visit a day on
 * each, and never on that many. */
const SPREAD = { visitsPerPage: 1.5, pages: 50 };
/** Known sources in at most one visit in twenty. Only for ordinary devices. */
const NO_SOURCE_SHARE = 0.95;
/** Up to this many visits on its busiest day, a group could be one computer. */
const ONE_MACHINE_VISITS = 20;
/** A screen's pages belong to a group that makes four fifths of its visits. */
const SCREEN_IS_THE_GROUP = 0.8;
/** Two reports count the same visits when they agree to within a quarter. */
const REPORTS_AGREE = 1.25;
/** Visits without a page view: under one view in two visits. */
const NO_PAGE_VIEWS = 0.5;

/** A page crawl. A page is usually quiet when it got a visit without a known
 * source on at most one other day in ten; at least a week of other days says
 * what is usual. 200 extra pages is more than a newsletter or a post links to,
 * three times the usual number is outside a normal week, and a page that people
 * share collects far more than three visits. Under about 200 pages a site can
 * never show it. */
const CRAWL = { quietDays: 0.1, minReferenceDays: 7, minPages: 200, timesUsual: 3, visitsPerPage: 3 };
/** One language or section can come from one link or one search engine that hides
 * its name. Three parts of the site, each with a twentieth of the visits and none
 * with more than 70%, cannot, and neither can a thousand pages. */
const CRAWL_IS_BOT = { sections: 3, partShare: 0.05, topShare: 0.7, pages: 1000 };
/** A group's size and the crawl's extra visits fit from half to one and a half. */
const SIZES_FIT = { from: 0.5, to: 1.5 };

/** Five days in a row always hold at least three working days. */
const GONE_DAYS = 5;
/** Bots change what a day says from one visit in five. */
const BURST = { share: 0.2, visits: 100 };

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

const DEVICES = 'GA4 visitors by device';
const LANDINGS = 'GA4 visitors by landing page and screen';
const ACQUISITION = 'GA4 landing pages by source';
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
  browser: string;
  version: string;
  os: string;
  screen: string;
  width: number;
  height: number;
  channel: string;
  sourced: boolean;
  provisional: boolean;
}

interface LandingRow extends Totals {
  date: string;
  page: string;
  screen: string;
  sourced: boolean;
}

interface AcquisitionRow {
  date: string;
  page: string;
  channel: string;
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
    const channel = text(row.sessionDefaultChannelGroup);
    return [{
      ...totals, ...size, channel,
      date: text(row.report_date), browser: text(row.browser), version: text(row.browserVersion),
      os: text(row.operatingSystem), screen: text(row.screenResolution),
      sourced: hasSource(channel), provisional: isTrue(row.provisional),
    }];
  });
}

/** Without a browser, a system or a screen there is nothing to look into. */
function describesDevice(row: Row): boolean {
  return !isRemainder(row) && isKnown(text(row.browser)) && isKnown(text(row.operatingSystem)) &&
    screenSize(text(row.screenResolution)) !== null;
}

function readLandings(rows: Row[]): LandingRow[] {
  return rows.flatMap((row) => {
    const totals = measured(row);
    return !totals || isRemainder(row) ? [] : [{
      ...totals, date: text(row.report_date), page: text(row.landingPage), screen: text(row.screenResolution),
      sourced: hasSource(text(row.sessionDefaultChannelGroup)),
    }];
  });
}

function readAcquisition(rows: Row[]): AcquisitionRow[] {
  return rows.flatMap((row) => {
    const visits = count(row.sessions);
    if (visits === null || visits === 0 || !text(row.report_date)) return [];
    const channel = text(row.sessionDefaultChannelGroup);
    return [{
      visits, channel, date: text(row.report_date), page: text(row.landingPage), source: text(row.sessionSourceMedium),
      sourced: hasSource(channel), engaged: count(row.engagedSessions),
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

const formatCount = (value: number): string => Math.round(value).toLocaleString('en-US');
const formatShare = (value: number): string =>
  value > 0 && value < 0.1 ? `${(value * 100).toFixed(1)}%` : `${Math.round(value * 100)}%`;
const formatScreen = (screen: string): string => screen.replace('x', ' × ');
const plural = (value: number, noun: string): string => `${formatCount(value)} ${noun}${Math.round(value) === 1 ? '' : 's'}`;
const slug = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

function formatDay(date: string): string {
  const parsed = new Date(`${date}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) ? date
    : parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

const formatDays = (from: string, to: string): string => (from === to ? formatDay(from) : `${formatDay(from)} to ${formatDay(to)}`);

function listed(values: string[], most = 3): string {
  const shown = values.slice(0, most);
  const rest = values.length - shown.length;
  if (rest > 0) return `${shown.join(', ')} and ${rest} more`;
  return shown.length < 2 ? shown.join('') : `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}`;
}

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

type Contradiction = 'phone-screen' | 'square-screen' | 'wide-iphone' | 'page-long-screen' | 'no-window';

/** The way a device contradicts itself, or null. People have reasons for much
 * that looks odd: an iPad says it is a Mac, a phone asking for the desktop site
 * says Mac or Linux, and Firefox can report its window, not its screen. */
function contradiction(row: { os: string; browser: string; width: number; height: number }): Contradiction | null {
  const { width, height, os } = row;
  if (width === 0 || height === 0) return null;
  if (height >= width * PAGE_LONG_SCREEN) return 'page-long-screen';
  if (os === 'iOS' && (width > height || width > IPAD_MAX_WIDTH)) return 'wide-iphone';
  if (!COMPUTERS.has(os)) return null;
  if (NEVER_A_PHONE.has(os) && width < PHONE_MAX_WIDTH && height > width) return 'phone-screen';
  if (width === height && row.browser !== 'Firefox') return 'square-screen';
  return width === 800 && height === 600 ? 'no-window' : null;
}

function contradictionText(kind: Contradiction, row: DeviceRow): string {
  const screen = formatScreen(row.screen);
  switch (kind) {
    case 'phone-screen': return `Its screen is ${screen}, the size of a phone, but it says it is ${systemName(row.os)}.`;
    case 'square-screen': return `Its screen is exactly square, ${screen}. ${row.os === 'Macintosh' ? 'No Mac has' : 'Almost no computer has'} such a screen.`;
    case 'wide-iphone': return `It says it is an iPhone or iPad, but its screen is ${screen}. None of them reports that.`;
    case 'page-long-screen': return `Its screen is ${screen}. No screen is that tall. Tools that photograph whole pages report such sizes.`;
    case 'no-window': return `Its screen is ${screen}, the size a browser reports when a program runs it without a window.`;
  }
}

function contradictionInShort(kind: Contradiction, row: DeviceRow): string {
  switch (kind) {
    case 'phone-screen': return `${row.os === 'Windows' ? 'no Windows computer' : 'no Chromebook'} has a phone-size screen`;
    case 'square-screen': return `${row.os === 'Macintosh' ? 'no Mac' : 'almost no computer'} has a square screen`;
    case 'wide-iphone': return `no iPhone or iPad has a ${formatScreen(row.screen)} screen`;
    case 'page-long-screen': return 'no screen is that tall';
    case 'no-window': return 'its screen size is the one a browser reports without a window';
  }
}

const major = (version: string): string => /^\d+/.exec(version)?.[0] ?? '';
/** From this many versions on, one group "keeps changing its browser". */
const MANY_VERSIONS = 5;
const isShort = (row: { browser: string; version: string }): boolean =>
  CHROMIUM.has(row.browser) && /^\d+\.0\.0\.0$/.test(row.version);

/** What visitors from known sources use, the site's own measure of "usual". */
interface Usual {
  /** Share of known Chrome, Edge and Opera visits with a shortened version, or
   * null with too few of them. */
  shortShare: number | null;
  /** Unknown is not odd: a site that cannot tell does not use the sign. */
  shortIsOdd: boolean;
  /** Whether nearly nobody with a known source has this version. */
  isRare: (row: DeviceRow) => boolean;
}

function usualDevices(rows: DeviceRow[]): Usual {
  const known = rows.filter((row) => row.sourced && !row.provisional);
  const chromium = known.filter((row) => CHROMIUM.has(row.browser));
  const chromiumVisits = visitsOf(chromium);
  const kind = (row: DeviceRow) => `${row.browser}|${row.os}`;
  const versions = new Map<string, { total: number; common: Set<string>; newest: number }>();
  for (const [key, members] of groupBy(known, kind)) {
    const total = visitsOf(members);
    const common = ranked(members, (row) => major(row.version)).filter(([, visits]) => visits / total > RARE_VERSION_SHARE).map(([value]) => value);
    versions.set(key, { total, common: new Set(common), newest: Math.max(0, ...common.map(Number)) });
  }
  const shortShare = chromiumVisits < MIN_KNOWN_VISITS ? null : visitsOf(chromium.filter(isShort)) / chromiumVisits;
  return {
    shortShare,
    shortIsOdd: shortShare !== null && shortShare <= SHORT_VERSION_USUAL,
    isRare: (row) => {
      const usual = versions.get(kind(row));
      const version = major(row.version);
      // A version newer than every common one has just come out.
      return usual !== undefined && usual.total >= MIN_KNOWN_VISITS && version !== '' &&
        !usual.common.has(version) && Number(version) < usual.newest;
    },
  };
}

// ---------------------------------------------------------------------------
// The pages of a group
// ---------------------------------------------------------------------------

const TOP_LEVEL = 'pages at the top level';

/** The first part of a page's path. Pages directly under the site's address are
 * one section: on a site without folders each would otherwise be its own. */
function section(page: string): string {
  const parts = page.replace(/[?#].*$/, '').split('/').filter(Boolean);
  return parts.length < 2 ? TOP_LEVEL : `/${parts[0]}`;
}

function describeSections(sections: { section: string; visits: number }[]): string {
  const total = visitsOf(sections);
  const main: string[] = [];
  let covered = 0;
  for (const entry of sections) {
    if (covered >= total * 0.6 || main.length === 3) break;
    main.push(entry.section === TOP_LEVEL ? entry.section : `pages under ${entry.section}`);
    covered += entry.visits;
  }
  return listed(main).replace(/(?<=, |and )pages under /g, '');
}

interface Spread {
  /** Visits of the group on days the page report covers. */
  visits: number;
  /** At least this many pages a day, added up over the days. */
  pageDays: number;
  /** At least this many different pages. */
  pages: number;
  listedVisits: number;
  rows: LandingRow[];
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
function spreadOf(members: Some<DeviceRow>, all: DeviceRow[], landings: Map<string, Some<LandingRow>>, marks: Map<string, DayMarks>): Spread | null {
  const screen = members[0].screen;
  const onScreen = all.filter((row) => row.screen === screen && !row.sourced);
  const own = members.filter((row) => !row.sourced);
  if (own.length === 0) return null;
  if (visitsOf(own) < visitsOf(onScreen) * SCREEN_IS_THE_GROUP) return null;
  const spread: Spread = { visits: 0, pageDays: 0, pages: 0, listedVisits: 0, rows: [] };
  let onScreenVisits = 0;
  let mostUnlisted = 0;
  for (const [date, rows] of groupBy(own, (row) => row.date)) {
    const mark = marks.get(date);
    if (!mark) continue;
    const found = landings.get(`${date}|${screen}`) ?? [];
    const visits = visitsOf(rows);
    const listedVisits = visitsOf(found);
    const unlisted = Math.max(0, visits - listedVisits);
    // Direct and Unassigned visits to one page are two rows.
    const channels = new Set(rows.map((row) => row.channel)).size;
    const unlistedPages = mark.cutoff === null ? 0 : unlisted / (mark.cutoff * channels);
    mostUnlisted = Math.max(mostUnlisted, unlistedPages);
    spread.pageDays += new Set(found.map((row) => row.page)).size + unlistedPages;
    spread.visits += visits;
    spread.listedVisits += listedVisits;
    spread.rows.push(...found);
    onScreenVisits += visitsOf(onScreen.filter((row) => row.date === date));
    if (mark.cutoff === null && listedVisits * REPORTS_AGREE < visits) return null;
  }
  if (spread.visits === 0 || spread.listedVisits > onScreenVisits * REPORTS_AGREE) return null;
  // The unlisted pages of two days can be the same ones.
  spread.pages = new Set(spread.rows.map((row) => row.page)).size + mostUnlisted;
  return spread;
}

const isSpread = (spread: Spread | null): spread is Spread =>
  spread !== null && spread.pages >= SPREAD.pages && spread.visits / spread.pageDays <= SPREAD.visitsPerPage;

// ---------------------------------------------------------------------------
// Page crawls
// ---------------------------------------------------------------------------

interface Crawl {
  date: string;
  verdict: 'bot' | 'unclear';
  extraPages: number;
  extraVisits: number;
  usualPages: number;
  sections: { section: string; visits: number; usual: number }[];
  pages: [string, number][];
  provisional: boolean;
}

interface PageDay { quiet: Map<string, number>; familiar: number; allPages: number }

/**
 * Days on which many pages that rarely get a visit without a known source each
 * got about one. A normal busy day opens more of the usual pages as well, so the
 * usual number of quiet pages grows with those. A day GA4 lost its sources on
 * looks the same without any new page, so the pages of all sources must rise too.
 */
function findCrawls(rows: AcquisitionRow[], marks: Map<string, DayMarks>): Crawl[] {
  const byDate = groupBy(rows, (row) => row.date);
  const settled = [...byDate.keys()].filter((date) => !marks.get(date)?.provisional);
  const settledSet = new Set(settled);
  const pageVisits = new Map<string, Map<string, number>>();
  const seenOn = new Map<string, number>();
  for (const [date, dayRows] of byDate) {
    const pages = new Map(ranked(dayRows.filter((row) => !row.sourced && isKnown(row.page)), (row) => row.page));
    pageVisits.set(date, pages);
    if (settledSet.has(date)) for (const page of pages.keys()) seenOn.set(page, (seenOn.get(page) ?? 0) + 1);
  }
  const days = new Map<string, PageDay>();
  for (const [date, pages] of pageVisits) {
    const self = settledSet.has(date) ? 1 : 0;
    const others = settled.length - self;
    const quiet = new Map([...pages].filter(([page]) => (seenOn.get(page) ?? 0) - self <= others * CRAWL.quietDays));
    days.set(date, {
      quiet,
      familiar: pages.size - quiet.size,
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
    const inSection = (pages: Map<string, number>) =>
      new Map(ranked([...pages].map(([page, visits]) => ({ page, visits })), (entry) => section(entry.page)));
    const usualSections = others.map((other) => inSection(other.quiet));
    const sections = [...inSection(day.quiet)]
      .map(([name, visits]) => {
        const usual = Math.round(median(usualSections.map((other) => other.get(name) ?? 0)) * growth);
        return { section: name, visits: visits - usual, usual };
      })
      .filter((entry) => entry.visits > 0)
      .sort((left, right) => right.visits - left.visits || left.section.localeCompare(right.section));
    const sorted = visitsOf(sections);
    const mixed = sections.filter((entry) => entry.visits >= sorted * CRAWL_IS_BOT.partShare).length >= CRAWL_IS_BOT.sections &&
      (sections[0]?.visits ?? 0) <= sorted * CRAWL_IS_BOT.topShare;
    crawls.push({
      date, sections, extraPages, extraVisits, usualPages,
      verdict: mixed || extraPages >= CRAWL_IS_BOT.pages ? 'bot' : 'unclear',
      pages: [...day.quiet].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0])),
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

/** PostHog must miss at least half of the extra visits, and its part of GA4's
 * visits must fall by a tenth, which is more than it moves from day to day. */
const POSTHOG_MISSED = { ofExtra: 0.5, ofUsual: 0.9 };

function posthogCheck(rows: Row[], ga4Visits: Map<string, number>): PosthogCheck {
  const visits = new Map<string, number>();
  // Later rows come from newer collections of the same day.
  for (const row of [...rows].sort((left, right) => text(left.report_date).localeCompare(text(right.report_date)))) {
    const value = count(row.estimated_sessions) ?? count(row.sessions);
    if (value !== null && text(row.date)) visits.set(text(row.date), value);
  }
  const partOf = (date: string): number | null => {
    const ga4 = ga4Visits.get(date);
    const seen = visits.get(date);
    return ga4 && seen !== undefined ? seen / ga4 : null;
  };
  return (date, extraVisits) => {
    const near = [-3, -2, -1, 1, 2, 3].map((step) => partOf(dayAfter(date, step))).filter((part) => part !== null);
    const here = partOf(date);
    const ga4 = ga4Visits.get(date) ?? 0;
    const usual = median(near);
    if (here === null || near.length < 3 || usual === 0 || here > usual * POSTHOG_MISSED.ofUsual) return null;
    const missed = (usual - here) * ga4;
    if (missed < usual * extraVisits * POSTHOG_MISSED.ofExtra) return null;
    return evidence('posthog-did-not-see-it', 'supporting',
      `PostHog did not see these visits on ${formatDay(date)}. It leaves out browsers that say a program runs them.`,
      `PostHog counted ${formatShare(here)} as many visits as GA4 on that day, and ${formatShare(usual)} on the days around it.`,
      [POSTHOG, ACQUISITION], true);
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

interface Candidate {
  id: string;
  name: string;
  rows: Some<DeviceRow>;
  judged: Judged;
  spread: Spread | null;
}

function evidence(sign: string, weight: BotEvidence['weight'], plain: string, detail: string | null = null, reports = [DEVICES], concluded = false): BotEvidence {
  return { sign, weight, text: plain, detail, reports, concluded };
}

const sentence = (words: string): string => `${words.charAt(0).toUpperCase()}${words.slice(1)}.`;

/** A sign in a few words, to put two of them into one sentence. */
const IN_SHORT: Record<string, string> = {
  'one-visit-per-page': 'it opened about one visit on each of many pages',
  'nobody-read': 'almost nobody stayed to read',
  'one-page': 'almost no visit opened a second page',
  'short-version': 'it hides its full browser version',
  'rare-version': 'its browser is an old version that visitors here rarely have',
};
const inShort = (found: BotEvidence[], ...wanted: string[]): string =>
  IN_SHORT[wanted.find((sign) => found.some((item) => item.sign === sign)) ?? ''] ?? '';

/** The signs every kind of group is read for. */
function behavior(rows: DeviceRow[], usual: Usual, spread: Spread | null) {
  const totals = totalsOf(rows);
  const pages = pagesPerVisit(totals);
  const seconds = secondsPerVisit(totals);
  const engaged = engagedShare(totals);
  const short = usual.shortIsOdd ? visitsOf(rows.filter(isShort)) / totals.visits : 0;
  const rare = visitsOf(rows.filter(usual.isRare)) / totals.visits;
  const signs = {
    // A visit with no page view at all is a gap in measuring, not one page.
    onePage: pages !== null && pages >= NO_PAGE_VIEWS && pages <= ONE_PAGE_PER_VISIT,
    nobodyRead: seconds !== null && engaged !== null && seconds <= NOBODY_READ_SECONDS && engaged <= NOBODY_READ_ENGAGED,
    oddVersion: short >= NEARLY_ALL || rare >= NEARLY_ALL,
    spread: isSpread(spread),
  };
  const found: BotEvidence[] = [];
  if (signs.oddVersion && short >= NEARLY_ALL) {
    const versions = ranked(rows.filter(isShort), (row) => major(row.version)).map(([value]) => value);
    found.push(evidence('short-version', 'supporting',
      `It hides its full browser version and says only ${versions[0]}.0.0.0.${versions.length >= MANY_VERSIONS ? ` It used ${versions.length} different versions.` : ''}`,
      `${formatShare(usual.shortShare ?? 0)} of the Chrome, Edge and Opera visits from known sources do this. Some privacy browsers do it too.`));
  } else if (signs.oddVersion) {
    const versions = ranked(rows.filter(usual.isRare), (row) => major(row.version)).map(([value]) => value);
    found.push(evidence('rare-version', 'supporting',
      `Its browser is an old version that visitors from known sources almost never have here: ${listed(versions)}.`,
      `Each version is in at most ${formatShare(RARE_VERSION_SHARE)} of the visits from known sources with the same browser and system.`));
  }
  if (signs.onePage) {
    found.push(evidence('one-page', 'supporting', 'Almost no visit opened a second page.', `${(pages ?? 0).toFixed(2)} pages per visit.`));
  }
  if (signs.nobodyRead) {
    found.push(evidence('nobody-read', 'supporting', 'Almost nobody stayed to read.',
      `${(seconds ?? 0).toFixed(1)} seconds per visit. GA4 counts ${formatShare(engaged ?? 0)} of the visits as engaged.`));
  }
  if (spread && signs.spread) {
    found.push(evidence('one-visit-per-page', 'supporting',
      'It opened many different pages, with about one visit on each page a day.',
      `${formatCount(spread.visits)} visits to at least ${formatCount(spread.pages)} different pages. ` +
        (spread.listedVisits < spread.visits * 0.9
          ? `The page report lists ${formatCount(spread.listedVisits)} of them. The rest were in rows too small to list, so they went to many different pages.`
          : 'The page report lists them by screen size.'),
      [DEVICES, LANDINGS], true));
  }
  const readsLikePeople = engaged !== null && pages !== null &&
    engaged >= READS_LIKE_PEOPLE.engaged && pages >= READS_LIKE_PEOPLE.pagesPerVisit;
  return { totals, signs, found, readsLikePeople };
}

const channelsOf = (rows: DeviceRow[]): string =>
  ranked(rows, (row) => row.channel).slice(0, 3).map(([channel, visits]) => `${channel || '(not set)'} ${formatCount(visits)}`).join(', ');

/** Facts that are true of many bots and of many people. */
function context(rows: DeviceRow[], totals: Totals): BotEvidence[] {
  const without = visitsOf(rows.filter((row) => !row.sourced)) / totals.visits;
  const engaged = engagedShare(totals);
  return [
    ...(without >= 0.5 ? [evidence('no-known-source', 'context',
      `GA4 does not know where ${without >= 0.995 ? 'the visits' : `${formatShare(without)} of the visits`} came from. This proves nothing by itself: a shared link looks the same.`,
      channelsOf(rows))] : []),
    ...(engaged !== null && engaged >= 0.5 ? [evidence('counted-as-engaged', 'context',
      `GA4 counts ${formatShare(engaged)} of the visits as engaged. A program can cause that too.`)] : []),
  ];
}

const NO_NETWORK = 'GA4 does not share the network of a visitor, so Notice cannot check who runs it.';
const SHARED_SCREEN = 'Other visitors have the same screen, and GA4 lists pages by screen only, so Notice cannot say which pages it opened.';

const isPhoneScreen = (row: { width: number; height: number }): boolean => row.width < PHONE_MAX_WIDTH && row.height > row.width;

/** Systems that each make a real part of the visits. */
function systemsOf(rows: DeviceRow[]): string[] {
  const visits = visitsOf(rows);
  return ranked(rows, (row) => row.os).filter(([, value]) => value >= visits * CHANGING_SYSTEMS.share).map(([os]) => os);
}
const changesSystem = (rows: DeviceRow[]): boolean => systemsOf(rows).length >= CHANGING_SYSTEMS.systems;

/** A group whose device contradicts itself. */
function judgeContradiction(rows: Some<DeviceRow>, usual: Usual, spread: Spread | null): Judged {
  const totals = totalsOf(rows);
  // A few real visitors with the same device must not speak for the group, and
  // they are the ones GA4 has a source for. They count as unclear later.
  const unsourced = rows.filter((row) => !row.sourced);
  const { signs, found, readsLikePeople } = behavior(visitsOf(unsourced) >= MIN_BOT_VISITS ? unsourced : rows, usual, spread);
  const strong: BotEvidence[] = [];
  const short: string[] = [];
  const changes = isPhoneScreen(rows[0]) && changesSystem(rows);
  if (changes) {
    const systems = ranked(rows, (row) => row.os);
    strong.push(evidence('changes-system', 'strong',
      `It always has the same browser and the same phone-size screen, ${formatScreen(rows[0].screen)}, but says it runs on ${listed(systems.map(([os]) => systemName(os)), 5)}.`,
      systems.map(([os, visits]) => `${os} ${formatCount(visits)}`).join(', ')));
    short.push('one browser with one screen says it runs on many systems');
  }
  const contradicted = [...groupBy(rows.filter((row) => contradiction(row) !== null), (row) => contradiction(row) ?? '').values()]
    .sort((left, right) => visitsOf(right) - visitsOf(left));
  for (const members of contradicted) {
    const kind = contradiction(members[0]);
    if (!kind) continue;
    // The system most of them name, so the sentence is about the group.
    const [mainSystem] = systemsOf(members);
    const example = members.find((row) => row.os === mainSystem) ?? members[0];
    strong.push(evidence(kind, 'strong', contradictionText(kind, example), `${plural(visitsOf(members), 'visit')} of ${formatCount(totals.visits)}.`));
    short.push(contradictionInShort(kind, example));
  }
  const agreeing = Object.values(signs).filter(Boolean).length;
  const busiest = Math.max(...[...groupBy(rows, (row) => row.date).values()].map(visitsOf));
  // One person's odd computer, or one machine with a start page, repeats every
  // sign day after day. Many different pages rule it out, and so do three systems.
  const oneMachine = !changes && busiest <= ONE_MACHINE_VISITS && !isSpread(spread);
  const isBot = totals.visits >= MIN_BOT_VISITS && !readsLikePeople && !oneMachine && agreeing >= 2;
  const first = short[0] ?? '';
  const missing = [NO_NETWORK, ...(spread === null ? [SHARED_SCREEN] : [])];
  const facts = [...strong, ...found, ...context(rows, totals)];
  if (!isBot) {
    return {
      verdict: 'unclear', certainty: null, leaning: readsLikePeople ? 'people' : 'bot', evidence: facts,
      missing: totals.visits < MIN_BOT_VISITS ? [...missing, `A verdict needs at least ${MIN_BOT_VISITS} visits.`] : missing,
      why: `${sentence(first)} ${readsLikePeople ? 'But its visitors read several pages, as people do.'
        : totals.visits < MIN_BOT_VISITS ? 'There are too few visits to say more.'
          : oneMachine ? 'But it is so small that it could be one computer.'
            : 'What it did on the site does not settle it.'}`,
    };
  }
  const second = inShort(found, 'nobody-read', 'one-page', 'one-visit-per-page', 'short-version', 'rare-version');
  return {
    verdict: 'bot', certainty: totals.visits >= MIN_HIGH_CERTAINTY_VISITS && agreeing >= 3 ? 'high' : 'medium',
    leaning: null, missing, evidence: facts,
    why: sentence(`${first}, and ${second}`),
  };
}

/** A group on an ordinary device with an unusual version. Null when nothing
 * about it is odd enough to leave the people. */
function judgeOddVersion(rows: Some<DeviceRow>, all: DeviceRow[], usual: Usual, spread: Spread | null): Judged | null {
  const { totals, signs, found, readsLikePeople } = behavior(rows, usual, spread);
  if (totals.visits < MIN_BOT_VISITS || readsLikePeople || !signs.onePage) return null;
  const short = visitsOf(rows.filter(isShort)) >= totals.visits * NEARLY_ALL;
  // An old phone that gets no updates has a rare version and is still a person's.
  if (!short && !signs.nobodyRead) return null;
  // GA4 names the sources of a day late, so only settled days can say "none".
  const settled = rows.filter((row) => !row.provisional);
  const { browser, screen } = rows[0];
  const systems = new Set(rows.map((row) => row.os));
  const same = all.filter((row) => row.browser === browser && row.screen === screen && systems.has(row.os) &&
    !row.provisional && (isShort(row) || usual.isRare(row)));
  const withoutSource = visitsOf(same) === 0 ? 0 : visitsOf(same.filter((row) => !row.sourced)) / visitsOf(same);
  const isBot = signs.oddVersion && visitsOf(settled) >= MIN_ORDINARY_VISITS && withoutSource >= NO_SOURCE_SHARE &&
    signs.nobodyRead && signs.spread;
  const version = inShort(found, 'short-version', 'rare-version');
  return {
    verdict: isBot ? 'bot' : 'unclear', certainty: isBot ? 'medium' : null,
    leaning: !isBot && signs.nobodyRead ? 'bot' : null,
    missing: [NO_NETWORK, ...(spread === null ? [SHARED_SCREEN] : [])],
    evidence: [...found, ...context(rows, totals)],
    why: isBot
      ? sentence(`${IN_SHORT['one-visit-per-page']}, almost nobody stayed to read, and ${version}`)
      : `${sentence(`${version ? `${version}, and ` : ''}${inShort(found, 'nobody-read', 'one-page')}`)} But people can have such a device too.`,
  };
}

/** Many visits on one current, ordinary device that nobody read. It can hide a
 * careful bot, and links opened inside an app can look the same. */
function judgeUnread(rows: DeviceRow[], usual: Usual, spread: Spread | null): Judged | null {
  const { totals, signs, found } = behavior(rows, usual, spread);
  if (totals.visits < MIN_ORDINARY_VISITS || !signs.onePage || !signs.nobodyRead) return null;
  return {
    verdict: 'unclear', certainty: null, leaning: signs.spread ? 'bot' : null,
    missing: [NO_NETWORK, ...(spread === null ? [SHARED_SCREEN] : [])], evidence: [...found, ...context(rows, totals)],
    why: 'Almost nobody stayed to read, but the device is an ordinary one. Links that people open inside an app can look the same.',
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
      evidence('no-page-views', 'supporting', 'GA4 counted most of these visits without a page.', `${pages.toFixed(2)} pages per visit.`),
      ...(sourced >= 0.5 ? [evidence('known-source', 'context', `${formatShare(sourced)} of the visits came from a known source.`, channelsOf(rows))] : []),
      ...context(rows, totals),
    ],
    missing: ['Without pages Notice cannot see what these visitors did.'],
    why: 'GA4 counted the visits but almost no pages. That is more often a gap in measuring than a bot.',
  };
}

/** Systems whose visits behave alike belong together, so a bot that changes its
 * system stays one group. Reading and not reading are kept apart. */
function reads(rows: DeviceRow[]): boolean {
  const engaged = engagedShare(totalsOf(rows));
  return engaged === null || engaged > NOBODY_READ_ENGAGED;
}

const DEVICE_NAMES: Record<string, string> = {
  Windows: 'Windows PC', Macintosh: 'Mac', Linux: 'Linux computer', 'Chrome OS': 'Chromebook', iOS: 'iPhone or iPad', Android: 'Android device',
};
const plainSystem = (os: string): string => (os === 'Macintosh' ? 'Mac' : os);
const deviceName = (os: string): string => DEVICE_NAMES[os] ?? `${os} device`;

/** A short name a site owner can say out loud. */
function groupName(rows: Some<DeviceRow>, judged: Judged): string {
  const has = (sign: string) => judged.evidence.some((item) => item.sign === sign);
  const [main = rows[0].os, ...others] = systemsOf(rows);
  const device = others.length === 0 ? deviceName(main) : 'Computer';
  if (has('changes-system') || has('phone-screen')) return 'Phone screen on a computer';
  if (has('square-screen')) return `${device} with a square screen`;
  if (has('wide-iphone')) return 'iPhone or iPad with a computer screen';
  if (has('page-long-screen')) return `${device} with a page-long screen`;
  if (has('no-window')) return 'Browser without a window';
  if (has('no-page-views')) return `${deviceName(main)} that opens almost no pages`;
  if (has('short-version')) {
    return new Set(rows.map((row) => major(row.version))).size >= MANY_VERSIONS
      ? `${deviceName(main)} that keeps changing its browser` : `${deviceName(main)} that hides its browser version`;
  }
  return has('rare-version') ? `${deviceName(main)} with an old browser` : `${deviceName(main)} that reads nothing`;
}

/** Every device row in at most one group. What is left has no sign and counts as people. */
function groupDevices(all: DeviceRow[], usual: Usual, landings: LandingRow[], landingMarks: Map<string, DayMarks>): Candidate[] {
  const landingIndex = groupBy(landings.filter((row) => !row.sourced), (row) => `${row.date}|${row.screen}`);
  const candidates: Candidate[] = [];
  const taken = new Set<DeviceRow>();
  const take = (id: string, rows: Some<DeviceRow>, judge: (spread: Spread | null) => Judged | null) => {
    const spread = spreadOf(rows, all, landingIndex, landingMarks);
    const judged = judge(spread);
    if (!judged) return;
    for (const row of rows) taken.add(row);
    candidates.push({ id, rows, judged, spread, name: groupName(rows, judged) });
  };

  for (const rows of groupBy(all, (row) => `${row.browser}|${row.screen}`).values()) {
    const impossible = rows.filter((row) => contradiction(row) !== null);
    // A phone-size screen on three systems is one bot. Its visits are the ones
    // that contradict themselves or hide their version. When those do not show
    // three systems, all visits without a known source may, with full versions.
    const changing = !isPhoneScreen(rows[0]) ? undefined
      : [rows.filter((row) => contradiction(row) !== null || isShort(row)), rows.filter((row) => !row.sourced)].find(changesSystem);
    const group = some(changing ?? impossible);
    if (group) take(`device:${slug(rows[0].browser)}:${rows[0].screen}`, group, (spread) => judgeContradiction(group, usual, spread));
  }

  const odd = all.filter((row) => !taken.has(row) && !row.sourced && ((usual.shortIsOdd && isShort(row)) || usual.isRare(row)));
  for (const rows of groupBy(odd, (row) => `${row.browser}|${row.screen}`).values()) {
    const bySystem = [...groupBy(rows, (row) => row.os).values()];
    for (const reading of [false, true]) {
      const members = some(bySystem.filter((system) => reads(system) === reading).flat());
      const id = `device:${slug(rows[0].browser)}:${rows[0].screen}:unusual-version${reading ? ':reads' : ''}`;
      if (members) take(id, members, (spread) => judgeOddVersion(members, all, usual, spread));
    }
  }

  // The missing page views are the device's, so its browsers are one group.
  for (const rows of groupBy(all.filter((row) => !taken.has(row)), (row) => `${row.os}|${row.screen}`).values()) {
    const members = some([...groupBy(rows, (row) => row.browser).values()].filter((browser) => (pagesPerVisit(totalsOf(browser)) ?? 1) < NO_PAGE_VIEWS).flat());
    if (members) take(`device:${slug(rows[0].os)}:${rows[0].screen}:no-pages`, members, () => judgeNoPageViews(members));
  }

  const plain = all.filter((row) => !taken.has(row) && !row.sourced);
  for (const rows of groupBy(plain, (row) => `${row.browser}|${row.os}|${row.screen}`).values()) {
    // On a common device the readers of other days would hide one unread day.
    const unreadDays = [...groupBy(rows, (row) => row.date).values()].filter((day) => judgeUnread(day, usual, null) !== null);
    const members = judgeUnread(rows, usual, null) ? rows : some(unreadDays.flat());
    if (members) take(`device:${slug(rows[0].browser)}:${slug(rows[0].os)}:${rows[0].screen}:unread`, members, (spread) => judgeUnread(members, usual, spread));
  }
  return candidates;
}

// ---------------------------------------------------------------------------
// Devices and page crawls together
// ---------------------------------------------------------------------------

type VisitsOn = (date: string) => number;

/** The crawls a group accounts for: its visits of the day are about as many as
 * the extra ones, and nearly all of the day's visits that could have made them. */
function crawlsOf(rows: DeviceRow[], crawls: Crawl[], rivals: VisitsOn): { crawls: Crawl[]; visits: number } {
  const own = groupBy(rows, (row) => row.date);
  const fitting = crawls.filter((crawl) => {
    const visits = visitsOf(own.get(crawl.date) ?? []);
    const fit = crawl.extraVisits / Math.max(1, visits);
    return visits >= rivals(crawl.date) * SCREEN_IS_THE_GROUP && fit >= SIZES_FIT.from && fit <= SIZES_FIT.to;
  });
  return { crawls: fitting, visits: sum(fitting.map((crawl) => visitsOf(own.get(crawl.date) ?? []))) };
}

/**
 * An unread group on an ordinary computer becomes a bot when a page crawl of its
 * size fell on its days: one device, hundreds of unusual pages once each, and
 * nobody reading. On phones a messaging app can lose the reading time of many
 * people, so there it needs a crawl that no search engine can explain.
 */
function settleWithCrawls(candidates: Candidate[], crawls: Crawl[]): Candidate[] {
  const unread = candidates.filter(({ judged }) => judged.evidence.some((item) => item.sign === 'nobody-read'));
  const byDate = groupBy(unread.flatMap((candidate) => candidate.rows), (row) => row.date);
  const rivals: VisitsOn = (date) => visitsOf(byDate.get(date) ?? []);
  return candidates.map((candidate) => {
    const { judged, rows } = candidate;
    const visits = visitsOf(rows);
    if (judged.verdict === 'bot' || visits < MIN_ORDINARY_VISITS || !unread.includes(candidate) ||
        !judged.evidence.some((item) => item.sign === 'one-page')) return candidate;
    const usable = systemsOf(rows).every((os) => COMPUTERS.has(os)) ? crawls : crawls.filter((crawl) => crawl.verdict === 'bot');
    const found = crawlsOf(rows, usable, rivals);
    if (found.visits < visits / 2) return candidate;
    const extra = sum(found.crawls.map((crawl) => crawl.extraVisits));
    return {
      ...candidate,
      judged: {
        ...judged, verdict: 'bot', certainty: 'medium', leaning: null,
        why: 'About as many visits as this group made went to hundreds of rarely visited pages, about one to each, and almost nobody stayed to read.',
        evidence: [
          evidence('fits-page-crawl', 'strong',
            `On ${listed(found.crawls.map((crawl) => formatDay(crawl.date)))} hundreds of rarely visited pages each got about one visit, and this group is about as large.`,
            `${formatCount(extra)} extra visits in the page report, ${formatCount(found.visits)} visits of this group in the device report.`,
            [DEVICES, ACQUISITION], true),
          ...judged.evidence,
        ],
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
  const { signs } = behavior(sourced, usual, null);
  return signs.onePage && signs.nobodyRead;
}

function groupDays(rows: Some<DeviceRow>, allBots: boolean): Some<BotGroupDay> {
  const days = [...groupBy(rows, (row) => row.date)]
    .map(([date, members]) => ({
      date,
      visits: visitsOf(members),
      unclear: allBots ? 0 : visitsOf(members.filter((row) => row.sourced)),
    }))
    .sort((left, right) => left.date.localeCompare(right.date));
  return some(days) ?? [{ date: rows[0].date, visits: visitsOf(rows), unclear: 0 }];
}

const lastOf = <T,>(items: Some<T>): T => items[items.length - 1] ?? items[0];

/** Whether a group is still coming, judged by its own rhythm. */
function groupStatus(days: Some<{ date: string }>, dates: string[], couldHide: boolean): { state: BotGroupState; text: string } {
  const seen = new Set(days.map((day) => day.date));
  const last = lastOf(days).date;
  const quiet = dates.filter((date) => date > last).length;
  let longestPause = 0;
  let pause = 0;
  for (const date of dates.filter((value) => value >= days[0].date && value <= last)) {
    pause = seen.has(date) ? 0 : pause + 1;
    longestPause = Math.max(longestPause, pause);
  }
  const lastSeen = `Last seen on ${formatDay(last)}`;
  if (quiet === 0) return { state: 'active', text: 'Seen on the newest day.' };
  if (quiet <= longestPause) return { state: 'active', text: `${lastSeen}. It has paused this long before.` };
  if (quiet < Math.max(GONE_DAYS, longestPause * 2)) {
    return { state: 'quiet', text: `${lastSeen}. ${plural(quiet, 'day')} without it ${quiet === 1 ? 'is' : 'are'} too few to call it gone.` };
  }
  return couldHide
    ? { state: 'unknown', text: `${lastSeen}. It was always small, so GA4 may still count it without listing it.` }
    : { state: 'gone', text: `${lastSeen}. Not seen in the ${plural(quiet, 'day')} since.` };
}

/** A group whose usual rows are as small as the smallest listed one can slip
 * under the list without leaving. */
function couldHide(rows: DeviceRow[], marks: Map<string, DayMarks>, last: string): boolean {
  const cutoffs = [...marks].filter(([date, mark]) => date > last && mark.cutoff !== null).map(([, mark]) => mark.cutoff ?? 0);
  return cutoffs.length > 0 && median(rows.map((row) => row.visits)) <= median(cutoffs) * 2;
}

function pagesOf(candidate: Candidate, crawls: Crawl[], botVisits: VisitsOn): BotGroupPages {
  const { spread } = candidate;
  const total = visitsOf(candidate.rows);
  if (spread && spread.listedVisits >= total / 2) {
    const sections = ranked(spread.rows, (row) => section(row.page)).map(([name, visits]) => ({ section: name, visits, usual: null }));
    return {
      basis: 'read',
      text: `${sentence(`mostly ${describeSections(sections)}`)} GA4 lists the pages of ${formatCount(Math.min(spread.listedVisits, total))} of its ${formatCount(total)} visits by screen size.`,
      sections: sections.slice(0, LISTED.sections),
      examples: ranked(spread.rows, (row) => row.page).slice(0, LISTED.examples).map(([page, visits]) => ({ page: page || '(not set)', visits })),
    };
  }
  const found = crawlsOf(candidate.rows, crawls, botVisits);
  if (found.visits >= total / 2) {
    const sections = mergeSections(found.crawls);
    const extra = sum(found.crawls.map((crawl) => crawl.extraVisits));
    return {
      basis: 'concluded',
      text: `Probably mostly ${describeSections(sections)}. On ${listed(found.crawls.map((crawl) => formatDay(crawl.date)))} rarely visited pages got ` +
        `${formatCount(extra)} more visits than usual, close to the ${formatCount(found.visits)} visits of this group. ` +
        'No report names both the device and the page, so Notice compared two reports.',
      sections: sections.slice(0, LISTED.sections),
      examples: crawlExamples(found.crawls),
    };
  }
  return {
    basis: 'unknown', sections: [], examples: [],
    text: spread === null ? SHARED_SCREEN
      : `Notice cannot say which pages it opened. GA4 lists the pages of only ${formatCount(spread.listedVisits)} of its ${formatCount(total)} visits.`,
  };
}

function mergeSections(crawls: Crawl[]): BotGroupPages['sections'] {
  return [...groupBy(crawls.flatMap((crawl) => crawl.sections), (entry) => entry.section)]
    .map(([name, entries]) => ({ section: name, visits: visitsOf(entries), usual: sum(entries.map((entry) => entry.usual)) }))
    .sort((left, right) => right.visits - left.visits || left.section.localeCompare(right.section));
}

const crawlExamples = (crawls: Crawl[]): BotGroupPages['examples'] =>
  ranked(crawls.flatMap((crawl) => crawl.pages.map(([page, visits]) => ({ page, visits }))), (entry) => entry.page)
    .slice(0, LISTED.examples).map(([page, visits]) => ({ page, visits }));

const noFix = (why: string, affected: string, othersMatched = 0): BotFix => ({
  safety: 'none', text: why, conditions: null, catches: 0, othersMatched, affected, tests: [],
});

/** What a page could check. Only signs that contradict each other make a safe
 * rule, and other visitors with the same device are counted against it. */
function fixFor(candidate: Candidate, all: DeviceRow[], notChecked: number): BotFix {
  const { rows } = candidate;
  const { browser, screen } = rows[0];
  const total = visitsOf(rows);
  const contradicting = systemsOf(rows.filter((row) => contradiction(row) !== null));
  const safe = contradicting.length > 0;
  const systems = safe ? contradicting : systemsOf(rows);
  const device = `${browser} on ${listed(systems.map(systemName), 5)} with a ${formatScreen(screen)} screen`;
  if (!safe && isPhoneScreen(rows[0])) {
    return noFix('There is no safe rule. Many real phones have this screen.', `A rule for ${device} would also leave out people with such a phone.`);
  }
  const own = new Set<DeviceRow>(rows);
  const matches = (row: DeviceRow) => row.browser === browser && row.screen === screen && systems.includes(row.os);
  const catches = visitsOf(rows.filter(matches));
  const others = visitsOf(all.filter((row) => matches(row) && (row.sourced || !own.has(row))));
  if (others > catches * WRONGLY_AFFECTED) {
    return noFix('There is no safe rule. Real visitors have the same browser, system and screen.',
      `A rule for ${device} would also leave out ${plural(others, 'visit')} that do not belong to this group.`, others);
  }
  const uncovered = total - catches;
  return {
    safety: safe ? 'safe' : 'check-first',
    conditions: { browsers: [browser], operatingSystems: [...systems].sort(), screens: [screen] },
    catches, othersMatched: others,
    text: `Do not count a visit when the browser is ${browser}, the system is ${systems.map(plainSystem).join(' or ')} and the screen is exactly ${formatScreen(screen)}.` +
      (uncovered >= total * 0.1 ? ` This covers ${formatCount(catches)} of its ${formatCount(total)} visits. On its other systems real phones have the same screen.` : ''),
    affected: (others > 0 ? `${sentence(`${plural(others, 'other visit')} in this period had this device`)} `
      : 'No other visit that GA4 describes had this device in this period. ') +
      (safe ? 'A person would need a very unusual screen to be left out.' : 'But a person could have it, so look at the numbers again after a few weeks.') +
      (notChecked > 0 ? ` GA4 does not describe ${plural(notChecked, 'visit')}, so a few of those could match too.` : ''),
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
    screens: top((row) => row.screen), channels: top((row) => row.channel),
    pagesPerVisit: round(pagesPerVisit(totals)), engagedShare: round(engagedShare(totals)), secondsPerVisit: round(secondsPerVisit(totals)),
  };
}

interface CountedCrawl { crawl: Crawl; visits: number }

/** The start of a sentence that says how few parts of the site hold most visits. */
function fewParts(sections: Crawl['sections']): string {
  const most = visitsOf(sections) * CRAWL_IS_BOT.topShare;
  const [first, second] = sections.map((entry) => entry.visits);
  if ((first ?? 0) >= most) return 'Most are in one part of the site, so a';
  return (first ?? 0) + (second ?? 0) >= most ? 'Most are in two parts of the site, so a' : 'A';
}

/** Crawls on neighboring days are one group, known by its first day. */
function crawlGroups(crawls: CountedCrawl[], dates: string[], posthog: PosthogCheck, hasDevices: (date: string) => boolean): BotGroup[] {
  const runs: Some<CountedCrawl>[] = [];
  for (const entry of crawls) {
    const run = runs[runs.length - 1];
    const previous = run ? lastOf(run) : null;
    if (run && previous && previous.crawl.verdict === entry.crawl.verdict && dayAfter(previous.crawl.date, 1) === entry.crawl.date) run.push(entry);
    else runs.push([entry]);
  }
  return runs.map((run): BotGroup => {
    const { verdict } = run[0].crawl;
    const isBot = verdict === 'bot';
    const largest = run.reduce((left, right) => (right.visits > left.visits ? right : left)).crawl;
    const pages = Math.round(largest.extraPages);
    const sections = mergeSections(run.map((entry) => entry.crawl));
    const support = posthog(largest.date, largest.extraVisits);
    const days: Some<BotGroupDay> = [groupDay(run[0]), ...run.slice(1).map(groupDay)];
    const last = lastOf(days).date;
    const perPage = largest.extraVisits / largest.extraPages;
    const each = perPage < 1.25 ? 'about one visit' : perPage < 2.5 ? 'one or two visits' : 'a few visits';
    return {
      id: `pages:${days[0].date}`, kind: 'page-crawl',
      name: `Visits to ${formatCount(pages)} rarely visited pages`,
      verdict,
      certainty: !isBot ? null : support && !largest.provisional ? 'medium' : 'low',
      leaning: isBot ? null : 'bot',
      why: isBot
        ? `On ${formatDay(largest.date)} about ${formatCount(pages)} rarely visited pages in different parts of the site each got ${each}. People do not spread out like that.`
        : `On ${formatDay(largest.date)} about ${formatCount(pages)} rarely visited pages each got ${each}. ${fewParts(largest.sections)} search engine that hides its name could explain it.`,
      visits: visitsOf(run), firstSeen: days[0].date, lastSeen: last, days,
      status: groupStatus(days, dates, false),
      provisionalDates: run.filter((entry) => entry.crawl.provisional).map((entry) => entry.crawl.date),
      evidence: [
        evidence('one-visit-per-page', 'strong',
          'Far more pages than usual got a visit without a known source, and most got only one or two.',
          `${formatCount(largest.extraPages + largest.usualPages)} rarely visited pages on ${formatDay(largest.date)}, against about ${formatCount(largest.usualPages)} on a comparable day.`, [ACQUISITION]),
        evidence('many-parts', isBot ? 'strong' : 'context',
          isBot
            ? `The pages are in different parts of the site: ${describeSections(sections)}. No single link or search leads people to all of them.`
            : `Most are ${describeSections(sections)}. One search engine or one link collection can send people to such pages.`,
          sections.slice(0, LISTED.sections).map((entry) => `${entry.section} ${formatCount(entry.visits)}, usually ${formatCount(entry.usual ?? 0)}`).join('; '), [ACQUISITION]),
        ...(support ? [support] : []),
      ],
      missing: [
        run.some((entry) => hasDevices(entry.crawl.date))
          ? 'The device report does not show one device behind these visits.'
          : 'GA4 device data was not collected for these days, so Notice cannot see what the visitors used.',
        'The number of visits is an estimate: what came on top of a usual day.',
      ],
      pages: { basis: 'read', text: sentence(`mostly ${describeSections(sections)}`), sections: sections.slice(0, LISTED.sections), examples: crawlExamples([largest]) },
      fix: noFix('There is no safe rule. Notice knows the pages of this group and not its device.', 'A rule on pages would also leave out the people who read them.'),
      direct: { visits: 0, engaged: 0 },
      technical: {
        browsers: [], versions: [], operatingSystems: [], screens: [], channels: [],
        pagesPerVisit: null, engagedShare: null, secondsPerVisit: null,
      },
    };
  });
}

const groupDay = ({ crawl, visits }: CountedCrawl): BotGroupDay =>
  ({ date: crawl.date, visits, unclear: crawl.verdict === 'unclear' ? visits : 0 });

// ---------------------------------------------------------------------------
// Crowds of people
// ---------------------------------------------------------------------------

interface CrowdInput {
  rows: AcquisitionRow[];
  marks: Map<string, DayMarks>;
  devices: DeviceRow[];
  landings: LandingRow[];
  /** Visits already explained by a bot or a page crawl. */
  automated: VisitsOn;
  /** Screens whose visits without a known source belong to a bot. */
  botScreens: Set<string>;
}

const SOURCE_NAMES: Record<string, string> = {
  google: 'Google', bing: 'Bing', duckduckgo: 'DuckDuckGo', yahoo: 'Yahoo', 'classroom.google.com': 'Google Classroom',
};
const sourceOf = (row: AcquisitionRow): string => row.source.split(' / ')[0]?.trim() ?? '';
const sourceName = (source: string): string => SOURCE_NAMES[source] ?? source;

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
      day.sources.set(sourceOf(row), (day.sources.get(sourceOf(row)) ?? 0) + row.visits);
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
      `${formatShare(Math.min(1, known / extra))} of the extra visits have a known source.${top.length > 0 ? ` ${top.slice(0, 3).map((entry) => `${entry.source} ${formatCount(entry.visits)}`).join(', ')}.` : ''}`, [ACQUISITION]));
  }
  if ([...byDate.values()].every((day) => day.engaged !== null)) {
    const engaged = extraOf((day) => day?.engaged ?? 0);
    if (engaged >= extra * PEOPLE_SIGNS.engaged) {
      found.push(evidence('stayed', 'supporting', 'Most of them stayed to read.', `GA4 counts ${formatShare(Math.min(1, engaged / extra))} of the extra visits as engaged.`, [ACQUISITION]));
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

const NO_DEVICE_DATA = 'GA4 device data was not collected for these days, so Notice cannot see what the visitors used.';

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

/** Long page addresses would make an id longer than a store accepts. */
function crowdId(kind: string, value: string, date: string): string {
  if (value.length <= 120) return `${kind}:${value}:${date}`;
  let check = 0;
  for (const char of value) check = (check * 31 + (char.codePointAt(0) ?? 0)) % 2_147_483_647;
  return `${kind}:${value.slice(0, 120)}~${check.toString(36)}:${date}`;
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
    });
  }

  const landingIndex = groupBy(input.landings, (row) => `${row.date}|${row.page}`);
  const peaks = (kind: 'page' | 'source', key: (row: AcquisitionRow) => string, rows: AcquisitionRow[], told: (date: string, value: string) => boolean) => {
    for (const [value, members] of groupBy(rows, key)) {
      if (!isKnown(value) || visitsOf(members) < PEAK.extra) continue;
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
        crowds.push({
          ...judged,
          id: crowdId(kind, value, date), kind, from: date, to: lastOf(run),
          page: kind === 'page' ? value : null, source: kind === 'source' ? value : null,
          title: `Many visits ${kind === 'page' ? `to ${value}` : `from ${sourceName(value)}`}, ${formatDays(date, lastOf(run))}`,
          visits, usual: Math.round(usual * run.length),
          days: run.map((day) => ({ date: day, extra: Math.round(visitsOn(day) - usual) })),
        });
      }
    }
  };
  peaks('page', (row) => row.page, input.rows, () => false);
  const pagePeaks = crowds.filter((crowd) => crowd.page !== null);
  peaks('source', sourceOf, input.rows.filter((row) => row.sourced), (date, value) => {
    const visits = (byDate.get(date) ?? []).filter((row) => row.sourced && sourceOf(row) === value);
    return pagePeaks.some((crowd) => crowd.from <= date && crowd.to >= date &&
      visitsOf(visits.filter((row) => row.page === crowd.page)) >= visitsOf(visits) / 2);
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
  const deviceDates = [...deviceMarks.keys()].sort();
  const dates = [...new Set([...deviceDates, ...pageMarks.keys()])].sort();
  const [start] = dates;
  const end = dates[dates.length - 1];
  if (start === undefined || end === undefined) {
    return {
      version: 1, state: 'not-collected', detail: 'No Google Analytics visits have been collected yet.', window: null,
      days: [], groups: [], groupsNotListed: { groups: 0, visits: 0 }, crowds: [], notes: [], direct: null, missing: [],
    };
  }

  const devices = readDevices(deviceRows);
  const landings = readLandings(landingRows);
  const acquisition = readAcquisition(acquisitionRows);
  const usual = usualDevices(devices);
  const posthog = posthogCheck(read('posthog-web-daily'),
    new Map(dates.map((date) => [date, (pageMarks.get(date) ?? deviceMarks.get(date))?.visits ?? 0])));
  const crawls = findCrawls(acquisition, pageMarks);
  const candidates = nameApart(settleWithCrawls(groupDevices(devices, usual, landings, landingMarks), crawls));
  const notChecked = sum([...deviceMarks.values()].map((mark) => mark.undescribed));
  const botRows = groupBy(candidates.filter((candidate) => candidate.judged.verdict === 'bot').flatMap((candidate) => candidate.rows), (row) => row.date);
  const botVisitsOn: VisitsOn = (date) => visitsOf(botRows.get(date) ?? []);

  const deviceGroups = candidates.map((candidate): BotGroup => {
    const { rows, judged } = candidate;
    const isBot = judged.verdict === 'bot';
    const days = groupDays(rows, isBot && sourcedAreBots(rows, usual));
    const last = lastOf(days).date;
    const largest = days.reduce((left, right) => (right.visits > left.visits ? right : left));
    const support = isBot && largest.visits >= MIN_ORDINARY_VISITS ? posthog(largest.date, largest.visits) : null;
    const direct = rows.filter((row) => row.channel.toLowerCase() === 'direct');
    const rule = fixFor(candidate, devices, notChecked);
    return {
      id: candidate.id, kind: 'device', name: candidate.name,
      verdict: judged.verdict, certainty: judged.certainty, leaning: judged.leaning, why: judged.why,
      visits: visitsOf(rows), firstSeen: days[0].date, lastSeen: last, days,
      status: groupStatus(days, deviceDates, couldHide(rows, deviceMarks, last)),
      provisionalDates: days.filter((day) => deviceMarks.get(day.date)?.provisional).map((day) => day.date),
      evidence: [...judged.evidence, ...(support ? [support] : [])],
      missing: judged.missing,
      pages: pagesOf(candidate, crawls, botVisitsOn),
      ...(isBot ? { fix: rule } : {
        fix: noFix('Notice offers no rule while it cannot tell what this is.', 'A rule could leave out people.'),
        fixIfBot: rule,
      }),
      direct: { visits: visitsOf(direct), engaged: sum(direct.map((row) => row.engaged ?? 0)) },
      technical: technical(rows),
    };
  });

  // A crawl that a device already explains is not counted twice.
  const counted = crawls.flatMap((crawl): CountedCrawl[] => {
    if (!deviceMarks.has(crawl.date)) return [{ crawl, visits: Math.round(crawl.extraVisits) }];
    const left = Math.round(crawl.extraVisits - botVisitsOn(crawl.date));
    return crawl.verdict === 'bot' && left >= Math.max(MIN_ORDINARY_VISITS, crawl.extraVisits / 2) ? [{ crawl, visits: left }] : [];
  });
  const pageGroups = crawlGroups(counted, dates, posthog, (date) => deviceMarks.has(date));
  const days = sortDays(dates, deviceMarks, pageMarks, deviceGroups, counted);
  const dayOf = new Map(days.map((day) => [day.date, day]));

  const all = [...deviceGroups, ...pageGroups].sort((left, right) => right.visits - left.visits || left.id.localeCompare(right.id));
  const groups = [
    ...all.filter((group) => group.verdict === 'bot').slice(0, LISTED.bot),
    ...all.filter((group) => group.verdict === 'unclear' && group.visits >= MIN_BOT_VISITS).slice(0, LISTED.unclear),
  ];
  const shown = new Set(groups);
  const hidden = all.filter((group) => !shown.has(group));
  const crowds = findCrowds({
    rows: acquisition, marks: pageMarks, devices, landings,
    automated: (date) => {
      const day = dayOf.get(date);
      return (day?.bots ?? 0) + (day?.basis === 'pages' ? day.unclear ?? 0 : 0);
    },
    botScreens: new Set(candidates.filter((candidate) => candidate.judged.verdict === 'bot' && candidate.spread).map((candidate) => candidate.rows[0].screen)),
  });

  const visits = visitsOf(days);
  const direct = devices.filter((row) => row.channel.toLowerCase() === 'direct');
  const pageOnly = days.filter((day) => day.basis === 'pages').length;
  const [firstDeviceDate] = deviceDates;
  return {
    version: 1,
    state: visits < BOT_MIN_VISITS_FOR_SHARE ? 'not-enough-data' : 'ready',
    detail: `${plural(visits, 'visit')} in ${plural(days.length, 'day')}.` +
      (visits < BOT_MIN_VISITS_FOR_SHARE ? ` Notice needs ${BOT_MIN_VISITS_FOR_SHARE} to say how many look automated.` : ''),
    window: { start, end },
    days, groups, crowds,
    groupsNotListed: { groups: hidden.length, visits: visitsOf(hidden) },
    notes: notesFor(days, groups, crowds, crawls),
    direct: direct.length === 0 || firstDeviceDate === undefined ? null : {
      from: firstDeviceDate, to: deviceDates[deviceDates.length - 1] ?? firstDeviceDate,
      visits: visitsOf(direct), engaged: sum(direct.map((row) => row.engaged ?? 0)),
    },
    missing: [
      ...(pageOnly > 0 ? [`${plural(pageOnly, 'day')} without device data. There Notice sees only which pages were opened.`] : []),
      ...(notChecked > 0 ? [`GA4 counts ${plural(notChecked, 'visit')} without describing the device. They could not be checked, so there can be more bots.`] : []),
      ...(usual.shortShare === null && deviceDates.length > 0 ? [`Fewer than ${MIN_KNOWN_VISITS} visits came from known sources with Chrome, Edge or Opera, so Notice does not know which browser versions are usual here.`] : []),
      ...(landingMarks.size === 0 && deviceDates.length > 0 ? ['GA4 pages by screen size were not collected, so Notice cannot say which pages a group opened.'] : []),
      ...(days.some((day) => day.truncated) ? ['GA4 cut its report on some days, so those days had more visits than shown.'] : []),
    ],
  };
}

/** Two groups with one name also say their screen. */
function nameApart(candidates: Candidate[]): Candidate[] {
  const names = groupBy(candidates.filter((candidate) => visitsOf(candidate.rows) >= MIN_BOT_VISITS), (candidate) => candidate.name);
  return candidates.map((candidate) => ((names.get(candidate.name)?.length ?? 0) > 1
    ? { ...candidate, name: `${candidate.name}, ${formatScreen(candidate.rows[0].screen)}` } : candidate));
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
        bots: bots + fromUnchecked + fromPeople, unclear, people: people - fromPeople, notChecked: mark.undescribed - fromUnchecked,
        provisional: mark.provisional, truncated: mark.truncated,
      };
    }
    const page = pageMarks.get(date);
    const visits = page?.visits ?? 0;
    return {
      date, basis: 'pages', visits,
      bots: crawl?.crawl.verdict === 'bot' ? crawl.visits : null,
      unclear: crawl?.crawl.verdict === 'unclear' ? crawl.visits : null,
      people: null, notChecked: visits - (crawl?.visits ?? 0),
      provisional: page?.provisional ?? false, truncated: page?.truncated ?? false,
    };
  });
}

/** One plain sentence for each day, or run of days, a reader would ask about. */
function notesFor(days: BotDay[], groups: BotGroup[], crowds: BotCrowd[], crawls: Crawl[]): BotNote[] {
  const dayOf = new Map(days.map((day) => [day.date, day]));
  const burst = days.filter((day) => (day.bots ?? 0) >= BURST.visits && (day.bots ?? 0) >= day.visits * BURST.share).map((day) => day.date);
  const notes: BotNote[] = [];
  for (const run of runsOf(burst)) {
    const to = lastOf(run);
    const visitsIn = (group: BotGroup) => sum(group.days.filter((day) => run.includes(day.date)).map((day) => day.visits - day.unclear));
    const here = groups.filter((group) => group.verdict === 'bot').map((group) => ({ group, visits: visitsIn(group) }))
      .filter((entry) => entry.visits > 0).sort((left, right) => right.visits - left.visits);
    const top = here[0];
    if (!top) continue;
    const total = sum(run.map((date) => dayOf.get(date)?.visits ?? 0));
    const rest = sum(run.map((date) => dayOf.get(date)?.bots ?? 0)) - top.visits;
    const pages = top.group.pages.sections.length > 0 && top.visits >= top.group.visits / 2
      ? `, ${top.group.pages.basis === 'concluded' ? 'probably mostly' : 'mostly'} to ${describeSections(top.group.pages.sections)}` : '';
    notes.push({
      date: run[0], to, kind: 'bot-burst', ref: top.group.id, alert: run[0] !== days[0]?.date,
      text: (top.group.kind === 'page-crawl'
        ? `${formatCount(top.visits)} of ${formatCount(total)} visits look automated${pages}. They went to many rarely visited pages, about one to each.`
        : `One bot made ${formatCount(top.visits)} of ${formatCount(total)} visits${pages}.`) +
        (rest > 0 ? ` Smaller bots made ${formatCount(rest)}.` : ''),
    });
  }
  const told = new Set(burst);
  for (const crawl of crawls.filter((entry) => !told.has(entry.date))) {
    const group = groups.find((entry) => entry.kind === 'page-crawl' && entry.days.some((day) => day.date === crawl.date));
    notes.push({
      date: crawl.date, to: crawl.date, kind: 'page-crawl', ref: group?.id ?? null, alert: false,
      text: `About ${formatCount(crawl.extraPages)} rarely visited pages got visits without a known source, mostly ${describeSections(crawl.sections)}. ` +
        (crawl.verdict === 'bot' ? 'This looks automated.' : 'Notice cannot tell who it was.'),
    });
  }
  for (const crowd of crowds) {
    notes.push({ date: crowd.from, to: crowd.to, kind: 'crowd', ref: crowd.id, alert: false, text: `${crowd.title}. ${crowd.why}` });
  }
  return notes.sort((left, right) => left.date.localeCompare(right.date));
}
