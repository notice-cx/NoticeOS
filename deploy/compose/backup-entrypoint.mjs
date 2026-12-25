import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { BACKUP_PATHS, readBackupWorker, backupWorkerEnvironment } from '../../scripts/container-backup-profile.mjs';
import { readBackupClient, tasksExportFile } from '../../scripts/container-backup-channel.mjs';
import { endCutOffRequest, serviceBackupRequest, takeWorkerLock } from '../../scripts/container-backup-worker.mjs';
import { backupNamespace } from '../../scripts/backup-claim.mjs';
import { runBackup } from '../../scripts/host-backup.mjs';
import { createCloudflareD1BackupClient } from '../../scripts/cloudflare-d1-backup.mjs';

export async function main() {
  let worker, client, namespace, lock, holder;
  try {
    if (process.platform !== 'linux' || process.getuid() !== 0) throw new Error();
    worker = readBackupWorker(); client = await readBackupClient(BACKUP_PATHS.client);
    namespace = await backupNamespace();
    await fs.mkdir(BACKUP_PATHS.exporterHome, { recursive: true, mode: 0o700 });
    await fs.chown(BACKUP_PATHS.exporterHome, worker.clientUid, worker.clientGid);
    const selected = backupWorkerEnvironment();
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, selected);
    lock = takeWorkerLock(client);
    if (!lock) { process.stderr.write('Backup worker refused: another worker already serves this request folder.\n'); return 1; }
    holder = await lock.holder();
  } catch { process.stderr.write('Backup worker refused: prepare its private profile, mounts and credentials.\n'); return 1; }
  let stopping = false;
  const stop = () => { stopping = true; };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
  const publish = async ready => {
    const temporary = path.join(BACKUP_PATHS.transport, `.worker-health-${randomUUID()}`);
    try {
      await fs.writeFile(temporary, JSON.stringify({ format: 'noticeos-backup-worker-health-v1', namespace,
        pid: process.pid, ready, updatedAt: new Date().toISOString() }) + '\n', { flag: 'wx', mode: 0o600 });
      await fs.chown(temporary, client.uid, client.gid);
      await fs.rename(temporary, path.join(BACKUP_PATHS.transport, 'worker-health.json'));
    } finally { await fs.rm(temporary, { force: true }); }
  };
  let heartbeat = Promise.resolve();
  const timer = setInterval(() => { heartbeat = heartbeat.then(() => publish(true)).catch(() => { stopping = true; }); }, 2000);
  try {
    await publish(true);
    if (!await endCutOffRequest(client, holder)) process.stderr.write('Backup worker: an earlier request is still marked as running and nothing proves that its worker stopped. deploy/compose/backup.README.md says how to clear it.\n');
    while (!stopping) {
      await serviceBackupRequest(client, request => runBackup({ repoRoot: '/state', retentionDays: worker.retentionDays, transport: 'container', customer: request.customer === true,
        ...(request.tasks === 'ntasks' ? { taskHub: 'ntasks', tasksExport: tasksExportFile(client) } : {}) }, request.customer
        ? { cloudflareD1: createCloudflareD1BackupClient({ repoRoot: '/state', transport: 'container', requestId: request.id }) } : {}), { holder });
      if (!stopping) await new Promise(resolve => setTimeout(resolve, 250));
    }
    return 0;
  } catch { process.stderr.write('Backup worker stopped: review its protected request before retrying.\n'); return 1; }
  finally {
    clearInterval(timer); await heartbeat;
    try { await publish(false); } catch { /* Health becomes stale if its mount was lost. */ }
    process.off('SIGTERM', stop); process.off('SIGINT', stop);
    lock.release();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
