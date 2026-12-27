import type { GoalPlan } from "./goal-plan";

export const MAX_GOAL = 180;
export const audiences = ["Everyone", "First-time visitors", "Returning visitors", "People on phones"] as const;
export const corrections = {
  measurement: {
    label: "The count looks wrong",
    next: "Check whether each completed action counts once before using these numbers.",
  },
  obstacle: {
    label: "People get stuck before finishing",
    next: "Follow the steps to completion. Identify the first place someone can get stuck.",
  },
  timing: {
    label: "This week is unusual",
    next: "Compare with a typical week before suggesting a change.",
  },
};
export type Correction = {
  audience: typeof audiences[number];
  reason: keyof typeof corrections | null;
  at: number;
  previous: string;
};

export interface WorkspaceGoal {
  version: number;
  goal: string;
  /** Who the goal is for and how it is measured. Absent on a goal saved without them. */
  plan?: GoalPlan;
  history: Correction[];
  active: Pick<Correction, "audience" | "reason" | "at"> | null;
  mayPublish: false;
}
export const correctionDuration = 7 * 86_400_000;
export function activeCorrection(history: Correction[], now: number) {
  const last = history.at(-1);
  return last?.reason && last.at <= now && last.at + correctionDuration > now ? last : null;
}
export type GoalChange = { goal: string; plan?: GoalPlan } | { correction: Omit<Correction, "at"> };
export type GoalWrite = { createdAt: string; expect: number } & GoalChange;

export function isCorrection(input: unknown): input is Omit<Correction, "at"> {
  if (!input || typeof input !== "object") return false;
  const row = input as Partial<Correction>;
  return !!row.audience && audiences.includes(row.audience) &&
    (row.reason === null || (typeof row.reason === "string" && Object.hasOwn(corrections, row.reason))) &&
    typeof row.previous === "string";
}
