import { DEFAULT_WALL_LAYOUT } from "../shared/wall-layout";
import { expect, test } from "./journey-test";
import { PR_SMOKE } from "./fixtures";
import { openWall, wallScene } from "./wall-scene";

test("TV Wall renders without overflow or console errors", { tag: PR_SMOKE }, async ({ page }, testInfo) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (error) => {
    pageErrors.push(error.message);
  });

  await wallScene(page, "three", {
    layout: {
      ...DEFAULT_WALL_LAYOUT,
      weather: { enabled: false, unit: "fahrenheit", location: { mode: "automatic" } },
    },
  });
  if (testInfo.project.name === "mobile") {
    await page.goto("/wall");
    await expect(page.locator(".wall-root")).toBeAttached();
  } else {
    await openWall(page, [1920, 1080]);
  }

  await expect(page.locator("[data-site-row]")).toHaveCount(3);
  await expect(page.locator("#boot-splash")).toHaveCount(0);

  const layout = await page.locator(".wall-root").getAttribute("data-wall-layout");
  expect(layout).toBe(testInfo.project.name === "mobile" ? "stack" : "tv");

  const overflow = await page.evaluate(() => {
    const doc = document.documentElement;
    const root = document.querySelector<HTMLElement>(".wall-root");
    return {
      docHorizontal: doc.scrollWidth - doc.clientWidth,
      docVertical: doc.scrollHeight - doc.clientHeight,
      rootHorizontal: root ? root.scrollWidth - root.clientWidth : 0,
      rootVertical: root ? root.scrollHeight - root.clientHeight : 0,
    };
  });

  expect(overflow.docHorizontal).toBeLessThanOrEqual(1);
  expect(overflow.rootHorizontal).toBeLessThanOrEqual(1);
  if (testInfo.project.name !== "mobile") {
    expect(overflow.docVertical).toBeLessThanOrEqual(1);
    expect(overflow.rootVertical).toBeLessThanOrEqual(1);
  }

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
