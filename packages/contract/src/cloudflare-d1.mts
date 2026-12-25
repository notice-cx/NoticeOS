/** Public identities and receipts. Credentials and provider download URLs stay private. */
export const CLOUDFLARE_D1_PATH = '/api/integrations/cloudflare/d1';
export const CLOUDFLARE_D1_BACKUP_PATH = '/api/backup/cloudflare-d1';
export const CLOUDFLARE_D1_TARGETS = 'CLOUDFLARE_D1_TARGETS';
export const D1_MAX_TARGETS = 100;
export const D1_MAX_BYTES = 4 * 1024 ** 3;
export const cloudflareAccountId = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{32}$/u.test(value);
export const d1DatabaseId = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value);
export const d1Record = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
export interface D1Database { id: string; name: string }
/** A database's name at Cloudflare. It names the backup's file; nothing selects a database by it. */
export const d1DatabaseName = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''
  && value.length <= 160 && !/[\u0000-\u001f\u007f]/u.test(value);
export interface D1Target { databaseId: string; asset: string }
export interface D1Selection { version: 1; accountId: string; targets: D1Target[] }
export function d1Selection(value: unknown): D1Selection | null {
  const row = d1Record(value);
  if (!row || Object.keys(row).some(key => !['version', 'accountId', 'targets'].includes(key))
    || row.version !== 1 || !cloudflareAccountId(row.accountId) || !Array.isArray(row.targets) || row.targets.length > D1_MAX_TARGETS) return null;
  const targets: D1Target[] = []; const seen = new Set<string>();
  for (const item of row.targets) {
    const target = d1Record(item);
    if (!target || Object.keys(target).some(key => !['databaseId', 'asset'].includes(key)) || !d1DatabaseId(target.databaseId)
      || seen.has(target.databaseId) || typeof target.asset !== 'string' || !target.asset || target.asset.length > 255
      || /[\u0000-\u0020\u007f]/u.test(target.asset)) return null;
    seen.add(target.databaseId); targets.push({ databaseId: target.databaseId, asset: target.asset });
  }
  return { version: 1, accountId: row.accountId, targets };
}
export function storedD1Selection(fields: Record<string, string>): D1Selection | null {
  if (!fields[CLOUDFLARE_D1_TARGETS]) return null;
  try { return d1Selection(JSON.parse(fields[CLOUDFLARE_D1_TARGETS])); } catch { return null; }
}
export type D1Failure = 'not_connected' | 'unreadable_connection' | 'account_mismatch' | 'invalid_selection'
  | 'connection_changed' | 'already_running' | 'access_denied' | 'rate_limited' | 'provider_unavailable'
  | 'invalid_response' | 'timeout' | 'too_large' | 'unsafe_download' | 'artifact_unavailable';
export const D1_FAILURE_LABELS: Record<D1Failure, string> = {
  not_connected: 'Connect Cloudflare', unreadable_connection: 'Restore the credential key', account_mismatch: 'Choose databases for this account',
  invalid_selection: 'Review the database and product selection', connection_changed: 'Connection changed · try again', already_running: 'Backup already running',
  access_denied: 'Review D1 export permission', rate_limited: 'Cloudflare rate limit · try later', provider_unavailable: 'Cloudflare unavailable · try again',
  invalid_response: 'Export incomplete · try again', timeout: 'Export timed out · try again', too_large: 'Export exceeds the backup limit',
  unsafe_download: 'Review the export download host', artifact_unavailable: 'Backup storage unavailable · try again',
};
/** The HTTP status and numeric error code Cloudflare answered a failed export
 * with. Numbers only: provider error text can echo a credential. They travel
 * beside the receipt, whose own keys older readers check exactly. */
export interface D1ProviderFailure { status?: number; code?: number }
export const D1_PROVIDER_STATUS_HEADER = 'x-noticeos-d1-provider-status';
export const D1_PROVIDER_CODE_HEADER = 'x-noticeos-d1-provider-code';
const boundedInteger = (value: unknown, min: number, max: number): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max ? value : undefined;
export function d1ProviderFailure(value: unknown): D1ProviderFailure | null {
  const row = d1Record(value);
  const status = boundedInteger(row?.status, 100, 599), code = boundedInteger(row?.code, 0, 1_000_000_000);
  if (status === undefined && code === undefined) return null;
  return { ...(status === undefined ? {} : { status }), ...(code === undefined ? {} : { code }) };
}
export function d1FailureLabel(failure: D1Failure, provider?: D1ProviderFailure | null): string {
  return [D1_FAILURE_LABELS[failure], provider?.status === undefined ? null : `HTTP ${provider.status}`,
    provider?.code === undefined ? null : `Code ${provider.code}`].filter(part => part !== null).join(' · ');
}
export interface D1Receipt {
  version: 1; accountId: string; databaseId: string; asset: string; runId: string;
  startedAt: string; finishedAt: string | null; state: 'running' | 'complete' | 'failed';
  bytes: number | null; sha256: string | null; failure: D1Failure | null;
}
export function d1Receipt(value: unknown): D1Receipt | null {
  const row = d1Record(value);
  if (!row || Object.keys(row).some(key => !['version', 'accountId', 'databaseId', 'asset', 'runId', 'startedAt', 'finishedAt', 'state', 'bytes', 'sha256', 'failure'].includes(key))
    || row.version !== 1 || !cloudflareAccountId(row.accountId) || !d1DatabaseId(row.databaseId) || !d1DatabaseId(row.runId)
    || typeof row.asset !== 'string' || !row.asset || row.asset.length > 255 || /[\u0000-\u0020\u007f]/u.test(row.asset)
    || typeof row.startedAt !== 'string' || !Number.isFinite(Date.parse(row.startedAt))
    || !['running', 'complete', 'failed'].includes(String(row.state))) return null;
  if (row.state === 'running' ? row.finishedAt !== null : typeof row.finishedAt !== 'string' || !Number.isFinite(Date.parse(row.finishedAt)) || Date.parse(row.finishedAt) < Date.parse(row.startedAt)) return null;
  if (row.state === 'complete') {
    if (!Number.isSafeInteger(row.bytes) || Number(row.bytes) <= 0 || Number(row.bytes) > D1_MAX_BYTES
      || typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(row.sha256) || row.failure !== null) return null;
  } else if (row.bytes !== null || row.sha256 !== null || (row.state === 'running' ? row.failure !== null
    : typeof row.failure !== 'string' || !Object.hasOwn(D1_FAILURE_LABELS, row.failure))) return null;
  return { version: 1, accountId: row.accountId, databaseId: row.databaseId, asset: row.asset, runId: row.runId,
    startedAt: row.startedAt, finishedAt: row.finishedAt as string | null, state: row.state as D1Receipt['state'],
    bytes: row.bytes as number | null, sha256: row.sha256 as string | null, failure: row.failure as D1Failure | null };
}
export interface D1Status {
  accountId: string; selection: D1Selection | null; accountMismatch: boolean;
  databases?: D1Database[];
  /** `provider` describes the failed `latest` receipt and no other run. `name`
   * is present once an export has saved it. */
  receipts: { databaseId: string; latest: D1Receipt | null; complete: D1Receipt | null; provider?: D1ProviderFailure; name?: string }[];
}
export type D1Request = { kind: 'status' | 'databases' }
  | { kind: 'select'; selection: D1Selection }
  | { kind: 'export'; accountId: string; databaseId: string }
  | { kind: 'artifact'; accountId: string; databaseId: string; runId: string };
