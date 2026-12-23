/** A lasting change on a site that an operator can accept as the new normal. */
export type IntendedChange =
  | 'sitemap-size'
  | 'home-words'
  | 'security-headers'
  | 'page-missing'
  | 'page-hidden';

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * The change an alert reports, when resolving it accepts that change: later
 * checks compare with what the alert showed. Null when resolving accepts
 * nothing and a condition that still holds alerts again.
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
      return inputs?.reason === 'count-collapse' && isCount(inputs.urls) ? 'sitemap-size' : null;
    case 'hygiene-html-depth':
      return isCount(inputs?.words) ? 'home-words' : null;
    case 'hygiene-security-headers':
      return Array.isArray(inputs?.missing_headers) && inputs.missing_headers.length > 0 ? 'security-headers' : null;
    case 'hygiene-page-structure': {
      // A page the sitemap lists contradicts the site itself, which accepting
      // the alert would not settle.
      if (inputs?.expected_by !== 'earlier-check' || !Array.isArray(inputs.failures)) return null;
      const failures = inputs.failures as unknown[];
      if (failures.includes('http-404') || failures.includes('http-410')) return 'page-missing';
      return failures.includes('noindex') ? 'page-hidden' : null;
    }
    default:
      return null;
  }
}
