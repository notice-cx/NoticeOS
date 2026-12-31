import assert from 'node:assert/strict';
import path from 'node:path';
import { AGENT_ACCESS_PATHS } from '../agent-access.mts';
import { ANALYSIS_WORKFLOWS_PATH } from '../analysis-workflow-request.mts';
import { WORKSPACE_SELECTION_HEADER } from '../browser-request-policy.mts';
import { JOURNEY_READ_TOOL } from '../journey-mcp.mts';
import { PANEL_MCP_TOOL_NAMES } from '../panel-mcp.mts';
import { READ_MODEL_TOOL_NAMES } from '../read-model-tools.mts';
import { ANALYSIS_RUN_TOOLS } from '../analysis-run-tools.mts';
import { PROPOSE_SEARCH_TERMS } from '../search-term-tools.mts';
import { agentToken, CODEX_REVIEW_SCOPES, disconnectAgent, renewedAgentToken } from './customer-analysis-assignment.mjs';

const JOURNEY = { id: 'plan', label: 'Make a plan', goal: 'A finished plan', kind: 'funnel', status: 'active', version: 1, steps: [
  { id: 'start', label: 'Start', alternatives: [{ eventName: 'plan_started' }] },
  { id: 'finish', label: 'Finish', alternatives: [{ eventName: 'plan_finished' }], withinSeconds: 3600 }] };

/** Agents with real tokens against the running server. `east` holds one
 * published panel and one journey; `eastOwner` may also read `west`. Answers
 * the token of an agent of each. */
export async function assertCustomerAgents({ origin, db, east, west, eastOwner, westOwner, asset }) {
  db.cluster.run(`UPDATE noticeos.config_documents SET body=jsonb_set(body::jsonb,'{assets}',
      jsonb_build_object(:'asset',jsonb_build_object('journeys',:'journeys'::jsonb)))::json
    WHERE workspace_id=:'workspace'::uuid AND document_key='value-events';`,
  { vars: { workspace: east.workspaceId, asset, journeys: JSON.stringify([JOURNEY]) } });
  const post = (token, method, params, headers = {}) => fetch(origin + '/api/mcp', { method: 'POST', signal: AbortSignal.timeout(60_000),
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }) });
  const call = async (token, name, args = {}) => {
    const response = await post(token, 'tools/call', { name, arguments: args });
    assert.equal(response.status, 200, await response.clone().text());
    const { result } = await response.json();
    return result.isError ? { refused: result.content[0].text } : result.structuredContent;
  };
  const agent = await agentToken(origin, eastOwner, 'evidence:read');
  const stranger = await agentToken(origin, westOwner, 'evidence:read analysis:review');
  const here = { workspace: east.workspaceId }, there = { workspace: west.workspaceId };

  const { tools } = (await (await post(agent, 'tools/list')).json()).result;
  assert.deepEqual(tools.map(tool => tool.name), ['list_workspaces', 'get_task_guide', ...READ_MODEL_TOOL_NAMES, ...PANEL_MCP_TOOL_NAMES, PROPOSE_SEARCH_TERMS,
    ...ANALYSIS_RUN_TOOLS.map(tool => tool.name), JOURNEY_READ_TOOL.name]);
  assert.deepEqual((await call(agent, 'list_workspaces')).workspaces.map(row => [row.workspaceId, row.role, row.access]).sort(),
    [[east.workspaceId, 'owner', ['evidence:read']], [west.workspaceId, 'viewer', ['evidence:read']]].sort());

  const { panels } = await call(agent, 'list_panels', here);
  assert.deepEqual(panels.map(panel => panel.asset), [asset]);
  const panel = await call(agent, 'get_panel', { ...here, asset });
  assert.equal(panel.version, panels[0].latestVersion);
  assert.ok(panel.collectionReadAt);
  assert.ok(!panel.attention.some(note => /health was not read/u.test(note.detail)), JSON.stringify(panel.attention));
  const { table } = panel.tables.find(entry => entry.rows > 0);
  const counted = await call(agent, 'query_panel', { ...here, asset, sql: `SELECT count(*) AS n FROM ${table}` });
  assert.ok(counted.rows[0][0] > 0);
  // A query reads its own panel's folder and no other file of the server.
  for (const file of [path.join(db.customer, 'settings.json'), path.join(db.customer, 'reports', west.workspaceId, '**')]) {
    assert.match((await call(agent, 'query_panel', { ...here, asset, sql: `SELECT * FROM read_text('${file}')` })).refused, /permission|disabled/iu);
  }
  assert.ok((await call(agent, 'property_report', { ...here, asset })).executive);
  const saved = await call(agent, JOURNEY_READ_TOOL.name, { ...here, asset });
  assert.deepEqual(saved.journeys?.map(row => row.definition), [JOURNEY], JSON.stringify(saved));
  assert.match((await call(agent, JOURNEY_READ_TOOL.name, { ...here, asset: 'unknown.example' })).refused, /does not exist/u);
  const save = await (await post(agent, 'tools/call', { name: 'save_journey', arguments: { ...here, asset, journey: JOURNEY, edit_token: null } })).json();
  assert.match(save.error.message, /no tool named save_journey/u);
  // The same agent in its person's other workspace sees that workspace only.
  assert.deepEqual((await call(agent, 'list_panels', there)).panels, []);

  for (const [name, args] of [['list_panels', {}], ['get_panel', { asset }], ['query_panel', { asset, sql: `SELECT * FROM ${table}` }],
    ['property_report', { asset }], [JOURNEY_READ_TOOL.name, { asset }]]) {
    assert.match((await call(stranger, name, { ...here, ...args })).refused, /^refused:/u, name);
  }
  for (const response of await Promise.all([post(null, 'tools/list'), post('not-a-token-of-this-server', 'tools/list'),
    post(stranger, 'tools/call', { name: 'list_properties', arguments: {} }, { [WORKSPACE_SELECTION_HEADER]: east.workspaceId })])) {
    assert.equal(response.status, 401);
    assert.match(response.headers.get('www-authenticate'), /oauth-protected-resource/u);
  }
  const tasksOnly = await agentToken(origin, eastOwner, 'tasks:read');
  assert.equal((await post(tasksOnly, 'tools/call', { name: 'list_panels', arguments: here })).status, 403);
  const reviewer = await assertProposedSearchTerms();
  await assertSavedRun(reviewer);
  await assertDisconnected(reviewer);

  /** An agent that may submit a review proposes search terms in one workspace;
   * no token of its answers a proposal. Returns that agent's token. */
  async function assertProposedSearchTerms() {
    const terms = async token => {
      const answer = await call(token, 'search_terms', { ...here, asset });
      return [answer.tracked, answer.pending.map(({ proposedAt: _at, estimatedCost: _cost, ...row }) => row)];
    };
    const proposal = { asset, terms: ['fixture map'], reason: 'Decide whether the map page keeps its title.', until: '2099-12-31' };
    const before = await terms(agent);
    // Reading evidence is not enough to propose.
    assert.equal((await post(agent, 'tools/call', { name: PROPOSE_SEARCH_TERMS, arguments: { ...here, ...proposal } })).status, 403);
    const reviewer = await renewedAgentToken(origin, eastOwner, CODEX_REVIEW_SCOPES);
    // An asset with no domain has no search results to track.
    assert.match((await call(reviewer, PROPOSE_SEARCH_TERMS, { ...here, ...proposal })).refused, /has no domain/u);
    const setDomain = domain => db.cluster.run(`UPDATE noticeos.assets SET domain=NULLIF(:'domain','')
      WHERE workspace_id=:'workspace'::uuid AND asset_id=:'asset';`, { vars: { workspace: east.workspaceId, asset, domain } });
    setDomain('fixture.example');
    const filed = await call(reviewer, PROPOSE_SEARCH_TERMS, { ...here, ...proposal });
    assert.equal(filed.status, 'pending', JSON.stringify(filed));
    assert.deepEqual([filed.estimatedCost.weeklyUsd.toFixed(4), filed.estimatedCost.monthlyUsd.toFixed(4)], ['0.0048', '0.0208']);
    assert.deepEqual(await terms(agent), [before[0], [...before[1], { id: filed.proposal.id, ...proposal }]]);
    assert.match((await call(reviewer, PROPOSE_SEARCH_TERMS, { ...here, ...proposal })).refused, /already tracked or waiting/u);
    // The person may only read their other workspace, so their agent may too.
    assert.match((await call(reviewer, PROPOSE_SEARCH_TERMS, { ...there, ...proposal })).refused, /^refused:/u);
    assert.deepEqual(db.cluster.sql(`SELECT workspace_id FROM noticeos.config_documents WHERE document_key='serp-panel' AND body::jsonb ? 'proposals'`),
      [{ workspace_id: east.workspaceId }]);
    // Accepting is a settings save, which no agent token reaches.
    const accept = { ops: [{ kind: 'file-json-delete', file: 'config/serp-panel.json', pointer: `/proposals/${filed.proposal.id}`,
      expect: { ...proposal, proposedAt: filed.proposal.proposedAt } }], slug: 'decline-search-terms' };
    for (const headers of [{}, { [WORKSPACE_SELECTION_HEADER]: east.workspaceId }]) {
      const refused = await fetch(origin + '/api/config', { method: 'PUT', signal: AbortSignal.timeout(60_000),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${reviewer}`, ...headers }, body: JSON.stringify(accept) });
      assert.ok([401, 403, 404].includes(refused.status), `settings save answered ${refused.status}`);
    }
    assert.equal((await terms(agent))[1].length, before[1].length + 1);
    setDomain('');
    return reviewer;
  }

  /** An agent that may submit a review opens a saved run and records its
   * result, while its person may change the workspace that holds the run. */
  async function assertSavedRun(reviewer) {
    const person = { ...eastOwner, 'content-type': 'application/json', origin, [WORKSPACE_SELECTION_HEADER]: east.workspaceId };
    const save = async (route, body) => {
      const response = await fetch(origin + route, { method: 'POST', signal: AbortSignal.timeout(60_000), body: JSON.stringify(body),
        headers: { ...person, 'idempotency-key': 'agent-review' } });
      assert.equal(response.status, 201, await response.clone().text());
      return response.json();
    };
    const { workflow } = await save(ANALYSIS_WORKFLOWS_PATH, { name: 'Saved search review', template: 'weekly-search-review', assetIds: [asset], trigger: { kind: 'manual' } });
    const { run } = await save(`${ANALYSIS_WORKFLOWS_PATH}/${workflow.id}/runs`, {});
    const selection = { workflowId: workflow.id, runId: run.id };
    const result = { outcome: 'insufficient-evidence', summary: 'The saved reports do not cover a comparable period.', findings: [] };
    const steps = [['read_analysis_run', selection], ['complete_analysis_run', { ...selection, result }]];
    const setRole = role => db.cluster.run(`UPDATE noticeos_identity.auth_member SET role=:'role'
      WHERE organization_id=:'workspace'::uuid AND user_id=(SELECT user_id FROM noticeos_identity.auth_member
        WHERE organization_id=:'other'::uuid AND role='viewer');`, { vars: { role, workspace: east.workspaceId, other: west.workspaceId } });
    for (const [name, args] of steps) {
      // Reading evidence is not enough.
      assert.equal((await post(agent, 'tools/call', { name, arguments: { ...here, ...args } })).status, 403, name);
      assert.match((await call(reviewer, name, { ...there, ...args })).refused, /is a viewer in workspace .* needs an owner or operator/u, name);
    }
    for (const [name, args] of steps) assert.match((await call(stranger, name, { ...here, ...args })).refused, /is not one of yours/u, name);
    assert.match((await call(stranger, 'read_analysis_run', { ...there, ...selection })).refused, /not_found/u, 'a run is found in its own workspace only');

    const [[read, opened], [complete, finished]] = steps;
    assert.deepEqual((await call(reviewer, read, { ...here, ...opened })).run.result, null);
    // Its person's role goes down between reading the run and submitting it.
    setRole('viewer');
    try { assert.match((await call(reviewer, complete, { ...here, ...finished })).refused, /^refused: the person you work for is a viewer/u); }
    finally { setRole('owner'); }
    assert.deepEqual((await call(reviewer, read, { ...here, ...opened })).run.result, null);
    assert.deepEqual((await call(reviewer, complete, { ...here, ...finished })).run.result, result);
    assert.match((await call(reviewer, complete, { ...here, ...finished, result: { ...result, outcome: 'no-action' } })).refused, /already_recorded/u);
  }

  /** Its person disconnects one agent in Settings: it is out of every
   * workspace at once, and their other agent is not. */
  async function assertDisconnected(leaving) {
    const listed = async person => (await (await fetch(origin + AGENT_ACCESS_PATHS.connected, { method: 'POST', body: '{}',
      headers: { ...person, 'content-type': 'application/json', origin }, signal: AbortSignal.timeout(15_000) })).json()).agents;
    const before = await listed(eastOwner);
    assert.deepEqual((await call(leaving, 'list_panels', here)).panels.map(row => row.asset), [asset]);
    const clientId = await disconnectAgent(origin, eastOwner, leaving);
    assert.deepEqual((await listed(eastOwner)).map(row => row.clientId), before.map(row => row.clientId).filter(id => id !== clientId));
    assert.equal(before.length - 1, (await listed(eastOwner)).length);
    assert.ok(!(await listed(westOwner)).some(row => before.some(own => own.clientId === row.clientId)), 'a person sees their own agents only');
    for (const place of [here, there]) assert.equal((await post(leaving, 'tools/call', { name: 'list_panels', arguments: place })).status, 401);
    assert.deepEqual((await call(agent, 'list_panels', here)).panels.map(row => row.asset), [asset]);
  }
  return { agent, stranger };
}
