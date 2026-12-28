import { COMPLETE_BACKUP_SQL, LATEST_JOB_RUNS_SQL } from "@noticeos/contract";
import { javascriptInstant, type WorkspaceStore } from "@noticeos/postgres";
import { readBackupFailureDetail } from "../../../packages/contract/src/backup-evidence.mjs";
import type { ScheduledLane, ScheduledLaneOutcome, SystemBand } from "../shared/wall";

type LatestJobRunRow = {
  job: string;
  outcome: string;
  started_at: string;
  last_ran_at: string | null;
  failing_since: string | null;
  failed_runs: number;
  backup_failure_detail: string | null;
};

function outcomeOf(value: string): ScheduledLaneOutcome {
  if (value === "ran" || value === "skipped" || value === "failed") return value;
  throw new Error(`job_runs contains unsupported outcome: ${value}`);
}

/** The runner-owned record, read with the same SQL constant as ingest's
 * cronRunSuccess derivation. */
export async function readLatestJobRuns(store: WorkspaceStore, hideBackups = false): Promise<ScheduledLane[]> {
  const rows = await store.read((tx) => tx.query<LatestJobRunRow>(LATEST_JOB_RUNS_SQL));
  return rows
    .filter(row => !hideBackups || row.job !== "backup")
    .map((row) => {
      const backupFailure = readBackupFailureDetail(row.backup_failure_detail);
      return {
        job: row.job,
        outcome: outcomeOf(row.outcome),
        startedAt: javascriptInstant(row.started_at),
        lastRanAt: row.last_ran_at === null ? null : javascriptInstant(row.last_ran_at),
        failedRuns: row.failed_runs,
        failingSince: row.failing_since === null ? null : javascriptInstant(row.failing_since),
        ...(backupFailure ? { backupFailure } : {}),
      };
    })
    .sort((a, b) => a.job.localeCompare(b.job));
}

/** A manual-only backup has no scheduled firing to appear in the lane read.
 * Read its good copy separately so it cannot make a silent scheduler look alive.
 * A run that failed only after saving a complete set made a good copy too. */
export async function readLastGoodBackup(store: WorkspaceStore): Promise<Pick<SystemBand, "backupLastGoodAt" | "backupLastGoodFailure">> {
  const [row] = await store.read((tx) => tx.query<{ started_at: string; detail: string | null }>(
    `SELECT started_at, detail FROM noticeos.job_runs WHERE ${COMPLETE_BACKUP_SQL} ORDER BY started_at DESC LIMIT 1`,
  ));
  if (!row) return { backupLastGoodAt: null };
  const failure = readBackupFailureDetail(row.detail);
  return { backupLastGoodAt: javascriptInstant(row.started_at), ...(failure ? { backupLastGoodFailure: failure } : {}) };
}
