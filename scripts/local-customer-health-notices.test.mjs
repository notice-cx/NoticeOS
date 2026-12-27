import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { verifyComposeCustomerFollowups } from '../deploy/compose/customer-entry.mjs';
import { startPlan } from './start.mjs';
import { startLocalCustomer } from './local-customer.mjs';
import { startAttachedCustomer, startPreparedCustomer } from './local-customer-attach.mjs';
import { openCustomerOperating } from './local-customer-operating.mjs';
import { startLocalCustomerSchedules } from './local-customer-schedules.mjs';
import { openDevelopmentStart } from './start-development.mjs';
import { availableCustomerPort } from './test/customer-ports.mjs';
import { skipWithoutPostgres } from './test/postgres-skip.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';
import { customerBuild } from './test/customer-build.mjs';
import { sealedProviderSql } from './test-fixtures/customer-backup.mjs';

test('approved sites, revenue notices and alerts run once in their own workspace', { timeout: 150000 }, async t => {
  const root = testFixtureRoot('n-customer-health-');
  const build = customerBuild(root);
  const plan = startPlan({ dir: path.join(root, 'source'), port: await availableCustomerPort() });
  const other = startPlan({ dir: path.join(root, 'attached'), port: plan.port });
  const asset = 'fixture-shop', domain = 'shop.example.test', origin = 'https://' + domain;
  const webhookId = '123456789012345678', webhook = 'https://discord.com/api/webhooks/' + webhookId + '/' + randomUUID();
  const alertsId = 'T0FIXTURE/B0FIXTURE', alerts = 'https://hooks.slack.com/services/' + alertsId + '/' + 'x'.repeat(24);
  // West posts to a service with Discord-style webhook addresses at its own domain.
  const westHost = 'https://chat.example.test';
  const westId = '223456789012345678', westWebhook = westHost + '/api/webhooks/' + westId + '/' + randomUUID();
  let app, db;
  try {
    db = await skipWithoutPostgres(t, () => openDevelopmentStart(plan, { profile: 'hosted' }));
    if (!db) return;
    app = await startLocalCustomer(plan, db, { build });
    const [east, west] = app.workspaces, { identitySecret, credentialsKey } = JSON.parse(readFileSync(path.join(db.customer, 'settings.json')));
    await app.close(); app = undefined;
    const start = new Date(Date.now() - 60_000); start.setUTCSeconds(0, 0);
    let clock = start.getTime();
    const schedules = Object.fromEntries(['hygiene','freshness','notifications'].map(job => [job, { enabled: true, cron: '* * * * *' }]));
    for (const { workspaceId } of [east, west]) {
      db.cluster.run(`INSERT INTO noticeos.assets(workspace_id,asset_id,domain,display_name,status,list_position)
          VALUES(:'ws'::uuid,:'asset',:'domain','Example shop','live',1);
        INSERT INTO noticeos.assets(workspace_id,asset_id,display_name,status,list_position,is_os)
          VALUES(:'ws'::uuid,'fixture-system','System','live',2,true);
        UPDATE noticeos.config_documents SET body=(body::jsonb || jsonb_build_object('schedules',:'settings'::jsonb,'discord_mediavine_revenue',true))::json
          WHERE workspace_id=:'ws'::uuid AND document_key='constants';
        UPDATE noticeos.config_documents SET body=jsonb_set(body::jsonb,'{assets}',jsonb_build_object(:'asset','{}'::jsonb))::json
          WHERE workspace_id=:'ws'::uuid AND document_key='integrations';
        INSERT INTO noticeos.notification_events(workspace_id,notification_type,source_kind,source_ref,occurrence,payload,occurred_at,next_attempt_at)
          VALUES(:'ws'::uuid,'daily-mediavine-revenue','asset',:'asset','2026-11-16',
          '{"amount_minor":2345,"month_minor":10000,"month_reported_days":13}',now()-interval '1 hour',now()-interval '1 hour');
        INSERT INTO noticeos.flags(workspace_id,asset_id,fired_at,severity,kind,metric,message,rule_id)
          VALUES(:'ws'::uuid,:'asset',now(),'error','anomaly','orders','No orders today','fixture-orders');
        INSERT INTO noticeos.job_runs(workspace_id,job,started_at,finished_at,outcome,detail,recorded_at)
          VALUES(:'ws'::uuid,'backup',now()-interval '10 minutes',now()-interval '9 minutes','failed',
          'hosted:exhausted · backup-failure:taskHub:tasks_changed',now());`,
      { vars: { ws: workspaceId, asset, domain, settings: JSON.stringify(workspaceId === east.workspaceId ? schedules :
        { ...schedules, freshness: { enabled: false, cron: '* * * * *' } }) } });
      const id = randomUUID();
      // West saved East's alert channel. Its alerts must stay unsent.
      const routing = { destinations: [{ id: 'default', label: 'Alerts', format: 'slack', url: alerts },
        { id, label: 'Revenue', format: 'discord', url: (workspaceId === east.workspaceId ? webhook : westWebhook).replace('discord.com/', 'discord.com:443/') }],
        routes: { default: 'default', revenue: id } };
      db.cluster.run(sealedProviderSql(workspaceId, credentialsKey, 'discord', {
        DISCORD_WEBHOOK_URL: alerts, NOTIFICATION_WEBHOOKS: JSON.stringify(routing),
      }));
      db.cluster.run(sealedProviderSql(workspaceId, credentialsKey, 'stripe', { STRIPE_API_KEY: 'rk_test_fixture' }));
      db.cluster.run(`UPDATE noticeos.integration_connections SET last_used_at=now(),last_error='The key was refused.'
        WHERE workspace_id=:'ws'::uuid AND provider='stripe'`, { vars: { ws: workspaceId } });
    }
    const file = path.join(root, 'config.json');
    const config = { format: 'noticeos-customer-operating/1', database: { app: db.address, identity: db.identityDatabase, grant: db.grantConnectionString },
      identitySecret, credentialsKey, workspaces: [east, west].map(({ workspaceId, serviceId }) => ({ workspaceId, serviceId })),
      mailRecipients: [east.email, west.email], siteChecks: [{ workspaceId: east.workspaceId, asset, origins: [origin] }],
      revenueNotices: [{ workspaceId: east.workspaceId, webhookId }, { workspaceId: east.workspaceId, webhookId: alertsId },
        { workspaceId: west.workspaceId, webhookId: westId, origin: westHost }] };
    const foreign = 'https://west.example.test';
    config.siteChecks.push({ workspaceId: west.workspaceId, asset, origins: [foreign] });
    const preflight = () => verifyComposeCustomerFollowups({ ...config, address: db.address, workspaces: [east] });
    await preflight();
    const westPreflight = () => verifyComposeCustomerFollowups({ ...config, address: db.address, workspaces: [west] });
    await westPreflight();
    for (const elsewhere of [{ origin: 'https://other.example.test' }, {}]) {
      const approved = config.revenueNotices[2];
      config.revenueNotices[2] = { workspaceId: west.workspaceId, webhookId: westId, ...elsewhere };
      await assert.rejects(westPreflight(), /webhook/u, JSON.stringify(elsewhere));
      config.revenueNotices[2] = approved;
    }
    const probes = [], destinations = [], messages = [], channel = [];
    let refuseAlerts = true;
    const launch = async () => {
      writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
      app = await startAttachedCustomer(other, file, { build, startSchedules: options => startLocalCustomerSchedules({ ...options, now: () => clock }),
        collectorTransport: async (url, options) => {
          destinations.push(url);
          if (url === alerts) {
            const { text } = JSON.parse(Buffer.from(options.body).toString());
            if (refuseAlerts && text.includes('No orders today')) return new Response(null, { status: 503 });
            channel.push(text);
            return new Response('ok');
          }
          if (url === westWebhook) return new Response(null, { status: 204 });
          if (url === webhook) {
            messages.push(JSON.parse(Buffer.from(options.body).toString()));
            return new Response(null, { status: 204 });
          }
          assert.equal(new URL(url).origin, origin);
          assert.equal(new Headers(options.headers).get('authorization'), null);
          probes.push(new URL(url).pathname);
          if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nAllow: /\nSitemap: ' + origin + '/sitemap.xml');
          if (url.endsWith('/sitemap.xml')) return Response.redirect(origin + '/catalog.xml', 302);
          if (url.endsWith('/products')) return Response.redirect(foreign + '/private-path', 302);
          if (url.endsWith('/catalog.xml')) return new Response('<urlset><url><loc>' + origin + '/products</loc></url></urlset>');
          return new Response('<html><head><title>Example shop</title><link rel="icon" href="/favicon.ico"></head><body><h1>Products</h1></body></html>');
        } });
      await app.whenIdle();
    };
    const states = () => db.cluster.sql('SELECT workspace_id,notification_type,state,attempts FROM noticeos.notification_events ORDER BY workspace_id,notification_type');
    const startedAt = Date.now();
    await launch();
    const oldest = db.cluster.sql("SELECT extract(epoch FROM min(observed_at))*1000 AS observed FROM noticeos.hygiene_checks")[0].observed;
    assert.ok(Number(oldest) >= startedAt, 'a delayed occurrence records when the site was checked');
    assert.ok(probes.includes('/robots.txt') && probes.includes('/sitemap.xml'));
    assert.ok(probes.includes('/catalog.xml') && probes.includes('/products'));
    assert.ok(destinations.every(url => new URL(url).origin !== foreign));
    assert.equal(messages.length, 1);
    const sent = workspaceId => states().filter(row => row.workspace_id === workspaceId && row.state === 'sent').map(row => row.notification_type);
    assert.deepEqual(sent(east.workspaceId), ['daily-mediavine-revenue', 'source-failing']);
    assert.deepEqual(sent(west.workspaceId), ['daily-mediavine-revenue']);
    const unsent = workspaceId => states().filter(row => row.workspace_id === workspaceId && row.state === 'pending').map(row => [row.notification_type, row.attempts]);
    assert.deepEqual(unsent(west.workspaceId), [['open-error', '0'], ['source-failing', '0']], 'West has no approved channel for its alerts');
    assert.equal(channel.length, 1);
    assert.match(channel[0], /stripe stopped working — The key was refused\./u);
    const deliveries = Object.fromEntries(db.cluster.sql(`SELECT workspace_id,state,steps->'collect'->'output'->'fields' AS fields
      FROM noticeos.hosted_job_occurrences WHERE lane='notifications'`).map(row => [row.workspace_id, row]));
    for (const [workspace, reason] of [[east, 'Notification delivery failed'], [west, 'This server may not send to the selected webhook']]) {
      assert.equal(deliveries[workspace.workspaceId].state, 'exhausted');
      assert.ok(JSON.stringify(deliveries[workspace.workspaceId].fields).includes(reason), reason);
    }
    for (const table of ['hygiene_checks','asset_icons','connection_daily_counts','connection_status_daily_counts']) {
      const rows = db.cluster.sql('SELECT DISTINCT workspace_id FROM noticeos.' + table);
      assert.deepEqual(rows.map(row => row.workspace_id), [east.workspaceId], table);
    }
    const first = [...probes];
    await app.close(); app = undefined; await launch();
    assert.deepEqual(probes, first); assert.equal(messages.length, 1); assert.equal(channel.length, 1);
    await app.close(); app = undefined;
    // The refused alert is due again. Neither workspace owns server backups, despite the old failed run.
    refuseAlerts = false;
    db.cluster.run(`UPDATE noticeos.notification_events SET next_attempt_at=now() WHERE state='pending'`);
    clock += 60000; await launch();
    assert.equal(channel.length, 2);
    assert.ok(channel.some(text => text.includes('No orders today')));
    assert.deepEqual(db.cluster.sql("SELECT flag_number FROM noticeos.current_flags WHERE rule_id='backup-failed'"), []);
    assert.ok(sent(west.workspaceId).every(type => type === 'daily-mediavine-revenue'));
    await app.close(); app = undefined;
    first.splice(0, first.length, ...probes);
    // An approved asset with a newly assigned domain and a different configured webhook cannot receive the earlier workspace's credentials or reports.
    db.cluster.run(`UPDATE noticeos.assets SET domain='moved.example.test' WHERE workspace_id=:'ws'::uuid AND asset_id=:'asset';
      INSERT INTO noticeos.notification_events(workspace_id,notification_type,source_kind,source_ref,occurrence,payload,occurred_at,next_attempt_at)
      SELECT workspace_id,notification_type,source_kind,source_ref,'2026-11-17',payload,now(),now() FROM noticeos.notification_events
        WHERE state='sent' AND workspace_id=:'ws'::uuid AND notification_type='daily-mediavine-revenue';`,
      { vars: { ws: east.workspaceId, asset } });
    config.revenueNotices[0].webhookId = '987654321012345678';
    await assert.rejects(preflight(), /webhook/u);
    clock += 60000; await launch();
    assert.deepEqual(probes, first); assert.equal(messages.length, 1);
    assert.equal(sent(east.workspaceId).filter(type => type === 'daily-mediavine-revenue').length, 1);
    assert.equal(channel.length, 2, 'each alert is sent once');
    await app.close(); app = undefined;
    config.revenueNotices[0].webhookId = webhookId;
    db.cluster.run(`UPDATE noticeos.config_documents SET body=jsonb_set(body::jsonb,'{discord_mediavine_revenue}','false')::json
      WHERE workspace_id=:'ws'::uuid AND document_key='constants'`, { vars: { ws: east.workspaceId } });
    clock += 60000; await launch();
    assert.equal(messages.length, 1);
    await app.close(); app = undefined;
    db.cluster.run(`UPDATE noticeos.config_documents SET body=jsonb_set(body::jsonb,'{discord_mediavine_revenue}','true')::json
        WHERE workspace_id=:'ws'::uuid AND document_key='constants';
      UPDATE noticeos.assets SET status='retired' WHERE workspace_id=:'ws'::uuid AND NOT is_os;
      INSERT INTO noticeos.notification_events(workspace_id,notification_type,source_kind,source_ref,occurrence,payload,occurred_at,next_attempt_at)
      SELECT workspace_id,notification_type,source_kind,refs.ref,'2026-11-18',payload,now(),now() FROM noticeos.notification_events
        CROSS JOIN (VALUES (:'asset'), ('fixture-system')) AS refs(ref)
        WHERE state='sent' AND workspace_id=:'ws'::uuid AND notification_type='daily-mediavine-revenue';`,
      { vars: { ws: east.workspaceId, asset } });
    clock += 60000; await launch();
    // The archived site's notice is cancelled; the workspace still sends the System's notice.
    assert.equal(messages.length, 2, 'the workspace notification is delivered after its last site is archived');
    assert.deepEqual(db.cluster.sql(`SELECT source_ref,state FROM noticeos.notification_events
      WHERE workspace_id='${east.workspaceId}'::uuid AND occurrence='2026-11-18' ORDER BY source_ref`),
      [{ source_ref: asset, state: 'cancelled' }, { source_ref: 'fixture-system', state: 'sent' }]);
    assert.deepEqual(probes, first);
    await app.close(); app = undefined;
    db.cluster.run(`DELETE FROM noticeos.connection_secrets WHERE workspace_id=:'ws'::uuid AND connection_id IN
      (SELECT connection_id FROM noticeos.integration_connections WHERE workspace_id=:'ws'::uuid AND provider='discord');
      UPDATE noticeos.config_documents SET body=jsonb_set(body::jsonb,'{discord_mediavine_revenue}','true')::json
      WHERE workspace_id=:'ws'::uuid AND document_key='constants'`, { vars: { ws: east.workspaceId } });
    await assert.rejects(preflight(), /webhook/u);
    clock += 60000; await launch();
    assert.equal(messages.length, 2);
    await app.close(); app = undefined;

    // A server for one workspace, whose backup worker is not set up at this start.
    const only = ({ workspaceId }) => workspaceId === east.workspaceId, operatorEmail = 'operator@example.test';
    for (const key of ['workspaces', 'siteChecks', 'revenueNotices']) config[key] = config[key].filter(only);
    writeFileSync(file, JSON.stringify({ ...config, operatorEmail }), { mode: 0o600 });
    // The hourly check runs while the workspace has a site.
    db.cluster.run("UPDATE noticeos.assets SET status='live' WHERE workspace_id=:'ws'::uuid AND asset_id=:'asset'", { vars: { ws: east.workspaceId, asset } });
    const artifactRoot = path.join(root, 'artifact');
    await build(root, artifactRoot);
    const openAlerts = () => db.cluster.sql("SELECT count(*)::int AS n FROM noticeos.current_flags WHERE rule_id='backup-failed' AND workspace_id='" + east.workspaceId + "'::uuid AND resolved_at IS NULL")[0].n;
    for (const [leftOut, open] of [[undefined, '1'], [{ workspaceId: randomUUID(), day: '2026-12-24' }, '0']]) {
      let operator;
      const target = await openCustomerOperating(other, file);
      clock += 60000;
      app = await startPreparedCustomer(other, { ...target, operating: { ...target.operating, leftOut } }, { collectorTransport: async () => new Response(null, { status: 503 }),
        deployment: { artifactRoot, bridgePeer: '127.0.0.1', listenPort: other.port },
        startSchedules: options => { ({ operator } = options); return startLocalCustomerSchedules({ ...options, now: () => clock }); } });
      await app.whenIdle();
      assert.equal(openAlerts(), open, leftOut ? 'a workspace that stands in for a deleted one owns no backups' : 'the owner keeps its alert');
      const before = readdirSync(app.outbox);
      await operator.send({ subject: 'Backup failed', text: 'Fixture' });
      const [sent] = readdirSync(app.outbox).filter(name => !before.includes(name));
      assert.equal(JSON.parse(readFileSync(path.join(app.outbox, sent), 'utf8')).to, operatorEmail, 'the list of recipients for sign-in mail does not apply');
      await app.close(); app = undefined;
    }
  } finally {
    try { await app?.close(); } finally { db?.close(); }
    if (!existsSync(path.join(plan.home, '.local', 'customer-postgres', 'data', 'postmaster.pid'))) rmSync(root, { recursive: true, force: true });
  }
});
