// The Tower's share of a scheduled tick: the steps that must count with the
// Tower's own models so the recorded number matches the screen (the ingest
// build cannot import them). Called by a deployed Tower's `scheduled()` and by
// the local runner through runner-route.ts, as one run of the job.

import type { WorkflowStepRun } from "@noticeos/contract";
import { assetDisplayName } from '@noticeos/contract/asset-name';
import type { WorkspaceStore } from "@noticeos/postgres";
import { redactLogText } from "../../../scripts/os-log.mjs";
import { SCHEDULED_JOBS } from "../../../scripts/scheduled-jobs.mjs";
import { createWorkflowRecorder, stepResult, type WorkflowDiagnosticCapture } from "../../../scripts/workflow-trace.mjs";
import { type IntegrationHealthIngest, recordTodaysConnectionCounts } from "./connection-status-daily";
import { type IntegrationsSettings, integrationsDeps, recordTodaysSourceHistory } from "./integrations-payload";
import type { TowerConfig } from './config-source';
import type { PortfolioBriefIngest } from './portfolio-brief-route';
import { recordBriefChanges } from './product-brief';
import { buildWallPayload } from './wall-payload';
import { listedAssets } from './asset-registry';
import { buildWorkPayload } from './work-payload';
import { loadRevenueHistories } from './daily-revenue';
import { operatorRevenueClock } from '../shared/daily-revenue';
import { buildPortfolioBriefEvidence } from './portfolio-brief-evidence';
import { loadPortfolioBriefReadings } from './portfolio-brief-readings';
import { loadPortfolioBriefAcquisition } from './portfolio-brief-acquisition';
import { packPortfolioBriefContext } from './portfolio-brief-context';
import { PORTFOLIO_BRIEF_FRESHNESS_MS, portfolioBriefRunOutcome, type PortfolioBriefEvidence } from '@noticeos/contract/portfolio-brief';

/** The hourly tick's expression: the Data freshness checks job's dispatch key,
 * which the runner fires whatever time the operator saved for it. */
export const HOURLY_TICK: string = SCHEDULED_JOBS.find((job) => job.id === "freshness")!.cron;
export const BRIEFING_TICK: string = SCHEDULED_JOBS.find((job) => job.id === 'portfolio-brief')!.cron;

/** What a briefing reads: the selected sites' Wall, work, revenue and readings
 * as of `at`, packed to the model's budget, or why there is nothing to read. */
export async function portfolioBriefEvidence(store: WorkspaceStore, cfg: TowerConfig, at: Date, hideBackups = false): Promise<{ evidence: PortfolioBriefEvidence } | { skipped: string }> {
  const reviewAssetIds = cfg.portfolioReviewAssetIds ?? null;
  if (reviewAssetIds?.length === 0) return { skipped: 'No products are selected for AI portfolio review' };
  const selected = reviewAssetIds === null ? null : new Set(reviewAssetIds);
  const [wall, work, inventory] = await Promise.all([
    buildWallPayload(store, { now: at, hideBackups, constants: cfg.monthlyCaps, integrations: cfg.integrations, assetListSaved: cfg.assetListSaved, pullConfig: cfg.pullConfig,
      dashboard: cfg.dashboard, serpPanel: cfg.serpPanel, osTimeZone: cfg.osTimeZone, noNightlyReport: cfg.noNightlyReport, counters: cfg.counters, schedules: cfg.schedules }),
    buildWorkPayload(store, { now: at, projects: cfg.beads.spokes.filter(project => selected === null || selected.has(project.asset)), timeZone: cfg.osTimeZone }),
    listedAssets(store, cfg, 'asset_id'),
  ]);
  const assets = inventory.filter(asset => selected === null || selected.has(asset.id))
    .map(asset => ({ id: asset.id, displayName: assetDisplayName(asset.isOs, asset.displayName) }));
  if (reviewAssetIds !== null && assets.length === 0) return { skipped: 'No selected products are available for AI portfolio review' };
  const assetIds = assets.map(asset => asset.id);
  const [revenueByAsset, readings, acquisition] = await Promise.all([
    loadRevenueHistories(store, { now: at, days: 28, fallback: operatorRevenueClock(cfg.osTimeZone), assets: assetIds }),
    loadPortfolioBriefReadings(store, { now: at, assets, timeZone: cfg.osTimeZone, reviewAssetIds }),
    loadPortfolioBriefAcquisition(store, { now: at, assets }),
  ]);
  const base = buildPortfolioBriefEvidence(wall, work, { now: at, revenueByAsset, reviewAssetIds });
  return { evidence: packPortfolioBriefContext({ ...base, facts: [...base.facts, ...readings.facts, ...acquisition.facts],
    insightEvidenceIds: [...base.insightEvidenceIds, ...readings.insightEvidenceIds, ...acquisition.insightEvidenceIds] }) };
}

export interface TowerCronEnv {
  STORE: WorkspaceStore;
  INGEST: IntegrationHealthIngest;
  /** Resolved as a request resolves them, so the matrix matches the page. */
  config: () => Promise<IntegrationsSettings>;
  briefing?: { ingest: PortfolioBriefIngest; config: () => Promise<TowerConfig> };
}

/**
 * Run the Tower's steps for `cron`, traced. Never throws: a failed step is in
 * the trace, its error in the service log, and the other steps and the
 * ingest's steps of the same tick stand. An expression with no Tower step
 * returns no steps.
 */
export async function runTowerCron(cron: string, env: TowerCronEnv, now: () => Date = () => new Date(), trigger?: 'event' | 'recovery' | 'manual'): Promise<WorkflowStepRun[]> {
  if (cron !== HOURLY_TICK && cron !== BRIEFING_TICK) return [];
  if (cron === BRIEFING_TICK && trigger !== 'manual') return [];
  const trace = createWorkflowRecorder({
    failed: (step, error) => console.error(JSON.stringify({
      event: "scheduled_step_failed", cron, step,
      message: redactLogText(error instanceof Error ? error.message : String(error)).slice(0, 500),
    })),
  });
  const step = async (id: string, run: (capture: WorkflowDiagnosticCapture) => Promise<unknown>) => {
    try {
      await trace.run(id, run, result => {
        if (id === 'portfolio-brief' && typeof result === 'string') return { state: 'skipped', summary: result };
        const verdict = stepResult(result);
        if (verdict.state === 'failed') console.error(JSON.stringify({ event: 'scheduled_step_failed', cron, step: id, message: verdict.summary }));
        return verdict;
      }, { cron, trigger: trigger ?? 'schedule' });
    } catch {
      // Recorded as a failed step above; the next step still runs.
    }
  };
  if (cron === BRIEFING_TICK) {
    await step('portfolio-brief', async capture => {
      if (!env.briefing?.ingest.refreshPortfolioBrief || !env.briefing.ingest.portfolioBrief) return 'Briefing generation is unavailable';
      const state = await env.briefing.ingest.portfolioBrief();
      if (state.state === 'disconnected') return 'Connect a model provider before generating a briefing';
      if (state.state === 'unsupported') return 'Briefing generation is unavailable';
      const gathered = await portfolioBriefEvidence(env.STORE, await env.briefing.config(), now());
      if ('skipped' in gathered) return gathered.skipped;
      const { evidence } = gathered;
      capture.input({ evidence, freshnessMs: PORTFOLIO_BRIEF_FRESHNESS_MS });
      const result = await env.briefing.ingest.refreshPortfolioBrief(evidence, PORTFOLIO_BRIEF_FRESHNESS_MS);
      if (result.diagnostics) capture.adopt(result.diagnostics);
      return portfolioBriefRunOutcome(state, result, evidence, trigger === 'manual') ?? undefined;
    });
  } else {
    await step("connection-counts", capture => {
      const at = now();
      capture.input({ now: at });
      return recordTodaysConnectionCounts(env.INGEST, env.STORE, at);
    });
    await step("source-history", async capture => {
      const deps = integrationsDeps(await env.config(), now());
      capture.input({ now: deps.now, assets: Object.keys(deps.integrations.assets).sort() });
      return recordTodaysSourceHistory(env.STORE, deps);
    });
    await step("product-briefs", capture => {
      const at = now();
      capture.input({ now: at });
      return recordBriefChanges(env.STORE, at);
    });
  }
  return trace.steps;
}
