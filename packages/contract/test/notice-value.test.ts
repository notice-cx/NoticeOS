import { describe, expect, it } from 'vitest';
import { checkResult, summarizeNoticeValue, withoutResult, type ValueAttempt, type ValueCharge, type ValueCheck } from '../src/notice-value.js';

const PRODUCT = 'example.com';
const november = { since: '2026-11-01T00:00:00.000Z', until: '2026-12-01T00:00:00.000Z' };
const december = { since: '2026-12-01T00:00:00.000Z', until: '2027-01-01T00:00:00.000Z' };

const billed = (id: string, micros: number, more: Partial<ValueCharge> = {}): ValueCharge =>
  ({ id, product: PRODUCT, source: 'search', state: 'billed', micros, currency: 'USD', ...more });
const missing = (id: string, more: Partial<ValueCharge> = {}): ValueCharge =>
  ({ id, product: PRODUCT, source: 'model', state: 'unavailable', micros: null, currency: null, ...more });
const attempt = (id: string, day: number, state: ValueAttempt['state'], more: Partial<ValueAttempt> = {}): ValueAttempt =>
  ({ id, work: 'report', kind: 'run', product: PRODUCT, at: `2026-11-${String(day).padStart(2, '0')}T09:00:00.000Z`, state, ...more });
const check = (id: string, closedAt: string | null, result: ValueCheck['result'], more: Partial<ValueCheck> = {}): ValueCheck =>
  ({ id, change: 'site-1', product: PRODUCT, measure: 'visits', openedAt: '2026-10-20T00:00:00.000Z', closedAt, result, ...more });

type Records = Partial<Omit<Parameters<typeof summarizeNoticeValue>[0], 'since' | 'until'>>;
const summary = (records: Records, period = november) =>
  summarizeNoticeValue({ products: [PRODUCT], charges: [], attempts: [], checks: [], releases: [], ...records, ...period });

describe('attempts and what they cost', () => {
  const attempts = [attempt('first', 3, 'failed'), attempt('second', 4, 'failed'), attempt('third', 5, 'done')];
  const charges = [billed('a', 2_000_000, { attempt: 'first' }), billed('b', 300_000, { attempt: 'second' }), billed('c', 40_000, { attempt: 'third' })];

  it('counts a failed try, its retry and the recovery once each, however often they are read', () => {
    const once = summary({ attempts, charges });
    expect(once.total.runs).toMatchObject({ done: 1, failed: 2, recovered: 1,
      failedCost: { amounts: [{ currency: 'USD', billed: 2_300_000, pending: null }], unavailable: 0 } });
    expect(once.total.cost).toEqual({ amounts: [{ currency: 'USD', billed: 2_340_000, pending: null }], unavailable: 0 });
    expect(once.attempts.map(({ id, retry, recovered, cost }) => [id, retry, recovered, cost.amounts[0]!.billed]))
      .toEqual([['first', false, false, 2_000_000], ['second', true, false, 300_000], ['third', true, true, 40_000]]);
    expect(summary({ attempts: [...attempts, ...attempts].reverse(), charges: [...charges, ...charges] })).toEqual(once);
  });

  it('calls a try a recovery when the failure was in an earlier month, and counts only this month', () => {
    const later = summary({ attempts: [attempts[0]!, attempt('late', 1, 'done', { at: '2026-12-02T09:00:00.000Z' })] }, december);
    expect(later.total.runs).toMatchObject({ done: 1, failed: 0, recovered: 1 });
    expect(later.attempts.map(({ id }) => id)).toEqual(['late']);
  });

  it('claims no recovery for a new try after one that already worked, or after one nobody can confirm', () => {
    expect(summary({ attempts: [...attempts, attempt('again', 6, 'done')] }).total.runs.recovered).toBe(1);
    expect(summary({ attempts: [attempt('lost', 3, 'unconfirmed'), attempt('next', 4, 'done')] }).total.runs)
      .toMatchObject({ done: 1, unconfirmed: 1, failed: 0, recovered: 0 });
  });
});

describe('charges', () => {
  it('keeps a missing bill unknown, and a measured zero a zero', () => {
    const { total } = summary({ charges: [billed('zero', 0), missing('run')] });
    expect(total.cost).toEqual({ amounts: [{ currency: 'USD', billed: 0, pending: null }], unavailable: 1 });
    expect(summary({ charges: [missing('run')] }).total.cost).toEqual({ amounts: [], unavailable: 1 });
  });

  it('lets a bill settle its own estimate, in either order', () => {
    const estimate = billed('invoice', 5_000_000, { state: 'pending' });
    for (const charges of [[estimate, billed('invoice', 4_800_000)], [billed('invoice', 4_800_000), estimate]]) {
      expect(summary({ charges }).total.cost.amounts).toEqual([{ currency: 'USD', billed: 4_800_000, pending: null }]);
    }
  });

  it('does not choose between two records of one charge that disagree', () => {
    expect(summary({ charges: [billed('x', 1_000_000), billed('x', 2_000_000), billed('y', 500_000)] }).total.cost)
      .toEqual({ amounts: [{ currency: 'USD', billed: 500_000, pending: null }], unavailable: 1 });
  });

  it('counts a call that is on an invoice through the invoice alone', () => {
    const calls = [billed('call-1', 100, { includedIn: 'invoice' }), missing('call-2', { includedIn: 'invoice' })];
    expect(summary({ charges: [...calls, billed('invoice', 900)] }).total.cost)
      .toEqual({ amounts: [{ currency: 'USD', billed: 900, pending: null }], unavailable: 0 });
    expect(summary({ charges: calls }).total.cost).toEqual({ amounts: [{ currency: 'USD', billed: 100, pending: null }], unavailable: 1 });
  });

  it('leaves a cost nobody assigned out of every product, and never adds two currencies', () => {
    const value = summary({ products: [PRODUCT, 'other.example.com'],
      charges: [billed('own', 1), billed('shared', 20, { product: null }), billed('euro', 300, { product: null, currency: 'EUR' })] });
    expect(value.products.map(({ product, cost }) => [product, cost.amounts])).toEqual([
      [PRODUCT, [{ currency: 'USD', billed: 1, pending: null }]], ['other.example.com', []]]);
    expect(value.unassigned.cost.amounts).toEqual([{ currency: 'EUR', billed: 300, pending: null }, { currency: 'USD', billed: 20, pending: null }]);
    expect(value.total.cost.amounts).toEqual([{ currency: 'EUR', billed: 300, pending: null }, { currency: 'USD', billed: 21, pending: null }]);
  });
});

describe('results', () => {
  it('shows the spending of a month without a result', () => {
    const { total } = summary({ charges: [billed('a', 7)], checks: [check('open', null, null)], releases: [{ product: PRODUCT, change: 'site-2' }] });
    expect(withoutResult(total)).toBe(true);
    expect(total).toMatchObject({ cost: { amounts: [{ billed: 7 }] }, measuring: 1, unchecked: 1 });
  });

  it.each([
    ['ship_confirmed', null, 12, 'improved'],
    ['kill_confirmed', null, -12, 'worse'],
    ['unmeasurable', null, null, 'unmeasured'],
    ['inconclusive', { ship: { direction: 'up', min_delta_pct: 10 }, kill: { direction: 'down', min_delta_pct: 10 } }, 3, 'missed'],
    ['inconclusive', { ship: { direction: 'down', min_delta_pct: 10 } }, 40, 'missed'],
    ['inconclusive', { ship: { direction: 'up', min_delta_pct: 10 }, kill: { direction: 'up', min_delta_pct: 5 } }, 30, 'unclear'],
    ['inconclusive', { ship: { direction: 'up', min_delta_pct: 10 } }, null, 'unclear'],
    ['inconclusive', null, 80, 'unclear'],
  ] as const)('reads a check closed as %s with limits %j at %s%% as %s', (outcome, thresholds, changePct, result) => {
    expect(checkResult({ outcome, thresholds, changePct })).toBe(result);
  });

  it('counts a change once: the newest reading of each measure, a decline before an improvement', () => {
    const early = check('one', '2026-11-05T00:00:00.000Z', 'improved');
    const value = (...checks: ValueCheck[]) => summary({ checks }).changes.map(({ result }) => result);
    expect(value(early, early)).toEqual(['improved']);
    expect(value(check('two', '2026-11-20T00:00:00.000Z', 'missed'), early)).toEqual(['missed']);
    expect(value(early, check('sales', '2026-11-06T00:00:00.000Z', 'worse', { measure: 'sales' }))).toEqual(['worse']);
    expect(value(early, check('sales', '2026-11-06T00:00:00.000Z', 'unclear', { measure: 'sales' }))).toEqual(['improved']);
  });

  it('does not credit an improvement again when a later month confirms it, and records a reversal', () => {
    const first = check('one', '2026-11-05T00:00:00.000Z', 'improved');
    const again = summary({ checks: [first, check('two', '2026-12-05T00:00:00.000Z', 'improved')] }, december);
    expect(again.changes).toMatchObject([{ result: 'improved', countedBefore: true, checks: ['two'] }]);
    expect(withoutResult(again.total)).toBe(true);
    const reversed = summary({ checks: [first, check('two', '2026-12-05T00:00:00.000Z', 'worse')] }, december);
    expect(reversed.total.results).toMatchObject({ improved: 0, worse: 1 });
  });

  it('keeps a check that closed later open in the month before, and never reads its result early', () => {
    const later = check('one', '2026-12-05T00:00:00.000Z', 'improved');
    expect(summary({ checks: [later] })).toMatchObject({ changes: [], total: { measuring: 1 } });
    expect(summary({ checks: [later] }, december)).toMatchObject({ changes: [{ result: 'improved', countedBefore: false }], total: { measuring: 0 } });
  });

  it('names a released change that nothing measures, and stops once it has a check', () => {
    const releases = [{ product: PRODUCT, change: 'site-1' }, { product: PRODUCT, change: 'site-9' }, { product: PRODUCT, change: 'site-9' }];
    expect(summary({ releases }).total.unchecked).toBe(2);
    expect(summary({ releases, checks: [check('one', null, null)] }).total.unchecked).toBe(1);
  });
});
