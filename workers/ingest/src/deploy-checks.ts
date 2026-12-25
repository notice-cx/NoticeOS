// The outcome check a task's deploy opens. A deploy recorded on the timeline
// that names a task filed from a page or a query already says what it expects
// to move, so the check is registered from the task: that page's or query's
// Search Console clicks, with the baseline, check days and threshold the
// registration form proposes. A task that names no such series opens nothing;
// the asset's Results tab offers the form instead.

import type {
  AnnotationRow,
  CreateAnnotationInput,
  CreateAnnotationResult,
  WatchScopeInput,
  WatchSeries,
} from '@noticeos/contract';
import { WATCH_SERIES, watchQueryHistoryRange } from '@noticeos/contract/watch-series';
import { deployReferences } from '@noticeos/contract/deploy-references';
import {
  WATCH_DEFAULT_DELTA_PCT,
  WATCH_VERDICT_DAYS,
  watchBaselineFor,
  watchCalibration,
  watchCheckOffsets,
  watchDaySpan,
  watchThresholdPair,
} from '@noticeos/contract/watch-proposal';
import type { Transaction } from '@noticeos/postgres';
import type { MutationActor } from '@noticeos/postgres/mutation-audit';
import { writeAnnotation } from './annotations.js';
import { WATCH_NOTE_MAX, writeWatchWindow } from './routes/watch-windows.js';
import { isRecord } from './shared.js';
import { findTaskCheck } from './watch-window-store.js';
import { readWatchQueryHistory } from './watch-windows.js';

/** The number a page or a query is judged on. */
const CLICKS: WatchSeries = WATCH_SERIES.find((series) => series.integration === 'gsc' && series.metric === 'clicks')!;

/**
 * Record a timeline event and, when it is a task's deploy, open that task's
 * outcome check. The event is stored first and its result is the answer: a
 * check that cannot be registered is logged and never costs the event. A
 * replayed event tries again, so a registration that failed is repaired by
 * sending the deploy once more.
 *
 * `mayRegister` is false for a caller allowed to write the timeline but not to
 * register measurements.
 */
export async function recordAnnotation(
  env: IngestEnv,
  input: CreateAnnotationInput,
  nowMs: number = Date.now(),
  actor: MutationActor | null = null,
  { mayRegister = true }: { mayRegister?: boolean } = {},
): Promise<CreateAnnotationResult> {
  const result = await writeAnnotation(env, input, nowMs, actor);
  if (!result.ok || !mayRegister) return result;
  const { id, asset } = result.annotation;
  try {
    const refused = await registerDeployCheck(env, result.annotation, nowMs, actor);
    if (refused) console.warn(JSON.stringify({ event: 'deploy_check_refused', asset, annotation: id, fields: refused }));
  } catch (error) {
    console.error(JSON.stringify({ event: 'deploy_check_failed', asset, annotation: id,
      error: error instanceof Error ? error.name : 'unknown' }));
  }
  return result;
}

/** Register the check a deploy's task expects; the refused fields when the
 * registration rules turn it down, otherwise null. */
async function registerDeployCheck(
  env: IngestEnv,
  deploy: AnnotationRow,
  nowMs: number,
  actor: MutationActor | null,
): Promise<string[] | null> {
  const { task, commit } = deployReferences(deploy);
  if (task === null) return null;
  // The registration below asks again while holding the task; this read only
  // spares a replayed deploy the query's archive.
  const scope = await env.STORE.read(async (tx) =>
    (await findTaskCheck(tx, deploy.asset, task)) ? null : expectedScope(tx, deploy.asset, task),
  );
  if (scope === null) return null;

  const baseline = watchBaselineFor(deploy.at.slice(0, 10));
  const result = await writeWatchWindow(
    env,
    {
      asset: deploy.asset,
      ref_kind: 'annotation',
      ref: String(deploy.id),
      metric_integration: CLICKS.integration,
      metric: CLICKS.metric,
      baseline_start: baseline.start,
      baseline_end: baseline.end,
      check_offsets: watchCheckOffsets(WATCH_VERDICT_DAYS[0]),
      thresholds: watchThresholdPair(CLICKS, await proposedDeltaPct(env, deploy.asset, scope, baseline, nowMs)),
      scope,
      note: checkNote(deploy.note, task, commit),
      readback_bead: task,
    },
    nowMs,
    actor,
    { oncePerTask: true },
  );
  if (result.ok) return null;
  return result.error === 'validation' ? result.issues.map((issue) => issue.path) : ['asset'];
}

/**
 * The page or query a task was filed about, from the newest task snapshot's
 * record of the findings on this asset that became tasks. The asset is part of
 * the match: a deploy naming another asset's task finds nothing here. A task
 * filed from any other finding names a rule, not a series, so it stays
 * unknown, as does one the snapshot does not hold.
 */
async function expectedScope(tx: Transaction, asset: string, task: string): Promise<WatchScopeInput | null> {
  const [newest] = await tx.query<{ projects: string | null }>(
    `SELECT (payload -> 'projects')::text AS projects
       FROM noticeos.task_snapshots
      ORDER BY captured_at DESC, snapshot_id DESC
      LIMIT 1`,
  );
  const projects: unknown = JSON.parse(newest?.projects ?? 'null');
  if (!Array.isArray(projects)) return null;
  for (const project of projects) {
    if (!isRecord(project) || project.asset !== asset || project.ok === false || !Array.isArray(project.handoffs)) continue;
    for (const handoff of project.handoffs) {
      if (!isRecord(handoff) || handoff.beadId !== task || typeof handoff.key !== 'string') continue;
      if (handoff.kind === 'query') return { query: handoff.key };
      // Only an address or a route can match a page row.
      if (handoff.kind === 'page' && /^(?:https?:\/\/|\/)/i.test(handoff.key)) return { page: handoff.key };
    }
  }
  return null;
}

/** The smallest move the form would propose: a query's own history when it can
 * be read and supports one, otherwise the form's starting point. The form reads
 * no history for a page. */
async function proposedDeltaPct(
  env: IngestEnv,
  asset: string,
  scope: WatchScopeInput,
  baseline: { start: string; end: string },
  nowMs: number,
): Promise<number> {
  if (!('query' in scope)) return WATCH_DEFAULT_DELTA_PCT;
  const history = await readWatchQueryHistory(env, {
    asset,
    metric: CLICKS.metric,
    query: scope.query,
    ...watchQueryHistoryRange(nowMs),
  }).catch(() => null);
  return watchCalibration(history, watchDaySpan(baseline.start, baseline.end))?.suggestedPct ?? WATCH_DEFAULT_DELTA_PCT;
}

/** The deploy in its own words. A commit that was the deploy's `ref` is added,
 * because the check keeps the event's number and the task's id but not that. */
function checkNote(note: string | null, task: string, commit: string | null): string {
  const words = note?.trim() || `Deploy for ${task}`;
  if (commit === null || words.includes(commit)) return words;
  const suffix = ` · Commit ${commit}`;
  return `${words.slice(0, WATCH_NOTE_MAX - suffix.length)}${suffix}`;
}
