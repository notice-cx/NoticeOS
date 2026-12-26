import type { Ga4RealtimeAsset } from "@noticeos/contract";
import { GA4_PULSE_RECENT_MINUTES } from "@noticeos/contract/ga4-realtime";
import { Activity, ClockAlert } from "lucide-react";
import { useState } from "react";
import { ageMs, formatAge } from "@shared/freshness";
import { liveTrafficCardIssue, liveTrafficIsRecent } from "@shared/live-traffic-health";
import { isUnusedSource, NO_READS, sourceReadings, type ConnectionReads } from "@shared/connection-status";
import type { AssetCard } from "@shared/wall";
import { MomentumMetric } from "@/components/wall/MetricWidgets";
import { formatInt } from "@/lib/format";
import { useTweenedNumber } from "@/lib/use-tweened-number";

// A site's live users on the Wall: the last 30 minutes' count, counting to each
// new reading, over a bar for each minute, with "19 · 5 min" for its bright end.
//
// Honest in every state, never a zero it did not read:
//   fresh     the reading as it is;
//   stale     older than three minutes (`liveTrafficCardIssue`): the figures
//             and the bars drop to neutral ink beside a clock and the age;
//   failed    keep the last good numbers and bars; show age only once the
//             retained observation is older than three minutes;
//   none      no GA4 on the site, or no reading yet: a dash.

type Reading = Extract<Ga4RealtimeAsset, { status: "success" }>;

/**
 * The reading to draw: the snapshot when it is one, otherwise the last one this
 * cell drew. The Wall's poll replaces a refused site's reading with its error,
 * and "a failed read keeps the last bars" is the cell's to remember.
 */
function useLastGoodReading(snapshot: Ga4RealtimeAsset | undefined): Reading | undefined {
  const current = snapshot?.status === "success" ? snapshot : undefined;
  const [kept, setKept] = useState<Reading | undefined>(current);
  // The documented render-time update ("storing information from previous
  // renders"): no effect, so the kept reading is never a frame behind.
  if (current && current !== kept) setKept(current);
  return current ?? kept;
}

export interface LiveUsersProps {
  asset: AssetCard;
  snapshot: Ga4RealtimeAsset | undefined;
  reconnecting: boolean;
  nowMs: number;
  connections?: ConnectionReads;
}

export function LiveUsers({ asset, snapshot, reconnecting, nowMs, connections = NO_READS }: LiveUsersProps) {
  const collects = sourceReadings(asset.id, asset.dataSources, connections, nowMs).some(
    (source) => source.id === "ga4" && !isUnusedSource(source.kind),
  );
  const kept = useLastGoodReading(snapshot);
  const shown = collects ? kept : undefined;
  if (!shown) return <div data-live="none"><MomentumMetric title="Momentum" icon={Activity} context="30 min" value={null} bars={[]} startLabel="30m ago" endLabel="now" /></div>;
  const issue = liveTrafficCardIssue(snapshot, reconnecting, nowMs);
  // Polling, an in-progress response and a transient failure keep the last
  // usable figures in place. Only genuinely old evidence changes the display.
  const dimmed = !liveTrafficIsRecent(shown.observedAt, nowMs);
  // The bright end's own count — or, when the reading is old, how old, since
  // its last five minutes no longer are.
  const end = dimmed ? (
    <span className="ml-auto inline-flex items-center gap-1 self-center text-wall-micro text-muted-foreground tabular-nums" data-live-age>
      <ClockAlert className="size-4 shrink-0 text-warn" aria-label={issue ?? "Reading out of date"} role="img" />
      {formatAge(ageMs(nowMs, shown.observedAt))}
    </span>
  ) : <RecentCount value={shown.activeUsers5m} />;
  return <div data-live={snapshot?.status !== "success" ? "failed" : issue ? "stale" : "fresh"} title={issue ?? undefined}>
    <MomentumMetric title="Momentum" icon={Activity} context="30 min"
      value={<LiveCount value={shown.activeUsers30m} dimmed={dimmed} />}
      recent={{ value: end, label: "" }}
      bars={shown.activeUsersByMinute ?? []} highlightLast={dimmed ? 0 : GA4_PULSE_RECENT_MINUTES} tone={dimmed ? "neutral" : "traffic"}
      startLabel="30m ago" endLabel={dimmed ? "last read" : "now"} />
  </div>;
}

/** " · " in thin spaces: a figure's unit sits close to it in a narrow tile. */
const DOT = " · ";

/** The 30-minute figure, counting to a new reading. */
function LiveCount({ value, dimmed }: { value: number; dimmed: boolean }) {
  const reading = Math.max(0, Math.round(value));
  const shown = useTweenedNumber(reading);
  return (
    <output
      aria-label={`Live users: ${formatInt(reading)}`}
      aria-live="polite"
      aria-atomic="true"
      className={`wall-metric-value font-semibold leading-tight tracking-tight tabular-nums ${dimmed ? "text-muted-foreground" : "text-foreground"}`}
      data-live-count
      data-value={reading}
    >
      {formatInt(shown)}
    </output>
  );
}

/** "19 · 5 min": the bright end's own count, in the bars' ink. */
function RecentCount({ value }: { value: number }) {
  const reading = Math.max(0, Math.round(value));
  const shown = useTweenedNumber(reading);
  return (
    <span className="ml-auto text-wall-micro tabular-nums" data-live-recent-count data-value={reading}>
      <span className="font-semibold text-traffic">{formatInt(shown)}</span>
      <span className="text-muted-foreground">{`${DOT}5 min`}</span>
    </span>
  );
}
