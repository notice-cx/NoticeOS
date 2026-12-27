import { learnedPrediction, type GradedResult, type HeldChange, type PastResult, type Prediction, type PriorResult } from './outcome-learning.js';
import { TASK_CHANGE_CLASS_LABELS, type TaskChangeClass } from './task-change-class.mjs';

/** A caller supplies one product in one verified workspace. A signal key is
 * the same stable key used by the product's Ntasks handoff. */
export type WorkSource = { kind: 'finding' | 'alert'; key: string };
export type WorkSignal = WorkSource & {
  productId: string;
  title: string;
  evidence: string;
  quality: 'current' | 'partial' | 'stale';
  concern: 'harm' | 'risk' | 'improvement';
  /** The goal this evidence was matched to, never permission to ship. */
  supports: string | null;
  /** How the last attempt ended. Absent when nothing was tried, or when it
   * was and nobody recorded a result. */
  prior?: PriorResult;
  /** The stored check `prior` was read from. */
  past?: PastResult;
  /** The kind of change this would be. Absent when nobody recorded it, which
   * is not the same as a kind that is free to go ahead. */
  change?: TaskChangeClass;
  /** The chance of paying off as written on its task. */
  likelihood?: number;
};
export type WorkLink = WorkSource & { taskId: string; status: 'open' | 'closed' };

export interface ProductWork {
  productId: string;
  goal: string | null;
  signals: readonly WorkSignal[];
  stopped: readonly WorkSource[];
  /** A null target protects the whole product when its scope is unknown. */
  measuring: readonly (WorkSource | null)[];
  /** null means a missing or out-of-date task list. */
  tasks: readonly WorkLink[] | null;
  /** Compared releases with a recorded prediction. A caller may pass the whole
   * workspace's: predictions are kept by kind of change, not by product. */
  history?: readonly GradedResult[];
  /** Kinds of change on hold after an incident. */
  held?: readonly HeldChange[];
}

/** An idea left out because its last result made too little difference. */
export interface SetAside {
  source: WorkSource;
  title: string;
  past: PastResult;
}

export interface NextWork {
  source: WorkSource;
  mode: 'protect' | 'check' | 'prepare' | 'wait';
  title: string;
  why: string;
  evidence: string;
  success: string;
  stop: string;
  task: WorkLink | null;
  /** What ends a wait that no new report ends, worded to follow "Reconsidered". */
  resume?: string;
  /** The earlier result that led to this step. */
  past?: PastResult;
  /** Present when earlier results lowered the prediction for this kind of change. */
  prediction?: Prediction;
  setAside?: readonly SetAside[];
  /** A proposal cannot grant a new capability, even for a current failure or
   * after a proven gain. */
  mayPublish: false;
}

const matches = (a: WorkSource, b: WorkSource) => a.kind === b.kind && a.key === b.key;

/** Below every step someone could take now. */
const SET_ASIDE = 7;

interface Candidate { rank: number; factor: number; work: NextWork }

function choose(input: ProductWork, signal: WorkSignal): Candidate | null {
  const { kind, key, title, evidence, prior, past } = signal;
  const linked = input.tasks?.filter(t => matches(t, signal)) ?? [];
  const task = linked.find(t => t.status === 'open') ?? linked[0] ?? null;
  const risk = signal.concern !== 'improvement' || prior === 'harm';
  const goalMatch = !!input.goal?.trim() && signal.supports === input.goal;
  if (!risk && !goalMatch) return null;
  const measured = input.measuring.some(target => target === null || matches(target, signal));
  const prediction = signal.change && learnedPrediction(input.history ?? [], signal.change, signal.likelihood ?? null);
  const make = (rank: number, mode: NextWork['mode'], why: string, success: string, stop: string, resume?: string): Candidate => ({
    rank, factor: prediction?.factor ?? 1,
    work: { source: { kind, key }, mode, title, why, evidence, success, stop, task,
      ...(resume && { resume }), ...(past && { past }), ...(prediction && { prediction }), mayPublish: false },
  });
  const after = (reason: string) => past ? `${past.summary} ${reason}` : reason;

  // A stopped idea must not suppress a newly observed customer problem.
  if (signal.concern === 'harm' && signal.quality === 'current' && evidence.trim()) {
    return make(0, 'protect', 'Customer problems come before improvements.',
      'Check the affected step against the last working version.',
      measured ? 'Leave the comparison intact and ask the owner to review the failure.'
        : 'Confirm who can restore it before making any changes.');
  }
  if (input.stopped.some(source => matches(source, signal))) return null;
  const refiled = !!past?.tasks.length && linked.some(t => t.status === 'open' && !past.tasks.includes(t.taskId));
  if (prior === 'little-effect' && !refiled) {
    return past ? make(SET_ASIDE, 'wait', after('That is too little to repeat it.'),
      'Choose a different change, or file a new task that says what is new.',
      'Leave this alone until there is new evidence.', 'when somebody files a new task for it') : null;
  }
  if (measured) {
    return make(6, 'wait', 'Another change could obscure the result.',
      'Read the original comparison at its planned check.', 'Leave the measured experience unchanged.');
  }
  // A hold stops new changes. Reading the reports about a problem is still allowed.
  const hold = risk ? undefined : input.held?.find(item => item.change === signal.change);
  if (hold) {
    return make(5, 'wait', `Changes of this kind (${TASK_CHANGE_CLASS_LABELS[hold.change]}) are on hold. ${hold.reason}`,
      'Ask the owner to review what happened and clear the hold.',
      'Prepare nothing similar until the owner clears it.', 'when the hold ends');
  }
  if (signal.quality === 'stale') {
    return make(5, 'wait', 'The available evidence is out of date.',
      'Wait for a fresh report from the same source.', 'Keep the product unchanged while the source is unavailable.');
  }
  if (prior === 'harm') {
    return make(1, 'check', after(past?.compared === false
      ? 'Something else may be the cause, so check before repeating the change.'
      : 'Don’t repeat the change.'),
    'Confirm that the earlier version works and customers can finish the affected step.',
    'Stop there. Only the owner can decide to try this again.');
  }
  if (prior === 'little-effect') {
    return make(risk ? 1 : 4, 'check', after('Someone has filed it again since.'),
      'Find out what is different this time before preparing it.', 'Stop if nothing has changed since that result.');
  }
  if (prior === 'unclear') {
    return make(risk ? 1 : 4, 'check', after('That can’t show whether the change worked.'),
      'Plan a comparison that can: one group gets the change and a similar group doesn’t.',
      'Don’t build on the change until a comparison settles it.');
  }
  if (prior === 'unmeasured') {
    return make(risk ? 1 : 4, 'check', after('A missing result is not a failed one.'),
      'Recover the missing days or repair the source, then read the result.',
      'Neither repeat nor drop the idea until it has a result.');
  }
  if (prior === 'gain' && risk) {
    return make(1, 'check', after('The problem is still being reported.'),
      'Check that the improvement is still in place for the people it reached.',
      'Stop if the report no longer matches what customers see.');
  }
  if (task?.status === 'closed' && prior !== 'gain') {
    return make(risk ? 1 : 4, 'check', 'This was tried before. Check the result before repeating it.',
      'Compare customer outcomes after the previous attempt.', 'Stop if it’s resolved or the result is missing.');
  }
  if (risk) {
    return make(1, 'check', 'Customers may be affected. Verify that before starting improvements.',
      'Reproduce the reported problem and identify the affected step.', 'Stop if the report no longer matches what customers see.');
  }
  if (!input.tasks || signal.quality !== 'current' || !evidence.trim()) {
    return make(4, 'check', after(!input.tasks ? 'Check existing work in Ntasks before preparing a new task.'
      : 'This relates to your goal, but the evidence needs checking.'),
    'Confirm the same pattern in a current report and check for work already underway.',
    'Stop if the reports disagree or existing work already covers this.');
  }
  if (!signal.change && input.held?.length) {
    return make(4, 'check', `Some changes are on hold and this one has no recorded kind. ${input.held[0]!.reason}`,
      'Record what kind of change this is on its task.', 'Prepare nothing until it’s clear that the hold doesn’t cover it.');
  }
  // One result changes the step, never the place in line.
  const rank = task?.status === 'open' ? 2 : 3;
  if (prior === 'gain') {
    return make(rank, 'prepare', after('It’s worth offering to more people.'),
      'Prepare the same change for a larger group and keep a similar group without it.',
      'Stop before publishing. One good result doesn’t widen what agents may do.');
  }
  return make(rank, 'prepare', task ? 'There’s already an open task about this part of your goal.'
    : 'Recent reports relate to your goal. Less certain ideas can wait.',
  'Choose one change to test. Define what to compare and when to check.',
  'Stop before publishing or if the test could disrupt a customer action.');
}

/** Offer at most one preparation job. Never count repeated notifications as
 * corroboration or use a closed task as proof of a successful change. Among
 * equally placed ideas, a kind of change whose predictions have repeatedly been
 * too high comes after the others. */
export function selectNextWork(input: ProductWork): NextWork | null {
  const candidates = new Map<string, Candidate>();
  for (const signal of input.signals) {
    if (signal.productId !== input.productId || !signal.key.trim() || !signal.title.trim()) continue;
    const item = choose(input, signal);
    if (!item) continue;
    const key = JSON.stringify([signal.kind, signal.key]);
    const prior = candidates.get(key);
    if (!prior || item.rank < prior.rank) candidates.set(key, item);
  }
  const [first, ...rest] = [...candidates.values()].sort((a, b) => a.rank - b.rank || b.factor - a.factor);
  if (!first) return null;
  const setAside = rest.flatMap(({ rank, work: { source, title, past } }) => rank === SET_ASIDE && past ? [{ source, title, past }] : []);
  return setAside.length ? { ...first.work, setAside } : first.work;
}
