import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planBotAlerts } from '../packages/contract/src/bot-alert.mts';
import { botAnswerKey, botCode, botCorrections, botDecisionId, botDecisionKey, botMarkNote, readBotSeries, writeBotSeries } from '../packages/contract/src/bot-corrections.mts';
import {
  applyBotCorrections, botAnswer, compareBotFix, directVisitReading, directVisitWords, summarizeBotReport,
} from '../packages/contract/src/bot-detector.mts';
import { botReportFor, detectBots } from './bot-detector.mts';
import {
  CHROMEBOOK, FROM_AD, FULL, LAST, SCHOOL, SEARCH, SQUARE, busyPage, campaign, changing, classVisit, crawl, day, device, eachItsPage, everyDay, landing, onePageEach, ordinaryDevices, ordinarySources,
  pagesOnly, range, reading, remainder, report, source, squareBot, together, unread, walker,
} from './test-fixtures/bot-visits.mjs';

/** What the server keeps with an answer, as it is read back: how the group looks in
 * this report. */
const botMark = (found, id, verdict) => {
  const { mark } = botAnswer(found, found, id, verdict);
  return mark ? botCorrections([{ kind: 'finding', key: botDecisionKey(id), status: 'marked', note: botMarkNote(mark) }])[0].mark : null;
};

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

const SECOND = { operatingSystem: 'Windows', screenResolution: '1600x1600' };
/** Pupils on computers whose browser is months behind, and nobody stays. */
const unreadClass = (index) => device(index, 400, { ...CHROMEBOOK, ...unread(400), browserVersion: '119.0.6045.212' });

/** An ordinary computer whose browser is months behind. */
const oldBrowser = (index, sessions, over = {}) => device(index, sessions, { screenResolution: '1280x1200', browserVersion: '131.0.6778.86', ...unread(sessions), ...over });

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
  assert.deepEqual(found.groups.map((group) => [group.verdict, group.leaning]), [['unclear', null]]);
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
});

test('a device is called a bot only after a day with more of its visits than from all known visitors', () => {
  // 150 visits a day come from known sources.
  const judged = (site) => report(site).groups.map((group) => [group.verdict, group.leaning, signs(group).includes('outnumbers-known-visitors')]);
  assert.deepEqual(judged(walker([20], 150)), [['unclear', 'bot', false]]);
  assert.deepEqual(judged(walker([20], 151)), [['bot', null, true]]);
  // Many smaller days together do not make one.
  assert.deepEqual(judged(walker(range(8, LAST), 140)), [['unclear', 'bot', false]]);
  // The largest day decides, whatever came before or after it.
  assert.deepEqual(judged(together(walker(range(8, 11), 30), walker([12], 200), walker(range(13, LAST), 30))), [['bot', null, true]]);
  // A day that GA4 cut, or on which hardly anybody came from a known source,
  // does not say how many there are.
  assert.deepEqual(judged(walker([20], 300, { provider_truncated: true })), [['unclear', 'bot', false]]);
  assert.deepEqual(judged({ ...walker([LAST + 1], 300), sources: [] }), [['unclear', 'bot', false]]);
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
  assert.ok(!found.groups.some((group) => signs(group).includes('square-screen')));
});

test('a few old computers that open their own start pages every day are not a bot', () => {
  const machines = range(1, 5);
  const found = report({
    devices: everyDay.map((index) => oldBrowser(index, 5)),
    landings: everyDay.flatMap((index) => machines.map((machine) => landing(index, `/start/${machine}`, 1, { screenResolution: '1280x1200', ...unread(1) }))),
  });
  assert.deepEqual(found.groups.map((group) => group.verdict), ['unclear']);
});

test('iPads and iPhones that report a wide or turned screen are people', () => {
  // Real iPads report 1080 x 678 in a window, and an old one gets no updates.
  const found = report({ devices: range(10, 19).flatMap((index) => ['1920x1080', '1024x768', '1080x678'].map((screenResolution) =>
    device(index, 30, { operatingSystem: 'iOS', screenResolution, browserVersion: '123.0.6312.52', ...unread(30), engagedSessions: 30, userEngagementDuration: 500 }))) });
  assert.deepEqual(bots(found), []);
  assert.equal(summarizeBotReport(found, day(0), day(LAST)).bots, 0);
});

test('weak signs together, on any number of visits, never make a bot', () => {
  // Old browser, one page each, no source, nobody read, every page another one.
  for (const sessions of [200, 2000]) {
    const found = report({ devices: [oldBrowser(20, sessions)], landings: onePageEach(20, sessions, '1280x1200') });
    assert.deepEqual(found.groups.map((group) => [group.verdict, group.leaning, group.visits]), [['unclear', 'bot', sessions]]);
  }
});

test('where the visitors look things up, a square screen that does so too is not called a bot', () => {
  const lookUps = everyDay.flatMap((index) => range(1, 600).map((page) => source(index, `/numbers/${index}-${page}`, 1, SEARCH)));
  const suspect = walker([20], 900);
  assert.equal(report(suspect).groups[0].verdict, 'bot');
  assert.deepEqual(report({ ...suspect, sources: lookUps }).groups.map((group) => group.verdict), ['unclear']);
});

test('readers in one part of a group keep all of it out of the bots', () => {
  const quiet = walker(range(10, 13), 160);
  assert.equal(report(quiet).groups[0].verdict, 'bot');
  // Another version on one day, with every visit engaged. Over the whole group
  // that is less than one visit in ten.
  const [group] = report(together(quiet, { devices: [squareBot(20, 50, { browserVersion: '146.0.0.0', engagedSessions: 50, userEngagementDuration: 1100 })], landings: onePageEach(20, 50, '1366x1366') })).groups;
  assert.deepEqual([group.verdict, group.leaning, group.visits], ['unclear', null, 690]);
});

test('a group stays in the report when a few of its visits read', () => {
  const readers = device(20, 21, { screenResolution: '1280x1200', browserVersion: '131.0.6778.86', sessions: 21, engagedSessions: 11, screenPageViews: 28, userEngagementDuration: 33 });
  // Eleven of them stayed, or eight, and they opened more pages than visits.
  for (const engagedSessions of [11, 8]) {
    const [group] = report({ devices: [...range(1, 15).map((index) => oldBrowser(index, 50)), { ...readers, engagedSessions }] }).groups;
    assert.deepEqual([group.verdict, group.leaning, group.visits], ['unclear', null, 771]);
  }
});

test('pupils and a bot with the same browser and screen do not become one group', () => {
  const pupils = device(20, 400, { ...CHROMEBOOK, ...unread(400), browserVersion: '119.0.6045.212' });
  const bot = device(20, 1000, { screenResolution: '1366x768', browserVersion: '131.0.0.0', ...unread(1000) });
  const found = report({ devices: [pupils, bot] });
  assert.deepEqual(found.groups.map((group) => group.visits).sort(), [1000, 400]);
  const corrected = applyBotCorrections(found, [{ id: found.groups.find((group) => group.visits === 400).id, verdict: 'people' }]);
  assert.deepEqual([on(corrected, 20).people, on(corrected, 20).unclear], [600, 1000]);
});

// ---------------------------------------------------------------------------
// Bots
// ---------------------------------------------------------------------------

test('a rare screen that opens every page once, unlike the visitors of the site, is a bot', () => {
  const found = report(together(
    { devices: [squareBot(20, 900), squareBot(20, 850, { sessionDefaultChannelGroup: 'Unassigned' })], landings: onePageEach(20, 1750, '1366x1366') },
  ));
  const [bot] = found.groups;
  assert.deepEqual([bot.verdict, bot.certainty, bot.visits], ['bot', 'high', 1750]);
  assert.deepEqual([on(found, 20).bots, on(found, 20).people], [1750, 200]);
  const [note] = found.notes;
  assert.deepEqual([note.kind, note.date, note.alert], ['bot-burst', day(20), true]);
  assert.match(note.text, /1,750 of 1,950 visits/);
  assertAddsUp(found);

  // Each part is needed.
  const devices = [squareBot(20, 1750)];
  const landings = onePageEach(20, 1750, '1366x1366');
  const without = {
    'the page report does not have its visits': { devices },
    'a current version': { devices: [squareBot(20, 1750, { browserVersion: FULL })], landings },
    'known visitors have the screen': { devices: [...devices, device(5, 20, { ...SQUARE, ...SEARCH, browserVersion: FULL })], landings },
    'it kept to a few pages': { devices, landings: range(1, 30).map((page) => landing(20, `/items/${page}`, 58, { screenResolution: '1366x1366', ...unread(58) })) },
    'some stayed for minutes': { devices: [squareBot(20, 1750, { engagedSessions: 100, userEngagementDuration: 30_000 })], landings },
    'a part was engaged': { devices: [squareBot(20, 1750, { engagedSessions: 500 })], landings },
    'as many others have the screen': { devices: [...devices, squareBot(20, 1750, { operatingSystem: 'Windows', ...unread(1750), screenPageViews: 5000 })], landings },
    'its visits were engaged': { devices: [squareBot(20, 1750, { engagedSessions: 1000, userEngagementDuration: 30_000 })], landings },
    'it opened more pages': { devices: [squareBot(20, 1750, { screenPageViews: 2400 })], landings },
    'GA4 did not say how long it stayed': { devices: [squareBot(20, 1750, { engagedSessions: null, userEngagementDuration: null })], landings },
  };
  for (const [name, site] of Object.entries(without)) assert.deepEqual(new Set(report(site).groups.map((group) => group.verdict)), new Set(['unclear']), name);
});

test('a verdict that rests on reading is not "high" while GA4 still counts the days', () => {
  const found = report(walker([LAST], 300, { provisional: 1 }));
  assert.deepEqual(found.groups.map((group) => [group.verdict, group.certainty]), [['bot', 'medium']]);
  assert.equal(report(walker([20], 300)).groups[0].certainty, 'high');
});

test('a screen that keeps changing its system is a bot while nobody stays and every visit opens another page', () => {
  const visits = (over) => range(20, 23).flatMap((index) => changing(index, over));
  const judged = (site) => report(site).groups.map((group) => [group.verdict, group.certainty]);
  assert.deepEqual(judged(eachItsPage(visits({}))), [['bot', 'high']]);
  const unclear = [['unclear', null]];
  const site = {
    'every visit lasted ten seconds': eachItsPage(visits({ engagedSessions: 40, userEngagementDuration: 1000 })),
    'people read': eachItsPage(visits(reading(40))),
    'a class with one link': { devices: visits({}), landings: range(20, 23).map((index) => landing(index, '/start', 200, { screenResolution: '375x812', ...unread(200) })) },
    'its pages are not known': { devices: visits({}) },
    'fewer visits than from known sources': eachItsPage(range(20, 23).flatMap((index) => changing(index, unread(8)))),
    'known visitors look things up here too': { ...eachItsPage(visits({})), sources: everyDay.flatMap((index) => range(1, 600).map((page) => source(index, `/numbers/${index}-${page}`, 1, SEARCH))) },
  };
  for (const [name, one] of Object.entries(site)) assert.deepEqual(judged(one), unclear, name);
});

test('one contradiction is not enough: what the visits did has to agree', () => {
  const browsing = (sessions) => ({ sessions, engagedSessions: Math.round(sessions * 0.25), screenPageViews: sessions * 2, userEngagementDuration: sessions * 40 });
  const found = report({ devices: [squareBot(20, 300, browsing(300)), device(20, 300, { screenResolution: '390x844', ...unread(300) })] });
  assert.deepEqual(found.groups.map((group) => group.verdict), ['unclear', 'unclear']);
});

test('a phone screen that changes its system and its version is one bot, whatever it says it runs on', () => {
  const days = range(18, LAST);
  const found = report(together(eachItsPage(days.flatMap((index) => changing(index))), {
    devices: days.map((index) => device(index, 15, { ...SEARCH, operatingSystem: 'iOS', screenResolution: '375x812' })),
  }));
  assert.deepEqual(found.groups.map((group) => [group.verdict, group.visits, group.days.length]), [['bot', 10 * 200, 10]]);
  assert.ok(signs(found.groups[0]).includes('changes-system'));
});

test('people who happen to have the same phone-size screen are not counted into that bot', () => {
  const bot = range(18, LAST).flatMap((index) => changing(index));
  // Phones whose browser shortens its version, all of them current, on the days
  // of the bot and before it. And one old phone before the bot came.
  const phones = everyDay.map((index) => device(index, 20, { operatingSystem: 'Android', screenResolution: '375x812', browserVersion: '148.0.0.0', ...unread(20) }));
  const old = range(0, 9).map((index) => device(index, 3, { operatingSystem: 'Android', screenResolution: '375x812', browserVersion: '119.0.0.0', ...unread(3) }));
  const found = report(eachItsPage([...bot, ...phones, ...old]));
  const named = bots(found);
  assert.deepEqual(named.map((group) => [group.id, group.visits, group.firstSeen]), [['device:chrome:375x812:many-systems', 10 * 200, day(18)]]);
  assert.deepEqual([on(found, 20).bots, on(found, 5).bots], [200, 0]);
  assertAddsUp(found);
});

test('that bot is found on its first day, before every system changes its version', () => {
  const visits = (index, operatingSystem, versions) => versions.map((version) =>
    device(index, 40, { operatingSystem, screenResolution: '375x812', browserVersion: `${version}.0.0.0`, ...unread(40) }));
  const site = (...systems) => bots(report(eachItsPage(systems.flatMap(([os, versions]) => visits(LAST, os, versions))))).length;
  const mix = [118, 119, 120, 121];
  assert.equal(site(['iOS', mix], ['Android', mix], ['Windows', [118]]), 1);
  // Without an iPhone that no iPhone sends, each of three systems has to change.
  assert.equal(site(['Macintosh', mix], ['Android', mix], ['Windows', [118]]), 0);
  assert.equal(site(['iOS', mix], ['Android', [118]], ['Windows', [118]]), 0);
  assert.equal(site(['iOS', mix], ['Android', mix]), 0);
  assert.equal(site(['iOS', mix], ['Android', mix], ['Macintosh', [118]]), 0);
  // A school's computers are old, and the class's own ones are not.
  assert.equal(site(['iOS', [149, 150, 151]], ['Macintosh', [149, 150, 151]], ['Windows', Array(9).fill(118)]), 0);
});

test('a browser version that has just come out is not an old one', () => {
  const kind = (browserVersion) => report(walker([20], 300, { browserVersion })).groups.map((group) => [group.verdict, group.certainty, signs(group).includes('rare-version')]);
  assert.deepEqual(kind('120.0.6099.109'), [['unclear', null, true]]);
  assert.deepEqual(kind('149.0.7827.50'), [['unclear', null, false]]);
});

test('a square or page-long screen is a bot only when it also hides its version', () => {
  // A streaming program opens the page of an overlay in its own old browser. It
  // states the full version, and the size that the streamer typed.
  const overlay = (screenResolution, browserVersion) => report(walker([18, 19, 20], 400, { operatingSystem: 'Windows', screenResolution, browserVersion })).groups
    .map((group) => [group.verdict, group.leaning, group.fix.conditions]);
  for (const size of ['500x500', '1300x1300', '1080x12000']) {
    assert.deepEqual(overlay(size, '103.0.5060.134'), [['unclear', 'bot', null]], size);
    assert.equal(overlay(size, '103.0.0.0')[0][0], 'bot', size);
  }
  // Some of it hides its version, and that is not nearly all of it.
  const mixed = (hidden) => bots(report(together(walker([20], hidden, { browserVersion: '103.0.0.0' }), walker([20], 400 - hidden, { browserVersion: '103.0.5060.134' })))).length;
  assert.deepEqual([mixed(300), mixed(340)], [0, 1]);
});

test('one visitor more or less with an old version does not change the verdict', () => {
  // 300 known visits from Windows, and a few more with the bot's own version.
  const days = range(20, 24);
  const visits = (operatingSystem, versions) => days.flatMap((index) => versions.map((version) =>
    device(index, 30, { operatingSystem, screenResolution: '375x812', browserVersion: `${version}.0.0.0`, ...unread(30) })));
  const bot = [...visits('iOS', [118, 119, 120]), ...visits('Android', [118, 119, 120]), ...visits('Windows', [118])];
  const verdicts = range(1, 12).map((old) => bots(report({ days, ...eachItsPage([...bot, device(20, old, { ...SEARCH, browserVersion: '118.0.5993.70' })]) })).length);
  assert.deepEqual(verdicts, verdicts.map(() => 1));
});

test('people on one phone-size screen are not that bot', () => {
  const visit = (index, step, operatingSystem, browserVersion) => ({ ...changing(index)[step], operatingSystem, browserVersion });
  const old = (index, step) => `${118 + ((index + step) % 6)}.0.0.0`;
  const on5 = (systems, version) => (index) => range(0, 4).map((step) => visit(index, step, systems[step % systems.length], version(index, step)));
  const computers = ['Windows', 'Macintosh', 'Linux'];
  const days = range(0, 20);
  assert.equal(bots(report(eachItsPage(days.flatMap(on5(computers, old))))).length, 1);
  const sites = {
    // A class tries the phone view on computers that are updated together.
    'two versions': on5(computers, (index) => (index % 2 ? '120.0.0.0' : '121.0.0.0')),
    'a new version every week': on5(computers, (index) => `${118 + Math.floor(index / 7)}.0.0.0`),
    'most have one version': (index) => computers.flatMap((operatingSystem) => [[118, 56], [119, 7], [120, 7]].map(([version, visits]) =>
      device(index, visits, { operatingSystem, screenResolution: '375x812', browserVersion: `${version}.0.0.0`, ...unread(visits) }))),
    'the newest versions': on5(computers, (index, step) => `${149 + ((index + step) % 3)}.0.0.0`),
    'full versions': on5(computers, (index, step) => `${118 + ((index + step) % 6)}.0.6778.86`),
    'two computers': on5(['Windows', 'Linux'], old),
    // A phone, and the same phone asking for the desktop site.
    'a phone': on5(['Android', 'Linux'], old),
    'no Windows among them': on5(['iOS', 'Android', 'Macintosh'], old),
  };
  for (const [name, visits] of Object.entries(sites)) assert.deepEqual(bots(report(eachItsPage(days.flatMap(visits)))), [], name);
});

test('many browser versions on one rare screen are unclear at any size, and lean to a bot', () => {
  const known = { devices: everyDay.map((index) => device(index, 20, SEARCH)) };
  const mixed = (sizes, over = {}) => sizes.map((sessions, step) => device(12, sessions, { screenResolution: '1280x1200', browserVersion: `${110 + step}.0.0.0`, ...unread(sessions), ...over }));
  const judged = (devices, landings = []) => report({ ...together(known, { devices }), landings }).groups.map((group) => [group.verdict, group.leaning, signs(group).includes('changes-version')]);
  const even = Array(14).fill(40);
  const each = (size) => mixed(Array(14).fill(size));
  for (const size of [40, 400]) assert.deepEqual(judged(each(size), onePageEach(12, 14 * size, '1280x1200')), [['unclear', 'bot', true]], `${size} a version`);
  // Machines that nobody updates do not show the sign.
  const people = {
    'the displays of a chain of shops': mixed(Array(8).fill(70)),
    'the same versions over three months': range(0, 13).map((step) => device(step * 2, 40, { screenResolution: '1280x1200', browserVersion: `${110 + step}.0.0.0`, ...unread(40) })),
    'most have one version': mixed([900, ...even]),
    'a screen that visitors here have': mixed(even, { screenResolution: '1920x1080' }),
    'a few known visitors have the screen': [...mixed(Array(14).fill(60)), device(12, 45, { ...SEARCH, screenResolution: '1280x1200' })],
    'old phones': mixed(even, { operatingSystem: 'Android' }),
  };
  for (const [name, devices] of Object.entries(people)) assert.deepEqual(judged(devices), [['unclear', 'bot', false]], name);
  assert.deepEqual(judged(mixed(even, { engagedSessions: 30 })), [['unclear', 'people', true]]);
  assert.deepEqual(judged(mixed(even), [landing(12, '/start', 560, { screenResolution: '1280x1200', ...unread(560) })]), [['unclear', null, true]]);
});

test('a course that goes on for months stays what it was in every week', () => {
  // A new browser version every week, and a part of all people is one or two
  // behind. The learners set a phone's screen by hand, and more of them come than
  // known visitors.
  const weeks = range(0, 15);
  const version = (index) => 130 + Math.floor(index / 7);
  const site = (last, visitors) => {
    const days = range(0, last);
    const devices = days.flatMap((index) => visitors(index));
    return detectBots(new Map([
      ['ga4-visitor-devices', [...days.flatMap((index) => [70, 50, 30].map((visits, back) => device(index, visits, { ...SEARCH, browserVersion: `${version(index) - back}.0.6778.86` }))), ...devices]],
      ['ga4-visitor-landings', devices.map((row, at) => range(1, 3).map((page) => ({ ...landing(0, `/items/${at}-${page}`, row.sessions / 3, { screenResolution: '375x812', ...unread(row.sessions / 3) }), report_date: row.report_date }))).flat()],
      ['ga4-landing-page-acquisition', ordinarySources(days)],
    ]));
  };
  const named = (age) => (index) => ['Windows', 'Macintosh', 'Linux'].flatMap((operatingSystem) => [0, 1, 2].map((back) =>
    device(index, 21, { operatingSystem, screenResolution: '375x812', browserVersion: `${version(index) - age - back}.0.0.0`, ...unread(21) })));
  const isOld = (found) => found.groups.some((group) => signs(group).includes('changes-version'));
  // In the ninth week most visits of the whole report have a newer version than
  // the first learners had. That does not make those old.
  for (const week of weeks) assert.equal(isOld(site(week * 7 + 6, named(0))), false, `week ${week + 1}`);
  // Versions that were months behind on the day itself are old in every week.
  for (const week of weeks) assert.equal(isOld(site(week * 7 + 6, named(12))), true, `week ${week + 1}`);
});

test('a square screen that is sold, at any text size people choose, never makes a bot alone', () => {
  const judged = (screenResolution, over = {}) => report(walker([20], 1000, { screenResolution, ...over })).groups
    .map((group) => [group.verdict, group.certainty, group.fix.conditions !== null]);
  // Monitors and displays of 480 to 2160 pixels, as they are and with larger text.
  for (const width of [720, 1080, 1920, 2048, 2160, 1536, 1280, 1097, 1024, 960]) assert.deepEqual(judged(`${width}x${width}`), [['unclear', null, false]], `${width}`);
  // Windows rounds 2048 at 125%, 150% and 175%.
  for (const width of [1639, 1366, 1171]) assert.deepEqual(judged(`${width}x${width}`, { operatingSystem: 'Windows' }), [['unclear', null, false]], `${width}`);
  assert.deepEqual(judged('480x800', { operatingSystem: 'Windows' }), [['unclear', null, false]]);
  // Only a percentage that somebody typed in makes this of a 1920 x 1920 screen.
  // That is possible, so Notice is not very sure and offers no rule.
  assert.deepEqual(judged('1600x1600'), [['bot', 'medium', false]]);
  // No text size gives this one on a Mac, which offers whole pixels only.
  assert.deepEqual(judged('1366x1366'), [['bot', 'high', true]]);
});

test('an update of its browser does not make a bot a new group', () => {
  const updated = { browserVersion: '147.0.0.0' };
  const before = report(walker(range(16, 21), 160));
  const after = report(walker(range(22, LAST), 160, updated));
  assert.deepEqual(before.groups.map((group) => group.id), after.groups.map((group) => group.id));
  const both = report(together(walker(range(16, 21), 160), walker(range(22, LAST), 160, updated)));
  assert.deepEqual(both.groups.map((group) => [group.id, group.visits, group.verdict]), [[before.groups[0].id, 12 * 160, 'bot']]);
});

test('an ordinary device that nobody reads on goes on as one group after an update', () => {
  const old = range(5, 14).map((index) => oldBrowser(index, 200));
  const [before] = report({ devices: old }).groups;
  const updated = range(15, LAST).map((index) => oldBrowser(index, 200, { browserVersion: FULL }));
  const found = report({ devices: [...old, ...updated] }).groups;
  assert.deepEqual(found.map((group) => [group.id, group.visits, group.status.state]), [[before.id, 23 * 200, 'active']]);
});

test('a group is never called gone while as many visits go on with its browser and screen', () => {
  const goesOn = report({ devices: [...range(0, 14).map((index) => oldBrowser(index, 60)), ...range(18, LAST).map((index) => device(index, 60, { screenResolution: '1280x1200' }))] });
  assert.notEqual(goesOn.groups[0].status.state, 'gone');
  assert.equal(report({ devices: range(0, 14).map((index) => oldBrowser(index, 60)) }).groups[0].status.state, 'gone');
});

test('two bots with one screen are two groups, and a name does not depend on the first day', () => {
  const others = [{ operatingSystem: 'Windows' }, { languageCode: 'fr-fr' }, { screenResolution: '1280x1280' }];
  const site = (from) => report(together(walker(range(from, 12), 90), { devices: others.flatMap((other, step) => range(14, LAST).map((index) => squareBot(index, 20 + step * 10, other))) }));
  const ids = site(2).groups.map((group) => group.id);
  assert.equal(new Set(ids).size, 4);
  assert.deepEqual(site(3).groups.map((group) => group.id), ids);
  assert.equal(new Set(site(2).groups.map((group) => group.name)).size, 4);
});

/** The day of a report that lists some of a screen's visits and sums the rest. */
const partly = (index, screenResolution, listed, hidden) => [
  ...onePageEach(index, listed, screenResolution), landing(index, '/', 2, SEARCH),
  { ...landing(index, '(remaining rows)', hidden), row_grain: 'remainder', screenResolution: '(remaining rows)' },
];

test('where Google Analytics does not list most pages of a group, nothing is said about them', () => {
  const days = range(18, 21);
  const phone = (listed, hidden) => report({ devices: days.flatMap((index) => changing(index)), landings: days.flatMap((index) => partly(index, '375x812', listed, hidden)) }).groups[0];
  // The evidence of this bot needs its pages, so without them it is unclear.
  assert.deepEqual([phone(200, 0).verdict, phone(90, 110).verdict], ['bot', 'unclear']);
  const square = (listed, hidden) => report({ devices: [squareBot(20, 300)], landings: partly(20, '1366x1366', listed, hidden) }).groups[0];
  for (const group of [phone(90, 110), square(0, 300), square(140, 160)]) {
    assert.deepEqual([group.pages.basis, group.pages.per100, group.pages.sections, group.pages.examples], ['unknown', null, [], []]);
    assert.deepEqual(signs(group).filter((sign) => ['one-visit-per-page', 'few-pages'].includes(sign)), []);
    assert.match(group.missing.join(' '), /cannot say which pages it opened/);
    assert.doesNotMatch(JSON.stringify([group.why, group.evidence]), /page twice|same pages|kiosk/);
  }
  // One page that is listed often does not say that the others went there too.
  const few = report({ devices: [squareBot(20, 300)], landings: [landing(20, '/start', 100, { screenResolution: '1366x1366', ...unread(100) }), ...partly(20, '1366x1366', 0, 200)] }).groups[0];
  assert.deepEqual([few.verdict, signs(few).includes('few-pages')], ['bot', false]);
  // Eight pages have 160 of its visits, and the other 140 can be anywhere.
  const open = report({ devices: [squareBot(20, 300)], landings: [
    ...range(1, 8).map((page) => landing(20, `/start/${page}`, 20, { screenResolution: '1366x1366', ...unread(20) })),
    { ...landing(20, '(remaining rows)', 140), row_grain: 'remainder', screenResolution: '(remaining rows)' },
  ] }).groups[0];
  assert.deepEqual([signs(open).includes('few-pages'), signs(open).includes('one-visit-per-page'), open.pages.per100], [false, false, null]);
  // Most of it is listed, and that settles it, whatever the rest did.
  const kiosk = report({ devices: [squareBot(20, 300)], landings: [landing(20, '/start', 220, { screenResolution: '1366x1366', ...unread(220) }), ...partly(20, '1366x1366', 0, 80)] }).groups[0];
  assert.deepEqual([kiosk.verdict, signs(kiosk).includes('few-pages')], ['unclear', true]);
});

test('a smallest listed row without a visit says nothing about the pages that are not listed', () => {
  const days = range(18, 21);
  const phone = (listed, empty) => report({ devices: days.flatMap((index) => changing(index)), landings: days.flatMap((index) => [
    ...partly(index, '375x812', listed, 0), ...range(1, empty).map((page) => landing(index, `/empty/${page}`, 0, { screenResolution: '375x812', ...unread(0) })),
  ]) });
  assert.deepEqual([phone(200, 0), phone(200, 20), phone(160, 0), phone(160, 20)].map((found) => found.groups[0].verdict), ['bot', 'bot', 'bot', 'unclear']);
  assert.deepEqual([0, 20].map((empty) => phone(160, empty).groups[0].pages.per100 === null), [false, true]);
});

test('a bot that comes back to some pages over weeks stays a bot', () => {
  // Each day 180 different pages of 300, so most come again on later days.
  const pages = (index) => range(1, 180).map((page) => landing(index, `/items/${(index * 61 + page * 7) % 300}`, 1, { screenResolution: '1366x1366', ...unread(1) }));
  for (const last of range(20, LAST)) {
    const days = range(18, last);
    const found = report({ devices: days.map((index) => squareBot(index, 180)), landings: days.flatMap(pages) });
    assert.deepEqual(found.groups.map((group) => group.verdict), ['bot'], day(last));
  }
});

test('where many real visitors hide their version, hiding it means nothing', () => {
  const shortVisitors = everyDay.map((index) => device(index, 30, { ...SEARCH, browserVersion: '148.0.0.0' }));
  const suspects = range(10, 19).map((index) => oldBrowser(index, 8, { browserVersion: '148.0.0.0' }));
  assert.equal(report({ devices: suspects }).groups.length, 1);
  assert.deepEqual(report({ devices: [...suspects, ...shortVisitors] }).groups, []);
});

// ---------------------------------------------------------------------------
// Page crawls
// ---------------------------------------------------------------------------

test('one visit on each of many rarely visited pages is unclear, in one part of the site or in many', () => {
  for (const parts of [['es', 'de', 'recipes', 'foods'], ['ko'], ['ko', 'fr']]) {
    const found = pagesOnly(crawl(20, 900, parts, { engagedSessions: 1 }));
    const [group] = found.groups;
    assert.deepEqual([group.kind, group.verdict, group.certainty, group.leaning, group.visits], ['page-crawl', 'unclear', null, 'bot', 900]);
    assert.deepEqual([on(found, 20).bots, on(found, 20).unclear, on(found, 20).notChecked], [null, 900, 200]);
    assert.deepEqual([on(found, 19).bots, on(found, 19).people, on(found, 19).notChecked], [null, null, 200]);
    assert.equal(group.fix.conditions, null);
    assertAddsUp(found);
  }
});

test('where visitors look things up every day, a day with more of it leans to nobody', () => {
  const usual = everyDay.flatMap((index) => range(1, 600).map((page) => source(index, `/numbers/${index}-${page}`, 1, SEARCH)));
  const [group] = pagesOnly([...usual, ...crawl(20, 900, ['numbers'])]).groups;
  assert.deepEqual([group.verdict, group.leaning], ['unclear', null]);
});

test('a page that many opened on the day is not one of the rarely visited pages', () => {
  const [group] = pagesOnly([...crawl(20, 900, ['es']), source(20, '/worksheet', 620)]).groups;
  assert.equal(group.visits, 900);
  assert.ok(!group.pages.examples.some((example) => example.page === '/worksheet'));
});

test('a page crawl keeps its name when its first day leaves the report', () => {
  const rows = range(18, 20).flatMap((index) => crawl(index, 600, ['es']).map((row) => ({ ...row, landingPage: `${row.landingPage}-${index}` })));
  const ids = (found) => found.groups.map((group) => group.id);
  const whole = ids(pagesOnly(rows));
  assert.equal(whole.length, 1);
  assert.deepEqual(ids(pagesOnly(rows.filter((row) => row.report_date !== day(18)))), whole);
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
  assert.deepEqual(fits.groups.map((group) => [group.verdict, group.leaning, group.pages.basis]), [['unclear', 'bot', 'concluded']]);
  assert.match(fits.groups[0].pages.text, /two reports/);
  assert.equal(on(fits, 20).unclear, 900);

  const tooSmall = site(200).groups.find((group) => group.kind === 'device');
  assert.equal(tooSmall.pages.basis, 'unknown');
  assert.deepEqual(tooSmall.pages.sections, []);
});

test('a group that GA4 lists on one page is never given the pages of a crawl', () => {
  const found = report({
    devices: [oldBrowser(20, 900)], landings: [landing(20, '/worksheet', 900, { screenResolution: '1280x1200', ...unread(900) })],
    sources: [...crawl(20, 900, ['es', 'de']), source(20, '/worksheet', 900, { engagedSessions: 0 })],
  });
  const pupils = found.groups.find((group) => group.kind === 'device');
  assert.deepEqual(pupils.pages.examples, [{ page: '/worksheet', visits: 900 }]);
  assert.ok(!signs(pupils).includes('fits-page-crawl'));
  assert.equal(pupils.leaning, null);

  // Also when others have the same screen, so that the pages are not the group's alone.
  const shared = report({
    devices: [oldBrowser(20, 900), device(20, 400, { screenResolution: '1280x1200' })], landings: [landing(20, '/worksheet', 900, { screenResolution: '1280x1200', ...unread(900) })],
    sources: crawl(20, 900, ['es', 'de']),
  }).groups.find((group) => group.kind === 'device');
  assert.deepEqual([shared.pages.basis, signs(shared).includes('fits-page-crawl')], ['unknown', false]);
});

test('a crawl of its size moves an unread group on an ordinary computer to "probably", and no further', () => {
  const plain = [device(20, 900, unread(900))];
  const judged = (site) => report(site).groups.filter((group) => group.kind === 'device').map((group) => [group.verdict, group.leaning, signs(group).includes('fits-page-crawl')]);
  assert.deepEqual(judged({ devices: plain }), [['unclear', null, false]]);
  assert.deepEqual(judged({ devices: plain, sources: crawl(20, 900, ['ko']) }), [['unclear', 'bot', true]]);
});

test('a crawl without one device behind it is counted once, and never beyond the day', () => {
  const found = report({ devices: [remainder(20, 700)], sources: crawl(20, 900, ['es', 'de', 'recipes', 'foods']) });
  // The device report has 700 of the 900. The others are in no day, and no reader
  // takes their place.
  assert.deepEqual([on(found, 20).visits, on(found, 20).unclear, on(found, 20).people, on(found, 20).notChecked], [900, 700, 200, 0]);
  assert.deepEqual(found.groups.map((group) => [group.kind, group.visits]), [['page-crawl', 700]]);
  assertAddsUp(found);
  // With none of them, there is no row, and the day still has its sentence.
  const unseen = report({ sources: crawl(20, 900, ['es', 'de', 'recipes', 'foods']) });
  assert.deepEqual([unseen.groups, on(unseen, 20).people, on(unseen, 20).missingVisits], [[], 200, 900]);
  assert.deepEqual(unseen.groupsNotListed, { groups: 0, visits: 0 });
  assert.ok(unseen.notes.some((note) => note.kind === 'page-crawl' && note.ref === null));
  // A crawl names no source, so it is never larger than such visits without a group.
  const few = report({ devices: [oldBrowser(20, 400)], landings: [landing(20, '/worksheet', 400, { screenResolution: '1280x1200', ...unread(400) })], sources: crawl(20, 900, ['es']) });
  assert.deepEqual(few.groups.map((group) => [group.kind, group.visits]), [['device', 400], ['page-crawl', 50]]);
  assert.deepEqual([on(few, 20).unclear, on(few, 20).people], [450, 150]);
});

test('a crawl and the device group that may have made it are counted once, also when some of the group read', () => {
  const days = range(18, LAST);
  const readers = days.map((index) => device(index, 30, { operatingSystem: 'Android', screenResolution: '375x812', browserVersion: '119.0.0.0' }));
  const found = report({ ...eachItsPage([...days.flatMap((index) => changing(index, unread(100))), ...readers]), sources: days.flatMap((index) => crawl(index, 500, [`part-${index}`])) });
  assert.deepEqual(found.groups.map((group) => [group.kind, group.verdict]), [['device', 'unclear']]);
  for (const index of days) assert.deepEqual([on(found, index).unclear, on(found, index).people], [530, 200]);
  assertAddsUp(found);
  // A group that is known to stay on one page did not walk through the site.
  const apart = report({
    devices: [oldBrowser(20, 400)], landings: [landing(20, '/worksheet', 400, { screenResolution: '1280x1200', ...unread(400) })], sources: crawl(20, 150 + 400, ['es']),
  });
  assert.deepEqual(apart.groups.map((group) => group.kind).sort(), ['device', 'page-crawl']);
});

// ---------------------------------------------------------------------------
// Both sides of an unclear group
// ---------------------------------------------------------------------------

test('every unclear group says why it could be a bot and why it could be people, and a bot does not', () => {
  const site = together(walker([20], 300), {
    devices: [
      oldBrowser(5, 300), device(6, 900, unread(900)), device(7, 200, { screenResolution: '800x1280', screenPageViews: 0 }), squareBot(8, 200, { screenResolution: '700x700', browserVersion: FULL }),
      device(9, 60, { screenResolution: '412x915', ...unread(60) }), squareBot(10, 5, { screenResolution: '640x640' }), ...changing(20, reading(40)),
    ],
    sources: crawl(12, 900, ['es', 'de', 'recipes', 'foods']),
  });
  const found = report(site);
  const unclear = found.groups.filter((group) => group.verdict === 'unclear');
  assert.ok(unclear.length >= 6, `${unclear.length} unclear groups`);
  for (const group of unclear) {
    for (const side of [group.couldBeBot, group.couldBePeople]) assert.match(side, /^[A-Z].*\.$/, group.id);
    assert.doesNotMatch(group.couldBePeople, /^But/);
    assert.ok(group.why.startsWith(`${group.couldBeBot} But `) && group.why.toLowerCase().endsWith(group.couldBePeople.toLowerCase()), group.why);
  }
  assert.deepEqual(bots(found).map((group) => [group.couldBeBot, group.couldBePeople]), [[undefined, undefined]]);
});

test('an empty group that is larger than all known visitors says so first, and a class does not', () => {
  const hidden = (index, sessions, over = {}) => device(index, sessions, { screenResolution: '1280x1200', browserVersion: '131.0.0.0', ...unread(sessions), userEngagementDuration: sessions / 5, ...over });
  const wave = (perDay, over) => range(8, LAST).map((index) => hidden(index, perDay, over));
  const said = (devices) => report({ devices }).groups.map((group) => [group.verdict, group.leaning, group.visits, group.couldBeBot]);
  // 28 days with 150 visits from known sources: 4,200.
  const [large] = said(wave(300));
  assert.deepEqual(large.slice(0, 3), ['unclear', 'bot', 6000]);
  assert.match(large[3], /^It made 6,000 visits, and on average a visit lasted 0\.2 seconds\. That is more than all visitors from known sources that Google Analytics describes by device, on all days of this report\./);
  // One wave in two languages is two groups.
  const split = said([...wave(200, { languageCode: 'zh-cn' }), ...wave(100, { languageCode: 'en-us' })]);
  assert.equal(split.length, 2);
  for (const [, , visits, text] of split) assert.ok(text.startsWith(`It made ${visits.toLocaleString('en-US')} visits`) && text.includes('All groups like it on the same screen made 6,000 visits'), text);
  // A class of 900 on one day is more than the known visitors of that day.
  for (const [, , , text] of [...said([hidden(20, 900)]), ...said(wave(200))]) assert.doesNotMatch(text, /more than all/);
  // So is a large group in which people stayed.
  for (const [, , , text] of said(wave(300, { engagedSessions: 200, userEngagementDuration: 9000 }))) assert.doesNotMatch(text, /more than all/);
});

// ---------------------------------------------------------------------------
// A fault in Bot Detector
// ---------------------------------------------------------------------------

test('a fault is a failed report with its reason handed on, and never "no bots found"', () => {
  const faults = [];
  const failed = (families, detect) => botReportFor(families, (error) => faults.push(error.message), detect);
  const broken = failed(new Map(), () => { throw new TypeError('no such thing'); });
  assert.deepEqual([broken.state, broken.window, broken.days, broken.groups, faults], ['failed', null, [], [], ['no such thing']]);
  assert.match(broken.detail, /does not know whether bots came/);
  const summary = summarizeBotReport(broken, day(0), day(LAST));
  assert.deepEqual([summary.state, summary.bots, summary.share], ['failed', null, null]);
  assert.equal(directVisitReading(broken), null);

  // Every day is gone through one by one, so a date that is none must not run on.
  for (const report_date of ['zzz', '2026-02-30', '9999-12-31', '20260901']) {
    const families = new Map([['ga4-visitor-devices', [...ordinaryDevices(everyDay), { ...device(20, 5), report_date }]]]);
    assert.equal(failed(families).state, 'failed', report_date);
  }
  assert.equal(faults.length, 5);
  assert.equal(failed(new Map([['ga4-visitor-devices', ordinaryDevices(everyDay)]])).state, 'ready');
  assert.equal(faults.length, 5);
});

// ---------------------------------------------------------------------------
// PostHog
// ---------------------------------------------------------------------------

test('PostHog can support a reading, and its absence or silence changes nothing', () => {
  const rows = crawl(20, 900, ['es', 'de', 'recipes', 'foods']);
  const posthog = (visitsOn) => [['posthog-web-daily', everyDay.map((index) => ({ report_date: day(LAST), date: day(index), sessions: 1, estimated_sessions: visitsOn(index) }))]];
  const [absent] = pagesOnly(rows).groups;
  const [unseen] = pagesOnly(rows, posthog(() => 180)).groups;
  const [seen] = pagesOnly(rows, posthog((index) => (index === 20 ? 990 : 180))).groups;
  assert.deepEqual([absent, unseen, seen].map((group) => [group.verdict, group.leaning]), Array(3).fill(['unclear', 'bot']));
  assert.deepEqual([absent, unseen, seen].map((group) => signs(group).includes('posthog-did-not-see-it')), [false, true, false]);
  // A difference as small as PostHog's daily noise says nothing.
  const busySite = everyDay.map((index) => source(index, '/', 10_000, SEARCH));
  const [small] = pagesOnly([...busySite, ...rows], posthog(() => 9_000)).groups;
  assert.ok(!signs(small).includes('posthog-did-not-see-it'));
  // It never makes one: people without PostHog stay people.
  const crowd = report({ ...classVisit(600), posthog: posthog(() => 180)[0][1] });
  assert.deepEqual(crowd.groups, []);
});

test('PostHog is compared with one report only, however far GA4 puts its two apart', () => {
  // The page report counts an eighth more visits than the device report, and only
  // the day of the crawl has page data.
  const devices = everyDay.filter((index) => index !== 20).map((index) => device(index, 2000, SEARCH));
  const sources = [...everyDay.map((index) => source(index, '/', 2250, SEARCH)), ...crawl(20, 210, ['es', 'de'])];
  const posthog = everyDay.map((index) => ({ report_date: day(LAST), date: day(index), sessions: index === 20 ? 1968 : 1800 }));
  const found = detectBots(new Map([['ga4-visitor-devices', devices], ['ga4-landing-page-acquisition', sources], ['posthog-web-daily', posthog]]));
  assert.equal(found.groups.length, 1);
  assert.ok(!signs(found.groups[0]).includes('posthog-did-not-see-it'));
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
  const site = walker([20], 300);
  const found = report({ ...site, devices: [
    ...site.devices, remainder(20, 500),
    device(20, 40, { screenResolution: '(not set)' }), device(20, 60, { browser: '(other)' }),
  ] });
  assert.deepEqual([on(found, 20).notChecked, on(found, 20).people, on(found, 20).bots], [600, 200, 300]);
  const { share, notChecked } = summarizeBotReport(found, day(20), day(20));
  assert.deepEqual([share.bots, share.visits, notChecked], [300, 1100, 600]);
  assert.match(found.missing.join(' '), /600 visits/);
});

test('a share never mixes a day without device data into the device days', () => {
  const site = walker([21], 160);
  const found = detectBots(new Map([
    ['ga4-visitor-devices', [...ordinaryDevices(range(15, 22)), ...site.devices]],
    ['ga4-visitor-landings', site.landings],
    ['ga4-landing-page-acquisition', [...ordinarySources(range(0, 22)), ...crawl(10, 900, ['es', 'de', 'recipes', 'foods'])]],
  ]));
  const { share, pageOnlyDates, outsideShare } = summarizeBotReport(found, day(0), day(22));
  assert.deepEqual([share.bots, share.visits, share.days, share.basis], [160, 1760, 8, 'devices']);
  assert.equal(pageOnlyDates.length, 15);
  assert.equal(outsideShare, null);

  // A person calls the crawl a bot. Its visits are in no day of the share, so
  // they stand beside it, and never beside a share of zero.
  const corrected = applyBotCorrections(found, [{ id: found.groups.find((group) => group.kind === 'page-crawl').id, verdict: 'bot' }]);
  const whole = summarizeBotReport(corrected, day(0), day(22));
  assert.deepEqual([whole.bots, whole.share.bots, whole.share.visits, whole.outsideShare.bots, whole.outsideShare.dates], [1060, 160, 1760, 900, [day(10)]]);
  const before = summarizeBotReport(corrected, day(0), day(20));
  assert.deepEqual([before.bots, before.share, before.outsideShare.bots], [900, null, 900]);
  assert.equal(summarizeBotReport(corrected, day(10), day(10)).share.basis, 'pages');
});

test('a day that GA4 cut is in the counts and not in the share, and the report says so', () => {
  const site = together(walker([20], 300, { provider_truncated: true }), walker([21], 160));
  const found = report(site);
  const summary = summarizeBotReport(found, day(20), day(21));
  assert.deepEqual([summary.bots, summary.share.bots, summary.share.visits, summary.outsideShare.bots], [460, 160, 360, 300]);
  assert.deepEqual(summary.truncatedDates, [day(20)]);
  const cut = summarizeBotReport(found, day(19), day(20));
  assert.deepEqual([cut.state, cut.share, cut.outsideShare.dates], ['bots-found', null, [day(20)]]);
  assert.match(cut.outsideShare.text, /more visits than Google Analytics states/);
});

test('a day on which the device report holds far fewer visits than the page report says that some are missing', () => {
  // The page report has 900 visits more on day 20, and 40 more on day 21, which
  // is as far as the two usually differ.
  const found = report({ ...walker([20], 300), sources: [source(20, '/lessons/plants', 1200, SCHOOL), source(21, '/lessons/plants', 40, SCHOOL)] });
  assert.deepEqual([on(found, 20).missingVisits, on(found, 20).truncated], [900, true]);
  assert.deepEqual([on(found, 21).missingVisits, on(found, 21).truncated], [undefined, false]);
  assert.match(found.missing.join(' '), /On Sep 21 the device report has 500 visits, and the page report has at least 900 more/);
  // The rest is no whole day: no share is made of it, and no bot outnumbers it.
  const summary = summarizeBotReport(found, day(19), day(20));
  assert.deepEqual([summary.share.visits, summary.truncatedDates], [200, [day(20)]]);
  assert.deepEqual(found.groups.map((group) => group.verdict), ['unclear']);
  assertAddsUp(found);
});

test('days that are all cut or still being counted say "not known yet", and a missing day is named', () => {
  const late = ordinaryDevices([LAST + 1, LAST + 2]).map((row) => ({ ...row, provisional: 1 }));
  const found = report({ days: everyDay.filter((index) => index !== 12), devices: [...late, ...ordinaryDevices([5]).slice(0, 1).map((row) => ({ ...row, provider_truncated: true }))] });
  const state = (from, to) => summarizeBotReport(found, day(from), day(to));
  assert.deepEqual([state(LAST + 1, LAST + 2).state, state(LAST + 1, LAST + 2).share], ['not-known-yet', null]);
  assert.equal(state(5, 5).state, 'not-known-yet');
  assert.equal(state(LAST, LAST + 2).state, 'no-bots-found');
  assert.deepEqual(state(0, LAST).missingDates, [day(12)]);
  assert.equal(state(12, 12).state, 'no-data');
});

test('a day that GA4 is still counting is marked', () => {
  const found = report(walker([LAST + 1], 300, { provisional: 1 }));
  assert.equal(on(found, LAST + 1).provisional, true);
  assert.deepEqual(found.groups[0].provisionalDates, [day(LAST + 1)]);
  assert.deepEqual(summarizeBotReport(found, day(0), day(LAST + 1)).provisionalDates, [day(LAST + 1)]);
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
  const [found] = report(busyPage(20, '/guides/one', 900)).crowds;
  assert.equal(found.verdict, 'unclear');
  assert.equal(found.leaning, null);

  // On a large site most visits of the day still come from search and are read.
  const search = everyDay.map((index) => source(index, '/', 600, { ...SEARCH, engagedSessions: 540 }));
  const searchers = everyDay.map((index) => device(index, 600, SEARCH));
  const large = report(together({ devices: searchers, sources: search }, ...range(1, 10).map((page) => busyPage(20, `/guides/${page}`, 41, 0, {}, 1200 + page * 8))));
  assert.deepEqual(large.crowds.map((entry) => entry.kind), ['busy-days']);
  assert.deepEqual(large.crowds.map((entry) => entry.verdict), ['unclear']);
});

test('weeks that are busy again and again are normal, also after a quiet one', () => {
  // Ten schools, each on its own page, on the working days of some weeks.
  const classes = (index, visits) => range(1, 10).map((school) => busyPage(index, `/lessons/${school}`, visits, visits * 0.7, { ...SCHOOL, sessionSourceMedium: `school${school}.example.com / referral` }));
  const crowds = (days, visits) => report({ days: range(0, days - 1), ...together(...visits) }).crowds.map((found) => [found.kind, found.from, found.to]);
  const site = (days, weeks) => crowds(days, weeks.flatMap((week) => range(week * 7, week * 7 + 4)).flatMap((index) => classes(index, 40)));
  assert.deepEqual(site(28, [0, 1, 2]), []);
  assert.deepEqual(site(28, [1, 2, 3]), []);
  assert.deepEqual(site(28, [2]), [['busy-days', day(14), day(18)]]);
  // Three of seven weeks are enough to call it normal, and two are not.
  assert.deepEqual(site(49, [2, 3, 4]), []);
  assert.equal(site(49, [2, 4]).length, 2);

  // A Saturday like a working day is unusual where Saturdays are quiet.
  const weekday = (index) => new Date(`${day(index)}T00:00:00Z`).getUTCDay();
  const working = everyDay.filter((index) => ![0, 6].includes(weekday(index)));
  const saturday = everyDay.filter((index) => weekday(index) === 6)[1];
  assert.deepEqual(crowds(28, [...working, saturday].flatMap((index) => classes(index, 40))), [['busy-days', day(saturday), day(saturday)]]);
});

// ---------------------------------------------------------------------------
// Visits in which nobody stayed
// ---------------------------------------------------------------------------

const AD = { sessionDefaultChannelGroup: 'Referral', sessionSourceMedium: 'cheap-visits.example.net / referral' };
const NO_DEVICE = { browser: '(not set)', browserVersion: '(not set)', operatingSystem: '(not set)', screenResolution: '(not set)', languageCode: '(not set)' };
/** Visits that somebody makes up and sends to Google, to advertise a site. */
const madeUp = (visits, devices) => ({
  devices: Object.entries(visits).flatMap(([index, sessions]) => devices(Number(index), sessions)),
  sources: Object.entries(visits).map(([index, sessions]) => source(Number(index), '/', sessions, { ...AD, engagedSessions: 0 })),
});
const cards = (found) => found.crowds.map((crowd) => [crowd.verdict, crowd.leaning, crowd.certainty]);

test('a rise in which nobody stays is not people, and not a bot either', () => {
  const found = report(busyPage(20, '/lessons/plants', 900, 20));
  assert.deepEqual(cards(found), [['unclear', null, null]]);
  assert.match(found.crowds[0].why, /Almost none of them stayed\. Notice cannot tell who they were\.$/);
  // Visits that fade are a sign of people only where somebody stayed.
  const fading = report(together(...[900, 200, 80].map((visits, step) => busyPage(20 + step, '/recipes/soup', visits))));
  assert.deepEqual(cards(fading), [['unclear', null, null]]);
  assert.ok(!fading.crowds[0].evidence.some((item) => item.sign === 'fades'));
  // Some of them stayed, as with a link that people open inside an app.
  const some = report(busyPage(20, '/lessons/plants', 900, 250, SCHOOL));
  assert.deepEqual(cards(some), [['unclear', 'people', null]]);
});

test('made-up visits are not called people, with or without a device, on one day or over several', () => {
  const noDevice = (index, sessions) => [device(index, sessions, { ...AD, ...NO_DEVICE, ...unread(sessions) })];
  const ordinary = (index, sessions) => [device(index, sessions, { ...AD, ...unread(sessions) })];
  const many = (index, sessions) => range(1, 10).map((kind) => device(index, sessions / 10, { ...AD, screenResolution: `${1200 + kind * 40}x900`, ...unread(sessions / 10) }));
  for (const devices of [noDevice, ordinary, many]) {
    for (const visits of [{ 20: 500 }, { 20: 500, 21: 200 }, { 20: 500, 21: 200, 22: 100 }]) {
      const found = report(madeUp(visits, devices));
      // One row, with the source in its name, whatever the devices are.
      assert.deepEqual([found.crowds, found.groups.map((group) => [group.kind, group.name, group.verdict, group.leaning, group.visits])],
        [[], [['campaign', 'Visits from cheap-visits.example.net that read nothing', 'unclear', null, Object.values(visits).reduce((all, count) => all + count, 0)]]]);
      assert.deepEqual(bots(found), []);
      // The day has its own 200 visitors, and nobody more.
      for (const [index, sessions] of Object.entries(visits)) {
        assert.equal(on(found, Number(index)).people, 200);
        assert.equal(on(found, Number(index)).unclear + on(found, Number(index)).notChecked, sessions);
      }
      assertAddsUp(found);
    }
  }
});

test('a crowd for which Google knows no device, or does not say whether it stayed, is not called people', () => {
  const visits = (index, sessions, devices, over) => ({ devices, sources: [source(index, '/lessons/plants', sessions, { ...SCHOOL, ...over })] });
  const named = visits(20, 600, classVisit(600).devices);
  assert.deepEqual(cards(report(named)), [['people', null, 'medium']]);
  const unnamed = report(visits(20, 600, [device(20, 600, { ...SCHOOL, ...NO_DEVICE })]));
  assert.deepEqual(cards(unnamed), [['unclear', null, null]]);
  assert.match(unnamed.crowds[0].why, /knows no device for most of them\. Notice cannot tell who they were\.$/);
  const notStated = report(visits(20, 600, classVisit(600).devices, { engagedSessions: null }));
  assert.deepEqual(cards(notStated), [['unclear', null, null]]);
  assert.match(notStated.crowds[0].why, /does not say whether they stayed/);
  // Google always has some visits without a device. They do not speak for a crowd.
  const always = everyDay.map((index) => device(index, 400, { ...SEARCH, ...NO_DEVICE }));
  assert.deepEqual(cards(report({ ...named, devices: [...named.devices, ...always] })), [['people', null, 'medium']]);
});

test('visits on an ordinary device that nobody stays in are unclear whatever source they name', () => {
  const found = report({ devices: range(5, 20).map((index) => device(index, 40, { ...AD, ...unread(40) })) });
  assert.deepEqual(found.groups.map((group) => [group.verdict, group.leaning, group.visits]), [['unclear', null, 16 * 40]]);
  assert.equal(on(found, 10).people, 200);
  // The same device without a source is another group, with a name of its own.
  const both = report({ devices: [{}, AD].map((from, step) => device(20, 500 - step * 200, { screenResolution: '1440x900', ...from, ...unread(500 - step * 200) })) });
  assert.deepEqual(both.groups.map((group) => group.visits), [500, 300]);
  assert.equal(new Set(both.groups.map((group) => group.name)).size, 2);
  assertAddsUp(both);
});

test('an answer about a crowd in which nobody stayed moves the visits that its days count as unclear', () => {
  const many = (index, sessions) => range(1, 10).map((kind) => device(index, sessions / 10, { screenResolution: `${1200 + kind * 40}x900`, ...unread(sessions / 10) }));
  const found = report({ devices: many(20, 500), sources: [source(20, '/recipes/soup', 500, { engagedSessions: 0 })] });
  const [crowd] = found.crowds;
  assert.deepEqual(crowd.days, [{ date: day(20), extra: 500, unclear: 500 }]);
  assert.equal(directVisitReading(found).unclear, 500);
  const split = (corrections) => {
    const corrected = applyBotCorrections(found, corrections);
    assertAddsUp(corrected);
    const entry = on(corrected, 20);
    return [entry.bots, entry.unclear, entry.people, directVisitReading(corrected).bots, directVisitReading(corrected).unclear];
  };
  assert.deepEqual(split([{ id: 'another', verdict: 'people' }]), [0, 500, 200, 0, 500]);
  assert.deepEqual(split([{ id: crowd.id, verdict: 'people' }]), [0, 0, 700, 0, 0]);
  assert.deepEqual(split([{ id: crowd.id, verdict: 'bot' }]), [500, 0, 200, 500, 0]);

  // A bot that is there every day is not part of the crowd, and one that came
  // with it can be.
  const withBot = (days, visits) => on(report({ devices: [...many(20, 500), ...days.map((index) => squareBot(index, visits))], sources: [source(20, '/recipes/soup', 500, { engagedSessions: 0 })] }), 20);
  assert.deepEqual([withBot(everyDay, 450).people, withBot([20], 300).people], [200, 500]);
  // The two reports never agree to the last visit, and that moves nobody.
  const nearly = report({ devices: [device(20, 490, { screenResolution: '1440x900', ...unread(490) })], sources: [source(20, '/recipes/soup', 500, { engagedSessions: 0 })] });
  assert.deepEqual([on(nearly, 20).people, on(nearly, 20).unclear], [200, 490]);

  // Two pages of one day are other visits, so each answer decides its own.
  const two = report(together(busyPage(20, '/recipes/soup', 500), busyPage(20, '/recipes/stew', 500, 0, {}, 1800)));
  const pages = ['soup', 'stew'].map((page) => two.crowds.find((entry) => entry.page === `/recipes/${page}`).id);
  const after = (...answers) => {
    const corrected = applyBotCorrections(two, answers.map((verdict, step) => ({ id: pages[step], verdict })));
    assertAddsUp(corrected);
    const entry = on(corrected, 20);
    return [entry.bots, entry.unclear, entry.people];
  };
  assert.deepEqual([after(), after('people'), after('people', 'people')], [[0, 1000, 200], [0, 500, 700], [0, 0, 1200]]);
  assert.deepEqual([after('bot'), after('bot', 'people'), after('bot', 'bot')], [[500, 500, 200], [500, 0, 700], [1000, 0, 200]]);
});

test('a script that is engaged and fades is not called people', () => {
  const found = report(together(...[900, 200, 80].map((visits, step) => busyPage(20 + step, '/recipes/soup', visits, visits))));
  assert.ok(found.crowds.length > 0);
  assert.ok(found.crowds.every((crowd) => crowd.verdict === 'unclear'));
});

test('a day that a page crawl filled does not count as one of the busy days of people around it', () => {
  // Classes of ten schools, each on its own page, so no single one explains the days.
  const classes = range(18, 22).flatMap((index) => range(1, 10).map((school) => source(index, `/lessons/${school}`, 40, { ...SCHOOL, sessionSourceMedium: `school${school}.example.com / referral` })));
  const found = pagesOnly([...classes, ...crawl(20, 600, ['es', 'de', 'recipes', 'foods'])]);
  assert.deepEqual(found.groups.map((group) => group.firstSeen), [day(20)]);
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

test('a rule names one exact screen and never a version, and counts every other visit with it', () => {
  const site = walker([20], 300);
  const { fix } = report(site).groups[0];
  assert.deepEqual(fix.conditions, { browsers: ['Chrome'], operatingSystems: ['Macintosh'], screens: ['1366x1366'] });
  assert.doesNotMatch(JSON.stringify(fix), /145/);
  assert.deepEqual([fix.catches, fix.sameScreen, fix.othersMatched], [300, 0, 0]);

  // The same screen on another system is counted, and the rule leaves it alone.
  // Rows that GA4 adds up can hide more, and the rule says how many.
  const beside = report(together(site, { devices: [device(5, 2, { ...SEARCH, screenResolution: '1366x1366' }), remainder(6, 70)] })).groups.find((group) => group.verdict === 'bot').fix;
  assert.deepEqual([beside.sameScreen, beside.othersMatched], [2, 0]);
  assert.match(beside.affected, /\b70\b/);

  // Other visitors with the same device, and there is no rule.
  const shared = report(together(site, { devices: [device(21, 30, { ...SQUARE, languageCode: 'fr-fr', browserVersion: FULL })] })).groups[0];
  assert.deepEqual([shared.verdict, shared.fix.othersMatched, shared.fix.conditions], ['bot', 30, null]);
  assert.match(shared.fix.affected, /30 visits/);
  // Visitors from a known source with its device are others too, also after a
  // person called the group a bot.
  const known = report(together(site, { devices: [squareBot(21, 30, SEARCH)] }));
  const named = applyBotCorrections(known, [{ id: known.groups[0].id, verdict: 'bot' }]).groups[0];
  assert.deepEqual([named.verdict, named.fix.othersMatched, named.fix.conditions], ['bot', 30, null]);
});

test('only a bot of high certainty gets a rule, and any other says why there is none', () => {
  const sites = {
    'still being counted': walker([LAST], 300, { provisional: 1 }),
    'a screen that people can have': walker([20], 300, { screenResolution: '1600x1600' }),
    'a phone screen without the iPhone that is none': eachItsPage(changing(20).filter((row) => row.operatingSystem !== 'iOS').flatMap((row) => [row, { ...row, browserVersion: '125.0.0.0' }, { ...row, browserVersion: '126.0.0.0' }])),
    unclear: { devices: [squareBot(20, 300)] },
    crawl: { devices: [remainder(20, 900)], sources: crawl(20, 900, ['es', 'de', 'recipes', 'foods']) },
  };
  for (const [name, site] of Object.entries(sites)) {
    const [group] = report(site).groups;
    assert.notEqual(group.certainty, 'high', name);
    assert.equal(group.fix.conditions, null, name);
    // Only the first one can get a rule by waiting, and the report says so.
    assert.equal(group.fix.ruleCanFollow, name === 'still being counted', name);
    assert.ok(group.fix.text.length > 0 && group.fix.affected.length > 0, name);
  }
});

test('a rule names only a browser and a system that the report has the names of', () => {
  const called = (over) => {
    const found = report(walker([20], 300, { screenResolution: '1280x9000', ...over }));
    return applyBotCorrections(found, [{ id: found.groups[0].id, verdict: 'bot' }]).groups[0];
  };
  const named = called({});
  assert.deepEqual([named.verdict, named.fix.conditions.browsers, named.fix.conditions.operatingSystems], ['bot', ['Chrome'], ['Macintosh']]);
  // Nobody can check for "Another browser" in a page's code.
  for (const over of [{ browser: 'Newname Browser' }, { operatingSystem: 'Newname System' }]) {
    const { verdict, fix } = called(over);
    assert.deepEqual([verdict, fix.conditions, fix.ruleCanFollow], ['bot', null, false]);
    assert.match(fix.text, /does not know the name of this browser or system/);
  }
});

test('a rule for a phone-size screen covers only the systems that cannot be a phone', () => {
  const { fix, visits } = report(eachItsPage(range(20, 23).flatMap((index) => changing(index)))).groups[0];
  assert.deepEqual(fix.conditions, { browsers: ['Chrome'], operatingSystems: ['Windows'], screens: ['375x812'] });
  assert.ok(fix.catches < visits / 2);
});

test('a rule that covers a part of a bot is judged by that part', () => {
  const fixedOn = day(14);
  const isRuled = (row) => row.operatingSystem === 'Windows';
  /** The bot of the test above, every day. The rule stops its Windows visits from `stops` on. */
  const site = (stops) => eachItsPage(everyDay.flatMap((index) => changing(index).filter((row) => index < stops || !isRuled(row))));
  const read = (stops) => report(site(stops));
  const after = (stops) => compareBotFix(read(stops), read(stops).groups[0].id, fixedOn);

  const works = after(15);
  assert.deepEqual([works.state, works.partly, works.before.visits, works.after.visits], ['gone', true, 14 * 40, 0]);
  assert.match(works.text, /^The rule matches 600 of its 5,080 visits, and only those are counted here\. .* and none since\. The others still come\.$/);
  // Some days late is still gone, on the day of the part and not of the whole bot.
  assert.equal(after(19).state, 'gone');
  assert.match(after(19).text, /It was last seen on Sep 19\. The others still come\.$/);
  const nothing = after(LAST + 1);
  assert.deepEqual([nothing.state, nothing.partly, nothing.after.visits], ['still-here', false, (LAST - 14) * 40]);

  // It names another system that no phone has: a wider rule can stop it again.
  const moved = report(eachItsPage(everyDay.flatMap((index) => changing(index).map((row) => (index > 14 && isRuled(row) ? { ...row, operatingSystem: 'Chrome OS' } : row)))));
  assert.deepEqual(moved.groups[0].fix.conditions.operatingSystems, ['Chrome OS', 'Windows']);
  assert.equal(compareBotFix(moved, moved.groups[0].id, fixedOn).state, 'still-here');

  // The rule does not ask where a visit comes from, so one with a source shows as
  // well that it does not work.
  const days = range(0, 59);
  const named = report({ days, ...together(walker(range(0, 54), 200), { devices: range(55, 59).map((index) => squareBot(index, 20, { sessionDefaultChannelGroup: 'Paid Social' })) }) });
  assert.deepEqual([named.groups[0].fix.catches, named.groups[0].visits], [55 * 200, 55 * 200 + 5 * 20]);
  assert.equal(compareBotFix(named, named.groups[0].id, day(54)).state, 'still-here');

  // Google Analytics leaves out rows nearly as large as these: nobody can see
  // whether the part still comes.
  const cut = report(together(site(15), { devices: everyDay.flatMap((index) => [remainder(index, 300), device(index, 25, { ...SEARCH, screenResolution: '1600x900' })]) }));
  assert.equal(compareBotFix(cut, cut.groups[0].id, fixedOn).state, 'unknown');

  // One that stops as a whole is not partly gone.
  const whole = report(eachItsPage(range(0, 14).flatMap((index) => changing(index))));
  assert.deepEqual([compareBotFix(whole, whole.groups[0].id, fixedOn).state, compareBotFix(whole, whole.groups[0].id, fixedOn).partly], ['gone', false]);
  // A rule for every visit needs no count of its own.
  assert.equal(report(walker(everyDay, 200)).groups[0].ruled, undefined);
});

test('a long history with many bots stays small enough to be stored, and keeps the largest', () => {
  const days = range(0, 379);
  const sizes = range(1, 15);
  const sites = sizes.map((size) => walker(days, 160 + size, { screenResolution: `${1300 + size}x${1300 + size}` }));
  const found = report({ days, devices: [...sites.flatMap((site) => site.devices), squareBot(379, 300)] });
  assert.ok(Buffer.byteLength(JSON.stringify(found)) < 600_000);
  const [short, ...long] = found.groups.toReversed();
  assert.ok(long.length >= 5);
  assert.equal(found.groups.length + found.groupsNotListed.groups, sizes.length + 1);
  assert.deepEqual(long.toReversed().map((group) => group.visits), sizes.toReversed().slice(0, long.length).map((size) => (160 + size) * days.length));
  // A large one that does not fit takes no row from a small one that does.
  assert.equal(short.visits, 300);
  // The days count those without a row too.
  const all = 300 + days.length * sizes.reduce((total, size) => total + 160 + size, 0);
  assert.equal(found.days.reduce((total, one) => total + one.bots + one.unclear, 0), all);
  assert.equal(found.groupsNotListed.visits, all - found.groups.reduce((total, group) => total + group.visits, 0));


  // What Google Analytics names in a row gets only the room that the rows leave.
  const phones = ['360x640', '360x800', '375x667', '375x812', '390x844', '393x852', '412x915', '414x896', '428x926', '430x932'].flatMap((screenResolution) => days.flatMap((index) => changing(index, { screenResolution })));
  const named = report({ days, devices: phones });
  const bytes = Buffer.byteLength(JSON.stringify([named.days, named.groups, named.crowds]));
  assert.ok(bytes > 490_000 && bytes < 501_000, `${bytes} bytes`);
  const kinds = named.groups.map((group) => group.kinds.length);
  assert.deepEqual([kinds[0], kinds.at(-1), kinds], [5, 0, kinds.toSorted((left, right) => right - left)]);
});

test('a bot that stops after a fix is gone, and not before enough days are counted', () => {
  const until = (last) => report(walker(range(0, last), 60));
  const gone = until(20);
  const [{ id }] = gone.groups;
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

test('a bot that comes back after quiet weeks is not called gone', () => {
  const sent = (last, size = 1000) => report({ devices: [...range(0, 3).map((index) => squareBot(index, 1000)), squareBot(last, size)] });
  const { id } = sent(LAST).groups[0];
  const back = compareBotFix(sent(LAST), id, day(4));
  assert.equal(back.state, 'still-here');
  // On average it is under the limit: 1,000 visits in 23 days, of 1,000 a day before.
  assert.deepEqual([back.after.visits, back.after.days], [1000, 23]);
  assert.match(back.text, /^It came back: about 200 visits a day on the newest 5 counted days\. Before the fix it made about 1,000 visits a day\.$/);
  // A page that was open before the fix still sends a few.
  assert.equal(compareBotFix(sent(LAST, 200), id, day(4)).state, 'gone');
});

test('a bot that needs some days to stop after a fix is gone once its status says so', () => {
  const found = report({ devices: range(0, 12).map((index) => squareBot(index, 1000)) });
  const until = (last) => compareBotFix(report({ days: range(0, last), devices: range(0, 12).map((index) => squareBot(index, 1000)) }), found.groups[0].id, day(9));
  assert.equal(until(16).state, 'still-here');
  assert.equal(until(17).state, 'gone');
  const lastDay = new Date(day(12)).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  assert.equal(until(LAST).text, `It made about 1,000 visits a day before the fix. It was last seen on ${lastDay}.`);
});

test('days still being counted, or cut, cannot prove that a bot is gone', () => {
  for (const mark of [{ provisional: 1 }, { provider_truncated: true }]) {
    const site = walker(range(0, 20), 60);
    const found = detectBots(new Map([
      ['ga4-visitor-devices', [...ordinaryDevices(range(0, 22)), ...site.devices, ...ordinaryDevices([23, 24, 25]).map((row) => ({ ...row, ...mark }))]],
      ['ga4-visitor-landings', site.landings],
    ]));
    assert.equal(found.groups[0].status.state, 'quiet');
    const result = compareBotFix(found, found.groups[0].id, day(20));
    assert.equal(result.state, 'too-early');
    assert.deepEqual(result.provisionalDates, mark.provisional ? [day(23), day(24), day(25)] : []);
  }
});

test('days on which the device report lacks many visits cannot show that a bot is gone', () => {
  const since = (missing, last = 20) => report({
    days: range(0, last), devices: [squareBot(13, 1000)], sources: missing.map((index) => source(index, '/lessons/plants', 10_000, SCHOOL)),
  });
  const gone = since([]).groups[0];
  assert.equal(gone.status.state, 'gone');
  const found = since(range(14, 20));
  assert.ok(range(14, 20).every((index) => on(found, index).truncated));
  assert.deepEqual([found.groups[0].id, found.groups[0].verdict, found.groups[0].visits], [gone.id, gone.verdict, gone.visits]);
  assert.equal(found.groups[0].status.state, 'quiet');
  // Nobody counts these days any more.
  assert.match(found.groups[0].status.text, /^Last seen on Sep 14\. Visits are missing from the reports of the days since/);
  // Whole days count, also between the others: five of them are enough.
  assert.equal(since([14, 16, 18]).groups[0].status.state, 'quiet');
  assert.equal(since([14, 16]).groups[0].status.state, 'gone');
});

test('the status and the check after a fix call a bot gone on the same day', () => {
  for (const came of [range(8, 14), [2, 5, 8, 11, 14], [0, 6, 7, 14]]) {
    const states = range(15, LAST).map((last) => {
      const found = report({ days: range(0, last), devices: came.map((index) => squareBot(index, 60)) });
      const [group] = found.groups;
      return [group.status.state === 'gone', compareBotFix(found, group.id, day(14)).state === 'gone'];
    });
    assert.deepEqual(states.map(([status]) => status), states.map(([, fixed]) => fixed), came.join());
    assert.equal(states.at(0)[0], false);
  }
});

test('where the device report ends before the page report, nobody is "seen on the newest day"', () => {
  const site = walker(range(15, 20), 60);
  const found = (last) => detectBots(new Map([
    ['ga4-visitor-devices', [...ordinaryDevices(range(0, 20)), ...site.devices]], ['ga4-visitor-landings', site.landings],
    ['ga4-landing-page-acquisition', ordinarySources(range(0, last))],
  ])).groups[0].status;
  assert.deepEqual(found(20), { state: 'active', text: 'Seen on the newest day.' });
  assert.equal(found(LAST).state, 'unknown');
  assert.match(found(LAST).text, /Sep 21, the newest day in the device report/);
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

test('visits from a known source are part of the bot only if no part of them reads', () => {
  const searched = (version, sessions, over = {}) => squareBot(20, sessions, { ...SEARCH, browserVersion: version, ...over });
  const split = (...devices) => {
    const found = report(together(walker([20], 12_000), { devices }));
    assertAddsUp(found);
    const [group] = found.groups;
    assert.deepEqual([found.groups.length, group.verdict, group.certainty, group.visits], [1, 'bot', 'high', 12_120]);
    // A rule is for the visits without a source, and says how many others it would leave out.
    assert.deepEqual([group.fix.catches, group.fix.othersMatched], [12_000, 120]);
    assert.equal(group.days[0].unclear, on(found, 20).unclear);
    return [on(found, 20).bots, on(found, 20).unclear];
  };
  assert.deepEqual(split(searched('145.0.0.0', 120)), [12_120, 0]);
  // Of 20 visits with another version 6 stayed, and together they opened 26 pages.
  assert.deepEqual(split(searched('145.0.0.0', 100), searched('146.0.0.0', 20, { engagedSessions: 6, screenPageViews: 26 })), [12_000, 120]);
});

// ---------------------------------------------------------------------------
// A person's word
// ---------------------------------------------------------------------------

test('a correction moves every number, and leaving it out is the undo', () => {
  const found = report(together(walker([20], 300), { devices: [squareBot(20, 3, SEARCH)] }));
  const before = structuredClone(found);
  const [group] = found.groups;
  assert.deepEqual([on(found, 20).bots, on(found, 20).unclear], [300, 3]);

  const people = applyBotCorrections(found, [{ id: group.id, verdict: 'people' }]);
  assert.deepEqual([on(people, 20).bots, on(people, 20).unclear, on(people, 20).people], [0, 0, 503]);
  assert.equal(summarizeBotReport(people, day(0), day(LAST)).state, 'no-bots-found');
  assert.deepEqual(people.groups[0].corrected, { from: 'bot' });
  assert.deepEqual(people.notes.filter((note) => note.kind === 'bot-burst'), []);
  assertAddsUp(people);

  // "This is a bot" is said of the whole group, also when Notice agrees.
  const bot = applyBotCorrections(found, [{ id: group.id, verdict: 'bot' }]);
  assert.deepEqual([on(bot, 20).bots, on(bot, 20).unclear, on(bot, 20).people], [303, 0, 200]);
  assert.deepEqual(found, before);
  assert.equal(applyBotCorrections(found, []), found);
});

/** The answer as the server keeps it: with what the group looked like then. */
const answered = (found, id, verdict) => ({ id, verdict, mark: botMark(found, id, verdict) });

test('"These are real people" goes on when more come, when they are updated and when a few come later', () => {
  const school = range(5, 9).map((index) => oldBrowser(index, 60, { engagedSessions: 10 }));
  const then = report({ devices: school });
  const [{ id }] = then.groups;
  const word = answered(then, id, 'people');
  const later = {
    'as before': [70, { engagedSessions: 9 }],
    'ten times as many': [600, { engagedSessions: 100 }],
    'an older browser': [60, { browserVersion: '112.0.5615.49', engagedSessions: 10 }],
    'a newer browser': [60, { browserVersion: '139.0.7258.66', engagedSessions: 10 }],
    'hardly anybody stays, as before': [60, {}],
  };
  for (const [name, [visits, over]] of Object.entries(later)) {
    const found = applyBotCorrections(report({ devices: [...school, ...range(12, 16).map((index) => oldBrowser(index, visits, over))] }), [word]);
    assert.deepEqual(found.groups.map((group) => [group.verdict, group.corrected, group.outdatedCorrection]), [['people', { from: 'unclear' }, undefined]], name);
    assert.deepEqual([on(found, 14).people, on(found, 14).unclear], [200 + visits, 0], name);
  }
  // The first days leave the report and nothing new came: still the same answer.
  assert.equal(applyBotCorrections(report({ devices: school.slice(2) }), [word]).groups[0].verdict, 'people');
});

test('"These are real people" goes on under another id, and not for somebody who comes weeks later', () => {
  const school = range(5, 9).map((index) => oldBrowser(index, 60));
  const then = report({ devices: school });
  const people = answered(then, then.groups[0].id, 'people');
  const bot = answered(then, then.groups[0].id, 'bot');
  // Now the same computers hide their version, which is another group.
  const site = (from) => report({ devices: [...school, ...range(from, from + 4).map((index) => oldBrowser(index, 60, { browserVersion: '148.0.0.0' }))] });
  const judged = (found) => found.groups.map((group) => [group.id.split(':').at(-1), group.verdict, group.answeredAs]).sort();
  assert.deepEqual(judged(applyBotCorrections(site(12), [people])), [['old-version', 'people', people.id], ['short-version', 'people', people.id]]);
  assert.deepEqual(judged(applyBotCorrections(site(20), [people])), [['old-version', 'people', people.id], ['short-version', 'unclear', undefined]]);
  // "This is a bot" never reaches visitors under an id that nobody judged.
  assert.deepEqual(judged(applyBotCorrections(site(12), [bot])), [['old-version', 'bot', bot.id], ['short-version', 'unclear', undefined]]);

  // Notice itself calls such a later visitor a bot, as it would without an answer.
  const early = report(walker([5], 300));
  const again = report(walker([20], 320));
  const long = answered(early, early.groups[0].id, 'people');
  assert.equal(on(applyBotCorrections(again, [{ ...long, id: `${long.id}:old-version` }]), 20).bots, 320);

  // A class on one system, and then on three with the same screen.
  const phoneView = (systems, versions) => (index) => systems.flatMap((operatingSystem) => versions.map((version) =>
    device(index, 20, { operatingSystem, screenResolution: '390x844', browserVersion: `${version}.0.0.0`, ...unread(20) })));
  const first = range(5, 9).flatMap(phoneView(['Windows'], [120, 121, 122]));
  const named = report({ devices: first });
  const cleared = answered(named, named.groups[0].id, 'people');
  const more = report({ devices: [...first, ...range(10, 14).flatMap(phoneView(['Windows', 'Macintosh', 'Linux'], [120, 121, 122]))] });
  const all = more.groups.find((group) => group.id.endsWith(':many-systems'));
  // The row of all three has visits with systems that nobody was asked about.
  const read = (words) => { const found = applyBotCorrections(more, words); return [7, 12].map((index) => [on(found, index).people, on(found, index).unclear]); };
  assert.deepEqual(read([cleared]), [[260, 0], [260, 120]]);
  assert.deepEqual(read([cleared, answered(more, all.id, 'people')]), [[260, 0], [380, 0]]);
});

test('"These are real people" about one device never clears a bot that the person saw beside it', () => {
  // A newsletter without a source, opened on the phone that the bot pretends to be.
  const readers = [18, 19].map((index) => device(index, 90, { browser: 'Chrome', operatingSystem: 'iOS', screenResolution: '375x812', ...unread(90) }));
  const site = (days, more = []) => report(eachItsPage([...days.flatMap((index) => changing(index)), ...more]));
  const then = site(range(5, 19), readers);
  const [bot, others] = then.groups;
  assert.deepEqual([bot.verdict, others.verdict, others.visits], ['bot', 'unclear', 180]);
  const word = answered(then, others.id, 'people');
  // The bot names this phone too, 40 times on each of the two days.
  assert.deepEqual(word.mark.beside, [{ code: botCode(bot.id), kind: others.kinds[0].code, shown: [40, 40] }]);
  const now = applyBotCorrections(then, [word]);
  assert.deepEqual(now.groups.map((group) => [group.verdict, group.visits]), [['bot', bot.visits], ['people', 180]]);
  assert.equal(on(now, 18).people, on(then, 18).people + 90);
  // Also when those readers are no longer in the report.
  const alone = site(range(5, 24));
  assert.deepEqual(applyBotCorrections(alone, [word]), alone);
});

// ---------------------------------------------------------------------------
// Campaigns
// ---------------------------------------------------------------------------

/** Readers from ten sites on twenty pages, so that only the day stands out. */
const manyReaders = (index, perPage) => range(1, 20).map((page) => busyPage(index, `/guides/${page}`, perPage, 30, { ...SCHOOL, sessionSourceMedium: `school${page % 10}.example.com / referral` }, 1700 + page * 8));
const rows = (found) => [...found.groups, ...found.crowds].map((item) => [item.kind, item.name ?? item.title, item.visits]);
const split = (found, index) => ['bots', 'unclear', 'people'].map((place) => on(found, index)[place]);

test('a campaign in which nobody stays is one row, and an answer decides its visits and no reader', () => {
  const found = report(together(...range(18, 20).map((index) => campaign(index, 800, 40))));
  assert.deepEqual(rows(found), [['campaign', 'Visits from network.example.org that read nothing', 2400]]);
  const [{ id, evidence, missing, fix, technical }] = found.groups;
  assert.ok(evidence.some(({ text }) => text === 'They used 8 kinds of device.') && technical.screens.length > 0);
  assert.ok(missing.some((text) => text.startsWith('Anybody can name this source')));
  assert.equal(fix.conditions, null);
  assert.deepEqual(['none', 'bot', 'people'].map((verdict) => split(applyBotCorrections(found, verdict === 'none' ? [] : [answered(found, id, verdict)]), 19)),
    [[0, 800, 200], [800, 0, 200], [0, 0, 1000]]);
  // Once a person called it a bot, it makes a burst like any other.
  const called = applyBotCorrections(found, [answered(found, id, 'bot')]);
  assert.ok(called.notes.some((note) => note.kind === 'bot-burst' && note.alert && note.date === day(18) && note.to === day(20)));

  // The busy days keep their sentence on the chart, and it leads to the row.
  assert.deepEqual(found.notes.map((note) => [note.kind, note.date, note.to, note.ref]), [['crowd', day(18), day(20), id]]);

  // A few visits without a source on a page of the campaign are usual ones.
  const offer = [source(20, '/offer', 800, { engagedSessions: 0, ...FROM_AD }), source(20, '/offer', 15, { engagedSessions: 0 })];
  for (const [devices, unclear, people] of [
    [[...campaign(20, 800).devices, device(20, 15)], 800, 215],
    [[device(20, 800, { ...NO_DEVICE, ...FROM_AD }), device(20, 15, NO_DEVICE)], 0, 200],
  ]) {
    const few = report({ devices, sources: offer });
    assert.deepEqual([rows(few).map(([kind, , visits]) => [kind, visits]), split(few, 20)], [[['campaign', 800]], [0, unclear, people]]);
  }
  // Readers who came on the same day are another matter. The card has only them,
  // and not the 300 who come from the same ad every day.
  const loyal = { devices: everyDay.map((index) => device(index, 300, FROM_AD)), sources: everyDay.map((index) => source(index, '/offer/1', 300, FROM_AD)) };
  const mixed = report(together(loyal, campaign(20, 800), ...manyReaders(20, 45)));
  assert.deepEqual(rows(mixed), [['campaign', 'Visits from network.example.org that read nothing', 800], ['busy-days', 'Busy day, Sep 21', 900]]);
  assert.match(mixed.crowds[0].evidence.find((item) => item.sign === 'in-other-rows').text, /^800 more visits on top of the usual number have rows of their own\./);

  // Sources with a handful of visits each are one row, named after their channel.
  const small = range(1, 10).map((site) => campaign(20, 80, 0, { sessionDefaultChannelGroup: 'Referral', sessionSourceMedium: `site${site}.example.com / referral` }));
  assert.deepEqual(rows(report(together(...small))), [['campaign', 'Visits from Referral that read nothing', 800]]);
});

test('an answer about busy days of a source decides them when they turn out to be a campaign, and no other days', () => {
  const then = report(campaign(20, 800, 480));
  assert.deepEqual(rows(then), [['source', 'Many visits from network.example.org, Sep 21', 800]]);
  const word = answered(then, then.crowds[0].id, 'bot');
  // By the final numbers nobody had stayed, and days later the campaign runs again.
  const later = report(together(campaign(20, 800), campaign(24, 400)));
  const earlier = applyBotCorrections(report(together(campaign(17, 400), campaign(20, 800))), [word]);
  assert.deepEqual([split(earlier, 17), split(earlier, 20)], [[0, 400, 200], [800, 0, 200]]);
  const people = applyBotCorrections(report(together(campaign(17, 10), campaign(20, 800))), [{ ...word, verdict: 'people' }]);
  assert.deepEqual([people.groups[0].verdict, people.groups[0].earlierAnswers, split(people, 17)], ['unclear', [{ id: word.id, verdict: 'people', visits: 800 }], [0, 10, 200]]);
  const now = applyBotCorrections(later, [word]);
  assert.deepEqual([now.groups[0].kind, now.groups[0].verdict, now.groups[0].earlierAnswers], ['campaign', 'unclear', [{ id: word.id, verdict: 'bot', visits: 800 }]]);
  assert.deepEqual([split(now, 20), split(now, 24)], [[800, 0, 200], [0, 400, 200]]);
  // Without other days the row is what the person said, and Undo finds their answer.
  const only = applyBotCorrections(report(campaign(20, 800)), [word]).groups[0];
  assert.deepEqual([only.verdict, only.answeredAs, only.earlierAnswers, only.outdatedCorrection], ['bot', word.id, undefined, undefined]);
  // Visits without a device that the answer leaves out are no part of the burst.
  const own = report(campaign(20, 800));
  const unknown = applyBotCorrections(report(together(campaign(20, 800), { ...campaign(21, 400), devices: [device(21, 400, { ...NO_DEVICE, ...FROM_AD })] })), [answered(own, own.groups[0].id, 'bot')]);
  assert.deepEqual(unknown.groups[0].days.map(({ visits, unclear, notChecked }) => [visits, unclear, notChecked]), [[800, 0, undefined], [400, 0, 400]]);
  assert.deepEqual(unknown.notes.filter((note) => note.kind === 'bot-burst').map((note) => [note.date, note.to]), [[day(20), day(20)]]);
  // The other way around it is the same source on the same day, and as many visits.
  const [back, grown] = [then, report(campaign(20, 900, 480))].map((found) => applyBotCorrections(found, [answered(own, own.groups[0].id, 'bot')]));
  assert.deepEqual([back.crowds[0].verdict, back.crowds[0].answeredAs, split(back, 20)], ['bot', 'campaign:network.example.org', [800, 0, 200]]);
  assert.deepEqual([grown.crowds[0].verdict, grown.crowds[0].earlierAnswers, split(grown, 20)], ['people', [{ id: 'campaign:network.example.org', verdict: 'bot', visits: 800 }], [800, 0, 300]]);
  // While the page was open, one turned into the other.
  assert.deepEqual(botAnswer(then, later, then.crowds[0].id, 'bot'), { refused: 'changed' });
});

const link = (channel, site) => ({ sessionDefaultChannelGroup: channel, sessionSourceMedium: `${site}.example.net / ${channel.toLowerCase()}` });
const MAIL = link('Email', 'newsletter');
const CLUB = link('Referral', 'club');
/** The same on one phone, as the visits from a small site come. */
const onePhone = (index, visits, from) => ({
  devices: [device(index, visits, { operatingSystem: 'Android', screenResolution: '412x915', ...unread(visits), ...from })], sources: [source(index, '/event', visits, { engagedSessions: 0, ...from })],
});
/** Small sites whose visits share the row of their channel, 40 from each. */
const smallSites = (index, name, count) => together(...range(1, count).map((site) => onePhone(index, 40, link('Referral', `${name}-${site}`))));

test('"This is a bot" about a campaign never reaches people who come later under its name', () => {
  const clubMail = [onePhone(1, 80, CLUB), onePhone(12, 40, CLUB)];
  const withoutFirstDays = range(2, LAST);
  // Each is what the person saw, the report of a later morning, and the bots and
  // the unclear visits that its days then have.
  const examples = {
    'mail scanners, then the readers of the newsletter': [
      [campaign(20, 480, 0, MAIL)], everyDay, [campaign(21, 400, 0, MAIL), campaign(22, 280, 0, MAIL), campaign(23, 160, 0, MAIL)],
      { 20: [480, 0], 21: [0, 400], 22: [0, 280], 23: [0, 160] }],
    'fake clicks that name a network, then a real post there': [
      range(18, 20).map((index) => campaign(index, 400)), everyDay, [campaign(23, 720, 0, { ...FROM_AD, sessionDefaultChannelGroup: 'Organic Social' }), campaign(24, 480)],
      { 18: [400, 0], 20: [400, 0], 23: [0, 720], 24: [0, 480] }],
    'small spam sites, then links from other small sites': [
      [smallSites(20, 'spam', 6)], everyDay, range(22, 26).map((index) => smallSites(index, `blog-${index}`, 1)),
      { 20: [240, 0], 22: [0, 40], 26: [0, 40] }],
    'a club mail that loses its own row, between two days of spam': [
      [...clubMail, smallSites(11, 'spam', 3), smallSites(14, 'spam', 3)], withoutFirstDays, [],
      { 11: [120, 0], 12: [0, 40], 14: [120, 0] }],
    'a club mail that loses its own row, on a day of spam': [
      [...clubMail, smallSites(12, 'spam', 6)], withoutFirstDays, [],
      { 12: [240, 40] }],
  };
  for (const [name, [seen, days, more, expected]] of Object.entries(examples)) {
    const then = report(together(...seen));
    const shown = then.groups.find((group) => group.id !== 'campaign:club.example.net');
    const word = answered(then, shown.id, 'bot');
    const inReport = (part) => Object.fromEntries(Object.entries(part).map(([kind, list]) => [kind, list.filter((row) => days.some((index) => row.report_date === day(index)))]));
    const later = report({ days, ...inReport(together(...seen, ...more)) });
    const now = applyBotCorrections(later, [word]);
    for (const [index, parts] of Object.entries(expected)) {
      assert.deepEqual([on(now, Number(index)).bots, on(now, Number(index)).unclear, on(now, Number(index)).people], [...parts, 200], `${name}, day ${index}`);
    }
    assertAddsUp(now);
    const row = now.groups.find((group) => group.id === shown.id);
    const [[from], open] = [Object.entries(expected).find(([, [, unclear]]) => unclear > 0), later.groups.find((group) => group.id === shown.id).visits - shown.visits];
    assert.deepEqual([row.verdict, row.outdatedCorrection], ['bot', { verdict: 'bot', from: day(Number(from)), visits: open }], name);
    // Answered again, the row has no visits left out.
    const again = applyBotCorrections(later, [answered(later, shown.id, 'bot')]);
    assert.deepEqual([again.groups.find((group) => group.id === shown.id).outdatedCorrection, summarizeBotReport(again, day(0), day(LAST)).bots], [undefined, shown.visits + open], name);
  }
});

test('"a bot" about a row without a device decides what a day had then, also when the day grows or others fill a gap', () => {
  const soup = (index, visits) => busyPage(index, '/recipes/soup', visits, visits / 2);
  const pages = (index, count) => ({ sources: crawl(index, count, ['es'], { engagedSessions: 0 }).map((row) => ({ ...row, landingPage: `${row.landingPage}-${index}` })), devices: [remainder(index, count)] });
  for (const [kind, make, id] of [['campaign', campaign, 'campaign:network.example.org'], ['page', soup], ['page-crawl', pages]]) {
    const then = report(together(make(18, 400), make(20, 400)));
    const row = [...then.groups, ...then.crowds].find((item) => item.kind === kind && (!id || item.id === id));
    assert.ok(row, kind);
    const word = answered(then, row.id, 'bot');
    const seen = new Map(row.days.map((entry) => [entry.date, entry.visits ?? entry.extra]));
    const now = applyBotCorrections(report(together(make(17, 400), make(18, 400), make(19, 400), make(20, 600), make(21, 400))), [word]);
    assertAddsUp(now);
    for (const index of range(15, 23)) assert.ok(on(now, index).bots <= (seen.get(day(index)) ?? 0), `${kind}, day ${index}: ${on(now, index).bots} bots, ${seen.get(day(index))} seen`);
    if (kind !== 'campaign') continue;
    assert.deepEqual([17, 18, 19, 20, 21].map((index) => split(now, index)), [[0, 400, 200], [400, 0, 200], [0, 400, 200], [400, 200, 200], [0, 400, 200]]);
    assert.deepEqual(now.groups[0].outdatedCorrection, { verdict: 'bot', from: day(17), visits: 1400 });
  }
});

test('a few visits more on a busy day are not decided, and nobody is asked about them', () => {
  const site = (visits) => report(busyPage(20, '/recipes/soup', visits, 150));
  const then = site(400);
  const word = answered(then, then.crowds[0].id, 'bot');
  const after = (visits) => { const now = applyBotCorrections(site(visits), [word]); return [split(now, 20), now.crowds[0].outdatedCorrection]; };
  assert.deepEqual(after(410), [[400, 0, 210], undefined]);
  assert.deepEqual(after(450), [[400, 0, 250], { verdict: 'bot', from: day(20), visits: 50 }]);
  assert.deepEqual(after(350), [[350, 0, 200], undefined]);
  // What is left counts as before, as people first: nobody knows which visits it is.
  const grown = site(450);
  const direct = { visits: 450, engaged: 150 };
  Object.assign(grown.crowds[0], { direct, days: [{ ...grown.crowds[0].days[0], unclear: 300 }] });
  Object.assign(on(grown, 20), { unclear: 300, people: 350 });
  const now = applyBotCorrections(grown, [word]);
  assertAddsUp(now);
  assert.deepEqual([split(now, 20), now.crowds[0].days[0].unclear, now.crowds[0].direct], [[400, 0, 250], undefined, { visits: 400, engaged: null }]);
  const same = structuredClone(grown);
  assert.deepEqual(applyBotCorrections(same, [answered(same, word.id, 'bot')]).crowds[0].direct, direct);
});

test('"a bot" whose note is missing or damaged decides nothing, whatever it is about', () => {
  const found = report(together(campaign(20, 480), { devices: [unreadClass(5), ...range(8, 12).map((index) => squareBot(index, 100, { browserVersion: FULL }))] }));
  const read = (id, note) => botCorrections([{ kind: 'finding', key: botDecisionKey(id), status: 'marked', ...(note === undefined ? {} : { note }) }]);
  const rowsToTry = [['campaign:network.example.org', 480], ...found.groups.filter((group) => group.kind === 'device').map((group) => [group.id, group.visits])];
  assert.equal(rowsToTry.length, 3);
  for (const [id, visits] of rowsToTry) {
    const { mark } = botAnswer(found, found, id, 'bot');
    const whole = botMarkNote(mark);
    const counted = (note) => { const now = applyBotCorrections(found, read(id, note)); return [summarizeBotReport(now, day(0), day(LAST)).bots, now.groups.find((group) => group.id === id).outdatedCorrection?.visits]; };
    assert.deepEqual(counted(whole), [visits, undefined], id);
    // An answer that is not saved yet is about the report on the page.
    assert.deepEqual(counted(undefined), [visits, undefined], id);
    const { check, ...kept } = JSON.parse(whole.slice('seen as '.length));
    assert.equal(typeof check, 'string');
    const damaged = [
      null, '', 'my own words', `seen as ${JSON.stringify(kept)}`, `seen as ${JSON.stringify({ ...kept, from: day(0), check })}`, 'seen as null', 'seen as 7',
      // Cut anywhere, or with one other character or two in the wrong order anywhere.
      ...range(0, whole.length - 2).filter((at) => whole[at] !== whole[at + 1]).map((at) => `${whole.slice(0, at)}${whole[at + 1]}${whole[at]}${whole.slice(at + 2)}`),
      ...range(0, whole.length - 1).flatMap((at) => [whole.slice(0, at), ...['7', 'z'].filter((sign) => sign !== whole[at]).map((sign) => `${whole.slice(0, at)}${sign}${whole.slice(at + 1)}`)]),
      // Whole notes with numbers that no row has, or without a day to count them from.
      ...(mark.shown ? [[-1], [0.5], [1e13], [Number.NaN]].map((shown) => botMarkNote({ ...mark, shown })) : []),
      ...(mark.shown ? ['yesterday', '2026-13-45'].map((to) => botMarkNote({ ...mark, to })) : []),
    ];
    // The person is asked again.
    for (const note of damaged) assert.deepEqual(counted(note), [0, visits], `${id}: ${note}`);
    // "Real people" calls nobody a bot, so it holds without a note.
    const people = applyBotCorrections(found, [{ id, verdict: 'people', mark: null }]).groups.find((group) => group.id === id);
    assert.deepEqual([people.verdict, people.outdatedCorrection], ['people', undefined], id);
  }
});

/** Takes an answer through the store. */
const store = (then, id, verdict, change = (mark) => mark) => {
  const note = botMarkNote(change(botAnswer(then, then, id, verdict).mark));
  assert.ok(note.length <= 2000, `${note.length} characters`);
  return botCorrections([{ kind: 'finding', key: botDecisionKey(id), status: verdict === 'bot' ? 'marked' : 'dismissed', note }])[0];
};

test('the longest row that a report can have fits into the note, and a larger one covers fewer days and never more', () => {
  // 400 days are the most that a report reads.
  const days = range(0, 399);
  const found = report({ days, ...together(...days.map((index) => campaign(index, 40_000))) });
  const [ad] = found.groups;
  assert.deepEqual([ad.kind, ad.days.length], ['campaign', 400]);
  const { mark } = botAnswer(found, found, ad.id, 'bot');
  const word = store(found, ad.id, 'bot');
  assert.deepEqual(word.mark, mark);
  const all = applyBotCorrections(found, [word]);
  assert.deepEqual([all.groups[0].outdatedCorrection, summarizeBotReport(all, day(0), day(399)).bots], [undefined, 16_000_000]);

  // Ten million visits a day need more characters than there are.
  const millions = mark.shown.map((_, index) => 10_000_000 + index);
  const large = store(found, ad.id, 'bot', (whole) => ({ ...whole, shown: millions }));
  const kept = large.mark.shown.length;
  assert.ok(kept > 200 && kept < 400, `${kept} days`);
  assert.deepEqual(large.mark.shown, millions.slice(-kept));
  const now = applyBotCorrections(found, [large]);
  assert.deepEqual([399, 400 - kept, 399 - kept, 0].map((index) => on(now, index).bots), [40_000, 40_000, 0, 0]);
  // The row says so. It has fewer visits than the answer, so a new one has room for all.
  assert.deepEqual(now.groups[0].outdatedCorrection, { verdict: 'bot', from: day(0), visits: (400 - kept) * 40_000 });
  // Whom the person called people are people on every day, with any number of visits.
  const cleared = applyBotCorrections(found, [store(found, ad.id, 'people', (whole) => ({ ...whole, shown: millions }))]);
  assert.deepEqual([cleared.groups[0].outdatedCorrection, split(cleared, 0)], [undefined, [0, 0, 40_200]]);
});

test('an answer about a row with too many names covers those with a number, and "real people" all of its own row', () => {
  // The most kinds and days that a row can have, and eight visits a day without a name.
  const days = range(0, 399);
  const series = range(1, 60).map((kind) => days.map((index) => ((index + kind) % 7 === 0 ? 0 : 1000 + kind * 90 + index)));
  const visitsOn = (index) => 8 + series.reduce((sum, visits) => sum + visits[index], 0);
  const code = (kind) => botCode(`source:site-${kind}.example.net`);
  const empty = report({ days });
  const shape = (row, kinds = series.map((visits, at) => ({ code: code(at + 1), visits: writeBotSeries(visits) }))) => ({ ...empty,
    days: empty.days.map((entry, index) => ({ ...entry, visits: entry.visits + visitsOn(index), unclear: visitsOn(index) })),
    groups: [{ ...row, verdict: 'unclear', visits: days.reduce((sum, index) => sum + visitsOn(index), 0), days: days.map((index) => ({ date: day(index), visits: visitsOn(index), unclear: 0, engaged: 0, version: null, spread: null })), kinds }] });
  const [small, screen] = [report(smallSites(20, 'site', 6)), phoneScreen({ windows: 60, android: 32, ios: 16 })].map(({ groups: [row] }) => shape(row));
  assert.deepEqual([small, screen].map(({ groups: [row] }) => row.id), ['campaign-of-channel:referral', 'device:chrome:375x812:many-systems']);
  for (const then of [small, screen]) for (const verdict of ['bot', 'people']) {
    const [{ id, visits }] = then.groups;
    const word = store(then, id, verdict);
    const corrected = applyBotCorrections(then, [word]);
    assertAddsUp(corrected);
    const [row] = corrected.groups;
    const { shown, rest, unnamed, kinds } = word.mark;
    assert.deepEqual([kinds.length, kinds.some((kind) => kind.shown), unnamed], [60, false, 3200]);
    const total = (list) => list.reduce((sum, count) => sum + count, 0);
    // A screen that ordinary readers do not have needs no numbers.
    const isEach = then === small && verdict === 'bot';
    assert.deepEqual([row.verdict, row.onlyHere, row.earlierAnswers], [verdict, unnamed + (isEach ? 0 : total(shown) - total(rest)), undefined], `${id}, ${verdict}`);
    assert.ok(row.onlyHere <= visits);
    // Of the others, the oldest days have no room, and a new answer would have none either.
    const kept = then === screen && verdict === 'bot' ? 400 : word.mark.shown.length;
    assert.ok(kept > 100, `${kept} days`);
    const summary = summarizeBotReport(corrected, day(400 - kept), day(399));
    // Nobody knows how many visits of each small site the person called a bot.
    if (isEach) assert.deepEqual([summary.bots, summary.unclear], [8 * kept, total(shown) - 8 * kept]);
    else assert.deepEqual([summary.unclear, summary[verdict === 'bot' ? 'bots' : 'people'] > 0], [0, true]);
    const left = isEach ? visits - 8 * kept : 8 * (400 - kept);
    assert.deepEqual(row.outdatedCorrection, left === 0 ? undefined : { verdict, from: day(0), visits: left, noRoom: left });
    // The page says the same before the store has the answer.
    assert.deepEqual(applyBotCorrections(then, [{ id, verdict }]), corrected);
  }

  // On few days there is room for some of the names. Later one source has its own row.
  const few = range(392, 399);
  const part = { ...small, days: small.days.slice(392), groups: [{ ...small.groups[0], visits: few.reduce((sum, index) => sum + visitsOn(index), 0), days: small.groups[0].days.slice(392), kinds: series.map((visits, at) => ({ code: code(at + 1), visits: writeBotSeries(visits.slice(392)) })) }] };
  const [{ id }] = part.groups;
  for (const verdict of ['bot', 'people']) {
    const word = store(part, id, verdict);
    const named = new Set(word.mark.kinds.filter((kind) => kind.shown).map((kind) => kind.code));
    assert.equal(word.mark.kinds.length, 60);
    const [known, unknown] = [range(1, 60).find((kind) => named.has(code(kind))), range(1, 60).find((kind) => !named.has(code(kind)))];
    assert.ok(known && (unknown || verdict === 'people'), `${named.size} names`);
    for (const kind of [known, unknown].filter(Boolean)) {
      const alone = series[kind - 1].slice(392);
      const own = { ...part.groups[0], id: `campaign:site-${kind}.example.net`, visits: alone.reduce((sum, visits) => sum + visits, 0), days: part.groups[0].days.map((entry, at) => ({ ...entry, visits: alone[at] })), kinds: [{ code: code(kind) }] };
      const later = { ...empty, days: empty.days.slice(392).map((entry, at) => ({ ...entry, visits: entry.visits + alone[at], unclear: alone[at] })), groups: [own] };
      const [row] = applyBotCorrections(later, [word]).groups;
      assert.deepEqual([row.verdict, row.answeredAs], kind === known ? [verdict, id] : ['unclear', undefined], `source ${kind}`);
    }
  }
});

test('an answer about more sources than the note has room for never covers one that the person did not see', () => {
  // Sixty small sites with 90 visits each. In a later report another one has the place
  // of the last of them, with as many visits.
  const days = range(0, 59);
  const site = (last) => report({ days, ...together(...range(1, 60).flatMap((step) => days.map((index) => onePhone(index, 1 + ((index + step) % 2), link('Referral', `site-${step === 60 ? last : step}`))))) });
  const [then, now] = [site(60), site(61)];
  const [{ id }] = then.groups;
  for (const verdict of ['bot', 'people']) {
    const word = store(then, id, verdict);
    const { mark } = botAnswer(then, then, id, verdict);
    assert.deepEqual([word.mark.kinds.length, word.mark.kinds.some((kind) => !kind.shown), word.mark.shown.length], [60, true, 60]);
    const numbered = word.mark.kinds.filter((kind) => kind.shown).length;
    for (const found of [then, now]) {
      const [fitted, whole] = [word, { ...word, mark }].map((answer) => applyBotCorrections(found, [answer]));
      assertAddsUp(fitted);
      const left = (corrected) => days.reduce((sum, index) => sum + split(corrected, index)[1], 0);
      assert.equal(left(whole), found === then ? 0 : 90, verdict);
      // "A bot" does not cover the sites without a number either.
      assert.equal(left(fitted), verdict === 'bot' ? (60 - numbered) * 90 : left(whole));
      for (const index of days) assert.ok(split(fitted, index)[0] <= split(whole, index)[0], `${verdict}, ${day(index)}`);
    }
  }
});

test('a row says that a saved answer has no room for exactly the visits that a new answer would leave out', () => {
  // Sixty small sites, and an answer that has a number for some of them only.
  const days = range(0, 23);
  const source = (name) => link('Referral', `site-${name}`);
  const sites = (names, most = 3) => report({ days, ...together(...names.flatMap((name) => days.map((index) => onePhone(index, 1 + ((index + name) % most), source(name))))) });
  const then = sites(range(1, 60));
  const [{ id }] = then.groups;
  const word = store(then, id, 'bot');
  const numbered = new Set(word.mark.kinds.filter((kind) => kind.shown).map(({ code }) => code));
  const unknown = range(1, 60).filter((name) => !numbered.has(botCode(`source:${source(name).sessionSourceMedium.split(' ')[0]}`)));
  assert.ok(word.mark.kinds.length === 60 && numbered.size > 5 && unknown.length > 5 && unknown.length < 55, `${unknown.length} of ${word.mark.kinds.length} sites`);
  const room = (names) => [sites(names), sites(names, 6)].map((found) => {
    const told = (...words) => applyBotCorrections(found, words).groups.find((row) => row.id === id).outdatedCorrection;
    const old = { ...word, at: `${day(60)}T08:00:00Z` };
    const now = told(old);
    const again = told({ ...store(found, id, 'bot'), id: botDecisionId(botAnswerKey(id, 'later')), at: `${day(61)}T08:00:00Z` }, old);
    assert.equal(now.noRoom ?? 0, again?.visits ?? 0, `${names.length} sites`);
    return now.noRoom === undefined ? 'all' : now.noRoom < now.visits ? 'some' : 'none';
  });
  assert.deepEqual(room(range(1, 60)), ['none', 'some']);
  // Most of the sites are gone, so there is room for those that the answer left out.
  assert.deepEqual(room(unknown.slice(0, 5)), ['all', 'all']);
});

test('a report names no kind of device, source or page that has fewer than five visits in every row', () => {
  const [jane, club] = ['jane.doe-example.com', 'club'].map((name) => link('Referral', name));
  const found = report(together(smallSites(20, 'site', 3), onePhone(20, 4, jane), onePhone(21, 3, club), onePhone(22, 2, jane), onePhone(22, 50, link('Referral', 'site-1'))));
  const [row] = found.groups;
  const codeOfSite = ({ sessionSourceMedium }) => botCode(`source:${sessionSourceMedium.split(' ')[0]}`);
  assert.equal(row.visits, 179);
  // Six visits of one of them are on two days, and are listed.
  assert.deepEqual([codeOfSite(jane), codeOfSite(club)].map((code) => row.kinds.find((kind) => kind.code === code)?.visits).map((visits) => visits && readBotSeries(visits)), [[4, 0, 2], undefined]);
  assert.deepEqual(readBotSeries(row.unlisted), [0, 3, 0]);
  const fewer = report(together(smallSites(20, 'site', 3), onePhone(20, 4, jane), onePhone(20, 3, club)));
  for (const site of [jane, club]) assert.doesNotMatch(JSON.stringify(fewer), new RegExp(codeOfSite(site)));
  assert.deepEqual([fewer.groups[0].kinds.length, readBotSeries(fewer.groups[0].unlisted), fewer.groups[0].visits], [3, [7], 127]);
  assert.equal(report(smallSites(20, 'site', 3)).groups[0].unlisted, undefined);
});

test('an answer keeps no name, and nothing about a kind of device, source or page that had fewer than five visits', () => {
  const hostile = { sessionDefaultChannelGroup: 'Referral', sessionSourceMedium: '<script>alert(1)</script>"],["x" / referral' };
  const then = report(together(onePhone(20, 80, link('Referral', 'site-1')), onePhone(20, 50, hostile), onePhone(20, 4, link('Referral', 'jane-doe')), onePhone(20, 3, link('Referral', 'john-doe'))));
  const [row] = then.groups;
  assert.equal(row.visits, 137);
  for (const verdict of ['bot', 'people']) {
    const { mark } = botAnswer(then, then, row.id, verdict);
    assert.doesNotMatch(botMarkNote(mark), /site-1|jane|john|doe|script|alert|example/);
    const codes = mark.kinds.map(({ code }) => code);
    assert.deepEqual([codes.length, ...['site-1', 'jane-doe', 'john-doe'].map((name) => codes.includes(botCode(`source:${name}.example.net`)))], [2, true, false, false]);
    // They are only a part of the number of visits that the row had.
    assert.deepEqual([mark.shown, mark.rest], [[137], [7]]);
    assert.deepEqual(store(then, row.id, verdict).mark, mark);
  }
  assert.deepEqual(split(applyBotCorrections(then, [store(then, row.id, 'bot')]), 20), [137, 0, 200]);
});

test('a campaign and a card with the same source are other visits, and each has its own answer', () => {
  // Google Analytics knows no device for the part that stayed.
  const stayed = { devices: [device(20, 700, { ...NO_DEVICE, ...FROM_AD })], sources: range(1, 5).map((page) => source(20, `/news/${page}`, 140, { engagedSessions: 120, ...FROM_AD })) };
  const found = report(together(campaign(20, 800), stayed));
  assert.deepEqual(rows(found).map(([kind, , visits]) => [kind, visits]), [['campaign', 800], ['source', 700]]);
  const [[group], [card]] = [found.groups, found.crowds];
  const word = answered(found, card.id, 'bot');
  assert.deepEqual(word.mark.beside, [{ code: botCode(group.id), kind: group.kinds[0].code, shown: [800] }]);
  for (const mark of [word.mark, { ...word.mark, beside: undefined }]) {
    const now = applyBotCorrections(found, [{ ...word, mark }]);
    assert.deepEqual([now.groups[0], split(now, 20)], [group, [700, 800, 200]]);
  }
  assert.deepEqual(split(applyBotCorrections(found, [answered(found, group.id, 'bot')]), 20), [800, 0, 200]);
  // Without the card in the report, the answer still knows what stood beside it.
  assert.equal(applyBotCorrections(report(campaign(20, 800)), [word]).groups[0].answeredAs, undefined);
});

test('a card has only what came on top, and nobody in place of visits that have a row', () => {
  const kinds = (found) => rows(found).map(([kind, , visits]) => [kind, visits]);
  // On any day some pages are busier by chance. Readers with and without a source
  // on 60 pages, and a group on the same pages that makes the days busy.
  const everyPage = (index, visitsOn, from = {}) => range(1, 60).flatMap((page) => (visitsOn(page) === 0 ? [] : [source(index, `/guides/${page}`, visitsOn(page), from)]));
  const searchers = everyDay.flatMap((index) => everyPage(index, (page) => (index * 7 + page * 3) % 5, SEARCH));
  const direct = (index) => (page) => ((index + page) % 5 < 3 ? 3 : 0);
  const group = (index, visits) => ({ devices: [squareBot(index, visits, reading(visits))], sources: [source(index, '/items', visits)] });
  const office = report({
    devices: [...everyDay.flatMap((index) => [device(index, 120, SEARCH), device(index, 108)]), ...range(20, 24).flatMap((index) => group(index, 420).devices)],
    sources: [...searchers, ...everyDay.flatMap((index) => everyPage(index, (page) => direct(index)(page) + (index >= 20 && index <= 24 ? 7 : 0)))],
  });
  assert.deepEqual(kinds(office), [['device', 2100]]);
  // The reports never agree to the last visit, and the difference is no card.
  for (const rest of [[], [device(20, 10)]]) {
    assert.deepEqual(kinds(report({ devices: [squareBot(20, 490, reading(490)), ...rest], sources: [source(20, '/recipes/soup', 500)] })), [['device', 490]]);
  }

  // A group that comes on most days has its visits of this day too.
  const most = report(together(...range(9, LAST).map((index) => group(index, 120)), busyPage(20, '/recipes/soup', 400, 200)));
  assert.equal(most.crowds[0].days.find((entry) => entry.date === day(20)).extra, 400);

  // A bot that walked through other pages takes nothing from the page's card.
  const beside = report(together(walker([20], 180), busyPage(20, '/recipes/soup', 400, 200)));
  assert.deepEqual(kinds(beside).filter(([kind]) => kind === 'page'), [['page', 400]]);

  // A page crawl of no single device, and readers on the same day.
  const crawled = { devices: range(1, 8).map((kind) => device(20, 50, { screenResolution: `${1300 + kind * 8}x900`, ...unread(50) })), sources: crawl(20, 400, ['a', 'b', 'c', 'd']) };
  const found = report(together(crawled, ...manyReaders(20, 90)));
  assert.deepEqual(kinds(found), [['page-crawl', 400], ['busy-days', 1800]]);

  // Visits without a device come first, before readers without a source.
  const unknown = report({ devices: [device(20, 700, NO_DEVICE)], sources: [source(20, '/recipes/soup', 700)] });
  assert.deepEqual(unknown.crowds[0].days, [{ date: day(20), extra: 700, notChecked: 700 }]);
  assert.equal(on(applyBotCorrections(unknown, [answered(unknown, unknown.crowds[0].id, 'bot')]), 20).people, 200);

  // The page report can count more visits than the other one. Those are nobody
  // whom the day counts as people.
  const more = report({ devices: range(1, 8).map((kind) => device(20, 50, { screenResolution: `${1300 + kind * 8}x900` })), sources: [source(20, '/recipes/soup', 500)] });
  assert.deepEqual(kinds(more), [['page', 400]]);
  assert.deepEqual(split(applyBotCorrections(more, [answered(more, more.crowds[0].id, 'bot')]), 20), [400, 0, 200]);
});

test('"This is a bot" about busy days leaves the days that came later', () => {
  const site = (last) => report(together(...range(20, last).map((index) => busyPage(index, '/recipes/soup', 400, 150))));
  const then = site(21);
  const now = applyBotCorrections(site(22), [answered(then, then.crowds[0].id, 'bot')]);
  assert.deepEqual([21, 22].map((index) => split(now, index)), [[400, 0, 200], [0, 0, 600]]);
  assert.deepEqual(now.crowds[0].outdatedCorrection, { verdict: 'bot', from: day(22), visits: 400 });
});

test('"These are real people" ends where the visits do what those people did not', () => {
  // An office that reads, on one screen.
  const office = { devices: range(5, 9).map((index) => squareBot(index, 60, { engagedSessions: 40, userEngagementDuration: 2000 })),
    landings: range(5, 9).map((index) => landing(index, '/start', 60, { screenResolution: '1366x1366' })) };
  const then = report(office);
  const word = answered(then, then.groups[0].id, 'people');
  const now = (later) => applyBotCorrections(report(together(office, later)), [word]);
  const staying = { engagedSessions: 40, userEngagementDuration: 2000 };
  const others = {
    'nobody stays': { devices: range(12, 13).map((index) => squareBot(index, 60)), landings: range(12, 13).map((index) => landing(index, '/start', 60, { screenResolution: '1366x1366' })) },
    'every visit opens its own page': { devices: range(12, 13).map((index) => squareBot(index, 60, staying)), landings: range(12, 13).flatMap((index) => onePageEach(index, 60, '1366x1366')) },
  };
  for (const [name, later] of Object.entries(others)) {
    const found = now(later);
    const [group] = found.groups;
    // The answer still holds for its own days, and the page can say where it ends.
    assert.deepEqual([group.verdict, group.outdatedCorrection], ['people', { verdict: 'people', from: day(12), visits: 120 }], name);
    assert.deepEqual([5, 12].map((index) => [on(found, index).people, on(found, index).unclear]), [[260, 0], [200, 60]], name);
    assertAddsUp(found);
  }
  // A handful of visits says nothing about who they are.
  assert.equal(now({ devices: [squareBot(12, 9)] }).groups[0].outdatedCorrection, undefined);
  // Answered again, it counts for all of them.
  const changed = report(together(office, others['nobody stays']));
  assert.equal(applyBotCorrections(changed, [answered(changed, word.id, 'people')]).groups[0].outdatedCorrection, undefined);
});

test('"This is a bot" about an odd device goes on only without a break and while nothing about it changes', () => {
  const square = (index, sessions, over = {}) => squareBot(index, sessions, { browserVersion: FULL, ...over });
  const first = range(5, 9).map((index) => square(index, 60));
  const then = report({ devices: first });
  const word = answered(then, then.groups[0].id, 'bot');
  const now = (later) => applyBotCorrections(report({ devices: [...first, ...later] }), [word]);
  const goesOn = now(range(10, 16).map((index) => square(index, 60)));
  assert.deepEqual([goesOn.groups[0].verdict, goesOn.groups[0].outdatedCorrection, on(goesOn, 16).bots], ['bot', undefined, 60]);
  const others = {
    'after a break': range(16, 18).map((index) => square(index, 60)),
    'a few after a break': [square(16, 10)],
    'days before those that the person saw': range(1, 3).map((index) => square(index, 60)),
    'three times as many': range(10, 12).map((index) => square(index, 200)),
    'some of them stay': range(10, 12).map((index) => square(index, 60, { engagedSessions: 11 })),
    'an older browser': range(10, 12).map((index) => square(index, 60, { browserVersion: '119.0.6045.212' })),
  };
  for (const [name, later] of Object.entries(others)) {
    const found = now(later);
    const visits = later.reduce((total, row) => total + row.sessions, 0);
    assert.deepEqual([found.groups[0].verdict, found.groups[0].outdatedCorrection], ['bot', { verdict: 'bot', from: later[0].report_date, visits }], name);
    assert.deepEqual([on(found, 9).bots, found.days.find((entry) => entry.date === later[0].report_date).bots], [60, 0], name);
    assertAddsUp(found);
  }
});

/** Visits of one kind of device, 300 on a day, in which almost nobody stays. */
const COMMON = { screenResolution: '1600x900' };
const noPages = { ...COMMON, ...unread(300), screenPageViews: 10 };
const CAREFUL = {
  'a usual computer': [COMMON, 'unread'],
  'a browser that is months old, as on laptops that get no updates': [{ ...COMMON, browserVersion: '109.0.5414.120' }, 'old-version'],
  'a browser that hides its version': [{ ...COMMON, browserVersion: '148.0.0.0' }, 'short-version'],
  'a browser that hides its version, and then one that does not': [{ ...COMMON, browserVersion: '148.0.0.0' }, 'short-version', COMMON],
  'visits that Google counts without a page': [noPages, 'no-pages'],
};

test('"This is a bot" about an ordinary device never reaches a school that comes later with the same one', () => {
  for (const [name, [look, ending, later = look]] of Object.entries(CAREFUL)) {
    const visits = (index, over = look) => device(index, 300, { ...unread(300), ...over });
    const then = report({ devices: [visits(20)] });
    const [row] = then.groups;
    assert.ok(row.id.endsWith(`:${ending}`), `${name}: ${row.id}`);
    const word = answered(then, row.id, 'bot');
    // The day before, the next one, and the school from two days later on.
    const now = report({ devices: [visits(19), visits(20), visits(21), ...range(22, 26).map((index) => visits(index, later))] });
    const found = applyBotCorrections(now, [word]);
    assertAddsUp(found);
    assert.deepEqual(range(19, 26).map((index) => on(found, index).bots), [0, 300, 0, 0, 0, 0, 0, 0], name);
    assert.deepEqual(range(19, 26).map((index) => on(found, index).unclear), [300, 0, 300, 300, 300, 300, 300, 300], name);
    const shown = found.groups.find((group) => group.id === row.id);
    assert.deepEqual([shown.verdict, shown.outdatedCorrection], ['bot', { verdict: 'bot', from: day(19), visits: 2100 }], name);
    // "Real people" still covers all of it.
    const cleared = applyBotCorrections(now, [answered(then, row.id, 'people')]).groups.find((group) => group.id === row.id);
    assert.deepEqual([cleared.verdict, cleared.outdatedCorrection], ['people', undefined], name);
    // The bot did go on, and the person says so.
    const again = applyBotCorrections(now, [answered(now, row.id, 'bot')]);
    assert.deepEqual([again.groups.find((group) => group.id === row.id).outdatedCorrection, on(again, 26).bots], [undefined, 300], name);
  }
});

test('the devices with a sign that ordinary readers do not have, and no others, go on', () => {
  const odd = {
    'square-screen': (index) => [squareBot(index, 200, { browserVersion: FULL })],
    'phone-screen': (index) => [device(index, 200, { ...unread(200), screenResolution: '390x844' })],
    'page-long-screen': (index) => [device(index, 200, { ...unread(200), screenResolution: '1280x9000' })],
    'changes-system': (index) => changing(index),
  };
  for (const [sign, visits] of Object.entries(odd)) {
    const then = report({ devices: range(14, 20).flatMap(visits) });
    const [row] = then.groups;
    assert.deepEqual([row.verdict, row.evidence.some((item) => item.sign === sign)], ['unclear', true], sign);
    const word = answered(then, row.id, 'bot');
    const found = applyBotCorrections(report({ devices: range(14, 23).flatMap(visits) }), [word]);
    assert.deepEqual([14, 20, 21, 22, 23].map((index) => on(found, index).bots), [200, 200, 200, 200, 200], sign);
    // Without its sign the same row is careful, and so is another kind of row with it.
    for (const over of [{ evidence: row.evidence.filter((item) => item.sign !== sign) }, { evidence: undefined }, { kind: 'new-kind' }]) {
      const more = report({ devices: range(14, 23).flatMap(visits) });
      const careful = applyBotCorrections({ ...more, groups: [{ ...more.groups[0], ...over }] }, [word]);
      assert.deepEqual([14, 20, 21, 23].map((index) => on(careful, index).bots), [200, 200, 0, 0], sign);
    }
  }
});

test('people who begin to use an odd device and read are not the bot that a person named', () => {
  const then = report({ devices: [squareBot(18, 500, { browserVersion: FULL })] });
  const word = answered(then, then.groups[0].id, 'bot');
  const readers = (index, visits) => squareBot(index, visits, { browserVersion: FULL, ...reading(visits), engagedSessions: Math.round(visits * 0.6) });
  const alone = applyBotCorrections(report({ devices: [squareBot(18, 500, { browserVersion: FULL }), ...range(20, 26).map((index) => readers(index, 60))] }), [word]);
  assert.deepEqual(range(18, 26).map((index) => on(alone, index).bots), [500, ...range(19, 26).map(() => 0)]);
  // While the bot goes on beside them, the day is left out once one in seven stays.
  const beside = (visits) => applyBotCorrections(report({ devices: range(18, 26).flatMap((index) => [squareBot(index, 500, { browserVersion: FULL }), ...(index >= 20 ? [readers(index, visits)] : [])]) }), [word]);
  assert.deepEqual([on(beside(200), 19).bots, on(beside(200), 26).bots, on(beside(100), 26).bots], [500, 0, 600]);
});

test('"This is a bot" about one device does not reach pupils with the same browser and screen', () => {
  const bot = range(5, 9).map((index) => device(index, 60, { screenResolution: '1366x768', browserVersion: '131.0.0.0', ...unread(60) }));
  const then = report({ devices: bot });
  const word = answered(then, then.groups[0].id, 'bot');
  const pupils = device(20, 400, { ...CHROMEBOOK, ...unread(400), browserVersion: '119.0.6045.212' });
  const found = applyBotCorrections(report({ devices: [...bot, pupils] }), [word]);
  assert.deepEqual([on(found, 20).bots, on(found, 20).unclear, on(found, 5).bots], [0, 400, 60]);
});

test('"people" about a page crawl covers its days and the ones that follow on, and "a bot" only its days', () => {
  const on20 = crawl(20, 600, ['es']);
  const then = pagesOnly(on20);
  const later = (index) => crawl(index, 600, ['es']).map((row) => ({ ...row, landingPage: `${row.landingPage}-${index}` }));
  const counted = (verdict, index, part) => on(applyBotCorrections(pagesOnly([...on20, ...later(index)]), [answered(then, then.groups[0].id, verdict)]), index)[part];
  assert.equal(counted('people', 21, 'people'), 600);
  assert.deepEqual([counted('people', 25, 'people'), counted('people', 25, 'unclear')], [null, 600]);
  // Nothing but the pages describes these visits, so the next ones can be anybody.
  assert.deepEqual([counted('bot', 21, 'bots'), counted('bot', 21, 'unclear')], [null, 600]);
  assert.equal(on(applyBotCorrections(then, [answered(then, then.groups[0].id, 'bot')]), 20).bots, 600);
});

test('an answer about a crowd stays when its first day leaves the report', () => {
  const visits = range(0, 2).map((index) => source(index, '/recipes/soup', 900, { engagedSessions: 0 }));
  const site = (from) => detectBots(new Map([['ga4-landing-page-acquisition', [...ordinarySources(range(from, LAST)), ...visits.slice(from)]]]));
  const then = site(0);
  const word = answered(then, then.crowds[0].id, 'bot');
  for (const from of [0, 1]) {
    const { crowds: [crowd], notes } = applyBotCorrections(site(from), [word]);
    assert.deepEqual([crowd.answeredAs, crowd.verdict], [word.id, 'bot']);
    assert.deepEqual([site(from).notes.length, notes.filter((note) => note.kind === 'crowd')], [1, []]);
  }
  // Answered again, it has another id, and the newer answer decides.
  const again = { ...answered(site(1), site(1).crowds[0].id, 'people'), at: '2026-10-02T10:00:00.000Z' };
  assert.notEqual(again.id, word.id);
  const { verdict, answeredAs } = applyBotCorrections(site(1), [{ ...word, at: '2026-10-01T10:00:00.000Z' }, again]).crowds[0];
  assert.deepEqual([verdict, answeredAs], ['people', again.id]);
});

/** One page over days that follow each other, on other devices each day. From 100
 * visits on, a day is part of a busy time. */
const soupDays = (...visits) => report(together(...visits.map((count, step) => busyPage(20 + step, '/recipes/soup', count, 0, {}, 1200 + step * 400))));

test('an answer about a busy time stays when the day before or between turns out to be busy too', () => {
  /** Per day what an answer decided, and what the one row asks about. */
  const read = (found, words, verdict) => {
    const corrected = applyBotCorrections(found, words);
    assertAddsUp(corrected);
    const place = verdict === 'bot' ? 'bots' : 'people';
    const decided = found.crowds[0].days.map((_, step) => on(corrected, 20 + step)[place] - on(found, 20 + step)[place]);
    assert.equal(corrected.crowds.length, 1);
    return [decided, corrected.crowds[0].verdict, corrected.crowds[0].outdatedCorrection];
  };
  // The first day passes the limit when Google Analytics has counted it to the end.
  const then = soupDays(95, 400);
  const now = soupDays(130, 400);
  assert.deepEqual([then, now].map(({ crowds }) => crowds.map(({ from, to }) => [from, to])), [[[day(21), day(21)]], [[day(20), day(21)]]]);
  for (const verdict of ['bot', 'people']) {
    const word = answered(then, then.crowds[0].id, verdict);
    assert.deepEqual(read(now, [word], verdict), [[0, 400], verdict, { verdict, from: day(20), visits: 130 }]);
    // It names the answer, so Undo finds that, and a new one covers both days.
    const [{ id, answeredAs }] = applyBotCorrections(now, [word]).crowds;
    assert.deepEqual([id, answeredAs], [now.crowds[0].id, word.id]);
    // The same on the page, before the store has the new answer.
    for (const again of [{ ...answered(now, id, verdict), at: '2026-10-03T10:00:00.000Z' }, { id, verdict }]) assert.deepEqual(read(now, [word, again], verdict), [[130, 400], verdict, undefined]);
    assert.deepEqual(applyBotCorrections(now, []), now);
  }

  // Two answers about one busy time, when the day between becomes busy.
  const apart = soupDays(400, 95, 300);
  const joined = soupDays(400, 130, 300);
  assert.deepEqual([apart.crowds.length, joined.crowds.length], [2, 1]);
  const ids = [20, 22].map((index) => apart.crowds.find(({ from }) => from === day(index)).id);
  /** Answered in the order of `steps`, and read back in any order. */
  const words = (verdicts, steps = [0, 1]) => verdicts.map((verdict, step) => ({ ...answered(apart, ids[step], verdict), at: `2026-10-01T1${steps[step]}:00:00.000Z` }));
  for (const list of [(all) => all, (all) => all.toReversed()]) {
    assert.deepEqual(read(joined, list(words(['bot', 'bot'])), 'bot'), [[400, 0, 300], 'bot', { verdict: 'bot', from: day(21), visits: 130 }]);
    // The row says what the newest answer says, and each decides its own days.
    assert.deepEqual(read(joined, list(words(['people', 'bot'])), 'bot'), [[0, 0, 300], 'bot', { verdict: 'bot', from: day(21), visits: 130 }]);
    assert.deepEqual(read(joined, list(words(['people', 'bot'], [1, 0])), 'people'), [[400, 130, 0], 'people', undefined]);
    assert.deepEqual(read(joined, list(words(['people', 'bot'], [1, 0])), 'bot'), [[0, 0, 300], 'people', undefined]);
    // Undo takes back the newest, and the other one holds as before.
    const [people, bot] = words(['people', 'bot']);
    const row = applyBotCorrections(joined, list([people, bot])).crowds[0];
    assert.equal(row.answeredAs, bot.id);
    assert.deepEqual(read(joined, [people], 'people'), [[400, 130, 300], 'people', undefined]);
  }
});

test('of two answers the newest about a day decides it, and the older one keeps its other days', () => {
  const whole = soupDays(400, 130, 300);
  const apart = soupDays(400, 95, 300);
  const bot = { ...answered(whole, whole.crowds[0].id, 'bot'), at: '2026-10-01T10:00:00.000Z' };
  const people = { ...answered(apart, apart.crowds.find(({ from }) => from === day(22)).id, 'people'), at: '2026-10-02T10:00:00.000Z' };
  const bots = (found, words) => range(20, 22).map((index) => on(applyBotCorrections(found, words), index).bots);
  assert.deepEqual(bots(apart, [bot, people]), [400, 0, 0]);
  for (const words of [[bot, people], [people, bot]]) {
    const corrected = applyBotCorrections(whole, words);
    assertAddsUp(corrected);
    // The row says what the newest says, and names the other one.
    assert.deepEqual([bots(whole, words), corrected.crowds[0].verdict, on(corrected, 22).people, corrected.crowds[0].earlierAnswers], [[400, 130, 0], 'people', 500, [{ id: bot.id, verdict: 'bot', visits: 530 }]]);
  }
  // Who then calls the whole row a bot has seen that day again.
  const later = { ...bot, at: '2026-10-03T10:00:00.000Z' };
  assert.deepEqual([bots(whole, [people, later]), bots(whole, [people, { id: bot.id, verdict: 'bot' }])], [[400, 130, 300], [400, 130, 300]]);

  // The same when the busy days of a source turn out to be a campaign.
  const source = (...indexes) => report(together(...indexes.map((index) => campaign(index, 800, 480))));
  const [both, last] = [source(20, 21), source(21)];
  const old = { ...answered(both, both.crowds[0].id, 'bot'), at: bot.at };
  const newer = { ...answered(last, last.crowds[0].id, 'people'), at: people.at };
  const empty = report(together(campaign(20, 800), campaign(21, 800)));
  for (const words of [[old, newer], [newer, old]]) {
    const corrected = applyBotCorrections(empty, words);
    assertAddsUp(corrected);
    assert.deepEqual([corrected.groups[0].kind, on(corrected, 20).bots, on(corrected, 21).bots, on(corrected, 21).people], ['campaign', 800, 0, 1000]);
  }
});

test('two rows never have one name when the busy time of an answer becomes two', () => {
  const then = soupDays(95, 400, 130, 300);
  const now = soupDays(130, 400, 95, 300);
  assert.deepEqual([then, now].map(({ crowds }) => crowds.map(({ from, to }) => [from, to]).sort()), [[[day(21), day(23)]], [[day(20), day(21)], [day(23), day(23)]]]);
  const word = answered(then, then.crowds[0].id, 'bot');
  const corrected = applyBotCorrections(now, [word]);
  assertAddsUp(corrected);
  assert.deepEqual(range(20, 23).map((index) => on(corrected, index).bots), [0, 400, 0, 300]);
  // Both lead to the answer that they follow, so Undo takes it back for both.
  assert.deepEqual(corrected.crowds.map((crowd) => crowd.answeredAs), [word.id, word.id]);
  assert.equal(new Set(corrected.crowds.map(({ id }) => id)).size, 2);
});

/** What a person said on a day, as the store gives it back. */
const saidOn = (then, id, verdict, date = 1) => ({ ...answered(then, id, verdict), at: `2026-10-0${date}T10:00:00.000Z` });
const OLD_VERSIONS = [120, 121, 122, 123].map((version) => `${version}.0.0.0`);
/** One phone-size screen whose visitors have several systems. Of those with Windows,
 * `current` have the newest version. */
const phoneScreen = ({ windows, current = 0, android, ios }, days = everyDay, comes = [20], ...more) => report({ days, ...together(...more, eachItsPage(comes.flatMap((index) =>
  [['Windows', windows, OLD_VERSIONS], ['Windows', current, [FULL]], ['Android', android, OLD_VERSIONS], ['iOS', ios, OLD_VERSIONS]].filter(([, visits]) => visits > 0)
    .flatMap(([operatingSystem, visits, versions]) => versions.map((browserVersion) => device(index, visits / versions.length, { operatingSystem, browserVersion, screenResolution: '375x812', ...unread(visits / versions.length) })))))) });
const withWindows = ({ groups }) => groups.find(({ id }) => id.includes(':windows:')).id;
const joinedOf = ({ groups }) => groups.find(({ id }) => id.endsWith(':many-systems'));

test('real people stay people when their visits come into a row that Notice calls a bot', () => {
  const until20 = range(0, 20);
  const then = phoneScreen({ windows: 800, current: 100, android: 240, ios: 80 }, until20);
  const now = phoneScreen({ windows: 800, current: 100, android: 240, ios: 160 }, until20);
  const id = withWindows(then);
  const row = joinedOf(now);
  assert.deepEqual([row.verdict, row.certainty, row.visits, split(now, 20)], ['bot', 'high', 1200, [1200, 100, 200]]);

  const word = saidOn(then, id, 'people');
  const corrected = applyBotCorrections(now, [word]);
  assertAddsUp(corrected);
  // 100 of the 900 are still in the row that was answered, and that row follows too.
  assert.deepEqual(split(corrected, 20), [400, 0, 1100]);
  assert.equal(corrected.groups.find((group) => group.id === id).verdict, 'people');
  const mixed = joinedOf(corrected);
  assert.deepEqual([mixed.verdict, mixed.certainty, mixed.corrected, mixed.days[0].people], ['bot', 'medium', undefined, 800]);
  assert.deepEqual(mixed.earlierAnswers, [{ id, verdict: 'people', visits: 800 }]);
  assert.deepEqual([now, corrected].map(({ notes }) => notes.map(({ text }) => text)), [
    ['One bot made 1,200 of 1,500 visits, mostly to pages under /items.'], ['One bot made 400 of 1,500 visits.']]);
  assert.deepEqual([[], [word]].map((words) => planBotAlerts(now, words, [], day(21)).map(({ change, facts }) => [change, facts.bots, facts.certainty])), [[['raise', 1200, 'high']], [['raise', 400, 'medium']]]);

  // Who then looks at the new row decides all of it, and Undo leaves the first answer.
  const all = { bot: [1200, 0, 300], people: [0, 0, 1500] };
  for (const [verdict, parts] of Object.entries(all)) for (const newer of [saidOn(now, row.id, verdict, 2), { id: row.id, verdict }]) {
    const again = applyBotCorrections(now, [word, newer]);
    assert.deepEqual([split(again, 20), joinedOf(again).earlierAnswers], [parts, undefined], verdict);
  }
  assert.deepEqual(applyBotCorrections(now, []), now);
});

test('people of one system stay people when Notice joins the systems of their screen, also on the next days', () => {
  const until20 = range(0, 20);
  // The Android visits stood beside the answered row, and nobody was asked about
  // those that came since.
  const [alone, joined] = [80, 160].map((ios) => phoneScreen({ windows: 800, android: 240, ios }, until20));
  const followed = [saidOn(alone, withWindows(alone), 'people')];
  assert.deepEqual([split(joined, 20), split(applyBotCorrections(joined, followed), 20)], [[1200, 0, 200], [400, 0, 1000]]);
  assert.deepEqual(planBotAlerts(joined, followed, [], day(21)).map(({ change, facts }) => [change, facts.bots]), [['raise', 400]]);
  const android = alone.groups.find(({ id }) => id.includes(':android:')).id;
  assert.deepEqual(split(applyBotCorrections(joined, [...followed, saidOn(alone, android, 'bot', 2)]), 20), [400, 0, 1000]);

  // The people keep coming, and Google Analytics still names their system.
  const after = range(21, 25);
  const weekLater = phoneScreen({ windows: 800, android: 240, ios: 160 }, range(0, 25), [20, ...after]);
  const asked = applyBotCorrections(weekLater, followed);
  assertAddsUp(asked);
  assert.deepEqual([20, ...after].map((index) => split(weekLater, index)[0]), [1200, 1200, 1200, 1200, 1200, 1200]);
  assert.deepEqual([20, ...after].map((index) => split(asked, index)), [20, ...after].map(() => [400, 0, 1000]));
  const mixed = joinedOf(asked);
  assert.deepEqual([mixed.verdict, mixed.certainty, mixed.fix.conditions, mixed.earlierAnswers], ['bot', 'medium', null, [{ id: withWindows(alone), verdict: 'people', visits: 4800 }]]);
  for (const [verdict, parts] of [['bot', [1200, 0, 200]], ['people', [0, 0, 1400]]]) {
    const again = applyBotCorrections(weekLater, [...followed, saidOn(weekLater, joinedOf(weekLater).id, verdict, 2)]);
    assert.deepEqual([...[20, 25].map((index) => split(again, index)), joinedOf(again).earlierAnswers], [parts, parts, undefined], verdict);
  }
  // An older "a bot" about that row does not decide them either.
  const before = applyBotCorrections(weekLater, [saidOn(weekLater, joinedOf(weekLater).id, 'bot', 1), { ...followed[0], at: '2026-10-02T10:00:00.000Z' }]);
  assert.deepEqual([20, 25].map((index) => split(before, index)), [[400, 0, 1000], [400, 0, 1000]]);
  assert.deepEqual([joinedOf(before).verdict, joinedOf(before).outdatedCorrection, joinedOf(before).earlierAnswers], ['bot', undefined, mixed.earlierAnswers]);
  // Also once the day of the answer has left the report.
  const only = phoneScreen({ windows: 800, android: 240, ios: 160 }, range(0, 25), after);
  const since = applyBotCorrections(only, followed);
  assert.deepEqual([after.map((index) => split(since, index)), joinedOf(since).earlierAnswers[0].visits], [after.map(() => [400, 0, 1000]), 4000]);
  assert.deepEqual(planBotAlerts(only, followed, [], day(26)).map(({ change, facts }) => [change, facts.bots, facts.certainty]), [['raise', 2000, 'medium']]);
  // The same screen that stood beside the answered row is no news.
  assert.deepEqual(split(applyBotCorrections(only, [saidOn({ ...alone, groups: [...alone.groups, joinedOf(only)] }, withWindows(alone), 'people')]), 25), [1200, 0, 200]);
});

test('"real people" about a device stays with it when a larger busy time begins on the same day', () => {
  const mail = (index, visits) => busyPage(index, '/recipes/soup', visits, Math.round(visits * 0.7), MAIL);
  const site = (ios, days, ...mails) => report({ days, ...together(eachItsPage([['Windows', 800], ['Android', 240], ['iOS', ios]].flatMap(([operatingSystem, visits]) => OLD_VERSIONS.map((browserVersion) =>
    device(20, visits / 4, { operatingSystem, browserVersion, screenResolution: '375x812', ...unread(visits / 4) })))), ...mails) });
  // The newsletter has too few visits for a row on the first morning.
  const then = site(80, range(0, 20), mail(20, 90));
  const now = site(160, range(0, 21), mail(20, 200), mail(21, 1100));
  assert.deepEqual([then, now].map(({ crowds }) => crowds.map(({ verdict, visits }) => [verdict, visits])), [[], [['people', 1300]]]);
  for (const verdict of ['people', 'bot']) {
    const corrected = applyBotCorrections(now, [saidOn(then, withWindows(then), verdict)]);
    assertAddsUp(corrected);
    assert.deepEqual([split(corrected, 20), split(corrected, 21)], [verdict === 'people' ? [400, 0, 1200] : [1200, 0, 400], [0, 0, 1300]]);
    assert.deepEqual(joinedOf(corrected).earlierAnswers, [{ id: withWindows(then), verdict, visits: 800 }]);
    // Nobody has said anything about the readers of the newsletter.
    assert.deepEqual(corrected.crowds, now.crowds);
  }
  const alone = report({ days: range(0, 21), ...together(mail(20, 200), mail(21, 1100)) });
  const people = saidOn(then, withWindows(then), 'people', 2);
  assert.deepEqual(applyBotCorrections(alone, [people]), alone);
  // Unless somebody had called them a bot. Then the newer answer decides its visits.
  const bot = saidOn(alone, alone.crowds[0].id, 'bot', 1);
  assert.deepEqual([[bot], [bot, people]].map((words) => [20, 21].map((index) => split(applyBotCorrections(alone, words), index)[0])), [[200, 1100], [0, 1100]]);
});

test('people of a busy page are no bot when Google Analytics describes their device later, and the row asks about them', () => {
  const then = report(busyPage(20, '/recipes/soup', 200));
  const now = report(walker([20], 320));
  const [{ id }] = then.crowds;
  const [people, bot] = ['people', 'bot'].map((verdict) => applyBotCorrections(now, [saidOn(then, id, verdict)]));
  assertAddsUp(people);
  assert.deepEqual([split(people, 20), people.groups[0].verdict, people.groups[0].certainty, people.groups[0].earlierAnswers], [[120, 200, 200], 'bot', 'medium', [{ id, verdict: 'people', visits: 0, unsure: 200 }]]);
  // "A bot" about a page says nothing about a device.
  assert.deepEqual(bot, now);
  // A rule for this device would leave out the people whom somebody confirmed.
  assert.deepEqual([now, bot, people].map(({ groups: [{ fix }] }) => [fix.conditions !== null, fix.ruleCanFollow]), [[true, false], [true, false], [false, false]]);
  assert.equal(people.groups[0].fix.text, 'Notice offers no rule, because some of these visits were called real people, or can be theirs.');
  // Who calls all of them a bot later gets the rule.
  assert.deepEqual(applyBotCorrections(now, [saidOn(then, id, 'people'), saidOn(now, now.groups[0].id, 'bot', 2)]).groups[0].fix, now.groups[0].fix);
  // A bot that stood beside the busy time got none of them, whatever they became.
  assert.deepEqual(split(applyBotCorrections(now, [saidOn({ ...then, groups: now.groups }, id, 'people')]), 20), [320, 0, 200]);
});

test('visits that can be confirmed readers of a page are no bot, and two answers never decide one visit', () => {
  const soup = (visits) => busyPage(20, '/recipes/soup', visits);
  const busy = (page, visits, verdict, date) => { const then = report(busyPage(20, page, visits)); return saidOn(then, then.crowds[0].id, verdict, date); };
  const read = (found, ...words) => {
    const corrected = applyBotCorrections(found, words);
    assertAddsUp(corrected);
    return [split(corrected, 20), ...[...corrected.groups, ...corrected.crowds.filter((crowd) => crowd.earlierAnswers)].map(({ verdict, certainty, direct, earlierAnswers = [] }) => [verdict, certainty, direct.visits, ...earlierAnswers.map((one) => [one.verdict, one.visits, one.unsure ?? 0])])];
  };
  const people = busy('/recipes/soup', 200, 'people', 1);
  const bot = report(walker([20], 320));
  const usual = (visits) => ({ devices: [device(20, visits, { ...COMMON, ...unread(visits) })] });

  // Two answers about 400 readers, and a bot with 320 visits.
  assert.deepEqual(read(bot, people, busy('/recipes/stew', 200, 'people', 2)), [[0, 320, 200], ['unclear', null, 320, ['people', 0, 200], ['people', 0, 120]]]);
  const { leaning, couldBePeople, fix } = applyBotCorrections(bot, [people, busy('/recipes/stew', 200, 'people', 2)]).groups[0];
  assert.deepEqual([leaning, couldBePeople, fix.conditions], ['bot', 'Somebody called as many visits of these days real people, and no report says which device those had.', null]);
  assert.deepEqual(read(bot, people, busy('/recipes/stew', 200, 'bot', 2)), [[120, 200, 200], ['bot', 'medium', 120, ['people', 0, 200]]]);
  assert.deepEqual(applyBotCorrections(bot, [people]).notes.map(({ text }) => text), ['One bot made 120 of 520 visits.']);
  // One answer about 200 readers, and two bots with 340 visits: the larger one comes first.
  const two = report(together(walker([20], 160), walker([20], 180, SECOND)));
  assert.deepEqual(read(two, people), [[140, 200, 200], ['unclear', null, 180, ['people', 0, 180]], ['bot', 'medium', 140, ['people', 0, 20]]]);
  // A larger row that is unclear anyway changes nothing.
  assert.deepEqual(read(report(together(walker([20], 250), usual(600))), people), [[50, 800, 200], ['bot', 'medium', 50, ['people', 0, 200]], ['unclear', null, 600]]);
  // Ten of the 600 are not on their page any more.
  assert.deepEqual(read(report(together(soup(590), walker([20], 320))), busy('/recipes/soup', 600, 'people', 1)), [[310, 10, 790], ['bot', 'medium', 310, ['people', 0, 10]]]);
  const beside = report(together(soup(590), usual(300)));
  assert.deepEqual(read(beside, busy('/recipes/soup', 320, 'people', 1)), [[0, 300, 790], ['unclear', null, 300]]);

  // The other way around: people with a device, and then a busy page that somebody
  // had called a bot. No more of it than can be others is one.
  const own = (site, verdict, date) => saidOn(report(site), report(site).groups[0].id, verdict, date);
  const late = busy('/recipes/soup', 300, 'bot', 1);
  assert.deepEqual(read(report(soup(600)), own(usual(200), 'people', 1)), [[0, 600, 200]]);
  assert.deepEqual([600, 400, 300].map((visits) => split(applyBotCorrections(report(soup(visits)), [late, own(usual(200), 'people', 2)]), 20)), [[300, 300, 200], [200, 200, 200], [100, 200, 200]]);

  // A newer answer about the same busy page leaves nothing of the older one.
  const wider = report(together(soup(400), busyPage(19, '/recipes/soup', 300, 0, {}, 1900)));
  const twice = (...verdicts) => [busy('/recipes/soup', 400, verdicts[0], 1), saidOn(wider, wider.crowds[0].id, verdicts[1], 2)];
  const grown = report(walker([20], 600));
  assert.notEqual(wider.crowds[0].id, people.id);
  assert.deepEqual([['people', 'bot'], ['people', 'people'], ['bot', 'people']].map((verdicts) => read(grown, ...twice(...verdicts))), [
    [[600, 0, 200], ['bot', 'high', 600]], [[200, 400, 200], ['bot', 'medium', 200, ['people', 0, 400]]], [[200, 400, 200], ['bot', 'medium', 200, ['people', 0, 400]]]]);
  // Nor one about the same device, whatever the row was called then.
  const first = own(usual(200), 'people', 1);
  const second = { ...own(usual(200), 'bot', 2), id: `${first.id}:old-version` };
  assert.deepEqual([[first, second], [{ ...first, at: '2026-10-03T10:00:00.000Z' }, second]].map((words) => split(applyBotCorrections(report(usual(200)), words), 20)), [[200, 0, 200], [0, 0, 400]]);

  // Two answers about 400 readers, and a newer one that calls 300 visits of a device a
  // bot. The 100 that came to it since can be readers.
  const before = report(walker([20], 300));
  const since = [people, busy('/recipes/stew', 200, 'people', 2), saidOn(before, before.groups[0].id, 'bot', 3)];
  assert.deepEqual([since.slice(1), since].map((words) => split(applyBotCorrections(report(walker([20], 400)), words), 20)), [[300, 100, 200], [300, 100, 200]]);

  const open = [report(usual(600)), own(usual(300), 'bot', 1), people];
  assert.deepEqual([read(...open)[0], applyBotCorrections(open[0], open.slice(1)).groups[0].outdatedCorrection], [[300, 300, 200], { verdict: 'bot', from: day(20), visits: 300 }]);
  const mixed = applyBotCorrections(bot, [own(walker([20], 160), 'bot', 1), busy('/recipes/soup', 200, 'people', 2)]);
  assert.deepEqual([split(mixed, 20), mixed.groups[0].fix.conditions], [[120, 200, 200], null]);
});

test('an answer about a page follows its visits into the row of a busy day', () => {
  const site = (visits, others) => report(together(busyPage(20, '/recipes/soup', visits), ...range(1, others).map((page) => busyPage(20, `/guides/${page}`, 45, 15, {}, 1200 + page * 8))));
  const [then, now] = [site(200, 0), site(90, 20)];
  const [row] = now.crowds;
  assert.deepEqual([then.crowds[0].kind, row.kind, row.visits], ['page', 'busy-days', 990]);
  const { id } = then.crowds[0];
  const read = (verdict) => { const corrected = applyBotCorrections(now, [saidOn(then, id, verdict)]); assertAddsUp(corrected); return [split(corrected, 20), corrected.crowds[0].verdict, corrected.crowds[0].earlierAnswers]; };
  const [bots, unclear, all] = split(now, 20);
  assert.deepEqual(read('bot'), [[bots + 90, unclear, all - 90], row.verdict, [{ id, verdict: 'bot', visits: 90 }]]);
  assert.deepEqual(read('people'), [[bots, unclear, all], row.verdict, [{ id, verdict: 'people', visits: 90 }]]);
});

test('an answer about small sites follows the one that grows into a row of its own', () => {
  const site = (...visits) => report(together(...visits.map((count, step) => onePhone(20, count, link('Referral', `site-${step + 1}`)))));
  const [then, now] = [site(95, 40), site(105, 40)];
  const [{ id }] = then.groups;
  const own = 'campaign:site-1.example.net';
  assert.deepEqual([then, now].map(({ groups }) => groups.map((group) => [group.id, group.visits])), [[[id, 135]], [[own, 105], [id, 40]]]);
  const read = (verdict) => {
    const corrected = applyBotCorrections(now, [saidOn(then, id, verdict)]);
    assertAddsUp(corrected);
    return [split(corrected, 20), ...corrected.groups.map((group) => [group.verdict, group.earlierAnswers])];
  };
  // Ten visits of the site came since. Its people are all of that day, and its bot is
  // no more than the person saw.
  assert.deepEqual(read('people'), [[0, 0, 345], ['people', undefined], ['people', undefined]]);
  assert.deepEqual(read('bot'), [[135, 10, 200], ['unclear', [{ id, verdict: 'bot', visits: 95 }]], ['bot', undefined]]);
  assert.equal(applyBotCorrections(now, [saidOn(then, id, 'people')]).groups[0].answeredAs, id);
  assert.deepEqual(split(applyBotCorrections(now, [saidOn(then, id, 'bot'), { id: own, verdict: 'bot' }]), 20), [145, 0, 200]);
});

/** As the store keeps an answer: with the report on which it was given. */
const savedOn = (date, then, id, verdict) => ({ ...saidOn(then, id, verdict, date), id: botDecisionId(botAnswerKey(id, `insight:${date}`)) });

test('an answer that is given again about small sites keeps what the earlier one said about a site that has left them', () => {
  const site = (first, third) => report(together(onePhone(20, first, link('Referral', 'site-1')), onePhone(20, 40, link('Referral', 'site-2')), ...(third ? [onePhone(21, third, link('Referral', 'site-3'))] : [])));
  const [then, now] = [site(95), site(105, 60)];
  const [{ id }] = then.groups;
  assert.deepEqual([then, now].map(({ groups }) => groups.map((group) => [group.id, group.visits])), [[[id, 135]], [['campaign:site-1.example.net', 105], [id, 100]]]);
  const read = (...words) => { const corrected = applyBotCorrections(now, words); assertAddsUp(corrected); return [split(corrected, 20), split(corrected, 21)]; };
  // The site with its own row is as the first answer says, and the two others are as the
  // second one does.
  const own = { people: [0, 0, 105], bot: [95, 10, 0] };
  const others = { people: [[0, 0, 40], [0, 0, 60]], bot: [[40, 0, 0], [60, 0, 0]] };
  const ordinary = [0, 0, 200];
  const add = (...parts) => ordinary.map((visits, part) => visits + parts.reduce((total, list) => total + list[part], 0));
  for (const [first, second] of [['people', 'people'], ['bot', 'bot'], ['people', 'bot'], ['bot', 'people']]) {
    const [earlier, newer] = [savedOn(1, then, id, first), savedOn(2, now, id, second)];
    const both = [add(own[first], others[second][0]), add(others[second][1])];
    assert.deepEqual(read(earlier, newer), both, `${first}, ${second}`);
    assert.deepEqual(read(newer, earlier), both);
    // The page, before the store has the second one.
    assert.deepEqual(read(earlier, { id: newer.id, verdict: second }), both);
    const [alone, shared] = applyBotCorrections(now, [earlier, newer]).groups;
    assert.deepEqual([shared.verdict, shared.answeredAs, shared.outdatedCorrection], [second, newer.id, undefined]);
    // Undo in the shared row takes the second one back, and the first one holds again.
    const before = applyBotCorrections(now, [earlier]);
    assert.deepEqual([before.groups[1].answeredAs, before.groups[1].outdatedCorrection], [earlier.id, { verdict: first, from: day(21), visits: 60 }]);
    assert.deepEqual(before.groups[0], alone);
  }
});

test('an answer that repeats all of an earlier one and more can be taken back, and the earlier one holds as before', () => {
  const site = (third) => report(together(onePhone(20, 95, link('Referral', 'site-1')), onePhone(20, 40, link('Referral', 'site-2')), ...(third ? [onePhone(21, third, link('Referral', 'site-3'))] : [])));
  const bot = (...visits) => report(together(...visits.map((count, step) => campaign(20 + step, count))));
  // "These are real people" about one source goes on to the days that follow.
  for (const [verdict, then, now, before, after] of [['people', site(), site(60), 135, 60], ['bot', site(), site(60), 135, 60], ['bot', bot(800), bot(800, 300), 800, 300], ['people', bot(800), bot(800, 300), 1100, 0]]) {
    const [{ id }] = then.groups;
    const [earlier, newer] = [savedOn(1, then, id, verdict), savedOn(2, now, id, verdict)];
    const read = (...words) => {
      const corrected = applyBotCorrections(now, words);
      assertAddsUp(corrected);
      const [bots, unclear, people] = [20, 21].map((index) => split(corrected, index)).reduce((total, part) => total.map((visits, at) => visits + part[at]));
      return [verdict === 'bot' ? bots : people - 400, unclear];
    };
    assert.deepEqual([read(earlier, newer), read(earlier)], [[before + after, 0], [before, after]], `${id}, ${verdict}`);
  }
});

test('an answer about small sites never reaches another row that is new on the same day', () => {
  const site = (ios, count) => phoneScreen({ windows: 800, android: 240, ios }, range(0, 20), [20], onePhone(20, count, link('Referral', 'site-1')), onePhone(20, 40, link('Referral', 'site-2')));
  const [then, now] = [site(80, 95), site(160, 105)];
  const small = then.groups.find(({ id }) => id.startsWith('campaign-of-channel:'));
  assert.equal(joinedOf(now).verdict, 'bot');
  for (const verdict of ['people', 'bot']) {
    const corrected = applyBotCorrections(now, [saidOn(then, small.id, verdict)]);
    assertAddsUp(corrected);
    assert.deepEqual(joinedOf(corrected), joinedOf(now));
    assert.deepEqual(split(corrected, 20), verdict === 'people' ? [1200, 0, 345] : [1335, 10, 200]);
  }
});

test('"a bot" about one system of a screen stays with it when Notice joins the systems into a new row', () => {
  const [then, now] = [phoneScreen({ windows: 60, android: 32, ios: 8 }), phoneScreen({ windows: 60, android: 32, ios: 16 })];
  const id = withWindows(then);
  const corrected = applyBotCorrections(now, [saidOn(then, id, 'bot')]);
  assertAddsUp(corrected);
  assert.deepEqual([then, now, corrected].map((found) => split(found, 20)[0]), [0, 0, 60]);
  assert.deepEqual(corrected.groups.map((group) => [group.id, group.verdict, group.earlierAnswers]), [[joinedOf(now).id, 'unclear', [{ id, verdict: 'bot', visits: 60 }]]]);
});

test('"a bot" before "real people" does not come back for what a newer "a bot" leaves out', () => {
  const site = (visits) => report(together(campaign(20, visits, visits / 2)));
  const word = (visits, verdict, date) => saidOn(site(visits), site(visits).crowds[0].id, verdict, date);
  // The same busy day, seen with 800 visits, then as people, and then with 400.
  const [{ id }] = site(800).crowds;
  const other = { ...word(800, 'people', 2), id: id.replace(day(20), day(19)) };
  const last = { ...word(400, 'bot', 3), id: id.replace(day(20), day(18)) };
  for (const words of [[word(800, 'bot'), other, last], [last, other, word(800, 'bot')]]) assert.equal(on(applyBotCorrections(site(800), words), 20).bots, 400);
});

test('the note with an answer keeps its mark, and words of a person are no mark', () => {
  const found = report(walker([20], 300));
  const mark = botMark(found, found.groups[0].id, 'bot');
  const key = botDecisionKey(found.groups[0].id);
  const read = (note) => botCorrections([{ kind: 'finding', key, status: 'dismissed', note }])[0];
  assert.deepEqual(read(botMarkNote(mark)), { id: found.groups[0].id, verdict: 'people', mark });
  const usual = report({ devices: [device(20, 300, { ...COMMON, ...unread(300) }), device(22, 200, { ...COMMON, ...unread(200) })] });
  assert.deepEqual(botMark(usual, usual.groups[0].id, 'bot').shown, [300, 0, 200]);
  assert.equal(read(botMarkNote({ ...mark, to: '2026-13-45', shown: [300] })).mark, null);
  assert.ok(botMarkNote(mark).length < 2000);
  const whole = { ...mark, shown: [300], rest: [7], kinds: [{ code: 'a1', shown: [200] }, { code: 'b2', shown: [93] }], beside: [{ code: 'c3', kind: 'b2', shown: [12] }], near: [{ code: 'd4', shown: [0] }], unnamed: 7 };
  assert.deepEqual(read(botMarkNote(whole)).mark, whole);
  // A row beside it with a kind that the answered one does not have.
  assert.equal(read(botMarkNote({ ...whole, beside: [{ code: 'c3', kind: 'z9', shown: [12] }] })).mark, null);
  for (const note of [null, 'a class from our school', `${botMarkNote(mark).slice(0, 20)}`]) assert.equal(read(note).mark, null);
  assert.equal(botMark(found, 'device:none'), null);
});

test('an answer is kept with what the person saw, and not when the newest report shows something else', () => {
  const site = (last, more = {}) => report(together({ devices: range(10, last).map((index) => squareBot(index, 60, { browserVersion: FULL })) }, more));
  const seen = site(12);
  const { id } = seen.groups[0];
  const answer = (newest, key = id) => botAnswer(seen, newest, key, 'bot');
  const mark = botMark(seen, id, 'bot');
  assert.deepEqual([mark.from, mark.to], [day(10), day(12)]);
  // More of the same came since. The mark is still the one of the report they saw.
  assert.deepEqual(answer(seen), { mark });
  assert.deepEqual(answer(site(14)), { mark });
  assert.deepEqual(answer(site(12, { devices: [squareBot(13, 5, { browserVersion: FULL, ...reading(5) })] })), { mark }, 'too few new visits to say anything');

  assert.deepEqual(answer(report()), { refused: 'gone' });
  assert.deepEqual(answer(site(14), 'device:chrome:invented'), { refused: 'unknown' });
  assert.deepEqual(answer(report(walker([20], 300, SECOND)), report(walker([20], 300, SECOND)).groups[0].id), { refused: 'unknown' }, 'a group of the newest report that the person never saw');
  const others = {
    'new visitors who read': { devices: [squareBot(13, 120, { browserVersion: FULL, ...reading(120) })] },
    'a few more who stay on every day': { devices: range(10, 12).map((index) => squareBot(index, 20, { browserVersion: FULL, ...reading(20) })) },
    'three times as many at once': { devices: [squareBot(13, 400, { browserVersion: FULL })] },
    'a much older browser': { devices: [squareBot(13, 90, { browserVersion: '120.0.6099.109' })] },
  };
  for (const [what, more] of Object.entries(others)) assert.deepEqual(answer(site(12, more)), { refused: 'changed' }, what);

  // Visitors who read, and then others on the same screen who do not.
  const readers = report({ devices: [squareBot(12, 200, { browserVersion: FULL, ...reading(200) })] });
  const empty = report({ devices: [squareBot(12, 200, { browserVersion: FULL, ...reading(200) }), squareBot(13, 200, { browserVersion: FULL })] });
  assert.deepEqual(botAnswer(readers, empty, readers.groups[0].id, 'bot'), { refused: 'changed' });
  // The same visits, and Notice says something else about them.
  const named = { ...seen, groups: [{ ...seen.groups[0], verdict: 'bot', leaning: null }] };
  assert.deepEqual([botAnswer(seen, named, id, 'bot'), botAnswer(named, seen, id, 'bot')], [{ refused: 'changed' }, { refused: 'changed' }]);
  // Each difference alone, in a few days beside many, with the same verdict.
  const [group] = seen.groups;
  const days = (engaged, spread = null) => range(1, 12).map((index) => ({ date: day(index), visits: 200, unclear: 0, engaged, version: 148, spread }));
  const shown = { ...seen, groups: [{ ...group, days: days(60, 45) }] };
  const later = (added, over = {}) => botAnswer(shown, { ...shown, groups: [{ ...shown.groups[0], days: [...days(60, 45), { date: day(13), visits: 100, unclear: 0, engaged: 30, version: 148, spread: 45, ...added }], ...over }] }, id, []);
  assert.ok('mark' in later({}));
  for (const added of [{ engaged: 12 }, { engaged: 48 }, { version: 144 }, { spread: 95 }, { spread: 2 }, { visits: 900, engaged: 270 }]) assert.deepEqual(later(added), { refused: 'changed' }, JSON.stringify(added));
  for (const over of [{ leaning: 'people' }, { leaning: null }, { verdict: 'bot' }]) assert.deepEqual(later({}, over), { refused: 'changed' });
  // A damaged group is not there.
  assert.deepEqual(answer({ ...seen, groups: [{ ...seen.groups[0], days: undefined }] }), { refused: 'gone' });
});

test('an answer is not kept when the newest report has the same visits in another row', () => {
  const [then, now] = [soupDays(95, 400), soupDays(130, 400)];
  assert.deepEqual(botAnswer(then, now, then.crowds[0].id, 'bot'), { refused: 'changed' });
  assert.deepEqual(botAnswer(then, report(), then.crowds[0].id, 'bot'), { refused: 'gone' });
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
  const unclearFix = (site) => {
    const found = report(site);
    const [group] = found.groups;
    const corrected = (verdict) => applyBotCorrections(found, [{ id: group.id, verdict }]).groups[0].fix;
    return { verdict: group.verdict, before: group.fix, bot: corrected('bot'), people: corrected('people') };
  };
  // Nobody can tell yet, so there is no rule. Once a person can, it names the device.
  const odd = unclearFix({ devices: everyDay.map((index) => squareBot(index, 1)) });
  assert.deepEqual([odd.verdict, odd.before.conditions, odd.people.conditions], ['unclear', null, null]);
  assert.deepEqual(odd.bot.conditions.screens, ['1366x1366']);
  // A person's word about the group does not make its device rare.
  const common = unclearFix({ devices: [device(5, 900, unread(900))] });
  assert.deepEqual([common.verdict, common.bot.conditions], ['unclear', null]);
  // A confirmed bot keeps its rule, and people get none.
  const known = unclearFix(walker([20], 300));
  assert.deepEqual([known.verdict, known.bot, known.people.conditions], ['bot', known.before, null]);
});

test('long page addresses keep the id of a crowd short and different', () => {
  const long = (end) => `/${'a'.repeat(400)}/${end}`;
  const found = report(together(busyPage(20, long('x'), 900, 400), busyPage(20, long('y'), 900, 400)));
  const ids = found.crowds.map((entry) => entry.id);
  assert.ok(ids.length >= 2 && new Set(ids).size === ids.length);
  assert.ok(ids.every((id) => id.length <= 200));
});

test('Direct visits are read with the same verdicts, also after a correction', () => {
  const found = report({ devices: [squareBot(20, 300), squareBot(20, 100, { sessionDefaultChannelGroup: 'Unassigned' })], landings: onePageEach(20, 400, '1366x1366') });
  const reading = directVisitReading(found);
  assert.deepEqual([reading.visits, reading.bots, reading.botGroups], [28 * 50 + 300, 300, 1]);
  assert.ok(reading.engagedShareWithoutBots > reading.engagedShare);
  const corrected = directVisitReading(applyBotCorrections(found, [{ id: found.groups[0].id, verdict: 'people' }]));
  assert.deepEqual([corrected.bots, corrected.engagedShareWithoutBots], [0, corrected.engagedShare]);
  assert.equal(directVisitReading(detectBots(new Map())), null);
});

test('the finding about Direct visits and the days count the same bots, page crawls included', () => {
  const found = report(together(walker([20], 300), { devices: [remainder(10, 900)], sources: crawl(10, 900, ['es', 'de', 'recipes', 'foods']) }));
  const corrected = applyBotCorrections(found, [{ id: found.groups.find((group) => group.kind === 'page-crawl').id, verdict: 'bot' }]);
  const reading = directVisitReading(corrected);
  assert.deepEqual([reading.bots, reading.botsFromPages], [summarizeBotReport(corrected, day(0), day(LAST)).bots, 900]);
  assert.match(JSON.stringify(directVisitWords(reading)), /1,200/);
});

test('after any answer the days, the share and the finding about Direct visits have the same number of bots', () => {
  // 150 visits to one page that nobody can explain, in both reports.
  const site = (over) => together(walker([21], 160), busyPage(20, '/recipes/soup', 150, 0, over));
  const found = report(site({}));
  const numbers = (corrections) => {
    const corrected = applyBotCorrections(found, corrections);
    const summary = summarizeBotReport(corrected, day(0), day(LAST));
    assertAddsUp(corrected);
    return [summary.bots, summary.share.bots, directVisitReading(corrected).bots, summary.outsideShare];
  };
  const [bot] = found.groups;
  const [crowd] = found.crowds;
  assert.deepEqual(numbers([]), [160, 160, 160, null]);
  assert.deepEqual(numbers([{ id: crowd.id, verdict: 'bot' }]), [310, 310, 310, null]);
  assert.deepEqual(numbers([{ id: crowd.id, verdict: 'bot' }, { id: bot.id, verdict: 'people' }]), [150, 150, 150, null]);
  assert.deepEqual(numbers([{ id: bot.id, verdict: 'people' }]), [0, 0, 0, null]);

  // Two busy pages of one day are other visits, here half of them Direct.
  const two = report(together(...['/recipes/soup', '/recipes/stew'].flatMap((page) => [busyPage(20, page, 75, 25, SEARCH), busyPage(20, page, 75, 25)])));
  const pages = two.crowds.filter((one) => one.kind === 'page').map(({ id }) => ({ id, verdict: 'bot' }));
  assert.equal(pages.length, 2);
  const corrected = applyBotCorrections(two, pages);
  assert.deepEqual([on(corrected, 20).bots, directVisitReading(corrected).bots], [300, 150]);
});

test('reading time that GA4 did not state stays unknown', () => {
  const found = report({ devices: [squareBot(20, 300, { engagedSessions: null })], landings: onePageEach(20, 300, '1366x1366') });
  assert.equal(found.groups[0].technical.engagedShare, null);
  const reading = directVisitReading(found);
  assert.deepEqual([reading.engagedShare, reading.engagedShareWithoutBots], [null, null]);
});

test('a report names Google Analytics in full, and calls no rule safe', () => {
  const site = together(walker([20], 300), classVisit(600), { devices: [oldBrowser(5, 300), remainder(6, 70), remainder(10, 900), ...range(20, 23).flatMap((index) => changing(index))], sources: crawl(10, 900, ['es', 'de', 'recipes', 'foods']) });
  const found = report({ ...site, days: everyDay.filter((index) => index !== 12) });
  const everything = JSON.stringify([found, summarizeBotReport(found, day(0), day(LAST)), directVisitWords(directVisitReading(found)),
    ...found.groups.map((group) => compareBotFix(found, group.id, day(21)))]);
  assert.ok(found.groups.length >= 4 && found.crowds.length > 0);
  assert.doesNotMatch(everything, /GA4|\bsafe\b|could not be checked/i);
});
