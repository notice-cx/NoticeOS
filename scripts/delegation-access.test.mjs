import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { WORKSPACE_SESSION_HEADER } from './browser-request-policy.mjs';
import { AdmissionRefused, createWorkspaceAdmission } from './workspace-admission.mjs';
import { OperationRefused, assetMutationRequest, towerOperation } from './workspace-operations.mjs';

const [workspaceId, elsewhere, person, session] = Array.from({ length: 4 }, () => randomUUID());
const origin = 'https://fixture.example.test', path = '/api/assets/example.test/delegation';
const now = Date.parse('2026-10-01T12:00:00Z'), expiresAt = new Date(now + 60_000).toISOString();
const choice = { createdAt: '2026-01-01T00:00:00.000Z', expect: 0, kind: 'copy', level: 'prepare', days: 30 };
const save = (body = choice, headers = {}, method = 'POST', at = path) => new Request(origin + at, { method,
  headers: { 'content-type': 'application/json', origin, [WORKSPACE_SESSION_HEADER]: session, ...headers }, body: JSON.stringify(body) });

/** Asks for whatever action the real route classifies this request as. */
async function admitted(admission, request, requestedWorkspaceId = workspaceId) {
  const { action } = await towerOperation(request.clone());
  return admission.withAdmission(action, { requestedWorkspaceId, correlationId: 'fixture-request' }, request, async context => context);
}

test('only a signed-in workspace owner can save how far Notice may go', async () => {
  let role = 'owner';
  const people = createWorkspaceAdmission({ kind: 'hosted', profile: Symbol(), trustedOrigin: origin, now: () => now,
    membership: async (_headers, id) => id === workspaceId && role
      ? { principalId: person, sessionId: session, expiresAt, workspaceId: id, role, workspaceStatus: 'active' } : null });
  const context = await admitted(people, save());
  assert.equal(context.principalKind, 'person'); assert.equal(context.principalId, person);
  await assert.rejects(admitted(people, save(), elsewhere), AdmissionRefused);
  await assert.rejects(admitted(people, save(choice, { origin: 'https://foreign.example.test' })), AdmissionRefused);
  for (role of ['operator', 'viewer', null]) await assert.rejects(admitted(people, save()), AdmissionRefused, String(role));

  const demo = createWorkspaceAdmission({ kind: 'demo', profile: Symbol(), workspaceId, workspaceStatus: async () => 'active' });
  await assert.rejects(admitted(demo, save()), AdmissionRefused);

  // An owner's agent holding every permission an agent can be given, and a
  // service whose grant names the very action the route needs.
  const agent = createWorkspaceAdmission({ kind: 'hosted', profile: Symbol(), trustedOrigin: origin, now: () => now, membership: async () => null,
    agent: async () => ({ principalId: person, clientId: 'fixture-client', workspaceId, role: 'owner', workspaceStatus: 'active', expiresAt,
      scopes: ['tasks:read', 'tasks:write', 'evidence:read', 'analysis:review'] }) });
  await assert.rejects(admitted(agent, save(choice, { authorization: 'Bearer fixture-agent-token-0123456789' })), AdmissionRefused);
  const { action } = await towerOperation(save());
  const service = createWorkspaceAdmission({ kind: 'service', profile: Symbol(), now: () => now,
    authority: async () => ({ principalId: 'fixture-service', workspaceId, workspaceStatus: 'active', expiresAt, actions: [action] }) });
  await assert.rejects(admitted(service, save()), AdmissionRefused);
});

test('the save carries one choice and nothing that could grant a release or name another person', async () => {
  assert.deepEqual(assetMutationRequest(save()), { kind: 'delegation', asset: 'example.test' });
  for (const extra of [{ mayPublish: true }, { canPublish: true }, { approved: true }, { actor: person }, { until: 9e12 }, { saved: {} }, { holds: {} }])
    await assert.rejects(towerOperation(save({ ...choice, ...extra })), OperationRefused, JSON.stringify(extra));
  for (const method of ['PUT', 'PATCH', 'DELETE']) assert.equal(assetMutationRequest(save(choice, {}, method)), null);
  assert.equal(assetMutationRequest(save(choice, {}, 'POST', path + '?workspace=' + elsewhere)), null);
});
