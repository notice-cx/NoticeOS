// Every backup surface judges the newest good copy against the same schedule.
import { Cron } from "croner";
import { ageMs, formatAge } from "@shared/freshness";
import { scheduleTimezone, type JobSchedule } from "@shared/scheduled-jobs";
import type { ScheduledLane } from "@shared/wall";
import { backupFailureLabel, isBackupFailure, type BackupFailure } from "../../../../packages/contract/src/backup-evidence.mts";

/** Missed scheduled opportunities before backups count as failing. */
export const BACKUP_FAILING_RUNS = 2;

export type BackupState = "none" | "off" | "working" | "missed" | "failing";

export interface BackupStatus {
  state: BackupState;
  /** The newest good copy; null when none is on record. */
  lastGoodAt: string | null;
  /** The first missed opportunity or recorded failure after the good copy. */
  failingSince: string | null;
  /** At least this many misses; schedule inference stops at the failing threshold. */
  missedRuns: number;
  /** Set while the newest run is the one that saved the good copy and then failed:
   * what failed, the offsite copy or the cleanup. */
  failedAfterSaving?: BackupFailure;
  /** The good copy never reached the offsite folder. */
  onlyHere?: boolean;
}

export function isBackupLane(lane: Pick<ScheduledLane, "job">): boolean {
  return /backup/i.test(lane.job);
}

/** Missing history cannot establish a missed firing. Recorded failures still
 * count without a good copy or a schedule (including older payloads). */
export function backupStatus(lanes: readonly ScheduledLane[], nowMs: number, schedule?: JobSchedule, lastGoodAt?: string | null, lastGoodFailure?: BackupFailure): BackupStatus {
  const afterSaving = isBackupFailure(lastGoodFailure) ? lastGoodFailure : undefined;
  type Copy = Pick<ScheduledLane, "lastRanAt" | "failedRuns" | "failingSince"> & { startedAt?: string; savedAt?: string };
  const histories = lanes.filter(isBackupLane).map((lane): ScheduledLane & Copy => {
    if (lane.job !== "backup" || !lastGoodAt || (lane.lastRanAt !== null && lane.lastRanAt >= lastGoodAt)) return lane;
    // A run that failed after saving its copy still counts as failed: only the copy is newer.
    if (afterSaving) return { ...lane, savedAt: lastGoodAt };
    return { ...lane, lastRanAt: lastGoodAt, failedRuns: 0, failingSince: null };
  });
  const copies: Copy[] = [...histories];
  if (lastGoodAt && !histories.some((lane) => lane.job === "backup")) {
    copies.push({ lastRanAt: lastGoodAt, failedRuns: 0, failingSince: null });
  }
  const statuses = copies.map((lane): BackupStatus => {
    let missedRuns = lane.failedRuns;
    let failingSince = lane.failingSince;
    // Off once another run was owed, or failed, after the one that saved the copy.
    let savedLast = lane.savedAt !== undefined && (lane.startedAt === undefined || lane.startedAt <= lane.savedAt);
    const countedFrom = lane.lastRanAt ?? lane.savedAt;
    if (schedule?.enabled && countedFrom && Number.isFinite(Date.parse(countedFrom))) {
      const timer = new Cron(schedule.cron, { timezone: scheduleTimezone(schedule), paused: true });
      try {
        // Only two opportunities are needed to determine health, even after
        // years offline with an every-minute schedule. A good copy at a tick
        // satisfies that tick; only strictly later opportunities are owed.
        const due = timer.nextRuns(BACKUP_FAILING_RUNS, new Date(countedFrom))
          .filter((at) => at.getTime() <= nowMs);
        missedRuns = Math.max(missedRuns, due.length);
        const first = due[0]?.toISOString();
        if (first && (failingSince === null || first < failingSince)) failingSince = first;
        const owed = lane.savedAt === undefined ? null : timer.nextRun(new Date(lane.savedAt));
        if (owed && owed.getTime() <= nowMs) savedLast = false;
      } finally {
        timer.stop();
      }
    }
    const lastGood = lane.savedAt ?? lane.lastRanAt;
    return {
      state: missedRuns >= BACKUP_FAILING_RUNS ? "failing" : missedRuns > 0 ? "missed" : lastGood === null ? "none" : "working",
      lastGoodAt: lastGood, failingSince, missedRuns,
      ...(savedLast && afterSaving ? { failedAfterSaving: afterSaving } : {}),
      ...(lane.savedAt !== undefined && afterSaving?.stage === "offsite" ? { onlyHere: true } : {}),
    };
  });
  const worst = statuses.sort((a, b) => b.missedRuns - a.missedRuns || (a.lastGoodAt ?? "").localeCompare(b.lastGoodAt ?? ""))[0]
    ?? { state: "none", lastGoodAt: null, failingSince: null, missedRuns: 0 };
  return schedule?.enabled === false ? { ...worst, state: "off", failingSince: null, missedRuns: 0 } : worst;
}

/** "last good copy 12d ago", or "no good copy yet". */
export function lastGoodCopy(status: Pick<BackupStatus, "lastGoodAt" | "onlyHere">, nowMs: number): string {
  const age = ageMs(nowMs, status.lastGoodAt);
  return age === null ? "no good copy yet" : `last good copy ${formatAge(age)} ago${status.onlyHere ? ", only on this machine" : ""}`;
}

/** The problem in at most three words, for a chip or a site row's mark. */
export function backupMark(status: Pick<BackupStatus, "failedAfterSaving">): string {
  if (!status.failedAfterSaving) return "Backups failing";
  return status.failedAfterSaving.stage === "offsite" ? "Offsite copy failed" : "Backup cleanup failed";
}

export function backupFailureLine(lanes: readonly ScheduledLane[], status: BackupStatus): string | undefined {
  if (status.state !== "missed" && status.state !== "failing") return;
  if (status.failedAfterSaving) return backupFailureLabel(status.failedAfterSaving);
  const latest = lanes.filter(isBackupLane).sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  if (latest?.outcome !== "failed" || status.lastGoodAt !== null && status.lastGoodAt >= latest.startedAt
    || !isBackupFailure(latest.backupFailure)) return;
  return backupFailureLabel(latest.backupFailure);
}
