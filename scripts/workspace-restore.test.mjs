import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createCustomerSchedules } from './customer-schedule-tick.mjs';
import { findPostgres, LOOPBACK_HBA } from './postgres-dev.mjs';
import { applyMigrations } from './postgres-migrate.mjs';
import { openOnLoopbackPort } from './postgres-test-cluster.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';
import { sealedProviderSql } from './test-fixtures/customer-backup.mjs';
import { skipWithoutPostgres } from './test/postgres-skip.mjs';
import { Miniflare } from './worker-entry-test-fixture.mjs';
import { ARCHIVE_STORE, describeDatabase, isBucket, RESTORE_TABLES, restoreSession } from './workspace-database.mjs';
import { describeRestore, restoreFiles, restoreWorkspace } from './workspace-restore.mjs';

const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;
const sha = text => createHash('sha256').update(text).digest('hex');

test('one workspace goes back to its backup while another keeps working', { timeout: 240_000 }, async t => {
  const root = testFixtureRoot('n-workspace-restore-');
  const tools = findPostgres();
  const clusters = [];
  let bucketHost;
  try {
    const open = folder => skipWithoutPostgres(t, () => openOnLoopbackPort(path.join(root, folder), tools));
    const cluster = await open('live');
    if (!cluster) return;
    clusters.push(cluster);
    applyMigrations(cluster);
    const live = restoreSession(tools, { host: cluster.socketDir, port: cluster.loopbackPort, database: 'noticeos_dev' });
    const separate = await open('copy');
    clusters.push(separate);
    const server = restoreSession(tools, { host: separate.socketDir, port: separate.loopbackPort, database: 'postgres' });
    const database = describeDatabase(live);
    assert.deepEqual(Object.keys(database.tables).sort(), Object.keys(RESTORE_TABLES).sort(),
      'every table of schema noticeos has a rule, and every rule a table');

    const state = path.join(root, 'state'), credentialsKey = randomBytes(32).toString('base64');
    bucketHost = new Miniflare({ modules: true, script: 'export default {}', r2Buckets: { ARCHIVE: 'fixture-archive' }, resourcePersistencePath: state });
    const bucket = await bucketHost.getR2Bucket('ARCHIVE');

    // Two customers with the same kinds of records. The paid collection is due every day, half an hour ago.
    const due = Math.floor((Date.now() - 30 * MINUTE) / MINUTE) * MINUTE, at = new Date(due);
    const paidDue = new Date(due).toISOString(), paidBefore = new Date(due - 3 * DAY).toISOString();
    const schedules = { dataforseo: { enabled: true, cron: `${at.getUTCMinutes()} ${at.getUTCHours()} * * *` } };
    const customer = slug => ({ workspaceId: randomUUID(), serviceId: randomUUID(), owner: randomUUID(), helper: randomUUID(), connection: randomUUID(), project: randomUUID(), slug });
    const [north, south] = [customer('north'), customer('south')];
    const put = async (who, text, site = 'shop') => {
      const key = `workspaces/${who.workspaceId}/raw/ga4/${sha(text).slice(0, 12)}.json`;
      await bucket.put(key, text, { customMetadata: { site } });
      live.run(`INSERT INTO noticeos.archive_objects (workspace_id,object_key,content_sha256,object_bytes,first_stored_at) VALUES ('${who.workspaceId}','${key}','${sha(text)}',${text.length},now());`);
      return key;
    };
    const archived = (who, key, { site = 'shop', integration = 'ga4', cost = 'NULL' } = {}) => live.run(`INSERT INTO noticeos.archive_runs
      (workspace_id,run_id,asset_id,integration,report,credential_ref,property_ref,report_date,requested_at,finished_at,status,data_state,schema_version,provider_rows,request_count,provider_truncated,object_seq,cost_usd,cost_state,dataforseo_cost_accounted_usd)
      SELECT '${who.workspaceId}','${randomUUID()}','${site}','${integration}','fixture','fixture','fixture',current_date,now(),now(),'success','provider-final',1,1,1,false,object_seq,${cost},${cost === 'NULL' ? "'unknown'" : "'reported'"},0
        FROM noticeos.archive_objects WHERE workspace_id='${who.workspaceId}' AND object_key='${key}';`);
    const paidRun = (who, occurrence, runState, { finished = true } = {}) => live.run(`INSERT INTO noticeos.hosted_job_occurrences
      (workspace_id,lane,occurrence,service_id,definition_hash,input_hash,state,attempt,lease_id,lease_expires_at,effect_step,steps,created_at,updated_at)
      VALUES ('${who.workspaceId}','dataforseo','${occurrence}','${who.serviceId}','${sha('v2')}','${sha('input')}','${runState}',1,gen_random_uuid(),now() - interval '1 second',NULL,
        '{"search":{"output":{"metrics":[{"key":"unfinished","value":0}]}}}',now(),now());
      INSERT INTO noticeos.hosted_job_attempts (workspace_id,lane,occurrence,attempt,lease_id,state,started_at,finished_at)
        VALUES ('${who.workspaceId}','dataforseo','${occurrence}',1,gen_random_uuid(),'${runState}',now(),${finished ? 'now()' : 'NULL'});`);
    const settings = (who, key, body) => live.run(`INSERT INTO noticeos.config_documents (workspace_id,document_key,body,version,updated_at,updated_by)
      VALUES ('${who.workspaceId}','${key}','${JSON.stringify(body)}',1,now(),'fixture')
      ON CONFLICT (workspace_id,document_key) DO UPDATE SET body=excluded.body, version=noticeos.config_documents.version+1, updated_at=now();`);
    const message = (who, source, sent = false) => live.run(`INSERT INTO noticeos.notification_events
      (workspace_id,event_id,channel,notification_type,source_kind,source_ref,occurrence,payload,occurred_at,created_at,state,attempts,next_attempt_at,finished_at)
      VALUES ('${who.workspaceId}',gen_random_uuid(),'discord','fixture','asset','${source}','once','{}',now(),now(),'${sent ? 'sent' : 'pending'}',0,now(),${sent ? 'now()' : 'NULL'});`);
    for (const who of [north, south]) {
      live.run(`INSERT INTO noticeos.workspaces (workspace_id,slug,display_name,status) VALUES ('${who.workspaceId}','${who.slug}','${who.slug}','active');
        INSERT INTO noticeos_identity.auth_organization (id,name,slug,created_at) VALUES ('${who.workspaceId}','${who.slug}','${who.slug}',now());
        INSERT INTO noticeos_identity.auth_user (id,name,email,email_verified,created_at,updated_at) VALUES
          ('${who.owner}','Owner','owner@${who.slug}.example',true,now(),now()),('${who.helper}','Helper','helper@${who.slug}.example',true,now(),now());
        INSERT INTO noticeos_identity.auth_member (organization_id,user_id,role,created_at) VALUES ('${who.workspaceId}','${who.owner}','owner',now()),('${who.workspaceId}','${who.helper}','member',now());
        INSERT INTO noticeos_platform.workspace_service_grants (service_id,workspace_id,actions,created_at,expires_at) VALUES ('${who.serviceId}','${who.workspaceId}',ARRAY['workflows.run'],now() - interval '5 days',now() + interval '1 day');
        INSERT INTO noticeos_platform.task_project_directory (workspace_id,project_id,executor_ref,credential_ref,database_key)
          VALUES ('${who.workspaceId}','${who.project}',gen_random_uuid(),gen_random_uuid(),'n_${randomBytes(16).toString('hex')}');
        INSERT INTO noticeos.assets (workspace_id,asset_id,display_name,domain,status,is_os,sense_only,created_at,updated_at)
          VALUES ('${who.workspaceId}','system','System',NULL,'live',true,false,now(),now()),('${who.workspaceId}','shop','Shop','shop.${who.slug}.example','live',false,false,now(),now());
        INSERT INTO noticeos.annotations (workspace_id,asset_id,at,kind,note,created_at) VALUES ('${who.workspaceId}','shop',now(),'deploy','Before the backup',now());
        INSERT INTO noticeos.ledger_entries (workspace_id,kind,asset_id,period_month,family,amount_minor,currency,source,booking_state,recorded_at)
          VALUES ('${who.workspaceId}','revenue','shop',date_trunc('month',now())::date,'ads',1200,'USD','fixture','estimated',now());
        INSERT INTO noticeos.watch_windows (workspace_id,window_id,asset_id,ref_kind,ref,metric_integration,metric,registered_at,baseline_start,baseline_end,check_offsets,status,outcome,closed_at,created_at)
          SELECT '${who.workspaceId}','window','shop','manual','fixture',integration,metric,now(),current_date-9,current_date-2,ARRAY[7],'closed','ship_confirmed',now(),now() FROM noticeos_ref.metric_kinds LIMIT 1;
        ${sealedProviderSql(who.workspaceId, credentialsKey, 'dataforseo', { login: who.slug, password: 'fixture' }, who.connection)}
        ${sealedProviderSql(who.workspaceId, credentialsKey, 'google', { refresh_token: who.slug })}`);
      settings(who, 'constants', { flag_defaults: { quiet: 1 }, schedules, monthly_caps: { data_usd: 5 } });
      settings(who, 'integrations', { catalog: [], assets: { shop: {} } });
      archived(who, who.first = await put(who, `${who.slug} report from before the backup`));
      paidRun(who, `${paidBefore}/workspace`, 'succeeded');
      message(who, 'waiting at the backup');
    }

    // The nightly set: the whole database and every report file.
    const set = path.join(root, 'set');
    const takenAt = new Date(due - 30 * MINUTE).toISOString();
    const files = path.join(set, 'report-files'), list = path.join(set, 'report-files.sha256'), archive = path.join(set, 'report-files.tar.gz');
    const record = (startedAt, reportFiles) => writeFileSync(path.join(set, 'backup.json'), JSON.stringify({ format: 'noticeos-backup-v1', startedAt, complete: true, reportFiles }));
    const backUp = startedAt => {
      mkdirSync(set, { recursive: true });
      execFileSync(path.join(path.dirname(tools.psql), 'pg_dump'), [...live.arguments, '--no-password', '--format=custom', `--file=${path.join(set, 'noticeos-database.dump')}`]);
      rmSync(files, { recursive: true, force: true });
      execFileSync('cp', ['-R', path.join(state, 'r2'), files]);
      writeFileSync(list, readdirSync(files, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
        .map(entry => path.join(entry.parentPath, entry.name)).map(file => `${sha(readFileSync(file))}  ${path.relative(set, file)}\n`).join(''));
      record(startedAt, { folder: 'report-files', list: { file: 'report-files.sha256', sha256: sha(readFileSync(list)) } });
    };
    // An offsite copy, and a set of an older version, has one archive in place of the folder.
    const packed = startedAt => {
      execFileSync('tar', ['-czf', archive, '-C', set, 'report-files'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
      rmSync(files, { recursive: true });
      record(startedAt, { archive: 'report-files.tar.gz', sha256: sha(readFileSync(archive)) });
    };
    const damagedKey = `workspaces/${north.workspaceId}/raw/damaged`, newerKey = `workspaces/${north.workspaceId}/raw/newer`, laterKey = `workspaces/${north.workspaceId}/raw/later`;
    const storedFiles = () => readdirSync(path.join(state, 'r2'), { recursive: true }).filter(file => file.includes('/blobs/')).map(file => path.join(state, 'r2', file));
    const holding = text => storedFiles().filter(file => readFileSync(file, 'utf8') === text);
    /** Changes the stored bytes behind the store's back, and not their size. */
    const damage = (text, bytes) => {
      assert.deepEqual([holding(text).length, bytes.length], [1, text.length]);
      writeFileSync(holding(text)[0], bytes);
    };
    const textOf = async key => (await bucket.get(key))?.text();
    await bucket.put(damagedKey, 'original bytes');
    await bucket.put(newerKey, 'old');
    await bucket.put(laterKey, 'at the backup');
    backUp(takenAt);
    await bucket.put(newerKey, 'new');
    await bucket.put(laterKey, 'saved after the backup');
    damage('original bytes', 'tampered bytes');
    damage('saved after the backup', 'wreck after the backup');

    // Since then both customers worked on. North's data was damaged, and North made decisions that must hold.
    live.run(`UPDATE noticeos.annotations SET note='Damaged' WHERE workspace_id='${north.workspaceId}';
      UPDATE noticeos.assets SET domain=NULL, display_name='Damaged' WHERE workspace_id='${north.workspaceId}' AND asset_id='shop';
      INSERT INTO noticeos.assets (workspace_id,asset_id,display_name,domain,status,is_os,sense_only,created_at,updated_at) VALUES
        ('${north.workspaceId}','added','Added','shop.north.example','live',false,false,now(),now()),('${north.workspaceId}','typo','Typo',NULL,'live',false,false,now(),now());
      DELETE FROM noticeos_identity.auth_member WHERE user_id='${north.helper}';
      DELETE FROM noticeos.integration_connections WHERE workspace_id='${north.workspaceId}' AND provider='google';
      UPDATE noticeos.watch_windows SET readback_bead='task-1', readback_posted_at=now() WHERE workspace_id='${north.workspaceId}';
      UPDATE noticeos.notification_events SET state='sent', finished_at=now() WHERE workspace_id='${north.workspaceId}';
      INSERT INTO noticeos.dataforseo_request_charges (workspace_id,asset_id,attempt_id,request_key,reserved_at,reserve_usd,provider_completed)
        VALUES ('${north.workspaceId}','added',gen_random_uuid(),'${sha('paid request')}',now(),0.1,false);
      INSERT INTO noticeos.annotations (workspace_id,asset_id,at,kind,note,created_at) VALUES ('${south.workspaceId}','shop',now(),'deploy','After the backup',now());`);
    settings(north, 'constants', { flag_defaults: {}, schedules: { ...schedules, freshness: { enabled: false, cron: '0 * * * *' } }, monthly_caps: { data_usd: 1 } });
    settings(north, 'integrations', { catalog: [], assets: {} });
    settings(south, 'integrations', { catalog: [], assets: { shop: { note: 'changed after the backup' } } });
    archived(north, north.second = await put(north, 'north report bought after the backup', 'added'), { site: 'added', integration: 'dataforseo', cost: '0.02' });
    archived(south, south.second = await put(south, 'south report from after the backup'));
    await bucket.delete(north.first);
    message(south, 'sent after the backup');

    const say = [];
    const work = path.join(root, 'work');
    const step = (action, options = {}) => restoreWorkspace(action, { live, server, psql: tools.psql, workspaceId: north.workspaceId, set, files: path.join(state, 'r2'), work,
      credentialsKey, pause: 100, say: line => say.push(line), ...options });
    const everything = (session, condition) => Object.fromEntries(Object.keys(database.tables).map(table => [table,
      session.text(`SELECT count(*) || ' ' || coalesce(md5(string_agg(md5(t::text), '' ORDER BY t::text)), '') FROM noticeos."${table}" t WHERE ${condition}`).trim()]));
    const account = () => ['auth_user', 'auth_member', 'auth_organization', 'auth_session'].map(table => `noticeos_identity.${table}`)
      .concat('noticeos_platform.workspace_service_grants', 'noticeos_platform.task_project_directory')
      .map(table => live.text(`SELECT coalesce(string_agg(t::text, '' ORDER BY t::text), '') FROM ${table} t`));
    const rowsOf = (who, sql) => live.sql(sql.replaceAll('$ws', `'${who.workspaceId}'`));
    const reset = () => server.run('DROP DATABASE IF EXISTS noticeos WITH (FORCE)');

    const atFirst = everything(live, `workspace_id='${north.workspaceId}'`), accounts = account();
    // The dump names the roles the separate Postgres already has after its first load.
    const again = { ...server, file: () => {} };
    const checked = await step('check');
    assert.deepEqual([checked.files.returned, checked.files.leftOut, checked.files.spare], [3, [], []]);
    assert.equal(await (await bucket.get(damagedKey)).text(), 'tampered bytes');
    assert.deepEqual(everything(live, `workspace_id='${north.workspaceId}'`), atFirst, 'a check changes nothing');
    assert.equal(await bucket.get(north.first), null);
    assert.equal(existsSync(work), false);
    assert.deepEqual(checked.connectionsLeftOut, ['google']);
    assert.match(describeRestore(checked), /^Nothing was changed\.[\s\S]*Connected in the backup and not now: google\./u);
    reset();

    // The run bought since the backup lost its record too, so only its due time can tell of it.
    const southAtFirst = everything(live, `workspace_id='${south.workspaceId}'`);
    // South writes without a pause while North goes back.
    const writer = spawn(tools.psql, ['-X', '-q', '-v', 'ON_ERROR_STOP=1', ...live.arguments, '-f', '-'], { stdio: ['pipe', 'ignore', 'pipe'] });
    const written = new Promise((resolve, reject) => writer.once('exit', code => code === 0 ? resolve() : reject(new Error('The other workspace could not write.'))));
    writer.stdin.end(Array.from({ length: 150 }, (_, index) => `INSERT INTO noticeos.annotations (workspace_id,asset_id,at,kind,note,created_at)
      VALUES ('${south.workspaceId}','shop',now(),'external','During ${index}',now()); SELECT pg_sleep(0.02);`).join('\n'));
    const applied = await step('apply', { server: again });
    await written;
    reset();

    assert.deepEqual(say.slice(-1), ['Closed this workspace. Every other workspace keeps running.']);
    // North has the backup's records, settings and report file.
    assert.deepEqual(rowsOf(north, 'SELECT note FROM noticeos.annotations WHERE workspace_id=$ws'), [{ note: 'Before the backup' }]);
    assert.deepEqual(rowsOf(north, 'SELECT asset_id, display_name, domain, status FROM noticeos.assets WHERE workspace_id=$ws ORDER BY list_position'), [
      { asset_id: 'system', display_name: 'System', domain: null, status: 'live' },
      { asset_id: 'shop', display_name: 'Shop', domain: 'shop.north.example', status: 'live' },
      { asset_id: 'added', display_name: 'Added', domain: null, status: 'retired' }]);
    assert.deepEqual(applied.archivedSites, ['added']);
    const constants = JSON.parse(rowsOf(north, "SELECT body::text AS body FROM noticeos.config_documents WHERE workspace_id=$ws AND document_key='constants'")[0].body);
    assert.deepEqual(constants, { flag_defaults: { quiet: 1 }, schedules: { ...schedules, freshness: { enabled: false, cron: '0 * * * *' } }, monthly_caps: { data_usd: 1 } });
    assert.deepEqual(rowsOf(north, 'SELECT document_key, version_before, version_after, actor FROM noticeos.config_changes WHERE workspace_id=$ws ORDER BY document_key'), [
      { document_key: 'constants', version_before: '2', version_after: '3', actor: 'operator' },
      { document_key: 'integrations', version_before: '2', version_after: '3', actor: 'operator' }]);
    assert.equal(await (await bucket.get(damagedKey)).text(), 'original bytes');
    assert.equal(await (await bucket.get(newerKey)).text(), 'new');
    assert.deepEqual([await textOf(laterKey), holding('wreck after the backup')], ['at the backup', []], 'no bytes without a name stay in the store');
    const returned = await bucket.get(north.first);
    assert.equal(await returned.text(), 'north report from before the backup');
    assert.deepEqual(returned.customMetadata, { site: 'shop' });
    assert.equal(await (await bucket.get(north.second)).text(), 'north report bought after the backup');
    assert.deepEqual(rowsOf(north, 'SELECT count(*) AS n FROM noticeos.archive_runs WHERE workspace_id=$ws'), [{ n: '2' }]);
    // What was decided since the backup holds.
    assert.deepEqual(account(), accounts);
    assert.deepEqual(rowsOf(north, 'SELECT provider FROM noticeos.integration_connections WHERE workspace_id=$ws'), [{ provider: 'dataforseo' }]);
    assert.deepEqual(rowsOf(north, 'SELECT status FROM noticeos.workspaces WHERE workspace_id=$ws'), [{ status: 'suspended' }]);
    assert.deepEqual(rowsOf(north, 'SELECT readback_bead FROM noticeos.watch_windows WHERE workspace_id=$ws'), [{ readback_bead: 'task-1' }]);
    assert.deepEqual(rowsOf(north, 'SELECT state FROM noticeos.notification_events WHERE workspace_id=$ws'), [{ state: 'sent' }]);
    assert.deepEqual(rowsOf(north, 'SELECT provider_completed FROM noticeos.dataforseo_request_charges WHERE workspace_id=$ws'), [{ provider_completed: 'f' }]);
    assert.deepEqual(applied.paidNotRepeated, [`dataforseo ${paidDue}/workspace`]);
    // South lost nothing it wrote before or during the restore.
    assert.deepEqual(rowsOf(south, "SELECT count(*) AS n FROM noticeos.annotations WHERE workspace_id=$ws AND note LIKE 'During %'"), [{ n: '150' }]);
    const { annotations: _annotations, workspace_counters: _counters, ...southRest } = everything(live, `workspace_id='${south.workspaceId}'`);
    const { annotations: _before, workspace_counters: _countersBefore, ...southExpected } = southAtFirst;
    assert.deepEqual(southRest, southExpected);
    assert.equal(await (await bucket.get(south.second)).text(), 'south report from after the backup');
    // What North had is kept privately for an undo.
    assert.equal(statSync(path.join(work, 'before')).mode & 0o777, 0o700);
    assert.ok(readdirSync(path.join(work, 'before')).every(file => !file.includes('secret') && !file.includes('connection_secrets')));

    await t.test('a paid collection that was due with no record is not bought again, and the next one is', async () => {
      const appUrl = cluster.applicationLogin().url('noticeos_dev'), grantUrl = new URL(appUrl);
      grantUrl.username = 'noticeos_service_grant'; grantUrl.password = randomBytes(32).toString('hex');
      cluster.onDatabase('postgres').run(`ALTER ROLE noticeos_service_grant LOGIN PASSWORD '${grantUrl.password}'`);
      appendFileSync(path.join(cluster.root, LOOPBACK_HBA), 'host all noticeos_service_grant 127.0.0.1/32 scram-sha-256\n');
      execFileSync(tools.pgCtl, ['reload', '-D', path.join(cluster.root, 'data')], { stdio: 'pipe' });
      await step('open');
      assert.deepEqual(rowsOf(north, 'SELECT status FROM noticeos.workspaces WHERE workspace_id=$ws'), [{ status: 'active' }]);
      const bought = [], restarted = async now => {
        const schedule = createCustomerSchedules({ connectionString: appUrl, grantConnectionString: grantUrl.href, now: () => now, resumeSince: Date.parse(takenAt), log() {},
          worker: { fetch: async () => Response.json({ outcome: 'ran' }) },
          paidWorker: { async fetch(request) { const { workspaceId, occurrence } = await request.json(); bought.push([workspaceId, occurrence]); return Response.json({ outcome: 'ran', unfinished: 0 }); } },
          collection: { googleDaily: false, extendedArchives: false, collectorProviders: [], sitePulls: [], siteChecks: [], calendars: [], models: [], revenueNotices: [], taskFollowups: [],
            paidDataForSeo: [north, south].map(who => ({ workspaceId: who.workspaceId, connectionId: who.connection, secretVersion: 1, assets: [{ asset: 'shop' }], weekly: true, recovery: false })) } });
        // Each tick starts at most one job of a workspace.
        for (let turn = 0; turn < 4; turn++) { await schedule.tick(); await schedule.whenIdle(); }
        await schedule.close();
      };
      await restarted(due + 10 * MINUTE);
      assert.deepEqual(bought, [[south.workspaceId, `${paidDue}/workspace`]], 'only the workspace that was not restored catches up');
      await restarted(due + DAY);
      assert.deepEqual(bought.slice(1).sort(), [north, south].map(who => [who.workspaceId, `${new Date(due + DAY).toISOString()}/workspace`]).sort());
    });

    await t.test('undo returns what the workspace had, and a closed workspace stays closed', async () => {
      live.run(`UPDATE noticeos.workspaces SET status='suspended' WHERE workspace_id='${north.workspaceId}'`);
      await assert.rejects(step('apply', { server: again }), /restored already/u);
      await assert.rejects(step('undo'), /opened again at .+ Add --delete-since-open/u);
      const undone = await step('undo', { deleteSinceOpen: true });
      // A file that no record names is as it was, also when it was damaged.
      assert.deepEqual([undone.filesAsBefore, await textOf(damagedKey), await textOf(laterKey), holding('at the backup')], [2, 'tampered bytes', 'wreck after the backup', []]);
      assert.match(describeRestore(undone), /Damaged report files that the restore had replaced, now as they were before it: 2\./u);
      assert.equal(existsSync(path.join(work, 'replaced')), false);
      assert.deepEqual(rowsOf(north, 'SELECT note FROM noticeos.annotations WHERE workspace_id=$ws'), [{ note: 'Damaged' }]);
      assert.deepEqual(rowsOf(north, 'SELECT asset_id, display_name, domain, status FROM noticeos.assets WHERE workspace_id=$ws ORDER BY asset_id'), [
        { asset_id: 'added', display_name: 'Added', domain: 'shop.north.example', status: 'live' },
        { asset_id: 'shop', display_name: 'Damaged', domain: null, status: 'live' },
        { asset_id: 'system', display_name: 'System', domain: null, status: 'live' },
        { asset_id: 'typo', display_name: 'Typo', domain: null, status: 'live' }]);
      assert.deepEqual(undone.paidNotRepeated, []);
      await assert.rejects(step('open'), /already closed before the restore/u);
      assert.deepEqual(rowsOf(north, 'SELECT status FROM noticeos.workspaces WHERE workspace_id=$ws'), [{ status: 'suspended' }]);
      await bucket.put(damagedKey, 'original bytes');
      await bucket.delete(laterKey);
    });

    await t.test('a named connection comes back only when it opens as this workspace’s own', async () => {
      await assert.rejects(step('check', { server: again, providers: ['google'], credentialsKey: randomBytes(32).toString('base64') }), /does not open with this server's key/u);
      reset();
      await assert.rejects(step('check', { server: again, providers: ['dataforseo'] }), /dataforseo is connected now/u);
      reset();
      const { connectionsReturned, connectionsLeftOut } = await step('apply', { server: again, providers: ['google'] });
      assert.deepEqual([connectionsReturned, connectionsLeftOut], [['google'], []]);
      reset();
      const read = who => rowsOf(who, "SELECT s.ciphertext::text AS sealed FROM noticeos.connection_secrets s JOIN noticeos.integration_connections c USING (workspace_id,connection_id) WHERE workspace_id=$ws AND provider='google'");
      assert.equal(read(north).length, 1);
      assert.notDeepEqual(read(north), read(south));
      await step('undo');
      assert.deepEqual([read(north), read(south).length], [[], 1]);
    });

    await t.test('what was erased stays erased unless it is named, and an undo returns exactly what there was', async () => {
      const west = customer('west'), own = `workspace_id='${west.workspaceId}'`, site = `${own} AND asset_id='shop'`, folder = path.join(root, 'work-west');
      const westStep = (action, options) => step(action, { server: again, workspaceId: west.workspaceId, work: folder, ...options }).finally(() => reset());
      const product = (asset, standing) => `('${west.workspaceId}','${asset}','${asset}',NULL,'${standing}',false,false,now(),now())`;
      live.run(`INSERT INTO noticeos.workspaces (workspace_id,slug,display_name,status) VALUES ('${west.workspaceId}','west','West','active');
        INSERT INTO noticeos.assets (workspace_id,asset_id,display_name,domain,status,is_os,sense_only,created_at,updated_at)
          VALUES ${product('shop', 'retired')}, ${product('gone', 'retired')}, ${product('blog', 'live')};`);
      settings(west, 'integrations', { catalog: [], assets: { blog: {} } });
      // What the app and the cleanup after Erase history leave: a change record, the progress of the cleanup, and no files.
      const file = (asset, place) => `workspaces/${west.workspaceId}/${place}/${asset}/2026-12-01.json`;
      const eraseRows = asset => {
        live.run(`BEGIN; SELECT set_config('noticeos.workspace_id','${west.workspaceId}',true); SELECT noticeos.erase_removed_asset('${asset}');
          INSERT INTO noticeos.workspace_mutation_audit (workspace_id,actor_kind,event,asset_id,subject) VALUES ('${west.workspaceId}','unknown','asset.erase','${asset}','{"deletedCount":1}');
          INSERT INTO noticeos.integration_leases (workspace_id,lease_key,owner,expires_at,sites) VALUES ('${west.workspaceId}','erased-files:${asset}','erase-history',now(),'{"left":null}') ON CONFLICT DO NOTHING; COMMIT;`);
        if (asset === 'shop') live.run(`UPDATE noticeos.config_documents SET body='{}', version=version+1 WHERE ${own} AND document_key='${goalKey()}'`);
      };
      const eraseFiles = async asset => {
        await bucket.delete([file(asset, 'raw/google/ga4'), file(asset, 'checkpoints/dataforseo')]);
      };
      const history = () => [`SELECT count(*) FROM noticeos.annotations WHERE ${site}`, `SELECT count(*) FROM noticeos.archive_runs WHERE ${site}`,
        `SELECT count(*) FROM noticeos.research_log WHERE ${site}`, `SELECT count(*) FROM noticeos.dataforseo_request_charges WHERE ${site}`,
        `SELECT count(*) FROM noticeos.notification_events WHERE ${own} AND source_kind='asset' AND source_ref='shop'`].map(sql => Number(live.text(sql)));
      const files = async asset => [await bucket.head(file(asset, 'raw/google/ga4')), await bucket.head(file(asset, 'checkpoints/dataforseo'))];
      const present = async asset => (await files(asset)).map(Boolean);
      const goalKey = () => `product-goal-${sha(JSON.stringify(['shop', new Date(live.text(`SELECT created_at FROM noticeos.assets WHERE ${site}`).trim()).toISOString()]))}`;
      const goal = () => live.text(`SELECT body FROM noticeos.config_documents WHERE ${own} AND document_key='${goalKey()}'`).trim();
      const lastRecord = asset => live.text(`SELECT event FROM noticeos.workspace_mutation_audit WHERE ${own} AND asset_id='${asset}' ORDER BY mutation_id DESC LIMIT 1`).trim();
      const leases = () => Number(live.text(`SELECT count(*) FROM noticeos.integration_leases WHERE ${own}`));
      const paid = label => live.run(`INSERT INTO noticeos.research_log (workspace_id,asset_id,provider,endpoint,params_sha256,question,cost_usd,cost_state,actor,bought_at)
          VALUES ('${west.workspaceId}','shop','dataforseo','fixture','${sha(label)}','fixture',0.5,'reported','fixture',now());
        INSERT INTO noticeos.dataforseo_request_charges (workspace_id,asset_id,attempt_id,request_key,reserved_at,reserve_usd,provider_completed)
          VALUES ('${west.workspaceId}','shop',gen_random_uuid(),'${sha(`charge ${label}`)}',now(),0.1,false);`);
      const note = (asset, text) => live.run(`INSERT INTO noticeos.annotations (workspace_id,asset_id,at,kind,note,created_at) VALUES ('${west.workspaceId}','${asset}',now(),'deploy','${text}',now());`);

      settings(west, goalKey(), { goal: 'Before the backup' });
      note('shop', 'Erased later'); note('blog', 'Before the backup'); paid('before the backup'); message(west, 'shop', true);
      for (const asset of ['shop', 'gone', 'blog']) for (const place of ['raw/google/ga4', 'checkpoints/dataforseo']) await bucket.put(file(asset, place), `${asset} ${place}`, { customMetadata: { asset } });
      live.run(`INSERT INTO noticeos.archive_objects (workspace_id,object_key,content_sha256,object_bytes,first_stored_at)
        SELECT '${west.workspaceId}', key, '${sha('west')}', 1, now() FROM (VALUES ('${file('shop', 'raw/google/ga4')}'), ('${file('blog', 'raw/google/ga4')}')) f(key);`);
      archived(west, file('shop', 'raw/google/ga4')); archived(west, file('blog', 'raw/google/ga4'), { site: 'blog' });
      // This one was erased before the backup, and its files are still in the backup.
      live.run(`INSERT INTO noticeos.workspace_mutation_audit (workspace_id,actor_kind,event,asset_id,subject) VALUES ('${west.workspaceId}','unknown','asset.erase','gone','{"deletedCount":1}');`);
      const startedAt = new Date().toISOString();
      backUp(startedAt);
      packed(startedAt);
      const all = history();
      assert.deepEqual(all, [1, 1, 1, 1, 1]);
      eraseRows('gone');
      await eraseFiles('gone');
      const concurrent = { ...live, run(sql) {
        if (sql.includes("SET status = 'suspended'")) eraseRows('shop');
        return live.run(sql);
      } };
      await assert.rejects(westStep('apply', { live: concurrent }), /erasures changed/u);
      assert.deepEqual(history(), [0, 0, 0, 0, 0]);
      await eraseFiles('shop');
      await westStep('open');
      const erasedAt = Date.now();
      // The damage: a note, and a record with its file.
      live.run(`SET session_replication_role = replica; UPDATE noticeos.annotations SET note='Damaged' WHERE ${own}; DELETE FROM noticeos.archive_runs WHERE ${own}; DELETE FROM noticeos.archive_objects WHERE ${own} AND object_key='${file('blog', 'raw/google/ga4')}';`);
      await bucket.delete([file('blog', 'raw/google/ga4'), file('blog', 'checkpoints/dataforseo')]);
      const { workspaces: _open, integration_leases: _leases, ...had } = everything(live, own);
      const has = () => { const { workspaces: _closed, integration_leases: _none, ...rest } = everything(live, own); return rest; };
      const blogNote = () => live.text(`SELECT note FROM noticeos.annotations WHERE ${own} AND asset_id='blog'`).trim();

      live.run(`UPDATE noticeos.integration_leases SET sites='{"left":"archive"}' WHERE ${own} AND lease_key='erased-files:gone'`);
      const restored = await westStep('apply', { cleanupPart: 400 });
      assert.ok(restored.seconds['wait for its running jobs'] >= 0.3, 'a cleanup that is running ends first');
      assert.deepEqual([restored.leftErased, restored.broughtBack, restored.files.missing], [['shop'], [], 0]);
      assert.match(describeRestore(restored), /Erased since then, and left erased: shop\./u);
      assert.deepEqual([blogNote(), await present('blog')], ['Before the backup', [true, true]]);
      assert.deepEqual([history(), await present('shop'), await present('gone'), goal()], [[0, 0, 0, 0, 0], [false, false], [false, false], '{}']);
      assert.deepEqual([lastRecord('shop'), lastRecord('gone'), leases()], ['asset.erase', 'asset.erase', 0]);
      const undone = await westStep('undo');
      assert.deepEqual(has(), had);
      assert.deepEqual([undone.filesTakenAway, await present('blog')], [2, [false, false]]);

      // The app cannot save a file while the index of files is written, so another customer's job ends first.
      const stored = () => readdirSync(path.join(state, 'r2'), { recursive: true }).filter(entry => entry.includes('/blobs/')).length, bytes = stored();
      const busy = `workspace_id='${south.workspaceId}' AND occurrence='${new Date(due - 2 * DAY).toISOString()}/workspace'`;
      paidRun(south, `${new Date(due - 2 * DAY).toISOString()}/workspace`, 'running', { finished: false });
      live.run(`UPDATE noticeos.hosted_job_occurrences SET lease_expires_at=now()+interval '1 hour' WHERE ${busy}`);
      await assert.rejects(westStep('apply', { waitMinutes: 0 }), /Still running after 0 minutes: dataforseo/u);
      assert.match(say.at(-1), /^Waiting for what other workspaces are still running: dataforseo\./u);
      assert.deepEqual([has(), await present('blog'), stored()], [had, [false, false], bytes + 2]);
      const pending = () => ['restore.json', 'files.json'].map(name => readFileSync(path.join(folder, name), 'utf8'));
      const prior = pending();
      await westStep('check');
      await assert.rejects(westStep('check', { bringBackErased: ['blog'] }), /no history of blog/u);
      assert.deepEqual([pending(), stored(), await present('blog')], [prior, bytes + 2, [false, false]]);
      await westStep('open', { waitMinutes: 0 });
      assert.equal(stored(), bytes, 'it opens at once, and nothing of the stopped restore stays');
      live.run(`SET session_replication_role = replica; DELETE FROM noticeos.hosted_job_attempts WHERE ${busy}; DELETE FROM noticeos.hosted_job_occurrences WHERE ${busy};`);

      await assert.rejects(westStep('apply', { bringBackErased: ['blog'] }), /The backup has no history of blog that was erased since/u);
      const back = await westStep('apply', { bringBackErased: ['shop'] });
      assert.deepEqual([back.leftErased, back.broughtBack], [[], ['shop']]);
      assert.deepEqual([history(), await present('shop'), await present('gone')], [all, [true, true], [false, false]]);
      assert.deepEqual(JSON.parse(goal()), { goal: 'Before the backup' });
      assert.deepEqual([lastRecord('shop'), leases()], ['asset.column', 0]);
      assert.ok((await files('shop')).every(entry => entry.uploaded.getTime() > erasedAt), 'the cleanup deletes what is older than the erase');
      // What it buys after it was opened is a purchase of its own and stays counted.
      await westStep('open');
      paid('after the restore');
      const taken = await westStep('undo', { deleteSinceOpen: true });
      assert.deepEqual([history(), await present('shop'), taken.filesTakenAway, goal()], [[0, 0, 1, 1, 0], [false, false], 4, '{}']);
      assert.deepEqual([lastRecord('shop'), leases()], ['asset.erase', 0]);

      live.run(`UPDATE noticeos.assets SET status='live' WHERE ${site};
        INSERT INTO noticeos.workspace_mutation_audit (workspace_id,actor_kind,event,asset_id,subject) VALUES ('${west.workspaceId}','unknown','asset.column','shop','{"column":"status"}');`);
      await assert.rejects(westStep('apply'), /shop was erased and then added again since .+ or add --bring-back-erased shop/u);
    });

    await t.test('a restore that stopped before it could say so keeps the way back', async () => {
      const folder = path.join(root, 'work-stopped'), kept = path.join(folder, 'before', 'annotations.rows');
      const note = () => rowsOf(north, 'SELECT note FROM noticeos.annotations WHERE workspace_id=$ws');
      const stopping = when => ({ ...live, script(text) { if (when === 'after') live.script(text); throw new Error('stopped'); } });
      const northStep = (action, options) => step(action, { server: again, work: folder, ...options });
      live.run(`UPDATE noticeos.workspaces SET status='active' WHERE workspace_id='${north.workspaceId}';
        UPDATE noticeos.annotations SET note='Damaged again' WHERE workspace_id='${north.workspaceId}'`);
      await bucket.delete(damagedKey);
      const damaged = note();
      await assert.rejects(northStep('apply', { live: stopping('before') }), /stopped/u);
      reset();
      assert.deepEqual(note(), damaged);
      await assert.rejects(northStep('undo'), /no restore of this workspace to undo/u);
      await assert.rejects(northStep('apply', { live: stopping('after') }), /stopped/u);
      reset();
      const interrupted = readFileSync(path.join(folder, 'restore.json'), 'utf8');
      await northStep('check');
      reset();
      assert.equal(readFileSync(path.join(folder, 'restore.json'), 'utf8'), interrupted);
      const before = readFileSync(kept, 'utf8');
      assert.notDeepEqual(note(), damaged);
      await assert.rejects(northStep('apply'), /restored already/u);
      assert.equal(readFileSync(kept, 'utf8'), before);
      assert.match(say.at(-1), /The last restore was saved/u);
      await assert.rejects(northStep('undo', { live: stopping('after') }), /stopped/u);
      const pending = () => ['restore.json', 'files.json'].map(name => readFileSync(path.join(folder, name), 'utf8'));
      const afterUndo = pending();
      await northStep('check');
      reset();
      await assert.rejects(northStep('check', { bringBackErased: ['shop'] }), /no history of shop/u);
      reset();
      assert.deepEqual(pending(), afterUndo);
      assert.deepEqual(note(), damaged);
      await northStep('open');
    });

    await t.test('an undo leaves out what was erased since the restore', async () => {
      const folder = path.join(root, 'work-erased-later');
      const northStep = (action, options) => step(action, { server: again, work: folder, ...options });
      const notes = () => rowsOf(north, 'SELECT count(*) AS n FROM noticeos.annotations WHERE workspace_id=$ws')[0].n;
      const remove = () => { live.run(`UPDATE noticeos.assets SET status='retired' WHERE workspace_id='${north.workspaceId}' AND asset_id='shop'`); settings(north, 'integrations', { catalog: [], assets: {} }); };
      await northStep('apply');
      reset();
      await northStep('open');
      remove();
      live.run(`BEGIN; SELECT set_config('noticeos.workspace_id','${north.workspaceId}',true); SELECT noticeos.erase_removed_asset('shop');
        INSERT INTO noticeos.workspace_mutation_audit (workspace_id,actor_kind,event,asset_id,subject) VALUES ('${north.workspaceId}','unknown','asset.erase','shop','{"deletedCount":1}'); COMMIT;`);
      const undone = await northStep('undo', { deleteSinceOpen: true });
      assert.deepEqual([undone.leftErased, notes()], [['shop'], '0']);
      assert.deepEqual(rowsOf(north, "SELECT status FROM noticeos.assets WHERE workspace_id=$ws AND asset_id='shop'"), [{ status: 'retired' }]);
      await northStep('open');
    });

    await t.test('a file that is damaged in the backup is named before the workspace closes, and left out only when asked', async () => {
      const folder = path.join(root, 'work-damaged'), own = `workspace_id='${north.workspaceId}'`, at = file => `workspaces/${north.workspaceId}/raw/${file}`;
      const northStep = (action, options) => step(action, { server: again, work: folder, ...options }).finally(() => reset());
      const lost = await put(north, 'lost whole', 'system'), both = at('both'), spare = at('spare');
      archived(north, lost, { site: 'system' });
      const onServer = ['both', 'fixed', 'spare', 'unread', 'resaved', 'removed', 'recorded'], empty = at('empty'), unread = at('unread');
      for (const file of [...onServer, 'good', 'empty']) await bucket.put(at(file), `${file} whole`);
      for (const file of ['both', 'lost', 'spare']) damage(`${file} whole`, `${file} WRONG`);
      // The server had lost the bytes of these two, so the backup has only their entries. One is whole again since.
      const place = holding('unread whole')[0];
      for (const file of [place, holding('empty whole')[0]]) rmSync(file);
      const startedAt = new Date().toISOString();
      backUp(startedAt);
      writeFileSync(place, 'unread whole');
      await bucket.put(spare, 'spare whole');
      await bucket.delete([lost, at('good')]);
      for (const file of ['fixed', 'resaved', 'removed', 'recorded']) damage(`${file} whole`, `${file} WRONG`);
      const all = async () => ({ ...Object.fromEntries(await Promise.all([...onServer, 'good'].map(async file => [file, await textOf(at(file))]))), lost: await textOf(lost), stored: storedFiles().length });
      const standing = () => live.text(`SELECT status FROM noticeos.workspaces WHERE ${own}`).trim();
      const start = await all(), rows = everything(live, own);
      const damagedNow = { both: 'both WRONG', fixed: 'fixed WRONG', spare: 'spare whole', unread: 'unread whole', resaved: 'resaved WRONG', removed: 'removed WRONG', recorded: 'recorded WRONG', good: undefined, lost: undefined };
      assert.deepEqual([start, standing()], [{ ...damagedNow, stored: start.stored }, 'active']);

      // A backup that holds no file of the workspace at all does not say where its files are.
      const bare = readFileSync(list, 'utf8').split('\n').filter(Boolean).map(line => line.slice(66)).filter(name => !name.includes('/blobs/'));
      const saved = { names: bare, read: () => name => assert.fail(`read ${name}`), copy: (names, to) => { for (const name of names) { mkdirSync(path.dirname(path.join(to, name)), { recursive: true }); writeFileSync(path.join(to, name), readFileSync(path.join(set, name))); } } };
      const none = await restoreFiles({ saved, live: path.join(state, 'r2'), workspaceId: north.workspaceId, commit: false, scratch: root });
      assert.deepEqual([none.returned, none.leftOut.includes(empty), none.leftOut.includes(unread), none.spare.includes(unread)], [0, true, false, true]);

      for (const kind of ['folder', 'archive']) {
        if (kind === 'archive') packed(startedAt);
        const checked = await northStep('check');
        assert.deepEqual([checked.files.returned, checked.files.leftOut, checked.files.spare, checked.files.missing], [5, [both, empty, lost], [spare, unread], 0], kind);
        const text = describeRestore(checked);
        assert.ok(text.includes(`stay as they are now: 3.\n  ${both}\n  ${empty}\n  ${lost}\nApply refuses because of them.`), text);
        assert.ok(text.includes(`whole on this server, so nothing is lost: 2.\n  ${spare}\n  ${unread}\n`), text);
        assert.doesNotMatch(describeRestore(await northStep('check', { withoutDamagedFiles: true })), /Apply refuses/u);
        await assert.rejects(northStep('apply'), error => error.message.startsWith(`The backup's copy of 3 report files is damaged or missing:\n  ${both}\n  ${empty}\n  ${lost}\nNothing was changed.`) && /--without-damaged-files/u.test(error.message));
        assert.deepEqual([await all(), everything(live, own), standing(), existsSync(folder)], [start, rows, 'active', false], 'nothing changed, and the workspace never closed');
      }

      // Another customer's job keeps the restore from listing its files. Opening the workspace returns the damaged ones, but
      // leaves alone what the customer saved, removed or recorded while the command waited for that job.
      const busy = `workspace_id='${south.workspaceId}' AND occurrence='${new Date(due - 2 * DAY).toISOString()}/workspace'`;
      paidRun(south, `${new Date(due - 2 * DAY).toISOString()}/workspace`, 'running', { finished: false });
      live.run(`UPDATE noticeos.hosted_job_occurrences SET lease_expires_at=now()+interval '1 hour' WHERE ${busy}`);
      await assert.rejects(northStep('apply', { withoutDamagedFiles: true, waitMinutes: 0 }), /Still running after 0 minutes: dataforseo/u);
      assert.equal(holding('fixed whole').length, 1);
      let waiting, opening;
      await new Promise((resolve, reject) => {
        waiting = line => { say.push(line); if (line.startsWith('Waiting for what other workspaces')) resolve(); };
        opening = northStep('open', { waitMinutes: 1, say: waiting });
        opening.then(() => reject(new Error('It did not wait.')), reject);
      });
      assert.equal(standing(), 'active');
      await bucket.put(at('resaved'), 'resaved since');
      await bucket.delete(at('removed'));
      live.run(`INSERT INTO noticeos.archive_objects (workspace_id,object_key,content_sha256,object_bytes,first_stored_at) VALUES ('${north.workspaceId}','${at('recorded')}','${sha('recorded whole')}',14,now());`);
      archived(north, at('recorded'), { site: 'system' });
      live.run(`SET session_replication_role = replica; DELETE FROM noticeos.hosted_job_attempts WHERE ${busy}; DELETE FROM noticeos.hosted_job_occurrences WHERE ${busy};`);
      await opening;
      const later = await all();
      assert.deepEqual(later, { ...damagedNow, resaved: 'resaved since', removed: undefined, recorded: 'recorded whole', stored: start.stored - 1 });

      const done = await northStep('apply', { withoutDamagedFiles: true });
      assert.deepEqual([done.files.returned, done.files.leftOut, done.files.missing], [3, [both, empty, lost], 0]);
      assert.match(describeRestore(done), /Damaged or missing in the backup, so they cannot come back from it and stay as they are now: 3\.\n {2}workspaces\/.+\/both\n/u);
      assert.deepEqual(await all(), { ...later, fixed: 'fixed whole', removed: 'removed whole', good: 'good whole', stored: later.stored + 2 });
      const undone = await northStep('undo');
      assert.deepEqual([undone.filesTakenAway, undone.filesAsBefore, await all()], [2, 1, later]);
      await northStep('open');
      await bucket.delete([both, empty, at('fixed')]);
    });

    await t.test('a restore that stopped leaves no bytes that nothing names, and touches nobody else’s', async () => {
      const folder = path.join(root, 'work-leftover'), at = file => `workspaces/${north.workspaceId}/raw/${file}`;
      const northStep = (action, options) => step(action, { server: again, work: folder, ...options }).finally(() => reset());
      const record = file => {
        live.run(`INSERT INTO noticeos.archive_objects (workspace_id,object_key,content_sha256,object_bytes,first_stored_at) VALUES ('${north.workspaceId}','${at(file)}','${sha(file)}',1,now());`);
        archived(north, at(file), { site: 'system' });
      };
      const stores = path.join(state, 'r2', ARCHIVE_STORE);
      const nameless = () => {
        const named = new Set(readdirSync(stores).filter(file => file.endsWith('.sqlite')).flatMap(file => {
          const store = new DatabaseSync(path.join(stores, file), { readOnly: true });
          try { return isBucket(store) ? store.prepare('SELECT blob_id FROM _mf_objects').all().map(row => row.blob_id) : []; } finally { store.close(); }
        }));
        return storedFiles().filter(file => !named.has(path.basename(file)));
      };
      const files = ['back', 'recorded-since', 'recorded-late'];
      for (const file of [...files, 'gone', 'only-here']) await bucket.put(at(file), `${file} whole`);
      // Together their keys are longer than the 128 KB that Linux allows for one argument of a program.
      const many = Array.from({ length: 150 }, (_, index) => at(`many/${index}/`.padEnd(940, 'x')));
      const inGroups = async run => { for (let from = 0; from < many.length; from += 40) await Promise.all(many.slice(from, from + 40).map(run)); };
      const manyThere = () => bucket.list({ prefix: at('many/') }).then(({ objects }) => objects.length);
      await inGroups(key => bucket.put(key, 'one of many'));
      const place = holding('only-here whole')[0], blobs = path.dirname(place);
      rmSync(place);
      const startedAt = new Date().toISOString();
      backUp(startedAt);
      packed(startedAt);
      writeFileSync(place, 'only-here whole');
      // Saved again since, so the copy in the backup is another file on the disk than the damaged one.
      for (const file of files) { await bucket.put(at(file), `${file} since`); damage(`${file} since`, `${file} WRONG`); }
      await bucket.delete(at('gone'));
      await inGroups(key => bucket.delete(key));
      const now = async () => Object.fromEntries(await Promise.all([...files, 'gone', 'only-here'].map(async file => [file, await textOf(at(file))])));
      const start = await now(), theirs = [await textOf(south.first), await textOf(south.second)];
      assert.deepEqual([start, nameless()], [{ back: 'back WRONG', 'recorded-since': 'recorded-since WRONG', 'recorded-late': 'recorded-late WRONG', gone: undefined, 'only-here': 'only-here whole' }, []]);
      // The app stores the bytes of a file before its entry, so this could be another customer's file that is being saved.
      const saving = path.join(blobs, 'f'.repeat(64));
      writeFileSync(saving, 'being saved');

      // It stops before the entries go in, while it writes a file.
      const stopped = { ...live, sql(text) { if (/hosted_job_occurrences WHERE\s+state = 'running'/u.test(text)) throw new Error('stopped'); return live.sql(text); } };
      await assert.rejects(northStep('apply', { live: stopped }), /stopped/u);
      const put = nameless().filter(file => file !== saving);
      assert.equal(put.length, 4 + many.length);
      for (const file of put) writeFileSync(`${file}.next`, 'half');
      // The next one stops after the entries went in, and before it removes what they had replaced.
      await assert.rejects(northStep('apply', { live: { ...live, script() { throw new Error('stopped'); } } }), /stopped/u);
      assert.deepEqual([await now(), nameless()], [{ back: 'back whole', 'recorded-since': 'recorded-since whole', 'recorded-late': 'recorded-late whole', gone: 'gone whole', 'only-here': 'only-here whole' }, [saving]]);
      assert.equal(await manyThere(), many.length);
      const old = readdirSync(path.join(folder, 'replaced'));
      assert.equal(old.length, 3);
      for (const id of old) { writeFileSync(path.join(blobs, id), readFileSync(path.join(folder, 'replaced', id))); writeFileSync(path.join(blobs, `${id}.next`), 'half'); }
      record('recorded-since');
      let asked = 0;
      await northStep('open', { live: { ...live, script(text) { if (text.includes('object_key IN (') && !asked++) record('recorded-late'); return live.script(text); } } });
      assert.deepEqual([asked, await manyThere(), await now(), nameless()], [1, 0, { ...start, 'recorded-since': 'recorded-since whole', 'recorded-late': 'recorded-late whole' }, [saving]]);
      assert.deepEqual([readFileSync(saving, 'utf8'), await textOf(south.first), await textOf(south.second)], ['being saved', ...theirs]);
      rmSync(saving);
    });

    await t.test('a restore stops before it changes anything', async () => {
      const kept = everything(live, `workspace_id='${south.workspaceId}'`);
      const other = path.join(root, 'work-south');
      const south_ = options => step('apply', { server: again, workspaceId: south.workspaceId, work: other, ...options });
      await assert.rejects(step('check', { server: again, workspaceId: randomUUID(), work: other }), /no workspace with that id/u);
      live.run(`INSERT INTO noticeos.workspace_mutation_audit (workspace_id,actor_kind,event,asset_id,subject) VALUES ('${south.workspaceId}','unknown','asset.erase','shop','{}');`);
      kept.workspace_mutation_audit = everything(live, `workspace_id='${south.workspaceId}'`).workspace_mutation_audit;
      await assert.rejects(south_(), /shop was erased and then added again since/u);
      reset();
      paidRun(south, `${new Date(due - DAY).toISOString()}/workspace`, 'running', { finished: false });
      live.run(`UPDATE noticeos.hosted_job_occurrences SET lease_expires_at=now()+interval '1 hour' WHERE workspace_id='${south.workspaceId}' AND state='running'`);
      Object.assign(kept, (({ hosted_job_occurrences, hosted_job_attempts }) => ({ hosted_job_occurrences, hosted_job_attempts }))(everything(live, `workspace_id='${south.workspaceId}'`)));
      await assert.rejects(south_({ bringBackErased: ['shop'], waitMinutes: 0 }), /Still running after 0 minutes: dataforseo\. The workspace is closed and unchanged/u);
      reset();
      const { workspaces: _status, ...unchanged } = everything(live, `workspace_id='${south.workspaceId}'`);
      const { workspaces: _statusBefore, ...expected } = kept;
      assert.deepEqual(unchanged, expected);
      await step('open', { workspaceId: south.workspaceId, work: other });
      assert.deepEqual(rowsOf(south, 'SELECT status FROM noticeos.workspaces WHERE workspace_id=$ws'), [{ status: 'active' }]);
      const refused = message => assert.rejects(step('check', { server: again }), message);
      writeFileSync(archive, 'damaged');
      await refused(/report files differ from the backup record/u);
      backUp(takenAt);
      const report = path.join(set, readFileSync(list, 'utf8').split('\n').find(line => line.includes('/blobs/')).slice(66)), bytes = readFileSync(report);
      writeFileSync(report, Buffer.from(bytes).fill(0, 0, 1));
      await refused(/report files differ from the backup record/u);
      rmSync(report);
      await refused(/The backup has no report-files\/.+\/blobs\//u);
      writeFileSync(report, bytes);
      appendFileSync(list, '\n');
      await refused(/report files differ from the backup record/u);
    });
  } finally {
    await bucketHost?.dispose();
    for (const cluster of clusters) cluster.close();
    if (!existsSync(path.join(root, 'live/data/postmaster.pid')) && !existsSync(path.join(root, 'copy/data/postmaster.pid'))) rmSync(root, { recursive: true, force: true });
  }
});
