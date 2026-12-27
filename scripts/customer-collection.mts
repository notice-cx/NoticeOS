import { scheduleFor, schedulesRefusal, ALL_SCHEDULED_JOBS, type JobSchedule, type ScheduleOverrides } from './scheduled-jobs.mjs';
import type { WorkspaceStore } from '../packages/postgres/src/store.mjs';
import { GA4_VISITOR_REPORTS, isGa4VisitorReport, pastDaysRefusal } from '../packages/contract/src/signal-families.mjs';
import { adSenseAssignments, readTempoMppSettings } from '../packages/contract/src/configuration.mjs';
import { CUSTOMER_DATAFORSEO_JOBS, CUSTOMER_PROVIDERS, approvedModel, customerDataForSeoFacts, isCustomerDataForSeoJob,
  selectedCustomerSite, selectedCustomerCounter, selectedCustomerPull, type CustomerCollectionPolicy } from './customer-collection-policy.mjs';

export const CUSTOMER_GOOGLE_ARCHIVE_PLAN_URL = 'https://scheduler.internal/google-archive-targets';
export const CUSTOMER_COLLECTION_HEALTH_URL = 'https://scheduler.internal/collection-health';
/** The app's own door for past days, answered only from inside its container. */
export const CUSTOMER_COLLECT_PATH = '/_noticeos/collect';
export const CUSTOMER_CAPACITY_PATH = '/_noticeos/capacity';
export const CUSTOMER_CAPACITY_URL = 'https://scheduler.internal/capacity';
export const CUSTOMER_ERASED_FILES_URL = 'https://scheduler.internal/erased-files';
const CUSTOMER_JOBS = ['freshness', 'counters', 'site-counters', 'signal-dumps', 'mediavine', 'stripe', 'pull', 'asset-zero', 'posthog', 'clarity',
  'mercury', 'adsense', 'tempo-mpp', 'crux', 'hygiene', 'notifications', 'watch-windows', 'panel-review', 'watch-readbacks', 'portfolio-brief', 'ga4-realtime', ...CUSTOMER_DATAFORSEO_JOBS] as const;
export type CustomerJob = typeof CUSTOMER_JOBS[number];
export const isCustomerJob = (value: unknown): value is CustomerJob => CUSTOMER_JOBS.some(job => job === value);
export const customerJobStep = (job: CustomerJob) => job === 'asset-zero' ? 'report' : job === 'site-counters' ? 'counters'
  : job === 'posthog' ? 'product' : job === 'clarity' ? 'clarity' : job === 'portfolio-brief' ? 'briefing'
  : job === 'mercury' ? 'banking' : job === 'adsense' ? 'adsense-revenue' : job === 'tempo-mpp' ? 'tempo-sales' : job === 'crux' ? 'crux'
  : isCustomerDataForSeoJob(job) ? 'search' : 'collect';
const ARCHIVE_REPORTS = {
  ga4: ['pages-screens', 'landing-pages', 'traffic-acquisition', 'events', 'events-28d', 'page-events'],
  gsc: ['query', 'page', 'page-query'],
} as const;
const EXTENDED_ARCHIVE_REPORTS = {
  ga4: [...ARCHIVE_REPORTS.ga4, 'content-groups', 'event-source', 'event-state', 'purchases', 'traffic-sources', 'js-errors', 'landing-page-acquisition',
    ...GA4_VISITOR_REPORTS],
  gsc: [...ARCHIVE_REPORTS.gsc, 'country', 'device', 'page-country', 'page-device', 'search-appearance-pages', 'image-page-query', 'discover-page'],
} as const;
type GoogleProvider = keyof typeof ARCHIVE_REPORTS;
export interface CustomerGoogleArchiveTarget { asset: string; provider: GoogleProvider }
/** `start` and `end` name past days of a visitor report, asked for by hand. */
export type CustomerArchive = { provider: GoogleProvider; report: string; start?: string; end?: string }
  | { provider: 'bing-webmaster'; report?: never; start?: never; end?: never };
export interface CustomerSchedule {
  job: CustomerJob;
  schedule: JobSchedule;
  assets: (string | null)[];
  archives?: { asset: string; archive: CustomerArchive }[];
  portfolioAssets?: string[];
  /** Runs only when a person presses Run now, whatever its saved time. */
  manualOnly?: true;
}

export function customerArchive(value: unknown, nowMs = Date.now()): CustomerArchive | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { provider, report, start, end } = value as Partial<Record<keyof CustomerArchive, unknown>>;
  if (Object.keys(value).some(key => !['provider', 'report', 'start', 'end'].includes(key))) return null;
  if (start !== undefined || end !== undefined) {
    return provider === 'ga4' && isGa4VisitorReport(report) && typeof start === 'string' && typeof end === 'string'
      && pastDaysRefusal(start, end, nowMs) === null ? { provider, report, start, end } : null;
  }
  if (provider === 'bing-webmaster' && report === undefined) return { provider };
  if ((provider === 'ga4' || provider === 'gsc') && typeof report === 'string'
    && (EXTENDED_ARCHIVE_REPORTS[provider].some(family => family === report) || provider === 'ga4' && report === 'journeys')) return { provider, report };
  return null;
}

/** Every archive a run can be for, one entry per report. */
export function customerArchives(): CustomerArchive[] {
  return [
    ...EXTENDED_ARCHIVE_REPORTS.ga4.map(report => ({ provider: 'ga4' as const, report })),
    { provider: 'ga4', report: 'journeys' },
    ...EXTENDED_ARCHIVE_REPORTS.gsc.map(report => ({ provider: 'gsc' as const, report })),
    { provider: 'bing-webmaster' },
  ];
}

export function customerJobSubject(asset: string, archive?: CustomerArchive): string {
  return archive ? JSON.stringify([asset, archive.provider, archive.report]) : asset;
}

/** Jobs that work on what Notice already holds, or that only a person starts. No switch stops them. */
const WITHOUT_SOURCE: readonly CustomerJob[] = ['asset-zero', 'freshness', 'notifications', 'watch-windows', 'panel-review', 'watch-readbacks',
  'portfolio-brief'];
/** The outside source one run reads, or null. A job that shares no source with
 * another is a source by itself, so a job added to CUSTOMER_JOBS has a switch. */
function customerSource(job: CustomerJob, asset: string | null, archive?: CustomerArchive): string | null {
  if (archive) return archive.provider === 'bing-webmaster' ? archive.provider : 'google';
  if (job === 'counters' || job === 'ga4-realtime') return 'google';
  if (job === 'pull') return asset === null ? 'bing-webmaster' : 'site-reports';
  if (job === 'site-counters') return 'site-reports';
  if (job === 'hygiene' || job === 'freshness' && asset !== null) return 'site-checks';
  if (isCustomerDataForSeoJob(job)) return 'dataforseo';
  return WITHOUT_SOURCE.includes(job) ? null : job;
}
const SOURCE_LABELS: Readonly<Record<string, string>> = { google: 'Google Analytics and Search Console', 'bing-webmaster': 'Bing Webmaster Tools',
  'site-reports': 'Reports from your sites', 'site-checks': 'Site checks', clarity: 'Microsoft Clarity', adsense: 'Google AdSense' };
export interface CustomerSource { readonly id: string; readonly label: string; readonly jobs: readonly string[] }
/** Every source a workspace's owner switches on and off, with the names of the jobs that read it. */
export const CUSTOMER_SOURCES: readonly CustomerSource[] = (() => {
  const jobs = new Map<string, Set<string>>();
  const add = (job: CustomerJob, source: string | null) => { if (source) jobs.set(source, (jobs.get(source) ?? new Set()).add(job)); };
  for (const job of CUSTOMER_JOBS) {
    if (job === 'signal-dumps') for (const archive of customerArchives()) add(job, customerSource(job, '', archive));
    else for (const asset of [null, '']) add(job, customerSource(job, asset));
  }
  const listed = (id: string) => ALL_SCHEDULED_JOBS.find(job => job.id === id);
  return [...jobs].map(([id, readers]) => {
    const [first] = readers;
    return Object.freeze({ id, label: SOURCE_LABELS[id] ?? listed(first!)?.source ?? listed(first!)?.label ?? id,
      jobs: Object.freeze([...readers].map(job => listed(job)?.label ?? job)) });
  });
})();
/** The sources this server's settings allow: every workspace, or the ones they name. */
export function customerSourceLimits(policy: CustomerCollectionPolicy | undefined): Readonly<Record<string, true | readonly string[]>> {
  const named = (entries: readonly { workspaceId: string }[] = []) => [...new Set(entries.map(entry => entry.workspaceId))];
  const special: Record<string, true | readonly string[]> = {
    google: policy?.googleDaily !== false || [], 'site-reports': named(policy?.sitePulls), 'site-checks': named(policy?.siteChecks),
    // Paid research needs the operator's approval of one connection and its monthly cap.
    dataforseo: named(policy?.paidDataForSeo),
  };
  return Object.fromEntries(CUSTOMER_SOURCES.map(({ id }) => [id, special[id]
    ?? (!CUSTOMER_PROVIDERS.some(provider => provider === id) || policy?.collectorProviders.some(provider => provider === id) || [])]));
}

/** The one document that keeps a workspace's switches. It names only sources its
 * owner switched off, so without it the server's settings alone decide. */
export const COLLECTION_SOURCES_DOCUMENT = 'collection-sources';
export function switchedOffSources(body: unknown): readonly string[] {
  const off = body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === 1 ? (body as { off?: unknown }).off : undefined;
  if (!Array.isArray(off) || off.length > 64 || new Set(off).size !== off.length
    || off.some(id => typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/u.test(id))) throw new Error('Invalid saved collection sources.');
  return off as string[];
}

/** Return eligible jobs, including paused jobs, without the sources this
 * workspace's owner switched off. The caller must already hold a fresh service
 * grant for this store. Planning and each run ask here, so a run that was
 * planned before a source was switched off collects nothing. */
export async function customerSchedules(store: WorkspaceStore, asset: string | null = null, policy?: CustomerCollectionPolicy,
  googleScope?: readonly CustomerGoogleArchiveTarget[]): Promise<CustomerSchedule[]> {
  const [saved] = await store.read(tx => tx.query<{ body: string }>(`SELECT body::text AS body FROM noticeos.config_documents
    WHERE workspace_id=$1::uuid AND document_key=$2`, [tx.workspaceId, COLLECTION_SOURCES_DOCUMENT]));
  const off = new Set(saved ? switchedOffSources(JSON.parse(saved.body)) : []);
  const eligible = await eligibleSchedules(store, asset, policy, googleScope);
  if (!off.size) return eligible;
  const on = (source: string | null) => source === null || !off.has(source);
  return eligible.flatMap(item => {
    if (!item.archives) {
      const assets = item.assets.filter(target => on(customerSource(item.job, target)));
      return assets.length ? [{ ...item, assets }] : [];
    }
    const archives = item.archives.filter(target => on(customerSource(item.job, target.asset, target.archive)));
    return archives.length ? [{ ...item, archives, assets: [...new Set(archives.map(target => target.asset))] }] : [];
  });
}

async function eligibleSchedules(store: WorkspaceStore, asset: string | null = null, policy?: CustomerCollectionPolicy,
  googleScope?: readonly CustomerGoogleArchiveTarget[]): Promise<CustomerSchedule[]> {
  const enrolled = await store.read(tx => tx.query<{
    workspace: string; overrides: string; asset: string | null; isOs: boolean; domain: string | null; status: string;
    connected: string[]; sources: string; pulls: string; counter: string | null; journeys: string | null;
    tempo: string | null;
  }>(`SELECT COALESCE(c.body->'schedules','{}'::json)::text AS overrides,
      c.workspace_id::text AS workspace,a.asset_id AS asset,a.is_os AS "isOs",a.domain,a.status,
      COALESCE(i.body->'assets'->a.asset_id,'{}'::json)::text AS sources, COALESCE(p.body,'[]'::json)::text AS pulls,
      (n.body->'assets'->a.asset_id)::text AS counter,
      (v.body->'assets'->a.asset_id->'journeys')::text AS journeys, (i.body->'tempoMpp')::text AS tempo,
      ARRAY (SELECT DISTINCT g.provider FROM noticeos.integration_connections g
        JOIN noticeos.connection_secrets s USING(workspace_id,connection_id)
        WHERE g.provider IN ('google','mediavine','stripe','bing-webmaster','discord','ntasks','posthog','clarity','local-model',
            'mercury','adsense','crux')
          AND g.workspace_id=c.workspace_id) AS connected
    FROM noticeos.config_documents c
    LEFT JOIN noticeos.assets a ON a.workspace_id=c.workspace_id AND (
      (a.is_os AND $1::text IS NULL) OR
      (NOT a.is_os AND a.status<>'retired' AND ($1::text IS NULL OR a.asset_id=$1)))
    LEFT JOIN noticeos.config_documents i ON i.workspace_id=a.workspace_id AND i.document_key='integrations'
    LEFT JOIN noticeos.config_documents p ON p.workspace_id=a.workspace_id AND p.document_key='pull'
    LEFT JOIN noticeos.config_documents n ON n.workspace_id=a.workspace_id AND n.document_key='counters'
    LEFT JOIN noticeos.config_documents v ON v.workspace_id=a.workspace_id AND v.document_key='value-events'
    WHERE c.document_key='constants' AND ($1::text IS NULL OR a.asset_id IS NOT NULL)
    ORDER BY a.asset_id COLLATE "C"`, [asset]));
  if (!enrolled.length) return [];
  const overrides: ScheduleOverrides = JSON.parse(enrolled[0]!.overrides);
  if (!overrides || schedulesRefusal(overrides)) throw new Error('Invalid saved collection schedule.');
  const planned: CustomerSchedule[] = [];
  const settings = (job: CustomerJob) => scheduleFor(ALL_SCHEDULED_JOBS.find(entry => entry.id === job)!, overrides, true);
  const selfReport = settings('asset-zero');
  if (enrolled.some(row => row.isOs)) {
    planned.push({ job: 'asset-zero', schedule: selfReport, assets: [null] });
  }
  const { workspace } = enrolled[0]!;
  const connected = new Set(enrolled[0]!.connected);
  if (asset === null && policy?.revenueNotices?.some(n => n.workspaceId === workspace) && connected.has('discord')) {
    planned.push({ job: 'notifications', schedule: settings('notifications'), assets: [null] });
  }
  // A briefing calls only the model address the host approved for this workspace.
  if (asset === null && policy && approvedModel(policy.models, workspace) && connected.has('local-model')) {
    planned.push({ job: 'portfolio-brief', schedule: settings('portfolio-brief'), assets: [null], manualOnly: true });
  }
  if (asset === null && policy?.taskFollowups?.some(binding => binding.workspaceId === workspace)) {
    for (const job of ['watch-windows', 'panel-review', 'watch-readbacks'] as const) {
      if (job === 'watch-windows' || connected.has('ntasks')) planned.push({ job, schedule: settings(job), assets: [null] });
    }
  }
  const allowed = new Set(policy?.collectorProviders);
  // A bank balance belongs to the workspace, so it needs no product.
  if (asset === null && allowed.has('mercury') && connected.has('mercury')) {
    planned.push({ job: 'mercury', schedule: settings('mercury'), assets: [null] });
  }
  const rows = enrolled.filter((row): row is typeof row & { asset: string } => !row.isOs && row.asset !== null);
  if (!rows.length) return planned;
  const sites = rows.filter(row => policy ? selectedCustomerSite(policy, workspace, row.asset, row.domain) : row.domain).map(row => row.asset);
  if (policy && sites.length) planned.push({ job: 'hygiene', schedule: settings('hygiene'), assets: sites });
  const portfolioAssets = rows.map(row => row.asset);
  const domainRows = rows.filter(row => row.domain);
  const providerSites = domainRows.filter(row => row.status !== 'pre-launch');
  const bingAssets = domainRows.filter(row => {
    const source = JSON.parse(row.sources)?.['bing-webmaster'];
    return source?.status !== 'skipped' && source?.status !== 'not-applicable';
  }).map(row => row.asset);
  planned.push({ job: 'freshness', schedule: settings('freshness'),
    assets: [null, ...sites] });
  const archives: NonNullable<CustomerSchedule['archives']> = [];
  if (connected.has('google') && policy?.googleDaily !== false) {
    planned.push({ job: 'counters', schedule: settings('counters'), assets: portfolioAssets });
    // One run reads every site the Google connection maps to a GA4 property,
    // through the Wall's own cache; it resolves them itself, so the run and
    // this plan agree without the archive scope. Nothing mapped asks Google nothing.
    if (asset === null) planned.push({ job: 'ga4-realtime', schedule: settings('ga4-realtime'), assets: [null] });
    archives.push(...rows.flatMap(({ asset, sources, journeys }) => {
      const source = JSON.parse(sources) as Partial<Record<GoogleProvider, { status?: unknown; propertyId?: unknown; siteUrl?: unknown }>>;
      return (['ga4', 'gsc'] as const).flatMap<{ asset: string; archive: CustomerArchive }>(provider => {
        const selected = source?.[provider];
        const ref = provider === 'ga4' ? selected?.propertyId : selected?.siteUrl;
        const mapped = googleScope?.some(target => target.asset === asset && target.provider === provider)
          ?? (typeof ref === 'string' && Boolean(ref.trim()));
        if (!mapped || selected?.status === 'skipped' || selected?.status === 'not-applicable') return [];
        const reports: string[] = [...(policy?.extendedArchives ? EXTENDED_ARCHIVE_REPORTS : ARCHIVE_REPORTS)[provider]];
        if (policy?.extendedArchives && provider === 'ga4') {
          const definitions: unknown = JSON.parse(journeys ?? 'null');
          if (Array.isArray(definitions) && definitions.some(item => item?.kind === 'funnel' && item.status === 'active' && item.source !== 'first-party')) {
            reports.push('journeys');
          }
        }
        return reports.map(report => ({ asset, archive: { provider, report } }));
      });
    }));
  }
  if (policy?.extendedArchives && allowed.has('bing-webmaster') && connected.has('bing-webmaster')) {
    for (const asset of bingAssets) archives.push({ asset, archive: { provider: 'bing-webmaster' } });
  }
  if (archives.length) planned.push({ job: 'signal-dumps', schedule: settings('signal-dumps'),
    assets: [...new Set(archives.map(target => target.asset))], archives });
  if (!policy) return planned;
  const paid = asset === null ? policy.paidDataForSeo.find(item => item.workspaceId === enrolled[0]!.workspace) : undefined;
  if (paid) {
    const facts = await customerDataForSeoFacts(store, paid);
    for (const job of CUSTOMER_DATAFORSEO_JOBS) {
      if (job === 'dataforseo' ? !paid.weekly : !paid.recovery) continue;
      const schedule = settings(job);
      const enabled = schedule.enabled && facts.budgetReady && facts.connectionMatches && facts.savedCap && facts.eligibleAssets.length > 0;
      planned.push({ job, schedule: { ...schedule, enabled }, assets: [null], portfolioAssets: facts.eligibleAssets });
    }
  }
  const counterAssets = rows.filter(row => selectedCustomerCounter(policy, row.workspace, row.asset, JSON.parse(row.counter ?? 'null'))).map(row => row.asset);
  if (counterAssets.length) planned.push({ job: 'site-counters', schedule: settings('site-counters'), assets: counterAssets });
  for (const job of ['posthog', 'clarity'] as const) {
    if ((job === 'posthog' && asset !== null) || !allowed.has(job) || !connected.has(job)) continue;
    const scopedAssets = providerSites.filter(row => {
      const source = JSON.parse(row.sources)?.[job];
      return source?.status !== 'skipped' && source?.status !== 'not-applicable' && (job === 'clarity' || source?.projectId !== undefined);
    }).map(row => row.asset);
    if (scopedAssets.length) planned.push(job === 'clarity' ? { job, schedule: settings(job), assets: scopedAssets }
      : { job, schedule: settings(job), assets: [null], portfolioAssets: scopedAssets });
  }
  for (const job of ['mediavine', 'stripe'] as const) {
    const schedule = settings(job);
    if (!allowed.has(job) || !connected.has(job)) continue;
    const scopedAssets = job === 'stripe' ? rows.filter(row => {
      const source = JSON.parse(row.sources)?.subscriptions;
      return source?.status !== 'skipped' && source?.status !== 'not-applicable';
    }).map(row => row.asset) : portfolioAssets;
    if (scopedAssets.length) planned.push({ job, schedule, assets: [null], portfolioAssets: scopedAssets });
  }
  if (asset === null) {
    // One sign-in, wallet or key covers every product, so each of these runs once for the workspace.
    const registered = Object.fromEntries(rows.map(row => [row.asset, JSON.parse(row.sources)]));
    const earning = new Set(adSenseAssignments({ assets: registered }).filter(row => !row.paused).map(row => row.asset));
    const tempo = readTempoMppSettings(JSON.parse(rows[0]!.tempo ?? 'null'));
    // Tempo payments are public: the saved wallet, with collection turned on, is the connection.
    const selling = new Set(tempo?.enabled ? tempo.mappings.map(mapping => mapping.asset) : []);
    const products = {
      adsense: connected.has('adsense') ? domainRows.filter(row => earning.has(row.asset)) : [],
      'tempo-mpp': rows.filter(row => selling.has(row.asset)),
      crux: connected.has('crux') ? domainRows.filter(row => !['skipped', 'not-applicable'].includes(registered[row.asset]?.crux?.status)) : [],
    };
    for (const job of ['adsense', 'tempo-mpp', 'crux'] as const) {
      if (allowed.has(job) && products[job].length) {
        planned.push({ job, schedule: settings(job), assets: [null], portfolioAssets: products[job].map(row => row.asset) });
      }
    }
  }
  const pulls: unknown[] = JSON.parse(rows[0]!.pulls);
  const pullAssets: Array<string | null> = rows.filter(row => selectedCustomerPull(policy, row.workspace, row.asset, pulls)).map(row => row.asset);
  if (asset === null && allowed.has('bing-webmaster') && connected.has('bing-webmaster') && rows.some(row => {
    const source = JSON.parse(row.sources)?.['bing-webmaster'];
    return row.domain && source?.status !== 'skipped' && source?.status !== 'not-applicable';
  })) pullAssets.unshift(null);
  if (pullAssets.length) planned.push({ job: 'pull', schedule: settings('pull'), assets: pullAssets, portfolioAssets });
  return planned;
}
