// Synthetic GA4 visitor reports for an example site, and what Bot Detector says
// about them. The demo and the page's tests read the same rows through the real
// detection, so neither can show a verdict the detection would not give.

import type { BotReport } from '../packages/contract/src/bot-detector.mts';
import { detectBots } from './bot-detector.mts';

type Row = Record<string, string | number | boolean>;

export interface ExampleDay {
  date: string;
  /** People's visits. Bots and crowds come on top. */
  visits: number;
}

/** One kind of visitor that is not the site's usual crowd. */
export interface ExampleVisitor {
  browser: string;
  versions: string[];
  systems: string[];
  screen: string;
  language?: string;
  /** Its visits on a day, 0 for none. */
  visits: (date: string) => number;
  channel?: string;
  engaged?: number;
  pagesPerVisit?: number;
  seconds?: number;
  /** Where visit `index` of the day landed. */
  page?: (index: number, date: string) => string;
}

/** Visits that come together: a class, a newsletter, or a campaign that nobody reads. */
export interface ExampleCrowd {
  from: string;
  to: string;
  /** Extra visits on each of its days. */
  visits: number;
  source: string;
  page?: string;
  /** Nobody stays, and they come on many kinds of device. */
  unread?: boolean;
}

export interface ExampleVisits {
  days: ExampleDay[];
  /** The first day with device data. Every day has it when left out. */
  devicesFrom?: string;
  /** The newest days GA4 is still counting. */
  provisionalDays?: number;
  visitors?: ExampleVisitor[];
  crowds?: ExampleCrowd[];
  /** The part of people's visits GA4 adds up without a device. */
  notChecked?: number;
}

const DEVICES: [browser: string, version: string, system: string, screen: string, weight: number][] = [
  ['Chrome', '143.0.7499.110', 'Windows', '1920x1080', 16],
  ['Chrome', '143.0.7499.110', 'Windows', '1536x864', 12],
  ['Chrome', '142.0.7444.176', 'Windows', '1366x768', 7],
  ['Edge', '143.0.3650.80', 'Windows', '1920x1080', 7],
  ['Chrome', '143.0.7499.109', 'Macintosh', '1440x900', 7],
  ['Safari', '26.1', 'Macintosh', '1512x982', 6],
  ['Chrome', '142.0.7444.180', 'Chrome OS', '1366x768', 8],
  ['Safari', '26.1', 'iOS', '390x844', 10],
  ['Safari', '26.1', 'iOS', '393x852', 8],
  ['Safari', '18.6', 'iOS', '430x932', 5],
  ['Chrome', '143.0.7499.146', 'Android', '412x915', 7],
  ['Chrome', '142.0.7444.171', 'Android', '384x832', 4],
  ['Firefox', '146.0', 'Windows', '1920x1080', 3],
];
const CHANNELS: [channel: string, source: string, weight: number][] = [
  ['Organic Search', 'google / organic', 58],
  ['Direct', '(direct) / (none)', 24],
  ['Organic Search', 'bing / organic', 9],
  ['Referral', 'news.example / referral', 6],
  ['Organic Social', 'social.example / referral', 3],
];
const PAGES = ['/', '/guides/getting-started', '/guides/weekly-plan', '/recipes/tomato-soup', '/recipes/lentil-curry',
  '/recipes/flatbread', '/tools/portion-calculator', '/tools/shopping-list', '/about', '/blog/what-changed'];

const LANGUAGE = 'en-us';

const DAY_MS = 86_400_000;

/** A whole number split by weight, every visit placed. */
function split(total: number, weights: number[]): number[] {
  const all = weights.reduce((sum, weight) => sum + weight, 0);
  let left = total;
  let weightLeft = all;
  return weights.map((weight) => {
    const part = weightLeft === 0 ? 0 : Math.round(left * weight / weightLeft);
    left -= part;
    weightLeft -= weight;
    return part;
  });
}

const measured = (visits: number, engaged: number, pagesPerVisit: number, seconds: number): Row => ({
  sessions: visits,
  engagedSessions: Math.round(visits * engaged),
  screenPageViews: Math.round(visits * pagesPerVisit),
  userEngagementDuration: Math.round(visits * seconds),
});

/** The rows a panel build would read for this site. */
export function exampleVisitRows({ days, devicesFrom = '', provisionalDays = 3, visitors = [], crowds = [], notChecked = 0.4 }: ExampleVisits): Map<string, Row[]> {
  const acquisition: Row[] = [];
  const devices: Row[] = [];
  const landings: Row[] = [];
  days.forEach(({ date, visits }, index) => {
    const day: Row = { report_date: date, provisional: index >= days.length - provisionalDays, provider_truncated: false };
    const withDevices = date >= devicesFrom;
    const people = split(visits, CHANNELS.map(([, , weight]) => weight));
    CHANNELS.forEach(([channel, source], at) => {
      split(people[at]!, PAGES.map((_, page) => PAGES.length - page)).forEach((count, page) => {
        if (count > 0) {
          acquisition.push({ ...day, landingPage: PAGES[page]!, sessionDefaultChannelGroup: channel, sessionSourceMedium: source, ...measured(count, 0.62, 2.1, 48) });
        }
      });
      if (!withDevices) return;
      const described = Math.round(people[at]! * (1 - notChecked));
      split(described, DEVICES.map((device) => device[4])).forEach((count, device) => {
        const [browser, browserVersion, operatingSystem, screenResolution] = DEVICES[device]!;
        if (count > 0) devices.push({ ...day, row_grain: 'row', browser, browserVersion, operatingSystem, screenResolution, languageCode: LANGUAGE, sessionDefaultChannelGroup: channel, ...measured(count, 0.62, 2.1, 48) });
      });
    });
    if (withDevices) {
      const described = people.reduce((sum, count) => sum + Math.round(count * (1 - notChecked)), 0);
      if (visits > described) devices.push({ ...day, row_grain: 'remainder', browser: '(remaining rows)', browserVersion: '', operatingSystem: '', screenResolution: '', sessionDefaultChannelGroup: '', ...measured(visits - described, 0.5, 1.8, 40) });
    }
    for (const crowd of crowds) {
      if (date < crowd.from || date > crowd.to) continue;
      const pages = crowd.page ? [crowd.page] : PAGES.slice(1, 6);
      const made = (count: number): Row => (crowd.unread ? measured(count, 0, 1, 0) : measured(count, 0.7, 2.6, 80));
      const screens = crowd.unread ? Array.from({ length: Math.ceil(crowd.visits / 40) }, (_, at) => `${1200 + at * 8}x900`) : ['1366x768'];
      split(crowd.visits, pages.map(() => 1)).forEach((count, page) => acquisition.push({ ...day, landingPage: pages[page]!,
        sessionDefaultChannelGroup: 'Referral', sessionSourceMedium: `${crowd.source} / referral`, ...made(count) }));
      if (withDevices) split(crowd.visits, screens.map(() => 1)).forEach((count, at) => devices.push({ ...day, row_grain: 'row', browser: 'Chrome', browserVersion: '142.0.7444.180',
        operatingSystem: 'Chrome OS', screenResolution: screens[at]!, languageCode: LANGUAGE, sessionDefaultChannelGroup: 'Referral', ...made(count) }));
    }
    for (const visitor of visitors) {
      const total = visitor.visits(date);
      if (total <= 0) continue;
      const { channel = 'Direct', engaged = 0, pagesPerVisit = 1, seconds = 0, language = LANGUAGE } = visitor;
      const byPage = new Map<string, number>();
      for (let at = 0; at < total; at += 1) {
        const page = visitor.page?.(at, date) ?? '/';
        byPage.set(page, (byPage.get(page) ?? 0) + 1);
      }
      for (const [landingPage, count] of byPage) {
        acquisition.push({ ...day, landingPage, sessionDefaultChannelGroup: channel, sessionSourceMedium: '(direct) / (none)', ...measured(count, engaged, pagesPerVisit, seconds) });
        if (withDevices) landings.push({ ...day, row_grain: 'row', landingPage, screenResolution: visitor.screen, sessionDefaultChannelGroup: channel, ...measured(count, engaged, pagesPerVisit, seconds) });
      }
      if (!withDevices) continue;
      const kinds = visitor.systems.flatMap((system) => visitor.versions.map((version) => ({ system, version })));
      split(total, kinds.map(() => 1)).forEach((count, at) => {
        if (count > 0) devices.push({ ...day, row_grain: 'row', browser: visitor.browser, browserVersion: kinds[at]!.version, operatingSystem: kinds[at]!.system,
          screenResolution: visitor.screen, languageCode: language, sessionDefaultChannelGroup: channel, ...measured(count, engaged, pagesPerVisit, seconds) });
      });
    }
  });
  return new Map([['ga4-landing-page-acquisition', acquisition], ['ga4-visitor-devices', devices], ['ga4-visitor-landings', landings]]);
}

export const exampleBotReport = (visits: ExampleVisits): BotReport => detectBots(exampleVisitRows(visits));

/** `count` days up to and including `end`, with weekends a third quieter. */
export function exampleDays(end: string, count: number, visits: number): ExampleDay[] {
  return Array.from({ length: count }, (_, index) => {
    const at = new Date(Date.parse(`${end}T00:00:00Z`) - (count - 1 - index) * DAY_MS);
    const weekend = at.getUTCDay() === 0 || at.getUTCDay() === 6;
    const wave = 1 + 0.06 * Math.sin(index * 1.7);
    return { date: at.toISOString().slice(0, 10), visits: Math.round(visits * (weekend ? 0.66 : 1) * wave) };
  });
}

const before = (end: string, days: number): string => new Date(Date.parse(`${end}T00:00:00Z`) - days * DAY_MS).toISOString().slice(0, 10);

/** Another page for each visit, in every month of the report. */
const onePage = (name: string, date: string, index: number): string => `/recipes/${name}-${Math.floor(Date.parse(date) / DAY_MS) % 100}-${index}`;

/** `count` shortened Chrome versions, from `first` up. */
const shortened = (first: number, count: number): string[] => Array.from({ length: count }, (_, at) => `${first + at}.0.0.0`);

/** A large day comes back after this many days, so a site that goes on past `end`
 * keeps its history and always has a recent one. */
const REPEATS_AFTER = 35;
const isRepeat = (date: string, first: string): boolean =>
  date >= first && ((Date.parse(date) - Date.parse(first)) / DAY_MS) % REPEATS_AFTER === 0;

/** The kinds of visitor an example site has besides its usual people: a bot that
 * came in a burst, one that gave itself away a month ago and still comes daily,
 * and three groups nobody can judge. A day stays what it was when the site is read
 * again later, past `end`, where `later` says how many visits the site has then. */
export function exampleVisitors(end: string, visits: number, later: (date: string) => number = () => visits): ExampleVisitor[] {
  const usual = (date: string): number => (date > end ? later(date) : visits);
  const burst = before(end, 5);
  const first = before(end, 30);
  // A few more or fewer each day, and never by chance: a report is the same on
  // every run.
  const about = (share: number, least: number) => (date: string) =>
    Math.max(least, Math.round(usual(date) * share * (1 + 0.25 * Math.sin(Date.parse(date) / DAY_MS * 2.3))));
  const phone = about(0.02, 5);
  return [
    { browser: 'Chrome', versions: ['139.0.0.0'], systems: ['Macintosh'], screen: '1366x1366',
      visits: (date) => isRepeat(date, burst) ? Math.round(usual(date) * 0.7) : date > before(end, 12) ? 3 : 0,
      page: (index, date) => isRepeat(date, burst) ? `/${['de', 'fr', 'es', 'pt'][index % 4]}/recipes/page-${index}` : onePage('page', date, index) },
    { browser: 'Chrome', versions: shortened(118, 5), systems: ['Windows', 'Macintosh', 'Linux', 'iOS'], screen: '375x812',
      visits: (date) => isRepeat(date, first) ? Math.round(usual(date) * 0.6) : date > first ? phone(date) : 0, page: (index, date) => onePage('page', date, index) },
    { browser: 'Chrome', versions: shortened(118, 16), systems: ['Windows'], screen: '1280x1200',
      visits: about(0.03, 6), page: (index, date) => onePage('archive', date, index) },
    { browser: 'Chrome', versions: ['139.0.0.0'], systems: ['Windows'], screen: '1800x1125', visits: about(0.012, 4) },
    { browser: 'Safari', versions: ['18.6'], systems: ['iOS'], screen: '414x896',
      visits: about(0.024, 3), engaged: 0.05, pagesPerVisit: 0.1, seconds: 1 },
  ];
}

/** One example site, seen from its newest day: everything the page can say
 * about a site with bots, unclear visitors and busy days that are people. */
export function exampleSite(end: string, visits = 1400, later?: (date: string) => number): ExampleVisits {
  return {
    days: exampleDays(end, 45, visits),
    devicesFrom: before(end, 34),
    visitors: exampleVisitors(end, visits, later),
    crowds: [{ from: before(end, 19), to: before(end, 17), visits: Math.round(visits * 0.93), source: 'classroom.google.com' }],
  };
}
