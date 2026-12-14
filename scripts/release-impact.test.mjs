import assert from 'node:assert/strict';
import test from 'node:test';
import { beginReleaseReview } from '../packages/contract/src/release-impact.ts';
import { rehearseImpact } from './trail-notes-impact.mjs';

test('identical totals can justify expansion, retirement or stopping', () => {
  for (const [verdict, points] of [['benefit', 4], ['small', 0], ['harm', -4]]) {
    const { result, entries, recovery, running, plan } = rehearseImpact(verdict);
    const { original, changed } = entries[0].check.comparison;
    assert.equal(original.converted + changed.converted, 660);
    assert.equal(result.verdict, verdict);
    assert.equal(result.effect.points, points);
    assert.equal(recovery, null);
    assert.equal(running, plan.changed);
  }
  const uncertain = rehearseImpact('uncertain').result;
  assert.equal(uncertain.verdict, 'unclear');
  assert.ok(uncertain.effect.low < 0 && uncertain.effect.high > 2);
});

test('wait through follow-up and reject missing or incomparable evidence', () => {
  const { watch, plan, due, entries } = rehearseImpact('benefit');
  const review = beginReleaseReview(watch, plan);
  const final = entries[0].check;
  assert.equal(review.record({ ...final, checkedAt: due - 1 }).verdict, 'early');
  assert.equal(review.record(final).verdict, 'benefit');
  assert.throws(() => review.record({ ...final, checkedAt: due + 1 }));
  assert.deepEqual(review.history().entries.map(item => item.result.verdict), ['early', 'benefit']);
  for (const sample of [null, { randomizedByVisitor: false }, { assignmentsIntact: false },
    { event: 'A different event' }, { changed: { ...final.comparison.changed, followed: 2999 } },
    { original: { ...final.comparison.original, converted: -1 } }]) {
    const comparison = sample && { ...final.comparison, ...sample };
    assert.equal(beginReleaseReview(watch, plan).record({ ...final, comparison }).effect, null);
  }
  for (const name of ['missing', 'new-audience']) assert.equal(rehearseImpact(name).result.verdict, 'unknown');
  assert.equal(rehearseImpact('early').result.effect, null);
});

test('verify the restored route independently and leave the failed release in history', () => {
  const { watch, plan, entries, running, directionsOpen, recovery } = rehearseImpact('broken');
  assert.deepEqual(entries.map(entry => entry.result.verdict), ['check', 'restore']);
  assert.equal(entries[1].result.effect, null);
  assert.equal(running, plan.original);
  assert.equal(directionsOpen, true);
  assert.equal(recovery.verdict, 'restored');
  const review = beginReleaseReview(watch, plan);
  assert.throws(() => review.record({ ...entries[0].check, windowId: 'other' }));
  assert.throws(() => review.record({ ...entries[0].check, asset: 'other.example' }));
  assert.throws(() => beginReleaseReview({ ...watch, readings_json: '[{}]' }, plan));
  review.record(entries[0].check);
  assert.throws(() => review.record(entries[0].check));
  assert.throws(() => review.recover(() => true));
  review.record(entries[1].check);
  assert.equal(review.recover(() => { throw Error('Lost reply'); }).verdict, 'failed');
  assert.throws(() => review.recover(() => true));
});

test('missing permission, later edits and failed verification keep recovery stopped', () => {
  const denied = rehearseImpact('no-permission');
  assert.equal(denied.result.verdict, 'stopped');
  assert.equal(denied.recovery, null);
  assert.equal(denied.running, denied.plan.changed);
  const withdrawn = rehearseImpact('permission-withdrawn');
  assert.equal(withdrawn.running, withdrawn.plan.changed);
  assert.equal(withdrawn.result.verdict, 'stopped');
  assert.equal(rehearseImpact('new-version').running, 'other');
  const failed = rehearseImpact('failed-recovery');
  assert.equal(failed.running, failed.plan.original);
  assert.equal(failed.directionsOpen, false);
  assert.equal(failed.recovery.verdict, 'failed');
});
