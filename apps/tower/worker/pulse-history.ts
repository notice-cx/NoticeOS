// The nightly-report read the Wall and the asset page share. A report is a
// day's newest revision (`noticeos.current_pulses`). The statement walks each
// asset's indexes only as far as it needs, so its cost follows the number of
// assets, not the nights of history; it is one round trip per poll.

import type { Metric } from "@noticeos/contract";
import { countsItsDay } from "@noticeos/contract/count-period";
import { javascriptInstant, type WorkspaceStore } from "@noticeos/postgres";
import { SETUP_BASELINE_DAYS } from "../shared/asset-setup";
import type { SeriesPoint } from "../shared/wall";

/**
 * First and last arrival and the 28-day report count, per asset.
 *
 * Arrival and coverage are different facts: one old pulse proves an arrival,
 * not 28 days of reports. The count is of report DATES in the last
 * `SETUP_BASELINE_DAYS` completed UTC days, today excluded — one current
 * revision per day makes every row one date, so a range count is that exact
 * number.
 *
 * `latest` is NULL for an asset that has never reported. `latest` and
 * `first` are the newest and earliest arrival of a day's current revision; each
 * walks `pulses_received` from its end to the first current revision. `$1` is
 * the clock, `$2` the days counted.
 */
export const PULSE_COVERAGE_SQL = `SELECT a.asset_id AS asset,
       (SELECT p.received_at FROM noticeos.current_pulses p
         WHERE p.workspace_id = a.workspace_id AND p.asset_id = a.asset_id
         ORDER BY p.received_at DESC LIMIT 1) AS latest,
       (SELECT p.received_at FROM noticeos.current_pulses p
         WHERE p.workspace_id = a.workspace_id AND p.asset_id = a.asset_id
         ORDER BY p.received_at LIMIT 1) AS first,
       recent.*
  FROM noticeos.assets a
 CROSS JOIN LATERAL (
        SELECT count(*)::int AS "reportDays",
               json_object_agg_strict(p.pulse_date,
                 (p.envelope #> '{metrics,signed_in_users}')::jsonb
                   || jsonb_build_object('generatedAt', p.envelope -> 'generatedAt')
                 ORDER BY p.pulse_date)::text AS "signedInUsers"
          FROM noticeos.current_pulses p
         WHERE p.workspace_id = a.workspace_id AND p.asset_id = a.asset_id
           AND p.pulse_date >= ($1::timestamptz AT TIME ZONE 'UTC')::date - $2::int
           AND p.pulse_date < ($1::timestamptz AT TIME ZONE 'UTC')::date
       ) recent`;

export interface PulseCoverage {
  latest: string;
  first: string;
  reportDays: number;
  signedInUsers?: SeriesPoint[];
}

/**
 * Arrival and coverage for every asset that has reported, or for one asset.
 *
 * An asset that never reported is ABSENT from the map, never present with a
 * zero: both payloads read "no entry" as "has never reported", and the
 * reporting summary counts it from the asset rows, not from this map.
 * `asset` narrows the same statement, so the Wall and the asset page agree.
 */
export async function readPulseCoverage(
  store: WorkspaceStore,
  nowIso: string,
  asset?: string,
): Promise<Map<string, PulseCoverage>> {
  const rows = await store.read((tx) =>
    asset === undefined
      ? tx.query<CoverageRow>(PULSE_COVERAGE_SQL, [nowIso, SETUP_BASELINE_DAYS])
      : tx.query<CoverageRow>(`${PULSE_COVERAGE_SQL} WHERE a.asset_id = $3`, [nowIso, SETUP_BASELINE_DAYS, asset]),
  );
  const out = new Map<string, PulseCoverage>();
  for (const row of rows) {
    if (row.latest === null || row.first === null) continue;
    // The same bounded read supplies both coverage and daily counts. A late
    // report still belongs to its original day, never to the arrival date. A
    // count known not to cover its day is a missing day, not a quiet one.
    const signedInUsers: SeriesPoint[] = [];
    if (row.signedInUsers) {
      for (const [t, count] of Object.entries<Partial<Metric> & { generatedAt: string }>(JSON.parse(row.signedInUsers))) {
        const v = count.last24h;
        if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && countsItsDay(count, count.generatedAt)) {
          signedInUsers.push({ t, v });
        }
      }
    }
    out.set(row.asset, {
      latest: javascriptInstant(row.latest),
      first: javascriptInstant(row.first),
      reportDays: row.reportDays,
      ...(signedInUsers.length ? { signedInUsers } : {}),
    });
  }
  return out;
}

type CoverageRow = {
  asset: string;
  latest: string | null;
  first: string | null;
  reportDays: number;
  signedInUsers: string | null;
};
