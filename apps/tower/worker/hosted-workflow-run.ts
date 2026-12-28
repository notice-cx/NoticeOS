import type { PortfolioBriefEvidence } from '@noticeos/contract/portfolio-brief';
import { ALL_SCHEDULED_JOBS, parseLocalJobRequest } from '../../../scripts/scheduled-jobs.mjs';
import type { WorkspaceEntryCall } from '../../../scripts/workspace-entry.mjs';
import { isScheduledJobRunRequest } from '../../../scripts/workspace-operations.mjs';
import { answerHostedFeature, type AskIngest } from './hosted-feature';
import { JSON_HEADERS } from './http';

type Schedules = { fetch(request: Request): Promise<Response> };
/** What a briefing reads, gathered when the person presses Run now. */
export type GatherBriefing = (ask: AskIngest, call: WorkspaceEntryCall) => Promise<{ evidence: PortfolioBriefEvidence } | { skipped: string }>;
const STATUS: Record<string, number> = { job_busy: 409, job_paused: 409, local_job_not_allowed: 422 };

/** Run one scheduled job now. The scheduler decides whether this workspace has
 * the job, and runs it with the same service grant, targets and limits as its
 * timer; nothing in the request selects a site, a provider or a workspace. A
 * briefing's facts are read here, with the Tower's own models, so the model
 * sees what Home shows; the scheduler then waits on the model. */
export async function handleHostedWorkflowRun(request: Request,
  env: { NOTICEOS_CUSTOMER_SCHEDULES?: Schedules }, gatherBriefing?: GatherBriefing): Promise<Response | null> {
  if (!isScheduledJobRunRequest(request)) return null;
  return answerHostedFeature(request, env, async (ask, call) => {
    const job = parseLocalJobRequest(await request.text(), ALL_SCHEDULED_JOBS)?.id;
    const briefing = job === 'portfolio-brief' && gatherBriefing ? await gatherBriefing(ask, call) : undefined;
    let result: Record<string, unknown> = { error: 'runner_unavailable' };
    try {
      const response = await env.NOTICEOS_CUSTOMER_SCHEDULES?.fetch(new Request('https://schedule.internal/' + call.context.workspaceId,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ job, ...(briefing ? { briefing } : {}) }) }));
      if (response?.ok) result = await response.json();
    } catch { /* A stopped scheduler answers as an unavailable runner. */ }
    const status = typeof result.error === 'string' ? STATUS[result.error] ?? 503 : 202;
    return Response.json(result, { status, headers: JSON_HEADERS });
  });
}
