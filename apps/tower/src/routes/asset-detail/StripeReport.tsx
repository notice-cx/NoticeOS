import { STRIPE_SUBSCRIPTION_MAX_AGE_HOURS } from '@noticeos/contract/reporting';
import { useId } from 'react';
import { minorToMajorUnits } from '@noticeos/contract/money';
import type { StripeSnapshotSummary, StripeSubscriptionReport } from '@noticeos/contract/stripe-report';
import type { DailyRevenueHistory } from '@shared/daily-revenue';
import { StatTile } from '@/components/viz/StatTile';
import { BarStrip } from '@/components/viz/BarStrip';
import { formatInt, formatMoney, formatTimestamp } from '@/lib/format';
import { shiftDate } from '@/lib/series';

function hasSubscriptionActivity(snapshot: StripeSnapshotSummary): boolean {
  return snapshot.activeSubscriptions > 0 || snapshot.trials > 0;
}

/** Match the UTC days of the saved snapshots, ending on the last observation. */
function monthlyRevenueHistory(report: StripeSubscriptionReport, days: number) {
  if (!report.latest) return [];
  const { observedAt, currency, mrrMinor } = report.latest;
  const end = observedAt.slice(0, 10);
  const values = new Map(report.history.filter(row => row.currency === currency)
    .map(row => [row.observedAt.slice(0, 10), row.mrrMinor]));
  values.set(end, mrrMinor);
  return Array.from({ length: days }, (_, i) => {
    const t = shiftDate(end, i + 1 - days);
    return { t, v: values.get(t) ?? null };
  });
}

/** Cash uses completed days; recurring growth uses observed subscription state,
 * so the two reports retain separate dates and totals. */
export function StripeReport({ report, history, days, nowMs, part }: {
  report: StripeSubscriptionReport | null | undefined;
  history?: DailyRevenueHistory;
  days: number;
  nowMs: number;
  part?: 'current' | 'period';
}) {
  const id = useId();
  const sources = part === 'current' ? [] : history?.bySource?.filter((source) => source.provider === 'stripe') ?? [];
  const latest = report?.latest;
  const growth = report?.comparisons.find((comparison) => comparison.days === days)?.growth;
  const showSubscriptions = latest && (hasSubscriptionActivity(latest) || report.history.some(hasSubscriptionActivity)
    || report.comparisons.some(comparison => comparison.growth?.lostCustomers));
  const waiting = part !== 'period' && report && !latest;
  if (!sources.length && !waiting && !showSubscriptions) return null;
  const stale = latest ? nowMs - Date.parse(latest.observedAt) > STRIPE_SUBSCRIPTION_MAX_AGE_HOURS * 3_600_000 : false;
  const money = (value: number) => formatMoney(minorToMajorUnits(value, latest!.currency), latest!.currency, { cents: true });
  return <section aria-labelledby={id} className="flex min-w-0 flex-col gap-3" data-stripe-report="">
    <h2 id={id} className="text-sm font-medium">{part === 'period' ? 'Stripe history' : 'Stripe'}</h2>
    {showSubscriptions && part !== 'period' ? <>
      <p className="m-0 text-xs text-muted-foreground">
        Subscriptions observed {formatTimestamp(latest.observedAt)}{stale ? ' · overdue' : ''}
      </p>
      <div className="grid gap-x-6 gap-y-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatTile label="Monthly recurring revenue" value={latest.mrrMinor} format={money} role="money" absent="Pricing not measured" />
        <StatTile label="Paid-plan customers" value={latest.paidCustomers} format={formatInt} absent="Pricing not measured" />
        <StatTile label="Trials" value={latest.trials} format={formatInt} />
        <StatTile label="Past-due subscriptions" value={latest.pastDue} format={formatInt} role={latest.pastDue > 0 ? 'warning' : 'context'} />
      </div>
      {latest.unmeasuredSubscriptions > 0 ? <p className="m-0 text-sm text-muted-foreground">
        {formatInt(latest.unmeasuredSubscriptions)} subscriptions have unsupported pricing. MRR and customer growth are unavailable.
      </p> : null}
      <p className="m-0 text-xs text-muted-foreground">
        Active and past-due fixed monthly or annual plans; trials excluded. {formatInt(latest.canceling)} scheduled to cancel.
      </p>
    </> : waiting ? <p className="m-0 text-sm text-muted-foreground">No subscription report yet.</p> : null}
    {showSubscriptions && part !== 'current' ? <>
      <div className="flex min-w-0 flex-col gap-2">
        <p className="text-xs text-muted-foreground">Monthly recurring revenue</p>
        <BarStrip data={monthlyRevenueHistory(report!, days)}
          tone="text-financial-revenue" format={money} ariaLabel="Monthly recurring revenue history" className="h-12" />
      </div>
      {growth ? <>
        <p className="m-0 text-xs text-muted-foreground">Subscription comparison · {formatTimestamp(growth.from)} to {formatTimestamp(growth.to)}</p>
        <div className="grid gap-x-6 gap-y-4 sm:grid-cols-2 xl:grid-cols-4">
          <StatTile label="MRR change" value={growth.netMrrMinor} format={money} role="money" />
          <StatTile label="Customers added" value={growth.newCustomers} format={formatInt} />
          <StatTile label="Customers lost" value={growth.lostCustomers} format={formatInt} />
          <StatTile label="Opening customer churn" value={growth.customerChurnPercent} format={(value) => `${value.toFixed(1)}%`} absent="No opening customers" />
        </div>
        <p className="m-0 text-xs text-muted-foreground">
          MRR: {money(growth.newMrrMinor)} added · {money(growth.expansionMinor)} expansion · {money(growth.contractionMinor)} contraction · {money(growth.lostMrrMinor)} lost.
        </p>
      </> : <p className="m-0 text-sm text-muted-foreground">Growth needs comparable reports {days} days apart.</p>}
    </> : null}
    {sources.map((source) => {
      const rows = source.days.filter((day) => day.date >= history!.from && day.date <= history!.to);
      const measured = rows.filter((day) => day.sales !== undefined);
      const total = (field: 'salesMinor' | 'refundsMinor' | 'feesMinor' | 'payments' | 'refunds') => measured.reduce((sum, day) => sum + day.sales![field], 0);
      const cashMoney = (value: number) => formatMoney(minorToMajorUnits(value, source.currency), source.currency, { cents: true });
      return <div key={`${source.source}/${source.currency}`} className="flex flex-col gap-3">
        <p className="m-0 text-xs text-muted-foreground">Cash receipts · {history!.from} to {history!.to} · {measured.length} of {days} days with a breakdown</p>
        {measured.length ? <div className="grid gap-x-6 gap-y-4 sm:grid-cols-2 xl:grid-cols-5">
          <StatTile label="Gross sales" value={total('salesMinor')} format={cashMoney} role="money" />
          <StatTile label="Refunds, net of reversals" value={total('refundsMinor')} format={cashMoney} />
          <StatTile label="Payment fees" value={total('feesMinor')} format={cashMoney} />
          <StatTile label="Net receipts" value={measured.reduce((sum, day) => sum + day.amountMinor, 0)} format={cashMoney} role="money" />
          <StatTile label="Payments" value={total('payments')} format={formatInt} context={`${formatInt(total('refunds'))} refund transactions`} />
        </div> : <p className="m-0 text-sm text-muted-foreground">No sales breakdown in this period.</p>}
        <p className="m-0 text-xs text-muted-foreground">Gross sales − refunds − payment fees = net receipts. Payouts, disputes and separate account fees are excluded.</p>
      </div>;
    })}
  </section>;
}
