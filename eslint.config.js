import tseslint from "typescript-eslint";

const CSS_IMPORT_PATTERNS = [
  {
    group: [
      "*.css",
      "**/*.css",
      "!@/index.css",
      "!./index.css",
      "!../index.css",
      "!**/public/brand/**",
      "!@notice-cx/ntasks-ui/styles.css",
    ],
    message: "Use Tailwind utilities, src/index.css tokens, or public/brand/* stylesheets instead of bespoke CSS imports.",
  },
];

const WORKER_IMPORT_PATTERNS = [
  {
    group: [
      "workers/*",
      "workers/**",
      "**/workers/**",
      "@ingest",
      "@ingest/*",
      "@ingest/**",
      "../worker/*",
      "../worker/**",
      "../../worker/*",
      "../../worker/**",
      "../../../worker/*",
      "../../../worker/**",
      "@/worker/*",
      "@/worker/**",
      "**/worker/**",
    ],
    message: "Tower routes and components must read via hooks/lib/shared contracts rather than importing worker or collector modules.",
  },
];

// Legacy route useEffect exemptions slated for removal in ro-xa78.
const LEGACY_USE_EFFECT_ROUTES = [
  "apps/tower/src/routes/AgentAccessRoute.tsx",
  "apps/tower/src/routes/AlertsRoute.tsx",
  "apps/tower/src/routes/AssetDetailRoute.tsx",
  "apps/tower/src/routes/HomeRoute.tsx",
  "apps/tower/src/routes/IntegrationsRoute.tsx",
  "apps/tower/src/routes/SettingsRoute.tsx",
  "apps/tower/src/routes/SignInRoute.tsx",
  "apps/tower/src/routes/WallEditRoute.tsx",
  "apps/tower/src/routes/WorkflowsRoute.tsx",
  "apps/tower/src/routes/alerts/BoardRow.tsx",
  "apps/tower/src/routes/asset-detail/ActivityTab.tsx",
  "apps/tower/src/routes/asset-detail/MediavineSettings.tsx",
  "apps/tower/src/routes/asset-detail/SettingsTab.tsx",
  "apps/tower/src/routes/asset-detail/SiteIcons.tsx",
  "apps/tower/src/routes/home/ExecutiveBrief.tsx",
  "apps/tower/src/routes/integrations/CloudflareD1Panel.tsx",
  "apps/tower/src/routes/integrations/ProviderConnectPanel.tsx",
  "apps/tower/src/routes/settings/MembersSection.tsx",
  "apps/tower/src/routes/settings/PortfolioReviewPanel.tsx",
  "apps/tower/src/routes/tasks/NtasksSignedInRoute.tsx",
];

// Legacy component stylesheets slated for cleanup in ro-xa78.21 and ro-xa78.
const LEGACY_CSS_FILES = [
  "apps/tower/src/components/JourneyMonitor.tsx",
  "apps/tower/src/components/SessionExploration.tsx",
  "apps/tower/src/components/wall/AttentionTicker.tsx",
  "apps/tower/src/components/wall/MetricWidgets.tsx",
  "apps/tower/src/components/wall/NeedsYou.tsx",
  "apps/tower/src/components/wall/SiteRows.tsx",
  "apps/tower/src/components/wall/WallFeed.tsx",
  "apps/tower/src/components/wall/WallMetricFocus.tsx",
  "apps/tower/src/components/wall/WallWeather.tsx",
  "apps/tower/src/components/wall/WallWork.tsx",
  "apps/tower/src/components/wall/WorkStatus.tsx",
];

// Legacy route and component files over 350 lines slated for cleanup in ro-xa78.
const LEGACY_OVER_350_FILES = [
  "apps/tower/src/components/AddSite.tsx",
  "apps/tower/src/components/AlertRow.tsx",
  "apps/tower/src/components/AppShell.tsx",
  "apps/tower/src/components/CollectionEditor.tsx",
  "apps/tower/src/components/ConnectPanel.tsx",
  "apps/tower/src/components/ExecutiveFindingsList.tsx",
  "apps/tower/src/components/ExecutiveInsightRow.tsx",
  "apps/tower/src/components/FunnelListEditor.tsx",
  "apps/tower/src/components/IntegrationMatrix.tsx",
  "apps/tower/src/components/JourneyMonitor.tsx",
  "apps/tower/src/components/KnobEditor.tsx",
  "apps/tower/src/components/MarkdownText.tsx",
  "apps/tower/src/components/PageDecisions.tsx",
  "apps/tower/src/components/ProductJourney.tsx",
  "apps/tower/src/components/ProviderCard.tsx",
  "apps/tower/src/components/QueryVisibilityRankings.tsx",
  "apps/tower/src/components/RuleTune.tsx",
  "apps/tower/src/components/SerpPanelBoard.tsx",
  "apps/tower/src/components/SiteArrange.tsx",
  "apps/tower/src/components/SitePicker.tsx",
  "apps/tower/src/components/TaskComposer.tsx",
  "apps/tower/src/components/provider-card/GoogleSignIn.tsx",
  "apps/tower/src/components/provider-card/ProviderCredentialForm.tsx",
  "apps/tower/src/components/surface/HeroChart.tsx",
  "apps/tower/src/components/viz/DailyMeasureChart.tsx",
  "apps/tower/src/components/viz/EventTimeline.tsx",
  "apps/tower/src/components/viz/FlowGraph.tsx",
  "apps/tower/src/components/viz/HealthGrid.tsx",
  "apps/tower/src/components/wall/WallPreview.tsx",
  "apps/tower/src/components/wall/WallWidgetPanel.tsx",
  "apps/tower/src/routes/AlertsRoute.tsx",
  "apps/tower/src/routes/FinancialsRoute.tsx",
  "apps/tower/src/routes/HealthRoute.tsx",
  "apps/tower/src/routes/HomeRoute.tsx",
  "apps/tower/src/routes/IntegrationsRoute.tsx",
  "apps/tower/src/routes/SettingsRoute.tsx",
  "apps/tower/src/routes/WallEditRoute.tsx",
  "apps/tower/src/routes/asset-detail/ActivityTab.tsx",
  "apps/tower/src/routes/asset-detail/CodebaseTab.tsx",
  "apps/tower/src/routes/asset-detail/OverviewTab.tsx",
  "apps/tower/src/routes/asset-detail/SearchTab.tsx",
  "apps/tower/src/routes/asset-detail/SettingsTab.tsx",
  "apps/tower/src/routes/asset-detail/SiteLead.tsx",
  "apps/tower/src/routes/asset-detail/SourcesTab.tsx",
  "apps/tower/src/routes/asset-detail/WatchComposer.tsx",
  "apps/tower/src/routes/asset-detail/codebase-measures.ts",
  "apps/tower/src/routes/asset-detail/overview-measures.ts",
];

export default [
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/.wrangler/**",
      "**/playwright-report/**",
      "**/test-results/**",
      "**/.cache/**",
      "**/coverage/**",
    ],
  },
  {
    files: ["apps/tower/src/**/*.{ts,tsx}"],
    linterOptions: {
      reportUnusedDisableDirectives: "off",
    },
    plugins: {
      "react-hooks": {
        rules: {
          "exhaustive-deps": { create: () => ({}) },
        },
      },
    },
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        ecmaVersion: "latest",
        sourceType: "module",
        ecmaFeatures: { jsx: true },
      },
    },
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: CSS_IMPORT_PATTERNS,
        },
      ],
    },
  },
  {
    files: [
      "apps/tower/src/routes/**/*.{ts,tsx}",
      "apps/tower/src/components/**/*.{ts,tsx}",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [...CSS_IMPORT_PATTERNS, ...WORKER_IMPORT_PATTERNS],
        },
      ],
      "max-lines": [
        "error",
        { max: 350, skipBlankLines: true, skipComments: true },
      ],
    },
  },
  {
    files: ["apps/tower/src/routes/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "react",
              importNames: ["useEffect"],
              message: "Keep effects in dedicated hooks under apps/tower/src/hooks/, not inside routes.",
            },
          ],
          patterns: [...CSS_IMPORT_PATTERNS, ...WORKER_IMPORT_PATTERNS],
        },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector: "CallExpression[callee.name='useEffect']",
          message: "Keep effects in dedicated hooks under apps/tower/src/hooks/, not inside routes.",
        },
        {
          selector: "CallExpression[callee.object.name='React'][callee.property.name='useEffect']",
          message: "Keep effects in dedicated hooks under apps/tower/src/hooks/, not inside routes.",
        },
      ],
    },
  },
  {
    files: LEGACY_USE_EFFECT_ROUTES,
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [...CSS_IMPORT_PATTERNS, ...WORKER_IMPORT_PATTERNS],
        },
      ],
      "no-restricted-syntax": "off",
    },
  },
  {
    files: LEGACY_CSS_FILES,
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: WORKER_IMPORT_PATTERNS,
        },
      ],
    },
  },
  {
    files: LEGACY_OVER_350_FILES,
    rules: {
      "max-lines": "off",
    },
  },
];
