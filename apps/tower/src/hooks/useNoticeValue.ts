import { useQuery } from "@tanstack/react-query";
import { useTowerApi } from "@/lib/browser-context";

/** Read when its panel opens. A failed read is said to have failed and never
 * retried in silence: the panel has its own Try again. */
export function useNoticeValue(period: string) {
  const { fetchNoticeValue } = useTowerApi();
  return useQuery({
    queryKey: ["financials", "notice", period],
    queryFn: ({ signal }) => fetchNoticeValue(period, signal),
    staleTime: 120_000,
    retry: false,
  });
}

/** One run's cost, read when somebody asks for it. */
export function useNoticeRun(run: string) {
  const { fetchNoticeRun } = useTowerApi();
  return useQuery({
    queryKey: ["financials", "run", run],
    queryFn: ({ signal }) => fetchNoticeRun(run, signal),
    retry: false,
  });
}
