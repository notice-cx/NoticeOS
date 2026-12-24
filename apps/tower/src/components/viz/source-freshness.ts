import { shiftLabel, type SeriesPointOrGap } from "@shared/surface";
import type { SeriesPoint } from "@shared/wall";

/** Recorded days a daily age needs before it is drawn as a line. */
export const MIN_HISTORY_POINTS = 3;
const HISTORY_DAYS = 28;

type Recorded = readonly { source: string; points: readonly SeriesPoint[] }[];

/**
 * The days every freshness chart on the page covers, oldest first: from the
 * first recorded day to the newest, at most four weeks. Only when yesterday
 * has no record either does the axis run on to today, so a stopped recorder
 * shows as missing days while a day that has just begun does not.
 */
export function freshnessDays(sources: Recorded, today: string): string[] {
  const recorded = sources.flatMap((source) => source.points.map((point) => point.t)).sort();
  const newest = recorded.at(-1);
  if (newest === undefined) return [];
  const end = newest < shiftLabel(today, -1) ? today : newest;
  const earliest = shiftLabel(end, 1 - HISTORY_DAYS);
  const days: string[] = [];
  for (let day = recorded[0]! > earliest ? recorded[0]! : earliest; day <= end; day = shiftLabel(day, 1)) days.push(day);
  return days;
}

export interface SourceFreshnessRow {
  id: string;
  /** What the chart prints. */
  name: string;
  /** The full name, on hover and to screen readers. */
  label: string;
  /** When the newest dated evidence the source holds now is from; null when
   * it holds none. */
  at: string | null;
  /** Hours since the newest evidence, one entry per day of the axis. A day
   * with no recorded age is null, whatever the days around it hold. */
  points: SeriesPointOrGap[];
  /** How many of those days have an age. */
  recorded: number;
}

export function sourceFreshnessRow(
  source: Pick<SourceFreshnessRow, "id" | "name" | "label" | "at">,
  sources: Recorded,
  days: readonly string[],
): SourceFreshnessRow {
  const ages = new Map(sources.find((one) => one.source === source.id)?.points.map((point) => [point.t, point.v]));
  const points = days.map((t) => ({ t, v: ages.get(t) ?? null }));
  return { ...source, points, recorded: points.filter((point) => point.v !== null).length };
}

export function hasFreshnessChart(row: SourceFreshnessRow): boolean {
  return row.recorded >= MIN_HISTORY_POINTS;
}
