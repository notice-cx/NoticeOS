import { useRunningVersion } from "@/hooks/useRunningVersion";
import { NO_KNOWN_VERSION, NOTICE_UPDATED, VERSION_UNREADABLE, runningSinceText, versionName } from "@/lib/running-version";
import { cn } from "@/lib/utils";

/** The one place in the app that names the running version. */
export function RunningVersionLine({ timeZone, className }: { timeZone: string | undefined; className?: string }) {
  const state = useRunningVersion();
  // Dates are the workspace's own, so they wait for its time zone.
  if (timeZone === undefined || state.kind === "waiting") return null;
  const version = state.kind === "running" ? state.version : null;
  return (
    <div className={cn("flex flex-col gap-1 text-xs text-muted-foreground tabular-nums", className)} data-running-version>
      {state.kind === "updated" ? <p>{NOTICE_UPDATED}. Reload this page to see the new version.</p>
        : state.kind === "stopped" ? <p>{VERSION_UNREADABLE}. Reload this page to try again.</p>
        : state.kind === "unreadable" ? <p>{VERSION_UNREADABLE}</p>
        : version === null ? <p>{NO_KNOWN_VERSION}</p> : (
          <p>Version <span className="whitespace-nowrap">{versionName(version, timeZone)}</span>{version.modified ? " with local changes" : null}</p>
        )}
      {version?.since ? (
        <p>Running here since <time dateTime={version.since} className="whitespace-nowrap">{runningSinceText(version.since, timeZone)}</time></p>
      ) : null}
    </div>
  );
}
