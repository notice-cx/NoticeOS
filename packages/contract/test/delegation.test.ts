import { expect, it } from 'vitest';
import {
  DELEGATION_DAYS, DELEGATION_LEVELS, PROTECTED_AREAS, chooseDelegation, delegationScope, mayProceed, narrowDelegation, readSavedDelegation,
  type Delegation, type DelegationLevel, type DelegationQuestion,
} from '../src/delegation.js';
import { TASK_CHANGE_CLASSES } from '../src/task-change-class.mjs';

const now = Date.UTC(2026, 9, 1);
const later = now + 30 * 86_400_000;
const nothing: Delegation = { version: 0, saved: null, monitorOnly: false };
const rank = (level: DelegationLevel) => DELEGATION_LEVELS.indexOf(level);

/** The saved choices after an owner makes each one in turn. */
function chosen(...choices: [kind: (typeof TASK_CHANGE_CLASSES)[number], level: DelegationLevel][]): Delegation {
  return choices.reduce<Delegation>((before, [kind, level]) => {
    const saved = chooseDelegation(before, { kind, level, until: later });
    return { ...before, version: saved.version, saved };
  }, nothing);
}
const narrowed = (before: Delegation, incident: Partial<Parameters<typeof narrowDelegation>[1]> = {}): Delegation => {
  const saved = narrowDelegation(before, { kinds: 'all', at: now, reason: 'Checkout failed', ...incident });
  return { ...before, version: saved.version, saved };
};
const ask = (delegation: Delegation | null | undefined, question: Partial<DelegationQuestion> = {}, at = now) =>
  mayProceed(delegation, { kind: 'copy', step: 'prepare', touches: [], startedAt: null, approved: false, ...question }, at);

it('answers a documentation repair and a new feature differently on the same product', () => {
  const product = chosen(['copy', 'prepare'], ['feature', 'observe']);
  expect(ask(product)).toMatchObject({ allowed: true, reason: 'within-choice' });
  expect(ask(product, { kind: 'feature' })).toMatchObject({ allowed: false, reason: 'outside-choice' });
  expect(ask(product, { kind: 'feature', step: 'observe' }).allowed).toBe(true);
});

it('allows nothing beyond observing when the settings are missing, unreadable, unknown or out of date', () => {
  const product = chosen(['copy', 'maintain']);
  const cases: [Delegation | null | undefined, Partial<DelegationQuestion>, number, string][] = [
    [null, {}, now, 'not-chosen'],
    [undefined, {}, now, 'not-chosen'],
    [nothing, {}, now, 'not-chosen'],
    [{ ...product, saved: null }, {}, now, 'unreadable'],
    [product, { kind: 'template' }, now, 'not-chosen'],
    [product, { kind: 'pricing' }, now, 'unknown-change'],
    [product, { kind: 'constructor' }, now, 'unknown-change'],
    [product, { step: 'publish' as DelegationLevel }, now, 'unknown-change'],
    [product, {}, later, 'expired'],
    [product, {}, Number.NaN, 'expired'],
    [{ ...product, monitorOnly: true }, {}, now, 'monitor-only'],
    [{ ...product, monitorOnly: undefined as unknown as boolean }, {}, now, 'monitor-only'],
    [product, { touches: null }, now, 'unchecked'],
    [product, { touches: undefined as unknown as null }, now, 'unchecked'],
  ];
  for (const [delegation, question, at, reason] of cases) {
    expect(ask(delegation, question, at)).toMatchObject({ allowed: false, reason, why: expect.stringMatching(/\.$/u) });
  }
});

it('never delegates a protected area, including one it has no name for', () => {
  const product = chosen(...TASK_CHANGE_CLASSES.map(kind => [kind, 'maintain'] as [typeof kind, DelegationLevel]));
  for (const area of [...Object.keys(PROTECTED_AREAS), 'something-new']) for (const kind of TASK_CHANGE_CLASSES) {
    for (const step of ['prepare', 'ship-approved', 'maintain'] as const) {
      expect(ask(product, { kind, step, touches: [area], startedAt: product.version, approved: true })).toMatchObject({ allowed: false, reason: 'protected' });
    }
  }
});

it('publishes nothing in this release, whatever was chosen and approved', () => {
  const product = chosen(['copy', 'maintain'], ['template', 'ship-approved']);
  const startedAt = product.version;
  expect(ask(product, { step: 'ship-approved', startedAt })).toMatchObject({ allowed: false, reason: 'not-approved' });
  expect(ask(product, { step: 'ship-approved', startedAt, approved: true })).toMatchObject({ allowed: false, reason: 'no-stop-control' });
  expect(ask(product, { step: 'maintain', startedAt, approved: true })).toMatchObject({ allowed: false, reason: 'no-stop-control' });
  expect(ask(product, { step: 'ship-approved', approved: true })).toMatchObject({ allowed: false, reason: 'stale-work' });
  expect(ask(product, { kind: 'template', step: 'maintain', startedAt, approved: true })).toMatchObject({ allowed: false, reason: 'outside-choice' });
  expect(delegationScope(product, 'copy', now)).toEqual({ level: 'maintain', today: 'prepare', limit: null });
});

it('stops work that began before the choice changed, and only for that kind of change', () => {
  const before = chosen(['copy', 'prepare'], ['template', 'prepare']);
  const startedAt = before.version;
  expect(ask(before, { startedAt }).allowed).toBe(true);
  const saved = chooseDelegation(before, { kind: 'copy', level: 'prepare', until: later });
  const after = { ...before, version: saved.version, saved };
  expect(ask(after, { startedAt })).toMatchObject({ allowed: false, reason: 'stale-work' });
  expect(ask(after, { kind: 'template', startedAt }).allowed).toBe(true);
  for (const invalid of [after.version + 1, 0.5, Number.NaN]) expect(ask(after, { startedAt: invalid }).reason).toBe('stale-work');
});

it('narrows at once after an incident until the owner chooses again', () => {
  const before = chosen(['copy', 'prepare'], ['template', 'prepare']);
  const hurt = narrowed(before);
  for (const kind of ['copy', 'template'] as const) expect(ask(hurt, { kind, startedAt: before.version })).toMatchObject({ allowed: false, reason: 'incident' });
  const saved = chooseDelegation(hurt, { kind: 'copy', level: 'prepare', until: later });
  const widened = { ...hurt, version: saved.version, saved };
  expect(ask(widened).allowed).toBe(true);
  expect(ask(widened, { startedAt: before.version }).reason).toBe('stale-work');
  expect(ask(widened, { kind: 'template' }).reason).toBe('incident');

  const repair = narrowed(before, { kinds: ['copy'], to: 'prepare' });
  expect(ask(repair).allowed).toBe(true);
  expect(ask(repair, { startedAt: before.version }).reason).toBe('stale-work');
  expect(ask(narrowed(before, { kinds: ['copy'] }), { kind: 'template' }).allowed).toBe(true);
  for (const kinds of [[], ['copy', 'pricing']]) expect(ask(narrowed(before, { kinds }), { kind: 'template' }).reason).toBe('incident');
});

it('an incident never widens any kind of change, from any earlier state', () => {
  const states = DELEGATION_LEVELS.flatMap(level => {
    const product = chosen(['copy', level], ['feature', 'maintain']);
    return [nothing, { ...product, saved: null }, { ...product, monitorOnly: true }, product, narrowed(product), narrowed(product, { to: 'prepare' })];
  });
  for (const before of states) for (const to of ['observe', 'prepare', undefined, 'maintain' as 'prepare'] as const) {
    for (const kinds of ['all', ['copy'], []] as const) for (const at of [now, later]) {
      const after = narrowed(before, { kinds, to });
      for (const kind of TASK_CHANGE_CLASSES) {
        expect(rank(delegationScope(after, kind, at).level)).toBeLessThanOrEqual(rank(delegationScope(before, kind, at).level));
      }
    }
  }
});

it('reads back what it saves and refuses anything else', () => {
  const { version, saved } = narrowed(chosen(['copy', 'prepare'], ['feature', 'observe']), { reason: 'x'.repeat(500) });
  const body = JSON.parse(JSON.stringify(saved)) as Record<string, Record<string, unknown>>;
  expect(readSavedDelegation(body, version)).toEqual(saved);
  const copy = body.choices!.copy as object;
  const hold = body.holds!.copy as object;
  for (const wrong of [
    null, [], {}, 'maintain',
    { ...body, expiresEarly: true },
    { ...body, choices: { ...body.choices, pricing: copy } },
    { ...body, choices: { copy: { ...copy, level: 'publish' } } },
    { ...body, choices: { copy: { ...copy, until: null } } },
    { ...body, choices: { copy: { ...copy, since: version + 1 } } },
    { ...body, choices: { copy: { ...copy, onlyWeekdays: true } } },
    { ...body, holds: { copy: { ...hold, to: 'maintain' } } },
    { ...body, holds: { copy: { ...hold, reason: '' } } },
    { ...body, holds: null },
  ]) expect(readSavedDelegation(wrong, version)).toBeNull();
  // A copy restored from a backup keeps its old body under a new version.
  expect(readSavedDelegation(body, version + 1)).toBeNull();
  expect(DELEGATION_DAYS.every(days => days <= 180)).toBe(true);
});
