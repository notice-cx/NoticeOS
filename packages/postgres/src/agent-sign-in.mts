// Agent sign-in's authorization server: the identity engine's
// maintained OAuth 2.1 provider behind fixed routes only. MCP clients discover
// it from the MCP endpoint's resource metadata, register themselves, send the
// person's browser to authorize, and exchange the code for a JWT access token
// bound to NoticeOS's one MCP endpoint.
//
// The person-facing steps happen on one Tower page (AGENT_ACCESS_PAGE): it
// signs the person in with the ordinary email code, then asks whether to allow
// the agent. One approval covers every workspace the person belongs to, now
// and later; each call names its workspace, and admission checks the person's
// membership and role there, so a viewer's agent only reads in that workspace.
import { CompiledQuery, sql } from 'kysely';
import { oauthProviderAuthServerMetadata, verifyOAuthQueryParams } from '@better-auth/oauth-provider';
import { isValidIP, normalizeIP } from '@better-auth/core/utils/ip';
import { createBrowserRequestPolicy, WORKSPACE_SESSION_HEADER } from '../../../scripts/browser-request-policy.mjs';
import { AGENT_ACCESS_PATHS, AGENT_DEFAULT_SCOPES, AGENT_OAUTH_ROUTES, AGENT_QUERY, AGENT_SCOPES, OFFLINE_ACCESS, AUTHORIZATION_SERVER_METADATA_PATH,
  PROTECTED_RESOURCE_METADATA_PATH, protectedResourceMetadata } from '../../../scripts/agent-access.mjs';
import { readBoundedJsonText } from '../../../scripts/bounded-json-body.mjs';
import { endAgentAccess } from '../../../scripts/end-agent-access.mjs';
import { identityEngine, openIdentityDatabase, validateIdentityOptions, UUID, IdentityRefused,
  type IdentityOptions } from './identity-engine.mjs';

export interface AgentSignInOptions extends IdentityOptions {
  /** Supplied by a trusted outer server adapter, never a browser claim. */
  readonly peerAddress: string;
}
export interface AgentSignIn {
  /** Answers one agent sign-in request, or null when the path is not one. */
  handle(request: Request): Promise<Response | null>;
  close(): Promise<void>;
}
/** Every path this adapter answers, for a router choosing where to send it. */
export function isAgentSignInPath(pathname: string): boolean {
  return pathname === AUTHORIZATION_SERVER_METADATA_PATH || pathname === PROTECTED_RESOURCE_METADATA_PATH
    || Object.hasOwn(AGENT_OAUTH_ROUTES, pathname) || (Object.values(AGENT_ACCESS_PATHS) as string[]).includes(pathname);
}

const BODY_BYTES = 16 * 1024;
const AUTHORIZE_PATH = '/api/auth/oauth2/authorize';
/** Only a person's browser opens the authorize address, as a page, so its
 * answer is always a redirect. The library answers a script with JSON and
 * tells the two apart by these headers, but a customer server hands each
 * visit to this Worker as a fetch of its own, which marks it as a script's. */
const SCRIPT_HEADERS: readonly string[] = ['accept', 'sec-fetch-mode'];
function refuse(): never { throw new IdentityRefused('Agent sign-in refused'); }
function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { 'cache-control': 'no-store' } });
}
function record(text: string, allowed: readonly string[]): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(text); } catch { refuse(); }
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !allowed.includes(key))) refuse();
  return value as Record<string, unknown>;
}
/** A registration that omits application_type and redirects only to this
 * machine's loopback is a native app (RFC 8252 §7.3). Older MCP clients leave
 * it out, and the library's OIDC default, web, refuses loopback redirects. */
function nativeByDefault(body: string): string {
  let value: unknown;
  try { value = JSON.parse(body); } catch { return body; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return body;
  const metadata = value as Record<string, unknown>;
  const uris = metadata.redirect_uris;
  if (metadata.application_type !== undefined || !Array.isArray(uris) || uris.length === 0
    || !uris.every(uri => typeof uri === 'string' && /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?\//u.test(uri))) return body;
  return JSON.stringify({ ...metadata, application_type: 'native' });
}
function oauthQuery(value: unknown): string {
  if (typeof value !== 'string' || !AGENT_QUERY.test(value)) refuse();
  return value;
}
export function openAgentSignIn(input: AgentSignInOptions): AgentSignIn {
  const options = Object.freeze({ connectionString: input.connectionString, trustedOrigin: input.trustedOrigin, localTowerOrigin: input.localTowerOrigin,
    sessionSecret: input.sessionSecret });
  const origin = validateIdentityOptions(options);
  if (typeof input.peerAddress !== 'string' || !isValidIP(input.peerAddress)) refuse();
  const peer = normalizeIP(input.peerAddress);
  const policy = createBrowserRequestPolicy(origin, options.localTowerOrigin);
  let resources: ReturnType<typeof openIdentityDatabase> | undefined;
  let validated: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  const pending = new Set<Promise<unknown>>();
  async function database() {
    resources ??= openIdentityDatabase(options);
    const { database } = await resources;
    // Fail closed until the agent sign-in tables exist.
    validated ??= (async () => {
      const context = await identityEngine(database, options, { transaction: true, agents: true, validateSchema: true }).$context;
      await context.checkSchema?.();
    })();
    await validated;
    return database;
  }
  /** A fresh request carrying only what the library needs, with the trusted peer. */
  function forwarded(request: Request, path: string, body?: string, omitted: readonly string[] = []): Request {
    const headers = new Headers();
    for (const name of ['accept', 'authorization', 'content-type', 'cookie', 'origin', 'referer',
      'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'user-agent']) {
      if (omitted.includes(name)) continue;
      const value = request.headers.get(name); if (value !== null) headers.set(name, value);
    }
    headers.set('x-noticeos-trusted-peer', peer);
    return new Request(`${origin}${path}`, { method: request.method, headers, ...(body === undefined ? {} : { body }) });
  }
  async function library(request: Request, url: URL): Promise<Response> {
    if (request.method !== AGENT_OAUTH_ROUTES[url.pathname]) return json({ error: 'method_not_allowed' }, 405);
    let body: string | undefined;
    if (request.method === 'POST') {
      const type = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
      if (type !== 'application/x-www-form-urlencoded' && type !== 'application/json') return json({ error: 'invalid_request' }, 400);
      body = await request.text();
      if (body.length > BODY_BYTES) return json({ error: 'invalid_request' }, 400);
      if (url.pathname === '/api/auth/oauth2/register' && type === 'application/json') body = nativeByDefault(body);
    }
    const db = await database();
    // An omitted request uses the client's compatible defaults. Review scope
    // always needs an explicit request, even for a client registered for it.
    if (url.pathname === AUTHORIZE_PATH && !url.searchParams.has('scope')) {
      const clientId = url.searchParams.get('client_id');
      const [client] = clientId && clientId.length <= 512 ? (await sql<{ scopes: unknown }>`
        SELECT scopes FROM noticeos_identity.auth_oauth_client WHERE client_id=${clientId}`.execute(db)).rows : [];
      const scopes = client?.scopes;
      const defaults = [...AGENT_DEFAULT_SCOPES, OFFLINE_ACCESS].filter(scope =>
        scopes === null || (Array.isArray(scopes) && scopes.includes(scope)));
      if (client && defaults.length === 0) return json({ error: 'invalid_scope' }, 400);
      if (client) url.searchParams.set('scope', defaults.join(' '));
    }
    const engine = identityEngine(db, options, { transaction: true, agents: true, validateSchema: false, peer });
    return engine.handler(forwarded(request, url.pathname + url.search, body, url.pathname === AUTHORIZE_PATH ? SCRIPT_HEADERS : []));
  }
  /** What the page shows: the client's own name and address, and the access
   * it asks for. Never a grant; the query's signature is checked. */
  async function describe(request: Request): Promise<Response> {
    policy.assertEffect(request);
    const body = record(await readBoundedJsonText(request, BODY_BYTES), ['oauth_query']);
    const query = oauthQuery(body.oauth_query);
    if (!await verifyOAuthQueryParams(query, options.sessionSecret)) refuse();
    const params = new URLSearchParams(query);
    const clientId = params.get('client_id');
    if (!clientId || clientId.length > 512) refuse();
    const db = await database();
    const [client] = (await sql<{ name: string | null; uri: string | null; disabled: boolean | null }>`
      SELECT name, uri, disabled FROM noticeos_identity.auth_oauth_client WHERE client_id=${clientId}`.execute(db)).rows;
    if (!client || client.disabled) refuse();
    const engine = identityEngine(db, options, { transaction: true, agents: true, validateSchema: false, readOnlySession: true });
    const session = await engine.api.getSession({ headers: request.headers, query: { disableCookieCache: true, disableRefresh: true } });
    return json({ client: { name: client.name ?? clientId, uri: client.uri },
      scopes: (params.get('scope') ?? '').split(' ').filter(scope => Object.hasOwn(AGENT_SCOPES, scope)),
      signedIn: session !== null });
  }
  /** The signed-in person whose own tab sent this request, with its body. */
  async function fromPerson(request: Request, allowed: readonly string[]) {
    policy.assertEffect(request);
    const expectedSession = request.headers.get(WORKSPACE_SESSION_HEADER);
    if (!expectedSession || !UUID.test(expectedSession)) refuse();
    const body = record(await readBoundedJsonText(request, BODY_BYTES), allowed);
    const db = await database();
    const engine = identityEngine(db, options, { transaction: true, agents: true, validateSchema: false, peer });
    const session = await engine.api.getSession({ headers: request.headers, query: { disableCookieCache: true, disableRefresh: true } });
    if (!session || session.session.id !== expectedSession) refuse();
    return { body, db, engine, person: session.user.id };
  }
  async function endAccess(db: Awaited<ReturnType<typeof database>>, person: string, clientId: string): Promise<void> {
    await db.transaction().execute(async trx => {
      for (const statement of endAgentAccess('$1', '$2')) await trx.executeQuery(CompiledQuery.raw(statement, [person, clientId]));
    });
  }
  /** The person's decision. Returns where to send the browser next: the
   * agent's redirect with a code, or with access_denied. */
  async function approve(request: Request): Promise<Response> {
    const { body, db, engine, person } = await fromPerson(request, ['oauth_query', 'accept']);
    const query = oauthQuery(body.oauth_query);
    if (typeof body.accept !== 'boolean') refuse();
    if (!await verifyOAuthQueryParams(query, options.sessionSecret)) refuse();
    const clientId = new URLSearchParams(query).get('client_id');
    if (!clientId) refuse();
    // An agent renewing its token while it was disconnected can leave a refresh
    // token behind. A new permission must not bring that one back to life.
    const anew = body.accept && (await sql`SELECT 1 FROM noticeos_identity.auth_oauth_consent
      WHERE user_id=${person}::uuid AND client_id=${clientId}`.execute(db)).rows.length === 0;
    if (anew) await endAccess(db, person, clientId);
    const response = await engine.handler(forwarded(new Request(request.url, { method: 'POST', headers: new Headers({
      accept: 'application/json', 'content-type': 'application/json', cookie: request.headers.get('cookie') ?? '', origin }) }),
      '/api/auth/oauth2/consent', JSON.stringify({ accept: body.accept, oauth_query: query })));
    const result: unknown = response.status === 200 ? await response.json() : null;
    const next = result && typeof result === 'object' && 'url' in result ? result.url : undefined;
    if (typeof next !== 'string') refuse();
    // A renewal may have stored one more since. Nobody has this permission's
    // code yet, so every refresh token there is now is an older one.
    if (anew) await sql`DELETE FROM noticeos_identity.auth_oauth_refresh_token
      WHERE user_id=${person}::uuid AND client_id=${clientId}`.execute(db);
    return json({ url: next });
  }
  /** The agents this person allowed. A refresh token is stored at sign-in and
   * at each renewal, so the newest one says when the agent was last seen. */
  async function connected(request: Request): Promise<Response> {
    const { db, person } = await fromPerson(request, []);
    const { rows } = await sql<{ client_id: string; name: string | null; scopes: unknown; created_at: Date; seen_at: Date | null }>`
      SELECT DISTINCT ON (c.client_id) c.client_id, o.name, c.scopes, c.created_at,
        (SELECT max(r.created_at) FROM noticeos_identity.auth_oauth_refresh_token r
          WHERE r.user_id=c.user_id AND r.client_id=c.client_id) AS seen_at
      FROM noticeos_identity.auth_oauth_consent c JOIN noticeos_identity.auth_oauth_client o ON o.client_id=c.client_id
      WHERE c.user_id=${person}::uuid ORDER BY c.client_id, c.updated_at DESC`.execute(db);
    return json({ agents: rows.sort((left, right) => right.created_at.getTime() - left.created_at.getTime()).map(row => ({
      clientId: row.client_id, name: row.name ?? row.client_id,
      scopes: Object.keys(AGENT_SCOPES).filter(scope => Array.isArray(row.scopes) && row.scopes.includes(scope)),
      connectedAt: row.created_at.toISOString(), lastSeenAt: row.seen_at?.toISOString() ?? null })) });
  }
  async function disconnect(request: Request): Promise<Response> {
    const { body, db, person } = await fromPerson(request, ['clientId']);
    if (typeof body.clientId !== 'string' || body.clientId.length === 0 || body.clientId.length > 512) refuse();
    await endAccess(db, person, body.clientId);
    return json({ ok: true });
  }
  async function operation(request: Request): Promise<Response | null> {
    if (!(request instanceof Request) || request.url.length > 16384) refuse();
    const url = new URL(request.url);
    if (url.origin !== origin || url.username || url.password || url.hash) refuse();
    if (url.pathname === PROTECTED_RESOURCE_METADATA_PATH) {
      if (request.method !== 'GET' || url.search) return json({ error: 'not_found' }, 404);
      return Response.json(protectedResourceMetadata(origin), { headers: { 'cache-control': 'public, max-age=300' } });
    }
    if (url.pathname === AUTHORIZATION_SERVER_METADATA_PATH) {
      if (request.method !== 'GET' || url.search) return json({ error: 'not_found' }, 404);
      const engine = identityEngine(await database(), options, { transaction: true, agents: true, validateSchema: false });
      return oauthProviderAuthServerMetadata(engine as unknown as Parameters<typeof oauthProviderAuthServerMetadata>[0])(
        new Request(`${origin}/api/auth/.well-known/oauth-authorization-server`));
    }
    if (Object.hasOwn(AGENT_OAUTH_ROUTES, url.pathname)) return library(request, url);
    if (request.method !== 'POST' || url.search) return null;
    if (url.pathname === AGENT_ACCESS_PATHS.request) return describe(request);
    if (url.pathname === AGENT_ACCESS_PATHS.approve) return approve(request);
    if (url.pathname === AGENT_ACCESS_PATHS.connected) return connected(request);
    if (url.pathname === AGENT_ACCESS_PATHS.disconnect) return disconnect(request);
    return null;
  }
  return Object.freeze({
    handle(request: Request): Promise<Response | null> {
      if (closing) return Promise.reject(new IdentityRefused('Agent sign-in is closed'));
      const work = operation(request).catch((error: unknown) => {
        if (error instanceof IdentityRefused) return json({ error: 'refused' }, 403);
        throw new IdentityRefused('Agent sign-in failed');
      });
      pending.add(work);
      void work.then(() => pending.delete(work), () => pending.delete(work));
      return work;
    },
    close(): Promise<void> {
      closing ??= (async () => {
        await Promise.allSettled([...pending]);
        if (resources) { const opened = await resources.catch(() => undefined); await opened?.database.destroy(); }
      })();
      return closing;
    },
  });
}
