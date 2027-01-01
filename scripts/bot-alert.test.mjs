import assert from 'node:assert/strict';
import { test } from 'node:test';
import { botAlertWords, planBotAlerts, readBotAlertFacts } from '../packages/contract/src/bot-alert.mts';
import { applyBotCorrections, botMark, correctDirectVisitFinding, directVisitReading, directVisitWords } from '../packages/contract/src/bot-detector.mts';
import { botCorrections, botDecisionKey, isBotDecisionKey } from '../packages/contract/src/bot-corrections.mts';
import { detectBots } from './bot-detector.mts';
import {
  LAST, SEARCH, classVisit, crawl, day, device, everyDay, ordinaryDevices, ordinarySources, pagesOnly, range, report, squareBot, unread, walker, walkedPages,
} from './test-fixtures/bot-visits.mjs';

// The alert is read one morning after another, each with the days Google had
// counted by then, as it is on a live site.

const SQUARE_BOT = report(walker([20], 300)).groups[0].id;
const SECOND = { operatingSystem: 'Windows', screenResolution: '1600x1600' };
const people = (id) => ({ id, verdict: 'people' });
const words = (alert) => botAlertWords(alert.facts);
/** Text without the spaces that keep a month and its day together. */
const plain = (value) => value.replaceAll('\u00a0', ' ');

/** The newest three days are still being counted. An odd device opens every page
 * once, which is what makes it a bot here. */
const morning = (index, { devices = [], landings = walkedPages(devices), sources = [], posthog = [], first = 0, usual = ordinaryDevices } = {}) => {
  const seen = (rows) => rows.filter((row) => row.report_date <= day(index) && row.report_date >= day(first))
    .map((row) => ({ ...row, provisional: row.provisional || row.report_date > day(index - 3) }));
  const days = range(first, index);
  return detectBots(new Map([
    ['ga4-visitor-devices', seen([...usual(days), ...devices])],
    ['ga4-visitor-landings', seen(landings)],
    ['ga4-landing-page-acquisition', seen([...ordinarySources(days), ...sources])],
    ['posthog-web-daily', posthog],
  ]));
};

/** A site's alerts, as the store keeps them. */
function inbox() {
  const alerts = [];
  const events = [];
  return {
    alerts, events,
    read(found, index, corrections = []) {
      const stored = [...alerts].sort((left, right) => Number(right.open) - Number(left.open));
      for (const { change, id, facts } of planBotAlerts(found, corrections, stored, day(index + 1))) {
        // The store keeps the facts as JSON.
        const kept = readBotAlertFacts(JSON.parse(JSON.stringify(facts)));
        if (change === 'raise') alerts.push({ id: alerts.length + 1, open: true, facts: kept });
        else Object.assign(alerts.find((alert) => alert.id === id), { facts: kept, ...(change === 'update' ? {} : { open: change === 'reopen' }) });
        if (change !== 'update') events.push(`${change} ${index}`);
      }
      return alerts.filter((alert) => alert.open);
    },
  };
}

/** Every morning from the first to the last, and what happened to the alerts. */
function mornings(site, { from = 7, to = LAST, corrections = () => [] } = {}) {
  const box = inbox();
  for (const index of range(from, to)) box.read(morning(index, site), index, corrections(index));
  return box;
}

// ---------------------------------------------------------------------------
// When it is raised
// ---------------------------------------------------------------------------

test('a burst on one day raises one alert the next morning, and it closes when the bot stays away', () => {
  const box = mornings({ devices: [squareBot(12, 160)] });
  // Day 12 is read on morning 12. Its fifth counted day without the bot is 17,
  // and Google has counted that one on morning 20.
  assert.deepEqual(box.events, ['raise 12', 'close 20']);
  const first = inbox();
  const [alert] = first.read(morning(12, { devices: [squareBot(12, 160)] }), 12);
  assert.equal(plain(words(alert).headline), 'A bot made 44% of the visits on Sep 13 — 160 of 360');
  // How much was read can change until Google has counted the day.
  assert.match(plain(words(alert).hint), /^Notice is fairly sure\. Visits and rates for this day include it\. Google is still counting Sep 13/);
  assert.match(words(box.alerts[0]).hint, /not been back for 5 days/);
  assert.equal(box.alerts[0].facts.certainty, 'high');
});

test('a bot that stays raises one alert, not one a day', () => {
  const site = { devices: range(12, LAST).map((index) => squareBot(index, 120 + (index % 4) * 90)) };
  const box = mornings(site);
  assert.deepEqual(box.events, ['raise 12']);
  assert.deepEqual([box.alerts[0].facts.from, box.alerts[0].facts.to], [day(12), day(LAST)]);
  assert.match(plain(words(box.alerts[0]).headline), /from Sep 13 to Sep 28/);
  // A pause of a few days does not make it another burst.
  const paused = mornings({ devices: site.devices.filter((row) => ![16, 17, 18, 19].some((index) => row.report_date === day(index))) });
  assert.deepEqual(paused.events, ['raise 12']);
});

test('a bot that was always there raises nothing, small or large', () => {
  // About 1% of the visits of a site ten times as large.
  const busy = (days) => range(1, 10).flatMap(() => ordinaryDevices(days));
  const small = { usual: busy, devices: everyDay.map((index) => squareBot(index, 25)) };
  assert.equal(morning(LAST, small).groups[0].verdict, 'bot');
  assert.deepEqual(mornings(small).events, []);
  assert.deepEqual(mornings({ devices: everyDay.map((index) => squareBot(index, 150 + (index % 3) * 40)) }).events, []);
  // Twice its usual visits is news again.
  assert.deepEqual(mornings({ devices: everyDay.map((index) => squareBot(index, index === 20 ? 500 : 60)) }).events.slice(0, 1), ['raise 20']);
});

test('a bot below a fifth of the day, or below 50 visits, raises nothing', () => {
  assert.deepEqual(mornings({ devices: [squareBot(12, 48)] }).events, []);
  assert.deepEqual(mornings({ devices: [squareBot(12, 49)], usual: (days) => ordinaryDevices(days).filter((row) => row.sessions === 60) }).events, []);
  const [alert] = mornings({ devices: [squareBot(12, 50)] }, { to: 12 }).alerts;
  assert.equal(alert.facts.bots, 50);
});

test('a class, an unclear group and a page crawl raise nothing', () => {
  const unclear = { devices: [device(20, 900, unread(900))] };
  assert.deepEqual(morning(LAST, unclear).groups.map((group) => group.verdict), ['unclear']);
  for (const site of [classVisit(600), classVisit(6000), unclear]) assert.deepEqual(mornings(site).events, []);

  const rows = crawl(LAST, 900, ['es', 'de', 'recipes', 'foods']);
  const quiet = everyDay.map((index) => ({ report_date: day(LAST), date: day(index), sessions: 1, estimated_sessions: 180 }));
  for (const pages of [pagesOnly(rows), pagesOnly(rows, [['posthog-web-daily', quiet]])]) {
    assert.deepEqual(pages.groups.map((group) => group.verdict), ['unclear']);
    assert.deepEqual(inbox().read(pages, LAST), []);
  }
});

test('bots that come together are one burst, also when each is small', () => {
  const two = mornings({ devices: [squareBot(12, 300), squareBot(12, 200, SECOND)] }, { to: 13 });
  assert.deepEqual(two.events, ['raise 12']);
  assert.match(words(two.alerts[0]).headline, /^2 bots made 71% .* 500 of 700$/);

  // One bot that changes its screen looks like ten.
  const screens = range(1, 10).map((step) => squareBot(12, 50, { screenResolution: `13${step + 10}x13${step + 10}` }));
  const many = mornings({ devices: screens }, { to: 13 });
  assert.deepEqual(many.events, ['raise 12']);
  assert.match(words(many.alerts[0]).headline, /^10 bots made 71% .* 500 of 700$/);
});

test('a site that connects late is not told about old bursts, nor about a bot it always had', () => {
  const site = { devices: [squareBot(12, 300)] };
  assert.deepEqual(mornings(site, { from: 18 }).events, []);
  assert.deepEqual(mornings(site, { from: 16, to: 16 }).events, ['raise 16']);
  // Within the first week nothing says what is usual.
  assert.deepEqual(mornings({ ...site, first: 6 }, { from: 12 }).events, []);
});

// ---------------------------------------------------------------------------
// While it lasts
// ---------------------------------------------------------------------------

test('numbers that Google still changes keep one alert', () => {
  const box = inbox();
  const says = (index, visits) => box.read(morning(index, { devices: [squareBot(12, visits)] }), index);
  says(12, 160);
  assert.equal(says(13, 210)[0].facts.bots, 210);
  // Below a fifth of the day it is no burst. Back above, it is the same one.
  assert.deepEqual(says(14, 40), []);
  assert.match(words(box.alerts[0]).hint, /newer numbers/);
  assert.equal(says(15, 190).length, 1);
  assert.deepEqual(box.events, ['raise 12', 'close 14', 'reopen 15']);
  assert.equal(box.alerts.length, 1);
});

test('an alert that the owner resolved does not come back with the same bot', () => {
  const box = inbox();
  const visits = (index) => (index >= 12 && index <= 14 ? 200 : index === 21 ? 260 : index === 27 ? 900 : 0);
  const site = { devices: everyDay.filter(visits).map((index) => squareBot(index, visits(index))) };
  for (const index of range(7, LAST)) {
    box.read(morning(index, site), index);
    if (index === 13) box.alerts[0].open = false;
  }
  // The third day, and a return a week later, are no news. Three times as many visits are.
  assert.deepEqual(box.events, ['raise 12', 'raise 27']);
});

test('a report that cannot show the day leaves the alert as it is', () => {
  const box = inbox();
  box.read(morning(12, { devices: [squareBot(12, 160)] }), 12);
  const before = structuredClone(box.alerts);
  box.read(detectBots(new Map()), 13);
  box.read(pagesOnly([]), 13);
  box.read(morning(13, { devices: [squareBot(12, 160, { provider_truncated: true })] }), 13);
  assert.deepEqual(box.alerts, before);
});

test('a burst that outlasts the report keeps its alert', () => {
  const devices = range(8, LAST).map((index) => squareBot(index, 300));
  const box = mornings({ devices }, { to: 20 });
  for (const index of range(21, LAST)) box.read(morning(index, { devices, first: index - 10 }), index);
  assert.deepEqual(box.events, ['raise 8']);
  assert.deepEqual([box.alerts[0].facts.from, box.alerts[0].facts.to], [day(LAST - 10), day(LAST)]);
});

// ---------------------------------------------------------------------------
// After a person's correction
// ---------------------------------------------------------------------------

test('"real people" closes the alert for good, and taking it back opens the same one', () => {
  const site = { devices: range(12, LAST).map((index) => squareBot(index, 300)) };
  const box = mornings(site, { corrections: (index) => (index >= 14 ? [people(SQUARE_BOT)] : []) });
  assert.deepEqual(box.events, ['raise 12', 'close 14']);
  assert.match(plain(words(box.alerts[0]).headline), /^Real people, not a bot — .* from Sep 13 to Sep 14$/);

  assert.equal(box.read(morning(LAST, site), LAST).length, 1);
  assert.deepEqual([box.events.at(-1), box.alerts.length], [`reopen ${LAST}`, 1]);
  assert.match(words(box.alerts[0]).headline, /^A bot made 60%/);
});

test('"real people" about a class does not silence a bot that comes later with the same device', () => {
  const first = { devices: [squareBot(12, 160)] };
  const answer = { ...people(SQUARE_BOT), mark: botMark(morning(13, first), SQUARE_BOT) };
  const site = { devices: [...first.devices, squareBot(22, 700)] };
  const box = mornings(site, { to: 23, corrections: (index) => (index >= 13 ? [answer] : []) });
  assert.deepEqual(box.events, ['raise 12', 'close 13', 'raise 22']);
  assert.match(words(box.alerts[1]).headline, /^A bot made 77%/);
  assert.match(words(box.alerts[0]).hint, /answer is no longer in use/);
  // As many as before is what the person answered about.
  const same = { devices: [...first.devices, squareBot(22, 170)] };
  assert.deepEqual(mornings(same, { to: 23, corrections: (index) => (index >= 13 ? [answer] : []) }).events, ['raise 12', 'close 13']);
});

test('a correction that comes after the alert closed changes what it says, both ways', () => {
  const site = { devices: [squareBot(12, 160)] };
  const box = mornings(site);
  const said = words(box.alerts[0]).headline;
  box.read(morning(LAST, site), LAST, [people(SQUARE_BOT)]);
  assert.match(words(box.alerts[0]).headline, /^Real people/);
  box.read(morning(LAST, site), LAST);
  assert.equal(words(box.alerts[0]).headline, said);
  assert.deepEqual(box.events, ['raise 12', 'close 20']);
});

test('a correction of one bot leaves the alert about the other', () => {
  const site = { devices: [squareBot(12, 300), squareBot(12, 200, SECOND)] };
  const box = mornings(site, { to: 13, corrections: (index) => (index === 13 ? [people(SQUARE_BOT)] : []) });
  assert.deepEqual(box.events, ['raise 12']);
  assert.equal(box.alerts[0].facts.bots, 200);
  assert.match(words(box.alerts[0]).headline, /^A bot made 28%/);
});

test('a bot that a person named raises nothing, and one that a person confirmed stays', () => {
  const unclear = morning(20, { devices: [device(20, 900, unread(900))] });
  assert.deepEqual(inbox().read(unclear, 20, [{ id: unclear.groups[0].id, verdict: 'bot' }]), []);
  // Its visits from known sources belong to it now, on the page and here.
  const known = morning(20, { devices: [squareBot(20, 300), squareBot(20, 10, SEARCH)] });
  const [alert] = inbox().read(known, 20, [{ id: SQUARE_BOT, verdict: 'bot' }]);
  assert.equal(alert.facts.bots, 310);
  assert.match(words(alert).hint, /^A person confirmed it/);
});

test('the notes about bursts follow a correction, with every number in them', () => {
  const odd = (devices) => report({ devices, landings: walkedPages(devices) });
  const found = odd([squareBot(20, 300), squareBot(20, 60, SECOND)]);
  const bursts = (of) => of.notes.filter((note) => note.kind === 'bot-burst').map((note) => [note.date, note.alert, note.text]);
  assert.deepEqual(bursts(found), [[day(20), true, 'One bot made 300 of 560 visits, mostly to pages under /items. Other bots made 60.']]);
  const other = found.groups.find((group) => group.id !== SQUARE_BOT);
  assert.deepEqual(bursts(applyBotCorrections(found, [people(other.id)])), [[day(20), true, 'One bot made 300 of 560 visits, mostly to pages under /items.']]);
  assert.deepEqual(bursts(applyBotCorrections(found, [people(SQUARE_BOT)])), []);

  // A group that a person calls a bot explains its day like any other.
  const unclear = report({ devices: [device(20, 900, unread(900))] });
  assert.deepEqual(bursts(unclear), []);
  assert.deepEqual(bursts(applyBotCorrections(unclear, [{ id: unclear.groups[0].id, verdict: 'bot' }])).map((note) => note[2]), ['One bot made 930 of 1,100 visits.']);

  // Bots that are always there are told, and marked as no burst.
  const daily = bursts(odd(everyDay.map((index) => squareBot(index, 150))));
  assert.deepEqual(daily.map(([date, alert]) => [date, alert]), [[day(0), false]]);
  assert.deepEqual(bursts(pagesOnly(crawl(20, 900, ['es', 'de', 'recipes', 'foods']))), []);
});

test('the finding about direct visits says what the corrected report says', () => {
  const found = report(walker([20], 300));
  const finding = (reading) => {
    const said = directVisitWords(reading);
    return {
      key: 'direct-engagement-gap', summary: `Measured.${said.summary}`,
      evidence: [{ label: 'Direct', value: '4%' }, ...said.evidence, { label: 'Possible causes', value: said.causes, detail: 'Links opened from apps.' }],
    };
  };
  const other = { key: 'other', summary: 'At least 300 direct visits look automated.', evidence: [] };
  const items = [finding(directVisitReading(found)), other];
  assert.match(items[0].summary, /At least 300 direct visits look automated/);
  assert.equal(correctDirectVisitFinding(items, found, []), items);
  const corrected = applyBotCorrections(found, [people(SQUARE_BOT)]);
  assert.deepEqual(correctDirectVisitFinding(items, found, [people(SQUARE_BOT)]), [finding(directVisitReading(corrected)), other]);
  // The other way round, from "none found" to a bot.
  const unclear = report({ devices: [device(20, 900, { ...unread(900) })] });
  const bot = [{ id: unclear.groups[0].id, verdict: 'bot' }];
  assert.deepEqual(correctDirectVisitFinding([finding(directVisitReading(unclear))], unclear, bot), [finding(directVisitReading(applyBotCorrections(unclear, bot)))]);
});

test('a decision about a bot is told from every other decision', () => {
  const key = botDecisionKey(SQUARE_BOT);
  assert.deepEqual([isBotDecisionKey(key), isBotDecisionKey('gsc-decline-1')], [true, false]);
  assert.deepEqual(botCorrections([
    { kind: 'finding', key, status: 'dismissed' }, { kind: 'finding', key: botDecisionKey('page:/a:2026-09-01'), status: 'marked' },
    { kind: 'finding', key: 'gsc-decline-1', status: 'dismissed' }, { kind: 'query', key, status: 'dismissed' },
  ]), [{ ...people(SQUARE_BOT), mark: null }, { id: 'page:/a:2026-09-01', verdict: 'bot', mark: null }]);
});

test('words for a small day, and stored facts that cannot be read', () => {
  const small = botAlertWords({
    from: day(3), to: day(3), bots: 55, visits: 90, peak: 55, groups: [{ id: SQUARE_BOT, name: 'Chrome on a Mac' }],
    certainty: 'medium', why: 'Nobody read.', counting: [], people: false, ended: null,
  });
  assert.equal(plain(small.headline), 'A bot made 55 of 90 visits on Sep 4');
  assert.deepEqual(small.rows, [{ label: 'Who', text: 'Chrome on a Mac. Nobody read.' }]);
  for (const value of [null, 'x', {}, { from: day(1), to: day(1), bots: 1, visits: 2, peak: 1, groups: [], counting: [] }]) assert.equal(readBotAlertFacts(value), null);
});
