import assert from 'node:assert/strict';
import path from 'node:path';
import { WORKSPACE_SELECTION_HEADER } from '../browser-request-policy.mjs';
import { JOURNEY_READ_TOOL } from '../journey-mcp.mjs';
import { PANEL_MCP_TOOL_NAMES } from '../panel-mcp.mjs';
import { READ_MODEL_TOOL_NAMES } from '../read-model-tools.mjs';
import { agentToken } from './customer-analysis-assignment.mjs';

const JOURNEY = { id: 'plan', label: 'Make a plan', goal: 'A finished plan', kind: 'funnel', status: 'active', version: 1, steps: [
  { id: 'start', label: 'Start', alternatives: [{ eventName: 'plan_started' }] },
  { id: 'finish', label: 'Finish', alternatives: [{ eventName: 'plan_finished' }], withinSeconds: 3600 }] };

/** Agents with real tokens against the running server. `east` holds one
 * published panel and one journey; `eastOwner` may also read `west`. */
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
  const stranger = await agentToken(origin, westOwner, 'evidence:read');
  const here = { workspace: east.workspaceId }, there = { workspace: west.workspaceId };

  const { tools } = (await (await post(agent, 'tools/list')).json()).result;
  assert.deepEqual(tools.map(tool => tool.name), ['list_workspaces', 'get_task_guide', ...READ_MODEL_TOOL_NAMES, ...PANEL_MCP_TOOL_NAMES, JOURNEY_READ_TOOL.name]);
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
}
