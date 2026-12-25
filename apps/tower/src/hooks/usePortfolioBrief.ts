import { useIsMutating, useQuery, useQueryClient } from '@tanstack/react-query';
import { useBrowserRuntime, useOwnerMutation } from '@/lib/browser-context';
import { demoViewer } from '@shared/demo-viewer';

/** Reads the saved briefing; polling never invokes the model. A customer
 * server answers a refresh once the run has started, and the next read shows
 * the briefing the model wrote. The local demo refuses this read, so it asks
 * nothing there; a hosted demo answers it. */
export function usePortfolioBrief() {
  const { api: { fetchPortfolioBrief, runLocalJob } } = useBrowserRuntime();
  const client = useQueryClient();
  const refreshing = useIsMutating({ mutationKey: ['portfolio-brief-refresh'] });
  const refresh = useOwnerMutation({
    mutationKey: ['portfolio-brief-refresh'],
    mutationFn: () => runLocalJob('portfolio-brief'),
    onSettled: () => Promise.all([
      client.invalidateQueries({ queryKey: ['portfolio-brief'] }),
      client.invalidateQueries({ queryKey: ['workflows'] }),
    ]),
    retry: false,
  });
  const read = useQuery({
    queryKey: ['portfolio-brief'],
    enabled: demoViewer() === null,
    queryFn: ({ signal }) => fetchPortfolioBrief(signal),
    staleTime: 60_000,
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
    retry: 1,
  });
  return { ...read, refresh: () => { if (client.isMutating({ mutationKey: ['portfolio-brief-refresh'] }) === 0) refresh.mutate(); }, isRefreshing: refreshing > 0,
    refreshError: refresh.isError ? refresh.error.message : refresh.data?.outcome === 'failed' ? refresh.data.detail ?? 'The refresh failed.' : null,
    refreshNotice: refresh.data?.outcome === 'skipped' ? refresh.data.detail ?? 'The refresh was skipped.'
      : refresh.data?.outcome === 'running' || refresh.data?.outcome === 'waiting' ? 'The model is writing a new briefing. It appears here when it is ready.' : null };
}
