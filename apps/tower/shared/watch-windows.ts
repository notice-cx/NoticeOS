// Opening a pre-registered outcome check from the Tower: what the composer
// prefills from, and what it refuses on. Every refusal here mirrors a 422 the
// ingest route already issues (workers/ingest/src/routes/watch-windows.ts);
// the route stays the authority, and this only tells the operator earlier.
// `WATCH_SERIES` (@noticeos/contract) names the measurable series once.

import {
  WATCH_MIN_WINDOW_COVERAGE,
  WATCH_SERIES,
  watchScopeRequired,
  WATCH_PLAN_TEXT_MAX,
  type WatchPlanInput,
  type WatchQueryHistory,
  type WatchScopeInput,
  type WatchSeries,
} from "@noticeos/contract/create-watch-window";
import {
  watchCheckOffsets,
  watchDaySpan,
  watchThresholdPair,
  type WatchCalibration,
} from "@noticeos/contract/watch-proposal";

import { effectWords, type MeasuredEffect } from "@noticeos/contract/release-plan";

export type {
  WatchQueryHistory,
  WatchRecordedChangeCalendar,
} from "@noticeos/contract";

/** What a new check is proposed with, shared with ingest, which registers a
 * deploy's check from the same values. */
export {
  WATCH_BASELINE_DAYS,
  WATCH_DEFAULT_DELTA_PCT,
  WATCH_VERDICT_DAYS,
  watchBaselineFor,
  watchCalibration,
  watchCheckOffsets,
  watchDaySpan,
  type WatchCalibration,
  type WatchSeriesHistory,
} from "@noticeos/contract/watch-proposal";

/** Signed percent changes from baseline, in the measured series' direction.
 * A goal to lower average search position has a negative goalPct. */
export interface GoalComparison {
  actualPct: number;
  goalPct: number;
}

// ---------------------------------------------------------------------------
// Per-asset threshold calibration
// ---------------------------------------------------------------------------

/** How far back the calibration reads. Long enough that a 28-day window has
 * many historical comparisons to be measured over, short enough that an asset's
 * behaviour a season ago does not outvote what it does now. */
export { WATCH_CALIBRATION_DAYS } from "@noticeos/contract/create-watch-window";

/** The share of a window that must carry observations before the calibration
 * will count it — the evaluator's rule, re-exported rather than restated. */
export { WATCH_MIN_WINDOW_COVERAGE };

/**
 * What the composer's threshold stands on — a code and its evidence, never a
 * sentence. A calibration beside a query scope is admissible only with the
 * query history that proves its grain, so a caller cannot relabel the site
 * calibration as a query floor.
 */
export type WatchCalibrationBasis =
  /** Measured on this asset's own series. */
  | { kind: "asset"; calibration: WatchCalibration }
  /** Measured on the one query's own daily Google history. */
  | { kind: "query"; calibration: WatchCalibration; history: WatchQueryHistory }
  /** Nothing to measure from: the threshold is `WATCH_DEFAULT_DELTA_PCT`. */
  | { kind: "none"; gap: WatchCalibrationGap };

export type WatchCalibrationGap =
  /** The asset's series cannot support two coverage-valid windows. */
  | "short-history"
  /** The query archive exists, but too few of its days carry this query. */
  | "query-sparse"
  /** No retained daily Google query span at all. */
  | "no-query-archive"
  /** One page: the form reads no history at that grain. */
  | "one-page";

export function watchCalibrationBasis(
  calibration: WatchCalibration | null,
  scope: WatchScopeInput | null = null,
  queryHistory: WatchQueryHistory | null = null,
): WatchCalibrationBasis {
  if (scope && "page" in scope) return { kind: "none", gap: "one-page" };
  if (scope) {
    if (calibration && queryHistory) {
      return { kind: "query", calibration, history: queryHistory };
    }
    const archive = Boolean(queryHistory?.archiveFirstDay && queryHistory.archiveLastDay);
    return { kind: "none", gap: archive ? "query-sparse" : "no-query-archive" };
  }
  return calibration
    ? { kind: "asset", calibration }
    : { kind: "none", gap: "short-history" };
}

/** The days a registration made today would be read on — the interim checks
 * and, last, the verdict — as calendar days, so the composer can show the plan
 * as dates rather than as "read again 7 · 14 · 28 days from today". */
export function watchCheckDates(today: string, verdictDays: number): string[] {
  return watchCheckOffsets(verdictDays).map((offset) => shiftDay(today, offset));
}

/** A metric name alone does not identify a series, so the provider travels with
 * it — exactly as the schema stores it. One lookup for every surface: the
 * chooser, the pending list, and the closed verdict all print this string. */
export function watchSeriesLabel(
  integration: string,
  metric: string,
): string {
  const known = WATCH_SERIES.find(
    (series) => series.integration === integration && series.metric === metric,
  );
  if (known) return known.label;
  // A row the store holds and this build does not know about still has to
  // render as something an operator can read.
  const provider =
    integration === "ga4" ? "Analytics" : integration === "gsc" ? "Google" : "Bing";
  return `${provider} ${metric.replace(/_/g, " ")}`;
}

/**
 * The one query or page a stored window measures, or null for the whole site.
 * Read defensively: `watch_windows.scope_json` predates the registration
 * boundary that now validates it, so anything but one non-empty selector is
 * treated as no scope to show rather than thrown.
 */
export function storedWatchScope(json: string | null): WatchScopeInput | null {
  if (json === null) return null;
  try {
    const value: unknown = JSON.parse(json);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length !== 1) return null;
    const [key, selected] = entries[0]!;
    if (typeof selected !== "string" || selected.trim().length === 0) return null;
    if (key === "query") return { query: selected.trim() };
    if (key === "page") return { page: selected.trim() };
    return null;
  } catch {
    return null;
  }
}

/** How a scoped window's selector reads beside its series: the query in
 * quotes, a page as its path or URL. */
export function watchScopeText(scope: WatchScopeInput): string {
  return "query" in scope ? `“${scope.query}”` : scope.page;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The evaluator's figures from a closed window's note. Older notes begin with
 * the store's own words for the series, its scope and the check (`gsc/clicks
 * for query “x” at +28d: `), which the row already shows as its title; that
 * exact prefix is removed on the read side, because the store is never
 * rewritten. Any other note is returned as stored.
 */
export function watchVerdictFigures(
  note: string | null,
  integration: string,
  metric: string,
): string | null {
  if (note === null) return null;
  const series = `${escapeRegExp(integration)}/${escapeRegExp(metric)}`;
  const legacy = new RegExp(`^${series}(?: for (?:query “.*?”|page .+?))?(?: at \\+\\d+d)?: `);
  const figures = note.replace(legacy, "");
  return figures.length > 0 ? figures : note;
}

// ---------------------------------------------------------------------------
// When an open check is late
// ---------------------------------------------------------------------------

/** The stored dates an open check's lateness is read from. */
export interface OpenCheckDates {
  /** The earliest registered check with no reading; null when there is none. */
  nextCheckDate: string | null;
  /** The last registered check, whose reading closes the window. Absent on an
   * older payload, which cannot say whether a late check is the final one. */
  finalCheckDate?: string | null;
  /** The site is archived: the daily job leaves its checks open and unread. */
  archived?: boolean;
  /** Saved with a plan whose change has not shipped: no check has a date yet. */
  waiting?: boolean;
}

/** The open checks whose change has shipped. A plan still waiting for its deploy
 * measures nothing yet, so it holds no other work back. */
export function runningChecks<W extends { waiting?: boolean }>(open: readonly W[]): W[] {
  return open.filter((watch) => !watch.waiting);
}

export type OpenCheckTiming =
  | { state: "undated" }
  /** The days start at the deploy, so nothing is due or late. */
  | { state: "waiting" }
  | {
      state: "timely" | "overdue" | "archived";
      /** The check described: the final one once its own date has passed. */
      date: string;
      /** Whole UTC days from today to `date`; negative once it has passed. */
      days: number;
      check: "interim" | "final" | null;
    };

/**
 * Whether an open check is late, the one rule every surface reads.
 *
 * The daily job (workers/ingest/src/watch-windows.ts) reads a check on its own
 * UTC date and does not wait for the source to settle: days without data count
 * against coverage instead. So a check with no reading is due through the end
 * of that UTC day and overdue from the next one. The job skips an archived
 * site, so its checks are never overdue.
 */
export function openCheckTiming(watch: OpenCheckDates, nowMs: number): OpenCheckTiming {
  const today = watchDayOf(new Date(nowMs).toISOString());
  const daysTo = (day: string) => watchDaySpan(today, day) - 1;
  const { nextCheckDate: next, finalCheckDate: final } = watch;
  if (watch.waiting) return { state: "waiting" };
  if (next === null || !isDay(next)) return { state: "undated" };
  const finalMissed = final != null && daysTo(final) < 0;
  const date = finalMissed ? final : next;
  const days = daysTo(date);
  const check = final == null ? null : date === final ? "final" : "interim";
  return { state: watch.archived ? "archived" : days < 0 ? "overdue" : "timely", date, days, check };
}

/** "final check 3 days overdue", "check due today", "check in 4 days". */
export function openCheckText(timing: OpenCheckTiming): string {
  if (timing.state === "undated") return "no check date";
  if (timing.state === "waiting") return "not shipped yet";
  if (timing.state === "archived") return "not read while archived";
  const { days, check } = timing;
  if (days === 0) return "check due today";
  const duration = `${Math.abs(days)} ${Math.abs(days) === 1 ? "day" : "days"}`;
  return days > 0 ? `check in ${duration}` : `${check ? `${check} ` : ""}check ${duration} overdue`;
}

export interface OpenCheckCounts {
  overdue: number;
  /** Of the overdue ones. Together less than `overdue` when a payload cannot
   * say which kind a check is. */
  interim: number;
  final: number;
  undated: number;
}

export function countOpenChecks(timings: readonly OpenCheckTiming[]): OpenCheckCounts {
  const overdue = timings.flatMap((timing) => (timing.state === "overdue" ? [timing.check] : []));
  return {
    overdue: overdue.length,
    interim: overdue.filter((check) => check === "interim").length,
    final: overdue.filter((check) => check === "final").length,
    undated: timings.filter((timing) => timing.state === "undated").length,
  };
}

/** "1 final · 2 interim checks overdue"; the plain count when a kind is unknown. */
export function overdueChecksText({ overdue, interim, final }: OpenCheckCounts): string {
  const kinds = [final > 0 ? `${final} final` : null, interim > 0 ? `${interim} interim` : null].filter(Boolean).join(" · ");
  return `${interim + final === overdue ? kinds : overdue} ${overdue === 1 ? "check" : "checks"} overdue`;
}

/**
 * What a new change to a product, page or query would disturb: the running
 * check it overlaps that ends last. A whole-product check is disturbed by any
 * change on the product. Null when nothing is being measured there.
 */
export function measurementHold<T extends OpenCheckDates & { id: string; scope: WatchScopeInput | null }>(
  open: readonly T[],
  scope: WatchScopeInput | null,
): T | null {
  const same = (a: WatchScopeInput, b: WatchScopeInput) => JSON.stringify(a) === JSON.stringify(b);
  return open
    .filter((watch) => !watch.waiting && !watch.archived && (scope === null || watch.scope === null || same(watch.scope, scope)))
    .sort((a, b) => (b.finalCheckDate ?? "").localeCompare(a.finalCheckDate ?? ""))[0] ?? null;
}

// ---------------------------------------------------------------------------
// What a closed check found
// ---------------------------------------------------------------------------

/** The evaluator's four stored outcomes in the operator's words. Each says what
 * the number did, not why. `inconclusive` says that there is no verdict, not
 * that nothing moved: a check with no thresholds closes this way beside a large
 * change. */
export const WATCH_OUTCOME_LABEL = {
  ship_confirmed: "Improved past the goal",
  kill_confirmed: "Got worse",
  inconclusive: "No clear result",
  unmeasurable: "Could not be measured",
} as const;

export function isWatchOutcome(value: unknown): value is keyof typeof WATCH_OUTCOME_LABEL {
  return typeof value === "string" && Object.hasOwn(WATCH_OUTCOME_LABEL, value);
}

/** A closed check in one phrase. Only a comparison says what the change did; any
 * other rise or fall is named with what it does not show. */
export function watchResultText({ outcome, effect }: { outcome: string | null; effect?: MeasuredEffect }): string | null {
  if (effect?.method === "comparison") return effectWords(effect).label;
  if (!isWatchOutcome(outcome)) return null;
  const moved = outcome === "ship_confirmed" || outcome === "kill_confirmed";
  return moved ? `${WATCH_OUTCOME_LABEL[outcome]}, effect not proven` : WATCH_OUTCOME_LABEL[outcome];
}

// ---------------------------------------------------------------------------
// Opening the composer from somewhere other than the timeline
// ---------------------------------------------------------------------------

/** What a surface (a query row, a finding card) knows about the check it is
 * asking to open. */
export interface WatchSeed {
  /** What the operator was looking at, in their words — the composer's note,
   * and its `ref` when there is no timeline event to point at. */
  subject: string;
  /** The series that row or card is about, so the operator is not re-choosing a
   * metric the surface already knows. */
  series: WatchSeries;
  /** The exact query this row asks about. GSC series retain this scope; changing
   * the composer to a provider without a query-grain archive visibly widens it
   * to the asset instead of silently carrying or dropping the selector. */
  query: string | null;
  /** The one page the check is about, when it is a page and not a query; it
   * widens the same way. */
  page?: string | null;
  /** The recorded change the check is opened on. The form then starts from it,
   * and `taskId` is the task it shipped, which receives the result. */
  changeId?: number;
  /**
   * The task somebody filed from this row or card, when one exists. It becomes
   * the window's `ref`; the task's closure never implies a verdict — closed
   * means shipped, not proven. `null` when nothing was filed or the register
   * could not be asked, which leaves the ref as the operator's own words.
   */
  taskId: string | null;
}

/** The one query or page a seeded check is about, whatever series it reads. */
function seededScope(seed: WatchSeed | null): WatchScopeInput | null {
  if (seed?.query) return { query: seed.query };
  return seed?.page ? { page: seed.page } : null;
}

/** The exact selector a GSC series keeps from a seeded query or page, or null. */
export function watchScopeFor(
  seed: WatchSeed | null,
  series: WatchSeries,
): WatchScopeInput | null {
  return series.integration === "gsc" ? seededScope(seed) : null;
}

/**
 * What a seeded query's or page's check will actually judge, as a state the
 * composer draws before the operator registers. `query` and `page`: only that
 * query's or page's daily Google row is compared. `widened`: the chosen
 * provider keeps no series that narrow, so the check is asset-wide. `null`
 * when nothing was narrowed.
 */
export type WatchScopeState =
  | { kind: "query"; query: string }
  | { kind: "page"; page: string }
  | ({ kind: "widened" } & WatchScopeInput);

export function watchScopeState(
  seed: WatchSeed | null,
  series: WatchSeries,
): WatchScopeState | null {
  const scope = seededScope(seed);
  if (!scope) return null;
  if (series.integration !== "gsc") return { kind: "widened", ...scope };
  return "query" in scope ? { kind: "query", ...scope } : { kind: "page", ...scope };
}

/**
 * The series a finding is about, read off its own sources. A finding names its
 * provider, not a metric, so the metric is that provider's headline outcome.
 * A finding sourced only from providers the evaluator cannot read returns
 * null, and the composer falls back to the asset's own default lane.
 */
export function watchSeriesForSources(
  sources: readonly string[],
): WatchSeries | null {
  const headline: Record<string, string> = {
    gsc: "clicks",
    "bing-webmaster": "clicks",
    ga4: "sessions",
  };
  for (const source of sources) {
    const integration = source.split("/")[0] ?? "";
    const metric = headline[integration];
    if (!metric) continue;
    const series = WATCH_SERIES.find(
      (option) => option.integration === integration && option.metric === metric,
    );
    if (series) return series;
  }
  return null;
}

/** What the operator has chosen so far. Not the request body: `asset` is the
 * page's, and the body is derived once, by `watchDraftBody`. */
export interface WatchDraft {
  refKind: "annotation" | "decision" | "manual";
  ref: string;
  series: WatchSeries;
  baselineStart: string;
  baselineEnd: string;
  verdictDays: number;
  minDeltaPct: number;
  note: string;
  scope: WatchScopeInput | null;
  /** The task that receives the result, or null. */
  taskId?: string | null;
  /** The prediction, on a change that has not shipped. `safety` and `audience`
   * are the operator's own words, empty when left out. */
  plan?: { expectedPct: number; audience: string; safety: string; comparison: string } | null;
}

/** One reason a draft cannot be registered, in the operator's words. `field`
 * names the control to point at; the sentence is what the route would have
 * said, said earlier. */
export interface WatchDraftIssue {
  field: "ref" | "baseline" | "verdict" | "threshold" | "series" | "plan";
  message: string;
}

/**
 * Every refusal the ingest route would issue, checked while the form is still
 * open. `today` is the calendar day the registration would carry.
 *
 * The order matters: the operator fixes one thing at a time, and the composer
 * shows the first issue rather than a wall of them.
 */
export function watchDraftIssues(
  draft: WatchDraft,
  today: string,
): WatchDraftIssue[] {
  const issues: WatchDraftIssue[] = [];
  if (watchScopeRequired(draft.series) && draft.scope === null) {
    // The route's rule: an average is taken over whatever the asset appeared
    // for, so asset-wide it reads the query mix as much as the change.
    issues.push({
      field: "series",
      message: `${draft.series.label} needs one query — watch it from Search`,
    });
  }
  if (draft.ref.trim().length === 0) {
    issues.push({ field: "ref", message: "Name what changed — a watch is a check on something." });
  }
  if (!isDay(draft.baselineStart) || !isDay(draft.baselineEnd)) {
    issues.push({ field: "baseline", message: "The baseline needs two calendar dates." });
    return issues;
  }
  if (draft.baselineStart > draft.baselineEnd) {
    issues.push({ field: "baseline", message: "The baseline starts after it ends." });
    return issues;
  }
  if (draft.plan && draft.baselineEnd >= today) {
    issues.push({ field: "baseline", message: `Baseline must end before ${today}` });
  } else if (draft.baselineEnd > today) {
    // A baseline running past the registration measures the change against
    // itself. The date pickers stop at today; this catches a typed date.
    issues.push({
      field: "baseline",
      message: `Baseline must end by ${today}`,
    });
  }
  const span = watchDaySpan(draft.baselineStart, draft.baselineEnd);
  if (draft.verdictDays < span) {
    // A post window shorter than the baseline reaches back over the change.
    // The composer disables the shorter horizons; this catches the rest.
    issues.push({
      field: "verdict",
      message: `Verdict must be at least ${span} days out`,
    });
  }
  if (!(draft.minDeltaPct > 0)) {
    issues.push({
      field: "threshold",
      message: "Pick a percentage above 0",
    });
  }
  if (draft.plan) {
    const { expectedPct, comparison } = draft.plan;
    const own = draft.scope === null ? "" : "query" in draft.scope ? draft.scope.query : draft.scope.page;
    if (!(expectedPct >= draft.minDeltaPct)) {
      issues.push({ field: "plan", message: `Predict an improvement of at least ${draft.minDeltaPct}%` });
    } else if (comparison.trim() && comparison.trim().toLowerCase() === own.trim().toLowerCase()) {
      issues.push({ field: "plan", message: "Compare with something this change does not touch" });
    }
  }
  return issues;
}

/** The prediction as the route takes it. The form asks how much better, so the
 * sign comes from the series: a lower position is the improvement. */
function planBody({ plan, series, scope }: WatchDraft): WatchPlanInput | null {
  if (!plan) return null;
  const compared = plan.comparison.trim();
  return {
    expected_pct: series.improvesWhen === "up" ? plan.expectedPct : -plan.expectedPct,
    audience: plan.audience.trim().slice(0, WATCH_PLAN_TEXT_MAX) || null,
    safety: plan.safety.trim().slice(0, WATCH_PLAN_TEXT_MAX) || null,
    comparison: !compared ? null
      : scope === null ? { asset: compared } : "query" in scope ? { query: compared } : { page: compared },
  };
}

/**
 * The request body, derived from the draft in one place. `registered_at` is
 * deliberately absent: the route allows backdating, but a window whose final
 * check has already passed would collect a verdict from numbers already seen,
 * so the baseline may be old and the checks always start now. `scope` is
 * present only when a seeded query or page and a GSC series make the selector
 * answerable, and `readback_bead` only when a task receives the result.
 */
export function watchDraftBody(draft: WatchDraft): {
  ref_kind: string;
  ref: string;
  metric_integration: string;
  metric: string;
  baseline_start: string;
  baseline_end: string;
  check_offsets: number[];
  thresholds: {
    ship: { direction: "up" | "down"; min_delta_pct: number };
    kill: { direction: "up" | "down"; min_delta_pct: number };
  };
  scope?: WatchScopeInput;
  note: string | null;
  readback_bead?: string;
  plan?: WatchPlanInput;
} {
  const plan = planBody(draft);
  return {
    ref_kind: draft.refKind,
    ref: draft.ref.trim(),
    metric_integration: draft.series.integration,
    metric: draft.series.metric,
    baseline_start: draft.baselineStart,
    baseline_end: draft.baselineEnd,
    check_offsets: watchCheckOffsets(draft.verdictDays),
    thresholds: watchThresholdPair(draft.series, draft.minDeltaPct),
    ...(draft.scope ? { scope: draft.scope } : {}),
    note: draft.note.trim().length > 0 ? draft.note.trim() : null,
    ...(draft.taskId ? { readback_bead: draft.taskId } : {}),
    ...(plan ? { plan } : {}),
  };
}

/** `YYYY-MM-DD` for an instant, in UTC — the grain `signal_observations` and
 * every baseline date are recorded in. */
export function watchDayOf(iso: string): string {
  return iso.slice(0, 10);
}

function isDay(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(dayMs(value));
}

function dayMs(day: string): number {
  return Date.parse(`${day}T00:00:00.000Z`);
}

/** Calendar-day arithmetic in UTC, so the viewer's timezone cannot move a
 * check's date by a day. */
function shiftDay(day: string, delta: number): string {
  return new Date(dayMs(day) + delta * 86_400_000).toISOString().slice(0, 10);
}
