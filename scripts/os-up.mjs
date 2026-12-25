#!/usr/bin/env node
// The local runner and supervisor.
//
// It refuses to start when another runner holds the ingest port, never
// applies migrations, starts nothing without its
// Postgres (the Tower and the notification listener share its checked
// address), and spawns and supervises one child: the tower (vite), whose workerd
// runtime hosts both Workers and holds the one ingest door. It arms the
// schedules only after proving its own child holds that door, fires the
// ingest crons and the host lanes (task service check, task snapshot, review
// and readback filers, panel refresh, nightly backup), keeps the job-run
// record, and shuts down cleanly on SIGINT/SIGTERM.
//
// Modes: (default) supervise with loopback Tower · --host (network Tower) ·
// --tick "<expr>" or --run-job <id> (os:run-job) · --backup (os:backup).

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { syncDevVarsIfPresent } from './dev-secrets.mjs';
import { LOCAL_CONNECTION_VARIABLE } from './database-address.mjs';
import { runBackup as backupHost, backupRunOutcome } from './host-backup.mjs';
import { requestContainerBackup } from './container-backup-channel.mjs';
import { takeNtasksExport } from './ntasks-backup.mjs';
import { doorErrorCode, localDoorFetch, fireScheduledTrigger } from './ingest-door.mjs';
import { invokedDirectly } from './invoked-directly.mjs';
import { runtimeChildEnv, samePath } from './os-runtime.mjs';
import { SCHEDULED_JOBS, jobRunName, manualLocalJob } from './scheduled-jobs.mjs';
import { requestLocalJob, startLocalJobControl } from './local-job-control.mjs';
import { ERASED_FILES_EVERY_MS } from './erased-files.mjs';
import { createPanelRebuilds } from './panel-rebuilds.mjs';
import { startNotificationEvents } from '../packages/postgres/src/notification-events.mjs';
import { runtimeDoorOwnership } from './runner/door-ownership.mjs';
// One responsibility per module under scripts/runner/; the port map and every
// knob live in scripts/runner/config.mjs.
import {
  BACKUPS_DIR,
  CONFIG,
  HOME_ROOT,
  LOGS_DIR,
  REPO_ROOT,
  RUNNER_STATE_FILE,
  SECRET_FILES,
} from './runner/config.mjs';
import { runnerDatabase } from './runner/database.mjs';
import { towerDependenciesReady, towerLaunch } from './runner/tower-launch.mjs';
import { gitBin, probeTcp } from './runner/host-tools.mjs';
import { armJobRunShipping, finishJobRuns, jobRunsUrl, reportJobRuns, runJobLane } from './runner/job-record.mjs';
import {
  EXIT_ALREADY_RUNNING,
  EXIT_NO_DATABASE,
  EXIT_RUNTIME_COPY,
  beginShutdown,
  ingestDoorEnv,
  isShuttingDown,
  runnerArmDecision,
  runtimeCopyRefusal,
  shutdownSignal,
} from './runner/lifecycle.mjs';
import { closeLog, log, openLog, ts, writeLine } from './runner/log.mjs';
import { runLocalLaneWithDiagnostics } from './runner/diagnostics.mjs';
import { runErasedFiles } from './runner/erased-files.mjs';
import { runPanelRefresh } from './runner/panel-refresh.mjs';
import { runPanelReviewFiler } from './runner/panel-review.mjs';
import { runImportedPanelRebuild, scheduledUrl, startScheduler, stopScheduler, trackTimer, waitForRuntime } from './runner/scheduler.mjs';
import { reportConfigStore, reportLegacyEnvCredentials } from './runner/startup-report.mjs';
import { runTaskPoll, runnerTaskService } from './runner/task-snapshot.mjs';
import { BACKUP_TASKS_UNKNOWN, backupTaskHub, taskServiceCheck } from './runner/task-service-poll.mjs';
import { runWatchReadbackFiler } from './runner/watch-readbacks.mjs';

async function ensureDirs() {
  await fs.mkdir(LOGS_DIR, { recursive: true });
  await fs.mkdir(BACKUPS_DIR, { recursive: true });
}

const runnerState = {
  schemaVersion: 1,
  pid: process.pid,
  startedAt: null,
  updatedAt: null,
  status: 'starting',
  towerReady: false,
  towerPid: null,
  schedulerArmed: false,
  homeRoot: HOME_ROOT,
  commit: null,
};

/** The commit this runner's code is checked out at, or null when git cannot say. */
function codeCommit() {
  const result = spawnSync(gitBin(), ['-C', REPO_ROOT, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
    timeout: 5_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  const commit = String(result.stdout ?? '').trim();
  return result.status === 0 && /^[0-9a-f]{40,64}$/u.test(commit) ? commit : null;
}

async function writeRunnerState(patch = {}) {
  Object.assign(runnerState, patch, { updatedAt: ts() });
  try {
    await fs.writeFile(RUNNER_STATE_FILE, `${JSON.stringify(runnerState)}\n`, { mode: 0o600 });
  } catch {
    // The status file is diagnostic state; it must never take down the runner.
  }
}

// Child supervision. Each child is spawned detached so it leads its own
// process group and can be group-killed cleanly.

function makeChild({ tag, command, cwd, args, readyMatcher, env = {} }) {
  return {
    tag,
    command,
    cwd,
    args,
    readyMatcher,
    // Extra environment on top of ours; the tower's runtime learns the ingest
    // door's address this way.
    env,
    proc: null,
    running: false,
    ready: false,
    restarts: 0,
    startedAt: 0,
    readyTimer: null,
    gaveUp: false,
  };
}

/**
 * The only child. Its vite dev server runs one workerd hosting both Workers
 * (apps/tower/vite.config.ts) and binds the loopback ingest door every lane
 * fires at. Its arguments name ports and a host, never a secret; its
 * environment carries the door address, where the store and the home checkout
 * are (scripts/os-runtime.mjs), and the database's address, which travels
 * nowhere else.
 */
export function towerChild({ config = CONFIG, exposeTowerToLan, database }) {
  const launch = towerLaunch(REPO_ROOT);
  const args = [
    launch.entry,
    '--port',
    String(config.towerPort),
    '--strictPort', // honor the pinned port or fail loudly (don't drift to 5174)
  ];
  args.push('--host', exposeTowerToLan ? config.towerLanHost : '127.0.0.1');
  return makeChild({
    tag: 'tower',
    command: launch.command,
    cwd: launch.cwd,
    args,
    env: { ...ingestDoorEnv(config), ...runtimeChildEnv(HOME_ROOT), ...database },
    // vite prints "VITE vX ready in …" and "➜  Local: http://localhost:5173/".
    readyMatcher: /ready in|Local:\s+http|VITE v/i,
  });
}

function pipeStream(stream, child) {
  stream.setEncoding('utf8');
  let buf = '';
  stream.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      writeLine(`[${child.tag}]`, line);
      if (!child.ready && child.readyMatcher.test(line)) {
        child.ready = true;
        log('INFO', `${child.tag} ready`);
        if (child.tag === 'tower') {
          void writeRunnerState({
            towerReady: true,
            status: runnerState.schedulerArmed ? 'healthy' : 'starting',
          });
        }
      }
    }
  });
}

/** Start `child` supervised: its output into the redacted log, its heartbeat
 * fields, restarts with backoff. */
export async function startChild(child) {
  if (!await towerDependenciesReady({ root: REPO_ROOT })) {
    child.gaveUp = true;
    log('ERROR', 'REFUSING to start Tower: prepared dependencies are unavailable or stale; run pnpm install --frozen-lockfile explicitly');
    return false;
  }
  if (isShuttingDown()) return false;
  child.ready = false;
  child.startedAt = Date.now();
  const proc = spawn(child.command, child.args, {
    cwd: child.cwd,
    env: { ...process.env, ...child.env },
    detached: true, // own process group → clean group kill on shutdown
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.proc = proc;
  child.running = true;
  if (child.tag === 'tower') {
    void writeRunnerState({ towerPid: proc.pid ?? null, towerReady: false, status: 'starting' });
  }

  // Fallback readiness: if the banner never matches, assume ready after a grace
  // period so cron fires aren't skipped forever on a banner-format change.
  child.readyTimer = setTimeout(() => {
    if (child.running && !child.ready) {
      child.ready = true;
      log('INFO', `${child.tag} assumed ready after ${CONFIG.readyGraceMs}ms (no banner match)`);
      if (child.tag === 'tower') {
        void writeRunnerState({
          towerReady: true,
          status: runnerState.schedulerArmed ? 'healthy' : 'starting',
        });
      }
    }
  }, CONFIG.readyGraceMs);

  pipeStream(proc.stdout, child);
  pipeStream(proc.stderr, child);

  proc.on('error', (err) => {
    log('ERROR', `${child.tag} spawn error: ${err.message}`);
  });

  // 'exit', not 'close' (scripts/run-command.mjs): the supervisor watches the
  // child's life, not an answer, and a process it started can hold the pipe
  // after it died.
  proc.on('exit', (code, signal) => {
    child.running = false;
    child.ready = false;
    if (child.tag === 'tower') {
      void writeRunnerState({ towerReady: false, status: 'unhealthy' });
    }
    if (child.readyTimer) clearTimeout(child.readyTimer);
    if (isShuttingDown() || child.gaveUp) return;

    const uptime = Date.now() - child.startedAt;
    if (uptime < CONFIG.rapidWindowMs) {
      child.restarts += 1;
    } else {
      child.restarts = 0; // a healthy run clears the strike count
    }

    if (child.restarts > CONFIG.maxRapidRestarts) {
      child.gaveUp = true;
      log(
        'ERROR',
        `${child.tag} died ${CONFIG.maxRapidRestarts}+ times in a row within ${CONFIG.rapidWindowMs}ms each — GIVING UP. ` +
          `Fix the cause and run pnpm os:restart.`,
      );
      return;
    }

    const backoff = Math.min(500 * 2 ** Math.max(0, child.restarts - 1), 8000);
    log(
      'WARN',
      `${child.tag} exited (code=${code} signal=${signal}); restart #${child.restarts} in ${backoff}ms`,
    );
    setTimeout(() => {
      if (!isShuttingDown() && !child.gaveUp) void startChild(child);
    }, backoff);
  });

  log('INFO', `${child.tag} started (pid ${proc.pid})`);
  return true;
}

export function killChild(child, signal) {
  if (!child.proc || !child.running) return;
  try {
    // Negative pid → the whole process group (child + its grandchildren).
    process.kill(-child.proc.pid, signal);
  } catch {
    try {
      child.proc.kill(signal);
    } catch {
      // Already gone.
    }
  }
}

function waitForExit(children, timeoutMs) {
  return new Promise((resolve) => {
    const start = Date.now();
    const iv = setInterval(() => {
      if (children.every((c) => !c.running) || Date.now() - start > timeoutMs) {
        clearInterval(iv);
        resolve();
      }
    }, 100);
  });
}

// Backup: the module owns copy completeness; the runner schedules and records.
// Tests supply the task service and the two ways a backup is taken.
export async function runBackup({ service = runnerTaskService(), container = requestContainerBackup, host = backupHost,
  exportTasks = takeNtasksExport, env = process.env, emit = log } = {}) {
  // The offsite folder is read by the backup itself (scripts/host-backup.mjs),
  // so an edit applies at the next run.
  const connection = await backupTaskHub(service);
  // Unknown must require an export so the worker can keep independent copies
  // but cannot mark this run complete or rotate a previous backup.
  const taskHub = connection === 'unknown' ? 'ntasks' : connection;
  const exported = connection === 'unknown' ? { error: BACKUP_TASKS_UNKNOWN, cause: 'tasks_unavailable' }
    : taskHub ? await exportTasks(service, path.join(HOME_ROOT, '.local', 'task-export')) : null;
  if (exported?.error) emit('ERROR', `backup: no Ntasks export — ${exported.error}`);
  const tasks = exported ? { tasksExport: exported.file, tasksExportError: exported.error } : {};
  try {
    let result = env.NOTICEOS_BACKUP_CLIENT_PROFILE !== undefined
      ? await container(env.NOTICEOS_BACKUP_CLIENT_PROFILE, taskHub ? { tasks: taskHub, tasksExport: tasks.tasksExport } : {})
      : await host({
      repoRoot: HOME_ROOT,
      retentionDays: CONFIG.backupRetentionDays,
      ...(taskHub ? { taskHub, ...tasks } : {}),
    });
    // The worker sees only that no export came; the reason is the runner's.
    if (exported?.error && typeof result?.detail === 'string') result = { ...result, detail: `${result.detail} Ntasks export: ${exported.error}` };
    emit(result.ok ? 'INFO' : 'ERROR', `backup: ${result.detail}`);
    // Workflow recording captures the return value. Keep report text, source
    // paths and diagnostics out while preserving the existing run evidence.
    const { ok, stage, cause, backup, outcomes, provider } = result;
    const reason = stage === 'taskHub' && exported?.cause ? exported.cause : cause;
    return { ok, ...(stage ? { stage, cause: reason } : {}), ...(provider ? { provider } : {}),
      ...(backup ? { backup } : {}), ...(outcomes ? { outcomes } : {}) };
  } finally {
    if (exported?.dir) await fs.rm(exported.dir, { recursive: true, force: true });
  }
}

// The host lanes: what each local scheduled job runs, for the scheduler
// (scripts/runner/scheduler.mjs), which decides only when. `outcomeOf` turns
// a lane's result into its job-run outcome; without one, null is a skip.
export function hostLanes(runtime) {
  const traced = (id, run, adapters) => ({ run: (capture, ...input) => runLocalLaneWithDiagnostics(capture, id, observed => run(observed, ...input), adapters) });
  return {
    'beads-hub': { run: () => taskServiceCheck(runnerTaskService()), outcomeOf: (check) => check },
    'beads-snapshot': traced('beads-snapshot', observed => runTaskPoll(runtime, { taskService: runnerTaskService(), emit: observed.emit }), { resultMetadata: result => result?.response ?? result?.error ?? {} }),
    'panel-review': traced('panel-review', observed => runPanelReviewFiler(runtime, { taskService: runnerTaskService(), emit: observed.emit })),
    'watch-readbacks': traced('watch-readbacks', observed => runWatchReadbackFiler({ taskService: runnerTaskService(), emit: observed.emit })),
    'panel-refresh': traced('panel-refresh', (observed, asset) => runPanelRefresh(runtime, { run: observed.runCommand, emit: observed.emit, asset })),
    backup: { run: () => runBackup(), outcomeOf: backupRunOutcome },
  };
}

/**
 * What `pnpm os:run-job` says when the dispatch refused the expression: the
 * refusal by name, then the expressions it does run. Null for any other
 * failure.
 */
export function tickRefusal(expr, code) {
  if (code !== 'unknown_cron') return null;
  const known = SCHEDULED_JOBS.filter((job) => !job.local).map((job) => `"${job.cron}" (${job.label})`);
  return `tick: refused "${expr}" — unknown_cron: no scheduled job runs on it; nothing ran. Scheduled: ${known.join(', ')}`;
}

// os:run-job: fire one scheduled endpoint immediately and exit. Assumes the
// runner is already up.
async function tickOnce(expr) {
  const url = scheduledUrl(expr);
  log('INFO', `tick: firing "${expr}" → ${url}`);
  try {
    const res = await localDoorFetch(url, { method: 'GET' });
    const text = await res.text();
    const body = text.slice(0, 200);
    if (res.ok) {
      log('INFO', `tick: HTTP ${res.status}${body ? ' · ' + body : ''}`);
      process.exit(0);
    }
    const refusal = tickRefusal(expr, doorErrorCode(text));
    log('ERROR', refusal ?? `tick: HTTP ${res.status} — is the runner up? ${body}`);
    process.exit(1);
  } catch (err) {
    log(
      'ERROR',
      `tick: fetch failed (${err.message}) — is the runner up on port ${CONFIG.ingestPort}?`,
    );
    process.exit(1);
  }
}

/** This short-lived command submits to the supervisor; it runs no lane itself. */
export async function runLocalJobOnce(id, { request = requestLocalJob, root = HOME_ROOT,
  out = process.stdout, err = process.stderr } = {}) {
  if (!manualLocalJob(id)) {
    err.write('Local job refused: choose an allowed local job ID.\n');
    return 2;
  }
  const result = await request(id, { root });
  const ok = result.status === 200;
  (ok ? out : err).write(`Local job ${id}: ${result.body.outcome ?? result.body.error ?? 'runner_unavailable'}\n`);
  return ok && result.body.outcome === 'ran' ? 0 : 1;
}

// The full supervisor.
async function supervise({ exposeTowerToLan }) {
  runnerState.commit = codeCommit();
  log(
    'INFO',
    samePath(REPO_ROOT, HOME_ROOT)
      ? `starting NoticeOS local runner (repo: ${REPO_ROOT} · commit ${runnerState.commit?.slice(0, 8) ?? 'unknown'})`
      : `starting NoticeOS local runner from its code folder (code: ${REPO_ROOT} · commit ${
          runnerState.commit?.slice(0, 8) ?? 'unknown'
        } · state: ${HOME_ROOT})`,
  );
  log(
    'INFO',
    `port map — ingest door: ${CONFIG.ingestHost}:${CONFIG.ingestPort} (loopback only) · tower: ${
      exposeTowerToLan ? CONFIG.towerLanHost : '127.0.0.1'
    }:${CONFIG.towerPort} (${exposeTowerToLan ? 'network/explicit opt-in' : 'loopback/default'}) · one runtime serves both`,
  );
  if (exposeTowerToLan) log('WARN', TOWER_NETWORK_NOTICE);

  // Single instance, decided before any of the work below: a runner about to
  // refuse must not spawn children that would lose the bind race.
  const ingestPortAnswers = await probeTcp(CONFIG.ingestHost, CONFIG.ingestPort);
  const instance = runnerArmDecision({ ingestPortAnswers }, CONFIG);
  log(instance.level, instance.text);
  if (!instance.arm) process.exit(EXIT_ALREADY_RUNNING);

  // A runner running from a code folder starts nothing until that folder is
  // linked to home's state and home's store exists.
  const copyRefusal = await runtimeCopyRefusal({ codeRoot: REPO_ROOT, homeRoot: HOME_ROOT, liveSourceRoot: process.env.NOTICEOS_LIVE_SOURCE_ROOT });
  if (copyRefusal) {
    log('ERROR', copyRefusal);
    process.exit(EXIT_RUNTIME_COPY);
  }

  // The store's address, before anything starts: DATABASE_URL from home's
  // secrets file, checked as the application login, then handed to the Tower
  // and the notification listener. Checking applies nothing.
  const database = await runnerDatabase();
  if (!database.ok) {
    log('ERROR', `REFUSING to start: ${database.line}`);
    await closeLog();
    process.exit(EXIT_NO_DATABASE);
  }
  log('INFO', 'database: DATABASE_URL answers as the application login with every migration this code has');

  await writeRunnerState({
    pid: process.pid,
    startedAt: ts(),
    status: 'starting',
    towerReady: false,
    towerPid: null,
    schedulerArmed: false,
  });

  const secretSync = await syncDevVarsIfPresent(SECRET_FILES);
  if (secretSync) {
    log(
      'INFO',
      `local secrets: compiled ${secretSync.keys.length} binding(s) from workers/ingest/.dev.secrets.json`,
    );
  }

  log(
    'INFO',
    'Postgres migrations are operator-only — startup applies none; use pnpm os:migrate',
  );

  const tower = towerChild({ exposeTowerToLan, database: database.env });

  const children = [tower];
  let notificationEvents = null;
  let jobControl = null;

  // Graceful shutdown: stop crons, group-kill children, escalate to SIGKILL.
  const shutdown = async (sig, exitCode = 0) => {
    if (isShuttingDown()) return;
    beginShutdown();
    log('INFO', `received ${sig} — shutting down`);
    stopScheduler();
    await jobControl?.close();
    await notificationEvents?.close();
    await finishJobRuns();
    for (const c of children) killChild(c, 'SIGTERM');
    await waitForExit(children, 5000);
    for (const c of children) if (c.running) killChild(c, 'SIGKILL');
    await waitForExit(children, 2000);
    await writeRunnerState({
      status: 'stopped',
      towerReady: false,
      towerPid: null,
      schedulerArmed: false,
    });
    log('INFO', 'shutdown complete');
    process.exit(exitCode);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  for (const c of children) {
    if (!await startChild(c)) {
      await closeLog();
      process.exit(1);
    }
  }
  // Read before the lanes arm, so a restart answers "has the nightly backup
  // been running?" without a scroll.
  const recorded = await reportJobRuns();
  // Armed with what disk already holds, so firings from before this process
  // reach `job_runs` on the first tick that finds the door open.
  const queued = armJobRunShipping(tower, recorded);
  log('INFO', `  job-run shipping → ${jobRunsUrl(CONFIG)} (${queued} record(s) queued to catch up)`);
  const lanes = hostLanes(tower);
  const scheduler = await startScheduler(tower, recorded, {
    lanes,
    onPublished: (status) =>
      writeRunnerState({
        schedulerArmed: status.jobs.length > 0,
        status: tower.ready && status.jobs.length > 0 ? 'healthy' : 'starting',
      }),
  });

  try {
    jobControl = await startLocalJobControl({ root: HOME_ROOT, scheduler,
      ready: () => tower.running && tower.ready, stopped: isShuttingDown,
      rebuilds: createPanelRebuilds({
        rebuild: (asset, begun) => runImportedPanelRebuild(scheduler, lanes['panel-refresh'], asset, begun),
      }) });
  } catch (error) {
    log('ERROR', `local job control unavailable: ${error.message}`);
    await shutdown('local job control startup failure', 1);
    return;
  }

  const notificationJob = SCHEDULED_JOBS.find(job => job.id === 'notifications');
  try {
    notificationEvents = await startNotificationEvents({
      connectionString: database.env[LOCAL_CONNECTION_VARIABLE],
      drain: async (trigger, signal) => {
        if (isShuttingDown() || !tower.running || !tower.ready || (await runtimeDoorOwnership(tower)).owns !== true) return false;
        const result = await runJobLane(jobRunName(notificationJob), () => fireScheduledTrigger(
          `http://${CONFIG.ingestHost}:${CONFIG.ingestPort}`, notificationJob.cron,
          { trigger, signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]), shutdownSignal, emit: log }), value => value.outcome, { trigger: { kind: trigger } });
        return result?.steps?.some(step => step.id === 'notify' && step.state === 'succeeded') ?? false;
      },
      unavailable: () => log('WARN', 'notification event delivery unavailable; durable queue retained for recovery'),
    });
  } catch {
    log('WARN', 'notification event listener could not start; hourly recovery remains active');
  }

  await writeRunnerState({
    status: tower.ready && scheduler.snapshot().jobs.length > 0 ? 'healthy' : 'starting',
    towerReady: tower.ready,
    schedulerArmed: scheduler.snapshot().jobs.length > 0,
  });
  const heartbeat = setInterval(() => void writeRunnerState(), 30_000);
  trackTimer(heartbeat);
  // What an erase left on disk and in the archive. The first run picks up what
  // a stop interrupted.
  trackTimer(setInterval(() => void runErasedFiles(tower), ERASED_FILES_EVERY_MS));
  void waitForRuntime(tower).then(() => runErasedFiles(tower)).catch(() => {});
  // Where this install's credentials, config and tasks are read from, said
  // once, after the runtime is up, because the answer comes from the OS itself.
  void waitForRuntime(tower)
    .then(() => reportLegacyEnvCredentials(tower))
    .catch(() => {});
  void waitForRuntime(tower)
    .then(() => reportConfigStore(tower))
    .catch(() => {});
  void waitForRuntime(tower)
    .then(async () => log('INFO', `task service: ${(await taskServiceCheck(runnerTaskService())).detail}`))
    .catch(() => {});

  log('INFO', 'runner up — children supervised, scheduler armed. Ctrl-C to stop.');
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--run-job')) {
    if (argv.length !== 2 || argv[0] !== '--run-job') {
      process.stderr.write('Use --run-job <job-id> for one allowed local job.\n');
      process.exitCode = 2;
      return;
    }
    process.exitCode = await runLocalJobOnce(argv[1]);
    return;
  }
  await ensureDirs();
  await openLog();

  if (argv.includes('--tick')) {
    // A `--` separator (`node scripts/os-up.mjs --tick -- "0 * * * *"`) may
    // reach argv, so take the first arg after --tick that isn't the separator.
    const expr = argv
      .slice(argv.indexOf('--tick') + 1)
      .find((a) => a !== '--');
    if (!expr) {
      log('ERROR', 'os:run-job needs a cron expression, e.g.  pnpm os:run-job -- "0 * * * *"');
      process.exit(2);
    }
    await tickOnce(expr);
    return;
  }

  if (argv.includes('--backup')) {
    // Recorded like the scheduled one, or the record would claim a gap that
    // never existed.
    const result = await runJobLane('backup', () => runBackup(), backupRunOutcome);
    process.exit(result?.ok === true ? 0 : 1);
  }

  let exposeTowerToLan;
  try {
    exposeTowerToLan = resolveTowerExposure(argv, process.env.OS_UP_HOST);
  } catch (error) {
    log('ERROR', error.message);
    process.exit(2);
  }
  await supervise({ exposeTowerToLan });
}

export const TOWER_NETWORK_NOTICE = 'Tower network access is enabled. Standalone has no login: anyone who can reach this port can read and change its data. Use an authenticated access tunnel or a trusted private network.';

/** Loopback is the default. Explicit CLI flags outrank OS_UP_HOST;
 * external access requires an affirmative, valid setting. */
export function resolveTowerExposure(argv, hostEnvValue) {
  if (argv.includes('--host') && argv.includes('--local')) {
    throw new Error('the runner accepts either --host or --local, not both');
  }
  if (argv.includes('--host')) return true;
  if (argv.includes('--local')) return false;
  const hostEnv = hostEnvValue?.trim().toLowerCase();
  if (hostEnv === undefined || hostEnv === '' || hostEnv === '0' || hostEnv === 'false') return false;
  if (hostEnv === '1' || hostEnv === 'true') return true;
  throw new Error('OS_UP_HOST must be true/1 or false/0; use --host for network access or --local for loopback');
}

if (invokedDirectly(process.argv[1], import.meta.url)) {
  main().catch((err) => {
    log('ERROR', `fatal: ${err?.stack || err?.message || err}`);
    process.exit(1);
  });
}
