// Faults the nightly page check found in a page's HTML, joined to the search
// evidence the saved analysis already holds for that page. The check reads the
// asset's ten most-visited pages; what a fault is worth depends on whether
// searches show the page, which the check itself cannot know
// (docs/08-seo-geo-signals.md, page structure).

import type { SearchPageMover, SearchPageTrends } from "./asset-detail";

/** The faults `structureFaults` in workers/ingest/src/hygiene.ts records. */
export type PageFaultId =
  | "no-title"
  | "no-meta-description"
  | "no-h1"
  | "multiple-h1"
  | "canonical-elsewhere";

const PAGE_FAULTS: Record<PageFaultId, { label: string; repair: string }> = {
  "no-title": { label: "no title", repair: "add a title" },
  "no-meta-description": { label: "no meta description", repair: "add a meta description" },
  "no-h1": { label: "no main heading", repair: "add a main heading" },
  "multiple-h1": { label: "more than one main heading", repair: "keep one main heading" },
  "canonical-elsewhere": {
    label: "canonical link names another page",
    repair: "check where its canonical link points",
  },
};

/** A page the ranked comparison leaves out, as the analysis publishes it. */
export interface OtherSearchPage {
  page: string;
  currentImpressions: number;
  previousImpressions: number;
  /** Null when only one of the two weeks reported the page. */
  comparison: SearchPageMover | null;
}

export interface OtherSearchPages {
  pages: OtherSearchPage[];
  /** The most weekly impressions any page missing from both lists had. Null
   * when no page is missing: only then is absence "no impressions reported". */
  mostImpressionsLeftOut: number | null;
}

/** What the saved analysis knows about searches that showed one page. */
export type PageSearchEvidence =
  | { state: "compared"; row: SearchPageMover }
  | { state: "one-week"; currentImpressions: number; previousImpressions: number }
  /** Neither week reported an impression. */
  | { state: "none" }
  /** Below the analysis's own cut, so `impressions` is a ceiling. */
  | { state: "at-most"; impressions: number }
  /** No page comparison, or one saved before it covered unranked pages. */
  | { state: "unknown" };

export interface FaultyPage {
  url: string;
  path: string;
  faults: PageFaultId[];
  /** Visits from every source in the check's 28-day window; null when GA4 did
   * not choose the page. */
  visits28d: number | null;
  search: PageSearchEvidence;
}

/** The newest page check that read a page, and the pages it found faults on. */
export interface PageFaults {
  observedAt: string;
  pages: FaultyPage[];
}

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** "No title, no main heading" */
export function pageFaultLabel(faults: readonly PageFaultId[]): string {
  return capitalized(faults.map((fault) => PAGE_FAULTS[fault].label).join(", "));
}

/** "add a title and add a main heading", for a sentence already under way. */
export function pageFaultRepair(faults: readonly PageFaultId[]): string {
  return new Intl.ListFormat("en-US", { type: "conjunction" }).format(
    faults.map((fault) => PAGE_FAULTS[fault].repair),
  );
}

/** The same repair as a sentence of its own. */
export function pageFaultRepairSentence(faults: readonly PageFaultId[]): string {
  return capitalized(pageFaultRepair(faults));
}

/**
 * One page under the spellings two sources give it: the check writes the
 * asset's serving host, Search Console the address it indexed. Scheme, `www.`,
 * a trailing slash, parameter order and fragment do not make another page.
 */
export function pageJoinKey(value: string): string {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    const path = url.pathname.length > 1 ? url.pathname.replace(/\/$/, "") : url.pathname;
    const params = [...url.searchParams.entries()]
      .map(([key, entry]) => `${key}=${entry}`)
      .sort()
      .join("&");
    return `${host}${path}${params ? `?${params}` : ""}`;
  } catch {
    return value;
  }
}

function displayPath(value: string): string {
  try {
    const url = new URL(value);
    return `${url.pathname}${url.search}`;
  } catch {
    return value;
  }
}

/** The reported page a checked address stands for: the same address first, then
 * the spelling searches showed most. */
function bestMatch<T extends { page: string }>(
  candidates: readonly T[] | undefined,
  url: string,
  shown: (candidate: T) => number,
): T | null {
  if (!candidates || candidates.length === 0) return null;
  return (
    candidates.find((candidate) => candidate.page === url) ??
    [...candidates].sort((left, right) => shown(right) - shown(left))[0]!
  );
}

/**
 * The faulty pages of one stored check, each with its own search evidence.
 * `pages` and `others` are the saved analysis's two lists; nothing is queried.
 */
export function joinPageFaults(
  reading: { observedAt: string; detail: unknown },
  pages: SearchPageTrends | null,
  others: OtherSearchPages | null,
): PageFaults {
  const known = new Map<string, OtherSearchPage[]>();
  const add = (entry: OtherSearchPage) => {
    const key = pageJoinKey(entry.page);
    const list = known.get(key);
    if (list) list.push(entry);
    else known.set(key, [entry]);
  };
  for (const row of pages?.pages ?? []) {
    add({
      page: row.page,
      currentImpressions: row.currentImpressions,
      previousImpressions: row.previousImpressions,
      comparison: row,
    });
  }
  for (const entry of others?.pages ?? []) add(entry);

  const evidenceFor = (url: string): PageSearchEvidence => {
    const match = bestMatch(known.get(pageJoinKey(url)), url, (entry) =>
      Math.max(entry.currentImpressions, entry.previousImpressions),
    );
    if (match?.comparison) return { state: "compared", row: match.comparison };
    if (match) {
      return {
        state: "one-week",
        currentImpressions: match.currentImpressions,
        previousImpressions: match.previousImpressions,
      };
    }
    if (pages === null || others === null) return { state: "unknown" };
    return others.mostImpressionsLeftOut === null
      ? { state: "none" }
      : { state: "at-most", impressions: others.mostImpressionsLeftOut };
  };

  const faulty = new Map<string, FaultyPage>();
  for (const page of checkedPages(reading.detail)) {
    const key = pageJoinKey(page.url);
    const seen = faulty.get(key);
    if (seen) {
      seen.faults = [...new Set([...seen.faults, ...page.faults])];
      continue;
    }
    faulty.set(key, {
      url: page.url,
      path: displayPath(page.url),
      faults: page.faults,
      visits28d: page.visits28d,
      search: evidenceFor(page.url),
    });
  }
  return { observedAt: reading.observedAt, pages: [...faulty.values()] };
}

/** The pages a stored reading recorded a fault on. A page the check could not
 * read carries no `faults` at all, which is unknown and never listed. */
function checkedPages(
  detail: unknown,
): { url: string; faults: PageFaultId[]; visits28d: number | null }[] {
  const pages = (detail as { pages?: unknown } | null)?.pages;
  if (!Array.isArray(pages)) return [];
  return pages.flatMap((value: unknown) => {
    if (!value || typeof value !== "object") return [];
    const page = value as { url?: unknown; faults?: unknown; sessions_28d?: unknown };
    if (typeof page.url !== "string" || !Array.isArray(page.faults)) return [];
    const faults = page.faults.filter(
      (fault): fault is PageFaultId => typeof fault === "string" && Object.hasOwn(PAGE_FAULTS, fault),
    );
    if (faults.length === 0) return [];
    const visits = page.sessions_28d;
    return [
      {
        url: page.url,
        faults,
        visits28d: typeof visits === "number" && Number.isFinite(visits) ? visits : null,
      },
    ];
  });
}
