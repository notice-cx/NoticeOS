import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { verifyComposeCustomerWorkspace } from '../deploy/compose/customer-entry.mjs';
import { createCustomerBackup } from './customer-backup.mjs';
import { deleteWorkspace } from './customer-delete.mjs';
import { DELETED_WORKSPACES, deletedOn, leftOutLine } from './customer-deleted-workspaces.mjs';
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

    await t.test('the app starts with another customer when the workspace was deleted on purpose', async () => {
      const said = [], day = '2026-12-24';
      writeFileSync(settings, JSON.stringify({ workspaces: [{ workspaceId: north.id }] }));
      const remove = before => deleteWorkspace('delete', { live, workspaceId: north.id, files: path.join(root, 'files'), settings, deleted: list, pause: 50, before,
        ask: async () => north.name, say: line => said.push(line), now: () => Date.parse(`${day}T12:00:00Z`) });
      const used = { ...naming(south), siteChecks: [], leftOut: { workspaceId: north.id, day } };
      await assert.rejects(remove(async step => { if (step === 'records') throw new Error('stopped'); }), /stopped/u);
      assert.deepEqual(await start(naming(north)), used, 'after an interrupted deletion');
      await remove();
      assert.match(said[0], /names it in workspaces, and this command does not change that file\. The app leaves the workspace out at its next start and puts South in its place/u);
      assert.deepEqual(await start(naming(north)), used);
      assert.match(leftOutLine(used.leftOut, { backup: true }), new RegExp(`still names workspace ${north.id}, whose deletion began on ${day}\\.`, 'u'));

      const asked = [];
      const backup = createCustomerBackup({ address: db.address, workspaceId: south.id, credentialsKey: key, ntasksOrigin: 'https://tasks.example', connections: false,
        client: '/fixture', staging: root, backupStatus: async () => ({ available: true }), requestBackup: async (_client, { signal, ...request }) => { asked.push(request, await backup.sameTaskRevision()); return { ok: true }; } });
      assert.deepEqual([await backup.check(), await backup.inventory()], [null, null]);
      assert.deepEqual([await backup.run(AbortSignal.timeout(5000)), asked], [{ ok: true }, [{ customer: true }, true]]);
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
