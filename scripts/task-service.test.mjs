import assert from 'node:assert/strict';
import test from 'node:test';
import { createTaskService, mapTaskProjects, TaskServiceAppRefused, TaskServiceToolRefused, TaskServiceUnavailable } from './task-service.mjs';
import { openStandaloneMcp } from './standalone-mcp.mjs';
import { INSTALLATION_TASK_RULES, ntasksGuide, ntasksInstructions, TASK_MCP_TOOLS } from './hosted-task-mcp.mjs';
import { backupTaskHub } from './runner/task-service-poll.mjs';

// scripts/task-service.mts and the standalone MCP's task service. The ingest
// door and the Ntasks Worker behind it are answered here; nothing leaves the test.

const DOOR = 'http://door.test';
const LOCAL = '11111111-1111-4111-8111-111111111111';
const REMOTE = '37e269ad-cd23-4f5c-b3c7-ae5201e79e2d';
const PROJECT = { projectId: '8b3adafa-0d35-8bd9-b981-7a238b7cf410', logicalKey: 'example.com', displayName: 'Example', prefix: 'ex' };

/** The ingest's /api/task-service in front of `ntasks(call)`, which answers
 * `{ status, body }`, or `null` for an Ntasks that does not answer. */
function door(ntasks, { connected = true, seen = [], appClientId = null } = {}) {
  return async (url, init) => {
    assert.equal(url, `${DOOR}/api/task-service`);
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer operator-token');
    if (init.method === 'GET') return Response.json({ connected, origin: connected ? 'https://ntasks.example.com' : null, appClientId });
    const call = JSON.parse(init.body);
    seen.push(call);
    if (!connected) return Response.json({ answered: false, reason: 'not-connected' });
    const answer = await ntasks({ ...call, body: call.body === undefined ? undefined : JSON.parse(call.body) });
    return Response.json(answer === null ? { answered: false, reason: 'network' } : { answered: true, ...answer });
  };
}
/** An Ntasks MCP endpoint whose tools are `tools[name](args)`. */
function mcp(tools) {
  return async ({ path, body }) => {
    if (path === '/api/tasks/projects') return { status: 200, body: { projects: [PROJECT] } };
    assert.equal(path, '/api/mcp');
    const { name, arguments: args } = body.params;
    if (name === 'list_workspaces') return { status: 200, body: { jsonrpc: '2.0', id: body.id, result: { structuredContent: { workspaces: [{ workspaceId: REMOTE }] } } } };
    const tool = tools[name];
    if (!tool) return { status: 200, body: { jsonrpc: '2.0', id: body.id, error: { code: -32602, message: `no tool named ${name}` } } };
    const out = await tool(args);
    return { status: 200, body: { jsonrpc: '2.0', id: body.id, result: out instanceof Error
      ? { isError: true, content: [{ type: 'text', text: out.message }] } : { content: [], structuredContent: out } } };
  };
}
const service = (fetch, now = Date.now) => createTaskService({ door: DOOR, token: async () => 'operator-token', fetch, now });

test('registering the Tower answers its client id, and the next status read names it', async () => {
  let saved = null;
  const asked = [];
  const fetch = async (url, init) => {
    if (url === `${DOOR}/api/task-service`) return Response.json({ connected: true, origin: 'https://ntasks.example.com', appClientId: saved });
    assert.equal(url, `${DOOR}/api/task-service/app`);
    asked.push(JSON.parse(init.body));
    saved = 'tower-registered';
    return Response.json({ clientId: saved, registered: true, held: true });
  };
  const tasks = service(fetch);
  assert.equal(await tasks.appClientId(), null);
  assert.deepEqual(await tasks.registerApp('https://tower.example.com/tasks/signed-in'), { clientId: 'tower-registered', held: true });
  assert.deepEqual(asked, [{ redirectUri: 'https://tower.example.com/tasks/signed-in' }]);
  assert.equal(await tasks.appClientId(), 'tower-registered');

  await assert.rejects(service(async () => Response.json({ refused: { status: 401, error: 'invalid_token' } })).registerApp('https://tower.example.com/tasks/signed-in'),
    error => error instanceof TaskServiceAppRefused && error.code === 'invalid_token' && error.status === 401);
  await assert.rejects(service(async () => Response.json({ answered: false, reason: 'timeout' })).registerApp('https://tower.example.com/tasks/signed-in'),
    error => error instanceof TaskServiceUnavailable && error.reason === 'timeout');
});

test('a call reaches Ntasks through the ingest door, and an unanswered one names why', async () => {
  const seen = [];
  const tasks = service(door(async () => ({ status: 200, body: { events: [], lastSeq: 7 } }), { seen }));
  assert.equal(await tasks.connected(), true);
  assert.equal(await tasks.origin(), 'https://ntasks.example.com');
  assert.equal(await tasks.appClientId(), null);
  assert.equal(await service(door(async () => null, { appClientId: 'tower-client' })).appClientId(), 'tower-client');
  assert.deepEqual(await tasks.call({ method: 'GET', path: '/api/changes?after=7' }), { status: 200, body: { events: [], lastSeq: 7 } });
  await tasks.call({ method: 'POST', path: '/api/tasks', body: { title: 'One' }, idempotencyKey: 'key-12345678' });
  assert.deepEqual(seen, [{ method: 'GET', path: '/api/changes?after=7' },
    { method: 'POST', path: '/api/tasks', body: '{"title":"One"}', idempotencyKey: 'key-12345678' }]);

  await assert.rejects(service(door(async () => null)).call({ method: 'GET', path: '/api/tasks' }),
    error => error instanceof TaskServiceUnavailable && error.reason === 'network');
  await assert.rejects(service(door(async () => null, { connected: false })).call({ method: 'GET', path: '/api/tasks' }),
    error => error instanceof TaskServiceUnavailable && error.reason === 'not-connected');
  await assert.rejects(service(async () => { throw new TypeError('ECONNREFUSED'); }).connected(),
    error => error instanceof TaskServiceUnavailable && error.reason === 'ingest');
});

test('whether a task service is connected is read at most every few seconds', async () => {
  let reads = 0, clock = 0;
  const tasks = service(async (url, init) => { reads += 1; return door(async () => null)(url, init); }, () => clock);
  await tasks.connected(); await tasks.connected();
  assert.equal(reads, 1);
  clock = 6_000;
  await tasks.connected();
  assert.equal(reads, 2);
});

test('where the tasks live is answered within its bound while the ingest stalls: the last answer, from one shared read', async () => {
  let clock = 0, reads = 0, stall = Promise.withResolvers();
  const answer = door(async () => null);
  const tasks = service(async (url, init) => { reads += 1; await stall.promise; return answer(url, init); }, () => clock);
  const inNtasks = { backend: 'ntasks', origin: 'https://ntasks.example.com' };

  assert.deepEqual(await tasks.home(0), { backend: 'unknown', origin: null }, 'before the ingest has ever answered');
  stall.resolve();
  assert.equal(await tasks.connected(), true);
  assert.deepEqual(await tasks.home(0), inNtasks);

  clock = 6_000; stall = Promise.withResolvers();
  assert.deepEqual(await Promise.all([tasks.home(0), tasks.home(0)]), [inNtasks, inNtasks], 'the last answer while the new read waits');
  stall.resolve();
  assert.equal(await tasks.connected(), true);
  assert.equal(reads, 2, 'callers waiting at once share one read');
});

test('a tool call names Ntasks\'s workspace and keeps each refusal\'s own sentence', async () => {
  const calls = [];
  const tasks = service(door(mcp({
    list_tasks: async args => { calls.push(args); return { tasks: [{ id: 'ex-1' }] }; },
    claim_task: async () => new Error('refused: ex-1 is held by someone else.'),
  })));
  assert.deepEqual(await tasks.tool('list_tasks', { workspace: LOCAL, project: PROJECT.projectId }), { tasks: [{ id: 'ex-1' }] });
  assert.deepEqual(calls, [{ workspace: REMOTE, project: PROJECT.projectId }]);
  await assert.rejects(tasks.tool('claim_task', { workspace: LOCAL, project: PROJECT.projectId, task: 'ex-1', idempotency_key: 'claim-12345678' }),
    error => error instanceof TaskServiceToolRefused && error.message === 'refused: ex-1 is held by someone else.');
  await assert.rejects(tasks.tool('close_task', { workspace: LOCAL }),
    error => error instanceof TaskServiceToolRefused && /does not offer close_task yet; nothing was read or changed/u.test(error.message));
  assert.deepEqual(await tasks.projects(), [PROJECT]);
});

test('a saved task project is the Ntasks project with its prefix', () => {
  assert.deepEqual(mapTaskProjects([{ asset: 'example.com', prefix: 'EX' }, { asset: 'shop.example', prefix: 'shop' }], [PROJECT]), [
    { asset: 'example.com', prefix: 'EX', project: PROJECT },
    { asset: 'shop.example', prefix: 'shop', project: null },
  ]);
});

async function standalone(fetch, now = Date.now) {
  const handle = await openStandaloneMcp({ store: { onlyWorkspace: async () => LOCAL, close: async () => {} }, taskService: service(fetch, now) });
  const rpc = async (method, params = {}) => (await handle.handle(new Request('http://localhost/api/mcp', { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }))).json();
  const call = (name, args) => rpc('tools/call', { name, arguments: args });
  return { rpc, call, close: () => handle.close() };
}

const TASK_TOOL_NAMES = new Set(TASK_MCP_TOOLS.map(tool => tool.name));
const ENDPOINT = 'https://ntasks.example.com/api/mcp';

test('while the tasks live in Ntasks, the endpoint lists no task tools and names Ntasks\'s endpoint instead', async t => {
  let connected = true;
  const asked = [];
  const fetch = async (url, init) => door(async call => { asked.push(call); return null; }, { connected })(url, init);
  let clock = 0;
  const local = await standalone(fetch, () => clock);
  t.after(local.close);
  const listedNames = async () => (await local.rpc('tools/list')).result.tools.map(tool => tool.name);

  const names = await listedNames();
  assert.deepEqual(names.filter(name => TASK_TOOL_NAMES.has(name)), []);
  assert.ok(names.includes('list_workspaces') && names.includes('get_task_guide') && names.includes('get_panel'), 'the other tools stay');
  const { instructions } = (await local.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })).result;
  assert.ok(instructions.includes(ENDPOINT));
  const { guide, version } = (await local.call('get_task_guide', {})).result.structuredContent;
  assert.ok(guide.includes(ENDPOINT));
  // NoticeOS's own rules for a task's card and change_class still reach agents writing tasks in Ntasks.
  for (const rule of INSTALLATION_TASK_RULES) assert.ok(instructions.includes(rule) && guide.includes(rule), rule);
  const [workspace] = (await local.call('list_workspaces', {})).result.structuredContent.workspaces;
  assert.equal(workspace.access.some(scope => scope.startsWith('tasks:')), false);
  assert.equal((await local.call('list_workspaces', {})).result.structuredContent.guideVersion, version);

  // A client that listed the task tools earlier is told where the tasks are; nothing runs.
  const claimed = await local.call('claim_task', { workspace: LOCAL, project: PROJECT.projectId, task: 'ex-1', idempotency_key: 'claim-12345678', model: 'm' });
  assert.equal(claimed.result.isError, true);
  assert.ok(claimed.result.content[0].text.includes(ENDPOINT));
  assert.deepEqual(asked, [], 'Ntasks is not asked for a task tool');

  // Disconnected, the installation has no tasks: still no task tools, and the guide names where to connect.
  connected = false; clock = 6_000;
  assert.deepEqual((await listedNames()).filter(name => TASK_TOOL_NAMES.has(name)), []);
  const disconnected = (await local.call('get_task_guide', {})).result.structuredContent;
  assert.notEqual(disconnected.version, version);
  assert.ok(disconnected.guide.includes('Settings → Task projects') && !disconnected.guide.includes(ENDPOINT));
});

test('a task tool waits for the ingest\'s current answer, and is refused once it says the tasks moved to Ntasks', async t => {
  let connected = false, clock = 0, stall = null;
  const fetch = async (url, init) => { if (stall) await stall.promise; return door(async () => null, { connected })(url, init); };
  const local = await standalone(fetch, () => clock);
  t.after(local.close);
  await local.rpc('tools/list');

  // The tasks moved to Ntasks; the next read stalls past the request's short wait.
  connected = true; clock = 6_000; stall = Promise.withResolvers();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const call = local.call('list_tasks', { workspace: LOCAL, project: PROJECT.projectId });
  await new Promise(setImmediate);
  t.mock.timers.tick(2_000);
  await new Promise(setImmediate);
  stall.resolve();
  const answer = await call;
  assert.equal(answer.result.isError, true);
  assert.ok(answer.result.content[0].text.includes(ENDPOINT));
});

test('the guide gives each client’s command only for an address a shell runs unchanged, and says what is missing without it', () => {
  const { guide } = ntasksGuide('https://ntasks.example.com', false);
  assert.ok(guide.includes(`\`claude mcp add --scope user --transport http ntasks ${ENDPOINT}\`, then \`claude mcp login ntasks\``));
  assert.ok(guide.includes(`\`codex mcp add ntasks --url ${ENDPOINT}\``));
  const odd = ntasksGuide('https://$(id).example', false).guide;
  assert.ok(odd.includes('https://$(id).example/api/mcp'), 'the address is still named');
  assert.equal(/(?:claude|codex) mcp/u.test(odd), false);
  for (const said of [guide, odd, ntasksInstructions('https://ntasks.example.com', false)]) assert.match(said, /no Ntasks tools, such as claim_task, that connection is missing/u);
});

test('before the ingest has ever said where the tasks live, the endpoint lists no task tools and a task tool answers unavailable', async t => {
  const down = await standalone(async () => { throw new TypeError('ECONNREFUSED'); });
  t.after(down.close);
  const unknown = await down.call('list_tasks', { workspace: LOCAL, project: PROJECT.projectId });
  assert.equal(unknown.result.isError, true);
  assert.match(unknown.result.content[0].text, /^unavailable:/u);
  // It lists no task tools, and its guide says where the tasks live is unknown.
  assert.deepEqual((await down.rpc('tools/list')).result.tools.map(tool => tool.name).filter(name => TASK_TOOL_NAMES.has(name)), []);
  assert.match((await down.call('get_task_guide', {})).result.structuredContent.guide, /unknown whether its tasks live in Ntasks/u);
});

test('with no task service connected the endpoint has no task tools and names where to connect Ntasks', async t => {
  const local = await standalone(door(async () => { throw new Error('Ntasks must not be asked'); }, { connected: false }));
  t.after(local.close);
  const names = (await local.rpc('tools/list')).result.tools.map(tool => tool.name);
  assert.deepEqual(names.filter(name => TASK_TOOL_NAMES.has(name)), []);
  assert.ok(names.includes('list_workspaces') && names.includes('get_task_guide'), 'the other tools stay');
  const { instructions } = (await local.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })).result;
  assert.ok(instructions.includes('Settings → Task projects'));
  const [workspace] = (await local.call('list_workspaces', {})).result.structuredContent.workspaces;
  assert.equal(workspace.access.some(scope => scope.startsWith('tasks:')), false);
  const listed = await local.call('list_projects', { workspace: LOCAL });
  assert.equal(listed.result.isError, true);
  assert.match(listed.result.content[0].text, /^refused: .*Settings → Task projects/u);
});

test('where the tasks live is the ingest\'s last answer while it cannot say, and unknown before it ever has', async () => {
  let up = true, connected = false, reads = 0, clock = 0;
  const fetch = async (url, init) => { reads += 1; if (!up) throw new TypeError('ECONNREFUSED'); return door(async () => null, { connected })(url, init); };
  const never = service(async () => { reads += 1; throw new TypeError('ECONNREFUSED'); }, () => clock);
  assert.equal(await never.backend(), 'unknown');
  assert.equal(await never.backend(), 'unknown');
  assert.equal(reads, 1, 'a failed read is reused for a few seconds');
  reads = 0;
  const tasks = service(fetch, () => clock);
  assert.equal(await tasks.backend(), 'none');
  clock = 6_000; up = false;
  assert.equal(await tasks.backend(), 'none');
  clock = 12_000; up = true; connected = true;
  assert.equal(await tasks.backend(), 'ntasks');
  clock = 18_000; up = false;
  assert.equal(await tasks.backend(), 'ntasks');
  await assert.rejects(tasks.connected(), error => error instanceof TaskServiceUnavailable && error.reason === 'ingest');
});

test('a known answer that no task service is connected stands while the ingest does not answer', async t => {
  let up = true, clock = 0, reads = 0;
  const fetch = door(async () => { throw new Error('Ntasks must not be asked'); }, { connected: false });
  const local = await standalone(async (url, init) => { reads += 1; if (!up) throw new TypeError('ECONNREFUSED'); return fetch(url, init); }, () => clock);
  t.after(local.close);
  assert.match((await local.call('list_projects', { workspace: LOCAL })).result.content[0].text, /^refused: /u);
  up = false; clock = 6_000; reads = 0;
  const listed = await local.call('list_projects', { workspace: LOCAL });
  assert.match(listed.result.content[0].text, /^refused: .*Settings → Task projects/u);
  assert.equal(reads, 1, 'the ingest was asked, and its last answer stood');
});

test('the backup asks the ingest itself: a disconnected answer a moment ago does not stand for an ingest that now fails or a newly connected Ntasks', async () => {
  let up = true, connected = false, reads = 0;
  const clock = () => 1_000;
  const fetch = async (url, init) => { reads += 1; if (!up) throw new TypeError('ECONNREFUSED'); return door(async () => null, { connected })(url, init); };
  const tasks = service(fetch, clock);
  assert.equal(await tasks.connected(), false);
  up = false; reads = 0;
  assert.equal(await tasks.connected(), false, 'an answer from the last few seconds is reused');
  assert.equal(reads, 0);
  assert.equal(await backupTaskHub(tasks), 'unknown', 'no backup runs on the reused answer');
  assert.equal(reads, 1);
  up = true; connected = true;
  assert.equal(await backupTaskHub(tasks), 'ntasks', 'a newly connected Ntasks is seen at once');
});
