import { ADSENSE_REVENUE_SOURCE, STRIPE_REVENUE_SOURCE } from '@noticeos/contract/revenue-sources';
import { assetDisplayName } from '@noticeos/contract/asset-name';
import { TEMPO_MPP_SOURCE } from '@noticeos/contract/tempo-mpp';
import type { WorkspaceStore } from '@noticeos/postgres';
import { archivedNow } from '../shared/daily-revenue';
import { answeredThrough, eachDay, EVERY_DAY_SOURCES, statesEveryDay, unreadDays, type DayStretch, type UnreadRevenue } from '../shared/revenue-coverage';
import { revenueExpectedThrough, shiftRevenueDate } from '../shared/revenue-projection';
import { readSiteNames } from './daily-revenue';
import { monthDate } from './ledger-history';
import { loadRevenueReads, revenueReadsKey, type SourceReads } from './revenue-reads';
import { loadStripeHoles } from './stripe-calendar';
import { loadTempoScan } from './tempo-scan';

/** What one of a product's accounts of a source has reported. */
type AccountDays = {
  asset: string; source: string; provider: string; family: string; account: string;
  timeZone: string; readyAfterMinute: number;
  currencies: string[]; since: string; latest: string | null;
  /** The months it reported a day of, and the days themselves where a day it
   * left out was never read. */
  months: string[]; days: string[] | null;
};
type SourceDays = Omit<AccountDays, 'account' | 'days'> & { days: string[]; skipped: Set<string> };
type LedgerRevenue = { asset: string; period: string; source: string | null; provider: string | null; family: string; currency: string; daily: boolean; booked: boolean };

/** One month's unread sources: those the US dollar total counts, and the rest. */
export interface UnreadMonth { usd: UnreadRevenue[]; other: UnreadRevenue[] }

type CoverageOptions = { now: Date; osTimeZone: string; /** Only this product's sources. */ asset?: string };

/** Whether a month's total counts a source's days: it holds some of them, or
 * none and nothing else that stands for them. */
function countsDays(source: { source: string; provider: string; family: string; months: readonly string[] }, period: string, own: readonly LedgerRevenue[]): boolean {
  return own.some(entry => entry.daily && entry.source === source.source)
    || (!source.months.includes(period) && !own.some(entry => !entry.daily && entry.family === source.family
      // Another provider's figure says nothing of this one's.
      && (entry.provider === source.provider || (entry.provider === null && entry.booked))));
}

const readLedgerRevenue = (store: WorkspaceStore, asset?: string) => store.read(tx => tx.query<LedgerRevenue>(
  `SELECT DISTINCT l.asset_id AS asset, to_char(l.period_month, 'YYYY-MM') AS period, l.source, s.provider, l.family,
          l.currency::text AS currency, l.entry_id < 0 AS daily, l.booking_state = 'reconciled' AS booked
     FROM noticeos.financial_ledger l LEFT JOIN noticeos_ref.revenue_sources s ON s.source = l.source AND s.family = l.family
    WHERE l.kind = 'revenue' AND ($1::text IS NULL OR l.asset_id = $1)`, [asset ?? null]));

/** A product's accounts of one source, read as one. A day an account left out
 * between its own first and last stays missing, whatever the others reported;
 * one it left out after its last does not, because the product moved on, unless
 * the source's `saved` reads name it. `stripeHoles` keeps to the same rule. */
function bySource(accounts: readonly AccountDays[], stripeHoles: ReadonlyMap<string, readonly DayStretch[]>, saved: ReadonlyMap<string, SourceReads>): SourceDays[] {
  const sources = new Map<string, AccountDays[]>();
  for (const row of accounts) {
    const key = revenueReadsKey(row.asset, row.source);
    sources.set(key, [...(sources.get(key) ?? []), row]);
  }
  return [...sources].map(([key, rows]) => ({
    ...rows[0]!,
    currencies: [...new Set(rows.flatMap(row => row.currencies))],
    since: rows.map(row => row.since).sort()[0]!,
    latest: answeredThrough(rows.flatMap(row => row.latest ?? []).sort().at(-1) ?? null, saved.get(key)?.through),
    months: [...new Set(rows.flatMap(row => row.months))],
    days: [...new Set(rows.flatMap(row => row.days ?? []))],
    skipped: new Set([
      ...((rows[0]!.source === STRIPE_REVENUE_SOURCE ? stripeHoles.get(rows[0]!.asset) : saved.get(key)?.skipped) ?? []).flatMap(eachDay),
      ...rows.flatMap(({ source, since, latest, days }) => {
        if (latest === null || rows.length === 1 || !statesEveryDay(source)) return [];
        const own = new Set(days);
        return eachDay({ from: since, to: latest }).filter(day => !own.has(day));
      }),
    ]),
  }));
}

/**
 * The sources behind a month's revenue that have not reported every day they
 * owe by `now`, with the days that are missing. A month counted from another
 * entry, such as a booked payout, owes no daily report, and an archived
 * product none that can still arrive.
 *
 * Read it in one snapshot with the amounts it qualifies (`inSnapshot`): what
 * a collection saves between two reads can leave a short amount that passes
 * for whole.
 */
export async function loadRevenueCoverage(store: WorkspaceStore, { now, osTimeZone, asset }: CoverageOptions): Promise<(period: string) => UnreadMonth> {
  // Stripe is read in order, so the instant it was read until dates its newest
  // whole day on the operator's clock. An older row states only its UTC day.
  const accounts = await store.read(tx => tx.query<AccountDays>(
    `SELECT r.asset_id AS asset, r.source, r.account_ref AS account, s.provider, s.family, s.time_zone AS "timeZone",
            s.ready_after_minute AS "readyAfterMinute",
            ARRAY_AGG(DISTINCT r.currency::text) AS currencies, MIN(r.revenue_date)::text AS since,
            (CASE WHEN r.source = $1 THEN (MAX(CASE WHEN r.source = $1 THEN COALESCE(
                     (to_jsonb(r)->>'covered_until')::timestamptz,
                     CASE WHEN to_jsonb(r)->>'occurred_at' IS NULL THEN (r.revenue_date + 1)::timestamp AT TIME ZONE 'UTC' END) END)
                   AT TIME ZONE $2)::date - 1
                  ELSE MAX(r.revenue_date) END)::text AS latest,
            ARRAY_AGG(DISTINCT to_char(r.revenue_date, 'YYYY-MM')) AS months,
            ARRAY_AGG(DISTINCT r.revenue_date::text) FILTER (WHERE r.source = ANY($5::text[])) AS days
       FROM noticeos.current_revenue r JOIN noticeos_ref.revenue_sources s ON s.source = r.source
      WHERE (r.source = $1 OR r.revenue_date < ($3::timestamptz AT TIME ZONE s.time_zone)::date)
        AND ($4::text IS NULL OR r.asset_id = $4)
      GROUP BY r.asset_id, r.source, r.account_ref, s.provider, s.family, s.time_zone, s.ready_after_minute
      ORDER BY r.asset_id COLLATE "C", r.source COLLATE "C", r.account_ref COLLATE "C"`,
    [STRIPE_REVENUE_SOURCE, osTimeZone, now.toISOString(), asset ?? null, [...EVERY_DAY_SOURCES]]));
  if (accounts.length === 0) return () => ({ usd: [], other: [] });
  const reports = (wanted: string) => accounts.some(({ source }) => source === wanted);
  const [ledger, names, tempoScan, stripeHoles, reads] = await Promise.all([
    readLedgerRevenue(store, asset),
    readSiteNames(store, osTimeZone),
    reports(TEMPO_MPP_SOURCE) ? loadTempoScan(store, now) : null,
    reports(STRIPE_REVENUE_SOURCE) ? loadStripeHoles(store, osTimeZone) : new Map<string, DayStretch[]>(),
    reports(ADSENSE_REVENUE_SOURCE) ? loadRevenueReads(store, asset === undefined ? null : [asset]) : new Map<string, SourceReads>(),
  ]);
  const site = new Map(names.map(row => [row.asset, row]));
  const read = bySource(accounts, stripeHoles, reads).map(row => {
    const timeZone = row.source === STRIPE_REVENUE_SOURCE ? osTimeZone : row.timeZone;
    return { ...row, timeZone, expected: revenueExpectedThrough(now, { timeZone, readyAfterMinute: Number(row.readyAfterMinute) }) };
  });
  return period => {
    const from = monthDate(period);
    const nextMonth = new Date(`${from}T12:00:00Z`);
    nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
    const end = shiftRevenueDate(nextMonth.toISOString().slice(0, 10), -1);
    const booked = ledger.filter(entry => entry.period === period);
    const month: UnreadMonth = { usd: [], other: [] };
    for (const row of read) {
      const named = site.get(row.asset);
      if (archivedNow(named?.stretches)) continue;
      const unread = unreadDays({
        everyDay: statesEveryDay(row.source), since: row.since, latest: row.latest, archived: named?.stretches,
        days: row.days.filter(day => day.startsWith(period)), skipped: row.skipped,
      }, from, row.expected < end ? row.expected : end);
      if (!unread) continue;
      const own = booked.filter(entry => entry.asset === row.asset);
      if (!countsDays(row, period, own)) continue;
      const counted = own.filter(entry => entry.daily && entry.source === row.source);
      const currencies = counted.length > 0 ? counted.map(entry => entry.currency) : row.currencies;
      month[currencies.includes('USD') ? 'usd' : 'other'].push({
        asset: row.asset, product: named ? assetDisplayName(named.isOs, named.displayName) : row.asset,
        source: row.source, provider: row.provider, timeZone: row.timeZone,
        ...(tempoScan && row.source === TEMPO_MPP_SOURCE ? { scan: tempoScan(row.asset) } : {}), ...unread,
      });
    }
    return month;
  };
}

/** Every source behind a month's estimates, for when `loadRevenueCoverage`
 * could not say which of their days are missing: from the first month each
 * reported, as nothing tells when it stopped. */
export async function loadUncheckedRevenue(store: WorkspaceStore, { asset }: CoverageOptions): Promise<(period: string) => UnreadMonth> {
  const [ledger, sources] = await Promise.all([
    readLedgerRevenue(store, asset),
    // From the reports, not the ledger: a source whose months are all confirmed
    // has no estimate there.
    store.read(tx => tx.query<Pick<SourceDays, 'asset' | 'source' | 'provider' | 'family' | 'currencies' | 'months'>>(
      `SELECT r.asset_id AS asset, r.source, s.provider, s.family, ARRAY_AGG(DISTINCT r.currency::text) AS currencies,
              ARRAY_AGG(DISTINCT to_char(r.revenue_date, 'YYYY-MM')) AS months
         FROM noticeos.current_revenue r JOIN noticeos_ref.revenue_sources s ON s.source = r.source
         JOIN noticeos.assets a ON a.workspace_id = r.workspace_id AND a.asset_id = r.asset_id
        WHERE a.status <> 'retired' AND ($1::text IS NULL OR r.asset_id = $1)
        GROUP BY r.asset_id, r.source, s.provider, s.family
        ORDER BY r.asset_id COLLATE "C", r.source COLLATE "C"`, [asset ?? null])),
  ]);
  return period => {
    const month: UnreadMonth = { usd: [], other: [] };
    for (const row of sources) {
      if (!row.months.some(reported => reported <= period)) continue;
      if (!countsDays(row, period, ledger.filter(entry => entry.asset === row.asset && entry.period === period))) continue;
      month[row.currencies.includes('USD') ? 'usd' : 'other'].push({
        asset: row.asset, product: row.asset, source: row.source, provider: row.provider, timeZone: 'UTC',
        through: null, due: monthDate(period), gaps: [], late: row.months.every(reported => reported < period), unchecked: true,
      });
    }
    return month;
  };
}
