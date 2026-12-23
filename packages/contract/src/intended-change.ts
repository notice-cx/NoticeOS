/** A lasting change on a site that an operator can accept as the new normal. */
export type IntendedChangeKind =
  | 'sitemap-size'
  | 'home-words'
  | 'security-headers'
  | 'page-missing'
  | 'page-hidden'
  | 'crawler-directives';

export interface IntendedChange {
  kind: IntendedChangeKind;
  /** What the alert shows, as one comparable value. An acceptance names it, so
   * a press on an old screen never accepts a reading made since. */
  shown: string;
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const texts = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

/** Evidence from outside the site itself that a page should work. A page the
 * sitemap lists contradicts the site, which accepting the alert would not settle. */
const ACCEPTABLE_EVIDENCE: ReadonlySet<unknown> = new Set(['earlier-check', 'visits', 'search-visits']);

function change(kind: IntendedChangeKind, ...values: (string | number)[]): IntendedChange {
  return { kind, shown: [kind, ...values.map(String).sort()].join(' ') };
}

/**
 * The change an alert reports, when an operator can accept it: later checks
 * then compare with what the alert showed. Null when there is nothing to accept
 * and a condition that still holds alerts again.
 *
 * The Tower reads this to word the action and the checks read it to choose what
 * to compare with, so the button never promises what a check does not do.
 */
export function intendedChange(
  ruleId: string,
  inputs: Record<string, unknown> | null,
): IntendedChange | null {
  switch (ruleId) {
    case 'hygiene-sitemap':
      return inputs?.reason === 'count-collapse' && isCount(inputs.urls) ? change('sitemap-size', inputs.urls) : null;
    case 'hygiene-html-depth':
      return isCount(inputs?.words) ? change('home-words', inputs.words) : null;
    case 'hygiene-security-headers': {
      const missing = texts(inputs?.missing_headers);
      return missing.length > 0 ? change('security-headers', ...missing) : null;
    }
    case 'hygiene-page-structure': {
      if (!ACCEPTABLE_EVIDENCE.has(inputs?.expected_by)) return null;
      const failures = texts(inputs?.failures);
      if (failures.includes('http-404') || failures.includes('http-410')) return change('page-missing');
      return failures.includes('noindex') ? change('page-hidden') : null;
    }
    case 'hygiene-page-directives': {
      const blocked = texts(inputs?.blocked_urls);
      return blocked.length > 0 ? change('crawler-directives', ...blocked) : null;
    }
    default:
      return null;
  }
}
