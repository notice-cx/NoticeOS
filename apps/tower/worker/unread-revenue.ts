import { STRIPE_REVENUE_SOURCE } from '@noticeos/contract/revenue-sources';
import { assetDisplayName } from '@noticeos/contract/asset-name';
import { TEMPO_MPP_SOURCE } from '@noticeos/contract/tempo-mpp';
import type { WorkspaceStore } from '@noticeos/postgres';
import { archivedNow } from '../shared/daily-revenue';
import { EVERY_DAY_SOURCES, statesEveryDay, unreadDays, type UnreadRevenue } from '../shared/revenue-coverage';
import { revenueExpectedThrough, shiftRevenueDate } from '../shared/revenue-projection';
import { readSiteNames } from './daily-revenue';
import { monthDate } from './ledger-history';
import { loadTempoScan } from './tempo-scan';

type SourceDays = {
  asset: string; source: string; provider: string; family: string;
  timeZone: string; readyAfterMinute: number;
  currencies: string[]; since: string; latest: string;
  /** The months it reported a day of, and the days themselves where a day it
   * left out was never read. */
  months: string[]; days: string[] | null;
};
type LedgerRevenue = { asset: string; period: string; source: string | null; provider: string | null; family: string; currency: string; daily: boolean; booked: boolean };

/** One month's unread sources: those the US dollar total counts, and the rest. */
export interface UnreadMonth { usd: UnreadRevenue[]; other: UnreadRevenue[] }

/**
 * The sources behind a month's revenue that have not reported every day they
 * owe by `now`, with the days that are missing. A month counted from another
 * entry, such as a booked payout, owes no daily report, and an archived
 * product none that can still arrive.
 *
 * Read it before the amounts it qualifies: a day that arrives between the two
 * reads then leaves a dash until the next one, never a short amount that
 * passes for whole.
 */
export async function loadRevenueCoverage(store: WorkspaceStore, { now, osTimeZone, asset }: { now: Date; osTimeZone: string; /** Only this product's sources. */ asset?: string }): Promise<(period: string) => UnreadMonth> {
  // Stripe is read in order, so the instant it was read until dates its newest
  // whole day on the operator's clock. An older row states only its UTC day.
  const sources = await store.read(tx => tx.query<SourceDays>(
    `SELECT r.asset_id AS asset, r.source, s.provider, s.family, s.time_zone AS "timeZone",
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
      GROUP BY r.asset_id, r.source, s.provider, s.family, s.time_zone, s.ready_after_minute
      ORDER BY r.asset_id COLLATE "C", r.source COLLATE "C"`,
    [STRIPE_REVENUE_SOURCE, osTimeZone, now.toISOString(), asset ?? null, [...EVERY_DAY_SOURCES]]));
  if (sources.length === 0) return () => ({ usd: [], other: [] });
  const [ledger, names, tempoScan] = await Promise.all([
    store.read(tx => tx.query<LedgerRevenue>(
      `SELECT DISTINCT l.asset_id AS asset, to_char(l.period_month, 'YYYY-MM') AS period, l.source, s.provider, l.family,
              l.currency::text AS currency, l.entry_id < 0 AS daily, l.booking_state = 'reconciled' AS booked
         FROM noticeos.financial_ledger l LEFT JOIN noticeos_ref.revenue_sources s ON s.source = l.source AND s.family = l.family
        WHERE l.kind = 'revenue' AND ($1::text IS NULL OR l.asset_id = $1)`, [asset ?? null])),
    readSiteNames(store, osTimeZone),
    sources.some(({ source }) => source === TEMPO_MPP_SOURCE) ? loadTempoScan(store, now) : null,
  ]);
  const site = new Map(names.map(row => [row.asset, row]));
  const read = sources.map(row => {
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
        days: (row.days ?? []).filter(day => day.startsWith(period)),
      }, from, row.expected < end ? row.expected : end);
      if (!unread) continue;
      const own = booked.filter(entry => entry.asset === row.asset);
      const counted = own.filter(entry => entry.daily && entry.source === row.source);
      const inTotal = counted.length > 0
        || (!row.months.includes(period) && !own.some(entry => !entry.daily && entry.family === row.family
          // Another provider's figure says nothing of this one's.
          && (entry.provider === row.provider || (entry.provider === null && entry.booked))));
      if (!inTotal) continue;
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
