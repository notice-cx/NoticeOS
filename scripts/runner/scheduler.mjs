// runner/scheduler.mjs — when the local runner's lanes fire. It arms every
// scheduled job from the saved schedules (scripts/scheduled-job-runner.mjs),
// fires the ingest's crons at this runner's own door, holds a lane while the
// one bounded startup catch-up pays its missed obligation, and fires the first
// task-board snapshot as soon as the runtime is ready.
//
// It does not know what a lane does. scripts/os-up.mjs hands it a table of lane
// bodies by job id — `{ run, outcomeOf? }`, where the default outcome reads a
// null result as skipped — and the scheduler decides only when each runs.

import fs from 'node:fs/promises';
import path from 'node:path';
import { fireScheduledTrigger, scheduledTriggerUrl } from '../ingest-door.mjs';
import {
  CRON_CATCHUP_POLICIES,
  catchupOutcome,
  catchupStillArmed,
  createCatchupOwnership,
  retryDelayAfterFailure,
  retryOutcome,
  scheduledCatchupPolicies,
  scheduledDuringCatchupDecision,
  startupCatchupPlan as cronCatchupPlan,
  unfinishedFiring,
} from '../job-runs.mjs';
import { workerCrons } from '../os-runtime.mjs';
import { createScheduledJobRunner } from '../scheduled-job-runner.mjs';
import { SCHEDULED_JOBS, SCHEDULE_STATUS_FILE, jobRunName, manualScheduledJob } from '../scheduled-jobs.mjs';
import { publishWorkflowHeartbeat, WORKFLOW_SESSION_ID } from '../workflow-history.mjs';
import { stepResult } from '../workflow-trace.mjs';
import { CONFIG, HOME_ROOT, INGEST_WRANGLER } from './config.mjs';
import { cronFireDecision, runtimeDoorOwnership } from './door-ownership.mjs';
import { REGULAR_LANE_HELD, runJobLane } from './job-record.mjs';
import { isShuttingDown, shutdownSignal } from './lifecycle.mjs';
import { log } from './log.mjs';

const HOUR_MS = 60 * 60 * 1000;

/**
 * Recovery is explicit per lane (scripts/job-runs.mjs CRON_CATCHUP_POLICIES):
 * the ingest's crons, then this host's own lanes.
 */
export const STARTUP_CATCHUP_POLICIES = [
  ...CRON_CATCHUP_POLICIES,
  { job: 'panel-review', expression: CONFIG.panelFilerCron, kind: 'panel-review', maxAgeMs: 2 * HOUR_MS },
  { job: 'panel-refresh', expression: CONFIG.panelRefreshCron, kind: 'panel-refresh', maxAgeMs: 36 * HOUR_MS },
  { job: 'backup', expression: CONFIG.backupCron, kind: 'backup', maxAgeMs: 36 * HOUR_MS },
];

/** The host lanes the startup catch-up may pay, each named by its policy's
 * kind, which is also its job id in the lane table. Every other kind is a
 * cron fire. */
export const HOST_CATCHUP_LANES = STARTUP_CATCHUP_POLICIES
  .filter((policy) => policy.kind !== 'cron')
  .map((policy) => policy.kind);

/** The one bounded startup pass (scripts/job-runs.mjs startupCatchupPlan),
 * with this host's own lanes among the policies. */
export function startupCatchupPlan(configuredCrons, records, nowMs = Date.now(), policies = STARTUP_CATCHUP_POLICIES) {
  return cronCatchupPlan(configuredCrons, records, nowMs, policies);
}

// ─────────────────────────────────────────────────────────────────────────────
// JSONC → crons (scripts/os-runtime.mjs workerCrons). Anything unreadable
// degrades to [] with one ERROR line.
// ─────────────────────────────────────────────────────────────────────────────
export async function readCrons() {
  try {
    return workerCrons(await fs.readFile(INGEST_WRANGLER, 'utf8'));
  } catch (err) {
    log('ERROR', `could not read crons from ${INGEST_WRANGLER}: ${err.message}`);
    return [];
  }
}

// Which lanes the one startup catch-up pass currently owns
// (scripts/job-runs.mjs createCatchupOwnership).
const startupCatchupOwnership = createCatchupOwnership();
const cronJobs = [];
// Timers that are not crons: the first-snapshot armer, the status refresh and
// a failed firing's retry. Cleared on shutdown so a pending one cannot hold the
// process open; clearInterval clears a setTimeout handle too.
const oneShotTimers = new Set();

/** Hand the scheduler an interval to clear on shutdown. */
export function trackTimer(timer) {
  oneShotTimers.add(timer);
}

/** Stop every scheduled job and clear every tracked interval (the shutdown). */
export function stopScheduler() {
  for (const job of cronJobs) {
    try {
      job.stop();
    } catch {
      // ignore
    }
  }
  for (const timer of oneShotTimers) clearInterval(timer);
  oneShotTimers.clear();
}

// ─────────────────────────────────────────────────────────────────────────────
// Scheduler — fire each ingest cron (UTC) against the local scheduled endpoint.
// A non-200 or fetch failure is an ERROR line but never crashes the runner.
// Firing is skipped while the runtime is down/restarting or while the door
// belongs to another runner (runner/door-ownership.mjs). Startup recovery
// separately pays at most the latest missed obligation per allowlisted lane;
// see startupCatchupPlan.
//
// The URL is unchanged from when the ingest was its own `wrangler dev`: the
// tower's loopback ingest door answers `/cdn-cgi/handler/scheduled` at the same
// address and hands it to the ingest Worker's cron dispatch over the private
// Service Binding (apps/tower/vite/runner-door.ts, apps/tower/shared/runner-lane.ts).
// ─────────────────────────────────────────────────────────────────────────────
const MANAGED_DOOR_URL = `http://127.0.0.1:${CONFIG.ingestPort}`;
export function scheduledUrl(expr) {
  return scheduledTriggerUrl(MANAGED_DOOR_URL, expr);
}

/** `runtime` is the child whose workerd hosts the ingest — the tower. One
 * process now serves both Workers, so its readiness is the ingest's — but
 * readiness alone is not permission to fire (see runner/door-ownership.mjs). */
async function fireScheduled(expr, runtime, trigger, dueAt) {
  if (isShuttingDown()) return { outcome: 'skipped', detail: 'shutting down' };

  // Only ask who owns the door once the child is up: a subprocess per tick is
  // cheap, a subprocess per tick against a dead child is waste.
  const ownership =
    runtime.running && runtime.ready ? await runtimeDoorOwnership(runtime) : null;
  const decision = cronFireDecision(
    { running: runtime.running, ready: runtime.ready, ownership },
    expr,
  );
  if (decision.level) log(decision.level, decision.text);
  if (!decision.fire) return { outcome: decision.outcome, detail: decision.detail };

  const fired = await fireScheduledTrigger(MANAGED_DOOR_URL, expr, { emit: log, shutdownSignal, dueAt, ...(trigger ? { trigger } : {}) });
  void rebuildReports(scheduledJobRunner, expr, fired)?.catch((error) => log('ERROR', `report rebuild failed: ${error?.message ?? error}`));
  return fired;
}

let scheduledJobRunner = null;

const SEARCH_COLLECTION = SCHEDULED_JOBS.find((job) => job.id === 'dataforseo');

/**
 * A weekly search collection can end hours after that day's reports were
 * built, so its end builds them once more. A build due within the hour already
 * shows what was collected. Returns the build, or null when none is owed.
 */
export function rebuildReports(scheduler, expr, fired, nowMs = Date.now()) {
  if (expr !== SEARCH_COLLECTION.cron || !['ran', 'failed'].includes(fired.outcome)) return null;
  const next = scheduler?.snapshot().jobs.find((job) => job.id === 'panel-refresh')?.nextRun;
  if (!next || Date.parse(next) - nowMs <= HOUR_MS) return null;
  return scheduler.runOnce('panel-refresh', { wait: true });
}

/**
 * Arm the scheduler for `runtime`. `lanes` is the table of host lane bodies by
 * job id; `onPublished(status)` runs after each published schedule status (the
 * coordinator records whether the scheduler is armed). Returns the scheduled
 * job runner, whose `snapshot()` says what is armed.
 */
export async function startScheduler(runtime, records, { lanes, onPublished }) {
  const crons = await readCrons();
  const configured = new Set(crons);
  const jobs = SCHEDULED_JOBS.filter((job) => job.local || job.manualOnly || configured.has(job.cron));
  scheduledJobRunner = createScheduledJobRunner({
    jobs,
    run: async (job, manual = false, onStart) => {
      if (job.local) return runLocalLane(job.id, lanes[job.id], manual, { onStart });
      return runWorkerLane(job, runtime, manual, { retry: (dueAt) => scheduledJobRunner?.current(job.id)?.enabled
        ? runJobLane(jobRunName(job), () => fireScheduled(job.cron, runtime, undefined, dueAt), retryOutcome((fired) => fired))
        : null, onStart });
    },
    onReady: () => {
      fireFirstTaskPoll(runtime, lanes);
      // An initially unavailable store must delay recovery, not discard it.
      // Do not await recovery: refreshes must still observe pauses while it runs.
      void runStartupCatchups(runtime, records, crons, lanes).catch((error) => {
        log('ERROR', `startup catch-up failed: ${error?.message ?? error}`);
      });
    },
    publish: async (status) => {
      status.manualJobs = jobs.filter((job) => manualScheduledJob(job.id)).map((job) => job.id);
      await publishWorkflowHeartbeat();
      const destination = path.join(HOME_ROOT, SCHEDULE_STATUS_FILE);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.writeFile(`${destination}.tmp`, JSON.stringify({ ...status, sessionId: WORKFLOW_SESSION_ID }));
      await fs.rename(`${destination}.tmp`, destination);
      await onPublished(status);
    },
  });
  cronJobs.push(scheduledJobRunner);
  // Read the authoritative store only once the runtime can answer. A failure
  // arms no defaults that could undo an operator's saved pause.
  await waitForRuntime(runtime);
  await scheduledJobRunner.refresh();
  const refresh = setInterval(() => {
    void scheduledJobRunner.refresh().catch(() => log('ERROR', 'could not publish scheduler status'));
  }, 15_000);
  oneShotTimers.add(refresh);
  log('INFO', `scheduler: ${jobs.length} known jobs; saved schedules refreshed every 15 seconds (UTC)`);
  return scheduledJobRunner;
}

/**
 * The one retry a failed firing of `job` earns (scripts/job-runs.mjs
 * retryDelayAfterFailure), as does one that a reload of the app cut off or kept
 * from starting: `retry` runs once after the lane's delay, unless the runner is
 * shutting down by then. A failed retry waits for the next regular tick.
 * Returns the timer, or null when no retry is due.
 */
export function retryFailedFiring(job, result, { retry, schedule = setTimeout, policies } = {}) {
  const delayMs = retryDelayAfterFailure(job, policies);
  // The next start pays a firing this runner's own shutdown cut off.
  const cutOff = unfinishedFiring(result) && !/shutting down$/u.test(result.detail);
  if (result?.outcome !== 'failed' && !cutOff || delayMs === null) return null;
  log('WARN', `${job} ${cutOff ? 'was cut off' : 'failed'}; firing it once more in ${Math.round(delayMs / 60_000)} minute(s)`);
  const timer = schedule(() => {
    oneShotTimers.delete(timer);
    if (!isShuttingDown()) void Promise.resolve(retry()).catch((error) => log('ERROR', `${job} retry failed: ${error?.message ?? error}`));
  }, delayMs);
  oneShotTimers.add(timer);
  return timer;
}

export async function runWorkerLane(job, runtime, manual = false, {
  fire = fireScheduled, record = runRegularLane, retry = () => null, scheduleRetry = retryFailedFiring, onStart,
} = {}) {
  const name = jobRunName(job);
  let recorded;
  const startedAt = new Date().toISOString();
  const result = await record(name, () => fire(job.cron, runtime, manual ? 'manual' : undefined), (fired) => fired,
    manual ? { trigger: { kind: 'manual' }, onStart, onRecord: value => { recorded = value; } } : {});
  if (!manual) { scheduleRetry(name, result, { retry: () => retry(startedAt) }); return result; }
  const state = recorded?.workflowState ?? recorded?.outcome ?? result?.outcome ?? 'failed';
  return { ...(result && typeof result === 'object' ? result : {}), outcome: state === 'failed' || state === 'skipped' ? state : 'ran' };
}

export async function runLocalLane(id, lane, manual = false, deps = {}) {
  let record;
  const result = await runRegularLane(id, lane.run, lane.outcomeOf, {
    ...deps,
    ...(manual ? { trigger: { kind: 'manual' } } : {}),
    onRecord: (value) => { record = value; deps.onRecord?.(value); },
  });
  if (!manual) return result;
  const state = record?.outcome === 'failed' ? 'failed' : record?.workflowState ?? stepResult(result).state;
  return { outcome: state === 'failed' || state === 'skipped' ? state : record?.outcome ?? 'failed' };
}

/**
 * Rebuild one asset's panels after an import. It follows a refresh already
 * running, which may have read the archive before the import, and it is not
 * held for the startup catch-up, which runs its own full refresh in turn.
 * Answers `finished`, `failed`, or `skipped` while the job is paused.
 */
export async function runImportedPanelRebuild(scheduler, lane, asset, begun, { record = runJobLane } = {}) {
  // A just-saved pause must take effect first, as for a named request.
  await scheduler.refresh();
  const { status, result } = await scheduler.runOnce('panel-refresh', { manual: true, wait: true, partial: true, execute: () => {
    begun();
    return record('panel-refresh', (capture) => lane.run(capture, asset), lane.outcomeOf, { trigger: { kind: 'manual' } });
  } });
  if (status === 'paused') return 'skipped';
  return result?.code === 0 ? 'finished' : 'failed';
}

function runRegularLane(job, fn, outcomeOf = (result) => (result === null ? 'skipped' : 'ran'), deps = {}) {
  const decision = scheduledDuringCatchupDecision(startupCatchupOwnership.holds(job), job);
  return runJobLane(
    job,
    (capture) => {
      if (!decision.run) {
        log('WARN', decision.text);
        return REGULAR_LANE_HELD;
      }
      return fn(capture);
    },
    (result) =>
      result === REGULAR_LANE_HELD
        ? { outcome: decision.outcome, detail: decision.detail }
        : outcomeOf(result),
    deps,
  );
}

export async function waitForRuntime(runtime, timeoutMs = CONFIG.readyGraceMs + 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!isShuttingDown() && Date.now() < deadline) {
    if (runtime.running && runtime.ready) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return runtime.running && runtime.ready;
}

/**
 * Run at most one latest missed obligation per allowlisted lane, sequentially.
 *
 * Sequential means the catch-up FIRINGS do not overlap each other; it does not
 * mean the machine stops. Only the lanes in the plan hold their regular tick,
 * and each is released as soon as its own catch-up firing is done.
 */
async function runStartupCatchups(runtime, records, configuredCrons, lanes, nowMs = Date.now()) {
  try {
    const policies = scheduledCatchupPolicies(STARTUP_CATCHUP_POLICIES,
      (id) => scheduledJobRunner?.current(id));
    const plan = startupCatchupPlan(configuredCrons, records, nowMs, policies);
    const unknown = plan.excluded.filter((item) => item.reason.startsWith('unknown cron'));
    if (unknown.length > 0) {
      log(
        'WARN',
        `startup catch-up excluded ${unknown.length} unknown cron(s): ${unknown.map((item) => item.expression).join(', ')}`,
      );
    }
    if (plan.due.length === 0) {
      log('INFO', 'startup catch-up: no bounded missed obligations');
      return;
    }
    // Claim the planned lanes before the wait, so an owed lane cannot tick
    // ahead of its own recovery while the runtime is still coming up.
    startupCatchupOwnership.own(plan.due.map((item) => item.job));
    if (!(await waitForRuntime(runtime))) {
      log('WARN', `startup catch-up: ${plan.due.length} obligation(s) due, but runtime did not become ready`);
      return;
    }

    log(
      'INFO',
      `startup catch-up: ${plan.due.length} latest obligation(s), sequential and at most once per lane, cheapest cadence first ` +
        `(${plan.due.map((item) => item.job).join(', ')}) — only those lane(s) hold their regular tick; every other lane ticks normally`,
    );
    for (const item of plan.due) {
      if (isShuttingDown()) break;
      // Whatever happens to this firing — a throw, a skip, a normal return —
      // the lane goes straight back to its own schedule.
      try {
        const job = SCHEDULED_JOBS.find((candidate) => jobRunName(candidate) === item.job);
        const current = job && scheduledJobRunner?.current(job.id);
        // A save during catch-up must also retire the obligation already queued.
        if (!catchupStillArmed(item, current)) continue;
        log('INFO', `startup catch-up: ${item.job} missed ${item.scheduledAt}`);
        const defaultOutcome = (result) => (result === null ? 'skipped' : 'ran');
        await scheduledJobRunner.runOnce(job.id, { wait: true, execute: async () => {
          if (!catchupStillArmed(item, scheduledJobRunner.current(job.id))) return;
          if (item.kind === 'cron') {
            return runJobLane(
              item.job,
              () => fireScheduled(item.expression, runtime, undefined, item.scheduledAt),
              catchupOutcome((result) => result, item.scheduledAt),
            );
          }
          if (HOST_CATCHUP_LANES.includes(item.kind)) {
            const lane = lanes[item.kind];
            return runJobLane(
              item.job,
              () => lane.run(),
              catchupOutcome(lane.outcomeOf ?? defaultOutcome, item.scheduledAt),
            );
          }
        } });
      } finally {
        startupCatchupOwnership.release(item.job);
      }
    }
  } finally {
    startupCatchupOwnership.clear();
    log('INFO', 'startup catch-up complete — regular schedules own subsequent ticks');
  }
}

/** Fire the first snapshot the moment ingest can accept one, instead of leaving
 * the board a minute stale after every restart. If ingest has not come up by
 * the time the regular tick would have covered it anyway, this gives up
 * silently — it is an optimization, not a second scheduler. */
function fireFirstTaskPoll(runtime, lanes) {
  const deadline = Date.now() + CONFIG.readyGraceMs * 2;
  const timer = setInterval(() => {
    if (isShuttingDown() || Date.now() > deadline) {
      clearInterval(timer);
      oneShotTimers.delete(timer);
      return;
    }
    if (!runtime.running || !runtime.ready) return;
    if (!scheduledJobRunner?.current('beads-snapshot')?.enabled) return;
    clearInterval(timer);
    oneShotTimers.delete(timer);
    // Through the same lane wrapper as the scheduled poll: this IS the task
    // snapshot lane firing, and a record that skipped the first one after every
    // restart would understate how often it runs.
    void scheduledJobRunner.runOnce('beads-snapshot');
  }, 500);
  oneShotTimers.add(timer);
}
