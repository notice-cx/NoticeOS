import { WorkerEntrypoint } from 'cloudflare:workers';
import { openWorkspaceStore, type WorkspaceStore } from '@noticeos/postgres';
import { openWorkspaceServiceGrant } from '@noticeos/postgres/service-grant';
import { OS_TIME_ZONE, savedOsTimeZone } from '@noticeos/contract';
import { Cron } from 'croner';
import { workspaceProfile } from '../../../scripts/product-env.mjs';
import { createWorkspaceAdmission } from '../../../scripts/workspace-admission.mjs';
import { CUSTOMER_CAPACITY_URL, CUSTOMER_COLLECTION_HEALTH_URL, CUSTOMER_ERASED_FILES_URL, CUSTOMER_GOOGLE_ARCHIVE_PLAN_URL, customerArchive, customerJobStep, customerJobSubject, customerSchedules, isCustomerJob,
  type CustomerGoogleArchiveTarget } from '../../../scripts/customer-collection.mjs';
import { approvedWebhook, customerCollectionPolicy, isCustomerDataForSeoJob, PAID_COLLECTION_WINDOW_MS, PAID_PART_LIMIT_MS, selectedCustomerCounter, selectedCustomerPull, selectedCustomerSite } from '../../../scripts/customer-collection-policy.mjs';
import { DATAFORSEO_REPORT_PATHS, dataForSeoPaidTimeoutMs } from '../../../scripts/customer-dataforseo-egress.mjs';
import { readBoundedJsonText } from '../../../scripts/bounded-json-body.mjs';
import { readCollectorConfigs } from './config-store.js';
import { ruleConfigFromConstants, runAssetZeroPulse, runFreshnessCheck } from './db.js';
import { checkSearchTraffic } from './search-traffic-alerts.js';
import { eligibleAssets, runUptimeChecks } from './hygiene.js';
import { googleCredentialResolver, googleTargets, runGoogleSignals } from './google-signals.js';
import { runHostedLiveTraffic } from './ga4-realtime.js';
import { sweepLiveMinutes } from './live-traffic-store.js';
import { resolveGoogleCredential } from './google-oauth.js';
import { isGa4VisitorReport } from '@noticeos/contract/signal-families';
import { collectGa4PastDays, failedPastDays, runGa4JourneyDumps, runSignalDumps, type Ga4CustomDimensionConfig } from './signal-dumps.js';
import { googleAccessToken, googleAuthCacheKey, type GoogleAuth } from './google-auth.js';
import type { JourneyConfig } from './ga4-journeys.js';
import { recordCustomerHealthHistory, runCustomerSiteCheck } from './customer-site-health.js';
import { readIntegrationHealth } from './integration-health-read.js';
import { readCapacityInventory } from './capacity.js';
import { answerErasedFiles, erasedFoldersOf } from './erased-files.js';
import { runNotifier } from './notifier.js';
import { checkBackupAlert } from './backup-alerts.js';
import { checkCollectionPermission } from './permission-alerts.js';
import { runWatchWindows } from './watch-windows.js';
import { laneDeclined, type LaneRegister } from './lane-mapping.js';
import { runBingSignals } from './bing-signals.js';
import { runMediavine } from './mediavine.js';
import { runStripeRevenue } from './stripe.js';
import { runMercuryBanking } from './mercury.js';
import { runAdSenseRevenue } from './adsense.js';
import { runTempoMpp } from './tempo-mpp.js';
import { storedTempoSaleSites } from './tempo-sale-tokens.js';
import { runCruxVitals } from './crux.js';
import { runPullAdapter, type PullAssetConfig } from './pull.js';
import { runCountersScrape, type CountersConfig } from './counters.js';
import { runPosthogDumps } from './posthog-dumps.js';
import { runClarityDumps } from './clarity-dumps.js';
import { runCustomerDataForSeo } from './customer-dataforseo.js';
import { isolateState } from './isolate-state.js';
import { customerFetch } from './customer-egress-failure.js';
import { readPortfolioBrief, refreshPortfolioBrief } from './portfolio-brief.js';
import { PORTFOLIO_BRIEF_FRESHNESS_MS, PORTFOLIO_BRIEF_MAX_BYTES, portfolioBriefRunOutcome, type PortfolioBriefEvidence } from '@noticeos/contract/portfolio-brief';

interface ScheduleEnv extends IngestEnv {
  NOTICEOS_WORKSPACE_DATABASE_URL?: string;
  NOTICEOS_SCHEDULE_GRANT_DB?: { connectionString: string };
  NOTICEOS_CUSTOMER_COLLECTION?: string;
  NOTICEOS_BACKUP_WORKSPACE?: string;
  NOTICEOS_CUSTOMER_PAID_SCHEDULE?: boolean;
  /** Answers whether something a person asked for waits behind this workspace's running job. */
  NOTICEOS_PERSON_WAITING?: { fetch(input: string): Promise<Response> };
  NOTICEOS_EGRESS_PROOF?: string;
}
// A part of a paid collection starts no call this close to its limit: the
// longest answer still fits, with a minute to save it.
const PAID_PART_CLOSING_MS = dataForSeoPaidTimeoutMs(DATAFORSEO_REPORT_PATHS.panel) + 60_000;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const denied = () => new Response(null, { status: 403 });
const MESSAGE_PASSES = 20;
const BODY_BYTES = 4096;
// A briefing's body also carries the evidence the Tower gathered for it.
const BRIEFING_BODY_BYTES = BODY_BYTES + PORTFOLIO_BRIEF_MAX_BYTES;
// Only admitted archive calls share these tokens. Reading the current credential first
// changes the key on rotation, and missing, expired and rejected grants are never reused.
const googleArchiveTokens = new Map<string, { accessToken: string; expiresAt: number }>();
isolateState('Customer Google archive tokens', { forget: () => googleArchiveTokens.clear(), held: () => googleArchiveTokens.size > 0 });

function archiveAuthorization(workspaceId: string) {
  let used: { key: string; accessToken: string } | undefined;
  return {
    async accessToken(auth: GoogleAuth, scope: string, nowMs: number, fetchImpl: typeof fetch) {
      const key = `${workspaceId}/${googleAuthCacheKey(auth, scope)}`;
      const cached = googleArchiveTokens.get(key);
      if (cached && cached.expiresAt > nowMs) {
        used = { key, accessToken: cached.accessToken };
        return cached.accessToken;
      }
      googleArchiveTokens.delete(key);
      let lifetime = 0;
      const accessToken = await googleAccessToken(auth, scope, nowMs, fetchImpl, seconds => { lifetime = seconds; });
      const expiresAt = nowMs + Math.min(lifetime * 1000 - 30_000, 5 * 60_000);
      if (expiresAt > nowMs) {
        if (googleArchiveTokens.size >= 64) googleArchiveTokens.delete(googleArchiveTokens.keys().next().value!);
        googleArchiveTokens.set(key, { accessToken, expiresAt });
      }
      used = { key, accessToken };
      return accessToken;
    },
    reject() {
      if (used && googleArchiveTokens.get(used.key)?.accessToken === used.accessToken) googleArchiveTokens.delete(used.key);
    },
  };
}

async function readGoogleArchiveTargets(env: IngestEnv): Promise<CustomerGoogleArchiveTarget[]> {
  const google = await resolveGoogleCredential(env);
  if (!google.connected) return [];
  const { documents } = await readCollectorConfigs(env, ['config/constants.json', 'config/integrations.json']);
  const register = documents['config/integrations.json'] as LaneRegister | undefined;
  const assets = new Set((await env.STORE.read(tx => tx.query<{ asset_id: string }>(
    "SELECT asset_id FROM noticeos.assets WHERE NOT is_os AND status <> 'retired'"))).map(row => row.asset_id));
  return googleTargets(google, google.source, googleCredentialResolver(env), register,
    savedOsTimeZone(documents['config/constants.json'], OS_TIME_ZONE))
    .filter(target => assets.has(target.asset) && !laneDeclined(target.asset, target.integration, register))
    .map(target => ({ asset: target.asset, provider: target.integration }));
}

/** Only the deployment's private trigger binds this entrypoint. No public route
 * forwards to it. The binding alone cannot run an unclaimed occurrence. The
 * scheduler names the service it runs as: the stored grant for that pair is
 * resolved again here, and a collection also needs that service's live claim. */
export class CustomerSchedule extends WorkerEntrypoint<ScheduleEnv> {
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const planning = url.href === CUSTOMER_GOOGLE_ARCHIVE_PLAN_URL;
    // Saved health evidence for a report's own record. Nothing is collected.
    const health = url.href === CUSTOMER_COLLECTION_HEALTH_URL;
    // Table sizes for the server operator's own command: counts and bytes, never a stored value.
    const capacity = url.href === CUSTOMER_CAPACITY_URL;
    // The files of assets whose history was erased: a delete, on the scheduler's own clock.
    const erased = url.href === CUSTOMER_ERASED_FILES_URL;
    const paidWorker = this.env.NOTICEOS_CUSTOMER_PAID_SCHEDULE === true;
    if (workspaceProfile(this.env) !== 'hosted' || (!planning && !health && !capacity && !erased && url.href !== 'https://scheduler.internal/collect')
      || request.method !== 'POST' || !this.env.NOTICEOS_SCHEDULE_GRANT_DB
      || !this.env.NOTICEOS_WORKSPACE_DATABASE_URL) return denied();
    let body: { workspaceId?: unknown; serviceId?: unknown; job?: unknown; asset?: unknown; occurrence?: unknown; archive?: unknown; evidence?: unknown };
    let text: string;
    try { text = await readBoundedJsonText(request, BRIEFING_BODY_BYTES); body = JSON.parse(text); }
    catch { return denied(); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return denied();
    const { workspaceId, serviceId, job, asset, occurrence } = body;
    const briefing = job === 'portfolio-brief';
    if (!briefing && (new TextEncoder().encode(text).byteLength > BODY_BYTES || body.evidence !== undefined)) return denied();
    if (typeof workspaceId !== 'string' || !uuid.test(workspaceId)
      || typeof serviceId !== 'string' || !uuid.test(serviceId)) return denied();
    if ((planning || health || capacity) && (paidWorker || Object.keys(body).length !== 2)) return denied();
    if (erased) {
      const { folders } = body as { folders?: unknown };
      const done = erasedFoldersOf(folders === undefined ? {} : { folders });
      if (paidWorker || !done || Object.keys(body).length !== (folders === undefined ? 2 : 3)) return denied();
      // A run can last minutes. Closing the workspace ends it.
      return this.inWorkspace(request, workspaceId, serviceId, async (store, _principalId, recheckGrant) =>
        Response.json(await answerErasedFiles({ ...this.env, STORE: store }, done, async () => {
          request.signal?.throwIfAborted();
          await recheckGrant();
        })));
    }
    if (health) {
      return this.inWorkspace(request, workspaceId, serviceId, async store =>
        Response.json(await readIntegrationHealth({ ...this.env, STORE: store })));
    }
    if (capacity) {
      return this.inWorkspace(request, workspaceId, serviceId, async store =>
        Response.json(await readCapacityInventory({ RAW_SIGNALS: this.env.RAW_SIGNALS, STORE: store })));
    }
    if (planning) {
      return this.inWorkspace(request, workspaceId, serviceId, async store => {
        const policy = this.collectionPolicy();
        if (!policy?.extendedArchives || !policy.googleDaily) return denied();
        const targets = await readGoogleArchiveTargets({ ...this.env, STORE: store });
        return Response.json(targets);
      });
    }
    if (!isCustomerJob(job)
      || (asset !== null && (typeof asset !== 'string' || !asset.length || asset.length > 512))
      || typeof occurrence !== 'string' || occurrence.length > 128) return denied();
    const paid = isCustomerDataForSeoJob(job);
    if (paid !== paidWorker || paid && asset !== null) return denied();
    const archive = customerArchive(body.archive);
    if (job === 'signal-dumps' ? !archive || asset === null : body.archive !== undefined) return denied();
    // A scheduled run is named by the minute it was due, a person's own by the moment they asked.
    const manual = occurrence.startsWith('manual/');
    // Past days are only ever asked for by hand.
    if (archive?.start && !manual) return denied();
    // A briefing runs only on a person's request, with the evidence gathered for it.
    if (briefing && (!manual || asset !== null || !body.evidence || typeof body.evidence !== 'object' || Array.isArray(body.evidence))) return denied();
    // A paid collection's later parts carry their number after its own name.
    const [at, suffix, piece, extra] = (manual ? occurrence.slice('manual/'.length) : occurrence).split('/');
    const part = piece === undefined ? 1 : Number(piece);
    if (piece !== undefined && (!paid || !Number.isSafeInteger(part) || part < 2 || String(part) !== piece)) return denied();
    const time = Date.parse(at ?? '');
    if (!Number.isFinite(time) || !manual && time % 60_000 || new Date(time).toISOString() !== at || extra !== undefined) return denied();
    const digest = asset === null ? 'workspace' : Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
      new TextEncoder().encode(customerJobSubject(asset, archive ?? undefined)))), byte => byte.toString(16).padStart(2, '0')).join('');
    if (suffix !== digest) return denied();
    return this.inWorkspace(request, workspaceId, serviceId, async (store, principalId, recheckGrant, expiresAt) => {
      const hasClaim = async () => (await store.read(tx => tx.query(`SELECT 1 FROM noticeos.hosted_job_occurrences
        WHERE workspace_id=$1::uuid AND lane=$2 AND occurrence=$3 AND state='running' AND service_id=$4::uuid
          AND effect_step=$5 AND lease_expires_at>clock_timestamp()`, [workspaceId, job, occurrence, principalId, customerJobStep(job)]))).length === 1;
      if (!await hasClaim()) return denied();
      const policy = this.collectionPolicy();
      // The collector re-resolves this one property before any outbound call.
      const claimedGoogle = policy?.extendedArchives && asset !== null && archive && archive.provider !== 'bing-webmaster'
        ? [{ asset, provider: archive.provider }] : undefined;
      const plan = (await customerSchedules(store, asset, policy, claimedGoogle)).find(item => item.job === job && (archive
        ? item.archives?.some(target => target.asset === asset && target.archive.provider === archive.provider && target.archive.report === archive.report)
        : item.assets.includes(asset)));
      if (!plan?.schedule.enabled || !manual && part === 1 && !new Cron(plan.schedule.cron, { timezone: plan.schedule.timezone ?? 'UTC', paused: true }).match(new Date(time))) {
        return Response.json({ outcome: 'skipped' });
      }
      const signal = request.signal;
      signal?.throwIfAborted();
      const hideBackups = this.env.NOTICEOS_BACKUP_WORKSPACE !== workspaceId;
      if (job === 'asset-zero') {
        const report = await runAssetZeroPulse({ STORE: store }, Date.now(), { hideBackups });
        return Response.json({ outcome: report ? 'ran' : 'skipped' });
      }
      const env = { ...this.env, STORE: store };
      const authorization = archive && archive.provider !== 'bing-webmaster' && policy?.extendedArchives ? archiveAuthorization(workspaceId) : undefined;
      const send = customerFetch(this.env.NOTICEOS_EGRESS_PROOF, work => this.ctx.waitUntil(work));
      const fetchImpl: typeof fetch = async (input, init) => {
        const signals = [signal, init?.signal, input instanceof Request ? input.signal : undefined].filter((s): s is AbortSignal => Boolean(s));
        const response = await send(input, { ...init, ...(signals.length ? { signal: AbortSignal.any(signals) } : {}) });
        if (response.status === 401) authorization?.reject();
        return response;
      };
      if (briefing) {
        const evidence = body.evidence as PortfolioBriefEvidence;
        const before = await readPortfolioBrief(env);
        if (before.state === 'disconnected') return Response.json({ operation: job, skipped: 'Connect a model provider before generating a briefing' });
        if (before.state === 'unsupported') return Response.json({ operation: job, skipped: 'Briefing generation is unavailable' });
        const result = await refreshPortfolioBrief(env, evidence, PORTFOLIO_BRIEF_FRESHNESS_MS, { fetchImpl });
        const outcome = portfolioBriefRunOutcome(before, result, evidence, true);
        return Response.json(typeof outcome === 'string' ? { operation: job, skipped: outcome } : outcome ?? { operation: job, ok: true });
      }
      if (paid) {
        const approval = policy?.paidDataForSeo.find(item => item.workspaceId === workspaceId);
        const assets = plan.portfolioAssets;
        if (!approval || !assets?.length || !env.RAW_SIGNALS) return denied();
        const [earlier] = part === 1 ? [] : await store.read(tx => tx.query<{ failed: number }>(`SELECT count(*)::int AS failed
          FROM noticeos.hosted_job_occurrences WHERE workspace_id=$1::uuid AND lane=$2 AND state='exhausted' AND starts_with(occurrence,$3)`,
        [workspaceId, job, `${manual ? 'manual/' : ''}${at}/${suffix}`]));
        const refused = new AbortController(), startedAt = Date.now();
        const result = await runCustomerDataForSeo(env, {
          job, approval: { ...approval, assets: approval.assets.filter(item => assets.includes(item.asset)) },
          collection: { dueAt: at, part, failedParts: earlier?.failed, stopAtMs: startedAt + PAID_PART_LIMIT_MS - PAID_PART_CLOSING_MS,
            // What the outage recovery still owes stays on its list for the next day.
            closing: job === 'dataforseo' && startedAt >= time + PAID_COLLECTION_WINDOW_MS,
            personWaiting: async () => {
              try {
                const answer = await this.env.NOTICEOS_PERSON_WAITING?.fetch(`https://scheduler.internal/${workspaceId}`);
                return answer?.ok === true && (await answer.json() as { waiting?: unknown }).waiting === true;
              } catch { return false; }
            } },
          signal: AbortSignal.any([signal, refused.signal]),
          async authorizePurchase() {
            try {
              await recheckGrant();
              if (!await hasClaim()) throw new Error('The paid schedule claim expired.');
            } catch (error) {
              refused.abort();
              throw error;
            }
          },
        }, { fetchImpl });
        if (result.refused) return new Response(null, { status: 503 });
        const { succeeded, unchanged, unfinished = 0, backOff, waiting, repairDiscoveryFailed } = result;
        // The last part speaks for the whole collection, so what an earlier part recorded as failed shows on it too.
        const failedBefore = unfinished === 0 ? result.failedBefore ?? 0 : 0;
        const attempted = result.attempted + failedBefore, failed = result.failed + failedBefore;
        return Response.json({
          // A part can end inside its first report: it worked, and finished none.
          ...(unfinished > 0 && attempted === 0 ? { outcome: 'ran' } : { attempted, succeeded, unchanged, failed }),
          unfinished,
          ...(backOff ? { backOff } : {}),
          ...(waiting ? { waiting } : {}),
          // No count shows a part that stopped early, a bill DataForSEO did not confirm, or a day on which
          // repairs could not be looked for, so the run is marked failed.
          ...(backOff || repairDiscoveryFailed || result.outcomes.some(outcome => outcome.unconfirmedCost) ? { ok: false } : {}),
        });
      }
      if ((job === 'hygiene' || job === 'freshness') && policy && asset !== null) {
        return Response.json(await runCustomerSiteCheck(env, policy, workspaceId, asset, job, fetchImpl));
      }
      if (job === 'notifications') {
        const approves = approvedWebhook(policy, workspaceId);
        if (!approves) return denied();
        const total = { found: 0, sent: 0 };
        let failure: string | null = null;
        // Each pass claims one batch of one kind. A batch that fails or has no approved
        // channel is due again later, so the passes after it reach the other kinds.
        for (let pass = 0; pass < MESSAGE_PASSES; pass++) {
          signal?.throwIfAborted();
          const notice = await runNotifier(env, { approves, fetchImpl, hideBackups, recover: pass === 0 });
          total.found += notice.found;
          total.sent += notice.sent;
          if (notice.skipped === 'nothing-to-say') break;
          failure ??= notice.skipped;
          if (notice.skipped === 'no-credential' || notice.skipped === 'store-unavailable') break;
        }
        return Response.json({ ...total, skipped: failure ?? (total.sent === 0 ? 'nothing-to-say' : null) });
      }
      if (job === 'watch-windows') {
        const result = await runWatchWindows(env, time);
        return Response.json({ evaluated: result.evaluated, readings: result.readings, failed: result.failed.length });
      }
      if (job === 'freshness' && asset !== null) {
        const entries = (await eligibleAssets(env)).filter(site => site.asset === asset);
        const result = await runUptimeChecks(env, { assets: entries, fetchImpl });
        return Response.json({ attempted: result.checked, failed: result.failed.length });
      }
      if (job === 'ga4-realtime') {
        if (asset !== null) return denied();
        const { attempted, succeeded, failed } = await runHostedLiveTraffic(env, { fetchImpl });
        return Response.json({ attempted, succeeded, failed });
      }
      const { documents, sources } = await readCollectorConfigs(env, ['config/constants.json', 'config/integrations.json',
        ...(job === 'pull' && asset !== null ? ['config/pull.json'] as const : []),
        ...(job === 'site-counters' ? ['config/counters.json'] as const : []),
        ...(archive?.provider === 'ga4' && archive.report === 'journeys' ? ['config/value-events.json'] as const
          : archive?.provider === 'ga4' ? ['config/ga4-custom-dimensions.json'] as const : [])]);
      const constants = documents['config/constants.json'];
      if (job === 'freshness') {
        await runFreshnessCheck(env);
        // Live minutes older than two days go even once Google is disconnected
        // and the 20-minute read no longer runs.
        await sweepLiveMinutes(store, Date.now()).catch(() => console.warn('customer_live_minutes_unswept'));
        await store.write(tx => checkBackupAlert(tx, Date.now(), { onlyIfBackedUpBefore: true, hideBackups }));
        await store.write(tx => checkCollectionPermission(tx, { serviceId: principalId, expiresAt }, Date.now()));
        await checkSearchTraffic(env, ruleConfigFromConstants(constants));
        if (policy) return Response.json({ outcome: 'ran', history: await recordCustomerHealthHistory(env, Date.now()) });
        return Response.json({ outcome: 'ran' });
      }
      const options = { fetchImpl, scheduled: true,
        laneRegister: documents['config/integrations.json'] as LaneRegister | undefined,
        osTimeZone: savedOsTimeZone(constants, OS_TIME_ZONE), configSources: sources };
      if (job === 'mediavine') {
        const { outcome, failed } = await runMediavine(env, { fetchImpl, nowMs: time, assets: plan.portfolioAssets });
        return Response.json({ outcome, failed });
      }
      if (job === 'stripe') {
        const { outcome, reason, outcomes } = await runStripeRevenue(env, { fetchImpl, nowMs: time, assets: plan.portfolioAssets,
          laneRegister: options.laneRegister, timeZone: options.osTimeZone });
        // How many failed, so the run's record accounts for each.
        const failed = outcomes.filter(item => item.status === 'failed' || item.subscriptionStatus === 'failed').length;
        return Response.json({ outcome, reason, ...(failed ? { failed } : {}) });
      }
      if (job === 'mercury') {
        const { outcome } = await runMercuryBanking(env, { fetchImpl });
        return Response.json({ outcome });
      }
      if (job === 'adsense') {
        const { outcome, sites } = await runAdSenseRevenue(env, { fetchImpl, assets: plan.portfolioAssets, laneRegister: options.laneRegister });
        const failed = sites.filter(item => item.outcome === 'failed').length;
        return Response.json({ outcome, ...(failed ? { failed } : {}) });
      }
      if (job === 'tempo-mpp') {
        // A sale record is read only from a site whose address this server approved
        // for this workspace, with the token its own people saved for it.
        const approved = (await eligibleAssets(env)).filter(site => plan.portfolioAssets?.includes(site.asset)
          && selectedCustomerSite(policy, workspaceId, site.asset, site.domain));
        const { outcome } = await runTempoMpp(env, { fetchImpl, saleSites: tx => storedTempoSaleSites(tx, env, approved) });
        return Response.json({ outcome });
      }
      if (job === 'crux') {
        const { attempted, succeeded, failed } = await runCruxVitals(env, { fetchImpl, assets: plan.portfolioAssets, laneRegister: options.laneRegister });
        return Response.json({ attempted, succeeded, failed });
      }
      if (job === 'pull') {
        if (asset === null) {
          const { attempted, succeeded, failed } = await runBingSignals(env, { ...options, nowMs: time, assets: plan.portfolioAssets });
          return Response.json({ attempted, succeeded, failed });
        }
        const entries = documents['config/pull.json'] as PullAssetConfig[] | undefined;
        const selected = selectedCustomerPull(policy, workspaceId, asset, entries);
        if (!selected) return Response.json({ outcome: 'skipped' });
        const { attempted, succeeded, failed } = await runPullAdapter(env, { ...options, nowMs: time, entries: [selected.entry],
          credential: { asset, token: selected.token } });
        return Response.json({ attempted, succeeded, failed });
      }
      if (archive && asset !== null) {
        if (!env.RAW_SIGNALS) return new Response(null, { status: 503 });
        if (archive.start && archive.end && isGa4VisitorReport(archive.report)) {
          const { start, end, report } = archive;
          const days = await collectGa4PastDays(env, { fetchImpl, laneRegister: options.laneRegister, osTimeZone: options.osTimeZone,
            accessToken: authorization?.accessToken, asset, report, start, end });
          if (!days) return Response.json({ outcome: 'skipped' });
          // The counts are what the job history shows; the rest is the answer to the person asking.
          return Response.json({ ...days, attempted: days.collected + days.missing.length, succeeded: days.collected, failed: failedPastDays(days) });
        }
        const result = archive.provider === 'ga4' && archive.report === 'journeys'
          ? await runGa4JourneyDumps(env, { ...options, accessToken: authorization?.accessToken, assets: [asset],
            journeyConfig: documents['config/value-events.json'] as JourneyConfig | undefined })
          : await runSignalDumps(env, { ...options, accessToken: authorization?.accessToken, retryLimit: 1,
            ga4CustomDimensions: documents['config/ga4-custom-dimensions.json'] as Ga4CustomDimensionConfig | undefined,
            ...(archive.provider === 'bing-webmaster' ? { bingArchiveAssets: [asset] }
              : { googleArchive: { asset, integration: archive.provider, report: archive.report } }) });
        return Response.json({ attempted: result.attempted, succeeded: result.succeeded, unchanged: result.unchanged, failed: result.failed });
      }
      if (job === 'posthog') {
        if (!env.RAW_SIGNALS) return new Response(null, { status: 503 });
        const { attempted, succeeded, unchanged, failed } = await runPosthogDumps(env, { ...options, assets: plan.portfolioAssets ?? [] });
        return Response.json({ attempted, succeeded, unchanged, failed });
      }
      if (asset === null) return denied();
      if (job === 'clarity') {
        if (!env.RAW_SIGNALS) return new Response(null, { status: 503 });
        const { attempted, succeeded, unchanged, failed } = await runClarityDumps(env, { ...options, assets: [asset] });
        return Response.json({ attempted, succeeded, unchanged, failed });
      }
      if (job === 'site-counters') {
        const config = documents['config/counters.json'] as CountersConfig | undefined;
        const selected = selectedCustomerCounter(policy, workspaceId, asset, config?.assets[asset]);
        if (!selected) return Response.json({ outcome: 'skipped' });
        const { attempted, succeeded, failed } = await runCountersScrape(env, { ...options,
          config: { assets: { [asset]: selected.entry } }, credential: { asset, token: selected.token } });
        return Response.json({ attempted, succeeded, failed });
      }
      const result = await runGoogleSignals(env, { ...options, assets: [asset] });
      return Response.json({ attempted: result.attempted, succeeded: result.succeeded, failed: result.failed });
    });
  }

  private collectionPolicy() {
    return this.env.NOTICEOS_CUSTOMER_COLLECTION
      ? customerCollectionPolicy(JSON.parse(this.env.NOTICEOS_CUSTOMER_COLLECTION)) : undefined;
  }

  private async inWorkspace(request: Request, workspaceId: string, principalId: string,
    work: (store: WorkspaceStore, principalId: string, recheckGrant: () => Promise<void>, expiresAt: string) => Promise<Response>): Promise<Response> {
    const { NOTICEOS_WORKSPACE_DATABASE_URL: connectionString, NOTICEOS_SCHEDULE_GRANT_DB: grantDatabase } = this.env;
    if (!connectionString || !grantDatabase) return denied();
    const grant = openWorkspaceServiceGrant({ connectionString: grantDatabase.connectionString, workspaceId, principalId });
    let expiresAt = '';
    try {
      const admission = createWorkspaceAdmission({ kind: 'service', profile: Symbol('customer collection'), async authority() {
        const facts = await grant.facts();
        expiresAt = facts?.expiresAt ?? '';
        return facts;
      } });
      // Admission snapshots the headers. The bounded JSON body has already been consumed.
      const proof = new Request(request.url, { method: request.method, headers: request.headers, signal: request.signal });
      const selection = { requestedWorkspaceId: workspaceId, correlationId: crypto.randomUUID() };
      const recheckGrant = () => admission.withAdmission('workflows.run', selection, proof, async () => undefined);
      return await admission.withAdmission('workflows.run', selection, proof, async () => {
        const store = openWorkspaceStore(connectionString, { workspaceId, maxConnections: 1 });
        try { return await work(store, principalId, recheckGrant, expiresAt); }
        finally { await store.close(); }
      });
    } catch (error) {
      const aborted = request.signal.aborted || (error instanceof Error && error.name === 'AbortError');
      console.warn(aborted ? 'customer_collection_aborted' : 'customer_collection_failed');
      return new Response(null, { status: 503 });
    }
    finally { await grant.close(); }
  }
}
