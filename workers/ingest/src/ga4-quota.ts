// GA4 Data API quota, on the lanes that spend it. The Data API meters every
// request in tokens, per property, per day and per hour, so a call count
// never answers "how close are we to the ceiling"; `returnPropertyQuota: true`
// on the request body does. Not a meter of its own: it reports what the
// provider said about the call just made, and raises one flag when the
// remaining tokens cross a reserve.

import type { Ga4PropertyQuota, Ga4QuotaStatus } from '@noticeos/contract';
import { javascriptInstant } from '@noticeos/postgres';
import { type ConditionChange, type ConditionInputs, type OngoingCondition, observeCondition, priorCount } from './ongoing-condition.js';
import { arrayField, asRecord } from './shared.js';

/**
 * The flag a quota crunch raises, on the property whose budget is thin, because
 * the budget is per property.
 */
export const GA4_QUOTA_RULE_ID = 'ga4-quota-pressure';

/**
 * The error code a quota-exhausted response gets, instead of the generic 429
 * a rate limit produces, so a manifest tells "we ran out of budget" from
 * "Google was busy".
 */
export const GA4_QUOTA_EXHAUSTED_CODE = 'ga4_quota_exhausted';

/** Minimum token reserves, one fifth of Google's documented standard-property
 * allowances. The response omits capacity; never infer it from request cost.
 * These absolute reserves also apply to 360 without claiming a percent left. */
export const GA4_QUOTA_RESERVE = { tokensPerDay: 40_000, tokensPerHour: 8_000, tokensPerProjectPerHour: 2_800 } as const;

/** Which lane spent the tokens, carried into the flag so the fix is obvious. */
export type Ga4QuotaLane = 'signal-dumps' | 'google-signals' | 'ga4-realtime' | 'ga4-comparison' | 'ga4-journeys';

/**
 * The buckets a request reports back. A missing or unusable field stays
 * `null` rather than a reassuring zero: "the provider did not say" and
 * "nothing is left" are opposite facts.
 */
export function parseGa4PropertyQuota(record: unknown): Ga4PropertyQuota | null {
  const quota = asRecord(asRecord(record)?.propertyQuota);
  if (!quota) return null;
  const tokensPerDay = parseQuotaStatus(quota.tokensPerDay);
  const tokensPerHour = parseQuotaStatus(quota.tokensPerHour);
  if (!tokensPerDay && !tokensPerHour) return null;
  return { tokensPerDay, tokensPerHour };
}

/** A Core report's buckets, with this project's own hourly share where Google
 * names it. Every Core lane reads it, so any of them can close its alert. */
export function parseGa4CoreQuota(record: unknown): Ga4PropertyQuota | null {
  const quota = parseGa4PropertyQuota(record);
  const tokensPerProjectPerHour = parseQuotaStatus(asRecord(asRecord(record)?.propertyQuota)?.tokensPerProjectPerHour);
  return tokensPerProjectPerHour ? { tokensPerDay: null, tokensPerHour: null, ...quota, tokensPerProjectPerHour } : quota;
}

/**
 * The budget two requests of one reading drew on. Both spend the same
 * property's tokens, so `consumed` is their sum, unknown unless both reported
 * it, and `remaining` the lower of what they reported.
 */
export function combineGa4Quota(
  first: Ga4PropertyQuota | null,
  second: Ga4PropertyQuota | null | undefined,
): Ga4PropertyQuota | null {
  const bucket = (a: Ga4QuotaStatus | null | undefined, b: Ga4QuotaStatus | null | undefined): Ga4QuotaStatus | null => {
    if (!a && !b) return null;
    const consumed = a?.consumed != null && b?.consumed != null ? a.consumed + b.consumed : null;
    const reported = [a?.remaining, b?.remaining].filter((value): value is number => value != null);
    return { consumed, remaining: reported.length ? Math.min(...reported) : null };
  };
  const tokensPerDay = bucket(first?.tokensPerDay, second?.tokensPerDay);
  const tokensPerHour = bucket(first?.tokensPerHour, second?.tokensPerHour);
  const tokensPerProjectPerHour = bucket(first?.tokensPerProjectPerHour, second?.tokensPerProjectPerHour);
  return tokensPerDay || tokensPerHour || tokensPerProjectPerHour
    ? { tokensPerDay, tokensPerHour, ...(tokensPerProjectPerHour ? { tokensPerProjectPerHour } : {}) } : null;
}

function parseQuotaStatus(value: unknown): Ga4QuotaStatus | null {
  const status = asRecord(value);
  if (!status) return null;
  const consumed = quotaCount(status.consumed);
  const remaining = quotaCount(status.remaining);
  return consumed === null && remaining === null ? null : { consumed, remaining };
}

function quotaCount(value: unknown): number | null {
  // The Data API serializes these int32 buckets as JSON numbers.
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

const QUOTA_BUCKETS = ['tokensPerDay', 'tokensPerHour', 'tokensPerProjectPerHour'] as const;

/** A quota as one provider answer reported it, and when (epoch milliseconds). */
export interface Ga4QuotaReading { quota: Ga4PropertyQuota | null; at: number }

/** Whether two instants share one GA4 quota day, which starts at midnight PST. */
export function sameGa4QuotaDay(a: number, b: number): boolean {
  const day = (ms: number) => Math.floor((ms - 8 * 3_600_000) / 86_400_000);
  return day(a) === day(b);
}

/**
 * Mark each 0 the reading before it cannot explain. Google sometimes reports 0
 * tokens left for a property that has plenty, right after a request that cost
 * about a hundred. A 0 stands when the previous reading of the same quota day
 * was already at or under the reserve (a 0 included), or when this request's
 * cost covers what was left. With no previous reading nothing explains it.
 * `previous` must be another provider answer, never a cached copy of this one.
 */
export function confirmGa4Quota({ quota, at }: Ga4QuotaReading, previous: Ga4QuotaReading | null | undefined): Ga4PropertyQuota | null {
  if (!quota) return null;
  const earlier = previous && sameGa4QuotaDay(previous.at, at) ? previous.quota : null;
  const confirmed = { ...quota };
  for (const bucket of QUOTA_BUCKETS) {
    const status = quota[bucket];
    if (status?.remaining !== 0) continue;
    const before = earlier?.[bucket]?.remaining;
    const explained = before != null && before <= Math.max(GA4_QUOTA_RESERVE[bucket], status.consumed ?? 0);
    confirmed[bucket] = { consumed: status.consumed, remaining: 0, ...(explained ? {} : { unconfirmed: true as const }) };
  }
  return confirmed;
}

/** A bucket's remaining tokens, or null while they are unknown or unconfirmed. */
export function knownRemaining(status: Ga4QuotaStatus | null | undefined): number | null {
  return status && !status.unconfirmed ? status.remaining : null;
}

/** One bucket's headroom, as the flag and the log report it. */
export interface QuotaBucketPressure {
  bucket: typeof QUOTA_BUCKETS[number];
  consumed: number | null;
  remaining: number;
  threshold: number;
}

/**
 * The buckets whose remaining tokens have crossed their reserve. A
 * missing remaining value stays unknown, even when request cost is present, and so
 * does an unconfirmed 0. An empty result means "nothing we could measure is under pressure".
 */
export function quotaPressure(quota: Ga4PropertyQuota | null): QuotaBucketPressure[] {
  if (!quota) return [];
  const pressured: QuotaBucketPressure[] = [];
  for (const bucket of QUOTA_BUCKETS) {
    const remaining = knownRemaining(quota[bucket]);
    if (remaining === null) continue;
    const threshold = GA4_QUOTA_RESERVE[bucket];
    if (remaining <= threshold) pressured.push({ bucket, consumed: quota[bucket]?.consumed ?? null, remaining, threshold });
  }
  return pressured;
}

/**
 * Did the provider refuse this call because the property is out of tokens? A
 * 429 alone is not enough: the Data API also returns it for concurrent-request
 * limits, which recover on their own. `RESOURCE_EXHAUSTED`, or an explicit
 * quota mention in the message, distinguishes the two.
 */
export function isQuotaExhausted(status: number, body: unknown): boolean {
  if (status !== 429) return false;
  const error = asRecord(asRecord(body)?.error);
  const providerStatus = typeof error?.status === 'string' ? error.status : '';
  if (providerStatus === 'RESOURCE_EXHAUSTED') return true;
  const message = typeof error?.message === 'string' ? error.message : '';
  return /quota|token/i.test(message);
}

export interface Ga4QuotaRecord {
  asset: string;
  lane: Ga4QuotaLane;
  propertyRef: string;
  quota: Ga4PropertyQuota | null;
  /** ISO instant of the run this quota came back with. */
  at: string;
  /** When Google answered, where `at` is the start of a longer run. */
  observedAt?: string;
  /** The caller already compared this quota with the reading before it. */
  confirmed?: true;
}

/**
 * Compare a Core reading with the property's previous one (`confirmGa4Quota`)
 * and keep it for the next. Core readings are stored nowhere else, so the last
 * one lives beside the property's Core cooldown in `integration_leases`. An
 * activity comparison retried from its cache brings the same answer again, which
 * keeps the decision already made on it. An answer older than the kept one does
 * not replace it. `before` is the answer to the run's own page before this one,
 * which nothing stored, and is compared instead. Never throws: the report that brought the quota is worth more
 * than its history, so without one a 0 stays unconfirmed.
 */
export async function confirmCoreQuota(
  env: Pick<IngestEnv, 'STORE'>,
  input: Pick<Ga4QuotaRecord, 'asset' | 'lane' | 'propertyRef' | 'quota' | 'at' | 'observedAt'> & { before?: Ga4QuotaReading },
): Promise<Ga4PropertyQuota | null> {
  const { asset, lane, propertyRef, quota, before } = input;
  const observedAt = input.observedAt ?? input.at;
  const at = Date.parse(observedAt);
  if (quota === null) return null;
  const key = `ga4-core-quota-reading:${asset}:${propertyRef}`;
  const compared = env.STORE.write(async (tx) => {
    const [row] = await tx.query<{ lane: string; reading: string | null; observed_at: string }>(
      'SELECT owner AS lane, last_error AS reading, expires_at AS observed_at FROM noticeos.integration_leases WHERE lease_key = $1 FOR UPDATE', [key]);
    const previous: Ga4QuotaReading | null = row?.reading
      ? { quota: JSON.parse(row.reading) as Ga4PropertyQuota, at: Date.parse(javascriptInstant(row.observed_at)) } : null;
    if (previous && previous.at === at && lane === 'ga4-comparison' && row!.lane === lane) return previous.quota;
    if (previous && previous.at > at) return confirmGa4Quota({ quota, at }, before);
    const confirmed = confirmGa4Quota({ quota, at }, before ?? previous);
    await tx.execute(
      `INSERT INTO noticeos.integration_leases (workspace_id, lease_key, owner, expires_at, last_error)
        VALUES ($1::uuid, $2, $3, $4::timestamptz, $5)
        ON CONFLICT (workspace_id, lease_key) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at, last_error = excluded.last_error`,
      [tx.workspaceId, key, lane, observedAt, JSON.stringify(confirmed)]);
    return confirmed;
  });
  return compared.catch(() => {
    console.warn(JSON.stringify({ event: 'ga4_quota_history_failed', lane, asset, propertyRef }));
    return confirmGa4Quota({ quota, at }, before);
  });
}

/**
 * Record what a run cost: always a structured log line, and a flag while a
 * bucket is under pressure. The flag is an ongoing condition: the first
 * observation inserts, every later one becomes the open alert's newest reading
 * so an operator reads the current headroom, while `fired_at` keeps dating the
 * onset. A reading back above the line resolves it, because buckets refill. A
 * run that reported no usable quota resolves nothing: silence is not recovery.
 * An unconfirmed 0 does neither.
 */
export async function recordGa4Quota(
  env: IngestEnv,
  input: Ga4QuotaRecord,
): Promise<ConditionChange> {
  const { asset, lane, propertyRef, at } = input;
  const quota = input.confirmed ? input.quota : await confirmCoreQuota(env, input);
  const pressured = quotaPressure(quota);
  const ruleId = lane === 'ga4-realtime' ? 'ga4-realtime-quota-pressure' : lane === 'ga4-journeys' ? 'ga4-funnel-quota-pressure' : GA4_QUOTA_RULE_ID;

  console.log(
    JSON.stringify({
      event: 'ga4_quota',
      lane,
      asset,
      propertyRef,
      measured: quota !== null,
      tokensPerDay: quota?.tokensPerDay ?? null,
      tokensPerHour: quota?.tokensPerHour ?? null,
      tokensPerProjectPerHour: quota?.tokensPerProjectPerHour ?? null,
      pressured: pressured.map((entry) => entry.bucket),
    }),
  );

  // A run that reported no quota has observed nothing.
  if (quota === null) return { fired: 0, refreshed: 0, resolved: 0 };
  const condition: OngoingCondition = { asset, ruleId, runInstant: 'lastObservedAt' };
  if (pressured.length === 0) {
    return observeCondition(env, condition, at, (prior) =>
      ({ state: refilled(prior, quota) ? 'clear' : 'unknown' }));
  }

  const tightest = pressured.reduce((low, entry) => (entry.remaining / entry.threshold < low.remaining / low.threshold ? entry : low));
  // The headline with its values; the inputs below carry the rest.
  const message =
    `GA4 ${tightest.bucket === 'tokensPerDay' ? 'daily' : 'hourly'} quota low: ` +
    `${tightest.remaining} tokens remaining for ${propertyRef}`;

  return observeCondition(env, condition, at, (prior) => ({
    state: 'firing',
    severity: 'warn',
    message,
    metric: 'ga4-quota',
    inputs: {
      rule: ruleId,
      lane,
      propertyRef,
      observations: priorCount(prior, 'observations') + 1,
      lastObservedAt: at,
      pool: lane === 'ga4-realtime' ? 'realtime' : lane === 'ga4-journeys' ? 'funnel' : 'core',
      reserves: GA4_QUOTA_RESERVE,
      tokensPerDay: quota.tokensPerDay,
      tokensPerHour: quota.tokensPerHour,
      ...(quota.tokensPerProjectPerHour ? { tokensPerProjectPerHour: quota.tokensPerProjectPerHour } : {}),
      pressured,
    },
  }));
}

/** Whether every bucket the open alert fired on was measured back above its
 * reserve. A bucket this run did not measure may still be low. */
function refilled(prior: ConditionInputs, quota: Ga4PropertyQuota): boolean {
  const buckets = arrayField(prior, 'pressured').map((entry) => QUOTA_BUCKETS.find((bucket) => bucket === asRecord(entry)?.bucket));
  return buckets.length > 0 && buckets.every((bucket) => {
    if (bucket === undefined) return false;
    const remaining = knownRemaining(quota[bucket]);
    return remaining !== null && remaining > GA4_QUOTA_RESERVE[bucket];
  });
}
