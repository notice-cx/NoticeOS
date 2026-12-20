import { ALL_SCHEDULED_JOBS, parseLocalJobRequest } from '../../../scripts/scheduled-jobs.mjs';
import { isScheduledJobRunRequest } from '../../../scripts/workspace-operations.mjs';
import { answerHostedFeature } from './hosted-feature';
import { JSON_HEADERS } from './http';

type Schedules = { fetch(request: Request): Promise<Response> };
const STATUS: Record<string, number> = { job_busy: 409, job_paused: 409, local_job_not_allowed: 422 };

/** Run one scheduled job now. The scheduler decides whether this workspace has
 * the job, and runs it with the same service grant, targets and limits as its
 * timer; nothing in the request selects a site, a provider or a workspace. */
export async function handleHostedWorkflowRun(request: Request,
  env: { NOTICEOS_CUSTOMER_SCHEDULES?: Schedules }): Promise<Response | null> {
  if (!isScheduledJobRunRequest(request)) return null;
  return answerHostedFeature(request, env, async (_ask, call) => {
    const job = parseLocalJobRequest(await request.text(), ALL_SCHEDULED_JOBS)?.id;
    let result: Record<string, unknown> = { error: 'runner_unavailable' };
    try {
      const response = await env.NOTICEOS_CUSTOMER_SCHEDULES?.fetch(new Request('https://schedule.internal/' + call.context.workspaceId,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ job }) }));
      if (response?.ok) result = await response.json();
    } catch { /* A stopped scheduler answers as an unavailable runner. */ }
    const status = typeof result.error === 'string' ? STATUS[result.error] ?? 503 : 202;
    return Response.json(result, { status, headers: JSON_HEADERS });
  });
}
