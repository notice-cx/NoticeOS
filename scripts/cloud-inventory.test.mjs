import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { RESERVED_ADDRESSES, customerAddress } from './identity-protocol.mjs';
import { DEV_DATABASE, createWorkspace, findPostgres, withDisposablePostgres } from './postgres-dev.mjs';
import { applyMigrations } from './postgres-migrate.mjs';
import { REPO_ROOT } from './test-config-isolation.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';
import { skipWithoutPostgres } from './test/postgres-skip.mjs';

const SCRIPT = path.join(REPO_ROOT, 'deploy/cloud/inventory.sh');
const READS = [/^version /u, /^compose version /u, /^info /u, /^ps /u, /^inspect /u, /^image inspect /u, /^stats --no-stream /u, /^system df\b/u,
  /^exec -u postgres -e PGOPTIONS=-c default_transaction_read_only=on [^;]* psql .* -c SELECT /u];

/** Answers the script's Docker calls and keeps each one it made. With
 * `socketDir`, its database calls run on that throwaway Postgres instead. */
function fakeDocker(root, { slugs = [], socketDir = null }) {
  const bin = path.join(root, 'bin');
  const calls = path.join(root, 'calls');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
{ printf '%s' "$*" | tr '\\n' ' '; echo; } >> '${calls}'
case "$*" in
  ps*service=postgres*) echo example-postgres-1;;
  ps*) echo example-noticeos-1;;
${socketDir === null ? '' : `  exec*) export "$5"; shift 7; exec '${findPostgres().psql}' -h '${socketDir}' -U postgres "$@";;
`}  *'SELECT slug FROM'*) printf '%s\\n' ${slugs.join(' ')};;
  exec*) echo 1;;
esac
`, { mode: 0o755 });
  return { bin, calls: () => readFileSync(calls, 'utf8').trim().split('\n') };
}

const run = (bin, args) => spawnSync('sh', ['-s', '--', ...args], { input: readFileSync(SCRIPT), encoding: 'utf8',
  env: { PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: path.dirname(bin) } });

test('the server inventory lists a container without a health check and counts one it cannot read', () => {
  const root = testFixtureRoot('n-inventory-');
  try {
    const bin = path.join(root, 'bin');
    mkdirSync(bin);
    // Docker answers a template that reads published ports from the raw record,
    // where a part the container lacks is an error when named and empty through `index`.
    writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
case "$*" in
  'ps -a --format {{.Names}}') printf '%s\\n' example-app-1 example-redirect-1 example-gone-1;;
  inspect*example-app-1) echo '/example-app-1, running (healthy)';;
  inspect*.State.Health*example-redirect-1) echo 'map has no entry for key "Health"' >&2; exit 1;;
  inspect*example-redirect-1) echo '/example-redirect-1, running';;
  inspect*example-gone-1) echo 'no such object' >&2; exit 1;;
esac
`, { mode: 0o755 });
    const result = run(bin, ['server']);
    assert.equal(result.status, 0, result.stderr);
    const containers = /\nContainers\n([\s\S]*?)\nPorts already in use/u.exec(result.stdout)[1];
    assert.equal(containers, '  example-app-1, running (healthy)\n  example-redirect-1, running\n  NOT READ: container example-gone-1\n');
    const unread = result.stdout.match(/NOT READ/gu).length;
    assert.match(result.stdout, new RegExp(`could not be read: ${unread}\n`, 'u'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the move inventory only reads, keeps secrets out and judges each saved address as the app does', () => {
  const root = testFixtureRoot('n-inventory-');
  try {
    const folder = path.join(root, 'installation');
    const set = path.join(folder, 'state/.local/backups/2026-01-02-140900');
    mkdirSync(path.join(set, 'recovery'), { recursive: true });
    mkdirSync(path.join(folder, 'state/.local/backups/2026-01-03'));
    mkdirSync(path.join(folder, 'backup/profile'), { recursive: true });
    writeFileSync(path.join(folder, 'installation.env'), 'COMPOSE_PROJECT_NAME="example"\nTOWER_ALLOWED_HOSTS="secret-host.example.com"\n');
    writeFileSync(path.join(folder, 'backup/profile/host-backup.json'), JSON.stringify({ offsiteBackupDir: '/secret-folder', retention: { daily: 2, weekly: 1 } }));
    writeFileSync(path.join(set, 'backup.json'), JSON.stringify({ startedAt: '2026-01-02T03:00:00.000Z', complete: true, reportFiles: { files: 7 } }, null, 2));
    writeFileSync(path.join(set, 'noticeos-database.dump'), 'x'.repeat(1234));
    mkdirSync(path.join(set, 'report-files'));
    writeFileSync(path.join(set, 'report-files/report'), 'x'.repeat(20_000));
    writeFileSync(path.join(set, 'recovery/bootstrap.json'), '{"CREDENTIALS_KEY":"secret-key"}');
    // An earlier set of the same day, and an incomplete retry after it.
    for (const [name, complete] of [['2026-01-02', true], ['2026-01-02-incomplete-4be8d33b-5b41-4f66-a034-4aa7eee12495', false]]) {
      mkdirSync(path.join(folder, 'state/.local/backups', name));
      writeFileSync(path.join(folder, 'state/.local/backups', name, 'backup.json'), JSON.stringify({ complete }, null, 2));
    }
    const docker = fakeDocker(root, { slugs: ['main', 'demo', 'acme-sites', '-acme', ...RESERVED_ADDRESSES] });

    const installation = run(docker.bin, ['installation', folder]);
    assert.equal(installation.status, 0, installation.stderr);
    assert.doesNotMatch(installation.stdout, /secret-/u);
    assert.match(installation.stdout, /Dated backups kept +3, 2 of them complete\n/u);
    assert.match(installation.stdout, /Newest complete backup +2026-01-02-140900\n/u);
    assert.match(installation.stdout, /database copy \(P\) +1234 /u);
    const reports = Number(/report files copy \(R\) +(\d+) /u.exec(installation.stdout)?.[1]);
    assert.ok(reports >= 20_000 && reports < 60_000, `${reports} bytes on disk`);
    assert.match(installation.stdout, /report files counted +7\n/u);
    assert.match(installation.stdout, /daily:2,weekly:1\n/u);
    const verdicts = [...installation.stdout.matchAll(/Saved address: (\S+) +(usable|not usable)/gu)];
    assert.equal(verdicts.length, 4 + RESERVED_ADDRESSES.size);
    for (const [, slug, verdict] of verdicts) assert.equal(verdict === 'usable', customerAddress(slug), slug);

    // The last run's report counts the offsite folders that stay, and names them.
    const lastRun = left => {
      writeFileSync(path.join(folder, 'state/.local/backup-report.json'), JSON.stringify({ finishedAt: '2026-01-03T04:01:00.000Z', ok: true,
        ...(left ? { offsiteLeftovers: { ...left, names: ['secret-name'] } } : {}), stages: { postgres: { label: 'Postgres', status: 'completed' } } }, null, 2));
      const { stdout } = run(docker.bin, ['installation', folder]);
      assert.doesNotMatch(stdout, /secret-/u);
      assert.match(stdout, /Last run by part +postgres completed\n/u);
      return /Offsite folders that no cleanup removes +(.*)\n/u.exec(stdout)?.[1];
    };
    assert.equal(lastRun({ folders: 2, unreadable: 1, oldest: '2025-12-01' }), '2, 1 of them not readable, oldest known date 2025-12-01');
    assert.equal(lastRun({ folders: 1, unreadable: 0, oldest: null }), '1, 0 of them not readable, oldest known date none');
    assert.equal(lastRun(), undefined);

    for (const args of [['server'], ['tables', folder]]) {
      const result = run(docker.bin, args);
      assert.equal(result.status, 0, result.stderr);
    }
    for (const call of docker.calls()) assert.ok(READS.some(read => read.test(`${call} `)), `Not a known read: ${call}`);
    assert.equal(run(docker.bin, ['installation', path.join(root, 'missing')]).status, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the move inventory counts the sites each source collected in the last 8 days, whatever their settings say', async t => {
  const root = testFixtureRoot('n-inventory-');
  try {
    await skipWithoutPostgres(t, () => withDisposablePostgres(async db => {
      applyMigrations(db);
      const [one, two] = ['one', 'two'].map(slug => createWorkspace(db, { slug }));
      for (const workspace of [one, two]) {
        db.run(`INSERT INTO noticeos.assets(workspace_id,asset_id,display_name,status,list_position)
            SELECT :'workspace'::uuid,'site-'||n,'Site '||n,'live',n FROM generate_series(1,6) n;
          INSERT INTO noticeos.config_documents(workspace_id,document_key,version,body,updated_at,updated_by)
            SELECT :'workspace'::uuid,'integrations',1,jsonb_build_object('assets',jsonb_object_agg('site-'||n,
              jsonb_build_object('dataforseo',jsonb_build_object('status',CASE n WHEN 1 THEN 'live' ELSE 'needs-setup' END)))),now(),'fixture'
            FROM generate_series(1,6) n;
          INSERT INTO noticeos.archive_objects(workspace_id,object_key,content_sha256,object_bytes,first_stored_at)
            VALUES (:'workspace'::uuid,'raw/fixture.json.gz',repeat('a',64),1,now())`, { vars: { workspace } });
      }
      const report = (site, source, status, { age = '1 day', name = 'fixture', credential = 'fixture', workspace = one } = {}) =>
        db.run(`INSERT INTO noticeos.archive_runs(workspace_id,run_id,asset_id,integration,report,credential_ref,property_ref,report_date,
            requested_at,finished_at,status,data_state,schema_version,provider_rows,request_count,provider_truncated,object_seq,
            error_code,error_message,cost_state)
          SELECT workspace_id,gen_random_uuid(),'site-'||:'site',:'source',:'name',:'credential','fixture','2026-01-01',now()-:'age'::interval,
            now()-:'age'::interval,:'status','provider-final',1,0,1,false,CASE WHEN :'status'<>'error' THEN object_seq END,
            CASE :'status' WHEN 'error' THEN 'fixture' END,CASE :'status' WHEN 'error' THEN 'fixture' END,'unknown'
          FROM noticeos.archive_objects WHERE workspace_id=:'workspace'::uuid`,
        { vars: { site: String(site), source, status, age, name, credential, workspace } });

      for (const site of [1, 2, 3, 4, 5]) report(site, 'dataforseo', 'success');
      report(1, 'dataforseo', 'success', { name: 'second' });
      report(1, 'dataforseo', 'success', { workspace: two });
      report(1, 'posthog', 'unchanged', { age: '8 days -10 minutes' });
      report(2, 'posthog', 'success', { age: '8 days 10 minutes' });
      report(1, 'gsc', 'success', { age: '30 days' });
      report(1, 'ga4', 'success');
      report(1, 'ga4', 'error', { name: 'second' });
      report(2, 'ga4', 'error');
      report(1, 'clarity', 'error');
      // A failed product data read still saves this record of the attempt.
      report(1, 'product-data', 'error', { name: 'metrics' });
      report(1, 'product-data', 'success', { name: 'metrics-collection' });
      report(1, 'bing-webmaster', 'success', { credential: 'operator-export' });

      const folder = path.join(root, 'installation');
      mkdirSync(folder);
      writeFileSync(path.join(folder, 'installation.env'), 'COMPOSE_PROJECT_NAME="example"\n');
      db.sql(`CREATE DATABASE noticeos TEMPLATE ${DEV_DATABASE}`);
      const docker = fakeDocker(root, { socketDir: db.socketDir });
      const result = run(docker.bin, ['installation', folder]);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Values that could not be read: 0\n/u);
      assert.match(result.stdout, /Sources that are on, with sites +dataforseo 2\n/u);
      assert.match(result.stdout,
        /Collected in the last 8 days, with sites +clarity 0 \(1 failed\), dataforseo 6, ga4 1 \(1 failed\), posthog 1, product-data 0 \(1 failed\)\n/u);
    }));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
