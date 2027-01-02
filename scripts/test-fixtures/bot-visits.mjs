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

/** One visit on each of `sessions` pages, as the page report lists a screen. */
export const onePageEach = (index, sessions, screenResolution, over = {}) =>
  range(1, sessions).map((page) => landing(index, `/items/${index}-${page}`, 1, { screenResolution, ...unread(1), ...over }));
/** The page report of such visits, for every odd screen among these devices. */
export const walkedPages = (devices) => {
  const visits = new Map();
  for (const row of devices.filter((one) => one.screenResolution !== '1920x1080' && one.sessionDefaultChannelGroup === 'Direct')) {
    const key = `${(Date.parse(row.report_date) - Date.parse(FIRST_DAY)) / 86_400_000}|${row.screenResolution}`;
    visits.set(key, (visits.get(key) ?? 0) + row.sessions);
  }
  return [...visits].flatMap(([key, sessions]) => onePageEach(Number(key.split('|')[0]), sessions, key.split('|')[1]));
};
/** A square screen that opens every page once, on each of these days. Nothing
 * that the people of this site do looks like it. Notice calls it a bot once it
 * makes more visits on a day than the 150 from known sources. */
export const walker = (days, sessions, over = {}) => ({
  devices: days.map((index) => squareBot(index, sessions, over)),
  landings: days.flatMap((index) => onePageEach(index, sessions, over.screenResolution ?? SQUARE.screenResolution)),
});
/** Sites or groups put together. */
export const together = (...parts) => ({
  devices: parts.flatMap((part) => part.devices ?? []), landings: parts.flatMap((part) => part.landings ?? []), sources: parts.flatMap((part) => part.sources ?? []),
});

const MANY = ['Windows', 'iOS', 'Android', 'Macintosh', 'Linux'];
/** One phone-size screen that names every system each day, and switches between
 * old, shortened versions: 200 visits a day. */
export const changing = (index, over = {}) => MANY.map((operatingSystem, step) => device(index, 40, {
  operatingSystem, screenResolution: '375x812', browserVersion: `${118 + ((index + step) % 6)}.0.0.0`, ...unread(40), ...over,
}));
/** Devices whose every visit without a source opens another page. */
export const eachItsPage = (devices) => ({ devices, landings: walkedPages(devices) });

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

/** Visits to one page on so many kinds of device that none of them stands out, in
 * both reports. `stay` of them were engaged. */
export const busyPage = (index, page, sessions, stay = 0, over = {}, width = 1200) => {
  const kinds = Math.ceil(sessions / 50);
  const share = (total, kind) => Math.floor((total * (kind + 1)) / kinds) - Math.floor((total * kind) / kinds);
  return {
    devices: range(0, kinds - 1).map((kind) => device(index, share(sessions, kind), {
      screenResolution: `${width + kind * 8}x900`, screenPageViews: share(sessions, kind), engagedSessions: share(stay, kind), userEngagementDuration: share(stay, kind) * 30, ...over,
    })),
    sources: [source(index, page, sessions, { engagedSessions: stay, ...over })],
  };
};

export const FROM_AD = { sessionDefaultChannelGroup: 'Paid Social', sessionSourceMedium: 'network.example.org / paid' };
const IN_APP = { browser: 'Safari (in-app)', browserVersion: '(not set)', operatingSystem: 'iOS' };
/** An ad that people open inside an app, on eight phones and five pages. */
export const campaign = (index, visits, stay = 0, from = FROM_AD) => ({
  devices: range(1, 8).map((phone) => device(index, visits / 8, { ...IN_APP, screenResolution: `${380 + phone * 10}x844`, screenPageViews: visits / 8, engagedSessions: stay / 8, userEngagementDuration: stay * 4, ...from })),
  sources: range(1, 5).map((page) => source(index, `/offer/${page}`, visits / 5, { engagedSessions: stay / 5, ...from })),
});

/** How many visits of each day a corrected row counts as a bot, or as people. What nobody
 * decided in a busy time counts as people unless the whole time is a bot. */
export const countedAs = (row, verdict) => new Map(row.days.map(({ date, visits, extra, unclear = 0, notChecked = 0, people = 0, bots = 0 }) => {
  const rest = extra !== undefined && row.verdict !== 'bot' ? 'people' : row.verdict;
  return [date, (verdict === 'bot' ? bots : people) + (rest === verdict ? (visits ?? extra) - unclear - notChecked - people - bots : 0)];
}));

/** Numbers that look random and are the same in every run. */
export function numbers(seed) {
  let state = seed * 2_654_435_761;
  const next = () => {
    state = (state + 0x6D2B79F5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
  const between = (from, to) => from + Math.floor(next() * (to - from + 1));
  return { next, between, pick: (list) => list[between(0, list.length - 1)], chance: (part) => next() < part };
}
