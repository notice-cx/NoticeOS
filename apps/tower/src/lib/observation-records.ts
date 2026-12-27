import { taskMetadataValue } from "@noticeos/contract/task-metadata";
import { translateAlert, type AlertFacts } from "@shared/alert-language";
import type { ExecutiveInsight, FlagRecord, SearchPageTrends } from "@shared/asset-detail";
import { viewCovers, type AssetDetailResponse } from "@shared/asset-detail-views";
import { isRetired } from "@shared/asset-setup";
import { findingTaskKey } from "@shared/finding-task";
import type { ObservedProduct, StoredRecord } from "@shared/observation";
import { evidenceInstant } from "@shared/signal-liveness";
import type { LiveTasksPayload } from "@shared/tasks";
import type { AttentionItem, WallPayload } from "@shared/wall";
import type { WorkItem, WorkPayload } from "@shared/work";
import { formatCalendarDate, formatCalendarRange, formatInt } from "@/lib/format";
import { liveRows, TASK_STATUSES } from "@/lib/task-board-read";

// The records Notice already holds, as the rows a person's words are matched
// against (shared/observation.ts). Every one comes from a read the desk makes
// anyway, for the workspace this browser is signed in to.

/** The calendar day of an instant, in UTC, as the store wrote it. */
function day(instant: string): string {
  return formatCalendarDate(instant.slice(0, 10));
}

function alertRecord(alert: AlertFacts & Pick<FlagRecord | AttentionItem, "id" | "firstFiredAt" | "verification">, nowMs: number): StoredRecord {
  const confirmed = evidenceInstant(alert.verification?.lastConfirmedAt, nowMs);
  const since = alert.verification?.state === "source-ended" ? "no longer reported"
    : confirmed === null ? "not confirmed since" : `last confirmed ${day(confirmed)}`;
  return {
    id: `alert:${alert.id}`, kind: "alert", title: translateAlert(alert).headline,
    detail: `First detected ${day(alert.firstFiredAt)}; ${since}`,
    sources: [`alert:${alert.id}`],
  };
}

function findingRecord(finding: ExecutiveInsight): StoredRecord {
  const own = findingTaskKey(finding);
  return {
    id: `finding:${finding.key}`, kind: "finding", title: finding.title,
    detail: `${finding.primary.label}: ${finding.primary.value}, ${formatCalendarRange(finding.windowStart, finding.windowEnd)}`,
    sources: [...new Set([`finding:${finding.key}`, `${own.kind}:${own.key}`])],
  };
}

function pageRecords({ pages, currentStart, currentEnd, previousStart, previousEnd }: SearchPageTrends): StoredRecord[] {
  return pages.map((page) => ({
    id: `page:${page.page}`, kind: "page", title: page.path,
    detail: `Google clicks: ${formatInt(page.currentClicks)}, ${formatCalendarRange(currentStart, currentEnd)}; ${formatInt(page.previousClicks)}, ${formatCalendarRange(previousStart, previousEnd)}`,
    sources: [`page:${page.page}`],
  }));
}

/** The alerts, findings and pages stored for one product, or null when this
 * read does not carry them, which is not the same as having none. */
export function storedEvidence(detail: AssetDetailResponse, nowMs: number): StoredRecord[] | null {
  if (!viewCovers(detail, "health")) return null;
  return [
    ...[...detail.flags.open, ...detail.flags.snoozed].map((flag) => alertRecord(flag, nowMs)),
    ...(detail.executive?.items ?? []).map(findingRecord),
    ...(detail.executive?.searchPages ? pageRecords(detail.executive.searchPages) : []),
  ];
}

function taskRecord(task: Pick<WorkItem, "id" | "title" | "status"> & { metadata?: Record<string, unknown> | null }): StoredRecord {
  const kind = taskMetadataValue(task.metadata, "kind"), key = taskMetadataValue(task.metadata, "key");
  return {
    id: task.id, kind: "task", title: task.title, detail: TASK_STATUSES.find(({ stored }) => stored === task.status)?.label ?? task.status,
    sources: typeof kind === "string" && typeof key === "string" ? [`${kind}:${key}`] : [],
  };
}

/** A project's tasks that are not closed, from its live board. */
export function openTaskRecords(board: LiveTasksPayload): StoredRecord[] {
  return liveRows(board, { containers: true }).filter(({ status }) => status !== "closed").map((task) => taskRecord(task));
}

/** Every product that is not archived, with the alerts, findings and open
 * tasks the portfolio reads carry: enough to tell which one a text is about. */
export function productsToMatch(wall: WallPayload, work: WorkPayload | undefined, nowMs: number): ObservedProduct[] {
  const alerts = [...wall.attention, ...wall.snoozed];
  return wall.assets.filter(({ status }) => !isRetired(status)).map((asset) => {
    const project = work?.projects.find((entry) => entry.asset === asset.id);
    const tasks = project ? [...project.ready, ...project.inProgress, ...(project.blocked ?? []), ...project.deferred, ...project.waiting] : [];
    return {
      id: asset.id, name: asset.displayName,
      records: [
        ...alerts.filter((alert) => (alert.members ?? [alert]).some((member) => member.asset === asset.id)).map((alert) => alertRecord(alert, nowMs)),
        ...(asset.findings ?? []).map(({ key, title }): StoredRecord => ({ id: `finding:${key}`, kind: "finding", title, detail: null, sources: [] })),
        ...new Map(tasks.map((task) => [task.id, taskRecord(task)])).values(),
      ],
    };
  });
}
