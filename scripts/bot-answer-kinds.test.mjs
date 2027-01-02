// What a person's answer decides once its visits are in another row. Each report here
// is written by hand: its rows, and the visits of each kind in them on each day.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { botCode, botCorrections, botDecisionKey, botMarkNote, readBotSeries, writeBotSeries } from '../packages/contract/src/bot-corrections.mts';
import { certain } from '../packages/contract/src/bot-bursts.mts';
import { applyBotCorrections, botAnswer, directVisitReading } from '../packages/contract/src/bot-detector.mts';
import { campaign, countedAs, day, device, eachItsPage, numbers, range, report, unread } from './test-fixtures/bot-visits.mjs';

const sum = (values) => values.reduce((total, value) => total + value, 0);
const NO_FIX = { text: '', conditions: null, ruleCanFollow: false, catches: 0, othersMatched: 0, sameScreen: 0, affected: '', tests: [] };

/** `rows` has for each id the visits of its kinds, as one number or one for each day.
 * Under "" are those without a name, and under `few` those of kinds that no row has five
 * visits of. What is no number is a field of the row. */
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
      ...(visits.has('few') ? { unlisted: writeBotSeries(at.map((index) => visits.get('few')[index])) } : {}),
      kinds: [...visits].filter(([name]) => name !== '' && name !== 'few').sort(([, one], [, other]) => sum(other) - sum(one)).map(([name, on]) => ({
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

test('"a bot" counts in its own row only, and never covers more visits of a day than the person saw there', () => {
  // Said about one source in the row of all small ones, and again in its own row.
  const shared = said(reportOf({ [SMALL]: { a: 100, b: 40 } }), SMALL, 'bot', 1);
  const alone = said(reportOf({ 'campaign:a': { a: 100 } }), 'campaign:a', 'bot', 2);
  assert.deepEqual(decide(reportOf({ [SMALL]: { a: 300, b: 40 } }), shared, alone).days, [[140, 200, 0]]);
  // In two other rows its visits count as Notice says, and the person can answer there.
  const split = { 'campaign:a': { a: 80, verdict: 'bot' }, [`source:a:${day(20)}`]: { a: 80 } };
  assert.deepEqual(decide(reportOf(split), shared).days, [[80, 80, 0]]);
  assert.deepEqual(decide(reportOf(split), shared, said(reportOf(split), `source:a:${day(20)}`, 'bot', 2)).days, [[160, 0, 0]]);
  // Visits that came to another row take nothing from those that are still here.
  assert.deepEqual(decide(reportOf({ [SMALL]: { a: 100, b: 40 }, 'campaign:a': { a: 60 } }), shared).days, [[140, 60, 0]]);
  // The same busy page, named after another first day.
  const page = (first, visits, days) => reportOf({ [`page:/soup:${day(first)}`]: { '/soup': visits } }, days);
  const two = [said(page(19, [100, 300], [19, 20]), `page:/soup:${day(19)}`, 'bot', 1), said(page(20, 400), `page:/soup:${day(20)}`, 'bot', 2)];
  assert.deepEqual(decide(page(20, 900), ...two).days, [[400, 500, 0]]);
  // Of each kind by itself: five visits had no name, and are none of this source.
  const mixed = said(reportOf({ [SMALL]: { a: 90, '': 5 } }), SMALL, 'bot');
  assert.deepEqual(decide(reportOf({ [SMALL]: { a: 105 } }), mixed).days, [[90, 15, 0]]);
});

test('"real people" about a busy day covers in other rows only as many of a source or page as that day had', () => {
  const busy = `busy:${day(20)}`;
  const word = said(reportOf({ [busy]: { a: 60, '/soup': 70 } }), busy, 'people');
  assert.deepEqual(decide(reportOf({ 'campaign:a': { a: 200 } }), word).days, [[0, 140, 60]]);
  // About a source it covers all of that day.
  assert.deepEqual(decide(reportOf({ 'campaign:a': { a: 200 } }), said(reportOf({ [SMALL]: { a: 60, b: 70 } }), SMALL, 'people')).days, [[0, 0, 200]]);
});

test('where a newer answer says the other thing, an older one does not go on, and no other row gets a bot', () => {
  const [old, short] = ['device:k:old-version', 'device:k:short-version'];
  const people = said(reportOf({ [old]: { k: 100 } }), old, 'people', 1);
  const bot = (kinds, days) => said(reportOf({ [short]: kinds }, days), short, 'bot', 2);
  // The confirmed people go on in another row, whatever the person said about a third one.
  assert.deepEqual(decide(reportOf({ [MANY]: { k: [300, 300], l: [10, 10] } }, [20, 22]), people, bot({ k: 100 })).days, [[0, 10, 300], [0, 10, 300]]);
  // A newer answer about the row itself had another kind on that day, and says nothing about theirs.
  const both = [said(reportOf({ [old]: { k: 100 } }), old, 'people', 1), early(reportOf({ [old]: { k: [100, 0], l: [0, 50] } }, [18, 20]), old, 'bot', 2)];
  assert.deepEqual(decide(reportOf({ [old]: { k: 200, l: 60 } }), ...both).days, [[50, 10, 200]]);
  // A busy page with two first days, and then a later day.
  const page = (first, visits, days) => reportOf({ [`page:/soup:${day(first)}`]: { '/soup': visits } }, days);
  const two = [said(page(19, [100, 300], [19, 20]), `page:/soup:${day(19)}`, 'people', 1), said(page(20, 300), `page:/soup:${day(20)}`, 'bot', 2)];
  assert.deepEqual(decide(page(20, [300, 300], [20, 22]), ...two).days, [[300, 0, 0], [0, 300, 0]]);
  // Of busy days that have no source or page in common, nobody has said anything about the new one.
  const busy = (first, kinds, days) => reportOf({ [`busy:${day(first)}`]: kinds }, days);
  const days = [said(busy(19, { a: [100, 100] }, [19, 20]), `busy:${day(19)}`, 'people', 1), said(busy(20, { b: 100 }), `busy:${day(20)}`, 'bot', 2)];
  assert.deepEqual(decide(busy(20, { c: [300, 300] }, [20, 22]), ...days).days, [[0, 300, 0], [0, 300, 0]]);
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
  // Their own row can lose its names. What came to it since then is a bot's.
  const all = said(reportOf({ [MANY]: { k: 120, l: 80, verdict: 'bot' } }), MANY, 'people');
  for (const [visits, left] of [[200, [0, 200, 0]], [260, [60, 200, 0]], [150, [0, 150, 0]]]) {
    const nameless = reportOf({ [MANY]: { '': visits, verdict: 'bot' } });
    const { days, row } = decide(nameless, all);
    assert.deepEqual([days, row(MANY).verdict], [[left], left[0] > 0 ? 'bot' : 'unclear']);
    assert.deepEqual(decide(nameless, all, said(nameless, MANY, 'bot', 2)).days, [[visits, 0, 0]]);
  }
  const first = said(reportOf({ [MANY]: { '': 200, verdict: 'bot' } }), MANY, 'bot', 2);
  assert.deepEqual(decide(reportOf({ [MANY]: { '': 260, verdict: 'bot' } }), all, first).days, [[260, 0, 0]]);
  // Visits with the name of another device are not theirs.
  assert.deepEqual(decide(reportOf({ [MANY]: { m: 200, '': 50, verdict: 'bot' } }), all).days, [[200, 50, 0]]);
  // Those who are in another row with their name are not missing.
  assert.deepEqual(decide(reportOf({ [MANY]: { '': 200, verdict: 'bot' }, 'device:k': { k: 120 } }), all).days, [[120, 80, 120]]);
  // Some of them can be in another row at the same time, and each counts once.
  assert.deepEqual(decide(reportOf({ [MANY]: { '': 120, verdict: 'bot' }, 'device:z': { '': 300, verdict: 'bot' } }), all).days, [[220, 200, 0]]);
});

test('a row says what the answers about it decide, and keeps Notice\'s verdict when they differ', () => {
  const [a, b] = ['campaign:a', 'campaign:b'];
  const word = (id, verdict, at) => said(reportOf({ [id]: { [id.split(':')[1]]: 60 } }), id, verdict, at);
  const both = reportOf({ [SMALL]: { a: 60, b: 60 } });
  const differ = decide(both, word(a, 'people', 1), word(b, 'bot', 2));
  assert.deepEqual([differ.days, differ.row(SMALL).verdict, differ.row(SMALL).earlierAnswers.map(({ id, verdict, visits }) => [id, verdict, visits])], [[[0, 60, 60]], 'unclear', [[a, 'people', 60]]]);
  // What no answer is about can still be Direct.
  assert.deepEqual(decide(reportOf({ [MANY]: { k: 100, l: 80, verdict: 'bot' } }), said(reportOf({ 'device:k': { k: 100 } }), 'device:k', 'people')).row(MANY).direct, { visits: 80, engaged: null });
  const same = decide(both, word(a, 'people', 1), word(b, 'people', 2)).row(SMALL);
  assert.deepEqual([same.verdict, same.earlierAnswers, same.answeredAs], ['people', undefined, b]);

  // Who agrees with Notice about a bot takes nothing away from it.
  const square = (visits, days) => reportOf({ 'device:square': { k: visits, verdict: 'bot', evidence: ODD } }, days);
  const agreed = decide(square([300, 400], [5, 20]), said(square([300], [5]), 'device:square', 'bot'));
  assert.deepEqual([agreed.days, agreed.row('device:square').outdatedCorrection], [[[300, 0, 0], [400, 0, 0]], undefined]);

  // From 20 visits on, the row says how many "real people" covers nowhere else.
  const told = (visits, verdict) => { const found = reportOf({ [SMALL]: { a: 90, '': visits } }); return decide(found, said(found, SMALL, verdict)).row(SMALL).onlyHere; };
  assert.deepEqual([told(8, 'people'), told(20, 'people'), told(20, 'bot')], [undefined, 20, undefined]);
  assert.equal(certain({ visits: 100, unclear: 1, notChecked: 2, people: 4, bots: 8 }), 85);
});

test('a saved answer that has no room loses the rows around it first, then the numbers of the smallest kinds, then the oldest days', () => {
  const visits = (from, days) => Array.from({ length: days }, (_, index) => from + index);
  const mark = (kinds, days) => ({ from: day(0), to: day(0), busiest: 1, engaged: null, version: null, spread: null, shown: visits(40_000, days),
    kinds: Array.from({ length: kinds }, (_, kind) => ({ code: `kind${kind}`, shown: visits(1000 - kind, days) })), beside: [0, kinds - 1].map((kind) => ({ code: 'beside', kind: `kind${kind}`, shown: visits(300 + kind, days) })), near: [{ code: 'near', shown: visits(500, days) }] });
  const read = (whole) => { const note = botMarkNote(whole); assert.ok(note.length <= 2000); return botCorrections([{ kind: 'finding', key: botDecisionKey('x'), status: 'marked', note }])[0].mark; };
  const fits = (kinds, days) => read({ ...mark(kinds, days), near: undefined }).kinds.every(({ shown }) => shown);
  const most = Array.from({ length: 60 }, (_, index) => 60 - index).find((kinds) => fits(kinds, 20));
  const without = read(mark(most, 20));
  assert.deepEqual([without.near, without.kinds.length, without.beside.length, without.unnamed], [undefined, most, 2, undefined]);

  // Of one without numbers, they are what the others leave.
  const rows = (kinds) => { const { shown, kinds: list, ...others } = mark(kinds, 20); return { ...others, kinds: list, shown: shown.map((_, index) => sum(list.map((kind) => kind.shown[index]))) }; };
  const numbered = ({ kinds }) => kinds.filter((kind) => kind.shown).length;
  const single = read(rows(most + 1));
  assert.deepEqual([single.kinds.length, numbered(single), single.beside.length, single.shown.length], [most + 1, most, 2, 20]);
  // Two or more share what is left, and a row beside them is not known any more.
  const fewer = read(rows(most + 2));
  assert.deepEqual([fewer.kinds.length, numbered(fewer) < most + 1, fewer.beside.map(({ kind }) => kind), fewer.shown.length], [most + 2, true, ['kind0'], 20]);

  const long = read(mark(3, 380));
  assert.deepEqual([long.kinds, long.beside], [[{ code: 'kind0' }, { code: 'kind1' }, { code: 'kind2' }], undefined]);
  assert.ok(long.shown.length > 200);
  const one = read({ ...mark(1, 380), kinds: [{ code: 'kind0' }], rest: visits(7000, 380) });
  assert.ok(one.shown.length < 380 && [one.rest, one.beside[0].shown].every((list) => list.length === one.shown.length), 'every list ends on the last day');
});

/** The answer without the numbers of these kinds, as when its note has no room. */
const without = (answer, ...names) => {
  const codes = names.map(botCode);
  return { ...answer, mark: { ...answer.mark, beside: answer.mark.beside?.filter(({ kind }) => !codes.includes(kind)), kinds: answer.mark.kinds.map((kind) => (codes.includes(kind.code) ? { code: kind.code } : kind)) } };
};

test('"a bot" does not cover kinds without a number in the saved answer, and "real people" covers them in its own row', () => {
  const seen = { k: 160, x: 30, y: 10 };
  const many = (kinds) => reportOf({ 'device:many': kinds });
  const [whole, bot, people] = ['bot', 'bot', 'people'].map((verdict, step) => (step === 0 ? said(many(seen), 'device:many', verdict) : without(said(many(seen), 'device:many', verdict, 2), 'x', 'y')));
  assert.deepEqual([bot, people].map((answer) => decide(many({ k: 160, x: 90, y: 50 }), answer).days), [[[160, 140, 0]], [[0, 0, 300]]]);
  // One has gone and the other has grown, so nobody knows whether these were seen.
  assert.deepEqual(decide(many({ k: 160, y: 40 }), bot).days, [[160, 40, 0]]);
  // The row says so, and that a new answer has room for all of them.
  const told = (kinds, ...words) => { const { days: [[bots]], row } = decide(many(kinds), ...words); const { outdatedCorrection: { visits, noRoom } = {}, onlyHere } = row('device:many'); return [bots, visits, noRoom, onlyHere]; };
  assert.deepEqual([told(seen, bot), told({ ...seen, k: 200 }, bot), told({ ...seen, k: 200, x: 0, y: 0 }, bot)], [[160, 40, undefined, undefined], [160, 80, undefined, undefined], [160, 40, undefined, undefined]]);
  assert.deepEqual(told(seen, people), [0, undefined, undefined, 40]);
  // Nor does an earlier answer that has the numbers: of one day the newest decides.
  assert.deepEqual(told(seen, whole, bot), [160, 40, undefined, undefined]);
  // Of a device that ordinary readers do not have, every visit is meant.
  const odd = (kinds) => reportOf({ 'device:many': { ...kinds, evidence: ODD } });
  assert.deepEqual(decide(odd({ k: 160, x: 90, y: 50 }), without(said(odd(seen), 'device:many', 'bot'), 'x', 'y')).days, [[300, 0, 0]]);
  const busy = (kinds) => reportOf({ [`busy:${day(20)}`]: kinds });
  assert.deepEqual(decide(busy({ k: 160, y: 90 }), without(said(busy(seen), `busy:${day(20)}`, 'bot'), 'x', 'y')).days, [[160, 90, 0]]);
  // In another row nobody knows how many of them are meant. They are unclear in a bot's
  // row when the person called them real people.
  const moved = reportOf({ 'device:many': { k: 160 }, 'device:x': { x: 70, y: 30, verdict: 'bot' } });
  assert.deepEqual([bot, people].map((answer) => decide(moved, answer).days), [[[260, 0, 0]], [[60, 40, 160]]]);
  // And it says nothing about those that an earlier answer called real people.
  const readers = said(reportOf({ 'device:many': { x: 70 } }), 'device:many', 'people', 1);
  const joined = reportOf({ 'device:many': seen, 'device:x': { x: 70, z: 30, verdict: 'bot' } });
  assert.deepEqual(decide(joined, readers, without(said(joined, 'device:many', 'bot', 2), 'x', 'y')).row('device:x').days.map(({ people }) => people), [70]);
  // The number of a single one is known.
  assert.deepEqual(decide(many(seen), without(whole, 'y')).days, [[200, 0, 0]]);
  const single = without(said(many(seen), 'device:many', 'people'), 'y');
  assert.deepEqual(decide(reportOf({ 'device:many': { k: 160, x: 30 }, 'device:x': { y: 30, verdict: 'bot' } }), single).days, [[0, 0, 220]]);
});

test('a kind that the report does not list any more takes no confirmed reader into a bot', () => {
  const old = 'device:k:old-version';
  const readers = said(reportOf({ [old]: { k: 100 } }), old, 'people');
  const phones = (kinds, more = {}) => reportOf({ [MANY]: { ...Object.fromEntries(Object.entries(kinds).map(([name, visits]) => [name, [visits, visits]])), verdict: 'bot' }, ...more }, [20, 21]);
  // Four of the visits have a kind that no row has more of, and it can be theirs.
  const now = decide(phones({ l: 30, few: 4 }), readers);
  assert.deepEqual([now.days, now.row(MANY).earlierAnswers.map(({ verdict, visits, unsure }) => [verdict, visits, unsure])], [[[30, 4, 0], [30, 4, 0]], [['people', 0, 8]]]);
  // It is not while another row lists theirs, in a row of sources, or with another screen.
  assert.deepEqual(decide(phones({ l: 30, few: 4 }, { 'device:k:short-version': { k: [9, 9] } }), readers).days[1], [34, 0, 9]);
  const small = said(reportOf({ 'campaign:a': { a: 100 } }), 'campaign:a', 'people');
  const wide = said(reportOf({ 'device:k:1920x1080': { k: 100 } }), 'device:k:1920x1080', 'people');
  assert.deepEqual([small, wide].map((word) => decide(phones({ l: 30, few: 4 }), word).days[1]), [[34, 0, 0], [34, 0, 0]]);

  // "A bot" covers less. An older one does not take them either, and a newer one does.
  const bot = (at) => said(phones({ k: 50, l: 30 }), MANY, 'bot', at);
  assert.deepEqual(decide(reportOf({ [MANY]: { l: 30, few: 4 } }), bot(1)).days, [[30, 4, 0]]);
  const few = (at) => said(reportOf({ [MANY]: { l: 30, few: 4 } }), MANY, 'bot', at);
  assert.deepEqual([0, 2].map((at) => decide(reportOf({ [MANY]: { l: 30, few: 4 } }), readers, few(at)).days), [[[30, 4, 0]], [[34, 0, 0]]]);
  // In their own row too, where nothing else is left of them.
  const all = said(reportOf({ [MANY]: { k: 120, l: 80, verdict: 'bot' } }), MANY, 'people');
  assert.deepEqual(decide(phones({ m: 30, few: 4 }), all).days[1], [0, 34, 0]);
});

test('a row that answers about other rows cover with one verdict follows the newest, and then the next one', () => {
  const [a, b] = ['campaign:a', 'campaign:b'].map((id, index) => said(reportOf({ [id]: { [id]: 100 } }), id, 'people', index + 1));
  const both = reportOf({ [SMALL]: { 'campaign:a': 100, 'campaign:b': 100 } });
  const told = (...words) => { const { days, row } = decide(both, ...words); const { verdict, answeredAs, earlierAnswers } = row(SMALL); return [days[0], verdict, answeredAs, earlierAnswers?.map(({ id }) => id)]; };
  assert.deepEqual(told(a, b), [[0, 0, 200], 'people', b.id, undefined]);
  // Undo takes back the newest alone.
  assert.deepEqual(told(a), [[0, 100, 100], 'unclear', undefined, [a.id]]);
});

test('confirmed readers take no visit from a bot whose row cannot have their device, or after they stayed away', () => {
  const row = 'device:chrome:375x812:many-systems';
  const bot = (kinds, days) => reportOf({ [row]: { ...kinds, verdict: 'bot' } }, days);
  const readers = (id) => said(reportOf({ [id]: { k: 100 } }), id, 'people');
  const unsure = (id) => { const now = decide(bot({ l: [30, 30], few: [0, 3] }, [20, 21]), readers(id)); return [now.days[1], now.row(row).certainty]; };
  // Another browser or screen is never in this row, and the bot keeps its verdict whole.
  for (const id of ['device:safari:ios:375x812:en-us:old-version', 'device:chrome:android:390x844:en-us:old-version']) assert.deepEqual(unsure(id), [[33, 0, 0], 'high'], id);
  // Each of these can be: its row names several systems, or no browser.
  for (const id of ['device:chrome:android:375x812:en-us:old-version', 'device:android:375x812:no-pages']) assert.deepEqual(unsure(id), [[30, 3, 0], 'medium'], id);
  const one = (id) => decide(reportOf({ 'device:chrome:windows:375x812:en-us': { l: 30, few: 3, verdict: 'bot' } }, [21]), readers(id)).days[0];
  assert.deepEqual(['device:chrome:android:375x812:en-us:old-version', 'device:chrome:windows:375x812:de-de:old-version', row, 'device:windows:375x812:no-pages'].map(one),
    [[33, 0, 0], [33, 0, 0], [30, 3, 0], [30, 3, 0]]);

  // Five days later is no break, and six days later is one, as for a kind that is listed.
  const later = (...few) => decide(bot({ l: few.map(() => 30), few: few.map(([, visits]) => visits) }, few.map(([date]) => date)), readers('device:chrome:android:375x812:en-us:old-version')).days.map(([bots]) => bots);
  assert.deepEqual([later([20, 0], [25, 3]), later([20, 0], [26, 3])], [[30, 30], [30, 33]]);
  assert.deepEqual([later([20, 0], [23, 1], [28, 2]), later([20, 0], [23, 1], [29, 2])], [[30, 30, 30], [30, 30, 32]]);
  // In the row that the answer is about, they hold after any break.
  const mine = said(reportOf({ [row]: { k: 100, m: 50 } }), row, 'people');
  assert.deepEqual(decide(bot({ l: [30, 30], few: [0, 3] }, [20, 26]), mine).days.map(([bots]) => bots), [0, 0]);
});

test('confirmed readers hold back no more of a bot than can be theirs', () => {
  // A bot with another system or language on nearly every visit. Of each kind this row has at most four.
  const bot = reportOf({ [MANY]: { l: 30, few: 400, verdict: 'bot' } }, [21]);
  const phone = (language, at) => { const id = `device:chrome:android:375x812:${language}:old-version`; return said(reportOf({ [id]: { [id]: 300 } }), id, 'people', at); };
  const [one, again, other] = [phone('en-us', 1), phone('en-us', 2), phone('de-de', 3)];
  const after = (...words) => { const { days, row } = decide(bot, ...words); return [days[0], row(MANY).verdict]; };
  assert.deepEqual([after(one), after(one, { ...again, id: `@later:${again.id}` }), after(one, other)],
    [[[426, 4, 0], 'bot'], [[426, 4, 0], 'bot'], [[422, 8, 0], 'bot']]);
});

test('visits that stood in the row of a bot when the person answered stay there, also when their kind is not listed any more', () => {
  const phone = 'device:chrome:android:375x812:en-us';
  // Four visits of the bot are of the same kind of device as the readers.
  const seen = reportOf({ [phone]: { [phone]: [0, 100], verdict: 'unclear' }, [MANY]: { l: [300, 300], [phone]: [2, 2], verdict: 'bot' } }, [20, 21]);
  const readers = said(seen, phone, 'people');
  const after = (few, days) => { const { days: now, row } = decide(reportOf({ [MANY]: { l: few.map(() => 300), few, verdict: 'bot' } }, days), readers); return [now.map(([bots, unclear]) => [bots, unclear]), row(MANY).certainty]; };
  // The readers left the report, and the bot's row is as it was, or goes on.
  assert.deepEqual(after([2, 2], [20, 21]), [[[302, 0], [302, 0]], 'high']);
  assert.deepEqual(after([2, 2, 3], [20, 21, 22]), [[[302, 0], [302, 0], [303, 0]], 'high']);
  // Of more than stood there, two can be theirs: no kind without a name has five.
  assert.deepEqual(after([2, 9], [20, 21]), [[[302, 0], [307, 2]], 'medium']);
  // Another row has them the day after, and then only that one can have these readers.
  const other = 'device:android:375x812:no-pages';
  const both = (few, days) => decide(reportOf({ [MANY]: { l: days.map(() => 300), few: days.map(() => 2), verdict: 'bot' }, [other]: { m: days.map(() => 50), few, verdict: 'bot' } }, days), readers).days.map(([, unclear]) => unclear);
  assert.deepEqual(both([0, 3], [21, 22]), [0, 3]);
  // The row that stood there does not say that they still come. So ten days later they hold back nothing.
  assert.deepEqual(both([0, 0, 0, 0, 3], [21, 24, 27, 30, 31]), [0, 0, 0, 0, 0]);
});

test('what "real people" leaves to a newer answer about other visits does not go to an older "a bot" about the same row', () => {
  const page = (kinds, days) => reportOf({ [`page:/soup:${day(20)}`]: kinds }, days);
  const older = said(page({ '/soup': [10, 40], few: [0, 4] }, [20, 21]), `page:/soup:${day(20)}`, 'bot', 1);
  const people = { ...said(page({ '/soup': 60 }), `page:/soup:${day(20)}`, 'people', 2), id: `@later:page:/soup:${day(20)}` };
  const source = said(reportOf({ 'campaign:z': { z: 30 } }), 'campaign:z', 'bot', 3);
  const now = page({ '/soup': [60, 47], few: [0, 18] }, [20, 21]);
  assert.deepEqual(decide(now, older, people).days, [[0, 0, 60], [0, 0, 65]]);
  // The 18 can be of that source. But an answer about another row takes no confirmed reader away.
  assert.deepEqual(decide(now, older, people, source).days, [[0, 0, 60], [0, 0, 65]]);
  // Without the answer in between, the older one holds for what it showed.
  assert.deepEqual(decide(now, older, source).days, [[10, 50, 0], [44, 21, 0]]);
  // It also holds for a day before the one that the person called real people.
  const before = said(page({ '/soup': [30, 10], few: [6, 0] }, [18, 20]), `page:/soup:${day(20)}`, 'bot', 1);
  assert.deepEqual(decide(page({ '/soup': [30, 60], few: [6, 0] }, [18, 20]), before, people, source).days, [[36, 0, 0], [0, 0, 60]]);
  // And for the day after, when it was about that day and "real people" was not.
  const apart = said(reportOf({ [`page:/soup:${day(21)}`]: { '/soup': 40, few: 20 } }, [21]), `page:/soup:${day(21)}`, 'bot', 1);
  assert.deepEqual(decide(now, apart, people, source).days, [[0, 0, 60], [58, 7, 0]]);
  // Once the person called the row itself a bot, an older "real people" keeps only the kind that it had and the newer answer had not.
  const row = (kinds) => reportOf({ [MANY]: { ...kinds, verdict: 'bot' } });
  const last = { ...said(row({ q: 50, r: 50 }), MANY, 'bot', 2), id: `@later:${MANY}` };
  assert.deepEqual(['k', 'l'].map((kind) => decide(row({ l: 30, few: 3 }), said(row({ [kind]: 100 }), MANY, 'people', 1), last).days[0]), [[33, 0, 0], [3, 0, 30]]);
  // In another row it still does, whatever kind the newer answer was about.
  const phone = 'device:chrome:android:375x812:en-us:old-version';
  const [once, later] = ['people', 'bot'].map((verdict, index) => (kind) => ({ ...said(reportOf({ [phone]: { [kind]: 100 } }), phone, verdict, index + 1), id: `${index === 0 ? '' : '@later:'}${phone}` }));
  assert.deepEqual(['q', 'k'].map((kind) => decide(row({ l: 30, few: 3 }), once('k'), later(kind)).days[0]), [[30, 3, 0], [30, 3, 0]]);
});

test('visits of kinds that the report does not list stay with confirmed readers, and "a bot" has no more of them than it showed', () => {
  const [old, busy] = ['device:k:old-version', `busy:${day(20)}`];
  const people = (kinds, id, at = 1) => said(reportOf({ [id]: kinds }), id, 'people', at);
  // "A bot" showed sixteen of sources that are too small for a name, whichever these are.
  const small = said(reportOf({ [SMALL]: { a: [30, 17], b: [3, 2], few: [0, 16] } }, [20, 21]), SMALL, 'bot');
  assert.deepEqual([4, 30].map((few) => decide(reportOf({ [SMALL]: { a: 9, few } }, [21]), small).days[0]), [[13, 0, 0], [25, 14, 0]]);
  // A newer answer calls one of these sources a bot.
  const [readers, spam] = [people({ b: 50, few: 4 }, SMALL), said(reportOf({ 'campaign:a': { a: 22 } }), 'campaign:a', 'bot', 2)];
  const again = reportOf({ [SMALL]: { b: 50, few: 4 } });
  assert.deepEqual([[readers], [readers, spam]].map((words) => decide(again, ...words).days), [[[0, 0, 54]], [[0, 0, 54]]]);
  // Nor does one about a kind of device that no row lists.
  const screen = reportOf({ 'device:k': { k: [38, 3] }, [MANY]: { m: [0, 12], few: [3, 0], verdict: 'bot' } }, [20, 21]);
  assert.deepEqual(decide(screen, people({ k: 30, few: 6 }, MANY), said(reportOf({ 'device:z': { z: 20 } }), 'device:z', 'bot', 2)).days, [[0, 0, 41], [0, 12, 3]]);
  // The same four can be readers of two answers, and count once.
  const phones = reportOf({ [MANY]: { l: 30, few: 4, verdict: 'bot' } });
  assert.deepEqual(decide(phones, people({ k: 100 }, old), people({ n: 50 }, 'device:n', 2)).days, [[30, 4, 0]]);

  // Of readers without a name as many can be in a bot's row as the own row does not show.
  const page = said(reportOf({ [busy]: { a: [100, 40], b: [5, 0], '': [0, 10] } }, [20, 21]), busy, 'people');
  assert.deepEqual(decide(reportOf({ [busy]: { a: [100, 60], few: [0, 4] }, 'device:k': { k: [0, 250], verdict: 'bot' } }, [20, 21]), page).days[1], [240, 10, 64]);
  // Confirmed readers stay people in a bot's row, also when that answer came later and is
  // about visits without a name.
  const square = (kinds) => ({ 'device:square': { ...kinds, verdict: 'bot', evidence: ODD } });
  const bot = said(reportOf(square({ '': 3 })), 'device:square', 'bot', 2);
  assert.deepEqual(decide(reportOf({ [old]: { k: 28 }, ...square({ k: 1, few: 4, '': 2 }) }), people({ k: 11 }, old), bot).days, [[6, 0, 29]]);
  const both = [people({ k: 10, '': 1 }, MANY), said(reportOf({ [MANY]: { k: 30 } }, [18]), MANY, 'bot', 2)];
  assert.deepEqual(decide(reportOf({ 'device:l': { l: 11 }, [MANY]: { l: 4, few: 2, verdict: 'bot' } }), ...both).days, [[3, 13, 1]]);
});

test('a source that no row lists any more is not counted a second time in a busy time', () => {
  const busy = `busy:${day(20)}`;
  const bot = said(reportOf({ [busy]: { a: [6, 2] } }, [20, 21]), busy, 'bot', 2);
  const now = (kinds) => reportOf({ [busy]: { b: [0, 19] }, 'campaign:c': { c: [5, 0] }, [SMALL]: { d: [9, 50], ...kinds } }, [20, 21]);
  // Two of this day's visits moved to the small sites, with or without their name.
  assert.deepEqual([{ a: [6, 2] }, { few: [0, 2] }].map((kinds) => decide(now(kinds), bot).days[1]), [[0, 71, 0], [0, 71, 0]]);
  // The others of that day stay real people when an older answer says so.
  const people = said(reportOf({ 'campaign:b': { b: [0, 19] } }, [20, 21]), 'campaign:b', 'people', 1);
  assert.deepEqual(decide(now({ few: [0, 2] }), people, bot).days[1], [0, 52, 19]);
});

test('of Direct visits the bots of a row that is none count as far as they must be Direct', () => {
  const found = reportOf({ [MANY]: { k: [100, 100], l: [0, 300], verdict: 'bot' } }, [19, 20]);
  const people = said(reportOf({ [MANY]: { k: 100 } }, [19]), MANY, 'people', 2);
  const bot = early(reportOf({ [MANY]: { l: 300 } }, [20]), MANY, 'bot', 1);
  // 500 visits, and 200 of them are no bot's.
  for (const [direct, bots] of [[500, 300], [420, 220], [200, 0]]) {
    found.groups[0].direct = { visits: direct, engaged: 0 };
    const reading = directVisitReading({ ...applyBotCorrections(found, [people, bot]), direct: { visits: 1000, engaged: 500, from: day(19), to: day(20) } });
    assert.deepEqual([reading.bots, reading.botDays, reading.engagedShareWithoutBots], [bots, bots ? [day(20)] : [], bots ? null : 0.5]);
  }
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

test('an earlier answer about the same row stays while it decides visits that came into another one', () => {
  const site = (busy) => reportOf({ 'campaign:site.example': { site: [10, 100] }, [`busy:${day(19)}`]: { site: [20, busy] } }, [19, 20]);
  const [then, now] = [site(0), site(60)];
  const [earlier, newer] = [then, now].map((found, step) => ({ ...said(found, 'campaign:site.example', 'people', step + 1), id: `@${step}:campaign:site.example` }));
  // The second one was given beside these sixty, and the first one before they came.
  assert.deepEqual([[earlier, newer], [newer]].map((words) => decide(now, ...words).days), [[[0, 20, 10], [0, 0, 160]], [[0, 20, 10], [0, 60, 100]]]);
});

test('two answers that say the same about a row decide no more than one of them showed, and nothing that stood in another row', () => {
  for (const verdict of ['bot', 'people']) {
    const [first, second] = [8, 10].map((unnamed, step) => said(reportOf({ [SMALL]: { a: 90, '': unnamed } }), SMALL, verdict, step + 1));
    const { days: [[bots, , people]] } = decide(reportOf({ [SMALL]: { a: 90, '': 40 } }), first, second);
    assert.equal(bots + people, 100, verdict);
  }
  // Those without a name in two rows are others.
  const device = said(reportOf({ [MANY]: { k: 90, '': 10 } }), MANY, 'people', 2);
  const small = said(reportOf({ [SMALL]: { a: 90, '': 8 } }), SMALL, 'people', 1);
  assert.deepEqual(decide(reportOf({ [SMALL]: { a: 90, '': 40 } }), small, device).days, [[0, 32, 98]]);
  // Twenty stood in the other row each time, and thirty came to it later.
  const [first, second] = [1, 2].map((at) => said(reportOf({ 'campaign:a': { a: 100 }, [SMALL]: { a: 20, b: 60 } }), 'campaign:a', 'people', at));
  assert.deepEqual(decide(reportOf({ 'campaign:a': { a: 100 }, [SMALL]: { a: 50, b: 60 } }), first, second).days, [[0, 80, 130]]);
  // What came between the two answers belongs to the first one.
  const site = (...kinds) => reportOf({ 'device:many': { k: [100, 100], l: [100, 100] }, 'device:other': Object.fromEntries(['k', 'l'].map((kind, index) => [kind, kinds[index]])) }, [19, 20]);
  const answers = [site([20, 20], [20, 20]), site([45, 20], [20, 20])].map((found, step) => said(found, 'device:many', 'people', step + 1));
  assert.deepEqual(decide(site([50, 50], [50, 50]), ...answers).days, [[0, 40, 260], [0, 40, 260]]);
  // Of "a bot" about two rows, each counts in its own.
  const [moved, own] = [said(reportOf({ 'campaign:a': { a: 100 }, [SMALL]: { a: 20, b: 60 } }), 'campaign:a', 'bot', 1), said(reportOf({ [SMALL]: { a: 30, b: 60 } }), SMALL, 'bot', 2)];
  assert.deepEqual(decide(reportOf({ [SMALL]: { a: 80, b: 60 } }), moved, own).days, [[90, 50, 0]]);
});

test('in a row the newest answer that reaches it decides, and other rows keep what the older ones say', () => {
  // Thirty confirmed readers moved to a row that Notice calls a bot, and eight did not.
  const windows = 'device:chrome:windows:375x812:en-us';
  const readers = said(reportOf({ [windows]: { k: 38 } }), windows, 'people', 1);
  const joined = reportOf({ [MANY]: { k: [30, 0], l: [60, 60], m: [60, 60], verdict: 'bot' }, [windows]: { k: [8, 180] } }, [20, 21]);
  assert.deepEqual(decide(joined, readers, said(joined, windows, 'bot', 2)).days, [[128, 0, 30], [300, 0, 0]]);

  // The same 111 visits in two rows, and 78 that nobody has answered about.
  const [short, phones] = ['device:chrome:macintosh:412x915:en-us:short-version', 'device:chrome:412x915:many-systems'];
  const bot = said(reportOf({ [short]: { k: 111 } }), short, 'bot', 1);
  const moved = reportOf({ [phones]: { k: [111, 0], l: [32, 32] }, 'device:chrome:macintosh:412x915:en-us:unread': { k: [78, 0] }, [short]: { k: [0, 50] } }, [20, 21]);
  assert.deepEqual(['bot', 'people'].map((verdict) => decide(moved, bot, said(moved, phones, verdict, 2)).days[0]), [[143, 78, 0], [0, 78, 143]]);

  // Sixty-five visits left a busy day, and others came to it.
  const busy = `busy:${day(20)}`;
  const crowd = said(reportOf({ [busy]: { a: 65, b: 400 } }), busy, 'bot', 1);
  const apart = reportOf({ 'campaign:a': { a: 65 }, [busy]: { b: 400, c: 300 } });
  assert.deepEqual(['bot', 'people'].map((verdict) => decide(apart, crowd, said(apart, 'campaign:a', verdict, 2)).days), [[[465, 300, 0]], [[400, 300, 65]]]);
});

test('a newer answer about another row changes nothing that an older one covers', () => {
  // The visits that the older "a bot" was about are in the larger row by now, and the newer answer decides there.
  const [short, unread, phones] = ['device:k:short-version', 'device:k:unread', MANY];
  const bot = said(reportOf({ [short]: { k: 111 } }), short, 'bot', 1);
  const now = reportOf({ [unread]: { k: 200 }, [phones]: { k: 111, l: 32 } });
  assert.deepEqual([[bot], ...['bot', 'people'].map((verdict) => [bot, said(now, phones, verdict, 2)])].map((words) => decide(now, ...words).days), [[[0, 343, 0]], [[143, 200, 0]], [[0, 200, 143]]]);

  // Sixty people of a busy day are in two rows, and the person confirms the one that is no bot.
  const [busy, page] = [`busy:${day(20)}`, `page:/soup:${day(20)}`];
  const people = said(reportOf({ [busy]: { a: 60 } }), busy, 'people', 1);
  const two = reportOf({ 'campaign:a': { a: 40, verdict: 'bot' }, [page]: { a: 40 } });
  assert.deepEqual([[people], ...['people', 'bot'].map((verdict) => [people, said(two, page, verdict, 2)])].map((words) => decide(two, ...words).days), [[[0, 20, 60]], [[0, 0, 80]], [[40, 0, 40]]]);
  // Later all are in one row. Forty of them can be the same ones.
  const again = said(two, page, 'people', 2);
  assert.deepEqual(decide(reportOf({ [SMALL]: { a: 200 } }), people, again).days, [[0, 140, 60]]);

  // The same row again, with other visits: the older "real people" keeps those that left it.
  for (const [id, verdict, left] of [[page, 'people', 100], ['campaign:a', 'bot', 60]]) {
    const first = said(reportOf({ [id]: { a: 100 } }), id, verdict, 1);
    const after = reportOf({ [id]: { a: 60 }, [SMALL]: { a: 40, b: 50 } });
    assert.deepEqual([[first], [first, { ...said(after, id, verdict, 2), id: `@later:${id}` }]].map((words) => decide(after, ...words).days[0][verdict === 'bot' ? 0 : 2]), [left, left], id);
  }
  // Also those that are in no row with their name any more.
  const readers = said(reportOf({ [MANY]: { k: 100, l: 50 } }), MANY, 'people', 1);
  const gone = reportOf({ [MANY]: { l: 50, m: 80 }, 'device:z': { '': 250, verdict: 'bot' } });
  assert.deepEqual([[readers], [readers, { ...said(gone, MANY, 'people', 2), id: `@later:${MANY}` }]].map((words) => decide(gone, ...words).days), [[[150, 180, 50]], [[150, 100, 130]]]);
});

test('when two rows of one kind become one, no confirmed visit is lost there, whichever answer came first', () => {
  // One kind of device in two rows, with 100 and 60 visits.
  const [known, beside] = ['device:k:unread', 'device:k:short-version'];
  const then = reportOf({ [known]: { k: 100 }, [beside]: { k: 60 } });
  const give = (verdicts, [first, second]) => [said(then, known, verdicts[0], first), said(then, beside, verdicts[1], second)];
  for (const order of [[1, 2], [2, 1]]) for (const verdict of ['unclear', 'bot']) {
    // [bots, unclear, people] under a new name, and under the name of either row.
    for (const [verdicts, ...expected] of [
      [['people', 'bot'], [0, 0, 160], [0, 0, 160], [60, 0, 100]],
      [['people', 'people'], [0, 0, 160], [0, 0, 160], [0, 0, 160]],
    ]) for (const [index, id] of [MANY, known, beside].entries()) {
      assert.deepEqual(decide(reportOf({ [id]: { k: 160, verdict } }), ...give(verdicts, order)).days, [expected[index]], `${verdicts}, now ${id}, in a row that is ${verdict}`);
    }
    for (const visits of [170, 130, 100, 60]) {
      const now = decide(reportOf({ [MANY]: { k: visits, l: 30, verdict } }), ...give(['people', 'bot'], order));
      assert.equal(now.days[0][2], visits);
      // The row does not say that the person called more than 100 of them people.
      assert.deepEqual(now.row(MANY).earlierAnswers.map(({ visits: all, unseen = 0 }) => [all, all - unseen]), [[visits, Math.min(visits, 100)]]);
    }
    // The confirmed row says what it has got since then, unless it is little.
    assert.deepEqual([160, 110].map((visits) => decide(reportOf({ [known]: { k: visits } }), ...give(['people', 'bot'], order)).row(known).joined), [60, undefined]);
    // The other row alone can get a new name. Its visits are people too, and the row does not say that the person called them so.
    const renamed = decide(reportOf({ [known]: { k: 100 }, [MANY]: { k: 60, l: 30, verdict } }), ...give(['people', 'bot'], order));
    assert.deepEqual([renamed.days[0][2], renamed.row(known).joined, renamed.row(MANY).earlierAnswers.map(({ visits, unseen }) => [visits, unseen])], [160, undefined, [[60, 60]]]);
    // The second answer can come a day later, when both rows have one more day.
    const later = reportOf({ [known]: { k: [100, 100] }, [beside]: { k: [60, 60] } }, [20, 21]);
    const [one, two] = order[0] === 1 ? [known, beside] : [beside, known];
    for (const id of [MANY, known, beside]) assert.deepEqual(decide(reportOf({ [id]: { k: [160, 160], verdict } }, [20, 21]), said(then, one, 'people', 1), said(later, two, 'people', 2)).days, [[0, 0, 160], [0, 0, 160]], `${one} first, now ${id}`);
    // An answer about the joined row decides all of it.
    const joined = reportOf({ [MANY]: { k: 160 } });
    assert.deepEqual(['bot', 'people'].map((last) => decide(joined, ...give(['people', 'bot'], order), said(joined, MANY, last, 3)).days), [[[160, 0, 0]], [[0, 0, 160]]]);
  }
});

test('two busy times of one report that were both called people keep all their visits in a later row', () => {
  const [soup, bread, crowd] = [`page:/soup:${day(20)}`, `page:/bread:${day(20)}`, `busy:${day(20)}`];
  for (const other of [bread, crowd]) for (const verdict of ['unclear', 'bot']) {
    const then = reportOf({ [soup]: { a: 125 }, [other]: { a: 125 } });
    const give = ([first, second], now = then) => [said(then, soup, 'people', first), said(now, other, 'people', second)];
    // Sixty others came to the row where all are now.
    const later = (words) => decide(reportOf({ 'campaign:a': { a: 310, verdict } }), ...words);
    for (const words of [give([1, 2]), give([2, 1]),
      // The second answer comes a day later: on the same rows, or when the first one is gone or has lost some to the other one.
      ...[{ [soup]: { a: [125, 10] }, [other]: { a: [125, 10] } }, { [other]: { a: [125, 10] }, 'campaign:a': { a: [125, 0] } }, { [soup]: { a: [85, 0] }, [other]: { a: [165, 10] } }].map((rows) => give([1, 2], reportOf(rows, [20, 21])))]) {
      assert.equal(later(words).days[0][2], 250, `${other}, ${verdict}`);
    }
    // The row names both answers, each with its own visits.
    assert.deepEqual(later(give([1, 2])).row('campaign:a').earlierAnswers.map(({ visits, unseen }) => [visits, unseen]), [[125, undefined], [125, undefined]]);
    // Alone in its report, each can be about the same people.
    assert.equal(later([[soup, 1], [other, 2]].map(([id, at]) => said(reportOf({ [id]: { a: 125 } }), id, 'people', at))).days[0][2], 125);
  }
});

test('a third "real people" takes nobody from a row that it is not about', () => {
  // Ten visits came to the page. They can be of the busy day or of the campaign, and not ten of each.
  const [busy, page] = [`busy:${day(20)}`, `page:/soup:${day(20)}`];
  const sites = [{ [busy]: { b: 50 }, [page]: { b: 50 }, 'campaign:b': { b: 40 } }, { [busy]: { b: 50 }, [page]: { b: 50 }, 'campaign:b': { b: 80 } }, { [busy]: { b: 30 }, [page]: { b: 50 } }].map((rows) => reportOf(rows));
  const words = [[busy, 1], ['campaign:b', 2], [busy, 3]].map(([id, at], index) => early(sites[index], id, 'people', at));
  const now = reportOf({ [busy]: { b: 20 }, [page]: { b: 60 } });
  assert.deepEqual([1, 2, 3].map((count) => countedAs(decide(now, ...words.slice(0, count)).row(page), 'people').get(day(20))), [10, 10, 10]);
});

test('a row tells the visits that the person called people from those that only count like them', () => {
  const [known, program, other] = ['device:k:unread', 'device:k:short-version', 'device:k:old-version'];
  const then = reportOf({ [known]: { k: 100 }, [program]: { k: 60 } });
  const people = said(then, known, 'people');
  const told = (row) => [row.earlierAnswers?.map(({ visits, unseen }) => [visits, unseen]), row.follows];
  // Also on later days nobody can tell the two apart, so all count as people.
  const later = decide(reportOf({ [MANY]: { k: [160, 150, 170], l: [30, 30, 30] } }, [20, 21, 22]), people);
  assert.deepEqual([later.days.map(([, , count]) => count), told(later.row(MANY))], [[160, 150, 170], [[[480, 380]], undefined]]);
  const since = decide(reportOf({ [MANY]: { k: [150, 170], l: [30, 30] } }, [21, 22]), people);
  assert.deepEqual([since.days.map(([, , count]) => count), told(since.row(MANY))], [[150, 170], [[[320, 320]], undefined]]);
  // An answer about another row can decide all of this one.
  const whole = decide(reportOf({ [MANY]: { k: [150, 170] } }, [21, 22]), people);
  assert.deepEqual([whole.row(MANY).verdict, told(whole.row(MANY)), told(decide(then, people).row(known))], ['people', [undefined, true], [undefined, undefined]]);
  // Sixty of the hundred can be in the other row, so at least forty are in this one.
  const apart = decide(reportOf({ [MANY]: { k: 100, l: 30 }, [other]: { k: 60, l: 30 } }), people);
  assert.deepEqual([MANY, other].map((id) => told(apart.row(id))[0]), [[[100, 60]], [[60, 60]]]);
});

/** [bots, unclear, people] of each day after "real people" about one of two busy times,
 * and then after "a bot" about the other one too. The first answer's busy time has gone on
 * for a day since then. */
function twoTimes(name, kinds, isLater) {
  const [first, second] = [10, 15].map((date) => `${name}:${day(date)}`);
  const at = (more) => (isLater ? [[100, 0, 0], [0, 80, more]] : [[80, more, 0], [0, 0, 100]]);
  const site = (more, days) => reportOf({ [first]: { [kinds[0]]: at(more)[0] }, [second]: { [kinds[1]]: at(more)[1] } }, days);
  const days = isLater ? [10, 15, 16] : [10, 11, 15];
  const [people, now] = [said(site(0, days), isLater ? second : first, 'people', 1), site(90, days)];
  return [[people], [people, said(now, isLater ? first : second, 'bot', 2)]].map((words) => decide(now, ...words).days);
}
const STAY = [[0, 0, 80], [0, 0, 90]];
const LATER = [[[0, 100, 0], ...STAY], [[100, 0, 0], ...STAY]];
const EARLIER = [[...STAY, [0, 100, 0]], [...STAY, [100, 0, 0]]];

test('an answer about one busy day takes nothing from a busy time on other days', () => {
  for (const kinds of ['ab', 'aa']) assert.deepEqual([true, false].map((isLater) => twoTimes('busy', kinds, isLater)), [LATER, EARLIER]);
});

test('an answer about one busy time of a page or a source takes nothing from another one of the same', () => {
  for (const [name, kind] of [['page:/soup', '/soup'], ['source:a', 'a']]) assert.deepEqual([true, false].map((isLater) => twoTimes(name, [kind, kind], isLater)), [LATER, EARLIER]);
});

test('two busy times with different answers that become one keep their own days, and a day between them has no answer', () => {
  const busy = (first, kinds, days) => reportOf({ [`busy:${day(first)}`]: kinds }, days);
  const [early, late] = [10, 15].map((date) => (verdict, at) => said(busy(date, { a: 100 }, [date]), `busy:${day(date)}`, verdict, at));
  const joined = busy(10, { a: [100, 100, 100, 100] }, [10, 12, 15, 16]);
  // "Real people" goes on away from the other answer, and not past it.
  assert.deepEqual(decide(joined, late('people', 1), early('bot', 2)).days, [[100, 0, 0], [0, 100, 0], [0, 0, 100], [0, 0, 100]]);
  assert.deepEqual(decide(joined, early('people', 1), late('bot', 2)).days, [[0, 0, 100], [0, 100, 0], [100, 0, 0], [0, 100, 0]]);
});

/** The same answer as one of several about a row. */
const early = (found, id, verdict, at) => ({ ...said(found, id, verdict, at), id: `@${at}:${id}` });
/** What the days count after the first answer, after two, and so on. */
const oneByOne = (found, ...words) => words.map((_, index) => decide(found, ...words.slice(0, index + 1)).days);
/** The row of a bot whose visits have no name, so some can be confirmed readers who are in no other row. */
const nameless = (visits) => ({ 'device:z': { '': visits, verdict: 'bot' } });

test('a newer "real people" that cannot be read stops an older "a bot" in its row, and a newer "a bot" that cannot be read makes nobody a bot', () => {
  const row = reportOf({ 'campaign:a': { a: 100 } });
  const [bot, people] = ['bot', 'people'].map((verdict) => (at) => early(row, 'campaign:a', verdict, at));
  const damaged = (answer) => ({ ...answer, mark: null });
  assert.deepEqual(oneByOne(row, bot(1), damaged(people(2))), [[[100, 0, 0]], [[0, 0, 100]]]);
  // Nobody knows what the person saw then. So the visits are neither.
  assert.deepEqual(oneByOne(row, people(1), damaged(bot(2))), [[[0, 0, 100]], [[0, 100, 0]]]);
});

test('an older "real people" about later days does not end a newer one, and an older "a bot" does', () => {
  // The second answer comes from a page that was still open from the day before.
  const row = (engaged, days) => reportOf({ [MANY]: { k: days.map(() => 100), engaged: { k: engaged } } }, days);
  const now = row([0, 0, 0], [20, 21, 22]);
  const newer = early(row([0], [20]), MANY, 'people', 2);
  const older = (verdict) => early(row([100], [21]), MANY, verdict, 1);
  assert.deepEqual([[newer], [newer, older('people')], [newer, older('bot')]].map((words) => decide(now, ...words).days.map(([bots, , people]) => [bots, people])),
    [[[0, 100], [0, 100], [0, 100]], [[0, 100], [0, 100], [0, 100]], [[0, 100], [100, 0], [0, 0]]]);
});

test('"real people" said again after "a bot" about another row keeps its people from being a bot there', () => {
  const old = 'device:k:old-version';
  const phones = reportOf({ [MANY]: { l: 30, few: 3, verdict: 'bot' } });
  const readers = (at) => early(reportOf({ [old]: { k: 100 } }), old, 'people', at);
  // Three visits of a kind that no row lists can be theirs.
  assert.deepEqual(oneByOne(phones, readers(1), early(phones, MANY, 'bot', 2), readers(3)), [[[30, 3, 0]], [[33, 0, 0]], [[30, 3, 0]]]);
});

test('people of small sources who came after the first "real people" are not taken for its missing readers', () => {
  // Ninety of 150 readers are missing. Twenty small visits that came since then are none of them.
  const small = reportOf({ [SMALL]: { a: 60, few: 20 }, ...nameless(250) });
  assert.deepEqual(oneByOne(small, early(reportOf({ [SMALL]: { a: 150 } }), SMALL, 'people', 1), said(small, SMALL, 'people', 2)), [[[160, 110, 60]], [[160, 90, 80]]]);
});

test('however often the person calls one busy day a bot, no other row gets a bot', () => {
  // Some visits of the source moved to another row. Each answer counts for what it saw here.
  const busy = `busy:${day(20)}`;
  const grows = [{ [busy]: { a: 60, b: 20 } }, { [busy]: { a: 20, b: 80 }, 'campaign:a': { a: 20 } }, { [busy]: { a: 40, b: 120 }, 'campaign:a': { a: 80 } }].map((rows) => reportOf(rows));
  const three = grows.map((found, index) => early(found, busy, 'bot', index + 1));
  assert.deepEqual([1, 2, 3].map((count) => decide(grows[2], ...three.slice(0, count)).days[0][0]), [60, 100, 160]);
  assert.equal(decide(grows[2], ...three).row('campaign:a').verdict, 'unclear');
});

test('"a bot" without the number of each source sets no missing reader free in another row', () => {
  // A report over 400 days, so the saved answer has no room for the numbers of any source.
  const days = range(1, 400);
  const each = (kinds) => Object.fromEntries(Object.entries(kinds).map(([name, visits]) => [name, days.map(() => visits)]));
  const then = reportOf({ 'campaign:x': each({ x: 100 }), [SMALL]: each({ x: 20 }) }, days);
  const long = reportOf({ [SMALL]: each({ l: 160, x: 30, y: 10 }), 'device:z': { ...each({ '': 250 }), verdict: 'bot' } }, days);
  const [readers, bot] = [said(then, 'campaign:x', 'people', 1), said(long, SMALL, 'bot', 2)];
  assert.ok(bot.mark.kinds.every(({ shown }) => shown === undefined));
  assert.deepEqual([[readers], [readers, bot]].map((words) => decide(long, ...words).row('device:z').days.at(-1).unclear), [90, 90]);
});

test('visits that move on twice count the same after each answer that says the same about them', () => {
  // Fifty of a hundred visits move on twice, and each time the person says the same about them.
  const [first, second, third] = [SMALL, 'campaign:k', `source:k:${day(20)}`];
  const moving = (verdict, now) => oneByOne(now, said(reportOf({ [first]: { k: 100 } }), first, verdict, 1), said(reportOf({ [first]: { k: 50 }, [second]: { k: 50 } }), second, verdict, 2), said(now, third, verdict, 3));
  assert.deepEqual(moving('people', reportOf({ [third]: { k: 50 }, ...nameless(100) })), [[[50, 50, 50]], [[50, 50, 50]], [[50, 50, 50]]]);
  // "A bot" stays in its own row, so the third row has one after the answer about it.
  assert.deepEqual(moving('bot', reportOf({ [first]: { k: 50 }, [third]: { k: 50 } })), [[[50, 50, 0]], [[50, 50, 0]], [[100, 0, 0]]]);
});

test('confirmed people stay in every row that a newer "a bot" is not about', () => {
  const [busy, page] = ['busy', '/soup'].map((name) => (name === 'busy' ? `busy:${day(20)}` : `page:${name}:${day(20)}`));
  const readers = said(reportOf({ [busy]: { a: 20 } }), busy, 'people', 1);
  const spam = said(reportOf({ 'campaign:a': { a: 30 } }), 'campaign:a', 'bot', 2);
  assert.deepEqual([70, 40, 20].map((a) => decide(reportOf({ [SMALL]: { a } }), readers, spam).days[0]), [[0, 50, 20], [0, 20, 20], [0, 0, 20]]);

  // Also when the person called the same device real people first and a bot last: that answer is about its own row.
  const old = 'device:k:old-version';
  const [people, bot] = ['people', 'bot'].map((verdict, index) => early(reportOf({ [old]: { k: 100 } }), old, verdict, index + 1));
  for (const verdict of ['unclear', 'bot']) assert.deepEqual(oneByOne(reportOf({ [MANY]: { k: [100, 100], verdict } }, [20, 21]), people, bot), [[[0, 0, 100], [0, 0, 100]], [[0, 0, 100], [0, 0, 100]]], verdict);
  const crowds = ['people', 'bot'].map((verdict, index) => early(reportOf({ [busy]: { a: 100 } }), busy, verdict, index + 1));
  assert.deepEqual(oneByOne(reportOf({ [SMALL]: { a: 250 } }), ...crowds), [[[0, 150, 100]], [[0, 150, 100]]]);

  // Ten readers of the busy day can be among those of the page, or others. So they are no bot either.
  const some = said(reportOf({ [busy]: { a: 10 }, [page]: { a: 40, b: 10 }, [SMALL]: { a: 30, b: 30 } }), page, 'people', 2);
  assert.deepEqual(decide(reportOf({ [busy]: { a: 10 }, [SMALL]: { a: 70, b: 40, verdict: 'bot' } }), readers, some).days, [[50, 10, 60]]);

  // A second answer that says the same elsewhere leaves the rest of the first one's row as it was.
  const phones = said(reportOf({ [MANY]: { k: 80, verdict: 'bot' } }), MANY, 'people', 1);
  const again = said(reportOf({ [old]: { k: 80 } }), old, 'people', 2);
  assert.deepEqual(oneByOne(reportOf({ [MANY]: { k: 80, l: 70, verdict: 'bot' } }), phones, again), [[[0, 70, 80]], [[0, 70, 80]]]);
  // People of a busy time go on in it, also when its source was a bot's on the day before.
  const [crowd, link] = [said(reportOf({ [busy]: { b: 60 } }), busy, 'people', 1), said(reportOf({ 'campaign:a': { a: 30 } }), 'campaign:a', 'bot', 2)];
  assert.deepEqual(oneByOne(reportOf({ [busy]: { a: [0, 40], b: [60, 40] } }, [20, 21]), crowd, link), [[[0, 0, 60], [0, 0, 80]], [[0, 0, 60], [0, 0, 80]]]);
});

test('the checks over made-up sites see the confirmed people in a busy time that is unclear', () => {
  const found = reportOf({ [`busy:${day(20)}`]: { a: 100, b: 100 } });
  const word = said(reportOf({ 'campaign:a': { a: 100 } }), 'campaign:a', 'people');
  assert.deepEqual([[], [word]].map((words) => ['bot', 'people'].map((as) => countedAs(applyBotCorrections(found, words).crowds[0], as).get(day(20)))), [[0, 0], [0, 100]]);
});

/** Four mornings of the same two days. Each time some blocks of ten visits are in another
 * row, or in none, and some new ones have come. A report shows how many visits of a kind a
 * row has, and not which. So a row that got some later loses all of them or none, and one
 * that lost some gets no others: no report would show that. */
function movingSite(seed) {
  const { between, pick, chance } = numbers(seed);
  const [kinds, rows] = seed % 2 === 0 ? [['k', 'l'], ['device:k:old-version', 'device:k:short-version', MANY, 'device:chrome:412x915:many-systems']]
    : [['a', 'b'], [SMALL, 'campaign:a', 'campaign:b', `busy:${day(20)}`, `page:/soup:${day(20)}`]];
  const places = kinds.flatMap((kind) => [0, 1].map((index) => ({ kind, index, got: new Set(), lost: new Set(['none']),
    at: new Map([...rows.filter((id) => !id.startsWith('campaign:') || id === `campaign:${kind}`), 'none'].map((id) => [id, id === 'none' ? [] : range(1, between(0, 5)).map(() => ({}))])) })));
  const unnamed = 10 * between(5, 25);
  return range(0, 3).map((step) => {
    const [made, blocks] = [{ 'device:z': { '': [unnamed + 30 * step, unnamed], verdict: 'bot' } }, new Map()];
    for (const { kind, index, at, got, lost } of places) {
      for (const [from, there] of step > 0 ? at : []) {
        const to = chance(0.15) ? 'none' : pick([...at.keys()]);
        if (from === 'none' || there.length === 0 || to === from || (lost.has(to) && to !== 'none') || chance(0.4)) continue;
        at.get(to).push(...there.splice(0, got.has(from) ? there.length : between(1, there.length)));
        lost.add(from);
        got.add(to);
      }
      const where = pick([...at.keys()]);
      if (step > 0 && !lost.has(where) && chance(0.3)) { at.get(where).push(...range(1, between(1, 3)).map(() => ({}))); got.add(where); }
      for (const [id, there] of at) for (const block of id === 'none' ? [] : there) {
        made[id] ??= { verdict: chance(0.25) ? 'bot' : 'unclear' };
        made[id][kind] ??= [0, 0];
        made[id][kind][index] += 10;
        blocks.set(block, { id, index });
      }
    }
    return { found: reportOf(made, [20, 21]), blocks };
  });
}

test('on sites whose visits move from row to row, up to three answers add no bot and take nobody away in a row that they are not about, and no confirmed reader is surely a bot', () => {
  const itemsOf = ({ groups, crowds }) => [...groups, ...crowds];
  const verdicts = ['bot', 'people'];
  const tried = { second: 0, third: 0, people: 0, confirmed: 0, bots: 0 };
  for (const seed of range(1, 12)) {
    const mornings = movingSite(seed).map(({ found, blocks }) => {
      const at = new Map(itemsOf(found).map(({ id }) => [id, new Map()]));
      for (const [block, { id, index }] of blocks) at.get(id).set(day(20 + index), [...at.get(id).get(day(20 + index)) ?? [], block]);
      const unclear = (row) => ({ ...row, verdict: 'unclear', certainty: null });
      // The same report where Notice itself calls nothing a bot, and where it calls every group one.
      return { found, at, open: { ...found, groups: found.groups.map(unclear), crowds: found.crowds.map(unclear) }, strict: { ...found, groups: found.groups.map((row) => ({ ...row, verdict: 'bot', certainty: 'high' })) } };
    });
    const answers = mornings.slice(0, 3).map(({ found }, step) => itemsOf(found).flatMap(({ id }) => verdicts.map((verdict) => ({ step, id, verdict, word: early(found, id, verdict, step) }))));
    const count = (found, list) => new Map(itemsOf(applyBotCorrections(found, list.map(({ word }) => word))).map((row) => [row.id, verdicts.map((as) => countedAs(row, as))]));
    const tryEach = (step, earlier, newest, as = 'found') => {
      const { [as]: found, at, open } = mornings[step];
      const before = count(found, earlier);
      for (const last of newest) {
        const list = [...earlier, last];
        const told = (id, date) => `site ${seed}: ${list.map((one) => `"${one.verdict}" about ${one.id}`).join(', then ')}: on morning ${step}, ${id} has on ${date}`;
        // What the person last said about each block of visits.
        const said = new Map(list.flatMap(({ step: then, id, verdict }) => [...mornings[then].at.get(id).values()].flat().map((block) => [block, verdict])));
        for (const [id, [bots, people]] of count(found, list)) for (const [date, called] of bots) {
          const [calledBefore, peopleBefore] = before.get(id).map((days) => days.get(date));
          assert.ok(id === last.id || (called <= calledBefore && people.get(date) >= peopleBefore), `${told(id, date)} ${called} bots and ${people.get(date)} people, and had ${calledBefore} and ${peopleBefore}`);
          if (id !== last.id && peopleBefore > 0) tried.people += 1;
          const there = at.get(id).get(date) ?? [];
          const others = there.filter((block) => said.get(block) !== 'people').length;
          assert.ok(there.length === 0 || called <= 10 * others, `${told(id, date)} ${called} bots, and ${10 * others} visits that are not confirmed`);
          if (others < there.length) tried.confirmed += 1;
        }
        tried[earlier.length > 1 ? 'third' : 'second'] += 1;
        // "A bot" counts where it was said, and for no more than the person saw.
        for (const [id, [bots]] of count(open, list)) for (const [date, called] of bots) {
          const shown = list.filter((one) => one.id === id && one.verdict === 'bot').map((one) => sum(itemsOf(mornings[one.step].found).find((row) => row.id === id).days.filter((entry) => entry.date === date).map(({ visits, extra }) => visits ?? extra)));
          assert.ok(called <= Math.max(0, ...shown), `${told(id, date)} ${called} bots, and the person saw ${shown}`);
          if (called > 0) tried.bots += 1;
        }
      }
    };
    for (const one of answers[0]) {
      tryEach(1, [one], answers[1]);
      // Two rows of one morning can be one row later.
      const beside = answers[0].filter(({ id }) => id !== one.id).map((two) => ({ ...two, word: { ...two.word, at: answers[1][0].word.at } }));
      for (const step of [1, 2, 3]) tryEach(step, [one], beside, 'strict');
      for (const two of answers[1]) for (const step of [2, 3]) tryEach(step, [one, two], answers[2]);
    }
  }
  for (const [what, times] of Object.entries(tried)) assert.ok(times > 0, `no ${what} was tried`);
});
