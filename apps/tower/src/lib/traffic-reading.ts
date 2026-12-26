// Whether a traffic figure can be shown, on the rule a revenue total follows
// (`revenue-reading`): a source that failed, or skipped a day it has reported
// past, leaves a total unknown. An average is taken over the days there are,
// so it stands and says how many.
import { isRetired } from "@shared/asset-setup";
import type { SourceReading } from "@shared/connection-status";
import { unreadDays } from "@shared/revenue-coverage";
import type { SignalTrend } from "@shared/wall";
import { formatSeriesDate } from "@/lib/format";
import { faultText } from "@/lib/revenue-reading";
import { shortSourceName } from "@/lib/source-name";

export type TrafficLane = "ga4" | "gsc" | "bing-webmaster" | "posthog";
export type FailedTraffic = Partial<Record<TrafficLane, "failing" | "overdue">>;

export interface TrafficSource {
  lane: TrafficLane;
  trend: Pick<SignalTrend, "series" | "contextSeries" | "provisionalFrom" | "gapDates">;
  /** Its connection failed and its newest days are unread. */
  fault?: "failing" | "overdue";
  /** Whose source it is, where one figure adds several products. */
  product?: string;
}

export interface TrafficCoverage {
  /** The sources that leave a total unknown, in words; null when it stands. */
  fault: string | null;
  /** What a figure that stands covers: "through Dec 21", "27-day average". */
  note: string | null;
}

const DAY_MS = 86_400_000;

/** The sources whose connection failed long enough ago to have missed a day.
 * One that fails an hour after a full read has left nothing out yet, and
 * nothing reads the sources of an archived product. */
export function failedTraffic({ status }: { status: string }, readings: readonly Pick<SourceReading, "id" | "kind" | "site">[], nowMs: number): FailedTraffic {
  if (isRetired(status)) return {};
  return Object.fromEntries(readings.flatMap(({ id, kind, site }) => {
    if (kind !== "failing" && kind !== "overdue") return [];
    const read = site?.lastSuccessAt ?? null;
    return read !== null && nowMs - Date.parse(read) < DAY_MS ? [] : [[id, kind]];
  }));
}

/** What a window of daily figures, ending on the newest finished day any of
 * the sources has, is made of. */
export function trafficCoverage(sources: readonly TrafficSource[], { start, end }: { start: string; end: string }, kind: "sum" | "mean"): TrafficCoverage {
  const faults: string[] = [];
  const behind: string[] = [];
  const firsts: string[] = [];
  const reported = new Set<string>();
  for (const { lane, trend, fault, product } of sources) {
    const drawn = [...(trend.contextSeries ?? []), ...trend.series].map((point) => point.t)
      .filter((day) => day <= end && (trend.provisionalFrom === null || day < trend.provisionalFrom)).sort();
    for (const day of drawn) if (day >= start) reported.add(day);
    // A day moved to another clock can stand in for one never reported.
    const days = drawn.filter((day) => !trend.gapDates?.includes(day));
    const first = days[0];
    if (first === undefined) continue;
    const latest = days.at(-1)!;
    firsts.push(first);
    // Bing leaves out a day with nothing in it; the others state a zero.
    const everyDay = lane !== "bing-webmaster";
    const unread = unreadDays({ everyDay, since: first, days, latest }, start, end);
    const gaps = unread?.gaps ?? [];
    if (gaps.length > 0 || fault) {
      const words = faultText({ fault: gaps.length > 0 ? "missing" : fault!, name: shortSourceName(lane, lane), gaps, through: latest });
      faults.push(product ? `${product} · ${words}` : words);
    }
    if (unread?.late && (everyDay || fault)) behind.push(latest);
  }
  const since = firsts.sort()[0];
  const through = behind.sort()[0];
  if (kind === "mean") {
    const length = Math.round((Date.parse(end) - Date.parse(start)) / DAY_MS) + 1;
    return { fault: null, note: reported.size > 0 && reported.size < length ? `${reported.size}-day average` : null };
  }
  if (faults.length > 0) return { fault: faults.join(" · "), note: null };
  return {
    fault: null,
    note: [since && since > start && `since ${formatSeriesDate(since)}`, through && `through ${formatSeriesDate(through)}`]
      .filter(Boolean).join(" · ") || null,
  };
}
