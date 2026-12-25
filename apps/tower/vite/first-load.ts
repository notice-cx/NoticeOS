// How few files the desk's first page arrives in.
//
// Left alone, the bundler writes one file for every set of screens that share
// a module: over a hundred for Home, most under 1 KB, each its own request.
// `firstLoadGroups` writes the code Home loads as a few files instead, and
// `brandStylesInPage` writes the brand's two stylesheets into the page.
//
// Two rules keep the code small and safe. A group takes only modules Home itself
// loads, so another screen's code never rides along with it. And a shared
// module is placed by how many screens load it: whatever it imports is loaded
// by at least as many, so it sits in the same file or an earlier one, and no
// two files wait on each other at startup.

import { readFileSync } from "node:fs";
import path from "node:path";
import type { Plugin, Rolldown } from "vite";

type Splitting = Exclude<Rolldown.OutputOptions["codeSplitting"], boolean | undefined>;
type Group = NonNullable<Splitting["groups"]>[number];
type Graph = Pick<Rolldown.PluginContext, "getModuleInfo">;

/** The first page of every visit, and the sign-in screen's shared parts, so
 * that screen needs only this file and its own. */
const START = ["../index.html", "routes/SignInRoute.tsx"];
/** Every desk screen's frame, and the readers of the provider list and the
 * settings, small modules that would each be one more file to ask for. */
const SHELL = ["components/AppShell.tsx", "lib/integration-response.ts", "lib/critical-response.ts"];
const HOME = ["routes/HomeRoute.tsx"];

/** Home's shared modules in two files, by the least number of screens that load
 * a module of each: the many screens that use only the common ones do not
 * download the rest. */
const HOME_SHARES = [10, 2];

/** Every module these import, themselves included. */
function importsOf(files: readonly string[], graph: Graph): Set<string> {
  const seen = new Set<string>();
  const queue = [...files];
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    if (seen.has(id)) continue;
    seen.add(id);
    queue.push(...(graph.getModuleInfo(id)?.importedIds ?? []));
  }
  return seen;
}

export function firstLoadGroups(sourceDir: string): Group[] {
  /** A file for what these modules import, themselves included. */
  const group = (name: string, screens: readonly string[], priority: number, rest: Partial<Group> = {}): Group => {
    const files = screens.map((file) => path.join(sourceDir, file));
    let taken: Set<string> | null = null;
    return { ...rest, name: (id, graph) => ((taken ??= importsOf(files, graph)).has(id) ? name : null), debugName: name, priority };
  };
  return [
    // The sign-in screen itself stays the file its address fetches.
    group("start", START, 9, { test: (id) => !id.endsWith("/routes/SignInRoute.tsx") }),
    group("shell", SHELL, 8),
    ...HOME_SHARES.map((minShareCount, index) => group(`desk-${index + 1}`, HOME, 7 - index, { minShareCount })),
    // Every other icon, most under 300 bytes, as one file.
    { name: "icons", test: /lucide/u, priority: 1 },
  ];
}

const BRAND_STYLESHEET = /<link rel="stylesheet" href="\/brand\/([a-z-]+\.css)" \/>/gu;

/** The page with each brand stylesheet it links written in its place, so the
 * splash draws in the brand's colours from the page's own reply. A stylesheet
 * names its fonts from its own folder; the page's are from the root. */
export function withBrandStyles(html: string, read: (file: string) => string): string {
  return html.replace(BRAND_STYLESHEET, (_link, file: string) =>
    `<style data-brand="${file}">${read(file).replaceAll('url("../', 'url("/')}</style>`);
}

/** Built app only: source serving keeps the links, so an edit shows on reload. */
export function brandStylesInPage(brandDir: string): Plugin {
  return {
    name: "noticeos:brand-styles-in-page",
    apply: "build",
    transformIndexHtml: { order: "pre", handler: (html) => withBrandStyles(html, (file) => readFileSync(path.join(brandDir, file), "utf8")) },
  };
}
