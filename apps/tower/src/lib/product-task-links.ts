import { createContext, useContext } from "react";
import type { TaskServiceStatus } from "@shared/tasks";
import { taskPath } from "./task-path";

export function mappedTaskProject(service: TaskServiceStatus | undefined, assetId: string) {
  return service?.connected ? service.projects?.find(entry => entry.asset === assetId)?.project : undefined;
}

/** Product pages share their selected project with nested task links. A task
 * ID alone never chooses the project. Standalone and demo keep ID-only links. */
export const ProductTaskProject = createContext<string | undefined>(undefined);

export function useProductTaskPath() {
  const project = useContext(ProductTaskProject);
  return (id: string) => taskPath(id, project);
}
