import { useQuery } from "@tanstack/react-query";
import type { WeeklyPlan } from "@shared/weekly-plan";
import type { WorkPayload } from "@shared/work";
import { useBrowserRuntime } from "@/lib/browser-context";

/** The workspace's saved plan, from the task board the page already reads. It
 * asks for nothing itself. */
export function useWeeklyPlan(): WeeklyPlan | undefined {
  const { api, queries } = useBrowserRuntime();
  return useQuery<WorkPayload>({ queryKey: ["work"], queryFn: ({ signal }) => api.fetchWork(signal), enabled: false }, queries).data?.weeklyPlan;
}
