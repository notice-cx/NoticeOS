import { readBoundedJsonText } from '../../../../scripts/bounded-json-body.mjs';
import type { WorkspaceContext } from '../../../../scripts/workspace-admission.mjs';
import { areaReadOf, hostedTaskRequest, isAreaIcon } from '../../../../scripts/hosted-task-request.mjs';
import { hostedTaskView, readHostedTaskConnection, taskIn, withoutHiddenLinks, type HostedTaskConnection, type SeesTask } from '../hosted-task-connection.js';
import { refreshHostedTaskSummary } from '../hosted-task-summary.js';
import { saveNtasksAppClientId } from '../credentials.js';
import { ntasksAccess } from '../ntasks-access.js';
import { callNtasks, NTASKS_TOKEN, ntasksAppClientId, readNtasksIcon, registerNtasksApp, TaskServiceError } from '../ntasks.js';
import { json as jsonResponse } from '../responses.js';
import { isRecord, sha256Hex } from '../shared.js';

const KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/u;
const REQUEST_BYTES = 512 * 1024;
const APP_REQUEST_BYTES = 4096;
const DECISIONS = ['respond', 'choose', 'dismiss', 'dispute', 'accept', 'resolve', 'decline', 'performed', 'step', 'release'];
const unavailable = 'Ntasks is unavailable. Check the connection in Task projects.';
const keyRefused = 'Ntasks refused the saved key. Save a new key in Task projects.';
const busy = 'Ntasks is busy. Try again in a minute.';
const json = (body: unknown, status = 200) => jsonResponse(body, status, { 'cache-control': 'no-store' });
// Ntasks's own policy for an icon read from a website: an SVG opened on its
// own runs no script and loads nothing.
const ICON_POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";

export { hostedTaskView, readHostedTaskConnection, readHostedTaskMapping } from '../hosted-task-connection.js';

/** Reads Ntasks answers across every project the key reaches. A person who
 * reaches fewer projects gets the Area list and the change list kept to theirs,
 * and the rest only for one of their projects. The templates are for the whole
 * workspace and name the Areas they are for, so that person gets none, whether
 * or not the request names a project. */
const KEPT_TO_PERSON = { '/api/areas': ['areas', 'areaId'], '/api/changes': ['events', 'projectId'] } as const;
const NEEDS_ONE_PROJECT = new Set(['/api/home', '/api/fields', '/api/tasks', '/api/tasks/search', '/api/tasks/wins',
  '/api/tasks/burndown', '/api/tasks/agent-stats']);
const NEEDS_EVERY_PROJECT = '/api/task-templates';

/** The one project a write or decision names, under either name Ntasks gives it. */
function bodyProject(body: unknown): string | null {
  if (!isRecord(body)) return null;
  const named = [body.projectId, body.areaId].filter(value => value !== undefined);
  return named.length > 0 && named.every(value => typeof value === 'string' && value === named[0]) ? named[0] as string : null;
}

function keptToPerson(reply: unknown, [list, key]: readonly [string, string], ids: ReadonlySet<string>, sees: SeesTask) {
  if (!isRecord(reply) || !Array.isArray(reply[list])) return null;
  return { ...reply, [list]: (reply[list] as unknown[]).flatMap(row => {
    if (!isRecord(row) || typeof row[key] !== 'string' || !ids.has(row[key])) return [];
    if (row.taskId === undefined || sees(row.taskId)) return [row];
    // A task that moved to a project they do not reach keeps its changes here
    // under its new ID. They learn only that it left, by the ID it had here.
    const formerId = isRecord(row.changes) ? row.changes.formerId : undefined;
    return sees(formerId) ? [{ ...row, taskId: formerId, changes: { formerId } }] : [];
  }) };
}

/** Whether an answer about one task or one bounded project holds rows of a
 * project the person does not reach. Ntasks follows the ID a task had before it
 * moved, so the address can name one of their projects while the answer is
 * another's. */
function ofHiddenTask(answer: unknown, sees: SeesTask): boolean {
  if (!isRecord(answer)) return false;
  return [answer.task, answer.project, ...(Array.isArray(answer.children) ? answer.children : [])]
    .some(row => isRecord(row) && !sees(row.id));
}

/** Why a request through the saved key got nothing: Ntasks answered 401 or 403,
 * which a new key can fix, or 429, which a minute can, or it gave no usable answer. */
const failureText = (status: number | undefined) => status === 401 || status === 403 ? keyRefused : status === 429 ? busy : unavailable;
const noAnswer = (status?: number) => json({ error: 'task_service_unavailable', detail: failureText(status) }, 503);
/** A change Ntasks may have saved, though its answer did not arrive. */
const answerLost = (keyed: boolean) => json({ error: 'task_service_unavailable', detail: `Ntasks did not answer. The change may have been saved. ${
  keyed ? 'Send it again unchanged; Ntasks saves it only once.' : 'Reload before sending it again.'}` }, 503);

function status(connected: boolean | null, reason?: string) {
  return json({ connected, origin: null, projects: null, required: true, ...(reason ? { reason } : {}) });
}

/** The person a token signs in, or null when it may not decide here. A read may
 * learn it from an answer a few seconds old; a decision asks now. */
async function personFor(connection: HostedTaskConnection, token: string | null, fetchImpl: typeof fetch,
  { fresh, now }: { fresh: boolean; now: () => number }) {
  if (token === null) return null;
  const clientId = ntasksAppClientId(connection.credential.fields);
  if (!clientId) return null;
  const fields = { ...connection.credential.fields, [NTASKS_TOKEN]: token };
  const { status, body } = await ntasksAccess(JSON.stringify([connection.accessKey, await sha256Hex(token)]),
    () => callNtasks(fields, { method: 'GET', path: '/api/access/me', workspaceId: connection.workspaceId }, fetchImpl), { fresh, now });
  if (fresh && status === 429) throw new TaskServiceError({ kind: 'rate-limited', status });
  const app = isRecord(body) && isRecord(body.app) ? body.app : null;
  if (status !== 200 || !isRecord(body) || body.kind !== 'person' || app?.workspaceId !== connection.workspaceId
    || app.clientId !== clientId || !Array.isArray(app.scopes) || !app.scopes.includes('tasks:decide')) return null;
  return { fields, name: typeof body.name === 'string' ? body.name : '', answers: app.scopes.includes('tasks:write') };
}

/** Home as the workspace's connection read it, with the requests a signed-in
 * person may answer marked as theirs. Home is never read as the person: Ntasks
 * lets them into every project of their workspace, so that answer could name one
 * the connection does not reach. */
function homeForPerson(home: Record<string, unknown>, prefixes: ReadonlySet<string>) {
  if (!Array.isArray(home.asks)) return home;
  const theirs = (ask: unknown) => isRecord(ask) && typeof ask.taskId === 'string' && prefixes.has(ask.taskId.split('-', 1)[0]!);
  return { ...home, canDecide: true, asks: home.asks.map(ask => theirs(ask) ? { ...ask, canDecide: true } : ask) };
}

/** `now` dates the summary refresh after an answer; a caller that drives the
 * passive refresh on its own clock passes the same one, so the two agree. */
export async function handleHostedTaskService(request: Request, env: IngestEnv, context: WorkspaceContext,
  fetchImpl: typeof fetch = fetch, now: () => number = Date.now): Promise<Response> {
  const selected = hostedTaskRequest(request);
  if (!selected || context.entryProfile !== 'hosted' || context.principalKind !== 'person' || selected.action !== context.action) {
    return json({ error: 'forbidden' }, 403);
  }
  const url = new URL(request.url);
  if (selected.kind === 'app' && (!context.allowedActions.includes('tasks.decide') || url.search)) {
    return json({ error: 'forbidden' }, 403);
  }
  let body: unknown;
  if (request.method !== 'GET') {
    try {
      body = JSON.parse(await readBoundedJsonText(request, selected.kind === 'app' ? APP_REQUEST_BYTES : REQUEST_BYTES));
    } catch { return json({ error: 'invalid_request' }, 400); }
    if (selected.kind === 'app' && (!isRecord(body) || Object.keys(body).length > 0)) {
      return json({ error: 'forbidden' }, 403);
    }
  }
  const fresh = request.method !== 'GET';
  let lost: Response | null = null;
  try {
    const connection = await readHostedTaskConnection(env, fetchImpl, { shared: !fresh, now });
    if (!connection) return selected.kind === 'status' ? status(false) : json({ error: 'task_service_not_connected' }, 503);
    const { workspaceId, credential } = connection;
    const clientId = ntasksAppClientId(credential.fields);
    const canWrite = context.allowedActions.includes('tasks.write') && connection.writable;
    if (selected.kind === 'status') {
      return json({ connected: true, origin: connection.origin, projects: connection.projects, required: true, writable: canWrite,
        app: clientId === null ? null : { clientId, workspaceId } });
    }
    if (selected.kind === 'app') {
      // Ntasks answers the app it already has for this address. A saved client id
      // can belong to another address, such as the one a moved workspace was
      // opened at before, where Ntasks would refuse to return the person here.
      const registration = await registerNtasksApp(credential.fields, `${url.origin}/tasks/signed-in`, fetchImpl).catch(error => {
        if (clientId !== null && error instanceof TaskServiceError) return null;
        throw error;
      });
      if (!registration?.registered) {
        // While Ntasks cannot register the Tower, the saved client id may still sign in.
        if (clientId !== null && registration?.error !== 'invalid_redirect_uri') return json({ clientId, held: false });
        return json({ error: registration?.error ?? 'refused', detail: 'Ntasks could not register this Tower.' }, 502);
      }
      if (registration.clientId !== clientId && !await saveNtasksAppClientId(env, credential, registration.clientId)) {
        return json({ error: 'task_service_changed' }, 409);
      }
      return json({ clientId: registration.clientId, held: registration.held });
    }
    const named = request.headers.get('x-ntasks-workspace');
    if (named !== null && named !== workspaceId) return json({ error: 'not_found' }, 404);
    const { pathname, search, searchParams } = url;
    if (pathname === '/api/workspaces') return json({ workspaces: [{ workspaceId, name: 'Task workspace', role: 'member' }] });
    if (pathname === '/api/access/me') {
      const person = await personFor(connection, selected.token, fetchImpl, { fresh, now });
      return json({ name: person?.name ?? 'Tower member', deploymentAdmin: false });
    }
    const view = hostedTaskView(connection, context);
    if (pathname === '/api/tasks/projects') return json({ projects: view.catalog });
    const scopes = [...searchParams.getAll('project'), ...searchParams.getAll('area')];
    if (scopes.length > 1 || scopes.some(project => !view.ids.has(project))) return json({ error: 'not_found' }, 404);
    if (pathname === NEEDS_EVERY_PROJECT && !view.everyProject) return json({ error: 'not_found' }, 404);
    const kept = request.method === 'GET' && !view.everyProject && Object.hasOwn(KEPT_TO_PERSON, pathname)
      ? KEPT_TO_PERSON[pathname as keyof typeof KEPT_TO_PERSON] : null;
    if (request.method === 'GET' && !view.everyProject && NEEDS_ONE_PROJECT.has(pathname) && scopes.length === 0) {
      return json({ error: 'not_found' }, 404);
    }
    // `agent-stats` has a task id's shape but names the model statistics.
    const taskPrefix = /^\/api\/(?:tasks|gates)\/(?!agent-stats$)([a-z0-9]+)-[a-z0-9]+(?:\.|\/|$)/u.exec(pathname)?.[1];
    if (taskPrefix && !view.prefixes.has(taskPrefix)) return json({ error: 'not_found' }, 404);
    const area = areaReadOf(pathname);
    if (area !== null && !view.ids.has(area)) return json({ error: 'not_found' }, 404);
    // A bounded project's id starts with its Area's prefix, so one named under
    // another Area's address is refused here rather than left to Ntasks.
    const bounded = area === null ? undefined : /\/projects\/([a-z0-9]+)-[a-z0-9.]+$/u.exec(pathname)?.[1];
    if (bounded !== undefined && view.catalog.find(project => project.projectId === area)?.prefix !== bounded) {
      return json({ error: 'not_found' }, 404);
    }
    if (isAreaIcon(pathname)) {
      const { status: code, image } = await readNtasksIcon(credential.fields, { path: pathname + search, workspaceId }, fetchImpl);
      if (image) return new Response(image.bytes, { headers: { 'content-type': image.contentType, 'cache-control': 'private, no-cache',
        'x-content-type-options': 'nosniff', 'content-security-policy': ICON_POLICY } });
      if (code === 400 || code === 404) return json({ error: code === 400 ? 'invalid_request' : 'not_found' }, code);
      return noAnswer(code);
    }
    if (selected.kind === 'write' && !canWrite) return json({ error: 'forbidden' }, 403);
    const writesTo = bodyProject(body);
    if (request.method !== 'GET' && (writesTo === null || !view.ids.has(writesTo))) return json({ error: 'not_found' }, 404);
    const needsPerson = selected.kind === 'decide' || pathname === '/api/tasks/capabilities';
    const person = needsPerson && context.allowedActions.includes('tasks.decide') ? await personFor(connection, selected.token, fetchImpl, { fresh, now }) : null;
    // Asked beside Home, which still loads when Ntasks does not say who is reading it.
    const homeReader = pathname === '/api/home' && canWrite && context.allowedActions.includes('tasks.decide')
      ? personFor(connection, selected.token, fetchImpl, { fresh, now }).catch(() => null) : null;
    if (selected.kind === 'decide') {
      if (!person) return json({ error: 'sign_in_required', detail: 'Sign in to Ntasks to record a decision.' }, 401);
      // Ntasks may include the name of another project in an error to a
      // person who can reach it directly. Forward only decisions on this map.
      const present = view.catalog.find(project => project.projectId === writesTo);
      if (present?.prefix !== taskPrefix || isRecord(body) && body.duplicateOf !== undefined
        && (typeof body.duplicateOf !== 'string' || !view.catalog.some(project => (body.duplicateOf as string).startsWith(`${project.prefix}-`)))) {
        return json({ error: 'not_found' }, 404);
      }
    }
    if (request.method !== 'GET' && !await connection.stillCurrent()) return json({ error: 'task_service_changed' }, 409);
    const key = request.headers.get('idempotency-key');
    if (key !== null && !KEY.test(key)) return json({ error: 'invalid_request' }, 400);
    if (request.method !== 'GET') lost = answerLost(key !== null);
    const { status: code, body: answered } = await callNtasks(selected.kind === 'decide' ? person!.fields : credential.fields, {
      method: request.method, path: pathname + search, workspaceId,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(key === null ? {} : { idempotencyKey: key }),
      ...(selected.kind === 'write' ? { onBehalfOf: `tower:${context.principalId}` } : {}),
    }, fetchImpl);
    // A customer server's outbound proxy answers a failed connection this way. Ntasks's own refusals say why.
    if (code >= 500 && answered === null) throw new TaskServiceError({ kind: 'http', status: code });
    // Refused before Ntasks read it, so a change was not saved either.
    if (code === 429) return noAnswer(code);
    const sees = taskIn(view.prefixes);
    const reply = view.everyProject ? answered : withoutHiddenLinks(answered, sees);
    if (!view.everyProject && (taskPrefix || bounded)) {
      // A refusal can name the task's new ID.
      if (code === 404 || ofHiddenTask(reply, sees)) return json({ error: 'not_found' }, 404);
      // A history names no task, so its task is read beside it.
      if (code === 200 && pathname.endsWith('/history')) {
        const project = scopes.length > 0 ? `?project=${encodeURIComponent(scopes[0]!)}` : '';
        const about = await callNtasks(credential.fields, { method: 'GET', path: pathname.slice(0, -'/history'.length) + project, workspaceId }, fetchImpl);
        if (about.status !== 200 && about.status !== 404) return noAnswer(about.status);
        if (!isRecord(about.body) || !isRecord(about.body.task) || ofHiddenTask(about.body, sees)) return json({ error: 'not_found' }, 404);
      }
    }
    if (selected.kind === 'decide' && code >= 200 && code < 300 && isRecord(reply) && isRecord(reply.task)
      && isRecord(reply.task.answer) && reply.task.id === pathname.split('/')[3]) {
      // The answer is already recorded. A summary failure must never ask
      // the person to submit it a second time.
      await refreshHostedTaskSummary(env, { fetchImpl, now, afterAnswer: connection }).catch(() => false);
    }
    if (homeReader && code === 200 && isRecord(reply) && (await homeReader)?.answers) return json(homeForPerson(reply, view.prefixes));
    if (pathname === '/api/tasks/capabilities' && code === 200 && isRecord(reply)) {
      const operations = Array.isArray(reply.operations) ? reply.operations : [];
      const keys = new Set<unknown>(view.catalog.map(project => project.logicalKey));
      return json({ ...reply, writable: canWrite && reply.writable === true,
        ...(Array.isArray(reply.writableAreas) ? { writableAreas: canWrite ? reply.writableAreas.filter(key => keys.has(key)) : [] } : {}),
        operations: canWrite ? [...operations.filter(operation => operation !== 'deliver'), ...(person ? DECISIONS : [])] : [],
        editableFields: canWrite ? reply.editableFields : [] });
    }
    if (code === 401 || code === 403) return selected.kind === 'decide' ? json(reply, code) : noAnswer(code);
    if (kept && code === 200) {
      const filtered = keptToPerson(reply, kept, view.ids, sees);
      return filtered ? json(filtered) : noAnswer();
    }
    return code === 204 ? new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } }) : json(reply, code);
  } catch (error) {
    // A redirect ends before Ntasks reads the change. Any other failure after it was sent may have lost only the answer.
    if (lost && !(error instanceof TaskServiceError && error.failure.kind === 'redirect')) return lost;
    // The first read of every request checks the key, so a refused one lands here.
    const code = error instanceof TaskServiceError && ['access', 'rate-limited'].includes(error.failure.kind) ? error.failure.status : undefined;
    return selected.kind === 'status' ? status(null, failureText(code)) : noAnswer(code);
  }
}
