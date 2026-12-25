import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { openWorkspaceServiceGrant } from '../packages/postgres/src/service-grant.mjs';
import { openWorkspaceStore } from '../packages/postgres/src/store.mjs';
import { createHostedJobRunner } from './hosted-job-runner.mjs';
import { findPostgres, LOOPBACK_HBA } from './postgres-dev.mjs';
import { applyMigrations, bootstrapWorkspace } from './postgres-migrate.mjs';
import { openOnLoopbackPort } from './postgres-test-cluster.mjs';
import { ALL_SCHEDULED_JOBS, jobRunName } from './scheduled-jobs.mjs';
import { REPO_ROOT } from './test-config-isolation.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';
import { skipWithoutPostgres } from './test/postgres-skip.mjs';

const SCRIPT = path.join(REPO_ROOT, 'deploy/cloud/restore.sh');

/** Runs the script's own database and JSON commands, on the test's Postgres. */
function fakeDocker(root, postgres, binaries) {
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
case "$1" in
  run) while [ "$1" != -e ]; do shift; done; exec '${process.execPath}' "$@";;
  exec) while [ "$#" -gt 0 ]; do
    case "$1" in psql|pg_restore) tool=$1; shift 2; exec '${binaries}'/$tool --host='${postgres.socketDir}' --port=${postgres.loopbackPort} "$@";; esac
    shift
  done;;
esac
`, { mode: 0o755 });
  return bin;
}

test('a copy loaded from a backup taken with sign-in on lists no run as still running', { timeout: 120_000 }, async t => {
  const root = testFixtureRoot('n-cloud-restore-');
  const tools = findPostgres();
  const runners = [];
  let postgres;
  try {
    postgres = await skipWithoutPostgres(t, () => openOnLoopbackPort(path.join(root, 'pg'), tools));
    if (!postgres) return;
    applyMigrations(postgres);
    // The new, empty installation, and the original beside it.
    const maintenance = postgres.onDatabase('postgres');
    maintenance.run('CREATE DATABASE noticeos TEMPLATE noticeos_dev OWNER noticeos_owner');
    bootstrapWorkspace(postgres.onDatabase('noticeos'), { slug: 'main', displayName: 'Empty' });
    const { workspaceId } = bootstrapWorkspace(postgres, { slug: 'original', displayName: 'Original' });
    const serviceId = randomUUID();
    postgres.run(`INSERT INTO noticeos_platform.workspace_service_grants(service_id,workspace_id,actions,expires_at)
      VALUES (:'service'::uuid,:'workspace'::uuid,ARRAY['workflows.run'],now()+interval '1 hour')`, { vars: { service: serviceId, workspace: workspaceId } });
    const appUrl = postgres.applicationLogin().url();
    const grantUrl = new URL(appUrl);
    grantUrl.username = 'noticeos_service_grant'; grantUrl.password = randomBytes(32).toString('hex');
    maintenance.run(`ALTER ROLE noticeos_service_grant LOGIN PASSWORD '${grantUrl.password}'`);
    appendFileSync(path.join(postgres.root, LOOPBACK_HBA), 'host all noticeos_service_grant 127.0.0.1/32 scram-sha-256\n');
    execFileSync(tools.pgCtl, ['reload', '-D', path.join(postgres.root, 'data')], { stdio: 'pipe' });
    const job = (lane, run) => {
      const runner = createHostedJobRunner({ workspaceId, serviceId, store: openWorkspaceStore(appUrl, { workspaceId }),
        grant: openWorkspaceServiceGrant({ connectionString: grantUrl.href, principalId: serviceId, workspaceId }),
        definitions: [{ key: lane, version: 'customer-v1', parseInput: value => value, diagnostics: false,
          steps: [{ key: lane, kind: 'effect', action: 'workflows.run', async run() { await run(); return { state: 'succeeded', summary: 'Done.' }; } }] }] });
      runners.push(runner);
      return occurrence => runner.run(lane, occurrence, {});
    };

    const set = path.join(root, 'set'), folder = path.join(root, 'installation');
    mkdirSync(path.join(set, 'recovery'), { recursive: true });
    mkdirSync(path.join(set, 'report-files/blobs'), { recursive: true });
    const report = path.join(set, 'report-files/blobs/report'), list = path.join(set, 'report-files.sha256');
    writeFileSync(report, 'saved report');
    const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex');
    writeFileSync(list, `${sha256(report)}  report-files/blobs/report\n`);
    const record = path.join(set, 'backup.json');
    writeFileSync(path.join(set, 'recovery/bootstrap.json'), JSON.stringify({ CREDENTIALS_KEY: 'original key', OPERATOR_TOKEN: 'original token' }));
    writeFileSync(path.join(set, 'recovery/resource-names.json'), '{"rawSignalsBucket":"original-bucket"}');

    // The dump runs inside the backup's own run, while another job is mid-way.
    let collecting, collected;
    const midway = new Promise(resolve => { collecting = resolve; });
    const collection = job('stripe', () => { collecting(); return new Promise(resolve => { collected = resolve; }); })('2026-01-02T03:00:00.000Z/workspace');
    await midway;
    const backup = await job('backup', () => {
      writeFileSync(record, JSON.stringify({ format: 'noticeos-backup-v1', startedAt: new Date().toISOString(), complete: true,
        reportFiles: { folder: 'report-files', files: 1, bytes: 12, list: { file: 'report-files.sha256', sha256: sha256(list) } } }));
      execFileSync(path.join(path.dirname(tools.psql), 'pg_dump'), [`--host=${postgres.socketDir}`, `--port=${postgres.loopbackPort}`,
        '--username=postgres', '--no-password', '--format=custom', `--file=${path.join(set, 'noticeos-database.dump')}`, 'noticeos_dev']);
    })(`manual/${randomUUID()}`);
    assert.equal(backup.state, 'succeeded');
    collected();
    assert.equal((await collection).state, 'succeeded');

    mkdirSync(path.join(folder, 'state/.wrangler/state/v3/r2'), { recursive: true });
    mkdirSync(path.join(folder, 'state/workers/ingest'), { recursive: true });
    mkdirSync(path.join(folder, 'state/installation'), { recursive: true });
    writeFileSync(path.join(folder, 'installation.env'), `COMPOSE_PROJECT_NAME="example"\nNOTICEOS_APP_IMAGE="example"\nNOTICEOS_APP_UID="${process.getuid()}"\n`);
    writeFileSync(path.join(folder, 'state/workers/ingest/.dev.secrets.json'), JSON.stringify({ CREDENTIALS_KEY: 'new key', OPERATOR_TOKEN: 'new token' }));
    const bin = fakeDocker(root, postgres, path.dirname(tools.psql));
    const restore = (...args) => spawnSync('sh', [SCRIPT, ...args], { encoding: 'utf8', cwd: REPO_ROOT, env: { PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: root } });
    // A changed or missing report file stops the restore before anything is touched.
    for (const damage of [() => writeFileSync(report, 'other report'), () => rmSync(report)]) {
      damage();
      const refused = restore('load', folder, set);
      assert.equal(refused.status, 1, refused.stdout);
      assert.match(refused.stderr, /Some report files are missing or differ/u);
      assert.equal(refused.stdout, '');
    }
    writeFileSync(report, 'saved report');
    // Finder adds this file when a person opens the folder on a Mac.
    writeFileSync(path.join(set, 'report-files/.DS_Store'), 'view settings');
    const restoredReport = path.join(folder, 'state/.wrangler/state/v3/r2/blobs/report');
    const restoredNames = path.join(folder, 'state/installation/resource-names.json');
    const loaded = restore('load', folder, set);
    assert.equal(loaded.status, 0, loaded.stderr);
    assert.equal(readFileSync(restoredReport, 'utf8'), 'saved report');
    assert.equal(existsSync(path.join(folder, 'state/.wrangler/state/v3/r2/.DS_Store')), false);
    assert.deepEqual(JSON.parse(readFileSync(restoredNames, 'utf8')), { rawSignalsBucket: 'original-bucket' });

    const copy = postgres.onDatabase('noticeos');
    const runs = database => database.sql(`SELECT o.lane, o.state, a.state AS attempt, a.finished_at >= a.started_at AS ended
      FROM noticeos.hosted_job_occurrences o JOIN noticeos.hosted_job_attempts a USING (workspace_id, lane, occurrence) ORDER BY 1`);
    assert.deepEqual(runs(postgres), [
      { lane: 'backup', state: 'succeeded', attempt: 'succeeded', ended: 't' },
      { lane: 'stripe', state: 'succeeded', attempt: 'succeeded', ended: 't' }]);
    assert.deepEqual(runs(copy), [
      { lane: 'backup', state: 'succeeded', attempt: 'succeeded', ended: 't' },
      { lane: 'stripe', state: 'uncertain', attempt: 'uncertain', ended: 't' }]);
    const feed = (database, lane) => database.sql(`SELECT r.job, r.outcome, r.detail, r.started_at, r.finished_at = a.finished_at AS ended
      FROM noticeos.job_runs r JOIN noticeos.hosted_job_attempts a USING (workspace_id, started_at) WHERE a.lane = '${lane}'`);
    assert.equal(feed(copy, 'backup').length, 1);
    assert.deepEqual(feed(copy, 'backup'), feed(postgres, 'backup'));
    // The job cut off mid-way has the line the app writes for an interrupted run, under the name the feed reads.
    const [{ started_at: started }] = feed(postgres, 'stripe');
    assert.deepEqual(feed(copy, 'stripe'), [{ job: jobRunName(ALL_SCHEDULED_JOBS.find(({ id }) => id === 'stripe')),
      outcome: 'failed', detail: 'hosted:uncertain', started_at: started, ended: 't' }]);
    assert.deepEqual(JSON.parse(readFileSync(path.join(folder, 'state/workers/ingest/.dev.secrets.json'), 'utf8')),
      { CREDENTIALS_KEY: 'original key', OPERATOR_TOKEN: 'new token' });

    const undone = restore('undo', folder);
    assert.equal(undone.status, 0, undone.stderr);
    assert.deepEqual(copy.sql('SELECT slug FROM noticeos.workspaces'), [{ slug: 'main' }]);
    assert.equal(existsSync(restoredReport), false);
    assert.equal(existsSync(restoredNames), false);

    // An offsite copy holds the same files as one archive. A set of an older version does too, without the list.
    rmSync(path.join(set, 'report-files/.DS_Store'));
    const archive = path.join(set, 'report-files.tar.gz'), saved = JSON.parse(readFileSync(record, 'utf8'));
    execFileSync('tar', ['-czf', archive, '-C', set, 'report-files'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
    rmSync(path.join(set, 'report-files'), { recursive: true });
    for (const kept of [{ list: saved.reportFiles.list }, {}]) {
      writeFileSync(record, JSON.stringify({ ...saved, reportFiles: { archive: 'report-files.tar.gz', files: 1, sha256: sha256(archive), ...kept } }));
      if (!kept.list) rmSync(list);
      const again = restore('load', folder, set);
      assert.equal(again.status, 0, again.stderr);
      assert.equal(readFileSync(restoredReport, 'utf8'), 'saved report');
      assert.equal(restore('undo', folder).status, 0);
    }
  } finally {
    await Promise.allSettled(runners.map(runner => runner.close()));
    postgres?.close();
    if (!existsSync(path.join(root, 'pg/data/postmaster.pid'))) rmSync(root, { recursive: true, force: true });
  }
});
