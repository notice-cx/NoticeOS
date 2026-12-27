import type { AgentWaitReason } from "@noticeos/contract/agent-capacity";
import type { AnalysisEvidence, AnalysisRunbook, AnalysisTemplateId } from "./analysis-runbooks";

export type { AnalysisEvidence, AnalysisRunbook, AnalysisTemplateId } from "./analysis-runbooks";

export {
  ANALYSIS_WORKFLOWS_PATH,
  analysisAssignmentRequest,
  analysisId,
  analysisWorkflowRequest,
  type AnalysisAssignmentRequest,
  type AnalysisWorkflowRequest,
} from "../../../scripts/analysis-workflow-request.mjs";

export type AnalysisTrigger = { kind: "manual" } | {
  kind: "weekly";
  /** 0 is Sunday, 6 is Saturday. */
  weekday: number;
  hour: number;
  minute: number;
  timeZone: string;
};

export interface CreateAnalysisWorkflow {
  name: string;
  template: AnalysisTemplateId;
  assetIds: string[];
  trigger: AnalysisTrigger;
}

export interface AnalysisWorkflow extends CreateAnalysisWorkflow {
  id: string;
  enabled: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export type AnalysisRunSource = "manual" | "weekly" | "retry";

export interface AnalysisFinding {
  title: string;
  detail: string;
  citationIds: string[];
}

export interface AnalysisResult {
  outcome: "findings" | "no-action" | "insufficient-evidence" | "failed";
  summary: string;
  findings: AnalysisFinding[];
}

export interface AnalysisRunSummary {
  id: string;
  workflowId: string;
  source: AnalysisRunSource;
  retryOf: string | null;
  createdAt: string;
  scheduledAt: string | null;
  completedAt: string | null;
  outcome: AnalysisResult["outcome"] | null;
}

export interface AnalysisRun extends AnalysisRunSummary {
  workflow: AnalysisWorkflow;
  runbook: AnalysisRunbook;
  evidence: AnalysisEvidence;
  result: AnalysisResult | null;
  assignment?: AnalysisAssignment | null;
}

export interface AnalysisAssignment {
  projectId: string;
  startedAt: string;
  deliveryStartedAt: string | null;
  taskId: string | null;
}

export interface AnalysisAssignmentProject {
  projectId: string;
  displayName: string;
}

/** A run that was asked for and has not started, because the month's included
 * agent work has no room for it yet. Computed on each read from what the
 * workspace's runs hold. */
export interface AnalysisWaiting {
  workflowId: string;
  /** The run to repeat, or null for a new run. */
  retryOf: string | null;
  requestedAt: string;
  /** `room`: enough is free again, so the next hourly look starts it. */
  reason: AgentWaitReason | "room";
  /** The month the reason and the extra are about, as YYYY-MM. */
  month: string;
  nextMonthAt: string;
  /** What an owner may allow for this run in this month, in US cents. */
  extra: { cents: number; answer: "approved" | "declined" | null } | null;
}

export interface AnalysisExtraAnswer {
  retryOf: string | null;
  month: string;
  cents: number;
  answer: "approved" | "declined";
}

/** One or the other: a started run, or the request that waits. */
export type AnalysisStart = { run: AnalysisRun; waiting?: undefined } | { run?: undefined; waiting: AnalysisWaiting };

export interface AnalysisWorkflowsResponse {
  workflows: AnalysisWorkflow[];
  waiting: AnalysisWaiting[];
  runbooks: readonly AnalysisRunbook[];
}

export interface AnalysisWorkflowResponse {
  workflow: AnalysisWorkflow;
  waiting: AnalysisWaiting[];
  runs: AnalysisRunSummary[];
}
