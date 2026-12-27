import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { AGENT_ACCESS_PATHS, AGENT_REVIEW_COMMANDS } from '../agent-access.mjs';
import { WORKSPACE_SELECTION_HEADER } from '../browser-request-policy.mjs';

/** What the command for Codex asks for. */
export const CODEX_REVIEW_SCOPES = /--scopes (\S+)/u.exec(AGENT_REVIEW_COMMANDS.codex)[1].replaceAll(',', ' ');

/** Signs an agent in for `person` as its client would, and returns its access token. */
export const agentToken = async (origin, person, scope) => (await signIn(origin, person, scope)).access_token;

/** The same, then renews the sign-in as a client does when its access token
 * has ended, and returns the new access token. */
export async function renewedAgentToken(origin, person, scope) {
  const { client_id, refresh_token } = await signIn(origin, person, scope);
  assert.equal(typeof refresh_token, 'string', `an agent that asks for ${scope} can renew its sign-in`);
  const renewed = await fetch(origin + '/api/auth/oauth2/token', { method: 'POST', signal: AbortSignal.timeout(15_000),
    body: new URLSearchParams({ client_id, refresh_token, grant_type: 'refresh_token', resource: origin + '/api/mcp' }) });
  assert.equal(renewed.status, 200, await renewed.clone().text());
  return (await renewed.json()).access_token;
}

async function signIn(origin, person, scope) {
  const redirectUri = 'http://127.0.0.1:49195/oauth-test';
  const call = (path, init) => fetch(origin + path, { ...init, redirect: 'manual', signal: AbortSignal.timeout(15_000) });
  const json = { 'content-type': 'application/json' };
  const registration = await call('/api/auth/oauth2/register', { method: 'POST', headers: json, body: JSON.stringify({
    client_name: 'Saved analysis test reviewer', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], scope,
  }) });
  assert.equal(registration.status, 201);
  const { client_id } = await registration.json();
  const verifier = randomBytes(32).toString('base64url');
  const resource = origin + '/api/mcp';
  const requested = new URLSearchParams({ client_id, scope, response_type: 'code', redirect_uri: redirectUri,
    resource, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url') });
  const consent = await call('/api/auth/oauth2/authorize?' + requested, { headers: { cookie: person.cookie } });
  assert.equal(consent.status, 302);
  const pending = new URL(consent.headers.get('location'), origin);
  assert.equal(pending.pathname, '/agent-access');
  const accepted = await call(AGENT_ACCESS_PATHS.approve, { method: 'POST', headers: { ...person, ...json, origin },
    body: JSON.stringify({ oauth_query: pending.search.slice(1), accept: true }) });
  assert.equal(accepted.status, 200);
  const callback = new URL((await accepted.json()).url);
  assert.equal(callback.origin + callback.pathname, redirectUri);
  const exchanged = await call('/api/auth/oauth2/token', { method: 'POST', body: new URLSearchParams({
    client_id, resource, grant_type: 'authorization_code', code: callback.searchParams.get('code'),
    redirect_uri: redirectUri, code_verifier: verifier,
  }) });
  assert.equal(exchanged.status, 200);
  const tokens = await exchanged.json();
  assert.equal(typeof tokens.access_token, 'string');
  return { client_id, ...tokens };
}

/** Presses Disconnect as `person` for the agent that holds `token`, and returns its client id. */
export async function disconnectAgent(origin, person, token) {
  const { azp: clientId } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  const response = await fetch(origin + AGENT_ACCESS_PATHS.disconnect, { method: 'POST', signal: AbortSignal.timeout(15_000),
    headers: { ...person, 'content-type': 'application/json', origin }, body: JSON.stringify({ clientId }) });
  assert.equal(response.status, 200);
  return clientId;
}

export async function assertAnalysisAssignment({ origin, http, owner, otherOwner, ntasks, cluster }) {
  const base = '/api/analysis-workflows';
  const projects = await http(base + '/assignments', { headers: owner.headers });
  assert.equal(projects.status, 200, await projects.clone().text());
  assert.deepEqual((await projects.json()).projects.map(project => project.projectId), [owner.projectId]);
  const created = await http(base, { headers: { ...owner.headers, 'idempotency-key': 'synthetic-analysis-workflow' },
    body: { name: 'Saved search review', template: 'weekly-search-review', assetIds: [owner.prefix + '.example'], trigger: { kind: 'manual' } } });
  assert.equal(created.status, 201, await created.clone().text());
  const { workflow } = await created.json();
  const runs = `${base}/${workflow.id}/runs`;
  const start = (key, body = {}) => http(runs, { headers: { ...owner.headers, 'idempotency-key': key }, body });
  const started = await start('synthetic-analysis-start');
  assert.equal(started.status, 201);
  const { run } = await started.json();
  const path = `${runs}/${run.id}`;
  const assign = (actor, projectId = actor.projectId) => http(path + '/assignment', { headers: actor.headers, body: { projectId } });
  assert.equal((await assign(owner, otherOwner.projectId)).status, 403);
  assert.equal((await assign(otherOwner)).status, 404);
  const first = await Promise.all([assign(owner), assign(owner)]);
  const filed = first.find(reply => reply.status === 201);
  assert.ok(filed, 'Exactly one request may file a task.');
  assert.equal(first.filter(reply => reply.status === 201).length, 1);
  const { assignment } = await filed.json();
  assert.equal(assignment.projectId, owner.projectId);
  assert.equal(typeof assignment.taskId, 'string');
  assert.deepEqual((await (await assign(owner)).json()).assignment, assignment);
  const visible = (await (await http(path, { headers: owner.headers })).json()).run;
  assert.deepEqual(visible.assignment, assignment);
  assert.equal(visible.completedAt, null);
  const found = await ntasks.tool('get_task', { task: assignment.taskId });
  assert.ok(found.task.description.includes(`${origin}/workflows?workflow=${workflow.id}&run=${run.id}`));
  assert.ok(found.task.description.includes('weekly-search-review version 1'));
  assert.ok(found.task.description.includes(owner.prefix + '.example'));
  const matched = await ntasks.tool('list_tasks', { query: run.id });
  assert.deepEqual(matched.tasks.map(task => task.id), [assignment.taskId]);
  await ntasks.tool('close_task', { task: assignment.taskId, reason: 'Synthetic reminder closed.', idempotency_key: 'close-analysis-fixture' });
  assert.equal((await (await http(path, { headers: owner.headers })).json()).run.completedAt, null);
  const retried = await start('synthetic-analysis-retry', { retryOf: run.id });
  assert.equal(retried.status, 201);
  const retryRun = (await retried.json()).run;
  assert.equal((await http(`${runs}/${retryRun.id}/assignment`, { headers: owner.headers, body: { projectId: owner.projectId } })).status, 409);
  const unsent = (await (await start('synthetic-analysis-never-sent')).json()).run;
  cluster.run(`INSERT INTO noticeos.analysis_workflow_assignments
    (workspace_id,workflow_id,run_id,project_id,assigned_by)
    SELECT workspace_id,workflow_id,run_id,:'project'::uuid,created_by FROM noticeos.analysis_workflow_runs
    WHERE workspace_id=:'workspace'::uuid AND run_id=:'run'::uuid`, {
    vars: { workspace: owner.headers[WORKSPACE_SELECTION_HEADER], run: unsent.id, project: owner.projectId },
  });
  const unsentPath = `${runs}/${unsent.id}/assignment`;
  const checkUnsent = await http(unsentPath + '/reconcile', { headers: owner.headers, body: {} });
  assert.equal(checkUnsent.status, 202);
  assert.equal((await checkUnsent.json()).assignment.deliveryStartedAt, null);
  assert.deepEqual((await ntasks.tool('list_tasks', { query: unsent.id })).tasks, []);
  const resend = () => http(unsentPath, { headers: owner.headers, body: { projectId: owner.projectId } });
  const retryDelivery = await Promise.all([resend(), resend()]);
  assert.equal(retryDelivery.filter(reply => reply.status === 201).length, 1);
  const recoveredTask = (await retryDelivery.find(reply => reply.status === 201).json()).assignment;
  assert.ok(recoveredTask.deliveryStartedAt);
  assert.deepEqual((await ntasks.tool('list_tasks', { query: unsent.id })).tasks.map(task => task.id), [recoveredTask.taskId]);

  const lost = (await (await start('synthetic-analysis-unconfirmed')).json()).run;
  cluster.run(`INSERT INTO noticeos.analysis_workflow_assignments
    (workspace_id,workflow_id,run_id,project_id,assigned_by,delivery_started_at)
    SELECT workspace_id,workflow_id,run_id,:'project'::uuid,created_by,now() FROM noticeos.analysis_workflow_runs
    WHERE workspace_id=:'workspace'::uuid AND run_id=:'run'::uuid`, {
    vars: { workspace: owner.headers[WORKSPACE_SELECTION_HEADER], run: lost.id, project: owner.projectId },
  });
  const lostLink = `${origin}/workflows?workflow=${workflow.id}&run=${lost.id}`;
  const unconfirmed = await ntasks.call('POST', '/api/tasks', { idempotencyKey: 'synthetic-lost-analysis-response',
    body: { projectId: owner.projectId, title: 'Review saved analysis', description: `Open in NoticeOS.\n\n${lostLink}` } });
  assert.ok([200, 201].includes(unconfirmed.status));
  const retryAssignment = await http(`${runs}/${lost.id}/assignment`, { headers: owner.headers, body: { projectId: owner.projectId } });
  assert.equal(retryAssignment.status, 202);
  const reconciled = await http(`${runs}/${lost.id}/assignment/reconcile`, { headers: owner.headers, body: {} });
  assert.equal(reconciled.status, 200);
  assert.equal((await reconciled.json()).assignment.taskId, unconfirmed.body.id);
  assert.deepEqual((await ntasks.tool('list_tasks', { query: lost.id })).tasks.map(task => task.id), [unconfirmed.body.id]);

  // An agent connected with the ordinary commands follows the task: it names no
  // workspace header, and takes the run and the tools from the task's own words.
  const mcp = (token, name, args) => http('/api/mcp', { headers: { authorization: `Bearer ${token}` },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
  const steps = found.task.description.slice(found.task.description.indexOf('## Steps for an agent'));
  const named = JSON.parse(/`(\{.*\})`/u.exec(steps)[1]);
  assert.deepEqual(named, { workspace: owner.headers[WORKSPACE_SELECTION_HEADER], workflowId: workflow.id, runId: run.id });
  const [read, complete] = [...steps.matchAll(/`([a-z]+_analysis_run)`/gu)].map(match => match[1]);
  assert.ok(steps.includes(AGENT_REVIEW_COMMANDS.claude) && steps.includes(AGENT_REVIEW_COMMANDS.codex));
  const evidenceToken = await agentToken(origin, owner.headers, 'evidence:read');
  assert.equal((await mcp(evidenceToken, read, named)).status, 403);
  const reviewToken = await renewedAgentToken(origin, owner.headers, CODEX_REVIEW_SCOPES);
  const loaded = await mcp(reviewToken, read, named);
  assert.equal(loaded.status, 200);
  const opened = (await loaded.json()).result.structuredContent.run;
  // The task names these two fields: what to follow, and whether there is anything left to do.
  assert.ok(steps.includes('`runbook`') && opened.runbook.steps.length > 0);
  assert.deepEqual([steps.includes('`result` is not `null`'), opened.id, opened.result], [true, run.id, null]);
  const result = { outcome: 'insufficient-evidence', summary: 'The saved reports do not cover a comparable period.', findings: [] };
  const finished = await mcp(reviewToken, complete, { ...named, result });
  assert.equal(finished.status, 200);
  assert.deepEqual((await finished.json()).result.structuredContent.run.result, result);
  assert.deepEqual((await (await http(path, { headers: owner.headers })).json()).run.result, result);

  // An agent disconnected between reading a run and submitting its result
  // leaves the run open.
  const open = (await (await start('synthetic-analysis-disconnected')).json()).run;
  const leaving = await agentToken(origin, owner.headers, CODEX_REVIEW_SCOPES);
  const held = { ...named, runId: open.id };
  assert.equal((await mcp(leaving, read, held)).status, 200);
  await disconnectAgent(origin, owner.headers, leaving);
  assert.equal((await mcp(leaving, complete, { ...held, result })).status, 401);
  assert.equal((await (await http(`${runs}/${open.id}`, { headers: owner.headers })).json()).run.completedAt, null);
}
