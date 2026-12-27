import assert from 'node:assert/strict';
import { openWorkspaceStore } from '../../packages/postgres/src/store.mjs';

/** Agent work past what the month includes, over the hosted routes and the
 * hourly schedule: it waits, starts when a result frees room, and starts at
 * once when the owner allows an extra. */
export async function verifyAgentCapacity({ http, resources, workspace, asset, owner, otherOwner, viewer }) {
  const analysis = '/api/analysis-workflows';
  let keys = 0;
  const keyed = () => ({ ...owner, 'Idempotency-Key': `agent-work-request-${++keys}` });
  const body = async (response, status) => {
    assert.equal(response.status, status, await response.clone().text());
    return response.json();
  };
  const { workflow } = await body(await http(analysis, { headers: keyed(), body: { name: 'Review search on request', template: 'weekly-search-review',
    assetIds: [asset], trigger: { kind: 'manual' } } }), 201);
  const at = `${analysis}/${workflow.id}`, runs = [];
  const start = () => http(at + '/runs', { headers: keyed(), body: {} });
  let response = await start();
  for (; response.status === 201 && runs.length < 50; response = await start()) runs.push((await response.json()).run);
  const { waiting } = await body(response, 202);
  assert.ok(runs.length > 1, 'the month includes some work');
  assert.equal(waiting.extra.answer, null);
  const extra = { retryOf: null, month: waiting.month, cents: waiting.extra.cents, answer: 'declined' };
  const answer = (headers, change = {}) => http(at + '/extra', { headers, body: { ...extra, ...change } });
  assert.deepEqual((await body(await http(analysis, { headers: owner }), 200)).waiting, [waiting]);
  assert.deepEqual((await body(await http(analysis, { headers: otherOwner }), 200)).waiting, []);
  assert.equal((await answer(viewer)).status, 403);
  assert.equal((await answer({ ...owner, origin: 'https://untrusted.example' })).status, 403);
  assert.equal((await answer(otherOwner)).status, 409);
  assert.equal((await answer(owner, { cents: String(extra.cents) })).status, 400);
  assert.equal((await body(await answer(owner), 200)).waiting.extra.answer, 'declined');

  const store = openWorkspaceStore(resources.connectionString, { workspaceId: workspace.workspaceId });
  try {
    const job = async () => (await resources.analysis.targets(store)).find(item => item.job.endsWith(workflow.id));
    assert.equal(await job(), undefined, 'a run without room is not looked at by the timer');
    for (const run of runs.slice(0, 2)) await body(await http(`${at}/runs/${run.id}/complete`, { headers: owner,
      body: { outcome: 'no-action', summary: 'Nothing to change', findings: [] } }), 200);
    const { open, manualOnly } = await job();
    assert.equal(manualOnly, true);
    await resources.analysis.run({ store, principalId: resources.workspaces.find(binding => binding.workspaceId === workspace.workspaceId).serviceId,
      workflowId: workflow.id, ...open });
    assert.equal(await job(), undefined);
  } finally { await store.close(); }
  const resumed = await body(await http(at, { headers: owner }), 200);
  assert.equal(resumed.runs.length, runs.length + 1);
  assert.deepEqual(resumed.waiting, []);

  const again = await body(await start(), 202);
  const allowed = await body(await answer(owner, { cents: again.waiting.extra.cents, answer: 'approved' }), 200);
  assert.equal(allowed.run.workflowId, workflow.id);
  assert.deepEqual(allowed.run.workflow, workflow, 'the answer changes no setting of the workflow');
}
