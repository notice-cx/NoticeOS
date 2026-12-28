import type { RunningVersion } from "@shared/running-version";

export const NO_KNOWN_VERSION = "No known version";

/** "Dec 28, 2026 · 1a2b3c4": the version's date in the workspace's time zone, then its short commit. */
export function versionName(version: RunningVersion, timeZone?: string): string {
  const date = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "short", day: "numeric", timeZone })
    .format(new Date(version.committedAt));
  return `${date} · ${version.commit.slice(0, 7)}`;
}

/** The Wall's one line, in the words Settings uses. */
export function versionText(version: RunningVersion | null, timeZone?: string): string {
  if (version === null) return NO_KNOWN_VERSION;
  return `Version ${versionName(version, timeZone)}${version.modified ? " with local changes" : ""}`;
}

/** "Dec 28, 2026, 6:45 PM PST" in the workspace's time zone. */
export function runningSinceText(since: string, timeZone?: string): string {
  return new Intl.DateTimeFormat("en-US", {
    year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short", timeZone,
  }).format(new Date(since));
}
