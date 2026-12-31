// A made-up site for the Bot Detector tests. Every test adds visits to ordinary
// days of it, so a sign has to stand out among real visitors. All names and pages
// are invented.

import { detectBots } from '../bot-detector.mts';

export const FIRST_DAY = '2026-09-01';
export const LAST = 27;
export const day = (index) => new Date(Date.parse(`${FIRST_DAY}T00:00:00Z`) + index * 86_400_000).toISOString().slice(0, 10);
export const range = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => from + index);

export const FULL = '148.0.7778.97';
export const SEARCH = { sessionDefaultChannelGroup: 'Organic Search', sessionSourceMedium: 'google / organic' };
export const DIRECT = { sessionDefaultChannelGroup: 'Direct', sessionSourceMedium: '(direct) / (none)' };
export const SCHOOL = { sessionDefaultChannelGroup: 'Referral', sessionSourceMedium: 'lessons.example.com / referral' };

/** Read: most visits engaged, two pages, a minute. Unread: one page and gone. */
export const reading = (sessions) => ({ sessions, engagedSessions: Math.round(sessions * 0.7), screenPageViews: sessions * 2, userEngagementDuration: sessions * 60 });
export const unread = (sessions) => ({ sessions, engagedSessions: 0, screenPageViews: sessions, userEngagementDuration: 0 });

export const device = (index, sessions, over = {}) => ({
  report_date: day(index), row_grain: 'detail', combinations: 1, provisional: 0, provider_truncated: false,
  browser: 'Chrome', browserVersion: FULL, operatingSystem: 'Windows', screenResolution: '1920x1080',
  ...DIRECT, ...reading(sessions), ...over,
});
export const landing = (index, landingPage, sessions, over = {}) => ({
  report_date: day(index), row_grain: 'detail', combinations: 1, provisional: 0, landingPage, screenResolution: '1920x1080',
  ...DIRECT, ...reading(sessions), ...over,
});
export const source = (index, landingPage, sessions, over = {}) => ({
  report_date: day(index), provisional: 0, landingPage, ...DIRECT, sessions, engagedSessions: Math.round(sessions * 0.7), ...over,
});
export const remainder = (index, sessions, over = {}) => ({
  ...device(index, sessions), row_grain: 'remainder', combinations: sessions, browser: '(remaining rows)', browserVersion: '(remaining rows)',
  operatingSystem: '(remaining rows)', screenResolution: '(remaining rows)', sessionDefaultChannelGroup: '(remaining rows)', ...over,
});

/** 200 visits a day: three devices from search and two without a source. */
export const ordinaryDevices = (days) => days.flatMap((index) => [
  device(index, 60, SEARCH),
  device(index, 50, { ...SEARCH, operatingSystem: 'Android', screenResolution: '412x915' }),
  device(index, 40, { ...SEARCH, browser: 'Safari', browserVersion: '26.1', operatingSystem: 'iOS', screenResolution: '390x844' }),
  device(index, 30),
  device(index, 20, { browser: 'Safari', browserVersion: '26.1', operatingSystem: 'Macintosh', screenResolution: '1512x982' }),
]);
export const ordinarySources = (days) => days.flatMap((index) => [
  source(index, '/', 80, SEARCH), source(index, '/guides/one', 70, SEARCH), source(index, '/', 30), source(index, '/guides/one', 20),
]);

export const everyDay = range(0, LAST);
export const report = ({ devices = [], landings = [], sources = [], posthog = [], days = everyDay } = {}) => detectBots(new Map([
  ['ga4-visitor-devices', [...ordinaryDevices(days), ...devices]],
  ['ga4-visitor-landings', landings],
  ['ga4-landing-page-acquisition', [...ordinarySources(days), ...sources]],
  ['posthog-web-daily', posthog],
]));
export const SQUARE = { operatingSystem: 'Macintosh', screenResolution: '1366x1366', browserVersion: '145.0.0.0' };
export const squareBot = (index, sessions, over = {}) => device(index, sessions, { ...SQUARE, ...unread(sessions), ...over });

/** A class that opens one page, from one kind of computer. */
export const CHROMEBOOK = { operatingSystem: 'Chrome OS', screenResolution: '1366x768', browserVersion: '144.0.7559.241' };
export const classVisit = (sessions, over = {}) => ({
  devices: [device(20, sessions, { ...CHROMEBOOK, ...SCHOOL, ...over })],
  landings: [landing(20, '/lessons/plants', sessions, { screenResolution: '1366x768', ...SCHOOL, ...over })],
  sources: [source(20, '/lessons/plants', sessions, SCHOOL)],
});

/** One visit on each of many pages, and no device data on any day. */
export const crawl = (index, pages, sections, over = {}) => range(1, pages).map((page) => source(index, `/${sections[page % sections.length]}/page-${page}`, 1, over));
export const pagesOnly = (rows, extra = []) => detectBots(new Map([['ga4-landing-page-acquisition', [...ordinarySources(everyDay), ...rows]], ...extra]));
