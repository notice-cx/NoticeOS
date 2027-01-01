import assert from 'node:assert/strict';
import { test } from 'node:test';
import { botCorrections, botDecisionKey, botMarkNote } from '../packages/contract/src/bot-corrections.mts';
import {
  applyBotCorrections, botMark, compareBotFix, directVisitReading, directVisitWords, summarizeBotReport,
} from '../packages/contract/src/bot-detector.mts';
import { detectBots } from './bot-detector.mts';
import {
  CHROMEBOOK, FULL, LAST, SCHOOL, SEARCH, SQUARE, changing, classVisit, crawl, day, device, everyDay, landing, onePageEach, ordinaryDevices, ordinarySources,
  pagesOnly, range, reading, remainder, report, source, squareBot, together, unread, walker,
} from './test-fixtures/bot-visits.mjs';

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
  const quiet = walker(range(10, 19), 60);
  assert.equal(report(quiet).groups[0].verdict, 'bot');
  // Another version on one day, with every visit engaged. Over the whole group
  // that is less than one visit in ten.
  const [group] = report(together(quiet, { devices: [squareBot(20, 50, { browserVersion: '146.0.0.0', engagedSessions: 50, userEngagementDuration: 1100 })], landings: onePageEach(20, 50, '1366x1366') })).groups;
  assert.deepEqual([group.verdict, group.leaning, group.visits], ['unclear', null, 650]);
});

test('a group stays in the report when a few of its visits read', () => {
  const readers = device(20, 21, { screenResolution: '1280x1200', browserVersion: '131.0.6778.86', sessions: 21, engagedSessions: 11, screenPageViews: 28, userEngagementDuration: 33 });
  const [group] = report({ devices: [...range(1, 15).map((index) => oldBrowser(index, 50)), readers] }).groups;
  assert.deepEqual([group.verdict, group.leaning, group.visits], ['unclear', null, 771]);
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
    'its pages are not known': { devices },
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
  const site = walker([LAST + 1], 300, { provisional: 1 });
  const found = report(site);
  assert.deepEqual(found.groups.map((group) => [group.verdict, group.certainty]), [['bot', 'medium']]);
  assert.equal(report(walker([20], 300)).groups[0].certainty, 'high');
});

test('engaged visits alone do not clear a screen that keeps changing its system, and real reading does', () => {
  const site = (over) => report({ devices: everyDay.flatMap((index) => changing(index, over)) }).groups.map((group) => [group.verdict, group.certainty]);
  assert.deepEqual(site({}), [['bot', 'high']]);
  // A program that waits ten seconds.
  assert.deepEqual(site({ engagedSessions: 8, userEngagementDuration: 200 }), [['bot', 'medium']]);
  assert.deepEqual(site(reading(8)), [['unclear', null]]);
});

test('one contradiction is not enough: what the visits did has to agree', () => {
  const browsing = (sessions) => ({ sessions, engagedSessions: Math.round(sessions * 0.25), screenPageViews: sessions * 2, userEngagementDuration: sessions * 40 });
  const found = report({ devices: [squareBot(20, 300, browsing(300)), device(20, 300, { screenResolution: '390x844', ...unread(300) })] });
  assert.deepEqual(found.groups.map((group) => group.verdict), ['unclear', 'unclear']);
});

test('a phone screen that changes its system and its version is one bot, whatever it says it runs on', () => {
  const found = report({ devices: [
    ...everyDay.flatMap((index) => changing(index)),
    ...everyDay.map((index) => device(index, 15, { ...SEARCH, operatingSystem: 'iOS', screenResolution: '375x812' })),
  ] });
  assert.deepEqual(found.groups.map((group) => [group.verdict, group.visits, group.days.length]), [['bot', 28 * 40, 28]]);
  assert.ok(signs(found.groups[0]).includes('changes-system'));
});

test('that bot is found on its first day, before every system changes its version', () => {
  const visits = (index, operatingSystem, versions) => versions.map((version) =>
    device(index, 12, { operatingSystem, screenResolution: '375x812', browserVersion: `${version}.0.0.0`, ...unread(12) }));
  const site = (...systems) => bots(report({ devices: systems.flatMap(([os, versions]) => visits(LAST, os, versions)) })).length;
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
  assert.deepEqual(kind('120.0.6099.109'), [['bot', 'high', true]]);
  assert.deepEqual(kind('149.0.7827.50'), [['bot', 'medium', false]]);
});

test('one visitor more or less with an old version does not change the verdict', () => {
  // 300 known visits from Windows, and a few more with the bot's own version.
  const days = range(20, 24);
  const visits = (operatingSystem, versions) => days.flatMap((index) => versions.map((version) =>
    device(index, 12, { operatingSystem, screenResolution: '375x812', browserVersion: `${version}.0.0.0`, ...unread(12) })));
  const bot = [...visits('iOS', [118, 119, 120]), ...visits('Android', [118, 119, 120]), ...visits('Windows', [118])];
  const verdicts = range(1, 12).map((old) => bots(report({ days, devices: [...bot, device(20, old, { ...SEARCH, browserVersion: '118.0.5993.70' })] })).length);
  assert.deepEqual(verdicts, verdicts.map(() => 1));
});

test('people on one phone-size screen are not that bot', () => {
  const visit = (index, step, operatingSystem, browserVersion) => ({ ...changing(index)[step], operatingSystem, browserVersion });
  const old = (index, step) => `${118 + ((index + step) % 6)}.0.0.0`;
  const on5 = (systems, version) => (index) => range(0, 4).map((step) => visit(index, step, systems[step % systems.length], version(index, step)));
  const computers = ['Windows', 'Macintosh', 'Linux'];
  assert.equal(bots(report({ devices: everyDay.flatMap(on5(computers, old)) })).length, 1);
  const sites = {
    // A class tries the phone view on computers that are updated together.
    'two versions': on5(computers, (index) => (index % 2 ? '120.0.0.0' : '121.0.0.0')),
    'a new version every week': on5(computers, (index) => `${118 + Math.floor(index / 7)}.0.0.0`),
    'most have one version': (index) => computers.flatMap((operatingSystem) => [[118, 16], [119, 2], [120, 2]].map(([version, visits]) =>
      device(index, visits, { operatingSystem, screenResolution: '375x812', browserVersion: `${version}.0.0.0`, ...unread(visits) }))),
    'the newest versions': on5(computers, (index, step) => `${149 + ((index + step) % 3)}.0.0.0`),
    'full versions': on5(computers, (index, step) => `${118 + ((index + step) % 6)}.0.6778.86`),
    'two computers': on5(['Windows', 'Linux'], old),
    // A phone, and the same phone asking for the desktop site.
    'a phone': on5(['Android', 'Linux'], old),
    'no Windows among them': on5(['iOS', 'Android', 'Macintosh'], old),
  };
  for (const [name, visits] of Object.entries(sites)) assert.deepEqual(bots(report({ devices: everyDay.flatMap(visits) })), [], name);
});

test('a rare screen with a dozen browser versions in one week is a bot, and machines that nobody updates are not', () => {
  const known = { devices: everyDay.map((index) => device(index, 20, SEARCH)) };
  const mixed = (sizes, over = {}) => sizes.map((sessions, step) => device(12, sessions, { screenResolution: '1280x1200', browserVersion: `${110 + step}.0.0.0`, ...unread(sessions), ...over }));
  const judged = (devices, landings = []) => report({ ...together(known, { devices }), landings }).groups.map((group) => [group.verdict, group.certainty]);
  const even = Array(14).fill(40);
  const unclear = [['unclear', null]];
  assert.deepEqual(judged(mixed(even)), [['bot', 'medium']]);
  const people = {
    'the displays of a chain of shops': [mixed(Array(8).fill(70))],
    'the same versions over three months': [range(0, 13).map((step) => device(step * 2, 40, { screenResolution: '1280x1200', browserVersion: `${110 + step}.0.0.0`, ...unread(40) }))],
    'most have one version': [mixed([900, ...even])],
    'a screen that visitors here have': [mixed(even, { screenResolution: '1920x1080' })],
    'a few known visitors have the screen': [[...mixed(Array(14).fill(60)), device(15, 40, { ...SEARCH, screenResolution: '1280x1200' })]],
    'old phones': [mixed(even, { operatingSystem: 'Android' })],
    'some stayed': [mixed(even, { engagedSessions: 15 })],
    'some of it read': [[...mixed(even), device(13, 30, { screenResolution: '1280x1200', browserVersion: '121.0.0.0', sessions: 30, engagedSessions: 12, screenPageViews: 42, userEngagementDuration: 60 })]],
    'always one page': [mixed(even), [landing(12, '/start', 560, { screenResolution: '1280x1200', ...unread(560) })]],
  };
  for (const [name, [devices, landings]] of Object.entries(people)) assert.deepEqual(judged(devices, landings), unclear, name);
});

test('devices that people are known to have are never a bot for the pages they open', () => {
  // An office with the square monitor that is on sale, and handheld computers.
  for (const over of [{ screenResolution: '1920x1920' }, { screenResolution: '1280x1280', operatingSystem: 'Windows' }, { screenResolution: '480x800', operatingSystem: 'Windows' }]) {
    assert.deepEqual(report(walker(range(10, 19), 60, over)).groups.map((group) => [group.verdict, group.leaning]), [['unclear', 'bot']], over.screenResolution);
  }
});

test('an update of its browser does not make a bot a new group', () => {
  const updated = { browserVersion: '147.0.0.0' };
  const before = report(walker(range(0, 13), 60));
  const after = report(walker(range(14, LAST), 60, updated));
  assert.deepEqual(before.groups.map((group) => group.id), after.groups.map((group) => group.id));
  const both = report(together(walker(range(0, 13), 60), walker(range(14, LAST), 60, updated)));
  assert.deepEqual(both.groups.map((group) => [group.id, group.visits, group.verdict]), [[before.groups[0].id, 28 * 60, 'bot']]);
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

test('visits below the list of the page report count as many pages, not as unknown', () => {
  // GA4 lists rows from two visits up and adds up 300 more visits.
  const site = (listed) => report({
    devices: [squareBot(20, 300)],
    landings: [
      ...range(1, 5).map((page) => landing(20, `/guides/${page}`, listed)),
      { ...landing(20, '(remaining rows)', 600), row_grain: 'remainder', screenResolution: '(remaining rows)' },
    ],
  });
  assert.ok(!bots(site(2)).length, 'at two visits a row the pages can be half as many as the visits');
  assert.equal(bots(site(1)).length, 1);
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
  assert.deepEqual([on(found, 20).visits, on(found, 20).unclear, on(found, 20).notChecked], [900, 900, 0]);
  assertAddsUp(found);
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
  const site = walker([21], 100);
  const found = detectBots(new Map([
    ['ga4-visitor-devices', [...ordinaryDevices(range(15, 22)), ...site.devices]],
    ['ga4-visitor-landings', site.landings],
    ['ga4-landing-page-acquisition', [...ordinarySources(range(0, 22)), ...crawl(10, 900, ['es', 'de', 'recipes', 'foods'])]],
  ]));
  const { share, pageOnlyDates, outsideShare } = summarizeBotReport(found, day(0), day(22));
  assert.deepEqual([share.bots, share.visits, share.days, share.basis], [100, 1700, 8, 'devices']);
  assert.equal(pageOnlyDates.length, 15);
  assert.equal(outsideShare, null);

  // A person calls the crawl a bot. Its visits are in no day of the share, so
  // they stand beside it, and never beside a share of zero.
  const corrected = applyBotCorrections(found, [{ id: found.groups.find((group) => group.kind === 'page-crawl').id, verdict: 'bot' }]);
  const whole = summarizeBotReport(corrected, day(0), day(22));
  assert.deepEqual([whole.bots, whole.share.bots, whole.share.visits, whole.outsideShare.bots, whole.outsideShare.dates], [1000, 100, 1700, 900, [day(10)]]);
  // The same for a crowd on a day by device: only the page report shows it.
  const busy = report({ ...walker([21], 100), sources: [source(20, '/recipes/soup', 150, { engagedSessions: 0 })] });
  const crowd = summarizeBotReport(applyBotCorrections(busy, [{ id: busy.crowds[0].id, verdict: 'bot' }]), day(20), day(21));
  assert.deepEqual([crowd.share.bots, crowd.outsideShare.dates], [100, [day(20)]]);
  const before = summarizeBotReport(corrected, day(0), day(20));
  assert.deepEqual([before.bots, before.share, before.outsideShare.bots], [900, null, 900]);
  assert.equal(summarizeBotReport(corrected, day(10), day(10)).share.basis, 'pages');
});

test('a day that GA4 cut is in the counts and not in the share, and the report says so', () => {
  const site = together(walker([20], 300, { provider_truncated: true }), walker([21], 100));
  const found = report(site);
  const summary = summarizeBotReport(found, day(20), day(21));
  assert.deepEqual([summary.bots, summary.share.bots, summary.share.visits, summary.outsideShare.bots], [400, 100, 300, 300]);
  assert.deepEqual(summary.truncatedDates, [day(20)]);
  const cut = summarizeBotReport(found, day(19), day(20));
  assert.deepEqual([cut.state, cut.share, cut.outsideShare.dates], ['bots-found', null, [day(20)]]);
  assert.match(cut.outsideShare.text, /cut/);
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

  // Real visitors with the same device, and there is no rule.
  const shared = report(together(site, { devices: [device(21, 30, { ...SQUARE, ...SEARCH, browserVersion: FULL })] })).groups[0];
  assert.deepEqual([shared.verdict, shared.fix.othersMatched, shared.fix.conditions], ['bot', 30, null]);
  assert.match(shared.fix.affected, /30 visits/);
});

test('only a bot of high certainty gets a rule, and any other says why there is none', () => {
  const sites = {
    'still being counted': walker([LAST + 1], 300, { provisional: 1 }),
    'many versions': { devices: [...everyDay.map((index) => device(index, 20, SEARCH)), ...range(1, 14).map((step) => device(12, 40, { screenResolution: '1280x1200', browserVersion: `${110 + step}.0.0.0`, ...unread(40) }))] },
    unclear: { devices: [squareBot(20, 300)] },
    crawl: { sources: crawl(20, 900, ['es', 'de', 'recipes', 'foods']) },
  };
  for (const [name, site] of Object.entries(sites)) {
    const [group] = report(site).groups;
    assert.notEqual(group.certainty, 'high', name);
    assert.equal(group.fix.conditions, null, name);
    assert.ok(group.fix.text.length > 0 && group.fix.affected.length > 0, name);
  }
});

test('a rule for a phone-size screen covers only the systems that cannot be a phone', () => {
  const { fix, visits } = report({ devices: everyDay.flatMap((index) => changing(index)) }).groups[0];
  assert.deepEqual(fix.conditions, { browsers: ['Chrome'], operatingSystems: ['Windows'], screens: ['375x812'] });
  assert.ok(fix.catches < visits / 2);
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
  const found = report(together(walker([20], 300), { devices: [squareBot(20, 10, SEARCH)] }));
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

/** The answer as the server keeps it: with what the group looked like then. */
const answered = (found, id, verdict) => ({ id, verdict, mark: botMark(found, id) });

test('an answer stays with the visitors it was given about', () => {
  const school = range(5, 9).map((index) => oldBrowser(index, 60, { engagedSessions: 10 }));
  const then = report({ devices: school });
  const [{ id }] = then.groups;
  const word = answered(then, id, 'people');
  const now = (later) => applyBotCorrections(report({ devices: [...school, ...later] }), [word]).groups.find((group) => group.id === id);

  const next = now(range(12, 16).map((index) => oldBrowser(index, 70, { engagedSessions: 9 })));
  assert.deepEqual([next.verdict, next.corrected, next.outdatedCorrection], ['people', { from: 'unclear' }, undefined]);

  // Something else with the same device: Notice's own verdict shows again, in
  // every number, with a word about the answer.
  const others = {
    'ten times as many': range(12, 16).map((index) => oldBrowser(index, 600, { engagedSessions: 100 })),
    'a much older browser': range(12, 16).map((index) => oldBrowser(index, 60, { browserVersion: '112.0.5615.49', engagedSessions: 10 })),
  };
  for (const [name, later] of Object.entries(others)) {
    const group = now(later);
    assert.deepEqual([group.verdict, group.corrected, group.outdatedCorrection], ['unclear', undefined, { verdict: 'people' }], name);
  }
  // A handful of visits says nothing about who they are.
  assert.equal(now([oldBrowser(12, 9, { browserVersion: '112.0.5615.49', engagedSessions: 9 })]).verdict, 'people');
  // Answered again, it counts again.
  const changed = report({ devices: [...school, ...others['ten times as many']] });
  assert.equal(applyBotCorrections(changed, [answered(changed, id, 'people')]).groups[0].verdict, 'people');
  // The first days leave the report and nothing new came: still the same answer.
  assert.equal(applyBotCorrections(report({ devices: school.slice(2) }), [word]).groups[0].verdict, 'people');
});

test('"This is a bot" about one device does not reach pupils with the same browser and screen', () => {
  const bot = range(5, 9).map((index) => device(index, 60, { screenResolution: '1366x768', browserVersion: '131.0.0.0', ...unread(60) }));
  const then = report({ devices: bot });
  const word = answered(then, then.groups[0].id, 'bot');
  const pupils = device(20, 400, { ...CHROMEBOOK, ...unread(400), browserVersion: '119.0.6045.212' });
  const found = applyBotCorrections(report({ devices: [...bot, pupils] }), [word]);
  assert.deepEqual([on(found, 20).bots, on(found, 20).unclear, on(found, 5).bots], [0, 400, 60]);
});

test('an answer about a page crawl covers its days and the ones that follow on', () => {
  const on20 = crawl(20, 600, ['es']);
  const then = pagesOnly(on20);
  const word = answered(then, then.groups[0].id, 'people');
  const later = (index) => crawl(index, 600, ['es']).map((row) => ({ ...row, landingPage: `${row.landingPage}-${index}` }));
  const verdict = (rows) => applyBotCorrections(pagesOnly([...on20, ...rows]), [word]).groups.map((group) => [group.id === word.id, group.verdict]);
  assert.deepEqual(verdict([]), [[true, 'people']]);
  assert.deepEqual(verdict(later(21)), [[true, 'people']]);
  assert.deepEqual(verdict(later(25)), [[true, 'unclear']]);
});

test('an answer about a crowd stays when its first day leaves the report', () => {
  const visits = range(0, 2).map((index) => source(index, '/recipes/soup', 900, { engagedSessions: 0 }));
  const site = (from) => detectBots(new Map([['ga4-landing-page-acquisition', [...ordinarySources(range(from, LAST)), ...visits.slice(from)]]]));
  const then = site(0);
  const word = answered(then, then.crowds[0].id, 'bot');
  for (const from of [0, 1]) {
    const { crowds: [crowd], notes } = applyBotCorrections(site(from), [word]);
    assert.deepEqual([crowd.id, crowd.verdict], [word.id, 'bot']);
    assert.deepEqual([site(from).notes.length, notes.filter((note) => note.kind === 'crowd')], [1, []]);
  }
  // Answered again under that name, it is found again.
  const renamed = applyBotCorrections(site(1), [word]);
  const again = { id: word.id, verdict: 'people', mark: botMark(renamed, word.id) };
  assert.equal(applyBotCorrections(site(1), [again]).crowds[0].verdict, 'people');
});

test('the note with an answer keeps its mark, and words of a person are no mark', () => {
  const found = report(walker([20], 300));
  const mark = botMark(found, found.groups[0].id);
  const key = botDecisionKey(found.groups[0].id);
  const read = (note) => botCorrections([{ kind: 'finding', key, status: 'dismissed', note }])[0];
  assert.deepEqual(read(botMarkNote(mark)), { id: found.groups[0].id, verdict: 'people', mark });
  assert.ok(botMarkNote(mark).length < 2000);
  for (const note of [null, undefined, 'a class from our school', `${botMarkNote(mark).slice(0, 20)}`]) assert.equal(read(note).mark, null);
  assert.equal(botMark(found, 'device:none'), null);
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
  const found = report({ sources: [source(20, long('x'), 900), source(20, long('y'), 900)] });
  const ids = found.crowds.map((crowd) => crowd.id);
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
  const found = report({ ...walker([20], 300), sources: crawl(10, 900, ['es', 'de', 'recipes', 'foods']) });
  const corrected = applyBotCorrections(found, [{ id: found.groups.find((group) => group.kind === 'page-crawl').id, verdict: 'bot' }]);
  const reading = directVisitReading(corrected);
  assert.deepEqual([reading.bots, reading.botsFromPages], [summarizeBotReport(corrected, day(0), day(LAST)).bots, 900]);
  assert.match(JSON.stringify(directVisitWords(reading)), /1,200/);
});

test('reading time that GA4 did not state stays unknown', () => {
  const found = report({ devices: [squareBot(20, 300, { engagedSessions: null })], landings: onePageEach(20, 300, '1366x1366') });
  assert.equal(found.groups[0].technical.engagedShare, null);
  const reading = directVisitReading(found);
  assert.deepEqual([reading.engagedShare, reading.engagedShareWithoutBots], [null, null]);
});

test('a report names Google Analytics in full, and calls no rule safe', () => {
  const site = together(walker([20], 300), classVisit(600), { devices: [oldBrowser(5, 300), remainder(6, 70), ...everyDay.flatMap((index) => changing(index))], sources: crawl(10, 900, ['es', 'de', 'recipes', 'foods']) });
  const found = report({ ...site, days: everyDay.filter((index) => index !== 12) });
  const everything = JSON.stringify([found, summarizeBotReport(found, day(0), day(LAST)), directVisitWords(directVisitReading(found)),
    ...found.groups.map((group) => compareBotFix(found, group.id, day(21)))]);
  assert.ok(found.groups.length >= 4 && found.crowds.length > 0);
  assert.doesNotMatch(everything, /GA4|\bsafe\b|could not be checked/i);
});
