import { replacedCheckSql } from "@noticeos/contract/deploy-checks";
import { deployReferences } from "@noticeos/contract/deploy-references";
import { releaseDetail } from "@noticeos/contract/release-annotations";
import { WATCH_VERDICT_DAYS } from "@noticeos/contract/watch-proposal";
import type { WorkspaceStore } from "@noticeos/postgres";
import type { AnnotationItem, UncheckedDeploy } from "../shared/annotations";

/** The longest check the form offers: an older deploy's is over either way. */
const REACH_MS = WATCH_VERDICT_DAYS[WATCH_VERDICT_DAYS.length - 1]! * 86_400_000;

/** The tasks a timeline row names. An imported release names none, but its row
 * holds the sentence the page draws instead of the stored note, branch name
 * included, so `deployReferences` cannot tell by itself that it was imported. */
function references(item: AnnotationItem, prefix: string) {
  const imported = item.release !== undefined && item.note === releaseDetail(item.release);
  return deployReferences(imported ? { ...item, note: null } : item, prefix);
}

/**
 * The recent deploys that name one of this asset's tasks while the task has no
 * outcome check, newest first. A task shipped in several deploys is listed
 * once, at the first of them, which may name other tasks too: a baseline has to
 * end before the change began. That deploy's age is the task's.
 *
 * Every check counts, the closed ones the page no longer lists included, so
 * this asks the store rather than the page's own list. `prefix` is the task
 * project's; without one, nothing says which refs are task ids of this asset
 * and which are release names of the same shape, so nothing is listed.
 */
export async function readUncheckedDeploys(
  store: WorkspaceStore,
  asset: string,
  items: readonly AnnotationItem[],
  prefix: string | null,
  nowMs: number,
): Promise<UncheckedDeploy[]> {
  if (prefix === null) return [];
  const shipped = new Set<string>();
  const firstDeploy = new Map<string, AnnotationItem>();
  for (const item of items) {
    const { task, tasks } = references(item, prefix);
    if (task?.startsWith(`${prefix}-`)) shipped.add(task);
    // Newest first, so the last one kept is the first deploy.
    for (const named of tasks) firstDeploy.set(named, item);
  }
  for (const [task, first] of firstDeploy) {
    if (!shipped.has(task) || !(Date.parse(first.at) >= nowMs - REACH_MS)) firstDeploy.delete(task);
  }
  if (firstDeploy.size === 0) return [];

  const checks = await store.read((tx) =>
    tx.query<{ refKind: string; ref: string; task: string | null }>(
      `SELECT ref_kind AS "refKind", ref, readback_bead AS task FROM noticeos.watch_windows w
        WHERE asset_id = $1 AND NOT ${replacedCheckSql("w")}`,
      [asset],
    ),
  );
  const watched = new Set(checks.filter((check) => check.refKind === "annotation").map((check) => check.ref));
  // The timeline carries every change a check points at, however old, so a
  // check on another change that names the task counts as the task's.
  const checked = new Set([
    ...checks.flatMap((check) => [check.ref, check.task]),
    ...items.filter((item) => watched.has(String(item.id))).flatMap((item) => [item.ref, references(item, prefix).task]),
  ]);
  return [...firstDeploy].filter(([task]) => !checked.has(task)).map(([taskId, first]) => ({ taskId, changeId: first.id }));
}
