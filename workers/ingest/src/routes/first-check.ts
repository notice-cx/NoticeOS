import { readBoundedJsonText } from '../../../../scripts/bounded-json-body.mjs';
import type { WorkspaceContext } from '../../../../scripts/workspace-admission.mjs';
import { workspaceEntryOrigin } from '../../../../scripts/workspace-entry.mjs';
import { assetMutationRequest, firstCheckReadRequest } from '../../../../scripts/workspace-operations.mjs';
import { checkProgress, checkProposal, firstCheckHandoff, firstCheckTask, handoffMarker, handoffTask,
  type HandoffBlocker, type HandoffTask, type SavedCheck } from '../../../../apps/tower/shared/first-check.js';
import { isTaskId } from '../../../../apps/tower/shared/tasks.js';
import { readSite } from '../../../../apps/tower/worker/asset-registry.js';
import { agentWorkPaused } from '../../../../apps/tower/worker/agent-run-control.js';
import { approveCheck, claimDelivery, loadFirstChecks, settleDelivery, type ApprovalRefused } from '../../../../apps/tower/worker/first-check.js';
import type { AssetIdentity } from '../../../../apps/tower/worker/workspace-document.js';
import { hostedTaskView, readHostedTaskConnection, type HostedTaskConnection } from '../hosted-task-connection.js';
import { callNtasks, TaskServiceError } from '../ntasks.js';
import { json as response } from '../responses.js';
import { isRecord } from '../shared.js';

const json = (body: unknown, status = 200) => response(body, status, { 'cache-control': 'no-store' });
const REFUSED: Record<ApprovalRefused, [status: number, detail: string]> = {
  asset_not_found: [404, 'This product is no longer in the workspace.'],
  missing_goal: [409, 'Save a goal before you approve its first check.'],
  goal_changed: [409, 'The goal changed. Read the current check before you approve it.'],
  first_check_changed: [409, 'Another check was approved for this product. Read it before you approve this one.'],
};
const refuse = (error: ApprovalRefused) => json({ error, detail: REFUSED[error][1] }, REFUSED[error][0]);

type Project = HostedTaskConnection['catalog'][number];
/** Where the product's tasks go now, or what is missing before one can be filed. */
type Destination = { connection: HostedTaskConnection | null; project: Project | null; blocker: HandoffBlocker | null };

async function destination(env: IngestEnv, asset: string, fetchImpl: typeof fetch, now: () => number, shared: boolean): Promise<Destination> {
  let connection: HostedTaskConnection | null = null;
  const blocked = (blocker: HandoffBlocker): Destination => ({ connection, project: null, blocker });
  try { connection = await readHostedTaskConnection(env, fetchImpl, { shared, now }); }
  catch (error) {
    const kind = error instanceof TaskServiceError ? error.failure.kind : null;
    return blocked({ kind: kind === 'access' ? 'key-refused' : kind === 'configuration' ? 'misconfigured' : 'not-answering' });
  }
  if (!connection) return blocked({ kind: 'not-connected' });
  const mapped = connection.projects.find(entry => entry.asset === asset);
  if (!mapped) return blocked({ kind: 'not-mapped' });
  if (!mapped.project) return blocked({ kind: 'project-not-reached', prefix: mapped.prefix });
  const { project } = mapped;
  return { connection, project, blocker: connection.writableProjectIds.has(project.projectId) ? null
    : { kind: 'read-only', project: project.displayName } };
}

const asks = (connection: HostedTaskConnection, fetchImpl: typeof fetch) => (path: string) => callNtasks(connection.credential.fields,
  { method: 'GET', path, workspaceId: connection.workspaceId }, fetchImpl);

/** The task that holds this approval's line, in any project the key reaches.
 * Undefined when Ntasks did not say, which is not the same as none. */
async function findTask(connection: HostedTaskConnection, id: string, fetchImpl: typeof fetch) {
  let reply: Awaited<ReturnType<typeof callNtasks>>;
  try { reply = await asks(connection, fetchImpl)('/api/tasks/search?' + new URLSearchParams({ q: id, limit: '10' })); }
  catch { return undefined; }
  if (reply.status !== 200 || !isRecord(reply.body) || !Array.isArray(reply.body.tasks)) return undefined;
  const line = handoffMarker(id);
  const [found] = reply.body.tasks.filter((task): task is { id: string; project: string; createdAt?: string } => isRecord(task)
    && isTaskId(task.id) && connection.catalog.some(project => project.logicalKey === task.project)
    && typeof task.description === 'string' && task.description.split('\n').includes(line))
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  const holder = connection.catalog.find(project => project.logicalKey === found?.project);
  return found && holder ? { taskId: found.id, project: holder } : null;
}

/** Reads and changes one product's hand-off. A person approves, the product's
 * own project link says where the task goes, and the saved record decides
 * whether a request may go out at all. */
export async function handleFirstCheck(request: Request, env: IngestEnv, context: WorkspaceContext,
  fetchImpl: typeof fetch = fetch, now: () => number = Date.now): Promise<Response> {
  const reading = firstCheckReadRequest(request);
  const change = reading ? null : assetMutationRequest(request);
  const id = reading?.asset ?? (change?.kind === 'first-check' ? change.asset : null);
  const action = reading ? 'tasks.read' : 'tasks.write';
  if (!id || context.principalKind !== 'person' || !context.sessionId || context.action !== action
    || !context.allowedActions.includes(action)) return json({ error: 'person_required' }, 403);
  const store = env.STORE, person = context.principalId;

  const report = async (asset: AssetIdentity, blocker: HandoffBlocker | null, place?: Destination) => {
    const { version, checks, goal } = await loadFirstChecks(store, asset, now());
    const saved = checks.find(item => item.goal === goal?.goal);
    let task: HandoffTask | null = null;
    if (saved) {
      const to = place ?? await destination(env, id, fetchImpl, now, true);
      if (saved.taskId && saved.sent) {
        const { projectId, project } = saved.sent;
        const unread = (stage: 'missing' | 'unread'): HandoffTask => ({ id: saved.taskId!, project, stage, agent: null, since: null, result: null });
        task = unread('unread');
        if (to.connection && hostedTaskView(to.connection, context).ids.has(projectId)) {
          const reply = await asks(to.connection, fetchImpl)(`/api/tasks/${saved.taskId}?` + new URLSearchParams({ project: projectId })).catch(() => null);
          if (reply?.status === 200 && isRecord(reply.body)) task = handoffTask(reply.body.task, project) ?? task;
          else if (reply?.status === 404) task = unread('missing');
        }
      } else blocker ??= to.blocker ?? (await agentWorkPaused(store, id) ? { kind: 'work-paused' } : null);
    }
    return json(firstCheckHandoff({ version, checks, goal, blocker, task, now: now() }));
  };

  if (reading) {
    const site = await readSite(store, id);
    return site && !site.isOs && site.storedStatus !== 'retired' ? report(site, null) : json({ error: 'asset_not_found' }, 404);
  }

  /** Sends the one request for `saved`. A refusal of the first request created
   * nothing. Any other answer leaves the outcome open until Ntasks shows the task. */
  const deliver = async (asset: AssetIdentity, saved: SavedCheck, to: { connection: HostedTaskConnection; project: Project }) => {
    const { connection, project } = to;
    if (!await connection.stillCurrent()) return;
    const claimed = await claimDelivery(store, asset, saved, { at: now(), projectId: project.projectId, project: project.logicalKey,
      task: saved.sent?.task ?? await brief(asset, saved, project.projectId) }, person);
    if (!claimed?.sent?.task) return;
    let reply: Awaited<ReturnType<typeof callNtasks>> | null = null;
    try {
      reply = await callNtasks(connection.credential.fields, { method: 'POST', path: '/api/tasks', workspaceId: connection.workspaceId,
        idempotencyKey: 'first-check:' + saved.id, onBehalfOf: 'tower:' + saved.approvedBy, body: JSON.stringify(claimed.sent.task) }, fetchImpl);
    } catch { /* The task may exist: the search below decides. */ }
    const filed = reply && [200, 201].includes(reply.status) && isRecord(reply.body) ? reply.body : null;
    if (filed && typeof filed.id === 'string' && isTaskId(filed.id) && filed.project === project.logicalKey
      && filed.id.toLowerCase().startsWith(project.prefix.toLowerCase() + '-')) {
      return settleDelivery(store, asset, saved.id, { taskId: filed.id, project }, person);
    }
    if (reply && claimed.sent.attempts === 1 && [400, 401, 403, 404, 413, 422].includes(reply.status)) {
      return settleDelivery(store, asset, saved.id, { refused: reply.status }, person);
    }
    const found = await findTask(connection, saved.id, fetchImpl);
    if (found) await settleDelivery(store, asset, saved.id, found, person);
  };
  const brief = async (asset: AssetIdentity, saved: SavedCheck, projectId: string) => {
    const { goal } = await loadFirstChecks(store, asset, now());
    const [row] = await store.read(tx => tx.query<{ slug: string; measuring: number }>(
      `SELECT slug, (SELECT count(*)::int FROM noticeos.watch_windows w
          WHERE w.workspace_id = s.workspace_id AND w.asset_id = $2 AND w.status = 'open') AS measuring
         FROM noticeos.workspaces s WHERE s.workspace_id = $1::uuid`, [tx.workspaceId, asset.id]));
    const path = `/assets/${encodeURIComponent(asset.id)}`;
    return firstCheckTask({ asset: asset.id, saved, projectId, measuring: row!.measuring, correction: goal?.active ?? null,
      url: new URL(env.NOTICEOS_WORKSPACE_ADDRESSES === '1' ? `/${row!.slug}${path}` : path, workspaceEntryOrigin(env)).href });
  };

  let body: unknown;
  try { body = JSON.parse(await readBoundedJsonText(request, 16_384)); } catch { return json({ error: 'invalid_body' }, 400); }
  if (!isRecord(body) || typeof body.createdAt !== 'string') return json({ error: 'invalid_body' }, 400);
  const asset = { id, createdAt: body.createdAt };
  let saved: SavedCheck | undefined;
  if (Object.hasOwn(body, 'send')) {
    saved = (await loadFirstChecks(store, asset, now())).checks.find(item => item.id === body.send);
    if (!saved) return refuse('first_check_changed');
  } else {
    const { expect, goalVersion } = body, proposal = checkProposal(id, body);
    if (!proposal || !Number.isSafeInteger(expect) || Number(expect) < 0 || !Number.isSafeInteger(goalVersion)) return json({ error: 'invalid_body' }, 400);
    const approved = await approveCheck(store, asset, { ...proposal, expect: Number(expect), goalVersion: Number(goalVersion) }, person, now());
    if (typeof approved === 'string') return refuse(approved);
    if ('waits' in approved) return json({ error: 'correction_conflict', detail: 'This check waits for a correction. ' + approved.waits }, 409);
    saved = approved;
  }
  const progress = checkProgress(saved, now());
  if (progress === 'filed' || progress === 'sending') return report(asset, null);
  const place = await destination(env, id, fetchImpl, now, false);
  const { connection, project } = place;
  let blocker = place.blocker;
  if (progress === 'unconfirmed') {
    const sentTo = saved.sent!;
    const found = connection && await findTask(connection, saved.id, fetchImpl);
    if (found) {
      await settleDelivery(store, asset, saved.id, found, person);
      return report(asset, null, place);
    }
    // Sending again is safe only once Ntasks has said that it has no such task.
    if (connection && found === undefined) blocker = { kind: 'not-answering' };
    else if (connection && !connection.catalog.some(entry => entry.projectId === sentTo.projectId)) blocker = { kind: 'project-changed', project: sentTo.project };
    else if (project && project.projectId !== sentTo.projectId) blocker = { kind: 'project-changed', project: sentTo.project };
  }
  if (connection && project && !blocker) await deliver(asset, saved, { connection, project });
  return report(asset, blocker, place);
}
