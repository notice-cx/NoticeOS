import { Link } from 'react-router-dom';
import { SCHEDULES_WAITING } from '@shared/scheduled-jobs';
import { ArrowRight, ArrowUpRight, CalendarClock, CircleAlert, CircleHelp, FileChartColumn, ScanSearch } from 'lucide-react';
import { type ReactNode } from 'react';
import { PageAnswer } from '@/components/surface/PageAnswer';
import { Button } from '@/components/ui/button';
import { WORKFLOW_STATE_LABEL, decidingRun, failingSiteNames, type WorkflowsPayload, type WorkflowState, type WorkflowSummary } from '@shared/workflows';
import '../../../public/brand/workspace.css';

export function RuntimeNotice({ data }: { data: WorkflowsPayload }) {
  if (data.runtimeFresh && !data.runtime?.error && data.historyAvailable && data.observationsFresh) return null;
  return <div role="status" data-status-for="system:scheduler" className="flex flex-wrap items-center justify-between gap-3 border-s-2 border-warn ps-4 py-1 text-sm">
    <p>{!data.runtimeFresh ? 'The scheduler hasn’t reported recently, so we can’t confirm what’s running.'
      : !data.historyAvailable ? 'Run history is unavailable, so we can’t confirm which jobs succeeded.'
      : !data.observationsFresh ? 'The last run reports are too old to confirm what’s running.'
      : data.runtime?.error === SCHEDULES_WAITING ? 'Saved schedules could not be read. Jobs are waiting for them.'
      : 'The scheduler could not refresh its settings. Previously confirmed schedules remain active.'}</p>
    <Link className="inline-flex min-h-8 items-center gap-1 font-medium underline underline-offset-4" to="/health">Check system health <ArrowUpRight className="size-3.5" aria-hidden /></Link>
  </div>;
}

export const ATTENTION = new Set<WorkflowState>(['failed', 'unknown']);

/** Why no state on the page can be confirmed, or null when they can. */
export function unconfirmedReason(data: Pick<WorkflowsPayload, 'runtimeFresh' | 'historyAvailable' | 'observationsFresh'>): string | null {
  return !data.runtimeFresh ? 'The scheduler hasn’t reported recently'
    : !data.historyAvailable ? 'Run history is unavailable'
    : !data.observationsFresh ? 'The last run reports are too old'
    : null;
}

/** A failure stays known while its state can no longer be confirmed: the run
 * that decides the state failed and nothing has settled it since. */
export function knownFailure(summary: WorkflowSummary, state: WorkflowState, data: Pick<WorkflowsPayload, 'runtime'>): boolean {
  return state === 'failed' || state === 'unknown' && decidingRun(summary)?.state === 'failed'
    && data.runtime?.jobs.find((job) => job.id === summary.id)?.enabled !== false;
}

/** What a row says about its known failure. The run that failed can be older
 * than the latest one, which another product's run may have passed, so only a
 * failed latest run is called the last run. */
export function failureNote(summary: Pick<WorkflowSummary, 'failingSites' | 'latest' | 'unresolved'>): string {
  const names = failingSiteNames(summary);
  return names ? `Failed for ${names}` : summary.unresolved ? 'An earlier run failed' : 'Last run failed';
}

const ORDER: readonly WorkflowState[] = ['failed', 'unknown', 'running', 'waiting', 'succeeded', 'skipped', 'paused', 'never'];

export interface WorkflowsSummary {
  answer: string;
  detail: string;
  mark: 'failed' | 'unknown' | 'clear' | 'empty';
}

/** The index's one sentence. Known failures come first. A state nobody can
 * confirm reads as unknown, never as a count of problems. The detail counts
 * every other state once, or says why none can be confirmed. */
export function workflowsAnswer(rows: readonly { state: WorkflowState; failed: boolean }[], noun: 'workflows' | 'operations', reason: string | null = null): WorkflowsSummary {
  const total = rows.length;
  if (total === 0) return { answer: `No ${noun} installed`, detail: '', mark: 'empty' };
  const failed = rows.filter((row) => row.failed).length;
  const tally = ORDER.flatMap((state) => {
    const count = rows.filter((row) => row.state === state && !row.failed).length;
    return count ? [`${count} ${WORKFLOW_STATE_LABEL[state].toLowerCase()}`] : [];
  }).join(' · ');
  if (failed > 0) return { answer: `${failed} of ${total} ${noun} failed`, detail: tally, mark: 'failed' };
  const unknown = rows.filter((row) => row.state === 'unknown').length;
  if (unknown === total) return { answer: `${noun === 'workflows' ? 'Workflow' : 'Operation'} status is unknown`, detail: reason ?? tally, mark: 'unknown' };
  if (unknown > 0) return { answer: `Status unknown for ${unknown} of ${total} ${noun}`, detail: tally, mark: 'unknown' };
  return { answer: `No ${noun} need attention`, detail: tally, mark: 'clear' };
}

export function WorkflowsAnswer({ rows, data, noun, attentionOnly, inspect }: {
  rows: readonly { state: WorkflowState; summary: WorkflowSummary }[]; data: WorkflowsPayload;
  noun: 'workflows' | 'operations'; attentionOnly: boolean; inspect: () => void;
}) {
  const reason = unconfirmedReason(data);
  const answer = workflowsAnswer(rows.map(({ state, summary }) => ({ state, failed: knownFailure(summary, state, data) })), noun, reason);
  // One place says why nothing can be confirmed: the heading, or the notice
  // above it while the heading reports a failure.
  if (answer.mark === 'unknown' && reason) return <div role="status" data-status-for="system:scheduler">
    <WorkflowLead {...answer} action={<Button asChild className="min-h-11" variant="outline">
      <Link to="/health">Check system health <ArrowRight aria-hidden /></Link>
    </Button>} />
  </div>;
  return <>
    <RuntimeNotice data={data} />
    <WorkflowLead {...answer} action={(answer.mark === 'failed' || answer.mark === 'unknown') &&
      <Button className="min-h-11" variant="outline" aria-pressed={attentionOnly} onClick={inspect}>
        {attentionOnly ? 'Show all' : 'Review issues'}
      </Button>} />
  </>;
}

export function WorkflowLead({ answer, detail, mark, action, id }: {
  answer: string; detail?: string; mark?: WorkflowsSummary['mark']; action?: ReactNode; id?: string;
}) {
  return <div className="workspace-feature" data-tone={mark === 'failed' || mark === 'unknown' ? 'attention' : undefined}>
    <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-5 py-3 @2xl:py-4">
      <div className="flex min-w-0 flex-1 basis-64 flex-col items-start gap-4">
        <PageAnswer id={id} answer={answer} detail={detail} className="max-w-prose"
          mark={mark === 'failed' ? <CircleAlert aria-hidden className="size-6 shrink-0 text-error" />
            : mark === 'unknown' ? <CircleHelp aria-hidden className="size-6 shrink-0 text-warn" /> : undefined}
          marks={mark ? { 'data-workflows-answer': mark } : {}} />
        {action}
      </div>
      <div aria-hidden className="workspace-drawing h-24 w-56 max-w-full">
        <svg viewBox="0 0 224 96">
          <path d="M24 48h31q10 0 10-10V31q0-10 10-10h33M112 22h35q12 0 12 12v27q0 11 11 11h30" />
          <path d="M24 48v17q0 11 11 11h46M112 22v45q0 9 9 9h78" strokeDasharray="4 5" opacity=".48" />
          <circle cx="86" cy="76" r="3" fill="currentColor" />
          <path d="M153 45l6 6 6-6" strokeWidth="2.5" />
        </svg>
        <span className="start-0 top-6 size-12 border border-border bg-card"><CalendarClock className="size-6" /></span>
        <span className="start-[50%] top-0 size-12 -translate-x-1/2 bg-primary text-primary-foreground"><ScanSearch className="size-6" /></span>
        <span className="end-0 bottom-0 size-12 border border-border bg-card text-financial-revenue"><FileChartColumn className="size-6" /></span>
      </div>
    </div>
  </div>;
}
