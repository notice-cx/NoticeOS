import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { request } from 'node:http';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { isPrivateTowerOrigin } from '../../scripts/browser-request-policy.mjs';
import { isTunnelOrigin } from '../../scripts/customer-tunnel.mjs';
import { NEW_INSTALL_NAMES, readResourceNames } from '../../scripts/resource-names.mjs';
import { ContainerRefusal } from './development.mjs';
import { CUSTOMER_BACKUP_CLIENT, CUSTOMER_BACKUP_EFFECT_MS, CUSTOMER_BACKUP_PATH } from '../../scripts/customer-backup.mjs';
import { offsiteLeftoversLine } from '../../packages/contract/src/backup-evidence.mjs';
import { D1_FAILURE_LABELS } from '../../packages/contract/src/cloudflare-d1.mjs';
import { removeRequestTrace } from '../../scripts/request-trace.mjs';
import { customerDataForSeoFacts } from '../../scripts/customer-collection-policy.mjs';
import { CUSTOMER_CAPACITY_PATH, CUSTOMER_COLLECT_PATH } from '../../scripts/customer-collection.mjs';
import { DELETED_WORKSPACES, leftOutLine } from '../../scripts/customer-deleted-workspaces.mjs';
import { keepLog, relayOutput } from '../../scripts/customer-kept-log.mjs';
import { writeCustomerLog } from '../../scripts/customer-log.mjs';
import { collectPastDays, parseArgs, pastDaysJobArgs } from '../../scripts/signal-collect.mjs';

const marker = '/state/installation/customer-runtime.enabled';
const selected = '/tmp/noticeos-running-profile';
const format = 'noticeos-compose-customer/1';
const artifactRoot = '/opt/noticeos/customer-artifacts';
const customerState = '/state/.local/compose-customer';
export const customerReadinessPath = '/_noticeos/ready';

function privateText(io, file, limit) {
  const stat = io.lstatSync(file);
  if (!stat.isFile() || stat.mode & 0o077 || stat.uid !== process.getuid() || stat.size > limit) {
    throw new ContainerRefusal('Customer profile declarations must be private regular files.');
  }
  return io.readFileSync(file, 'utf8');
}

export function selectedCustomerProfile(io = { lstatSync, readFileSync }) {
  try {
    if (privateText(io, marker, 64) !== `${format}\n`) throw new ContainerRefusal('The customer profile selection is invalid.');
    return 'customer';
  } catch (error) {
    if (error.code === 'ENOENT') return 'standalone';
    throw error;
  }
}

function containerStart(io) {
  const stat = io.readFileSync('/proc/1/stat', 'utf8');
  const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  if (!/^\d+$/u.test(start ?? '')) throw new ContainerRefusal('The container start cannot be established.');
  return start;
}

export function recordContainerProfile(profile) {
  const temporary = `${selected}.${randomUUID()}`;
  try {
    writeFileSync(temporary, `${containerStart({ readFileSync })} ${profile}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, selected);
  } finally { rmSync(temporary, { force: true }); }
}

export function runningContainerProfile(io = { lstatSync, readFileSync }) {
  try {
    const value = privateText(io, selected, 64).trim();
    const [start, profile, extra] = value.split(' ');
    if (/^\d+$/u.test(start) && ['customer', 'standalone'].includes(profile) && extra === undefined) {
      return start === containerStart(io) ? profile : null;
    }
  } catch (error) { if (error.code === 'ENOENT') return null; }
  throw new ContainerRefusal('The running application profile cannot be established.');
}

export function composeCustomerPlan(env, towerOrigin) {
  const port = Number(env.NOTICEOS_HOST_TOWER_PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || String(port) !== env.NOTICEOS_HOST_TOWER_PORT) {
    throw new ContainerRefusal('Customer mode needs the published Tower port.');
  }
  const address = env.NOTICEOS_HOST_TOWER_ADDRESS;
  const googleSetup = env.NOTICEOS_CUSTOMER_GOOGLE_SETUP === '1';
  if (googleSetup && address !== '127.0.0.1') throw new ContainerRefusal('Google setup needs a loopback-only Tower port.');
  const local = { root: '/opt/noticeos', url: `http://127.0.0.1:${port}`, port, doorPort: 5173 };
  if (towerOrigin === undefined && address === '127.0.0.1') return googleSetup ? { ...local, googleSetup } : local;
  const hosts = (env.TOWER_ALLOWED_HOSTS ?? '').split(/[,\s]+/u);
  if (isTunnelOrigin(towerOrigin)) {
    if (address !== '127.0.0.1' || googleSetup || !hosts.includes(new URL(towerOrigin).hostname)) {
      throw new ContainerRefusal('HTTPS requires a loopback-only Tower port, an allowed hostname and Google setup mode off.');
    }
    return { ...local, url: towerOrigin, tunnelOrigin: towerOrigin };
  }
  if (!isPrivateTowerOrigin(towerOrigin)) throw new ContainerRefusal('Set towerOrigin to an exact HTTPS or home-network Tower address.');
  const url = new URL(towerOrigin);
  if (url.port !== String(port) || !hosts.includes(url.hostname)
    || (address !== '0.0.0.0' && address !== '127.0.0.1' && !(isIP(address) === 4 && isPrivateTowerOrigin(`http://${address}:${port}`)))) {
    throw new ContainerRefusal('The home-network Tower address must match the published port and an allowed installation host.');
  }
  if (googleSetup) return { ...local, googleSetup, savedTowerOrigin: towerOrigin };
  return { ...local, url: towerOrigin, localTowerOrigin: towerOrigin };
}

// Linux reports the default IPv4 route in network-interface byte order.
export function composeBridgePeer(routeTable) {
  const gateways = routeTable.trim().split('\n').slice(1).flatMap(line => {
    const [, destination, gateway, flags, , , , mask] = line.trim().split(/\s+/u);
    if (destination !== '00000000' || mask !== '00000000' || !/^[0-9a-f]{8}$/iu.test(gateway ?? '')
      || !/^[0-9a-f]{4}$/iu.test(flags ?? '') || (Number.parseInt(flags, 16) & 3) !== 3) return [];
    const address = Array.from(Buffer.from(gateway, 'hex')).reverse().join('.');
    return isIP(address) === 4 && !/^(?:0|127|22[4-9]|2[3-5][0-9])\./u.test(address) ? [address] : [];
  });
  if (gateways.length !== 1) throw new ContainerRefusal('Customer mode requires one unambiguous IPv4 Compose gateway.');
  return gateways[0];
}

/** The local state the customer runtime opens. It is the folder the same
 * installation used before customer mode, so it can hold a record of request
 * addresses from then. This runtime writes none. */
export function composeArchiveState(home, io, makeDirectory) {
  const locations = ['.wrangler', '.wrangler/state', '.wrangler/state/v3'].map(folder => path.join(home, folder));
  for (const folder of locations) {
    makeDirectory(folder);
    const stat = io.lstatSync(folder);
    if (!stat.isDirectory() || stat.uid !== process.getuid()) throw new ContainerRefusal('The existing application archive path is unavailable.');
  }
  removeRequestTrace(locations[1]);
  return locations[2];
}

/** Whether every other workspace of this database was created in the Tower by this server's operator. */
async function createdBeside(operating, trustedOrigin, localTowerOrigin) {
  const { openIdentity } = await import('../../packages/postgres/src/identity.mjs');
  const identity = await openIdentity({ connectionString: operating.identityAddress, sessionSecret: operating.identitySecret, trustedOrigin, localTowerOrigin });
  try { return await identity.onlyCreatedBeside(operating.workspaces[0].workspaceId); }
  finally { await identity.close(); }
}

export async function verifyComposeCustomerWorkspace(origin, operating, localTowerOrigin) {
  const { openStore } = await import('../../packages/postgres/src/store.mjs');
  const { openWorkspaceServiceGrant } = await import('../../packages/postgres/src/service-grant.mjs');
  const { openIdentity } = await import('../../packages/postgres/src/identity.mjs');
  const { workspaceId, serviceId } = operating.workspaces[0];
  if (operating.demoWorkspaceId !== undefined) {
    const { openCustomerDemo } = await import('../../scripts/customer-demo.mjs');
    try {
      const visitor = await openCustomerDemo(operating, origin, localTowerOrigin);
      await visitor.close();
    } catch { throw new ContainerRefusal('Check the customer address and the separate public demo workspace.'); }
  } else if (!operating.leftOut) {
    const store = openStore(operating.address, { maxConnections: 1 });
    try {
      if (await store.onlyWorkspace().catch(() => null) !== workspaceId && !await createdBeside(operating, origin, localTowerOrigin)) throw new Error('workspace');
    } catch { throw new ContainerRefusal('The existing database must contain exactly the prepared customer workspace, and beside it only workspaces created in the Tower.'); }
    finally { await store.close(); }
  }
  const grant = openWorkspaceServiceGrant({ connectionString: operating.grantAddress, workspaceId, principalId: serviceId });
  try {
    const facts = await grant.facts();
    if (facts?.workspaceStatus !== 'active' || !facts.actions.includes('workflows.run')) throw new Error('grant');
  } catch { throw new ContainerRefusal('The prepared workspace needs its active customer schedule grant.'); }
  finally { await grant.close(); }
  let identity;
  try {
    identity = await openIdentity({ connectionString: operating.identityAddress, sessionSecret: operating.identitySecret, trustedOrigin: origin, localTowerOrigin });
    if ((await identity.workspaceSummary(workspaceId))?.status !== 'active') throw new Error('identity');
  } catch { throw new ContainerRefusal('The prepared identity role cannot read the enrolled customer workspace.'); }
  finally { await identity?.close(); }
}

/** Check the selected effects without contacting a site, Discord or the task service. */
export async function verifyComposeCustomerFollowups(operating) {
  const { workspaceId } = operating.workspaces[0];
  const notices = operating.revenueNotices?.filter(entry => entry.workspaceId === workspaceId) ?? [];
  const filing = operating.taskFollowups?.find(entry => entry.workspaceId === workspaceId);
  if (notices.length) {
    try {
      const { readCustomerConnection, customerCredentialFields } = await import('../../scripts/customer-stored-connection.mjs');
      const { approvedNotice } = await import('../../scripts/customer-collection-policy.mjs');
      const row = await readCustomerConnection({ address: operating.address, workspaceId }, 'discord');
      const fields = await customerCredentialFields(row, operating.credentialsKey);
      const { webhookRouting } = await import('../../packages/contract/src/webhook-routing.mjs');
      const saved = webhookRouting(fields)?.destinations.map(({ url }) => new URL(url)) ?? [];
      if (!notices.every(notice => saved.some(url => approvedNotice([notice], url)))) throw new Error();
    } catch { throw new ContainerRefusal('Save each webhook listed in revenueNotices under Integrations before enabling messages.'); }
  }
  if (filing) {
    const { openWorkspaceServiceGrant } = await import('../../packages/postgres/src/service-grant.mjs');
    const grant = openWorkspaceServiceGrant({ connectionString: operating.grantAddress, workspaceId, principalId: filing.serviceId });
    try {
      const facts = await grant.facts();
      if (facts?.workspaceStatus !== 'active' || !['workflows.run', 'tasks.write'].every(action => facts.actions.includes(action))) throw new Error();
    } catch { throw new ContainerRefusal('Prepare the dedicated automatic task grant with workflows.run and tasks.write.'); }
    finally { await grant.close(); }
  }
}

const WAITS_FOR_CONNECTION = { clarity: 'Microsoft Clarity', mercury: 'Mercury', adsense: 'Google AdSense', crux: 'Page speed (Chrome UX Report)' };

/** Refuses settings that cannot collect, and returns a line for each provider
 * that is on but waits for a person to connect it. */
export async function verifyComposeCustomerCollection(operating) {
  const connectable = Object.keys(WAITS_FOR_CONNECTION).filter(provider => operating.collectorProviders.includes(provider));
  const tempo = operating.collectorProviders.includes('tempo-mpp');
  const workspaceId = operating.workspaces[0].workspaceId;
  const paid = operating.paidDataForSeo?.find(approval => approval.workspaceId === workspaceId);
  const waiting = [];
  if (!connectable.length && !tempo && !paid) return waiting;
  const { openWorkspaceStore } = await import('../../packages/postgres/src/store.mjs');
  const store = openWorkspaceStore(operating.address, { workspaceId, maxConnections: 1 });
  try {
    if (connectable.length) {
      const connected = new Set((await store.read(tx => tx.query(`SELECT DISTINCT c.provider FROM noticeos.integration_connections c
        JOIN noticeos.connection_secrets s USING(workspace_id,connection_id)
        WHERE c.workspace_id=$1::uuid AND c.provider=ANY($2::text[])`, [tx.workspaceId, connectable]))).map(row => row.provider));
      for (const provider of connectable.filter(name => !connected.has(name))) {
        waiting.push(`${WAITS_FOR_CONNECTION[provider]} is on and waits for a connection. An owner or operator connects it in Integrations, and it collects nothing until then.`);
      }
    }
    if (tempo) {
      const [saved] = await store.read(tx => tx.query(`SELECT 1 FROM noticeos.config_documents
        WHERE workspace_id=$1::uuid AND document_key='integrations' AND body->'tempoMpp'->>'enabled'='true'`, [tx.workspaceId]));
      if (!saved) waiting.push('Tempo is on and waits for its settings. An owner or operator saves the wallet and turns on collection in Integrations, and it collects nothing until then.');
    }
    if (paid) {
      const facts = await customerDataForSeoFacts(store, paid);
      if (!facts.budgetReady) throw new ContainerRefusal('Apply the DataForSEO budget migrations with the operator migration command before enabling paid collection.');
      if (!facts.connectionMatches) throw new ContainerRefusal('Review the saved DataForSEO connection and renew its paid scheduling approval.');
      if (!facts.savedCap) throw new ContainerRefusal('Save a positive monthly data cap in Settings before scheduling paid DataForSEO.');
      if (facts.eligibleAssets.length !== paid.assets.length) throw new ContainerRefusal('Review the assets selected for paid DataForSEO. Include only eligible assets in this workspace.');
    }
  } finally { await store.close(); }
  return waiting;
}

export function composeArchiveBucket(installationDir) {
  try {
    const names = readResourceNames({ env: { NOTICEOS_INSTALLATION_DIR: installationDir } });
    return names.rawSignalsBucket ?? NEW_INSTALL_NAMES.rawSignalsBucket;
  } catch {
    throw new ContainerRefusal('The installation’s resource-names.json must identify its existing archive bucket.');
  }
}

async function prepareCustomer() {
  const { containerBackupStatus } = await import('../../scripts/container-backup-channel.mjs');
  const { createCustomerBackup } = await import('../../scripts/customer-backup.mjs');
  const { readComposeCustomerOperating, withoutDeletedWorkspace } = await import('../../scripts/local-customer-operating.mjs');
  const io = { lstatSync, readFileSync };
  const config = JSON.parse(privateText(io, '/state/installation/customer-runtime.json', 32768));
  const plan = composeCustomerPlan(process.env, config.towerOrigin);
  const archiveBucket = composeArchiveBucket('/state/installation');
  const backupStatus = await containerBackupStatus(CUSTOMER_BACKUP_CLIENT);
  const bridgePeer = composeBridgePeer(readFileSync('/proc/net/route', 'utf8'));
  const bootstrap = JSON.parse(privateText(io, '/state/workers/ingest/.dev.secrets.json', 16384));
  const operating = await withoutDeletedWorkspace(readComposeCustomerOperating('/state/installation/customer-runtime.json', plan, bootstrap),
    path.join(customerState, DELETED_WORKSPACES), plan.url, plan.localTowerOrigin);
  await verifyComposeCustomerWorkspace(plan.url, operating, plan.localTowerOrigin);
  const backup = backupStatus.configured ? {
    ...createCustomerBackup({ ...operating, workspaceId: operating.workspaces[0].workspaceId, connections: !operating.leftOut, client: CUSTOMER_BACKUP_CLIENT,
      staging: `${customerState}/backup-staging` }),
    client: CUSTOMER_BACKUP_CLIENT, operatorToken: bootstrap.OPERATOR_TOKEN,
  } : undefined;
  return { plan, operating, bridgePeer, archiveBucket, backup, operatorToken: bootstrap.OPERATOR_TOKEN };
}

async function runCustomer(stop) {
  const { existsSync } = await import('node:fs');
  const { openCustomerTarget } = await import('../../scripts/local-customer-operating.mjs');
  const { startPreparedCustomer } = await import('../../scripts/local-customer-attach.mjs');
  const { privateDirectory } = await import('../../scripts/local-customer.mjs');
  if (selectedCustomerProfile() !== 'customer') throw new ContainerRefusal('The customer profile was not selected.');
  const selection = lstatSync(marker);
  const activation = `${selection.ino}/${selection.mtimeMs}`;
  const { plan, operating, bridgePeer, archiveBucket, backup, operatorToken } = await prepareCustomer();
  if (operating.leftOut) process.stderr.write(`${leftOutLine(operating.leftOut, { backup })}\n`);
  const state = customerState;
  privateDirectory(state, !existsSync(state));
  const workerState = composeArchiveState('/state', { lstatSync }, folder => { if (!existsSync(folder)) mkdirSync(folder, { mode: 0o700 }); });
  const launch = async artifactRoot => {
    const db = await openCustomerTarget(plan, operating, path.join(state, 'customer'), path.join(state, 'target.json'), { activation, backup: Boolean(backup) });
    // A backed-up store remains accessible so its owner can replace a revoked credential.
    let backupProblem;
    try {
      backupProblem = await backup?.check(db.signal);
      if (backupProblem) process.stderr.write(`NoticeOS backup unavailable. ${backupProblem} Checking again until it works.\n`);
    } catch (error) { await db.close(); throw error; }
    const app = await startPreparedCustomer(plan, db, { deployment: {
      artifactRoot, archiveBucket, workerState, listenPort: 5173, bridgePeer, backup, operatorToken,
    } });
    if (backupProblem) void backup.recover(db.signal);
    return app;
  };
  if (process.env.NOTICEOS_LIVE_SOURCE_ROOT) {
    const { runLiveCustomer } = await import('../../scripts/customer-development.mjs');
    return runLiveCustomer({ root: plan.root, state, launch, stop });
  }
  const app = await launch(artifactRoot);
  try {
    await stop;
    return 0;
  } finally { await app.close(); }
}

/** One operator request to the running app, which answers these paths only from
 * inside its own container. Resolves with the JSON answer and its status. */
async function askRunningApp(pathname, { operatorToken, send = request, body = '', timeoutMs, statuses, limit = 65536 }) {
  const token = operatorToken ?? JSON.parse(privateText({ lstatSync, readFileSync }, '/state/workers/ingest/.dev.secrets.json', 16384)).OPERATOR_TOKEN;
  if (typeof token !== 'string' || !token.trim() || /[\r\n]/u.test(token)) throw new ContainerRefusal('The prepared operator access token is missing.');
  const signal = AbortSignal.timeout(timeoutMs);
  return new Promise((resolve, reject) => {
    const call = send(`http://127.0.0.1:5173${pathname}`, { method: 'POST', signal,
      headers: { host: '127.0.0.1:5173', authorization: `Bearer ${token.trim()}`, 'content-length': String(Buffer.byteLength(body)),
        ...(body ? { 'content-type': 'application/json' } : {}) } }, async response => {
      try {
        if (!statuses.includes(response.statusCode) || response.headers['content-type'] !== 'application/json') throw new Error();
        const chunks = [];
        let bytes = 0;
        for await (const chunk of response) {
          bytes += chunk.length;
          if (bytes > limit) throw new Error();
          chunks.push(chunk);
        }
        resolve({ status: response.statusCode, result: JSON.parse(Buffer.concat(chunks)) });
      } catch (error) { response.destroy(); reject(error); }
    });
    call.once('error', reject);
    call.end(body);
  });
}

export async function runCustomerBackupCommand({ operatorToken, send } = {}) {
  const { status, result } = await askRunningApp(CUSTOMER_BACKUP_PATH, { operatorToken, send, timeoutMs: CUSTOMER_BACKUP_EFFECT_MS + 5000, statuses: [200, 503] });
  if (result?.ok !== (status === 200)) throw new Error();
  return result;
}

// Longer than one report may run, and short enough that two fit in the time
// `noticeos collect` waits for them.
const COLLECT_ANSWER_MS = 14 * 60_000;

/** Past days of the visitor reports, one report after the other. Resolves with
 * how many days are still missing. */
export function runCustomerCollectCommand(args, { operatorToken, send, now, out } = {}) {
  return collectPastDays(parseArgs(pastDaysJobArgs(args, { now }), { now }), { out, async ask(body) {
    let answer;
    try {
      answer = await askRunningApp(CUSTOMER_COLLECT_PATH, { operatorToken, send, body: JSON.stringify(body), timeoutMs: COLLECT_ANSWER_MS, statuses: [200, 409, 422] });
    } catch (error) {
      if (error instanceof ContainerRefusal) throw error;
      throw new ContainerRefusal(`The app did not answer for ${body.families[0]}. Days already saved are kept: check that the app is running, then run the same command again.`);
    }
    if (answer.status !== 200) throw new ContainerRefusal(answer.result.detail);
    return answer.result;
  } });
}

/** Each workspace's table sizes, for `noticeos capacity`. */
export async function readCustomerCapacityCommand({ operatorToken, send } = {}) {
  try {
    return (await askRunningApp(CUSTOMER_CAPACITY_PATH, { operatorToken, send, timeoutMs: 170_000, statuses: [200], limit: 8 * 1024 * 1024 })).result;
  } catch (error) {
    if (error instanceof ContainerRefusal) throw error;
    throw new ContainerRefusal('The app did not answer. Check that `noticeos status` shows it healthy, then run this again.');
  }
}

function reportRefusal(error) {
  const documented = ['ContainerRefusal', 'CustomerOperatingRefused'].includes(error?.constructor?.name);
  process.stderr.write(`NoticeOS customer runtime refused. ${documented ? error.message : 'Check the prepared app, database roles and scheduler grant.'}\n`);
}

async function launchWorker() {
  // What the app prints is also kept beside its state, where an update leaves it.
  try { mkdirSync(customerState, { mode: 0o700 }); } catch { /* It exists, or keeping the log reports that it cannot be saved. */ }
  const keep = keepLog(path.join(customerState, 'app.log'));
  const print = (stream, text) => { stream.write(text); keep(Buffer.from(text)); };
  writeCustomerLog({ event: 'start' }, line => print(process.stdout, line + '\n'));
  const runtime = new Worker(new URL(import.meta.url), { workerData: { composeCustomer: true }, stdout: true, stderr: true });
  relayOutput(runtime, keep);
  const stop = () => runtime.postMessage('stop');
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    return await new Promise(resolve => {
      let status = 1;
      runtime.on('message', code => { status = code; });
      runtime.once('error', () => { print(process.stderr, 'NoticeOS customer runtime stopped before it became ready.\n'); });
      runtime.once('exit', code => resolve(code || status));
    });
  } finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
}

if (!isMainThread && workerData?.composeCustomer === true) {
  const stop = new Promise(resolve => parentPort.once('message', resolve));
  try { parentPort.postMessage(await runCustomer(stop)); }
  catch (error) {
    reportRefusal(error);
    parentPort.postMessage(1);
  } finally { parentPort.close(); }
} else if (process.argv[1] === import.meta.filename) {
  if (process.argv[2] === '--check') {
    try {
      const { backup, operating, plan } = await prepareCustomer();
      await verifyComposeCustomerFollowups(operating);
      const waiting = await verifyComposeCustomerCollection(operating);
      if (operating.leftOut) waiting.unshift(leftOutLine(operating.leftOut, { backup }));
      const problem = await backup?.check();
      if (problem) throw new ContainerRefusal(problem);
      if (process.env.NOTICEOS_LIVE_SOURCE_ROOT) {
        const { checkLauncher, customerSourceRevision, prepareLiveCustomerArtifact } = await import('../../scripts/customer-development.mjs');
        const revision = customerSourceRevision(plan.root);
        await checkLauncher(plan.root);
        const candidate = await prepareLiveCustomerArtifact('/state/.local', revision);
        candidate.dispose();
        if (revision !== customerSourceRevision(plan.root)) throw new ContainerRefusal('The checkout changed during preflight. Check again after saving edits.');
      } else {
        const { readDemoArtifact } = await import('../../scripts/hosted-demo-server.mjs');
        readDemoArtifact(artifactRoot);
      }
      process.stdout.write(['The prepared customer target passed preflight.', ...waiting].join('\n') + '\n');
    } catch (error) { reportRefusal(error); process.exitCode = 1; }
  } else if (process.argv[2] === '--backup') {
    try {
      const result = await runCustomerBackupCommand();
      process.stdout.write(JSON.stringify(result) + '\n');
      if (result.backup?.offsiteLeftovers) process.stderr.write(`${offsiteLeftoversLine(result.backup.offsiteLeftovers)}\n`);
      if (!result.ok) {
        const d1 = result.stage === 'assets' && result.cause?.startsWith('d1_') ? D1_FAILURE_LABELS[result.cause.slice(3)] : undefined;
        const action = result.stage === 'taskHub' ? 'Check the saved Ntasks workspace and its backup-only credential.'
          : d1 ? `${d1}.` : 'Check the backup worker and its latest report.';
        process.stderr.write(`Customer backup incomplete. ${action}\n`);
      }
      process.exitCode = result.ok ? 0 : 1;
    } catch { process.stderr.write('Customer backup unavailable. Check the configured worker and the running customer app.\n'); process.exitCode = 1; }
  } else if (process.argv[2] === '--collect') {
    try { process.exitCode = await runCustomerCollectCommand(process.argv.slice(3)) > 0 ? 1 : 0; }
    catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
  } else if (process.argv[2] === '--capacity') {
    const { main } = await import('../../scripts/os-capacity.mjs');
    try { process.exitCode = await main(process.argv.slice(3), { customer: readCustomerCapacityCommand }); }
    catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
  } else process.exitCode = await launchWorker();
}
