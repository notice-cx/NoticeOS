import { useQueries } from "@tanstack/react-query";
import {
  selectPortfolioWork, type PortfolioInput, type PortfolioPlanEntry, type PortfolioProduct, type PortfolioSelection, type PortfolioSuggestion, type PortfolioTask,
} from "@noticeos/contract/portfolio-selection";
import { selectNextWork, type WorkSignal } from "@noticeos/contract/work-selection";
import { isRetired } from "@shared/asset-setup";
import { viewCovers, type AssetDetailFor, type AssetDetailResponse } from "@shared/asset-detail-views";
import { pauseConflicts, queuedTasks } from "@shared/correction-effects";
import { findingTasks } from "@shared/finding-task";
import { NO_READS, sourceReadings } from "@shared/connection-status";
import { pulseAmber } from "@shared/freshness";
import { activeCorrection, correctionEnd, type Correction } from "@shared/product-goal";
import { recommendationValidity } from "@shared/recommendation-validity";
import type { SourceDecision } from "@shared/source-match";
import { tasksOutdated } from "@shared/task-age";
import type { AssetCard, WallPayload } from "@shared/wall";
import { runningChecks } from "@shared/watch-windows";
import type { WorkItem, WorkPayload, WorkProject } from "@shared/work";
import { recommendationContext } from "@/components/AnalysisEvidence";
import { assetDetailKey } from "@/hooks/useAssetDetail";
import { useOperatorRate } from "@/hooks/useOperatorRate";
import { useWork } from "@/hooks/useWork";
import { workspaceReadDenied } from "@/lib/api";
import { useBrowserRuntime, useOwnerPreferences } from "@/lib/browser-context";
import { homeMoney } from "@/lib/home-money";
import { nextProductWork } from "@/lib/next-work";
import { heldChanges } from "@/lib/past-results";
import { productSignals, readProductGoal } from "@/lib/product-start";
import { correctionKey, readCorrections } from "@/lib/product-understanding";
import { findSources, ownEvidence, savedDecisions, sourceMatchKey } from "@/lib/source-matches";
import { workOutdated } from "@/lib/work-age";

type Detail = AssetDetailFor<"overview">;

/** Work nobody has touched for a week no longer holds a product's next improvement back. */
const STALLED_MS = 7 * 86_400_000;

function taskKind(item: WorkItem): PortfolioTask["kind"] {
  if (item.issueType === "bug") return "repair";
  return item.issueType === "chore" || item.changeClass === "infra" ? "upkeep" : "improvement";
}

function readyTasks({ ready, waiting }: WorkProject): PortfolioTask[] {
  const asked = new Set(waiting.map(({ id }) => id));
  return ready.filter(item => item.status === "open" && !item.assignee && !item.closedAt && !item.choices && !asked.has(item.id) &&
    ["task", "bug", "feature", "chore"].includes(item.issueType))
    .map(item => ({ taskId: item.id, title: item.title, kind: taskKind(item), priority: item.priority,
      createdAt: item.createdAt ?? null, card: item.card ?? null, change: item.changeClass ?? null }));
}

/** Whether the task list alone names an improvement ready on any of these
 * products. It needs none of the reads the comparison does. */
export function improvementReady(work: WorkPayload | undefined, products: readonly Pick<AssetCard, "id">[]): boolean {
  if (!work?.capturedAt) return false;
  const ids = new Set(products.map(({ id }) => id));
  return work.projects.some(project => project.ok && ids.has(project.asset) && readyTasks(project).some(({ kind }) => kind === "improvement"));
}

/** A closed duplicate says nothing against the task it repeats. */
function closedUndone(project: WorkProject | undefined): PortfolioProduct["setAside"] {
  return (project?.recentlyClosed ?? []).flatMap(({ id, title, closedAt, resolution }) =>
    closedAt && resolution && resolution !== "done" && resolution !== "duplicate" ? [{ taskId: id, title, at: closedAt }] : []);
}

/** The open tasks of findings a person dismissed: the task list alone would
 * offer the same idea again. */
function dismissed(detail: Detail | null): PortfolioProduct["setAside"] {
  return (detail?.decisions ?? []).filter(({ kind, status }) => kind === "finding" && status === "dismissed").flatMap(({ key, decidedAt }) => {
    const finding = detail?.executive?.items.find(item => item.key === key);
    return finding ? findingTasks(detail?.handoffTasks ?? null, finding).map(({ taskId }) => ({ taskId, title: finding.summary, at: decidedAt })) : [];
  });
}

/** Failed checks and unhappy customers in the newest daily report. The product's
 * page asks for them to be read before any improvement, so they compete here. */
function reportedProblem(data: Detail, nowMs: number): WorkSignal | null {
  const { failed, feedback } = productSignals(data, nowMs);
  const code = data.productEvidence?.code;
  const broken = code && Date.parse(code.generatedAt) <= nowMs && !pulseAmber(nowMs, code.generatedAt)
    ? code.build === false ? "The latest build failed." : code.tests === false ? "The latest tests failed." : null : null;
  const found = broken ? { title: "Find out which customer actions the failed check affects", evidence: broken }
    : failed ? { title: "Find out which customer actions the failed checks affect", evidence: `The latest daily report counted ${failed.last24h} ${failed.name.replaceAll("_", " ")}.` }
    : feedback ? { title: "Find out where customers got stuck", evidence: `The latest daily report counted ${feedback} negative responses.` } : null;
  return found && { ...found, productId: data.asset.id, kind: "alert", key: "daily-report", quality: "current", concern: "risk", supports: null };
}

function suggestions(data: Detail, goal: string | null, nowMs: number, customer: boolean): PortfolioSuggestion[] {
  const context = recommendationContext(data);
  const pick = (from: Detail) => {
    const work = nextProductWork(from, goal ?? "", nowMs, subject => recommendationValidity(subject, context, nowMs, customer), customer);
    if (!work) return null;
    const finding = work.source.kind === "finding" ? data.executive?.items.find(({ key }) => key === work.source.key) : undefined;
    const concern: WorkSignal["concern"] = work.source.kind === "alert" ? work.mode === "protect" ? "harm" : "risk"
      : finding?.kind === "warning" ? "risk" : "improvement";
    return {
      work, concern, window: finding ? { start: finding.windowStart, end: finding.windowEnd } : null,
      closedAt: data.handoffTasks?.find(({ taskId }) => taskId === work.task?.taskId)?.closedAt ?? null,
      usdPerMonth: finding?.revenue?.currency === "USD" ? finding.revenue.perMonth : null,
    };
  };
  const first = pick(data);
  const found = first ? [first] : [];
  if (first?.work.source.kind === "alert") {
    // What the problem displaces, so the page can say what it delays.
    const displaced = pick({ ...data, flags: { ...data.flags, open: [] } });
    if (displaced) found.push(displaced);
  }
  const problem = reportedProblem(data, nowMs);
  if (problem && first?.work.source.kind !== "alert") {
    const work = selectNextWork({ productId: data.asset.id, goal, signals: [problem], stopped: [], measuring: [], tasks: [] });
    if (work) found.unshift({ work, concern: problem.concern, window: null, closedAt: null, usdPerMonth: null });
  }
  return found;
}

type CorrectionInForce = Pick<Correction, "at" | "until" | "audience"> & { reason: NonNullable<Correction["reason"]> };

function pausedBy(correction: CorrectionInForce | null, detail: Detail | null): PortfolioProduct["paused"] {
  const queued = correction && detail && queuedTasks(detail);
  return queued ? { tasks: pauseConflicts(correction, queued).paused, until: new Date(correctionEnd(correction)).toISOString() } : null;
}

/** The evidence the product's own page uses: without the sources a person said
 * belong to something else. */
function matched(read: Detail, decisions: SourceDecision[]) {
  const readings = sourceReadings(read.asset.id, read.integrations.sources, NO_READS, Date.parse(read.generatedAt));
  const sources = findSources(read, readings, decisions);
  return { detail: ownEvidence(read, sources), linked: !sources.some(({ source, answer }) => source === "tasks" && answer?.match === false) };
}

/** One product as the comparison reads it. Each read is judged at the time its
 * server built it, so the same reads give the same choice on any clock. */
export function portfolioProduct({ card, detail: read, goal, correction = null, decisions = [], work, revenueUsd, customer }: {
  card: Pick<AssetCard, "id" | "displayName" | "senseOnly">;
  detail: Detail | null;
  goal: string | null;
  correction?: CorrectionInForce | null;
  /** What a person answered about this product's sources. */
  decisions?: SourceDecision[];
  /** Undefined too while the tasks are out of date. */
  work: WorkPayload | undefined;
  revenueUsd: number | null;
  /** Whether this is a customer server, where good tasks are older. */
  customer: boolean;
}): PortfolioProduct {
  const { detail, linked } = read ? matched(read, decisions) : { detail: null, linked: true };
  const workMs = Date.parse(work?.generatedAt ?? "");
  const project = linked && work?.capturedAt
    ? work.projects.find(row => row.asset === card.id && row.ok) : undefined;
  const checks = runningChecks(detail?.watches.open ?? []);
  return {
    productId: card.id, name: card.displayName, read: detail !== null, monitorOnly: card.senseOnly, goal, revenueUsd,
    suggestions: detail ? suggestions(detail, goal, Date.parse(detail.generatedAt), customer) : [],
    tasks: project ? readyTasks(project) : linked ? null : [],
    underway: (project?.inProgress ?? []).filter(item => !item.updatedAt || workMs - Date.parse(item.updatedAt) < STALLED_MS)
      .map(item => ({ taskId: item.id, title: item.title, kind: taskKind(item) })),
    setAside: [...closedUndone(project), ...dismissed(detail)],
    held: detail ? heldChanges(detail) : [],
    paused: pausedBy(correction, detail),
    measuring: checks.length ? { next: checks.flatMap(check => check.nextCheckDate ?? []).sort()[0] ?? null } : null,
    parkedUntil: (project?.deferred ?? []).flatMap(item => item.deferUntil ?? []).sort()[0] ?? null,
  };
}

const PARALLEL_READS = 4;
let reading = 0;
const queue: (() => void)[] = [];

/** One read per product, a few at a time: a large portfolio must not hold every
 * connection the rest of the page needs. */
async function inTurn<T>(read: () => Promise<T>): Promise<T> {
  if (reading >= PARALLEL_READS) await new Promise<void>(resolve => queue.push(resolve));
  else reading += 1;
  try { return await read(); } finally {
    const next = queue.shift();
    if (next) next();
    else reading -= 1;
  }
}

export interface PortfolioReading {
  /** null while a product is still being read. */
  selection: PortfolioSelection | null;
  /** Everything compared except the plan, so a choice can be previewed with
   * the comparison it would change. null with `selection`. */
  compared: PortfolioInput | null;
  /** When the oldest report behind the choice was read. */
  readAt: string | null;
}

/** Every product's own overview and the task board, compared. `plan` is the
 * owner's saved focus, hold or stop for each product. */
export function usePortfolioNext({ wall, nowMs, enabled, plan }: {
  wall: WallPayload | undefined;
  nowMs: number;
  enabled: boolean;
  plan?: readonly PortfolioPlanEntry[];
}): PortfolioReading {
  const { api, owner } = useBrowserRuntime();
  const preferences = useOwnerPreferences();
  const operatorRateUsdPerMin = useOperatorRate(enabled);
  const cards = enabled ? (wall?.assets ?? []).filter(card => !isRetired(card.status)) : [];
  // As on Home, a standalone installation watches the tasks it saves each minute.
  const hosted = owner.mode === "hosted";
  const board = useWork({ enabled: enabled && cards.length > 0, watch: !hosted });
  const details = useQueries({
    queries: cards.map(card => ({
      queryKey: assetDetailKey(card.id, "overview"),
      queryFn: ({ signal }: { signal: AbortSignal }) => inTurn(() => api.fetchAssetDetail(card.id, signal, "overview")),
      staleTime: 60_000,
      refetchInterval: 300_000,
      refetchOnWindowFocus: true,
    })),
  });
  if (!wall || board.isLoading || details.some(({ isLoading }) => isLoading)) return { selection: null, compared: null, readAt: null };

  // A customer's first answer after a night away can name work finished since.
  const tasks = board.isError || workOutdated(board, nowMs, !hosted) || tasksOutdated(board.data?.capturedAt, nowMs, hosted) ? undefined : board.data;
  const earned = homeMoney(wall.portfolio, wall.assets)?.bySite ?? [];
  const reads = details.map(({ data, error }) => {
    const read: AssetDetailResponse | undefined = workspaceReadDenied(error) ? undefined : data;
    return read && viewCovers(read, "overview") ? read : null;
  });
  const products = cards.map((card, index) => {
    const detail = reads[index] ?? null;
    const goal = !detail ? null : hosted ? detail.productGoal?.goal ?? null : readProductGoal(preferences, detail.asset);
    return portfolioProduct({
      card, detail, goal, work: tasks, customer: hosted,
      decisions: !detail ? [] : hosted ? detail.sourceMatches?.decisions ?? [] : savedDecisions(preferences.read(sourceMatchKey(detail.asset))),
      revenueUsd: earned.find(({ id }) => id === card.id)?.amount ?? null,
      correction: !detail || !goal ? null : hosted ? detail.productGoal?.active ?? null
        : activeCorrection(readCorrections(preferences.read(correctionKey(detail.asset, goal))), Date.parse(detail.generatedAt)),
    });
  });
  const compared = { products, operatorRateUsdPerMin, nowMs };
  return {
    selection: selectPortfolioWork({ ...compared, plan }), compared,
    readAt: reads.flatMap(read => read ? [read.generatedAt] : []).concat(board.data?.capturedAt ?? []).sort()[0] ?? null,
  };
}
