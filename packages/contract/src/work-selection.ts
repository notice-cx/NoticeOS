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
  prior?: 'little-effect' | 'unclear' | 'harm';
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
  /** A proposal cannot grant a new capability, even for a current failure. */
  mayPublish: false;
}

const matches = (a: WorkSource, b: WorkSource) => a.kind === b.kind && a.key === b.key;

function choose(input: ProductWork, signal: WorkSignal): { rank: number; work: NextWork } | null {
  const { kind, key, title, evidence } = signal;
  const linked = input.tasks?.filter(t => matches(t, signal)) ?? [];
  const task = linked.find(t => t.status === 'open') ?? linked[0] ?? null;
  const risk = signal.concern !== 'improvement' || signal.prior === 'harm';
  const goalMatch = !!input.goal?.trim() && signal.supports === input.goal;
  if (!risk && !goalMatch) return null;
  const measured = input.measuring.some(target => target === null || matches(target, signal));
  const make = (rank: number, mode: NextWork['mode'], why: string, success: string, stop: string) => ({
    rank, work: { source: { kind, key }, mode, title, why, evidence, success, stop, task, mayPublish: false as const },
  });

  // A stopped idea must not suppress a newly observed customer problem.
  if (signal.concern === 'harm' && signal.quality === 'current' && evidence.trim()) {
    return make(0, 'protect', 'Customer problems come before improvements.',
      'Check the affected step against the last working version.',
      measured ? 'Leave the comparison intact and ask the owner to review the failure.'
        : 'Confirm who can restore it before making any changes.');
  }
  if (input.stopped.some(source => matches(source, signal)) || signal.prior === 'little-effect') return null;
  if (measured) {
    return make(6, 'wait', 'Another change could obscure the result.',
      'Read the original comparison at its planned check.', 'Leave the measured experience unchanged.');
  }
  if (signal.quality === 'stale') {
    return make(5, 'wait', 'The available evidence is out of date.',
      'Wait for a fresh report from the same source.', 'Keep the product unchanged while the source is unavailable.');
  }
  if (task?.status === 'closed' || signal.prior) {
    return make(risk ? 1 : 4, 'check', 'This was tried before. Check the result before repeating it.',
      'Compare customer outcomes after the previous attempt.', 'Stop if it’s resolved or the result is missing.');
  }
  if (risk) {
    return make(1, 'check', 'Customers may be affected. Verify that before starting improvements.',
      'Reproduce the reported problem and identify the affected step.', 'Stop if the report no longer matches what customers see.');
  }
  if (!input.tasks || signal.quality !== 'current' || !evidence.trim()) {
    return make(4, 'check', !input.tasks ? 'Check existing work in Ntasks before preparing a new task.'
      : 'This relates to your goal, but the evidence needs checking.',
    'Confirm the same pattern in a current report and check for work already underway.',
    'Stop if the reports disagree or existing work already covers this.');
  }
  return make(task ? 2 : 3, 'prepare', task ? 'There’s already an open task about this part of your goal.'
    : 'Recent reports relate to your goal. Less certain ideas can wait.',
  'Choose one change to test. Define what to compare and when to check.',
  'Stop before publishing or if the test could disrupt a customer action.');
}

/** Offer at most one preparation job. Never count repeated notifications as
 * corroboration or use a closed task as proof of a successful change. */
export function selectNextWork(input: ProductWork): NextWork | null {
  const candidates = new Map<string, NonNullable<ReturnType<typeof choose>>>();
  for (const signal of input.signals) {
    if (signal.productId !== input.productId || !signal.key.trim() || !signal.title.trim()) continue;
    const item = choose(input, signal);
    if (!item) continue;
    const key = JSON.stringify([signal.kind, signal.key]);
    const prior = candidates.get(key);
    if (!prior || item.rank < prior.rank) candidates.set(key, item);
  }
  return [...candidates.values()].sort((a, b) => a.rank - b.rank)[0]?.work ?? null;
}
