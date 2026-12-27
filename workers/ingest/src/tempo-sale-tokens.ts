// A customer workspace's token for reading one product's own Tempo sale records.
// The standalone profile keeps such tokens in the installation's `ASSET_TOKENS`
// file. A workspace has no such file, so its owner or operator saves the token
// here, one per product, in the workspace's encrypted store.

import type { DeleteSiteTokenInput, DeleteSiteTokenResult, PutCredentialResult, PutSiteTokenInput, PutSiteTokenResult } from '@noticeos/contract';
import { TEMPO_MPP_SOURCE, TEMPO_SALE_TOKEN_RE } from '@noticeos/contract/tempo-mpp';
import type { Transaction } from '@noticeos/postgres';
import { workspaceProfile } from '../../../scripts/product-env.mjs';
import { CredentialKeyError, saveTempoSaleToken, tempoSaleToken } from './credentials.js';
import type { TempoSaleSite } from './tempo-mpp-sales.js';

/** Whether a site-token request names Tempo, which is not in the integration catalog. */
export const isTempoSaleTokenProvider = (provider: unknown): boolean => provider === TEMPO_MPP_SOURCE;

const refused = (path: 'asset' | 'token', code: string, message: string): Extract<PutCredentialResult, { error: 'validation' }> =>
  ({ ok: false, error: 'validation', issues: [{ path, code, message }] });

export async function putTempoSaleToken(env: IngestEnv, input: PutSiteTokenInput): Promise<PutSiteTokenResult> {
  if (workspaceProfile(env) === 'standalone') return { ok: false, error: 'not_supported', provider: TEMPO_MPP_SOURCE };
  const asset = typeof input.asset === 'string' ? input.asset.trim() : '';
  const token = typeof input.token === 'string' ? input.token.trim() : '';
  if (token === '') return refused('token', 'required', 'The token is required.');
  if (!TEMPO_SALE_TOKEN_RE.test(token)) return refused('token', 'invalid', 'A token is up to 1,024 letters, digits and symbols, without spaces.');
  try {
    return await env.STORE.write(async (tx): Promise<PutSiteTokenResult> => {
      const [known] = await tx.query(`SELECT 1 FROM noticeos.assets WHERE asset_id = $1 AND NOT is_os AND status <> 'retired'`, [asset]);
      if (!known) return refused('asset', 'unknown_asset', 'That product is not one of this workspace’s.');
      await saveTempoSaleToken(tx, env, asset, token);
      return { ok: true };
    });
  } catch (error) {
    if (error instanceof CredentialKeyError) return { ok: false, error: 'key_missing', message: error.message };
    throw error;
  }
}

/** A removed product's token goes too, so the product need not exist any more. */
export async function deleteTempoSaleToken(env: IngestEnv, input: DeleteSiteTokenInput): Promise<DeleteSiteTokenResult> {
  if (workspaceProfile(env) === 'standalone') return { ok: false, error: 'not_supported', provider: TEMPO_MPP_SOURCE };
  const asset = typeof input.asset === 'string' ? input.asset.trim() : '';
  if (asset === '') return refused('asset', 'required', 'The product is required.');
  const removed = await env.STORE.write(tx => saveTempoSaleToken(tx, env, asset, null)) > 0;
  return { ok: true, removed, disconnected: false };
}

/** The products among `approved` with a saved token, and the address each is
 * asked at. A token that cannot be decrypted fails the run, so it shows. */
export async function storedTempoSaleSites(
  tx: Transaction, env: IngestEnv, approved: readonly { asset: string; domain: string }[],
): Promise<ReadonlyMap<string, TempoSaleSite>> {
  const sites = new Map<string, TempoSaleSite>();
  for (const { asset, domain } of approved) {
    const token = await tempoSaleToken(tx, env, asset);
    if (token) sites.set(asset, { origin: `https://${domain}`, token });
  }
  return sites;
}
