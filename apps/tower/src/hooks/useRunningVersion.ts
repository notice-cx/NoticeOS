import { useQuery } from "@tanstack/react-query";
import { ApiError } from "@/lib/api";
import { useAppReleaseState, useDemoReadonly, useTowerApi } from "@/lib/browser-context";
import type { RunningVersionState } from "@/lib/running-version";

/** The version the server runs. An open page asks again every minute, so it
 * follows an update that leaves the app itself unchanged. After any other
 * update the server answers only a page loaded again, and the last answer may
 * name the version before it, so it is not shown. It stays while the server
 * does not answer at all, as in a restart. The public demo never asks. */
export function useRunningVersion(): RunningVersionState {
  const { fetchRunningVersion } = useTowerApi();
  const release = useAppReleaseState();
  const enabled = !useDemoReadonly();
  const { data, error } = useQuery({
    queryKey: ["running-version"],
    queryFn: ({ signal }) => fetchRunningVersion(signal),
    enabled,
    refetchInterval: 60_000,
    staleTime: 30_000,
    retry: false,
  });
  if (!enabled) return { kind: "waiting" };
  if (release === "changed") return { kind: "updated" };
  if (release === "unavailable") return { kind: "stopped" };
  if (error instanceof ApiError) return { kind: "unreadable" };
  if (data) return { kind: "running", version: data.version };
  return { kind: error ? "unreadable" : "waiting" };
}
