import assert from 'node:assert/strict';
import { test } from 'node:test';
import { botAlertWords, planBotAlerts, readBotAlertFacts } from '../packages/contract/src/bot-alert.mts';
import { botBursts } from '../packages/contract/src/bot-bursts.mts';
import { applyBotCorrections, botAnswer, correctDirectVisitFinding, directVisitReading, directVisitWords, summarizeBotReport } from '../packages/contract/src/bot-detector.mts';
import { botCorrections, botDecisionKey, isBotDecisionKey } from '../packages/contract/src/bot-corrections.mts';
import { detectBots } from './bot-detector.mts';
import {
  LAST, SCHOOL, SEARCH, classVisit, crawl, day, device, everyDay, ordinaryDevices, ordinarySources, pagesOnly, range, remainder, report, source, squareBot, together, unread, walker, walkedPages,
} from './test-fixtures/bot-visits.mjs';

// The alert is read one morning after another, each with the days Google had
// counted by then, as it is on a live site.

/** What the server keeps with an answer: how the group looks in this report. */
const botMark = (found, id, verdict = 'people') => botAnswer(found, found, id, verdict).mark ?? null;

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
  assert.match(words(box.alerts[0]).hint, /^For 5 finished days it made too few visits to change the numbers, or none\.$/);
  assert.equal(box.alerts[0].facts.certainty, 'high');
});

test('a bot that stays raises one alert, not one a day', () => {
  const site = { devices: range(12, LAST).map((index) => squareBot(index, 160 + (index % 4) * 90)) };
  const box = mornings(site);
  assert.deepEqual(box.events, ['raise 12']);
  assert.deepEqual([box.alerts[0].facts.from, box.alerts[0].facts.to], [day(12), day(LAST)]);
  assert.match(plain(words(box.alerts[0]).headline), /from Sep 13 to Sep 28/);
  // A pause of a few days does not make it another burst.
  const paused = mornings({ devices: site.devices.filter((row) => ![16, 17, 18, 19].some((index) => row.report_date === day(index))) });
  assert.deepEqual(paused.events, ['raise 12']);
});

test('a bot that was always there raises nothing', () => {
  const always = { devices: everyDay.map((index) => squareBot(index, 160 + (index % 3) * 40)) };
  assert.equal(morning(LAST, always).groups[0].verdict, 'bot');
  assert.deepEqual(mornings(always).events, []);
  // Twice its usual visits is news again.
  assert.deepEqual(mornings({ devices: everyDay.map((index) => squareBot(index, index === 20 ? 500 : 60)) }).events.slice(0, 1), ['raise 20']);
});

test('a bot below a fifth of the day, or below 50 visits, raises nothing', () => {
  // 160 visits are more than all known visitors make, and 760 more came Direct.
  const crowded = (direct) => (days) => [...ordinaryDevices(days), ...days.map((index) => device(index, direct))];
  const events = (direct) => mornings({ devices: [squareBot(12, 160)], usual: crowded(direct) }, { to: 12 }).events;
  assert.deepEqual([events(430), events(460)], [['raise 12'], []]);

  // It made its name on a day before the first reading, and now it comes back.
  const back = (visits) => mornings({ devices: [squareBot(8, 300), squareBot(22, visits)], usual: (days) => ordinaryDevices(days).filter((row) => row.sessions !== 20) }, { from: 18, to: 22 }).events;
  assert.deepEqual([back(50), back(49)], [['raise 22'], []]);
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

test('bots that come together are one burst', () => {
  const two = mornings({ devices: [squareBot(12, 300), squareBot(12, 200, SECOND)] }, { to: 13 });
  assert.deepEqual(two.events, ['raise 12']);
  assert.match(words(two.alerts[0]).headline, /^2 bots made 71% .* 500 of 700$/);

  // One bot that changes its screen looks like ten.
  const screens = range(1, 10).map((step) => squareBot(12, 160, { screenResolution: `13${step + 10}x13${step + 10}` }));
  const many = mornings({ devices: screens }, { to: 13 });
  assert.deepEqual(many.events, ['raise 12']);
  assert.match(words(many.alerts[0]).headline, /^10 bots made 88% .* 1,600 of 1,800$/);
});

test('a day that Google Analytics cut is in no number of its burst, and the alert names it', () => {
  const site = { devices: [squareBot(8, 300), squareBot(9, 30, { provider_truncated: true }), squareBot(10, 300)] };
  const [alert] = inbox().read(morning(10, site), 10);
  assert.match(plain(words(alert).headline), /^A bot made 60% of the visits from Sep 9 to Sep 11 — 600 of 1,000$/);
  assert.deepEqual(words(alert).rows.filter((row) => row.label === 'Left out').map((row) => plain(row.text)), ['Sep 10. Google Analytics has no complete numbers for this day']);
  const [note] = morning(LAST, site).notes.filter((entry) => entry.kind === 'bot-burst');
  assert.match(note.text, /^One bot made 600 of 1,000 visits/);
});

test('a bot that stops and comes back while another goes on is counted once', () => {
  const site = { devices: [squareBot(8, 300), squareBot(14, 300), ...range(8, 15).map((index) => squareBot(index, 300, SECOND))] };
  const found = morning(22, site);
  assert.deepEqual(botBursts(found).map((burst) => [burst.from, burst.to, burst.bots, burst.others, burst.groups.map((entry) => entry.visits)]),
    [[day(8), day(15), 2700, 300, [2400, 300]], [day(14), day(14), 300, 300, [300]]]);
  assert.deepEqual(found.notes.filter((note) => note.kind === 'bot-burst').map((note) => /made ([\d,]+) of .* Other bots made ([\d,]+)\.$/.exec(note.text)?.slice(1)), [['2,700', '300'], ['300', '300']]);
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

test('an alert about many bots keeps all of them, and knows when the report no longer names one', () => {
  const screen = (step) => ({ screenResolution: `${1310 + step}x${1310 + step}` });
  const many = morning(12, { devices: range(1, 21).map((step) => squareBot(12, 160, screen(step))) });
  const box = inbox();
  box.read(many, 12);
  assert.match(words(box.alerts[0]).headline, /^21 bots made 94% .* 3,360 of 3,560$/);
  // With all but one cleared, what is left is no burst, and still not all people.
  box.read(many, 12, many.groups.slice(0, 20).map((group) => people(group.id)));
  assert.deepEqual([box.alerts[0].facts.ended, box.alerts[0].facts.people], ['withdrawn', false]);
  box.read(many, 12, many.groups.map((group) => people(group.id)));
  assert.equal(box.alerts[0].facts.people, true);

  // Forty larger bots of earlier days take every place in the list.
  const late = inbox();
  late.read(morning(12, { devices: [squareBot(12, 160)] }), 12);
  const before = structuredClone(late.alerts);
  const crowded = (visits) => morning(13, { devices: [squareBot(12, visits), ...range(1, 40).map((step) => squareBot(2 + (step % 8), 400, screen(step)))] });
  assert.ok(!crowded(160).groups.some((group) => group.id === SQUARE_BOT));
  late.read(crowded(160), 13);
  assert.deepEqual(late.alerts, before);
  // With too few visits on that day no bot can have filled it.
  late.read(crowded(40), 13);
  assert.equal(late.alerts[0].facts.ended, 'withdrawn');
});

test('a burst that ends while its bot still makes a few visits does not say that the bot is gone', () => {
  const box = mornings({ devices: [squareBot(12, 300), ...range(13, LAST).map((index) => squareBot(index, 40))] });
  assert.deepEqual(box.events.slice(0, 2), ['raise 12', 'close 20']);
  assert.match(words(box.alerts[0]).hint, /too few visits to change the numbers/);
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
  // Also when the report does not have the row any more.
  box.read({ ...morning(LAST, site), groups: [] }, LAST, [people(SQUARE_BOT)]);
  assert.match(words(box.alerts[0]).headline, /^Real people/);
  // Of two answers about such a row, given on two reports, the newest one counts.
  const given = (verdict, step) => ({ id: `@${step}:${SQUARE_BOT}`, verdict, mark: null, at: `2026-10-0${step}T10:00:00.000Z` });
  for (const [first, second, isPeople] of [['people', 'bot', false], ['bot', 'people', true]]) {
    for (const both of [[given(first, 1), given(second, 2)], [given(second, 2), given(first, 1)]]) {
      box.read({ ...morning(LAST, site), groups: [] }, LAST, both);
      assert.equal(box.alerts[0].facts.people, isPeople, `${first}, ${second}`);
    }
  }

  assert.equal(box.read(morning(LAST, site), LAST).length, 1);
  assert.deepEqual([box.events.at(-1), box.alerts.length], [`reopen ${LAST}`, 1]);
  assert.match(words(box.alerts[0]).headline, /^A bot made 60%/);
});

test('after "real people" no second alert comes, whatever the crowd grows to or is updated to', () => {
  const first = { devices: [squareBot(12, 160)] };
  const answer = { ...people(SQUARE_BOT), mark: botMark(morning(13, first), SQUARE_BOT) };
  const later = {
    'as many': [squareBot(22, 170)],
    'four times as many, every day': range(14, LAST).map((index) => squareBot(index, 700)),
    'an older version': [squareBot(22, 700, { browserVersion: '131.0.0.0' })],
    'a newer version': [squareBot(22, 700, { browserVersion: '147.0.0.0' })],
  };
  for (const [name, devices] of Object.entries(later)) {
    const box = mornings({ devices: [...first.devices, ...devices] }, { corrections: (index) => (index >= 13 ? [answer] : []) });
    assert.deepEqual([box.events, box.alerts.length], [['raise 12', 'close 13'], 1], name);
    assert.match(words(box.alerts[0]).headline, /^Real people/, name);
  }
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

test('the alert and the page name the same number of bots after a person found more of them', () => {
  // A busy page on the day of the burst that a person knows to be a program.
  const found = morning(20, { devices: [squareBot(20, 400), device(20, 150, SCHOOL)], sources: [source(20, '/lessons/plants', 150, SCHOOL), source(20, '/items/1', 400, { engagedSessions: 0 })] });
  const crowd = found.crowds.find((entry) => entry.page === '/lessons/plants');
  const box = inbox();
  box.read(found, 20);
  assert.ok(!words(box.alerts[0]).rows.some((row) => row.label === 'Other bots'));
  const corrections = [{ id: crowd.id, verdict: 'bot' }];
  box.read(found, 20, corrections);
  const { facts } = box.alerts[0];
  assert.deepEqual([facts.bots, facts.others], [400, 150]);
  assert.equal(facts.bots + facts.others, summarizeBotReport(applyBotCorrections(found, corrections), day(20), day(20)).bots);
  assert.deepEqual(words(box.alerts[0]).rows.find((row) => row.label === 'Other bots'), { label: 'Other bots', text: '150 more visits on this day' });
});

/** A class that sets a phone's screen, on one or more systems. */
const phoneView = (index, systems, visits = 60) => systems.flatMap((operatingSystem) => [118, 119, 120].map((version) =>
  device(index, visits, { operatingSystem, screenResolution: '375x812', browserVersion: `${version}.0.0.0`, ...unread(visits) })));

test('the alert is only about the other systems when Notice joins one that a person called real people with them', () => {
  // First on one system and then on three, 180 visits on each.
  const site = { devices: [...range(10, 12).flatMap((index) => phoneView(index, ['Windows'])), ...range(13, 20).flatMap((index) => phoneView(index, ['Windows', 'iOS', 'Android']))] };
  const then = morning(12, site);
  const answer = { ...people(then.groups[0].id), mark: botMark(then, then.groups[0].id) };
  const now = morning(20, site);
  const joined = now.groups.find((group) => group.verdict === 'bot');
  assert.ok(joined && joined.id !== answer.id);
  const box = mornings(site, { from: 12, to: 20, corrections: () => [answer] });
  const late = mornings(site, { from: 12, to: 20, corrections: (index) => (index >= 18 ? [answer] : []) });
  for (const { events, alerts } of [box, late]) {
    assert.deepEqual([events.length, alerts.length, alerts[0].facts.bots, alerts[0].facts.peak], [1, 1, 8 * 360, 360]);
  }
  // Without the answer it is about all three, and one about the row says it of them all.
  late.read(now, 20, []);
  assert.equal(late.alerts[0].facts.peak, 540);
  late.read(now, 20, [people(joined.id)]);
  assert.match(words(late.alerts[0]).headline, /^Real people/);
});

test('the alert and the finding about direct visits keep the part of a row of real people that a newer answer calls a bot', () => {
  // The visits with Linux come to the row of the other three systems after the answer about it.
  const site = (...views) => morning(13, { devices: [12, 13].flatMap((index) => views.flatMap((view) => phoneView(index, ...view))) });
  const [three, linux] = [[['Windows', 'iOS', 'Android']], [['Linux'], 100]];
  const [now, before, then] = [site(three, linux), site(three), site(linux)];
  const answer = (found, verdict, index) => ({ id: found.groups[0].id, verdict, mark: botMark(found, found.groups[0].id, verdict), at: `${day(index)}T08:00:00Z` });
  const [row] = now.groups;
  assert.ok(now.groups.length === 1 && before.groups[0].id === row.id && then.groups[0].id !== row.id);
  const both = [answer(before, 'people', 14), answer(then, 'bot', 15)];
  const box = inbox();
  box.read(now, 13);
  assert.equal(box.alerts[0].facts.bots, 1680);
  box.read(now, 13, both);
  assert.deepEqual([box.events, box.alerts[0].facts.bots, box.alerts[0].facts.people], [['raise 13'], 600, false]);
  assert.match(words(box.alerts[0]).headline, /^A bot made/);
  const corrected = applyBotCorrections(now, both);
  assert.deepEqual([corrected.groups[0].verdict, summarizeBotReport(corrected, day(12), day(13)).bots], ['people', 600]);
  // All visits of this report were Direct.
  assert.deepEqual([directVisitReading(corrected).bots, directVisitReading(corrected).botDays], [600, [day(12), day(13)]]);
  // Visits that the person called real people in this very row stay people there.
  box.read(now, 13, [answer(now, 'people', 14), both[1]]);
  assert.deepEqual([box.events.at(-1), box.alerts[0].facts.people], ['close 13', true]);
});

test('an alert names only the rest of a burst as a bot when a person knows some of its visits', () => {
  // Google counts the other two systems of this day one morning later.
  const then = morning(12, { devices: phoneView(12, ['Windows']) });
  const answer = { ...people(then.groups[0].id), mark: botMark(then, then.groups[0].id) };
  const site = { devices: phoneView(12, ['Windows', 'iOS', 'Android']) };
  const box = mornings(site, { from: 13, to: 21, corrections: (index) => (index > 13 ? [answer] : []) });
  assert.deepEqual(box.events, ['raise 13', 'close 20']);
  assert.match(words(box.alerts[0]).headline, /^A bot made 48% of the visits .* 360 of 740$/);
  assert.match(words(box.alerts[0]).hint, /^For 5 finished days/);
});

test('an alert closes when its visits can be readers whom a person confirmed, and keeps its words when they leave the report', () => {
  // On the first morning no report says which device the readers of a page have.
  const then = morning(12, { devices: [remainder(12, 400)], sources: [source(12, '/recipes/soup', 400, { engagedSessions: 0 })] });
  const [crowd] = then.crowds;
  assert.equal(crowd.page, '/recipes/soup');
  const answer = { ...people(crowd.id), mark: botMark(then, crowd.id) };
  const site = { devices: [squareBot(12, 400)] };
  assert.deepEqual(mornings(site, { from: 13, to: 15, corrections: () => [answer] }).events, []);
  const box = mornings(site, { from: 13, to: 15, corrections: (index) => (index === 15 ? [answer] : []) });
  assert.deepEqual(box.events, ['raise 13', 'close 15']);
  const said = words(box.alerts[0]);
  assert.match(said.headline, /^Visits that can be real people — 400 of 600 on/);
  assert.match(said.hint, /^A person called visits of these days real people on the Bot Detector page, and these can be the same ones\.$/);
  const now = morning(16, site);
  box.read({ ...now, groups: [] }, 16, [answer]);
  assert.deepEqual(words(box.alerts[0]), said);
  // The same when the row of the answer has lost the names of its devices.
  const [row] = now.groups;
  const own = inbox();
  own.read(now, 16);
  own.read({ ...now, groups: [{ ...row, kinds: [] }] }, 16, [{ ...people(row.id), mark: botMark(now, row.id) }]);
  assert.match(words(own.alerts[0]).headline, /^Visits that can be real people/);
  // Without the answer it is a bot again, and the alert comes back.
  box.read(now, 16, []);
  assert.equal(box.events.at(-1), 'reopen 16');
  assert.match(words(box.alerts[0]).headline, /^A bot made/);
  // The answer is taken back when the burst is long over.
  const old = inbox();
  for (const index of range(13, 24)) old.read(morning(index, site), index, index >= 15 && index < 24 ? [answer] : []);
  assert.match(words(old.alerts[0]).headline, /^A bot made/);
  assert.match(words(old.alerts[0]).hint, /^A person had called visits of these days real people\. That answer is no longer in use\.$/);
  // A later answer about the device is the one that counts.
  box.read(now, 16, [{ ...answer, at: `${day(14)}T08:00:00Z` }, { id: row.id, verdict: 'bot', mark: botMark(now, row.id, 'bot'), at: `${day(17)}T08:00:00Z` }]);
  assert.match(words(box.alerts[0]).headline, /^A bot made/);
});

test('"a bot" about a row with another name raises no alert about people who are confirmed in this one', () => {
  const site = { devices: [squareBot(12, 400)] };
  const now = morning(13, site);
  const [{ id }] = now.groups;
  const said = (verdict, index, as = id) => ({ id: as, verdict, mark: botMark(now, id, verdict), at: `${day(index)}T08:00:00Z` });
  const box = inbox();
  box.read(now, 13);
  box.read(now, 13, [said('people', 14), said('bot', 15, `${id}:old-version`)]);
  assert.deepEqual([box.events, box.alerts[0].facts.people], [['raise 13', 'close 13'], true]);
  box.read(now, 13, [said('people', 16), said('bot', 15, `${id}:old-version`)]);
  assert.match(words(box.alerts[0]).headline, /^Real people/);
});

test('an alert whose days have left the report follows the answers about these days, and no later one', () => {
  const site = { devices: [squareBot(12, 300), squareBot(24, 320)] };
  const [early, late] = [morning(13, site), morning(LAST, { ...site, first: 20 })];
  const said = (verdict, found, index) => ({ id: `@${index}:${SQUARE_BOT}`, verdict, mark: botMark(found, SQUARE_BOT, verdict), at: `${day(index)}T08:00:00Z` });
  for (const [first, second, isPeople] of [['people', 'bot', true], ['bot', 'people', false]]) {
    const box = inbox();
    box.read(early, 13);
    box.read(early, 13, [said(first, early, 13)]);
    assert.equal(box.alerts[0].facts.people, isPeople);
    const both = [said(first, early, 13), said(second, late, LAST)];
    // The row has only its later visits now, or is not in the report at all.
    for (const found of [late, { ...late, groups: [] }]) {
      box.read(found, LAST, both);
      assert.equal(box.alerts[0].facts.people, isPeople, `${first}, ${second}, ${found.groups.length} rows`);
      assert.match(words(box.alerts[0]).headline, isPeople ? /^Real people/ : /^A bot made 60%/);
    }
    // Without the answer about its own days, a later one says nothing about them.
    box.read({ ...late, groups: [] }, LAST, both.slice(1));
    assert.equal(box.alerts[0].facts.people, false);
  }
  // An answer that shows days before and after the alert, and none of its visits, says
  // nothing about it. One that was saved without its visits says it for its days.
  const around = morning(LAST, { devices: [squareBot(5, 90), squareBot(24, 320)] });
  for (const [mark, isPeople] of [[botMark(around, SQUARE_BOT), false], [{ ...botMark(early, SQUARE_BOT), shown: undefined }, true], [{ ...botMark(late, SQUARE_BOT), shown: undefined }, false]]) {
    const box = inbox();
    box.read(early, 13);
    box.read({ ...late, groups: [] }, LAST, [{ ...people(SQUARE_BOT), mark }]);
    assert.equal(box.alerts[0].facts.people, isPeople, JSON.stringify(mark));
  }
  // "Real people" goes on to the next day, and the alert keeps the word until that
  // answer is taken back. One about later visits does not keep it.
  const grown = { devices: [squareBot(11, 20), squareBot(12, 300)] };
  const before = said('people', morning(11, grown), 11);
  const box = inbox();
  for (const corrections of [[], [before]]) box.read(morning(12, grown), 12, corrections);
  const read = (...corrections) => { box.read({ ...late, groups: [] }, LAST, corrections); return box.alerts[0].facts.people; };
  assert.deepEqual([box.events, read(before), read(before, said('people', late, LAST)), read(said('people', late, LAST))], [['raise 12', 'close 12'], true, true, false]);
});

test('an alert does not say that its visits can be real people when a person called only later ones so', () => {
  const box = inbox();
  box.read(morning(13, { devices: [squareBot(12, 300)] }), 13);
  const then = morning(24, { devices: [remainder(24, 400)], sources: [source(24, '/recipes/soup', 400, { engagedSessions: 0 })] });
  const answer = { ...people(then.crowds[0].id), mark: botMark(then, then.crowds[0].id) };
  // The report reaches back to the day of the alert, and has no visits of the bot on it.
  const now = morning(25, { devices: [squareBot(24, 400)] });
  assert.equal(applyBotCorrections(now, [answer]).groups[0].earlierAnswers[0].verdict, 'people');
  box.read(now, 25, [answer]);
  assert.deepEqual([box.alerts[0].facts.canBePeople, box.events], [false, ['raise 13', 'close 25']]);
});

test('the notes about bursts follow a correction, with every number in them', () => {
  const odd = (devices) => report({ devices, landings: walkedPages(devices) });
  const found = odd([squareBot(20, 300), squareBot(20, 160, SECOND)]);
  const bursts = (of) => of.notes.filter((note) => note.kind === 'bot-burst').map((note) => [note.date, note.alert, note.text]);
  assert.deepEqual(bursts(found), [[day(20), true, '2 bots made 460 of 660 visits.']]);
  const other = found.groups.find((group) => group.id !== SQUARE_BOT);
  assert.deepEqual(bursts(applyBotCorrections(found, [people(other.id)])), [[day(20), true, 'One bot made 300 of 660 visits, mostly to pages under /items.']]);
  assert.deepEqual(bursts(applyBotCorrections(found, [people(SQUARE_BOT)])), [[day(20), true, 'One bot made 160 of 660 visits, mostly to pages under /items.']]);
  // A bot that was large on another day is told beside this one.
  const beside = odd([squareBot(20, 300), squareBot(14, 160, SECOND), squareBot(20, 60, SECOND)]);
  assert.equal(bursts(beside).at(-1)[2], 'One bot made 300 of 560 visits, mostly to pages under /items. Other bots made 60.');
  assert.equal(bursts(applyBotCorrections(beside, [people(SQUARE_BOT)])).length, 1);

  // A group that a person calls a bot explains its day like any other.
  const unclear = report({ devices: [device(20, 900, unread(900))] });
  assert.deepEqual(bursts(unclear), []);
  assert.deepEqual(bursts(applyBotCorrections(unclear, [{ id: unclear.groups[0].id, verdict: 'bot' }])).map((note) => note[2]), ['One bot made 930 of 1,100 visits.']);

  // Bots that are always there are told, and marked as no burst.
  const daily = bursts(odd(everyDay.map((index) => squareBot(index, 160))));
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

test('bots of other days are no cause of a gap between Direct and other visits', () => {
  const found = report(walker([20], 300));
  const reading = directVisitReading(found);
  assert.deepEqual(reading.botDays, [day(20)]);
  const compared = { start: day(21), end: day(LAST) };
  const apart = directVisitWords(reading, compared);
  assert.deepEqual([apart.causes, apart.evidence[0].value], ['None confirmed', 'None on the compared days']);
  assert.match(apart.summary, /do not show its cause/);
  assert.match(apart.evidence[0].detail, /^At least 300 came on other days\. Bot Detector finds them among /);
  assert.deepEqual(directVisitWords(reading, { start: day(20), end: day(LAST) }), directVisitWords(reading));

  // A correction is told for the same days as the finding was.
  const two = report(together(walker([20], 300), walker([25], 200, SECOND)));
  const said = (corrections) => directVisitWords(directVisitReading(applyBotCorrections(two, corrections)), compared);
  const finding = ({ summary, evidence, causes }) => ({
    key: 'direct-engagement-gap', summary: `Measured.${summary}`, windowStart: compared.start, windowEnd: compared.end, evidence: [...evidence, { label: 'Possible causes', value: causes }],
  });
  assert.match(said([]).summary, new RegExp(`At least 500 direct visits from ${day(0)} to ${day(LAST)} look automated`));
  const cleared = [people(two.groups.find((group) => group.visits === 200).id)];
  assert.equal(said(cleared).causes, 'None confirmed');
  assert.deepEqual(correctDirectVisitFinding([finding(said([]))], two, cleared), [finding(said(cleared))]);
});

test('a decision about a bot is told from every other decision', () => {
  const key = botDecisionKey(SQUARE_BOT);
  assert.deepEqual([isBotDecisionKey(key), isBotDecisionKey('gsc-decline-1')], [true, false]);
  assert.deepEqual(botCorrections([
    { kind: 'finding', key, status: 'dismissed', note: null }, { kind: 'finding', key: botDecisionKey('page:/a:2026-09-01'), status: 'marked' },
    { kind: 'finding', key: 'gsc-decline-1', status: 'dismissed' }, { kind: 'query', key, status: 'dismissed' },
  ]), [{ ...people(SQUARE_BOT), mark: null }, { id: 'page:/a:2026-09-01', verdict: 'bot' }]);
});

test('words for a small day and a small share, and stored facts that cannot be read', () => {
  const facts = {
    from: day(3), to: day(3), bots: 55, visits: 90, peak: 55, groups: [{ id: SQUARE_BOT, name: 'Chrome on a Mac' }],
    certainty: 'medium', why: 'Nobody read.', counting: [], leftOut: [], people: false, ended: null,
  };
  const small = botAlertWords(facts);
  assert.equal(plain(small.headline), 'A bot made 55 of 90 visits on Sep 4');
  // Rounded as on the page: down, with one decimal under 10%.
  assert.equal(plain(botAlertWords({ ...facts, to: day(9), visits: 930 }).headline), 'A bot made 5.9% of the visits from Sep 4 to Sep 10 — 55 of 930');
  assert.deepEqual(small.rows, [{ label: 'Who', text: 'Chrome on a Mac. Nobody read.' }]);
  for (const value of [null, 'x', {}, { from: day(1), to: day(1), bots: 1, visits: 2, peak: 1, groups: [], counting: [] }]) assert.equal(readBotAlertFacts(value), null);
});
