import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { noReadingUnderWay } from './customer-cached-readings.mjs';
import { deletedOn } from './customer-deleted-workspaces.mjs';
import { DeleteRefused, deletePerson, deleteWorkspace, reportFiles, SIGN_IN_TABLES } from './customer-delete.mjs';
import { findPostgres } from './postgres-dev.mjs';
import { applyMigrations } from './postgres-migrate.mjs';
import { openOnLoopbackPort } from './postgres-test-cluster.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';
import { sealedProviderSql } from './test-fixtures/customer-backup.mjs';
import { REPO_ROOT } from './test-config-isolation.mjs';
import { skipWithoutPostgres } from './test/postgres-skip.mjs';
import { bundleWorkerFixture, Miniflare } from './worker-entry-test-fixture.mjs';
import { restoreSession } from './workspace-database.mjs';

const MANY = 200; // Enough that the store's index was split over several pages.
// The local file store drops connections when hundreds arrive at once.
const inGroups = async (items, run, size = 40) => {
  const results = [];
  for (let at = 0; at < items.length; at += size) results.push(...await Promise.all(items.slice(at, at + size).map(run)));
  return results;
};
const sha = text => createHash('sha256').update(text).digest('hex');
const filesIn = folder => existsSync(folder) ? readdirSync(folder, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => path.join(entry.parentPath, entry.name)) : [];

test('a deleted customer is gone from the server, and the other one is unchanged', { timeout: 240_000 }, async t => {
  const root = testFixtureRoot('n-customer-delete-'), tools = findPostgres();
  let cluster, host;
  try {
    cluster = await skipWithoutPostgres(t, () => openOnLoopbackPort(path.join(root, 'live'), tools));
    if (!cluster) return;
    applyMigrations(cluster);
    const live = restoreSession(tools, { host: cluster.socketDir, port: cluster.loopbackPort, database: 'noticeos_dev' });
    const state = path.join(root, 'state'), reports = path.join(root, 'reports'), restored = path.join(root, 'restored'), files = path.join(state, 'r2'), cache = path.join(state, 'cache');
    const settings = path.join(root, 'customer-runtime.json'), deleted = path.join(root, 'deleted-workspaces.json'), demo = randomUUID(), credentialsKey = randomBytes(32).toString('base64');
    const databaseUrl = cluster.applicationLogin().url('noticeos_dev');
    // A provider that answers with the text it was sent, at once or when the test lets it.
    const held = new Map(), asked = [];
    host = new Miniflare({ ...await bundleWorkerFixture(root, 'provider-cache', path.join(REPO_ROOT, 'scripts/test/provider-cache-worker.fixture.mjs')),
      bindings: { FIXTURE_CONNECTION: databaseUrl }, r2Buckets: { ARCHIVE: 'fixture-archive' }, resourcePersistencePath: state,
      outboundService: async request => { const text = await request.text(); asked.push(text); await held.get(text)?.promise; return new Response(text); } });
    const bucket = await host.getR2Bucket('ARCHIVE');

    const customer = slug => ({ id: randomUUID(), slug, name: `${slug[0].toUpperCase()}${slug.slice(1)} & Co`, owner: randomUUID(), service: randomUUID(), project: randomUUID(), enrollment: randomUUID(), invitation: randomUUID() });
    const north = customer('north'), south = customer('south'), agency = { id: randomUUID(), email: 'agency@helpers.example' };
    const store = async (who, key, text) => {
      await bucket.put(key, text);
      live.run(`INSERT INTO noticeos.archive_objects (workspace_id,object_key,content_sha256,object_bytes,first_stored_at) VALUES ('${who.id}','${key}','${sha(text)}',${text.length},now());`);
    };
    /** What a page of the app shows, fetched or from the cache. */
    const page = (who, namespace, text, version) => host.dispatchFetch('http://app.example/', { method: 'POST', body: JSON.stringify({ workspaceId: who.id, namespace, text, version }) });
    const reading = async (who, ...what) => {
      const response = await page(who, ...what);
      assert.equal(response.status, 200, `${who.slug} ${what}`);
      return response.json();
    };
    /** The digest in the key of every cached reading of a workspace, worked out apart from the app and the command. */
    const cacheOwner = who => sha(JSON.stringify([`127.0.0.1:${cluster.loopbackPort}/noticeos_dev`, who.id]));
    const cachedTexts = () => filesIn(cache).filter(file => file.includes(`${path.sep}blobs${path.sep}`)).map(file => JSON.parse(readFileSync(file, 'utf8')).value).sort();
    /** Two finished copies of a workspace's own Cloudflare database and one that was cut off, as the app stores them. */
    const databaseCopies = async who => {
      const account = randomBytes(16).toString('hex'), database = randomUUID();
      for (const state of ['current', 'previous', 'unfinished']) {
        const upload = await bucket.createMultipartUpload(`cloudflare-d1/${who.id}/${account}/${database}/${randomUUID()}.sql`);
        const part = await upload.uploadPart(1, `${who.slug} ${state} database copy`);
        if (state !== 'unfinished') await upload.complete([part]);
        else who.finishUpload = () => upload.complete([part]);
      }
      live.run(`INSERT INTO noticeos.integration_leases (workspace_id,lease_key,owner,expires_at,sites) VALUES ('${who.id}','cloudflare-d1:${account}:${database}','${randomUUID()}','epoch','{}');`);
    };
    live.run(`INSERT INTO noticeos_identity.auth_user (id,name,email,email_verified) VALUES ('${agency.id}','Agency','${agency.email}',true);`);
    for (const who of [north, south]) {
      who.email = `owner@${who.slug}.example`;
      live.run(`INSERT INTO noticeos.workspaces (workspace_id,slug,display_name,status) VALUES ('${who.id}','${who.slug}','${who.name}','active');
        INSERT INTO noticeos_identity.auth_organization (id,name,slug,created_at) VALUES ('${who.id}','${who.name}','${who.slug}-alias',now());
        INSERT INTO noticeos_identity.auth_user (id,name,email,email_verified) VALUES ('${who.owner}','Owner','${who.email}',true);
        INSERT INTO noticeos_identity.auth_member (organization_id,user_id,role,created_at) VALUES ('${who.id}','${who.owner}','owner',now()),('${who.id}','${agency.id}','operator',now());
        INSERT INTO noticeos_identity.auth_session (user_id,token,expires_at,updated_at,ip_address,user_agent,active_organization_id) VALUES
          ('${who.owner}','${randomUUID()}',now() + interval '1 day',now(),'192.0.2.7','Browser of ${who.slug}','${who.id}'),
          ('${agency.id}','${randomUUID()}',now() + interval '1 day',now(),'192.0.2.8','Agency browser at ${who.slug}',${who === south ? `'${who.id}'` : 'NULL'});
        INSERT INTO noticeos_identity.auth_invitation (id,organization_id,email,role,status,expires_at,inviter_id) VALUES
          ('${who.invitation}','${who.id}','guest@${who.slug}.example','viewer','pending',now() + interval '1 day','${agency.id}');
        INSERT INTO noticeos_identity.platform_enrollment (id,workspace_id,email,expires_at,verified_person_id,verified_at,activated_at) VALUES ('${who.enrollment}','${who.id}','${who.email}',now(),'${who.owner}',now(),now());
        INSERT INTO noticeos_identity.auth_verification (identifier,value,expires_at) VALUES
          ('sign-in:sign-in-otp-${who.email}','hash',now()),('invitation:${who.invitation}:sign-in-otp-guest@${who.slug}.example','hash',now()),
          ('noticeos:integration-google:v1:${randomUUID()}','{"workspaceId":"${who.id}","principalId":"${agency.id}"}',now());
        INSERT INTO noticeos_identity.auth_oauth_client (client_id,name,user_id,redirect_uris) VALUES ('client-${who.slug}','Agent of ${who.slug}','${who.owner}','[]');
        INSERT INTO noticeos_identity.auth_oauth_consent (client_id,user_id,scopes,created_at,updated_at) VALUES ('client-${who.slug}','${who.owner}','[]',now(),now());
        INSERT INTO noticeos_identity.auth_oauth_refresh_token (token,client_id,user_id,expires_at,created_at,scopes) VALUES ('${randomUUID()}','client-${who.slug}','${who.owner}',now(),now(),'[]');
        INSERT INTO noticeos_platform.workspace_service_grants (service_id,workspace_id,actions,expires_at) VALUES ('${who.service}','${who.id}',ARRAY['workflows.run'],now() + interval '1 day');
        INSERT INTO noticeos_platform.task_project_directory (workspace_id,project_id,executor_ref,credential_ref,database_key) VALUES ('${who.id}','${who.project}',gen_random_uuid(),gen_random_uuid(),'n_${randomBytes(16).toString('hex')}');
        INSERT INTO noticeos_platform.standalone_owner_handoffs (enrollment_id,workspace_id,ntasks_origin,ntasks_workspace_id,project_id) VALUES ('${who.enrollment}','${who.id}','https://tasks.example',gen_random_uuid(),'${who.project}');
        INSERT INTO noticeos.assets (workspace_id,asset_id,display_name,domain,status,is_os,sense_only,created_at,updated_at) VALUES
          ('${who.id}','system','System',NULL,'live',true,false,now(),now()),('${who.id}','shop','Shop','shop.${who.slug}.example','live',false,false,now(),now());
        INSERT INTO noticeos.annotations (workspace_id,asset_id,at,kind,note,created_at) VALUES ('${who.id}','shop',now(),'deploy','A note',now());
        INSERT INTO noticeos.ledger_entries (workspace_id,kind,asset_id,period_month,family,amount_minor,currency,source,booking_state,recorded_at)
          VALUES ('${who.id}','revenue','shop',date_trunc('month',now())::date,'ads',1200,'USD','fixture','estimated',now());
        INSERT INTO noticeos.config_documents (workspace_id,document_key,body,version,updated_at,updated_by) VALUES ('${who.id}','constants','{}',1,now(),'fixture');
        INSERT INTO noticeos.config_changes (workspace_id,document_key,ops,reason,actor,version_before,version_after,changed_at) VALUES ('${who.id}','constants','[]','A reason','fixture',0,1,now());
        INSERT INTO noticeos.workspace_mutation_audit (workspace_id,actor_kind,actor_person_id,actor_session_id,event,asset_id,subject) VALUES ('${who.id}','person','${who.owner}',gen_random_uuid(),'asset.create','shop','{}');
        INSERT INTO noticeos.person_preferences (workspace_id,person_id,name,value) VALUES ('${who.id}','${who.owner}','view','{}'),('${who.id}','${agency.id}','view','{}');
        INSERT INTO noticeos.measurement_series (workspace_id,asset_id,integration,property_ref,time_zone,metric) SELECT '${who.id}','shop',integration,'property','UTC',metric FROM noticeos_ref.metric_kinds LIMIT 1;
        ${sealedProviderSql(who.id, credentialsKey, 'google', { GOOGLE_OAUTH_REFRESH_TOKEN: `google of ${who.slug}` })}
        UPDATE noticeos.integration_connections SET account='${who.email}' WHERE workspace_id='${who.id}';`);
      await store(who, `workspaces/${who.id}/raw/ga4/shop/one.json`, `${who.slug} report`);
      // Only the list of paid questions names the older file of south.
      if (who === north) await store(who, `raw/ga4/shop/${who.slug}-older.json`, `${who.slug} older report`);
      else {
        await bucket.put(`raw/ga4/shop/${who.slug}-older.json`, `${who.slug} older report`);
        live.run(`INSERT INTO noticeos.research_log (workspace_id,asset_id,provider,endpoint,params_sha256,question,cost_state,object_key,actor,bought_at)
          SELECT '${who.id}','shop',integration,'fixture','${sha('a')}','A question','unknown','raw/ga4/shop/${who.slug}-older.json','fixture',now() FROM noticeos_ref.integrations LIMIT 1;`);
      }
      await bucket.put(`workspaces/${who.id}/portfolio/summary-v1.json`, `${who.slug} summary`);
      await inGroups(Array.from({ length: MANY }, (_, index) => index), index => bucket.put(`workspaces/${who.id}/raw/many/${index}.json`, `${who.slug} ${index}`));
      const large = await bucket.createMultipartUpload(`workspaces/${who.id}/raw/large.json`);
      await large.complete([await large.uploadPart(1, `${who.slug} large file`)]);
      await (await bucket.createMultipartUpload(`workspaces/${who.id}/raw/unfinished.json`)).uploadPart(1, `${who.slug} unfinished file`);
      await databaseCopies(who);
      await reading(who, 'calendar/v1', `${who.slug} calendar event`);
      await reading(who, 'ga4/v2', `${who.slug} live visitors`);
      for (const folder of [reports, restored]) {
        mkdirSync(path.join(folder, who.id, 'shop'), { recursive: true });
        writeFileSync(path.join(folder, who.id, 'shop', 'report.json'), `${who.slug} folder`);
      }
    }
    // A reading of south whose key has the digest of north inside a longer part.
    await reading(south, `calendar/v1/a${cacheOwner(north)}0`, 'south similar key');
    // A restore of each customer stopped: its list names bytes in the file store that no entry names.
    const blobs = path.dirname(filesIn(files).find(file => file.includes(`${path.sep}blobs${path.sep}`)));
    for (const who of [north, south]) {
      const [blob, had] = [randomBytes(32).toString('hex'), randomBytes(32).toString('hex')];
      for (const name of [blob, `${blob}.next`, had, `${had}.next`]) writeFileSync(path.join(blobs, name), `left behind of ${who.id}`);
      writeFileSync(path.join(restored, who.id, 'files.json'), JSON.stringify([{ key: `workspaces/${who.id}/raw/one.json`, blob, folder: path.relative(files, blobs), had: { blob_id: had } }, { key: `workspaces/${who.id}/raw/two.json`, blob: randomUUID(), folder: path.relative(files, blobs) }]));
    }
    // Two customers whose advertising account is the same person's.
    live.run([north, south].map(who => `${sealedProviderSql(who.id, credentialsKey, 'adsense', { ADSENSE_REFRESH_TOKEN: `adsense of ${who.slug}` })}
      UPDATE noticeos.integration_connections SET account='${agency.email}' WHERE workspace_id='${who.id}' AND provider='adsense';`).join('\n'));
    writeFileSync(settings, JSON.stringify({ format: 'fixture', mailRecipients: [north.email], workspaces: [{ workspaceId: north.id }], demoWorkspaceId: demo }));

    const dump = () => execFileSync(path.join(path.dirname(tools.psql), 'pg_dump'), [...live.arguments, '--no-password', '--data-only', '--inserts', '--restrict-key=fixture'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\n').filter(line => line.startsWith('INSERT'));
    const contents = async () => Object.fromEntries(await inGroups((await bucket.list()).objects, async ({ key }) => [key, await (await bucket.get(key)).text()]));
    const everything = async () => ({ rows: dump().sort(), contents: await contents(), folders: Object.fromEntries([reports, restored].flatMap(filesIn).map(file => [file, readFileSync(file, 'utf8')])) });
    const said = [], cancelled = [];
    const google = async (url, { body }) => { cancelled.push([url, body.get('token')]); return Response.json({}); };
    const workspace = (action, options = {}) => deleteWorkspace(action, { live, workspaceId: north.id, files, cache, databaseUrl, reports, restored, settings, deleted, credentialsKey, pause: 50, longestReading: 100, say: line => said.push(line),
      fetchImpl: google, ask: async () => north.name, ...options });
    const person = (email, action = 'delete', options = {}) => deletePerson(action, { live, settings, credentialsKey, say: line => said.push(line), fetchImpl: google, ask: async () => email, ...options });
    const names = (who, line) => [who.id, who.owner, `${who.slug}.example`, `client-${who.slug}`].some(text => line.includes(text));
    const running = who => `INSERT INTO noticeos.hosted_job_occurrences (workspace_id,lane,occurrence,service_id,definition_hash,input_hash,state,attempt,lease_id,lease_expires_at,steps,created_at,updated_at)
        VALUES ('${who.id}','pull','${new Date().toISOString()}/shop','${who.service}','${sha('a')}','${sha('b')}','running',1,gen_random_uuid(),now() + interval '1 hour','{}',now(),now());`;
    const finished = 'SET session_replication_role = replica; DELETE FROM noticeos.hosted_job_occurrences;';
    const copying = (who, until) => `UPDATE noticeos.integration_leases SET expires_at = ${until} WHERE workspace_id = '${who.id}' AND lease_key LIKE 'cloudflare-d1:%';`;
    /** Resolves once the app has begun to fetch a reading of this workspace. */
    const fetching = async who => {
      for (const until = Date.now() + 20_000; !live.sql(`SELECT 1 FROM noticeos.integration_leases WHERE workspace_id='${who.id}' AND expires_at > now() AND expires_at IS DISTINCT FROM cooldown_until`).length;) {
        assert.ok(Date.now() < until, `${who.slug} fetches a reading`);
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    };
    const start = await everything();

    await t.test('every table has a rule', () => {
      assert.deepEqual(live.sql(`SELECT c.relnamespace::regnamespace || '.' || c.relname AS name FROM pg_class c WHERE c.relkind IN ('r', 'p')
        AND c.relnamespace::regnamespace::text LIKE 'noticeos\\_%' AND c.relnamespace::regnamespace::text NOT IN ('noticeos_ref', 'noticeos_migrations')`).map(row => row.name).sort(), Object.keys(SIGN_IN_TABLES).sort());
    });

    await t.test('the script names the cache folder also when there is none, and the command stops for a script that does not', () => {
      const server = path.join(root, 'server'), tool = path.join(root, 'tool'), secrets = path.join(server, 'state/workers/ingest/.dev.secrets.json');
      for (const folder of [tool, path.join(server, 'state/.wrangler/state/v3/r2'), path.dirname(secrets)]) mkdirSync(folder, { recursive: true });
      writeFileSync(path.join(server, 'installation.env'), `COMPOSE_PROJECT_NAME="fixture"\nNOTICEOS_APP_IMAGE="fixture"\nNOTICEOS_APP_UID="${process.getuid()}"\n`);
      writeFileSync(secrets, JSON.stringify({ DATABASE_URL: databaseUrl }));
      // In place of Docker: prints what it is asked to run, one argument a line.
      writeFileSync(path.join(tool, 'docker'), '#!/bin/sh\n[ "$1" != run ] || printf "%s\\n" "$@"\n');
      chmodSync(path.join(tool, 'docker'), 0o700);
      const run = (action, subject) => spawnSync('sh', [path.join(REPO_ROOT, 'deploy/cloud/delete-customer.sh'), action, server, subject], { encoding: 'utf8', env: { ...process.env, PATH: `${tool}:${process.env.PATH}` } });
      const started = (subject, action = 'check') => {
        const { status, stdout, stderr } = run(action, subject);
        assert.equal(status, 0, stderr);
        const args = stdout.trimEnd().split('\n');
        return { mounts: args.filter((_, index) => args[index - 1] === '-v'), command: args.slice(args.indexOf('scripts/customer-delete.mjs') + 1) };
      };
      const mounted = path.join(server, 'state/.wrangler/state/v3/cache'), names = ({ command }) => command[command.indexOf('--cache') + 1];
      const without = started(north.id);
      assert.deepEqual([names(without), without.mounts.filter(mount => mount.endsWith(':/cache'))], ['/cache', []], 'Docker would make a missing folder as root');
      assert.deepEqual([started('person', 'delete').mounts.filter(mount => mount.endsWith(':/cache')), existsSync(mounted)], [[], false]);
      const app = path.join(server, 'state/.local/compose-customer');
      mkdirSync(path.join(app, 'customer/reports'), { recursive: true });
      for (const closed of [path.dirname(mounted), path.join(app, 'customer'), app, path.join(server, 'state')]) for (const action of ['check', 'delete']) {
        chmodSync(closed, 0o600);
        const { status, stdout, stderr } = run(action, north.id);
        chmodSync(closed, 0o700);
        assert.deepEqual([status, stdout, stderr], [1, '', `This account cannot open ${realpathSync(closed)}. Nothing was changed.\n`], 'what cannot be reached is not missing');
      }
      assert.ok(!existsSync(mounted));
      assert.equal(started(north.id, 'delete').mounts.filter(mount => mount.endsWith(':/cache')).length, 1, 'a deletion makes the missing folder');
      const present = started(north.id);
      assert.deepEqual([names(present), present.mounts.filter(mount => mount.endsWith(':/cache')).map(mount => path.relative(server, mount))], ['/cache', ['state/.wrangler/state/v3/cache:/cache']]);
      // The older script is this one without the folder's name.
      const older = ({ command }) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/customer-delete.mjs',
        ...command.filter(arg => !['--cache', '/cache'].includes(arg)).map(arg => arg === '/secrets.json' ? secrets : arg)], { cwd: REPO_ROOT, encoding: 'utf8', input: 'not an address\n' });
      const refused = older(present);
      assert.deepEqual([refused.status, refused.stdout], [1, '']);
      assert.match(refused.stderr, /^This delete-customer\.sh is older than the server/u);
      assert.match(older(started('person')).stderr, /^That is not an email address\./u, 'a person’s account needs no cache folder');
    });

    await t.test('nothing changes before the name is typed and Google has answered', async () => {
      const found = await workspace('check', { ask: () => assert.fail('a check asks nothing') });
      assert.deepEqual([found.products, found.connections, found.leaving, found.staying], [['Shop'], ['adsense', 'google'], [north.email], [agency.email]]);
      assert.deepEqual([found.stored.files, found.stored.databases, found.kept.map(folder => folder.files)],
        [4 + MANY, { files: 2, bytes: 'north current database copynorth previous database copy'.length }, [1, 2]]);
      assert.match(said.at(-1), /\. Copies of its Cloudflare databases: 2 files, 55 bytes\./u);
      assert.equal(found.cached.files, 2);
      assert.match(said.at(-1), /^Calendar events and visitor numbers kept for its pages: 2 files, \d+ bytes\.$/mu);
      for (const action of ['check', 'delete']) {
        await assert.rejects(workspace(action, { databaseUrl: undefined }), /no DATABASE_URL\. Nothing was changed/u);
        await assert.rejects(workspace(action, { cache: undefined }), /older than the server[^.]*\. Use the script from the commit of the server's version\. Nothing was changed/u);
      }
      const theirs = path.join(reports, north.id), closing = [[reports, 0o600], [restored, 0o600], [theirs, 0], [theirs, 0o500], [path.join(theirs, 'shop'), 0]];
      for (const store of [cache, files]) {
        const blobs = readdirSync(store).map(folder => path.join(store, folder, 'blobs')).find(folder => existsSync(folder));
        closing.push([store, 0o600], [blobs, 0], [blobs, 0o500]);
      }
      for (const [folder, mode] of closing) for (const action of ['check', 'delete']) {
        chmodSync(folder, mode);
        try {
          await assert.rejects(workspace(action, { ask: () => assert.fail('asked although a folder cannot be opened') }),
            error => error instanceof DeleteRefused && /^The stored files could not be opened: EACCES[^\n]*\. Nothing was changed\.$/u.test(error.message), `${action} ${path.relative(root, folder)}`);
        } finally { chmodSync(folder, 0o700); }
      }
      assert.equal(cachedTexts().length, 5);
      assert.match(said.at(-1), /^Nothing was changed\.[\s\S]*customer-runtime\.json names it in workspaces, and[^.]*\. The app leaves the workspace out at its next start and puts South & Co in its place\./u);
      await assert.rejects(workspace('check', { workspaceId: randomUUID() }), /no workspace with that id/u);
      await assert.rejects(workspace('delete', { workspaceId: demo }), /This is the public demo[^.]*\.[^.]*\.json first\. Nothing was changed/u);
      await assert.rejects(workspace('delete', { ask: async () => south.name }), /Nothing was changed/u);
      await assert.rejects(workspace('delete', { fetchImpl: async () => { throw new Error('offline'); } }), /did not confirm the end of google of North & Co \(owner@north\.example\)\. No record or file was deleted\. Try again/u);
      await assert.rejects(workspace('delete', { credentialsKey: randomBytes(32).toString('base64') }), /No record or file was deleted/u);
      let calls = 0;
      await assert.rejects(person(agency.email, 'delete', { fetchImpl: async () => { if (calls++) throw new Error('offline'); return Response.json({}); } }),
        /end of adsense of South & Co \(agency@helpers\.example\)\. No record or file was deleted\. Google has already ended adsense of North & Co \(agency@helpers\.example\), so its collection has stopped/u);
      live.run(running(north));
      await assert.rejects(workspace('delete', { waitMinutes: 0 }), /Still running after 0 minutes: pull\. Nothing was deleted/u);
      live.run(finished);
      live.run(copying(north, "now() + interval '1 hour'"));
      await assert.rejects(workspace('delete', { waitMinutes: 0 }), /Still running after 0 minutes: a copy of a Cloudflare database\. Nothing was deleted/u);
      live.run(copying(north, "'epoch'"));
      // Nothing says whose a file in a folder without a rule is, also when a record of this workspace names it.
      const unruled = `new-kind/${south.id}/one.json`;
      for (const named of [false, true]) {
        await (named ? store(north, unruled, 'new kind') : bucket.put(unruled, 'new kind'));
        for (const action of ['check', 'delete']) await assert.rejects(workspace(action), /no rule for the stored files below new-kind\. Nothing was changed/u);
      }
      live.run(`SET session_replication_role = replica; DELETE FROM noticeos.archive_objects WHERE object_key = '${unruled}';`);
      await bucket.delete(unruled);
      assert.deepEqual(await everything(), start);
      assert.deepEqual([cancelled, deletedOn(deleted, north.id)], [[], null]);
      // All older files are one customer's when no other customer has any.
      assert.equal((await reportFiles({ files, workspaceId: north.id, older: { all: true, named: [] }, commit: false })).files, 5 + MANY);
    });

    await t.test('files stay while a job of another customer runs', async () => {
      live.run(running(south));
      await assert.rejects(workspace('delete', { waitMinutes: 0 }), /Still running after 0 minutes: pull\. Run the same command again/u);
      live.run(finished);
      assert.deepEqual(await contents(), start.contents);
    });

    await t.test('the cache is left alone while a reading of any customer is under way', async () => {
      const wait = () => noReadingUnderWay(live, { minutes: 0, pause: 50, say: line => said.push(line), refuse: message => { throw new Error(message); } });
      await wait();
      held.set('south slow reading', Promise.withResolvers());
      const slow = reading(south, 'ga4/v2', 'south slow reading', 'slow');
      await fetching(south);
      await assert.rejects(wait(), /still fetching calendar events or visitor numbers after 0 minutes\. Run the same command again/u);
      held.get('south slow reading').resolve();
      assert.deepEqual(await slow, { value: 'south slow reading', asked: true });
      // A reading that was fetched before its time keeps its lease until its cooldown ends. It is finished all the same.
      assert.notEqual(live.sql(`SELECT count(*) AS leases FROM noticeos.integration_leases WHERE workspace_id='${south.id}' AND expires_at > now()`)[0].leases, '0');
      await wait();
      start.rows = dump().sort();
    });

    await t.test('an interrupted deletion is finished by the same command, and a reading that outlives its lease is deleted too', async () => {
      // A page of the customer that still waits for its calendar when the records are gone, and longer than its lease lasts.
      held.set('north last reading', Promise.withResolvers());
      const last = reading(north, 'calendar/v1', 'north last reading', 'last');
      await fetching(north);
      live.run(`UPDATE noticeos.integration_leases SET expires_at = now() - interval '1 second' WHERE workspace_id='${north.id}' AND lease_key LIKE 'calendar-read:%';`);
      const stopping = (stop, options) => assert.rejects(workspace('delete', { before: async step => { if (step === stop) throw new Error(`stopped at ${stop}`); }, ...options }), new RegExp(`stopped at ${stop}`, 'u'));
      for (const stop of ['report files', 'folders', 'records', 'late files']) {
        await stopping(stop);
        assert.deepEqual(live.sql(`SELECT status FROM noticeos.workspaces WHERE workspace_id='${north.id}'`), stop === 'late files' ? [] : [{ status: 'suspended' }]);
      }
      assert.deepEqual(new Set(cancelled.map(([, token]) => token)), new Set(['google of north']), 'the shared account stays connected at Google');
      assert.equal((await page(north, 'ga4/v2', 'north too late', 'too late')).status, 500);
      assert.ok(!asked.includes('north too late'), 'without the records no reading begins');
      // A file the app was still writing when the records went.
      await bucket.put(`workspaces/${north.id}/raw/late.json`, 'late');
      await assert.rejects(workspace('delete'), /something else/u, 'the name is gone, so the address is asked');
      const ask = async question => { assert.match(question, /address/u); return 'north'; };
      await stopping('cached readings', { ask });
      const theirs = `workspace_id='${south.id}' AND lease_key LIKE 'ga4-read:%'`, [{ ends }] = live.sql(`SELECT expires_at::text AS ends FROM noticeos.integration_leases WHERE ${theirs}`);
      live.run(`UPDATE noticeos.integration_leases SET expires_at = now() + interval '1 hour' WHERE ${theirs};`);
      await assert.rejects(workspace('delete', { ask, waitMinutes: 0 }), /still fetching calendar events or visitor numbers after 0 minutes/u);
      live.run(`UPDATE noticeos.integration_leases SET expires_at = '${ends}' WHERE ${theirs};`);
      // The calendar answers while the command waits, and later than a command that did not wait would end.
      await workspace('delete', { ask, longestReading: 5_000, say(line) { said.push(line); if (/ are gone\. Waiting 5 seconds, /u.test(line)) setTimeout(held.get('north last reading').resolve, 2_000); } });
      assert.deepEqual(await last, { value: 'north last reading', asked: true });
      assert.match(said.at(-1), new RegExp(`workspace ${north.id}, deleted 20`, 'u'));
    });

    await t.test('no row or file names the deleted customer, and every one of the other is the same', async () => {
      const now = await everything();
      assert.deepEqual(now.rows.filter(line => names(north, line) || line.includes(north.name)), start.rows.filter(line => line.includes('workspace_address_claims') && names(north, line)));
      const left = line => !names(north, line) && !line.includes(north.name);
      assert.deepEqual(now.rows.filter(left), start.rows.filter(left));
      assert.deepEqual(now.contents, Object.fromEntries(Object.entries(start.contents).filter(([key]) => key.includes(south.id) || key.includes('south'))));
      assert.deepEqual(now.folders, Object.fromEntries(Object.entries(start.folders).filter(([file]) => file.includes(south.id))));
      const stored = filesIn(files).filter(file => file.includes(`${path.sep}blobs${path.sep}`)).map(file => readFileSync(file, 'utf8'));
      assert.deepEqual(stored.sort(), [...Object.values(now.contents), 'south unfinished file', 'south unfinished database copy', ...Array(4).fill(`left behind of ${south.id}`)].sort());
      assert.deepEqual(live.sql(`SELECT email FROM noticeos_identity.auth_user ORDER BY 1`).map(row => row.email), [agency.email, south.email]);
    });

    await t.test('the cache holds nothing of the deleted customer, and the other one’s pages answer from it as before', async () => {
      assert.deepEqual(cachedTexts(), ['south calendar event', 'south live visitors', 'south similar key', 'south slow reading']);
      const again = [['calendar/v1'], ['ga4/v2'], [`calendar/v1/a${cacheOwner(north)}0`], ['ga4/v2', 'slow']];
      assert.deepEqual(await Promise.all(again.map(([namespace, version]) => reading(south, namespace, 'asked again', version))),
        ['south calendar event', 'south live visitors', 'south similar key', 'south slow reading'].map(value => ({ value, asked: false })));
    });

    await t.test('a person’s account goes, and their workspaces stay', async () => {
      const before = await everything();
      await assert.rejects(person(south.email), /only owner of South & Co\. Make another member an owner/u);
      await assert.rejects(person('nobody@example.com'), /no record of that address/u);
      await assert.rejects(person('not an address'), /not an email address/u);
      const answers = [agency.email, south.email];
      await assert.rejects(person('', 'delete', { ask: async () => answers.shift() }), /another address\. Nothing was changed/u);
      live.run(`UPDATE noticeos.annotations SET note='Ask ${agency.email.toUpperCase()}'; UPDATE noticeos.integration_connections SET account=NULL WHERE provider='google';`);
      const found = await person(agency.email.toUpperCase(), 'check');
      assert.deepEqual(found.signIns.map(row => [row.workspace, row.provider]), [[south.name, 'adsense']]);
      assert.deepEqual(found.mentioned, [{ subject: 'noticeos.annotations', workspace: south.name, changed: '1' }]);
      assert.deepEqual(found.unnamed, [{ provider: 'google', workspace: south.name }]);
      live.run(`UPDATE noticeos.annotations SET note='A note'; UPDATE noticeos.integration_connections SET account='${south.email}' WHERE provider='google';`);
      assert.deepEqual(await everything(), before);

      // A connection to something other than Google, and a past change, are shown and stay.
      live.run(`INSERT INTO noticeos.integration_connections (workspace_id,provider,scope,created_at,updated_at,account) VALUES ('${south.id}','example','shared',now(),now(),'${agency.email}');
        UPDATE noticeos.config_changes SET reason='${agency.email}' WHERE workspace_id='${south.id}';`);
      cancelled.length = 0;
      await person(agency.email);
      assert.deepEqual(cancelled.map(([, token]) => token), ['adsense of south']);
      assert.match(said.join('\n'), /Stays: 1 row of noticeos\.integration_connections in South & Co with this address in it\. Ask an owner there to change it\./u);
      assert.match(said.join('\n'), /Stays: 1 row of noticeos\.config_changes in South & Co with this address in it\. That is the record of past changes, which nobody edits\./u);
      assert.equal(live.sql('SELECT reason FROM noticeos.config_changes')[0].reason, agency.email);
      live.run("UPDATE noticeos.config_changes SET reason='A reason'");
      assert.deepEqual(live.sql(`DELETE FROM noticeos.integration_connections WHERE provider = 'example' RETURNING account`), [{ account: agency.email }]);
      const now = await everything(), theirs = line => line.includes(agency.id) || line.includes(agency.email);
      assert.deepEqual(now.rows.filter(theirs), []);
      const others = line => !theirs(line) && !/integration_connections|connection_secrets|auth_invitation/u.test(line);
      assert.deepEqual(now.rows.filter(others), before.rows.filter(others));
      assert.deepEqual(live.sql(`SELECT inviter_id, status FROM noticeos_identity.auth_invitation`), [{ inviter_id: south.owner, status: 'pending' }], 'an invitation they sent stays valid');
      assert.deepEqual(live.sql(`SELECT provider FROM noticeos.integration_connections`), [{ provider: 'google' }]);
      await assert.rejects(person(agency.email), /no record of that address/u);
    });

    await t.test('an owner can go once the workspace has another, and leaves no address behind', async () => {
      live.run(`INSERT INTO noticeos_identity.auth_user (id,name,email,email_verified) VALUES ('${agency.id}','Next','next@south.example',true);
        INSERT INTO noticeos_identity.auth_member (organization_id,user_id,role,created_at) VALUES ('${south.id}','${agency.id}','owner',now());`);
      await person(south.email);
      assert.deepEqual(dump().filter(line => line.includes(south.email)), []);
      assert.deepEqual(dump().filter(line => line.includes(south.owner)).map(line => line.split(' ')[2]), ['noticeos.workspace_mutation_audit']);
      assert.deepEqual(live.sql(`SELECT status FROM noticeos.workspaces WHERE workspace_id='${south.id}'`), [{ status: 'active' }]);
    });

    const west = customer('west');
    await t.test('older files of only the deleted customer take nothing from the one that stays', async () => {
      live.run(`INSERT INTO noticeos.workspaces (workspace_id,slug,display_name,status) VALUES ('${west.id}','${west.slug}','${west.name}','active');`);
      await databaseCopies(west);
      await reading(west, 'calendar/v1', 'west calendar event');
      await store(west, `workspaces/${west.id}/raw/ga4/shop/one.json`, 'west report');
      const theirs = Object.fromEntries(Object.entries(await contents()).filter(([key]) => key.includes(west.id)));
      assert.equal(Object.keys(theirs).length, 3);
      // Files from before workspaces had folders that no record names.
      for (const key of ['checkpoints/dataforseo/shop/one.json', 'signals/shop/one.json']) await bucket.put(key, 'south older file');
      await workspace('delete', { workspaceId: south.id, ask: async () => south.name });
      assert.deepEqual(await contents(), theirs);
      assert.deepEqual(cachedTexts(), ['west calendar event']);
      const finished = await west.finishUpload();
      assert.equal(await (await bucket.get(finished.key)).text(), 'west unfinished database copy', 'an upload of the one that stays goes on');
      assert.match(said.join('\n'), /Workspace: South & Co [\s\S]*Copies of its Cloudflare databases: 2 files, 55 bytes\./u);
      assert.deepEqual(live.sql('SELECT DISTINCT workspace_id FROM noticeos.integration_leases'), [{ workspace_id: west.id }]);
    });

    await t.test('the file store keeps no trace of a deleted customer', async () => {
      await host.dispose();
      host = null;
      const holding = who => filesIn(state).filter(file => readFileSync(file).includes(who.id)).length;
      assert.deepEqual([holding(north), holding(south), holding(west) > 0], [0, 0, true]);
      for (const [text, left] of [['north calendar event', 0], ['north last reading', 0], ['south live visitors', 0], ['west calendar event', 1]]) {
        assert.equal(filesIn(state).filter(file => readFileSync(file).includes(text)).length, left, text);
      }
    });
  } finally {
    await host?.dispose();
    cluster?.close();
    if (!existsSync(path.join(root, 'live/data/postmaster.pid'))) rmSync(root, { recursive: true, force: true });
  }
});
