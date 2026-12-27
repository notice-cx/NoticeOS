import { tryHealthConnection } from './integration-health-context.js';
import { beginCollection, collectionMonitoring } from './collection-attempt.js';
// GA4 + Google Search Console collectors. The credential map is
// account-centric: one service-account key can serve several properties, and
// a token is minted once per account + scope. An account entry that names no
// `service_account_b64` authenticates with the operator's sign-in instead, and
// every token goes through `google-auth.ts`. A property saved on an asset's
// Sources tab (the register, `lane-mapping.ts`) beats the credential blob's
// own `properties` map, and `parseGoogleTargets` stops reading the blob's
// property ids on a lane where the register answers for every asset the blob
// names; the blob always keeps the routing and each entry's `time_zone`.

import {
  OS_TIME_ZONE,
  GA4_REPORTED_DAY_SUFFIX,
  INTEGRATION_CADENCE_HOURS,
  type CredentialSource,
  type CredentialStoreState,
  integrationProvider,
  providerReportingTimeZone,
} from '@noticeos/contract';
import { workspaceProfile } from '../../../scripts/product-env.mjs';
import {
  recordCredentialOutcome,
  resolveCredential as resolveStoredCredential,
  sourcedCredentialRef,
  usesLegacyCredentialBindings,
} from './credentials.js';
import { countOf, failureWords } from './integration-health-store.js';
import {
  type GoogleAuth,
  type GoogleOAuthGrant,
  GOOGLE_OAUTH_REVOKED_CODE,
  GOOGLE_OAUTH_REVOKED_MESSAGE,
  GOOGLE_SCOPES,
  decodeServiceAccount,
  googleAccessToken,
  googleAuthCacheKey,
  googleGrantHint,
  isGoogleAuthExpiry,
  providerError,
  responseJson,
} from './google-auth.js';
import { resolveGoogleCredential } from './google-oauth.js';
import { type ConfigSourceMap, configSourceLine } from './config-store.js';
import {
  EGRESS_DOWN_CODE,
  EGRESS_NOT_ASKED,
  EgressGate,
  type EgressRunOutcome,
  egressExplains,
  watchTransport,
} from './egress.js';
import {
  type LaneMappingSource,
  type LaneRegister,
  credentialPropertyMapNeeded,
  credentialPropertyMapUse,
  laneDeclined,
  mappingSourceTally,
  registerMappedAssets,
  resolveLaneRef,
} from './lane-mapping.js';
import {
  GA4_QUOTA_EXHAUSTED_CODE,
  isQuotaExhausted,
  parseGa4CoreQuota,
  recordGa4Quota,
} from './ga4-quota.js';
import { javascriptInstant, type WorkspaceStore } from '@noticeos/postgres';
import { GA4_CORE_BACKOFF_CODE, Ga4CoreDeferred, ga4CoreCooldown, readGa4CoreReport } from './ga4-core.js';
import { dateInTimeZone, shiftCalendarDate } from './time-zone.js';
import {
  previousTimeZone,
  recordTimeZoneChange,
} from './time-zone-change.js';
import {
  normalizeSignalError,
  recordSignalFailure,
  recordSignalSuccess,
  LIVE_SIGNAL_WINDOW_DAYS,
  SignalError,
  type SignalDateWindow,
  type SignalObservation,
  type SignalProviderResult,
  type SignalTarget,
} from './signal-store.js';
import { arrayField, asRecord, stringField, utcDay } from './shared.js';
import { withoutArchived } from './asset-registry.js';
import { isolateState } from './isolate-state.js';

const REQUEST_TIMEOUT_MS = 20_000;
const GOOGLE_REFRESH_INTERVAL_MS = INTEGRATION_CADENCE_HOURS.googleSignals * 3_600_000;
const GA4_TRIAL_TIMEOUT_MS = 40_000;
const GA4_TRIAL_HOURS = 6;
const GOOGLE_RECENT_DAYS = 7;
const GOOGLE_RECONCILE_DAYS = 7;

declare global {
  interface IngestEnv {
    /** Set by the mounted local development app. */
    GA4_DEADLINE_TRIAL_START?: string;
  }
}

async function ga4DeadlineTrial({ GA4_DEADLINE_TRIAL_START: start, STORE: store }: IngestEnv, now: number) {
  const firstHour = Date.parse(start ?? '');
  if (!Number.isFinite(firstHour) || new Date(firstHour).toISOString() !== start || firstHour % GOOGLE_REFRESH_INTERVAL_MS !== 0 || now < firstHour) return null;
  const end = firstHour + GA4_TRIAL_HOURS * GOOGLE_REFRESH_INTERVAL_MS;
  const savedRunPrefix = `ga4-deadline-${firstHour}-`;
  if (now < end) {
    console.info(JSON.stringify({ event: 'ga4_deadline_trial', start, hour: 1 + Math.floor((now - firstHour) / GOOGLE_REFRESH_INTERVAL_MS), timeoutMs: GA4_TRIAL_TIMEOUT_MS }));
    return { measuring: true, savedRunPrefix };
  }
  // Only successfully stored reports saved by the extra time count. Require
  // two different hourly firings so a single slow period cannot keep 40s.
  try {
    const [result] = await store.read(tx => tx.query<{ saved_hours: number }>(
      `SELECT count(DISTINCT date_trunc('hour', started_at AT TIME ZONE 'UTC'))::int AS saved_hours
         FROM noticeos.signal_runs
        WHERE integration = 'ga4' AND status = 'success' AND started_at >= $1::timestamptz
          AND started_at < $2::timestamptz AND starts_with(run_id, $3)`,
      [new Date(firstHour), new Date(end), savedRunPrefix]));
    const savedHours = result?.saved_hours ?? 0;
    const keep = savedHours >= 2;
    console.info(JSON.stringify({ event: 'ga4_deadline_trial_result', start, savedHours, timeoutMs: keep ? GA4_TRIAL_TIMEOUT_MS : REQUEST_TIMEOUT_MS }));
    return keep ? { measuring: false, savedRunPrefix } : null;
  } catch {
    return null;
  }
}
/**
 * The day boundary assumed for a GA4 property whose config entry names no
 * `time_zone`, when the caller has not resolved the saved one: the operator's
 * configured clock, never a literal zone. A guess is announced once per pull
 * (`assumedTimeZoneEvent`); the provider's `metadata.timeZone` is watched
 * separately for the day a property's real boundary moves. Lanes that resolve
 * the store pass its saved zone as `assumedTimeZone`; this is the fallback.
 */
const DEFAULT_GA4_TIME_ZONE = OS_TIME_ZONE;
/**
 * Search Console's day boundary: a real constant, because Google documents
 * every property as reporting in Pacific Time. Declared once, in the provider
 * catalog.
 */
const GSC_TIME_ZONE: string = requiredReportingTimeZone('gsc');

function requiredReportingTimeZone(lane: string): string {
  const zone = providerReportingTimeZone(lane);
  if (zone === null) throw new Error(`the provider catalog declares no reporting time zone for ${lane}`);
  return zone;
}

export type GoogleIntegrationId = 'ga4' | 'gsc';

export interface GooglePropertyTarget extends SignalTarget {
  account: string;
  asset: string;
  integration: GoogleIntegrationId;
  propertyRef: string;
  /** GA4's reporting day boundary. GSC is always queried in documented PT. */
  timeZone: string;
  /** True when `timeZone` is the OS clock standing in for a config entry that
   * named none. Kept on the target so the pull can announce it once. */
  timeZoneAssumed: boolean;
  /** The account entry's own service-account key, or the operator's sign-in. */
  auth: GoogleAuth;
  /** The asset's own register entry, or the credential blob's legacy property map. */
  mappingSource: LaneMappingSource;
}

export interface GoogleSignalOutcome {
  asset: string;
  integration: GoogleIntegrationId;
  status: 'success' | 'error';
  providerRows: number;
  observationCount: number;
  errorCode: string | null;
  /** Which mapping this attempt ran on. */
  mappingSource: LaneMappingSource;
  /** The collection failed because the OS's own uplink was down. Still a
   * failure, but no `signal_runs` row and no Health observation accuses the
   * property or Google; the run's one `os-egress-down` flag carries the fact. */
  egressDown?: true;
}

export interface GoogleSignalsResult {
  attempted: number;
  succeeded: number;
  failed: number;
  outcomes: GoogleSignalOutcome[];
  deferred: { asset: string; reason: 'not-due' | typeof GA4_CORE_BACKOFF_CODE; nextAttemptAt?: string }[];
  /** What the run's egress gate concluded — see {@link EgressRunOutcome}. */
  egress: EgressRunOutcome;
}

export interface GoogleSignalsOptions {
  nowMs?: number;
  fetchImpl?: typeof fetch;
  rawConfig?: string;
  /** Override the compiled-in config/integrations.json mapping (tests). */
  laneRegister?: LaneRegister;
  /** Where this run's config came from, per file; reported on the completion line. */
  configSources?: ConfigSourceMap;
  /** The operator's saved clock, assumed for a GA4 property that states no
   * zone of its own. Absent: the zone compiled into this Worker. */
  osTimeZone?: string;
  /** Override the run's egress gate (tests control the verdict TTL). */
  egress?: EgressGate;
  /** Collect only these assets. Narrower than the schedule, never wider. */
  assets?: readonly string[];
  /** Routine firings can reuse stored history. A manual read collects the full window. */
  scheduled?: boolean;
}

type GoogleCredentialResolver = (binding: string) => string | undefined;

export async function runGoogleSignals(
  env: IngestEnv,
  options: GoogleSignalsOptions = {},
): Promise<GoogleSignalsResult> {
  const nowMs = options.nowMs ?? Date.now();
  const recordReportedDay = workspaceProfile(env) === 'hosted';
  const clock = options.nowMs === undefined ? Date.now : () => nowMs;
  const fetchImpl = options.fetchImpl ?? fetch;
  // One gate per run, asked only when a Google call came back with no status
  // at all; otherwise one dead token mint writes a `request_failed` row per
  // property. The gate's beacons use the raw fetcher.
  const gate = options.egress ?? new EgressGate(env, { lane: 'google-signals', fetchImpl, at: new Date(nowMs).toISOString() });
  const transport = watchTransport(fetchImpl);
  const googleFetch = transport.fetch;
  // A caller that handed us the raw config is a test: the source is `env`.
  const resolved = await resolveGoogleCredential(env);
  const health = await tryHealthConnection(env, 'google', resolved.credential, [resolved.oauth?.clientId ?? '', resolved.oauth?.clientSecret ?? '']);
  const monitoring = beginCollection(env.STORE, health);
  const source: CredentialSource =
    options.rawConfig === undefined ? resolved.source : 'env';
  const accounts = options.rawConfig ?? resolved.accounts;

  // A property its Data sources row declines (Not using), or an archived
  // site's, is not asked for.
  const targets = await withoutArchived(env.STORE, googleTargets(
    { accounts, oauth: resolved.oauth, connected: resolved.connected },
    source,
    googleCredentialResolver(env),
    options.laneRegister,
    options.osTimeZone,
  ).filter((target) => !laneDeclined(target.asset, target.integration, options.laneRegister)
    && (options.assets === undefined || options.assets.includes(target.asset))), (target) => target.asset);

  // Signed in with nothing mapped anywhere, or not connected at all, is a state
  // to report, not a config error: throwing `config_missing` would put a red
  // lane on a card the operator just connected.
  if (targets.length === 0 && accounts === undefined) {
    console.log(JSON.stringify({
      event: resolved.oauth === null ? 'google_signals_not_connected' : 'google_signals_no_properties_mapped',
    }));
    // Nothing was asked of anyone, so there is no verdict to file either way.
    return { attempted: 0, succeeded: 0, failed: 0, outcomes: [], deferred: [], egress: EGRESS_NOT_ASKED };
  }

  // One line per pull naming the properties whose day boundary was assumed. A
  // wrong assumption shifts which events land on which day, which reads as a
  // chart a few hours out of step. Said here rather than in
  // `parseGoogleTargets`, which runs on every 30-second realtime read.
  const assumed = assumedTimeZoneEvent(targets);
  if (assumed) console.warn(JSON.stringify(assumed));

  const outcomes: GoogleSignalOutcome[] = [];
  const deferred: GoogleSignalsResult['deferred'] = [];
  let deadlineTrial: ReturnType<typeof ga4DeadlineTrial> | undefined;
  const deferQuota = (target: GooglePropertyTarget, nextAttemptAt: string) => {
    deferred.push({ asset: target.asset, reason: GA4_CORE_BACKOFF_CODE, nextAttemptAt });
  };

  for (const [account, accountTargets] of groupGoogleTargetsByAccount(targets)) {
    const auth = accountTargets[0]!.auth;
    for (const integration of ['ga4', 'gsc'] as const) {
      const scopedTargets: { target: GooglePropertyTarget; window: SignalDateWindow }[] = [];
      for (const target of accountTargets) {
        if (target.integration !== integration) continue;
        let window = collectionWindow(target, nowMs);
        if (integration === 'ga4') {
          const cooling = await ga4CoreCooldown(env.STORE, target.propertyRef, clock());
          if (cooling) { deferQuota(target, cooling); continue; }
        }
        if (options.scheduled) {
          const due = await scheduledGoogleWindow(env.STORE, target, window, nowMs, health?.changedAt ?? null);
          if (!due) {
            deferred.push({ asset: target.asset, reason: 'not-due' });
            continue;
          }
          window = due;
        }
        scopedTargets.push({ target, window });
      }
      if (scopedTargets.length === 0) continue;
      const trial = integration === 'ga4' && options.scheduled
        ? await (deadlineTrial ??= ga4DeadlineTrial(env, nowMs))
        : null;

      let accessToken: string;
      try {
        accessToken = await googleAccessToken(
          auth,
          GOOGLE_SCOPES[integration],
          nowMs,
          googleFetch,
        );
      } catch (error) {
        // When the uplink is what failed, no property was measured and none is blamed.
        if (await egressExplains(gate, transport, error)) {
          for (const { target } of scopedTargets) outcomes.push(unmeasuredOutcome(gate, target));
          continue;
        }
        const normalized = normalizeSignalError(error, 'Google request failed.');
        for (const { target, window } of scopedTargets) {
          await recordSignalFailure(env, target, window, nowMs, normalized, monitoring);
          outcomes.push(errorOutcome(target, normalized));
        }
        continue;
      }

      for (const { target, window } of scopedTargets) {
        const startedAt = new Date(options.scheduled ? clock() : Date.now()).toISOString();
        try {
          const result = await withFreshTokenOnce(
            auth,
            GOOGLE_SCOPES[integration],
            accessToken,
            nowMs,
            googleFetch,
            (token) => integration === 'ga4'
              ? collectGa4(env.STORE, target.propertyRef, window, token, googleFetch, clock,
                trial ? GA4_TRIAL_TIMEOUT_MS : REQUEST_TIMEOUT_MS, recordReportedDay)
              : collectGsc(target.propertyRef, window, token, googleFetch),
            (token) => {
              // The whole account shares the token, so a refresh earned by one
              // property is spent by the rest of the loop.
              accessToken = token;
            },
          );

          // Read the previous timezone before writing this run, or this run
          // becomes its own predecessor and no change is ever visible.
          const priorTimeZone = result.timeZone
            ? await previousTimeZone(env.STORE, target.asset, integration, target.propertyRef)
            : null;

          const trialRunId = trial?.measuring && 'elapsedMs' in result && typeof result.elapsedMs === 'number' && result.elapsedMs > REQUEST_TIMEOUT_MS
            ? `${trial.savedRunPrefix}${crypto.randomUUID()}` : undefined;
          const reportedDay = 'reportedDay' in result ? result.reportedDay : null;
          const runId = reportedDay ? `${trialRunId ?? crypto.randomUUID()}${GA4_REPORTED_DAY_SUFFIX}${reportedDay}` : trialRunId;
          await recordSignalSuccess(env, target, window, startedAt, result, monitoring, runId);

          // A reporting timezone change means the property's day changed shape
          // and the provider does not reprocess what it already bucketed.
          // Recorded on the timeline; the collection must not fail over it.
          if (
            result.timeZone &&
            priorTimeZone &&
            priorTimeZone !== result.timeZone
          ) {
            try {
              await recordTimeZoneChange(env, {
                asset: target.asset,
                integration,
                from: priorTimeZone,
                to: result.timeZone,
                // The first day collected under the new boundary.
                effectiveOn: window.end,
              });
            } catch {
              // Never fail a collection over its own bookkeeping; the annotation's
              // identity makes the next run's filing a duplicate.
            }
          }
          if (integration === 'ga4') {
            await recordGa4Quota(env, {
              asset: target.asset,
              lane: 'google-signals',
              propertyRef: target.propertyRef,
              quota: result.quota ?? null,
              at: new Date(nowMs).toISOString(),
            });
          }
          outcomes.push({
            asset: target.asset,
            integration,
            status: 'success',
            providerRows: result.providerRows,
            observationCount: result.observations.length,
            errorCode: null,
            mappingSource: target.mappingSource,
          });
        } catch (error) {
          if (error instanceof Ga4CoreDeferred) { deferQuota(target, error.nextAttemptAt); continue; }
          // The uplink can also die mid-run, after the token was minted.
          if (await egressExplains(gate, transport, error)) {
            outcomes.push(unmeasuredOutcome(gate, target));
            continue;
          }
          const normalized = normalizeSignalError(error, 'Google request failed.');
          await recordSignalFailure(env, target, window, Date.parse(startedAt), normalized, monitoring);
          outcomes.push(errorOutcome(target, normalized));
        }
      }
    }

    console.log(
      JSON.stringify({
        event: 'google_signals_account_complete',
        account,
        attempted: outcomes.filter((outcome) =>
          accountTargets.some(
            (target) =>
              target.asset === outcome.asset && target.integration === outcome.integration,
          ),
        ).length,
      }),
    );
  }

  const result = {
    attempted: outcomes.length,
    succeeded: outcomes.filter((outcome) => outcome.status === 'success').length,
    failed: outcomes.filter((outcome) => outcome.status === 'error').length,
    outcomes,
    deferred,
  };
  // One `os-egress-down` fact for the whole run, or the retraction of one an
  // earlier run left open.
  const deferredAssets = new Set(deferred.map(entry => entry.asset));
  const egress = await gate.finalize({
    covers: (asset) => !deferredAssets.has(asset) && (options.assets === undefined || options.assets.includes(asset)),
  });
  // What this run actually measured: a collection the uplink swallowed may not
  // stamp the credential or the property.
  const measured = outcomes.filter((outcome) => !outcome.egressDown);
  // One stamp per pull on the credential, not per property: a property-level
  // failure is the property's story, and a run swallowed whole stamps nothing.
  if (source === 'store' && measured.length > 0) {
    const firstError = measured.find((outcome) => outcome.status === 'error');
    // A revoked grant gets its own sentence: it is a statement about the
    // credential, nothing about any property is wrong, and the column has to
    // say what to do rather than name an enum.
    const revoked = measured.every(
      (outcome) =>
        outcome.status !== 'error' || outcome.errorCode === GOOGLE_OAUTH_REVOKED_CODE,
    );
    // Any other failure is one line: the words a site row uses, then how many
    // properties; never the code, which each property's own run keeps.
    const failed = measured.filter((outcome) => outcome.status === 'error');
    await recordCredentialOutcome(env, 'google', {
      ok: result.succeeded > 0,
      error:
        result.succeeded > 0
          ? null
          : revoked && firstError?.errorCode === GOOGLE_OAUTH_REVOKED_CODE
            ? GOOGLE_OAUTH_REVOKED_MESSAGE
            : [
                ...failureWords(failed.map((outcome) => outcome.errorCode)),
                countOf(failed.length, measured.length, 'property', 'properties'),
              ].join(' · '),
    });
  }
  console.log(
    JSON.stringify({
      event: 'google_signals_complete',
      attempted: result.attempted,
      succeeded: result.succeeded,
      failed: result.failed,
      deferred,
      // `store` means this run read the document an operator saved; `file` the
      // copy compiled into this Worker.
      ...configSourceLine(options.configSources, ['config/integrations.json']),
      // No property ids here: the per-property value is `signal_runs.property_ref`.
      mappingSources: mappingSourceTally(
        outcomes.map((outcome) => outcome.mappingSource),
      ),
      // Provider failures only: an unmeasured collection is never listed as Google's.
      errors: measured
        .filter((outcome) => outcome.status === 'error')
        .map(({ asset, integration, errorCode }) => ({ asset, integration, errorCode })),
      unmeasured: outcomes.length - measured.length,
    }),
  );
  return { ...result, egress, ...collectionMonitoring(monitoring) };
}

/**
 * A collection the dead uplink swallowed: noted on the gate and nowhere else.
 */
function unmeasuredOutcome(gate: EgressGate, target: GooglePropertyTarget): GoogleSignalOutcome {
  gate.recordUnmeasured(target.asset);
  return {
    asset: target.asset,
    integration: target.integration,
    status: 'error',
    providerRows: 0,
    observationCount: 0,
    errorCode: EGRESS_DOWN_CODE,
    mappingSource: target.mappingSource,
    egressDown: true,
  };
}

/**
 * Run one provider call, and on a 401 get a fresh token and run it once more.
 * Once, not a loop: a token that expired between minting and using, or an
 * access token invalidated early, is fixed by the second attempt; anything that
 * answers 401 twice is a credential problem. A revoked grant raises
 * `google_oauth_revoked` rather than an HTTP failure, so it propagates as itself.
 */
async function withFreshTokenOnce<T>(
  auth: GoogleAuth,
  scope: string,
  token: string,
  nowMs: number,
  fetchImpl: typeof fetch,
  run: (token: string) => Promise<T>,
  onRefresh: (token: string) => void,
): Promise<T> {
  try {
    return await run(token);
  } catch (error) {
    if (!isGoogleAuthExpiry(error)) throw error;
    const fresh = await googleAccessToken(auth, scope, nowMs, fetchImpl);
    onRefresh(fresh);
    return run(fresh);
  }
}

export interface AssumedTimeZoneEvent {
  event: 'ga4_time_zone_assumed';
  /** The zone that stood in — `config/constants.json` `os_time_zone`. */
  timeZone: string;
  /** The GA4 properties it stood in for, in config order. */
  assets: string[];
}

/**
 * The warning, or null when every GA4 property stated its own zone. Built apart
 * from the printing so the suite can pin its shape. GSC targets are excluded:
 * their boundary is Google's documented PT.
 */
export function assumedTimeZoneEvent(
  targets: GooglePropertyTarget[],
): AssumedTimeZoneEvent | null {
  const assumed = targets.filter(
    (target) => target.integration === 'ga4' && target.timeZoneAssumed,
  );
  if (assumed.length === 0) return null;
  // Every assumed target carries the one zone its caller assumed.
  return {
    event: 'ga4_time_zone_assumed',
    timeZone: assumed[0]!.timeZone,
    assets: assumed.map((target) => target.asset),
  };
}

/**
 * Every Google property this install collects, from both mappings at once: the
 * one door the two Google lanes share. The credential blob's entries are parsed
 * first (with the register overriding each ref it holds), then the register's
 * own mapped assets are added for anything the blob did not cover, so nothing
 * collects twice. Those are authenticated by the sign-in, or with no sign-in by
 * one of the blob's service accounts (`serviceAccountRegisterTargets`). Google
 * not connected at all is no work. No blob and no sign-in is still
 * `config_missing` with its old sentence: an install on service accounts must
 * not start reading "sign in" at it. A sign-in with no blob returns whatever
 * the register maps.
 */
export function googleTargets(
  credential: { accounts: string | undefined; oauth: GoogleOAuthGrant | null; connected?: boolean },
  source: CredentialSource = 'env',
  resolveCredential?: GoogleCredentialResolver,
  register?: LaneRegister,
  /** The operator's saved clock, for a GA4 property that states no zone. */
  assumedTimeZone: string = DEFAULT_GA4_TIME_ZONE,
): GooglePropertyTarget[] {
  if (credential.connected === false && credential.accounts === undefined && credential.oauth === null) return [];
  const fromCredential: GoogleAccountMap =
    credential.accounts === undefined && credential.oauth !== null
      ? { accounts: [], targets: [] }
      : parseGoogleAccountMap(
          credential.accounts,
          resolveCredential,
          source,
          credential.oauth,
          register,
          assumedTimeZone,
        );
  const covered = new Set(
    fromCredential.targets.map((target) => `${target.asset}\0${target.integration}`),
  );
  const uncovered = (target: { asset: string; integration: GoogleIntegrationId }) =>
    !covered.has(`${target.asset}\0${target.integration}`);
  if (credential.oauth === null) {
    return [
      ...fromCredential.targets,
      ...serviceAccountRegisterTargets(
        fromCredential,
        registerMappings(register).filter(uncovered),
        source,
        assumedTimeZone,
      ),
    ];
  }
  return [
    ...fromCredential.targets,
    ...registerGoogleTargets(credential.oauth, source, register, assumedTimeZone).filter(uncovered),
  ];
}

/** One account entry of the blob and the auth it resolved to. */
interface GoogleMapAccount {
  account: string;
  auth: GoogleAuth;
}

/** The blob parsed: every account entry in file order, and the targets its
 * `properties` route. An entry with no properties still names an account. */
interface GoogleAccountMap {
  accounts: GoogleMapAccount[];
  targets: GooglePropertyTarget[];
}

/**
 * `source` rides into every target's `credentialRef` so `signal_runs` records
 * whether a pull ran on the product's credential or the legacy env one.
 */
export function parseGoogleTargets(
  raw: string | undefined,
  resolveCredential?: GoogleCredentialResolver,
  source: CredentialSource = 'env',
  oauth: GoogleOAuthGrant | null = null,
  register?: LaneRegister,
  assumedTimeZone: string = DEFAULT_GA4_TIME_ZONE,
): GooglePropertyTarget[] {
  return parseGoogleAccountMap(raw, resolveCredential, source, oauth, register, assumedTimeZone)
    .targets;
}

function parseGoogleAccountMap(
  raw: string | undefined,
  resolveCredential: GoogleCredentialResolver | undefined,
  source: CredentialSource,
  oauth: GoogleOAuthGrant | null,
  register: LaneRegister | undefined,
  assumedTimeZone: string,
): GoogleAccountMap {
  if (!raw) throw new SignalError('config_missing', 'GOOGLE_SIGNAL_ACCOUNTS is not configured.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const first = raw.codePointAt(0)?.toString(16).toUpperCase() ?? 'none';
    const last = raw.codePointAt(raw.length - 1)?.toString(16).toUpperCase() ?? 'none';
    throw new SignalError(
      'config_invalid',
      `GOOGLE_SIGNAL_ACCOUNTS is not valid JSON (${raw.length} characters; boundary U+${first}/U+${last}).`,
    );
  }
  const root = asRecord(parsed);
  if (!root) throw new SignalError('config_invalid', 'GOOGLE_SIGNAL_ACCOUNTS must be an object.');

  // Which halves of this blob are still load-bearing, decided before a single
  // property id is read: where the register answers for every asset the blob
  // names on a lane, `ga4_property_id` / `gsc_site_url` are not read on that
  // lane, so a stale id left in the credential cannot steer anything.
  const named = blobPropertyAssets(root);
  const credentialAnswers: Record<GoogleIntegrationId, boolean> = {
    ga4: credentialPropertyMapNeeded(named, 'ga4', register),
    gsc: credentialPropertyMapNeeded(named, 'gsc', register),
  };

  const accounts: GoogleMapAccount[] = [];
  const targets: GooglePropertyTarget[] = [];
  const seen = new Set<string>();
  for (const [account, value] of Object.entries(root)) {
    const entry = asRecord(value);
    const inlineCredential = stringField(entry, 'service_account_b64');
    const credentialBinding = stringField(entry, 'service_account_binding');
    if (inlineCredential && credentialBinding) {
      throw new SignalError(
        'config_invalid',
        `Google account "${account}" must use either service_account_b64 or service_account_binding, not both.`,
      );
    }
    const encoded =
      inlineCredential ??
      (credentialBinding ? resolveCredential?.(credentialBinding) ?? null : null);
    const properties = asRecord(entry?.properties);
    // An entry with no key is fine when the operator has signed in: the grant
    // authenticates its properties. Without a sign-in it is the old error with
    // the old sentence.
    const auth: GoogleAuth | null = encoded
      ? { kind: 'service-account', account: decodeServiceAccount(encoded, account) }
      : oauth === null
        ? null
        : { kind: 'oauth', grant: oauth };
    if (!entry || !auth || !properties) {
      throw new SignalError(
        'config_invalid',
        credentialBinding
          ? `Google account "${account}" needs credential binding "${credentialBinding}" and a properties object.`
          : `Google account "${account}" needs service_account_b64 and a properties object.`,
      );
    }
    accounts.push({ account, auth });
    for (const [asset, propertyValue] of Object.entries(properties)) {
      const property = asRecord(propertyValue);
      if (!property) {
        throw new SignalError('config_invalid', `Google property "${asset}" must be an object.`);
      }
      const configuredTimeZone = stringField(property, 'time_zone');
      const timeZone = configuredTimeZone ?? assumedTimeZone;
      validateTimeZone(timeZone, asset);
      // The register first, this blob second, and only while the blob is still
      // somebody's only answer (`credentialAnswers`).
      const refs: [GoogleIntegrationId, ReturnType<typeof resolveLaneRef>][] = [
        [
          'ga4',
          resolveLaneRef(
            asset,
            'ga4',
            {
              value: credentialAnswers.ga4 ? stringField(property, 'ga4_property_id') : null,
              source: 'credential',
            },
            register,
          ),
        ],
        [
          'gsc',
          resolveLaneRef(
            asset,
            'gsc',
            {
              value: credentialAnswers.gsc ? stringField(property, 'gsc_site_url') : null,
              source: 'credential',
            },
            register,
          ),
        ],
      ];
      for (const [integration, mapped] of refs) {
        if (!mapped) continue;
        const key = `${asset}\0${integration}`;
        if (seen.has(key)) {
          throw new SignalError(
            'config_duplicate',
            `${asset} is assigned to more than one ${integration.toUpperCase()} credential.`,
          );
        }
        seen.add(key);
        targets.push({
          account,
          asset,
          integration,
          credentialRef: sourcedCredentialRef(account, source),
          propertyRef: mapped.value,
          timeZone,
          timeZoneAssumed: configuredTimeZone === null,
          auth,
          mappingSource: mapped.source,
        });
      }
    }
  }
  return { accounts, targets };
}

/**
 * Every asset the account map names: the keys of each entry's `properties`
 * object, the routing half. Forgiving where the validating pass is strict:
 * answering "named" for a malformed entry only keeps the credential map in
 * play, the conservative side.
 */
function blobPropertyAssets(root: Record<string, unknown>): string[] {
  const assets: string[] = [];
  for (const value of Object.values(root)) {
    const properties = asRecord(asRecord(value)?.properties);
    if (properties) assets.push(...Object.keys(properties));
  }
  return assets;
}

/**
 * Which assets this install's Google credential names, answered where the blob
 * can be read. `null` means this credential has no property map to talk
 * about (no blob, a key that cannot open it, or a blob that does not parse),
 * and the card then says nothing rather than guessing.
 */
export async function credentialNamedAssets(env: IngestEnv): Promise<string[] | null> {
  // Aliased on import: `resolveCredential` is already the name of the binding
  // resolver `parseGoogleTargets` takes.
  const credential = await resolveStoredCredential(env, 'google');
  const raw = credential.fields.GOOGLE_SIGNAL_ACCOUNTS;
  if (raw === undefined || raw.trim() === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const root = asRecord(parsed);
  return root === null ? null : blobPropertyAssets(root);
}

/**
 * The Integrations page's answer to "is this credential's own property map
 * still read", attached to the summary. The ingest reports it because only the
 * ingest can read the blob; the Tower's own derivation from the register alone
 * diverges for an orphan asset the credential names with no register entry.
 * Google is the only credential with a map of its own.
 */
export async function withCredentialPropertyMaps(
  env: IngestEnv,
  state: CredentialStoreState,
  register?: LaneRegister,
): Promise<CredentialStoreState> {
  const google = integrationProvider('google');
  if (google === null) return state;
  const named = await credentialNamedAssets(env);
  const propertyMap = credentialPropertyMapUse(named, google.lanes, register);
  return {
    ...state,
    summaries: state.summaries.map((summary) =>
      summary.provider === 'google' ? { ...summary, propertyMap } : summary,
    ),
  };
}

/** The account name a sign-in collects under, in place of a blob key. */
const GOOGLE_OAUTH_ACCOUNT = 'google-oauth';

/**
 * Every asset the register maps on a lane becomes a target authenticated by
 * the sign-in: no JSON blob to paste. `credential_ref` records `google-oauth`
 * rather than the operator's email, because the ledger asks which credential
 * ran the pull. The day boundary is the OS clock, announced as an assumption.
 */
export function registerGoogleTargets(
  oauth: GoogleOAuthGrant,
  source: CredentialSource = 'env',
  register?: LaneRegister,
  assumedTimeZone: string = DEFAULT_GA4_TIME_ZONE,
): GooglePropertyTarget[] {
  const signIn: GoogleMapAccount = {
    account: GOOGLE_OAUTH_ACCOUNT,
    auth: { kind: 'oauth', grant: oauth },
  };
  return registerMappings(register).map((mapping) =>
    registerTarget(mapping, signIn, source, assumedTimeZone),
  );
}

/** One (asset, data source) the register maps, and the property it names. */
interface RegisterMapping {
  asset: string;
  integration: GoogleIntegrationId;
  ref: string;
}

/** Every mapping the register holds on the two Google lanes, GA4 first, each
 * lane in file order. */
function registerMappings(register?: LaneRegister): RegisterMapping[] {
  return (['ga4', 'gsc'] as const).flatMap((integration) =>
    registerMappedAssets(integration, register).map(({ asset, ref }) => ({
      asset,
      integration,
      ref,
    })),
  );
}

/** A register mapping as a target: no entry of its own names a zone, so the
 * day boundary is the OS clock, announced as an assumption. */
function registerTarget(
  mapping: RegisterMapping,
  { account, auth }: GoogleMapAccount,
  source: CredentialSource,
  assumedTimeZone: string,
): GooglePropertyTarget {
  return {
    account,
    asset: mapping.asset,
    integration: mapping.integration,
    credentialRef: sourcedCredentialRef(account, source),
    propertyRef: mapping.ref,
    timeZone: assumedTimeZone,
    timeZoneAssumed: true,
    auth,
    mappingSource: 'register',
  };
}

interface RegisterAccountChoiceEvent {
  event: 'google_register_account_chosen';
  /** Each register mapping the blob does not name, and the account entry that
   * authenticates it. */
  choices: { asset: string; integration: GoogleIntegrationId; account: string }[];
}

/** The account choices already logged, so each is logged once. */
const reportedAccountChoices = new Set<string>();
isolateState('Google account choices logged', { forget: () => reportedAccountChoices.clear(), held: () => reportedAccountChoices.size > 0 });

/**
 * With no sign-in, a register mapping the blob does not name is authenticated
 * by one of the blob's service accounts, and `credentialRef` names that
 * account's key. One account is the answer. With several, the first account
 * that already reads that data source is chosen (it is the one most likely to
 * hold the grant), else the first account, and the choices are printed as one
 * `google_register_account_chosen` warning, once while the Worker runs: every
 * read of the property list, live visitor counts included, makes the choice
 * again. A blob with no account has no key to offer, so the register adds
 * nothing.
 */
function serviceAccountRegisterTargets(
  map: GoogleAccountMap,
  mappings: RegisterMapping[],
  source: CredentialSource,
  assumedTimeZone: string,
): GooglePropertyTarget[] {
  const serviceAccounts = map.accounts.filter((entry) => entry.auth.kind === 'service-account');
  const first = serviceAccounts[0];
  if (first === undefined || mappings.length === 0) return [];
  const targets = mappings.map((mapping) =>
    registerTarget(
      mapping,
      serviceAccounts.find((entry) =>
        map.targets.some(
          (target) => target.account === entry.account && target.integration === mapping.integration,
        ),
      ) ?? first,
      source,
      assumedTimeZone,
    ),
  );
  if (serviceAccounts.length > 1) {
    const event: RegisterAccountChoiceEvent = {
      event: 'google_register_account_chosen',
      choices: targets.map(({ asset, integration, account }) => ({ asset, integration, account })),
    };
    const line = JSON.stringify(event);
    if (!reportedAccountChoices.has(line)) {
      // Bounded: one process can serve many workspaces, each with its own choices.
      if (reportedAccountChoices.size >= 256) reportedAccountChoices.clear();
      reportedAccountChoices.add(line);
      console.warn(line);
    }
  }
  return targets;
}

export function googleCredentialResolver(env: IngestEnv): GoogleCredentialResolver {
  if (!usesLegacyCredentialBindings(env)) return () => undefined;
  const bindings = env as unknown as Record<string, unknown>;
  return (binding) => {
    const value = bindings[binding];
    return typeof value === 'string' ? value : undefined;
  };
}

async function collectGa4(
  store: WorkspaceStore,
  propertyId: string,
  window: SignalDateWindow,
  accessToken: string,
  fetchImpl: typeof fetch,
  clock: () => number,
  timeoutMs: number,
  recordReportedDay: boolean,
): Promise<SignalProviderResult & { elapsedMs: number; reportedDay: string | null }> {
  const checkedAt = clock();
  const { response, body, elapsedMs } = await readGa4CoreReport(store, propertyId, (input, init) =>
    fetchImpl(input, { ...init, signal: AbortSignal.timeout(timeoutMs) }), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      dateRanges: [{ startDate: window.start, endDate: window.end }],
      dimensions: [{ name: 'date' }],
      metrics: [
        { name: 'sessions' },
        { name: 'activeUsers' },
        { name: 'screenPageViews' },
        { name: 'eventCount' },
      ],
      keepEmptyRows: true,
      limit: '100',
      // The heaviest cadence this OS has: ask what it costs, or a ceiling hit
      // arrives as an ordinary failure.
      returnPropertyQuota: true,
    }),
  }, { lane: 'google-signals', clock, maxBytes: 1_000_000 });
  if (!response.ok) throw ga4RequestError(response.status, body);
  const record = asRecord(body);
  const dimensionHeaders = arrayField(record, 'dimensionHeaders');
  const metricHeaders = arrayField(record, 'metricHeaders');
  if (stringField(asRecord(dimensionHeaders[0]), 'name') !== 'date') {
    throw new SignalError('ga4_invalid_response', 'GA4 returned an unexpected date dimension.');
  }
  const metrics = metricHeaders.map((header) => stringField(asRecord(header), 'name'));
  const expected = ['sessions', 'activeUsers', 'screenPageViews', 'eventCount'];
  if (metrics.length !== expected.length || metrics.some((metric, i) => metric !== expected[i])) {
    throw new SignalError('ga4_invalid_response', 'GA4 returned unexpected metric headers.');
  }

  const observations: SignalObservation[] = [];
  const rows = arrayField(record, 'rows');
  const dates = new Set<string>();
  for (const rowValue of rows) {
    const row = asRecord(rowValue);
    const dimensions = arrayField(row, 'dimensionValues');
    const values = arrayField(row, 'metricValues');
    const rawDate = stringField(asRecord(dimensions[0]), 'value');
    if (!rawDate || !/^\d{8}$/.test(rawDate) || values.length !== expected.length) {
      throw new SignalError('ga4_invalid_response', 'GA4 returned a malformed daily row.');
    }
    const date = `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`;
    if (recordReportedDay && dates.has(date)) throw new SignalError('ga4_invalid_response', 'GA4 returned a duplicate daily row.');
    dates.add(date);
    const names = ['sessions', 'active_users', 'page_views', 'event_count'];
    values.forEach((entry, index) => {
      const raw = stringField(asRecord(entry), 'value');
      if (recordReportedDay && (raw === null || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)))) {
        throw new SignalError('ga4_invalid_response', 'GA4 returned a malformed daily count.');
      }
      observations.push({
        date,
        metric: names[index]!,
        value: finiteValue(raw, 'GA4'),
      });
    });
  }
  // The property can cross midnight before a collector using the saved clock.
  // Use the provider's clock for the reporting date and require the query to cover it.
  const timeZone = stringField(asRecord(record?.metadata), 'timeZone');
  const propertyDay = recordReportedDay && timeZone ? dateInTimeZone(checkedAt, timeZone) : null;
  const reportedDay = propertyDay && propertyDay >= window.start && propertyDay <= window.end && dates.has(propertyDay) ? propertyDay : null;
  return {
    elapsedMs,
    reportedDay,
    providerRows: rows.length,
    quota: parseGa4CoreQuota(record),
    // The property's own reporting timezone, on every call: a configured zone
    // is a copy that is right until somebody changes the property.
    timeZone,
    observations: fillDailyObservations(window, observations, [
      'sessions',
      'active_users',
      'page_views',
      'event_count',
    ], propertyDay),
    dataState: 'includes-provisional',
    // Today and yesterday are provisional (`GA4_SETTLE_DAYS`): today is a
    // partial day; yesterday is a day GA4 has not finished attributing.
    provisionalFrom: ga4ProvisionalFrom(propertyDay && propertyDay < window.end ? propertyDay : window.end),
  };
}

/**
 * How many calendar days a GA4 day needs before it is settled: a day stays
 * provisional until collected at least once on day D+2. The Data API states no
 * finalization flag, so this is a documented delay; two rather than more
 * because a longer hold would hide real days.
 */
export const GA4_SETTLE_DAYS = 2;

/** The first provisional date for a GA4 collection whose newest day is
 * `windowEnd`. Pure calendar arithmetic, so no clock or zone enters twice. */
export function ga4ProvisionalFrom(windowEnd: string): string {
  const date = new Date(`${windowEnd}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() - (GA4_SETTLE_DAYS - 1));
  return utcDay(date);
}

async function collectGsc(
  siteUrl: string,
  window: SignalDateWindow,
  accessToken: string,
  fetchImpl: typeof fetch,
): Promise<SignalProviderResult> {
  const response = await fetchImpl(
    `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        startDate: window.start,
        endDate: window.end,
        dimensions: ['date'],
        type: 'web',
        dataState: 'all',
        rowLimit: 1000,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  );
  const body = await responseJson(response);
  if (!response.ok) throw providerError('gsc', response.status, body);
  const responseRecord = asRecord(body);
  const rows = arrayField(responseRecord, 'rows');
  const observations: SignalObservation[] = [];
  for (const rowValue of rows) {
    const row = asRecord(rowValue);
    const keys = arrayField(row, 'keys');
    const date = typeof keys[0] === 'string' ? keys[0] : null;
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new SignalError('gsc_invalid_response', 'Search Console returned a malformed daily row.');
    }
    for (const [metric, field] of [
      ['clicks', 'clicks'],
      ['impressions', 'impressions'],
      ['ctr', 'ctr'],
      ['position', 'position'],
    ] as const) {
      observations.push({
        date,
        metric,
        value: finiteValue(row?.[field], 'Search Console'),
      });
    }
  }
  const reportedIncompleteFrom = stringField(
    asRecord(responseRecord?.metadata),
    'first_incomplete_date',
  );
  // A current-day aggregate is partial even when Search Console omits response
  // metadata; an earlier incomplete boundary Google reports is preserved.
  const provisionalFrom =
    reportedIncompleteFrom &&
    /^\d{4}-\d{2}-\d{2}$/.test(reportedIncompleteFrom) &&
    reportedIncompleteFrom < window.end
      ? reportedIncompleteFrom
      : window.end;
  return {
    providerRows: rows.length,
    // Search Console has no timezone to report: Google fixes its day boundary
    // to Pacific time. Stated rather than null, because this is known.
    timeZone: GSC_TIME_ZONE,
    observations: fillDailyObservations(window, observations, [
      'clicks',
      'impressions',
      'ctr',
      'position',
    ]),
    dataState: 'includes-provisional',
    provisionalFrom,
  };
}

async function scheduledGoogleWindow(store: WorkspaceStore, target: GooglePropertyTarget, full: SignalDateWindow,
  nowMs: number, changedAt: string | null): Promise<SignalDateWindow | null> {
  const [history] = await store.read(tx => tx.query<{
    lastAttempt: string | null; attemptProperty: string | null; sameCredential: boolean | null; property: string | null; lastDay: string | null; provisionalFrom: string | null; fullDay: string | null;
  }>(`WITH latest_success AS (
         SELECT property_ref, time_zone, window_end, provisional_from FROM noticeos.signal_runs
         WHERE asset_id = $1 AND integration = $7 AND status = 'success'
         ORDER BY started_at DESC, run_seq DESC LIMIT 1
       ), latest_attempt AS (
         SELECT started_at, property_ref, credential_ref FROM noticeos.signal_runs
         WHERE asset_id = $1 AND integration = $7 AND ($4::timestamptz IS NULL OR started_at >= $4::timestamptz)
         ORDER BY started_at DESC, run_seq DESC LIMIT 1
       )
       SELECT (SELECT started_at FROM latest_attempt) AS "lastAttempt",
              (SELECT property_ref FROM latest_attempt) AS "attemptProperty",
              (SELECT credential_ref = $3 FROM latest_attempt) AS "sameCredential",
              (SELECT property_ref FROM latest_success) AS property,
              (SELECT window_end::text FROM latest_success) AS "lastDay",
              (SELECT provisional_from::text FROM latest_success) AS "provisionalFrom",
              (SELECT max(window_end)::text FROM noticeos.signal_runs
               WHERE asset_id = $1 AND integration = $7 AND property_ref = $2 AND status = 'success'
                 AND time_zone IS NOT DISTINCT FROM (SELECT time_zone FROM latest_success)
                 AND window_end >= $5::date AND window_end - window_start >= $6::integer) AS "fullDay"`,
    [target.asset, target.propertyRef, target.credentialRef, changedAt,
      shiftCalendarDate(full.end, -GOOGLE_RECONCILE_DAYS + 1), LIVE_SIGNAL_WINDOW_DAYS - 1, target.integration]));
  const lastAttempt = history?.lastAttempt ? Date.parse(javascriptInstant(history.lastAttempt)) : NaN;
  if (history?.attemptProperty === target.propertyRef && history.sameCredential &&
      Math.floor(lastAttempt / GOOGLE_REFRESH_INTERVAL_MS) === Math.floor(nowMs / GOOGLE_REFRESH_INTERVAL_MS)) return null;
  const recentStart = shiftCalendarDate(full.end, 1 - GOOGLE_RECENT_DAYS);
  if (history?.property !== target.propertyRef || !history.fullDay || !history.lastDay) return full;
  // Revisit provisional dates before they fall out of the short window.
  const resumeFrom = target.integration === 'ga4'
    ? ga4ProvisionalFrom(history.lastDay) : history.provisionalFrom ?? history.lastDay;
  if (resumeFrom < recentStart) return full;
  return { start: recentStart, end: full.end };
}

function collectionWindow(
  target: Pick<GooglePropertyTarget, 'integration' | 'timeZone'>,
  nowMs: number,
): SignalDateWindow {
  // GSC's date contract is PT; GA4 groups `date` by the property's reporting
  // timezone. UTC is not an honest "today" for either.
  const timeZone =
    target.integration === 'gsc' ? GSC_TIME_ZONE : target.timeZone;
  const end = dateInTimeZone(nowMs, timeZone);
  const startDate = new Date(`${end}T00:00:00.000Z`);
  startDate.setUTCDate(
    startDate.getUTCDate() - (LIVE_SIGNAL_WINDOW_DAYS - 1),
  );
  return { start: utcDay(startDate), end };
}

function errorOutcome(target: GooglePropertyTarget, error: SignalError): GoogleSignalOutcome {
  return {
    asset: target.asset,
    integration: target.integration,
    status: 'error',
    providerRows: 0,
    observationCount: 0,
    errorCode: error.code,
    mappingSource: target.mappingSource,
  };
}

export function groupGoogleTargetsByAccount(
  targets: GooglePropertyTarget[],
): Map<string, GooglePropertyTarget[]> {
  const grouped = new Map<string, GooglePropertyTarget[]>();
  for (const target of targets) {
    const list = grouped.get(target.account) ?? [];
    list.push(target);
    grouped.set(target.account, list);
  }
  return grouped;
}

/**
 * A GA4 failure, with a quota ceiling told apart from every other 429: a rate
 * limit recovers on its own; an exhausted budget needs an operator.
 */
export function ga4RequestError(status: number, body: unknown): SignalError {
  const generic = providerError('ga4', status, body);
  return isQuotaExhausted(status, body)
    ? new SignalError(GA4_QUOTA_EXHAUSTED_CODE, generic.message)
    : generic;
}

function finiteValue(value: unknown, provider: string): number {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) {
    throw new SignalError(
      `${provider === 'GA4' ? 'ga4' : 'gsc'}_invalid_response`,
      `${provider} returned a non-numeric metric value.`,
    );
  }
  return number;
}

function validateTimeZone(timeZone: string, asset: string): void {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(0);
  } catch {
    throw new SignalError(
      'config_invalid',
      `Google property "${asset}" has an invalid IANA time_zone.`,
    );
  }
}

/** Fill missing daily rows with zero except for a GA4 date still in progress. */
function fillDailyObservations(
  window: SignalDateWindow,
  observations: SignalObservation[],
  metrics: string[],
  unknownFrom: string | null = null,
): SignalObservation[] {
  const values = new Map(
    observations.map((observation) => [
      `${observation.date}\0${observation.metric}`,
      observation.value,
    ]),
  );
  const filled: SignalObservation[] = [];
  for (
    let time = Date.parse(`${window.start}T00:00:00.000Z`);
    time <= Date.parse(`${window.end}T00:00:00.000Z`);
    time += 86_400_000
  ) {
    const date = utcDay(new Date(time));
    for (const metric of metrics) {
      const value = values.get(`${date}\0${metric}`);
      if (value === undefined && unknownFrom !== null && date >= unknownFrom) continue;
      filled.push({ date, metric, value: value ?? 0 });
    }
  }
  return filled;
}
