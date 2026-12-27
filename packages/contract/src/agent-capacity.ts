// The agent work a hosted workspace's month includes: what runs already hold,
// what is kept back, and whether another run may start. Costs are US cents at
// the standard rates of the synthetic cost example
// (scripts/service-economics.rates.json); scripts/service-economics.test.mjs
// fails when the two differ. No provider bill reaches this release, so a run is
// counted by the steps it took. A person sees money only when asked to allow
// extra work.

/** `check` reviews a product on a schedule. `improvement` looks for something to change. */
export type AgentJobSize = 'check' | 'improvement';
/** In the order they get capacity. `recovery` repeats a run that already ended. */
export const AGENT_WORK_ORDER = ['check', 'recovery', 'improvement'] as const;
export type AgentWorkKind = typeof AGENT_WORK_ORDER[number];

export const AGENT_STEP_CENTS = Object.freeze({ attempt: 170, retry: 150, check: 55, restore: 95 });

/** What the cost example leaves for agent work in a month, after hosting,
 * support, storage, monitoring and payment fees: $14.13 with one product and
 * $37.73 with five. The steps between and beyond those two are equal. */
const FIRST_PRODUCT_CENTS = 1413;
const NEXT_PRODUCT_CENTS = 590;
export const includedAgentCents = (products: number): number =>
  FIRST_PRODUCT_CENTS + NEXT_PRODUCT_CENTS * (Math.max(1, products) - 1);

const { attempt, retry, check, restore } = AGENT_STEP_CENTS;
/** `after` follows a result. `undo` puts a harmful change back and checks again. */
const STEPS = {
  improvement: { first: attempt, again: retry, after: check, undo: restore + check },
  check: { first: check, again: check, after: 0, undo: 0 },
} as const satisfies Record<AgentJobSize, object>;

/** One job is a run and every repeat of it in the same month. */
export interface AgentJob {
  size: AgentJobSize;
  /** False when the first run belongs to an earlier month: only its repeats count here. */
  first: boolean;
  repeats: number;
  /** `open` until every run has a result: its agent may still be working, or may
   * have stopped without saying so. Either way the cost is not known yet. */
  state: 'open' | 'failed' | 'done';
}

/** What a job holds. An open job holds its full possible cost, so an unknown
 * cost is never counted as free. A result releases only the steps that can no
 * longer happen: after a first failure one repeat, its check and its undo can. */
export function agentJobCents({ size, first, repeats, state }: AgentJob): number {
  const steps = STEPS[size];
  const taken = (first ? steps.first : 0) + steps.again * repeats;
  if (state === 'done') return taken + steps.after;
  const mayRepeat = first && repeats === 0;
  if (state === 'failed' && !mayRepeat) return taken;
  return taken + (mayRepeat ? steps.again : 0) + steps.after + steps.undo;
}

const NEW_JOB = { first: true, repeats: 0, state: 'open' } as const;
export const newJobCents = (size: AgentJobSize): number => agentJobCents({ size, ...NEW_JOB });

export interface AgentMonth { key: string; start: string; end: string }

/** The UTC calendar month, as for the data budget. */
export function agentMonth(at: Date): AgentMonth {
  const start = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
  const end = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1));
  return { key: start.toISOString().slice(0, 7), start: start.toISOString(), end: end.toISOString() };
}

const WEEK_MINUTES = 7 * 24 * 60;
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** How often a weekly time comes after `from` and before `to`. A clock change
 * moves one by an hour at most, which matters only at the very end of a month. */
export function weeklyTimesBetween(
  schedule: { weekday: number; hour: number; minute: number; timeZone: string }, from: Date, to: Date,
): number {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: schedule.timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit',
    hourCycle: 'h23' }).formatToParts(from);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(item => item.type === type)?.value ?? '';
  const now = DAYS.indexOf(part('weekday')) * 1440 + Number(part('hour')) * 60 + Number(part('minute'));
  const due = schedule.weekday * 1440 + schedule.hour * 60 + schedule.minute;
  const wait = ((due - now + WEEK_MINUTES) % WEEK_MINUTES || WEEK_MINUTES) - (from.getTime() % 60_000) / 60_000;
  const left = (to.getTime() - from.getTime()) / 60_000 - wait;
  return left <= 0 ? 0 : Math.ceil(left / WEEK_MINUTES);
}

export interface AgentCapacity {
  included: number;
  /** Held by this month's jobs, less what an owner allowed as extra for them. */
  used: number;
  /** The part of `used` that only jobs without a result still hold. */
  unsettled: number;
  /** Kept for the checks still due this month. */
  kept: number;
}

/** `checksAhead` counts every check due before the month ends. One a week for
 * each product is included, so more schedules never keep back the whole month. */
export function agentCapacity(input: {
  products: number;
  jobs: readonly (AgentJob & { allowedCents?: number })[];
  checksAhead: number;
  at: Date;
}): AgentCapacity {
  const weeksLeft = Math.ceil((Date.parse(agentMonth(input.at).end) - input.at.getTime()) / (WEEK_MINUTES * 60_000));
  let used = 0, unsettled = 0;
  for (const job of input.jobs) {
    const held = (cents: number) => Math.max(0, cents - (job.allowedCents ?? 0));
    used += held(agentJobCents(job));
    if (job.state === 'open') unsettled += held(agentJobCents(job)) - held(agentJobCents({ ...job, state: 'done' }));
  }
  return { included: includedAgentCents(input.products), used, unsettled,
    kept: Math.min(input.checksAhead, Math.max(1, input.products) * weeksLeft) * newJobCents('check') };
}

/** Why a run waits. `kept-for-checks`: it would take what the weekly checks
 * need. `awaiting-results`: runs without a result hold what it needs.
 * `month-used`: neither would free enough. */
export type AgentWaitReason = 'kept-for-checks' | 'awaiting-results' | 'month-used';
export type AgentWorkDecision =
  | { kind: 'start'; usesAllowance: boolean }
  /** Waits for capacity by itself. Nobody is asked anything. */
  | { kind: 'wait'; reason: AgentWaitReason }
  /** Also waits. The owner may allow up to `cents` more for this run, this month. */
  | { kind: 'ask'; reason: AgentWaitReason; cents: number };

/** `cents` is what the run would add to what its job already holds. A repeat
 * the job still holds capacity for adds nothing, so it always starts. */
export function decideAgentWork(capacity: AgentCapacity, work: {
  kind: AgentWorkKind;
  /** Started by the timer, not asked for by a person. */
  scheduled: boolean;
  cents: number;
  /** Extra an owner allowed for this run this month. */
  allowedCents?: number;
}): AgentWorkDecision {
  const left = capacity.included - capacity.used;
  // A scheduled check is what the kept part is for.
  const free = left - (work.kind === 'check' && work.scheduled ? 0 : capacity.kept);
  if (work.cents <= Math.max(0, free)) return { kind: 'start', usesAllowance: false };
  if (work.allowedCents && work.cents - work.allowedCents <= Math.max(0, free)) return { kind: 'start', usesAllowance: true };
  const reason: AgentWaitReason = work.cents <= left ? 'kept-for-checks'
    : work.cents <= free + capacity.unsettled ? 'awaiting-results' : 'month-used';
  // A scheduled improvement waits quietly. A check must not be missed in silence.
  return work.scheduled && work.kind === 'improvement' ? { kind: 'wait', reason } : { kind: 'ask', reason, cents: work.cents };
}
