import { deployReferences } from "@noticeos/contract/deploy-references";
import type { GradedResult, HeldChange } from "@noticeos/contract/outcome-learning";
import { selectNextWork, type NextWork, type WorkLink, type WorkSignal, type WorkSource } from "@noticeos/contract/work-selection";
import type { WatchScopeInput } from "@noticeos/contract/create-watch-window";
import { translateAlert } from "@shared/alert-language";
import type { AssetDetailFor } from "@shared/asset-detail-views";
import { hiddenFindings } from "@shared/finding-value";
import { isAmber, pulseAmber } from "@shared/freshness";
import { findingTasks } from "@shared/finding-task";
import { findingBasis, type RecommendationSubject, type RecommendationValidity } from "@shared/recommendation-validity";
import { evidenceInstant } from "@shared/signal-liveness";
import { isTaskId } from "@shared/tasks";
import { WORK_POLL_CADENCE_HOURS } from "@shared/work";
import { gradedResults, heldChanges, lastResult, type ClosedCheck } from "./past-results";
import { runningChecks } from "@shared/watch-windows";

// Only match the topic of a read-only check. The goal can be an instruction
// not to increase a metric, so never infer a desired direction or target.
const topics = [
  /\bsign[ -]?ups?\b/iu, /\bbookings?\b/iu, /\bdownloads?\b/iu, /\bsaves?\b/iu,
  /\borders?\b/iu, /\bpurchases?\b/iu, /\bexports?\b/iu, /\bsubscriptions?\b/iu,
  /\bclicks?\b/iu, /\bvisits?\b/iu, /\bimpressions?\b/iu, /\bretention\b/iu,
];

export type ProductSuggestion = NextWork & { separateInspection?: true };

/** What the page's own record can't say: other products' compared releases, and
 * further kinds of change on hold. */
export interface Learned {
  history?: readonly GradedResult[];
  held?: readonly HeldChange[];
}

// Two searches can lead to one page. A different series permits reading its
// reports, never a change to the experience while the comparison is open.
function separateSeries(a: WatchScopeInput, b: WatchScopeInput | undefined): boolean {
  if (!b) return false;
  if ("query" in a && "query" in b) {
    const normalized = (query: string) => query.trim().replace(/\s+/gu, " ").toLowerCase();
    return normalized(a.query) !== normalized(b.query);
  }
  if ("page" in a && "page" in b) {
    const path = (page: string) => {
      if (!/^(?:https?:\/\/|\/)/iu.test(page)) return null;
      const url = new URL(page, "https://example.com");
      return decodeURIComponent(url.pathname).toLowerCase().replace(/\/+$/, "");
    };
    try {
      const left = path(a.page), right = path(b.page);
      return left !== null && right !== null && left !== right;
    } catch { return false; }
  }
  return false;
}

export function nextProductWork(
  data: AssetDetailFor<"overview">, goal: string, nowMs: number,
  assess: (subject: RecommendationSubject) => RecommendationValidity,
  learned: Learned = {},
): ProductSuggestion | null {
  const productId = data.asset.id;
  // A result can be delivered to a new review task after the original closes.
  // Keep the change that opened the check as an independent link.
  const changes = new Map(data.annotations.items.map(change => [String(change.id), change]));
  const filed = new Set(data.handoffTasks?.map(task => task.taskId));
  const tasksOf = (w: typeof data.watches.open[number]) => {
    if (w.refKind === "manual") return [];
    const change = w.refKind === "annotation" ? changes.get(w.ref) : undefined;
    // A decision's ref is usually a finding key, which can look like a task id.
    const named = w.refKind === "annotation" || filed.has(w.ref) ? w.ref : null;
    return [named, w.readbackTaskId, change && deployReferences(change).task].filter(isTaskId);
  };
  const finished: ClosedCheck[] = [...data.watches.closed, ...data.watches.earlier ?? []]
    .map(watch => ({ watch, tasks: tasksOf(watch) }));
  const running = runningChecks(data.watches.open);
  const signals: WorkSignal[] = [];
  const measured = new Set<string>();
  for (const flag of data.flags.open) {
    if (flag.kind !== "anomaly" || flag.severity === "info") continue;
    const live = flag.liveness.state === "live";
    const decline = flag.liveness.state === "awaiting-decision" && flag.liveness.verdict === "kill_confirmed";
    if (!live && !decline) continue;
    const notice = translateAlert(flag);
    signals.push({
      kind: "alert", key: String(flag.id), productId, title: notice.headline,
      evidence: notice.evidence[0]?.detail ?? "Last detected on " + flag.firedAt.slice(0, 10),
      supports: null, quality: "current", concern: decline || flag.severity === "error" ? "harm" : "risk",
    });
  }
  const snapshot = data.executive?.asset === productId ? data.executive : null;
  if (snapshot) {
    const hidden = new Set(hiddenFindings(snapshot, data.decisions));
    for (const finding of snapshot.items) {
      if (hidden.has(finding)) continue;
      const validity = assess(findingBasis(finding));
      const sources = validity.sources;
      const recent = validity.generatedAt && validity.evidenceThrough && validity.state === "unverified" &&
        validity.sourceList.available && !validity.sourceList.truncated && sources.length > 0 &&
        sources.every(source => source.latest && source.latest.status !== "error" &&
          source.window?.end === source.latest.reportDate) &&
        !pulseAmber(nowMs, validity.generatedAt) && !pulseAmber(nowMs, validity.evidenceThrough);
      const topic = topics.some(pattern => pattern.test(goal) && pattern.test(finding.primary.label));
      const matchesTask = (tasks: readonly string[]) => validity.tasks.linked.some(({ taskId }) => tasks.includes(taskId));
      if (running.some(w => w.refKind === "annotation" && w.scope &&
        (!separateSeries(w.scope, finding.scope) || matchesTask(tasksOf(w))))) {
        measured.add(finding.key);
      }
      const previous = lastResult(finished.filter(({ watch: w, tasks }) =>
        (w.refKind === "decision" && w.ref === finding.key) || matchesTask(tasks)));
      const task = findingTasks(data.handoffTasks, finding)[0];
      signals.push({
        kind: "finding", key: finding.key, productId, title: finding.summary,
        evidence: `${finding.primary.value} ${finding.primary.label} · ${finding.windowEnd}. ${finding.caveat}`.trim(),
        quality: validity.state === "replaced" || validity.state === "newer-evidence" ? "stale"
          : recent && finding.confidence === "high" ? "current" : "partial",
        concern: finding.kind === "warning" ? "risk" : "improvement",
        supports: topic ? goal : null,
        ...previous, change: task?.changeClass, likelihood: task?.likelihood,
      });
    }
  }
  const captured = evidenceInstant(data.operator.capturedAt, nowMs);
  const tasks: WorkLink[] | null = captured && !isAmber(nowMs, captured, WORK_POLL_CADENCE_HOURS) && data.handoffTasks
    ? [
      ...data.handoffTasks.flatMap(({ kind, key, taskId, status }): WorkLink[] => kind === "alert" ? [{ kind, key, taskId, status }] : []),
      ...(snapshot?.items ?? []).flatMap(finding => findingTasks(data.handoffTasks, finding)
        .map(({ taskId, status }): WorkLink => ({ kind: "finding", key: finding.key, taskId, status }))),
    ].filter(({ taskId }) => isTaskId(taskId))
    : null;
  const measuring: (WorkSource | null)[] = [];
  for (const watch of running) {
    if (watch.refKind === "decision" && snapshot?.items.some(item => item.key === watch.ref)) {
      measuring.push({ kind: "finding", key: watch.ref });
    } else if (watch.refKind !== "annotation" || !watch.scope) {
      measuring.push(null);
    }
  }
  const scopedDeploy = running.some(w => w.refKind === "annotation" && w.scope);
  if (scopedDeploy) measuring.push(...signals.filter(s => s.kind === "alert" || measured.has(s.key)));
  const selected = selectNextWork({
    productId, goal, signals, tasks,
    stopped: data.decisions.flatMap(d => d.kind === "finding" && d.status === "dismissed"
      ? [{ kind: "finding" as const, key: d.key }] : []),
    measuring,
    history: [...gradedResults(finished, ({ watch, tasks }) => data.handoffTasks?.find(task => tasks.includes(task.taskId) ||
      (watch.refKind === "decision" && task.kind === "finding" && task.key === watch.ref))?.changeClass), ...learned.history ?? []],
    held: [...heldChanges(data), ...learned.held ?? []],
  });
  // Keep the initial inspection of direct feedback or failures ahead of
  // improvements. A current problem still interrupts a running comparison.
  if (selected?.source.kind === "finding" &&
    data.metrics.some(m => /^(?:negative_feedback|complaints|tests_failed|failed_builds)$/.test(m.name) && (m.last24h ?? 0) > 0)) {
    return null;
  }
  if (scopedDeploy && selected?.source.kind === "finding" && (selected.mode === "prepare" || selected.mode === "check")) {
    return {
      ...selected, mode: "check", separateInspection: true,
      success: selected.mode === "prepare" ? "Inspect the reports for this finding." : selected.success,
      stop: "Leave the product unchanged while the other result is being measured.",
    };
  }
  return selected;
}
