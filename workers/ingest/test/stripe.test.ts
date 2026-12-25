// Stripe is stubbed. The collector writes receipts and coverage to disposable Postgres.

import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { STRIPE_REVENUE_SOURCE } from '@noticeos/contract/revenue-sources';
import { putCredential } from '../src/credentials.js';
import { probeCredential } from '../src/credential-probes.js';
import type { LaneRegister } from '../src/lane-mapping.js';
import { STRIPE_WINDOW_DAYS, discoverStripeProducts, lastCompleteDay, persistStripeDays, runStripeRevenue, stripeWindow } from '../src/stripe.js';
import { archiveAsset, credentialVerdict, pgCount, pgRows, reset, storedHealthStates } from './helpers.js';

const NOW = Date.parse('2026-09-09T13:10:00Z');
const DAY_MS = 86_400_000;
const KEY = 'rk_test_synthetic-stripe-key';
const ASSET = 'meadow.example';
const OTHER = 'northwind.example';
const ACCOUNT = 'acct_1Synthetic';
const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);

function register(cells: Record<string, Record<string, unknown>> = { [ASSET]: { stripeAccountId: ACCOUNT } }): LaneRegister {
  return { assets: Object.fromEntries(Object.entries(cells).map(([asset, cell]) => [asset, { subscriptions: { status: 'live', since: '2026-09-01', ...cell } }])) };
}

/** Balance transactions as Stripe lists them, newest first. */
const TRANSACTIONS = [
  { id: 'txn_08', type: 'charge', net: 990, currency: 'usd', created: at('2026-09-08T00:00:00Z') },
  { id: 'txn_07r', type: 'refund', net: -2000, currency: 'usd', created: at('2026-09-07T23:59:59Z') },
  { id: 'txn_07fee', type: 'stripe_fee', net: -500, currency: 'usd', created: at('2026-09-07T20:00:00Z') },
  { id: 'txn_07out', type: 'payout', net: -50000, currency: 'usd', created: at('2026-09-07T18:00:00Z') },
  { id: 'txn_07eur', type: 'charge', net: 7000, currency: 'eur', created: at('2026-09-07T12:00:00Z') },
  { id: 'txn_07p', type: 'payment', net: 1000, currency: 'usd', created: at('2026-09-07T11:00:00Z') },
  { id: 'txn_07c', type: 'charge', net: 4610, currency: 'usd', created: at('2026-09-07T10:00:00Z') },
  // The payment before the first collection window.
  { id: 'txn_before', type: 'charge', net: 123456, currency: 'usd', created: at('2026-08-04T23:00:00Z') },
].map((row) => ({ ...row, amount: row.net > 0 ? row.net + 30 : row.net, fee: row.net > 0 ? 30 : 0 }));

interface StripeCall { path: string; params: URLSearchParams; authorization: string | null; account: string | null }

/** Stripe, two transactions a page. */
function stripe(options: { status?: number; currencies?: string[]; transactions?: typeof TRANSACTIONS; subscriptions?: unknown[]; subscriptionStatus?: number } = {}) {
  const calls: StripeCall[] = [];
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== 'https://api.stripe.com') throw new Error(`unexpected fetch: ${url.origin}`);
    calls.push({ path: url.pathname, params: url.searchParams, authorization: new Headers(init?.headers).get('authorization'), account: new Headers(init?.headers).get('stripe-account') });
    if (options.status) return Response.json({ error: { type: 'invalid_request_error', message: 'Invalid API Key provided' } }, { status: options.status });
    if (url.pathname === '/v1/balance') {
      return Response.json({ object: 'balance', available: (options.currencies ?? ['usd']).map((currency) => ({ amount: 100, currency })), pending: [] });
    }
    if (url.pathname === '/v1/subscriptions') {
      if (options.subscriptionStatus) return Response.json({}, { status: options.subscriptionStatus });
      const all = options.subscriptions ?? [];
      const after = url.searchParams.get('starting_after');
      const from = after === null ? 0 : all.findIndex((row) => (row as { id: string }).id === after) + 1;
      return Response.json({ data: all.slice(from, from + 2), has_more: from + 2 < all.length });
    }
    if (url.pathname === '/v1/balance_transactions') {
      const gte = Number(url.searchParams.get('created[gte]'));
      const lt = Number(url.searchParams.get('created[lt]'));
      const all = (options.transactions ?? TRANSACTIONS).filter((row) => row.created >= gte && row.created < lt);
      const after = url.searchParams.get('starting_after');
      const from = after === null ? 0 : all.findIndex((row) => row.id === after) + 1;
      const data = all.slice(from, from + 2);
      return Response.json({ object: 'list', data, has_more: from + 2 < all.length });
    }
    return new Response('{}', { status: 404 });
  });
  return { fetchImpl, calls };
}

async function connect(): Promise<void> {
  expect(await putCredential(env, { provider: 'stripe', fields: { STRIPE_API_KEY: KEY } })).toMatchObject({ ok: true });
}

async function stored(): Promise<{ day: string; amount: number; currency: string; account: string }[]> {
  const rows = await pgRows<{ day: string; amount: string; currency: string; account: string }>(
    `SELECT revenue_date::text AS day, SUM(amount_minor)::text AS amount, currency, account_ref AS account
       FROM noticeos.current_revenue WHERE source = $1 GROUP BY revenue_date, currency, account_ref ORDER BY revenue_date`, [STRIPE_REVENUE_SOURCE]);
  return rows.map((row) => ({ ...row, amount: Number(row.amount) }));
}

beforeEach(async () => {
  await reset();
  vi.restoreAllMocks();
});

describe('the Stripe window', () => {
  it('counts a day complete from the minute its vocabulary row names, on that row’s clock', () => {
    const clock = { timeZone: 'UTC', readyAfterMinute: 60 };
    expect(lastCompleteDay(Date.parse('2026-09-09T00:59:00Z'), clock)).toBe('2026-09-07');
    expect(lastCompleteDay(Date.parse('2026-09-09T01:00:00Z'), clock)).toBe('2026-09-08');
  });

  it('reads one window back on a first run, from the day after the newest held day after that, and never more than one window', () => {
    expect(stripeWindow('2026-09-08', null)).toEqual({ start: '2026-08-05', end: '2026-09-08' });
    expect(stripeWindow('2026-09-08', '2026-09-05')).toEqual({ start: '2026-09-06', end: '2026-09-08' });
    expect(stripeWindow('2026-09-08', '2026-09-08')).toBeNull();
    expect(stripeWindow('2026-09-08', '2026-01-01')).toEqual({ start: '2026-08-05', end: '2026-09-08' });
  });
});

describe('runStripeRevenue', () => {
  it('sums completed days’ net sales and refunds in minor units', async () => {
    await connect();
    const { fetchImpl, calls } = stripe();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const result = await runStripeRevenue(env, { fetchImpl, nowMs: NOW, laneRegister: register() });

    expect(result).toMatchObject({ outcome: 'ran', connected: true });
    expect(result.outcomes).toEqual([{ asset: ASSET, account: ACCOUNT, status: 'collected', days: STRIPE_WINDOW_DAYS, written: STRIPE_WINDOW_DAYS, errorCode: null, subscriptionStatus: 'collected' }]);
    const days = await stored();
    expect(days).toHaveLength(STRIPE_WINDOW_DAYS);
    expect(days[0]).toEqual({ day: '2026-08-05', amount: 0, currency: 'USD', account: ACCOUNT });
    // Charges and payments less the refund; fees, payouts and another
    // currency's sale are not revenue in this account's currency.
    expect(days.find((day) => day.day === '2026-09-07')).toMatchObject({ amount: 4610 + 1000 - 2000 });
    expect(days.at(-1)).toMatchObject({ day: '2026-09-08', amount: 990 });
    expect(days.reduce((sum, day) => sum + day.amount, 0)).toBe(3610 + 990);
    // The key travels in the header only, pages follow Stripe's cursor, and
    // the declared interval is sent as a half-open range.
    expect(calls.every((call) => call.authorization === `Bearer ${KEY}`)).toBe(true);
    expect(calls.some((call) => call.params.toString().includes(KEY))).toBe(false);
    const lists = calls.filter((call) => call.path === '/v1/balance_transactions');
    expect(lists.length).toBeGreaterThan(1);
    expect(lists[0]!.params.get('created[gte]')).toBe(String(at('2026-08-05T00:00:00Z')));
    expect(lists[0]!.params.get('created[lt]')).toBe(String(at('2026-09-09T00:00:00Z')));
    // Evidence: the site's collection, and the key's verdict.
    expect((await storedHealthStates()).find((row) => row.capability === 'stripe-revenue')).toMatchObject({ asset: ASSET, outcome: 'success' });
    expect((await credentialVerdict('stripe'))?.lastError).toBeNull();
    // No key and no amount reaches the log.
    const lines = JSON.stringify(log.mock.calls);
    expect(lines).not.toContain(KEY);
    expect(lines).not.toContain('3610');
    expect(lines).not.toContain('990');
  });

  it('asks Stripe nothing and writes nothing again once every completed day is held', async () => {
    await connect();
    const first = stripe();
    await runStripeRevenue(env, { fetchImpl: first.fetchImpl, nowMs: NOW, laneRegister: register() });
    const before = await pgCount('SELECT count(*) AS n FROM noticeos.revenue_observations');

    const again = stripe();
    const result = await runStripeRevenue(env, { fetchImpl: again.fetchImpl, nowMs: NOW + 3_600_000, laneRegister: register() });

    expect(result).toMatchObject({ outcome: 'skipped' });
    expect(again.calls).toHaveLength(0);
    expect(await pgCount('SELECT count(*) AS n FROM noticeos.revenue_observations')).toBe(before);

    // The next day reads that day alone and writes one row.
    const next = stripe();
    const tomorrow = await runStripeRevenue(env, { fetchImpl: next.fetchImpl, nowMs: NOW + DAY_MS, laneRegister: register() });
    expect(tomorrow.outcomes[0]).toMatchObject({ status: 'collected', days: 1, written: 1 });
    expect(await pgCount('SELECT count(*) AS n FROM noticeos.revenue_observations')).toBe(before + 1);
  });

  it('records "not connected" and asks nothing when no key is connected', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { fetchImpl, calls } = stripe();

    const result = await runStripeRevenue(env, { fetchImpl, nowMs: NOW, laneRegister: register() });

    expect(result).toMatchObject({ outcome: 'skipped', connected: false, outcomes: [] });
    expect(calls).toHaveLength(0);
    expect(await stored()).toEqual([]);
    expect(log.mock.calls.map(([line]) => String(line))).toContain(JSON.stringify({ event: 'stripe_not_connected' }));
  });

  it('assigns new receipts after a move without collecting the same Stripe days twice', async () => {
    await connect();
    const first = stripe();
    await runStripeRevenue(env, { fetchImpl: first.fetchImpl, nowMs: NOW, laneRegister: register() });

    const newAsset = 'northwind.example';
    const next = stripe();
    const result = await runStripeRevenue(env, {
      fetchImpl: next.fetchImpl, nowMs: NOW + DAY_MS,
      laneRegister: register({ [newAsset]: { stripeAccountId: ACCOUNT } }),
    });

    expect(result.outcomes[0]).toMatchObject({ asset: newAsset, status: 'collected', days: 1, written: 1 });
    expect(await pgRows(`SELECT asset_id AS asset, COUNT(DISTINCT revenue_date)::int AS days FROM noticeos.current_revenue
      WHERE source = $1 GROUP BY asset_id ORDER BY asset_id`, [STRIPE_REVENUE_SOURCE]))
      .toEqual([{ asset: ASSET, days: STRIPE_WINDOW_DAYS }, { asset: newAsset, days: 1 }]);
  });

  it('stops at a refused key: nothing is stored, the card shows why, and the key is not shown', async () => {
    await connect();
    const { fetchImpl, calls } = stripe({ status: 401 });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const result = await runStripeRevenue(env, { fetchImpl, nowMs: NOW, laneRegister: register() });

    expect(calls).toHaveLength(1);
    expect(result.outcome).toBe('failed');
    expect(result.outcomes.map((outcome) => outcome.errorCode)).toEqual(['stripe_http_401']);
    expect(await stored()).toEqual([]);
    expect((await credentialVerdict('stripe'))?.lastError).not.toBeNull();
    expect((await storedHealthStates()).find((row) => row.capability === 'stripe-revenue')).toMatchObject({ outcome: 'failure', failure_kind: 'access' });
    expect(JSON.stringify(log.mock.calls)).not.toContain(KEY);
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it('collects for no asset while two name a Stripe account, since one key reads one account', async () => {
    await connect();
    const { fetchImpl, calls } = stripe();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const result = await runStripeRevenue(env, {
      fetchImpl, nowMs: NOW,
      laneRegister: register({ [ASSET]: { stripeAccountId: ACCOUNT }, 'northwind.example': { stripeAccountId: 'acct_2Synthetic' } }),
    });

    expect(calls).toHaveLength(0);
    expect(result.outcomes.map((outcome) => [outcome.asset, outcome.errorCode])).toEqual([
      [ASSET, 'stripe_mapping_shared'], ['northwind.example', 'stripe_mapping_shared'],
    ]);
    expect(await stored()).toEqual([]);
  });

  it('asks Stripe nothing for an archived site, and still counts it against a shared account', async () => {
    await connect();
    const restore = await archiveAsset(ASSET);
    onTestFinished(restore);
    const archived = stripe();
    const skipped = await runStripeRevenue(env, { fetchImpl: archived.fetchImpl, nowMs: NOW, laneRegister: register() });
    expect(skipped).toMatchObject({ outcome: 'skipped', detail: 'The site assigned to Stripe is archived.' });
    expect(archived.calls).toHaveLength(0);
    expect(await stored()).toEqual([]);

    // An archived site still holding the account keeps another site from being
    // credited with its sales.
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const shared = stripe();
    const result = await runStripeRevenue(env, { fetchImpl: shared.fetchImpl, nowMs: NOW,
      laneRegister: register({ [ASSET]: { stripeAccountId: ACCOUNT }, [OTHER]: { stripeAccountId: ACCOUNT } }) });
    expect(shared.calls).toHaveLength(0);
    expect(result.outcomes.map((outcome) => outcome.errorCode)).toEqual(['stripe_mapping_shared', 'stripe_mapping_shared']);

    await restore();
    const active = stripe();
    expect((await runStripeRevenue(env, { fetchImpl: active.fetchImpl, nowMs: NOW, laneRegister: register() })).outcome).toBe('ran');
    expect(active.calls.length).toBeGreaterThan(0);
  });

  it('skips an asset whose Subscriptions entry is declined, and records one currency only', async () => {
    await connect();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const declined = stripe();
    const skipped = await runStripeRevenue(env, { fetchImpl: declined.fetchImpl, nowMs: NOW, laneRegister: register({ [ASSET]: { stripeAccountId: ACCOUNT, status: 'skipped', note: 'REASON: not used' } }) });
    expect(skipped).toMatchObject({ outcome: 'skipped', outcomes: [] });
    expect(declined.calls).toHaveLength(0);

    const mixed = stripe({ currencies: ['usd', 'eur'] });
    const result = await runStripeRevenue(env, { fetchImpl: mixed.fetchImpl, nowMs: NOW, laneRegister: register() });
    expect(result.outcomes.map((outcome) => outcome.errorCode)).toEqual(['stripe_currency_config']);
    expect(await stored()).toEqual([]);
  });

  it('preserves cash when subscription permission is missing, then retries only subscriptions', async () => {
    await connect();
    const first = stripe({ subscriptionStatus: 403 });
    const result = await runStripeRevenue(env, { fetchImpl: first.fetchImpl, nowMs: NOW, laneRegister: register() });
    expect(result.outcome).toBe('failed');
    expect(result.outcomes[0]).toMatchObject({ status: 'collected', subscriptionStatus: 'failed', subscriptionErrorCode: 'stripe_http_403' });
    expect(await stored()).toHaveLength(35);
    expect(await pgCount('SELECT count(*) AS n FROM noticeos.stripe_subscription_snapshots')).toBe(0);
    expect((await credentialVerdict('stripe'))?.lastError).toBeNull();
    expect((await storedHealthStates()).find(row => row.capability === 'stripe-subscriptions')).toMatchObject({ outcome: 'failure' });
    const retry = stripe();
    expect((await runStripeRevenue(env, { fetchImpl: retry.fetchImpl, nowMs: NOW + 3_600_000, laneRegister: register() })).outcome).toBe('ran');
    expect(retry.calls.map(call => call.path)).toEqual(['/v1/balance', '/v1/subscriptions']);
    expect(retry.calls.every(call => call.account === ACCOUNT)).toBe(true);
  });

  it('retains a reconciled composition, paginates subscriptions, and stores only required subscription facts', async () => {
    await connect();
    const subscriptions = [1, 2, 3].map(index => ({ id: `sub_${index}`, customer: `cus_${index}`, status: 'active',
      metadata: { secret_note: 'provider-private-data' }, items: { has_more: false, data: [{ quantity: 1,
        price: { currency: 'usd', unit_amount: 1000, tax_behavior: 'exclusive', billing_scheme: 'per_unit', recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' } } }] } }));
    const mock = stripe({ subscriptions });
    const result = await runStripeRevenue(env, { fetchImpl: mock.fetchImpl, nowMs: NOW, laneRegister: register() });
    expect(result.outcome).toBe('ran');
    expect(mock.calls.filter(call => call.path === '/v1/subscriptions')).toHaveLength(2);
    const [row] = await pgRows<{ sales: string; refunds: string; fees: string; payments: number }>(
      `SELECT SUM(sales_minor)::text AS sales, SUM(refunds_minor)::text AS refunds, SUM(fees_minor)::text AS fees, SUM(payment_count)::int AS payments
       FROM noticeos.current_revenue WHERE source = 'stripe' AND revenue_date = '2026-09-07'`);
    expect(row).toEqual({ sales: '5670', refunds: '2000', fees: '60', payments: 2 });
    const [held] = await pgRows<{ snapshot: string }>('SELECT snapshot::text AS snapshot FROM noticeos.stripe_subscription_snapshots');
    expect(JSON.parse(held!.snapshot).customers).toHaveLength(3);
    expect(JSON.stringify(held)).not.toContain('provider-private-data');
  });

  it('does not store a malformed or duplicated subscription list as a zero report', async () => {
    await connect();
    const mock = stripe({ subscriptions: [{ id: 'sub_one', status: 'unknown' }] });
    const result = await runStripeRevenue(env, { fetchImpl: mock.fetchImpl, nowMs: NOW, laneRegister: register() });
    expect(result.outcomes[0]).toMatchObject({ status: 'collected', subscriptionErrorCode: 'stripe_invalid_response' });
    expect(await pgCount('SELECT count(*) AS n FROM noticeos.stripe_subscription_snapshots')).toBe(0);
  });

  it('tests a key with one read of the balance', async () => {
    await connect();
    const { fetchImpl, calls } = stripe();
    const probe = await probeCredential(env, 'stripe', { fetchImpl });
    expect(probe.ok).toBe(true);
    expect(calls.map((call) => call.path)).toEqual(['/v1/balance']);
  });
});


function productRegister(products: Record<string, string> = { prod_tip: ASSET, prod_support: OTHER }): LaneRegister {
  return { ...register(), stripeProducts: { accountId: ACCOUNT, products } };
}

function productStripe(rows: unknown[], options: { account?: string; failCheckout?: boolean; sandbox?: boolean } = {}) {
  const calls: StripeCall[] = [];
  const list = (data: unknown[]) => Response.json({ data, has_more: false });
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== 'https://api.stripe.com') throw new Error('Unexpected external request');
    const headers = new Headers(init?.headers);
    calls.push({ path: url.pathname, params: url.searchParams, authorization: headers.get('authorization'), account: headers.get('stripe-account') });
    if (url.pathname === '/v1/account') return Response.json({ id: options.account ?? ACCOUNT });
    if (url.pathname === '/v1/balance') return Response.json({ livemode: !options.sandbox, available: [{ currency: 'usd', amount: 0 }], pending: [] });
    if (url.pathname === '/v1/balance_transactions') return list(rows);
    if (url.pathname === '/v1/balance_transactions/txn_tip') return Response.json(productSale('tip', 1020));
    if (url.pathname === '/v1/refunds/re_partial') return Response.json({ id: 're_partial', charge: 'ch_tip' });
    if (url.pathname === '/v1/charges/ch_tip') return Response.json(productSale('tip', 500).source);
    if (url.pathname === '/v1/products') return url.searchParams.has('starting_after')
      ? list([{ id: 'prod_support', name: 'Support', active: false }])
      : Response.json({ data: [{ id: 'prod_tip', name: 'Tips', active: true }], has_more: true });
    if (url.pathname === '/v1/checkout/sessions') {
      if (options.failCheckout) return new Response(null, { status: 403 });
      const intent = url.searchParams.get('payment_intent');
      return intent === 'pi_invoice' || intent === 'pi_direct' ? list([]) : list([{ id: intent?.replace('pi_', 'cs_') }]);
    }
    if (url.pathname === '/v1/invoice_payments') {
      if (url.searchParams.get('payment[type]') !== 'payment_intent') return new Response(null, { status: 400 });
      return url.searchParams.get('payment[payment_intent]') === 'pi_invoice'
        ? list([{ id: 'inpay_fixture', invoice: 'in_support' }]) : list([]);
    }
    if (url.pathname === '/v1/invoices/in_support/lines') {
      return list([{ id: 'il_support', amount: 900, pricing: { price_details: { product: 'prod_support' } } }]);
    }
    const products: Record<string, string[]> = {
      '/v1/checkout/sessions/cs_tip/line_items': ['prod_tip'],
      '/v1/checkout/sessions/cs_new_tip/line_items': ['prod_tip'],
      '/v1/checkout/sessions/cs_mixed/line_items': ['prod_tip', 'prod_support'],
      '/v1/checkout/sessions/cs_unmapped/line_items': ['prod_tip', 'prod_unknown'],
    };
    if (products[url.pathname]) return list(products[url.pathname]!.map((product, i) => ({
      id: `li_${i}`, price: { product }, amount_total: 500,
    })));
    return new Response(null, { status: 404 });
  });
  return { fetchImpl, calls };
}

function productSale(name: string, amount: number, day = '2026-09-08') {
  const created = at(`${day}T10:00:00Z`);
  return {
    id: `txn_${name}`, type: 'charge', amount, fee: 30, net: amount - 30, currency: 'usd', created,
    source: { id: `ch_${name}`, balance_transaction: `txn_${name}`, payment_intent: `pi_${name}`, created },
  };
}

function productRefund(sale: ReturnType<typeof productSale>, amount: number, day: string, name = 'partial') {
  return {
    id: `txn_${name}`, type: 'refund', amount: -amount, fee: 0, net: -amount, currency: 'usd',
    created: at(`${day}T11:00:00Z`), source: { id: `re_${name}`, charge: sale.source },
  };
}

const receiptRows = () => pgRows<{ asset: string; day: string; item: string; net: number; payment: number; refund: number }>(
  `SELECT asset_id AS asset, revenue_date::text AS day, item_ref AS item,
          amount_minor::int AS net, payment_count AS payment, refund_count AS refund
     FROM noticeos.current_revenue WHERE source = 'stripe' AND item_ref LIKE 'txn_%' ORDER BY day, item`);

describe('Stripe product mappings', () => {
  it('collects the active Stripe mapping when a retired site still has a product mapping', async () => {
    await connect();
    const [prior] = await pgRows<{ status: string }>(`SELECT status FROM noticeos.assets WHERE asset_id=$1`, [OTHER]);
    const status = (value: string) => env.STORE.write(tx => tx.execute(`UPDATE noticeos.assets SET status=$1 WHERE asset_id=$2`, [value, OTHER]));
    await status('retired');
    try {
      const provider = productStripe([productSale('tip', 500)]);
      const result = await runStripeRevenue(env, { fetchImpl: provider.fetchImpl, nowMs: NOW, laneRegister: productRegister(), assets: [ASSET] });
      expect(result.outcome).toBe('ran');
      expect(await receiptRows()).toEqual([{ asset: ASSET, day: '2026-09-08', item: 'txn_tip', net: 470, payment: 1, refund: 0 }]);
    } finally {
      await status(prior!.status);
    }
  });

  it('keeps the account recovery point when a mapping or earlier refund belongs to an excluded site', async () => {
    await connect();
    const original = productSale('tip', 500);
    const first = productStripe([original, productSale('invoice', 900)]);
    const settings = { nowMs: NOW, laneRegister: productRegister(), fetchImpl: first.fetchImpl };
    expect(await runStripeRevenue(env, { ...settings, assets: [ASSET] })).toMatchObject({ outcome: 'skipped', reason: 'stripe_scope_incomplete' });
    expect(first.calls).toHaveLength(0);
    expect(await receiptRows()).toEqual([]);
    expect((await runStripeRevenue(env, { ...settings, assets: [ASSET, OTHER] })).outcome).toBe('ran');
    const held = await receiptRows();
    const coverage = () => pgRows(`SELECT MAX(covered_until)::text AS covered_until
      FROM noticeos.current_revenue WHERE source='stripe'`);
    const lastCovered = await coverage();

    const refund = productRefund(original, 50, '2026-09-09', 'later');
    const next = productStripe([productSale('new_tip', 300, '2026-09-09'), refund]);
    const tomorrow = { nowMs: NOW + DAY_MS, laneRegister: productRegister({ prod_tip: OTHER }), fetchImpl: next.fetchImpl };
    expect(await runStripeRevenue(env, { ...tomorrow, assets: [OTHER] })).toMatchObject({ outcome: 'failed', reason: 'stripe_scope_incomplete' });
    expect(await coverage()).toEqual(lastCovered);
    expect(await receiptRows()).toEqual(held);
    expect((await runStripeRevenue(env, { ...tomorrow, assets: [ASSET, OTHER] })).outcome).toBe('ran');
    expect((await receiptRows()).slice(-2)).toEqual([
      { asset: ASSET, day: '2026-09-09', item: 'txn_later', net: -50, payment: 0, refund: 1 },
      { asset: OTHER, day: '2026-09-09', item: 'txn_new_tip', net: 270, payment: 1, refund: 0 },
    ]);
  });

  it('lists all account products including archived ones, without an account override', async () => {
    const mock = productStripe([]);
    expect(await discoverStripeProducts(KEY, mock.fetchImpl)).toMatchObject({
      ok: true, stripeAccountId: ACCOUNT,
      sites: [{ ref: 'prod_tip', label: 'Tips', ready: true }, { ref: 'prod_support', label: 'Support', ready: false }],
    });
    expect(mock.calls.map(({ path, account }) => [path, account])).toEqual([
      ['/v1/balance', null], ['/v1/account', null], ['/v1/products', null], ['/v1/products', null],
    ]);
  });

  it.each([
    ['balance', '/v1/balance', 401, 'refused'],
    ['account', '/v1/account', 403, 'refused'],
    ['products', '/v1/products', 403, 'refused'],
    ['products', '/v1/products', 429, 'unreachable'],
    ['account', '/v1/account', 500, 'unreachable'],
  ])('names the blocked %s read with its status and request ID, and nothing else Stripe sent', async (read, path, status, reason) => {
    const mock = productStripe([]);
    const answer = (requestId: string) => discoverStripeProducts(KEY, async (input, init) => (
      new URL(String(input)).pathname === path
        ? Response.json({ error: { message: `Provider text about ${KEY}` } }, { status, headers: { 'Request-Id': requestId } })
        : mock.fetchImpl(input, init)));
    expect(await answer('req_Synthetic1')).toEqual({ ok: false, reason, blockedRead: { read, status, requestId: 'req_Synthetic1' } });
    expect(await answer(`req_1 ${KEY}`)).toEqual({ ok: false, reason, blockedRead: { read, status } });
  });

  it('names the read that got no answer or an unreadable one', async () => {
    const mock = productStripe([]);
    const stopAt = (path: string, answer: () => Response) => discoverStripeProducts(KEY, async (input, init) => (
      new URL(String(input)).pathname === path ? answer() : mock.fetchImpl(input, init)));
    expect(await stopAt('/v1/account', () => { throw new Error(`socket closed for ${KEY}`); }))
      .toEqual({ ok: false, reason: 'unreachable', blockedRead: { read: 'account' } });
    expect(await stopAt('/v1/products', () => new Response('not JSON')))
      .toEqual({ ok: false, reason: 'unreachable', blockedRead: { read: 'products' } });
  });

  it('attributes one-time Checkout and invoice receipts, then credits a later refund to the original asset after a remap', async () => {
    await connect();
    const tip = productSale('tip', 500);
    const refund = { ...productRefund(tip, 100, '2026-09-08'), source: 're_partial' };
    const mock = productStripe([refund, tip, productSale('invoice', 900), productSale('mixed', 1000), productSale('unmapped', 1000), productSale('direct', 1200)]);
    const result = await runStripeRevenue(env, { fetchImpl: mock.fetchImpl, nowMs: NOW, laneRegister: productRegister() });

    expect(result).toMatchObject({ outcome: 'ran', unattributedTransactions: 3 });
    expect(result.outcomes.map(({ asset, status }) => [asset, status])).toEqual([[ASSET, 'collected'], [OTHER, 'collected']]);
    expect(await receiptRows()).toEqual([
      { asset: OTHER, day: '2026-09-08', item: 'txn_invoice', net: 870, payment: 1, refund: 0 },
      { asset: ASSET, day: '2026-09-08', item: 'txn_partial', net: -100, payment: 0, refund: 1 },
      { asset: ASSET, day: '2026-09-08', item: 'txn_tip', net: 470, payment: 1, refund: 0 },
    ]);
    expect(await pgCount('SELECT count(*) AS n FROM noticeos.stripe_subscription_snapshots')).toBe(0);
    expect(mock.calls.every(({ account }) => account === null)).toBe(true);

    const next = productStripe([productSale('new_tip', 300, '2026-09-09'), productRefund(tip, 50, '2026-09-09', 'later')]);
    const tomorrow = await runStripeRevenue(env, {
      fetchImpl: next.fetchImpl, nowMs: NOW + DAY_MS, laneRegister: productRegister({ prod_tip: OTHER }),
    });
    expect(tomorrow).toMatchObject({ outcome: 'ran', unattributedTransactions: 0 });
    expect((await receiptRows()).slice(-2)).toEqual([
      { asset: ASSET, day: '2026-09-09', item: 'txn_later', net: -50, payment: 0, refund: 1 },
      { asset: OTHER, day: '2026-09-09', item: 'txn_new_tip', net: 270, payment: 1, refund: 0 },
    ]);
    const retry = productStripe([]);
    expect((await runStripeRevenue(env, { fetchImpl: retry.fetchImpl, nowMs: NOW + DAY_MS, laneRegister: productRegister() })).outcome).toBe('skipped');
    expect(retry.calls).toHaveLength(0);
  });

  it('preserves whole-account days at cutover and keeps their refunds with the old asset', async () => {
    await connect();
    await persistStripeDays(env, { account: ACCOUNT, asset: ASSET }, new Map([['2026-09-08', 990]]), 'USD', 'old-run',
      new Date(NOW).toISOString(), new Map([['2026-09-08', { salesMinor: 1020, feesMinor: 30, refundsMinor: 0, payments: 1, refunds: 0 }]]));
    const original = productSale('tip', 1020);
    // Authorized one day and captured the next, when the balance transaction
    // was recorded. Look up the captured receipt when only the refund is due.
    const authorized = { ...original, source: { ...original.source, created: at('2026-09-07T10:00:00Z') } };
    const fresh = productStripe([productRefund(authorized, 100, '2026-09-09')]);
    const result = await runStripeRevenue(env, {
      fetchImpl: fresh.fetchImpl, nowMs: NOW + DAY_MS, laneRegister: productRegister({ prod_tip: OTHER }),
    });
    expect(result).toMatchObject({ outcome: 'ran', unattributedTransactions: 0 });
    expect(await receiptRows()).toEqual([{ asset: ASSET, day: '2026-09-09', item: 'txn_partial', net: -100, payment: 0, refund: 1 }]);
    expect(fresh.calls.map(({ path }) => path)).toContain('/v1/balance_transactions/txn_tip');
    const legacy = await pgRows(`SELECT COUNT(*)::int AS days FROM noticeos.current_revenue
      WHERE source = 'stripe' AND item_ref IS NULL AND asset_id = $1`, [ASSET]);
    expect(legacy).toEqual([{ days: 1 }]);
  });

  it('counts the sites a failed collection was for, and none when only refunds were due', async () => {
    await connect();
    const sales = productStripe([productSale('tip', 500)]);
    expect((await runStripeRevenue(env, { fetchImpl: sales.fetchImpl, nowMs: NOW, laneRegister: productRegister() })).outcome).toBe('ran');
    const collect = (products: Record<string, string>) => runStripeRevenue(env, {
      fetchImpl: productStripe([], { account: 'acct_other' }).fetchImpl, nowMs: NOW + DAY_MS, laneRegister: productRegister(products),
    });
    const mapped = await collect({ prod_tip: ASSET, prod_support: OTHER });
    expect(mapped.outcome).toBe('failed');
    expect(mapped.detail).toMatch(/^2 Stripe collections failed\. /);
    const refundsOnly = await collect({});
    expect(refundsOnly).toMatchObject({ outcome: 'failed', outcomes: [] });
    expect(refundsOnly.detail).toBe(mapped.detail.replace('2 Stripe collections failed. ', ''));
  });

  it('collects an 11 p.m. local payment and refund by the next morning and resumes the same accounting day', async () => {
    await connect();
    const sale = { ...productSale('tip', 2_530, '2026-11-02'), created: at('2026-11-02T07:00:00Z') };
    const refund = { ...productRefund(sale, 400, '2026-11-02'), created: at('2026-11-02T07:30:00Z') };
    const next = { ...productSale('new_tip', 500, '2026-11-02'), created: at('2026-11-02T08:00:01Z') };
    const morning = productStripe([next, refund, sale]);
    const options = { timeZone: 'America/Los_Angeles', laneRegister: productRegister() };
    expect(await runStripeRevenue(env, { ...options, nowMs: at('2026-11-02T09:20:00Z') * 1000, fetchImpl: morning.fetchImpl }))
      .toMatchObject({ outcome: 'ran' });
    expect(morning.calls.find(call => call.path.endsWith('/balance_transactions'))?.params.get('created[lt]'))
      .toBe(String(at('2026-11-02T08:00:00Z')));
    expect((await receiptRows()).map(row => [row.item, row.day, row.net]))
      .toEqual([['txn_partial', '2026-11-02', -400], ['txn_tip', '2026-11-02', 2500]]);
    const covered = () => pgRows(`SELECT EXTRACT(EPOCH FROM covered_from)::bigint::text AS start,
        EXTRACT(EPOCH FROM covered_until)::bigint::text AS finish
      FROM noticeos.current_revenue WHERE source = 'stripe' AND asset_id = $1
        AND revenue_date = '2026-11-02' AND covered_from IS NOT NULL`, [ASSET]);
    expect(await covered()).toEqual([{ start: String(at('2026-11-02T00:00:00Z')), finish: String(at('2026-11-02T08:00:00Z')) }]);

    const evening = productStripe([next, refund, sale]);
    expect(await runStripeRevenue(env, { ...options, nowMs: at('2026-11-03T01:20:00Z') * 1000, fetchImpl: evening.fetchImpl }))
      .toMatchObject({ outcome: 'ran' });
    expect(evening.calls.find(call => call.path.endsWith('/balance_transactions'))?.params.get('created[gte]'))
      .toBe(String(at('2026-11-02T08:00:00Z')));
    expect(await covered()).toEqual([{ start: String(at('2026-11-02T00:00:00Z')), finish: String(at('2026-11-03T00:00:00Z')) }]);
    expect(await receiptRows()).toHaveLength(3);
  });

  it('keeps collecting refunds for saved sales after all products are unassigned', async () => {
    await connect();
    const tip = productSale('tip', 500);
    const first = productStripe([tip]);
    await runStripeRevenue(env, { fetchImpl: first.fetchImpl, nowMs: NOW, laneRegister: productRegister() });

    const next = productStripe([productSale('new_tip', 300, '2026-09-09'), productRefund(tip, 50, '2026-09-09', 'later')]);
    const options = { nowMs: NOW + DAY_MS, laneRegister: productRegister({}) };
    expect((await runStripeRevenue(env, { ...options, fetchImpl: next.fetchImpl })).outcome).toBe('ran');
    expect(next.calls.some(({ path }) => path.startsWith('/v1/checkout/'))).toBe(false);
    expect((await receiptRows()).at(-1)).toEqual({ asset: ASSET, day: '2026-09-09', item: 'txn_later', net: -50, payment: 0, refund: 1 });

    const retry = productStripe([]);
    expect((await runStripeRevenue(env, { ...options, fetchImpl: retry.fetchImpl })).outcome).toBe('skipped');
    expect(retry.calls).toHaveLength(0);
  });

  it('refuses a different account or an incomplete lookup before writing any days', async () => {
    await connect();
    const changed = productStripe([], { account: 'acct_other' });
    expect((await runStripeRevenue(env, { fetchImpl: changed.fetchImpl, nowMs: NOW, laneRegister: productRegister() })).outcomes[0]?.errorCode).toBe('stripe_account_changed');
    expect(changed.calls.map(({ path }) => path)).toEqual(['/v1/account']);
    const sandbox = productStripe([productSale('tip', 300)], { sandbox: true });
    expect(await discoverStripeProducts(KEY, sandbox.fetchImpl)).toMatchObject({ ok: false, reason: 'test-mode' });
    expect((await runStripeRevenue(env, { fetchImpl: sandbox.fetchImpl, nowMs: NOW, laneRegister: productRegister() })).outcomes[0]?.errorCode).toBe('stripe_live_key_required');
    const denied = productStripe([productSale('tip', 300)], { failCheckout: true });
    expect((await runStripeRevenue(env, { fetchImpl: denied.fetchImpl, nowMs: NOW, laneRegister: productRegister() })).outcomes[0]?.errorCode).toBe('stripe_http_403');
    expect(await stored()).toEqual([]);
  });
});
