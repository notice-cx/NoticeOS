// The connect panel's one press: the typed details are shown to the provider
// with its free read-only call first and stored only when it accepts them, so
// a refused key is never kept and a stored credential keeps working while its
// replacement is judged. Only providers declaring `connect` come through here.
// Same rules as credential-probes.ts: cheapest free read, body read for a
// count and dropped, nothing returned or logged carries a credential, and the
// answer is a verdict plus facts, never the provider's own sentence.

import { assertLocalModelAvailable, checkLocalModel, localModelFailure, LocalModelError } from './local-model.js';
import { checkHostedNtasks, checkNtasks } from './ntasks.js';
import { workspaceProfile } from '../../../scripts/product-env.mjs';
import type {
  ConnectCredentialResult,
  ConnectionFailure,
  ConnectFacts,
  IntegrationProvider,
  PutCredentialInput,
} from '@noticeos/contract';
import { exactUsd, integrationProvider } from '@noticeos/contract';
import { getBingVerifiedSites } from './bing-client.js';
import { readDataForSeoAccount, recordDataForSeoBalance } from './dataforseo-balance.js';
import { putCredential, recordCredentialOutcome, resolveCredential, validateCredentialFields } from './credentials.js';
import { destinationFor, readRouting, webhookRouting } from '@noticeos/contract';
import { type ProbeFound, probeCalendar, probeWebhooks } from './credential-probes.js';
import { connectMediavine } from './mediavine.js';
import { POSTHOG_ACCOUNT_KEY_SLOT, readPosthogAccount } from './posthog-account.js';
import { observeIntegration, tryHealthConnection } from './integration-health-context.js';
import { PROBE_CAPABILITY } from './probe-capability.js';
import { hostAllows } from './host-approvals.js';
import { SignalError } from './signal-store.js';
import { CloudflareD1Error, listD1Databases } from './cloudflare-d1-client.js';
import { WATCHED_REQUEST_TIMEOUT_MS } from './shared.js';
import { CRUX_KEY_CHECK_ORIGIN, CRUX_KEY_FIELD, checkCruxKey } from './crux.js';
import { checkAdSense } from './adsense.js';
import { STRIPE_KEY_FIELD, checkStripeKey } from './stripe.js';
import { MERCURY_KEY_FIELD, checkMercuryKey } from './mercury.js';


export interface ConnectOptions {
  fetchImpl?: typeof fetch;
  nowMs?: number;
}

/** What the provider said about the details, before anything is stored. */
export type CandidateAnswer =
  | { verdict: 'accepted'; facts: ConnectFacts }
  | { verdict: 'refused'; failure?: ConnectionFailure }
  | { verdict: 'unreachable'; failure?: ConnectionFailure };

/**
 * `ok: true` carries the provider's verdict; `refused` and `unreachable` store
 * nothing. `ok: false` is a request that could not be judged at all.
 */
export async function connectCredential(
  env: IngestEnv,
  input: PutCredentialInput,
  options: ConnectOptions = {},
): Promise<ConnectCredentialResult> {
  const provider = integrationProvider(input.provider);
  if (provider === null) {
    return { ok: false, error: 'unknown_provider', provider: String(input.provider) };
  }
  if (provider.id === 'local-model') {
    try { assertLocalModelAvailable(env); }
    catch { return { ok: false, error: 'not_supported', provider: provider.id }; }
  }
  if (provider.id === 'ntasks' && workspaceProfile(env) !== 'standalone'
    && (workspaceProfile(env) !== 'hosted' || !env.NOTICEOS_NTASKS_ORIGIN)) {
    return { ok: false, error: 'not_supported', provider: provider.id };
  }
  // A provider whose tokens are pasted per site (Clarity) has no one key to
  // prove; its rows save through `putSiteToken` instead.
  // Existing clients may still submit a manually authorized AdSense grant.
  if (provider.connect?.kind !== 'key' && provider.id !== 'adsense') {
    return { ok: false, error: 'not_supported', provider: provider.id };
  }
  let raw = input.fields;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      error: 'validation',
      issues: [{ path: 'fields', code: 'invalid', message: 'fields must be an object of name → value.' }],
    };
  }
  let expectedWebhook;
  if (provider.id === 'discord' && raw.NOTIFICATION_WEBHOOKS !== undefined) {
    const existing = await resolveCredential(env, 'discord', 'store-only');
    const revision = existing.revision?.updatedAt ?? '';
    const saved = webhookRouting(existing.fields);
    const plan = typeof raw.NOTIFICATION_WEBHOOKS === 'string' && (raw.WEBHOOK_REVISION ?? '') === revision
      && Object.keys(raw).every(key => key === 'NOTIFICATION_WEBHOOKS' || key === 'WEBHOOK_REVISION')
      && readRouting(raw.NOTIFICATION_WEBHOOKS, saved ?? undefined);
    if (!plan) return { ok: false, error: 'validation', issues: [{
      path: 'NOTIFICATION_WEBHOOKS', code: 'invalid', message: 'Check webhook names and addresses. Reopen the connection if it changed.',
    }] };
    expectedWebhook = { connectionId: existing.connectionId, version: existing.secretVersion ?? 0 };
    raw = { DISCORD_WEBHOOK_URL: destinationFor(plan).url, NOTIFICATION_WEBHOOKS: JSON.stringify(plan) };
  }
  // The store's own rules, BEFORE the provider is asked anything: a field the
  // schema refuses must never leave this Worker, even to its own provider.
  const issues = validateCredentialFields(provider, raw as Record<string, unknown>);
  if (issues.length > 0) return { ok: false, error: 'validation', issues };
  const fields: Record<string, string> = {};
  for (const field of provider.fields) {
    const value = raw[field.name];
    if (typeof value === 'string' && value !== '') fields[field.name] = value;
  }

  if (!hostAllows(env, 'connect', provider.id)) {
    return { ok: true, verdict: 'unreachable', checkedAt: new Date(options.nowMs ?? Date.now()).toISOString(), failure: { kind: 'provider-not-approved' } };
  }

  // Mediavine's proof is a sign-in, so asking and keeping happen together
  // under its one lease; every other provider is asked, then stored.
  const answer: CandidateAnswer | Extract<ConnectCredentialResult, { ok: false }> = provider.id === 'mediavine'
    ? await connectMediavine(env, fields, options)
    : provider.id === 'local-model' ? await askLocalModel(env, fields, options.fetchImpl ?? fetch)
    : provider.id === 'ntasks' && workspaceProfile(env) === 'hosted' ? await askHostedNtasks(env, fields, options.fetchImpl ?? fetch)
    : await askProvider(env, provider, fields, options.fetchImpl ?? fetch);
  if ('ok' in answer) return answer;
  const checkedAt = new Date(options.nowMs ?? Date.now()).toISOString();
  if (answer.verdict !== 'accepted') return { ok: true, verdict: answer.verdict, checkedAt, ...(answer.failure ? { failure: answer.failure } : {}) };

  if (provider.id !== 'mediavine') {
    const stored = await putCredential(env, { provider: provider.id, fields }, { expectedWebhook });
    if (!stored.ok) return stored;
  }
  // The verdict the provider just gave, stamped on the row it proves: the card
  // reads `last_ok_at` as "this credential worked", and it did, a moment ago.
  await recordCredentialOutcome(env, provider.id, { ok: true, error: null, at: checkedAt });
  const credit = exactUsd(answer.facts.creditUsd);
  if (provider.id === 'dataforseo' && credit !== null) {
    await recordDataForSeoBalance(env, credit, checkedAt);
  }
  // The health row the Test button records under, for the connection
  // revision this write created.
  const health = await tryHealthConnection(env, provider.id);
  await observeIntegration(env, health, {
    capability: PROBE_CAPABILITY[provider.id],
    observedAt: checkedAt,
    ok: true,
    code: 'provider',
    evidenceSource: 'probe',
  });
  return { ok: true, verdict: 'accepted', checkedAt, facts: answer.facts };
}

async function askHostedNtasks(env: IngestEnv, fields: Record<string, string>, fetchImpl: typeof fetch): Promise<CandidateAnswer> {
  const result = await checkHostedNtasks(env, fields, fetchImpl);
  if (result.outcome === 'answered') return { verdict: 'accepted', facts: result.facts ?? {} };
  const verdict = result.outcome === 'invalid' || result.outcome === 'refused' ? 'refused' : 'unreachable';
  return { verdict, ...(result.failure ? { failure: result.failure } : {}) };
}

/**
 * Show the details to the provider with its free read-only call, and classify
 * the answer. Never throws: a transport failure is `unreachable`.
 */
export async function askProvider(
  env: IngestEnv,
  provider: IntegrationProvider,
  fields: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<CandidateAnswer> {
  if (provider.id === 'local-model') return { verdict: 'refused' };
  if (provider.id === 'cloudflare') {
    try {
      const databases = await listD1Databases(fields, fetchImpl);
      return { verdict: 'accepted', facts: { databases: databases.length, cloudflareD1: { accountId: fields.CLOUDFLARE_ACCOUNT_ID!, databases } } };
    }
    catch (error) {
      return {
        verdict: error instanceof CloudflareD1Error && ['access_denied', 'invalid_configuration'].includes(error.code) ? 'refused' : 'unreachable',
        ...(error instanceof CloudflareD1Error && error.failure ? { failure: error.failure } : {}),
      };
    }
  }
  if (provider.id === 'ntasks') {
    const checked = await checkNtasks(fields, fetchImpl);
    if (checked.outcome === 'answered') return { verdict: 'accepted', facts: checked.facts ?? {} };
    return { verdict: checked.outcome === 'refused' || checked.outcome === 'invalid' ? 'refused' : 'unreachable',
      ...(checked.failure ? { failure: checked.failure } : {}) };
  }
  if (provider.id === 'bing-webmaster') return askBing(fields, fetchImpl);
  if (provider.id === 'dataforseo') return askDataForSeo(fields, fetchImpl);
  if (provider.id === 'posthog') return askPosthog(fields, fetchImpl);
  if (provider.id === 'crux') return askCrux(fields, fetchImpl);
  if (provider.id === 'stripe') return askStripe(fields, fetchImpl);
  if (provider.id === 'adsense') {
    const verdict = await checkAdSense(env, fields, fetchImpl);
    return verdict === 'accepted' ? { verdict, facts: {} } : { verdict };
  }
  if (provider.id === 'mercury') {
    const verdict = await checkMercuryKey(fields[MERCURY_KEY_FIELD] ?? '', fetchImpl, WATCHED_REQUEST_TIMEOUT_MS);
    return verdict === 'accepted' ? { verdict: 'accepted', facts: {} }
      : { verdict: verdict === 'refused' ? 'refused' : 'unreachable' };
  }
  if (provider.id === 'calendar') return fromProbe(() => probeCalendar(env, fields, withTimeout(fetchImpl)));
  if (provider.id === 'discord') return fromProbe(() => probeWebhooks(env, fields, withTimeout(fetchImpl)));
  // A provider that declares `connect` without a reader here is a catalog
  // change nobody finished; saying "no answer" keeps it from being stored.
  return { verdict: 'unreachable' };
}

/**
 * Calendar feeds and Discord: the Test button's own proof, run before anything
 * is kept. A feed that is not a calendar, or a webhook Discord no longer knows,
 * is a refusal; a timeout, a throttle or a 5xx is no answer.
 */
async function fromProbe(run: () => Promise<ProbeFound>): Promise<CandidateAnswer> {
  let found: ProbeFound;
  try {
    found = await run();
  } catch {
    return { verdict: 'unreachable' };
  }
  const { result } = found;
  if (found.ok) return { verdict: 'accepted', facts: typeof result.facts?.feeds === 'number' ? { feeds: result.facts.feeds } : {} };
  return result.outcome === 'refused' || result.outcome === 'invalid' || result.outcome === 'not-connected'
    ? { verdict: 'refused', ...(result.failure ? { failure: result.failure } : {}) }
    : { verdict: 'unreachable' };
}

/** Bing: `GetUserSites`, the call the collector and the Test button open with. */
async function askBing(fields: Record<string, string>, fetchImpl: typeof fetch): Promise<CandidateAnswer> {
  try {
    const sites = await getBingVerifiedSites(fields.BING_WEBMASTER_API_KEY!, withTimeout(fetchImpl));
    return { verdict: 'accepted', facts: { sites: sites.size } };
  } catch (error) {
    return bingRefused(error) ? { verdict: 'refused' } : { verdict: 'unreachable' };
  }
}

/**
 * A refusal is Bing ANSWERING no: a 400/401/403, or a 2xx whose body carries
 * Bing's own error (bing-client.ts names both `bwt_http_<status>`). A timeout,
 * a network failure, a throttle (429) or a 5xx is Bing not answering.
 */
export function bingRefused(error: unknown): boolean {
  if (!(error instanceof SignalError)) return false;
  const status = /^bwt_http_(\d{3})$/.exec(error.code)?.[1];
  if (status === undefined) return false;
  const code = Number(status);
  return (code >= 200 && code < 300) || code === 400 || code === 401 || code === 403;
}

/** DataForSEO: the free account endpoint, which also states the prepaid credit. */
async function askDataForSeo(fields: Record<string, string>, fetchImpl: typeof fetch): Promise<CandidateAnswer> {
  let authorization: string;
  try {
    authorization = `Basic ${btoa(`${fields.DATAFORSEO_LOGIN}:${fields.DATAFORSEO_PASSWORD}`)}`;
  } catch {
    // Characters HTTP Basic cannot carry: no account can be named by them.
    return { verdict: 'refused' };
  }
  try {
    const read = await readDataForSeoAccount(authorization, fetchImpl, WATCHED_REQUEST_TIMEOUT_MS);
    if (read.ok) return { verdict: 'accepted', facts: { creditUsd: read.usd } };
    if (read.reason === 'unauthorized' || read.reason === 'refused') return { verdict: 'refused' };
    return read.status === 403 ? { verdict: 'refused' } : { verdict: 'unreachable' };
  } catch {
    return { verdict: 'unreachable' };
  }
}

/**
 * PostHog: the one personal API key, shown to the US and EU clouds at once;
 * the region that lists its projects is the key's region. Both refusing is a
 * refusal; anything else without an acceptance is no answer.
 */
async function askPosthog(fields: Record<string, string>, fetchImpl: typeof fetch): Promise<CandidateAnswer> {
  const key = fields[POSTHOG_ACCOUNT_KEY_SLOT];
  if (!key) return { verdict: 'refused' };
  const read = await readPosthogAccount(key, fetchImpl, WATCHED_REQUEST_TIMEOUT_MS);
  if (read.verdict !== 'accepted') return { verdict: read.verdict };
  return { verdict: 'accepted', facts: { projects: read.projects.length, region: read.region } };
}

/**
 * Chrome UX Report: one query on a reserved origin. The key is judged before
 * the origin, so "no data" accepts it as a record does; a throttle is no answer.
 */
async function askCrux(fields: Record<string, string>, fetchImpl: typeof fetch): Promise<CandidateAnswer> {
  const verdict = await checkCruxKey(fields[CRUX_KEY_FIELD] ?? '', CRUX_KEY_CHECK_ORIGIN, fetchImpl, WATCHED_REQUEST_TIMEOUT_MS);
  if (verdict === 'accepted') return { verdict: 'accepted', facts: {} };
  return verdict === 'refused' ? { verdict: 'refused' } : { verdict: 'unreachable' };
}

/** Stripe: one read of the account balance; a throttle is no answer. */
async function askStripe(fields: Record<string, string>, fetchImpl: typeof fetch): Promise<CandidateAnswer> {
  const verdict = await checkStripeKey(fields[STRIPE_KEY_FIELD] ?? '', fetchImpl, WATCHED_REQUEST_TIMEOUT_MS);
  if (verdict === 'accepted') return { verdict: 'accepted', facts: {} };
  return verdict === 'refused' ? { verdict: 'refused' } : { verdict: 'unreachable' };
}

/** Bound Bing's call by the panel's patience rather than the collector's. */
function withTimeout(fetchImpl: typeof fetch): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) =>
    fetchImpl(input, { ...init, signal: AbortSignal.timeout(WATCHED_REQUEST_TIMEOUT_MS) })) as typeof fetch;
}

async function askLocalModel(env: IngestEnv, fields: Record<string, string>, fetchImpl: typeof fetch): Promise<CandidateAnswer> {
  try { await checkLocalModel(env, fields, fetchImpl); return { verdict: 'accepted', facts: {} }; }
  catch (error) { return { verdict: error instanceof LocalModelError && ['access', 'configuration', 'model-missing'].includes(error.code) ? 'refused' : 'unreachable', failure: localModelFailure(error) }; }
}
