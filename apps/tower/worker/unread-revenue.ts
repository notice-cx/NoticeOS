import { STRIPE_REVENUE_SOURCE } from '@noticeos/contract/revenue-sources';
import { assetDisplayName } from '@noticeos/contract/asset-name';
import { TEMPO_MPP_SOURCE } from '@noticeos/contract/tempo-mpp';
import type { WorkspaceStore } from '@noticeos/postgres';
import { archivedNow } from '../shared/daily-revenue';
import { statesEveryDay, unreadDays, type UnreadRevenue } from '../shared/revenue-coverage';
import { revenueExpectedThrough, shiftRevenueDate } from '../shared/revenue-projection';
import { readSiteNames } from './daily-revenue';
import { monthDate } from './ledger-history';
import { loadTempoScan } from './tempo-scan';

type SourceMonth = {
  asset: string; source: string; provider: string; family: string;
  timeZone: string; readyAfterMinute: number;
  currencies: string[]; since: string; latest: string; days: string[] | null;
};
type LedgerRevenue = { asset: string; source: string | null; provider: string | null; family: string; currency: string; daily: boolean; booked: boolean };

interface MonthReading { now: Date; osTimeZone: string; /** Only this product's sources. */ asset?: string }

/**
 * The sources behind a month's revenue that have not reported every day they
 * owe by `now`, with the days that are missing. A month counted from another
 * entry, such as a booked payout, owes no daily report, and an archived
 * product none that can still arrive.
 */
export const loadUnreadRevenue = async (store: WorkspaceStore, period: string, reading: MonthReading): Promise<UnreadRevenue[]> =>
  (await readUnread(store, period, reading)).map(({ unread }) => unread);

/** The same sources, apart: those the US dollar total counts, and the rest. */
export async function loadUnreadByTotal(store: WorkspaceStore, period: string, reading: MonthReading): Promise<{ usd: UnreadRevenue[]; other: UnreadRevenue[] }> {
  const all = await readUnread(store, period, reading);
  const inUsd = (usd: boolean) => all.filter(({ currencies }) => currencies.includes('USD') === usd).map(({ unread }) => unread);
  return { usd: inUsd(true), other: inUsd(false) };
}

async function readUnread(store: WorkspaceStore, period: string, { now, osTimeZone, asset }: MonthReading): Promise<{ unread: UnreadRevenue; currencies: string[] }[]> {
  const from = monthDate(period);
  const nextMonth = new Date(`${from}T12:00:00Z`);
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
  const end = shiftRevenueDate(nextMonth.toISOString().slice(0, 10), -1);
  // Stripe is read in order, so the instant it was read until dates its newest
  // whole day on the operator's clock. An older row states only its UTC day.
  const sources = await store.read(tx => tx.query<SourceMonth>(
    `SELECT r.asset_id AS asset, r.source, s.provider, s.family, s.time_zone AS "timeZone",
            s.ready_after_minute AS "readyAfterMinute",
            ARRAY_AGG(DISTINCT r.currency::text) AS currencies, MIN(r.revenue_date)::text AS since,
            (CASE WHEN r.source = $3 THEN (MAX(CASE WHEN r.source = $3 THEN COALESCE(
                     (to_jsonb(r)->>'covered_until')::timestamptz,
                     CASE WHEN to_jsonb(r)->>'occurred_at' IS NULL THEN (r.revenue_date + 1)::timestamp AT TIME ZONE 'UTC' END) END)
                   AT TIME ZONE $4)::date - 1
                  ELSE MAX(r.revenue_date) END)::text AS latest,
            ARRAY_AGG(DISTINCT r.revenue_date::text) FILTER (WHERE r.revenue_date BETWEEN $1::date AND $2::date) AS days
       FROM noticeos.current_revenue r JOIN noticeos_ref.revenue_sources s ON s.source = r.source
      WHERE (r.source = $3 OR r.revenue_date < ($5::timestamptz AT TIME ZONE s.time_zone)::date)
        AND ($6::text IS NULL OR r.asset_id = $6)
      GROUP BY r.asset_id, r.source, s.provider, s.family, s.time_zone, s.ready_after_minute
      ORDER BY r.asset_id COLLATE "C", r.source COLLATE "C"`,
    [from, end, STRIPE_REVENUE_SOURCE, osTimeZone, now.toISOString(), asset ?? null]));
  const owing = sources.flatMap(row => {
    const timeZone = row.source === STRIPE_REVENUE_SOURCE ? osTimeZone : row.timeZone;
    const expected = revenueExpectedThrough(now, { timeZone, readyAfterMinute: Number(row.readyAfterMinute) });
    const due = expected < end ? expected : end;
    const reported = { everyDay: statesEveryDay(row.source), since: row.since, days: row.days ?? [], latest: row.latest };
    return unreadDays(reported, from, due) ? [{ row, reported, due, timeZone }] : [];
  });
  if (owing.length === 0) return [];
  const [ledger, names, tempoScan] = await Promise.all([
    store.read(tx => tx.query<LedgerRevenue>(
      `SELECT DISTINCT l.asset_id AS asset, l.source, s.provider, l.family, l.currency::text AS currency,
              l.entry_id < 0 AS daily, l.booking_state = 'reconciled' AS booked
         FROM noticeos.financial_ledger l LEFT JOIN noticeos_ref.revenue_sources s ON s.source = l.source AND s.family = l.family
        WHERE l.period_month = $1::date AND l.kind = 'revenue'`, [from])),
    readSiteNames(store, osTimeZone),
    owing.some(({ row }) => row.source === TEMPO_MPP_SOURCE) ? loadTempoScan(store, now) : null,
  ]);
  const site = new Map(names.map(row => [row.asset, row]));
  return owing.flatMap(({ row, reported, due, timeZone }) => {
    const own = ledger.filter(entry => entry.asset === row.asset);
    const counted = own.filter(entry => entry.daily && entry.source === row.source);
    const inTotal = counted.length > 0
      || (row.days === null && !own.some(entry => !entry.daily && entry.family === row.family
        // Another provider's figure says nothing of this one's.
        && (entry.provider === row.provider || (entry.provider === null && entry.booked))));
    if (!inTotal) return [];
    const named = site.get(row.asset);
    if (archivedNow(named?.stretches)) return [];
    const unread = unreadDays({ ...reported, archived: named?.stretches }, from, due);
    return unread ? [{ currencies: counted.length > 0 ? counted.map(entry => entry.currency) : row.currencies, unread: {
      asset: row.asset, product: named ? assetDisplayName(named.isOs, named.displayName) : row.asset,
      source: row.source, provider: row.provider, timeZone,
      ...(tempoScan && row.source === TEMPO_MPP_SOURCE ? { scan: tempoScan(row.asset) } : {}), ...unread,
    } }] : [];
  });
}
