/** What the tracked-search rows themselves show, independent of collection health: how far the
 * organic projection can be trusted, and which searches have no result. */
export const SERP_PANEL_FAMILY = 'dataforseo-serp-panel';

const GOOGLE_SEARCH_DOMAIN = /^(?:www\.)?google\.(?:com|[a-z]{2}|(?:com|co)\.[a-z]{2})$/iu;
const GOOGLE_HOST = /^(?:[^.]+\.)*google\.(?:com|[a-z]{2}|(?:com|co)\.[a-z]{2})$/iu;
const MIN_QUERIES = 5;
const COLLAPSE_FRACTION = 0.9;

interface DomainSource {
  reportedDomain: string;
  urlDomain: string;
  googleUrlKind: 'internal' | 'hosted' | null;
}

interface OrganicObservation {
  report_date: string;
  query: string;
  device: string;
  best_rank: string | number | null;
  top3_domains: string | null;
  top3_reported_domains?: string | null;
  top3_url_domains?: string | null;
  top3_google_url_kinds?: string | null;
}

export interface SerpOrganicQuality {
  reportDate: string;
  status: 'suspect' | 'clear' | 'unassessed';
  rows: number;
  usableRows: number;
  rankedRows: number;
  googleOnlyRows: number;
  googleOnlyQueries: number;
  sourceRows: number;
  googleInternalUrls: number;
  conflictingDomains: number;
  provenance: 'legacy-top-domains' | 'source-fields';
}

/** Keep hosts and Google URL kind so the projected domain can be traced to
 * the provider's declared domain or its URL. Query strings can carry tokens. */
export function serpDomainSource(reportedDomain: string, value: string): DomainSource {
  let url: URL;
  try { url = new URL(value); } catch { return { reportedDomain, urlDomain: '', googleUrlKind: null }; }
  const urlDomain = url.hostname.replace(/^www\./iu, '');
  const bare = GOOGLE_SEARCH_DOMAIN.test(urlDomain);
  const internal = bare && /^\/(?:goto|url|search|imgres|aclk)\/?$/u.test(url.pathname);
  const hosted = GOOGLE_HOST.test(urlDomain) && (!bare || url.pathname !== '/');
  return { reportedDomain, urlDomain, googleUrlKind: internal ? 'internal' : hosted ? 'hosted' : null };
}

/** What a link to Google itself is: a redirect to a page that its address does
 * not name, or one of Google's own pages. Null for every other site, Google's
 * separate sites such as `support.google.com` among them. */
export function googleLinkKind(value: string): 'redirect' | 'own' | null {
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (!GOOGLE_SEARCH_DOMAIN.test(url.hostname)) return null;
  return /^\/(?:goto|url|imgres|aclk)\/?$/u.test(url.pathname) ? 'redirect' : 'own';
}

/** The newest report date and its first row for each search and device. */
function newestPanel<Row extends { report_date: string; query: string; device: string }>(rows: readonly Row[]): { reportDate: string; newest: Map<string, Row> } | null {
  const reportDate = rows.reduce((latest, row) => row.report_date > latest ? row.report_date : latest, '');
  if (!reportDate) return null;
  const newest = new Map<string, Row>();
  for (const row of rows) {
    if (row.report_date !== reportDate || !row.query.trim()) continue;
    const key = JSON.stringify([row.query.trim().toLowerCase(), row.device.trim().toLowerCase() || 'desktop']);
    if (!newest.has(key)) newest.set(key, row);
  }
  return { reportDate, newest };
}

/** The searches of the newest collection that DataForSEO gave no result for. */
export interface SerpUnanswered {
  reportDate: string;
  /** Every search and device of that collection, answered or not. */
  rows: number;
  unanswered: { query: string; device: string }[];
}

export function unansweredSerpSearches(rows: readonly { report_date: string; query: string; device: string; provider_status?: string | null }[]): SerpUnanswered | null {
  const panel = newestPanel(rows);
  if (panel === null) return null;
  const unanswered = [...panel.newest.values()].filter(row => row.provider_status)
    .map(row => ({ query: row.query.trim(), device: row.device.trim().toLowerCase() || 'desktop' }));
  return { reportDate: panel.reportDate, rows: panel.newest.size, unanswered };
}

/** How many unanswered searches the attention line names; the table lists every one. */
const NAMED_SEARCHES = 10;

/** The attention line for a collection with unanswered searches, or null when each has an answer. */
export function unansweredSearchesLine({ reportDate, rows, unanswered }: SerpUnanswered): string | null {
  if (unanswered.length === 0) return null;
  const named = unanswered.slice(0, NAMED_SEARCHES).map(({ query, device }) => `${query} (${device})`).join(', ');
  const more = unanswered.length - NAMED_SEARCHES;
  return `${unanswered.length} of ${rows} searches got no answer on ${reportDate}, so their results are unknown: ${named}${more > 0 ? ` and ${more} more, listed where provider_status is not empty` : ''}.`;
}

/** Flag a panel-wide collapse across distinct terms. A legitimate Google
 * destination can rank, and a site can be outside the tracked depth. */
export function assessSerpOrganicQuality(rows: readonly OrganicObservation[]): SerpOrganicQuality | null {
  const panel = newestPanel(rows);
  if (panel === null) return null;
  const { reportDate, newest } = panel;
  const usableQueries = new Set<string>();
  const googleOnlyQueries = new Set<string>();
  let usableRows = 0, rankedRows = 0, googleOnlyRows = 0, unresolvedGoogleRows = 0;
  let sourceRows = 0, googleInternalUrls = 0, conflictingDomains = 0;
  for (const row of newest.values()) {
    if (Number(row.best_rank) > 0) rankedRows++;
    const query = row.query.trim().toLowerCase();
    const domains = row.top3_domains?.split('|').map(domain => domain.trim()) ?? [];
    if (domains.length === 3 && domains.every(Boolean)) {
      usableRows++;
      usableQueries.add(query);
    }
    const reportedDomains = row.top3_reported_domains?.split('|') ?? [];
    const urlDomains = row.top3_url_domains?.split('|') ?? [];
    const urlKinds = row.top3_google_url_kinds?.split('|') ?? [];
    if (reportedDomains.some(Boolean) || urlDomains.some(Boolean)) sourceRows++;
    googleInternalUrls += urlKinds.filter(kind => kind === 'internal').length;
    for (const [index, reported] of reportedDomains.entries()) {
      if (reported && urlDomains[index] && reported !== urlDomains[index]) conflictingDomains++;
    }
    if (domains.length !== 3 || !domains.every(domain => GOOGLE_SEARCH_DOMAIN.test(domain))) continue;
    googleOnlyRows++;
    if (urlKinds.length === 3 && urlKinds.every(kind => kind === 'hosted')) continue;
    unresolvedGoogleRows++;
    googleOnlyQueries.add(query);
  }

  const status = usableQueries.size < MIN_QUERIES ? 'unassessed'
    : rankedRows === 0 && googleOnlyQueries.size >= MIN_QUERIES && unresolvedGoogleRows >= newest.size * COLLAPSE_FRACTION
      ? 'suspect' : 'clear';
  return {
    reportDate, status, rows: newest.size, usableRows, rankedRows, googleOnlyRows, googleOnlyQueries: googleOnlyQueries.size,
    sourceRows, googleInternalUrls, conflictingDomains, provenance: sourceRows ? 'source-fields' : 'legacy-top-domains',
  };
}
