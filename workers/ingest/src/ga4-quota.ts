// GA4 Data API quota, on the lanes that spend it. The Data API meters every
// request in tokens, per property, per day and per hour, so a call count
// never answers "how close are we to the ceiling"; `returnPropertyQuota: true`
// on the request body does. Not a meter of its own: it reports what the
// provider said about the call just made, and raises one flag when the
// remaining tokens cross a reserve.

import type { Ga4PropertyQuota, Ga4QuotaStatus } from '@noticeos/contract';
import { type ConditionChange, type ConditionInputs, observeCondition, priorCount } from './ongoing-condition.js';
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
export const GA4_QUOTA_RESERVE = { tokensPerDay: 40_000, tokensPerHour: 8_000 } as const;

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
  return tokensPerDay || tokensPerHour ? { tokensPerDay, tokensPerHour } : null;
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

/** One bucket's headroom, as the flag and the log report it. */
export interface QuotaBucketPressure {
  bucket: 'tokensPerDay' | 'tokensPerHour';
  consumed: number | null;
  remaining: number;
  threshold: number;
}

/**
 * The buckets whose remaining tokens have crossed their reserve. A
 * missing remaining value stays unknown, even when request cost is present. An empty result means "nothing we could measure is under pressure".
 */
export function quotaPressure(quota: Ga4PropertyQuota | null): QuotaBucketPressure[] {
  if (!quota) return [];
  const pressured: QuotaBucketPressure[] = [];
  for (const bucket of ['tokensPerDay', 'tokensPerHour'] as const) {
    const status = quota[bucket];
    if (!status || status.remaining === null) continue;
    const threshold = GA4_QUOTA_RESERVE[bucket];
    if (status.remaining <= threshold) pressured.push({ bucket, consumed: status.consumed, remaining: status.remaining, threshold });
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
}

/**
 * Record what a run cost: always a structured log line, and a flag while a
 * bucket is under pressure. The flag is an ongoing condition: the first
 * observation inserts, every later one becomes the open alert's newest reading
 * so an operator reads the current headroom, while `fired_at` keeps dating the
 * onset. A reading back above the line resolves it, because buckets refill. A
 * run that reported no usable quota resolves nothing: silence is not recovery.
 */
export async function recordGa4Quota(
  env: IngestEnv,
  input: Ga4QuotaRecord,
): Promise<ConditionChange> {
  const { asset, lane, propertyRef, quota, at } = input;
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
      pressured: pressured.map((entry) => entry.bucket),
    }),
  );

  // A run that reported no quota has observed nothing.
  if (quota === null) return { fired: 0, refreshed: 0, resolved: 0 };
  if (pressured.length === 0) {
    return observeCondition(env, { asset, ruleId }, at, (prior) =>
      ({ state: refilled(prior, quota) ? 'clear' : 'unknown' }));
  }

  const tightest = pressured.reduce((low, entry) => (entry.remaining / entry.threshold < low.remaining / low.threshold ? entry : low));
  // The headline with its values; the inputs below carry the rest.
  const message =
    `GA4 ${tightest.bucket === 'tokensPerHour' ? 'hourly' : 'daily'} quota low: ` +
    `${tightest.remaining} tokens remaining for ${propertyRef}`;

  return observeCondition(env, { asset, ruleId }, at, (prior) => ({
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
      pressured,
    },
  }));
}

/** Whether every bucket the open alert fired on was measured back above its
 * reserve. A bucket this run did not measure may still be low. */
function refilled(prior: ConditionInputs, quota: Ga4PropertyQuota): boolean {
  const buckets = arrayField(prior, 'pressured').map((entry) => asRecord(entry)?.bucket);
  return buckets.length > 0 && buckets.every((bucket) => {
    if (bucket !== 'tokensPerDay' && bucket !== 'tokensPerHour') return false;
    const remaining = quota[bucket]?.remaining;
    return remaining != null && remaining > GA4_QUOTA_RESERVE[bucket];
  });
}
