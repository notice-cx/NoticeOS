import { env } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { ANALYSIS_WORKFLOWS_PATH } from '../../../scripts/analysis-workflow-request.mjs';
import type { Transaction } from '@noticeos/postgres';
import { controlAgentRun, setAgentWorkPause } from '../../../apps/tower/worker/agent-run-control.js';
import type { WorkspaceContext } from '../../../scripts/workspace-admission.mjs';
import { seedConfigDocuments } from '../src/config-store.js';
import { putCredential } from '../src/credentials.js';
import { handleAnalysisAssignment } from '../src/routes/analysis-assignment.js';

const TOWER = 'https://tower.example.test', NTASKS = 'https://ntasks.example.test';
const id = (n: number) => `00000000-0000-4000-8000-0000000000${n}`;
const [PERSON, WORKFLOW, PROJECT, ACCOUNT, SESSION] = [id(10), id(11), id(12), id(13), id(14)] as const;

it('files a run\'s own page where addresses name the workspace, and finds tasks filed with either link', async () => {
  const plain = { ...env, NOTICEOS_WORKSPACE_PROFILE: 'hosted', NOTICEOS_WORKSPACE_ORIGIN: TOWER, NOTICEOS_NTASKS_ORIGIN: NTASKS };
  const named = { ...plain, NOTICEOS_WORKSPACE_ADDRESSES: '1' };
  await seedConfigDocuments(plain, { actor: 'fixture',
    documents: { 'config/beads.json': { spokes: [{ asset: 'north.example', prefix: 'north', database: 'north' }] } } });
  await putCredential(plain, { provider: 'ntasks', fields: { NTASKS_URL: NTASKS, NTASKS_TOKEN: 'ntasks_service.synthetic', NTASKS_WORKSPACE_ID: ACCOUNT } });
  const { workspaceId, slug } = await env.STORE.write(async tx => {
    await tx.execute(`INSERT INTO noticeos.analysis_workflows(workspace_id,workflow_id,create_key,name,template,asset_ids,trigger_config,created_by)
      VALUES ($1::uuid,$2::uuid,'synthetic-review','Weekly review','weekly-search-review',ARRAY['north.example'],'{"kind":"manual"}',$3::uuid)`,
    [tx.workspaceId, WORKFLOW, PERSON]);
    const [row] = await tx.query<{ slug: string }>('SELECT slug FROM noticeos.workspaces WHERE workspace_id=$1::uuid', [tx.workspaceId]);
    return { workspaceId: tx.workspaceId, slug: row!.slug };
  });
  const startRun = (runId: string) => env.STORE.write(tx => tx.execute(`INSERT INTO noticeos.analysis_workflow_runs(workspace_id,workflow_id,run_id,request_key,source,input,created_by)
    VALUES ($1::uuid,$2::uuid,$3::uuid,$4,'manual',$5::jsonb,$6::uuid)`, [tx.workspaceId, WORKFLOW, runId, 'run-' + runId, JSON.stringify({
    workflow: { assetIds: ['north.example'] }, evidence: { asOf: '2026-09-06T00:00:00.000Z' },
    runbook: { id: 'weekly-search-review', version: 1, title: 'Weekly search review', output: 'A short summary.' } }), PERSON]));

  const filed: { id: string; project: string; description: string }[] = [];
  let loseAnswer = false;
  const fetchImpl: typeof fetch = async (input, init) => {
    const { pathname, searchParams } = new URL(String(input));
    if (pathname === '/api/access/me') return Response.json({ kind: 'service', projects: [{ workspaceId: ACCOUNT, projectId: PROJECT, access: 'write' }] });
    if (pathname === '/api/tasks/projects') return Response.json({ projects: [{ projectId: PROJECT, prefix: 'north', logicalKey: 'north', displayName: 'North' }] });
    if (init?.method === 'POST') {
      const { description } = JSON.parse(String(init.body)) as { description: string };
      const task = { id: `north-${filed.length + 1}`, project: 'north', description };
      filed.push(task);
      return loseAnswer ? new Response('Gone', { status: 502 }) : Response.json({ id: task.id, project: task.project }, { status: 201 });
    }
    if (pathname === '/api/tasks/search') return Response.json({ tasks: filed.filter(task => task.description.includes(searchParams.get('q')!)) });
    const task = filed.find(entry => pathname === '/api/tasks/' + entry.id);
    return task ? Response.json({ task }) : new Response('Not found', { status: 404 });
  };
  const context = { principalKind: 'person', sessionId: SESSION, principalId: PERSON, workspaceId, role: 'owner',
    action: 'analysis.assign', allowedActions: ['tasks.read', 'tasks.write'] } as unknown as WorkspaceContext;
  const post = async (server: typeof plain, runId: string, action: '' | '/reconcile') => {
    const reply = await handleAnalysisAssignment(new Request(`${TOWER}${ANALYSIS_WORKFLOWS_PATH}/${WORKFLOW}/runs/${runId}/assignment${action}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(action ? {} : { projectId: PROJECT }) }), server, context, fetchImpl);
    const { assignment, error } = (await reply.json()) as { assignment?: { taskId: string | null }; error?: string };
    return error ? { status: reply.status, error } : { status: reply.status, taskId: assignment?.taskId };
  };
  const query = (runId: string) => `/workflows?workflow=${WORKFLOW}&run=${runId}`;

  for (const [server, runId, path] of [[plain, id(20), ''], [named, id(21), '/' + slug]] as const) {
    await startRun(runId);
    expect(await post(server, runId, '')).toEqual({ status: 201, taskId: filed.at(-1)!.id });
    expect(filed.at(-1)!.description.split('\n')).toContain(TOWER + path + query(runId));
  }

  // A task whose answer was lost is found again, also when it was filed before the address named the workspace.
  loseAnswer = true;
  for (const [server, runId] of [[plain, id(22)], [named, id(23)]] as const) {
    await startRun(runId);
    expect(await post(server, runId, '')).toEqual({ status: 202, taskId: null });
    expect(await post(named, runId, '/reconcile')).toEqual({ status: 200, taskId: filed.at(-1)!.id });
  }
  loseAnswer = false;

  // While agent work is paused, or the run was asked to stop, no agent is given it.
  const held = id(24), count = filed.length;
  await startRun(held);
  await env.STORE.write(tx => tx.execute(`INSERT INTO noticeos.assets (workspace_id, asset_id, display_name, status)
    VALUES ($1::uuid, 'north.example', 'North', 'live') ON CONFLICT DO NOTHING`, [tx.workspaceId]));
  let version = 0;
  const pause = async (paused: boolean, product?: string) => { ({ version } = await setAgentWorkPause(env.STORE, { expect: version, paused, ...(product ? { product } : {}) }, PERSON)); };
  await pause(true, 'north.example');
  expect(await post(plain, held, '')).toEqual({ status: 409, error: 'agent_work_paused' });
  await pause(false, 'north.example');
  // A person pauses after the project was reserved and before the request to create the task.
  let writes = 0;
  const late = { ...plain, STORE: { ...env.STORE, write: async <T>(work: (tx: Transaction) => Promise<T>) => { if (++writes === 2) await pause(true); return env.STORE.write(work); } } };
  expect(await post(late, held, '')).toEqual({ status: 409, error: 'agent_work_paused' });
  await pause(false);
  await controlAgentRun(env.STORE, WORKFLOW, held, { action: 'stop', assignment: 1 }, PERSON);
  expect(await post(plain, held, '')).toEqual({ status: 409, error: 'analysis_run_stop_requested' });
  expect(filed).toHaveLength(count);
  await controlAgentRun(env.STORE, WORKFLOW, held, { action: 'hand-over', assignment: 1 }, PERSON);
  expect(await post(plain, held, '')).toEqual({ status: 201, taskId: `north-${count + 1}` });
});
