// Archive one operator-downloaded Bing AI Performance export. Two doors reach
// the one import below: the loopback `POST /api/bing-ai-export` the command
// uses with the operator token, and the Tower's file drop, which arrives with
// the operator's session and names only the file. The header row decides which
// export this is, the filename must agree with it because the export date is
// read off the filename, and the property must exist before a byte enters R2.
// The archive is built from the file alone, so the same file imported twice is
// recorded `unchanged`; a later export lands on its own date.

import {
  BING_AI_EXPORT_BASE64_MAX,
  BING_AI_EXPORT_FILE_NAME_MAX,
  BING_AI_REPORTS,
  bingAiExportTooLarge,
  describeBingAiExportFile,
  type BingAiExportRequest,
  type BingAiExportResult,
  type BingAiExportsHeld,
} from '@noticeos/contract/bing-ai-export-files';
import type { BingAiReport } from '@noticeos/contract/signal-families';
import {
  BING_AI_CREDENTIAL_REF,
  BING_AI_EXPORT_MAX_BYTES,
  BING_AI_INTEGRATION,
  BingAiExportError,
  assertFilenameAgrees,
  bingAiCollectedDump,
  decodeBase64,
  detectBingAiFormat,
  parseBingAiExport,
  type BingAiExportParse,
} from '../bing-ai-exports.js';
import { authenticateOperator } from '../auth.js';
import { json } from '../responses.js';
import { sha256Hex } from '../shared.js';
import { SignalError } from '../signal-store.js';
import {
  archiveCollectedDump,
  type DumpTarget,
  type SignalDumpOutcome,
} from '../signal-dumps.js';
import { Issues, SITE_ROW_FIELDS, declaredString, isoDate, readJsonObject, requiredString } from './validate.js';

/** The import's answer before it becomes a response: one copy for both doors. */
interface ImportAnswer {
  status: number;
  body: Record<string, unknown>;
}

const answer = (body: Record<string, unknown>, status: number): ImportAnswer => ({ status, body });

export async function handleBingAiExport(
  request: Request,
  env: IngestEnv,
  nowMs: number = Date.now(),
): Promise<Response> {
  if (!(await authenticateOperator(request, env.OPERATOR_TOKEN))) {
    return json({ error: 'unauthorized' }, 401);
  }
  const body = await readJsonObject(request);
  if (body instanceof Response) return body;
  const result = await importBingAiExport(env, body, nowMs);
  return json(result.body, result.status);
}

async function importBingAiExport(
  env: IngestEnv,
  body: Record<string, unknown>,
  nowMs: number,
): Promise<ImportAnswer> {
  const issues = new Issues();
  const asset = declaredString(issues, body.asset, 'asset', SITE_ROW_FIELDS.id);
  const file = requiredString(issues, body.file, 'file', BING_AI_EXPORT_FILE_NAME_MAX);
  const exportDate = isoDate(issues, body.exportDate, 'exportDate');
  if (
    exportDate !== null &&
    Date.parse(`${exportDate}T00:00:00.000Z`) > nowMs + 86_400_000
  ) {
    // A day of slack for the operator's timezone: Bing stamps the filename in
    // local time. Further ahead is a typo, and a future date would sort itself
    // to the top of the dated series forever.
    issues.add('exportDate', 'custom', 'exportDate must not be in the future');
  }
  if (file !== null && typeof body.contentBase64 === 'string' && body.contentBase64.length > BING_AI_EXPORT_BASE64_MAX) {
    return answer({ error: 'bad_request', detail: bingAiExportTooLarge(file, Math.floor((body.contentBase64.length * 3) / 4)) }, 400);
  }
  const contentBase64 = requiredString(issues, body.contentBase64, 'contentBase64', BING_AI_EXPORT_BASE64_MAX);

  if (!issues.ok || asset === null || file === null || exportDate === null || contentBase64 === null) {
    return answer({ error: 'validation', issues: issues.list }, 422);
  }

  let bytes: Uint8Array;
  try {
    bytes = decodeBase64(contentBase64);
  } catch {
    return answer({ error: 'bad_request', detail: 'contentBase64 is not valid base64' }, 400);
  }
  if (bytes.byteLength === 0) {
    return answer({ error: 'bad_request', detail: `${file} is empty` }, 400);
  }
  if (bytes.byteLength > BING_AI_EXPORT_MAX_BYTES) {
    return answer({ error: 'bad_request', detail: bingAiExportTooLarge(file, bytes.byteLength) }, 400);
  }

  let text: string;
  try {
    // `ignoreBOM: true` keeps the byte-order mark in the string so the one
    // place that decides what to do with a BOM is the parser (bing-ai-exports.ts).
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return answer(
      {
        error: 'bing_ai_export_not_utf8',
        detail: `${file} is not UTF-8. Bing exports UTF-8 with a BOM; a re-saved file may not be.`,
      },
      422,
    );
  }

  let parse: BingAiExportParse;
  try {
    parse = parseBingAiExport(text);
    assertFilenameAgrees(file, detectBingAiFormat(parse.header));
  } catch (error) {
    if (error instanceof BingAiExportError) {
      return answer({ error: error.code, detail: `${file}: ${error.message}` }, 422);
    }
    throw error;
  }

  // A property the store does not know is a 422 that says so rather than a
  // foreign-key failure. On a hosted installation the store holds only the
  // selected workspace's assets, so another workspace's site is unknown here.
  const [property] = await env.STORE.read((tx) =>
    tx.query<{ id: string; domain: string | null; archived: boolean }>(
      `SELECT asset_id AS id, domain, status = 'retired' AS archived FROM noticeos.assets WHERE asset_id = $1`,
      [asset],
    ),
  );
  if (!property) {
    return answer({ error: 'unknown_asset', detail: `${asset} is not an asset in the store.` }, 422);
  }

  const target: DumpTarget = {
    asset,
    integration: BING_AI_INTEGRATION,
    // No credential crossed this lane: a human signed into the dashboard and
    // clicked Export. Saying so beats naming a key that was never used.
    credentialRef: BING_AI_CREDENTIAL_REF,
    propertyRef: property.domain ?? asset,
  };
  const fileSha256 = await sha256Hex(bytes);

  let outcome: SignalDumpOutcome;
  try {
    outcome = await archiveCollectedDump(env, {
      provider: 'microsoft',
      target,
      report: parse.report,
      // The export date IS the report date: four of the five exports carry no
      // date column, and all five describe "the report as of the day it was
      // downloaded".
      reportDate: exportDate,
      requestedAt: new Date(nowMs).toISOString(),
      dataState: 'provider-snapshot',
      collected: bingAiCollectedDump({ file, exportDate, bytes, fileSha256, parse }),
    });
  } catch (error) {
    // No failure row is written here: `signal_dump_runs` errors describe a
    // collector that could not reach a provider, and this lane never called Bing.
    if (error instanceof SignalError) {
      return answer({ error: error.code, detail: error.message }, 422);
    }
    throw error;
  }

  return answer(
    {
      imported: true,
      asset,
      // Stored, but no panel is rebuilt for an archived asset until it is restored.
      ...(property.archived ? { archived: true } : {}),
      file,
      exportName: parse.exportName,
      report: parse.report,
      grain: parse.grain,
      exportDate,
      // 'unchanged' means this exact file was already archived for this export
      // date — nothing was double-counted, and nothing was lost.
      status: outcome.status,
      rows: outcome.providerRows,
      objectKey: outcome.objectKey,
      fileSha256,
      fileBytes: bytes.byteLength,
    },
    outcome.status === 'success' ? 201 : 200,
  );
}

/**
 * The Tower's file drop, after the shared request check and, on a hosted
 * installation, workspace admission. The site and export date come off Bing's
 * filename, the way the command reads them; every refusal is the import's own.
 */
export async function handleBingAiExports(
  env: IngestEnv,
  selected: Exclude<BingAiExportRequest, { kind: 'rebuilds' }>,
  nowMs: number = Date.now(),
): Promise<Response> {
  if (selected.kind === 'held') return json(await heldBingAiExports(env));
  const { file, contentBase64 } = selected;
  const named = describeBingAiExportFile(file);
  if (named === null) {
    return json(refused(file, 'bing_ai_export_filename',
      `${file} is not named the way Bing names an export (<site>_<Report>_<M_D_YYYY>.csv), so the ` +
        'site and export date cannot be read off it. Re-download the file rather than rename it.'), 422);
  }
  const result = await importBingAiExport(env, { asset: named.asset, file, exportDate: named.exportDate, contentBase64 }, nowMs);
  const body = result.body;
  if (body.imported === true) {
    const imported: BingAiExportResult = {
      file,
      outcome: body.status === 'success' ? 'imported' : 'unchanged',
      asset: String(body.asset),
      report: body.report as BingAiReport,
      exportDate: String(body.exportDate),
      rows: Number(body.rows),
      ...(body.archived === true ? { archived: true as const } : {}),
    };
    return json(imported, result.status);
  }
  const issues = Array.isArray(body.issues) ? (body.issues as { message?: unknown }[]) : [];
  const detail = typeof body.detail === 'string' ? body.detail
    : `${file}: ${issues.map((issue) => String(issue.message)).join('; ')}`;
  return json(refused(file, String(body.error), detail), result.status);
}

function refused(file: string, error: string, detail: string): BingAiExportResult {
  return { file, outcome: 'refused', error, detail };
}

/** The newest export date held per report, over every site in the store. */
async function heldBingAiExports(env: IngestEnv): Promise<BingAiExportsHeld> {
  const rows = await env.STORE.read((tx) =>
    tx.query<{ report: string; newest: string }>(
      `SELECT report, max(report_date)::text AS newest
         FROM noticeos.archive_runs
        WHERE integration = $1 AND report = ANY($2::text[]) AND status IN ('success','unchanged')
        GROUP BY report`,
      [BING_AI_INTEGRATION, [...BING_AI_REPORTS]],
    ),
  );
  const newest = new Map(rows.map((row) => [row.report, row.newest]));
  return { reports: BING_AI_REPORTS.map((report) => ({ report, newest: newest.get(report) ?? null })) };
}
