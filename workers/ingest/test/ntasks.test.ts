import { env } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import { connectCredential } from '../src/credential-connect.js';
import { putCredential, resolveCredential } from '../src/credentials.js';
import { callNtasks, checkNtasks, ntasksOrigin } from '../src/ntasks.js';
import { handleTaskService, handleTaskServiceApp } from '../src/routes/task-service.js';
import { OPERATOR_TOKEN } from './fixtures.js';
import { forgetCredentials } from './helpers.js';

// An Ntasks Worker is answered here by stubbed fetches; nothing leaves the test.
const fields = { NTASKS_URL: 'https://ntasks.example.com', NTASKS_TOKEN: 'synthetic-service-token' };
/** Read per test: the store binding is the test's own. */
const inProfile = (profile: string) => ({ ...env, NOTICEOS_WORKSPACE_PROFILE: profile });
const projects = () => Response.json({ projects: [{ projectId: 'p1', logicalKey: 'example.com', displayName: 'Example', prefix: 'ex' }] });
/** An Ntasks where the credential reaches one project and holds `access` in its workspace, as list_workspaces answers. */
const ntasksWith = (access = ['tasks:read', 'tasks:write', 'tasks:backup']): typeof fetch => async input =>
  new URL(String(input)).pathname === '/api/mcp'
    ? Response.json({ jsonrpc: '2.0', id: 1, result: { content: [], structuredContent: { guideVersion: 'v1',
      workspaces: [{ workspaceId: 'w1', name: 'Example', role: 'operator', status: 'active', access }] } } })
    : projects();

function door(body: unknown, { token = OPERATOR_TOKEN, method = 'POST', origin }: { token?: string; method?: string; origin?: string } = {}) {
  return new Request('http://ingest.local/api/task-service', { method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(origin ? { origin } : {}) },
    ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) });
}

afterEach(async () => { await forgetCredentials(['ntasks']); });

it('accepts HTTPS and local HTTP addresses with no path, and refuses the rest', () => {
  expect(ntasksOrigin('https://ntasks.example.com/')).toBe('https://ntasks.example.com');
  expect(ntasksOrigin('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787');
  expect(ntasksOrigin('http://host.docker.internal:8787')).toBe('http://host.docker.internal:8787');
  for (const value of ['http://ntasks.example.com', 'https://ntasks.example.com/api', 'https://user:pw@ntasks.example.com', 'https://ntasks.example.com/?a=1', 'ftp://ntasks.example.com', '']) {
    expect(() => ntasksOrigin(value), value).toThrow();
  }
});

it('sends the credential, the retry key and the MCP version, and never follows a redirect', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    expect(String(input)).toBe('https://ntasks.example.com/api/mcp');
    expect(init?.redirect).toBe('manual');
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer synthetic-service-token');
    expect(headers.get('idempotency-key')).toBe('key-12345678');
    expect(headers.get('mcp-protocol-version')).toBe('2025-06-18');
    expect(headers.get('x-ntasks-on-behalf-of')).toBe('claude');
    return Response.json({ jsonrpc: '2.0', id: 1, result: {} });
  });
  expect(await callNtasks(fields, { method: 'POST', path: '/api/mcp', body: '{}', idempotencyKey: 'key-12345678', onBehalfOf: 'claude' }, fetchImpl))
    .toEqual({ status: 200, body: { jsonrpc: '2.0', id: 1, result: {} } });
  await expect(callNtasks(fields, { method: 'GET', path: '/api/tasks/projects' }, async () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example.com' } })))
    .rejects.toMatchObject({ failure: { kind: 'redirect', status: 302 } });
  await expect(callNtasks(fields, { method: 'GET', path: '/api/tasks/projects' }, async () => { throw new TypeError('connection refused'); }))
    .rejects.toMatchObject({ failure: { kind: 'network' } });
});

it('proves a credential by the projects it reaches', async () => {
  expect(await checkNtasks(fields, ntasksWith())).toEqual({ outcome: 'answered', facts: { projects: 1 } });
  expect(await checkNtasks(fields, async () => Response.json({ error: 'invalid_token' }, { status: 401 })))
    .toMatchObject({ outcome: 'refused', fix: { kind: 'replace' } });
  expect(await checkNtasks(fields, async () => { throw new TypeError('down'); })).toMatchObject({ outcome: 'unreachable' });
  expect(await checkNtasks({ ...fields, NTASKS_URL: 'http://ntasks.example.com' }, ntasksWith())).toMatchObject({ outcome: 'invalid' });
});

it('refuses a credential made without the backup choice, which the nightly backup needs', async () => {
  expect(await checkNtasks(fields, ntasksWith(['tasks:read', 'tasks:write'])))
    .toEqual({ outcome: 'refused', facts: { projects: 1 }, fix: { kind: 'replace' }, failure: { kind: 'backup-missing' } });
  expect(await connectCredential(inProfile('standalone'), { provider: 'ntasks', fields }, { fetchImpl: ntasksWith(['tasks:read']) }))
    .toMatchObject({ ok: true, verdict: 'refused', failure: { kind: 'backup-missing' } });
  expect((await resolveCredential(inProfile('standalone'), 'ntasks', 'store-only')).source).toBe('none');
});

it('connects separate task backup access only when it covers the active project workspace', async () => {
  const workspaceId = crypto.randomUUID(), differentId = crypto.randomUUID();
  const backupToken = `ntasks_service.${crypto.randomUUID()}`;
  const paired = { ...fields, NTASKS_WORKSPACE_ID: workspaceId, NTASKS_BACKUP_TOKEN: backupToken };
  const backupReads = vi.fn();
  const fixture = (primary: string, status: string): typeof fetch => async (input, init) => {
    if (new URL(String(input)).pathname === '/api/tasks/projects') return projects();
    const headers = new Headers(init?.headers);
    const backup = headers.get('authorization') === `Bearer ${backupToken}`;
    if (backup) backupReads(headers.get('x-ntasks-workspace'));
    return Response.json({ result: { structuredContent: { workspaces: [backup
      ? { workspaceId, status: 'active', access: ['tasks:backup'] }
      : { workspaceId: primary, status, access: ['tasks:read'] }] } } });
  };
  for (const [primary, status] of [[differentId, 'active'], [workspaceId, 'suspended']] as const) {
    expect(await connectCredential(inProfile('standalone'), { provider: 'ntasks', fields: paired }, { fetchImpl: fixture(primary, status) }))
      .toMatchObject({ verdict: 'refused', failure: { kind: 'backup-missing' } });
  }
  expect(backupReads).not.toHaveBeenCalled();
  expect((await resolveCredential(inProfile('standalone'), 'ntasks', 'store-only')).source).toBe('none');
  expect(await connectCredential(inProfile('standalone'), { provider: 'ntasks', fields: paired }, { fetchImpl: fixture(workspaceId, 'active') }))
    .toMatchObject({ verdict: 'accepted' });
  expect(backupReads).toHaveBeenCalledExactlyOnceWith(workspaceId);
  expect((await resolveCredential(inProfile('standalone'), 'ntasks', 'store-only')).source).toBe('store');
});

it('stores an Ntasks connection only after Ntasks accepts it, and only on a standalone installation', async () => {
  expect(await connectCredential(inProfile('standalone'), { provider: 'ntasks', fields }, { fetchImpl: async () => Response.json({}, { status: 401 }) }))
    .toMatchObject({ ok: true, verdict: 'refused' });
  expect((await resolveCredential(inProfile('standalone'), 'ntasks', 'store-only')).source).toBe('none');
  expect(await connectCredential(inProfile('standalone'), { provider: 'ntasks', fields }, { fetchImpl: ntasksWith() }))
    .toMatchObject({ ok: true, verdict: 'accepted', facts: { projects: 1 } });
  expect((await resolveCredential(inProfile('standalone'), 'ntasks', 'store-only')).fields).toEqual(fields);
  expect(await connectCredential(inProfile('hosted'), { provider: 'ntasks', fields }, { fetchImpl: ntasksWith() }))
    .toMatchObject({ ok: false, error: 'not_supported' });
});

it('answers the Tower client id saved beside the service credential, and none that is not one', async () => {
  expect(await putCredential(inProfile('standalone'), { provider: 'ntasks', fields: { ...fields, NTASKS_APP_CLIENT_ID: 'tower-client_1' } })).toMatchObject({ ok: true });
  expect(await (await handleTaskService(door(null, { method: 'GET' }), inProfile('standalone'))).json())
    .toEqual({ connected: true, origin: 'https://ntasks.example.com', appClientId: 'tower-client_1' });
  expect(await putCredential(inProfile('standalone'), { provider: 'ntasks', fields: { ...fields, NTASKS_APP_CLIENT_ID: 'not a client id' } })).toMatchObject({ ok: true });
  expect(await (await handleTaskService(door(null, { method: 'GET' }), inProfile('standalone'))).json())
    .toEqual({ connected: true, origin: 'https://ntasks.example.com', appClientId: null });
});

it('forwards one call for the operator, and says why when Ntasks gave no answer', async () => {
  expect((await handleTaskService(door({ method: 'GET', path: '/api/changes?after=0' }, { token: 'wrong' }), inProfile('standalone'))).status).toBe(401);
  expect((await handleTaskService(door({ method: 'GET', path: '/api/changes' }, { origin: 'https://evil.example.com' }), inProfile('standalone'))).status).toBe(403);
  expect((await handleTaskService(door({ method: 'GET', path: '/api/changes' }), inProfile('hosted'))).status).toBe(403);
  expect(await (await handleTaskService(door(null, { method: 'GET' }), inProfile('standalone'))).json()).toEqual({ connected: false, origin: null, appClientId: null });
  expect(await (await handleTaskService(door({ method: 'GET', path: '/api/changes?after=0' }), inProfile('standalone'))).json())
    .toEqual({ answered: false, reason: 'not-connected' });

  expect(await putCredential(inProfile('standalone'), { provider: 'ntasks', fields })).toMatchObject({ ok: true });
  expect(await (await handleTaskService(door(null, { method: 'GET' }), inProfile('standalone'))).json())
    .toEqual({ connected: true, origin: 'https://ntasks.example.com', appClientId: null });
  const seen: string[] = [];
  const answer = await handleTaskService(door({ method: 'GET', path: '/api/changes?after=4&limit=200' }), inProfile('standalone'), async input => {
    seen.push(String(input)); return Response.json({ events: [], lastSeq: 4 });
  });
  expect(await answer.json()).toEqual({ answered: true, status: 200, body: { events: [], lastSeq: 4 } });
  expect(seen).toEqual(['https://ntasks.example.com/api/changes?after=4&limit=200']);
  // The nightly backup reads Ntasks's backup route, page token and all.
  expect(await (await handleTaskService(door({ method: 'GET', path: '/api/backup?page=WyJhIiwxXQ' }), inProfile('standalone'), async input => {
    seen.push(String(input)); return Response.json({ format: 'ntasks-backup-v1', table: 'tasks', rows: [], next: null });
  })).json()).toMatchObject({ answered: true, status: 200 });
  expect(seen.at(-1)).toBe('https://ntasks.example.com/api/backup?page=WyJhIiwxXQ');
  expect(await (await handleTaskService(door({ method: 'GET', path: '/api/tasks/ex-1' }), inProfile('standalone'),
    async () => Response.json({ error: 'not_found' }, { status: 404 }))).json()).toEqual({ answered: true, status: 404, body: { error: 'not_found' } });
  expect(await (await handleTaskService(door({ method: 'GET', path: '/api/tasks' }), inProfile('standalone'),
    async () => { throw new TypeError('down'); })).json()).toEqual({ answered: false, reason: 'network' });

  for (const call of [{ method: 'DELETE', path: '/api/tasks' }, { method: 'GET', path: '/api/auth/session' }, { method: 'GET', path: '/api/../admin' }, { method: 'GET', path: '/api/backup/x' },
    { method: 'GET', path: '/api/tasks', body: '{}' }, { method: 'POST', path: '/api/tasks', idempotencyKey: 'short' }, { method: 'GET', path: '/api/tasks', extra: 1 },
    { method: 'POST', path: '/api/mcp', onBehalfOf: 'two words' }, { method: 'POST', path: '/api/mcp', onBehalfOf: '' }]) {
    expect((await handleTaskService(door(call), inProfile('standalone'), async () => { throw new Error('must not be called'); })).status, JSON.stringify(call)).toBe(400);
  }
});

const SIGNED_IN = 'https://tower.example.com/tasks/signed-in';
const HOME_SIGNED_IN = 'http://tower.local:5173/tasks/signed-in';
function appDoor(body: unknown) {
  return new Request('http://ingest.local/api/task-service/app', { method: 'POST',
    headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
}
const savedClientId = async () => (await (await handleTaskService(door(null, { method: 'GET' }), inProfile('standalone'))).json() as { appClientId: string | null }).appClientId;

it('asks Ntasks for the Tower’s app at each address with the service credential, and saves the first client id', async () => {
  expect(await (await handleTaskServiceApp(appDoor({ redirectUri: SIGNED_IN }), inProfile('standalone'))).json())
    .toEqual({ answered: false, reason: 'not-connected' });
  expect(await putCredential(inProfile('standalone'), { provider: 'ntasks', fields })).toMatchObject({ ok: true });
  const registrations: unknown[] = [];
  const ntasks = vi.fn<typeof fetch>(async (input, init) => {
    if (String(input) === 'https://ntasks.example.com/api/version') return Response.json({ version: 78, oldest: 1 });
    expect(String(input)).toBe('https://ntasks.example.com/api/auth/oauth2/register');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer synthetic-service-token');
    const metadata = JSON.parse(String(init?.body)) as { redirect_uris: string[] };
    registrations.push(metadata);
    // Ntasks registers one app per address, and holds a home-network one until an owner allows it.
    const home = metadata.redirect_uris[0] === HOME_SIGNED_IN;
    return Response.json({ client_id: home ? 'tower-at-home' : 'tower-registered', client_name: 'Notice', redirect_uris: metadata.redirect_uris,
      held_redirect_uris: home ? [HOME_SIGNED_IN] : [] }, { status: 201 });
  });
  expect(await (await handleTaskServiceApp(appDoor({ redirectUri: SIGNED_IN }), inProfile('standalone'), ntasks)).json())
    .toEqual({ clientId: 'tower-registered', registered: true, held: false });
  expect(registrations).toEqual([expect.objectContaining({ client_name: 'Notice', redirect_uris: [SIGNED_IN], token_endpoint_auth_method: 'none',
    scope: 'tasks:read tasks:write tasks:decide offline_access' })]);
  expect(await savedClientId()).toBe('tower-registered');
  expect((await resolveCredential(inProfile('standalone'), 'ntasks', 'store-only')).fields).toEqual({ ...fields, NTASKS_APP_CLIENT_ID: 'tower-registered' });

  expect(await (await handleTaskServiceApp(appDoor({ redirectUri: HOME_SIGNED_IN }), inProfile('standalone'), ntasks)).json())
    .toEqual({ clientId: 'tower-at-home', registered: false, held: true });
  expect(await savedClientId()).toBe('tower-registered');
  expect(registrations).toHaveLength(2);
});

// An older Ntasks finds the app by its name and address, so another name there
// means a second app, and everyone has to allow it again.
it.each([
  ['is new enough to rename the app', () => Response.json({ version: 78, oldest: 1 }), 'Notice'],
  ['is newer', () => Response.json({ version: 90, oldest: 1 }), 'Notice'],
  ['is older', () => Response.json({ version: 77, oldest: 1 }), 'NoticeOS Tower'],
  ['names no version', () => Response.json({}), 'NoticeOS Tower'],
  ['has no version route', () => Response.json({ error: 'not_found' }, { status: 404 }), 'NoticeOS Tower'],
  ['answers a page', () => new Response('<h1>Ntasks</h1>', { headers: { 'content-type': 'text/html' } }), 'NoticeOS Tower'],
])('registers the Tower under the name an Ntasks takes that %s', async (_, version, name) => {
  expect(await putCredential(inProfile('standalone'), { provider: 'ntasks', fields })).toMatchObject({ ok: true });
  const names: unknown[] = [];
  const answer = await handleTaskServiceApp(appDoor({ redirectUri: SIGNED_IN }), inProfile('standalone'), async (input, init) => {
    if (new URL(String(input)).pathname === '/api/version') return version();
    names.push((JSON.parse(String(init?.body)) as { client_name: unknown }).client_name);
    return Response.json({ client_id: 'tower-registered' }, { status: 201 });
  });
  expect(await answer.json()).toEqual({ clientId: 'tower-registered', registered: true, held: false });
  expect(names).toEqual([name]);
});

it('answers only the code Ntasks refused a registration with, and saves nothing', async () => {
  expect(await putCredential(inProfile('standalone'), { provider: 'ntasks', fields })).toMatchObject({ ok: true });
  const refused = await handleTaskServiceApp(appDoor({ redirectUri: SIGNED_IN }), inProfile('standalone'),
    async () => Response.json({ error: 'invalid_token', error_description: 'Invalid initial access token' }, { status: 401 }));
  expect(await refused.json()).toEqual({ refused: { status: 401, error: 'invalid_token' } });
  expect(await (await handleTaskServiceApp(appDoor({ redirectUri: SIGNED_IN }), inProfile('standalone'),
    async () => Response.json({ error: 'temporarily_unavailable' }, { status: 503 }))).json()).toEqual({ answered: false, reason: 'http', status: 503 });
  expect(await savedClientId()).toBeNull();
  // A client id saved by hand still signs in where Ntasks cannot register the Tower, but not at an address it refuses.
  expect(await putCredential(inProfile('standalone'), { provider: 'ntasks', fields: { ...fields, NTASKS_APP_CLIENT_ID: 'tower-by-hand' } })).toMatchObject({ ok: true });
  expect(await (await handleTaskServiceApp(appDoor({ redirectUri: SIGNED_IN }), inProfile('standalone'),
    async () => Response.json({ error: 'invalid_client_metadata' }, { status: 400 }))).json()).toEqual({ clientId: 'tower-by-hand', registered: false, held: false });
  expect(await (await handleTaskServiceApp(appDoor({ redirectUri: SIGNED_IN }), inProfile('standalone'),
    async () => new Response('<h1>Not found</h1>', { status: 404, headers: { 'content-type': 'text/html' } }))).json())
    .toEqual({ clientId: 'tower-by-hand', registered: false, held: false });
  expect(await (await handleTaskServiceApp(appDoor({ redirectUri: HOME_SIGNED_IN }), inProfile('standalone'),
    async () => Response.json({ error: 'invalid_redirect_uri' }, { status: 400 }))).json()).toEqual({ refused: { status: 400, error: 'invalid_redirect_uri' } });
  for (const body of [{ redirectUri: 'https://tower.example.com/elsewhere' }, { redirectUri: 'javascript:alert(1)' },
    { redirectUri: `${SIGNED_IN}?next=/` }, { redirectUri: SIGNED_IN, extra: 1 }, {}]) {
    expect((await handleTaskServiceApp(appDoor(body), inProfile('standalone'), async () => { throw new Error('must not be called'); })).status, JSON.stringify(body)).toBe(400);
  }
});
