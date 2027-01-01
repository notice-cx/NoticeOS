// One rule for every answer about bots: it decides exactly the visits that its row
// or card shows, and nobody else. This tries it on many made-up sites, each with its
// own readers, campaigns, classes and bots, on every row and card, with both answers,
// with pairs of answers, and with one of them taken back.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { botCorrections, botDecisionKey, botMarkNote } from '../packages/contract/src/bot-corrections.mts';
import { applyBotCorrections, botAnswer, directVisitReading, summarizeBotReport } from '../packages/contract/src/bot-detector.mts';
import { detectBots } from './bot-detector.mts';
import { CHROMEBOOK, DIRECT, FULL, SCHOOL, SEARCH, day, device, landing, range, remainder, source } from './test-fixtures/bot-visits.mjs';

const DAYS = 28;
/** How many days a report looks back on a later morning. */
const WINDOW = 24;
/** The last ones each had a fault that only one site in hundreds has. */
const SEEDS = [...range(1, 120), 1188, 1206, 1376, 1517, 1746, 2484, 10183, 10641, 10973, 20043, 20401];

/** Numbers that look random and are the same in every run. */
function numbers(seed) {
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

const from = (channel, name) => ({ sessionDefaultChannelGroup: channel, sessionSourceMedium: name });
const FAKE = from('Referral', 'cheap-visits.example.net / referral');
const AD = from('Paid Social', 'network.example.org / paid');
const MAIL = from('Email', 'newsletter / email');
const phone = (screenResolution, over = {}) => ({ browser: 'Safari (in-app)', browserVersion: '(not set)', operatingSystem: 'iOS', screenResolution, ...over });
const PHONES = ['390x844', '393x852', '402x874', '430x932', '375x812', '414x896', '440x956', '428x926'].map((screen) => phone(screen));
const USUAL = [
  {}, { screenResolution: '1536x864' }, { operatingSystem: 'Macintosh', screenResolution: '1512x982', browser: 'Safari', browserVersion: '26.1' },
  { operatingSystem: 'Android', screenResolution: '412x915' }, phone('390x844', { browser: 'Safari', browserVersion: '26.1' }), { ...CHROMEBOOK, browserVersion: FULL },
  phone('375x812', { browser: 'Chrome' }),
];
const MANY = range(0, 29).map((kind) => ({ screenResolution: `${1200 + kind * 8}x900` }));
const SYSTEMS = ['Windows', 'iOS', 'Android', 'Macintosh', 'Linux'];

/** Visitors of one kind: how many come on a day, with what, from where, to which
 * page, and how many of them stay. */
function kinds({ between, pick, chance }, busy) {
  const start = between(8, 24);
  const length = pick([1, 1, 2, 3, 6, 15]);
  const during = (visits) => (index) => (index >= start && index < start + length ? visits : 0);
  const some = () => between(100, busy * 2 + 200);
  return {
    fake: () => ({ on: during(some()), devices: pick([[{}], USUAL, MANY]), froms: [FAKE], page: () => '/', stay: 0.01 }),
    ad: () => ({ on: during(some()), devices: PHONES, froms: [AD], page: () => '/offer', stay: pick([0.02, 0.08, 0.25]) }),
    mixedAd: () => ({ on: during(some()), devices: [...PHONES, ...USUAL], froms: [AD], page: () => '/offer', stay: (one) => (one.browser === 'Safari (in-app)' ? 0.03 : 0.7) }),
    mail: () => ({ on: during(some()), devices: pick([USUAL, [phone('375x812', { browser: 'Chrome' })]]), froms: [MAIL], page: (visit) => `/news/${visit % 4}`, stay: pick([0.05, 0.6]) }),
    steadyAd: () => ({ on: () => between(60, 200), devices: PHONES, froms: [AD], page: () => pick(['/offer', '/']), stay: 0.05 }),
    schoolDay: () => ({ on: during(some()), devices: [CHROMEBOOK, ...USUAL], froms: [DIRECT, SCHOOL], page: () => '/lessons/plants', stay: pick([0.1, 0.4, 0.7]) }),
    sharedLink: () => ({ on: during(some()), devices: pick([MANY, PHONES, [CHROMEBOOK]]), froms: [DIRECT], page: () => '/guides/soup', stay: pick([0, 0.15, 0.6]) }),
    square: () => ({ on: chance(0.5) ? during(some()) : () => between(20, busy), devices: [{ operatingSystem: 'Macintosh', screenResolution: '1366x1366', browserVersion: '145.0.0.0' }], froms: [DIRECT], page: (visit) => `/items/${visit}`, stay: 0 }),
    phoneBot: () => ({ on: during(some()), devices: SYSTEMS.flatMap((operatingSystem) => [118, 120, 122, 124].map((version) => ({ operatingSystem, screenResolution: '375x812', browserVersion: `${version}.0.0.0` }))), froms: [DIRECT], page: (visit) => `/items/${visit}`, stay: 0 }),
    lookups: () => ({ on: during(between(300, 700)), devices: MANY, froms: [DIRECT], page: (visit) => `/items/${visit}`, stay: 0.5 }),
    unknown: () => ({ on: during(some()), devices: [null], froms: [pick([DIRECT, FAKE, SCHOOL])], page: () => '/recipes/stew', stay: pick([0, 0.6]) }),
  };
}

/** One name, or one shared row of small names, for other visitors on later days:
 * mail scanners and then the readers, a fake name and then a real post, small spam
 * sites and then small links, and a club mail that loses its own row. */
function kindsThatFollow({ between, pick }, busy) {
  const start = between(10, 18);
  const on = (...visits) => (index) => visits[index - start] ?? 0;
  const some = () => between(40, busy * 2 + 200);
  const small = (channel, name, count) => range(1, count).map((site) => from(channel, `${name}-${site}.example.net / referral`));
  const shared = (over) => ({ devices: [{}], page: () => '/', stay: 0, ...over });
  return {
    scanners: () => shared({ on: on(between(100, 700), 0, 0, 0, pick([0, 0, 300])), froms: [MAIL], page: () => '/news/1' }),
    mailReaders: () => shared({ on: on(pick([0, 0, 120]), some(), some(), some()), devices: pick([PHONES, USUAL]), froms: [MAIL], page: () => '/news/1', stay: 0.04 }),
    fakePost: () => shared({ on: on(some(), some()), froms: [AD] }),
    realPost: () => shared({ on: on(0, 0, pick([0, some()]), some(), some()), devices: PHONES, froms: [AD], page: () => '/story', stay: 0.03 }),
    smallSpam: () => shared({ on: on(between(100, 240), 0, 0, 0, between(0, 120)), froms: small('Referral', 'spam', 4) }),
    smallLinks: () => shared({ on: on(0, 0, ...range(0, 6).map(() => between(20, 90))), devices: PHONES, froms: small('Referral', 'blog', 3), page: () => '/guides/one', stay: 0.03 }),
    club: () => shared({ on: (index) => (index === 1 ? 60 : index === start + pick([0, 2]) ? 55 : 0), devices: PHONES, froms: small('Referral', 'club', 1), page: () => '/event', stay: 0.03 }),
  };
}

const COMPUTER = { screenResolution: '1600x900' };
/** What a bot has, and what the real people have who come after it. */
const ORDINARY = [
  [COMPUTER], [{ ...COMPUTER, browserVersion: '109.0.5414.120' }], [{ ...COMPUTER, browserVersion: '148.0.0.0' }],
  [{ ...COMPUTER, browserVersion: '148.0.0.0' }, COMPUTER], [{ ...COMPUTER, browserVersion: '109.0.5414.120' }, COMPUTER], [COMPUTER, COMPUTER, 0.05],
];
const ODD = [
  [{ operatingSystem: 'Macintosh', screenResolution: '1366x1366' }], [{ screenResolution: '390x844' }], [{ screenResolution: '1280x9000' }],
  SYSTEMS.flatMap((operatingSystem) => [118, 120, 122, 124].map((version) => ({ operatingSystem, screenResolution: '375x812', browserVersion: `${version}.0.0.0` }))),
];
/** A bot, and then a real crowd with the same device. */
function crowdAfterBot({ between }, busy, [bot, crowd, views], stay) {
  const start = between(10, 15);
  const pause = start + between(1, 6);
  const [size, people] = [between(100, busy + 200), between(20, busy * 2 + 200)];
  const both = { froms: [DIRECT], page: () => '/', views };
  return [
    { ...both, who: 'bot', on: (index) => (index >= start && index < pause ? size : 0), devices: bot, stay: 0 },
    { ...both, who: 'crowd', on: (index) => (index >= pause + 1 ? people : 0), devices: crowd, stay },
  ];
}
const kindsOnOneComputer = (random, busy) => ({
  school: () => { const [bot, crowd = bot, views = 1] = random.pick(ORDINARY); return crowdAfterBot(random, busy, [[bot], [crowd], views], random.pick([0, 0.03, 0.1])); },
});
const kindsOnOddDevices = (random, busy) => ({
  readers: () => { const devices = random.pick(ODD); return crowdAfterBot(random, busy, [devices, devices, 1], 0.6); },
});

/** The reports of a made-up site, how many of its usual readers came on a day, and
 * the visits of its named streams. */
function madeUp(seed, kindsOf = kinds) {
  const random = numbers(seed);
  const { next, between, pick, chance } = random;
  const busy = pick([80, 200, 500]);
  const readers = { on: (index) => Math.round(busy * (index % 7 < 5 ? 1 : 0.6) * (0.9 + next() * 0.2)), devices: USUAL, froms: [SEARCH, SEARCH, SEARCH, DIRECT], page: () => pick(['/', '/', '/guides/one', '/guides/two', '/recipes/soup', '/lessons/stars']), stay: 0.65 };
  const all = kindsOf(random, busy);
  const names = Object.keys(all).length === 1 ? Object.keys(all) : range(1, between(1, 4)).map(() => pick(Object.keys(all)));
  const streams = [readers, ...names.flatMap((name) => all[name]())];
  // Google adds up what does not fit its list, leaves days out, and is late.
  const listed = pick([150, 150, 40, 12]);
  const noDevices = chance(0.2) ? between(5, 20) : 0;
  const noLandings = chance(0.3);
  const late = pick([0, 0, 3]);
  // On every fourth site the two reports disagree: one counts visits that the
  // other does not have.
  const lost = numbers(seed + 50_000);
  const lostPart = lost.chance(0.25) ? 0.15 : 0;
  const rows = { devices: [], landings: [], sources: [] };
  const usual = [];
  const came = { bot: [], crowd: [] };
  for (const index of range(0, DAYS - 1)) {
    const maps = { devices: new Map(), landings: new Map(), sources: new Map() };
    const add = (map, key, over, stayed, views = 1) => {
      const row = map.get(key) ?? { ...over, sessions: 0, engagedSessions: 0, screenPageViews: 0, userEngagementDuration: 0 };
      map.set(key, row);
      row.sessions += 1;
      row.engagedSessions += stayed ? 1 : 0;
      row.screenPageViews += stayed ? 2 : views;
      row.userEngagementDuration += stayed ? 70 : 0;
    };
    for (const [step, { on, devices, froms, page, stay, who, views }] of streams.entries()) {
      const visits = on(index);
      if (step === 0) usual.push(visits);
      if (who) came[who].push(visits);
      for (const visit of range(1, visits)) {
        const [one, origin, landingPage] = [pick(devices), pick(froms), page(visit)];
        const stayed = next() < (typeof stay === 'function' ? stay(one) : stay);
        add(maps.sources, JSON.stringify([landingPage, origin]), { landingPage, ...origin }, stayed);
        if (step > 0 && lost.next() < lostPart) continue;
        const shown = one ?? { browser: '(not set)', browserVersion: '(not set)', operatingSystem: '(not set)', screenResolution: '(not set)' };
        add(maps.devices, JSON.stringify([shown, origin]), { ...shown, ...origin }, stayed, views);
        add(maps.landings, JSON.stringify([shown.screenResolution ?? '', landingPage, origin]), { landingPage, screenResolution: shown.screenResolution ?? '1920x1080', ...origin }, stayed);
      }
    }
    const provisional = index >= DAYS - late ? 1 : 0;
    const list = (map, make, most) => {
      const sorted = [...map.values()].sort((one, other) => other.sessions - one.sessions);
      const rest = sorted.slice(most).reduce((total, row) => total + row.sessions, 0);
      return [...sorted.slice(0, most).map(make), ...(rest > 0 ? [remainder(index, rest)] : [])].map((row) => ({ ...row, provisional }));
    };
    if (index >= noDevices) rows.devices.push(...list(maps.devices, (row) => device(index, row.sessions, row), listed));
    if (index >= noDevices && !noLandings) rows.landings.push(...list(maps.landings, (row) => landing(index, row.landingPage, row.sessions, row), 250));
    rows.sources.push(...[...maps.sources.values()].map((row) => ({ ...source(index, row.landingPage, row.sessions, row), provisional })));
  }
  const reports = Object.entries({ 'ga4-visitor-devices': rows.devices, 'ga4-visitor-landings': rows.landings, 'ga4-landing-page-acquisition': rows.sources });
  const until = (last) => detectBots(new Map(reports.map(([name, list]) => [name, list.filter((row) => row.report_date <= day(last))])));
  /** As Google shows it in the morning after a day: that day is not counted to its
   * end yet, and the first days have left the report. */
  const morningAfter = (last) => detectBots(new Map(reports.map(([name, list]) => [name, list
    .filter((row) => row.report_date <= day(last) && row.report_date > day(last - WINDOW))
    .map((row) => (row.report_date < day(last) ? row : { ...row, provisional: 1, ...Object.fromEntries(
      ['sessions', 'engagedSessions', 'screenPageViews', 'userEngagementDuration'].filter((field) => field in row).map((field) => [field, Math.ceil(row[field] * 0.6)])) }))])));
  return { names, until, morningAfter, usual, came };
}

const PLACES = ['bots', 'unclear', 'people', 'notChecked'];
const itemsOf = ({ groups, crowds }) => [...groups, ...crowds];
const placesOn = (report) => new Map(report.days.map((entry) => [entry.date, PLACES.map((place) => entry[place] ?? 0)]));
const sum = (values) => values.reduce((total, value) => total + value, 0);

/** Where the days count the visits that a row or a card shows, as it says itself. */
function shownBy(item) {
  return new Map(item.days.map((entry) => {
    const { visits = entry.extra, unclear = 0, notChecked = 0 } = entry;
    const certain = visits - unclear - notChecked;
    if (item.kind === 'page-crawl' || (item.status && item.verdict === 'unclear')) return [entry.date, [0, visits - notChecked, 0, notChecked]];
    return [entry.date, item.verdict === 'bot' ? [certain, unclear, 0, notChecked] : [0, unclear, certain, notChecked]];
  }));
}
/** The days when a person has decided these visits. */
function moved(places, item, verdict) {
  const shown = shownBy(item);
  return new Map([...places].map(([date, before]) => {
    const own = shown.get(date);
    if (!own) return [date, before];
    const after = before.map((visits, index) => visits - own[index]);
    after[verdict === 'bot' ? 0 : 2] += sum(own);
    return [date, after];
  }));
}
/** What a person says about a row, as the store keeps it and gives it back. */
const answer = (report, item, verdict, earlier = []) => {
  const { mark, refused } = botAnswer(report, report, item.id, earlier);
  assert.equal(refused, undefined);
  const [word] = botCorrections([{ kind: 'finding', key: botDecisionKey(item.id), status: verdict === 'bot' ? 'marked' : 'dismissed', note: botMarkNote(mark) }]);
  return word;
};

/** What the rule says about these answers, checked on one report. */
function check(report, answers, usual) {
  const corrected = applyBotCorrections(report, answers.map(({ word }) => word));
  const expected = answers.reduce((places, { item, word }) => moved(places, item, word.verdict), placesOn(report));
  assert.deepEqual(placesOn(corrected), expected, 'the days moved other visits than the rows showed');
  const decided = new Set(answers.map(({ item }) => item.id));
  for (const [index, item] of itemsOf(corrected).entries()) {
    const before = itemsOf(report)[index];
    if (decided.has(before.id)) assert.equal(item.verdict, answers.find((one) => one.item.id === before.id).word.verdict);
    else assert.deepEqual(item, before, 'an answer changed a row that it was not about');
  }
  for (const entry of corrected.days) {
    assert.equal(sum(PLACES.map((place) => entry[place] ?? 0)), entry.visits, 'a day no longer adds up');
    // A busy day is larger than the usual one, and not by its usual readers. How
    // many came on that very day is not known, so a card can be a tenth off.
    const before = report.days.find((one) => one.date === entry.date);
    const index = Math.round((Date.parse(entry.date) - Date.parse(day(0))) / 86_400_000);
    if (before.basis === 'devices') assert.ok(entry.people >= Math.min(before.people, usual[index] - before.notChecked) * 0.85 - 10, `usual readers of ${entry.date} became bots: ${entry.people} of ${usual[index]} are left`);
  }
  const { bots, share } = summarizeBotReport(corrected, day(0), day(DAYS - 1));
  assert.ok((directVisitReading(corrected)?.bots ?? 0) <= (bots ?? 0) && (share?.bots ?? 0) <= (bots ?? 0));
  return corrected;
}

const VERDICTS = ['bot', 'people'];
const sites = SEEDS.map((seed) => ({ seed, ...madeUp(seed) }));
/** Every site is tried, so that a fault shows how common it is. */
function onEverySite(check, tried = sites) {
  const faults = tried.flatMap((site) => {
    try {
      check(site);
      return [];
    } catch (error) {
      return [`site ${site.seed} (${site.names.join(', ')}): ${error.message.split('\n')[0]}`];
    }
  });
  assert.equal(faults.length, 0, `${faults.length} of ${tried.length} sites:\n${faults.slice(0, 8).join('\n')}`);
}

test('the made-up sites have every kind of row and card, and visits that could be in two of them', () => {
  const items = sites.flatMap(({ until }) => itemsOf(until(DAYS - 1)));
  const count = (kind, verdict) => items.filter((item) => item.kind === kind && item.verdict === verdict).length;
  for (const [kind, verdict] of [['device', 'bot'], ['device', 'unclear'], ['campaign', 'unclear'], ['page-crawl', 'unclear'], ['page', 'unclear'], ['page', 'people'], ['source', 'people'], ['busy-days', 'unclear']]) {
    assert.ok(count(kind, verdict) >= 3, `${count(kind, verdict)} ${kind} ${verdict}`);
  }
  assert.ok(items.some((item) => item.evidence.some(({ sign }) => sign === 'in-other-rows')));
  assert.ok(items.some((item) => item.days.some((entry) => entry.notChecked)));
});

test('every visit is in one row or card at most, and the days count it where the row says', () => {
  onEverySite(({ until }) => {
    const report = until(DAYS - 1);
    const all = new Map(report.days.map(({ date }) => [date, [0, 0, 0, 0]]));
    for (const item of itemsOf(report)) {
      assert.equal(item.visits, sum(item.days.map((entry) => entry.visits ?? entry.extra)));
      for (const [date, shown] of shownBy(item)) all.set(date, all.get(date).map((visits, index) => visits + shown[index]));
    }
    const hidden = report.groupsNotListed.visits;
    for (const [date, places] of placesOn(report)) {
      const [bots, unclear, people, notChecked] = all.get(date);
      assert.ok(bots === places[0] && unclear <= places[1] && unclear >= places[1] - hidden && people <= places[2] && notChecked <= places[3], `${date}: ${all.get(date)} in rows, ${places} in the day`);
    }
  });
});

test('one campaign is one row, with its source in the name', () => {
  onEverySite(({ until }) => {
    const campaigns = until(DAYS - 1).groups.filter(({ kind }) => kind === 'campaign');
    assert.equal(new Set(campaigns.map(({ name }) => name)).size, campaigns.length);
    for (const { name } of campaigns) assert.match(name, /^Visits from .+ that read nothing$/);
    assert.ok(campaigns.length <= 4, campaigns.map(({ name }) => name).join());
  });
});

test('an answer decides the visits that its row or card shows, and nobody else', () => {
  onEverySite(({ until, usual }) => {
    const report = until(DAYS - 1);
    for (const item of itemsOf(report)) for (const verdict of VERDICTS) check(report, [{ item, word: answer(report, item, verdict) }], usual);
  });
});

test('two answers decide the visits of both, in any order, and taking one back leaves the other', () => {
  onEverySite(({ until, usual }) => {
    const report = until(DAYS - 1);
    const items = itemsOf(report).slice(0, 12);
    for (const [index, one] of items.entries()) for (const other of items.slice(index + 1)) for (const verdict of VERDICTS) for (const second of VERDICTS) {
      const first = { item: one, word: answer(report, one, verdict) };
      const then = { item: other, word: answer(report, other, second, [first.word]) };
      assert.deepEqual(then.word, answer(report, other, second), 'an earlier answer changed what the person saw in another row');
      const both = check(report, [first, then], usual);
      assert.deepEqual(applyBotCorrections(report, [then.word, first.word]), both);
      assert.deepEqual(check(report, [then], usual), applyBotCorrections(report, [then.word]));
    }
    assert.deepEqual(applyBotCorrections(report, []), report);
  });
});

test('on later days an answer still decides its own visits, and no row that stood beside it', () => {
  onEverySite(({ seed, until }) => {
    if (seed % 3 !== 0) return;
    for (const morning of [14, 20, 24]) {
      const then = until(morning);
      const beside = new Set(itemsOf(then).map(({ id }) => id));
      const later = [1, 3].map((days) => until(morning + days));
      for (const item of itemsOf(then)) for (const verdict of VERDICTS) {
        const word = answer(then, item, verdict);
        for (const report of later) {
          const corrected = applyBotCorrections(report, [word]);
          for (const other of itemsOf(corrected)) {
            if (other.id !== item.id && beside.has(other.id)) assert.equal(other.corrected, undefined, `"${verdict}" about ${item.id} also decided ${other.id}`);
            const isSeen = other.days.some(({ date }) => date >= word.mark.from && date <= word.mark.to);
            if (other.id === item.id && isSeen) assert.equal(other.verdict, verdict, `"${verdict}" about ${item.id} is lost`);
          }
          for (const entry of corrected.days) assert.equal(sum(PLACES.map((place) => entry[place] ?? 0)), entry.visits);
        }
      }
    }
  });
});

/** What a row or a card showed on each day, as the person saw it. */
const visitsOf = (item) => new Map(item.days.map((entry) => [entry.date, entry.visits ?? entry.extra]));

/** The kind of a row. A device is named after what is odd about it, and `odd` is one
 * that ordinary readers do not have. */
const kindOf = ({ kind, id }) => (kind !== 'device' ? kind : ['unread', 'short-version', 'old-version', 'no-pages'].find((name) => id.endsWith(`:${name}`)) ?? 'odd');
const MORNINGS = [13, 14, 15, 17, 20, 21, 24, 27];

test('"a bot" never decides a visit that the row did not show, whatever row it is, unless ordinary readers do not have the device', () => {
  const followed = [...sites.filter(({ seed }) => seed <= 50), ...[kindsThatFollow, kindsOnOneComputer].flatMap((kindsOf) => range(1, kindsOf === kindsThatFollow ? 50 : 30).map((seed) => ({ seed, ...madeUp(seed, kindsOf) })))];
  const tried = new Map();
  let renamed = 0;
  onEverySite(({ morningAfter }) => {
    const reports = MORNINGS.map(morningAfter);
    for (const [index, then] of reports.entries()) for (const item of itemsOf(then).filter((one) => kindOf(one) !== 'odd')) {
      const word = answer(then, item, 'bot');
      const shown = visitsOf(item);
      for (const [later, report] of reports.slice(index).entries()) {
        const ahead = MORNINGS[index + later] - MORNINGS[index];
        const corrected = applyBotCorrections(report, [word]);
        // A busy time is named after its first day, and that can change.
        // One can also become two.
        const nameOf = (id) => id.slice(0, id.lastIndexOf(':'));
        const isSame = (one) => one.id === item.id || (item.title !== undefined && nameOf(one.id) === nameOf(item.id) && one.days.some(({ date }) => shown.has(date)));
        const now = itemsOf(report).flatMap((one, place) => (isSame(one) ? [{ visits: visitsOf(one), corrected: itemsOf(corrected)[place] }] : []));
        if (now.length > 1 || (now.length === 1 && !itemsOf(report).some(({ id }) => id === item.id))) renamed += 1;
        assert.equal(new Set(itemsOf(corrected).map(({ id }) => id)).size, itemsOf(corrected).length, 'two rows have one name');
        for (const [position, entry] of corrected.days.entries()) {
          const before = report.days[position];
          const called = (entry.bots ?? 0) - (before.bots ?? 0);
          const most = shown.get(entry.date) ?? 0;
          assert.ok(called <= most, `${ahead} days after "bot" about ${item.id}, ${called} visits of ${entry.date} became bots, and the row had shown ${most}`);
          // What it did show stays decided, as far as the row still has it.
          if (now.length > 0) assert.equal(called, Math.min(most, sum(now.map(({ visits }) => visits.get(entry.date) ?? 0))), `${ahead} days after "bot" about ${item.id}, on ${entry.date}`);
          assert.equal(sum(PLACES.map((place) => entry[place] ?? 0)), entry.visits);
          if (called > 0 && ahead > 0) tried.set(kindOf(item), (tried.get(kindOf(item)) ?? 0) + 1);
        }
        // The person can answer again about the visits left out, unless they are few.
        for (const { visits, corrected: row } of now) {
          const open = sum([...visits].map(([date, count]) => Math.max(0, count - (shown.get(date) ?? 0))));
          assert.equal(row.outdatedCorrection?.visits ?? 0, open < 20 ? 0 : open, `${item.id} does not say what the answer leaves out`);
        }
      }
    }
  }, followed);
  for (const kind of ['campaign', 'page-crawl', 'page', 'source', 'busy-days', 'unread', 'short-version', 'old-version', 'no-pages']) assert.ok(tried.get(kind) > 0, `no ${kind} was followed`);
  assert.ok(renamed > 0, 'no busy time got another name');
});

test('visits that a person called real people are never a bot later, whatever row they are in', () => {
  /** Browser and screen, which a visit keeps. */
  const deviceOf = (id) => id.split(':').filter((part, index) => index === 1 || /^\d+x\d+$/.test(part)).join();
  /** Also its system, unless the row is about a whole screen. */
  const canBeIn = (id, row) => deviceOf(id) === deviceOf(row) && (row.endsWith(':many-systems') || id.split(':')[2] === row.split(':')[2]);
  let followed = 0;
  let later = 0;
  onEverySite(({ morningAfter }) => {
    const reports = MORNINGS.map(morningAfter);
    const botsOf = (report) => report.groups.filter((group) => group.verdict === 'bot');
    for (const [index, then] of reports.entries()) for (const report of reports.slice(index + 1)) {
      const beside = new Set(itemsOf(then).map(({ id }) => id));
      const added = botsOf(report).filter(({ id }) => !beside.has(id));
      if (added.length === 0) continue;
      for (const item of itemsOf(then)) {
        const word = answer(then, item, 'people');
        const corrected = applyBotCorrections(report, [word]);
        const rows = added.filter(({ id }) => item.kind !== 'device' || deviceOf(id) === deviceOf(item.id));
        for (const [date, shown] of visitsOf(item)) {
          const [before, after] = [report, corrected].map(({ days }) => days.find((entry) => entry.date === date)?.bots ?? 0);
          // What the answered row does not have any more, as far as new bots can have it.
          const own = sum(itemsOf(corrected).filter((one) => one.corrected && (one.answeredAs ?? one.id) === item.id).map((one) => visitsOf(one).get(date) ?? 0));
          const moved = Math.min(shown - own, sum(rows.map((row) => (shownBy(row).get(date) ?? [0])[0])));
          assert.ok(before - after >= moved, `${moved} visits of ${date} from ${item.id} became bots`);
          if (moved > 0) followed += 1;
        }
        const last = item.days.at(-1).date;
        for (const row of item.kind === 'device' ? rows.filter(({ id }) => canBeIn(item.id, id)) : []) {
          const now = corrected.groups.find(({ id }) => id === row.id);
          for (const entry of now.verdict === 'bot' ? now.days.filter(({ date }) => date > last) : []) {
            assert.equal(entry.unclear + (entry.calledPeople ?? 0), entry.visits, `visits of ${entry.date} can be those of ${item.id}`);
            later += 1;
          }
        }
        for (const entry of corrected.days) assert.equal(sum(PLACES.map((place) => entry[place] ?? 0)), entry.visits);
      }
    }
  }, sites.filter(({ names }) => names.includes('phoneBot')));
  assert.ok(followed > 0, 'no such visits came into a row that Notice calls a bot');
  assert.ok(later > 0, 'nobody came to such a row on a later day');
});

test('"a bot" about an odd device goes on, and leaves out the people who begin to use it and read', () => {
  const goesOn = new Map();
  onEverySite(({ morningAfter, came }) => {
    const firstReader = came.crowd.findIndex((visits) => visits > 0);
    const reports = MORNINGS.map(morningAfter);
    for (const [index, then] of reports.entries()) for (const item of itemsOf(then).filter((one) => kindOf(one) === 'odd' && one.verdict !== 'bot')) {
      // The person saw the bot alone.
      if (item.days.some(({ date }) => date >= day(firstReader))) continue;
      const word = answer(then, item, 'bot');
      for (const report of reports.slice(index)) {
        const corrected = applyBotCorrections(report, [word]);
        const called = corrected.days.map(({ date, bots }) => [date, bots ?? 0]);
        // Fewer than 50 visits at once are too few to compare how many stay.
        const readers = sum(called.map(([date, bots]) => (date >= day(firstReader) ? bots : 0)));
        assert.ok(readers < 50, `${readers} readers on ${item.id} became bots`);
        const [sign] = item.evidence;
        if (called.some(([date, bots]) => bots > 0 && date > word.mark.to)) goesOn.set(sign.sign, (goesOn.get(sign.sign) ?? 0) + 1);
      }
    }
  }, range(1, 40).map((seed) => ({ seed, ...madeUp(seed, kindsOnOddDevices) })));
  for (const sign of ['square-screen', 'phone-screen', 'page-long-screen', 'changes-system']) assert.ok(goesOn.get(sign) > 0, `no ${sign} went on`);
});
