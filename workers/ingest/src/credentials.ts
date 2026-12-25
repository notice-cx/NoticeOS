// The credential store: every provider secret, encrypted under one bootstrap
// key, and the resolver every provider client goes through.
//
// Credential plaintext exists inside this Worker, at call time: no RPC,
// route or log line returns a credential value. AES-GCM with a fresh IV on every
// write (a change re-seals the whole fields object; there is no patch path) and
// a `key_version` per row so a rotation can re-seal rows one at a time. Each
// secret is sealed for its workspace and provider and opens for no other, so a
// row copied or restored under another workspace is unreadable there.
// Store-first, env-fallback, all or nothing: a provider with a stored row is
// served entirely from the store, and the two sources are never mixed.
//
// Nothing provider-specific is imported here: the collectors import this
// module, so a provider client imported back would be an import cycle. The
// probes live in credential-probes.ts.
import { type Transaction, type WorkspaceStore, javascriptInstant } from '@noticeos/postgres';
import { timingSafeEqual } from 'node:crypto';
import {
  CREDENTIAL_BLOCKER_LEADS,
  CREDENTIALS_KEY_COMMAND,
  type CredentialBalance,
  type ExactUsd,
  type CredentialExpirySource,
  type ValidationIssue,
  type CredentialMetadata,
  type CredentialSource,
  type CredentialStoreState,
  type CredentialSummary,
  type DeleteCredentialResult,
  type IntegrationField,
  type IntegrationProvider,
  type IntegrationProviderId,
  type PutCredentialInput,
  type PutCredentialResult,
  type SetCredentialExpiryInput,
  type SetCredentialExpiryResult,
  type SetModelOutputTokensInput,
  type SetModelOutputTokensResult,
  INTEGRATION_PROVIDERS,
  credentialAuthState,
  exactUsd,
  integrationProvider,
  readEnvCredential,
} from '@noticeos/contract';
import { getConfigDocument } from './config-store.js';
import { approvedModelAddress, localModelBaseUrl } from './local-model.js';
import { connectionFailureLabel } from '@noticeos/contract/integrations';
import { LOCAL_MODEL_OUTPUT_TOKENS, MIN_LOCAL_MODEL_OUTPUT_TOKENS, MAX_LOCAL_MODEL_OUTPUT_TOKENS, parseLocalModelOutputTokens } from '@noticeos/contract/local-model-settings';
import { hostedNtasksAddress, NTASKS_APP_CLIENT_ID, NTASKS_URL, ntasksOrigin } from './ntasks.js';
import { credentialBinding, unsealCredential } from '../../../scripts/sealed-credential.mjs';
import { workspaceProfile } from '../../../scripts/product-env.mjs';
import { DEMO_CONNECTED_PROVIDERS, demoConnection, isDemoWorkspace } from './demo-connections.js';
import { CLOUDFLARE_D1_TARGETS, cloudflareAccountId, d1Selection, storedD1Selection, type D1Selection } from '@noticeos/contract/cloudflare-d1';
import { publicRouting, webhookRouting, webhookUrl } from '@noticeos/contract';

/** Only the server's standalone profile may resolve legacy provider bindings. */
export function usesLegacyCredentialBindings(env: IngestEnv): boolean {
  return workspaceProfile(env) === 'standalone';
}

/**
 * A hosted server's own Google client, which every workspace signs in through
 * and none holds: one client, set once in the server's environment, serves
 * Google sign-in and AdSense sign-in. Null on every other profile and until
 * both values are set. The one environment credential a hosted server reads.
 */
export function hostGoogleClient(env: IngestEnv): { clientId: string; clientSecret: string } | null {
  if (workspaceProfile(env) !== 'hosted') return null;
  const { GOOGLE_OAUTH_CLIENT_ID: clientId, GOOGLE_OAUTH_CLIENT_SECRET: clientSecret } = env as unknown as Record<string, unknown>;
  if (typeof clientId !== 'string' || clientId.trim() === '' || typeof clientSecret !== 'string' || clientSecret.trim() === '') return null;
  return { clientId, clientSecret };
}

/** The host's Google client as one sign-in app's fields, or null for every
 * other provider: no other credential has a host-level source. */
function hostGoogleAppFields(env: IngestEnv, provider: IntegrationProviderId): Record<string, string> | null {
  if (provider !== 'google-oauth-app' && provider !== 'adsense-oauth-app') return null;
  const client = hostGoogleClient(env);
  if (client === null) return null;
  return provider === 'adsense-oauth-app'
    ? { ADSENSE_OAUTH_CLIENT_ID: client.clientId, ADSENSE_OAUTH_CLIENT_SECRET: client.clientSecret }
    : { GOOGLE_OAUTH_CLIENT_ID: client.clientId, GOOGLE_OAUTH_CLIENT_SECRET: client.clientSecret };
}

/**
 * The field names a credential holds, for the completeness rule. An AdSense
 * grant issued under a hosted server's own client is stored with no client
 * field, and the server supplies the client when the grant is used. A grant
 * stored with either client field belongs to that client and needs both.
 */
function heldFieldNames(env: IngestEnv, provider: IntegrationProvider, stored: readonly string[]): readonly string[] {
  if (provider.id !== 'adsense' || hostGoogleClient(env) === null
    || stored.includes('ADSENSE_CLIENT_ID') || stored.includes('ADSENSE_CLIENT_SECRET')) return stored;
  return [...stored, 'ADSENSE_CLIENT_ID', 'ADSENSE_CLIENT_SECRET'];
}

/**
 * The generation a row is stamped with when nothing has ever been rotated. The
 * version is a fact about the table, not this deploy: `currentKeyVersion()`
 * reads the table's own high-water mark and falls back to this.
 */
export const CREDENTIAL_KEY_VERSION = 1;

/** The key rows were sealed with before a rotation, for the window in which
 * both have to be readable. */
export const PREVIOUS_KEY_BINDING = 'CREDENTIALS_KEY_PREVIOUS';

/** AES-GCM's specified nonce length; anything else costs a GHASH pass and buys nothing. */
const IV_BYTES = 12;

/** The raw key length AES-256 needs. */
const KEY_BYTES = 32;

/** A pasted service-account map is a few kilobytes; past this is a mistake, not a credential. */
const MAX_FIELD_BYTES = 64 * 1024;

/**
 * A key problem as one line: the state, the binding, what is wrong with it,
 * and the command that makes a new key. The banner draws the same state and
 * command from the blocker code, so both say one thing. `command: false` for a
 * key that is well-formed but does not open a stored row: a new key would not
 * open it either.
 */
export function credentialKeyLine(
  blocker: 'key-missing' | 'key-invalid',
  binding: string,
  detail: string | null = null,
  { command = true }: { command?: boolean } = {},
): string {
  return [CREDENTIAL_BLOCKER_LEADS[blocker], binding, detail, command ? CREDENTIALS_KEY_COMMAND : null]
    .filter((part): part is string => part !== null)
    .join(' · ');
}

const KEY_MISSING_MESSAGE = credentialKeyLine('key-missing', 'CREDENTIALS_KEY');

/** The bootstrap key is missing or malformed. Carries the operator's line,
 * never anything derived from the key itself. */
export class CredentialKeyError extends Error {
  constructor(readonly code: 'key_missing' | 'key_invalid', message: string) {
    super(message);
    this.name = 'CredentialKeyError';
  }
}

/**
 * One provider's stored credential. Everything but `ciphertext` is public on
 * purpose: `deleteCredential` and `listCredentialSummaries` answer without the
 * bootstrap key, so anything the card renders has to live outside the
 * ciphertext or it disappears exactly when a rotated key makes it most needed.
 */
interface CredentialRow {
  /** The workspace whose transaction read the row. */
  workspace_id: string;
  provider: string;
  scope: string;
  connection_id: string;
  /** Which secret of this connection this is; a new one replaces it whole. */
  secret_version: number;
  ciphertext: Uint8Array;
  iv: Uint8Array;
  key_version: number;
  /** The NAMES of the fields the ciphertext carries, never a value. */
  field_names: string[];
  /** For a `per-asset` provider: the site ids its key map holds a key for. Ids only. */
  asset_ids: string[];
  /** The non-secret facts about the connection; null when none were recorded. */
  metadata: CredentialMetadata | null;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
  last_ok_at: string | null;
  last_error: string | null;
}

// ---------------------------------------------------------------------------
// The key
// ---------------------------------------------------------------------------

function decodeKey(raw: string, binding: string): Uint8Array<ArrayBuffer> {
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    const binary = atob(raw.trim().replace(/\s+/g, ''));
    bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  } catch {
    throw new CredentialKeyError('key_invalid', credentialKeyLine('key-invalid', binding, 'not base64'));
  }
  if (bytes.length !== KEY_BYTES) {
    throw new CredentialKeyError(
      'key_invalid',
      credentialKeyLine('key-invalid', binding, `${bytes.length} bytes, not ${KEY_BYTES}`),
    );
  }
  return bytes;
}

function keyBytes(env: IngestEnv): Uint8Array<ArrayBuffer> {
  const raw = (env as { CREDENTIALS_KEY?: string }).CREDENTIALS_KEY;
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new CredentialKeyError('key_missing', KEY_MISSING_MESSAGE);
  }
  return decodeKey(raw, 'CREDENTIALS_KEY');
}

/**
 * The key the rows were sealed with before a rotation. Optional by
 * construction: an install that has never rotated has no such binding. A
 * second binding rather than a versioned map, because two keys readable at
 * once is the only state the sweep needs.
 */
function previousKeyBytes(env: IngestEnv): Uint8Array<ArrayBuffer> | null {
  const raw = (env as unknown as Record<string, unknown>)[PREVIOUS_KEY_BINDING];
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  return decodeKey(raw, PREVIOUS_KEY_BINDING);
}

/** Whether the key is usable, and — when it is not — the sentence to show
 * instead of a form. Never throws: this is what a page renders WITH. */
export function credentialKeyState(env: IngestEnv): {
  present: boolean;
  reason: string | null;
  /** The same answer as a code the Tower draws. */
  blocker: 'key-missing' | 'key-invalid' | null;
} {
  try {
    keyBytes(env);
    return { present: true, reason: null, blocker: null };
  } catch (error) {
    return {
      present: false,
      reason: error instanceof Error ? error.message : KEY_MISSING_MESSAGE,
      blocker: error instanceof CredentialKeyError && error.code === 'key_invalid' ? 'key-invalid' : 'key-missing',
    };
  }
}

async function importAesKey(bytes: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', bytes, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
}

async function importCredentialKey(env: IngestEnv): Promise<CryptoKey> {
  return importAesKey(keyBytes(env));
}

/** The connection a secret is sealed for. */
type SealedFor = Pick<CredentialRow, 'workspace_id' | 'provider'>;

async function seal(
  env: IngestEnv,
  owner: SealedFor,
  fields: Record<string, string>,
): Promise<{ iv: Uint8Array<ArrayBuffer>; ciphertext: Uint8Array<ArrayBuffer> }> {
  const key = await importCredentialKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: credentialBinding(owner.workspace_id, owner.provider) },
    key,
    new TextEncoder().encode(JSON.stringify(fields)),
  );
  return { iv, ciphertext: new Uint8Array(ciphertext) };
}

/** Which generation of the bootstrap secret opened a row. */
type OpeningKey = 'current' | 'previous';

/**
 * Open one row with the current key, then the previous one. `key_version` is
 * not consulted: a failed GCM decrypt is cheap, and trusting the column would
 * make a row whose version was written wrong a row nobody can open. The version
 * is what the rotation reads to know what is left to do. `bound` is false for
 * a secret sealed before secrets named their workspace and provider.
 */
async function openWith(
  env: IngestEnv,
  row: SealedFor & Pick<CredentialRow, 'ciphertext' | 'iv'>,
): Promise<{ fields: Record<string, string>; key: OpeningKey; bound: boolean }> {
  const binding = credentialBinding(row.workspace_id, row.provider);
  const attempts: { key: OpeningKey; bytes: Uint8Array<ArrayBuffer> }[] = [
    { key: 'current', bytes: keyBytes(env) },
  ];
  const previous = previousKeyBytes(env);
  if (previous !== null) attempts.push({ key: 'previous', bytes: previous });

  for (const attempt of attempts) {
    let opened: { plaintext: ArrayBuffer; bound: boolean };
    try {
      opened = await unsealCredential(attempt.bytes, toBytes(row.iv), toBytes(row.ciphertext), binding);
    } catch {
      continue;
    }
    const parsed: unknown = JSON.parse(new TextDecoder().decode(opened.plaintext));
    const fields: Record<string, string> = {};
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === 'string') fields[name] = value;
      }
    }
    return { fields, key: attempt.key, bound: opened.bound };
  }

  // Wrong key, tampered row, or a row sealed for another connection: the same
  // instruction to an operator, and none may leak which.
  throw new CredentialKeyError(
    'key_invalid',
    credentialKeyLine('key-invalid', 'CREDENTIALS_KEY', `does not open ${row.provider}`, { command: false }),
  );
}

async function open(env: IngestEnv, row: CredentialRow): Promise<Record<string, string>> {
  return (await openWith(env, row)).fields;
}

/** WebCrypto is given a copy over a buffer of its own, not the driver's. */
function toBytes(value: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(value.slice().buffer) as Uint8Array<ArrayBuffer>;
}

// ---------------------------------------------------------------------------
// The store: a connection and its current secret
// ---------------------------------------------------------------------------
//
// A read or write that cannot reach the store throws; nothing falls back to
// "nothing stored". One secret per connection at rest: a new secret is the
// next `secret_version`, written in the transaction that removes the one
// before, and a version is never rewritten, so "the version I read is still
// current" is how a write knows nothing replaced the secret meanwhile.

/** One connection with its newest secret version, as the store answers it. */
type StoredCredential = {
  provider: string;
  scope: string;
  connection_id: string;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
  last_ok_at: string | null;
  last_error: string | null;
  account: string | null;
  scopes: string;
  connected_at: string | null;
  expires_at: string | null;
  expiry_source: string | null;
  /** numeric(14,6) as the store prints it, its scale's padding zeros trimmed. */
  balance_usd: string | null;
  balance_seen_at: string | null;
  secret_version: number;
  ciphertext: Uint8Array;
  iv: Uint8Array;
  key_version: number;
  field_names: string;
  asset_ids: string;
};

/** A jsonb list of names, as the strings it holds. */
function jsonNames(json: string): string[] {
  const parsed: unknown = JSON.parse(json);
  return Array.isArray(parsed) ? parsed.filter((name): name is string => typeof name === 'string') : [];
}

function instantOrNull(value: string | null): string | null {
  return value === null ? null : javascriptInstant(value);
}

function credentialRow(workspaceId: string, stored: StoredCredential): CredentialRow {
  return {
    workspace_id: workspaceId,
    provider: stored.provider,
    scope: stored.scope,
    connection_id: stored.connection_id,
    secret_version: stored.secret_version,
    ciphertext: stored.ciphertext,
    iv: stored.iv,
    key_version: stored.key_version,
    field_names: jsonNames(stored.field_names),
    asset_ids: jsonNames(stored.asset_ids),
    metadata: readMetadata({
      account: stored.account,
      scopes: jsonNames(stored.scopes),
      connectedAt: instantOrNull(stored.connected_at),
      expiresAt: instantOrNull(stored.expires_at),
      expirySource: stored.expiry_source,
      balance:
        stored.balance_usd === null || stored.balance_seen_at === null
          ? null
          : { usd: stored.balance_usd, seenAt: javascriptInstant(stored.balance_seen_at) },
    }),
    created_at: javascriptInstant(stored.created_at),
    updated_at: javascriptInstant(stored.updated_at),
    last_used_at: instantOrNull(stored.last_used_at),
    last_ok_at: instantOrNull(stored.last_ok_at),
    last_error: stored.last_error,
  };
}

/** Every stored credential, or one provider's (`provider` null: all). */
async function selectCredentials(tx: Transaction, provider: string | null): Promise<CredentialRow[]> {
  const rows = await tx.query<StoredCredential>(
    `SELECT c.provider, c.scope, c.connection_id, c.created_at, c.updated_at,
            c.last_used_at, c.last_ok_at, c.last_error,
            c.account, c.scopes, c.connected_at, c.expires_at, c.expiry_source,
            trim_scale(c.balance_usd) AS balance_usd, c.balance_seen_at,
            s.secret_version, s.ciphertext, s.iv, s.key_version, s.field_names, s.asset_ids
       FROM noticeos.integration_connections c
       JOIN LATERAL (
              SELECT secret_version, ciphertext, iv, key_version, field_names, asset_ids
                FROM noticeos.connection_secrets
               WHERE workspace_id = c.workspace_id AND connection_id = c.connection_id
               ORDER BY secret_version DESC
               LIMIT 1
            ) s ON true
      WHERE $1::text IS NULL OR c.provider = $1`,
    [provider],
  );
  return rows.map((row) => credentialRow(tx.workspaceId, row));
}

// A hand-built test env with no store has no stored credential by definition.
// Every call into this Worker has one (src/call-store.ts).
async function readRows(store: WorkspaceStore | undefined): Promise<CredentialRow[]> {
  if (!store) return [];
  return store.read((tx) => selectCredentials(tx, null));
}

async function readRow(store: WorkspaceStore | undefined, provider: string): Promise<CredentialRow | null> {
  if (!store) return null;
  return (await store.read((tx) => selectCredentials(tx, provider)))[0] ?? null;
}

/** A connection with missing ciphertext must stop a backup that depends on it. */
export async function hasSavedCredentialConnection(env: IngestEnv, provider: IntegrationProviderId): Promise<boolean> {
  return await env.STORE?.read(async tx =>
    (await tx.query('SELECT 1 FROM noticeos.integration_connections WHERE provider = $1', [provider])).length > 0) ?? false;
}

const reportVerifierField = 'SITE_REPORT_VERIFIER';
const reportVerifierConnection = (asset: string) => `site-report/${asset}`;

/** Report credentials use the workspace vault without joining the integration catalog. */
export async function siteReportVerifier(tx: Transaction, env: IngestEnv, asset: string): Promise<string | null> {
  const [row] = await selectCredentials(tx, reportVerifierConnection(asset));
  if (!row || row.scope !== 'per-asset' || row.asset_ids.length !== 1 || row.asset_ids[0] !== asset) return null;
  const value = (await open(env, row))[reportVerifierField];
  return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value) ? value : null;
}

export async function hasSiteReportVerifier(tx: Transaction, asset: string): Promise<boolean> {
  const [row] = await tx.query(`SELECT 1 FROM noticeos.integration_connections
    JOIN noticeos.connection_secrets USING (workspace_id, connection_id)
    WHERE provider = $1 AND asset_ids = jsonb_build_array($2::text) LIMIT 1`, [reportVerifierConnection(asset), asset]);
  return row !== undefined;
}

export async function saveSiteReportVerifier(tx: Transaction, env: IngestEnv, asset: string, digest: string | null): Promise<void> {
  const provider = reportVerifierConnection(asset);
  if (digest === null) {
    await tx.execute('DELETE FROM noticeos.integration_connections WHERE provider = $1', [provider]);
    return;
  }
  const at = new Date().toISOString();
  const secret = await seal(env, { workspace_id: tx.workspaceId, provider }, { [reportVerifierField]: digest });
  const [row] = await tx.query<{ connection_id: string }>(`INSERT INTO noticeos.integration_connections
    (workspace_id, provider, scope, created_at, updated_at)
    VALUES ($1, $2, 'per-asset', $3::timestamptz, $3::timestamptz)
    ON CONFLICT (workspace_id, provider) DO UPDATE SET updated_at = EXCLUDED.updated_at
    RETURNING connection_id`, [tx.workspaceId, provider, at]);
  if (!row) throw new Error('Site report credential unavailable');
  await replaceSecret(tx, row.connection_id, null, { ...secret, keyVersion: await currentKeyVersion(tx),
    fieldNames: [reportVerifierField], assetIds: [asset] }, at);
}

/**
 * The generation a new write should be stamped with: the store's own high-water
 * mark. After a rotation has re-sealed every secret at 2, stamping the constant
 * 1 would put the store straight back into the split state. An empty store
 * answers the base version.
 */
async function currentKeyVersion(tx: Transaction): Promise<number> {
  const [row] = await tx.query<{ version: number | null }>(
    'SELECT max(key_version) AS version FROM noticeos.connection_secrets',
  );
  const version = row?.version;
  return typeof version === 'number' && version >= CREDENTIAL_KEY_VERSION
    ? version
    : CREDENTIAL_KEY_VERSION;
}

/**
 * Replace a connection's secret as the version after `replaces` (or after
 * whatever is newest when null), inside the caller's transaction. With
 * `replaces`, nothing is written unless that version is still current. The
 * connection row is locked first, as a Save's upsert locks it, so two writers
 * of one connection take turns.
 */
async function replaceSecret(
  tx: Transaction,
  connectionId: string,
  replaces: number | null,
  secret: {
    ciphertext: Uint8Array;
    iv: Uint8Array;
    keyVersion: number;
    fieldNames: string[];
    assetIds: string[];
  },
  at: string,
): Promise<boolean> {
  await tx.query(
    `SELECT 1 FROM noticeos.integration_connections
      WHERE workspace_id = $1 AND connection_id = $2
        FOR NO KEY UPDATE`,
    [tx.workspaceId, connectionId],
  );
  const [newest] = await tx.query<{ version: number | null }>(
    `SELECT max(secret_version) AS version FROM noticeos.connection_secrets
      WHERE workspace_id = $1 AND connection_id = $2`,
    [tx.workspaceId, connectionId],
  );
  const current = newest?.version ?? 0;
  if (replaces !== null && current !== replaces) return false;
  await tx.execute(
    `INSERT INTO noticeos.connection_secrets
       (workspace_id, connection_id, secret_version, ciphertext, iv, key_version,
        field_names, asset_ids, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::timestamptz)`,
    [
      tx.workspaceId,
      connectionId,
      current + 1,
      secret.ciphertext,
      secret.iv,
      secret.keyVersion,
      JSON.stringify(secret.fieldNames),
      JSON.stringify(secret.assetIds),
      at,
    ],
  );
  await tx.execute(
    `DELETE FROM noticeos.connection_secrets
      WHERE workspace_id = $1 AND connection_id = $2 AND secret_version <= $3`,
    [tx.workspaceId, connectionId, current],
  );
  return true;
}

// ---------------------------------------------------------------------------
// Summaries — names, metadata and safe generation settings, never credentials
// ---------------------------------------------------------------------------

/** The connection's metadata, or null when nothing was recorded. Read
 * defensively rather than cast, so a value of the wrong shape degrades to
 * "nothing recorded" instead of putting `undefined` on a card. */
function readMetadata(value: unknown): CredentialMetadata | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const account = typeof record.account === 'string' ? record.account : null;
  const scopes = Array.isArray(record.scopes)
    ? record.scopes.filter((scope): scope is string => typeof scope === 'string')
    : [];
  const connectedAt = typeof record.connectedAt === 'string' ? record.connectedAt : null;
  const expiresAt = typeof record.expiresAt === 'string' ? record.expiresAt : null;
  const expirySource =
    record.expirySource === 'flow' || record.expirySource === 'operator'
      ? record.expirySource
      : null;
  const balance = readBalance(record.balance);
  if (
    account === null &&
    scopes.length === 0 &&
    connectedAt === null &&
    expiresAt === null &&
    balance === null &&
    // `expirySource` alone is meaningful: `{ expiresAt: null, expirySource:
    // 'operator' }` is the operator saying this does not expire.
    expirySource === null
  ) {
    return null;
  }
  return {
    account,
    scopes,
    connectedAt,
    expiresAt,
    expirySource,
    // Absent rather than null on providers without a prepaid account.
    ...(balance === null ? {} : { balance }),
  };
}

/** A prepaid sighting, or nothing: both halves or neither, because an undated
 * balance would render as though it were current. */
function readBalance(value: unknown): CredentialBalance | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const usd = exactUsd(record.usd);
  const seenAt =
    typeof record.seenAt === 'string' && Number.isFinite(Date.parse(record.seenAt))
      ? record.seenAt
      : null;
  return usd === null || seenAt === null ? null : { usd, seenAt };
}

/** A connection's metadata as the columns it is stored in. */
function metadataColumns(metadata: CredentialMetadata | null): {
  account: string | null;
  scopes: string;
  connectedAt: string | null;
  expiresAt: string | null;
  expirySource: CredentialExpirySource | null;
  balanceUsd: ExactUsd | null;
  balanceSeenAt: string | null;
} {
  const facts = readMetadata(metadata);
  const balance = facts?.balance ?? null;
  return {
    account: facts?.account ?? null,
    scopes: JSON.stringify(facts?.scopes ?? []),
    connectedAt: facts?.connectedAt ?? null,
    expiresAt: facts?.expiresAt ?? null,
    expirySource: facts?.expirySource ?? null,
    balanceUsd: balance?.usd ?? null,
    balanceSeenAt: balance?.seenAt ?? null,
  };
}

/**
 * The asset ids a `per-asset` credential's map holds a key for; never a value.
 * Shared by the store write and the env-fallback summary. A map that does not
 * parse answers with nothing rather than throwing: a broken binding covers no
 * assets.
 */
export function credentialAssetKeys(value: string | undefined): string[] {
  if (typeof value !== 'string' || value.trim() === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  return Object.entries(parsed as Record<string, unknown>)
    .filter(([, token]) => typeof token === 'string' && token.trim() !== '')
    .map(([asset]) => asset)
    .sort();
}

/** The asset ids held by whichever of this provider's fields is the asset map;
 * empty for every `shared` provider. */
function assetsHeldBy(
  provider: IntegrationProvider,
  fields: Record<string, string>,
): string[] {
  if (provider.id === 'cloudflare') return [...new Set(storedD1Selection(fields)?.targets.map(target => target.asset) ?? [])].sort();
  if (provider.scope !== 'per-asset') return [];
  const map = provider.fields.find((field) => field.kind === 'asset-map');
  return map === undefined ? [] : credentialAssetKeys(fields[map.name]);
}

/**
 * What this provider can read out of the environment, and the slot each value
 * came from. On a standalone installation that is the legacy env bindings: one
 * read, in the contract, because a provider can hold a field under more than
 * one binding name (Clarity's asset map absorbs the older single-project token
 * as that asset's key). On a hosted server it is the host's Google client for
 * the two sign-in apps and nothing for every other provider.
 */
function envCredential(env: IngestEnv, provider: IntegrationProvider, register: unknown) {
  if (!usesLegacyCredentialBindings(env)) return { fields: hostGoogleAppFields(env, provider.id) ?? {}, legacySlots: {} };
  return readEnvCredential(provider, env as unknown as Record<string, unknown>, register);
}

/**
 * The data-source register the legacy-binding rule reads, store first, so which
 * asset an older single-asset binding serves is the installation's answer.
 * Read only when this environment holds such a binding.
 */
async function legacyRegister(env: IngestEnv): Promise<unknown> {
  if (!usesLegacyCredentialBindings(env)) return undefined;
  const bindings = env as unknown as Record<string, unknown>;
  const holds = INTEGRATION_PROVIDERS.some((provider) =>
    provider.fields.some((field) => {
      const legacy = field.legacyAssetBinding;
      if (legacy === undefined) return false;
      const raw = bindings[legacy.name];
      return typeof raw === 'string' && raw.trim() !== '';
    }),
  );
  if (!holds) return undefined;
  return (await getConfigDocument(env, 'config/integrations.json')).body;
}

/** A demo connection's summary: connected, with no field, key or login, and
 * no call ever made with it. */
function demoSummary(provider: IntegrationProvider): CredentialSummary {
  return {
    provider: provider.id, source: 'demo', fields: [], assetsHeld: [], missingFields: [], auth: null, metadata: null,
    keyVersion: null, createdAt: null, updatedAt: null, lastUsedAt: null, lastOkAt: null, lastError: null,
  };
}

function summarize(
  provider: IntegrationProvider,
  row: CredentialRow | null,
  env: IngestEnv,
  register: unknown,
): CredentialSummary {
  if (row === null) {
    const fromEnv = envCredential(env, provider, register);
    const state = credentialAuthState(provider, Object.keys(fromEnv.fields));
    return {
      provider: provider.id,
      // A partial env credential is `none`, not `env`: calling it configured
      // would put a green light on a lane that cannot run.
      source: state.complete ? 'env' : 'none',
      fields: [],
      // A per-asset credential still in its legacy binding covers the assets
      // its map names, and the card has to be able to say so.
      assetsHeld: assetsHeldBy(provider, fromEnv.fields),
      missingFields: state.missing,
      auth: state.auth,
      metadata: null,
      keyVersion: null,
      createdAt: null,
      updatedAt: null,
      lastUsedAt: null,
      lastOkAt: null,
      lastError: null,
    };
  }
  const state = credentialAuthState(provider, heldFieldNames(env, provider, row.field_names));
  return {
    provider: provider.id,
    source: 'store',
    fields: row.field_names,
    assetsHeld: row.asset_ids,
    missingFields: state.missing,
    auth: state.auth,
    metadata: row.metadata,
    keyVersion: row.key_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastUsedAt: row.last_used_at,
    lastOkAt: row.last_ok_at,
    lastError: row.last_error,
  };
}

async function publicSettingsSummary(env: IngestEnv, provider: IntegrationProvider, row: CredentialRow | null, summary: CredentialSummary, register: unknown): Promise<CredentialSummary> {
  if (provider.id === 'discord' && row) {
    try { return { ...summary, webhookRouting: publicRouting(await open(env, row)) }; }
    catch { return summary; }
  }
  if (provider.id !== 'local-model' || summary.source === 'none') return summary;
  try {
    const fields = row ? await open(env, row) : envCredential(env, provider, register).fields;
    const modelOutputTokens = parseLocalModelOutputTokens(fields[LOCAL_MODEL_OUTPUT_TOKENS]);
    return modelOutputTokens === null ? summary : { ...summary, modelOutputTokens };
  } catch { return summary; }
}

/**
 * Every provider's connection state, in catalog order. Always all of them: a
 * provider with nothing stored is a card that says "not connected". Never a
 * credential value: this is the function the Tower calls, so its return type is the
 * security boundary.
 */
export async function listCredentialSummaries(
  env: IngestEnv,
): Promise<CredentialStoreState> {
  const rows = await readRows(env.STORE);
  const byProvider = new Map(rows.map((row) => [row.provider, row]));
  const key = credentialKeyState(env);
  const register = await legacyRegister(env);
  // The demo workspace stores no credential, so a missing key blocks nothing.
  const demo = await isDemoWorkspace(env);
  return {
    keyPresent: key.present,
    keyReason: demo ? null : key.reason,
    blockers: key.blocker === null || demo ? [] : [key.blocker],
    summaries: await Promise.all(INTEGRATION_PROVIDERS.map((provider) => {
      const row = byProvider.get(provider.id) ?? null;
      const summary = demo && DEMO_CONNECTED_PROVIDERS.includes(provider.id) && !row ? demoSummary(provider) : summarize(provider, row, env, register);
      return publicSettingsSummary(env, provider, row, summary, register);
    })),
  };
}

/** One provider's summary; the same guarantee as `listCredentialSummaries()`. */
export async function credentialSummary(
  env: IngestEnv,
  providerId: IntegrationProviderId,
  policy: 'legacy-fallback' | 'store-only' = 'legacy-fallback',
): Promise<CredentialSummary | null> {
  const provider = integrationProvider(providerId);
  if (provider === null) return null;
  const row = await readRow(env.STORE, provider.id);
  if (row === null && await demoConnection(env, provider.id)) return demoSummary(provider);
  if (row === null && policy === 'store-only') return null;
  const register = policy === 'store-only' ? undefined : await legacyRegister(env);
  return publicSettingsSummary(env, provider, row, summarize(provider, row, env, register), register);
}

/**
 * An HMAC-SHA256 key for signing the OAuth state nonce. HKDF'd out of
 * `CREDENTIALS_KEY` with its own info string rather than reusing the
 * encryption key: one key doing two jobs is how a signing oracle becomes a
 * decryption oracle. A second signed thing gets its own info string. Throws
 * `CredentialKeyError` like the encryption path: an install with no key cannot
 * store what a sign-in would return.
 */
export async function credentialSigningKey(env: IngestEnv): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', keyBytes(env), 'HKDF', false, [
    'deriveBits',
  ]);
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(0),
      info: new TextEncoder().encode('noticeos/oauth-state/v1'),
    },
    base,
    256,
  );
  return crypto.subtle.importKey('raw', bits, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ]);
}

// ---------------------------------------------------------------------------
// Validation — the same rules whichever door a write arrived at
// ---------------------------------------------------------------------------

function issue(path: string, code: string, message: string): ValidationIssue {
  return { path, code, message };
}

/** Validate a submitted fields object against the provider's schema. Messages
 * name the field and never the value: this text reaches a browser. */
export function validateCredentialFields(
  provider: IntegrationProvider,
  fields: Record<string, unknown>,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (provider.id === 'cloudflare') {
    if (Object.hasOwn(fields, CLOUDFLARE_D1_TARGETS)) issues.push(issue(CLOUDFLARE_D1_TARGETS, 'invalid', 'Choose databases in the Cloudflare panel.'));
    if (!cloudflareAccountId(fields.CLOUDFLARE_ACCOUNT_ID)) issues.push(issue('CLOUDFLARE_ACCOUNT_ID', 'invalid', 'Account ID must contain 32 hexadecimal characters.'));
  }
  if (provider.id === 'local-model') {
    try { localModelBaseUrl(typeof fields.LOCAL_MODEL_BASE_URL === 'string' ? fields.LOCAL_MODEL_BASE_URL : ''); }
    catch { issues.push(issue('LOCAL_MODEL_BASE_URL', 'invalid_url', 'Enter an HTTPS API base URL, or a local HTTP address, without a password, query or fragment.')); }
  }
  if (provider.id === 'ntasks') {
    try { ntasksOrigin(typeof fields[NTASKS_URL] === 'string' ? fields[NTASKS_URL] : ''); }
    catch { issues.push(issue(NTASKS_URL, 'invalid_url', 'Enter the HTTPS address of the Ntasks Worker, or a local HTTP address, with no path, password, query or fragment.')); }
  }
  const known = new Map(provider.fields.map((field) => [field.name, field]));

  for (const name of Object.keys(fields)) {
    if (!known.has(name)) {
      issues.push(
        issue(
          name,
          'unknown_field',
          `${provider.label} has no field "${name}" — expected ${[...known.keys()].join(', ')}.`,
        ),
      );
    }
  }

  for (const field of provider.fields) {
    const value = fields[field.name];
    if (value === undefined || value === null || value === '') {
      if (field.required) {
        issues.push(issue(field.name, 'required', `${field.label} is required.`));
      }
      continue;
    }
    if (typeof value !== 'string') {
      issues.push(
        issue(field.name, 'not_a_string', `${field.label} must be sent as a string.`),
      );
      continue;
    }
    if (new TextEncoder().encode(value).byteLength > MAX_FIELD_BYTES) {
      issues.push(
        issue(
          field.name,
          'too_large',
          `${field.label} is larger than ${MAX_FIELD_BYTES / 1024} KB.`,
        ),
      );
      continue;
    }
    if (provider.id === 'discord' && field.kind === 'url') {
      if (webhookUrl(value) === null) issues.push(issue(field.name, 'invalid_url', 'Enter an HTTPS webhook URL.'));
    } else if (provider.id === 'local-model' && field.name === LOCAL_MODEL_OUTPUT_TOKENS) {
      if (parseLocalModelOutputTokens(value) === null) issues.push(issue(field.name, 'invalid', `Enter a whole number from ${MIN_LOCAL_MODEL_OUTPUT_TOKENS} to ${MAX_LOCAL_MODEL_OUTPUT_TOKENS}.`));
    } else issues.push(...validateFieldShape(field, value));
  }
  if (provider.id === 'discord' && !issues.length && !webhookRouting(fields as Record<string, string>)) {
    issues.push(issue('NOTIFICATION_WEBHOOKS', 'invalid', 'Choose valid destinations with unique names and HTTPS addresses.'));
  }
  return issues;
}

function validateFieldShape(field: IntegrationField, value: string): ValidationIssue[] {
  if (field.kind === 'text' || field.kind === 'password') {
    return value.trim() === ''
      ? [issue(field.name, 'blank', `${field.label} is blank.`)]
      : [];
  }

  // A URL credential is refused by field name and never echoed.
  if (field.kind === 'url') {
    const trimmed = value.trim();
    if (trimmed === '') return [issue(field.name, 'blank', `${field.label} is blank.`)];
    let scheme: string;
    try {
      scheme = new URL(trimmed).protocol;
    } catch {
      return [issue(field.name, 'invalid_url', `${field.label} is not a url.`)];
    }
    return scheme === 'https:' || scheme === 'http:'
      ? []
      : [issue(field.name, 'invalid_url', `${field.label} must be an http or https url.`)];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [issue(field.name, 'invalid_json', `${field.label} is not valid JSON.`)];
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return [issue(field.name, 'invalid_json', `${field.label} must be a JSON object.`)];
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length === 0) {
    return [issue(field.name, 'empty', `${field.label} is an empty object.`)];
  }
  if (field.kind === 'json') return [];

  // asset-map: `asset id -> that asset's own key`. A rejection names the asset,
  // never the token.
  if (field.kind === 'asset-map') {
    const issues: ValidationIssue[] = [];
    for (const [asset, token] of entries) {
      if (typeof token !== 'string' || token.trim() === '') {
        issues.push(
          issue(field.name, 'blank', `${field.label}: "${asset}" has no key.`),
        );
      }
    }
    return issues;
  }

  // url-list: `label -> url` or `label -> { url, … }`. The URL is the
  // credential, so a rejection names the label.
  const issues: ValidationIssue[] = [];
  for (const [label, entry] of entries) {
    const url = typeof entry === 'string' ? entry : credentialFeedUrl(entry);
    if (url === null) {
      issues.push(
        issue(field.name, 'missing_url', `${field.label}: "${label}" has no url.`),
      );
      continue;
    }
    let scheme: string;
    try {
      scheme = new URL(url).protocol;
    } catch {
      issues.push(
        issue(field.name, 'invalid_url', `${field.label}: "${label}" is not a url.`),
      );
      continue;
    }
    if (scheme !== 'https:' && scheme !== 'http:') {
      issues.push(
        issue(field.name, 'invalid_url', `${field.label}: "${label}" must be http or https.`),
      );
    }
  }
  return issues;
}

export function credentialFeedUrl(entry: unknown): string | null {
  if (typeof entry === 'string') return entry.trim() === '' ? null : entry;
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const url = (entry as Record<string, unknown>).url;
  return typeof url === 'string' && url.trim() !== '' ? url : null;
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/** Store one provider's credential, replacing whatever was there: the IV must
 * be fresh, so the whole fields object is re-sealed, and "reconnect" means
 * what was just typed is what is stored.
 *
 * One exception: a `managed` field (the Google refresh token) survives an input
 * that does not name it. No form can send one, so omitting it is not a
 * statement that it should go; dropping it would leave a token valid at Google
 * that this OS can no longer revoke. Disconnect removes a grant, revoking first.
 * A sign-in passes `wholeGrant` and carries nothing: it names every managed
 * field of the grant it was just issued, and a grant issued under another
 * client must not keep the previous client's ID and secret.
 */
export async function putCredential(
  env: IngestEnv,
  input: PutCredentialInput,
  options: { wholeGrant?: boolean; expectedWebhook?: { connectionId: string | null; version: number } } = {},
): Promise<PutCredentialResult> {
  const provider = integrationProvider(input.provider);
  if (provider === null) {
    return { ok: false, error: 'unknown_provider', provider: String(input.provider) };
  }
  if (provider.id === 'local-model' && !['standalone', 'hosted'].includes(workspaceProfile(env))) {
    return { ok: false, error: 'validation', issues: [issue('provider', 'unavailable', 'The demo has no model connections.')] };
  }
  if (provider.id === 'local-model' && workspaceProfile(env) === 'hosted' && input.fields !== null
    && typeof input.fields === 'object' && typeof (input.fields as Record<string, unknown>).LOCAL_MODEL_BASE_URL === 'string') {
    let base: string | null = null;
    try { base = localModelBaseUrl((input.fields as Record<string, string>).LOCAL_MODEL_BASE_URL!).href; } catch { /* the field check below names it */ }
    if (base !== null && base !== await approvedModelAddress(env)) {
      return { ok: false, error: 'validation', issues: [issue('LOCAL_MODEL_BASE_URL', 'not_approved',
        connectionFailureLabel({ kind: 'address-not-approved' }))] };
    }
  }
  const raw = input.fields;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      error: 'validation',
      issues: [issue('fields', 'invalid', 'fields must be an object of name → value.')],
    };
  }
  const issues = validateCredentialFields(provider, raw as Record<string, unknown>);
  if (issues.length > 0) return { ok: false, error: 'validation', issues };
  if (provider.id === 'ntasks' && workspaceProfile(env) !== 'standalone') {
    try {
      if (workspaceProfile(env) !== 'hosted') throw new Error('Ntasks connection unavailable.');
      hostedNtasksAddress(env, raw);
    } catch {
      return { ok: false, error: 'validation', issues: [issue('provider', 'invalid', 'Use the host’s Ntasks address, the Ntasks workspace ID and a project service credential.')] };
    }
  }

  if (provider.id === 'cloudflare' && !/^[a-f0-9]{32}$/u.test(String(raw.CLOUDFLARE_ACCOUNT_ID))) {
    return { ok: false, error: 'validation', issues: [issue('CLOUDFLARE_ACCOUNT_ID', 'invalid', 'Account ID must contain 32 hexadecimal characters.')] };
  }

  const previous = await readRow(env.STORE, provider.id);
  const expected = options.expectedWebhook;
  if (expected && ((previous?.connection_id ?? null) !== expected.connectionId || (previous?.secret_version ?? 0) !== expected.version)) {
    return { ok: false, error: 'validation', issues: [issue('NOTIFICATION_WEBHOOKS', 'stale', 'Reopen the connection to load the latest destinations.')] };
  }
  const fields: Record<string, string> = {};
  for (const field of provider.fields) {
    const value = raw[field.name];
    if (typeof value === 'string' && value !== '') fields[field.name] = value;
  }
  try { if (!options.wholeGrant) Object.assign(fields, await carriedManagedFields(env, provider, previous, fields)); }
  catch (error) {
    if (error instanceof CredentialKeyError) return { ok: false, error: 'key_missing', message: 'Reconnect after restoring the credential key.' };
    throw error;
  }

  // Whether the result works at all, judged on what will be stored: `required`
  // cannot express Google's "either a sign-in or a service account".
  const state = credentialAuthState(provider, heldFieldNames(env, provider, Object.keys(fields)));
  if (!state.complete) {
    const missing = state.missing
      .map((name) => provider.fields.find((field) => field.name === name)?.label ?? name)
      .join(' and ');
    return {
      ok: false,
      error: 'validation',
      issues: [
        issue(
          state.missing[0] ?? 'fields',
          'incomplete',
          `${provider.label} still needs ${missing || 'a credential'}.`,
        ),
      ],
    };
  }

  // The metadata the caller asserted, or whatever the row already recorded: a
  // form save must not erase whose account is connected by not mentioning it.
  // The balance is the exception: what was pasted may name a different prepaid
  // account, so the figure is dropped until the next answer carries one.
  const carried = previous === null ? null : previous.metadata;
  const metadata =
    input.metadata ?? (carried === null ? null : { ...carried, balance: null });

  let sealed: { iv: Uint8Array<ArrayBuffer>; ciphertext: Uint8Array<ArrayBuffer> };
  try {
    sealed = await seal(env, { workspace_id: await env.STORE.workspaceId(), provider: provider.id }, fields);
  } catch (error) {
    if (error instanceof CredentialKeyError) {
      return { ok: false, error: 'key_missing', message: error.message };
    }
    throw error;
  }

  const now = new Date().toISOString();
  const facts = metadataColumns(metadata);
  // One transaction: the connection, then its new secret in place of the old.
  await env.STORE.write(async (tx) => {
    const [connection] = await tx.query<{ connection_id: string }>(
      `INSERT INTO noticeos.integration_connections
         (workspace_id, provider, scope, created_at, updated_at,
          account, scopes, connected_at, expires_at, expiry_source, balance_usd, balance_seen_at)
       VALUES ($1, $2, $3, $4::timestamptz, $4::timestamptz,
               $5, $6::jsonb, $7::timestamptz, $8::timestamptz, $9, $10::numeric(14,6), $11::timestamptz)
       ON CONFLICT (workspace_id, provider) DO UPDATE SET
         scope = excluded.scope,
         updated_at = excluded.updated_at,
         -- A new secret clears the verdict: what a previous one proved says
         -- nothing about what was just pasted, and a stale green check beside
         -- a broken credential is worse than no check at all.
         last_used_at = NULL,
         last_ok_at = NULL,
         last_error = NULL,
         account = excluded.account,
         scopes = excluded.scopes,
         connected_at = excluded.connected_at,
         expires_at = excluded.expires_at,
         expiry_source = excluded.expiry_source,
         balance_usd = excluded.balance_usd,
         balance_seen_at = excluded.balance_seen_at
       RETURNING connection_id`,
      [
        tx.workspaceId,
        provider.id,
        provider.scope,
        now,
        facts.account,
        facts.scopes,
        facts.connectedAt,
        facts.expiresAt,
        facts.expirySource,
        facts.balanceUsd,
        facts.balanceSeenAt,
      ],
    );
    if ((provider.id === 'cloudflare' || expected) && previous && connection!.connection_id !== previous.connection_id) {
      throw new Error('Connection changed. Try again.');
    }
    const replaced = await replaceSecret(
      tx,
      connection!.connection_id,
      provider.id === 'cloudflare' || expected ? previous?.secret_version ?? 0 : null,
      {
        ciphertext: sealed.ciphertext,
        iv: sealed.iv,
        // The store's generation, not the build's.
        keyVersion: await currentKeyVersion(tx),
        fieldNames: Object.keys(fields),
        assetIds: assetsHeldBy(provider, fields),
      },
      now,
    );
    if (!replaced) throw new Error('Connection changed. Try again.');
  });

  const row = await readRow(env.STORE, provider.id);
  return { ok: true, summary: summarize(provider, row, env, await legacyRegister(env)) };
}

/**
 * The `managed` values the previous row held that this write did not name.
 * Read only when there is something to carry, since it costs a decrypt. A key
 * that cannot open the old row carries nothing rather than failing the save: an
 * operator who rotated the key is reconnecting precisely because the old row
 * is unreadable.
 */
async function carriedManagedFields(
  env: IngestEnv,
  provider: IntegrationProvider,
  previous: CredentialRow | null,
  named: Record<string, string>,
): Promise<Record<string, string>> {
  if (previous === null) return {};
  const wanted = provider.fields.filter(
    (field) => field.managed === true && named[field.name] === undefined,
  );
  if (wanted.length === 0) return {};
  if (!previous.field_names.some((name) => wanted.some((f) => f.name === name))) {
    return {};
  }
  let held: Record<string, string>;
  try {
    held = await open(env, previous);
  } catch (error) {
    if (error instanceof CredentialKeyError && provider.id !== 'cloudflare') return {};
    throw error;
  }
  const carried: Record<string, string> = {};
  for (const field of wanted) {
    const value = held[field.name];
    if (typeof value === 'string' && value !== '') carried[field.name] = value;
  }
  return carried;
}

/**
 * Record, or clear, when one provider's credential stops working. A
 * metadata-only write: it touches neither ciphertext nor IV, needs no bootstrap
 * key, and leaves `last_ok_at` alone, because a date is not a new secret.
 * `expiresAt: null` is an answer, not an erasure: it stamps `operator` so a
 * later sign-in cannot put the flow's assumption back (`carriedExpiry`).
 */
export async function setCredentialExpiry(
  env: IngestEnv,
  input: SetCredentialExpiryInput,
): Promise<SetCredentialExpiryResult> {
  const provider = integrationProvider(input.provider);
  if (provider === null) {
    return { ok: false, error: 'unknown_provider', provider: String(input.provider) };
  }
  if (provider.expiry.known === 'never') {
    return {
      ok: false,
      error: 'not_expirable',
      message: `${provider.label} has no expiry date to record.`,
    };
  }

  const expiresAt = input.expiresAt;
  if (expiresAt !== null) {
    if (typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt))) {
      return {
        ok: false,
        error: 'validation',
        issues: [
          issue('expiresAt', 'invalid_date', 'Enter a valid expiration date.'),
        ],
      };
    }
  }

  // The date and who gave it, and nothing else.
  const dated = await env.STORE.write((tx) =>
    tx.execute(
      `UPDATE noticeos.integration_connections
          SET expires_at = $1::timestamptz, expiry_source = 'operator'
        WHERE provider = $2`,
      [expiresAt === null ? null : new Date(expiresAt).toISOString(), provider.id],
    ),
  );
  if (dated === 0) {
    return {
      ok: false,
      error: 'not_stored',
      message: `${provider.label} has no stored credential, so there is nothing to date.`,
    };
  }
  return {
    ok: true,
    summary: summarize(provider, await readRow(env.STORE, provider.id), env, await legacyRegister(env)),
  };
}

/**
 * Stamp what a provider's prepaid account held, with the instant it said so.
 * The one writer for every caller that can see the figure. Metadata-only, like
 * `setCredentialExpiry`: a number the vendor volunteered is not a verdict.
 * Silent where there is nothing to stamp (no row, or no readable figure or
 * instant), because both callers are doing something else.
 */
export async function setCredentialBalance(
  env: IngestEnv,
  providerId: IntegrationProviderId,
  balance: CredentialBalance,
): Promise<void> {
  const usd = exactUsd(balance.usd);
  if (usd === null || !Number.isFinite(Date.parse(balance.seenAt))) return;
  // The digits cross as text and are cast in SQL: six decimals kept, a seventh
  // rounded half away from zero, $100,000,000 or more refused by the type.
  await env.STORE.write((tx) =>
    tx.execute(
      `UPDATE noticeos.integration_connections
          SET balance_usd = $1::numeric(14,6), balance_seen_at = $2::timestamptz
        WHERE provider = $3`,
      [usd, new Date(balance.seenAt).toISOString(), providerId],
    ),
  );
}

/**
 * The expiry a new connection should carry. The operator's answer wins: a flow
 * can only assume (Google publishes no API that says whether a consent screen
 * is still in Testing), and a correction that had to be re-made after every
 * reconnect is a warning people learn to dismiss.
 */
export function carriedExpiry(
  previous: CredentialMetadata | null,
  proposed: { expiresAt: string | null; expirySource: CredentialExpirySource },
): Pick<CredentialMetadata, 'expiresAt' | 'expirySource'> {
  if (previous?.expirySource === 'operator') {
    return { expiresAt: previous.expiresAt, expirySource: 'operator' };
  }
  return proposed;
}

/**
 * Forget one provider's credential. Works without `CREDENTIALS_KEY`: removing a
 * secret you can no longer read is exactly what a lost key calls for.
 */
export async function deleteCredential(
  env: IngestEnv,
  providerId: string,
  expected?: ResolvedCredential,
): Promise<DeleteCredentialResult> {
  const provider = integrationProvider(providerId);
  if (provider === null) {
    return { ok: false, error: 'unknown_provider', provider: String(providerId) };
  }
  if (expected) await assertCredentialOwner(env, expected, provider.id);
  await env.STORE.write(async (tx) => {
    if (expected) {
      // Replacement takes this same row lock before advancing the secret version.
      const [connection] = await tx.query<{ connection_id: string }>(
        'SELECT connection_id FROM noticeos.integration_connections WHERE provider = $1 FOR UPDATE', [provider.id]);
      if (!connection) return;
      if (connection.connection_id !== expected.connectionId) {
        throw new Error('The connection changed during disconnect. Try again.');
      }
      const [secret] = await tx.query<{ version: number }>(
        'SELECT max(secret_version) AS version FROM noticeos.connection_secrets WHERE connection_id = $1', [connection.connection_id]);
      if (secret?.version !== expected.secretVersion) {
        throw new Error('The connection changed during disconnect. Try again.');
      }
    }
    await tx.execute('DELETE FROM noticeos.integration_connections WHERE provider = $1', [provider.id]);
  });
  return { ok: true, summary: summarize(provider, null, env, await legacyRegister(env)) };
}

// ---------------------------------------------------------------------------
// Rotating the bootstrap key
// ---------------------------------------------------------------------------

/** What one rotation pass did: counts and provider ids only. */
export interface CredentialRotationResult {
  ok: boolean;
  /** Why the pass did not run: `previous-key-missing` is the rotation's own
   * precondition; the other two are the key blockers. Null when it ran. */
  refusal: 'previous-key-missing' | 'key-missing' | 'key-invalid' | null;
  /** The same refusal as one short line. Null when it ran. */
  reason: string | null;
  /** The generation every readable row is now sealed at. Null on an empty or
   * absent table. */
  keyVersion: number | null;
  rows: number;
  /** Re-sealed under the current key by THIS pass. */
  rotated: number;
  /** Re-sealed by THIS pass under the key they already had, only to tie them to
   * their workspace and provider. Never counted in `rotated`. */
  bound: number;
  /** Already sealed under the current key at the target version. */
  alreadyCurrent: number;
  /** Provider ids neither key could open. Named, never dropped: the row is left
   * as it was and the operator reconnects that provider. */
  unreadable: string[];
  /** Provider ids whose row was written by something else mid-pass. Left alone;
   * running the command again picks them up. */
  contended: string[];
}

/** The refusal without the previous key. `pnpm creds:rotate-key` prints the
 * runbook for this code. */
export const ROTATE_NEEDS_PREVIOUS_KEY = `Nothing to rotate from · ${PREVIOUS_KEY_BINDING} not set`;

/**
 * Re-seal every stored credential under the current `CREDENTIALS_KEY`.
 *
 * The plaintext never leaves this Worker, which is why rotation is an RPC and a
 * loopback route rather than a Node script: one row's plaintext is held at a
 * time, between a decrypt and the `seal()` on the next line. Atomic per row and
 * resumable: each row is one transaction guarded on its secret version, a Save
 * mid-sweep is named in `contended`, and a split table finishes at the version
 * already reached rather than bumping again. A row neither key opens is named,
 * never dropped.
 *
 * A secret sealed before secrets named their workspace and provider is sealed
 * again in the bound form. That needs no previous key and moves no version, as
 * the key does not change. Without a previous key and with every secret bound,
 * the pass refuses: re-sealing everything under the key it was already using
 * would report work it did not do.
 */
export async function rotateCredentialKeys(
  env: IngestEnv,
): Promise<CredentialRotationResult> {
  const empty = {
    keyVersion: null,
    rows: 0,
    rotated: 0,
    bound: 0,
    alreadyCurrent: 0,
    unreadable: [],
    contended: [],
  };

  let previous: Uint8Array<ArrayBuffer> | null;
  try {
    keyBytes(env);
    previous = previousKeyBytes(env);
  } catch (error) {
    if (error instanceof CredentialKeyError) {
      return {
        ok: false,
        refusal: error.code === 'key_invalid' ? 'key-invalid' : 'key-missing',
        reason: error.message,
        ...empty,
      };
    }
    throw error;
  }

  const rows = await readRows(env.STORE);

  // Pass one: what opens each row. Decrypts and discards; holding every
  // plaintext at once would put the whole store in one variable.
  const opened = new Map<string, { key: OpeningKey; bound: boolean } | null>();
  for (const row of rows) {
    try {
      const { key, bound } = await openWith(env, row);
      opened.set(row.provider, { key, bound });
    } catch (error) {
      if (!(error instanceof CredentialKeyError)) throw error;
      opened.set(row.provider, null);
    }
  }
  const unbound = [...opened.values()].some((state) => state?.bound === false);
  if (previous === null && !unbound) {
    return { ok: false, refusal: 'previous-key-missing', reason: ROTATE_NEEDS_PREVIOUS_KEY, ...empty };
  }
  if (rows.length === 0) {
    return { ok: true, refusal: null, reason: null, ...empty };
  }

  const versions = rows.map((row) => row.key_version);
  const max = Math.max(...versions);
  const uniform = versions.every((version) => version === max);
  // Nothing sealed under the old key is nothing to rotate: a second run inside
  // the window bumps no version.
  const rotating = previous !== null && rows.some((row) => opened.get(row.provider)?.key !== 'current');
  // A uniform table is a rotation starting; a split one is a rotation being
  // finished, so it lands on the version the earlier pass already reached.
  const target = rotating && uniform ? max + 1 : max;

  const unreadable: string[] = [];
  const contended: string[] = [];
  let rotated = 0;
  let bound = 0;
  let alreadyCurrent = 0;

  for (const row of rows) {
    const state = opened.get(row.provider);
    if (!state) {
      unreadable.push(row.provider);
      continue;
    }
    // Opened by the current key but stamped at another version: a row a Save
    // wrote while the pass was running. Re-sealed like any other.
    const moves = rotating && !(state.key === 'current' && row.key_version === target);
    if (!moves && state.bound) {
      alreadyCurrent += 1;
      continue;
    }

    let fields: Record<string, string>;
    try {
      fields = (await openWith(env, row)).fields;
    } catch (error) {
      if (!(error instanceof CredentialKeyError)) throw error;
      // It opened a moment ago and does not now: rewritten under a key we do
      // not hold. Name it rather than guessing.
      unreadable.push(row.provider);
      continue;
    }
    const sealed = await seal(env, row, fields);
    // The connection is not written: `updated_at` does not move, because a
    // rotation is not something the operator did to this credential, and the
    // verdict columns stay, because only the lock on the box changed.
    const replaced = await env.STORE.write((tx) =>
      replaceSecret(
        tx,
        row.connection_id,
        row.secret_version,
        {
          ciphertext: sealed.ciphertext,
          iv: sealed.iv,
          keyVersion: moves ? target : row.key_version,
          fieldNames: row.field_names,
          assetIds: row.asset_ids,
        },
        new Date().toISOString(),
      ),
    );
    if (!replaced) {
      contended.push(row.provider);
      continue;
    }
    if (moves) rotated += 1;
    else bound += 1;
  }

  return {
    ok: true,
    refusal: null,
    reason: null,
    keyVersion: target,
    rows: rows.length,
    rotated,
    bound,
    alreadyCurrent,
    unreadable,
    contended,
  };
}


// ---------------------------------------------------------------------------
// The resolver every provider client goes through
// ---------------------------------------------------------------------------

export interface ResolvedCredential {
  /** Private ownership facts from the selected store, never provider input.
   * Null workspace is possible only for standalone, store-free legacy readers. */
  readonly workspaceId: string | null;
  readonly connectionId: string | null;
  readonly secretVersion?: number;
  /** Monitoring metadata captured from the same row as the decrypted fields. */
  revision?: { createdAt: string; updatedAt: string };
  /** When the stored connection's last recorded use failed; absent otherwise. */
  failedAt?: string;
  provider: string;
  source: CredentialSource;
  fields: Record<string, string>;
  /**
   * Asset id → the env binding name that supplied that asset's key, where a
   * legacy single-asset binding answered for it. Always empty for a store-held
   * credential. Exists so a run records the slot that actually answered.
   */
  legacySlots: Record<string, string>;
}

/** A provider call's captured connection must still be current before publishing
 * its selection or artifact. Fingerprints are private and timing-safe. */
async function sameCredentialFields(a: Record<string, string>, b: Record<string, string>): Promise<boolean> {
  const digest = (fields: Record<string, string>) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(Object.entries(fields).sort(([x], [y]) => x.localeCompare(y)))));
  const [left, right] = await Promise.all([digest(a), digest(b)]);
  return timingSafeEqual(new Uint8Array(left), new Uint8Array(right));
}
/** Hold the current connection and export lease while publishing the SQL
 * receipt. Selection, disconnect, resealing and token replacement lock
 * this same connection row; no generation can change between check and publish. */
export async function publishCurrentIntegration(env: IngestEnv, provider: IntegrationProviderId, captured: ResolvedCredential, lease: string, owner: string, publish: (tx: Transaction) => Promise<void>): Promise<boolean> {
  await assertCredentialOwner(env, captured, provider);
  const row = await readRow(env.STORE, provider);
  if (!row || row.connection_id !== captured.connectionId || captured.source !== 'store'
    || !await sameCredentialFields(await open(env, row), captured.fields)) return false;
  return env.STORE.write(async tx => {
    const [connection] = await tx.query<{ connection_id: string }>('SELECT connection_id FROM noticeos.integration_connections WHERE provider = $1 FOR UPDATE', [provider]);
    if (connection?.connection_id !== row.connection_id) return false;
    const [secret] = await tx.query<{ version: number }>('SELECT max(secret_version) AS version FROM noticeos.connection_secrets WHERE connection_id = $1', [row.connection_id]);
    if (secret?.version !== row.secret_version) return false;
    const [owned] = await tx.query<{ owner: string }>('SELECT owner FROM noticeos.integration_leases WHERE lease_key = $1 AND owner = $2 AND expires_at > $3::timestamptz FOR UPDATE', [lease, owner, new Date()]);
    if (!owned) return false;
    await publish(tx);
    return true;
  });
}
export async function saveCloudflareSelection(env: IngestEnv, captured: ResolvedCredential, selection: D1Selection): Promise<boolean> {
  await assertCredentialOwner(env, captured, 'cloudflare');
  if (!d1Selection(selection) || selection.accountId !== captured.fields.CLOUDFLARE_ACCOUNT_ID) return false;
  const row = await readRow(env.STORE, 'cloudflare');
  if (!row || row.connection_id !== captured.connectionId || captured.source !== 'store') return false;
  const current = await open(env, row);
  if (!await sameCredentialFields(current, captured.fields)) return false;
  const fields = { ...current, [CLOUDFLARE_D1_TARGETS]: JSON.stringify(selection) };
  const sealed = await seal(env, row, fields); const at = new Date().toISOString();
  return env.STORE.write(async tx => {
    const saved = await replaceSecret(tx, row.connection_id, row.secret_version, {
      ciphertext: sealed.ciphertext, iv: sealed.iv, keyVersion: await currentKeyVersion(tx),
      fieldNames: Object.keys(fields), assetIds: [...new Set(selection.targets.map(target => target.asset))].sort(),
    }, at);
    if (saved) await tx.execute('UPDATE noticeos.integration_connections SET updated_at = $1::timestamptz WHERE connection_id = $2', [at, row.connection_id]);
    return saved;
  });
}

/** A generation setting changes no endpoint, credential, connection identity or health verdict. */
export async function setModelOutputTokens(env: IngestEnv, input: SetModelOutputTokensInput): Promise<SetModelOutputTokensResult> {
  if (!['standalone', 'hosted'].includes(workspaceProfile(env))) return { ok: false, error: 'not_supported' };
  if (!input || typeof input !== 'object' || Object.keys(input).join(',') !== 'modelOutputTokens' ||
    typeof input.modelOutputTokens !== 'number' || !Number.isInteger(input.modelOutputTokens) ||
    input.modelOutputTokens < MIN_LOCAL_MODEL_OUTPUT_TOKENS || input.modelOutputTokens > MAX_LOCAL_MODEL_OUTPUT_TOKENS) return { ok: false, error: 'validation' };
  const row = await readRow(env.STORE, 'local-model');
  if (!row) {
    const existing = await credentialSummary(env, 'local-model');
    return { ok: false, error: existing?.source === 'env' ? 'store_required' : 'not_connected' };
  }
  try {
    const fields = { ...await open(env, row), [LOCAL_MODEL_OUTPUT_TOKENS]: String(input.modelOutputTokens) };
    const sealed = await seal(env, row, fields);
    const saved = await env.STORE.write(async tx => replaceSecret(tx, row.connection_id, row.secret_version, {
      ciphertext: sealed.ciphertext, iv: sealed.iv, keyVersion: await currentKeyVersion(tx), fieldNames: Object.keys(fields), assetIds: row.asset_ids,
    }, new Date().toISOString()));
    return saved ? { ok: true } : { ok: false, error: 'conflict' };
  } catch (error) {
    if (error instanceof CredentialKeyError) return { ok: false, error: 'key_missing' };
    throw error;
  }
}

/** Saves the Tower's connected-app client id beside the Ntasks connection it
 * was registered with. Guarded on the fields it read, so a connection
 * replaced or removed meanwhile is never given another's client id: false then. */
export async function saveNtasksAppClientId(env: IngestEnv, captured: ResolvedCredential, clientId: string): Promise<boolean> {
  await assertCredentialOwner(env, captured, 'ntasks');
  const row = await readRow(env.STORE, 'ntasks');
  if (!row || row.connection_id !== captured.connectionId || captured.source !== 'store') return false;
  const current = await open(env, row);
  if (!await sameCredentialFields(current, captured.fields)) return false;
  const fields = { ...current, [NTASKS_APP_CLIENT_ID]: clientId };
  const sealed = await seal(env, row, fields);
  return env.STORE.write(async tx => replaceSecret(tx, row.connection_id, row.secret_version, {
    ciphertext: sealed.ciphertext, iv: sealed.iv, keyVersion: await currentKeyVersion(tx), fieldNames: Object.keys(fields), assetIds: row.asset_ids,
  }, new Date().toISOString()));
}

/** Internal session persistence. Guarded on the secret version it read, so a
 * disconnected or replaced login is never revived. The field names stay the
 * connection's: the session is the store's own, never a field of the form. */
export async function saveMediavineSession(env: IngestEnv, session: string | null): Promise<void> {
  const row = await readRow(env.STORE, 'mediavine');
  if (!row) throw new Error('Mediavine is disconnected.');
  const fields = await open(env, row);
  if (session === null) delete fields.MEDIAVINE_SESSION;
  else fields.MEDIAVINE_SESSION = session;
  const sealed = await seal(env, row, fields);
  const saved = await env.STORE.write(async (tx) =>
    replaceSecret(
      tx,
      row.connection_id,
      row.secret_version,
      {
        ciphertext: sealed.ciphertext,
        iv: sealed.iv,
        keyVersion: await currentKeyVersion(tx),
        fieldNames: row.field_names,
        assetIds: row.asset_ids,
      },
      new Date().toISOString(),
    ),
  );
  if (!saved) throw new Error('Mediavine connection changed. Try again.');
}

/**
 * The credential one provider client should use, and where it came from.
 * Store-first, env-fallback, all or nothing. Never throws for a missing key: an
 * install without one keeps running on env. A hosted server's only environment
 * credential is its own Google client, and it answers only for a workspace
 * that stores no sign-in app of its own.
 */
export async function resolveCredential(
  env: IngestEnv,
  providerId: IntegrationProviderId,
  policy: 'legacy-fallback' | 'store-only' = 'legacy-fallback',
): Promise<ResolvedCredential> {
  const legacy = usesLegacyCredentialBindings(env);
  const workspaceId = env.STORE ? await env.STORE.workspaceId() : null;
  if (!legacy && workspaceId === null) throw new Error('Credential workspace is unavailable');
  const provider = integrationProvider(providerId);
  if (provider === null) {
    return { workspaceId, connectionId: null, provider: providerId, source: 'none', fields: {}, legacySlots: {} };
  }
  const row = await readRow(env.STORE, provider.id);
  // A stored credential is always the answer; a demo connection only stands
  // in where the demo workspace stores none.
  if (row === null && await demoConnection(env, provider.id)) {
    return { workspaceId, connectionId: null, provider: provider.id, source: 'demo', fields: {}, legacySlots: {} };
  }
  if (row !== null) {
    try {
      return {
        workspaceId, connectionId: row.connection_id, secretVersion: row.secret_version,
        provider: provider.id,
        source: 'store',
        revision: { createdAt: row.created_at, updatedAt: row.updated_at },
        ...(row.last_error !== null && row.last_used_at !== null ? { failedAt: row.last_used_at } : {}),
        fields: await open(env, row),
        legacySlots: {},
      };
    } catch (error) {
      if (!(error instanceof CredentialKeyError)) throw error;
      // An unreadable stored credential must not take the lane down while a
      // working env binding sits beside it: loud once, then the fallback runs.
      console.warn(
        JSON.stringify({
          event: 'credential_unreadable',
          provider: provider.id,
          code: error.code,
        }),
      );
    }
  }

  // A workspace's own sign-in app is never replaced by the host's, readable or not.
  const fromEnvironment = legacy || (row === null && hostGoogleAppFields(env, provider.id) !== null);
  if (policy === 'store-only' || !fromEnvironment) {
    return { workspaceId, connectionId: row?.connection_id ?? null, secretVersion: row?.secret_version, provider: provider.id, source: 'none', fields: {}, legacySlots: {} };
  }
  const { fields, legacySlots } = envCredential(env, provider, await legacyRegister(env));
  return {
    workspaceId, connectionId: row?.connection_id ?? null, secretVersion: row?.secret_version,
    provider: provider.id,
    source: credentialAuthState(provider, Object.keys(fields)).complete ? 'env' : 'none',
    fields,
    legacySlots,
  };
}

/**
 * Is this provider connected at all: false exactly when Integrations draws it
 * as not connected (no stored row, readable or not, and no complete env
 * binding). A row this Worker cannot open is still a connection, one that
 * broke. A scheduled lane whose provider is not connected has no work.
 */
export async function credentialConnected(
  env: IngestEnv,
  providerId: IntegrationProviderId,
  resolved: ResolvedCredential,
): Promise<boolean> {
  await assertCredentialOwner(env, resolved, providerId);
  if (resolved.source !== 'none') return true;
  return (await credentialSummary(env, providerId))?.source !== 'none';
}

/** A captured credential cannot be reused with another call's store/provider.
 * Outside standalone, the one environment credential is the host's Google client. */
export async function assertCredentialOwner(env: IngestEnv, credential: ResolvedCredential, provider: IntegrationProviderId): Promise<void> {
  const workspaceId = env.STORE ? await env.STORE.workspaceId() : null;
  if (credential.provider !== provider || credential.workspaceId !== workspaceId
    || (!usesLegacyCredentialBindings(env) && (workspaceId === null
      || (credential.source === 'env' && hostGoogleAppFields(env, provider) === null))))
    throw new Error('Credential ownership does not match this call');
}

/** One field of one provider's credential, plus where the credential came from. */
export async function resolveCredentialField(
  env: IngestEnv,
  providerId: IntegrationProviderId,
  field: string,
): Promise<{ value: string | undefined; source: CredentialSource }> {
  const resolved = await resolveCredential(env, providerId);
  return { value: resolved.fields[field], source: resolved.source };
}

/**
 * What `signal_runs.credential_ref` records. A store-held credential is
 * prefixed rather than renamed, so existing refs keep their meaning and the
 * prefix adds the one missing fact: the value came from the product.
 */
export function sourcedCredentialRef(ref: string, source: CredentialSource): string {
  return source === 'store' ? `store:${ref}` : ref;
}

/**
 * Stamp the outcome of a real call onto a stored credential. Only from the
 * scheduled collectors and the connection test: the polled display reads do
 * not call this, since a status column is not worth two writes a minute. One
 * that finds a failing connection working calls `recordCredentialRecovery`.
 * Never throws: a collection must not fail over its own bookkeeping.
 */
export async function recordCredentialOutcome(
  env: IngestEnv,
  providerId: IntegrationProviderId,
  outcome: { ok: boolean; error?: string | null; at?: string; connection?: { id: string; updatedAt: string } },
): Promise<void> {
  const at = outcome.at ?? new Date().toISOString();
  try {
    await env.STORE.write((tx) =>
      tx.execute(
        `UPDATE noticeos.integration_connections
            SET last_used_at = $1::timestamptz,
                last_ok_at = CASE WHEN $3::boolean THEN $1::timestamptz ELSE last_ok_at END,
                last_error = CASE WHEN $3::boolean THEN NULL ELSE $4::text END
          WHERE provider = $2
            AND ($5::uuid IS NULL OR (connection_id = $5::uuid AND updated_at = $6::timestamptz))`,
        [at, providerId, outcome.ok, (outcome.error ?? null)?.slice(0, 500) ?? null,
          outcome.connection?.id ?? null, outcome.connection?.updatedAt ?? null],
      ),
    );
  } catch {
    // A store that cannot answer, or a provider with no stored connection, both
    // mean "nothing to stamp".
  }
}

/**
 * Stamp one success on a stored connection whose last recorded use failed
 * before `at`. A failure recorded since, or a changed connection, is left as it
 * is. Never throws, as `recordCredentialOutcome`.
 */
export async function recordCredentialRecovery(env: IngestEnv, credential: ResolvedCredential, at: string): Promise<void> {
  if (credential.source !== 'store' || !credential.revision) return;
  const { connectionId, revision } = credential;
  try {
    await env.STORE.write((tx) => tx.execute(
      `UPDATE noticeos.integration_connections
          SET last_used_at = $1::timestamptz, last_ok_at = $1::timestamptz, last_error = NULL
        WHERE connection_id = $2::uuid AND updated_at = $3::timestamptz
          AND last_error IS NOT NULL AND last_used_at < $1::timestamptz`,
      [at, connectionId, revision.updatedAt]));
  } catch {
    // The next successful round tries again.
  }
}
