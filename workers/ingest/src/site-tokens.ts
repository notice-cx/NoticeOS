// One site's token, saved on its own row. Clarity issues one data-export
// token per project and offers no call cheap enough to prove one, so a token
// is saved the moment it is pasted and the proof is the export, run only on an
// explicit Run now. The credential is still one encrypted row holding a map of
// site → token; a paste is merged into that map here, inside the Worker that
// alone can open it, so it never replaces the other sites' tokens. What the
// map held before, from the store or folded from the legacy environment
// bindings, is carried into the write.

import type { DeleteSiteTokenInput, DeleteSiteTokenResult, IntegrationProvider, PutSiteTokenInput, PutSiteTokenResult } from '@noticeos/contract';
import { credentialAuthState, holdsSiteKeys, integrationProvider } from '@noticeos/contract';
import { putCredential, resolveCredential } from './credentials.js';
import { disconnectCredential } from './credential-probes.js';
import { deleteTempoSaleToken, isTempoSaleTokenProvider, putTempoSaleToken } from './tempo-sale-tokens.js';

/** The per-site map field a `site-tokens` provider stores its tokens in. */
export function siteTokenField(provider: IntegrationProvider): string | null {
  if (provider.connect?.kind !== 'site-tokens') return null;
  return provider.fields.find((field) => field.kind === 'asset-map' && field.managed !== true)?.name ?? null;
}

/**
 * Save one site's token into its provider's per-site map. The token must be
 * non-empty and the site one of the portfolio's own; everything else about it
 * is the store's own validation, run by `putCredential` on the merged map.
 */
export async function putSiteToken(env: IngestEnv, input: PutSiteTokenInput): Promise<PutSiteTokenResult> {
  if (isTempoSaleTokenProvider(input?.provider)) return putTempoSaleToken(env, input);
  const provider = integrationProvider(String(input?.provider));
  if (provider === null) return { ok: false, error: 'unknown_provider', provider: String(input?.provider) };
  const field = siteTokenField(provider);
  if (field === null) return { ok: false, error: 'not_supported', provider: provider.id };
  const asset = typeof input.asset === 'string' ? input.asset.trim() : '';
  const token = typeof input.token === 'string' ? input.token.trim() : '';
  if (token === '') return { ok: false, error: 'validation', issues: [{ path: 'token', code: 'required', message: 'The token is required.' }] };
  // One of the installation's own sites, never the OS: the site list on Postgres.
  const known = asset !== '' && (await env.STORE.read((tx) =>
    tx.query(`SELECT 1 AS known FROM noticeos.assets WHERE asset_id = $1 AND NOT is_os`, [asset]),
  )).length > 0;
  if (!known) return { ok: false, error: 'validation', issues: [{ path: 'asset', code: 'unknown_asset', message: 'That product is not one of this installation’s.' }] };

  const current = await resolveCredential(env, provider.id);
  let map: Record<string, string> = {};
  const held = current.fields[field];
  if (typeof held === 'string' && held.trim() !== '') {
    try {
      const parsed: unknown = JSON.parse(held);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        map = Object.fromEntries(Object.entries(parsed as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== ''));
      }
    } catch {
      // A map that does not parse holds no token this write could keep.
    }
  }
  map[asset] = token;
  const fields: Record<string, string> = {};
  for (const other of provider.fields) {
    const value = current.fields[other.name];
    if (other.name !== field && typeof value === 'string' && value !== '') fields[other.name] = value;
  }
  fields[field] = JSON.stringify(map);
  return putCredential(env, { provider: provider.id, fields });
}

/** A per-site map as stored: site → key, keys that are not text dropped. */
function siteKeyMap(held: unknown): Record<string, string> | null {
  if (typeof held !== 'string' || held.trim() === '') return null;
  try {
    const parsed: unknown = JSON.parse(held);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  } catch {
    return null;
  }
}

/**
 * Forget one site's key from each per-site map its provider stores (Clarity's
 * project tokens, PostHog's older keys per site), for a site the operator
 * removed. Inside the Worker that alone can open the credential, every other
 * field and every other site's key is written back as it was. When the site's
 * key was all the credential held, the credential is disconnected instead:
 * a row that answers for no site is not a connection.
 */
export async function deleteSiteToken(env: IngestEnv, input: DeleteSiteTokenInput): Promise<DeleteSiteTokenResult> {
  if (isTempoSaleTokenProvider(input?.provider)) return deleteTempoSaleToken(env, input);
  const provider = integrationProvider(String(input?.provider));
  if (provider === null) return { ok: false, error: 'unknown_provider', provider: String(input?.provider) };
  if (!holdsSiteKeys(provider)) return { ok: false, error: 'not_supported', provider: provider.id };
  const asset = typeof input.asset === 'string' ? input.asset.trim() : '';
  if (asset === '') return { ok: false, error: 'validation', issues: [{ path: 'asset', code: 'required', message: 'The product is required.' }] };

  // Only what the store holds: a key from the legacy environment bindings is
  // the operator's file to edit, not a row this write can change.
  const current = await resolveCredential(env, provider.id, 'store-only');
  if (current.source !== 'store') return { ok: true, removed: false, disconnected: false };
  const fields: Record<string, string> = {};
  let removed = false;
  for (const field of provider.fields) {
    const value = current.fields[field.name];
    if (typeof value !== 'string' || value === '') continue;
    const map = field.kind === 'asset-map' ? siteKeyMap(value) : null;
    if (map === null || !Object.hasOwn(map, asset)) {
      fields[field.name] = value;
      continue;
    }
    delete map[asset];
    removed = true;
    // An emptied map is dropped: the store refuses an empty object.
    if (Object.keys(map).length > 0) fields[field.name] = JSON.stringify(map);
  }
  if (!removed) return { ok: true, removed: false, disconnected: false };
  if (!credentialAuthState(provider, Object.keys(fields)).complete) {
    const gone = await disconnectCredential(env, provider.id);
    return gone.ok ? { ok: true, removed: true, disconnected: true } : gone;
  }
  // Every field is named, a managed one included, so nothing the write left
  // out is carried back: that would restore the key just removed.
  const saved = await putCredential(env, { provider: provider.id, fields }, { wholeGrant: true });
  return saved.ok ? { ok: true, removed: true, disconnected: false } : saved;
}
