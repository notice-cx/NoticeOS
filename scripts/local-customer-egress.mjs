import { hostedTaskProviderOperation } from './hosted-task-request.mjs';
import { cloudflareD1DownloadAddress } from './cloudflare-d1-download.mjs';
import { approvedNotice, siteCheckAddress } from './customer-collection-policy.mjs';
import { MODEL_GENERATION_TIMEOUT_MS } from './portfolio-brief-failure.mjs';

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
    const pullAllowed = request.method === 'GET' && pullUrls.has(url.href);
    const modelAllowed = modelRequest(url, request.method, modelBases);
    const website = siteOrigins.length > 0 && request.method === 'GET' && siteCheckAddress(url, siteOrigins)
      && !request.headers.has('authorization') && !request.headers.has('cookie');
    const calendar = request.method === 'GET' && calendarOrigins.has(url.origin)
      && !request.headers.has('authorization') && !request.headers.has('cookie');
    const discord = request.method === 'POST' && approvedNotice(revenueNotices, url);
    if (!(website || calendar || discord || ntasksAllowed || googleAllowed || setupAllowed || connectionAllowed || stripeAllowed || bingAllowed || mediavineAllowed || posthogAllowed || clarityAllowed || pullAllowed || modelAllowed)) return new Response(null, { status: 403 });
    const timeout = AbortSignal.timeout(modelAllowed && request.method === 'POST' ? MODEL_GENERATION_TIMEOUT_MS : 10000);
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
    return response;
  };
}

/** The private D1 backup Worker may export and download saved targets only. */
export function localD1BackupOutbound({ signal, transport = fetch } = {}) {
  return async request => {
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
    return response;
  };
}
