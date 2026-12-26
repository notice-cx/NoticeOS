// POST /api/mcp — the OS's read models, spoken to agents.
//
// 1. No settings change and no collection from here. An agent may submit its
//    own analysis result and propose search terms to track; a person accepts
//    or declines a proposal in the Tower, and collection (which spends money)
//    stays behind ingest's lane lock and budget gate.
// 2. Honest nulls: unknown is never flattened to false; builder output passes
//    through untidied.
// 3. One vocabulary: the decision-lane words the Tower shows the operator.
// 4. No new queries: every tool composes an existing builder, and
//    `property_history` groups the same financial_ledger view by source.
//
// Hosted requests use fresh evidence.read admission for the selected workspace
// on Tower and every ingest receiver. The fixed demo exposes stored tools only.
// The explicit standalone adapter retains its existing local read surface; a
// private Service Binding is transport, never hosted authority.

import type { TowerConfig } from "./config-source";
import type { ScheduleOverrides } from "../../../scripts/scheduled-jobs.mjs";
import type {
  Ga4EventParamsConfig,
  PullConfigEntry,
  SerpPanelConfig,
  SignalPanelsConfig,
  ValueEventsConfig,
} from "./asset-config";
import { buildAssetDetailPayload } from "./asset-detail-payload";
import type { WorkspaceStore } from "@noticeos/postgres";
import { JSON_HEADERS } from "./http";
import { buildWallPayload } from "./wall-payload";
import { revenueCalendarDate } from "../shared/daily-revenue";
import { listedAssets } from "./asset-registry";
import { assetRemoved } from "../shared/asset-removal";
import { PORTFOLIO_HISTORY_DAYS, readPortfolioSummary, type PortfolioSummaryStore } from './portfolio-summary';
import {
  loadPropertyHistories, PROPERTY_HISTORY_MAX_DAYS, PROPERTY_HISTORY_MAX_MONTHS, summarizePropertyHistory,
} from "./property-history";
import type { CountersConfig } from "./counters";
import type { DashboardConfig } from "../shared/dashboard";
import type { IntegrationsConfig } from "../shared/integrations";
import { DEMO_READ_ONLY, demoMcpRequestAllowed, type DemoViewerDescriptor } from '../shared/demo-viewer';
import { AGENT_SERVER_INFO } from "../../../scripts/agent-access.mjs";
import { ACTOR_HEADER, actorOf, McpToolError, serveMcp } from "../../../scripts/mcp-protocol.mjs";
import { READ_MODEL_TOOLS } from "../../../scripts/read-model-tools.mjs";
import { PROPOSE_SEARCH_TERMS, PROPOSE_SEARCH_TERMS_TOOL } from "../../../scripts/search-term-tools.mjs";
import {
  SEARCH_TERM_COLLECTION, searchTermSettingsPath, searchTermsReport,
  type ProposeSearchTermsInput, type ProposeSearchTermsResult, type SearchTermRequest,
} from "@noticeos/contract/search-terms";
import { JOURNEY_READ_TOOL, journeyRefusal } from "../../../scripts/journey-mcp.mjs";
import { createJourneyManagement, type JourneyDocument } from "../../../scripts/journey-management.mjs";
import { analysisId } from "../../../scripts/analysis-workflow-request.mjs";
import type { WorkspaceContext } from "../../../scripts/workspace-admission.mjs";
import { AnalysisWorkflowRefused, completeAnalysisWorkflowRun, readAnalysisWorkflowRun } from "./analysis-workflow-store";

/** The transport, both MCP protocol eras, is shared with the hosted task
 * endpoint (scripts/mcp-protocol.mts), and so is the name it answers with: the
 * product's, never an asset's id. */
const INSTRUCTIONS =
  "Read models for the assets under management. Start with list_properties.";
/** The stored-read classifier's own bound (scripts/workspace-operations.mts). */
const BODY_BYTES = 256 * 1024;

/** Declared structurally so this file stays free of Workers globals. */
export interface McpIngest {
  researchLookup(query: {
    provider: "dataforseo";
    endpoint: string;
    params: unknown;
    windowDays?: number;
  }, originalProof?: Request): Promise<{
    asset: string | null;
    endpoint: string;
    question: string;
    costUsd: number;
    objectKey: string | null;
    actor: string;
    boughtAt: string;
    ageDays: number;
  } | null>;
  proposeSearchTerms(input: ProposeSearchTermsInput, originalProof?: Request): Promise<ProposeSearchTermsResult>;
}

export interface McpDeps {
  now: Date;
  /** config/constants.json `monthly_caps`, the shape both builders take. */
  monthlyCaps: { dataUsd: number };
  /** config/constants.json `flag_defaults`, verbatim (snake_case keys). */
  flagDefaults: Record<string, number | string>;
  operatorRateUsdPerMin: number;
  findingFloorUsd?: number;
  counters: CountersConfig;
  integrations: IntegrationsConfig;
  /** False when `integrations` is the built-in copy, not the saved one. */
  assetListSaved?: boolean;
  pullConfig: PullConfigEntry[];
  dashboard: DashboardConfig;
  serpPanel: SerpPanelConfig;
  /** config/signal-panels.json `assets`, verbatim. */
  signalPanels: SignalPanelsConfig;
  /** config/value-events.json and config/ga4-custom-dimensions.json `assets`,
   * verbatim, so `property_report` shows the declarations the operator sees. */
  valueEvents: ValueEventsConfig;
  ga4EventParams: Ga4EventParamsConfig;
  /** config/constants.json `os_time_zone` as saved: money days on the
   * operator's clock, as the Wall reads them. */
  osTimeZone: string;
  /** config/constants.json `no_nightly_report` as saved. */
  noNightlyReport?: readonly string[] | null;
  /** config/constants.json `schedules` as saved, as the runner arms them. */
  schedules?: ScheduleOverrides | null;
  /** The private INGEST Service Binding, or null where it is not bound. */
  ingest: McpIngest | null;
  portfolioSummary?: PortfolioSummaryStore;
  /** Hosted only: the saved journeys document, null where none is stored.
   * Elsewhere the standalone endpoint answers `get_journeys` itself. */
  journeyDocument?: JourneyDocument | null;
}

/** Both entry profiles use the same released read-model configuration. */
export function mcpDependencies(cfg: TowerConfig, ingest: McpIngest | null, now = new Date()): McpDeps {
  return { now, monthlyCaps: cfg.monthlyCaps, flagDefaults: cfg.flagDefaults,
    operatorRateUsdPerMin: cfg.operatorRateUsdPerMin, findingFloorUsd: cfg.findingFloorUsd, counters: cfg.counters,
    integrations: cfg.integrations, assetListSaved: cfg.assetListSaved, pullConfig: cfg.pullConfig, dashboard: cfg.dashboard,
    serpPanel: cfg.serpPanel, signalPanels: cfg.signalPanels, valueEvents: cfg.valueEvents,
    ga4EventParams: cfg.ga4EventParams, osTimeZone: cfg.osTimeZone,
    noNightlyReport: cfg.noNightlyReport, schedules: cfg.schedules, ingest };
}

interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Readonly<Record<string, unknown>>;
  run(
    store: WorkspaceStore,
    deps: McpDeps,
    args: Record<string, unknown>,
  ): Promise<unknown>;
}

/** An optional whole-number argument in [min, max], or its default. */
function wholeNumber(args: Record<string, unknown>, name: string, min: number, max: number, fallback: number): number {
  const value = args[name];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new McpToolError(`\`${name}\` must be a whole number from ${min} to ${max}`);
  }
  return value;
}

/** The days `list_properties` totals each property over. */
const LIST_DAYS = PORTFOLIO_HISTORY_DAYS;
/** A property's totals over those days, or null for a property the history
 * read did not reach. */
const summaryOf = (history: Parameters<typeof summarizePropertyHistory>[0] | undefined) =>
  history ? summarizePropertyHistory(history) : null;

function requireAsset(args: Record<string, unknown>): string {
  const asset = args.asset;
  if (typeof asset !== "string" || asset.length === 0) {
    throw new McpToolError("`asset` is required and must be an asset id");
  }
  return asset;
}

const RUNS: Record<string, ToolDefinition["run"]> = {
  async list_properties(store, deps) {
    const saved = deps.portfolioSummary
      ? await readPortfolioSummary(store, deps.portfolioSummary, { ...wallOptions(deps), reportGa4Today: true })
      : null;
    const [wall, histories] = saved ? [saved.wall, null] : await Promise.all([
      buildWallPayload(store, wallOptions(deps)),
      loadPropertyHistories(store, { now: deps.now, days: LIST_DAYS, months: 0, osTimeZone: deps.osTimeZone }),
    ]);
    return {
      generatedAt: wall.generatedAt,
      ...(wall.portfolioSummary ? { portfolioSummary: wall.portfolioSummary } : {}),
      portfolio: wall.portfolio,
      ledgerRecordedAt: wall.ledgerRecordedAt,
      properties: wall.assets.map((card) => ({
        asset: card.id,
        assetType: card.assetType,
        displayName: card.displayName,
        status: card.status,
        senseOnly: card.senseOnly,
        worstSeverity: card.worstSeverity,
        openError: card.openError,
        openWarn: card.openWarn,
        // Reconciled and reported stay apart, as the card shows them: their
        // sum is a number the ledger never booked.
        netPeriod: card.netPeriod,
        booked: card.booked,
        forecast: card.forecast,
        // Yesterday's figure on its sources' clock, and the last 28 days in
        // totals, each source and each provider named.
        yesterdayRevenue: card.dailyRevenue ?? null,
        ...(card.reportedGa4Day ? { reportedGa4Day: card.reportedGa4Day } : {}),
        last28Days: saved?.histories.get(card.id) ?? summaryOf(histories?.get(card.id)),
      })),
      attention: wall.attention,
    };
  },
  async property_report(store, deps, args) {
    const asset = requireAsset(args);
    const payload = await buildAssetDetailPayload(store, asset, {
      now: deps.now,
      flagDefaults: deps.flagDefaults,
      pullConfig: deps.pullConfig,
      monthlyCaps: deps.monthlyCaps,
      operatorRateUsdPerMin: deps.operatorRateUsdPerMin,
      findingFloorUsd: deps.findingFloorUsd,
      integrations: deps.integrations,
      assetListSaved: deps.assetListSaved,
      counters: deps.counters,
      serpPanel: deps.serpPanel,
      signalPanels: deps.signalPanels,
      valueEvents: deps.valueEvents,
      ga4EventParams: deps.ga4EventParams,
      osTimeZone: deps.osTimeZone,
      noNightlyReport: deps.noNightlyReport,
      dashboard: deps.dashboard,
      schedules: deps.schedules,
    });
    if (payload === null) {
      throw new McpToolError(
        `no asset with id ${asset} — call list_properties for the ids in use`,
      );
    }
    return payload;
  },
  async property_history(store, deps, args) {
    const asset = args.asset === undefined ? undefined : requireAsset(args);
    const days = wholeNumber(args, "days", 1, PROPERTY_HISTORY_MAX_DAYS, LIST_DAYS);
    const months = wholeNumber(args, "months", 0, PROPERTY_HISTORY_MAX_MONTHS, 12);
    const [histories, listed] = await Promise.all([
      loadPropertyHistories(store, { now: deps.now, days, months, osTimeZone: deps.osTimeZone, ...(asset ? { asset } : {}) }),
      // With no asset named, the properties `list_properties` lists: no
      // System and no removed asset. A named one answers whatever it is, as
      // its page does: a removed asset's history is kept.
      asset === undefined ? portfolioAssetIds(store, deps) : null,
    ]);
    if (asset !== undefined && !histories.has(asset)) {
      throw new McpToolError(`no asset with id ${asset} — call list_properties for the ids in use`);
    }
    const properties = [...histories.values()].filter((history) => listed === null || listed.has(history.asset));
    return { generatedAt: deps.now.toISOString(), days, months, properties };
  },
  async search_terms(store, deps, args) {
    const asset = requireAsset(args);
    const listed = await portfolioAssetIds(store, deps);
    if (!listed.has(asset)) throw new McpToolError(`no asset with id ${asset} — call list_properties for the ids in use`);
    return searchTermsReport(deps.serpPanel, asset, revenueCalendarDate(deps.now, deps.osTimeZone));
  },
  async research_lookup(_store, deps, args) {
    if (deps.ingest === null) {
      throw new McpToolError(
        "the research log is not reachable from this deployment",
      );
    }
    if (typeof args.endpoint !== "string" || args.endpoint.length === 0) {
      throw new McpToolError("`endpoint` is required");
    }
    if (args.params === undefined) {
      // Never defaulted to {}: every caller who omitted it would collide on
      // one hash, and the second would "reuse" an answer to a question it
      // never asked.
      throw new McpToolError(
        "`params` is required — it is what makes this question distinct",
      );
    }
    const prior = await deps.ingest.researchLookup({
      provider: "dataforseo",
      endpoint: args.endpoint,
      params: args.params,
      windowDays:
        typeof args.windowDays === "number" && args.windowDays > 0
          ? args.windowDays
          : undefined,
    });
    return {
      found: prior !== null,
      prior,
      // Explicit rather than implied by `found`: the agent states its choice.
      guidance:
        prior === null
          ? "Not bought recently. Buy it, then record the purchase via POST /api/research-log on the ingest worker."
          : `Bought ${prior.ageDays} day(s) ago by ${prior.actor} for $${prior.costUsd}. Read the archived answer at ${prior.objectKey ?? "(not archived)"} and say you are reusing it.`,
    };
  },
};
/** The ids of the properties `list_properties` lists: every asset but the
 * System and the removed ones. */
async function portfolioAssetIds(store: WorkspaceStore, deps: McpDeps): Promise<Set<string>> {
  const assets = await listedAssets(store, { integrations: deps.integrations, assetListSaved: deps.assetListSaved ?? true }, "asset_id");
  return new Set(assets.filter((asset) => !asset.isOs).map((asset) => asset.id));
}

const TOOLS: ToolDefinition[] = READ_MODEL_TOOLS.map((tool) => ({ ...tool, run: RUNS[tool.name]! }));
/** The journeys an asset has, as the standalone endpoint answers them. */
const JOURNEYS: ToolDefinition = {
  name: JOURNEY_READ_TOOL.name, description: JOURNEY_READ_TOOL.description, inputSchema: JOURNEY_READ_TOOL.inputSchema,
  async run(store, deps, args) {
    const reply = await createJourneyManagement({
      async read(asset) {
        const [row] = await store.read((tx) =>
          tx.query<{ status: string }>("SELECT status FROM noticeos.assets WHERE asset_id = $1", [asset]));
        return { known: row !== undefined, document: deps.journeyDocument ?? null,
          removed: row !== undefined && assetRemoved(row.status, asset, deps.integrations, deps.assetListSaved ?? true) };
      },
      apply: () => Promise.reject(new Error("Agents only read journeys here.")),
    }).get(requireAsset(args));
    if (reply.status !== 200) throw new McpToolError(journeyRefusal(reply.status, reply.body));
    return reply.body;
  },
};
export const isJourneyMcpTool = (name: string | null): boolean => name === JOURNEYS.name;

/** Files a proposal through the ingest, which builds the one settings write it
 * is. `actor` is the standalone caller's name; a hosted ingest takes the
 * actor from the caller's token instead. */
const proposeSearchTerms = (actor: string | null): ToolDefinition => ({
  name: PROPOSE_SEARCH_TERMS, description: PROPOSE_SEARCH_TERMS_TOOL.description, inputSchema: PROPOSE_SEARCH_TERMS_TOOL.inputSchema,
  async run(_store, deps, args) {
    if (actor === null) throw new McpToolError(`the ${ACTOR_HEADER} header is not a name a record can hold`);
    if (deps.ingest === null) throw new McpToolError("proposals are not reachable from this deployment");
    const { asset, terms, reason, until } = args;
    if (typeof asset !== "string" || !Array.isArray(terms) || typeof reason !== "string") {
      throw new McpToolError("`asset`, `terms` and `reason` are required");
    }
    const request = { asset, terms, reason, ...(until === undefined ? {} : { until }) } as SearchTermRequest;
    const result = await deps.ingest.proposeSearchTerms({ ...request, actor });
    if (!result.ok) {
      const skipped = result.skipped.map(({ term, because }) => `${term} (${because === "tracked" ? "already tracked" : "already waiting"})`);
      throw new McpToolError(`${result.detail}. Nothing was proposed.${skipped.length > 0 ? ` Left out: ${skipped.join(", ")}.` : ""}`);
    }
    return {
      status: "pending", proposal: result.proposal, estimatedCost: result.estimatedCost, collection: SEARCH_TERM_COLLECTION,
      skipped: result.skipped,
      reviewAt: searchTermSettingsPath(asset),
      guidance: "Waiting for the owner, who accepts or declines it under Tracked search terms on the asset's Settings tab (reviewAt). Nothing is collected or billed until it is accepted.",
    };
  },
});
export const isProposalMcpTool = (name: string | null): boolean => name === PROPOSE_SEARCH_TERMS;

function wallOptions(deps: McpDeps) {
  return {
    now: deps.now,
    constants: deps.monthlyCaps,
    integrations: deps.integrations,
    assetListSaved: deps.assetListSaved,
    pullConfig: deps.pullConfig,
    dashboard: deps.dashboard,
    serpPanel: deps.serpPanel,
    osTimeZone: deps.osTimeZone,
    noNightlyReport: deps.noNightlyReport,
    counters: deps.counters,
    schedules: deps.schedules,
  };
}

const ANALYSIS_KEYS = Object.freeze({ workflowId: { type: 'string', format: 'uuid' }, runId: { type: 'string', format: 'uuid' } });
const ANALYSIS_READ = {
  name: 'read_analysis_run',
  description: 'Read the runbook, frozen evidence and current result of an analysis run in the selected workspace.',
  inputSchema: { type: 'object', properties: ANALYSIS_KEYS, required: ['workflowId', 'runId'], additionalProperties: false },
};
const ANALYSIS_COMPLETE = {
  name: 'complete_analysis_run',
  description: 'Record one sourced result for a saved run. Use citation IDs from that run. This does not collect data or create tasks.',
  inputSchema: {
    type: 'object', required: ['workflowId', 'runId', 'result'], additionalProperties: false,
    properties: { ...ANALYSIS_KEYS, result: {
      type: 'object', required: ['outcome', 'summary', 'findings'], additionalProperties: false,
      properties: {
        outcome: { enum: ['findings', 'no-action', 'insufficient-evidence', 'failed'] },
        summary: { type: 'string', maxLength: 2_000 },
        findings: { type: 'array', maxItems: 20, items: {
          type: 'object', required: ['title', 'detail', 'citationIds'], additionalProperties: false,
          properties: { title: { type: 'string', maxLength: 160 }, detail: { type: 'string', maxLength: 1_000 },
            citationIds: { type: 'array', uniqueItems: true, minItems: 1, maxItems: 12, items: { type: 'string' } } },
        } },
      },
    } },
  },
};

export function isAnalysisMcpTool(name: string | null): boolean {
  return name === ANALYSIS_READ.name || name === ANALYSIS_COMPLETE.name;
}

export async function handleMcpRequest(
  request: Request,
  store: WorkspaceStore,
  deps: McpDeps | null,
  viewer: DemoViewerDescriptor | null = null,
  /** Absent only from the standalone entry, which admits no one by token. */
  authority?: WorkspaceContext,
): Promise<Response> {
  const allowed = authority?.allowedActions;
  const analysis = authority?.principalKind === 'agent' && authority.agentClientId ? authority : null;
  // Hosted, only an agent that may submit a review proposes; standalone, whoever
  // reaches the Tower, under the name the request gives; never the demo.
  const proposals = viewer ? null : authority === undefined ? proposeSearchTerms(actorOf(request))
    : analysis?.allowedActions.includes('analysis.complete') ? proposeSearchTerms(analysis.principalId) : null;
  const tools = [
    ...(!allowed || allowed.includes('evidence.read') ? TOOLS : []),
    // The demo offers no journeys, and refuses a request before anything reads its store.
    ...(!viewer && (deps?.journeyDocument !== undefined || authority?.entryProfile === 'hosted' && allowed?.includes('evidence.read')) ? [JOURNEYS] : []),
    ...(proposals ? [proposals] : []),
    ...(analysis && allowed?.includes('analysis.read') ? [ANALYSIS_READ] : []),
    ...(analysis && allowed?.includes('analysis.complete') ? [ANALYSIS_COMPLETE] : []),
  ];
  return serveMcp(request, {
    info: AGENT_SERVER_INFO,
    instructions: INSTRUCTIONS,
    // Only tools. Declaring resources or prompts we do not serve would make a
    // client probe for capabilities that answer nothing.
    tools,
    // A failure the caller can act on is an McpToolError, returned as a
    // result with `isError` so a model can read it and correct itself; any
    // other fault is logged by name and never echoed, because its message can
    // carry SQL and binding internals that a model would repeat.
    async call(name, args) {
      if (!isAnalysisMcpTool(name)) {
        if (!deps) throw new McpToolError('The requested report is unavailable.');
        return (isJourneyMcpTool(name) ? JOURNEYS : isProposalMcpTool(name) ? proposals! : TOOLS.find(tool => tool.name === name)!).run(store, deps, args);
      }
      const { workflowId, runId } = args;
      if (!analysis?.agentClientId || !analysisId(workflowId) || !analysisId(runId)) throw new McpToolError('Select the workspace and saved analysis run.');
      try {
        const run = name === ANALYSIS_READ.name ? await readAnalysisWorkflowRun(store, workflowId, runId)
          : await completeAnalysisWorkflowRun(store, workflowId, runId, args.result, {
            principalId: analysis.principalId, clientId: analysis.agentClientId,
          });
        return { run };
      } catch (error) {
        if (error instanceof AnalysisWorkflowRefused) throw new McpToolError(error.code);
        throw error;
      }
    },
  }, {
    maxBytes: BODY_BYTES,
    screen: (body) => demoMcpRequestAllowed(viewer, body) ? null
      : Response.json({ error: 'demo_read_only', detail: DEMO_READ_ONLY }, { status: 403, headers: JSON_HEADERS }),
  });
}

/** Exported for the suite: the tool surface, so a test can assert it is whole. */
export const MCP_TOOL_NAMES = TOOLS.map((tool) => tool.name);
