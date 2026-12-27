import { expect, it } from 'vitest';
import {
  portfolioChoiceScope, selectPortfolioWork, type PortfolioInput, type PortfolioProduct, type PortfolioSuggestion, type PortfolioTask,
} from '../src/portfolio-selection.js';
import { selectNextWork, type ProductWork, type WorkSignal } from '../src/work-selection.js';

const nowMs = Date.parse('2026-07-05T12:00:00Z');
const goal = 'Increase downloads';

const experiment: WorkSignal = {
  productId: '', kind: 'finding', key: 'downloads', title: 'Test a shorter download page',
  evidence: '9 downloads', quality: 'current', concern: 'improvement', supports: goal,
};
const failing: WorkSignal = {
  ...experiment, kind: 'alert', key: '7', title: 'Checkout stopped working', evidence: '0 orders since 9:00',
  concern: 'harm', supports: null,
};

function suggest(signal: WorkSignal, productId: string, facts: Partial<ProductWork> = {}, extra: Partial<PortfolioSuggestion> = {}): PortfolioSuggestion {
  const work = selectNextWork({ productId, goal, signals: [{ ...signal, productId }], stopped: [], measuring: [], tasks: [], ...facts });
  if (!work) throw new Error('The signal selects no work.');
  return { work, concern: signal.concern, window: { start: '2026-06-07', end: '2026-07-04' }, closedAt: null, usdPerMonth: null, ...extra };
}

function product(productId: string, facts: Partial<PortfolioProduct> = {}): PortfolioProduct {
  return {
    productId, name: productId, read: true, monitorOnly: false, goal, suggestions: [], tasks: [], underway: [], setAside: [],
    measuring: null, parkedUntil: null, revenueUsd: null, ...facts,
  };
}

function task(taskId: string, facts: Partial<PortfolioTask> = {}): PortfolioTask {
  return { taskId, title: `Task ${taskId}`, kind: 'improvement', priority: 2, createdAt: '2026-07-01T00:00:00Z', card: null, ...facts };
}

const card = (valuePerMonth: number, facts = {}) => ({
  valuePerMonth, likelihood: 0.5, reviewMinutes: 10, daysToSignal: 14, measurability: 'cohort' as const, ...facts,
});

const choose = (products: PortfolioProduct[], facts: Partial<PortfolioInput> = {}) =>
  selectPortfolioWork({ products, operatorRateUsdPerMin: 2, nowMs, ...facts });
const waits = (result: ReturnType<typeof choose>, productId: string) => result.waiting.find(row => row.productId === productId);

it('lets a failing journey displace every experiment and says so on each product that waits', () => {
  const products = [
    product('alpha', { suggestions: [suggest(experiment, 'alpha')], tasks: [task('a-1', { card: card(50_000) })] }),
    product('beta', { suggestions: [suggest(failing, 'beta'), suggest(experiment, 'beta')] }),
  ];
  const result = choose(products, { plan: [{ productId: 'alpha', choice: 'focus', until: null }] });
  expect(result.next).toMatchObject({
    productId: 'beta', urgency: 'incident', title: failing.title, evidence: failing.evidence, mayPublish: false,
    why: 'Customer problems come before improvements.',
  });
  expect(waits(result, 'alpha')).toMatchObject({ state: 'queued', why: 'A customer problem on beta comes first.',
    reconsider: { on: null, when: 'after the work on beta, or sooner if the evidence changes' } });
  // The experiment on the same product is visible too, not lost behind the problem.
  expect(waits(result, 'beta')).toMatchObject({ title: experiment.title, why: 'A customer problem on beta comes first.' });

  products[1] = product('beta', { suggestions: [suggest(experiment, 'beta')] });
  expect(choose(products).next).toMatchObject({ productId: 'alpha', taskId: 'a-1', urgency: 'improvement' });
});

it('does not let growth work crowd out repairs, urgent upkeep or upkeep that has waited too long', () => {
  const growth = product('growth', { tasks: [task('g-1', { priority: 1, card: card(90_000) })] });
  const pick = (facts: Partial<PortfolioTask>) => choose([growth, product('site', { tasks: [task('s-1', facts)] })],
    { plan: [{ productId: 'growth', choice: 'focus', until: null }] }).next;
  expect(pick({ kind: 'repair', priority: 0 })).toMatchObject({ productId: 'site', urgency: 'incident' });
  expect(pick({ kind: 'repair' })).toMatchObject({ productId: 'site', urgency: 'upkeep', why: 'Necessary upkeep comes before improvements.' });
  expect(pick({ kind: 'upkeep', priority: 1 })).toMatchObject({ productId: 'site', urgency: 'upkeep' });
  expect(pick({ kind: 'upkeep', priority: 3 })).toMatchObject({ productId: 'growth' });
  expect(pick({ kind: 'upkeep', priority: 3, createdAt: '2026-06-01T00:00:00Z' })).toMatchObject({ productId: 'site', urgency: 'upkeep' });
});

it('orders improvements by the policy score, not by value alone', () => {
  const result = choose([
    product('large', { tasks: [task('l-1', { card: card(1_000, { reviewMinutes: 200, daysToSignal: 140 }) })] }),
    product('quick', { tasks: [task('q-1', { card: card(400) })] }),
  ]);
  expect(result).toMatchObject({ policy: 'v1.0', next: { productId: 'quick', usdPerMonth: 200 } });
  expect(result.next?.why).toContain('The work on quick has a higher estimated return.');
  expect(waits(result, 'large')?.why).toBe('The work on quick has a higher estimated return.');
});

it('states missing evidence, lowers confidence for it and never reads a missing value as zero', () => {
  const unknown = product('unknown', { goal: null, tasks: [task('u-1')] });
  const worthless = product('worthless', { tasks: [task('w-1', { priority: 1, card: card(0) })] });
  const result = choose([worthless, unknown]);
  expect(result.next).toMatchObject({ productId: 'unknown', usdPerMonth: null, confidence: 'low',
    gaps: ['This product has no saved goal.', 'Nobody has estimated its value.'] });
  expect(waits(result, 'worthless')).toMatchObject({ state: 'held', why: 'Its own estimate shows no gain.' });

  const checked = choose([product('checked', { tasks: null, suggestions: [suggest(experiment, 'checked', { tasks: null }, { usdPerMonth: 40 })] })]);
  expect(checked.next).toMatchObject({ usdPerMonth: 40, confidence: 'low',
    gaps: ['The task list is missing or out of date.', 'The evidence still needs checking.'] });
  expect(choose([product('sure', { suggestions: [suggest(experiment, 'sure', {}, { usdPerMonth: 40 })] })]).next)
    .toMatchObject({ confidence: 'high', gaps: [] });

  const estimated = choose([unknown, product('valued', { tasks: [task('v-1', { priority: 4, card: card(5) })] })]);
  expect(estimated.next?.productId).toBe('valued');
  expect(waits(estimated, 'unknown')?.why).toBe('Nobody has estimated what this is worth on unknown, so it can’t be compared in dollars yet.');
});

it('ranks problems by the revenue at risk and says when that is unknown', () => {
  const broken = (id: string, revenueUsd: number | null) => product(id, { revenueUsd, suggestions: [suggest(failing, id)] });
  const result = choose([broken('a-silent', null), broken('b-small', 20), broken('c-large', 900), broken('d-none', 0)]);
  expect([result.next!.productId, ...result.waiting.map(row => row.productId)]).toEqual(['c-large', 'b-small', 'a-silent', 'd-none']);
  expect(waits(result, 'a-silent')?.why).toBe('c-large has revenue at risk. Nobody has reported revenue for a-silent.');
});

it('keeps a rejected or repeated idea out until there is new evidence', () => {
  const setAside = [{ taskId: 'x-9', title: 'Add a newsletter popup', at: '2026-07-02T09:00:00Z' }];
  const again = (facts: Partial<PortfolioTask>) => choose([product('site', { setAside, tasks: [task('x-10', { title: 'Add a  newsletter Popup', ...facts })] })]);
  expect(again({})).toMatchObject({ next: null, waiting: [{ state: 'held', why: 'This idea was set aside before.',
    reconsider: { on: null, when: 'when new evidence supports it' } }] });
  expect(again({ card: card(300, { at: '2026-06-30T00:00:00Z' }) }).next).toBeNull();
  expect(again({ card: card(300, { at: '2026-07-04T00:00:00Z' }) }).next).toMatchObject({ taskId: 'x-10' });

  const closed = { tasks: [{ kind: 'finding' as const, key: 'downloads', taskId: 'x-8', status: 'closed' as const }] };
  const at = '2026-06-20T09:00:00Z';
  const finding = (start: string, end: string, rejected: boolean) => choose([product('site', {
    setAside: rejected ? [{ taskId: 'x-8', title: 'Old', at }] : [],
    suggestions: [suggest(experiment, 'site', closed, { closedAt: at, window: { start, end } })],
  })]).next;
  // After a finished task, a later report is enough. After a rejection, every day has to be new.
  expect(finding('2026-05-24', '2026-06-20', false)).toBeNull();
  expect(finding('2026-06-07', '2026-07-04', false)).toMatchObject({ taskId: 'x-8',
    gaps: ['The evidence still needs checking.', 'Nobody has estimated its value.'] });
  expect(finding('2026-06-07', '2026-07-04', true)).toBeNull();
  expect(finding('2026-06-21', '2026-07-18', true)).not.toBeNull();

  const twice = choose([product('site', { tasks: [task('x-1', { title: 'Shorten the form' }), task('x-2', { title: 'shorten the form ' })] })]);
  expect(twice.next?.taskId).toBe('x-1');
  expect(twice.waiting).toEqual([]);
});

it('gives each waiting product a recorded date when there is one, and never a date that has passed', () => {
  const result = choose([
    product('checking', { measuring: { next: '2026-07-10' }, tasks: [task('c-1')] }),
    product('overdue', { measuring: { next: '2026-07-01' }, suggestions: [suggest(experiment, 'overdue', { measuring: [null] })] }),
    product('stale', { suggestions: [suggest({ ...experiment, quality: 'stale' }, 'stale')] }),
    product('busy', { tasks: [task('b-1')], underway: [{ taskId: 'b-0', title: 'Rewrite the FAQ', kind: 'improvement' }] }),
    product('parked', { parkedUntil: '2026-07-08T00:00:00Z' }),
    product('aimless', { goal: null }),
    product('silent', { read: false }),
  ]);
  expect(result.next).toBeNull();
  expect(result.waiting.map(row => [row.productId, row.state, row.reconsider.on])).toEqual([
    ['checking', 'held', '2026-07-10'], ['busy', 'held', null], ['overdue', 'held', null], ['stale', 'held', null],
    ['silent', 'unread', null], ['aimless', 'idle', null], ['parked', 'idle', '2026-07-08'],
  ]);
  expect(waits(result, 'overdue')).toMatchObject({ why: 'Another change could obscure the result.', reconsider: { when: 'when the running check has a result' } });
  expect(waits(result, 'stale')?.reconsider.when).toBe('when a new report arrives from the same source');
  expect(waits(result, 'silent')).toMatchObject({ gaps: ['Its reports couldn’t be read.'], confidence: 'medium' });
  expect(result.waiting.every(row => row.reconsider.when)).toBe(true);
});

it('tells a product with nothing to do apart from one that is busy, measuring or missing its task list', () => {
  const result = choose([
    product('clear'),
    product('listless', { tasks: null }),
    product('measured', { measuring: { next: '2026-07-10' } }),
    product('working', { underway: [{ taskId: 'w-1', title: 'Rewrite the FAQ', kind: 'improvement' }] }),
  ]);
  expect(result.waiting.map(({ productId, why, confidence, reconsider: { on } }) => [productId, why, confidence, on])).toEqual([
    ['clear', 'Its current reports and tasks show nothing to work on.', 'high', null],
    ['listless', 'Its current reports show nothing to work on.', 'medium', null],
    ['measured', 'The result of an earlier change is being measured here.', 'high', '2026-07-10'],
    ['working', '“Rewrite the FAQ” is already underway here.', 'high', null],
  ]);
});

it('still chooses a repair, and no improvement, where reports are unread or changes are turned off', () => {
  for (const facts of [{ read: false }, { monitorOnly: true }]) {
    const site = (kind: PortfolioTask['kind']) => choose([product('site', { ...facts, tasks: [task('s-1', { kind, card: card(900) })] })]);
    expect(site('improvement')).toMatchObject({ next: null, waiting: [{ state: 'held', taskId: 's-1' }] });
    expect(site('repair').next).toMatchObject({ urgency: 'upkeep', taskId: 's-1' });
  }
});

it('keeps a repair available during a comparison and marks a problem somebody already works on', () => {
  const result = choose([product('site', { measuring: { next: '2026-07-10' }, tasks: [task('s-1', { kind: 'repair' })] })]);
  expect(result.next).toMatchObject({ urgency: 'upkeep', stop: expect.stringContaining('being measured'), started: false });
  const linked = { tasks: [{ kind: 'alert' as const, key: '7', taskId: 's-2', status: 'open' as const }] };
  expect(choose([product('site', { suggestions: [suggest(failing, 'site', linked)],
    underway: [{ taskId: 's-2', title: 'Restore checkout', kind: 'repair' }] })]).next).toMatchObject({ started: true, taskId: 's-2' });
});

it('applies a weekly focus, hold or stop to improvements only, and drops it when it ends', () => {
  const products = [
    product('alpha', { tasks: [task('a-1', { card: card(900) })] }),
    product('beta', { tasks: [task('b-1', { card: card(100) })] }),
  ];
  const plan = (choice: 'focus' | 'hold' | 'stop', productId: string, until: string | null) => choose(products, { plan: [{ productId, choice, until }] });
  expect(choose(products).next?.productId).toBe('alpha');
  const focus = plan('focus', 'beta', '2026-07-12');
  expect(focus.next).toMatchObject({ productId: 'beta', why: expect.stringContaining('You put beta first.') });
  expect(waits(focus, 'alpha')?.why).toBe('You put beta first.');
  expect(plan('focus', 'beta', '2026-07-05T11:59:00Z').next?.productId).toBe('alpha');
  const hold = plan('hold', 'alpha', '2026-07-12');
  expect(hold.next?.productId).toBe('beta');
  expect(waits(hold, 'alpha')).toMatchObject({ state: 'held', reconsider: { on: '2026-07-12' } });
  expect(waits(plan('stop', 'alpha', null), 'alpha')).toMatchObject({ why: 'You stopped improvements here.', reconsider: { on: null } });

  const failures = ['alpha', 'beta'].map((id, index) => product(id, { suggestions: [suggest(failing, id)], revenueUsd: 100 * index }));
  expect(choose(failures, { plan: [{ productId: 'alpha', choice: 'focus', until: null }] }).next?.productId).toBe('beta');
  products[0] = product('alpha', { suggestions: [suggest(failing, 'alpha')] });
  for (const choice of ['hold', 'stop'] as const) expect(plan(choice, 'alpha', null).next).toMatchObject({ productId: 'alpha', urgency: 'incident' });
});

it('gives the same answer for the same facts in any order, without permission to publish', () => {
  const twins = ['delta', 'beta', 'gamma', 'alpha'].map(id => product(id, { tasks: [task(`${id}-2`), task(`${id}-1`)] }));
  const result = choose(twins);
  expect(result.next).toMatchObject({ productId: 'alpha', taskId: 'alpha-1' });
  expect(waits(result, 'beta')?.why).toContain('fixed order');
  const turned = [...twins].reverse().map(row => ({ ...row, tasks: [...row.tasks!].reverse() }));
  expect(choose(turned)).toEqual(result);
  expect(choose(JSON.parse(JSON.stringify(twins)))).toEqual(result);
  expect(result.mayPublish).toBe(false);
  expect(choose([])).toEqual({ next: null, waiting: [], policy: 'v1.0', mayPublish: false });
});

it('keeps similar work back while a hold lasts, and names what ends each wait', () => {
  const held = [{ change: 'copy' as const, reason: 'A headline hid the price.' }];
  const site = (facts: Partial<PortfolioTask>, more: Partial<PortfolioProduct> = {}) =>
    choose([product('site', { held, tasks: [task('s-1', facts)], ...more })]);
  // A task nobody classified may be of the held kind.
  for (const change of ['copy', null] as const) {
    expect(site({ change })).toMatchObject({ next: null, waiting: [{ state: 'held', taskId: 's-1',
      why: 'Similar changes are on hold here. A headline hid the price.', reconsider: { on: null, when: 'when the hold ends' } }] });
  }
  expect(site({ change: 'template' }).next?.taskId).toBe('s-1');
  expect(site({ change: 'copy' }, { held: [] }).next?.taskId).toBe('s-1');
  expect(site({ change: 'copy', kind: 'repair' }).next?.taskId).toBe('s-1');

  const past = { id: 'check-1', summary: 'Downloads moved by 0%.', compared: true, tasks: ['s-1'] };
  const when = (signal: Partial<WorkSignal>, facts: Partial<ProductWork> = {}) =>
    waits(choose([product('site', { suggestions: [suggest({ ...experiment, ...signal }, 'site', facts)] })]), 'site')?.reconsider.when;
  expect(when({ prior: 'little-effect', past })).toBe('when somebody files a new task for it');
  expect(when({ change: 'copy' }, { held })).toBe('when the hold ends');
});

it('leaves a task the owner paused with a correction, but never a customer problem', () => {
  const paused = { tasks: [{ taskId: 'a-1', why: 'The count looks wrong. Check the numbers it relies on first.' }], until: '2026-07-12T12:00:00.000Z' };
  const other = product('beta', { tasks: [task('b-1', { card: card(10) })] });
  const pick = (facts: Partial<PortfolioTask>) => choose([product('alpha', { paused, tasks: [task('a-1', { card: card(90_000), ...facts })] }), other]);
  expect(pick({}).next).toMatchObject({ taskId: 'b-1' });
  expect(waits(pick({}), 'alpha')).toMatchObject({ state: 'held', taskId: 'a-1', why: paused.tasks[0]!.why,
    reconsider: { on: '2026-07-12', when: 'when your correction ends or you undo it' } });
  expect(pick({ kind: 'upkeep', priority: 1 }).next).toMatchObject({ taskId: 'b-1' });
  expect(pick({ kind: 'repair', priority: 0 }).next).toMatchObject({ taskId: 'a-1', urgency: 'incident' });
});

it('tells apart what a choice moves from what it never holds back, and gives the day the person chose', () => {
  const shop = product('shop', { tasks: [task('s-1'), task('s-2', { kind: 'upkeep', priority: 3 }), task('s-3', { kind: 'repair', priority: 1, title: 'Repair sign-in' })] });
  const products = [shop, product('blog', { tasks: [task('b-1')], measuring: { next: null } }), product('quiet')];
  const scope = (id: string) => portfolioChoiceScope({ products, operatorRateUsdPerMin: 2, nowMs, plan: [{ productId: id, choice: 'stop', until: null }] }, id);
  expect(scope('shop')).toMatchObject({ improvement: { taskId: 's-1' }, why: null, kept: 'Repair sign-in' });
  expect(scope('blog')).toMatchObject({ improvement: null, why: expect.stringContaining('being measured'), kept: null });
  expect(scope('quiet')).toMatchObject({ improvement: null, why: expect.stringContaining('nothing to work on') });

  // Midnight on Monday in Tokyo is still Sunday in UTC.
  const plan = [{ productId: 'shop', choice: 'hold' as const, until: '2026-07-12T15:00:00.000Z', revisit: '2026-07-13' }];
  const held = choose([{ ...shop, tasks: shop.tasks!.slice(0, 2) }], { plan });
  expect(held.next).toBeNull();
  expect(held.waiting).toMatchObject([{ state: 'held', reconsider: { on: '2026-07-13' } }]);
});
