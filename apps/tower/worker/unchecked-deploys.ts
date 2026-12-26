import { replacedCheckSql } from "@noticeos/contract/deploy-checks";
import { deployReferences } from "@noticeos/contract/deploy-references";
import { releaseDetail } from "@noticeos/contract/release-annotations";
import { WATCH_VERDICT_DAYS } from "@noticeos/contract/watch-proposal";
import { javascriptInstant, type WorkspaceStore } from "@noticeos/postgres";
import type { AnnotationItem, AnnotationTimeline } from "../shared/annotations";

/** The longest check the form offers: an older deploy's is over either way. */
const REACH_MS = WATCH_VERDICT_DAYS[WATCH_VERDICT_DAYS.length - 1]! * 86_400_000;

type DeployRow = Pick<AnnotationItem, "id" | "at" | "kind" | "ref" | "note">;

/** This asset's deploys that may name one of `$3`, on one side of `$2`, newest
 * first. A wider match than `deployReferences`, which decides. */
const deploysSql = (side: ">=" | "<") => `SELECT annotation_number::int AS id, at, kind, ref, note
    FROM noticeos.annotations
   WHERE asset_id = $1 AND kind = 'deploy' AND at ${side} $2::timestamptz
     AND EXISTS (SELECT 1 FROM unnest($3::text[]) AS named(id)
                  WHERE strpos(concat_ws(' ', ref, note), named.id) > 0)
   ORDER BY at DESC, annotation_number DESC`;

/** The task a row of the page's timeline names. An imported release names none,
 * but its row there holds the sentence the page draws instead of the stored
 * note, branch name included, so `deployReferences` cannot tell that by itself. */
function timelineTask(item: AnnotationItem, prefix: string): string | null {
  const imported = item.release !== undefined && item.note === releaseDetail(item.release);
  return imported ? null : deployReferences(item, prefix).task;
}

/**
 * The deploys of the last 90 days that name one of this asset's tasks while the
 * task has no outcome check, newest first. A task shipped in several deploys is
 * listed once, at the first of them, which may name other tasks too: a baseline
 * has to end before the change began. That deploy's age is the task's.
 *
 * Every deploy and every check counts, those the page does not list included,
 * so this asks the store rather than the page's own lists. `prefix` is the task
 * project's; without one, nothing says which refs are task ids of this asset
 * and which are release names of the same shape, so nothing is listed.
 */
export async function readUncheckedDeploys(
  store: WorkspaceStore,
  asset: string,
  timeline: readonly AnnotationItem[],
  prefix: string | null,
  nowMs: number,
): Promise<Pick<AnnotationTimeline, "unchecked" | "olderUnchecked">> {
  if (prefix === null) return {};
  const since = new Date(nowMs - REACH_MS).toISOString();
  const recent = await store.read((tx) => tx.query<DeployRow>(deploysSql(">="), [asset, since, [`${prefix}-`]]));
  const shipped = new Set<string>();
  const firstDeploy = new Map<string, DeployRow>();
  for (const item of recent) {
    const { task, tasks } = deployReferences(item, prefix);
    if (task?.startsWith(`${prefix}-`)) shipped.add(task);
    // Newest first, so the last one kept is the first deploy.
    for (const named of tasks) firstDeploy.set(named, item);
  }
  for (const task of firstDeploy.keys()) if (!shipped.has(task)) firstDeploy.delete(task);
  if (firstDeploy.size === 0) return {};

  const [checks, earlier] = await store.read(async (tx) => [
    await tx.query<{ refKind: string; ref: string; task: string | null }>(
      `SELECT ref_kind AS "refKind", ref, readback_bead AS task FROM noticeos.watch_windows w
        WHERE asset_id = $1 AND NOT ${replacedCheckSql("w")}`,
      [asset],
    ),
    await tx.query<DeployRow>(deploysSql("<"), [asset, since, [...firstDeploy.keys()]]),
  ]);
  const watched = new Set(checks.filter((check) => check.refKind === "annotation").map((check) => check.ref));
  // The timeline carries every change a check points at, however old, so a
  // check on another change that names the task counts as the task's.
  const settled = new Set([
    ...checks.flatMap((check) => [check.ref, check.task]),
    ...timeline.filter((item) => watched.has(String(item.id))).flatMap((item) => [item.ref, timelineTask(item, prefix)]),
    ...earlier.flatMap((item) => deployReferences(item, prefix).tasks),
  ]);
  const deploys = [...firstDeploy].filter(([task]) => !settled.has(task));
  if (deploys.length === 0) return {};

  const listed = new Set(timeline.map((item) => item.id));
  const beyond = new Set(deploys.map(([, first]) => first).filter((first) => !listed.has(first.id)));
  return {
    unchecked: deploys.map(([taskId, first]) => ({ taskId, changeId: first.id })),
    ...(beyond.size > 0 ? { olderUnchecked: [...beyond].map((item) => ({ ...item, at: javascriptInstant(item.at) })) } : {}),
  };
}
