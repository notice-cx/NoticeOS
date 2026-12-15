/** What the ingest's provider calls and `pnpm creds:check` both send, so the
 * checker and the running lane judge one credential the same way. */

/**
 * Honest identification with a contact URL, and a product token distinct enough
 * that a calendar operator reading their logs can tell this read apart.
 */
export const CALENDAR_USER_AGENT =
  'NoticeOS-Calendar/1.0 (+https://www.notice.cx; operator dashboard read)';

/** An origin that content-negotiates answers a different `accept` differently. */
export const CALENDAR_ACCEPT = 'text/calendar, text/plain;q=0.5';

/** Per-feed ceiling. One feed's slow origin must not hold the Wall's poll, and
 * a tighter one would call a slow-but-working feed dead. */
export const CALENDAR_REQUEST_TIMEOUT_MS = 10_000;

/** A calendar past this is likelier a feed URL pointed at something else. */
export const CALENDAR_RESPONSE_BYTE_LIMIT = 4 * 1024 * 1024;

/** A string field of an object `CALENDAR_FEEDS` entry, or null. */
export function calendarFeedField(value: unknown, field: string): string | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const read = (value as Record<string, unknown>)[field];
  return typeof read === 'string' ? read : null;
}

/** Identify a webhook test separately from a real alert. */
export const DISCORD_TEST_MESSAGE = 'Notice connection test';
export const MAX_WEBHOOKS = 8;

export const NOTIFICATION_ROUTES = {
  backup: 'Backup failures and missed backups',
  errors: 'Other error alerts',
  sources: 'Data source failures',
  revenue: 'Daily revenue',
} as const;

export type NotificationRoute = keyof typeof NOTIFICATION_ROUTES;
export type WebhookFormat = 'discord' | 'slack';

/** Only these non-secret fields can travel back to the editor. */
export interface WebhookRouting {
  destinations: { id: string; label: string; format: WebhookFormat }[];
  routes: { default: string } & Partial<Record<NotificationRoute, string>>;
}

export function webhookLabelValid(label: string): boolean {
  return /^[\p{L}\p{N} #._()&-]{1,48}$/u.test(label) && label.trim().length > 0;
}
