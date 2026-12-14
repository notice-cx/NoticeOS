import { Link } from 'react-router-dom';
import { SCHEDULES_WAITING } from '@shared/scheduled-jobs';
import { ArrowUpRight, CalendarClock, FileChartColumn, ScanSearch } from 'lucide-react';
import { type ReactNode } from 'react';
import { PageAnswer } from '@/components/surface/PageAnswer';
import { Button } from '@/components/ui/button';
import { WORKFLOW_STATE_LABEL, type WorkflowsPayload, type WorkflowState } from '@shared/workflows';
import '../../../public/brand/workspace.css';

export function RuntimeNotice({ data }: { data: WorkflowsPayload }) {
  if (data.runtimeFresh && !data.runtime?.error && data.historyAvailable && data.observationsFresh) return null;
  return <div role="status" data-status-for="system:scheduler" className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-warn/30 bg-warn/5 px-4 py-3 text-sm">
    <p>{!data.runtimeFresh ? 'The scheduler hasn’t reported recently, so we can’t confirm what’s running.'
      : !data.historyAvailable ? 'Run history is unavailable, so we can’t confirm which jobs succeeded.'
      : !data.observationsFresh ? 'The last run reports are too old to confirm what’s running.'
      : data.runtime?.error === SCHEDULES_WAITING ? 'Saved schedules could not be read. Jobs are waiting for them.'
      : 'The scheduler could not refresh its settings. Previously confirmed schedules remain active.'}</p>
    <Link className="inline-flex min-h-8 items-center gap-1 font-medium underline underline-offset-4" to="/health">Check system health <ArrowUpRight className="size-3.5" aria-hidden /></Link>
  </div>;
}

export const ATTENTION = new Set<WorkflowState>(['failed', 'unknown']);

/** The index's one sentence: how many need you (failed or unknown), else
 * that none do; the detail counts every other state once, in its label. */
export function workflowsAnswer(states: readonly WorkflowState[], noun: string): { answer: string; detail: string; mark: 'attention' | 'clear' | 'empty' } {
  const counts = new Map<WorkflowState, number>();
  for (const state of states) counts.set(state, (counts.get(state) ?? 0) + 1);
  const tally = (order: readonly WorkflowState[]) => order.filter((state) => counts.get(state)).map((state) => `${counts.get(state)} ${WORKFLOW_STATE_LABEL[state].toLowerCase()}`).join(' · ');
  if (states.length === 0) return { answer: `No ${noun} installed`, detail: '', mark: 'empty' };
  const attention = states.filter((state) => ATTENTION.has(state)).length;
  if (attention > 0) {
    return { answer: `${attention} of ${states.length} ${noun} need attention`, detail: tally(['failed', 'unknown', 'running', 'waiting', 'succeeded', 'skipped', 'paused', 'never']), mark: 'attention' };
  }
  return { answer: `No ${noun} need attention`, detail: tally(['running', 'waiting', 'succeeded', 'skipped', 'paused', 'never']), mark: 'clear' };
}

export function WorkflowsAnswer({ states, noun, attentionOnly, inspect }: {
  states: readonly WorkflowState[]; noun: string; attentionOnly: boolean; inspect: () => void;
}) {
  const answer = workflowsAnswer(states, noun);
  return <WorkflowLead {...answer} action={answer.mark === 'attention' &&
    <Button className="min-h-11" variant="outline" aria-pressed={attentionOnly} onClick={inspect}>
      {attentionOnly ? 'Show all' : 'Review issues'}
    </Button>} />;
}

export function WorkflowLead({ answer, detail, mark, action, id }: {
  answer: string; detail?: string; mark?: 'attention' | 'clear' | 'empty'; action?: ReactNode; id?: string;
}) {
  return <div className="workspace-feature" data-tone={mark === 'attention' ? 'attention' : undefined}>
    <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-5 p-5 @2xl:p-7">
      <div className="flex min-w-0 flex-1 basis-64 flex-col items-start gap-4">
        <PageAnswer id={id} answer={answer} detail={detail} className="max-w-prose"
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
