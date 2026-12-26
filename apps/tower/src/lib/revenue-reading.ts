// Whether a revenue total can be shown. A source that failed, or skipped a
// day it has reported past, leaves the total unknown: the figure is a dash and
// the source is named. Days nobody has published yet leave the total standing,
// with the last day it covers.
import { connectionState, integrationProvider } from "@noticeos/contract/integrations";
import { siteStatus, type ConnectionReads, type SiteStatus } from "@shared/connection-status";
import { providerName } from "@shared/connect-panel";
import { archivedNow, type DailyRevenueHistory } from "@shared/daily-revenue";
import { omitsQuietDays, statesEveryDay, unreadDays, type UnreadRevenue } from "@shared/revenue-coverage";
import { revenueExpectedThrough, shiftRevenueDate } from "@shared/revenue-projection";
import { productCount } from "@shared/site-noun";
import type { AssetCard } from "@shared/wall";
import { formatSeriesDate } from "@/lib/format";
import { compareIssues, failureSince, type WallIssue } from "@/lib/wall-issues";

export type RevenueFault = "failing" | "overdue" | "missing";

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
  /** The sources that have published nothing in the total's days yet. */
  waiting: string[];
}

const sourceName = (provider: string) => {
  const known = integrationProvider(provider);
  return known ? providerName(known) : provider;
};

type SourceState = { kind: "failing" | "overdue"; site: SiteStatus | null } | { kind: "publishing" | "unused" };

/** What the source's own connection says about days it has not reported. An
 * unread connection cannot turn a late report into a failure. */
function sourceState({ asset, provider }: UnreadRevenue, { credentials, items }: ConnectionReads): SourceState {
  if (credentials === undefined || items === null) return { kind: "publishing" };
  const credential = credentials.get(provider);
  const site = siteStatus(asset, items.filter((item) => item.asset === asset && item.provider === provider
    && item.capability === `${provider}-revenue` && item.state !== "disconnected"));
  const connection = credential ? connectionState(credential) : "not-connected";
  if (!site || site.kind === "not-using" || connection === "not-connected") return { kind: "unused" };
  if (site.kind === "failing" || connection === "failing") return { kind: "failing", site };
  return site.kind === "overdue" ? { kind: "overdue", site } : { kind: "publishing" };
}

/** The newest day the source has been read for. One that leaves out quiet days
 * was read past its last earnings, as far as its last completed read reached. */
function readThrough({ source, through, clock }: UnreadRevenue, site: SiteStatus | null): string | null {
  const read = site?.lastSuccessAt;
  if (!read || !omitsQuietDays(source)) return through;
  const reached = revenueExpectedThrough(new Date(read), clock);
  return through !== null && through > reached ? through : reached;
}

export function readRevenue(unread: readonly UnreadRevenue[] | undefined, connections: ConnectionReads, nowMs: number): RevenueReading {
  const failed: FailedRevenue[] = [];
  const covered: string[] = [];
  const waiting: string[] = [];
  for (const source of unread ?? []) {
    const name = sourceName(source.provider);
    if (source.gaps.length > 0) {
      failed.push({ ...source, fault: "missing", name, began: `${source.gaps[0]!}T00:00:00.000Z` });
      continue;
    }
    if (!source.late) continue;
    const state = sourceState(source, connections);
    if (state.kind === "failing" || state.kind === "overdue") {
      const through = readThrough(source, state.site);
      if (through !== null && through >= source.due) continue;
      failed.push({ ...source, through, fault: state.kind, name,
        began: failureSince(state.site?.failure, connections, nowMs) ?? state.site?.lastSuccessAt ?? null });
    } else if (state.kind === "publishing" && !omitsQuietDays(source.source)) {
      if (source.through === null) waiting.push(name);
      else covered.push(source.through);
    }
  }
  return { failed, through: covered.sort()[0] ?? null, waiting: [...new Set(waiting)] };
}

/** What one product's sources owe a window of its days, up to the newest day
 * each has had time to publish. */
export function unreadWindow({ id, displayName }: { id: string; displayName: string }, { from, to, bySource = [], archived }: DailyRevenueHistory, nowMs: number): UnreadRevenue[] {
  if (archivedNow(archived)) return [];
  return bySource.flatMap(({ source, provider, clock, since, days, reportedThrough }) => {
    const expected = revenueExpectedThrough(new Date(nowMs), clock);
    const unread = unreadDays({ everyDay: statesEveryDay(source), since, days: days.map((day) => day.date), latest: reportedThrough, archived },
      from, expected < to ? expected : to);
    return unread ? [{ asset: id, product: displayName, source, provider,
      clock: { timeZone: clock.timeZone, readyAfterMinute: clock.readyAfterMinute }, ...unread }] : [];
  });
}

/** What a total that stands covers: "through Dec 23", "waiting for Stripe". */
export function coverageNote({ failed, through, waiting }: RevenueReading): string | null {
  if (failed.length > 0) return null;
  return [through && `through ${formatSeriesDate(through)}`, waiting.length > 0 && `waiting for ${waiting.join(", ")}`]
    .filter(Boolean).join(" · ") || null;
}

/** Whether a failed source left this day out. */
export const missedDay = ({ failed }: Pick<RevenueReading, "failed">, date: string) =>
  failed.some(({ gaps, late, through }) => gaps.includes(date) || (late && (through === null || date > through)));

/** Whether a failed source left out part of one day's revenue across these
 * products. A day on the reader's clock can take in the source's own day
 * before or after it. */
export function missedRevenueDay({ failed }: Pick<RevenueReading, "failed">, assets: readonly Pick<AssetCard, "id" | "wallDailyRevenue">[], date: string): boolean {
  return assets.some(({ id, wallDailyRevenue }) => {
    const day = wallDailyRevenue?.date === date ? wallDailyRevenue : null;
    if (day?.complete) return false;
    const own = { failed: failed.filter((source) => source.asset === id) };
    return (day?.estimated ? [-1, 0, 1] : [0]).some((days) => missedDay(own, shiftRevenueDate(date, days)));
  });
}

const lastDay = (through: string | null, joint: string) => through === null ? "" : `${joint}last day ${formatSeriesDate(through)}`;

/** The missing days in words: "missing for Dec 24", "missing for 3 days". */
function missingDays(gaps: readonly string[], joint: string): string {
  return gaps.length === 1 ? `missing for ${formatSeriesDate(gaps[0]!)}`
    : `missing for ${gaps.length} days${joint}the first is ${formatSeriesDate(gaps[0]!)}`;
}

/** What failed, beside the dash it explains: "Mediavine failing · last day Dec 23". */
export function faultText({ fault, name, gaps, through }: Pick<FailedRevenue, "fault" | "name" | "gaps" | "through">): string {
  return fault === "missing" ? `${name} ${missingDays(gaps, " · ")}` : `${name} ${fault}${lastDay(through, " · ")}`;
}

/** Where a product's connections are read, or everybody's. */
export const sourcesPath = (assets: readonly string[]) =>
  assets.length === 1 ? `/assets/${encodeURIComponent(assets[0]!)}/sources` : "/health#integration-health";

/** The failed sources as problems: one row for each source and fault, whatever
 * number of products it leaves short. */
export function revenueIssues(reading: Pick<RevenueReading, "failed">): WallIssue[] {
  const groups = new Map<string, FailedRevenue[]>();
  for (const failure of reading.failed) {
    const key = `revenue-${failure.source}-${failure.fault}`;
    groups.set(key, [...(groups.get(key) ?? []), failure]);
  }
  return [...groups].map(([key, failures]): WallIssue => {
    const { fault, name } = failures[0]!;
    const gaps = [...new Set(failures.flatMap((failure) => failure.gaps))].sort();
    // The first product to fall behind is the last day the source is whole for.
    const through = failures.some((failure) => failure.through === null) ? null : failures.map((failure) => failure.through!).sort()[0]!;
    const began = failures.flatMap((failure) => failure.began ?? []).sort()[0] ?? null;
    return {
      key,
      severity: fault === "failing" ? "error" : "warn",
      assets: failures.map((failure) => failure.asset),
      site: failures.length === 1 ? failures[0]!.product : productCount(failures.length),
      line: fault === "missing" ? `${name} revenue ${missingDays(gaps, " — ")}` : `${name} revenue ${fault}${lastDay(through, " — ")}`,
      mark: `${name} ${fault}`,
      since: began,
      conditions: ["signal-freshness"],
    };
  }).sort(compareIssues);
}
