import { useQuery } from "@tanstack/react-query";
import { useDemoReadonly, useTowerApi } from "@/lib/browser-context";

/** The version the server runs. An open page asks again every minute, so it
 * names the new version after an update without a reload. The public demo never asks. */
export function useRunningVersion() {
  const { fetchRunningVersion } = useTowerApi();
  const enabled = !useDemoReadonly();
  return useQuery({
    queryKey: ["running-version"],
    queryFn: ({ signal }) => fetchRunningVersion(signal),
    enabled,
    refetchInterval: 60_000,
    staleTime: 30_000,
    retry: false,
  });
}
