// Deletes one customer's workspace, or one person's account, from a server that
// keeps running for everyone else. deploy/cloud/delete-customer.sh starts it
// with the database, folders and settings it needs;
// deploy/cloud/delete-a-customer.md is the operator's guide.
//
// A workspace's files go before its records, and its records go in one
// transaction. Until that transaction the workspace still has its name and the
// list of its files, so a run that stopped anywhere can simply be repeated. What
// the app keeps to show its pages quickly goes last, once no page of the
// workspace can still be saving any. Its id is enough to find that.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { cachedReadings, lastReadingOver, LAST_READING_WAIT_MS, noReadingUnderWay, present } from './customer-cached-readings.mjs';
import { forgetDeletion, noteDeletion } from './customer-deleted-workspaces.mjs';
import { findPsql } from './postgres-tools.mjs';
import { unsealCredential } from './sealed-credential.mjs';
import { ARCHIVE_STORE, describeDatabase, FILES_PUT_BACK, isBucket, leftByRestore, RestoreRefused, restoreSession, waitForJobs } from './workspace-database.mjs';

export class DeleteRefused extends Error {}
const refuse = message => { throw new DeleteRefused(message); };

/** Every table outside schema `noticeos`, and what a deletion does with it. A
 * table that is missing here stops the command, as a missing one of schema
 * `noticeos` does (RESTORE_TABLES). */
export const SIGN_IN_TABLES = Object.freeze({
  'noticeos_platform.standalone_owner_handoffs': 'workspace and person', 'noticeos_platform.workspace_service_grants': 'workspace',
  'noticeos_platform.task_project_catalog_changes': 'workspace', 'noticeos_platform.task_project_directory': 'workspace',
  'noticeos_identity.auth_organization': 'workspace', 'noticeos_identity.auth_member': 'workspace and person',
  'noticeos_identity.auth_invitation': 'workspace and person', 'noticeos_identity.platform_enrollment': 'workspace and person',
  'noticeos_identity.auth_verification': 'workspace and person', 'noticeos_identity.auth_session': 'workspace and person',
  'noticeos_identity.auth_user': 'person', 'noticeos_identity.auth_account': 'person', 'noticeos_identity.auth_oauth_client': 'person',
  'noticeos_identity.auth_oauth_refresh_token': 'person', 'noticeos_identity.auth_oauth_access_token': 'person', 'noticeos_identity.auth_oauth_consent': 'person',
  // An address is never given to another customer, so an old link can never open someone else's workspace.
  'noticeos_identity.workspace_address_claims': 'stays',
  // Keys and names of the server, and request counters that name neither a workspace nor a person.
  'noticeos_identity.auth_jwks': 'neither', 'noticeos_identity.auth_oauth_resource': 'neither', 'noticeos_identity.auth_oauth_client_resource': 'neither',
  'noticeos_identity.auth_oauth_client_assertion': 'neither', 'noticeos_identity.auth_rate_limit': 'neither',
});

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const GOOGLE_REVOKE = 'https://oauth2.googleapis.com/revoke';
const GOOGLE_TOKENS = { google: 'GOOGLE_OAUTH_REFRESH_TOKEN', adsense: 'ADSENSE_REFRESH_TOKEN' };
const BATCH = 1000;

const literal = value => value === null ? 'NULL' : `'${String(value).replaceAll("'", "''")}'`;
const several = (count, one, many = `${one}s`) => `${Number(count).toLocaleString('en-US')} ${Number(count) === 1 ? one : many}`;

function describeStore(live) {
  const database = describeDatabase(live);
  const undecided = live.sql(`SELECT c.relnamespace::regnamespace || '.' || c.relname AS name FROM pg_class c
    WHERE c.relkind IN ('r', 'p') AND c.relnamespace::regnamespace::text IN ('noticeos_identity', 'noticeos_platform', 'noticeos_schedule')`)
    .map(row => row.name).filter(table => !Object.hasOwn(SIGN_IN_TABLES, table));
  if (undecided.length) refuse(`This version cannot delete a customer: it has no rule for ${undecided.join(', ')}.`);
  const loose = database.links.find(link => link.schema === 'noticeos' && !(link.columns.includes('workspace_id') && link.keys.includes('workspace_id')));
  if (loose) refuse(`This version cannot delete a customer: ${loose.child} is linked to ${loose.parent} without its workspace.`);
  return database;
}

/** People whose account has no use without the workspace: in no other one, and expected in none. */
const leavingWith = workspaceId => `SELECT u.id, lower(u.email) AS email FROM noticeos_identity.auth_member m JOIN noticeos_identity.auth_user u ON u.id = m.user_id
   WHERE m.organization_id = '${workspaceId}'
     AND NOT EXISTS (SELECT FROM noticeos_identity.auth_member o WHERE o.user_id = u.id AND o.organization_id <> '${workspaceId}')
     AND NOT EXISTS (SELECT FROM noticeos_identity.auth_invitation i WHERE lower(i.email) = lower(u.email) AND i.organization_id <> '${workspaceId}'
       AND i.status = 'pending' AND i.expires_at > now())
     AND NOT EXISTS (SELECT FROM noticeos_identity.platform_enrollment e WHERE e.email = lower(u.email) AND e.workspace_id <> '${workspaceId}'
       AND e.revoked_at IS NULL AND e.activated_at IS NULL)`;

/** Workspaces that would be left without an owner, or are waiting for this person to become their first. */
const ownedAlone = people => `SELECT w.workspace_id, w.display_name FROM noticeos.workspaces w WHERE (
     EXISTS (SELECT FROM noticeos_identity.auth_member m WHERE m.organization_id = w.workspace_id AND m.role = 'owner' AND m.user_id IN (SELECT id FROM ${people} p))
     OR EXISTS (SELECT FROM noticeos_identity.platform_enrollment e WHERE e.workspace_id = w.workspace_id AND e.revoked_at IS NULL AND e.activated_at IS NULL
       AND e.email IN (SELECT email FROM ${people} p)))
   AND NOT EXISTS (SELECT FROM noticeos_identity.auth_member m WHERE m.organization_id = w.workspace_id AND m.role = 'owner'
     AND NOT EXISTS (SELECT FROM ${people} p WHERE p.id = m.user_id))`;

/** One statement whose number of rows is reported. */
const counted = (subject, statement) => `DO $$ DECLARE changed bigint; BEGIN ${statement}; GET DIAGNOSTICS changed = ROW_COUNT; INSERT INTO outcome VALUES (${literal(subject)}, changed); END $$;`;

/** Everything about the people in temp table `going`, whose `id` is null for an address without an account. */
const deletePeople = () => [
  counted('noticeos_platform.standalone_owner_handoffs', `DELETE FROM noticeos_platform.standalone_owner_handoffs h USING noticeos_identity.platform_enrollment e
    WHERE e.id = h.enrollment_id AND (e.verified_person_id IN (SELECT id FROM going) OR e.email IN (SELECT email FROM going))`),
  counted('noticeos_identity.platform_enrollment', `DELETE FROM noticeos_identity.platform_enrollment
    WHERE verified_person_id IN (SELECT id FROM going) OR email IN (SELECT email FROM going)`),
  counted('noticeos_identity.auth_invitation', 'DELETE FROM noticeos_identity.auth_invitation WHERE lower(email) IN (SELECT email FROM going)'),
  // An invitation they sent stays valid, from another owner of that workspace.
  `UPDATE noticeos_identity.auth_invitation i SET inviter_id = o.user_id FROM (SELECT DISTINCT ON (m.organization_id) m.organization_id, m.user_id
      FROM noticeos_identity.auth_member m WHERE m.role = 'owner' AND NOT EXISTS (SELECT FROM going g WHERE g.id = m.user_id) ORDER BY m.organization_id, m.created_at, m.id) o
    WHERE o.organization_id = i.organization_id AND i.inviter_id IN (SELECT id FROM going);`,
  // A code is stored under a name that ends in the address, a waiting sign-in with the person's id in its value.
  counted('noticeos_identity.auth_verification', `DELETE FROM noticeos_identity.auth_verification v USING going g
    WHERE right(lower(v.identifier), length(g.email) + 12) = 'sign-in-otp-' || g.email OR strpos(v.value, g.id::text) > 0`),
  counted('noticeos.person_preferences', 'DELETE FROM noticeos.person_preferences WHERE person_id IN (SELECT id FROM going)'),
  ...['auth_session', 'auth_account', 'auth_member', 'auth_oauth_consent', 'auth_oauth_access_token', 'auth_oauth_refresh_token', 'auth_oauth_client'].map(table =>
    counted(`noticeos_identity.${table}`, `DELETE FROM noticeos_identity.${table} WHERE user_id IN (SELECT id FROM going)`)),
  counted('noticeos_identity.auth_user', 'DELETE FROM noticeos_identity.auth_user WHERE id IN (SELECT id FROM going)'),
];
const SUMMED = 'SELECT subject, sum(changed) AS changed FROM outcome GROUP BY subject HAVING sum(changed) > 0 ORDER BY subject;';
const BEGIN = ['BEGIN;', "SET LOCAL lock_timeout = '60s';", 'CREATE TEMP TABLE outcome (subject text, changed bigint) ON COMMIT DROP;'];

/** The one transaction that deletes a closed workspace's records. */
export function deleteWorkspaceScript(workspaceId, database) {
  const own = `workspace_id = '${workspaceId}'`, organization = `organization_id = '${workspaceId}'`;
  return [...BEGIN,
    `DO $$ BEGIN PERFORM FROM noticeos_identity.auth_organization WHERE id = '${workspaceId}' FOR UPDATE;
  PERFORM FROM noticeos.workspaces WHERE ${own} FOR UPDATE;
  IF EXISTS (SELECT FROM noticeos.workspaces WHERE ${own} AND status = 'active') THEN RAISE EXCEPTION 'The workspace is open. Its records were not deleted.'; END IF; END $$;`,
    `CREATE TEMP TABLE going ON COMMIT DROP AS ${leavingWith(workspaceId)};`,
    counted('noticeos_identity.auth_verification', `DELETE FROM noticeos_identity.auth_verification v WHERE strpos(v.value, '${workspaceId}') > 0
      OR EXISTS (SELECT FROM (SELECT id FROM noticeos_identity.auth_invitation WHERE ${organization} UNION ALL SELECT id FROM noticeos_identity.platform_enrollment WHERE ${own}) t
        WHERE strpos(v.identifier, t.id::text) > 0)`),
    `UPDATE noticeos_identity.auth_session SET active_organization_id = NULL WHERE active_organization_id = '${workspaceId}';`,
    ...['standalone_owner_handoffs', 'workspace_service_grants', 'task_project_catalog_changes', 'task_project_directory'].map(table =>
      counted(`noticeos_platform.${table}`, `DELETE FROM noticeos_platform.${table} WHERE ${own}`)),
    counted('noticeos_identity.platform_enrollment', `DELETE FROM noticeos_identity.platform_enrollment WHERE ${own}`),
    ...['auth_invitation', 'auth_member'].map(table => counted(`noticeos_identity.${table}`, `DELETE FROM noticeos_identity.${table} WHERE ${organization}`)),
    ...deletePeople(),
    counted('noticeos_identity.auth_organization', `DELETE FROM noticeos_identity.auth_organization WHERE id = '${workspaceId}'`),
    // Records that are otherwise only ever added are guarded by triggers. Every link between these tables stays inside one workspace.
    'SET LOCAL session_replication_role = replica;',
    ...Object.keys(database.tables).map(table => counted(`noticeos.${table}`, `DELETE FROM noticeos."${table}" WHERE ${own}`)),
    'SET LOCAL session_replication_role = origin;',
    ...Object.entries(SIGN_IN_TABLES).filter(([, rule]) => rule !== 'stays').map(([table]) =>
      `DO $$ BEGIN IF EXISTS (SELECT FROM ${table} t WHERE strpos(t::text, '${workspaceId}') > 0) THEN RAISE EXCEPTION 'A row of ${table} still names the workspace. No record was deleted.'; END IF; END $$;`),
    SUMMED, 'COMMIT;', ''].join('\n');
}

/** The one transaction that deletes a person's account. It takes the locks in the order sign-in and membership changes do. */
export function deletePersonScript(email) {
  return [...BEGIN,
    `DO $$ BEGIN PERFORM pg_advisory_xact_lock(hashtextextended(${literal(email)}, 7349)); END $$;`,
    `CREATE TEMP TABLE going ON COMMIT DROP AS ${personRows(email)};`,
    `DO $$ DECLARE alone text; BEGIN
  PERFORM FROM noticeos_identity.auth_organization o WHERE o.id IN (SELECT organization_id FROM noticeos_identity.auth_member WHERE user_id IN (SELECT id FROM going)) ORDER BY o.id FOR UPDATE;
  SELECT string_agg(display_name, ', ') INTO alone FROM (${ownedAlone('going')}) a;
  IF alone IS NOT NULL THEN RAISE EXCEPTION 'They became the only owner of %. Nothing was deleted.', alone; END IF; END $$;`,
    ...deletePeople(),
    counted('noticeos.integration_connections', `DELETE FROM noticeos.integration_connections WHERE provider IN ('google', 'adsense') AND lower(account) = ${literal(email)}`),
    SUMMED, 'COMMIT;', ''].join('\n');
}
const personRows = email => `SELECT id, lower(email) AS email FROM noticeos_identity.auth_user WHERE lower(email) = ${literal(email)}
  UNION ALL SELECT NULL, ${literal(email)} WHERE NOT EXISTS (SELECT FROM noticeos_identity.auth_user WHERE lower(email) = ${literal(email)})`;

/** Where the app keeps the copies of a workspace's own Cloudflare databases. */
const DATABASE_COPIES = 'cloudflare-d1';
/** The first folder of every key in the file store. Below an owned one comes the
 * id of the workspace whose files these are. The older ones are from before
 * workspaces had folders. A file in any other folder stops the command, because
 * nothing says whose it is. */
const FILE_FOLDERS = Object.freeze({ workspaces: 'owned', [DATABASE_COPIES]: 'owned', raw: 'older', signals: 'older', checkpoints: 'older' });
const foldersOf = rule => Object.keys(FILE_FOLDERS).filter(folder => FILE_FOLDERS[folder] === rule);
/** The keys below a folder: "0" is the character after "/". */
const below = folder => `(key >= '${folder}/' AND key < '${folder}0')`;

/** The files of one workspace from before workspaces had folders. Records name
 * them; when no other workspace has any, all of them are this one's. */
function olderFiles(live, workspaceId) {
  const older = foldersOf('owned').map(folder => `NOT starts_with(object_key, '${folder}/')`).join(' AND ');
  const named = live.sql(`SELECT object_key AS key FROM noticeos.archive_objects WHERE workspace_id = '${workspaceId}' AND ${older}
    UNION SELECT object_key FROM noticeos.research_log WHERE workspace_id = '${workspaceId}' AND object_key IS NOT NULL AND ${older}`).map(row => row.key);
  if (!named.length) return { all: false, named };
  const shared = live.sql(`SELECT 1 FROM noticeos.archive_objects WHERE workspace_id <> '${workspaceId}' AND ${older}
    UNION ALL SELECT 1 FROM noticeos.research_log WHERE workspace_id <> '${workspaceId}' AND ${older} LIMIT 1`).length > 0;
  return { all: !shared, named };
}

/** Counts, and on `commit` deletes, a workspace's files: its reports, and the
 * copies of its Cloudflare databases, which `databases` counts. The bytes go
 * before the entry that names them, so an interrupted run finds them again.
 * Every workspace's files share one index, and the app fails a save while it is
 * locked, so `quiet` waits for a moment without jobs. `late` is the second look,
 * which leaves the index alone when nothing new is in it. */
export async function reportFiles({ files, workspaceId, older, commit, late = false, quiet = async () => {}, before = async () => {} }) {
  const result = { files: 0, bytes: 0, databases: { files: 0, bytes: 0 } }, stores = path.join(files, ARCHIVE_STORE);
  if (!present(stores)) return result;
  const folders = fs.readdirSync(files).map(folder => path.join(files, folder, 'blobs')).filter(present);
  const wanted = `(${[...foldersOf('owned').map(folder => `${folder}/${workspaceId}`), ...(older.all ? foldersOf('older') : [])].map(below).join(' OR ')}
    OR key IN (SELECT key FROM temp.older))`;
  for (const entry of fs.readdirSync(stores).filter(file => file.endsWith('.sqlite'))) {
    const store = new DatabaseSync(path.join(stores, entry), { readOnly: !commit });
    try {
      if (!isBucket(store)) continue;
      store.exec('PRAGMA busy_timeout = 30000; PRAGMA secure_delete = ON; CREATE TEMP TABLE older (key TEXT PRIMARY KEY);');
      const add = store.prepare('INSERT OR IGNORE INTO temp.older VALUES (?)');
      for (const key of older.named) add.run(key);
      const count = where => store.prepare(`SELECT count(*) AS files, coalesce(sum(size), 0) AS bytes FROM _mf_objects WHERE ${where}`).get();
      const total = count(wanted), databases = count(`${wanted} AND ${below(DATABASE_COPIES)}`);
      result.files += total.files - databases.files; result.bytes += total.bytes - databases.bytes;
      result.databases.files += databases.files; result.databases.bytes += databases.bytes;
      if (!commit) {
        const unknown = store.prepare(`SELECT DISTINCT substr(key, 1, instr(key || '/', '/') - 1) AS folder FROM (SELECT key FROM _mf_objects UNION ALL SELECT key FROM _mf_multipart_uploads)`).all().map(row => row.folder).filter(folder => !Object.hasOwn(FILE_FOLDERS, folder));
        if (unknown.length) refuse(`This version cannot delete a customer: it has no rule for the stored files below ${unknown.join(', ')}. Nothing was changed.`);
        continue;
      }
      const parts = `SELECT blob_id, upload_id, part_number FROM _mf_multipart_parts WHERE upload_id IN (SELECT upload_id FROM _mf_multipart_uploads WHERE ${wanted})
        OR object_key IN (SELECT key FROM _mf_objects WHERE ${wanted})`;
      if (late && !total.files && !store.prepare(parts).get()) continue;
      await quiet();
      const erase = rows => {
        for (const { blob_id: blob } of rows) if (blob) for (const folder of folders) fs.rmSync(path.join(folder, path.basename(blob)), { force: true });
      };
      erase(store.prepare(parts).all());
      store.exec(`BEGIN IMMEDIATE; DELETE FROM _mf_multipart_parts WHERE (upload_id, part_number) IN (SELECT upload_id, part_number FROM (${parts}));
        DELETE FROM _mf_multipart_uploads WHERE ${wanted}; COMMIT;`);
      const next = store.prepare(`SELECT key, blob_id FROM _mf_objects WHERE ${wanted} ORDER BY key LIMIT ${BATCH}`);
      const remove = store.prepare('DELETE FROM _mf_objects WHERE key = ? AND blob_id IS ?');
      for (let rows = next.all(); rows.length; rows = next.all()) {
        erase(rows);
        await before('report files');
        store.exec('BEGIN IMMEDIATE');
        for (const row of rows) remove.run(row.key, row.blob_id);
        store.exec('COMMIT');
      }
      // Pages that were split earlier still hold copies of deleted entries, and the journal holds them until its next checkpoint.
      store.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');
    } finally { store.close(); }
  }
  return result;
}

function folderSize(folder) {
  const total = { files: 0, bytes: 0 };
  if (!present(folder)) return total;
  for (const entry of fs.readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    total.files++; total.bytes += fs.statSync(path.join(entry.parentPath, entry.name)).size;
  }
  return total;
}

/** The counts come before any change, so a folder or file that cannot be opened
 * then has not stopped a deletion halfway. */
async function beforeAnyChange(count) {
  try { return await count(); } catch (error) {
    if (error instanceof DeleteRefused) throw error;
    return refuse(`The stored files could not be opened: ${error.message}. Nothing was changed.`);
  }
}

/** Google sign-ins to cancel. `shared` marks one that another workspace may
 * also use: cancelling it at Google could end both. */
const googleSignIns = (live, condition, others) => live.sql(`SELECT c.workspace_id, w.display_name AS workspace, c.provider, c.account,
    encode(s.iv, 'hex') AS iv, encode(s.ciphertext, 'hex') AS ciphertext,
    ${others ? `EXISTS (SELECT FROM noticeos.integration_connections o WHERE o.provider IN ('google', 'adsense') AND ${others}
      AND (o.account IS NULL OR c.account IS NULL OR lower(o.account) = lower(c.account)))` : 'false'} AS shared
  FROM noticeos.integration_connections c JOIN noticeos.workspaces w USING (workspace_id) LEFT JOIN LATERAL (SELECT iv, ciphertext FROM noticeos.connection_secrets
    WHERE workspace_id = c.workspace_id AND connection_id = c.connection_id ORDER BY secret_version DESC LIMIT 1) s ON true
 WHERE c.provider IN ('google', 'adsense') AND ${condition} ORDER BY w.display_name, c.provider`).map(row => ({ ...row, shared: row.shared === 't' }));

async function cancelGoogle(signIns, { credentialsKey, fetchImpl, withoutGoogle, say }) {
  const failed = [], cancelled = [];
  for (const { workspace_id: workspaceId, workspace, provider, account, iv, ciphertext, shared } of signIns) {
    const which = `${provider} of ${workspace}${account ? ` (${account})` : ''}`;
    if (shared) { say(`Not cancelled at Google: ${which}. Another workspace may use the same Google account, and cancelling could end both. The customer can remove Notice at https://myaccount.google.com/connections.`); continue; }
    if (!ciphertext) continue;
    try {
      const bytes = hex => Uint8Array.from(Buffer.from(hex, 'hex'));
      const fields = JSON.parse(new TextDecoder().decode(await unsealCredential(Uint8Array.from(Buffer.from(credentialsKey ?? '', 'base64')), bytes(iv), bytes(ciphertext),
        new TextEncoder().encode(JSON.stringify(['noticeos-credential/1', workspaceId, provider])))));
      const token = fields[GOOGLE_TOKENS[provider]];
      if (!token) continue;
      const answer = await fetchImpl(GOOGLE_REVOKE, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token }), signal: AbortSignal.timeout(20_000) });
      // Google answers "invalid_token" for one that is cancelled already.
      if (!answer.ok && (await answer.json().catch(() => null))?.error !== 'invalid_token') throw new Error();
      cancelled.push(which);
      say(`Cancelled at Google: ${which}.`);
    } catch { failed.push(which); }
  }
  if (!failed.length) return;
  if (!withoutGoogle) refuse(`Google did not confirm the end of ${failed.join(', ')}. No record or file was deleted.${cancelled.length ? ` Google has already ended ${cancelled.join(', ')}, so its collection has stopped.` : ''} Try again, or add --without-google to go on; the customer can then remove Notice at https://myaccount.google.com/connections.`);
  say(`Not cancelled at Google: ${failed.join(', ')}. Ask the customer to remove Notice at https://myaccount.google.com/connections.`);
}

/** The top-level names in the server's settings file whose value contains `text`. */
const settingsNaming = (settings, text) => Object.entries(settings).filter(([, value]) => JSON.stringify(value).toLowerCase().includes(text)).map(([key]) => key);
const readSettings = file => file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
/** What a settings file that still names the workspace means for the next start (withoutDeletedWorkspace). */
function leftoverLines(live, workspaceId, settings) {
  const names = settingsNaming(settings, workspaceId);
  if (!names.length) return [];
  const next = live.sql(`SELECT w.display_name AS name FROM noticeos_schedule.active_services() s JOIN noticeos.workspaces w USING (workspace_id)
    WHERE s.workspace_id::text NOT IN ('${workspaceId}', ${literal(settings.demoWorkspaceId ?? '')}) ORDER BY s.workspace_id LIMIT 1`)[0];
  return [`The server's customer-runtime.json names it in ${names.join(', ')}, and this command does not change that file. ${next
    ? `The app leaves the workspace out at its next start and puts ${next.name} in its place. Change the file on the same day.`
    : 'No other customer is active, so the app does not start again until the file names one.'}`];
}
const recordLines = rows => rows.map(({ subject, changed }) => `  ${subject}: ${several(changed, 'row')}`);

export async function deleteWorkspace(action, { live, workspaceId, files, cache, databaseUrl, reports, restored, settings, credentialsKey, withoutGoogle = false,
  deleted, ask, fetchImpl = fetch, waitMinutes = 20, pause = 5000, longestReading = LAST_READING_WAIT_MS, say = console.log, before = async () => {}, now = Date.now }) {
  if (!UUID.test(workspaceId)) refuse('Name the workspace by its id.');
  if (!cache) refuse("This delete-customer.sh is older than the server, and would leave the customer's calendar events and visitor numbers on its disk. Use the script from the commit of the server's version. Nothing was changed.");
  if (!databaseUrl) refuse('The app keeps calendar events and visitor numbers under its database address, and .dev.secrets.json has no DATABASE_URL. Nothing was changed.');
  const declared = readSettings(settings);
  if (declared.demoWorkspaceId === workspaceId) refuse('This is the public demo, and the app does not start without it. Take demoWorkspaceId out of customer-runtime.json first. Nothing was changed.');
  const database = describeStore(live), own = `workspace_id = '${workspaceId}'`;
  const [workspace] = live.sql(`SELECT display_name AS name, slug AS address, status FROM noticeos.workspaces WHERE ${own}`);
  const [claim] = live.sql(`SELECT slug AS address FROM noticeos_identity.workspace_address_claims WHERE ${own} ORDER BY slug LIMIT 1`);
  if (!workspace && !claim) refuse('This server has no workspace with that id.');
  const older = workspace ? olderFiles(live, workspaceId) : { all: false, named: [] };
  const folders = [reports, restored].filter(Boolean).map(folder => path.join(folder, workspaceId));
  const [stored, cached, kept] = await beforeAnyChange(async () => [await reportFiles({ files, workspaceId, older, commit: false }),
    await cachedReadings({ cache, databaseUrl, workspaceId, commit: false }), folders.map(folderSize)]);
  const signIns = workspace ? googleSignIns(live, `c.${own}`, `o.workspace_id <> '${workspaceId}'`) : [];

  const people = live.sql(`SELECT lower(u.email) AS email, u.id IN (SELECT id FROM (${leavingWith(workspaceId)}) l) AS leaving FROM noticeos_identity.auth_member m
    JOIN noticeos_identity.auth_user u ON u.id = m.user_id WHERE m.organization_id = '${workspaceId}' ORDER BY 1`);
  const rows = live.sql(Object.keys(database.tables).map(table => `SELECT 'noticeos.${table}' AS subject, count(*) AS changed FROM noticeos."${table}" WHERE ${own}`).join(' UNION ALL '))
    .filter(row => Number(row.changed));
  const leaving = people.filter(person => person.leaving === 't').map(person => person.email), staying = people.filter(person => person.leaving !== 't').map(person => person.email);
  const products = live.sql(`SELECT display_name AS name FROM noticeos.assets WHERE ${own} AND NOT is_os ORDER BY 1`).map(row => row.name);
  const connections = live.sql(`SELECT provider FROM noticeos.integration_connections WHERE ${own} ORDER BY 1`).map(row => row.provider);
  say([action === 'check' ? 'Nothing was changed. A deletion would remove this:' : 'This will be deleted:',
    workspace ? `Workspace: ${workspace.name} (address ${workspace.address}, ${workspace.status}).` : `Files of a workspace whose records are already deleted (address ${claim.address}).`,
    ...(products.length ? [`Products: ${products.join(', ')}.`] : []),
    ...(connections.length ? [`Connections: ${connections.join(', ')}.`] : []),
    ...(rows.length ? [`Records: ${several(rows.reduce((sum, row) => sum + Number(row.changed), 0), 'row')} in ${several(rows.length, 'table')}.`, ...recordLines(rows)] : []),
    `Report files: ${several(stored.files, 'file')}, ${several(stored.bytes, 'byte')}. Copies of its Cloudflare databases: ${several(stored.databases.files, 'file')}, ${several(stored.databases.bytes, 'byte')}.`,
    `Calendar events and visitor numbers kept for its pages: ${several(cached.files, 'file')}, ${several(cached.bytes, 'byte')}.`,
    `Report folders: ${several(kept[0]?.files ?? 0, 'file')}. Saved by an earlier restore: ${several(kept[1]?.files ?? 0, 'file')}.`,
    ...(leaving.length ? [`Accounts, because they are in no other workspace: ${leaving.join(', ')}.`] : []),
    ...(staying.length ? [`Members who keep their account, because they have or expect another workspace: ${staying.join(', ')}.`] : []),
    ...signIns.filter(row => row.shared).map(row => `Not cancelled at Google: ${row.provider}. Another workspace may use the same Google account.`),
    'These stay: its id and address, which nobody else can get; its tasks in Ntasks; and backups, until they expire.',
    ...leftoverLines(live, workspaceId, declared)].join('\n'));
  if (action === 'check') return { workspace, rows, products, connections, leaving, staying, stored, cached, kept };

  const expected = workspace ? workspace.name : claim.address;
  if ((await ask(`Type the workspace's ${workspace ? 'name' : 'address'} to delete it for good: `)).trim() !== expected) refuse('That is something else. Nothing was changed.');
  let closedHere = false, outcome = [];
  if (workspace) {
    try {
      // From here on the app may start without this workspace.
      if (deleted) noteDeletion(deleted, workspaceId, new Date(now()));
      if (workspace.status === 'active') {
        live.run(`UPDATE noticeos.workspaces SET status = 'suspended' WHERE ${own} AND status = 'active'`);
        closedHere = true;
        say('Closed the workspace. Every other workspace keeps running.');
      }
      await waitForJobs(live, workspaceId, { minutes: waitMinutes, pause, say, otherwise: 'Nothing was deleted. Try again.' });
      await cancelGoogle(signIns, { credentialsKey, fetchImpl, withoutGoogle, say });
    } catch (error) {
      if (closedHere) {
        live.run(`UPDATE noticeos.workspaces SET status = 'active' WHERE ${own} AND status = 'suspended'`);
        if (deleted) forgetDeletion(deleted, workspaceId);
      }
      throw error;
    }
  }
  const quiet = () => waitForJobs(live, null, { minutes: waitMinutes, pause, say, otherwise: 'Run the same command again to finish the deletion.' });
  const deleteFiles = async (older, late) => {
    await reportFiles({ files, workspaceId, older, commit: true, late, quiet, before });
    // A restore of the workspace that stopped can leave bytes that no entry names. Its own list, which goes with the folders, leads to them.
    const putBack = restored && path.join(restored, workspaceId, FILES_PUT_BACK);
    if (putBack && fs.existsSync(putBack)) for (const file of JSON.parse(fs.readFileSync(putBack, 'utf8')).flatMap(leftByRestore)) fs.rmSync(path.join(files, file), { force: true });
    for (const folder of folders) { await before('folders'); fs.rmSync(folder, { recursive: true, force: true }); }
  };
  if (workspace) {
    await deleteFiles(older);
    await before('records');
    outcome = live.script(deleteWorkspaceScript(workspaceId, database));
    await before('late files');
  }
  await lastReadingOver({ longest: longestReading, say });
  // The app may have finished writing a file after the first look.
  await deleteFiles({ all: false, named: [] }, Boolean(workspace));
  await cachedReadings({ cache, databaseUrl, workspaceId, commit: true, before,
    quiet: () => noReadingUnderWay(live, { minutes: waitMinutes, pause: Math.min(pause, 200), say, refuse }) });
  say([`Deleted${outcome.length ? ` ${several(outcome.reduce((sum, row) => sum + Number(row.changed), 0), 'row')}` : ''}. Write this on the customer's request: workspace ${workspaceId}, deleted ${new Date(now()).toISOString()}.`,
    'Now make a backup. After a restore of an older one, run this command again.'].join('\n'));
  return { outcome };
}

/** Where a record of a workspace that stays still contains the address: a note
 * or a setting somebody wrote, or a connection to something other than Google. */
function mentions(live, database, email) {
  const written = new Set(live.sql(`SELECT DISTINCT table_name AS name FROM information_schema.columns WHERE table_schema = 'noticeos' AND data_type IN ('text', 'json', 'jsonb', 'ARRAY')`).map(row => row.name));
  return live.sql(Object.keys(database.tables).filter(table => written.has(table)).map(table =>
    `SELECT 'noticeos.${table}' AS subject, w.display_name AS workspace, count(*) AS changed FROM noticeos."${table}" t JOIN noticeos.workspaces w USING (workspace_id)
      WHERE strpos(lower(t::text), ${literal(email)}) > 0${table === 'integration_connections' ? " AND t.provider NOT IN ('google', 'adsense')" : ''} GROUP BY 2`).join(' UNION ALL '));
}

export async function deletePerson(action, { live, settings, credentialsKey, withoutGoogle = false, ask, fetchImpl = fetch, say = console.log, before = async () => {}, now = Date.now }) {
  const address = async question => (await ask(question)).trim().toLowerCase();
  const email = await address("The person's email address: ");
  if (!EMAIL.test(email) || email.length > 320) refuse('That is not an email address.');
  const database = describeStore(live), people = `(${personRows(email)})`;
  const alone = live.sql(ownedAlone(people)).map(row => row.display_name);
  if (alone.length) refuse(`They are the only owner of ${alone.join(', ')}. Make another member an owner there, or delete that workspace first. Nothing was changed.`);
  const [found] = live.sql(`SELECT (SELECT count(*) FROM ${people} p WHERE id IS NOT NULL) AS accounts,
    (SELECT string_agg(w.display_name || ' (' || m.role || ')', ', ' ORDER BY w.display_name) FROM noticeos_identity.auth_member m JOIN noticeos.workspaces w ON w.workspace_id = m.organization_id
      WHERE m.user_id IN (SELECT id FROM ${people} p)) AS memberships,
    (SELECT count(*) FROM noticeos_identity.auth_session WHERE user_id IN (SELECT id FROM ${people} p)) AS sessions,
    (SELECT count(*) FROM noticeos_identity.auth_oauth_consent WHERE user_id IN (SELECT id FROM ${people} p)) AS agents,
    (SELECT count(*) FROM noticeos_identity.auth_invitation WHERE lower(email) = ${literal(email)}) AS invitations,
    (SELECT count(*) FROM noticeos_identity.platform_enrollment WHERE email = ${literal(email)}) AS enrollments`);
  const signIns = googleSignIns(live, `lower(c.account) = ${literal(email)}`, null), names = settingsNaming(readSettings(settings), email);
  const mentioned = mentions(live, database, email);
  // Google does not always say whose account it is, so such a connection could be theirs.
  const unnamed = live.sql(`SELECT c.provider, w.display_name AS workspace FROM noticeos.integration_connections c JOIN noticeos.workspaces w USING (workspace_id)
    WHERE c.provider IN ('google', 'adsense') AND c.account IS NULL ORDER BY 2, 1`);
  if (![found.accounts, found.invitations, found.enrollments].some(Number) && !signIns.length && !names.length && !mentioned.length) refuse('This server has no record of that address.');
  say([action === 'check' ? 'Nothing was changed. A deletion would remove this:' : 'This will be deleted:',
    `Accounts: ${found.accounts}. Sign-ins: ${found.sessions}. Agents they allowed: ${found.agents}. Invitations to this address: ${found.invitations}.`,
    ...(found.memberships ? [`Memberships: ${found.memberships}. Those workspaces stay.`] : []),
    ...signIns.map(row => `The ${row.provider} connection of ${row.workspace}, which is signed in with this address. To keep its collection going, ask an owner there to connect another Google account first.`),
    ...unnamed.map(row => `Stays: the ${row.provider} connection of ${row.workspace}. Its Google address is not recorded, so ask an owner there whether it is this one.`),
    'The record of past changes keeps an id number, which leads to nobody.',
    ...mentioned.map(row => `Stays: ${several(row.changed, 'row')} of ${row.subject} in ${row.workspace} with this address in it. ${row.subject === 'noticeos.config_changes' ? 'That is the record of past changes, which nobody edits.' : 'Ask an owner there to change it.'}`),
    ...(names.length ? [`Stays: their address in ${names.join(', ')} of the server's customer-runtime.json. Take it out by hand.`] : [])].join('\n'));
  if (action === 'check') return { found, signIns, unnamed, mentioned, names };
  if (await address('Type the address again to delete it for good: ') !== email) refuse('That is another address. Nothing was changed.');
  await cancelGoogle(signIns, { credentialsKey, fetchImpl, withoutGoogle, say });
  await before('records');
  const outcome = live.script(deletePersonScript(email));
  say(['Deleted:', ...recordLines(outcome), `Write this on the person's request: account deleted ${new Date(now()).toISOString()}.`,
    'Now make a backup. After a restore of an older one, run this command again.'].join('\n'));
  return { outcome };
}

export async function main(argv = process.argv.slice(2)) {
  const { positionals: [action, subject], values } = parseArgs({ args: argv, allowPositionals: true, options: { live: { type: 'string' }, files: { type: 'string' },
    cache: { type: 'string' }, reports: { type: 'string' }, restored: { type: 'string' }, deleted: { type: 'string' }, settings: { type: 'string' }, secrets: { type: 'string' }, 'without-google': { type: 'boolean', default: false } } });
  if (!['check', 'delete'].includes(action) || !subject) refuse('Use check or delete, with a workspace id or the word person.');
  const tools = findPsql() ?? refuse('This needs the app image, which has the Postgres client.');
  const input = readline.createInterface({ input: process.stdin });
  const lines = input[Symbol.asyncIterator]();
  try {
    const { CREDENTIALS_KEY: credentialsKey = null, DATABASE_URL: databaseUrl } = values.secrets ? JSON.parse(fs.readFileSync(values.secrets, 'utf8')) : {};
    const options = { ...values, live: restoreSession(tools, { host: values.live, database: 'noticeos' }), workspaceId: subject, withoutGoogle: values['without-google'],
      credentialsKey, databaseUrl,
      async ask(question) { process.stdout.write(question); const { value = '' } = await lines.next(); return value; } };
    await (subject === 'person' ? deletePerson : deleteWorkspace)(action, options);
  } finally { input.close(); }
}

if (import.meta.main) {
  main().catch(error => {
    console.error(error instanceof DeleteRefused || error instanceof RestoreRefused ? error.message
      : process.argv[2] === 'check' ? `The check stopped: ${error.message}` : `The deletion stopped: ${error.message}\nRun the same command again to finish it.`);
    process.exitCode = 1;
  });
}
