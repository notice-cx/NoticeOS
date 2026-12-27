import type { GoalPlan } from "./goal-plan";

export const MAX_GOAL = 180;
export const audiences = ["Everyone", "First-time visitors", "Returning visitors", "People on phones"] as const;
/** `next` replaces the next check. `hold` says why related work waits for it. */
export const corrections = {
  measurement: {
    label: "The count looks wrong",
    next: "Check whether each completed action counts once before using these numbers.",
    hold: "Check the numbers it relies on first.",
  },
  obstacle: {
    label: "People get stuck before finishing",
    next: "Follow the steps to completion. Identify the first place someone can get stuck.",
    hold: "Find where people get stuck before changing the product.",
  },
  timing: {
    label: "This week is unusual",
    next: "Compare with a typical week before suggesting a change.",
    hold: "Compare with a typical week before going ahead.",
  },
};
export const MAX_NOTE = 280;
export const correctionDays = [1, 7, 30, 90] as const;
export type CorrectionDays = typeof correctionDays[number];
export const defaultCorrectionDays: CorrectionDays = 7;
const DAY = 86_400_000;

export type Correction = {
  audience: typeof audiences[number];
  /** null is an undo. It ends the correction before it and stays in the history. */
  reason: keyof typeof corrections | null;
  at: number;
  previous: string;
  /** Absent on a correction saved before people could choose one: seven days. */
  until?: number;
  /** The person's own words. Context for whoever reads it, never a permission. */
  note?: string;
};
/** What a person sends. The time it starts and ends comes from the clock that saves it. */
export type CorrectionInput = Pick<Correction, "audience" | "reason" | "previous" | "note"> & { days?: CorrectionDays };

export type ActiveCorrection = Correction & { reason: keyof typeof corrections };

/** An open task that waits while a correction conflicts with it. */
export interface PausedTask {
  taskId: string;
  title: string | null;
  why: string;
}

export interface WorkspaceGoal {
  version: number;
  goal: string;
  /** Who the goal is for and how it is measured. Absent on a goal saved without them. */
  plan?: GoalPlan;
  history: Correction[];
  active: Pick<ActiveCorrection, "audience" | "reason" | "at" | "until" | "note"> & { instruction?: string } | null;
  /** The product's open tasks the active correction pauses. null when its task
   * list could not be read, absent where the read carries no task list. */
  paused?: PausedTask[] | null;
  mayPublish: false;
}

export function correctionEnd({ at, until }: Pick<Correction, "at" | "until">) {
  return until ?? at + defaultCorrectionDays * DAY;
}
export function activeCorrection(history: readonly Correction[], now: number): ActiveCorrection | null {
  const last = history.at(-1);
  return last?.reason && last.at <= now && correctionEnd(last) > now ? { ...last, reason: last.reason } : null;
}
export function recordCorrection({ audience, reason, previous, days, note }: CorrectionInput, at: number): Correction {
  const words = note?.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  return { at, audience, reason, previous,
    ...(reason && { until: at + (days ?? defaultCorrectionDays) * DAY }), ...(reason && words && { note: words }) };
}
export type GoalChange = { goal: string; plan?: GoalPlan } | { correction: CorrectionInput };
export type GoalWrite = { createdAt: string; expect: number } & GoalChange;

export function isCorrection(input: unknown): input is Omit<Correction, "at"> {
  if (!input || typeof input !== "object") return false;
  const row = input as Partial<Correction>;
  return !!row.audience && audiences.includes(row.audience) &&
    (row.reason === null || (typeof row.reason === "string" && Object.hasOwn(corrections, row.reason))) &&
    typeof row.previous === "string" &&
    (row.until === undefined || (Number.isSafeInteger(row.until) && row.until > 0 && row.until < 8e15)) &&
    (row.note === undefined || (typeof row.note === "string" && row.note.length <= MAX_NOTE));
}

const inputKeys = ["audience", "reason", "previous", "days", "note"];
/** A correction as a person sends it. It can't name its own dates or carry any other field. */
export function isCorrectionInput(input: unknown): input is CorrectionInput {
  if (!isCorrection(input) || input.previous.length > 500 || Object.keys(input).some(key => !inputKeys.includes(key))) return false;
  const { days } = input as CorrectionInput;
  return days === undefined || correctionDays.includes(days);
}
