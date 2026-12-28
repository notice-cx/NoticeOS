import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { verifyComposeCustomerWorkspace } from '../deploy/compose/customer-entry.mjs';
import { createCloudflareD1BackupClient } from './cloudflare-d1-backup.mjs';
import { createCustomerSchedules } from './customer-schedule-tick.mjs';
import { createCustomerBackup, customerBackupGateway, CUSTOMER_BACKUP_EFFECT_MS } from './customer-backup.mjs';
import { startLocalCustomerSchedules } from './local-customer-schedules.mjs';
import { deleteWorkspace } from './customer-delete.mjs';
import { DELETED_WORKSPACES, deletedOn, forgetDeletion, leftOutLine, noteDeletion } from './customer-deleted-workspaces.mjs';
import { withoutDeletedWorkspace } from './local-customer-operating.mjs';
import { findPostgres } from './postgres-dev.mjs';
import { openDevelopmentStart } from './start-development.mjs';
import { startPlan } from './start.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';
import { sealedProviderSql } from './test-fixtures/customer-backup.mjs';
import { availableCustomerPort } from './test/customer-ports.mjs';
import { skipWithoutPostgres } from './test/postgres-skip.mjs';
import { restoreSession } from './workspace-database.mjs';

test('a server whose settings file names a workspace without records', { timeout: 120_000 }, async t => {
  const root = testFixtureRoot('n-left-out-'), port = await availableCustomerPort(), origin = `http://127.0.0.1:${port}`;
  let db;
  try {
    db = await skipWithoutPostgres(t, () => openDevelopmentStart(startPlan({ dir: path.join(root, 'database'), port }), { profile: 'hosted' }));
    if (!db) return;
    const list = path.join(root, DELETED_WORKSPACES), settings = path.join(root, 'customer-runtime.json');
    const live = restoreSession(findPostgres(), { host: db.cluster.socketDir, port: db.cluster.loopbackPort, database: 'noticeos_dev' });
    const customer = name => ({ id: randomUUID(), service: randomUUID(), name });
    const north = customer('North'), south = customer('South'), west = customer('West');
    const add = who => live.run(`SET session_replication_role = replica;
      INSERT INTO noticeos.workspaces (workspace_id,slug,display_name,status) VALUES ('${who.id}','${who.name.toLowerCase()}','${who.name}','active');
      INSERT INTO noticeos_identity.auth_organization (id,name,slug,created_at) VALUES ('${who.id}','${who.name}','${who.name.toLowerCase()}',now());
      INSERT INTO noticeos_platform.workspace_service_grants (service_id,workspace_id,actions,expires_at) VALUES ('${who.service}','${who.id}',ARRAY['workflows.run'],now() + interval '1 day');`);
    [north, south].forEach(add);
    const key = Buffer.alloc(32, 1).toString('base64');
    // This connection has no permission for backups, so a backup that needed it would fail.
    live.run(sealedProviderSql(south.id, key, 'ntasks', { NTASKS_URL: 'https://tasks.example/', NTASKS_TOKEN: 'fixture' }));
    const naming = who => ({ address: db.address, identityAddress: db.identityDatabase, grantAddress: db.grantConnectionString, identitySecret: 'fixture'.repeat(8),
      workspaces: [{ workspaceId: who.id, serviceId: who.service }], collectorProviders: ['clarity'], siteChecks: [{ workspaceId: who.id, asset: 'shop' }] });
    const start = async operating => {
      const used = await withoutDeletedWorkspace(operating, list, origin);
      await verifyComposeCustomerWorkspace(origin, used);
      return used;
    };

    await t.test('the app stops when the records are missing by a fault', async () => {
      await assert.rejects(start(naming(west)), /exactly the prepared customer workspace/u);
      writeFileSync(list, 'not a list');
      await assert.rejects(start(naming(west)), /exactly the prepared customer workspace/u);
      rmSync(list);
    });

    await t.test('a running app goes on with the backups when their owner is deleted', async () => {
      const east = customer('East'), state = path.join(root, 'running'), deletions = path.join(state, DELETED_WORKSPACES), lastNightly = path.join(state, 'staging.last-nightly');
      const day = 86_400_000, first = Date.parse('2026-12-14T04:00:00Z'), emails = [], logs = [];
      let clock, asked = 0, answer = { ok: true };
      add(east);
      mkdirSync(state, { mode: 0o700 });
      const backup = createCustomerBackup({ address: db.address, grantAddress: db.grantConnectionString, workspaceId: east.id, credentialsKey: key, client: '/fixture',
        staging: path.join(state, 'staging'), backupStatus: async () => ({ available: true }), requestBackup: async () => { asked++; return answer; } });
      const app = createCustomerSchedules({ workspaces: [{ workspaceId: east.id, serviceId: east.service }], connectionString: db.address,
        grantConnectionString: db.grantConnectionString, backup, now: () => clock, effectLimits: { backup: CUSTOMER_BACKUP_EFFECT_MS }, log: entry => logs.push(entry),
        operator: { origin, to: 'operator@example.test', async send(message) { emails.push(message); } } });
      const at = async time => { clock = time; await app.tick(); await app.whenIdle(); };
      const owned = () => live.sql(`SELECT state FROM noticeos.hosted_job_occurrences WHERE workspace_id='${east.id}' AND lane='backup' ORDER BY occurrence`).map(row => row.state);
      const gateway = customerBackupGateway(backup, { fetch: async () => new Response('owner') }, 'x-proof', 'proof');
      const inventory = () => gateway(new Request('https://backup.internal/'));
      try {
        await at(first);
        noteDeletion(deletions, east.id, new Date(first));
        await at(first + day);
        assert.deepEqual([asked, owned()], [2, ['succeeded', 'succeeded']], 'an open workspace keeps the backups');
        assert.equal(await (await inventory()).text(), 'owner');
        forgetDeletion(deletions, east.id);

        clock = first + day + 8 * 3_600_000;
        await deleteWorkspace('delete', { live, workspaceId: east.id, files: path.join(state, 'files'), cache: path.join(state, 'no-cache-yet'), databaseUrl: db.address, longestReading: 0, deleted: deletions, pause: 50,
          ask: async () => east.name, say: () => {}, now: () => clock });
        await at(clock + 60_000);
        assert.equal(asked, 2, 'the deletion itself starts no backup');
        await at(first + 2 * day);
        assert.equal(asked, 3, 'the next night has its backup without a restart');
        assert.deepEqual(await app.manualBackup(), { ok: true });
        assert.equal(asked, 4);
        assert.equal((await inventory()).status, 409);
        answer = { ok: false, stage: 'postgres', cause: 'stage_failed' };
        await at(first + 3 * day);
        await at(first + 4 * day);
        assert.equal(emails.length, 1);
        assert.match(emails[0].text, /Backup of: 2026-12-17 04:00 UTC\n.*\nLast nightly backup that finished: 2026-12-16 04:00 UTC\n/u);

        answer = { ok: true };
        rmSync(lastNightly);
        mkdirSync(lastNightly);
        await at(first + 5 * day);
        assert.equal(asked, 7);
        assert.equal(logs.findLast(row => row.job === 'backup').state, 'succeeded', 'a backup counts although its date cannot be saved');
        answer = { ok: false, stage: 'postgres', cause: 'stage_failed' };
        await at(first + 6 * day);
        assert.equal(emails.length, 2);
        assert.match(emails[1].text, /Backup of: 2026-12-20 04:00 UTC\n.*\nLast nightly backup that finished: 2026-12-19 04:00 UTC\n/u);
        assert.deepEqual(live.sql(`SELECT count(*)::int AS n FROM noticeos.job_runs WHERE job='backup'`), [{ n: '0' }]);
      } finally { await app.close(); }
    });

    await t.test('the app starts with another customer when the workspace was deleted on purpose', async () => {
      const said = [], day = '2026-12-24';
      writeFileSync(settings, JSON.stringify({ workspaces: [{ workspaceId: north.id }] }));
      const remove = before => deleteWorkspace('delete', { live, workspaceId: north.id, files: path.join(root, 'files'), cache: path.join(root, 'no-cache-yet'), databaseUrl: db.address, longestReading: 0, settings, deleted: list, pause: 50, before,
        ask: async () => north.name, say: line => said.push(line), now: () => Date.parse(`${day}T12:00:00Z`) });
      const used = { ...naming(south), siteChecks: [], leftOut: { workspaceId: north.id, day, emailed: false } };
      await assert.rejects(remove(async step => { if (step === 'records') throw new Error('stopped'); }), /stopped/u);
      assert.deepEqual(await start(naming(north)), used, 'after an interrupted deletion');
      await remove();
      assert.match(said[0], /names it in workspaces, and this command does not change that file\. The app leaves the workspace out at its next start and puts South in its place/u);
      assert.deepEqual(await start(naming(north)), used);
      assert.equal((await start({ ...naming(north), operatorEmail: 'operator@example.test' })).leftOut.emailed, true);
      assert.match(leftOutLine(used.leftOut, { backup: true }), new RegExp(`still names workspace ${north.id}, whose deletion began on ${day}\\..* Set operatorEmail there to get an email when one fails\\.`, 'u'));
      assert.match(leftOutLine({ ...used.leftOut, emailed: true }, { backup: true }), /When one fails, operatorEmail gets an email\./u);
      const without = leftOutLine(used.leftOut, { backup: undefined });
      assert.match(without, /in its place\. The server has no backup worker, so it makes no backups\. Put a customer/u);
      assert.doesNotMatch(without, /go on|operatorEmail/u);

      const asked = [];
      let respond = async () => ({ ok: true });
      const serverCopy = leftOut => createCustomerBackup({ address: db.address, workspaceId: south.id, credentialsKey: key, ntasksOrigin: 'https://tasks.example', connections: false, leftOut,
        client: '/fixture', staging: path.join(root, 'staging'), backupStatus: async () => ({ available: true }), requestBackup: async (_client, { signal, ...request }) => { asked.push(request, await backup.sameTaskRevision()); return respond(signal); } });
      const backup = serverCopy(used.leftOut);
      const gateway = customerBackupGateway(backup, { fetch: () => assert.fail('no replacement workspace credentials') });
      const client = createCloudflareD1BackupClient({ repoRoot: '/state', transport: 'container', readBootstrap: () => ({ OPERATOR_TOKEN: 'example' }),
        fetchImpl: (url, init) => gateway(new Request(url, init)) });
      assert.equal(await client.inventory(), null);
      assert.equal((await gateway(new Request('https://backup.internal/', { method: 'POST' }))).status, 403);
      assert.equal((await gateway(new Request('https://backup.internal/?id=1'))).status, 403);
      assert.deepEqual([await backup.check(), await backup.inventory()], [null, null]);
      live.run(`INSERT INTO noticeos.config_documents(workspace_id,document_key,version,body,updated_at,updated_by)
        VALUES ('${south.id}','constants',1,'{"schedules":{"backup":{"enabled":false,"cron":"0 8 * * *"}}}',now(),'fixture')`);
      const logs = [], due = Date.parse('2026-12-24T04:00:00Z');
      const scheduled = (by = backup) => startLocalCustomerSchedules({ workspaces: used.workspaces, connectionString: db.address,
        grantConnectionString: db.grantConnectionString, backup: by, now: () => due, backupResumeSince: due - 60000, log: entry => logs.push(entry) });
      const scheduler = await scheduled();
      try {
        await scheduler.whenIdle();
        assert.deepEqual(asked, [{ customer: true }, true]);
        assert.equal(scheduler.status(south.id).registeredJobs.includes('backup'), false);
        assert.deepEqual(await scheduler.manualBackup(), { ok: true });
        assert.deepEqual(asked, [{ customer: true }, true, { customer: true }, true]);
        assert.deepEqual(logs.filter(row => row.job === 'backup').map(row => [row.manual, row.ok]), [[false, true], [true, true]]);
        assert.deepEqual(live.sql(`SELECT lane FROM noticeos.hosted_job_occurrences WHERE workspace_id='${south.id}' AND lane='backup'`), []);
      } finally { await scheduler.close(); }
      const restarted = await scheduled(serverCopy(used.leftOut));
      try {
        await restarted.whenIdle();
        assert.equal(asked.length, 4, 'a restart does not repeat the nightly backup');
      } finally { await restarted.close(); }

      let clock = due + 86_400_000;
      const nextDay = () => createCustomerSchedules({ workspaces: used.workspaces, connectionString: db.address,
        grantConnectionString: db.grantConnectionString, backup, now: () => clock, backupResumeSince: clock - 60000,
        effectLimits: { backup: CUSTOMER_BACKUP_EFFECT_MS }, log: entry => logs.push(entry) });
      const began = Promise.withResolvers();
      respond = signal => new Promise(resolve => {
        signal.addEventListener('abort', () => resolve({ ok: false, stage: 'preparation', cause: 'worker_timeout' }), { once: true });
        began.resolve(signal);
      });
      const stopping = nextDay();
      await stopping.tick();
      const waiting = await began.promise;
      await stopping.close();
      assert.equal(waiting.aborted, true);
      assert.equal(await backup.check(), null);
      let attempts = 0;
      respond = async () => ++attempts === 1 ? { ok: false, stage: 'preparation', cause: 'worker_busy' } : { ok: true };
      const retry = nextDay();
      try {
        await retry.tick();
        await retry.whenIdle();
        assert.equal(attempts, 1);
        assert.equal(backup.healthy(), true);
        clock += 60000;
        await retry.tick();
        await retry.whenIdle();
        assert.equal(attempts, 2);
        assert.equal(backup.healthy(), true);
        assert.deepEqual(logs.filter(row => row.job === 'backup').map(row => row.state), ['succeeded', 'succeeded', 'succeeded']);
      } finally { await retry.close(); }

      clock = due + 2 * 86_400_000;
      respond = async () => ({ ok: false, stage: 'preparation', cause: 'worker_busy' });
      const blocked = nextDay();
      const advance = async ms => { clock += ms; await blocked.tick(); await blocked.whenIdle(); };
      const failures = () => logs.filter(row => row.job === 'backup' && !row.ok);
      try {
        await advance(0);
        assert.equal(backup.healthy(), true);
        assert.deepEqual(failures(), []);
        await advance(CUSTOMER_BACKUP_EFFECT_MS);
        assert.equal(backup.healthy(), false);
        assert.deepEqual(failures().map(row => [row.state, row.cause]), [['failed', 'worker_busy']]);
        await advance(CUSTOMER_BACKUP_EFFECT_MS);
        assert.equal(backup.healthy(), false);
        assert.equal(failures().length, 1);
        respond = async () => ({ ok: true });
        await advance(CUSTOMER_BACKUP_EFFECT_MS);
        assert.equal(backup.healthy(), true);
        assert.equal(logs.filter(row => row.job === 'backup').at(-1).ok, true);
      } finally { await blocked.close(); }

      // Nobody's pages show these backups, so the person who runs the server gets an email.
      const emails = [];
      let relay = true, night = 3;
      const failing = { ok: false, stage: 'postgres', cause: 'stage_failed' };
      const opened = async (act, { to = 'operator@example.test', by = backup } = {}) => {
        const run = createCustomerSchedules({ workspaces: used.workspaces, connectionString: db.address, grantConnectionString: db.grantConnectionString,
          backup: by, now: () => clock, backupResumeSince: clock - 60000, effectLimits: { backup: CUSTOMER_BACKUP_EFFECT_MS }, log: entry => logs.push(entry),
          operator: to && { origin, to, async send(message) { if (!relay) throw new Error('relay away'); emails.push(message); } } });
        const at = async time => { clock = time; await run.tick(); await run.whenIdle(); };
        try { await act(run, at); } finally { await run.close(); }
      };
      const watched = (answer, act, options) => opened(async (run, at) => {
        respond = async () => answer;
        await at(due + ++night * 86_400_000);
        await act?.(run, at);
      }, options);
      const reopened = options => opened((_run, at) => at(clock + 60_000), options);
      await watched(failing, run => run.manualBackup());
      await watched(failing);
      assert.equal(emails.length, 1, 'one email for every failure since the last backup that finished, also after a restart');
      assert.deepEqual(Object.keys(emails[0]), ['subject', 'text']);
      assert.equal(emails[0].subject, 'Backup failed on 127.0.0.1');
      assert.match(emails[0].text, /Backup of: 2026-12-28 04:00 UTC\nWhat failed: Operational database failed\nLast nightly backup that finished: 2026-12-26 04:00 UTC\n/u);
      for (const who of [north, south]) for (const value of [who.name, who.name.toLowerCase(), who.id, who.service]) {
        assert.equal(JSON.stringify(emails).includes(value), false, 'the email names no customer');
      }
      await watched({ ok: true }, async run => { respond = async () => failing; await run.manualBackup(); });
      assert.equal(emails.length, 1, 'a person who asked for the backup reads its result');
      relay = false;
      await watched({ ok: false, stage: 'retention', cause: 'stage_failed', backup: { complete: true, local: { status: 'completed' } } }, async (run, at) => {
        assert.equal(emails.length, 1);
        relay = true;
        await at(clock + 60_000);
        assert.equal(emails.length, 1);
        await at(clock + 5 * 60_000);
      });
      assert.equal(emails.length, 2, 'an email the relay refused is sent later');
      assert.match(emails[1].text, /A complete backup was saved on the server before that\./u);
      assert.deepEqual(logs.filter(row => row.event === 'backup-notice').map(row => row.outcome), ['sent', 'failed', 'sent']);

      const older = { ...backup, operatorNotice: () => null };
      await watched({ ok: true }, undefined, { by: older });
      await watched(failing);
      assert.equal(emails.length, 3, 'an older version of the app finished a backup in between');
      assert.match(emails[2].text, /Backup of: 2027-01-02 04:00 UTC\n.*\nLast nightly backup that finished: 2027-01-01 04:00 UTC\n/u);

      await watched(failing, async run => { respond = async () => ({ ok: true }); await run.manualBackup(); }, { to: null });
      await watched(failing, undefined, { to: null });
      assert.equal(emails.length, 3, 'without an address nothing is sent');
      await reopened();
      assert.equal(emails.length, 4, 'an address set while backups fail is told at the next start');
      assert.match(emails[3].text, /Backup of: 2027-01-04 04:00 UTC\n/u);
      const second = { to: 'second@example.test' };
      await reopened(second);
      await reopened(second);
      assert.equal(emails.length, 5, 'a changed address gets its own email, once');

      await watched(failing, undefined, { ...second, by: serverCopy({ ...used.leftOut, day: '2027-01-05' }) });
      assert.equal(emails.length, 6, 'the next deletion starts anew');
      assert.match(emails[5].text, /Backup of: 2027-01-05 04:00 UTC\n.*\nNo nightly backup has finished since the workspace that owned the backups was deleted\.\n/u);

      const dated = path.join(root, 'staging.last-nightly');
      const nextDeletion = () => ({ ...used.leftOut, day: new Date(due + (night + 1) * 86_400_000).toISOString().slice(0, 10) });
      for (const wrong of ['not a date', '2027-13-45T99:99:99.999Z', '2031-01-01T04:00:00.000Z']) {
        const before = emails.length;
        writeFileSync(dated, wrong);
        const undated = { ...second, by: serverCopy(nextDeletion()) };
        await watched(failing, undefined, undated);
        await watched(failing, undefined, undated);
        assert.equal(emails.length, before + 1, `${wrong} sends no email a night`);
        assert.match(emails.at(-1).text, /The date of the last nightly backup that finished could not be read\./u);
      }

      const full = nextDeletion(), sent = emails.length;
      writeFileSync(dated, '2026-12-26T04:00:00.000Z');
      await watched(failing, undefined, { ...second, by: serverCopy(full) });
      mkdirSync(dated + '.next');
      await watched({ ok: true }, undefined, { ...second, by: serverCopy(full) });
      const restartedCopy = { ...second, by: serverCopy(full) };
      await watched(failing, undefined, restartedCopy);
      await watched(failing, undefined, restartedCopy);
      assert.equal(emails.length, sent + 2, 'failures after a good night whose date could not be saved get their own email, also after a restart');
      assert.deepEqual(live.sql(`SELECT count(*)::int AS n FROM noticeos.job_runs WHERE job='backup'`), [{ n: '0' }]);
    });

    await t.test('without another active customer the app says so and stops', async () => {
      live.run(`UPDATE noticeos.workspaces SET status = 'suspended' WHERE workspace_id = '${south.id}'`);
      await assert.rejects(start(naming(north)), /was deleted on 2026-12-24, and this server has no other active customer/u);
    });

    await t.test('a customer that a backup brought back is started again, and may not go missing', async () => {
      add(north);
      const operating = naming(north);
      assert.equal(await withoutDeletedWorkspace(operating, list, origin), operating);
      assert.equal(deletedOn(list, north.id), null);
    });
  } finally {
    db?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
