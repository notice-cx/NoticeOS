import { createExecutionContext, env } from 'cloudflare:test';
import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { BING_AI_EXPORTS_PATH, type BingAiExportResult, type BingAiExportsHeld } from '@noticeos/contract/bing-ai-export-files';
import { BING_AI_REPORTS } from '@noticeos/contract/signal-families';
import IngestWorker from '../src/index.js';
import {
  BING_AI_EXPORT_MAX_BYTES,
  BING_AI_FORMATS,
  BingAiExportError,
  bingAiRange,
} from '../src/bing-ai-exports.js';
import { OPERATOR_TOKEN } from './fixtures.js';
import { ARCHIVE_RUNS, archiveAsset, call, pgAll, pgCount, pgFirst, reset } from './helpers.js';

beforeEach(reset);

/** The UTF-8 BOM every one of these exports opens with, spelled by code point
 * so nobody has to trust an invisible character in this file. */
const BOM = String.fromCharCode(0xfeff);

/** A file exactly as Bing writes it: BOM, CRLF, every field quoted. */
function exportFile(lines: string[]): Uint8Array {
  return new TextEncoder().encode(`${BOM}${lines.join('\r\n')}\r\n`);
}

const QUERIES = exportFile([
  '"Grounding Query","Intent","Topic","Citations","Citation Share"',
  '"how much protein should i eat daily","Learn and Solve","Protein & Muscle Building Nutrition","42488","27.24%"',
  '"my plume food guide","Learn and Solve","Health","4299","44.06%"',
]);

const OVERVIEW = exportFile([
  '"Date","Citations","Cited Pages"',
  '"5/4/2026 12:00:00 AM","326","11"',
  '"6/15/2026 12:00:00 AM","8123","41"',
]);

const PAGES = exportFile([
  '"Page","Citations"',
  '"https://meadow.example/protein-calculator","294996"',
]);

// The topic export quotes its header cells; the opportunity export writes its
// header bare and carries no BOM. Both are copied from real downloads.
const TOPICS = exportFile([
  '"Topic","Volume Range","Queries Range","Sites Range"',
  '"Garden Planning & Layout","50M-100M","100K-500K","10K-50K"',
  '"Seeds, Bulbs & Starts","500K-1M","1K-5K","500-1K"',
]);

const OPPORTUNITIES = new TextEncoder().encode(
  [
    'Query,Topic,Citation Range',
    '"raised bed soil mix","Garden Planning & Layout","1K-5K"',
    '"when to plant garlic","Seeds, Bulbs & Starts","0-10"',
    '',
  ].join('\r\n'),
);

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

interface ImportBody {
  imported?: boolean;
  asset?: string;
  report?: string;
  exportName?: string;
  exportDate?: string;
  status?: string;
  rows?: number;
  objectKey?: string;
  fileSha256?: string;
  fileBytes?: number;
  error?: string;
  detail?: string;
  issues?: { path: string; code: string; message: string }[];
}

async function importExport(
  overrides: Record<string, unknown> = {},
  token: string | null = OPERATOR_TOKEN,
): Promise<{ status: number; body: ImportBody }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await call(
    new Request('https://ingest.local/api/bing-ai-export', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        asset: 'meadow.example',
        file: 'meadow.example_AISearchQueriesReport_8_4_2026.csv',
        exportDate: '2026-08-04',
        contentBase64: base64(QUERIES),
        ...overrides,
      }),
    }),
  );
  return { status: res.status, body: (await res.json()) as ImportBody };
}

async function archiveJson(objectKey: string): Promise<Record<string, any>> {
  const object = await env.RAW_SIGNALS.get(objectKey);
  expect(object).not.toBeNull();
  const text = await new Response(
    object!.body.pipeThrough(new DecompressionStream('gzip')),
  ).text();
  return JSON.parse(text);
}

describe('the Bing AI export formats', () => {
  /** The panel refresh measures these families on their own, from the
   * contract's list, so the importer must read exactly that list. */
  it('read exactly the report families the contract names', () => {
    expect(BING_AI_FORMATS.map((format) => format.report)).toEqual([...BING_AI_REPORTS]);
  });
});

describe('a Bing AI range', () => {
  it.each([
    ['0-10', 0, 10],
    ['101-500', 101, 500],
    ['500-1K', 500, 1_000],
    ['500K-1M', 500_000, 1_000_000],
    ['500M-1B', 500_000_000, 1_000_000_000],
  ])('reads %s as its text and the numbers it spans', (text, low, high) => {
    expect(bingAiRange(text, 'Citation Range')).toEqual({ text, low, high });
  });

  it.each(['1,000-5,000', '1.5K-2K', '1K+', '10K - 50K', '1k-5k', '5K-1K', '010-50', ''])(
    'refuses %j rather than reading a number out of it',
    (text) => {
      expect(() => bingAiRange(text, 'Citation Range')).toThrow(BingAiExportError);
    },
  );
});

describe('POST /api/bing-ai-export — the door', () => {
  it('rejects an unauthenticated import (401) and stores nothing', async () => {
    const { status, body } = await importExport({}, null);
    expect(status).toBe(401);
    expect(body.error).toBe('unauthorized');
    expect(await pgCount(`SELECT count(*) AS n FROM ${ARCHIVE_RUNS}`)).toBe(0);
  });

  it('rejects a wrong operator token (401)', async () => {
    expect((await importExport({}, 'nope')).status).toBe(401);
  });

  it('refuses a body that is not a JSON object (400)', async () => {
    const res = await call(
      new Request('https://ingest.local/api/bing-ai-export', {
        method: 'POST',
        headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
        body: 'not json',
      }),
    );
    expect(res.status).toBe(400);
  });

  it('refuses an asset the store does not know (422)', async () => {
    const { status, body } = await importExport({ asset: 'not-a-property.test' });
    expect(status).toBe(422);
    expect(body.error).toBe('unknown_asset');
    expect(await pgCount(`SELECT count(*) AS n FROM ${ARCHIVE_RUNS}`)).toBe(0);
  });

  it('refuses an export date in the future', async () => {
    const ahead = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
    const { status, body } = await importExport({ exportDate: ahead });
    expect(status).toBe(422);
    expect((body.issues ?? []).map((issue) => issue.path)).toContain('exportDate');
  });

  it('refuses a file larger than the lane accepts', async () => {
    const huge = new Uint8Array(BING_AI_EXPORT_MAX_BYTES + 1);
    huge.fill(0x41);
    const { status, body } = await importExport({ contentBase64: base64(huge) });
    expect(status).toBe(400);
    expect(body.error).toBe('bad_request');
    expect(body.detail).toContain(String(huge.byteLength));
    expect(body.detail).toContain(String(BING_AI_EXPORT_MAX_BYTES));
  });
});

// A parser that maps columns by position is how a silent corruption starts.
describe('POST /api/bing-ai-export — what it refuses to guess', () => {
  it('refuses an unrecognized header and names the five it knows (422)', async () => {
    const { status, body } = await importExport({
      contentBase64: base64(
        exportFile(['"Query","Clicks","Impressions"', '"protein","4","90"']),
      ),
    });
    expect(status).toBe(422);
    expect(body.error).toBe('bing_ai_export_unknown_format');
    expect(body.detail).toMatch(/AIPerformanceOverviewStats/);
    expect(body.detail).toMatch(/AISearchQueriesReport/);
    expect(body.detail).toMatch(/AIPageStatsReport/);
    expect(body.detail).toMatch(/AITopicsOverallPortfolio/);
    expect(body.detail).toMatch(/AITopicsTopOpportunityQueries/);
    expect(await pgCount(`SELECT count(*) AS n FROM ${ARCHIVE_RUNS}`)).toBe(0);
  });

  it('refuses a row with fewer fields than the header rather than padding it', async () => {
    const { status, body } = await importExport({
      contentBase64: base64(
        exportFile([
          '"Grounding Query","Intent","Topic","Citations","Citation Share"',
          '"my plate food guide","Learn and Solve","Health","4299","44.06%"',
          '"how much protein should i eat daily","Learn and Solve","42488"',
        ]),
      ),
    });
    expect(status).toBe(422);
    expect(body.error).toBe('bing_ai_export_ragged_row');
    expect(body.detail?.match(/\d+/g)?.slice(-3)).toEqual(['3', '3', '5']);
    expect(await pgCount(`SELECT count(*) AS n FROM ${ARCHIVE_RUNS}`)).toBe(0);
  });

  it('refuses a header that merely gained a column', async () => {
    const { status, body } = await importExport({
      contentBase64: base64(
        exportFile([
          '"Grounding Query","Intent","Topic","Citations","Citation Share","Surface"',
          '"protein","Learn and Solve","Health","42488","27.24%","Copilot"',
        ]),
      ),
    });
    expect(status).toBe(422);
    expect(body.error).toBe('bing_ai_export_unknown_format');
  });

  // `Number.parseInt('1,234')` is 1. A count read that way understates by 200x
  // and nothing anywhere would say so.
  it('refuses a count that is not digits', async () => {
    const { status, body } = await importExport({
      contentBase64: base64(
        exportFile([
          '"Page","Citations"',
          '"https://meadow.example/protein-calculator","294,996"',
        ]),
      ),
      file: 'meadow.example_AIPageStatsReport_8_4_2026.csv',
    });
    expect(status).toBe(422);
    expect(body.error).toBe('bing_ai_export_bad_count');
    expect(body.detail).toMatch(/294,996/);
  });

  it('refuses a date that is not the pinned M/D/YYYY midnight spelling', async () => {
    const { status, body } = await importExport({
      contentBase64: base64(
        exportFile(['"Date","Citations","Cited Pages"', '"2026-05-04","326","11"']),
      ),
      file: 'meadow.example_AIPerformanceOverviewStats_8_4_2026.csv',
    });
    expect(status).toBe(422);
    expect(body.error).toBe('bing_ai_export_bad_date');
  });

  // The export date is read off the filename, so a filename that disagrees with
  // the header would date the wrong report.
  it('refuses a filename that names a different export than the header (422)', async () => {
    const { status, body } = await importExport({
      file: 'meadow.example_AIPageStatsReport_8_4_2026.csv',
    });
    expect(status).toBe(422);
    expect(body.error).toBe('bing_ai_export_filename_mismatch');
  });

  it('refuses a range spelling outside the pinned shape and names the column', async () => {
    const { status, body } = await importExport({
      file: 'meadow.example_AITopicsTopOpportunityQueries_8_4_2026.csv',
      contentBase64: base64(
        new TextEncoder().encode(
          'Query,Topic,Citation Range\r\n"raised bed soil mix","Garden Planning & Layout","1K+"\r\n',
        ),
      ),
    });
    expect(status).toBe(422);
    expect(body.error).toBe('bing_ai_export_bad_range');
    expect(body.detail).toContain('Citation Range');
    expect(body.detail).toContain('"1K+"');
    expect(await pgCount(`SELECT count(*) AS n FROM ${ARCHIVE_RUNS}`)).toBe(0);
  });

  // Both new exports' names start with AITopics; a topics file renamed to the
  // opportunity export would be dated as the wrong report.
  it('refuses a topics file named as the opportunity export', async () => {
    const { status, body } = await importExport({
      file: 'meadow.example_AITopicsTopOpportunityQueries_8_4_2026.csv',
      contentBase64: base64(TOPICS),
    });
    expect(status).toBe(422);
    expect(body.error).toBe('bing_ai_export_filename_mismatch');
    expect(body.detail).toContain('AITopicsOverallPortfolio');
  });

  it('refuses bytes that are not UTF-8', async () => {
    const { status, body } = await importExport({
      contentBase64: base64(new Uint8Array([0xff, 0xfe, 0x22, 0x50])),
    });
    expect(status).toBe(422);
    expect(body.error).toBe('bing_ai_export_not_utf8');
  });
});

describe('POST /api/bing-ai-export — what it stores', () => {
  it('archives the original bytes and the parse, keyed on the export date', async () => {
    const { status, body } = await importExport();
    expect(status).toBe(201);
    expect(body).toMatchObject({
      imported: true,
      asset: 'meadow.example',
      report: 'ai-queries',
      exportName: 'AISearchQueriesReport',
      exportDate: '2026-08-04',
      status: 'success',
      rows: 2,
    });

    const row = await pgFirst<Record<string, unknown>>(`SELECT asset, integration, report, report_date, data_state, status,
              provider_rows, request_count, provider_truncated, credential_ref,
              property_ref, object_key
         FROM ${ARCHIVE_RUNS}`);
    expect(row).toMatchObject({
      asset: 'meadow.example',
      // These rows ARE Bing Webmaster Tools; the report name is what tells the
      // AI families apart from the API ones.
      integration: 'bing-webmaster',
      report: 'ai-queries',
      report_date: '2026-08-04',
      data_state: 'provider-snapshot',
      status: 'success',
      provider_rows: 2,
      request_count: 1,
      provider_truncated: 0,
      // No credential crossed this lane: a human clicked Export.
      credential_ref: 'operator-export',
    });

    const archive = await archiveJson(body.objectKey!);
    expect(archive.integration).toBe('bing-webmaster');
    expect(archive.report).toBe('ai-queries');
    expect(archive.reportDate).toBe('2026-08-04');
    // The original, byte for byte — the parse can always be redone.
    expect(archive.pages[0].response.csvBase64).toBe(base64(QUERIES));
    expect(archive.pages[0].request.file).toBe(
      'meadow.example_AISearchQueriesReport_8_4_2026.csv',
    );
    expect(archive.pages[0].request.header).toEqual([
      'Grounding Query',
      'Intent',
      'Topic',
      'Citations',
      'Citation Share',
    ]);
    expect(archive.pages[0].response.rows[0]).toEqual({
      query: 'how much protein should i eat daily',
      intent: 'Learn and Solve',
      topic: 'Protein & Muscle Building Nutrition',
      citations: 42488,
      // Percentage points, not a fraction.
      citationSharePercent: 27.24,
    });
  });

  it('reads the daily overview series and the page report too', async () => {
    const overview = await importExport({
      file: 'meadow.example_AIPerformanceOverviewStats_8_4_2026.csv',
      contentBase64: base64(OVERVIEW),
    });
    expect(overview.status).toBe(201);
    expect(overview.body.report).toBe('ai-overview');
    expect(overview.body.rows).toBe(2);
    const overviewArchive = await archiveJson(overview.body.objectKey!);
    expect(overviewArchive.pages[0].response.rows).toEqual([
      { date: '2026-05-04', citations: 326, citedPages: 11 },
      { date: '2026-06-15', citations: 8123, citedPages: 41 },
    ]);

    const pages = await importExport({
      file: 'meadow.example_AIPageStatsReport_8_4_2026.csv',
      contentBase64: base64(PAGES),
    });
    expect(pages.status).toBe(201);
    expect(pages.body.report).toBe('ai-pages');
    const pagesArchive = await archiveJson(pages.body.objectKey!);
    expect(pagesArchive.pages[0].response.rows).toEqual([
      { page: 'https://meadow.example/protein-calculator', citations: 294996 },
    ]);
  });

  it('archives the topic and opportunity exports with each range and its bounds', async () => {
    const topics = await importExport({
      file: 'meadow.example_AITopicsOverallPortfolio_8_4_2026.csv',
      contentBase64: base64(TOPICS),
    });
    expect(topics.status).toBe(201);
    expect(topics.body).toMatchObject({ report: 'ai-topics', rows: 2, status: 'success' });
    const topicsArchive = await archiveJson(topics.body.objectKey!);
    expect(topicsArchive.pages[0].response.csvBase64).toBe(base64(TOPICS));
    expect(topicsArchive.pages[0].response.rows[1]).toEqual({
      topic: 'Seeds, Bulbs & Starts',
      volumeRange: '500K-1M',
      volumeLow: 500_000,
      volumeHigh: 1_000_000,
      queriesRange: '1K-5K',
      queriesLow: 1_000,
      queriesHigh: 5_000,
      sitesRange: '500-1K',
      sitesLow: 500,
      sitesHigh: 1_000,
    });

    const opportunities = await importExport({
      file: 'meadow.example_AITopicsTopOpportunityQueries_8_4_2026.csv',
      contentBase64: base64(OPPORTUNITIES),
    });
    expect(opportunities.status).toBe(201);
    expect(opportunities.body).toMatchObject({ report: 'ai-opportunity-queries', rows: 2 });
    const opportunitiesArchive = await archiveJson(opportunities.body.objectKey!);
    expect(opportunitiesArchive.pages[0].response.csvBase64).toBe(base64(OPPORTUNITIES));
    expect(opportunitiesArchive.pages[0].response.rows).toEqual([
      {
        query: 'raised bed soil mix',
        topic: 'Garden Planning & Layout',
        citationRange: '1K-5K',
        citationsLow: 1_000,
        citationsHigh: 5_000,
      },
      {
        query: 'when to plant garlic',
        topic: 'Seeds, Bulbs & Starts',
        citationRange: '0-10',
        citationsLow: 0,
        citationsHigh: 10,
      },
    ]);

    for (const [file, bytes] of [
      ['meadow.example_AITopicsOverallPortfolio_8_4_2026.csv', TOPICS],
      ['meadow.example_AITopicsTopOpportunityQueries_8_4_2026.csv', OPPORTUNITIES],
    ] as const) {
      const again = await importExport({ file, contentBase64: base64(bytes) });
      expect(again.status).toBe(200);
      expect(again.body.status).toBe('unchanged');
    }
    expect((await env.RAW_SIGNALS.list()).objects).toHaveLength(2);
  });

  // "Did that land?" must be answerable by running it again.
  it('records a re-import of the same file as unchanged, with no second copy', async () => {
    const first = await importExport();
    expect(first.status).toBe(201);
    const again = await importExport();
    expect(again.status).toBe(200);
    expect(again.body.status).toBe('unchanged');
    expect(again.body.objectKey).toBe(first.body.objectKey);

    // Two attempts on the manifest — the second one proves the import ran — and
    // exactly one object in the bucket.
    expect(await pgCount(`SELECT count(*) AS n FROM ${ARCHIVE_RUNS}`)).toBe(2);
    expect((await env.RAW_SIGNALS.list()).objects).toHaveLength(1);
  });

  it('lands a later export beside the earlier one as the next dated snapshot', async () => {
    const july = await importExport({
      file: 'meadow.example_AISearchQueriesReport_7_12_2026.csv',
      exportDate: '2026-07-12',
      contentBase64: base64(
        exportFile([
          '"Grounding Query","Intent","Topic","Citations","Citation Share"',
          '"how much protein should i eat daily","Learn and Solve","Protein & Muscle Building Nutrition","30129","27.93%"',
        ]),
      ),
    });
    expect(july.status).toBe(201);
    const august = await importExport();
    expect(august.status).toBe(201);

    const rows = await pgAll<{ report_date: string; provider_rows: number }>(`SELECT report_date, provider_rows FROM ${ARCHIVE_RUNS}
        WHERE report = 'ai-queries' ORDER BY report_date`);
    expect(rows.results).toEqual([
      { report_date: '2026-07-12', provider_rows: 1 },
      { report_date: '2026-08-04', provider_rows: 2 },
    ]);
  });

  // An export with no rows is a real observation — a property Bing's assistants
  // did not cite — and must archive rather than error.
  it('archives an export that carries only a header', async () => {
    const { status, body } = await importExport({
      contentBase64: base64(
        exportFile(['"Grounding Query","Intent","Topic","Citations","Citation Share"']),
      ),
    });
    expect(status).toBe(201);
    expect(body.rows).toBe(0);
  });
});

// The Tower's file drop names only the file: the site and export date come off
// Bing's filename, and each file answers on its own.
describe('the Tower file drop', () => {
  const tower = () => new IngestWorker(createExecutionContext(), env);
  async function drop(file: string, bytes: Uint8Array): Promise<{ status: number; body: BingAiExportResult }> {
    const response = await tower().bingAiExports(new Request(`http://localhost${BING_AI_EXPORTS_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ file, contentBase64: base64(bytes) }),
    }));
    return { status: response.status, body: (await response.json()) as BingAiExportResult };
  }
  async function held(): Promise<Record<string, string | null>> {
    const response = await tower().bingAiExports(new Request(`http://localhost${BING_AI_EXPORTS_PATH}`));
    expect(response.status).toBe(200);
    const body = (await response.json()) as BingAiExportsHeld;
    return Object.fromEntries(body.reports.map(({ report, newest }) => [report, newest]));
  }

  it('answers each file with its own result, reading the site and date off the filename', async () => {
    const first = await drop('meadow.example_AISearchQueriesReport_8_4_2026.csv', QUERIES);
    expect(first).toEqual({ status: 201, body: {
      file: 'meadow.example_AISearchQueriesReport_8_4_2026.csv', outcome: 'imported',
      asset: 'meadow.example', report: 'ai-queries', exportDate: '2026-08-04', rows: 2,
    } });
    expect((await drop('meadow.example_AISearchQueriesReport_8_4_2026.csv', QUERIES)).body).toMatchObject({ outcome: 'unchanged' });

    const renamed = await drop('meadow.example_AISearchQueriesReport_8_4_2026 (1).csv', QUERIES);
    expect(renamed.status).toBe(422);
    expect(renamed.body).toMatchObject({ outcome: 'refused', error: 'bing_ai_export_filename' });
    const elsewhere = await drop('unknown.example_AIPageStatsReport_8_4_2026.csv', PAGES);
    expect(elsewhere.body).toMatchObject({ outcome: 'refused', error: 'unknown_asset' });
    const mismatched = await drop('meadow.example_AIPageStatsReport_8_4_2026.csv', OVERVIEW);
    expect(mismatched.body).toMatchObject({ outcome: 'refused', error: 'bing_ai_export_filename_mismatch' });
    expect(await pgCount(`SELECT count(*) AS n FROM ${ARCHIVE_RUNS}`)).toBe(2);
  });

  it('says when an imported file belongs to an archived asset, whose panels are not rebuilt', async () => {
    onTestFinished(await archiveAsset('meadow.example'));
    expect((await drop('meadow.example_AIPageStatsReport_8_4_2026.csv', PAGES)).body)
      .toMatchObject({ outcome: 'imported', asset: 'meadow.example', archived: true });
  });

  it('lists the newest export held for each report', async () => {
    expect(Object.values(await held()).every((newest) => newest === null)).toBe(true);
    await drop('meadow.example_AIPerformanceOverviewStats_8_4_2026.csv', OVERVIEW);
    await drop('meadow.example_AIPerformanceOverviewStats_9_7_2026.csv', OVERVIEW);
    await drop('meadow.example_AIPageStatsReport_8_4_2026.csv', PAGES);
    expect(await held()).toMatchObject({ 'ai-overview': '2026-09-07', 'ai-pages': '2026-08-04', 'ai-queries': null });
  });
});
