import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { MODEL_DIR, PROOF_WORKSPACES, PostgresUnavailable, inWorkspace, withDisposablePostgres } from './postgres-dev.mjs';
import { applyMigrations } from './postgres-migrate.mjs';

// Erase history on a throwaway database: noticeos.erase_removed_asset deletes
// the rows one removed asset recorded and no other row, in its own workspace
// only, and the guards that keep history still hold for everything else.

const [A, B] = PROOF_WORKSPACES;
const ERASED = A.site;
const KEPT = 'kept.example';

/** Tables whose asset rows Erase history keeps: the row itself, its icon and
 * the record of who changed it. */
const KEPT_TABLES = new Set(['assets', 'asset_icons', 'workspace_mutation_audit']);

/** A second product in workspace A with rows in the history tables, a
 * revenue entry and a notice; then A's first product is removed: archived,
 * with the saved asset list in force and naming only the second. */
const SECOND_PRODUCT = `
INSERT INTO noticeos.assets (workspace_id, asset_id, domain, display_name, status, sense_only, is_os)
VALUES (:'workspace_id', '${KEPT}', '${KEPT}', 'Kept', 'live', true, false);
INSERT INTO noticeos.pulses (workspace_id, asset_id, pulse_date, generated_at, envelope, capabilities)
VALUES (:'workspace_id', '${KEPT}', '2026-09-01', '2026-09-01T23:00:00Z', '{"asset":"x","metrics":{}}', '["pageviews"]');
INSERT INTO noticeos.flags (workspace_id, asset_id, pulse_id, fired_at, severity, kind, metric, message, rule_id, rule_inputs)
SELECT :'workspace_id', '${KEPT}', pulse_id, '2026-09-02T03:00:00Z', 'warn', 'anomaly', 'pageviews', 'fewer views', 'poisson-drop', '{}'
  FROM noticeos.pulses WHERE asset_id = '${KEPT}';
INSERT INTO noticeos.flag_evidence (workspace_id, flag_id, observed_at, severity, message, rule_inputs)
SELECT :'workspace_id', flag_id, '2026-09-03T03:00:00Z', 'warn', 'still fewer views', '{}' FROM noticeos.flags WHERE asset_id = '${KEPT}';
INSERT INTO noticeos.annotations (workspace_id, asset_id, at, kind, ref, note)
VALUES (:'workspace_id', '${KEPT}', '2026-09-01T12:00:00Z', 'deploy', 'def5678', 'kept deploy');
INSERT INTO noticeos.ledger_entries (workspace_id, kind, asset_id, period_month, family, amount_minor, currency, source, booking_state, external_id)
VALUES (:'workspace_id', 'revenue', '${KEPT}', '2026-08-01', 'ads', 777, 'USD', 'csv', 'estimated', 'csv:kept');
INSERT INTO noticeos.revenue_observations (workspace_id, asset_id, source, account_ref, revenue_date, amount_minor, currency, run_ref, recorded_at)
VALUES (:'workspace_id', '${KEPT}', 'mediavine-journey', 'mv-kept', '2026-09-02', 300, 'USD', 'mv-run-kept', '2026-09-03T05:00:00Z');
INSERT INTO noticeos.measurement_series (workspace_id, asset_id, integration, property_ref, time_zone, metric)
VALUES (:'workspace_id', '${KEPT}', 'ga4', 'properties/2', 'UTC', 'sessions');
INSERT INTO noticeos.signal_runs (workspace_id, run_id, asset_id, integration, credential_ref, property_ref, time_zone,
  started_at, finished_at, status, window_start, window_end, data_state, provisional_from, provider_rows, observation_count)
VALUES (:'workspace_id', 'run-kept', '${KEPT}', 'ga4', 'account-a', 'properties/2', 'UTC',
  '2026-09-05T00:00:00Z', '2026-09-05T00:00:05Z', 'success', '2026-08-08', '2026-09-04', 'final', NULL, 28, 1);
INSERT INTO noticeos.signal_observations (workspace_id, run_seq, series_id, observed_date, value)
SELECT :'workspace_id', r.run_seq, s.series_id, '2026-09-04', 80
  FROM noticeos.signal_runs r, noticeos.measurement_series s WHERE r.run_id = 'run-kept' AND s.asset_id = '${KEPT}';
INSERT INTO noticeos.notification_events (workspace_id, notification_type, source_kind, source_ref, occurrence, occurred_at, state, finished_at)
VALUES (:'workspace_id', 'daily-mediavine-revenue', 'asset', '${ERASED}', '2026-09-02', '2026-09-03T05:00:00Z', 'sent', '2026-09-03T05:00:01Z'),
       (:'workspace_id', 'daily-mediavine-revenue', 'asset', '${KEPT}', '2026-09-02', '2026-09-03T05:00:00Z', 'sent', '2026-09-03T05:00:01Z');
INSERT INTO noticeos.notification_events (workspace_id, notification_type, source_kind, source_ref, occurrence, occurred_at)
SELECT :'workspace_id', 'open-error', 'alert', flag_number::text, 'erase-proof', fired_at FROM noticeos.flags;
INSERT INTO noticeos.config_documents (workspace_id, document_key, body, version, updated_at, updated_by)
VALUES (:'workspace_id', 'integrations', '{"assets":{"${KEPT}":{}},"catalog":[]}', 1, '2026-09-01T00:00:00Z', 'config:seed');
UPDATE noticeos.assets SET status = 'retired' WHERE asset_id = '${ERASED}'`;

/** Every row of every operational table, read past row security as the
 * superuser: table name to the sorted JSON of its rows. */
const SNAPSHOT = `CREATE SCHEMA erase_proof;
CREATE FUNCTION erase_proof.rows() RETURNS TABLE (tbl text, body text) LANGUAGE plpgsql AS $$
DECLARE t text;
BEGIN
  FOR t IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'noticeos' AND c.relkind = 'r' ORDER BY c.relname LOOP
    RETURN QUERY EXECUTE format('SELECT %L::text, to_jsonb(x)::text FROM noticeos.%I x', t, t);
  END LOOP;
END $$;`;

function snapshot(dev) {
  const tables = new Map();
  for (const { tbl, body } of dev.sql('SELECT tbl, body FROM erase_proof.rows()')) {
    if (!tables.has(tbl)) tables.set(tbl, []);
    tables.get(tbl).push(body);
  }
  for (const rows of tables.values()) rows.sort();
  return tables;
}

/** The rows of `before` that `after` no longer holds, and the rows `after`
 * holds that `before` did not, per table, counting duplicates. */
function difference(before, after) {
  const removed = new Map();
  const added = new Map();
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    const left = [...(before.get(name) ?? [])];
    const right = [...(after.get(name) ?? [])];
    const counts = new Map();
    for (const row of right) counts.set(row, (counts.get(row) ?? 0) + 1);
    const gone = [];
    for (const row of left) {
      if (counts.get(row)) counts.set(row, counts.get(row) - 1);
      else gone.push(JSON.parse(row));
    }
    const fresh = [...counts].flatMap(([row, n]) => Array.from({ length: n }, () => JSON.parse(row)));
    if (gone.length) removed.set(name, gone);
    if (fresh.length) added.set(name, fresh);
  }
  return { removed, added };
}

const erase = (dev, workspace, asset) =>
  JSON.parse(inWorkspace(dev, workspace, null, { read: `SELECT noticeos.erase_removed_asset('${asset}')::text AS result` })[0].result);

const totals = (dev, workspace) =>
  inWorkspace(dev, workspace, null, {
    read: `SELECT asset_id, kind, currency, sum(amount_minor)::text AS total FROM noticeos.financial_ledger
            GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`,
  });

test('on a disposable Postgres: Erase history deletes only the removed asset\'s rows, and the history guards hold for every other row', async (t) => {
  try {
    await withDisposablePostgres(async (dev) => {
      applyMigrations(dev);
      const script = path.join(dev.socketDir, 'erase-fixture.sql');
      const lines = ['SET ROLE noticeos_owner;'];
      for (const { ws, slug, site } of PROOF_WORKSPACES) {
        lines.push(`\\set ws '${ws}'`, `\\set slug ${slug}`, `\\set site ${site}`, `\\i '${path.join(MODEL_DIR, 'tests', 'fixture.sql')}'`);
      }
      writeFileSync(script, [...lines, 'RESET ROLE;', ''].join('\n'));
      dev.psql(null, { file: script });
      inWorkspace(dev, A.ws, SECOND_PRODUCT, { role: 'owner' });
      dev.run(SNAPSHOT);

      // Only a removed asset of the caller's own workspace is erased.
      assert.deepEqual(erase(dev, A.ws, KEPT), { outcome: 'not_removed' }, 'a monitored product');
      inWorkspace(dev, A.ws, `UPDATE noticeos.assets SET status = 'retired' WHERE asset_id = '${KEPT}'`, { role: 'owner' });
      assert.deepEqual(erase(dev, A.ws, KEPT), { outcome: 'not_removed' }, 'an archived product the settings still name');
      inWorkspace(dev, A.ws, `UPDATE noticeos.assets SET status = 'live' WHERE asset_id = '${KEPT}'`, { role: 'owner' });
      assert.deepEqual(erase(dev, A.ws, `${A.slug}-os`), { outcome: 'system' });
      assert.deepEqual(erase(dev, A.ws, 'nothing.example'), { outcome: 'unknown_asset' });
      assert.deepEqual(erase(dev, A.ws, B.site), { outcome: 'unknown_asset' }, "another workspace's asset is not there to erase");
      assert.deepEqual(erase(dev, B.ws, ERASED), { outcome: 'unknown_asset' });
      assert.throws(() => dev.run(`BEGIN; SET LOCAL ROLE noticeos_app; SELECT noticeos.erase_removed_asset('${ERASED}'); COMMIT;`),
        /name a workspace first/);
      assert.throws(() => dev.run(`BEGIN; SET LOCAL ROLE noticeos_maint; SET LOCAL noticeos.workspace_id = '${A.ws}';
        SELECT noticeos.erase_removed_asset('${ERASED}'); COMMIT;`), /permission denied for function erase_removed_asset/);

      // Naming the asset outside the function opens no guard: the application
      // still holds no DELETE, maintenance still meets retention, and the owner
      // still meets the ledger; an entry never changes, even inside an erase.
      assert.throws(() => inWorkspace(dev, A.ws, `SET LOCAL noticeos.erasing_asset = '${ERASED}';
        DELETE FROM noticeos.ledger_entries WHERE asset_id = '${ERASED}'`), /permission denied for table ledger_entries/);
      assert.throws(() => dev.run(`BEGIN; SET LOCAL ROLE noticeos_maint; SET LOCAL noticeos.erasing_asset = '${ERASED}';
        DELETE FROM noticeos.hygiene_checks WHERE asset_id = '${ERASED}'; COMMIT;`), /inside the 13 months the store keeps/);
      assert.throws(() => inWorkspace(dev, A.ws, `DELETE FROM noticeos.ledger_entries WHERE asset_id = '${ERASED}'`, { role: 'owner' }),
        /entries are immutable/);
      assert.throws(() => inWorkspace(dev, A.ws, `SET LOCAL noticeos.erasing_asset = '${ERASED}';
        UPDATE noticeos.ledger_entries SET note = 'changed' WHERE asset_id = '${ERASED}'`, { role: 'owner' }), /entries are immutable/);

      const before = snapshot(dev);
      const totalsBefore = { a: totals(dev, A.ws), b: totals(dev, B.ws) };
      const result = erase(dev, A.ws, ERASED);
      const after = snapshot(dev);
      assert.equal(result.outcome, 'erased');
      const { removed, added } = difference(before, after);
      assert.deepEqual([...added.keys()], [], 'erasing adds and changes no row');

      // What went is exactly what the function counted, all of it workspace
      // A's and the erased asset's: its own asset_id, or a parent of its own.
      const counted = Object.fromEntries(Object.entries(result.deleted).filter(([, n]) => n > 0));
      assert.deepEqual(Object.fromEntries([...removed].map(([name, rows]) => [name, rows.length])), counted);
      const own = (name) => new Set((before.get(name) ?? []).map((row) => JSON.parse(row))
        .filter((row) => row.workspace_id === A.ws && row.asset_id === ERASED));
      const ids = (name, key) => new Set([...own(name)].map((row) => String(row[key])));
      const parents = {
        flag_evidence: ['flag_id', ids('flags', 'flag_id')],
        flag_tunes: ['flag_id', ids('flags', 'flag_id')],
        signal_observations: ['series_id', ids('measurement_series', 'series_id')],
        watch_window_readings: ['window_id', ids('watch_windows', 'window_id')],
        integration_capability_state: ['target_seq', ids('capability_targets', 'target_seq')],
        integration_health_events: ['target_seq', ids('capability_targets', 'target_seq')],
      };
      const flagNumbers = ids('flags', 'flag_number');
      for (const [name, rows] of removed) {
        for (const row of rows) {
          assert.equal(row.workspace_id, A.ws, `${name}: only workspace A's rows go`);
          if (name === 'notification_events') {
            assert.ok((row.source_kind === 'asset' && row.source_ref === ERASED)
              || (row.source_kind === 'alert' && flagNumbers.has(row.source_ref)), `${name}: only the erased asset's notices go`);
          } else if (name in parents) {
            const [key, owned] = parents[name];
            assert.ok(owned.has(String(row[key])), `${name}: only rows under the erased asset's own rows go`);
          } else {
            assert.equal(row.asset_id, ERASED, `${name}: only the erased asset's rows go`);
          }
        }
      }

      // Everything it recorded went, the guarded history included; its row,
      // its icon and the record of who changed it stay.
      for (const name of ['pulses', 'flags', 'flag_evidence', 'annotations', 'ledger_entries', 'revenue_observations', 'revenue_reads',
        'mediavine_daily', 'signal_runs', 'signal_observations', 'archive_runs', 'hygiene_checks', 'asset_insight_snapshots',
        'watch_window_readings', 'integration_health_events', 'notification_events']) {
        assert.ok(removed.has(name), `${name}: the fixture's row for the erased asset went`);
      }
      for (const [name, rows] of after) {
        if (KEPT_TABLES.has(name)) continue;
        const left = rows.map((row) => JSON.parse(row)).filter((row) => row.workspace_id === A.ws && row.asset_id === ERASED);
        assert.deepEqual(left, [], `${name}: nothing of the erased asset is left`);
      }
      for (const name of KEPT_TABLES) {
        if (own(name).size) assert.equal(removed.has(name), false, `${name}: kept`);
      }
      assert.ok(own('assets').size === 1 && !removed.has('assets'));

      // The portfolio totals without the erased asset are the same; its own are gone.
      const without = (rows) => rows.filter((row) => row.asset_id !== ERASED);
      assert.ok(totalsBefore.a.some((row) => row.asset_id === ERASED), 'the erased asset had a total to lose');
      assert.ok(totalsBefore.a.some((row) => row.asset_id === KEPT), 'and the kept one a total to keep');
      assert.deepEqual(totals(dev, A.ws), without(totalsBefore.a));
      assert.deepEqual(totals(dev, B.ws), totalsBefore.b);

      // A second erase finds nothing left.
      const again = erase(dev, A.ws, ERASED);
      assert.equal(again.outcome, 'erased');
      assert.deepEqual(Object.values(again.deleted).filter((n) => n > 0), []);
      assert.deepEqual(difference(after, snapshot(dev)).removed.size, 0);
    });
  } catch (error) {
    if (error instanceof PostgresUnavailable && process.env.NOTICEOS_REQUIRE_POSTGRES !== '1') {
      t.skip(error.message);
      return;
    }
    throw error;
  }
});
