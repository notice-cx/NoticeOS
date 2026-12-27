import { describe, expect, it } from 'vitest';
import { TASK_CHANGE_CLASSES } from '../src/task-change-class.mjs';
import { admitsRecoveryStep, changeSuspended, changeSuspension, readRecoveryCases, readRecoveryStep, readRecoverySubject, releaseRecovery,
  uncheckedDecline, type RecoveryCase, type RecoveryEvent, type RecoveryFacts, type RecoveryStep } from '../src/release-recovery.js';

const day = 86_400_000, start = Date.UTC(2026, 0, 10);
const previous = { id: 4, version: '1111111', title: 'Directions first', at: '2026-01-02T00:00:00.000Z' };
const release = { id: 7, version: '2222222', title: 'Save first', at: '2026-01-09T00:00:00.000Z' };
const facts: RecoveryFacts = { newest: release, newestChecked: true, declined: false };
const names = { release: null, previous: null };

const check = (releaseWorks: boolean | null, previousWorks: boolean | null = true, more: object = {}): RecoveryStep =>
  ({ type: 'check', releaseWorks, previousWorks, ownerOnly: false, named: names, ...more });
const allow: RecoveryStep = { type: 'answer', allow: true }, leave: RecoveryStep = { type: 'answer', allow: false };
const result = (previousRuns: boolean | null, works: boolean | null, numbers: boolean | null = null): RecoveryStep =>
  ({ type: 'result', previousRuns, works, numbers });
const clear: RecoveryStep = { type: 'clear' };

/** One step a day, or at the given day. */
const record = (...steps: (RecoveryStep | [number, RecoveryStep])[]): RecoveryCase => ({
  release, previous, action: 'Open Directions', kind: 'template',
  events: steps.map((entry, index): RecoveryEvent => Array.isArray(entry)
    ? { ...entry[1], at: start + entry[0] * day, by: 'owner-1' } : { ...entry, at: start + index * day, by: 'owner-1' }),
});
const state = (item: RecoveryCase, more: Partial<RecoveryFacts> = {}) => {
  const { state, ask } = releaseRecovery(item, { ...facts, ...more });
  return ask ? `${state}:${ask}` : state;
};
const fault = [check(false), check(false)];

describe('a harmful release', () => {
  it('needs two failed checks and an owner before an undo is ready', () => {
    expect(state(record(check(false)))).toBe('ask:check');
    const asked = releaseRecovery(record(...fault), facts);
    expect([asked.state, asked.ask, asked.hold]).toEqual(['ask', 'approve', true]);
    expect(asked.undo).toMatchObject({ releaseId: 7, reverses: '2222222', restores: '1111111', allowed: null, mayPublish: false });
    const ready = releaseRecovery(record(...fault, allow), facts);
    expect(ready.state).toBe('ready');
    expect(ready.undo).toMatchObject({ allowed: { by: 'owner-1', at: start + 2 * day }, mayPublish: false });
    expect(ready.undo?.checks).toHaveLength(3);
    // A later observation makes the earlier permission stale.
    expect(state(record(...fault, allow, check(false)))).toBe('ask:approve');
    expect(state(record(...fault, leave))).toBe('kept');
    expect(state(record(...fault, allow, leave))).toBe('kept');
  });

  it('asks the owner when evidence is missing or conflicts, and never treats it as harm', () => {
    for (const item of [record(check(null)), record(check(false, null)), record(check(false, false), check(false, false)),
      record(check(false, null), check(false)), record(check(false), check(true)), record(check(false), check(null))]) {
      const now = releaseRecovery(item, facts);
      expect([now.state, now.ask, now.undo, now.hold]).toEqual(['ask', 'check', null, true]);
    }
    expect(state(record(check(false), check(true), check(true)))).toBe('working');
  });

  it('never prepares an undo for a harmless result, even with an allow on record', () => {
    for (const item of [record(check(true)), record(check(true, null)), record(check(true), allow)]) {
      const now = releaseRecovery(item, facts);
      expect([now.state, now.undo, now.hold]).toEqual(['working', null, false]);
      expect(admitsRecoveryStep(now, allow, start)).toBe(false);
      expect(admitsRecoveryStep(now, result(true, true), start)).toBe(false);
    }
  });

  it('treats an agreed decline as a question for the owner', () => {
    expect(uncheckedDecline(true)).toMatchObject({ state: 'ask', ask: 'check', undo: null, hold: true });
    expect(uncheckedDecline(false)).toMatchObject({ ask: 'newer', undo: null });
    expect(state(record(check(true)), { declined: true })).toBe('ask:approve');
    expect(state(record(check(true), allow), { declined: true })).toBe('ready');
    // The version to restore has to be known to work.
    expect(state(record(check(true, null)), { declined: true })).toBe('ask:check');
  });

  it('leaves anything outside the one recorded release to the owner', () => {
    const newer = { id: 9, version: '3333333', title: null, at: '2026-01-12T00:00:00.000Z' };
    const over = (more: object) => [check(false, true, more), check(false, true, more)];
    expect(state(record(...over({ ownerOnly: true }), allow))).toBe('ask:owner-only');
    expect(state(record(...over({ ownerOnly: null }), allow))).toBe('ask:scope');
    expect(state({ ...record(...fault), previous: null })).toBe('ask:versions');
    expect(state({ ...record(...fault), previous: { ...previous, version: release.version } })).toBe('ask:versions');
    expect(releaseRecovery({ ...record(...over({ named: { release: null, previous: 'spring-3' } })), previous: null }, facts).undo?.restores).toBe('spring-3');
    // What the timeline recorded wins over a typed name.
    expect(releaseRecovery(record(...over({ named: { release: 'other', previous: 'other' } })), facts).undo).toMatchObject({ reverses: '2222222', restores: '1111111' });
    const superseded = releaseRecovery(record(...fault, allow), { ...facts, newest: newer });
    expect([superseded.state, superseded.ask]).toEqual(['ask', 'newer']);
    expect(admitsRecoveryStep(superseded, check(false), start)).toBe(false);
    expect(admitsRecoveryStep(superseded, leave, start)).toBe(true);
    expect(state(record(...fault), { newest: newer })).toBe('closed');
    expect(state(record(...fault), { newest: newer, newestChecked: false })).toBe('ask:newer');
    // The undo's own deploy is not a newer release.
    expect(state(record(...fault, allow), { newest: { ...newer, version: previous.version } })).toBe('ready');
  });
});

describe('a recorded undo', () => {
  it('is recovered only after the version, the action and the follow-up are confirmed', () => {
    const restored = releaseRecovery(record(...fault, allow, result(true, true)), facts);
    expect([restored.state, restored.checkFrom]).toEqual(['restored', start + 10 * day]);
    expect(admitsRecoveryStep(restored, result(true, true, true), start + 9 * day)).toBe(false);
    expect(admitsRecoveryStep(restored, result(true, true, true), start + 10 * day)).toBe(true);
    const early = record(...fault, allow, result(true, true), [9, result(true, true)]);
    const later = (numbers: boolean | null) => record(...fault, allow, result(true, true), [10, result(true, true, numbers)]);
    expect(state(early)).toBe('restored:verify');
    expect(state(later(null))).toBe('recovered');
    // A measured decline needs its numbers read again; unknown is not recovered.
    expect(state(later(null), { declined: true })).toBe('restored:verify');
    expect(state(later(true), { declined: true })).toBe('recovered');
    expect(state(later(false), { declined: true })).toBe('failed:clear');
  });

  it('suspends that kind of change after a failure until the owner clears it', () => {
    for (const bad of [result(false, true), result(true, false), result(null, false)]) {
      const failed = record(...fault, allow, bad);
      const now = releaseRecovery(failed, facts);
      expect([now.state, now.ask]).toEqual(['failed', 'clear']);
      for (const step of [result(true, true), allow, check(true)]) expect(admitsRecoveryStep(now, step, start + 90 * day)).toBe(false);
      expect(admitsRecoveryStep(now, clear, start)).toBe(true);
      expect(changeSuspension([failed])).toEqual({ known: true, kinds: [{ kind: 'template', releaseId: 7, since: start + 3 * day, reason: 'failed' }] });
      const cleared = record(...fault, allow, bad, clear);
      expect(state(cleared)).toBe('closed');
      expect(changeSuspended(changeSuspension([cleared]), 'template')).toBe(false);
    }
    // A good observation after a failure does not lift the suspension by itself.
    expect(changeSuspended(changeSuspension([record(...fault, allow, result(true, false), result(true, true))]), 'template')).toBe(true);
  });

  it('suspends while the result is unknown and lifts once it is confirmed', () => {
    const unknown = record(...fault, allow, result(null, true));
    expect(state(unknown)).toBe('unverified:verify');
    expect(changeSuspension([unknown])).toMatchObject({ kinds: [{ reason: 'unverified' }] });
    expect(changeSuspended(changeSuspension([record(...fault, allow, result(null, true), result(true, true))]), 'template')).toBe(false);
  });
});

describe('the suspension other features read', () => {
  it('holds every change when the state is missing or unreadable', () => {
    for (const unreadable of [undefined, null, { known: false }, {}, { known: true }] as never[]) {
      for (const kind of [...TASK_CHANGE_CLASSES, null]) expect(changeSuspended(unreadable, kind)).toBe(true);
    }
    expect(changeSuspension(null)).toEqual({ known: false });
  });

  it('holds only the affected kind, and a change of unknown kind with it', () => {
    const held = changeSuspension([record(...fault, allow, result(true, false))]);
    expect(TASK_CHANGE_CLASSES.filter(kind => changeSuspended(held, kind))).toEqual(['template']);
    expect(changeSuspended(held, null)).toBe(true);
    expect(changeSuspended(changeSuspension([record(...fault, allow)]), null)).toBe(false);
  });
});

describe('what was sent or saved', () => {
  const saved = (item: unknown) => readRecoveryCases(JSON.parse(JSON.stringify({ cases: [item] })) as unknown);

  it('reads back every step it can write', () => {
    const item = record(check(false, true, { ownerOnly: null, named: { release: 'a', previous: 'b' } }), ...fault, leave, allow, result(true, null), clear);
    expect(saved(item)).toEqual([item]);
    expect(readRecoveryCases({ cases: [] })).toEqual([]);
  });

  it('refuses a step with a field of its own, such as a permission to publish', () => {
    expect(readRecoveryStep(allow)).toEqual(allow);
    for (const step of [{ ...allow, mayPublish: true }, { type: 'answer' }, { type: 'answer', allow: 'yes' }, { type: 'rollback' },
      { type: 'toString' }, { ...check(true), named: { release: '', previous: null } }, { ...check(true), ownerOnly: undefined }, null, 'clear']) {
      expect(readRecoveryStep(step)).toBeNull();
    }
    expect(readRecoverySubject({ action: 'Open Directions', kind: 'copy' })).not.toBeNull();
    for (const subject of [{ action: ' ', kind: 'copy' }, { action: 'Pay', kind: 'billing' }, { action: 'x'.repeat(121), kind: 'copy' }]) {
      expect(readRecoverySubject(subject)).toBeNull();
    }
  });

  it('returns null when any saved case is unreadable or out of order', () => {
    const good = record(...fault, allow, result(true, false));
    for (const bad of [null, { ...good, kind: 'other' }, { ...good, events: [] }, { ...good, extra: true }, { ...good, release: null },
      { ...good, events: [{ ...good.events[0], at: 'today' }] },
      record(allow), record(...fault, result(true, true)), record(...fault, leave, result(true, true)), record(...fault, clear),
      record(...fault, allow, result(true, false), check(true)), record(...fault, allow, result(true, false), clear, allow)]) {
      expect(saved(bad)).toBeNull();
    }
    for (const body of [null, [], {}, { cases: {} }, { cases: [good, good] }]) expect(readRecoveryCases(body)).toBeNull();
  });
});
