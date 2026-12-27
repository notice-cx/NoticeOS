import { defineConfig } from "@playwright/test";
import { parallelServers } from "./fixture-server.mjs";
import { JOURNEY_BROWSERS } from "./journey-browsers.mjs";
import { DESKTOP_ONLY, PHONE_NIGHTLY } from "./fixtures";

process.env.PLAYWRIGHT_BROWSERS_PATH = JOURNEY_BROWSERS;

// Keep both projects by default, including scheduled and manual full runs.
// A push can be the fallback check when GitHub cannot verify a queued commit.
const phoneExclusions = [new RegExp(DESKTOP_ONLY)];
if (["pull_request", "merge_group", "push"].includes(process.env.GITHUB_EVENT_NAME ?? "")) {
  phoneExclusions.push(new RegExp(PHONE_NIGHTLY));
}

// No shared server and no base URL here: every worker starts and owns its
// own isolated fixture server on its own free loopback port, and its tests
// reach only that server (journey-test.ts). The run's one throwaway Postgres
// starts first (postgres-global-setup.mjs); each server takes its own copies.
export default defineConfig({
  testDir: ".", testMatch: ["journeys.spec.ts", "wall.spec.ts", "mobile-text-zoom.spec.ts", "site-setup-polish.spec.ts", "health-recovery/journeys.spec.ts", "add-work/journeys.spec.ts"], fullyParallel: true, workers: parallelServers(),
  globalSetup: "./postgres-global-setup.mjs",
  forbidOnly: Boolean(process.env.CI), retries: 0, timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [["list"], ["html", { outputFolder: "playwright-report", open: "never" }]],
  outputDir: "test-results",
  use: { browserName: "chromium", headless: true, locale: "en-US", timezoneId: "UTC",
    colorScheme: "dark", reducedMotion: "reduce", serviceWorkers: "block",
    screenshot: "only-on-failure", trace: "retain-on-failure" },
  projects: [
    { name: "desktop", testIgnore: "mobile-text-zoom.spec.ts", use: { viewport: { width: 1440, height: 1000 } } },
    // A journey tagged desktop-only walks its own screen sizes, or pins what
    // no screen changes: the phone never schedules it, so it costs no setup.
    { name: "mobile", grepInvert: phoneExclusions, use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1 } },
  ],
});
