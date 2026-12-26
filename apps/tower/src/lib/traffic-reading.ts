// Whether a traffic figure can be shown, on the rule a revenue total follows
// (`revenue-reading`): a source that failed, or skipped a day it has reported
// past, leaves a total unknown. An average is taken over the days there are,
// so it stands and says how many.
import { isRetired } from "@shared/asset-setup";
import { isUnusedSource, sourceReadings, type ConnectionReads, type SourceReading } from "@shared/connection-status";
import { unreadDays } from "@shared/revenue-coverage";
import { productCount } from "@shared/site-noun";
import { DEFAULT_RANGE_DAYS, shiftLabel } from "@shared/surface";
import { finishedDays, lastFourWeeks, reportedDays, type DailyTrend, type DayWindow } from "@shared/traffic-days";
import type { AssetCard } from "@shared/wall";
import { formatSeriesDate } from "@/lib/format";
import { faultsText, faultText, missingDays, type RevenueFault } from "@/lib/revenue-reading";
import { shortSourceName } from "@/lib/source-name";
import type { WallIssue } from "@/lib/wall-issues";

export type TrafficLane = "ga4" | "gsc" | "bing-webmaster" | "posthog";
/** Why a source reports no newer days: its connection failed and left them
 * unread, it failed within a day of a full read, or nothing reads it any more,
 * so it owes none. */
export type TrafficState = "failing" | "overdue" | "just-failed" | "unused";
interface TrafficRead {
  state?: TrafficState;
  /** Nothing shows the product was ever there to read. Until a day of it is
   * reported, a total owes this source nothing. */
  neverRead?: boolean;
}
export type TrafficStates = Partial<Record<TrafficLane, TrafficRead>>;

export interface TrafficSource extends TrafficRead {
  lane: TrafficLane;
  trend: DailyTrend;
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

/** The work that reads each source's daily figures. Realtime traffic and the
 * report archive succeed and fail beside it, and leave no day out. */
const DAILY_READ: Record<TrafficLane, string> = {
  ga4: "ga4-daily", gsc: "gsc-daily", "bing-webmaster": "bing-daily", posthog: "posthog-archive",
};

/** The sources that report no newer days. Nothing reads the sources of an
 * archived product. Bing is asked for every product, in its account or not, and
 * a refused connection fails the products it was never matched to. */
export function trafficStates({ status }: { status: string }, readings: readonly Pick<SourceReading, "id" | "kind" | "site">[], nowMs: number): TrafficStates {
  return Object.fromEntries(readings.flatMap(({ id, kind, site }): [string, TrafficRead][] => {
    if (!(id in DAILY_READ)) return [];
    if (isRetired(status) || isUnusedSource(kind)) return [[id, { state: "unused" }]];
    const daily = site?.works.filter((work) => work.capability === DAILY_READ[id as TrafficLane]) ?? [];
    const state = (["failing", "overdue"] as const).find((fault) => daily.length > 0 ? daily.some((work) => work.kind === fault) : kind === fault);
    if (!state) return [];
    const read = daily.length > 0 ? daily.flatMap((work) => work.lastSuccessAt ?? []).sort().at(-1) : site?.lastSuccessAt;
    if (!read) return [[id, { state, ...(site === null || id === "bing-webmaster" ? { neverRead: true } : {}) }]];
    if (nowMs - Date.parse(read) >= DAY_MS) return [[id, { state }]];
    return state === "failing" ? [[id, { state: "just-failed" }]] : [];
  }));
}

/** Bing leaves out a day with nothing in it; the others state a zero. */
const statesZero = (lane: TrafficLane) => lane !== "bing-webmaster";

/** The days one source reported and still owes; null before its first. */
function trafficDays({ lane, trend }: TrafficSource, { start, end }: DayWindow) {
  const read = reportedDays(trend, end);
  if (!read) return null;
  const { days, first, latest, past } = read;
  return { first, latest, unread: unreadDays({ everyDay: statesZero(lane), since: first, days, latest: past }, start, end) };
}

interface TrafficFault {
  lane: TrafficLane;
  product?: string;
  fault: RevenueFault;
  gaps: string[];
  through: string | null;
}

/** The sources that leave a total over these days unknown. One that only just
 * failed does once the same provider has a newer day for another product. */
function trafficFaults(sources: readonly TrafficSource[], window: DayWindow): TrafficFault[] {
  const read = sources.map((source) => trafficDays(source, window));
  return sources.flatMap(({ lane, product, state, neverRead }, index) => {
    const own = read[index];
    if (state === "unused" || (neverRead && !own)) return [];
    const behind = () => sources.some((other, at) => other.lane === lane && (read[at]?.latest ?? "") > (own?.latest ?? ""));
    const gaps = own?.unread?.gaps ?? [];
    const fault = gaps.length > 0 ? "missing" as const : state !== "just-failed" ? state : behind() ? "failing" as const : undefined;
    return fault ? [{ lane, product, fault, gaps, through: own?.latest ?? null }] : [];
  });
}

type VisitorCard = Pick<AssetCard, "id" | "displayName" | "status" | "dataSources" | "activeUsers" | "searchGaps">;

/** The 28 days a visitor total adds, ending on the newest finished day any
 * product has. */
export const visitorWindow = (assets: readonly Pick<AssetCard, "activeUsers">[]): DayWindow | null =>
  lastFourWeeks(assets.map(({ activeUsers }) => activeUsers));

/** The sources behind that total. An archived product's days count, and it
 * owes no more of them. */
export const visitorSources = (assets: readonly VisitorCard[], connections: ConnectionReads, nowMs: number): TrafficSource[] =>
  assets.map((asset) => ({
    lane: "ga4", trend: asset.activeUsers, product: asset.displayName,
    ...(isRetired(asset.status) ? { state: "unused" } : trafficStates(asset, sourceReadings(asset.id, asset.dataSources, connections, nowMs), nowMs).ga4),
  }));

/** The same for one day's visitors: a product that is only late leaves the
 * number standing over the others. */
export function visitorDayCoverage(assets: readonly VisitorCard[], date: string, connections: ConnectionReads, nowMs: number): TrafficCoverage {
  const day = { start: date, end: date };
  const sources = visitorSources(assets, connections, nowMs);
  const { fault } = trafficCoverage(sources, day, "sum");
  const since = shiftLabel(date, -(DEFAULT_RANGE_DAYS - 1));
  const due = sources.filter(({ state }) => state !== "unused").flatMap((source) => trafficDays(source, day)?.latest ?? []).filter((latest) => latest >= since);
  const reported = due.filter((latest) => latest === date).length;
  return { fault, note: fault === null && reported < due.length ? `${reported} of ${productCount(due.length)}` : null };
}

/** The traffic sources that turn a total into a dash and that no failing
 * connection names: one read too long ago, and a day of visitors or of Google
 * searches left out. */
export function trafficIssues(assets: readonly VisitorCard[], connections: ConnectionReads, nowMs: number): WallIssue[] {
  const issue = (key: string, short: Pick<WallIssue, "line" | "mark" | "since">, cards: readonly VisitorCard[]): WallIssue => ({
    key, severity: "warn", assets: cards.map((card) => card.id),
    site: cards.length === 1 ? cards[0]!.displayName : productCount(cards.length), ...short, conditions: ["signal-freshness"],
  });
  const skipped = (lane: TrafficLane, name: string, gaps: readonly { asset: VisitorCard; missing: readonly string[] }[]): WallIssue[] => {
    const days = [...new Set(gaps.flatMap(({ missing }) => missing))].sort();
    return days.length === 0 ? [] : [issue(`traffic-${lane}-missing`, {
      line: `${name} ${missingDays(days, " — ")}`, mark: `${shortSourceName(lane, lane)} missing`, since: `${days[0]!}T00:00:00.000Z`,
    }, gaps.map(({ asset }) => asset))];
  };
  const overdue = new Map<string, { cards: VisitorCard[]; since: string[] }>();
  const searches: { asset: VisitorCard; missing: readonly string[] }[] = [];
  const live = assets.filter((asset) => !isRetired(asset.status));
  for (const asset of live) {
    const readings = sourceReadings(asset.id, asset.dataSources, connections, nowMs);
    const states = trafficStates(asset, readings, nowMs);
    if (asset.searchGaps?.length && states.gsc?.state !== "unused") searches.push({ asset, missing: asset.searchGaps });
    for (const [lane, { state }] of Object.entries(states)) {
      if (state !== "overdue") continue;
      const entry = overdue.get(lane) ?? { cards: [], since: [] };
      const since = readings.find((reading) => reading.id === lane)?.site?.works.find((work) => work.capability === DAILY_READ[lane as TrafficLane])?.lastSuccessAt;
      overdue.set(lane, { cards: [...entry.cards, asset], since: [...entry.since, ...(since ? [since] : [])] });
    }
  }
  const window = visitorWindow(assets);
  const visitors = window === null ? [] : live.flatMap((asset) => {
    const missing = trafficFaults(visitorSources([asset], connections, nowMs), window)[0]?.gaps ?? [];
    return missing.length > 0 ? [{ asset, missing }] : [];
  });
  return [
    ...[...overdue].map(([lane, { cards, since }]) => {
      const mark = `${shortSourceName(lane, lane)} overdue`;
      return issue(`traffic-${lane}-overdue`, { line: mark, mark, since: since.sort()[0] ?? null }, cards);
    }),
    ...skipped("ga4", "GA4 visitors", visitors),
    ...skipped("gsc", "Search Console", searches),
  ];
}

/** What a window of daily figures, ending on the newest finished day any of
 * the sources has, is made of. */
export function trafficCoverage(sources: readonly TrafficSource[], { start, end }: DayWindow, kind: "sum" | "mean"): TrafficCoverage {
  const faults = trafficFaults(sources, { start, end }).map(({ product, ...failure }) =>
    ({ product, words: faultText({ ...failure, name: shortSourceName(failure.lane, failure.lane) }) }));
  const behind: string[] = [];
  const firsts: string[] = [];
  const reported = new Set<string>();
  for (const source of sources) {
    for (const day of finishedDays(source.trend, end)) if (day >= start) reported.add(day);
    const read = trafficDays(source, { start, end });
    if (!read) continue;
    firsts.push(read.first);
    // A figure that stands cannot end before the days it adds begin.
    if (read.unread?.late && statesZero(source.lane) && source.state !== "unused" && read.latest >= start) behind.push(read.latest);
  }
  const since = firsts.sort()[0];
  const through = behind.sort()[0];
  if (kind === "mean") {
    const length = Math.round((Date.parse(end) - Date.parse(start)) / DAY_MS) + 1;
    return { fault: null, note: reported.size > 0 && reported.size < length ? `${reported.size}-day average` : null };
  }
  if (faults.length > 0) return { fault: faultsText(faults), note: null };
  return {
    fault: null,
    note: [since && since > start && `since ${formatSeriesDate(since)}`, through && `through ${formatSeriesDate(through)}`]
      .filter(Boolean).join(" · ") || null,
  };
}
