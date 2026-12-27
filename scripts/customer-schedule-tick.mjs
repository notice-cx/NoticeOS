import { createHash, randomUUID } from 'node:crypto';
import { Cron } from 'croner';
import { openWorkspaceStore } from '../packages/postgres/src/store.mjs';
import { openWorkspaceServiceGrant, readScheduleServices } from '../packages/postgres/src/service-grant.mjs';
import { CUSTOMER_COLLECTION_HEALTH_URL, CUSTOMER_GOOGLE_ARCHIVE_PLAN_URL, customerJobStep, customerJobSubject, customerSchedules } from './customer-collection.mjs';
import { isCustomerDataForSeoJob, PAID_PART_LIMIT_MS } from './customer-collection-policy.mjs';
import { backupRunOutcome } from '../packages/contract/src/backup-evidence.mjs';
import { GA4_VISITOR_REPORTS, isGa4VisitorReport, pastDaysRefusal } from '../packages/contract/src/signal-families.mjs';
import { hostedJobDefinitionHash } from './hosted-job-definition.mjs';
import { createHostedJobRunner } from './hosted-job-runner.mjs';
import { createWorkspaceAdmission } from './workspace-admission.mjs';
import { scheduleFor, scheduleTimezone, schedulesRefusal, manualScheduledJob } from './scheduled-jobs.mjs';
import { analysisId } from './analysis-workflow-request.mjs';
import { MODEL_GENERATION_TIMEOUT_MS } from './portfolio-brief-failure.mjs';
import { backupLogFields, jobCounts, writeCustomerLog } from './customer-log.mjs';
import { createPanelRebuilds } from './panel-rebuilds.mjs';
import { customerErasedFiles } from './customer-erased-files.mjs';

// This module imports nothing that only Node provides beyond node:crypto, so a
// Node timer and a Worker scheduled handler can call the same tick.
const MINUTE = 60_000, HOUR = 60 * MINUTE;
const privateUrl = 'https://scheduler.internal/collect';
const POSTHOG_LIMIT_MS = 4 * MINUTE;
const PERMISSION_WARN_DAYS = 30;
const GOOGLE_ARCHIVE_LIMIT_MS = 10 * MINUTE;
const BING_ARCHIVE_LIMIT_MS = 3 * MINUTE;
// The nightly Bing read lists the sites, then reads each in turn, each read
// allowed 20 seconds: ten minutes covers the list and 28 sites at that limit.
const BING_PULL_LIMIT_MS = 10 * MINUTE;
// AdSense reads the sites in turn, two requests of at most 12 seconds each.
const ADSENSE_LIMIT_MS = 4 * MINUTE;
// Page speed holds itself to 120 calls a minute and asks at most 14 for one
// site: ten minutes covers 85 sites. A run cut off keeps the sites it saved.
const PAGE_SPEED_LIMIT_MS = 10 * MINUTE;
const ANALYSIS_ATTEMPT_LIMIT = 3;
// Between two looks at searches in DataForSEO's queue, which takes five minutes on average.
const PROVIDER_QUEUE_WAIT_MS = 5 * MINUTE;
// The model's own limit, and time to check the connection and save the answer.
const BRIEFING_LIMIT_MS = MODEL_GENERATION_TIMEOUT_MS + 2 * MINUTE;
// Ingest refuses briefing evidence more than five minutes from its own clock.
const BRIEFING_EVIDENCE_AGE_MS = 4 * MINUTE;

/** Jobs one scheduler runs at once: in total, in one workspace, and against one
 * provider across all workspaces. Each scheduler counts only its own jobs. */
export const CUSTOMER_SCHEDULE_LIMITS = Object.freeze({ total: 4, perWorkspace: 1, perProvider: 2 });

// The jobs whose latest missed occurrence is still owed after a restart or a store outage.
const CATCH_UP_JOBS = ['backup', 'counters', 'signal-dumps', 'dataforseo'];

export const ANALYSIS_JOB_PREFIX = 'analysis-workflow-';
export function scheduledAnalysisId(job) {
  const id = job.startsWith(ANALYSIS_JOB_PREFIX) ? job.slice(ANALYSIS_JOB_PREFIX.length) : null;
  return analysisId(id) ? id : null;
}
export const isCustomerTaskFiler = job => job === 'panel-review' || job === 'watch-readbacks';
/** The jobs a workspace's own people may run when they ask. An analysis has its
 * own route, and one backup covers every workspace on the server. */
const runsOnRequest = job => job !== 'backup' && scheduledAnalysisId(job) === null;
// A report build due this soon already shows what a search collection has just brought in.
const REPORT_BUILD_NEAR_MS = HOUR;
// How long a person's request waits to learn that its run has begun.
const START_WAIT_MS = 10_000;
// How long a request for past days waits behind other work before it is dropped.
// `noticeos collect` waits 14 minutes for its answer, and the run may take ten.
const PAST_DAYS_WAIT_MS = 3 * MINUTE;

/** Why a run a person asked for never started, in the words the job's history
 * shows. `item` is the job as it is planned now, or undefined. */
const droppedReason = (item, call, late) => late ? 'This run waited for more than a day, so it did not start.'
  : item && !item.schedule.enabled ? 'This job was paused before the run could start.'
  : call.asset !== null ? 'This job stopped collecting this site before the run could start.'
  : 'A connection or setting this job needs was removed before the run could start.';

/** The journal's name for one run of one target: the minute it was due, or the
 * moment a person asked for it. */
const occurrenceOf = ({ asset, archive, scheduledAt, manual }) => (manual ? 'manual/' : '') + scheduledAt + '/'
  + (asset === null ? 'workspace' : createHash('sha256').update(customerJobSubject(asset, archive)).digest('hex'));

/** The step that failed, in fixed words and the job's own ID. The error itself
 * is left out: its message can hold an address or a key. */
export const scheduleWarning = ({ step, job }) => step === 'plan'
  ? "Customer schedule: a workspace's jobs could not be read, so none of them started. The next try is within 15 minutes."
  : `Customer schedule: job ${job} did not finish. Workflow history shows the run if it had started.`;

const RUN_VERSION = 'customer-v1';
// Since this version one paid run is one part of a collection, and a later part may go on from it.
const PAID_RUN_VERSION = 'customer-v2';

/** The paid collections of one job due since `from`, newest first, each named
 * by its latest part. `finished` means that nothing is left to do for it. */
async function paidCollections(store, job, from) {
  const rows = await store.read(tx => tx.query(`SELECT occurrence,state,service_id::text AS service,lease_expires_at<=clock_timestamp() AS expired,
      definition_hash=$3 AS whole,
      (jsonb_path_query_first(steps,'$.*.output.metrics[*] ? (@.key == "unfinished").value'))::int AS unfinished
    FROM noticeos.hosted_job_occurrences WHERE lane=$1 AND replace(occurrence,'manual/','') COLLATE "C" >= $2`,
  [job, from, hostedJobDefinitionHash(RUN_VERSION, [{ key: customerJobStep(job), kind: 'effect', action: 'workflows.run', terminalReportedFailure: true }])]));
  const found = Map.groupBy(rows.map(row => {
    const manual = row.occurrence.startsWith('manual/');
    const [scheduledAt, subject, piece = '1'] = row.occurrence.slice(manual ? 'manual/'.length : 0).split('/');
    return { ...row, name: `${manual ? 'manual/' : ''}${scheduledAt}/${subject}`, scheduledAt, manual, part: Number(piece) };
  }), run => run.name);
  return Array.from(found.values(), runs => {
    runs.sort((a, b) => b.part - a.part);
    // A part that met a paused schedule did nothing, so the part before it tells how the collection stands.
    const told = runs.find(run => run.state !== 'succeeded' || run.unfinished !== null);
    // A run from before collections had parts is never continued: buying the rest of it days later
    // would make the next weekly collection skip those sites as fresh.
    return { ...runs[0], finished: !told || told.whole || told.unfinished === 0 };
  }).sort((a, b) => a.scheduledAt < b.scheduledAt ? 1 : -1);
}

/** When the first run this grant scheduled was due, or Infinity before any.
 * A report is left out: it is built at once for a time that passed before the
 * workspace had its grant. */
async function firstRunDue(store, serviceId) {
  const [{ first }] = await store.read(tx => tx.query(`SELECT min(occurrence COLLATE "C") AS first FROM noticeos.hosted_job_occurrences
    WHERE service_id=$1::uuid AND lane<>'panel-refresh' AND occurrence ~ '^[0-9]{4}-'`, [serviceId]));
  return first === null ? Infinity : Date.parse(first.split('/')[0]);
}

/** The journal's name for the part of a paid collection to run now, or null
 * when nothing is left of it. A part the journal has not closed is named again:
 * the journal runs it once at most, and closes one whose runner is gone. */
async function nextPaidPart(store, job, name, scheduledAt, serviceId) {
  const last = (await paidCollections(store, job, scheduledAt)).find(item => item.name === name);
  if (!last) return name;
  if (last.finished) return null;
  const open = last.state === 'running' && !last.expired
    || last.service === serviceId && ['running', 'retryable', 'blocked'].includes(last.state);
  return open ? last.occurrence : `${name}/${last.part + 1}`;
}

/** The outside service a job calls, or null for a job that calls none or only
 * the workspace's own sites. */
export function customerJobProvider({ job, asset, archive }) {
  if (archive) return archive.provider === 'bing-webmaster' ? 'bing-webmaster' : 'google';
  if (job === 'counters') return 'google';
  // GA4's realtime quota is its own, so a daily archive never holds it back.
  if (job === 'ga4-realtime') return 'google-realtime';
  if (job === 'pull') return asset === null ? 'bing-webmaster' : null;
  if (['mediavine', 'stripe', 'posthog', 'clarity', 'mercury', 'adsense', 'tempo-mpp', 'crux'].includes(job)) return job;
  if (isCustomerDataForSeoJob(job)) return 'dataforseo';
  if (job === 'notifications') return 'discord';
  if (job === 'portfolio-brief') return 'local-model';
  return isCustomerTaskFiler(job) ? 'ntasks' : null;
}

export async function readCustomerGoogleArchiveScope(worker, { workspaceId, serviceId }) {
  const response = await worker.fetch(new Request(CUSTOMER_GOOGLE_ARCHIVE_PLAN_URL, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workspaceId, serviceId }),
    signal: AbortSignal.timeout(10_000),
  }));
  if (!response.ok) throw new Error('Google archive targets unavailable.');
  const targets = await response.json();
  if (!Array.isArray(targets) || !targets.every(target => target && typeof target.asset === 'string'
    && (target.provider === 'ga4' || target.provider === 'gsc'))) throw new Error('Google archive targets unavailable.');
  return targets;
}

/** How each source's collection stands, for the record a report keeps of its
 * inputs. Null when it cannot be read: the report is still published. */
export async function readCustomerCollectionHealth(worker, { workspaceId, serviceId }) {
  try {
    const response = await worker.fetch(new Request(CUSTOMER_COLLECTION_HEALTH_URL, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workspaceId, serviceId }),
      signal: AbortSignal.timeout(60_000),
    }));
    const health = response.ok ? await response.json() : null;
    return health?.available === true && Array.isArray(health.items) ? health.items : null;
  } catch { return null; }
}

function next(schedule, after) {
  return new Cron(schedule.cron, { timezone: scheduleTimezone(schedule), paused: true })
    .nextRun(new Date(after))?.getTime() ?? Infinity;
}

function latest(schedule, at) {
  return new Cron(schedule.cron, { timezone: scheduleTimezone(schedule), paused: true })
    .previousRuns(1, new Date(at + 1000))[0]?.getTime();
}

/** One clock for the deployment. Every tick reads the workspace list, and the
 * hourly discovery reads active bindings in pairs. Between discovery windows
 * only that list and due work touch the store.
 *
 * `workspaces` are always scheduled. `list` returns the bindings to schedule
 * beside them as of now: one that appears is planned on that tick, and one
 * that leaves loses its waiting work while a job already running finishes.
 *
 * A restart owes a workspace the latest run it missed since `resumeSince`,
 * when this app began to collect. `read` may name a later start as
 * `startedAt`: a workspace, or its new grant, is owed nothing from before it.
 *
 * `run` resolves to 'busy' when another runner holds the occurrence, to
 * 'unfinished' when a paid collection has more to collect, to 'waiting' when
 * its provider works on all that is left, to 'collected' when nothing was left
 * of one, and rejects with
 * `retry: true` when no final outcome was recorded for it. A call that carries
 * `dropped` must only be recorded, with that reason: nothing may start for it. */
export function customerScheduleClock({ workspaces = [], list, read, run, now = Date.now, resumeSince, backupResumeSince,
  limits = CUSTOMER_SCHEDULE_LIMITS, provider = () => null,
  warn = failure => console.warn(scheduleWarning(failure)) }) {
  const added = (binding, resumes, load = { running: 0, calls: new Set() }) => ({ binding, declared: false, resumes, jobs: [], planned: false,
    queued: new Map(), load, discovery: -Infinity, retryDelay: MINUTE, initial: true, analysisPending: false });
  const entries = workspaces.map(binding => ({ ...added(binding, true), declared: true }));
  const running = new Set();
  const busy = new Map();
  // The running-job count of a listed workspace that left, which it keeps if it returns before those jobs end.
  const departed = new Map();
  const selects = (item, call) => item.schedule.enabled && item.job === call.job && (call.archive
    ? item.archives?.some(target => customerJobSubject(target.asset, target.archive) === customerJobSubject(call.asset, call.archive))
    : item.assets.includes(call.asset));
  let pending, stopped = false, turn = 0, listed = false, lostAt;
  const inPairs = async (items, apply) => {
    for (let index = 0; index < items.length && !stopped; index += 2) {
      await Promise.all(items.slice(index, index + 2).map(async item => {
        try { await apply(item); } catch { warn({ step: 'plan' }); }
      }));
    }
  };
  async function refresh(at) {
    let current;
    try { current = new Map((await list()).map(binding => [binding.workspaceId, binding])); }
    catch {
      // The workspaces already known keep their schedule until the list reads again.
      if (lostAt === undefined) console.warn('Customer workspaces could not be listed. Known workspaces keep their schedule.');
      lostAt ??= at;
      return;
    }
    if (lostAt !== undefined) {
      // Jobs may have failed while the list did: every workspace is planned again as after a restart.
      // A workspace not planned since an earlier outage keeps that outage's start.
      for (const entry of entries) { entry.lostAt ??= lostAt; entry.discovery = -Infinity; }
      lostAt = undefined;
    }
    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index];
      if (entry.declared) continue;
      const binding = current.get(entry.binding.workspaceId);
      if (!binding) {
        entries.splice(index, 1);
        entry.queued.clear();
        if (entry.load.running) departed.set(entry.binding.workspaceId, entry.load);
      } else if (binding.serviceId !== entry.binding.serviceId) {
        // A replaced grant is checked by discovery before more work is admitted.
        entry.binding = binding;
        entry.discovery = -Infinity;
        for (const [key, call] of entry.queued) entry.queued.set(key, { ...call, binding });
      }
    }
    const known = new Set(entries.map(entry => entry.binding.workspaceId));
    // Only a workspace present at the first reading was there before a restart.
    for (const binding of current.values()) {
      if (known.has(binding.workspaceId)) continue;
      entries.push(added(binding, !listed, departed.get(binding.workspaceId)));
      departed.delete(binding.workspaceId);
    }
    listed = true;
  }
  // Queues the same occurrence again. The journal runs an occurrence's effect at most once, so a repeat
  // cannot run it twice. Only a catch-up job's latest occurrence is repeated, as after a restart, and
  // any paid collection, whose next part waits behind the work already due.
  function again(entry, key, call, state) {
    const at = now(), scheduled = Date.parse(call.scheduledAt), attempt = call.attempt ?? 1;
    const paid = isCustomerDataForSeoJob(call.job);
    const item = paid || CATCH_UP_JOBS.includes(call.job) ? entry.jobs.find(item => selects(item, call)) : undefined;
    if (stopped || call.manual && !paid || !item || !entries.includes(entry) || entry.queued.has(key)
      || scheduled < at - 24 * HOUR || !paid && latest(item.schedule, at) !== scheduled) return;
    entry.queued.set(key, { ...call, binding: entry.binding, ...(state === 'unfinished' ? { attempt: 1, retryAt: at }
      : state === 'waiting' ? { attempt: 1, retryAt: at + PROVIDER_QUEUE_WAIT_MS }
      : { attempt: attempt + 1, retryAt: at + Math.min(15, 2 ** (attempt - 1)) * MINUTE }) });
  }
  // One paid collection at a time. A later one reads what the earlier one bought, and the recovery
  // gives up on a day that is only half collected.
  const behindCollection = (call, queued) => isCustomerDataForSeoJob(call.job) && queued.values().some(other =>
    other.job === 'dataforseo' && (call.job !== 'dataforseo' || other.scheduledAt < call.scheduledAt));
  /** The waiting work of one workspace that may start at `at`, in its order. */
  const startable = (entry, at) => entry.queued.entries().filter(([, call]) => (call.retryAt ?? -Infinity) <= at
    && (!entry.analysisPending || scheduledAnalysisId(call.job) === null)
    && !behindCollection(call, entry.queued)
    && (busy.get(provider(call)) ?? 0) < limits.perProvider).toArray();
  // What a person asked for, but not each further part of it.
  const askedFor = ([, call]) => call.manual && call.attempt === undefined;
  // A weekly search collection can end hours after that day's reports were built,
  // so its end builds them once more, unless they are about to be built anyway.
  // A build that already waits is replaced: after a restart it repeats the day's
  // first one, which the journal does not run twice.
  function rebuildReports(entry, call) {
    const at = now(), item = entry.jobs.find(item => item.job === 'panel-refresh' && item.schedule.enabled);
    if (stopped || call.job !== 'dataforseo' || call.dropped || !item || !entries.includes(entry) || item.due - at <= REPORT_BUILD_NEAR_MS) return;
    const scheduledAt = new Date(at).toISOString();
    for (const asset of item.assets) {
      entry.queued.set(JSON.stringify([item.job, customerJobSubject(asset)]), { binding: entry.binding, job: item.job, asset, scheduledAt });
    }
  }
  function launch() {
    while (!stopped && entries.length && running.size < limits.total) {
      let entry, ready;
      const at = now();
      for (let tried = 0; tried < entries.length; tried++) {
        const candidate = entries[turn % entries.length];
        turn = (turn + 1) % entries.length;
        if (!candidate.planned || candidate.asking || candidate.load.running >= limits.perWorkspace) continue;
        const waiting = startable(candidate, at);
        // What a person asked for runs before the rest of the workspace's waiting work.
        ready = waiting.find(askedFor) ?? waiting[0];
        if (ready) { entry = candidate; break; }
      }
      if (!entry) return;
      const [key, call] = ready;
      const service = provider(call), { load } = entry;
      entry.queued.delete(key);
      load.running++;
      load.calls.add(call);
      if (service !== null) busy.set(service, (busy.get(service) ?? 0) + 1);
      const work = Promise.resolve().then(() => stopped ? undefined : run(call)).then(state => {
        if (['busy', 'unfinished', 'waiting'].includes(state)) again(entry, key, call, state);
        else if (state !== 'collected') rebuildReports(entry, call);
        call.answer?.(state);
      }, error => {
        warn({ step: 'run', job: call.job });
        call.answer?.(undefined);
        if (scheduledAnalysisId(call.job) === null) {
          if (error?.retry === true) again(entry, key, call);
          else rebuildReports(entry, call);
          return;
        }
        const attempt = call.attempt ?? 1;
        // Analysis capture is idempotent by its original weekly occurrence.
        if (!stopped && attempt < ANALYSIS_ATTEMPT_LIMIT && !entry.queued.has(key)
          && entry.jobs.some(item => item.job === call.job && item.schedule.enabled)) {
          entry.queued.set(key, { ...call, binding: entry.binding, attempt: attempt + 1, retryAt: now() + attempt * MINUTE });
        }
      }).finally(() => {
        running.delete(work); load.running--; load.calls.delete(call);
        call.begun?.(false);
        if (!load.running && departed.get(entry.binding.workspaceId) === load) departed.delete(entry.binding.workspaceId);
        if (service !== null) busy.set(service, busy.get(service) - 1);
        launch();
      });
      running.add(work);
    }
  }
  // Plans one workspace again before its hour is up, as a tick would, because a
  // person may have just changed what its jobs are planned from.
  async function recheck(entry) {
    await pending;
    entry.discovery = -Infinity;
    pending ??= dispatch().finally(() => { pending = undefined; });
    await pending;
  }
  async function whenIdle() {
    await pending;
    while (running.size) await Promise.all(running);
  }
  async function dispatch() {
    const at = Math.floor(now() / MINUTE) * MINUTE;
    if (list) await refresh(at);
    const dueDiscovery = entries.filter(entry => at >= entry.discovery);
    if (dueDiscovery.length) {
      // Pause admissions until each enabled target and service grant has been checked again.
      for (const entry of dueDiscovery) entry.planned = false;
      await inPairs(dueDiscovery, async entry => {
        const previous = entry.jobs;
        entry.discovery = at + entry.retryDelay;
        entry.retryDelay = Math.min(15 * MINUTE, entry.retryDelay * 2);
        const restarted = entry.initial && entry.resumes;
        const result = await read(entry.binding, { restarted });
        const { jobs: selected, googleScopePending = false, analysisPending = false, startedAt = -Infinity } = Array.isArray(result) ? { jobs: result } : result;
        const ownSince = restarted && Number.isFinite(resumeSince) ? Math.max(resumeSince, startedAt) : undefined;
        entry.analysisPending = analysisPending;
        const recoveringGoogleSince = googleScopePending ? undefined : entry.googleScopeUnavailableSince;
        // After the workspace list was unreachable, a workspace is planned as after a restart:
        // no due time is carried over, and only the bounded catch-up below reaches into the past.
        const lost = entry.lostAt !== undefined;
        if (googleScopePending) {
          entry.googleScopeUnavailableSince ??= ownSince === undefined ? entry.lostAt ?? at : Math.min(at, ownSince);
        } else entry.googleScopeUnavailableSince = undefined;
        const told = new Set();
        for (const [key, call] of entry.queued) {
          // A rebuild an import asked for checks the saved report settings itself when it runs.
          if (call.rebuild || call.dropped) continue;
          // After a list outage a waiting analysis whose list cannot be read is planned afresh with its job,
          // and a waiting occurrence more than a day old is dropped, as the catch-up skips it.
          if (analysisPending && scheduledAnalysisId(call.job) !== null && !lost) continue;
          const late = lost && Date.parse(call.scheduledAt) < at - 24 * HOUR;
          if (!late && selected.some(item => selects(item, call))) continue;
          // A run a person asked for, which nobody waits on, ends in the job's history: one line for each site.
          const site = JSON.stringify([call.job, call.asset]);
          if (call.manual && !call.answer && call.attempt === undefined && !told.has(site)) {
            told.add(site);
            entry.queued.set(key, { ...call, dropped: droppedReason(selected.find(item => item.job === call.job), call, late) });
            continue;
          }
          entry.queued.delete(key);
          call.answer?.({ error: 'site_not_collected' });
        }
        entry.jobs = selected.map(item => {
          if (!item.schedule.enabled || item.manualOnly) return { ...item, due: Infinity };
          const old = lost ? undefined : previous.find(j => j.job === item.job);
          const matching = old?.schedule.enabled && old.schedule.cron === item.schedule.cron
            && scheduleTimezone(old.schedule) === scheduleTimezone(item.schedule);
          let due = matching ? old.due : next(item.schedule, at - 1);
          const recoverGoogle = item.job === 'signal-dumps' && (!old || matching) ? recoveringGoogleSince : undefined;
          const restartSince = item.job === 'backup' ? backupResumeSince : CATCH_UP_JOBS.includes(item.job) ? ownSince : undefined;
          const lostSince = CATCH_UP_JOBS.includes(item.job) ? entry.lostAt : undefined;
          const since = recoverGoogle ?? (restarted ? restartSince : lostSince);
          const resuming = Number.isFinite(since);
          const newlyScheduledAnalysis = scheduledAnalysisId(item.job) !== null && !matching;
          if (resuming || (entry.initial || lost) && item.job === 'panel-refresh' || newlyScheduledAnalysis) {
            const previous = latest(item.schedule, at);
            const earliest = resuming ? Math.max(since, at - 24 * HOUR) : at - 24 * HOUR;
            if (previous >= Math.max(earliest, item.availableFrom ?? -Infinity)) due = previous;
          }
          return { ...item, due };
        });
        // Analysis jobs kept through an unreadable analysis list keep their due times, so none are kept
        // after a list outage: they are planned afresh when the analysis list reads again.
        if (analysisPending && !lost) entry.jobs.push(...previous.filter(item => scheduledAnalysisId(item.job) !== null));
        for (const { job, open } of selected) {
          const key = open && JSON.stringify(open.manual ? ['manual', job, 0] : [job, null]);
          if (!open || entry.queued.has(key) || entry.load.calls.values().some(call => call.job === job)) continue;
          entry.queued.set(key, { binding: entry.binding, job, asset: null, ...open, attempt: 1 });
        }
        entry.planned = true;
        entry.initial = false;
        entry.lostAt = undefined;
        if (!googleScopePending && !analysisPending) {
          entry.retryDelay = MINUTE;
          entry.discovery = Math.floor(at / HOUR) * HOUR + HOUR;
        }
      });
    }
    for (const { binding, jobs, queued, planned, analysisPending } of entries) {
      if (!planned) continue;
      for (const item of jobs) {
        if (item.due > at || analysisPending && scheduledAnalysisId(item.job) !== null) continue;
        // Resume at most the most recent occurrence after a delayed tick.
        const due = latest(item.schedule, at) ?? item.due;
        item.due = next(item.schedule, at);
        for (const target of item.archives ?? item.assets.map(asset => ({ asset }))) {
          // At most one waiting occurrence per scheduled subject if a tenant is behind.
          const subject = target.asset === null ? null : customerJobSubject(target.asset, target.archive);
          queued.set(JSON.stringify([item.job, subject]), { binding, job: item.job, ...target, scheduledAt: new Date(due).toISOString() });
        }
      }
    }
    launch();
  }
  return {
    status(workspaceId) {
      const entry = entries.find(item => item.binding.workspaceId === workspaceId);
      if (stopped || !entry) return null;
      const operations = entry.jobs.filter(item => scheduledAnalysisId(item.job) === null);
      return { onlyListedJobs: true, hostLanes: false, registeredJobs: operations.map(item => item.job),
        manualJobs: operations.map(item => item.job).filter(runsOnRequest),
        updatedAt: new Date(now()).toISOString(), error: entry.planned ? null : 'waiting', overrides: null,
        jobs: operations.map(({ job, schedule, due }) => ({ id: job, ...schedule,
          nextRun: Number.isFinite(due) ? new Date(due).toISOString() : null })) };
    },
    /** Whether something a person asked for could start in this workspace as soon
     * as the job now running there ends. A paid collection ends its part on it,
     * because a part may take 15 minutes and a person's request does not wait that
     * long. Another paid run waits for the whole collection, so it ends no part. */
    personWaiting(workspaceId) {
      const entry = entries.find(item => item.binding.workspaceId === workspaceId);
      return !stopped && Boolean(entry?.planned)
        && startable(entry, now()).some(item => askedFor(item) && !isCustomerDataForSeoJob(item[1].job));
    },
    /** Plans a workspace again when `inputs` differ from the last ones named for
     * it: a reader's fingerprint of the connections, settings and sites its jobs
     * are planned from. */
    async planFrom(workspaceId, inputs) {
      const entry = entries.find(item => item.binding.workspaceId === workspaceId);
      if (stopped || !entry?.planned || entry.inputs === inputs) return;
      entry.inputs = inputs;
      await recheck(entry);
    },
    /** Runs one scheduled job now for one workspace, on the same targets and
     * within the same limits as its schedule. The caller has already admitted
     * the person asking. Answers once the run has begun, or says that it waits
     * behind work already running. A briefing also carries what the Tower
     * gathered for it when the person pressed Run now: `{ evidence }`, or
     * `{ skipped }` with the reason there is nothing to brief on. */
    async start(workspaceId, job, waitMs = START_WAIT_MS, briefing) {
      const entry = entries.find(item => item.binding.workspaceId === workspaceId);
      if (stopped || !entry?.planned) return { error: 'runner_unavailable' };
      // Work that falls due while the plan is read waits, so what this person asked for still runs first.
      entry.asking = (entry.asking ?? 0) + 1;
      try { await recheck(entry); } finally { entry.asking--; }
      if (stopped || !entry.planned || !entries.includes(entry)) return { error: 'runner_unavailable' };
      const item = entry.jobs.find(item => item.job === job && runsOnRequest(job));
      const targets = item?.archives ?? item?.assets.map(asset => ({ asset }));
      const refusal = !targets?.length || (job === 'portfolio-brief') !== isBriefing(briefing) ? 'local_job_not_allowed'
        : !item.schedule.enabled ? 'job_paused'
        : [...entry.load.calls, ...entry.queued.values()].some(call => call.job === job) ? 'job_busy' : null;
      if (refusal !== null) { launch(); return { error: refusal }; }
      const scheduledAt = new Date(now()).toISOString(), first = Promise.withResolvers();
      targets.forEach((target, index) => entry.queued.set(JSON.stringify(['manual', job, index]),
        { binding: entry.binding, job, ...target, scheduledAt, manual: true, ...(briefing ? { briefing } : {}),
          ...(index === 0 ? { begun: first.resolve } : {}) }));
      const runId = `${job}@${occurrenceOf({ ...targets[0], scheduledAt, manual: true })}/1`;
      launch();
      const timer = setTimeout(() => first.resolve('waiting'), waitMs);
      const begun = await first.promise;
      clearTimeout(timer);
      return begun === 'waiting' ? { job, outcome: 'waiting' } : begun ? { job, outcome: 'running', runId } : { error: 'runner_unavailable' };
    },
    /** Collects past days of one visitor report for one site, on the archive
     * job's own targets and within the limits its schedule runs under. The
     * caller has already checked the window. Answers with the run's result, or
     * `{ error }` when nothing ran or the run ended without one. A request that
     * could not begin in time is dropped, so it never runs after its answer. */
    async pastDays(workspaceId, { asset, report, start, end }, waitMs = PAST_DAYS_WAIT_MS) {
      const entry = entries.find(item => item.binding.workspaceId === workspaceId);
      if (stopped || !entry?.planned) return { error: 'runner_unavailable' };
      const job = 'signal-dumps', subject = customerJobSubject(asset, { provider: 'ga4', report });
      const item = entry.jobs.find(item => item.job === job
        && item.archives?.some(target => customerJobSubject(target.asset, target.archive) === subject));
      if (!item) return { error: 'site_not_collected' };
      if (!item.schedule.enabled) return { error: 'job_paused' };
      if ([...entry.load.calls, ...entry.queued.values()].some(call => call.job === job && customerJobSubject(call.asset, call.archive) === subject)) {
        return { error: 'job_busy' };
      }
      const { promise, resolve } = Promise.withResolvers(), key = JSON.stringify(['manual', job, subject]);
      entry.queued.set(key, { binding: entry.binding, job, asset,
        archive: { provider: 'ga4', report, start, end }, scheduledAt: new Date(now()).toISOString(), manual: true, answer: resolve });
      launch();
      const timer = setTimeout(() => { if (entry.queued.delete(key)) resolve({ error: 'workspace_busy' }); }, waitMs);
      const result = await promise;
      clearTimeout(timer);
      return result && typeof result === 'object' ? result : { error: 'not_finished' };
    },
    /** Rebuilds the panels of each site an import brought a new file for, once
     * per batch of files. One job runs at a time in a workspace, so a rebuild
     * follows a report already running. The caller has already admitted the
     * person who imported. Null when this clock has no such workspace. */
    rebuildPanels(workspaceId, ask) {
      const entry = entries.find(item => item.binding.workspaceId === workspaceId);
      if (stopped || !entry) return null;
      entry.rebuilds ??= createPanelRebuilds({ rebuild: (asset, begun) => new Promise(resolve => {
        entry.queued.set(JSON.stringify(['rebuild', asset]), { binding: entry.binding, job: 'panel-refresh', asset,
          scheduledAt: new Date(now()).toISOString(), manual: true, rebuild: true,
          begun: started => { if (started) begun(); },
          answer: result => resolve(result?.rebuilt === true ? 'finished' : result?.rebuilt === false ? 'skipped' : 'failed') });
        launch();
      }) });
      return entry.rebuilds.ask(ask);
    },
    /** One batch's rebuilds, for the workspace that asked for them. */
    panelRebuilds(workspaceId, batch) {
      return entries.find(item => item.binding.workspaceId === workspaceId)?.rebuilds?.read(batch) ?? null;
    },
    tick() {
      if (stopped) return Promise.resolve();
      if (!pending) pending = dispatch().finally(() => { pending = undefined; });
      return pending;
    },
    whenIdle,
    /** The workspaces whose service was admitted when they were last planned. */
    bindings: () => entries.filter(entry => entry.planned).map(entry => entry.binding),
    async close() {
      stopped = true;
      for (const { queued, rebuilds } of entries) {
        rebuilds?.close();
        for (const call of queued.values()) call.answer?.({ error: 'runner_unavailable' });
      }
      await whenIdle();
    },
  };
}

const PAST_DAYS_REFUSALS = Object.freeze({
  runner_unavailable: 'The collector is not ready. Try again in a minute.',
  site_not_collected: 'Notice collects no Google Analytics visitor reports for this site. It may be archived, or not connected.',
  job_paused: 'The daily archive job is paused, so past days are not collected either.',
  job_busy: 'This report is being collected for this site already. Wait for it to finish.',
  workspace_busy: 'Another job is still running, so nothing was collected. Run the same command again in a few minutes.',
  not_finished: 'The run ended before it could name the missing days. Days already saved are kept: run the same command again.',
});

/** What the Tower hands a briefing run: evidence to brief on, or why there is none. */
function isBriefing(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 1) return false;
  if ('skipped' in value) return typeof value.skipped === 'string' && value.skipped.length > 0 && value.skipped.length <= 200;
  const { evidence } = value;
  return Boolean(evidence) && typeof evidence === 'object' && !Array.isArray(evidence) && typeof evidence.asOf === 'string';
}

async function readBackupSchedule(store) {
  const rows = await store.read(tx => tx.query(`SELECT COALESCE(body->'schedules','{}'::json)::text AS overrides
    FROM noticeos.config_documents WHERE document_key='constants'`));
  const overrides = JSON.parse(rows[0]?.overrides ?? '{}');
  if (schedulesRefusal(overrides)) throw new Error('Invalid saved backup schedule.');
  return scheduleFor(manualScheduledJob('backup'), overrides);
}

/** The customer schedule with no timer and no connection of its own: the
 * caller's timer or scheduled handler calls `tick`. A tick reads the workspace
 * list from the store, plans what is due and starts what the limits allow, and
 * each job is claimed through the journal's lease. Every store and grant
 * connection is closed by the call that opened it.
 *
 * `workspaces` are the bindings the host declares. A workspace the store lists
 * with a schedule service is scheduled beside them. The backup job runs only
 * for a declared workspace, because one backup covers the whole store. `operator`
 * is how the server writes to the person who runs it (`origin`, `to`, `send`). */
export function createCustomerSchedules({ workspaces = [], connectionString, grantConnectionString, worker, paidWorker, reports, now = Date.now,
  resumeSince, backupResumeSince, collection, backup, operator, taskFollowups, analysis, effectLimits = {}, limits = CUSTOMER_SCHEDULE_LIMITS,
  log = writeCustomerLog }) {
  if (collection?.paidDataForSeo?.length && !paidWorker) throw new Error('Paid DataForSEO requires its private scheduling Worker.');
  if (backup && !(effectLimits.backup > 0) || reports && !(effectLimits.report > 0)) throw new Error('Customer schedule time limits are missing.');
  const ids = new Set();
  for (const binding of workspaces) {
    if (!binding.workspaceId || !binding.serviceId || ids.has(binding.workspaceId)) throw new Error('Invalid customer schedule binding.');
    ids.add(binding.workspaceId);
  }
  const resources = ({ workspaceId, serviceId }) => ({
    store: openWorkspaceStore(connectionString, { workspaceId, maxConnections: 1 }),
    grant: openWorkspaceServiceGrant({ connectionString: grantConnectionString, workspaceId, principalId: serviceId }),
  });
  // While no workspace owns the server's backup, it has its own clock. No other
  // workspace has authority over it: their settings, grants, job history and
  // requests are separate from this clock.
  const serverClosing = new AbortController();
  const notice = backup ? backup.operatorNotice({ ...operator, now, log }) : null;
  async function serverBackup(scheduledAt) {
    const signal = AbortSignal.any([serverClosing.signal, AbortSignal.timeout(effectLimits.backup)]);
    const started = performance.now();
    let result;
    try {
      result = await (scheduledAt ? backup.serverNightly(scheduledAt, signal, now) : backup.run(signal));
      return result;
    } finally {
      if (result !== null && !serverClosing.signal.aborted && !result?.waiting) {
        log({ event: 'job', job: 'backup', occurrence: scheduledAt ?? 'manual', manual: !scheduledAt,
          state: result?.ok ? 'succeeded' : 'failed', ms: Math.round(performance.now() - started), ...backupLogFields(result) });
        void notice?.record(result, scheduledAt);
      }
    }
  }
  const serverClock = backup ? customerScheduleClock({ now, backupResumeSince,
    // The owner can be deleted while the app runs, and a stopped deletion brings it back.
    list: async () => await backup.ownerless() ? [{ workspaceId: 'server' }] : [],
    read: () => [{ job: 'backup', schedule: scheduleFor(manualScheduledJob('backup'), {}), assets: [null] }],
    run: async ({ scheduledAt }) => (await serverBackup(scheduledAt))?.cause === 'worker_busy' ? 'busy' : undefined,
  }) : null;
  const googleScopes = new Map();
  // Once a day for each workspace, so the server's log also names one whose own Tower has no System row to hold the alert.
  const permissionSaid = new Map();
  function sayPermission({ workspaceId }, expiresAt) {
    const daysLeft = Math.floor((Date.parse(expiresAt) - now()) / (24 * HOUR)), day = Math.floor(now() / (24 * HOUR));
    if (!(daysLeft < PERMISSION_WARN_DAYS) || permissionSaid.get(workspaceId) === day) return;
    permissionSaid.set(workspaceId, day);
    log({ event: 'permission', workspace: workspaceId, state: 'ending', expiresAt, daysLeft });
  }
  const active = new Set();
  const clock = customerScheduleClock({ workspaces, now, resumeSince, backupResumeSince, limits, provider: customerJobProvider,
    list: () => readScheduleServices({ connectionString: grantConnectionString }),
    async read(binding, { restarted }) {
      const { store, grant } = resources(binding);
      try {
        const admission = createWorkspaceAdmission({ kind: 'service', profile: Symbol('customer schedule'),
          async authority() {
            const facts = await grant.facts();
            if (facts) sayPermission(binding, facts.expiresAt);
            return facts;
          } });
        return await admission.withAdmission('workflows.run', { requestedWorkspaceId: binding.workspaceId, correlationId: randomUUID() },
          new Request(privateUrl, { method: 'POST' }), async () => {
            let googleScope, googleScopePending = false;
            if (collection?.extendedArchives && collection.googleDaily) {
              try {
                googleScope = await readCustomerGoogleArchiveScope(worker, binding);
                googleScopes.set(binding.workspaceId, googleScope);
              } catch {
                console.warn('Saved Google archive targets could not be read.');
                googleScope = googleScopes.get(binding.workspaceId) ?? [];
                googleScopePending = true;
              }
            }
            const scheduled = await customerSchedules(store, null, collection, googleScope);
            for (const item of scheduled) {
              if (!isCustomerDataForSeoJob(item.job) || !item.schedule.enabled) continue;
              const found = await paidCollections(store, item.job, new Date(now() - 8 * 24 * HOUR).toISOString());
              // However late, a weekly collection still records what it is missing. The next day's
              // recovery takes the place of an older one.
              const open = found.find(last => !last.finished && (item.job === 'dataforseo' || Date.parse(last.scheduledAt) >= now() - 24 * HOUR));
              if (open) item.open = { scheduledAt: open.scheduledAt, ...(open.manual ? { manual: true } : {}) };
              // A time that passed while the app was down is bought only when the week before shows the
              // schedule was already approved then.
              item.availableFrom = found.length ? Date.parse(found.at(-1).scheduledAt) : Infinity;
            }
            if (backup && !backup.serverOnly && ids.has(binding.workspaceId)) {
              scheduled.push({ job: 'backup', schedule: await readBackupSchedule(store), assets: [null] });
            }
            if (reports) {
              try { scheduled.push(...await reports.targets(store)); }
              catch { console.warn('Customer report settings could not be read. Check the report configuration.'); }
            }
            let analysisPending = false;
            if (analysis) {
              try { scheduled.push(...await analysis.targets(store)); }
              catch { analysisPending = true; console.warn('Saved analysis schedules are unavailable.'); }
            }
            return { jobs: scheduled, googleScopePending, analysisPending,
              ...(restarted ? { startedAt: await firstRunDue(store, binding.serviceId) } : {}) };
          });
      } finally { await Promise.all([store.close(), grant.close()]); }
    },
    run,
  });
  async function run({ binding, job, asset, archive, scheduledAt, manual, rebuild, begun, briefing, dropped }) {
    const workflowId = scheduledAnalysisId(job);
    const started = performance.now();
    // Each run's outcome, for the container log. The occurrence names the site only by its hash.
    const logRun = (occurrence, state, fields = {}) => log({ event: 'job', job, workspace: binding.workspaceId,
      ...(archive ? { provider: archive.provider, ...(archive.report ? { report: archive.report } : {}) } : {}),
      occurrence, ...(manual ? { manual: true } : {}), state, ms: Math.round(performance.now() - started), ...fields });
    if (workflowId !== null) {
      const { store, grant } = resources(binding);
      try {
        const admission = createWorkspaceAdmission({ kind: 'service', profile: Symbol('customer analysis'),
          authority: () => grant.facts() });
        await admission.withAdmission('workflows.run', { requestedWorkspaceId: binding.workspaceId, correlationId: randomUUID() },
          new Request(privateUrl, { method: 'POST' }), context => analysis.run({
            store, principalId: context.principalId, workflowId, scheduledAt,
          }));
        logRun(scheduledAt, 'succeeded');
      } catch (error) {
        logRun(scheduledAt, 'failed');
        throw error;
      } finally { await Promise.all([store.close(), grant.close()]); }
      return;
    }
    // A requested backup or an import's rebuild never reaches ingest, which
    // checks a run's name, so each request keeps a name of its own even when two
    // share a moment. The journal would answer a repeated name without running.
    const named = job === 'backup' && manual ? `manual/${randomUUID()}`
      : occurrenceOf({ asset, archive, scheduledAt: rebuild ? randomUUID() : scheduledAt, manual });
    const filing = isCustomerTaskFiler(job);
    const effectBinding = filing ? collection?.taskFollowups.find(item => item.workspaceId === binding.workspaceId) : binding;
    if (!effectBinding) throw new Error('Task follow-up unavailable.');
    const scoped = resources(effectBinding);
    const reporting = job === 'panel-refresh';
    const snapshot = job === 'backup';
    const paid = isCustomerDataForSeoJob(job);
    let occurrence = named, backupResult, answer, report;
    const definitions = [{ key: job, version: paid ? PAID_RUN_VERSION : RUN_VERSION, parseInput: value => value, diagnostics: false,
      steps: [{ key: snapshot ? 'backup' : reporting ? 'report' : customerJobStep(job), kind: 'effect', action: filing ? 'tasks.write' : 'workflows.run',
        ...(reporting ? {} : { terminalReportedFailure: true }),
        ...(snapshot ? { failureDetail: () => backupResult ? backupRunOutcome(backupResult).detail : null } : {}), async run({ context, signal }) {
        begun?.(true);
        if (dropped) {
          answer = { outcome: 'skipped' };
          return { operation: 'requested-run', skipped: dropped };
        }
        if (filing) {
          if (!taskFollowups) throw new Error('Task follow-up unavailable.');
          return taskFollowups({ job, binding: effectBinding, ...scoped, collection, scheduledAt, manual, signal });
        }
        if (snapshot) {
          if (!manual && !(await readBackupSchedule(scoped.store)).enabled) return { outcome: 'skipped' };
          backupResult = await backup.run(signal);
          if (backupResult.unconfirmed) throw new Error('The backup worker did not confirm completion.');
          return backupResult;
        }
        if (reporting) {
          report = await reports.run({ store: scoped.store, workspaceId: context.workspaceId, asset, scheduledAt, signal,
            health: () => readCustomerCollectionHealth(worker, binding) });
          return report ?? { state: 'skipped', summary: 'No eligible reports were archived.' };
        }
        if (job === 'portfolio-brief') {
          if (!manual || !isBriefing(briefing)) return { operation: job, skipped: 'A briefing runs only when a person presses Run now.' };
          if (briefing.skipped) return { operation: job, skipped: briefing.skipped };
          if (!(now() - Date.parse(briefing.evidence.asOf) <= BRIEFING_EVIDENCE_AGE_MS)) {
            return { operation: job, skipped: 'The briefing waited behind other jobs for more than four minutes. Press Run now again.' };
          }
        }
        const response = await (paid ? paidWorker : worker).fetch(new Request(privateUrl, { method: 'POST', signal,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ workspaceId: binding.workspaceId, serviceId: binding.serviceId, job, asset, archive, occurrence,
            ...(job === 'portfolio-brief' ? { evidence: briefing.evidence } : {}) }) }));
        if (!response.ok) throw new Error('Customer collection was refused.');
        answer = await response.json();
        return answer;
      } }] }];
    const effectTimeoutMs = snapshot ? effectLimits.backup : reporting ? effectLimits.report
      : paid ? PAID_PART_LIMIT_MS : job === 'posthog' ? POSTHOG_LIMIT_MS : job === 'portfolio-brief' ? BRIEFING_LIMIT_MS
      : job === 'adsense' ? ADSENSE_LIMIT_MS : job === 'crux' ? PAGE_SPEED_LIMIT_MS
      : archive?.provider === 'bing-webmaster' ? BING_ARCHIVE_LIMIT_MS
      : collection?.extendedArchives && archive ? GOOGLE_ARCHIVE_LIMIT_MS : job === 'pull' && asset === null ? BING_PULL_LIMIT_MS : 90_000;
    // A paid job's runs stay in full for good, with the charges they recorded.
    const trimHistory = !paid && job !== 'portfolio-brief';
    const runner = createHostedJobRunner({ ...effectBinding, ...scoped, definitions, effectTimeoutMs, trimHistory,
      onTrimFailure: cause => log({ event: 'job-history', job, workspace: binding.workspaceId, outcome: 'failed', cause }) });
    // `retry` marks a failure the journal holds no final outcome for.
    const failed = retry => Object.assign(new Error('Customer scheduled job did not complete.'), { retry });
    active.add(runner);
    try {
      if (paid) {
        occurrence = await nextPaidPart(scoped.store, job, named, scheduledAt, binding.serviceId).catch(() => { throw failed(true); });
        if (occurrence === null) return 'collected';
      }
      const receipt = await runner.run(job, occurrence, { asset, scheduledAt, ...(archive ? { archive } : {}) })
        .catch(error => {
          logRun(occurrence, 'refused');
          throw snapshot && manual ? error : failed(true);
        });
      logRun(occurrence, receipt.state, { attempt: receipt.attempt, limitMs: effectTimeoutMs,
        ...(snapshot ? backupLogFields(backupResult) : jobCounts(answer)) });
      if (snapshot && manual) {
        if (receipt.state === 'succeeded' && backupResult?.ok || receipt.state === 'exhausted' && backupResult?.ok === false) return backupResult;
        if (receipt.state === 'uncertain' && backupResult?.unconfirmed) return { ok: false, stage: backupResult.stage, cause: backupResult.cause };
        return { ok: false, stage: 'preparation', cause: 'stage_failed' };
      }
      // Days still missing are part of a dated run's answer, not a reason to lose it.
      // A run the journal could not confirm has no answer, whatever the Worker said.
      if (archive?.start && ['succeeded', 'exhausted'].includes(receipt.state) && Array.isArray(answer?.missing)) return answer;
      if (archive?.start && answer?.outcome === 'skipped') return { error: 'site_not_collected' };
      if (receipt.state === 'busy') return 'busy';
      if (paid && ['succeeded', 'exhausted'].includes(receipt.state)) {
        // Without a connection, or while the provider fails, the next part waits longer each time.
        if (answer?.backOff) throw failed(true);
        if (answer?.unfinished > 0) return answer.waiting ? 'waiting' : 'unfinished';
      }
      // A part cut off before it could answer leaves its collection to the next part.
      if (receipt.state !== 'succeeded') throw failed(['retryable', 'blocked'].includes(receipt.state) || paid && (receipt.state === 'uncertain' || !answer));
      if (reporting) return { rebuilt: Boolean(report) };
    } finally { active.delete(runner); await runner.close(); }
  }
  const erasedFiles = reports?.deleteFolders && customerErasedFiles({ worker, bindings: clock.bindings, deleteFolders: reports.deleteFolders, log, now });
  return { async tick() { await Promise.all([clock.tick(), serverClock?.tick()]); void notice?.tick(); erasedFiles?.tick(); }, status: clock.status, start: clock.start,
    async whenIdle() { await Promise.all([clock.whenIdle(), serverClock?.whenIdle()]); await notice?.whenIdle(); await erasedFiles?.whenIdle(); },
    ...(reports ? { rebuildPanels: clock.rebuildPanels, panelRebuilds: clock.panelRebuilds } : {}),
    pastDays: workspaces.length === 1 ? async input => {
      const { asset, families: [report, ...others] = [], start, end, ...rest } = input ?? {};
      const refusal = typeof asset !== 'string' || !isGa4VisitorReport(report) || others.length || Object.keys(rest).length
        ? `Name one site and one of ${GA4_VISITOR_REPORTS.join(', ')}.` : pastDaysRefusal(start, end, now());
      if (refusal !== null) return { error: 'validation', detail: refusal };
      const answer = await clock.pastDays(workspaces[0].workspaceId, { asset, report, start, end });
      return answer.missing ? answer : { error: answer.error ?? 'site_not_collected', detail: PAST_DAYS_REFUSALS[answer.error] ?? PAST_DAYS_REFUSALS.site_not_collected };
    } : undefined,
    manualBackup: backup && workspaces.length === 1 ? async () => await backup.ownerless() ? serverBackup() : run({ binding: workspaces[0], job: 'backup',
      asset: null, scheduledAt: new Date(now()).toISOString(), manual: true }) : undefined,
    planFrom: clock.planFrom, personWaiting: clock.personWaiting,
    async close() {
      serverClosing.abort();
      await Promise.all([clock.close(), serverClock?.close(), erasedFiles?.close(), ...Array.from(active, runner => runner.close())]);
      await notice?.whenIdle();
    } };
}
