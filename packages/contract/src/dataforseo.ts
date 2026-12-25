// The DataForSEO family contract shared by the collector and every read model:
// a collection is complete only when it contains exactly the families this
// module names for the property. The family names live in the portable
// signal-families module, which plain-Node scripts import too.

import {
  DATAFORSEO_BASE_REPORTS,
  DATAFORSEO_PANEL_REPORT,
  DATAFORSEO_PERIODIC_REPORTS,
} from './signal-families.mjs';

export { DATAFORSEO_BASE_REPORTS, DATAFORSEO_PANEL_REPORT, DATAFORSEO_PERIODIC_REPORTS };

/**
 * The market a site's DataForSEO families ask in — its own saved one, or the
 * baseline — re-exported from the portable module the plain-Node analyzer can
 * import.
 */
export { DATAFORSEO_BASELINE_MARKET, marketLabel, savedSearchMarket, type SearchMarket } from './search-market.mjs';

export const DATAFORSEO_WEEKLY_CADENCE_DAYS = 7;
/**
 * Four weeks, not a calendar month: the sweep runs weekly, so a cadence that
 * drifted against the weekday would make a family due on a day nothing
 * collects.
 */
export const DATAFORSEO_MONTHLY_CADENCE_DAYS = 28;
/**
 * How long after a family falls due its collection reads stale. A DataForSEO
 * family is a snapshot: a missed run is never re-collected by the next one, so
 * it reads stale a day after it was due instead of after the two missed
 * cadences other reports are allowed (REPORT_STALE_MULTIPLIER). The day covers
 * a sweep of about forty minutes and the one retry of a failed firing.
 */
export const DATAFORSEO_OVERDUE_GRACE_HOURS = 24;

/**
 * Families that deliberately collect a ranked subset. The truncation flag
 * records the subset's depth. A short or malformed answer is an error run.
 */
export const DATAFORSEO_DEPTH_BOUNDED_REPORTS: readonly string[] = Object.freeze([DATAFORSEO_PANEL_REPORT, 'ranked-keywords']);

/**
 * The error the daily recovery records, once, for a past report date whose
 * saved responses are missing or unconfirmed. Recovery never tries that date
 * again, and the read models never take this record as a family's newest
 * attempt, so it cannot stand in front of a later collection.
 */
export const DATAFORSEO_UNRECOVERABLE_ERROR = 'dataforseo_checkpoint_incomplete';

/**
 * The message of a failed read of a saved response. Builds before such reads
 * had their own code recorded it under `DATAFORSEO_UNRECOVERABLE_ERROR`; a row
 * with this message is a storage failure, not the verdict, so recovery retries
 * it and the read models still show it.
 */
export const DATAFORSEO_CHECKPOINT_UNREADABLE = 'The saved DataForSEO response could not be read.';

export type DataForSeoReport =
  | (typeof DATAFORSEO_BASE_REPORTS)[number]
  | (typeof DATAFORSEO_PERIODIC_REPORTS)[number]
  | typeof DATAFORSEO_PANEL_REPORT;

/**
 * The first `report_date` each family could have been collected on. The read
 * models that grade a stored collection complete compare it against the
 * families due on its own date, so adding a family does not make every older
 * collection short retroactively.
 *
 * Only families registered after the collector shipped are listed: an absent
 * family is a founding one, owed by every stored collection. The failure mode
 * of a map of exceptions is over-strict, never silently green.
 */
export const DATAFORSEO_REPORT_AVAILABLE_FROM: Readonly<
  Partial<Record<DataForSeoReport, string>>
> = Object.freeze({
  // Dated to the day after the family was added: a family cannot be owed by a
  // sweep that finished before it was registered.
  'backlinks-referring-domains': '2026-09-01',
  'backlinks-anchors': '2026-09-01',
});

/**
 * The exact weekly family set for one property, in collector order — the
 * identity a stored `report_date` is graded complete against. Periodic
 * families are excluded. What a property may be requested for is the
 * collector's `dataForSeoFamiliesFor`, which reads the REPORTS registry.
 *
 * `reportDate` asks what was due on a given day: families registered after it
 * are excluded. Omit it to ask what is due now.
 */
export function dataForSeoReportsFor(
  asset: string,
  panelAssets: ReadonlySet<string>,
  reportDate?: string | null,
): DataForSeoReport[] {
  const all: DataForSeoReport[] = panelAssets.has(asset)
    ? [...DATAFORSEO_BASE_REPORTS, DATAFORSEO_PANEL_REPORT]
    : [...DATAFORSEO_BASE_REPORTS];
  if (!reportDate) return all;
  // A malformed date must not shrink the expected set to nothing and declare
  // every collection complete. ISO dates compare lexically.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(reportDate)) return all;
  return all.filter((report) => {
    const from = DATAFORSEO_REPORT_AVAILABLE_FROM[report];
    // Unlisted is a founding family: always due.
    return from === undefined || from <= reportDate;
  });
}


// What a tracked-query panel costs: the money facts the collector's budget
// gate and the Tower's panel surface both read, so the two cannot disagree
// about a price.

/** What the budget gate reserves for one report family before it calls. The
 * tracked-query panel reserves {@link serpPanelReserveUsd} instead. */
export const MAX_REPORT_COST_USD = 0.25;

/**
 * Does reserving `reports` families' worth of the cap cross it? The budget
 * gate asks this before each report (one at a time); a named-family press asks
 * it for every family it names before anything is bought, so the press starts
 * only when the gate would let all of them through.
 */
export function capReserveExceeded(spentUsd: number, reports: number, capUsd: number): boolean {
  return spentUsd + reports * MAX_REPORT_COST_USD > capUsd;
}

/**
 * The devices every tracked query is collected on, in call order. Both,
 * because a phone result page is not a narrower desktop one: click-consuming
 * blocks appear on different queries. The order is not a contract: readers
 * that reduce the family to one row per query name the device they read
 * (`PANEL_SNAPSHOT_DEVICE` in `scripts/signal-insights.mjs`). `device` is a
 * documented request field, archived verbatim with every page.
 */
export const SERP_PANEL_DEVICES = ['mobile', 'desktop'] as const;

/** How many results of each page the panel asks for: two pages of ten. */
export const SERP_PANEL_DEPTH = 20;

/**
 * How DataForSEO is asked for the panel. `live` answers each search in the call
 * that asks for it. `queue` hands every search in and collects the answers
 * later, at less than a third of the price.
 */
export type SerpPanelDelivery = 'live' | 'queue';
export const SERP_PANEL_DELIVERY: SerpPanelDelivery = 'live';

/**
 * Whether DataForSEO checks each search for replaced ("poisoned") results and
 * puts the real ones back. It charges one more page for every search checked,
 * replaced results or not. Off, replaced results arrive as if they were real.
 */
export const SERP_PANEL_RESTORES_REPLACED = true;

/** The published price of one page of ten results at normal priority. */
const SERP_PAGE_USD: Readonly<Record<SerpPanelDelivery, number>> = { live: 0.002, queue: 0.0006 };

/** The most one tracked search can cost: its pages, the check for replaced
 * results, and the page price that a loaded AI Overview adds. */
export function serpPanelCallUsd(delivery: SerpPanelDelivery, restoresReplaced: boolean = SERP_PANEL_RESTORES_REPLACED): number {
  const pages = SERP_PANEL_DEPTH / 10 + (restoresReplaced ? 1 : 0) + 1;
  return Number((pages * SERP_PAGE_USD[delivery]).toFixed(6));
}

export const SERP_PANEL_CALL_USD = serpPanelCallUsd(SERP_PANEL_DELIVERY);

/** How many terms a panel may track. The collector enforces it. */
export const SERP_PANEL_QUERY_LIMIT = 31;

/** What one tracked term costs per weekly sweep: one metered result page per
 * device. The one place a surface reads "what does adding a query cost". */
export const SERP_PANEL_TERM_WEEKLY_USD = SERP_PANEL_DEVICES.length * SERP_PANEL_CALL_USD;

/** What the budget gate asks to be free before it starts a panel of `terms`
 * terms: the most that panel can cost, so one that starts can also finish. */
export function serpPanelReserveUsd(terms: number, delivery: SerpPanelDelivery = SERP_PANEL_DELIVERY): number {
  return Number((terms * SERP_PANEL_DEVICES.length * serpPanelCallUsd(delivery)).toFixed(6));
}
