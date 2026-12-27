import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { openWorkspaceStore, type CallContext, type Transaction, type WorkspaceStore } from '@noticeos/postgres';
import { openRequestFailures } from '@noticeos/postgres/request-failures';
import { WORKSPACE_SELECTION_HEADER, WORKSPACE_SESSION_HEADER } from '../../../../scripts/browser-request-policy.mjs';
import { readBoundedJsonText } from '../../../../scripts/bounded-json-body.mjs';
import { localTowerOrigin, workspaceEntryOrigin, workspaceProfile, type WorkspaceEntryBindings } from '../../../../scripts/workspace-entry.mjs';
import { SITE_REPORT_INTAKE_PATH, isSiteIntakePath, siteReportsEnabled, type siteReportGrantRequest } from '../../../../scripts/workspace-operations.mjs';
import { bearer } from '../auth.js';
import { hasSiteReportVerifier, saveSiteReportVerifier, siteReportVerifier } from '../credentials.js';
import { AssetArchivedError, ingestAuthorizedPulse } from '../db.js';
import { recordProductDeploy } from '../product-deploys.js';
import { zodIssues } from '../responses.js';
import { asRecord } from '../shared.js';
import { PRODUCT_BODY_MAX_BYTES, productDeployAnswer } from './annotations.js';

const TOKEN = /^noticeos_site_v1\.([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.[A-Za-z0-9_-]{43}$/u;
const REPORT_MAX_BYTES = 256 * 1024;
const absentVerifier = '0'.repeat(64);
const headers = { 'cache-control': 'no-store' };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers });
const denied = () => json({ error: 'unauthorized' }, 401);
const later = (seconds: number) => Response.json({ error: 'too_many_requests' },
  { status: 429, headers: { ...headers, 'retry-after': String(seconds) } });
const unavailable = () => json({ error: 'not_found' }, 404);
const digest = (token: string) => createHash('sha256').update(token).digest('hex');

async function reportAsset(tx: Transaction, asset: string): Promise<{ writable: boolean } | null> {
  const [row] = await tx.query<{ writable: boolean }>(`SELECT a.status <> 'retired' AS writable
    FROM noticeos.assets a JOIN noticeos.workspaces w USING (workspace_id)
    WHERE a.asset_id=$1 AND NOT a.is_os AND w.status='active'`, [asset]);
  return row ?? null;
}

// Intake and replacement take the same asset lock before reading the grant.
async function holdReportGrant(tx: Transaction, asset: string): Promise<void> {
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    ['noticeos.site-report', tx.workspaceId, asset].join('\n'),
  ]);
}

export async function handleSiteReportGrant(env: IngestEnv, route: NonNullable<ReturnType<typeof siteReportGrantRequest>>,
  mayEdit: boolean): Promise<Response> {
  const { STORE } = env;
  if (route.method === 'GET') return STORE.read(async tx => {
    const asset = await reportAsset(tx, route.asset);
    if (!asset) return unavailable();
    return json({ issued: await hasSiteReportVerifier(tx, route.asset), mayIssue: mayEdit && asset.writable, mayRevoke: mayEdit });
  });
  if (!mayEdit) return json({ error: 'forbidden' }, 403);
  return STORE.write(async tx => {
    await holdReportGrant(tx, route.asset);
    const asset = await reportAsset(tx, route.asset);
    if (!asset) return unavailable();
    if (route.method === 'DELETE') {
      await saveSiteReportVerifier(tx, env, route.asset, null);
      return new Response(null, { status: 204, headers });
    }
    if (!asset.writable) return json({ error: 'report_token_unavailable' }, 409);
    const token = 'noticeos_site_v1.' + tx.workspaceId + '.' + randomBytes(32).toString('base64url');
    await saveSiteReportVerifier(tx, env, route.asset, digest(token));
    return json({ token }, 201);
  });
}

type Authorize = (tx: Transaction) => Promise<boolean>;
/** The token stopped being the site's own while its request was under way. */
class GrantEnded extends Error { override name = 'GrantEnded'; }

/** Null when the token is not the one issued for the site the report names. */
async function takeReport(store: WorkspaceStore, body: unknown, authorize: Authorize): Promise<Response | null> {
  const received = await ingestAuthorizedPulse(store, body, authorize);
  if (received === null) return null;
  if (!received.ok) return json({ error: 'unprocessable_entity', issues: zodIssues(received.error) }, 422);
  return json({ ok: true, ...received.result }, 201);
}

/** Null as for a report. The release and its check are stored in transactions of
 * their own, so each one that writes asks for the token again and holds it: once
 * a token is revoked, nothing more is written with it. */
async function takeDeploy(env: IngestEnv, store: WorkspaceStore, asset: string, body: Record<string, unknown>, authorize: Authorize): Promise<Response | null> {
  if (!await store.read(authorize)) return null;
  const STORE: WorkspaceStore = { ...store, write: work => store.write(async tx => {
    if (!await authorize(tx)) throw new GrantEnded();
    return work(tx);
  }) };
  const result = await recordProductDeploy({ ...env, STORE }, asset, body);
  if (!result.ok && result.error === 'unknown_asset') return null;
  const answer = productDeployAnswer(result);
  answer.headers.set('cache-control', headers['cache-control']);
  return answer;
}

/**
 * What a site sends with its own token to the address its workspace uses: its
 * report, or a release that just went live. The token is the whole authority: it
 * names the workspace, and it must be the one issued for the site the body names.
 * A session, a browser's origin or a selected workspace beside it is refused, and
 * so is any event but a deploy. Every refusal is the same answer, whether or not
 * that site exists, and says "wait" once a limit is reached.
 *
 * A token that is right is taken however often others failed from the same
 * address: behind a tunnel all of them share one.
 */
export async function handleSiteIntake(request: Request, env: IngestEnv, ctx: CallContext, peerAddress: string): Promise<Response> {
  const url = new URL(request.url);
  if (workspaceProfile(env) !== 'hosted' || !siteReportsEnabled(env)
    || url.origin !== workspaceEntryOrigin(env) || !isSiteIntakePath(url.pathname) || request.url !== url.origin + url.pathname
    || request.method !== 'POST') return unavailable();
  const { NOTICEOS_WORKSPACE_DATABASE_URL: connectionString, NOTICEOS_IDENTITY_DATABASE_URL: identityDatabase,
    NOTICEOS_IDENTITY_SESSION_SECRET: sessionSecret } = env as WorkspaceEntryBindings;
  if (!connectionString || !identityDatabase || !sessionSecret) return json({ error: 'site_report_unavailable' }, 503);
  const isReport = url.pathname === SITE_REPORT_INTAKE_PATH;
  const failures = openRequestFailures({ scope: 'site-token', peerAddress, connectionString: identityDatabase, sessionSecret,
    trustedOrigin: workspaceEntryOrigin(env), localTowerOrigin: localTowerOrigin(env) });
  const refuse = async (secret: string | null) => {
    const seconds = await failures.refused(secret);
    return seconds === null ? denied() : later(seconds);
  };
  try {
    if (['cookie', 'origin', WORKSPACE_SELECTION_HEADER, WORKSPACE_SESSION_HEADER].some(name => request.headers.has(name))) return await refuse(null);
    const token = bearer(request);
    const workspaceId = token ? TOKEN.exec(token)?.[1] : undefined;
    if (!token || !workspaceId) return await refuse(null);
    let sent: unknown;
    try { sent = JSON.parse(await readBoundedJsonText(request, isReport ? REPORT_MAX_BYTES : PRODUCT_BODY_MAX_BYTES)); }
    catch { return json({ error: 'bad_request' }, 400); }
    const body = asRecord(sent);
    const asset = body?.asset;
    if (!body || typeof asset !== 'string' || asset.length === 0 || asset.length > 253 || /[\s/\\\u0000-\u001f\u007f]/u.test(asset)) return await refuse(null);
    // Counted with the site it names, so one site's token pasted into another
    // site's sender stops only that sender.
    const secret = `${token}\n${asset}`;
    const seconds = await failures.blocked(secret);
    if (seconds !== null) return later(seconds);
    if (!isReport && body.kind !== 'deploy') return await refuse(secret);
    const authorize: Authorize = async tx => {
      await holdReportGrant(tx, asset);
      const target = await reportAsset(tx, asset);
      const verifier = target?.writable ? await siteReportVerifier(tx, env, asset) : null;
      const matches = timingSafeEqual(Buffer.from(digest(token), 'hex'), Buffer.from(verifier ?? absentVerifier, 'hex'));
      return verifier !== null && matches;
    };
    const store = openWorkspaceStore(connectionString, { workspaceId, maxConnections: 1 });
    try {
      return await (isReport ? takeReport(store, body, authorize) : takeDeploy(env, store, asset, body, authorize)) ?? await refuse(secret);
    } catch (error) {
      // Archived or revoked between the grant check and the write: the same
      // answer as an archived site's grant.
      if (error instanceof AssetArchivedError || error instanceof GrantEnded) return await refuse(secret);
      throw error;
    } finally { ctx.waitUntil(store.close()); }
  } catch { return json({ error: 'site_report_unavailable' }, 503); }
  finally { ctx.waitUntil(failures.close()); }
}
