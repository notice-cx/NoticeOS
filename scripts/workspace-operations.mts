/** Server request classification.
 * Results are not authority. Every receiver classifies the original Request and
 * its own fixed method; never accept a serialized result, action, actor or profile.
 * Admission, identity, capabilities and standalone compatibility live elsewhere.
 */
import { analysisAssignmentRequest, analysisId, analysisWorkflowRequest } from './analysis-workflow-request.mjs';
import { isPrivateTowerOrigin, WORKSPACE_SELECTION_HEADER } from './browser-request-policy.mjs';
import { DISCORD_REVENUE_KEY, FINDING_FLOOR_KEY, NO_NIGHTLY_REPORT_POINTER, PORTFOLIO_REVIEW_POINTER, STRIPE_PRODUCTS_POINTER, TEMPO_MPP_POINTER, TOWER_CONFIG_FILES } from '../packages/contract/src/configuration.mjs';
import type { WorkspaceAction } from './workspace-admission.mjs';
import { parsePointer, validateSchemaAndSafety } from './config-documents.mjs';
import { fieldOf, fieldRefusal, isRowToken, matchKnob, matchRegister, rowRefusal } from './config-registers.mjs';
import { ALL_SCHEDULED_JOBS, parseLocalJobRequest } from './scheduled-jobs.mjs';
import { MCP_METHODS, parseMcpMessage, type McpMessage } from './mcp-protocol.mjs';
import { COMPLETE_ANALYSIS_RUN, READ_ANALYSIS_RUN } from './analysis-run-tools.mjs';
import { PROPOSE_SEARCH_TERMS } from './search-term-tools.mjs';
import type { MediavineSettings } from '../packages/contract/src/mediavine.js';
import type { RuleBacktestInput } from '../packages/contract/src/rule-backtest.js';
import { WATCH_QUERY_MAX_CHARS, WATCH_SERIES } from '../packages/contract/src/watch-series.mjs';
import { VIEW_PREFERENCE_PATH } from '../packages/contract/src/views.mjs';
import { CLOUDFLARE_D1_PATH, cloudflareAccountId, d1DatabaseId, d1Selection, type D1Request } from '../packages/contract/src/cloudflare-d1.mjs';
import { BING_AI_EXPORTS_PATH, BING_AI_EXPORT_BODY_MAX, BING_AI_EXPORT_FILE_NAME_MAX, isBingAiExportBatchId, type BingAiExportRequest } from '../packages/contract/src/bing-ai-export-files.mjs';
import { REPORT_RETURN_PARAMETERS, reportReturnFromParams, type ReportReturn } from '../packages/contract/src/report-return.mjs';
export { watchQueryHistoryRange } from '../packages/contract/src/watch-series.mjs';

export interface WorkspaceOperation {
  /** Classification only: neither caller authorization nor RPC argument,
   * asset-selector or workspace binding. Receivers retain those validators. */
  readonly kind: 'workspace' | 'protocol' | 'standalone-only' | 'public';
  readonly action: WorkspaceAction | null;
  readonly rpcMethods: readonly string[];
}
export class OperationRefused extends Error {
  override name = 'OperationRefused';
  constructor() { super('Workspace operation is not supported.'); }
}
function refuse(): never { throw new OperationRefused(); }
export function isCloudflareD1Request(request: Request): boolean {
  return request instanceof Request && new URL(request.url).pathname === CLOUDFLARE_D1_PATH;
}
/** The original request is the only selector supplied to either receiver. */
export async function cloudflareD1Request(request: Request): Promise<D1Request> {
  if (!isCloudflareD1Request(request) || request.url.length > 2048) refuse();
  const url = new URL(request.url);
  if (url.hash || url.username || url.password) refuse();
  const keys = [...url.searchParams.keys()];
  if (new Set(keys).size !== keys.length) refuse();
  if (request.method === 'GET' && request.body === null) {
    if (keys.length === 0) return { kind: 'status' };
    if (keys.length === 1 && url.searchParams.get('view') === 'databases') return { kind: 'databases' };
    if (keys.length !== 4 || !keys.every(key => ['view', 'accountId', 'databaseId', 'runId'].includes(key)) || url.searchParams.get('view') !== 'artifact') refuse();
    const accountId = url.searchParams.get('accountId'), databaseId = url.searchParams.get('databaseId'), runId = url.searchParams.get('runId');
    if (!cloudflareAccountId(accountId) || !d1DatabaseId(databaseId) || !d1DatabaseId(runId)) refuse();
    return { kind: 'artifact', accountId, databaseId, runId };
  }
  if (keys.length || !['PUT', 'POST'].includes(request.method)) refuse();
  const body = await jsonBody(request);
  if (request.method === 'PUT') {
    const selection = d1Selection(body);
    if (!selection) refuse();
    return { kind: 'select', selection };
  }
  onlyKeys(body, ['accountId', 'databaseId']);
  if (!cloudflareAccountId(body.accountId) || !d1DatabaseId(body.databaseId)) refuse();
  return { kind: 'export', accountId: body.accountId, databaseId: body.databaseId };
}
export const ADSENSE_INTEGRATION_START = '/api/integrations/adsense/oauth/start';
export const ADSENSE_INTEGRATION_CALLBACK = '/api/integrations/adsense/oauth/callback';
export function googleOAuthProvider(request: Request): 'google' | 'adsense' {
  const path = new URL(request.url).pathname;
  if (path === ADSENSE_INTEGRATION_START || path === ADSENSE_INTEGRATION_CALLBACK) return 'adsense';
  if (path === GOOGLE_INTEGRATION_START || path === GOOGLE_INTEGRATION_CALLBACK) return 'google';
  return refuse();
}
export const GOOGLE_INTEGRATION_START = '/api/integrations/google/oauth/start';
export const GOOGLE_INTEGRATION_CALLBACK = '/api/integrations/google/oauth/callback';
export const GOOGLE_INTEGRATION_PROPERTIES = '/api/integrations/google/properties';
export interface WatchQueryRead {
  readonly asset: string;
  readonly metric: string;
  readonly query: string;
}
/** One retained GSC query, never a caller-selected archive key or time window. */
export function watchQueryHistoryRequest(request: Request): WatchQueryRead | null {
  if (!(request instanceof Request) || request.method !== 'GET' || request.body !== null
    || request.url.length > 12288) return null;
  const url = new URL(request.url);
  const match = /^\/api\/assets\/([^/]+)\/watch-query-history$/u.exec(url.pathname);
  if (!match || /%|\\/u.test(url.pathname) || url.hash || url.username || url.password
    || match[1]!.length > 255 || /[\u0000-\u0020\u007f]/u.test(match[1]!)) return null;
  const keys = [...url.searchParams.keys()];
  if (keys.length !== 2 || !keys.includes('query') || !keys.includes('metric')) return null;
  const query = url.searchParams.get('query')?.trim() ?? '';
  const metric = url.searchParams.get('metric')?.trim() ?? '';
  if (!query || query.length > WATCH_QUERY_MAX_CHARS
    || !WATCH_SERIES.some(series => series.integration === 'gsc' && series.metric === metric)) return null;
  return Object.freeze({ asset: match[1]!, metric, query });
}
export type AssetMutationMethod = 'createAsset' | 'readAssetState' | 'writeAssetColumn' | 'moveAsset' | 'createAnnotation' | 'createWatchWindow';
/** What a person may send to open an outcome check; the writer validates each. */
export const WATCH_WINDOW_FIELDS: readonly string[] = ['ref_kind', 'ref', 'metric_integration', 'metric', 'baseline_start', 'baseline_end',
  'check_offsets', 'thresholds', 'scope', 'note', 'readback_bead', 'plan'];
export type AssetMutationRoute =
  | { readonly kind: 'create' }
  | { readonly kind: 'column'; readonly asset: string }
  | { readonly kind: 'order'; readonly asset: string }
  | { readonly kind: 'erase'; readonly asset: string }
  | { readonly kind: 'decision'; readonly asset: string }
  | { readonly kind: 'goal'; readonly asset: string }
  | { readonly kind: 'source-match'; readonly asset: string }
  | { readonly kind: 'recovery'; readonly asset: string }
  | { readonly kind: 'delegation'; readonly asset: string }
  | { readonly kind: 'first-check'; readonly asset: string }
  | { readonly kind: 'annotation'; readonly asset: string }
  | { readonly kind: 'watch'; readonly asset: string }
  | { readonly kind: 'flag'; readonly number: number }
  | { readonly kind: 'plan' };
const FIRST_CHECK_PATH = /^\/api\/assets\/([^/]+)\/first-check$/u;
/** One product's saved hand-off of its first check and the task it became. */
export function firstCheckReadRequest(request: Request): { readonly asset: string } | null {
  if (!(request instanceof Request) || request.method !== 'GET' || request.body !== null || request.url.length > 2048) return null;
  const url = new URL(request.url);
  if (url.search || url.hash || url.username || url.password || /%|\\/u.test(url.pathname)) return null;
  const asset = FIRST_CHECK_PATH.exec(url.pathname)?.[1];
  return asset === undefined ? null : Object.freeze({ asset });
}
/** Fixed existing mutation routes. Query/archive reads need their own reviewed
 * entry. */
export function assetMutationRequest(request: Request): AssetMutationRoute | null {
  if (!(request instanceof Request) || request.url.length > 12288) return null;
  const url = new URL(request.url);
  if (url.search || url.hash || url.username || url.password || /%|\\/u.test(url.pathname)) return null;
  if (url.pathname === '/api/assets' && request.method === 'POST') return Object.freeze({ kind: 'create' });
  const flag = /^\/api\/flags\/([1-9]\d*)$/u.exec(url.pathname);
  if (flag && request.method === 'PATCH' && Number.isSafeInteger(Number(flag[1])))
    return Object.freeze({ kind: 'flag', number: Number(flag[1]) });
  if (url.pathname === '/api/weekly-plan' && request.method === 'POST') return Object.freeze({ kind: 'plan' });
  const match = /^\/api\/assets\/([^/]+)\/source-match$/u.exec(url.pathname);
  if (match) return request.method === 'POST' ? Object.freeze({ kind: 'source-match', asset: match[1]! }) : null;
  const firstCheck = FIRST_CHECK_PATH.exec(url.pathname);
  if (firstCheck) return request.method === 'POST' ? Object.freeze({ kind: 'first-check', asset: firstCheck[1]! }) : null;
  const asset = /^\/api\/assets\/([^/]+)(?:\/(decisions|annotations|watch-windows|order|goal|recovery|delegation|erase))?$/u.exec(url.pathname);
  if (!asset) return null;
  const kind = asset[2] === 'decisions' && ['POST', 'DELETE'].includes(request.method) ? 'decision'
    : asset[2] === 'annotations' && request.method === 'POST' ? 'annotation'
    : asset[2] === 'watch-windows' && request.method === 'POST' ? 'watch'
    : asset[2] === 'goal' && request.method === 'POST' ? 'goal'
    : asset[2] === 'recovery' && request.method === 'POST' ? 'recovery'
    : asset[2] === 'delegation' && request.method === 'POST' ? 'delegation'
    : asset[2] === 'order' && request.method === 'PATCH' ? 'order'
    : asset[2] === 'erase' && request.method === 'POST' ? 'erase'
    : asset[2] === undefined && request.method === 'PATCH' ? 'column' : null;
  return kind ? Object.freeze({ kind, asset: asset[1]! }) : null;
}
/** Exact public envelope, bounded by the same catalog parser as other hosted
 * families. Ordinary writers retain field/domain validation and error results. */
export async function assetMutationInput(request: Request): Promise<{
  readonly route: AssetMutationRoute; readonly body: Readonly<Record<string, unknown>>;
}> {
  const route = assetMutationRequest(request);
  if (!route) refuse();
  const body = await jsonBody(request);
  if (route.kind === 'create') onlyKeys(body, ['id', 'displayName', 'domain', 'status', 'senseOnly']);
  else if (route.kind === 'column') {
    onlyKeys(body, ['column', 'value', 'expect']);
    if (!Object.hasOwn(body, 'expect')) refuse();
  }
  else if (route.kind === 'order') onlyKeys(body, ['to', 'expectRevision']);
  else if (route.kind === 'erase') {
    onlyKeys(body, ['confirm']);
    if (body.confirm !== route.asset) refuse();
  }
  else if (route.kind === 'plan') onlyKeys(body, ['week', 'expect', 'productId', 'choice', 'task', 'undo']);
  else if (route.kind === 'goal') onlyKeys(body, ['createdAt', 'expect', 'goal', 'correction', 'plan']);
  else if (route.kind === 'source-match') onlyKeys(body, ['createdAt', 'expect', 'source', 'ref', 'match']);
  else if (route.kind === 'recovery') onlyKeys(body, ['createdAt', 'expect', 'release', 'subject', 'step']);
  else if (route.kind === 'delegation') onlyKeys(body, ['createdAt', 'expect', 'kind', 'level', 'days']);
  else if (route.kind === 'first-check') onlyKeys(body, Object.hasOwn(body, 'send') ? ['createdAt', 'send']
    : ['createdAt', 'expect', 'goalVersion', 'check', 'evidence', 'subject', 'source']);
  else if (route.kind === 'annotation') onlyKeys(body, ['kind', 'at', 'ref', 'note']);
  else if (route.kind === 'watch') onlyKeys(body, WATCH_WINDOW_FIELDS);
  else if (route.kind === 'decision') onlyKeys(body, request.method === 'POST' ? ['kind', 'key', 'status', 'note'] : ['kind', 'key', 'note']);
  else onlyKeys(body, body.action === 'snooze' ? ['action', 'until'] : body.action === 'tune' ? ['action', 'tuned']
    : body.action === 'accept' ? ['action', 'shown'] : ['action']);
  return Object.freeze({ route, body: Object.freeze(body) });
}
/** A signed-in person's own saved view. The person is the admitted session's,
 * never a path segment or body field; the body is validated by the route. */
export const PERSON_VIEW_PREFERENCE_PATH = VIEW_PREFERENCE_PATH;
export function personPreferenceRequest(request: Request): { readonly method: 'GET' | 'PUT' } | null {
  if (!(request instanceof Request) || request.url.length > 2048) return null;
  const url = new URL(request.url);
  if (url.pathname !== PERSON_VIEW_PREFERENCE_PATH || url.search || url.hash || url.username || url.password) return null;
  if (request.method === 'GET' && request.body === null) return Object.freeze({ method: 'GET' as const });
  return request.method === 'PUT' ? Object.freeze({ method: 'PUT' as const }) : null;
}
/** One fixed provider read, with no body or caller-selected discovery scope. */
export function isHostedGoogleDiscovery(request: Request): boolean {
  const url = new URL(request.url);
  return request.method === 'GET' && url.pathname === GOOGLE_INTEGRATION_PROPERTIES
    && request.url.length <= 2048 && !request.url.includes('?') && !url.hash && request.body === null;
}
export type LiveProviderRead = { readonly method: 'ga4Realtime' | 'calendarUpcoming' }
  | { readonly method: 'siteName'; readonly domain: string };
/** Fixed panel reads. Property/feed selection remains in the selected store;
 * only the existing public-page name lookup accepts a bounded domain. */
export function liveProviderReadRequest(request: Request): LiveProviderRead | null {
  if (!(request instanceof Request) || request.method !== 'GET' || request.body !== null
    || request.url.length > 2048) return null;
  const url = new URL(request.url);
  if (url.hash || url.username || url.password) return null;
  if (['/api/ga4/realtime', '/api/calendar/upcoming'].includes(url.pathname)) {
    if (request.url.includes('?')) return null;
    return Object.freeze({ method: url.pathname === '/api/ga4/realtime' ? 'ga4Realtime' : 'calendarUpcoming' });
  }
  if (url.pathname !== '/api/site-name') return null;
  const keys = [...url.searchParams.keys()];
  const domain = url.searchParams.get('domain');
  if (keys.length !== 1 || keys[0] !== 'domain' || typeof domain !== 'string'
    || domain.length === 0 || domain.length > 512 || domain.trim() !== domain
    || /[\u0000-\u0020\u007f]/u.test(domain)) return null;
  return Object.freeze({ method: 'siteName', domain });
}
/** The existing connection-readiness family, not a general provider dispatcher.
 * Provider catalog validation remains with the ordinary route and receiver. */
export function connectionReadinessRequest(request: Request): {
  readonly provider: string;
  readonly method: 'discoverSites' | 'probeCredential';
} | null {
  if (!(request instanceof Request) || request.url.length > 2048) return null;
  const url = new URL(request.url);
  const match = /^\/api\/integrations\/([a-z][a-z0-9-]{0,63})\/(sites|test)$/u.exec(url.pathname);
  if (!match || request.url.includes('?') || url.hash || url.username || url.password) return null;
  if (match[2] === 'sites' && request.method === 'GET' && request.body === null)
    return Object.freeze({ provider: match[1]!, method: 'discoverSites' });
  if (match[2] === 'test' && request.method === 'POST')
    return Object.freeze({ provider: match[1]!, method: 'probeCredential' });
  return null;
}
export type CredentialWriteMethod = 'putCredential' | 'deleteCredential' |
  'setCredentialExpiry' | 'connectCredential' | 'putSiteToken' | 'deleteSiteToken';

export const SITE_REPORT_INTAKE_PATH = '/api/pulse';

export function siteReportGrantRequest(request: Request): { readonly asset: string; readonly method: 'GET' | 'POST' | 'DELETE' } | null {
  if (!(request instanceof Request) || request.url.length > 2048) return null;
  const { method } = request;
  if (method !== 'GET' && method !== 'POST' && method !== 'DELETE') return null;
  const url = new URL(request.url);
  if (request.url.includes('?') || url.hash || url.username || url.password) return null;
  const match = /^\/api\/assets\/([^/]+)\/report-token$/u.exec(url.pathname);
  if (!match) return null;
  try {
    const asset = decodeURIComponent(match[1]!);
    return asset.length > 0 && asset.length <= 253 && encodeURIComponent(asset) === match[1]
      && !/[\s/\\\u0000-\u001f\u007f]/u.test(asset)
      ? { asset, method } : null;
  } catch { return null; }
}

export function localSiteReportsEnabled(env: object): boolean {
  const fields = env as { NOTICEOS_LOCAL_SITE_REPORTS?: string; NOTICEOS_WORKSPACE_ORIGIN?: string; NOTICEOS_LOCAL_TOWER_ORIGIN?: string };
  if (fields.NOTICEOS_LOCAL_SITE_REPORTS !== '1' || !fields.NOTICEOS_WORKSPACE_ORIGIN) return false;
  try {
    const url = new URL(fields.NOTICEOS_WORKSPACE_ORIGIN);
    return url.origin === fields.NOTICEOS_WORKSPACE_ORIGIN && url.protocol === 'http:' && !!url.port
      && (url.hostname === '127.0.0.1' || (url.origin === fields.NOTICEOS_LOCAL_TOWER_ORIGIN && isPrivateTowerOrigin(url.origin)));
  } catch { return false; }
}
export type ProviderCollectionMethod = 'collectNow' | 'syncMediavine';
/** These existing workflow effects have fixed paths and bounded asset inputs;
 * the original message, never a caller's lane/service claim, selects the edge. */
export function providerCollectionRequest(request: Request): {
  readonly provider: string; readonly method: ProviderCollectionMethod;
} | null {
  if (!(request instanceof Request) || request.url.length > 2048) return null;
  const url = new URL(request.url);
  if (request.method !== 'POST' || request.url.includes('?') || url.hash || url.username || url.password) return null;
  const match = /^\/api\/integrations\/([a-z][a-z0-9-]{0,63})\/collect$/u.exec(url.pathname);
  if (match) return Object.freeze({ provider: match[1]!, method: 'collectNow' });
  return url.pathname === '/api/integrations/mediavine/sync'
    ? Object.freeze({ provider: 'mediavine', method: 'syncMediavine' }) : null;
}
type ProviderCollectionInput =
  | { readonly method: 'collectNow'; readonly input: { provider: string; assets: readonly string[]; families?: readonly string[] } }
  | { readonly method: 'syncMediavine'; readonly input: { asset: string; start?: string; end?: string } };
/** Snapshot exact public fields before any identity, credential or provider I/O.
 * Ordinary collectors retain their mapping, date, lease and budget validation. */
export async function providerCollectionInput(request: Request): Promise<ProviderCollectionInput> {
  const parsed = providerCollectionRequest(request);
  if (!parsed) refuse();
  const body = await jsonBody(request);
  const asset = (value: unknown): value is string => typeof value === 'string'
    && value.length > 0 && value.length <= 253 && value.trim() === value;
  if (parsed.method === 'collectNow') {
    onlyKeys(body, ['assets', 'families']);
    if (!Array.isArray(body.assets) || body.assets.length > 100 || !body.assets.every(asset)) refuse();
    // Family names only; the collector decides which it has for each site.
    if (body.families !== undefined && (!Array.isArray(body.families) || body.families.length === 0 || body.families.length > 32
      || !body.families.every(family => typeof family === 'string' && /^[a-z][a-z0-9-]{0,63}$/u.test(family)))) refuse();
    return Object.freeze({ method: 'collectNow', input: Object.freeze({
      provider: parsed.provider, assets: Object.freeze([...body.assets]),
      ...(body.families === undefined ? {} : { families: Object.freeze([...body.families as string[]]) }),
    }) });
  }
  onlyKeys(body, ['asset', 'start', 'end']);
  if (!asset(body.asset)) refuse();
  for (const key of ['start', 'end']) {
    if (body[key] !== undefined && (typeof body[key] !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(body[key]))) refuse();
  }
  return Object.freeze({ method: 'syncMediavine', input: Object.freeze({ asset: body.asset,
    ...(typeof body.start === 'string' ? { start: body.start } : {}),
    ...(typeof body.end === 'string' ? { end: body.end } : {}),
  }) });
}
export type MediavineCardMethod = 'mediavineStatus' | 'saveMediavineSettings';
/** The Mediavine card on a site's Revenue tab: what it last collected, and the
 * site and forecast calendar it is set to. */
export function mediavineCardRequest(request: Request): MediavineCardMethod | null {
  if (!(request instanceof Request) || request.url.length > 2048) return null;
  const url = new URL(request.url);
  if (url.hash || url.username || url.password) return null;
  if (url.pathname === '/api/integrations/mediavine/status' && request.method === 'GET' && request.body === null) return 'mediavineStatus';
  return url.pathname === '/api/integrations/mediavine/settings' && request.method === 'PUT' && !request.url.includes('?')
    ? 'saveMediavineSettings' : null;
}
type MediavineCardInput =
  | { readonly method: 'mediavineStatus'; readonly input: string }
  | { readonly method: 'saveMediavineSettings'; readonly input: MediavineSettings };
const HOLIDAY_CALENDARS = ['none', 'US', 'CA', 'US,CA'] as const;
/** The one site a card names, and the exact settings it saves. Whether the
 * workspace holds that site is the receiver's check. */
export async function mediavineCardInput(request: Request): Promise<MediavineCardInput> {
  const method = mediavineCardRequest(request);
  const asset = (value: unknown): value is string => typeof value === 'string'
    && value.length > 0 && value.length <= 253 && value.trim() === value;
  if (method === 'mediavineStatus') {
    const { searchParams } = new URL(request.url);
    const named = searchParams.get('asset');
    if ([...searchParams.keys()].length !== 1 || !asset(named)) refuse();
    return Object.freeze({ method, input: named });
  }
  if (method !== 'saveMediavineSettings') refuse();
  const body = await jsonBody(request);
  onlyKeys(body, ['asset', 'siteId', 'enabled', 'holidayCalendar']);
  const { holidayCalendar } = body;
  if (!asset(body.asset) || typeof body.siteId !== 'string' || body.siteId.length > 160 || typeof body.enabled !== 'boolean'
    || (holidayCalendar !== undefined && !HOLIDAY_CALENDARS.some(value => value === holidayCalendar))) refuse();
  return Object.freeze({ method, input: Object.freeze({ asset: body.asset, siteId: body.siteId, enabled: body.enabled,
    ...(holidayCalendar === undefined ? {} : { holidayCalendar: holidayCalendar as MediavineSettings['holidayCalendar'] }) }) });
}
/** A site's Read again: one fixed workflow effect on the one site its path
 * names. The body is an empty JSON object; nothing in it selects anything. */
export function siteIconsReadRequest(request: Request): { readonly asset: string } | null {
  if (!(request instanceof Request) || request.method !== 'POST' || request.url.length > 2048) return null;
  const url = new URL(request.url);
  const match = /^\/api\/assets\/([^/]+)\/icons$/u.exec(url.pathname);
  if (!match || request.url.includes('?') || url.hash || url.username || url.password
    || /%|\\/u.test(url.pathname) || match[1]!.length > 253) return null;
  return Object.freeze({ asset: match[1]! });
}
/** Snapshot the exact empty body before any identity or network I/O. The
 * ingest keeps its own rule for which sites the daily read covers. */
export async function siteIconsReadInput(request: Request): Promise<{ readonly asset: string }> {
  const parsed = siteIconsReadRequest(request);
  if (!parsed) refuse();
  onlyKeys(await jsonBody(request), []);
  return parsed;
}
/** Download figures: one product's figures as a file. The path alone names the
 * product; no query, body or header selects another one or narrows the file. */
export function figuresExportRequest(request: Request): { readonly asset: string } | null {
  if (!(request instanceof Request) || request.method !== 'GET' || request.body !== null || request.url.length > 2048) return null;
  const url = new URL(request.url);
  const match = /^\/api\/assets\/([^/]+)\/figures$/u.exec(url.pathname);
  if (!match || request.url.includes('?') || url.hash || url.username || url.password
    || /%|\\/u.test(url.pathname) || match[1]!.length > 253) return null;
  return Object.freeze({ asset: match[1]! });
}
/** Fixed existing credential operations; no provider, actor or action comes
 * from the body. Provider field rules remain in the ordinary credential store. */
export function credentialWriteRequest(request: Request): {
  readonly provider: string; readonly method: CredentialWriteMethod;
} | null {
  if (!(request instanceof Request) || request.url.length > 2048) return null;
  const url = new URL(request.url);
  const match = /^\/api\/integrations\/([a-z][a-z0-9-]{0,63})\/(credential|expiry|connect|site-token)$/u.exec(url.pathname);
  if (!match || request.url.includes('?') || url.hash || url.username || url.password) return null;
  const method = match[2] === 'credential' && request.method === 'PUT' ? 'putCredential'
    : match[2] === 'credential' && request.method === 'DELETE' ? 'deleteCredential'
    : match[2] === 'expiry' && request.method === 'PUT' ? 'setCredentialExpiry'
    : match[2] === 'connect' && request.method === 'POST' ? 'connectCredential'
    : match[2] === 'site-token' && request.method === 'PUT' ? 'putSiteToken'
    : match[2] === 'site-token' && request.method === 'DELETE' ? 'deleteSiteToken' : null;
  return method ? Object.freeze({ provider: match[1]!, method }) : null;
}
type CredentialWriteInput =
  | { readonly method: 'putCredential' | 'connectCredential'; readonly input: { provider: string; fields: Record<string, string> } }
  | { readonly method: 'deleteCredential'; readonly input: string }
  | { readonly method: 'setCredentialExpiry'; readonly input: { provider: string; expiresAt: string | null } }
  | { readonly method: 'putSiteToken'; readonly input: { provider: string; asset: string; token: string } }
  | { readonly method: 'deleteSiteToken'; readonly input: { provider: string; asset: string } };
/** A bounded snapshot of the original body, shared with the fixed receiver's
 * duplicate-argument check. Secrets are neither logged nor returned to HTTP. */
export async function credentialWriteInput(request: Request): Promise<CredentialWriteInput> {
  const parsed = credentialWriteRequest(request);
  if (!parsed) refuse();
  const { provider, method } = parsed;
  if (method === 'deleteCredential') {
    await emptyRequestBody(request);
    return Object.freeze({ method, input: provider });
  }
  const body = await jsonBody(request);
  if (method === 'putCredential' || method === 'connectCredential') {
    onlyKeys(body, ['fields']);
    const raw = record(body.fields);
    if (Object.values(raw).some(value => typeof value !== 'string')) refuse();
    const fields = Object.freeze(Object.fromEntries(Object.entries(raw))) as Record<string, string>;
    return Object.freeze({ method, input: Object.freeze({ provider, fields }) });
  }
  if (method === 'setCredentialExpiry') {
    onlyKeys(body, ['expiresAt']);
    if (body.expiresAt !== null && typeof body.expiresAt !== 'string') refuse();
    return Object.freeze({ method, input: Object.freeze({ provider, expiresAt: body.expiresAt }) });
  }
  if (method === 'deleteSiteToken') {
    onlyKeys(body, ['asset']);
    if (typeof body.asset !== 'string') refuse();
    return Object.freeze({ method, input: Object.freeze({ provider, asset: body.asset }) });
  }
  onlyKeys(body, ['asset', 'token']);
  if (typeof body.asset !== 'string' || typeof body.token !== 'string') refuse();
  return Object.freeze({ method, input: Object.freeze({ provider, asset: body.asset, token: body.token }) });
}
/** The model connection's two settings routes beside its saved credential:
 * listing the models a typed address offers, and the briefing's output limit. */
export const MODEL_DISCOVERY_PATH = '/api/integrations/local-model/models';
export const MODEL_BUDGET_PATH = '/api/integrations/local-model/budget';
export type ModelSettingsMethod = 'discoverModelProvider' | 'setModelOutputTokens';
export type ModelSettingsInput =
  | { readonly method: 'discoverModelProvider'; readonly input: { readonly fields: Readonly<Record<string, string>> } }
  | { readonly method: 'setModelOutputTokens'; readonly input: { readonly modelOutputTokens: number } };
export function isModelSettingsRequest(request: Request): boolean {
  if (!(request instanceof Request)) return false;
  const { pathname } = new URL(request.url);
  return pathname === MODEL_DISCOVERY_PATH && request.method === 'POST' || pathname === MODEL_BUDGET_PATH && request.method === 'PUT';
}
/** Grammar only; the route still judges each value. */
export async function modelSettingsInput(request: Request): Promise<ModelSettingsInput> {
  if (!isModelSettingsRequest(request) || request.url.length > 2048) refuse();
  const url = new URL(request.url);
  if (url.search || url.hash || url.username || url.password) refuse();
  if (url.pathname === MODEL_DISCOVERY_PATH) {
    const body = await jsonBody(request, 16_384);
    onlyKeys(body, ['fields']);
    const raw = record(body.fields);
    if (Object.values(raw).some(value => typeof value !== 'string')) refuse();
    return Object.freeze({ method: 'discoverModelProvider', input: Object.freeze({
      fields: Object.freeze(Object.fromEntries(Object.entries(raw))) as Record<string, string> }) });
  }
  const body = await jsonBody(request, 512);
  onlyKeys(body, ['modelOutputTokens']);
  if (typeof body.modelOutputTokens !== 'number') refuse();
  return Object.freeze({ method: 'setModelOutputTokens', input: Object.freeze({ modelOutputTokens: body.modelOutputTokens }) });
}
export const PORTFOLIO_BRIEF_PATH = '/api/portfolio-brief';
export function isPortfolioBriefRead(request: Request): boolean {
  return request instanceof Request && request.method === 'GET' && new URL(request.url).pathname === PORTFOLIO_BRIEF_PATH;
}
export interface GoogleCallbackInput { readonly state: string; readonly code: string | null; readonly error: string | null; }
interface GoogleStartInput { readonly workspaceId: string; readonly report?: ReportReturn; }
/** Fixed protocol grammar, not identity or authority. Consumers pass the real
 * original Request and their server-declared origin, never serialized results. */
export function googleOAuthRequest(request: Request, trustedOrigin: string, phase: 'start'): Promise<GoogleStartInput>;
export function googleOAuthRequest(request: Request, trustedOrigin: string, phase: 'callback'): GoogleCallbackInput;
export function googleOAuthRequest(request: Request, trustedOrigin: string, phase: 'start' | 'callback'):
  Promise<GoogleStartInput> | GoogleCallbackInput {
  if (!(request instanceof Request) || request.url.length > 12288 || !['start', 'callback'].includes(phase)) refuse();
  const url = new URL(request.url);
  if (url.origin !== trustedOrigin || url.username || url.password || url.hash
    || request.method !== (phase === 'start' ? 'POST' : 'GET')
    || !(phase === 'start' ? [GOOGLE_INTEGRATION_START, ADSENSE_INTEGRATION_START]
      : [GOOGLE_INTEGRATION_CALLBACK, ADSENSE_INTEGRATION_CALLBACK]).includes(url.pathname)) refuse();
  if (phase === 'start') {
    const workspaceId = request.headers.get(WORKSPACE_SELECTION_HEADER);
    if (!workspaceId
      || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(workspaceId)) refuse();
    const report = reportReturnFromParams(url.searchParams);
    if (url.search && (!report || [...url.searchParams.keys()].some(key => !REPORT_RETURN_PARAMETERS.some(allowed => allowed === key)))) refuse();
    return emptyRequestBody(request).then(() => Object.freeze({ workspaceId, ...(report ? { report } : {}) }));
  }
  if (request.headers.has(WORKSPACE_SELECTION_HEADER)) refuse();
  const allowed = ['state', 'code', 'error', 'scope', 'authuser', 'prompt', 'hd', 'error_description', 'error_uri'];
  const seen = new Set<string>();
  for (const [key, value] of url.searchParams) {
    if (!allowed.includes(key) || seen.has(key) || value.length > 4096) refuse();
    seen.add(key);
  }
  const state = url.searchParams.get('state'), code = url.searchParams.get('code'), error = url.searchParams.get('error');
  if (!state || !/^[A-Za-z0-9_-]{43}$/u.test(state) || (code === null) === (error === null)
    || (code !== null && code.length === 0) || (error !== null && (error.length === 0 || error.length > 128))) refuse();
  return Object.freeze({ state, code, error });
}
/** HTTP can represent an empty POST as a stream. Read a clone to completion:
 * Content-Length never proves emptiness, and even zero-byte chunks need a
 * whole-read deadline. The handler retains ownership of the original body. */
async function emptyRequestBody(request: Request): Promise<void> {
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    const body = request.clone().body;
    if (request.signal.aborted) refuse();
    if (!body) return;
    reader = body.getReader();
  } catch { refuse(); }
  const deadline = Date.now() + 2000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new OperationRefused()), 2000);
  });
  let emptyChunks = 0;
  try {
    for (;;) {
      if (request.signal.aborted || Date.now() >= deadline) refuse();
      const chunk = await Promise.race([reader.read(), timeout]);
      if (chunk.done) return;
      if (chunk.value.byteLength !== 0 || ++emptyChunks > 64) refuse();
    }
  } catch { refuse(); }
  finally {
    clearTimeout(timer);
    // Tee cancellation may await the handler's original branch. Observe it
    // without delaying refusal; only this clone's lock belongs to the parser.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
const operation = (action: WorkspaceAction | null, methods: readonly string[] = [],
  kind: WorkspaceOperation['kind'] = 'workspace'): WorkspaceOperation =>
  Object.freeze({ kind, action, rpcMethods: Object.freeze([...methods]) });
const configRead = 'getConfigDocuments';
const evidence = operation('evidence.read', [configRead]);
const publicRead = operation(null, [], 'public');
const standalone = operation(null, [], 'standalone-only');
const ingestHttp: Readonly<Record<string, readonly string[]>> = Object.freeze({
  '/api/tempo-mpp/sales': ['POST'], '/api/pulse': ['POST'], '/api/codebase-report': ['POST'], '/api/revenue': ['POST'], '/api/annotations': ['POST'],
  '/api/reclamation-targets': ['GET', 'POST'], '/api/watch-windows': ['POST'],
  '/api/watch-readbacks': ['GET', 'POST'], '/api/credentials/rotate-key': ['POST'],
  '/api/config-documents': ['GET'], '/api/config-documents/seed': ['POST'], '/api/config-documents/apply': ['POST'],
  '/api/task-snapshot': ['POST'], '/api/job-runs': ['GET', 'POST'], '/api/insight-snapshot': ['POST'],
  '/api/asset-state': ['GET', 'POST'], '/api/signal-collect': ['POST'], '/api/bing-ai-export': ['POST'],
  '/api/research-log/lookup': ['POST'], '/api/research-log': ['POST'], '/api/provider-spend': ['GET'],
  '/api/serp-panel-landings': ['GET'], '/api/panel-source': ['GET'], '/api/signal-archives': ['GET'],
  '/api/panel-object': ['GET'], '/api/os-asset': ['GET'], '/api/capacity': ['GET'], '/api/erased-files': ['POST'], '/healthz': ['GET'],
});
const hostedStoredRoutes: Readonly<Record<string, WorkspaceOperation>> = Object.freeze({
  '/api/demo/presentation': operation('evidence.read'),
  '/api/wall': operation('evidence.read', [configRead, 'refreshHostedTaskSummary']),
  '/api/wall/feed': evidence,
  '/api/financials': evidence,
  '/api/alerts/daily': operation('evidence.read'),
  '/api/alerts/history': operation('evidence.read'),
  '/api/alerts/rules': operation('evidence.read'),
  // The board reads the saved time zone, where its week starts.
  '/api/work': operation('tasks.read', [configRead, 'refreshHostedTaskSummary']),
  '/api/task-source': operation('tasks.read', [configRead]),
  '/api/settings': operation('settings.read', [configRead]),
  '/api/integrations': operation('integrations.summary.read', [configRead]),
  '/api/integrations/health': operation('integrations.summary.read', ['integrationHealth']),
  '/api/integrations/providers': operation('integrations.summary.read', [configRead, 'listCredentialSummaries']),
  // The receiving wallet, and each payment into it. Anyone can look up what a public wallet holds.
  '/api/integrations/tempo-mpp': operation('balances.read'),
  '/api/workflows': operation('workflows.read'),
  '/api/scheduled-jobs': operation('workflows.read'),
});
/** Reviewed store-only dispatch. Provider, credential and native reads have
 * separate entry work even when the semantic catalog classifies them. */
export function isHostedStoredRead(request: Request): boolean {
  const path = new URL(request.url).pathname;
  return request.method === 'GET' && (Object.hasOwn(hostedStoredRoutes, path) || /^\/api\/assets\/[^/]+$/u.test(path));
}
const storedRoutes = hostedStoredRoutes;
const bodyLimit = 256 * 1024;
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) refuse();
  return value as Record<string, unknown>;
}
function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) refuse();
}
/** Read only a capped clone. Original bodies remain available to real handlers.
 * Byte and whole-read deadlines bound allocation and slow/incomplete streams.
 */
async function jsonBody(request: Request, limit = bodyLimit): Promise<Record<string, unknown>> {
  if (request.signal.aborted) refuse();
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) refuse();
  const declared = request.headers.get('content-length');
  if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > limit)) refuse();
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try { const body = request.clone().body; if (!body) refuse(); reader = body.getReader(); } catch { refuse(); }
  let size = 0, emptyChunks = 0;
  const chunks: Uint8Array[] = [];
  const deadline = Date.now() + 2000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: () => void = () => undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new OperationRefused()), 2000);
    abort = () => reject(new OperationRefused());
  });
  request.signal.addEventListener('abort', abort, { once: true });
  try {
    for (;;) {
      if (request.signal.aborted || Date.now() >= deadline) refuse();
      const chunk = await Promise.race([reader.read(), timeout]);
      if (chunk.done) break;
      if (chunk.value.byteLength === 0) {
        if (++emptyChunks > 64) refuse();
        continue;
      }
      size += chunk.value.byteLength;
      if (size > limit) refuse();
      chunks.push(chunk.value);
    }
    if (request.signal.aborted || Date.now() >= deadline) refuse();
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return record(JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)) as unknown);
  } catch { refuse(); }
  finally {
    clearTimeout(timer);
    request.signal.removeEventListener('abort', abort);
    // A clone cancellation can wait for the untouched original tee branch.
    // Observe rejection without waiting on that unrelated handler body.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
const ordinaryRegisters = new Set([
  'asset-lane', 'asset-counters', 'asset-pull', 'domain-costs',
  'recurring-costs', 'serp-panel-queries', 'serp-panel-assets', 'signal-panels', 'entities',
  'search-term-proposals',
]);
// One site's own display row: its type, where it shows, its icons and cover.
// The first choice may create the row or the map around it, and Undo or
// removing the site takes that one site out. No save replaces the map or
// names two sites.
function siteDisplayOp(tokens: string[], op: Record<string, unknown>): boolean {
  const { register } = matchRegister('config/tower.json', '/sites')!;
  if (tokens[0] !== 'sites' || tokens.length > 3 || (tokens.length > 1 && !isRowToken(register, tokens[1]!))) return false;
  const value = op.kind === 'file-json-delete' ? op.expect : op.value;
  if (tokens.length === 3) {
    const field = fieldOf(register, tokens[2]!);
    return field !== null && op.kind !== 'file-json-insert' && fieldRefusal(field, value) === null;
  }
  if (op.kind === 'file-json-set') return false;
  const rows = tokens.length === 1 ? Object.entries(record(value)) : [[tokens[1]!, value] as const];
  return rows.length === 1 && isRowToken(register, rows[0]![0]) && rowRefusal(register, rows[0]![1]) === null;
}
/** Classify semantics only; existing schema/field/concurrency validation stays
 * in config-documents and the writer. New targets never inherit admission.
 */
function configAction(ops: unknown): WorkspaceAction {
  if (!Array.isArray(ops) || ops.length === 0 || ops.length > 256) refuse();
  try { validateSchemaAndSafety({ version: 1, slug: 'classification', createdAt: '2026-10-01T00:00:00Z', ops }); }
  catch { refuse(); }
  let protectedOp = false;
  for (const value of ops) {
    const op = record(value);
    if (!['file-json-set', 'file-json-insert', 'file-json-delete'].includes(op.kind as string)
      || typeof op.file !== 'string' || typeof op.pointer !== 'string') refuse();
    onlyKeys(op, ['kind', 'file', 'pointer', 'value', 'expect', 'expectAbsent']);
    const tokens = parsePointer(op.pointer);
    if (op.file === 'config/constants.json') {
      if (['flag_defaults', 'monthly_caps', 'explore_sleeve'].includes(tokens[0] ?? '')) protectedOp = true;
      else if (tokens.length === 1 && ['os_time_zone', 'operator_rate_usd_per_min', FINDING_FLOOR_KEY, DISCORD_REVENUE_KEY,
        NO_NIGHTLY_REPORT_POINTER.slice(1), PORTFOLIO_REVIEW_POINTER.split('/')[1]].includes(tokens[0]!)) { /* ordinary */ }
      else if (op.pointer === PORTFOLIO_REVIEW_POINTER) { /* ordinary: which sites the AI briefing reads */ }
      else if (tokens[0] === 'schedules' && tokens.length <= 2) { /* ordinary schedule override */ }
      else refuse();
      continue;
    }
    if (['config/value-events.json', 'config/ga4-custom-dimensions.json'].includes(op.file)) {
      if (op.file === 'config/value-events.json') {
        const match = matchRegister(op.file, op.pointer);
        if (match?.key === 'product-use-stages') { continue; }
        // One absent-holder INSERT may introduce presentation alone. The
        // writer's transactional absence guard forbids neighboring clobber.
        if (op.kind === 'file-json-insert' && match?.key === 'value-events-assets' &&
          match.rest.length === 1 && isRowToken(match.register, match.rest[0]!) &&
          op.value !== null && typeof op.value === 'object' && !Array.isArray(op.value)) {
          const entry = op.value as Record<string, unknown>;
          if (Object.keys(entry).length === 1 && Object.hasOwn(entry, 'productUseStages') &&
            productUseStagesRefusal(entry.productUseStages) === null) continue;
        }
      }
      protectedOp = true; continue;
    }
    if (op.file === 'config/tower.json') {
      if (siteDisplayOp(tokens, op)) continue;
      if (tokens.length !== 1 || !['wall', 'countdown', 'view'].includes(tokens[0]!)) refuse();
      continue;
    }
    if (op.file === TOWER_CONFIG_FILES.integrations && [TEMPO_MPP_POINTER, STRIPE_PRODUCTS_POINTER].includes(op.pointer)) continue;
    const knob = matchKnob(op.file, op.pointer);
    if (knob) {
      if (knob.key === 'panel-freshness-bar') protectedOp = true;
      else if (knob.key !== 'panel-refresh-window') refuse();
      continue;
    }
    const match = matchRegister(op.file, op.pointer);
    if (!match || !ordinaryRegisters.has(match.key)) {
      // An asset integration replacement can remove unknown existing funnels.
      if (match?.key === 'asset-integrations' && match.rest.length === 1
        && isRowToken(match.register, match.rest[0]!)) { protectedOp = true; continue; }
      refuse();
    }
    // Longest-container matching represents a whole asset at the lane
    // container itself; replacing it can remove the existing PostHog funnels.
    if (match.key === 'asset-lane' && match.rest.length === 0) { protectedOp = true; continue; }
    if (match.rest.length < 1 || match.rest.length > 2) refuse();
    const [row, field] = match.rest;
    if (!(row === '-' && op.kind === 'file-json-insert') && !isRowToken(match.register, row!)) refuse();
    // A metrics endpoint's entry declares no fields; the site's Settings tab
    // changes these two of it.
    if (field !== undefined && !(match.key === 'asset-pull' ? ['url', 'enabled'].includes(field) : fieldOf(match.register, field))) refuse();
    if (match.key === 'asset-lane' && row === 'posthog' && (field === undefined || field === 'funnels')) protectedOp = true;
  }
  return protectedOp ? 'measurement.write' : 'settings.write';
}
export type StoredResearchRead =
  | { readonly method: 'mcp'; readonly body: Record<string, unknown>; readonly tool: string | null }
  | { readonly method: 'backtestRule'; readonly input: RuleBacktestInput };
/** Only the existing stored tools and candidate-rule replay. No provider call,
 * arbitrary RPC, threshold write or request-selected authority is inferred. */
export async function storedResearchReadRequest(request: Request): Promise<StoredResearchRead | null> {
  const url = new URL(request.url);
  if (!['/api/mcp', '/api/alerts/backtest'].includes(url.pathname)) return null;
  if (request.method !== 'POST' || request.url.length > 2048 || request.url.includes('?')
    || url.hash || url.username || url.password) refuse();
  const body = await jsonBody(request);
  if (url.pathname === '/api/alerts/backtest') {
    onlyKeys(body, ['asset', 'ruleId', 'config', 'metric', 'through']);
    if (typeof body.asset !== 'string' || body.asset.length === 0 || body.asset.length > 128
      || typeof body.ruleId !== 'string' || body.ruleId.length === 0 || body.ruleId.length > 128
      || (body.metric !== undefined && body.metric !== null && (typeof body.metric !== 'string' || body.metric.length > 120))
      || (body.through !== undefined && (typeof body.through !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(body.through)))) refuse();
    const config = record(body.config);
    onlyKeys(config, ['alpha', 'maxWindowDays']);
    if (!['alpha', 'maxWindowDays'].every(key => typeof config[key] === 'number' && Number.isFinite(config[key]))) refuse();
    return Object.freeze({ method: 'backtestRule', input: {
      asset: body.asset, ruleId: body.ruleId, config: { alpha: config.alpha as number, maxWindowDays: config.maxWindowDays as number },
      metric: (body.metric as string | null | undefined) ?? null,
      ...(typeof body.through === 'string' ? { through: body.through } : {}),
    } });
  }
  // The one MCP message shape both protocol eras share (mcp-protocol): only
  // its own methods, each with only its own params.
  let message: McpMessage;
  try { message = parseMcpMessage(body); } catch { refuse(); }
  if (!MCP_METHODS.includes(message.method)) refuse();
  if (message.method !== 'tools/call') return Object.freeze({ method: 'mcp', body, tool: null });
  const params = message.params;
  if (params.name === READ_ANALYSIS_RUN || params.name === COMPLETE_ANALYSIS_RUN) {
    const args = record(params.arguments);
    onlyKeys(args, params.name === READ_ANALYSIS_RUN ? ['workflowId', 'runId'] : ['workflowId', 'runId', 'assignment', 'result']);
    if (!analysisId(args.workflowId) || !analysisId(args.runId)) refuse();
    if (params.name === COMPLETE_ANALYSIS_RUN) record(args.result);
    return Object.freeze({ method: 'mcp', body, tool: params.name });
  }
  const boundedAsset = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 128;
  if (params.name === PROPOSE_SEARCH_TERMS) {
    const args = record(params.arguments);
    onlyKeys(args, ['asset', 'terms', 'reason', 'until']);
    // Shape and size only: a term that breaks a rule is answered with the
    // rule, which an agent can correct, rather than refused here.
    if (!boundedAsset(args.asset) || !Array.isArray(args.terms) || args.terms.length > 256
      || !args.terms.every(term => typeof term === 'string') || typeof args.reason !== 'string'
      || args.until !== undefined && typeof args.until !== 'string') refuse();
    return Object.freeze({ method: 'mcp', body, tool: PROPOSE_SEARCH_TERMS });
  }
  if (!['list_properties', 'property_report', 'property_history', 'research_lookup', 'get_journeys', 'search_terms'].includes(params.name as string)) refuse();
  const args = params.arguments === undefined ? {} : record(params.arguments);
  const oneAsset = ['property_report', 'get_journeys', 'search_terms'].includes(params.name as string);
  const allowed = params.name === 'list_properties' ? [] : oneAsset ? ['asset']
    : params.name === 'property_history' ? ['asset', 'days', 'months'] : ['endpoint', 'params', 'windowDays'];
  onlyKeys(args, allowed);
  const whole = (value: unknown, min: number, max: number) => value === undefined
    || (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max);
  if (oneAsset && !boundedAsset(args.asset)) refuse();
  if (params.name === 'property_history' && ((args.asset !== undefined && !boundedAsset(args.asset))
    || !whole(args.days, 1, 365) || !whole(args.months, 0, 120))) refuse();
  if (params.name === 'research_lookup' && (typeof args.endpoint !== 'string' || args.endpoint.length === 0
    || args.endpoint.length > 2048 || !args.params || typeof args.params !== 'object' || Array.isArray(args.params)
    || (args.windowDays !== undefined && (typeof args.windowDays !== 'number' || !Number.isFinite(args.windowDays) || args.windowDays <= 0)))) refuse();
  return Object.freeze({ method: 'mcp', body, tool: params.name as string });
}
/** A person asks for one scheduled job to run now. */
export function isScheduledJobRunRequest(request: Request): boolean {
  return request instanceof Request && request.method === 'POST' && new URL(request.url).pathname === '/api/workflows';
}
export function isBingAiExportRequest(request: Request): boolean {
  return request instanceof Request && new URL(request.url).pathname === BING_AI_EXPORTS_PATH;
}
/** One file's name and bytes with the batch it was dropped in, the read of what
 * is held, or the read of one batch's panel rebuilds. The size limit and every
 * refusal of the file itself stay with the import route. */
export async function bingAiExportRequest(request: Request): Promise<BingAiExportRequest> {
  if (!isBingAiExportRequest(request) || request.url.length > 2048) refuse();
  const url = new URL(request.url);
  if (url.hash || url.username || url.password) refuse();
  if (request.method === 'GET' && request.body === null) {
    if (!url.search) return { kind: 'held' };
    const [[name, batch] = [], ...others] = url.searchParams;
    if (name !== 'batch' || others.length || !isBingAiExportBatchId(batch)) refuse();
    return { kind: 'rebuilds', batch };
  }
  if (request.method !== 'POST' || url.search) refuse();
  const body = await jsonBody(request, BING_AI_EXPORT_BODY_MAX);
  onlyKeys(body, ['file', 'contentBase64', 'batch', 'more']);
  const { file, contentBase64, batch, more } = body;
  if ((batch === undefined) !== (more === undefined)
    || batch !== undefined && (!isBingAiExportBatchId(batch) || typeof more !== 'boolean')) refuse();
  if (typeof file !== 'string' || file.length === 0 || file.length > BING_AI_EXPORT_FILE_NAME_MAX || /[\u0000-\u001f\u007f/\\]/u.test(file)) refuse();
  if (typeof contentBase64 !== 'string') refuse();
  return { kind: 'import', file, contentBase64, batch: batch === undefined ? null : { id: batch as string, more: more as boolean } };
}
async function mcp(request: Request): Promise<WorkspaceOperation> {
  const read = await storedResearchReadRequest(request);
  if (read?.method !== 'mcp') refuse();
  if (read.tool === null) return operation('mcp.connect');
  if (read.tool === READ_ANALYSIS_RUN) return operation('analysis.read');
  if (read.tool === COMPLETE_ANALYSIS_RUN) return operation('analysis.complete');
  if (read.tool === PROPOSE_SEARCH_TERMS) return operation('analysis.complete', [configRead, 'proposeSearchTerms']);
  return read.tool === 'research_lookup' ? operation('evidence.read', [configRead, 'researchLookup']) : evidence;
}
/** Classify an actual Tower request; no request field selects an entry profile. */
export async function towerOperation(request: Request): Promise<WorkspaceOperation> {
  if (!(request instanceof Request)) refuse();
  const { pathname } = new URL(request.url);
  const method = request.method;
  if (/%|\\/u.test(pathname)) refuse();
  if (pathname === CLOUDFLARE_D1_PATH) {
    const selected = await cloudflareD1Request(request);
    return operation(selected.kind === 'status' ? 'integrations.summary.read' : selected.kind === 'databases' ? 'provider.read'
      : selected.kind === 'select' ? 'integrations.write' : 'workflows.run', ['cloudflareD1']);
  }
  if (pathname === BING_AI_EXPORTS_PATH) {
    const selected = await bingAiExportRequest(request);
    // Only the scheduler knows a rebuild's state, so that read reaches no ingest method.
    if (selected.kind === 'rebuilds') return operation('integrations.summary.read');
    return operation(selected.kind === 'held' ? 'integrations.summary.read' : 'integrations.write', ['bingAiExports']);
  }
  if (method === 'GET' && pathname === '/api/health') return publicRead;
  if (pathname === '/api/runner/scheduled' && method === 'GET') return operation(null, ['runScheduled'], 'standalone-only');
  if (pathname.startsWith('/api/runner/ingest/')) {
    const target = pathname.slice('/api/runner/ingest'.length);
    if (Object.hasOwn(ingestHttp, target) && ingestHttp[target]!.includes(method)) return operation(null, ['fetch'], 'standalone-only');
    refuse();
  }
  if (pathname === '/api/integrations/import-env' && ['GET', 'POST'].includes(method)) return standalone;
  if (method === 'GET' && Object.hasOwn(storedRoutes, pathname)) return storedRoutes[pathname]!;
  if (pathname === '/api/config') {
    if (method === 'GET') return operation('settings.read', [configRead]);
    if (method !== 'PUT') refuse();
    const body = await jsonBody(request);
    onlyKeys(body, ['ops', 'slug', 'reason', 'expectVersions']);
    return operation(configAction(body.ops), ['applyConfigOps']);
  }
  if (isScheduledJobRunRequest(request)) {
    const body = await jsonBody(request);
    onlyKeys(body, ['id', 'background']);
    // The job's own runs are the private scheduler's. A briefing's facts are
    // gathered under this request first, with the workspace's own settings.
    const job = parseLocalJobRequest(JSON.stringify(body), ALL_SCHEDULED_JOBS);
    if (!job) refuse();
    return operation('workflows.run', job.id === 'portfolio-brief' ? [configRead] : []);
  }
  if (pathname === PORTFOLIO_BRIEF_PATH) {
    if (method !== 'GET') refuse();
    await emptyRequestBody(request);
    return operation('evidence.read', ['portfolioBrief']);
  }
  if ([MODEL_DISCOVERY_PATH, MODEL_BUDGET_PATH].includes(pathname)) {
    const selected = await modelSettingsInput(request);
    return operation('integrations.write', [selected.method]);
  }
  if (pathname === '/api/mcp' && method === 'POST') return mcp(request);
  if (analysisAssignmentRequest(request)) return operation('analysis.assign', ['analysisAssignment']);
  const workflow = analysisWorkflowRequest(request);
  if (workflow) return operation(method === 'GET' ? 'workflows.read' : 'workflows.run');
  if (pathname === '/api/alerts/backtest') {
    if ((await storedResearchReadRequest(request))?.method !== 'backtestRule') refuse();
    return operation('evidence.read', ['backtestRule']);
  }
  if (['/api/ga4/realtime', '/api/calendar/upcoming', '/api/site-name'].includes(pathname)) {
    const panel = liveProviderReadRequest(request);
    if (!panel) refuse();
    return operation('provider.read', panel.method === 'siteName' ? [] : [panel.method]);
  }
  if (pathname === PERSON_VIEW_PREFERENCE_PATH) {
    if (!personPreferenceRequest(request)) refuse();
    return operation('preferences.self');
  }
  const mutation = assetMutationRequest(request);
  if (mutation) {
    const { body } = await assetMutationInput(request);
    if (mutation.kind === 'create') return operation('assets.write', ['createAsset']);
    if (mutation.kind === 'column') return operation('assets.write', ['readAssetState', 'writeAssetColumn']);
    if (mutation.kind === 'order') return operation('assets.write', ['moveAsset']);
    if (mutation.kind === 'erase') return operation('assets.write');
    if (mutation.kind === 'goal') return operation('assets.write');
    if (mutation.kind === 'plan') return operation('assets.write');
    if (mutation.kind === 'source-match') return operation('assets.write');
    if (mutation.kind === 'recovery') return operation('assets.write');
    // Widening what agents may do is an owner's act, like admitting a member.
    if (mutation.kind === 'delegation') return operation('memberships.manage');
    if (mutation.kind === 'first-check') return operation('tasks.write', ['firstCheck']);
    if (mutation.kind === 'annotation') return operation('annotations.write', ['createAnnotation']);
    if (mutation.kind === 'watch') return operation('measurement.write', ['createWatchWindow']);
    return operation(mutation.kind === 'flag' && body.action === 'tune' ? 'measurement.write' : 'findings.write');
  }
  if (firstCheckReadRequest(request)) return operation('tasks.read', ['firstCheck']);
  const grant = siteReportGrantRequest(request);
  if (grant) {
    await emptyRequestBody(request);
    return operation(grant.method === 'GET' ? 'settings.read' : 'integrations.write', ['siteReportGrant']);
  }
  if (/^\/api\/assets\/[^/]+$/u.test(pathname)) {
    if (method === 'GET') return evidence;
    refuse();
  }
  if (figuresExportRequest(request)) return operation('figures.export', [configRead]);
  const asset = /^\/api\/assets\/[^/]+\/(decisions|annotations|watch-windows|watch-query-history|icons)$/u.exec(pathname);
  if (asset) {
    if (asset[1] === 'icons') {
      await siteIconsReadInput(request);
      return operation('workflows.run', ['readSiteIcons']);
    }
    if (asset[1] === 'watch-query-history') {
      if (!watchQueryHistoryRequest(request)) refuse();
      return operation('evidence.read', ['watchQueryHistory']);
    }
    refuse();
  }
  const taskRequest = hostedTaskRequest(request);
  if (taskRequest) {
    if (method !== 'GET') await jsonBody(request);
    return operation(taskRequest.action, ['hostedTaskRequest']);
  }
  if (pathname.startsWith('/api/tasks') || pathname.startsWith('/api/gates/')) {
    if ((pathname === '/api/tasks' || /^\/api\/tasks\/[^/]+$/u.test(pathname)) && method === 'GET') return operation('tasks.read');
    if (pathname === '/api/tasks' && method === 'POST') return operation('tasks.write');
    if (/^\/api\/tasks\/[^/]+$/u.test(pathname) && method === 'PATCH') return operation('tasks.write');
    if (/^\/api\/tasks\/[^/]+\/(close|comments)$/u.test(pathname) && method === 'POST') return operation('tasks.write');
    if (/^\/api\/tasks\/[^/]+\/(respond|dismiss)$/u.test(pathname) && method === 'POST') return standalone;
    if (/^\/api\/gates\/[^/]+\/resolve$/u.test(pathname) && method === 'POST') return standalone;
    refuse();
  }
  if ([GOOGLE_INTEGRATION_START, ADSENSE_INTEGRATION_START].includes(pathname) && ['GET', 'POST'].includes(method)) return operation('integrations.write', ['beginGoogleOAuth']);
  if ([GOOGLE_INTEGRATION_CALLBACK, ADSENSE_INTEGRATION_CALLBACK].includes(pathname) && method === 'GET') return operation(null, ['completeGoogleOAuth'], 'protocol');
  if (pathname === GOOGLE_INTEGRATION_PROPERTIES) {
    if (!isHostedGoogleDiscovery(request)) refuse();
    return operation('provider.read', ['discoverGoogleProperties']);
  }
  const integration = /^\/api\/integrations\/[^/]+\/(sites|collect|credential|expiry|connect|site-token|test|status|settings|sync)$/u.exec(pathname);
  if (integration) {
    const end = integration[1];
    if (end === 'sites' || end === 'test') {
      const readiness = connectionReadinessRequest(request);
      if (!readiness) refuse();
      if (readiness.method === 'probeCredential') onlyKeys(await jsonBody(request), []);
      return operation('provider.read', readiness.method === 'discoverSites'
        ? [configRead, 'discoverSites'] : ['probeCredential']);
    }
    if ((end === 'collect' || end === 'sync') && method === 'POST') {
      const collection = await providerCollectionInput(request);
      return operation('workflows.run', [collection.method]);
    }
    if (['credential', 'expiry', 'connect', 'site-token'].includes(end!)) {
      const write = await credentialWriteInput(request);
      return operation('integrations.write', [write.method]);
    }
    if (mediavineCardRequest(request)) {
      const card = await mediavineCardInput(request);
      return operation(card.method === 'mediavineStatus' ? 'integrations.summary.read' : 'integrations.write', [card.method]);
    }
  }
  refuse();
}
/** Receiver code supplies its fixed method. This never consumes a forwarded
 * classification. Fresh identity/admission is still required in this realm.
 * The receiver separately validates payload selectors against the admitted
 * workspace; matching this edge does not prove forwarded arguments intact.
 */
export async function ingestOperation(method: string, originalRequest: Request): Promise<WorkspaceOperation> {
  if (typeof method !== 'string') refuse();
  const selected = await towerOperation(originalRequest);
  if (!selected.rpcMethods.includes(method)) refuse();
  return selected;
}
import { productUseStagesRefusal } from '../packages/contract/src/product-use.mjs';
import { hostedTaskRequest } from './hosted-task-request.mjs';
