/** Bing AI Performance export files as they arrive: Bing's download name, the
 * largest file the import takes, and the Tower route that takes them. The
 * ingest import route is the one place a file is checked and refused; this
 * module holds only what the command, the Tower and that route must agree on. */

import { BING_AI_INTEGRATION, BING_AI_REPORTS, type BingAiReport } from './signal-families.mjs';

/** One file per POST; GET lists the newest export held per report. */
export const BING_AI_EXPORTS_PATH = `/api/integrations/${BING_AI_INTEGRATION}/ai-exports`;

/**
 * The largest file the import accepts: three orders of magnitude above the
 * observed exports, so an accidental drop of the wrong file is refused at the
 * door instead of being base64'd into the archive.
 */
export const BING_AI_EXPORT_MAX_BYTES = 4 * 1024 * 1024;

/** Base64 is 4 characters per 3 bytes; the slack covers padding and any
 * newlines a caller's encoder inserted. */
export const BING_AI_EXPORT_BASE64_MAX = Math.ceil((BING_AI_EXPORT_MAX_BYTES * 4) / 3) + 1024;

export const BING_AI_EXPORT_FILE_NAME_MAX = 255;

/** One file's JSON body: the base64, the name (escaped at most 6 bytes a
 * character) and the keys around them. */
export const BING_AI_EXPORT_BODY_MAX = BING_AI_EXPORT_BASE64_MAX + BING_AI_EXPORT_FILE_NAME_MAX * 6 + 1024;

/**
 * How Bing names the download: `<site>_<ExportName>_<M>_<D>_<YYYY>.csv`. Four
 * of the five exports carry no date column, so the filename is the only place
 * their date lives.
 */
export const BING_AI_EXPORT_FILE_RE =
  /^(?<asset>[a-z0-9][a-z0-9.-]*)_(?<exportName>[A-Za-z0-9]+)_(?<month>\d{1,2})_(?<day>\d{1,2})_(?<year>\d{4})\.csv$/;

export interface BingAiExportFileName {
  asset: string;
  exportName: string;
  /** `YYYY-MM-DD`, a real calendar day. */
  exportDate: string;
}

/** What Bing's filename says this file is, or null when it says nothing. */
export function describeBingAiExportFile(basename: string): BingAiExportFileName | null {
  const groups = BING_AI_EXPORT_FILE_RE.exec(basename)?.groups;
  if (!groups) return null;
  const exportDate = `${groups.year}-${groups.month!.padStart(2, '0')}-${groups.day!.padStart(2, '0')}`;
  // A calendar check, not a regex one: 2_30_2026 matches the shape and is not a day.
  const parsed = new Date(`${exportDate}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== exportDate) return null;
  return { asset: groups.asset!, exportName: groups.exportName!, exportDate };
}

/** The refusal for a file over the limit, shared by the route and the Tower
 * so a body too large to forward reads the same as one the route refused. */
export function bingAiExportTooLarge(file: string, bytes: number): string {
  return `${file} is ${bytes} bytes; this import accepts at most ${BING_AI_EXPORT_MAX_BYTES}. ` +
    'A Bing AI Performance export is kilobytes — check that this is the file you meant to drop.';
}

/** A Tower request to the route, as the shared request check reads it. */
export type BingAiExportRequest =
  | { kind: 'held' }
  | { kind: 'import'; file: string; contentBase64: string };

/** One file's outcome from the Tower route. */
export type BingAiExportResult =
  | { file: string; outcome: 'imported' | 'unchanged'; asset: string; report: BingAiReport; exportDate: string; rows: number }
  | { file: string; outcome: 'refused'; error: string; detail: string };

/** The newest export date held for each report, across the workspace's sites. */
export interface BingAiExportsHeld {
  reports: { report: BingAiReport; newest: string | null }[];
}

export { BING_AI_REPORTS };
