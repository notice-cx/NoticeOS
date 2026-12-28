// What the restore of one customer (scripts/workspace-restore.mjs) and the
// deletion of one (scripts/customer-delete.mjs) both need: a session on the
// database, its tables, the store of the report files, and the wait for running
// jobs. Nothing here changes a record, and nothing here can reach a migration.
import path from 'node:path';
import { checkedSession } from './psql-session.mjs';

export class RestoreRefused extends Error {}
export const refuse = message => { throw new RestoreRefused(message); };

/** The workspace's own row goes back: the backup's rows replace today's. */
export const BACKUP = 'backup';
/** A record of what happened: today's rows stay, and a row only the backup has comes back. */
export const BOTH = 'both';
/** Decided or held now: today's rows stay, and the backup's are not read. */
export const TODAY = 'today';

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
  revenue_observations: BACKUP, revenue_reads: BACKUP, ledger_entries: BACKUP, mercury_readings: BACKUP, stripe_subscription_snapshots: BACKUP,
  mediavine_sites: BACKUP, mediavine_state: BACKUP, mediavine_runs: BACKUP, mediavine_daily: BACKUP,
  tempo_mpp_payments: BACKUP, tempo_mpp_sale_records: BACKUP, tempo_mpp_scans: BACKUP,
  capability_targets: BACKUP, integration_capability_state: BACKUP, integration_health_events: BACKUP,
  connection_daily_counts: BACKUP, connection_status_daily_counts: BACKUP,
});

export const ARCHIVE_STORE = 'miniflare-R2BucketObject';
export const isBucket = db => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_mf_objects'").get() !== undefined;
/** The list of the report files that a restore puts back, in the restore's own folder. */
export const FILES_PUT_BACK = 'files.json';
/** What one file of that list can leave in the store when the restore stops: its bytes, the
 * bytes it replaced, and a half-written copy of either. The app never looks for them. */
export const leftByRestore = ({ folder, blob, had }) => [blob, had?.blob_id].filter(Boolean)
  .flatMap(id => [id, `${id}.next`]).map(file => path.join(folder, path.basename(file)));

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

const MINUTE = 60_000;

/** Waits until the workspace runs nothing, or no workspace does when none is
 * named. A person can start a copy of a Cloudflare database outside any job. */
export const waitForJobs = async (live, workspaceId, { minutes, pause, say, otherwise = 'The workspace is closed and unchanged. Try again, or run open.' }) => {
  const own = workspaceId ? `workspace_id = '${workspaceId}' AND` : '';
  const busy = () => live.sql(`SELECT lane AS job FROM noticeos.hosted_job_occurrences WHERE ${own} state = 'running' AND lease_expires_at > clock_timestamp()
    UNION ALL SELECT 'a message' FROM noticeos.notification_events WHERE ${own} state = 'pending' AND lease_until > clock_timestamp()
    UNION ALL SELECT 'a copy of a Cloudflare database' FROM noticeos.integration_leases WHERE ${own} starts_with(lease_key, 'cloudflare-d1:') AND expires_at > clock_timestamp()`).map(row => row.job);
  const until = Date.now() + minutes * MINUTE;
  for (let jobs = busy(), told = false; jobs.length; jobs = busy()) {
    if (!told) say(`Waiting for what ${workspaceId ? 'the workspace is' : 'other workspaces are'} still running: ${jobs.join(', ')}.`);
    told = true;
    if (Date.now() > until) refuse(`Still running after ${minutes} minutes: ${jobs.join(', ')}. ${otherwise}`);
    await new Promise(resolve => setTimeout(resolve, pause));
  }
};

/** A session on one of the two databases, by its private socket folder. */
export function restoreSession(tools, { host, port, database }) {
  const session = checkedSession({ host, ...(port ? { port: String(port) } : {}), dbname: database, user: 'postgres' }, { where: database, tools });
  return { ...session, arguments: [`--host=${host}`, ...(port ? [`--port=${port}`] : []), '--username=postgres', `--dbname=${database}`],
    onDatabase: other => restoreSession(tools, { host, port, database: other }) };
}
