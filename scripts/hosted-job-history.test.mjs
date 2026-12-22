import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { appendFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { findPostgres, LOOPBACK_HBA } from './postgres-dev.mjs';
import { openOnLoopbackPort } from './postgres-test-cluster.mjs';
import { skipWithoutPostgres } from './test/postgres-skip.mjs';
import { applyMigrations } from './postgres-migrate.mjs';
import { REPO_ROOT } from './test-config-isolation.mjs';
import { openWorkspaceStore } from '../packages/postgres/src/store.mjs';
import { openWorkspaceServiceGrant } from '../packages/postgres/src/service-grant.mjs';
import { createHostedJobRunner } from './hosted-job-runner.mjs';
import { ALL_SCHEDULED_JOBS, jobRunName } from './scheduled-jobs.mjs';
import { trackFixturePool } from './test-fixtures/postgres-pool.mjs';

const require = createRequire(path.join(REPO_ROOT, 'packages/postgres/package.json'));
const { Pool } = require('pg');
const DAY = 86_400_000;
// One site's day under the default customer schedule: lane and runs a day.
const SCHEDULE = [['site-counters', 96], ['counters', 24], ['freshness', 48], ['ga4-realtime', 72], ['mediavine', 72],
  ['stripe', 24], ['notifications', 24], ['hygiene', 1], ['signal-dumps', 8], ['pull', 1], ['backup', 1]];
const hex = value => createHash('sha256').update(value).digest('hex');
const named = (ms, subject = 'workspace') => `${new Date(ms).toISOString()}/${subject}`;
const feedName = lane => jobRunName(ALL_SCHEDULED_JOBS.find(job => job.id === lane));

test('a customer workspace keeps 30 days of job runs in full, failures for good, and one line per older job and day', { timeout: 120000 }, async t => {
  const tools = findPostgres();
  const root = mkdtempSync(path.join(os.tmpdir(), 'n-job-history-'));
  let owner, admin, closeAdmin; const runners = [], stores = [];
  try {
    owner = await skipWithoutPostgres(t, () => openOnLoopbackPort(path.join(root, 'pg'), tools)); if (!owner) return;
    applyMigrations(owner);
    admin = new Pool({ host: owner.socketDir, port: owner.loopbackPort, database: 'noticeos_dev', user: 'postgres', max: 2 });
    closeAdmin = trackFixturePool(admin);
    const appUrl = owner.applicationLogin().url();
    const password = randomBytes(32).toString('base64url');
    await admin.query('ALTER ROLE noticeos_service_grant LOGIN');
    await admin.query(`ALTER ROLE noticeos_service_grant PASSWORD '${password}'`);
    appendFileSync(path.join(owner.root, LOOPBACK_HBA), 'host all noticeos_service_grant 127.0.0.1/32 scram-sha-256\n');
    execFileSync(tools.pgCtl, ['reload', '-D', path.join(owner.root, 'data')], { stdio: 'pipe' });
    const serviceUrl = new URL(appUrl); serviceUrl.username = 'noticeos_service_grant'; serviceUrl.password = password;
    const workspaces = [randomUUID(), randomUUID()], services = workspaces.map(() => randomUUID());
    for (const [i, id] of workspaces.entries()) {
      await admin.query("INSERT INTO noticeos.workspaces(workspace_id,slug,display_name,status) VALUES($1,$2,$2,'active')", [id, `history-${i}`]);
      await admin.query("INSERT INTO noticeos.assets(workspace_id,asset_id,domain,display_name,status,list_position) VALUES($1,'example.test','example.test','Generated asset','live',1)", [id]);
      await admin.query("INSERT INTO noticeos_platform.workspace_service_grants(service_id,workspace_id,actions,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [services[i], id, ['workflows.run']]);
    }
    let effects = 0;
    const definition = (lane, fails) => ({ key: lane, version: 'customer-v1', parseInput: value => value, diagnostics: false,
      steps: [{ key: 'collect', kind: 'effect', action: 'workflows.run', async run() {
        effects++; if (fails) throw new Error('Synthetic failure.'); return { state: 'succeeded', summary: 'Collected.' };
      } }] });
    const runner = (index, lane, trimHistory = true, fails = false) => {
      const store = openWorkspaceStore(appUrl, { workspaceId: workspaces[index] }); stores.push(store);
      const r = createHostedJobRunner({ workspaceId: workspaces[index], serviceId: services[index],
        grant: openWorkspaceServiceGrant({ connectionString: serviceUrl.href, principalId: services[index], workspaceId: workspaces[index] }),
        store, definitions: [definition(lane, fails)], trimHistory }); runners.push(r); return r;
    };
    // Runs written the way the runner writes them, dated `ago` back.
    const history = async (index, lane, rows) => {
      const values = rows.map(({ at, state = 'succeeded', attempts = [state], subject = 'workspace', steps = 'succeeded' }) => ({
        occurrence: named(at, subject), state, attempts, at: new Date(at).toISOString(), steps }));
      await admin.query(`INSERT INTO noticeos.hosted_job_occurrences(workspace_id,lane,occurrence,service_id,definition_hash,input_hash,
          state,attempt,lease_id,lease_expires_at,steps,created_at,updated_at)
        SELECT $1::uuid,$2,r.occurrence,$3::uuid,$4,$5,r.state,cardinality(r.attempts),gen_random_uuid(),r.at+interval '1 minute',
          jsonb_build_object('collect',jsonb_build_object('state',r.steps,'summary','Collected.')),r.at,r.at+interval '1 minute'
        FROM jsonb_to_recordset($6::jsonb) AS r(occurrence text,state text,attempts text[],at timestamptz,steps text)`,
      [workspaces[index], lane, services[index], hex(`definition ${lane}`), hex('input'), JSON.stringify(values)]);
      await admin.query(`INSERT INTO noticeos.hosted_job_attempts(workspace_id,lane,occurrence,attempt,lease_id,state,started_at,finished_at)
        SELECT $1::uuid,$2,r.occurrence,a.n,gen_random_uuid(),a.state,r.at,r.at+interval '30 seconds'
        FROM jsonb_to_recordset($3::jsonb) AS r(occurrence text,attempts text[],at timestamptz), unnest(r.attempts) WITH ORDINALITY AS a(state,n)`,
      [workspaces[index], lane, JSON.stringify(values)]);
      await admin.query(`INSERT INTO noticeos.job_runs(workspace_id,job,started_at,finished_at,outcome,detail,recorded_at)
        SELECT $1::uuid,$2,r.at,r.at+interval '30 seconds',CASE WHEN r.state='succeeded' THEN 'ran' ELSE 'failed' END,'hosted:'||r.state,r.at
        FROM jsonb_to_recordset($3::jsonb) AS r(state text,at timestamptz)`, [workspaces[index], feedName(lane), JSON.stringify(values)]);
    };
    const one = async (sql, params) => (await admin.query(sql, params)).rows[0];
    const journal = async (index, lane, where = 'true', params = []) => Number((await one(`SELECT count(*) FROM noticeos.hosted_job_occurrences
      WHERE workspace_id=$1 AND lane=$2 AND ${where}`, [workspaces[index], lane, ...params])).count);
    // The table counts of everything outside the job history tables.
    const elsewhere = async () => (await admin.query(`SELECT c.relname, (xpath('/row/c/text()',
        query_to_xml(format('SELECT count(*) AS c FROM noticeos.%I', c.relname), false, true, '')))[1]::text AS rows
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='noticeos' AND c.relkind='r'
        AND c.relname NOT IN ('hosted_job_occurrences','hosted_job_attempts','hosted_job_days','job_runs') ORDER BY 1`)).rows;
    const now = Date.now();

    await t.test('after 60 days of the default schedule the clean-up leaves 30 days of runs and one line per older job and day', async () => {
      for (const [lane, perDay] of SCHEDULE) {
        const rows = [];
        for (let day = 60; day >= 1; day--) for (let i = 0; i < perDay; i++) rows.push({ at: now - day * DAY + Math.floor(i * DAY / perDay), subject: hex(`${lane} ${i}`) });
        await history(0, lane, rows);
      }
      // The other workspace's old runs, which no clean-up here may touch.
      await history(1, 'site-counters', Array.from({ length: 96 }, (_, i) => ({ at: now - 45 * DAY + i * 60_000 })));
      const charge = await one(`INSERT INTO noticeos.dataforseo_request_charges(workspace_id,asset_id,attempt_id,request_key,reserved_at,reserve_usd,provider_cost_usd)
        VALUES($1,'example.test',gen_random_uuid(),$2,now()-interval '45 days',0.5,0.25) RETURNING attempt_id`, [workspaces[0], hex('charge')]);
      const before = await elsewhere();
      const runsBefore = Number((await one('SELECT count(*) FROM noticeos.hosted_job_occurrences WHERE workspace_id=$1', [workspaces[0]])).count);
      const expected = SCHEDULE.reduce((sum, [, perDay]) => sum + 60 * perDay, 0);
      assert.equal(runsBefore, expected);

      // Each run removes at most one batch; the job's next runs clear the rest.
      const old = "state='succeeded' AND updated_at<now()-interval '30 days'";
      for (const [lane] of SCHEDULE) {
        for (let run = 0, left = Infinity; ;) {
          const r = runner(0, lane);
          assert.equal((await r.run(lane, named(now + run++ * 60_000), null)).state, 'succeeded');
          await r.close();
          const after = await journal(0, lane, old);
          if (after === 0 || after === left) break;
          left = after;
        }
      }
      const since = new Date(now).toISOString();
      for (const [lane, perDay] of SCHEDULE) {
        const generated = await journal(0, lane, 'created_at<$3::timestamptz', [since]);
        // 30 days in full, give or take the runs on the boundary while the test runs.
        assert.ok(generated >= 30 * perDay - 2 && generated <= 30 * perDay + 2, `${lane}: ${generated} runs kept of ${60 * perDay}`);
        assert.equal(await journal(0, lane, "updated_at<now()-interval '31 days'"), 0, `${lane}: no kept run is older than 30 days`);
        const lines = (await admin.query(`SELECT runs FROM noticeos.hosted_job_days WHERE workspace_id=$1 AND lane=$2`,
          [workspaces[0], lane])).rows;
        // Thirty days of runs started in 31 UTC days at most.
        assert.ok(lines.length >= 30 && lines.length <= 31, `${lane}: ${lines.length} day lines`);
        assert.equal(lines.reduce((sum, line) => sum + line.runs, 0) + generated, 60 * perDay,
          `${lane}: every removed run is counted on its day's line`);
      }
      const feed = Number((await one(`SELECT count(*) FROM noticeos.job_runs WHERE workspace_id=$1 AND started_at<now()-interval '31 days'`, [workspaces[0]])).count);
      assert.equal(feed, 0, 'feed rows older than 30 days left with their runs');
      assert.deepEqual(await elsewhere(), before, 'nothing outside the job history tables changed');
      assert.ok(await one('SELECT 1 FROM noticeos.dataforseo_request_charges WHERE attempt_id=$1', [charge.attempt_id]), 'a paid receipt stays');
      assert.equal(await journal(1, 'site-counters'), 96, "the other workspace's runs stay");
      assert.equal(Number((await one('SELECT count(*) FROM noticeos.job_runs WHERE workspace_id=$1', [workspaces[1]])).count), 96);
    });

    await t.test('a run that left cannot run again, and its effect is not called', async () => {
      const lane = 'stripe', gone = named(now - 50 * DAY, hex('stripe 0'));
      assert.equal(await journal(0, lane, 'occurrence=$3', [gone]), 0);
      const calls = effects;
      // The store refuses it, whether or not this runner cleans up.
      for (const trimHistory of [true, false]) {
        const r = runner(0, lane, trimHistory);
        await assert.rejects(r.run(lane, gone, null), { name: 'HostedJobRefused' });
        await r.close();
      }
      assert.equal(effects, calls, 'no effect ran for a removed run');
      assert.equal(await journal(0, lane, 'occurrence=$3', [gone]), 0);
    });

    await t.test('failed, uncertain and retried runs, a job\'s newest success and runs of a job that keeps everything stay at any age', async () => {
      const lane = 'clarity', old = now - 50 * DAY;
      await history(0, lane, [
        { at: old, state: 'exhausted', steps: 'failed' },
        { at: old + 60_000, state: 'uncertain', steps: 'failed' },
        { at: old + 120_000, attempts: ['retryable', 'succeeded'] },
      ]);
      await history(0, 'mercury', [{ at: old }]);
      await history(0, 'dataforseo', [{ at: old }, { at: old + DAY }]);
      // Mercury's next run fails, so its old run is still its newest success.
      for (const [job, trimHistory, fails] of [['clarity', true, false], ['mercury', true, true], ['dataforseo', false, false]]) {
        const r = runner(0, job, trimHistory, fails);
        await r.run(job, named(now + 3_600_000), null); await r.close();
      }
      const stays = await admin.query(`SELECT lane,state FROM noticeos.hosted_job_occurrences
        WHERE workspace_id=$1 AND created_at<now()-interval '40 days' ORDER BY lane,created_at`, [workspaces[0]]);
      assert.deepEqual(stays.rows.map(row => `${row.lane}:${row.state}`), [
        'clarity:exhausted', 'clarity:uncertain', 'clarity:succeeded',
        'dataforseo:succeeded', 'dataforseo:succeeded', 'mercury:succeeded',
      ]);
      const failedFeed = Number((await one(`SELECT count(*) FROM noticeos.job_runs WHERE workspace_id=$1 AND job=$2 AND outcome='failed'`, [workspaces[0], feedName('clarity')])).count);
      assert.equal(failedFeed, 2, 'failed feed rows stay');
    });

    await t.test('before migration 0044 is applied, a run still succeeds and nothing is removed', async () => {
      await admin.query('DROP FUNCTION noticeos.hosted_job_run_may_leave(uuid,text,text)');
      const r = runner(0, 'stripe');
      assert.equal((await r.run('stripe', named(now + 7_200_000), null)).state, 'succeeded');
      await r.close();
    });
  } finally {
    await Promise.all(runners.map(r => r.close()));
    await Promise.all(stores.map(s => s.close()));
    await closeAdmin?.(); owner?.close();
    assert.equal(existsSync(path.join(root, 'pg/data/postmaster.pid')), false);
    rmSync(root, { recursive: true, force: true }); assert.equal(existsSync(root), false);
  }
});
