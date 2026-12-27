// The daily GA4 purchase and refund totals by `purchase_kind`
// (`purchases` in signal-dumps.ts), and why a panel has nothing of them yet.
//
// Three states must not read alike: nothing to report yet (the dimension is not
// registered, or Google has reported no purchase so far), a measured zero (an
// empty day after the first purchase, marked in its own archive), and a failed
// read. Only the first is answered here; a failed read belongs to collection
// health.

import type { WorkspaceStore } from '@noticeos/postgres';
import { getConfigDocument } from './config-store.js';
import { arrayField, asRecord } from './shared.js';

export const GA4_PURCHASES_REPORT = 'purchases';
/** The event parameter each purchase and refund event carries. */
export const GA4_PURCHASE_KIND_PARAM = 'purchase_kind';
/** The recorded error of a report whose custom dimension GA4 does not have. */
export const GA4_DIMENSION_UNREGISTERED = 'ga4_custom_dimension_unregistered';

/** A report family with nothing to read yet, and the reason in words. */
export interface FamilyNotAvailable {
  integration: string;
  report: string;
  code: 'dimension-not-recorded' | 'dimension-unregistered' | 'nothing-reported';
  reason: string;
}

const REASONS: Record<FamilyNotAvailable['code'], string> = {
  'dimension-not-recorded': `The asset's Data sources tab does not list ${GA4_PURCHASE_KIND_PARAM} as a parameter registered in Google Analytics, so this report is not requested.`,
  'dimension-unregistered': `Google Analytics answered that this property has no event-scoped custom dimension ${GA4_PURCHASE_KIND_PARAM}. The asset's Data sources tab lists it as registered.`,
  'nothing-reported': `Google Analytics has reported no purchase or refund for this asset yet. Until the first one, an empty day is unknown, not zero.`,
};

/** The first day a GA4 property reported a row of one report for, on or before `through`. */
export async function firstGa4DayWithRows(store: WorkspaceStore, asset: string, propertyRef: string, report: string,
  through: string): Promise<string | null> {
  const [row] = await store.read((tx) => tx.query<{ day: string | null }>(
    `SELECT min(report_date)::text AS day FROM noticeos.archive_runs
      WHERE asset_id = $1 AND integration = 'ga4' AND property_ref = $2 AND report = $3 AND report_date <= $4::date
        AND status IN ('success','unchanged') AND provider_rows > 0`,
    [asset, propertyRef, report, through]));
  return row?.day ?? null;
}

/**
 * Why an asset with GA4 reports has no purchase totals yet, or null: purchases
 * have been reported, the newest read failed, or the first read is still due.
 * Purchases once seen are never "not available" again, whatever happens to the
 * registration later: the panel then holds days, and they age.
 */
export async function purchasesNotAvailable(env: IngestEnv, asset: string): Promise<FamilyNotAvailable | null> {
  const [settings, [newest]] = await Promise.all([
    getConfigDocument(env, 'config/ga4-custom-dimensions.json'),
    env.STORE.read((tx) => tx.query<{ status: string; code: string | null; seen: boolean }>(
      `SELECT r.status, r.error_code AS code,
              EXISTS (SELECT 1 FROM noticeos.archive_runs seen
                       WHERE seen.asset_id = $1 AND seen.integration = 'ga4' AND seen.report = $2
                         AND seen.status IN ('success','unchanged') AND seen.provider_rows > 0) AS seen
         FROM noticeos.archive_runs r
        WHERE r.asset_id = $1 AND r.integration = 'ga4' AND r.report = $2
        ORDER BY r.requested_at DESC, r.run_seq DESC
        LIMIT 1`,
      [asset, GA4_PURCHASES_REPORT])),
  ]);
  if (newest?.seen) return null;
  const because = (code: FamilyNotAvailable['code']): FamilyNotAvailable =>
    ({ integration: 'ga4', report: GA4_PURCHASES_REPORT, code, reason: REASONS[code] });
  const entry = asRecord(asRecord(asRecord(settings.body)?.assets)?.[asset]);
  if (!arrayField(entry, 'eventParams').includes(GA4_PURCHASE_KIND_PARAM)) return because('dimension-not-recorded');
  if (!newest) return null;
  if (newest.status === 'error') return newest.code === GA4_DIMENSION_UNREGISTERED ? because('dimension-unregistered') : null;
  return because('nothing-reported');
}
