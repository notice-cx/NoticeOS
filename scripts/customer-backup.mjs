import { timingSafeEqual } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { cloudflareAccountId, storedD1Selection, CLOUDFLARE_D1_TARGETS } from '../packages/contract/src/cloudflare-d1.mjs';
import { containerBackupStatus, requestContainerBackup } from './container-backup-channel.mjs';
import { ntasksBackupAccess, ntasksBackupCredential, ntasksEndpoint, NTASKS_BACKUP_SCOPE_QUERY } from './ntasks-backup-access.mjs';
import { firstNtasksBackupPage, takeNtasksExport } from './ntasks-backup.mjs';
import { readCustomerConnection, customerCredentialFields } from './customer-stored-connection.mjs';

export const CUSTOMER_BACKUP_PATH = '/_noticeos/backup';
export const CUSTOMER_BACKUP_CLIENT = '/state/backup-client.json';
export const CUSTOMER_BACKUP_EFFECT_MS = 900_000;
const EXPORT_MS = 180_000;
const REQUEST_MS = 10_000;
const WAKE_MS = 60_000;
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
  if (backup.serverOnly) return request => request.method === 'GET' && !new URL(request.url).search
    ? Response.json({ error: 'not_connected' }, { status: 409 })
    : new Response(null, { status: 403 });
  return request => {
    request.headers.set(header, proof);
    return trigger.fetch(request);
  };
}

/** `connections` is false when the workspace only stands in for a deleted one:
 * its tasks and databases were never part of this server's backup. */
export function createCustomerBackup({ address, workspaceId, credentialsKey, ntasksOrigin, client, staging, connections = true,
  fetchImpl = fetch, requestBackup = requestContainerBackup, backupStatus = containerBackupStatus, wait = delay }) {
  let active = false, healthy = false, runs = 0;
  let busySince, reportedBusyAt;
  let revision;

  const connection = async provider => connections ? readCustomerConnection({ address, workspaceId }, provider) : null;

  async function taskSource(signal) {
    const row = await connection('ntasks');
    if (!connections || !row && !ntasksOrigin) return { row: null, service: null };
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
    // Without a designated workspace the server has no customer journal to use for
    // restart catch-up. Keep only the last completed nightly occurrence beside staging.
    serverOnly: !connections,
    async serverNightly(scheduledAt, signal, now = Date.now) {
      const last = staging + '.last-nightly';
      try {
        if ((await readFile(last, 'utf8')) === scheduledAt) return null;
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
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
        await writeFile(last + '.next', scheduledAt, { mode: 0o600 });
        await rename(last + '.next', last);
      }
      return result;
    },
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
        if (connections || result.cause !== 'worker_busy') healthy = result.ok;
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
