// What a person's answer decides once its visits are in another row. Each report here
// is written by hand: its rows, and the visits of each kind in them on each day.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { botCode, botCorrections, botDecisionKey, botMarkNote, readBotSeries, writeBotSeries } from '../packages/contract/src/bot-corrections.mts';
import { certain } from '../packages/contract/src/bot-bursts.mts';
import { applyBotCorrections, botAnswer } from '../packages/contract/src/bot-detector.mts';
import { campaign, day, device, eachItsPage, report, unread } from './test-fixtures/bot-visits.mjs';

const sum = (values) => values.reduce((total, value) => total + value, 0);
const NO_FIX = { text: '', conditions: null, ruleCanFollow: false, catches: 0, othersMatched: 0, sameScreen: 0, affected: '', tests: [] };

/** `rows` has for each id the visits of its kinds, as one number or one for each day.
 * Under "" are those without a name. What is no number is a field of the row. */
function reportOf(rows, days = [20]) {
  const made = Object.entries(rows).map(([id, { verdict = 'unclear', evidence = [], engaged = {}, ...kinds }]) => {
    const visits = new Map(Object.entries(kinds).map(([name, on]) => [name, [on].flat()]));
    const at = days.flatMap((_, index) => (sum([...visits.values()].map((on) => on[index])) > 0 ? [index] : []));
    const own = at.map((index) => ({ date: day(days[index]), visits: sum([...visits.values()].map((on) => on[index])) }));
    const all = sum(own.map((entry) => entry.visits));
    const isCrowd = /^(?:busy|page|source):/.test(id);
    const stayed = Object.keys(engaged).length > 0;
    return {
      id, verdict, evidence, certainty: verdict === 'bot' ? 'high' : null, leaning: null, why: 'Why.', visits: all, direct: { visits: all, engaged: 0 },
      kinds: [...visits].filter(([name]) => name !== '').sort(([, one], [, other]) => sum(other) - sum(one)).map(([name, on]) => ({
        code: botCode(name), ...(visits.size === 1 ? {} : { visits: writeBotSeries(at.map((index) => on[index])) }), ...(stayed ? { engaged: writeBotSeries(at.map((index) => [engaged[name] ?? 0].flat()[index] ?? 0)) } : {}) })),
      ...(isCrowd ? { kind: id.startsWith('busy') ? 'busy-days' : id.split(':')[0], title: id, from: own[0].date, to: own.at(-1).date, days: own.map(({ date, visits: extra }) => ({ date, extra, unclear: extra })) }
        : { kind: id.startsWith('device:') ? 'device' : 'campaign', name: id, pages: { basis: 'unknown', per100: null, sections: [], examples: [], text: '' }, fix: NO_FIX, status: { state: 'ended', text: '' }, days: own.map((entry, index) => ({ ...entry, unclear: 0, engaged: stayed ? sum(Object.values(engaged).map((on) => [on].flat()[at[index]] ?? 0)) : null, version: null, spread: null })) }),
    };
  });
  const on = (index, verdict) => sum(made.filter((row) => row.verdict === verdict).flatMap((row) => row.days).filter(({ date }) => date === day(days[index])).map(({ visits, extra }) => visits ?? extra));
  return { ...report({ days }), groups: made.filter((row) => 'pages' in row), crowds: made.filter((row) => !('pages' in row)),
    days: days.map((date, index) => ({ date: day(date), basis: 'devices', provisional: false, truncated: false, notChecked: 0, people: 1000, bots: on(index, 'bot'), unclear: on(index, 'unclear'), visits: 1000 + on(index, 'bot') + on(index, 'unclear') })) };
}

/** What a person said about a row, the larger `at` later, as the store gives it back. */
function said(found, id, verdict, at = 1) {
  const { mark } = botAnswer(found, found, id, verdict);
  return botCorrections([{ kind: 'finding', key: botDecisionKey(id), status: verdict === 'bot' ? 'marked' : 'dismissed', note: botMarkNote(mark), updatedAt: new Date(at * 1000).toISOString() }])[0];
}
/** [bots, unclear, people] of each day, without the thousand people who always come. */
function decide(found, ...words) {
  const corrected = applyBotCorrections(found, words);
  assert.deepEqual(applyBotCorrections(found, [...words].reverse()), corrected, 'the order of the answers matters');
  for (const entry of corrected.days) assert.equal(entry.bots + entry.unclear + entry.people + entry.notChecked, entry.visits);
  const row = (id) => [...corrected.groups, ...corrected.crowds].find((one) => one.id === id);
  return { days: corrected.days.map(({ bots, unclear, people }) => [bots, unclear, people - 1000]), row };
}

const SMALL = 'campaign-of-channel:referral';
const MANY = 'device:chrome:375x812:many-systems';
const ODD = [{ sign: 'square-screen' }];

test('"a bot" never covers more visits of a day than the person saw, however many rows have them and however often it is said', () => {
  // Said about one source in the row of all small ones, and again in its own row.
  const shared = said(reportOf({ [SMALL]: { a: 100, b: 40 } }), SMALL, 'bot', 1);
  const alone = said(reportOf({ 'campaign:a': { a: 100 } }), 'campaign:a', 'bot', 2);
  assert.deepEqual(decide(reportOf({ [SMALL]: { a: 300, b: 40 } }), shared, alone).days, [[140, 200, 0]]);
  // One source in two other rows at once.
  const split = decide(reportOf({ 'campaign:a': { a: 80 }, [`source:a:${day(20)}`]: { a: 80 } }), shared);
  assert.deepEqual(split.days, [[100, 60, 0]]);
  // The same busy page, named after another first day.
  const page = (first, visits, days) => reportOf({ [`page:/soup:${day(first)}`]: { '/soup': visits } }, days);
  const two = [said(page(19, [100, 300], [19, 20]), `page:/soup:${day(19)}`, 'bot', 1), said(page(20, 400), `page:/soup:${day(20)}`, 'bot', 2)];
  assert.deepEqual(decide(page(20, 900), ...two).days, [[400, 500, 0]]);
  // Of each kind by itself: five visits had no name, and are none of this source.
  const mixed = said(reportOf({ [SMALL]: { a: 90, '': 5 } }), SMALL, 'bot');
  assert.deepEqual(decide(reportOf({ 'campaign:a': { a: 200 } }), mixed).days, [[90, 110, 0]]);
  assert.deepEqual(decide(reportOf({ [SMALL]: { a: 105 } }), mixed).days, [[90, 15, 0]]);
});

test('"real people" about a busy day covers in other rows only as many of a source or page as that day had', () => {
  const busy = `busy:${day(20)}`;
  const word = said(reportOf({ [busy]: { a: 60, '/soup': 70 } }), busy, 'people');
  assert.deepEqual(decide(reportOf({ 'campaign:a': { a: 200 } }), word).days, [[0, 140, 60]]);
  // About a source it covers all of that day.
  assert.deepEqual(decide(reportOf({ 'campaign:a': { a: 200 } }), said(reportOf({ [SMALL]: { a: 60, b: 70 } }), SMALL, 'people')).days, [[0, 0, 200]]);
});

test('an older answer neither comes back nor goes on where a newer one says the other thing', () => {
  const [old, short] = ['device:k:old-version', 'device:k:short-version'];
  const people = said(reportOf({ [old]: { k: 100 } }), old, 'people', 1);
  const bot = (kinds, days) => said(reportOf({ [short]: kinds }, days), short, 'bot', 2);
  // In another row, on the day of both answers and on a later one.
  assert.deepEqual(decide(reportOf({ [MANY]: { k: [300, 300], l: [10, 10] } }, [20, 22]), people, bot({ k: 100 })).days, [[100, 210, 0], [0, 310, 0]]);
  // The newer row did not have the kind on that day. So it says nothing about it.
  assert.deepEqual(decide(reportOf({ [MANY]: { k: 200, l: 10 } }), people, bot({ k: [100, 0], l: [0, 50] }, [18, 20])).days, [[10, 0, 200]]);
  // A busy page with two first days, and then a later day.
  const page = (first, visits, days) => reportOf({ [`page:/soup:${day(first)}`]: { '/soup': visits } }, days);
  const two = [said(page(19, [100, 300], [19, 20]), `page:/soup:${day(19)}`, 'people', 1), said(page(20, 300), `page:/soup:${day(20)}`, 'bot', 2)];
  assert.deepEqual(decide(page(20, [300, 300], [20, 22]), ...two).days, [[300, 0, 0], [0, 300, 0]]);
  // The same with busy days that have no source or page in common.
  const busy = (first, kinds, days) => reportOf({ [`busy:${day(first)}`]: kinds }, days);
  const days = [said(busy(19, { a: [100, 100] }, [19, 20]), `busy:${day(19)}`, 'people', 1), said(busy(20, { b: 100 }), `busy:${day(20)}`, 'bot', 2)];
  assert.deepEqual(decide(busy(20, { c: [300, 300] }, [20, 22]), ...days).days, [[100, 200, 0], [0, 300, 0]]);
  // Of two answers at the same moment, nobody is called a bot.
  assert.deepEqual(decide(reportOf({ [MANY]: { k: 100 } }), people, { ...bot({ k: 100 }), at: people.at }).days, [[0, 0, 100]]);
});

test('"real people" about a kind of device goes on in another row, and not in one that stood beside it', () => {
  const [old, short] = ['device:k:old-version', 'device:k:short-version'];
  const word = said(reportOf({ [old]: { k: 100 }, [short]: { k: 80 } }), old, 'people');
  assert.deepEqual(decide(reportOf({ [old]: { k: [100, 90] }, [short]: { k: [80, 70], verdict: 'bot' } }, [20, 21]), word).days, [[80, 0, 100], [70, 0, 90]]);
  // Each kind by itself: only one of the two stood there.
  const quiet = said(reportOf({ 'device:k:no-pages': { k: 100, l: 50 }, [MANY]: { l: 40, m: 60 } }), 'device:k:no-pages', 'people');
  assert.deepEqual(decide(reportOf({ [MANY]: { k: [100, 90], l: [40, 40], m: [60, 60], verdict: 'bot' } }, [20, 21]), quiet).days, [[100, 0, 100], [100, 0, 90]]);
  const then = said(reportOf({ [old]: { k: 100 } }), old, 'people');
  const joined = (k, days, more = {}) => reportOf({ [MANY]: { k, l: k.map(() => 30), verdict: 'bot', ...more } }, days);
  // Also on a day before, which the first row was too small for.
  assert.deepEqual(decide(joined([10, 100, 90], [19, 20, 21]), then).days, [[30, 0, 10], [30, 0, 100], [30, 0, 90]]);
  // Not after a pause of more than five days, as far as the report shows one.
  assert.deepEqual(decide(joined([100, 90], [20, 26]), then).days, [[30, 0, 100], [120, 0, 0]]);
  assert.deepEqual(decide(joined([90, 90], [26, 27]), then).days, [[30, 0, 90], [30, 0, 90]]);
  // The visits that it does not decide do not fill the pause.
  assert.deepEqual(decide(reportOf({ [short]: { k: [80, 70, 70] }, [MANY]: { k: [0, 0, 90], l: [0, 0, 30], verdict: 'bot' } }, [20, 23, 26]), word).days[2], [120, 70, 0]);
  // Nor when nobody stays any more.
  const read = said(reportOf({ [old]: { k: 100, engaged: { k: 70 } } }), old, 'people');
  const [stay, leave] = [60, 0].map((engaged) => decide(joined([100, 90], [20, 21], { engaged: { k: [70, engaged], l: [0, 0] } }), read).days[1]);
  assert.deepEqual([stay, leave], [[30, 0, 90], [120, 0, 0]]);
});

test('what a row had beside the answered one is known for each source, so one that moves there is found', () => {
  const page = `page:/soup:${day(20)}`;
  const bot = said(reportOf({ [page]: { a: 20, b: 200, c: 100 } }), page, 'bot', 1);
  const people = said(reportOf({ [SMALL]: { a: 300, b: 400 }, [page]: { a: 20, b: 200, c: 100 } }), SMALL, 'people', 2);
  // The source that left that row does not hide the one that came.
  assert.deepEqual(decide(reportOf({ [SMALL]: { b: 400 }, [page]: { a: 280, c: 100 } }), bot, people).days, [[120, 0, 660]]);
  // Nor does a new source in the answered row hide one that is in no row any more.
  const readers = said(reportOf({ [SMALL]: { a: 100, b: 60 } }), SMALL, 'people');
  const now = (kinds, word = readers) => decide(reportOf({ [SMALL]: kinds, 'device:k': { k: 250, verdict: 'bot' } }), word).days[0].slice(0, 2);
  assert.deepEqual(now({ b: 60, c: 500 }), [150, 600]);
  // Visits without a name, then or now, can be the same.
  assert.deepEqual(now({ b: 60, '': 80 }), [230, 100]);
  assert.deepEqual(now({ a: 60, c: 70 }, said(reportOf({ [SMALL]: { a: 60, '': 100 } }), SMALL, 'people')), [220, 30]);
  // A report from before the rows had any names.
  const old = reportOf({ [SMALL]: { a: 100 } });
  delete old.groups[0].kinds;
  assert.deepEqual(decide(reportOf({ 'device:k': { k: 250, verdict: 'bot' } }), said(old, SMALL, 'people')).days, [[150, 100, 0]]);
});

test('confirmed readers who are in no row of theirs any more are unclear in the row of a bot, and never more than are missing', () => {
  const [page, busy] = [`page:/soup:${day(20)}`, `busy:${day(20)}`];
  const readers = said(reportOf({ [page]: { '/soup': 200 } }), page, 'people', 3);
  const newBot = { [MANY]: { k: 250, verdict: 'bot' } };
  assert.deepEqual(decide(reportOf(newBot), readers).days, [[50, 200, 0]]);
  // A row with the same source stood beside them, so its visits are none of them.
  const beside = { 'campaign:a': { a: 300 } };
  const fromSource = said(reportOf({ [busy]: { a: 200 }, ...beside }), busy, 'people');
  assert.deepEqual(decide(reportOf({ ...beside, ...newBot }), fromSource).days, [[50, 500, 0]]);
  // A row that nobody calls a bot has none of them to keep, however large.
  const bot = said(reportOf({ 'device:l': { l: 300 } }), 'device:l', 'bot', 1);
  assert.deepEqual(decide(reportOf({ 'device:m': { m: 600 }, 'device:l': { l: 300 } }), readers, bot).days, [[100, 800, 0]]);
  // The readers of two pages can be in two bots.
  const stew = said(reportOf({ [`page:/stew:${day(20)}`]: { '/stew': 200 } }), `page:/stew:${day(20)}`, 'people', 2);
  assert.deepEqual(decide(reportOf({ 'device:k': { k: 210, verdict: 'bot' }, 'device:l': { l: 200, verdict: 'bot' } }), readers, stew).days, [[10, 400, 0]]);
  // They can be the same people as those of an older answer, or others.
  const device = said(reportOf({ 'device:k': { k: 200 } }), 'device:k', 'people', 1);
  for (const [first, second] of [[device, { ...readers }], [{ ...device, at: new Date(9000).toISOString() }, readers]]) {
    const { days, row } = decide(reportOf({ [MANY]: { k: 200, l: 120, verdict: 'bot' } }), first, second);
    assert.deepEqual([days, row(MANY).earlierAnswers.find(({ unsure }) => unsure).unsure], [[[0, 120, 200]], 120]);
  }
  // People with a device are not in a row whose devices all have another name.
  const named = said(reportOf({ 'device:k': { k: 200 } }), 'device:k', 'people');
  assert.deepEqual(decide(reportOf({ [MANY]: { l: 300, verdict: 'bot' } }), named).days, [[300, 0, 0]]);
  assert.deepEqual(decide(reportOf({ [MANY]: { l: 300, '': 150, verdict: 'bot' } }), named).days, [[300, 150, 0]]);
  // Unless some had no name when the person answered.
  const unnamed = said(reportOf({ 'device:k': { k: 100, '': 100 } }), 'device:k', 'people');
  assert.deepEqual(decide(reportOf({ [MANY]: { l: 300, verdict: 'bot' } }), unnamed).days, [[100, 200, 0]]);
});

test('a row says what the answers about it decide, and keeps Notice\'s verdict when they differ', () => {
  const [a, b] = ['campaign:a', 'campaign:b'];
  const word = (id, verdict, at) => said(reportOf({ [id]: { [id.split(':')[1]]: 60 } }), id, verdict, at);
  const both = reportOf({ [SMALL]: { a: 60, b: 60 } });
  const differ = decide(both, word(a, 'people', 1), word(b, 'bot', 2));
  assert.deepEqual([differ.days, differ.row(SMALL).verdict, differ.row(SMALL).earlierAnswers.map(({ id, verdict, visits }) => [id, verdict, visits])], [[[60, 0, 60]], 'unclear', [[b, 'bot', 60], [a, 'people', 60]]]);
  // What no answer is about can still be Direct.
  assert.deepEqual(decide(reportOf({ [MANY]: { k: 100, l: 80, verdict: 'bot' } }), said(reportOf({ 'device:k': { k: 100 } }), 'device:k', 'people')).row(MANY).direct, { visits: 80, engaged: null });
  const same = decide(both, word(a, 'people', 1), word(b, 'people', 2)).row(SMALL);
  assert.deepEqual([same.verdict, same.earlierAnswers, same.answeredAs], ['people', undefined, b]);

  // Who agrees with Notice about a bot takes nothing away from it.
  const square = (visits, days) => reportOf({ 'device:square': { k: visits, verdict: 'bot', evidence: ODD } }, days);
  const agreed = decide(square([300, 400], [5, 20]), said(square([300], [5]), 'device:square', 'bot'));
  assert.deepEqual([agreed.days, agreed.row('device:square').outdatedCorrection], [[[300, 0, 0], [400, 0, 0]], undefined]);

  // From 20 visits on, the row says how many the answer covers nowhere else.
  const told = [8, 20].map((visits) => { const found = reportOf({ [SMALL]: { a: 90, '': visits } }); return decide(found, said(found, SMALL, 'bot')).row(SMALL).onlyHere; });
  assert.deepEqual(told, [undefined, 20]);
  assert.equal(certain({ visits: 100, unclear: 1, notChecked: 2, people: 4, bots: 8 }), 85);
});

test('a saved answer that has no room loses the rows around it first, then the smallest kinds, then the oldest days', () => {
  const visits = (from, days) => Array.from({ length: days }, (_, index) => from + index);
  const mark = (kinds, days) => ({ from: day(0), to: day(0), busiest: 1, engaged: null, version: null, spread: null, shown: visits(40_000, days),
    kinds: Array.from({ length: kinds }, (_, kind) => ({ code: `kind${kind}`, shown: visits(1000 - kind, days) })), beside: [0, kinds - 1].map((kind) => ({ code: 'beside', kind: `kind${kind}`, shown: visits(300 + kind, days) })), near: [{ code: 'near', shown: visits(500, days) }] });
  const read = (whole) => { const note = botMarkNote(whole); assert.ok(note.length <= 2000); return botCorrections([{ kind: 'finding', key: botDecisionKey('x'), status: 'marked', note }])[0].mark; };
  const fits = (kinds, days) => read({ ...mark(kinds, days), near: undefined }).kinds.length === kinds && read({ ...mark(kinds, days), near: undefined }).shown.length === days;
  const most = Array.from({ length: 60 }, (_, index) => 60 - index).find((kinds) => fits(kinds, 20));
  const without = read(mark(most, 20));
  assert.deepEqual([without.near, without.kinds.length, without.beside.length, without.unnamed], [undefined, most, 2, undefined]);

  const fewer = read(mark(most + 2, 20));
  const lost = mark(most + 2, 20).kinds.slice(fewer.kinds.length);
  assert.ok(lost.length > 0 && fewer.kinds.length > 0);
  // A row beside it is known by the kinds that are left.
  assert.deepEqual(fewer.beside.map(({ kind }) => kind), ['kind0']);
  assert.deepEqual([fewer.shown.length, fewer.unnamed, fewer.rest], [20, sum(lost.flatMap(({ shown }) => shown)), visits(0, 20).map((index) => sum(lost.map(({ shown }) => shown[index])))]);

  // Without any kind, the rows beside it have nothing in common with it.
  const long = read(mark(3, 380));
  assert.deepEqual([long.kinds, long.beside], [[], undefined]);
  assert.ok(long.shown.length > 200 && long.rest.length === long.shown.length);
  const one = read({ ...mark(1, 380), kinds: [{ code: 'kind0' }], rest: visits(7000, 380) });
  assert.ok(one.shown.length < 380 && [one.rest, one.beside[0].shown].every((list) => list.length === one.shown.length), 'every list ends on the last day');
});

test('the visits of each day are written short, and a damaged text is not read', () => {
  const visits = [5, 0, 36, 0, 0, 0, 0, 1];
  assert.equal(writeBotSeries(visits), '5,,10,*4,1');
  assert.deepEqual(readBotSeries('5,,10,*4,1'), visits);
  for (const text of ['*zzzzzz', '5,-1', '5;6', ' 5', 5, null]) assert.equal(readBotSeries(text), null, String(text));
});

test('a row lists what Google Analytics names in it, with the visits that stayed, and nothing without a name', () => {
  const phone = (operatingSystem, visits, stayed) => [120, 121, 122, 123].map((version) => device(20, visits / 4, { operatingSystem, screenResolution: '375x812', browserVersion: `${version}.0.0.0`, ...unread(visits / 4), engagedSessions: stayed / 4 }));
  const { groups: [row] } = report(eachItsPage([...phone('Windows', 200, 8), ...phone('Android', 160, 4), ...phone('iOS', 120, 0)]));
  assert.equal(row.id, MANY);
  assert.deepEqual(row.kinds.map(({ visits, engaged }) => [visits, engaged].map(readBotSeries)), [[[200], [8]], [[160], [4]], [[120], [0]]]);
  const link = { sessionDefaultChannelGroup: 'Referral', sessionSourceMedium: '(not set) / referral' };
  const unknown = report(campaign(20, 800, 0, link));
  assert.deepEqual(unknown.groups.map(({ id, kinds }) => [id, kinds]), [[SMALL, []]]);
});
