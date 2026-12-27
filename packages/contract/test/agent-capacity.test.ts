import { describe, expect, it } from 'vitest';
import {
  agentCapacity, agentJobCents, agentMonth, decideAgentWork, includedAgentCents, newJobCents, weeklyTimesBetween, type AgentJob,
} from '../src/agent-capacity.js';

const START = new Date('2026-12-01T00:00:00Z');
const LAST_WEEK = new Date('2026-12-28T00:00:00Z');
const job = (change: Partial<AgentJob & { allowedCents: number }> = {}) =>
  ({ size: 'improvement' as const, first: true, repeats: 0, state: 'open' as const, ...change });
const capacity = (jobs: ReturnType<typeof job>[], checksAhead = 0, at = START, products = 1) => agentCapacity({ products, jobs, checksAhead, at });
const improvement = { kind: 'improvement', scheduled: false, cents: newJobCents('improvement') } as const;
const check = { kind: 'check', cents: newJobCents('check') } as const;

describe('what one job holds', () => {
  it('holds its full possible cost while it has no result, and releases only what can no longer happen', () => {
    const open = agentJobCents(job());
    // The repeat can still run, so the first failure frees nothing.
    expect(agentJobCents(job({ state: 'failed' }))).toBe(open);
    // Repeating it uses what it already holds.
    expect(agentJobCents(job({ repeats: 1 }))).toBe(open);
    // Both attempts happened. The check and the undo no longer can.
    expect(agentJobCents(job({ repeats: 1, state: 'failed' }))).toBe(170 + 150);
    expect(agentJobCents(job({ state: 'done' }))).toBe(170 + 55);
    expect(agentJobCents(job({ repeats: 1, state: 'done' }))).toBe(170 + 150 + 55);
  });

  it('never releases an attempt that ran, whatever its result', () => {
    for (const size of ['check', 'improvement'] as const) for (const repeats of [0, 1, 2, 5]) {
      const [open, failed, done] = (['open', 'failed', 'done'] as const).map(state => agentJobCents({ size, first: true, repeats, state }));
      expect(open).toBeGreaterThanOrEqual(failed!);
      expect(open).toBeGreaterThanOrEqual(done!);
      expect(agentJobCents({ size, first: true, repeats: repeats + 1, state: 'failed' })).toBeGreaterThan(repeats ? failed! : 0);
    }
  });
});

describe('whether more agent work may start', () => {
  it('keeps the checks still due before it starts an improvement, and gives that part to the checks', () => {
    const busy = capacity([job(), job({ state: 'done' })], 4);
    expect(busy.included - busy.used).toBeGreaterThan(improvement.cents);
    expect(decideAgentWork(busy, improvement)).toEqual({ kind: 'ask', reason: 'kept-for-checks', cents: improvement.cents });
    expect(decideAgentWork(busy, { ...check, scheduled: true })).toEqual({ kind: 'start', usesAllowance: false });
    expect(decideAgentWork(capacity([job(), job({ state: 'done' })]), improvement)).toEqual({ kind: 'start', usesAllowance: false });
  });

  it('lets every scheduled check of the month start after improvements took all they may', () => {
    const jobs = [];
    while (decideAgentWork(capacity(jobs, 5), improvement).kind === 'start') jobs.push(job());
    expect(jobs.length).toBeGreaterThan(0);
    for (let ahead = 4; ahead >= 0; ahead--) {
      expect(decideAgentWork(capacity(jobs, ahead), { ...check, scheduled: true }).kind).toBe('start');
      jobs.push(job({ size: 'check' as never }));
    }
  });

  it('leaves room for an improvement however many weekly checks are saved', () => {
    for (const products of [1, 2, 5, 20]) {
      expect(decideAgentWork(capacity([], 640, START, products), improvement).kind, String(products)).toBe('start');
    }
  });

  it('lets a scheduled improvement wait quietly, and asks when a person wanted it or a check would be missed', () => {
    const full = capacity([job(), job()]);
    expect(decideAgentWork(full, { ...improvement, scheduled: true })).toEqual({ kind: 'wait', reason: 'awaiting-results' });
    expect(decideAgentWork(full, improvement)).toMatchObject({ kind: 'ask', cents: improvement.cents });
    const spent = capacity(Array(6).fill(job({ state: 'done' })), 0, LAST_WEEK);
    expect(decideAgentWork(spent, { ...check, scheduled: true })).toEqual({ kind: 'ask', reason: 'month-used', cents: check.cents });
  });

  it('repeats a failed run that still holds its repeat even when nothing is left', () => {
    const failed = job({ state: 'failed' });
    const full = capacity([failed, job(), job({ state: 'done' }), job({ state: 'done' })], 4);
    expect(full.used).toBeGreaterThan(full.included);
    const cents = agentJobCents({ ...failed, repeats: 1, state: 'open' }) - agentJobCents(failed);
    expect(decideAgentWork(full, { kind: 'recovery', scheduled: false, cents })).toEqual({ kind: 'start', usesAllowance: false });
  });

  it('uses included work before an allowed extra, and an extra covers its own run and no other', () => {
    const allowed = { ...improvement, allowedCents: improvement.cents };
    expect(decideAgentWork(capacity([]), allowed)).toEqual({ kind: 'start', usesAllowance: false });
    const full = capacity([job(), job()]);
    expect(decideAgentWork(full, allowed)).toEqual({ kind: 'start', usesAllowance: true });
    expect(decideAgentWork(full, { ...improvement, allowedCents: improvement.cents - 400 }).kind).toBe('ask');
    // The run it paid for leaves the included balance as it was.
    expect(capacity([job(), job(), job({ allowedCents: improvement.cents })])).toEqual(full);
    expect(capacity([job(), job(), job({ allowedCents: improvement.cents, repeats: 2 })]).used).toBeGreaterThan(full.used);
  });
});

describe('the month', () => {
  it('is the UTC calendar month and grows with the products in the workspace', () => {
    expect(agentMonth(new Date('2026-12-31T23:59:59.999Z'))).toEqual({ key: '2026-12', start: '2026-12-01T00:00:00.000Z', end: '2027-01-01T00:00:00.000Z' });
    expect(agentMonth(new Date('2027-01-01T00:00:00Z')).key).toBe('2027-01');
    expect(includedAgentCents(0)).toBe(includedAgentCents(1));
    expect(includedAgentCents(2)).toBeGreaterThan(includedAgentCents(1));
  });

  it('counts the weekly times left in the schedule’s own time zone', () => {
    const end = new Date('2027-01-01T00:00:00Z');
    const monday = { weekday: 1, hour: 9, minute: 0, timeZone: 'UTC' };
    expect(weeklyTimesBetween(monday, START, end)).toBe(4);
    expect(weeklyTimesBetween(monday, new Date('2026-12-28T08:59:00Z'), end)).toBe(1);
    expect(weeklyTimesBetween(monday, new Date('2026-12-28T09:00:20Z'), end)).toBe(0);
    // Its own minute has begun, so it lies in the day before this moment and not after it.
    const begun = new Date('2026-12-28T09:00:20Z');
    expect(weeklyTimesBetween(monday, new Date(begun.getTime() - 24 * 3_600_000), begun)).toBe(1);
    // Friday 08:00 in Tokyo is still Thursday 31 December in UTC.
    const tokyo = { weekday: 5, hour: 8, minute: 0, timeZone: 'Asia/Tokyo' };
    expect(weeklyTimesBetween(tokyo, LAST_WEEK, end)).toBe(1);
    expect(weeklyTimesBetween({ ...tokyo, timeZone: 'UTC' }, LAST_WEEK, end)).toBe(0);
  });
});
