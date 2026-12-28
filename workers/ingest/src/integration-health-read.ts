import { adSenseAssignments, readStripeProductMapping, stripeProductTargets } from '@noticeos/contract/configuration';
import { depthBoundedReports, webhookRouting } from '@noticeos/contract';
import { STRIPE_SUBSCRIPTION_MAX_AGE_HOURS } from '@noticeos/contract/reporting';
import {
  INTEGRATION_MONITORS, INTEGRATION_MONITORING_GAPS, INTEGRATION_CADENCE_HOURS, REPORT_STALE_MULTIPLIER, REALTIME_ATTEMPT_EVIDENCE,
  integrationCapabilityHealth, integrationScopeKey, type IntegrationHealthItem, type IntegrationHealthPayload,
  type IntegrationMonitorDefinition, type IntegrationProviderId, type IntegrationObservation,
} from '@noticeos/contract';
import { javascriptInstant, type Transaction, type WorkspaceStore } from '@noticeos/postgres';
import { SCHEDULED_JOBS, cronIntervalMinutes, scheduleFor, type ScheduleOverrides } from '../../../scripts/scheduled-jobs.mjs';
import { workspaceProfile } from '../../../scripts/product-env.mjs';
import { ga4CoreCooldown } from './ga4-core.js';
import { getConfigDocument } from './config-store.js';
import { resolveCredential } from './credentials.js';
import { resolveGoogleCredential } from './google-oauth.js';
import { googleTargets, googleCredentialResolver, type GooglePropertyTarget } from './google-signals.js';
import { healthConnection, healthScope, type HealthConnection } from './integration-health-context.js';
import { HEALTH_STATE_SELECT, healthFailure, healthId, observationFromRow, storedHealthRow, type StoredHealthRow } from './integration-health-store.js';
import { parseFeedTargets } from './calendar.js';
import { assetJourneyDefinitions, journeyArchivePlans, type JourneyConfig } from './ga4-journeys.js';
import { integrationArchivePlan, BING_ARCHIVE_FAMILIES, type Ga4CustomDimensionConfig } from './signal-dumps.js';
import { loadBingPortfolioCandidates, bingSiteMapping } from './bing-client.js';
import { dataForSeoCandidates, dataForSeoTarget, dataForSeoFamiliesFor, DATAFORSEO_COMPETITOR_REPORTS, DATAFORSEO_REPORT_CADENCE_DAYS, type SerpPanelConfig } from './dataforseo-dumps.js';
import { clarityCandidates, resolveClarityTokens, CLARITY_REPORT } from './clarity-dumps.js';
import { POSTHOG_KEY_SLOT, posthogCandidates, resolvePosthogKeys } from './posthog-dumps.js';
import { POSTHOG_ACCOUNT_KEY_SLOT } from './posthog-account.js';
import { DATAFORSEO_AI_MODE_REPORT, DATAFORSEO_OVERDUE_GRACE_HOURS, OS_TIME_ZONE, POSTHOG_FAMILIES, mediavineSyncOn, savedOsTimeZone, siteHost } from '@noticeos/contract';
import { dateInTimeZone } from './time-zone.js';
import { cellDeclined, posthogSettings, registerMappedAssets, type LaneRegister } from './lane-mapping.js';
import { eligibleAssets } from './hygiene.js';
import { CRUX_DAILY_CAPABILITY } from './crux.js';
import { ADSENSE_REVENUE_CAPABILITY } from './adsense.js';
import { STRIPE_LANE, STRIPE_REVENUE_CAPABILITY } from './stripe.js';
import { BING_CREDENTIAL_REF } from './bing-client.js';
import { BING_AI_CREDENTIAL_REF } from './bing-ai-exports.js';

type Spec = { connection: HealthConnection; capability: string; asset?: string; target?: string; family?: string; detail?: string; report?: string; reportDate?: string; withoutCounts?: number; paused?: boolean; requiredSince?: string | null; observations?: IntegrationObservation[]; verifiedArchive?: boolean; lastSuccessAt?: string | null; nextAttemptAt?: string | null; unpublishedAt?: string;
  /** Show the item only for an attempt started at or after this instant: a target that owes no collection of its own. */
  attemptedSince?: string | null };
interface SignalRow { id: string; asset: string; integration: string; property_ref: string; started_at: string; finished_at: string; status: string; error_code: string | null; credential_ref: string;
  /** An archive run whose report is incomplete: truncated where truncation is not the family's own depth. */
  cut_short?: number }
interface DumpRow extends Omit<SignalRow, 'started_at'> { requested_at: string; report: string; report_date: string; last_success_at: string | null; scope_count: number; failure_count: number; family_rank: number }
type EventRow = { workspace_id: string; event_id: string; provider: string; connection_revision: string; capability: string; asset: string; target_id: string; family: string; recorded_at: string; started_at: string; kind: 'failed' | 'changed' | 'recovered' };
/** `where` over the target `t` and state `s`. A failure first, then the
 * newest; a tie in the order its target was named. */
async function healthStates(tx: Transaction, where: string, params: readonly (string | readonly string[])[], limit: number): Promise<StoredHealthRow[]> {
  const rows = await tx.query<StoredHealthRow>(`${HEALTH_STATE_SELECT}
    WHERE ${where}
    ORDER BY CASE WHEN s.outcome = 'failure' THEN 0 ELSE 1 END, s.started_at DESC, t.target_seq LIMIT ${limit}`, params);
  return rows.map(storedHealthRow);
}
/** One site's targets, or the account's (asset ''), as the LAST parameter,
 * `$n`: an account's target names no site, so it binds none. */
const assetIs = (asset: string, n: number) => (asset === '' ? 't.asset_id IS NULL' : `t.asset_id = $${n}`);
const assetParam = (asset: string): string[] => (asset === '' ? [] : [asset]);
const definition = (provider: IntegrationProviderId, capability: string): IntegrationMonitorDefinition => {
  const found = INTEGRATION_MONITORS[provider].find(item => item.id === capability);
  if (!found) throw new Error('Unknown integration monitor');
  return found;
};
const familyKey = (report: string, date: string) => JSON.stringify([report, date, '', '']);
const familyReport = (family: string): string | null => {
  try {
    const parsed: unknown = JSON.parse(family);
    return Array.isArray(parsed) && typeof parsed[0] === 'string' ? parsed[0] : null;
  } catch { return null; }
};
/**
 * Archive lanes whose provider only answers with its current state, so a
 * report date whose collection never reached the provider can never be asked
 * for again. Once such a connection has a later attempt that did not fail at
 * the network, the old network failure stops counting as current. Only a
 * network failure: a refusal is hidden by nothing but a success of its own
 * date, and dated archives (GA4, Search Console, PostHog windows) are asked
 * again instead. A date-less family's newest attempt breaks a `requested_at`
 * tie by the newest date.
 */
const CURRENT_STATE_ARCHIVES = new Set(['bing-webmaster', 'clarity', 'dataforseo']);
const since = (now: number, hours: number) => new Date(now - hours * REPORT_STALE_MULTIPLIER * 3_600_000).toISOString();

/**
 * One daily lane's last 50 collection attempts on one property, newest first,
 * and its newest success since the connection last changed. Attempts that
 * started in the same instant come in the order they were written.
 */
async function readDailyRuns(
  store: WorkspaceStore,
  asset: string,
  lane: string,
  target: string,
  changedAt: string | null,
): Promise<{ runs: SignalRow[]; success: { finished_at: string } | undefined }> {
  type Run = {
    id: string; asset: string; integration: string; property_ref: string; started_at: string; finished_at: string;
    status: string; error_code: string | null; credential_ref: string;
  };
  const [runs, [success]] = await store.read((tx) =>
    Promise.all([
      tx.query<Run>(
        `SELECT run_id AS id, asset_id AS asset, integration, property_ref, started_at, finished_at, status, error_code, credential_ref
           FROM noticeos.signal_runs
          WHERE asset_id = $1 AND integration = $2 AND property_ref = $3
          ORDER BY started_at DESC, run_seq
          LIMIT 50`,
        [asset, lane, target],
      ),
      tx.query<{ finished_at: string }>(
        `SELECT finished_at
           FROM noticeos.signal_runs
          WHERE asset_id = $1 AND integration = $2 AND property_ref = $3 AND status = 'success'
            AND ($4::timestamptz IS NULL OR started_at >= $4::timestamptz)
          ORDER BY started_at DESC, run_seq
          LIMIT 1`,
        [asset, lane, target, changedAt],
      ),
    ]),
  );
  return {
    runs: runs.map((row) => ({ ...row, started_at: javascriptInstant(row.started_at), finished_at: javascriptInstant(row.finished_at) })),
    success: success && { finished_at: javascriptInstant(success.finished_at) },
  };
}

interface BingProperty { ref: string; attemptedAt: string; collectedAt: string | null }

/**
 * The Bing properties a site's collections were saved under, each once, in
 * byte order, at most 50: its daily runs' and its report runs'. With each, when
 * its newest attempt started, and its newest successful one. An AI report
 * imported by hand is saved under the bare domain and is no collection.
 */
async function savedBingProperties(env: IngestEnv, asset: string): Promise<BingProperty[]> {
  const rows = await env.STORE.read((tx) =>
    tx.query<{ property_ref: string; attempted_at: string; collected_at: string | null }>(
      `SELECT property_ref, max(at) AS attempted_at, max(at) FILTER (WHERE status <> 'error') AS collected_at
         FROM (SELECT property_ref, started_at AS at, status FROM noticeos.signal_runs WHERE asset_id = $1 AND integration = 'bing-webmaster'
               UNION ALL
               SELECT property_ref, requested_at, status FROM noticeos.archive_runs WHERE asset_id = $1 AND integration = 'bing-webmaster' AND credential_ref <> $2) saved
        GROUP BY property_ref
        ORDER BY property_ref COLLATE "C"
        LIMIT 50`,
      [asset, BING_AI_CREDENTIAL_REF],
    ),
  );
  return rows.map((row) => ({ ref: row.property_ref, attemptedAt: javascriptInstant(row.attempted_at), collectedAt: row.collected_at === null ? null : javascriptInstant(row.collected_at) }));
}

/**
 * The Bing addresses a site with no mapping is judged under, and since when.
 * The collectors file a failure under the bare domain when they have no
 * verified address for the site: the site list never arrived, or does not name
 * it. Once a full address of the same host has been collected, nothing is owed
 * under the bare domain, so only an attempt no collection has followed yet
 * counts there (a tie counts). With no full address collected, the bare domain
 * is the site's own address.
 *
 * Each run asks for one verified address, so a site whose address changed
 * leaves the old one behind (`leftBehind`).
 */
async function bingInventory(env: IngestEnv, asset: string, domain: string, keyChangedAt: string | null): Promise<{ ref: string; attemptedSince: string | null }[]> {
  const host = siteHost(domain);
  // A ref siteHost cannot read is not inventory.
  const saved = (await savedBingProperties(env, asset)).filter(row => row.ref === domain || host !== null && siteHost(row.ref) === host);
  const collectedAt = saved.flatMap(row => row.ref === domain ? [] : row.collectedAt ?? []).sort().at(-1) ?? null;
  const full = saved.filter(row => row.ref !== domain);
  const refs = saved.flatMap(row => row.ref !== domain ? leftBehind(row, full, keyChangedAt) ? [] : [{ ref: row.ref, attemptedSince: null }]
    : collectedAt === null || row.attemptedAt >= collectedAt ? [{ ref: row.ref, attemptedSince: collectedAt }] : []);
  return refs.length > 0 ? refs : [{ ref: domain, attemptedSince: null }];
}

/**
 * Whether collection moved from this full address to another one of the same
 * host: the other was collected after the last attempt here, and either the
 * daily job has since missed this address for as long as makes a report
 * overdue, or the Bing key changed in between and nothing has asked for this
 * address with the new key. A failure is an attempt, so a current one keeps its
 * address listed.
 */
function leftBehind(address: BingProperty, full: readonly BingProperty[], keyChangedAt: string | null): boolean {
  const asked = Date.parse(address.attemptedAt);
  const keyChanged = keyChangedAt === null ? NaN : Date.parse(keyChangedAt);
  const overdueAt = asked + INTEGRATION_CADENCE_HOURS.bingSignals * REPORT_STALE_MULTIPLIER * 3_600_000;
  return full.some(other => {
    const collected = other.collectedAt === null ? NaN : Date.parse(other.collectedAt);
    return collected > overdueAt || asked < keyChanged && collected >= keyChanged;
  });
}

/** A read of saved evidence only. No provider requests, probes, deliveries or
 * health writes occur here. Failure of one inventory leaves other providers
 * visible, with completeness explicitly unknown. */
export async function readIntegrationHealth(env: IngestEnv, nowMs = Date.now()): Promise<IntegrationHealthPayload> {
  const hiddenCapabilities = workspaceProfile(env) === 'hosted' ? ['ga4-realtime', 'ga4-comparison'] : [];
  const payload: IntegrationHealthPayload = { generatedAt: new Date(nowMs).toISOString(), available: true, items: [], events: [] };
  let eventRows: EventRow[] = [];
  const limitedProviders = new Set<string>();
  let observerAvailable = true;
  try {
    eventRows = await env.STORE.read(async (tx) => {
      await tx.query('SELECT 1 FROM noticeos.integration_capability_state LIMIT 1');
      // The newest transitions; a tie newest-started first, then by id.
      const rows = await tx.query<EventRow>(`SELECT e.workspace_id, e.event_id, t.provider, t.connection_revision, t.capability, COALESCE(t.asset_id, '') AS asset,
          t.target_id, t.family, e.recorded_at, e.started_at, e.kind
        FROM noticeos.integration_health_events e
        JOIN noticeos.capability_targets t ON t.workspace_id = e.workspace_id AND t.target_seq = e.target_seq
        WHERE e.evidence_source <> '${REALTIME_ATTEMPT_EVIDENCE}'
          AND t.capability <> ALL($1::text[])
          AND (t.capability <> 'mediavine-revenue' OR e.safe_code IS DISTINCT FROM 'incomplete-report')
        ORDER BY e.recorded_at DESC, e.started_at DESC, e.event_id COLLATE "C" LIMIT 100`, [hiddenCapabilities]);
      return rows.map(row => ({ ...row, recorded_at: javascriptInstant(row.recorded_at), started_at: javascriptInstant(row.started_at) }));
    });
  } catch { observerAvailable = false; payload.available = false; }
  const observed = new Map<string, StoredHealthRow>();
  const currentItems = new Map<string, IntegrationHealthItem>();
  let register: LaneRegister;
  let custom: Ga4CustomDimensionConfig;
  let panel: SerpPanelConfig;
  let today: string;
  let journeyConfig: JourneyConfig;
  let realtimeSchedule: { enabled: boolean; cron: string } = { enabled: true, cron: "* * * * *" };
  let mercurySchedule = { enabled: true, cron: '40 * * * *' };
  const adSenseJob = SCHEDULED_JOBS.find(job => job.id === 'adsense')!;
  let adSenseSchedule = scheduleFor(adSenseJob, {});
  try {
    const reads = await Promise.all(['config/integrations.json', 'config/ga4-custom-dimensions.json', 'config/serp-panel.json', 'config/constants.json', 'config/value-events.json'].map(file => getConfigDocument(env, file)));
    if (reads.slice(0, 3).some(read => read.source !== 'store' || read.version === null || !read.body || typeof read.body !== 'object')) throw new Error('Inventory unavailable');
    register = reads[0]!.body as LaneRegister;
    custom = reads[1]!.body as Ga4CustomDimensionConfig;
    panel = reads[2]!.body as SerpPanelConfig;
    today = dateInTimeZone(nowMs, savedOsTimeZone(reads[3]?.body, OS_TIME_ZONE));
    const schedules = (reads[3]?.body as { schedules?: ScheduleOverrides } | undefined)?.schedules;
    realtimeSchedule = schedules?.['ga4-realtime'] ?? realtimeSchedule;
    mercurySchedule = schedules?.mercury ?? mercurySchedule;
    adSenseSchedule = scheduleFor(adSenseJob, schedules ?? {});
    journeyConfig = (reads[4]!.body ?? {}) as JourneyConfig;
    if (!register.assets || typeof register.assets !== 'object') throw new Error('Inventory unavailable');
  } catch { return { ...payload, available: false }; }

  const realtimeCadenceMs = (cronIntervalMinutes(realtimeSchedule.cron) ?? 1) * 60_000;
  const add = async (spec: Spec) => {
    if (hiddenCapabilities.includes(spec.capability)) return;
    const def = definition(spec.connection.provider, spec.capability);
    const scope = await healthScope(spec.connection, spec.capability, spec.asset, spec.target, spec.family);
    const key = integrationScopeKey(scope);
    const saved = observed.get(key);
    const stored = spec.capability === 'mediavine-revenue' && saved?.safe_code === 'incomplete-report' ? undefined : saved;
    const { attemptedSince } = spec;
    if (attemptedSince && ![stored?.started_at, ...(spec.observations ?? []).map(item => item.startedAt)].some(at => at !== undefined && at >= attemptedSince)) return;
    const legacyUnverified = !spec.connection.demo && !spec.verifiedArchive && spec.observations !== undefined && spec.observations.length > 0 && !stored;
    // A source result cannot prove this connection recovered, but an unmatched
    // newer attempt does invalidate an older green monitoring result.
    const unrecordedAttempt = stored?.outcome !== 'failure' && spec.observations?.some(item =>
      item.attemptId !== stored?.attempt_id && Date.parse(item.startedAt) >= Date.parse(stored?.started_at ?? ''));
    // A demo connection never changes and records nothing but its runs, so
    // the runs the demo's simulator saves are its evidence.
    const observations = stored ? [observationFromRow(stored)] : spec.connection.demo || spec.verifiedArchive ? spec.observations ?? [] : [];
    const latestAt = observations.reduce<string | null>((latest, item) => !latest || item.startedAt > latest ? item.startedAt : latest, null);
    // A display's old success is idle, never an unattended freshness promise.
    // A failure stays visible however old it becomes.
    const requiredSince = spec.requiredSince !== undefined ? spec.requiredSince
      : def.trigger === 'demand' && latestAt && nowMs - Date.parse(latestAt) < (spec.capability === 'ga4-realtime' ? 60_000 : spec.capability === 'ga4-hourly' ? 1_800_000 : 600_000) ? latestAt : null;
    const setup = def.evidence === 'setup-only';
    const realtimeDelay = Math.max(realtimeCadenceMs,
      stored?.next_attempt_at ? Date.parse(stored.next_attempt_at) - Date.parse(stored.started_at) : 60_000);
    const obligation = spec.capability === 'ga4-comparison' ? new Date(nowMs - Math.max(realtimeDelay, 3_600_000) * 3).toISOString() : spec.capability === 'ga4-realtime' ? new Date(nowMs - realtimeDelay * 3).toISOString() : requiredSince;
    const projected = integrationCapabilityHealth({ scope, connection: !spec.connection.configured ? 'disconnected' : spec.paused ? 'paused' : 'connected',
      covered: !setup, observerAvailable: observerAvailable && !legacyUnverified && !unrecordedAttempt && !limitedProviders.has(spec.connection.provider), trigger: def.trigger, observations, requiredSince: obligation, nowMs,
      lastSuccessAt: stored?.last_success_finished_at });
    const unpublishedAt = spec.connection.configured && !spec.paused && observerAvailable && spec.unpublishedAt
      && Date.parse(spec.unpublishedAt) <= nowMs ? spec.unpublishedAt : null;
    const state = unpublishedAt ? (obligation !== null && Date.parse(unpublishedAt) < Date.parse(obligation) ? 'stale' : 'waiting')
      : setup && spec.connection.configured ? 'idle' : projected.state;
    // Public IDs are based on product identity, never on credentials or private targets.
    const id = await healthId([spec.connection.provider, spec.capability, spec.asset ?? '', spec.family ?? '', spec.detail ?? '']);
    const lastSuccess = unpublishedAt ? spec.lastSuccessAt : stored?.last_success_finished_at ?? projected.lastSuccessAt;
    const item: IntegrationHealthItem = { id, provider: spec.connection.provider, capability: spec.capability, label: def.label, asset: spec.asset ?? null,
      // `detail` is display text; nothing downstream parses it.
      detail: spec.detail ?? null, report: spec.report ?? null, reportDate: spec.reportDate ?? null, ...(spec.withoutCounts ? { withoutCounts: spec.withoutCounts } : {}), state, lastAttemptAt: unpublishedAt ?? projected.latest?.startedAt ?? null,
      lastSuccessAt: lastSuccess && Date.parse(lastSuccess) <= nowMs ? lastSuccess : null,
      nextAttemptAt: spec.nextAttemptAt ?? projected.latest?.nextAttemptAt ?? null,
      failure: unpublishedAt ? null : projected.latest?.failure ?? null, code: unpublishedAt ? null : projected.latest?.code ?? null,
      action: def.action, coverage: setup ? 'setup' : 'monitored' };
    payload.items.push(item); currentItems.set(key, item);
  };
  const fromLegacy = async (connection: HealthConnection, capability: string, asset: string, target: string, family: string, source: SignalRow): Promise<IntegrationObservation> => {
    const failure = source.status === 'error' ? healthFailure(source.error_code) : source.cut_short === 1 ? healthFailure('incomplete-report') : null;
    return { scope: await healthScope(connection, capability, asset, target, family), attemptId: source.id,
      startedAt: source.started_at, finishedAt: source.finished_at, outcome: failure ? 'failure' : 'success',
      failure: failure?.failure ?? null, code: failure?.code ?? null, nextAttemptAt: null };
  };
  const afterEdit = (connection: HealthConnection, at: string) => !connection.changedAt || Date.parse(at) >= Date.parse(connection.changedAt);
  const daily = async (connection: HealthConnection, capability: string, asset: string, target: string, lane: string, hours: number, paused: boolean, nextAttemptAt?: string | null, attemptedSince?: string | null) => {
    const { runs, success } = await readDailyRuns(env.STORE, asset, lane, target, connection.changedAt ?? null);
    const history = runs.filter(row => afterEdit(connection, row.started_at));
    await add({ connection, capability, asset, target, detail: lane === 'bing-webmaster' ? target.split('?')[0] : undefined, paused, nextAttemptAt, attemptedSince, requiredSince: since(nowMs, hours), lastSuccessAt: success?.finished_at, observations: await Promise.all(history.map(row => fromLegacy(connection, capability, asset, target, '', row))) });
  };
  const archive = async (connection: HealthConnection, capability: string, asset: string, target: string, lane: string, plan: { report: string; date?: string; cadenceDays: number; staleAfterHours?: number; afterFirstRun?: boolean; onlyWhenNamed?: boolean }[], paused: boolean, attemptedSince?: string | null) => {
    // Latest outcome of each exact report/date, plus its last successful attempt.
    // No age cut-off can make an unresolved failed date disappear.
    const scope = await healthScope(connection, capability, asset, target);
    const dated = plan.filter(item => item.date);
    const bounded = depthBoundedReports(lane);
    const history = (await env.STORE.read(tx => tx.query<Omit<DumpRow, 'cut_short'> & { cut_short: boolean }>(`SELECT *, (COUNT(*) OVER ())::int AS scope_count, (COUNT(*) FILTER (WHERE status = 'error' OR cut_short) OVER ())::int AS failure_count FROM (
      SELECT *, (ROW_NUMBER() OVER (PARTITION BY report ORDER BY requested_at DESC, report_date DESC, run_seq DESC))::int AS family_rank FROM (
      SELECT id, asset, integration, property_ref, credential_ref, report, report_date, requested_at, finished_at, status, error_code, cut_short, run_seq,
        FIRST_VALUE(CASE WHEN status IN ('success','unchanged') AND NOT cut_short THEN finished_at END) OVER (PARTITION BY report, report_date ORDER BY CASE WHEN status IN ('success','unchanged') AND NOT cut_short THEN 0 ELSE 1 END, requested_at DESC, run_seq DESC) AS last_success_at,
        ROW_NUMBER() OVER (PARTITION BY report, report_date ORDER BY requested_at DESC, CASE WHEN status = 'error' OR cut_short THEN 0 ELSE 1 END, run_seq DESC) AS rank
      FROM (SELECT run_id AS id, asset_id AS asset, integration, property_ref, credential_ref, report, report_date, requested_at, finished_at, status, error_code, run_seq,
          provider_truncated AND NOT report = ANY($9::text[]) AS cut_short
        FROM noticeos.archive_runs WHERE asset_id = $1 AND integration = $2 AND property_ref = $3 AND ($4::timestamptz IS NULL OR requested_at >= $4::timestamptz)) runs
      ) latest WHERE rank = 1 AND report = ANY($5::text[])
    ) families WHERE status = 'error' OR cut_short OR (report, report_date) IN (SELECT * FROM unnest($6::text[], $7::date[])) OR (family_rank = 1 AND report = ANY($8::text[]))
    ORDER BY CASE WHEN status = 'error' OR cut_short THEN 0 ELSE 1 END, requested_at DESC, run_seq DESC LIMIT 256`,
    [asset, lane, target, connection.changedAt || null, [...new Set(plan.map(item => item.report))], dated.map(item => item.report), dated.map(item => item.date!), plan.filter(item => !item.date).map(item => item.report), bounded])))
      .map(row => ({ ...row, cut_short: row.cut_short ? 1 : 0, requested_at: javascriptInstant(row.requested_at), finished_at: javascriptInstant(row.finished_at), last_success_at: row.last_success_at === null ? null : javascriptInstant(row.last_success_at) }));
    // A capped list says so as a value, failures first, and its action opens
    // the full history.
    if ((history[0]?.scope_count ?? 0) > history.length) {
      const def = definition(connection.provider, capability);
      payload.items.push({ id: await healthId([connection.provider, capability, asset, target, 'overflow']), provider: connection.provider, capability, label: def.label, asset, report: null, reportDate: null, detail: null, overflow: { target: scope.target, shown: history.length, total: history[0]!.scope_count, atLeast: false, unresolvedFailures: history[0]!.failure_count }, state: 'unknown', lastAttemptAt: null, lastSuccessAt: null, nextAttemptAt: null, failure: 'monitoring', code: 'monitoring', action: 'Inspect report history for the full archive.', coverage: 'monitored' });
    }
    const families = new Map(plan.map(item => [item.report, item]));
    const wanted = new Map<string, { report: string; date: string; cadenceDays: number; staleAfterHours?: number; onlyWhenNamed?: boolean; row?: DumpRow }>();
    for (const item of plan) {
      // A family with no fixed date is represented by its NEWEST attempt. The
      // history is ordered failures first, so a plain find would stand an old
      // failed date in for the family and hide what it collected since; that
      // failed date keeps its own item below either way.
      const row = (item.date ? undefined : history.find(row => row.report === item.report && row.family_rank === 1))
        ?? history.find(row => row.report === item.report && (!item.date || row.report_date === item.date));
      // It waits for another report first, or for a list that names it, so before its first run nothing is owed.
      if (item.afterFirstRun && !row) continue;
      const date = item.date ?? row?.report_date ?? '';
      wanted.set(familyKey(item.report, date), { ...item, date, row });
    }
    for (const row of history) {
      const planItem = families.get(row.report);
      if ((row.status === 'error' || row.cut_short === 1) && planItem) wanted.set(familyKey(row.report, row.report_date), { ...planItem, date: row.report_date, row });
    }
    if (observerAvailable) {
      // Select current obligations and unresolved failures before applying the
      // bound. Resolved historical dates never consume current health coverage,
      // and neither do journey reports: `journeys` below judges those.
      const states = await env.STORE.read(tx => healthStates(tx,
        `t.provider = $1 AND t.connection_revision = $2 AND t.capability = $3 AND t.target_id = $4
          AND (s.outcome = 'failure' AND NOT starts_with(t.family, '["journeys-') OR t.family = ANY($5::text[])) AND ${assetIs(asset, 6)}`,
        [scope.provider, scope.connection, capability, scope.target, [...wanted.keys()], ...assetParam(asset)], 257));
      if (states.length > 256) {
        payload.items.push({ id: await healthId([connection.provider, capability, asset, target, 'monitor-overflow']), provider: connection.provider, capability, label: definition(connection.provider, capability).label, asset, report: null, reportDate: null, detail: null, overflow: { target: scope.target, shown: 256, total: states.length, atLeast: true }, state: 'unknown', lastAttemptAt: null, lastSuccessAt: null, nextAttemptAt: null, failure: 'monitoring', code: 'monitoring', action: 'Review report history for the full backlog.', coverage: 'monitored' });
      }
      // Runs of a depth-bounded family recorded before its depth counted as
      // complete stored an incomplete-report failure against a successful
      // archive run; they read as the success they were. A partial panel's
      // failure names its own error run and stays a failure.
      const recorded = states.filter(row => row.outcome === 'failure' && row.safe_code === 'incomplete-report'
        && row.evidence_source === 'archive_runs' && bounded.includes(familyReport(row.family) ?? ''));
      if (recorded.length > 0) {
        const complete = new Set((await env.STORE.read(tx => tx.query<{ id: string }>(
          `SELECT run_id::text AS id FROM noticeos.archive_runs WHERE run_id::text = ANY($1::text[]) AND status IN ('success','unchanged')`,
          [recorded.map(row => row.evidence_id)]))).map(row => row.id));
        states.forEach((row, index) => {
          if (recorded.includes(row) && complete.has(row.evidence_id)) {
            states[index] = { ...row, outcome: 'success', failure_kind: null, safe_code: null, last_success_started_at: row.started_at, last_success_finished_at: row.finished_at };
          }
        });
      }
      for (const row of states.slice(0, 256)) {
        observed.set(integrationScopeKey(observationFromRow(row).scope), row);
        if (row.outcome !== 'failure') continue;
        const family: unknown = JSON.parse(row.family);
        if (!Array.isArray(family) || typeof family[0] !== 'string' || typeof family[1] !== 'string') throw new Error('Invalid report identity');
        const planItem = families.get(family[0]);
        if (planItem && !wanted.has(row.family)) wanted.set(row.family, { ...planItem, date: family[1], row: history.find(item => item.report === family[0] && item.report_date === family[1]) });
      }
      const network = CURRENT_STATE_ARCHIVES.has(lane)
        ? states.slice(0, 256).filter(row => row.outcome === 'failure' && row.failure_kind === 'network')
        : [];
      if (network.length > 0) {
        // The newest attempt of each report, for this asset on this connection,
        // that did not fail at the network. Across the asset's targets: a night
        // the site list never arrived files its failures under the bare domain,
        // and every later snapshot under the verified site it stood in for.
        // A report's families are the JSON text collection-attempt.ts writes
        // (`["report","date","",""]`), so each begins with its report's prefix.
        const reports = [...new Set(network.flatMap(row => familyReport(row.family) ?? []))];
        const answered = await env.STORE.read(tx => tx.query<{ report: string; answeredAt: string | null }>(
          `SELECT r.report, (SELECT max(s.started_at)
               FROM noticeos.capability_targets t
               JOIN noticeos.integration_capability_state s ON s.workspace_id = t.workspace_id AND s.target_seq = t.target_seq
              WHERE t.provider = $1 AND t.connection_revision = $2 AND t.capability = $3 AND starts_with(t.family, r.prefix)
                AND s.failure_kind IS DISTINCT FROM 'network' AND ${assetIs(asset, 6)}) AS "answeredAt"
             FROM unnest($4::text[], $5::text[]) AS r(report, prefix)`,
          [scope.provider, scope.connection, capability, reports, reports.map(report => `[${JSON.stringify(report)},`), ...assetParam(asset)]));
        const answeredAt = new Map(answered.flatMap(row => row.answeredAt === null ? [] : [[row.report, javascriptInstant(row.answeredAt)] as const]));
        for (const row of network) {
          const report = familyReport(row.family);
          if (report !== null && (answeredAt.get(report) ?? '') > row.started_at) wanted.delete(row.family);
        }
      }
    }
    for (const [family, item] of wanted) {
      const observations = item.row ? [await fromLegacy(connection, capability, asset, target, family, { ...item.row, started_at: item.row.requested_at })] : [];
      // Weekly Bing snapshots predate capability observations. A stored
      // credential has an edit time that the archive query already checks.
      const verifiedArchive = lane === 'bing-webmaster' && (item.report === 'pages' || item.report === 'queries')
        && connection.changedAt !== null && item.row?.credential_ref === `store:${BING_CREDENTIAL_REF}`
        && item.row.status !== 'error' && item.row.cut_short === 0;
      await add({ connection, capability, asset, target, family, detail: [item.report, item.date, ...(lane === 'bing-webmaster' ? [target.split('?')[0]] : [])].filter(Boolean).join(' · '),
        report: item.report || undefined, reportDate: /^\d{4}-\d{2}-\d{2}$/.test(item.date) ? item.date : undefined, paused,
        // Whether a site is still asked for such a report is not known here, so its age is no fault.
        requiredSince: item.onlyWhenNamed ? null : item.staleAfterHours === undefined ? since(nowMs, item.cadenceDays * 24) : new Date(nowMs - item.staleAfterHours * 3_600_000).toISOString(), observations, verifiedArchive, attemptedSince, lastSuccessAt: item.row?.last_success_at });
    }
  };

  /**
   * One item per saved journey Google Analytics counts. A journey is a dozen
   * archive reports, each named by a hash of its request, and the names of the
   * rolling periods change every day; so the item is the period that decides
   * the journey's state: a failed one first, else the newest attempt.
   */
  const journeys = async (connection: HealthConnection, target: GooglePropertyTarget, paused: boolean) => {
    const capability = 'ga4-archive';
    const plans = await journeyArchivePlans(env.STORE, target, assetJourneyDefinitions(journeyConfig, target.asset), nowMs);
    if (plans.length === 0) return;
    const due = plans.flatMap(plan => plan.periods.flat());
    const runs = await env.STORE.read(tx => tx.query<Omit<SignalRow, 'cut_short'> & { report: string; report_date: string; provider_rows: number }>(
      `SELECT DISTINCT ON (report, report_date) run_id AS id, asset_id AS asset, integration, property_ref, credential_ref, report, report_date::text AS report_date,
              requested_at AS started_at, finished_at, status, error_code, provider_rows
         FROM noticeos.archive_runs
        WHERE asset_id = $1 AND integration = 'ga4' AND property_ref = $2 AND ($3::timestamptz IS NULL OR requested_at >= $3::timestamptz)
          AND (report, report_date) IN (SELECT * FROM unnest($4::text[], $5::date[]))
        ORDER BY report, report_date, requested_at DESC, CASE WHEN status = 'error' THEN 0 ELSE 1 END, run_seq DESC`,
      [target.asset, target.propertyRef, connection.changedAt || null, due.map(item => item.report), due.map(item => item.date)]));
    const runOf = new Map(runs.map(row => [familyKey(row.report, row.report_date), { ...row, started_at: javascriptInstant(row.started_at), finished_at: javascriptInstant(row.finished_at) }]));
    const scope = await healthScope(connection, capability, target.asset, target.propertyRef);
    const states = observerAvailable ? await env.STORE.read(tx => healthStates(tx,
      `t.provider = $1 AND t.connection_revision = $2 AND t.capability = $3 AND t.target_id = $4 AND t.family = ANY($5::text[]) AND ${assetIs(target.asset, 6)}`,
      [scope.provider, scope.connection, capability, scope.target, due.map(item => familyKey(item.report, item.date)), ...assetParam(target.asset)], due.length)) : [];
    const stateOf = new Map(states.map(row => [row.family, row]));
    for (const { definition: journey, periods } of plans) {
      // Yesterday's report answers for a rolling period until today's is asked.
      const current = periods.map(options => {
        const [first] = options;
        const { report, date } = options.find(item => runOf.has(familyKey(item.report, item.date)) || stateOf.has(familyKey(item.report, item.date))) ?? first!;
        const family = familyKey(report, date);
        return { family, date, run: runOf.get(family), state: stateOf.get(family) };
      });
      const attemptedAt = (period: (typeof current)[number]) => [period.state?.started_at, period.run?.started_at].filter((at): at is string => at !== undefined).sort().at(-1) ?? '';
      const failed = (period: (typeof current)[number]) => Number(period.state?.outcome === 'failure');
      const [shown] = [...current].sort((a, b) => failed(b) - failed(a) || attemptedAt(b).localeCompare(attemptedAt(a)));
      const succeeded = current.flatMap(period => period.state?.last_success_finished_at ?? []).sort().at(-1) ?? null;
      if (shown!.state) observed.set(integrationScopeKey(observationFromRow(shown!.state).scope), { ...shown!.state, last_success_finished_at: succeeded });
      await add({ connection, capability, asset: target.asset, target: target.propertyRef, family: shown!.family, paused,
        detail: `${journey.label} · ${shown!.date}`, report: `journeys-${journey.id}`, reportDate: shown!.date,
        withoutCounts: current.filter(({ run }) => run && run.status !== 'error' && run.provider_rows === 0).length,
        requiredSince: since(nowMs, 24),
        observations: shown!.run ? [await fromLegacy(connection, capability, target.asset, target.propertyRef, shown!.family, shown!.run)] : [] });
    }
  };

  for (const provider of Object.keys(INTEGRATION_MONITORS) as IntegrationProviderId[]) {
    const providerStart = payload.items.length;
    try {
      const credential = await resolveCredential(env, provider);
      const connection = await healthConnection(env, provider, credential);
      if (observerAvailable) {
        const excluded = [...hiddenCapabilities, ...INTEGRATION_MONITORS[provider].filter(def => def.evidence === 'signal_dump_runs').map(def => def.id)];
        const states = await env.STORE.read(tx => healthStates(tx,
          `t.provider = $1 AND t.connection_revision = $2 AND t.capability <> ALL($3::text[])`, [provider, connection.revision, excluded], 2049));
        if (states.length > 2048) { limitedProviders.add(provider); payload.available = false; }
        for (const row of states.slice(0, 2048)) observed.set(integrationScopeKey(observationFromRow(row).scope), row);
      }
      const defs = INTEGRATION_MONITORS[provider];
      if (!connection.configured) {
        for (const def of defs) await add({ connection, capability: def.id });
        continue;
      }
      for (const def of defs.filter(def => def.trigger === 'setup' || (def.trigger === 'event' && !['google-discovery', 'discord-delivery', 'dataforseo-credit', 'portfolio-brief'].includes(def.id)))) await add({ connection, capability: def.id });
      if (provider === 'google') {
        for (const family of ['Analytics', 'Search Console']) await add({ connection, capability: 'google-discovery', family, detail: family });
        const google = await resolveGoogleCredential(env);
        const targets = connection.demo ? [] : googleTargets(google, google.source, googleCredentialResolver(env), register);
        for (const target of targets) {
          const paused = cellDeclined(register.assets[target.asset]?.[target.integration]);
          const nextAttemptAt = target.integration === 'ga4' ? await ga4CoreCooldown(env.STORE, target.propertyRef, nowMs) : null;
          if (target.integration === 'ga4') {
            await add({ connection, capability: 'ga4-realtime', asset: target.asset, target: target.propertyRef, paused: paused || !realtimeSchedule.enabled });
            await add({ connection, capability: 'ga4-comparison', asset: target.asset, target: target.propertyRef,
              paused: paused || !realtimeSchedule.enabled, nextAttemptAt });
          }
          await daily(connection, `${target.integration}-daily`, target.asset, target.propertyRef, target.integration, INTEGRATION_CADENCE_HOURS.googleSignals, paused, nextAttemptAt);
          await archive(connection, `${target.integration}-archive`, target.asset, target.propertyRef, target.integration, await integrationArchivePlan(env.STORE, target, nowMs, custom), paused);
          if (target.integration === 'ga4') await journeys(connection, target, paused);
        }
        // A demo connection reads the properties the register maps, as a
        // sign-in does, and records their daily counts; it keeps no archive.
        if (connection.demo) for (const integration of ['ga4', 'gsc'] as const) for (const { asset, ref } of registerMappedAssets(integration, register)) {
          const paused = cellDeclined(register.assets[asset]?.[integration]);
          if (integration === 'ga4') for (const capability of ['ga4-realtime', 'ga4-comparison']) await add({ connection, capability, asset, target: ref, paused: paused || !realtimeSchedule.enabled });
          await daily(connection, `${integration}-daily`, asset, ref, integration, INTEGRATION_CADENCE_HOURS.googleSignals, paused);
        }
      } else if (provider === 'bing-webmaster') {
        for (const target of await loadBingPortfolioCandidates(env.STORE)) {
          const mapped = bingSiteMapping(target.asset, target.domain, null, register)?.value;
          const refs = mapped ? [{ ref: mapped, attemptedSince: null }] : await bingInventory(env, target.asset, target.domain, connection.changedAt);
          const paused = cellDeclined(register.assets[target.asset]?.['bing-webmaster']);
          for (const { ref, attemptedSince } of refs) {
            await daily(connection, 'bing-daily', target.asset, ref, 'bing-webmaster', INTEGRATION_CADENCE_HOURS.bingSignals, paused, null, attemptedSince);
            if (!connection.demo) await archive(connection, 'bing-archive', target.asset, ref, 'bing-webmaster', BING_ARCHIVE_FAMILIES, paused, attemptedSince);
          }
        }
      } else if (provider === 'dataforseo') {
        await add({ connection, capability: 'dataforseo-credit' });
        for (const target of await dataForSeoCandidates(env.STORE)) await archive(connection, 'dataforseo-research', target.asset, dataForSeoTarget(target, '', register).propertyRef, 'dataforseo',
          dataForSeoFamiliesFor(target.asset, today, panel, [DATAFORSEO_AI_MODE_REPORT]).map(report => ({ report, cadenceDays: DATAFORSEO_REPORT_CADENCE_DAYS[report] ?? 7, staleAfterHours: (DATAFORSEO_REPORT_CADENCE_DAYS[report] ?? 7) * 24 + DATAFORSEO_OVERDUE_GRACE_HOURS, afterFirstRun: DATAFORSEO_COMPETITOR_REPORTS.includes(report) || report === DATAFORSEO_AI_MODE_REPORT, onlyWhenNamed: report === DATAFORSEO_AI_MODE_REPORT })), cellDeclined(register.assets[target.asset]?.dataforseo));
      } else if (provider === 'clarity') {
        const tokens = resolveClarityTokens(credential.fields.CLARITY_TOKENS);
        for (const target of await clarityCandidates(env.STORE)) if (tokens.has(target.asset)) await archive(connection, 'clarity-export', target.asset, target.domain, 'clarity', [{ report: CLARITY_REPORT, cadenceDays: 1 }], cellDeclined(register.assets[target.asset]?.clarity));
      } else if (provider === 'posthog') {
        // One daily obligation per family an asset is actually due: a key AND a
        // saved region + project; funnels only where some are declared. The
        // account's one key is a key for every site.
        const keys = resolvePosthogKeys(credential.fields[POSTHOG_KEY_SLOT]);
        const accountKey = Boolean(credential.fields[POSTHOG_ACCOUNT_KEY_SLOT]);
        for (const target of await posthogCandidates(env.STORE)) {
          if (!accountKey && !keys.has(target.asset)) continue;
          const read = posthogSettings(target.asset, register);
          if (!read.ok) continue;
          const plan = POSTHOG_FAMILIES.filter((family) => family !== 'funnels' || read.settings.funnels.length > 0)
            .map((report) => ({ report, cadenceDays: 1 }));
          await archive(connection, 'posthog-archive', target.asset, `${read.settings.host}:${read.settings.projectId}`, 'posthog', plan, cellDeclined(register.assets[target.asset]?.posthog));
        }
      } else if (provider === 'crux') {
        // One daily reading per site the page-speed job reads.
        for (const site of await eligibleAssets(env)) {
          await add({ connection, capability: CRUX_DAILY_CAPABILITY, asset: site.asset, target: site.domain,
            paused: cellDeclined(register.assets[site.asset]?.crux), requiredSince: since(nowMs, INTEGRATION_CADENCE_HOURS.cruxSignals) });
        }
      } else if (provider === 'local-model') {
        await add({ connection, capability: 'portfolio-brief', requiredSince: null });
      } else if (provider === 'mercury') {
        await add({ connection, capability: 'mercury-banking', paused: !mercurySchedule.enabled,
          requiredSince: since(nowMs, (cronIntervalMinutes(mercurySchedule.cron) ?? 60) / 60) });
      } else if (provider === 'adsense') {
        const eligible = new Set((await eligibleAssets(env)).map(({ asset }) => asset));
        for (const { asset, site, paused } of adSenseAssignments(register)) {
          if (!eligible.has(asset)) continue;
          await add({ connection, capability: ADSENSE_REVENUE_CAPABILITY, asset, target: site,
            paused: paused || !adSenseSchedule.enabled,
            requiredSince: since(nowMs, (cronIntervalMinutes(adSenseSchedule.cron) ?? 1440) / 60) });
        }
      } else if (provider === 'stripe') {
        const mapping = readStripeProductMapping(register.stripeProducts);
        const targets = mapping
          ? stripeProductTargets(mapping).map((target) => ({ ...target, paused: false }))
          : Object.entries(register.assets).flatMap(([asset, lanes]) => {
              const cell = lanes?.[STRIPE_LANE];
              const account = cell?.stripeAccountId;
              return typeof account === 'string' && account !== '' ? [{ asset, account, paused: cellDeclined(cell) }] : [];
            });
        const capabilities = mapping ? [STRIPE_REVENUE_CAPABILITY] : [STRIPE_REVENUE_CAPABILITY, 'stripe-subscriptions'];
        for (const { asset, account, paused } of targets) {
          for (const capability of capabilities) {
            const observations: IntegrationObservation[] = [];
            if (connection.demo) {
              const [saved] = await env.STORE.read(tx => tx.query<{ at: string | null }>(capability === STRIPE_REVENUE_CAPABILITY
                ? `SELECT MAX(recorded_at)::text AS at FROM noticeos.current_revenue WHERE asset_id = $1 AND account_ref = $2 AND source = 'stripe' AND recorded_at <= $3::timestamptz`
                : `SELECT MAX(observed_at)::text AS at FROM noticeos.stripe_subscription_snapshots WHERE asset_id = $1 AND account_ref = $2 AND observed_at <= $3::timestamptz`,
              [asset, account, new Date(nowMs).toISOString()]));
              if (saved?.at) {
                const at = javascriptInstant(saved.at);
                observations.push({ scope: await healthScope(connection, capability, asset, account, ''),
                  attemptId: `synthetic-${capability}-${at}`, startedAt: at, finishedAt: at, outcome: 'success', failure: null, code: null, nextAttemptAt: null });
              }
            }
            await add({ connection, capability, asset, target: account,
              paused, requiredSince: capability === STRIPE_REVENUE_CAPABILITY ? since(nowMs, 24) : new Date(nowMs - STRIPE_SUBSCRIPTION_MAX_AGE_HOURS * 3_600_000).toISOString(), observations: connection.demo ? observations : undefined });
          }
        }
      } else if (provider === 'calendar') {
        const raw: unknown = JSON.parse(credential.fields.CALENDAR_FEEDS ?? '{}');
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid feed inventory');
        const feeds = parseFeedTargets(credential.fields.CALENDAR_FEEDS);
        if (Object.keys(raw).length !== feeds.length) throw new Error('Invalid feed inventory');
        for (const feed of feeds) await add({ connection, capability: 'calendar-feed', target: feed.url ?? feed.label, family: feed.label, detail: feed.label });
      } else if (provider === 'discord') {
        const saved = webhookRouting(credential.fields);
        if (!saved) throw new Error('Webhook settings unavailable');
        for (const destination of saved.destinations) {
          await add({ connection, capability: 'discord-delivery', target: destination.url,
            detail: credential.fields.NOTIFICATION_WEBHOOKS ? destination.label : undefined });
        }
      } else if (provider === 'mediavine') {
        for (const [asset, lanes] of Object.entries(register.assets)) {
          const config = lanes?.['ad-network'];
          if (typeof config?.mediavineSiteId !== 'string') continue;
          const target = config.mediavineSiteId;
          // The site's attempts (a run is known by its own text id), its retry
          // time and its latest success since the connection last changed.
          const stored = await env.STORE.read(async (tx) => ({
            history: await tx.query<{ id: string; attempted_at: string; outcome: string; report_date: string }>(
              `SELECT run_id AS id, attempted_at, outcome, end_date::text AS report_date FROM noticeos.mediavine_runs
                WHERE asset_id = $1 AND site_id = $2 ORDER BY attempted_at DESC, run_seq DESC LIMIT 50`, [asset, target]),
            retry: (await tx.query<{ next_attempt_at: string | null }>(
              'SELECT next_attempt_at FROM noticeos.mediavine_state WHERE asset_id = $1 AND site_id = $2', [asset, target]))[0],
            success: (await tx.query<{ attempted_at: string }>(
              `SELECT attempted_at FROM noticeos.mediavine_runs
                WHERE asset_id = $1 AND site_id = $2 AND outcome = 'success' AND ($3::timestamptz IS NULL OR attempted_at >= $3::timestamptz)
                ORDER BY attempted_at DESC LIMIT 1`, [asset, target, connection.changedAt || null]))[0],
          }));
          const history = stored.history.map(row => ({ ...row, attempted_at: javascriptInstant(row.attempted_at) })).filter(row => afterEdit(connection, row.attempted_at));
          const retryAt = stored.retry?.next_attempt_at ? javascriptInstant(stored.retry.next_attempt_at) : null;
          const latest = history[0];
          const unpublished = latest?.outcome === 'incomplete' ? latest : null;
          const observations = await Promise.all(history.filter(row => row.outcome !== 'incomplete')
            .map(row => fromLegacy(connection, 'mediavine-revenue', asset, target, '', { id: row.id, asset, integration: provider,
              property_ref: target, started_at: row.attempted_at, finished_at: row.attempted_at,
              status: row.outcome === 'success' ? 'success' : 'error', error_code: 'provider', credential_ref: '' })));
          const success = stored.success ? javascriptInstant(stored.success.attempted_at) : undefined;
          await add({ connection, capability: 'mediavine-revenue', lastSuccessAt: success, asset, target, paused: !mediavineSyncOn(config),
            requiredSince: new Date(nowMs - 36 * 3_600_000).toISOString(), observations, nextAttemptAt: retryAt,
            ...(unpublished ? { unpublishedAt: unpublished.attempted_at, reportDate: unpublished.report_date } : {}) });
        }
      }
      if ((await healthConnection(env, provider)).revision !== connection.revision) throw new Error('Connection changed');
    } catch {
      payload.items.splice(providerStart);
      for (const [key, item] of currentItems) if (item.provider === provider) currentItems.delete(key);
      payload.available = false;
      payload.items.push({ id: `unknown-${provider}`, provider, capability: 'inventory', label: 'Monitoring unavailable', asset: null, detail: null, report: null, reportDate: null, state: 'unknown', lastAttemptAt: null, lastSuccessAt: null, nextAttemptAt: null, failure: 'monitoring', code: 'monitoring', action: 'Check the Notice service and connection settings.', coverage: 'gap' });
    }
  }
  for (const [asset, lanes] of Object.entries(register.assets)) for (const [lane, cell] of Object.entries(lanes ?? {})) {
    const gap = INTEGRATION_MONITORING_GAPS[lane];
    if (!gap || cellDeclined(cell) || cell.status === 'needs-setup') continue;
    payload.items.push({ id: await healthId([asset, lane]), provider: lane, capability: lane, label: String(register.catalog?.find(item => item.id === lane)?.label ?? lane), asset, detail: null, report: null, reportDate: null, state: 'unmonitored', lastAttemptAt: null, lastSuccessAt: null, nextAttemptAt: null, failure: null, code: gap, action: 'Review this source’s setup and monitoring coverage.', coverage: 'gap' });
  }
  for (const event of eventRows) {
    const item = currentItems.get(integrationScopeKey({ workspace: event.workspace_id, provider: event.provider, connection: event.connection_revision, capability: event.capability, asset: event.asset, target: event.target_id, family: event.family }));
    if (item && Date.parse(event.recorded_at) <= nowMs) payload.events.push({ id: event.event_id, itemId: item.id, provider: item.provider, label: item.label, asset: item.asset, at: event.recorded_at, kind: event.kind,
      ...(event.capability === 'ga4-realtime' && event.kind === 'failed' && event.started_at < event.recorded_at ? { since: event.started_at } : {}) });
  }
  return payload;
}
