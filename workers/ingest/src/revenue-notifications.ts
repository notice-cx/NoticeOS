import { DISCORD_REVENUE_KEY } from '@noticeos/contract/configuration';
import { DAILY_REVENUE } from '@noticeos/contract';
import type { Transaction } from '@noticeos/postgres';
import type { RevenueSourceHistory } from '../../../apps/tower/shared/daily-revenue.js';
import { shiftRevenueDate } from '../../../apps/tower/shared/revenue-projection.js';

export const REVENUE_NOTIFICATIONS_ENABLED = `EXISTS (
  SELECT 1 FROM noticeos.config_documents
  WHERE document_key = 'constants' AND (body -> '${DISCORD_REVENUE_KEY}')::jsonb = 'true'::jsonb
)`;

interface DailyRevenueRun {
  asset: string;
  source: string;
  accountRef: string;
  runId: string;
  start: string;
  end: string;
  batchId: string | null;
}

/** Snapshot the collected source's first daily USD amount and its comparison after the run has been written.
 * Delivery adds the site's other sources (`revenueOn`) and falls back to this snapshot when it cannot read them.
 * Keep the reported-day count readable by previous versions during rollback. */
export async function enqueueRevenueNotifications(tx: Transaction, run: DailyRevenueRun): Promise<void> {
  const { asset, source, accountRef, runId, start, end, batchId } = run;
  await tx.execute(`INSERT INTO noticeos.notification_events
      (workspace_id, notification_type, source_kind, source_ref, occurrence, occurred_at, next_attempt_at, payload)
    SELECT r.workspace_id, $8, 'asset', r.asset_id, to_char(r.revenue_date, 'YYYY-MM-DD'),
      r.recorded_at, r.recorded_at, jsonb_build_object(
        'amount_minor', r.amount_minor, 'previous_minor', comparison.previous_amount,
        'month_minor', comparison.month_amount, 'month_reported_days', comparison.month_days, 'batch_id', $9::text)
    FROM noticeos.revenue_observations r
    CROSS JOIN LATERAL (
      SELECT SUM(daily.amount_minor) FILTER (WHERE daily.revenue_date = r.revenue_date - 7) AS previous_amount,
        SUM(daily.amount_minor) FILTER (WHERE daily.revenue_date >= date_trunc('month', r.revenue_date::timestamp)::date) AS month_amount,
        count(*) FILTER (WHERE daily.revenue_date >= date_trunc('month', r.revenue_date::timestamp)::date)::int AS month_days
      FROM noticeos.current_revenue daily
      WHERE daily.workspace_id = r.workspace_id AND daily.asset_id = r.asset_id AND daily.source = r.source
        AND daily.account_ref = r.account_ref AND daily.currency = r.currency AND daily.item_ref IS NULL
        AND daily.revenue_date BETWEEN least(r.revenue_date - 7, date_trunc('month', r.revenue_date::timestamp)::date) AND r.revenue_date
    ) comparison
    WHERE r.workspace_id = $1::uuid AND r.asset_id = $2 AND r.source = $3 AND r.account_ref = $4
      AND r.revenue_date BETWEEN $5::date AND $6::date AND r.run_ref = $7 AND r.currency = 'USD' AND r.item_ref IS NULL
      AND ${REVENUE_NOTIFICATIONS_ENABLED}
      AND NOT EXISTS (
        SELECT 1 FROM noticeos.revenue_observations earlier
        WHERE earlier.workspace_id = r.workspace_id AND earlier.asset_id = r.asset_id
          AND earlier.source = r.source AND earlier.revenue_date = r.revenue_date AND earlier.item_ref IS NULL
          AND earlier.observation_number < r.observation_number
      )
    ORDER BY r.revenue_date
    ON CONFLICT DO NOTHING`,
    [tx.workspaceId, asset, source, accountRef, start, end, runId, DAILY_REVENUE, batchId]);
}

/** A site's USD revenue for one day, from every source it has. */
export interface RevenueFigures {
  amountMinor: bigint;
  /** The same sources seven days earlier. Null when one has no complete figure
   * for that day; undefined while a counted source is still collecting this day. */
  previousMinor: bigint | null | undefined;
  monthMinor: bigint;
  /** Each source that owes the day a figure. A null amount is not reported yet. */
  sources: { name: string; amountMinor: bigint | null; partial: boolean }[];
}

export interface RevenueNotification extends Omit<RevenueFigures, 'sources'> {
  asset: string;
  date: string;
  collectedAt: string;
  /** Absent on a card that carries only the collected source's snapshot. */
  sources?: RevenueFigures['sources'];
}

/** The day's figures across a site's sources, as the Wall counts them. Amounts
 * keep the date their source reported. Null when the site has one source, whose
 * first saved figure is the whole day, or when no source reported the day. */
export function revenueOn(history: readonly RevenueSourceHistory[], date: string): RevenueFigures | null {
  const owed = history.filter(source => source.currency === 'USD' && source.since <= date);
  const amountOn = (source: RevenueSourceHistory, day: string) => source.days.find(entry => entry.date === day)?.amountMinor;
  const isPartial = (source: RevenueSourceHistory, day: string) => source.partialDates?.includes(day) === true;
  const total = (amounts: readonly number[]) => BigInt(amounts.reduce((sum, amount) => sum + amount, 0));

  const counted = owed.filter(source => amountOn(source, date) !== undefined);
  if (owed.length < 2 || counted.length === 0) return null;
  const weekBefore = shiftRevenueDate(date, -7);
  const previous = counted.flatMap(source => isPartial(source, weekBefore) ? [] : amountOn(source, weekBefore) ?? []);
  return {
    amountMinor: total(counted.map(source => amountOn(source, date)!)),
    previousMinor: counted.some(source => isPartial(source, date)) ? undefined
      : previous.length === counted.length ? total(previous) : null,
    monthMinor: total(owed.flatMap(source => source.days)
      .filter(day => day.date.startsWith(date.slice(0, 7)) && day.date <= date).map(day => day.amountMinor)),
    sources: owed.map(source => {
      const amount = amountOn(source, date);
      return { name: source.displayName, amountMinor: amount === undefined ? null : BigInt(amount), partial: isPartial(source, date) };
    }),
  };
}
