// A customer server's host chooses which providers a person's own press may
// reach. These check the answer for the rest: it says so, asks nobody, and
// leaves the stored key and its record as they were.

import { env } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { connectCredential } from '../src/credential-connect.js';
import { probeCredential } from '../src/credential-probes.js';
import { putCredential, resolveCredential } from '../src/credentials.js';
import { hostAllows, webhookAddresses } from '../src/host-approvals.js';
import { syncMediavine } from '../src/mediavine.js';
import { discoverSites } from '../src/site-discovery.js';
import { credentialVerdict, forgetCredentials, reset } from './helpers.js';

const WEBHOOK = 'https://discord.com/api/webhooks/123456789012345678/fixture-channel-token';
const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({}));
const server = (connections?: object) => ({ ...env, NOTICEOS_WORKSPACE_PROFILE: 'hosted',
  ...(connections ? { NOTICEOS_CUSTOMER_CONNECTIONS: JSON.stringify(connections) } : {}) }) as unknown as typeof env;
const approved = { connect: ['stripe'], collect: ['stripe'], webhooks: [] };

beforeEach(async () => { await reset(); fetchImpl.mockClear(); });
afterEach(async () => { await forgetCredentials(); });

it('asks no provider the server’s administrator left off, and records nothing against its key', async () => {
  const off = server(approved);
  expect((await putCredential(env, { provider: 'bing-webmaster', fields: { BING_WEBMASTER_API_KEY: 'fixture-key' } })).ok).toBe(true);
  const before = await credentialVerdict('bing-webmaster');
  expect(await probeCredential(off, 'bing-webmaster', { fetchImpl })).toMatchObject({ ok: false, result: { outcome: 'not-checked', failure: { kind: 'provider-not-approved' } } });
  expect(await connectCredential(off, { provider: 'bing-webmaster', fields: { BING_WEBMASTER_API_KEY: 'another-key' } }, { fetchImpl }))
    .toMatchObject({ verdict: 'unreachable', failure: { kind: 'provider-not-approved' } });
  expect(await discoverSites(off, 'bing-webmaster', { fetchImpl })).toMatchObject({ ok: false, reason: 'not-approved' });
  expect(await syncMediavine(off, { asset: 'meadow.example' }, { fetchImpl })).toMatchObject({ ok: false, outcome: 'skipped' });
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(await credentialVerdict('bing-webmaster')).toEqual(before);
  expect((await resolveCredential(env, 'bing-webmaster')).fields.BING_WEBMASTER_API_KEY, 'the key that was saved stays').toBe('fixture-key');
});

it('names approvals only on a customer server that has them', async () => {
  expect(hostAllows(server(approved), 'collect', 'stripe')).toBe(true);
  expect(hostAllows(server(approved), 'collect', 'posthog')).toBe(false);
  expect(hostAllows(server(approved), 'connect', 'ntasks')).toBe(true);
  expect(hostAllows(server(), 'connect', 'posthog')).toBe(true);
  // A standalone operator's own computer needs no approval, whatever its environment holds.
  const standalone = { ...server(approved), NOTICEOS_WORKSPACE_PROFILE: 'standalone' } as unknown as typeof env;
  expect(hostAllows(standalone, 'connect', 'posthog')).toBe(true);
  expect(await webhookAddresses(standalone)).toBeUndefined();
});

it('sends a test message only to a channel the server approved for this workspace', async () => {
  const workspaceId = await env.STORE.workspaceId();
  const here = server({ ...approved, webhooks: [{ workspaceId, webhookId: '123456789012345678' }] });
  const elsewhere = server({ ...approved, webhooks: [{ workspaceId: '00000000-0000-4000-8000-000000000009', webhookId: '123456789012345678' }] });
  expect((await webhookAddresses(here))!(WEBHOOK)).toBe(true);
  expect((await webhookAddresses(here))!(WEBHOOK.replace('123456789012345678', '999'))).toBe(false);
  expect((await webhookAddresses(elsewhere))!(WEBHOOK)).toBe(false);
});
