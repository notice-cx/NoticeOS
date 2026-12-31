// The cron dispatch table: which lanes one expression runs, and what config
// each runs on. Both the real `scheduled()` handler and the `runScheduled()`
// RPC the local runner reaches converge on one function, so the local
// rehearsal rehearses the deployed behaviour. The expressions it answers are
// the dispatch keys of the scheduled jobs (scripts/scheduled-jobs.mts); any
// other expression is refused as `unknown_cron`. One `readCollectorConfigs`
// per fire resolves every document the lanes need, store-first, and hands each
// lane its own; nothing below reads a file.

import { runBingSignals } from './bing-signals.js';
import { runClarityDumps } from './clarity-dumps.js';
import { runPosthogDumps } from './posthog-dumps.js';
import { runMediavine, syncMediavine } from './mediavine.js';
import type {
  CollectNowInput,
  CollectNowResult,
  CollectNowSite,
  IntegrationProviderId,
  ScheduledRunResult,
  SiteIconsReadInput,
  SiteIconsReadResult,
} from '@noticeos/contract';
import { OS_TIME_ZONE, savedOsTimeZone } from '@noticeos/contract';
import { type CountersConfig, runCountersScrape } from './counters.js';
import {
  type CollectorConfigs,
  type ConfigSourceMap,
  readCollectorConfigs,
  schedulePaused,
} from './config-store.js';
import {
  type DataForSeoCollection,
  type DataForSeoCollectScope,
  type DataForSeoDumpsResult,
  type SerpPanelConfig,
  DATAFORSEO_REPORTS,
  dataForSeoCandidates,
  competitorReportsDue,
  dataForSeoFamiliesFor,
  dataForSeoMonthlyCap,
  dataForSeoReserveUsd,
  dataForSeoTarget,
  lateReportDate,
  runDataForSeoDumps,
  runDataForSeoRecovery,
} from './dataforseo-dumps.js';
import { canReserveDataForSeo } from './dataforseo-budget.js';
import { resolveCredential } from './credentials.js';
import { hostAllows } from './host-approvals.js';
import { ruleConfigFromConstants, runAssetZeroPulse, runFreshnessCheck } from './db.js';
import { checkSearchTraffic } from './search-traffic-alerts.js';
import { runGa4Realtime } from './ga4-realtime.js';
import { runGoogleSignals } from './google-signals.js';
import { eligibleAssets, runHygieneChecks, runUptimeChecks } from './hygiene.js';
import { runCruxVitals } from './crux.js';
import { runAdSenseRevenue } from './adsense.js';
import { runStripeRevenue } from './stripe.js';
import { runTempoMpp } from './tempo-mpp.js';
import { runMercuryBanking } from './mercury.js';
import { type LaneRegister, laneDeclined } from './lane-mapping.js';
import { runNotifier } from './notifier.js';
import { checkBackupAlert } from './backup-alerts.js';
import { type PullAssetConfig, runPullAdapter } from './pull.js';
import { type Ga4CustomDimensionConfig, LOCAL_STORE_FAILED, runGa4JourneyDumps, runSignalDumps } from './signal-dumps.js';
import { signalObjectScope } from './signal-objects.js';
import { SignalError } from './signal-store.js';
import type { JourneyConfig } from './ga4-journeys.js';
import { runSearchReviewCheck } from './search-review-check.js';
import { runSiteIcons } from './site-icons.js';
import { dateInTimeZone } from './time-zone.js';
import { runWatchWindows } from './watch-windows.js';
import { createWorkflowRecorder, settleWorkflowSteps, type WorkflowRecorder } from '../../../scripts/workflow-trace.mts';
import { redactLogText } from '../../../scripts/os-log.mts';
import { SCHEDULED_JOBS, collectNowStep, ingestJobForCron, jobRunName } from '../../../scripts/scheduled-jobs.mts';
import { recordManualRun, type JobRunOutcome } from './job-runs.js';

/**
 * One fire's config. Every field is `undefined` when the store holds nothing
 * usable for that file, which means keep the compiled copy. `sources` is the
 * word per file, and the only thing about config that reaches a log line.
 */
interface RunConfig {
  journeyConfig: JourneyConfig | undefined;
  notificationRecovery?: boolean;
  scheduled?: boolean;
  /** When the firing was due that this one makes up for. */
  dueAt?: string;
  pullEntries: PullAssetConfig[] | undefined;
  counters: CountersConfig | undefined;
  laneRegister: LaneRegister | undefined;
  ga4CustomDimensions: Ga4CustomDimensionConfig | undefined;
  serpPanelConfig: SerpPanelConfig | undefined;
  /** The operator's saved clock: the stored `os_time_zone` when usable, else
   * the compiled copy, the same resolution the Tower runs. */
  osTimeZone: string;
  /** The operator paused the DataForSEO job. The daily outage re-collection
   * rides another job's tick, so it has to honour that pause itself. */
  dataForSeoPaused: boolean;
  /** Whether the daily recovery of search reports runs (`searchRecoveryRuns`). */
  recoveryFollows: boolean;
  dataForSeoMonthlyCapUsd: number;
  constants: unknown;
  /** The settings as saved, for the pauses: the scheduler honours those also when the
   * document lacks what `USABLE` asks for. */
  storedConstants: unknown;
  configSources: ConfigSourceMap;
}

/** Whether the daily tick goes on with a search report that is stopped halfway:
 * it runs with the archives, and honours a pause of DataForSEO. */
export const searchRecoveryRuns = (constants: unknown): boolean =>
  !schedulePaused(constants, 'dataforseo') && !schedulePaused(constants, 'signal-dumps');

/** The cast happens once, against documents `readCollectorConfigs` has already
 * shape-checked. */
function runConfig({ documents, sources, storedConstants }: CollectorConfigs): RunConfig {
  return {
    journeyConfig: documents['config/value-events.json'] as JourneyConfig | undefined,
    pullEntries: documents['config/pull.json'] as PullAssetConfig[] | undefined,
    counters: documents['config/counters.json'] as CountersConfig | undefined,
    laneRegister: documents['config/integrations.json'] as LaneRegister | undefined,
    ga4CustomDimensions: documents['config/ga4-custom-dimensions.json'] as
      | Ga4CustomDimensionConfig
      | undefined,
    serpPanelConfig: documents['config/serp-panel.json'] as SerpPanelConfig | undefined,
    osTimeZone: savedOsTimeZone(documents['config/constants.json'], OS_TIME_ZONE),
    dataForSeoPaused: schedulePaused(storedConstants, 'dataforseo'),
    recoveryFollows: searchRecoveryRuns(storedConstants),
    dataForSeoMonthlyCapUsd: dataForSeoMonthlyCap(storedConstants),
    constants: documents['config/constants.json'],
    storedConstants,
    configSources: sources,
  };
}

/**
 * The Bing and DataForSEO lanes as a job step runs them, one call each, used
 * by the cron and by `runCollectNow` so a collect-now press cannot drift from
 * the scheduled run. A collect-now only narrows it.
 */
export interface LaneNarrowing {
  fetchImpl?: typeof fetch;
  nowMs?: number;
}
function bingLane(env: IngestEnv, cfg: RunConfig, narrow: LaneNarrowing & { assets?: readonly string[] } = {}) {
  return runBingSignals(env, { laneRegister: cfg.laneRegister, configSources: cfg.configSources, ...narrow });
}
function searchLane(env: IngestEnv, cfg: RunConfig, narrow: LaneNarrowing & {
  scope?: DataForSeoCollectScope;
  preserveRecoveryLock?: true;
  dueAt?: string;
  collection?: DataForSeoCollection;
  authorizePurchase?: () => Promise<void>;
} = {}) {
  return runDataForSeoDumps(env, {
    laneRegister: cfg.laneRegister,
    serpPanelConfig: cfg.serpPanelConfig,
    osTimeZone: cfg.osTimeZone,
    configSources: cfg.configSources,
    monthlyCapUsd: cfg.dataForSeoMonthlyCapUsd,
    recoveryFollows: cfg.recoveryFollows,
    ...narrow,
  });
}

/** A run that left a report out because this server's storage could not be read
 * counts as failed, although no report of it is recorded as failed. */
const unreadFails = (result: DataForSeoDumpsResult): DataForSeoDumpsResult & { ok?: false } =>
  result.repairDiscoveryFailed ? { ...result, ok: false } : result;

/** The start of the weekly search collection's newest run that paid for
 * anything. The purchase records cannot give it: they hold what a person
 * collected for one site as well. */
const COLLECTION_BEGAN = 'checkpoints/dataforseo-collection/began.txt';

/** Notes `COLLECTION_BEGAN` before a run's first purchase. A purchase waits for
 * the note: without it, a later start would pay for the same answers again. */
function noteCollectionBegan(env: IngestEnv): () => Promise<void> {
  let noted = false;
  return async () => {
    if (noted) return;
    try { await env.RAW_SIGNALS.put((await signalObjectScope(env)).key(COLLECTION_BEGAN), new Date().toISOString()); }
    catch { throw new SignalError(LOCAL_STORE_FAILED, 'The start of the weekly search collection could not be saved, so this report was not bought.'); }
    noted = true;
  };
}

/** A late run of the weekly search collection is filed under the day it was due.
 * It goes on the same day from the answers it saved. One that began on an
 * earlier day is closed: what is left is recorded as missing, because a report
 * bought now could pay again for the saved answers. One that never began is
 * bought now. */
async function lateCollection(env: IngestEnv, dueAt: string | undefined): Promise<{ dueAt?: string; collection?: DataForSeoCollection }> {
  if (!dueAt) return {};
  const note = await env.RAW_SIGNALS.get((await signalObjectScope(env)).key(COLLECTION_BEGAN));
  const began = note ? await note.text() : '';
  const today = new Date().toISOString().slice(0, 10), beganOn = began.slice(0, 10), dueOn = dueAt.slice(0, 10);
  const filed = (day: string) => lateReportDate(dueOn, day) === dueOn ? dueAt : `${day}T00:00:00.000Z`;
  // Both are ISO instants in UTC, so they sort as text.
  if (began < dueAt || beganOn >= today) return { dueAt: filed(today) };
  return { collection: { dueAt: filed(beganOn), part: 2, stopAtMs: Infinity, closing: true } };
}

/** One step of a scheduled job: a lane, on this fire's config. */
type Lane = (env: IngestEnv, cfg: RunConfig) => Promise<unknown>;

/** What one scheduled job runs. */
export interface JobLanes {
  /** Its steps, by the ids its workflow definition names. Steps of one job run
   * side by side, each isolated. */
  steps: Readonly<Record<string, Lane>>;
  /** The step whose own answer is the run's. */
  answeredBy?: string;
}

/**
 * What each scheduled job runs, keyed by its id in SCHEDULED_JOBS. The list of
 * jobs is that file's; test/crons.test.ts keeps the two naming the same jobs.
 */
export const JOB_LANES: Readonly<Record<string, JobLanes>> = {
  // The Tower assembles the evidence and completes this job in tower-cron.ts.
  'portfolio-brief': { steps: {} },
  mercury: { steps: { banking: (env) => runMercuryBanking(env) }, answeredBy: 'banking' },
  mediavine: { steps: { revenue: (env) => runMediavine(env) }, answeredBy: 'revenue' },
  adsense: { steps: { 'adsense-revenue': (env, cfg) => runAdSenseRevenue(env, { laneRegister: cfg.laneRegister }) }, answeredBy: 'adsense-revenue' },
  stripe: { steps: { subscriptions: (env, cfg) => runStripeRevenue(env, { laneRegister: cfg.laneRegister, timeZone: cfg.osTimeZone }) }, answeredBy: 'subscriptions' },
  'tempo-mpp': { steps: { 'tempo-sales': (env) => runTempoMpp(env) }, answeredBy: 'tempo-sales' },
  // The hourly tick also asks whether each site is up. A site that hangs its
  // request must not stop the report-freshness alerts.
  freshness: { steps: {
    freshness: async (env) => {
      // A missed backup has no job record to trigger its own alert.
      const [reports] = await Promise.all([runFreshnessCheck(env), env.STORE.write(tx => checkBackupAlert(tx, Date.now()))]);
      return reports;
    },
    uptime: (env) => runUptimeChecks(env),
    'search-traffic': (env, cfg) => checkSearchTraffic(env, ruleConfigFromConstants(cfg.constants)),
  } },
  notifications: { steps: { notify: async (env, cfg) => {
    const result = schedulePaused(cfg.storedConstants, 'notifications')
      ? { found: 0, fresh: 0, sent: 0, skipped: 'paused' as const }
      : await runNotifier(env, { recover: cfg.notificationRecovery });
    const failed = result.skipped === 'delivery-failed' || result.skipped === 'store-unavailable';
    return { ...result, outcome: failed ? 'failed' as const : result.skipped ? 'skipped' as const : 'ran' as const,
      detail: failed ? 'Notification delivery failed' : result.skipped ? 'No notifications delivered' : 'Notifications delivered' };
  } }, answeredBy: 'notify' },
  pull: {
    steps: {
      pull: (env, cfg) => runPullAdapter(env, { entries: cfg.pullEntries, configSources: cfg.configSources }),
      bing: (env, cfg) => bingLane(env, cfg),
    },
  },
  'asset-zero': { steps: { report: (env) => runAssetZeroPulse(env) } },
  'watch-windows': { steps: { outcomes: (env) => runWatchWindows(env) } },
  // The daily tick also reads each site's declared icons, a second home-page
  // GET of its own, isolated from the checks, and compares each collected
  // search report with its review task, which asks nobody.
  hygiene: {
    steps: {
      hygiene: (env, cfg) => runHygieneChecks(env, { laneRegister: cfg.laneRegister }),
      icons: (env) => runSiteIcons(env),
      'search-reviews': (env) => runSearchReviewCheck(env),
    },
  },
  clarity: { steps: { clarity: (env, cfg) => runClarityDumps(env, { laneRegister: cfg.laneRegister }) } },
  crux: { steps: { crux: (env, cfg) => runCruxVitals(env, { laneRegister: cfg.laneRegister }) } },
  // The daily tick also re-collects the DataForSEO families an offline weekly
  // sweep skipped and finishes the ones stopped halfway, 30 minutes clear of the
  // sweep it shares a lane lock with.
  // A skipped step (null) when the operator paused DataForSEO.
  'signal-dumps': {
    steps: {
      archives: (env, cfg) =>
        runSignalDumps(env, {
          laneRegister: cfg.laneRegister,
          ga4CustomDimensions: cfg.ga4CustomDimensions,
          journeyConfig: cfg.journeyConfig,
          osTimeZone: cfg.osTimeZone,
          configSources: cfg.configSources,
          scheduled: cfg.scheduled,
        }),
      'search-recovery': (env, cfg) =>
        cfg.dataForSeoPaused
          ? Promise.resolve(null)
          : runDataForSeoRecovery(env, {
              laneRegister: cfg.laneRegister,
              serpPanelConfig: cfg.serpPanelConfig,
              osTimeZone: cfg.osTimeZone,
              configSources: cfg.configSources,
              monthlyCapUsd: cfg.dataForSeoMonthlyCapUsd,
            }).then(unreadFails),
    },
  },
  posthog: {
    steps: { product: (env, cfg) => runPosthogDumps(env, { laneRegister: cfg.laneRegister, configSources: cfg.configSources }) },
  },
  dataforseo: {
    steps: {
      search: async (env, cfg) => {
        const result = await searchLane(env, cfg, { preserveRecoveryLock: true, authorizePurchase: noteCollectionBegan(env),
          ...await lateCollection(env, cfg.dueAt) });
        // A failed weekly firing uses the runner's one retry and checks freshness again.
        if (result.refused?.recovery) {
          throw new Error('Weekly DataForSEO collection could not start while outage recovery was running');
        }
        return unreadFails(result);
      },
    },
  },
  'ga4-realtime': { steps: { traffic: async (env, cfg) => {
    if (schedulePaused(cfg.storedConstants, 'ga4-realtime')) return { outcome: 'skipped', detail: 'Realtime traffic is paused' };
    const result = await runGa4Realtime(env);
    // Recorded asset failures have their own incident evidence. Keep the
    // failed firing when monitoring could not account for an asset.
    if (result.unrecordedFailure) throw new Error('Realtime traffic collection failed');
    return { ...result, operation: 'ga4-realtime' as const };
  } } },
  counters: {
    steps: {
      counters: (env, cfg) => runCountersScrape(env, { config: cfg.counters, configSources: cfg.configSources }),
      google: (env, cfg) =>
        runGoogleSignals(env, {
          laneRegister: cfg.laneRegister,
          osTimeZone: cfg.osTimeZone,
          configSources: cfg.configSources,
          scheduled: cfg.scheduled,
        }),
    },
  },
};

/** The refusal of an expression no scheduled job runs on. */
export class UnknownCronError extends Error {
  readonly code = 'unknown_cron' as const;
  constructor(readonly cron: string) {
    super(`No scheduled job runs on "${cron}".`);
    this.name = 'UnknownCronError';
  }
}

/**
 * Run the job `cron` names, every lane as a traced step. An expression no
 * scheduled job runs on is refused before anything runs, config included: a
 * mistyped `pnpm os:run-job`, or a trigger added without a job, fails by name
 * instead of running every collector and the notifier at an unplanned time.
 */
export async function runCron(cron: string, env: IngestEnv, trace?: WorkflowRecorder, trigger: 'event' | 'recovery' | 'manual' = 'recovery', dueAt?: string): Promise<void | ScheduledRunResult> {
  const job = ingestJobForCron(cron);
  const lanes = job ? JOB_LANES[job.id] : undefined;
  if (!lanes) throw new UnknownCronError(cron);
  if (job?.manualOnly && trigger !== 'manual') return { outcome: 'skipped', detail: 'This operation runs on request' };
  const step = <T>(id: string, fn: () => Promise<T>): Promise<T> => trace ? trace.run(id, fn, undefined, { cron, trigger, operation: id }) : fn();
  const loaded = trace ? await trace.run('config', async capture => {
    const configs = await readCollectorConfigs(env);
    capture.output({ sources: configs.sources });
    return configs;
  }, undefined, { cron, trigger, operation: 'config' }) : await readCollectorConfigs(env);
  const cfg = { ...runConfig(loaded), notificationRecovery: trigger !== 'event', scheduled: trigger !== 'manual', dueAt };
  if (trigger === 'manual' && job && !job.manualOnly && schedulePaused(cfg.storedConstants, job.id)) return { outcome: 'skipped', detail: 'Workflow is paused' };
  const answers: Record<string, unknown> = {};
  await settleWorkflowSteps(Object.entries(lanes.steps).map(([id, lane]) =>
    trace ? trace.run(id, async () => (answers[id] = await lane(env, cfg)), undefined, { cron, trigger, operation: id, configSources: cfg.configSources })
      : step(id, async () => (answers[id] = await lane(env, cfg)))));
  return lanes.answeredBy ? answers[lanes.answeredBy] as ScheduledRunResult : undefined;
}

// --- a scheduled fire, as the runners see it ---------------------------------

/** The one line a failed scheduled step writes to the service log. */
export interface ScheduledStepFailure {
  event: 'scheduled_step_failed';
  cron: string;
  /** The Workflows step that failed; null when the fire failed outside one. */
  step: string | null;
  code: string;
  message: string;
}

/**
 * The line a failed step leaves in the service log: the cron, the step, the
 * error's code and its message, redacted and bounded.
 */
export function scheduledStepFailure(cron: string, step: string | null, error: unknown): ScheduledStepFailure {
  const code = (error as { code?: unknown } | null)?.code;
  return {
    event: 'scheduled_step_failed',
    cron,
    step,
    code: typeof code === 'string' && code !== '' ? code : error instanceof Error ? error.name : 'unknown',
    message: redactLogText(error instanceof Error ? error.message : String(error)).slice(0, 500),
  };
}

/**
 * One scheduled fire from the runner (`runScheduled`, the local runner's RPC):
 * the dispatch above, traced step by step. A failed step's error goes to the
 * log once, from the step that failed; the answer the runner records carries
 * fixed summaries and bounded, redacted diagnostics rather than exception objects. An expression no job runs on answers
 * `refused: 'unknown_cron'`, with no step, and the runner door turns it away.
 */
export async function runScheduledCron(cron: string, env: IngestEnv, trigger: 'event' | 'recovery' | 'manual' = 'recovery', dueAt?: string): Promise<ScheduledRunResult> {
  const logged = new Set<unknown>();
  const log = (step: string | null, error: unknown) => {
    logged.add(error);
    console.error(JSON.stringify(scheduledStepFailure(cron, step, error)));
  };
  const trace = createWorkflowRecorder({ failed: log });
  try {
    const result = await runCron(cron, env, trace, trigger, dueAt);
    const archiveFailure = trace.steps.find(step => step.id === 'archives' && step.state === 'failed');
    if (archiveFailure) return { outcome: 'failed', detail: archiveFailure.summary ?? 'Archive reports failed.', steps: trace.steps };
    return { ...(result ?? { outcome: 'ran' as const, detail: 'Execution completed' }), steps: trace.steps };
  } catch (error) {
    if (!logged.has(error)) log(null, error);
    if (error instanceof UnknownCronError) {
      return { outcome: 'failed', detail: error.message, refused: error.code, steps: trace.steps };
    }
    return { outcome: 'failed', detail: 'A workflow step failed. Check service logs for details.', steps: trace.steps };
  }
}

// --- collect now -------------------------------------------------------------
//
// The connect panel's Start collecting: one job step, run now, for the sites
// the operator just confirmed, through the same seam every cron fire goes
// through, so it gets exactly what a scheduled run gets: the stored config,
// the job's saved schedule (a paused job is not run early), and the lane's own
// function with its egress gate, lease, budget gate and retry budget. Narrower
// than the job, never wider.

/** Is `job` saved as paused? The same reading the runner makes. */
function jobPaused(cfg: RunConfig, job: string): boolean {
  return schedulePaused(cfg.storedConstants, job);
}

/** Run `input.provider`'s collect-now step for `input.assets`. Never throws for
 * a refusal: every reason nothing ran is an answer the panel draws. */
export async function runCollectNow(
  env: IngestEnv,
  input: CollectNowInput,
  options: LaneNarrowing = {},
): Promise<CollectNowResult> {
  const provider = String(input.provider);
  const journeys = provider === 'ga4' && Array.isArray(input.families)
    && input.families.length === 1 && input.families[0] === 'journeys';
  const plan = journeys
    ? { job: SCHEDULED_JOBS.find((entry) => entry.id === 'signal-dumps')!, step: { step: 'journeys' } }
    : collectNowStep(provider);
  if (plan === null) return { ok: false, provider, error: 'not-supported' };
  const job = plan.job.id;
  if (!hostAllows(env, 'collect', provider)) {
    // A customer server buys DataForSEO reports only inside its approved schedule.
    return { ok: false, provider, error: provider === 'dataforseo' && hostAllows(env, 'connect', provider) ? 'not-supported' : 'not-approved', job };
  }
  const assets = [...new Set((Array.isArray(input.assets) ? input.assets : []).filter(
    (asset): asset is string => typeof asset === 'string' && asset !== '',
  ))];
  if (assets.length === 0) return { ok: false, provider, error: 'no-sites', job };
  const families = input.families === undefined || journeys ? undefined : namedDataForSeoFamilies(input.families);
  if (families === null || (families !== undefined && plan.step.step !== 'search')) {
    return { ok: false, provider, error: 'not-supported', job };
  }
  const cfg = runConfig(await readCollectorConfigs(env));
  if (jobPaused(cfg, job)) return { ok: false, provider, error: 'paused', job };
  if ((await resolveCredential(env, (journeys ? 'google' : provider) as IntegrationProviderId)).source === 'none') {
    return { ok: false, provider, error: 'not-connected', job };
  }
  const startedAt = new Date(options.nowMs ?? Date.now()).toISOString();
  // The run's own length, measured on the wall clock whatever `nowMs` says, so
  // the recorded firing's end never precedes its start.
  const clockAtStart = Date.now();
  const narrow: LaneNarrowing = {
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
  };
  let sites: CollectNowSite[];
  if (journeys) {
    const run = await runGa4JourneyDumps(env, {
      laneRegister: cfg.laneRegister, journeyConfig: cfg.journeyConfig, osTimeZone: cfg.osTimeZone,
      configSources: cfg.configSources, assets, ...narrow,
    });
    sites = [];
    for (const asset of assets) {
      const outcomes = run.outcomes.filter((outcome) => outcome.asset === asset);
      const unmeasured = outcomes.length > 0 && outcomes.every((outcome) => outcome.egressDown === true);
      const stored = outcomes.filter((outcome) => outcome.status !== 'error').length;
      sites.push({
        asset,
        outcome: unmeasured ? 'unmeasured' : outcomes.some((outcome) => outcome.status === 'error') ? 'failed' : stored > 0 ? 'collected' : 'skipped',
        code: outcomes.find((outcome) => outcome.errorCode !== null)?.errorCode ?? null,
        reports: stored,
      });
    }
  } else if (plan.step.step === 'bing') {
    const run = await bingLane(env, cfg, { ...narrow, assets });
    sites = run.outcomes.map((outcome) => ({
      asset: outcome.asset,
      outcome: outcome.egressDown ? 'unmeasured' : outcome.status === 'success' ? 'collected' : 'failed',
      code: outcome.errorCode,
    }));
  } else if (plan.step.step === 'search') {
    sites = [];
    const eligible: string[] = [];
    const today = dateInTimeZone(Date.parse(startedAt), cfg.osTimeZone);
    for (const asset of assets) {
      // The collector's own membership rule, asked per asset as
      // `POST /api/signal-collect` asks it; a declined site is skipped as the
      // sweep skips it, and so is a site without every named family.
      const [candidate] = await dataForSeoCandidates(env.STORE, asset);
      if (!candidate || laneDeclined(asset, 'dataforseo', cfg.laneRegister)) continue;
      if (families) {
        const due = await competitorReportsDue(env, [dataForSeoTarget(candidate, undefined, cfg.laneRegister)], startedAt.slice(0, 10), cfg.recoveryFollows);
        const owned = dataForSeoFamiliesFor(asset, today, cfg.serpPanelConfig, families);
        if (!families.every((family) => owned.includes(family) && due(asset, family) !== 'not-due')) continue;
        if (families.some((family) => due(asset, family) === 'unknown')) {
          sites.push({ asset, outcome: 'failed', code: LOCAL_STORE_FAILED });
          continue;
        }
      }
      eligible.push(asset);
    }
    // A named-family press is priced before it runs: it starts only when the
    // budget gate would let every family it names through, so a press over the
    // cap buys nothing and leaves no failed report behind.
    if (families && eligible.length > 0) {
      const reserveUsd = eligible.flatMap((asset) => families.map((family) => dataForSeoReserveUsd(asset, family, today, cfg.serpPanelConfig, 'live')))
        .reduce((sum, usd) => sum + usd, 0);
      if (!await canReserveDataForSeo(env.STORE, Date.parse(startedAt), reserveUsd, cfg.dataForSeoMonthlyCapUsd)) {
        return { ok: false, provider, error: 'over-cap', job };
      }
    }
    for (const asset of eligible) {
      const run = await searchLane(env, cfg, { ...narrow, scope: families ? { asset, families } : { asset } });
      if (run.refused) {
        // Another run holds the lane: nothing was bought yet, so say so rather
        // than queue a second paid run behind it.
        if (sites.length === 0) return { ok: false, provider, error: 'in-flight', job };
        sites.push({ asset, outcome: 'skipped', code: 'in-flight' });
        continue;
      }
      const unmeasured = run.outcomes.length > 0 && run.outcomes.every((outcome) => outcome.egressDown === true);
      const stored = run.succeeded + run.unchanged;
      sites.push({
        asset,
        outcome: unmeasured ? 'unmeasured' : run.failed > 0 && stored === 0 ? 'failed' : stored > 0 ? 'collected' : 'skipped',
        code: run.outcomes.find((outcome) => outcome.errorCode !== null)?.errorCode ?? null,
        reports: stored,
        costUsd: run.costUsd,
      });
    }
  } else if (plan.step.step === 'clarity') {
    // Clarity: each site's export spends one of its ten daily calls, which is
    // why the panel asks for it with an explicit Run now.
    const run = await runClarityDumps(env, { laneRegister: cfg.laneRegister, assets, ...narrow });
    sites = run.outcomes.map((outcome) => ({
      asset: outcome.asset,
      outcome: outcome.egressDown ? 'unmeasured' : outcome.status === 'error' ? 'failed' : 'collected',
      code: outcome.errorCode,
    }));
  } else if (plan.step.step === 'crux') {
    // Page speed: the daily job's own read, narrowed to the named sites.
    const run = await runCruxVitals(env, { laneRegister: cfg.laneRegister, assets, ...narrow });
    sites = run.outcomes.map((outcome) => ({
      asset: outcome.asset,
      outcome: outcome.status === 'unmeasured' ? 'unmeasured' : outcome.status === 'failed' ? 'failed' : 'collected',
      code: outcome.errorCode,
    }));
  } else if (plan.step.step === 'product') {
    // PostHog: scoped to one site at a time; its own lease turns a press away
    // while a run holds the site.
    sites = [];
    for (const asset of assets) {
      if (laneDeclined(asset, 'posthog', cfg.laneRegister)) continue;
      const run = await runPosthogDumps(env, { laneRegister: cfg.laneRegister, configSources: cfg.configSources, scope: { asset }, ...narrow });
      const busy = run.skipped.find((skip) => skip.asset === asset && skip.reason === 'in-flight');
      if (busy) {
        if (sites.length === 0 && assets.length === 1) return { ok: false, provider, error: 'in-flight', job };
        sites.push({ asset, outcome: 'skipped', code: 'in-flight' });
        continue;
      }
      const measured = run.outcomes.filter((outcome) => outcome.asset === asset);
      const unmeasured = measured.length > 0 && measured.every((outcome) => outcome.egressDown === true);
      const stored = measured.filter((outcome) => outcome.status !== 'error').length;
      const skip = run.skipped.find((entry) => entry.asset === asset && entry.family === null);
      sites.push({
        asset,
        outcome: unmeasured ? 'unmeasured' : stored > 0 ? 'collected' : measured.length > 0 ? 'failed' : 'skipped',
        code: measured.find((outcome) => outcome.errorCode !== null)?.errorCode ?? skip?.reason ?? null,
      });
    }
  } else if (plan.step.step === 'google') {
    // Google: the same call the cron makes, narrowed to the named sites. A site
    // is collected when any of its lanes stored a result.
    const run = await runGoogleSignals(env, {
      laneRegister: cfg.laneRegister, osTimeZone: cfg.osTimeZone, configSources: cfg.configSources, assets, ...narrow,
    });
    sites = [];
    for (const asset of assets) {
      const outcomes = run.outcomes.filter((outcome) => outcome.asset === asset);
      const deferred = run.deferred.find((entry) => entry.asset === asset);
      if (outcomes.length === 0) {
        if (deferred) sites.push({ asset, outcome: 'skipped', code: deferred.reason });
        continue;
      }
      const unmeasured = outcomes.every((outcome) => outcome.egressDown === true);
      const failed = outcomes.find((outcome) => outcome.status === 'error');
      sites.push({
        asset,
        outcome: unmeasured ? 'unmeasured' : outcomes.some((outcome) => outcome.status === 'success') ? 'collected' : 'failed',
        code: failed?.errorCode ?? deferred?.reason ?? null,
      });
    }
  } else if (plan.step.step === 'adsense-revenue') {
    const run = await runAdSenseRevenue(env, { laneRegister: cfg.laneRegister, assets, ...narrow });
    if (run.databaseUpdateRequired) return { ok: false, provider, job, error: 'database-update-required' };
    sites = run.sites;
  } else if (plan.step.step === 'revenue') {
    // Mediavine: run now for each named site through the one Mediavine lease.
    // A site whose row says Not using is not synced; the sync refuses it too.
    sites = [];
    for (const asset of assets) {
      if (laneDeclined(asset, 'ad-network', cfg.laneRegister)) continue;
      const run = await syncMediavine(env, { asset }, narrow);
      if (!run.ok && run.outcome === 'skipped') {
        if (sites.length === 0 && assets.length === 1) return { ok: false, provider, error: 'in-flight', job };
        sites.push({ asset, outcome: 'skipped', code: 'in-flight' });
        continue;
      }
      // Mediavine answering without yesterday's figure is no provider failure:
      // nothing is due to store yet, and the hourly retry asks again.
      if (!run.ok && run.unfinished) {
        sites.push({ asset, outcome: 'skipped', code: 'unpublished' });
        continue;
      }
      sites.push({
        asset,
        outcome: run.ok ? (run.outcome === 'ran' ? 'collected' : 'skipped') : 'failed',
        code: run.ok ? null : 'provider',
      });
    }
  } else {
    // A step declared in scheduled-jobs.mts that this dispatch cannot run is a
    // catalog change nobody finished.
    return { ok: false, provider, error: 'not-supported', job };
  }
  if (sites.length === 0) return { ok: false, provider, error: 'no-sites', job };
  // In its job's run history, marked Manual. A refusal above ran nothing and
  // records nothing.
  await recordManualRun(env, {
    job: jobRunName(plan.job),
    startedAt,
    finishedAt: new Date(Date.parse(startedAt) + (Date.now() - clockAtStart)).toISOString(),
    outcome: manualRunOutcome(sites),
  }, options.nowMs);
  return { ok: true, provider, job, startedAt, finishedAt: new Date().toISOString(), sites };
}

// --- read a site's icons now ---------------------------------------------------
//
// A site's Settings tab, Read again: the daily job's icons step, run now for
// that one site through the same function, egress gate and store write, and
// refused while that job is paused. Narrower than the job, never wider: a site
// the job does not read (no domain, retired, the System) is refused.

/** The job whose icons step a Read again runs. */
const SITE_ICONS_JOB = 'hygiene';

/** Read `input.asset`'s icons now. Never throws for a refusal. */
export async function runSiteIconsNow(
  env: IngestEnv,
  input: SiteIconsReadInput,
  options: LaneNarrowing = {},
): Promise<SiteIconsReadResult> {
  const asset = String(input.asset);
  const cfg = runConfig(await readCollectorConfigs(env));
  if (jobPaused(cfg, SITE_ICONS_JOB)) return { ok: false, asset, error: 'paused' };
  const target = (await eligibleAssets(env)).find((site) => site.asset === asset);
  if (!target) return { ok: false, asset, error: 'no-site' };
  const startedAt = new Date(options.nowMs ?? Date.now()).toISOString();
  const clockAtStart = Date.now();
  // The read is stored at the press's own instant, so the answer's `readAt`
  // is the stored row's.
  const run = await runSiteIcons(env, {
    assets: [target],
    nowMs: Date.parse(startedAt),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
  if (run.skipped === 'not-migrated') return { ok: false, asset, error: 'not-migrated' };
  const read = run.reads.find((entry) => entry.asset === asset);
  if (!read) return { ok: false, asset, error: 'failed' };
  const job = SCHEDULED_JOBS.find((entry) => entry.id === SITE_ICONS_JOB)!;
  await recordManualRun(env, {
    job: jobRunName(job),
    startedAt,
    finishedAt: new Date(Date.parse(startedAt) + (Date.now() - clockAtStart)).toISOString(),
    outcome: read.outcome === 'unmeasured' ? 'skipped' : 'ran',
  }, options.nowMs);
  return { ok: true, asset, readAt: startedAt, outcome: read.outcome, light: read.light, dark: read.dark };
}

/** The families a press names, each once and each one DataForSEO collects, or
 * null when the list names nothing or something else. */
function namedDataForSeoFamilies(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  if (!value.every((family): family is string => typeof family === 'string' && DATAFORSEO_REPORTS.includes(family))) return null;
  return [...new Set(value)];
}

/** A press's sites as one firing's outcome, in the runner's vocabulary: it ran
 * when any site was collected, failed when none was and one failed, and was
 * skipped when nothing could be measured or asked. */
export function manualRunOutcome(sites: readonly CollectNowSite[]): JobRunOutcome {
  if (sites.some((site) => site.outcome === 'collected')) return 'ran';
  if (sites.some((site) => site.outcome === 'failed')) return 'failed';
  return 'skipped';
}
