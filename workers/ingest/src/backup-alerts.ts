import { Cron } from 'croner';
import { MANUAL_RUN_DETAIL } from '@noticeos/contract';
import { javascriptInstant, type Transaction } from '@noticeos/postgres';
import { backupFailureLabel, readBackupFailureDetail } from '../../../packages/contract/src/backup-evidence.mjs';
import { manualScheduledJob, scheduleFor, schedulesRefusal, scheduleTimezone } from '../../../scripts/scheduled-jobs.mjs';
import { appendReadingToOpen, holdCondition, raiseAlertUnlessOpen, readOpenAlert, resolveOpen } from './alert-store.js';
import { osAssetIn } from './os-asset.js';

const RULE = 'backup-failed';
const COPIES = new Map([
  ['backup-copy:partial-both', 'Partial copy saved locally and in sync folder. '],
  ['backup-copy:partial-local', 'Partial copy saved locally. '],
  ['backup-copy:full-local', 'All parts saved locally. '],
]);
// Allow the export and worker their normal time limits before inferring a miss.
const GRACE_MS = 15 * 60_000;

/** The first schedule edit after a tick contains the schedule that applied
 * then. Later edits to other jobs must not hide a genuine missed backup. */
async function wasDue(tx: Transaction, due: Date): Promise<boolean> {
  const [edit] = await tx.query<{ kind: string; previous: string | null; absent: boolean }>(
    `SELECT op->>'kind' AS kind, (op->'expect')::text AS previous,
            op @> '{"expectAbsent":true}'::jsonb AS absent
       FROM noticeos.config_changes
       CROSS JOIN LATERAL jsonb_array_elements(ops) WITH ORDINALITY AS edits(op, position)
      WHERE document_key = 'constants' AND changed_at > $1::timestamptz
        AND (op->>'pointer' = '/schedules' OR op->>'kind' = 'document-seed')
      ORDER BY version_after, position LIMIT 1`, [due.toISOString()]);
  if (!edit) return true;
  // Replacing the whole document leaves no trustworthy previous schedule.
  if (edit.kind === 'document-seed') return false;
  const firstSave = edit.kind === 'file-json-insert' || (edit.kind === 'file-json-set' && edit.absent);
  const previous = firstSave ? {} : JSON.parse(edit.previous ?? 'null');
  if (schedulesRefusal(previous)) return false;
  const schedule = scheduleFor(manualScheduledJob('backup')!, previous);
  return schedule.enabled && new Cron(schedule.cron, { timezone: scheduleTimezone(schedule), paused: true })
    .previousRuns(1, new Date(due.getTime() + 1))[0]?.getTime() === due.getTime();
}

/** Re-read the ledger under the condition lock. The runner replays batches on
 * restart, and an older failure must never reopen a recovered incident.
 * On a server that backs up only some workspaces, `onlyIfBackedUpBefore` infers
 * no missed backup for a workspace that has no recorded one. */
export async function checkBackupAlert(tx: Transaction, nowMs: number, options: { onlyIfBackedUpBefore?: boolean; hideBackups?: boolean } = {}): Promise<void> {
  const asset = await osAssetIn(tx);
  if (!asset) return;
  await holdCondition(tx, asset, RULE);
  if (options.hideBackups) {
    // This workspace no longer owns the schedule. No more runs will arrive to clear an old incident.
    await resolveOpen(tx, asset, RULE, new Date(nowMs).toISOString());
    return;
  }
  const [saved] = await tx.query<{ overrides: string }>(
    `SELECT COALESCE(body->'schedules','{}'::json)::text AS overrides
       FROM noticeos.config_documents WHERE document_key='constants'`);
  const overrides = JSON.parse(saved?.overrides ?? '{}');
  if (schedulesRefusal(overrides)) return;
  const schedule = scheduleFor(manualScheduledJob('backup')!, overrides);
  const [state] = await tx.query<{
    last_good: string | null; failed_at: string | null; detail: string | null; oldest: string | null; recorded: boolean;
  }>(`WITH backups AS (
        SELECT started_at, outcome, detail FROM noticeos.job_runs
        WHERE job = 'backup' AND (outcome = 'ran' OR detail IS DISTINCT FROM $1)
      )
      SELECT (SELECT max(started_at) FROM backups WHERE outcome = 'ran') AS last_good,
        (SELECT min(started_at) FROM noticeos.job_runs) AS oldest, EXISTS (SELECT 1 FROM backups) AS recorded,
        failure.started_at AS failed_at, failure.detail
      FROM (VALUES (1)) AS base(n)
      LEFT JOIN LATERAL (SELECT started_at, detail FROM backups WHERE outcome = 'failed'
        ORDER BY started_at DESC LIMIT 1) failure ON true`, [MANUAL_RUN_DETAIL]);
  if (!state) return;
  const good = state.last_good && javascriptInstant(state.last_good);
  const failed = state.failed_at && javascriptInstant(state.failed_at);
  const now = new Date(nowMs).toISOString();
  const last = good ? Date.parse(good) : -Infinity;
  const failure = failed && Date.parse(failed) > last ? failed : null;
  const due = schedule.enabled
    ? new Cron(schedule.cron, { timezone: scheduleTimezone(schedule), paused: true })
      .previousRuns(1, new Date(nowMs - GRACE_MS + 1))[0]
    : undefined;
  // Do not infer a missed run before there is evidence the scheduler existed.
  const missed = due && (state.recorded || !options.onlyIfBackedUpBefore) && due.getTime() > last && state.oldest && Date.parse(javascriptInstant(state.oldest)) < due.getTime()
    && await wasDue(tx, due) ? due.toISOString() : null;
  // A schedule edit can remove a missed tick from the calculation. Only a
  // successful run after that incident can resolve it. A replay can also
  // contain a recovery and the next failure together.
  const open = await readOpenAlert(tx, asset, RULE);
  if (open && good) {
    const previous = JSON.parse(open.ruleInputs ?? '{}');
    const observed = previous.failedAt ?? previous.missedAt;
    if (observed && last >= Date.parse(observed)) await resolveOpen(tx, asset, RULE, now);
  }
  if (!schedule.enabled || (!failure && !missed)) return;
  const reason = failure ? readBackupFailureDetail(state.detail) : null;
  const cause = reason ? backupFailureLabel(reason) : failure ? 'Backup failed' : 'Scheduled backup did not finish';
  const at = failure ?? missed!;
  const copy = failure ? COPIES.get(state.detail?.split(' · ').at(-2) ?? '') : undefined;
  const previous = good ? 'Last complete backup ' + good.slice(0, 16).replace('T', ' ') + ' UTC.' : 'No complete backup recorded in 30 days.';
  const message = `${cause}. ${previous} ${copy ?? ''}`.trim();
  const ruleInputs = JSON.stringify({ failedAt: failure, missedAt: missed, lastGoodAt: good, reason, copy });
  const reading = { severity: 'error', message, ruleInputs };
  if (!await appendReadingToOpen(tx, asset, RULE, { ...reading, observedAt: at })) {
    await raiseAlertUnlessOpen(tx, { ...reading, asset, ruleId: RULE, metric: 'Backup', kind: 'anomaly', firedAt: now });
  }
}
