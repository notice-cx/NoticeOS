import { Cron } from 'croner';
import { beginCollection, collectionMonitoring, type CollectionMonitoring } from './collection-attempt.js';
import { signalObjectScope, type SignalObjectScope } from './signal-objects.js';
import { observeIntegration, tryHealthConnection, type HealthConnection } from './integration-health-context.js';
// DataForSEO search-intelligence collector. The weekly cron and
// `POST /api/signal-collect` share one function; a scope only narrows the sweep
// plan, so every run lands the same manifest row, archive and cost.

import {
  ARCHIVE_BYTE_LIMIT,
  archiveCollectedDump,
  LOCAL_STORE_FAILED,
  localStoreError,
  archiveDumpFailure,
  unmeasuredDumpOutcome,
  type DumpPage,
  type DumpTarget,
  type SignalDumpOutcome,
} from './signal-dumps.js';
import {
  EGRESS_DOWN_CODE,
  EgressGate,
  type EgressLaneRecord,
  type EgressRunOutcome,
  type TransportWatch,
  egressExplains,
  openEgressLaneRecord,
  watchTransport,
} from './egress.js';
import {
  boundedResponseJson,
  normalizeSignalError,
  reportDateOffset,
  SignalError,
} from './signal-store.js';
import {
  DATAFORSEO_AI_MODE_REPORT,
  DATAFORSEO_CHECKPOINT_UNREADABLE,
  DATAFORSEO_COMPETITOR_REPORTS as COMPETITOR_REPORTS,
  DATAFORSEO_MONTHLY_CADENCE_DAYS,
  DATAFORSEO_UNRECOVERABLE_ERROR,
  DATAFORSEO_WEEKLY_CADENCE_DAYS,
  MAX_REPORT_COST_USD,
  OS_TIME_ZONE,
  SERP_PANEL_DELIVERY,
  SERP_PANEL_DEPTH,
  SERP_PANEL_DEVICES,
  SERP_PANEL_QUERY_LIMIT,
  SERP_PANEL_RESTORES_REPLACED,
  dataForSeoReportsFor,
  meteredSpendSince,
  searchPanelTracked,
  searchTermEnded,
  searchTermUntil,
  searchTermUntilUnreadable,
  serpPanelCallUsd,
  serpPanelReserveUsd,
  siteHost,
  type DataForSeoReport,
  type SerpPanelDelivery,
} from '@noticeos/contract';
import type { CredentialSource } from '@noticeos/contract';
import { COMPETITOR_TERM_SITES, closestCompetitors, competitorFootprints } from '@noticeos/contract/search-competitors';
import {
  credentialConnected,
  recordCredentialOutcome,
  resolveCredential,
  sourcedCredentialRef,
} from './credentials.js';
import { readDataForSeoAccount, recordDataForSeoBalance } from './dataforseo-balance.js';
import { canReserveDataForSeo, reserveDataForSeo, settleDataForSeo } from './dataforseo-budget.js';
import { purchaseDays, readPurchases, type SearchPurchase } from './dataforseo-purchases.js';
import { healthFailure } from './integration-health-store.js';
import { envelopeStatusOf, failedOnItsOwn, isTransientResponse, taskMayBeResubmitted, taskStatusOf } from './dataforseo-status.js';
import { advanceQueuedSearch, createdTaskId, QUEUE_ANSWER_KEPT_MS, QUEUE_ANSWER_LIMIT_MS, QUEUE_TICKET_PREFIX, QUEUE_UNFINISHED_ERROR, queueRequestKeys, queueTag, queueTicketFolder,
  readQueueTicket, type QueuePass, type QueueStep, type QueueTicket, type ReportPlan } from './serp-panel-queue.js';
import {
  type LaneMappingSource,
  type LaneRegister,
  laneDeclined,
  mappingSourceTally,
  resolveDataForSeoScope,
} from './lane-mapping.js';
import { type ConfigSourceMap, configSourceLine } from './config-store.js';
import { readPanelObject } from './panel-source.js';
import type { WorkspaceStore } from '@noticeos/postgres';
import { SITE_ORDER } from '@noticeos/contract';
import { DATAFORSEO_ORIGIN, DATAFORSEO_QUEUE_PATHS, DATAFORSEO_QUEUE_TIMEOUT_MS, DATAFORSEO_REPORT_PATHS, dataForSeoPaidTimeoutMs } from '../../../scripts/customer-dataforseo-egress.mts';
import type { DataForSeoConnectionPin } from '../../../scripts/customer-collection-policy.mts';
import constants from '../../../config/constants.json';
import serpPanelConfigJson from '../../../config/serp-panel.json';
import { scheduleTimezone, type JobSchedule } from '../../../scripts/scheduled-jobs.mts';
import { DATAFORSEO_DUMPS_CRON } from './crons.js';
import { isolateState } from './isolate-state.js';
import { dateInTimeZone } from './time-zone.js';
import { arrayField, asRecord, sha256Hex, stringField, wholeUtcDaysBetween } from './shared.js';

const API_BASE = DATAFORSEO_ORIGIN + '/v3';
const CREDENTIAL_REF = 'DATAFORSEO_LOGIN+DATAFORSEO_PASSWORD';
const RESPONSE_BYTE_LIMIT = 8 * 1024 * 1024;
/** A saved answer: the response, and beside it what was asked and the list of the report's searches. */
const CHECKPOINT_BYTE_LIMIT = RESPONSE_BYTE_LIMIT + 256 * 1024;
/** Not the paid calls' deadline: a courtesy read must never hold a finished sweep open. */
const ACCOUNT_TIMEOUT_MS = 10_000;
// The largest single page the provider accepts for ranked keywords.
const RANKED_KEYWORD_LIMIT = 1_000;
const HISTORY_DAYS = 90;
/** The head answers both questions these families ask, and 100 rows keeps a
 * call inside the per-family reserve. */
const BACKLINK_ROW_LIMIT = 100;
/** Ordered by search volume, so the cap holds the demand rather than the tail. */
const KEYWORD_IDEAS_LIMIT = 100;
/** Ordered by keyword intersection; past the first handful the overlap is noise. */
const SERP_COMPETITORS_LIMIT = 20;
/** `keyword_ideas` expands by category, not string: without a ceiling the
 * internet's biggest queries fill every slot. */
const KEYWORD_IDEAS_VOLUME_CEILING = 500_000;
/** The most searched rows of each competitor list; the rest is the tail. */
const COMPETITOR_ROW_LIMIT = 100;
/** The most one request for a competitor's terms can cost: the published price
 * of the request, and of each row in its answer. */
const COMPETITOR_TERMS_CALL_USD = Number((0.012 + COMPETITOR_ROW_LIMIT * 0.00012).toFixed(6));
/** A competitor's first result page is what a page of ours would replace. */
const COMPETITOR_TERM_POSITION = 10;
/** Below this many searches a month a term is not worth a page of its own. */
const COMPETITOR_TERM_MIN_VOLUME = 50;
/** On the provider's scale of 0 to 100: above it the first page is held by
 * sites a small one does not displace. */
const COMPETITOR_TERM_MAX_DIFFICULTY = 50;
/** The published price of one live search in Google AI Mode. Resolving Google's
 * redirect links is part of it. */
const AI_MODE_CALL_USD = 0.004;
/** DataForSEO takes `desktop` or `mobile`, charges for each, and describes no
 * difference between their answers. This is its default. */
const AI_MODE_DEVICE = 'desktop';
/** A saved cap can be set independently of the other portfolio settings. */
export function dataForSeoMonthlyCap(settings: unknown, fallback = constants.monthly_caps.data_usd): number {
  const cap = asRecord(asRecord(settings)?.monthly_caps)?.data_usd;
  return typeof cap === 'number' ? cap : fallback;
}
/** A label is a group name that becomes a CSV value and a readout heading. */
const SERP_PANEL_LABEL_LIMIT = 60;
/** Waits before each retry; the length is the retry budget, spent per FAMILY so
 * a 56-call panel cannot multiply it. A panel search that DataForSEO timed out
 * on has these retries to itself, for the first {@link PART_LOST_LIMIT} searches
 * that use them up. */
const RETRY_BACKOFF_MS = [1_000, 3_000];
/** The longest wait a `Retry-After` may buy before the family fails instead,
 * bounded so a wholly rate-limited sweep still finishes inside `LANE_LEASE_MS`. */
const RETRY_AFTER_CAP_MS = 10_000;
/** How long the lane stays held after its holder last started a provider call:
 * several times the longest call, and the longest a dead run can lock the
 * operator out. */
const LANE_LEASE_MS = 15 * 60_000;

type LlmPlatform = 'google' | 'chat_gpt';

interface DataForSeoTarget extends DumpTarget {
  integration: 'dataforseo';
  /** The market every family for this property is asked in, resolved once per property. */
  locationCode: number;
  languageCode: string;
  /** Whether that scope came from the asset's own entry or the baseline. */
  mappingSource: LaneMappingSource;
}

interface PortfolioCandidate {
  asset: string;
  domain: string;
}

/** One provider call. `body` is posted verbatim, so it may carry only fields the
 * provider documents; everything else true of the call rides beside it in the
 * archived page envelope. */
interface PlannedRequest {
  body: Record<string, unknown>;
  /** The cluster this tracked query measures, archived with the observation and
   * never transmitted: a label read from today's config would silently relabel
   * history when a cluster is renamed. */
  label?: string;
  /** The last day, in the workspace's time zone, this request may be bought:
   * the end date of the tracked term it asks for. Never transmitted. */
  until?: string;
}

type AskedSearch = Pick<PlannedRequest, 'body' | 'label'>;

/** One paid response, durable before the report is archived. These
 * objects are resumable working evidence, not complete family manifests; every
 * read model continues to trust only signal_dump_runs. */
interface DataForSeoRequestCheckpoint {
  schemaVersion: 1;
  asset: string;
  report: DataForSeoReport;
  reportDate: string;
  requestHash: string;
  page: DumpPage;
  providerRows: number;
  costUsd: number;
  taskError: { code: string; message: string } | null;
  costAccounted?: true;
  priceConfirmed?: true;
  rankedKeywordsTruncated?: true;
  /** As the run that bought this one planned the report. It has `requests` for a report that
   * `keepsUnanswered` and for a panel from the queue. */
  plan?: ReportPlan;
}

export const DATAFORSEO_CHECKPOINT_PREFIX = 'checkpoints/dataforseo';
/** Paid answers this collector refused, one per property, day and report. Kept
 * apart from the checkpoints, so that no collection reads one as an answer. */
const DATAFORSEO_REFUSED_PREFIX = 'checkpoints/dataforseo-refused';
/** Each of these holds one folder per property. Erasing a property deletes it. */
export const DATAFORSEO_PROPERTY_PREFIXES = [DATAFORSEO_CHECKPOINT_PREFIX, DATAFORSEO_REFUSED_PREFIX, QUEUE_TICKET_PREFIX] as const;

interface ReportSpec {
  name: DataForSeoReport;
  path: string;
  /** Minimum whole UTC days between successful/unchanged provider snapshots. */
  cadenceDays: number;
  /** One provider POST per entry; all of a family's responses land in one
   * archive with one manifest row. */
  requests(
    target: DataForSeoTarget,
    reportDate: string,
    panel: SerpPanelConfig,
    /** The day tracked terms are read for: one that ended before it is not asked. */
    today: string,
    /** The closest competitors, for a report that sets `competitors`. */
    competitors: readonly string[],
  ): PlannedRequest[];
  /** How many of the closest competitors this report asks about. They come from
   * the site's competitor report of an earlier day, so a site without one is
   * not asked. Such a report is never paid for again before its cadence is
   * over, whoever asks and whether or not the answer could be used. */
  competitors?: number;
  /** The most one request can cost. A report that names it starts only when the
   * cap has room for every request it still misses. Nothing is held for the later
   * ones: a lower cap or another cost in between stops the report halfway. Any
   * other report reserves `MAX_REPORT_COST_USD` for each request. */
  callUsd?(queue: boolean): number;
  /** Whether this family applies to a property at all, without reading config
   * deeply enough to fail: absence of config is not a failed collection, and
   * malformed config is raised from `requests`. Takes the asset id because the
   * on-demand route asks before a target exists. */
  appliesTo?(asset: string, panel: SerpPanelConfig, today: string): boolean;
  /** One request for each tracked term, every week. It runs for minutes rather
   * than seconds: the sweep collects every single-call family before any long
   * one, and each paid response is checkpointed. */
  longRunning?: boolean;
  /** Collected only for a property whose own list of reports names it: a run
   * that means every report leaves it out. The sweep asks for it last and leaves
   * the cap room for the others (`othersUsd`), so a time limit or a cap that runs
   * out stops this report and not the rankings. */
  onlyWhenNamed?: boolean;
  /** Archive a search that got no answer as well, with an empty response: the
   * readers of the report then show it as unknown, and do not lose it. */
  keepsUnanswered?: boolean;
  /** Keep a provider-level task failure beside the family's other responses
   * instead of discarding the run. Transport failures still fail the whole
   * family, and a family whose every request failed is an error, not an empty
   * success. */
  independentRequests?: boolean;
}

export interface DataForSeoDumpOutcome extends SignalDumpOutcome {
  costUsd: number;
  /** Provider calls this family repeated before it landed; 0 on a clean collection. */
  retries: number;
  unconfirmedCost?: true;
}

export interface DataForSeoDumpsResult {
  monitoringAvailable?: boolean;
  attempted: number;
  succeeded: number;
  unchanged: number;
  failed: number;
  costUsd: number;
  outcomes: DataForSeoDumpOutcome[];
  /** Absent on a run that asked DataForSEO nothing. */
  egress?: EgressRunOutcome;
  /** Set instead of a collection: another run held the lane, so every tally above is 0. */
  refused?: DataForSeoRunInFlight;
  /** Reports a collection in parts still owes: its time was up before they were done, or it
   * could not read whether one waits for a repair. */
  unfinished?: number;
  /** Set when this part of a collection stopped early, without a connection or
   * after {@link PART_LOST_LIMIT} lost requests, or could not read what an
   * earlier one saved. The next part should wait. */
  backOff?: true;
  /** Set when everything still owed was handed in and DataForSEO is working on
   * it: the next part has nothing to do for some minutes. */
  waiting?: true;
  /** Reports earlier parts of this collection recorded as failed. */
  failedBefore?: number;
  /** The past dates to repair could not be found, or this run left a report
   * unbought that still waits for its repair, or whose saved answers it could not
   * read. Only one that nothing comes back to is in the tallies above. */
  repairDiscoveryFailed?: true;
}

// The collector lane avoids redundant work within one isolate. The database
// reserves paid attempts across isolates. The local lane cannot wedge shut: the
// holder's `finally`, a restarted runtime and the lease each free it.

/** The run that already holds the lane, as the trigger it refused reports it. */
export interface DataForSeoRunInFlight {
  /** When the holding run started, on the clock its start line was written on. */
  startedAt: string;
  /** Whole seconds. */
  runningSeconds: number;
  /** The holder's scope, or null for a portfolio run. */
  scope: DataForSeoCollectScope | null;
  /** Set when the holder is re-collecting reports missed during an outage. */
  recovery?: true;
  /** When the lane frees itself if the holder starts no further provider call. */
  leaseExpiresAt: string;
}

interface CollectorLane {
  /** Rising within this isolate, and the release token: a run whose lease expired
   * and was taken over must not free the lane its successor now holds. */
  readonly token: number;
  readonly startedAtMs: number;
  /** The lease runs from here: the claim, then each provider call the holder
   * starts, so a sweep longer than the lease keeps the lane while it works. */
  activeAtMs: number;
  readonly scope: DataForSeoCollectScope | null;
  readonly recovery: boolean;
}

const lanes = new Map<string, CollectorLane>();
let laneTokens = 0;
// Forgetting frees the lane but keeps the tokens rising, so a run still going
// from before cannot free the lane of a run started after it.
isolateState('DataForSEO collector lane', { forget: () => lanes.clear(), held: () => lanes.size > 0 });

type LaneClaim =
  | { token: number; blockedBy: null }
  | { token: null; blockedBy: DataForSeoRunInFlight };

/** Take the lane, or report who has it. Synchronous so two triggers in one tick see each other. */
function claimLane(
  workspaceId: string,
  nowMs: number,
  scope: DataForSeoCollectScope | null,
  recovery: boolean,
  preserveRecoveryLock: boolean,
): LaneClaim {
  const held = lanes.get(workspaceId);
  if (held && (nowMs < held.activeAtMs + LANE_LEASE_MS || (preserveRecoveryLock && held.recovery))) {
    return { token: null, blockedBy: laneHolder(held, nowMs) };
  }
  const token = (laneTokens += 1);
  lanes.set(workspaceId, { token, startedAtMs: nowMs, activeAtMs: nowMs, scope, recovery });
  return { token, blockedBy: null };
}

function releaseLane(workspaceId: string, token: number): void {
  if (lanes.get(workspaceId)?.token === token) lanes.delete(workspaceId);
}

/** One run's hold on the lane. */
interface LaneHold {
  /** Throws `collection_superseded` unless this run still holds the lane. A
   * run checks before each purchase and each manifest write: one that stalled
   * past its lease and was replaced adds nothing beside its successor. Its
   * completed calls are already settled in the request charges the monthly
   * meter reads. */
  assertHeld(): void;
  /** A provider call is starting, so the lease runs from now. Nothing else
   * renews it: a run stalled in storage frees the lane on schedule. */
  renew(): void;
}

function holdLane(workspaceId: string, token: number, clock: () => number): LaneHold {
  const assertHeld = () => {
    if (lanes.get(workspaceId)?.token === token) return;
    throw new SignalError(
      'collection_superseded',
      'Another DataForSEO collection took the lane after this run went 15 minutes without starting a provider call.',
    );
  };
  return {
    assertHeld,
    renew: () => {
      assertHeld();
      const held = lanes.get(workspaceId)!;
      const nowMs = clock();
      if (nowMs > held.activeAtMs) held.activeAtMs = nowMs;
    },
  };
}

function laneHolder(held: CollectorLane, nowMs: number): DataForSeoRunInFlight {
  return {
    startedAt: new Date(held.startedAtMs).toISOString(),
    runningSeconds: Math.max(0, Math.round((nowMs - held.startedAtMs) / 1000)),
    scope: held.scope,
    ...(held.recovery ? { recovery: true } : {}),
    leaseExpiresAt: new Date(held.activeAtMs + LANE_LEASE_MS).toISOString(),
  };
}

/** Narrow a run to one property, and optionally to some of its families. The
 * route validates both fields; the scope is applied as the narrowing itself,
 * so nothing downstream needs to trust it. */
export interface DataForSeoCollectScope {
  /** Exactly one property id, matched against the collector's OWN membership
   * query — a scope can only reach a property the weekly lane would collect. */
  asset: string;
  /** A subset of `DATAFORSEO_REPORTS`. Omitted means every applicable family
   * for this property. A scope is an explicit baseline/repair, so it deliberately
   * bypasses the automated freshness filter. */
  families?: readonly string[];
}

/** One collection run in parts, because its caller's time limit is shorter than
 * the work. A part that runs out of time leaves the report it was buying with
 * its paid answers saved and no manifest, and the next part goes on from there. */
export interface DataForSeoCollection {
  /** When the collection was due. Every part files its reports under this day:
   * a saved answer and the record of its purchase are both kept by date. */
  dueAt: string;
  /** From 1. */
  part: number;
  /** How many parts before this one ended as failed; absent for none. */
  failedParts?: number;
  /** A part starts no provider call from here on. */
  stopAtMs: number;
  /** The time for the whole collection is over: this part buys nothing and
   * records each report still owed as failed, with the answers it has. */
  closing: boolean;
  /** Whether a person waits for this part to end. Asked between two provider
   * calls, so the part ends on an answer it has paid for and saved. */
  personWaiting?: () => Promise<boolean>;
}

export interface DataForSeoDumpsOptions {
  nowMs?: number;
  /** The purchasing clock can advance even when the report date stays fixed. */
  requestClock?: () => number;
  fetchImpl?: typeof fetch;
  login?: string;
  password?: string;
  monthlyCapUsd?: number;
  /** Override the built-in config/serp-panel.json (tests inject their own). */
  serpPanelConfig?: SerpPanelConfig;
  /** The workspace's saved time zone, whose calendar an end date is read in. */
  osTimeZone?: string;
  /** Override the retry waits (tests use zeroes, or `[]` for no retry at all). */
  retryBackoffMs?: number[];
  /** Override the compiled-in config/integrations.json mapping (tests state
   * their own register instead of editing the operator's file). */
  laneRegister?: LaneRegister;
  /** Where this run's config came from, per file; reported on the completion line. */
  configSources?: ConfigSourceMap;
  /** One property instead of the portfolio — see `DataForSeoCollectScope`. */
  scope?: DataForSeoCollectScope | null;
  /** Workspace properties explicitly approved for an automated paid schedule. */
  scheduledAssets?: ReadonlyMap<string, readonly string[]>;
  approvedCredential?: DataForSeoConnectionPin;
  authorizePurchase?: () => Promise<void>;
  signal?: AbortSignal;
  /** The customer schedule requires a saved cap and stops on an unconfirmed bill. */
  fenceUnsettled?: true;
  /** Whether a daily recovery finishes what this run leaves half bought. Left out,
   * a server on its own has one, and a customer's has none. */
  recoveryFollows?: boolean;
  /** When a late run was due, if its reports are filed under that day. */
  dueAt?: string;
  /** When the weekly collection runs, if the workspace changed it. */
  weeklySchedule?: Pick<JobSchedule, 'cron' | 'timezone'>;
  collection?: DataForSeoCollection;
  /** How the weekly sweep asks for the tracked panel, `SERP_PANEL_DELIVERY` if
   * left out. A person's own press for one property is always answered live, and
   * so is the daily recovery of a standalone installation. */
  serpPanelDelivery?: SerpPanelDelivery;
  /** Override the wait between two looks at the queue (tests move their clock). */
  queueWait?: () => Promise<void>;
  /** A scheduled sweep and its automatic retry must never take over outage recovery. */
  preserveRecoveryLock?: true;
  /** Override the run's egress gate (tests control the verdict TTL); every other
   * caller gets a real one over the same fetcher. */
  egress?: EgressGate;
}

/** The run's egress question, carried to every call that might owe it. */
interface EgressLane {
  gate: EgressGate;
  transport: TransportWatch;
}

const REPORTS: ReportSpec[] = [
  {
    name: 'ranked-keywords',
    path: DATAFORSEO_REPORT_PATHS.rankedKeywords,
    cadenceDays: DATAFORSEO_WEEKLY_CADENCE_DAYS,
    requests: (target) => [
      {
        body: {
          target: target.propertyRef,
          location_code: target.locationCode,
          language_code: target.languageCode,
          item_types: ['organic', 'featured_snippet', 'ai_overview_reference'],
          historical_serp_mode: 'live',
          include_clickstream_data: false,
          limit: RANKED_KEYWORD_LIMIT,
          filters: [
            ['keyword_data.keyword_info.search_volume', '>', 0],
            'and',
            ['ranked_serp_element.serp_item.rank_group', '<=', 100],
          ],
          order_by: ['keyword_data.keyword_info.search_volume,desc'],
          tag: `${target.asset}:ranked-keywords`,
        },
      },
    ],
  },
  {
    name: 'backlinks-summary',
    path: DATAFORSEO_REPORT_PATHS.backlinksSummary,
    cadenceDays: DATAFORSEO_WEEKLY_CADENCE_DAYS,
    requests: (target) => [
      {
        body: {
          target: target.propertyRef,
          include_subdomains: true,
          backlinks_status_type: 'live',
          internal_list_limit: 10,
          tag: `${target.asset}:backlinks-summary`,
        },
      },
    ],
  },
  {
    name: 'backlinks-new-lost',
    path: DATAFORSEO_REPORT_PATHS.backlinksNewLost,
    cadenceDays: DATAFORSEO_WEEKLY_CADENCE_DAYS,
    requests: (target, reportDate) => {
      // This endpoint accepts completed days only: the archive says when we
      // observed, the request ends yesterday.
      const completedThrough = reportDateOffset(reportDate, -1);
      return [
        {
          body: {
            target: target.propertyRef,
            date_from: reportDateOffset(completedThrough, -(HISTORY_DAYS - 1)),
            date_to: completedThrough,
            group_range: 'week',
            tag: `${target.asset}:backlinks-new-lost`,
          },
        },
      ];
    },
  },
  {
    // The names behind the referring-domain count; what `reclamation_targets`
    // is pointed at.
    name: 'backlinks-referring-domains',
    path: DATAFORSEO_REPORT_PATHS.referringDomains,
    cadenceDays: DATAFORSEO_WEEKLY_CADENCE_DAYS,
    requests: (target) => [
      {
        body: {
          target: target.propertyRef,
          include_subdomains: true,
          backlinks_status_type: 'live',
          limit: BACKLINK_ROW_LIMIT,
          // Rank first, so a truncated response keeps the domains worth having.
          order_by: ['rank,desc'],
          tag: `${target.asset}:backlinks-referring-domains`,
        },
      },
    ],
  },
  {
    // The anchor profile as a distribution rather than a list.
    name: 'backlinks-anchors',
    path: DATAFORSEO_REPORT_PATHS.anchors,
    cadenceDays: DATAFORSEO_WEEKLY_CADENCE_DAYS,
    requests: (target) => [
      {
        body: {
          target: target.propertyRef,
          include_subdomains: true,
          backlinks_status_type: 'live',
          limit: BACKLINK_ROW_LIMIT,
          // The head carries the shape: the anchors used by the most distinct domains.
          order_by: ['referring_domains,desc'],
          tag: `${target.asset}:backlinks-anchors`,
        },
      },
    ],
  },
  {
    // Seeds come from the panel: the operator's own statement of which head
    // terms matter, already loaded here. A property with no panel gets no ideas
    // rather than ideas grown from a guess.
    name: 'keyword-ideas',
    path: DATAFORSEO_REPORT_PATHS.keywordIdeas,
    cadenceDays: DATAFORSEO_MONTHLY_CADENCE_DAYS,
    appliesTo: (asset, panel, today) => searchPanelTracked(serpPanelEntry(panel, asset), today),
    requests: (target, _reportDate, panel, today) => {
      const seeds = trackedQueries(panel, target.asset, today);
      if (seeds.length === 0) return [];
      const ends = seeds.flatMap(({ until }) => until === null ? [] : [until]).sort();
      return [{
        ...(ends.length === 0 ? {} : { until: ends[0]! }),
        body: {
          keywords: seeds.map((q) => q.keyword),
          location_code: target.locationCode,
          language_code: target.languageCode,
          limit: KEYWORD_IDEAS_LIMIT,
          order_by: ['keyword_info.search_volume,desc'],
          // The upper bound is the load-bearing filter: `keyword_ideas` expands
          // by category, so without it the internet's largest queries fill
          // every slot.
          filters: [
            ['keyword_info.search_volume', '>', 0],
            'and',
            ['keyword_info.search_volume', '<', KEYWORD_IDEAS_VOLUME_CEILING],
          ],
          tag: `${target.asset}:keyword-ideas`,
        },
      }];
    },
  },
  {
    // Who else holds the SERPs this property competes on.
    name: 'serp-competitors',
    path: DATAFORSEO_REPORT_PATHS.competitors,
    cadenceDays: DATAFORSEO_MONTHLY_CADENCE_DAYS,
    requests: (target) => [
      {
        body: {
          target: target.propertyRef,
          location_code: target.locationCode,
          language_code: target.languageCode,
          limit: SERP_COMPETITORS_LIMIT,
          // By how many of our keywords they also rank for, not by their size.
          order_by: ['intersections,desc'],
          // The property intersects itself on every keyword, so it is excluded.
          filters: [
            ['intersections', '>', 0],
            'and',
            ['domain', '<>', target.propertyRef],
          ],
          tag: `${target.asset}:serp-competitors`,
        },
      },
    ],
  },
  llmReport('google'),
  llmReport('chat_gpt'),
  {
    // The terms a competitor is on the first result page for and this property
    // does not rank for at all.
    name: 'competitor-terms',
    path: DATAFORSEO_REPORT_PATHS.domainIntersection,
    cadenceDays: DATAFORSEO_MONTHLY_CADENCE_DAYS,
    competitors: COMPETITOR_TERM_SITES,
    callUsd: () => COMPETITOR_TERMS_CALL_USD,
    independentRequests: true,
    requests: (target, _reportDate, _panel, _today, competitors) =>
      competitors.map((competitor) => ({
        body: {
          target1: competitor,
          target2: target.propertyRef,
          intersections: false,
          location_code: target.locationCode,
          language_code: target.languageCode,
          item_types: ['organic'],
          include_clickstream_data: false,
          limit: COMPETITOR_ROW_LIMIT,
          filters: [
            ['first_domain_serp_element.rank_group', '<=', COMPETITOR_TERM_POSITION],
            'and',
            ['keyword_data.keyword_info.search_volume', '>=', COMPETITOR_TERM_MIN_VOLUME],
            'and',
            ['keyword_data.keyword_info.search_volume', '<', KEYWORD_IDEAS_VOLUME_CEILING],
            'and',
            ['keyword_data.keyword_properties.keyword_difficulty', '<=', COMPETITOR_TERM_MAX_DIFFICULTY],
          ],
          order_by: ['keyword_data.keyword_info.search_volume,desc'],
          tag: `${target.asset}:competitor-terms`,
        },
      })),
  },
  {
    // The questions whose AI answer names the closest competitor and not this
    // property. One competitor: the provider reads several as all of them at once.
    name: 'competitor-questions',
    path: DATAFORSEO_REPORT_PATHS.searchMentions,
    cadenceDays: DATAFORSEO_MONTHLY_CADENCE_DAYS,
    competitors: 1,
    requests: (target, _reportDate, _panel, _today, competitors) =>
      competitors.map((competitor) => ({
        body: {
          location_code: target.locationCode,
          language_code: target.languageCode,
          target: [
            { domain: competitor, search_filter: 'include', search_scope: ['sources'], include_subdomains: true },
            { domain: target.propertyRef, search_filter: 'exclude', search_scope: ['sources'], include_subdomains: true },
          ],
          order_by: ['ai_search_volume,desc'],
          limit: COMPETITOR_ROW_LIMIT,
          tag: `${target.asset}:competitor-questions`,
        },
      })),
  },
  {
    // The hand-picked panel: one call per (query, device), still one family,
    // one archive and one manifest row per property per run. The content hash
    // that decides `success` vs `unchanged` covers every page's body, `device`
    // included.
    name: 'serp-panel',
    path: DATAFORSEO_REPORT_PATHS.panel,
    cadenceDays: DATAFORSEO_WEEKLY_CADENCE_DAYS,
    appliesTo: (asset, panel, today) => searchPanelTracked(serpPanelEntry(panel, asset), today),
    callUsd: (queue) => serpPanelCallUsd(queue ? 'queue' : 'live'),
    longRunning: true,
    independentRequests: true,
    requests: (target, _reportDate, panel, today) =>
      // Device-inner: a query's two result pages sit side by side in the
      // archive. `device` is a provider field and goes in the body; `label` is
      // our taxonomy and rides beside it. Both device pages carry the same label.
      trackedQueries(panel, target.asset, today).flatMap(({ keyword, label, until }) =>
        SERP_PANEL_DEVICES.map((device) => ({
          body: {
            keyword,
            location_code: target.locationCode,
            language_code: target.languageCode,
            device,
            depth: SERP_PANEL_DEPTH,
            // Without this the AI Overview is often absent even when Google served one.
            load_async_ai_overview: true,
            // A live call otherwise returns Google's redirect links in place of
            // the ranked pages. Resolving them here is part of the call's price.
            resolve_goto_urls: true,
            // Named, because the provider's default is on and it is charged for.
            resolve_poisoned_results: SERP_PANEL_RESTORES_REPLACED,
            tag: `${target.asset}:serp-panel`,
          },
          // Omitted, not empty, when the panel labels nothing: an unlabelled
          // collection archives byte-for-byte what it always did.
          ...(label === null ? {} : { label }),
          ...(until === null ? {} : { until }),
        })),
      ),
  },
  {
    // The same tracked terms, asked in Google AI Mode: which pages its answer
    // links to.
    name: DATAFORSEO_AI_MODE_REPORT,
    path: DATAFORSEO_REPORT_PATHS.aiMode,
    cadenceDays: DATAFORSEO_WEEKLY_CADENCE_DAYS,
    appliesTo: (asset, panel, today) => searchPanelTracked(serpPanelEntry(panel, asset), today),
    callUsd: () => AI_MODE_CALL_USD,
    longRunning: true,
    independentRequests: true,
    onlyWhenNamed: true,
    keepsUnanswered: true,
    requests: (target, _reportDate, panel, today) =>
      trackedQueries(panel, target.asset, today).map(({ keyword, label, until }) => ({
        body: {
          keyword,
          location_code: target.locationCode,
          language_code: target.languageCode,
          device: AI_MODE_DEVICE,
          // Without this an answer names Google's redirect links instead of the pages.
          resolve_goto_urls: true,
          tag: `${target.asset}:${DATAFORSEO_AI_MODE_REPORT}`,
        },
        ...(label === null ? {} : { label }),
        ...(until === null ? {} : { until }),
      })),
  },
];

function llmReport(platform: LlmPlatform): ReportSpec {
  const name =
    platform === 'chat_gpt'
      ? 'llm-mentions-chatgpt'
      : 'llm-mentions-google';
  return {
    name,
    path: DATAFORSEO_REPORT_PATHS.llmMentions,
    // DataForSEO takes 60 days to refresh this data in full, so a weekly read
    // mostly buys the same answer again.
    cadenceDays: DATAFORSEO_MONTHLY_CADENCE_DAYS,
    requests: (target) => [
      {
        body: {
          location_code: target.locationCode,
          language_code: target.languageCode,
          platform,
          target: [
            {
              domain: target.propertyRef,
              search_filter: 'include',
              search_scope: ['sources', 'search_results'],
              include_subdomains: true,
            },
          ],
          internal_list_limit: 10,
          tag: `${target.asset}:${name}`,
        },
      },
    ],
  };
}

/** One entry of a property's tracked panel: the bare string is the query; the
 * object form adds the cluster `label` this query measures, and `until`, the
 * last day it is tracked. */
export type SerpPanelQuery = string | { query: string; label?: string; until?: string };

export interface SerpPanelAssetConfig {
  queries: SerpPanelQuery[];
}

export interface SerpPanelConfig {
  assets: Record<string, SerpPanelAssetConfig>;
}

const SERP_PANEL_CONFIG = serpPanelConfigJson as SerpPanelConfig;

/** Lenient lookup, so an unconfigured property is skipped without a malformed
 * one aborting the sweep here. */
function serpPanelEntry(panel: SerpPanelConfig, asset: string): unknown {
  const assets = panel?.assets;
  return assets && typeof assets === 'object'
    ? (assets as Record<string, unknown>)[asset]
    : undefined;
}

/** A tracked query as the collector will ask it and store it: the keyword the
 * provider is sent, and the cluster the archive keeps beside the answer. */
interface TrackedQuery {
  keyword: string;
  label: string | null;
  until: string | null;
}

/** The panel's own size rule: every tracked term is one metered call or more, so
 * a panel has a ceiling. Not applied to `keyword-ideas`, which seeds one call
 * from the same config. */
function panelWithinCostCeiling(requests: readonly PlannedRequest[], asset: string): void {
  const terms = new Set(requests.map(({ body }) => body.keyword)).size;
  if (terms > SERP_PANEL_QUERY_LIMIT) {
    throw new SignalError(
      'config_invalid',
      `${terms} tracked terms for ${asset} · the panel cap is ${SERP_PANEL_QUERY_LIMIT}`,
    );
  }
}

/** What the budget gate asks to be free before it starts a report. A panel
 * whose settings cannot be read is refused by the collection itself. */
export function dataForSeoReserveUsd(asset: string, report: string, today: string,
  panel: SerpPanelConfig = SERP_PANEL_CONFIG, delivery: SerpPanelDelivery = SERP_PANEL_DELIVERY): number {
  if (report === 'competitor-terms') return Number((COMPETITOR_TERM_SITES * COMPETITOR_TERMS_CALL_USD).toFixed(6));
  if (report !== 'serp-panel' && report !== DATAFORSEO_AI_MODE_REPORT) return MAX_REPORT_COST_USD;
  try {
    const terms = Math.min(Math.max(trackedQueries(panel, asset, today).length, 1), SERP_PANEL_QUERY_LIMIT);
    return report === 'serp-panel' ? serpPanelReserveUsd(terms, delivery) : Number((terms * AI_MODE_CALL_USD).toFixed(6));
  } catch { return MAX_REPORT_COST_USD; }
}

/** The room under the cap for what comes before a report that is collected only
 * when named: this week's weekly reports of `plan` that are not stored yet, also
 * one that was refused or stopped halfway, and the tracked panels that the weekly
 * collections still to come this month will buy. A person can start this run on
 * any day, so those are counted from the schedule and not from the day of the run. */
async function othersUsd(store: WorkspaceStore, plan: PlannedReport[], panel: SerpPanelConfig, reportDate: string, nowMs: number, today: string,
  schedule: Pick<JobSchedule, 'cron' | 'timezone'>, delivery: SerpPanelDelivery): Promise<number> {
  const weekly = plan.filter(({ report }) => !report.onlyWhenNamed && report.cadenceDays === DATAFORSEO_WEEKLY_CADENCE_DAYS);
  const { due, skippedFresh } = await dueDataForSeoPlan(store, weekly, reportDate, () => false);
  const panelDueOn = new Map(skippedFresh.filter(({ report }) => report === 'serp-panel').map(({ asset, nextDueDate }) => [asset, nextDueDate]));
  const reserveUsd = ({ target, report }: PlannedReport) => dataForSeoReserveUsd(target.asset, report.name, today, panel, delivery);
  return due.reduce((sum, item) => sum + reserveUsd(item), 0)
    + weekly.filter(({ report }) => report.name === 'serp-panel').reduce((sum, item) => sum + reserveUsd(item)
      * weeklyCollectionsLeft(schedule, panelDueOn.get(item.target.asset) ?? reportDateOffset(reportDate, DATAFORSEO_WEEKLY_CADENCE_DAYS), nowMs), 0);
}

/** How many runs of `schedule` in the rest of this UTC month, the month of the cap,
 * collect a weekly report that is next due on `dueOn`. */
function weeklyCollectionsLeft(schedule: Pick<JobSchedule, 'cron' | 'timezone'>, dueOn: string, nowMs: number): number {
  const runs = new Cron(schedule.cron, { timezone: scheduleTimezone(schedule), paused: true });
  const month = new Date(nowMs).toISOString().slice(0, 7);
  // `nextRun` gives a run after a time, and one at midnight counts too.
  const before = (day: string) => Date.parse(`${day}T00:00:00.000Z`) - 1000;
  let left = 0;
  for (let after = Math.max(nowMs, before(dueOn)); ;) {
    const day = runs.nextRun(new Date(after))?.toISOString().slice(0, 10);
    if (day?.slice(0, 7) !== month) return left;
    left += 1;
    after = before(reportDateOffset(day, DATAFORSEO_WEEKLY_CADENCE_DAYS));
  }
}

/** The terms tracked on `today`, a date in the workspace's time zone: one whose
 * end date is before it is left out, so nothing has to rewrite the list for a
 * term to stop. Validated for shape; every rule is a config error rather than a
 * silent repair, because a trimmed, deduplicated or emptied panel would bill
 * for one question and answer another. */
export function trackedQueries(panel: SerpPanelConfig, asset: string, today: string): TrackedQuery[] {
  const entry = serpPanelEntry(panel, asset);
  const queries = (entry as SerpPanelAssetConfig | undefined)?.queries;
  if (!Array.isArray(queries) || queries.length === 0) {
    throw new SignalError(
      'config_invalid',
      `config/serp-panel.json entry for ${asset} has no tracked queries.`,
    );
  }
  const seen = new Set<string>();
  /** Normalized cluster label -> the spelling that claimed it first. */
  const claimedLabels = new Map<string, string>();
  const tracked: TrackedQuery[] = [];
  for (const item of queries) {
    if (typeof item !== 'string' && asRecord(item) === null) {
      throw new SignalError(
        'config_invalid',
        `config/serp-panel.json lists a tracked query for ${asset} that is neither a string nor a { query, label, until } object.`,
      );
    }
    const source: Record<string, unknown> =
      typeof item === 'string' ? { query: item } : asRecord(item)!;
    const raw = source.query;
    const keyword = typeof raw === 'string' ? raw.trim() : '';
    if (keyword.length === 0) {
      throw new SignalError(
        'config_invalid',
        `config/serp-panel.json lists a blank tracked query for ${asset}.`,
      );
    }
    const key = keyword.toLowerCase();
    if (seen.has(key)) {
      throw new SignalError(
        'config_invalid',
        `config/serp-panel.json repeats the tracked query "${keyword}" for ${asset}.`,
      );
    }
    seen.add(key);
    const label = trackedLabel(source.label, keyword, asset, claimedLabels);
    // Neither "no end" nor "ended": reading it as either could buy a term the
    // operator meant to stop, or stop one they meant to keep.
    if (searchTermUntilUnreadable(item)) {
      throw new SignalError(
        'config_invalid',
        `config/serp-panel.json gives the tracked query "${keyword}" an end date for ${asset} that is not a YYYY-MM-DD date.`,
      );
    }
    if (!searchTermEnded(item, today)) tracked.push({ keyword, label, until: searchTermUntil(item) });
  }
  return tracked;
}

/** The cluster this query measures, or null: labelling is optional. Grouping is
 * an exact-string match on the stored label, so two spellings of one label are
 * the same mistake as two spellings of one term. */
function trackedLabel(
  value: unknown,
  keyword: string,
  asset: string,
  claimed: Map<string, string>,
): string | null {
  if (value === undefined) return null;
  const label = typeof value === 'string' ? value.trim() : '';
  if (label.length === 0) {
    throw new SignalError(
      'config_invalid',
      `config/serp-panel.json gives the tracked query "${keyword}" a blank label for ${asset}; omit the field instead.`,
    );
  }
  if (label.length > SERP_PANEL_LABEL_LIMIT) {
    throw new SignalError(
      'config_invalid',
      `config/serp-panel.json labels the tracked query "${keyword}" with ${label.length} characters for ${asset}; the cluster-label cap is ${SERP_PANEL_LABEL_LIMIT}.`,
    );
  }
  const first = claimed.get(label.toLowerCase());
  if (first !== undefined && first !== label) {
    throw new SignalError(
      'config_invalid',
      `config/serp-panel.json spells one cluster two ways for ${asset}: "${first}" and "${label}".`,
    );
  }
  claimed.set(label.toLowerCase(), label);
  return label;
}

/** One collection, whichever door it came through, and never two at once. A
 * refused trigger returns a zeroed result carrying `refused` rather than
 * throwing: the cron must not record a platform failure, and the route turns
 * it into a 409. */
export async function runDataForSeoDumps(
  env: IngestEnv,
  options: DataForSeoDumpsOptions = {},
): Promise<DataForSeoDumpsResult> {
  return await runCollector(env, options, null, startsRepairs(options) && !options.scope && !options.collection?.closing);
}

/** The first part of a customer server's run archives, at no cost, what was paid
 * for and never archived. The weekly collection does it too, because it can be
 * approved without the daily recovery. */
const startsRepairs = (options: DataForSeoDumpsOptions): boolean => options.fenceUnsettled === true
  && options.scheduledAssets !== undefined && (options.collection?.part ?? 1) === 1;

/** The day a late automatic collection is filed under: the day it was due, so
 * that the next weekly one is not skipped as fresh. A week after that day it is
 * the new week's collection, and the day it runs is its own. */
export function lateReportDate(dueOn: string, today: string): string {
  return wholeUtcDaysBetween(dueOn, today) < DATAFORSEO_WEEKLY_CADENCE_DAYS ? dueOn : today;
}

/** Daily re-collection of the (property, family) pairs the open
 * `os-egress-down` flag names, and of the reports in {@link stoppedReports} that were
 * stopped halfway, filed under the day of the run that failed. A family that
 * failed at the provider before anything was paid for is on neither list. Free
 * when nothing is owed: both are read before the lane is claimed or anything is
 * logged. */
export async function runDataForSeoRecovery(
  env: IngestEnv,
  options: Omit<DataForSeoDumpsOptions, 'scope'> = {},
): Promise<DataForSeoDumpsResult> {
  const owed = await openEgressLaneRecord(env, 'dataforseo');
  const repairCheckpoints = startsRepairs(options);
  if (owed === null && !repairCheckpoints && (await stoppedReports(env.STORE, new Date(options.nowMs ?? Date.now()).toISOString().slice(0, 10))).length === 0) {
    return { attempted: 0, succeeded: 0, unchanged: 0, failed: 0, costUsd: 0, outcomes: [] };
  }
  return await runCollector(env, { ...options, scope: null }, { owed }, repairCheckpoints);
}

/** What a daily recovery has to go on with, beside the stopped reports. */
interface RecoveryRun {
  /** What an outage left unmeasured, by the open `os-egress-down` flag. */
  owed: EgressLaneRecord | null;
}

/** A report that no run stored since the day it was filed under. `stopped`: the last run under that
 * day that failed at something else than storing it was stopped (`isStopped`). `unstored`: a run had
 * asked for all it could and did not store it. Also when a recovery was stopped since, the report then
 * keeps to the searches that it was begun with. */
interface StoppedReport { asset: string; report: string; date: string; stopped: boolean; unstored: boolean }

/** The errors of such a run: the storage failed, or no answer came out of DataForSEO's queue in time. */
const UNSTORED_ERRORS = [LOCAL_STORE_FAILED, QUEUE_UNFINISHED_ERROR];

/** How long a report that was stopped halfway waits for a daily recovery: its week, and one
 * more for a server that ran none on the last days of it. */
const STOPPED_REPORT_DAYS = 2 * DATAFORSEO_WEEKLY_CADENCE_DAYS;

/** The stopped reports that a recovery on `today` still goes on with, the oldest day first.
 * On the last of these days it runs before the weekly collection. */
async function stoppedReports(store: WorkspaceStore, today: string): Promise<StoppedReport[]> {
  const runs = await store.read((tx) => tx.query<{ asset: string; report: string; date: string; unstored: boolean; code: string | null }>(
    `SELECT asset, report, date::text AS date, unstored, code FROM (
       SELECT asset_id AS asset, report, report_date AS date, bool_or(error_code = ANY($3::text[])) AS unstored,
              (array_agg(error_code ORDER BY requested_at DESC, run_seq DESC) FILTER (WHERE error_code <> ALL($3::text[])))[1] AS code
         FROM noticeos.archive_runs failed
        WHERE integration = 'dataforseo' AND report_date >= $1::date - $2::int AND report_date <= $1::date AND status = 'error'
          AND NOT EXISTS (SELECT FROM noticeos.archive_runs stored WHERE stored.integration = 'dataforseo' AND stored.asset_id = failed.asset_id
            AND stored.report = failed.report AND stored.report_date >= failed.report_date AND stored.status <> 'error')
        GROUP BY asset_id, report, report_date) last_run
      ORDER BY date, asset, report`,
    [today, STOPPED_REPORT_DAYS, UNSTORED_ERRORS]));
  // A failure that is about the report itself would only come again.
  return runs.map(({ code, ...run }) => ({ ...run, stopped: isStopped(code), final: code !== null && !isStopped(code) }))
    .filter(({ unstored, stopped, final }) => (unstored || stopped) && !final);
}

async function runCollector(
  env: IngestEnv,
  options: DataForSeoDumpsOptions,
  /** The daily recovery and what it goes on with, or null for a collection. */
  recoveryRun: RecoveryRun | null,
  repairCheckpoints: boolean,
): Promise<DataForSeoDumpsResult> {
  const nowMs = options.nowMs ?? Date.now();
  const workspaceId = await env.STORE.workspaceId();
  const claim = claimLane(workspaceId, nowMs, options.scope ?? null, recoveryRun !== null, options.preserveRecoveryLock === true);
  if (claim.blockedBy) {
    // Neither a start nor a complete line: "one start, no complete" keeps
    // meaning an interrupted run.
    console.log(
      JSON.stringify({
        event: 'dataforseo_dumps_refused',
        reason: 'run_in_flight',
        ...(options.scope
          ? {
              scope: {
                asset: options.scope.asset,
                families: options.scope.families ?? null,
              },
            }
          : {}),
        inFlight: claim.blockedBy,
      }),
    );
    return {
      attempted: 0,
      succeeded: 0,
      unchanged: 0,
      failed: 0,
      costUsd: 0,
      outcomes: [],
      refused: claim.blockedBy,
    };
  }
  // The clock the lane was claimed on: an injected `nowMs` never advances.
  const lane = holdLane(workspaceId, claim.token, options.nowMs === undefined ? Date.now : () => nowMs);
  try {
    return await collectDueReports(env, options, nowMs, recoveryRun, repairCheckpoints, lane);
  } finally {
    releaseLane(workspaceId, claim.token);
  }
}

/** Is this (property, family) on the outage entry? A property named with no
 * family list went unmeasured whole, so every family of it is owed that a run
 * collects without its name. */
function owedFamily(owed: EgressLaneRecord, asset: string, family: string): boolean {
  if (!owed.unmeasuredAssets.includes(asset)) return false;
  const families = owed.parts?.[asset];
  return families === undefined ? family !== DATAFORSEO_AI_MODE_REPORT : families.includes(family);
}

async function collectDueReports(
  env: IngestEnv,
  options: DataForSeoDumpsOptions,
  nowMs: number,
  recoveryRun: RecoveryRun | null,
  repairCheckpoints: boolean,
  lane: LaneHold,
): Promise<DataForSeoDumpsResult> {
  const recovery = recoveryRun !== null, owed = recoveryRun?.owed ?? null;
  const requestedAt = new Date(nowMs).toISOString();
  const { collection } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  // A caller that handed us a login is a test, so the source is `env` by definition.
  const approval = options.approvedCredential;
  const resolved = await resolveCredential(env, 'dataforseo', approval ? 'store-only' : 'legacy-fallback');
  if (approval && (resolved.source !== 'store' || resolved.connectionId !== approval.connectionId || resolved.secretVersion !== approval.secretVersion)) {
    throw new SignalError(APPROVAL_CHANGED, 'Review the stored DataForSEO connection and renew its paid scheduling approval.');
  }
  const health = await tryHealthConnection(env, 'dataforseo', resolved);
  const monitoring = beginCollection(env.STORE, health);
  const login = options.login ?? resolved.fields.DATAFORSEO_LOGIN;
  const password = options.password ?? resolved.fields.DATAFORSEO_PASSWORD;
  const credentialSource: CredentialSource =
    options.login === undefined && options.password === undefined
      ? resolved.source
      : 'env';
  // Not connected at all is no work, not a failure: nothing is planned, reserved
  // or logged. A stored login this Worker cannot open is still connected, and
  // still fails below.
  if (
    (!login || !password) &&
    options.login === undefined &&
    options.password === undefined &&
    !(await credentialConnected(env, 'dataforseo', resolved))
  ) {
    console.log(JSON.stringify({ event: 'dataforseo_dumps_not_connected', ...(recovery ? { recovery: true } : {}) }));
    return { attempted: 0, succeeded: 0, unchanged: 0, failed: 0, costUsd: 0, outcomes: [] };
  }
  const monthlyCapUsd = options.monthlyCapUsd ?? dataForSeoMonthlyCap(undefined);
  const panel = options.serpPanelConfig ?? SERP_PANEL_CONFIG;
  const osTimeZone = options.osTimeZone ?? OS_TIME_ZONE;
  // Every part of a collection plans from the terms of the day it was due.
  const today = dateInTimeZone(collection ? Date.parse(collection.dueAt) : nowMs, osTimeZone);
  const retryBackoffMs = options.retryBackoffMs ?? RETRY_BACKOFF_MS;
  const scope = options.scope ?? null;
  const approved = options.scheduledAssets;
  // A property its Data sources row declines is neither asked for nor billed:
  // filtered before the plan, so it reserves nothing and writes no attempt row.
  const candidates = (await dataForSeoCandidates(env.STORE, scope?.asset ?? null))
    .filter((candidate) => (!approved || approved.has(candidate.asset)) && !laneDeclined(candidate.asset, 'dataforseo', options.laneRegister));
  const targets = candidates.map((candidate) =>
    dataForSeoTarget(
      candidate,
      sourcedCredentialRef(CREDENTIAL_REF, credentialSource),
      options.laneRegister,
    ),
  );
  const familiesFor = (asset: string) => scope?.families ?? approved?.get(asset);
  // The searches paid for before a stop are saved under that run's day. A report
  // that nothing was paid for waits for its next collection. One that this run can't
  // finish (`goesOn`) would keep the days after it waiting.
  const begun: (StoppedReport & { goesOn: boolean })[] = [];
  // What was paid for these could not be read. They wait, and no repair ends them.
  const unsure: StoppedReport[] = [];
  // A collection's own repairs leave alone what the recovery goes on with. Read while the lane
  // is held, so that no other run can still add to it.
  const stoppedRuns = recovery || (repairCheckpoints && options.recoveryFollows) ? await stoppedReports(env.STORE, requestedAt.slice(0, 10)) : [];
  // Whether a daily recovery goes on with what this run leaves half bought.
  const finishedLater = recovery || (options.recoveryFollows ?? options.fenceUnsettled !== true);
  const planned = sweepPlan(targets, panel, today, familiesFor);
  // A half-bought panel is finished also when all its terms have ended since.
  // So is a report that a person asked for by name.
  const everyReport = recovery || stoppedRuns.length
    ? sweepPlan(targets, panel, BEFORE_ANY_END, (asset) => familiesFor(asset) ?? DATAFORSEO_REPORTS) : [];
  const ownDay = (collection?.dueAt ?? options.dueAt ?? requestedAt).slice(0, 10);
  for (const stopped of stoppedRuns) {
    const item = everyReport.find(({ target, report }) => target.asset === stopped.asset && report.name === stopped.report);
    // A customer server's repairs store what only could not be stored.
    if (!item || (!stopped.stopped && options.fenceUnsettled)) continue;
    try {
      const searches = await sentSearches(env, item, panel, stopped.date, requestedAt.slice(0, 10), options.signal);
      if (!searches.some(mayBePaid)) continue;
      // One of several searches is stored from the answers that are saved, also without one that was lost.
      // Asked only where it decides something: a listing that fails holds up nothing else.
      const isSaved = async () => item.report.independentRequests === true
        && (await savedReports(env, await signalObjectScope(env), stopped.asset, stopped.date, options.signal)).has(stopped.report);
      const unstored = stopped.unstored && (searches.some(isInQueue) || await isSaved());
      if (!unstored && !stopped.stopped) continue;
      begun.push({ ...stopped, unstored, goesOn: unstored || (searches.every(wasBoughtLive) ? await isSaved()
        : (await competitorReportsDue(env, [item.target], stopped.date, false))(stopped.asset, stopped.report) !== 'not-due') });
    } catch (error) {
      options.signal?.throwIfAborted();
      // The code only: a storage or database message can name a host or an object.
      console.warn(JSON.stringify({ event: 'dataforseo_stopped_report_waits', asset: stopped.asset, report: stopped.report, reportDate: stopped.date,
        code: normalizeSignalError(error, 'What was paid for could not be read.').code }));
      unsure.push(stopped);
      begun.push({ ...stopped, goesOn: false });
    }
  }
  const sameReport = (one: StoppedReport, { target, report }: PlannedReport) => one.asset === target.asset && one.report === report.name;
  // Of one report that two runs began, only the newer is finished: both would cost twice.
  const halfBought = begun.filter((one, index) => one.goesOn && !begun.slice(index + 1).some(({ asset, report }) => asset === one.asset && report === one.report));
  // The day that what an outage left owed is collected under. A newer run of the same report
  // that was paid for takes its place.
  const owedOn = owed?.reportDate ? lateReportDate(owed.reportDate, ownDay) : ownDay;
  const isOwed = (item: PlannedReport) => owed !== null && owedFamily(owed, item.target.asset, item.report.name)
    && !begun.some((one) => sameReport(one, item) && one.date > owedOn);
  // What may be half bought under another day is not bought under this one.
  const collectsOwed = (item: PlannedReport) => isOwed(item) && !unsure.some((one) => sameReport(one, item))
    && planned.some(({ target, report }) => target.asset === item.target.asset && report === item.report);
  const isAmong = (reports: StoppedReport[], item: PlannedReport, date: string) =>
    reports.some((one) => sameReport(one, item) && one.date === date);
  const isHalfBought = (item: PlannedReport, date: string) => isAmong(halfBought, item, date);
  // One run files everything under one day. A recovery takes the oldest one first, so that
  // each has its turn before its week is over. What an outage left owed has none next to a
  // half-bought report when this run can collect nothing of it.
  const halfDay = recovery ? halfBought[0]?.date : undefined;
  const owedDay = owed !== null && (halfDay === undefined || everyReport.some(collectsOwed)) ? owedOn : undefined;
  const reportDate = [halfDay, owedDay].filter((day) => day !== undefined).sort()[0] ?? ownDay;
  const owedNext = owedDay === reportDate ? owed : null;
  // A recovery with nothing to buy only repairs.
  const onlyRepairs = recovery && owed === null && halfBought.length === 0;
  const competitorsDue = await competitorReportsDue(env, onlyRepairs ? [] : targets, reportDate, finishedLater);
  const dueState = ({ target, report }: PlannedReport) => competitorsDue(target.asset, report.name);
  const finishes = (item: PlannedReport) => recovery && isHalfBought(item, reportDate);
  const wasUnstored = (item: PlannedReport) => recovery && isAmong(halfBought.filter(({ unstored }) => unstored), item, reportDate);
  // The daily re-collection narrows the sweep to what the outage skipped and what
  // was stopped halfway; the due check below still applies, so a family collected
  // since is not re-bought.
  const fullPlan = recovery
    ? everyReport.filter((item) => finishes(item) || (owedNext !== null && collectsOwed(item) && dueState(item) !== 'not-due'))
    : planned.filter((item) => dueState(item) !== 'not-due');
  // What a run collects under its own date is no repair: it resumes from the
  // saved responses and buys only the missing ones. So does a later recovery.
  const resumes = (item: PlannedReport, date: string) => isHalfBought(item, date) || isAmong(unsure, item, date) || (date === reportDate
    && fullPlan.some(({ target, report }) => target.asset === item.target.asset && report === item.report))
    || (date === owedDay && isOwed(item) && !(owedNext !== null && collectsOwed(item)));
  // A past date is repaired from responses already paid for, so a panel whose
  // terms have all ended since still has its dates repaired.
  const repairable = repairCheckpoints ? sweepPlan(targets, panel, BEFORE_ANY_END, familiesFor) : [];
  const requestClock = options.requestClock ?? (options.nowMs === undefined ? Date.now : () => nowMs);
  const authorization = login && password ? basicAuthorization(login, password) : null;
  // A gate of its own: what it saw would explain away a later failure of this run.
  const repairs = repairable.length ? await recoverDataForSeoCheckpoints(env, repairable, panel, requestedAt, { authorization,
    egress: { gate: new EgressGate(env, { lane: 'dataforseo', fetchImpl, at: requestedAt }), transport: watchTransport(fetchImpl) },
    budget: { collection, queue: { ending: true }, signal: options.signal, requestClock, sent: { calls: 0, lost: 0 }, lane } }, resumes) : { recovered: [], left: 0 };
  const recovered = repairs?.recovered ?? [];
  const leftOpen = repairs === null || repairs.left > 0 || unsure.length > 0;
  if (onlyRepairs) {
    return { ...dumpResult(recovered), ...(leftOpen ? { repairDiscoveryFailed: true as const } : {}) };
  }
  // A named operator collection is an intentional baseline/repair and may force
  // exactly the requested families. Cron and startup catch-up are automation:
  // they must prove each family due from durable manifests before paying.
  const { due: owedNow, skippedFresh } =
    scope === null
      ? await dueDataForSeoPlan(env.STORE, fullPlan, reportDate, finishes)
      : { due: fullPlan, skippedFresh: [] };
  const asked = scope === null && !options.fenceUnsettled
    ? await withoutRefusedToday(env, owedNow, panel, reportDate, osTimeZone, collection ? today : null) : owedNow;
  const due = owedNow.filter((item) => asked.includes(item) || finishes(item));
  // A repair would make these fresh, and none has worked yet. They stay owed. A later part
  // looks again at the ones whose saved answers could not be read (`unseen`).
  const { paid: awaitingRepair, unseen } = options.fenceUnsettled && scope === null
    ? await paidPastReports(env, due.filter((item) => dueState(item) !== 'unknown'), panel, reportDate, requestedAt.slice(0, 10), options.signal) : { paid: [], unseen: 0 };
  const repairDiscovery = leftOpen || awaitingRepair.length > 0 ? { repairDiscoveryFailed: true as const } : {};
  const open = due.filter((item) => !awaitingRepair.includes(item));
  const { left, stopped } = collection ? await withoutRecordedFailures(env.STORE, open, reportDate, collection.dueAt) : { left: open, stopped: [] };
  // A report that keeps failing waits for the others instead of ending every
  // part before them. One collected only by name still waits for all of them.
  const last = left.filter(({ report }) => report.onlyWhenNamed === true);
  const first = last.length === left.length ? last : left.filter((item) => !last.includes(item));
  const turn = first.length > 0 ? Math.floor((collection?.failedParts ?? 0) / FAILED_PARTS_PER_TURN) % first.length : 0;
  const plan = [...first.slice(turn), ...first.slice(0, turn), ...(first === last ? [] : last)];
  // Announce before the sweep can be interrupted: a start without a completion
  // line is interruption evidence, and the next repair resumes checkpoints.
  console.log(
    JSON.stringify({
      event: 'dataforseo_dumps_start',
      properties: targets.length,
      reports: plan.length,
      skippedFresh,
      reportDate,
      // On the start line because a scope is what this run is about to spend on.
      mappingSources: mappingSourceTally(
        targets.map((target) => target.mappingSource),
      ),
      // Present only on an on-demand run, so a weekly line reads as it always has.
      ...(scope ? { scope: { asset: scope.asset, families: scope.families ?? null } } : {}),
      // Present only on the daily outage re-collection.
      ...(recovery ? { recovery: true } : {}),
      ...(awaitingRepair.length > 0
        ? { awaitingRepair: awaitingRepair.map(({ target, report }) => ({ asset: target.asset, report: report.name })) }
        : {}),
    }),
  );

  // Asked before a status-less failure is granted a retry: on a dead uplink the
  // ladder would burn every family's budget against a wall. Only the report
  // calls are watched; the gate's beacons and the free account read use the raw
  // fetcher.
  const egress: EgressLane = {
    gate: options.egress ?? new EgressGate(env, { lane: 'dataforseo', fetchImpl, at: requestedAt, reportDate }),
    transport: watchTransport(fetchImpl),
  };
  // A scoped run answers only for the families it was asked for. Every family
  // the plan attempted leaves the entry whatever became of it, so the daily
  // re-collection never retries a failure it cannot fix. One held back for a
  // repair, or that this part had no time for, was not attempted and stays. So
  // does one whose saved answers could not be read, also when that is recorded
  // as its failure: part of it may be paid for, and only a run under its own date
  // finds that. For the same reason one that is partly paid for stays when it was
  // stopped (`isStopped`), also in an earlier part, which leaves it out of this
  // one's plan. After a week a recovery has a new date, so one that it buys
  // nothing of ends there.
  let unreached: PlannedReport[] = [];
  let unread = false;
  const staysOwed = new Set(open.filter((item) => dueState(item) === 'unknown'));
  // After its week an owed report is collected under this run's date. What stays owed then
  // keeps that date, so that the next run goes on from the answers this one paid for.
  const owedFor = (date: string) => lateReportDate(date, reportDate);
  const keepIfPartlyPaid = async (item: PlannedReport) => {
    const record = owed ?? await openEgressLaneRecord(env, 'dataforseo');
    if (record?.reportDate && owedFamily(record, item.target.asset, item.report.name)
      && await sentSearches(env, item, panel, owedFor(record.reportDate), requestedAt.slice(0, 10), options.signal).then((searches) => searches.some(mayBePaid), () => true)) staysOwed.add(item);
  };
  for (const item of stopped) await keepIfPartlyPaid(item);
  // A search sent into a dead connection may have been billed and is never sent
  // again, so after an outage a part first asks whether the connection is back.
  // It asks through a gate of its own: a good answer kept in the run's gate
  // would explain away the next failure.
  let offline = collection !== undefined && !collection.closing && plan.length > 0 && await lastSeenOffline(env.STORE)
    && await new EgressGate(env, { lane: 'dataforseo', fetchImpl, at: requestedAt }).isDown() && await egress.gate.isDown();
  const egressCoverage = {
    owedFor,
    covers: (asset: string, family: string | null) => {
      const families = familiesFor(asset);
      return (owed === null || owedNext !== null) && (scope === null || asset === scope.asset) && (!approved || approved.has(asset))
        && (!families || (family !== null && families.includes(family)))
        && !(recovery && unsure.some((one) => one.asset === asset && (family === null || one.report === family)))
        && ![...unreached, ...awaitingRepair, ...staysOwed].some(({ target, report }) => target.asset === asset && (family === null || report.name === family));
    },
  };

  if (authorization === null) {
    const error = new SignalError(
      'config_missing',
      'DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD are not configured.',
    );
    const outcomes: DataForSeoDumpOutcome[] = [];
    for (const item of plan) {
      const { target, report } = item;
      lane.assertHeld();
      // A report that could not be stored has a failure of its own on record.
      if (wasUnstored(item)) {
        await keepIfPartlyPaid(item);
        continue;
      }
      const outcome = await archiveDumpFailure(env.STORE, {
        monitoring,
        target,
        report: report.name,
        reportDate,
        requestedAt,
        dataState: 'provider-snapshot',
        error,
        knownZeroCost: true,
      });
      outcomes.push({ ...outcome, costUsd: 0, retries: 0 });
      await keepIfPartlyPaid(item);
    }
    const egressOutcome = await egress.gate.finalize(egressCoverage);
    return { ...finish([...recovered, ...outcomes], scope, skippedFresh, options.configSources, false, egressOutcome, recovery), ...collectionMonitoring(monitoring), ...repairDiscovery };
  }

  if (!Number.isFinite(monthlyCapUsd) || monthlyCapUsd <= 0) {
    throw new SignalError(
      'config_invalid',
      'DataForSEO monthly data cap must be greater than zero.',
    );
  }
  const outcomes: DataForSeoDumpOutcome[] = [];
  const sent = { calls: 0, lost: 0 };
  const weeklyDelivery = options.serpPanelDelivery ?? SERP_PANEL_DELIVERY;
  // The weekly collection is refused while the daily recovery of a standalone installation runs, and is
  // then lost for the week. So that recovery does not wait for DataForSEO: what it still buys, it asks live.
  const queued = scope === null && weeklyDelivery === 'queue' && !(recovery && !collection);
  const queueStartedAtMs = requestClock();
  const queueWait = options.queueWait ?? (() => new Promise<void>((resolve) => setTimeout(resolve, QUEUE_WAIT_MS)));
  const finished = new Set<PlannedReport>();
  const waiting = new Set<PlannedReport>();
  // One pass over the plan, and further ones over the reports whose searches
  // DataForSEO still works on. The parts of a collection are its passes.
  passes: for (let round = offline ? [] : plan; round.length > 0; round = [...waiting]) {
    if (waiting.size > 0) {
      await queueWait();
      options.signal?.throwIfAborted();
    }
    const queue: QueuePass | undefined = queued
      ? { ending: collection ? collection.closing : requestClock() >= queueStartedAtMs + QUEUE_ANSWER_LIMIT_MS } : undefined;
    for (const item of round) {
      const { target, report } = item;
      lane.assertHeld();
      options.signal?.throwIfAborted();
      if (collection && requestClock() >= collection.stopAtMs) break passes;
      // A report that names its price asks for its own room, once its saved answers are read. One that
      // could not be stored may need none.
      if (!options.fenceUnsettled && !collection?.closing && !report.callUsd && !wasUnstored(item)
        && !await canReserveDataForSeo(env.STORE, requestClock(), MAX_REPORT_COST_USD, monthlyCapUsd)) {
        lane.assertHeld();
        const outcome = await archiveDumpFailure(env.STORE, {
          monitoring,
          target,
          report: report.name,
          reportDate,
          requestedAt,
          dataState: 'provider-snapshot',
          error: dataForSeoBudgetExhausted(monthlyCapUsd),
          knownZeroCost: true,
        });
        outcomes.push({ ...outcome, costUsd: 0, retries: 0 });
        finished.add(item);
        await keepIfPartlyPaid(item);
        continue;
      }
      // A person who names the report decides about the rest of the month.
      const keepUsd = report.onlyWhenNamed && scope === null
        ? await othersUsd(env.STORE, sweepPlan(targets, panel, today, familiesFor), panel, reportDate, requestClock(), today,
          options.weeklySchedule ?? { cron: DATAFORSEO_DUMPS_CRON }, weeklyDelivery) : 0;
      const budget: RetryBudget = { store: env.STORE, backoffMs: retryBackoffMs, monthlyCapUsd, requestClock,
        signal: options.signal, fenceUnsettled: options.fenceUnsettled === true, approvedCredential: approval,
        authorizePurchase: options.authorizePurchase, lane, osTimeZone, collection, comesBack: collection ? !collection.closing : recovery,
        finishedLater, keepUsd, unstored: wasUnstored(item), byPerson: scope !== null,
        maybePaid: dueState(item) === 'unknown', queue, ...(queued ? { queueStartedAtMs } : {}), used: 0, retries: 0, confirmedUsd: 0, costUnconfirmed: false, requestLost: false, sent, offline: false, unread: false };
      const outcome = await collectReport(
        env,
        target,
        report,
        reportDate,
        requestedAt,
        authorization,
        egress,
        panel,
        budget,
        monitoring,
      );
      if (budget.unread) {
        unread = true;
        staysOwed.add(item);
      }
      if (outcome === null) {
        offline = budget.offline;
        break passes;
      }
      if (outcome === 'waiting' && scope === null) {
        waiting.add(item);
        continue;
      }
      waiting.delete(item);
      if (outcome === 'unread') continue;
      finished.add(item);
      if (outcome === 'ended') continue;
      if (outcome !== 'waiting' && isStopped(outcome.errorCode)) await keepIfPartlyPaid(item);
      // Nothing is recorded for a person's own press while the sweep's searches
      // are still being worked on: the sweep records the report.
      outcomes.push(outcome === 'waiting' ? { asset: target.asset, integration: 'dataforseo', report: report.name, reportDate, status: 'error',
        providerRows: 0, providerTruncated: false, objectKey: null, errorCode: QUEUE_UNFINISHED_ERROR, costUsd: 0, retries: 0 }
        : budget.costUnconfirmed ? { ...outcome, unconfirmedCost: true } : outcome);
    }
    if (collection) break;
  }
  options.signal?.throwIfAborted();
  unreached = plan.filter((item) => !finished.has(item));
  if (offline) for (const { target, report } of unreached) egress.gate.recordUnmeasured(target.asset, report.name);
  const lookAgain = collection?.closing ? 0 : unseen, unfinished = unreached.length + lookAgain;
  const parts = collection ? { unfinished,
    ...(unfinished > 0 && (offline || unread || lookAgain > 0 || sent.lost >= PART_LOST_LIMIT) ? { backOff: true as const } : {}),
    ...(unfinished > 0 && lookAgain === 0 && unreached.every((item) => waiting.has(item)) ? { waiting: true as const } : {}),
    ...(open.length > plan.length ? { failedBefore: open.length - plan.length } : {}) } : {};
  const missedRead = unread ? { repairDiscoveryFailed: true as const } : repairDiscovery;
  // A closing part asked the provider nothing, so it has nothing to say about
  // the connection, the login or the credit.
  if (collection?.closing) {
    return { ...finish([...recovered, ...outcomes], scope, skippedFresh, options.configSources, false, undefined, recovery, unreached.length), ...collectionMonitoring(monitoring), ...parts, ...missedRead };
  }
  // One `os-egress-down` fact for the sweep — or the retraction of one an
  // earlier run left open.
  const egressOutcome = await egress.gate.finalize(egressCoverage);
  // One stamp per sweep on the credential. A family the dead uplink swallowed
  // says nothing about the login, so a sweep made only of those stamps nothing.
  const sweepWorked = outcomes.some((outcome) => outcome.status !== 'error');
  const measured = outcomes.filter((outcome) => !outcome.egressDown && ![LOCAL_STORE_FAILED, QUEUE_UNFINISHED_ERROR].includes(outcome.errorCode ?? ''));
  if (credentialSource === 'store' && measured.length > 0) {
    await recordCredentialOutcome(env, 'dataforseo', {
      ok: sweepWorked,
      error: sweepWorked ? null : 'Every DataForSEO report in this sweep failed.',
    });
  }
  // One free read of the account, only on a sweep that worked and only with a
  // stored credential to stamp: the report endpoints never volunteer the credit.
  const creditRefreshed =
    credentialSource === 'store' && sweepWorked
      ? await refreshAccountCredit(env, authorization, fetchImpl, requestedAt, health, new Date(options.nowMs ?? Date.now()).toISOString())
      : { refreshed: false, monitoringAvailable: true };
  return { ...finish([...recovered, ...outcomes], scope, skippedFresh, options.configSources, creditRefreshed.refreshed, egressOutcome, recovery, unreached.length), ...collectionMonitoring(monitoring), ...(!creditRefreshed.monitoringAvailable ? { monitoringAvailable: false } : {}), ...parts, ...missedRead };
}

/** The sweep's one free account read. Free and treated as free: never weighed
 * against the cap, never retried, and never the sweep's failure. Stamped with
 * `requestedAt` so a sweep's evidence is dated one way. */
async function refreshAccountCredit(
  env: IngestEnv, authorization: string, fetchImpl: typeof fetch, requestedAt: string,
  health: HealthConnection | null, observedAt: string,
): Promise<{ refreshed: boolean; monitoringAvailable: boolean }> {
  let read: Awaited<ReturnType<typeof readDataForSeoAccount>>;
  try { read = await readDataForSeoAccount(authorization, fetchImpl, ACCOUNT_TIMEOUT_MS); }
  catch {
    const monitoringAvailable = await observeIntegration(env, health, { capability: 'dataforseo-credit', observedAt, ok: false, code: 'network' });
    return { refreshed: false, monitoringAvailable };
  }
  const usable = read.ok && read.usd !== null;
  const monitoringAvailable = await observeIntegration(env, health, { capability: 'dataforseo-credit', observedAt, ok: usable, code: read.ok ? 'incomplete-report' : 'provider' });
  if (!read.ok || read.usd === null) return { refreshed: false, monitoringAvailable };
  try { await recordDataForSeoBalance(env, read.usd, requestedAt); }
  catch { return { refreshed: false, monitoringAvailable: false }; }
  return { refreshed: true, monitoringAvailable };
}

/** Every report family, in sweep order. The route validates requested
 * `families` against this array rather than a copy. */
export const DATAFORSEO_REPORTS: readonly string[] = REPORTS.map(
  (report) => report.name,
);

/** Public, machine-readable cadence policy for routes, tests and operators. */
export const DATAFORSEO_REPORT_CADENCE_DAYS: Readonly<Record<string, number>> =
  Object.freeze(
    Object.fromEntries(
      REPORTS.map((report) => [report.name, report.cadenceDays]),
    ),
  );

/** The reports that set `competitors`, for callers that hold a report as text. */
export const DATAFORSEO_COMPETITOR_REPORTS: readonly string[] = COMPETITOR_REPORTS;

/** The families applicable to this property: what the weekly lane considers
 * before its freshness check, and what an unfiltered scoped run forces. The
 * route asks this first, so a family the property has no config for is a 422,
 * not a $0.00 success. `today` is the date in the workspace's time zone: a
 * panel whose terms have all ended is no longer one of its families. A family
 * that is collected only when named is one of them when `named` has it. */
export function dataForSeoFamiliesFor(
  asset: string,
  today: string,
  panel: SerpPanelConfig = SERP_PANEL_CONFIG,
  named: readonly string[] = [],
): string[] {
  // From the REPORTS registry, not the contract's `dataForSeoReportsFor`: the
  // contract says what a week owes (excluding the 28-day families); this says
  // what may be requested.
  return REPORTS.filter(
    (report) => (report.onlyWhenNamed !== true || named.includes(report.name))
      && (report.appliesTo?.(asset, panel, today) ?? true),
  ).map((report) => report.name);
}

/** Whether a report can be asked for. `unknown` when this server's storage did
 * not say whether it was paid for already: it is then not bought. */
export type ReportDue = 'due' | 'not-due' | 'unknown';

/** Which reports about competitors these properties can be asked for on
 * `reportDate`. One is not due while a property has no competitor report from an
 * earlier day to take the competitors from, or already paid for the report and
 * its cadence is not over. For {@link STOPPED_REPORT_DAYS} one that was stopped halfway is
 * not due either when a daily recovery follows (`recoveryFollows`): it finishes the report
 * under its own day, and a new day would pay for its first searches again. Without
 * a recovery nothing else would collect it. Every other report counts as due here. */
export async function competitorReportsDue(
  env: IngestEnv,
  targets: readonly DataForSeoTarget[],
  reportDate: string,
  recoveryFollows: boolean,
): Promise<(asset: string, report: string) => ReportDue> {
  const runs = await env.STORE.read((tx) => tx.query<{ asset: string; property: string; report: string; date: string; stored: boolean; codes: string[] | null }>(
    `SELECT asset_id AS asset, property_ref AS property, report, report_date::text AS date, bool_or(status <> 'error') AS stored,
            array_agg(error_code ORDER BY requested_at DESC, run_seq DESC) FILTER (WHERE status = 'error' AND error_code <> $6) AS codes
       FROM noticeos.archive_runs
      WHERE integration = 'dataforseo' AND asset_id = ANY($1::text[])
        AND ((report = ANY($2::text[]) AND report_date > $4::date - $5::int)
          OR (report = $3 AND report_date < $4::date AND status <> 'error'))
      GROUP BY asset_id, property_ref, report, report_date`,
    [targets.map(({ asset }) => asset), DATAFORSEO_COMPETITOR_REPORTS, COMPETITOR_REPORT, reportDate, DATAFORSEO_MONTHLY_CADENCE_DAYS, LOCAL_STORE_FAILED]));
  const states = new Map<string, ReportDue>();
  for (const target of targets) {
    const own = runs.filter(({ asset }) => asset === target.asset);
    const named = own.some((run) => run.report === COMPETITOR_REPORT && run.property === target.propertyRef);
    for (const report of REPORTS) {
      if (report.competitors === undefined) continue;
      const recent = own.filter((run) => run.report === report.name);
      let state: ReportDue = !named || recent.some(({ stored }) => stored) ? 'not-due' : 'due';
      for (const { date, codes } of recent) {
        if (state === 'not-due') break;
        const begun = recoveryFollows && date < reportDate && isStopped(codes?.[0] ?? null) && wholeUtcDaysBetween(date, reportDate) < STOPPED_REPORT_DAYS;
        const answersOnly = report.independentRequests === true && codes?.some(isStopped) === true;
        const paid = await paidWithoutReport(env, { target, report }, date, date === reportDate, begun, answersOnly);
        if (paid === 'unknown') state = 'unknown';
        else if (paid) state = 'not-due';
      }
      states.set(planKey(target.asset, report.name), state);
    }
  }
  return (asset, report) => states.get(planKey(asset, report)) ?? 'due';
}

/** Whether every request of a report that failed on `date` was paid for, or, for
 * one that a daily recovery goes on with (`begun`), any of them. A request that
 * DataForSEO charged for and failed on counts too, unless `answersOnly`: a list of
 * several searches that was stopped can still get an answer for it. While that day
 * lasts, a report whose answers are all saved can still be finished from them
 * without paying, so it does not count. */
async function paidWithoutReport(env: IngestEnv, item: PlannedReport, date: string, today: boolean, begun: boolean, answersOnly: boolean): Promise<boolean | 'unknown'> {
  let requests: PlannedRequest[];
  // Requests that cannot be built were not sent, and are not sent now. A failed
  // read of the competitor report says neither, so the list is not bought now.
  try { requests = await reportRequests(env, item, date, SERP_PANEL_CONFIG, date); }
  catch (error) { return error instanceof SignalError ? false : 'unknown'; }
  if (requests.length === 0) return false;
  const searches = [...(await reportState(env, item, date, requests, 'purchases')).searches.values()];
  const wasPaid = answersOnly ? wasPaidFor : wasCharged;
  if (!(begun ? searches.some(wasPaid) : searches.every(wasPaid))) return false;
  if (!today) return true;
  try { return ![...(await reportState(env, item, date, requests, 'asked')).searches.values()].every(isAnswered); }
  catch { return 'unknown'; }
}

/** The searches that the settings ask for, with their purchases on `date`. None when the settings cannot
 * plan the report and nothing was saved for it. Throws when that can't be told now. Terms that ended
 * before `today` don't count towards the panel's limit. */
async function sentSearches(env: IngestEnv, item: PlannedReport, panel: SerpPanelConfig, date: string, today: string, signal: AbortSignal | undefined): Promise<SearchState[]> {
  let requests: PlannedRequest[];
  try { requests = await requestsFiledUnder(env, item, date, panel, today); }
  catch (error) {
    // With settings that can't plan the report, such as too many terms, only a saved answer shows a purchase.
    if (error instanceof SignalError && !(await savedReports(env, await signalObjectScope(env), item.target.asset, date, signal)).has(item.report.name)) return [];
    throw error;
  }
  return [...(await reportState(env, item, date, requests, 'purchases')).searches.values()];
}

/** The report that names a property's competitors. */
const COMPETITOR_REPORT: DataForSeoReport = 'serp-competitors';

/** The saved competitor report that a request is built from is gone or broken. */
class CompetitorReportLost extends SignalError {
  constructor() { super(LOCAL_STORE_FAILED, 'The saved competitor report is missing or cannot be read.'); }
}

/** What a report would ask the provider. The competitors are read from the
 * newest report of a day before `reportDate`: every part, repair and retry of
 * one collection then builds the same requests, so none of them buys a paid
 * answer a second time. Terms that ended before `current` are planned and do
 * not count towards the panel's limit: none of them is bought, and a term added
 * in the place of an ended one can put both on its list. */
async function reportRequests(
  env: IngestEnv,
  { target, report }: PlannedReport,
  reportDate: string,
  panel: SerpPanelConfig,
  today: string,
  current = BEFORE_ANY_END,
): Promise<PlannedRequest[]> {
  if (report.competitors === undefined) {
    const requests = report.requests(target, reportDate, panel, today, []);
    if (report.longRunning) panelWithinCostCeiling(requests.filter(({ until }) => until === undefined || until >= current), target.asset);
    return requests;
  }
  const [newest] = await env.STORE.read((tx) => tx.query<{ key: string }>(
    `SELECT o.object_key AS key
       FROM noticeos.archive_runs r JOIN noticeos.archive_objects o USING (workspace_id, object_seq)
      WHERE r.integration = 'dataforseo' AND r.asset_id = $1 AND r.property_ref = $2 AND r.report = $3
        AND r.report_date < $4::date AND r.status IN ('success','unchanged')
      ORDER BY r.report_date DESC, r.finished_at DESC, r.run_seq DESC LIMIT 1`,
    [target.asset, target.propertyRef, COMPETITOR_REPORT, reportDate]));
  if (!newest) return [];
  const saved = await readPanelObject(env, newest.key);
  if (saved === null) throw new CompetitorReportLost();
  let footprints: ReturnType<typeof competitorFootprints>;
  try { footprints = competitorFootprints(JSON.parse(saved)); }
  catch { throw new CompetitorReportLost(); }
  const competitors = closestCompetitors(footprints, target.propertyRef, report.competitors);
  return report.requests(target, reportDate, panel, today, competitors);
}

/** Every request that can have been sent for a report filed under `date`. The
 * workspace's own day can be the one before that UTC day. */
const requestsFiledUnder = (env: IngestEnv, item: PlannedReport, date: string, panel: SerpPanelConfig, current: string) =>
  reportRequests(env, item, date, panel, item.report.longRunning ? reportDateOffset(date, -1) : date, current);

/** Sorts before every end date, so a plan made for it owns every panel. */
const BEFORE_ANY_END = '0000-01-01';

interface PlannedReport {
  target: DataForSeoTarget;
  report: ReportSpec;
}

interface SkippedFreshReport {
  asset: string;
  report: string;
  latestReportDate: string;
  nextDueDate: string;
}

interface DueDataForSeoPlan {
  due: PlannedReport[];
  skippedFresh: SkippedFreshReport[];
}

/** Every (property, family) this run owes, breadth first: all single-call
 * families for every property, then the long ones, so cheap evidence never
 * queues behind expensive evidence. The ones collected only by name come after
 * every property's rankings. The one list both the credential-missing
 * and collecting paths use; `families` only narrows it. */
function sweepPlan(
  targets: DataForSeoTarget[],
  panel: SerpPanelConfig,
  today: string,
  familiesFor: (asset: string) => readonly string[] | undefined,
): PlannedReport[] {
  const plan: PlannedReport[] = [];
  const round = (report: ReportSpec) => report.onlyWhenNamed ? 2 : report.longRunning ? 1 : 0;
  for (const current of [0, 1, 2]) {
    for (const target of targets) {
      for (const report of reportsFor(target.asset, panel, today, familiesFor(target.asset))) {
        if (round(report) === current) plan.push({ target, report });
      }
    }
  }
  return plan;
}

/** Filter an automated plan against the manifests themselves. Only `success`
 * and `unchanged` count; errors stay due, never-archived families are due
 * immediately, and a skip writes no attempt row. A half-bought report was begun
 * for its own day, so one that is stored for an earlier day does not end it. */
async function dueDataForSeoPlan(
  store: WorkspaceStore,
  fullPlan: PlannedReport[],
  reportDate: string,
  halfBought: (item: PlannedReport) => boolean,
): Promise<DueDataForSeoPlan> {
  if (fullPlan.length === 0) return { due: [], skippedFresh: [] };

  const rows = await store.read((tx) =>
    tx.query<{ asset: string; report: string; latestReportDate: string | null }>(
      `SELECT asset_id AS asset, report, max(report_date) AS "latestReportDate"
         FROM noticeos.archive_runs
        WHERE integration = 'dataforseo'
          AND status IN ('success','unchanged')
        GROUP BY asset_id, report`,
    ),
  );
  const latestByFamily = new Map(
    rows
      .filter(
        (row): row is typeof row & { latestReportDate: string } =>
          row.latestReportDate !== null,
      )
      .map((row) => [planKey(row.asset, row.report), row.latestReportDate]),
  );
  const due: PlannedReport[] = [];
  const skippedFresh: SkippedFreshReport[] = [];

  for (const item of fullPlan) {
    const latest = latestByFamily.get(
      planKey(item.target.asset, item.report.name),
    );
    if (
      latest === undefined ||
      wholeUtcDaysBetween(latest, reportDate) >= (halfBought(item) ? 1 : item.report.cadenceDays)
    ) {
      due.push(item);
      continue;
    }
    skippedFresh.push({
      asset: item.target.asset,
      report: item.report.name,
      latestReportDate: latest,
      nextDueDate: reportDateOffset(latest, item.report.cadenceDays),
    });
  }
  return { due, skippedFresh };
}

/** Did the last check of this server's own connection, by any collector, find it down? */
async function lastSeenOffline(store: WorkspaceStore): Promise<boolean> {
  const [last] = await store.read((tx) => tx.query<{ up: boolean }>(
    'SELECT up FROM noticeos.egress_checks ORDER BY observed_at DESC, egress_check_id DESC LIMIT 1'));
  return last?.up === false;
}

/** The failure is not about the report: an outage, the end of a collection's time, the
 * cap, the login, the account's credit or rate limit, no answer from DataForSEO, or an
 * error of its own, on the whole answer or on the task in it, stopped the report. */
function isStopped(code: string | null): boolean {
  return code !== null && (refusesAccount(code) || [EGRESS_DOWN_CODE, COLLECTION_INTERRUPTED].includes(code) || ['configuration', 'network'].includes(healthFailure(code).failure)
    || /^dataforseo_(?:http_5\d\d|(?:task_)?(?:5\d{4}|4010[13]))$/u.test(code));
}

/** A list about competitors that asks once for each of them. */
const isCompetitorList = (spec: ReportSpec) => spec.competitors !== undefined && spec.independentRequests === true;

/** Whether a report waits for a search that failed this way, and is not stored without it. */
const waitsFor = (spec: ReportSpec, code: string) => isCompetitorList(spec) ? isStopped(code) : refusesAccount(code);

/** The login, the approval for it, the credit or the rate limit: no other search is
 * likely to be answered now. */
function refusesAccount(code: string): boolean {
  return ['dataforseo_http_402', APPROVAL_CHANGED].includes(code) || ['access', 'budget', 'rate-limit'].includes(healthFailure(code).failure);
}

/** The stored login was replaced after its approval. */
const APPROVAL_CHANGED = 'dataforseo_approval_changed';

/** Leaves out the reports an earlier part of this collection recorded as failed.
 * `stopped` has those of them whose failure is not about the report. */
async function withoutRecordedFailures(
  store: WorkspaceStore,
  due: PlannedReport[],
  reportDate: string,
  dueAt: string,
): Promise<{ left: PlannedReport[]; stopped: PlannedReport[] }> {
  if (due.length === 0) return { left: due, stopped: [] };
  const rows = await store.read((tx) =>
    tx.query<{ asset: string; report: string; code: string }>(
      `SELECT DISTINCT asset_id AS asset, report, error_code AS code
         FROM noticeos.archive_runs
        WHERE integration = 'dataforseo' AND report_date = $1::date
          AND requested_at >= $2::timestamptz AND status = 'error'`,
      [reportDate, dueAt],
    ),
  );
  const among = (failed: typeof rows) => {
    const keys = new Set(failed.map((row) => planKey(row.asset, row.report)));
    return ({ target, report }: PlannedReport) => keys.has(planKey(target.asset, report.name));
  };
  const recorded = among(rows);
  return { left: due.filter((item) => !recorded(item)), stopped: due.filter(among(rows.filter((row) => isStopped(row.code)))) };
}

/** Whether every request of the report was bought live on `reportDate`, as planned
 * from the terms of one of `termDays`. */
async function fullyPaid(env: IngestEnv, item: PlannedReport, panel: SerpPanelConfig, reportDate: string,
  termDays: readonly string[]): Promise<boolean> {
  const plans: PlannedRequest[][] = [];
  // Settings that cannot plan a request buy nothing: the collection records the refusal.
  try { for (const day of termDays) plans.push(await reportRequests(env, item, reportDate, panel, day)); }
  catch { return false; }
  for (const requests of plans) {
    const { searches } = await reportState(env, item, reportDate, requests, 'purchases');
    if (searches.size > 0 && [...searches.values()].every(wasBoughtLive)) return true;
  }
  return false;
}

/** The reports among these that a repair can store at no cost under another date within the
 * report's cadence that `repairCandidates` can offer: one with a failure on record that a
 * repair can clear, or one the site bought something for in the last days.
 * Repairing such a date makes the report fresh, so no run may buy it again before that:
 * the new report date gives the request a new key, and the purchase fence misses it. Any
 * other date is never repaired, so holding the report back for it would leave it owed with
 * nothing to end that. `today` is the day of the run, which `repairCandidates` counts back
 * from: a late report is filed under an earlier `reportDate`.
 *
 * When the saved answers cannot be read, only a payment on record for such a date holds the
 * report back. `unseen` counts those reports: a later look can find that nothing waits. */
async function paidPastReports(
  env: IngestEnv,
  plan: PlannedReport[],
  panel: SerpPanelConfig,
  reportDate: string,
  today: string,
  signal: AbortSignal | undefined,
): Promise<{ paid: PlannedReport[]; unseen: number }> {
  const paid: PlannedReport[] = [];
  let unseen = 0;
  const objects = await signalObjectScope(env);
  const listed = new Map<string, Promise<Set<string>>>();
  const saved = (asset: string, date: string) => {
    const day = JSON.stringify([asset, date]);
    if (!listed.has(day)) listed.set(day, savedReports(env, objects, asset, date, signal));
    return listed.get(day)!;
  };
  for (const item of plan) {
    const { target, report } = item;
    const runs = new Map((await env.STORE.read((tx) => tx.query<{ date: string; failed: boolean; final: boolean; paid: boolean }>(
      `SELECT report_date::text AS date, bool_or(error_code IN ($4, $5)) AS failed,
              bool_or(error_code = $5 AND error_message IS DISTINCT FROM $6) AS final, bool_or(coalesce(cost_usd, 0) > 0) AS paid
         FROM noticeos.archive_runs
        WHERE integration = 'dataforseo' AND asset_id = $1 AND property_ref = $2 AND report = $3 AND status = 'error'
        GROUP BY report_date`,
      [target.asset, target.propertyRef, report.name, LOCAL_STORE_FAILED, DATAFORSEO_UNRECOVERABLE_ERROR, DATAFORSEO_CHECKPOINT_UNREADABLE],
    ))).map((row) => [row.date, row]));
    const bought = new Set((await purchaseDays(env.STORE, [target.asset], reportDateOffset(today, -CHECKPOINT_ORPHAN_LOOKBACK_DAYS))).map((row) => row.date));
    const offered = (date: string) => runs.get(date)?.failed ? !runs.get(date)!.final
      : Array.from({ length: LATEST_PURCHASE_DAYS + 1 }, (_, days) => reportDateOffset(date, days)).some((day) => bought.has(day));
    const paidOn = async (date: string) => runs.get(date)?.paid === true || (await sentSearches(env, item, panel, date, today, signal)).some(mayBePaid);
    // A late collection is filed under the day it was due, and a person can have
    // paid for the report on a day since.
    const since = wholeUtcDaysBetween(reportDate, today);
    const dates = Array.from({ length: since + report.cadenceDays }, (_, index) => reportDateOffset(today, -index))
      .filter((date) => date !== reportDate && offered(date));
    let held: 'repair' | 'unseen' | null = null;
    for (const date of dates) {
      // Settings that cannot plan a request buy nothing: the collection records the refusal.
      signal?.throwIfAborted();
      // A date with a failure on record is repaired also when nothing was saved: its answers can wait in DataForSEO's queue.
      const found = await saved(target.asset, date)
        .then(async (reports) => (runs.get(date)?.failed === true || reports.has(report.name) || await wasHandedIn(env, item, panel, date, today, signal))
          && savedReport(await repairState(env, item, panel, date, today, signal), report, today) !== null)
        .catch((error: unknown) => error instanceof SignalError && error.code !== LOCAL_STORE_FAILED ? false : null);
      if (found) {
        held = 'repair';
        break;
      }
      if (found === null && held === null && await paidOn(date).catch(() => true)) held = 'unseen';
    }
    // A report that something was paid for under its own day goes on from there.
    if (held === 'unseen' && await paidOn(reportDate).catch(() => false)) held = null;
    if (held !== null) paid.push(item);
    if (held === 'unseen') unseen += 1;
  }
  return { paid, unseen };
}

/** Every object and folder under a prefix. One page of a longer list would make the answers
 * on the others look lost, so a list that does not go on from its last page is not read. */
async function listAll(env: IngestEnv, options: R2ListOptions, signal: AbortSignal | undefined): Promise<{ keys: string[]; folders: string[] }> {
  const keys: string[] = [], folders: string[] = [], positions = new Set<string>();
  let cursor: string | undefined;
  do {
    signal?.throwIfAborted();
    const page: R2Objects = await env.RAW_SIGNALS.list({ ...options, ...(cursor === undefined ? {} : { cursor }) });
    keys.push(...page.objects.map(({ key }) => key));
    folders.push(...page.delimitedPrefixes);
    cursor = page.truncated ? page.cursor : undefined;
    if (page.truncated && (!cursor || positions.has(cursor))) throw new Error('The storage did not go on with its list.');
    if (cursor !== undefined) positions.add(cursor);
  } while (cursor !== undefined);
  return { keys, folders };
}

/** The reports with something saved under this date: an answer, or the place of a search in
 * DataForSEO's queue. */
async function savedReports(env: IngestEnv, objects: SignalObjectScope, asset: string, date: string, signal: AbortSignal | undefined): Promise<Set<string>> {
  const prefix = objects.key(checkpointPrefix(asset, date)) + '/';
  const reports = new Set((await listAll(env, { prefix, delimiter: '/' }, signal)).folders.map((folder) => folder.slice(prefix.length, -1)));
  if (!reports.has('serp-panel') && (await listAll(env, { prefix: queueTicketFolder(objects, asset, date) }, signal)).keys.length > 0) reports.add('serp-panel');
  return reports;
}

/** Whether a search of this report is in DataForSEO's queue, or may be, by its spend records alone: a
 * server that stopped before it got the answer to a hand-in left nothing else behind. */
async function wasHandedIn(env: IngestEnv, item: PlannedReport, panel: SerpPanelConfig, date: string, today: string, signal: AbortSignal | undefined): Promise<boolean> {
  return item.report.name === 'serp-panel' && (await sentSearches(env, item, panel, date, today, signal)).some(isInQueue);
}

/** Leaves out the reports DataForSEO already sold today and this collector could
 * not use. Asking again the same day costs the same again.
 *
 * What was sold is planned from the terms of the day it was bought, not of now:
 * the workspace's day can end within one UTC report date, and a term that ended
 * with it would make the paid request look like another one. `panelTermsDay` is
 * the day a collection reads its tracked panel for, in every one of its parts. */
async function withoutRefusedToday(env: IngestEnv, due: PlannedReport[], panel: SerpPanelConfig, reportDate: string,
  osTimeZone: string, panelTermsDay: string | null): Promise<PlannedReport[]> {
  if (due.length === 0) return due;
  const failed = new Map<string, string[]>();
  for (const row of await env.STORE.read((tx) => tx.query<{ asset: string; report: string; day: string }>(
    `SELECT DISTINCT asset_id AS asset, report, (clock.at AT TIME ZONE $3)::date::text AS day
       FROM noticeos.archive_runs CROSS JOIN LATERAL (VALUES (requested_at), (finished_at)) AS clock(at)
      WHERE integration = 'dataforseo' AND report_date = $1::date AND status = 'error' AND error_code <> $2`,
    [reportDate, LOCAL_STORE_FAILED, osTimeZone],
  ))) {
    const key = planKey(row.asset, row.report);
    failed.set(key, [...(failed.get(key) ?? []), row.day]);
  }
  const open: PlannedReport[] = [];
  for (const item of due) {
    const attempted = failed.get(planKey(item.target.asset, item.report.name));
    const termDays = attempted && panelTermsDay !== null && item.report.independentRequests === true ? [panelTermsDay] : attempted;
    if (termDays && await fullyPaid(env, item, panel, reportDate, termDays)) continue;
    open.push(item);
  }
  return open;
}

function planKey(asset: string, report: string): string {
  return `${asset}\u0000${report}`;
}

/** The families this property owns, in declaration order. A family whose config
 * does not cover the property is not one of its reports at all, so it never
 * reaches the budget gate and writes no attempt row. `families` can only remove
 * from this set, so no request can bill a family the property does not own.
 * Without it, a family that is collected only when named is left out. */
function reportsFor(
  asset: string,
  panel: SerpPanelConfig,
  today: string,
  families?: readonly string[],
): ReportSpec[] {
  return REPORTS.filter(
    (report) =>
      (families === undefined ? report.onlyWhenNamed !== true : families.includes(report.name)) &&
      (report.appliesTo?.(asset, panel, today) ?? true),
  );
}

/** The collector's membership rule, asked two ways: no roster, a launched
 * non-OS property with a domain is collected. A scoped run binds the id, so it
 * can only reach a property the weekly lane would collect. */
const CANDIDATE_WHERE = `SELECT asset_id AS asset, domain
     FROM noticeos.assets
    WHERE NOT is_os
      AND status NOT IN ('pre-launch','retired')
      AND domain IS NOT NULL`;
const CANDIDATES_ALL = `${CANDIDATE_WHERE} ORDER BY ${SITE_ORDER}`;
const CANDIDATE_ONE = `${CANDIDATE_WHERE} AND asset_id = $1`;

export async function dataForSeoCandidates(
  store: WorkspaceStore,
  asset: string | null = null,
): Promise<PortfolioCandidate[]> {
  return store.read((tx) =>
    asset === null ? tx.query<{ asset: string; domain: string }>(CANDIDATES_ALL) : tx.query<{ asset: string; domain: string }>(CANDIDATE_ONE, [asset]),
  );
}

export function dataForSeoTarget(
  candidate: PortfolioCandidate,
  credentialRef: string = CREDENTIAL_REF,
  laneRegister?: LaneRegister,
): DataForSeoTarget {
  const scope = resolveDataForSeoScope(candidate.asset, laneRegister);
  return {
    asset: candidate.asset,
    integration: 'dataforseo',
    credentialRef,
    propertyRef: siteHost(candidate.domain) ?? candidate.domain,
    locationCode: scope.locationCode,
    languageCode: scope.languageCode,
    mappingSource: scope.source,
  };
}

/** One family for one property. Null when the collection's part had to end
 * first: what was paid for is saved, and nothing is recorded until a later part
 * finishes the report. `unread` when what earlier runs saved could not be read
 * and a later one comes back to the report: nothing was asked for, and a record
 * would end its turn. `waiting` when DataForSEO still works on its searches:
 * later passes collect them. `ended` when every tracked term it would ask for
 * ended before anything was collected: there is then nothing to record. */
async function collectReport(
  env: IngestEnv,
  target: DataForSeoTarget,
  spec: ReportSpec,
  reportDate: string,
  requestedAt: string,
  authorization: string,
  egress: EgressLane,
  panel: SerpPanelConfig,
  budget: RetryBudget,
  monitoring?: CollectionMonitoring,
): Promise<DataForSeoDumpOutcome | 'ended' | 'waiting' | 'unread' | null> {
  const { collection } = budget;
  const queued = budget.queue !== undefined && spec.name === 'serp-panel';
  // A report of several searches that is stopped halfway has one week. While a daily
  // recovery still follows, it is recorded as failed. On the last day it is stored with
  // what there is, or its paid answers would be lost. The day after is the last chance when
  // no recovery ran on that day.
  // A list about competitors that is stored short stays so for 28 days, so it waits for
  // each search it misses, which is asked for once a day. Without a recovery, it is stored
  // at once. A panel is due again after that week, so it goes on without a search that
  // failed, and waits only when DataForSEO refuses the account: then no other would be
  // answered either.
  const isList = isCompetitorList(spec);
  const lastDay = lateReportDate(reportDate, reportDateOffset(requestedAt.slice(0, 10), 1)) !== reportDate;
  const waits = budget.finishedLater && !lastDay;
  // The new week's collection buys the whole panel, so after its week the old one is stored
  // with what it has. A run that was due in that week still finishes it after midnight.
  const closes = collection?.closing === true
    || (spec.longRunning === true && lateReportDate(reportDate, (collection?.dueAt ?? requestedAt).slice(0, 10)) !== reportDate);
  const leavesOwed = (code: string) => waits && waitsFor(spec, code);
  // Why the report misses a search that a later run can still get an answer for.
  let missed: SignalError | null = null;
  let refused = false;
  const pages: DumpPage[] = [];
  let providerRows = 0;
  let rankedKeywordsTruncated = false;
  let carriedCostUsd = 0;
  let carriedAccountedUsd = 0;
  let failedRequests = 0;
  // Whether something was saved before this run, or answered in it. The daily recovery goes
  // on only with such a report, so before that no refusal ends it: a rate limit can be over
  // by the next search.
  let goesOn = false;
  const begun = () => goesOn || pages.length > failedRequests;
  const endsRun = (code: string) => refusesAccount(code) && begun();
  // Searches that are lost for free are asked for again by each part of a collection, and
  // would end each one before the report is stored. After the last day no run stores it.
  const lostAtStart = budget.sent.lost;
  const lostTheRest = () => lastDay && begun() && budget.sent.lost - lostAtStart >= PART_LOST_LIMIT;
  const misses = (failure: SignalError) => {
    if (isList ? isStopped(failure.code) : leavesOwed(failure.code)) missed = failure;
    refused ||= (isList || lastDay || waits) && endsRun(failure.code);
  };
  let failedAttempts = 0;
  let resumedRequests = 0;
  // Requests with no answer to archive: bought but never confirmed, or not sent.
  let unanswered = 0;
  const emptyPages: DumpPage[] = [];
  const hasNoAnswer = (request: PlannedRequest) => {
    unanswered += 1;
    if (spec.keepsUnanswered) emptyPages.push(emptyPage(spec, request));
  };
  // Those of them that were paid for and lost. No later run gets an answer for one.
  let lostForGood = 0;
  let lastTaskError: SignalError | null = null;
  let priceConfirmed = budget.fenceUnsettled || queued;
  // A report about competitors is never bought again before its cadence is over,
  // so its answers are saved on every server.
  const temporaryCheckpoints = (budget.fenceUnsettled || spec.competitors !== undefined) && spec.independentRequests !== true;
  const resumeCheckpoints = temporaryCheckpoints || spec.independentRequests === true;
  const temporaryKeys: string[] = [];
  // Paid answers that only this run holds.
  const unsaved: { save: (onlyIf: R2Conditional) => Promise<void>; found: string | null; error: unknown }[] = [];
  // Another run can have taken over and saved its own answer, which stays. The
  // failure that this run found and asked about again does not.
  const saveAgain = async () => {
    for (const answer of unsaved.splice(0)) {
      await answer.save(answer.found === null ? { etagDoesNotMatch: '*' } : { etagMatches: answer.found }).catch(() => unsaved.push(answer));
    }
  };
  let needsAllowance = spec.callUsd !== undefined;
  let waiting = 0;
  // Until every saved answer is read, nothing was asked for.
  let reading = true;
  try {
    if (budget.maybePaid) throw new Error('The storage did not say whether this report was paid for already.');
    const objects = await signalObjectScope(env);
    // Built inside the boundary so a malformed panel is archived as this
    // property's `config_invalid` attempt rather than aborting the sweep.
    // A sweep can run past midnight, so the terms are read for the day it is now.
    // One that waits for the queue has paid for the terms it began with.
    // A collection's panel is read for the day it was due: an earlier part may
    // have paid for a term that ended since, and its pages belong to the report.
    // A late one is read for the day it is filed under, for the same reason, and
    // only the terms that it can still buy count towards the limit. No term that
    // has ended is bought.
    const isPanel = spec.independentRequests === true;
    const termsDay = dateInTimeZone(collection && isPanel ? Date.parse(collection.dueAt) : budget.queueStartedAtMs ?? budget.requestClock(), budget.osTimeZone);
    const late = isPanel && reportDate < requestedAt.slice(0, 10);
    const requests = late || (isPanel && reportDate < termsDay)
      ? await requestsFiledUnder(env, { target, report: spec }, reportDate, panel, termsDay)
      : await reportRequests(env, { target, report: spec }, reportDate, panel, termsDay);
    const priorAttempt = resumeCheckpoints
      ? await latestDataForSeoAttempt(env.STORE, target.asset, spec.name, reportDate)
      : null;
    // One report date has one coherent panel. Re-firing it is always a repair,
    // never permission to rebuy its successful query/device pages. A new report
    // date naturally has different keys and starts fresh.
    // With no manifest, a killed request's spend has nowhere else to be counted;
    // a prior error manifest already recorded what that attempt paid.
    const checkpointCostsUnaccounted = priorAttempt === null;
    const planned: (PlannedRequest & { identity: string; checkpointKey: string | null; checkpoint: DataForSeoRequestCheckpoint | null; found: string | null; sent: SearchState; needs: SearchNeed })[] = [];
    const state = await reportState(env, { target, report: spec }, reportDate, requests,
      !resumeCheckpoints ? 'purchases' : budget.unstored ? 'all' : 'asked', budget.signal);
    // Nothing names these searches when nothing of the report was saved, or by an earlier version.
    const begunWith = budget.unstored
      ? new Set([...state.searches.values()].flatMap(({ saved, ticket }) => [...saved?.plan?.searches ?? [], ...ticket?.plan?.searches ?? []])) : null;
    for (const { body, label, until, search: identity, key, found } of state.current) {
      const sent = state.searches.get(identity)!, { saved, ticket } = sent;
      // A later part keeps a refusal an earlier one was given: asking again could bill again. So
      // does every later run of a list, and of a panel from the next day on, unless DataForSEO
      // can still answer that search. A person can ask for a panel again on its own day.
      const kept = saved !== null && (saved.failure === null || (queued && !leavesOwed(saved.failure.code))
        || ((isList || late) && !isStopped(saved.failure.code))
        || (collection !== undefined && collection.part > 1 && !leavesOwed(saved.failure.code)));
      // What an earlier pass paid for this search belongs to the report, answered or not.
      if (!kept && ticket && (!priorAttempt || Date.parse(ticket.postedAt) > priorAttempt.finishedAtMs)) {
        carriedCostUsd += ticket.costUsd;
        carriedAccountedUsd += ticket.costUsd;
      }
      // An earlier run can have paid for a search whose answer was then lost. No later day buys it
      // again, nor does the daily recovery on the same day. A person still can on that day. Neither
      // is a term bought that ended since, whose day can end earlier than the report's.
      const lost = budget.unstored ? wasCharged(sent)
        : (late || (isPanel && !collection && budget.comesBack /* the daily recovery */) || (!queued && termEnded(budget, until))) && wasBoughtLive(sent);
      // A report that could not be stored was done with a search that DataForSEO had failed.
      const failed = budget.unstored && failedForGood(spec, sent);
      const needs = kept ? 'nothing' : isInQueue(sent) && !failed ? 'collecting' : lost || failed ? 'lost'
        : begunWith && !begunWith.has(identity) ? 'unlisted' : 'buying';
      // One that was added since waits for the next collection.
      if (needs === 'unlisted' && begunWith!.size > 0) continue;
      planned.push({ body, label, until, identity, checkpointKey: resumeCheckpoints ? key : null, checkpoint: kept ? saved.checkpoint : null, found, sent, needs });
    }
    reading = false;
    // Read by a repair, which can't build the searches again: the tracked terms and the
    // competitors can have changed by then.
    const searches = planned.filter(({ needs, until }) => needs !== 'buying' || !termEnded(budget, until));
    const plan: ReportPlan | undefined = planned.some(({ needs }) => needs === 'unlisted') ? undefined
      : { madeAt: new Date(budget.requestClock()).toISOString(), searches: searches.map(({ identity }) => identity),
        ...(spec.keepsUnanswered || queued ? { requests: searches.map(({ body, label }) => ({ body, label })) } : {}) };
    // A live run buys a search that the queue could not do.
    const missing = planned.filter(({ needs, until }) => (needs === 'buying' && !termEnded(budget, until)) || (needs === 'collecting' && !queued)).length;
    let handedIn = planned.filter(({ needs }) => needs === 'nothing' || needs === 'collecting').length;
    const queuePass = budget.queue ?? { ending: true };
    let refusal: SignalError | null = null;
    const lastMissing = planned.findLast(({ needs }) => needs !== 'nothing');
    goesOn = planned.some(({ checkpoint }) => checkpoint !== null);
    for (const search of planned) {
      const { body, label, until, identity, checkpointKey, checkpoint, found, sent: { ticket }, needs } = search;
      if (checkpoint) {
        pages.push(checkpoint.page);
        providerRows += checkpoint.providerRows;
        rankedKeywordsTruncated ||= checkpoint.rankedKeywordsTruncated === true;
        priceConfirmed &&= checkpoint.priceConfirmed === true;
        if (temporaryCheckpoints && checkpointKey) temporaryKeys.push(checkpointKey);
        if (checkpointCostsUnaccounted) {
          carriedCostUsd += checkpoint.costUsd;
          if (checkpoint.costAccounted) carriedAccountedUsd += checkpoint.costUsd;
        }
        resumedRequests += 1;
        if (checkpoint.taskError) {
          failedRequests += 1;
          failedAttempts += (checkpoint.page.request as { attempts?: number }).attempts ?? 1;
          lastTaskError = new SignalError(checkpoint.taskError.code, checkpoint.taskError.message);
        }
        continue;
      }
      // No part buys a term that has ended, so its page is not a missing answer.
      // One handed in before its end is paid for, and its result is collected. A lost
      // answer was paid for too, so the report is incomplete without it.
      if ((needs === 'buying' || needs === 'unlisted') && termEnded(budget, until)) continue;
      // It was added since, or the report never came to it. As incomplete, the report is right either way.
      if (needs === 'unlisted') {
        hasNoAnswer(search);
        lastTaskError ??= collectionInterrupted();
        continue;
      }
      if (needs === 'lost') {
        hasNoAnswer(search);
        lostForGood += 1;
        // A failure that a later run can go on from says more than this.
        lastTaskError ??= new SignalError('dataforseo_already_purchased', 'No answer was saved for a search that was sent.');
        continue;
      }
      if (needs === 'buying' && (refused || closes)) {
        hasNoAnswer(search);
        continue;
      }

      if (unsaved.length >= UNSAVED_ANSWER_LIMIT) throw unsaved.at(-1)!.error;

      // The cap must have room for every request still missing. Saved answers need none.
      const allowRest = async () => {
        if (!needsAllowance) return;
        if (!await canReserveDataForSeo(budget.store, budget.requestClock(), Number((missing * spec.callUsd!(queued) + budget.keepUsd).toFixed(6)),
          budget.monthlyCapUsd, budget.fenceUnsettled)) {
          throw dataForSeoBudgetExhausted(budget.monthlyCapUsd, budget.keepUsd);
        }
        needsAllowance = false;
      };
      let call: { body: unknown; parsed: ParsedProviderResponse; attempts: number; costUsd: number } | null;
      let queueStep: QueueStep | null = null;
      if (queued || needs === 'collecting') {
        const lostBefore = budget.sent.lost, confirmedBefore = budget.confirmedUsd;
        const asker = queueAsker({ authorization, egress, budget });
        budget.requestLost = false;
        try {
          queueStep = await advanceQueuedSearch({
            // A live run only looks whether a search handed in earlier has its result by now.
            pass: queuePass, store: env.STORE, bucket: env.RAW_SIGNALS, objects, clock: budget.requestClock, plan,
            ask: asker.ask,
            handIn: async (requestKey) => {
              if (refusal) throw refusal;
              // Handed in before, it was in that allowance already.
              if (needs === 'buying') await allowRest();
              const answer = await callProvider(spec, body, target.asset, requestKey, authorization, egress, budget, until, { identity, queue: true });
              if (answer === null) return 'ended';
              const id = createdTaskId(answer.body);
              if (id === null) return isTransientResponse(200, answer.body) ? 'lost' : { refused: answer.body };
              handedIn += 1;
              return { taskId: id, costUsd: answer.costUsd };
            },
          }, { asset: target.asset, reportDate, requestHash: requestHashOf(checkpointKey!), identity, ticket, ended: termEnded(budget, until) }, serpPanelCallUsd('queue'));
        } catch (error) {
          if (budget.signal?.aborted || error instanceof PartOver || await egressExplains(egress.gate, egress.transport, error)) throw error;
          if (budget.sent.lost > lostBefore) queueStep = { kind: 'waiting' };
          // The searches already paid for are worth more than the rest, which is not asked for again in this pass.
          else if (error instanceof SignalError && (budget.requestLost || handedIn > 0)) {
            if (!budget.requestLost) refusal = error;
            misses(error);
            queueStep = { kind: 'unanswered', error, costUsd: ticket?.costUsd ?? 0 };
          } else throw error;
        }
        if (!queued && !(queueStep.kind === 'answered' && !taskMayBeResubmitted(queueStep.body))) {
          const over = queueTimeIsOver(search.sent, budget.requestClock(), QUEUE_ANSWER_LIMIT_MS);
          const neverAccepted = queueStep.kind === 'unanswered' && queueStep.neverAccepted === true && !closes;
          // Only a person buys a search again that DataForSEO took and did not finish.
          if (queueStep.kind === 'answered' || neverAccepted || (over && budget.byPerson)) queueStep = null;
          else if (!over) queueStep = { kind: 'waiting' };
        }
        if (queueStep?.kind === 'waiting') {
          waiting += 1;
          continue;
        }
        if (queueStep) {
          // A hand-in whose answer was lost and that DataForSEO's list named: neither this run, a ticket nor an earlier run's record counted it.
          const counted = ticket?.costUsd ?? search.sent.purchases.reduce((sum, { queue, costUsd, sentAtMs }) =>
            sum + (queue && priorAttempt && sentAtMs <= priorAttempt.finishedAtMs ? costUsd ?? 0 : 0), 0);
          const uncounted = Math.max(0, Number((queueStep.costUsd - counted - (budget.confirmedUsd - confirmedBefore)).toFixed(6)));
          carriedCostUsd += uncounted;
          carriedAccountedUsd += uncounted;
        }
        if (queueStep?.kind === 'ended') continue;
        if (queueStep?.kind === 'unanswered') {
          hasNoAnswer(search);
          budget.costUnconfirmed ||= queueStep.costUnconfirmed === true;
          lastTaskError = queueStep.error;
          // DataForSEO keeps the answer for 30 days, so the daily recovery asks for it again.
          if (waits && !closes && !asker.reached) {
            missed = new SignalError(QUEUE_UNFINISHED_ERROR, 'DataForSEO could not be asked for the answer to a search that it was paid for.');
          }
          continue;
        }
      }
      if (queueStep) {
        call = { ...queueStep, parsed: parseProviderResponse(queueStep.status, queueStep.body, spec.name, true) };
      } else {
        budget.requestLost = false;
        // When a new list got no answer before its last search, that one is tried again in this run.
        budget.oneTry = isList && budget.finishedLater && (begun() || search !== lastMissing);
        try {
          await allowRest();
          call = await callProvider(spec, body, target.asset, identity, authorization, egress, budget, until,
            // A search the queue could not answer may be bought again on a person's own press.
            spec.name === 'serp-panel' && !ticket ? { identity, queue: false } : undefined);
        } catch (error) {
          const failure = normalizeSignalError(error, `DataForSEO ${spec.name} request failed.`);
          // One lost search says nothing about the next, so a panel in parts asks for the rest. So
          // does a list after any failure: the same search could else end it first every week.
          const asksOn = isList || (spec.independentRequests === true && collection !== undefined && budget.requestLost);
          // An answer that only this run holds would be bought again, so the panel is stored with it.
          if (!asksOn) await saveAgain();
          // Without a recovery, the next collection can still buy the whole list after a change of the login.
          if (!(asksOn || unsaved.length > 0 || (spec.independentRequests === true && lastDay)) || !(budget.requestLost || error instanceof SignalError)
            || (failure.code === APPROVAL_CHANGED && !budget.finishedLater)
            || budget.signal?.aborted || await egressExplains(egress.gate, egress.transport, error)) throw error;
          hasNoAnswer(search);
          lastTaskError = failure;
          // A customer's server never sends a request without an answer again.
          if (error instanceof SignalError || !budget.fenceUnsettled) misses(failure);
          refused ||= !asksOn || lostTheRest();
          continue;
        }
      }
      if (call === null) continue;
      const parsed = call.parsed;
      if (parsed.taskError) misses(parsed.taskError);
      const page = answerPage(spec, search, call, queueStep);
      providerRows += parsed.providerRows;
      rankedKeywordsTruncated ||= parsed.rankedKeywordsTruncated === true;
      if (checkpointKey && (spec.independentRequests === true || parsed.taskError === null)) {
        const checkpoint = answerToSave({ target, report: spec }, reportDate, checkpointKey, page, call, plan, budget.fenceUnsettled || queueStep !== null);
        const save = (onlyIf?: R2Conditional) => writeDataForSeoCheckpoint(env.RAW_SIGNALS, checkpointKey, checkpoint, objects, onlyIf);
        // The report is stored from the answers this run holds, with or without this copy.
        try {
          await save();
          if (temporaryCheckpoints) temporaryKeys.push(checkpointKey);
        } catch (error) {
          console.warn(JSON.stringify({ event: 'dataforseo_checkpoint_not_kept', asset: target.asset, report: spec.name, reportDate }));
          if (!temporaryCheckpoints) unsaved.push({ save, found, error });
        }
      }
      // Archived verbatim either way: a task the provider could not answer is
      // evidence too, and it was billed.
      pages.push(page);
      if (parsed.taskError) {
        failedRequests += 1;
        // The retry allowance belongs to the family: count the attempts endured
        // across the partial panel, not the largest per-call value.
        failedAttempts += call.attempts;
        lastTaskError = parsed.taskError;
      }
    }
    // Recorded once DataForSEO is done with it, so that a site has one report.
    if (waiting > 0) return 'waiting';
    if (closes && unanswered > lostForGood) {
      lastTaskError = collectionInterrupted();
      missed = lastTaskError;
    }
    if (missed && waits) {
      // A later run goes on from the saved answers. One that only this run holds would be bought again.
      await saveAgain();
      if (unsaved.length === 0) throw missed;
    }
    if (resumedRequests > 0) {
      console.log(
        JSON.stringify({
          event: 'dataforseo_checkpoint_resumed',
          asset: target.asset,
          report: spec.name,
          reportDate,
          resumedRequests,
          expectedRequests: requests.length,
        }),
      );
    }
    // No competitor to ask about is an answer: it is recorded as an empty report,
    // so that the site's older list does not read as late.
    const nobodyToAsk = spec.competitors !== undefined && requests.length === 0;
    if (pages.length === 0 && lastTaskError === null && !nobodyToAsk) return 'ended';
    const failedInAll = failedRequests + unanswered;
    if (lastTaskError && failedRequests === pages.length) {
      // A panel with no answered page is not review evidence. Its checkpoints
      // still retain every paid response, but no archive is promoted.
      throw lastTaskError;
    }
    const observed = pages.length - failedRequests;
    // Partial panels are useful and reviewable, but never silently healthy: the
    // archive keeps the read path intact, and this keeps integration health degraded.
    // Spend belongs to the archive row only, so this cannot double it.
    const partial = lastTaskError && failedInAll > 0 ? new SignalError(
      `dataforseo_partial_${lastTaskError.code.replace(/^dataforseo_(?:task_)?/, '')}`,
      `${failedInAll} of ${pages.length + unanswered} calls unanswered${failedAttempts >= 3 ? ' after 3 attempts' : ''} · ` +
        `${observed} answered · ${unanswered > 0 ? '' : 'DataForSEO: '}${lastTaskError.message}`,
    ) : undefined;
    budget.lane.assertHeld();
    const outcome = await archiveCollectedDump(env, {
      beforeManifest: budget.lane.assertHeld,
      monitoring,
      provider: 'dataforseo',
      target,
      report: spec.name,
      reportDate,
      requestedAt,
      dataState: 'provider-snapshot',
      collected: {
        pages: [...pages, ...emptyPages],
        providerRows,
        providerTruncated: rankedKeywordsTruncated || spec.name === 'serp-panel',
      },
      providerCostUsd: carriedCostUsd + budget.confirmedUsd,
      dataForSeoCostAccountedUsd: carriedAccountedUsd + budget.confirmedUsd,
      knownZeroCost: nobodyToAsk || (priceConfirmed && !budget.costUnconfirmed && carriedCostUsd + budget.confirmedUsd === 0) ? true : undefined,
      partial,
    });
    // The committed manifest now points to the durable raw object.
    if (temporaryKeys.length) {
      try { await env.RAW_SIGNALS.delete(temporaryKeys); }
      catch { console.warn('dataforseo_checkpoint_cleanup_failed'); }
    }
    if (partial) {
      console.warn(
        JSON.stringify({
          event: 'dataforseo_partial_panel',
          asset: target.asset,
          reportDate,
          observedRequests: observed,
          failedRequests: failedInAll,
          failedAttempts,
          reviewable: true,
        }),
      );
    }
    return { ...outcome, costUsd: carriedCostUsd + budget.confirmedUsd, retries: budget.retries };
  } catch (error) {
    // Rethrows the supersession the `try` raised, and stops a run that lost the
    // lane while it was failing for another reason.
    budget.lane.assertHeld();
    if (error instanceof PartOver) return null;
    // Cut off, not failed: a record here would end the report's turn, and the
    // next part can still finish it.
    if (collection && budget.signal?.aborted) throw error;
    budget.unread = reading && !(error instanceof SignalError);
    if (budget.unread && budget.comesBack) {
      // The code only: a storage message can name a host or an object.
      console.warn(JSON.stringify({ event: 'dataforseo_saved_answers_unread', asset: target.asset, report: spec.name, reportDate,
        code: normalizeSignalError(error, 'The saved answers could not be read.').code }));
      return 'unread';
    }
    const spent = carriedCostUsd + budget.confirmedUsd;
    const dataForSeoCostAccountedUsd = carriedAccountedUsd + budget.confirmedUsd;
    // The uplink, not DataForSEO: `callProvider` already asked the gate, so this
    // is the cached verdict. The family is unmeasured and still due.
    if (await egressExplains(egress.gate, egress.transport, error)) {
      if (collection) {
        budget.offline = true;
        return null;
      }
      if (spent <= 0) {
        return {
          ...unmeasuredDumpOutcome(egress.gate, target, spec.name, reportDate),
          costUsd: 0,
          retries: budget.retries,
        };
      }
      // Pages paid for before the uplink went must reach the monthly meter,
      // which sums manifests. No monitoring context, so no Health observation
      // blames the provider. An error row never satisfies a cadence.
      budget.lane.assertHeld();
      const outcome = await archiveDumpFailure(env.STORE, {
        target,
        report: spec.name,
        reportDate,
        requestedAt,
        dataState: 'provider-snapshot',
        error: new SignalError(
          EGRESS_DOWN_CODE,
          `Offline, not DataForSEO · ${pages.length} paid call${pages.length === 1 ? '' : 's'} kept · ${spent.toFixed(4)} USD counted`,
        ),
        providerCostUsd: spent,
        dataForSeoCostAccountedUsd,
      });
      egress.gate.recordUnmeasured(target.asset, spec.name);
      return { ...outcome, egressDown: true, costUsd: spent, retries: budget.retries };
    }
    // The storage's failure, not DataForSEO's.
    const normalized = budget.unread ? new SignalError(LOCAL_STORE_FAILED, 'What was saved for this report could not be read, so nothing was asked for.')
      : normalizeSignalError(error, `DataForSEO ${spec.name} request failed.`);
    if (error instanceof RefusedAnswer) await keepRefusedAnswer(env, error, { asset: target.asset, report: spec.name, reportDate });
    budget.lane.assertHeld();
    const outcome = await archiveDumpFailure(env.STORE, {
      monitoring,
      target,
      report: spec.name,
      reportDate,
      requestedAt,
      dataState: 'provider-snapshot',
      error: retriedFailure(normalized, Math.min(budget.retries, budget.backoffMs.length)),
      providerCostUsd: spent,
      dataForSeoCostAccountedUsd,
      knownZeroCost: spent === 0 && ['budget_exhausted', 'dataforseo_already_purchased'].includes(normalized.code) ? true : undefined,
    });
    return { ...outcome, costUsd: spent, retries: budget.retries };
  } finally {
    // The storage may work again by now. The next run of this date then finds them.
    await saveAgain();
  }
}

/** After this many paid answers of one report that could not be saved, it asks
 * for no more: the storage is failing, and the report may be lost with them. */
const UNSAVED_ANSWER_LIMIT = 3;

/** After this many requests lost in one part it sends no more: the provider is
 * failing, and each one may have been billed. A run that is not in parts goes
 * on, and gives no further search retries of its own. */
const PART_LOST_LIMIT = 3;

/** Between two looks at the searches in DataForSEO's queue, which takes five
 * minutes on average. */
const QUEUE_WAIT_MS = 5 * 60_000;

/** After this many failed parts the next one starts at the next report. A
 * failure that is over sooner is DataForSEO's own, and moving on at once would
 * cost several sites some searches instead of one. */
const FAILED_PARTS_PER_TURN = 3;

/** A collection's part has no time left for another provider call, has lost too
 * many, or gives way to what a person asked for. */
class PartOver extends Error {}

/** DataForSEO completed the request, and this collector could not use the answer. */
class RefusedAnswer extends SignalError {
  constructor(reason: SignalError, readonly body: unknown) {
    super(reason.code, reason.message);
  }
}

/** Keeps a paid answer that no report will show, so that its fault can be read
 * later. The refusal is recorded either way. */
async function keepRefusedAnswer(env: IngestEnv, refused: RefusedAnswer,
  identity: { asset: string; report: DataForSeoReport; reportDate: string }): Promise<void> {
  const { asset, report, reportDate } = identity;
  try {
    const objects = await signalObjectScope(env);
    const key = objects.key(`${DATAFORSEO_REFUSED_PREFIX}/${encodeURIComponent(asset)}/${reportDate}/${report}.json`);
    await env.RAW_SIGNALS.put(key, JSON.stringify({ schemaVersion: 1, ...identity, reason: refused.message, response: refused.body }), {
      httpMetadata: { contentType: 'application/json' },
      customMetadata: { ...identity, workspaceId: objects.workspaceId },
    });
    console.warn(JSON.stringify({ event: 'dataforseo_answer_refused', ...identity, key }));
  } catch {
    console.warn(JSON.stringify({ event: 'dataforseo_refused_answer_not_kept', ...identity }));
  }
}

const COLLECTION_INTERRUPTED = 'dataforseo_collection_incomplete';
const collectionInterrupted = () => new SignalError(COLLECTION_INTERRUPTED,
  'This collection was interrupted, and its time ran out before the rest was collected.');

const CHECKPOINT_REPAIR_LIMIT = 12;
const CHECKPOINT_ORPHAN_RESERVE = CHECKPOINT_REPAIR_LIMIT / 2;
const CHECKPOINT_ORPHAN_LOOKBACK_DAYS = 7;
/** A late collection is filed under the day it was due, up to six days before,
 * and a request paid for after midnight belongs to the day before. */
const LATEST_PURCHASE_DAYS = DATAFORSEO_WEEKLY_CADENCE_DAYS;
const checkpointPrefix = (asset: string, reportDate: string) =>
  `${DATAFORSEO_CHECKPOINT_PREFIX}/${encodeURIComponent(asset)}/${reportDate}`;

const requestHashOf = (checkpointKey: string): string => checkpointKey.slice(checkpointKey.lastIndexOf('/') + 1, -5);

function dataForSeoRequestIdentity(asset: string, report: DataForSeoReport, reportDate: string, body: Record<string, unknown>): Promise<string> {
  return sha256Hex(JSON.stringify([asset, report, reportDate, body]));
}

/** A failed archive identifies the original date even after prolonged downtime.
 * Recent paid receipts also let a restart find a write that never reached SQL.
 * A date already judged unrecoverable is left alone: its saved responses are
 * missing or unconfirmed, and nothing adds pages to a past date. */
async function repairCandidates(env: IngestEnv, plan: PlannedReport[], panel: SerpPanelConfig, today: string, objects: SignalObjectScope,
  resumes: (item: PlannedReport, date: string) => boolean, signal?: AbortSignal): Promise<{ item: PlannedReport; date: string; failed: boolean }[]> {
  const scope = JSON.stringify(plan.map(({ target, report }) => ({ asset: target.asset, property: target.propertyRef, report: report.name })));
  const bought = JSON.stringify(await purchaseDays(env.STORE, [...new Set(plan.map(({ target }) => target.asset))],
    reportDateOffset(today, -CHECKPOINT_ORPHAN_LOOKBACK_DAYS)));
  const candidates = await env.STORE.read(tx => tx.query<{ asset: string; report: string; date: string; failed: boolean }>(`
    WITH targets AS (SELECT * FROM jsonb_to_recordset($1::jsonb) t(asset text, property text, report text)),
    recorded AS (
      SELECT r.asset_id AS asset,r.report,r.report_date AS date,true AS failed,max(r.finished_at) AS last_repair
      FROM noticeos.archive_runs r JOIN targets t ON t.asset=r.asset_id AND t.report=r.report AND t.property=r.property_ref
      WHERE r.integration='dataforseo' AND r.report_date < $2::date AND r.status='error'
        AND (r.error_code=$3 OR (r.error_code=$4 AND r.error_message=$6))
      GROUP BY r.asset_id,r.report,r.report_date
    ), paid_dates AS (
      SELECT asset, date FROM jsonb_to_recordset($5::jsonb) p(asset text, date date) WHERE date <= $2::date
    ), possible AS (
      SELECT p.asset,t.report,p.date-d.days AS date,false AS failed,NULL::timestamptz AS last_repair
      FROM paid_dates p JOIN targets t USING(asset) CROSS JOIN generate_series(0,$7::int) d(days)
      WHERE p.date-d.days < $2::date
    )
    SELECT c.asset,c.report,c.date,bool_or(c.failed) AS failed
    FROM (SELECT * FROM recorded UNION ALL SELECT * FROM possible) c JOIN targets t USING(asset,report)
    WHERE NOT EXISTS (SELECT 1 FROM noticeos.archive_runs r
      WHERE r.integration='dataforseo' AND r.asset_id=c.asset AND r.property_ref=t.property AND r.report=c.report
        AND r.report_date=c.date AND (r.status IN ('success','unchanged')
          OR (r.status='error' AND r.error_code=$4 AND r.error_message IS DISTINCT FROM $6)))
    GROUP BY c.asset,c.report,c.date ORDER BY bool_or(c.failed) DESC, max(c.last_repair) ASC NULLS LAST, c.date, c.asset, c.report`,
  [scope, today, LOCAL_STORE_FAILED, DATAFORSEO_UNRECOVERABLE_ERROR, bought, DATAFORSEO_CHECKPOINT_UNREADABLE, LATEST_PURCHASE_DAYS]));
  const recorded: { item: PlannedReport; date: string; failed: boolean }[] = [];
  const orphans: typeof recorded = [];
  const knownReports = new Map<string, Set<string>>();
  const selected = new Map(plan.map(item => [planKey(item.target.asset, item.report.name), item]));
  for (const candidate of candidates) {
    signal?.throwIfAborted();
    const item = selected.get(planKey(candidate.asset, candidate.report));
    if (!item || resumes(item, candidate.date)) continue;
    if (candidate.failed) {
      if (recorded.length < CHECKPOINT_REPAIR_LIMIT) recorded.push({ item, date: candidate.date, failed: true });
      continue;
    }
    const day = JSON.stringify([candidate.asset, candidate.date]);
    let reports = knownReports.get(day);
    if (!reports) {
      reports = await savedReports(env, objects, candidate.asset, candidate.date, signal);
      knownReports.set(day, reports);
    }
    if (!reports.has(candidate.report) && !await wasHandedIn(env, item, panel, candidate.date, today, signal)) continue;
    orphans.push({ item, date: candidate.date, failed: false });
    if (orphans.length >= Math.max(CHECKPOINT_ORPHAN_RESERVE, CHECKPOINT_REPAIR_LIMIT - recorded.length)) break;
  }
  // Recent charges expire from discovery. Give their saved responses time to leave a durable receipt.
  return [...orphans.slice(0, CHECKPOINT_ORPHAN_RESERVE), ...recorded, ...orphans.slice(CHECKPOINT_ORPHAN_RESERVE)]
    .slice(0, CHECKPOINT_REPAIR_LIMIT);
}

/** The place in an archive of a search without an answer. */
const emptyPage = (spec: ReportSpec, { body, label }: AskedSearch): DumpPage =>
  ({ request: { path: spec.path, body, ...(label === undefined ? {} : { label }) }, response: null });

/** One search of a report on one date. */
interface SearchState {
  /** What it asks, on its date (`dataForSeoRequestIdentity`). */
  search: string;
  /** Null when only the list of an answer from an earlier version names it. */
  asks: AskedSearch | null;
  /** Each time it was sent. */
  purchases: SearchPurchase[];
  saved: SavedAnswer | null;
  /** Its place in DataForSEO's queue. */
  ticket: QueueTicket | null;
}

/** The saved answer to a search, or the failure that DataForSEO named for it. */
interface SavedAnswer {
  key: string;
  failure: DataForSeoRequestCheckpoint['taskError'];
  plan: ReportPlan | undefined;
  /** Null for an answer that was read for a repair, which reads it again to store it: all the
   * answers of a day can be more than fit in memory. */
  checkpoint: DataForSeoRequestCheckpoint | null;
}

interface ReportState {
  searches: Map<string, SearchState>;
  /** What the settings ask for, in their order. `found` names what is stored under the `key` of
   * the request, whether it can be used or not. */
  current: (PlannedRequest & { search: string; key: string; found: string | null })[];
}

/** Which searches of a report were asked, paid for and saved under a date. Whatever decides to
 * buy, collect or store a report starts from this.
 *
 * `requests` is what the settings ask for. `look` says how much of the storage is read:
 *
 * - `purchases`: nothing. A storage that fails then holds up no answer about the money.
 * - `asked`: what was saved for `requests`, without a listing.
 * - `all`: what was saved for any search of the report.
 * - `confirmed`: the same, but only the answers whose price their purchase confirms.
 *
 * Throws when something cannot be read: that says nothing about the searches. */
async function reportState(env: IngestEnv, item: PlannedReport, date: string, requests: readonly PlannedRequest[],
  look: 'purchases' | 'asked' | 'all' | 'confirmed', signal?: AbortSignal): Promise<ReportState> {
  const { target, report } = item, { asset } = target;
  const searches: ReportState['searches'] = new Map(), current: ReportState['current'] = [];
  const bills = new Map<string, AnswerBill>();
  const named = (search: string, asks: AskedSearch | null): SearchState => {
    const one = searches.get(search) ?? { search, asks, purchases: [], saved: null, ticket: null };
    one.asks ??= asks;
    searches.set(search, one);
    return one;
  };
  const planned = (plan: ReportPlan | undefined) => plan?.searches.forEach((search, index) => named(search, plan.requests?.[index] ?? null));
  const addAnswer = async (key: string, checkpoint: DataForSeoRequestCheckpoint) => {
    const body = asRecord(checkpoint.page.request.body);
    if (!body) return;
    const one = named(await dataForSeoRequestIdentity(asset, report.name, date, body), null);
    planned(checkpoint.plan);
    // One search can be saved under two groups of its term. An answer counts before a failure.
    if (one.saved && (one.saved.failure === null || checkpoint.taskError)) return;
    one.saved = { key, failure: checkpoint.taskError, plan: checkpoint.plan, checkpoint: look === 'confirmed' && !checkpoint.taskError ? null : checkpoint };
    bills.set(one.search, billOf(checkpoint));
  };
  const addTicket = (search: string, ticket: QueueTicket | null) => {
    if (!ticket) return;
    const one = named(search, null);
    if (one.ticket && one.ticket.attempt >= ticket.attempt) return;
    one.ticket = ticket;
    // As it was handed in: the group of its term can have changed since.
    one.asks = ticket.plan?.requests?.[ticket.plan.searches.indexOf(search)] ?? one.asks;
    planned(ticket.plan);
  };
  for (const request of requests) {
    const search = await dataForSeoRequestIdentity(asset, report.name, date, request.body);
    named(search, request);
    current.push({ ...request, search, key: await dataForSeoCheckpointKey(env, target, report, date, request.body, request.label), found: null });
  }
  if (look !== 'purchases') {
    const objects = await signalObjectScope(env), read = new Set<string>();
    const expected = { asset, report: report.name, reportDate: date }, queues = report.name === 'serp-panel';
    const ticketOf = (key: string) => readQueueTicket(env.RAW_SIGNALS, objects, { asset, reportDate: date, requestHash: requestHashOf(key) });
    if (look !== 'confirmed') for (const one of current) {
      const { checkpoint, etag } = await readDataForSeoCheckpoint(env.RAW_SIGNALS, one.key, expected, objects);
      one.found = etag;
      read.add(one.key);
      if (checkpoint) await addAnswer(one.key, checkpoint);
      if (queues && checkpoint?.taskError !== null) addTicket(one.search, await ticketOf(one.key));
    }
    if (look !== 'asked') {
      for (const key of (await listAll(env, { prefix: objects.key(`${checkpointPrefix(asset, date)}/${report.name}`) + '/' }, signal)).keys) {
        signal?.throwIfAborted();
        if (read.has(key)) continue;
        const checkpoint = look === 'confirmed' ? await wholeDataForSeoCheckpoint(env, objects, key, item, date)
          : (await readDataForSeoCheckpoint(env.RAW_SIGNALS, key, expected, objects)).checkpoint;
        if (checkpoint) await addAnswer(key, checkpoint);
      }
      if (queues) for (const key of (await listAll(env, { prefix: queueTicketFolder(objects, asset, date) }, signal)).keys) {
        signal?.throwIfAborted();
        const ticket = await ticketOf(key);
        if (ticket?.identity) addTicket(ticket.identity, ticket);
      }
    }
  }
  const purchases = await readPurchases(env.STORE, asset, searches.keys());
  for (const one of searches.values()) {
    one.purchases = purchases.get(one.search)!;
    if (look === 'confirmed' && one.saved?.failure === null && !confirmsBill(one.purchases, bills.get(one.search)!)) one.saved = null;
  }
  return { searches, current };
}

/** DataForSEO did it, or took it into its queue. */
const wasPaidFor = ({ purchases }: SearchState): boolean => purchases.some(({ completed }) => completed);
const wasBoughtLive = ({ purchases }: SearchState): boolean => purchases.some(({ completed, queue }) => completed && !queue);
/** Also one that DataForSEO may have taken into its queue, although the answer to that was lost. */
const mayBePaid = (one: SearchState): boolean => wasPaidFor(one) || isInQueue(one);
/** DataForSEO can also charge for a search that it then fails on. */
const wasCharged = ({ purchases }: SearchState): boolean => purchases.some(({ completed, costUsd }) => completed || (costUsd ?? 0) > 0);
const wentToQueue = ({ queue, completed, costUsd }: SearchPurchase): boolean => queue && (completed || costUsd === null);
/** It was handed in to DataForSEO's queue, or may have been. Its answer is free to collect there for 30 days. */
const isInQueue = ({ purchases, ticket }: SearchState): boolean => ticket !== null || purchases.some(wentToQueue);
/** Whether this long has passed since it was last handed in. */
const queueTimeIsOver = ({ purchases, ticket }: SearchState, nowMs: number, limitMs: number): boolean =>
  (ticket === null || nowMs >= Date.parse(ticket.postedAt) + limitMs) && purchases.filter(wentToQueue).every(({ sentAtMs }) => nowMs >= sentAtMs + limitMs);
const isAnswered = ({ saved }: SearchState): boolean => saved?.failure === null;
/** DataForSEO failed on it in a way that the report does not wait for (`waitsFor`). */
const failedForGood = (spec: ReportSpec, { saved }: SearchState): boolean => Boolean(saved?.failure && !waitsFor(spec, saved.failure.code));

/** What a saved answer says about its own price. */
interface AnswerBill { queued: boolean; billedUsd: number | null; costUsd: number }

// A search from the queue was billed when it was handed in. Its answer states the final price, which can be lower.
function billOf({ page, costUsd }: DataForSeoRequestCheckpoint): AnswerBill {
  const queued = page.request.path === DATAFORSEO_QUEUE_PATHS.handIn;
  return { queued, billedUsd: queued ? null : billedDataForSeoCost(page.response), costUsd };
}

function confirmsBill(purchases: readonly SearchPurchase[], { queued, billedUsd, costUsd }: AnswerBill): boolean {
  const own = purchases.filter(({ queue, fenced }) => queue === queued && fenced);
  const done = own.filter(({ completed }) => completed);
  return done.length > 0 && (queued || (done.length === 1 && done[0]!.costUsd === billedUsd)) && own.every((one) => one.costUsd !== null)
    && dataForSeoBillAmount(own.reduce((sum, one) => sum + one.costUsd!, 0)) === dataForSeoBillAmount(costUsd);
}

/** What a run still does for a search of a report that it collects:
 *
 * - `nothing`: its saved answer, or a failure that stands, is used;
 * - `collecting`: it was handed in to DataForSEO's queue, and its answer is fetched for free;
 * - `buying`: it is sent, in the way this run asks for searches;
 * - `lost`: it was paid for and nothing brings its answer back;
 * - `unlisted`: nothing says whether it belongs to a report that could not be stored. */
type SearchNeed = 'nothing' | 'collecting' | 'buying' | 'lost' | 'unlisted';

/** What a repair can store for a report. */
interface StorableReport {
  /** The keys of the saved answers, in the order they were asked for. */
  answers: string[];
  /** The searches whose answers it first collects from DataForSEO's queue. */
  waiting: SearchState[];
  /** How many searches it is stored without. */
  without: number;
  /** Those searches, for a report that `keepsUnanswered`. */
  unansweredPages: DumpPage[];
}

/** What a repair can store for this report and date. The newest saved answer names every search of
 * the report, so that neither the terms nor the competitors of today decide what belongs to it. One
 * that is asked for today and was sent under this date belongs to it too: a later run asked for it,
 * and left nothing else behind. The report is stored without a search whose paid answer was lost, one
 * that such a later run got no answer for, and one that failed in a way that the report does not wait
 * for (`waitsFor`). Any other search without an answer is open: it is not known to be paid for. With an
 * open search, and for answers of an earlier version, which name no searches, today's settings decide:
 * null while they ask for an open search, and else it is no part of the report. Null also when there is
 * no answer that can be used. An answer in DataForSEO's queue counts as one until the repair has
 * `collected` those that it can get. One that it could not get may have been paid for, and was lost. */
function savedReport({ searches, current, unplanned }: RepairState, report: ReportSpec, today: string, collected = false): StorableReport | null {
  const waits = (one: SearchState) => !collected && !isAnswered(one) && !failedForGood(report, one) && isInQueue(one) && one.asks !== null;
  const hasAnswer = (one: SearchState) => isAnswered(one) || waits(one);
  const isOpen = (search: string) => {
    const one = searches.get(search)!;
    return !hasAnswer(one) && !failedForGood(report, one) && !mayBePaid(one);
  };
  const all = [...searches.values()], answered = all.filter(hasAnswer);
  if (answered.length === 0) return null;
  const newest = (plans: (ReportPlan | undefined)[]) => plans.reduce((one, other) => other && (!one || other.madeAt > one.madeAt) ? other : one, undefined);
  let plan = newest(answered.map((one) => isAnswered(one) ? one.saved!.plan : one.ticket?.plan));
  // A later run that reused the saved answers can have left failures only. Its list counts when
  // it leaves out no answer of the older one and has no open search, so that no paid answer is lost.
  const later = newest(all.filter((one) => !hasAnswer(one)).map((one) => failedForGood(report, one) ? one.saved!.plan : one.ticket?.plan));
  if (later && newest([plan, later]) === later && !later.searches.some(isOpen)
    && (plan?.searches ?? answered.map(({ search }) => search)).every((search) => later.searches.includes(search) || !hasAnswer(searches.get(search)!))) plan = later;
  const decides = !plan || plan.searches.some(isOpen);
  // The saved list stands on its own when today's settings cannot plan the report.
  if (unplanned !== null && (decides || !(unplanned instanceof SignalError))) throw unplanned;
  if (decides && current.some(({ search, until }) => !(until !== undefined && until <= today) && isOpen(search))) return null;
  const listed = plan?.searches ?? current.map(({ search }) => search);
  const added = current.map(({ search }) => search).filter((search) => !listed.includes(search) && searches.get(search)!.purchases.length > 0);
  const belongs = [...listed.filter((search) => !isOpen(search)), ...added].map((search) => searches.get(search)!);
  const without = belongs.filter((one) => !hasAnswer(one));
  if (without.length === belongs.length) return null;
  return { answers: belongs.filter(isAnswered).map(({ saved }) => saved!.key), waiting: belongs.filter(waits), without: without.length,
    unansweredPages: !report.keepsUnanswered ? [] : without.map((one) => one.saved?.checkpoint?.page
      ?? emptyPage(report, plan?.requests?.[plan.searches.indexOf(one.search)] ?? one.asks!)) };
}

/** `unplanned` is why today's settings cannot plan the report. */
interface RepairState extends ReportState { unplanned: unknown }

/** What `savedReport` decides from. */
async function repairState(env: IngestEnv, item: PlannedReport, panel: SerpPanelConfig, date: string, today: string, signal?: AbortSignal): Promise<RepairState> {
  let requests: PlannedRequest[] = [], unplanned: unknown = null;
  try { requests = await requestsFiledUnder(env, item, date, panel, today); }
  catch (error) {
    // This date always starts from the same competitor report, so no later repair can finish it.
    unplanned = error instanceof CompetitorReportLost ? new SignalError(DATAFORSEO_UNRECOVERABLE_ERROR, error.message) : error;
  }
  return { ...await reportState(env, item, date, requests, 'confirmed', signal), unplanned };
}

/** Collects from DataForSEO's queue what a repair waits for, and saves it. It hands nothing in, so it
 * costs nothing. False when a later repair can still get an answer that this one did not: DataForSEO
 * could not be reached, or it still has time for the search. */
async function collectWaiting(env: IngestEnv, item: PlannedReport, date: string, waiting: SearchState[], queue: QueueAccess): Promise<boolean> {
  const { target, report } = item, { budget } = queue;
  const objects = await signalObjectScope(env);
  for (const one of waiting) {
    const { body, label } = one.asks!, plan = one.ticket?.plan;
    const key = await dataForSeoCheckpointKey(env, target, report, date, body, label);
    const asker = queueAsker(queue);
    const step = await advanceQueuedSearch({ pass: budget.queue!, store: env.STORE, bucket: env.RAW_SIGNALS, objects, clock: budget.requestClock, plan,
      ask: (path, question) => asker.ask(path, question).catch((error: unknown) => {
        budget.signal?.throwIfAborted();
        budget.lane.assertHeld();
        console.warn(JSON.stringify({ event: 'dataforseo_queue_not_reached', code: normalizeSignalError(error, 'DataForSEO could not be reached.').code }));
        return null;
      }),
      handIn: () => Promise.reject(new Error('A repair hands no search in.')),
    }, { asset: target.asset, reportDate: date, requestHash: requestHashOf(key), identity: one.search, ticket: one.ticket }, serpPanelCallUsd('queue'));
    if (!asker.reached || step.kind !== 'answered') {
      // DataForSEO still has an answer that it refuses to give, until it deletes it.
      if (!queueTimeIsOver(one, budget.requestClock(), asker.reached ? QUEUE_ANSWER_LIMIT_MS : QUEUE_ANSWER_KEPT_MS)) return false;
      continue;
    }
    let parsed: ParsedProviderResponse;
    // An answer that cannot be used is as good as none, now and later.
    try { parsed = parseProviderResponse(step.status, step.body, report.name, true); } catch { continue; }
    await writeDataForSeoCheckpoint(env.RAW_SIGNALS, key, answerToSave(item, date, key, answerPage(report, { body, label }, step, step), { ...step, parsed },
      plan, true), objects);
  }
  return true;
}

/** Null when the dates to repair could not be found: nothing was repaired, and
 * the owed collection still runs, less what `paidPastReports` holds back. `left` counts the
 * dates whose answers wait in DataForSEO's queue for a later repair. Nothing is recorded for
 * one: the collection that handed its searches in can still go on with it. */
async function recoverDataForSeoCheckpoints(env: IngestEnv, plan: PlannedReport[], panel: SerpPanelConfig, requestedAt: string,
  queue: QueueAccess, resumes: (item: PlannedReport, date: string) => boolean): Promise<{ recovered: DataForSeoDumpOutcome[]; left: number } | null> {
  const { lane, signal } = queue.budget, today = requestedAt.slice(0, 10);
  const objects = await signalObjectScope(env);
  let candidates: Awaited<ReturnType<typeof repairCandidates>>;
  try { candidates = await repairCandidates(env, plan, panel, today, objects, resumes, signal); }
  catch (error) {
    lane.assertHeld();
    signal?.throwIfAborted();
    // The code only: a storage or database message can name a host or an object.
    console.warn(JSON.stringify({ event: 'dataforseo_repair_discovery_failed',
      code: normalizeSignalError(error, 'The dates to repair could not be read.').code }));
    return null;
  }
  const recovered: DataForSeoDumpOutcome[] = [];
  let left = 0;
  for (const { item, date, failed } of candidates) {
    const { target, report } = item;
    signal?.throwIfAborted();
    try {
      let state = await repairState(env, item, panel, date, today, signal);
      let saved = savedReport(state, report, today);
      if (saved && saved.waiting.length > 0) {
        if (!await collectWaiting(env, item, date, saved.waiting, queue)) {
          left += 1;
          continue;
        }
        state = await repairState(env, item, panel, date, today, signal);
        saved = savedReport(state, report, today, true);
        // DataForSEO got none of the searches, so this is no report that was lost.
        if (!saved && !failed && ![...state.searches.values()].some(mayBePaid)) continue;
      }
      if (!saved) throw new SignalError(DATAFORSEO_UNRECOVERABLE_ERROR, 'The original report cannot be reconstructed from confirmed saved responses.');
      const { answers: keys, without, unansweredPages } = saved;
      const answers: DataForSeoRequestCheckpoint[] = [];
      let size = 0;
      for (const key of keys) {
        signal?.throwIfAborted();
        const answer = await wholeDataForSeoCheckpoint(env, objects, key, item, date);
        if (!answer) throw new SignalError(LOCAL_STORE_FAILED, DATAFORSEO_CHECKPOINT_UNREADABLE);
        // Counted before the next one is read: all of them together may not fit in memory.
        size += JSON.stringify(answer.page).length;
        if (size > ARCHIVE_BYTE_LIMIT) throw tooLargeToStore();
        answers.push(answer);
      }
      lane.assertHeld();
      const outcome = await archiveCollectedDump(env, { beforeManifest: lane.assertHeld, provider: 'dataforseo', target, report: report.name, reportDate: date,
        requestedAt, dataState: 'provider-snapshot', knownZeroCost: true, collected: { pages: [...answers.map(({ page }) => page), ...unansweredPages],
          providerRows: answers.reduce((sum, { providerRows }) => sum + providerRows, 0),
          providerTruncated: report.name === 'serp-panel' || answers.some(({ rankedKeywordsTruncated }) => rankedKeywordsTruncated === true) },
        // No later repair can find those answers. The others are worth keeping, marked as a collection marks a partial panel.
        partial: without > 0 ? new SignalError('dataforseo_partial_checkpoint_incomplete',
          `${without} of ${answers.length + without} calls unanswered · ${answers.length} answered · No answer was saved for the rest.`) : undefined })
        .catch((error: unknown) => { throw error instanceof SignalError && error.code === 'archive_too_large' ? tooLargeToStore() : error; });
      if (!report.independentRequests && outcome.objectKey) {
        await removeRepairedCheckpoints(env, objects, outcome, keys);
      }
      recovered.push({ ...outcome, costUsd: 0, retries: 0 });
    } catch (error) {
      lane.assertHeld();
      signal?.throwIfAborted();
      // Only an unrecoverable verdict closes the date. A storage or database
      // failure says nothing about the saved responses, so it stays due.
      const failure = normalizeSignalError(error, 'The saved DataForSEO response could not be archived.');
      const outcome = await archiveDumpFailure(env.STORE, { target, report: report.name, reportDate: date, requestedAt,
        dataState: 'provider-snapshot', error: error instanceof SignalError ? failure : new SignalError(LOCAL_STORE_FAILED, failure.message),
        knownZeroCost: true });
      recovered.push({ ...outcome, costUsd: 0, retries: 0 });
    }
  }
  if (recovered.length > 0) {
    console.log(JSON.stringify({ event: 'dataforseo_archive_recovery',
      reports: recovered.map(({ asset, report, reportDate, status, errorCode }) => ({ asset, report, reportDate, status, errorCode })) }));
  }
  return { recovered, left };
}

/** No later repair can store it either, so the date is closed. */
const tooLargeToStore = () => new SignalError(DATAFORSEO_UNRECOVERABLE_ERROR,
  `The saved responses are larger together than one report can be (${ARCHIVE_BYTE_LIMIT} bytes).`);

async function removeRepairedCheckpoints(env: IngestEnv, objects: SignalObjectScope, outcome: SignalDumpOutcome,
  keys: string[]): Promise<void> {
  const { objectKey, asset, report, reportDate } = outcome;
  if (!objectKey || !objects.canReadArchive(objectKey)) return;
  try {
    const [archive] = await env.STORE.read(tx => tx.query<{ hash: string; bytes: bigint }>(`
      SELECT o.content_sha256 AS hash, o.object_bytes AS bytes
      FROM noticeos.archive_runs r JOIN noticeos.archive_objects o USING(workspace_id, object_seq)
      WHERE r.integration='dataforseo' AND r.asset_id=$1 AND r.report=$2 AND r.report_date=$3::date
        AND r.status IN ('success','unchanged') AND o.object_key=$4 LIMIT 1`,
    [asset, report, reportDate, objectKey]));
    if (!archive) return;
    const raw = await env.RAW_SIGNALS.head(objectKey);
    const meta = raw?.customMetadata;
    if (raw && BigInt(raw.size) === BigInt(archive.bytes) && meta?.contentSha256 === archive.hash
      && meta.workspaceId === objects.workspaceId && meta.asset === asset && meta.report === report && meta.reportDate === reportDate) {
      await env.RAW_SIGNALS.delete(keys);
    }
  } catch { console.warn('dataforseo_checkpoint_cleanup_failed'); }
}

/** A saved answer that is whole and belongs to this report and date, or a saved failure
 * (`taskError`). Whether its price is right is for its purchase to say (`confirmsBill`). */
async function wholeDataForSeoCheckpoint(env: IngestEnv, objects: SignalObjectScope, key: string, { target, report }: PlannedReport,
  date: string): Promise<DataForSeoRequestCheckpoint | null> {
  if (!objects.owns(key)) return null;
  // A failed read proves nothing about the saved response, so the date stays
  // due; only content that was read and fails a check is unconfirmed.
  const unreadable = () => { throw new SignalError(LOCAL_STORE_FAILED, DATAFORSEO_CHECKPOINT_UNREADABLE); };
  const saved = await env.RAW_SIGNALS.get(key).catch(unreadable) ?? unreadable();
  const hash = key.slice(key.lastIndexOf('/') + 1, -5);
  const meta = saved.customMetadata;
  if (saved.size > CHECKPOINT_BYTE_LIMIT || meta?.workspaceId !== objects.workspaceId
    || meta.asset !== target.asset || meta.report !== report.name || meta.reportDate !== date
    || meta.requestHash !== hash || meta.schemaVersion !== '1') return null;
  const text = await saved.text().catch(unreadable);
  let value: Partial<DataForSeoRequestCheckpoint>;
  try { value = JSON.parse(text) as Partial<DataForSeoRequestCheckpoint>; }
  catch { return null; }
  if (!value || value.schemaVersion !== 1 || value.asset !== target.asset || value.report !== report.name || value.reportDate !== date
    || value.costAccounted !== true || value.priceConfirmed !== true || value.taskError === undefined
    || !value.page?.request || typeof value.page.request.attempts !== 'number' || !Number.isSafeInteger(value.page.request.attempts) || value.page.request.attempts < 1) return null;
  const body = asRecord(value.page.request.body), { label } = value.page.request;
  // The key is a hash of what was asked, so an answer can't pass for one to another search.
  if (!body || (label !== undefined && typeof label !== 'string') || value.requestHash !== hash
    || await dataForSeoCheckpointKey(env, target, report, date, body, label) !== key) return null;
  if (value.page.request.path !== report.path && !(report.name === 'serp-panel' && value.page.request.path === DATAFORSEO_QUEUE_PATHS.handIn)) return null;
  const checkpoint = value as DataForSeoRequestCheckpoint;
  if (checkpoint.taskError) return checkpoint;
  if (dataForSeoProviderStatus(value.page.response) !== 'completed') return null;
  const { queued, billedUsd } = billOf(checkpoint);
  if (!queued && billedUsd === null) return null;
  const parsed = parseProviderResponse(200, value.page.response, report.name, report.independentRequests === true);
  if (parsed.taskError || parsed.providerRows !== value.providerRows
    || Boolean(parsed.rankedKeywordsTruncated) !== Boolean(value.rankedKeywordsTruncated)) return null;
  return checkpoint;
}

async function latestDataForSeoAttempt(
  store: WorkspaceStore,
  asset: string,
  report: DataForSeoReport,
  reportDate: string,
): Promise<{ finishedAtMs: number } | null> {
  const [row] = await store.read((tx) =>
    tx.query<{ at: string }>(
      `SELECT (extract(epoch FROM finished_at) * 1000)::text AS at
         FROM noticeos.archive_runs
        WHERE asset_id = $1 AND integration = 'dataforseo'
          AND report = $2 AND report_date = $3::date
        ORDER BY finished_at DESC, run_id COLLATE "C" DESC
        LIMIT 1`,
      [asset, report, reportDate],
    ),
  );
  return row ? { finishedAtMs: Number(row.at) } : null;
}

/** Stable per request body, so a changed term/device config fetches only its new
 * members while identical paid pages from an interrupted run remain reusable. */
export async function dataForSeoCheckpointKey(
  env: IngestEnv,
  target: DataForSeoTarget,
  spec: Pick<ReportSpec, 'name' | 'path'>,
  reportDate: string,
  body: Record<string, unknown>,
  label?: string,
): Promise<string> {
  const objects = await signalObjectScope(env);
  const identity = JSON.stringify({ path: spec.path, body, label: label ?? null });
  const hash = await sha256Hex(identity);
  return objects.key(`${checkpointPrefix(target.asset, reportDate)}/${spec.name}/${hash}.json`);
}

async function writeDataForSeoCheckpoint(
  bucket: R2Bucket,
  key: string,
  checkpoint: DataForSeoRequestCheckpoint,
  objects: SignalObjectScope,
  onlyIf?: R2Conditional,
): Promise<void> {
  if (!objects.owns(key)) throw new Error('Checkpoint owner is unavailable.');
  try {
    await bucket.put(key, JSON.stringify(checkpoint), {
      ...(onlyIf ? { onlyIf } : {}),
      httpMetadata: { contentType: 'application/json' },
      customMetadata: {
        asset: checkpoint.asset,
        report: checkpoint.report,
        reportDate: checkpoint.reportDate,
        requestHash: checkpoint.requestHash,
        schemaVersion: String(checkpoint.schemaVersion),
        workspaceId: objects.workspaceId,
      },
    });
  } catch (error) {
    throw localStoreError(error, 'dataforseo', checkpoint.report);
  }
}

/** A search and its answer, as a report archives them. `queued` is set for one from the queue: its
 * answer states the final price, and the page keeps the one that was recorded when it was handed in. */
const answerPage = (spec: ReportSpec, { body, label }: AskedSearch, answer: { body: unknown; attempts: number },
  queued: { taskId?: string; costUsd: number } | null): DumpPage => ({
  request: {
    path: queued ? DATAFORSEO_QUEUE_PATHS.handIn : spec.path,
    body,
    attempts: answer.attempts,
    ...(label === undefined ? {} : { label }),
    ...(queued?.taskId === undefined ? {} : { taskId: queued.taskId }),
    ...(queued ? { costUsd: queued.costUsd } : {}),
  },
  response: answer.body,
});

/** The object that `key` holds for an answer. */
const answerToSave = ({ target, report }: PlannedReport, reportDate: string, key: string, page: DumpPage,
  { parsed, costUsd }: { parsed: ParsedProviderResponse; costUsd: number }, plan: ReportPlan | undefined, priceConfirmed: boolean): DataForSeoRequestCheckpoint => ({
  schemaVersion: 1,
  asset: target.asset,
  report: report.name,
  reportDate,
  requestHash: requestHashOf(key),
  page,
  providerRows: parsed.providerRows,
  costUsd,
  costAccounted: true,
  ...(priceConfirmed ? { priceConfirmed: true } : {}),
  ...(parsed.rankedKeywordsTruncated ? { rankedKeywordsTruncated: true } : {}),
  ...(plan ? { plan } : {}),
  taskError: parsed.taskError ? { code: parsed.taskError.code, message: parsed.taskError.message } : null,
});

/** The saved answer of a request, or null when there is none that can be used.
 * `etag` names what is stored under its key, whether it can be used or not. */
async function readDataForSeoCheckpoint(
  bucket: R2Bucket,
  key: string,
  expected: Pick<DataForSeoRequestCheckpoint, 'asset' | 'report' | 'reportDate'>,
  objects: SignalObjectScope,
): Promise<{ checkpoint: DataForSeoRequestCheckpoint | null; etag: string | null }> {
  if (!objects.owns(key)) throw new Error('Checkpoint owner is unavailable.');
  let object = await bucket.get(key);
  const etag = object?.etag ?? null;
  if (!object) {
    const legacy = await objects.legacyCheckpoint(key);
    if (legacy !== null) object = await bucket.get(legacy);
  }
  if (!object) return { checkpoint: null, etag };
  // A failed read is not a broken answer: that one is bought again.
  const text = await object.text();
  try {
    const value = JSON.parse(text) as Partial<DataForSeoRequestCheckpoint>;
    if (
      value.schemaVersion !== 1 ||
      value.asset !== expected.asset ||
      value.report !== expected.report ||
      value.reportDate !== expected.reportDate ||
      !value.page ||
      typeof value.page !== 'object' ||
      !Number.isFinite(value.providerRows) ||
      !Number.isFinite(value.costUsd) ||
      value.taskError === undefined
    ) {
      throw new Error('checkpoint shape does not match its key');
    }
    return { checkpoint: value as DataForSeoRequestCheckpoint, etag };
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'dataforseo_checkpoint_ignored',
        key,
        reason: error instanceof Error ? error.message : String(error),
      }),
    );
    return { checkpoint: null, etag };
  }
}

/** The stored reason plus what the run already did about it; silent when
 * nothing was retried. */
function retriedFailure(error: SignalError, retries: number): SignalError {
  if (retries < 1) return error;
  return new SignalError(
    error.code,
    `${error.message} Gave up after ${retries + 1} attempts.`,
  );
}

function dataForSeoBudgetExhausted(capUsd: number, keepUsd = 0): SignalError {
  return new SignalError('budget_exhausted', `DataForSEO paused before the portfolio ${capUsd.toFixed(2)} USD monthly data cap.${
    keepUsd > 0 ? ` ${keepUsd.toFixed(2)} USD of it is kept for this week's missing reports and this month's later rankings.` : ''}`);
}

/** Whether a request's last day has passed in the workspace's time zone. */
function termEnded(budget: RetryBudget, until: string | undefined): boolean {
  return until !== undefined && until < dateInTimeZone(budget.requestClock(), budget.osTimeZone);
}

/** One provider call, repeated while the failure is about the call rather than
 * what we asked for. `budget` is shared by every request in the family, so the
 * ceiling is per family, except for a panel search the provider failed on its
 * own ({@link failedOnItsOwn}). Once the retries are gone a transient response
 * is interpreted as the final response. Null when the request's `until` has
 * passed: it is asked before every attempt, so an ended term is never bought. */
async function callProvider(
  spec: ReportSpec,
  /** The planned request's body only; the envelope's other fields are not the
   * provider's business. */
  requestBody: Record<string, unknown>,
  asset: string,
  requestKey: string,
  authorization: string,
  egress: EgressLane,
  budget: RetryBudget,
  until?: string,
  /** The search's identity, for a search bought either way: neither way buys
   * what the other one did. `queue` hands it in instead of asking for its answer. */
  search?: { identity: string; queue: boolean },
): Promise<{ body: unknown; parsed: ParsedProviderResponse; attempts: number; costUsd: number } | null> {
  const queue = search?.queue === true;
  const path = queue ? DATAFORSEO_QUEUE_PATHS.handIn : spec.path;
  const reserveUsd = spec.callUsd?.(queue) ?? MAX_REPORT_COST_USD;
  // A search in the queue is looked up before it is sent again, on every profile.
  const fenceUnsettled = budget.fenceUnsettled || queue;
  let costUsd = 0;
  let attempts = 0;
  budget.requestLost = false;
  for (;;) {
    budget.signal?.throwIfAborted();
    if (termEnded(budget, until)) return null;
    if (budget.collection && (budget.requestClock() >= budget.collection.stopAtMs || budget.sent.lost >= PART_LOST_LIMIT)) throw new PartOver();
    // A part gives way only after a call of its own, so the collection always moves on.
    if (budget.sent.calls > 0 && await budget.collection?.personWaiting?.()) throw new PartOver();
    const reservation = await reserveDataForSeo(budget.store, { asset, requestKey, reserveUsd, capUsd: budget.monthlyCapUsd,
      requestClock: budget.requestClock, fenceUnsettled, requireSavedCap: budget.fenceUnsettled,
      approvedCredential: budget.approvedCredential,
      ...(search ? { sameSearchKeys: queue ? [search.identity] : queueRequestKeys(search.identity) } : {}) });
    if (reservation.kind !== 'reserved') {
      if (reservation.kind === 'budget_exhausted') throw dataForSeoBudgetExhausted(budget.monthlyCapUsd);
      if (reservation.kind === 'dataforseo_uncertain') budget.costUnconfirmed = true;
      budget.requestLost = reservation.kind !== APPROVAL_CHANGED;
      const message = reservation.kind === 'dataforseo_uncertain' ? 'DataForSEO may have already billed this request.'
        : reservation.kind === 'dataforseo_already_purchased' ? 'DataForSEO already returned a paid result for this request.'
          : 'Review the stored DataForSEO connection and renew its paid scheduling approval.';
      throw new SignalError(reservation.kind, message);
    }
    try {
      await budget.authorizePurchase?.();
      budget.lane.renew();
      budget.signal?.throwIfAborted();
    } catch (error) {
      await settleDataForSeo(budget.store, reservation.attemptId, 0);
      throw error;
    }
    // A reservation committed at midnight can cross the month before any I/O.
    if (meteredSpendSince(new Date(reservation.reservedAtMs)) !== meteredSpendSince(new Date(budget.requestClock()))) {
      await settleDataForSeo(budget.store, reservation.attemptId, 0);
      continue;
    }
    // The reservation and the purchase grant can take the clock past midnight.
    if (termEnded(budget, until)) {
      await settleDataForSeo(budget.store, reservation.attemptId, 0);
      return null;
    }
    attempts += 1;
    budget.sent.calls += 1;
    let answer: { status: number; body: unknown; askedForMs: number | null };
    try {
      const response = await egress.transport.fetch(`${API_BASE}${path}`, {
        method: 'POST',
        headers: {
          authorization,
          'content-type': 'application/json',
        },
        body: JSON.stringify([queue ? { ...requestBody, tag: queueTag(asset, reservation.attemptId) } : requestBody]),
        redirect: 'manual',
        signal: AbortSignal.any([AbortSignal.timeout(dataForSeoPaidTimeoutMs(path)), ...(budget.signal ? [budget.signal] : [])]),
      });
      // Read before the body, because a 429 that is about to be dropped for
      // being too far away still has to say how far away it was.
      const askedForMs = retryAfterWaitMs(
        response.status === 429 ? response.headers.get('retry-after') : null,
        Date.now(),
      );
      const body = await boundedResponseJson(response, 'DataForSEO', RESPONSE_BYTE_LIMIT).catch((error: unknown) => {
        // A gateway's own error page is no JSON. The status says what happened.
        throw !response.ok && error instanceof SignalError
          ? new SignalError(`dataforseo_http_${response.status}`, `DataForSEO ${spec.name} returned HTTP ${response.status}.`) : error;
      });
      answer = { status: response.status, body, askedForMs };
    } catch (error) {
      budget.costUnconfirmed = true;
      // Ask the gate before spending a retry: on a dead uplink a second call
      // hits the same wall, and the family must stay due.
      const delayMs =
        !fenceUnsettled && !budget.oneTry && !budget.signal?.aborted && isTransientTransport(error)
          && !(await egressExplains(egress.gate, egress.transport, error))
          ? await nextRetryDelay(budget, budget.used, reserveUsd)
          : null;
      if (delayMs === null) {
        Object.assign(error as object, { attempts });
        budget.requestLost = true;
        budget.sent.lost += 1;
        throw error;
      }
      budget.used += 1;
      budget.retries += 1;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      continue;
    }
    let parsed: ParsedProviderResponse | SignalError;
    const created = queue && createdTaskId(answer.body) !== null;
    try {
      parsed = created ? { providerRows: 0, taskError: null }
        : parseProviderResponse(answer.status, answer.body, spec.name, spec.independentRequests === true);
    } catch (error) { parsed = normalizeSignalError(error, `DataForSEO ${spec.name} request failed.`); }
    const answered = dataForSeoProviderStatus(answer.body);
    const providerStatus = created ? 'completed' : queue && answered === 'completed' ? 'ambiguous' : answered;
    const billed = billedDataForSeoCost(answer.body);
    if (billed !== null && providerStatus !== 'ambiguous') {
      await settleDataForSeo(budget.store, reservation.attemptId, billed, providerStatus === 'completed');
      costUsd += billed;
      budget.confirmedUsd += billed;
    } else {
      budget.costUnconfirmed = true;
      if (fenceUnsettled) {
        budget.requestLost = true;
        budget.sent.lost += 1;
        throw new SignalError('dataforseo_uncertain', providerStatus === 'ambiguous'
          ? 'DataForSEO did not confirm whether this request completed.'
          : 'DataForSEO did not confirm this request’s cost.');
      }
    }
    const transient = providerStatus !== 'completed' && isTransientResponse(answer.status, answer.body);
    const ownRetries = transient && spec.independentRequests === true && failedOnItsOwn(answer.body) && budget.sent.lost < PART_LOST_LIMIT;
    const delayMs = transient && !(budget.oneTry && billed !== 0) ? await nextRetryDelay(budget, ownRetries ? attempts - 1 : budget.used, reserveUsd, answer.askedForMs) : null;
    if (delayMs === null) {
      if (parsed instanceof SignalError) {
        budget.requestLost = transient;
        if (transient) budget.sent.lost += 1;
        throw providerStatus === 'completed' ? new RefusedAnswer(parsed, answer.body) : parsed;
      }
      if (ownRetries) budget.sent.lost += 1;
      return { body: answer.body, parsed, attempts, costUsd };
    }
    if (!ownRetries) budget.used += 1;
    budget.retries += 1;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}

/** What it takes to ask DataForSEO's queue, which is free. Without a login nothing is asked. */
interface QueueAccess {
  authorization: string | null;
  egress: EgressLane;
  budget: Pick<RetryBudget, 'collection' | 'queue' | 'signal' | 'requestClock' | 'sent' | 'lane'>;
}

/** Asks the queue about one search. `reached` turns false when DataForSEO did not say how the
 * search stands: a later run can then still get its answer. */
function queueAsker({ authorization, egress, budget }: QueueAccess) {
  const asker = {
    reached: true,
    ask: async (path: string, question?: Record<string, unknown>): Promise<{ status: number; body: unknown } | null> => {
      const before = asker.reached;
      asker.reached = false;
      const answer = authorization === null ? null : await askQueue(path, question, authorization, egress, budget);
      asker.reached = before && answer?.status === 200 && envelopeStatusOf(answer.body) === 20000
        && (path !== DATAFORSEO_QUEUE_PATHS.accepted || taskStatusOf(answer.body) === 20000);
      return answer;
    },
  };
  return asker;
}

/** One free call about the queue. Null when no answer came: the search keeps its
 * place, and a later pass asks again. */
async function askQueue(path: string, question: Record<string, unknown> | undefined, authorization: string,
  egress: EgressLane, budget: QueueAccess['budget']): Promise<{ status: number; body: unknown } | null> {
  const { collection, queue: pass } = budget;
  budget.signal?.throwIfAborted();
  if (pass && (pass.lost ?? 0) >= PART_LOST_LIMIT) return null;
  if (collection && !collection.closing) {
    if (budget.requestClock() >= collection.stopAtMs) throw new PartOver();
    if (budget.sent.calls > 0 && await collection.personWaiting?.()) throw new PartOver();
  }
  budget.lane.renew();
  budget.sent.calls += 1;
  try {
    const response = await egress.transport.fetch(`${API_BASE}${path}`, {
      method: question ? 'POST' : 'GET',
      headers: { authorization, ...(question ? { 'content-type': 'application/json' } : {}) },
      ...(question ? { body: JSON.stringify([question]) } : {}),
      redirect: 'manual',
      signal: AbortSignal.any([AbortSignal.timeout(DATAFORSEO_QUEUE_TIMEOUT_MS), ...(budget.signal ? [budget.signal] : [])]),
    });
    return { status: response.status, body: await boundedResponseJson(response, 'DataForSEO', RESPONSE_BYTE_LIMIT) };
  } catch (error) {
    if (budget.signal?.aborted) throw error;
    const offline = await egressExplains(egress.gate, egress.transport, error);
    if (pass) pass.lost = offline ? PART_LOST_LIMIT : (pass.lost ?? 0) + 1;
    // A part ends without a connection, and its collection goes on later. Any
    // other run looks again until its last pass, which says that it was offline.
    if (offline && (collection ? !collection.closing : !pass || pass.ending)) throw error;
    return null;
  }
}

function providerErrorCode(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 40000 && value < 60000;
}

/** One live POST submits one task. Provider status establishes whether it
 * completed, even when its result cannot be used locally. */
function dataForSeoProviderStatus(value: unknown): 'completed' | 'failed' | 'ambiguous' {
  const body = asRecord(value);
  const tasks = arrayField(body, 'tasks');
  if (tasks.length > 1 || (body?.tasks != null && !Array.isArray(body.tasks))) return 'ambiguous';
  const task = asRecord(tasks[0]);
  const envelopeStatus = body?.status_code;
  const taskStatus = task?.status_code;
  if (envelopeStatus === 20000 && taskStatus === 20000) return 'completed';
  const failedTask = providerErrorCode(taskStatus) && (task?.result == null || (Array.isArray(task.result) && task.result.length === 0));
  if ((providerErrorCode(envelopeStatus) && tasks.length === 0)
    || (failedTask && (envelopeStatus === 20000 || providerErrorCode(envelopeStatus)))) return 'failed';
  return 'ambiguous';
}

function billedDataForSeoCost(value: unknown): number | null {
  const body = asRecord(value);
  if (!Number.isInteger(body?.status_code)) return null;
  const total = body?.cost;
  const task = asRecord(arrayField(body, 'tasks')[0])?.cost;
  if (total == null) return dataForSeoBillAmount(task);
  const amount = dataForSeoBillAmount(total);
  return task == null || dataForSeoBillAmount(task) === amount ? amount : null;
}

function dataForSeoBillAmount(raw: unknown): number | null {
  if (typeof raw !== 'number' && !(typeof raw === 'string' && raw.trim())) return null;
  const amount = finiteNumber(raw);
  if (amount === null) return null;
  const bill = Number(amount.toFixed(6));
  return bill < 100_000_000 && (amount === 0 || bill > 0) ? bill : null;
}

/** The retry allowance for ONE report family, spent across all its requests. */
interface RetryBudget {
  readonly store: WorkspaceStore;
  /** The wait before each retry, in order; its length is the ceiling. */
  readonly backoffMs: number[];
  readonly monthlyCapUsd: number;
  readonly requestClock: () => number;
  readonly signal?: AbortSignal;
  readonly fenceUnsettled: boolean;
  readonly approvedCredential?: DataForSeoConnectionPin;
  readonly authorizePurchase?: () => Promise<void>;
  readonly lane: LaneHold;
  /** The workspace's time zone, whose calendar an end date is read in. */
  readonly osTimeZone: string;
  readonly collection?: DataForSeoCollection;
  /** Whether a later part or recovery goes on with this report under the same
   * date when this run records nothing for it. */
  readonly comesBack: boolean;
  /** Whether a daily recovery goes on with this report when it is stopped. */
  readonly finishedLater: boolean;
  /** What this report leaves free under the cap, beside its own price. */
  readonly keepUsd: number;
  /** Whether a daily recovery goes on with a report that could not be stored. It then keeps to the
   * searches that the report was begun with. */
  readonly unstored: boolean;
  /** Whether a person asked for this report by name. */
  readonly byPerson: boolean;
  /** Whether a request that DataForSEO charged for without an answer, or may have,
   * is left to the next daily recovery. */
  oneTry?: boolean;
  /** Whether the report may have been paid for already: the storage could not be
   * read when that was looked up. Nothing is then asked for. */
  readonly maybePaid: boolean;
  /** Set when what was saved for the report could not be read. */
  unread: boolean;
  confirmedUsd: number;
  costUnconfirmed: boolean;
  /** The last request ended with no answer, for a reason of its own rather than
   * the account's, the budget's or this server's. */
  requestLost: boolean;
  /** Shared by every report of the run. Counts the requests it sent, and those
   * it lost itself, not those an earlier run lost. */
  readonly sent: { calls: number; lost: number };
  /** The connection went down during this report of a collection. */
  offline: boolean;
  /** Retries already spent from the family's allowance. */
  used: number;
  /** Every retry this report made, a search's own among them. */
  retries: number;
  /** Set when this run asks for the tracked panel through the queue: what this
   * pass over it knows. */
  readonly queue?: QueuePass;
  /** When a run that uses the queue began, the same in every pass. */
  readonly queueStartedAtMs?: number;
}

/** The wait before the next retry, or null when there must not be one. `spent`
 * is how many the allowance it draws on has already given. Each
 * retry checks just that call's reserve. Earlier attempts are in live spend.
 * `askedForMs` (a 429's `Retry-After`) outranks the ladder up to
 * `RETRY_AFTER_CAP_MS`, past which there is no retry; the ladder stays the
 * floor so `Retry-After: 0` cannot become a hot loop. */
async function nextRetryDelay(
  budget: RetryBudget,
  spent: number,
  reserveUsd: number,
  askedForMs: number | null = null,
): Promise<number | null> {
  if (spent >= budget.backoffMs.length) return null;
  if (!await canReserveDataForSeo(budget.store, budget.requestClock(), reserveUsd, budget.monthlyCapUsd, budget.fenceUnsettled)) return null;
  const ladderMs = budget.backoffMs[spent]!;
  if (askedForMs === null) return ladderMs;
  if (askedForMs > RETRY_AFTER_CAP_MS) return null;
  return Math.max(ladderMs, askedForMs);
}

/** The provider's `Retry-After` in milliseconds, or null when absent or
 * unreadable: an unreadable hint must not cancel a retry the ladder would have
 * made. A date in the past is a wait of zero. */
export function retryAfterWaitMs(
  header: string | null,
  nowMs: number,
): number | null {
  if (header === null) return null;
  const text = header.trim();
  if (text === '') return null;
  if (/^\d+$/.test(text)) {
    const seconds = Number(text);
    return Number.isFinite(seconds) ? seconds * 1000 : null;
  }
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, at - nowMs);
}

/** A call that produced no response at all: a dropped connection or our own
 * timeout. A SignalError here is about an answer that did come back and could
 * not be read, and that may have been billed. */
function isTransientTransport(error: unknown): boolean {
  return !(error instanceof SignalError) && error instanceof Error;
}

interface ParsedProviderResponse {
  providerRows: number;
  rankedKeywordsTruncated?: boolean;
  /** Set instead of thrown when the caller retains independent requests. */
  taskError: SignalError | null;
}

/**
 * Transport and root-status problems always throw — the call itself is broken.
 * A task the provider accepted but could not answer is a fact about one request:
 * `retainTaskFailure` returns it so a multi-request family keeps the responses
 * it did get, and the caller decides whether losing all of them is an error.
 */
function parseProviderResponse(
  httpStatus: number,
  body: unknown,
  report: string,
  retainTaskFailure = false,
): ParsedProviderResponse {
  const root = asRecord(body);
  if (httpStatus < 200 || httpStatus >= 300) {
    throw new SignalError(
      `dataforseo_http_${httpStatus}`,
      providerFailureMessage(
        root,
        `DataForSEO ${report} returned HTTP ${httpStatus}.`,
      ),
    );
  }
  const statusCode = finiteNumber(root?.status_code);
  if (statusCode !== 20000) {
    throw new SignalError(
      `dataforseo_${statusCode ?? 'invalid_response'}`,
      providerFailureMessage(
        root,
        `DataForSEO ${report} returned an unsuccessful response.`,
      ),
    );
  }
  const task = asRecord(arrayField(root, 'tasks')[0]);
  const taskStatus = finiteNumber(task?.status_code);
  const failed = (error: SignalError): ParsedProviderResponse => {
    if (!retainTaskFailure) throw error;
    return { providerRows: 0, taskError: error };
  };
  if (taskStatus !== 20000) {
    return failed(
      new SignalError(
        `dataforseo_task_${taskStatus ?? 'invalid_response'}`,
        failureText(stringField(task, 'status_message')) ??
          `DataForSEO ${report} returned no successful task.`,
      ),
    );
  }
  const results = arrayField(task, 'result');
  const result = asRecord(results[0]);
  if (!result) {
    // The provider accepted the task, billed it, and reported that it holds
    // nothing for this target: an answer, not a broken response. Archived as a
    // zero-row collection so the verbatim body is stored.
    if (providerAnsweredEmpty(task, results)) {
      return {
        providerRows: 0,
        taskError: null,
      };
    }
    // Anything else is a response we could not read; the row is all a later
    // reader will have.
    return failed(
      new SignalError(
        'dataforseo_invalid_response',
        `DataForSEO ${report} returned a task with no readable result ` +
          `(result_count ${finiteNumber(task?.result_count) ?? 'absent'}, ` +
          `result items ${results.length}).`,
      ),
    );
  }
  const declaredItems = finiteNumber(result.items_count);
  const nestedItems = arrayField(result, 'items').length;
  if (report === 'ranked-keywords') {
    const total = result.total_count;
    const validTotal = total === undefined
      || (typeof total === 'number' && Number.isSafeInteger(total) && nestedItems === Math.min(total, RANKED_KEYWORD_LIMIT));
    const validItems = Array.isArray(result.items) || (result.items === null && result.items_count === 0);
    if (!validItems || result.items_count !== nestedItems || nestedItems > RANKED_KEYWORD_LIMIT || !validTotal) {
      const count = (value: unknown) => typeof value === 'number' ? String(value) : value === undefined ? 'absent' : 'not a number';
      return failed(new SignalError('dataforseo_invalid_response', 'DataForSEO ranked-keyword counts disagree with the returned rows '
        + `(${validItems ? nestedItems : 'no list of'} rows, items_count ${count(result.items_count)}, total_count ${count(total)}).`));
    }
    return {
      providerRows: nestedItems,
      taskError: null,
      rankedKeywordsTruncated: typeof total === 'number' ? total > nestedItems : nestedItems === RANKED_KEYWORD_LIMIT,
    };
  }
  return {
    providerRows: Math.max(1, declaredItems ?? nestedItems),
    taskError: null,
  };
}

/** Empty means the `result` array is empty and the task's `result_count`
 * agrees or is absent. A response that contradicts itself stays a failure:
 * storing it as empty would turn "could not read" into "nothing". */
function providerAnsweredEmpty(
  task: Record<string, unknown> | null,
  results: unknown[],
): boolean {
  if (results.length !== 0) return false;
  const declared = finiteNumber(task?.result_count);
  return declared === null || declared === 0;
}

/** The provider's words for a part that WORKED, said at every level that
 * succeeded, so none can be a failure's reason. Compared without trailing
 * punctuation or case. */
const PROVIDER_SUCCESS_PHRASES = new Set([
  'ok',
  'success',
  'successful',
  'task created',
  'task handed',
]);

/** A provider message only if it can be a failure's reason; otherwise null so
 * the caller states the failure in its own words. */
function failureText(message: string | null): string | null {
  if (message === null) return null;
  const normalized = message.trim().replace(/[.!]+$/, '').toLowerCase();
  return PROVIDER_SUCCESS_PHRASES.has(normalized) ? null : message;
}

/** The message from the part that actually failed: the envelope's only when
 * the envelope failed, else the first failing task's, else the fallback. A
 * 20000 "Ok." envelope routinely wraps a failed task. */
function providerFailureMessage(
  root: Record<string, unknown> | null,
  fallback: string,
): string {
  if (finiteNumber(root?.status_code) !== 20000) {
    const envelope = failureText(stringField(root, 'status_message'));
    if (envelope) return envelope;
  }
  for (const entry of arrayField(root, 'tasks')) {
    const task = asRecord(entry);
    if (finiteNumber(task?.status_code) === 20000) continue;
    const message = failureText(stringField(task, 'status_message'));
    if (message) return message;
  }
  return fallback;
}

function basicAuthorization(login: string, password: string): string {
  const bytes = new TextEncoder().encode(`${login}:${password}`);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `Basic ${btoa(binary)}`;
}

function finiteNumber(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function dumpResult(outcomes: DataForSeoDumpOutcome[], egress?: EgressRunOutcome): DataForSeoDumpsResult {
  return {
    attempted: outcomes.length,
    succeeded: outcomes.filter((outcome) => outcome.status === 'success').length,
    unchanged: outcomes.filter((outcome) => outcome.status === 'unchanged').length,
    failed: outcomes.filter((outcome) => outcome.status === 'error').length,
    costUsd: outcomes.reduce((sum, outcome) => sum + outcome.costUsd, 0),
    outcomes,
    ...(egress ? { egress } : {}),
  };
}

function finish(
  outcomes: DataForSeoDumpOutcome[],
  scope: DataForSeoCollectScope | null = null,
  skippedFresh: SkippedFreshReport[] = [],
  configSources?: ConfigSourceMap,
  creditRefreshed = false,
  egress?: EgressRunOutcome,
  recovery = false,
  unfinished = 0,
): DataForSeoDumpsResult {
  const result = dumpResult(outcomes, egress);
  const measured = outcomes.filter((outcome) => !outcome.egressDown);
  console.log(
    JSON.stringify({
      event: 'dataforseo_dumps_complete',
      attempted: result.attempted,
      succeeded: result.succeeded,
      unchanged: result.unchanged,
      failed: result.failed,
      costUsd: Number(result.costUsd.toFixed(6)),
      // Per file: `store` when the run read the document an operator saved,
      // `file` when it read the compiled copy. Never a tracked query itself.
      ...configSourceLine(configSources, [
        'config/integrations.json',
        'config/serp-panel.json',
      ]),
      skippedFresh,
      // The word and never the figure: a balance does not belong in a log file.
      accountCredit: creditRefreshed ? 'refreshed' : 'not refreshed',
      // DataForSEO's failures only: a family the dead uplink swallowed is
      // counted in `failed` and `unmeasured`, never listed as the provider's.
      errors: measured
        .filter((outcome) => outcome.status === 'error')
        .map(({ asset, report, errorCode }) => ({ asset, report, errorCode })),
      unmeasured: outcomes.length - measured.length,
      // Landed on retry is a fact the manifest row cannot show.
      retried: outcomes
        .filter((outcome) => outcome.retries > 0)
        .map(({ asset, report, status, retries }) => ({
          asset,
          report,
          status,
          retries,
        })),
      // Present only on an on-demand run; the $0.07 and $1.60 lines must not look alike.
      ...(scope ? { scope: { asset: scope.asset, families: scope.families ?? null } } : {}),
      ...(recovery ? { recovery: true } : {}),
      // Present only when a later part goes on with the rest.
      ...(unfinished > 0 ? { unfinished } : {}),
    }),
  );
  return result;
}
