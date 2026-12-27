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
 * read did. Each read asks for days up to the one before it, so what one left
 * unread waits for the next. When that is of another account, the first owed
 * its days until then, and only a later read of its own can fill them. An
 * account's last read, once the product had left it, owes nothing more.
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
         SELECT asset_id, source, account_ref, last_day, account_left,
                LEAD(account_ref) OVER following AS next_account, LEAD(last_day) OVER following AS next_last_day,
                LEAD(first_day) OVER (PARTITION BY asset_id, source, account_ref ORDER BY read_at) AS own_next_first_day
           FROM noticeos.revenue_reads WHERE $1::text[] IS NULL OR asset_id = ANY($1::text[])
         WINDOW following AS (PARTITION BY asset_id, source ORDER BY read_at, account_ref)
       ), judged AS (
         SELECT asset_id, source, last_day, last_day + 1 AS skipped_from,
                CASE WHEN NOT account_left THEN
                  LEAST(own_next_first_day - 1, CASE WHEN next_account <> account_ref THEN next_last_day END) END AS skipped_to
           FROM reads
       )
       SELECT asset_id AS asset, source, MAX(last_day)::text AS through,
              (json_agg(json_build_object('from', skipped_from, 'to', skipped_to) ORDER BY skipped_from)
                FILTER (WHERE skipped_to >= skipped_from))::text AS skipped
         FROM judged GROUP BY asset_id, source`, [assets === null ? null : [...assets]]);
    return new Map(rows.map(({ asset, source, through, skipped }) =>
      [revenueReadsKey(asset, source), { through, skipped: skipped === null ? [] : JSON.parse(skipped) as DayStretch[] }]));
  });
}
