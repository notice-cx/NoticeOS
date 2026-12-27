// Loopback composition for an empty, foreground-owned customer fixture.
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { APP_RELEASE_HEADER, isAppApiPath, releaseMismatch } from '../apps/tower/shared/app-release.ts';
import { demoRequestTarget as requestTarget, readDemoArtifact as readHostedArtifact } from './hosted-demo-server.mjs';
import { emailEnrollmentUrl } from './identity-protocol.mjs';
import { localMailbox, MAIL_SENDER } from './local-identity-mail.mjs';
import { openCustomerDemo, publicClient } from './customer-demo.mjs';
import { isTunnelOrigin, tunnelHeadersMatch } from './customer-tunnel.mjs';
import { guardedOutbound, localCustomerOutbound, localD1BackupOutbound } from './local-customer-egress.mjs';
import { workerLogEvent, writeCustomerLog } from './customer-log.mjs';
import { customerCollectionPolicy, customerConnections } from './customer-collection-policy.mjs';
import { localDataForSeoOutbound } from './customer-dataforseo-egress.mjs';
import { localCustomerTaskFollowups } from './local-customer-task-followups.mjs';
import { localCustomerReports } from './local-customer-reports.mjs';
import { panelRebuildAsk } from './panel-rebuilds.mjs';
import { AGENT_CALL_LIMIT_MS, openCustomerAgents } from './local-customer-agents.mjs';
import { localCustomerAnalysisWorkflows } from './local-customer-analysis-workflows.mjs';
import { v4Miniflare } from './miniflare-v4.mjs';
import { releasedDefaultDocuments } from './released-defaults.mjs';
import { isPrivateTowerOrigin } from './browser-request-policy.mjs';
import { isSiteIntakePath, siteReportsEnabled } from './workspace-operations.mjs';
import { SITE_INTAKE_LIMITS, siteIntakeQueue } from './site-intake-queue.mjs';
import { markedTokenWorkspace } from '../packages/postgres/src/site-token.ts';
import { CUSTOMER_BACKUP_PATH, customerBackupBearer, customerBackupGateway } from './customer-backup.mjs';
import { CUSTOMER_CAPACITY_PATH, CUSTOMER_COLLECT_PATH, customerSourceLimits } from './customer-collection.mjs';
import { readCustomerCapacity } from './customer-capacity.mjs';
import { CLOUDFLARE_D1_BACKUP_PATH } from '../packages/contract/src/cloudflare-d1.mjs';
import { BING_AI_EXPORTS_PATH, BING_AI_EXPORT_BODY_MAX } from '../packages/contract/src/bing-ai-export-files.mjs';
import { BACKUP_APP_ORIGIN } from './container-backup-profile.mjs';
import { activeCustomerBackupRequest } from './container-backup-channel.mjs';
import { removeOldSignInRecords } from '../packages/postgres/src/sign-in-records.mjs';

const HOST = '127.0.0.1';
const LOCAL_PEER_HEADER = 'x-noticeos-local-peer-proof';
const SCHEDULE_HEADER = 'x-noticeos-local-schedule-proof';
const BACKUP_HEADER = 'x-noticeos-local-backup-proof';
const FIRST_WORKSPACES = [
  { slug: 'east', displayName: 'East workspace', email: 'owner-east@example.test' },
  { slug: 'west', displayName: 'West workspace', email: 'owner-west@example.test' },
];
const MAIL_WORKER = `import { WorkerEntrypoint } from 'cloudflare:workers';
export default class extends WorkerEntrypoint {
  async send(message) {
    const result = await this.env.OUTBOX.fetch('https://outbox.invalid/', { method: 'POST', body: JSON.stringify(message) });
    if (!result.ok) throw new Error('Local mail delivery unavailable.');
    return { messageId: await result.text() };
  }
}`;

function provision(cluster, publicOrigin, deliver) {
  const inviter = randomUUID();
  const defaults = JSON.stringify(releasedDefaultDocuments());
  return FIRST_WORKSPACES.map(entry => {
    const workspaceId = randomUUID(), serviceId = randomUUID(), invitationId = randomUUID();
    // Synthetic platform setup prepares active workspaces with pending invitations.
    // Their first owners are created by the normal invitation acceptance route.
    cluster.run(`BEGIN;
      SELECT noticeos_platform.prepare_workspace(:'workspace_id'::uuid, :'slug', :'display_name',
        :'email', now() + interval '1 day', :'defaults'::jsonb);
      UPDATE noticeos.workspaces SET status='active' WHERE workspace_id=:'workspace_id'::uuid;
      UPDATE noticeos_identity.auth_organization SET name=:'display_name' WHERE id=:'workspace_id'::uuid;
      INSERT INTO noticeos_identity.auth_user(id,name,email,email_verified)
        VALUES (:'inviter'::uuid,'Local workspace setup','provisioner@example.test',false) ON CONFLICT (id) DO NOTHING;
      INSERT INTO noticeos_identity.auth_invitation(id,organization_id,email,role,status,expires_at,inviter_id)
        VALUES (:'invitation'::uuid,:'workspace_id'::uuid,:'email','owner','pending',now()+interval '1 day',:'inviter'::uuid);
      INSERT INTO noticeos_platform.workspace_service_grants(service_id,workspace_id,actions,expires_at)
        VALUES (:'service_id'::uuid,:'workspace_id'::uuid,ARRAY['workflows.run'],now()+interval '1 year');
      COMMIT;`, { vars: { workspace_id: workspaceId, service_id: serviceId, invitation: invitationId,
      slug: entry.slug, display_name: entry.displayName, email: entry.email, inviter, defaults } });
    const url = emailEnrollmentUrl(publicOrigin, { kind: 'invitation', id: invitationId });
    deliver({ from: MAIL_SENDER, to: entry.email, subject: 'Join your Notice workspace', text: `Join your workspace: ${url}` });
    return Object.freeze({ workspaceId, serviceId, email: entry.email, url });
  });
}

function renewFirstInvitations(cluster, settings, deliver) {
  for (const [index, workspace] of settings.workspaces.entries()) {
    const email = FIRST_WORKSPACES[index].email;
    const id = /^#invitation=([a-f0-9-]{36})$/u.exec(new URL(workspace.url).hash)?.[1];
    if (!id || workspace.email !== email || workspace.url !== emailEnrollmentUrl(settings.publicOrigin, { kind: 'invitation', id })) {
      throw new Error('The local first-owner invitation is invalid.');
    }
    const renewed = cluster.script(`UPDATE noticeos_identity.auth_invitation AS invitation
      SET expires_at = now() + interval '1 day'
      WHERE invitation.id = :'id'::uuid AND invitation.organization_id = :'workspace'::uuid
        AND invitation.email = :'email' AND invitation.role = 'owner'
        AND invitation.status = 'pending' AND invitation.expires_at <= now()
        AND EXISTS (SELECT FROM noticeos.workspaces w WHERE w.workspace_id = invitation.organization_id AND w.status = 'active')
        AND NOT EXISTS (SELECT FROM noticeos_identity.auth_member m WHERE m.organization_id = invitation.organization_id)
        AND NOT EXISTS (SELECT FROM noticeos_identity.auth_invitation other
          WHERE other.organization_id = invitation.organization_id AND other.id <> invitation.id
            AND other.email = invitation.email AND other.status = 'pending' AND other.expires_at > now())
      RETURNING invitation.id;`, { vars: { id, workspace: workspace.workspaceId, email } });
    if (renewed.length) deliver({ from: MAIL_SENDER, to: email, subject: 'Join your Notice workspace',
      text: `Join your workspace: ${workspace.url}` });
  }
}

function gatewayHeaders(request, peerProof) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined || /^(?:cf-|mf-|x-forwarded-|x-real-ip$|x-noticeos-local-|x-noticeos-trusted-peer$|forwarded$|connection$|transfer-encoding$|upgrade$)/u.test(name)) continue;
    for (const field of Array.isArray(value) ? value : [value]) headers.append(name, field);
  }
  headers.set('cf-connecting-ip', request.socket.remoteAddress);
  headers.set(LOCAL_PEER_HEADER, peerProof);
  // The fetch that forwards the request writes its own `sec-fetch-mode`; the
  // runtime puts the browser's value back from this header.
  const mode = request.headers['sec-fetch-mode'];
  if (mode !== undefined) headers.set('mf-sec-fetch-mode', mode);
  return Object.fromEntries(headers);
}

const REQUEST_BODY_MAX = 256 * 1024;
/** A Bing AI export file is the one upload larger than any save; the app
 * bounds and checks the file itself. */
const requestBodyMax = (method, pathname) => method === 'POST' && pathname === BING_AI_EXPORTS_PATH
  ? BING_AI_EXPORT_BODY_MAX : REQUEST_BODY_MAX;

async function requestBody(request, limit = REQUEST_BODY_MAX) {
  if (['GET', 'HEAD'].includes(request.method)) {
    if (request.headers['transfer-encoding'] || Number(request.headers['content-length'] ?? 0) !== 0) throw new Error('Unexpected request body.');
    return undefined;
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > limit) throw new Error('Request too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function listenCustomer(server, plan, deployment) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    const address = deployment?.bridgePeer && deployment.bridgePeer !== HOST ? '0.0.0.0' : HOST;
    server.listen(deployment?.listenPort ?? plan.port, address,
      () => { server.off('error', reject); resolve(); });
  });
}

export function customerServer(publicOrigin, runtime, peerProof, admits,
  { release, bridgePeer, ready, localTowerOrigin, backup, pastDays, capacity, demo, visitor, previewOnly, shared, agents, siteTokenSecret }) {
  const intake = siteIntakeQueue();
  const siteSender = authorization => (siteTokenSecret
    && markedTokenWorkspace(siteTokenSecret, /^Bearer[ \t]+(\S+)$/iu.exec(authorization ?? '')?.[1] ?? '')) || 'unmarked';
  const intakeBusy = reply => reply.writeHead(503, { 'cache-control': 'no-store', 'content-type': 'application/json',
    'retry-after': String(SITE_INTAKE_LIMITS.retryAfterSeconds) }).end(JSON.stringify({ error: 'busy' }));
  // The operator's own commands, run inside the app's container. A request
  // through the published port or the tunnel never has this address and host.
  const fromOperator = (request, operatorToken) => request.socket.remoteAddress === HOST && request.headers.host === '127.0.0.1:5173'
    && request.method === 'POST' && request.headers.origin === undefined && !request.headers['transfer-encoding']
    && customerBackupBearer(request.headers.authorization, operatorToken);
  const server = createServer(async (request, reply) => {
    const abort = new AbortController();
    let timeout = setTimeout(() => abort.abort(), 30000);
    let endTurn;
    const stop = () => abort.abort();
    reply.once('close', stop);
    try {
      const peer = request.socket.remoteAddress;
      const serviceHost = new URL(BACKUP_APP_ORIGIN).host;
      if (backup && request.headers.host === serviceHost) {
        const url = requestTarget(BACKUP_APP_ORIGIN, request);
        const authorized = url.pathname === CLOUDFLARE_D1_BACKUP_PATH && request.headers.origin === undefined
          && customerBackupBearer(request.headers.authorization, backup.operatorToken)
          && await activeCustomerBackupRequest(backup.client, request.headers['x-noticeos-backup-request']);
        if (!authorized || !['GET', 'POST'].includes(request.method)) {
          reply.writeHead(403, { 'cache-control': 'no-store', connection: 'close' }).end();
          return;
        }
        if (request.method === 'GET' && !url.search && !await backup.sameTaskRevision()) {
          reply.writeHead(409, { 'cache-control': 'no-store', 'content-type': 'application/json', connection: 'close' });
          reply.end(JSON.stringify({ error: 'connection_changed' }));
          return;
        }
        clearTimeout(timeout);
        const bounds = AbortSignal.any([abort.signal, AbortSignal.timeout(240_000)]);
        const headers = { ...(request.method === 'POST' ? { 'content-type': request.headers['content-type'] ?? '' } : {}) };
        const response = await backup.cloudflare(new Request('https://backup.internal' + url.pathname + url.search,
          { method: request.method, headers, body: await requestBody(request), signal: bounds }));
        const output = Object.fromEntries([...response.headers].filter(([name]) => !['connection', 'transfer-encoding', 'set-cookie'].includes(name)));
        reply.writeHead(response.status, output);
        if (response.body) await pipeline(Readable.fromWeb(response.body), reply, { signal: bounds });
        else reply.end();
        return;
      }
      if (backup && request.url === CUSTOMER_BACKUP_PATH) {
        if (!fromOperator(request, backup.operatorToken) || Number(request.headers['content-length'] ?? '0') !== 0) {
          reply.writeHead(403, { 'cache-control': 'no-store' }).end();
          return;
        }
        const result = await backup.manual();
        reply.writeHead(result.ok ? 200 : 503, { 'cache-control': 'no-store', 'content-type': 'application/json' });
        reply.end(JSON.stringify(result));
        return;
      }
      if (pastDays && request.url === CUSTOMER_COLLECT_PATH) {
        if (!fromOperator(request, pastDays.operatorToken) || request.headers['content-type'] !== 'application/json') {
          reply.writeHead(403, { 'cache-control': 'no-store' }).end();
          return;
        }
        const result = await pastDays.run(JSON.parse(await requestBody(request, 1024)));
        reply.writeHead(!result.error ? 200 : result.error === 'validation' ? 422 : 409, { 'cache-control': 'no-store', 'content-type': 'application/json' });
        reply.end(JSON.stringify(result));
        return;
      }
      if (capacity && request.url === CUSTOMER_CAPACITY_PATH) {
        if (!fromOperator(request, capacity.operatorToken) || Number(request.headers['content-length'] ?? '0') !== 0) {
          reply.writeHead(403, { 'cache-control': 'no-store' }).end();
          return;
        }
        reply.writeHead(200, { 'cache-control': 'no-store', 'content-type': 'application/json' }).end(JSON.stringify(await capacity.read()));
        return;
      }
      if (ready && request.url === '/_noticeos/ready') {
        const healthy = peer === HOST && request.headers.host === '127.0.0.1:5173' && request.method === 'GET' && await ready();
        reply.writeHead(healthy ? 204 : 404, { 'cache-control': 'no-store' }).end();
        return;
      }
      const privatePeer = localTowerOrigin && isPrivateTowerOrigin(`http://${peer}:5173`);
      if (peer !== HOST && peer !== bridgePeer && !privatePeer) throw new Error('Local connection required.');
      const url = requestTarget(publicOrigin, request);
      if (url.protocol === 'https:' && !tunnelHeadersMatch(url, request.headers)) {
        reply.writeHead(403, { 'cache-control': 'no-store' }).end();
        return;
      }
      const rawPath = request.url.split('?', 1)[0];
      const demoPath = url.pathname === '/demo' || url.pathname.startsWith('/demo/');
      if (previewOnly && (!['GET', 'HEAD'].includes(request.method) || rawPath !== url.pathname
        || (!demoPath && (url.search || !runtime.serves(url.pathname))))) {
        reply.writeHead(404, { 'cache-control': 'no-store', connection: 'close' }).end();
        return;
      }
      if ((demoPath || /^demo(?:\/|$)/u.test(decodeURIComponent(rawPath.split('/')[1])))
          && ((!visitor && !demo) || !demoPath || rawPath !== url.pathname)) {
        reply.writeHead(404, { 'cache-control': 'no-store' }).end();
        return;
      }
      // A published bridge may present the same peer for a LAN client and the host.
      // Only a socket originating inside the app container can submit a local report or release here.
      if (localTowerOrigin && isSiteIntakePath(url.pathname) && peer !== HOST) {
        reply.writeHead(404, { 'cache-control': 'no-store' }).end();
        return;
      }
      if (isAppApiPath(url.pathname)) {
        // The browser checks the release on gateway denials as well as Worker responses.
        reply.setHeader(APP_RELEASE_HEADER, release);
        if (releaseMismatch(request.headers[APP_RELEASE_HEADER] ?? null, release)) {
          reply.writeHead(409, { 'cache-control': 'no-store', 'content-type': 'application/json' });
          reply.end(JSON.stringify({ error: 'app_release_changed' }));
          return;
        }
      }
      if (url.pathname.startsWith('/cdn-cgi/')) throw new Error('Internal runtime path.');
      const sender = isSiteIntakePath(url.pathname) ? siteSender(request.headers.authorization) : null;
      if (sender !== null && intake.full(sender)) { intakeBusy(reply); return; }
      const input = { method: request.method, redirect: 'manual',
        headers: gatewayHeaders(request, peerProof), body: await requestBody(request, requestBodyMax(request.method, url.pathname)), signal: abort.signal };
      if (sender !== null) {
        endTurn = await intake.turn(sender, abort.signal);
        if (endTurn === null) { if (!reply.destroyed) intakeBusy(reply); return; }
        // Its turn lasts as long as the app works on it, not as long as the
        // sender waits: hanging up must not make room for one more at once.
        input.signal = AbortSignal.timeout(30000);
      }
      const dispatch = ({ anonymous, sample } = {}) => {
        if (sample) return shared.dispatchFetch(url.href);
        if (anonymous) return shared.dispatchFetch(publicOrigin + '/');
        if (['GET', 'HEAD'].includes(request.method) && shared?.serves(url.pathname)) {
          return shared.dispatchFetch(url.href, { ifNoneMatch: request.headers['if-none-match'] });
        }
        return runtime.dispatchFetch(url.href, input);
      };
      let response;
      if (admits && !await admits(new Request(url.href, input))) {
        response = new Response(null, { status: 403, headers: { 'cache-control': 'no-store' } });
      } else if (agents?.answers(url.pathname, request.headers)) {
        clearTimeout(timeout);
        timeout = setTimeout(() => abort.abort(), AGENT_CALL_LIMIT_MS);
        response = await agents.handle(new Request(url.href, input));
      } else if (visitor) {
        response = await visitor.serve(request.method, url, dispatch);
      } else if (demo) {
        response = await demo.serve(new Request(url, { ...input, headers: {
          origin: request.headers.origin ?? '', 'x-notice-demo': request.headers['x-notice-demo'] ?? '', cookie: request.headers.cookie ?? '',
          'content-type': request.headers['content-type'] ?? '',
        } }), dispatch);
      } else response = await dispatch();
      for (const [name, value] of response.headers) {
        if (!['set-cookie', 'connection', 'transfer-encoding'].includes(name)) reply.setHeader(name, value);
      }
      const cookies = response.headers.getSetCookie();
      if (cookies.length) reply.setHeader('set-cookie', cookies);
      reply.writeHead(response.status);
      if (!response.body || request.method === 'HEAD') reply.end();
      else await pipeline(Readable.fromWeb(response.body), reply, { signal: abort.signal });
    } catch {
      if (reply.headersSent) reply.destroy();
      else if (!reply.destroyed) reply.writeHead(400, { 'cache-control': 'no-store' }).end();
    } finally {
      endTurn?.();
      clearTimeout(timeout);
      reply.off('close', stop);
    }
  });
  server.headersTimeout = 5000;
  server.requestTimeout = 15000;
  server.on('upgrade', (_request, socket) => socket.destroy());
  return server;
}

export function localNtasksOrigin(value) {
  if (typeof value !== 'string') throw new Error('Use the loopback HTTP address of a separate local Ntasks.');
  const origin = new URL(value);
  if (origin.origin !== value || origin.protocol !== 'http:' || origin.hostname !== HOST || !origin.port) {
    throw new Error('Use the loopback HTTP address of a separate local Ntasks.');
  }
  return value;
}

export async function customerWorkerdReady(schedulerReady, probe) {
  if (!schedulerReady()) return false;
  try { return (await probe(AbortSignal.timeout(1500))).status === 204 && schedulerReady(); }
  catch { return false; }
}

export function privateDirectory(name, create = false) {
  if (create) mkdirSync(name, { mode: 0o700 });
  const stat = lstatSync(name);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0 || realpathSync(name) !== name) throw new Error('Customer state must be private.');
  return name;
}

function readSettings(file, publicOrigin, requestedNtasks) {
  const stat = lstatSync(file);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 16384) throw new Error('Customer settings must be private.');
  const settings = JSON.parse(readFileSync(file, 'utf8'));
  if (settings.format !== 'noticeos-local-customer/1' || settings.publicOrigin !== publicOrigin
    || (requestedNtasks !== null && requestedNtasks !== settings.ntasksOrigin)
    || !/^[A-Za-z0-9_-]{64}$/u.test(settings.identitySecret) || !/^[A-Za-z0-9+/]{43}=$/u.test(settings.credentialsKey)
    || !Array.isArray(settings.workspaces) || settings.workspaces.length !== FIRST_WORKSPACES.length) {
    throw new Error('Restart this customer folder with its original Tower port and Ntasks address.');
  }
  return settings;
}

export function buildCustomer(state, artifactRoot, { signal, developmentRelease, sampleWorkspace } = {}) {
  signal?.throwIfAborted();
  const script = fileURLToPath(new URL('./hosted-demo-build.mjs', import.meta.url));
  const home = path.join(state, 'build-home');
  mkdirSync(home, { mode: 0o700 });
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: state, XDG_CONFIG_HOME: path.join(home, 'config'),
    XDG_CACHE_HOME: path.join(home, 'cache'), XDG_STATE_HOME: path.join(home, 'state'),
    GIT_CONFIG_NOSYSTEM: '1', DO_NOT_TRACK: '1', WRANGLER_SEND_METRICS: 'false', CLOUDFLARE_CF_FETCH_ENABLED: 'false' };
  return new Promise((resolve, reject) => {
    const args = [script, '--out', artifactRoot, '--profile', 'hosted'];
    if (sampleWorkspace) args.push('--sample-workspace');
    if (developmentRelease) args.push('--development-release', developmentRelease);
    const build = spawn(process.execPath, args, { env, detached: Boolean(signal), stdio: ['ignore', 'ignore', 'inherit'] });
    const stop = () => {
      if (build.pid === undefined) return;
      try { process.kill(-build.pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') build.kill('SIGKILL'); }
    };
    signal?.addEventListener('abort', stop, { once: true });
    build.once('error', reject);
    build.once('close', code => {
      signal?.removeEventListener('abort', stop);
      if (code === 0 && !signal?.aborted) resolve();
      else reject(new Error('Could not build the local customer app.'));
    });
  });
}

/** Removes old sign-in records now, then once an hour. A failed try leaves them for the next one. */
function trimSignInRecords(identity, log) {
  let running;
  const trim = () => {
    running ??= removeOldSignInRecords(identity).then(removed => {
      if (Object.values(removed).some(Boolean)) log({ event: 'sign-in-records', ...removed });
    }, () => log({ event: 'sign-in-records', outcome: 'failed' })).finally(() => { running = undefined; });
  };
  trim();
  const timer = setInterval(trim, 3_600_000);
  timer.unref();
  return { whenIdle: () => running, async close() { clearInterval(timer); await running; } };
}

/** Starts the released Tower and private ingest binding with the hosted profile. */
export async function startLocalCustomer(plan, development, { startSchedules, ntasksOrigin: selectedNtasks, fixtureProvider, demo, build, installationOperators } = {}) {
  const publicOrigin = new URL(plan.url).origin;
  if (publicOrigin !== `http://${HOST}:${plan.port}` || !development.cluster) throw new Error('Local customer fixture requires its own loopback database.');
  const requestedNtasks = selectedNtasks === undefined ? null : localNtasksOrigin(selectedNtasks);
  const customer = privateDirectory(path.join(realpathSync(path.dirname(development.customer)), path.basename(development.customer)), development.fresh);
  const { cluster } = development;
  const file = path.join(customer, 'settings.json');
  const outbox = privateDirectory(path.join(customer, 'mail'), development.fresh);
  const deliver = localMailbox(outbox);
  if (requestedNtasks === publicOrigin || requestedNtasks === `http://${HOST}:${cluster.loopbackPort}`) throw new Error('Ntasks needs a separate port.');
  const settings = development.fresh ? {
    format: 'noticeos-local-customer/1', publicOrigin, ntasksOrigin: requestedNtasks,
    identitySecret: randomBytes(48).toString('base64url'), credentialsKey: randomBytes(32).toString('base64'),
    workspaces: provision(cluster, publicOrigin, deliver),
  } : readSettings(file, publicOrigin, requestedNtasks);
  if (development.fresh) writeFileSync(file, JSON.stringify(settings) + '\n', { mode: 0o600, flag: 'wx' });
  else renewFirstInvitations(cluster, settings, deliver);
  const { address: connectionString, identityDatabase, grantConnectionString } = development;
  const resumeSince = development.fresh ? undefined : lstatSync(file).mtimeMs;
  return startCustomerRuntime(plan, { ...settings, customer, outbox, deliver, connectionString, identityDatabase, resumeSince,
    workerState: privateDirectory(path.join(customer, 'worker-state'), development.fresh),
    grantConnectionString, startSchedules, fixtureProvider, demo, build, installationOperators });
}

/** The workspace that shows the server's backups and gets their alerts. It stays
 * the declared one while the backup worker is not set up, so that an open alert
 * stays and a missed backup is reported. One that stands in for a deleted workspace owns none. */
export function customerBackupOwner({ deployment, leftOut, workspaces }) {
  return deployment && !leftOut && !deployment.backup?.serverOnly && workspaces.length === 1 ? workspaces[0].workspaceId : undefined;
}

/** Runtime composition shared by the disposable fixture and its read-only shadow. */
export async function startCustomerRuntime(plan, { customer, outbox, workerState, deliver, mailFrom = MAIL_SENDER, membershipMail = false, operator, installationOperators, connectionString,
  identityDatabase, identitySecret, credentialsKey, hostGoogleClient, workspaces, ntasksOrigin = null, grantConnectionString,
  startSchedules, fixtureProvider, shadowAdmission, resumeSince, backupResumeSince, operating, deployment, demo, previewOnly = false, build = buildCustomer,
  log = writeCustomerLog }) {
  if (demo && (deployment || operating || shadowAdmission)) throw new Error('Presenter mode requires a disposable server.');
  const localTowerOrigin = deployment && plan.localTowerOrigin;
  if (localTowerOrigin && !isPrivateTowerOrigin(localTowerOrigin)) throw new Error('Invalid private Tower origin.');
  if (plan.googleSetup && (!deployment?.bridgePeer || localTowerOrigin)) throw new Error('Google setup requires the loopback Compose Tower.');
  const { tunnelOrigin } = plan;
  if (tunnelOrigin !== undefined && (!isTunnelOrigin(tunnelOrigin) || !deployment?.bridgePeer || localTowerOrigin || plan.googleSetup)) {
    throw new Error('Customer HTTPS requires a private tunnel origin.');
  }
  const publicOrigin = tunnelOrigin || localTowerOrigin || `http://${HOST}:${plan.port}`;
  if (plan.url !== publicOrigin && plan.url !== publicOrigin + '/') throw new Error('Customer runtime requires its configured origin.');
  if (shadowAdmission && (startSchedules || grantConnectionString || ntasksOrigin || fixtureProvider || operating || deployment)) {
    throw new Error('Customer shadow cannot start providers or schedules.');
  }
  if (previewOnly && (!tunnelOrigin || deployment.backup || !operating?.demoWorkspaceId || workspaces.length
      || startSchedules || grantConnectionString || ntasksOrigin || deliver || credentialsKey || fixtureProvider)) {
    throw new Error('Preview requires only the isolated demo workspace.');
  }
  const localBindings = localTowerOrigin ? { NOTICEOS_LOCAL_TOWER_ORIGIN: localTowerOrigin } : {};
  const siteReports = operating?.siteReports ? { [tunnelOrigin ? 'NOTICEOS_PUBLIC_SITE_REPORTS' : 'NOTICEOS_LOCAL_SITE_REPORTS']: '1' } : {};
  if (operating?.siteReports && !siteReportsEnabled({ ...siteReports, ...localBindings, NOTICEOS_WORKSPACE_ORIGIN: publicOrigin })) {
    throw new Error('Site reports require the same explicit address as the customer Tower.');
  }
  const state = deployment ? null : mkdtempSync(path.join(customer, 'build-'));
  const artifactRoot = deployment ? deployment.artifactRoot : path.join(state, 'app');
  let runtime, schedules, server, probe, visitor, agents, measure, signInRecords;
  let closing;
  function close() {
    closing ??= (async () => {
      if (server) {
        const stopped = new Promise(resolve => server.close(resolve));
        server.closeAllConnections();
        await stopped;
      }
      try { await schedules?.close(); }
      finally {
        try { await Promise.all([visitor?.close(), agents?.close(), signInRecords?.close()]); }
        finally { await runtime?.dispose(); }
      }
      if (state) rmSync(state, { recursive: true, force: true });
    })();
    return closing;
  }
  try {
    if (operating?.demoWorkspaceId !== undefined) {
      visitor = await openCustomerDemo({ address: connectionString, demoWorkspaceId: operating.demoWorkspaceId,
        workspaces, identityAddress: identityDatabase, identitySecret, previewOnly }, publicOrigin, localTowerOrigin);
    }
    if (state) await build(state, artifactRoot, { sampleWorkspace: Boolean(demo || visitor) });
    if (!previewOnly) operating?.signal.throwIfAborted();
    const artifact = readHostedArtifact(artifactRoot);
    const peerProof = randomBytes(32).toString('base64url');
    if (previewOnly) {
      const shared = publicClient(artifactRoot, artifact, { previewOnly });
      server = customerServer(publicOrigin, shared, peerProof, undefined,
        { previewOnly, shared, visitor, bridgePeer: deployment.bridgePeer, ready: () => !closing && visitor.ready() });
      await listenCustomer(server, plan, deployment);
      return Object.freeze({ publicOrigin, close });
    }
    const { assets } = JSON.parse(readFileSync(path.join(artifactRoot, artifact.tower.modulesRoot, 'wrangler.json'), 'utf8'));
    const scheduleProof = randomBytes(32).toString('base64url');
    const paidScheduleProof = randomBytes(32).toString('base64url');
    const backupProof = randomBytes(32).toString('base64url');
    const require = createRequire(new URL('../workers/ingest/package.json', import.meta.url));
    const { Miniflare, Log } = v4Miniflare(createRequire(require.resolve('wrangler/package.json')));
    // Google accepts a sign-in back at an HTTPS address or at this computer's own.
    const googleSignIn = Boolean(plan.googleSetup || tunnelOrigin);
    const setupRequired = deployment?.bridgePeer && !googleSignIn ? { NOTICEOS_GOOGLE_SETUP_REQUIRED: true } : {};
    const bindings = { ...localBindings, ...setupRequired, NOTICEOS_WORKSPACE_PROFILE: 'hosted', NOTICEOS_WORKSPACE_ORIGIN: publicOrigin,
      NOTICEOS_IDENTITY_DATABASE_URL: identityDatabase, NOTICEOS_IDENTITY_SESSION_SECRET: identitySecret,
      NOTICEOS_WORKSPACE_DATABASE_URL: connectionString };
    const denyOutbound = localCustomerOutbound();
    const collection = operating ? customerCollectionPolicy(operating) : undefined;
    const { paidDataForSeo = [], calendars = [], ...freeCollection } = collection ?? {};
    // A person's own press reaches what the host approved for collection, and the sign-in and
    // connection checks beside it. A site's stored token stays with the scheduled Worker.
    const connections = collection && customerConnections(collection, { googleSignIn, cloudflareD1: Boolean(deployment?.backup && !deployment.backup.serverOnly) });
    const interactiveOutbound = localCustomerOutbound({ ...freeCollection, sitePulls: [], ntasksOrigin, calendars, googleSetup: googleSignIn,
      connections: connections?.connect, calendarTransport: operating?.calendarTransport, googleSetupTransport: operating?.googleSetupTransport,
      collectorTransport: operating?.collectorTransport, signal: operating?.signal });
    const ingestOutbound = request => fixtureProvider && new URL(request.url).origin !== ntasksOrigin
      ? fixtureProvider(request) : interactiveOutbound(request);
    // A request the outbound function cannot finish comes back marked with this
    // proof, and the Worker raises it as the timeout or network error it was.
    const egressProof = randomBytes(32).toString('base64url');
    const worker = (name, entry, outbound = denyOutbound) => ({ name, compatibilityDate: entry.compatibilityDate, compatibilityFlags: entry.compatibilityFlags,
      modulesRoot: path.join(artifactRoot, entry.modulesRoot), modules: [entry.main, ...Object.keys(artifact.files)
        .filter(file => file !== entry.main && file.startsWith(entry.modulesRoot + '/') && /\.m?js$/u.test(file))]
        .map(file => ({ type: 'ESModule', path: path.join(artifactRoot, file) })),
      outboundService: guardedOutbound(outbound, { proof: egressProof, worker: name, log }) });
    const tower = worker('tower', artifact.tower), ingest = worker('ingest', artifact.ingest, ingestOutbound);
    const isolated = collection && (collection.googleDaily || collection.collectorProviders.length || collection.sitePulls.length
      || collection.siteChecks.length || collection.revenueNotices.length || collection.taskFollowups.length);
    const paid = Boolean(startSchedules && paidDataForSeo.length);
    const scheduleName = isolated ? 'customer-scheduled-ingest' : ingest.name;
    const serviceWorkspaces = grantConnectionString
      ? workspaces.map(({ workspaceId, serviceId }) => ({ workspaceId, serviceId })) : [];
    const backup = deployment?.backup;
    const workspaceBackup = backup && !backup.serverOnly;
    if (backup && (!startSchedules || serviceWorkspaces.length !== 1)) throw new Error('Customer backup requires one declared workspace.');
    const backupOwner = customerBackupOwner({ deployment, leftOut: operating?.leftOut, workspaces: serviceWorkspaces });
    const backupBinding = backupOwner ? { NOTICEOS_BACKUP_WORKSPACE: backupOwner } : {};
    const scheduleBindings = { ...backupBinding,
      ...(grantConnectionString && collection ? { NOTICEOS_CUSTOMER_COLLECTION: JSON.stringify(freeCollection) } : {}) };
    const scheduleTransport = grantConnectionString ? { hyperdrives: { NOTICEOS_SCHEDULE_GRANT_DB: grantConnectionString } } : {};
    // Beside the public demo, a page's address starts with the workspace's own (demo-visitor.mjs `cloudDocument`).
    const ingestBindings = { ...bindings, NOTICEOS_EGRESS_PROOF: egressProof, ...(credentialsKey ? { CREDENTIALS_KEY: credentialsKey } : {}),
      ...(visitor ? { NOTICEOS_WORKSPACE_ADDRESSES: '1' } : {}) };
    // Only the Workers that start, complete or use a workspace's Google and
    // AdSense sign-ins hold the host's Google client.
    const googleClient = hostGoogleClient ? { GOOGLE_OAUTH_CLIENT_ID: hostGoogleClient.clientId,
      GOOGLE_OAUTH_CLIENT_SECRET: hostGoogleClient.clientSecret } : {};
    const archive = { r2Buckets: { RAW_SIGNALS: deployment?.archiveBucket ?? 'customer-raw-signals' } };
    const scheduleTrigger = (name, service, proof) => ({ name, modules: true, compatibilityDate: ingest.compatibilityDate,
      script: `export default {fetch(r,e){
        if (r.headers.get('${SCHEDULE_HEADER}') !== e.PROOF) return new Response(null,{status:403});
        if (r.method === 'HEAD' && new URL(r.url).pathname === '/health') return new Response(null,{status:204});
        return e.SCHEDULE.fetch(r);
      }}`, bindings: { PROOF: proof },
      serviceBindings: { SCHEDULE: { name: service, entrypoint: 'CustomerSchedule' } } });
    const edge = tunnelOrigin ? 'local-tunnel' : localTowerOrigin ? 'local-network' : 'local-loopback';
    runtime = new Miniflare({ host: HOST, port: 0, cf: { colo: 'LOCAL' }, inspectorPort: undefined,
      resourcePersistencePath: workerState,
      // Miniflare's own log can quote a request; a Worker's warnings are kept as event names only.
      log: new Log(0), handleStructuredLogs: entry => { const line = workerLogEvent(entry); if (line) log(line); },
      telemetry: { enabled: false }, workers: [
        { ...tower, bindings: { ...bindings, ...siteReports, NOTICEOS_IDENTITY_EDGE: edge, NOTICEOS_LOCAL_PEER_PROOF: peerProof,
          ...(shadowAdmission ? { NOTICEOS_CUSTOMER_SHADOW: true } : {}),
          ...backupBinding,
          ...(membershipMail ? { NOTICEOS_IDENTITY_MAIL_WORKSPACES: workspaces.map(workspace => workspace.workspaceId) } : {}),
          // The Tower's operator page exists only for the people the host's settings name.
          ...(installationOperators && !shadowAdmission ? { NOTICEOS_INSTALLATION_OPERATORS: installationOperators } : {}),
          NOTICEOS_CUSTOMER_SOURCES: JSON.stringify(customerSourceLimits(collection)),
          NOTICEOS_IDENTITY_EMAIL_FROM: mailFrom },
          assets: { directory: path.join(artifactRoot, artifact.client), binding: assets.binding, run_worker_first: assets.run_worker_first,
            routerConfig: { has_user_worker: true }, assetConfig: { not_found_handling: assets.not_found_handling } },
          serviceBindings: { INGEST: 'ingest', NOTICEOS_IDENTITY_EMAIL: 'mail',
            ...(startSchedules ? { NOTICEOS_CUSTOMER_SCHEDULES: async request => {
              const { pathname, searchParams } = new URL(request.url);
              const workspaceId = pathname.slice(1), batch = searchParams.get('rebuilds');
              if (batch !== null) return Response.json({ rebuilds: schedules?.panelRebuilds?.(workspaceId, batch) ?? null });
              // The Tower has admitted this person to run jobs, or to import files, in this workspace.
              if (request.method === 'POST') {
                const { job, briefing, rebuild } = await request.json();
                if (rebuild) {
                  const ask = panelRebuildAsk(rebuild);
                  return Response.json({ rebuilds: ask && schedules?.rebuildPanels?.(workspaceId, ask) || null });
                }
                return Response.json(await schedules?.start(workspaceId, job, undefined, briefing) ?? { error: 'runner_unavailable' });
              }
              const inputs = new URL(request.url).searchParams.get('inputs');
              if (inputs) await schedules?.planFrom?.(workspaceId, inputs);
              const status = schedules?.status(workspaceId);
              return status ? Response.json(status) : new Response(null, { status: 404 });
            } } : {}) },
          r2Buckets: { NOTICEOS_PORTFOLIO: 'customer-portfolio-summaries' } },
        { ...ingest, ...archive, bindings: { ...ingestBindings, ...googleClient, ...siteReports, ...(isolated ? {} : scheduleBindings),
          ...(calendars.length ? { NOTICEOS_CUSTOMER_CALENDARS: JSON.stringify(calendars) } : {}),
          ...(connections ? { NOTICEOS_CUSTOMER_CONNECTIONS: JSON.stringify(connections) } : {}),
          ...(ntasksOrigin === null ? {} : { NOTICEOS_NTASKS_ORIGIN: ntasksOrigin }) },
          ...(isolated ? {} : scheduleTransport) },
        ...(isolated ? [{
          ...worker(scheduleName, artifact.ingest, localCustomerOutbound({ ...freeCollection, signal: operating.signal,
            transport: operating.collectorTransport })), ...archive, ...scheduleTransport, bindings: { ...ingestBindings, ...googleClient, ...scheduleBindings },
        }] : []),
        ...(startSchedules ? [scheduleTrigger('customer-schedule-trigger', scheduleName, scheduleProof)] : []),
        ...(paid ? [{
          ...worker('customer-paid-ingest', artifact.ingest, localDataForSeoOutbound({ signal: operating.signal,
            transport: operating.dataForSeoTransport })), ...archive, ...scheduleTransport, bindings: {
            NOTICEOS_WORKSPACE_PROFILE: 'hosted', NOTICEOS_WORKSPACE_DATABASE_URL: connectionString, NOTICEOS_EGRESS_PROOF: egressProof,
            ...(credentialsKey ? { CREDENTIALS_KEY: credentialsKey } : {}),
            NOTICEOS_CUSTOMER_PAID_SCHEDULE: true,
            NOTICEOS_CUSTOMER_COLLECTION: JSON.stringify({ paidDataForSeo }) },
          serviceBindings: { NOTICEOS_PERSON_WAITING: request =>
            Response.json({ waiting: schedules?.personWaiting?.(new URL(request.url).pathname.slice(1)) === true }) },
        }, scheduleTrigger('customer-paid-trigger', 'customer-paid-ingest', paidScheduleProof)] : []),
        ...(workspaceBackup ? [{ ...worker('customer-backup-ingest', artifact.ingest, localD1BackupOutbound({ signal: operating.signal,
          transport: deployment.backupD1Transport })), ...archive, ...scheduleTransport, bindings: { ...ingestBindings,
          ...backupBinding, NOTICEOS_BACKUP_SERVICE: serviceWorkspaces[0].serviceId } },
        { name: 'customer-backup-trigger', modules: true, compatibilityDate: ingest.compatibilityDate,
          script: `export default {fetch(r,e){return r.headers.get('${BACKUP_HEADER}') === e.PROOF
            ? e.BACKUP.fetch(r) : new Response(null,{status:403})}}`, bindings: { PROOF: backupProof },
          serviceBindings: { BACKUP: { name: 'customer-backup-ingest', entrypoint: 'CustomerBackup' } } }] : []),
        { name: 'mail', modules: true, compatibilityDate: '2026-07-06', script: MAIL_WORKER,
          serviceBindings: { OUTBOX: async request => {
            try { return new Response(await deliver(await request.json())); }
            catch { return new Response(null, { status: 403 }); }
          } } },
      ] });
    await Promise.all([runtime.getWorker('tower'), runtime.getWorker('ingest')]);
    const schedulerReady = () => !closing && !operating.signal.aborted && serviceWorkspaces.length > 0
      && serviceWorkspaces.every(({ workspaceId }) => schedules?.status(workspaceId)?.error === null);
    // The private trigger runs in the same Workerd process as both Workers.
    const ready = deployment && (() => customerWorkerdReady(() => schedulerReady() && (!backup || backup.healthy()), probe));
    const backupTrigger = workspaceBackup ? await runtime.getWorker('customer-backup-trigger') : undefined;
    const reports = path.join(customer, 'reports');
    // A read-only shadow and presenter mode admit no agent.
    if (!shadowAdmission && !demo) {
      agents = await openCustomerAgents({ identityDatabase, identitySecret, workspaceDatabase: connectionString, publicOrigin, localTowerOrigin,
        ntasksOrigin, reportRoot: reports,
        readModels: async request => runtime.dispatchFetch(request.url, { method: request.method, redirect: 'manual',
          headers: Object.fromEntries(request.headers), body: await request.text(), signal: request.signal }) });
    }
    const listen = async () => {
      server = customerServer(publicOrigin, runtime, peerProof, shadowAdmission,
        { release: artifact.release, bridgePeer: deployment?.bridgePeer, ready, localTowerOrigin, demo, visitor, agents, siteTokenSecret: identitySecret,
          shared: (demo || visitor) && publicClient(artifactRoot, artifact),
          pastDays: deployment?.operatorToken && { operatorToken: deployment.operatorToken,
            run: input => schedules?.pastDays?.(input) ?? { error: 'runner_unavailable', detail: 'The collector is not ready. Try again in a minute.' } },
          capacity: deployment?.operatorToken && { operatorToken: deployment.operatorToken,
            read: () => { if (!measure) throw new Error('The app is still starting.'); return measure(); } },
          backup: backup && { ...backup, manual: () => schedules?.manualBackup?.() ?? { ok: false, stage: 'preparation', cause: 'worker_unavailable' },
            cloudflare: customerBackupGateway(backup, backupTrigger, BACKUP_HEADER, backupProof) } });
      await listenCustomer(server, plan, deployment);
    };
    if (backup) await listen(); // A backup due at startup may need the sidecar's gateway immediately.
    if (startSchedules) {
      operating?.signal.throwIfAborted();
      const scopedSchedule = async (name, secret) => {
        const trigger = await runtime.getWorker(name);
        return { fetch(input, init) {
          const request = new Request(input, init);
          request.headers.set(SCHEDULE_HEADER, secret);
          return trigger.fetch(request);
        } };
      };
      const scheduler = await scopedSchedule('customer-schedule-trigger', scheduleProof);
      measure = () => readCustomerCapacity({ connectionString, workspaces: serviceWorkspaces, worker: scheduler });
      const paidWorker = paid ? await scopedSchedule('customer-paid-trigger', paidScheduleProof) : undefined;
      probe = async signal => {
        const check = worker => worker.fetch('https://scheduler.internal/health', { method: 'HEAD', signal });
        const result = await check(scheduler);
        return result.status === 204 && paidWorker ? check(paidWorker) : result;
      };
      const bucket = await runtime.getR2Bucket('RAW_SIGNALS', 'ingest');
      const reportRoot = privateDirectory(reports, !existsSync(reports));
      schedules = await startSchedules({ sourceRoot: plan.root, workspaces: serviceWorkspaces, connectionString,
        resumeSince, backupResumeSince, collection, backup, operator: operator && { ...operator, origin: publicOrigin }, log,
        taskFollowups: collection?.taskFollowups.length ? localCustomerTaskFollowups({ sourceRoot: plan.root,
          root: reportRoot, credentialsKey, ntasksOrigin, transport: operating.collectorTransport }) : undefined,
        grantConnectionString, credentialsKey, analysis: localCustomerAnalysisWorkflows({ sourceRoot: plan.root, root: reportRoot }),
        reports: localCustomerReports({ sourceRoot: plan.root,
          root: reportRoot, bucket }), worker: scheduler, paidWorker, bucket });
    }
    operating?.signal.throwIfAborted();
    if (deployment && ((backup && !schedules?.manualBackup) || !await customerWorkerdReady(schedulerReady, probe))) {
      throw new Error('The configured customer schedule or Worker runtime is unavailable.');
    }
    if (!backup) await listen();
    if (startSchedules) {
      signInRecords = trimSignInRecords({ connectionString: identityDatabase, trustedOrigin: publicOrigin, localTowerOrigin, sessionSecret: identitySecret }, log);
    }
    return Object.freeze({ publicOrigin, workspaces, outbox, whenIdle: async () => { await schedules?.whenIdle(); await signInRecords?.whenIdle(); }, close });
  } catch (error) {
    await close();
    throw error;
  }
}
