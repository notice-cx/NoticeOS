import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { readScheduleServices } from '../packages/postgres/src/service-grant.mjs';
import { createCustomerSchedules } from './customer-schedule-tick.mjs';
import { openCustomerTarget } from './local-customer-operating.mjs';
import { startLocalCustomerSchedules } from './local-customer-schedules.mjs';
import { startPlan } from './start.mjs';
import { openDevelopmentStart } from './start-development.mjs';
import { REPO_ROOT } from './test-config-isolation.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';
import { availableCustomerPort } from './test/customer-ports.mjs';
import { skipWithoutPostgres } from './test/postgres-skip.mjs';
import { bundleWorkerFixture, Miniflare } from './worker-entry-test-fixture.mjs';

const HOUR_MS = 3_600_000;
const HOUR = Date.parse('2026-11-17T10:00:00Z'), MINUTE = 60_000;
const AT_HOUR = '2026-11-17T10:00:00.000Z/workspace';

test('the customer schedule reads its workspaces from the store', { timeout: 180000 }, async t => {
  const root = testFixtureRoot('n-customer-schedule-');
  let db;
  try {
    const plan = startPlan({ dir: path.join(root, 'customer'), port: await availableCustomerPort() });
    fs.mkdirSync(plan.home, { recursive: true });
    db = await skipWithoutPostgres(t, () => openDevelopmentStart(plan, { profile: 'hosted' }));
    if (!db) return;
    const logins = [db.address, db.grantConnectionString].map(address => new URL(address).username);
    const options = { connectionString: db.address, grantConnectionString: db.grantConnectionString };
    // One site with no domain: the hourly freshness job is its only collection.
    const workspace = (status = 'active') => {
      const binding = { workspaceId: randomUUID(), serviceId: randomUUID() };
      db.cluster.run(`INSERT INTO noticeos.workspaces(workspace_id,slug,display_name,status) VALUES (:'ws'::uuid,:'slug','Fixture',:'status');
        INSERT INTO noticeos.assets(workspace_id,asset_id,display_name,status,list_position) VALUES (:'ws'::uuid,'example-site','Fixture','live',1);
        INSERT INTO noticeos.config_documents(workspace_id,document_key,body,version,updated_by,updated_at)
          VALUES (:'ws'::uuid,'constants','{}',1,'fixture',now());`,
      { vars: { ws: binding.workspaceId, slug: 'fixture-' + binding.workspaceId.slice(0, 8), status } });
      return binding;
    };
    const grant = ({ workspaceId, serviceId }, actions = ['workflows.run'], window = "now(),now()+interval '1 day'") => db.cluster.run(
      `INSERT INTO noticeos_platform.workspace_service_grants(service_id,workspace_id,actions,created_at,expires_at)
        VALUES (:'service'::uuid,:'ws'::uuid,:'actions'::text[],${window})`,
      { vars: { ws: workspaceId, service: serviceId, actions: `{${actions.join(',')}}` } });
    const connect = binding => db.cluster.run(`WITH google AS (INSERT INTO noticeos.integration_connections(workspace_id,provider,scope,created_at,updated_at)
        VALUES (:'ws'::uuid,'google','shared',now(),now()) RETURNING workspace_id,connection_id)
      INSERT INTO noticeos.connection_secrets(workspace_id,connection_id,secret_version,ciphertext,iv,key_version,field_names,created_at)
        SELECT workspace_id,connection_id,1,'\\x00',decode(repeat('00',12),'hex'),1,'[]',now() FROM google`, { vars: { ws: binding.workspaceId } });
    const retire = () => db.cluster.run('UPDATE noticeos_platform.workspace_service_grants SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL');
    const occurrences = () => db.cluster.sql(`SELECT o.workspace_id,o.occurrence,o.state,count(a.*)::int AS attempts
      FROM noticeos.hosted_job_occurrences o LEFT JOIN noticeos.hosted_job_attempts a USING(workspace_id,lane,occurrence)
      WHERE o.lane='freshness' GROUP BY 1,2,3 ORDER BY 1`).map(row => ({ ...row, attempts: Number(row.attempts) }));
    const ran = bindings => bindings.map(binding => ({ workspace_id: binding.workspaceId, occurrence: AT_HOUR, state: 'succeeded', attempts: 1 }))
      .sort((left, right) => left.workspace_id.localeCompare(right.workspace_id));
    const collector = (calls, before = async () => {}) => ({ async fetch(request) {
      calls.push(await request.json());
      await before();
      return Response.json({ outcome: 'ran' });
    } });
    const sessions = async () => {
      // A closed connection leaves pg_stat_activity shortly after the client returns.
      for (let attempt = 0; attempt < 40; attempt++) {
        const open = db.cluster.sql(`SELECT usename FROM pg_stat_activity WHERE usename IN ('${logins.join("','")}')`);
        if (!open.length) return open;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      return db.cluster.sql(`SELECT usename,state FROM pg_stat_activity WHERE usename IN ('${logins.join("','")}')`);
    };

    await t.test('only an active workspace with an unrevoked, unexpired schedule grant is listed, by its newest grant', async () => {
      const listed = workspace(), replaced = workspace(), suspended = workspace('suspended');
      const filingOnly = workspace(), expired = workspace(), revoked = workspace();
      grant(listed);
      grant({ ...replaced, serviceId: randomUUID() }, ['workflows.run'], "now()-interval '1 hour',now()+interval '1 day'");
      grant(replaced);
      grant(suspended);
      grant(filingOnly, ['workflows.run', 'tasks.write']);
      grant(expired, ['workflows.run'], "now()-interval '2 days',now()-interval '1 day'");
      grant(revoked);
      db.cluster.run(`UPDATE noticeos_platform.workspace_service_grants SET revoked_at=clock_timestamp() WHERE service_id=:'service'::uuid`,
        { vars: { service: revoked.serviceId } });
      const services = await readScheduleServices({ connectionString: db.grantConnectionString });
      assert.deepEqual([...services].sort((left, right) => left.workspaceId.localeCompare(right.workspaceId)),
        [listed, replaced].sort((left, right) => left.workspaceId.localeCompare(right.workspaceId)));
      await assert.rejects(readScheduleServices({ connectionString: db.address }), { name: 'ServiceGrantRefused' });
      retire();
    });

    await t.test('a workspace created while a Node timer runs the schedule is collected with no restart, and no session stays open', async t => {
      t.mock.timers.enable({ apis: ['setInterval'] });
      let now = HOUR - 30 * MINUTE;
      const calls = [], logged = [], first = workspace();
      grant(first);
      const schedules = await startLocalCustomerSchedules({ ...options, now: () => now, worker: collector(calls), log: line => logged.push(line) });
      try {
        await schedules.whenIdle();
        assert.deepEqual(await sessions(), []);
        const created = workspace();
        grant(created);
        assert.equal(schedules.status(created.workspaceId), null);
        now = HOUR;
        t.mock.timers.tick(MINUTE);
        await schedules.whenIdle();
        const sent = ({ workspaceId, serviceId }) => ({ workspaceId, serviceId, job: 'freshness', asset: null, occurrence: AT_HOUR });
        assert.deepEqual(calls.sort((left, right) => left.workspaceId.localeCompare(right.workspaceId)),
          [first, created].map(sent).sort((left, right) => left.workspaceId.localeCompare(right.workspaceId)));
        assert.deepEqual(occurrences(), ran([first, created]));
        // Each run leaves one line for the container log.
        assert.ok(logged.every(line => Number.isInteger(line.ms) && line.ms >= 0));
        assert.deepEqual(logged.map(({ ms, ...line }) => line).sort((left, right) => left.workspace.localeCompare(right.workspace)),
          [first, created].map(({ workspaceId }) => ({ event: 'job', job: 'freshness', workspace: workspaceId, occurrence: AT_HOUR,
            state: 'succeeded', attempt: 1, limitMs: 90_000, outcome: 'ran' })).sort((left, right) => left.workspace.localeCompare(right.workspace)));
        assert.equal(schedules.status(created.workspaceId).error, null);
        assert.deepEqual(await sessions(), []);
      } finally { await schedules.close(); retire(); }
    });

    await t.test('the server log names a workspace whose permission ends within a month, once a day', async () => {
      const logged = [], ending = workspace(), later = workspace();
      let now = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
      grant(ending, ['workflows.run'], "now(),now()+interval '29 days'");
      grant(later, ['workflows.run'], "now(),now()+interval '31 days'");
      const schedules = createCustomerSchedules({ ...options, now: () => now, worker: collector([]), log: line => logged.push(line) });
      const said = () => logged.filter(line => line.event === 'permission');
      try {
        await schedules.tick();
        await schedules.tick();
        await schedules.whenIdle();
        assert.equal(said().length, 1);
        const [{ expiresAt, daysLeft, ...line }] = said();
        assert.deepEqual(line, { event: 'permission', workspace: ending.workspaceId, state: 'ending' });
        assert.ok(daysLeft === 28 || daysLeft === 29);
        assert.ok(Date.parse(expiresAt) > now);
        now += 24 * HOUR_MS;
        await schedules.tick();
        assert.deepEqual(said().map(line => line.workspace), [ending.workspaceId, ending.workspaceId]);
        await schedules.whenIdle();
      } finally { await schedules.close(); retire(); db.cluster.run('TRUNCATE noticeos.hosted_job_attempts, noticeos.hosted_job_occurrences'); }
    });

    await t.test('two schedulers on one database run each job occurrence once', async () => {
      db.cluster.run('TRUNCATE noticeos.hosted_job_attempts, noticeos.hosted_job_occurrences');
      let now = HOUR - MINUTE;
      const calls = [], bindings = [workspace(), workspace(), workspace()];
      for (const binding of bindings) grant(binding);
      let release, claimed;
      const held = new Promise(resolve => { release = resolve; });
      const allClaimed = new Promise(resolve => { claimed = resolve; });
      // The first scheduler holds every occurrence while the second one asks for the same ones.
      const worker = collector(calls, () => { if (calls.length === bindings.length) claimed(); return held; });
      const schedulers = [0, 1].map(() => createCustomerSchedules({ ...options, now: () => now, worker }));
      try {
        await Promise.all(schedulers.map(scheduler => scheduler.tick()));
        now = HOUR;
        await schedulers[0].tick();
        await allClaimed;
        await schedulers[1].tick();
        await schedulers[1].whenIdle();
        release();
        await schedulers[0].whenIdle();
        assert.deepEqual(calls.map(call => call.workspaceId).sort(), bindings.map(binding => binding.workspaceId).sort());
        assert.deepEqual(occurrences(), ran(bindings));
      } finally { release(); await Promise.all(schedulers.map(scheduler => scheduler.close())); retire(); }
    });

    await t.test('a restart collects what each workspace missed, whoever joined since, and nothing from before a workspace began', async () => {
      db.cluster.run('TRUNCATE noticeos.hosted_job_attempts, noticeos.hosted_job_occurrences');
      const HOURS = 60 * MINUTE, start = Math.ceil(Date.now() / HOURS) * HOURS;
      const joined = status => { const binding = workspace(status); connect(binding); grant(binding); return binding; };
      const setStatus = (binding, status) => db.cluster.run(`UPDATE noticeos.workspaces SET status=:'status' WHERE workspace_id=:'ws'::uuid`,
        { vars: { ws: binding.workspaceId, status } });
      const receipt = path.join(root, 'restart-receipt.json');
      /** The app from one start to its stop. Returns the Google counters it collected. */
      const running = async (workspaces, at, during = async () => {}) => {
        let now = at;
        const calls = [], operating = { target: 'fixture', workspaces, googleDaily: true, address: db.address, grantAddress: db.grantConnectionString };
        const target = await openCustomerTarget({ url: 'https://tower.example.test' }, operating, path.join(root, 'restart'), receipt);
        const schedules = createCustomerSchedules({ ...options, workspaces, resumeSince: target.resumeSince, now: () => now, worker: collector(calls), log: () => {} });
        try {
          target.ready();
          const tick = async time => { now = time; await schedules.tick(); await schedules.whenIdle(); };
          await tick(at);
          await during(tick);
        } finally { await schedules.close(); await target.close(); }
        return calls.filter(call => call.job === 'counters').map(call => `${call.serviceId} ${call.occurrence.split('/')[0]}`).sort();
      };
      const due = (bindings, time) => bindings.map(binding => `${binding.serviceId} ${new Date(time).toISOString()}`).sort();
      try {
        const declared = joined(), listed = joined(), regranted = joined(), suspended = joined();
        assert.deepEqual(await running([declared], start - MINUTE, tick => tick(start)), due([declared, listed, regranted, suspended], start));

        // While the app is down an hour's collection falls due, and the workspaces change.
        setStatus(suspended, 'suspended');
        db.cluster.run(`UPDATE noticeos_platform.workspace_service_grants SET revoked_at=clock_timestamp() WHERE service_id=:'service'::uuid`,
          { vars: { service: regranted.serviceId } });
        regranted.serviceId = randomUUID();
        grant(regranted);
        const added = joined(), created = joined(), back = start + HOURS + 7 * MINUTE;
        assert.deepEqual(await running([declared, added], back, async tick => {
          setStatus(suspended, 'active');
          await tick(back + MINUTE);
        }), due([declared, listed], start + HOURS));
        // From their own start on, the new ones are collected and caught up like the others.
        assert.deepEqual(await running([declared, added], start + 2 * HOURS), due([declared, listed, regranted, suspended, added, created], start + 2 * HOURS));
        assert.deepEqual(await running([added, declared], start + 3 * HOURS + MINUTE), due([declared, listed, regranted, suspended, added, created], start + 3 * HOURS));
      } finally { retire(); }
    });

    await t.test('a waiting run a person asked for is saved as skipped with its reason once the job is paused, and collects nothing', async () => {
      db.cluster.run('TRUNCATE noticeos.hosted_job_attempts, noticeos.hosted_job_occurrences');
      const binding = workspace(), calls = [], held = Promise.withResolvers();
      connect(binding);
      grant(binding);
      const schedules = createCustomerSchedules({ ...options, workspaces: [binding], now: () => HOUR - MINUTE,
        worker: collector(calls, () => held.promise), log: () => {} });
      try {
        await schedules.tick();
        assert.equal((await schedules.start(binding.workspaceId, 'freshness')).outcome, 'running');
        assert.deepEqual(await schedules.start(binding.workspaceId, 'counters', 1), { job: 'counters', outcome: 'waiting' });
        db.cluster.run(`UPDATE noticeos.config_documents SET body='{"schedules":{"counters":{"enabled":false,"cron":"0 * * * *"}}}',version=2
          WHERE workspace_id=:'ws'::uuid AND document_key='constants'`, { vars: { ws: binding.workspaceId } });
        await schedules.planFrom(binding.workspaceId, 'paused');
        held.resolve();
        await schedules.whenIdle();
        assert.deepEqual(calls.map(call => call.job), ['freshness']);
        const [saved] = db.cluster.sql(`SELECT occurrence,state,jsonb_path_query_first(steps,'$.*.summary') #>> '{}' AS reason
          FROM noticeos.hosted_job_occurrences WHERE lane='counters'`);
        assert.match(saved.occurrence, /^manual\/2026-11-17T09:59:00\.000Z\//u);
        assert.deepEqual([saved.state, saved.reason], ['succeeded', 'This job was paused before the run could start.']);
        assert.deepEqual(db.cluster.sql(`SELECT outcome FROM noticeos.job_runs WHERE workspace_id='${binding.workspaceId}' AND outcome<>'ran'`), [{ outcome: 'skipped' }]);
      } finally { held.resolve(); await schedules.close(); retire(); }
    });

    await t.test('a Worker scheduled handler runs the same tick', async () => {
      db.cluster.run('TRUNCATE noticeos.hosted_job_attempts, noticeos.hosted_job_occurrences');
      const binding = workspace();
      grant(binding);
      const bundle = await bundleWorkerFixture(root, 'customer-schedule', path.join(REPO_ROOT, 'scripts/test/customer-schedule-worker.fixture.mjs'));
      const runtime = new Miniflare({ ...bundle, bindings: { FIXTURE_STORE: db.address, FIXTURE_GRANT: db.grantConnectionString },
        outboundService: async () => { throw new Error('No outside HTTP'); } });
      try {
        const worker = await runtime.getWorker();
        await worker.scheduled({ scheduledTime: new Date(HOUR - MINUTE), cron: '* * * * *' });
        assert.deepEqual(occurrences(), []);
        await worker.scheduled({ scheduledTime: new Date(HOUR), cron: '* * * * *' });
        assert.deepEqual(await (await runtime.dispatchFetch('https://schedule.example.test/')).json(),
          [{ ...binding, job: 'freshness', asset: null, occurrence: AT_HOUR }]);
        assert.deepEqual(occurrences(), ran([binding]));
      } finally { await runtime.dispose(); retire(); }
    });
  } finally {
    db?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
