import { isUnusedSource, type SourceReading } from "@shared/connection-status";
import type { HealthState } from "./health-state";

/** Uptime is automatic. An empty slot before the first check has no status
 * to show. Retain earlier checks, including stale or offline readings. */
export function showSourceStatus(source: SourceReading): boolean {
  if (isUnusedSource(source.kind)) return false;
  return source.id !== "uptime" || source.kind !== "not-checked" || !!source.observedAt || !!source.detail?.trim();
}

export type SourceDayState = "reported" | "counting" | "missed" | "late" | "before";

export interface SourceHistoryRow {
  id: string;
  /** Accessible coverage summary supplied by the caller. */
  summary: string;
  /** What the row prints. */
  name: string;
  /** The full name, on hover and to screen readers. */
  label: string;
  /** The source's state now, in `HealthState`'s words; null for a row read only
   * from its data. */
  state: HealthState | null;
  stateLabel: string | null;
  since: string | null;
  /** One state per day, oldest first; null when this read holds no daily record. */
  days: { t: string; state: SourceDayState }[] | null;
  /** The newest day that reported. */
  through: string | null;
}

export interface SourceHistoryHeadline {
  tone: "error" | "warn" | "clear" | "gap";
  text: string;
}
