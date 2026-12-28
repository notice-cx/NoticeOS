import { TEMPO_MPP_SETTINGS_PATH, type TempoMppSetup } from '@noticeos/contract/tempo-mpp';
import { MIN_LOCAL_MODEL_OUTPUT_TOKENS, MAX_LOCAL_MODEL_OUTPUT_TOKENS } from '@noticeos/contract/local-model-settings';
import type { PortfolioBriefRead } from '@noticeos/contract/portfolio-brief';
import type { AlertDailyPayload } from "@shared/alert-daily";
import { demoFetch } from './demo-visit';
import { CLOUDFLARE_D1_PATH, D1_FAILURE_LABELS, type D1Selection, type D1Status, type D1Receipt } from '@noticeos/contract/cloudflare-d1';
import { BING_AI_EXPORTS_PATH, bingAiExportTooLarge, type BingAiExportBatch, type BingAiExportRebuilds, type BingAiExportResult, type BingAiExportsHeld } from '@noticeos/contract/bing-ai-export-files';
import type { TaskCard } from '@noticeos/contract/task-card';
import type { TaskChangeClass } from '@noticeos/contract/task-change-class';
import { responseJson } from './response-value';
import { decodeWallMoney, decodeAssetMoney, decodeFinancials, bankingValue } from './money-response';
import { DEMO_PRESENTATION_PATH, decodeDemoPresentation, type DemoPresentation } from '@shared/demo-presentation';
import { fetchMembershipsRequest, manageMembershipRequest } from './membership-client';
import { disconnectAgentRequest, fetchConnectedAgentsRequest } from './agent-access';
import type { AgentWorkPause, AgentWorkResponse, RunAction, RunControlView } from '@shared/agent-runs';
import { ANALYSIS_WORKFLOWS_PATH, type AnalysisAssignment, type AnalysisAssignmentProject, type AnalysisWorkflow, type AnalysisRun, type AnalysisResult, type AnalysisWorkflowResponse, type AnalysisWorkflowsResponse, type CreateAnalysisWorkflow } from '@shared/analysis-workflows';
import { PERSONAL_PROFILE_PATH, type PersonalProfile } from '../../../../scripts/identity-protocol.mjs';
import {
  ALERT_HISTORY_PAGE,
  type AlertHistoryPayload,
  type AlertHistoryQuery,
  alertHistoryQueryString,
} from "@shared/alert-history";
import type { InstallationFacts } from '@shared/installation';
import type { AlertRuleStatsPayload } from "@shared/alert-rules";
import type {
  AssetStatusValue,
  FileJsonInsertOp,
  FileJsonSetOp,
  FileOp,
  JsonValue,
  StoreColumn,
} from "@shared/changeset";
import type { FinancialsPayload } from "@shared/financials";
import { ASSET_STATUS } from "@shared/changeset";
import {
  INTEGRATION_HEALTH_LABELS,
  integrationHealthOverflowOf,
} from "@noticeos/contract/integration-health";
import {
  CONNECTION_COUNT_KEYS,
  type ConnectionCountsHistory,
  type IntegrationHealthResponse,
} from "@shared/connection-status";
import type { CalendarUpcoming } from "@noticeos/contract/calendar-upcoming";
import { GA4_PULSE_MINUTES, type Ga4RealtimePayload } from "@noticeos/contract/ga4-realtime";
import { ASSET_ID_MAX, CONFIG_ASSET_KEY_RE } from "@noticeos/contract/configuration";
import { SITE_COVER_BYTE_LIMIT, SITE_COVER_ID, type SiteIconsReadResult } from "@noticeos/contract/site-icons";
import { VIEW_PREFERENCE_PATH, parseViewChoice, type ViewChoice } from "@shared/views";
import type {
  AnnotationKind,
  DecisionKind,
  DecisionStatus,
} from "@shared/asset-detail";
import type { AssetDetailResponse, AssetDetailView } from "@shared/asset-detail-views";
import type { DelegationWrite, ProductDelegation } from "@noticeos/contract/delegation";
import type { GoalWrite, WorkspaceGoal } from "@shared/product-goal";
import type { PlanChange, TaskNext, WeeklyPlan } from "@shared/weekly-plan";
import type { SourceMatches, SourceMatchWrite } from "@shared/source-match";
import type { RecoveryWrite, ReleaseRecoveryView } from "@shared/release-recovery";
import type { FirstCheckHandoff, FirstCheckWrite } from "@shared/first-check";
import type {
  CollectNowResult,
  ConnectVerdict,
  DiscoverModelProviderResult,
  RuleBacktest,
  RuleBacktestInput,
  WatchQueryHistory,
  MediavineResult,
  MediavineStatus,
  RevenueHolidayCalendar,
} from "@noticeos/contract";
import {
  ENV_IMPORT_PATH,
  type EnvImportAvailability,
  type EnvImportResult,
} from "@shared/env-import";
import { integrationLabel, type IntegrationsMatrix } from "@shared/integrations";
import type {
  CredentialProbe,
  GooglePropertyDiscovery,
  IntegrationCredentialsPayload,
} from "@shared/integrations-page";
import { type GoogleOAuthProvider, ADSENSE_OAUTH_START_PATH, GOOGLE_PROPERTIES_PATH, GOOGLE_OAUTH_START_PATH, GOOGLE_OAUTH_AUTHORIZE_URL, googleOAuthRedirectUri } from "@noticeos/contract/google-oauth";
import { setReportReturnParams, type ReportReturn } from '@noticeos/contract/report-return';
import type { SettingsPayload } from "@shared/settings";
import type { SitesPayload } from "@shared/site-discovery";
import { SITE_NAME_PATH } from "@shared/site-name";
import type { TunedSetting } from "@shared/tune";
import type { WallPayload } from "@shared/wall";
import type { WallFeedPayload } from "@shared/wall-feed";
import type { WorkPayload } from "@shared/work";
import type { WorkflowsPayload } from "@shared/workflows";
import type { TaskSourcePayload } from "@shared/task-source";
import {
  READ_ONLY_DEPLOYMENT,
  TASK_SERVICE_APP_PATH,
  TASK_SERVICE_STATUS_PATH,
  type LiveTaskDetail,
  type LiveTasksPayload,
  type TaskCreated,
  type TasksCapabilities,
  type TaskProject,
  type TaskServiceStatus,
} from "@shared/tasks";

/** The single read the Wall makes. The Worker always returns a fully-formed
 * payload (every band has a designed empty state), so callers never branch on
 * missing sections — only on the query's loading/error state. */
async function fetchWallRequest(fetch: ApiTransport, signal?: AbortSignal): Promise<WallPayload> {
  const res = await fetch("/api/wall", {
    signal,
    headers: { accept: "application/json" },
  });
  if (!res.ok) {
    // The status rides the error, so a page whose first read failed can say
    // which (`ReadFailed`).
    throw new ApiError(`GET /api/wall failed: ${res.status}`, res.status);
  }
  return decodeWallMoney(await responseJson(res, 'Portfolio money'));
}

async function fetchPortfolioBriefRequest(fetch: ApiTransport, signal?: AbortSignal): Promise<PortfolioBriefRead> {
  const res = await fetch('/api/portfolio-brief', { signal, headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`GET /api/portfolio-brief failed: ${res.status}`);
  return await responseJson(res, 'Executive briefing') as PortfolioBriefRead;
}

/** The Wall's live feed: its own 30-second read, apart from `/api/wall`, so a
 * slow union never delays the rest of the TV. */
async function fetchWallFeedRequest(fetch: ApiTransport, signal?: AbortSignal): Promise<WallFeedPayload> {
  const res = await fetch("/api/wall/feed", { signal, headers: { accept: "application/json" } });
  if (!res.ok) throw new ApiError(`GET /api/wall/feed failed: ${res.status}`, res.status);
  return (await res.json()) as WallFeedPayload;
}

/** On-demand GA4 realtime snapshot. The Tower Worker proxies a private ingest
 * Service Binding, so this browser call never sees a Google credential. */
const healthInstant = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value));
/** The strip's daily record, or nothing when it is absent or malformed — a
 * history the page cannot read is a gap, never a reason to lose the read. */
function countsHistoryOf(value: unknown): ConnectionCountsHistory | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { days, series } = value as { days?: unknown; series?: unknown };
  if (!(typeof days === 'number' && Number.isInteger(days) && days >= 0) || !series || typeof series !== 'object') return undefined;
  const points = (list: unknown) => Array.isArray(list) && list.every((point) => point && typeof point === 'object'
    && typeof (point as { t?: unknown }).t === 'string' && typeof (point as { v?: unknown }).v === 'number');
  return CONNECTION_COUNT_KEYS.every((key) => points((series as Record<string, unknown>)[key])) ? value as ConnectionCountsHistory : undefined;
}
async function fetchIntegrationHealthRequest(fetch: ApiTransport, signal?: AbortSignal): Promise<IntegrationHealthResponse> {
  const res = await fetch('/api/integrations/health', { signal, headers: { accept: 'application/json' } });
  if (!res.ok) throw new ApiError('Integration health could not be refreshed', res.status);
  const data: unknown = await res.json();
  if (!data || typeof data !== 'object' || !('generatedAt' in data) || !healthInstant(data.generatedAt) || !('available' in data) || typeof data.available !== 'boolean'
    || !('items' in data) || !Array.isArray(data.items) || !('events' in data) || !Array.isArray(data.events)
    || !data.items.every((item: unknown) => item && typeof item === 'object' && 'state' in item && typeof item.state === 'string' && Object.hasOwn(INTEGRATION_HEALTH_LABELS, item.state)
      && ['id', 'provider', 'capability', 'label', 'action', 'coverage'].every(key => key in item && typeof (item as Record<string, unknown>)[key] === 'string')
      && ['asset', 'detail', 'code', 'report'].every(key => key in item && ((item as Record<string, unknown>)[key] === null || typeof (item as Record<string, unknown>)[key] === 'string'))
      // A report's day is a calendar day or nothing.
      && 'reportDate' in item && (item.reportDate === null || typeof item.reportDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.reportDate))
      && (!('overflow' in item) || integrationHealthOverflowOf(item.overflow) !== null)
      && ['lastAttemptAt', 'lastSuccessAt', 'nextAttemptAt'].every(key => key in item && ((item as Record<string, unknown>)[key] === null || healthInstant((item as Record<string, unknown>)[key])))
      && 'coverage' in item && ['monitored', 'setup', 'gap'].includes(String(item.coverage))
      && 'failure' in item && (item.failure === null || typeof item.failure === 'string' && ['access', 'rate-limit', 'budget', 'network', 'provider', 'invalid-report', 'incomplete-report', 'configuration', 'monitoring'].includes(item.failure)))
    || !data.events.every((event: unknown) => event && typeof event === 'object' && ['id', 'itemId', 'provider', 'label'].every(key => key in event && typeof (event as Record<string, unknown>)[key] === 'string')
      && 'asset' in event && (event.asset === null || typeof event.asset === 'string') && 'at' in event && healthInstant(event.at) && 'kind' in event && typeof event.kind === 'string' && ['failed', 'changed', 'recovered'].includes(event.kind)))
    throw new Error('Integration health returned an invalid response');
  const { countsHistory, ...read } = data as IntegrationHealthResponse;
  const history = countsHistoryOf(countsHistory);
  return history ? { ...read, countsHistory: history } : read;
}

async function fetchGa4RealtimeRequest(fetch: ApiTransport,
  signal?: AbortSignal,
): Promise<Ga4RealtimePayload> {
  const res = await fetch("/api/ga4/realtime", {
    signal,
    headers: { accept: "application/json" },
  });
  if (!res.ok) {
    // Release the unread error stream before rejecting the poll. Keep the HTTP
    // failure even if the transport has already aborted during cancellation.
    await res.body?.cancel().catch(() => {});
    throw new Error(`GET /api/ga4/realtime failed: ${res.status}`);
  }
  const payload: unknown = await res.json();
  if (!isGa4RealtimePayload(payload)) {
    throw new Error("GET /api/ga4/realtime returned an invalid payload");
  }
  return payload;
}

/** The Wall's next-meetings snapshot. Like the realtime read, the Tower Worker
 * proxies a private ingest Service Binding, so this browser call never sees a
 * calendar feed URL. */
export class CalendarUpcomingReadError extends Error {
  constructor(message: string, readonly retryAt?: number, readonly consecutiveFailures = 0, readonly refused = false) { super(message); }
}

async function fetchCalendarUpcomingRequest(fetch: ApiTransport,
  signal?: AbortSignal,
): Promise<CalendarUpcoming> {
  const res = await fetch("/api/calendar/upcoming", {
    signal,
    headers: { accept: "application/json" },
  });
  if (!res.ok) {
    const hint = res.headers.get("retry-after");
    const retryAt = hint === null ? undefined : /^\d+$/.test(hint)
      ? Date.now() + Number(hint) * 1_000 : Date.parse(hint);
    throw new CalendarUpcomingReadError(`GET /api/calendar/upcoming failed: ${res.status}`,
      retryAt !== undefined && Number.isFinite(retryAt) ? retryAt : undefined, 0, res.status === 401 || res.status === 403);
  }
  const payload: unknown = await res.json();
  if (!isCalendarUpcoming(payload)) {
    throw new Error("GET /api/calendar/upcoming returned an invalid payload");
  }
  return payload;
}

/** Validated rather than cast: the panel renders nothing when no feed is
 * configured, so a malformed payload that lost `feedsConfigured` must fail
 * here instead of reading as "set up and clear". */
export function isCalendarUpcoming(value: unknown): value is CalendarUpcoming {
  if (
    !isRecord(value) ||
    !isIso(value.fetchedAt) ||
    !nonNegativeInteger(value.feedsConfigured) ||
    !nonNegativeInteger(value.feedsOk) ||
    value.feedsOk > value.feedsConfigured ||
    !Array.isArray(value.calendars) ||
    !Array.isArray(value.meetings)
  ) {
    return false;
  }
  // Feed order decides identity hues, so the list has to arrive as a list; a
  // pinned color stays a free-form CSS string. `status` is a closed set: the
  // panel turns each value into a different instruction, so an unrecognized
  // one is refused here rather than silently reading as healthy.
  if (
    !value.calendars.every(
      (feed) =>
        isRecord(feed) &&
        typeof feed.id === "string" &&
        (feed.color === null || typeof feed.color === "string") &&
        (feed.status === "ok" ||
          feed.status === "unreachable" ||
          feed.status === "misconfigured"),
    )
  ) {
    return false;
  }
  return value.meetings.every(
    (meeting) =>
      isRecord(meeting) &&
      typeof meeting.calendar === "string" &&
      typeof meeting.title === "string" &&
      isIso(meeting.startsAt) &&
      isIso(meeting.endsAt) &&
      typeof meeting.allDay === "boolean" &&
      (meeting.location === null || typeof meeting.location === "string"),
  );
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

export function isGa4RealtimePayload(value: unknown): value is Ga4RealtimePayload {
  if (!isRecord(value) || !isIso(value.generatedAt) || !Array.isArray(value.assets)) {
    return false;
  }
  return value.assets.every(
    (asset) =>
      isRecord(asset) &&
      typeof asset.asset === "string" &&
      (asset.status === "success" || asset.status === "error") &&
      nullableNonNegativeInteger(asset.activeUsers5m) &&
      nullableNonNegativeInteger(asset.activeUsers30m) &&
      validMinuteBuckets(asset.activeUsersByMinute) &&
      validRealtimeDay(asset.realtimeDay) &&
      (asset.status === "success" || asset.realtimeDay === undefined) &&
      (asset.status === "success" || asset.activeUsersByMinute == null) &&
      validHourlyActiveUsers(asset.hourlyActiveUsers) &&
      isIso(asset.observedAt) &&
      (asset.nextAttemptAt === undefined || isIso(asset.nextAttemptAt)) &&
      (asset.hourlyObservedAt === undefined || isIso(asset.hourlyObservedAt)) &&
      (asset.hourlyNextAttemptAt === undefined || isIso(asset.hourlyNextAttemptAt)) &&
      (asset.rateLimit === undefined || (typeof asset.rateLimit === 'string' && ['daily-tokens', 'daily-requests', 'hourly-tokens', 'project-hourly-tokens', 'concurrency', 'server-errors', 'requests-per-minute', 'requests-per-second', 'unspecified'].includes(asset.rateLimit))) &&
      (asset.hourlyErrorCode === undefined || asset.hourlyErrorCode === null || (typeof asset.hourlyErrorCode === 'string' && asset.hourlyErrorCode.length > 0)) &&
      (asset.errorCode === null || typeof asset.errorCode === "string") &&
      (asset.status === "success"
        ? asset.activeUsers5m !== null &&
          asset.activeUsers30m !== null &&
          (Array.isArray(asset.hourlyActiveUsers) ||
            (asset.hourlyActiveUsers === null && typeof asset.hourlyErrorCode === "string" && asset.hourlyErrorCode.length > 0)) &&
          asset.errorCode === null
        : asset.activeUsers5m === null &&
          asset.activeUsers30m === null &&
          asset.hourlyActiveUsers === null &&
          typeof asset.errorCode === "string"),
  );
}

function validRealtimeDay(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value) || typeof value.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value.date) ||
    typeof value.timeZone !== "string" || !isIso(value.startAt) || !isIso(value.endAt)) return false;
  if (value.comparisonObservedAt !== undefined && !isIso(value.comparisonObservedAt)) return false;
  if (value.comparisonError !== undefined && value.comparisonError !== null && typeof value.comparisonError !== "string") return false;
  const length = (Date.parse(value.endAt) - Date.parse(value.startAt)) / 60_000;
  const counts = (items: unknown) => Array.isArray(items) && items.length === length && items.every(nullableNonNegativeInteger);
  return length >= 1_320 && length <= 1_560 && counts(value.minutes) &&
    (value.sameDayLastWeek === null || counts(value.sameDayLastWeek));
}

/** The minute pulse: thirty buckets, each a count or `null` for a minute the
 * reading did not cover. Absent from an ingest that predates it, and `null`
 * when its read was refused. */
function validMinuteBuckets(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  return Array.isArray(value) && value.length === GA4_PULSE_MINUTES && value.every(nullableNonNegativeInteger);
}

function validHourlyActiveUsers(value: unknown): boolean {
  if (value === null) return true;
  if (!Array.isArray(value) || value.length !== 24) return false;
  return value.every(
    (point, index) =>
      isRecord(point) &&
      point.hour === index &&
      typeof point.hour === "number" &&
      Number.isInteger(point.hour) &&
      point.hour >= 0 &&
      point.hour <= 23 &&
      nullableNonNegativeInteger(point.today) &&
      nullableNonNegativeInteger(point.sameDayLastWeek) &&
      point.sameDayLastWeek !== null,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isIso(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function nullableNonNegativeInteger(value: unknown): boolean {
  return (
    value === null ||
    (typeof value === "number" && Number.isInteger(value) && value >= 0)
  );
}

/** An error carrying the HTTP status, so callers can render a designed 404
 * ("no such asset") state distinctly from a transient failure. `code` is the
 * server's machine code (`expect_mismatch`, `read_only_deployment`, …) when it
 * sent one: a save branches on the code, and shows the message. `field` is the
 * one the server refused (`422 invalid_asset` names it), so a form can put the
 * sentence beside the input the operator has to change instead of at the top of
 * the page as a failure. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null = null,
    readonly field: string | null = null,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export function workspaceReadDenied(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

/**
 * A `?period=` on /financials the ledger cannot answer: a month it holds no
 * rows for, or a value that is not a month at all. It carries `periods[]` off
 * the refusal body so the page can say which months do exist, and it is an
 * `ApiError` so a caller that only cares about the status still reads it as one.
 */
export class FinancialsPeriodError extends ApiError {
  constructor(
    code: "period_not_found" | "period_malformed",
    status: number,
    readonly periods: string[],
    readonly banking?: FinancialsPayload['banking'],
  ) {
    super(code, status, code);
    this.name = "FinancialsPeriodError";
  }
}

/**
 * An `?offset=`/`?limit=` on the alerts archive that is not a whole number of
 * rows. It carries `total` and `limit` off the refusal body so the page can say
 * how much there is to page through.
 */
export class AlertHistoryPageError extends ApiError {
  constructor(
    status: number,
    readonly total: number,
    readonly limit: number,
  ) {
    super("page_malformed", status, "page_malformed");
    this.name = "AlertHistoryPageError";
  }
}

/** The desk-only asset drill-down read. 404 → ApiError(status: 404) so the page
 * can show a designed "unknown asset" state rather than a generic failure.
 * `view` asks for one tab's read; without it, the whole page. */
async function fetchAssetDetailRequest(fetch: ApiTransport,
  id: string,
  signal?: AbortSignal,
  view?: AssetDetailView,
): Promise<AssetDetailResponse> {
  const query = view ? `?view=${encodeURIComponent(view)}` : "";
  const path = `/api/assets/${encodeURIComponent(id)}`;
  const res = await fetch(`${path}${query}`, {
    signal,
    headers: { accept: "application/json" },
  });
  if (!res.ok) {
    throw new ApiError(`GET ${path} failed: ${res.status}`, res.status);
  }
  const payload = decodeAssetMoney(await responseJson(res, 'Product financials'), id, view);
  payload.integrations.lanes = payload.integrations.lanes.map((lane) => ({
    ...lane, catalog: { ...lane.catalog, label: integrationLabel(lane.catalog.id, lane.catalog.label) },
  }));
  return payload;
}

/** Fetch the stored image through this workspace's transport. An img src
 * alone cannot carry its workspace and session headers. */
async function fetchProductCoverRequest(fetch: ApiTransport, asset: string, digest: string, signal?: AbortSignal): Promise<string | null> {
  if (asset.length > ASSET_ID_MAX || !CONFIG_ASSET_KEY_RE.test(asset) || !SITE_COVER_ID.test(digest)) return null;
  const response = await fetch(`/api/assets/${encodeURIComponent(asset)}?cover=${digest}`, { signal, redirect: "error" });
  const mime = response.headers.get("content-type");
  if (response.status !== 200 || !mime || !["image/jpeg", "image/png", "image/webp"].includes(mime) ||
      Number(response.headers.get("content-length")) > SITE_COVER_BYTE_LIMIT) {
    await response.body?.cancel();
    return null;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length || bytes.length > SITE_COVER_BYTE_LIMIT) return null;
  return `data:${mime};base64,${base64Bytes(bytes)}`;
}

/** One exact query's provider-final daily history, loaded only for its composer. */
async function fetchWatchQueryHistoryRequest(fetch: ApiTransport,
  asset: string,
  query: string,
  metric: string,
  signal?: AbortSignal,
): Promise<WatchQueryHistory> {
  const params = new URLSearchParams({ query, metric });
  const path = `/api/assets/${encodeURIComponent(asset)}/watch-query-history?${params}`;
  const res = await fetch(path, {
    signal,
    headers: { accept: "application/json" },
  });
  if (!res.ok) {
    throw new ApiError(`GET ${path} failed: ${res.status}`, res.status);
  }
  const payload: unknown = await res.json();
  if (!isWatchQueryHistory(payload)) {
    throw new Error(`GET ${path} returned an invalid payload`);
  }
  if (payload.query !== query || payload.metric !== metric) {
    throw new Error(`GET ${path} returned history for another query or metric`);
  }
  return payload;
}

function isWatchQueryHistory(value: unknown): value is WatchQueryHistory {
  if (!isRecord(value)) return false;
  const archiveFirstDay = value.archiveFirstDay;
  const archiveLastDay = value.archiveLastDay;
  const archiveSpanValid =
    (archiveFirstDay === null && archiveLastDay === null) ||
    (isDayString(archiveFirstDay) &&
      isDayString(archiveLastDay) &&
      archiveFirstDay <= archiveLastDay);
  return (
    value.integration === "gsc" &&
    typeof value.metric === "string" &&
    typeof value.query === "string" &&
    typeof value.firstDay === "string" &&
    isDayString(value.firstDay) &&
    archiveSpanValid &&
    typeof value.archiveDays === "number" &&
    Number.isInteger(value.archiveDays) &&
    value.archiveDays >= 0 &&
    typeof value.observedDays === "number" &&
    Number.isInteger(value.observedDays) &&
    value.observedDays >= 0 &&
    Array.isArray(value.values) &&
    value.observedDays <= value.archiveDays &&
    value.archiveDays <= value.values.length &&
    isRecordedChangeCalendar(
      value.recordedChanges,
      value.firstDay,
      value.values.length,
    ) &&
    value.values.every(
      (point) => point === null || (typeof point === "number" && Number.isFinite(point)),
    )
  );
}

function isRecordedChangeCalendar(
  value: unknown,
  firstDay: string,
  historyDays: number,
): boolean {
  if (!isRecord(value) || historyDays < 1) return false;
  const lastDay = new Date(
    Date.parse(`${firstDay}T00:00:00.000Z`) + (historyDays - 1) * 86_400_000,
  )
    .toISOString()
    .slice(0, 10);
  return (
    value.firstDay === firstDay &&
    value.lastDay === lastDay &&
    typeof value.complete === "boolean" &&
    Array.isArray(value.days) &&
    value.days.every(
      (day) => isDayString(day) && day >= firstDay && day <= lastDay,
    ) &&
    new Set(value.days).size === value.days.length
  );
}

function isDayString(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** The portfolio integration matrix (desk-only). Always a fully-formed payload
 * with a designed empty state, so callers branch only on loading/error. */
async function fetchIntegrationsRequest(fetch: ApiTransport, signal?: AbortSignal): Promise<IntegrationsMatrix> {
  const res = await fetch("/api/integrations", {
    signal,
    headers: { accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(`GET /api/integrations failed: ${res.status}`);
  }
  const payload = (await res.json()) as IntegrationsMatrix;
  payload.catalog = payload.catalog.map((lane) => ({ ...lane, label: integrationLabel(lane.id, lane.label) }));
  payload.derivedLanes = payload.derivedLanes.map((lane) => ({
    ...lane, catalog: { ...lane.catalog, label: integrationLabel(lane.catalog.id, lane.catalog.label) },
  }));
  return payload;
}

/** Clock and operator rate without the Settings editor's catalogs. */
async function fetchSettingsPreferencesRequest(fetch: ApiTransport, signal?: AbortSignal) {
  const res = await fetch('/api/settings?view=preferences', { signal, headers: { accept: 'application/json' } });
  if (!res.ok) throw await refusal(res, `GET /api/settings?view=preferences failed: ${res.status}`);
  return await res.json() as import('@shared/settings').SettingsPreferences;
}

/** The complete Settings editor, resolved from store-first configuration. */
async function fetchSettingsRequest(fetch: ApiTransport, signal?: AbortSignal): Promise<SettingsPayload> {
  const res = await fetch("/api/settings", {
    signal,
    headers: { accept: "application/json" },
  });
  if (!res.ok) {
    // The status reaches the page's failed read (`ReadFailed`).
    throw new ApiError(`GET /api/settings failed: ${res.status}`, res.status);
  }
  const { decodeSettings } = await import('./critical-response');
  return decodeSettings(await responseJson(res, 'Settings'));
}

/** Which task source every task screen shows, and each source's row on
 * Integrations. */
async function fetchTaskSourceRequest(fetch: ApiTransport, signal?: AbortSignal): Promise<TaskSourcePayload> {
  const res = await fetch("/api/task-source", {
    signal,
    headers: { accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(`GET /api/task-source failed: ${res.status}`);
  }
  return (await res.json()) as TaskSourcePayload;
}

/** Whether this installation's tasks live in Ntasks, and each saved project's
 * Ntasks project. A Tower with no such route (a deployed one) has none connected. */
async function fetchTaskServiceRequest(fetch: ApiTransport, signal?: AbortSignal): Promise<TaskServiceStatus> {
  const res = await fetch(TASK_SERVICE_STATUS_PATH, { signal, headers: { accept: "application/json" } });
  if (res.status === 404) { await res.body?.cancel(); return { connected: false, origin: null, projects: null }; }
  if (!res.ok) throw await refusal(res, `GET ${TASK_SERVICE_STATUS_PATH} failed: ${res.status}`);
  return (await res.json()) as TaskServiceStatus;
}

/** The client id Sign in to Ntasks signs in with at this page's origin, which
 * Ntasks registers the first time, and whether Ntasks holds that address
 * until a workspace owner allows it. */
async function registerNtasksAppRequest(fetch: ApiTransport): Promise<{ clientId: string; held: boolean }> {
  const res = await fetch(TASK_SERVICE_APP_PATH, { method: "POST", headers: JSON_WRITE_HEADERS, body: "{}" });
  if (!res.ok) throw await refusal(res, `POST ${TASK_SERVICE_APP_PATH} failed: ${res.status}`);
  const body: unknown = await res.json();
  if (!isRecord(body) || typeof body.clientId !== "string") throw new ApiError("The Tower answered no Ntasks client id.", res.status);
  return { clientId: body.clientId, held: body.held === true };
}

/** The read-only work board (desk-only). Always a fully-formed payload with a
 * designed empty state, so callers branch only on loading/error. */
async function fetchWorkRequest(fetch: ApiTransport, signal?: AbortSignal): Promise<WorkPayload> {
  const res = await fetch("/api/work", {
    signal,
    headers: { accept: "application/json" },
  });
  if (!res.ok) {
    // The status rides the error, as `fetchWall`'s does, so the Tasks page's
    // failed first read says which (`ReadFailed`).
    throw new ApiError(`GET /api/work failed: ${res.status}`, res.status);
  }
  return (await res.json()) as WorkPayload;
}

async function fetchAlertDailyRequest(fetch: ApiTransport, signal?: AbortSignal): Promise<AlertDailyPayload> {
  const res = await fetch("/api/alerts/daily", { signal, headers: { accept: "application/json" } });
  if (!res.ok) throw new ApiError(`GET /api/alerts/daily failed: ${res.status}`, res.status);
  return (await res.json()) as AlertDailyPayload;
}

/**
 * One page of the portfolio's settled alerts. The query string is built by the
 * shared `alertHistoryQueryString`, the exact function the Worker parses with;
 * the unfiltered first page is a bare path, which keeps the cache key honest
 * about what varies.
 */
async function fetchAlertHistoryRequest(fetch: ApiTransport,
  query: AlertHistoryQuery,
  signal?: AbortSignal,
): Promise<AlertHistoryPayload> {
  const search = alertHistoryQueryString(query);
  const path = `/api/alerts/history${search ? `?${search}` : ""}`;
  const res = await fetch(path, {
    signal,
    headers: { accept: "application/json" },
  });
  if (!res.ok) {
    // A page param that is not a whole number is a corrupted link, not a broken
    // archive, and the page can name the fix for it.
    const refused = await pageRefusal(res);
    if (refused) throw refused;
    throw new ApiError(`GET ${path} failed: ${res.status}`, res.status);
  }
  return (await res.json()) as AlertHistoryPayload;
}

/** The `/api/alerts/history` refusal about the requested page, read back with
 * the size of the archive it refused to page into. Anything else is `null` — a
 * real failure, which the page renders as one. */
async function pageRefusal(res: Response): Promise<AlertHistoryPageError | null> {
  if (res.status !== 400) return null;
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // A refusal with no body cannot be the designed one; it falls through.
  }
  const record = isRecord(body) ? body : {};
  if (record.error !== "page_malformed") return null;
  return new AlertHistoryPageError(
    res.status,
    typeof record.total === "number" ? record.total : 0,
    typeof record.limit === "number" ? record.limit : ALERT_HISTORY_PAGE,
  );
}

/**
 * What each rule has cost: fired, settled, and how many of those the operator
 * answered by tuning the rule. Its own read rather than a field on
 * `/api/settings`, because that payload must not be able to fail on an empty
 * store, and because the Tune panel needs the same figure on surfaces that
 * never load `/settings`.
 */
async function fetchAlertRuleStatsRequest(fetch: ApiTransport,
  signal?: AbortSignal,
): Promise<AlertRuleStatsPayload> {
  const res = await fetch("/api/alerts/rules", {
    signal,
    headers: { accept: "application/json" },
  });
  if (!res.ok) {
    throw new ApiError(`GET /api/alerts/rules failed: ${res.status}`, res.status);
  }
  return (await res.json()) as AlertRuleStatsPayload;
}

/**
 * "How often would this alert rule have fired in the last 30 days with these
 * settings?" A POST that reads: the key is a whole settings object the operator
 * is still typing, and nothing is written. Refusals arrive as `ApiError` with
 * the server's own code, because the panel renders a different sentence for
 * each: `unsupported_rule`, `unknown_asset`, `validation`.
 */
async function fetchRuleBacktestRequest(fetch: ApiTransport,
  input: RuleBacktestInput,
  signal?: AbortSignal,
): Promise<RuleBacktest> {
  const res = await fetch("/api/alerts/backtest", {
    method: "POST",
    signal,
    headers: JSON_WRITE_HEADERS,
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    throw await refusal(res, `POST /api/alerts/backtest failed: ${res.status}`);
  }
  return (await res.json()) as RuleBacktest;
}

export type FlagAction =
  | "acknowledge"
  | "resolve"
  | "accept"
  | "snooze"
  | "unsnooze"
  | "tune";

/** What one action needs beyond its own name: a date for `snooze`, the setting
 * that moved for `tune`, the change on the screen for `accept`. Nothing for the
 * other three. */
export interface FlagActionDetail {
  /** `snooze` only — a validated ISO instant (`shared/snooze`). */
  until?: string;
  /** `tune` only — which setting changed, and between which values
   * (`shared/tune`). The stored note is composed by the Worker from this, so no
   * free text ever reaches `disposition_note`. */
  tuned?: TunedSetting;
  /** `accept` only: the change the row showed (`intendedChange`). The Worker
   * refuses with `alert_changed` when the alert no longer says that. */
  shown?: string;
}

/**
 * Move one alert through its lifecycle: mark it read, record that its issue is
 * resolved, accept the change it reports, park it until a date, bring a parked one back, or record that the
 * rule behind it was tuned. `until` is required for `snooze` and ignored
 * otherwise; it is validated here so the operator sees a refusal without a
 * round trip, and again in the Worker (`shared/snooze`). `tune` rides the same
 * lane and the same 409-when-not-open guard, so one row's disposition is
 * written in one place.
 */
async function updateFlagRequest(fetch: ApiTransport,
  id: number,
  action: FlagAction,
  detail: FlagActionDetail = {},
): Promise<void> {
  const res = await fetch(`/api/flags/${id}`, {
    method: "PATCH",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
    },
    body: JSON.stringify(
      action === "snooze"
        ? { action, until: detail.until }
        : action === "tune"
          ? { action, tuned: detail.tuned }
          : action === "accept"
            ? { action, shown: detail.shown }
            : { action },
    ),
  });
  if (!res.ok) {
    throw await refusal(res, `PATCH /api/flags/${id} failed: ${res.status}`);
  }
}

function decisionsUrl(asset: string): string {
  return `/api/assets/${encodeURIComponent(asset)}/decisions`;
}

/** Record what the operator decided about one query or finding. Repeating the
 * same decision is a no-op on the server, so callers may fire without first
 * checking what is already stored. */
async function recordDecisionRequest(fetch: ApiTransport,
  asset: string,
  input: { kind: DecisionKind; key: string; status: DecisionStatus; note?: string },
): Promise<void> {
  const res = await fetch(decisionsUrl(asset), {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
    },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    throw new ApiError(
      `POST ${decisionsUrl(asset)} failed: ${res.status}`,
      res.status,
    );
  }
}

/** Record one timeline event the operator did (a deploy, a config change, an
 * incident). Backdating is expected: an event is annotated at the time it
 * happened. Re-posting an identical event is a no-op on the server. */
async function createAnnotationRequest(fetch: ApiTransport,
  asset: string,
  input: { kind: AnnotationKind; at?: string; note?: string; ref?: string | null },
): Promise<void> {
  const path = `/api/assets/${encodeURIComponent(asset)}/annotations`;
  const res = await fetch(path, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
    },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    throw new ApiError(`POST ${path} failed: ${res.status}`, res.status);
  }
}

/**
 * Register one pre-registered outcome check on this asset. The body is built
 * once by `watchDraftBody`; this call adds and defaults nothing, because a
 * field the composer never showed is a comparison the operator did not choose.
 * A 422 comes back with ingest's own sentence in `detail`.
 */
async function createWatchWindowRequest(fetch: ApiTransport,
  asset: string,
  body: Record<string, unknown>,
): Promise<void> {
  const path = `/api/assets/${encodeURIComponent(asset)}/watch-windows`;
  const res = await fetch(path, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const detail = await refusalDetail(res);
    throw new ApiError(
      detail ?? `POST ${path} failed: ${res.status}`,
      res.status,
    );
  }
}

/** The store's own reason, when it sent one. A failed read of the error body is
 * not itself an error: the caller falls back to the status line. */
async function refusalDetail(res: Response): Promise<string | null> {
  try {
    const body: unknown = await res.json();
    const detail = isRecord(body) ? body.detail : null;
    return typeof detail === "string" && detail.length > 0 ? detail : null;
  } catch {
    return null;
  }
}

/**
 * The refusal, as the caller has to render it: the server's own sentence when it
 * sent one, its machine code either way, and — for `expect_mismatch` — the
 * mismatch list, because "changed elsewhere" is only useful beside what is
 * actually there now. One reader for every write below, so no save surface has
 * to re-derive how a refusal is shaped.
 */
async function refusal(res: Response, fallback: string): Promise<ApiError> {
  return refusalOf(await refusalBody(res), res.status, fallback);
}

/** A refusal's body, or an empty one. */
async function refusalBody(res: Response): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await res.json();
    return isRecord(body) ? body : {};
  } catch {
    // A refusal with no body is still a refusal; the status line carries it.
    return {};
  }
}

const firstCheckPath = (asset: string) => "/api/assets/" + encodeURIComponent(asset) + "/first-check";
async function firstCheckAnswer(res: Response, fallback: string): Promise<FirstCheckHandoff> {
  if (!res.ok) {
    // Only a refusal that explains itself is shown: a bare code says nothing to a person.
    const { detail, error } = await refusalBody(res);
    throw new ApiError(typeof detail === "string" ? detail : fallback, res.status, typeof error === "string" ? error : null);
  }
  const handoff = await res.json() as FirstCheckHandoff;
  if (typeof handoff.version !== "number" || handoff.allows !== "investigation" || handoff.mayPublish !== false) {
    throw new ApiError(fallback, res.status);
  }
  return handoff;
}

function refusalOf(record: Record<string, unknown>, status: number, fallback: string): ApiError {
  const code = typeof record.error === "string" ? record.error : null;
  const detail = typeof record.detail === "string" ? record.detail : null;
  const field = typeof record.field === "string" ? record.field : null;
  return new ApiError(detail ?? code ?? fallback, status, code, field);
}

const JSON_WRITE_HEADERS = {
  accept: "application/json",
  "content-type": "application/json",
};

/** Where the value a page is rendering came from, per config file: the store
 * once an install is seeded, otherwise the copy compiled into the build. */
export type ConfigSource = "store" | "file";

/** Whether configuration documents can be saved from this deployment; the one
 * sentence a disabled field shows when they cannot; and where each config
 * document the page is rendering actually came from. */
export interface ConfigWritability {
  writable: boolean;
  reason: string | null;
  /**
   * Per config file, where the value this deployment renders came from: `store`
   * once the document is seeded, `file` while the copy compiled into the build
   * is still answering. Empty when the deployment did not say, so absence is
   * "unknown", never "all files". `laneMappingTiming` and `configSaveDelayMs`
   * derive from this rather than stating a sentence of their own.
   */
  sources: Record<string, ConfigSource>;
}

async function fetchConfigWritableRequest(fetch: ApiTransport,
  signal?: AbortSignal,
): Promise<ConfigWritability> {
  const res = await fetch("/api/config", {
    signal,
    headers: { accept: "application/json" },
  });
  if (!res.ok) {
    throw await refusal(res, `GET /api/config failed: ${res.status}`);
  }
  const { decodeConfigWritable } = await import('./critical-response');
  return decodeConfigWritable(await responseJson(res, 'Settings availability'));
}

/** How many guarded ops landed. Store saves create no changeset file or Git
 * commit; the legacy response fields remain for compatibility. */
export interface ConfigSaveResult {
  applied: number;
  archive: string | null;
  commit: string | null;
  /** False means the authoritative save landed but this machine's file export did
   * not. Absent on runtimes without a local checkout. Never retry that Save. */
  exported?: boolean;
}

/**
 * Save configuration documents — one PUT and one guarded store write.
 *
 * Every op carries `expect`, the value the field was rendered from, and the lane
 * applies NONE of them if any one is stale: a 409 comes back with what is
 * actually there. The local write lane and the deployed Worker's private
 * INGEST binding both apply store saves. Availability is stated by
 * `useConfigWritable` and checked again on every write.
 */
async function saveConfigRequest(fetch: ApiTransport,
  ops: FileOp[],
  slug?: string,
): Promise<ConfigSaveResult> {
  const { decodeConfigSave } = await import('./critical-response');
  const res = await fetch("/api/config", {
    method: "PUT",
    headers: JSON_WRITE_HEADERS,
    body: JSON.stringify(slug === undefined ? { ops } : { ops, slug }),
  });
  if (!res.ok) {
    throw await refusal(res, `PUT /api/config failed: ${res.status}`);
  }
  let body: unknown;
  try { body = await responseJson(res, 'Save'); }
  catch (error) {
    if (error instanceof Error && error.message === 'Save returned an invalid response.') throw new Error('Save outcome unknown — refresh before retrying.');
    throw error;
  }
  return decodeConfigSave(body, ops.length, ops.map(op => op.file));
}

/**
 * Write a new asset's config entries: one PUT and one guarded store write.
 * It is `saveConfig` with a narrower door, because adding an asset's entries
 * is structural: the inverse of an insert is a delete at a pointer that has
 * moved, so the add-asset flow owns its own way back (deleting the asset it
 * just made) rather than the setting save's Undo. The ops arrive as one
 * guarded request so an asset's entries land together or not at all; the
 * owning entity is a set on a row that already exists in `config/entities.json`.
 */
async function createAssetConfigRequest(fetch: ApiTransport,
  ops: (FileJsonInsertOp | FileJsonSetOp)[],
  slug: string,
): Promise<ConfigSaveResult> {
  return saveConfigRequest(fetch, ops, slug);
}

/**
 * Save one store-owned setting on one asset — its lifecycle stage or its
 * automation mode. Works in every deployment: these two columns live in the
 * store, not in a file, so the Worker writes them over its ingest binding.
 *
 * `expect` is the same guard the config lane applies: 409 when the row moved
 * since the page rendered it.
 */
async function patchAssetColumnRequest(fetch: ApiTransport,
  id: string,
  column: StoreColumn,
  value: JsonValue,
  expect: JsonValue,
): Promise<void> {
  const path = `/api/assets/${encodeURIComponent(id)}`;
  const res = await fetch(path, {
    method: "PATCH",
    headers: JSON_WRITE_HEADERS,
    body: JSON.stringify({ column, value, expect }),
  });
  if (!res.ok) {
    throw await refusal(res, `PATCH ${path} failed: ${res.status}`);
  }
}

/**
 * Erase history: delete everything a removed asset recorded. The body names
 * the asset again, so a request that does not repeat it erases nothing.
 * Returns how many stored rows went.
 */
async function eraseAssetHistoryRequest(fetch: ApiTransport, id: string): Promise<{ deleted: number }> {
  const path = `/api/assets/${encodeURIComponent(id)}/erase`;
  const res = await fetch(path, { method: "POST", headers: JSON_WRITE_HEADERS, body: JSON.stringify({ confirm: id }) });
  if (!res.ok) throw await refusal(res, "Couldn’t erase the product’s history.");
  const body = await responseJson(res, "Erase history");
  const deleted = isRecord(body) && body.ok === true ? body.deleted : undefined;
  if (typeof deleted !== "number" || !Number.isSafeInteger(deleted) || deleted < 0) {
    throw new ApiError("Couldn’t confirm the erase. Refresh the page before trying again.", res.status);
  }
  return { deleted };
}

/** Download CSV: one product's figures as the file the server names. */
async function downloadFiguresRequest(fetch: ApiTransport, id: string): Promise<{ name: string; file: Blob }> {
  const res = await fetch(`/api/assets/${encodeURIComponent(id)}/figures`);
  const name = /filename="([^"]+)"/u.exec(res.headers.get("content-disposition") ?? "")?.[1];
  if (!res.ok || !name || !(res.headers.get("content-type") ?? "").startsWith("text/csv")) {
    throw new ApiError("Couldn’t download the figures.", res.status);
  }
  return { name, file: await res.blob() };
}

async function moveAssetRequest(fetch: ApiTransport, asset: string, to: string, expectRevision?: string) {
  const { decodeAssetOrder } = await import('./critical-response');
  const path = `/api/assets/${encodeURIComponent(asset)}/order`;
  const response = await fetch(path, { method: 'PATCH', headers: JSON_WRITE_HEADERS,
    body: JSON.stringify({ to, ...(expectRevision === undefined ? {} : { expectRevision }) }) });
  if (!response.ok) throw await refusal(response, 'Product order could not be saved.');
  return decodeAssetOrder(await responseJson(response, 'Product order'), asset);
}

/**
 * Rename one asset. A convenience over `patchAssetColumn`, because "rename" is
 * what the operator is doing and `display_name` is an implementation detail of
 * where the name lives — and because the expect guard is easy to forget when the
 * argument is a plain string.
 */
async function renameAssetRequest(fetch: ApiTransport,
  id: string,
  displayName: string,
  expect: string,
): Promise<void> {
  await patchAssetColumnRequest(fetch, id, "display_name", displayName, expect);
}

/** A new asset, as the wizard describes it. `status` and `senseOnly` are
 * optional; the store starts an asset `onboarding` and sense-only. */
export interface NewAsset {
  id: string;
  displayName: string;
  domain?: string | null;
  status?: AssetStatusValue;
  senseOnly?: 0 | 1;
}

/** The row the store actually wrote, read back rather than echoed. */
export interface CreatedAsset {
  id: string;
  domain: string | null;
  displayName: string;
  status: AssetStatusValue;
  senseOnly: number;
  isOs: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * Create an asset: the row under the add-asset wizard. Throws
 * `AssetExistsError` (409) when the store already holds the id or the domain,
 * naming the site that holds it, and `ApiError` `"invalid_asset"` (422) with
 * the store's own sentence about the field it refused.
 */
async function createAssetRequest(fetch: ApiTransport, asset: NewAsset): Promise<CreatedAsset> {
  const res = await fetch("/api/assets", {
    method: "POST",
    headers: JSON_WRITE_HEADERS,
    body: JSON.stringify(asset),
  });
  if (!res.ok) {
    const record = await refusalBody(res);
    if (record.error === "asset_exists" && typeof record.id === "string") {
      throw new AssetExistsError(res.status, record.id, ASSET_STATUS.find(status => status === record.existingStatus));
    }
    throw refusalOf(record, res.status, `POST /api/assets failed: ${res.status}`);
  }
  const body: unknown = await res.json();
  const record = isRecord(body) ? body : {};
  return record.asset as CreatedAsset;
}

/**
 * The store already holds this site: `holder` is the one it holds the id or
 * the domain under. It can differ from the id just typed, where an imported or
 * seeded site holds the domain under another id.
 */
export class AssetExistsError extends ApiError {
  constructor(
    status: number,
    readonly holder: string,
    readonly existingStatus?: AssetStatusValue,
  ) {
    super("Already added", status, "asset_exists");
    this.name = "AssetExistsError";
  }
}

/**
 * The name a site gives itself, or null when it did not answer with one. Never
 * throws: a lookup that failed changes nothing about what Add writes.
 */
async function fetchSiteNameRequest(fetch: ApiTransport, domain: string, signal?: AbortSignal): Promise<string | null> {
  try {
    const res = await fetch(`${SITE_NAME_PATH}?domain=${encodeURIComponent(domain)}`, { signal });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    const name = isRecord(body) ? body.name : null;
    return typeof name === "string" && name.trim().length > 0 ? name.trim() : null;
  } catch {
    return null;
  }
}

/** Clear a decision — the findings "Restore". Clearing an untouched item
 * succeeds; absence is the state the caller asked for. */
async function clearDecisionRequest(fetch: ApiTransport,
  asset: string,
  kind: DecisionKind,
  key: string,
): Promise<void> {
  const res = await fetch(decisionsUrl(asset), {
    method: "DELETE",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
    },
    body: JSON.stringify({ kind, key }),
  });
  if (!res.ok) {
    throw new ApiError(
      `DELETE ${decisionsUrl(asset)} failed: ${res.status}`,
      res.status,
    );
  }
}

/**
 * The ledger for one accounting period. `period` is the month the reader asked
 * for through the URL; omitted, the payload picks the latest month that has
 * rows rather than an empty current one.
 */
async function fetchFinancialsRequest(fetch: ApiTransport,
  period?: string | null,
  signal?: AbortSignal,
): Promise<FinancialsPayload> {
  const path = period ? `/api/financials?period=${encodeURIComponent(period)}` : "/api/financials";
  const res = await fetch(path, {
    signal,
    headers: { accept: "application/json" },
  });
  if (!res.ok) {
    // A month the ledger cannot answer is a miss, not a broken ledger. Both
    // refusals carry `periods[]`, which the page's selector is drawn from.
    const refused = await periodRefusal(res);
    if (refused) throw refused;
    throw new Error(`GET ${path} failed: ${res.status}`);
  }
  return decodeFinancials(await responseJson(res, 'Financials'), period);
}

/** The two `/api/financials` refusals about the requested month, read back with
 * the months the ledger does hold. Anything else is `null` — a real failure,
 * which the page renders as one. */
async function periodRefusal(res: Response): Promise<FinancialsPeriodError | null> {
  if (res.status !== 404 && res.status !== 400) return null;
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // A refusal with no body cannot be the designed one; it falls through.
  }
  const record = isRecord(body) ? body : {};
  const code = typeof record.error === "string" ? record.error : null;
  if (code !== "period_not_found" && code !== "period_malformed") return null;
  const periods = Array.isArray(record.periods)
    ? record.periods.filter((entry): entry is string => typeof entry === "string")
    : [];
  return new FinancialsPeriodError(code, res.status, periods, bankingValue(record.banking) ? record.banking : undefined);
}

// --- Tasks: the operator's live lane into the portfolio's task hub -----------
//
// Answered by the local dev server's task lane (apps/tower/vite/task-lane.ts),
// which sends an allowlisted set of task requests to the connected Ntasks for
// the project named in config/beads.json. A deployed build has no route to Ntasks, so
// its Worker answers `live: false` with the reason and 501 on everything else;
// the board falls back to the once-a-minute snapshot at `/api/work`.

/** Can this deployment reach the task hub? Asked once per session. */
async function fetchTasksCapabilitiesRequest(fetch: ApiTransport,
  signal?: AbortSignal,
): Promise<TasksCapabilities> {
  const res = await fetch("/api/tasks/capabilities", {
    signal,
    headers: { accept: "application/json" },
  });
  if (!res.ok) {
    throw await refusal(res, `GET /api/tasks/capabilities failed: ${res.status}`);
  }
  const payload: unknown = await res.json();
  const record = isRecord(payload) ? payload : {};
  return {
    live: record.live === true,
    ...(typeof record.writable === 'boolean' ? { writable: record.writable } : {}),
    ...(typeof record.projectSelection === 'boolean' ? { projectSelection: record.projectSelection } : {}),
    ...(Array.isArray(record.operations) && record.operations.every(value => typeof value === 'string') ? { operations: record.operations as string[] } : {}),
    ...(Array.isArray(record.editableFields) && record.editableFields.every(value => typeof value === 'string') ? { editableFields: record.editableFields as string[] } : {}),
    // A code this build knows, or nothing: an older Worker's sentence is not
    // rendered — `live: false` alone already draws the Read-only state.
    reason: record.reason === READ_ONLY_DEPLOYMENT ? READ_ONLY_DEPLOYMENT : null,
  };
}

async function fetchTaskProjectsRequest(fetch: ApiTransport, signal?: AbortSignal): Promise<readonly TaskProject[]> {
  const res = await fetch('/api/tasks/projects', { signal, headers: { accept: 'application/json' } });
  if (!res.ok) throw await refusal(res, `GET /api/tasks/projects failed: ${res.status}`);
  const payload: unknown = await res.json();
  if (!isRecord(payload) || !Array.isArray(payload.projects)) throw new Error('Task projects are unavailable.');
  return payload.projects as TaskProject[];
}

/** Aggregate model activity, without individual task payloads. */
async function fetchAgentStatsRequest(fetch: ApiTransport, signal?: AbortSignal) {
  const res = await fetch('/api/tasks/agent-stats', { signal, headers: { accept: 'application/json' } });
  if (!res.ok) throw await refusal(res, `GET /api/tasks/agent-stats failed: ${res.status}`);
  return await res.json() as import('@noticeos/contract/agent-stats').AgentStatsPayload;
}

/** One project's live board: active/parked work and every recent closure.
 * `status` narrows the stored statuses; closed rows always use the bounded
 * date window reported in `closedSince`, a week unless `closedDays` asks a
 * closed-only read for more. */
async function fetchTasksRequest(fetch: ApiTransport,
  project: string,
  status?: string,
  signal?: AbortSignal,
  closedDays?: number,
): Promise<LiveTasksPayload> {
  const params = new URLSearchParams({ project });
  if (status !== undefined) params.set("status", status);
  if (closedDays !== undefined) params.set("closedDays", String(closedDays));
  const path = `/api/tasks?${params}`;
  const res = await fetch(path, { signal, headers: { accept: "application/json" } });
  if (!res.ok) throw await refusal(res, `GET ${path} failed: ${res.status}`);
  return (await res.json()) as LiveTasksPayload;
}

/** Hosted task pages select their logical project explicitly. Standalone's
 * existing id-only URLs remain supported by its own server lane. */
async function fetchTaskRequest(fetch: ApiTransport,
  id: string,
  signal?: AbortSignal,
  project?: string,
): Promise<LiveTaskDetail> {
  const path = `/api/tasks/${encodeURIComponent(id)}${project === undefined ? '' : `?${new URLSearchParams({ project })}`}`;
  const res = await fetch(path, { signal, headers: { accept: "application/json" } });
  if (!res.ok) throw await refusal(res, `GET ${path} failed: ${res.status}`);
  return (await res.json()) as LiveTaskDetail;
}

/** What the composer sends. `metadata` carries the `noticeos_*` handoff grammar
 * when a task is filed from a finding, so a filed task matches the one the
 * copied MCP instructions would have made. */
export interface NewTask {
  project: string;
  title: string;
  description?: string;
  type?: string;
  priority?: number;
  labels?: string[];
  parent?: string;
  acceptance?: string;
  metadata?: Record<string, unknown>;
  /** What the work is worth; the lane records who wrote it and when. */
  card?: TaskCard;
  changeClass?: TaskChangeClass;
}

/** Ntasks files a request sent again with the same key once, and answers it with the first task. */
async function createTaskRequest(fetch: ApiTransport, input: NewTask, idempotencyKey?: string): Promise<TaskCreated> {
  const res = await fetch("/api/tasks", {
    method: "POST",
    headers: idempotencyKey === undefined ? JSON_WRITE_HEADERS : { ...JSON_WRITE_HEADERS, "Idempotency-Key": idempotencyKey },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await refusal(res, `POST /api/tasks failed: ${res.status}`);
  return (await res.json()) as TaskCreated;
}

// --- Integrations: connect, test and disconnect a provider ------------------

/** The credential read's path, as one constant. `/api/integrations` is the
 * Health page's lane × asset matrix (`fetchIntegrations` above), so the
 * provider credential list sits one segment deeper. */
export const INTEGRATION_PROVIDERS_PATH = "/api/integrations/providers";

function credentialPath(provider: string): string {
  return `/api/integrations/${encodeURIComponent(provider)}/credential`;
}

/**
 * Every provider, its field schema, and what the store holds for it: field
 * names and timestamps only, never a value. It never answers 501 and is never
 * read-only: credentials are store writes, so this page works the same in a
 * deployed Worker as on a local machine.
 */
async function fetchTempoMppSetupRequest(fetch: ApiTransport, page: number, signal?: AbortSignal): Promise<TempoMppSetup> {
  const res = await fetch(`${TEMPO_MPP_SETTINGS_PATH}?page=${page}`, { signal, headers: { accept: 'application/json' } });
  if (!res.ok) throw await refusal(res, 'Could not load Tempo MPP settings.');
  const { decodeTempoMppSetup } = await import('./integration-response');
  return decodeTempoMppSetup(await responseJson(res, 'Tempo MPP settings'));
}

async function fetchIntegrationProvidersRequest(fetch: ApiTransport,
  signal?: AbortSignal,
): Promise<IntegrationCredentialsPayload> {
  const res = await fetch(INTEGRATION_PROVIDERS_PATH, {
    signal,
    headers: { accept: "application/json" },
  });
  if (!res.ok) {
    throw await refusal(res, `GET ${INTEGRATION_PROVIDERS_PATH} failed: ${res.status}`);
  }
  const { decodeIntegrationProviders } = await import('./integration-response');
  return decodeIntegrationProviders(await responseJson(res, 'Integration accounts'));
}

/**
 * Store one provider's credential: the only moment a secret leaves the
 * browser. `422 invalid_credential` names the field it refused on
 * `ApiError.field`, so the form puts the reason under that input. `503
 * credentials_key_missing` carries the ingest's own sentence about generating
 * the bootstrap key.
 */
async function saveProviderCredentialRequest(fetch: ApiTransport,
  provider: string,
  fields: Record<string, string>,
): Promise<void> {
  const path = credentialPath(provider);
  const res = await fetch(path, {
    method: "PUT",
    headers: JSON_WRITE_HEADERS,
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) throw await refusal(res, `PUT ${path} failed: ${res.status}`);
}

/**
 * Record when one provider's credential stops working, or that it does not.
 * The one write on this page that carries no secret. `null` is a real answer,
 * "this does not expire", and is what a published Google app sends to switch
 * off the Testing-mode countdown for good.
 */
async function saveProviderExpiryRequest(fetch: ApiTransport,
  provider: string,
  expiresAt: string | null,
): Promise<void> {
  const path = `/api/integrations/${encodeURIComponent(provider)}/expiry`;
  const res = await fetch(path, {
    method: "PUT",
    headers: JSON_WRITE_HEADERS,
    body: JSON.stringify({ expiresAt }),
  });
  if (!res.ok) throw await refusal(res, `PUT ${path} failed: ${res.status}`);
}

/**
 * Forget one provider's credential. Idempotent by contract (204 even when the
 * store held nothing) and deliberately works WITHOUT the bootstrap key:
 * removing a credential nobody can read any more is exactly when you need to.
 */
async function deleteProviderCredentialRequest(fetch: ApiTransport, provider: string): Promise<void> {
  const path = credentialPath(provider);
  const res = await fetch(path, {
    method: "DELETE",
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw await refusal(res, `DELETE ${path} failed: ${res.status}`);
}

/**
 * One real authenticated call against the provider. `ok: false` is a 200 with
 * the provider's own reason in `message`: a wrong password is an answer, not a
 * transport failure, so the card renders it as a sentence.
 */
async function testProviderCredentialRequest(fetch: ApiTransport,
  provider: string,
): Promise<CredentialProbe> {
  const path = `/api/integrations/${encodeURIComponent(provider)}/test`;
  const res = await fetch(path, {
    method: "POST",
    headers: JSON_WRITE_HEADERS,
    body: "{}",
  });
  if (!res.ok) throw await refusal(res, `POST ${path} failed: ${res.status}`);
  return (await res.json()) as CredentialProbe;
}

/**
 * The connect panel's one press: send what the operator entered, and hear the
 * provider's verdict. The ingest asks the provider first and stores the
 * credential only when it accepts, so `accepted` means stored and proven, and
 * `refused` / `unreachable` mean nothing was kept. A refusal is a 200; `422
 * invalid_credential` names its field on `ApiError.field`.
 */
async function connectProviderCredentialRequest(fetch: ApiTransport,
  provider: string,
  fields: Record<string, string>,
): Promise<ConnectVerdict> {
  const path = `/api/integrations/${encodeURIComponent(provider)}/connect`;
  const res = await fetch(path, {
    method: "POST",
    headers: JSON_WRITE_HEADERS,
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) throw await refusal(res, `POST ${path} failed: ${res.status}`);
  return (await res.json()) as ConnectVerdict;
}

async function saveModelOutputTokensRequest(fetch: ApiTransport, modelOutputTokens: number): Promise<void> {
  const response = await fetch('/api/integrations/local-model/budget', { method: 'PUT', headers: JSON_WRITE_HEADERS, body: JSON.stringify({ modelOutputTokens }) });
  if (response.ok) return;
  const result = await response.json().catch(() => ({})) as { error?: string };
  const messages: Record<string, string> = {
    model_budget_validation: `Use a whole number from ${MIN_LOCAL_MODEL_OUTPUT_TOKENS.toLocaleString('en-US')} to ${MAX_LOCAL_MODEL_OUTPUT_TOKENS.toLocaleString('en-US')}.`,
    model_budget_not_connected: 'Connect a model before changing its generation budget.',
    model_budget_store_required: 'Replace this connection to change its generation budget.',
    model_budget_not_supported: 'Generation budget changes are unavailable on this installation.',
    model_budget_key_missing: 'Restore the credential key before changing the generation budget.',
    model_budget_conflict: 'The connection changed. Reload it before saving.',
  };
  throw new ApiError(messages[result.error ?? ''] ?? 'The generation budget could not be saved. Try again.', response.status);
}

async function discoverModelProviderRequest(fetch: ApiTransport, fields: Record<string, string>, signal?: AbortSignal): Promise<DiscoverModelProviderResult> {
  const path = "/api/integrations/local-model/models";
  const res = await fetch(path, { method: "POST", headers: JSON_WRITE_HEADERS, body: JSON.stringify({ fields }), signal });
  if (!res.ok) throw await refusal(res, `POST ${path} failed: ${res.status}`);
  return (await res.json()) as DiscoverModelProviderResult;
}

/**
 * One site's token for a provider that issues one per site, saved on its row
 * the moment it is pasted. The ingest merges it into the per-site map; nothing
 * comes back but the status.
 */
async function saveSiteTokenRequest(fetch: ApiTransport, provider: string, asset: string, token: string): Promise<void> {
  const path = `/api/integrations/${encodeURIComponent(provider)}/site-token`;
  const res = await fetch(path, { method: "PUT", headers: JSON_WRITE_HEADERS, body: JSON.stringify({ asset, token }) });
  if (!res.ok) throw await refusal(res, `PUT ${path} failed: ${res.status}`);
}

/**
 * Forget one removed site's key from a provider's per-site map. Nothing comes
 * back but whether a key went, and whether it was all the connection held.
 */
async function deleteSiteTokenRequest(fetch: ApiTransport, provider: string, asset: string): Promise<{ removed: boolean; disconnected: boolean }> {
  const path = `/api/integrations/${encodeURIComponent(provider)}/site-token`;
  const res = await fetch(path, { method: "DELETE", headers: JSON_WRITE_HEADERS, body: JSON.stringify({ asset }) });
  if (!res.ok) throw await refusal(res, `DELETE ${path} failed: ${res.status}`);
  const body = await res.json() as { removed?: unknown; disconnected?: unknown };
  return { removed: body.removed === true, disconnected: body.disconnected === true };
}

/**
 * What a connected account lists, beside the portfolio's assets and what the
 * register already maps: the connect panel's second screen. One free provider
 * read inside the ingest; nothing is stored.
 */
async function fetchProviderSitesRequest(fetch: ApiTransport, provider: string, signal?: AbortSignal): Promise<SitesPayload> {
  const path = `/api/integrations/${encodeURIComponent(provider)}/sites`;
  const res = await fetch(path, { signal, headers: { accept: "application/json" } });
  if (!res.ok) throw await refusal(res, `GET ${path} failed: ${res.status}`);
  return (await res.json()) as SitesPayload;
}

/**
 * Start collecting: the provider's scheduled job step, run now for these
 * assets, or (DataForSEO) only the named report families. Answers once the
 * lane's run has finished; a refusal (paused, already running, over the cap)
 * is an answer, not a thrown error.
 */
async function collectProviderSitesRequest(fetch: ApiTransport, provider: string, assets: string[], families?: string[]): Promise<CollectNowResult> {
  const path = `/api/integrations/${encodeURIComponent(provider)}/collect`;
  const body = families === undefined ? { assets } : { assets, families };
  const res = await fetch(path, { method: "POST", headers: JSON_WRITE_HEADERS, body: JSON.stringify(body) });
  if (!res.ok) throw await refusal(res, `POST ${path} failed: ${res.status}`);
  return (await res.json()) as CollectNowResult;
}

/**
 * Read again: the ingest's icon read, run now for one site. Answers once the
 * read is stored; a refusal (the daily job paused, a site the read does not
 * cover) is an answer, not a thrown error.
 */
async function readSiteIconsRequest(fetch: ApiTransport, asset: string): Promise<SiteIconsReadResult> {
  const path = `/api/assets/${encodeURIComponent(asset)}/icons`;
  const res = await fetch(path, { method: "POST", headers: JSON_WRITE_HEADERS, body: "{}" });
  if (!res.ok) throw await refusal(res, `POST ${path} failed: ${res.status}`);
  return (await res.json()) as SiteIconsReadResult;
}

/** A hosted person's own view, as their workspace keeps it: null before they
 * save one. Only a hosted Tower answers this path. */
async function fetchViewPreferenceRequest(fetch: ApiTransport, signal?: AbortSignal): Promise<ViewChoice | null> {
  const res = await fetch(VIEW_PREFERENCE_PATH, { signal, headers: { accept: "application/json" } });
  if (!res.ok) throw new ApiError(`GET ${VIEW_PREFERENCE_PATH} failed: ${res.status}`, res.status);
  const body: unknown = await res.json();
  return isRecord(body) ? parseViewChoice(body.choice) : null;
}

/** Save a hosted person's own view; answers the choice as stored. */
async function saveViewPreferenceRequest(fetch: ApiTransport, choice: ViewChoice): Promise<ViewChoice> {
  const res = await fetch(VIEW_PREFERENCE_PATH, {
    method: "PUT",
    headers: JSON_WRITE_HEADERS,
    body: JSON.stringify({ view: choice.view, focus: [...choice.focus] }),
  });
  if (!res.ok) throw await refusal(res, `PUT ${VIEW_PREFERENCE_PATH} failed: ${res.status}`);
  const body: unknown = await res.json();
  const stored = isRecord(body) ? parseViewChoice(body.choice) : null;
  if (!stored) throw new ApiError(`PUT ${VIEW_PREFERENCE_PATH} answered no choice`, res.status);
  return stored;
}

/**
 * What the connected Google account can actually see: two free, read-only list
 * calls; nothing is stored. A failure inside Google is a 200 with `ok: false`
 * and the reason, exactly like the connection test.
 */
async function fetchGooglePropertiesRequest(fetch: ApiTransport,
  signal?: AbortSignal,
): Promise<GooglePropertyDiscovery> {
  const res = await fetch(GOOGLE_PROPERTIES_PATH, {
    signal,
    headers: { accept: "application/json" },
  });
  if (!res.ok) {
    throw await refusal(res, `GET ${GOOGLE_PROPERTIES_PATH} failed: ${res.status}`);
  }
  return (await res.json()) as GooglePropertyDiscovery;
}

/**
 * Can the legacy env credentials be imported from here? The local dev server
 * can, because the secrets file is beside it. Anywhere else the answer is no,
 * with a reason code the card draws beside the command it falls back to.
 */
async function fetchEnvImportAvailabilityRequest(fetch: ApiTransport,
  signal?: AbortSignal,
): Promise<EnvImportAvailability> {
  const res = await fetch(ENV_IMPORT_PATH, {
    signal,
    headers: { accept: "application/json" },
  });
  if (!res.ok) {
    throw await refusal(res, `GET ${ENV_IMPORT_PATH} failed: ${res.status}`);
  }
  const body: unknown = await res.json();
  const record = isRecord(body) ? body : {};
  return {
    importable: record.importable === true,
    reason: record.reason === "elsewhere" || record.reason === "no-file" ? record.reason : null,
  };
}

/**
 * Move every complete provider in this machine's secrets file into the store,
 * through `importDevSecrets` (scripts/dev-secrets.mjs). The whole file moves. The
 * answer names providers and field names, so the toast can report what moved
 * without ever holding a value.
 */
async function importEnvCredentialsRequest(fetch: ApiTransport): Promise<EnvImportResult> {
  const res = await fetch(ENV_IMPORT_PATH, {
    method: "POST",
    headers: JSON_WRITE_HEADERS,
    body: "{}",
  });
  if (!res.ok) throw await refusal(res, `POST ${ENV_IMPORT_PATH} failed: ${res.status}`);
  const body: unknown = await res.json();
  const record = isRecord(body) ? body : {};
  return {
    imported: Array.isArray(record.imported)
      ? (record.imported as EnvImportResult["imported"])
      : [],
    skipped: Array.isArray(record.skipped)
      ? (record.skipped as EnvImportResult["skipped"])
      : [],
    failed: Array.isArray(record.failed) ? (record.failed as EnvImportResult["failed"]) : [],
  };
}

/** One implementation for both an explicitly bound owner and the standalone desk.
 * The lifetime check also covers decoding, including helpers that catch errors. */
export type ApiTransport = typeof globalThis.fetch;

async function personalProfileRequest(fetch: ApiTransport, signal?: AbortSignal, displayName?: string): Promise<PersonalProfile> {
  const response = await fetch(PERSONAL_PROFILE_PATH, { signal, ...(displayName === undefined ? {} : {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ displayName }),
  }) });
  if (!response.ok) throw new ApiError('Could not read or update your profile.', response.status);
  const value: unknown = await responseJson(response, 'Profile');
  if (!isRecord(value) || typeof value.displayName !== 'string' || typeof value.email !== 'string'
    || typeof value.editable !== 'boolean') throw new Error('Profile response is incomplete.');
  return { displayName: value.displayName, email: value.email, editable: value.editable };
}

/** Hosted start commits custody before answering. Only Google's fixed consent
 * endpoint and this entry's callback may become a browser navigation. */
async function beginGoogleOAuthRequest(fetch: ApiTransport, origin: string | undefined, signal?: AbortSignal, provider: GoogleOAuthProvider = 'google', report?: ReportReturn): Promise<string> {
  if (!origin) throw new Error('Google sign-in requires a bound browser entry.');
  const start = provider === 'adsense' ? ADSENSE_OAUTH_START_PATH : GOOGLE_OAUTH_START_PATH;
  const params = new URLSearchParams();
  if (report) setReportReturnParams(params, report);
  const response = await fetch(params.size ? `${start}?${params}` : start, { method: 'POST', signal,
    headers: { accept: 'application/json' } });
  if (!response.ok) throw new ApiError('Google sign-in could not start.', response.status);
  const value: unknown = await response.json();
  if (!value || typeof value !== 'object' || !('ok' in value) || value.ok !== true
    || !('authorizeUrl' in value) || typeof value.authorizeUrl !== 'string'
    || !('redirectUri' in value) || value.redirectUri !== googleOAuthRedirectUri(origin, provider)) {
    throw new Error('Google sign-in could not start.');
  }
  let target: URL;
  try { target = new URL(value.authorizeUrl); } catch { throw new Error('Google sign-in could not start.'); }
  const fixed = new URL(GOOGLE_OAUTH_AUTHORIZE_URL);
  const keys = [...target.searchParams.keys()];
  if (value.authorizeUrl.length > 12288 || target.origin !== fixed.origin || target.pathname !== fixed.pathname
    || target.username || target.password || target.hash || new Set(keys).size !== keys.length
    || target.searchParams.get('redirect_uri') !== value.redirectUri
    || target.searchParams.get('response_type') !== 'code' || !target.searchParams.get('state')) {
    throw new Error('Google sign-in could not start.');
  }
  return target.toString();
}
async function mediavineRequest(fetch: ApiTransport, action: string, method: string, body?: unknown): Promise<MediavineStatus> {
  const response = await fetch(`/api/integrations/mediavine/${action}`, {
    method, headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = await response.json() as MediavineResult<MediavineStatus> & { message?: string };
  if (!response.ok || !result.ok) throw new Error(result.message ?? 'Mediavine could not complete this action. Try again.');
  return result.value;
}
const fetchMediavineStatusRequest = (fetch: ApiTransport, asset: string) => mediavineRequest(fetch, `status?asset=${encodeURIComponent(asset)}`, 'GET');
const syncMediavineRequest = (fetch: ApiTransport, input: { asset: string; start?: string; end?: string }) => mediavineRequest(fetch, 'sync', 'POST', input);
const saveMediavineSettingsRequest = (fetch: ApiTransport, input: { asset: string; siteId: string; enabled: boolean; holidayCalendar: RevenueHolidayCalendar }) => mediavineRequest(fetch, 'settings', 'PUT', input);
async function fetchWorkflowsRequest(fetch: ApiTransport, runId?: string, signal?: AbortSignal): Promise<WorkflowsPayload> {
  const response = await fetch(`/api/workflows${runId ? `?run=${encodeURIComponent(runId)}` : ''}`, { signal });
  if (!response.ok) throw new ApiError(`GET /api/workflows failed: ${response.status}`, response.status);
  return response.json() as Promise<WorkflowsPayload>;
}
async function analysisRequest<T>(fetch: ApiTransport, path: string, options: { signal?: AbortSignal; body?: object; key?: string } = {}): Promise<T> {
  const { signal, body, key } = options;
  const response = await fetch(`${ANALYSIS_WORKFLOWS_PATH}${path}`, {
    signal, ...(body === undefined ? {} : {
      method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
    }),
  });
  if (!response.ok) {
    const messages: Record<number, string> = {
      400: 'Check the workflow or result fields and try again.',
      401: 'Sign in to open analysis workflows.', 403: 'Your workspace access does not allow this action.',
      404: 'This workflow or run could not be found.', 409: 'This workflow or run has changed. Refresh and try again.',
      422: 'Check the workflow or result fields and try again.',
    };
    const reasons: Record<string, string> = {
      agent_work_paused: 'Agent work is paused. Resume it on the Agents page, then try again.',
      analysis_run_stop_requested: 'This run was asked to stop. Take it over or hand it to an agent first.',
    };
    const refused: unknown = response.status === 409 ? await response.json().catch(() => null) : null;
    const code = isRecord(refused) && typeof refused.error === 'string' ? refused.error : null;
    throw new ApiError((code && reasons[code]) ?? messages[response.status] ?? 'The workflow request could not be completed. Try again.', response.status, code);
  }
  return responseJson(response, 'Analysis workflow') as Promise<T>;
}
const analysisWorkflowPath = (id: string) => `/${encodeURIComponent(id)}`;
const analysisRunPath = (id: string, run: string) => `${analysisWorkflowPath(id)}/runs/${encodeURIComponent(run)}`;

async function runLocalJobRequest(fetch: ApiTransport, id: string, background = false): Promise<{ job: string; outcome: string; detail?: string; runId?: string }> {
  const resultUnconfirmed = 'Couldn’t confirm the start. Check the latest run before starting again.';
  const response = await fetch('/api/workflows', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, ...(background ? { background } : {}) }) }).catch((error: unknown) => {
    throw background ? new Error(resultUnconfirmed) : error;
  });
  const result = await response.json().catch((error: unknown) => {
    throw background ? new Error(resultUnconfirmed) : error;
  }) as { job: string; outcome: string; error?: string; detail?: string; runId?: string };
  if (background && (!result || result.error === 'runner_unavailable' || response.status === 202 && result.outcome !== 'waiting' &&
      (result.outcome !== 'running' || typeof result.runId !== 'string' || !result.runId.startsWith(`${id}@manual/`)))) {
    throw new Error(resultUnconfirmed);
  }
  if (!response.ok) {
    const messages: Record<string, string> = {
      job_busy: 'This job is already running.',
      job_paused: 'Resume the schedule before running this job.',
      runner_unavailable: 'The runner is unavailable. Check system health.',
      job_unavailable: 'The runner is unavailable. Check system health.',
      local_job_not_allowed: 'This job cannot be run here.',
    };
    throw new Error(result.outcome === 'failed' && result.detail ? result.detail : messages[result.error ?? ''] ?? 'The job failed. Check its latest run.');
  }
  return result;
}
async function fetchInstallationRequest(fetch: ApiTransport, signal?: AbortSignal): Promise<InstallationFacts> {
  const response = await fetch('/api/installation', { signal });
  if (!response.ok) throw new ApiError(`GET /api/installation failed: ${response.status}`, response.status);
  return response.json() as Promise<InstallationFacts>;
}
async function fetchDemoPresentationRequest(fetch: ApiTransport, signal?: AbortSignal): Promise<DemoPresentation> {
  const response = await fetch(DEMO_PRESENTATION_PATH, { signal });
  if (!response.ok) throw new ApiError('Demo generation unavailable.', response.status);
  return decodeDemoPresentation(await responseJson(response, 'Demo generation'));
}
export function createApi(fetch: ApiTransport, assertActive: () => void | (() => void) = () => {}, entryOrigin?: string) {
  const bind = <Args extends unknown[], Result>(work: (fetch: ApiTransport, ...args: Args) => Promise<Result>) =>
    async (...args: Args): Promise<Result> => {
      const completion = assertActive();
      try {
        const result = await work(fetch, ...args);
        assertActive();
        completion?.();
        return result;
      } catch (error) {
        assertActive();
        completion?.();
        throw error;
      }
    };
  return Object.freeze({
    fetchSiteReportGrant: bind(async (fetch: ApiTransport, asset: string, signal?: AbortSignal) => {
      const response = await fetch('/api/assets/' + encodeURIComponent(asset) + '/report-token', { signal });
      if (response.status === 404) return null;
      if (!response.ok) throw new ApiError('Could not read report setup.', response.status);
      return await response.json() as { issued: boolean; mayIssue: boolean; mayRevoke: boolean };
    }),
    issueSiteReportToken: bind(async (fetch: ApiTransport, asset: string) => {
      const response = await fetch('/api/assets/' + encodeURIComponent(asset) + '/report-token', { method: 'POST' });
      if (!response.ok) throw new ApiError('Could not issue a report token.', response.status);
      return (await response.json() as { token: string }).token;
    }),
    revokeSiteReportToken: bind(async (fetch: ApiTransport, asset: string) => {
      const response = await fetch('/api/assets/' + encodeURIComponent(asset) + '/report-token', { method: 'DELETE' });
      if (!response.ok) throw new ApiError('Could not revoke the report token.', response.status);
    }),
    fetchD1Status: bind(async (fetch: ApiTransport, inventory = true): Promise<D1Status> => {
      const response = await fetch(`${CLOUDFLARE_D1_PATH}${inventory ? '?view=databases' : ''}`, { headers: { accept: 'application/json' } });
      if (!response.ok) throw new ApiError('Cloudflare unavailable · try again', response.status);
      return await response.json() as D1Status;
    }),
    saveD1Selection: bind(async (fetch: ApiTransport, selection: D1Selection): Promise<D1Status> => {
      const response = await fetch(CLOUDFLARE_D1_PATH, { method: 'PUT', headers: JSON_WRITE_HEADERS, body: JSON.stringify(selection) });
      if (!response.ok) throw new ApiError('Selection not saved · try again', response.status);
      return await response.json() as D1Status;
    }),
    exportD1Database: bind(async (fetch: ApiTransport, accountId: string, databaseId: string): Promise<D1Receipt> => {
      const response = await fetch(CLOUDFLARE_D1_PATH, { method: 'POST', headers: JSON_WRITE_HEADERS, body: JSON.stringify({ accountId, databaseId }) });
      if (!response.ok) {
        const failure = await response.json() as { error?: string };
        const label = failure.error && Object.hasOwn(D1_FAILURE_LABELS, failure.error) ? D1_FAILURE_LABELS[failure.error as keyof typeof D1_FAILURE_LABELS] : 'Backup not started · try again';
        throw new ApiError(label, response.status);
      }
      return await response.json() as D1Receipt;
    }),
    fetchBingAiExportsHeld: bind(async (fetch: ApiTransport, signal?: AbortSignal): Promise<BingAiExportsHeld> => {
      const response = await fetch(BING_AI_EXPORTS_PATH, { headers: { accept: 'application/json' }, signal });
      if (!response.ok) throw new ApiError('Could not read Bing AI exports.', response.status);
      return await response.json() as BingAiExportsHeld;
    }),
    fetchBingAiExportRebuilds: bind(async (fetch: ApiTransport, batch: string, signal?: AbortSignal): Promise<BingAiExportRebuilds> => {
      const response = await fetch(`${BING_AI_EXPORTS_PATH}?batch=${batch}`, { headers: { accept: 'application/json' }, signal });
      if (!response.ok) throw new ApiError('Could not read the rebuilds.', response.status);
      return await response.json() as BingAiExportRebuilds;
    }),
    importBingAiExport: bind(async (fetch: ApiTransport, file: string, bytes: Uint8Array, { id: batch, more }: BingAiExportBatch): Promise<BingAiExportResult> => {
      const response = await fetch(BING_AI_EXPORTS_PATH, { method: 'POST', headers: JSON_WRITE_HEADERS, body: JSON.stringify({ file, contentBase64: base64Bytes(bytes), batch, more }) });
      if (response.status === 413) return { file, outcome: 'refused', error: 'too_large', detail: bingAiExportTooLarge(file, bytes.byteLength) };
      // Imported, unchanged and refused all answer one file's result; anything
      // else (signed out, unavailable) is not the import's answer.
      const answer = await response.json().catch(() => null) as BingAiExportResult | null;
      if (answer && typeof answer === 'object' && 'outcome' in answer) return answer;
      throw new ApiError('Not imported · try again', response.status);
    }),
    fetchDemoPresentation: bind(fetchDemoPresentationRequest),
    fetchPersonalProfile: bind((fetch: ApiTransport, signal?: AbortSignal) => personalProfileRequest(fetch, signal)),
    savePersonalDisplayName: bind((fetch: ApiTransport, displayName: string) => personalProfileRequest(fetch, undefined, displayName)),
    fetchMembers: bind((fetch: ApiTransport, after?: string, signal?: AbortSignal) => fetchMembershipsRequest(fetch, 'members', after, signal)),
    fetchInvitations: bind((fetch: ApiTransport, after?: string, signal?: AbortSignal) => fetchMembershipsRequest(fetch, 'invitations', after, signal)),
    manageMembership: bind(manageMembershipRequest),
    fetchConnectedAgents: bind(fetchConnectedAgentsRequest),
    disconnectAgent: bind(disconnectAgentRequest),
    beginGoogleOAuth: bind((fetch: ApiTransport, signal?: AbortSignal, provider: GoogleOAuthProvider = 'google', report?: ReportReturn) => beginGoogleOAuthRequest(fetch, entryOrigin, signal, provider, report)),
    fetchMediavineStatus: bind(fetchMediavineStatusRequest),
    syncMediavine: bind(syncMediavineRequest),
    saveMediavineSettings: bind(saveMediavineSettingsRequest),
    fetchWorkflows: bind(fetchWorkflowsRequest),
    fetchAnalysisWorkflows: bind((fetch: ApiTransport, signal?: AbortSignal) => analysisRequest<AnalysisWorkflowsResponse>(fetch, '', { signal })),
    fetchAnalysisWorkflow: bind((fetch: ApiTransport, id: string, signal?: AbortSignal) => analysisRequest<AnalysisWorkflowResponse>(fetch, analysisWorkflowPath(id), { signal })),
    fetchAnalysisRun: bind((fetch: ApiTransport, id: string, run: string, signal?: AbortSignal) => analysisRequest<{ run: AnalysisRun }>(fetch, analysisRunPath(id, run), { signal })),
    createAnalysisWorkflow: bind((fetch: ApiTransport, body: CreateAnalysisWorkflow, key: string) => analysisRequest<{ workflow: AnalysisWorkflow }>(fetch, '', { body, key })),
    setAnalysisWorkflowEnabled: bind((fetch: ApiTransport, id: string, body: { enabled: boolean; expectedVersion: number }) => analysisRequest<{ workflow: AnalysisWorkflow }>(fetch, `${analysisWorkflowPath(id)}/pause`, { body })),
    startAnalysisRun: bind((fetch: ApiTransport, id: string, body: { retryOf?: string; assignment?: number }, key: string) => analysisRequest<{ run: AnalysisRun }>(fetch, `${analysisWorkflowPath(id)}/runs`, { body, key })),
    completeAnalysisRun: bind((fetch: ApiTransport, id: string, run: string, body: AnalysisResult & { assignment: number }) => analysisRequest<{ run: AnalysisRun }>(fetch, `${analysisRunPath(id, run)}/complete`, { body })),
    fetchAgentWork: bind((fetch: ApiTransport, signal?: AbortSignal) => analysisRequest<AgentWorkResponse>(fetch, '/agent-work', { signal })),
    setAgentWorkPause: bind((fetch: ApiTransport, body: { expect: number; paused: boolean; product?: string }) => analysisRequest<{ pause: AgentWorkPause }>(fetch, '/agent-work', { body })),
    controlAgentRun: bind((fetch: ApiTransport, id: string, run: string, body: { action: RunAction; assignment: number; direction?: string; clientId?: string }) => analysisRequest<{ control: RunControlView }>(fetch, `${analysisRunPath(id, run)}/control`, { body })),
    fetchAnalysisAssignmentProjects: bind((fetch: ApiTransport, signal?: AbortSignal) => analysisRequest<{ projects: AnalysisAssignmentProject[] }>(fetch, '/assignments', { signal })),
    assignAnalysisRun: bind((fetch: ApiTransport, id: string, run: string, projectId: string) => analysisRequest<{ assignment: AnalysisAssignment }>(fetch, `${analysisRunPath(id, run)}/assignment`, { body: { projectId } })),
    reconcileAnalysisAssignment: bind((fetch: ApiTransport, id: string, run: string) => analysisRequest<{ assignment: AnalysisAssignment }>(fetch, `${analysisRunPath(id, run)}/assignment/reconcile`, { body: {} })),
    runLocalJob: bind(runLocalJobRequest),
    fetchInstallation: bind(fetchInstallationRequest),
    fetchWall: bind(fetchWallRequest),
    fetchWallFeed: bind(fetchWallFeedRequest),
    fetchPortfolioBrief: bind(fetchPortfolioBriefRequest),
    fetchIntegrationHealth: bind(fetchIntegrationHealthRequest),
    fetchGa4Realtime: bind(fetchGa4RealtimeRequest),
    fetchCalendarUpcoming: bind(fetchCalendarUpcomingRequest),
    fetchAssetDetail: bind(fetchAssetDetailRequest),
    fetchProductCover: bind(fetchProductCoverRequest),
    fetchWatchQueryHistory: bind(fetchWatchQueryHistoryRequest),
    fetchIntegrations: bind(fetchIntegrationsRequest),
    fetchSettings: bind(fetchSettingsRequest),
    fetchSettingsPreferences: bind(fetchSettingsPreferencesRequest),
    fetchTaskSource: bind(fetchTaskSourceRequest),
    fetchTaskService: bind(fetchTaskServiceRequest),
    registerNtasksApp: bind(registerNtasksAppRequest),
    fetchWork: bind(fetchWorkRequest),
    fetchAlertDaily: bind(fetchAlertDailyRequest),
    fetchAlertHistory: bind(fetchAlertHistoryRequest),
    fetchAlertRuleStats: bind(fetchAlertRuleStatsRequest),
    fetchRuleBacktest: bind(fetchRuleBacktestRequest),
    updateFlag: bind(updateFlagRequest),
    recordDecision: bind(recordDecisionRequest),
    saveProductGoal: bind(async (fetch: ApiTransport, asset: string, change: GoalWrite) => {
      const response = await fetch("/api/assets/" + encodeURIComponent(asset) + "/goal", {
        method: "POST", headers: JSON_WRITE_HEADERS, body: JSON.stringify(change),
      });
      if (!response.ok) throw await refusal(response, "Couldn’t save the workspace goal.");
      const saved = await response.json() as WorkspaceGoal;
      if (saved.version !== change.expect + 1 || typeof saved.goal !== "string" || !Array.isArray(saved.history) || saved.mayPublish !== false) {
        throw new ApiError("Couldn’t confirm the workspace goal.", response.status);
      }
      return saved;
    }),
    saveWeeklyPlan: bind(async (fetch: ApiTransport, change: PlanChange & { week: string; expect: number }) => {
      const response = await fetch("/api/weekly-plan", { method: "POST", headers: JSON_WRITE_HEADERS, body: JSON.stringify(change) });
      if (!response.ok) throw await refusal(response, "Couldn’t save the plan.");
      const saved = await response.json() as WeeklyPlan;
      if (saved.version !== change.expect + 1 || saved.week !== change.week || !Array.isArray(saved.choices) || saved.mayPublish !== false) {
        throw new ApiError("Couldn’t confirm the plan.", response.status);
      }
      return saved;
    }),
    fetchTaskNext: bind(async (fetch: ApiTransport, id: string, project: string, signal?: AbortSignal): Promise<TaskNext> => {
      const { task } = await fetchTaskRequest(fetch, id, signal, project);
      return { status: task.status, inNext: task.labels.includes("ntasks:next"), source: task.nextPlace?.source ?? null };
    }),
    setTaskNext: bind(async (fetch: ApiTransport, id: string, project: string, next: { queued: boolean; source: string; until?: string }, key: string) => {
      const response = await fetch(`/api/tasks/${encodeURIComponent(id)}`, { method: "PATCH",
        headers: { ...JSON_WRITE_HEADERS, "idempotency-key": key }, body: JSON.stringify({ project, next }) });
      if (!response.ok) throw await refusal(response, "Ntasks did not change Next.");
      await response.body?.cancel();
    }),
    saveSourceMatch: bind(async (fetch: ApiTransport, asset: string, answer: SourceMatchWrite) => {
      const response = await fetch("/api/assets/" + encodeURIComponent(asset) + "/source-match", {
        method: "POST", headers: JSON_WRITE_HEADERS, body: JSON.stringify(answer),
      });
      if (!response.ok) throw await refusal(response, "Couldn’t save the answer.");
      const saved = await response.json() as SourceMatches;
      if (saved.version !== answer.expect + 1 || !Array.isArray(saved.decisions)) {
        throw new ApiError("Couldn’t confirm the answer.", response.status);
      }
      return saved;
    }),
    saveReleaseRecovery: bind(async (fetch: ApiTransport, asset: string, change: RecoveryWrite) => {
      const response = await fetch("/api/assets/" + encodeURIComponent(asset) + "/recovery", {
        method: "POST", headers: JSON_WRITE_HEADERS, body: JSON.stringify(change),
      });
      if (!response.ok) throw await refusal(response, "Couldn’t save the release check.");
      const saved = await response.json() as ReleaseRecoveryView;
      if (saved.version !== change.expect + 1 || !Array.isArray(saved.items) || saved.mayPublish !== false) {
        throw new ApiError("Couldn’t confirm the release check.", response.status);
      }
      return saved;
    }),
    saveDelegation: bind(async (fetch: ApiTransport, asset: string, change: DelegationWrite) => {
      const response = await fetch("/api/assets/" + encodeURIComponent(asset) + "/delegation", {
        method: "POST", headers: JSON_WRITE_HEADERS, body: JSON.stringify(change),
      });
      if (!response.ok) throw await refusal(response, "Couldn’t save how far Notice may go.");
      const saved = await response.json() as ProductDelegation;
      if (saved.version !== change.expect + 1 || saved.saved?.choices[change.kind]?.level !== change.level || saved.mayPublish !== false) {
        throw new ApiError("Couldn’t confirm how far Notice may go.", response.status);
      }
      return saved;
    }),
    fetchFirstCheck: bind(async (fetch: ApiTransport, asset: string, signal?: AbortSignal) =>
      firstCheckAnswer(await fetch(firstCheckPath(asset), { headers: { accept: "application/json" }, signal }), "Couldn’t read this check.")),
    sendFirstCheck: bind(async (fetch: ApiTransport, asset: string, change: FirstCheckWrite) =>
      firstCheckAnswer(await fetch(firstCheckPath(asset), {
        method: "POST", headers: JSON_WRITE_HEADERS, body: JSON.stringify(change),
      }), "Couldn’t confirm this check.")),
    createAnnotation: bind(createAnnotationRequest),
    createWatchWindow: bind(createWatchWindowRequest),
    fetchConfigWritable: bind(fetchConfigWritableRequest),
    saveConfig: bind(saveConfigRequest),
    createAssetConfig: bind(createAssetConfigRequest),
    patchAssetColumn: bind(patchAssetColumnRequest),
    eraseAssetHistory: bind(eraseAssetHistoryRequest),
    downloadFigures: bind(downloadFiguresRequest),
    moveAsset: bind(moveAssetRequest),
    renameAsset: bind(renameAssetRequest),
    createAsset: bind(createAssetRequest),
    fetchSiteName: bind(fetchSiteNameRequest),
    clearDecision: bind(clearDecisionRequest),
    fetchFinancials: bind(fetchFinancialsRequest),
    fetchTasksCapabilities: bind(fetchTasksCapabilitiesRequest),
    fetchTaskProjects: bind(fetchTaskProjectsRequest),
    fetchTasks: bind(fetchTasksRequest),
    fetchAgentStats: bind(fetchAgentStatsRequest),
    fetchTask: bind(fetchTaskRequest),
    createTask: bind(createTaskRequest),
    fetchIntegrationProviders: bind(fetchIntegrationProvidersRequest),
    fetchTempoMppSetup: bind(fetchTempoMppSetupRequest),
    saveProviderCredential: bind(saveProviderCredentialRequest),
    saveProviderExpiry: bind(saveProviderExpiryRequest),
    deleteProviderCredential: bind(deleteProviderCredentialRequest),
    testProviderCredential: bind(testProviderCredentialRequest),
    connectProviderCredential: bind(connectProviderCredentialRequest),
    discoverModelProvider: bind(discoverModelProviderRequest),
    saveModelOutputTokens: bind(saveModelOutputTokensRequest),
    saveSiteToken: bind(saveSiteTokenRequest),
    deleteSiteToken: bind(deleteSiteTokenRequest),
    fetchProviderSites: bind(fetchProviderSitesRequest),
    collectProviderSites: bind(collectProviderSitesRequest),
    readSiteIcons: bind(readSiteIconsRequest),
    fetchViewPreference: bind(fetchViewPreferenceRequest),
    saveViewPreference: bind(saveViewPreferenceRequest),
    fetchGoogleProperties: bind(fetchGooglePropertiesRequest),
    fetchEnvImportAvailability: bind(fetchEnvImportAvailabilityRequest),
    importEnvCredentials: bind(importEnvCredentialsRequest),
  });
}
export type TowerApi = ReturnType<typeof createApi>;

// Compatibility only: hosted callers must use their owner's createApi instance.
export const {
  fetchSiteReportGrant,
  issueSiteReportToken,
  revokeSiteReportToken,
  fetchD1Status,
  saveD1Selection,
  exportD1Database,
  fetchBingAiExportsHeld,
  fetchBingAiExportRebuilds,
  importBingAiExport,
  fetchDemoPresentation,
  fetchMembers,
  fetchPersonalProfile,
  savePersonalDisplayName,
  fetchInvitations,
  manageMembership,
  fetchConnectedAgents,
  disconnectAgent,
  beginGoogleOAuth,
  fetchMediavineStatus,
  syncMediavine,
  saveMediavineSettings,
  fetchWorkflows,
  fetchAnalysisWorkflows,
  fetchAnalysisWorkflow,
  fetchAnalysisRun,
  createAnalysisWorkflow,
  setAnalysisWorkflowEnabled,
  startAnalysisRun,
  completeAnalysisRun,
  fetchAgentWork,
  setAgentWorkPause,
  controlAgentRun,
  fetchAnalysisAssignmentProjects,
  assignAnalysisRun,
  reconcileAnalysisAssignment,
  runLocalJob,
  fetchInstallation,
  fetchWall,
  fetchWallFeed,
  fetchPortfolioBrief,
  fetchIntegrationHealth,
  fetchGa4Realtime,
  fetchCalendarUpcoming,
  fetchAssetDetail,
  fetchProductCover,
  fetchWatchQueryHistory,
  fetchIntegrations,
  fetchSettings,
  fetchSettingsPreferences,
  fetchTaskSource,
  fetchTaskService,
  registerNtasksApp,
  fetchWork,
  fetchAlertDaily,
  fetchAlertHistory,
  fetchAlertRuleStats,
  fetchRuleBacktest,
  updateFlag,
  recordDecision,
  saveProductGoal,
  saveWeeklyPlan,
  fetchTaskNext,
  setTaskNext,
  saveSourceMatch,
  saveReleaseRecovery,
  saveDelegation,
  fetchFirstCheck,
  sendFirstCheck,
  createAnnotation,
  createWatchWindow,
  fetchConfigWritable,
  saveConfig,
  createAssetConfig,
  patchAssetColumn,
  eraseAssetHistory,
  downloadFigures,
  moveAsset,
  renameAsset,
  createAsset,
  fetchSiteName,
  clearDecision,
  fetchFinancials,
  fetchTasksCapabilities,
  fetchTaskProjects,
  fetchTasks,
  fetchAgentStats,
  fetchTask,
  createTask,
  fetchIntegrationProviders,
  fetchTempoMppSetup,
  saveProviderCredential,
  saveProviderExpiry,
  deleteProviderCredential,
  testProviderCredential,
  connectProviderCredential,
  discoverModelProvider,
  saveModelOutputTokens,
  saveSiteToken,
  deleteSiteToken,
  fetchProviderSites,
  collectProviderSites,
  readSiteIcons,
  fetchViewPreference,
  saveViewPreference,
  fetchGoogleProperties,
  fetchEnvImportAvailability,
  importEnvCredentials,
} = createApi(demoFetch);

/** Chunked: spreading a large array into String.fromCharCode exceeds the
 * argument limit. */
function base64Bytes(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}
