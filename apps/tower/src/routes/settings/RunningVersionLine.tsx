import { useRunningVersion } from "@/hooks/useRunningVersion";
import { NO_KNOWN_VERSION, runningSinceText, versionName } from "@/lib/running-version";
import { cn } from "@/lib/utils";

/** The one place in the app that names the running version. */
export function RunningVersionLine({ timeZone, className }: { timeZone: string | undefined; className?: string }) {
  const { data, isError } = useRunningVersion();
  // Dates are the workspace's own, so they wait for its time zone.
  if (timeZone === undefined || (!data && !isError)) return null;
  const version = data?.version ?? null;
  return (
    <div className={cn("flex flex-col gap-1 text-xs text-muted-foreground tabular-nums", className)} data-running-version>
      {!data ? <p>Couldn’t read the version</p> : version === null ? <p>{NO_KNOWN_VERSION}</p> : (
        <p>Version <span className="whitespace-nowrap">{versionName(version, timeZone)}</span>{version.modified ? " with local changes" : null}</p>
      )}
      {version?.since ? (
        <p>Running here since <time dateTime={version.since} className="whitespace-nowrap">{runningSinceText(version.since, timeZone)}</time></p>
      ) : null}
    </div>
  );
}
