/** Agent sign-in: OAuth 2.1 for NoticeOS's one MCP endpoint,
 * as MCP's authorization specification defines it. These are the protocol
 * facts every side shares: the protected resource, the scopes an agent may
 * hold and the workspace actions each one grants, the discovery documents,
 * and the bearer challenges. The authorization server is the identity
 * engine's maintained OAuth provider (packages/postgres/src/agent-sign-in.mts);
 * the resource side is workspace admission, which rechecks the person's
 * membership and role in the named workspace on every call. Nothing here
 * grants anything by itself.
 *
 * One connection serves every feature in every workspace its person belongs
 * to: each tool names its workspace, and the person's current role there
 * bounds the token's scopes. No scope reaches a human decision, membership or
 * a protected operation.
 */

/** The identity engine's base path; the issuer is the origin plus this. */
export const AGENT_AUTH_BASE = '/api/auth';
/** The one Tower page for every person-facing step: sign in, choose the
 * workspace, approve or deny, or read that the request was refused. */
export const AGENT_ACCESS_PAGE = '/agent-access';
/** That page's two server calls, and the two of Settings > Connected agents. */
export const AGENT_ACCESS_PATHS = Object.freeze({
  request: '/api/agent-access/request',
  approve: '/api/agent-access/approve',
  connected: '/api/agent-access/connected',
  disconnect: '/api/agent-access/disconnect',
});
/** The maintained library endpoints a deployment exposes, and their methods.
 * Every other library route stays private. */
export const AGENT_OAUTH_ROUTES: Readonly<Record<string, string>> = Object.freeze({
  '/api/auth/oauth2/authorize': 'GET',
  '/api/auth/oauth2/token': 'POST',
  '/api/auth/oauth2/register': 'POST',
  '/api/auth/oauth2/revoke': 'POST',
  '/api/auth/jwks': 'GET',
});

/** The signed authorization query the provider hands the page; the page
 * passes it back unread. Never authority: the server checks its signature. */
export const AGENT_QUERY = /^[A-Za-z0-9\-._~*%+=&]{1,8192}$/u;
export type AgentAccessLanding = Readonly<{ kind: 'none' }> | Readonly<{ kind: 'agent'; query: string }> | Readonly<{ kind: 'refused' }>;
/** Capture at document entry: an agent page landing and its signed query, or
 * a sign-in request the provider refused. The refusal's own words stay in the
 * address: anyone can write a link that carries others. */
export function parseAgentAccessLanding(input: string): AgentAccessLanding {
  try {
    if (input.length > 9000) return Object.freeze({ kind: 'none' });
    const url = new URL(input);
    const query = url.search.slice(1);
    if (url.pathname !== AGENT_ACCESS_PAGE || !AGENT_QUERY.test(query) || url.username || url.password) return Object.freeze({ kind: 'none' });
    if (url.searchParams.has('error')) return Object.freeze({ kind: 'refused' });
    return Object.freeze({ kind: 'agent', query });
  } catch { return Object.freeze({ kind: 'none' }); }
}

/** The one MCP endpoint, and so the one protected resource. */
export const AGENT_RESOURCE_PATH = '/api/mcp';
/** The product's name, as sign-in metadata and each client show it. The name a
 * person gives the connection in their own client is theirs, and nothing here reads it. */
export const AGENT_RESOURCE_NAME = 'Notice';
export const AGENT_SERVER_INFO = Object.freeze({ name: 'notice', title: AGENT_RESOURCE_NAME, version: '1.0.0' });
export const ANALYSIS_REVIEW_SCOPE = 'analysis:review';
/** The workspace actions each scope grants. Write implies read: a token that
 * may change tasks may also see them. */
export const AGENT_SCOPES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'tasks:read': Object.freeze(['tasks.read']),
  'tasks:write': Object.freeze(['tasks.read', 'tasks.write']),
  'evidence:read': Object.freeze(['evidence.read']),
  [ANALYSIS_REVIEW_SCOPE]: Object.freeze(['analysis.read', 'analysis.complete']),
});
export const AGENT_DEFAULT_SCOPES = Object.freeze(Object.keys(AGENT_SCOPES).filter(scope => scope !== ANALYSIS_REVIEW_SCOPE));
/** Requested by clients that want a refresh token; it grants no action. */
export const OFFLINE_ACCESS = 'offline_access';
export const AGENT_ACCESS_SECONDS = 3600;
export const AGENT_REFRESH_SECONDS = 30 * 86_400;

/** An address of letters, digits, dots, hyphens and a port: one that a shell
 * command and a Markdown code span carry unchanged. A URL's host may hold `$(`,
 * a backtick or `;`, which a shell runs. */
const PLAIN_ORIGIN = /^https?:\/\/[A-Za-z0-9.-]+(?::\d+)?$/u;
/** The terminal commands that add a server's MCP endpoint to each client and
 * open its sign-in, or null for an address no command can carry. Codex signs in
 * as it adds the server. `name` is what the client calls the connection. */
export function agentConnectCommands(name: 'notice' | 'ntasks', origin: string): Readonly<{ claude: string; codex: string }> | null {
  if (!PLAIN_ORIGIN.test(origin)) return null;
  const endpoint = origin + AGENT_RESOURCE_PATH;
  return Object.freeze({ claude: `claude mcp add --scope user --transport http ${name} ${endpoint}\nclaude mcp login ${name}`,
    codex: `codex mcp add ${name} --url ${endpoint}` });
}

/** What signs an already connected agent in again with the access to review:
 * Claude Code adds the access its last call was refused for. Codex asks for
 * what `--scopes` names. That includes the scope for renewing the sign-in, so
 * that renewal does not depend on the client adding it. */
export const AGENT_REVIEW_COMMANDS = Object.freeze({ claude: 'claude mcp login notice',
  codex: `codex mcp login notice --scopes evidence:read,${ANALYSIS_REVIEW_SCOPE},${OFFLINE_ACCESS}` });

export function agentIssuer(origin: string): string { return origin + AGENT_AUTH_BASE; }
export function agentResourceUri(origin: string): string { return origin + AGENT_RESOURCE_PATH; }
/** RFC 8414 path insertion for an issuer with a path. */
export const AUTHORIZATION_SERVER_METADATA_PATH = `/.well-known/oauth-authorization-server${AGENT_AUTH_BASE}`;
/** RFC 9728 path insertion for the protected resource. */
export const PROTECTED_RESOURCE_METADATA_PATH = `/.well-known/oauth-protected-resource${AGENT_RESOURCE_PATH}`;
/** `scopes_supported` is what a client asks for before any call was refused, so
 * it leaves out the review scope; a refused call names that one. */
export function protectedResourceMetadata(origin: string): Record<string, unknown> {
  return {
    resource: agentResourceUri(origin),
    authorization_servers: [agentIssuer(origin)],
    scopes_supported: AGENT_DEFAULT_SCOPES,
    bearer_methods_supported: ['header'],
    resource_name: AGENT_RESOURCE_NAME,
  };
}

/** The bearer credential a request carries: none, one token, or a malformed
 * Authorization header (refused, never ignored). */
export function bearerToken(headers: Headers): string | null | false {
  const value = headers.get('authorization');
  if (value === null) return null;
  const match = /^Bearer ([A-Za-z0-9\-._~+/]{16,4096}=*)$/iu.exec(value);
  return match ? match[1]! : false;
}
/** The actions a set of granted scopes allows, before the person's role is
 * applied. Unknown scopes grant nothing. */
export function agentActions(scopes: readonly string[]): readonly string[] {
  const actions = new Set<string>();
  for (const scope of scopes) for (const action of AGENT_SCOPES[scope] ?? []) actions.add(action);
  if (actions.has('evidence.read') || actions.has('analysis.read')) actions.add('mcp.connect');
  return Object.freeze([...actions].sort());
}
export function scopesSatisfy(granted: readonly string[], required: readonly string[]): boolean {
  const actions = agentActions(granted);
  return required.every(scope => (AGENT_SCOPES[scope] ?? ['(none)']).every(action => actions.includes(action)));
}

function quoted(value: string): string { return `"${value.replace(/["\\]/gu, '')}"`; }
/** RFC 6750 §3 and MCP's scope challenge: 401 when a token is missing or
 * invalid, 403 when it lacks a scope. The body is JSON for humans; clients
 * read the header. */
export function bearerChallenge(origin: string,
  failure?: { readonly error: 'invalid_token' | 'insufficient_scope'; readonly scopes?: readonly string[] }): Response {
  const scope = (failure?.scopes ?? AGENT_DEFAULT_SCOPES).join(' ');
  const parts = [
    ...(failure ? [`error=${quoted(failure.error)}`] : []),
    `resource_metadata=${quoted(origin + PROTECTED_RESOURCE_METADATA_PATH)}`,
    `scope=${quoted(scope)}`,
  ];
  return new Response(JSON.stringify({ error: failure?.error ?? 'unauthorized' }), {
    status: failure?.error === 'insufficient_scope' ? 403 : 401,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'www-authenticate': `Bearer ${parts.join(', ')}` },
  });
}
