import { Link } from 'react-router-dom';
import type { AnalysisExtraAnswer, AnalysisWaiting } from '@shared/analysis-workflows';
import { Button } from '@/components/ui/button';
import { formatCalendarDate, formatPeriodMonthLong, formatTimestamp, formatUsd } from '@/lib/format';
import { analysisWorkflowHref } from './analysis-workflow-links';

/** Why a run has not started, in one sentence. */
export const WAITING_REASON: Record<AnalysisWaiting['reason'], string> = {
  'kept-for-checks': 'The agent work left this month is kept for the weekly search reviews still due.',
  'awaiting-results': 'Runs without a result hold the agent work left this month.',
  'month-used': 'The agent work included this month is used up.',
  room: 'Enough agent work is available again, so this run starts within the hour.',
};

/** A run that was asked for and has not started. Only the owner is asked for an extra. */
export function WaitingRun({ waiting, owner, pending, error, answer }: {
  waiting: AnalysisWaiting;
  owner: boolean;
  pending: boolean;
  error?: string;
  answer: (input: AnalysisExtraAnswer) => void;
}) {
  const { workflowId, retryOf, requestedAt, reason, month, nextMonthAt, extra } = waiting;
  const heading = `waiting-${retryOf ?? 'run'}`;
  const amount = extra && formatUsd(extra.cents / 100, { cents: true });
  const reply = (value: AnalysisExtraAnswer['answer']) => { if (extra) answer({ retryOf, month, cents: extra.cents, answer: value }); };
  return <section aria-labelledby={heading} className="space-y-3 border-t border-border pt-5 text-sm">
    <div className="space-y-1">
      <h3 id={heading} className="text-base font-semibold">{retryOf ? 'Retry waiting to start' : 'Run waiting to start'}</h3>
      <p>{WAITING_REASON[reason]}</p>
      {reason === 'room' ? null : <p className="text-muted-foreground">
        {reason === 'awaiting-results' ? 'Recording a result releases what that run did not use. ' : null}
        Notice checks every hour and starts this run once enough is available. More is included from {formatCalendarDate(nextMonthAt.slice(0, 10))} (UTC).</p>}
      <p className="text-muted-foreground">Requested <time dateTime={requestedAt}>{formatTimestamp(requestedAt)}</time>
        {retryOf ? <> · <Link className="underline underline-offset-4" to={analysisWorkflowHref(workflowId, retryOf)}>View original run</Link></> : null}</p>
    </div>
    {!extra ? null : extra.answer === 'declined' ? <p>An owner chose to wait, so this run uses no extra agent work in {formatPeriodMonthLong(month)}.</p>
      : extra.answer === 'approved' ? <p>An owner allowed up to {amount} of extra agent work. This run starts within the hour.</p>
        : !owner ? <p>A workspace owner can allow extra agent work for this run.</p>
          : <div role="group" aria-labelledby={`${heading}-extra`} className="space-y-2">
            <h4 id={`${heading}-extra`} className="font-semibold">Start it now with up to {amount} of extra agent work?</h4>
            <p className="text-muted-foreground">Your answer covers this run in {formatPeriodMonthLong(month)} and nothing else.
              It gives no permission to change or publish a product. Nothing is charged in this release.</p>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" disabled={pending} onClick={() => reply('approved')}>Allow up to {amount}</Button>
              <Button type="button" variant="outline" disabled={pending} onClick={() => reply('declined')}>Keep waiting</Button>
            </div>
          </div>}
    {error ? <p role="alert" className="text-error">{error}</p> : null}
  </section>;
}
