import type { HeldChange } from './outcome-learning.js';
import { scoreTaskCard, TASK_CARD_POLICY, type TaskCard } from './task-card.mjs';
import type { TaskChangeClass } from './task-change-class.mjs';
import type { NextWork, WorkSignal } from './work-selection.js';

/** One person's decision about a product for a while. It orders improvements
 * and never holds back a customer problem or necessary upkeep. */
export interface PortfolioPlanEntry {
  productId: string;
  choice: 'focus' | 'hold' | 'stop';
  /** An instant or calendar date the choice ends on; null until it is changed. */
  until: string | null;
  /** The calendar day `until` falls on where the person is. An instant alone
   * reads as the day before in every time zone ahead of UTC. */
  revisit?: string;
}

/** What a choice that holds improvements back is called wherever it is shown. */
export const PLAN_HOLDS = {
  hold: 'You put improvements here on hold.',
  stop: 'You stopped improvements here.',
} as const;

/** What `selectNextWork` chose for one product, with the facts it leaves out. */
export interface PortfolioSuggestion {
  work: NextWork;
  concern: WorkSignal['concern'];
  /** The days the evidence covers. */
  window: { start: string; end: string } | null;
  /** When the linked task closed, if it is closed. */
  closedAt: string | null;
  /** The value its own report estimates, in US dollars a month. */
  usdPerMonth: number | null;
}

/** A task that is ready, unassigned and not waiting for a person. */
export interface PortfolioTask {
  taskId: string;
  title: string;
  kind: 'repair' | 'upkeep' | 'improvement';
  /** The Ntasks priority, 0 highest. */
  priority: number;
  createdAt: string | null;
  card: TaskCard | null;
  /** The kind of change it makes, when somebody recorded it. */
  change?: TaskChangeClass | null;
}

export interface PortfolioProduct {
  productId: string;
  name: string;
  /** False when its reports could not be read. Its tasks can still be known. */
  read: boolean;
  /** The owner turned changes off here, so only problems and upkeep are chosen. */
  monitorOnly: boolean;
  goal: string | null;
  suggestions: readonly PortfolioSuggestion[];
  /** null means a missing or out-of-date task list. */
  tasks: readonly PortfolioTask[] | null;
  /** Tasks somebody is working on now. */
  underway: readonly Pick<PortfolioTask, 'taskId' | 'title' | 'kind'>[];
  /** Ideas that were turned down, by the task that holds each one. */
  setAside: readonly { taskId: string; title: string; at: string }[];
  /** Kinds of change on hold here after an incident. */
  held?: readonly HeldChange[];
  /** Tasks the person's active correction holds back, and when it ends. */
  paused?: { tasks: readonly { taskId: string; why: string }[]; until: string } | null;
  /** A running outcome check, with the date it is next read. */
  measuring: { next: string | null } | null;
  /** The parked task that returns first. */
  parkedUntil: string | null;
  /** Revenue this month in US dollars. null means nobody reported any. */
  revenueUsd: number | null;
}

export interface PortfolioInput {
  products: readonly PortfolioProduct[];
  plan?: readonly PortfolioPlanEntry[];
  operatorRateUsdPerMin: number;
  nowMs: number;
}

export type PortfolioUrgency = 'incident' | 'risk' | 'upkeep' | 'improvement';
export type PortfolioConfidence = 'high' | 'medium' | 'low';

export interface PortfolioReconsider {
  /** A calendar date somebody or something recorded, never one made up here. */
  on: string | null;
  /** The event, worded to follow "Reconsidered". */
  when: string;
}

interface Described {
  productId: string;
  name: string;
  why: string;
  taskId: string | null;
  confidence: PortfolioConfidence;
  /** The missing evidence that lowers the confidence, one sentence each. */
  gaps: string[];
}

export interface PortfolioNext extends Described {
  urgency: PortfolioUrgency;
  title: string;
  evidence: string | null;
  action: string;
  stop: string;
  /** Somebody is already working on its task. A problem stays first until its evidence clears. */
  started: boolean;
  /** The expected change a month in US dollars; null when nobody estimated it. */
  usdPerMonth: number | null;
  /** Choosing work never permits releasing it. */
  mayPublish: false;
}

export interface PortfolioWait extends Described {
  /** queued: compared and placed later. held: something recorded keeps it back.
   * idle: nothing to do was found. unread: nobody knows. */
  state: 'queued' | 'held' | 'idle' | 'unread';
  title: string | null;
  reconsider: PortfolioReconsider;
}

export interface PortfolioSelection {
  next: PortfolioNext | null;
  waiting: PortfolioWait[];
  policy: typeof TASK_CARD_POLICY;
  mayPublish: false;
}

interface Candidate {
  product: PortfolioProduct;
  key: string;
  urgency: PortfolioUrgency;
  title: string;
  because: string;
  evidence: string | null;
  action: string;
  stop: string;
  taskId: string | null;
  needsCheck: boolean;
  focused: boolean;
  /** Policy v1.0's score, null without a card. */
  score: number | null;
  usdPerMonth: number | null;
  gaps: string[];
  priority: number | null;
  createdMs: number | null;
  hold: { why: string; reconsider: PortfolioReconsider } | null;
}

const DAY_MS = 86_400_000;
/** Low-priority upkeep goes ahead of improvements once it has waited this long. */
export const UPKEEP_OVERDUE_DAYS = 28;

const URGENCIES: readonly PortfolioUrgency[] = ['incident', 'risk', 'upkeep', 'improvement'];
const NORMAL_PRIORITY = 2;

const text = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const normal = (title: string) => title.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
const day = (value: string) => value.slice(0, 10);

function instant(value: string | null): number | null {
  const at = value === null ? Number.NaN : Date.parse(value);
  return Number.isFinite(at) ? at : null;
}

/** A date that has passed is not when something will be looked at again. */
function upcoming(value: string | null, nowMs: number): string | null {
  return value !== null && instant(value) !== null && day(value) >= new Date(nowMs).toISOString().slice(0, 10) ? day(value) : null;
}

function planned(input: PortfolioInput, productId: string): PortfolioPlanEntry | null {
  const current = (input.plan ?? []).filter(entry => entry.productId === productId &&
    (entry.until === null || (instant(entry.until) ?? -Infinity) > input.nowMs));
  // Two choices about one product: the one that does less wins.
  return current.find(entry => entry.choice === 'stop') ?? current.find(entry => entry.choice === 'hold') ?? current[0] ?? null;
}

function urgencyOf(task: PortfolioTask, nowMs: number): PortfolioUrgency {
  if (task.kind === 'improvement') return 'improvement';
  if (task.kind === 'repair' && task.priority <= 0) return 'incident';
  const created = instant(task.createdAt);
  const overdue = created !== null && nowMs - created >= UPKEEP_OVERDUE_DAYS * DAY_MS;
  return overdue || task.priority <= (task.kind === 'repair' ? 2 : 1) ? 'upkeep' : 'improvement';
}

function checkOf({ measuring }: PortfolioProduct, nowMs: number): PortfolioReconsider {
  const on = upcoming(measuring?.next ?? null, nowMs);
  return { on, when: on ? 'when the running check is read' : 'when the running check has a result' };
}

function holdOf(input: PortfolioInput, product: PortfolioProduct, plan: PortfolioPlanEntry | null, candidate: Candidate,
  suggestion: PortfolioSuggestion | null, task: PortfolioTask | null): Candidate['hold'] {
  const { nowMs } = input;
  if (suggestion?.work.mode === 'wait') {
    return { why: suggestion.work.why,
      reconsider: suggestion.work.resume ? { on: null, when: suggestion.work.resume }
        : product.measuring ? checkOf(product, nowMs) : { on: null, when: 'when a new report arrives from the same source' } };
  }
  const pause = candidate.urgency === 'incident' ? undefined : product.paused?.tasks.find(row => row.taskId === candidate.taskId);
  if (pause) return { why: pause.why, reconsider: { on: upcoming(product.paused!.until, nowMs), when: 'when your correction ends or you undo it' } };
  if (candidate.urgency !== 'improvement') return null;
  if (!product.read) {
    return { why: 'Its reports couldn’t be read, so a problem there would not show here.',
      reconsider: { on: null, when: 'when its reports can be read again' } };
  }
  if (product.monitorOnly) {
    return { why: 'This product is set to monitor only.', reconsider: { on: null, when: 'when automation is enabled for it' } };
  }
  if (plan && plan.choice !== 'focus') {
    const on = plan.until && upcoming(plan.revisit ?? plan.until, nowMs);
    return { why: PLAN_HOLDS[plan.choice],
      reconsider: on ? { on, when: 'when your choice ends' } : { on: null, when: 'when you change that choice' } };
  }
  // A suggestion was already matched to the holds. A task nobody classified may be of the held kind.
  const held = suggestion ? undefined : product.held?.find(({ change }) => !task?.change || change === task.change);
  if (held) return { why: `Similar changes are on hold here. ${held.reason}`, reconsider: { on: null, when: 'when the hold ends' } };
  const aside = product.setAside.find(row => row.taskId === candidate.taskId || normal(row.title) === normal(candidate.title));
  // A later estimate, or a report that starts after the decision, is new evidence.
  const since = task?.card?.at ?? suggestion?.window?.start ?? null;
  if (aside && !(since !== null && (instant(since) ?? -Infinity) > (instant(aside.at) ?? Infinity))) {
    return { why: 'This idea was set aside before.', reconsider: { on: null, when: 'when new evidence supports it' } };
  }
  if (suggestion?.work.task?.status === 'closed' && suggestion.closedAt && suggestion.window &&
    day(suggestion.window.end) <= day(suggestion.closedAt)) {
    return { why: 'Its task is closed and no later report covers it.',
      reconsider: { on: null, when: 'when a report covers the days after the task closed' } };
  }
  if (product.underway.some(row => row.taskId === candidate.taskId || normal(row.title) === normal(candidate.title))) {
    return { why: 'Somebody is already working on this.', reconsider: { on: null, when: 'when that work is finished' } };
  }
  const current = product.underway.find(row => row.kind === 'improvement');
  if (current) {
    return { why: `“${current.title}” is already underway here. One improvement at a time keeps results readable.`,
      reconsider: { on: null, when: 'when that work is finished' } };
  }
  if (!suggestion && product.measuring) return { why: 'Another change could obscure the result being measured here.', reconsider: checkOf(product, nowMs) };
  if (candidate.score !== null && candidate.score <= 0) {
    return { why: 'Its own estimate shows no gain.', reconsider: { on: null, when: 'when the estimate changes' } };
  }
  return null;
}

function missingReads({ read, tasks }: PortfolioProduct): string[] {
  return [...(read ? [] : ['Its reports couldn’t be read.']), ...(tasks ? [] : ['The task list is missing or out of date.'])];
}

function candidatesOf(input: PortfolioInput, product: PortfolioProduct): Candidate[] {
  const { nowMs, operatorRateUsdPerMin } = input;
  const plan = planned(input, product.productId);
  const ready = product.tasks ?? [];

  function build(suggestion: PortfolioSuggestion | null, task: PortfolioTask | null): Candidate {
    const work = suggestion?.work ?? null;
    const problem = suggestion !== null && suggestion.concern !== 'improvement';
    const urgency = problem ? suggestion.work.mode === 'protect' ? 'incident' : 'risk'
      : task ? urgencyOf(task, nowMs) : 'improvement';
    const improving = urgency === 'improvement';
    const score = improving && task?.card ? scoreTaskCard(task.card, { operatorRateUsdPerMin }) : null;
    const usdPerMonth = improving ? score?.expectedPerMonth ?? suggestion?.usdPerMonth ?? null : null;
    const gaps = missingReads(product);
    if (urgency === 'risk') gaps.push('The problem hasn’t been confirmed yet.');
    if (improving) {
      if (work?.mode === 'check') gaps.push('The evidence still needs checking.');
      if (!work) gaps.push(product.goal ? 'No current report links it to this product’s goal.' : 'This product has no saved goal.');
      if (usdPerMonth === null) gaps.push('Nobody has estimated its value.');
    }
    if (work && !work.evidence.trim()) gaps.push('Its report gives no figures.');
    const candidate: Candidate = {
      product, urgency, score: score?.score ?? null, usdPerMonth, gaps,
      key: work ? `${work.source.kind}:${work.source.key}` : `task:${task!.taskId}`,
      title: (work ?? task!).title,
      because: problem ? suggestion.work.why
        : urgency === 'incident' ? 'This repair has top priority. Customer problems come before improvements.'
        : urgency === 'upkeep' ? 'Necessary upkeep comes before improvements.'
        : 'Nothing more urgent is ready, so an improvement can go ahead.',
      evidence: work?.evidence.trim() || task?.card?.note || null,
      action: work?.success ?? (task!.kind === 'repair' ? 'Reproduce the problem, then prepare one fix.' : 'Open the task and prepare one change.'),
      stop: work?.stop ?? (product.measuring ? 'Leave the pages being measured unchanged. Stop before publishing.' : 'Stop before publishing.'),
      taskId: work?.task?.taskId ?? task?.taskId ?? null,
      needsCheck: improving && work?.mode === 'check',
      focused: improving && plan?.choice === 'focus',
      priority: task?.priority ?? null, createdMs: instant(task?.createdAt ?? null), hold: null,
    };
    candidate.hold = holdOf(input, product, plan, candidate, suggestion, task);
    return candidate;
  }

  const linked = new Set<string>();
  const found = product.suggestions.map(suggestion => {
    const task = ready.find(row => row.taskId === suggestion.work.task?.taskId) ?? null;
    if (task) linked.add(task.taskId);
    return build(suggestion, task);
  });
  const seen = new Set(found.map(candidate => normal(candidate.title)));
  // One idea filed twice is one candidate, whichever order the list arrives in.
  for (const candidate of ready.filter(task => !linked.has(task.taskId)).map(task => build(null, task)).sort(compare)) {
    const title = normal(candidate.title);
    if (seen.has(title)) continue;
    seen.add(title);
    found.push(candidate);
  }
  return found.sort(compare);
}

/** What is at stake in dollars, as a class and an amount. A missing figure is a
 * class of its own: under every positive figure and over a known zero. */
function stake({ urgency, product, score, usdPerMonth }: Candidate): [number, number] {
  if (urgency === 'upkeep') return [0, 0];
  if (urgency !== 'improvement') {
    return product.revenueUsd === null ? [1, 0] : product.revenueUsd > 0 ? [0, product.revenueUsd] : [2, 0];
  }
  if (score !== null) return score > 0 ? [0, score] : [3, 0];
  return usdPerMonth !== null && usdPerMonth > 0 ? [1, usdPerMonth] : [2, 0];
}

interface Rule {
  order(a: Candidate, b: Candidate): number;
  /** Why `first` goes before `later`, from this rule alone. */
  reason(first: Candidate, later: Candidate): string;
}

// The order of these rules is the policy. Every explanation comes from the
// first rule that separates two candidates, so it can't disagree with the order.
const RULES: readonly Rule[] = [
  {
    order: (a, b) => URGENCIES.indexOf(a.urgency) - URGENCIES.indexOf(b.urgency),
    reason: ({ urgency, product: { name } }) => urgency === 'incident' ? `A customer problem on ${name} comes first.`
      : urgency === 'risk' ? `A possible customer problem on ${name} needs checking first.`
      : `Necessary upkeep on ${name} comes first.`,
  },
  {
    order: (a, b) => Number(b.focused) - Number(a.focused),
    reason: first => `You put ${first.product.name} first.`,
  },
  {
    order: (a, b) => {
      const [left, right] = [stake(a), stake(b)];
      return left[0] - right[0] || right[1] - left[1];
    },
    reason: (first, later) => {
      const known = stake(first)[0] === stake(later)[0];
      if (first.urgency !== 'improvement') {
        return known ? `${first.product.name} earned more this month, so more is at risk there.`
          : later.product.revenueUsd === null ? `${first.product.name} has revenue at risk. Nobody has reported revenue for ${later.product.name}.`
          : `${later.product.name} reported no revenue this month.`;
      }
      if (later.usdPerMonth === null) return `Nobody has estimated what this is worth on ${later.product.name}, so it can’t be compared in dollars yet.`;
      return known ? `The work on ${first.product.name} has a higher estimated return.`
        : `The estimate for ${later.product.name} leaves out how likely it is and what it costs.`;
    },
  },
  {
    order: (a, b) => Number(a.needsCheck) - Number(b.needsCheck),
    reason: (first, later) => `The evidence for ${first.product.name} is current. The evidence for ${later.product.name} needs checking.`,
  },
  {
    order: (a, b) => a.gaps.length - b.gaps.length,
    reason: (first, later) => `Less evidence is missing for ${first.product.name} than for ${later.product.name}.`,
  },
  {
    order: (a, b) => (a.priority ?? NORMAL_PRIORITY) - (b.priority ?? NORMAL_PRIORITY),
    reason: first => `The task for ${first.product.name} has a higher priority.`,
  },
  {
    order: (a, b) => a.createdMs === b.createdMs ? 0 : a.createdMs === null ? 1 : b.createdMs === null ? -1 : a.createdMs - b.createdMs,
    reason: first => `The task for ${first.product.name} has waited longer.`,
  },
  {
    order: (a, b) => text(a.product.productId, b.product.productId) || text(a.key, b.key),
    reason: () => 'Nothing on record separates the two, so Notice keeps them in a fixed order.',
  },
];

const compare = (a: Candidate, b: Candidate) => {
  for (const rule of RULES) {
    const order = rule.order(a, b);
    if (order !== 0) return order;
  }
  return 0;
};

const reason = (first: Candidate, later: Candidate) =>
  RULES.find(rule => rule.order(first, later) !== 0)?.reason(first, later) ?? '';

const confidence = (gaps: readonly string[]): PortfolioConfidence =>
  gaps.length === 0 ? 'high' : gaps.length === 1 ? 'medium' : 'low';

function described({ product, taskId, gaps }: Candidate) {
  return { productId: product.productId, name: product.name, taskId, confidence: confidence(gaps), gaps };
}

/** A product with no candidate. Work underway, a running check, no goal, no
 * report and nothing wrong are different facts. */
function quiet(product: PortfolioProduct, nowMs: number): PortfolioWait {
  const gaps = missingReads(product);
  const row = (state: 'idle' | 'unread', why: string, reconsider: PortfolioReconsider): PortfolioWait =>
    ({ productId: product.productId, name: product.name, state, title: null, taskId: null, why, reconsider, gaps, confidence: confidence(gaps) });
  if (!product.read) {
    return row('unread', 'Its reports couldn’t be read, so a problem there would not show here.',
      { on: null, when: 'when its reports can be read again' });
  }
  const current = product.underway[0];
  if (current) return row('idle', `“${current.title}” is already underway here.`, { on: null, when: 'when that work is finished' });
  if (product.measuring) return row('idle', 'The result of an earlier change is being measured here.', checkOf(product, nowMs));
  if (product.parkedUntil && upcoming(product.parkedUntil, nowMs)) {
    return row('idle', 'Its only waiting work is parked.', { on: upcoming(product.parkedUntil, nowMs), when: 'when the parked task returns' });
  }
  return product.goal
    ? row('idle', product.tasks ? 'Its current reports and tasks show nothing to work on.' : 'Its current reports show nothing to work on.', { on: null, when: 'when a new report or task arrives' })
    : row('idle', 'It has no saved goal, so its reports can’t be matched to one.', { on: null, when: 'when you save a goal' });
}

/** What a choice about one product can move, and the work no choice holds back. */
export interface PortfolioChoiceScope {
  /** The improvement that comes next there. */
  improvement: { title: string; taskId: string | null; evidence: string | null } | null;
  /** Why no improvement can start there now, whatever is chosen. */
  why: string | null;
  /** A problem or necessary upkeep that keeps its place. */
  kept: string | null;
}

export function portfolioChoiceScope(input: PortfolioInput, productId: string): PortfolioChoiceScope {
  const product = input.products.find(row => row.productId === productId);
  if (!product) return { improvement: null, why: null, kept: null };
  const candidates = candidatesOf({ ...input, plan: [] }, product);
  const improvements = candidates.filter(({ urgency }) => urgency === 'improvement');
  const open = improvements.find(({ hold }) => !hold);
  return {
    improvement: open ? { title: open.title, taskId: open.taskId, evidence: open.evidence } : null,
    why: open ? null : improvements[0]?.hold?.why ?? (candidates.length ? null : quiet(product, input.nowMs).why),
    kept: candidates.find(({ urgency }) => urgency !== 'improvement')?.title ?? null,
  };
}

/** Choose one job across every product and explain the rest. Problems go first,
 * then necessary upkeep, then improvements in the order of docs/04's score.
 * The answer depends only on the input, whatever order its lists arrive in. */
export function selectPortfolioWork(input: PortfolioInput): PortfolioSelection {
  const products = [...new Map(input.products.map(product => [product.productId, product])).values()]
    .sort((a, b) => text(a.productId, b.productId));
  const byProduct = products.map(product => ({ product, candidates: candidatesOf(input, product) }));
  const [first, second] = byProduct.flatMap(({ candidates }) => candidates).filter(({ hold }) => !hold).sort(compare);

  const queued: Candidate[] = [];
  const held: PortfolioWait[] = [];
  const rest: PortfolioWait[] = [];
  for (const { product, candidates } of byProduct) {
    const own = candidates.filter(candidate => candidate !== first);
    const open = own.find(({ hold }) => !hold);
    const back = own.find(({ hold }) => hold);
    if (open) queued.push(open);
    else if (back?.hold) held.push({ ...described(back), state: 'held', title: back.title, ...back.hold });
    else if (first?.product !== product) rest.push(quiet(product, input.nowMs));
  }
  held.sort((a, b) => text(a.reconsider.on ?? '9999', b.reconsider.on ?? '9999') || text(a.productId, b.productId));
  rest.sort((a, b) => Number(a.state === 'idle') - Number(b.state === 'idle'));

  return {
    next: first ? {
      ...described(first), urgency: first.urgency, title: first.title, evidence: first.evidence, action: first.action, stop: first.stop,
      started: first.product.underway.some(({ taskId }) => taskId === first.taskId),
      usdPerMonth: first.usdPerMonth,
      why: second && second.urgency === first.urgency && second.product !== first.product
        ? `${first.because} ${reason(first, second)}` : first.because,
      mayPublish: false,
    } : null,
    waiting: [
      ...queued.sort(compare).map((candidate): PortfolioWait => ({
        ...described(candidate), state: 'queued', title: candidate.title, why: reason(first!, candidate),
        reconsider: { on: null, when: `after the work on ${first!.product.name}, or sooner if the evidence changes` },
      })),
      ...held, ...rest,
    ],
    policy: TASK_CARD_POLICY,
    mayPublish: false,
  };
}
