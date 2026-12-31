import { timingSafeEqual } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { backupFailureLabel, backupRunOutcome, readBackupFailureDetail } from '../packages/contract/src/backup-evidence.mts';
import { cloudflareAccountId, storedD1Selection, CLOUDFLARE_D1_TARGETS } from '../packages/contract/src/cloudflare-d1.mts';
import { containerBackupStatus, requestContainerBackup } from './container-backup-channel.mjs';
import { ntasksBackupAccess, ntasksBackupCredential, ntasksEndpoint, NTASKS_BACKUP_SCOPE_QUERY } from './ntasks-backup-access.mts';
import { firstNtasksBackupPage, takeNtasksExport } from './ntasks-backup.mjs';
import { readCustomerConnection, customerCredentialFields } from './customer-stored-connection.mjs';
import { DELETED_WORKSPACES, deletedSinceStart } from './customer-deleted-workspaces.mjs';

export const CUSTOMER_BACKUP_PATH = '/_noticeos/backup';
export const CUSTOMER_BACKUP_CLIENT = '/state/backup-client.json';
export const CUSTOMER_BACKUP_EFFECT_MS = 900_000;
const EXPORT_MS = 180_000;
const REQUEST_MS = 10_000;
const WAKE_MS = 60_000;
const MAIL_RETRY_MS = 5 * 60_000;
const FAIL_TASKS = Object.freeze({ ok: false, stage: 'taskHub', cause: 'stage_failed' });
const FAIL_WORKER = Object.freeze({ ok: false, stage: 'preparation', cause: 'worker_unavailable' });
const BUSY = Object.freeze({ ok: false, stage: 'preparation', cause: 'worker_busy' });

async function readJson(response, limit, signal) {
  if (!response.body) throw new Error('Empty Ntasks response.');
  const buffers = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    signal.throwIfAborted();
    bytes += chunk.length;
    if (bytes > limit) throw new Error('Ntasks response is too large.');
    buffers.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(buffers, bytes)));
}

export function customerBackupBearer(header, token) {
  if (typeof header !== 'string' || typeof token !== 'string' || !token.trim()) return false;
  const actual = Buffer.from(header);
  const wanted = Buffer.from(`Bearer ${token.trim()}`);
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

/** Only a designated workspace has a D1 Worker. The backup service still
 * asks twice for inventory when it is copying the server alone. */
export function customerBackupGateway(backup, trigger, header, proof) {
  return async request => {
    if (await backup.ownerless()) return request.method === 'GET' && !new URL(request.url).search
      ? Response.json({ error: 'not_connected' }, { status: 409 })
      : new Response(null, { status: 403 });
    request.headers.set(header, proof);
    return trigger.fetch(request);
  };
}

const utc = at => `${at.slice(0, 16).replace('T', ' ')} UTC`;

/** Fixed words, times and the server's own address. Nothing here comes from a workspace. */
function serverBackupMessage({ failedAt, detail }, lastGood, origin) {
  const failure = readBackupFailureDetail(detail);
  return { subject: `Backup failed on ${new URL(origin).hostname}`.slice(0, 128), text: [
    `The nightly backup of your Notice server ${origin} failed.`, '',
    `Backup of: ${utc(failedAt)}`,
    `What failed: ${failure ? backupFailureLabel(failure) : 'The cause was not recorded'}`,
    ...(detail?.startsWith('backup-copy:full-local') ? ['A complete backup was saved on the server before that.'] : []),
    lastGood ? `Last nightly backup that finished: ${utc(lastGood)}`
      : lastGood === null ? 'No nightly backup has finished since the workspace that owned the backups was deleted.'
      : 'The date of the last nightly backup that finished could not be read.', '',
    'You get this email because the workspace named in customer-runtime.json was deleted, so no workspace shows the backups.', '',
    'When the cause is fixed, run the installation\'s backup command on the server.',
    'The next email comes when a backup fails after one that finished.', ''].join('\n') };
}

/** Emails the server's operator that its backups fail, while no workspace owns
 * them. One email covers every failure until a backup finishes. `file` keeps that
 * over a restart, and an email the relay refused is sent again. The failure is
 * kept without an address `to` too, and an address that comes later is told of it.
 * `deletion()` names what left the backups without an owner, or is null while they
 * have one. Another deletion starts anew. */
function serverBackupNotice({ file, deletion, lastGood, origin, to, send, now, log }) {
  let state, retryAt = -Infinity, work = Promise.resolve();
  const inTurn = step => work = work.then(step).catch(() => log({ event: 'backup-notice', outcome: 'failed' }));
  const save = async next => {
    state = next;
    if (next === null) return rm(file, { force: true });
    await writeFile(file + '.next', JSON.stringify(next), { mode: 0o600 });
    await rename(file + '.next', file);
  };
  const load = async () => {
    if (state === undefined) {
      try { state = JSON.parse(await readFile(file, 'utf8')); } catch { state = null; }
    }
    if (!state) return;
    const finished = await lastGood();
    // An older version of the app finishes backups without this file.
    if (state.deletion !== deletion() || typeof state.failedAt !== 'string' || finished && finished >= state.failedAt) state = null;
  };
  const deliver = async () => {
    if (!to || !state || state.sentTo === to || now() < retryAt) return;
    retryAt = now() + MAIL_RETRY_MS;
    await send(serverBackupMessage(state, await lastGood(), origin));
    await save({ ...state, sentTo: to });
    log({ event: 'backup-notice', outcome: 'sent' });
  };
  return {
    /** Only a nightly failure starts one: whoever asks for a backup reads its result. */
    record: (result, scheduledAt) => inTurn(async () => {
      await load();
      if (result?.ok) { await save(null); return; }
      if (!scheduledAt || !deletion()) return;
      retryAt = -Infinity;
      await save({ deletion: deletion(), failedAt: scheduledAt, detail: backupRunOutcome(result).detail, sentTo: state?.sentTo ?? null });
      await deliver();
    }),
    tick: () => inTurn(async () => { await load(); await deliver(); }),
    whenIdle: () => work,
  };
}

/** `connections` is false when the workspace only stands in for a deleted one,
 * `leftOut`: its tasks and databases were never part of this server's backup.
 * The folder of `staging` also has the list of deleted workspaces, which tells
 * the running app that the owner of its backups was deleted. */
export function createCustomerBackup({ address, grantAddress, workspaceId, credentialsKey, ntasksOrigin, client, staging, connections = true, leftOut,
  fetchImpl = fetch, requestBackup = requestContainerBackup, backupStatus = containerBackupStatus, wait = delay }) {
  let active = false, healthy = false, runs = 0;
  let busySince, reportedBusyAt;
  let revision;
  // The deletion that left the backups without an owner, or null.
  let gone = connections ? null : leftOut ?? {};

  const lastNightly = staging + '.last-nightly';
  // The last one since the app started. On a full disk the file keeps an older one.
  let finished;
  /** Null when no nightly backup finished, undefined when that cannot be read. */
  const lastGood = async now => {
    if (finished) return finished;
    try {
      const at = await readFile(lastNightly, 'utf8');
      const time = Date.parse(at);
      return time <= now() && new Date(time).toISOString() === at ? at : undefined;
    }
    catch (error) { return error.code === 'ENOENT' ? null : undefined; }
  };

  const connection = async provider => gone ? null : readCustomerConnection({ address, workspaceId }, provider);

  async function taskSource(signal) {
    const row = await connection('ntasks');
    if (gone || !row && !ntasksOrigin) return { row: null, service: null };
    const held = await customerCredentialFields(row, credentialsKey);
    const credential = ntasksBackupCredential(held);
    if (!credential || !ntasksOrigin || ntasksEndpoint(held.NTASKS_URL)?.origin !== ntasksOrigin) throw new Error('Missing independent backup scope.');
    const call = async (pathname, body) => {
      const stop = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_MS)]);
      stop.throwIfAborted();
      const response = await fetchImpl(`${ntasksOrigin}${pathname}`, { method: body ? 'POST' : 'GET',
        redirect: 'error', signal: stop, headers: { authorization: `Bearer ${credential.token}`, accept: 'application/json',
          'x-ntasks-workspace': credential.workspaceId, ...(body ? { 'content-type': 'application/json' } : {}) }, body });
      if (response.status === 200) {
        return { status: 200, body: await readJson(response, body ? 65536 : 8 * 1024 * 1024, stop) };
      }
      let value;
      try { value = await readJson(response, 65536, stop); } catch { /* The status is already a failure. */ }
      const error = value?.error;
      if (response.status === 400 && error === 'invalid_request') return { status: 400, body: { error, detail: value.detail } };
      return { status: response.status, body: ['insufficient_scope', 'store_changed'].includes(error) ? { error } : null };
    };
    const access = await call('/api/mcp', NTASKS_BACKUP_SCOPE_QUERY);
    if (!ntasksBackupAccess(access.status, access.body, credential.workspaceId)) throw new Error('Unproven backup scope.');
    return { row, service: { call: ({ path }) => call(path) } };
  }

  async function inventory() {
    const row = await connection('cloudflare');
    if (!row) return null;
    const held = await customerCredentialFields(row, credentialsKey);
    const accountId = held.CLOUDFLARE_ACCOUNT_ID;
    const selection = storedD1Selection(held);
    if (!cloudflareAccountId(accountId) || !held.CLOUDFLARE_API_TOKEN
      || (Object.hasOwn(held, CLOUDFLARE_D1_TARGETS) && (!selection || selection.accountId !== accountId))) {
      throw new Error('Unreadable Cloudflare backup selection.');
    }
    return selection ?? { version: 1, accountId, targets: [] };
  }

  function taskRevision(row) {
    return row === null ? null : `${row.connection_id}/${row.secret_version}`;
  }

  async function check(signal = AbortSignal.timeout(WAKE_MS)) {
    const run = runs;
    healthy = false;
    try {
      if (!(await backupStatus(client)).available) return 'The configured backup worker is unavailable.';
      const source = await taskSource(signal);
      if (source.service) await firstNtasksBackupPage(source.service);
    } catch { return 'Verify the saved workspace connection and its separate backup-only Ntasks credential.'; }
    try {
      await inventory();
    } catch { return 'Verify the saved Cloudflare connection and backup selection.'; }
    // A backup that ran meanwhile has the later word.
    if (run === runs) healthy = true;
    return null;
  }

  return {
    /** Whether the app started without an owner of the backups. */
    serverOnly: !connections,
    /** Whether no workspace owns the backups now. It stays as it is during a
     * backup, whose parts all have to be of one kind. */
    async ownerless() {
      if (connections && !active) {
        const found = await deletedSinceStart(path.join(path.dirname(staging), DELETED_WORKSPACES), { workspaceId, grantAddress });
        if (!active) gone = found;
      }
      return gone !== null;
    },
    // Without a designated workspace the server has no customer journal to use for
    // restart catch-up. Keep only the last completed nightly occurrence beside staging.
    async serverNightly(scheduledAt, signal, now = Date.now) {
      if (await lastGood(now) === scheduledAt) return null;
      const result = await this.run(signal);
      if (result.cause === 'worker_busy') {
        // An interrupted app can leave the worker finishing its copy. A stale
        // request can also block it indefinitely. Report that once per night.
        const at = now();
        busySince ??= at;
        if (at - busySince < CUSTOMER_BACKUP_EFFECT_MS || reportedBusyAt === scheduledAt) {
          return { ...result, waiting: true };
        }
        healthy = false;
        reportedBusyAt = scheduledAt;
        return result;
      }
      busySince = reportedBusyAt = undefined;
      if (result.ok) {
        finished = scheduledAt;
        try {
          await writeFile(lastNightly + '.next', scheduledAt, { mode: 0o600 });
          await rename(lastNightly + '.next', lastNightly);
        } catch { /* The backup is complete. Without its date, a restart may make it again. */ }
      }
      return result;
    },
    operatorNotice: ({ origin, to, send, now, log }) => serverBackupNotice({ file: staging + '.operator-notice', origin, to, send, now, log,
      deletion: () => gone && `${gone.workspaceId} ${gone.day}`,
      // A backup under a named workspace leaves no date here, so one from before this deletion is not the last.
      async lastGood() { const at = await lastGood(now); return at && at < gone?.day ? null : at; } }),
    healthy: () => healthy,
    check,
    /** The worker or Ntasks can be away for a moment while the app starts, so
     * a failed first check repeats until it passes. A backup ends this: its own
     * result then stands, and a later check must not hide that it failed. */
    async recover(signal) {
      for (let pause = 5_000; !healthy && runs === 0; pause = Math.min(pause * 2, 300_000)) {
        try { await wait(pause, undefined, { signal, ref: false }); } catch { return; }
        if (!healthy && runs === 0) await check(AbortSignal.any([signal, AbortSignal.timeout(WAKE_MS)]));
      }
    },
    inventory,
    async sameTaskRevision() {
      // Inventory is checked twice by the worker. The late check keeps a
      // reconnected task store out of a set whose Postgres dump may name it.
      try { return revision !== undefined && revision === taskRevision(await connection('ntasks')); }
      catch { return false; }
    },
    async run(signal) {
      if (active) return BUSY;
      active = true;
      runs += 1;
      let exported;
      try {
        if (!(await backupStatus(client)).available) { healthy = false; return FAIL_WORKER; }
        const exportSignal = AbortSignal.any([signal, AbortSignal.timeout(EXPORT_MS)]);
        let source;
        try {
          source = await taskSource(exportSignal);
          if (source.service) {
            exported = await takeNtasksExport(source.service, staging);
            if (!exported.file) throw new Error('Incomplete Ntasks export.');
          }
          const latest = await connection('ntasks');
          if (taskRevision(latest) !== taskRevision(source.row)) {
            throw new Error('Connection changed during export.');
          }
          exportSignal.throwIfAborted();
          revision = taskRevision(source.row);
        } catch { healthy = false; return FAIL_TASKS; }
        const result = await requestBackup(client, { customer: true, signal, ...(source.service ? { tasks: 'ntasks', tasksExport: exported.file } : {}) });
        // The server clock retries while a previous app's request is still running.
        if (!gone || result.cause !== 'worker_busy') healthy = result.ok;
        if (result.ok) busySince = reportedBusyAt = undefined;
        const { ok, stage, cause, backup } = result;
        return { ok, ...(stage ? { stage, cause } : {}), ...(backup ? { backup } : {}),
          ...(result.unconfirmed || cause === 'worker_timeout' ? { unconfirmed: true } : {}) };
      } catch { healthy = false; return FAIL_WORKER; }
      finally {
        try { if (exported?.dir) await rm(exported.dir, { recursive: true, force: true }); }
        finally { revision = undefined; active = false; }
      }
    },
  };
}
