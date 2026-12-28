import { GA4_CORE_BACKOFF_CODE } from './ga4-core.js';
import { workspaceProfile } from '../../../scripts/product-env.mts';
import { collectComparison, updateComparison, type SharedComparisons } from './ga4-comparison.js';
import { timeZoneChangesFor, type TimeZoneChange } from './time-zone-change.js';
import { dateInTimeZone } from './time-zone.js';
import { getConfigDocuments } from './config-store.js';
import { readGa4Reading, saveGa4Reading, sweepGa4Readings, realtimeReadDue, realtimeNextReadAt, nextRealtimeMinute, realtimeQuotaDelay } from './ga4-realtime-store.js';
import { layLiveMinutes, liveMinutes, readLiveMinutes, saveLiveMinutes, sweepLiveMinutes, type LiveMinutes } from './live-traffic-store.js';
import { hostAllows } from './host-approvals.js';
import { type LaneRegister, laneDeclined } from './lane-mapping.js';
// Scheduled realtime collection owns Google credentials. At home, display
// reads use retained observations, so refreshing a dashboard spends no
// provider quota; a customer server reads live, behind a cache, and keeps only
// two days of live minutes for the Today chart (`live-traffic-store.ts`).

import type {
  Ga4MinuteRow,
  Ga4PropertyQuota,
  Ga4RealtimeAsset,
  Ga4RealtimeDay,
  Ga4RealtimePayload,
  Ga4RealtimeQuota,
} from '@noticeos/contract';
import { GA4_PULSE_MINUTES, OS_TIME_ZONE, ga4MinuteBuckets, savedOsTimeZone } from '@noticeos/contract';
import { GA4_REPORT_TIMEOUT_MS } from '@noticeos/contract/provider-requests';
import {
  googleCredentialResolver,
  groupGoogleTargetsByAccount,
  googleTargets,
  type GooglePropertyTarget,
} from './google-signals.js';
import {
  GOOGLE_SCOPES,
  googleAccessToken,
  googleAuthCacheKey,
  responseJson,
  type GoogleAuth,
} from './google-auth.js';
import { resolveGoogleCredential } from './google-oauth.js';
import { Ga4ReadError, ga4ReadFailure } from './ga4-read-errors.js';
import { cachedGa4Read, ga4CacheScope, type Ga4ReadCache } from './ga4-read-cache.js';
import { observeIntegration, observeIntegrationAttempt, tryHealthConnection } from './integration-health-context.js';
import { combineGa4Quota, confirmGa4Quota, parseGa4PropertyQuota, quotaPressure, recordGa4Quota } from './ga4-quota.js';
import {
  normalizeSignalError,
  SignalError,
} from './signal-store.js';
import { isolateState } from './isolate-state.js';
import { arrayField, asRecord, stringField } from './shared.js';
import { withoutArchived } from './asset-registry.js';

const TOKEN_REUSE_MS = 50 * 60 * 1_000;
const TOKEN_CACHE_LIMIT = 64;
const LAST_5_MINUTES = 'last_5_minutes';
const LAST_30_MINUTES = 'last_30_minutes';

/**
 * One live reading a minute: two realtime requests read together, the exact 5-
 * and 30-minute windows and the per-minute rows. The pulse cannot show
 * anything finer than a minute, and two requests every 30 seconds would run
 * the daily realtime token budget out before the day ends.
 */
const LIVE_READING_TTL_MS = 60_000;
/** Names the cached reading's shape: a reading cached before the pulse existed
 * has no minutes and must not be served as one that does. */
const LIVE_READING_VERSION = 'retained-minutes-v1';

interface TokenEntry {
  accessToken: string;
  validUntil: number;
}

const sharedTokenCache = new Map<string, TokenEntry>();
isolateState('GA4 token cache', { forget: () => sharedTokenCache.clear(), held: () => sharedTokenCache.size > 0 });

export interface Ga4RealtimeOptions {
  nowMs?: number;
  fetchImpl?: typeof fetch;
  rawConfig?: string;
  /** Tests can inject an isolated cache; `null` disables reuse. */
  tokenCache?: Map<string, TokenEntry> | null;
  /** Production uses the platform cache plus a DB lease. Scheduled collection
   * with an injected fetch bypasses it by default; a customer server's live
   * read always uses it unless given `null`. */
  responseCache?: Cache | null;
  clock?: () => number;
  /** A customer server's live counts do not wait for the Today chart's report
   * when this is set: the answer carries the last one read today, and this is
   * called when a newer one is due. */
  whenDayDue?: () => void;
}

/**
 * Query every configured GA4 property. Failures are isolated per account and
 * property, so one authorization error is not a portfolio-wide blank.
 */
export async function runGa4Realtime(
  env: IngestEnv,
  options: Ga4RealtimeOptions = {},
): Promise<Ga4RealtimePayload & { unrecordedFailure: boolean }> {
  const clock = options.clock ?? (options.nowMs === undefined ? Date.now : () => options.nowMs!);
  const nowMs = clock();
  const observedAt = new Date(nowMs).toISOString();
  if (workspaceProfile(env) === 'hosted') return { generatedAt: observedAt, assets: [], unrecordedFailure: false };
  const fetchImpl = options.fetchImpl ?? fetch;
  const responseCache = options.responseCache === undefined ? options.fetchImpl ? null : caches.default : options.responseCache;
  const tokenCache =
    options.tokenCache === undefined ? sharedTokenCache : options.tokenCache;
  // Health observations carry each attempt; reading a credential does not
  // stamp its last-used column once per minute.
  const { resolved, osTimeZone, targets } = await realtimeTargets(env, options.rawConfig);
  const health = await tryHealthConnection(env, 'google', resolved.credential, [resolved.oauth?.clientId ?? '', resolved.oauth?.clientSecret ?? '']);
  let monitoringAvailable = health !== null;
  let unrecordedFailure = false;
  const assets: Ga4RealtimeAsset[] = [];
  const comparisons: { target: GooglePropertyTarget; token: string; shared: SharedComparisons }[] = [];
  for (const [, accountTargets] of groupGoogleTargetsByAccount(targets)) {
    let accessToken: string;
    try {
      accessToken = await accessTokenFor(
        accountTargets[0]!.auth,
        env.STORE,
        clock(),
        fetchImpl,
        tokenCache,
      );
    } catch (error) {
      const normalized = normalizeSignalError(
        error,
        'Google authentication failed.',
      );
      for (const target of accountTargets) {
        const result = await observeIntegrationAttempt(env, health, { capability: 'ga4-realtime', asset: target.asset, target: target.propertyRef, observedAt, ok: false, code: normalized.code });
        assets.push({ ...errorResult(target.asset, observedAt, normalized), ...(result.reconnecting ? { reconnecting: true as const } : {}) });
        if (!result.recorded) unrecordedFailure = true;
        monitoringAvailable = result.recorded && monitoringAvailable;
      }
      continue;
    }

    const sharedComparisons: SharedComparisons = new Map();
    const sharedReadings = new Map<string, Promise<Awaited<ReturnType<typeof collectGa4Realtime>>>>();
    for (const target of accountTargets) {
      comparisons.push({ target, token: accessToken, shared: sharedComparisons });
      try {
        const prior = await readGa4Reading(env.STORE, target.asset, target.propertyRef);
        if (prior && !realtimeReadDue(prior, clock())) { assets.push(prior); continue; }
        const cache = responseCache ? { store: env.STORE, cache: responseCache, clock, scope: await ga4CacheScope({
          auth: target.auth, property: target.propertyRef,
        }) } : null;
        let shared = sharedReadings.get(target.propertyRef);
        if (!shared) {
          shared = collectGa4Realtime(
          target.propertyRef,
          accessToken,
          fetchImpl,
          clock(),
          osTimeZone,
          cache,
          undefined,
          clock,
        );
          sharedReadings.set(target.propertyRef, shared);
        }
        const values = await shared;
        // The shared cache can answer with the reading already stored, which
        // must not confirm itself.
        const quota = prior?.observedAt === values.observedAt ? prior.quota?.realtime ?? null
          : confirmGa4Quota({ quota: values.quota?.realtime ?? null, at: Date.parse(values.observedAt) },
            prior && { quota: prior.quota?.realtime ?? null, at: Date.parse(prior.observedAt) });
        const reading: Ga4RealtimeAsset = {
          asset: target.asset,
          status: 'success',
          activeUsers5m: values.activeUsers5m,
          activeUsers30m: values.activeUsers30m,
          activeUsersByMinute: values.activeUsersByMinute,
          hourlyActiveUsers: values.hourlyActiveUsers,
          hourlyErrorCode: values.hourlyErrorCode,
          hourlyObservedAt: values.hourlyObservedAt,
          ...(values.hourlyNextAttemptAt ? { hourlyNextAttemptAt: values.hourlyNextAttemptAt } : {}),
          quota: quota && { realtime: quota, core: null },
          observedAt: values.observedAt,
          timeZone: osTimeZone,
          errorCode: null,
        };
        reading.nextAttemptAt = new Date(realtimeNextReadAt(reading, clock())).toISOString();
        await saveGa4Reading(env.STORE, target.propertyRef, reading);
        const recorded = await observeIntegration(env, health, { capability: 'ga4-realtime', asset: target.asset, target: target.propertyRef,
          observedAt: reading.observedAt, ok: true, nextAttemptAt: reading.nextAttemptAt });
        monitoringAvailable = recorded && monitoringAvailable;
        await recordGa4Quota(env, { asset: target.asset, lane: 'ga4-realtime', propertyRef: target.propertyRef, quota, at: values.observedAt, confirmed: true });
        assets.push(reading);
      } catch (error) {
        const normalized = normalizeSignalError(
          error,
          'GA4 realtime request failed.',
        );
        let recorded = false;
        let reconnecting = false;
        if (normalized.code !== 'ga4_read_in_progress') {
          const result = await observeIntegrationAttempt(env, health, { capability: 'ga4-realtime', asset: target.asset, target: target.propertyRef,
            observedAt: error instanceof Ga4ReadError ? error.observedAt : new Date(clock()).toISOString(), ok: false, code: normalized.code,
            ...(error instanceof Ga4ReadError ? { nextAttemptAt: error.nextAttemptAt } : {}) });
          recorded = result.recorded;
          monitoringAvailable = recorded && monitoringAvailable;
          reconnecting = result.reconnecting;
        }
        if (!recorded) unrecordedFailure = true;
        assets.push({ ...errorResult(target.asset, error instanceof Ga4ReadError ? error.observedAt : observedAt, normalized), ...(reconnecting ? { reconnecting: true as const } : {}) });
      }
    }
  }

  // A failed clean-up never fails the collection: the next run tries again.
  await sweepGa4Readings(env.STORE, clock()).catch(() => console.warn('ga4_realtime_readings_unswept'));

  // Finish realtime for every site before the hourly Core reports start.
  if (comparisons.length > 0) {
    try {
      const zoneChanges = await timeZoneChangesFor(env.STORE, 'ga4');
      const results = await Promise.allSettled(comparisons.map(async ({ target, token, shared }) => {
        const cache = responseCache ? { store: env.STORE, cache: responseCache, clock,
          scope: await ga4CacheScope({ auth: target.auth, property: target.propertyRef }) } : null;
        const comparison = await updateComparison(env, { asset: target.asset, property: target.propertyRef, token,
          zone: osTimeZone, nowMs: clock(), clock, fetchImpl, cache, shared, changes: zoneChanges.get(target.asset) });
        if (!comparison) return true;
        return observeIntegration(env, health, { capability: 'ga4-comparison', asset: target.asset,
          target: target.propertyRef, ...comparison });
      }));
      monitoringAvailable = results.every(result => result.status === 'fulfilled' && result.value) && monitoringAvailable;
    } catch {
      monitoringAvailable = false;
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    assets,
    unrecordedFailure,
    ...(!monitoringAvailable ? { monitoringAvailable: false } : {}),
  };
}

export interface ComparisonRefresh {
  asset: string;
  ok: boolean;
  code?: string;
  observedAt: string;
  nextAttemptAt?: string;
}

/**
 * Read every GA4 property's activity comparison now, for an operator who will
 * not wait for the hourly retry. The stored retry time and the shared report
 * cache are skipped; the attempt is stored and observed as a scheduled one is.
 */
export async function refreshGa4Comparisons(
  env: IngestEnv,
  options: Pick<Ga4RealtimeOptions, 'nowMs' | 'fetchImpl' | 'tokenCache' | 'clock'> = {},
): Promise<ComparisonRefresh[]> {
  if (workspaceProfile(env) === 'hosted') return [];
  const clock = options.clock ?? (options.nowMs === undefined ? Date.now : () => options.nowMs!);
  const fetchImpl = options.fetchImpl ?? fetch;
  const tokenCache = options.tokenCache === undefined ? sharedTokenCache : options.tokenCache;
  const { resolved, osTimeZone, targets } = await realtimeTargets(env);
  const health = await tryHealthConnection(env, 'google', resolved.credential, [resolved.oauth?.clientId ?? '', resolved.oauth?.clientSecret ?? '']);
  const zoneChanges = await timeZoneChangesFor(env.STORE, 'ga4');
  const results: ComparisonRefresh[] = [];
  for (const [, accountTargets] of groupGoogleTargetsByAccount(targets)) {
    let token: string;
    try {
      token = await accessTokenFor(accountTargets[0]!.auth, env.STORE, clock(), fetchImpl, tokenCache);
    } catch (error) {
      const { code } = normalizeSignalError(error, 'Google authentication failed.');
      const observedAt = new Date(clock()).toISOString();
      results.push(...accountTargets.map(target => ({ asset: target.asset, ok: false, code, observedAt })));
      continue;
    }
    const shared: SharedComparisons = new Map();
    for (const target of accountTargets) {
      const comparison = await updateComparison(env, { asset: target.asset, property: target.propertyRef, token, zone: osTimeZone,
        nowMs: clock(), clock, fetchImpl, cache: null, shared, changes: zoneChanges.get(target.asset), force: true });
      if (!comparison) continue;
      if (comparison.code !== GA4_CORE_BACKOFF_CODE) {
        await observeIntegration(env, health, { capability: 'ga4-comparison', asset: target.asset, target: target.propertyRef, ...comparison });
      }
      results.push({ asset: target.asset, ...comparison });
    }
  }
  return results;
}

async function realtimeTargets(env: IngestEnv, rawConfig?: string) {
  const resolved = await resolveGoogleCredential(env);
  const accounts = rawConfig ?? resolved.accounts;
  // Signed in with nothing mapped yet is an empty read, not a failure. An
  // unreadable saved credential is still connected (`resolved.connected`).
  if (accounts === undefined && !resolved.connected) {
    return { resolved, osTimeZone: OS_TIME_ZONE, targets: [] };
  }
  // One store read for both documents this read depends on.
  const [registerRead, constantsRead] = await getConfigDocuments(env, [
    'config/integrations.json',
    'config/constants.json',
  ]);
  const register = registerRead?.body as LaneRegister;
  const osTimeZone = savedOsTimeZone(constantsRead?.body, OS_TIME_ZONE);
  const targets = await withoutArchived(env.STORE, googleTargets(
    { accounts, oauth: resolved.oauth },
    resolved.source,
    googleCredentialResolver(env),
    rawConfig === undefined ? register : undefined,
    osTimeZone,
  ).filter(
    (target): target is GooglePropertyTarget & { integration: 'ga4' } =>
      target.integration === 'ga4' &&
      // Declined on its Data sources row (Not using): not read.
      !laneDeclined(target.asset, 'ga4', rawConfig === undefined ? register : undefined),
  ), (target) => target.asset);
  return { resolved, osTimeZone, targets };
}

/** At home, browser reads never contact GA4: scheduled collection owns the
 * provider quota. A customer server keeps only two days of live minutes, so
 * there the Wall's own read asks Google (`readLiveGa4Realtime`). */
export async function readGa4Realtime(env: IngestEnv, nowMs?: number, options: Ga4RealtimeOptions = {}): Promise<Ga4RealtimePayload> {
  if (workspaceProfile(env) === 'hosted') return readLiveGa4Realtime(env, nowMs === undefined ? options : { ...options, nowMs });
  const at = nowMs ?? Date.now();
  const { osTimeZone, targets } = await realtimeTargets(env);
  const assets = await Promise.all(targets.map(async target => {
    const reading = await readGa4Reading(env.STORE, target.asset, target.propertyRef, { nowMs: at, timeZone: osTimeZone });
    return reading ?? errorResult(target.asset, new Date(at).toISOString(), new SignalError('ga4_realtime_waiting', 'Waiting for traffic collection.'));
  }));
  return { generatedAt: new Date(at).toISOString(), assets };
}

/**
 * How long one live reading stands on a customer server. The Wall asks every
 * 30 seconds, so the figure it draws is at most two and a half minutes old,
 * inside the three minutes after which it calls a reading out of date.
 */
const HOSTED_LIVE_READING_TTL_MS = 2 * 60_000;
/** Names the cached live reading's shape on a customer server. */
const HOSTED_LIVE_READING_VERSION = 'wall-live-v1';

/**
 * How long Google's processed minutes for today stand on a customer server.
 * They trail the clock by Google's own processing; the live window fills the
 * newest half hour in between.
 */
const HOSTED_DAY_TTL_MS = 10 * 60_000;
/** A property whose reporting quota runs low is asked an hour apart, as the
 * scheduled comparison at home stretches its own wait. */
const HOSTED_DAY_PRESSED_TTL_MS = 60 * 60_000;
/** Names the cached day's shape on a customer server. */
const HOSTED_DAY_VERSION = 'wall-day-v1';

type LiveWindows = Awaited<ReturnType<typeof collectGa4RealtimeWindows>>;
type DayReport = Awaited<ReturnType<typeof collectComparison>> & { quotaAt?: number };

/** Two minutes, or the longer wait the property's realtime quota asks for,
 * as on the scheduled collector (`realtimeQuotaDelay`). */
function hostedNextReadAt(startedAt: number, windows: Pick<LiveWindows, 'quota'>): number {
  return startedAt + Math.max(HOSTED_LIVE_READING_TTL_MS, realtimeQuotaDelay(windows.quota, startedAt, startedAt));
}

function hostedDayRefreshAt(startedAt: number, report: Pick<DayReport, 'quota'>): number {
  return startedAt + (quotaPressure(report.quota).length > 0 ? HOSTED_DAY_PRESSED_TTL_MS : HOSTED_DAY_TTL_MS);
}

/**
 * The live counts on a customer server, read from GA4 when the Wall asks and
 * never stored. Each workspace reads only its own Google connection and its
 * own sites, through its own store; the cache key and the lease both belong
 * to that workspace, so one workspace's readings never answer another's. One
 * reading per property stands for `HOSTED_LIVE_READING_TTL_MS`, however many
 * Walls ask, and nobody watching costs no quota at all.
 *
 * The Today chart's day comes the same way: Google's processed minutes for
 * today and for the same weekday last week (`collectComparison`, the report
 * the Mac saves hourly), cached for `HOSTED_DAY_TTL_MS`. Last week's minutes
 * cannot change, so a refresh during the day asks only for today's. Google
 * processes minutes hours late, so each live read's 30 minutes are kept for
 * two days (`saveLiveMinutes`) and fill today's newer minutes; the background
 * read (`runHostedLiveTraffic`) keeps them coming while no Wall is open.
 * `withDay: false` reads the live counts alone.
 */
async function readLiveGa4Realtime(env: IngestEnv, options: Ga4RealtimeOptions, withDay = true): Promise<Ga4RealtimePayload> {
  const clock = options.clock ?? (options.nowMs === undefined ? Date.now : () => options.nowMs!);
  const generatedAt = new Date(clock()).toISOString();
  // A server whose host has not approved Google reads asks Google nothing.
  if (!hostAllows(env, 'collect', 'google')) return { generatedAt, assets: [] };
  const { osTimeZone, targets: mapped } = await realtimeTargets(env);
  // Only this workspace's own sites; a mapping for any other name reads nothing.
  const sites = mapped.length === 0 ? new Set<string>() : new Set((await env.STORE.read(tx =>
    tx.query<{ asset_id: string }>('SELECT asset_id FROM noticeos.assets'))).map(row => row.asset_id));
  const targets = mapped.filter(target => sites.has(target.asset));
  const fetchImpl = options.fetchImpl ?? fetch;
  const responseCache = options.responseCache === undefined ? caches.default : options.responseCache;
  const tokenCache = options.tokenCache === undefined ? sharedTokenCache : options.tokenCache;
  const zoneChanges = targets.length === 0 || !withDay ? new Map<string, TimeZoneChange[]>() : await timeZoneChangesFor(env.STORE, 'ga4');
  const reads = [...groupGoogleTargetsByAccount(targets).values()].flatMap(accountTargets => {
    // A token is fetched only when some property's reading is due.
    let token: Promise<string> | undefined;
    const accessToken = () => token ??= accessTokenFor(accountTargets[0]!.auth, env.STORE, clock(), fetchImpl, tokenCache);
    const shared = new Map<string, Promise<{ value: LiveWindows; observedAt: string }>>();
    const sharedDays = new Map<string, ReturnType<typeof cachedGa4Read<DayReport>>>();
    return accountTargets.map(async (target): Promise<Ga4RealtimeAsset> => {
      const propertyScope = () => ga4CacheScope({ auth: target.auth, property: target.propertyRef });
      let read = shared.get(target.propertyRef);
      if (!read) {
        read = (async () => {
          const cache = responseCache && { store: env.STORE, cache: responseCache, clock, version: HOSTED_LIVE_READING_VERSION,
            scope: await propertyScope() };
          return cachedGa4Read(cache, 'realtime-wall', clock(), HOSTED_LIVE_READING_TTL_MS, async (previous): Promise<LiveWindows> => {
            const windows = await collectGa4RealtimeWindows(target.propertyRef, await accessToken(), fetchImpl, clock(), clock);
            // Every site of this connection that reads the property keeps the same reading.
            await keepLiveMinutes(env.STORE, accountTargets.filter(other => other.propertyRef === target.propertyRef)
              .map(other => other.asset), target.propertyRef, windows);
            return { ...windows, quota: confirmGa4Quota({ quota: windows.quota, at: windows.minuteAt },
              previous && { quota: previous.quota, at: previous.minuteAt }) };
          }, hostedNextReadAt);
        })();
        shared.set(target.propertyRef, read);
      }
      if (!withDay) {
        try {
          const live = await read;
          return hostedReading(target.asset, live.value, live.observedAt, osTimeZone, clock());
        } catch (error) {
          return errorResult(target.asset, generatedAt, normalizeSignalError(error, 'GA4 realtime request failed.'));
        }
      }
      const changes = zoneChanges.get(target.asset) ?? [];
      const dayKey = JSON.stringify([target.propertyRef, changes]);
      let day = sharedDays.get(dayKey);
      if (!day) {
        day = (async () => {
          const at = clock();
          const cache = responseCache && { store: env.STORE, cache: responseCache, clock,
            version: `${HOSTED_DAY_VERSION}:${dateInTimeZone(at, osTimeZone)}:${osTimeZone}`,
            scope: await ga4CacheScope([await propertyScope(), changes]), whenDue: options.whenDayDue };
          return cachedGa4Read<DayReport>(cache, 'comparison-wall', at, HOSTED_DAY_TTL_MS, async previous => {
            const report = await collectComparison(target.propertyRef, await accessToken(), fetchImpl, clock(), osTimeZone, {
              store: env.STORE, clock,
              previous: previous?.day.sameDayLastWeek
                ? { basis: previous.basis, minutes: previous.day.sameDayLastWeek, hasRows: previous.lastWeekHasRows } : null,
            }, changes);
            const quotaAt = clock();
            return { ...report, quotaAt, quota: confirmGa4Quota({ quota: report.quota, at: quotaAt },
              previous?.quotaAt === undefined ? null : { quota: previous.quota, at: previous.quotaAt }) };
          }, hostedDayRefreshAt, true);
        })();
        sharedDays.set(dayKey, day);
      }
      const [live, today] = await Promise.allSettled([read, day]);
      if (live.status === 'rejected') return errorResult(target.asset, generatedAt, normalizeSignalError(live.reason, 'GA4 realtime request failed.'));
      // A refused refresh leaves the last report read today, which the live
      // minutes keep filling. Without one the reading still stands, and the
      // Wall shows the reported daily figure in place of the chart.
      let realtimeDay: Ga4RealtimeDay | undefined;
      if (today.status === 'fulfilled') {
        const report = today.value.value.day;
        const kept = await readLiveMinutes(env.STORE, target.asset, target.propertyRef,
          Date.parse(report.startAt), Date.parse(report.endAt), clock()).catch((error: unknown) => {
          logLiveMinutes('ga4_live_minutes_unread', target.propertyRef, error);
          return [];
        });
        realtimeDay = liveDay(today.value, live.value.value, kept);
      }
      return hostedReading(target.asset, live.value.value, live.value.observedAt, osTimeZone, clock(), realtimeDay);
    });
  });
  return { generatedAt, assets: await Promise.all(reads) };
}

/**
 * A customer server's background read: every site's live 30 minutes, through
 * the Wall's own cache and lease, so the readings the Today chart fills
 * today's line with keep coming while no Wall is open. A server that was off
 * read nothing for that time, and the chart leaves it out rather than drawing
 * zeros. Readings older than two days are deleted whether or not any site was
 * read. Another read of the same property already under way is not a failure:
 * that read keeps its own minutes.
 */
export async function runHostedLiveTraffic(env: IngestEnv, options: Ga4RealtimeOptions = {}):
  Promise<{ operation: 'ga4-realtime'; attempted: number; succeeded: number; failed: number; swept: number }> {
  const clock = options.clock ?? (options.nowMs === undefined ? Date.now : () => options.nowMs!);
  const { assets } = workspaceProfile(env) === 'hosted' ? await readLiveGa4Realtime(env, options, false) : { assets: [] };
  const failed = assets.filter(asset => asset.status === 'error' && asset.errorCode !== 'ga4_read_in_progress').length;
  const swept = await sweepLiveMinutes(env.STORE, clock());
  return { operation: 'ga4-realtime', attempted: assets.length, succeeded: assets.filter(asset => asset.status === 'success').length, failed, swept };
}

/** Keeps a live read's minutes for the Today chart. A refused save leaves the
 * live count standing: the next read covers the same minutes again. */
async function keepLiveMinutes(store: IngestEnv['STORE'], assets: string[], property: string, windows: LiveWindows): Promise<void> {
  if (windows.minutes === null) return;
  try {
    await saveLiveMinutes(store, assets, property, { observedAtMs: windows.minuteAt, minutes: liveMinutes(windows.minutes, windows.minuteAt) });
  } catch (error) {
    logLiveMinutes('ga4_live_minutes_unsaved', property, error);
  }
}

function logLiveMinutes(event: string, propertyRef: string, error: unknown): void {
  console.warn(JSON.stringify({ event, propertyRef, code: normalizeSignalError(error, 'Live minutes unavailable.').code }));
}

/**
 * Google's processed minutes for today and the same weekday last week, with
 * live minutes laid under the newest ones Google has not processed yet, as
 * the Mac lays its stored readings under the same report: first the readings
 * this server kept, then the live window now. The minute a read was taken in
 * was still running, so it is left out.
 */
function liveDay(read: { value: DayReport; observedAt: string; refused?: string }, windows: LiveWindows, kept: readonly LiveMinutes[]): Ga4RealtimeDay {
  const report = read.value.day;
  const readings = windows.minutes === null ? kept
    : [...kept, { observedAtMs: windows.minuteAt, minutes: liveMinutes(windows.minutes, windows.minuteAt) }];
  const live = layLiveMinutes(Array<number | null>(report.minutes.length).fill(null), Date.parse(report.startAt), readings);
  const minutes = report.minutes.map((value, index) => value ?? live[index]!);
  return { ...report, minutes, comparisonObservedAt: read.observedAt, comparisonError: read.refused ?? null };
}

function hostedReading(asset: string, windows: LiveWindows, observedAt: string, timeZone: string, nowMs: number, realtimeDay?: Ga4RealtimeDay): Ga4RealtimeAsset {
  return {
    ...(realtimeDay ? { realtimeDay } : {}),
    asset,
    status: 'success',
    activeUsers5m: windows.activeUsers5m,
    activeUsers30m: windows.activeUsers30m,
    // GA4's own last 30 minutes, placed on the clock as of this answer: a
    // minute after the read is one it did not cover, never a zero.
    activeUsersByMinute: windows.minutes === null ? null
      : ga4MinuteBuckets(windows.minutes, windows.minuteAt, Math.max(windows.minuteAt, nowMs)),
    // Today's chart is `realtimeDay`, as at home; hourly buckets are not read here.
    hourlyActiveUsers: null,
    hourlyErrorCode: 'ga4_realtime_history',
    hourlyObservedAt: observedAt,
    quota: windows.quota === null ? null : { realtime: windows.quota, core: null },
    observedAt,
    nextAttemptAt: new Date(hostedNextReadAt(Date.parse(observedAt), windows)).toISOString(),
    timeZone,
    errorCode: null,
  };
}

async function accessTokenFor(
  auth: GoogleAuth,
  store: IngestEnv['STORE'],
  nowMs: number,
  fetchImpl: typeof fetch,
  tokenCache: Map<string, TokenEntry> | null,
): Promise<string> {
  // Keyed on the credential rather than the account label: a rotated key or a
  // re-granted sign-in must never be served the token minted for its predecessor.
  const cacheKey = await ga4CacheScope([
    store.where, await store.workspaceId(), googleAuthCacheKey(auth, GOOGLE_SCOPES.ga4),
  ]);
  const cached = tokenCache?.get(cacheKey);
  if (cached && cached.validUntil > nowMs) return cached.accessToken;
  tokenCache?.delete(cacheKey);

  const accessToken = await googleAccessToken(auth, GOOGLE_SCOPES.ga4, nowMs, fetchImpl);
  // A customer server holds a token for each workspace whose Wall is open,
  // and a replaced sign-in leaves its old one behind: the oldest goes first.
  if (tokenCache && tokenCache.size >= TOKEN_CACHE_LIMIT) tokenCache.delete(tokenCache.keys().next().value!);
  tokenCache?.set(cacheKey, {
    accessToken,
    // Google issues a one-hour token; fifty minutes keeps clock skew from
    // putting an expired one on the hot path.
    validUntil: nowMs + TOKEN_REUSE_MS,
  });
  return accessToken;
}

export async function collectGa4Realtime(
  propertyId: string,
  accessToken: string,
  fetchImpl: typeof fetch,
  nowMs: number,
  _osTimeZone: string,
  cache: Ga4ReadCache | null = null,
  observe?: (value: { capability: string; observedAt: string; ok: boolean; code?: string; nextAttemptAt?: string }) => Promise<void>,
  clock: () => number = cache?.clock ?? (() => nowMs),
): Promise<Omit<Extract<Ga4RealtimeAsset, { status: 'success' }>, 'asset' | 'status' | 'errorCode' | 'timeZone'>> {
  try {
    const read = await cachedGa4Read(cache && { ...cache, version: LIVE_READING_VERSION }, 'realtime', nowMs, LIVE_READING_TTL_MS,
      () => collectGa4RealtimeWindows(propertyId, accessToken, fetchImpl, clock(), clock), nextRealtimeMinute);
    if (observe) await observe({ capability: 'ga4-realtime', observedAt: read.observedAt, ok: true });
    const windows = read.value;
    return {
      activeUsers5m: windows.activeUsers5m,
      activeUsers30m: windows.activeUsers30m,
      // Anchor retained minutes to the provider read, never to a later cache hit.
      activeUsersByMinute: windows.minutes === null || Math.floor(windows.minuteAt / 60_000) !== Math.floor(Date.parse(read.observedAt) / 60_000) ? null : ga4MinuteBuckets(windows.minutes, Date.parse(read.observedAt), Date.parse(read.observedAt)),
      observedAt: read.observedAt,
      hourlyActiveUsers: null,
      hourlyErrorCode: 'ga4_realtime_history',
      hourlyObservedAt: read.observedAt,
      quota: windows.quota === null ? null : { realtime: windows.quota, core: null },
    };
  } catch (error) {
    const normalized = normalizeSignalError(error, 'Traffic unavailable');
    if (observe && normalized.code !== 'ga4_read_in_progress') await observe({
      capability: 'ga4-realtime', ok: false, code: normalized.code,
      observedAt: error instanceof Ga4ReadError ? error.observedAt : new Date(nowMs).toISOString(),
      ...(error instanceof Ga4ReadError ? { nextAttemptAt: error.nextAttemptAt } : {}),
    });
    throw error;
  }
}

/** The per-minute rows' dimension: "00" is the minute the reading is taken in,
 * "29" the oldest of GA4's standard 30. */
const MINUTES_AGO_PATTERN = /^\d{2}$/;
const METRIC_COUNT_PATTERN = /^\d+$/;

async function runRealtimeReport(
  propertyId: string,
  accessToken: string,
  fetchImpl: typeof fetch,
  request: Record<string, unknown>,
  nowMs: number,
  clock: () => number,
): Promise<Record<string, unknown> | null> {
  const response = await fetchImpl(
    `https://analyticsdata.googleapis.com/v1beta/properties/${encodeURIComponent(propertyId)}:runRealtimeReport`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ...request, returnPropertyQuota: true }),
      signal: AbortSignal.timeout(GA4_REPORT_TIMEOUT_MS),
    },
  );
  const body = await responseJson(response);
  if (!response.ok) throw ga4ReadFailure('ga4_realtime', response, body, nowMs, clock());
  return asRecord(body);
}

/**
 * One live reading: the windows and the per-minute rows, asked for together so
 * the figure and the pulse describe the same moment. The windows are the
 * reading; the minutes only add the pulse, so a failed or malformed per-minute
 * answer is refused and logged and the reading stands without a pulse.
 */
async function collectGa4RealtimeWindows(
  propertyId: string,
  accessToken: string,
  fetchImpl: typeof fetch,
  nowMs: number,
  clock: () => number = () => nowMs,
): Promise<{
  activeUsers5m: number;
  activeUsers30m: number;
  minutes: Ga4MinuteRow[] | null;
  minuteAt: number;
  quota: Ga4PropertyQuota | null;
}> {
  const [windowsRead, minutesRead] = await Promise.allSettled([
    runRealtimeReport(propertyId, accessToken, fetchImpl, {
      metrics: [{ name: 'activeUsers' }],
      minuteRanges: [
        {
          name: LAST_5_MINUTES,
          startMinutesAgo: 4,
          endMinutesAgo: 0,
        },
        {
          name: LAST_30_MINUTES,
          startMinutesAgo: 29,
          endMinutesAgo: 0,
        },
      ],
    }, nowMs, clock),
    // No minute range: GA4's default is the last 30 minutes, and a single
    // unnamed range adds no `dateRange` column to parse around.
    runRealtimeReport(propertyId, accessToken, fetchImpl, {
      dimensions: [{ name: 'minutesAgo' }],
      metrics: [{ name: 'activeUsers' }],
    }, nowMs, clock),
  ]);
  if (windowsRead.status === 'rejected') throw windowsRead.reason;
  const record = windowsRead.value;
  const dimensionHeaders = arrayField(record, 'dimensionHeaders');
  const metricHeaders = arrayField(record, 'metricHeaders');
  if (
    dimensionHeaders.length !== 1 ||
    stringField(asRecord(dimensionHeaders[0]), 'name') !== 'dateRange' ||
    metricHeaders.length !== 1 ||
    stringField(asRecord(metricHeaders[0]), 'name') !== 'activeUsers'
  ) {
    throw new SignalError(
      'ga4_realtime_invalid_response',
      'GA4 returned unexpected realtime report headers.',
    );
  }

  const values = new Map<string, number>([
    [LAST_5_MINUTES, 0],
    [LAST_30_MINUTES, 0],
  ]);
  const seen = new Set<string>();
  for (const rowValue of arrayField(record, 'rows')) {
    const row = asRecord(rowValue);
    const range = stringField(
      asRecord(arrayField(row, 'dimensionValues')[0]),
      'value',
    );
    const rawValue = stringField(
      asRecord(arrayField(row, 'metricValues')[0]),
      'value',
    );
    const value = Number(rawValue);
    if (
      !range ||
      !values.has(range) ||
      seen.has(range) ||
      rawValue === null || !METRIC_COUNT_PATTERN.test(rawValue) || !Number.isSafeInteger(value) ||
      value < 0
    ) {
      throw new SignalError(
        'ga4_realtime_invalid_response',
        'GA4 returned a malformed realtime report row.',
      );
    }
    values.set(range, value);
    seen.add(range);
  }

  let minutes: Ga4MinuteRow[] | null = null;
  if (minutesRead.status === 'fulfilled') {
    try {
      if (Math.floor(clock() / 60_000) !== Math.floor(nowMs / 60_000)) throw new SignalError('ga4_minute_boundary', 'The realtime read crossed a minute boundary.');
      minutes = parseGa4MinuteRows(minutesRead.value);
    } catch (error) {
      logMinutesRefused(propertyId, error);
    }
  } else {
    logMinutesRefused(propertyId, minutesRead.reason);
  }

  return {
    activeUsers5m: values.get(LAST_5_MINUTES)!,
    activeUsers30m: values.get(LAST_30_MINUTES)!,
    minutes,
    minuteAt: nowMs,
    quota: combineGa4Quota(
      parseGa4PropertyQuota(record),
      minutesRead.status === 'fulfilled' ? parseGa4PropertyQuota(minutesRead.value) : undefined,
    ),
  };
}

function logMinutesRefused(propertyId: string, error: unknown): void {
  const normalized = normalizeSignalError(error, 'GA4 per-minute realtime read failed.');
  console.warn(JSON.stringify({ event: 'ga4_minutes_refused', propertyRef: propertyId, code: normalized.code }));
}

/**
 * GA4's per-minute realtime rows, parsed as strictly as the windows are.
 * A malformed row refuses the whole pulse, under a code naming the check: a
 * pulse with a guessed bar is worse than none. A well-formed row older than
 * the pulse's minutes draws no bar, so it is left out rather than refused.
 */
export function parseGa4MinuteRows(record: Record<string, unknown> | null): Ga4MinuteRow[] {
  const dimensionHeaders = arrayField(record, 'dimensionHeaders');
  const metricHeaders = arrayField(record, 'metricHeaders');
  if (
    dimensionHeaders.length !== 1 ||
    stringField(asRecord(dimensionHeaders[0]), 'name') !== 'minutesAgo' ||
    metricHeaders.length !== 1 ||
    stringField(asRecord(metricHeaders[0]), 'name') !== 'activeUsers'
  ) {
    throw new SignalError(
      'ga4_minutes_malformed_headers',
      'GA4 returned unexpected per-minute report headers.',
    );
  }
  const malformed = (check: string) => new SignalError(`ga4_minutes_malformed_${check}`, 'GA4 returned a malformed per-minute report row.');
  const rows = new Map<number, number>();
  for (const rowValue of arrayField(record, 'rows')) {
    const row = asRecord(rowValue);
    const dimensions = arrayField(row, 'dimensionValues');
    const metrics = arrayField(row, 'metricValues');
    const minute = stringField(asRecord(dimensions[0]), 'value');
    const rawValue = stringField(asRecord(metrics[0]), 'value');
    if (dimensions.length !== 1 || metrics.length !== 1) throw malformed('row');
    if (minute === null || !MINUTES_AGO_PATTERN.test(minute)) throw malformed('minute');
    if (rawValue === null || !METRIC_COUNT_PATTERN.test(rawValue) || !Number.isSafeInteger(Number(rawValue))) throw malformed('count');
    const minutesAgo = Number(minute);
    if (rows.has(minutesAgo)) throw malformed('duplicate_minute');
    if (minutesAgo >= GA4_PULSE_MINUTES) continue;
    rows.set(minutesAgo, Number(rawValue));
  }
  return [...rows.entries()]
    .sort(([a], [b]) => a - b)
    .map(([minutesAgo, activeUsers]) => ({ minutesAgo, activeUsers }));
}

function errorResult(
  asset: string,
  observedAt: string,
  error: SignalError,
): Ga4RealtimeAsset {
  return {
    asset,
    status: 'error',
    activeUsers5m: null,
    activeUsers30m: null,
    hourlyActiveUsers: null,
    observedAt: error instanceof Ga4ReadError ? error.observedAt : observedAt,
    errorCode: error.code,
    ...(error instanceof Ga4ReadError ? { nextAttemptAt: error.nextAttemptAt, ...(error.rateLimit ? { rateLimit: error.rateLimit } : {}) } : {}),
  };
}
