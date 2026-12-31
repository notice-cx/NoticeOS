import { OS_TIME_ZONE, savedOsTimeZone } from '@noticeos/contract';
import { workspaceProfile } from '../../../scripts/product-env.mts';
import { SCHEDULED_JOBS, scheduleFor, type ScheduleOverrides } from '../../../scripts/scheduled-jobs.mts';
import { isCustomerDataForSeoJob, type CustomerDataForSeoApproval, type CustomerDataForSeoJob } from '../../../scripts/customer-collection-policy.mts';
import { readCollectorConfigs, schedulePaused } from './config-store.js';
import { dataForSeoMonthlyCap, runDataForSeoDumps, runDataForSeoRecovery, type DataForSeoCollection, type DataForSeoDumpsOptions, type SerpPanelConfig } from './dataforseo-dumps.js';
import type { LaneRegister } from './lane-mapping.js';

/** Called by the private paid scheduling binding after its workspace grant. */
export async function runCustomerDataForSeo(env: IngestEnv, input: {
  job: CustomerDataForSeoJob;
  approval: CustomerDataForSeoApproval;
  collection?: DataForSeoCollection;
  signal: AbortSignal;
  authorizePurchase: () => Promise<void>;
}, { fetchImpl = fetch, nowMs, serpPanelDelivery }: Pick<DataForSeoDumpsOptions, 'fetchImpl' | 'nowMs' | 'serpPanelDelivery'> = {}) {
  const { job, approval, signal } = input;
  const { assets, approvedMonthlyCapUsd } = approval;
  if (workspaceProfile(env) !== 'hosted' || !isCustomerDataForSeoJob(job)
    || approval.workspaceId !== await env.STORE.workspaceId() || !(job === 'dataforseo' ? approval.weekly : approval.recovery)
    || assets.length === 0 || !Number.isFinite(approvedMonthlyCapUsd) || approvedMonthlyCapUsd <= 0) {
    throw new Error('Paid DataForSEO schedule is unavailable.');
  }
  signal.throwIfAborted();
  const { documents, sources, storedConstants } = await readCollectorConfigs(env, ['config/constants.json', 'config/integrations.json', 'config/serp-panel.json']);
  const saved = dataForSeoMonthlyCap(storedConstants, 0);
  if (!Number.isFinite(saved) || saved <= 0) throw new Error('Save a positive monthly data cap before scheduling paid DataForSEO.');
  const options = {
    fetchImpl, nowMs, serpPanelDelivery, signal, scheduledAssets: new Map(assets.map(({ asset, families }) => [asset, families])),
    approvedCredential: approval, authorizePurchase: input.authorizePurchase, fenceUnsettled: true as const, collection: input.collection,
    weeklySchedule: scheduleFor(SCHEDULED_JOBS.find(({ id }) => id === 'dataforseo')!, (storedConstants as { schedules?: ScheduleOverrides } | null)?.schedules, true),
    recoveryFollows: approval.recovery && !schedulePaused(storedConstants, 'dataforseo-recovery'),
    monthlyCapUsd: Math.min(approvedMonthlyCapUsd, saved), configSources: sources,
    laneRegister: documents['config/integrations.json'] as LaneRegister | undefined,
    serpPanelConfig: documents['config/serp-panel.json'] as SerpPanelConfig | undefined,
    osTimeZone: savedOsTimeZone(documents['config/constants.json'], OS_TIME_ZONE),
  };
  return job === 'dataforseo-recovery' ? runDataForSeoRecovery(env, options) : runDataForSeoDumps(env, options);
}
