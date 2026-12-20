// The four tracked-panel alert rules of doc 08 (S1b): a rank that fell three
// or more places below its four-week median, an AI Overview citation the asset
// held and lost, a new domain at position 1, and sitelinks that appeared or
// disappeared on a brand query. Each judges the newest weekly reading of one
// (query, device) against the readings retained before it.
//
// Nothing in the running OS calls these yet, so no alert fires from them.
// Every rule stays quiet unless four readable readings, each from its own
// calendar week, precede the one it judges: a week whose page could not be
// read is skipped, never scored as a loss, and an empty cell is unknown, never
// `false`.
//
// Authored TypeScript: `pnpm generate` writes the `.mjs` and `.d.mts`
// beside it.

export const SERP_RANK_DROP_RULE_ID = 'serp-rank-drop';
export const SERP_AIO_CITATION_LOST_RULE_ID = 'serp-aio-citation-lost';
export const SERP_NEW_TOP_DOMAIN_RULE_ID = 'serp-new-top-domain';
export const SERP_SITELINKS_CHANGED_RULE_ID = 'serp-sitelinks-changed';
export const SERP_PANEL_RULE_IDS = [
  SERP_RANK_DROP_RULE_ID,
  SERP_AIO_CITATION_LOST_RULE_ID,
  SERP_NEW_TOP_DOMAIN_RULE_ID,
  SERP_SITELINKS_CHANGED_RULE_ID,
] as const;
export type SerpPanelRuleId = (typeof SERP_PANEL_RULE_IDS)[number];

/** How many calendar weeks before the judged one must each hold a readable
 * reading. */
export const SERP_BASELINE_READINGS = 4;
/** How far back, in whole days before the judged reading, those readings may
 * sit: four weekly runs plus three days for a run that landed late. */
export const SERP_BASELINE_WINDOW_DAYS = 31;
/** Places below the baseline median at which the rank rule fires. */
export const SERP_RANK_DROP_PLACES = 3;
/** Baseline readings that must have cited the asset, the newest among them,
 * for a missing citation to count as lost rather than as overview churn. */
export const SERP_CITATION_HELD_READINGS = 3;
/** Baseline readings with a result of ours that must agree on sitelinks before
 * a change from that state is news. */
export const SERP_SITELINK_SETTLED_READINGS = 3;

/** One weekly reading of one tracked query on one device. */
export interface SerpPanelReading {
  /** The collection's `report_date`, YYYY-MM-DD. */
  date: string;
  /** False when the result page could not be read: the provider returned
   * nothing, or the run's organic results collapsed to Google's own pages.
   * Every other field of an unreadable reading is ignored. */
  readable: boolean;
  /** Our best position; null is "no result inside the tracked depth". */
  bestRank: number | null;
  /** The depth the run paid for; null when the archive did not record it. */
  trackedDepth: number | null;
  /** null is unknown: the overview did not load. */
  aioPresent: boolean | null;
  aioCitesUs: boolean | null;
  /** The first three organic domains, in rank order; empty when unknown. */
  top3Domains: readonly string[];
  /** null is "no result of ours to carry sitelinks". */
  sitelinksUs: boolean | null;
}

/** One (query, device) and its readings, in any order. */
export interface SerpPanelSeries {
  query: string;
  device: string;
  /** True for a brand or navigational term. The sitelink rule judges only
   * these; null (not known) leaves it quiet. */
  brandQuery: boolean | null;
  readings: readonly SerpPanelReading[];
}

export interface SerpPanelFlag {
  severity: 'info' | 'warn';
  kind: 'anomaly';
  /** The condition's identity: one open alert per query and device. */
  metric: string;
  message: string;
}

/** The shape of `RuleVerdict` in rules.ts: 'fired' persists a flag, 'ok' is
 * judged and quiet, 'not-applicable' could not be judged. */
export interface SerpPanelVerdict {
  ruleId: SerpPanelRuleId;
  outcome: 'fired' | 'ok' | 'not-applicable';
  /** What the rule read, kept with a flag so a firing can be audited. */
  inputs: Record<string, unknown>;
  flag?: SerpPanelFlag;
}

const DAY_MS = 86_400_000;

function daysBefore(earlier: string, later: string): number {
  return Math.round((Date.parse(`${later}T00:00:00Z`) - Date.parse(`${earlier}T00:00:00Z`)) / DAY_MS);
}

function domainOf(value: string): string {
  return value.trim().toLowerCase().replace(/^www\./u, '');
}

/** The Monday (UTC) that starts the calendar week holding `date`. */
function weekOf(date: string): string {
  const ms = Date.parse(`${date}T00:00:00Z`);
  const sinceMonday = (new Date(ms).getUTCDay() + 6) % 7;
  return new Date(ms - sinceMonday * DAY_MS).toISOString().slice(0, 10);
}

/** The judged reading and the readable readings before it, newest first. One
 * reading per date: the first one given wins, as the panel readers in
 * scripts/signal-insights.mjs do. The baseline keeps one reading per calendar
 * week, the newest, from the weeks before the judged one: a run collected on
 * demand between weekly runs adds no week, so four runs on consecutive days
 * are one week of history, and a weekly run that landed a few days late still
 * fills its own week. */
export function serpPanelBaseline(series: SerpPanelSeries): { current: SerpPanelReading | null; baseline: SerpPanelReading[] } {
  const byDate = new Map<string, SerpPanelReading>();
  for (const reading of series.readings) {
    if (/^\d{4}-\d{2}-\d{2}$/u.test(reading.date) && !byDate.has(reading.date)) byDate.set(reading.date, reading);
  }
  const ordered = [...byDate.values()].sort((left, right) => right.date.localeCompare(left.date));
  const [current = null, ...earlier] = ordered;
  if (current === null) return { current, baseline: [] };
  const weeks = new Set([weekOf(current.date)]);
  const baseline: SerpPanelReading[] = [];
  for (const reading of earlier) {
    if (baseline.length === SERP_BASELINE_READINGS) break;
    if (!reading.readable || daysBefore(reading.date, current.date) > SERP_BASELINE_WINDOW_DAYS) continue;
    const week = weekOf(reading.date);
    if (weeks.has(week)) continue;
    weeks.add(week);
    baseline.push(reading);
  }
  return { current, baseline };
}

function metricOf(series: SerpPanelSeries): string {
  return `${series.query} (${series.device})`;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** Why a series cannot be judged at all, or null when it can. */
function unjudgeable(current: SerpPanelReading | null, baseline: readonly SerpPanelReading[]): string | null {
  if (current === null) return 'no reading';
  if (!current.readable) return 'the newest result page could not be read';
  if (baseline.length < SERP_BASELINE_READINGS) {
    return `${baseline.length} of ${SERP_BASELINE_READINGS} calendar weeks with a readable reading in the ${SERP_BASELINE_WINDOW_DAYS} days before it`;
  }
  return null;
}

function common(series: SerpPanelSeries, current: SerpPanelReading | null, baseline: readonly SerpPanelReading[]) {
  return {
    query: series.query,
    device: series.device,
    date: current?.date ?? null,
    baselineDates: baseline.map((reading) => reading.date),
  };
}

/**
 * The rank rule (warn/anomaly): the newest position is at least
 * {@link SERP_RANK_DROP_PLACES} places below the median of the four baseline
 * positions. A newest reading with no result inside the tracked depth counts
 * as one place past that depth, the best it could be; a baseline week with no
 * result inside the depth leaves the median unknown, so the rule is quiet.
 */
export function serpRankDrop(series: SerpPanelSeries): SerpPanelVerdict {
  const ruleId = SERP_RANK_DROP_RULE_ID;
  const { current, baseline } = serpPanelBaseline(series);
  const inputs: Record<string, unknown> = { ...common(series, current, baseline), threshold: SERP_RANK_DROP_PLACES };
  const reason = unjudgeable(current, baseline);
  if (reason !== null || current === null) return { ruleId, outcome: 'not-applicable', inputs: { ...inputs, reason } };
  const baselineRanks = baseline.map((reading) => reading.bestRank);
  inputs.baselineRanks = baselineRanks;
  if (baselineRanks.some((rank) => rank === null)) {
    return { ruleId, outcome: 'not-applicable', inputs: { ...inputs, reason: 'a baseline week had no result inside the tracked depth' } };
  }
  const outsideDepth = current.bestRank === null;
  if (outsideDepth && current.trackedDepth === null) {
    return { ruleId, outcome: 'not-applicable', inputs: { ...inputs, reason: 'no result inside an unrecorded depth' } };
  }
  const rank = current.bestRank ?? current.trackedDepth! + 1;
  const baselineMedian = median(baselineRanks as number[]);
  const placesLost = rank - baselineMedian;
  Object.assign(inputs, { rank, outsideDepth, baselineMedian, placesLost });
  if (placesLost < SERP_RANK_DROP_PLACES) return { ruleId, outcome: 'ok', inputs };
  const where = outsideDepth
    ? `is below position ${current.trackedDepth}, at least ${placesLost} places`
    : `is at position ${rank}, ${placesLost} places`;
  return {
    ruleId,
    outcome: 'fired',
    inputs,
    flag: {
      severity: 'warn',
      kind: 'anomaly',
      metric: metricOf(series),
      message: `This site's result for "${series.query}" on ${series.device} ${where} below its four-week median of ${baselineMedian}.`,
    },
  };
}

/**
 * The citation rule (warn/anomaly): an AI Overview is on the newest page and
 * does not cite the asset, where the newest baseline reading and at least
 * {@link SERP_CITATION_HELD_READINGS} of the four cited it. An overview that
 * is gone is a different fact and stays quiet; an overview that did not load
 * is unknown.
 */
export function serpAioCitationLost(series: SerpPanelSeries): SerpPanelVerdict {
  const ruleId = SERP_AIO_CITATION_LOST_RULE_ID;
  const { current, baseline } = serpPanelBaseline(series);
  const inputs: Record<string, unknown> = common(series, current, baseline);
  const reason = unjudgeable(current, baseline);
  if (reason !== null || current === null) return { ruleId, outcome: 'not-applicable', inputs: { ...inputs, reason } };
  const baselineCited = baseline.map((reading) => reading.aioCitesUs);
  const citedWeeks = baselineCited.filter((cited) => cited === true).length;
  Object.assign(inputs, { baselineCited, aioPresent: current.aioPresent, aioCitesUs: current.aioCitesUs });
  if (baselineCited[0] !== true || citedWeeks < SERP_CITATION_HELD_READINGS) {
    return { ruleId, outcome: 'not-applicable', inputs: { ...inputs, reason: 'the asset held no citation over the baseline' } };
  }
  if (current.aioPresent === null || (current.aioPresent && current.aioCitesUs === null)) {
    return { ruleId, outcome: 'not-applicable', inputs: { ...inputs, reason: 'the newest overview did not load' } };
  }
  if (!current.aioPresent || current.aioCitesUs === true) return { ruleId, outcome: 'ok', inputs };
  return {
    ruleId,
    outcome: 'fired',
    inputs,
    flag: {
      severity: 'warn',
      kind: 'anomaly',
      metric: metricOf(series),
      message: `The AI Overview for "${series.query}" on ${series.device} no longer cites this site; it did in ${citedWeeks} of the previous ${baseline.length} weeks.`,
    },
  };
}

/**
 * The position-1 rule (info/anomaly): the newest first organic domain held
 * position 1 in none of the four baseline weeks. The asset taking position 1
 * itself is not this rule's news.
 */
export function serpNewTopDomain(series: SerpPanelSeries): SerpPanelVerdict {
  const ruleId = SERP_NEW_TOP_DOMAIN_RULE_ID;
  const { current, baseline } = serpPanelBaseline(series);
  const inputs: Record<string, unknown> = common(series, current, baseline);
  const reason = unjudgeable(current, baseline);
  if (reason !== null || current === null) return { ruleId, outcome: 'not-applicable', inputs: { ...inputs, reason } };
  const top = current.top3Domains[0] ? domainOf(current.top3Domains[0]) : null;
  const baselineTop = baseline.map((reading) => (reading.top3Domains[0] ? domainOf(reading.top3Domains[0]) : null));
  Object.assign(inputs, { top, baselineTop });
  if (top === null || baselineTop.some((domain) => domain === null)) {
    return { ruleId, outcome: 'not-applicable', inputs: { ...inputs, reason: 'a reading named no first result' } };
  }
  if (current.bestRank === 1 || baselineTop.includes(top)) return { ruleId, outcome: 'ok', inputs };
  return {
    ruleId,
    outcome: 'fired',
    inputs,
    flag: {
      severity: 'info',
      kind: 'anomaly',
      metric: metricOf(series),
      message: `${top} took position 1 for "${series.query}" on ${series.device}; it held it in none of the previous ${baseline.length} weeks.`,
    },
  };
}

/**
 * The sitelink rule (info/anomaly), brand queries only: the newest reading's
 * sitelinks differ from the state at least
 * {@link SERP_SITELINK_SETTLED_READINGS} baseline weeks agreed on. A week with
 * no result of ours inside the tracked depth has no sitelink state and is
 * skipped; baseline weeks that disagree leave no settled state to change from.
 */
export function serpSitelinksChanged(series: SerpPanelSeries): SerpPanelVerdict {
  const ruleId = SERP_SITELINKS_CHANGED_RULE_ID;
  const { current, baseline } = serpPanelBaseline(series);
  const inputs: Record<string, unknown> = { ...common(series, current, baseline), brandQuery: series.brandQuery };
  if (series.brandQuery !== true) {
    return { ruleId, outcome: 'not-applicable', inputs: { ...inputs, reason: 'not known to be a brand query' } };
  }
  const reason = unjudgeable(current, baseline);
  if (reason !== null || current === null) return { ruleId, outcome: 'not-applicable', inputs: { ...inputs, reason } };
  const observed = baseline.map((reading) => reading.sitelinksUs).filter((state): state is boolean => state !== null);
  Object.assign(inputs, { baselineSitelinks: baseline.map((reading) => reading.sitelinksUs), sitelinksUs: current.sitelinksUs });
  if (observed.length < SERP_SITELINK_SETTLED_READINGS || observed.some((state) => state !== observed[0])) {
    return { ruleId, outcome: 'not-applicable', inputs: { ...inputs, reason: 'no settled sitelink state over the baseline' } };
  }
  if (current.sitelinksUs === null) {
    return { ruleId, outcome: 'not-applicable', inputs: { ...inputs, reason: 'no result of ours inside the tracked depth' } };
  }
  if (current.sitelinksUs === observed[0]) return { ruleId, outcome: 'ok', inputs };
  const change = current.sitelinksUs ? 'now shows sitelinks' : 'no longer shows sitelinks';
  return {
    ruleId,
    outcome: 'fired',
    inputs,
    flag: {
      severity: 'info',
      kind: 'anomaly',
      metric: metricOf(series),
      message: `This site's result for "${series.query}" on ${series.device} ${change}, after ${observed.length} weeks without that change.`,
    },
  };
}

/** Every rule over every series, in rule order within each series. */
export function evaluateSerpPanelAlerts(series: readonly SerpPanelSeries[]): SerpPanelVerdict[] {
  return series.flatMap((one) => [serpRankDrop(one), serpAioCitationLost(one), serpNewTopDomain(one), serpSitelinksChanged(one)]);
}

/** A flattened `dataforseo-serp-panel.csv` row, as its columns read. */
export type SerpPanelRow = Readonly<Record<string, unknown>>;

function cell(row: SerpPanelRow, key: string): string {
  const value = row[key];
  return value === undefined || value === null ? '' : String(value).trim();
}

function threeState(value: string): boolean | null {
  return value === 'true' ? true : value === 'false' ? false : null;
}

function wholeNumber(value: string): number | null {
  if (!/^\d+$/u.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

/**
 * Group flattened panel rows into one series per (query, device). A row with
 * an empty `organic_results` was billed and unanswered; a date in
 * `unreadableDates` (such as one `assessSerpOrganicQuality` in
 * scripts/panel-serp-organic.mts called suspect) is unreadable on every query.
 * A row naming no device is desktop. `brandQueries` holds the brand terms,
 * compared ignoring case; left out, every series' brand state is unknown.
 */
export function serpPanelSeries(
  rows: readonly SerpPanelRow[],
  options: { unreadableDates?: ReadonlySet<string>; brandQueries?: ReadonlySet<string> } = {},
): SerpPanelSeries[] {
  const brand = options.brandQueries
    ? new Set([...options.brandQueries].map((query) => query.trim().toLocaleLowerCase('en-US')))
    : null;
  const series = new Map<string, SerpPanelSeries & { readings: SerpPanelReading[] }>();
  for (const row of rows) {
    const query = cell(row, 'query');
    if (!query) continue;
    const device = cell(row, 'device').toLocaleLowerCase('en-US') || 'desktop';
    const normalized = query.toLocaleLowerCase('en-US');
    const key = `${normalized}\u0000${device}`;
    const entry = series.get(key) ?? {
      query,
      device,
      brandQuery: brand === null ? null : brand.has(normalized),
      readings: [],
    };
    const date = cell(row, 'report_date');
    entry.readings.push({
      date,
      readable: cell(row, 'organic_results') !== '' && !(options.unreadableDates?.has(date) ?? false),
      bestRank: wholeNumber(cell(row, 'best_rank')),
      trackedDepth: wholeNumber(cell(row, 'tracked_depth')),
      aioPresent: threeState(cell(row, 'aio_present')),
      aioCitesUs: threeState(cell(row, 'aio_cites_us')),
      top3Domains: cell(row, 'top3_domains').split('|').map((domain) => domain.trim()).filter(Boolean),
      sitelinksUs: threeState(cell(row, 'sitelinks_us')),
    });
    series.set(key, entry);
  }
  return [...series.values()];
}
