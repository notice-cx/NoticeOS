import { WORKSPACE_SELECTION_HEADER, WORKSPACE_SESSION_HEADER } from './browser-request-policy.mts';

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const BOARD_AUTH = new RegExp(`^Bearer noticeos-tasks/(${UUID})/(${UUID})(?:/([A-Za-z0-9._~-]{1,8192}))?$`, 'u');
const TASK = '[a-z0-9]+-[a-z0-9]+(?:\\.[0-9]+)*';
const TASK_READ = new RegExp(`^/api/tasks/${TASK}(?:/history)?$`, 'u');
const TASK_EDIT = new RegExp(`^/api/tasks/${TASK}$`, 'u');
const TASK_WRITE = new RegExp(`^/api/tasks/${TASK}/(?:close|comments)$`, 'u');
const TASK_DECIDE = new RegExp(`^/api/(?:tasks/${TASK}/(?:respond|choose|dismiss|dispute|accept|release)|gates/${TASK}/(?:resolve|decline|performed|steps))$`, 'u');
// Home and the Area list are workspace-wide reads: Ntasks answers them within
// the credential's grant. The ingest forwards them unchanged only to a person
// who reaches that whole grant.
const BOARD_READS = new Set(['/api/workspaces', '/api/access/me', '/api/home', '/api/areas', '/api/fields', '/api/changes', '/api/tasks',
  '/api/task-templates', '/api/tasks/projects', '/api/tasks/capabilities', '/api/tasks/search', '/api/tasks/wins', '/api/tasks/burndown', '/api/tasks/agent-stats']);
// The board reads a page may also make with its own workspace and session headers.
const PAGE_READS = new Set(['/api/tasks/capabilities', '/api/tasks/agent-stats']);
// One Area's reads: its overview, one of its goals, its project list, one
// project, and its icon. Ntasks answers each only for an Area the credential's
// grant reaches. The ID grammar is Ntasks's own.
const AREA_READ = new RegExp(`^/api/areas/([A-Za-z0-9_.-]{1,64})/(?:overview|goals/${UUID}|projects(?:/${TASK})?|icon)$`, 'u');

/** The Area a GET of one Area's page or icon reads, or null for any other address. */
export function areaReadOf(pathname: string): string | null {
  return AREA_READ.exec(pathname)?.[1] ?? null;
}

/** Whether `pathname` is an Area's icon, which Ntasks answers with an image rather than JSON. */
export function isAreaIcon(pathname: string): boolean {
  return areaReadOf(pathname) !== null && pathname.endsWith('/icon');
}

function taskOperation(pathname: string, method: string) {
  if (method === 'GET' && (BOARD_READS.has(pathname) || TASK_READ.test(pathname) || areaReadOf(pathname) !== null)) {
    return { kind: 'read', action: 'tasks.read' } as const;
  }
  if (method === 'POST' && TASK_DECIDE.test(pathname)) return { kind: 'decide', action: 'tasks.decide' } as const;
  if ((method === 'POST' && (pathname === '/api/tasks' || pathname === '/api/tasks/move' || TASK_WRITE.test(pathname)))
    || (method === 'PATCH' && TASK_EDIT.test(pathname))) return { kind: 'write', action: 'tasks.write' } as const;
  return null;
}

/** What the ingest can send to its deployment-configured Ntasks: the board
 * operations it forwards, and two requests of its own that no page can make,
 * its registration as a connected app and the version it reads before it. */
export function hostedTaskProviderOperation(pathname: string, method: string): boolean {
  return taskOperation(pathname, method) !== null || (method === 'POST' && pathname === '/api/auth/oauth2/register')
    || (method === 'GET' && pathname === '/api/version');
}

/** The embedded client's token hook carries the browser's captured selection.
 * Only the app's optional Ntasks token leaves NoticeOS, for personal decisions. */
export function hostedTaskAuthorization(workspaceId: string, sessionId: string, token: string | null): string {
  return `noticeos-tasks/${workspaceId}/${sessionId}${token === null ? '' : `/${token}`}`;
}

/** Whether the task route admits an operation only with the task board's
 * authorization. The Tower's other pages send it for these, and their own
 * workspace and session headers for every other request. */
export function needsBoardAuthorization(pathname: string, method: string): boolean {
  return taskOperation(pathname, method) !== null && !(method === 'GET' && PAGE_READS.has(pathname));
}

export function hostedTaskRequest(request: Request) {
  const { pathname } = new URL(request.url);
  const method = request.method;
  if (pathname === '/api/tasks/service' && method === 'GET') return { kind: 'status', action: 'tasks.read' } as const;
  if (pathname === '/api/tasks/service/app' && method === 'POST') return { kind: 'app', action: 'tasks.write' } as const;
  const browser = BOARD_AUTH.exec(request.headers.get('authorization') ?? '');
  if (!browser) {
    if (method === 'GET' && PAGE_READS.has(pathname)) {
      return { kind: 'read', action: 'tasks.read', token: null } as const;
    }
    return null;
  }
  const selection = { workspaceId: browser[1]!, sessionId: browser[2]!, token: browser[3] ?? null };
  const operation = taskOperation(pathname, method);
  return operation && { ...operation, ...selection };
}

/** Preserve the original browser evidence and reject ambiguous selectors. */
export function hostedTaskProof(request: Request, selected: NonNullable<ReturnType<typeof hostedTaskRequest>>): Request {
  if (!('workspaceId' in selected)) return request.clone();
  const headers = new Headers(request.headers);
  if (headers.has(WORKSPACE_SELECTION_HEADER) || headers.has(WORKSPACE_SESSION_HEADER)) throw new Error('Ambiguous task workspace.');
  headers.delete('authorization');
  headers.set(WORKSPACE_SELECTION_HEADER, selected.workspaceId);
  headers.set(WORKSPACE_SESSION_HEADER, selected.sessionId);
  return new Request(request.clone(), { headers });
}
