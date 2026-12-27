import { execFile, execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { attachDeskSheet, deskIssues, sectionFrames } from "./desk-layout";
import { mockHostedOwner } from "./hosted-owner";
import { formatSeriesDate, formatUsd } from "../src/lib/format";
import type { Locator, Page } from "@playwright/test";
import { BUILT_APP, test, expect } from "./journey-test";
import { DESKTOP_ONLY, DEV_SERVER, JOURNEY_ASSET, JOURNEY_FINDING_KEY, JOURNEY_KEY, JOURNEY_NOW, JOURNEY_SEARCH, JOURNEY_SEARCH_FINDING_KEY, JOURNEY_SITE, JOURNEY_TIME_ZONE, LAYOUT_REVIEW, PHONE_NIGHTLY, PR_SMOKE, journeyFindingSnapshot } from "./fixtures";
import { measureWallFit, wallFitVerdict } from "../../../scripts/wall-fit-measure.mjs";
import { WALL_PRESETS, wallLayoutWidgets, type WallConfig, type WallWidgetType } from "../../../scripts/wall-layout.mjs";
import { WALL_FEED_POLL_MS, WALL_FEED_TV_ROWS, type WallFeedPayload } from "@shared/wall-feed";
import { WALL_FIXTURE_NOW, WALL_FIXTURE_TIME_ZONE, WALL_FIXTURE_VARIANTS, wallFixturePayload, wallFixtureRealtime } from "./wall-fixture";
import { WALL_FEED_OS } from "./wall-feed-fixture";
import { WALL_FEED_LAYOUT, openWall, wallAt, wallScene } from "./wall-scene";
import { installGoogleConsent } from "./google-consent.mjs";
import { fetchToRewrite } from "./rewritten-read.mjs";
import { buildWorkflowHistory } from "../vite/workflow-history";
import { SCHEDULED_JOBS, jobRunName } from "../shared/scheduled-jobs";
import { captureWorkflowOutput } from "../../../scripts/workflow-output.mjs";
import { chooseDelegation, type ProductDelegation } from "@noticeos/contract/delegation";
import type { FirstCheckHandoff } from "@shared/first-check";
import type { WorkflowRun, WorkflowsPayload } from "@shared/workflows";
import { planWrites, siteDraft } from "@shared/asset-wizard";
import type { SettingsPayload } from "@shared/settings";
import { emptyWorkHistory, type WorkPayload } from "@shared/work";

/** The least size, in the Wall's own pixels at 1920×1080, each widget of the
 * Health and decisions preset stays legible at. A height is listed only for a
 * widget the layout gives one: the others take their content's. */
const WALL_FLOORS: Partial<Record<WallWidgetType, { width: number; height?: number }>> = {
  strip: { width: 800 },
  health: { width: 480, height: 200 },
  revenue: { width: 432 },
  needs: { width: 260 },
  factory: { width: 288, height: 160 },
  next: { width: 784 },
};
/** The box Next up draws whole in, with the fixture's five decisions and
 * three held tasks of 72 to 92 characters. */
const NEXT_UP_FLOOR = { width: 784, height: 519 };

const NAMES_SOURCE_MODULES = "names the source modules a page loads; a built app serves bundles";

/** A journey the mobile project does not schedule (playwright.config.ts):
 * it walks its own screen sizes, or what it pins does not depend on one. */
function desktopOnly(reason: string, ...tags: string[]) {
  return { tag: [DESKTOP_ONLY, ...tags], annotation: { type: "desktop only", description: reason } };
}

test.beforeEach(async ({ request, baseURL }) => {
  // No real network, profile, credentials, task hub or pre-existing browser:
  // journey-test.ts installs the offline guard on every test's context.
  if (!baseURL) throw new Error("This worker has no fixture server");
  const reset = await request.post("/__journey/reset");
  // A refused reset says why.
  expect(reset.ok(), `POST /__journey/reset answered ${reset.status()}: ${reset.ok() ? "" : await reset.text()}`).toBeTruthy();
  expect((await (await request.get("/__journey/status")).json()).isolated).toBe(true);
});

test("integration logos remain visible in either system theme and recover to a fallback", desktopOnly("Raster contrast is independent of viewport", PR_SMOKE), async ({ page }, testInfo) => {
  await page.goto("/integrations");
  await expect(page.locator("#boot-splash")).toHaveCount(0);
  const providers = ["adsense", "calendar", "cloudflare", "ntasks", "mercury"];
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    for (const provider of providers) {
      const logo = page.locator(`[data-provider-logo="${provider}"]`).first();
      const image = logo.locator("img");
      await expect.poll(() => image.evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth > 0), {
        message: `${provider} loads under the ${colorScheme} system theme`,
      }).toBe(true);
      if (provider === "ntasks" || provider === "mercury") {
        const darkPixels = await image.evaluate((node: HTMLImageElement) => {
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 80;
          const context = canvas.getContext("2d")!;
          context.fillStyle = "white";
          context.fillRect(0, 0, 80, 80);
          context.drawImage(node, 0, 0, 80, 80);
          const pixels = context.getImageData(0, 0, 80, 80).data;
          let count = 0;
          for (let offset = 0; offset < pixels.length; offset += 4) {
            if (Math.max(pixels[offset]!, pixels[offset + 1]!, pixels[offset + 2]!) < 128) count += 1;
          }
          return count;
        });
        expect(darkPixels, `${provider} has visible dark artwork on its white tile under ${colorScheme}`).toBeGreaterThan(100);
      }
    }
    await testInfo.attach(`integration-logos-${colorScheme}`, { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
  }
  await page.route("**/integrations/mercury.svg", route => route.abort());
  await page.reload();
  const failed = page.locator('[data-provider-logo="mercury"]').first();
  await expect(failed).toHaveAttribute("data-has-logo", "false");
  await expect(failed.locator("svg")).toBeVisible();
});

/** Focus must reach the target through actual Tab traversal, not locator.focus
 * or script focus. This catches keyboard-inaccessible controls in both layouts. */
async function keyboardFocus(page: Page, target: Locator, direction: "Tab" | "Shift+Tab" = "Tab") {
  await expect(target).toBeVisible();
  const focusTrace: string[] = [];
  const maxPresses = 160;
  for (let count = 0; count <= maxPresses; count += 1) {
    const focused = await target.evaluate((targetElement) => {
      const element = document.activeElement;
      if (element === targetElement) return null;
      return `${element?.tagName}: ${element?.getAttribute("aria-label") ?? element?.textContent?.trim().slice(0, 80)}`;
    });
    if (focused === null) return;
    focusTrace.push(focused);
    if (count < maxPresses) await page.keyboard.press(direction);
  }
  throw new Error(`Keyboard never reached ${await target.textContent()}; focus path: ${focusTrace.join(" → ")}`);
}

/** While a toast is up, Tab from the page's last control enters the toast once
 * and then leaves the page, never alternating between the two. The pointer
 * rests on the toast first so its own timer waits; every focus move is a real
 * key press. When the toast closes with focus on it, focus returns to that
 * last control rather than being dropped. */
async function tabPastToast(page: Page, toast: Locator) {
  await toast.hover();
  await keyboardFocus(page, toast);
  const describe = () => page.evaluate(() => {
    const element = document.activeElement;
    return { inToaster: Boolean(element?.closest("[data-sonner-toaster]")),
      label: `${element?.tagName}: ${element?.getAttribute("aria-label") ?? element?.textContent?.trim().slice(0, 80)}` };
  });
  // The control before the toast is the page's last one.
  await page.keyboard.press("Shift+Tab");
  const last = await describe();
  expect(last.inToaster).toBe(false);
  await page.keyboard.press("Tab");
  await expect(toast).toBeFocused();
  await page.keyboard.press("Tab");
  const after = await describe();
  expect(after.inToaster, `Tab stayed in the toaster: ${after.label}`).toBe(false);
  expect(after.label, "Tab from the toast returned to the page's last control").not.toBe(last.label);

  // Back onto the toast from the page's last control, then let it close.
  await page.keyboard.press("Shift+Tab");
  await expect(toast).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  expect((await describe()).label).toBe(last.label);
  await page.keyboard.press("Tab");
  await expect(toast).toBeFocused();
  await page.mouse.move(0, 0);
  await expect(toast).toHaveCount(0, { timeout: 15_000 });
  await expect.poll(async () => (await describe()).label, { message: "focus returns to where it came from when the toast it is on closes" }).toBe(last.label);
}

async function keyboardActivate(page: Page, target: Locator, direction: "Tab" | "Shift+Tab" = "Tab") {
  await keyboardFocus(page, target, direction);
  await page.keyboard.press("Enter");
}

async function assertNoPageOverflow(page: Page) {
  const dimensions = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }));
  expect(dimensions.scroll).toBeLessThanOrEqual(dimensions.width + 1);
}

async function assertContained(locator: Locator) {
  const bounds = await locator.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const parent = element.parentElement!.getBoundingClientRect();
    return { left: box.left, right: box.right, top: box.top, bottom: box.bottom,
      parentLeft: parent.left, parentRight: parent.right, parentTop: parent.top, parentBottom: parent.bottom };
  });
  expect(bounds.left).toBeGreaterThanOrEqual(bounds.parentLeft - 1);
  expect(bounds.right).toBeLessThanOrEqual(bounds.parentRight + 1);
  expect(bounds.top).toBeGreaterThanOrEqual(bounds.parentTop - 1);
  expect(bounds.bottom).toBeLessThanOrEqual(bounds.parentBottom + 1);
}

test("desk layout catches broken names, labels, counts and missing context", desktopOnly("uses fixed CSS widths", LAYOUT_REVIEW), async ({ page }) => {
  await page.setContent(`<main style="font: 16px monospace">
    <a style="display:block;width:5ch;overflow-wrap:anywhere">Juniper</a>
    <dl style="width:6ch"><dt>New visits</dt><dd style="margin:0">120 visits</dd></dl>
    <p style="width:6ch;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">A long sentence</p>
    <div data-kpi="Sales">42</div>
    <div data-kpi="Orders" data-series="unavailable" data-series-reason="First day">10</div>
  </main>`);
  expect(await page.locator("main").evaluate(deskIssues)).toEqual([
    "split word: Juniper", "stacked label: New visits", "stacked label: 120 visits",
    "text overflow: A long sentence", "missing comparison: Sales",
  ]);
});

test("section frames require a shared selection", desktopOnly("exercises the same CSS checks at any width", LAYOUT_REVIEW), async ({ page }) => {
  await page.setContent(`<main>
    <style>.boxed { background: white; border-radius: 18px }</style>
    <section class="boxed"><h2>Sources</h2><button>View</button></section>
    <details style="border: 1px solid"><summary>Other sources</summary></details>
    <div class="boxed" data-selection-group><button aria-pressed="true">28 days</button>
      <section>Visitors</section><article class="boxed">Nested card</article>
    </div>
    <section class="boxed" data-selection-group>Missing control</section>
    <section style="border-top: 1px solid">Daily metrics</section>
    <button class="boxed">Save</button>
  </main>`);
  expect(await page.locator("main").evaluate(sectionFrames)).toEqual([
    "section · Sources", "details · Other sources", "article · Nested card", "section · Missing control",
  ]);
});

test("desk pages share the same content edges", { tag: LAYOUT_REVIEW }, async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  await addAssetByApi(page);
  for (const setup of ["/__journey/wall-feed", "/__journey/task-source"]) {
    expect((await page.request.post(setup)).ok()).toBe(true);
  }
  await page.route("**/api/workflows*", route => route.fulfill({ json: {
    ...buildWorkflowHistory([], [], [], Date.parse(JOURNEY_NOW)), generatedAt: JOURNEY_NOW,
    historyAvailable: true, overrides: null, runtime: null, runtimeFresh: false, observationsFresh: false,
  } }));
  const widths = testInfo.project.name === "mobile" ? [390] : [1440, 1100, 820, 1920];
  const wide = ["/", "/assets", "/financials", "/integrations", "/settings"];
  const routes = [...wide, "/assets/new", `/assets/${JOURNEY_ASSET}`, "/alerts", "/tasks", "/agents",
    "/workflows", "/health", "/health/operations", "/settings/tv-dashboard", "/profile"];
  const sheets = widths.map(width => ({
    width,
    shots: [] as { route: string; src: string }[],
    frames: [] as { route: string; left: number; width: number; titleLeft: number }[],
  }));
  // Load each route once. Resizing also exercises the transition to a narrower layout.
  for (const route of routes) {
    if (route === "/profile") await mockHostedOwner(page);
    await page.goto(route);
    const header = page.locator("main [data-page-header]");
    await expect(header).toBeVisible();
    const scope = page.locator(route === "/assets/new" ? '[role="dialog"]' : "main");
    await expect(scope).toBeVisible();
    await expect(page.locator("#boot-splash, main [data-skeleton]")).toHaveCount(0);
    await expect(page).toHaveURL(url => url.pathname === route);
    if (route === "/profile") await expect(scope.locator('[data-status-for="read:profile"]')).toHaveCount(0);
    await expect(scope.locator("[data-read-failed]")).toHaveCount(0);
    await page.evaluate(() => document.fonts.ready);
    for (const { width, shots, frames } of sheets) {
      if (width === 1920 && !wide.includes(route)) continue;
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      const shot = await page.screenshot({ animations: "disabled" });
      shots.push({ route, src: `data:image/png;base64,${shot.toString("base64")}` });
      // The product cover and centered profile form contain their own headings.
      if (route !== `/assets/${JOURNEY_ASSET}` && route !== "/profile") frames.push(await header.evaluate((element, route) => {
        const box = element.getBoundingClientRect();
        const title = element.querySelector("h1")!.getBoundingClientRect();
        return { route, left: box.left, width: box.width, titleLeft: title.left };
      }, route));
      await assertNoPageOverflow(page);
      expect.soft(await scope.evaluate(sectionFrames), `Unexpected section frame at ${route}, ${width}px`).toEqual([]);
      expect.soft(await scope.evaluate(deskIssues), `${route} at ${width}`).toEqual([]);
    }
  }
  for (const { width, shots, frames } of sheets) {
    await attachDeskSheet(page, testInfo, width, shots);
    const expected = frames[0]!;
    for (const frame of frames) {
      expect.soft(frame.left, `${frame.route} header left at ${width}`).toBeCloseTo(expected.left, 0);
      expect.soft(frame.width, `${frame.route} header width at ${width}`).toBeCloseTo(expected.width, 0);
      expect.soft(frame.titleLeft, `${frame.route} title left at ${width}`).toBeCloseTo(expected.titleLeft, 0);
    }
  }
});

{
  const theme = "dark" as const;
  test(`workflow output metrics stay inside the page in ${theme} mode @pull-request`, async ({ page }, testInfo) => {
    await page.addInitScript(color => localStorage.setItem("noticeos:theme", color), theme);
    const startedAt = "2026-09-06T11:40:00.000Z";
    const finishedAt = "2026-09-06T11:40:01.000Z";
    const trace: WorkflowRun = {
      id: `panel-review@${startedAt}`, workflowId: "panel-review", definitionVersion: 1,
      startedAt, finishedAt, state: "failed", steps: [
        { id: "execute", attempt: 1, startedAt, finishedAt, state: "failed",
          summary: "One asset could not be checked.",
          output: captureWorkflowOutput({ failed: 1, checked: 3, filed: 1, closed: 0 }) },
        { id: "record", attempt: 1, startedAt: finishedAt, finishedAt, state: "succeeded" },
      ],
    };
    const payload: WorkflowsPayload = {
      overrides: null, runtime: null, runtimeFresh: false, observationsFresh: false,
      generatedAt: "2026-09-06T12:00:00.000Z", historyAvailable: true,
      ...buildWorkflowHistory([{ job: "panel-review", at: startedAt, ms: 1000, outcome: "failed" }], [trace], [], Date.parse("2026-09-06T12:00:00.000Z"), trace.id),
    };
    await page.route("**/api/workflows*", route => route.fulfill({ json: payload }));
    await page.goto(`/workflows/panel-review?run=${encodeURIComponent(trace.id)}`);
    await expect(page.locator("html")).not.toHaveClass(/light/);
    await page.getByText("Execution details", { exact: true }).click();
    const output = page.getByRole("region", { name: "Step output", exact: true });
    const strip = output.locator("[data-kpi-strip]");
    await expect(strip.locator("[data-kpi]")).toHaveCount(4);
    await page.evaluate(() => document.fonts.ready);
    await output.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath(`workflow-output-${theme}.png`), fullPage: true });
    await assertNoPageOverflow(page);
    await assertContained(strip);
    if (testInfo.project.name === "mobile") {
      const before = await strip.evaluate(element => ({ width: element.clientWidth, scroll: element.scrollWidth }));
      expect(before.scroll).toBeGreaterThan(before.width);
      await strip.evaluate(element => { element.scrollLeft = element.scrollWidth; });
      const last = strip.locator("[data-kpi]").last();
      await expect.poll(async () => last.evaluate(element => {
        const box = element.getBoundingClientRect();
        const row = element.parentElement!.getBoundingClientRect();
        return box.left >= row.left - 1 && box.right <= row.right + 1;
      })).toBe(true);
      await assertNoPageOverflow(page);
    }
  });
}

/** The one status on an Integrations catalog row: `working`, `collecting`, `failing`… */
function tileHealth(tile: Locator) {
  return tile.locator("[data-connection]");
}

/** One site's status on its provider's own page, and the site row itself. */
function siteRow(page: Page, provider: string, site: string) {
  return page.locator(`[data-provider-sites="${provider}"] [data-site="${site}"]`);
}

test("findings reflow to their panel width on desktop and phone", desktopOnly("walks desktop, tablet and phone sizes plus narrow panels on a wide desktop", LAYOUT_REVIEW), async ({ page }, testInfo) => {
  await addAssetByApi(page);
  expect((await page.request.post("/__journey/ntasks")).ok()).toBe(true);
  expect((await page.request.post("/__journey/task-source")).ok()).toBe(true);
  const title = "Move “example nutrition calculator” up from #15";
  const rankingPage = `/calculators/${"nutrition".repeat(16)}/calorie-calculator`;
  await page.route(`**/api/assets/${JOURNEY_ASSET}?view=overview`, async (route) => {
    const { response, headers } = await fetchToRewrite(route);
    const actual = await response.json();
    const snapshot = journeyFindingSnapshot();
    await route.fulfill({ response, headers, json: { ...actual, executive: {
      ...snapshot,
      items: Array.from({ length: 4 }, (_, index) => ({
        ...snapshot.items[0], key: `journey-layout-${index}`, kind: "recommendation", title,
        primary: { value: "18,100", label: "Estimated searches / month" },
        evidence: [
          { label: "Rank at analysis", value: "#15" },
          { label: "Ranking page", value: rankingPage },
          { label: "Keyword difficulty", value: "2" },
          { label: "Estimated CPC", value: "$6.28" },
        ],
      })),
    } } });
  });
  for (const width of [1440, 1280, 1024, 768, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto(`/assets/${JOURNEY_ASSET}`);
    const panel = page.getByRole("region", { name: "What matters", exact: true });
    const row = panel.locator('[data-finding-row="journey-layout-0"]');
    await expect(row.getByText(title, { exact: true })).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const checkLayout = async () => {
      const rowBox = (await row.boundingBox())!;
      const titleBox = (await row.getByText(title, { exact: true }).boundingBox())!;
      expect(titleBox.width, `readable title at viewport ${width}, row ${rowBox.width}`).toBeGreaterThanOrEqual(Math.min(240, rowBox.width * 0.55));
      for (const element of [row.getByText(title, { exact: true }), row.getByText("18,100", { exact: true }), row.locator("[data-list-row-actions]"), row.locator("dl")]) {
        const box = (await element.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(rowBox.x - 1);
        expect(box.x + box.width).toBeLessThanOrEqual(rowBox.x + rowBox.width + 1);
      }
      await expect(row.getByText(rankingPage, { exact: true })).toBeVisible();
      const evidence = await row.locator("dl").evaluate(element => ({ width: element.clientWidth, scroll: element.scrollWidth }));
      expect(evidence.scroll).toBeLessThanOrEqual(evidence.width + 1);
      await assertNoPageOverflow(page);
    };
    await checkLayout();
    if (width === 1440) {
      // Keep the desktop viewport fixed: the component must respond to the
      // panel itself, including when another column limits its space.
      await panel.evaluate(element => { element.parentElement!.parentElement!.style.gridTemplateColumns = "minmax(0, 1fr)"; });
      for (const panelWidth of [360, 440, 560, 720]) {
        await panel.evaluate((element, size) => { element.style.width = `${size}px`; }, panelWidth);
        await checkLayout();
        const actionBox = (await row.locator("[data-list-row-actions]").boundingBox())!;
        const titleBox = (await row.getByText(title, { exact: true }).boundingBox())!;
        if (panelWidth < 672) expect(actionBox.y).toBeGreaterThan(titleBox.y + titleBox.height);
        else expect(actionBox.y).toBeLessThan(titleBox.y + titleBox.height);
        if (panelWidth === 440) await testInfo.attach("findings-narrow-desktop", { body: await panel.screenshot(), contentType: "image/png" });
      }
    }
    if (width === 390) await testInfo.attach("findings-phone", { body: await panel.screenshot(), contentType: "image/png" });
    const toggle = row.getByRole("button", { name: /^Move/ });
    await toggle.click();
    await expect(row.locator("[data-list-row-body]")).toHaveCount(0);
    await row.getByRole("button", { name: /^File task for/ }).click();
    await expect(page.getByRole("dialog", { name: "File a task" }).getByLabel("Title", { exact: true })).toHaveValue(title);
    await page.keyboard.press("Escape");
  }
});

test("each figure's own days stay inside their period on desk, tablet and phone", { tag: LAYOUT_REVIEW }, async ({ page }, testInfo) => {
  await addAssetByApi(page);
  expect((await page.request.post("/__journey/revenue-history")).ok()).toBe(true);
  const viewports = testInfo.project.name === "mobile"
    ? [{ width: 390, height: 844 }]
    : [{ width: 1440, height: 900 }, { width: 768, height: 1024 }, { width: 1024, height: 768 }];
  await page.goto(`/assets/${JOURNEY_ASSET}`);
  const period = page.getByRole("region", { name: "Traffic period" });
  const strips = period.locator("[data-stat] [data-bar-strip]");
  await expect(strips.first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    for (const strip of await strips.all()) await assertContained(strip);
    await assertNoPageOverflow(page);
  }
});

/** A site added the way the operator adds one: Home's first-run Add a site
 * opens one question over Home, the domain; the name is read off it; Enter
 * adds; the new asset opens on its Data sources. */
async function createAsset(page: Page, failSetup = false) {
  await page.goto("/");
  await expect(page.locator("[data-first-run]")).toBeVisible();
  await assertNoPageOverflow(page);
  for (const step of await page.locator("[data-first-run-step]").all()) await assertContained(step);
  await keyboardActivate(page, page.getByRole("button", { name: "Add your first product", exact: true }));
  const sheet = page.getByRole("dialog", { name: "Add a product" });
  await expect(sheet).toBeVisible();
  // A question asked over Home, not a page of its own.
  await expect(page).toHaveURL(/\/$/);
  const domain = sheet.getByLabel("Domain", { exact: true });
  await expect(domain).toBeFocused();
  await domain.fill(JOURNEY_ASSET);
  await expect(sheet.locator("[data-add-site-name]")).toHaveText("Journey Example");
  await assertNoPageOverflow(page);
  if (failSetup) expect((await page.request.post("/__journey/fail-next-save")).ok()).toBe(true);
  await page.keyboard.press("Enter");
  if (failSetup) {
    await expect(sheet.getByText("Setup not saved", { exact: true })).toBeVisible();
    const state = await (await page.request.get("/__journey/status")).json();
    expect(state.assets).toHaveLength(1);
    expect(state.documents["config/integrations.json"].assets[JOURNEY_ASSET]).toBeUndefined();
    await keyboardActivate(page, sheet.getByRole("button", { name: "Retry setup", exact: true }));
  }
  await expect(page).toHaveURL(new RegExp(`/assets/${JOURNEY_ASSET.replace(".", "\\.")}/sources$`));
  await expect(page.getByRole("heading", { name: /^Journey Example/, level: 1 })).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Add a product" })).toHaveCount(0);
  const state = await (await page.request.get("/__journey/status")).json();
  expect(state.assets).toHaveLength(1);
  expect(state.requests.filter((row: { method: string; path: string }) => row.method === "POST" && row.path === "/api/assets")).toHaveLength(1);
}

/** The site `createAsset` adds, for a journey whose subject comes after the
 * add: the two writes Add sends, from the plan it builds, without the sheet.
 * The page stays where it is. */
async function addAssetByApi(page: Page) {
  const settings = await page.request.get("/api/settings");
  expect(settings.ok()).toBe(true);
  const { sources, entities } = (await settings.json()) as SettingsPayload;
  const plan = planWrites(siteDraft({ domain: JOURNEY_ASSET, displayName: "Journey Example", prelaunch: false }),
    sources.rows, entities?.rows ?? [], new Date(JOURNEY_NOW));
  const headers = { origin: new URL(settings.url()).origin };
  expect((await page.request.post("/api/assets", { headers, data: plan.row })).status()).toBe(201);
  expect((await page.request.put("/api/config", { headers, data: { ops: plan.ops, slug: plan.slug } })).ok()).toBe(true);
}

test('journey definitions save and Undo through the real settings flow', { tag: [PR_SMOKE, PHONE_NIGHTLY] }, async ({ page, request }) => {
  await addAssetByApi(page);
  await page.goto(`/assets/${JOURNEY_ASSET}/journeys`);
  await page.getByRole('button', { name: 'Create journey', exact: true }).click();
  const editor = page.getByRole('region', { name: 'Journey definition' });
  await editor.getByLabel('Journey name *', { exact: true }).fill('Create account');
  await editor.getByLabel('Goal *', { exact: true }).fill('Grow accounts');
  await editor.getByLabel('GA4 event *', { exact: true }).nth(0).fill('page_view');
  await editor.getByLabel('GA4 event *', { exact: true }).nth(1).fill('sign_up');
  await page.route('**/api/config', (route) => route.fulfill({ status: 503, json: { error: 'Fixture save is unavailable.' } }), { times: 1 });
  await editor.getByRole('button', { name: 'Save definition', exact: true }).click();
  await expect(editor.getByRole('alert')).toBeVisible();
  await expect(editor.getByLabel('Journey name *', { exact: true })).toHaveValue('Create account');
  await editor.getByRole('button', { name: 'Save definition', exact: true }).click();
  await expect(editor.getByRole('status')).toContainText('Saved');
  const state = await (await request.get('/__journey/status')).json();
  expect(state.documents['config/value-events.json'].assets[JOURNEY_ASSET].journeys).toHaveLength(1);
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(editor.getByRole('status')).toContainText('Previous definition restored');
  const restored = await (await request.get('/__journey/status')).json();
  expect(restored.documents['config/value-events.json'].assets[JOURNEY_ASSET]?.journeys).toBeUndefined();
  await assertNoPageOverflow(page);
});

test('ordered journey loss and weekly history retain their dates and planned states', { tag: PR_SMOKE }, async ({ page, request }, testInfo) => {
  await addAssetByApi(page);
  expect((await request.post('/__journey/ordered-journeys')).ok()).toBe(true);
  await page.goto(`/assets/${JOURNEY_ASSET}/journeys`);
  const monitor = page.locator('[data-journey-monitor]');
  await expect(monitor.getByRole('heading', { name: 'Account growth', exact: true })).toBeVisible();
  await expect(monitor).toContainText('5,800');
  await expect(monitor.locator('.journey-baseline')).toContainText('24,000');
  await expect(monitor.locator('.journey-baseline')).toContainText('100%');
  await expect(monitor.locator('[data-step-index="4"] .journey-step-count')).toContainText('11%');
  await expect(monitor.locator('[data-largest-loss="true"] .journey-step-dropoff')).toContainText('61.7% drop-off');
  await expect(page.locator('#boot-splash')).toHaveCount(0);
  await page.evaluate(() => window.scrollTo(0, 0));
  await assertNoPageOverflow(page);
  await page.screenshot({ path: testInfo.outputPath('ordered-journey-steps.png'), fullPage: true });
  await expect(monitor.getByRole('button', { name: 'Over time', exact: true })).toHaveCount(0);
  await expect(monitor.getByRole('heading', { name: 'Save plan over time', exact: true })).toBeVisible();
  await monitor.getByRole('button', { name: 'Inspect Create account', exact: true }).click();
  await expect(monitor.getByRole('img', { name: 'Create account: weekly percentage of visitors', exact: true })).toBeVisible();
  await expect(monitor.locator('.journey-step')).toHaveCount(5);
  await monitor.getByText('All step changes', { exact: true }).click();
  await expect(monitor.getByRole('heading', { name: 'Where continuation changed' })).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: testInfo.outputPath('ordered-journey-history.png'), fullPage: true });
  if (testInfo.project.name === 'mobile') await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
  await page.getByRole('button', { name: 'Switch to light theme' }).click();
  if (testInfo.project.name === 'mobile') {
    await page.getByRole('dialog', { name: 'Navigation', exact: true }).getByRole('button', { name: 'Close', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Navigation', exact: true })).toHaveCount(0);
  }
  await assertNoPageOverflow(page);
  await page.screenshot({ path: testInfo.outputPath('ordered-journey-history-light.png'), fullPage: true });
  await monitor.getByRole('button', { name: /Aug 24–30, 2026:.*of visitors reached Create account/ }).click();
  await expect(monitor).toContainText('Viewing week');
  await expect(monitor).toContainText('Aug 24');
  await monitor.getByRole('button', { name: 'Return to 28-day period' }).click();
  await expect(monitor).toContainText('5,800');
  await monitor.getByRole('button', { name: 'Definition', exact: true }).click();
  const editor = page.getByRole('region', { name: 'Journey definition' });
  await editor.getByLabel('Journey name *', { exact: true }).fill('Account conversion');
  await editor.getByRole('button', { name: 'Save definition', exact: true }).click();
  await expect(monitor.getByRole('heading', { name: 'Account conversion', exact: true })).toBeVisible();
  await expect(monitor).toContainText('5,800');
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(monitor.getByRole('heading', { name: 'Account growth', exact: true })).toBeVisible();
  await editor.getByRole('button', { name: 'Close', exact: true }).click();
  await monitor.getByRole('button', { name: /Become a subscriber/ }).click();
  await expect(monitor).toContainText('Planned journey');
  await monitor.getByRole('button', { name: /Discover useful pages/ }).click();
  await expect(monitor).toContainText('Session paths');
  await assertNoPageOverflow(page);
});

test('asset order moves in Settings, persists across every list, and supports guarded Undo', { tag: PHONE_NIGHTLY }, async ({ page, request }, testInfo) => {
  expect((await request.post('/__journey/wall-feed')).ok()).toBe(true);
  const wall = await (await request.get('/api/wall')).json();
  const initial: string[] = wall.assets.map((asset: { id: string }) => asset.id);
  const first = wall.assets[0] as { id: string; displayName: string };
  const second = wall.assets[1] as { id: string; displayName: string };
  const reordered = [second.id, first.id, ...initial.slice(2)];
  const ids = (selector: string, attribute: string) => page.locator(selector).evaluateAll((rows, name) => rows.map(row => row.getAttribute(name)), attribute);
  const saved = page.locator('[data-sonner-toast]').filter({ hasText: 'Product order saved' });
  // The list moves as soon as the button is pressed. What follows a move here
  // (a reload, a second operator) must follow its save.
  const move = async (direction: 'up' | 'down') => {
    await page.getByRole('button', { name: `Move ${first.displayName} ${direction}`, exact: true }).click();
    await expect(saved).toBeVisible();
  };
  await page.goto('/settings/tv-dashboard');
  await expect.poll(() => ids('[data-site-arrange-row]', 'data-site-arrange-row')).toEqual(initial);
  await move('down');
  await expect.poll(() => ids('[data-site-arrange-row]', 'data-site-arrange-row')).toEqual(reordered);
  await saved.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(page.locator('[data-sonner-toast]').filter({ hasText: 'Product order restored' })).toBeVisible();
  await expect.poll(() => ids('[data-site-arrange-row]', 'data-site-arrange-row')).toEqual(initial);
  await move('down');
  await expect.poll(() => ids('[data-site-arrange-row]', 'data-site-arrange-row')).toEqual(reordered);
  await page.reload();
  await expect.poll(() => ids('[data-site-arrange-row]', 'data-site-arrange-row')).toEqual(reordered);
  await testInfo.attach('asset ordering', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
  // Home's site rows and the Sites list follow the saved order.
  for (const [route, attribute] of [['/', 'data-portfolio-row'], ['/assets', 'data-portfolio-row']] as const) {
    await page.goto(route);
    await expect.poll(() => ids(`main [${attribute}]`, attribute)).toEqual(reordered);
  }
  const menu = page.getByRole('button', { name: 'Open navigation', exact: true });
  if (await menu.isVisible()) await menu.click();
  const expand = page.getByRole('button', { name: 'Expand the product list', exact: true });
  if (await expand.isVisible()) await expand.click();
  await expect.poll(() => ids('[data-nav-asset]:visible', 'data-nav-asset')).toEqual(reordered);
  await page.goto('/wall');
  await expect.poll(() => ids('[data-wall-sites] [data-site-row]', 'data-site-row')).toEqual(reordered);
  // A second operator changes the saved order before this operator presses Undo.
  await page.goto('/settings/tv-dashboard');
  await move('up');
  await expect.poll(() => ids('[data-site-arrange-row]', 'data-site-arrange-row')).toEqual(initial);
  const changed = await request.patch(`/api/assets/${initial[2]}/order`, { data: { to: initial[0] } });
  expect(changed.ok()).toBe(true);
  const latest = ((await changed.json()).order as string[]).filter(id => initial.includes(id));
  await saved.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(page.getByText('Product order changed elsewhere. Refresh before moving again.', { exact: true })).toBeVisible();
  await expect.poll(() => ids('[data-site-arrange-row]', 'data-site-arrange-row')).toEqual(latest);
  expect((await (await request.get('/api/wall')).json()).assets.map((asset: { id: string }) => asset.id)).toEqual(latest);
});

test('Arrange on the Assets page drags an asset to the top and switches one off the TV, and Home, Assets and the Wall follow', { tag: PR_SMOKE }, async ({ page, request }, testInfo) => {
  expect((await request.post('/__journey/wall-feed')).ok()).toBe(true);
  const wall = await (await request.get('/api/wall')).json();
  const sites = wall.assets as { id: string; displayName: string }[];
  const initial = sites.map((site) => site.id);
  const last = sites.at(-1)!;
  const first = sites[0]!;
  const reordered = [last.id, ...initial.filter((id) => id !== last.id)];
  const ids = (selector: string, attribute: string) => page.locator(selector).evaluateAll((rows, name) => rows.map(row => row.getAttribute(name)), attribute);
  const arranged = () => ids('[data-site-arrange-row]', 'data-site-arrange-row');

  await page.goto('/assets');
  await expect(page.locator('main [data-portfolio-row]').first()).toBeVisible();
  const arrange = page.locator('[data-assets-arrange-open]');
  // On a phone Arrange sits behind the fold with the order and the stage.
  if (!(await arrange.isVisible())) await page.getByRole('button', { name: /Order & stage/ }).click();
  await arrange.click();
  await expect.poll(arranged).toEqual(initial);

  const row = (id: string) => page.locator(`[data-site-arrange-row="${id}"]`);
  if ((page.viewportSize()?.width ?? 1440) >= 640) {
    // The browser's own drag, by the grip: pressed, carried in steps, released
    // on the first row's top edge, where the line says it lands.
    const grip = (await row(last.id).locator('[data-site-arrange-grip]').boundingBox())!;
    const onto = (await row(first.id).boundingBox())!;
    const from = { x: grip.x + grip.width / 2, y: grip.y + grip.height / 2 };
    const to = { x: onto.x + onto.width / 2, y: onto.y + 4 };
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    for (let i = 1; i <= 10; i += 1) await page.mouse.move(from.x + ((to.x - from.x) * i) / 10, from.y + ((to.y - from.y) * i) / 10);
    // The browser reports where a drag is on the moves after it arrives, so
    // the hand rests there a moment, as a hand does.
    for (let i = 0; i < 3; i += 1) await page.mouse.move(to.x, to.y + i % 2);
    await expect(row(first.id).locator('[data-site-arrange-drop="top"]')).toBeVisible();
    await expect(row(first.id).locator('[data-site-arrange-drop="top"]')).toHaveText(`Above ${first.displayName}`);
    await testInfo.attach('arrange mid-drag', { body: await page.screenshot(), contentType: 'image/png' });
    await page.mouse.up();
  } else {
    // A phone moves the same site with its arrows, one place a press.
    for (let place = initial.length - 1; place > 0; place -= 1) {
      await page.getByRole('button', { name: `Move ${last.displayName} up`, exact: true }).click();
      await expect.poll(async () => (await arranged()).indexOf(last.id)).toBe(place - 1);
      await expect(page.getByRole('button', { name: `Move ${last.displayName} up`, exact: true })).toBeEnabled({ enabled: place - 1 > 0 });
    }
  }
  await expect.poll(arranged).toEqual(reordered);
  await expect(page.locator('[data-sonner-toast]').filter({ hasText: 'Product order saved' }).last()).toBeVisible();

  // One switch takes the first site off the TV, saved with its own Undo.
  await page.getByRole('switch', { name: `TV for ${first.displayName}`, exact: true }).click();
  await expect(page.locator('[data-sonner-toast]').filter({ hasText: `Saved — ${first.displayName} hidden on the TV` })).toBeVisible();
  await expect.poll(async () => (await (await request.get('/api/wall')).json()).dashboard.sites?.[first.id]).toEqual({ tv: false });
  await testInfo.attach('arrange switched', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
  await page.getByRole('link', { name: 'Done', exact: true }).click();

  // Home and the Sites list draw the dragged site first and keep the other.
  for (const route of ['/', '/assets']) {
    await page.goto(route);
    await expect.poll(() => ids('main [data-portfolio-row]', 'data-portfolio-row')).toEqual(reordered);
  }
  // The TV draws it first too, and leaves the switched-off site out of every widget.
  await page.goto('/wall');
  await expect.poll(() => ids('[data-wall-sites] [data-site-row]', 'data-site-row')).toEqual(reordered.filter((id) => id !== first.id));
});

test('Mediavine signs in in the panel, its asset is matched by domain and synced on Start, and it disconnects', { tag: PR_SMOKE }, async ({ page }, testInfo) => {
  await addAssetByApi(page);
  await page.goto('/integrations');
  // Mediavine connects in the panel over the list: the login is shown to
  // Mediavine before it is kept.
  await page.locator('[data-integration-tile="mediavine"]').getByRole('button', { name: 'Connect Mediavine', exact: true }).click();
  const panel = page.locator('[data-connect-panel="mediavine"]');
  await panel.getByLabel('Email', { exact: true }).fill('journey@example.test');
  await panel.getByLabel('Password', { exact: true }).fill('not-the-password');
  await keyboardActivate(page, panel.getByRole('button', { name: 'Connect', exact: true }));
  // A refused login is never kept, and its password is not left on screen.
  await expect(panel.locator('[data-connect-state="refused"]')).toHaveText('Mediavine rejected these details');
  await expect(panel.getByLabel('Password', { exact: true })).toHaveValue('');
  let state = await (await page.request.get('/__journey/status')).json();
  expect(state.requests.filter((row: { path: string }) => row.path === '/api/integrations/mediavine/connect')).toHaveLength(1);
  await panel.getByLabel('Password', { exact: true }).fill(JOURNEY_KEY);
  await keyboardActivate(page, panel.getByRole('button', { name: 'Connect', exact: true }));
  await expect(panel.locator('[data-connect-state="accepted"]')).toBeVisible();
  // The account's site, found once and matched to this site by its domain:
  // ticked, nothing written before Start.
  const row = panel.locator(`[data-site-row="${JOURNEY_ASSET}"]`);
  await expect(row).toHaveAttribute('data-site-state', 'matched');
  await expect(row).toHaveAttribute('data-site-checked', '');
  await expect(row.locator('[data-site-detail]')).toHaveText(JOURNEY_ASSET);
  state = await (await page.request.get('/__journey/status')).json();
  expect(state.documents['config/integrations.json'].assets[JOURNEY_ASSET]['ad-network'].mediavineSiteId).toBeUndefined();
  await page.screenshot({ path: testInfo.outputPath('mediavine-panel-matched.png'), fullPage: true });
  // Start saves the site on its Data sources entry and runs the sync now.
  await keyboardActivate(page, panel.locator('[data-sites-start]'));
  await expect(row.locator('[data-connection]')).toHaveAttribute('data-connection', 'working', { timeout: 60_000 });
  state = await (await page.request.get('/__journey/status')).json();
  expect(state.documents['config/integrations.json'].assets[JOURNEY_ASSET]['ad-network'].mediavineSiteId).toBe('journey-mediavine-site');
  await page.keyboard.press('Escape');
  await page.goto(`/assets/${JOURNEY_ASSET}/sources`);
  const adRevenue = page.locator('#integrations').getByRole('button', { name: /^Ad revenue(?! details)/ });
  await expect(adRevenue).toHaveAccessibleName(/Working/);
  await adRevenue.click();
  const revenue = page.getByRole('region', { name: 'Mediavine revenue', exact: true });
  await expect(revenue).toHaveCount(0);
  await page.getByRole('link', { name: 'Revenue controls' }).click();
  await expect(page).toHaveURL(/financials#mediavine$/);
  await expect(revenue.getByRole('button', { name: 'Refresh revenue' })).toBeEnabled();
  await revenue.getByText('Backfill or recheck dates', { exact: true }).click();
  await expect(revenue.getByRole('button', { name: 'Fetch dates' })).toBeEnabled();
  await expect(revenue).toContainText('2026-09-04');
  // Mediavine's two totals for the same days, as one labelled figure.
  await expect(revenue.locator('[data-mediavine-difference]')).toContainText('off by $0.02');
  await revenue.getByText('Forecast settings', { exact: true }).click();
  await revenue.getByLabel('Forecast holiday calendar').selectOption('US');
  await revenue.getByRole('button', { name: 'Save forecast calendar' }).click();
  await expect(revenue.getByRole('button', { name: 'Save forecast calendar' })).toBeDisabled();
  await assertNoPageOverflow(page);
  await page.screenshot({ path: testInfo.outputPath('mediavine-money-controls.png'), fullPage: true });
  await page.goto('/financials?period=2026-09');
  // Money's answer states the month in whole dollars; the cents are the site
  // Overview's, checked below.
  await expect(page.locator('[data-money-revenue]')).toContainText('$5');
  await expect(page.getByRole('main')).not.toContainText('$5.02');
  await assertNoPageOverflow(page);
  await page.screenshot({ path: testInfo.outputPath('mediavine-financials-after.png'), fullPage: true });
  await page.goto(`/assets/${JOURNEY_ASSET}`);
  await expect(page.getByRole('main')).toContainText('$5.00');
  await page.goto('/integrations');
  // A saved connection's row shows its collection health, read by the ingest
  // from what the sync recorded.
  const tile = page.locator('[data-integration-tile="mediavine"]');
  await expect(tileHealth(tile)).toHaveAttribute('data-connection', 'working');
  // Removal is on the connection itself: Manage opens it in the panel;
  // Disconnect, then one confirmation naming the sites that stop and what is
  // deleted.
  await tile.getByRole('button', { name: 'Manage Mediavine', exact: true }).click();
  await panel.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(panel.locator('[data-disconnect-stops]')).toContainText('Journey Example');
  await panel.getByRole('button', { name: 'Disconnect Mediavine', exact: true }).click();
  await expect(tileHealth(tile)).toHaveAttribute('data-connection', 'not-connected');
  // Its toast can be tabbed past and closes without dropping focus.
  await tabPastToast(page, page.locator('[data-sonner-toast]', { hasText: 'Disconnected — Mediavine' }));
  // The site keeps its mapping: connecting again lists it as already mapped,
  // not as Not using.
  state = await (await page.request.get('/__journey/status')).json();
  expect(state.documents['config/integrations.json'].assets[JOURNEY_ASSET]['ad-network']).toMatchObject({ mediavineSiteId: 'journey-mediavine-site' });
  expect(state.documents['config/integrations.json'].assets[JOURNEY_ASSET]['ad-network'].status).not.toBe('skipped');
  await page.goto('/financials?period=2026-09');
  // The disconnected network's revenue stays booked: Money's figure, whole dollars.
  await expect(page.locator('[data-money-revenue]')).toContainText('$5');
});

/** The fixture's money, with separate saved operator and provider clocks:
 * the zones and dates, the last day a provider report is due,
 * and every day's synthetic amount for last month and this one. */
interface SeededRevenue { timeZone: string; today: string; reportingTimeZone: string; reportingToday: string; through: string; days: { date: string; amountMinor: number }[] }

/** What the Wall's projection must say about that money, derived from it. The
 * synthetic history is exactly periodic (weekday, weekend and holiday traffic
 * at one rate), so a correct projection of a day not yet reported is that
 * day's own synthetic amount, and the month's projection is the month's sum. */
function expectedProjection(seed: SeededRevenue) {
  const month = seed.today.slice(0, 7);
  const previous = seed.days[0]!.date.slice(0, 7);
  const total = (keep: (date: string) => boolean) =>
    seed.days.filter((day) => keep(day.date)).reduce((sum, day) => sum + day.amountMinor, 0);
  const projected = total((date) => date.startsWith(month));
  const earned = total((date) => date.startsWith(month) && date <= seed.through);
  const previousMonth = total((date) => date.startsWith(previous));
  const usd = (minor: number, digits: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: digits, minimumFractionDigits: digits }).format(minor / 100);
  const ratio = projected / previousMonth - 1;
  const change = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 }).format(Math.abs(ratio));
  const previousLabel = new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' }).format(new Date(`${previous}-15T12:00:00Z`));
  return { change, comparisonDirection: ratio > 0 ? 'above' : ratio < 0 ? 'below' : 'level with', previousLabel, tone: ratio > 0 ? 'positive' : ratio < 0 ? 'negative' : 'neutral', headline: usd(projected, 0), reported: `${usd(earned, 2)} reported through ${seed.through}`, versus: `${change} ${ratio > 0 ? 'above' : ratio < 0 ? 'below' : 'level with'} ${previousLabel}` };
}

// The store's projection is the month's pace beside the revenue figure, and
// the change against last month's total; the Wall draws no daily bars and no
// asset card.
test("a Wall whose app fails to arrive reloads by itself and draws, and a drawn Wall is never reloaded", desktopOnly("the guard is the page's own, at any size"), async ({ page }) => {
  await page.clock.install({ time: new Date(WALL_FIXTURE_NOW) });
  await wallScene(page, "six", { clock: false });
  // The app's entry, as source or as the built bundle, fails once, as it does
  // when the server restarts in the middle of the load.
  let entries = 0;
  await page.route(/\/(?:src\/main\.tsx|assets\/index-[\w-]+\.js)(?:\?[^/]*)?$/, (route) => (entries++ === 0 ? route.abort() : route.continue()));
  let loads = 0;
  page.on("load", () => void (loads += 1));
  await page.goto("/wall");
  await expect.poll(() => loads).toBe(1);
  await expect(page.locator("#root > *")).toHaveCount(0);
  await page.clock.runFor(29_000);
  expect(loads).toBe(1);
  await page.clock.runFor(2_000);
  await expect(page.locator("[data-wall-sites]")).toBeVisible();
  expect(entries).toBe(2);
  expect(loads).toBe(2);
  // Drawn: the reloaded page's own check, and every later minute, leave it.
  await page.clock.runFor("11:00");
  expect(loads).toBe(2);
  await expect(page.locator("[data-wall-sites]")).toBeVisible();
});

test('the Wall states the month on pace from the store\'s projection, and draws no asset card', { tag: PHONE_NIGHTLY }, async ({ page }, testInfo) => {
  await addAssetByApi(page);
  const seeded = await page.request.post('/__journey/revenue-history');
  expect(seeded.ok()).toBe(true);
  const seed = (await seeded.json()) as SeededRevenue;
  // The fixture's zone, from its own config store, not the checkout's.
  expect(seed.timeZone).toBe(JOURNEY_TIME_ZONE);
  expect(seed.reportingTimeZone).toBe('America/Los_Angeles');
  expect(seed.reportingToday).toBe('2026-09-06');
  expect(seed.through).toBe('2026-09-04');
  const expected = expectedProjection(seed);
  await page.goto('/wall');
  // This site is the only one with money, so its projection is the month's pace.
  const revenue = page.locator('[data-wall-revenue]');
  await expect(revenue).toHaveAttribute('data-wall-revenue', 'pace');
  await expect(revenue.locator('[data-revenue-pace]')).toContainText(expected.headline);
  const comparison = revenue.locator('[data-metric-movement]');
  await expect(comparison).toContainText(expected.change);
  await expect(comparison).toContainText(expected.comparisonDirection);
  await expect(comparison).toContainText(`vs ${expected.previousLabel}`);
  await expect(comparison).toHaveAttribute('data-tone', expected.tone);
  // At 05:00 Pacific the 06:10 reporting cutoff has not passed. Yesterday
  // stays unknown; a retained Sep4 estimate cannot masquerade as Sep5.
  const providerYesterday = new Date(Date.parse(`${seed.reportingToday}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  expect(seed.through).not.toBe(providerYesterday);
  const displayYesterday = new Date(Date.parse(`${seed.today}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  await expect(revenue.locator('[data-revenue-yesterday="none"]')).toHaveText('Not reported yet');
  const reports = revenue.getByRole('group', { name: `Reports for ${formatSeriesDate(displayYesterday)} · ${seed.timeZone}` });
  await expect(reports.getByRole('img', { name: /waiting for report/i })).toHaveCount(1);
  await expect(reports.locator('.wall-revenue-reported-badge')).toHaveCount(0);
  await expect(revenue.locator('[data-revenue-yesterday-figure]')).toHaveCount(0);
  await expect(page.locator(`[data-wall-sites] [data-site-row="${JOURNEY_ASSET}"]`)).toBeVisible();
  // The daily bars, their legend and the asset card live on the desk now.
  await expect(page.locator('[aria-label*="daily active users from"]')).toHaveCount(0);
  await expect(page.locator('[data-property-card]')).toHaveCount(0);
  await revenue.screenshot({ path: testInfo.outputPath('revenue-projection-hero.png') });
  await page.screenshot({ path: testInfo.outputPath('revenue-projection-wall-after.png'), fullPage: true });
});

/** Every element on the page drawn in warn or error ink, fill, border or ring,
 * with what it says: what a room reads as an alarm. Runs in the page. */
function attentionTones() {
  const tone = /\b(?:text|bg|border|fill|stroke|ring|outline)-(?:warn|error)(?:\/\d+)?\b/;
  return [...document.querySelectorAll("[class]")]
    .filter((node) => tone.test(node.getAttribute("class") ?? ""))
    .map((node) => `${(node.getAttribute("class") ?? "").match(tone)?.[0]}: ${(node.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 60) || node.getAttribute("aria-label") || "(mark)"}`);
}

// Unconfigured sources are not failures; warn and error require an observed problem.
test("an empty installation's Wall is calm: the clock, no alarms, and a quiet line where assets will be", desktopOnly("a Wall size check: the TV and a laptop"), async ({ page }, testInfo) => {
  for (const [width, height] of [[1920, 1080], [1440, 900]] as const) {
    await wallAt(page, [width, height]);
    await expect(page.locator("[data-wall-strip]")).toBeVisible();
    await expect(page.locator("[data-system-state]")).toHaveCount(0);
    await expect(page.locator('[data-wall-sites="none"]')).toHaveText("No products yet");
    await expect(page.locator("[data-wall-work]")).toContainText("Tasks unknown");
    await expect(page.locator("[data-wall-needs]")).toContainText("Task status unavailable");
    await expect(page.locator("[data-wall-needs]")).not.toContainText("Nothing needs attention");
    expect(await page.evaluate(attentionTones), `the empty Wall at ${width}×${height}`).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath(`wall-empty-${width}.png`) });
  }
  // One site added, nothing connected yet: still nothing broke.
  await addAssetByApi(page);
  // Loaded again: the Wall already open would only be resized.
  await openWall(page, [1920, 1080]);
  for (const [width, height] of [[1920, 1080], [1440, 900]] as const) {
    await wallAt(page, [width, height]);
    await expect(page.locator(`[data-wall-sites] [data-site-row="${JOURNEY_ASSET}"]`)).toBeVisible();
    await expect(page.locator("[data-system-state]")).toHaveCount(0);
    expect(await page.evaluate(attentionTones), `the one-asset Wall at ${width}×${height}`).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath(`wall-one-site-${width}.png`) });
  }
});

/**
 * What a Wall card cuts off or squeezes, measured in the page. `audit:wall-fit`
 * looks for content spilling past the TV; a card that clips its own text
 * never spills, so this is the other half.
 *
 * - `clipped`: a text run an ancestor's overflow cuts off sideways. Designed
 *   truncation (`text-overflow: ellipsis`) is a choice and is not counted, and
 *   neither is a run an ancestor hides whole, such as a `FitLabel` that did not
 *   fit: it is not shown at all, so nothing of it is cut.
 * - `wrapped`: a label under `scope` that must stay on its one line and
 *   either broke onto a second line or overflowed its own box.
 */
function wallLegibility(scope: string) {
  const root = document.querySelector(".wall-root") ?? document.body;
  const clipped: { text: string; cut: number }[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = (node.nodeValue ?? "").trim();
    const parent = node.parentElement;
    if (!text || !parent || parent.closest("svg, script, style, .sr-only")) continue;
    // Responsive utility selectors can make a wordmark screen-reader-only
    // without adding the literal sr-only class to that element.
    let accessibleOnly = false;
    for (let el: Element | null = parent; el && el !== root; el = el.parentElement) {
      const style = getComputedStyle(el);
      if (style.clip === "rect(0px, 0px, 0px, 0px)" || style.clipPath === "inset(50%)") accessibleOnly = true;
    }
    if (accessibleOnly) continue;
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) {
      if (rect.width === 0) continue;
      let left = rect.left;
      let right = rect.right;
      let top = rect.top;
      let bottom = rect.bottom;
      let designedTruncation = false;
      for (let el: Element | null = parent; el && el !== root; el = el.parentElement) {
        const style = getComputedStyle(el);
        if (style.textOverflow === "ellipsis") designedTruncation = true;
        if (el.hasAttribute("data-wall-crawl-viewport") && el.closest("[data-wall-attention-ticker]")) designedTruncation = true;
        const box = el.getBoundingClientRect();
        if (style.overflowY !== "visible") {
          top = Math.max(top, box.top);
          bottom = Math.min(bottom, box.bottom);
        }
        if (style.overflowX === "visible") continue;
        left = Math.max(left, box.left + parseFloat(style.borderLeftWidth || "0"));
        right = Math.min(right, box.right - parseFloat(style.borderRightWidth || "0"));
      }
      if (bottom - top <= 0) continue;
      const cut = Math.max(rect.right - right, left - rect.left);
      if (cut > 1 && !designedTruncation) clipped.push({ text: text.slice(0, 40), cut: Math.round(cut) });
    }
  }
  const wrapped = [...document.querySelectorAll(scope)].flatMap((label) => {
    // A line is a run of text boxes that overlap vertically: the chart key sets
    // 16px words beside an 18px chip, whose tops differ on one line.
    const r = document.createRange();
    r.selectNodeContents(label);
    const rects = [...r.getClientRects()].filter((rect) => rect.width > 0).sort((a, b) => a.top - b.top);
    let lines = 0;
    let bottom = -Infinity;
    for (const rect of rects) {
      if (rect.top >= bottom - 1) lines += 1;
      bottom = Math.max(bottom, rect.bottom);
    }
    const overflows = label.scrollWidth - label.clientWidth > 1;
    return lines > 1 || overflows ? [{ text: (label.textContent ?? "").trim(), lines, overflows }] : [];
  });
  return { clipped, wrapped };
}

/** The header's four widgets and shared type as drawn. */
function stripGroups() {
  const strip = document.querySelector("[data-wall-strip]")!;
  const box = strip.getBoundingClientRect();
  const style = getComputedStyle(strip);
  const scale = box.width / parseFloat(style.width);
  const rect = (el: Element) => {
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
  };
  const groups = ["[data-strip-home]", "[data-strip-clock-group]", "[data-strip-agenda]", "[data-strip-countdown]"]
    .map((selector) => ({ selector, ...rect(strip.querySelector(selector)!) }));
  const labels = ["[data-strip-version]", "[data-strip-date]", "[data-strip-day-period]", "[data-strip-meeting-cue]", "[data-strip-countdown-unit]"]
    .flatMap((selector) => {
      const el = strip.querySelector(selector);
      if (!el) return [];
      const style = getComputedStyle(el);
      return [{ selector, size: parseFloat(style.fontSize), family: style.fontFamily }];
    });
  const marks = ["[data-strip-home] .brand-mark", "[data-strip-countdown-emoji]"]
    .map((selector) => ({ selector, ...rect(strip.querySelector(selector)!) }));
  return { height: box.height, box: rect(strip), groups, labels, marks,
    paddingTop: parseFloat(style.paddingTop) * scale,
    paddingBottom: parseFloat(style.paddingBottom) * scale,
    minHeight: parseFloat(style.minHeight) * scale,
    date: rect(strip.querySelector("[data-strip-date]")!),
    time: rect(strip.querySelector("[data-strip-time]")!),
    valueSize: parseFloat(getComputedStyle(strip.querySelector("[data-strip-countdown-value]")!).fontSize) };
}

/**
 * Where the Wall's five regions sit: each region's box, the canvas's, whether
 * the strip's meeting sits below its time (the strip wrapped) and how the
 * feed's rows fill it.
 */
function wallStack() {
  const box = (selector: string) => {
    const rect = document.querySelector(selector)!.getBoundingClientRect();
    return { top: Math.round(rect.top), left: Math.round(rect.left), right: Math.round(rect.right), bottom: Math.round(rect.bottom) };
  };
  const regions = (
    [
      ["strip", "[data-wall-strip]"],
      ["revenue", "[data-wall-revenue]"],
      ["sites", "[data-wall-sites]"],
      ["needs", "[data-wall-needs]"],
      ["feed", "[data-wall-feed]"],
    ] as const
  ).map(([name, selector]) => ({ name, ...box(selector) }));
  const strip = document.querySelector("[data-wall-strip]")!;
  const time = strip.querySelector("[data-strip-time]")!.getBoundingClientRect();
  const meeting = strip.querySelector("[data-strip-meeting]")!.getBoundingClientRect();
  const groups = [...strip.children].map((el) => el.getBoundingClientRect()).filter((rect) => rect.width > 0);
  const list = document.querySelector("[data-wall-feed] ol")!;
  // The rows drawn: in one column the feed lists the TV's rows at most and
  // hides the rest.
  const items = [...list.children].filter((item) => getComputedStyle(item).display !== "none");
  return {
    canvas: box("[data-wall-canvas]"),
    regions,
    strip: { wrapped: meeting.top >= time.bottom - 1, right: Math.round(Math.max(...groups.map((rect) => rect.right))) },
    feed: {
      cut: items.filter((item) => item.hasAttribute("data-feed-cut")).length,
      spare: Math.round(list.getBoundingClientRect().bottom - (items.at(-1)?.getBoundingClientRect().bottom ?? 0)),
      shown: items.length,
      fetched: list.children.length,
      newestFirst: items.every((item, i) => i === 0 || Date.parse(item.querySelector("time")!.dateTime) <= Date.parse(items[i - 1]!.querySelector("time")!.dateTime)),
    },
  };
}

/** On a portrait tablet or a phone the Wall is one column, full width, in the
 * operator's order, and its feed lists the TV's rows at most, newest first. */
function expectStackedInOrder(stack: ReturnType<typeof wallStack>, at: string) {
  expect(stack.feed.shown, `${at}: the feed lists at most the TV's rows`).toBe(Math.min(stack.feed.fetched, WALL_FEED_TV_ROWS));
  expect(stack.feed.newestFirst, `${at}: the feed newest first`).toBe(true);
  const order = [...stack.regions].sort((a, b) => a.top - b.top).map((region) => region.name);
  expect(order, `${at}: this custom layout stacks strip, revenue, attention, assets, feed`).toEqual(["strip", "revenue", "needs", "sites", "feed"]);
  for (const region of stack.regions) {
    expect(Math.abs(region.left - stack.canvas.left), `${at}: ${region.name} starts at the column's edge`).toBeLessThanOrEqual(1);
    expect(Math.abs(region.right - stack.canvas.right), `${at}: ${region.name} spans the column`).toBeLessThanOrEqual(1);
  }
  for (let i = 1; i < stack.regions.length; i++) {
    const [above, below] = [stack.regions.find((r) => r.name === order[i - 1])!, stack.regions.find((r) => r.name === order[i])!];
    expect(below.top, `${at}: ${below.name} below ${above.name}, not over it`).toBeGreaterThanOrEqual(above.bottom);
  }
}

test.describe(() => {
  // The fixture's own zone: its clock below reads 12:30 PM PT.
  test.use({ timezoneId: WALL_FIXTURE_TIME_ZONE });
  // The default groups work over asset rows beside revenue, attention and
  // the feed; every region's text and the asset names remain readable.
  test("the Wall cuts off no text in any region, and marks only the first asset's out-of-date live users", desktopOnly("a TV and a desk-width Wall; the phone Wall stacks one region per row"), async ({ page }, testInfo) => {
    await wallScene(page);
    const waitingScene = structuredClone(wallFixturePayload());
    waitingScene.assets.find(asset => asset.id === "summit.example")!.work = null;
    await page.route("**/api/wall", route => route.fulfill({ json: waitingScene }));
    for (const [width, height] of [[1920, 1080], [1440, 900]] as const) {
      await wallAt(page, [width, height]);
      // The Wall runs on the fixture's time, not the journey server's Sep 6.
      const time = page.locator("[data-wall-strip] [data-strip-time]");
      await expect(time).toHaveAttribute("datetime", WALL_FIXTURE_NOW);
      await expect(time).toHaveText("12:30PM");
      // The locale's day period, drawn apart from the numerals.
      await expect(time.locator("[data-strip-day-period]")).toHaveText("PM");
      // No header row above the strip: identity and time are the strip's.
      await expect(page.locator("[data-wall-header]")).toHaveCount(0);
      // So only the first site's reading is old, as the fixture means: every other
      // site's live users are fresh, beside the one out-of-date row.
      await expect(page.locator('[data-site-row] [data-live="stale"]')).toHaveCount(1);
      await expect(page.locator('[data-site-row="plume.example"] [data-live="stale"]')).toBeVisible();
      await expect(page.locator('[data-site-row="mosaic.example"] [data-live="stale"]')).toHaveCount(0);
      // Each live figure over its minute pulse: thirty bars on a fresh
      // reading, the old one dimmed.
      await expect(page.locator('[data-site-row="mosaic.example"] [data-metric-bar]')).toHaveCount(30);
      await expect(page.locator('[data-site-row="plume.example"] [data-metric-bar="recent"]')).toHaveCount(0);
      // Measure the type the TV shows: Inter swaps in, and a fallback face is wider.
      await page.evaluate(() => document.fonts.ready);
      const found = await page.evaluate(wallLegibility, "[data-wall-sites] .wall-portfolio-heading");
      expect(found.clipped, `text cut off at ${width}×${height}`).toEqual([]);
      expect(found.wrapped, `asset headings off their line at ${width}×${height}`).toEqual([]);
      // Empty readings stay on the metrics; the identity header stays icon and name only.
      const waitingRow = page.locator('[data-site-row="summit.example"]');
      await expect(waitingRow.locator('[data-site-name]')).toHaveText("Summit");
      await expect(waitingRow.locator('[data-site-health], [data-site-source], [data-site-waiting]')).toHaveCount(0);
      await expect(waitingRow.locator('[data-live] [aria-label="Unavailable"]')).toHaveText("—");
      await waitingRow.screenshot({ path: testInfo.outputPath(`wall-waiting-site-${width}.png`) });
      await page.locator('[data-site-row="plume.example"]').screenshot({ path: testInfo.outputPath(`wall-first-site-stale-${width}.png`) });
      await page.screenshot({ path: testInfo.outputPath(`wall-${width}.png`) });
    }
  });

  // The Wall on a phone and a portrait tablet, under a saved layout that
  // places the feed: the strip wraps instead of cutting anything off, each
  // site is a card whose charts span it with the live figure at its right
  // edge, the feed is as tall as its rows (the TV's twelve at most, newest
  // first) and nothing scrolls sideways.
  test("the Wall reads on a phone and a tablet: the strip wraps, metric tiles keep their height and the feed grows", desktopOnly("walks the phone and tablet widths itself"), async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    expect((await page.request.post("/__journey/wall-feed")).ok()).toBe(true);
    await wallScene(page, "fire", { layout: WALL_FEED_LAYOUT });
    for (const [width, height] of [[390, 844], [430, 932], [768, 1024]] as const) {
      await wallAt(page, [width, height]);
      // A portrait screen keeps the one column.
      await expect(page.locator(".wall-root")).toHaveAttribute("data-wall-layout", "stack");
      await expect(page.locator('[data-site-row] [data-live]:not([data-live="none"])')).toHaveCount(wallFixtureRealtime(20, "fire").assets.length);
      await expect(page.locator("[data-wall-feed]")).toHaveAttribute("data-feed-state", "live");
      // The feed reads live before its first answer: its rows are measured
      // below, so wait for them.
      await expect(page.locator("[data-wall-feed] [data-feed-item]").first()).toBeAttached();
      await page.evaluate(() => document.fonts.ready);
      await assertNoPageOverflow(page);
      const found = await page.evaluate(() => {
        const box = (el: Element | null) => (el ? el.getBoundingClientRect() : null);
        const strip = document.querySelector("[data-wall-strip]")!;
        const stripBox = strip.getBoundingClientRect();
        const inside = (el: Element | null) => {
          const r = box(el);
          return r !== null && r.width > 0 && r.left >= stripBox.left - 1 && r.right <= stripBox.right + 1 && r.bottom <= stripBox.bottom + 1;
        };
        const rows = [...document.querySelectorAll("[data-site-row]")].filter((row) => row.querySelector("[data-site-today]"));
        const feed = document.querySelector("[data-wall-feed] ol")!;
        const items = [...feed.children].filter((item) => getComputedStyle(item).display !== "none");
        return {
          strip: {
            time: inside(strip.querySelector("[data-strip-time]")),
            date: inside(strip.querySelector("[data-strip-date]")),
            meeting: inside(strip.querySelector("[data-strip-meeting]")),
            countdown: inside(strip.querySelector("[data-strip-countdown]")),
            dateBelowTime: box(strip.querySelector("[data-strip-date]"))!.top >= box(strip.querySelector("[data-strip-time]"))!.bottom - 1,
            meetingBelow: box(strip.querySelector("[data-strip-meeting]"))!.top > box(strip.querySelector("[data-strip-time]"))!.bottom - 1,
          },
          cards: rows.map((row) => {
            const tiles = [...row.querySelectorAll<HTMLElement>(".wall-metric")];
            const charts = [...row.querySelectorAll<HTMLElement>(".wall-site-chart")];
            return {
              asset: row.getAttribute("data-site-row"),
              tileHeights: tiles.map(tile => Math.round(tile.getBoundingClientRect().height)),
              charts: charts.map(chart => ({ width: chart.getBoundingClientRect().width, tile: chart.closest(".wall-metric")!.getBoundingClientRect().width })),
            };
          }),
          feed: {
            cut: items.filter((item) => item.hasAttribute("data-feed-cut")).length,
            spare: Math.round(feed.getBoundingClientRect().bottom - (items.at(-1)?.getBoundingClientRect().bottom ?? 0)),
          },
        };
      });
      expect(found.strip, `${width}: strip groups whole, time and date first`).toEqual({
        time: true, date: true, meeting: true, countdown: true, dateBelowTime: true, meetingBelow: true,
      });
      expect(found.cards.length).toBeGreaterThan(3);
      for (const card of found.cards) {
        expect(card.tileHeights, `${width}: one tile height for ${card.asset}`).toEqual(card.tileHeights.map(() => card.tileHeights[0]));
        for (const chart of card.charts) expect(chart.width, `${width}: chart uses its tile width`).toBeGreaterThan(chart.tile * .6);
      }
      expect(found.feed, `${width}: the feed as tall as its rows`).toEqual({ cut: 0, spare: 0 });
      expectStackedInOrder(await page.evaluate(wallStack), `${width}`);
      await page.screenshot({ path: testInfo.outputPath(`wall-phone-${width}.png`), fullPage: true });
    }
  });

  test("the Wall's revenue comparison keeps facts beside the chart and the forecast distinct from last month's total", desktopOnly("measures the TV and phone comparison"), async ({ page, request }, testInfo) => {
    expect((await request.post("/__journey/wall-feed")).ok()).toBe(true);
    await wallScene(page, "fire");
    const scene = structuredClone(wallFixturePayload("fire"));
    for (const asset of scene.assets) {
      const projection = asset.revenueProjection;
      if (projection?.status !== "ready") continue;
      let before = 0;
      const days = projection.points.filter(point => !point.projected).map(point => {
        const amountMinor = point.cumulativeMinor - before;
        before = point.cumulativeMinor;
        return { date: point.date, amountMinor };
      });
      asset.revenueProjectionSources = [
        { source: "mediavine-journey", displayName: "Mediavine Journey", days: days.map(day => ({ ...day, amountMinor: day.amountMinor - 100 })) },
        { source: "stripe", displayName: "Stripe", days: days.map(day => ({ ...day, amountMinor: 100 })) },
      ];
    }
    await page.route("**/api/wall", route => route.fulfill({ json: scene }));
    for (const size of [[1920, 1080], [390, 844]] as const) {
      await wallAt(page, size);
      const revenue = page.locator('[data-wall-revenue="pace"]');
      await expect(revenue).toBeVisible();
      await expect(page.locator("#boot-splash")).toHaveCount(0);
      await page.evaluate(() => document.fonts.ready);
      const found = await revenue.evaluate(section => {
        const facts = section.querySelector(".wall-metric-summary")!.getBoundingClientRect();
        const chart = section.querySelector(".wall-metric-plot")!.getBoundingClientRect();
        const scale = (section as HTMLElement & { currentCSSZoom?: number }).currentCSSZoom ?? 1;
        const projected = section.querySelector(".wall-revenue-projection")!.getBoundingClientRect();
        const plot = section.querySelector(".wall-metric-chart")!.getBoundingClientRect();
        const icons = section.querySelector(".wall-revenue-sites")!.getBoundingClientRect();
        const movement = section.querySelector("[data-metric-movement]")!.getBoundingClientRect();
        const main = section.querySelector("[data-revenue-figure]")!.getBoundingClientRect();
        const yesterday = section.querySelector('[data-metric-fact="Yesterday"]')!.getBoundingClientRect();
        const readings = (kind: "current" | "forecast") => [...section.querySelectorAll(`[data-metric-cumulative-bar='${kind}']`)].map(bar => ({ date: bar.getAttribute("data-date"), value: Number(bar.getAttribute("data-value")), height: bar.getBoundingClientRect().height, bottom: bar.getBoundingClientRect().bottom }));
        return { height: section.getBoundingClientRect().height / scale, overlap: facts.right - chart.left, stacked: facts.bottom <= chart.top, chartWidth: chart.width, factsWidth: facts.width,
          yesterdayGap: yesterday.top - main.bottom, iconBottom: icons.bottom, movementTop: movement.top,
          projectedOffset: Math.hypot(projected.x + projected.width / 2 - plot.x - plot.width / 2, projected.y + projected.height / 2 - plot.y - plot.height / 2),
          actual: readings("current"), forecast: readings("forecast"), reference: Boolean(section.querySelector("[data-metric-previous-total]")), actualLine: Boolean(section.querySelector("[data-chart-line='solid']")) };
      });
      expect(found).toMatchObject({ reference: true, actualLine: false });
      expect(found.yesterdayGap).toBeGreaterThanOrEqual(0);
      expect(found.yesterdayGap).toBeLessThan(24);
      expect(found.projectedOffset).toBeLessThanOrEqual(5);
      if (size[0] === 1920) {
        expect(found.height).toBe(324);
        expect(found.stacked).toBe(false);
        expect(found.overlap / found.factsWidth).toBeGreaterThan(.6);
        expect(found.chartWidth / (found.chartWidth + found.factsWidth - found.overlap)).toBeGreaterThan(.8);
        expect(found.actual[0]!.bottom - found.iconBottom).toBeGreaterThan(32);
      } else {
        // The scrolling layout grows to fit the facts above the plot.
        expect(found.height).toBeGreaterThanOrEqual(324);
        await expect(revenue).toBeInViewport({ ratio: 1 });
        expect(found.stacked).toBe(true);
        expect(found.movementTop - found.iconBottom).toBeGreaterThanOrEqual(4);
      }
      expect(found.actual.length).toBeGreaterThan(0);
      expect(found.forecast.length).toBeGreaterThan(0);
      for (const bar of [...found.actual, ...found.forecast]) {
        expect(bar.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(Number.isFinite(bar.value)).toBe(true);
        expect(bar.height).toBeGreaterThan(0);
      }
      expect(found.forecast.every(bar => !found.actual.some(actual => actual.date === bar.date))).toBe(true);
      const segments = revenue.locator('[data-metric-cumulative-bar="current"]').last();
      const ads = segments.locator('[data-revenue-source="mediavine-journey"]');
      const stripe = segments.locator('[data-revenue-source="stripe"]');
      await expect(ads).toBeVisible();
      await expect(stripe).toBeVisible();
      expect(await ads.evaluate(el => getComputedStyle(el).fill)).not.toBe(await stripe.evaluate(el => getComputedStyle(el).fill));
      const key = revenue.getByRole("list", { name: "Revenue sources" });
      await expect(key.getByText("Stripe")).toBeInViewport();
      expect((await key.boundingBox())!.y).toBeGreaterThanOrEqual((await ads.boundingBox())!.y + (await ads.boundingBox())!.height - 1);
      await expect(revenue.locator("svg[role='img']")).toHaveAccessibleName(/Daily cumulative bars.*Filled: observed.*Outlined: forecast/);
      await expect(revenue.locator('[data-revenue-site="reported"] .wall-revenue-reported-badge').first()).toBeVisible();
      const projection = revenue.locator(".wall-revenue-projection");
      await expect(projection.locator(".wall-metric-note")).toHaveCSS("color", await projection.locator("[data-revenue-pace]").evaluate(el => getComputedStyle(el).color));
      expect(found.chartWidth).toBeGreaterThan(80);
      expect(found.factsWidth).toBeGreaterThan(80);
      await assertNoPageOverflow(page);
      await revenue.screenshot({ path: testInfo.outputPath(`wall-revenue-split-${size[0]}.png`) });
    }
  });

  test("the Wall's work metrics share one fixed height and compare the same point in each week", desktopOnly("the TV's fixed height", PR_SMOKE), async ({ page }, testInfo) => {
    const scene = await wallScene(page, "fire");
    await wallAt(page, [1920, 1080]);
    await expect(page.locator("#boot-splash")).toHaveCount(0);
    const work = page.locator("[data-wall-work]");
    const tiles = work.locator(".wall-metric");
    await expect(tiles).toHaveCount(3);
    await expect(work.locator("[data-work-row], [data-work-more]")).toHaveCount(0);
    await page.evaluate(() => document.fonts.ready);
    const geometry = await tiles.evaluateAll(elements => elements.map(element => {
      const scale = (element as HTMLElement & { currentCSSZoom?: number }).currentCSSZoom ?? 1;
      return { height: element.getBoundingClientRect().height / scale, top: element.getBoundingClientRect().top };
    }));
    const heading = (await work.locator(".wall-work-heading").boundingBox())!;
    expect(heading.height).toBeLessThanOrEqual(25);
    for (const tile of geometry) {
      expect(tile.height).toBeCloseTo(132, 0);
      expect(tile.top).toBeGreaterThanOrEqual(heading.y + heading.height);
    }
    expect(Math.max(...geometry.map(tile => tile.top)) - Math.min(...geometry.map(tile => tile.top))).toBeLessThanOrEqual(1);
    const status = work.getByRole("region", { name: "Task status", exact: true });
    const statusWidth = (await status.boundingBox())!.width;
    const decisionsWidth = (await work.getByRole("region", { name: "Your decisions", exact: true }).boundingBox())!.width;
    expect(statusWidth).toBeGreaterThan(decisionsWidth);
    const done = work.getByRole("region", { name: "Done this week", exact: true });
    expect((await done.boundingBox())!.width).toBeGreaterThan(statusWidth);
    const current = done.locator('[data-week-bar="current"]');
    const previous = done.locator('[data-week-bar="previous"]');
    await expect(current).toBeVisible();
    await expect(previous).toBeVisible();
    await expect(done.getByRole("img")).toHaveAccessibleName(/completed this week.*by the same time last week/);
    const ratio = await done.locator('[data-week-bar]').evaluateAll(bars => bars.map(bar =>
      Number.parseFloat(getComputedStyle(bar, '::before').width) / bar.getBoundingClientRect().width));
    expect(Math.max(...ratio)).toBeCloseTo(1, 2);
    await assertNoPageOverflow(page);
    await work.screenshot({ path: testInfo.outputPath("wall-work-metrics-1920.png") });
    await page.screenshot({ path: testInfo.outputPath("wall-work-full-1920.png"), fullPage: true });
    scene.variant = "four";
    await page.reload();
    await wallAt(page, [1920, 1080]);
    await expect(page.locator("#boot-splash")).toHaveCount(0);
    await expect(page.locator("[data-site-row]")).toHaveCount(4);
    await page.screenshot({ path: testInfo.outputPath("wall-four-assets-1920.png"), fullPage: true });
  });

  // The Wall on a laptop and a landscape tablet, under a saved layout that
  // places the feed: a landscape screen at least 1024 px wide draws the TV's
  // layout, zoomed by one scale (1470 × 830 is the TV at 77 %), so the feed is
  // a bounded column to the right of the site rows, the small type stays on
  // its floors, and the Wall fits the screen
  // exactly as the TV fits 1920 × 1080, measured by `pnpm audit:wall-fit`'s own
  // function.
  test("the Wall on a laptop is the TV's layout scaled to the screen: the feed a bounded column right of the asset rows, the small type on its floors, nothing cut off", desktopOnly("walks the laptop widths itself"), async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    expect((await page.request.post("/__journey/wall-feed")).ok()).toBe(true);
    await wallScene(page, "fire", { layout: WALL_FEED_LAYOUT });
    for (const [width, height] of [[1470, 830], [1024, 768]] as const) {
      await wallAt(page, [width, height]);
      await expect(page.locator('[data-site-row] [data-live]:not([data-live="none"])')).toHaveCount(wallFixtureRealtime(20, "fire").assets.length);
      await expect(page.locator("[data-wall-feed]")).toHaveAttribute("data-feed-state", "live");
      // The feed reads live before its first answer: its rows are measured
      // below, so wait for them.
      await expect(page.locator("[data-wall-feed] [data-feed-item]").first()).toBeAttached();
      await expect(page.locator(".wall-root")).toHaveAttribute("data-wall-layout", "tv");
      await page.evaluate(() => document.fonts.ready);
      await assertNoPageOverflow(page);
      const at = `${width}×${height}`;
      const found = await page.evaluate(() => {
        const root = document.querySelector(".wall-root") as HTMLElement & { currentCSSZoom?: number };
        const zoom = root.currentCSSZoom ?? 1;
        const box = (selector: string) => {
          const rect = document.querySelector(selector)!.getBoundingClientRect();
          return { top: rect.top, left: rect.left, right: rect.right, bottom: rect.bottom, width: rect.width };
        };
        // The size the eye gets: an element's own font size, zoomed.
        const drawn = (selector: string) => parseFloat(getComputedStyle(document.querySelector(selector)!).fontSize) * zoom;
        return {
          zoom,
          strip: box("[data-wall-strip]"),
          revenue: box("[data-wall-revenue]"),
          needs: box("[data-wall-needs]"),
          sites: box("[data-wall-sites]"),
          feed: box("[data-wall-feed]"),
          type: {
            axis: drawn("[data-site-weeks-axis]"),
            listLabel: drawn("[data-feed-label]"),
            listMeta: drawn("[data-feed-time]"),
            listLine: drawn("[data-feed-text]"),
            eyebrow: drawn("[data-wall-sites] .wall-portfolio-heading"),
          },
        };
      });
      // One scale for the whole Wall: the TV's 1920 × 1080 fitted to the screen.
      expect(found.zoom, `${at}: the TV's box fitted to the screen`).toBeCloseTo(Math.min(width / 1920, height / 1080), 3);
      // The TV's arrangement: the strip on top; revenue beside Needs attention over
      // the site rows; the feed to the right of all three, the body's height.
      expect(found.revenue.top, `${at}: revenue under the strip`).toBeGreaterThanOrEqual(found.strip.bottom);
      expect(found.needs.left, `${at}: Needs attention beside revenue`).toBeGreaterThanOrEqual(found.revenue.right);
      expect(found.sites.top, `${at}: the asset rows under revenue`).toBeGreaterThanOrEqual(found.revenue.bottom);
      expect(found.feed.left, `${at}: the feed right of the asset rows`).toBeGreaterThanOrEqual(found.sites.right);
      expect(found.feed.left, `${at}: the feed right of Needs attention`).toBeGreaterThanOrEqual(found.needs.right);
      expect(Math.abs(found.feed.top - found.revenue.top), `${at}: the feed from the body's top`).toBeLessThanOrEqual(1);
      // Bounded: its share of the row between 21 and 30 rem of the TV's box —
      // about a quarter of the screen — and the site rows take the rest.
      expect(found.feed.width, `${at}: the feed at least 21 rem`).toBeGreaterThanOrEqual(21 * 16 * found.zoom - 1);
      expect(found.feed.width, `${at}: the feed at most 30 rem`).toBeLessThanOrEqual(30 * 16 * found.zoom + 1);
      expect(found.feed.width / width, `${at}: the feed about a quarter of the screen`).toBeLessThan(0.3);
      expect(found.sites.width, `${at}: the asset rows take the rest`).toBeGreaterThan(found.feed.width * 2.5);
      // The small type on its floors: 11 px for the axis words and a list's
      // label and meta, 12 for the headings, 13 for a list's line.
      const floors = { axis: 11, listLabel: 11, listMeta: 11, eyebrow: 12, listLine: 13 } as const;
      for (const [step, floor] of Object.entries(floors)) {
        expect(found.type[step as keyof typeof floors], `${at}: ${step} on its ${floor} px floor`).toBeGreaterThanOrEqual(floor - 0.05);
      }
      // It fits the screen as the TV fits 1920 × 1080: nothing past the edge,
      // nothing painting outside its box, no text cut off, whole feed rows.
      const measured = await page.evaluate(measureWallFit);
      if ("error" in measured) throw new Error(`${at}: ${measured.error}`);
      const verdict = wallFitVerdict(measured);
      expect(verdict.fits, `${at}: past the screen by ${verdict.overWidth}×${verdict.overHeight} px: ${JSON.stringify(measured.worst)}`).toBe(true);
      expect(measured.ink, `${at}: painting outside its own box`).toEqual([]);
      expect(measured.clipped, `${at}: text cut off`).toEqual([]);
      expect(measured.feed.lastRowWhole, `${at}: the feed's lowest row cut`).not.toBe(false);
      expect(measured.sites.rows.length, `${at}: every asset a row`).toBe(wallFixturePayload("fire").assets.length);
      const headers = page.locator("[data-site-row] [data-site-name]");
      await expect(headers).toHaveCount(wallFixturePayload("fire").assets.length);
      await expect(page.locator("[data-site-name] [data-site-health], [data-site-name] [data-site-source], [data-site-mark]")).toHaveCount(0);
      for (const asset of wallFixturePayload("fire").assets) await expect(page.locator(`[data-site-row="${asset.id}"] [data-site-name]`)).toHaveText(asset.displayName);
      // Charts use the width and height left by their figure and axis.
      const charts = await page.evaluate(() => [...document.querySelectorAll("[data-site-row]")]
        .flatMap((row) => [...row.querySelectorAll(".wall-site-chart")].filter(chart => chart.querySelector("svg")).map((chart) => {
          const r = chart.getBoundingClientRect();
          const svg = chart.querySelector("svg")!.getBoundingClientRect();
          return { width: r.width, height: r.height, widthSpare: r.width - svg.width, heightSpare: r.height - svg.height };
        })));
      expect(charts.length, `${at}: rows draw charts`).toBeGreaterThan(0);
      for (const chart of charts) {
        expect(chart.width, `${at}: chart has readable width`).toBeGreaterThan(32);
        expect(chart.height, `${at}: chart has readable height`).toBeGreaterThan(20);
        expect(Math.abs(chart.widthSpare), `${at}: plot fills chart width`).toBeLessThan(2);
        expect(Math.abs(chart.heightSpare), `${at}: plot fills chart height`).toBeLessThan(2);
      }
      await page.screenshot({ path: testInfo.outputPath(`wall-laptop-${width}.png`) });
    }
  });

  test("the Wall's header groups stay readable without overlap or aggregate status", desktopOnly("walks the phone and tablet widths itself", LAYOUT_REVIEW), async ({ page }, testInfo) => {
    await wallScene(page);
    for (const [width, height] of [[1920, 1080], [1440, 900], [1024, 768], [768, 1024], [390, 844]] as const) {
      await wallAt(page, [width, height]);
      const strip = page.locator("[data-wall-strip]");
      await expect(strip.locator("[data-strip-countdown-emoji]")).toBeVisible();
      await expect(strip.locator("[data-strip-meeting]")).toBeVisible();
      await expect(strip.locator("[data-strip-countdown-value]")).toHaveText(/^\d+$/);
      await expect(strip.locator("[data-system-state], [data-strip-glyph]")).toHaveCount(0);
      await page.evaluate(() => document.fonts.ready);
      const found = await page.evaluate(stripGroups);
      const at = `${width}×${height}`;
      for (const group of [...found.groups, ...found.marks]) {
        expect(group.width, `${at}: ${group.selector} drawn`).toBeGreaterThan(0);
        expect(group.left, `${at}: ${group.selector} inside left`).toBeGreaterThanOrEqual(found.box.left - 1);
        expect(group.right, `${at}: ${group.selector} inside right`).toBeLessThanOrEqual(found.box.right + 1);
        expect(group.top, `${at}: ${group.selector} inside top`).toBeGreaterThanOrEqual(found.box.top - 1);
        expect(group.bottom, `${at}: ${group.selector} inside bottom`).toBeLessThanOrEqual(found.box.bottom + 1);
      }
      for (let i = 0; i < found.groups.length; i += 1) for (const other of found.groups.slice(i + 1)) {
        const group = found.groups[i]!;
        const overlap = Math.min(group.right, other.right) - Math.max(group.left, other.left) > 1
          && Math.min(group.bottom, other.bottom) - Math.max(group.top, other.top) > 1;
        expect(overlap, `${at}: ${group.selector} overlaps ${other.selector}`).toBe(false);
      }
      if (width > height) expect(found.date.right, `${at}: wide date sits to the clock's left`).toBeLessThanOrEqual(found.time.left + 1);
      else expect(found.date.top, `${at}: portrait date follows the clock`).toBeGreaterThanOrEqual(found.time.bottom - 1);
      expect(new Set(found.labels.map((label) => label.family)).size, `${at}: one font family`).toBe(1);
      const labelSize = (selector: string) => found.labels.find(label => label.selector === selector)!.size;
      const versionSize = labelSize("[data-strip-version]");
      const dateSize = labelSize("[data-strip-date]");
      const unitSize = labelSize("[data-strip-countdown-unit]");
      expect(dateSize, `${at}: the date is at least as prominent as build metadata`).toBeGreaterThanOrEqual(versionSize);
      expect(unitSize, `${at}: the countdown label is at least as prominent as build metadata`).toBeGreaterThanOrEqual(versionSize);
      expect(found.valueSize, `${at}: the countdown figure is no smaller than its unit`).toBeGreaterThanOrEqual(unitSize);
      const physicalScale = width > height ? Math.min(1, width / 1920, height / 1080) : 1;
      for (const label of found.labels) expect(label.size * physicalScale, `${at}: ${label.selector} meets its 11px readable floor`).toBeGreaterThanOrEqual(10.95);
      if (width > height) {
        const scale = Math.min(1, width / 1920, height / 1080);
        expect(found.height, `${at}: at least the TV's 72px header, scaled`).toBeGreaterThanOrEqual(72 * scale - 1);
        const groupSpan = Math.max(...found.groups.map((group) => group.bottom)) - Math.min(...found.groups.map((group) => group.top));
        const expectedHeight = Math.max(found.minHeight, groupSpan + found.paddingTop + found.paddingBottom);
        expect(Math.abs(found.height - expectedHeight), `${at}: readable groups plus real padding determine height`).toBeLessThanOrEqual(1);
        for (const group of found.groups) {
          expect(group.top - found.box.top, `${at}: ${group.selector} has real top padding`).toBeGreaterThanOrEqual(found.paddingTop - 1);
          expect(found.box.bottom - group.bottom, `${at}: ${group.selector} has real bottom padding`).toBeGreaterThanOrEqual(found.paddingBottom - 1);
        }
      }
      const legibility = await page.evaluate(wallLegibility, "[data-strip-date], [data-strip-countdown-unit]");
      expect(legibility.clipped, `${at}: no text clipped`).toEqual([]);
      expect(legibility.wrapped, `${at}: short header labels whole`).toEqual([]);
      await strip.screenshot({ path: testInfo.outputPath(`wall-strip-${width}.png`) });
      if (width === 1920) await page.screenshot({ path: testInfo.outputPath("wall-header-full-preview.png") });
    }
  });

  // Check the extra two- and four-site sizes during design reviews. The TV
  // fits 1920×1080 at every site count the contract names, measured by
  // the same function `pnpm audit:wall-fit` runs (scripts/wall-fit-measure.mts).
  // Nothing reaches past the screen, nothing paints outside its own box, no
  // text is cut off, and rows and plots use the region while remaining
  // readable at each supported density.
  for (const variant of WALL_FIXTURE_VARIANTS) {
    const fitCase = variant === "fire" ? "on fire" : `with ${variant} asset${variant === "one" ? "" : "s"}`;
    const tags = variant === "two" || variant === "four" ? [LAYOUT_REVIEW] : [];
    test(`the Wall fits the TV ${fitCase}, cutting off no text`, desktopOnly("the TV's budget; the phone Wall stacks one region per row", ...tags), async ({ page }, testInfo) => {
      // The source-health reads included: a failing source is read from them (`fire`),
      // and that Wall's feed has lines enough to fill its column.
      if (variant === "fire") expect((await page.request.post("/__journey/wall-feed")).ok()).toBe(true);
      await wallScene(page, variant);
      // The TV first: the laptop's Wall is compared with it.
      const sizes = ["one", "three", "six", "seven"].includes(variant)
        ? [[1920, 1080], [1440, 900], [390, 844]] as const : [[1920, 1080]] as const;
      for (const [width, height] of sizes) {
        const sites = wallFixturePayload(variant).assets;
        // Each variant is another installation's Wall, so it loads cold, as a
        // new tab would; this journey keeps the cold load at every size.
        await openWall(page, [width, height]);
        // Every site's live users landed: the heights are the finished Wall's.
        const region = page.locator("[data-wall-sites]");
        await expect(page.locator("#boot-splash")).toHaveCount(0);
        await expect(region.locator('[data-site-row] [data-live]:not([data-live="none"])')).toHaveCount(wallFixtureRealtime(20, variant).assets.length);
        await expect(page.locator("[data-wall-loop], [data-wall-timeline]")).toHaveCount(0);
        await expect(page.locator("[data-wall-work]")).toBeVisible();
        await expect(page.locator("[data-wall-needs]")).toBeVisible();
        if (variant === "fire") {
          const [, , , down, silent] = sites;
          const ticker = page.locator('[data-wall-attention-ticker] [data-attention-copy="original"]');
          await expect(ticker.locator('[data-needs-row="error"]').filter({ hasText: down!.displayName }).first()).toBeAttached();
          await expect(ticker.locator('[data-needs-row="warn"]').filter({ hasText: silent!.displayName }).first()).toBeAttached();
          await expect(page.locator("[data-wall-feed] [data-feed-item]").first()).toBeVisible();
          const empty = await page.locator("[data-wall-feed] ol").evaluate((list) => {
            const shown = [...list.children].filter((row) => getComputedStyle(row).visibility !== "hidden");
            return list.getBoundingClientRect().bottom - shown.at(-1)!.getBoundingClientRect().bottom;
          });
          expect(empty, "empty height under the feed's last line").toBeLessThanOrEqual(100);
        }
        await page.evaluate(() => document.fonts.ready);
        const measured = await page.evaluate(measureWallFit);
        if ("error" in measured) throw new Error(`${variant}: ${measured.error}`);
        const verdict = wallFitVerdict(measured);
        if (width > height) expect(verdict.fits, `${variant}: past the TV by ${verdict.overWidth}×${verdict.overHeight} px: ${JSON.stringify(measured.worst)}`).toBe(true);
        expect(measured.ink, `${variant}: painting outside its own box`).toEqual([]);
        expect(measured.clipped, `${variant}: text cut off`).toEqual([]);
        await expect(region.locator("[data-site-row]")).toHaveCount(sites.length);
        const rows = await region.locator("[data-site-row]").evaluateAll(rows => rows.map(row =>
          [...row.querySelectorAll(".wall-metric")].map(element => {
            const scale = (element as HTMLElement & { currentCSSZoom?: number }).currentCSSZoom ?? 1;
            return element.getBoundingClientRect().height / scale;
          })));
        for (const tiles of rows) {
          expect(tiles.length).toBeGreaterThan(0);
          // Each phone grid sizes its rows to its tallest tile, above the 156px floor.
          if (width === 390) expect(Math.min(...tiles)).toBeGreaterThanOrEqual(156);
          for (const tileHeight of tiles) expect(tileHeight, `${variant}: consistent metric height at ${width}`).toBeCloseTo(width === 390 || sites.length < 4 ? tiles[0]! : 132, 0);
        }
        // Fewer than four assets share the column's height instead of leaving it empty.
        if (width > height && sites.length < 4) {
          expect(Math.min(...rows.flat()), `${variant}: taller tiles at ${width}`).toBeGreaterThan(160);
          expect(measured.sites.spare, `${variant}: empty height under the assets at ${width}`).toBeLessThanOrEqual(1);
        }
        const list = region.locator(".wall-portfolio-list");
        if (width > height && sites.length > 3) {
          await expect(list).toHaveCSS("overflow-y", "auto");
          for (const asset of sites) {
            const row = region.locator(`[data-site-row="${asset.id}"]`);
            await row.scrollIntoViewIfNeeded();
            await expect(row).toBeInViewport();
          }
        }
        const totals = page.locator('[data-site-total="accounts"]');
        await expect(totals).toHaveText("6,267");
        if (variant !== "one") await expect(page.locator('[data-site-total="itemsRated"]')).toHaveText("13,904");
        const plot = region.locator(".wall-site-chart").first();
        const plotBox = await plot.boundingBox();
        expect(plotBox?.width, `${width}/${variant}: visible chart`).toBeGreaterThan(32);
        expect(plotBox?.height, `${width}/${variant}: readable chart`).toBeGreaterThan(20);
        await assertNoPageOverflow(page);
        await page.screenshot({ path: testInfo.outputPath(`wall-budget-${width}-${variant}.png`), fullPage: width === 390 });
      }
    });
  }

  // The independent Health and decisions preset, saved explicitly: Next up across the
  // TV under the strip, then Site health over revenue beside Needs attention
  // over the agents' week. It fits 1920×1080 and every laptop `pnpm
  // audit:wall-fit -- --viewports laptops` measures, by that tool's own
  // function, with the fixture's longest task titles, healthy, on fire and
  // with eight sites; on the TV every widget keeps its floor.
  for (const [width, height] of [[1920, 1080], [1280, 720], [1366, 768], [1440, 900], [1470, 830], [1512, 860], [1728, 1000]] as const) {
    // CI covers the TV and the smallest laptop. Review the in-between sizes on demand.
    const tags = width === 1920 || width === 1280 ? [] : [LAYOUT_REVIEW];
    test(`the Health and decisions Wall preset fits ${width}×${height} with Next up across the top, cutting off no text`, desktopOnly("a TV or laptop size of its own", ...tags), async ({ page }, testInfo) => {
      const preset = WALL_PRESETS.business;
      const widgets = wallLayoutWidgets(preset);
      const scene = await wallScene(page, "six", { layout: WALL_PRESETS.business });
      for (const variant of ["six", "fire", "eight"] as const) {
        scene.variant = variant;
        const at = `${variant} at ${width}×${height}`;
        await openWall(page, [width, height]);
        await expect(page.locator("#boot-splash")).toHaveCount(0);
        await expect(page.locator("[data-wall-slot]")).toHaveCount(widgets.length);
        const next = page.locator("[data-wall-next]");
        await expect(next.locator("[data-next-then-item]")).toHaveCount(4);
        await expect(next.locator("[data-next-working]")).toHaveCount(3);
        await expect(page.locator("[data-wall-health-row]")).toHaveCount(wallFixturePayload(variant).assets.length);
        await page.evaluate(() => document.fonts.ready);
        // Each widget's box in the Wall's own pixels: a laptop zooms the TV's.
        const boxes = await page.evaluate(() => {
          const root = document.querySelector(".wall-root") as HTMLElement & { currentCSSZoom?: number };
          const zoom = root.currentCSSZoom ?? 1;
          return Object.fromEntries([...document.querySelectorAll("[data-wall-slot]")].map((slot) => {
            const r = slot.firstElementChild!.getBoundingClientRect();
            return [slot.getAttribute("data-wall-slot")!, { left: r.left / zoom, right: r.right / zoom, top: r.top / zoom, bottom: r.bottom / zoom, width: r.width / zoom, height: r.height / zoom }];
          }));
        });
        expect(boxes.next!.top, `${at}: Next up under the strip`).toBeGreaterThanOrEqual(boxes.strip!.bottom);
        for (const below of ["health", "needs"]) expect(boxes[below]!.top, `${at}: ${below} under Next up`).toBeGreaterThanOrEqual(boxes.next!.bottom);
        expect(Math.abs(boxes.next!.left - boxes.health!.left), `${at}: Next up from the TV's left edge`).toBeLessThanOrEqual(1);
        expect(Math.abs(boxes.next!.right - boxes.needs!.right), `${at}: Next up to the TV's right edge`).toBeLessThanOrEqual(1);
        if (width === 1920) {
          for (const widget of widgets) {
            const floor = WALL_FLOORS[widget.type]!;
            const box = boxes[widget.type]!;
            expect(box.width + 1, `${at}: ${widget.type} at least its floor's width`).toBeGreaterThanOrEqual(floor.width);
            if (floor.height) expect(box.height + 1, `${at}: ${widget.type} at least its floor's height`).toBeGreaterThanOrEqual(floor.height);
          }
        }
        const measured = await page.evaluate(measureWallFit);
        if ("error" in measured) throw new Error(`${at}: ${measured.error}`);
        const verdict = wallFitVerdict(measured);
        expect(verdict.fits, `${at}: past the screen by ${verdict.overWidth}×${verdict.overHeight} px: ${JSON.stringify(measured.worst)}`).toBe(true);
        expect(measured.ink, `${at}: painting outside its own box`).toEqual([]);
        expect(measured.clipped, `${at}: text cut off`).toEqual([]);
        if (variant === "six") await page.screenshot({ path: testInfo.outputPath(`wall-business-${width}.png`) });
      }
    });
  }

  // Next up in a box exactly its floor on the TV: the five decisions
  // and the three held tasks with the fixture's longest titles all drawn, in
  // its two parts side by side, and nothing reaching past the box or cut off.
  test("Next up on the Wall draws whole in a box of its floor on the TV", desktopOnly("the TV's geometry", PR_SMOKE), async ({ page }, testInfo) => {
    await wallScene(page, "six", {
      layout: {
        version: 1,
        rows: [
          { id: "strip", height: "auto", widgets: [{ id: "strip", type: "strip", width: 1 }] },
          { id: "body", height: "fill", widgets: [{ id: "next", type: "next", width: 1 }] },
        ],
      },
    });
    await openWall(page, [1920, 1080]);
    await expect(page.locator("#boot-splash")).toHaveCount(0);
    const next = page.locator("[data-wall-next]");
    await expect(next.locator("[data-next-then-item]")).toHaveCount(4);
    await expect(next.locator("[data-next-working]")).toHaveCount(3);
    await page.evaluate(() => document.fonts.ready);
    const floor = NEXT_UP_FLOOR;
    const found = await next.evaluate(async (section, size) => {
      section.style.width = `${size.width}px`;
      section.style.height = `${size.height}px`;
      section.style.alignSelf = "start";
      section.style.justifySelf = "start";
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      const box = section.getBoundingClientRect();
      const past = (r: DOMRect) => r.left < box.left - 1 || r.right > box.right + 1 || r.top < box.top - 1 || r.bottom > box.bottom + 1;
      const outside: string[] = [];
      for (const el of section.querySelectorAll("*")) {
        const r = el.getBoundingClientRect();
        if (el.closest(".sr-only") || (r.width === 0 && r.height === 0)) continue;
        if (past(r)) outside.push(`${el.tagName} ${(el.textContent ?? "").trim().slice(0, 40)}`);
      }
      const walker = document.createTreeWalker(section, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.nodeValue?.trim() || node.parentElement!.closest(".sr-only")) continue;
        range.selectNodeContents(node);
        if ([...range.getClientRects()].some((r) => r.width > 0 && past(r))) outside.push(`text ${node.nodeValue.trim().slice(0, 40)}`);
      }
      const decisions = section.querySelector("[data-next-decisions]")!.getBoundingClientRect();
      const agents = section.querySelector("[data-next-agents]")!.getBoundingClientRect();
      return { width: Math.round(box.width), height: Math.round(box.height), outside, sideBySide: agents.left >= decisions.right - 1 };
    }, floor);
    expect(found).toEqual({ width: floor.width, height: floor.height, outside: [], sideBySide: true });
    const measured = await page.evaluate(measureWallFit);
    if ("error" in measured) throw new Error(measured.error);
    expect(measured.ink, "painting outside its own box").toEqual([]);
    expect(measured.clipped, "text cut off").toEqual([]);
    await next.screenshot({ path: testInfo.outputPath("wall-next-up-floor.png") });
  });
});

// The TV dashboard's layout is chosen in Settings. The fixture's store holds a
// layout of its own, strip over products, and a countdown the Tower cannot
// read beside it: the layout stays standing, is one of the choices, and a
// preset chosen over it can always be left for it again.
test("the TV draws a saved layout, a preset chosen in Settings replaces it, and the saved layout comes back", desktopOnly("the layout's save is the same on a phone", PR_SMOKE), async ({ page, request }, testInfo) => {
  await page.addInitScript(() => window.localStorage.setItem("noticeos:theme", "light"));
  await addAssetByApi(page);
  expect((await request.post("/__journey/refused-tower?part=countdown")).ok()).toBe(true);
  const wall = async (): Promise<WallConfig> => (await (await request.get("/__journey/status")).json()).documents["config/tower.json"].wall;
  const own = (await wall()).layout;
  const tv = async () => {
    await page.goto("/wall");
    await expect(page.locator("[data-wall-slot]").first()).toBeVisible();
    // The TV is dark whatever theme the desk uses.
    expect(await page.locator(".wall-root").evaluate((root) => getComputedStyle(root).getPropertyValue("--background").trim())).toMatch(/^oklch\(0%? 0 0\)$/u);
    return page.locator("[data-wall-slot]").evaluateAll((slots) => slots.map((slot) => slot.getAttribute("data-wall-slot")));
  };
  expect(await tv()).toEqual(["strip", "sites"]);

  // The layout editor's old address opens the setting that replaced it.
  await page.goto("/wall/edit");
  await expect(page).toHaveURL((url) => url.pathname === "/settings/tv-dashboard");
  const panel = page.locator("[data-settings-wall-layout]");
  const layout = panel.getByLabel("What the TV shows");
  const saved = panel.locator('[data-status-for="field:portfolio:TV layout"]');
  await expect(layout).toHaveValue("own");
  await layout.selectOption({ label: "Health and decisions" });
  await expect(saved).toHaveText(/^Saved/);
  await page.screenshot({ path: testInfo.outputPath("settings-tv-layout.png") });
  expect(await tv()).toEqual(wallLayoutWidgets(WALL_PRESETS.business).map((widget) => widget.type));

  await page.goto("/settings/tv-dashboard");
  await expect(layout).toHaveValue("business");
  await layout.selectOption({ label: "Your layout" });
  await expect(saved).toHaveText(/^Saved/);
  expect((await wall()).layout).toEqual(own);
  expect(await tv()).toEqual(["strip", "sites"]);

  // The countdown is named as refused, and its form saves over it.
  await page.goto("/settings/tv-dashboard");
  const refused = page.locator("[data-settings-countdown-refused]");
  await expect(refused.locator('[data-status-for="wall:countdown"]')).toHaveText("Saved countdown is invalid");
  await expect(refused.getByLabel("Countdown label")).toHaveValue("Launch");
  await refused.getByLabel("Countdown emoji").fill("🚀");
  await refused.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(async () => (await (await request.get("/__journey/status")).json()).documents["config/tower.json"].countdown?.emoji, { message: "the countdown reaches the store" }).toBe("🚀");
  await expect(refused).toHaveCount(0);
});

// A saved layout with no rows beside one version that still reads: the TV
// draws the default, Settings names the save as refused, and a choice lands,
// guarded by what the store really holds.
test("a saved TV layout the Tower cannot read is named as refused in Settings, and a choice replaces it", desktopOnly("the layout's save is the same on a phone"), async ({ page, request }, testInfo) => {
  await addAssetByApi(page);
  expect((await request.post("/__journey/refused-tower?part=wall")).ok()).toBe(true);
  await page.goto("/wall");
  await expect(page.locator("[data-wall-slot]")).toHaveCount(6); // the default, in its place

  await page.goto("/settings/tv-dashboard");
  const panel = page.locator("[data-settings-wall-layout]");
  const refused = panel.locator('[data-status-for="wall:layout"]');
  await expect(refused).toHaveText("Saved layout is invalid");
  await expect(refused).toHaveAttribute("title", /at least one row/);
  await page.screenshot({ path: testInfo.outputPath("settings-tv-layout-refused.png") });
  // The version that still reads is offered as the installation's own.
  await panel.getByLabel("What the TV shows").selectOption({ label: "Your layout" });
  await expect(refused).toHaveCount(0);
  await expect(panel.locator('[data-status-for="field:portfolio:TV layout"]')).toHaveText(/^Saved/);
  await page.goto("/wall");
  await expect(page.locator("[data-wall-slot]")).toHaveCount(2);
});

// A setting shown from the built-in copy: the fixture's stored settings lack
// the monthly cap, so Settings shows the compiled value. The first Save
// creates the key, and the next is guarded by it.
test("a setting the saved settings lack saves from the value shown, then saves on top of it", desktopOnly("the write lane's rule is the same on a phone; this pins the lane, not the layout", PR_SMOKE), async ({ page, request }, testInfo) => {
  expect((await request.post("/__journey/older-settings")).ok()).toBe(true);
  const constants = async () => (await (await request.get("/__journey/status")).json()).documents["config/constants.json"];
  expect((await constants()).monthly_caps).toBeUndefined();

  await page.goto("/settings#budget");
  const cap = page.getByLabel("Monthly data cap", { exact: true });
  const row = page.locator("div", { has: cap }).filter({ has: page.getByRole("button", { name: "Save", exact: true }) }).last();
  const saved = page.locator('[data-status-for="field:portfolio:Monthly data cap"][data-save-state="saved"]');
  const refused = page.locator('[data-status-for="field:portfolio:Monthly data cap"][data-save-state="refused"]');
  await expect(cap).toHaveValue("25");

  // Create: the first Save, guarded by the built-in value the page showed.
  await cap.fill("40");
  await row.getByRole("button", { name: "Save", exact: true }).click();
  await expect(saved).toBeVisible();
  await expect(refused).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("setting-created.png") });
  expect((await constants()).monthly_caps).toEqual({ data_usd: 40 });

  // Update: read back from the store, and guarded by what the first Save wrote.
  await page.reload();
  await expect(cap).toHaveValue("40");
  await cap.fill("50");
  await row.getByRole("button", { name: "Save", exact: true }).click();
  await expect(saved).toBeVisible();
  await expect(refused).toHaveCount(0);
  expect((await constants()).monthly_caps).toEqual({ data_usd: 50 });
});

// The live feed: stored events read by the real Worker over the fixture
// store, and one new stored event arriving at the top within one 30-second
// poll. The fixture's clock is the journey server's own.
test("Wall feedback keeps the brand large, pace compact and each stored task named", desktopOnly("walks the commented screen, TV and phone in one fixture"), async ({ page, request }, testInfo) => {
  expect((await request.post("/__journey/wall-feed")).ok()).toBe(true);
  await wallScene(page, "six", { layout: WALL_FEED_LAYOUT });
  const stored = await (await request.get("/api/wall/feed")).json() as WallFeedPayload;
  const tasks = stored.items.filter((item) => item.kind === "task-done" || item.kind === "task-filed");
  expect(tasks.map((item) => item.text)).toEqual([
    "Recipe cards load faster", "Catalog import skips closed stores", "Lookup page shows the local time",
    "Pantry list keeps its order", "Map loads on phones", "Delivery zones show on the map",
  ]);
  expect(tasks.every((item) => item.count === 1)).toBe(true);
  for (const [width, height] of [[1507, 1237], [1920, 1080], [390, 844]] as const) {
    await wallAt(page, [width, height]);
    await expect(page.locator('[data-site-row="mosaic.example"] [data-pace-window]')).toHaveText("to 12 PM");
    await expect(page.locator('[data-wall-feed] [data-feed-item]').first()).toContainText("Recipe cards load faster");
    await page.evaluate(() => document.fonts.ready);
    const found = await page.evaluate(() => {
      const brand = document.querySelector('[data-strip-home] .brand-mark')!.getBoundingClientRect();
      const clock = document.querySelector('[data-strip-clock-group]')!.getBoundingClientRect();
      const today = document.querySelector('[data-site-row="mosaic.example"] [data-site-today]')!.closest(".wall-metric")!;
      const cutoff = today.querySelector('[data-pace-window]')!;
      const chip = today.querySelector('[aria-label*="completed hours"]')!;
      const cell = today.getBoundingClientRect();
      const chart = today.querySelector('[data-site-today-chart]')!.getBoundingClientRect();
      const caption = cutoff.getBoundingClientRect();
      return {
        brandHeight: brand.height, clockHeight: clock.height,
        pace: chip.textContent, meaning: chip.getAttribute('aria-label'),
        cutoffPosition: getComputedStyle(cutoff).position,
        cutoffRight: cell.right - caption.right, cutoffBottom: cell.bottom - caption.bottom,
        cutoffBelowChart: caption.top >= chart.bottom - 1,
        cellWidth: cell.width, chartWidth: chart.width,
      };
    });
    // The mark is the brand's N, 0.95em of the brand's size (docs/brand.md):
    // about 0.53 of the clock's line, and 0.42 if the brand fell back to the
    // countdown's size.
    expect(found.brandHeight).toBeGreaterThan(found.clockHeight * 0.5);
    expect(found.pace).toBe("6.9%");
    expect(found.meaning).toContain("6.9% ahead; completed hours today vs last Tue");
    expect(found.cutoffPosition).not.toBe("absolute");
    expect(found.cutoffRight).toBeGreaterThanOrEqual(0);
    expect(found.cutoffBottom).toBeGreaterThanOrEqual(0);
    expect(found.cutoffBelowChart).toBe(true);
    expect(found.chartWidth).toBeGreaterThan(found.cellWidth * 0.5);
    const measured = await page.evaluate(measureWallFit);
    if ("error" in measured) throw new Error(measured.error);
    expect(wallFitVerdict(measured).overWidth).toBeLessThanOrEqual(1);
    if (width > height) expect(wallFitVerdict(measured).fits).toBe(true);
    expect(measured.ink).toEqual([]);
    expect(measured.clipped).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath(`wall-feedback-${width}.png`), fullPage: width < height });
  }
});

test("the Wall's live feed shows the stored events newest first, and a new one arrives at the top within one poll", desktopOnly("the feed's arrival is a TV behaviour; the phone Wall stacks the same column"), async ({ page, request }, testInfo) => {
  expect((await request.post("/__journey/wall-feed")).ok()).toBe(true);
  // The journey server's own time, on a clock the journey can skip ahead
  // past the 30 s poll.
  await page.clock.install({ time: new Date(JOURNEY_NOW) });
  // The default leaves the feed in the library: a saved layout places it.
  await wallScene(page, "six", { clock: false, layout: WALL_FEED_LAYOUT });
  await openWall(page, [1920, 1080]);
  const feed = page.locator("[data-wall-feed]");
  const rows = feed.locator("li:not([data-feed-cut])");
  await expect(rows.first()).toContainText("Recipe cards load faster");
  await expect(feed).toHaveAttribute("data-feed-state", "live");
  // What the room walked in on arrives with no animation.
  await expect(feed.locator("li[data-feed-arrived]")).toHaveCount(0);
  // Feed rows use compact type while ticker messages keep the Wall's body step.
  const lineSizes = await feed.locator("[data-feed-text]").evaluateAll(lines =>
    lines.map(line => parseFloat(getComputedStyle(line).fontSize)),
  );
  expect(lineSizes.length).toBeGreaterThan(0);
  for (const drawn of lineSizes) expect(drawn).toBe(16);
  const ticker = page.locator("[data-wall-attention-ticker]");
  const message = ticker.locator('[data-attention-copy="original"] [data-attention-item="problem:alert-9001"]');
  await expect(message).toHaveCount(1);
  await expect(message.locator("a")).toHaveAttribute("href", "/assets/plume.example");
  await expect(ticker.locator('button[aria-label="Pause attention ticker"]')).toBeAttached();
  const ramp = await page.evaluate(() => {
    const size = (selector: string) => {
      const found = document.querySelector(selector);
      return found ? parseFloat(getComputedStyle(found).fontSize) : null;
    };
    return {
      ticker: [size('[data-attention-copy="original"] [data-needs-site]'), size('[data-attention-copy="original"] [data-needs-line]')],
      feed: [size("[data-feed-label]"), size("[data-feed-text]"), size("[data-feed-time]")],
    };
  });
  expect(ramp.ticker, "ticker identity and message use the body step").toEqual([18, 18]);
  expect(ramp.feed, "compact label, main line and meta at 1920").toEqual([13, 16, 13]);
  await feed.screenshot({ path: testInfo.outputPath("wall-feed-before.png") });

  const injected = await request.post("/__journey/wall-feed-event");
  expect(injected.ok()).toBe(true);
  const { text } = (await injected.json()) as { text: string };
  // Stored, not yet read: nothing draws it before the next poll.
  await expect(rows.first()).toContainText("Recipe cards load faster");
  await page.clock.runFor(WALL_FEED_POLL_MS);
  await expect(rows.first()).toContainText(text);
  await expect(rows.first()).toHaveAttribute("data-feed-arrived", "");
  await expect(rows.first().locator("[data-feed-tint]")).toHaveCount(1);
  await expect(rows.nth(1)).toContainText("Recipe cards load faster");
  // Only whole rows: nothing drawn runs past the column.
  const cut = await feed.evaluate((section) => {
    const bottom = section.querySelector("ol")!.getBoundingClientRect().bottom;
    return [...section.querySelectorAll("li:not([data-feed-cut])")].filter((li) => li.getBoundingClientRect().bottom > bottom + 1).length;
  });
  expect(cut).toBe(0);
  await feed.screenshot({ path: testInfo.outputPath("wall-feed-after.png") });

  // The OS's own deploy reads System, though its row stores another name.
  // It is the window's oldest line, so a taller TV shows it.
  await page.setViewportSize({ width: 1920, height: 1600 });
  const deployed = rows.filter({ hasText: "The OS moved to a newer version" });
  await expect(deployed).toBeVisible();
  await expect(deployed.locator("[data-feed-label]")).toHaveText("Deployed");
  await expect(deployed.getByRole("img", { name: "System", exact: true })).toHaveAttribute("data-feed-asset", WALL_FEED_OS[0]);
  await expect(feed).not.toContainText(WALL_FEED_OS[1]);
  await feed.screenshot({ path: testInfo.outputPath("wall-feed-os-deploy.png") });
});

test("two Bing AI Performance files dropped on the Bing panel each answer on their own, without an API key", { tag: PHONE_NIGHTLY }, async ({ page }) => {
  // A live site whose id the first filename names; the second names a site
  // the store does not hold.
  expect((await page.request.post("/__journey/archived-site?status=live")).ok()).toBe(true);
  await page.goto("/integrations");
  const row = page.locator('[data-integration-tile="bing-webmaster"]');
  await expect(row).toHaveAttribute("data-integration-status", "not-connected");
  await keyboardActivate(page, row.getByRole("button", { name: "Connect Bing Webmaster Tools", exact: true }));
  const panel = page.getByRole("dialog", { name: "Bing Webmaster Tools" });
  const pages = panel.locator('[data-bing-ai-held] [data-report="ai-pages"]');
  await expect(pages).toHaveAttribute("data-newest", "");
  const imported = "archived-site_AIPageStatsReport_9_1_2026.csv";
  const elsewhere = "unknown.example_AIPerformanceOverviewStats_9_1_2026.csv";
  const bom = "\uFEFF";
  await panel.getByLabel("Bing AI Performance CSVs", { exact: true }).setInputFiles([
    { name: imported, mimeType: "text/csv", buffer: Buffer.from(`${bom}"Page","Citations"\r\n"https://archived.example/a","12"\r\n`) },
    { name: elsewhere, mimeType: "text/csv", buffer: Buffer.from(`${bom}"Date","Citations","Cited Pages"\r\n"9/1/2026 12:00:00 AM","3","1"\r\n`) },
  ]);
  await expect(panel.locator(`[data-import-file="${imported}"]`)).toHaveAttribute("data-import-outcome", "imported");
  const refused = panel.locator(`[data-import-file="${elsewhere}"]`);
  await expect(refused).toHaveAttribute("data-import-outcome", "refused");
  // The reason is the import's own, naming the site it could not find.
  await expect(refused).toContainText("unknown.example");
  await expect(pages).toHaveAttribute("data-newest", "2026-09-01");
  await expect(panel.locator('[data-bing-ai-held] [data-report="ai-overview"]')).toHaveAttribute("data-newest", "");
  // One row for the imported site. No scheduler runs here, so its rebuild is
  // not confirmed, and the import above still stands.
  const rebuilds = panel.locator("[data-panel-rebuild]");
  await expect(rebuilds).toHaveCount(1);
  await expect(rebuilds).toHaveAttribute("data-rebuild-state", "unknown");
  await assertNoPageOverflow(page);
});

test("empty install → saved asset → fake connection and mapping → real metric reads → exact task and approval", { tag: PR_SMOKE }, async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await createAsset(page);
  await page.goto("/integrations");
  // Bing connects in one panel over the list: paste, Connect, the provider's
  // answer. The ingest's real save-and-test runs; only Bing's network answer
  // is the fixture's (harness.ts journeyProviderNetwork).
  const row = page.locator('[data-integration-tile="bing-webmaster"]');
  await expect(row).toHaveAttribute("data-integration-status", "not-connected");
  await keyboardActivate(page, row.getByRole("button", { name: "Connect Bing Webmaster Tools", exact: true }));
  await expect(page).toHaveURL(/\/integrations$/);
  const panel = page.getByRole("dialog", { name: "Bing Webmaster Tools" });
  const key = panel.getByLabel("API key", { exact: true });
  await expect(key).toBeFocused();
  // A refused key is answered as a refusal, in plain words, and kept nowhere:
  // no green state, no stored credential.
  await key.fill("journey-wrong-key");
  await keyboardActivate(page, panel.getByRole("button", { name: "Connect", exact: true }));
  await expect(panel.locator('[data-connect-state="refused"]')).toHaveText("Bing Webmaster Tools rejected this key");
  await expect(key).toHaveValue("");
  await expect(panel.getByText("Key accepted")).toHaveCount(0);
  expect((await (await page.request.get("/__journey/status")).json()).connected).toBe(false);
  // The right key: Checking, then Key accepted, and the account's sites in the
  // same panel: the journey's own site matched to the asset by domain and
  // ticked; the subdomain Bing never verified listed under it, matched to
  // nothing, never ticked. Nothing is saved yet.
  await key.fill(JOURNEY_KEY);
  await keyboardActivate(page, panel.getByRole("button", { name: "Connect", exact: true }));
  await expect(panel.getByText("Key accepted", { exact: true })).toBeVisible();
  const matched = panel.locator(`[data-site-row="${JOURNEY_ASSET}"]`);
  await expect(matched).toHaveAttribute("data-site-state", "matched");
  await expect(matched.getByRole("checkbox")).toBeChecked();
  await expect(matched.locator("[data-site-detail]")).toHaveText(JOURNEY_SITE);
  await expect(panel.locator('[data-other-site="https://blog.journey.example/"]')).toContainText("Not verified");
  const startButton = panel.getByRole("button", { name: /^Start collecting/ });
  await expect(startButton).toHaveText("Start collecting · 1 product");
  await expect(startButton).toBeFocused();
  const connected = await (await page.request.get("/__journey/status")).json();
  expect(connected.connected).toBe(true);
  expect(connected.tested).toBe(true);
  expect(connected.documents["config/integrations.json"].assets[JOURNEY_ASSET]["bing-webmaster"].siteUrl).toBeUndefined();
  // One press stored and proved the key: no separate save, no separate test.
  expect(connected.requests.filter((row: { path: string }) => /\/api\/integrations\/bing-webmaster\/(credential|test)$/.test(row.path))).toEqual([]);
  expect(connected.requests.filter((row: { method: string; path: string }) => row.method === "POST" && row.path === "/api/integrations/bing-webmaster/connect")).toHaveLength(2);
  await assertNoPageOverflow(page);
  // Start: the match is saved with the asset Data sources tab's own write, and
  // the first collection runs now through the nightly job's Bing step — the
  // real collector, answered by the fixture's Bing. The site reads Collecting,
  // then Working once its result is stored; never Working before.
  await page.keyboard.press("Enter");
  await expect(panel.locator('[data-sites-phase="started"]')).toBeVisible();
  await expect(matched.locator("[data-connection]")).toHaveAttribute("data-connection", "working");
  await expect(panel.getByRole("link", { name: "Open Journey Example", exact: true })).toBeFocused();
  const collected = await (await page.request.get("/__journey/status")).json();
  expect(collected.documents["config/integrations.json"].assets[JOURNEY_ASSET]["bing-webmaster"].siteUrl).toBe(JOURNEY_SITE);
  // The list was read once, and the press collected once.
  expect(collected.requests.filter((row: { method: string; path: string }) => row.method === "GET" && row.path === "/api/integrations/bing-webmaster/sites")).toHaveLength(1);
  expect(collected.requests.filter((row: { method: string; path: string }) => row.method === "POST" && row.path === "/api/integrations/bing-webmaster/collect")).toHaveLength(1);
  await assertNoPageOverflow(page);
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(row).toHaveAttribute("data-integration-status", "working");
  await expect(tileHealth(row)).toHaveAttribute("data-connection", "working");
  await assertNoPageOverflow(page);

  // Replace the key from the list that just updated. The fresh reads on
  // Data sources and the provider page below verify the saved mapping.
  await keyboardActivate(page, row.getByRole("button", { name: "Manage Bing Webmaster Tools", exact: true }));
  const connection = page.getByRole("dialog", { name: "Bing Webmaster Tools" });
  await expect(connection.locator('[data-status-for="integration:bing-webmaster"][data-connection]')).toHaveAttribute("data-connection", "working");
  await keyboardActivate(page, connection.getByRole("button", { name: "Replace API key", exact: true }));
  const replacement = connection.getByLabel("API key", { exact: true });
  await expect(replacement).toBeFocused();
  await replacement.fill(JOURNEY_KEY);
  await keyboardActivate(page, connection.getByRole("button", { name: "Connect", exact: true }));
  await expect(connection.getByText("Key accepted", { exact: true })).toBeVisible();
  await expect(connection.locator("[data-sites-start]")).toHaveCount(0);
  const rotated = await (await page.request.get("/__journey/status")).json();
  expect(rotated.requests.filter((row: { method: string; path: string }) => row.method === "POST" && row.path === "/api/integrations/bing-webmaster/connect")).toHaveLength(3);
  expect(rotated.requests.filter((row: { method: string; path: string }) => row.method === "GET" && row.path === "/api/integrations/bing-webmaster/sites")).toHaveLength(2);
  await assertNoPageOverflow(page);
  await keyboardActivate(page, connection.getByRole("button", { name: "Done", exact: true }));
  await expect(connection).toHaveCount(0);

  // Connect the task snapshot source: its project saved and the runner's first
  // snapshot filed. The task screens below appear.
  expect((await page.request.post("/__journey/task-source")).ok()).toBe(true);

  // The asset's Data sources row holds the saved site as its mapping, and
  // reads Working from the stored collection: its one status, with no setup
  // checklist restating it.
  await page.goto(`/assets/${JOURNEY_ASSET}/sources`);
  const bingRow = page.locator("#integrations li").filter({ has: page.getByRole("button", { name: /Bing Webmaster/ }) }).first();
  await expect(bingRow.locator("[data-connection]").first()).toHaveAttribute("data-connection", "working");
  await keyboardActivate(page, page.getByRole("button", { name: /Bing Webmaster/ }).first());
  const lane = page.locator('[data-lane-config="bing-webmaster"]');
  await expect(lane).toBeVisible();
  await expect(lane.getByLabel("Provider site", { exact: true })).toHaveValue(JOURNEY_SITE);
  await expect(page.locator("[data-lane-step]")).toHaveCount(0);
  await assertNoPageOverflow(page);

  // The collection recorded its monitoring result beside its run: the mapped
  // site's daily reports now work, while the report archive has still never
  // run. The site states it once: Working, and opened, the archive Collecting.
  await page.goto("/integrations?provider=bing-webmaster");
  const site = siteRow(page, "bing-webmaster", JOURNEY_ASSET);
  await expect(site.locator("[data-connection]").first()).toHaveAttribute("data-connection", "working");
  await keyboardActivate(page, site.locator("summary"));
  await expect(site.locator('[data-work="bing-archive"] [data-connection]')).toHaveAttribute("data-connection", "collecting");

  // Home's decisions open each task's own page in the Ntasks UI under /tasks.
  await page.goto("/?range=7");
  await expect(page.getByRole("link", { name: /Review the synthetic launch copy/ })).toHaveAttribute("href", `/tasks/jt-review?project=${JOURNEY_ASSET}`);
  await expect(page.getByRole("link", { name: /Approve the synthetic launch/ })).toHaveAttribute("href", `/tasks/jt-approve?project=${JOURNEY_ASSET}`);

  // Seed the finding before opening the product so its first Overview read
  // includes it, even if the app preloads that tab.
  expect((await page.request.post("/__journey/ntasks")).ok()).toBe(true);
  expect((await page.request.post("/__journey/finding")).ok()).toBe(true);
  await page.goto(`/assets/${JOURNEY_ASSET}/growth?range=28`);
  const clicks = page.locator('[data-growth-chart="Clicks"]');
  await expect(page.getByRole("heading", { name: "Clicks", exact: true })).toBeVisible();
  await expect(page.locator("#search-performance")).toContainText("602");
  await keyboardActivate(page, page.getByRole("button", { name: "7d", exact: true }).first());
  await expect(page).toHaveURL(/range=7/);
  await expect(page.locator("#search-performance")).toContainText("224");
  await expect(clicks.locator("[data-growth-headline-period]")).toHaveAttribute("data-window-start", "2026-08-30");
  await expect(clicks.locator("[data-growth-headline-period]")).toHaveAttribute("data-window-end", "2026-09-05");
  await assertNoPageOverflow(page);
  for (const chart of await page.locator("[data-growth-chart]").all()) await assertContained(chart);
  await expect(page.locator("[data-hero-x-axis]")).toHaveCount(2);
  for (const axis of await page.locator("[data-hero-x-axis]").all()) {
    // Check the actual visible glyph boxes, not evenly spaced candidate slots.
    // This must catch the mobile Aug30/Aug31 and Sep4/Sep5 collisions.
    await expect.poll(async () => axis.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      const labels = [...element.querySelectorAll<HTMLElement>("[data-hero-x-label]")];
      const issues: string[] = [];
      if (labels[0]?.dataset.heroXLabel !== "2026-08-30") issues.push("first date missing");
      if (labels.at(-1)?.dataset.heroXLabel !== "2026-09-05") issues.push("last date missing");
      for (let index = 0; index < labels.length; index += 1) {
        const label = labels[index]!;
        const rect = label.getBoundingClientRect();
        if (rect.left < bounds.left - 1 || rect.right > bounds.right + 1) issues.push(`${label.dataset.heroXLabel} outside axis`);
        const previous = labels[index - 1]?.getBoundingClientRect();
        if (previous && rect.left < previous.right + 3) issues.push(`${label.dataset.heroXLabel} overlaps previous label`);
      }
      return issues;
    })).toEqual([]);
  }
  const rangeSize = await page.getByRole("button", { name: "7d", exact: true }).first().boundingBox();
  expect(rangeSize).not.toBeNull();
  if (testInfo.project.name === "mobile") {
    expect(rangeSize!.width).toBeGreaterThanOrEqual(44);
    expect(rangeSize!.height).toBeGreaterThanOrEqual(44);
  }
  await keyboardActivate(page, clicks.getByRole("button", { name: "About Journey Example clicks over the last 7 days", exact: true }));
  const tooltip = page.getByRole("tooltip");
  await expect(tooltip).toBeVisible();
  // How many of the headline days each provider reported, as counts; the
  // headline period itself is printed above the chart.
  await expect(tooltip).toContainText("Bing · 7 of 7 days");
  const tooltipSize = await tooltip.boundingBox();
  const viewport = page.viewportSize()!;
  expect(tooltipSize).not.toBeNull();
  expect(tooltipSize!.x).toBeGreaterThanOrEqual(0);
  expect(tooltipSize!.y).toBeGreaterThanOrEqual(0);
  expect(tooltipSize!.x + tooltipSize!.width).toBeLessThanOrEqual(viewport.width);
  expect(tooltipSize!.y + tooltipSize!.height).toBeLessThanOrEqual(viewport.height);
  await page.keyboard.press("Escape");
  await expect(tooltip).not.toBeVisible();
  // A selected visual artifact plus geometry assertions protects layout without
  // pretending a locally generated macOS PNG is an approved Linux golden.
  await testInfo.attach("growth-seven-completed-days", { body: await page.screenshot({ fullPage: true, animations: "disabled" }), contentType: "image/png" });
  // The tab bar precedes the chart. Shift+Tab returns to it without cycling
  // through the rest of the document.
  const growth = page.getByRole("tab", { name: "Growth", exact: true });
  const overview = page.getByRole("tab", { name: "Overview", exact: true });
  const switchTab = async (key: "ArrowLeft" | "ArrowRight", destination: Locator) => {
    await page.keyboard.press(key);
    await expect(destination).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(destination).toHaveAttribute("aria-selected", "true");
  };
  await keyboardFocus(page, growth, "Shift+Tab");
  await switchTab("ArrowLeft", overview);
  await expect(page).toHaveURL(/range=7/);
  await switchTab("ArrowRight", growth);
  await expect(page).toHaveURL(/\/growth\?range=7/);
  await expect(page.locator("#search-performance")).toContainText("224");

  const status = async () => (await (await page.request.get("/__journey/status")).json()) as {
    tasks: { id: string; title: string; metadata: Record<string, unknown> | null }[];
  };

  // A finding's File task: prefilled from the finding's own fields, filed
  // into the installation's Ntasks in two presses on the page it is read on.
  await switchTab("ArrowLeft", overview);
  const finding = page.locator('[data-finding-row="journey-sitemap-drop"]');
  await keyboardActivate(page, finding.getByRole("button", { name: /^File task for Sitemap URLs fell/ }));
  const composer = page.getByRole("dialog", { name: "File a task" });
  await expect(composer.getByLabel("Title")).toHaveValue("Sitemap URLs fell from 120 to 80");
  await expect(composer.getByLabel("Description")).toHaveValue(/Sitemap URLs: -40\. Before: 120\. After: 80\. Evidence: http:\/\/127\.0\.0\.1:\d+\/assets\/journey\.example /);
  await expect(composer.locator('[data-composer-linked="finding"]')).toBeVisible();
  await composer.locator("[data-composer-submit]").click();
  await expect(page.locator("[data-sonner-toast]").filter({ hasText: /^Filed jt-f/ })).toBeVisible();
  const created = (await status()).tasks.find((row) => row.title === "Sitemap URLs fell from 120 to 80")!;
  expect(created.id).toMatch(/^jt-f/u);
  expect(created.metadata).toMatchObject({ noticeos_kind: "finding", noticeos_key: "journey-sitemap-drop" });
  await assertNoPageOverflow(page);

  expect(pageErrors).toEqual([]);
});

/** A product's repository with one commit, and the release step it runs after
 * that commit went live: the file a product copies, in a process of its own,
 * with the product's own key. Answers what the step printed. */
async function releaseProduct(directory: string, ingestUrl: string, message: string) {
  // No setting of this machine's Git reaches the fixture's repository.
  const env = { PATH: process.env.PATH ?? "", HOME: directory, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Journey", GIT_AUTHOR_EMAIL: "journey@example.com", GIT_COMMITTER_NAME: "Journey", GIT_COMMITTER_EMAIL: "journey@example.com" };
  await mkdir(directory, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, env, encoding: "utf8" }).trim();
  git("init", "--quiet");
  git("commit", "--quiet", "--allow-empty", "--message", message);
  const { stdout, stderr } = await promisify(execFile)(process.execPath,
    [fileURLToPath(new URL("../../../deploy/record-deploy/record-deploy.mjs", import.meta.url)), "--asset", JOURNEY_ASSET],
    { cwd: directory, env: { ...env, NOTICEOS_INGEST_URL: ingestUrl, NOTICEOS_ASSET_TOKEN: JOURNEY_KEY } });
  expect(stderr).toBe("");
  return { commit: git("rev-parse", "HEAD"), said: stdout };
}

test("a finding becomes a scored task, its release opens the outcome check by itself, and the nightly job confirms the result", desktopOnly("follows one finding across screens; its layouts have their own checks", PR_SMOKE), async ({ page, baseURL }, testInfo) => {
  test.setTimeout(120_000);
  const post = async (path: string) => {
    const response = await page.request.post(`/__journey/${path}`);
    expect(response.ok(), `${path} answered ${response.status()}`).toBe(true);
    return response.json();
  };
  const status = async () => (await (await page.request.get("/__journey/status")).json()) as {
    tasks: { id: string; title: string; metadata: Record<string, unknown> | null }[];
    requests: { method: string; path: string }[];
  };
  const overview = `/assets/${JOURNEY_ASSET}`;
  const results = `/assets/${JOURNEY_ASSET}/activity`;
  await page.clock.setFixedTime(new Date(JOURNEY_NOW));
  await addAssetByApi(page);
  await post("revenue-history");
  await post("ntasks");
  await post("task-source");
  await post("finding?about=search");

  // The finding, with the money a month it could add: its estimated visits at
  // what the site earns from one.
  await page.goto(overview);
  const finding = page.locator(`[data-finding-row="${JOURNEY_SEARCH_FINDING_KEY}"]`);
  await expect(finding).toContainText("$80");
  await expect(finding).toContainText("a month, estimated");

  // Its task takes that money and is scored in the dialog it is filed from.
  await finding.getByRole("button", { name: /^File task for Move/ }).click();
  const composer = page.getByRole("dialog", { name: "File a task" });
  await expect(composer.locator('[data-composer-linked="query"]')).toBeVisible();
  // A finding with money opens the scoring fields.
  const why = composer.locator("[data-composer-why]");
  await expect(why.getByLabel("Predicted change, a month")).toHaveValue("80");
  await why.getByLabel("Your minutes to review").fill("10");
  await why.getByLabel("Likely to pay off").fill("55");
  await why.getByLabel("Signal in").fill("28");
  await why.getByLabel("Measured as").selectOption("cohort");
  await expect(why.getByText(/^Score \d/)).toBeVisible();
  await composer.locator("[data-composer-submit]").click();
  await expect(page.locator("[data-sonner-toast]").filter({ hasText: /^Filed jt-f/ })).toBeVisible();
  const task = (await status()).tasks.find((row) => row.metadata?.noticeos_key === JOURNEY_SEARCH)!;
  expect(task.metadata).toMatchObject({ noticeos_kind: "query", noticeos_rule: JOURNEY_SEARCH_FINDING_KEY,
    noticeos_card: { valuePerMonth: 80, likelihood: 0.55, reviewMinutes: 10, daysToSignal: 28, measurability: "cohort" } });

  // The product ships it. Its release step records the deploy with the
  // product's own key, and the record opens the check.
  const release = await releaseProduct(testInfo.outputPath("product"), `${baseURL}/__journey/ingest`, `Clearer dinner titles\n\nRefs: ${task.id}`);
  expect(release.said).toBe(`Notice recorded this deploy of ${JOURNEY_ASSET}, commit ${release.commit.slice(0, 12)}. Tasks: ${task.id}. The outcome check for ${task.id} is open.\n`);

  const checks = page.getByRole("region", { name: "Outcome checks" });
  await page.goto(results);
  await expect(checks.locator("[data-watch-progress]")).toHaveCount(1);
  await checks.getByRole("button", { name: JOURNEY_SEARCH }).click();
  await expect(checks.locator(`[data-handoff-task-id="${task.id}"]`)).toBeVisible();
  await expect(page.getByText("Deploys with no outcome check")).toHaveCount(0);

  // A week on, the scheduled job reads it once and leaves it open: Overview
  // lists it.
  const week = await post("nightly-check?days=8");
  await page.clock.setFixedTime(new Date(week.now));
  await page.goto(overview);
  await expect(page.locator('[data-bet="open"]')).toContainText(JOURNEY_SEARCH);
  await page.goto(results);
  await expect(checks.getByTitle("1 of 3 checks read")).toBeVisible();

  // Four weeks on, the same job closes it, with the figures and the task the
  // change shipped under.
  const month = await post("nightly-check?days=29");
  await page.clock.setFixedTime(new Date(month.now));
  await page.goto(results);
  const closed = checks.getByRole("button", { name: JOURNEY_SEARCH });
  await expect(closed).toContainText("+50%");
  await expect(closed).toContainText("Goal reached");
  await closed.click();
  await expect(checks).toContainText("Improved past the goal");
  await expect(checks.getByRole("link", { name: `Readback ${task.id}`, exact: true })).toHaveAttribute("href", new RegExp(`/tasks/${task.id}(\\?|$)`));
  await page.goto(overview);
  await expect(page.locator('[data-bet="closed"]')).toContainText("Goal reached");
  await expect(page.locator('[data-bet="open"]')).toHaveCount(0);

  // Nobody typed the deploy or the check in: no screen wrote either.
  expect((await status()).requests.filter(({ method, path }) => method !== "GET" && /annotations|watch/.test(path))).toEqual([]);
});

test("a prediction saved before a change ships waits for its deploy, then shows the measured effect beside it", desktopOnly("follows one prediction through its deploy; the rows have their own checks"), async ({ page, baseURL }) => {
  test.setTimeout(120_000);
  const comparison = "steady.example";
  await page.clock.setFixedTime(new Date(JOURNEY_NOW));
  await addAssetByApi(page);
  const added = await page.request.post("/api/assets", { headers: { origin: new URL(baseURL!).origin },
    data: { id: comparison, displayName: "Steady Site", domain: comparison } });
  expect(added.status(), await added.text()).toBe(201);

  // The whole prediction is typed before anything ships.
  await page.goto(`/assets/${JOURNEY_ASSET}/activity`);
  await page.getByRole("button", { name: /^Log a change/ }).click();
  await page.getByRole("button", { name: "Plan a change", exact: true }).click();
  await page.getByLabel("Name the change").fill("Shorter signup form");
  await page.getByLabel("Which number").selectOption("ga4:sessions");
  await page.getByLabel("Predicted improvement %").fill("20");
  await page.getByLabel("Compare with").selectOption({ label: "Steady Site" });
  await page.getByLabel("Who gets it").fill("Every visitor");
  await page.getByRole("button", { name: "Save prediction" }).click();
  const planned = page.getByRole("region", { name: "Planned changes" });
  await expect(planned).toContainText("Predicted +20%");
  await expect(planned).toContainText("Not shipped yet");
  await expect(page.locator('[data-results="planned"]')).toContainText("No measured result yet");
  await expect(page.getByRole("region", { name: "Outcome checks" })).toHaveCount(0);

  // Recording the deploy starts the check days.
  await planned.getByRole("button", { name: "Record the deploy of Shorter signup form" }).click();
  await page.getByRole("button", { name: "Record", exact: true }).click();
  await expect(planned).toHaveCount(0);
  const checks = page.getByRole("region", { name: "Outcome checks" });
  await expect(checks.locator("[data-watch-progress]")).toHaveCount(1);

  // Four weeks on, the scheduled job measures it against the other product.
  const read = await page.request.post(`/__journey/compared-visits?asset=${comparison}&days=29`);
  expect(read.ok(), await read.text()).toBe(true);
  await page.clock.setFixedTime(new Date(((await read.json()) as { now: string }).now));
  await page.goto(`/assets/${JOURNEY_ASSET}/activity`);
  const result = checks.getByRole("button", { name: /Analytics sessions/ });
  await expect(result).toContainText("+30%");
  await expect(result).toContainText("Predicted +20%");
  await expect(result).toContainText("Better than the comparison");
  await result.click();
  await expect(checks.locator('[data-planned-result="benefit"]')).toContainText("Measured against something that did not get the change.");
  await expect(checks.getByRole("row", { name: /Steady Site/ })).toBeVisible();
});

// Everything inside a Sources row that is drawn past the row's own right edge.
// Named, so a failure says WHICH element pushed the page wider.
async function rowEscapes(page: Page) {
  return page.locator("#integrations").evaluate((section) => {
    const escapes: string[] = [];
    for (const row of section.querySelectorAll("li")) {
      const edge = row.getBoundingClientRect().right;
      for (const element of row.querySelectorAll<HTMLElement>("*")) {
        const box = element.getBoundingClientRect();
        if (box.width > 0 && box.right > edge + 1) {
          escapes.push(`${element.tagName.toLowerCase()} +${Math.round(box.right - edge)}px: ${(element.textContent ?? "").trim().slice(0, 60)}`);
        } else if (!["INPUT", "SELECT", "TEXTAREA"].includes(element.tagName) && getComputedStyle(element).overflowX === "visible"
          && element.clientWidth > 0 && box.left + element.scrollWidth > edge + 1) {
          // Text drawn past its own box (an unbreakable word) moves no box edge.
          escapes.push(`${element.tagName.toLowerCase()} text +${Math.round(box.left + element.scrollWidth - edge)}px: ${(element.textContent ?? "").trim().slice(0, 60)}`);
        }
      }
    }
    return escapes;
  });
}

async function assertSourcesFit(page: Page, context: string) {
  const size = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }));
  const escapes = size.scroll > size.width + 1 ? (await rowEscapes(page)).slice(0, 5).join(" | ") : "";
  expect(size.scroll, `page wider than the viewport ${context}: ${escapes}`).toBeLessThanOrEqual(size.width + 1);
}

/** Every distinct value `read` gives the page from its first paint, recorded
 * in the page itself on each DOM change, so a value drawn and replaced between
 * two Playwright polls is still caught. */
async function recordDraws(page: Page, read: string) {
  await page.addInitScript((source) => {
    const values: string[] = [];
    (window as unknown as { __draws: string[] }).__draws = values;
    const sample = new Function(`return (${source})()`) as () => string | null;
    const note = () => { const value = sample(); if (value !== null && values.at(-1) !== value) values.push(value); };
    new MutationObserver(note).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  }, read);
}

{
  const theme = "dark" as const;
  test(`Home overview keeps four cards in two columns and its orange agent icon readable in ${theme} mode`, desktopOnly("walks desktop, tablet and phone widths with and without revenue", LAYOUT_REVIEW), async ({ page }, testInfo) => {
    await wallScene(page, "fire");
    await page.addInitScript(color => localStorage.setItem("noticeos:theme", color), theme);
    const wall = wallFixturePayload("fire");
    const zero = { currency: "USD", revenue: 0, cost: 0, net: 0 };
    const noRevenue = {
      ...wall,
      portfolio: { ...wall.portfolio, booked: zero, forecast: zero, netTrend: [], netTrendAll: [], revenueRecorded: { booked: false, forecast: false } },
      assets: wall.assets.map(asset => ({ ...asset, revenueProjection: undefined, dailyRevenue: undefined })),
    };
    let money = true;
    await page.route("**/api/wall", route => route.fulfill({ json: money ? wall : noRevenue }));
    const waiting = Array.from({ length: 6 }, (_, index) => ({
      id: `ex-${index}`, title: `Review a detailed synthetic change for the asset ${index + 1}: ${"a long request ".repeat(12)}`,
      status: "open", priority: index, issueType: "gate", assignee: null, updatedAt: WALL_FIXTURE_NOW,
      closedAt: null, parent: null, deferUntil: null,
    }));
    const work: WorkPayload = {
      generatedAt: WALL_FIXTURE_NOW, capturedAt: WALL_FIXTURE_NOW, pollCadenceHours: 1 / 60, owner: "config/beads.json", historyDays: 0,
      projects: [{ asset: wall.assets[0]!.id, prefix: "ex", name: "Example asset", ok: true, error: null,
        counts: { open: 120, highPriority: 2, ready: 0, inProgress: 3, blocked: 0, closedRecent: 12, deferred: 0, waiting: 120 },
        history: emptyWorkHistory(), priorities: null, epics: null, ready: [], inProgress: [], recentlyClosed: [], deferred: [], waiting,
        workers: [{ id: "worker-1", model: "Opus 5.5", closedRecent: 9, inProgress: 2 }, { id: "codex", model: "GPT-5-Codex", closedRecent: 3, inProgress: 1 }],
      }],
    };
    await page.route("**/api/work", route => route.fulfill({ json: work }));
    for (const withMoney of [true, false]) {
      money = withMoney;
      for (const width of [1440, 900, 390]) {
        await page.setViewportSize({ width, height: 1000 });
        await page.goto("/");
        await page.getByRole("link", { name: "Recent activity", exact: true }).click();
        const overview = page.locator("[data-home-overview]");
        await expect(overview).toBeVisible();
        await page.evaluate(() => document.fonts.ready);
        const cards = overview.locator(":scope > *");
        await expect(cards).toHaveCount(4);
        await expect(cards.nth(0)).toHaveAttribute("data-home-visitors", "");
        await expect(cards.nth(1)).toHaveAttribute("data-home-agents", "");
        await expect(cards.nth(2)).toHaveAttribute("data-decision-queue", "");
        await expect(cards.nth(3)).toHaveAttribute("data-incident-list", "");
        const boxes = await cards.evaluateAll(elements => elements.map(element => {
          const rect = element.getBoundingClientRect();
          return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
        }));
        if (width === 1440) {
          expect(boxes[0]!.y).toBeCloseTo(boxes[1]!.y, 0);
          expect(boxes[2]!.y).toBeCloseTo(boxes[3]!.y, 0);
          expect(boxes[0]!.x).toBeCloseTo(boxes[2]!.x, 0);
          expect(boxes[1]!.x).toBeCloseTo(boxes[3]!.x, 0);
          expect(boxes[0]!.width).toBeCloseTo(boxes[1]!.width, 0);
          expect(boxes[0]!.height).toBeLessThan(360);
        } else if (width === 390) {
          for (let index = 1; index < boxes.length; index++) expect(boxes[index]!.y).toBeGreaterThan(boxes[index - 1]!.y);
        }
        await expect(page.locator("[data-money-hero]")).toHaveCount(withMoney ? 1 : 0);
        await expect(page.locator('[data-stat="Visitors in the last 28 days"]')).toHaveCount(1);
        await expect(overview.locator("[data-queue-item]")).toHaveCount(3);
        await expect(overview.locator("button")).toHaveCount(0);
        await expect(overview.locator("[data-incident]")).toHaveCount(3);
        expect(await overview.evaluate(element => element.nextElementSibling?.hasAttribute("data-home-sites"))).toBe(true);
        const mark = overview.locator('[data-agent-maker="anthropic"]');
        await expect(mark.locator("img")).toHaveAttribute("src", "/agents/claude.svg");
        await expect.poll(() => mark.locator("img").evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
        const icon = await mark.evaluate(element => {
          const image = element.querySelector("img")!;
          return { frame: element.clientWidth, width: image.getBoundingClientRect().width, filter: getComputedStyle(image).filter };
        });
        expect(icon.width).toBeCloseTo(icon.frame, 0);
        expect(icon.filter).toBe("none");
        await expect(overview.getByText("worker-1", { exact: true })).toBeVisible();
        await assertNoPageOverflow(page);
        await page.screenshot({ path: testInfo.outputPath(`home-overview-${theme}-${withMoney ? "money" : "no-money"}-${width}.png`), fullPage: true });
      }
    }
  });
}

test("a weekly focus changes what Portfolio works on next, in every browser, until it is undone", { tag: PHONE_NIGHTLY }, async ({ page, context }, testInfo) => {
  await context.clock.install({ time: new Date(JOURNEY_NOW) });
  const products = [{ id: "plume.example", displayName: "Plume Studio" }, { id: "mosaic.example", displayName: "Mosaic Finder" }];
  const improvements = ["Shorten the first checkout step", "Show saved places on the first page"];
  const [usual, chosen] = products.map(({ displayName }) => displayName) as [string, string];
  const headers = { origin: new URL((await page.request.get("/api/settings")).url()).origin };
  for (const { id, displayName } of products) {
    expect((await page.request.post("/api/assets", { headers, data: { id, displayName, domain: id } })).status()).toBe(201);
  }
  // The plan, the products and their overviews are the server's own. The task
  // list and Home's figures are synthetic.
  const wall = wallFixturePayload();
  const answer = async (browser: Page) => {
    await browser.route("**/api/wall", route => route.fulfill({ json: { ...wall, attention: [],
      assets: wall.assets.filter(asset => products.some(({ id }) => id === asset.id)) } }));
    await browser.route("**/api/work", async route => {
      const { response, headers: reply } = await fetchToRewrite(route);
      const work = await response.json() as WorkPayload;
      const row = (id: string, title: string, priority: number, issueType: string) => ({ id, title, priority, issueType, status: "open",
        assignee: null, updatedAt: null, closedAt: null, parent: null, deferUntil: null });
      await route.fulfill({ response, headers: reply, json: { ...work, generatedAt: JOURNEY_NOW, capturedAt: JOURNEY_NOW, projects: products.map(({ id, displayName }, index) => ({
        asset: id, prefix: `p${index}`, name: displayName, ok: true, error: null, history: emptyWorkHistory(), priorities: null, epics: null,
        counts: { open: 1, highPriority: 0, ready: 1, inProgress: 0, blocked: 0, closedRecent: 0, deferred: 0, waiting: 0 },
        ready: [row(`p${index}-1`, improvements[index]!, index + 1, "feature")],
        inProgress: [], recentlyClosed: [], deferred: [], waiting: [] })) } });
    });
  };
  await answer(page);
  const open = async (browser: Page) => {
    await browser.goto("/");
    await browser.getByText("Weekly review", { exact: true }).click();
    const review = browser.locator("details").filter({ has: browser.getByText("Weekly review", { exact: true }) });
    await expect(review.getByRole("region").first()).toBeVisible();
    return review;
  };
  const portfolio = async (browser: Page) => {
    await browser.goto("/assets");
    const section = browser.getByRole("region", { name: "What to work on next" });
    await expect(section.getByRole("heading", { level: 3 }).first()).toBeVisible();
    return section;
  };
  await expect((await portfolio(page)).getByRole("heading", { name: improvements[0]! })).toBeVisible();

  let review = await open(page);
  await expect(review.getByRole("region").first()).toHaveAccessibleName(usual);
  await review.getByRole("region", { name: chosen }).getByRole("button", { name: "Focus", exact: true }).click();
  await expect(review.getByRole("status")).toContainText(`“${improvements[1]}” comes first until Mon, Sep 7. “${improvements[0]}” for ${usual} moves later.`);
  await assertNoPageOverflow(page);
  await testInfo.attach("weekly-review-preview", { body: await review.screenshot(), contentType: "image/png" });
  await review.getByRole("button", { name: "Save for this week", exact: true }).click();
  await expect(review.getByRole("region").first()).toHaveAccessibleName(chosen);

  // Another browser reads the same plan, and Portfolio does what the preview said.
  const other = await context.newPage();
  await answer(other);
  const section = await portfolio(other);
  await expect(section.getByRole("heading", { name: improvements[1]! })).toBeVisible();
  await expect(section).toContainText(`You put ${chosen} first.`);
  await assertNoPageOverflow(other);
  await testInfo.attach("portfolio-focus", { body: await section.screenshot(), contentType: "image/png" });

  const second = await open(other);
  await second.getByRole("region", { name: usual }).getByRole("button", { name: "Hold", exact: true }).click();
  await second.getByRole("button", { name: "Save for this week", exact: true }).click();
  await expect(second.getByRole("region", { name: usual })).toContainText("You put improvements here on hold.");
  await testInfo.attach("weekly-review-saved", { body: await second.screenshot(), contentType: "image/png" });
  await expect((await portfolio(other)).locator('[data-portfolio-waiting="plume.example"]')).toContainText("You put improvements here on hold.");

  // Undo takes back only the last change, from whichever browser asks.
  review = await open(page);
  await review.getByRole("button", { name: "Undo last change", exact: true }).click();
  await expect(review.getByRole("region", { name: usual })).not.toContainText("on hold");
  await review.getByRole("region", { name: chosen }).getByRole("button", { name: "Clear choice", exact: true }).click();
  await review.getByRole("button", { name: "Save", exact: true }).click();
  await expect(review.getByRole("region").first()).toHaveAccessibleName(usual);
  await expect((await portfolio(page)).getByRole("heading", { name: improvements[0]! })).toBeVisible();
});

test("Home draws once from all its reads: no saved rows before the live ones, and no read sent twice", { tag: PHONE_NIGHTLY }, async ({ page }) => {
  await addAssetByApi(page);
  for (const route of ["/__journey/task-source", "/__journey/more-decisions"]) expect((await page.request.post(route)).ok()).toBe(true);
  // The saved snapshot names a task the live read no longer has, and the live
  // read and the integration health answer late: a page that drew as reads
  // landed would show the stale row, then redraw.
  await page.route("**/api/work", async (route) => {
    const { response, headers } = await fetchToRewrite(route);
    const work = await response.json() as { projects: { waiting: { id: string }[] }[] };
    const project = work.projects[0]!;
    project.waiting = [...project.waiting, { ...project.waiting[0]!, id: "jt-stale" }];
    await route.fulfill({ response, headers, json: work });
  });
  const late = async (route: import("@playwright/test").Route) => { await new Promise((resolve) => setTimeout(resolve, 800)); await route.continue(); };
  await page.route(/\/api\/tasks\?project=/u, late);
  await page.route("**/api/integrations/health", late);
  const requests: string[] = [];
  page.on("request", (request) => { const url = new URL(request.url()); if (url.pathname.startsWith("/api/")) requests.push(`${request.method()} ${url.pathname}${url.search}`); });

  // Home over six synthetic sites with collected numbers, so it draws the
  // dashboard rather than the first-run guide.
  await page.route("**/api/wall", (route) => route.fulfill({ json: wallFixturePayload() }));
  // Problems include integration health in their first completed draw.
  await recordDraws(page, `() => document.querySelector("[data-incident-list]")?.innerText ?? null`);
  requests.length = 0;
  await page.goto("/");
  await expect(page.locator("[data-home-brief]")).toHaveCount(1);
  await page.waitForTimeout(6_000);
  const homeDraws = await page.evaluate(() => (window as unknown as { __draws: string[] }).__draws);
  expect(homeDraws).toHaveLength(1);
  // Within its first six seconds a page sends each read once; every poll's
  // interval is longer.
  const repeated = requests.filter((request, index) => requests.indexOf(request) !== index);
  expect(repeated).toEqual([]);
});

test("an open Home hears of new feed events through the change stream, and reads only what changed", { tag: PHONE_NIGHTLY }, async ({ page }) => {
  await addAssetByApi(page);
  expect((await page.request.post("/__journey/task-source")).ok()).toBe(true);
  const reads: string[] = [];
  page.on("request", (request) => { const url = new URL(request.url()); if (url.pathname.startsWith("/api/") && url.pathname !== "/api/changes") reads.push(`${url.pathname}${url.search}`); });

  // New stored events for the live feed, on Home over synthetic sites with
  // numbers, which draws the feed: its read, and no other, follows.
  await page.route("**/api/wall", (route) => route.fulfill({ json: wallFixturePayload() }));
  const homeStream = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/changes");
  await page.goto("/#home-timeline");
  await homeStream;
  await expect(page.locator("[data-home-timeline]")).toHaveCount(1);
  await page.waitForTimeout(1_500);
  reads.length = 0;
  const feed = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/wall/feed", { timeout: 8_000 });
  expect((await page.request.post("/__journey/wall-feed")).ok()).toBe(true);
  await feed;
  expect(reads).toContain("/api/wall/feed");
  expect(reads.filter((read) => !["/api/wall/feed", "/api/wall"].includes(read))).toEqual([]);
});

test("a page without the change stream polls while it is shown and sends nothing while its tab is hidden", { tag: PHONE_NIGHTLY }, async ({ page }) => {
  await addAssetByApi(page);
  // As a hosted workspace: no stream, so the page polls.
  await page.route("**/api/changes", (route) => route.fulfill({ status: 404, json: { error: "not_found" } }));
  await page.route("**/api/wall", (route) => route.fulfill({ json: wallFixturePayload() }));
  await page.clock.install({ time: new Date(JOURNEY_NOW) });
  await page.goto("/");
  await expect(page.locator("[data-home-brief]")).toHaveCount(1);
  const polls: string[] = [];
  page.on("request", (request) => { const url = new URL(request.url()); if (url.pathname.startsWith("/api/")) polls.push(url.pathname); });
  const setHidden = (hidden: boolean) => page.evaluate((value) => {
    Object.defineProperty(document, "visibilityState", { value: value ? "hidden" : "visible", configurable: true });
    Object.defineProperty(document, "hidden", { value, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);

  await setHidden(true);
  await page.clock.runFor("03:00");
  expect(polls).toEqual([]);

  await setHidden(false);
  await page.clock.runFor("01:05");
  // Shown again: the session is checked and the sites' read polls again.
  await expect.poll(() => polls.includes("/api/wall")).toBe(true);
});

test("a new asset raises no nightly-report warning on Overview, the Wall, Health or Settings", { tag: PHONE_NIGHTLY }, async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await addAssetByApi(page);

  await page.goto(`/assets/${JOURNEY_ASSET}`);
  await expect(page.locator("[data-site-overview]")).toBeVisible();
  const header = page.locator("header").filter({ has: page.getByRole("heading", { name: /^Journey Example/, level: 1 }) });
  await expect(header.locator('[data-nightly-report="none"]')).toHaveText("No report");
  const setup = page.getByRole("status").filter({ hasText: "Data setup" });
  await expect(setup).toHaveCount(0);

  await page.goto("/wall");
  await expect(page.getByText("Journey Example").first()).toBeVisible();
  await expect(page.getByText("nightly reports fresh")).toHaveCount(0);
  await expect(page.getByText("Waiting for first report")).toHaveCount(0);

  await page.goto("/health");
  // Source history waits for three points; the status card is drawn.
  await expect(page.getByRole("region", { name: "System status" })).toBeVisible();
  await expect(page.getByText("Finish setup on Journey Example")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Other sources", exact: true })).not.toContainText(/nightly report/i);

  await page.goto(`/assets/${JOURNEY_ASSET}/settings`);
  await expect(page.getByRole("button", { name: "Not set up", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: "No report", exact: true })).toBeEnabled();

  expect(pageErrors).toEqual([]);
});

// Archive is the one way out of the site list, so adding an archived site's
// domain again is the way back: "Already added" opens the site that holds the
// domain, never a page for the id just typed, on its Settings tab at Restore,
// and nothing offers Delete.
for (const { status, leaveRestore } of [
  { status: 'retired', leaveRestore: false },
  { status: 'retired', leaveRestore: true },
  { status: 'live', leaveRestore: false },
] as const) {
  test(leaveRestore
    ? "scrolling away from Restore keeps the chosen position when asset data finishes loading"
    : status === 'retired'
    ? "adding an archived asset's domain again opens that asset at Restore, and nothing offers Delete"
    : "adding an active asset's domain again opens that asset before the wall loads",
    { tag: status === "live" ? [PHONE_NIGHTLY] : [] }, async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    const seeded = await page.request.post(`/__journey/archived-site?status=${status}`);
    expect(seeded.ok()).toBe(true);
    const { id, domain } = (await seeded.json()) as { id: string; domain: string };
    expect(id).not.toBe(domain);

    // The duplicate refusal can beat the unrelated Wall read. Keep that read
    // pending until the link has been followed, so the race is deterministic.
    let releaseWall!: () => void;
    let wallStarted!: () => void;
    const pendingWall = new Promise<void>(resolve => { releaseWall = resolve; });
    const requestedWall = new Promise<void>(resolve => { wallStarted = resolve; });
    await page.route('**/api/wall', async route => { wallStarted(); await pendingWall; await route.fallback(); });
    try {
      await page.goto("/assets/new");
      await requestedWall;
      const sheet = page.getByRole("dialog", { name: "Add a product" });
      await sheet.getByLabel("Domain", { exact: true }).fill(domain);
      await sheet.getByRole("button", { name: "Add product", exact: true }).click();
      const issue = sheet.locator('[data-add-site-issue="exists"]');
      await expect(issue).toContainText("Already added");
      await expect(issue.getByRole("link")).toHaveText(`Open ${id}`);
      await assertNoPageOverflow(page);

      const destination = `/assets/${id}${status === 'retired' ? '/settings#restore' : ''}`;
      await expect(issue.getByRole('link')).toHaveAttribute('href', destination);
      await issue.getByRole("link").click();
      await expect(page).toHaveURL(new RegExp(`${destination}$`));
      if (status === 'retired') {
        const restore = page.locator("#restore");
        const action = restore.getByRole("button", { name: "Restore", exact: true });
        await expect(action).toBeVisible();
        await expect(restore).toBeInViewport();
        const heading = page.getByRole("heading", { name: "Archived Example", level: 1 });
        if (leaveRestore) {
          await page.mouse.wheel(0, -10_000);
          await expect(heading).toBeInViewport();
        }
        // A later read expands a panel above Restore after the hash lands.
        releaseWall();
        await expect(page.locator('[data-where-it-shows-retired]')).toBeVisible();
        if (leaveRestore) {
          await expect(heading).toBeInViewport();
          await expect(restore).not.toBeInViewport();
        } else {
          await expect(restore).toBeInViewport();
          await expect(action).toBeInViewport();
        }
      } else {
        releaseWall();
      }
      await expect(page.getByRole("button", { name: /Delete/ })).toHaveCount(0);
      await assertNoPageOverflow(page);

      // The refusal wrote nothing: the one site retains its stored lifecycle.
      const state = await (await page.request.get("/__journey/status")).json();
      expect(state.assets).toEqual([{ id, display_name: "Archived Example", status }]);
      expect(state.requests.filter((row: { method: string; path: string }) => row.method === "POST" && row.path === "/api/assets")).toHaveLength(1);
      expect(pageErrors).toEqual([]);
    } finally { releaseWall(); }
  });
}

test("PostHog connects with one key: the region found, the project matched by domain, its saved funnels picked up and collected", { tag: PHONE_NIGHTLY }, async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  expect((await page.request.post("/__journey/every-source")).ok()).toBe(true);
  await addAssetByApi(page);
  await page.goto("/integrations");
  // One field, the access it needs as chips, no region or project to type.
  await page.locator('[data-integration-tile="posthog"]').getByRole("button", { name: "Connect PostHog", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "PostHog" });
  await expect(panel.locator("input")).toHaveCount(1);
  await expect(panel.getByRole("list", { name: "Personal API key access" })).toContainText("Insight: read");
  await panel.getByLabel("Personal API key", { exact: true }).fill(JOURNEY_KEY);
  await keyboardActivate(page, panel.getByRole("button", { name: "Connect", exact: true }));
  // The US cloud accepted the synthetic key; the EU one refused it.
  await expect(panel.locator('[data-connect-state="accepted"]')).toHaveText("Key accepted · US");
  const row = panel.locator(`[data-site-row="${JOURNEY_ASSET}"]`);
  await expect(row).toHaveAttribute("data-site-state", "matched");
  await expect(row.locator("[data-site-detail]")).toHaveText("Journey Example · 424242");
  await expect(row).toContainText("2 funnels");
  await expect(panel.locator('[data-other-site="us:424243"]')).toContainText("Staging");
  await assertNoPageOverflow(page);
  await panel.locator("[data-sites-start]").click();
  await expect(row.locator("[data-connection]")).toHaveAttribute("data-connection", "working", { timeout: 60_000 });
  // Start wrote what the Data sources row would: region, project and the
  // project's saved funnels — never typed.
  const state = await (await page.request.get("/__journey/status")).json();
  const saved = state.documents["config/integrations.json"].assets[JOURNEY_ASSET].posthog;
  expect(saved).toMatchObject({ host: "us", projectId: "424242" });
  expect(saved.funnels.map((funnel: { id: string }) => funnel.id)).toEqual(["signup", "checkout"]);
  expect(saved.funnels[1].steps[0]).toEqual({ event: "$pageview", path: "/pricing" });
  expect(state.requests.filter((request: { method: string; path: string }) => request.method === "GET" && request.path === "/api/integrations/posthog/sites")).toHaveLength(1);
  await panel.getByRole("button", { name: "Close", exact: true }).click();
  await page.getByRole("button", { name: "Manage PostHog" }).click();
  const project = panel.getByRole("combobox", { name: "PostHog project for Journey Example" });
  await expect(project).toHaveValue("us:424242");
  const mapping = panel.locator('[data-provider-mapping="posthog"]');
  await mapping.locator("summary").filter({ hasText: /^Funnels/ }).click();
  await mapping.getByRole("button", { name: "Remove funnel Checkout", exact: true }).click();
  await expect(mapping.locator('[data-funnel="checkout"]')).toHaveCount(0);
  await mapping.locator("[data-funnel-pick]").selectOption("checkout");
  await expect(mapping.locator('[data-funnel="checkout"]')).toBeVisible();
  await project.selectOption("us:424243");
  await mapping.getByRole("button", { name: "Save", exact: true }).click();
  await expect(mapping.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
  const updated = await (await page.request.get("/__journey/status")).json();
  expect(updated.documents["config/integrations.json"].assets[JOURNEY_ASSET].posthog)
    .toMatchObject({ host: "us", projectId: "424243", funnels: [] });
  const undo = mapping.locator(':scope > [data-save-state="saved"]');
  await undo.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(project).toHaveValue("us:424242");
  const reverted = await (await page.request.get("/__journey/status")).json();
  expect(reverted.documents["config/integrations.json"].assets[JOURNEY_ASSET].posthog.funnels).toHaveLength(2);
  expect(pageErrors).toEqual([]);
});

/** Google's client_secret.json as the Cloud console downloads it for a web
 * client (the fixture's synthetic client, harness.ts). */
function googleClientFile(redirectUris: string[], type: "web" | "installed" = "web") {
  const json = JSON.stringify({ [type]: { client_id: "journey-client.apps.googleusercontent.com", client_secret: JOURNEY_KEY, redirect_uris: redirectUris } });
  return { name: "client_secret_journey.json", mimeType: "application/json", buffer: Buffer.from(json) };
}

test('AdSense connects with Google and returns to its own domain matches', { tag: PR_SMOKE }, async ({ page, baseURL }, testInfo) => {
  await installGoogleConsent(page.context(), baseURL!);
  expect((await page.request.post('/__journey/every-source')).ok()).toBe(true);
  await addAssetByApi(page);
  await page.goto('/integrations?connect=adsense');
  const panel = page.getByRole('dialog', { name: 'Google AdSense' });
  const redirect = `${baseURL}/api/integrations/adsense/oauth/callback`;
  await expect(panel.locator('[data-google-redirect-uri]')).toHaveText(redirect);
  await expect(page.locator('#boot-splash')).toHaveCount(0);
  await testInfo.attach('adsense-client-setup', { body: await page.screenshot(), contentType: 'image/png' });
  const clientFile = testInfo.outputPath('adsense-web-client.json');
  await writeFile(clientFile, googleClientFile([redirect]).buffer);
  let saves = 0;
  await page.route('**/api/integrations/adsense-oauth-app/credential', async route => {
    if (route.request().method() === 'PUT' && ++saves === 1) {
      return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'fixture_save_unavailable' }) });
    }
    return route.continue();
  });
  async function chooseClientFile() {
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      panel.getByText('Drop client_secret.json', { exact: true }).click(),
    ]);
    await chooser.setFiles(clientFile);
  }
  await chooseClientFile();
  await expect(panel.locator('[data-google-client-refused]')).toBeVisible();
  await expect(panel.getByLabel('client_secret.json', { exact: true })).toHaveValue('');
  await chooseClientFile();
  await expect(panel.getByRole('link', { name: 'Continue with Google' })).toBeVisible();
  expect(saves).toBe(2);
  await testInfo.attach('adsense-google-sign-in', { body: await page.screenshot(), contentType: 'image/png' });
  await panel.getByRole('link', { name: 'Continue with Google' }).click();
  const back = page.getByRole('dialog', { name: 'Google AdSense' });
  await expect(back.locator(`[data-site-row="${JOURNEY_ASSET}"]`)).toHaveAttribute('data-site-state', 'matched', { timeout: 15_000 });
  await expect(back.locator('[data-sites-start]')).toBeEnabled();
  await back.getByRole('button', { name: 'Edit mappings' }).click();
  const mapping = back.getByRole('combobox', { name: 'AdSense domain for Journey Example' });
  await expect(mapping.getByRole('option', { name: 'other.example · pub-123' })).toHaveCount(1);
  await mapping.selectOption('accounts/pub-123/sites/alternate');
  await back.getByRole('button', { name: 'Save', exact: true }).click();
  const savedMapping = async () => (await (await page.request.get('/__journey/status')).json()).documents['config/integrations.json'].assets[JOURNEY_ASSET].adsense;
  await expect.poll(async () => (await savedMapping())?.adsenseSite).toBe('accounts/pub-123/sites/alternate');
  await back.getByRole('button', { name: 'Reload list' }).click();
  await expect(mapping).toHaveValue('accounts/pub-123/sites/alternate');
  await mapping.selectOption('');
  await back.getByRole('button', { name: 'Remove mapping' }).click();
  await expect.poll(async () => (await savedMapping())?.status).toBe('skipped');
  expect((await savedMapping())?.adsenseSite).toBeUndefined();
  await testInfo.attach('adsense-editable-mapping', { body: await page.screenshot(), contentType: 'image/png' });

  await expect(back.getByRole('button', { name: 'Reconnect with Google' })).toBeVisible();
  await back.getByRole('button', { name: 'Reconnect with Google' }).click();
  await expect(back.getByRole('link', { name: 'Continue with Google' })).toBeVisible();
  await expect(back.locator('[data-google-step]')).toHaveCount(0);
  await expect(back.locator('[data-google-continue]')).toHaveAttribute('href', '/api/integrations/adsense/oauth/start');
  await assertNoPageOverflow(page);
});

test("Google connects in the panel: the client file dropped, signed in, GA4 and Search Console matched on one row and collected", { tag: PR_SMOKE }, async ({ page, baseURL }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await installGoogleConsent(page.context(), baseURL!);
  expect((await page.request.post("/__journey/every-source")).ok()).toBe(true);
  await addAssetByApi(page);
  await page.goto("/integrations");
  // Self-hosted, the one-time setup is the panel itself: two deep links into
  // the Cloud console, the redirect address with Copy, and the client file.
  await page.locator('[data-integration-tile="google"]').getByRole("button", { name: "Connect Google", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Google" });
  await expect(panel.locator('[data-google-setup="self-hosted"]')).toBeVisible();
  const redirect = `${baseURL}/api/integrations/google/oauth/callback`;
  await expect(panel.locator("[data-google-redirect-uri]")).toHaveText(redirect);
  await expect(panel.locator('[data-google-step="1"] a')).toHaveAttribute("href", /flows\/enableapi\?apiid=analyticsdata\.googleapis\.com,analyticsadmin\.googleapis\.com,searchconsole\.googleapis\.com/);
  await expect(panel.locator("[data-google-testing]")).toContainText("7 days");
  // Nothing to sign in with yet.
  await expect(panel.locator("[data-google-continue]")).toBeDisabled();
  // A desktop client's file is not a web client: refused, nothing stored.
  await panel.getByLabel("client_secret.json", { exact: true }).setInputFiles(googleClientFile([redirect], "installed"));
  await expect(panel.locator("[data-google-client-refused]")).toHaveText("Not a web client");
  // The web client's file, downloaded before this Tower's address was added:
  // stored, and the missing address said.
  await panel.getByLabel("client_secret.json", { exact: true }).setInputFiles(googleClientFile(["http://127.0.0.1:1/elsewhere"]));
  await expect(panel.locator('[data-google-client-file="stored"]')).toBeVisible();
  await expect(panel).toContainText("Redirect address not in the client");
  await assertNoPageOverflow(page);
  // Continue with Google: consent (answered as Allow), back on the panel with
  // the account's sites — GA4 by its web stream's address and Search Console
  // by its domain property, both on the site's one row.
  await panel.locator("[data-google-continue]").click();
  const back = page.getByRole("dialog", { name: "Google" });
  const row = back.locator(`[data-site-row="${JOURNEY_ASSET}"]`);
  await expect(row).toHaveAttribute("data-site-state", "matched matched", { timeout: 15_000 });
  await expect(row.locator("[data-site-detail]")).toHaveText(`GA4 123456789 · sc-domain:${JOURNEY_ASSET}`);
  await expect(back.locator('[data-other-site="987654321"]')).toContainText("Another asset");
  await expect(back.locator('[data-status-for="integration:google"]').first()).toContainText("Signed in");
  await back.locator("[data-sites-start]").click();
  await expect(row.locator("[data-connection]")).toHaveAttribute("data-connection", "working", { timeout: 60_000 });
  // Start wrote what the Data sources rows would, on both lanes.
  const state = await (await page.request.get("/__journey/status")).json();
  const assets = state.documents["config/integrations.json"].assets[JOURNEY_ASSET];
  expect(assets.ga4).toMatchObject({ propertyId: "123456789" });
  expect(assets.gsc).toMatchObject({ siteUrl: `sc-domain:${JOURNEY_ASSET}` });
  await back.getByRole("button", { name: "Close", exact: true }).click();
  await page.locator('[data-integration-tile="google"]').getByRole("button", { name: "Manage Google" }).click();
  const ga4 = back.getByRole("combobox", { name: "GA4 property for Journey Example" });
  const gsc = back.getByRole("combobox", { name: "Search Console site for Journey Example" });
  await expect(ga4).toHaveValue("123456789");
  await expect(gsc).toHaveValue(`sc-domain:${JOURNEY_ASSET}`);
  await ga4.selectOption("987654321");
  await back.getByRole("button", { name: "Save", exact: true }).click();
  await expect(ga4).toHaveValue("987654321");
  await expect(back.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
  await gsc.selectOption("");
  await back.getByRole("button", { name: "Remove mapping" }).click();
  await expect(back.getByRole("button", { name: "Remove mapping" })).toHaveCount(0);
  const updated = await (await page.request.get("/__journey/status")).json();
  expect(updated.documents["config/integrations.json"].assets[JOURNEY_ASSET]).toMatchObject({
    ga4: { propertyId: "987654321" }, gsc: { status: "skipped" },
  });
  expect(updated.documents["config/integrations.json"].assets[JOURNEY_ASSET].gsc.siteUrl).toBeUndefined();
  const searchMapping = back.locator('[data-provider-mapping="gsc"]');
  await searchMapping.getByText("Enter manually", { exact: true }).click();
  await searchMapping.getByRole("textbox").fill("invalid-url");
  await searchMapping.getByRole("button", { name: "Save manual mapping" }).click();
  await expect(searchMapping.locator('[data-save-state="refused"]')).toBeVisible();
  await searchMapping.getByRole("textbox").fill("sc-domain:example.com");
  await searchMapping.getByRole("button", { name: "Save manual mapping" }).click();
  await expect(searchMapping.locator(':scope > [data-save-state="saved"]')).toBeVisible();
  await expect(gsc).toHaveValue("held");
  await back.getByRole("button", { name: "Choose what to collect" }).click();
  await expect(back.locator("[data-sites-start]")).toHaveText(/Collect now/);
  await expect(back.locator("[data-site-detail]")).toContainText("sc-domain:example.com");
  const resumed = await (await page.request.get("/__journey/status")).json();
  expect(resumed.documents["config/integrations.json"].assets[JOURNEY_ASSET].gsc).toMatchObject({
    status: "needs-setup", siteUrl: "sc-domain:example.com",
  });
  await assertNoPageOverflow(page);

  expect(pageErrors).toEqual([]);
});

test("Google, hosted: the installation's own client makes the panel one button", { tag: PHONE_NIGHTLY }, async ({ page, baseURL }) => {
  await installGoogleConsent(page.context(), baseURL!);
  expect((await page.request.post("/__journey/every-source")).ok()).toBe(true);
  expect((await page.request.post("/__journey/google-hosted")).ok()).toBe(true);
  await addAssetByApi(page);
  await page.goto("/integrations");
  await page.locator('[data-integration-tile="google"]').getByRole("button", { name: "Connect Google", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Google" });
  await expect(panel.locator('[data-google-setup="hosted"]')).toBeVisible();
  await expect(panel.getByRole("list", { name: "Google access" })).toContainText("Search Console · read only");
  // No console step, no file, no Testing warning: the host's client is verified.
  await expect(panel.locator("[data-google-step]")).toHaveCount(0);
  await expect(panel.locator("[data-google-testing]")).toHaveCount(0);
  await panel.locator("[data-google-continue]").click();
  const row = page.getByRole("dialog", { name: "Google" }).locator(`[data-site-row="${JOURNEY_ASSET}"]`);
  await expect(row).toHaveAttribute("data-site-checked", "", { timeout: 15_000 });
  await page.getByRole("dialog", { name: "Google" }).locator("[data-sites-start]").click();
  await expect(row.locator("[data-connection]")).toHaveAttribute("data-connection", "working", { timeout: 60_000 });
});

test("a press the Tower answers with a redirect to another asset never leaves the fixture, and the test names the URL", { tag: [PR_SMOKE, PHONE_NIGHTLY] }, async ({ page, offlineGuard }) => {
  const failed = await page.goto("/__journey/redirect-away").then(() => null, (error: Error) => error);
  expect(failed, "the proxy refused the foreign redirect before returning it").toBeInstanceOf(Error);
  expect(page.url()).not.toContain("example.com");
  expect(offlineGuard.escapes()).toEqual(["https://example.com/"]);
  expect(offlineGuard.check()).toContain("attempted to leave the fixture for https://example.com/");
  // Provoked on purpose: the guard's own teardown would fail this test on it.
  offlineGuard.clear();
});

test("a revoked Google sign-in shows the stored refusal on Integrations", { tag: PHONE_NIGHTLY }, async ({ page, baseURL }, testInfo) => {
  await installGoogleConsent(page.context(), baseURL!);
  expect((await page.request.post("/__journey/every-source")).ok()).toBe(true);
  expect((await page.request.post("/__journey/google-hosted")).ok()).toBe(true);
  await addAssetByApi(page);
  await page.goto("/integrations");
  await page.locator('[data-integration-tile="google"]').getByRole("button", { name: "Connect Google", exact: true }).click();
  await page.getByRole("dialog", { name: "Google" }).locator("[data-google-continue]").click();
  await expect(page.getByRole("dialog", { name: "Google" }).locator(`[data-site-row="${JOURNEY_ASSET}"]`))
    .toHaveAttribute("data-site-checked", "", { timeout: 15_000 });
  const revoked = await (await page.request.post("/__journey/google-revoked")).json() as { lastError: string };
  await page.goto("/integrations?provider=google");
  const verdict = page.locator('[data-verdict="stored-verdict"]');
  await expect(verdict).toHaveText(new RegExp(revoked.lastError.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  await expect(verdict).toHaveAttribute("data-verdict-ok", "false");
  await verdict.scrollIntoViewIfNeeded();
  await testInfo.attach("google-revoked-verdict", { body: await page.screenshot(), contentType: "image/png" });
});

test("every Sources row opens on a phone without widening the page, and long references wrap", async ({ page }, testInfo) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  expect((await page.request.post("/__journey/every-source")).ok()).toBe(true);
  await addAssetByApi(page);
  await page.goto(`/assets/${JOURNEY_ASSET}/sources`);
  const sources = page.getByRole("region", { name: "Data sources", exact: true });
  await expect(sources).toBeVisible();
  // A reason naming a long identifier: no space, slash or hyphen to break at.
  // Written through the real config lane as the operator's own words on Not
  // using, and shown once, as the row's caption.
  const longId = "BING_WEBMASTER_API_KEY_JOURNEY_EXAMPLE_WITH_A_LONG_SUBDOMAIN_PRODUCTION";
  const integrations = page.locator("#integrations");
  await integrations.getByRole("button", { name: /^Bing Webmaster Tools(?! details)/ }).click();
  await page.locator('[data-lane-decline="bing-webmaster"]').click();
  const reasons = page.locator("[data-decline-reasons]");
  await reasons.locator('[data-decline-reason="other"]').click();
  await reasons.getByLabel("Your reason", { exact: true }).fill(longId);
  await reasons.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator("[data-sonner-toast]").first()).toBeVisible();
  const turnedOff = integrations.getByText("Sources turned off", { exact: true });
  expect(await page.locator("main").first().evaluate(sectionFrames), "Data sources section frames").toEqual([]);
  // The Save pointer can now rest on the Undo notification, pausing its timer.
  if (testInfo.project.name === "mobile") {
    await page.mouse.move(0, 0);
    await expect(page.locator("[data-sonner-toast]")).toHaveCount(0, { timeout: 15_000 });
  }
  await turnedOff.click();
  await expect(integrations.locator("[data-lane-reason]", { hasText: longId })).toBeVisible();
  await expect(integrations.locator("p", { hasText: longId })).toHaveCount(0);
  await assertSourcesFit(page, "after declining with a reason that names a long identifier");
  const more = integrations.getByRole("button", { name: /^Show \d+ more$/ });
  while (await more.count()) await more.first().click();
  // One row at a time, so a regression names the row that widened the page.
  const collapsed = page.locator("#integrations li > button[aria-expanded='false'], #integrations li > div > div > button[aria-expanded='false']");
  while (await collapsed.count()) {
    const row = collapsed.first();
    const label = (await row.textContent())?.trim().slice(0, 40);
    await row.click();
    await assertSourcesFit(page, `after opening ${label}`);
  }
  const closedDetails = page.locator("#integrations details:not([open]) > summary");
  while (await closedDetails.count()) await closedDetails.first().click();
  // A source with something to map opens on it; one with nothing to map
  // (Clarity) has no settings to open.
  for (const lane of ["bing-webmaster", "dataforseo"]) {
    await expect(page.locator(`[data-lane-config="${lane}"]`)).toBeVisible();
  }
  await expect(page.locator('[data-lane-config="clarity"]')).toHaveCount(0);
  // Uptime has no card on Integrations to connect it: no row at all, so no
  // dead Connect.
  await expect(page.locator("#integrations").getByText("Uptime monitoring")).toHaveCount(0);
  await expect(page.locator('[data-lane-config="uptime"], [data-source-connect="uptime"]')).toHaveCount(0);
  // Ad revenue, not connected: its Connect is the row's one action, and no
  // revenue section is drawn under it.
  await expect(page.locator('[data-source-connect="ad-network"]')).toBeVisible();
  await expect(page.getByRole("region", { name: "Mediavine revenue", exact: true })).toHaveCount(0);
  for (const lane of ["ga4", "gsc", "posthog"]) {
    await expect(page.locator(`[data-lane-config="${lane}"]`)).toHaveCount(0);
  }
  await assertSourcesFit(page, "with every source and disclosure open");
  // A short source name and its action should stay within a single reading column.
  const rootFont = await page.locator("html").evaluate(el => parseFloat(getComputedStyle(el).fontSize));
  expect(await integrations.evaluate(el => el.clientWidth)).toBeLessThanOrEqual(48 * rootFont + 1);
  expect(await rowEscapes(page)).toEqual([]);

  const mobile = testInfo.project.name === "mobile";
  // No row carries a documentation path or a setup checklist: its one action
  // is how it gets set up.
  await expect(page.locator("#integrations [data-lane-doc-ref]")).toHaveCount(0);
  await expect(page.locator("#integrations [data-lane-step]")).toHaveCount(0);
  if (mobile) {
    for (const toggle of await page.locator("#integrations li > button[aria-expanded='true'], #integrations li > div > div > button[aria-expanded='true']").all()) {
      expect((await toggle.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
  }
  await testInfo.attach("sources-every-row-open", { body: await page.screenshot({ fullPage: true, animations: "disabled" }), contentType: "image/png" });
  expect(pageErrors).toEqual([]);
});

test("two releases recorded on one day share one mark on the visitors chart, and it names both", { tag: PHONE_NIGHTLY }, async ({ page }, testInfo) => {
  await addAssetByApi(page);
  const seeded = await page.request.post('/__journey/release-history');
  expect(seeded.ok(), await seeded.text()).toBe(true);
  await page.goto(`/assets/${JOURNEY_ASSET}/growth?range=90`);
  const marker = page.locator('[data-hero-chart]').first().getByRole('button', { name: /2 events on/ });
  await marker.scrollIntoViewIfNeeded();
  if (testInfo.project.name === 'mobile') await marker.tap(); else await marker.click();
  const details = page.getByRole('tooltip', { name: /2 events on/ });
  await expect(details).toContainText('Deployment unconfirmed');
  await expect(details).toContainText('Release bbbbbbb');
  await expect(details).toContainText('Pages: 3 added, 2 changed, 1 removed');
  // The record the second one replaced is not a release of its own.
  await expect(details).not.toContainText('aaaaaaa');
  await assertNoPageOverflow(page);
  await testInfo.attach('release-marks', { body: await page.screenshot({ animations: 'disabled' }), contentType: 'image/png' });
});

// Two failed checks prepare one bounded undo, its owner allows it, and an undo
// that fails suspends that kind of change until the owner clears it.
test("a harmful release asks its owner for one undo, and a failed undo suspends that kind of change", { tag: PHONE_NIGHTLY }, async ({ page }, testInfo) => {
  await addAssetByApi(page);
  const headers = { origin: new URL((await page.request.get("/api/settings")).url()).origin };
  for (const [ref, note, day] of [["1111111", "Directions first", "03"], ["2222222", "Save first", "05"]]) {
    const logged = await page.request.post(`/api/assets/${JOURNEY_ASSET}/annotations`, { headers, data: { kind: "deploy", ref, note, at: `2026-09-${day}T09:00:00.000Z` } });
    expect(logged.status(), await logged.text()).toBe(201);
  }
  await page.goto(`/assets/${JOURNEY_ASSET}/activity`);
  const show = async (name: string) => {
    await assertNoPageOverflow(page);
    await testInfo.attach(name, { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
  };
  await page.getByRole("button", { name: "Check this release", exact: true }).click();
  const form = page.getByRole("form", { name: "2222222 · Save first" });
  await form.getByLabel("What should customers be able to do?").fill("Open Directions");
  await form.getByLabel("What kind of change was it?").selectOption("Template");
  await form.getByLabel("Does it work on this release?").selectOption("No");
  await form.getByLabel("Does it work on the version before it?").selectOption("Yes");
  await form.getByLabel(/^Does this release change sign-in/).selectOption("No");
  await show("release-check");
  await form.getByRole("button", { name: "Save check", exact: true }).click();
  const recovery = page.locator("[data-release-recovery]");
  await expect(recovery.getByRole("heading", { name: "“Open Directions” failed once on this release." })).toBeVisible();
  await expect(recovery.getByRole("button", { name: "Allow this undo", exact: true })).toHaveCount(0);

  await recovery.getByRole("button", { name: "Record a check", exact: true }).click();
  await recovery.getByLabel("Does it work on this release?").selectOption("No");
  await recovery.getByLabel("Does it work on the version before it?").selectOption("Yes");
  await recovery.getByRole("button", { name: "Save check", exact: true }).click();
  await expect(recovery).toContainText("Decide whether to restore 1111111.");
  await expect(recovery).toContainText("Nobody yet");
  await show("release-owner-request");
  await recovery.getByRole("button", { name: "Allow this undo", exact: true }).click();
  await expect(recovery).toContainText("Restore 1111111, then record whether customers recovered.");
  await expect(recovery).toContainText("Notice does not carry out the undo.");
  await show("release-undo-ready");

  await recovery.getByRole("button", { name: "Record the result", exact: true }).click();
  await recovery.getByLabel("Is 1111111 running?").selectOption("Yes");
  await recovery.getByLabel("Does “Open Directions” work?").selectOption("No");
  await recovery.getByRole("button", { name: "Save result", exact: true }).click();
  await expect(recovery).toContainText("Further template changes to this product are suspended.");
  await show("release-undo-failed");
  await page.goto(`/assets/${JOURNEY_ASSET}`);
  await expect(page.locator(`[data-status-for="release-recovery:${JOURNEY_ASSET}"]`)).toContainText("“Open Directions” still fails after the undo.");
  await show("release-overview-notice");
  await page.getByRole("link", { name: /^Review release/ }).click();
  await recovery.getByRole("button", { name: "Allow template changes again", exact: true }).click();
  await expect(recovery).toContainText("The owner cleared this recovery.");
  await expect(recovery).not.toContainText("suspended");
});

// Uptime needs no account and no connect step. The OS checks each site's home
// page itself every hour (the production ingest lane, over the fixture store;
// only the site's answer is the fixture's). The Data sources row reads Up
// with when it was checked, then Down with what the page answered, and a site
// that is down is an error alert.
test("an asset's uptime row reads Up, stays Up after one failed try, then Down with an error alert when the retry fails too", { tag: PHONE_NIGHTLY }, async ({ page }) => {
  expect((await page.request.post("/__journey/every-source")).ok()).toBe(true);
  await addAssetByApi(page);
  await page.goto(`/assets/${JOURNEY_ASSET}/sources`);
  // Before its first check a site has no uptime row: nothing to set up.
  await expect(page.locator('[data-status-for="source:journey.example:uptime"]')).toHaveCount(0);

  expect((await page.request.post("/__journey/uptime?status=200&minutesAgo=100")).ok()).toBe(true);
  await page.reload();
  const row = () => page.locator("#integrations li").filter({ hasText: "Uptime monitoring" });
  await expect(row().locator('[data-connection="working"]')).toHaveText("Up");
  await row().getByRole("button", { name: "Uptime monitoring details" }).click();
  await expect(page.getByRole("tooltip", { name: "Uptime monitoring details" })).toContainText("checked 1h ago");
  await expect(row().locator("[data-source-connect]")).toHaveCount(0);

  // One failed GET that the retry answers is not Down. The row stays Up and
  // says so; no alert is filed.
  const blip = await page.request.post("/__journey/uptime?status=503&transient=1&minutesAgo=50");
  expect(await blip.json()).toMatchObject({ checked: 1, retried: 1, fired: 0 });
  await page.reload();
  await expect(row().locator('[data-connection="working"]')).toHaveText("Up");
  await row().getByRole("button", { name: "Uptime monitoring details" }).click();
  await expect(page.getByRole("tooltip", { name: "Uptime monitoring details" })).toContainText("checked 50m ago · 1 failed try");

  // Two failures in a row are.
  expect((await page.request.post("/__journey/uptime?status=503&minutesAgo=5")).ok()).toBe(true);
  await page.reload();
  await expect(row().locator('[data-connection="failing"]')).toHaveText("Down");
  await expect(row()).toContainText("HTTP 503");
  await row().getByRole("button", { name: "Uptime monitoring details" }).click();
  await expect(page.getByRole("tooltip", { name: "Uptime monitoring details" })).toContainText("checked 5m ago");
  // …and the site's Alerts carry it, as the existing home-page alert.
  await page.goto(`/assets/${JOURNEY_ASSET}/alerts`);
  await expect(page.getByText("Home page check failed — HTTP 503").first()).toBeVisible();
});

// Every failed nightly fetch keeps its own record. The production pull lane
// runs three nights over the fixture store (only the site's answer is the
// fixture's): 503 "unconfigured", then 401 twice. The alert speaks for last
// night; the site's Data sources tab and the alert's Evidence list every
// night, so the first night's 503 is still readable.
test("an asset whose nightly fetch fails lists each failed night on Data sources and in the alert's Evidence", { tag: PHONE_NIGHTLY }, async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await addAssetByApi(page);
  const run = await page.request.post("/__journey/fetch-failures?nights=3");
  expect(run.ok()).toBe(true);
  expect((await run.json()).outcomes).toMatchObject([
    { ok: false, status: 503, evidence: "recorded" },
    { ok: false, status: 401, evidence: "recorded" },
    { ok: false, status: 401, evidence: "recorded" },
  ]);

  await page.goto(`/assets/${JOURNEY_ASSET}/sources`);
  const rows = page.locator("[data-fetch-failure]");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("401 unauthorized");
  await expect(rows.nth(0)).toContainText("22h ago");
  await expect(rows.nth(2)).toContainText("503 unconfigured");
  await expect(rows.nth(2)).toContainText("2d ago");
  await expect(rows.nth(0)).toHaveAttribute("data-fetch-failure", "ongoing");

  await page.goto(`/assets/${JOURNEY_ASSET}/alerts`);
  const alert = page.locator("li").filter({ hasText: "Nightly report fetch failing 3 nights — latest: 401 unauthorized" }).first();
  await expect(alert).toBeVisible();
  await alert.locator("button[aria-expanded='false']").first().click();
  await alert.locator("[data-evidence-trigger]").click();
  const panel = page.locator("[data-evidence-panel]");
  await expect(panel).toContainText("503 unconfigured — Overview unavailable: set CF_ACCOUNT_ID");
  // One row per night; the count row ("Failed fetches · 3 since the first") is its own.
  await expect(panel.locator("li").filter({ hasText: /Failed fetch(?!es)/ })).toHaveCount(3);
  expect(pageErrors).toEqual([]);
});

test("settings panel shells preserve content and fit both settings surfaces", { tag: LAYOUT_REVIEW }, async ({ page }, testInfo) => {
  await addAssetByApi(page);
  // The theme below is stored by the app's own page, as after Add's landing.
  await page.goto(`/assets/${JOURNEY_ASSET}/sources`);
  const captures = [
    { path: "/settings", name: "general", heading: "Clock" },
    { path: "/settings/tv-dashboard", name: "tv", heading: "Layout" },
    { path: `/assets/${JOURNEY_ASSET}/settings`, name: "site", heading: "Identity" },
  ];
  for (const theme of ["dark", "light"]) {
    await page.evaluate((value) => localStorage.setItem("noticeos:theme", value), theme);
    for (const capture of captures) {
      await page.goto(capture.path);
      const region = page.getByRole("region", { name: capture.heading, exact: true });
      await expect(region).toBeVisible();
      await expect(page.locator("html")).toHaveClass(theme === "light" ? /light/ : /^(?!.*\blight\b)/);
      await assertNoPageOverflow(page);
      await page.evaluate(() => document.fonts.ready);
      await testInfo.attach(`panel-${capture.name}-${theme}-${page.viewportSize()!.width}`, {
        body: await page.screenshot({ fullPage: true, animations: "disabled" }), contentType: "image/png",
      });
    }
  }
});

test("TV settings show a single warning and keep the layout visible when saves are paused", { tag: PHONE_NIGHTLY }, async ({ page }, testInfo) => {
  await addAssetByApi(page);
  await page.route("**/api/config", (route) => route.fulfill({ json: {
    writable: false, reason: "Settings cannot be saved right now.", sources: {},
  } }));
  await page.goto("/settings/tv-dashboard");
  await expect(page.locator("[data-sites-locked]")).toContainText("Saves paused");
  await expect(page.locator("[data-saves-paused]")).toHaveCount(1);
  await expect(page.getByRole("region", { name: "Layout", exact: true })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await assertNoPageOverflow(page);
  await testInfo.attach(`panel-paused-${page.viewportSize()!.width}`, {
    body: await page.screenshot({ fullPage: true, animations: "disabled" }), contentType: "image/png",
  });
});

// A new site's report auth row is a state ("Site token", locked, "Never
// shown"), never the environment binding as one unbreakable line, and the
// page fits at every width.
test("a new asset's Settings fits a tablet, a laptop and a phone, and names its token without the binding", desktopOnly("walks the tablet, laptop and phone widths itself"), async ({ page }) => {
  await addAssetByApi(page);
  for (const [width, height] of [[768, 1024], [1440, 900], [390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await page.goto(`/assets/${JOURNEY_ASSET}/settings`);
    await page.locator("[data-secret-pointer]").waitFor();
    await expect(page.locator("main")).not.toContainText("ASSET_TOKENS");
    const size = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }));
    expect(size.scroll, `Settings wider than a ${width}px screen`).toBe(size.width);
    // A new site has no search source, so Tracked search terms is one link
    // to its Data sources rather than the Panel refresh table.
    const needsSearch = page.locator("[data-tracked-terms-needs-search]");
    await expect(needsSearch).toBeVisible();
    await expect(page.locator("table[data-stacked]").filter({ has: page.locator('td[data-label="Since"]') })).toHaveCount(0);
    const link = await needsSearch.boundingBox();
    expect(link && link.x + link.width, `the search link is off the right edge at ${width}px`).toBeLessThanOrEqual(width);
  }
});

test("an owner sets how far Notice may go with each kind of change on a desk and a phone", desktopOnly("walks the desk and phone widths itself"), async ({ page }, testInfo) => {
  await addAssetByApi(page);
  await mockHostedOwner(page);
  // The journey server is a standalone installation, which has no owner to save as.
  let stored: ProductDelegation = { version: 0, saved: null, monitorOnly: false, history: [], mayPublish: false };
  await page.route(`/api/assets/${JOURNEY_ASSET}/delegation`, route => {
    const { kind, level, days } = route.request().postDataJSON();
    const saved = chooseDelegation(stored, { kind, level, until: days ? Date.parse(JOURNEY_NOW) + days * 86_400_000 : null });
    stored = { ...stored, saved, version: saved.version };
    return route.fulfill({ json: stored });
  });
  for (const [width, height, kind, choice] of [[1440, 900, "Copy", "Prepare"], [390, 844, "Feature", "Maintain"]] as const) {
    await page.setViewportSize({ width, height });
    await page.goto(`/assets/${JOURNEY_ASSET}/settings`);
    const panel = page.getByRole("region", { name: "How far Notice may go" });
    await expect(panel).toContainText("Notice publishes nothing");
    stored = { ...stored, version: 0, saved: null };
    await panel.getByRole("button", { name: `Change ${kind}` }).click();
    await panel.getByRole("radio", { name: new RegExp(`^${choice}`) }).check();
    await testInfo.attach(`delegation-form-${width}`, { body: await panel.screenshot({ animations: "disabled" }), contentType: "image/png" });
    await panel.getByRole("button", { name: "Save choice" }).click();
    const row = panel.getByRole("listitem").filter({ has: page.getByRole("heading", { name: kind, exact: true }) });
    await expect(row).toContainText("Today Observe");
    // A new product starts at Monitor only, which limits the choice until it is turned off.
    await expect(row).toContainText(`${choice} chosen. Limited to Observe while this product is set to Monitor only.`);
    await assertNoPageOverflow(page);
    await testInfo.attach(`delegation-${width}`, { body: await panel.screenshot({ animations: "disabled" }), contentType: "image/png" });
  }
});

test("a failed setup save is recoverable without duplicate creation or false success", { tag: PR_SMOKE }, async ({ page }, testInfo) => {
  await createAsset(page, true);
  const firstGoal = page.getByRole("textbox", { name: /Product goal/ });
  await expect(firstGoal).not.toHaveValue("");
  const goal = "Help people finish their first booking";
  await firstGoal.fill(goal);
  await page.getByRole("button", { name: "Save goal" }).click();
  await page.getByRole("link", { name: "Continue without more sources" }).click();
  await expect(page.getByRole("tab", { name: "Overview", exact: true })).toHaveAttribute("aria-selected", "true");
  await page.reload();
  const saved = page.getByRole("region", { name: "Your goal" });
  await expect(saved.getByText(goal, { exact: true })).toBeVisible();
  await expect(saved.getByRole("heading", { name: "First check" })).toHaveCount(1);
  await testInfo.attach("product-goal", { body: await saved.screenshot(), contentType: "image/png" });
  const disclosure = saved.locator("summary").first();
  await disclosure.click();
  await saved.getByRole("button", { name: "Correct this" }).click();
  await saved.getByRole("combobox", { name: "Who does this affect?" }).selectOption("People on phones");
  await saved.getByRole("combobox", { name: "How long does it apply?" }).selectOption("30 days");
  await saved.getByRole("textbox", { name: /In your own words/ }).fill("The keyboard covers the last button");
  const effects = saved.getByRole("region", { name: "What saving changes" });
  await expect(effects).toContainText("Next check · People on phones");
  await expect(effects).toContainText("Publishing still needs separate approval.");
  await expect(saved.getByRole("status")).toHaveCount(0);
  await saved.getByRole("button", { name: "Save correction" }).click();
  await expect(saved.getByRole("status")).toContainText("People on phones");
  await page.reload();
  await disclosure.click();
  await expect(saved.getByRole("status")).toContainText("People on phones");
  await assertNoPageOverflow(page);
  await testInfo.attach("correction", { body: await saved.screenshot(), contentType: "image/png" });
  await saved.getByRole("button", { name: "Edit correction" }).click();
  await saved.getByRole("combobox", { name: "Who does this affect?" }).selectOption("Returning visitors");
  await saved.getByRole("button", { name: "Save correction" }).click();
  await expect(saved.getByRole("status")).toContainText("Returning visitors");
  await saved.getByRole("button", { name: "Undo correction" }).click();
  await expect(saved.getByRole("status")).toHaveCount(0);
  await saved.getByRole("link", { name: "Edit goal" }).click();
  await page.getByRole("button", { name: "Edit goal" }).click();
  await expect(firstGoal).toHaveValue(goal);
  await assertNoPageOverflow(page);
  const state = await (await page.request.get("/__journey/status")).json();
  expect(state.requests.filter((row: { path: string; status: number }) => row.path === "/api/config" && row.status === 503)).toHaveLength(1);
  expect(state.documents["config/integrations.json"].assets[JOURNEY_ASSET]).toBeDefined();
  await testInfo.attach("recovered-asset", { body: await page.screenshot({ fullPage: true, animations: "disabled" }), contentType: "image/png" });
});

test("a past result sets an idea aside, lowers the next prediction and can be opened", { tag: PHONE_NIGHTLY }, async ({ page }, testInfo) => {
  await page.clock.setFixedTime(new Date(JOURNEY_NOW));
  await addAssetByApi(page);
  await page.goto(`/assets/${JOURNEY_ASSET}/sources`);
  await page.getByRole("textbox", { name: /Product goal/ }).fill("Get more clicks from search");
  await page.getByRole("button", { name: "Save goal" }).click();
  await expect(page.getByRole("button", { name: "Edit goal" })).toBeVisible();

  const snapshot = journeyFindingSnapshot();
  const finding = (key: string, summary: string) => ({ ...snapshot.items[0]!, key, title: summary, summary, kind: "recommendation" as const,
    primary: { value: "40", label: "Clicks a day" }, scope: undefined });
  const task = (key: string, taskId: string, status: "open" | "closed") => ({ kind: "finding", key, taskId, status,
    closedAt: status === "closed" ? "2026-06-01T00:00:00.000Z" : null, changeClass: "copy", likelihood: 0.6 });
  const check = (ref: string, day: number, pct: number) => ({
    id: `check-${ref}`, metricIntegration: "gsc", metric: "clicks", scope: null, refKind: "decision", ref,
    registeredAt: "2026-06-01T00:00:00.000Z", nextCheckDate: null, finalCheckDate: "2026-06-29", readings: 1, checks: 1,
    status: "closed", outcome: "inconclusive", outcomeNote: null, closedAt: `2026-06-${day}T03:30:00.000Z`, note: null,
    plan: { expected_pct: 10, audience: null, safety: null, comparison: { asset: "other.example" } },
    effect: { method: "comparison", verdict: "small", reason: null, pct, low: pct - 1, high: pct + 1, proven: true },
  });
  await page.route(new RegExp(`/api/assets/${JOURNEY_ASSET.replace(".", "\\.")}\\?view=(?:overview|activity)$`, "u"), async (route) => {
    const { response, headers } = await fetchToRewrite(route);
    const actual = await response.json();
    const checks = [check("shorter-titles", 30, 1), check("older-one", 28, 0.5), check("older-two", 26, 0)];
    await route.fulfill({ response, headers, json: { ...actual,
      freshness: { ...actual.freshness, pulseReceivedAt: snapshot.generatedAt },
      executive: { ...snapshot, items: [finding("shorter-titles", "Shorten the guide titles"), finding("clearer-titles", "Say who each guide is for in its title")] },
      handoffTasks: [task("shorter-titles", "jt-1", "closed"), task("older-one", "jt-2", "closed"), task("older-two", "jt-3", "closed"), task("clearer-titles", "jt-4", "open")],
      watches: { ...actual.watches, closed: checks.slice(0, 2), earlier: checks.slice(2) },
    } });
  });
  await page.goto(`/assets/${JOURNEY_ASSET}`);
  const goal = page.getByRole("region", { name: "Your goal" });
  await expect(goal.getByText("Say who each guide is for in its title", { exact: true })).toBeVisible();
  await expect(goal.getByText(/^Not repeating “Shorten the guide titles”/)).toContainText("On Jun 30, 2026, Google clicks measured +1%");
  await expect(goal.getByText(/The chance that this pays off is now 42%, down from 60%/)).toBeVisible();
  await assertNoPageOverflow(page);
  await testInfo.attach("past-results", { body: await goal.screenshot(), contentType: "image/png" });
  await goal.getByRole("link", { name: "See past results" }).click();
  await expect(page.getByRole("tab", { name: "Results", exact: true })).toHaveAttribute("aria-selected", "true");
  // Also the one before the checks the tab used to stop at.
  await expect(page.getByRole("region", { name: "Outcome checks" }).getByRole("listitem")).toHaveCount(3);
  await assertNoPageOverflow(page);
  await testInfo.attach("results", { body: await page.locator("main").first().screenshot(), contentType: "image/png" });
});

test("a first goal starts from measured visitors, and rejecting their source removes the number", { tag: PR_SMOKE }, async ({ page }, testInfo) => {
  await page.clock.setFixedTime(new Date(JOURNEY_NOW));
  await addAssetByApi(page);
  expect((await page.request.post("/__journey/revenue-history")).ok()).toBe(true);
  await page.goto(`/assets/${JOURNEY_ASSET}/sources`);
  const form = page.getByRole("form", { name: "What should improve first?" });
  const baseline = form.getByRole("group", { name: "Baseline" });
  await expect(form.getByRole("textbox", { name: /Product goal/ })).toHaveValue(/visitors/);
  await expect(baseline).toContainText(/\d visitors a day.*Google Analytics · .* reported/);
  const target = await form.getByRole("spinbutton", { name: "Daily target" }).inputValue();
  expect(Number(target)).toBeGreaterThan(0);
  await form.getByRole("combobox", { name: "Who is it for?" }).selectOption("Returning visitors");
  await expect(baseline).toContainText("This count includes everyone, not only returning visitors.");
  await assertNoPageOverflow(page);
  await testInfo.attach("goal-form", { body: await page.screenshot({ fullPage: true, animations: "disabled" }), contentType: "image/png" });
  await form.getByRole("button", { name: "Save goal" }).click();
  await page.reload();

  const saved = page.getByRole("region", { name: "Your goal" });
  await expect(saved).toContainText(`${Number(target).toLocaleString("en-US")} a day`);
  await expect(saved.locator('[data-goal-work="maintain"]')).toContainText("returning visitors");
  await expect(saved.locator('[data-goal-work="improve"]')).toContainText("returning visitors");
  await saved.getByText("Sources for this product").click();
  await expect(saved.locator("[data-source-match]").first()).toBeVisible();
  await assertNoPageOverflow(page);
  await testInfo.attach("goal-saved", { body: await page.screenshot({ fullPage: true, animations: "disabled" }), contentType: "image/png" });
  await saved.getByRole("button", { name: "Google Analytics is not this product" }).click();
  await expect(saved.getByText("Google Analytics was marked as not this product.")).toBeVisible();
  await expect(saved.getByRole("link", { name: "Change Google Analytics" })).toBeVisible();
  await expect(saved).not.toContainText("visitors a day");
  await expect(saved.locator('[data-goal-work="maintain"]')).toContainText("Can start now");
  await expect(saved.locator('[data-goal-work="improve"]')).toContainText("Waits for a baseline");
  await testInfo.attach("source-rejected", { body: await page.screenshot({ fullPage: true, animations: "disabled" }), contentType: "image/png" });
  await page.reload();
  await expect(saved).not.toContainText("visitors a day");
  await saved.getByText("Sources for this product").click();
  await saved.getByRole("button", { name: /^Undo: Google Analytics/ }).click();
  await expect(saved).toContainText("visitors a day");
});

test("a correction shows the open task it would pause, pauses it once saved and lets it continue when undone", async ({ page }, testInfo) => {
  const post = async (path: string) => {
    const response = await page.request.post(`/__journey/${path}`);
    expect(response.ok(), `${path} answered ${response.status()}`).toBe(true);
  };
  await page.clock.setFixedTime(new Date(JOURNEY_NOW));
  await addAssetByApi(page);
  for (const step of ["revenue-history", "ntasks", "task-source", "finding?about=search"]) await post(step);
  await page.goto(`/assets/${JOURNEY_ASSET}/sources`);
  await page.getByRole("textbox", { name: /Product goal/ }).fill("Get more clicks from search");
  await page.getByRole("button", { name: "Save goal" }).click();
  await page.goto(`/assets/${JOURNEY_ASSET}`);
  await page.locator(`[data-finding-row="${JOURNEY_SEARCH_FINDING_KEY}"]`).getByRole("button", { name: /^File task for Move/ }).click();
  await page.getByRole("dialog", { name: "File a task" }).locator("[data-composer-submit]").click();
  await expect(page.locator("[data-sonner-toast]").filter({ hasText: /^Filed jt-f/ })).toBeVisible();
  await page.reload();

  const saved = page.getByRole("region", { name: "Your goal" });
  const corrected = saved.getByText(/^People on phones · Check whether each/);
  const paused = saved.getByRole("region", { name: "Paused tasks" });
  await saved.locator("summary").first().click();
  await saved.getByRole("button", { name: "Correct this" }).click();
  await saved.getByRole("combobox", { name: "Who does this affect?" }).selectOption("People on phones");
  const effects = saved.getByRole("region", { name: "What saving changes" });
  await expect(effects).toContainText("Pauses one open task");
  await expect(effects.getByRole("link", { name: /^jt-f/ })).toBeVisible();
  await expect(paused).toHaveCount(0);
  await expect(corrected).toHaveCount(0);
  await assertNoPageOverflow(page);
  await testInfo.attach("correction-effects", { body: await saved.screenshot(), contentType: "image/png" });
  await saved.getByRole("button", { name: "Save correction" }).click();
  await expect(paused).toContainText("The count looks wrong.");
  await expect(corrected.first()).toBeVisible();
  await page.reload();
  await expect(paused.getByRole("link", { name: /^jt-f/ })).toBeVisible();
  await assertNoPageOverflow(page);
  await testInfo.attach("paused-task", { body: await saved.screenshot(), contentType: "image/png" });
  await saved.locator("summary").first().click();
  await saved.getByRole("button", { name: "Undo correction" }).click();
  await expect(paused).toHaveCount(0);
  await expect(corrected).toHaveCount(0);
});

test("an approved first check stays saved while Ntasks refuses it and then becomes one task", async ({ page }, testInfo) => {
  await page.clock.setFixedTime(new Date(JOURNEY_NOW));
  await addAssetByApi(page);
  await mockHostedOwner(page);
  const goal = "Help people finish their first booking";
  const sent: Record<string, unknown>[] = [];
  let handoff: FirstCheckHandoff = { version: 0, goalVersion: 1, approved: null, task: null, earlier: null, blocker: null, allows: "investigation", mayPublish: false };
  await page.route(url => url.pathname === `/api/assets/${JOURNEY_ASSET}`, async route => {
    const { response, headers } = await fetchToRewrite(route);
    await route.fulfill({ response, headers, json: { ...await response.json(), productGoal: { version: 1, goal, history: [], active: null, mayPublish: false } } });
  });
  await page.route(`/api/assets/${JOURNEY_ASSET}/first-check`, async route => {
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      sent.push(body);
      const approved = { id: "10000000-0000-4000-8000-000000000001", goal, check: String(body.check), evidence: String(body.evidence), approvedAt: Date.parse(JOURNEY_NOW), outdated: false };
      handoff = "send" in body
        ? { ...handoff, blocker: null, approved: { ...handoff.approved!, progress: "filed" }, task: { id: "north-1", project: "north", stage: "working",
          agent: "agent:Claude Code", since: JOURNEY_NOW, result: null } }
        : { ...handoff, version: 1, approved: { ...approved, progress: "saved" }, blocker: { kind: "read-only", project: "North" } };
    }
    await route.fulfill({ json: handoff });
  });
  await page.goto(`/assets/${JOURNEY_ASSET}`);
  const saved = page.getByRole("region", { name: "Your goal" });
  const approve = saved.getByRole("button", { name: "Approve and send to an agent" });
  const shot = async (name: string) => {
    await assertNoPageOverflow(page);
    await testInfo.attach(name, { body: await saved.screenshot({ animations: "disabled" }), contentType: "image/png" });
  };
  await expect(saved).toContainText("Publishing needs separate approval.");
  await shot("first-check-offered");
  await approve.click();
  await expect(saved).toContainText("The saved credential can read North but cannot add tasks to it.");
  await shot("first-check-blocked");
  await page.reload();
  await expect(saved).toContainText("Approved, not sent");
  await expect(approve).toHaveCount(0);
  await expect(saved.getByRole("link", { name: "Open Task projects" })).toHaveAttribute("href", /\/settings\/task-projects$/);
  await saved.getByRole("button", { name: "Send to an agent" }).click();
  await expect(saved.getByRole("link", { name: "Open task north-1" })).toBeVisible();
  await expect(saved).toContainText("Claude Code is working on it.");
  await shot("first-check-working");
  await page.reload();
  await expect(saved.getByRole("link", { name: "Open task north-1" })).toBeVisible();
  await expect(saved.getByRole("button", { name: /send/i })).toHaveCount(0);
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual({ createdAt: sent[0]!.createdAt, send: "10000000-0000-4000-8000-000000000001" });
});

// Home keeps the three steps until the first number, each step opens this
// site's own next screen, and the number lands on a chart of itself.
test("Home first-run actions keep their destinations and phone touch targets in every state", { tag: PR_SMOKE }, async ({ page }, testInfo) => {
  const guide = page.locator("[data-first-run]");
  const phone = (page.viewportSize()?.width ?? 0) < 640;
  const checkActions = async (state: string) => {
    for (const action of await guide.locator("a, button").all()) {
      const box = await action.boundingBox();
      expect(box, `${state}: ${await action.textContent()} has a target`).not.toBeNull();
      if (phone) {
        expect(box!.width, `${state}: target width`).toBeGreaterThanOrEqual(44);
        expect(box!.height, `${state}: target height`).toBeGreaterThanOrEqual(44);
      }
      await assertContained(action);
    }
    await assertNoPageOverflow(page);
  };
  const capture = async (state: string) => testInfo.attach(`first-run-${state}`, {
    body: await page.screenshot({ fullPage: true, animations: "disabled" }), contentType: "image/png",
  });

  await page.goto("/");
  await expect(guide).toBeVisible();
  await expect(guide.locator('[data-first-run-state="current"]')).toContainText("Add your first product");
  await expect(guide.getByRole("link", { name: "Check for data" })).toHaveCount(0);
  const connect = guide.getByRole("link", { name: "Connect a source", exact: true });
  await expect(connect).toHaveAttribute("href", "/integrations");
  await checkActions("empty");
  await keyboardFocus(page, connect);
  await expect(connect).toBeFocused();
  expect(await connect.evaluate((element) => getComputedStyle(element).boxShadow)).not.toBe("none");
  await capture("empty");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/integrations$/);

  await addAssetByApi(page);
  await page.goto("/");
  await expect(guide.locator('[data-first-run-state="current"]')).toContainText("Connect Bing Webmaster Tools");
  await expect(guide.getByRole("link", { name: "Connect Bing Webmaster Tools", exact: true }))
    .toHaveAttribute("href", `/integrations?connect=bing-webmaster&asset=${JOURNEY_ASSET}`);
  const number = guide.getByRole("link", { name: "Check for data", exact: true });
  await expect(number).toHaveAttribute("href", `/assets/${JOURNEY_ASSET}`);
  await checkActions("added");
  await keyboardFocus(page, number);
  await expect(number).toBeFocused();
  expect(await number.evaluate((element) => getComputedStyle(element).boxShadow)).not.toBe("none");
  await capture("added");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/assets/${JOURNEY_ASSET.replaceAll(".", "\\.")}$`));

  // Saved read responses model collection before its first result. No Connect,
  // Start or provider request is issued to make this presentation state.
  await page.route("**/api/integrations/providers", async (route) => {
    const { response, headers } = await fetchToRewrite(route);
    const data = await response.json();
    const provider = data.providers.find((entry: { provider: { id: string } }) => entry.provider.id === "bing-webmaster");
    expect(provider).toBeDefined();
    const at = new Date().toISOString();
    provider.credential = { provider: "bing-webmaster", source: "store", fields: [], assetsHeld: [], missingFields: [], auth: null,
      metadata: null, keyVersion: 1, createdAt: at, updatedAt: at, lastUsedAt: at, lastOkAt: at, lastError: null };
    await route.fulfill({ response, headers, json: data });
  });
  await page.route("**/api/integrations/health", (route) => route.fulfill({ json: {
    generatedAt: new Date().toISOString(), available: true, events: [], items: [{
      id: "bing-daily", provider: "bing-webmaster", capability: "bing-daily", label: "Bing daily reports", asset: JOURNEY_ASSET,
      detail: null, report: null, reportDate: null, state: "never-run", lastAttemptAt: null, lastSuccessAt: null,
      nextAttemptAt: null, failure: null, code: null, action: "Check in Bing that the domain is verified, then check the connection.", coverage: "monitored",
    }],
  } }));
  await page.goto("/");
  await expect(guide.locator('[data-first-run-state="done"]')).toHaveCount(2);
  await expect(guide.locator('[data-first-run-state="current"]')).toContainText("Check for data");
  await expect(guide.getByRole("link", { name: "Connect Bing Webmaster Tools", exact: true })).toHaveCount(0);
  await expect(number).toHaveAttribute("href", `/assets/${JOURNEY_ASSET}`);
  await checkActions("collecting");
  await keyboardFocus(page, number);
  await expect(number).toBeFocused();
  await capture("collecting");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/assets/${JOURNEY_ASSET.replaceAll(".", "\\.")}$`));
});

test("Home guides a new asset to its first number, then becomes the dashboard", { tag: PHONE_NIGHTLY }, async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await createAsset(page);
  const header = page.locator("header").filter({ has: page.getByRole("heading", { name: /^Journey Example/, level: 1 }) });
  await expect(header).toBeVisible();
  await expect(header.locator("[data-nightly-report-age]")).toHaveCount(0);
  await expect(header.locator('[data-age-state="never"]')).toHaveCount(0);
  // Unconnected sources and optional reports leave no setup obligation.
  await expect(page.getByRole("region", { name: "Data sources", exact: true })).toBeVisible();
  await expect(page.locator("[data-setup-checklist]")).toHaveCount(0);
  await assertNoPageOverflow(page);

  await page.goto("/");
  const guide = page.locator("[data-first-run]");
  await expect(guide.locator('[data-first-run-state="done"]')).toHaveText("Step 1Journey Example added");
  await expect(page.locator("[data-kpi-strip]")).toHaveCount(0);
  await expect(guide.locator('[data-first-run-state="current"]')).toContainText("Connect Bing Webmaster Tools");
  await expect(guide).not.toContainText(/nightly report/i);
  await expect(page.locator('[data-kpi="System"]')).toHaveCount(0);
  // Step 2 opens this site's first source in the connect panel.
  await keyboardActivate(page, guide.getByRole("link", { name: "Connect Bing Webmaster Tools", exact: true }));
  const panel = page.locator('[data-connect-panel="bing-webmaster"]');
  await panel.getByLabel("API key", { exact: true }).fill(JOURNEY_KEY);
  await panel.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(panel.locator("[data-sites-start]")).toBeVisible({ timeout: 15_000 });
  await panel.locator("[data-sites-start]").click();
  await expect(panel.locator('[data-site-row] [data-connection="working"]').first()).toBeVisible({ timeout: 60_000 });
  // The first Bing result makes Home a dashboard. The site still owes no nightly report.
  await page.goto("/");
  await expect(page.locator("[data-home-brief]")).toBeVisible();
  await expect(guide).toHaveCount(0);
  await expect(page.locator('[data-kpi="System"]')).toHaveCount(0);
  await expect(page.getByRole("main")).not.toContainText(/expected to report|fresh\b/);
  await page.goto(`/assets/${JOURNEY_ASSET}`);
  await expect(page.locator('[data-measure="search"]').filter({ hasText: "Search clicks" })).toBeVisible();
  await assertNoPageOverflow(page);
  expect(pageErrors).toEqual([]);
});

test("Home on seeded data shows money, waiting decisions and what is broken", { tag: PR_SMOKE }, async ({ page }, info) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await addAssetByApi(page);
  const seeded = await page.request.post("/__journey/revenue-history");
  expect(seeded.ok()).toBe(true);
  const seed = (await seeded.json()) as { today: string; through: string; days: { date: string; amountMinor: number }[] };
  expect((await page.request.post("/__journey/task-source")).ok()).toBe(true);
  expect((await page.request.post("/__journey/uptime?status=503&minutesAgo=5")).ok()).toBe(true);

  const monthSoFar = seed.days
    .filter((day) => day.date.startsWith(seed.today.slice(0, 7)) && day.date <= seed.through)
    .reduce((sum, day) => sum + day.amountMinor, 0) / 100;

  await page.goto("/");
  await expect(page.locator("[data-first-run]")).toHaveCount(0);

  const moneyFigure = page.locator("[data-money-hero] [data-money-figure]");
  await expect(moneyFigure).toBeVisible();
  await expect(moneyFigure).toContainText(formatUsd(monthSoFar));

  const decisions = page.locator("[data-decision-queue]");
  await expect(decisions).toBeVisible();
  const approvalItem = decisions.locator('[data-queue-item="jt-approve"]');
  await expect(approvalItem).toBeVisible();
  await expect(decisions.locator('[data-queue-item="jt-review"]')).toBeVisible();

  const broken = page.locator("[data-incident-list]");
  await expect(broken).toBeVisible();
  expect(await page.locator("main").first().evaluate(sectionFrames), "Home section frames").toEqual([]);
  const errorRow = broken.locator('[data-incident][data-state="error"]').first();
  await expect(errorRow).toBeVisible();
  await expect(page.locator("[data-home-timeline], [data-executive-brief]")).toHaveCount(0);
  const viewport = page.viewportSize()!;
  for (const width of viewport.width === 1440 ? [820, 1100, 1440] : [viewport.width]) {
    await page.setViewportSize({ width, height: viewport.height });
    await assertNoPageOverflow(page);
    await page.screenshot({ path: info.outputPath(`home-${width}.png`), fullPage: true, animations: "disabled" });
  }

  await approvalItem.locator("a").click();
  await expect(page).toHaveURL(`/tasks/jt-approve?project=${JOURNEY_ASSET}`);
  await page.goto("/");
  await errorRow.locator("a").click();
  await expect(page).toHaveURL(new RegExp(`/assets/${JOURNEY_ASSET.replace(".", "\\.")}`));
  expect(pageErrors).toEqual([]);
});

test("an asset opens from the portfolio, reads a figure and files a task from a finding", { tag: PR_SMOKE }, async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await addAssetByApi(page);
  expect((await page.request.post("/__journey/revenue-history")).ok()).toBe(true);
  expect((await page.request.post("/__journey/ntasks")).ok()).toBe(true);
  expect((await page.request.post("/__journey/task-source")).ok()).toBe(true);
  expect((await page.request.post("/__journey/finding")).ok()).toBe(true);

  await page.goto("/assets");
  const assetRow = page.locator(`[data-portfolio-row="${JOURNEY_ASSET}"]`).first();
  await expect(assetRow).toBeVisible();
  await assertNoPageOverflow(page);
  await assetRow.locator("a").first().click();
  await expect(page).toHaveURL(new RegExp(`/assets/${JOURNEY_ASSET.replace(".", "\\.")}$`));

  const numbers = page.locator("[data-overview-numbers]");
  await expect(numbers).toBeVisible();
  expect(await page.locator("main").first().evaluate(sectionFrames), "Product section frames").toEqual([]);
  const moneyMeasure = numbers.locator('[data-measure="money"]');
  const peopleMeasure = numbers.locator('[data-measure="people"]');
  await expect(moneyMeasure.locator("[data-stat-figure]")).toContainText(/^\$[\d,]+$/);
  await expect(peopleMeasure.locator("[data-stat-figure]")).toContainText(/^[\d,]+$/);
  // The fixture earns 2¢ a session over four page views a session, every day.
  await expect(numbers.locator('[data-revenue-rate="per-thousand-page-views"] [data-stat-figure]')).toHaveText("$5.00");
  await expect(numbers.locator('[data-revenue-rate="per-session"] [data-stat-figure]')).toHaveText("$0.020");
  // Each figure opens the tab that draws it in full.
  await expect(moneyMeasure.getByRole("link")).toHaveAttribute("href", /\/financials/);
  await peopleMeasure.getByRole("link").click();
  await expect(page).toHaveURL(/\/growth/);
  await expect(page.locator("[data-growth-chart]").first()).toBeVisible();
  await page.goBack();
  await expect(numbers).toBeVisible();

  const finding = page.locator(`[data-finding-row="${JOURNEY_FINDING_KEY}"]`);
  await expect(finding).toBeVisible();
  await finding.getByRole("button", { expanded: true }).click();
  await expect(finding.locator("[data-list-row-body]")).toHaveCount(0);
  await finding.getByRole("button", { name: /^File task for / }).click();
  const composer = page.getByRole("dialog", { name: "File a task" });
  await expect(composer).toBeVisible();
  await expect(composer.locator('[data-composer-linked="finding"]')).toBeVisible();
  const prefilledTitle = journeyFindingSnapshot().items[0]!.title;
  await expect(composer.getByLabel("Title")).toHaveValue(prefilledTitle);
  await composer.locator("[data-composer-submit]").click();
  await expect(composer).toHaveCount(0);
  await expect(page.locator("[data-sonner-toast]").filter({ hasText: /^Filed jt-f/ })).toBeVisible();

  const state = (await (await page.request.get("/__journey/status")).json()) as {
    tasks: { id: string; title: string; metadata: Record<string, unknown> | null }[];
  };
  const created = state.tasks.find((row) => row.title === prefilledTitle);
  expect(created).toBeDefined();
  expect(created!.id).toMatch(/^jt-f/u);
  expect(created!.metadata).toMatchObject({ noticeos_kind: "finding", noticeos_key: JOURNEY_FINDING_KEY });

  await assertNoPageOverflow(page);
  expect(pageErrors).toEqual([]);
});

test("a one-asset install hides redundant comparisons and filters with one choice", { tag: PHONE_NIGHTLY }, async ({ page }) => {
  test.setTimeout(120_000);
  await addAssetByApi(page);
  await page.goto(`/integrations?connect=bing-webmaster&asset=${JOURNEY_ASSET}`);
  const panel = page.locator('[data-connect-panel="bing-webmaster"]');
  await panel.getByLabel("API key", { exact: true }).fill(JOURNEY_KEY);
  await panel.getByRole("button", { name: "Connect", exact: true }).click();
  await panel.locator("[data-sites-start]").click();
  await expect(panel.locator('[data-site-row] [data-connection="working"]').first()).toBeVisible({ timeout: 60_000 });
  for (const route of ["/__journey/revenue-history", "/__journey/finding", "/__journey/tasks-snapshot"]) {
    expect((await page.request.post(route)).ok()).toBe(true);
  }

  const main = page.locator("main");
  // Home leads with the one site's own numbers, never a comparison table of
  // one row.
  await page.goto("/");
  await expect(main.locator("[data-one-site-lead] [data-measure] [data-bar-strip]").first()).toBeVisible();
  await expect(main.locator("table")).toHaveCount(0);
  // Sites is that site's row: nothing to filter, sort or add up.
  await page.goto("/assets");
  await expect(main.locator('[data-portfolio-row="journey.example"]').first()).toBeVisible();
  await expect(main.locator("[data-assets-filters], [data-kpi-strip], [data-assets-summary]")).toHaveCount(0);
  await expect(main.getByRole("group", { name: "Traffic period" })).toHaveCount(0);
  // Financials states the one site's money without a by-site table repeating
  // it: nothing is shared, so there is nothing to allocate.
  await main.getByRole("tab", { name: "Money", exact: true }).click();
  await expect(page).toHaveURL(/\/financials$/);
  await expect(main.locator("[data-money-answer]")).toBeVisible();
  await expect(main.getByRole("heading", { name: "By product" })).toHaveCount(0);
  await page.goBack();
  await expect(main.getByRole("tab", { name: "Products", exact: true })).toHaveAttribute("aria-selected", "true");
  await page.goForward();
  await expect(main.getByRole("tab", { name: "Money", exact: true })).toHaveAttribute("aria-selected", "true");
  // The site's Search tab opens on its Bing numbers and the one step to
  // tracking terms, never a blank page.
  await page.goto(`/assets/${JOURNEY_ASSET}/search`);
  await expect(main.locator('[data-search-start="numbers"] [data-growth-chart="Clicks"]')).toBeVisible();
  await main.locator('[data-search-next]').getByRole('link', { name: 'Track search terms' }).click();
  await expect(page).toHaveURL(new RegExp(`/assets/${JOURNEY_ASSET}/settings#tracked-panels$`));

  // A filter with one answer is not drawn.
  await page.goto("/alerts");
  await expect(page.locator("[data-alert-filters]")).toHaveCount(0);
  await expect(page.locator("#alerts-asset")).toHaveCount(0);
});

// A site whose first source is ad revenue or PostHog opens its Overview on
// that number, the first figure drawn under the header, never on a row of
// traffic dashes.
test("a revenue-first and a PostHog-first asset each open on their own number", { tag: PHONE_NIGHTLY }, async ({ page, request, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  const main = page.locator("main");
  const firstStat = main.locator('[role="tabpanel"] [data-overview-numbers] section [data-measure] [data-stat]').first();
  for (const [seed, lead, number] of [
    ["/__journey/revenue-history?traffic=none", "money", "Ad revenue"],
    ["/__journey/posthog", "people", "Daily visitors"],
  ] as const) {
    expect((await request.post("/__journey/reset")).ok()).toBe(true);
    expect((await request.post("/api/assets", { headers: { origin },
      data: { id: JOURNEY_ASSET, domain: JOURNEY_ASSET, displayName: "Journey Example" } })).status()).toBe(201);
    expect((await request.put("/api/config", { headers: { origin }, data: { ops: [{ kind: "file-json-insert", file: "config/integrations.json",
      pointer: `/assets/${JOURNEY_ASSET}`, value: { "ad-network": { status: "needs-setup", since: "2026-09-06" } } }] } })).ok()).toBe(true);
    expect((await request.post(seed)).ok()).toBe(true);
    await page.goto(`/assets/${JOURNEY_ASSET}`);
    await expect(main.locator(`[data-measure="${lead}"] [data-bar-strip]`)).toBeVisible();
    await expect(firstStat).toHaveAttribute("data-stat", number);
    await expect(firstStat.locator("[data-stat-figure]")).toBeVisible();
    await expect(main.locator('[data-overview-numbers] [data-measure="people"] [data-stat-absent], [data-overview-numbers] [data-measure="search"]')).toHaveCount(0);
    await assertNoPageOverflow(page);
  }
});

// ── the route split ──────────────────────────────────────────────────────────
//
// Each address downloads the desk shell plus its own screen; the rest arrive
// when somebody goes there. This server is Vite's dev server, where every source
// file is its own request, so "which screens did this address fetch" is directly
// observable: a screen is a top-level `src/routes/*Route.tsx` module, and the
// desk shell is `src/components/AppShell.tsx`.
const SCREEN_MODULE = /\/src\/(routes\/[A-Za-z]+Route|components\/AppShell)\.tsx$/;

/** Every path the address requested until its landmark drew — on this server,
 * every module in its static import graph. */
async function openAndListModules(page: Page, path: string, landmark: (page: Page) => Promise<void>) {
  const fetched = new Set<string>();
  const onRequest = (request: { url(): string }) => {
    fetched.add(new URL(request.url()).pathname);
  };
  page.on("request", onRequest);
  await page.goto(path);
  await landmark(page);
  page.off("request", onRequest);
  return [...fetched].sort();
}

async function openAndListScreens(page: Page, path: string, landmark: (page: Page) => Promise<void>) {
  const modules = await openAndListModules(page, path, landmark);
  const screens = modules.map((pathname) => pathname.match(SCREEN_MODULE)?.[1]);
  return [...new Set(screens.filter((screen): screen is string => screen !== undefined))].sort();
}

// What loads on demand inside a screen: each asset tab's module, the command
// palette's module, and cmdk (a pre-bundled dependency on this server, served
// from the dep cache as `cmdk.js`).
const PART_MODULE = /\/src\/(routes\/asset-detail\/[A-Za-z]+Tab|components\/CommandPalette)\.tsx$|\/deps\/(cmdk)\.js$/;

function partOf(pathname: string): string | null {
  const match = pathname.match(PART_MODULE);
  if (!match) return null;
  return match[1] ?? `npm:${match[2]}`;
}

/** The screens and the on-demand parts an address fetched until its landmark. */
async function openAndList(page: Page, path: string, landmark: (page: Page) => Promise<void>) {
  const modules = await openAndListModules(page, path, landmark);
  const screens = new Set<string>();
  const parts = new Set<string>();
  for (const pathname of modules) {
    const screen = pathname.match(SCREEN_MODULE)?.[1];
    if (screen) screens.add(screen);
    const part = partOf(pathname);
    if (part) parts.add(part);
  }
  return { screens: [...screens].sort(), parts: [...parts].sort() };
}

test("each main address loads its own screen and no other", { tag: [DEV_SERVER, PHONE_NIGHTLY] }, async ({ page }) => {
  test.skip(BUILT_APP, NAMES_SOURCE_MODULES);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  expect(await openAndListScreens(page, "/", async (p) => {
    await expect(p.locator("[data-first-run]")).toBeVisible();
  })).toEqual(["components/AppShell", "routes/HomeRoute"]);

  // The TV renders outside the desk shell, so it does not download it either.
  expect(await openAndListScreens(page, "/wall", async (p) => {
    await expect(p.locator("[data-wall-strip]")).toBeVisible();
  })).toEqual(["routes/WallRoute"]);

  // `/work` redirects to the Tasks board.
  expect(await openAndListScreens(page, "/work", async (p) => {
    await expect(p).toHaveURL(/\/tasks$/);
    await expect(p.getByRole("heading", { name: "Tasks", level: 1 })).toBeVisible();
  })).toEqual(["components/AppShell", "routes/TasksRoute"]);

  expect(await openAndListScreens(page, "/integrations", async (p) => {
    await expect(p.getByRole("heading", { name: "Integrations", level: 1 })).toBeVisible();
  })).toEqual(["components/AppShell", "routes/IntegrationsRoute"]);

  // The synthetic store is empty, so the asset page answers with its own
  // not-found state — which is the asset page's code, loaded and drawing.
  const asset = await openAndList(page, "/assets/plume.example", async (p) => {
    await expect(p.getByText("Product not found", { exact: true })).toBeVisible();
  });
  expect(asset.screens).toEqual(["components/AppShell", "routes/AssetDetailRoute"]);
  // …and none of its tabs' code but the one it was about to show, and no
  // palette. The page starts fetching the tab it will show
  // while the asset's report is on its way, so Overview's code may arrive
  // before the store says there is no such asset; no other tab's may, and cmdk
  // waits for the first ⌘K.
  expect(asset.parts.filter((part) => part !== "routes/asset-detail/OverviewTab")).toEqual([]);

  expect(pageErrors).toEqual([]);
});

// Every request of a first visit costs a round trip, and a module that lands
// in a file of its own adds one that no test of the screen itself would notice.
test("a first visit to Home asks for at most 20 files", desktopOnly("the files a page loads do not depend on the screen", PR_SMOKE), async ({ page, baseURL }) => {
  test.skip(!BUILT_APP, "source serving sends each module as its own file");
  const pageErrors: string[] = [], asked: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("request", (request) => { if (request.url().startsWith(baseURL!)) asked.push(new URL(request.url()).pathname); });
  await page.goto("/");
  await expect(page.locator("[data-first-run]")).toBeVisible();
  await page.waitForLoadState("networkidle");
  expect(pageErrors).toEqual([]);
  expect(asked.length, asked.join("\n")).toBeLessThanOrEqual(20);
  expect(asked.filter((path) => path.endsWith(".woff2"))).toEqual(["/fonts/InterVariable-latin.woff2"]);
});

// The desk's editing and action code, each named by the module that pulls
// the rest in behind it. The TV draws its widgets from read-only modules and
// must download none of these.
const DESK_ONLY_MODULE =
  /\/(src\/components\/(RuleTune|KnobEditor|TaskComposer|Timeline|HandoffTaskBadge)\.tsx|src\/hooks\/useTasks\.ts|(scripts|shared)\/config-registers\.(mjs|ts))$/;

// The desk's relatives of widgets the Wall no longer draws: the alert rows,
// the countdown's face and form, the source mark row. The TV must never
// download them.
const RETIRED_WALL_MODULE =
  /\/src\/components\/(AlertRow|TimeFaces|DashboardWidgets|DataSourceIcons)\.tsx$/;

// What chooses and arranges: the layout setting, and the drag-and-drop library
// under Arrange. The TV draws a layout and never changes one.
const WALL_ARRANGING_MODULE =
  /pragmatic-drag-and-drop|\/src\/lib\/wall-arrangement\.ts$|\/src\/routes\/settings\/WallLayoutPanel\.tsx$/;

test("the TV downloads no desk editing or task code, and none of the widgets the Wall retired", { tag: [DEV_SERVER, PHONE_NIGHTLY] }, async ({ page }) => {
  test.skip(BUILT_APP, NAMES_SOURCE_MODULES);
  const modules = await openAndListModules(page, "/wall", async (p) => {
    await expect(p.locator("[data-wall-strip]")).toBeVisible();
  });
  // A guard that sees nothing passes forever: the Wall's own read-only widgets
  // must be in the list it checks.
  expect(
    modules.filter((path) => /\/src\/components\/wall\/(WallStrip|WallLoop|WallTimeline|SiteRows|RevenueHero|WallWork|AttentionTicker|WallFeed|WallAgents)\.tsx$/.test(path)),
  ).toHaveLength(9);
  expect(modules.filter((path) => DESK_ONLY_MODULE.test(path))).toEqual([]);
  expect(modules.filter((path) => RETIRED_WALL_MODULE.test(path))).toEqual([]);
  expect(modules.filter((path) => WALL_ARRANGING_MODULE.test(path))).toEqual([]);
});

// ── the asset page's tabs and the command palette ───────────────────────────

test("navigation tabs stay readable and contained while moving keyboard focus", { tag: PR_SMOKE }, async ({ page }) => {
  await addAssetByApi(page);
  const base = `/assets/${JOURNEY_ASSET}`;
  await page.goto(base);
  const list = page.getByRole("tablist", { name: "Product sections" });
  const overview = list.getByRole("tab", { name: "Overview", exact: true });
  await expect(overview).toHaveAttribute("aria-selected", "true");
  const tabs = list.getByRole("tab");
  const last = tabs.last();
  const href = (await last.getAttribute("href"))!;
  const insideStrip = (tab: Element) => {
    const strip = tab.closest('[role="tablist"]')!.getBoundingClientRect();
    const box = tab.getBoundingClientRect();
    return box.left >= strip.left - 1 && box.right <= strip.right + 1;
  };
  const hasUnderline = (tab: Element) => {
    const style = getComputedStyle(tab);
    const neighboring = getComputedStyle(tab.parentElement!.querySelector('[aria-selected="false"]')!);
    return parseFloat(style.borderBottomWidth) >= 2 && style.borderBottomColor !== neighboring.borderBottomColor;
  };
  const hasFocusOutline = (tab: Element) => {
    const style = getComputedStyle(tab);
    return style.outlineStyle === "solid" && parseFloat(style.outlineWidth) >= 2 && parseFloat(style.outlineOffset) < 0;
  };

  const sizes = await tabs.evaluateAll(elements => elements.map(element => ({
    height: element.getBoundingClientRect().height,
    size: parseFloat(getComputedStyle(element).fontSize),
    weight: parseInt(getComputedStyle(element).fontWeight, 10),
  })));
  expect(sizes.every(({ height, size, weight }) => height >= 44 && size >= 16 && weight >= 600)).toBe(true);
  await overview.focus();
  const pageScroll = await page.evaluate(() => [scrollX, scrollY]);
  await page.keyboard.press("End");
  await expect(last).toBeFocused();
  await expect(overview).toHaveAttribute("aria-selected", "true");
  expect(await last.evaluate(insideStrip)).toBe(true);
  expect(await overview.evaluate(hasUnderline)).toBe(true);
  expect(await last.evaluate(hasFocusOutline)).toBe(true);
  expect(await page.evaluate(() => [scrollX, scrollY])).toEqual(pageScroll);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);

  await page.keyboard.press("Space");
  await expect(last).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(url => url.pathname === href.split("?")[0]);
  await page.goBack();
  await expect(overview).toHaveAttribute("aria-selected", "true");

  await page.goto(href);
  await expect(last).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => last.evaluate(insideStrip)).toBe(true);

  await page.evaluate(() => localStorage.setItem("noticeos:theme", "light"));
  await page.reload();
  await expect(page.locator("html")).toHaveClass(/\blight\b/u);
  await expect(last).toHaveAttribute("aria-selected", "true");
  await last.focus();
  await page.keyboard.press("Home");
  await expect(overview).toBeFocused();
  expect(await last.evaluate(hasUnderline)).toBe(true);
  expect(await overview.evaluate(hasFocusOutline)).toBe(true);
});

test("an asset's tabs fetch their code when opened, and the palette on its first ⌘K", { tag: [DEV_SERVER, PHONE_NIGHTLY] }, async ({ page }) => {
  test.skip(BUILT_APP, NAMES_SOURCE_MODULES);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await addAssetByApi(page);

  const first = await openAndList(page, `/assets/${JOURNEY_ASSET}`, async (p) => {
    await expect(p.getByRole("tab", { name: "Overview", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(p.getByRole("tabpanel").locator("[data-route-loading]")).toHaveCount(0);
    await p.waitForLoadState("networkidle");
  });
  expect(first.screens).toEqual(["components/AppShell", "routes/AssetDetailRoute"]);
  // The tab on screen, and nothing else: no other tab, no palette, no cmdk.
  expect(first.parts).toEqual(["routes/asset-detail/OverviewTab"]);

  const parts = new Set<string>();
  page.on("request", (request) => {
    const part = partOf(new URL(request.url()).pathname);
    if (part) parts.add(part);
  });

  // Opening a tab fetches that tab's code, and only that tab's.
  const growth = page.getByRole("tab", { name: "Growth", exact: true });
  await growth.click();
  await expect(growth).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tabpanel")).toHaveAttribute("aria-labelledby", "asset-tab-growth");
  expect([...parts]).toEqual(["routes/asset-detail/GrowthTab"]);

  // The very first ⌘K opens the palette; its code arrives then.
  await page.keyboard.press("ControlOrMeta+k");
  const palette = page.getByRole("dialog", { name: "Search pages and products" });
  await expect(palette).toBeVisible();
  await expect(palette.getByPlaceholder("Search pages and products…")).toBeFocused();
  expect([...parts].sort()).toEqual(["components/CommandPalette", "npm:cmdk", "routes/asset-detail/GrowthTab"]);
  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);

  // A deep link into a tab whose code this page has not fetched still lands on
  // its section once that code has arrived.
  await page.goto(`/assets/${JOURNEY_ASSET}#timeline`);
  await expect(page).toHaveURL(new RegExp(`/assets/${JOURNEY_ASSET.replace(".", "\\.")}/activity#timeline$`));
  await expect(page.getByRole("tab", { name: "Results", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#timeline")).toBeInViewport();
  expect([...parts]).toContain("routes/asset-detail/ActivityTab");

  expect(pageErrors).toEqual([]);
});

test("an asset tab whose code cannot be fetched preserves its panel and recovers explicitly in a new tab", { tag: [DEV_SERVER, PHONE_NIGHTLY] }, async ({ page }) => {
  test.skip(BUILT_APP, NAMES_SOURCE_MODULES);
  await addAssetByApi(page);
  // A tab opened before a rebuild asks for a file the server no longer has.
  let refused = 0;
  const missing = "**/src/routes/asset-detail/GrowthTab.tsx*";
  await page.route(missing, (route) => {
    refused += 1;
    return route.abort("failed");
  });
  let documents = 0;
  page.on("load", () => { documents += 1; });

  await page.goto(`/assets/${JOURNEY_ASSET}/growth`);
  const panel = page.getByRole("tabpanel");
  const alert = panel.getByRole("alert");
  await expect(alert).toContainText("This section didn't load");
  // Missing code must not reload a document or discard another editor.
  expect(documents).toBe(1);
  expect(refused).toBeGreaterThanOrEqual(1);
  const originalUrl = page.url();
  await page.evaluate(() => document.documentElement.setAttribute("data-journey-recovery-document", "retained"));
  // Only the section is missing: the page heading and the tab bar that did
  // load stay, with the tab the operator asked for still selected.
  await expect(page.getByRole("heading", { name: /^Journey Example/, level: 1 })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Growth", exact: true })).toHaveAttribute("aria-selected", "true");
  expect((await alert.textContent()) ?? "").not.toMatch(/\d/);

  // Restored code loads only after explicit keyboard activation, in a new tab.
  await page.unroute(missing);
  const [updated] = await Promise.all([
    page.waitForEvent("popup"),
    keyboardActivate(page, alert.getByRole("button", { name: "Open app in new tab" })),
  ]);
  try {
    await expect(updated).toHaveURL(originalUrl);
    await expect(updated.getByRole("tab", { name: "Growth", exact: true })).toHaveAttribute("aria-selected", "true");
    const updatedPanel = updated.getByRole("tabpanel");
    await expect(updatedPanel.getByRole("alert")).toHaveCount(0);
    await expect(updatedPanel.locator("[data-route-loading]")).toHaveCount(0);
    await expect(updatedPanel.locator("#growth-evidence")).toBeVisible();
    expect(await updated.evaluate(() => window.opener)).toBeNull();
    await expect(page).toHaveURL(originalUrl);
    await expect(alert).toContainText("This section didn't load");
    await expect(page.locator("html")).toHaveAttribute("data-journey-recovery-document", "retained");
    expect(documents).toBe(1);
  } finally {
    await updated.close();
  }
});

test("a screen whose code cannot be fetched preserves its document and recovers explicitly in a new tab", { tag: [DEV_SERVER, PHONE_NIGHTLY] }, async ({ page }) => {
  test.skip(BUILT_APP, NAMES_SOURCE_MODULES);
  // A tab opened before a rebuild asks for a file the server no longer has.
  let refused = 0;
  const missing = "**/src/routes/TasksRoute.tsx*";
  await page.route(missing, (route) => {
    refused += 1;
    return route.abort("failed");
  });
  let documents = 0;
  page.on("load", () => { documents += 1; });

  await page.goto("/tasks");
  const alert = page.getByRole("alert");
  await expect(alert).toContainText("This page didn't load");
  // No automatic reload; the failed document stays available to its owner.
  expect(documents).toBe(1);
  expect(refused).toBe(1);
  const originalUrl = page.url();
  await page.evaluate(() => document.documentElement.setAttribute("data-journey-recovery-document", "retained"));
  await expect(page).toHaveURL(/\/tasks$/);
  // Nothing on it reads as a figure about the portfolio.
  expect((await alert.textContent()) ?? "").not.toMatch(/\d/);

  // The explicit action opens restored code without replacing this document.
  await page.unroute(missing);
  const [updated] = await Promise.all([
    page.waitForEvent("popup"),
    keyboardActivate(page, alert.getByRole("button", { name: "Open app in new tab" })),
  ]);
  try {
    await expect(updated).toHaveURL(originalUrl);
    await expect(updated.getByRole("heading", { name: "Tasks", level: 1 })).toBeVisible();
    await expect(updated.getByRole("alert")).toHaveCount(0);
    expect(await updated.evaluate(() => window.opener)).toBeNull();
    await expect(page).toHaveURL(originalUrl);
    await expect(alert).toContainText("This page didn't load");
    await expect(page.locator("html")).toHaveAttribute("data-journey-recovery-document", "retained");
    expect(documents).toBe(1);
  } finally {
    await updated.close();
  }
});

test("the nav fetches a screen's code when the pointer rests on its link", desktopOnly("the phone's nav is a drawer opened by a tap, which is the click", DEV_SERVER), async ({ page }) => {
  test.skip(BUILT_APP, NAMES_SOURCE_MODULES);
  await page.goto("/");
  await expect(page.locator("[data-first-run]")).toBeVisible();
  const settings = page.waitForRequest((request) => new URL(request.url()).pathname.endsWith("/src/routes/SettingsRoute.tsx"));
  await page.locator("[data-app-sidebar]").getByRole("link", { name: "Settings" }).hover();
  await settings;
  await expect(page).toHaveURL(/\/$/);
});

// Core work is usable before the first managed site and independent of a
// delayed snapshot-health request.
for (const [jobId, label] of [['panel-refresh', 'Local research summaries'], ['portfolio-brief', 'Portfolio briefing'], ['dataforseo', 'Search rankings and backlinks'], ['backup', 'Backups']] as const) {
  const job = SCHEDULED_JOBS.find(entry => entry.id === jobId)!;
  const theme = 'dark' as const;
  test(`scheduled ${label} runs once with keyboard control and clear results in ${theme} mode`, { tag: jobId === 'portfolio-brief' ? [PR_SMOKE, PHONE_NIGHTLY] : [PHONE_NIGHTLY] }, async ({ page }, testInfo) => {
    await page.addInitScript(color => localStorage.setItem('noticeos:theme', color), theme);
    const now = Date.parse(JOURNEY_NOW);
    const runtime = { updatedAt: JOURNEY_NOW, error: null, manualJobs: [jobId],
      jobs: [{ id: jobId, cron: job.cron, enabled: true, nextRun: new Date(now + 86_400_000).toISOString() }] };
    let payload: WorkflowsPayload = { overrides: null, runtime, runtimeFresh: true, observationsFresh: true,
      generatedAt: JOURNEY_NOW, historyAvailable: true, ...buildWorkflowHistory([], [], [], now) };
    let attempts = 0;
    let finish!: () => void;
    const completion = new Promise<void>(resolve => { finish = resolve; });
    await page.route('**/api/workflows*', async route => {
      if (route.request().method() !== 'POST') { await route.fulfill({ json: payload }); return; }
      expect(route.request().postDataJSON()).toEqual({ id: jobId });
      attempts++;
      if (attempts === 1) { await route.fulfill({ status: 409, json: { error: 'job_busy' } }); return; }
      await completion;
      const startedAt = JOURNEY_NOW;
      const finishedAt = new Date(now + 1_000).toISOString();
      const trace: WorkflowRun = { id: `${jobId}@manual/${startedAt}`, workflowId: jobId, definitionVersion: 1,
        startedAt, finishedAt, state: 'succeeded', trigger: { kind: 'manual' }, steps: [
          { id: 'execute', attempt: 1, startedAt, finishedAt, state: 'succeeded' },
          { id: 'record', attempt: 1, startedAt: finishedAt, finishedAt, state: 'succeeded' },
        ] };
      payload = { ...payload, ...buildWorkflowHistory([{ job: jobRunName(job), at: startedAt, outcome: 'ran', ms: 1_000, trigger: 'manual' }], [trace], [], now, trace.id) };
      await route.fulfill({ json: { job: jobId, outcome: 'ran' } });
    });
    try {
      await page.goto(`/health/operations/${jobId}`);
      const run = page.getByRole('button', { name: `Run ${label} now` });
      await expect(run).toBeEnabled();
      await keyboardFocus(page, run);
      await page.keyboard.press('Enter');
      await expect(page.getByRole('alert')).toHaveText('This job is already running.');
      await expect(run).toBeEnabled();
      await keyboardFocus(page, run);
      await page.keyboard.press('Enter');
      await expect(run).toBeDisabled();
      await expect(page.getByText('Running…', { exact: true })).toBeVisible();
      await page.keyboard.press('Enter');
      expect(attempts).toBe(2);
      await page.screenshot({ path: testInfo.outputPath(`local-job-pending-${theme}.png`), fullPage: true });
      await assertNoPageOverflow(page);
      finish();
      if (jobId === 'backup') await page.getByText('Execution details', { exact: true }).click();
      const picker = page.getByRole('combobox', { name: 'Run', exact: true });
      await expect(picker).toHaveValue(`${jobId}@manual/${JOURNEY_NOW}`);
      await expect(picker.locator('option:checked')).toContainText('Manual');
      await expect(run).toBeEnabled();
      await assertNoPageOverflow(page);
      await page.screenshot({ path: testInfo.outputPath(`local-job-complete-${theme}.png`), fullPage: true });
    } finally { finish(); }
  });
}

test('Wall hourly activity compares last week, shows pace and refreshes without layout shifts', async ({ page }) => {
  await page.clock.install({ time: new Date(WALL_FIXTURE_NOW) });
  await wallScene(page, 'six');
  const realtime = wallFixtureRealtime(20, 'six');
  const date = WALL_FIXTURE_NOW.slice(0, 10);
  const start = Date.parse(`${date}T00:00:00Z`);
  const minute = Math.floor((Date.parse(WALL_FIXTURE_NOW) - start) / 60_000);
  const payload = { ...realtime, assets: realtime.assets.map(asset => asset.status !== 'success' ? asset : ({ ...asset,
    observedAt: WALL_FIXTURE_NOW, timeZone: 'UTC', hourlyActiveUsers: null, hourlyErrorCode: 'ga4_realtime_history', realtimeDay: {
      date, timeZone: 'UTC', startAt: new Date(start).toISOString(), endAt: new Date(start + 86_400_000).toISOString(),
      minutes: Array.from({ length: 1440 }, (_, index) => index < minute ? 3 + index % 9 : null),
      sameDayLastWeek: Array.from({ length: 1440 }, (_, index) => 2 + index % 7),
    },
  })) };
  let requests = 0;
  let complete: (() => Promise<void>) | undefined;
  await page.route('**/api/ga4/realtime', async route => {
    requests += 1;
    if (requests === 1) return route.fulfill({ json: payload });
    await new Promise<void>(resolve => {
      complete = async () => { await route.fulfill({ json: payload }); resolve(); };
    });
  });
  await page.goto('/wall');
  const asset = payload.assets.find(reading => reading.status === 'success')!.asset;
  const live = page.locator(`[data-site-row="${asset}"] [data-live]`);
  await expect(live.locator('[data-live-count]')).toBeVisible();
  await expect(page.locator('[data-realtime-today]').first()).toBeVisible();
  await expect(page.locator('[data-realtime-prior]').first()).toBeVisible();
  await expect(page.locator('[data-site-today]').first()).toContainText('%');
  await expect(page.locator('[data-site-today]').first().locator('xpath=ancestor::*[contains(concat(" ", normalize-space(@class), " "), " wall-metric ")][1]').locator('.wall-site-axis')).toContainText('avg users/min');
  await page.evaluate(() => document.fonts.ready);
  await page.clock.runFor(3_000);
  await expect(page.locator("#boot-splash")).toHaveCount(0);
  await test.info().attach("wall-hourly-comparison", { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
  const before = await live.locator('[data-live-count]').boundingBox();
  const label = await live.locator('[data-live-recent-count]').textContent();
  const number = await live.locator('[data-live-count]').textContent();
  try {
    await page.clock.fastForward(30_000);
    await expect.poll(() => requests).toBe(2);
    await expect(live.locator('[data-live-age]')).toHaveCount(0);
    await expect(live.locator('[data-live-count]')).toHaveText(number!);
    await expect(live.locator('[data-live-recent-count]')).toHaveText(label!);
    expect(await live.locator('[data-live-count]').boundingBox()).toEqual(before);
  } finally { if (complete) await complete(); }
  await expect(live.locator('[data-live-age]')).toHaveCount(0);
  expect(await live.locator('[data-live-count]').boundingBox()).toEqual(before);
});

test("an asset bookmark opens its selected report with legacy workspace preferences", { tag: [PR_SMOKE, PHONE_NIGHTLY] }, async ({ page }) => {
  await addAssetByApi(page);
  await wallScene(page, "six", { layout: WALL_PRESETS.product, view: "reliability" });
  await page.goto(`/assets/${JOURNEY_ASSET}/search`);
  const tabs = page.locator('main [role="tablist"]').first();
  await expect(tabs.getByRole("tab", { name: "Search", exact: true })).toHaveAttribute("aria-selected", "true");
  await tabs.getByRole("tab", { name: "Growth", exact: true }).click();
  await expect(page).toHaveURL(new RegExp("/growth$"));
  await expect(tabs.getByRole("tab", { name: "Growth", exact: true })).toHaveAttribute("aria-selected", "true");
  // This product has no journey: the section is out of the tab bar until its address opens it.
  await expect(tabs.getByRole("tab", { name: "Journeys", exact: true })).toHaveCount(0);
  await page.goto(`/assets/${JOURNEY_ASSET}/journeys`);
  await expect(tabs.getByRole("tab", { name: "Journeys", exact: true })).toHaveAttribute("aria-selected", "true");
  await assertNoPageOverflow(page);
});


test("Settings stays within reach while the portfolio navigation scrolls", { tag: PR_SMOKE }, async ({ page }, info) => {
  await wallScene(page, "six", { layout: WALL_PRESETS.product });
  await page.goto("/integrations");
  await page.setViewportSize({ width: info.project.name === "mobile" ? 390 : 1200, height: 560 });
  const opener = page.getByRole("button", { name: "Open navigation" });
  if (info.project.name === "mobile") {
    await opener.click();
    const dialog = page.getByRole("dialog", { name: "Navigation" });
    await expect(dialog.getByRole("button", { name: "Close", exact: true })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("link").first()).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(dialog.getByRole("button", { name: "Close", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(opener).toBeFocused();
    await opener.click();
    await dialog.getByRole("button", { name: /Search/ }).click();
    await expect(page.getByRole("dialog", { name: "Search pages and products" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(opener).toBeFocused();
    await opener.click();
  } else {
    const search = page.locator("[data-app-sidebar]").getByRole("button", { name: /^Search/u });
    await keyboardActivate(page, search);
    await expect(page.getByRole("dialog", { name: "Search pages and products" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(search).toBeFocused();
  }
  const main = page.getByRole("navigation", { name: "Main", exact: true });
  await expect(main.getByRole("link", { name: "Integrations" })).toHaveAttribute("aria-current", "page");
  const expand = main.getByRole("button", { name: "Expand the product list" });
  if (await expand.isVisible()) await expand.click();
  const settings = page.getByRole("navigation", { name: "Workspace", exact: true }).getByRole("link", { name: "Settings" });
  const position = await settings.boundingBox();
  await main.evaluate(nav => { nav.scrollTop = nav.scrollHeight; });
  await expect(settings).toBeInViewport({ ratio: 1 });
  expect(await settings.boundingBox()).toEqual(position);
  await settings.click();
  await expect(page).toHaveURL(/\/settings$/);
  if (info.project.name === "mobile") {
    await expect(page.getByRole("dialog", { name: "Navigation" })).toHaveCount(0);
    await opener.click();
  }
  await expect(settings).toHaveAttribute("aria-current", "page");
  await expect(main.getByRole("link", { name: "Integrations" })).not.toHaveAttribute("aria-current", "page");
});

test("keyboard navigation keeps focus on the new Portfolio tab", desktopOnly("keyboard focus is the same across viewport widths", PR_SMOKE), async ({ page }) => {
  await page.goto("/assets");
  const portfolio = page.getByRole("tablist", { name: "Portfolio", exact: true });
  const assets = portfolio.getByRole("tab", { name: "Products", exact: true });
  const money = portfolio.getByRole("tab", { name: "Money", exact: true });
  await assets.focus();
  await page.keyboard.press("ArrowRight");
  await expect(money).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(money).toHaveAttribute("aria-selected", "true");
  await expect(money).toBeFocused();

  await page.keyboard.press("ArrowLeft");
  await expect(assets).toBeFocused();
  await page.keyboard.press("Space");
  await expect(assets).toHaveAttribute("aria-selected", "true");
  await expect(assets).toBeFocused();
  await page.goBack();
  await expect(money).toHaveAttribute("aria-selected", "true");
  await expect(money).not.toBeFocused();
});

test("the desktop sidebar remembers its width and the phone drawer keeps full labels", desktopOnly("the same saved desktop choice is checked at phone and desktop widths", PR_SMOKE), async ({ page }) => {
  await wallScene(page, "six", { layout: WALL_PRESETS.product });
  await page.setViewportSize({ width: 1200, height: 720 });
  await page.goto("/integrations");
  const sidebar = page.locator("[data-app-sidebar]").first();
  const collapse = sidebar.getByRole("button", { name: "Collapse sidebar" });
  const expand = sidebar.getByRole("button", { name: "Expand sidebar" });
  const portfolio = sidebar.getByRole("link", { name: "Portfolio", exact: true });
  const settings = sidebar.getByRole("link", { name: "Settings", exact: true });
  const full = await sidebar.boundingBox();
  await expect(sidebar.locator("[data-nav-asset]").first()).toBeVisible();
  await collapse.focus();
  await page.keyboard.press("Enter");
  await expect(expand).toBeFocused();
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  expect((await sidebar.boundingBox())!.width).toBeLessThan(full!.width);
  await expect(sidebar.locator("[data-nav-asset]")).toHaveCount(0);
  await settings.focus();
  await expect(settings.locator("[data-sidebar-label]")).toHaveCSS("opacity", "1");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/settings$/);
  await page.reload();
  await expect(expand).toBeVisible();
  await expect(settings).toHaveAttribute("aria-current", "page");
  await portfolio.hover();
  await expect(portfolio.locator("[data-sidebar-label]")).toHaveCSS("opacity", "1");
  await page.setViewportSize({ width: 390, height: 720 });
  await page.getByRole("button", { name: "Open navigation" }).click();
  const drawer = page.getByRole("dialog", { name: "Navigation" });
  await expect(drawer.getByRole("link", { name: "Settings" })).toHaveAttribute("aria-current", "page");
  await expect(drawer.locator("[data-sidebar-compact]")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1200, height: 720 });
  await expand.click();
  await expect(collapse).toBeFocused();
  await expect(sidebar.locator("[data-nav-asset]").first()).toBeVisible();
  expect((await sidebar.boundingBox())!.width).toBe(full!.width);
  await page.reload();
  await expect(collapse).toBeVisible();
});
