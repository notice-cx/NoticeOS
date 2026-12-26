import { selectNextWork, type WorkLink, type WorkSignal } from "@noticeos/contract/work-selection";
import { translateAlert } from "@shared/alert-language";
import type { AssetDetailFor } from "@shared/asset-detail-views";
import { hiddenFindings } from "@shared/finding-value";
import { isAmber, pulseAmber } from "@shared/freshness";
import { findingTasks } from "@shared/finding-task";
import { findingBasis, type RecommendationSubject, type RecommendationValidity } from "@shared/recommendation-validity";
import { evidenceInstant } from "@shared/signal-liveness";
import { isTaskId } from "@shared/tasks";
import { WORK_POLL_CADENCE_HOURS } from "@shared/work";

// Only match the topic of a read-only check. The goal can be an instruction
// not to increase a metric, so never infer a desired direction or target.
const topics = [
  /\bsign[ -]?ups?\b/iu, /\bbookings?\b/iu, /\bdownloads?\b/iu, /\bsaves?\b/iu,
  /\borders?\b/iu, /\bpurchases?\b/iu, /\bexports?\b/iu, /\bsubscriptions?\b/iu,
  /\bclicks?\b/iu, /\bvisits?\b/iu, /\bimpressions?\b/iu, /\bretention\b/iu,
];

export function nextProductWork(
  data: AssetDetailFor<"overview">, goal: string, nowMs: number,
  assess: (subject: RecommendationSubject) => RecommendationValidity,
) {
  const productId = data.asset.id;
  const signals: WorkSignal[] = [];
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
      const previous = data.watches.closed.find(w =>
        (w.refKind === "decision" && w.ref === finding.key) ||
        (w.refKind !== "manual" && validity.tasks.linked.some(t => t.taskId === w.ref)));
      signals.push({
        kind: "finding", key: finding.key, productId, title: finding.summary,
        evidence: `${finding.primary.value} ${finding.primary.label} · ${finding.windowEnd}. ${finding.caveat}`.trim(),
        quality: validity.state === "replaced" || validity.state === "newer-evidence" ? "stale"
          : recent && finding.confidence === "high" ? "current" : "partial",
        concern: finding.kind === "warning" ? "risk" : "improvement",
        supports: topic ? goal : null,
        prior: previous?.outcome === "kill_confirmed" ? "harm" : previous ? "unclear" : undefined,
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
  const selected = selectNextWork({
    productId, goal, signals, tasks,
    stopped: data.decisions.flatMap(d => d.kind === "finding" && d.status === "dismissed"
      ? [{ kind: "finding" as const, key: d.key }] : []),
    // A saved watch can identify a finding. When it cannot, nothing in
    // this overview proves that the proposed work would avoid the test.
    measuring: data.watches.open.map(w => w.refKind === "decision" && snapshot?.items.some(item => item.key === w.ref)
      ? { kind: "finding" as const, key: w.ref } : null),
  });
  // Keep the initial inspection of direct feedback or failures ahead of
  // improvements. A current problem still interrupts a running comparison.
  if (selected?.source.kind === "finding" &&
    data.metrics.some(m => /^(?:negative_feedback|complaints|tests_failed|failed_builds)$/.test(m.name) && (m.last24h ?? 0) > 0)) {
    return null;
  }
  return selected;
}
