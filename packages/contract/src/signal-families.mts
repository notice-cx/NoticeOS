/** Report family names the collectors own, portable so plain-Node scripts read the generated `.mjs` sibling instead of a copy. */

// ── DataForSEO (the family contract itself is dataforseo.ts) ────────────────

export const DATAFORSEO_BASE_REPORTS = [
  'ranked-keywords',
  'backlinks-summary',
  'backlinks-new-lost',
  'backlinks-referring-domains',
  'backlinks-anchors',
] as const;

export const DATAFORSEO_PANEL_REPORT = 'serp-panel' as const;

/** The reports that start from the competitor report of an earlier day, so a
 * site's first collection never buys them. */
export const DATAFORSEO_COMPETITOR_REPORTS = ['competitor-terms', 'competitor-questions'] as const;

/**
 * Families on a slower-than-weekly cadence, collected by the same sweep but
 * not part of the weekly collection identity above: a 28-day family is
 * legitimately absent from three `report_date`s out of four, so grading
 * against it would call three weeks in four incomplete.
 */
export const DATAFORSEO_PERIODIC_REPORTS = [
  'keyword-ideas',
  'serp-competitors',
  'llm-mentions-google',
  'llm-mentions-chatgpt',
  ...DATAFORSEO_COMPETITOR_REPORTS,
] as const;

/** Whether Google AI Mode links to a site for each search the site tracks. A
 * site is asked about only when its own list of reports names this one: a run
 * that means every report leaves it out. */
export const DATAFORSEO_AI_MODE_REPORT = 'ai-mode' as const;

// ── GA4 visitor reports ─────────────────────────────────────────────────────

/** The two GA4 reports that describe visitors by screen, browser and source.
 * They are the only reports whose past days can be asked for by hand. */
export const GA4_VISITOR_REPORTS = ['visitor-devices', 'visitor-landings'] as const;
export type Ga4VisitorReport = typeof GA4_VISITOR_REPORTS[number];
export const isGa4VisitorReport = (value: unknown): value is Ga4VisitorReport =>
  GA4_VISITOR_REPORTS.some((report) => report === value);

/** The most days one request for past days may cover. */
export const GA4_PAST_DAYS_MAX = 31;
const DAY_MS = 86_400_000;
const isDay = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(value)
  && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);

/** The newest day a GA4 report can be collected for. After 12:15 UTC the
 * previous UTC date is complete for continental-US property time zones; before
 * that, the date before it is. */
export function newestCompletedDay(nowMs: number): string {
  const now = new Date(nowMs);
  const offset = now.getUTCHours() * 60 + now.getUTCMinutes() < 12 * 60 + 15 ? 2 : 1;
  return new Date(Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00Z`) - offset * DAY_MS).toISOString().slice(0, 10);
}

/** Why these past days cannot be collected, in words for the person asking, or
 * null when they can. */
export function pastDaysRefusal(start: unknown, end: unknown, nowMs: number): string | null {
  if (!isDay(start) || !isDay(end)) return 'Give the first and last day as YYYY-MM-DD.';
  if (start > end) return 'The first day must not be after the last day.';
  const newest = newestCompletedDay(nowMs);
  if (end > newest) return `The last day must be over. The newest day that can be collected is ${newest}.`;
  if ((Date.parse(end) - Date.parse(start)) / DAY_MS >= GA4_PAST_DAYS_MAX) return `Ask for at most ${GA4_PAST_DAYS_MAX} days at a time.`;
  return null;
}

/** Every day from `start` to `end`, both included, oldest first. */
export function pastDays(start: string, end: string): string[] {
  const days: string[] = [];
  for (let at = Date.parse(`${start}T00:00:00Z`); at <= Date.parse(`${end}T00:00:00Z`); at += DAY_MS) {
    days.push(new Date(at).toISOString().slice(0, 10));
  }
  return days;
}

/** Why a request for past days stopped before its last day. */
export type PastDaysStop = 'time' | 'allowance' | 'sign-in' | 'connection' | 'refused';

/** What one request for past days did for one report. A day already saved is
 * not read again, so asking again reads only the days in `missing`. */
export interface PastDaysResult {
  asset: string;
  report: Ga4VisitorReport;
  start: string;
  end: string;
  alreadySaved: number;
  collected: number;
  missing: string[];
  stopped: PastDaysStop | null;
  /** The collector's own code for the last failed day. */
  code: string | null;
}

// ── Bing AI Performance ─────────────────────────────────────────────────────

/** These rows are Bing Webmaster Tools (same account, same verified site), so
 * they share the integration and are told apart by report family. */
export const BING_AI_INTEGRATION = 'bing-webmaster';

/** The five exports of Bing's AI Performance report: no cron produces them,
 * an operator drops each file by hand. */
export const BING_AI_REPORTS = [
  'ai-overview',
  'ai-queries',
  'ai-pages',
  'ai-topics',
  'ai-opportunity-queries',
] as const;
export type BingAiReport = (typeof BING_AI_REPORTS)[number];
