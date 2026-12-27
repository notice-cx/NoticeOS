// Home's AI briefing on a customer server, against a made-up model service:
// the host approves one model address per workspace, an operator connects it,
// Run now writes the briefing, a viewer reads it, and nothing else reaches the
// model. No request leaves this computer.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { openWorkspaceStore } from '../packages/postgres/src/store.mjs';
import { WORKSPACE_SELECTION_HEADER } from './browser-request-policy.mjs';
import { buildDemoWorkerHelpers } from './demo-evaluator.mjs';
import { generateDemoScenario } from './demo-scenario.mjs';
import { fillDemo } from './demo-store.mjs';
import { startAttachedCustomer } from './local-customer-attach.mjs';
import { startLocalCustomer } from './local-customer.mjs';
import { startLocalCustomerSchedules } from './local-customer-schedules.mjs';
import { startPlan } from './start.mjs';
import { openDevelopmentStart } from './start-development.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';
import { customerBuild } from './test/customer-build.mjs';
import { browser, signIn } from './test/customer-browser.mjs';
import { availableCustomerPort } from './test/customer-ports.mjs';
import { skipWithoutPostgres } from './test/postgres-skip.mjs';

const MODEL = 'https://models.example.test/v1/';
const ELSEWHERE = 'https://other-models.example.test/v1/';
const MODEL_ID = 'fixture-model';
const TOKEN = 'fixture-model-token';
const OPERATOR = 'operator@example.test', VIEWER = 'viewer@example.test';

/** An OpenAI-compatible service that lists one model and answers every
 * briefing with no insights, which the briefing accepts as an answer. */
function fakeModel() {
  const calls = [];
  return { calls, async transport(input, init) {
    const url = new URL(input);
    calls.push({ url: url.href, method: init.method, authorization: new Headers(init.headers).get('authorization') });
    if (init.method === 'GET' && url.pathname.endsWith('/v1/models')) return Response.json({ data: [{ id: MODEL_ID }] });
    if (init.method === 'POST' && url.pathname.endsWith('/v1/chat/completions')) {
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'NO_INSIGHTS' } }] });
    }
    return new Response(null, { status: 404 });
  } };
}

test('an operator connects the approved model and runs the briefing; viewers read it and nothing runs it on a timer', { timeout: 300_000 }, async t => {
  const root = testFixtureRoot('n-customer-briefing-');
  const build = customerBuild(root);
  const source = startPlan({ dir: path.join(root, 'source'), port: await availableCustomerPort() });
  const attached = startPlan({ dir: path.join(root, 'runtime'), port: source.port });
  let db, app;
  try {
    db = await skipWithoutPostgres(t, () => openDevelopmentStart(source, { profile: 'hosted' }));
    if (!db) return;
    app = await startLocalCustomer(source, db, { build });
    const [east, west] = app.workspaces;
    for (const person of [east, west]) {
      await signIn(app, person, new URLSearchParams(new URL(person.url).hash.slice(1)).get('invitation'));
    }
    await app.close(); app = undefined;

    // A made-up portfolio with current readings, so the briefing has something to read.
    const scenario = generateDemoScenario({ seed: 'briefing', cutoff: new Date(Date.now() - 3_600_000).toISOString(), release: 'b'.repeat(40) });
    const repo = path.resolve(import.meta.dirname, '..');
    const helpers = await buildDemoWorkerHelpers(repo, { activity: true, configurationRoot: path.join(repo, 'workers/ingest/test/fixture-config') });
    const store = openWorkspaceStore(db.address, { workspaceId: east.workspaceId });
    try {
      await store.write(tx => fillDemo(tx, scenario, { evaluatePulse: helpers.evaluatePulse, codebaseRules: helpers.codebaseRules,
        developmentProfile: { setting: 'noticeos.profile', value: 'development' } }));
    } finally { await store.close(); }

    const { identitySecret, credentialsKey } = JSON.parse(readFileSync(path.join(db.customer, 'settings.json'), 'utf8'));
    const file = path.join(root, 'runtime.json');
    const save = models => writeFileSync(file, JSON.stringify({ format: 'noticeos-customer-operating/1', database: {
      app: db.address, identity: db.identityDatabase, grant: db.grantConnectionString,
    }, identitySecret, credentialsKey, workspaces: [east, west].map(({ workspaceId, serviceId }) => ({ workspaceId, serviceId })),
    mailRecipients: [east.email, west.email, OPERATOR, VIEWER],
    // A provider of its own makes the scheduled jobs run in their separate Worker, as on a server that collects.
    collectorProviders: ['stripe'], models }), { mode: 0o600 });
    const model = fakeModel();
    const launch = async () => {
      app = await startAttachedCustomer(attached, file, { build, collectorTransport: model.transport,
        startSchedules: options => startLocalCustomerSchedules(options) });
      await app.whenIdle();
    };
    const relaunch = async () => { await app.close(); app = undefined; await launch(); };
    save([{ workspaceId: east.workspaceId, baseUrl: MODEL }]);
    await launch();

    const invite = (email, role) => {
      const id = randomUUID();
      db.cluster.run(`INSERT INTO noticeos_identity.auth_invitation(id,organization_id,email,role,status,expires_at,inviter_id)
        SELECT :'id'::uuid,:'workspace'::uuid,:'email',:'role','pending',now()+interval '1 hour',id
        FROM noticeos_identity.auth_user WHERE email=:'owner'`, { vars: { id, workspace: east.workspaceId, email, role, owner: east.email } });
      return id;
    };
    const person = (who, invitation) => {
      db.cluster.run('DELETE FROM noticeos_identity.auth_rate_limit');
      return signIn(app, who, invitation);
    };
    let owner = await person(east), outsider = await person(west);
    let operator = await person({ email: OPERATOR, workspaceId: east.workspaceId }, invite(OPERATOR, 'operator'));
    let viewer = await person({ email: VIEWER, workspaceId: east.workspaceId }, invite(VIEWER, 'viewer'));
    const signInAgain = async () => {
      owner = await person(east); outsider = await person(west);
      operator = await person({ email: OPERATOR, workspaceId: east.workspaceId });
      viewer = await person({ email: VIEWER, workspaceId: east.workspaceId });
    };
    const send = (headers, route, method = 'GET', body) => browser(app.publicOrigin, route, { method, headers, body });
    const briefing = async headers => (await send(headers, '/api/portfolio-brief')).json();
    const refusing = () => [{}, viewer, { ...outsider, [WORKSPACE_SELECTION_HEADER]: east.workspaceId }];
    const fields = base => ({ LOCAL_MODEL_BASE_URL: base, LOCAL_MODEL_ID: MODEL_ID, LOCAL_MODEL_API_TOKEN: TOKEN });
    // Listing models comes before one is chosen.
    const address = base => ({ LOCAL_MODEL_BASE_URL: base, LOCAL_MODEL_API_TOKEN: TOKEN });

    await t.test('an operator connects only the address the server approved', async () => {
      assert.equal((await briefing(viewer)).state, 'disconnected');
      for (const headers of refusing()) {
        assert.ok([401, 403].includes((await send(headers, '/api/integrations/local-model/models', 'POST', { fields: address(MODEL) })).status));
        assert.ok([401, 403].includes((await send(headers, '/api/integrations/local-model/connect', 'POST', { fields: fields(MODEL) })).status));
      }
      const listedElsewhere = (await send(operator, '/api/integrations/local-model/models', 'POST', { fields: address(ELSEWHERE) })).json();
      assert.deepEqual(listedElsewhere, { ok: false, failure: { kind: 'address-not-approved' } });
      const savedElsewhere = (await send(operator, '/api/integrations/local-model/connect', 'POST', { fields: fields(ELSEWHERE) })).json();
      assert.equal(savedElsewhere.failure?.kind, 'address-not-approved', JSON.stringify(savedElsewhere));
      assert.deepEqual(model.calls, [], 'no request reaches an address the server did not approve');

      assert.deepEqual((await send(operator, '/api/integrations/local-model/models', 'POST', { fields: address(MODEL) })).json(),
        { ok: true, models: [MODEL_ID] });
      const connected = (await send(operator, '/api/integrations/local-model/connect', 'POST', { fields: fields(MODEL) })).json();
      assert.equal(connected.verdict, 'accepted', JSON.stringify(connected));
      assert.equal((await send(viewer, '/api/integrations/local-model/budget', 'PUT', { modelOutputTokens: 2048 })).status, 403);
      assert.equal((await send(operator, '/api/integrations/local-model/budget', 'PUT', { modelOutputTokens: 2048 })).status, 204);
      assert.ok(model.calls.every(call => call.url === MODEL + 'models' && call.method === 'GET'));
      assert.equal((await briefing(viewer)).state, 'awaiting');
      assert.equal((await briefing(outsider)).state, 'disconnected', 'another workspace has its own model connection');
    });

    await t.test('Run now writes the briefing with the model connected a moment ago, and a viewer reads it', async () => {
      const workflows = (await send(owner, '/api/workflows')).json();
      assert.ok(workflows.runtime.manualJobs.includes('portfolio-brief'));
      assert.equal(workflows.runtime.jobs.find(job => job.id === 'portfolio-brief').nextRun, null, 'it has no next scheduled time');
      assert.deepEqual(db.cluster.sql("SELECT lane FROM noticeos.hosted_job_occurrences WHERE lane='portfolio-brief'"), [],
        'starting the server runs no briefing');
      const press = headers => send(headers, '/api/workflows', 'POST', { id: 'portfolio-brief' });
      for (const headers of refusing()) assert.ok([401, 403].includes((await press(headers)).status));
      assert.equal(model.calls.filter(call => call.method === 'POST').length, 0);

      const started = await press(operator);
      assert.equal(started.status, 202, JSON.stringify(started.json()));
      assert.equal(started.json().outcome, 'running');
      await app.whenIdle();
      const { selectedRun } = (await send(owner, '/api/workflows?run=' + encodeURIComponent(started.json().runId))).json();
      assert.deepEqual([selectedRun.workflowId, selectedRun.state, selectedRun.trigger], ['portfolio-brief', 'succeeded', { kind: 'manual' }]);
      assert.deepEqual(model.calls.filter(call => call.method === 'POST'),
        [{ url: MODEL + 'chat/completions', method: 'POST', authorization: 'Bearer ' + TOKEN }]);

      const read = await briefing(viewer);
      assert.equal(read.state, 'ready', JSON.stringify(read));
      assert.equal(read.briefing.model, MODEL_ID);
      assert.ok(read.briefing.sources.length > 0, 'the briefing names what it read');
      assert.equal((await briefing(outsider)).state, 'disconnected');
      assert.equal((await send({}, '/api/portfolio-brief')).status, 403);
      assert.deepEqual(db.cluster.sql(`SELECT workspace_id::text FROM noticeos.portfolio_briefings`), [{ workspace_id: east.workspaceId }]);
      assert.ok(db.cluster.sql("SELECT occurrence FROM noticeos.hosted_job_occurrences WHERE lane='portfolio-brief'")
        .every(row => row.occurrence.startsWith('manual/')));
    });

    // The host now approves another address than the saved connection's.
    save([{ workspaceId: east.workspaceId, baseUrl: ELSEWHERE }]);
    await relaunch(); await signInAgain();

    await t.test('a saved connection to an address the server no longer approves is never called', async () => {
      const before = model.calls.length;
      const started = await send(operator, '/api/workflows', 'POST', { id: 'portfolio-brief' });
      assert.equal(started.status, 202, JSON.stringify(started.json()));
      await app.whenIdle();
      const { selectedRun } = (await send(owner, '/api/workflows?run=' + encodeURIComponent(started.json().runId))).json();
      assert.equal(selectedRun.state, 'failed');
      assert.match(JSON.stringify(selectedRun), /This server may not call that model address\./u);
      assert.equal(model.calls.length, before);
      assert.equal((await briefing(viewer)).briefing.model, MODEL_ID, 'the last briefing stays readable');
    });

    await t.test('Run now is refused as soon as the connection is removed', async () => {
      const offered = async () => (await send(operator, '/api/workflows')).json().runtime.manualJobs.includes('portfolio-brief');
      assert.equal(await offered(), true);
      const before = model.calls.length;
      assert.equal((await send(operator, '/api/integrations/local-model/credential', 'DELETE')).status, 204);
      const refused = await send(operator, '/api/workflows', 'POST', { id: 'portfolio-brief' });
      assert.deepEqual([refused.status, refused.json()], [422, { error: 'local_job_not_allowed' }]);
      assert.equal(await offered(), false);
      assert.equal(model.calls.length, before);
    });
  } finally {
    try { await app?.close(); } finally { db?.close(); }
    rmSync(root, { recursive: true, force: true });
  }
});
