import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** Load the pages @notice-cx/ntasks-ui fetches only when one is opened, as a
 * browser that opened them before has. Await it at the top of a file that
 * shows the task pages: otherwise the first search for a page's words also
 * waits for its code to be read from disk, inside that search's time limit. */
export async function loadNtasksPages(): Promise<void> {
  const folder = path.dirname(createRequire(import.meta.url).resolve("@notice-cx/ntasks-ui"));
  const pages = new Set(readdirSync(folder).filter((file) => file.endsWith(".js"))
    .flatMap((file) => [...readFileSync(path.join(folder, file), "utf8").matchAll(/\bimport\("\.\/([^"]+\.js)"\)/g)].map((found) => found[1]!)));
  if (pages.size === 0) throw new Error(`No page loaded on demand was found in ${folder}: the package's build changed, so this must too.`);
  await Promise.all([...pages].map((file) => import(/* @vite-ignore */ pathToFileURL(path.join(folder, file)).href)));
}
