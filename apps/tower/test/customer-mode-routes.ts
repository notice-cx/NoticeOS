// Every address the standalone app answers, and what customer mode (the
// `hosted` profile) does with it. customer-mode-routes.test.ts finds the
// addresses in the source and fails when one is not listed here, when a
// `served` row is refused, or when a row that is not served is answered.

export type Role = "owner" | "operator" | "viewer";

/** A request the address accepts, so a refusal is about access and not its shape. */
interface Sample {
  readonly query?: string;
  readonly body?: unknown;
  /** The task board names its workspace in its own bearer header. */
  readonly board?: true;
}

export type CustomerMode =
  /** `from` is the least role that may use it; `demo` also admits the public demo. */
  | { readonly is: "served"; readonly from: Role; readonly demo?: true }
  /** Answered before a workspace is chosen, by a check of its own. */
  | { readonly is: "own check"; readonly why: string }
  /** Nobody can use it in customer mode, on purpose. */
  | { readonly is: "left out"; readonly why: string }
  /** Standalone has it and customer mode does not yet. */
  | { readonly is: "missing"; readonly why: string };

export interface StandaloneRoute extends Sample {
  /** Method and path; a `:name` segment stands for one value. */
  readonly route: string;
  readonly customer: CustomerMode;
}

const DIGEST = "a".repeat(64);
const ACCOUNT = "b".repeat(32);
const DATABASE = "00000000-0000-4000-8000-0000000000d1";

const served = (from: Role, route: string, sample: Sample = {}): StandaloneRoute => ({ route, ...sample, customer: { is: "served", from } });
const read = (route: string, sample: Sample = {}): StandaloneRoute => ({ route, ...sample, customer: { is: "served", from: "viewer", demo: true } });
const ownCheck = (route: string, why: string, sample: Sample = {}): StandaloneRoute => ({ route, ...sample, customer: { is: "own check", why } });
const leftOut = (route: string, why: string, sample: Sample = {}): StandaloneRoute => ({ route, ...sample, customer: { is: "left out", why } });

const operationOn = (op: object) => ({ body: { ops: [op] } });

export const STANDALONE_ROUTES: readonly StandaloneRoute[] = [
  // Home, the Wall, Revenue and the alert pages.
  read("GET /api/wall"),
  read("GET /api/wall/feed"),
  read("GET /api/financials"),
  read("GET /api/alerts/daily"),
  read("GET /api/alerts/history"),
  read("GET /api/alerts/rules"),
  read("POST /api/alerts/backtest", { body: { asset: "example.com", ruleId: "pulse_gap", config: { alpha: 0.05, maxWindowDays: 14 } } }),
  served("operator", "PATCH /api/flags/:number", { body: { action: "snooze", until: "2026-10-01" } }),
  // The live count asks Google at most once every two minutes per site, and the Today chart's
  // processed minutes at most once every ten. Customer mode keeps each site's live 30 minutes
  // for two days, in their own table, to fill the hours Google has not processed yet; the
  // scheduled `ga4-realtime` job reads them every 20 minutes while no Wall is open.
  served("operator", "GET /api/ga4/realtime"),
  served("operator", "GET /api/calendar/upcoming"),
  served("viewer", "GET /api/portfolio-brief"),
  leftOut("GET /api/changes", "Pages in customer mode ask again on a timer instead of holding a stream open."),

  // Sites.
  served("operator", "POST /api/assets", { body: { id: "example.com", displayName: "Example", domain: "example.com", status: "live", senseOnly: false } }),
  read("GET /api/assets/:asset"),
  read("GET /api/assets/:asset?cover", { query: `?cover=${DIGEST}` }),
  served("operator", "PATCH /api/assets/:asset", { body: { column: "status", value: "live", expect: "baselining" } }),
  served("operator", "PATCH /api/assets/:asset/order", { body: { to: 1 } }),
  served("operator", "POST /api/assets/:asset/erase", { body: { confirm: "example.com" } }),
  read("GET /api/assets/:asset/brief"),
  served("operator", "POST /api/assets/:asset/brief", { body: { createdAt: "2026-09-01T00:00:00.000Z", expect: 0, save: true } }),
  served("operator", "POST /api/assets/:asset/icons", { body: {} }),
  served("owner", "GET /api/assets/:asset/figures"),
  served("operator", "POST /api/assets/:asset/decisions", { body: { kind: "query", key: "example", status: "ignored" } }),
  served("operator", "DELETE /api/assets/:asset/decisions", { body: { kind: "query", key: "example" } }),
  served("operator", "POST /api/assets/:asset/annotations", { body: { kind: "deploy", at: "2026-09-01T00:00:00Z" } }),
  served("operator", "POST /api/assets/:asset/watch-windows", { body: { metric: "clicks" } }),
  read("GET /api/assets/:asset/watch-query-history", { query: "?metric=clicks&query=example" }),
  leftOut("GET /api/assets/:asset/journeys", "Only agents ask this, and in customer mode the get_journeys tool of the agent connection answers them."),
  leftOut("PUT /api/assets/:asset/journeys/:journey", "Only agents save here, and in customer mode no agent may change what is measured.", { body: { journey: { id: "example" } } }),
  served("operator", "GET /api/site-name", { query: "?domain=example.com" }),

  // Settings.
  read("GET /api/settings"),
  read("GET /api/config"),
  served("operator", "PUT /api/config", operationOn({ kind: "file-json-set", file: "config/constants.json", pointer: "/os_time_zone", value: "UTC", expect: "UTC" })),
  leftOut("GET /api/installation", "Shows the folder, ports and app version of the operator's own computer, which a customer workspace does not have."),

  // Tasks.
  read("GET /api/work"),
  read("GET /api/task-source"),
  served("viewer", "GET /api/tasks/capabilities"),
  served("viewer", "GET /api/tasks/agent-stats"),
  served("viewer", "GET /api/tasks/service"),
  served("operator", "POST /api/tasks/service/app", { body: {} }),
  served("viewer", "GET /api/tasks", { board: true }),
  served("operator", "POST /api/tasks", { board: true, body: {} }),
  served("viewer", "GET /api/tasks/:task", { board: true }),
  served("viewer", "GET /api/tasks/:task/history", { board: true }),
  served("operator", "POST /api/tasks/:task/comments", { board: true, body: {} }),
  served("operator", "POST /api/tasks/:task/close", { board: true, body: {} }),
  served("operator", "POST /api/tasks/:task/respond", { board: true, body: {} }),
  served("operator", "POST /api/tasks/:task/choose", { board: true, body: {} }),
  served("operator", "POST /api/tasks/:task/dismiss", { board: true, body: {} }),
  served("operator", "POST /api/tasks/:task/dispute", { board: true, body: {} }),
  served("operator", "POST /api/gates/:task/resolve", { board: true, body: {} }),

  // Workflows.
  read("GET /api/workflows"),
  read("GET /api/scheduled-jobs"),
  served("operator", "POST /api/workflows", { body: { id: "freshness" } }),

  // Integrations.
  read("GET /api/integrations"),
  read("GET /api/integrations/health"),
  read("GET /api/integrations/providers"),
  served("operator", "GET /api/integrations/:provider/sites"),
  served("operator", "POST /api/integrations/:provider/collect", { body: { assets: ["example.com"] } }),
  served("operator", "POST /api/integrations/:provider/test", { body: {} }),
  served("operator", "PUT /api/integrations/:provider/credential", { body: { fields: {} } }),
  served("operator", "DELETE /api/integrations/:provider/credential"),
  served("operator", "PUT /api/integrations/:provider/expiry", { body: { expiresAt: null } }),
  served("operator", "POST /api/integrations/:provider/connect", { body: { fields: {} } }),
  served("operator", "PUT /api/integrations/:provider/site-token", { body: { asset: "example.com", token: "example" } }),
  served("operator", "GET /api/integrations/google/properties"),
  served("operator", "POST /api/integrations/google/oauth/start"),
  ownCheck("GET /api/integrations/google/oauth/callback", "Google returns here; the one-use state saved at the start names the person and workspace."),
  served("operator", "POST /api/integrations/adsense/oauth/start"),
  ownCheck("GET /api/integrations/adsense/oauth/callback", "Google returns here; the one-use state saved at the start names the person and workspace."),
  served("viewer", "GET /api/integrations/mediavine/status", { query: "?asset=example.com" }),
  served("operator", "PUT /api/integrations/mediavine/settings", { body: { asset: "example.com", siteId: "example", enabled: true } }),
  served("operator", "POST /api/integrations/mediavine/sync", { body: { asset: "example.com" } }),
  read("GET /api/integrations/bing-webmaster/ai-exports"),
  served("operator", "POST /api/integrations/bing-webmaster/ai-exports", { body: { file: "example.csv", contentBase64: "" } }),
  read("GET /api/integrations/cloudflare/d1"),
  served("operator", "GET /api/integrations/cloudflare/d1?view=databases", { query: "?view=databases" }),
  served("operator", "PUT /api/integrations/cloudflare/d1", { body: { version: 1, accountId: ACCOUNT, targets: [{ databaseId: DATABASE, asset: "example.com" }] } }),
  served("operator", "POST /api/integrations/cloudflare/d1", { body: { accountId: ACCOUNT, databaseId: DATABASE } }),
  served("operator", "GET /api/integrations/tempo-mpp"),
  served("operator", "POST /api/integrations/local-model/models", { body: { fields: { LOCAL_MODEL_BASE_URL: "https://models.example.com/v1/" } } }),
  served("operator", "PUT /api/integrations/local-model/budget", { body: { modelOutputTokens: 1024 } }),
  leftOut("GET /api/integrations/import-env", "Copies keys from an old .env file on the operator's computer, which a customer workspace does not have."),
  leftOut("POST /api/integrations/import-env", "Copies keys from an old .env file on the operator's computer, which a customer workspace does not have.", { body: {} }),

  // Agents.
  read("POST /api/mcp", { body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_properties", arguments: {} } } }),
  served("viewer", "POST /api/mcp?get_journeys", { body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_journeys", arguments: { asset: "example.com" } } } }),

  // The server itself.
  leftOut("GET /api/health", "The customer server checks its own processes; no page asks this."),
  leftOut("POST /api/backup/cloudflare-d1", "The backup service asks this from inside the server, with its own token and no browser."),
  leftOut("GET /api/runner/scheduled", "The customer server's own scheduler starts every job."),
  leftOut("GET /api/runner/ingest/api/capacity", "Commands on the same computer use this door; COMMAND_PATHS lists what covers each one."),
];

/** Addresses only customer mode answers, held to the same roles. */
export const CUSTOMER_ROUTES: readonly StandaloneRoute[] = [
  served("viewer", "GET /api/collection-sources"),
  served("owner", "POST /api/collection-sources", { body: { source: "google", on: false, expect: 0 } }),
  ownCheck("POST /api/customer-workspaces", "The server's settings name who may use it, whatever their role; customer-workspaces-route.test.ts covers that person.",
    { body: { kind: "list" } }),
];

/** Read before a workspace is chosen, or only in customer mode. They are not
 * standalone features, so nothing can be missing from them. */
export const NOT_STANDALONE_FEATURES: Readonly<Record<string, string>> = {
  "/api/app-release": "The version of the app a page was loaded from, in every profile.",
  "/api/session": "Who is signed in, in every profile.",
  "/api/demo/presentation": "The public demo's own page.",
  "/api/me/preferences/view": "A signed-in person's saved view; standalone keeps it in the browser.",
  "/api/me/preferences/return": "A signed-in person's last visit to Home and their reminders; standalone keeps them in the browser.",
  "/api/pulse": "Where a site sends its own report; standalone takes it through the command door.",
  "/api/internal/tempo-sales": "Between the two Workers, never from a page.",
  "/api/tempo-mpp/sales": "Between a site and the ingest Worker, never from a page.",
  "/api/tasks/projects": "The project list customer mode's task pages start from; standalone reads its own settings.",
};

/** Addresses only a command on the operator's computer can reach, through the
 * ingest Worker's loopback door, and what covers each one in customer mode. */
export const COMMAND_PATHS: Readonly<Record<string, { readonly coveredBy: string } | { readonly missing: string }>> = {
  "/healthz": { coveredBy: "The server's own health checks." },
  "/api/anomaly-refresh": { coveredBy: "The server operator's command os:refresh-anomalies." },
  "/api/ga4-comparison-refresh": { coveredBy: "The server operator's command os:refresh-comparison." },
  "/api/annotations": { coveredBy: "The timeline on a site's page; a site records its own releases with its report token." },
  "/api/asset-state": { coveredBy: "The settings on a site's page." },
  "/api/bing-ai-export": { coveredBy: "The file import on the Bing Webmaster Tools card." },
  "/api/capacity": { coveredBy: "The server operator's command os:capacity." },
  "/api/codebase-history": { missing: "Code-size reports are sent by a command on the computer that holds the code." },
  "/api/codebase-report": { missing: "Code-size reports are sent by a command on the computer that holds the code." },
  "/api/credentials/rotate-key": { coveredBy: "The server operator's own maintenance; no role may ask for it." },
  "/api/erased-files": { coveredBy: "The server's scheduler, after Erase history." },
  "/api/insight-snapshot": { coveredBy: "The server's report publisher." },
  "/api/job-runs": { coveredBy: "The server's scheduler writes its own run records." },
  "/api/os-asset": { coveredBy: "The server's scheduler knows its own site." },
  "/api/panel-object": { coveredBy: "The server's report publisher." },
  "/api/panel-source": { coveredBy: "The server's report publisher." },
  "/api/provider-spend": { coveredBy: "The spend shown on Integrations." },
  "/api/pulse": { coveredBy: "The site report address, with a token for one site." },
  "/api/reclamation-targets": { missing: "Page lists for recovery work are loaded by a command." },
  "/api/research-log": { missing: "Paid research is recorded by a command." },
  "/api/research-log/lookup": { coveredBy: "The research_lookup tool of the agent connection." },
  "/api/revenue": { missing: "Costs and past revenue are loaded by a command." },
  "/api/serp-panel-landings": { coveredBy: "The server's follow-up jobs." },
  "/api/signal-archives": { coveredBy: "The server's report publisher." },
  "/api/signal-collect": { coveredBy: "The scheduled report collection." },
  "/api/task-snapshot": { coveredBy: "The task summary read from Ntasks." },
  "/api/watch-readbacks": { coveredBy: "The server's follow-up jobs." },
  "/api/watch-windows": { coveredBy: "Opening an outcome check from a site's page." },
};

/** Scheduled jobs of the standalone app that customer mode does not run. Every
 * other job runs there for the sources a workspace has connected. */
export const JOBS_NOT_RUN: Readonly<Record<string, Exclude<CustomerMode, { is: "served" | "own check" }>>> = {
  "beads-hub": { is: "left out", why: "Checks the retired local task list; customer tasks live in Ntasks." },
  "beads-snapshot": { is: "left out", why: "Copies the retired local task list; customer tasks live in Ntasks." },
  "panel-refresh": { is: "left out", why: "The customer server publishes the same reports after each archive." },
};

// Weather on the Wall is read by the browser, so no address shows it missing.
// It is left out: the free weather service allows private, non-commercial use only.
