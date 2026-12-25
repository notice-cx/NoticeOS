// The figures the Tower reads from one site's code reports, from each day's
// newest revision (`noticeos.current_codebase_reports`): lines of code over the
// last 90 days, and the newest report's build and test result. The report's
// file names and findings stay in the store.

import { type WorkspaceStore } from "@noticeos/postgres";
import { CodebaseMeasuresSchema } from "@noticeos/contract/codebase";
import { CODEBASE_MEASURE_KEYS, type CodebaseMeasures } from "@noticeos/contract/codebase-measures";
import type { CodeLinesReport } from "../shared/asset-detail";

const CODE_LINES_DAYS = 90;

/** `$1` the asset, `$2` the clock, `$3` the days. Oldest first. */
export const CODE_LINES_SQL = `SELECT report_date::text AS date, (envelope->'measures')::text AS measures
  FROM noticeos.current_codebase_reports
 WHERE asset_id = $1
   AND report_date > ($2::timestamptz AT TIME ZONE 'UTC')::date - $3::int
 ORDER BY report_date ASC`;

export async function readCodeLines(store: WorkspaceStore, asset: string, now: Date): Promise<CodeLinesReport[]> {
  const rows = await store.read((tx) =>
    tx.query<{ date: string; measures: string | null }>(CODE_LINES_SQL, [asset, now.toISOString(), CODE_LINES_DAYS]));
  return rows.map((row) => ({ date: row.date, lines: parseMeasures(parseJson(row.measures)).code_lines ?? null }));
}

/** The newest report's build and test result, whatever its age. */
export async function readLatestChecks(store: WorkspaceStore, asset: string) {
  const [row] = await store.read((tx) => tx.query<{ generatedAt: string | null; measures: string | null }>(
    `SELECT envelope->>'generatedAt' AS "generatedAt", (envelope->'measures')::text AS measures
       FROM noticeos.current_codebase_reports WHERE asset_id = $1 ORDER BY report_date DESC LIMIT 1`, [asset],
  ));
  if (!row?.generatedAt) return null;
  const measures = parseMeasures(parseJson(row.measures));
  const passed = (value: number | undefined) => value === 1 ? true : value === 0 ? false : null;
  return { generatedAt: row.generatedAt, build: passed(measures.build_passed), tests: passed(measures.tests_passed) };
}

function parseJson(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Only known keys with a number the contract accepts for them cross;
 * anything else reads as unmeasured, never as zero. */
export function parseMeasures(value: unknown): CodebaseMeasures {
  const out: CodebaseMeasures = {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) return out;
  const source = value as Record<string, unknown>;
  for (const key of CODEBASE_MEASURE_KEYS) {
    const measure = CodebaseMeasuresSchema.shape[key].safeParse(source[key]);
    if (measure.success && measure.data !== undefined) out[key] = measure.data;
  }
  return out;
}
