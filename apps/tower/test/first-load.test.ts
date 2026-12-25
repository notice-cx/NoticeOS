// @vitest-environment node
// How Home's code is placed in files, and the brand styles in the page.
import path from "node:path";
import { describe, expect, it } from "vitest";
import { firstLoadGroups, withBrandStyles } from "../vite/first-load";

const SRC = "/app/src";
const at = (file: string) => path.join(SRC, file);

/** Each module and what it imports. */
const IMPORTS: Record<string, string[]> = {
  "../index.html": ["main.tsx"],
  "main.tsx": ["react.js"],
  "routes/SignInRoute.tsx": ["react.js", "form.tsx"],
  "components/AppShell.tsx": ["react.js", "nav.tsx"],
  "lib/integration-response.ts": ["schema.ts"],
  "routes/HomeRoute.tsx": ["nav.tsx", "chart.tsx", "react.js"],
  "chart.tsx": ["format.ts"],
  "routes/WallRoute.tsx": ["tv.tsx", "format.ts"],
};
const graph = { getModuleInfo: (id: string) => ({ importedIds: (IMPORTS[path.relative(SRC, id)] ?? []).map(at) }) };

/** The groups that take a module, in the order the bundler asks them. */
function filesFor(module: string): string[] {
  const id = at(module);
  return firstLoadGroups(SRC)
    .toSorted((a, b) => (b.priority ?? 0) - (a.priority ?? 0))
    .filter((group) => {
      const passes = group.test === undefined || (group.test instanceof RegExp ? group.test.test(id) : (group.test as (id: string) => boolean)(id));
      return passes && (typeof group.name === "function" ? group.name(id, graph as never) !== null : true);
    })
    .map((group) => (typeof group.name === "function" ? group.name(id, graph as never)! : group.name));
}

describe("firstLoadGroups", () => {
  it("puts what every visit needs in the start file, and the frame's code after it", () => {
    expect(filesFor("react.js")[0]).toBe("start");
    expect(filesFor("form.tsx")[0]).toBe("start");
    expect(filesFor("nav.tsx")[0]).toBe("shell");
    expect(filesFor("schema.ts")[0]).toBe("shell");
  });

  it("offers Home's own modules to its files by how many screens share them, the most shared first", () => {
    expect(filesFor("format.ts")).toEqual(["desk-1", "desk-2"]);
    const shares = firstLoadGroups(SRC).flatMap((group) => group.minShareCount ?? []);
    expect(shares).toEqual(shares.toSorted((a, b) => b - a));
  });

  it("leaves another screen's code, and the sign-in screen itself, out of Home's files", () => {
    expect(filesFor("tv.tsx")).toEqual([]);
    expect(filesFor("routes/SignInRoute.tsx")).toEqual([]);
  });
});

it("writes the brand's stylesheets into the page, with their fonts named from the root", () => {
  const page = withBrandStyles('<link rel="stylesheet" href="/brand/notice.css" />\n<link rel="stylesheet" href="/other.css" />',
    (file) => `/* ${file} */ @font-face { src: url("../fonts/a.woff2"), url("data:font/woff2;base64,AA=="); }`);
  expect(page).toBe('<style data-brand="notice.css">/* notice.css */ @font-face { src: url("/fonts/a.woff2"), url("data:font/woff2;base64,AA=="); }</style>\n'
    + '<link rel="stylesheet" href="/other.css" />');
});
