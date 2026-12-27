import { useQueries, useQueryClient } from "@tanstack/react-query";
import { activeChoices, placeChanges, type PlanPlace, type TaskNext, type WeeklyPlan } from "@shared/weekly-plan";
import { taskWritesAvailable } from "@shared/tasks";
import { useTasksLiveRead } from "@/hooks/useTasks";
import { useTaskService } from "@/hooks/useTaskService";
import { useBrowserRuntime, useOwnerMutation } from "@/lib/browser-context";
import { mappedTaskProject } from "@/lib/product-task-links";
import { randomId } from "@/lib/uuid";

/** `kept`: in Next, but not through this plan. `out`: open and not in Next. */
export type PlaceState = "next" | "kept" | "started" | "closed" | "out" | "unread";

export interface AgentsNext {
  /** Ntasks has not said yet what it can do. A choice saved now would not reach agents. */
  checking: boolean;
  /** Why a choice cannot reach agents' Next from here, or null when it can. */
  reason: string | null;
  /** What Ntasks says about each place now, by its source. */
  states: ReadonlyMap<string, PlaceState>;
  /** Next still holds these from a choice that was changed. */
  leftover: PlanPlace[];
  busy: boolean;
  failed: string | null;
  put(place: PlanPlace): void;
  take(place: PlanPlace): void;
}

function stateOf(read: TaskNext | undefined, place: PlanPlace): PlaceState {
  if (!read) return "unread";
  if (read.source === place.source) return "next";
  if (read.status === "closed") return "closed";
  if (read.status === "in_progress") return "started";
  return read.inNext ? "kept" : "out";
}

/** Carries the saved plan to the tasks agents take first. It sends only the
 * person's own admitted task edits, and only for places this plan set: Ntasks
 * refuses a change that names another source. */
export function useAgentsNext(plan: WeeklyPlan | undefined, nowMs: number, open: boolean): AgentsNext & {
  follow(before: WeeklyPlan | undefined, after: WeeklyPlan): Promise<void>;
} {
  const { owner, api } = useBrowserRuntime();
  const queries = useQueryClient();
  const hosted = owner.mode === "hosted";
  const capabilities = useTasksLiveRead();
  const capability = capabilities.data;
  const { data: service, isPending: finding } = useTaskService(open && hosted);
  const checking = hosted && (capabilities.isPending || finding);
  const reason = !hosted ? "This installation can’t change Next in Ntasks. Add the task to Next there to put agents on it first."
    : checking ? null
    : !capability?.live || !service?.connected ? "Ntasks can’t be reached, so agents’ Next stays as it is. Check the connection in Settings → Task projects."
    : !taskWritesAvailable(capability) ? "The saved Ntasks key can only read, so agents’ Next stays as it is. Save one that can write in Settings → Task projects."
    : !capability.operations?.includes("next") ? "This version of Ntasks can’t keep a plan’s place in Next." : null;
  const project = (place: PlanPlace) => mappedTaskProject(service, place.productId)?.logicalKey;
  const wanted = activeChoices(plan, nowMs).flatMap(item => item.place ?? []);
  const released = plan && nowMs < Date.parse(plan.until) ? plan.released : [];
  const places = [...wanted, ...released];
  const reads = useQueries({ queries: places.map(place => ({
    queryKey: ["task-next", place.task, place.source],
    queryFn: ({ signal }: { signal: AbortSignal }) => api.fetchTaskNext(place.task, project(place)!, signal),
    enabled: open && !checking && reason === null && project(place) !== undefined,
    staleTime: 15_000,
    retry: false,
  })) });
  const states = new Map(places.map((place, index) => [place.source, stateOf(reads[index]!.data, place)]));

  async function change(place: PlanPlace, queued: boolean, until: string) {
    const area = project(place);
    if (!area) throw new Error("Its task project isn’t connected.");
    const now = stateOf(await api.fetchTaskNext(place.task, area), place);
    // A place someone else set, or work that has begun, is not this plan's to move.
    if (now !== (queued ? "out" : "next")) return;
    await api.setTaskNext(place.task, area, { queued, source: place.source, ...(queued ? { until } : {}) }, randomId());
  }
  const move = useOwnerMutation({
    mutationFn: async ({ add, remove, until }: { add: PlanPlace[]; remove: PlanPlace[]; until: string }) => {
      const failures: string[] = [];
      for (const [place, queued] of [...remove.map(item => [item, false] as const), ...add.map(item => [item, true] as const)]) {
        try { await change(place, queued, until); }
        catch (error) { failures.push(`${place.task}: ${error instanceof Error ? error.message : "Ntasks did not answer."}`); }
      }
      if (failures.length) throw new Error(failures.join(" "));
    },
    onSettled: () => void queries.invalidateQueries({ queryKey: ["task-next"] }),
  });
  const send = (add: PlanPlace[], remove: PlanPlace[], until: string) => move.mutateAsync({ add, remove, until }).catch(() => { /* Shown as `failed`. */ });
  return {
    checking, reason, states, busy: move.isPending, failed: move.error?.message ?? null,
    leftover: released.filter(place => states.get(place.source) === "next"),
    put(place) { if (plan) void send([place], [], plan.until); },
    take(place) { if (plan) void send([], [place], plan.until); },
    async follow(before, after) {
      if (reason !== null) return;
      const { add, remove } = placeChanges(before, after);
      if (add.length || remove.length) await send(add, remove, after.until);
    },
  };
}
