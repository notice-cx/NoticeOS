import type { WorkspaceStore } from '@noticeos/postgres';
import type { DayStretch } from '../shared/revenue-coverage';

/** The days a source that leaves out quiet ones was read for. */
export interface SourceReads {
  /** The newest day a read asked for. */
  through: string;
  /** The stretches before it that no read asked for. */
  skipped: DayStretch[];
}

export const revenueReadsKey = (asset: string, source: string) => JSON.stringify([asset, source]);

/**
 * What the saved reads of a source say about each product's days, for a source
 * that leaves out quiet ones: the newest day a read asked for, and the days no
 * read did. After a read, an account owes the days up to the next read of it,
 * or up to the day the product was found to have stopped using it.
 *
 * Days before a product's first saved read are not named: earlier releases
 * saved none.
 */
export async function loadRevenueReads(store: WorkspaceStore, assets: readonly string[] | null = null): Promise<Map<string, SourceReads>> {
  return store.read(async (tx) => {
    const [table] = await tx.query<{ present: boolean }>("SELECT to_regclass('noticeos.revenue_reads') IS NOT NULL AS present");
    if (!table?.present) return new Map();
    const rows = await tx.query<{ asset: string; source: string; through: string; skipped: string | null }>(
      `WITH reads AS (
         SELECT asset_id, source, last_day,
                COALESCE(left_on, LEAST(MIN(first_day) OVER later, MIN(left_on) OVER later)) - 1 AS owed_through
           FROM noticeos.revenue_reads WHERE $1::text[] IS NULL OR asset_id = ANY($1::text[])
         WINDOW later AS (PARTITION BY asset_id, source, account_ref ORDER BY read_at DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)
       )
       SELECT asset_id AS asset, source, MAX(last_day)::text AS through,
              (json_agg(json_build_object('from', last_day + 1, 'to', owed_through) ORDER BY last_day)
                FILTER (WHERE owed_through > last_day))::text AS skipped
         FROM reads GROUP BY asset_id, source`, [assets === null ? null : [...assets]]);
    return new Map(rows.map(({ asset, source, through, skipped }) =>
      [revenueReadsKey(asset, source), { through, skipped: skipped === null ? [] : JSON.parse(skipped) as DayStretch[] }]));
  });
}
