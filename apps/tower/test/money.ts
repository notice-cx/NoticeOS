// The money a test seeds, written through the application role into the
// call's store (`ctx.call`, test/sites.ts), whose sites must exist first. Write
// in the tests that read money, never in a shared seed: each test would get its
// own Postgres copy and the suite queues on them.
//
// Fixtures name entries by small integer ids (`id: 1`, `supersedes_id: 1`); the
// store assigns the real identity and workspace number, and a correction's link
// is resolved through those names.
import { mediavineCoverage } from "@noticeos/contract/ledger-coverage";
import { MEDIAVINE_REVENUE_SOURCE } from "@noticeos/contract/revenue-sources";
import type { WorkspaceStore } from "@noticeos/postgres";

/** One ledger row as a fixture writes it: a 'YYYY-MM' period, integer cents. */
export interface LedgerRow {
  /** The fixture's name for this entry, for a later row's `supersedes_id`. */
  id?: number;
  kind: "revenue" | "cost";
  asset: string;
  period: string;
  family: string;
  amount_minor: number;
  booking_state: "estimated" | "reconciled";
  supersedes_id?: number | null;
  currency?: string;
  source?: string | null;
  ref?: string | null;
  note?: string | null;
  recorded_at?: string;
  external_id?: string | null;
}

/** The identity and the workspace number each fixture name was booked under, per store. */
const booked = new WeakMap<WorkspaceStore, Map<number, { entryId: bigint; number: number }>>();

/** The number the store handed the entry a fixture named `name`: what a page shows as its id. */
export function bookedNumber(store: WorkspaceStore, name: number): number {
  const found = booked.get(store)?.get(name);
  if (found === undefined) throw new Error(`bookedNumber: entry ${name} was not booked in this store`);
  return found.number;
}

/** Book these entries in order, each in the next workspace number. */
export async function bookLedger(store: WorkspaceStore, rows: readonly LedgerRow[]): Promise<void> {
  const names = booked.get(store) ?? new Map<number, { entryId: bigint; number: number }>();
  booked.set(store, names);
  await store.write(async (tx) => {
    for (const row of rows) {
      let supersedes: bigint | null = null;
      if (row.supersedes_id !== undefined && row.supersedes_id !== null) {
        const target = names.get(row.supersedes_id);
        if (target === undefined) throw new Error(`bookLedger: entry ${row.supersedes_id} was not booked in this store`);
        supersedes = target.entryId;
      }
      const [written] = await tx.query<{ entry_id: bigint; entry_number: bigint }>(
        `INSERT INTO noticeos.ledger_entries
           (workspace_id, kind, asset_id, period_month, family, amount_minor, currency, source, ref, booking_state,
            supersedes_id, note, recorded_at, external_id, coverage_end)
         VALUES ($1::uuid, $2, $3, $4::date, $5, $6, $7, $8, $9, $10, $11, $12, COALESCE($13::timestamptz, now()), $14, $15::date)
         RETURNING entry_id, entry_number`,
        [
          tx.workspaceId,
          row.kind,
          row.asset,
          `${row.period}-01`,
          row.family,
          row.amount_minor,
          row.currency ?? "USD",
          row.source ?? null,
          row.ref ?? null,
          row.booking_state,
          supersedes,
          row.note ?? null,
          row.recorded_at ?? null,
          row.external_id ?? null,
          mediavineCoverage({ kind: row.kind, family: row.family, source: row.source ?? null, note: row.note ?? null }, row.period).end,
        ],
      );
      if (row.id !== undefined) names.set(row.id, { entryId: written!.entry_id, number: Number(written!.entry_number) });
    }
  });
}

/** One Mediavine attempt and the days it reported, as the collector writes them. */
export interface MediavineRunRow {
  /** The run's own text id. */
  id: string;
  asset: string;
  siteId: string;
  start: string;
  end: string;
  attemptedAt: string;
  outcome?: "success" | "incomplete" | "failed";
  message?: string | null;
  /** Report days and their cents, each recorded at `recordedAt`. */
  days?: readonly (readonly [date: string, amountMinor: number])[];
  recordedAt?: string;
}

/** One figure a revenue source reported, as a collector files it in the
 * revenue ledger: Mediavine Journey's day total in USD unless it says. */
export interface RevenueRow {
  asset: string;
  date: string;
  amountMinor: number;
  source?: string;
  account?: string;
  item?: string | null;
  currency?: string;
  run?: string;
  recordedAt?: string;
  occurredAt?: string;
  coverage?: { from: string; until: string };
}

/** File each figure in the revenue ledger, in order. */
export async function writeRevenue(store: WorkspaceStore, rows: readonly RevenueRow[]): Promise<void> {
  await store.write(async (tx) => {
    for (const row of rows) {
      await tx.execute(
        `INSERT INTO noticeos.revenue_observations (workspace_id, asset_id, source, account_ref, revenue_date, item_ref, amount_minor,
                                                    currency, run_ref, recorded_at, occurred_at, covered_from, covered_until)
         VALUES ($1::uuid, $2, $3, $4, $5::date, $6, $7, $8, $9, $10::timestamptz, $11::timestamptz, $12::timestamptz, $13::timestamptz)`,
        [tx.workspaceId, row.asset, row.source ?? MEDIAVINE_REVENUE_SOURCE, row.account ?? `account-${row.asset}`, row.date,
          row.item ?? null, row.amountMinor, row.currency ?? "USD", row.run ?? "test-run", row.recordedAt ?? new Date(0).toISOString(),
          row.occurredAt ?? null, row.coverage?.from ?? null, row.coverage?.until ?? null],
      );
    }
  });
}

/** A read of an AdSense site that worked, with the days it asked for, or the
 * day the product was found to have left the site. A last read has both. */
export interface ReadRow { asset: string; account: string; at: string; from?: string; through?: string; leftOn?: string }

export async function writeReads(store: WorkspaceStore, reads: readonly ReadRow[]): Promise<void> {
  await store.write(async (tx) => {
    for (const read of reads) {
      await tx.execute(
        `INSERT INTO noticeos.revenue_reads (workspace_id, asset_id, source, account_ref, read_at, first_day, last_day, left_on)
         VALUES ($1::uuid, $2, 'adsense', $3, $4::timestamptz, $5::date, $6::date, $7::date)`,
        [tx.workspaceId, read.asset, read.account, read.at, read.from ?? null, read.through ?? null, read.leftOn ?? null],
      );
    }
  });
}

/** As the Mediavine collector writes a report: map `siteId` to `asset` (kept
 * when already held), write each run, then file its days in the revenue
 * ledger under the run. */
export async function writeMediavine(store: WorkspaceStore, runs: readonly MediavineRunRow[]): Promise<void> {
  await store.write(async (tx) => {
    for (const run of runs) {
      await tx.execute(
        "INSERT INTO noticeos.mediavine_sites (workspace_id, site_id, asset_id) VALUES ($1::uuid, $2, $3) ON CONFLICT DO NOTHING",
        [tx.workspaceId, run.siteId, run.asset],
      );
      await tx.execute(
        `INSERT INTO noticeos.mediavine_runs (workspace_id, run_id, asset_id, site_id, start_date, end_date, attempted_at, outcome, message)
         VALUES ($1::uuid, $2, $3, $4, $5::date, $6::date, $7::timestamptz, $8, $9)`,
        [tx.workspaceId, run.id, run.asset, run.siteId, run.start, run.end, run.attemptedAt, run.outcome ?? "success", run.message ?? null],
      );
    }
  });
  await writeRevenue(store, runs.flatMap((run) => (run.days ?? []).map(([date, amountMinor]) => ({
    asset: run.asset, account: run.siteId, date, amountMinor, run: run.id, recordedAt: run.recordedAt ?? run.attemptedAt,
  }))));
}

/** Map a Mediavine site to a site of ours, with no report yet. */
export async function mapMediavineSite(store: WorkspaceStore, siteId: string, asset: string): Promise<void> {
  await store.write((tx) =>
    tx.execute("INSERT INTO noticeos.mediavine_sites (workspace_id, site_id, asset_id) VALUES ($1::uuid, $2, $3)", [
      tx.workspaceId,
      siteId,
      asset,
    ]),
  );
}
