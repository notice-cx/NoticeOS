import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { seedFreshPreview, sharedDemoSQL } from './provision-cloud-demo.mjs';
import { openDevelopmentStart } from './start-development.mjs';
import { startPlan } from './start.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';
import { availableCustomerPort } from './test/customer-ports.mjs';
import { skipWithoutPostgres } from './test/postgres-skip.mjs';

for (const mode of ['fresh', 'shared', 'claimed']) {
  test(`demo catalog setup on a ${mode} installation`, async t => {
    const root = testFixtureRoot('notice-demo-seed-');
    const plan = startPlan({ dir: join(root, 'database'), port: await availableCustomerPort() });
    const owner = randomUUID(), demo = randomUUID();
    const db = await skipWithoutPostgres(t, () => openDevelopmentStart(plan, { profile: 'hosted' }));
    try {
      if (!db) return;
      const { cluster } = db;
      const prepare = () => cluster.run(sharedDemoSQL(owner, demo));
      assert.throws(() => sharedDemoSQL(owner, demo + "'"));
      assert.throws(prepare);
      if (mode === 'fresh') {
        seedFreshPreview(cluster, demo);
      } else {
        cluster.run(`INSERT INTO noticeos.workspaces(workspace_id,slug,display_name,status)
            VALUES (:'owner','forest','Forest','active');
          INSERT INTO noticeos_identity.auth_organization(id,name,slug,created_at)
            VALUES (:'owner','Forest',:'alias',now());
          INSERT INTO noticeos.assets(workspace_id,asset_id,display_name,status,list_position)
            VALUES (:'owner','asset','Existing','live',1);
          INSERT INTO noticeos_identity.auth_user(id,name,email,email_verified)
            VALUES (:'user','Operator','owner@example.test',false);
          INSERT INTO noticeos_identity.auth_member(id,organization_id,user_id,role,created_at)
            VALUES (gen_random_uuid(),:'owner',:'user','owner',now());`,
        { vars: { owner, user: randomUUID(), alias: mode === 'claimed' ? 'demo' : 'forest' } });
        assert.throws(prepare);
        assert.throws(() => seedFreshPreview(cluster, demo));
        cluster.run('UPDATE noticeos_identity.auth_user SET email_verified=true');
        assert.throws(() => cluster.run(sharedDemoSQL(randomUUID(), demo)));
        if (mode === 'claimed') assert.throws(prepare);
        else prepare();
        assert.equal(cluster.text(`SELECT display_name FROM noticeos.assets WHERE workspace_id='${owner}'`).trim(), 'Existing');
      }
      assert.throws(prepare);
      assert.throws(() => seedFreshPreview(cluster, randomUUID()));
      assert.equal(cluster.text(`SELECT count(*) FROM noticeos.assets WHERE workspace_id='${demo}'`).trim(),
        mode === 'claimed' ? '0' : '5');
      assert.equal(cluster.text(`SELECT count(*) FROM noticeos_identity.auth_member WHERE organization_id='${demo}'`).trim(), '0');
      assert.equal(cluster.text('SELECT count(*) FROM noticeos_identity.platform_enrollment').trim(), '0');
    } finally {
      db?.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
