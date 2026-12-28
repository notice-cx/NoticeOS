// The restore of one customer on real containers: the app in customer mode, two
// invented customers, and one of them working through the whole restore.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileDigest } from '../backup-archive.mjs';
import { REPORT_FILES, writeReportFilesList } from '../backup-report-files.mjs';
import { composeArchiveBucket } from '../../deploy/compose/customer-entry.mjs';
import { REPO_ROOT } from '../test-config-isolation.mjs';
import { Miniflare } from '../worker-entry-test-fixture.mjs';

export const FILES = 1000;
const FILE_BYTES = 20_000, SITES = 10, RUNS = 30, DAYS = 1000, READINGS = SITES * RUNS * DAYS;
export const reportKey = (who, index) => `workspaces/${who.id}/raw/ga4/${String(index).padStart(5, '0')}.json`;
export const reportText = (who, index) => `${who.name} ${index} `.padEnd(FILE_BYTES, 'x');
export const archiveHost = state => new Miniflare({ modules: true, script: 'export default {}', telemetry: { enabled: false },
  r2Buckets: { ARCHIVE: composeArchiveBucket(path.join(state, 'installation')) }, resourcePersistencePath: path.join(state, '.wrangler/state/v3') });

/** Run while the app is stopped: both customers' report files. */
export async function storeCustomerFiles({ state, customers }) {
  const host = archiveHost(state);
  try {
    const bucket = await host.getR2Bucket('ARCHIVE');
    for (const who of customers) for (let index = 0; index < FILES; index += 50) {
      await Promise.all(Array.from({ length: 50 }, (_, offset) => bucket.put(reportKey(who, index + offset), reportText(who, index + offset))));
    }
  } finally { await host.dispose(); }
}

const customerRecords = (who, site) => `
  INSERT INTO noticeos.assets (workspace_id,asset_id,display_name,domain,status,is_os,sense_only,created_at,updated_at)
    VALUES ('${who.id}','${site}','Shop','${site}.${who.name}.example','live',false,false,now(),now());
  INSERT INTO noticeos.annotations (workspace_id,asset_id,at,kind,note,created_at) VALUES ('${who.id}','${site}',now(),'deploy','Before the backup',now());
  INSERT INTO noticeos.archive_objects (workspace_id,object_key,content_sha256,object_bytes,first_stored_at)
    SELECT '${who.id}','workspaces/${who.id}/raw/ga4/' || lpad(i::text,5,'0') || '.json', repeat('a',64), ${FILE_BYTES}, now() FROM generate_series(0,${FILES - 1}) i;
  INSERT INTO noticeos.measurement_series (workspace_id,asset_id,integration,property_ref,time_zone,metric)
    SELECT '${who.id}','${site}',integration,'property ' || n,'UTC',metric FROM (SELECT integration, metric FROM noticeos_ref.metric_kinds LIMIT 1) k, generate_series(1,${SITES}) n;
  INSERT INTO noticeos.signal_runs (workspace_id,run_id,asset_id,integration,credential_ref,property_ref,time_zone,started_at,finished_at,status,window_start,window_end,data_state,provider_rows,observation_count)
    SELECT workspace_id, 'run ' || series_id || ' ' || d, asset_id, integration, 'fixture', property_ref, 'UTC', now(), now(), 'success', current_date - ${DAYS}, current_date - 1, 'final', ${DAYS}, ${DAYS}
      FROM noticeos.measurement_series, generate_series(1,${RUNS}) d WHERE workspace_id='${who.id}';
  SET session_replication_role = replica;
  INSERT INTO noticeos.signal_observations (workspace_id,run_seq,series_id,observed_date,value)
    SELECT workspace_id, run_seq, series_id, current_date - d, d FROM noticeos.measurement_series
      JOIN noticeos.signal_runs USING (workspace_id,asset_id,integration,property_ref), generate_series(1,${DAYS}) d WHERE workspace_id='${who.id}';
  SET session_replication_role = origin;`;

/** South is enrolled while the app runs, as a new customer is, and both get the same records. */
export function enrollCustomers(sql, { north, south, site }) {
  return sql(`INSERT INTO noticeos.workspaces (workspace_id,slug,display_name,status) VALUES ('${south.id}','south','South','active');
    INSERT INTO noticeos_identity.auth_organization (id,name,slug,created_at) VALUES ('${south.id}','South','south',now());
    INSERT INTO noticeos_identity.auth_user (id,email,name,email_verified) VALUES ('${south.user}','${south.email}','South owner',true);
    INSERT INTO noticeos_identity.auth_member (organization_id,user_id,role,created_at) VALUES ('${south.id}','${south.user}','owner',now());
    INSERT INTO noticeos_platform.workspace_service_grants (service_id,workspace_id,actions,expires_at) VALUES ('${randomUUID()}','${south.id}',ARRAY['workflows.run'],now() + interval '1 hour');
    INSERT INTO noticeos.config_documents (workspace_id,document_key,body,version,updated_at,updated_by)
      SELECT '${south.id}',document_key,body,1,now(),'fixture' FROM noticeos.config_documents WHERE workspace_id='${north.id}';
    ${customerRecords(north, site)}${customerRecords(south, site)}`);
}

export async function rehearse({ t, base, state, project, image, ownerSql, north, south, site, signIn, origin }) {
  const sql = async text => { const result = await ownerSql(text); assert.equal(result.code, 0, result.stderr); return result.stdout.trim(); };
  const value = async text => { const found = await sql(`COPY (${text}) TO STDOUT`); assert.ok(found, text); return found; };
  const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const postgres = `${project}-postgres-1`;
  await enrollCustomers(sql, { north, south, site });
  north.headers = await signIn(north.email, north.id);
  south.headers = await signIn(south.email, south.id);
  const read = who => fetch(`${origin}/api/assets/${site}`, { headers: who.headers, signal: AbortSignal.timeout(20_000) }).then(async response => { await response.arrayBuffer(); return response.status; });
  const note = (who, text) => fetch(`${origin}/api/assets/${site}/annotations`, { method: 'POST', signal: AbortSignal.timeout(20_000),
    headers: { origin, 'content-type': 'application/json', ...who.headers }, body: JSON.stringify({ kind: 'external', at: new Date().toISOString(), note: text }) }).then(response => response.status);
  assert.deepEqual([await read(north), await read(south)], [200, 200]);

  // The set as the nightly backup writes it, without the parts this restore does not read.
  const set = path.join(base, 'backup-set'), files = path.join(set, REPORT_FILES), store = path.join(state, '.wrangler/state/v3/r2');
  fs.mkdirSync(set, { mode: 0o700 });
  const startedAt = new Date().toISOString(), dumped = performance.now();
  docker('exec', '-u', 'postgres', postgres, 'pg_dump', '--host=/var/run/postgresql', '--username=postgres', '--format=custom', '--file=/tmp/set.dump', 'noticeos');
  docker('cp', `${postgres}:/tmp/set.dump`, path.join(set, 'noticeos-database.dump'));
  docker('run', '--rm', '--network', 'none', '--user', `${process.getuid()}:${process.getgid()}`, '-v', `${store}:/files`, '-v', `${set}:/set`, '--entrypoint', 'sh', image, '-c',
    'cp -R /files /set/report-files && find /set/report-files -name "*.sqlite*" -delete && cd /files && find . -name "*.sqlite" | while read -r db; do sqlite3 "file:$db?mode=rw" ".timeout 5000" ".backup /set/report-files/$db"; done');
  const kept = new Map();
  for (const entry of fs.readdirSync(files, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) kept.set(path.relative(files, path.join(entry.parentPath, entry.name)), await fileDigest(path.join(entry.parentPath, entry.name)));
  }
  fs.writeFileSync(path.join(set, 'backup.json'), JSON.stringify({ format: 'noticeos-backup-v1', startedAt, complete: true,
    reportFiles: { folder: REPORT_FILES, ...await writeReportFilesList(set, kept) } }));
  const backupSeconds = (performance.now() - dumped) / 1000;

  // After the backup: North loses a site's readings, a note and report files, and signs a helper out for good.
  const helper = randomUUID();
  await sql(`SET session_replication_role = replica; DELETE FROM noticeos.signal_observations WHERE workspace_id='${north.id}';
    UPDATE noticeos.annotations SET note='Damaged' WHERE workspace_id='${north.id}'; SET session_replication_role = origin;
    INSERT INTO noticeos_platform.workspace_service_grants (service_id,workspace_id,actions,expires_at,revoked_at) VALUES ('${helper}','${north.id}',ARRAY['tasks.write'],now() + interval '1 hour',now());`);
  docker('run', '--rm', '--network', 'none', '--user', `${process.getuid()}:${process.getgid()}`, '-v', `${store}:/files`, '--entrypoint', 'sh', image, '-c',
    `for db in /files/miniflare-R2BucketObject/*.sqlite; do case "$db" in */metadata.sqlite) ;; *) sqlite3 "$db" ".timeout 5000" "DELETE FROM _mf_objects WHERE key LIKE 'workspaces/${north.id}/raw/%' AND CAST(substr(key,-10,5) AS integer) < 100;";; esac; done`);
  assert.equal(await note(south, 'After the backup'), 201);
  const southRows = async () => value(`SELECT count(*) || ' ' || sum(value) FROM noticeos.signal_observations WHERE workspace_id='${south.id}'`);
  const southBefore = await southRows();

  const folder = path.join(base, 'server');
  fs.mkdirSync(folder, { mode: 0o700 });
  fs.symlinkSync(state, path.join(folder, 'state'));
  fs.writeFileSync(path.join(folder, 'installation.env'), `COMPOSE_PROJECT_NAME="${project}"\nNOTICEOS_APP_IMAGE="${image}"\nNOTICEOS_APP_UID="${process.getuid()}"\n`);
  const command = (...args) => new Promise(resolve => {
    const started = performance.now();
    execFile('sh', [path.join(REPO_ROOT, 'deploy/cloud/restore-workspace.sh'), args[0], folder, north.id, ...args.slice(1)], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr, seconds: (performance.now() - started) / 1000 }));
  });
  // South keeps writing and reading through the app for as long as the restore takes.
  let working = true, closedAt, openedAt;
  const seen = { writes: 0, slowest: 0, refused: [], north: new Set() };
  const southWorks = (async () => {
    while (working) {
      const started = performance.now();
      const status = await note(south, `During ${seen.writes}`);
      seen.slowest = Math.max(seen.slowest, performance.now() - started);
      if (status === 201) seen.writes++; else seen.refused.push(status);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  })();
  const northLooks = (async () => {
    while (working) {
      const status = await read(north);
      seen.north.add(status);
      if (status !== 200) closedAt ??= performance.now();
      else if (closedAt) openedAt ??= performance.now();
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  })();
  try {
    const checked = await command('check', set);
    assert.equal(checked.code, 0, checked.stderr);
    assert.match(checked.stdout, /^Nothing was changed\./u);
    assert.deepEqual([...seen.north], [200], 'a check closes nothing');
    const applied = await command('apply', set);
    assert.equal(applied.code, 0, applied.stderr);
    const opened = await command('open');
    assert.equal(opened.code, 0, opened.stderr);
    await new Promise(resolve => setTimeout(resolve, 1000));
    working = false;
    await Promise.all([southWorks, northLooks]);
    t.diagnostic(applied.stdout.trim());
    t.diagnostic(JSON.stringify({ customers: 2, readingsEach: READINGS, filesEach: FILES, fileBytes: FILE_BYTES, setBytes: fs.readdirSync(set).reduce((sum, file) => sum + fs.statSync(path.join(set, file)).size, 0),
      backupSeconds, checkSeconds: checked.seconds, applySeconds: applied.seconds, openSeconds: opened.seconds, northClosedSeconds: (openedAt - closedAt) / 1000,
      southWrites: seen.writes, southSlowestMs: Math.round(seen.slowest) }));
  } finally { working = false; await Promise.allSettled([southWorks, northLooks]); }

  assert.deepEqual(seen.refused, [], 'every write of the other customer succeeded');
  assert.equal(await value(`SELECT count(*) FROM noticeos.annotations WHERE workspace_id='${south.id}' AND note LIKE 'During %'`), String(seen.writes));
  assert.equal(await southRows(), southBefore);
  assert.equal(await value(`SELECT count(*) FROM noticeos.signal_observations WHERE workspace_id='${north.id}'`), String(READINGS));
  assert.equal(await value(`SELECT note FROM noticeos.annotations WHERE workspace_id='${north.id}'`), 'Before the backup');
  assert.equal(await value(`SELECT revoked_at IS NOT NULL FROM noticeos_platform.workspace_service_grants WHERE service_id='${helper}'`), 't');
  assert.deepEqual([...seen.north].filter(status => status !== 200).length, 1, 'the closed workspace answers one way');
  assert.equal(await read(north), 200, 'the same sign-in works again');
  assert.equal(docker('ps', '--all', '--filter', `name=${project}-restore`, '--quiet').trim(), '', 'the separate Postgres is gone');
  assert.equal(docker('volume', 'ls', '--filter', `name=${project}-restore-socket`, '--quiet').trim(), '');
  assert.equal(fs.statSync(path.join(folder, 'restored-workspaces', north.id, 'before')).mode & 0o777, 0o700);

  // The way back works after the workspace was opened, once the operator says that what came since may go.
  const refused = await command('undo');
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, /opened again at .+ Add --delete-since-open/u);
  assert.equal(await read(north), 200, 'a refused undo closes nothing');
  for (const args of [['undo', '--delete-since-open'], ['open']]) {
    const done = await command(...args);
    assert.equal(done.code, 0, done.stderr);
  }
  assert.equal(await value(`SELECT note FROM noticeos.annotations WHERE workspace_id='${north.id}'`), 'Damaged');
  assert.equal(await southRows(), southBefore);
  assert.equal(await read(north), 200);
}

/** Run once the app is stopped again: every report file is whole, except those North had lost, which the undo took away again. */
export async function verifyCustomerFiles({ state, customers: [north, south] }) {
  const host = archiveHost(state);
  try {
    const bucket = await host.getR2Bucket('ARCHIVE');
    for (const who of [north, south]) for (const index of [0, 42, 99, 100, FILES - 1]) {
      assert.equal(await (await bucket.get(reportKey(who, index)))?.text(), who === north && index < 100 ? undefined : reportText(who, index), `${who.name} ${index}`);
    }
  } finally { await host.dispose(); }
}
