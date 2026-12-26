// How much a finding's traffic could change in a month: one conversion for each
// kind of finding whose reports can say. The analysis states the traffic, and
// the Tower multiplies it by the product's own revenue rate.
//
// Every conversion has the same shape: what the reports counted, what the same
// product already gets where the problem is absent, and half of the difference
// over a month. A kind without an entry has no such comparison: it reports a
// fault, a mix or a movement, and nothing measured says how many visits a fix
// would bring. It carries no estimate, which is not an estimate of zero.
//
// Authored TypeScript: `pnpm generate` writes the `.mjs` and `.d.mts`
// beside it.

/** The days an estimate covers, wherever a figure says "a month". */
export const ESTIMATE_DAYS = 30;

/** The part of a gap an estimate counts. A fix rarely closes a gap whole. */
export const GAP_SHARE = 0.5;

/** A month is not read off less than a week: weekdays and weekends differ. */
const ESTIMATE_MIN_DAYS = 7;

/** Fewer results than this have no usual click rate: one brand name among them
 * would set it. */
const USUAL_RATE_MIN_RESULTS = 3;

export type TrafficUnit = 'sessions' | 'pageViews';

/** An estimate, never a measurement. */
export interface FindingTraffic {
  unit: TrafficUnit;
  /** Whole sessions or page views a month, always above zero. */
  perMonth: number;
  /** The figures behind it, so a reader can work it out again. */
  basis: string;
}

/** Impressions and clicks over `days`, and the click rate they are held to.
 * One click from search counts as one session. */
export interface ClickGap {
  impressions: number;
  clicks: number;
  /** 0 to 1. Null when the reports state none, which leaves no estimate. */
  rate: number | null;
  days: number;
}

const COUNT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const PER_VISIT = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const RATE = new Intl.NumberFormat('en-US', { style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1 });

/** Half of what is missing, over a month. Null where nothing is missing. */
function halfTheGap(unit: TrafficUnit, counted: number, reachable: number, days: number, basis: string): FindingTraffic | null {
  const perMonth = Math.round(((reachable - counted) * GAP_SHARE * ESTIMATE_DAYS) / days);
  return Number.isSafeInteger(perMonth) && perMonth > 0
    ? { unit, perMonth, basis: `${basis} The estimate is half of the difference over ${ESTIMATE_DAYS} days.` }
    : null;
}

function missedClicks({ impressions, clicks, rate, days }: ClickGap, rateOf: string): FindingTraffic | null {
  if (rate === null || days < ESTIMATE_MIN_DAYS) return null;
  const reachable = impressions * rate;
  return halfTheGap('sessions', clicks, reachable, days,
    `${COUNT.format(impressions)} impressions in ${COUNT.format(days)} days brought ${COUNT.format(clicks)} clicks. ` +
    `At ${RATE.format(rate)}, ${rateOf}, they would bring ${COUNT.format(reachable)}.`);
}

/** The conversion for each kind of finding, by the finding's key. */
export const FINDING_TRAFFIC = {
  'search-striking-distance': (gap: ClickGap) =>
    missedClicks(gap, 'the usual click rate of this product’s Google results above position 4'),
  'bing-search-opportunity': (gap: ClickGap) =>
    missedClicks(gap, 'the usual click rate of this product’s Bing results above position 4'),
  'query-language-drift': (gap: ClickGap) =>
    missedClicks(gap, 'the click rate in this product’s other countries'),
  'device-ctr-gap': (gap: ClickGap) =>
    missedClicks(gap, 'the click rate on the other device'),
  /** DataForSEO models searches and visits by the month. */
  'dataforseo-ranking-opportunity': ({ searches, visits, rate }: { searches: number; visits: number; rate: number | null }) =>
    rate === null ? null : halfTheGap('sessions', visits, searches * rate, ESTIMATE_DAYS,
      `DataForSEO estimates ${COUNT.format(searches)} searches and ${COUNT.format(visits)} visits a month. ` +
      `At ${RATE.format(rate)}, its usual visit rate for this product’s results in the top 3, they would bring ${COUNT.format(searches * rate)}.`),
  'dataforseo-ranking-loss': ({ visitsBefore, visits }: { visitsBefore: number; visits: number }) =>
    halfTheGap('sessions', visits, visitsBefore, ESTIMATE_DAYS,
      `DataForSEO estimated ${COUNT.format(visitsBefore)} visits a month at the earlier rank and ${COUNT.format(visits)} now.`),
  /** Page views, not sessions: the visits are already there. */
  'landing-page-depth': ({ sessions, pageViews, rate, days }: { sessions: number; pageViews: number; rate: number | null; days: number }) =>
    rate === null || days < ESTIMATE_MIN_DAYS ? null : halfTheGap('pageViews', pageViews, sessions * rate, days,
      `${COUNT.format(sessions)} visits starting on this page in ${COUNT.format(days)} days viewed ${COUNT.format(pageViews)} pages. ` +
      `At ${PER_VISIT.format(rate)} a visit, the middle of this product’s landing pages, they would view ${COUNT.format(sessions * rate)}.`),
};

export type TrafficFindingKey = keyof typeof FINDING_TRAFFIC;

/** The middle of the rates a product's own best-placed results get, or null
 * with too few of them to call any rate usual. */
export function usualRate(rates: readonly number[]): number | null {
  if (rates.length < USUAL_RATE_MIN_RESULTS) return null;
  const sorted = [...rates].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** A saved estimate as it was written, or null for anything else. */
export function readFindingTraffic(value: unknown): FindingTraffic | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const { unit, perMonth, basis } = value as Partial<FindingTraffic>;
  return (unit === 'sessions' || unit === 'pageViews') && typeof perMonth === 'number'
    && Number.isSafeInteger(perMonth) && perMonth > 0 && typeof basis === 'string' && basis !== ''
    ? { unit, perMonth, basis } : null;
}
