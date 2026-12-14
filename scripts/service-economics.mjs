// Model a single synthetic customer month. All prices are hypotheses in USD cents.
// node scripts/service-economics.mjs [--rates FILE] [--json]
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { invokedDirectly } from './invoked-directly.mjs';
import defaults from './service-economics.rates.json' with { type: 'json' };

const profiles = [
  { products: 1, waitlist: 1900, pilot: 4900, included: 4 },
  { products: 5, waitlist: 4900, pilot: 12900, included: 12 },
];
const loads = { light: 0.5, expected: 1, busy: 4 };
const validCents = n => Number.isSafeInteger(n) && n >= 0 && n <= 100_000_000;

function checkRates(rates) {
  if (!rates || typeof rates !== 'object' || Object.keys(rates).some(key => !Object.hasOwn(defaults, key))) {
    throw new Error('Use the supplied service rate sheet keys.');
  }
  for (const key of Object.keys(defaults)) {
    if (!Object.hasOwn(rates, key) || !(rates[key] === null || validCents(rates[key]))) {
      throw new Error(`Expected integer cents or null for ${key}.`);
    }
  }
}

// Each fixture month starts with a paid subscription. Recurring monitoring and
// recovery capacity apply even if no new work can start.
function overhead(products) {
  return [
    { id: 'externalTool', units: 1 },
    { id: 'hosting', units: 1 },
    { id: 'supportMinute', units: 3 },
    { id: 'storage', units: products },
    { id: 'monitoring', units: products },
    { id: 'recoveryCapacity', units: products },
  ];
}

// Charge observed units once per receipt. A price estimate is used only when
// an invoice isn't expected. An explicitly missing invoice stays unknown.
export function costLedger(events, rates = defaults) {
  checkRates(rates);
  const receipts = new Map(), units = {}, unknown = [];
  let estimated = 0, reported = 0, outside = 0;
  for (const { id, kind, quantity, billed } of events) {
    if (typeof id !== 'string' || !id || typeof kind !== 'string' || !Object.hasOwn(rates, kind) ||
        !Number.isSafeInteger(quantity) || quantity <= 0 || quantity > 10000 ||
        !(billed === undefined || billed === null || validCents(billed))) throw new Error('Invalid charge.');
    const signature = JSON.stringify({ kind, quantity, billed });
    if (receipts.has(id)) {
      if (receipts.get(id) !== signature) throw new Error('Conflicting charge for one receipt.');
      continue;
    }
    receipts.set(id, signature);
    units[kind] = (units[kind] ?? 0) + quantity;
    const cents = billed !== undefined ? billed : rates[kind] === null ? null : rates[kind] * quantity;
    const customer = kind === 'externalTool';
    if (cents === null) unknown.push({ id, payer: customer ? 'customer' : 'notice' });
    else if (customer) outside += cents;
    else if (billed !== undefined) reported += cents;
    else estimated += cents;
    if (![outside, reported + estimated, units[kind]].every(Number.isSafeInteger)) throw new Error('Cost exceeds safe range.');
  }
  return {
    units, estimated, reported, unknown,
    managed: unknown.some(row => row.payer === 'notice') ? null : estimated + reported,
    external: unknown.some(row => row.payer === 'customer') ? null : outside,
  };
}

// The simulation is serial. Hold the full possible cost through the final
// check, including a retry, restoration and a second check, then release
// unused capacity before evaluating the next job.
export function admission({ rates = defaults, spent, available, remaining }) {
  checkRates(rates);
  const basket = [rates.attempt, rates.retry, rates.check, rates.restore, rates.check];
  if (spent === null || basket.includes(null)) return 'unknown cost';
  if (!Number.isSafeInteger(spent) || spent < 0 || !Number.isSafeInteger(available) ||
      !Number.isSafeInteger(remaining)) throw new Error('Invalid capacity.');
  if (remaining <= 0) return 'included jobs used';
  return basket.reduce((sum, cents) => sum + cents, 0) > available - spent ? 'protect checks and recovery' : null;
}

// This synthetic observer is independent of attempt completion. A restored
// product, inconclusive result or lack of evidence earns no improvement.
export function verifiedResults(outcomes) {
  const seen = new Map();
  for (const { job, result, source } of outcomes) {
    if (source !== 'comparison' || typeof job !== 'string' || !job) continue;
    if (seen.has(job) && seen.get(job) !== result) throw new Error('Conflicting results for one job.');
    seen.set(job, result);
  }
  return [...seen.values()].filter(result => result === 'improved').length;
}

function simulateJob(number, charges, outcomes, noBenefit) {
  const job = 'problem-' + number;
  const record = (kind, suffix = kind) => charges.push({ id: job + '/' + suffix, kind, quantity: 1 });
  const retry = number % 4 === 2;
  const harmed = number % 4 === 0;
  record('attempt');
  if (retry) record('retry');
  record('check');
  const result = harmed ? 'harm' : noBenefit || number % 4 === 3 ? 'inconclusive' : 'improved';
  outcomes.push({ job, source: 'comparison', result });
  if (harmed) {
    record('restore');
    record('check', 'checkRestoration');
  }
  return { job, firstAttemptFailed: retry, result };
}

export function simulateMonth({ products, load, rates = defaults, protect = true, noBenefit = false, waitlist = false }) {
  const profile = profiles.find(row => row.products === products);
  if (!profile || typeof load !== 'string' || !Object.hasOwn(loads, load)) throw new Error('Unknown workload.');
  if (![protect, noBenefit, waitlist].every(flag => typeof flag === 'boolean')) throw new Error('Invalid scenario flags.');
  const demand = profile.included * loads[load];
  const price = waitlist ? profile.waitlist : profile.pilot;
  const payments = Math.round(price * 3 / 100);
  const recurring = overhead(products).map(({ id, units }) => ({ id, kind: id, quantity: units }));
  const base = costLedger(recurring, rates);
  const charges = [], outcomes = [], jobs = [];
  const available = Math.floor(price * 40 / 100) - payments;
  let queueReason = null;
  for (let number = 1; number <= demand; number++) {
    if (protect) {
      const spent = costLedger([...recurring, ...charges], rates).managed;
      queueReason = admission({ rates, spent, available, remaining: profile.included - jobs.length });
      if (queueReason) break;
    }
    jobs.push(simulateJob(number, charges, outcomes, noBenefit));
  }
  const agent = costLedger(charges, rates);
  const directCost = base.managed === null || agent.managed === null ? null : base.managed + payments + agent.managed;
  const verified = verifiedResults(outcomes);
  return {
    products, load, price, payments, demand, started: jobs.length, queued: demand - jobs.length, queueReason,
    reviewOn: queueReason ? '2027-02-01' : null,
    failedAttempts: jobs.filter(job => job.firstAttemptFailed).length,
    base, agent, verified, directCost,
    costPerVerified: verified && directCost !== null ? Math.round(directCost / verified) : null,
    costWithoutResults: verified ? null : directCost,
    left: directCost === null ? null : price - directCost,
  };
}

function scenarios(rates) {
  return profiles.flatMap(({ products }) => Object.keys(loads).map(load => {
    const options = { products, load, rates };
    return {
      protected: simulateMonth(options),
      unlimited: simulateMonth({ ...options, protect: false }),
      waitlist: simulateMonth({ ...options, protect: false, waitlist: true }),
      noBenefit: simulateMonth({ ...options, noBenefit: true }),
    };
  }));
}

if (invokedDirectly(process.argv[1], import.meta.url)) {
  const { values } = parseArgs({ options: { rates: { type: 'string' }, json: { type: 'boolean' } } });
  const rates = values.rates ? JSON.parse(readFileSync(values.rates, 'utf8')) : defaults;
  const months = scenarios(rates);
  if (values.json) console.log(JSON.stringify({ synthetic: true, month: '2027-01', currency: 'USD cents', rates, months }, null, 2));
  else {
    const usd = cents => cents === null ? 'unknown' : (cents / 100).toFixed(2);
    console.log('Synthetic January 2027 · estimated USD per customer · no live bills');
    console.log('External tool paid separately by customer · ' + usd(rates.externalTool));
    console.table(months.map(({ protected: m, unlimited, waitlist, noBenefit }) => ({
      products: m.products, load: m.load, price: usd(m.price), started: m.started, queued: m.queued,
      verified: m.verified, 'per result': m.verified ? usd(m.costPerVerified) : '—',
      'cost if none': usd(noBenefit.directCost), left: usd(m.left),
      'all jobs': usd(unlimited.left), 'all at waitlist': usd(waitlist.left),
    })));
    console.log('Left after direct costs. The last two columns assume unlimited work. Use --json for counts and queue details.');
  }
}
