import { DATAFORSEO_DEPTH_BOUNDED_REPORTS } from './dataforseo.js';
import { POSTHOG_DEPTH_BOUNDED_REPORTS } from './posthog.js';

/** The reports of `integration` whose truncation is their own depth, not an
 * incomplete report (`DATAFORSEO_DEPTH_BOUNDED_REPORTS`). */
export function depthBoundedReports(integration: string): readonly string[] {
  if (integration === 'dataforseo') return DATAFORSEO_DEPTH_BOUNDED_REPORTS;
  if (integration === 'posthog') return POSTHOG_DEPTH_BOUNDED_REPORTS;
  return [];
}
