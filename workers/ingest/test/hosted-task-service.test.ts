import { env } from 'cloudflare:test';
import { openWorkspaceStore } from '@noticeos/postgres';
import { expect, it } from 'vitest';
import { ANALYSIS_WORKFLOWS_PATH } from '../../../scripts/analysis-workflow-request.mjs';
import { WORKSPACE_SELECTION_HEADER, WORKSPACE_SESSION_HEADER } from '../../../scripts/browser-request-policy.mjs';
import { hostedTaskAuthorization, hostedTaskProof, hostedTaskRequest } from '../../../scripts/hosted-task-request.mjs';
import { createWorkspaceAdmission, type WorkspaceContext } from '../../../scripts/workspace-admission.mjs';
import { seedConfigDocuments } from '../src/config-store.js';
import { putCredential } from '../src/credentials.js';
import { refreshHostedTaskSummary } from '../src/hosted-task-summary.js';
import { handleAnalysisAssignment } from '../src/routes/analysis-assignment.js';
import { handleHostedTaskService } from '../src/routes/hosted-task-service.js';
import { asOwner } from './helpers.js';
import type { HostedTaskSnapshotSource } from '../src/task-snapshots.js';

const TOWER = 'https://tower.example.test';
const NTASKS = 'https://ntasks.example.test';
const APP = '/api/tasks/service/app';
const SESSION = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PERSON = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ACCOUNT_A = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ACCOUNT_B = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const GOAL = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
/** A PNG file's signature: enough bytes to tell an image passed through from one rewritten. */
const ICON = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

it('uses separate project grants for the same Tower and saves only complete observed summaries', async () => {
  const first = await env.STORE.workspaceId();
  await asOwner(`INSERT INTO noticeos.workspaces(workspace_id, slug, display_name, status)
    VALUES ('${OTHER}', 'task-fixture', 'Task fixture', 'active')`);
  const stores = [first, OTHER].map(workspaceId => openWorkspaceStore(env.POSTGRES.connectionString, { workspaceId }));
  const [north, south] = [
    { noticeos: first, ntasks: ACCOUNT_A, prefix: 'north', projectId: 'north-id', service: 'ntasks_service.synthetic-north', token: 'personal-north' },
    { noticeos: OTHER, ntasks: ACCOUNT_B, prefix: 'south', projectId: 'south-id', service: 'ntasks_service.synthetic-south', token: 'personal-south' },
  ] as const;
  const actors = [north, south];
  const workspaces = stores.map(STORE => ({ ...env, STORE, NOTICEOS_WORKSPACE_PROFILE: 'hosted', NOTICEOS_NTASKS_ORIGIN: NTASKS }));
  let answerStatus: 200 | 409 | null = null;
  let seq = 1, interruptedBoard = false, removeGrant = false;
  let captureFailure: 'board-unavailable' | 'board-refused' | 'feed-refused' | null = null;
  let expiredCursor: { after: number; status: 400 | 410 } | null = null;
  let claim: { seq: number; projectId: string; taskId: string; version: number; kind: string; at: string; changes: object } | null = null;
  const cursors: number[] = [], registered: string[] = [];
  let registers = false, registerFailure = 404;
  const sends: { ntasks: string; token: string; path: string; method: string; key: string | null }[] = [];
  const start = Date.now();
  let clock = start;
  const fixtureFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe(NTASKS);
    const headers = new Headers(init?.headers);
    const token = (headers.get('authorization') ?? '').slice('Bearer '.length);
    // A registration names no workspace: Ntasks takes the credential's own.
    const ntasks = headers.get('x-ntasks-workspace')
      ?? (url.pathname === '/api/auth/oauth2/register' ? actors.find(row => row.service === token)?.ntasks : null);
    const actor = actors.find(row => row.ntasks === ntasks && [row.service, row.token].some(value => value === token));
    if (!actor || removeGrant && actor === north) return Response.json({ error: 'refused' }, { status: 403 });
    const method = init?.method ?? 'GET';
    sends.push({ ntasks: actor.ntasks, token, path: url.pathname, method, key: headers.get('idempotency-key') });
    if (url.pathname.endsWith('/icon')) {
      return new Response(url.searchParams.get('v') === 'page' ? '<html></html>' : ICON,
        { headers: { 'content-type': url.searchParams.get('v') === 'page' ? 'text/html' : 'image/png' } });
    }
    if (url.pathname === '/api/access/me') return Response.json(token === actor.service
      ? { kind: 'service', projects: [{ workspaceId: ntasks, projectId: actor.projectId, access: 'write' }] }
      : { kind: 'person', name: 'Fixture person', app: { workspaceId: ntasks, clientId: `${actor.prefix}-client`, scopes: ['tasks:decide'] } });
    if (url.pathname === '/api/auth/oauth2/register') {
      const { redirect_uris } = JSON.parse(String(init?.body)) as { redirect_uris: string[] };
      registered.push(...redirect_uris);
      return registers ? Response.json({ client_id: `${actor.prefix}-client`, held_redirect_uris: [] }) : new Response('Refused', { status: registerFailure });
    }
    if (url.pathname === '/api/tasks/projects') return Response.json({ projects: [{ projectId: actor.projectId, prefix: actor.prefix,
      logicalKey: actor.prefix, displayName: actor.prefix }] });
    if (url.pathname === '/api/changes') {
      if (captureFailure === 'feed-refused' && actor === north) return new Response('Refused', { status: 401 });
      const after = Number(url.searchParams.get('after'));
      if (actor === north) {
        cursors.push(after);
        if (expiredCursor?.after === after) return new Response('Expired cursor', { status: expiredCursor.status });
      }
      return Response.json({ events: after < seq ? [...claim && after < claim.seq ? [claim] : [], { projectId: actor.projectId, seq }] : [], lastSeq: seq });
    }
    if (method === 'GET' && url.pathname === '/api/tasks') {
      if (interruptedBoard || captureFailure === 'board-refused' && url.searchParams.has('status')) {
        throw new Error('Fixture board read interrupted');
      }
      if (captureFailure === 'board-refused') return Response.json({ error: 'refused' }, { status: 403 });
      if (captureFailure === 'board-unavailable') return Response.json(null, { status: 503 });
    }
    if (method === 'POST' && answerStatus !== null && url.pathname.endsWith('/choose')) {
      return Response.json({ task: { id: `${actor.prefix}-one`, answer: { option: 'a' } } }, { status: answerStatus });
    }
    if (method === 'POST') return Response.json({ id: `${actor.prefix}-new` }, { status: 201 });
    return Response.json({ readAt: new Date(clock).toISOString(), tasks: url.searchParams.has('label') || url.searchParams.has('status')
      ? [] : [{ id: `${actor.prefix}-one`, status: 'open', title: `Work for ${actor.prefix}`, priority: 2, issueType: 'task', ready: true, labels: [],
        ...claim ? { status: 'in_progress', assignee: 'claude', assignment: claim.version, startedAt: '2026-09-06T00:24:04.000Z', ready: false } : {} }], epics: [] });
  };
  const admission = createWorkspaceAdmission({ kind: 'hosted', profile: Symbol('task test'), trustedOrigin: TOWER,
    membership: async (_headers, workspaceId) => ({ workspaceId, principalId: PERSON, sessionId: SESSION,
      role: 'owner', workspaceStatus: 'active', expiresAt: new Date(start + 3600_000).toISOString() }) });
  const request = (index: number, path: string, { method = 'GET', token = null, body, rawBody, contentType = 'application/json' }:
    { method?: string; token?: string | null; body?: unknown; rawBody?: string; contentType?: string } = {}) => {
    const workspace = actors[index]!;
    const session: Record<string, string> = path === APP
      ? { [WORKSPACE_SELECTION_HEADER]: workspace.noticeos, [WORKSPACE_SESSION_HEADER]: SESSION }
      : { authorization: `Bearer ${hostedTaskAuthorization(workspace.noticeos, SESSION, token)}` };
    const original = new Request(TOWER + path, { method, headers: { origin: TOWER, 'content-type': contentType,
      ...session, ...(method === 'GET' ? {} : { 'idempotency-key': 'fixture-task-write' }) },
    body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)) });
    const selected = hostedTaskRequest(original)!;
    return admission.withAdmission(selected.action, { requestedWorkspaceId: workspace.noticeos, correlationId: 'fixture' },
      hostedTaskProof(original, selected), context => handleHostedTaskService(original, workspaces[index]!, context, fixtureFetch, () => clock));
  };
  try {
    for (const [i, actor] of actors.entries()) {
      const workspace = workspaces[i]!;
      expect(await seedConfigDocuments(workspace, {
        documents: { 'config/beads.json': { spokes: [{ asset: `${actor.prefix}.example`, prefix: actor.prefix, database: actor.prefix }] } },
        actor: 'fixture',
      })).toMatchObject({ ok: true });
      expect(await putCredential(workspace, { provider: 'ntasks', fields: {
        NTASKS_URL: NTASKS, NTASKS_TOKEN: actor.service, NTASKS_WORKSPACE_ID: actor.ntasks, NTASKS_APP_CLIENT_ID: `${actor.prefix}-client-of-another-address`,
      } })).toMatchObject({ ok: true });
      const listed = await request(i, '/api/tasks/projects');
      expect(await listed.json()).toMatchObject({ projects: [{ projectId: actor.projectId }] });
    }
    // The Tasks page's Home and Area list go through the workspace's own
    // service credential, whose grant is exactly its mapped projects.
    for (const path of ['/api/home', '/api/areas']) {
      expect((await request(0, path)).status).toBe(200);
      expect(sends.at(-1)).toEqual({ ntasks: north.ntasks, token: north.service, method: 'GET', path, key: null });
    }
    // One Area's pages and icon go the same way, for an Area on the
    // workspace's map only: another workspace's Area never reaches Ntasks.
    const area = `/api/areas/${north.projectId}`;
    for (const path of [`${area}/overview`, `${area}/goals/${GOAL}`, `${area}/projects`, `${area}/projects/${north.prefix}-one`]) {
      expect((await request(0, path)).status).toBe(200);
      expect(sends.at(-1)).toEqual({ ntasks: north.ntasks, token: north.service, method: 'GET', path, key: null });
    }
    const icon = await request(0, `${area}/icon?v=1`);
    expect(icon.status).toBe(200);
    expect(Object.fromEntries(['content-type', 'x-content-type-options'].map(name => [name, icon.headers.get(name)])))
      .toEqual({ 'content-type': 'image/png', 'x-content-type-options': 'nosniff' });
    expect(icon.headers.get('content-security-policy')).toMatch(/default-src 'none'.*sandbox/u);
    expect(new Uint8Array(await icon.arrayBuffer())).toEqual(ICON);
    expect(sends.at(-1)).toEqual({ ntasks: north.ntasks, token: north.service, method: 'GET', path: `${area}/icon`, key: null });
    expect((await request(0, `${area}/icon?v=page`)).status).toBe(503);
    const readsBeforeOtherArea = sends.length;
    for (const path of [`/api/areas/${south.projectId}/overview`, `/api/areas/${south.projectId}/icon`]) {
      expect((await request(0, path)).status).toBe(404);
    }
    expect(sends.slice(readsBeforeOtherArea).filter(row => row.path.startsWith('/api/areas/'))).toEqual([]);
    expect((await request(0, `/api/tasks?project=${south.projectId}`)).status).toBe(404);
    const requestsBeforeInvalid = sends.length;
    expect((await request(0, APP, { method: 'POST', body: null })).status).toBe(403);
    expect((await request(0, APP, { method: 'POST', rawBody: ' '.repeat(4096) + '{}' })).status).toBe(400);
    expect((await request(1, '/api/tasks', { method: 'POST', body: { projectId: south.projectId }, contentType: 'text/plain' })).status).toBe(400);
    expect((await request(1, '/api/tasks', { method: 'POST', body: { projectId: south.projectId, title: 'x'.repeat(512 * 1024) } })).status).toBe(400);
    expect(sends).toHaveLength(requestsBeforeInvalid);
    // The saved client id was registered at another address. An Ntasks that
    // cannot register the Tower leaves it as it is; one that can gives this
    // address its own, saved for the decisions below.
    const app = async () => await (await request(0, APP, { method: 'POST', body: {} })).json();
    for (registerFailure of [404, 429, 503]) {
      expect(await app()).toEqual({ clientId: 'north-client-of-another-address', held: false });
    }
    registers = true;
    expect(await app()).toEqual({ clientId: 'north-client', held: false });
    expect(await app()).toEqual({ clientId: 'north-client', held: false });
    expect(new Set(registered)).toEqual(new Set([`${TOWER}/tasks/signed-in`]));
    const create = await request(1, '/api/tasks', { method: 'POST', body: { projectId: south.projectId, title: 'Work' } });
    expect(await create.json()).toEqual({ id: 'south-new' });
    expect(sends.at(-1)).toEqual({ ntasks: south.ntasks, token: south.service, method: 'POST', path: '/api/tasks', key: 'fixture-task-write' });
    const choose = `/api/tasks/${north.prefix}-one/choose`;
    const decision = { method: 'POST', body: { projectId: north.projectId, option: 'a' } } as const;
    expect((await request(0, choose, { ...decision, token: north.service })).status).toBe(401);
    expect((await request(0, choose, { ...decision, token: south.token })).status).toBe(401);
    expect(sends.some(row => row.path === choose)).toBe(false);
    expect((await request(0, choose, { ...decision, token: north.token })).status).toBe(201);
    expect(sends.at(-1)?.token).toBe(north.token);

    const refresh = (i: number) => refreshHostedTaskSummary(workspaces[i]!, { fetchImpl: fixtureFetch, now: () => clock });
    const read = (i: number) => stores[i]!.read(async tx => (await tx.query<{ payload: string }>(
      'SELECT payload::text FROM noticeos.task_snapshots ORDER BY captured_at DESC, snapshot_id DESC')).map(row => ({
      payload: JSON.parse(row.payload) as { ntasks: HostedTaskSnapshotSource; projects: { asset: string; recentWork?: unknown[] }[] },
    })));
    await refresh(0);
    await refresh(1);
    expect((await read(0))[0]?.payload.projects.map(project => project.asset)).toEqual(['north.example']);
    expect((await read(1))[0]?.payload.projects.map(project => project.asset)).toEqual(['south.example']);
    // Returning to Home after a decision is usually faster than the next
    // scheduled read. Rejections never force a fresh capture.
    const other = (await read(1))[0]!;
    const chooseHere = () => request(0, choose, { ...decision, token: north.token });
    const before = cursors.length;
    answerStatus = 409;
    expect((await chooseHere()).status).toBe(409);
    expect(cursors).toHaveLength(before);
    answerStatus = 200;
    seq++;
    expect((await chooseHere()).status).toBe(200);
    expect((await read(0))[0]!.payload.ntasks.cursor).toBe(seq);
    expect((await read(1))[0]!).toEqual(other);
    interruptedBoard = true;
    seq++;
    expect((await chooseHere()).status).toBe(200);
    expect((await read(0))[0]!.payload.ntasks.cursor).toBe(seq - 1);
    interruptedBoard = false;
    seq--;
    let previous = (await read(0))[0]!.payload;
    const callsAfterPublish = sends.length;
    await refresh(0);
    expect(sends).toHaveLength(callsAfterPublish);
    clock += 61_000;
    const boardsBeforeQuiet = sends.filter(row => row.method === 'GET' && row.path === '/api/tasks').length;
    await refresh(0);
    expect(sends.filter(row => row.method === 'GET' && row.path === '/api/tasks').length).toBe(boardsBeforeQuiet);
    expect((await read(0))[0]!.payload.ntasks.checkedAt).not.toBe(previous.ntasks.checkedAt);
    previous = (await read(0))[0]!.payload;
    clock += 61_000;
    seq++;
    interruptedBoard = true;
    await refresh(0);
    expect((await read(0))[0]!.payload).toEqual(previous);
    interruptedBoard = false;
    clock += 61_000;
    await refresh(0);
    const recovered = await read(0);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]!.payload.ntasks.cursor).toBe(seq);
    // A claim's time comes from its one change, which later reads never return
    // again: it is kept with the position through quiet reads and new captures.
    const claimedAt = new Date(clock).toISOString();
    seq++;
    claim = { seq, projectId: north.projectId, taskId: 'north-one', version: 9, kind: 'updated', at: claimedAt,
      changes: { assignee: 'claude', status: 'in_progress' } };
    for (const step of ['claimed', 'quiet', 'another change']) {
      if (step === 'another change') seq++;
      clock += 61_000;
      await refresh(0);
      const [{ payload: now }] = await read(0) as [Awaited<ReturnType<typeof read>>[number]];
      expect(now.projects[0]!.recentWork, step).toEqual([expect.objectContaining({ kind: 'claimed', taskId: 'north-one', by: 'claude', at: claimedAt })]);
      expect(now.ntasks, step).toMatchObject({ cursor: seq, claims: [{ task: 'north-one', by: 'claude', at: claimedAt, version: 9 }] });
    }
    for (const status of [400, 410] as const) {
      expiredCursor = { after: seq, status };
      const cursorStart = cursors.length;
      seq++;
      clock += 61_000;
      await refresh(0);
      expect(cursors.slice(cursorStart)).toEqual([expiredCursor.after, 0, seq]);
      expect((await read(0))[0]!.payload.ntasks.cursor).toBe(seq);
    }
    expiredCursor = null;
    const beforeOutage = (await read(0))[0]!.payload;
    clock += 61_000;
    seq++;
    captureFailure = 'board-unavailable';
    await refresh(0);
    expect((await read(0))[0]!.payload).toEqual(beforeOutage);
    for (const refusal of ['board-refused', 'feed-refused'] as const) {
      captureFailure = refusal;
      clock += 61_000;
      await refresh(0);
      expect((await read(0))[0]!.payload).toMatchObject({ projects: [], ntasks: { mapping: 'unavailable' } });
      expect((await read(0))[1]!.payload.projects.map(project => project.asset)).toEqual(['north.example']);
      captureFailure = null;
      clock += 61_000;
      await refresh(0);
      expect((await read(0))[0]!.payload.projects.map(project => project.asset)).toEqual(['north.example']);
    }
    removeGrant = true;
    expect((await request(0, '/api/tasks/projects')).status).toBe(503);
    expect((await request(1, '/api/tasks/projects')).status).toBe(200);
    clock += 61_000;
    await refresh(0);
    const revoked = await read(0);
    expect(revoked[0]!.payload.projects).toEqual([]);
    expect(revoked[1]!.payload.projects.map(project => project.asset)).toEqual(['north.example']);
    expect((await read(1))[0]!.payload.projects.map(project => project.asset)).toEqual(['south.example']);
  } finally {
    await Promise.all(stores.map(store => store.close()));
  }
});

it('shows owners every project the key reaches, viewers only the linked ones, and counts only linked projects', async () => {
  const workspaceId = '77777777-7777-4777-8777-777777777777';
  await asOwner(`INSERT INTO noticeos.workspaces(workspace_id, slug, display_name, status)
    VALUES ('${workspaceId}', 'unlinked-moved', 'Unlinked task fixture', 'active')`);
  const store = openWorkspaceStore(env.POSTGRES.connectionString, { workspaceId });
  const workspace = { ...env, STORE: store, NOTICEOS_WORKSPACE_PROFILE: 'hosted', NOTICEOS_NTASKS_ORIGIN: NTASKS };
  let extra = true;
  let failure: { path: string; status: 401 | 403 | null } | null = null;
  const sends: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (failure && url.pathname === failure.path) {
      if (failure.status === null) throw new Error('Fixture network failure');
      return Response.json({ error: 'refused' }, { status: failure.status });
    }
    const projects = [{ projectId: 'north-id', prefix: 'north', logicalKey: 'north', displayName: 'North' },
      ...extra ? [{ projectId: 'personal-id', prefix: 'per', logicalKey: 'per', displayName: 'Personal' }] : []];
    sends.push(url.pathname + url.search);
    if (url.pathname === '/api/access/me') return Response.json({ kind: 'service',
      projects: projects.map(({ projectId }) => ({ workspaceId: ACCOUNT_A, projectId, access: 'write' })) });
    if (url.pathname === '/api/tasks/projects') return Response.json({ projects });
    if (url.pathname === '/api/changes') return Response.json({ lastSeq: 2, events: [
      { seq: 1, projectId: 'north-id', taskId: 'north-one' }, { seq: 2, projectId: 'personal-id', taskId: 'per-one' }, { seq: 2 }] });
    if (url.pathname === '/api/areas') return Response.json({ areas: projects.map(({ projectId, prefix, displayName }) =>
      ({ areaId: projectId, key: prefix, prefix, name: displayName })) });
    if (url.pathname === '/api/tasks') return Response.json({ tasks: [], epics: [] });
    return Response.json({ answered: url.pathname });
  };
  let clock = Date.now();
  const request = async (role: 'owner' | 'viewer', path: string) => {
    const admission = createWorkspaceAdmission({ kind: 'hosted', profile: Symbol('unlinked task test'), trustedOrigin: TOWER,
      membership: async (_headers, selected) => ({ workspaceId: selected, principalId: PERSON, sessionId: SESSION,
        role, workspaceStatus: 'active', expiresAt: new Date(clock + 3600_000).toISOString() }) });
    const original = new Request(TOWER + path, { headers: { origin: TOWER,
      ...path === '/api/tasks/service' ? { [WORKSPACE_SELECTION_HEADER]: workspaceId, [WORKSPACE_SESSION_HEADER]: SESSION }
        : { authorization: `Bearer ${hostedTaskAuthorization(workspaceId, SESSION, null)}` } } });
    const selected = hostedTaskRequest(original)!;
    const reply = await admission.withAdmission(selected.action, { requestedWorkspaceId: workspaceId, correlationId: 'fixture' },
      hostedTaskProof(original, selected), context => handleHostedTaskService(original, workspace, context, fetchImpl, () => clock));
    return { status: reply.status, body: await reply.json() as Record<string, unknown> };
  };
  const rows = () => store.read(async tx => (await tx.query<{ payload: string }>(
    'SELECT payload::text FROM noticeos.task_snapshots ORDER BY captured_at DESC, snapshot_id DESC')).map(row =>
    JSON.parse(row.payload) as { ntasks?: HostedTaskSnapshotSource; projects: { asset: string }[] }));
  try {
    expect(await seedConfigDocuments(workspace, {
      documents: { 'config/beads.json': { spokes: [{ asset: 'north.example', prefix: 'north', database: 'north' }] } }, actor: 'fixture',
    })).toMatchObject({ ok: true });
    expect(await putCredential(workspace, { provider: 'ntasks', fields: {
      NTASKS_URL: NTASKS, NTASKS_TOKEN: 'ntasks_service.synthetic-unlinked', NTASKS_WORKSPACE_ID: ACCOUNT_A,
    } })).toMatchObject({ ok: true });
    // A summary a standalone installation filed carries no hosted source. The
    // first hosted read replaces it, counting only the project a site links to.
    await store.write(tx => tx.execute(`INSERT INTO noticeos.task_snapshots (workspace_id, captured_at, payload)
      VALUES ($1::uuid, $2::timestamptz, $3::jsonb)`, [tx.workspaceId, new Date(clock - 3600_000).toISOString(),
      JSON.stringify({ projects: [{ asset: 'north.example', prefix: 'north', ok: true }] })]));
    expect(await refreshHostedTaskSummary(workspace, { fetchImpl, now: () => clock })).toBe(true);
    const [summary] = await rows();
    expect(summary!.projects.map(project => project.asset)).toEqual(['north.example']);
    expect(summary!.ntasks?.mapping).not.toBe('unavailable');
    const boards = sends.filter(path => path.startsWith('/api/tasks?'));
    expect(boards.length).toBeGreaterThan(0);
    expect(boards.every(path => new URLSearchParams(path.split('?')[1]).get('project') === 'north-id')).toBe(true);

    for (const role of ['owner', 'viewer'] as const) {
      expect(await request(role, '/api/tasks/service')).toMatchObject({ status: 200, body: { connected: true } });
    }
    // Owners and operators reach every project, as the standalone Tower did.
    expect((await request('owner', '/api/tasks/projects')).body.projects).toMatchObject([{ prefix: 'north' }, { prefix: 'per' }]);
    for (const path of ['/api/tasks?project=personal-id', '/api/tasks/per-one?project=personal-id', '/api/areas/personal-id/overview',
      '/api/areas/personal-id/projects/per-one', '/api/home', '/api/tasks/search?q=plan', '/api/tasks/agent-stats']) {
      const before = sends.length;
      expect((await request('owner', path)).status, path).toBe(200);
      expect(sends.slice(before).at(-1), path).toBe(path);
    }
    expect((await request('owner', '/api/changes?after=0')).body.events).toHaveLength(3);
    expect((await request('owner', '/api/areas')).body.areas).toHaveLength(2);
    // A bounded project named under another Area's address reaches Ntasks for nobody.
    const beforeMismatch = sends.length;
    for (const role of ['owner', 'viewer'] as const) {
      expect((await request(role, '/api/areas/north-id/projects/per-one')).status, role).toBe(404);
    }
    expect(sends.slice(beforeMismatch).filter(path => path.startsWith('/api/areas/'))).toEqual([]);
    // Assign analysis copies a run into the project, so even an owner is offered only the linked one.
    const assigning = { principalKind: 'person', sessionId: SESSION, principalId: PERSON, workspaceId, role: 'owner',
      action: 'analysis.assign', allowedActions: ['tasks.read', 'tasks.write', 'integrations.write'] } as unknown as WorkspaceContext;
    const offered = await handleAnalysisAssignment(new Request(TOWER + ANALYSIS_WORKFLOWS_PATH + '/assignments'), workspace, assigning, fetchImpl);
    expect(await offered.json()).toEqual({ projects: [{ projectId: 'north-id', displayName: 'North' }] });

    // A viewer reaches only the linked project. Nothing for another project,
    // and no read across every project, reaches Ntasks for them.
    expect((await request('viewer', '/api/tasks/projects')).body.projects).toMatchObject([{ prefix: 'north' }]);
    const beforeRefused = sends.length;
    for (const path of ['/api/tasks?project=personal-id', '/api/tasks/per-one?project=personal-id', '/api/tasks/per-one',
      '/api/areas/personal-id/overview', '/api/tasks?area=personal-id', '/api/home', '/api/tasks', '/api/tasks/search?q=plan',
      '/api/tasks/wins', '/api/tasks/burndown', '/api/tasks/agent-stats']) {
      expect((await request('viewer', path)).status, path).toBe(404);
    }
    expect(sends.slice(beforeRefused).filter(path => !['/api/access/me', '/api/tasks/projects'].includes(path))).toEqual([]);
    for (const path of ['/api/tasks?project=north-id', '/api/tasks/north-one?project=north-id', '/api/tasks/search?q=plan&area=north-id',
      '/api/areas/north-id/projects/north-one']) {
      expect((await request('viewer', path)).status, path).toBe(200);
    }
    expect((await request('viewer', '/api/changes?after=0')).body.events).toEqual([{ seq: 1, projectId: 'north-id', taskId: 'north-one' }]);
    expect((await request('viewer', '/api/areas')).body.areas).toMatchObject([{ areaId: 'north-id' }]);

    // Once the key reaches only linked projects, a viewer's view is the whole grant.
    extra = false;
    const home = await request('viewer', '/api/home');
    expect(home).toMatchObject({ status: 200, body: { answered: '/api/home' } });
    expect((await request('viewer', '/api/changes?after=0')).body.events).toHaveLength(3);

    // A key Ntasks refuses needs a new key; an outage does not, and neither is told as the other.
    const refused = 'Ntasks refused the saved key. Save a new key in Task projects.';
    const down = 'Ntasks is unavailable. Check the connection in Task projects.';
    for (const [status, detail] of [[401, refused], [403, refused], [null, down]] as const) {
      failure = { path: '/api/access/me', status };
      expect((await request('owner', '/api/tasks/service')).body).toMatchObject({ connected: null, reason: detail });
      expect(await request('owner', '/api/home')).toEqual({ status: 503, body: { error: 'task_service_unavailable', detail } });
      failure = { path: '/api/home', status };
      expect(await request('owner', '/api/home')).toEqual({ status: 503, body: { error: 'task_service_unavailable', detail } });
    }
  } finally { await store.close(); }
});

it('captures the full supported project set with bounded parallel reads and keeps it on a later timeout', async () => {
  const workspaceId = '99999999-9999-4999-8999-999999999999';
  await asOwner(`INSERT INTO noticeos.workspaces(workspace_id, slug, display_name, status)
    VALUES ('${workspaceId}', 'large-task-fixture', 'Large task fixture', 'active')`);
  const store = openWorkspaceStore(env.POSTGRES.connectionString, { workspaceId });
  const projects = Array.from({ length: 64 }, (_, index) => {
    const key = `site${index}`;
    return { projectId: `project-${key}`, prefix: key, logicalKey: key, displayName: key };
  });
  const start = Date.now();
  let clock = start, roundTrip = 200, pending = 0, peak = 0;
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    expect(url.origin).toBe(NTASKS);
    const arrival = clock + roundTrip;
    peak = Math.max(peak, ++pending);
    // Let the parallel requests leave before any simulated reply arrives.
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    clock = Math.max(clock, arrival);
    pending--;
    if (url.pathname === '/api/access/me') return Response.json({ kind: 'service', projects: projects.map(project => ({
      workspaceId: ACCOUNT_A, projectId: project.projectId, access: 'read',
    })) });
    if (url.pathname === '/api/tasks/projects') return Response.json({ projects });
    if (url.pathname === '/api/changes') return Response.json({ events: [], lastSeq: 0 });
    expect(url.pathname).toBe('/api/tasks');
    expect(projects.some(project => project.projectId === url.searchParams.get('project'))).toBe(true);
    return Response.json({ tasks: [], epics: [] });
  };
  try {
    expect(await seedConfigDocuments({ ...env, STORE: store }, {
      documents: { 'config/beads.json': { spokes: projects.map(project => ({ asset: `${project.prefix}.example`,
        prefix: project.prefix, database: project.logicalKey })) } }, actor: 'fixture',
    })).toMatchObject({ ok: true });
    expect(await putCredential({ ...env, STORE: store }, { provider: 'ntasks', fields: {
      NTASKS_URL: NTASKS, NTASKS_TOKEN: 'ntasks_service.synthetic-large', NTASKS_WORKSPACE_ID: ACCOUNT_A,
    } })).toMatchObject({ ok: true });
    const refresh = () => refreshHostedTaskSummary({ ...env, STORE: store,
      NOTICEOS_WORKSPACE_PROFILE: 'hosted', NOTICEOS_NTASKS_ORIGIN: NTASKS }, { fetchImpl, now: () => clock });
    const latest = async () => (await store.read(tx => tx.query<{ payload: string; captured_at: string }>(
      'SELECT payload::text, captured_at FROM noticeos.task_snapshots ORDER BY captured_at DESC LIMIT 1')))[0];

    const captured = await refresh();
    expect(captured, `elapsed ${clock - start}ms, peak ${peak}`).toBe(true);
    const saved = await latest();
    expect(JSON.parse(saved!.payload).projects.map((project: { asset: string }) => project.asset))
      .toEqual(projects.map(project => `${project.prefix}.example`));
    expect(peak).toBe(4);
    expect(clock - start).toBeGreaterThan(5_000);
    expect(clock - start).toBeLessThan(25_000);

    clock += 16 * 60_000;
    roundTrip = 1_000;
    expect(await refresh()).toBe(false);
    expect(await latest()).toEqual(saved);
    expect(pending).toBe(0);
  } finally { await store.close(); }
});

it('offers Review on Home to the person who may answer, and names no project outside the workspace\'s list', async () => {
  const workspaceId = '88888888-8888-4888-8888-888888888888';
  await asOwner(`INSERT INTO noticeos.workspaces(workspace_id, slug, display_name, status)
    VALUES ('${workspaceId}', 'home-review', 'Home fixture', 'active')`);
  const store = openWorkspaceStore(env.POSTGRES.connectionString, { workspaceId });
  const workspace = { ...env, STORE: store, NOTICEOS_WORKSPACE_PROFILE: 'hosted', NOTICEOS_NTASKS_ORIGIN: NTASKS };
  const service = 'ntasks_service.synthetic-home';
  const ask = (taskId: string, areaKey: string, canDecide = false) => ({ taskId, areaKey, title: `Decide ${taskId}`, canDecide });
  // The connection reaches North. The person also reaches a private project in the same Ntasks workspace.
  const people: Record<string, { scopes: string[]; clientId?: string } | 'outage'> = {
    answers: { scopes: ['tasks:read', 'tasks:write', 'tasks:decide'] },
    'reads-only': { scopes: ['tasks:read', 'tasks:decide'] },
    'other-app': { scopes: ['tasks:write', 'tasks:decide'], clientId: 'another-tower' },
    unknown: 'outage',
  };
  const homeReads: string[] = [];
  let access: 'write' | 'read' = 'write';
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const token = (new Headers(init?.headers).get('authorization') ?? '').slice('Bearer '.length);
    if (url.pathname === '/api/access/me') {
      if (token === service) return Response.json({ kind: 'service', projects: [{ workspaceId: ACCOUNT_A, projectId: 'north-id', access }] });
      const person = people[token];
      if (person === 'outage') throw new Error('Fixture network failure');
      return person ? Response.json({ kind: 'person', name: 'Fixture person', projects: 'all',
        app: { workspaceId: ACCOUNT_A, clientId: person.clientId ?? 'home-client', scopes: person.scopes } }) : Response.json({ error: 'refused' }, { status: 401 });
    }
    if (url.pathname === '/api/tasks/projects') return Response.json({ projects: [{ projectId: 'north-id', prefix: 'north', logicalKey: 'north', displayName: 'North' }] });
    if (url.pathname === '/api/home') {
      homeReads.push(token);
      return token === service ? Response.json({ asks: [ask('north-one', 'north'), ask('north-two.1', 'north')], moreAsks: 0, canDecide: false, areas: [{ key: 'north' }] })
        : Response.json({ asks: [ask('private-one', 'private', true)], moreAsks: 0, canDecide: true, areas: [{ key: 'private' }] });
    }
    return Response.json({ error: 'not_found' }, { status: 404 });
  };
  const home = async (token: string | null, role: 'owner' | 'operator' | 'viewer' = 'owner') => {
    const admission = createWorkspaceAdmission({ kind: 'hosted', profile: Symbol('home test'), trustedOrigin: TOWER,
      membership: async (_headers, selected) => ({ workspaceId: selected, principalId: PERSON, sessionId: SESSION,
        role, workspaceStatus: 'active', expiresAt: new Date(Date.now() + 3600_000).toISOString() }) });
    const original = new Request(TOWER + '/api/home', { headers: { origin: TOWER,
      authorization: `Bearer ${hostedTaskAuthorization(workspaceId, SESSION, token)}` } });
    const selected = hostedTaskRequest(original)!;
    const reply = await admission.withAdmission(selected.action, { requestedWorkspaceId: workspaceId, correlationId: 'fixture' },
      hostedTaskProof(original, selected), context => handleHostedTaskService(original, workspace, context, fetchImpl));
    expect(reply.status).toBe(200);
    const text = await reply.text();
    expect(text).not.toContain('private');
    const body = JSON.parse(text) as { asks: { taskId: string; canDecide: boolean }[]; canDecide: boolean };
    expect(body.asks.map(({ taskId }) => taskId)).toEqual(['north-one', 'north-two.1']);
    return [body.canDecide, ...body.asks.map(({ canDecide }) => canDecide)];
  };
  const review = [true, true, true], view = [false, false, false];
  try {
    expect(await seedConfigDocuments(workspace, {
      documents: { 'config/beads.json': { spokes: [{ asset: 'north.example', prefix: 'north', database: 'north' }] } }, actor: 'fixture',
    })).toMatchObject({ ok: true });
    expect(await putCredential(workspace, { provider: 'ntasks', fields: {
      NTASKS_URL: NTASKS, NTASKS_TOKEN: service, NTASKS_WORKSPACE_ID: ACCOUNT_A, NTASKS_APP_CLIENT_ID: 'home-client',
    } })).toMatchObject({ ok: true });
    expect(await home('answers')).toEqual(review);
    expect(await home('answers', 'operator')).toEqual(review);
    // Signed out, a viewer of this workspace, a sign-in that cannot answer, one made for another Tower, and an Ntasks that does not say who is asking.
    expect(await home(null)).toEqual(view);
    expect(await home('answers', 'viewer')).toEqual(view);
    for (const token of ['reads-only', 'other-app', 'expired', 'unknown']) expect(await home(token), token).toEqual(view);
    access = 'read';
    expect(await home('answers')).toEqual(view);
    expect(new Set(homeReads)).toEqual(new Set([service]));
  } finally { await store.close(); }
});
