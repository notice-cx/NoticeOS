import type { Page, TestInfo } from "@playwright/test";

/** Check the rendered surface, including frames supplied by brand CSS.
 * Inspect children independently inside a valid selection group. */
export function sectionFrames(root: HTMLElement) {
  const sections = [
    "section", "article", "details", "fieldset", "ul", "ol", "[role=region]",
    "[data-stat]", "[data-kpi]", "[data-measure]", "[data-task-side]", "[data-group]",
    "[data-project-overview] section > div", "[data-selection-group]",
    "div:has(> :is(h2,h3,header,ul,ol,table))", "div:has(> div > :is(h2,h3))",
  ];
  const issues: string[] = [];
  for (const el of root.querySelectorAll<HTMLElement>(sections.join(","))) {
    if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) || !el.offsetWidth || !el.offsetHeight) continue;
    if (el.closest("button,a,[role=button],[role=dialog],[role=menu],[role=tooltip],[data-wall-preview],[data-wall-screen]")) continue;
    const style = getComputedStyle(el);
    const border = [style.borderTopWidth, style.borderBottomWidth, style.borderLeftWidth, style.borderRightWidth]
      .every(width => parseFloat(width) > 0);
    const paint = style.backgroundColor !== "rgba(0, 0, 0, 0)" || style.backgroundImage !== "none" || style.boxShadow !== "none";
    if (!border && !(paint && parseFloat(style.borderTopLeftRadius) > 0)) continue;
    if (el.hasAttribute("data-selection-group") &&
        el.querySelector("select, [aria-pressed=true], [aria-checked=true], [role=combobox]")) continue;
    const label = el.getAttribute("aria-label") || el.querySelector("h2,h3,summary")?.textContent || el.innerText;
    issues.push(el.localName + " · " + (label.trim().replace(/\s+/g, " ").slice(0, 70) || el.className));
  }
  return issues;
}

/** Runs in the page. Measure rendered words, including those in nested links,
 * without treating a line break between two words as a broken name. */
export function deskIssues(scope: HTMLElement) {
  const issues = new Set<string>();
  const range = document.createRange();
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    const text = node.textContent ?? "";
    if (!text.trim() || !(el instanceof HTMLElement) || el.closest(".sr-only, script, style") || !el.checkVisibility()) continue;
    const css = getComputedStyle(el);
    // Responsive screen-reader labels stay in the document at a clipped 1px.
    if (css.position === "absolute" && el.clientWidth <= 1 && el.clientHeight <= 1 && css.overflow === "hidden") continue;
    const overflow = el.clientWidth && el.scrollWidth > el.clientWidth + 1;
    const clamped = css.webkitLineClamp !== "none" && el.scrollHeight > el.clientHeight + 1;
    if (overflow || clamped) issues.add(`text overflow: ${text.trim().slice(0, 60)}`);

    // Names, labels and counts can wrap inside an otherwise well-fitting box.
    const tops = new Set<number>();
    const words = [...text.matchAll(/[\p{L}\p{N}]+/gu)];
    for (const word of words) {
      range.setStart(node, word.index);
      range.setEnd(node, word.index + word[0].length);
      const rects = Array.from(range.getClientRects()).filter(box => box.width > 0);
      const top = rects[0]?.top;
      if (top === undefined) continue;
      tops.add(Math.round(top));
      if (rects.some(box => Math.abs(box.top - top) > 1)) issues.add(`split word: ${word[0]}`);
    }
    if (words.length > 1 && tops.size === words.length &&
        el.matches("dt, dd, h2.text-sm, [data-kpi] .text-sm.font-semibold, [data-kpi] .tabular-nums")) {
      issues.add(`stacked label: ${text.trim()}`);
    }
  }

  for (const metric of scope.querySelectorAll<HTMLElement>("[data-kpi]")) {
    if (!metric.checkVisibility()) continue;
    const chart = document.getElementById(metric.getAttribute("aria-details") ?? "");
    const detail = metric.querySelector("[data-spark], [data-tone][aria-label]");
    const explained = metric.dataset.series === "unavailable" && metric.dataset.seriesReason?.trim();
    if (!detail?.checkVisibility() && !chart?.checkVisibility() && !explained) {
      issues.add(`missing comparison: ${metric.dataset.kpi}`);
    }
  }
  return [...issues];
}

export async function attachDeskSheet(page: Page, info: TestInfo, width: number, shots: {route: string; src: string}[]) {
  // Draw offscreen so the sheet cannot change the layout under test.
  const png = await page.evaluate(async ({ shots, width }) => {
    const columns = width < 500 ? 5 : 3;
    const w = Math.min(640, width);
    const h = Math.round(w * (width === 390 ? 844 : 900) / width);
    const canvas = document.createElement("canvas");
    canvas.width = columns * (w + 8);
    canvas.height = Math.ceil(shots.length / columns) * (h + 36);
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#eef0f4";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#14161a";
    ctx.font = "bold 16px system-ui";
    for (const [i, shot] of shots.entries()) {
      const img = new Image();
      img.src = shot.src;
      await img.decode();
      const x = (i % columns) * (w + 8) + 4;
      const y = Math.floor(i / columns) * (h + 36);
      ctx.fillText(shot.route, x + 4, y + 23);
      ctx.drawImage(img, x, y + 32, w, h);
    }
    return canvas.toDataURL().split(",")[1]!;
  }, {shots, width});
  await info.attach(`desk-${width}`, {body: Buffer.from(png, "base64"), contentType: "image/png"});
}
