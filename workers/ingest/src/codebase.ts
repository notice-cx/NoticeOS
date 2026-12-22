// Codebase report ingest: validate one envelope and append it as that site and
// day's next revision. A report raises no alert.

import { CODEBASE_RULE_IDS, CodebaseReport } from '@noticeos/contract';
import { holdCondition } from './alert-store.js';
import { utcDay } from './shared.js';

/** What `POST /api/codebase-report` answers with on 201. */
export interface CodebaseReportWritten {
  /** The day's report number: its first revision's. */
  reportNumber: number;
  reportDate: string;
  revision: number;
}

type CodebaseParseError = Extract<ReturnType<typeof CodebaseReport.safeParse>, { success: false }>['error'];

export type CodebaseIngestOutcome =
  | { ok: true; result: CodebaseReportWritten }
  | { ok: false; error: CodebaseParseError };

export async function ingestCodebaseReport(
  env: Pick<IngestEnv, 'STORE'>,
  body: unknown,
): Promise<CodebaseIngestOutcome> {
  const parsed = CodebaseReport.refine(report => !report.history, { message: 'use the history import endpoint for reconstructed reports' }).safeParse(body);
  if (!parsed.success) return { ok: false, error: parsed.error };
  const result = await writeCodebaseReport(env, parsed.data);
  return { ok: true, result };
}

/** Append the report as its day's next revision. */
export async function writeCodebaseReport(
  env: Pick<IngestEnv, 'STORE'>,
  report: CodebaseReport,
): Promise<CodebaseReportWritten> {
  if (report.history) throw new Error('use the history import endpoint for reconstructed reports');
  const receivedAt = new Date().toISOString();
  const reportDate = utcDay(report.generatedAt);

  return env.STORE.write(async (tx) => {
    await holdCondition(tx, report.asset, 'codebase-history');
    await holdCondition(tx, report.asset, `codebase-report:${reportDate}`);
    const [written] = await tx.query<{ revision: number; day_number: number }>(
      `WITH revision AS (
         SELECT coalesce(max(revision), 0) + 1 AS next FROM noticeos.codebase_reports
          WHERE asset_id = $2 AND report_date = $3::date
       ), written AS (
         INSERT INTO noticeos.codebase_reports
           (workspace_id, asset_id, report_date, revision, commit, ref, generated_at, received_at, envelope)
         SELECT $1::uuid, $2, $3::date, next, $4, $5, $6::timestamptz, $7::timestamptz, $8::json FROM revision
         RETURNING report_number, revision
       )
       SELECT w.revision,
              (CASE WHEN w.revision = 1 THEN w.report_number
                    ELSE (SELECT d.report_number FROM noticeos.codebase_reports d
                           WHERE d.asset_id = $2 AND d.report_date = $3::date AND d.revision = 1) END)::int AS day_number
         FROM written w`,
      [
        tx.workspaceId,
        report.asset,
        reportDate,
        report.repository.commit,
        report.repository.ref,
        report.generatedAt,
        receivedAt,
        JSON.stringify(report),
      ],
    );
    if (!written) throw new Error('codebase report insert returned no row');

    return { reportNumber: written.day_number, reportDate, revision: written.revision };
  });
}

/**
 * Close the alerts that codebase reports raised before they stopped raising
 * any. No later report can clear one, so the nightly check does.
 */
export async function closeCodebaseAlerts(env: Pick<IngestEnv, 'STORE'>, at: string): Promise<number> {
  return env.STORE.write((tx) =>
    tx.execute(
      `UPDATE noticeos.flags SET resolved_at = $1::timestamptz
        WHERE rule_id = ANY($2::text[]) AND resolved_at IS NULL AND replaced_by_pulse_id IS NULL
          AND fired_at <= $1::timestamptz`,
      [at, [...CODEBASE_RULE_IDS]],
    ));
}
