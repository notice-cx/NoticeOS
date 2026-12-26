// The outcome check a task's deploy opens. A deploy recorded on the timeline
// that names a task filed from a page or a query already says what it expects
// to move, so the check is registered from the task: that page's or query's
// Search Console clicks, with the baseline, check days and threshold the
// registration form proposes. A task that names no such series, or whose first
// deploy is too old, opens nothing; the asset's Results tab offers the form.

import type {
  AnnotationRow,
  CreateAnnotationInput,
  CreateAnnotationResult,
  DeployCheckAnswer,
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
import { annotationsMentioning, writeAnnotation } from './annotations.js';
import { WATCH_NOTE_MAX, replaceLaterCheck, writeWatchWindow } from './routes/watch-windows.js';
import { isRecord } from './shared.js';
import { findTaskCheck, holdTaskChecks, isUnreadDeployCheck } from './watch-window-store.js';
import { readWatchQueryHistory } from './watch-windows.js';

/** The number a page or a query is judged on. */
const CLICKS: WatchSeries = WATCH_SERIES.find((series) => series.integration === 'gsc' && series.metric === 'clicks')!;

/** How old a task's first deploy may be for its check to open by itself. The
 * reads count from registration, so past this none of the days the check was
 * meant to compare is read. An older deploy stays on the Results tab's list,
 * where a person decides. */
const REACH_MS = WATCH_VERDICT_DAYS[0] * 86_400_000;

/**
 * Record a timeline event and, when it is a task's deploy, open that task's
 * outcome check. The event is stored first: a check that cannot be registered is
 * logged, said in `check`, and never costs the event. A replayed event tries
 * again, so a registration that failed is repaired by sending the deploy once
 * more.
 *
 * `mayRegister` is false for a caller allowed to write the timeline but not to
 * register measurements. `byProduct` is a product reporting its own release: it
 * adds an event and opens a check, and never closes or replaces a check that is
 * already there.
 */
export async function recordAnnotation(
  env: IngestEnv,
  input: CreateAnnotationInput,
  nowMs: number = Date.now(),
  actor: MutationActor | null = null,
  { mayRegister = true, byProduct = false }: { mayRegister?: boolean; byProduct?: boolean } = {},
): Promise<CreateAnnotationResult> {
  const result = await writeAnnotation(env, input, nowMs, actor, { onceWhileNewest: byProduct });
  if (!result.ok || !mayRegister || result.annotation.kind !== 'deploy') return result;
  const { id, asset } = result.annotation;
  try {
    const { check, refused } = await registerDeployCheck(env, result.annotation, nowMs, actor, !byProduct);
    if (refused.length > 0) {
      console.warn(JSON.stringify({ event: 'deploy_check_refused', asset, annotation: id, fields: refused }));
    }
    return { ...result, check };
  } catch (error) {
    console.error(JSON.stringify({ event: 'deploy_check_failed', asset, annotation: id,
      error: error instanceof Error ? error.name : 'unknown' }));
    return { ...result, check: 'failed' };
  }
}

/** The check a task's first deploy calls for. */
interface ExpectedCheck {
  task: string;
  first: AnnotationRow;
  baseline: { start: string; end: string };
  /** Null when the first deploy is too old for a check to open by itself. */
  scope: WatchScopeInput | null;
}

/**
 * Register the check a deploy's task expects. `refused` holds the fields the
 * registration rules turned down.
 *
 * The check is about the task's first deploy on the asset, whichever deploy was
 * just recorded: a baseline has to end before the change began, and an earlier
 * deploy may have opened nothing because no snapshot held the task yet.
 *
 * Deploys may also be recorded out of order, as an import newest first does. A
 * check that a later deploy opened is then replaced, or only closed when the
 * first deploy is too old to open one, as long as nothing has read it. So every
 * order ends with the same check. A deploy naming several tasks opens none, but
 * it can be the earlier start of a check each of them has. Without `mayReplace`
 * a check that is there stays as it is.
 */
async function registerDeployCheck(
  env: IngestEnv,
  deploy: AnnotationRow,
  nowMs: number,
  actor: MutationActor | null,
  mayReplace: boolean,
): Promise<{ check: DeployCheckAnswer; refused: string[] }> {
  const refused: string[] = [];
  if (deployReferences(deploy).tasks.length === 0) return { check: 'no_task', refused };
  // The writes below ask again while holding the task; this read only spares a
  // replayed deploy the query's archive.
  const { shipped, standing, expected } = await env.STORE.read((tx) => expectedChecks(tx, deploy, nowMs, mayReplace));
  let check = standing;
  for (const { task, first, baseline, scope } of expected) {
    if (scope === null) {
      await env.STORE.write(async (tx) => {
        await holdTaskChecks(tx, deploy.asset, task);
        const held = await findTaskCheck(tx, deploy.asset, task);
        if (held) await replaceLaterCheck(tx, held, baseline.end, nowMs);
      });
      if (task === shipped) check = 'too_old';
      continue;
    }
    const result = await writeWatchWindow(
      env,
      {
        asset: deploy.asset,
        ref_kind: 'annotation',
        ref: String(first.id),
        metric_integration: CLICKS.integration,
        metric: CLICKS.metric,
        baseline_start: baseline.start,
        baseline_end: baseline.end,
        check_offsets: watchCheckOffsets(WATCH_VERDICT_DAYS[0]),
        thresholds: watchThresholdPair(CLICKS, await proposedDeltaPct(env, deploy.asset, scope, baseline, nowMs)),
        scope,
        note: checkNote(first.note, task, deployReferences(first).commit),
        readback_bead: task,
      },
      nowMs,
      actor,
      { fromDeploy: true, mayReplace },
    );
    if (!result.ok) refused.push(...(result.error === 'validation' ? result.issues.map((issue) => issue.path) : ['asset']));
    if (task === shipped) check = !result.ok ? 'failed' : result.created ? 'opened' : 'exists';
  }
  return { check, refused };
}

/** What the tasks this deploy names call for now: a check for the one it
 * ships, and a correction for any whose check started from a later deploy.
 * `standing` is the answer about the shipped task when nothing is expected. */
async function expectedChecks(
  tx: Transaction,
  deploy: AnnotationRow,
  nowMs: number,
  mayReplace: boolean,
): Promise<{ shipped: string | null; standing: DeployCheckAnswer; expected: ExpectedCheck[] }> {
  const projects = await taskProjects(tx, deploy.asset);
  const prefix = projects.map((project) => project.prefix).find((value) => typeof value === 'string') ?? null;
  const { task: shipped, tasks } = deployReferences(deploy, prefix);
  const expected: ExpectedCheck[] = [];
  let standing: DeployCheckAnswer = shipped === null ? 'several_tasks' : 'no_finding';
  for (const task of tasks) {
    const held = await findTaskCheck(tx, deploy.asset, task);
    if (held && task === shipped) standing = 'exists';
    if (held ? !mayReplace || !isUnreadDeployCheck(held) : task !== shipped) continue;
    // A replacement keeps the page or query of the check it replaces: the task
    // may have been filed about another one since, or left the snapshot.
    const scope = held ? (JSON.parse(held.scope_json!) as WatchScopeInput) : expectedScope(projects, task);
    if (!scope) continue;
    const first = (await annotationsMentioning(tx, deploy.asset, task))
      .find((change) => deployReferences(change, prefix).tasks.includes(task)) ?? deploy;
    const baseline = watchBaselineFor(first.at.slice(0, 10));
    if (held && held.baseline_end <= baseline.end) continue;
    const tooOld = Date.parse(first.at) < nowMs - REACH_MS;
    if (tooOld && !held) {
      standing = 'too_old';
      continue;
    }
    expected.push({ task, first, baseline, scope: tooOld ? null : scope });
  }
  return { shipped, standing, expected };
}

/** The asset's own task projects as the newest task snapshot read them. A
 * deploy naming another asset's task finds nothing in these. */
async function taskProjects(
  tx: Transaction,
  asset: string,
): Promise<(Record<string, unknown> & { handoffs: unknown[] })[]> {
  const [newest] = await tx.query<{ projects: string | null }>(
    `SELECT (payload -> 'projects')::text AS projects
       FROM noticeos.task_snapshots
      ORDER BY captured_at DESC, snapshot_id DESC
      LIMIT 1`,
  );
  const projects: unknown = JSON.parse(newest?.projects ?? 'null');
  if (!Array.isArray(projects)) return [];
  return projects.filter((project) =>
    isRecord(project) && project.asset === asset && project.ok !== false && Array.isArray(project.handoffs));
}

/**
 * The page or query a task was filed about, from the snapshot's record of the
 * findings on the asset that became tasks. A task filed from any other finding
 * names a rule, not a series, so it stays unknown, as does one the snapshot
 * does not hold.
 */
function expectedScope(projects: readonly { handoffs: unknown[] }[], task: string): WatchScopeInput | null {
  for (const project of projects) {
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

/** The deploy in its own words: the note's first line, the one the Results tab
 * offers the form with. A commit that was the deploy's `ref` is added, because
 * the check keeps the event's number and the task's id but not that. */
function checkNote(note: string | null, task: string, commit: string | null): string {
  const words = note?.trim().split('\n')[0]!.trimEnd() || `Deploy for ${task}`;
  if (commit === null || words.includes(commit)) return words;
  const suffix = ` · Commit ${commit}`;
  return `${words.slice(0, WATCH_NOTE_MAX - suffix.length)}${suffix}`;
}
