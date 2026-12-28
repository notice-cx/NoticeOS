import type { RunningVersion } from "@shared/running-version";

/** What an open page can say about the version. `updated` is a page older than
 * the server, which no longer answers it. `stopped` is a page that asks no more,
 * because something else answered for the server. */
export type RunningVersionState =
  | { kind: "waiting" }
  | { kind: "running"; version: RunningVersion | null }
  | { kind: "updated" }
  | { kind: "stopped" }
  | { kind: "unreadable" };

export const NO_KNOWN_VERSION = "No known version";
export const VERSION_UNREADABLE = "Couldn’t read the version";
/** The lead of the banner that shows at the same time (`AppUpdateNotice`). */
export const NOTICE_UPDATED = "Notice updated";

/** "Dec 28, 2026 · 1a2b3c4": the version's date in the workspace's time zone, then its short commit. */
export function versionName(version: RunningVersion, timeZone?: string): string {
  const date = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "short", day: "numeric", timeZone })
    .format(new Date(version.committedAt));
  return `${date} · ${version.commit.slice(0, 7)}`;
}

/** The Wall's one line, in the words Settings uses. Nothing until the first answer. */
export function versionText(state: RunningVersionState, timeZone?: string): string | undefined {
  if (state.kind === "waiting") return undefined;
  if (state.kind === "updated") return NOTICE_UPDATED;
  if (state.kind === "stopped" || state.kind === "unreadable") return VERSION_UNREADABLE;
  if (state.version === null) return NO_KNOWN_VERSION;
  return `Version ${versionName(state.version, timeZone)}${state.version.modified ? " with local changes" : ""}`;
}

/** "Dec 28, 2026, 6:45 PM PST" in the workspace's time zone. */
export function runningSinceText(since: string, timeZone?: string): string {
  return new Intl.DateTimeFormat("en-US", {
    year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short", timeZone,
  }).format(new Date(since));
}
