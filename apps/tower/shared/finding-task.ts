import type { WatchScopeInput } from "@noticeos/contract/create-watch-window";

import type { ExecutiveInsight, HandoffTask } from "./asset-detail";
import { storedWatchScope } from "./watch-windows";

/** The longest key a task snapshot stores (`TASK_KEY_MAX`,
 * workers/ingest/src/task-snapshots.ts). A longer one fails the whole
 * snapshot, so a finding never puts one on a task. */
const TASK_KEY_MAX = 512;

/** The one search or page a saved finding is about, or null when the snapshot
 * names none that a task can carry. */
export function readFindingScope(value: unknown): WatchScopeInput | null {
  const scope = value === undefined ? null : storedWatchScope(JSON.stringify(value));
  if (!scope) return null;
  const key = "query" in scope ? scope.query : scope.page;
  return key.length <= TASK_KEY_MAX && !/[\p{Cc}\p{Cf}]/u.test(key) ? scope : null;
}

/** What a task filed from this finding is keyed by: its one search or page, so
 * that the task's deploy opens a check on it, or else the finding itself. */
export function findingTaskKey({ key, scope }: Pick<ExecutiveInsight, "key" | "scope">): Pick<HandoffTask, "kind" | "key"> {
  if (!scope) return { kind: "finding", key };
  return "query" in scope ? { kind: "query", key: scope.query } : { kind: "page", key: scope.page };
}

/** Whether the task was filed from this finding. Another finding can be about
 * the same search or page, so the task's `rule` has to name this one; a snapshot
 * from before tasks carried a rule cannot tell them apart. A task keyed by the
 * finding itself counts too: tasks are filed that way when the finding names no
 * single search or page, and were before findings named them. */
export function isFindingTask(task: Pick<HandoffTask, "kind" | "key" | "rule">, finding: Pick<ExecutiveInsight, "key" | "scope">): boolean {
  if (task.kind === "finding") return task.key === finding.key;
  const own = findingTaskKey(finding);
  return task.kind === own.kind && task.key === own.key && (task.rule ?? finding.key) === finding.key;
}

/** The tasks filed from this finding, the one to show first: open work before
 * closed work, then the newest close. A finding's older tasks can be keyed by
 * the finding and its newer ones by the search, so no list order says this. */
export function findingTasks(tasks: readonly HandoffTask[] | null, finding: Pick<ExecutiveInsight, "key" | "scope">): HandoffTask[] {
  return (tasks ?? []).filter((task) => isFindingTask(task, finding)).sort((a, b) =>
    Number(a.status === "closed") - Number(b.status === "closed") || (b.closedAt ?? "").localeCompare(a.closedAt ?? ""));
}
