/** Portable PostHog archive shape. No schema library, storage, or runtime globals. */
// ── The PostHog families and their row fields ───────────────────────────────
// One definition for two runtimes: the collector's zod row schemas
// (`posthog.ts`) must name exactly these fields, and the plain-Node flattener
// (`scripts/signal-archive.mjs`) reads the generated `.mjs` sibling.
//
// `grain` is what one row of that family counts ("one row per day", "per event
// name"); the flattener writes it as each CSV row's `row_grain`. `fields` are
// the contract row's own keys, in declaration order. The flattened CSV sorts
// its columns, so this order is for readers of this file, not the CSV.

/** The families, in the order a run collects them. */
export const POSTHOG_FAMILIES = [
  'web-daily',
  'events',
  'exceptions',
  'rageclicks',
  'web-vitals',
  'inp-targets',
  'funnels',
] as const;
export type PosthogFamily = (typeof POSTHOG_FAMILIES)[number];

export interface PosthogFamilyRow {
  readonly grain: string;
  readonly fields: readonly string[];
}

/** Every family's row grain and contract fields. */
export const POSTHOG_FAMILY_ROWS = {
  'web-daily': { grain: 'day', fields: ['date', 'pageviews', 'people', 'sessions', 'estimatedPageviews', 'estimatedSessions', 'sampledEvents'] },
  events: { grain: 'event', fields: ['event', 'count', 'people', 'firstSeen', 'lastSeen', 'estimatedCount', 'sampledEvents'] },
  exceptions: {
    grain: 'exception-message',
    fields: ['type', 'message', 'count', 'people', 'sessions', 'maxPerSession', 'hasSourceFile', 'topPath', 'topBrowser'],
  },
  rageclicks: {
    grain: 'page-element',
    fields: ['path', 'tag', 'text', 'attr', 'clicks', 'people', 'desktopClicks', 'mobileClicks', 'tabletClicks', 'pagePeople',
      'estimatedClicks', 'estimatedDesktopClicks', 'estimatedMobileClicks', 'estimatedTabletClicks', 'sampledEvents'],
  },
  'web-vitals': {
    grain: 'page-device-os',
    fields: ['path', 'device', 'os', 'lcpP75', 'inpP75', 'clsP75', 'fcpP75', 'measurements'],
  },
  'inp-targets': {
    grain: 'page-device-os-element',
    fields: ['path', 'device', 'os', 'target', 'interactionType', 'measurements', 'inpP75', 'inputDelayP75',
      'processingP75', 'presentationDelayP75'],
  },
  funnels: { grain: 'funnel-step', fields: ['funnelId', 'name', 'step', 'event', 'path', 'people', 'sampledEvents', 'definitionId'] },
} as const satisfies Readonly<Record<PosthogFamily, PosthogFamilyRow>>;

/** The contract field names of one family's rows. */
export type PosthogFamilyField<F extends PosthogFamily> = (typeof POSTHOG_FAMILY_ROWS)[F]['fields'][number];

/** How a funnel's people are counted: each person once, at a step reached
 * after the steps before it, with the whole window to finish. A change to the
 * funnels query that would count the same events differently takes a new name
 * here, and results under the two names are never compared. */
export const POSTHOG_FUNNEL_COUNTING = 'people-in-order-within-window/1';

/**
 * What one funnel result measured, as text two results are compared by: the
 * counting rule, the window's length and the ordered steps. The funnel's name
 * is not part of it. An exact description rather than a hash, so a reader can
 * see which steps a stored count belongs to.
 */
export function posthogFunnelDefinitionId(
  steps: readonly { readonly event: string; readonly path?: string | null }[],
  window: { readonly start: string; readonly end: string },
): string {
  return JSON.stringify({
    counting: POSTHOG_FUNNEL_COUNTING,
    windowDays: Math.round((Date.parse(`${window.end}T00:00:00Z`) - Date.parse(`${window.start}T00:00:00Z`)) / 86_400_000) + 1,
    steps: steps.map((step) => ({ event: step.event, path: step.path || null })),
  });
}
