// What Notice cost in one period and what it achieved, from records that
// already exist. Each record has one stable identity and counts once, however
// often it was imported, read or tried again. Nothing here turns a result into
// money or time: a measured change stays a measured change. Zod-free: browser
// code imports it.

/** `billed`: a provider or an invoice confirmed the amount. `pending`: an
 * amount is expected and nobody has confirmed it. `unavailable`: something was
 * used and no amount is known; it is never read as zero. */
export type ChargeState = 'billed' | 'pending' | 'unavailable';

/** Amounts are whole millionths of the currency's main unit: provider calls
 * cost fractions of a cent, and sums of whole numbers stay exact. */
export const MICROS = 1_000_000;

export interface ValueCharge {
  /** The record's own identity. Two charges with one id are one charge. */
  id: string;
  /** Null when no record says which product it was spent on. */
  product: string | null;
  /** What was paid for, as the ledger names a cost's source. */
  source: string;
  state: ChargeState;
  /** Both null when, and only when, `state` is `unavailable`. */
  micros: number | null;
  currency: string | null;
  /** The one try this charge paid for, when a record says so. */
  attempt?: string;
  /** The charge whose amount already includes this one, such as the invoice a
   * provider call is on. While that charge has an amount, this one adds none. */
  includedIn?: string;
}

export type WorkKind = 'run' | 'search';
/** `unconfirmed`: no answer arrived, so nobody knows whether it worked. */
export type AttemptState = 'done' | 'failed' | 'running' | 'unconfirmed';

/** One try at one piece of work. A retry is another try at the same work. */
export interface ValueAttempt {
  /** Its own among every attempt, whatever its kind. */
  id: string;
  work: string;
  kind: WorkKind;
  product: string | null;
  at: string;
  state: AttemptState;
}

/** `improved`: a before-and-after check reached its agreed improvement. Other
 * changes in the same days can explain it, so it is not the verified
 * improvement that `founder-attention.ts` counts, which needs a comparison
 * group. `missed`: neither the agreed improvement nor the agreed decline was
 * reached. `unclear`: the figures cannot decide. `unmeasured`: the check closed
 * without enough figures. */
export type CheckResult = 'improved' | 'worse' | 'missed' | 'unclear' | 'unmeasured';
export const CHECK_RESULTS: readonly CheckResult[] = ['improved', 'worse', 'missed', 'unclear', 'unmeasured'];

/** One before-and-after check of one change. */
export interface ValueCheck {
  id: string;
  /** The change it measures, the same for every check of that change. */
  change: string;
  product: string | null;
  /** The measured series: a later check of it replaces an earlier one's result. */
  measure: string;
  openedAt: string;
  closedAt: string | null;
  /** Null while the check is open. */
  result: CheckResult | null;
}

export interface ValueRelease { change: string; product: string | null }

export interface CostTotal {
  currency: string;
  /** Null when no charge has that state; a measured zero is 0. */
  billed: number | null;
  pending: number | null;
}
export interface CostSum {
  /** One entry per currency; amounts are never converted or added across them. */
  amounts: CostTotal[];
  /** Charges with no known amount. Above zero, `amounts` is a partial sum. */
  unavailable: number;
}

export interface AttemptCounts {
  done: number;
  failed: number;
  running: number;
  unconfirmed: number;
  /** Tries that worked after an earlier try at the same work had failed. */
  recovered: number;
  failedCost: CostSum;
}

export interface ValueTotals {
  /** Null: not assigned to a product. */
  product: string | null;
  cost: CostSum;
  sources: { source: string; cost: CostSum }[];
  runs: AttemptCounts;
  searches: AttemptCounts;
  /** Changes, not checks: a change with three checks is one result. */
  results: Record<CheckResult, number>;
  /** Changes with a check still open when the period ended. */
  measuring: number;
  /** Changes released in the period that nothing measures. */
  unchecked: number;
}

export interface ChangeResult {
  change: string;
  product: string | null;
  result: CheckResult;
  /** The checks closed in the period that this result rests on. */
  checks: string[];
  /** An earlier period already counted this result, so this one does not. */
  countedBefore: boolean;
}

export interface AttemptRecord extends ValueAttempt {
  retry: boolean;
  recovered: boolean;
  cost: CostSum;
}

export interface NoticeValue {
  total: ValueTotals;
  products: ValueTotals[];
  unassigned: ValueTotals;
  attempts: AttemptRecord[];
  changes: ChangeResult[];
}

type Threshold = { direction?: unknown; min_delta_pct?: unknown };
const reached = (threshold: Threshold | undefined, change: number): boolean =>
  typeof threshold?.min_delta_pct === 'number'
  && (threshold.direction === 'up' ? change >= Math.abs(threshold.min_delta_pct) : change <= -Math.abs(threshold.min_delta_pct));

/** A stored check's result. The evaluator closes both a missed goal and an
 * undecidable check as `inconclusive`; its agreed limits and final figure tell
 * them apart. */
export function checkResult(check: {
  outcome: string | null;
  thresholds: { ship?: Threshold; kill?: Threshold } | null;
  changePct: number | null;
}): CheckResult {
  if (check.outcome === 'ship_confirmed') return 'improved';
  if (check.outcome === 'kill_confirmed') return 'worse';
  if (check.outcome === 'unmeasurable') return 'unmeasured';
  const { thresholds, changePct } = check;
  if (changePct === null || !thresholds?.ship) return 'unclear';
  return reached(thresholds.ship, changePct) || reached(thresholds.kill, changePct) ? 'unclear' : 'missed';
}

const STATE_RANK: Record<ChargeState, number> = { unavailable: 0, pending: 1, billed: 2 };

/** One charge per id. A bill settles the estimate recorded before it. Two
 * records that claim the same standing with different amounts leave the amount
 * unknown: choosing one would state a figure nobody confirmed. */
function uniqueCharges(charges: readonly ValueCharge[]): Map<string, ValueCharge> {
  const kept = new Map<string, ValueCharge>();
  for (const charge of charges) {
    if (charge.micros !== null && !Number.isSafeInteger(charge.micros)) throw new RangeError('A charge is not a whole amount.');
    const before = kept.get(charge.id);
    if (!before || STATE_RANK[charge.state] > STATE_RANK[before.state]) kept.set(charge.id, charge);
    else if (charge.state === before.state && (charge.micros !== before.micros || charge.currency !== before.currency)) {
      kept.set(charge.id, { ...before, state: 'unavailable', micros: null, currency: null });
    }
  }
  return kept;
}

const lastById = <T extends { id: string }>(records: readonly T[]): T[] =>
  [...new Map(records.map(record => [record.id, record])).values()];

export function sumCharges(charges: readonly ValueCharge[]): CostSum {
  const amounts = new Map<string, CostTotal>();
  let unavailable = 0;
  for (const { state, micros, currency } of charges) {
    if (state === 'unavailable' || micros === null || currency === null) { unavailable += 1; continue; }
    const total = amounts.get(currency) ?? { currency, billed: null, pending: null };
    const sum = (total[state] ?? 0) + micros;
    if (!Number.isSafeInteger(sum)) throw new RangeError('A cost total is no longer exact.');
    total[state] = sum;
    amounts.set(currency, total);
  }
  return { amounts: [...amounts.values()].sort((a, b) => a.currency < b.currency ? -1 : 1), unavailable };
}

/** A change's result from its closed checks: the newest of each series, and
 * then the most cautious reading, so one decline outweighs an improvement. */
function changeResult(checks: readonly ValueCheck[]): CheckResult | null {
  const latest = new Map<string, CheckResult>();
  for (const check of checks) if (check.result) latest.set(check.measure, check.result);
  const found = new Set(latest.values());
  return (['worse', 'improved', 'missed', 'unclear', 'unmeasured'] as const).find(result => found.has(result)) ?? null;
}

const byTime = (a: { at: string; id: string }, b: { at: string; id: string }): number =>
  a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : 1;

/**
 * The summary for the period from `since` up to `until`, both ISO UTC.
 * `charges` are the period's own. `attempts` and `checks` may reach back
 * before it: an earlier failure is what makes a later try a recovery, and an
 * earlier result is what a later one may repeat. Only what falls inside counts.
 */
export function summarizeNoticeValue({ since, until, products, charges, attempts, checks, releases }: {
  since: string;
  until: string;
  /** Every product to list, in order; one that only a record names follows. */
  products: readonly string[];
  charges: readonly ValueCharge[];
  attempts: readonly ValueAttempt[];
  checks: readonly ValueCheck[];
  releases: readonly ValueRelease[];
}): NoticeValue {
  const inside = (at: string) => at >= since && at < until;
  const unique = uniqueCharges(charges);
  const counted = [...unique.values()].filter(charge =>
    charge.includedIn === undefined || (unique.get(charge.includedIn)?.micros ?? null) === null);
  const paidFor = new Map<string, ValueCharge[]>();
  for (const charge of unique.values()) {
    if (charge.attempt !== undefined) paidFor.set(charge.attempt, [...paidFor.get(charge.attempt) ?? [], charge]);
  }

  const tried = new Map<string, { failed: boolean }>();
  const records: AttemptRecord[] = [];
  for (const attempt of lastById(attempts).sort(byTime)) {
    if (attempt.at >= until) continue;
    const work = JSON.stringify([attempt.kind, attempt.work]);
    const before = tried.get(work);
    if (inside(attempt.at)) {
      records.push({ ...attempt, retry: before !== undefined, recovered: attempt.state === 'done' && before?.failed === true,
        cost: sumCharges(paidFor.get(attempt.id) ?? []) });
    }
    // A try that worked ends the failure: a later try at it recovers nothing.
    tried.set(work, { failed: attempt.state === 'done' ? false : before?.failed === true || attempt.state === 'failed' });
  }

  const changes: ChangeResult[] = [];
  const measuring: ValueRelease[] = [];
  const byChange = new Map<string, ValueCheck[]>();
  for (const check of lastById(checks)) {
    const key = JSON.stringify([check.product, check.change]);
    byChange.set(key, [...byChange.get(key) ?? [], check]);
  }
  for (const group of byChange.values()) {
    const { change, product } = group[0]!;
    const closed = group.filter(check => check.closedAt !== null && check.closedAt < until)
      .sort((a, b) => byTime({ at: a.closedAt!, id: a.id }, { at: b.closedAt!, id: b.id }));
    if (group.some(check => check.openedAt < until && (check.closedAt === null || check.closedAt >= until))) measuring.push({ change, product });
    const now = closed.filter(check => inside(check.closedAt!));
    const result = changeResult(closed);
    if (now.length === 0 || result === null) continue;
    changes.push({ change, product, result, checks: now.map(check => check.id),
      countedBefore: changeResult(closed.filter(check => check.closedAt! < since)) === result });
  }
  const unchecked = new Map(releases.map(release => [JSON.stringify([release.product, release.change]), release]));
  for (const key of byChange.keys()) unchecked.delete(key);

  const totals = (product: string | null, mine: (record: { product: string | null }) => boolean): ValueTotals => {
    const own = counted.filter(mine);
    const tries = (kind: WorkKind): AttemptCounts => {
      const list = records.filter(record => record.kind === kind && mine(record));
      const count = (state: AttemptState) => list.filter(record => record.state === state).length;
      return { done: count('done'), failed: count('failed'), running: count('running'), unconfirmed: count('unconfirmed'),
        recovered: list.filter(record => record.recovered).length,
        failedCost: sumCharges(list.filter(record => record.state === 'failed').flatMap(record => paidFor.get(record.id) ?? [])) };
    };
    const fresh = changes.filter(change => mine(change) && !change.countedBefore);
    return {
      product, cost: sumCharges(own),
      sources: [...new Set(own.map(charge => charge.source))].sort()
        .map(source => ({ source, cost: sumCharges(own.filter(charge => charge.source === source)) })),
      runs: tries('run'), searches: tries('search'),
      results: Object.fromEntries(CHECK_RESULTS.map(result => [result, fresh.filter(change => change.result === result).length])) as Record<CheckResult, number>,
      measuring: measuring.filter(mine).length,
      unchecked: [...unchecked.values()].filter(mine).length,
    };
  };

  const named = new Set(products);
  for (const record of [...counted, ...records, ...changes, ...measuring, ...unchecked.values()]) {
    if (record.product !== null) named.add(record.product);
  }
  return {
    total: totals(null, () => true),
    products: [...named].map(product => totals(product, record => record.product === product)),
    unassigned: totals(null, record => record.product === null),
    attempts: records,
    changes,
  };
}

/** Nothing was measured for the first time in the period. */
export function withoutResult(totals: Pick<ValueTotals, 'results'>): boolean {
  return CHECK_RESULTS.every(result => totals.results[result] === 0);
}
