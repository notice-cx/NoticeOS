import { createHash, timingSafeEqual } from 'node:crypto';
import { openWorkspaceStore, type Transaction, type WorkspaceStore } from '@noticeos/postgres';
import { countRefusedRequest } from '@noticeos/postgres/request-failures';
import { issueSiteToken, siteTokenWorkspace } from '@noticeos/postgres/site-token';
import { WORKSPACE_SELECTION_HEADER, WORKSPACE_SESSION_HEADER } from '../../../../scripts/browser-request-policy.mjs';
import { readBoundedJsonText } from '../../../../scripts/bounded-json-body.mjs';
import { localTowerOrigin, workspaceEntryOrigin, workspaceProfile, type WorkspaceEntryBindings } from '../../../../scripts/workspace-entry.mjs';
import { SITE_REPORT_INTAKE_PATH, isSiteIntakePath, siteReportsEnabled, type siteReportGrantRequest } from '../../../../scripts/workspace-operations.mjs';
import { bearer } from '../auth.js';
import { hasSiteReportVerifier, saveSiteReportVerifier, siteReportVerifier } from '../credentials.js';
import { AssetArchivedError, pulseTransaction } from '../db.js';
import { recordProductDeploy } from '../product-deploys.js';
import { zodIssues } from '../responses.js';
import { asRecord } from '../shared.js';
import { SiteReport, releaseWait, reportWait } from '../site-reports.js';
import { PRODUCT_BODY_MAX_BYTES, productDeployAnswer } from './annotations.js';

const REPORT_MAX_BYTES = 256 * 1024;
const absentVerifier = '0'.repeat(64);
const headers = { 'cache-control': 'no-store' };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers });
const denied = () => json({ error: 'unauthorized' }, 401);
const later = (seconds: number, error = 'too_many_requests') => Response.json({ error },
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
    const token = issueSiteToken((env as WorkspaceEntryBindings).NOTICEOS_IDENTITY_SESSION_SECRET ?? '', tx.workspaceId);
    await saveSiteReportVerifier(tx, env, route.asset, digest(token));
    return json({ token }, 201);
  });
}

type Authorize = (tx: Transaction) => Promise<boolean>;
/** The token stopped being the site's own while its request was under way. */
class GrantEnded extends Error { override name = 'GrantEnded'; }

/** Null when the token is not the one issued for the site the report names. The
 * grant, the site's limits and the report are one transaction. */
async function takeReport(store: WorkspaceStore, asset: string, body: unknown, authorize: Authorize): Promise<Response | null> {
  return store.write(async tx => {
    if (!await authorize(tx)) return null;
    const report = SiteReport.safeParse(body);
    if (!report.success) return json({ error: 'unprocessable_entity', issues: zodIssues(report.error) }, 422);
    const seconds = await reportWait(tx, asset);
    if (seconds !== null) return later(seconds, 'too_many_reports');
    return json({ ok: true, ...await pulseTransaction(report.data)(tx) }, 201);
  });
}

/** Null as for a report. The release and its check are stored in transactions of
 * their own, so each one that writes asks for the token again and holds it: once
 * a token is revoked, nothing more is written with it. */
async function takeDeploy(env: IngestEnv, store: WorkspaceStore, asset: string, body: Record<string, unknown>, authorize: Authorize): Promise<Response | null> {
  const seconds = await store.read(async tx => await authorize(tx) ? await releaseWait(tx, asset) ?? 0 : null);
  if (seconds === null) return null;
  if (seconds > 0) return later(seconds, 'too_many_releases');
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

/** The database's code for a value it cannot hold, such as a time zone it does
 * not know. Sending the same request again would fail the same way. */
function refusedValue(error: unknown): string | null {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
  return /^(?:22|54)[0-9A-Z]{3}$/u.test(code) ? code : null;
}

/**
 * What a site sends with its own token to the address its workspace uses: its
 * report, or a release that just went live. The token is the whole authority: it
 * names the workspace, and it must be the one issued for the site the body names.
 * A session, a browser's origin or a selected workspace beside it is refused, and
 * so is any event but a deploy. Every refusal is the same answer, whether or not
 * that site exists, and says "wait" once a limit is reached.
 *
 * Only a token that was checked and found wrong is counted, and a token that is
 * right is taken whatever the counts say. What is refused for its form alone
 * tells nothing about any token and costs no database connection. No request
 * holds two connections at once.
 */
export async function handleSiteIntake(request: Request, env: IngestEnv, peerAddress: string): Promise<Response> {
  const url = new URL(request.url);
  if (workspaceProfile(env) !== 'hosted' || !siteReportsEnabled(env)
    || url.origin !== workspaceEntryOrigin(env) || !isSiteIntakePath(url.pathname) || request.url !== url.origin + url.pathname
    || request.method !== 'POST') return unavailable();
  const { NOTICEOS_WORKSPACE_DATABASE_URL: connectionString, NOTICEOS_IDENTITY_DATABASE_URL: identityDatabase,
    NOTICEOS_IDENTITY_SESSION_SECRET: sessionSecret } = env as WorkspaceEntryBindings;
  if (!connectionString || !identityDatabase || !sessionSecret) return json({ error: 'site_report_unavailable' }, 503);
  const isReport = url.pathname === SITE_REPORT_INTAKE_PATH;
  if (['cookie', 'origin', WORKSPACE_SELECTION_HEADER, WORKSPACE_SESSION_HEADER].some(name => request.headers.has(name))) return denied();
  const token = bearer(request);
  const workspaceId = token && siteTokenWorkspace(token);
  if (!token || !workspaceId) return denied();
  let sent: unknown;
  try { sent = JSON.parse(await readBoundedJsonText(request, isReport ? REPORT_MAX_BYTES : PRODUCT_BODY_MAX_BYTES)); }
  catch { return json({ error: 'bad_request' }, 400); }
  const body = asRecord(sent);
  const asset = body?.asset;
  if (!body || typeof asset !== 'string' || asset.length === 0 || asset.length > 253 || /[\s/\\\u0000-\u001f\u007f]/u.test(asset)) return denied();
  if (!isReport && body.kind !== 'deploy') return denied();
  const authorize: Authorize = async tx => {
    await holdReportGrant(tx, asset);
    const target = await reportAsset(tx, asset);
    // Looked up for a site that does not exist too, so that both take as long.
    const verifier = await siteReportVerifier(tx, env, asset);
    const matches = timingSafeEqual(Buffer.from(digest(token), 'hex'), Buffer.from(verifier ?? absentVerifier, 'hex'));
    return target?.writable === true && verifier !== null && matches;
  };
  try {
    const store = openWorkspaceStore(connectionString, { workspaceId, maxConnections: 1 });
    let answer: Response | null;
    try {
      answer = await (isReport ? takeReport(store, asset, body, authorize) : takeDeploy(env, store, asset, body, authorize));
    } catch (error) {
      const code = refusedValue(error);
      if (code !== null) {
        console.warn(JSON.stringify({ event: 'site_intake_value_refused', asset, code }));
        return json({ error: 'unprocessable_entity', issues: [{ path: '', code: 'not_storable', message: 'holds a value that cannot be stored' }] }, 422);
      }
      // Archived or revoked between the grant check and the write: the same
      // answer as an archived site's grant.
      if (!(error instanceof AssetArchivedError || error instanceof GrantEnded)) throw error;
      answer = null;
    } finally { await store.close(); }
    if (answer) return answer;
    // Counted with the site it names, so one site's token pasted into another
    // site's sender makes only that sender wait.
    const seconds = await countRefusedRequest({ scope: 'site-token', peerAddress, secret: `${token}\n${asset}`, connectionString: identityDatabase,
      sessionSecret, trustedOrigin: workspaceEntryOrigin(env), localTowerOrigin: localTowerOrigin(env) });
    return seconds === null ? denied() : later(seconds);
  } catch { return json({ error: 'site_report_unavailable' }, 503); }
}
