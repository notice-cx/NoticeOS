import type {
  WatchMeasured,
  WatchOutcome,
  WatchSlice,
  WatchWindowItem,
} from "../shared/asset-detail";
import type { CardWatches } from "../shared/wall";
import { replacedCheckSql } from "@noticeos/contract/deploy-checks";
import {
  judgeEffect,
  plannedRelease,
  planStartDay,
  storedWatchEvidence,
  storedWatchPlan,
  type MeasuredEffect,
  type RecordedChange,
  type WatchEvidence,
  type WatchPlan,
  type WatchSpan,
} from "@noticeos/contract/release-plan";
import { javascriptInstant, type WorkspaceStore } from "@noticeos/postgres";
import { type GoalComparison, type OpenCheckDates, storedWatchScope, watchVerdictFigures } from "../shared/watch-windows";
import { isTaskId } from "../shared/tasks";

// A window's offsets are an integer array; the offsets it has read are its rows
// in `watch_window_readings`.
interface WatchWindowStoreRow extends Record<string, unknown> {
  id: string;
  asset: string;
  metricIntegration: string;
  metric: string;
  scopeJson: string | null;
  refKind: string;
  ref: string;
  registeredAt: string;
  checkOffsets: number[];
  readOffsets: number[];
  thresholdsJson: string | null;
  finalDeltaPct: number | null;
  finalBaselineJson: string | null;
  finalPostJson: string | null;
  status: string;
  outcome: string | null;
  outcomeNote: string | null;
  closedAt: string | null;
  note: string | null;
  readbackTask: string | null;
}

/** A few recent answers contextualize open watches without becoming history. */
const CLOSED_WATCH_LIMIT = 4;
/** How many results before those are kept for choosing the next work. */
const EARLIER_WATCH_LIMIT = 50;

function addDaysUTC(iso: string, days: number): string | null {
  const time = Date.parse(`${iso.slice(0, 10)}T00:00:00.000Z`);
  if (!Number.isFinite(time)) return null;
  return new Date(time + days * 86_400_000).toISOString().slice(0, 10);
}

function signedThreshold(value: unknown): number | null {
  if (!value || typeof value !== "object" || !("direction" in value) || !("min_delta_pct" in value)) return null;
  const pct = value.min_delta_pct;
  // Match registration's accepted magnitudes, including on older records.
  if (typeof pct !== "number" || !Number.isFinite(pct) || pct < 0.01 || pct > 100_000) return null;
  return value.direction === "up" ? pct : value.direction === "down" ? -pct : null;
}

function finalComparison(row: WatchWindowStoreRow, plan: WatchPlan | null): GoalComparison | undefined {
  // Measured against something unchanged: the product's own rise is not the result.
  if (plan?.comparison) return;
  const { status, outcome, finalDeltaPct, thresholdsJson } = row;
  if (status !== "closed" || !outcome || outcome === "unmeasurable") return;
  if (finalDeltaPct === null || !Number.isFinite(finalDeltaPct) || !thresholdsJson) return;
  // The store constrains thresholds to a JSON object. Its predicates may be
  // absent or overlap, in which case a single signed goal would mislead.
  const { ship, kill }: { ship?: unknown; kill?: unknown } = JSON.parse(thresholdsJson);
  const goalPct = signedThreshold(ship);
  if (goalPct === null) return;
  if (kill !== undefined) {
    const stopPct = signedThreshold(kill);
    if (stopPct === null || Math.sign(goalPct) === Math.sign(stopPct)) return;
  }
  return { actualPct: finalDeltaPct, goalPct };
}

/** The effect a closed check's final reading supports. One without stored
 * evidence was measured before and after only, which proves nothing; one with
 * no final reading measured nothing and says nothing. */
function finalEffect(row: WatchWindowStoreRow, evidence: WatchEvidence | null): MeasuredEffect | undefined {
  if (row.status !== "closed" || !row.outcome || row.finalPostJson === null) return;
  return evidence?.effect ?? judgeEffect({
    plan: null, goal: null, compared: null, savedLate: false, overlapping: false,
    beforeAfterPct: row.outcome === "unmeasurable" ? null : row.finalDeltaPct,
  });
}

function measuredTotals(row: WatchWindowStoreRow, evidence: WatchEvidence | null): WatchMeasured | undefined {
  if (!evidence || row.finalBaselineJson === null || row.finalPostJson === null) return;
  const span = ({ start, end, days, span_days, total, per_day }: WatchSpan): WatchSpan => ({ start, end, days, span_days, total, per_day });
  const { comparison, overlapping, others } = evidence;
  return {
    baseline: span(JSON.parse(row.finalBaselineJson) as WatchSpan),
    post: span(JSON.parse(row.finalPostJson) as WatchSpan),
    comparison: comparison && { baseline: span(comparison.baseline), post: span(comparison.post) },
    overlapping: overlapping.length,
    others,
  };
}

/** `releases` holds the deploy of each open planned check that has one. */
function toWatchWindowItem(row: WatchWindowStoreRow, releases: ReadonlyMap<string, string>): WatchWindowItem {
  const plan = storedWatchPlan(row.thresholdsJson);
  const evidence = plan && storedWatchEvidence(row.finalPostJson);
  const releasedAt = plan && (evidence?.release.at ?? releases.get(row.id) ?? null);
  const waiting = plan !== null && releasedAt === null && row.status !== "closed";
  const start = plan && releasedAt ? planStartDay(row.registeredAt, releasedAt) : row.registeredAt;
  const effect = finalEffect(row, evidence);
  const measured = measuredTotals(row, evidence);
  const offsets = [...row.checkOffsets].sort((a, b) => a - b);
  const alreadyRead = new Set(row.readOffsets);
  const nextOffset = offsets.find((offset) => !alreadyRead.has(offset));
  const goalComparison = nextOffset === undefined ? finalComparison(row, plan) : undefined;
  return {
    id: row.id,
    metricIntegration: row.metricIntegration as WatchWindowItem["metricIntegration"],
    metric: row.metric,
    scope: storedWatchScope(row.scopeJson),
    refKind: row.refKind as WatchWindowItem["refKind"],
    ref: row.ref,
    registeredAt: row.registeredAt,
    nextCheckDate:
      nextOffset === undefined || waiting ? null : addDaysUTC(start, nextOffset),
    finalCheckDate: offsets.length === 0 || waiting ? null : addDaysUTC(start, offsets.at(-1)!),
    ...(plan && { plan, releasedAt }),
    ...(waiting && { waiting }),
    readings: alreadyRead.size,
    checks: offsets.length,
    status: row.status === "closed" ? "closed" : "open",
    outcome: (row.outcome as WatchOutcome | null) ?? null,
    ...(goalComparison && { goalComparison }),
    ...(effect && { effect }),
    ...(measured && { measured }),
    outcomeNote: watchVerdictFigures(row.outcomeNote, row.metricIntegration, row.metric),
    closedAt: row.closedAt,
    note: row.note,
    ...(isTaskId(row.readbackTask) ? { readbackTaskId: row.readbackTask } : {}),
  };
}

/** The deploys that name an open planned check, oldest first; `names` holds each
 * one's own name and its task. */
const PLANNED_RELEASES_SQL = `SELECT a.asset_id AS asset, a.annotation_number::int AS id, a.at, a.kind, a.ref, a.note
  FROM noticeos.annotations a
 WHERE a.kind = 'deploy' AND a.asset_id = ANY($1::text[])
   AND EXISTS (SELECT 1 FROM unnest($2::text[]) AS name
                WHERE strpos(coalesce(a.ref, ''), name) > 0 OR strpos(coalesce(a.note, ''), name) > 0)
 ORDER BY a.at, a.annotation_number`;

/** When each open planned check's change shipped, by check id. The daily job
 * finds the deploy by the same rule and counts the days from it. */
async function readReleases(store: WorkspaceStore, rows: readonly WatchWindowStoreRow[]): Promise<Map<string, string>> {
  const plans = rows.filter((row) => row.status !== "closed" && storedWatchPlan(row.thresholdsJson) !== null);
  if (plans.length === 0) return new Map();
  const names = [...new Set(plans.flatMap(({ ref, readbackTask }) => (readbackTask ? [ref, readbackTask] : [ref])))];
  const deploys = await store.read((tx) => tx.query<RecordedChange & { asset: string } & Record<string, unknown>>(
    PLANNED_RELEASES_SQL, [[...new Set(plans.map((row) => row.asset))], names]));
  return new Map(plans.flatMap((row) => {
    const release = plannedRelease({ ref: row.ref, task: row.readbackTask }, deploys.filter((deploy) => deploy.asset === row.asset));
    return release ? [[row.id, javascriptInstant(release.at)] as const] : [];
  }));
}

const WATCH_WINDOW_COLUMNS = `w.window_id AS id, w.asset_id AS asset, w.metric_integration AS "metricIntegration", w.metric,
       w.scope::text AS "scopeJson", w.ref_kind AS "refKind", w.ref, w.registered_at AS "registeredAt",
       w.check_offsets AS "checkOffsets", w.thresholds::text AS "thresholdsJson",
       ARRAY(SELECT r.offset_days FROM noticeos.watch_window_readings r
              WHERE r.workspace_id = w.workspace_id AND r.window_id = w.window_id
              ORDER BY r.offset_days) AS "readOffsets",
       CASE WHEN w.status = 'closed' THEN (
         SELECT max(r.delta_pct) FROM noticeos.watch_window_readings r
          WHERE r.workspace_id = w.workspace_id AND r.window_id = w.window_id AND r.final
         HAVING count(*) = 1 AND max(r.offset_days) = (SELECT max(d) FROM unnest(w.check_offsets) d)
       ) END AS "finalDeltaPct",
       final.baseline::text AS "finalBaselineJson", final.post::text AS "finalPostJson",
       w.status, w.outcome, w.outcome_note AS "outcomeNote", w.closed_at AS "closedAt", w.note,
       w.readback_bead AS "readbackTask"`;

/** A closed check's last reading, which holds the evidence for its result. */
const FINAL_READING = `LEFT JOIN LATERAL (SELECT r.baseline, r.post FROM noticeos.watch_window_readings r
        WHERE w.status = 'closed' AND r.workspace_id = w.workspace_id AND r.window_id = w.window_id AND r.final
        ORDER BY r.offset_days DESC LIMIT 1) final ON true`;

/** One asset's full read for its detail-page timeline, on its (site, ref)
 * index; each window's read offsets through the readings' key. */
export const WATCH_WINDOWS_SQL = `SELECT ${WATCH_WINDOW_COLUMNS}
  FROM noticeos.watch_windows w ${FINAL_READING}
 WHERE w.asset_id = $1 AND NOT ${replacedCheckSql("w")}
 ORDER BY w.status ASC, w.registered_at DESC, w.window_id COLLATE "C" ASC`;

/** Every site's open windows, through the open-window index, and each site's
 * newest closed one: what the Wall's cards count and name, in one statement. */
export const PORTFOLIO_WATCH_WINDOWS_SQL = `SELECT ${WATCH_WINDOW_COLUMNS}
  FROM noticeos.watch_windows w ${FINAL_READING}
 WHERE w.status = 'open'
    OR w.window_id IN (SELECT DISTINCT ON (c.asset_id) c.window_id
                         FROM noticeos.watch_windows c
                        WHERE c.status = 'closed' AND NOT ${replacedCheckSql("c")}
                        ORDER BY c.asset_id, c.closed_at DESC, c.window_id COLLATE "C" ASC)`;

/** One asset's full read for its detail-page timeline. `archived` marks its
 * open checks, which the daily job skips while the site is archived. */
export async function readWatchWindows(store: WorkspaceStore, asset: string, archived = false): Promise<WatchSlice> {
  const rows = (await store.read((tx) => tx.query<WatchWindowStoreRow>(WATCH_WINDOWS_SQL, [asset]))).map(
    (row) => ({
      ...row,
      registeredAt: javascriptInstant(row.registeredAt),
      closedAt: row.closedAt === null ? null : javascriptInstant(row.closedAt),
    }),
  );

  const releases = await readReleases(store, rows);
  const open = rows
    .filter((row) => row.status !== "closed")
    .map((row) => ({ ...toWatchWindowItem(row, releases), ...(archived && { archived }) }))
    .sort((a, b) => a.registeredAt.localeCompare(b.registeredAt));
  const closed = rows
    .filter((row) => row.status === "closed")
    .map((row) => toWatchWindowItem(row, releases))
    .sort((a, b) => (b.closedAt ?? "").localeCompare(a.closedAt ?? ""));
  const earlier = closed.splice(CLOSED_WATCH_LIMIT).slice(0, EARLIER_WATCH_LIMIT);
  return { open, closed, ...(earlier.length > 0 && { earlier }), history: [] };
}

/** Each site's watches for its Wall card; a site with none registered is
 * absent, which the card reads as null. */
export async function readPortfolioWatches(store: WorkspaceStore): Promise<Map<string, CardWatches>> {
  const rows = await store.read((tx) => tx.query<WatchWindowStoreRow>(PORTFOLIO_WATCH_WINDOWS_SQL));
  const releases = await readReleases(store, rows);
  const out = new Map<string, CardWatches>();
  for (const row of rows) {
    const item = toWatchWindowItem({
      ...row,
      registeredAt: javascriptInstant(row.registeredAt),
      closedAt: row.closedAt === null ? null : javascriptInstant(row.closedAt),
    }, releases);
    // A plan that has not shipped is not being watched: nothing is running.
    if (item.waiting) continue;
    const watches = out.get(row.asset) ?? { open: 0, latest: null };
    out.set(row.asset, watches);
    if (row.status !== "closed") {
      watches.open += 1;
      const { nextCheckDate, finalCheckDate } = item;
      (watches.openChecks ??= []).push({ nextCheckDate, finalCheckDate });
      continue;
    }
    if (watches.latest && (watches.latest.closedAt ?? "") >= (item.closedAt ?? "")) continue;
    watches.latest = {
      id: item.id,
      ref: item.ref,
      outcome: item.outcome,
      ...(item.goalComparison && { goalComparison: item.goalComparison }),
      ...(item.effect && { effect: item.effect }),
      nextCheckDate: item.nextCheckDate,
      closedAt: item.closedAt,
    };
  }
  // A check with no date sorts last; the order keeps an unchanged read unchanged.
  const key = (check: OpenCheckDates) => `${check.nextCheckDate ?? "~"} ${check.finalCheckDate ?? "~"}`;
  for (const { openChecks } of out.values()) openChecks?.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  return out;
}
