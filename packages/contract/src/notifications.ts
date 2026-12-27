/** What the OS interrupts the operator about, declared once: the notifier
 * (`workers/ingest/src/notifier.ts`) decides what to send from it, and the
 * Integrations card tells the operator what the credential is for from it.
 * The list is the minimum: something the operator would want to know before
 * they next open the Tower. A warning is not that. */

/** The conditions worth a message. */
export type NotifiedCondition =
  /**
   * An alert that is open, `error`-severity, and new. Never every alert, never
   * a digest of the open set: one line per firing the OS had not already
   * mentioned.
   */
  | 'open-error'
  /**
   * A provider credential whose last use did not work — the Failing state the
   * Integrations card leads with. Not an alert, because `flags.asset` is `NOT
   * NULL` and a portfolio-shared credential is a statement about no single
   * asset. Worth interrupting for because a stopped collector is silent.
   */
  | 'source-failing'
  | 'daily-mediavine-revenue';

/** Stored event identity is stable across upgrades so queued and sent rows remain usable. */
export const DAILY_REVENUE = 'daily-mediavine-revenue';

export interface NotificationRule {
  id: NotifiedCondition;
  /** What lands in the channel, as a label ("New error alert"). Rendered on
   * the provider card, so what it promises is what the sender sends. */
  label: string;
  /** How often one of them arrives ("Each alert", "Once"), drawn beside the
   * label. */
  cadence: string;
}

export const NOTIFIED_CONDITIONS: readonly NotificationRule[] = [
  // One line per new error alert on any site, never a digest.
  { id: 'open-error', label: 'New error alert', cadence: 'Each alert' },
  // Once, when a data source stops working.
  { id: 'source-failing', label: 'Data source stops working', cadence: 'Once' },
] as const;

/**
 * The most events one leased delivery carries. Remaining events stay pending
 * for another bounded message; only delivered events receive a receipt.
 */
export const NOTIFY_BATCH_CAP = 10;

/**
 * How recently a condition must have arisen to be worth interrupting for. A
 * notifier with no horizon replays history: the first tick after a broken
 * webhook is fixed would deliver every open error the store has ever held.
 */
export const NOTIFY_WINDOW_HOURS = 24;

/** The queue key predates named destinations. Preserve pending events and receipts. */
export const NOTIFICATION_CHANNEL = 'discord';

export { MAX_WEBHOOKS, NOTIFICATION_ROUTES, webhookLabelValid, type NotificationRoute, type WebhookFormat, type WebhookRouting } from './provider-requests.mjs';
