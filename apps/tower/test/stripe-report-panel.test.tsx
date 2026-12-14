import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { StripeReport } from '../src/routes/asset-detail/StripeReport';
import type { StripeSubscriptionReport } from '@noticeos/contract/stripe-report';

const latest = { currency: 'JPY', observedAt: '2026-09-29T12:00:00Z', activeSubscriptions: 2, trials: 1, pastDue: 1,
  canceling: 1, unmeasuredSubscriptions: 0, mrrMinor: 2500, paidCustomers: 2 };
const report: StripeSubscriptionReport = { latest, history: [latest], comparisons: [{ days: 28, growth: null }] };

describe('Stripe reporting panel', () => {
  it('keeps current subscriptions outside the period and preserves gaps in calendar days', () => {
    const sparse = { ...report, history: [
      { ...latest, observedAt: '2026-09-22T12:00:00Z' },
      { ...latest, observedAt: '2026-09-23T12:00:00Z', mrrMinor: 0 },
      latest,
    ] };
    const props = { report: sparse, days: 7, nowMs: Date.parse('2026-10-01T12:00:00Z') };
    const { rerender } = render(<StripeReport {...props} part="current" />);
    expect(screen.getByText('Trials')).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: /Monthly recurring revenue history/ })).toBeNull();
    rerender(<StripeReport {...props} part="period" />);
    expect(screen.queryByText('Trials')).toBeNull();
    expect(screen.getByRole('img', { name: /Monthly recurring revenue history, Sep 23 to Sep 29.*5 days not reported/ })).toBeInTheDocument();
  });

  it('keeps missing history distinct from zero churn and formats zero-decimal currency correctly', () => {
    const { container } = render(<StripeReport report={report} days={28} nowMs={Date.parse('2026-10-01T12:00:00Z')} />);
    expect(container.textContent).toContain('2,500');
    expect(container.textContent).not.toContain('25.00');
    expect(container.textContent).toContain('overdue');
    expect(screen.getByText('Growth needs comparable reports 28 days apart.')).toBeInTheDocument();
    expect(screen.queryByText('Opening customer churn')).toBeNull();
  });

  it('renders unsupported MRR as unavailable while retaining trial and past-due counts', () => {
    const { container } = render(<StripeReport report={{ ...report, latest: { ...latest, mrrMinor: null, paidCustomers: null, unmeasuredSubscriptions: 1 } }} days={28} nowMs={Date.parse(latest.observedAt)} />);
    expect(screen.getAllByText('Pricing not measured')).toHaveLength(2);
    expect(container.querySelector('[data-stat="Trials"] [data-stat-figure]')).toHaveTextContent('1');
    expect(container.querySelector('[data-stat="Past-due subscriptions"] [data-stat-figure]')).toHaveTextContent('1');
    expect(screen.getByText(/unsupported pricing/)).toBeInTheDocument();
  });

  it('omits disconnected Stripe reports', () => {
    const { container } = render(<StripeReport report={null} days={7} nowMs={0} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows one-time receipts when the account has no subscription activity', () => {
    const empty = { ...latest, currency: 'USD', activeSubscriptions: 0, trials: 0, pastDue: 0, canceling: 0, mrrMinor: 0, paidCustomers: 0 };
    const day = { date: '2026-09-28', amountMinor: 941, sales: { salesMinor: 1000, refundsMinor: 0, feesMinor: 59, payments: 1, refunds: 0 } };
    const { container } = render(<StripeReport
      report={{ ...report, latest: empty, history: [empty] }}
      history={{ from: day.date, to: day.date, days: [day], reportedThrough: day.date,
        bySource: [{ source: 'stripe', provider: 'stripe', family: 'subs', displayName: 'Stripe subscriptions', currency: 'USD',
          clock: { timeZone: 'UTC', label: 'UTC', readyAfterMinute: 60 }, since: day.date, reportedThrough: day.date, days: [day] }] }}
      days={7} nowMs={Date.parse(empty.observedAt)}
    />);
    expect(container.querySelector('[data-stat="Net receipts"] [data-stat-figure]')).toHaveTextContent('$9.41');
    expect(container.querySelector('[data-stat="Payments"] [data-stat-figure]')).toHaveTextContent('1');
    expect(container.querySelector('[data-stat="Monthly recurring revenue"]')).toBeNull();
  });
});
