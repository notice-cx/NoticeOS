import { useChangesPushed, useTowerApi } from '@/lib/browser-context';
import { workspaceReadDenied } from '@/lib/api';
import { AppReleaseError } from '@/lib/app-release';
import { useQuery } from "@tanstack/react-query";
import { HOSTED_WALL_REFRESH_MS } from "@shared/wall";
import { datedWork, WORK_READ_MS, type WorkAnswer } from "@/lib/work-age";

/**
 * Polling read for the work board (desk-only). Faster than the Wall's 60s
 * because the supply behind it moves faster: the runner photographs the task
 * hub every minute, so a 30s poll keeps the board within one snapshot of the
 * truth without ever being the reason it is stale. The last-good payload is
 * kept on a failed poll, so the board ages its age chip rather than blanking.
 * While the change stream delivers it, it is read only when it changed.
 * Passive surfaces read on entry, return or task actions, and with the rest of
 * a hosted report while they are visible. A late answer is read again soon,
 * once Ntasks has had time to answer the server.
 *
 * `enabled: false` where the surface asking draws nothing without a task source
 * connected, so an installation with none never polls for a board.
 */
export function useWork({ enabled = true, watch = true }: { enabled?: boolean; watch?: boolean } = {}) {
  const { fetchWork } = useTowerApi();
  const pushed = useChangesPushed();
  const query = useQuery<WorkAnswer>({
    queryKey: ["work"],
    queryFn: async ({ client, queryKey, signal }) => datedWork(await fetchWork(signal), client.getQueryData<WorkAnswer>(queryKey)),
    refetchInterval: ({ state }) => pushed ? false : watch || state.data?.lateSince ? WORK_READ_MS : HOSTED_WALL_REFRESH_MS,
    refetchIntervalInBackground: false,
    staleTime: 15_000,
    enabled,
    ...(watch ? {} : {
      // The embedded task page owns its own cache. A quick return after
      // answering can still be inside this query's normal freshness window.
      refetchOnMount: 'always' as const,
      refetchOnWindowFocus: 'always' as const,
      retry: (count: number, error: Error) => !(error instanceof AppReleaseError) && !workspaceReadDenied(error) && count < 1,
    }),
  });
  return !watch && workspaceReadDenied(query.error) ? { ...query, data: undefined } : query;
}
