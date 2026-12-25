// @vitest-environment node
// The Notice identity: the app wears the Notice mark, a Notice wordmark in
// Stack Sans Notch and the website's blue, and the blue is a brand colour
// only. It may mark an action, a selection or focus, never a severity, a
// state or a data series.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { block, distance, simulate, themeColours } from "./palette";

const root = path.resolve(import.meta.dirname, "..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");
const png = (file: string) => {
  const bytes = readFileSync(path.join(root, file));
  expect([...bytes.subarray(0, 8)], `${file} is a PNG`).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
};
describe("the Notice favicon set", () => {
  const html = read("index.html");

  it("serves the website's icons: the dark N for light tab bars, the white N for dark ones", () => {
    expect(html).toContain('<link rel="icon" type="image/png" sizes="32x32" href="/brand/notice-icon-32.png" />');
    expect(html).toContain(
      '<link rel="icon" type="image/png" sizes="32x32" href="/brand/notice-icon-32-dark.png" media="(prefers-color-scheme: dark)" />',
    );
    expect(html).toContain(
      '<link rel="icon" type="image/png" sizes="16x16" href="/brand/notice-icon-16-dark.png" media="(prefers-color-scheme: dark)" />',
    );
    expect(html).toContain('<link rel="apple-touch-icon" href="/brand/notice-icon-180.png" />');
    expect(png("public/brand/notice-icon-32.png")).toEqual({ width: 32, height: 32 });
    expect(png("public/brand/notice-icon-32-dark.png")).toEqual({ width: 32, height: 32 });
    expect(png("public/brand/notice-icon-16-dark.png")).toEqual({ width: 16, height: 16 });
    expect(png("public/brand/notice-icon-180.png")).toEqual({ width: 180, height: 180 });
  });
});

interface FontFace { family: string; file: string; ranges: [number, number][] }
function fontFaces(): FontFace[] {
  return [...read("public/brand/notice.css").matchAll(/@font-face \{([^}]+)\}/g)].map(([, face]) => ({
    family: /font-family: "?([^";]+)"?;/.exec(face!)![1]!,
    file: /url\("([^"]+)"\)/.exec(face!)![1]!,
    ranges: [.../unicode-range: ([^;]+);/.exec(face!)![1]!.matchAll(/U\+([0-9A-F]+)(?:-([0-9A-F]+))?/g)]
      .map(([, from, to]) => [parseInt(from!, 16), parseInt(to ?? from!, 16)]),
  }));
}
const covers = (face: FontFace, point: number) => face.ranges.some(([from, to]) => point >= from && point <= to);

describe("the wordmark's typeface", () => {
  it("ships Stack Sans Notch with its SIL Open Font License, served by the app itself", () => {
    expect(existsSync(path.join(root, "public/fonts/StackSansNotch-Variable.woff2"))).toBe(true);
    expect(read("public/fonts/StackSansNotch-LICENSE.txt")).toMatch(/SIL Open Font License, Version 1\.1/);
    // No font CDN: every file the brand stylesheet loads is the app's own, and
    // the wordmark's letters are in the stylesheet itself.
    const files = fontFaces().map((face) => face.file);
    expect(files.filter((file) => !file.startsWith("data:font/woff2;base64,"))).toEqual([
      "../fonts/InterVariable-latin.woff2",
      "../fonts/InterVariable.woff2",
      "../fonts/StackSansNotch-Variable.woff2",
    ]);
    const inline = fontFaces().find((face) => face.family === "Stack Sans Notch" && face.file.startsWith("data:"))!;
    expect([...new Set("Notice")].every((letter) => covers(inline, letter.codePointAt(0)!))).toBe(true);
  });

  it("loads each character from one file, and ordinary text from the small Inter file the page preloads", () => {
    for (const family of ["Inter", "Stack Sans Notch"]) {
      const faces = fontFaces().filter((face) => face.family === family);
      for (let point = 0; point <= 0xffff; point += 1) {
        const files = faces.filter((face) => covers(face, point));
        if (files.length > 1) expect.fail(`${family} loads U+${point.toString(16)} from ${files.length} files`);
      }
    }
    const latin = fontFaces().find((face) => face.file.endsWith("InterVariable-latin.woff2"))!;
    expect([..."Aé–—’“”…€$%→←↑↓×÷≥≤≈·•✓ŁőČß"].filter((letter) => !covers(latin, letter.codePointAt(0)!))).toEqual([]);
    expect([...read("index.html").matchAll(/rel="preload"\s+href="([^"]+)"/g)].map((match) => match[1])).toEqual(["/fonts/InterVariable-latin.woff2"]);
  });
});

describe("the Notice blue is a brand colour, never a state", () => {
  const brand = read("public/brand/notice.css");
  const theme = read("src/index.css");
  const themes = [
    { name: "dark", brand: block(brand, /:root\s*\{([^}]+)\}/), app: block(theme, /\n:root\s*\{([^}]+)\}/) },
    { name: "light", brand: block(brand, /\.light,\s*:root\[data-theme="light"\]\s*\{([^}]+)\}/), app: block(theme, /\n\.light\s*\{([^}]+)\}/) },
  ];

  it("feeds actions, selection and focus only", () => {
    for (const t of themes) {
      expect(t.app.get("--primary"), t.name).toBe("var(--brand-accent)");
      expect(t.app.get("--accent-soft"), t.name).toBe("var(--brand-accent-soft)");
      expect(t.app.get("--accent-text"), t.name).toBe("var(--brand-accent-text)");
      expect(t.app.get("--ring"), t.name).toBe("var(--brand-accent)");
    }
  });

  it("recolours no severity, status or series token", () => {
    const BRAND_ROLES = new Set(["--primary", "--primary-foreground", "--primary-hover", "--accent-soft", "--accent-text", "--ring"]);
    for (const t of themes) {
      const leaks = [...t.app].filter(([name, value]) => !BRAND_ROLES.has(name) && /--brand-(?:blue|accent)/.test(value));
      expect(leaks, `${t.name}: tokens that borrow the brand blue`).toEqual([]);
      // The meaning-bearing tokens are all still defined, on their own values.
      for (const token of ["--error", "--warn", "--info", "--urgent", "--milestone", "--healthy", "--connected", "--trend-positive",
        "--trend-negative", "--pace-on", "--pace-behind", "--pace-far-behind", "--traffic", "--search-bing", "--financial-revenue",
        "--financial-cost"]) {
        expect(t.app.has(token), `${t.name}: ${token}`).toBe(true);
      }
    }
  });
});

describe("the Notice blue stays apart from every colour that carries meaning", () => {
  const resolve = themeColours();
  // The floors are the validator's: 8 normal-vision, and the colour-blind
  // floor of 6 that is legal only because every one of these states and
  // series carries its word or glyph beside the colour.
  const NAMED = ["--error", "--warn", "--info", "--pace-on", "--pace-behind", "--pace-far-behind", "--trend-positive", "--trend-negative",
    "--traffic", "--search-bing"];
  for (const mode of ["dark", "light"] as const) {
    it(`${mode}: at least 8 apart to the eye and 6 apart to colour-blind vision`, () => {
      const accent = resolve(mode, "--primary");
      const measured = NAMED.map((token) => {
        const other = resolve(mode, token);
        return {
          token,
          normal: Math.round(distance(accent, other) * 10) / 10,
          colourBlind: Math.round(Math.min(distance(simulate(accent, "protan"), simulate(other, "protan")),
            distance(simulate(accent, "deutan"), simulate(other, "deutan"))) * 10) / 10,
        };
      });
      expect(measured.filter((m) => m.normal < 8 || m.colourBlind < 6)).toEqual([]);
    });
  }
});
