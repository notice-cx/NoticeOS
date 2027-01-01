import { compareBotFix, type BotFixResult, type BotGroup, type BotReport } from "@noticeos/contract/bot-detector";
import { deployReferences } from "@noticeos/contract/deploy-references";
import type { AnnotationItem } from "@shared/annotations";
import type { HandoffTask } from "@shared/asset-detail";
import { botDecisionKey } from "@noticeos/contract/bot-corrections";
import { chartDay } from "@/routes/asset-detail/shared";

/** A fix that went live, and what became of its bot. */
export interface BotFixed {
  task: HandoffTask;
  /** The day, in the installation's time zone. */
  on: string;
  /** Which record the day comes from: a release that names the task, or the
   * day the task was closed. */
  source: "release" | "task";
  /** Null when the report no longer lists it. */
  group: BotGroup | null;
  result: BotFixResult;
}

export interface BotFixes {
  /** The newest fix of each bot, newest first. */
  fixed: BotFixed[];
  /** The task still open for a bot, by the bot's id. */
  open: Map<string, HandoffTask>;
}

const PREFIX = botDecisionKey("");

/** When a task's change went live: its newest release, or else the day it was
 * closed as done. An open task without a release has no such day, and neither has
 * one that was closed because nothing shipped. */
function liveOn(task: HandoffTask, changes: readonly AnnotationItem[], timeZone: string): Pick<BotFixed, "on" | "source"> | null {
  const releases = changes.filter((change) => deployReferences(change).tasks.includes(task.taskId)).map((change) => change.at);
  const newest = releases.reduce<string | null>((latest, at) => (latest === null || Date.parse(at) > Date.parse(latest) ? at : latest), null);
  if (newest) return { on: chartDay(newest, timeZone), source: "release" };
  return task.closedAt && !task.resolution ? { on: chartDay(task.closedAt, timeZone), source: "task" } : null;
}

export function botFixes(
  report: BotReport,
  tasks: readonly HandoffTask[] | null,
  changes: readonly AnnotationItem[],
  timeZone: string,
): BotFixes {
  const newest = new Map<string, BotFixed>();
  const open = new Map<string, HandoffTask>();
  for (const task of tasks ?? []) {
    if (task.kind !== "finding" || !task.key.startsWith(PREFIX)) continue;
    const id = task.key.slice(PREFIX.length);
    const live = liveOn(task, changes, timeZone);
    if (task.status === "open") open.set(id, task);
    if (!live || (newest.get(id)?.on ?? "") >= live.on) continue;
    const group = report.groups.find((entry) => entry.id === id) ?? null;
    newest.set(id, { task, ...live, group, result: compareBotFix(report, id, live.on) });
  }
  return { fixed: [...newest.values()].sort((a, b) => b.on.localeCompare(a.on)), open };
}
