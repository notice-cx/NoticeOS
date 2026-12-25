import { env } from 'cloudflare:test';
import { openWorkspaceStore } from '@noticeos/postgres';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { hostedTaskAuthorization, hostedTaskProof, hostedTaskRequest } from '../../../scripts/hosted-task-request.mjs';
import { createWorkspaceAdmission } from '../../../scripts/workspace-admission.mjs';
import { seedConfigDocuments } from '../src/config-store.js';
import { putCredential } from '../src/credentials.js';
import { forgetIsolateState } from '../src/isolate-state.js';
import { handleHostedTaskService } from '../src/routes/hosted-task-service.js';
import { asOwner } from './helpers.js';

const TOWER = 'https://tower.example.test', NTASKS = 'https://ntasks.example.test';
const SESSION = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', PERSON = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ACCOUNT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const BUSY = { error: 'task_service_unavailable', detail: 'Ntasks is busy. Try again in a minute.' };
const REFUSED = { error: 'task_service_unavailable', detail: 'Ntasks refused the saved key. Save a new key in Task projects.' };
/** What one visit to the Tasks page asks for at once. */
const VISIT = ['/api/access/me', '/api/tasks/projects', '/api/home', '/api/areas', '/api/tasks/capabilities', '/api/changes?after=0'];

const start = Date.parse('2026-12-01T12:00:00.000Z');
let clock = start;
/** Ntasks: each workspace's key reaches one project, and 30 access requests a minute are allowed from this server. */
let limit = 30, access: 'write' | 'read' = 'write', refused = new Set<string>();
let asked: { at: number; token: string }[] = [], writes = 0;
const projectOf = (token: string) => token.includes('south') ? 'south' : 'north';
const fetchImpl: typeof fetch = async (input, init) => {
  const { pathname } = new URL(String(input));
  const token = (new Headers(init?.headers).get('authorization') ?? '').slice('Bearer '.length);
  await new Promise(resolve => setTimeout(resolve, 5));
  if (pathname === '/api/access/me') {
    if (asked.filter(({ at }) => clock - at < 60_000).length >= limit) return Response.json({ error: 'rate_limited' }, { status: 429 });
    asked.push({ at: clock, token });
  }
  if (refused.has(token)) return Response.json({ error: 'refused' }, { status: 401 });
  const key = projectOf(token);
  if (pathname === '/api/access/me') return Response.json(token.startsWith('ntasks_service.')
    ? { kind: 'service', projects: [{ workspaceId: ACCOUNT, projectId: `${key}-id`, access }] }
    : { kind: 'person', name: `Person of ${key}`, app: { workspaceId: ACCOUNT, clientId: 'tower-client', scopes: ['tasks:write', 'tasks:decide'] } });
  if (pathname === '/api/tasks/projects') return Response.json({ projects: [{ projectId: `${key}-id`, prefix: key, logicalKey: key, displayName: key }] });
  if (init?.method === 'POST') { writes++; return Response.json({ task: { id: `${key}-one` } }); }
  if (pathname === '/api/tasks/capabilities') return Response.json({ writable: true, operations: ['create'], editableFields: ['title'] });
  return Response.json({ asks: [], areas: [], events: [], lastSeq: 0 });
};

const fixtures = {
  north: { workspaceId: '56565656-5656-4656-8656-565656565656', service: 'ntasks_service.synthetic-north' },
  south: { workspaceId: '57575757-5757-4757-8757-575757575757', service: 'ntasks_service.synthetic-south' },
} as const;
type Name = keyof typeof fixtures;
const stores = Object.fromEntries(Object.entries(fixtures).map(([name, { workspaceId }]) =>
  [name, openWorkspaceStore(env.POSTGRES.connectionString, { workspaceId })])) as Record<Name, ReturnType<typeof openWorkspaceStore>>;
const workspaceOf = (name: Name) => ({ ...env, STORE: stores[name], NOTICEOS_WORKSPACE_PROFILE: 'hosted', NOTICEOS_NTASKS_ORIGIN: NTASKS });
const saveKey = (name: Name, token: string) => putCredential(workspaceOf(name), { provider: 'ntasks', fields: {
  NTASKS_URL: NTASKS, NTASKS_TOKEN: token, NTASKS_WORKSPACE_ID: ACCOUNT, NTASKS_APP_CLIENT_ID: 'tower-client' } });
const send = async (name: Name, path: string, { body, token = null }: { body?: unknown; token?: string | null } = {}) => {
  const { workspaceId } = fixtures[name];
  const admission = createWorkspaceAdmission({ kind: 'hosted', profile: Symbol('task access test'), trustedOrigin: TOWER,
    membership: async (_headers, selected) => ({ workspaceId: selected, principalId: PERSON, sessionId: SESSION,
      role: 'owner', workspaceStatus: 'active', expiresAt: new Date(Date.now() + 3600_000).toISOString() }) });
  const original = new Request(TOWER + path, { method: body === undefined ? 'GET' : 'POST', ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: { origin: TOWER, 'content-type': 'application/json', authorization: `Bearer ${hostedTaskAuthorization(workspaceId, SESSION, token)}` } });
  const selected = hostedTaskRequest(original)!;
  const reply = await admission.withAdmission(selected.action, { requestedWorkspaceId: workspaceId, correlationId: 'fixture' },
    hostedTaskProof(original, selected), context => handleHostedTaskService(original, workspaceOf(name), context, fetchImpl, () => clock));
  return { status: reply.status, body: await reply.json() as Record<string, unknown> };
};
const file = (name: Name) => send(name, '/api/tasks', { body: { projectId: `${name}-id`, title: 'Check the signup report' } });

beforeAll(async () => {
  for (const [name, { workspaceId, service }] of Object.entries(fixtures) as [Name, (typeof fixtures)[Name]][]) {
    await asOwner(`INSERT INTO noticeos.workspaces(workspace_id, slug, display_name, status) VALUES ('${workspaceId}', 'access-${name}', '${name}', 'active')`);
    expect(await seedConfigDocuments(workspaceOf(name), { documents: { 'config/beads.json': { spokes: [
      { asset: `${name}.example`, prefix: name, database: name }] } }, actor: 'fixture' })).toMatchObject({ ok: true });
    expect(await saveKey(name, service)).toMatchObject({ ok: true });
  }
});
beforeEach(() => { forgetIsolateState(); clock += 120_000; limit = 30; access = 'write'; refused = new Set(); asked = []; writes = 0; });
afterAll(async () => { await Promise.all(Object.values(stores).map(store => store.close())); });

it('shows the tasks on ten visits within a minute, by people of two workspaces on one server', async () => {
  for (let visit = 0; visit < 10; visit++, clock += 6_000) {
    const name = visit % 2 ? 'south' : 'north';
    const replies = await Promise.all(VISIT.map(path => send(name, path, { token: `personal-${name}` })));
    expect(replies.map(reply => reply.status), `visit ${visit + 1}`).toEqual(VISIT.map(() => 200));
    expect(replies[0]!.body).toMatchObject({ name: `Person of ${name}` });
    expect(replies[1]!.body).toMatchObject({ projects: [{ prefix: name }] });
  }
  // One question for the key and one for the person, whose tokens are never mixed.
  expect(asked).toHaveLength(20);
});

it('asks again before every write, and for every new key', async () => {
  await send('north', '/api/tasks/projects');
  await send('north', '/api/home');
  expect(asked).toHaveLength(1);
  for (const sent of [1, 2]) {
    expect((await file('north')).status).toBe(200);
    expect([asked.length, writes]).toEqual([1 + sent, sent]);
  }
  // The key may only read now. Reads learn it within ten seconds, a write at once.
  access = 'read';
  expect((await send('north', '/api/tasks/capabilities')).body).toMatchObject({ writable: true });
  expect(await file('north')).toEqual({ status: 403, body: { error: 'forbidden' } });
  expect(writes).toBe(2);
  expect((await send('north', '/api/tasks/capabilities')).body).toMatchObject({ writable: false });
  access = 'write';
  clock += 10_000;
  expect((await send('north', '/api/tasks/capabilities')).body).toMatchObject({ writable: true });

  const before = asked.length;
  expect(await saveKey('north', 'ntasks_service.synthetic-north-second')).toMatchObject({ ok: true });
  expect((await send('north', '/api/home')).status).toBe(200);
  expect(asked.slice(before).map(({ token }) => token)).toEqual(['ntasks_service.synthetic-north-second']);
  expect(await saveKey('north', fixtures.north.service)).toMatchObject({ ok: true });
});

it('stops at once with a key that Ntasks no longer accepts', async () => {
  for (const name of ['north', 'south'] as const) expect((await send(name, '/api/tasks/projects')).status).toBe(200);
  refused.add(fixtures.north.service);
  for (const path of ['/api/tasks/projects', '/api/home', '/api/tasks/capabilities']) {
    expect(await send('north', path), path).toEqual({ status: 503, body: REFUSED });
  }
  expect(await file('north')).toEqual({ status: 503, body: REFUSED });
  expect((await send('south', '/api/tasks/projects')).body).toMatchObject({ projects: [{ prefix: 'south' }] });
  expect(writes).toBe(0);
});

it('says to try again in a minute when Ntasks refuses because of its limit', async () => {
  expect((await send('north', '/api/home')).status).toBe(200);
  limit = 0;
  expect((await send('north', '/api/home')).status).toBe(200);
  expect(await file('north')).toEqual({ status: 503, body: BUSY });
  // The refused question took nothing from the reads, whose answer is still good for ten seconds.
  expect((await send('north', '/api/home')).status).toBe(200);
  clock += 10_000;
  expect(await send('north', '/api/home')).toEqual({ status: 503, body: BUSY });
  expect(await send('south', '/api/tasks/projects')).toEqual({ status: 503, body: BUSY });
  expect(writes).toBe(0);

  // The key may be asked about once more, the person who decides may not.
  limit = asked.length + 1;
  expect(await send('north', '/api/tasks/north-one/choose', { token: 'personal-north', body: { projectId: 'north-id', option: 'a' } }))
    .toEqual({ status: 503, body: BUSY });
  expect(writes).toBe(0);
});
