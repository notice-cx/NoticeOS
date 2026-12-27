import { useQueryClient } from "@tanstack/react-query";
import { TASK_PROJECTS_PATH, taskWritesAvailable } from "@shared/tasks";
import { useFilingRefusal } from "@/components/TaskComposer";
import { useTaskProjects, useTasksLive, useTasksLiveRead } from "@/hooks/useTasks";
import { needsNtasks, TASK_SERVICE_KEY, useTaskService } from "@/hooks/useTaskService";
import { useCustomerServer } from "@/lib/browser-context";

/** Where a product's investigation is filed, or why it cannot be. */
export type InvestigationProject =
  | { state: "loading" }
  /** `product` is unset, and nothing about the workspace stops a filing. */
  | { state: "open" }
  | { state: "ready"; key: string; name: string }
  /** `to` is the page that settles it. Without one, asking again may. */
  | { state: "blocked"; reason: string; to: string | null };

const blocked = (reason: string, to: string | null = null): InvestigationProject => ({ state: "blocked", reason, to });

/**
 * The Ntasks project saved for a product, checked the way the File task form
 * checks it: a product's name or address never stands in for a project, so an
 * investigation goes to the project Settings names or nowhere.
 */
export function useInvestigationProject(product: { id: string; name: string } | null) {
  const client = useQueryClient();
  const lane = useTasksLive();
  const read = useTasksLiveRead();
  const service = useTaskService();
  const catalog = useTaskProjects();
  const refusal = useFilingRefusal(lane);
  const customerServer = useCustomerServer();

  function project(): InvestigationProject {
    if (needsNtasks(service.data)) return blocked("Tasks are not connected, so this cannot be filed yet.", TASK_PROJECTS_PATH);
    if (read.isPending || service.isPending) return { state: "loading" };
    if (read.isError || service.isError) return blocked("Notice could not check the Ntasks connection.");
    if (!taskWritesAvailable(lane)) return blocked(refusal ?? "Tasks cannot be filed from here.", customerServer ? TASK_PROJECTS_PATH : null);
    if (service.data.projects === null) return blocked(service.data.reason ?? "Ntasks did not list its projects.");
    if (product === null) return { state: "open" };
    const saved = service.data.projects.find(({ asset }) => asset === product.id);
    if (!saved) return blocked(`${product.name} has no task project yet.`, TASK_PROJECTS_PATH);
    if (saved.project === null) return blocked(`Ntasks has no project with the task prefix saved for ${product.name}, “${saved.prefix}”.`, TASK_PROJECTS_PATH);
    const { logicalKey, projectId, displayName } = saved.project;
    if (lane.projectSelection !== true) return { state: "ready", key: product.id, name: displayName };
    if (catalog.isPending) return { state: "loading" };
    if (catalog.isError) return blocked("Ntasks did not list its projects.");
    return catalog.data.some((row) => row.projectId === projectId && row.logicalKey === logicalKey)
      ? { state: "ready", key: logicalKey, name: displayName }
      : blocked(`You cannot reach the Ntasks project saved for ${product.name}.`, TASK_PROJECTS_PATH);
  }

  return {
    project: project(),
    /** Whether a task's link has to name its project. */
    namesProject: lane.projectSelection === true,
    retry: () => void Promise.all([["tasks-live"], TASK_SERVICE_KEY, ["task-projects"]].map((queryKey) => client.invalidateQueries({ queryKey }))),
  };
}
