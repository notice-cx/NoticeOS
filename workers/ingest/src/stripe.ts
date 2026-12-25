// Stripe charges and refunds retain their transaction time and accounting date.
// Successful collections record the intervals they covered, including quiet days.
//
// Product mappings split the connected account's receipts by asset. The
// whole-account collector remains available for older configurations.

import { subscriptionSnapshot } from './stripe-subscriptions.js';
import { stripeSnapshotRecord, type SalesBreakdown } from '@noticeos/contract/stripe-report';
import type { Transaction } from '@noticeos/postgres';
import type { ScheduledRunResult, StripeBlockedRead } from '@noticeos/contract';
import { calendarDayStart } from '@noticeos/contract/reporting-calendar';
import { STRIPE_REVENUE_SOURCE } from '@noticeos/contract/revenue-sources';
import { readStripeProductMapping, STRIPE_ACCOUNT_ID, STRIPE_REVENUE_LANE, stripeProductId, stripeProductTargets, stripeRevenueAssignments, type StripeProductMapping } from '@noticeos/contract/configuration';
import { credentialConnected, recordCredentialOutcome, resolveCredential } from './credentials.js';
import { observeIntegration, tryHealthConnection } from './integration-health-context.js';
import { LANE_REGISTER, type LaneRegister } from './lane-mapping.js';
import { withoutArchived } from './asset-registry.js';

/** The credential field, and its legacy env binding name. */
export const STRIPE_KEY_FIELD = 'STRIPE_API_KEY';
/** The catalog lane a site names its Stripe account on. */
export const STRIPE_LANE = STRIPE_REVENUE_LANE;
/** The integration-health capability one site's daily collection is recorded under. */
export const STRIPE_REVENUE_CAPABILITY = 'stripe-revenue';

const API = 'https://api.stripe.com/v1';
const REQUEST_TIMEOUT_MS = 20_000;
/** Days a first run reads back, and the most any one run asks for. */
export const STRIPE_WINDOW_DAYS = 35;
/** Stripe's largest page. */
const PAGE_LIMIT = 100;
/** Pages one run may read; a window that needs more is not written at all. */
const MAX_PAGES = 100;
/** Balance transaction types that are a sale (positive) or a refund of one
 * (negative, as Stripe signs it), and the reversal of a refund that failed. */
const REVENUE_TYPES = new Set(['charge', 'payment', 'refund', 'payment_refund', 'refund_failure', 'payment_failure_refund']);

/** What one Stripe GET answered. Transport failures throw. */
type StripeAnswer =
  | { kind: 'ok'; body: unknown }
  | { kind: 'refused' | 'rate-limited' | 'failed'; status: number; requestId?: string };

/** One GET with the key in the Authorization header, never in the URL, so no
 * error message or log line can carry it. */
async function stripeGet(apiKey: string, path: string, fetchImpl: typeof fetch, timeoutMs = REQUEST_TIMEOUT_MS, account?: string): Promise<StripeAnswer> {
  const response = await fetchImpl(`${API}${path}`, {
    headers: { authorization: `Bearer ${apiKey}`, 'Stripe-Version': '2026-10-28.endive', ...(account ? { 'Stripe-Account': account } : {}) },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.ok) return { kind: 'ok', body: await response.json().catch(() => null) };
  await response.body?.cancel();
  const { status } = response;
  const requestId = response.headers.get('request-id') ?? '';
  return {
    kind: status === 401 || status === 403 ? 'refused' : status === 429 ? 'rate-limited' : 'failed',
    status,
    // Shown to the operator, so only the shape Stripe gives a request ID passes.
    ...(/^req_[A-Za-z0-9]{1,64}$/.test(requestId) ? { requestId } : {}),
  };
}

/**
 * Whether Stripe accepts a key: one read of the account balance, which moves
 * no money and writes nothing. Never throws.
 */
export async function checkStripeKey(
  apiKey: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<'accepted' | 'refused' | 'rate-limited' | 'unreachable'> {
  try {
    const answer = await stripeGet(apiKey, '/balance', fetchImpl, timeoutMs);
    if (answer.kind === 'ok') return 'accepted';
    if (answer.kind === 'refused') return 'refused';
    return answer.kind === 'rate-limited' ? 'rate-limited' : 'unreachable';
  } catch {
    return 'unreachable';
  }
}

/** The currencies a balance holds money in, upper case. */
function balanceCurrencies(body: unknown): Set<string> {
  const currencies = new Set<string>();
  if (body === null || typeof body !== 'object') return currencies;
  for (const side of ['available', 'pending'] as const) {
    const list = (body as Record<string, unknown>)[side];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const currency = (entry as { currency?: unknown } | null)?.currency;
      if (typeof currency === 'string' && /^[a-z]{3}$/i.test(currency)) currencies.add(currency.toUpperCase());
    }
  }
  return currencies;
}

export interface BalanceTransaction { id: string; amount: number; fee: number; net: number; currency: string; created: number; type: string; source?: unknown }

function balanceTransaction(value: unknown): BalanceTransaction | null {
  if (value === null || typeof value !== 'object') return null;
  const { id, amount, fee, net, currency, created, type, source } = value as Record<string, unknown>;
  if (typeof id !== 'string' || id === '' || typeof currency !== 'string' || !/^[a-z]{3}$/i.test(currency) || typeof type !== 'string') return null;
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || typeof fee !== 'number' || !Number.isSafeInteger(fee) || amount - fee !== net) return null;
  if (typeof net !== 'number' || !Number.isSafeInteger(net) || typeof created !== 'number' || !Number.isFinite(created)) return null;
  return { id, amount, fee, net, currency: currency.toUpperCase(), created, type, source };
}

// --- days on the source's clock ---------------------------------------------

function shiftDay(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

function dayRange(start: string, end: string): string[] {
  const days: string[] = [];
  for (let day = start; day <= end; day = shiftDay(day, 1)) days.push(day);
  return days;
}

/** The calendar day and minute after midnight of `instantMs` in `timeZone`. */
function clockAt(instantMs: number, timeZone: string): { date: string; minute: number } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(instantMs)).map((part) => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minute: Number(parts.hour) * 60 + Number(parts.minute) };
}

type SourceClock = { timeZone: string; readyAfterMinute: number };

/** The newest day complete at `nowMs` on the source's clock. */
export function lastCompleteDay(nowMs: number, clock: SourceClock): string {
  const here = clockAt(nowMs, clock.timeZone);
  return shiftDay(here.date, here.minute >= clock.readyAfterMinute ? -1 : -2);
}

/** Days to ask for: after the newest day held, else a first run's window,
 * never more than one window back from `end`. Null when nothing is due. */
export function stripeWindow(end: string, lastHeld: string | null): { start: string; end: string } | null {
  const earliest = shiftDay(end, -(STRIPE_WINDOW_DAYS - 1));
  const after = lastHeld === null ? earliest : shiftDay(lastHeld, 1);
  const start = after < earliest ? earliest : after;
  return start > end ? null : { start, end };
}

// --- the job ----------------------------------------------------------------

export interface StripeOutcome {
  asset: string;
  account: string;
  /** `collected`: every day of the window written or already held;
   * `failed`: nothing written. */
  status: 'collected' | 'failed';
  /** Days in the window. */
  days: number;
  /** Days whose figure was new or changed. */
  written: number;
  errorCode: string | null;
  subscriptionStatus?: 'collected' | 'failed';
  subscriptionErrorCode?: string | null;
}

export interface StripeRunResult extends ScheduledRunResult {
  /** False when no key is connected: the run asked nothing and wrote nothing. */
  connected: boolean;
  outcomes: StripeOutcome[];
  unattributedTransactions?: number;
  monitoringAvailable?: false;
  reason?: 'stripe_scope_incomplete';
}

export interface StripeOptions {
  nowMs?: number;
  timeZone?: string;
  fetchImpl?: typeof fetch;
  assets?: readonly string[];
  /** `config/integrations.json` as this fire read it; the compiled copy when absent. */
  laneRegister?: LaneRegister;
}

/** One site and the Stripe account its income is read from. */
export interface StripeTarget { asset: string; account: string }
type Target = StripeTarget;

/** Every site whose Subscriptions entry names a Stripe account and is not
 * declined there. */
export function stripeTargets(register: LaneRegister = LANE_REGISTER): Target[] {
  return stripeRevenueAssignments(register).sort((a, b) => a.asset.localeCompare(b.asset));
}

class StripeFailure extends Error {
  constructor(readonly code: string, message: string, readonly answer: { status?: number; requestId?: string } = {}) {
    super(message);
    this.name = 'StripeFailure';
  }
}

function failureFrom(answer: Exclude<StripeAnswer, { kind: 'ok' }>): StripeFailure {
  const { kind, ...evidence } = answer;
  if (kind === 'rate-limited') return new StripeFailure('stripe_rate_limit', 'Stripe asked Notice to slow down.', evidence);
  if (kind === 'refused') return new StripeFailure(`stripe_http_${answer.status}`, `Stripe refused the key (HTTP ${answer.status}).`, evidence);
  return new StripeFailure(`stripe_http_${answer.status}`, `Stripe answered HTTP ${answer.status}.`, evidence);
}

function stripeRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function stripeId(value: unknown, prefix: string): string | null {
  const id = typeof value === 'string' ? value : stripeRecord(value)?.id;
  return typeof id === 'string' && id.startsWith(prefix) && /^[a-zA-Z0-9_]+$/.test(id) ? id : null;
}

async function getStripeBody(apiKey: string, path: string, fetchImpl: typeof fetch): Promise<unknown> {
  const answer = await stripeGet(apiKey, path, fetchImpl);
  if (answer.kind !== 'ok') throw failureFrom(answer);
  return answer.body;
}

async function stripeAccount(apiKey: string, fetchImpl: typeof fetch) {
  const account = stripeRecord(await getStripeBody(apiKey, '/account', fetchImpl));
  const id = account?.id;
  if (typeof id !== 'string' || !STRIPE_ACCOUNT_ID.test(id)) {
    throw new StripeFailure('stripe_invalid_response', 'Stripe sent an unreadable account ID.');
  }
  const currency = account?.default_currency;
  return { id, currency: typeof currency === 'string' && /^[a-z]{3}$/i.test(currency) ? currency.toUpperCase() : null };
}

async function liveStripeBalance(apiKey: string, fetchImpl: typeof fetch): Promise<unknown> {
  const balance = await getStripeBody(apiKey, '/balance', fetchImpl);
  if (stripeRecord(balance)?.livemode !== true) {
    throw new StripeFailure('stripe_live_key_required', 'Use a live Stripe key to collect revenue.');
  }
  return balance;
}

/** A complete list, or an error before any of its rows are used. */
async function readStripeList(apiKey: string, path: string, params: Record<string, string>, fetchImpl: typeof fetch, account?: string): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  const query = new URLSearchParams({ ...params, limit: String(PAGE_LIMIT) });
  for (let page = 0; page < MAX_PAGES; page++) {
    const answer = await stripeGet(apiKey, `${path}?${query}`, fetchImpl, REQUEST_TIMEOUT_MS, account);
    if (answer.kind !== 'ok') throw failureFrom(answer);
    const body = stripeRecord(answer.body);
    if (!body || !Array.isArray(body.data) || typeof body.has_more !== 'boolean' || (body.has_more && body.data.length === 0)) {
      throw new StripeFailure('stripe_invalid_response', 'Stripe sent a list Notice could not read.');
    }
    for (const value of body.data) {
      const row = stripeRecord(value);
      const id = row?.id;
      if (!row || typeof id !== 'string' || id === '' || seen.has(id)) {
        throw new StripeFailure('stripe_invalid_response', 'Stripe repeated or omitted a list item ID.');
      }
      seen.add(id);
      rows.push(row);
      query.set('starting_after', id);
    }
    if (!body.has_more) return rows;
  }
  throw new StripeFailure('stripe_incomplete_window', 'Stripe returned more pages than one run can read.');
}

/** Every balance transaction created in [gte, lt), seconds since the epoch. */
async function readTransactions(apiKey: string, gte: number, lt: number, fetchImpl: typeof fetch, account?: string): Promise<BalanceTransaction[]> {
  const rows = await readStripeList(apiKey, '/balance_transactions', {
    'created[gte]': String(gte), 'created[lt]': String(lt),
  }, fetchImpl, account);
  return rows.map((value) => {
    const row = balanceTransaction(value);
    if (!row) throw new StripeFailure('stripe_invalid_response', 'Stripe sent a transaction Notice could not read.');
    return row;
  });
}

export async function discoverStripeProducts(apiKey: string, fetchImpl: typeof fetch) {
  let read: StripeBlockedRead['read'] = 'balance';
  try {
    await liveStripeBalance(apiKey, fetchImpl);
    read = 'account';
    const account = await stripeAccount(apiKey, fetchImpl);
    read = 'products';
    const products = await readStripeList(apiKey, '/products', {}, fetchImpl);
    const sites = products.map(({ id, name, active }) => {
      if (!stripeProductId(id) || typeof name !== 'string' || typeof active !== 'boolean') {
        throw new StripeFailure('stripe_invalid_response', 'Stripe sent a product Notice could not read.');
      }
      return { lane: STRIPE_LANE, ref: id, label: name, host: null, mapping: {}, ready: active };
    });
    return { ok: true, kind: 'account', stripeAccountId: account.id, sites } as const;
  } catch (error) {
    if (error instanceof StripeFailure && error.code === 'stripe_live_key_required') return { ok: false, reason: 'test-mode' } as const;
    const blockedRead: StripeBlockedRead = { read, ...(error instanceof StripeFailure ? error.answer : {}) };
    return { ok: false, reason: stripeRefused(error) ? 'refused' : 'unreachable', blockedRead } as const;
  }
}

function stripeRefused(error: unknown): error is StripeFailure {
  return error instanceof StripeFailure && (error.code === 'stripe_http_401' || error.code === 'stripe_http_403');
}

/** Each day's net revenue in `currency`, minor units, every day of the window
 * present (a day with no sale is 0). */
async function readSubscriptions(apiKey: string, fetchImpl: typeof fetch, account: string): Promise<unknown[]> {
  return readStripeList(apiKey, '/subscriptions', { status: 'all' }, fetchImpl, account);
}

function isSale(row: BalanceTransaction): boolean {
  return row.type === 'charge' || row.type === 'payment';
}

async function chargeFor(apiKey: string, row: BalanceTransaction, fetchImpl: typeof fetch) {
  const source = stripeRecord(row.source);
  const refundId = stripeId(row.source, 're_') ?? stripeId(row.source, 'pyr_');
  const refund = !isSale(row) && refundId
    ? source ?? stripeRecord(await getStripeBody(apiKey, `/refunds/${refundId}`, fetchImpl))
    : null;
  const charge = refund ? refund.charge : row.source;
  const id = stripeId(charge, 'ch_') ?? stripeId(charge, 'py_');
  if (!id) return null;
  return stripeRecord(charge) ?? stripeRecord(await getStripeBody(apiKey, `/charges/${id}`, fetchImpl));
}

function mappedAsset(products: StripeProductMapping['products'], ids: unknown[]): string | null {
  const first = ids[0];
  const asset = stripeProductId(first) && Object.hasOwn(products, first) ? products[first] : null;
  return asset && ids.every((id) => stripeProductId(id) && Object.hasOwn(products, id) && products[id] === asset) ? asset : null;
}

async function paymentAsset(apiKey: string, intent: string, products: StripeProductMapping['products'], fetchImpl: typeof fetch): Promise<string | null> {
  const sessions = await readStripeList(apiKey, '/checkout/sessions', { payment_intent: intent }, fetchImpl);
  if (sessions.length > 0) {
    if (sessions.length !== 1) return null;
    const id = stripeId(sessions[0], 'cs_');
    if (!id) throw new StripeFailure('stripe_invalid_response', 'Stripe sent an unreadable Checkout Session ID.');
    const lines = await readStripeList(apiKey, `/checkout/sessions/${id}/line_items`, {}, fetchImpl);
    return mappedAsset(products, lines.filter((line) => line.amount_total !== 0).map((line) => stripeRecord(line.price)?.product));
  }

  const payments = await readStripeList(apiKey, '/invoice_payments', {
    'payment[type]': 'payment_intent', 'payment[payment_intent]': intent, status: 'paid',
  }, fetchImpl);
  const invoices = [...new Set(payments.map((payment) => stripeId(payment.invoice, 'in_')))];
  if (invoices.length !== 1 || !invoices[0]) return null;
  const lines = await readStripeList(apiKey, `/invoices/${invoices[0]}/lines`, {}, fetchImpl);
  return mappedAsset(products, lines.filter((line) => line.amount !== 0)
    .map((line) => stripeRecord(stripeRecord(line.pricing)?.price_details)?.product));
}

type CollectionWindow = { from: number; until: number };

const dayStart = (date: string, clock: SourceClock) => calendarDayStart(date, clock.timeZone) / 1000;

function collectionThrough(nowMs: number, clock: SourceClock, timeZone: string): number {
  const localClock = { ...clock, timeZone };
  const providerThrough = dayStart(shiftDay(lastCompleteDay(nowMs, clock), 1), clock);
  const localThrough = dayStart(shiftDay(lastCompleteDay(nowMs, localClock), 1), localClock);
  return Math.max(providerThrough, localThrough);
}

function collectionWindow(until: number, held: number | null, clock: SourceClock): CollectionWindow | null {
  const lastDay = clockAt((until - 1) * 1000, clock.timeZone).date;
  const earliest = dayStart(stripeWindow(lastDay, null)!.start, clock);
  const from = Math.max(earliest, held ?? earliest);
  return from < until ? { from, until } : null;
}

function collectionDays(window: CollectionWindow, clock: SourceClock): string[] {
  return dayRange(clockAt(window.from * 1000, clock.timeZone).date,
    clockAt((window.until - 1) * 1000, clock.timeZone).date);
}

type StripeReceipt = {
  row: BalanceTransaction;
  day: string;
  asset: string | null;
  original: { id: string; day: string; currency: string } | null;
};

type StripeObservation = {
  asset: string;
  day: string;
  item: string;
  currency: string;
  net: number;
  sales: number;
  refunds: number;
  fees: number;
  payments: number;
  refundCount: number;
  occurredAt?: number;
  coveredFrom?: number;
  coveredUntil?: number;
};

const STRIPE_PRODUCT_DAY = 'products:daily';

async function stripeLedgerLock(tx: Transaction, account: string) {
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`noticeos.stripe-revenue:${tx.workspaceId}:${account}`]);
}

async function latestStripeThrough(tx: Transaction, account: string, clock: SourceClock): Promise<number | null> {
  const [held] = await tx.query<{ through: bigint | null }>(
    `SELECT MAX(EXTRACT(EPOCH FROM COALESCE(covered_until, (revenue_date + 1)::timestamp AT TIME ZONE $3)))::bigint AS through
       FROM noticeos.current_revenue
      WHERE source = $1 AND account_ref = $2 AND occurred_at IS NULL`, [STRIPE_REVENUE_SOURCE, account, clock.timeZone]);
  return held?.through == null ? null : Number(held.through);
}

function inWindow(row: BalanceTransaction, window: CollectionWindow): boolean {
  return row.created >= window.from && row.created < window.until && REVENUE_TYPES.has(row.type);
}

async function resolveProductReceipts(
  apiKey: string, window: CollectionWindow, clock: SourceClock, products: StripeProductMapping['products'], fetchImpl: typeof fetch,
): Promise<StripeReceipt[]> {
  const rows = await readTransactions(apiKey, window.from, window.until, fetchImpl);
  const receipts: StripeReceipt[] = [];
  const payments = new Map<string, string | null>();
  const hasMappings = Object.keys(products).length > 0;
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const row of rows) {
    if (!inWindow(row, window)) continue;
    const day = clockAt(row.created * 1000, clock.timeZone).date;
    if (!stripeId(row.id, 'txn_')) throw new StripeFailure('stripe_invalid_response', 'Stripe sent an unreadable balance transaction ID.');
    if (isSale(row) && !hasMappings) continue;
    const charge = await chargeFor(apiKey, row, fetchImpl);
    if (isSale(row)) {
      const intent = stripeId(charge?.payment_intent, 'pi_');
      if (intent && !payments.has(intent)) payments.set(intent, await paymentAsset(apiKey, intent, products, fetchImpl));
      receipts.push({ row, day, asset: intent ? payments.get(intent) ?? null : null, original: null });
    } else {
      const id = stripeId(charge?.balance_transaction, 'txn_');
      let original = null;
      if (id) {
        const payment = byId.get(id) ?? balanceTransaction(await getStripeBody(apiKey, `/balance_transactions/${id}`, fetchImpl));
        if (!payment || payment.id !== id || !isSale(payment)) {
          throw new StripeFailure('stripe_invalid_response', 'Stripe did not identify the original balance transaction for a refund.');
        }
        original = { id, day: clockAt(payment.created * 1000, clock.timeZone).date, currency: payment.currency };
      }
      receipts.push({ row, day, asset: null, original });
    }
  }
  return receipts;
}

async function writeReceipts(
  env: IngestEnv, account: string, targets: Target[], refundAnchor: string | null, receipts: StripeReceipt[],
  window: CollectionWindow, clock: SourceClock, defaultCurrency: string, runId: string, at: string,
  assets?: ReadonlySet<string>,
) {
  return env.STORE.write(async (tx) => {
    await stripeLedgerLock(tx, account);
    // A competing collection can finish while Stripe is being read.
    const held = await latestStripeThrough(tx, account, clock);
    const from = Math.max(window.from, held ?? window.from);
    if (from >= window.until) return null;

    const days = collectionDays({ from, until: window.until }, clock);
    const due = receipts.filter(({ row }) => row.created >= from);
    const assetIds = new Set(targets.map(({ asset }) => asset));
    const originalIds = due.flatMap(({ original }) => original ? [original.id] : []);
    const originalSales = await tx.query<{ item: string; asset: string }>(
      `SELECT item_ref AS item, asset_id AS asset FROM noticeos.current_revenue
        WHERE source = $1 AND account_ref = $2 AND item_ref = ANY($3::text[]) AND payment_count > 0`,
      [STRIPE_REVENUE_SOURCE, account, originalIds]);
    const assetsBySale = new Map(originalSales.map(({ item, asset }) => [item, asset]));
    for (const { row, asset } of due) {
      if (asset && assetIds.has(asset) && isSale(row)) assetsBySale.set(row.id, asset);
    }

    // A legacy observation covered the entire day. Match refunds to a recorded
    // sale day in the same account and currency when there is no item history.
    const legacyDays = [...new Set(due.flatMap(({ original }) => original && !assetsBySale.has(original.id) ? [original.day] : []))];
    const legacySales = await tx.query<{ day: string; currency: string; asset: string }>(
      `SELECT revenue_date::text AS day, currency, MIN(asset_id) AS asset
         FROM noticeos.current_revenue
        WHERE source = $1 AND account_ref = $2 AND item_ref IS NULL AND payment_count > 0
          AND revenue_date = ANY($3::date[])
        GROUP BY revenue_date, currency HAVING COUNT(*) = 1`,
      [STRIPE_REVENUE_SOURCE, account, legacyDays]);
    const assetsByLegacyDay = new Map(legacySales.map(({ day, currency, asset }) => [`${day}/${currency}`, asset]));
    const observations: StripeObservation[] = [];
    let unattributedTransactions = 0;
    for (const { row, day, asset, original } of due) {
      const sale = isSale(row);
      const earnedBy = asset && assetIds.has(asset) ? asset
        : original && (assetsBySale.get(original.id) ?? assetsByLegacyDay.get(`${original.day}/${original.currency}`));
      if (!earnedBy) {
        unattributedTransactions++;
        continue;
      }
      if (assets && !assets.has(earnedBy)) {
        throw new StripeFailure('stripe_scope_incomplete', 'The Stripe account includes a refund for a site with collection disabled.');
      }
      observations.push({
        asset: earnedBy, day, item: row.id, currency: row.currency, net: row.net,
        sales: sale ? row.amount : 0, refunds: sale ? 0 : -row.amount, fees: row.fee,
        payments: sale ? 1 : 0, refundCount: !sale && row.amount < 0 ? 1 : 0, occurredAt: row.created,
      });
    }

    const knownCurrencies = await tx.query<{ asset: string; currency: string }>(
      `SELECT DISTINCT asset_id AS asset, currency FROM noticeos.current_revenue
        WHERE source = $1 AND account_ref = $2 AND asset_id = ANY($3::text[])`,
      [STRIPE_REVENUE_SOURCE, account, [...assetIds]]);
    const currencies = new Map(targets.map(({ asset }) => [asset, new Set<string>()]));
    if (refundAnchor) currencies.set(refundAnchor, new Set());
    for (const { asset, currency } of observations) {
      if (!currencies.has(asset)) currencies.set(asset, new Set());
      currencies.get(asset)!.add(currency);
    }
    for (const { asset, currency } of knownCurrencies) currencies.get(asset)?.add(currency);
    const previous = await tx.query<{ asset: string; day: string; currency: string; from: bigint; until: bigint }>(
      `SELECT asset_id AS asset, revenue_date::text AS day, currency,
              EXTRACT(EPOCH FROM covered_from)::bigint AS "from", EXTRACT(EPOCH FROM covered_until)::bigint AS "until"
         FROM noticeos.current_revenue WHERE source = $1 AND account_ref = $2
          AND revenue_date = ANY($3::date[]) AND covered_from IS NOT NULL`, [STRIPE_REVENUE_SOURCE, account, days]);
    const prior = new Map(previous.map(row => [JSON.stringify([row.asset, row.day, row.currency]), row]));
    for (const [asset, collected] of currencies) {
      if (collected.size === 0) collected.add(defaultCurrency);
      for (const currency of collected) {
        for (const day of days) {
          const start = Math.max(from, dayStart(day, clock));
          const earlier = prior.get(JSON.stringify([asset, day, currency]));
          observations.push({
            asset, day, item: `${STRIPE_PRODUCT_DAY}:${currency}`, currency, net: 0,
            sales: 0, refunds: 0, fees: 0, payments: 0, refundCount: 0,
            coveredFrom: earlier && Number(earlier.until) === start ? Number(earlier.from) : start,
            coveredUntil: Math.min(window.until, dayStart(shiftDay(day, 1), clock)),
          });
        }
      }
    }
    await tx.execute(
      `INSERT INTO noticeos.revenue_observations (workspace_id, asset_id, source, account_ref, revenue_date, item_ref,
                                                 amount_minor, currency, run_ref, recorded_at, sales_minor, refunds_minor,
                                                 fees_minor, payment_count, refund_count, occurred_at, covered_from, covered_until)
       SELECT $1::uuid, asset, $2, $3, day, item, net, currency, $4, $5::timestamptz,
              sales, refunds, fees, payments, "refundCount",
              to_timestamp("occurredAt"), to_timestamp("coveredFrom"), to_timestamp("coveredUntil")
         FROM jsonb_to_recordset($6::jsonb) AS x(asset text, day date, item text, net bigint, currency char(3),
                sales bigint, refunds bigint, fees bigint, payments int, "refundCount" int,
                "occurredAt" bigint, "coveredFrom" bigint, "coveredUntil" bigint)`,
      [tx.workspaceId, STRIPE_REVENUE_SOURCE, account, runId, at, JSON.stringify(observations)]);
    return { days: days.length, unattributedTransactions };
  });
}

async function runStripeProducts(
  env: IngestEnv, mapping: StripeProductMapping, apiKey: string | undefined,
  resolved: Awaited<ReturnType<typeof resolveCredential>>, clock: SourceClock, until: number, at: string, fetchImpl: typeof fetch,
  assets?: readonly string[],
): Promise<StripeRunResult> {
  const skipped = (detail: string): StripeRunResult => ({ outcome: 'skipped', detail, connected: true, outcomes: [] });
  const allowed = assets ? new Set(assets) : undefined;
  const eligible = await env.STORE.read((tx) => tx.query<{ asset: string }>(
    `SELECT asset_id AS asset FROM noticeos.assets WHERE status <> 'retired' AND is_os = false`));
  const ids = new Set(eligible.map(({ asset }) => asset));
  const targets = stripeProductTargets(mapping).filter(({ asset }) => ids.has(asset));
  // An account has one recovery position. Advancing it without an active
  // mapped site would make that site's transactions unreachable.
  if (allowed && targets.some(({ asset }) => !allowed.has(asset))) {
    return { ...skipped('The Stripe account includes an active mapped site with collection disabled.'), reason: 'stripe_scope_incomplete' };
  }
  // With every mapping cleared, still reconcile refunds for sales already
  // recorded. One previously credited asset anchors the completed days.
  const refundAnchor = targets.length > 0 ? null : await env.STORE.read(async (tx) => {
    const [row] = await tx.query<{ asset: string }>(
      `SELECT asset_id AS asset FROM noticeos.current_revenue
        WHERE source = $1 AND account_ref = $2 AND payment_count > 0 AND ($3::text[] IS NULL OR asset_id=ANY($3::text[]))
        ORDER BY revenue_date DESC, observation_id DESC LIMIT 1`,
      [STRIPE_REVENUE_SOURCE, mapping.accountId, assets ?? null]);
    return row?.asset ?? null;
  });
  if (targets.length === 0 && refundAnchor === null) return skipped('No Stripe products or collected sales.');

  const held = await env.STORE.read((tx) => latestStripeThrough(tx, mapping.accountId, clock));
  const window = collectionWindow(until, held, clock);
  if (!window) return skipped('No Stripe day is due.');

  const health = await tryHealthConnection(env, 'stripe', resolved);
  const runId = crypto.randomUUID();
  let monitoringAvailable = health !== null;
  let failure: StripeFailure | null = null;
  let written = 0;
  let unattributedTransactions = 0;
  let keyAnswered = false;
  try {
    if (!apiKey) throw new StripeFailure('credential_unavailable', 'The saved Stripe key could not be read.');
    const account = await stripeAccount(apiKey, fetchImpl);
    keyAnswered = true;
    if (account.id !== mapping.accountId) {
      throw new StripeFailure('stripe_account_changed', 'The key belongs to a different Stripe account. Update product mappings in Integrations.');
    }
    const currencies = balanceCurrencies(await liveStripeBalance(apiKey, fetchImpl));
    const currency = account.currency ?? [...currencies].sort()[0];
    if (!currency) throw new StripeFailure('stripe_currency_config', 'Stripe sent no settlement currency.');

    const products = Object.fromEntries(Object.entries(mapping.products).filter(([, asset]) => ids.has(asset)));
    const receipts = await resolveProductReceipts(apiKey, window, clock, products, fetchImpl);
    const saved = await writeReceipts(env, mapping.accountId, targets, refundAnchor, receipts, window, clock, currency, runId, at, allowed);
    if (!saved) return skipped('No Stripe day is due.');
    written = saved.days;
    unattributedTransactions = saved.unattributedTransactions;
  } catch (error) {
    failure = error instanceof StripeFailure ? error : new StripeFailure('request_failed', 'Stripe revenue could not be collected.');
  }

  if (resolved.source === 'store' && (stripeRefused(failure) || keyAnswered)) {
    await recordCredentialOutcome(env, 'stripe', stripeRefused(failure)
      ? { ok: false, error: failure.message, at } : { ok: true, at });
  }
  const outcomes: StripeOutcome[] = [];
  for (const { asset, account } of targets) {
    if (!(await observeIntegration(env, health, {
      capability: STRIPE_REVENUE_CAPABILITY, asset, target: account, observedAt: at, attemptId: runId,
      ok: failure === null, ...(failure ? { code: failure.code } : {}),
    }))) monitoringAvailable = false;
    outcomes.push({ asset, account, status: failure ? 'failed' : 'collected',
      days: collectionDays(window, clock).length, written, errorCode: failure?.code ?? null });
  }

  return {
    outcome: failure ? 'failed' : 'ran',
    detail: failure ? (outcomes.length ? `${outcomes.length} Stripe collections failed. ${failure.message}` : failure.message) : (unattributedTransactions > 0
      ? `Stripe revenue collected. ${unattributedTransactions} transactions could not be assigned.`
      : 'Stripe revenue collected.'),
    connected: true,
    outcomes,
    unattributedTransactions,
    ...(failure?.code === 'stripe_scope_incomplete' ? { reason: 'stripe_scope_incomplete' as const } : {}),
    ...(monitoringAvailable ? {} : { monitoringAvailable: false as const }),
  };
}

/** Write each day whose current figure differs, one statement a day, in one
 * transaction, under the `stripe` source. Returns how many days were written. */
export async function persistStripeDays(env: Pick<IngestEnv, 'STORE'>, target: Target, days: Map<string, number>, currency: string, runId: string, at: string, breakdowns?: Map<string, SalesBreakdown>): Promise<number> {
  return env.STORE.write(async (tx) => {
    await stripeLedgerLock(tx, target.account);
    const [products] = await tx.query<{ day: string | null }>(
      `SELECT MAX(revenue_date)::text AS day FROM noticeos.current_revenue
        WHERE source = $1 AND account_ref = $2 AND item_ref LIKE $3`,
      [STRIPE_REVENUE_SOURCE, target.account, `${STRIPE_PRODUCT_DAY}:%`]);
    let written = 0;
    for (const [day, amountMinor] of days) {
      if (products?.day && day <= products.day) continue;
      const breakdown = breakdowns?.get(day);
      const rows = await tx.query<{ observation_id: string }>(
        `INSERT INTO noticeos.revenue_observations (workspace_id, asset_id, source, account_ref, revenue_date, amount_minor,
                                                    currency, run_ref, recorded_at, sales_minor, refunds_minor, fees_minor, payment_count, refund_count)
         SELECT $1::uuid, $2::text, $3::text, $4::text, $5::date, $6::bigint, $7::char(3), $8::text, $9::timestamptz, $10::bigint, $11::bigint, $12::bigint, $13::int, $14::int
          WHERE NOT EXISTS (SELECT 1 FROM noticeos.current_revenue
                             WHERE asset_id = $2::text AND source = $3::text AND account_ref = $4::text
                               AND revenue_date = $5::date AND item_ref IS NULL
                               AND amount_minor = $6::bigint AND currency = $7::char(3)
                               AND sales_minor IS NOT DISTINCT FROM $10::bigint AND refunds_minor IS NOT DISTINCT FROM $11::bigint
                               AND fees_minor IS NOT DISTINCT FROM $12::bigint AND payment_count IS NOT DISTINCT FROM $13::int
                               AND refund_count IS NOT DISTINCT FROM $14::int)
         RETURNING observation_id`,
        [tx.workspaceId, target.asset, STRIPE_REVENUE_SOURCE, target.account, day, amountMinor, currency, runId, at, breakdown?.salesMinor ?? null, breakdown?.refundsMinor ?? null, breakdown?.feesMinor ?? null, breakdown?.payments ?? null, breakdown?.refunds ?? null]);
      written += rows.length;
    }
    return written;
  });
}

/**
 * Collect every completed day each mapped site is missing. No key connected
 * is no work, not a failure; a refused key stops the run, since every site
 * shares it. The answer is the scheduled job's, recorded with its run.
 */
export async function runStripeRevenue(env: IngestEnv, options: StripeOptions = {}): Promise<StripeRunResult> {
  const nowMs = options.nowMs ?? Date.now();
  const at = new Date(nowMs).toISOString();
  const fetchImpl = options.fetchImpl ?? fetch;
  const resolved = await resolveCredential(env, 'stripe');
  const apiKey = resolved.fields[STRIPE_KEY_FIELD];
  if (!apiKey && !(await credentialConnected(env, 'stripe', resolved))) {
    console.log(JSON.stringify({ event: 'stripe_not_connected' }));
    return { outcome: 'skipped', detail: 'Stripe is not connected.', connected: false, outcomes: [] };
  }
  const register = options.laneRegister ?? LANE_REGISTER;
  const mapping = readStripeProductMapping(register.stripeProducts);
  if (register.stripeProducts != null && !mapping) {
    return { outcome: 'failed', detail: 'Stripe product mappings could not be read.', connected: true, outcomes: [] };
  }
  const targets = mapping ? stripeProductTargets(mapping) : stripeTargets(register);
  const scope = options.assets;
  if (!mapping && scope && targets.some(({ asset }) => !scope.includes(asset))) {
    return { outcome: 'skipped', detail: 'The Stripe account includes a mapped site with collection disabled.',
      reason: 'stripe_scope_incomplete', connected: true, outcomes: [] };
  }
  if (resolved.source === 'demo' || (!mapping && targets.length === 0)) {
    return { outcome: 'skipped', detail: 'No products are assigned to Stripe.', connected: true, outcomes: [] };
  }
  // An archived site's account is not read. The shared-account check below
  // still counts it, so its sales are never credited to another site; the
  // product path leaves archived sites out in its own query.
  if (!mapping && (await withoutArchived(env.STORE, targets, (target) => target.asset)).length === 0) {
    return { outcome: 'skipped', detail: 'The site assigned to Stripe is archived.', connected: true, outcomes: [] };
  }
  const [clock] = await env.STORE.read((tx) => tx.query<SourceClock & { paymentTimes: boolean }>(
    `SELECT time_zone AS "timeZone", ready_after_minute AS "readyAfterMinute",
            EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'noticeos.current_revenue'::regclass
              AND attname = 'occurred_at' AND NOT attisdropped) AS "paymentTimes"
       FROM noticeos_ref.revenue_sources WHERE source = $1`, [STRIPE_REVENUE_SOURCE]));
  if (!clock) throw new Error(`The store names no revenue source ${STRIPE_REVENUE_SOURCE}; apply its migration.`);
  if (!clock.paymentTimes) {
    return { outcome: 'failed', detail: 'Apply the Stripe payment times migration to collect revenue.', connected: true, outcomes: [] };
  }
  const until = collectionThrough(nowMs, clock, options.timeZone ?? clock.timeZone);

  if (mapping) return runStripeProducts(env, mapping, apiKey, resolved, clock, until, at, fetchImpl, options.assets);

  const health = await tryHealthConnection(env, 'stripe', resolved);
  let monitoringAvailable = health !== null;
  const outcomes: StripeOutcome[] = [];
  const observe = async (target: Target, ok: boolean, attemptId: string, code?: string) => {
    const recorded = await observeIntegration(env, health, {
      capability: STRIPE_REVENUE_CAPABILITY, asset: target.asset, target: target.account, observedAt: at, attemptId, ok, code,
    });
    if (!recorded) monitoringAvailable = false;
  };
  const fail = async (target: Target, failure: StripeFailure, days = 0) => {
    outcomes.push({ asset: target.asset, account: target.account, status: 'failed', days, written: 0, errorCode: failure.code });
    await observe(target, false, crypto.randomUUID(), failure.code);
  };

  let refused: StripeFailure | null = null;
  let keyAnswered = false;
  if (targets.length > 1) {
    // One key reads one account: two sites naming it would each be credited
    // with the other's sales.
    for (const target of targets) await fail(target, new StripeFailure('stripe_mapping_shared', 'More than one product names a Stripe account; one key reads one account.'));
  } else {
    const target = targets[0]!;
    // Receipts already filed under this account stay with their original asset.
    // Changing the assignment must not collect those days a second time.
    const held = await env.STORE.read((tx) => latestStripeThrough(tx, target.account, clock));
    const window = collectionWindow(until, held, clock);
    const [lastSnapshot] = await env.STORE.read((tx) => tx.query<{ at: string | null }>(
      `SELECT MAX(observed_at AT TIME ZONE 'UTC')::date::text AS at FROM noticeos.stripe_subscription_snapshots WHERE asset_id = $1 AND account_ref = $2`, [target.asset, target.account]));
    const subscriptionsDue = !lastSnapshot?.at || lastSnapshot.at.slice(0, 10) < at.slice(0, 10);
    if (window === null && !subscriptionsDue) return { outcome: 'skipped', detail: 'No Stripe day is due.', connected: true, outcomes: [] };
    const days = window ? collectionDays(window, clock).length : 0;
    try {
      // Connected, but the stored key could not be opened.
      if (!apiKey) throw new StripeFailure('credential_unavailable', 'The saved Stripe key could not be read.');
      const balance = await stripeGet(apiKey, '/balance', fetchImpl, REQUEST_TIMEOUT_MS, target.account);
      if (balance.kind !== 'ok') throw failureFrom(balance);
      keyAnswered = true;
      const currencies = [...balanceCurrencies(balance.body)];
      if (currencies.length !== 1) {
        throw new StripeFailure('stripe_currency_config', 'Notice needs a Stripe account with a single currency.');
      }
      const currency = currencies[0]!;
      let written = 0;
      const runId = crypto.randomUUID();
      if (window) {
        const rows = await readTransactions(apiKey, window.from, window.until, fetchImpl, target.account);
        const receipts = rows.filter(row => row.currency === currency && inWindow(row, window))
          .map(row => ({ row, day: clockAt(row.created * 1000, clock.timeZone).date, asset: target.asset, original: null }));
        const saved = await writeReceipts(env, target.account, targets, null, receipts, window, clock, currency, runId, at);
        written = saved?.days ?? 0;
        await observe(target, true, runId);
      }
      const outcome: StripeOutcome = { asset: target.asset, account: target.account, status: 'collected', days, written, errorCode: null };
      outcomes.push(outcome);
      if (subscriptionsDue) {
        let errorCode: string | undefined;
        try {
          const rows = await readSubscriptions(apiKey, fetchImpl, target.account);
          let snapshot: ReturnType<typeof subscriptionSnapshot>;
          try { snapshot = subscriptionSnapshot(rows, currency); }
          catch { throw new StripeFailure('stripe_invalid_response', 'Stripe sent an unreadable subscription.'); }
          await env.STORE.write((tx) => tx.execute(
            `INSERT INTO noticeos.stripe_subscription_snapshots (workspace_id, asset_id, account_ref, observed_at, snapshot)
             VALUES ($1::uuid, $2, $3, $4::timestamptz, $5::jsonb)`,
            [tx.workspaceId, target.asset, target.account, at, JSON.stringify(stripeSnapshotRecord(snapshot, at))]));
          outcome.subscriptionStatus = 'collected';
        } catch (error) {
          const failure = error instanceof StripeFailure ? error : new StripeFailure('request_failed', 'The Stripe subscription report could not be collected.');
          errorCode = failure.code;
          outcome.subscriptionStatus = 'failed'; outcome.subscriptionErrorCode = errorCode;
        }
        if (!(await observeIntegration(env, health, { capability: 'stripe-subscriptions', asset: target.asset, target: target.account,
          observedAt: at, attemptId: crypto.randomUUID(), ok: errorCode === undefined, ...(errorCode ? { code: errorCode } : {}) }))) monitoringAvailable = false;
      }
    } catch (error) {
      const failure = error instanceof StripeFailure ? error : new StripeFailure('request_failed', 'Stripe could not be reached.');
      if (failure.code === 'stripe_http_401' || failure.code === 'stripe_http_403') refused = failure;
      else if (failure.code.startsWith('stripe_')) keyAnswered = true;
      await fail(target, failure, days);
    }
  }

  // The key's own verdict: refused, or answered at least once.
  if (resolved.source === 'store' && (refused !== null || keyAnswered)) {
    await recordCredentialOutcome(env, 'stripe', refused !== null ? { ok: false, error: refused.message, at } : { ok: true, at });
  }
  const collected = outcomes.filter((outcome) => outcome.status === 'collected' && outcome.subscriptionStatus !== 'failed').length;
  const failed = outcomes.length - collected;
  console.log(JSON.stringify({
    event: 'stripe_complete',
    attempted: outcomes.length,
    collected,
    failed,
    errors: outcomes.filter((outcome) => outcome.status === 'failed' || outcome.subscriptionStatus === 'failed').map(({ asset, errorCode, subscriptionErrorCode }) => ({ asset, errorCode: subscriptionErrorCode ?? errorCode })),
  }));
  return {
    outcome: failed > 0 ? 'failed' : 'ran',
    detail: failed > 0 ? `${failed} Stripe collections failed; ${collected} completed.` : `${collected} Stripe collections completed.`,
    connected: true,
    outcomes,
    ...(monitoringAvailable ? {} : { monitoringAvailable: false as const }),
  };
}
