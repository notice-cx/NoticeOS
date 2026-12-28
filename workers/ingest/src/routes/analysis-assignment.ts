import { AnalysisAssignmentRefused, linkAnalysisAssignment, readAnalysisAssignment, readAnalysisAssignmentInput,
  reserveAnalysisAssignment, startAnalysisAssignmentDelivery, validAnalysisTaskId, type AnalysisAssignment } from '@noticeos/postgres/analysis-assignment';
import type { Transaction } from '@noticeos/postgres';
import { AgentRunRefused, assertRunAssignable } from '../../../../apps/tower/worker/agent-run-control.js';
import { analysisRunSteps } from '../../../../scripts/analysis-run-tools.mjs';
import { analysisAssignmentRequest, analysisId } from '../../../../scripts/analysis-workflow-request.mjs';
import { readBoundedJsonText } from '../../../../scripts/bounded-json-body.mjs';
import type { WorkspaceContext } from '../../../../scripts/workspace-admission.mjs';
import { workspaceEntryOrigin } from '../../../../scripts/workspace-entry.mjs';
import { callNtasks } from '../ntasks.js';
import { json as response } from '../responses.js';
import { isRecord } from '../shared.js';
import { readHostedTaskConnection } from './hosted-task-service.js';

const json = (body: unknown, status = 200) => response(body, status, { 'cache-control': 'no-store' });
const assignmentReply = (assignment: AnalysisAssignment, status = assignment.taskId ? 200 : 202) => json({ assignment }, status);
type Connection = NonNullable<Awaited<ReturnType<typeof readHostedTaskConnection>>>;
type AssignmentRoute = Extract<NonNullable<ReturnType<typeof analysisAssignmentRequest>>, { workflowId: string }>;

declare global {
  interface IngestEnv {
    /** '1' on a server whose addresses start with the workspace's own, such as Notice Cloud. */
    NOTICEOS_WORKSPACE_ADDRESSES?: string;
  }
}

/** The run's page: `filed` goes into a new task, and `known` holds every line a
 * task may have been filed with. Where addresses name the workspace, one that
 * does not opens the workspace's home page. A workspace's address never changes. */
async function runLinks(env: IngestEnv, route: AssignmentRoute): Promise<{ filed: string; known: readonly string[] }> {
  const [workspace] = await env.STORE.read(tx => tx.query<{ slug: string }>(
    'SELECT slug FROM noticeos.workspaces WHERE workspace_id = $1::uuid', [tx.workspaceId]));
  const link = (path: string) => {
    const url = new URL(path, workspaceEntryOrigin(env));
    url.searchParams.set('workflow', route.workflowId);
    url.searchParams.set('run', route.runId);
    return url.href;
  };
  const plain = link('/workflows'), named = link(`/${workspace!.slug}/workflows`);
  return { filed: env.NOTICEOS_WORKSPACE_ADDRESSES === '1' ? named : plain, known: [plain, named] };
}

/** Read back the reference through the same current project. This path never
 * posts a second task, even if the original response was lost. */
async function findExistingTask(connection: Connection, project: Connection['catalog'][number],
  route: AssignmentRoute, links: readonly string[], taskId: unknown, fetchImpl: typeof fetch): Promise<string | null> {
  const get = (path: string) => callNtasks(connection.credential.fields,
    { method: 'GET', path, workspaceId: connection.workspaceId }, fetchImpl);
  let id = taskId;
  const mentionsRun = (task: Record<string, unknown>) => typeof task.description === 'string'
    && task.description.split('\n').some(line => links.includes(line));
  if (id === undefined) {
    const found = await get('/api/tasks/search?' + new URLSearchParams({ q: route.runId, limit: '10' }));
    if (found.status !== 200 || !isRecord(found.body) || !Array.isArray(found.body.tasks)) return null;
    const candidates = found.body.tasks.filter(task => isRecord(task) && task.project === project.logicalKey
      && validAnalysisTaskId(task.id) && mentionsRun(task));
    if (candidates.length !== 1) return null;
    id = candidates[0].id;
  }
  if (!validAnalysisTaskId(id) || !id.startsWith(project.prefix + '-')) return null;
  const matched = await get(`/api/tasks/${id}?` + new URLSearchParams({ project: project.projectId }));
  if (matched.status !== 200 || !isRecord(matched.body) || !isRecord(matched.body.task) || matched.body.task.id !== id
    || !mentionsRun(matched.body.task) || !await connection.stillCurrent()) return null;
  return id;
}

/** Customer-only task handoff. The verified human initiates it, the existing
 * Ntasks mapping limits it, and the run record reserves the one create. */
export async function handleAnalysisAssignment(request: Request, env: IngestEnv, context: WorkspaceContext,
  fetchImpl: typeof fetch = fetch): Promise<Response> {
  const route = analysisAssignmentRequest(request);
  if (!route || context.principalKind !== 'person' || !context.sessionId
    || context.action !== 'analysis.assign' || !context.allowedActions.includes('tasks.write')) return json({ error: 'person_required' }, 403);
  try {
    const connection = await readHostedTaskConnection(env, fetchImpl, { shared: route.kind === 'projects' });
    // An assignment copies the run's output into the project, so it goes only
    // to a project a site links to, whoever can read the others.
    const projects = connection?.catalog.filter(project => connection.linkedIds.has(project.projectId)
      && connection.writableProjectIds.has(project.projectId)) ?? [];
    if (route.kind === 'projects') return json({ projects: projects.map(({ projectId, displayName }) => ({ projectId, displayName })) });
    let body: unknown;
    try { body = JSON.parse(await readBoundedJsonText(request, 1024)); }
    catch { return json({ error: 'invalid_analysis_assignment' }, 400); }
    if (!isRecord(body)) return json({ error: 'invalid_analysis_assignment' }, 400);
    const store = env.STORE;
    const { workflowId, runId } = route;
    const links = await runLinks(env, route);
    if (route.kind === 'reconcile') {
      if (Object.keys(body).some(key => key !== 'taskId') || (body.taskId !== undefined && !validAnalysisTaskId(body.taskId)))
        return json({ error: 'invalid_analysis_assignment' }, 400);
      const assignment = await readAnalysisAssignment(store, workflowId, runId);
      if (!assignment) return json({ error: 'assignment_not_found' }, 404);
      const project = projects.find(entry => entry.projectId === assignment.projectId);
      if (!connection || !project) return json({ error: 'assignment_project_unavailable' }, 403);
      if (assignment.taskId || !assignment.deliveryStartedAt) return assignmentReply(assignment);
      const taskId = await findExistingTask(connection, project, route, links.known, body.taskId, fetchImpl);
      return assignmentReply(taskId
        ? await linkAnalysisAssignment(store, workflowId, runId, project.projectId, taskId)
        : assignment);
    }
    const { projectId } = body;
    if (Object.keys(body).length !== 1 || !analysisId(projectId)) return json({ error: 'invalid_analysis_assignment' }, 400);
    const project = projects.find(entry => entry.projectId === projectId);
    if (!connection || !project || !await connection.stillCurrent()) return json({ error: 'assignment_project_unavailable' }, 403);
    const input = await readAnalysisAssignmentInput(store, workflowId, runId);
    const mayAssign = (tx: Transaction) => assertRunAssignable(tx, { id: runId, products: input.assetIds });
    const assignment = await reserveAnalysisAssignment(store, workflowId, runId, projectId, context.principalId, mayAssign);
    if (assignment.deliveryStartedAt || !await connection.stillCurrent()) return assignmentReply(assignment);
    const description = [
      'Open the saved analysis run in Notice.',
      links.filed,
      `Review ${input.title} for ${input.assetIds.join(', ')}.`,
      `Notice workspace ${context.workspaceId}. Runbook ${input.template} version ${input.version}. Saved inputs through ${input.asOf}.`,
      input.output,
      'Submit the sourced result in Notice. Closing this task does not submit it.',
      analysisRunSteps({ workspaceId: context.workspaceId, workflowId, runId }),
    ].join('\n\n');
    const delivery = await startAnalysisAssignmentDelivery(store, workflowId, runId, projectId, mayAssign);
    if (!delivery) return assignmentReply((await readAnalysisAssignment(store, workflowId, runId)) ?? assignment);
    if (!await connection.stillCurrent()) return assignmentReply(delivery);
    try {
      const filed = await callNtasks(connection.credential.fields, {
        method: 'POST', path: '/api/tasks', workspaceId: connection.workspaceId, idempotencyKey: `analysis-review:${runId}`,
        onBehalfOf: `tower:${context.principalId}`, body: JSON.stringify({
          projectId, title: `Review ${input.title}`, description, type: 'task', priority: 2, labels: ['analysis-review'],
        }),
      }, fetchImpl);
      if ((filed.status === 201 || filed.status === 200) && isRecord(filed.body) && filed.body.project === project.logicalKey
        && validAnalysisTaskId(filed.body.id) && filed.body.id.startsWith(project.prefix + '-')) {
        return assignmentReply(await linkAnalysisAssignment(store, workflowId, runId, projectId, filed.body.id), 201);
      }
    } catch {
      // A lost response may already have created the task. Keep the reservation.
    }
    return assignmentReply(delivery);
  } catch (error) {
    if (error instanceof AgentRunRefused) return json({ error: error.code }, error.status);
    if (error instanceof AnalysisAssignmentRefused) return json({ error: 'analysis_assignment_unavailable' }, error.status);
    return json({ error: 'analysis_assignment_unavailable' }, 503);
  }
}
