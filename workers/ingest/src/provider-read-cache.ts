import { javascriptInstant, type WorkspaceStore } from '@noticeos/postgres';
import { sha256Hex } from './shared.js';
import { claimLease, releaseLease } from './integration-leases.js';

export interface ProviderReadCache {
  /** The call's store, where the lease row lives (`noticeos.integration_leases`). */
  store: WorkspaceStore;
  cache: Cache;
  /** SHA-256 of the adapter's resolved connection and complete target mapping.
   * The cache boundary adds the store and workspace; callers cannot omit them. */
  scope: string;
  /** Changes the cached value without resetting the shared request cooldown. */
  version?: string;
  clock?: () => number;
  /** Set by a caller that must not wait for the provider. It gets the last
   * completed read however old, or `in_progress` when there is none, and this
   * is called when a read is due, for the caller to make one later. */
  whenDue?: () => void;
}
export interface ProviderReadFailure { ok: false; code: string; observedAt: string; refreshAt: string }
export type StoredProviderRead<T, Failure extends ProviderReadFailure> =
  | { ok: true; value: T; observedAt: string; refreshAt: string }
  | Failure & { last?: LastProviderRead<T> };
/** The newest completed read before a refusal, dated by its own attempt. */
export interface LastProviderRead<T> { value: T; observedAt: string }
export interface ProviderReadPolicy<T = unknown> {
  cacheNamespace: string;
  leaseNamespace: string;
  capability: string;
  nowMs: number;
  ttlMs: number;
  leaseMs: number;
  allowEarlyRead: boolean;
  failureRetryMs: number;
  /** When a completed read may be repeated, given what it returned. */
  refreshAt?: (startedAt: number, value: T) => number;
  /** A refused refresh carries the completed read it could not replace as
   * `last`, for a caller that can still show it. */
  keepLast?: boolean;
}
export class ProviderReadCacheError extends Error {
  constructor(readonly code: 'cache_unavailable' | 'coordination_unavailable' | 'in_progress', readonly observedAt: string, readonly nextAttemptAt: string) {
    super('The provider read is unavailable.');
  }
}

export async function providerCacheScope(value: unknown): Promise<string> {
  return sha256Hex(JSON.stringify(value));
}

/** Completed values cross calls; request-owned I/O never does. Workspace rows
 * coordinate cold reads, and each adapter retains its existing retry policy.
 * A refresh is handed the last completed value the cache holds, so it can
 * reuse whatever part of it cannot have changed. A value is saved even when its
 * lease has run out. So the deletion of a customer relies on two things: no read
 * begins without a lease, which needs the workspace's record, and none takes
 * longer than LONGEST_CACHED_READ_MS and one database connection. */
export async function cachedProviderRead<T, Failure extends ProviderReadFailure>(
  context: ProviderReadCache,
  policy: ProviderReadPolicy<T>,
  read: (previous: T | undefined) => Promise<T>,
  failedRead: (error: unknown, observedAt: string, retryAt: string) => Failure,
): Promise<StoredProviderRead<T, Failure>> {
  let nowMs = policy.nowMs;
  const { ttlMs, capability } = policy;
  const clock = context.clock ?? (() => nowMs);
  let at = new Date(clock()).toISOString();
  const workspace = await providerCacheScope([context.store.where, await context.store.workspaceId()]);
  const key = `https://noticeos-cache.internal/${policy.cacheNamespace}/${workspace}/${context.scope}/${capability}/${context.version ?? 'current'}`;
  const lease = `${policy.leaseNamespace}:${context.scope}:${capability}`;
  let prior: StoredProviderRead<T, Failure> | undefined;
  try {
    const response = await context.cache.match(key);
    if (response) prior = await response.json<StoredProviderRead<T, Failure>>();
  } catch {
    throw new ProviderReadCacheError('cache_unavailable', at, new Date(nowMs + policy.failureRetryMs).toISOString());
  }
  nowMs = clock();
  if (prior && Date.parse(prior.refreshAt) > nowMs) return prior;
  if (context.whenDue) {
    context.whenDue();
    if (prior) return prior;
    throw new ProviderReadCacheError('in_progress', at, new Date(nowMs + 1_000).toISOString());
  }
  const owner = crypto.randomUUID();
  // One owner at a time; a refusal's cooldown blocks everyone, a success's
  // blocks only callers with something to show. A claim never changes the
  // cooldown it returns; none yet is NULL.
  let claim: { cooldown_until: string | null } | null;
  try {
    claim = await claimLease(context.store, {
      key: lease, owner, nowMs, expiresAtMs: nowMs + policy.leaseMs,
      takeoverAlso: { sql: '(l.cooldown_until IS NULL OR l.cooldown_until <= $5::timestamptz OR ($6::boolean AND l.last_error IS NULL))', param: policy.allowEarlyRead && !prior },
    });
  } catch {
    throw new ProviderReadCacheError('coordination_unavailable', at, new Date(nowMs + policy.failureRetryMs).toISOString());
  }
  if (!claim) {
    const [held] = await context.store.read((tx) => tx.query<{ cooldown_until: string | null; expires_at: string; last_error: string | null }>(
      'SELECT cooldown_until, expires_at, last_error FROM noticeos.integration_leases WHERE lease_key = $1', [lease]));
    if (held && held.cooldown_until !== null && instantMs(held.cooldown_until) > nowMs && held.last_error) {
      const failure = JSON.parse(held.last_error) as Failure;
      const last = policy.keepLast ? lastRead(prior) : undefined;
      return last ? { ...failure, last } : failure;
    }
    if (prior) return prior;
    const retryAt = Math.max(nowMs + 1_000,
      held?.cooldown_until ? instantMs(held.cooldown_until) : 0,
      held ? instantMs(held.expires_at) : 0);
    throw new ProviderReadCacheError('in_progress', at, new Date(retryAt).toISOString());
  }
  // Inside the last success's cooldown: only a caller with nothing cached gets
  // here, and its release (below) holds the lease through its own cooldown.
  const early = claim.cooldown_until !== null && instantMs(claim.cooldown_until) > nowMs;
  let entry: StoredProviderRead<T, Failure> | undefined;
  let refused: Failure | null = null;
  try {
    // A previous owner may have completed between our cache read and claim.
    const completed = await context.cache.match(key);
    let latest = prior;
    if (completed) {
      const cached = await completed.json<StoredProviderRead<T, Failure>>();
      if (Date.parse(cached.refreshAt) > nowMs) return cached;
      latest = cached;
    }
    const last = lastRead(latest);
    try {
      nowMs = clock();
      at = new Date(nowMs).toISOString();
      const value = await read(last?.value);
      entry = { ok: true, value, observedAt: at, refreshAt: new Date(policy.refreshAt?.(nowMs, value) ?? nowMs + ttlMs).toISOString() };
    } catch (error) {
      refused = failedRead(error, at, new Date(nowMs + policy.failureRetryMs).toISOString());
      entry = policy.keepLast && last ? { ...refused, last } : refused;
    }
    // Keep the last observation while one caller refreshes it; refreshAt is
    // the provider cadence, and observedAt always dates the actual attempt.
    await context.cache.put(key, Response.json(entry, { headers: { 'cache-control': 'max-age=86400' } }));
    return entry;
  } finally {
    if (entry) {
      const cooldown = Date.parse(entry.refreshAt);
      // The lease row dates a refusal; the value stays in the cache.
      const written = refused;
      await context.store.write((tx) => tx.execute(
        `UPDATE noticeos.integration_leases SET expires_at = $1::timestamptz, cooldown_until = $2::timestamptz, last_error = $3
          WHERE lease_key = $4 AND owner = $5`,
        [new Date(early ? cooldown : 0), new Date(cooldown), written && JSON.stringify(written), lease, owner]));
    } else {
      // Nothing was read: the cooldown stays as the claim found it.
      await releaseLease(context.store, lease, owner);
    }
  }
}

/** The newest completed read an entry holds: its own, or the one a refusal kept. */
function lastRead<T, Failure extends ProviderReadFailure>(entry: StoredProviderRead<T, Failure> | undefined): LastProviderRead<T> | undefined {
  if (!entry) return undefined;
  return entry.ok ? { value: entry.value, observedAt: entry.observedAt } : entry.last;
}

/** A stored instant in epoch milliseconds. */
function instantMs(instant: string): number {
  return Date.parse(javascriptInstant(instant));
}
