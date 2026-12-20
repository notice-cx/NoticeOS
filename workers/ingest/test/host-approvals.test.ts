// A customer server's host chooses which providers a person's own press may
// reach. These check the answer for the rest: it says so, asks nobody, and
// leaves the stored key and its record as they were.

import { env } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { connectCredential } from '../src/credential-connect.js';
import { probeCredential } from '../src/credential-probes.js';
import { putCredential, resolveCredential } from '../src/credentials.js';
import { applyConfigOps } from '../src/config-store.js';
import { hostAllows, savesUnapprovedReport, webhookAddresses } from '../src/host-approvals.js';
import { syncMediavine } from '../src/mediavine.js';
import { discoverSites } from '../src/site-discovery.js';
import { credentialVerdict, forgetCredentials, reset } from './helpers.js';

const WEBHOOK = 'https://discord.com/api/webhooks/123456789012345678/fixture-channel-token';
const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({}));
const server = (connections?: object) => ({ ...env, NOTICEOS_WORKSPACE_PROFILE: 'hosted',
  ...(connections ? { NOTICEOS_CUSTOMER_CONNECTIONS: JSON.stringify(connections) } : {}) }) as unknown as typeof env;
const approved = { connect: ['stripe'], collect: ['stripe'], webhooks: [], reports: [] };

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

it('refuses to save a nightly report address the server did not approve for that site', async () => {
  const workspaceId = await env.STORE.workspaceId();
  const here = server({ ...approved, reports: [{ workspaceId, asset: 'meadow.example', urls: ['https://meadow.example/metrics'] }] });
  const elsewhere = server({ ...approved, reports: [{ workspaceId: '00000000-0000-4000-8000-000000000009', asset: 'meadow.example', urls: ['https://meadow.example/metrics'] }] });
  const add = (asset: string, url: string) => [{ kind: 'file-json-insert', file: 'config/pull.json', pointer: '/-', value: { asset, url, format: 'prometheus', enabled: true } }];
  const move = (url: string) => [{ kind: 'file-json-set', file: 'config/pull.json', pointer: '/0/url', value: url }];
  const seeded = await applyConfigOps(env, { slug: 'fixture-pull', actor: 'fixture', ops: ['meadow', 'lantern'].map(name => ({
    kind: 'file-json-insert' as const, file: 'config/pull.json', pointer: '/-',
    value: { asset: name + '.example', url: 'https://' + name + '.example/metrics', format: 'prometheus', enabled: true } })) });
  expect(seeded.ok, JSON.stringify(seeded)).toBe(true);
  const moveSecond = (url: string) => [{ kind: 'file-json-set', file: 'config/pull.json', pointer: '/1/url', value: url }];
  expect(await savesUnapprovedReport(here, add('meadow.example', 'https://meadow.example/metrics'))).toBe(false);
  expect(await savesUnapprovedReport(here, move('https://meadow.example/metrics'))).toBe(false);
  expect(await savesUnapprovedReport(here, add('meadow.example', 'https://meadow.example/other'))).toBe(true);
  expect(await savesUnapprovedReport(here, add('lantern.example', 'https://meadow.example/metrics')), 'approved for another site').toBe(true);
  expect(await savesUnapprovedReport(here, move('https://unknown.example/metrics'))).toBe(true);
  expect(await savesUnapprovedReport(here, moveSecond('https://meadow.example/metrics')), 'moved onto another site').toBe(true);
  expect(await savesUnapprovedReport(elsewhere, add('meadow.example', 'https://meadow.example/metrics')), 'approved for another workspace').toBe(true);
  // Pausing, removing and unrelated saves name no address.
  expect(await savesUnapprovedReport(here, [{ kind: 'file-json-set', file: 'config/pull.json', pointer: '/0/enabled', value: false }])).toBe(false);
  expect(await savesUnapprovedReport(here, [{ kind: 'file-json-delete', file: 'config/pull.json', pointer: '/0' }])).toBe(false);
  // Without the server's list, and on a standalone computer, any address may be saved.
  expect(await savesUnapprovedReport(server(), move('https://unknown.example/metrics'))).toBe(false);
  const standalone = { ...here, NOTICEOS_WORKSPACE_PROFILE: 'standalone' } as unknown as typeof env;
  expect(await savesUnapprovedReport(standalone, move('https://unknown.example/metrics'))).toBe(false);
});
