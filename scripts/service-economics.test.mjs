import assert from 'node:assert/strict';
import test from 'node:test';
import { admission, costLedger, simulateMonth, verifiedResults } from './service-economics.mjs';
import rates from './service-economics.rates.json' with { type: 'json' };
import { AGENT_STEP_CENTS, agentCapacity, decideAgentWork, includedAgentCents, newJobCents } from '../packages/contract/src/agent-capacity.ts';

test('all six loads reproduce the two prices for the same unlimited work', () => {
  for (const [products, load, jobs, pilot, waitlist] of [
    [1, 'light', 2, 3753, 843],
    [1, 'expected', 4, 3153, 243],
    [1, 'busy', 16, -447, -3357],
    [5, 'light', 6, 9713, 1953],
    [5, 'expected', 12, 7913, 153],
    [5, 'busy', 48, -2887, -10647],
  ]) {
    const input = { products, load, protect: false };
    const all = simulateMonth(input);
    assert.equal(all.started, jobs);
    assert.equal(all.agent.managed, jobs * 300);
    assert.equal(all.left, pilot);
    assert.equal(simulateMonth({ ...input, waitlist: true }).left, waitlist);
    const planned = simulateMonth({ products, load });
    const included = products === 1 ? 4 : 12;
    assert.equal(planned.started, Math.min(included, jobs));
    assert.equal(planned.queued, Math.max(0, jobs - included));
    assert.equal(planned.reviewOn, jobs > included ? '2027-02-01' : null);
    assert.ok(planned.left >= planned.price * 0.6);
    assert.equal(planned.base.external, null);
    assert.equal(planned.base.units.storage, products);
    assert.equal(planned.base.units.supportMinute, 3);
  }
});

test('failed runs, retries and restoration consume resources without extra outcome credit', () => {
  const input = { products: 1, load: 'expected' };
  const month = simulateMonth(input);
  assert.equal(month.failedAttempts, 1);
  assert.deepEqual(month.agent.units, { attempt: 4, retry: 1, check: 5, restore: 1 });
  assert.equal(month.verified, 2);
  assert.equal(month.costPerVerified, 874);
  const none = simulateMonth({ ...input, noBenefit: true });
  assert.equal(none.verified, 0);
  assert.equal(none.costPerVerified, null);
  assert.equal(none.costWithoutResults, 1747);
  assert.equal(none.price, month.price);
});

test('credit one independent improvement per problem and reject conflicting evidence', () => {
  const success = { job: 'a', source: 'comparison', result: 'improved' };
  assert.equal(verifiedResults([
    success, success, { ...success, job: 'b', source: 'agent' },
    { ...success, job: 'c', result: 'restored' }, { job: 'd', source: 'comparison' },
  ]), 1);
  assert.throws(() => verifiedResults([success, { ...success, result: 'harm' }]));
});

test('repeat receipts are harmless, conflicting receipts are refused and zero is known', () => {
  const retry = { id: 'r1', kind: 'retry', quantity: 1, billed: 80 };
  const check = { id: 'r2', kind: 'check', quantity: 2 };
  const credit = { id: 'r3', kind: 'attempt', quantity: 1, billed: 0 };
  const outside = { id: 'r4', kind: 'externalTool', quantity: 1, billed: 400 };
  const ledger = costLedger([retry, check, credit, retry, check, outside]);
  assert.equal(ledger.estimated, 110);
  assert.equal(ledger.reported, 80);
  assert.equal(ledger.managed, 190);
  assert.equal(ledger.external, 400);
  assert.equal(ledger.units.check, 2);
  assert.throws(() => costLedger([retry, { ...retry, billed: 185 }]));
  assert.throws(() => costLedger([{ ...retry, quantity: -1 }]));
  assert.throws(() => costLedger([], { ...rates, restore: -1 }));
  assert.throws(() => costLedger([], { ...rates, typo: 0 }));
});

test('the last cent for restoration and its check remains protected', () => {
  const full = { spent: 100, remaining: 1, available: 625 };
  assert.equal(admission(full), null);
  assert.equal(admission({ ...full, available: 624 }), 'protect checks and recovery');
  const prices = { ...rates, restore: 1200, externalTool: 2500 };
  const waiting = simulateMonth({ products: 1, load: 'light', rates: prices });
  assert.equal(waiting.started, 0);
  assert.equal(waiting.queued, 2);
  assert.equal(waiting.directCost, 547);
  assert.equal(waiting.base.external, 2500);
  assert.equal(waiting.base.units.recoveryCapacity, 1);
  assert.equal(waiting.base.units.monitoring, 1);
});

test('missing managed cost blocks new work even if a rate estimate exists', () => {
  const missing = costLedger([{ id: 'a', kind: 'check', quantity: 1, billed: null }]);
  assert.deepEqual(missing.unknown, [{ id: 'a', payer: 'notice' }]);
  assert.equal(missing.managed, null);
  assert.equal(admission({ spent: missing.managed, available: 1200, remaining: 2 }), 'unknown cost');
  const base = { products: 1, load: 'light' };
  const reserve = simulateMonth({ ...base, rates: { ...rates, restore: null } });
  assert.equal(reserve.queueReason, 'unknown cost');
  assert.equal(reserve.started, 0);
  const recurring = simulateMonth({ ...base, rates: { ...rates, supportMinute: null } });
  assert.equal(recurring.left, null);
  assert.equal(recurring.started, 0);
});

test('the scheduler starts the same agent work as this example, at the same rates', () => {
  for (const [step, cents] of Object.entries(AGENT_STEP_CENTS)) assert.equal(cents, rates[step], step);
  for (const [products, included] of [[1, 4], [5, 12]]) {
    const { price, payments, base } = simulateMonth({ products, load: 'expected' });
    const available = Math.floor(price * 40 / 100) - payments;
    assert.equal(includedAgentCents(products), available - base.managed);
    const month = agentCapacity({ products, jobs: [], checksAhead: 0, at: new Date('2027-01-01T00:00:00Z') });
    const starts = used => decideAgentWork({ ...month, used }, { kind: 'improvement', scheduled: true, cents: newJobCents('improvement') }).kind === 'start';
    const last = month.included - newJobCents('improvement');
    for (const used of [0, last - 1, last, last + 1, month.included]) {
      assert.equal(starts(used), admission({ spent: base.managed + used, available, remaining: 1 }) === null, `${products} products, ${used} used`);
    }
    // Every job the example includes in a month starts, with its failed attempts, repeats and undos counted.
    const settled = simulateMonth({ products, load: 'expected' }).agent.managed;
    assert.ok(simulateMonth({ products, load: 'expected' }).started === included && settled <= month.included);
  }
});
