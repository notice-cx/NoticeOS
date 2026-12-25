// Puts one workspace of a server back to a backup while every other workspace
// keeps running. deploy/cloud/restore-workspace.sh starts it with the two
// databases and the folders it needs; deploy/cloud/restore-one-customer.md is
// the operator's guide.
//
// The backup is read into a Postgres of its own first. Every change to the live
// database is one transaction, limited to one workspace id. What the workspace
// has now is saved beside it, so the same steps can undo a restore.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { Cron } from 'croner';
import { REPORT_FILES_ARCHIVE, REPORT_FILES_LIST } from './backup-report-files.mjs';
import { CUSTOMER_DATAFORSEO_JOBS } from './customer-collection-policy.mjs';
import { customerJobStep } from './customer-collection.mjs';
import { hostedJobDefinitionHash } from './hosted-job-definition.mjs';
import { checkedSession } from './postgres-dev.mjs';
import { applyMigrations } from './postgres-migrate.mjs';
import { findPsql } from './postgres-tools.mjs';
import { ALL_SCHEDULED_JOBS, scheduleFor, schedulesRefusal, scheduleTimezone } from './scheduled-jobs.mjs';
import { unsealCredential } from './sealed-credential.mjs';

export class RestoreRefused extends Error {}
const refuse = message => { throw new RestoreRefused(message); };

/** The workspace's own row goes back: the backup's rows replace today's. */
const BACKUP = 'backup';
/** A record of what happened: today's rows stay, and a row only the backup has comes back. */
const BOTH = 'both';
/** Decided or held now: today's rows stay, and the backup's are not read. */
const TODAY = 'today';

/** What a restore does with each table of schema `noticeos`. A table that is
 * missing here stops the restore. No other schema is ever written, so sign-in,
 * membership, invitations, service permissions and task projects stay as they are. */
export const RESTORE_TABLES = Object.freeze({
  // Whether the workspace is open, who may read outside services, and work in progress.
  workspaces: TODAY, integration_connections: TODAY, connection_secrets: TODAY, integration_leases: TODAY,
  hosted_scheduler_status: TODAY, task_snapshots: TODAY,
  // What ran, what was bought and archived, what was sent, who changed what, and links to tasks.
  hosted_job_occurrences: BOTH, hosted_job_attempts: BOTH, hosted_job_days: BOTH, job_runs: BOTH,
  dataforseo_request_charges: BOTH, research_log: BOTH, archive_objects: BOTH, archive_runs: BOTH,
  notification_events: BOTH, task_operation_receipts: BOTH, task_daily_counts: BOTH,
  analysis_workflows: BOTH, analysis_workflow_runs: BOTH, analysis_workflow_assignments: BOTH,
  config_changes: BOTH, workspace_mutation_audit: BOTH, person_preferences: BOTH, workspace_counters: BOTH,
  // The workspace's sites, settings, reports, readings and money records.
  assets: BACKUP, config_documents: BACKUP, asset_icons: BACKUP, annotations: BACKUP, item_dispositions: BACKUP,
  pulses: BACKUP, flags: BACKUP, flag_evidence: BACKUP, flag_tunes: BACKUP, alert_daily_counts: BACKUP,
  measurement_series: BACKUP, signal_runs: BACKUP, signal_observations: BACKUP, counter_readings: BACKUP,
  hygiene_checks: BACKUP, egress_checks: BACKUP, codebase_reports: BACKUP, reclamation_targets: BACKUP,
  asset_insight_snapshots: BACKUP, asset_insight_snapshot_moves: BACKUP, analytical_exports: BACKUP,
  watch_windows: BACKUP, watch_window_readings: BACKUP, portfolio_briefings: BACKUP,
  traffic_comparison_reports: BACKUP, realtime_traffic_readings: BACKUP, live_traffic_readings: BACKUP,
  revenue_observations: BACKUP, ledger_entries: BACKUP, mercury_readings: BACKUP, stripe_subscription_snapshots: BACKUP,
  mediavine_sites: BACKUP, mediavine_state: BACKUP, mediavine_runs: BACKUP, mediavine_daily: BACKUP,
  tempo_mpp_payments: BACKUP, tempo_mpp_sale_records: BACKUP, tempo_mpp_scans: BACKUP,
  capability_targets: BACKUP, integration_capability_state: BACKUP, integration_health_events: BACKUP,
  connection_daily_counts: BACKUP, connection_status_daily_counts: BACKUP,
});

/** The settings that say when jobs run and what may be spent stay as they are now. */
const SETTINGS_OF_TODAY = ['schedules', 'monthly_caps'];
const ROWS_FORMAT = 'noticeos-workspace-rows/1';
const RECORD_FORMAT = 'noticeos-workspace-restore/1';
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const MINUTE = 60_000;
/** What an undo leaves of the rows a restore added: they keep a paid collection from being bought again. */
const KEPT_BY_UNDO = ['hosted_job_occurrences', 'hosted_job_attempts', 'hosted_job_days', 'workspace_counters'];

const literal = value => value === null ? 'NULL' : `'${String(value).replaceAll("'", "''")}'`;
const name = value => /^[a-z_][a-z0-9_]*$/u.test(value) ? `"${value}"` : refuse(`Unexpected database name ${value}.`);
const list = columns => columns.map(name).join(', ');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function writeJson(file, value) {
  fs.writeFileSync(`${file}.next`, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(`${file}.next`, file);
}
function sha256(file) {
  const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(1 << 20), handle = fs.openSync(file, 'r');
  try { for (let read; (read = fs.readSync(handle, buffer, 0, buffer.length, null));) hash.update(buffer.subarray(0, read)); }
  finally { fs.closeSync(handle); }
  return hash.digest('hex');
}
function command(binary, args) {
  const result = spawnSync(binary, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`${path.basename(binary)} failed: ${(result.stderr || String(result.error ?? '')).trim().slice(-2000)}`);
  return result.stdout;
}

/** The tables, links and numbered columns of schema `noticeos`, as the database states them. */
export function describeDatabase(session) {
  const tables = Object.fromEntries(session.sql(`SELECT c.relname AS name, string_agg(a.attname, ' ' ORDER BY a.attnum) AS columns,
      string_agg(a.attname, ' ') FILTER (WHERE a.attidentity <> '') AS identity
    FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
   WHERE c.relnamespace = 'noticeos'::regnamespace AND c.relkind IN ('r', 'p') GROUP BY c.relname ORDER BY c.relname`)
    .map(row => [row.name, { columns: row.columns.split(' '), identity: row.identity?.split(' ') ?? [] }]));
  const undecided = Object.keys(tables).filter(table => !Object.hasOwn(RESTORE_TABLES, table));
  if (undecided.length) refuse(`This version cannot restore one workspace: it has no rule for ${undecided.join(', ')}.`);
  const links = session.sql(`SELECT c.relname AS child, p.relname AS parent, p.relnamespace::regnamespace::text AS schema,
      (SELECT string_agg(a.attname, ' ' ORDER BY k.n) FROM unnest(f.conkey) WITH ORDINALITY k(num, n)
         JOIN pg_attribute a ON a.attrelid = f.conrelid AND a.attnum = k.num) AS columns,
      (SELECT string_agg(a.attname, ' ' ORDER BY k.n) FROM unnest(f.confkey) WITH ORDINALITY k(num, n)
         JOIN pg_attribute a ON a.attrelid = f.confrelid AND a.attnum = k.num) AS keys
    FROM pg_constraint f JOIN pg_class c ON c.oid = f.conrelid JOIN pg_class p ON p.oid = f.confrelid
   WHERE f.contype = 'f' AND c.relnamespace = 'noticeos'::regnamespace ORDER BY 1, 2, 4`)
    .map(row => ({ ...row, columns: row.columns.split(' '), keys: row.keys.split(' ') }));
  const keys = Object.fromEntries(session.sql(`SELECT c.relname AS name, string_agg(a.attname, ' ' ORDER BY a.attnum) AS columns
    FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey)
   WHERE i.indisprimary AND c.relnamespace = 'noticeos'::regnamespace GROUP BY c.relname`).map(row => [row.name, row.columns.split(' ')]));
  return { tables, links, keys };
}

const versions = session => session.sql('SELECT version, sha256 FROM noticeos_migrations.applied ORDER BY version')
  .map(row => `${row.version} ${row.sha256}`);

/** Loads a backup's dump into the separate, empty Postgres of this restore, and
 * brings it to the version of this app, so a backup from before an update still serves. */
export function loadCopy(server, dump, psql) {
  server.file(new URL('../db/postgres/roles.sql', import.meta.url).pathname);
  server.run('CREATE DATABASE noticeos TEMPLATE template0 OWNER noticeos_owner');
  const copy = server.onDatabase('noticeos');
  command(path.join(path.dirname(psql), 'pg_restore'), [...copy.arguments, '--no-password', '--exit-on-error', dump]);
  copy.run('ANALYZE');
  return { copy, updated: applyMigrations(copy).applied };
}

/** Writes one workspace's rows of `tables` to `folder`, all as of one moment. */
export function saveRows(session, { workspaceId, folder, tables, database, takenAt }) {
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  session.run(['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;',
    ...tables.map(table => `\\copy (SELECT ${list(database.tables[table].columns)} FROM noticeos.${name(table)} WHERE workspace_id = '${workspaceId}') TO ${literal(path.join(folder, `${table}.rows`))}`),
    'COMMIT;', ''].join('\n'));
  const manifest = { format: ROWS_FORMAT, workspaceId, takenAt, versions: versions(session),
    tables: Object.fromEntries(tables.map(table => [table, sha256(path.join(folder, `${table}.rows`))])) };
  writeJson(path.join(folder, 'rows.json'), manifest);
  return manifest;
}

function readRows(folder, workspaceId) {
  const manifest = readJson(path.join(folder, 'rows.json'));
  if (manifest.format !== ROWS_FORMAT || manifest.workspaceId !== workspaceId) refuse('The saved rows belong to another workspace.');
  for (const [table, hash] of Object.entries(manifest.tables)) {
    if (sha256(path.join(folder, `${table}.rows`)) !== hash) refuse(`The saved rows of ${table} changed since they were written.`);
  }
  return manifest;
}

/** The times a paid collection was due after the backup and up to `now`, by the
 * schedule of either side. One with no record may have been bought all the same. */
export function paidTimesSince(takenAt, now, schedules) {
  const due = new Map();
  for (const overrides of schedules) for (const job of CUSTOMER_DATAFORSEO_JOBS) {
    const schedule = scheduleFor(ALL_SCHEDULED_JOBS.find(({ id }) => id === job), schedulesRefusal(overrides) ? {} : overrides, true);
    if (!schedule.enabled) continue;
    const cron = new Cron(schedule.cron, { timezone: scheduleTimezone(schedule), paused: true });
    for (let at = cron.nextRun(new Date(Date.parse(takenAt) - MINUTE)); at && at.getTime() <= now; at = cron.nextRun(at)) {
      due.set(`${job} ${at.toISOString()}`, { job, at: at.toISOString() });
    }
  }
  return [...due.values()];
}

/** The definition the scheduler reads as a paid collection with nothing left to buy. */
const finishedPaidRun = job => hostedJobDefinitionHash('customer-v1',
  [{ key: customerJobStep(job), kind: 'effect', action: 'workflows.run', terminalReportedFailure: true }]);

const settingsOf = (session, workspaceId) => {
  const text = session.text(`SELECT body::text FROM noticeos.config_documents WHERE workspace_id = '${workspaceId}' AND document_key = 'constants'`).trim();
  return text ? JSON.parse(text) : null;
};

/** What the change record says of each product, read as the cleanup after Erase
 * history reads it: erased since a time, and whether it stands erased or came back. */
const erasures = (session, workspaceId, since = '-infinity') => session.sql(`SELECT asset_id AS product, bool_or(event = 'asset.erase' AND recorded_at > ${literal(since)}::timestamptz)::int AS since,
    ((array_agg(event ORDER BY mutation_id DESC))[1] = 'asset.erase' AND bool_and(status = 'retired'))::int AS stands
  FROM noticeos.workspace_mutation_audit JOIN noticeos.assets USING (workspace_id, asset_id)
 WHERE workspace_id = '${workspaceId}' AND (event = 'asset.erase' OR event = 'asset.column' AND subject ->> 'column' = 'status')
 GROUP BY asset_id HAVING bool_or(event = 'asset.erase') ORDER BY 1`).map(row => ({ product: row.product, since: row.since === '1', stands: row.stands === '1' }));

/** The products whose history a side of the restore has: every one it lists that does not stand erased there. */
function productsWithHistory(session, workspaceId) {
  const erased = new Set(erasures(session, workspaceId).filter(row => row.stands).map(row => row.product));
  return session.sql(`SELECT asset_id FROM noticeos.assets WHERE workspace_id = '${workspaceId}' ORDER BY 1`).map(row => row.asset_id).filter(product => !erased.has(product));
}

/** The report files that the stored records of these products, or of no product, name. */
const namedFiles = (session, workspaceId, without = []) => {
  const kept = without.length ? `AND (asset_id IS NULL OR asset_id NOT IN (${without.map(literal).join(', ')}))` : '';
  return session.sql(`SELECT object_key AS key FROM noticeos.archive_objects WHERE workspace_id = '${workspaceId}'
      AND object_seq IN (SELECT object_seq FROM noticeos.archive_runs WHERE workspace_id = '${workspaceId}' ${kept})
    UNION SELECT object_key FROM noticeos.research_log WHERE workspace_id = '${workspaceId}' AND object_key IS NOT NULL ${kept}`).map(row => row.key);
};
/** A file from before each workspace had its own folder is stored under this copy's key. */
const legacyCopy = (workspaceId, key) => `workspaces/${workspaceId}/raw/legacy/${key}`;

/** The one transaction that changes the live database. Triggers are off in it,
 * because they number, notify and guard single edits; every link between tables
 * is checked by query before it ends, and keys and column rules stay in force.
 * An erase wins: the products in `erased` stay as Erase history left them, and
 * only those in `broughtBack` get their history back. An undo first takes away
 * the rows that the restore listed in `added`; `erasedAgain` are the products it
 * had brought back that stood erased before, `connected` its connections. */
export function restoreScript({ workspaceId, folder, manifest, database, constants, providers = [], due, erased = [], broughtBack = [], undo = null, transaction, added, commit }) {
  const own = `workspace_id = '${workspaceId}'`;
  const oneOf = values => `(${values.map(literal).join(', ')})`;
  const sql = ['BEGIN;', "SET LOCAL lock_timeout = '60s';",
    // Its number tells a later run whether this one was committed.
    ...(commit ? [`\\copy (SELECT pg_current_xact_id()) TO ${literal(transaction)}`] : []),
    `DO $$ DECLARE standing text; BEGIN
  SELECT status INTO standing FROM noticeos.workspaces WHERE ${own} FOR UPDATE;
  IF standing IS NULL THEN RAISE EXCEPTION 'This server has no such workspace.'; END IF;
  ${commit ? "IF standing = 'active' THEN RAISE EXCEPTION 'The workspace is open. Nothing was changed.'; END IF;" : ''}
END $$;`,
    'CREATE TEMP TABLE outcome (kind text, subject text, before bigint, saved bigint, after bigint) ON COMMIT DROP;'];
  const loaded = Object.keys(manifest.tables);
  for (const table of loaded) {
    sql.push(`CREATE TEMP TABLE ${name(table)} (LIKE noticeos.${name(table)}) ON COMMIT DROP;`,
      `\\copy pg_temp.${name(table)} (${list(database.tables[table].columns)}) FROM ${literal(path.join(folder, `${table}.rows`))}`,
      `DO $$ BEGIN IF EXISTS (SELECT FROM pg_temp.${name(table)} WHERE workspace_id <> '${workspaceId}') THEN RAISE EXCEPTION 'The saved rows belong to another workspace.'; END IF; END $$;`,
      `INSERT INTO outcome SELECT 'rows', '${table}', (SELECT count(*) FROM noticeos.${name(table)} WHERE ${own}), (SELECT count(*) FROM pg_temp.${name(table)});`);
  }
  const numbered = loaded.flatMap(table => database.tables[table].identity.map(column => [table, column]));
  sql.push(...numbered.map(([table, column]) => `DO $$ DECLARE issued bigint; BEGIN
  EXECUTE 'SELECT last_value FROM ' || pg_get_serial_sequence('noticeos.${table}', '${column}') INTO issued;
  IF (SELECT max(${name(column)}) FROM pg_temp.${name(table)}) > issued THEN RAISE EXCEPTION 'The backup of ${table} is not from this database.'; END IF;
END $$;`));

  // An erased product stays archived and out of the product list, whatever the saved rows say.
  sql.push(...erased.map(product => `UPDATE pg_temp.config_documents SET body = (body::jsonb #- ARRAY['assets', ${literal(product)}])::json WHERE document_key = 'integrations';`));
  if (erased.length) sql.push(`UPDATE pg_temp.assets SET status = 'retired' WHERE asset_id IN ${oneOf(erased)};`);
  // Settings: a document that differs gets the next version, so an open page cannot save over it.
  if (constants) sql.push(`UPDATE pg_temp.config_documents SET body = ${literal(JSON.stringify(constants))}::json WHERE document_key = 'constants';`);
  sql.push(`CREATE TEMP TABLE settings ON COMMIT DROP AS SELECT s.document_key, coalesce(t.version, 0) AS version_before,
    greatest(coalesce(t.version, 0), s.version, (SELECT max(c.version_after) FROM noticeos.config_changes c WHERE c.${own} AND c.document_key = s.document_key)) + 1 AS version_after
  FROM pg_temp.config_documents s LEFT JOIN noticeos.config_documents t ON t.${own} AND t.document_key = s.document_key
 WHERE t.body::jsonb IS DISTINCT FROM s.body::jsonb;`,
  'DELETE FROM pg_temp.config_documents s WHERE NOT EXISTS (SELECT FROM settings n WHERE n.document_key = s.document_key);',
  `UPDATE pg_temp.config_documents s SET version = n.version_after, updated_at = now(), updated_by = 'operator' FROM settings n WHERE n.document_key = s.document_key;`,
  // A message that was waiting at the time of the backup has been sent or dropped since.
  `UPDATE pg_temp.notification_events SET state = 'cancelled', finished_at = now(), lease_id = NULL, lease_until = NULL WHERE state = 'pending';`,
  // A run that today's database does not have: one already counted in a day line stays there, an open
  // one has ended, and a paid one is finished, so no part of it is bought again.
  `DELETE FROM pg_temp.hosted_job_occurrences s USING noticeos.hosted_job_days d
 WHERE d.${own} AND d.lane = s.lane AND d.due_through >= noticeos.hosted_job_due(s.occurrence);`,
  `DELETE FROM pg_temp.hosted_job_occurrences s USING noticeos.hosted_job_occurrences t WHERE t.${own} AND t.lane = s.lane AND t.occurrence = s.occurrence;`,
  `DELETE FROM pg_temp.hosted_job_attempts a WHERE NOT EXISTS (SELECT FROM pg_temp.hosted_job_occurrences s WHERE s.lane = a.lane AND s.occurrence = a.occurrence);`,
  `UPDATE pg_temp.hosted_job_occurrences SET state = CASE WHEN effect_step IS NOT NULL THEN 'uncertain' WHEN attempt >= 5 THEN 'exhausted' ELSE 'retryable' END WHERE state = 'running';`,
  ...CUSTOMER_DATAFORSEO_JOBS.map(job => `UPDATE pg_temp.hosted_job_occurrences SET definition_hash = '${finishedPaidRun(job)}',
    state = CASE WHEN state IN ('retryable', 'blocked') THEN 'uncertain' ELSE state END WHERE lane = '${job}';`),
  `UPDATE pg_temp.hosted_job_attempts a SET state = s.state, finished_at = greatest(a.started_at, ${literal(manifest.takenAt)}::timestamptz)
  FROM pg_temp.hosted_job_occurrences s WHERE s.lane = a.lane AND s.occurrence = a.occurrence AND a.finished_at IS NULL;`,
  `CREATE TEMP TABLE filed ON COMMIT DROP AS SELECT window_id, readback_bead, readback_posted_at FROM noticeos.watch_windows WHERE ${own} AND readback_bead IS NOT NULL;`,
  'SET LOCAL session_replication_role = replica;');

  sql.push('CREATE TEMP TABLE added (kind text, id jsonb) ON COMMIT DROP;');
  for (const table of loaded) {
    const target = `noticeos.${name(table)}`, columns = list(database.tables[table].columns);
    const insert = `INSERT INTO ${target} (${columns}) OVERRIDING SYSTEM VALUE SELECT ${columns} FROM pg_temp.${name(table)}`;
    if (table === 'config_documents') {
      sql.push(`DELETE FROM ${target} t USING settings n WHERE t.${own} AND t.document_key = n.document_key;`, `${insert};`);
    } else if (table === 'assets') {
      // A site added since the backup first gives up its place in the list, and its domain when the backup's site has it.
      sql.push(`UPDATE ${target} a SET list_position = n.place, domain = CASE WHEN EXISTS (SELECT FROM pg_temp.assets s WHERE s.domain = a.domain) THEN NULL ELSE a.domain END
  FROM (SELECT t.asset_id, row_number() OVER (ORDER BY t.list_position) + greatest(
      (SELECT max(last_number) FROM noticeos.workspace_counters WHERE ${own} AND counter = 'list_position'),
      (SELECT max(list_position) FROM pg_temp.assets), (SELECT max(list_position) FROM ${target} WHERE ${own})) AS place
    FROM ${target} t WHERE t.${own} AND NOT EXISTS (SELECT FROM pg_temp.assets s WHERE s.asset_id = t.asset_id)) n
 WHERE a.${own} AND a.asset_id = n.asset_id;`,
      `DELETE FROM ${target} a USING pg_temp.assets s WHERE a.${own} AND a.asset_id = s.asset_id;`, `${insert};`);
    } else if (table === 'workspace_counters') {
      sql.push(`${insert} ON CONFLICT (workspace_id, counter) DO UPDATE SET last_number = greatest(${target}.last_number, excluded.last_number);`);
    } else if (RESTORE_TABLES[table] === BACKUP) {
      sql.push(`DELETE FROM ${target} WHERE ${own};`, `${insert};`);
    } else if (undo || KEPT_BY_UNDO.includes(table)) sql.push(`${insert} ON CONFLICT DO NOTHING;`);
    else sql.push(`WITH put AS (${insert} ON CONFLICT DO NOTHING RETURNING ${list(database.keys[table])}) INSERT INTO added SELECT '${table}', to_jsonb(put) FROM put;`);
  }
  if (undo) {
    // What the restore added goes again, children first. A row that a later one names has to stay.
    const passes = loaded.filter(table => RESTORE_TABLES[table] === BOTH && !KEPT_BY_UNDO.includes(table)).map(table => {
      const named = database.links.filter(link => link.parent === table && link.schema === 'noticeos').map(link =>
        `AND NOT EXISTS (SELECT FROM noticeos.${name(link.child)} c WHERE ${link.columns.map((column, at) => `c.${name(column)} = t.${name(link.keys[at])}`).join(' AND ')})`);
      return `DELETE FROM noticeos.${name(table)} t USING pg_temp.added a WHERE t.${own} AND a.kind = '${table}'
    AND ${database.keys[table].map(column => `t.${name(column)}::text = a.id ->> '${column}'`).join(' AND ')} ${named.join(' ')};
    GET DIAGNOSTICS n = ROW_COUNT; gone := gone + n;`;
    });
    sql.push(`\\copy pg_temp.added FROM ${literal(added)}`,
      `DO $$ DECLARE n bigint; gone bigint; BEGIN LOOP gone := 0; ${passes.join('\n    ')} EXIT WHEN gone = 0; END LOOP; END $$;`);
    if (undo.connected.length) sql.push(...['connection_secrets', 'integration_connections'].map(table =>
      `DELETE FROM noticeos.${table} WHERE ${own} AND connection_id IN ${oneOf(undo.connected)};`));
  }
  // The one delete of a product's history runs last, on whatever of it these rows returned.
  if (erased.length) sql.push(`DO $$ DECLARE product text; BEGIN
  PERFORM set_config('noticeos.workspace_id', '${workspaceId}', true);
  FOREACH product IN ARRAY ARRAY[${erased.map(literal).join(', ')}] LOOP
    IF noticeos.erase_removed_asset(product) ->> 'outcome' <> 'erased' THEN RAISE EXCEPTION 'The erased history of % would come back. Nothing was changed.', product; END IF;
  END LOOP; END $$;`);

  // A follow-up task filed since the backup stays linked, so it is not filed twice.
  sql.push(`UPDATE noticeos.watch_windows w SET readback_bead = f.readback_bead, readback_posted_at = f.readback_posted_at FROM filed f WHERE w.${own} AND w.window_id = f.window_id;`,
    `UPDATE noticeos.notification_events q SET state = 'cancelled', finished_at = now(), lease_id = NULL, lease_until = NULL
 WHERE q.${own} AND q.state = 'pending' AND q.source_kind = 'alert' AND NOT EXISTS (SELECT FROM noticeos.flags f WHERE f.${own} AND f.flag_number::text = q.source_ref);`);
  // A site added since the backup stays, archived, only while a kept record names it.
  const naming = database.links.filter(link => link.parent === 'assets' && link.schema === 'noticeos').map(link =>
    `NOT EXISTS (SELECT FROM noticeos.${name(link.child)} c WHERE ${link.columns.map((column, at) => `c.${name(column)} = a.${name(link.keys[at])}`).join(' AND ')})`);
  sql.push(`DELETE FROM noticeos.assets a WHERE a.${own} AND NOT EXISTS (SELECT FROM pg_temp.assets s WHERE s.asset_id = a.asset_id) AND ${naming.join(' AND ')};`,
    `WITH archived AS (UPDATE noticeos.assets a SET status = 'retired', updated_at = now() WHERE a.${own}
  AND NOT EXISTS (SELECT FROM pg_temp.assets s WHERE s.asset_id = a.asset_id) RETURNING asset_id) INSERT INTO outcome SELECT 'archived-site', asset_id FROM archived;`,
    `INSERT INTO noticeos.workspace_counters (workspace_id, counter, last_number)
  SELECT '${workspaceId}', 'list_position', max(list_position) FROM noticeos.assets WHERE ${own} HAVING count(*) > 0
  ON CONFLICT (workspace_id, counter) DO UPDATE SET last_number = greatest(noticeos.workspace_counters.last_number, excluded.last_number);`);

  if (due.length) sql.push(`WITH unrecorded AS (INSERT INTO noticeos.hosted_job_occurrences
    (workspace_id, lane, occurrence, service_id, definition_hash, input_hash, state, attempt, lease_id, lease_expires_at, effect_step, steps, created_at, updated_at)
  SELECT '${workspaceId}', v.lane, v.at || '/workspace', coalesce(p.service_id, gen_random_uuid()), v.definition, v.definition, 'uncertain', 0, gen_random_uuid(), now(), NULL, '{}', now(), now()
    FROM (VALUES ${due.map(item => `('${item.job}', '${item.at}', '${finishedPaidRun(item.job)}')`).join(', ')}) v(lane, at, definition)
    LEFT JOIN LATERAL (SELECT service_id FROM noticeos.hosted_job_occurrences o WHERE o.${own} AND o.lane = v.lane ORDER BY o.created_at DESC LIMIT 1) p ON true
   WHERE (p.service_id IS NOT NULL OR EXISTS (SELECT FROM noticeos.hosted_job_days d WHERE d.${own} AND d.lane = v.lane))
     AND NOT EXISTS (SELECT FROM noticeos.hosted_job_occurrences o WHERE o.${own} AND o.lane = v.lane AND starts_with(o.occurrence, v.at || '/'))
  RETURNING lane, occurrence) INSERT INTO outcome SELECT 'paid-not-repeated', lane || ' ' || occurrence FROM unrecorded;`);
  // The cleanup after Erase history reads the last of these records: a product that came back
  // keeps what is stored now, and one erased again does not.
  if (broughtBack.length) sql.push(`INSERT INTO noticeos.workspace_mutation_audit (workspace_id, actor_kind, event, asset_id, subject)
  SELECT '${workspaceId}', 'unknown', 'asset.column', asset_id, '{"column":"status"}' FROM noticeos.assets WHERE ${own} AND asset_id IN ${oneOf(broughtBack)} ORDER BY asset_id;`);
  if (undo?.erasedAgain.length) sql.push(`INSERT INTO noticeos.workspace_mutation_audit (workspace_id, actor_kind, event, asset_id, subject)
  SELECT '${workspaceId}', 'unknown', 'asset.erase', asset_id, '{"restore":"undone"}' FROM noticeos.assets WHERE ${own} AND asset_id IN ${oneOf(undo.erasedAgain)} ORDER BY asset_id;`);
  // That cleanup then looks at every erase once more, because rows and files moved under it.
  sql.push(`DELETE FROM noticeos.integration_leases WHERE ${own} AND starts_with(lease_key, 'erased-files:');`);
  for (const { provider, connection, secrets } of providers) {
    sql.push(`DO $$ BEGIN IF EXISTS (SELECT FROM noticeos.integration_connections WHERE ${own} AND provider = ${literal(provider)}) THEN RAISE EXCEPTION '${provider} is connected now. Its connection stays as it is.'; END IF; END $$;`,
      connection, secrets, `INSERT INTO outcome VALUES ('connection', ${literal(provider)});`);
  }

  for (const link of database.links) {
    const child = `noticeos.${name(link.child)}`;
    sql.push(`DO $$ BEGIN IF EXISTS (SELECT FROM ${child} c WHERE c.${own} AND ${link.columns.map(column => `c.${name(column)} IS NOT NULL`).join(' AND ')}
  AND NOT EXISTS (SELECT FROM ${name(link.schema)}.${name(link.parent)} p WHERE ${link.columns.map((column, at) => `p.${name(link.keys[at])} = c.${name(column)}`).join(' AND ')}))
THEN RAISE EXCEPTION 'A row of ${link.child} would name a missing row of ${link.parent}. Nothing was changed.'; END IF; END $$;`);
  }
  // The change history is numbered by its trigger, as for any other save.
  sql.push('SET LOCAL session_replication_role = origin;',
    `INSERT INTO noticeos.config_changes (workspace_id, document_key, ops, reason, actor, version_before, version_after, changed_at)
  SELECT '${workspaceId}', document_key, jsonb_build_array(jsonb_build_object('kind', 'document-restore', 'file', 'config/' || document_key || '.json')),
    ${literal(`Restored from the backup of ${manifest.takenAt.slice(0, 16).replace('T', ' ')} UTC`)}, 'operator', version_before, version_after, now() FROM settings;`,
    "INSERT INTO outcome SELECT 'settings', document_key FROM settings;",
    ...loaded.map(table => `UPDATE outcome SET after = (SELECT count(*) FROM noticeos.${name(table)} WHERE ${own}) WHERE kind = 'rows' AND subject = '${table}';`),
    ...(commit && !undo ? [`\\copy pg_temp.added TO ${literal(added)}`] : []),
    'SELECT kind, subject, before, saved, after FROM outcome;', commit ? 'COMMIT;' : 'ROLLBACK;', '');
  return sql.join('\n');
}

/** A connection that only the backup has comes back when the operator names it,
 * and only if its saved credential opens with this installation's key as this
 * workspace's credential for this provider. */
async function connectionRows(copy, { workspaceId, providers, credentialsKey, database }) {
  const key = Uint8Array.from(Buffer.from(credentialsKey ?? '', 'base64'));
  const rows = [];
  for (const provider of providers) {
    if (!/^[a-z0-9-]+$/u.test(provider)) refuse('Name a connection as the backup does, such as google.');
    const where = `workspace_id = '${workspaceId}' AND connection_id IN (SELECT connection_id FROM noticeos.integration_connections WHERE workspace_id = '${workspaceId}' AND provider = ${literal(provider)})`;
    const [secret] = copy.sql(`SELECT connection_id AS id, encode(iv, 'hex') AS iv, encode(ciphertext, 'hex') AS ciphertext FROM noticeos.connection_secrets WHERE ${where} ORDER BY secret_version DESC LIMIT 1`);
    if (!secret) refuse(`The backup has no saved connection for ${provider}.`);
    try {
      const binding = new TextEncoder().encode(JSON.stringify(['noticeos-credential/1', workspaceId, provider]));
      await unsealCredential(key, Uint8Array.from(Buffer.from(secret.iv, 'hex')), Uint8Array.from(Buffer.from(secret.ciphertext, 'hex')), binding);
    } catch { refuse(`The saved ${provider} connection does not open with this server's key. Connect it again on Integrations.`); }
    const insert = table => {
      const { columns } = database.tables[table];
      const [{ rows: json }] = copy.sql(`SELECT json_agg(t)::text AS rows FROM noticeos.${name(table)} t WHERE ${where}`);
      return `INSERT INTO noticeos.${name(table)} (${list(columns)}) SELECT ${list(columns)} FROM json_populate_recordset(NULL::noticeos.${name(table)}, ${literal(json)});`;
    };
    rows.push({ provider, id: secret.id, connection: insert('integration_connections'), secrets: insert('connection_secrets') });
  }
  return rows;
}

const OBJECTS = 'miniflare-R2BucketObject';
/** The workspace's own report files: the range of keys below its folder. */
const ownObjects = (db, workspaceId) => db.prepare('SELECT * FROM _mf_objects WHERE key >= ? AND key < ?')
  .all(`workspaces/${workspaceId}/`, `workspaces/${workspaceId}0`);
const isBucket = db => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_mf_objects'").get() !== undefined;

/** Whether a file is one of these products', by its key or its own label. */
function fileOf(row, products) {
  let label;
  try { label = JSON.parse(row.custom_metadata ?? '{}').asset; } catch { label = undefined; }
  const parts = row.key.split('/');
  return products.some(product => label === product || parts.includes(encodeURIComponent(product)));
}

/** The report files of a backup, checked against its record: their names, and how to
 * copy some of them into a folder. A set from the server's own backups folder holds
 * them as files with a list of their hashes. An offsite copy, and a set of an older
 * version, holds one archive. */
function savedReportFiles(set, record) {
  const changed = () => refuse('The report files differ from the backup record. Copy the backup again.');
  const checked = (name, hash) => {
    const file = path.join(set, name);
    if (!fs.existsSync(file)) refuse(`The backup has no ${name}.`);
    if (sha256(file) !== hash) changed();
    return file;
  };
  if (record?.sha256) {
    const archive = checked(REPORT_FILES_ARCHIVE, record.sha256);
    return {
      names: command('tar', ['-tzf', archive]).split('\n').filter(entry => entry && !entry.endsWith('/')),
      copy(names, folder) {
        fs.writeFileSync(path.join(folder, 'names'), names.join('\n'));
        command('tar', ['-xzf', archive, '-C', folder, '-T', path.join(folder, 'names')]);
      },
    };
  }
  if (!record?.list) refuse('The backup has no report files.');
  const names = fs.readFileSync(checked(REPORT_FILES_LIST, record.list.sha256), 'utf8').split('\n').filter(Boolean).map(line => {
    checked(line.slice(66), line.slice(0, 64));
    return line.slice(66);
  });
  return {
    names,
    copy(chosen, folder) {
      for (const name of chosen) {
        fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
        fs.copyFileSync(path.join(set, name), path.join(folder, name));
      }
    },
  };
}

/** Puts back the workspace's report files that this server no longer has. A file
 * that is still whole stays as it is, and no other workspace's file is read. An
 * erased product's file stays away unless a stored record names it. One of a product
 * brought back counts as new, because the cleanup after Erase history deletes what is
 * older than the erase. The running app sees a returned file at once: its bytes are in
 * place before its entry. `planned` hears of the files before the first is put.
 *
 * Every workspace's files share one index, and the app fails a save while another
 * process writes to it. So all entries go in together, in milliseconds, after `quiet`. */
export async function restoreFiles({ saved: { names, copy }, live, workspaceId, erased = [], broughtBack = [], named = new Set(), planned = () => {}, quiet = () => {}, commit, scratch }) {
  const indexes = names.filter(entry => path.posix.basename(path.posix.dirname(entry)) === OBJECTS);
  const blobs = new Map(names.filter(entry => entry.includes('/blobs/')).map(entry => [path.posix.basename(entry), entry]));
  const folder = fs.mkdtempSync(path.join(scratch, 'files-'));
  const extract = entries => { if (entries.length) copy(entries, folder); };
  const result = { returned: 0, bytes: 0, whole: 0, keys: new Set() };
  try {
    extract(indexes);
    for (const entry of indexes.filter(file => file.endsWith('.sqlite'))) {
      const saved = new DatabaseSync(path.join(folder, entry));
      const target = path.join(live, OBJECTS, path.posix.basename(entry));
      try {
        if (!isBucket(saved)) continue;
        const wanted = ownObjects(saved, workspaceId).filter(row => named.has(row.key) || !fileOf(row, erased));
        if (!wanted.length) continue;
        const lost = wanted.find(row => !blobs.has(row.blob_id));
        if (lost) refuse(`The backup names the report file ${lost.key} but does not hold it.`);
        // Every file of a bucket is in one folder, below the backup's own.
        const bucket = path.join(live, ...path.posix.dirname(blobs.get(wanted[0].blob_id)).split('/').slice(1));
        if (!fs.existsSync(target)) refuse('This server has no store for the report files of the backup.');
        const store = new DatabaseSync(target, { readOnly: !commit });
        try {
          store.exec('PRAGMA busy_timeout = 30000');
          const now = new Map(ownObjects(store, workspaceId).map(row => [row.key, row]));
          const whole = row => {
            const file = path.join(bucket, row.blob_id);
            return fs.existsSync(file) && fs.statSync(file).size === row.size;
          };
          for (const row of now.values()) result.keys.add(row.key);
          const missing = wanted.filter(row => !(now.has(row.key) && whole(now.get(row.key))));
          result.whole += wanted.length - missing.length;
          if (commit) {
            planned(missing.map(row => ({ key: row.key, blob: row.blob_id, store: path.posix.basename(entry), folder: path.relative(live, bucket) })));
            extract(missing.map(row => blobs.get(row.blob_id)));
          }
          for (const row of missing) {
            if (commit) {
              const source = path.join(folder, blobs.get(row.blob_id)), destination = path.join(bucket, row.blob_id);
              const bytes = fs.readFileSync(source);
              if (bytes.length !== row.size || (/^[0-9a-f]{32}$/u.test(row.etag) && createHash('md5').update(bytes).digest('hex') !== row.etag)) {
                refuse(`The backup's copy of the report file ${row.key} is damaged.`);
              }
              fs.writeFileSync(`${destination}.next`, bytes, { mode: 0o600 });
              fs.renameSync(`${destination}.next`, destination);
              if (fileOf(row, broughtBack)) row.uploaded = Date.now();
            }
            result.returned++; result.bytes += Number(row.size); result.keys.add(row.key);
          }
          if (commit && missing.length) {
            const columns = Object.keys(missing[0]);
            const entry = store.prepare(`INSERT OR REPLACE INTO _mf_objects (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
            await quiet();
            store.exec('BEGIN IMMEDIATE');
            for (const row of missing) entry.run(...columns.map(column => row[column]));
            store.exec('COMMIT');
          }
        } finally { store.close(); }
      } finally { saved.close(); }
    }
    return result;
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
}

/** Takes away the files a restore put back, unless a stored record names one or something newer replaced it. */
export async function takeFilesAway({ live, files, named, quiet = () => {} }) {
  let gone = 0;
  for (const file of new Set(files.map(entry => entry.store))) {
    const store = new DatabaseSync(path.join(live, OBJECTS, file));
    try {
      store.exec('PRAGMA busy_timeout = 30000');
      const put = files.filter(row => row.store === file);
      const entered = store.prepare('SELECT 1 FROM _mf_objects WHERE key = ? AND blob_id = ?');
      const entry = store.prepare('DELETE FROM _mf_objects WHERE key = ? AND blob_id = ?');
      const listed = put.filter(row => !named.has(row.key) && entered.get(row.key, row.blob));
      if (listed.length) {
        await quiet();
        store.exec('BEGIN IMMEDIATE');
        for (const { key, blob } of listed) gone += Number(entry.run(key, blob).changes);
        store.exec('COMMIT');
      }
      // Bytes without an entry are also what a restore leaves when it stops before the entries.
      for (const { key, blob, folder } of put) if (!entered.get(key, blob)) fs.rmSync(path.join(live, folder, blob), { force: true });
    } finally { store.close(); }
  }
  return gone;
}

/** The cleanup after Erase history asks whether the workspace is open before each part of its work. */
const CLEANUP_PART_MS = MINUTE;
const waitForCleanup = async (live, workspaceId, { closedAt, now, part }) => {
  const left = closedAt + part - now();
  if (left <= 0 || !live.sql(`SELECT 1 FROM noticeos.integration_leases WHERE workspace_id = '${workspaceId}' AND starts_with(lease_key, 'erased-files:') AND sites ->> 'left' IS NOT NULL LIMIT 1`).length) return;
  await new Promise(resolve => setTimeout(resolve, left));
};

/** Waits until the workspace runs nothing, or no workspace does when none is named. */
export const waitForJobs = async (live, workspaceId, { minutes, pause, say, otherwise = 'The workspace is closed and unchanged. Try again, or run open.' }) => {
  const own = workspaceId ? `workspace_id = '${workspaceId}' AND` : '';
  const busy = () => live.sql(`SELECT lane AS job FROM noticeos.hosted_job_occurrences WHERE ${own} state = 'running' AND lease_expires_at > clock_timestamp()
    UNION ALL SELECT 'a message' FROM noticeos.notification_events WHERE ${own} state = 'pending' AND lease_until > clock_timestamp()`).map(row => row.job);
  const until = Date.now() + minutes * MINUTE;
  for (let jobs = busy(), told = false; jobs.length; jobs = busy()) {
    if (!told) say(`Waiting for what ${workspaceId ? 'the workspace is' : 'other workspaces are'} still running: ${jobs.join(', ')}.`);
    told = true;
    if (Date.now() > until) refuse(`Still running after ${minutes} minutes: ${jobs.join(', ')}. ${otherwise}`);
    await new Promise(resolve => setTimeout(resolve, pause));
  }
};

/** Runs one step. `live` and `server` are sessions on the running database and
 * on the empty Postgres of this restore; `work` is the private folder that keeps
 * the record of the restore and what the workspace had before. */
export async function restoreWorkspace(action, { live, server, psql, workspaceId, set, files, work, credentialsKey, providers = [],
  bringBackErased = [], deleteSinceOpen = false, now = Date.now, waitMinutes = 20, pause = 5000, cleanupPart = CLEANUP_PART_MS, say = console.log }) {
  if (!UUID.test(workspaceId)) refuse('Name the workspace by its id.');
  const recordFile = path.join(work, 'restore.json'), before = path.join(work, 'before'), transaction = path.join(work, 'transaction'),
    added = path.join(work, 'added.rows'), filesPut = path.join(work, 'files.json');
  let record = fs.existsSync(recordFile) ? readJson(recordFile) : null;
  if (record && (record.format !== RECORD_FORMAT || record.workspaceId !== workspaceId)) refuse('The restore folder belongs to another workspace.');
  const keep = fields => { record = { ...record, ...fields }; writeJson(recordFile, record); };
  const named = (...from) => new Set(from.flat().flatMap(key => [key, legacyCopy(workspaceId, key)]));
  const quiet = otherwise => () => waitForJobs(live, null, { minutes: waitMinutes, pause, say, otherwise });
  const undoFiles = async () => {
    if (!fs.existsSync(filesPut)) return 0;
    const gone = await takeFilesAway({ live: files, files: readJson(filesPut), named: named(namedFiles(live, workspaceId)),
      quiet: quiet('Report files that the restore put back are still there. The next check, apply or undo of this workspace takes them away.') });
    fs.rmSync(filesPut);
    return gone;
  };
  const status = () => live.sql(`SELECT status FROM noticeos.workspaces WHERE workspace_id = '${workspaceId}'`)[0]?.status;

  // The program can stop after the database committed and before the record says so. The
  // database still knows, and until it answers, what the workspace had before is not replaced.
  if (record?.finishing) {
    const number = fs.existsSync(transaction) ? fs.readFileSync(transaction, 'utf8').trim() : '';
    if (number && !/^\d+$/u.test(number)) refuse('The number of the last change is unreadable. Nothing was changed.');
    const ended = number ? live.text(`SELECT pg_xact_status('${number}')`).trim() : 'aborted';
    if (!['committed', 'aborted'].includes(ended)) refuse('The last change of this workspace has not ended in the database yet. Try again in a minute.');
    if (ended === 'committed') say(`The last ${record.finishing === 'undone' ? 'undo' : 'restore'} was saved, although the command stopped before it could say so.`);
    keep({ ...(ended === 'committed' ? { state: record.finishing } : {}), finishing: null });
  }
  // Files that an undo or an unfinished restore left behind. No other workspace's job delays an opening for them.
  const leftBehind = async () => { if (record && record.state !== 'restored') await undoFiles(); };
  if (action !== 'open') await leftBehind();

  if (action === 'open') {
    if (!record) refuse('There is no restore of this workspace to finish.');
    if (!record.closedHere) refuse('The workspace was already closed before the restore. It stays closed.');
    if (status() !== 'suspended') refuse('The workspace is not closed.');
    live.run(`UPDATE noticeos.workspaces SET status = 'active' WHERE workspace_id = '${workspaceId}' AND status = 'suspended'`);
    keep({ closedHere: false, openedAt: new Date(now()).toISOString() });
    say('The workspace is open again.');
    await leftBehind();
    return record;
  }

  const standing = status();
  if (!standing) refuse('This server has no workspace with that id.');
  const undo = action === 'undo';
  if (undo && record?.state !== 'restored') refuse('There is no restore of this workspace to undo.');
  const opened = record?.openedAt ? `opened again at ${record.openedAt.slice(0, 16).replace('T', ' ')} UTC` : standing === 'active' ? 'open' : null;
  if (undo && opened && !deleteSinceOpen) refuse(`The workspace is ${opened}. Undo deletes what its people entered and its jobs collected since the restore, and nothing keeps a copy. Add --delete-since-open to do that.`);
  if (action === 'apply' && record?.state === 'restored') refuse('This workspace was restored already. Run undo first, or remove its folder in restored-workspaces once nobody needs what it had.');
  const commit = action !== 'check';
  const started = performance.now(), took = {};
  const timed = async (step, run) => { const from = performance.now(); const value = await run(); took[step] = Math.round(performance.now() - from) / 1000; return value; };
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-restore-'));
  try {
    const database = describeDatabase(live);
    const tables = Object.keys(database.tables).filter(table => RESTORE_TABLES[table] !== TODAY);
    let source = before, manifest, saved, products, connections = [], report = null;
    if (undo) {
      manifest = readRows(before, workspaceId);
      ({ constants: saved, products } = readJson(path.join(before, 'workspace.json')));
    } else {
      const about = readJson(path.join(set, 'backup.json'));
      if (about.complete !== true) refuse('The backup is not complete. Use a complete one.');
      const reportFiles = savedReportFiles(set, about.reportFiles);
      const { copy, updated } = await timed('read the backup', () => loadCopy(server, path.join(set, 'noticeos-database.dump'), psql));
      if (updated.length) say(`The backup is from before ${updated.length} database updates. Its copy was brought up to date.`);
      if (!copy.sql(`SELECT 1 FROM noticeos.workspaces WHERE workspace_id = '${workspaceId}'`).length) refuse('The backup does not have this workspace.');
      const takenAt = new Date(about.startedAt).toISOString();
      connections = await connectionRows(copy, { workspaceId, providers, credentialsKey, database });
      const today = new Set(live.sql(`SELECT provider FROM noticeos.integration_connections WHERE workspace_id = '${workspaceId}'`).map(row => row.provider));
      const left = copy.sql(`SELECT provider FROM noticeos.integration_connections WHERE workspace_id = '${workspaceId}' ORDER BY 1`).map(row => row.provider)
        .filter(provider => !today.has(provider) && !providers.includes(provider));
      source = path.join(scratch, 'rows');
      products = productsWithHistory(copy, workspaceId);
      manifest = saveRows(copy, { workspaceId, folder: source, tables, database, takenAt });
      saved = settingsOf(copy, workspaceId);
      report = { saved: reportFiles, left, copy };
    }
    // An erase wins over a restore: what was erased comes back only for a product that is named.
    const today = erasures(live, workspaceId, manifest.takenAt), inQuestion = today.filter(row => row.since && products.includes(row.product));
    const broughtBack = inQuestion.map(row => row.product).filter(product => bringBackErased.includes(product));
    const from = undo ? 'What the workspace had' : 'The backup';
    const unknown = bringBackErased.filter(product => !broughtBack.includes(product));
    if (unknown.length) refuse(`${from} has no history of ${unknown.join(', ')} that was erased since.`);
    const again = inQuestion.filter(row => !row.stands && !broughtBack.includes(row.product)).map(row => row.product);
    if (again.length) refuse(`${again.join(', ')} was erased and then added again since ${manifest.takenAt.slice(0, 16).replace('T', ' ')} UTC, so ${undo ? 'an undo' : 'this backup'} cannot leave the erased history out. ${
      undo ? 'Add' : 'Use a backup from after that, or add'} ${again.map(product => `--bring-back-erased ${product}`).join(' ')} if the customer asked for that history.`);
    const erased = today.filter(row => row.stands && !broughtBack.includes(row.product)).map(row => row.product);
    const leftErased = inQuestion.map(row => row.product).filter(product => erased.includes(product));
    if (report) report.named = named(namedFiles(report.copy, workspaceId, erased), namedFiles(live, workspaceId));
    if (manifest.versions.join() !== versions(live).join()) refuse('The database of this server and the saved rows are of different versions.');

    if (commit) {
      fs.mkdirSync(work, { recursive: true, mode: 0o700 });
      const closing = standing === 'active';
      if (closing) {
        keep({ format: RECORD_FORMAT, workspaceId, closedHere: true, ...(undo ? {} : { state: 'closed' }), closedAt: new Date(now()).toISOString() });
        live.run(`UPDATE noticeos.workspaces SET status = 'suspended' WHERE workspace_id = '${workspaceId}' AND status = 'active'`);
        say('Closed this workspace. Every other workspace keeps running.');
      } else if (!record) keep({ format: RECORD_FORMAT, workspaceId, closedHere: false, state: 'closed' });
      await timed('wait for its running jobs', async () => {
        await waitForJobs(live, workspaceId, { minutes: waitMinutes, pause, say });
        await waitForCleanup(live, workspaceId, { closedAt: record.closedHere ? Date.parse(record.closedAt) : now(), now, part: cleanupPart });
      });
      if (!undo) {
        fs.rmSync(before, { recursive: true, force: true });
        await timed('save what it has now', () => saveRows(live, { workspaceId, folder: before, tables, database, takenAt: new Date(now()).toISOString() }));
      }
    }
    const settings = settingsOf(live, workspaceId);
    if (commit && !undo) writeJson(path.join(before, 'workspace.json'), { constants: settings, products: productsWithHistory(live, workspaceId) });
    const constants = saved && settings ? Object.fromEntries([...Object.entries(saved).filter(([key]) => !SETTINGS_OF_TODAY.includes(key)),
      ...SETTINGS_OF_TODAY.filter(key => key in settings).map(key => [key, settings[key]])]) : saved;

    // Files first: a file without a row does nothing, and a row must not name a missing file.
    const objects = report && await timed('put report files back', () => restoreFiles({ saved: report.saved, live: files, workspaceId, erased, broughtBack, named: report.named, quiet: quiet(), commit, scratch,
      planned: rows => writeJson(filesPut, [...(fs.existsSync(filesPut) ? readJson(filesPut) : []), ...rows]) }));
    const due = paidTimesSince(manifest.takenAt, now(), [saved?.schedules ?? {}, settings?.schedules ?? {}]);
    if (commit) {
      fs.rmSync(transaction, { force: true });
      keep({ finishing: undo ? 'undone' : 'restored', ...(undo ? {} : { broughtBack, connected: connections.map(row => row.id), openedAt: null }) });
    }
    const outcome = await timed(commit ? 'put rows back' : 'try the rows', () => live.script(restoreScript({ workspaceId, folder: source, manifest, database, constants, providers: connections, due, erased, broughtBack,
      undo: undo ? { erasedAgain: record.broughtBack.filter(product => !products.includes(product)), connected: record.connected } : null, transaction, added, commit })));
    const of = kind => outcome.filter(row => row.kind === kind);
    const rows = Object.fromEntries(of('rows').map(({ subject, before: had, saved: from, after }) => [subject, { before: Number(had), saved: Number(from), after: Number(after) }]));
    const lost = report ? [...new Set([...namedFiles(report.copy, workspaceId, erased), ...namedFiles(live, workspaceId)])].filter(key => !objects.keys.has(key) && !objects.keys.has(legacyCopy(workspaceId, key))) : [];
    const summary = { action, workspaceId, takenAt: manifest.takenAt, rows, settings: of('settings').map(row => row.subject),
      archivedSites: of('archived-site').map(row => row.subject), paidNotRepeated: of('paid-not-repeated').map(row => row.subject),
      connectionsReturned: of('connection').map(row => row.subject), connectionsLeftOut: report?.left ?? [], leftErased, broughtBack,
      files: objects ? { returned: objects.returned, bytes: objects.bytes, whole: objects.whole, missing: lost.length } : null,
      seconds: { ...took, total: Math.round(performance.now() - started) / 1000 } };
    if (undo) summary.filesTakenAway = await undoFiles();
    if (commit) keep({ state: record.finishing, finishing: null, restoredAt: new Date(now()).toISOString(), summary });
    return summary;
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}

/** The outcome in the operator's words. */
export function describeRestore(summary, now = Date.now()) {
  const { action, rows, files } = summary, lines = [];
  const minutes = Math.round((now - Date.parse(summary.takenAt)) / MINUTE);
  const changed = Object.entries(rows).filter(([, row]) => row.before !== row.after);
  if (action === 'check') lines.push('Nothing was changed. A restore would do this:');
  lines.push(`${action === 'undo' ? 'What the workspace had is' : 'The backup is'} from ${summary.takenAt}, ${Math.floor(minutes / 60)} h ${minutes % 60} min ago. What the workspace recorded since then goes, except what ran, what was bought, what was sent and who changed what.`);
  lines.push(...changed.map(([table, row]) => `  ${table}: ${row.before} rows now, ${row.after} after`));
  if (summary.settings.length) lines.push(`Settings put back: ${summary.settings.join(', ')}. Schedules and spending limits stay as they are now.`);
  if (files) lines.push(`Report files put back: ${files.returned} (${files.bytes} bytes). Still in place: ${files.whole}.`);
  if (files?.missing) lines.push(`${files.missing} report files that the backup's records name are neither on this server nor in the backup.`);
  if (summary.filesTakenAway) lines.push(`Report files taken away again, because no record names them: ${summary.filesTakenAway}.`);
  if (summary.leftErased.length) lines.push(`Erased since then, and left erased: ${summary.leftErased.join(', ')}.`);
  if (summary.broughtBack.length) lines.push(`Erased history brought back, as you asked: ${summary.broughtBack.join(', ')}.`);
  if (summary.archivedSites.length) lines.push(`Added after the backup, now archived because a kept record names it: ${summary.archivedSites.join(', ')}.`);
  if (summary.connectionsReturned.length) lines.push(`Connections put back: ${summary.connectionsReturned.join(', ')}.`);
  if (summary.connectionsLeftOut.length) lines.push(`Connected in the backup and not now: ${summary.connectionsLeftOut.join(', ')}. They stay disconnected. Add --connection <name> only if the customer did not disconnect it.`);
  if (summary.paidNotRepeated.length) lines.push(`Paid collections that were due and have no record. They are not bought again: ${summary.paidNotRepeated.join(', ')}.`);
  lines.push(`Took ${summary.seconds.total} s: ${Object.entries(summary.seconds).filter(([step]) => step !== 'total').map(([step, seconds]) => `${step} ${seconds} s`).join(', ')}.`);
  if (action !== 'check') lines.push('The workspace is still closed. Run open when the result is right.');
  return lines.join('\n');
}

/** A session on one of the two databases, by its private socket folder. */
export function restoreSession(tools, { host, port, database }) {
  const session = checkedSession({ host, ...(port ? { port: String(port) } : {}), dbname: database, user: 'postgres' }, { where: database, tools });
  return { ...session, arguments: [`--host=${host}`, ...(port ? [`--port=${port}`] : []), '--username=postgres', `--dbname=${database}`],
    onDatabase: other => restoreSession(tools, { host, port, database: other }) };
}

export async function main(argv = process.argv.slice(2)) {
  const { positionals: [action], values } = parseArgs({ args: argv, allowPositionals: true, options: {
    workspace: { type: 'string' }, live: { type: 'string' }, copy: { type: 'string' }, set: { type: 'string' }, files: { type: 'string' },
    work: { type: 'string' }, secrets: { type: 'string' }, connection: { type: 'string', multiple: true, default: [] }, 'bring-back-erased': { type: 'string', multiple: true, default: [] },
    'delete-since-open': { type: 'boolean', default: false } } });
  if (!['check', 'apply', 'open', 'undo'].includes(action)) refuse('Use check, apply, open or undo.');
  if (action === 'undo' && values.connection.length) refuse('Undo puts no connection back.');
  if (action !== 'undo' && values['delete-since-open']) refuse('Only undo takes --delete-since-open.');
  const tools = findPsql() ?? refuse('This needs the app image, which has the Postgres client.');
  const summary = await restoreWorkspace(action, { live: restoreSession(tools, { host: values.live, database: 'noticeos' }),
    server: values.copy ? restoreSession(tools, { host: values.copy, database: 'postgres' }) : null, psql: tools.psql,
    workspaceId: values.workspace ?? '', set: values.set, files: values.files, work: values.work, providers: values.connection,
    credentialsKey: values.secrets ? readJson(values.secrets).CREDENTIALS_KEY : null, bringBackErased: values['bring-back-erased'],
    deleteSinceOpen: values['delete-since-open'] });
  if (action !== 'open') console.log(describeRestore(summary));
}

if (import.meta.main) {
  main().catch(error => { console.error(error instanceof RestoreRefused ? error.message : `The restore stopped: ${error.message}`); process.exitCode = 1; });
}
