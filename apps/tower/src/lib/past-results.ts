import { readCheckedEffect, type GradedResult, type HeldChange, type PastResult, type PriorResult } from "@noticeos/contract/outcome-learning";
import { isTaskChangeClass, TASK_CHANGE_CLASSES, type TaskChangeClass } from "@noticeos/contract/task-change-class";
import type { WatchWindowItem } from "@shared/asset-detail";
import { watchScopeText, watchSeriesLabel } from "@shared/watch-windows";
import { formatCalendarDate, formatPercent } from "./format";

/** A closed check and the tasks its result already answers. */
export interface ClosedCheck {
  watch: WatchWindowItem;
  tasks: readonly string[];
}

// Read by name and validated: a check from an earlier release carries neither.
const stored = (watch: WatchWindowItem) => watch as WatchWindowItem & { effect?: { reason?: unknown }; plan?: unknown };
const effectOf = (watch: WatchWindowItem) => readCheckedEffect(stored(watch).effect, stored(watch).plan);

const signed = (pct: number) => `${pct > 0 ? "+" : pct < 0 ? "−" : ""}${formatPercent(Math.abs(pct))}%`;

function read({ watch, tasks }: ClosedCheck): { prior: PriorResult; past: PastResult } {
  const effect = effectOf(watch);
  const subject = watchSeriesLabel(watch.metricIntegration, watch.metric) + (watch.scope ? ` for ${watchScopeText(watch.scope)}` : "");
  const day = watch.closedAt ? `On ${formatCalendarDate(watch.closedAt.slice(0, 10))}, ` : "In an earlier check, ";
  const result = (prior: PriorResult, found: string) =>
    ({ prior, past: { id: watch.id, summary: day + found, compared: effect !== null, tasks } });
  if (effect) {
    return result(effect.prior, `${subject} measured ${signed(effect.pct)} against something that did not get the change ` +
      `(likely between ${signed(effect.low)} and ${signed(effect.high)}).`);
  }
  if (watch.outcome === null || watch.outcome === "unmeasurable") return result("unmeasured", `${subject} couldn’t be measured.`);
  const pct = watch.goalComparison?.actualPct;
  const moved = pct === undefined || !Number.isFinite(pct)
    ? { ship_confirmed: "improved", kill_confirmed: "got worse", inconclusive: "gave no clear result" }[watch.outcome]
    : pct === 0 ? "didn’t change" : `${pct > 0 ? "rose" : "fell"} ${formatPercent(Math.abs(pct))}%`;
  const reason = stored(watch).effect?.reason;
  // Before against after: other things changed too, so a rise is never a gain.
  // A fall still earns a check, since customers may be affected.
  return result(watch.outcome === "kill_confirmed" ? "harm" : "unclear", `${subject} ${moved} after the change. ${
    reason === "overlapping-change" ? "Another change was recorded in the same days."
      : reason === "saved-after-shipping" ? "The prediction was saved after the change shipped."
        : "Nothing without the change was measured beside it."}`);
}

/** What the last attempts at one idea add up to; `checks` are newest first. A
 * check that couldn't tell clears no earlier harm or miss, and an earlier gain
 * doesn't outlive one. */
export function lastResult(checks: readonly ClosedCheck[]): ReturnType<typeof read> | null {
  const results = checks.map(read);
  const newest = results.find(({ prior }) => prior !== "unmeasured") ?? results[0] ?? null;
  return newest?.prior === "unclear"
    ? results.find(({ prior }) => prior === "harm" || prior === "little-effect") ?? newest : newest;
}

/** The checks a prediction can be graded by: settled against something that did
 * not get the change, for a task whose kind of change is recorded. */
export function gradedResults(checks: readonly ClosedCheck[], changeOf: (check: ClosedCheck) => TaskChangeClass | undefined): GradedResult[] {
  return checks.flatMap(check => {
    const effect = effectOf(check.watch), change = changeOf(check), { id, closedAt } = check.watch;
    return effect && effect.prior !== "unclear" && effect.expectedPct !== null && change && closedAt
      ? [{ id, change, closedAt, expectedPct: effect.expectedPct, pct: effect.pct }] : [];
  });
}

/** The kinds of change a failed or unconfirmed undo holds on this product. A
 * page that never mentions recovery holds nothing; a recovery record that is
 * there and can't be read holds every kind, so it never looks clear. */
export function heldChanges(data: object | null): HeldChange[] {
  const recovery = (data as { releaseRecovery?: unknown } | null)?.releaseRecovery;
  if (recovery === null || recovery === undefined) return [];
  const every = (reason: string) => TASK_CHANGE_CLASSES.map(change => ({ change, reason }));
  const unread = "The record of undone releases couldn’t be read.";
  const suspension = (recovery as { suspension?: { known?: unknown; kinds?: unknown } }).suspension;
  if (suspension?.known !== true || !Array.isArray(suspension.kinds)) return every(unread);
  return suspension.kinds.flatMap((row: { kind?: unknown; since?: unknown; reason?: unknown } | null): HeldChange[] => {
    if (!isTaskChangeClass(row?.kind)) return every(unread);
    const at = typeof row.since === "number" ? new Date(row.since) : null;
    const day = at && !Number.isNaN(at.getTime()) ? formatCalendarDate(at.toISOString().slice(0, 10)) : null;
    return [{ change: row.kind, reason: row.reason === "unverified"
      ? `Nobody has confirmed that undoing a release worked.${day ? ` It was last checked on ${day}.` : ""}`
      : `Undoing a release didn’t work.${day ? ` That was recorded on ${day}.` : ""}` }];
  });
}
