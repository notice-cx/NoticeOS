/** The two integration status reads. These dependencies cannot call providers
 * or mutate credentials; server composition supplies already admitted readers. */
import type { WorkspaceStore } from '@noticeos/postgres';
import type { CredentialStoreState } from '@noticeos/contract';
import type { TowerConfig } from './config-source';
import { handleIntegrationProvidersRequest } from './integrations-route';
import { handleIntegrationHealthRequest } from './connection-status-daily';
import { loadProviderMeter } from './metered-spend';

/** The credential summaries without what each prepaid account holds. */
function withoutBalances(state: CredentialStoreState): CredentialStoreState {
  return { ...state, summaries: state.summaries.map(summary => {
    if (!summary.metadata) return summary;
    const { balance: _balance, ...metadata } = summary.metadata;
    return { ...summary, metadata };
  }) };
}

export async function handleIntegrationSummaryRead(request: Request, {
  store, config, ingest, now, balances, backupPreview, requireSavedCap,
}: {
  store: WorkspaceStore;
  config: () => Promise<TowerConfig>;
  ingest: { listCredentialSummaries(): Promise<CredentialStoreState>; integrationHealth(): Promise<unknown> };
  now: Date;
  /** The reader holds `balances.read`. Left out, no account credit is sent. */
  balances?: boolean;
  backupPreview?: boolean;
  requireSavedCap?: boolean;
}): Promise<Response | null> {
  if (request.method !== 'GET') return null;
  const pathname = new URL(request.url).pathname;
  if (pathname === '/api/integrations/health') {
    return handleIntegrationHealthRequest(request, ingest, store, now);
  }
  if (pathname === '/api/integrations/providers') {
    const cfg = await config();
    const summaries = balances === true ? ingest
      : { listCredentialSummaries: async () => withoutBalances(await ingest.listCredentialSummaries()) };
    return handleIntegrationProvidersRequest(request, summaries, cfg.integrations, now,
      (meter, at) => loadProviderMeter(store, meter, at, cfg.monthlyCaps.dataUsd, { backupPreview, requireSavedCap }));
  }
  return null;
}
