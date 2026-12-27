import type { AttemptState, CheckResult, CostSum, ValueTotals } from "@noticeos/contract/notice-value";

/** Where a run's cost stands. `recorded`: a cost names the run. `not-split`:
 * the month's model usage is recorded, and no part of it names the run.
 * `missing`: the run finished and no model usage is recorded for its month.
 * `waiting`: the run has no result yet, so nothing is known to be owed. */
export const RUN_COST_BASES = ["recorded", "not-split", "missing", "waiting"] as const;
export type RunCostBasis = (typeof RUN_COST_BASES)[number];

export interface NoticeRun {
  id: string;
  workflowId: string;
  name: string;
  /** Null when the run reads several products: its cost belongs to none of them alone. */
  product: string | null;
  at: string;
  state: AttemptState;
  retry: boolean;
  recovered: boolean;
  basis: RunCostBasis;
  cost: CostSum;
}

export interface NoticeCheck {
  id: string;
  /** The measured series in words. */
  measure: string;
  /** The page or search it was limited to, or null for the whole product. */
  scope: string | null;
  changePct: number | null;
  closedAt: string;
}

export interface NoticeChange {
  /** The task or release the change was recorded under. */
  change: string;
  product: string | null;
  result: CheckResult;
  countedBefore: boolean;
  checks: NoticeCheck[];
}

/** Tasks a connected project closed. A closed task is recorded work, never a result. */
export interface NoticeClosedTasks {
  product: string | null;
  closed: number;
  /** Days of the month whose closed tasks were not recorded. */
  unreadDays: number;
}

export interface NoticeValuePayload {
  generatedAt: string;
  period: string;
  /** The month is still running, or has not started. */
  open: boolean;
  total: ValueTotals;
  products: (ValueTotals & { displayName: string })[];
  unassigned: ValueTotals;
  runs: NoticeRun[];
  changes: NoticeChange[];
  closedTasks: NoticeClosedTasks[];
}

/** One run's own costs. */
export interface NoticeRunPayload {
  period: string;
  run: NoticeRun;
  /** The month's recorded model usage that may hold this run, not split by run. */
  modelUsage: CostSum;
}
