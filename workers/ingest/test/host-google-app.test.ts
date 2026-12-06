// A hosted server's own Google client. A workspace that stores no sign-in app
// signs in to Google and to AdSense through it, and the client's secret reaches
// Google's token endpoint and nothing else: no stored row, summary, return
// value or log line. Against a real store and real WebCrypto, with Google
// stubbed at the HTTP boundary.

import { env } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ADSENSE_OAUTH_SCOPES, GOOGLE_OAUTH_SCOPES, googleOAuthRedirectUri } from '@noticeos/contract';
import { credentialSummary, deleteCredential, listCredentialSummaries, putCredential, resolveCredential } from '../src/credentials.js';
import { disconnectCredential, probeCredential } from '../src/credential-probes.js';
import { beginStoredGoogleOAuth, exchangeStoredGoogleOAuth, resolveGoogleCredential, resolveGoogleOAuthApp } from '../src/google-oauth.js';
import { discoverSites } from '../src/site-discovery.js';
import { reset, storedCredential } from './helpers.js';

const HOST_ID = 'host-client.apps.googleusercontent.com';
const HOST_SECRET = 'SEKRIT-host-client-secret-do-not-echo';
const OWN_ID = 'workspace-client.apps.googleusercontent.com';
const OWN_SECRET = 'SEKRIT-workspace-client-secret';
const ORIGIN = 'http://127.0.0.1:5173';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const APPS = { google: 'google-oauth-app', adsense: 'adsense-oauth-app' } as const;
const GRANT = { google: 'GOOGLE_OAUTH_REFRESH_TOKEN', adsense: 'ADSENSE_REFRESH_TOKEN' } as const;
const SCOPES = { google: GOOGLE_OAUTH_SCOPES, adsense: ADSENSE_OAUTH_SCOPES } as const;
type Provider = keyof typeof APPS;

const hosted = (bindings: Record<string, unknown> = { GOOGLE_OAUTH_CLIENT_ID: HOST_ID, GOOGLE_OAUTH_CLIENT_SECRET: HOST_SECRET }): IngestEnv =>
  ({ ...env, NOTICEOS_WORKSPACE_PROFILE: 'hosted', ...bindings }) as IngestEnv;

beforeEach(reset);
afterEach(() => vi.restoreAllMocks());

/** Google's token endpoint and AdSense's account listing. Records every token
 * request's form and issues one refresh token per authorization code. */
function google() {
  const tokens: URLSearchParams[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.href === TOKEN_URL) {
      const form = new URLSearchParams(String(init?.body));
      tokens.push(form);
      const adsense = (form.get('redirect_uri') ?? '').includes('/adsense/') || form.get('refresh_token')?.startsWith('adsense-');
      const provider: Provider = adsense ? 'adsense' : 'google';
      return Response.json({ access_token: 'synthetic-access', scope: SCOPES[provider].join(' '),
        ...(form.get('grant_type') === 'authorization_code' ? { refresh_token: `${provider}-refresh-${form.get('code')}` } : {}) });
    }
    if (url.pathname === '/oauth2/v3/userinfo') return Response.json({ email: 'ops@example.test' });
    if (url.pathname === '/v2/accounts') return Response.json({ accounts: [{ name: 'accounts/pub-1' }] });
    if (url.pathname === '/v2/accounts/pub-1/sites') return Response.json({ sites: [{ name: 'accounts/pub-1/sites/1', domain: 'meadow.example', reportingDimensionId: 'site:1', state: 'READY' }] });
    throw new Error(`Unexpected fixture route ${url.href}`);
  });
  return tokens;
}

async function signIn(target: IngestEnv, provider: Provider, code: string) {
  const started = await beginStoredGoogleOAuth(target, ORIGIN, 'synthetic-state', provider);
  if (!started.ok) return { started, completed: null };
  const completed = await exchangeStoredGoogleOAuth(target, { code, redirectUri: googleOAuthRedirectUri(ORIGIN, provider), provider });
  return { started, completed };
}

function ownApp(provider: Provider): { provider: (typeof APPS)[Provider]; fields: Record<string, string> } {
  return { provider: APPS[provider], fields: provider === 'adsense'
    ? { ADSENSE_OAUTH_CLIENT_ID: OWN_ID, ADSENSE_OAUTH_CLIENT_SECRET: OWN_SECRET }
    : { GOOGLE_OAUTH_CLIENT_ID: OWN_ID, GOOGLE_OAUTH_CLIENT_SECRET: OWN_SECRET } };
}

it.each(['google', 'adsense'] as const)('a workspace with no app of its own completes %s sign-in through the host client and stores only its grant', async provider => {
  const target = hosted();
  const tokens = google();
  const logged: unknown[][] = [];
  for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...line) => { logged.push(line); });

  const { started, completed } = await signIn(target, provider, 'first');
  expect(started.ok && new URL(started.authorizeUrl).searchParams.get('client_id')).toBe(HOST_ID);
  expect(completed).toMatchObject({ ok: true, account: 'ops@example.test' });
  expect(Object.fromEntries(tokens[0]!)).toMatchObject({ grant_type: 'authorization_code', client_id: HOST_ID, client_secret: HOST_SECRET });

  // The workspace holds its grant and no client: neither app is stored, and
  // the grant's row carries the refresh token alone.
  expect((await resolveCredential(target, provider, 'store-only')).fields).toEqual({ [GRANT[provider]]: `${provider}-refresh-first` });
  expect(await storedCredential('google-oauth-app')).toBeNull();
  expect(await storedCredential('adsense-oauth-app')).toBeNull();
  expect(await credentialSummary(target, provider)).toMatchObject({ source: 'store', auth: 'oauth', missingFields: [] });

  // The stored grant is used with the host client it was issued under.
  if (provider === 'adsense') {
    expect(await discoverSites(target, 'adsense')).toMatchObject({ ok: true, sites: [{ host: 'meadow.example' }] });
    expect(Object.fromEntries(tokens.at(-1)!)).toMatchObject({ grant_type: 'refresh_token', client_id: HOST_ID, client_secret: HOST_SECRET, refresh_token: 'adsense-refresh-first' });
  } else {
    expect((await resolveGoogleCredential(target)).oauth).toMatchObject({ clientId: HOST_ID, refreshToken: 'google-refresh-first' });
  }

  const summaries = await listCredentialSummaries(target);
  const app = summaries.summaries.find(summary => summary.provider === APPS[provider]);
  expect(app).toMatchObject({ source: 'env', missingFields: [] });
  const shown = [started, completed, summaries, await probeCredential(target, APPS[provider]), await probeCredential(target, provider), logged];
  expect(JSON.stringify(shown)).not.toContain(HOST_SECRET);
});

it('uses the app a workspace stores instead of the host client, readable or not', async () => {
  const target = hosted();
  const tokens = google();
  for (const provider of ['google', 'adsense'] as const) {
    expect((await putCredential(target, ownApp(provider))).ok).toBe(true);
    expect(await resolveGoogleOAuthApp(target, provider)).toEqual({ clientId: OWN_ID, clientSecret: OWN_SECRET, host: false });
    expect((await credentialSummary(target, APPS[provider]))?.source).toBe('store');
    const { started, completed } = await signIn(target, provider, 'own');
    expect(started.ok && new URL(started.authorizeUrl).searchParams.get('client_id')).toBe(OWN_ID);
    expect(completed?.ok).toBe(true);
    expect(tokens.at(-1)?.get('client_id')).toBe(OWN_ID);
  }
  expect((await resolveCredential(target, 'adsense')).fields).toEqual({
    ADSENSE_CLIENT_ID: OWN_ID, ADSENSE_CLIENT_SECRET: OWN_SECRET, ADSENSE_REFRESH_TOKEN: 'adsense-refresh-own' });

  const unreadable = { ...target, CREDENTIALS_KEY: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))) };
  for (const provider of ['google', 'adsense'] as const) {
    expect(await resolveGoogleOAuthApp(unreadable, provider)).toBeNull();
    expect(await resolveCredential(unreadable, APPS[provider])).toMatchObject({ source: 'none', fields: {} });
    expect(await beginStoredGoogleOAuth(unreadable, ORIGIN, 'synthetic-state', provider)).toEqual({ ok: false, error: 'app_missing' });
  }
});

it('replaces the client stored beside an AdSense grant when the next sign-in runs through the host client', async () => {
  const target = hosted();
  const tokens = google();
  expect((await putCredential(target, ownApp('adsense'))).ok).toBe(true);
  expect((await signIn(target, 'adsense', 'own')).completed?.ok).toBe(true);
  // The grant issued under the workspace's own client keeps working after
  // that app is removed, because its client is stored beside it.
  await deleteCredential(target, 'adsense-oauth-app');
  expect((await discoverSites(target, 'adsense')).ok).toBe(true);
  expect(tokens.at(-1)?.get('client_id')).toBe(OWN_ID);

  expect((await signIn(target, 'adsense', 'host')).completed?.ok).toBe(true);
  expect((await resolveCredential(target, 'adsense')).fields).toEqual({ ADSENSE_REFRESH_TOKEN: 'adsense-refresh-host' });
  expect((await discoverSites(target, 'adsense')).ok).toBe(true);
  expect(Object.fromEntries(tokens.at(-1)!)).toMatchObject({ client_id: HOST_ID, refresh_token: 'adsense-refresh-host' });
});

it('counts an AdSense grant with no client beside it as complete only where the server supplies the client', async () => {
  const typed = { provider: 'adsense' as const, fields: { ADSENSE_REFRESH_TOKEN: 'adsense-refresh-typed' } };
  for (const server of [{ ...hosted(), NOTICEOS_WORKSPACE_PROFILE: 'standalone' } as IngestEnv, hosted({})]) {
    expect(await putCredential(server, typed)).toMatchObject({ ok: false, error: 'validation', issues: [{ path: 'ADSENSE_CLIENT_ID', code: 'incomplete' }] });
    expect(await storedCredential('adsense')).toBeNull();
  }
  // Half a stored client is not completed by the host's.
  expect(await putCredential(hosted(), { provider: 'adsense', fields: { ...typed.fields, ADSENSE_CLIENT_ID: OWN_ID } }))
    .toMatchObject({ ok: false, error: 'validation', issues: [{ path: 'ADSENSE_CLIENT_SECRET', code: 'incomplete' }] });
  expect(await storedCredential('adsense')).toBeNull();

  // A grant issued under the host client reads incomplete on a server that
  // no longer supplies that client.
  google();
  expect((await signIn(hosted(), 'adsense', 'first')).completed?.ok).toBe(true);
  expect(await credentialSummary(hosted(), 'adsense')).toMatchObject({ auth: 'oauth', missingFields: [] });
  expect(await credentialSummary(hosted({}), 'adsense')).toMatchObject({ auth: null, missingFields: ['ADSENSE_CLIENT_ID', 'ADSENSE_CLIENT_SECRET'] });
});

it('gives no workspace a way to change or remove the host client', async () => {
  const target = hosted();
  // Removing the app is a no-op on a workspace that stores none.
  for (const provider of ['google', 'adsense'] as const) {
    await disconnectCredential(target, APPS[provider]);
    expect(await resolveGoogleOAuthApp(target, provider)).toEqual({ clientId: HOST_ID, clientSecret: HOST_SECRET, host: true });
  }
  // Storing an app changes this workspace alone; removing it returns the
  // workspace to the host client.
  expect((await putCredential(target, ownApp('google'))).ok).toBe(true);
  expect(await resolveGoogleOAuthApp(target, 'google')).toMatchObject({ clientId: OWN_ID, host: false });
  await disconnectCredential(target, 'google-oauth-app');
  expect(await resolveGoogleOAuthApp(target, 'google')).toMatchObject({ clientId: HOST_ID, host: true });
});

it('gives only the two sign-in apps a host-level source on a hosted server', async () => {
  const target = hosted({ GOOGLE_OAUTH_CLIENT_ID: HOST_ID, GOOGLE_OAUTH_CLIENT_SECRET: HOST_SECRET,
    GOOGLE_OAUTH_REFRESH_TOKEN: 'ambient-grant', BING_WEBMASTER_API_KEY: 'ambient-key',
    ADSENSE_OAUTH_CLIENT_ID: 'ambient-adsense-client', ADSENSE_OAUTH_CLIENT_SECRET: 'ambient-adsense-secret' });
  const fromEnvironment = (await listCredentialSummaries(target)).summaries
    .filter(summary => summary.source === 'env').map(summary => summary.provider).sort();
  expect(fromEnvironment).toEqual(['adsense-oauth-app', 'google-oauth-app']);
  // One client serves both sign-ins; an AdSense-named binding is not read.
  expect(await resolveGoogleOAuthApp(target, 'adsense')).toEqual({ clientId: HOST_ID, clientSecret: HOST_SECRET, host: true });
  for (const provider of ['google', 'adsense', 'bing-webmaster'] as const) {
    expect(await resolveCredential(target, provider)).toMatchObject({ source: 'none', fields: {} });
  }
  // A caller that asks for the store alone never receives the host client.
  expect(await resolveCredential(target, 'google-oauth-app', 'store-only')).toMatchObject({ source: 'none', fields: {} });
});

it.each([
  ['a hosted server with no host client', () => hosted({})],
  ['a hosted server with half a host client', () => hosted({ GOOGLE_OAUTH_CLIENT_ID: HOST_ID })],
  ['a demo server', () => ({ ...hosted(), NOTICEOS_WORKSPACE_PROFILE: 'demo' }) as IngestEnv],
])('%s has no sign-in app until a workspace stores one', async (_name, server) => {
  const target = server();
  for (const provider of ['google', 'adsense'] as const) {
    expect(await resolveGoogleOAuthApp(target, provider)).toBeNull();
    expect(await beginStoredGoogleOAuth(target, ORIGIN, 'synthetic-state', provider)).toEqual({ ok: false, error: 'app_missing' });
    expect((await credentialSummary(target, APPS[provider]))?.source).toBe('none');
  }
});

it('keeps a standalone installation on its own bindings, one per sign-in', async () => {
  const target = { ...hosted(), NOTICEOS_WORKSPACE_PROFILE: 'standalone' } as IngestEnv;
  expect(await resolveGoogleOAuthApp(target, 'google')).toEqual({ clientId: HOST_ID, clientSecret: HOST_SECRET, host: false });
  expect(await resolveGoogleOAuthApp(target, 'adsense')).toBeNull();
});
