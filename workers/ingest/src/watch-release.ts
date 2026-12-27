// The deploy a planned check waits for, and what else shipped while it ran.
// Both are read from the timeline: a deploy says what it shipped, and any other
// recorded change on a measured surface could explain a difference as well as
// the planned one could.

import type { AnnotationRow, WatchScopeInput } from '@noticeos/contract';
import { namesPlan, plannedRelease, type WatchComparison } from '@noticeos/contract/release-plan';
import { javascriptInstant, type Transaction } from '@noticeos/postgres';
import { annotationsMentioning } from './annotations.js';

/** A plan's names: its own, and the task it belongs to. */
export interface PlanName {
  asset: string;
  ref: string;
  task: string | null;
}

/** The first deploy recorded for a plan, or null while it waits. */
export async function readPlannedRelease(tx: Transaction, plan: PlanName): Promise<AnnotationRow | null> {
  const names = plan.task === null || plan.task === plan.ref ? [plan.ref] : [plan.ref, plan.task];
  const found: AnnotationRow[] = [];
  for (const name of names) found.push(...await annotationsMentioning(tx, plan.asset, name));
  return plannedRelease(plan, found.sort((a, b) => a.at.localeCompare(b.at) || a.id - b.id));
}

/** The kinds of recorded change that can move a product's own numbers. */
const CHANGES = ['deploy', 'config', 'model-change', 'incident'];
const OVERLAPS_KEPT = 10;

interface ChangeRecord extends Record<string, unknown> {
  id: number;
  asset: string;
  at: string;
  kind: string;
  ref: string | null;
  note: string | null;
}

/**
 * The other changes recorded from the baseline's first day through the final
 * check. A whole-product check is overlapped by any of them, on either product.
 * A page or query check is overlapped by one that names either side, or by one
 * another check on either side was opened for; the rest reach both sides alike
 * and are only counted.
 */
export async function readOtherChanges(
  tx: Transaction,
  { plan, windowId, release, scope, comparison, names, from, through }: {
    plan: PlanName;
    windowId: string;
    release: { id: number; at: string };
    scope: WatchScopeInput | null;
    comparison: WatchComparison | null;
    /** Whether a change's words name the page or query a selector picks. */
    names: (selector: WatchScopeInput, words: string) => boolean;
    from: string;
    through: string;
  },
): Promise<{ overlapping: { id: number; asset: string; at: string }[]; others: number }> {
  const assets = comparison && 'asset' in comparison ? [plan.asset, comparison.asset] : [plan.asset];
  const changes = (await tx.query<ChangeRecord>(
    `SELECT annotation_number::int AS id, asset_id AS asset, at, kind, ref, note
       FROM noticeos.annotations
      WHERE asset_id = ANY($1::text[]) AND kind = ANY($2::text[]) AND annotation_number <> $3
        AND at >= $4::date AND at < $5::date + 1
      ORDER BY at, annotation_number`,
    [assets, CHANGES, release.id, from, through],
  )).map((change) => ({ ...change, at: javascriptInstant(change.at) }))
    // The same release can be recorded twice in a day, by the product and by a person.
    .filter((change) => !(change.at.slice(0, 10) === release.at.slice(0, 10) && change.asset === plan.asset && namesPlan(plan, change)));
  if (changes.length === 0) return { overlapping: [], others: 0 };

  let overlapping = changes;
  if (scope !== null) {
    const sides = comparison && !('asset' in comparison) ? [scope, comparison] : [scope];
    const checks = await tx.query<{ refKind: string; ref: string; task: string | null }>(
      `SELECT ref_kind AS "refKind", ref, readback_bead AS task
         FROM noticeos.watch_windows
        WHERE asset_id = $1 AND window_id <> $2 AND scope = ANY($3::jsonb[])`,
      [plan.asset, windowId, sides.map((side) => JSON.stringify(side))],
    );
    overlapping = changes.filter((change) => {
      const words = `${change.ref ?? ''}\n${change.note ?? ''}`;
      // A second deploy of the same plan changes the page again mid-window.
      return namesPlan(plan, change) || sides.some((side) => names(side, words))
        || checks.some((check) => (check.refKind === 'annotation' ? check.ref === String(change.id) : namesPlan(check, change)));
    });
  }
  return {
    overlapping: overlapping.slice(0, OVERLAPS_KEPT).map(({ id, asset, at }) => ({ id, asset, at })),
    others: changes.length - overlapping.length,
  };
}
