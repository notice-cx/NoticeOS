import { OS_TIME_ZONE, savedOsTimeZone } from '@noticeos/contract';
import { TOWER_CONFIG_FILES } from '@noticeos/contract/configuration';
import constants from '../../../config/constants.json' with { type: 'json' };
import defaults from '../../../config/integrations.json' with { type: 'json' };
import { operatorRevenueClock, revenueCalendarDate, revenueWindowDays } from '../../../apps/tower/shared/daily-revenue.js';
import type { IntegrationsConfig } from '../../../apps/tower/shared/integrations.js';
import { isReady, monthRevenue } from '../../../apps/tower/shared/month-revenue.js';
import { shiftRevenueDate } from '../../../apps/tower/shared/revenue-projection.js';
import { readSites } from '../../../apps/tower/worker/asset-registry.js';
import { resolveMatrixSettings } from '../../../apps/tower/worker/config-source.js';
import { loadRevenueHistories } from '../../../apps/tower/worker/daily-revenue.js';
import { loadWallAssetRevenue } from '../../../apps/tower/worker/wall-asset-revenue.js';
import { loadWallLedger } from '../../../apps/tower/worker/wall-ledger.js';
import { getConfigDocuments } from './config-store.js';

/** The Wall's projections, with each reported site's daily revenue by source
 * back to the start of the report's month and the same weekday before it. */
export async function loadDiscordRevenueForecast(env: IngestEnv, now: Date, reports: readonly { asset: string; date: string }[]) {
  const reads = await getConfigDocuments(env, [TOWER_CONFIG_FILES.constants, TOWER_CONFIG_FILES.integrations], { fresh: true });
  const stored = new Map(reads.filter(read => read.source === 'store').map(read => [read.file, read.body]));
  const osTimeZone = savedOsTimeZone(stored.get(TOWER_CONFIG_FILES.constants), OS_TIME_ZONE);
  const { integrations } = resolveMatrixSettings(stored, {
    monthlyCaps: { dataUsd: constants.monthly_caps.data_usd }, integrations: defaults as IntegrationsConfig,
    pullConfig: [], serpPanel: { assets: {} },
  });
  const today = revenueCalendarDate(now, osTimeZone);
  const period = today.slice(0, 7);
  const [ledger, sites] = await Promise.all([loadWallLedger(env.STORE, period, osTimeZone), readSites(env.STORE)]);
  const from = reports.flatMap(({ date }) => [`${date.slice(0, 7)}-01`, shiftRevenueDate(date, -7)]).sort()[0] ?? today;
  const [assets, histories] = await Promise.all([
    loadWallAssetRevenue(env.STORE, ledger, sites.filter(site => site.isOs !== 1).map(site => site.id), {
      now, osTimeZone, integrations,
    }),
    loadRevenueHistories(env.STORE, {
      now, days: revenueWindowDays(from, today), fallback: operatorRevenueClock(osTimeZone),
      assets: [...new Set(reports.map(report => report.asset))], includeSourceDays: true,
    }).catch(() => null), // The projections stand without the breakdown by source.
  ]);
  // Any reconciled row behind the Wall's net trend already clears firstRun.
  const month = monthRevenue({ ...ledger.portfolio, netTrend: [] }, [...assets.values()]);
  return {
    period: month?.period ?? period,
    total: month?.pace?.projected ?? null,
    byAsset: new Map([...assets].flatMap(([id, { revenueProjection, revenueProjectionSources }]) => {
      if (!isReady(revenueProjection)) return [];
      // The traffic forecast leaves out receipts such as Stripe's. Add the
      // month's receipts so far, as the portfolio total does.
      const receipts = (revenueProjectionSources ?? []).filter(source => source.includedInProjection === false)
        .flatMap(source => source.days).filter(day => day.date.startsWith(revenueProjection.period));
      return [[id, {
        period: revenueProjection.period,
        projectedMinor: receipts.reduce((sum, day) => sum + day.amountMinor, revenueProjection.projectedMinor),
      }] as const];
    })),
    /** Null when the sources could not be read. */
    sourcesByAsset: histories && new Map([...histories].map(([id, history]) => [id, history.bySource])),
  };
}

export type DiscordRevenueForecast = Awaited<ReturnType<typeof loadDiscordRevenueForecast>>;
