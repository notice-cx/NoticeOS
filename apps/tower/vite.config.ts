import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
// By path, not through the package barrel: this file is loaded by Node before
// Vite's resolver exists, and the barrel's `./schema.js` specifiers only
// resolve inside a bundler graph.
import { parseOsTimeZone } from "../../packages/contract/src/time-zone-setting";
import { findingFloorUsd, portfolioReviewAssetIds, noNightlyReportAssets } from "../../packages/contract/src/configuration.mts";
import { readProductEnv } from "../../scripts/product-env.mts";
import { applyResourceNames, readResourceNames } from "../../scripts/resource-names.mts";
import taskProjectsJson from "../../config/beads.json";
import constantsJson from "../../config/constants.json";
import countersJson from "../../config/counters.json";
import integrationsJson from "../../config/integrations.json";
import pullConfigJson from "../../config/pull.json";
import serpPanelJson from "../../config/serp-panel.json";
import signalPanelsJson from "../../config/signal-panels.json";
import domainCostsJson from "../../config/domain-costs.json";
import entitiesJson from "../../config/entities.json";
import valueEventsJson from "../../config/value-events.json";
import ga4CustomDimensionsJson from "../../config/ga4-custom-dimensions.json";
import recurringCostsJson from "../../config/recurring-costs.json";
import dashboardJson from "../../config/tower.json";
import { parseDashboardConfig } from "./shared/dashboard";
import { logicalTaskProjects } from "./shared/settings";
import { towerAllowedHosts } from "./vite/allowed-hosts";
import { TOWER_DENY } from "./vite/served-files";
import { checkedDefault } from "./vite/checked-default";
import { configWriteLane } from "./vite/config-write-lane";
import { envImportLane } from "./vite/env-import-lane";
import { lucideIcons } from "./vite/lucide-icons";
import { reconnectPage } from "./vite/reconnect-page";
import { taskLane } from "./vite/task-lane";
import { createTaskService } from "../../scripts/task-service.mts";
import { changeLane } from "./vite/change-lane";
import { compressReplies } from "./vite/compress-replies";
import { ownPort } from "./vite/own-port";
import { builtClient } from "./vite/built-client";
import { brandStylesInPage, firstLoadGroups } from "./vite/first-load";
import { mcpLane } from "./vite/mcp-lane";
import { journeyLane } from "./vite/journey-lane";
import { installationLane } from "./vite/installation-lane";
import { scheduledJobsLane } from "./vite/scheduled-jobs-lane";
import { doorHostFromEnv, doorPortFromEnv, ingestDoor } from "./vite/runner-door";
import { readDemoViewerLaunch } from "../../scripts/demo-viewer-installation.mts";
import { demoViewerLane } from "./vite/demo-viewer-lane";
import { stripJsonc } from "../../scripts/jsonc.mts";
import { serverWorkspaceProfile, workspaceDevSecretKeys, workspaceWorkerConfig } from "./vite/workspace-profile";
import { documentHeadPlugin } from "./vite/document-head";
import { appReleaseLane, sourceAppRelease } from './vite/app-release';
import { gitSourceVersion, sourceVersion } from '../../scripts/source-version.mts';
import { runningVersion } from '../../scripts/running-version.mts';
import { REQUEST_TRACE_OFF, removeRequestTrace } from "../../scripts/request-trace.mjs";
import { developmentDependencies, prepareDevelopmentWorkerConfigs } from '../../deploy/compose/development.mjs';
import { liveSource } from './vite/live-source';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

// Where both Worker configs are read from: the checkout, unless an installation
// runs out of a folder of its own. wrangler reads a Worker's `.dev.vars` from
// beside the config it is given, which keeps a started Tower off any other
// installation's secrets.
const liveSourceRoot = process.env.NOTICEOS_LIVE_SOURCE_ROOT;
if (liveSourceRoot) developmentDependencies({source:liveSourceRoot,metadataFile:'/dependency-image.json'});
const namedWorkerConfigRoot = liveSourceRoot
  ? prepareDevelopmentWorkerConfigs({source:path.resolve(rootDir,'../..'),home:process.env.NOTICEOS_HOME})
  : readProductEnv(process.env, "workerConfigRoot");
const workerConfigRoot = namedWorkerConfigRoot ? path.resolve(namedWorkerConfigRoot) : null;
const serverConfigRoot = workerConfigRoot ?? path.resolve(rootDir, "../..");
const serverProfile = serverWorkspaceProfile([
  "apps/tower/wrangler.jsonc", "workers/ingest/wrangler.jsonc",
].map(relative => JSON.parse(stripJsonc(readFileSync(path.join(serverConfigRoot, relative), "utf8"))) as unknown), process.env);

// The names this installation's database and bucket were made under, when they
// are not the checked-in configs'. miniflare keeps local R2 objects under the
// bucket's name, so this is what keeps an older store's archives in view.
const installationHome = readProductEnv(process.env, "home");

// OS_UP_PERSIST_STATE lets a harness boot a second runtime against a throwaway
// copy instead of the live state.
const persistState = process.env.OS_UP_PERSIST_STATE
  ? path.resolve(process.env.OS_UP_PERSIST_STATE)
  : path.resolve(rootDir, "../../.wrangler/state");

// The file-owned config the Worker surfaces is injected into the bundle via
// `define`: Vite restarts the local Worker when a config file changes, and a
// built bundle has no runtime filesystem dependency.
const constants = constantsJson as {
  monthly_caps: { data_usd: number };
  flag_defaults: Record<string, number | string>;
  operator_rate_usd_per_min: number;
  os_time_zone: string;
};

// The Worker's fallback zone only: the saved zone is resolved store first per
// request (`worker/config-source.ts`). A zone `Intl` cannot resolve fails the
// build here instead of quietly moving every day boundary to UTC.
const osTimeZone = parseOsTimeZone(constants.os_time_zone);

// Checked at build by the same declarations a Save is judged by.
const pullConfig = checkedDefault<unknown[]>("config/pull.json", pullConfigJson);

const integrations = checkedDefault<{
  catalog: unknown[];
  assets: Record<string, unknown>;
}>("config/integrations.json", integrationsJson);

const counters = checkedDefault<{
  assets: Record<string, unknown>;
}>("config/counters.json", countersJson);

const dashboard = parseDashboardConfig(dashboardJson);

// Each asset's entry crosses verbatim.
const serpPanel = { assets: (serpPanelJson as { assets?: Record<string, unknown> }).assets ?? {} };
// The `/refresh` block crosses because /settings edits two of its numbers;
// the refresh cadence itself is the runner's schedule, not this file.
const signalPanels = {
  assets: (signalPanelsJson as { assets?: Record<string, unknown> }).assets ?? {},
  refresh: (signalPanelsJson as { refresh?: Record<string, unknown> }).refresh ?? {},
};
const domainCosts = (domainCostsJson as { domains?: unknown[] }).domains ?? [];

// Registers the asset page edits cross verbatim and in file order: a
// collection editor addresses an array row by its index, and a browser cannot
// open a file.
const valueEvents = {
  assets: (valueEventsJson as { assets?: Record<string, unknown> }).assets ?? {},
};
const ga4EventParams = {
  assets: (ga4CustomDimensionsJson as { assets?: Record<string, unknown> }).assets ?? {},
};

const recurringCosts = (recurringCostsJson as { costs?: unknown[] }).costs ?? [];

const entities = (entitiesJson as { entities?: unknown[] }).entities ?? [];

// A project's local fields cross only while `vite` is serving: a deployed
// bundle carries the logical project map alone.
const taskProjectSpokes = (taskProjectsJson as { spokes?: unknown[] }).spokes ?? [];

// This cap covers metered data collection; briefing inference is separate.
const monthlyCaps = {
  dataUsd: constants.monthly_caps.data_usd,
};

// The shared contract's source files, matched on the resolved module id.
const CONTRACT_SOURCE = /[\\/]packages[\\/]contract[\\/]src[\\/]/;

export default defineConfig(({ command }) => {
  const appRelease = sourceAppRelease(path.resolve(rootDir, '../..'), { liveSource: command === 'serve' && Boolean(liveSourceRoot) });
  const appSourceVersion = liveSourceRoot ? gitSourceVersion(liveSourceRoot,{declared:true}) : sourceVersion(path.resolve(rootDir,'../..'));
  // Reserved local-variable collisions are checked before any host adapter
  // is constructed or installation custody is read.
  if (command === "serve") for (const relative of ["apps/tower/wrangler.jsonc", "workers/ingest/wrangler.jsonc"]) {
    workspaceDevSecretKeys(path.join(serverConfigRoot, relative), serverProfile, process.env.CLOUDFLARE_ENV);
  }
  // Provider keys ride in some request addresses (scripts/request-trace.mjs).
  // The Cloudflare plugin reads the switch when it starts the runtime.
  if (command === "serve") {
    Object.assign(process.env, REQUEST_TRACE_OFF);
    removeRequestTrace(persistState);
  }
  const demoLaunch = serverProfile === "standalone" ? readDemoViewerLaunch(path.resolve(rootDir, "../..")) : null;
  const resourceNames = serverProfile === "standalone" ? readResourceNames({
    root: installationHome ? path.resolve(installationHome) : path.resolve(rootDir, "../.."),
    env: process.env,
  }) : {};
  if (demoLaunch !== null && command !== "serve") throw new Error("The synthetic viewer supports local serving only.");
  // One per server: the task lane and the MCP lane share its short reuse of
  // "is Ntasks connected?". The synthetic viewer never reaches a task service.
  const taskService = serverProfile === "standalone" && demoLaunch === null && command === "serve" ? createTaskService() : null;
  // Only a fixed version has one to show. Live source changes under the running app.
  const installedVersion = command === "serve" && serverProfile === "standalone" && demoLaunch === null && process.env.NOTICEOS_IMMUTABLE_APP === "1"
    ? runningVersion(path.resolve(rootDir, "../.."), path.resolve(installationHome ?? path.resolve(rootDir, "../.."))) : null;
  return ({
  cacheDir: process.env.NOTICEOS_VITE_CACHE_DIR || undefined,
  build: {
    license: { fileName: "third-party-licenses.md" },
    // The start file every visit needs (vite/first-load.ts) is above Vite's
    // 500 KB notice before compression, about 190 KB after it.
    chunkSizeWarningLimit: 750,
  },
  server: {
    ...(demoLaunch === null ? {} : { host: "127.0.0.1", port: demoLaunch.towerPort, strictPort: true }),
    // The Tower is exposed on the LAN: keep Vite's DNS-rebinding protection
    // and admit only this machine's own names plus any the operator adds.
    allowedHosts: towerAllowedHosts(),
    // Never the installation's secrets, records or stores (vite/served-files.ts).
    fs: { deny: TOWER_DENY },
    // No error overlay: Vite broadcasts internal server errors to every client,
    // and a kiosk wall has nobody to press dismiss. Errors still reach the log.
    // An immutable app has no editable source; release detection owns display
    // refreshes, and a Vite reconnect must not reload desk drafts after a deploy.
    hmr: process.env.NOTICEOS_IMMUTABLE_APP === '1' ? false : { overlay: false },
    ws: process.env.NOTICEOS_IMMUTABLE_APP === '1' ? false : undefined,
  },
  plugins: [
    // Every start and restart binds the port it was given, or stops (vite/own-port.ts).
    ownPort(),
    // Before every middleware that writes a reply (vite/compress-replies.ts).
    compressReplies(),
    ...(liveSourceRoot ? [liveSource({sourceRoot:liveSourceRoot,codeRoot:path.resolve(rootDir,'../..')})] : []),
    // First, and `enforce: "pre"`: the door mark must be stripped off LAN
    // requests before the Cloudflare plugin dispatches them to the Worker.
    ...(serverProfile === "standalone" ? [ingestDoor()] : []),
    appReleaseLane(appRelease),
    // A production installation's image holds the built app (vite/built-client.ts).
    builtClient({
      distClient: path.resolve(rootDir, "dist/client"),
      release: appRelease,
      serve: command === "serve" && serverProfile === "standalone" && demoLaunch === null && process.env.NOTICEOS_IMMUTABLE_APP === "1",
    }),
    documentHeadPlugin(serverProfile, path.join(rootDir, "vite/demo-head.html")),
    brandStylesInPage(path.join(rootDir, "public/brand")),
    ...(demoLaunch === null ? [] : [demoViewerLane(demoLaunch.installation.viewer)]),
    // The local lanes answer only while `vite` serves a standalone profile;
    // hosted and demo settings go through the Worker and INGEST admission.
    // Each is `enforce: "pre"` so it answers its path before the Cloudflare
    // plugin dispatches it into the Worker, where the built answer lives.
    ...(serverProfile === "standalone" ? [configWriteLane()] : []),
    ...(serverProfile === "standalone" ? [taskLane({ taskService }), scheduledJobsLane({ demoViewer: demoLaunch?.installation.viewer ?? null })] : []),
    // One check of the pushed reads for every open page (shared/change-topics.ts).
    ...(serverProfile === "standalone" ? [changeLane()] : []),
    // Every MCP tool for an agent on this machine; the synthetic viewer stays read-only.
    ...(serverProfile === "standalone" && demoLaunch === null ? [mcpLane(taskService ? { taskService } : {})] : []),
    ...(serverProfile === "standalone" && demoLaunch === null ? [journeyLane()] : []),
    // Live source is a checkout's, updated with git; only a fixed version has a newer one to compare.
    ...(serverProfile === "standalone" ? [installationLane({ commit: appSourceVersion?.commit ?? null, live: process.env.NOTICEOS_IMMUTABLE_APP !== "1" })] : []),
    ...(serverProfile === "standalone" ? [envImportLane()] : []),
    // Position does not order this one: its `configureServer` hook is
    // `order: "post"`, so its error handler lands after the Cloudflare
    // plugin's dispatch middleware regardless of this array.
    reconnectPage(),
    lucideIcons(rootDir),
    react(),
    tailwindcss(),
    cloudflare({
      ...(workerConfigRoot === null
        ? {}
        : { configPath: path.join(workerConfigRoot, "apps", "tower", "wrangler.jsonc") }),
      config: (config) => {
        applyResourceNames(config, resourceNames);
        const workspace = workspaceWorkerConfig(config, serverProfile, command, process.env.CLOUDFLARE_ENV);
        return installedVersion === null ? workspace : { ...workspace, vars: { ...workspace.vars, NOTICEOS_RUNNING_VERSION: { ...installedVersion } } };
      },
      // A kernel-assigned debugger port (address at /__debug): two dev servers
      // starting at once would otherwise pick the same "first free from 9229"
      // and the loser's close hangs.
      inspectorPort: 0,
      // One workerd runtime hosts the ingest as an auxiliary Worker, so the
      // Tower's INGEST Service Binding is an in-process call and exactly one
      // process opens the local persist state. Its bindings, secrets and crons
      // come from workers/ingest/wrangler.jsonc. `devOnly`: in production the
      // ingest is its own deployed Worker and must not reach the Tower's build.
      auxiliaryWorkers: [
        {
          configPath: path.resolve(workerConfigRoot ?? path.resolve(rootDir, "../.."), "workers/ingest/wrangler.jsonc"),
          config: (config) => {
            applyResourceNames(config, resourceNames);
            const workspace = workspaceWorkerConfig(config, serverProfile, command, process.env.CLOUDFLARE_ENV);
            if (command !== "serve" || serverProfile !== "standalone" || !liveSourceRoot) return workspace;
            const file = path.join(liveSourceRoot, ".env.ga4-deadline-trial");
            let start: string;
            try { start = readFileSync(file, "utf8").trim(); }
            catch { return workspace; }
            if (!/^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/.test(start)) return workspace;
            return { ...workspace, vars: { ...workspace.vars, GA4_DEADLINE_TRIAL_START: start } };
          },
          devOnly: true,
        },
      ],
      persistState: { path: persistState },
    }),
  ],
  resolve: {
    alias: {
      "@": path.resolve(rootDir, "src"),
      "@shared": path.resolve(rootDir, "shared"),
    },
  },
  environments: {
    client: {
      // Search is loaded on demand. Discovering cmdk after first paint can invalidate the page's React bundle.
      optimizeDeps: { include: ["cmdk"] },
      build: {
        rolldownOptions: {
          treeshake: {
            // The contract's barrel builds zod schemas at the top level, which a
            // bundler must assume matter; its modules have no import-time
            // effects, so the client build may drop any it takes nothing from.
            // Client only: the Workers bundle the package on their own terms.
            // `undefined` leaves every other module to its package's own
            // `sideEffects` answer.
            moduleSideEffects: (id: string) => (CONTRACT_SOURCE.test(id) ? false : undefined),
          },
          output: {
            // Home's code in a few files, by how many screens share it
            // (vite/first-load.ts). A bare group of the shared modules would
            // carry everything they import, 642 KB that Home never runs.
            codeSplitting: { groups: firstLoadGroups(path.resolve(rootDir, "src")) },
          },
        },
      },
    },
  },
  define: {
    // A journey build (JOURNEY_BUILD=1) leaves the release undefined, as
    // source serving does: the journeys answer reads from stubs that carry
    // none, and a journey that needs one sets the global itself.
    ...(process.env.JOURNEY_BUILD === "1" ? {} : { __NOTICEOS_RELEASE__: JSON.stringify(appRelease) }),
    __DEMO_VIEWER__: JSON.stringify(demoLaunch?.installation.viewer ?? null),
    __MONTHLY_CAPS__: JSON.stringify(monthlyCaps),
    __FLAG_DEFAULTS__: JSON.stringify(constants.flag_defaults),
    __PULL_CONFIG__: JSON.stringify(pullConfig),
    __OPERATOR_RATE__: JSON.stringify(constants.operator_rate_usd_per_min),
    __FINDING_FLOOR__: JSON.stringify(findingFloorUsd(constantsJson)),
    __INTEGRATIONS__: JSON.stringify({ catalog: integrations.catalog, assets: integrations.assets }),
    __COUNTERS__: JSON.stringify({ assets: counters.assets }),
    __DASHBOARD__: JSON.stringify(dashboard),
    __OS_TIME_ZONE__: JSON.stringify(osTimeZone),
    // Fallbacks only, like the zone: the saved values are read store first.
    __PORTFOLIO_REVIEW_ASSET_IDS__: JSON.stringify(portfolioReviewAssetIds(constantsJson)),
    __NO_NIGHTLY_REPORT__: JSON.stringify(noNightlyReportAssets(constantsJson)),
    __SCHEDULES__: JSON.stringify(
      (constantsJson as { schedules?: unknown }).schedules !== null &&
        typeof (constantsJson as { schedules?: unknown }).schedules === "object"
        ? (constantsJson as { schedules?: unknown }).schedules
        : null,
    ),
    __SERP_PANEL__: JSON.stringify(serpPanel),
    __SIGNAL_PANELS__: JSON.stringify(signalPanels),
    __DOMAIN_COSTS__: JSON.stringify(domainCosts),
    __VALUE_EVENTS__: JSON.stringify(valueEvents),
    __GA4_EVENT_PARAMS__: JSON.stringify(ga4EventParams),
    __RECURRING_COSTS__: JSON.stringify(recurringCosts),
    __ENTITIES__: JSON.stringify(entities),
    __TASK_PROJECTS__: JSON.stringify({
      spokes: command === "serve" ? taskProjectSpokes : logicalTaskProjects(taskProjectSpokes),
      local: serverProfile === "standalone" && command === "serve",
    }),
    // A build substitutes `false` and the bundler drops the whole runner
    // branch, so a deployed Tower has no runner surface to guard.
    __RUNNER_LANE__: JSON.stringify(command === "serve"),
    // The door this dev server opens (vite/runner-door.ts), for the Worker's own
    // request to the runner; null wherever the door does not exist.
    __RUNNER_DOOR__: JSON.stringify(command === "serve" && serverProfile === "standalone"
      ? `http://${doorHostFromEnv(process.env)}:${doorPortFromEnv(process.env)}` : null),
  },
});
});
