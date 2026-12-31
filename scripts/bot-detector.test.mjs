import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyBotCorrections, compareBotFix, directVisitReading, summarizeBotReport,
} from '../packages/contract/src/bot-detector.mts';
import { detectBots } from './bot-detector.mts';

// A made-up site. Every test adds visits to ordinary days of it, so a sign has to
// stand out among real visitors. All names and pages are invented.

const FIRST_DAY = '2026-09-01';
const LAST = 27;
const day = (index) => new Date(Date.parse(`${FIRST_DAY}T00:00:00Z`) + index * 86_400_000).toISOString().slice(0, 10);
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => from + index);

const FULL = '148.0.7778.97';
const SEARCH = { sessionDefaultChannelGroup: 'Organic Search', sessionSourceMedium: 'google / organic' };
const DIRECT = { sessionDefaultChannelGroup: 'Direct', sessionSourceMedium: '(direct) / (none)' };
const SCHOOL = { sessionDefaultChannelGroup: 'Referral', sessionSourceMedium: 'lessons.example.com / referral' };

/** Read: most visits engaged, two pages, a minute. Unread: one page and gone. */
const reading = (sessions) => ({ sessions, engagedSessions: Math.round(sessions * 0.7), screenPageViews: sessions * 2, userEngagementDuration: sessions * 60 });
const unread = (sessions) => ({ sessions, engagedSessions: 0, screenPageViews: sessions, userEngagementDuration: 0 });

const device = (index, sessions, over = {}) => ({
  report_date: day(index), row_grain: 'detail', combinations: 1, provisional: 0, provider_truncated: false,
  browser: 'Chrome', browserVersion: FULL, operatingSystem: 'Windows', screenResolution: '1920x1080',
  ...DIRECT, ...reading(sessions), ...over,
});
const landing = (index, landingPage, sessions, over = {}) => ({
  report_date: day(index), row_grain: 'detail', combinations: 1, provisional: 0, landingPage, screenResolution: '1920x1080',
  ...DIRECT, ...reading(sessions), ...over,
});
const source = (index, landingPage, sessions, over = {}) => ({
  report_date: day(index), provisional: 0, landingPage, ...DIRECT, sessions, engagedSessions: Math.round(sessions * 0.7), ...over,
});
const remainder = (index, sessions, over = {}) => ({
  ...device(index, sessions), row_grain: 'remainder', combinations: sessions, browser: '(remaining rows)', browserVersion: '(remaining rows)',
  operatingSystem: '(remaining rows)', screenResolution: '(remaining rows)', sessionDefaultChannelGroup: '(remaining rows)', ...over,
});

/** 200 visits a day: three devices from search and two without a source. */
const ordinaryDevices = (days) => days.flatMap((index) => [
  device(index, 60, SEARCH),
  device(index, 50, { ...SEARCH, operatingSystem: 'Android', screenResolution: '412x915' }),
  device(index, 40, { ...SEARCH, browser: 'Safari', browserVersion: '26.1', operatingSystem: 'iOS', screenResolution: '390x844' }),
  device(index, 30),
  device(index, 20, { browser: 'Safari', browserVersion: '26.1', operatingSystem: 'Macintosh', screenResolution: '1512x982' }),
]);
const ordinarySources = (days) => days.flatMap((index) => [
  source(index, '/', 80, SEARCH), source(index, '/guides/one', 70, SEARCH), source(index, '/', 30), source(index, '/guides/one', 20),
]);

const everyDay = range(0, LAST);
const report = ({ devices = [], landings = [], sources = [], posthog = [], days = everyDay } = {}) => detectBots(new Map([
  ['ga4-visitor-devices', [...ordinaryDevices(days), ...devices]],
  ['ga4-visitor-landings', landings],
  ['ga4-landing-page-acquisition', [...ordinarySources(days), ...sources]],
  ['posthog-web-daily', posthog],
]));
const bots = (found) => found.groups.filter((group) => group.verdict === 'bot');
const on = (found, index) => found.days.find((entry) => entry.date === day(index));
const signs = (group) => group.evidence.map((item) => item.sign);

/** Every visit of a day is in exactly one place. */
function assertAddsUp(found) {
  for (const entry of found.days) {
    assert.equal((entry.bots ?? 0) + (entry.unclear ?? 0) + (entry.people ?? 0) + entry.notChecked, entry.visits, entry.date);
    for (const part of ['bots', 'unclear', 'people', 'notChecked']) assert.ok((entry[part] ?? 0) >= 0, `${entry.date} ${part}`);
  }
}

const SQUARE = { operatingSystem: 'Macintosh', screenResolution: '1366x1366', browserVersion: '145.0.0.0' };
const squareBot = (index, sessions, over = {}) => device(index, sessions, { ...SQUARE, ...unread(sessions), ...over });

// ---------------------------------------------------------------------------
// People
// ---------------------------------------------------------------------------

test('an ordinary site has people only, and nothing to report', () => {
  const found = report();
  assert.deepEqual([found.groups, found.crowds, found.notes], [[], [], []]);
  assertAddsUp(found);
  const summary = summarizeBotReport(found, day(0), day(LAST));
  assert.equal(summary.state, 'no-bots-found');
  assert.equal(summary.people, 28 * 200);
});

const CHROMEBOOK = { operatingSystem: 'Chrome OS', screenResolution: '1366x768', browserVersion: '144.0.7559.241' };
const classVisit = (sessions, over = {}) => ({
  devices: [device(20, sessions, { ...CHROMEBOOK, ...SCHOOL, ...over })],
  landings: [landing(20, '/lessons/plants', sessions, { screenResolution: '1366x768', ...SCHOOL, ...over })],
  sources: [source(20, '/lessons/plants', sessions, SCHOOL)],
});

for (const size of [1, 10]) {
  test(`a school with ${600 * size} identical Chromebooks from one page is people`, () => {
    const found = report(classVisit(600 * size));
    assert.deepEqual(found.groups, []);
    assert.equal(on(found, 20).bots, 0);
    assert.equal(on(found, 20).unclear, 0);
    const crowd = found.crowds.find((entry) => entry.from === day(20));
    assert.equal(crowd.verdict, 'people');
    assert.match(crowd.why, /lessons\.example\.com/);
  });

  test(`${1000 * size} people who open one shared link without a known source are never bots`, () => {
    const screens = [['iOS', '390x844'], ['iOS', '430x932'], ['Android', '412x915'], ['Android', '360x800'], ['Windows', '1536x864'], ['Macintosh', '1440x900']];
    const fades = [1000, 230, 100, 50].map((visits) => visits * size);
    // A link opened in an app: a quarter engaged, a few open a second page.
    const quick = (sessions) => ({ sessions, engagedSessions: Math.round(sessions * 0.26), screenPageViews: Math.round(sessions * 1.25), userEngagementDuration: sessions * 9 });
    const found = report({
      devices: fades.flatMap((visits, step) => screens.map(([operatingSystem, screenResolution]) => device(20 + step, Math.round(visits / 6), { operatingSystem, screenResolution, ...quick(Math.round(visits / 6)) }))),
      landings: fades.flatMap((visits, step) => screens.map(([, screenResolution]) => landing(20 + step, '/recipes/soup', Math.round(visits / 6), { screenResolution, ...quick(Math.round(visits / 6)) }))),
      sources: fades.map((visits, step) => source(20 + step, '/recipes/soup', visits, { engagedSessions: Math.round(visits * 0.26) })),
    });
    assert.deepEqual(bots(found), []);
    assert.equal(on(found, 20).bots, 0);
    const crowd = found.crowds.find((entry) => entry.page === '/recipes/soup');
    assert.equal(crowd.verdict, 'people');
    assert.deepEqual(crowd.evidence.map((item) => item.sign).sort(), ['fades', 'many-devices', 'several-pages']);
  });
}

test('without device data a shared link stays unclear, and leans to people', () => {
  const found = detectBots(new Map([['ga4-landing-page-acquisition', [
    ...ordinarySources(everyDay),
    ...[1300, 300, 130, 60].map((visits, step) => source(20 + step, '/recipes/soup', visits, { engagedSessions: Math.round(visits * 0.26) })),
  ]]]));
  assert.deepEqual(found.groups, []);
  const [crowd] = found.crowds;
  assert.deepEqual([crowd.verdict, crowd.leaning], ['unclear', 'people']);
  assert.match(crowd.missing.join(' '), /device data was not collected/);
});

test('volume, one device, one page, no reading and no source together never make a bot', () => {
  // The worst innocent case: thousands of identical, current devices open one
  // link without a source, and GA4 loses all reading time.
  for (const sessions of [200, 2000, 20_000]) {
    const found = report({
      devices: [device(20, sessions, { ...CHROMEBOOK, browserVersion: FULL, ...unread(sessions) })],
      landings: [landing(20, '/lessons/plants', sessions, { screenResolution: '1366x768', ...unread(sessions) })],
      sources: [source(20, '/lessons/plants', sessions, { engagedSessions: 0 })],
    });
    assert.deepEqual(bots(found), [], `${sessions} visits`);
    assert.equal(on(found, 20).unclear, sessions);
  }
});

test('an old Chromebook version and a privacy browser stay out of the bots', () => {
  const found = report({
    devices: everyDay.flatMap((index) => [
      device(index, 20, { ...CHROMEBOOK, ...unread(20) }),
      device(index, 8, { operatingSystem: 'Linux', browserVersion: '148.0.0.0' }),
    ]),
    landings: everyDay.map((index) => landing(index, '/start', 20, { screenResolution: '1366x768', ...unread(20) })),
  });
  assert.deepEqual(bots(found), []);
});

test('one computer with an odd screen that opens the site every morning is not called a bot', () => {
  const found = report({
    devices: everyDay.map((index) => squareBot(index, 4)),
    landings: everyDay.map((index) => landing(index, '/start', 4, { ...unread(4), screenResolution: '1366x1366' })),
  });
  assert.deepEqual(found.groups.map((group) => group.verdict), ['unclear']);
  assert.match(found.groups[0].why, /one computer/);
});

test('a person who tests the site on an odd screen is not called a bot', () => {
  // Three visits a day with a phone's screen on Windows, in a private browser.
  const found = report({
    devices: everyDay.flatMap((index) => [
      device(index, 3, { screenResolution: '390x844', browserVersion: '148.0.0.0', ...unread(3), engagedSessions: 2, userEngagementDuration: 90 }),
      device(index, 20, { operatingSystem: 'iOS', screenResolution: '390x844' }),
    ]),
  });
  assert.deepEqual(found.groups.map((group) => [group.verdict, group.visits]), [['unclear', 28 * 3]]);
  assert.match(found.groups[0].why, /one computer/);
});

test('a small bot is told from one computer by its many different pages', () => {
  const site = (pages) => report({
    devices: everyDay.map((index) => squareBot(index, 10)),
    landings: everyDay.flatMap((index) => range(1, 10).map((visit) => landing(index, `/items/${(index * 10 + visit) % pages}`, 1, { screenResolution: '1366x1366', ...unread(1) }))),
  });
  assert.deepEqual(site(5).groups.map((group) => group.verdict), ['unclear']);
  assert.deepEqual(site(280).groups.map((group) => group.verdict), ['bot']);
});

test('people with a square monitor who read the site are not called bots', () => {
  const found = report({ devices: everyDay.map((index) => device(index, 10, { screenResolution: '1920x1920', operatingSystem: 'Windows' })) });
  assert.deepEqual(found.groups.map((group) => [group.verdict, group.leaning]), [['unclear', 'people']]);
});

test('phones that ask for the desktop site are people', () => {
  const found = report({
    devices: everyDay.flatMap((index) => [
      device(index, 12, { operatingSystem: 'Linux', screenResolution: '412x915' }),
      device(index, 12, { browser: 'Safari', browserVersion: '26.1', operatingSystem: 'Macintosh', screenResolution: '390x844' }),
      device(index, 12, { browser: 'Safari', browserVersion: '26.1', operatingSystem: 'Macintosh', screenResolution: '1024x1366' }),
    ]),
  });
  assert.deepEqual(found.groups, []);
});

test('visits without a single page are unclear, never bots', () => {
  const found = report({
    devices: everyDay.map((index) => device(index, 40, { ...SEARCH, browser: 'Safari', browserVersion: '26.1', operatingSystem: 'iOS', screenResolution: '414x896', screenPageViews: 4 })),
  });
  assert.deepEqual(found.groups.map((group) => [group.verdict, group.leaning, group.visits]), [['unclear', 'people', 28 * 40]]);
});

test('an old phone, a private browser and a link opened in an app stay out of the bots', () => {
  const link = (index, sessions, over) => [device(index, sessions, { ...unread(sessions), ...over })];
  const found = report({ devices: range(10, 19).flatMap((index) => [
    // A phone that gets no updates, whose owner reads one page.
    ...link(index, 12, { browser: 'Safari', browserVersion: '15.6', operatingSystem: 'iOS', screenResolution: '375x667', engagedSessions: 9, userEngagementDuration: 500 }),
    // Private browsers report their window, and some make it square.
    ...link(index, 30, { browser: 'Firefox', browserVersion: '140.0', screenResolution: '1000x1000' }),
    // One phone model, half of it on "desktop site".
    ...link(index, 30, { operatingSystem: 'Android', screenResolution: '393x873' }), ...link(index, 30, { operatingSystem: 'Linux', screenResolution: '393x873' }),
  ]) });
  assert.deepEqual(bots(found), []);
  assert.ok(!found.groups.some((group) => /375x667/.test(group.id)));
});

test('a few old computers that open their own start pages every day are not a bot', () => {
  const machines = range(1, 5);
  const found = report({
    devices: everyDay.map((index) => oldBrowser(index, 5)),
    landings: everyDay.flatMap((index) => machines.map((machine) => landing(index, `/start/${machine}`, 1, { screenResolution: '1280x1200', ...unread(1) }))),
  });
  assert.deepEqual(found.groups.map((group) => group.verdict), ['unclear']);
});

// ---------------------------------------------------------------------------
// Bots
// ---------------------------------------------------------------------------

test('a computer with a screen that no computer has, and visits nobody read, is a bot', () => {
  const found = report({ devices: [squareBot(20, 900), squareBot(20, 850, { sessionDefaultChannelGroup: 'Unassigned' })] });
  const [bot] = found.groups;
  assert.deepEqual([bot.verdict, bot.certainty, bot.visits], ['bot', 'high', 1750]);
  assert.deepEqual([on(found, 20).bots, on(found, 20).people], [1750, 200]);
  assert.match(bot.why, /No Mac has a square screen/);
  const [note] = found.notes;
  assert.deepEqual([note.kind, note.date, note.alert], ['bot-burst', day(20), true]);
  assert.match(note.text, /1,750 of 1,950 visits/);
  assertAddsUp(found);
});

test('a bot that GA4 counts as engaged is still a bot', () => {
  const engaged = (sessions) => ({ sessions, engagedSessions: sessions, screenPageViews: sessions, userEngagementDuration: sessions * 25 });
  const pages = range(1, 60).map((page) => landing(20, `/items/${page}`, 2, { screenResolution: '1366x1366', ...engaged(2) }));
  const found = report({ devices: [squareBot(20, 120, engaged(120))], landings: pages });
  const [bot] = found.groups;
  assert.equal(bot.verdict, 'bot');
  assert.ok(signs(bot).includes('counted-as-engaged') && !signs(bot).includes('nobody-read'));
});

test('one contradiction is not enough: what the visits did has to agree', () => {
  const browsing = (sessions) => ({ sessions, engagedSessions: Math.round(sessions * 0.25), screenPageViews: sessions * 2, userEngagementDuration: sessions * 40 });
  const [group] = report({ devices: [squareBot(20, 300, browsing(300))] }).groups;
  assert.deepEqual([group.verdict, group.leaning], ['unclear', 'bot']);
});

test('an iPhone with a computer screen and an old version is a bot', () => {
  for (const screenResolution of ['1920x1080', '1024x768']) {
    const found = report({
      devices: range(10, 19).flatMap((index) => [
        device(index, 30, { operatingSystem: 'iOS', screenResolution, browserVersion: '123.0.6312.52', ...unread(30), engagedSessions: 30 }),
        device(index, 10, { ...SEARCH, operatingSystem: 'iOS', screenResolution: '390x844' }),
      ]),
    });
    assert.deepEqual(bots(found).map((bot) => [bot.visits, bot.certainty]), [[300, 'medium']]);
  }
});

const SYSTEMS = ['Windows', 'iOS', 'Android', 'Macintosh', 'Linux'];
const changing = (index, over = {}) => {
  const operatingSystem = SYSTEMS[index % SYSTEMS.length];
  return device(index, 40, { operatingSystem, screenResolution: '375x812', browserVersion: `${130 + index}.0.0.0`, ...unread(40), ...over });
};

test('a bot that changes its system every day, and its browser too, is one group', () => {
  const found = report({ devices: everyDay.map((index) => changing(index)) });
  assert.equal(found.groups.length, 1);
  const [bot] = found.groups;
  assert.deepEqual([bot.verdict, bot.visits, bot.days.length], ['bot', 28 * 40, 28]);
  assert.ok(signs(bot).includes('changes-system'));
});

test('a bot that changes its system with full versions is found too, and real phones are left alone', () => {
  const found = report({ devices: [
    ...everyDay.map((index) => changing(index, { browserVersion: FULL })),
    ...everyDay.map((index) => device(index, 15, { ...SEARCH, operatingSystem: 'iOS', screenResolution: '375x812' })),
  ] });
  assert.deepEqual(bots(found).map((group) => group.visits), [28 * 40]);
});

test('an update of its browser does not make a bot a new group', () => {
  const before = report({ devices: range(0, 13).map((index) => squareBot(index, 60)) });
  const after = report({ devices: range(14, LAST).map((index) => squareBot(index, 60, { browserVersion: '147.0.0.0' })) });
  assert.deepEqual(before.groups.map((group) => group.id), after.groups.map((group) => group.id));
  const both = report({ devices: [...range(0, 13).map((index) => squareBot(index, 60)), ...range(14, LAST).map((index) => squareBot(index, 60, { browserVersion: '147.0.0.0' }))] });
  assert.deepEqual(both.groups.map((group) => [group.id, group.visits]), [[before.groups[0].id, 28 * 60]]);
});

const oldBrowser = (index, sessions, over = {}) => device(index, sessions, { screenResolution: '1280x1200', browserVersion: '131.0.6778.86', ...unread(sessions), ...over });
const onePageEach = (index, sessions, screenResolution = '1280x1200') =>
  range(1, sessions).map((page) => landing(index, `/items/${index}-${page}`, 1, { screenResolution, ...unread(1) }));

test('an ordinary screen needs every other sign: old version, no reading, no source, one visit a page', () => {
  const days = range(10, 19);
  const whole = { devices: days.map((index) => oldBrowser(index, 20)), landings: days.flatMap((index) => onePageEach(index, 20)) };
  const [bot] = bots(report(whole));
  assert.deepEqual([bot.visits, bot.certainty], [200, 'medium']);
  assert.equal(bot.fix.safety, 'check-first');

  const without = {
    'the version is a normal one': { ...whole, devices: days.map((index) => oldBrowser(index, 20, { browserVersion: FULL })) },
    'the version has just come out': { ...whole, devices: days.map((index) => oldBrowser(index, 20, { browserVersion: '149.0.7900.10' })) },
    'some stay for minutes': { ...whole, devices: days.map((index) => oldBrowser(index, 20, { engagedSessions: 3, userEngagementDuration: 200 })) },
    'half of the visits count as engaged': { ...whole, devices: days.map((index) => oldBrowser(index, 20, { engagedSessions: 10 })) },
    'other visitors have the same screen': { ...whole, devices: [...whole.devices, ...days.map((index) => device(index, 10, { screenResolution: '1280x1200' }))] },
    'most of it is still being counted': { ...whole, devices: days.map((index) => oldBrowser(index, 20, { provisional: index < 13 ? 0 : 1 })) },
    'people read': { ...whole, devices: days.map((index) => oldBrowser(index, 20, reading(20))) },
    'it went to one page': { ...whole, landings: days.map((index) => landing(index, '/start', 20, { screenResolution: '1280x1200', ...unread(20) })) },
    'part of it has a source': { ...whole, devices: [...whole.devices, ...days.map((index) => oldBrowser(index, 2, SEARCH))] },
    'it is small': { devices: whole.devices.slice(0, 4), landings: whole.landings },
    'the page report is missing': { devices: whole.devices },
  };
  for (const [name, site] of Object.entries(without)) assert.deepEqual(bots(report(site)), [], name);
});

test('visits below the list of the page report count as many pages, not as unknown', () => {
  // GA4 lists rows from two visits up and adds up 300 more visits.
  const found = report({
    devices: [oldBrowser(20, 300)],
    landings: [
      ...range(1, 5).map((page) => landing(20, `/guides/${page}`, 2)),
      { ...landing(20, '(remaining rows)', 600), row_grain: 'remainder', screenResolution: '(remaining rows)' },
    ],
  });
  assert.ok(!bots(found).length, 'at two visits a row the pages can be half as many as the visits');
  const singles = report({
    devices: [oldBrowser(20, 300)],
    landings: [
      ...range(1, 5).map((page) => landing(20, `/guides/${page}`, 1)),
      { ...landing(20, '(remaining rows)', 600), row_grain: 'remainder', screenResolution: '(remaining rows)' },
    ],
  });
  assert.equal(bots(singles).length, 1);
});

test('where many real visitors hide their version, hiding it means nothing', () => {
  const shortVisitors = everyDay.map((index) => device(index, 30, { ...SEARCH, browserVersion: '148.0.0.0' }));
  const suspects = range(10, 19).map((index) => oldBrowser(index, 20, { browserVersion: '148.0.0.0' }));
  const landings = range(10, 19).flatMap((index) => onePageEach(index, 20));
  assert.equal(bots(report({ devices: suspects, landings })).length, 1);
  assert.deepEqual(bots(report({ devices: [...suspects, ...shortVisitors], landings })), []);
});

// ---------------------------------------------------------------------------
// Page crawls
// ---------------------------------------------------------------------------

const crawl = (index, pages, sections, over = {}) => range(1, pages).map((page) => source(index, `/${sections[page % sections.length]}/page-${page}`, 1, over));
const pagesOnly = (rows, extra = []) => detectBots(new Map([['ga4-landing-page-acquisition', [...ordinarySources(everyDay), ...rows]], ...extra]));

test('without device data one visit on each of many unrelated pages is a bot, with low certainty', () => {
  const found = pagesOnly(crawl(20, 900, ['es', 'de', 'recipes', 'foods'], { engagedSessions: 1 }));
  const [bot] = found.groups;
  assert.deepEqual([bot.kind, bot.verdict, bot.certainty, bot.visits], ['page-crawl', 'bot', 'low', 900]);
  assert.deepEqual([on(found, 20).bots, on(found, 20).people, on(found, 20).notChecked], [900, null, 200]);
  assert.deepEqual([on(found, 19).bots, on(found, 19).people, on(found, 19).notChecked], [null, null, 200]);
  assert.equal(bot.fix.safety, 'none');
  assertAddsUp(found);
});

test('many new pages in one or two parts of the site stay unclear', () => {
  const few = [
    [['ko'], /in one part/], [['ko', 'fr'], /in two parts/],
    [[...Array(8).fill('ko'), 'fr', 'de'], /in one part/], [[...Array(20).fill('ko'), ...Array(20).fill('fr'), 'de'], /in two parts/],
  ];
  for (const [parts, where] of few) {
    const [group] = pagesOnly(crawl(20, 600, parts)).groups;
    assert.deepEqual([group.verdict, group.leaning], ['unclear', 'bot'], parts.join());
    assert.match(group.why, where);
  }
});

test('a large site with many rarely visited pages every day needs a much larger rise', () => {
  const rare = (index, pages) => range(1, pages).map((page) => source(index, `/${['es', 'de', 'recipes'][page % 3]}/page-${index}-${page}`, 1));
  const usual = everyDay.filter((index) => index !== 20).flatMap((index) => rare(index, 400));
  assert.deepEqual(pagesOnly([...usual, ...rare(20, 900)]).groups, []);
  assert.equal(pagesOnly([...usual, ...rare(20, 1300)]).groups.length, 1);
});

test('a day on which GA4 lost its sources is not a crawl', () => {
  // The same 600 pages get visits from search every day. On one day GA4 has no
  // source for them.
  const usual = everyDay.filter((index) => index !== 20).flatMap((index) => crawl(index, 600, ['es', 'de', 'recipes', 'foods'], SEARCH));
  assert.deepEqual(pagesOnly([...usual, ...crawl(20, 600, ['es', 'de', 'recipes', 'foods'])]).groups, []);
});

test('a busy day opens more of the rarely visited pages, and that is not a crawl', () => {
  // A usual day has 80 of 3,000 rare pages and 10 of 40 familiar ones. The busy
  // day has four times as many of both.
  const rare = (index, pages) => range(1, pages).map((page) => source(index, `/${['es', 'de', 'recipes'][page % 3]}/page-${(index * 97 + page * 7) % 3000}`, 1));
  const familiar = (index, pages) => range(1, pages).map((page) => source(index, `/guides/${(index * 11 + page) % 40}`, 2));
  const usual = everyDay.filter((index) => index !== 20).flatMap((index) => [...rare(index, 80), ...familiar(index, 10)]);
  assert.deepEqual(pagesOnly([...usual, ...rare(20, 330), ...familiar(20, 40)]).groups, []);
  assert.equal(pagesOnly([...usual, ...rare(20, 330), ...familiar(20, 10)]).groups.length, 1, 'the rare pages alone are a crawl');
});

test('a page crawl of the size of a device group gives that group its pages, as a conclusion', () => {
  const site = (visits) => report({ devices: [squareBot(20, visits)], sources: crawl(20, 900, ['es', 'de', 'recipes', 'foods']) });
  const fits = site(900);
  assert.equal(fits.groups.length, 1);
  assert.equal(fits.groups[0].pages.basis, 'concluded');
  assert.match(fits.groups[0].pages.text, /two reports/);
  assert.equal(on(fits, 20).bots, 900);

  const tooSmall = site(200).groups.find((group) => group.kind === 'device');
  assert.equal(tooSmall.pages.basis, 'unknown');
  assert.deepEqual(tooSmall.pages.sections, []);
});

test('an unread group on an ordinary computer becomes a bot only with a crawl of its size', () => {
  const plain = [device(20, 900, unread(900))];
  assert.deepEqual(bots(report({ devices: plain })), []);
  const found = report({ devices: plain, sources: crawl(20, 900, ['ko']) });
  assert.deepEqual(bots(found).map((group) => [group.kind, group.certainty]), [['device', 'medium']]);
  assert.ok(signs(bots(found)[0]).includes('fits-page-crawl'));
});

test('a crawl without one device behind it is counted once, and never beyond the day', () => {
  const found = report({ devices: [remainder(20, 700)], sources: crawl(20, 900, ['es', 'de', 'recipes', 'foods']) });
  assert.deepEqual([on(found, 20).visits, on(found, 20).bots, on(found, 20).notChecked], [900, 900, 0]);
  assertAddsUp(found);
});

// ---------------------------------------------------------------------------
// PostHog
// ---------------------------------------------------------------------------

test('PostHog can support a verdict, and its absence or silence changes nothing', () => {
  const rows = crawl(20, 900, ['es', 'de', 'recipes', 'foods']);
  const posthog = (visitsOn) => [['posthog-web-daily', everyDay.map((index) => ({ report_date: day(LAST), date: day(index), sessions: 1, estimated_sessions: visitsOn(index) }))]];
  const [absent] = pagesOnly(rows).groups;
  const [unseen] = pagesOnly(rows, posthog(() => 180)).groups;
  const [seen] = pagesOnly(rows, posthog((index) => (index === 20 ? 990 : 180))).groups;
  assert.deepEqual([absent, unseen, seen].map((group) => group.verdict), ['bot', 'bot', 'bot']);
  assert.deepEqual([absent, unseen, seen].map((group) => group.certainty), ['low', 'medium', 'low']);
  assert.deepEqual([absent, unseen, seen].map((group) => signs(group).includes('posthog-did-not-see-it')), [false, true, false]);
  // A difference as small as PostHog's daily noise says nothing.
  const busySite = everyDay.map((index) => source(index, '/', 10_000, SEARCH));
  const [small] = pagesOnly([...busySite, ...rows], posthog(() => 9_000)).groups;
  assert.ok(!signs(small).includes('posthog-did-not-see-it'));
  // It never makes one: people without PostHog stay people.
  const crowd = report({ ...classVisit(600), posthog: posthog(() => 180)[0][1] });
  assert.deepEqual(crowd.groups, []);
});

// ---------------------------------------------------------------------------
// What is not known
// ---------------------------------------------------------------------------

test('without Google Analytics nothing is claimed', () => {
  const found = detectBots(new Map());
  assert.equal(found.state, 'not-collected');
  const summary = summarizeBotReport(found, day(0), day(LAST));
  assert.deepEqual([summary.state, summary.bots, summary.people, summary.share], ['no-data', null, null, null]);
});

test('a handful of visits gives no share and no bot, even with an impossible device', () => {
  const found = detectBots(new Map([['ga4-visitor-devices', [device(0, 9), squareBot(1, 12)]]]));
  assert.equal(found.state, 'not-enough-data');
  assert.deepEqual(bots(found), []);
  assert.equal(on(found, 1).unclear, 12);
  const summary = summarizeBotReport(found, day(0), day(1));
  assert.deepEqual([summary.state, summary.share], ['not-enough-data', null]);
});

test('visits GA4 does not describe are their own number, and make the share a minimum', () => {
  const found = report({ devices: [
    squareBot(20, 300), remainder(20, 500),
    device(20, 40, { screenResolution: '(not set)' }), device(20, 60, { browser: '(other)' }),
  ] });
  assert.deepEqual([on(found, 20).notChecked, on(found, 20).people, on(found, 20).bots], [600, 200, 300]);
  const { share, notChecked } = summarizeBotReport(found, day(20), day(20));
  assert.deepEqual([share.bots, share.visits, notChecked], [300, 1100, 600]);
  assert.match(found.missing.join(' '), /600 visits/);
});

test('a share never mixes a day without device data into the device days', () => {
  const found = detectBots(new Map([
    ['ga4-visitor-devices', [...ordinaryDevices([21, 22]), squareBot(21, 100)]],
    ['ga4-landing-page-acquisition', [...ordinarySources(range(0, 22)), ...crawl(10, 900, ['es', 'de', 'recipes', 'foods'])]],
  ]));
  const { share, pageOnlyDates, people } = summarizeBotReport(found, day(0), day(22));
  assert.deepEqual([share.bots, share.visits, share.days, share.basis], [100, 500, 2, 'devices']);
  assert.equal(pageOnlyDates.length, 21);
  assert.equal(people, 400);
  assert.equal(summarizeBotReport(found, day(10), day(10)).share.basis, 'pages');
});

test('a day that GA4 cut is in the counts and not in the share', () => {
  const cut = { provider_truncated: true };
  const found = report({ devices: [squareBot(20, 300, cut), squareBot(21, 100)] });
  const summary = summarizeBotReport(found, day(20), day(21));
  assert.deepEqual([summary.bots, summary.share.bots, summary.share.visits], [400, 100, 300]);
  assert.equal(summarizeBotReport(found, day(20), day(20)).share, null);
});

test('a day that GA4 is still counting is marked, and cannot say that a source is missing', () => {
  const late = { provisional: 1 };
  const found = report({ devices: [squareBot(LAST + 1, 300, late)], days: everyDay });
  assert.equal(on(found, LAST + 1).provisional, true);
  assert.deepEqual(found.groups[0].provisionalDates, [day(LAST + 1)]);
  assert.deepEqual(summarizeBotReport(found, day(0), day(LAST + 1)).provisionalDates, [day(LAST + 1)]);

  // GA4 fills in sources for two days. An ordinary device waits for that.
  const site = (over) => report({ devices: [oldBrowser(20, 300, over)], landings: onePageEach(20, 300) });
  assert.deepEqual(bots(site(late)), []);
  assert.equal(bots(site({})).length, 1);
});

test('blank fields and pages are read without a guess', () => {
  const found = report({
    devices: [device(20, 50, { engagedSessions: '', screenPageViews: null, userEngagementDuration: '', browserVersion: '' }), device(20, null)],
    landings: [landing(20, null, 5), landing(20, '', 5)],
    sources: [source(20, null, 50, { sessionSourceMedium: null, engagedSessions: null })],
  });
  assert.deepEqual(found.groups, []);
  assertAddsUp(found);
});

// ---------------------------------------------------------------------------
// Crowds beside bots
// ---------------------------------------------------------------------------

test('the usual visitors of a day do not vouch for a rise that nobody can explain', () => {
  const [crowd] = report({ devices: [device(20, 900, unread(900))], sources: [source(20, '/guides/one', 900, { engagedSessions: 0 })] }).crowds;
  assert.equal(crowd.verdict, 'unclear');
  assert.equal(crowd.leaning, null);

  // On a large site most visits of the day still come from search and are read.
  const search = everyDay.map((index) => source(index, '/', 600, { ...SEARCH, engagedSessions: 540 }));
  const large = report({ sources: [...search, ...range(1, 10).map((page) => source(20, `/guides/${page}`, 41, { engagedSessions: 0 }))] });
  assert.deepEqual(large.crowds.map((entry) => entry.kind), ['busy-days']);
  assert.deepEqual(large.crowds.map((entry) => entry.verdict), ['unclear']);
});

test('a rise from one known site that nobody reads is unclear', () => {
  const found = report({ sources: [source(20, '/lessons/plants', 900, { ...SCHOOL, engagedSessions: 20 })] });
  assert.deepEqual(found.crowds.map((entry) => [entry.verdict, entry.leaning]), [['unclear', 'people']]);
});

test('a script that is engaged and fades is not called people', () => {
  const found = report({ sources: [900, 200, 80].map((visits, step) => source(20 + step, '/recipes/soup', visits, { engagedSessions: visits })) });
  assert.ok(found.crowds.length > 0);
  assert.ok(found.crowds.every((crowd) => crowd.verdict === 'unclear'));
});

test('a day that a bot filled does not count as one of the busy days of people around it', () => {
  // Classes of ten schools, each on its own page, so no single one explains the days.
  const classes = range(18, 22).flatMap((index) => range(1, 10).map((school) => source(index, `/lessons/${school}`, 40, { ...SCHOOL, sessionSourceMedium: `school${school}.example.com / referral` })));
  const found = pagesOnly([...classes, ...crawl(20, 600, ['es', 'de', 'recipes', 'foods'])]);
  assert.deepEqual(bots(found).map((group) => group.firstSeen), [day(20)]);
  assert.deepEqual(found.crowds.map((crowd) => [crowd.kind, crowd.from, crowd.to, crowd.verdict]),
    [['busy-days', day(18), day(19), 'people'], ['busy-days', day(21), day(22), 'people']]);
});

test('a rise that a bot made is not a crowd', () => {
  const found = report({ devices: [squareBot(20, 900)], sources: [source(20, '/guides/one', 900, { engagedSessions: 0 })] });
  assert.deepEqual(found.crowds, []);
});

// ---------------------------------------------------------------------------
// Fixing a bot, and afterwards
// ---------------------------------------------------------------------------

test('a rule names the device, never a version, and counts the people it would hit', () => {
  const { fix } = report({ devices: [squareBot(20, 300)] }).groups[0];
  assert.equal(fix.safety, 'safe');
  assert.deepEqual(fix.conditions, { browsers: ['Chrome'], operatingSystems: ['Macintosh'], screens: ['1366x1366'] });
  assert.doesNotMatch(JSON.stringify(fix), /145/);

  // Real visitors with the same device make the rule unsafe.
  const shared = report({ devices: [squareBot(20, 300), device(21, 30, { ...SQUARE, ...SEARCH, browserVersion: FULL })] }).groups[0];
  assert.deepEqual([shared.verdict, shared.fix.safety, shared.fix.othersMatched, shared.fix.conditions], ['bot', 'none', 30, null]);
});

test('a rule for a phone-size screen covers only the systems that cannot be a phone', () => {
  const { fix, visits } = report({ devices: everyDay.map((index) => changing(index)) }).groups[0];
  assert.deepEqual(fix.conditions.operatingSystems, ['Windows']);
  assert.ok(fix.catches < visits / 2);

  const phonesOnly = everyDay.map((index) => changing(index, { operatingSystem: ['iOS', 'Android', 'Macintosh', 'Linux'][index % 4] }));
  const [bot] = report({ devices: phonesOnly }).groups;
  assert.deepEqual([bot.verdict, bot.fix.safety], ['bot', 'none']);
});

test('a bot that stops after a fix is gone, and not before enough days are counted', () => {
  const until = (last, over) => report({ devices: [
    ...range(0, last).map((index) => squareBot(index, 60)), ...(over ?? []),
  ] });
  const id = 'device:chrome:1366x1366';
  const gone = until(20);
  assert.equal(gone.groups[0].status.state, 'gone');
  const fixed = compareBotFix(gone, id, day(20));
  assert.equal(fixed.state, 'gone');
  // The day of the fix is on neither side.
  assert.deepEqual([fixed.before.to, fixed.before.visits, fixed.after.from, fixed.after.visits], [day(19), 20 * 60, day(21), 0]);

  assert.equal(until(25).groups[0].status.state, 'quiet');
  assert.equal(compareBotFix(until(25), id, day(25)).state, 'too-early');
  assert.equal(compareBotFix(until(LAST), id, day(20)).state, 'still-here');
  assert.equal(compareBotFix(gone, id, day(0)).state, 'unknown');
  assert.equal(compareBotFix(gone, 'device:chrome:1x1', day(20)).state, 'unknown');
});

test('days still being counted cannot prove that a bot is gone', () => {
  const settled = range(0, 22);
  const found = detectBots(new Map([['ga4-visitor-devices', [
    ...ordinaryDevices(settled), ...range(0, 20).map((index) => squareBot(index, 60)),
    ...ordinaryDevices([23, 24, 25]).map((row) => ({ ...row, provisional: 1 })),
  ]]]));
  const result = compareBotFix(found, 'device:chrome:1366x1366', day(20));
  assert.equal(result.state, 'too-early');
  assert.deepEqual(result.provisionalDates, [day(23), day(24), day(25)]);
});

test('a small bot that could hide below the list is not called gone', () => {
  const found = report({ devices: [
    ...range(0, 15).map((index) => squareBot(index, 4)),
    ...everyDay.flatMap((index) => [remainder(index, 300), device(index, 3, { screenResolution: '1600x900' })]),
  ] });
  assert.equal(found.groups[0].status.state, 'unknown');
});

test('a bot with a rhythm is not gone during its usual pause', () => {
  const weekly = [0, 7, 14, 21].map((index) => squareBot(index, 60));
  assert.equal(report({ devices: weekly }).groups[0].status.state, 'active');
});

// ---------------------------------------------------------------------------
// A person's word
// ---------------------------------------------------------------------------

test('a correction moves every number, and leaving it out is the undo', () => {
  const found = report({ devices: [squareBot(20, 300), squareBot(20, 10, SEARCH)] });
  const before = structuredClone(found);
  const [group] = found.groups;
  assert.deepEqual([on(found, 20).bots, on(found, 20).unclear], [300, 10]);

  const people = applyBotCorrections(found, [{ id: group.id, verdict: 'people' }]);
  assert.deepEqual([on(people, 20).bots, on(people, 20).unclear, on(people, 20).people], [0, 0, 510]);
  assert.equal(summarizeBotReport(people, day(0), day(LAST)).state, 'no-bots-found');
  assert.deepEqual(people.groups[0].corrected, { from: 'bot' });
  assert.deepEqual(people.notes.filter((note) => note.kind === 'bot-burst'), []);
  assertAddsUp(people);

  // "This is a bot" is said of the whole group, also when Notice agrees.
  const bot = applyBotCorrections(found, [{ id: group.id, verdict: 'bot' }]);
  assert.deepEqual([on(bot, 20).bots, on(bot, 20).unclear, on(bot, 20).people], [310, 0, 200]);
  assert.deepEqual(found, before);
  assert.equal(applyBotCorrections(found, []), found);
});

test('a person can call an unclear group or a crowd a bot', () => {
  const found = report({ ...classVisit(600), devices: [...classVisit(600).devices, device(5, 900, unread(900))] });
  const unclear = found.groups.find((group) => group.verdict === 'unclear');
  const crowd = found.crowds.find((entry) => entry.from === day(20));
  const corrected = applyBotCorrections(found, [{ id: unclear.id, verdict: 'bot' }, { id: crowd.id, verdict: 'bot' }]);
  assert.deepEqual([on(corrected, 5).bots, on(corrected, 5).unclear], [on(found, 5).unclear, 0]);
  assert.deepEqual([on(corrected, 20).bots, on(corrected, 20).people], [600, 200]);
  assertAddsUp(corrected);
});

test('the fix follows the correction', () => {
  const unclearFix = (devices) => {
    const found = report({ devices });
    const [group] = found.groups;
    const corrected = (verdict) => applyBotCorrections(found, [{ id: group.id, verdict }]).groups[0].fix;
    return { verdict: group.verdict, before: group.fix, bot: corrected('bot'), people: corrected('people') };
  };
  // Nobody can tell yet, so there is no rule. Once a person can, it names the device.
  const odd = unclearFix(everyDay.map((index) => squareBot(index, 1)));
  assert.deepEqual([odd.verdict, odd.before.safety, odd.bot.safety, odd.people.safety], ['unclear', 'none', 'safe', 'none']);
  assert.deepEqual(odd.bot.conditions.screens, ['1366x1366']);
  // A person's word about the group does not make its device rare.
  const common = unclearFix([device(5, 900, unread(900))]);
  assert.deepEqual([common.verdict, common.bot.safety, common.bot.conditions], ['unclear', 'none', null]);
  assert.ok(common.bot.othersMatched > 0);
  // A confirmed bot keeps its rule, and people get none.
  const known = unclearFix([squareBot(20, 300)]);
  assert.deepEqual([known.verdict, known.bot, known.people.conditions], ['bot', known.before, null]);
});

test('long page addresses keep the id of a crowd short and different', () => {
  const long = (end) => `/${'a'.repeat(400)}/${end}`;
  const found = report({ sources: [source(20, long('x'), 900), source(20, long('y'), 900)] });
  const ids = found.crowds.map((crowd) => crowd.id);
  assert.ok(ids.length >= 2 && new Set(ids).size === ids.length);
  assert.ok(ids.every((id) => id.length <= 200));
});

test('Direct visits are read with the same verdicts, also after a correction', () => {
  const found = report({ devices: [squareBot(20, 300), squareBot(20, 100, { sessionDefaultChannelGroup: 'Unassigned' })] });
  const reading = directVisitReading(found);
  assert.deepEqual([reading.visits, reading.bots, reading.botGroups], [28 * 50 + 300, 300, 1]);
  assert.ok(reading.engagedShareWithoutBots > reading.engagedShare);
  const corrected = directVisitReading(applyBotCorrections(found, [{ id: found.groups[0].id, verdict: 'people' }]));
  assert.deepEqual([corrected.bots, corrected.engagedShareWithoutBots], [0, corrected.engagedShare]);
  assert.equal(directVisitReading(detectBots(new Map())), null);
});
