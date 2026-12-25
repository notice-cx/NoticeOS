// Which sites a site competes with in search, and how the terms and questions
// they win are read as topics: one rule for the collector and the analysis.
//
// Authored TypeScript: `pnpm generate` writes the `.mjs` and `.d.mts`
// beside it.

/** How many of the closest competitors are asked for the terms they win. */
export const COMPETITOR_TERM_SITES = 3;

/** A site that ranks for fewer terms than this has too few to choose from, and
 * one shared term can make it look like the closest competitor. */
const COMPETITOR_MIN_KEYWORDS = 100;

export interface CompetitorFootprint {
  domain: string;
  /** The terms both sites rank for. */
  shared: number;
  /** Every term the competitor ranks for. */
  keywords: number;
}

interface CompetitorAnswer {
  pages?: { response?: { tasks?: { result?: { items?: {
    domain?: unknown; intersections?: unknown; full_domain_metrics?: { organic?: { count?: unknown } } | null;
  }[] | null }[] | null }[] | null } | null }[];
}

/** The competitors in one saved competitor report. */
export function competitorFootprints(archive: CompetitorAnswer | null): CompetitorFootprint[] {
  const items = archive?.pages?.[0]?.response?.tasks?.[0]?.result?.[0]?.items ?? [];
  const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : 0;
  return items.flatMap((item) => typeof item?.domain !== 'string' ? [] : [{
    domain: item.domain,
    shared: count(item.intersections),
    keywords: count(item.full_domain_metrics?.organic?.count),
  }]);
}

/** How much of a competitor's search footprint is ours, 0 to 1. Counts of
 * shared terms put the sites that rank for everything first; the share lets
 * them sink without a list of sites to leave out. */
export function overlapShare({ shared, keywords }: Pick<CompetitorFootprint, 'shared' | 'keywords'>): number {
  return keywords > 0 ? shared / keywords : 0;
}

const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]{2,}$/u;
const bareHost = (domain: string): string => domain.trim().toLowerCase().replace(/^www\./u, '');

/** The competitors closest to `site`, closest first, at most `limit`. */
export function closestCompetitors(footprints: readonly CompetitorFootprint[], site: string, limit: number): string[] {
  const own = bareHost(site);
  const ranked = footprints
    .map((footprint) => ({ ...footprint, domain: bareHost(footprint.domain) }))
    .filter(({ domain, shared, keywords }) => HOST.test(domain) && domain !== own && !domain.endsWith(`.${own}`)
      && shared > 0 && keywords >= COMPETITOR_MIN_KEYWORDS)
    .sort((a, b) => overlapShare(b) - overlapShare(a) || b.shared - a.shared || (a.domain < b.domain ? -1 : 1));
  return [...new Set(ranked.map(({ domain }) => domain))].slice(0, limit);
}

/** Words that say how a thing is asked, not what is asked about. */
const ASKING_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'for', 'to', 'in', 'on', 'at', 'with', 'by', 'from',
  'is', 'are', 'do', 'does', 'can', 'there', 'it', 'you', 'i', 'my', 'your',
  'how', 'what', 'whats', 'which', 'many', 'much',
]);

/** What a wording asks about, whatever its word order, small words and plurals. */
function subjectOf(wording: string): string {
  const words = wording.toLowerCase().replace(/['’]/gu, '').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const about = words.filter((word) => !ASKING_WORDS.has(word));
  return [...new Set((about.length > 0 ? about : words).map((word) => word.length > 3 ? word.replace(/s$/u, '') : word))].sort().join(' ');
}

export interface SearchWording {
  text: string;
  /** Searches a month. */
  volume: number;
  /** The competitor's page that answers it. */
  page: string;
}

/** One thing people ask, with every wording of it: the most searched first. */
export type SearchTopic<T extends SearchWording> = [T, ...T[]];

/**
 * Wordings grouped into topics, the most searched topic first. Two wordings are
 * one topic when they ask about the same words or are answered by the same
 * page. A site's front page answers everything, so it joins nothing.
 */
export function searchTopics<T extends SearchWording>(wordings: readonly T[]): SearchTopic<T>[] {
  const topicOf = wordings.map((_, index) => index);
  const root = (index: number): number => {
    let at = index;
    while (topicOf[at] !== at) at = topicOf[at]!;
    return at;
  };
  const first = new Map<string, number>();
  wordings.forEach(({ text, page }, index) => {
    const path = page.replace(/[?#].*$/u, '').replace(/^https?:\/\/(?:www\.)?/u, '').replace(/\/+$/u, '');
    for (const key of [`about ${subjectOf(text)}`, ...(path.includes('/') ? [`page ${path}`] : [])]) {
      const seen = first.get(key);
      if (seen === undefined) first.set(key, index);
      else topicOf[root(index)] = root(seen);
    }
  });
  const topics = new Map<number, T[]>();
  wordings.forEach((wording, index) => {
    const at = root(index);
    topics.set(at, [...(topics.get(at) ?? []), wording]);
  });
  const order = (a: T, b: T) => b.volume - a.volume || a.text.length - b.text.length || (a.text < b.text ? -1 : 1);
  return [...topics.values()].map((topic) => topic.sort(order) as SearchTopic<T>).sort(([a], [b]) => order(a, b));
}
