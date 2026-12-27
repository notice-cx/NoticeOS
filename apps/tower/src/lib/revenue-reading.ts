// Whether a revenue total can be shown. A source that failed, or skipped a
// day it has reported past, leaves the total unknown: the figure is a dash and
// the source is named. Days nobody has published yet leave the total standing,
// with the last day it covers.
import { connectionState, integrationProvider } from "@noticeos/contract/integrations";
import { isRetired } from "@shared/asset-setup";
import { siteStatus, type ConnectionReads, type SiteStatus } from "@shared/connection-status";
import { TEMPO_MPP_SOURCE } from "@noticeos/contract/tempo-mpp";
import { providerName } from "@shared/connect-panel";
import { archivedNow, calendarDateIn, type DailyRevenueHistory } from "@shared/daily-revenue";
import { answeredThrough, eachDay, omitsQuietDays, statesEveryDay, unreadDays, type UnreadRevenue } from "@shared/revenue-coverage";
import { revenueExpectedThrough, shiftRevenueDate } from "@shared/revenue-projection";
import { nameList, productCount } from "@shared/site-noun";
import type { AssetCard, PortfolioBand } from "@shared/wall";
import { formatSeriesDate } from "@/lib/format";
import { compareIssues, failureSince, type WallIssue } from "@/lib/wall-issues";

/** `unchecked`: nothing says whether a day is missing. */
export type RevenueFault = "failing" | "overdue" | "missing" | "unchecked";

export interface FailedRevenue extends UnreadRevenue {
  fault: RevenueFault;
  /** The provider as readers know it: "Mediavine". */
  name: string;
  /** When the fault began, as far as the store can tell. */
  began: string | null;
}

export interface RevenueReading {
  /** The sources that leave the total unknown. */
  failed: FailedRevenue[];
  /** The last day every source still publishing has reported; null when the
   * total covers every day owed. */
  through: string | null;
  /** The sources that have published nothing in the total's days yet, or were
   * read again since the total was. */
  waiting: string[];
}

const sourceName = (provider: string) => {
  if (provider === TEMPO_MPP_SOURCE) return "Tempo MPP";
  const known = integrationProvider(provider);
  return known ? providerName(known) : provider;
};

type SourceState = { kind: "failing" | "overdue"; site: SiteStatus | null; readAt: string | null } | { kind: "publishing"; /** Absent while the connection itself is unread. */ readAt?: string | null } | { kind: "unused" };

/** What the source's own connection, or its saved scan, says about days it has
 * not reported. An unread connection cannot turn a late report into a failure.
 * `everyRead` asks about the whole connection, not only its daily revenue. */
function sourceState({ asset, provider, scan }: Pick<UnreadRevenue, "asset" | "provider" | "scan">, { credentials, items }: ConnectionReads, everyRead = false): SourceState {
  if (scan === null) return { kind: "unused" };
  if (scan) return scan.state === "working" ? { kind: "publishing", readAt: scan.completedAt } : { kind: scan.state, site: null, readAt: scan.completedAt };
  if (credentials === undefined || items === null) return { kind: "publishing" };
  const credential = credentials.get(provider);
  const site = siteStatus(asset, items.filter((item) => item.asset === asset && item.provider === provider
    && (everyRead || item.capability === `${provider}-revenue`) && item.state !== "disconnected"));
  const connection = credential ? connectionState(credential) : "not-connected";
  if (!site || site.kind === "not-using" || connection === "not-connected") return { kind: "unused" };
  const readAt = site.lastSuccessAt;
  if (site.kind === "failing" || connection === "failing") return { kind: "failing", site, readAt };
  return site.kind === "overdue" ? { kind: "overdue", site, readAt } : { kind: "publishing", readAt };
}

/** The newest day the source has been read for. One that leaves out quiet days
 * was read past its last earnings: a completed read asks for every day before
 * its own. */
function readThrough({ source, through, timeZone }: UnreadRevenue, readAt: string | null): string | null {
  if (readAt === null || !omitsQuietDays(source)) return through;
  const asked = shiftRevenueDate(calendarDateIn(timeZone)(new Date(readAt)), -1);
  return through !== null && through > asked ? through : asked;
}

/** `asOf` is when the total was read. The connections are read more often, so
 * a source can have recovered since, with days the total does not hold yet. A
 * saved scan comes with the total, which holds what it read. */
export function readRevenue(unread: readonly UnreadRevenue[] | undefined, connections: ConnectionReads, nowMs: number, asOf?: string): RevenueReading {
  const failed: FailedRevenue[] = [];
  const covered: string[] = [];
  const waiting: string[] = [];
  for (const source of unread ?? []) {
    const name = sourceName(source.provider);
    if (source.unchecked) {
      // Nothing came from it since the product stopped using it, so it owes
      // nothing. Only a saved scan says so for Tempo, and none was read.
      if (source.late && source.provider !== TEMPO_MPP_SOURCE && sourceState(source, connections).kind === "unused") continue;
      failed.push({ ...source, fault: "unchecked", name, began: null });
      continue;
    }
    if (source.gaps.length > 0) {
      failed.push({ ...source, fault: "missing", name, began: `${source.gaps[0]!}T00:00:00.000Z` });
      continue;
    }
    if (!source.late) continue;
    const state = sourceState(source, connections);
    if (state.kind === "unused") continue;
    const through = readThrough(source, state.readAt ?? null);
    const whole = through !== null && through >= source.due;
    if (state.kind !== "publishing" && !whole) {
      failed.push({ ...source, through, fault: state.kind, name,
        began: failureSince(state.site?.failure, connections, nowMs) ?? state.readAt });
      continue;
    }
    if (omitsQuietDays(source.source)) {
      // Only its last read tells a quiet day from an unread one.
      if (state.readAt === undefined) continue;
      if (asOf !== undefined && !source.scan && Date.parse(state.readAt ?? "") > Date.parse(asOf)) {
        waiting.push(name);
        continue;
      }
    }
    if (whole) continue;
    // Last read before the month began: the total holds no day of it.
    if (through === null || (source.through === null && through < `${source.due.slice(0, 8)}01`)) waiting.push(name);
    else covered.push(through);
  }
  return { failed, through: covered.sort()[0] ?? null, waiting: [...new Set(waiting)] };
}

/** The months whose revenue a failed source left short. */
export const unreadMonths = (months: readonly { period: string; unread?: UnreadRevenue[] }[], connections: ConnectionReads, nowMs: number): ReadonlySet<string> =>
  new Set(months.filter(({ unread }) => readRevenue(unread, connections, nowMs).failed.length > 0).map(({ period }) => period));

/** The same months for each product a source left short. */
export function unreadProductMonths(months: readonly { period: string; unread?: UnreadRevenue[] }[], connections: ConnectionReads, nowMs: number): ReadonlyMap<string, ReadonlySet<string>> {
  const byProduct = new Map<string, Set<string>>();
  for (const { period, unread } of months) {
    for (const { asset } of readRevenue(unread, connections, nowMs).failed) byProduct.set(asset, (byProduct.get(asset) ?? new Set()).add(period));
  }
  return byProduct;
}

/** The portfolio without last month's total while a failed source left that
 * short: nothing can be measured against it. */
export const comparablePortfolio = (portfolio: PortfolioBand, connections: ConnectionReads, nowMs: number): PortfolioBand =>
  portfolio.previousRevenue && readRevenue(portfolio.unreadPreviousRevenue, connections, nowMs).failed.length > 0
    ? { ...portfolio, previousRevenue: { ...portfolio.previousRevenue, amount: null } } : portfolio;

/** What one product's sources owe a window of its days, up to the newest day
 * each has had time to publish. */
export function unreadWindow({ id, displayName }: { id: string; displayName: string }, { from, to, bySource = [], archived }: DailyRevenueHistory, nowMs: number): UnreadRevenue[] {
  if (archivedNow(archived)) return [];
  return bySource.flatMap(({ source, provider, clock, since, days, reportedThrough, readThrough, scan, skipped = [] }) => {
    const expected = revenueExpectedThrough(new Date(nowMs), clock);
    const unread = unreadDays({ everyDay: statesEveryDay(source), since, days: days.map((day) => day.date),
      latest: answeredThrough(reportedThrough, readThrough), skipped: new Set(skipped.flatMap(eachDay)), archived },
      from, expected < to ? expected : to);
    return unread ? [{ asset: id, product: displayName, source, provider, timeZone: clock.timeZone,
      ...(scan === undefined ? {} : { scan }), ...unread }] : [];
  });
}

/** What a total that stands covers: "through Dec 23", "waiting for Stripe". */
export function coverageNote({ failed, through, waiting }: RevenueReading): string | null {
  if (failed.length > 0) return null;
  return [through && `through ${formatSeriesDate(through)}`, waiting.length > 0 && `waiting for ${waiting.join(", ")}`]
    .filter(Boolean).join(" · ") || null;
}

type YesterdayCard = Pick<AssetCard, "id" | "displayName" | "status" | "wallDailyRevenue">;

/** The failed sources that left out part of these products' yesterday, which
 * can fall outside the month the totals show. */
export const missedYesterday = (assets: readonly YesterdayCard[], connections: ConnectionReads, nowMs: number): FailedRevenue[] =>
  assets.filter((asset) => !isRetired(asset.status)).flatMap(({ id: asset, displayName: product, wallDailyRevenue }) =>
    readRevenue(wallDailyRevenue?.unread?.map((source) => ({ ...source, asset, product })), connections, nowMs).failed);

/** Whether one of them did, while the figures are for this date. */
export const missedRevenueDay = (assets: readonly YesterdayCard[], date: string, connections: ConnectionReads, nowMs: number): boolean =>
  missedYesterday(assets.filter(({ wallDailyRevenue }) => wallDailyRevenue?.date === date), connections, nowMs).length > 0;

const lastDay = (through: string | null, joint: string) => through === null ? "" : `${joint}last day ${formatSeriesDate(through)}`;

/** The missing days in words: "missing for Dec 24", "missing for 3 days". */
export function missingDays(gaps: readonly string[], joint: string): string {
  return gaps.length === 1 ? `missing for ${formatSeriesDate(gaps[0]!)}`
    : `missing for ${gaps.length} days${joint}the first is ${formatSeriesDate(gaps[0]!)}`;
}

/** What failed, beside the dash it explains: "Mediavine failing · last day Dec 23". */
export function faultText({ fault, name, gaps, through }: Pick<FailedRevenue, "fault" | "name" | "gaps" | "through">): string {
  if (fault === "unchecked") return `${name} not checked for missing days`;
  return fault === "missing" ? `${name} ${missingDays(gaps, " · ")}` : `${name} ${fault}${lastDay(through, " · ")}`;
}

/** Several failures on one line, each with its products; those that share one
 * are named together: "Northwind and Meadow Board · Mediavine failing". */
export function faultsText(failures: readonly { product?: string; words: string }[]): string {
  const products = new Map<string, Set<string>>();
  for (const { product, words } of failures) {
    const names = products.get(words) ?? new Set();
    products.set(words, product ? names.add(product) : names);
  }
  return [...products].map(([words, names]) => names.size > 0 ? `${nameList([...names])} · ${words}` : words).join("; ");
}

/** Where a product's connections are read, or everybody's. Tempo is read for
 * every product at once, on its own page. */
export const sourcesPath = (assets: readonly string[], source?: string) =>
  source === TEMPO_MPP_SOURCE ? "/integrations?provider=tempo-mpp"
    : assets.length === 1 ? `/assets/${encodeURIComponent(assets[0]!)}/sources` : "/health#integration-health";

type RevenueProblem = Pick<FailedRevenue, "asset" | "product" | "provider" | "fault" | "name" | "gaps" | "began"> & Partial<Pick<FailedRevenue, "through">>;

/** The revenue connections that fail and have cost no total a day, because
 * every day owed is in or none was ever read. */
export function failingRevenue(assets: readonly Pick<AssetCard, "id" | "displayName" | "status">[], { failed }: Pick<RevenueReading, "failed">, connections: ConnectionReads, nowMs: number): RevenueProblem[] {
  const providers = new Set((connections.items ?? []).filter((item) => item.capability === `${item.provider}-revenue`).map((item) => item.provider));
  return assets.filter((asset) => !isRetired(asset.status)).flatMap(({ id: asset, displayName: product }) => [...providers].flatMap((provider) => {
    if (failed.some((source) => source.asset === asset && source.provider === provider && source.fault === "failing")) return [];
    const state = sourceState({ asset, provider }, connections, true);
    return state.kind === "failing" ? [{ asset, product, provider, fault: state.kind, name: sourceName(provider), gaps: [],
      began: failureSince(state.site?.failure, connections, nowMs) ?? state.readAt }] : [];
  }));
}

/** The failed sources as problems: one row for each provider and fault,
 * whatever number of products it leaves short. */
export function revenueIssues(problems: readonly RevenueProblem[]): WallIssue[] {
  const groups = new Map<string, RevenueProblem[]>();
  for (const failure of problems) {
    const key = `revenue-${failure.provider}-${failure.fault}`;
    groups.set(key, [...(groups.get(key) ?? []), failure]);
  }
  return [...groups].map(([key, failures]): WallIssue => {
    const { fault, name } = failures[0]!;
    const gaps = [...new Set(failures.flatMap((failure) => failure.gaps))].sort();
    // The first product to fall behind is the last day the source is whole for.
    const short = failures.flatMap((failure) => failure.through === undefined ? [] : [failure.through]);
    const through = short.includes(null) ? null : short.sort()[0] ?? null;
    const products = new Map(failures.map((failure) => [failure.asset, failure.product]));
    const began = failures.flatMap((failure) => failure.began ?? []).sort()[0] ?? null;
    return {
      key,
      severity: fault === "failing" ? "error" : "warn",
      assets: [...products.keys()],
      site: products.size === 1 ? failures[0]!.product : productCount(products.size),
      line: fault === "missing" ? `${name} revenue ${missingDays(gaps, " — ")}`
        : short.length === 0 ? `${name} collection ${fault}` : `${name} revenue ${fault}${lastDay(through, " — ")}`,
      mark: `${name} ${fault}`,
      since: began,
      conditions: ["signal-freshness"],
    };
  }).sort(compareIssues);
}
