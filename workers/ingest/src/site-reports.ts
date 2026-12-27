// Holds what one site sends with its own report token to the bounds in
// site-report-limits.ts, beside the contract that every report meets.

import { PulseEnvelope } from '@noticeos/contract';
import type { Transaction } from '@noticeos/postgres';
import { recordedWith } from './product-deploys.js';
import { SITE_REPORT_LIMITS } from './site-report-limits.js';

/** A NUL or half a surrogate pair, which the store's text and JSON cannot hold. */
const UNSTORABLE = /[\0\p{Surrogate}]/u;

function unstorable(value: unknown, path: PropertyKey[] = []): PropertyKey[] | null {
  if (typeof value === 'string') return UNSTORABLE.test(value) ? path : null;
  if (typeof value !== 'object' || value === null) return null;
  for (const [key, held] of Object.entries(value)) {
    const found = UNSTORABLE.test(key) ? path : unstorable(held, [...path, key]);
    if (found) return found;
  }
  return null;
}

/** The report contract with the bounds of this one way in. */
export const SiteReport = PulseEnvelope.superRefine((report, ctx) => {
  const issue = (path: PropertyKey[], message: string) => ctx.addIssue({ code: 'custom', path, message });
  const { metrics, flags, nameLength, messageLength, clockAheadMs } = SITE_REPORT_LIMITS;
  if (Date.parse(report.generatedAt) > Date.now() + clockAheadMs) issue(['generatedAt'], 'must not be in the future');
  const names = Object.keys(report.metrics), raised = report.flags ?? [];
  if (names.length > metrics) issue(['metrics'], `must hold at most ${metrics} metrics`);
  if (report.capabilities.length > metrics) issue(['capabilities'], `must hold at most ${metrics} names`);
  if (raised.length > flags) issue(['flags'], `must hold at most ${flags} flags`);
  if ([...names, ...report.capabilities, ...raised.map((flag) => flag.metric ?? '')].some((name) => name.length > nameLength)) {
    issue(['metrics'], `metric names must have at most ${nameLength} characters`);
  }
  if (raised.some((flag) => (flag.msg ?? '').length > messageLength)) issue(['flags'], `a flag's msg must have at most ${messageLength} characters`);
  const bad = unstorable(report);
  if (bad) issue(bad, 'must be text without a NUL character or half a surrogate pair');
});

/** Seconds until this site may store another report; null when it may now. Asked
 * while the site's grant is held, so two reports cannot both take the last place. */
export async function reportWait(tx: Transaction, asset: string): Promise<number | null> {
  const { reportsPerDay, reportBytesPerDay } = SITE_REPORT_LIMITS;
  // `pg_column_size` is what a report takes on disk, read without unpacking it.
  const [stored] = await tx.query<{ full: boolean; seconds: number }>(
    `SELECT count(*) >= $2::int OR coalesce(sum(pg_column_size(envelope)), 0) >= $3::int AS full,
            greatest(1, ceil(extract(epoch FROM min(received_at) + interval '1 day' - now())))::int AS seconds
       FROM noticeos.pulses WHERE asset_id = $1 AND received_at > now() - interval '1 day'`,
    [asset, reportsPerDay, reportBytesPerDay]);
  return stored?.full ? stored.seconds : null;
}

/** The same for a release. Releases a person recorded do not count. */
export async function releaseWait(tx: Transaction, asset: string): Promise<number | null> {
  const [stored] = await tx.query<{ full: boolean; seconds: number }>(
    `SELECT count(*) >= $2::int AS full, greatest(1, ceil(extract(epoch FROM min(at) + interval '1 day' - now())))::int AS seconds
       FROM noticeos.annotations
      WHERE asset_id = $1 AND kind = 'deploy' AND at > now() - interval '1 day' AND right(note, length($3)) = $3`,
    [asset, SITE_REPORT_LIMITS.releasesPerDay, recordedWith(asset)]);
  return stored?.full ? stored.seconds : null;
}
