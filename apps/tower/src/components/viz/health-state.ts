import type { SourceKind } from "@shared/connection-status";

// One data source's state on one site, in the shape the Overview and the
// Portfolio table read it.

export type HealthState = "working" | "collecting" | "overdue" | "failing" | "not-connected" | "not-using" | "unknown";

const FROM_SOURCE: Record<SourceKind, HealthState> = {
  working: "working",
  collecting: "collecting",
  reconnecting: "unknown",
  "key-accepted": "collecting",
  "not-checked": "collecting",
  overdue: "overdue",
  failing: "failing",
  "not-connected": "not-connected",
  "not-using": "not-using",
  "not-applicable": "not-using",
  unknown: "unknown",
};

/** A source's status (`sourceReadings`) as one of seven states: proof not
 * yet in reads as collecting, a source that does not apply as deliberately off. */
export function healthStateOf(kind: SourceKind): HealthState {
  return FROM_SOURCE[kind];
}

export interface HealthColumn {
  id: string;
  /** The full name, on hover and to screen readers. */
  label: string;
  /** The short name a tight space prints. */
  short: string;
}

export interface HealthCell {
  /** The `HealthColumn.id` this reading belongs to. */
  column: string;
  state: HealthState;
  /** When the cell entered this state; null when nobody recorded it. */
  since?: string | null;
  /** The state in the words every other screen uses for this source ("Up",
   * "Key accepted"), when they are more exact than the state's own word. */
  label?: string;
  /** The store's own sentence about it: a failure's reason, a gap. */
  detail?: string | null;
  href?: string;
}

export interface HealthRow {
  id: string;
  name: string;
  href?: string;
  cells: readonly HealthCell[];
}
