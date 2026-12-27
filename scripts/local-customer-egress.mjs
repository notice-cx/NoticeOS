import { hostedTaskProviderOperation } from './hosted-task-request.mjs';
import { cloudflareD1DownloadAddress } from './cloudflare-d1-download.mjs';
import { approvedNotice, siteCheckAddress } from './customer-collection-policy.mjs';
import { MODEL_GENERATION_TIMEOUT_MS } from './portfolio-brief-failure.mjs';
import { TEMPO_MPP_SALE_LOOKUP_PATH, TEMPO_NETWORKS } from '../packages/contract/src/tempo-mpp.ts';
import { EGRESS_CAUSE_HEADER, EGRESS_FAILURE_HEADER, EGRESS_LENGTH_HEADER, EGRESS_REQUEST_HEADER, EGRESS_STOP_URL } from '../workers/ingest/src/customer-egress-failure.ts';

function googleDailyQuery(url, method, extendedArchives) {
  if (method !== 'POST' || url.search || url.hash || url.username || url.password) return false;
  if (url.origin === 'https://oauth2.googleapis.com') return url.pathname === '/token';
  // The realtime report is the 20-minute live read that keeps the Today chart's minutes.
  if (url.origin === 'https://analyticsdata.googleapis.com') return /^\/v1beta\/properties\/[0-9]+:run(?:Realtime)?Report$/u.test(url.pathname)
    || extendedArchives && /^\/v1alpha\/properties\/[0-9]+:runFunnelReport$/u.test(url.pathname);
  return url.origin === 'https://www.googleapis.com' && /^\/webmasters\/v3\/sites\/[^/]+\/searchAnalytics\/query$/u.test(url.pathname);
}

const GOOGLE_GRANTS = ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:jwt-bearer'];

async function googleSetupRequest(url, request) {
  if (request.method === 'POST' && request.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')) {
    if (url.href === 'https://oauth2.googleapis.com/revoke') return true;
    if (url.href !== 'https://oauth2.googleapis.com/token') return false;
    const fields = new URLSearchParams(await request.clone().text());
    return GOOGLE_GRANTS.includes(fields.get('grant_type'));
  }
  if (request.method !== 'GET' || !request.headers.get('authorization')?.startsWith('Bearer ')) return false;
  if (url.origin === 'https://www.googleapis.com' && !url.search) {
    return ['/oauth2/v3/userinfo', '/webmasters/v3/sites'].includes(url.pathname);
  }
  if (url.origin === 'https://analyticsadmin.googleapis.com') {
    return url.pathname === '/v1beta/accountSummaries' && url.search === '?pageSize=200'
      || /^\/v1beta\/properties\/[0-9]+\/dataStreams$/u.test(url.pathname) && !url.search;
  }
  if (url.origin === 'https://analyticsdata.googleapis.com') return /^\/v1beta\/properties\/[0-9]+\/metadata$/u.test(url.pathname) && !url.search;
  return url.origin === 'https://adsense.googleapis.com' && /^\/v2\/accounts(?:\/pub-[0-9]+\/sites)?$/u.test(url.pathname)
    && url.searchParams.get('pageSize') === '100'
    && (url.searchParams.size === 1 || url.searchParams.size === 2 && Boolean(url.searchParams.get('pageToken')));
}

function stripeReport(url, method) {
  if (method !== 'GET' || url.origin !== 'https://api.stripe.com') return false;
  return /^\/v1\/(?:account|balance|balance_transactions(?:\/txn_[a-zA-Z0-9_]+)?|subscriptions|checkout\/sessions(?:\/cs_[a-zA-Z0-9_]+\/line_items)?|invoice_payments|invoices\/in_[a-zA-Z0-9_]+\/lines|charges\/(?:ch|py)_[a-zA-Z0-9_]+|refunds\/(?:re|pyr)_[a-zA-Z0-9_]+)$/u.test(url.pathname);
}

function bingReport(url, method, extendedArchives) {
  if (method !== 'GET' || url.origin !== 'https://ssl.bing.com' || !url.searchParams.get('apikey')) return false;
  if (url.pathname === '/webmaster/api.svc/json/GetUserSites') return url.searchParams.size === 1;
  return (url.pathname === '/webmaster/api.svc/json/GetRankAndTrafficStats' || extendedArchives
    && /^\/webmaster\/api\.svc\/json\/Get(?:QueryStats|PageStats|CrawlStats|CrawlIssues|Feeds)$/u.test(url.pathname))
    && url.searchParams.size === 2 && !!url.searchParams.get('siteUrl');
}

function posthogReport(url, method) {
  if (!['https://us.posthog.com', 'https://eu.posthog.com'].includes(url.origin) || url.search) return false;
  return method === 'GET' && /^\/api\/projects\/[0-9]+\/$/u.test(url.pathname)
    || method === 'POST' && /^\/api\/projects\/[0-9]+\/query\/$/u.test(url.pathname);
}

function clarityReport(url, method) {
  return method === 'GET' && url.origin === 'https://www.clarity.ms'
    && url.pathname === '/export-data/api/v1/project-live-insights'
    && url.searchParams.size === 2 && url.searchParams.get('numOfDays') === '3' && url.searchParams.get('dimension1') === 'URL';
}

const bearer = request => /^Bearer [\x21-\x7e]+$/u.test(request.headers.get('authorization') ?? '');
const onlyParams = (url, names) => [...url.searchParams.keys()].every(name => names.includes(name));

/** Balances and transactions, read only. No other path of the bank's API is reachable. */
function mercuryReport(url, request) {
  if (request.method !== 'GET' || url.origin !== 'https://api.mercury.com' || !bearer(request)) return false;
  return url.pathname === '/api/v1/accounts' && onlyParams(url, ['limit', 'order', 'start_after'])
    || url.pathname === '/api/v1/transactions' && onlyParams(url, ['limit', 'order', 'start_after', 'start', 'end']);
}

const ADSENSE_REPORT_PARAMS = ['dateRange', 'reportingTimeZone', 'metrics', 'filters', 'limit', 'dimensions',
  'startDate.year', 'startDate.month', 'startDate.day', 'endDate.year', 'endDate.month', 'endDate.day'];
/** The sign-in's refresh, one mapped site, and that site's earnings report. */
async function adsenseReport(url, request) {
  if (request.method === 'POST' && url.href === 'https://oauth2.googleapis.com/token') {
    return Boolean(request.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded'))
      && new URLSearchParams(await request.clone().text()).get('grant_type') === 'refresh_token';
  }
  if (request.method !== 'GET' || url.origin !== 'https://adsense.googleapis.com' || !bearer(request)) return false;
  return /^\/v2\/accounts\/pub-[0-9]+\/sites\/[A-Za-z0-9_-]+$/u.test(url.pathname) && !url.search
    || /^\/v2\/accounts\/pub-[0-9]+\/reports:generate$/u.test(url.pathname) && onlyParams(url, ADSENSE_REPORT_PARAMS);
}

function pageSpeedReport(url, request) {
  return request.method === 'POST' && url.href === 'https://chromeuxreport.googleapis.com/v1/records:queryRecord'
    && request.headers.has('x-goog-api-key');
}

const TEMPO_RPC = new Set(Object.values(TEMPO_NETWORKS).map(network => new URL(network.rpc).href));
const TEMPO_READS = new Set(['eth_chainId', 'eth_getBlockByNumber', 'eth_call', 'eth_getLogs', 'eth_getTransactionReceipt']);
/** One public-chain read. The same address also accepts transactions, so the call itself is checked. */
async function tempoRead(url, request) {
  if (request.method !== 'POST' || !TEMPO_RPC.has(url.href)) return false;
  try { return TEMPO_READS.has(JSON.parse(await request.clone().text())?.method); }
  catch { return false; }
}
/** A product's own answer about one payment, at an address this server approved, with that product's token. */
function tempoSaleRecord(url, request, origins) {
  return request.method === 'GET' && origins.includes(url.origin) && url.pathname === TEMPO_MPP_SALE_LOOKUP_PATH
    && url.searchParams.size === 3 && ['chainId', 'hash', 'logIndex'].every(name => url.searchParams.has(name)) && bearer(request);
}

/** An approved OpenAI-compatible model address: listing its models, or one
 * generation. The connection names the address; the host settings approve it. */
function modelRequest(url, method, bases) {
  if (url.search || url.hash || url.username || url.password) return false;
  return bases.some(base => method === 'GET' && url.href === base + 'models' || method === 'POST' && url.href === base + 'chat/completions');
}

/** The reads that check a connection or list what it can see, beyond what its
 * collector already asks. Each needs the person's own stored or typed key. */
function connectionRead(url, method, connections) {
  if (connections.has('google') && method === 'POST' && url.origin === 'https://analyticsdata.googleapis.com') {
    return /^\/v1beta\/properties\/[0-9]+:runRealtimeReport$/u.test(url.pathname) && !url.search;
  }
  if (method !== 'GET') return false;
  if (connections.has('posthog') && ['https://us.posthog.com', 'https://eu.posthog.com'].includes(url.origin)) {
    return url.pathname === '/api/projects/' && url.search === '?limit=100'
      || /^\/api\/projects\/[0-9]+\/insights\/$/u.test(url.pathname) && url.search === '?saved=true&basic=true&limit=100';
  }
  if (connections.has('stripe') && url.origin === 'https://api.stripe.com') return url.pathname === '/v1/products';
  if (connections.has('dataforseo') && url.origin === 'https://api.dataforseo.com') return url.pathname === '/v3/appendix/user_data' && !url.search;
  return connections.has('cloudflare') && url.origin === 'https://api.cloudflare.com'
    && /^\/client\/v4\/accounts\/[a-f0-9]{32}\/d1\/database$/u.test(url.pathname) && /^\?page=[0-9]{1,2}&per_page=100$/u.test(url.search);
}

/** Workers have no fallback to public fetch. The controller belongs to the
 * scheduler lease and also cancels an accepted request if that lease ends. */
export function localCustomerOutbound({ ntasksOrigin, googleDaily = false, googleSetup = false, googleSetupTransport, calendarTransport, collectorTransport, extendedArchives = false, collectorProviders = [], sitePulls = [], siteChecks = [], calendars = [], models = [], revenueNotices = [], connections = [], signal, transport = fetch } = {}) {
  const allowed = new Set(collectorProviders), connected = new Set(connections);
  const modelBases = models.map(entry => entry.baseUrl);
  const pullUrls = new Set(sitePulls.flatMap(site => site.urls));
  const siteOrigins = siteChecks.flatMap(site => site.origins);
  const calendarOrigins = new Set(calendars.flatMap(entry => entry.origins));
  return async request => {
    const url = new URL(request.url);
    if (url.username || url.password || url.hash) return new Response(null, { status: 403 });
    const ntasksAllowed = url.origin === ntasksOrigin && hostedTaskProviderOperation(url.pathname, request.method);
    const googleAllowed = googleDaily && googleDailyQuery(url, request.method, extendedArchives);
    const setupAllowed = (googleSetup || connected.has('google')) && await googleSetupRequest(url, request);
    const connectionAllowed = connectionRead(url, request.method, connected);
    const stripeAllowed = allowed.has('stripe') && stripeReport(url, request.method);
    const bingAllowed = allowed.has('bing-webmaster') && bingReport(url, request.method, extendedArchives);
    const posthogAllowed = allowed.has('posthog') && posthogReport(url, request.method);
    const clarityAllowed = allowed.has('clarity') && clarityReport(url, request.method);
    const mediavineAllowed = allowed.has('mediavine') && request.method === 'POST' && url.href === 'https://api-publishers.mediavine.com/graphql';
    const mercuryAllowed = allowed.has('mercury') && mercuryReport(url, request);
    const adsenseAllowed = allowed.has('adsense') && await adsenseReport(url, request);
    const pageSpeedAllowed = allowed.has('crux') && pageSpeedReport(url, request);
    const tempoAllowed = allowed.has('tempo-mpp') && await tempoRead(url, request);
    const saleAllowed = allowed.has('tempo-mpp') && tempoSaleRecord(url, request, siteOrigins);
    const pullAllowed = request.method === 'GET' && pullUrls.has(url.href);
    const modelAllowed = modelRequest(url, request.method, modelBases);
    const website = siteOrigins.length > 0 && request.method === 'GET' && siteCheckAddress(url, siteOrigins)
      && !request.headers.has('authorization') && !request.headers.has('cookie');
    const calendar = request.method === 'GET' && calendarOrigins.has(url.origin)
      && !request.headers.has('authorization') && !request.headers.has('cookie');
    const discord = request.method === 'POST' && approvedNotice(revenueNotices, url);
    if (!(website || calendar || discord || ntasksAllowed || googleAllowed || setupAllowed || connectionAllowed || stripeAllowed || bingAllowed || mediavineAllowed || posthogAllowed || clarityAllowed
      || mercuryAllowed || adsenseAllowed || pageSpeedAllowed || tempoAllowed || saleAllowed || pullAllowed || modelAllowed)) return new Response(null, { status: 403 });
    const timeout = AbortSignal.timeout(modelAllowed && request.method === 'POST' ? MODEL_GENERATION_TIMEOUT_MS : COLLECTOR_REQUEST_LIMIT_MS);
    const bounded = AbortSignal.any([timeout, ...(signal ? [signal] : []), ...(request.signal ? [request.signal] : [])]);
    bounded.throwIfAborted();
    const headers = website || calendar ? new Headers() : new Headers(request.headers);
    if (website || calendar) for (const name of ['user-agent', 'accept']) {
      if (request.headers.has(name)) headers.set(name, request.headers.get(name));
    }
    headers.set('accept-encoding', 'identity');
    const send = (setupAllowed && googleSetupTransport) || (calendar && calendarTransport) || (!ntasksAllowed && collectorTransport) || transport;
    const response = await send(url.href, { method: request.method, headers: Object.fromEntries(headers),
      body: request.body ? await request.arrayBuffer() : undefined, redirect: 'manual', signal: bounded });
    if (response.status >= 300 && response.status < 400 && !(website)) {
      await response.body?.cancel();
      return new Response(null, { status: 502 });
    }
    // Miniflare ends a streamed answer early, as if complete, when its body
    // fails. A provider's answer is read here, so that failure is caught as one.
    if (website || calendar || pullAllowed || saleAllowed) return response;
    return new Response(NULL_BODY.has(response.status) ? null : await response.arrayBuffer(), response);
  };
}

const NULL_BODY = new Set([101, 204, 205, 304]);

/** The longest any request from a customer Worker may take, except a model
 * generation. Every collector's own limit is shorter (the longest is 40
 * seconds) and ends the request through `guardedOutbound`; this bounds one
 * whose Worker set no limit or ended before it could say so. */
export const COLLECTOR_REQUEST_LIMIT_MS = 60_000;

// Fixed texts from Node's fetch that name no address, key or body.
const PLAIN_MESSAGES = new Set(['fetch failed', 'terminated', 'other side closed', 'socket hang up']);
const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);

/** Why an outbound request failed, in words that hold no address, query,
 * header or body: a timeout or a network error, the error codes Node gave,
 * and how long it took. */
export function egressFailure(error, elapsedMs) {
  const parts = [], codes = [];
  for (let current = error, depth = 0; current && typeof current === 'object' && depth < 4; current = current.cause, depth++) {
    if (typeof current.code === 'string' && /^[A-Z][A-Z0-9_]{1,39}$/u.test(current.code)) codes.push(current.code);
    if (typeof current.syscall === 'string' && /^[a-z_]{2,20}$/u.test(current.syscall)) parts.push(current.syscall);
    if (PLAIN_MESSAGES.has(current.message)) parts.push(current.message);
    else if (depth === 0 && typeof current.name === 'string' && /^[A-Za-z]{2,40}$/u.test(current.name)) parts.push(current.name);
  }
  const kind = error?.name === 'TimeoutError' || codes.some(code => TIMEOUT_CODES.has(code)) ? 'timeout' : 'network';
  const detail = [...new Set([...parts, ...codes])].join(' ') || 'no detail';
  return { kind, cause: `${kind === 'timeout' ? 'Timed out' : 'Network error'} after ${Math.round(elapsedMs)} ms: ${detail}` };
}

/** The outside service a request was for, as a fixed label: never a site's own address. */
export function egressProvider(url) {
  let host;
  try { host = new URL(url).hostname; } catch { return 'other'; }
  if (host === 'googleapis.com' || host.endsWith('.googleapis.com')) return 'google';
  if (host.endsWith('.r2.cloudflarestorage.com')) return 'cloudflare';
  const known = { 'ssl.bing.com': 'bing', 'api.stripe.com': 'stripe', 'us.posthog.com': 'posthog', 'eu.posthog.com': 'posthog',
    'www.clarity.ms': 'clarity', 'api-publishers.mediavine.com': 'mediavine', 'api.cloudflare.com': 'cloudflare',
    'api.dataforseo.com': 'dataforseo', 'discord.com': 'discord', 'api.mercury.com': 'mercury',
    ...Object.fromEntries([...TEMPO_RPC].map(address => [new URL(address).hostname, 'tempo'])) };
  return known[host] ?? 'other';
}

/** Wraps a Worker's outbound function so that it never throws. Miniflare turns
 * a thrown error into HTTP 500 with the stack as its body, which a collector
 * reads as the provider's own answer. The failure comes back marked with
 * `proof` instead, and `raiseEgressFailure` in the Worker raises it as the
 * error the collector's fetch would have thrown. `outbound` also gets the
 * function that logs a failure, for an answer that breaks off once returned.
 *
 * Miniflare tells nobody that a Worker stopped waiting. `customerFetch` names
 * each request and says when it gave up on one, which aborts that request's
 * signal here, so it ends and is logged with the time the job recorded. */
export function guardedOutbound(outbound, { proof, worker, log = () => {} }) {
  const waiting = new Map();
  return async sent => {
    const [mark, name] = (sent.headers.get(EGRESS_REQUEST_HEADER) ?? '').split(' ');
    const named = mark === proof ? name : undefined;
    if (sent.url === EGRESS_STOP_URL) {
      const reason = await sent.text();
      waiting.get(named)?.abort(reason === 'timeout' ? new DOMException('The job stopped waiting', 'TimeoutError') : undefined);
      return new Response(null, { status: 204 });
    }
    const stop = new AbortController();
    // The runtime's own Request class: another one does not accept its body.
    const request = new sent.constructor(sent, { signal: stop.signal });
    request.headers.delete(EGRESS_REQUEST_HEADER);
    if (named) waiting.set(named, stop);
    const started = performance.now();
    const report = error => {
      const failure = egressFailure(error, performance.now() - started);
      log({ event: 'egress_failure', worker, provider: egressProvider(request.url), ...failure });
      return failure;
    };
    try { return await outbound(request, report); }
    catch (error) {
      const { kind, cause } = report(error);
      return new Response(null, { status: 502, headers: { [EGRESS_FAILURE_HEADER]: `${proof} ${kind}`, [EGRESS_CAUSE_HEADER]: cause } });
    } finally { waiting.delete(named); }
  };
}

/** A download's chunks, with a failure reported instead of thrown: Miniflare
 * ends a body that throws as if it were complete. The Worker finds a short body
 * by its declared length. One that declared none never ends after a failure, so
 * the Worker's time limit refuses it and a partial file is never kept. */
async function* downloadChunks(body, declared, report) {
  try { yield* body; }
  catch (error) {
    report(error);
    if (declared === null) await new Promise(() => {});
  }
}

/** The private D1 backup Worker may export and download saved targets only. */
export function localD1BackupOutbound({ signal, transport = fetch } = {}) {
  return async (request, report = () => {}) => {
    const url = new URL(request.url);
    const exporting = request.method === 'POST' && url.origin === 'https://api.cloudflare.com'
      && !url.search && !url.hash && !url.username && !url.password
      && /^\/client\/v4\/accounts\/[a-f0-9]{32}\/d1\/database\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/export$/u.test(url.pathname);
    const downloading = request.method === 'GET' && cloudflareD1DownloadAddress(request.url);
    if (!exporting && !downloading) return new Response(null, { status: 403 });
    const bounded = AbortSignal.any([AbortSignal.timeout(exporting ? 10_000 : 180_000),
      ...(signal ? [signal] : []), ...(request.signal ? [request.signal] : [])]);
    bounded.throwIfAborted();
    const headers = { 'accept-encoding': 'identity' };
    let body;
    if (exporting) {
      const token = request.headers.get('authorization');
      if (!token || !/^Bearer [!-~]{1,8192}$/u.test(token)) return new Response(null, { status: 403 });
      body = await request.arrayBuffer();
      if (body.byteLength > 4096) return new Response(null, { status: 403 });
      headers.authorization = token;
      headers['content-type'] = 'application/json';
    }
    const response = await transport(url.href, { method: request.method, headers, body, redirect: 'manual', signal: bounded });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      return new Response(null, { status: 502 });
    }
    // An export's own answer is small; read here, one that breaks off is a network error.
    if (exporting) return new Response(NULL_BODY.has(response.status) ? null : await response.arrayBuffer(), response);
    if (!response.ok || !response.body) return response;
    const answered = new Headers(response.headers), declared = answered.get('content-length');
    answered.delete('content-length');
    answered.delete(EGRESS_LENGTH_HEADER);
    if (declared !== null) answered.set(EGRESS_LENGTH_HEADER, declared);
    return new Response(ReadableStream.from(downloadChunks(response.body, declared, report)), { status: response.status, headers: answered });
  };
}
