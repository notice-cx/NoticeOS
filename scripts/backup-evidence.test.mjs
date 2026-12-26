import assert from 'node:assert/strict';
import test from 'node:test';
import { backupEvidenceFromReport, backupFailureDetail, backupFailureFromEvidence, backupFailureLabel, isBackupRunEvidence, readBackupFailureDetail, BACKUP_PARTS } from '../packages/contract/src/backup-evidence.mjs';
import { captureWorkflowOutput, isWorkflowStepOutput } from './workflow-output.mjs';

function report() {
  return { startedAt: '2026-09-09T04:00:00.200Z', finishedAt: '2026-09-09T04:00:25.000Z',
    backupSet: { path: '/state/.local/backups/2026-09-09', complete: true }, context: 'backup-worker',
    locations: { offsite: { path: '/backup-offsite/backups/2026-09-09' } },
    stages: Object.fromEntries([...BACKUP_PARTS, 'publication', 'offsite'].map(id => [id, {
      status: id === 'assets' ? 'not_configured' : 'completed', copied: id === 'assets' ? 0 : 2, expected: id === 'assets' ? null : 2,
      errors: [{ detail: 'private material that must not cross the channel' }],
    }])) };
}
test('projects run contents and destinations without raw report material or current settings', () => {
  const source = report(); source.stages.taskHub.targets = ['example_tasks'];
  source.CREDENTIALS_KEY = 'private fixture marker';
  const evidence = backupEvidenceFromReport(source);
  assert.ok(isBackupRunEvidence(evidence));
  assert.equal(evidence.parts.find(p => p.id === 'assets').status, 'not_configured');
  assert.deepEqual(evidence.parts.find(p => p.id === 'taskHub').targets, ['example_tasks']);
  assert.equal(evidence.local.path, source.backupSet.path);
  assert.equal(evidence.offsite.path, source.locations.offsite.path);
  assert.ok(!JSON.stringify(evidence).includes('private'));
  const output = captureWorkflowOutput({ backup: evidence });
  assert.ok(isWorkflowStepOutput(output));
  assert.deepEqual(output.backup, evidence);
});
test('legacy report omissions stay unknown instead of inventing destinations or contents', () => {
  const source = report(); delete source.context; delete source.locations; delete source.stages.recovery;
  const evidence = backupEvidenceFromReport(source);
  assert.equal(evidence.offsite.path, null);
  assert.equal(evidence.local.context, 'recorded');
  assert.equal(evidence.parts.find(p => p.id === 'recovery').status, 'unrecorded');
});
test('the folders that no cleanup removes leave the report as a number and a date, never as names', () => {
  const left = { folders: 2, unreadable: 1, oldest: '2026-08-03' };
  const evidence = backupEvidenceFromReport({ ...report(), offsiteLeftovers: { ...left, names: ['private'], unreadableNames: ['private'] } });
  assert.deepEqual(evidence.offsiteLeftovers, left);
  assert.ok(!JSON.stringify(evidence).includes('private'));
  assert.deepEqual(captureWorkflowOutput({ backup: evidence }).backup, evidence);
  for (const wrong of [{ ...left, folders: 0 }, { ...left, unreadable: 3 }, { ...left, oldest: 'private' }, { ...left, names: ['private'] }, null]) {
    assert.equal(isBackupRunEvidence({ ...evidence, offsiteLeftovers: wrong }), false);
  }
  assert.equal('offsiteLeftovers' in backupEvidenceFromReport(report()), false);
});
test('failed handoff remains distinct from a complete local set and incomplete capture', () => {
  const source = report(); source.stages.offsite.status = 'failed';
  const evidence = backupEvidenceFromReport(source);
  assert.equal(evidence.complete, true); assert.equal(evidence.offsite.status, 'failed');
  source.backupSet.complete = false; source.backupSet.path = null; source.stages.publication.status = 'blocked';
  source.stages.assets = { status: 'failed', copied: 1, expected: 2, targets: ['example.com', 'other.example'] };
  assert.equal(backupEvidenceFromReport(source).parts.find(p => p.id === 'assets').copied, 1);
});
test('a recorded reason keeps Cloudflare\'s status and code, and refuses anything but bounded numbers', () => {
  const failure = { stage: 'assets', cause: 'd1_access_denied', provider: { status: 403, code: 10000 } };
  const detail = backupFailureDetail(failure);
  assert.deepEqual(readBackupFailureDetail(detail), failure);
  assert.deepEqual(readBackupFailureDetail(`startup catch-up for 2026-09-09T04:00:00.000Z · ${detail}`), failure);
  assert.deepEqual(readBackupFailureDetail(backupFailureDetail({ ...failure, provider: { code: 10000 } })), { ...failure, provider: { code: 10000 } });
  assert.deepEqual(readBackupFailureDetail('backup-failure:assets:d1_access_denied'), { stage: 'assets', cause: 'd1_access_denied' });
  assert.ok(backupFailureLabel(failure).endsWith('HTTP 403 · Code 10000'));
  for (const refused of ['backup-failure:assets:d1_access_denied:403', 'backup-failure:assets:d1_access_denied:private:1',
    'backup-failure:assets:d1_access_denied::', 'backup-failure:postgres:stage_failed:403:1', 'backup-failure:assets:d1_access_denied:403:1:2']) {
    assert.equal(readBackupFailureDetail(refused), null);
  }
  assert.equal(backupFailureDetail({ ...failure, provider: { status: 403, text: 'private' } }), null);
});
test('a run that names no cause yields its first failed part, and a run with none yields nothing', () => {
  const source = report(); source.backupSet = { path: null, complete: false };
  source.stages.publication.status = 'blocked'; source.stages.offsite.status = 'blocked';
  source.stages.assets = { status: 'failed', copied: 0, expected: 1 };
  assert.deepEqual(backupFailureFromEvidence(backupEvidenceFromReport(source)), { stage: 'assets', cause: 'stage_failed' });
  const handoff = report(); handoff.stages.offsite.status = 'failed';
  assert.deepEqual(backupFailureFromEvidence(backupEvidenceFromReport(handoff)), { stage: 'offsite', cause: 'stage_failed' });
  assert.equal(backupFailureFromEvidence(backupEvidenceFromReport(report())), null);
  assert.equal(backupFailureFromEvidence({ parts: [{ id: 'assets', status: 'failed' }] }), null);
});
test('rejects malformed, oversized and secret-bearing structured evidence', () => {
  const evidence = backupEvidenceFromReport(report());
  for (const mutate of [
    e => { e.token = 'private'; }, e => { e.parts[0].errors = ['private']; },
    e => { e.offsite.path = 'https://user:password@example.test/?token=private'; },
    e => { e.parts[0].copied = 3; }, e => { e.parts[0].expected = -1; },
    e => { e.parts[0].copied = 1; }, e => { e.parts[0].status = 'failed'; },
    e => { e.parts[2].status = 'blocked'; }, e => { e.parts[4].status = 'unrecorded'; },
    e => { e.parts[0].targets = Array(33).fill('example'); e.parts[0].totalTargets = 33; },
    e => { e.finishedAt = 'not-a-date'; }, e => { e.parts.pop(); },
  ]) {
    const bad = structuredClone(evidence); mutate(bad);
    assert.equal(isBackupRunEvidence(bad), false);
    assert.equal(captureWorkflowOutput({ backup: bad }), undefined);
  }
});
