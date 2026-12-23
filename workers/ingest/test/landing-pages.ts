import { env } from 'cloudflare:test';
import { storeArchiveRun } from './helpers.js';

export interface LandingPageRow {
  landingPage: string;
  sessions: number;
}

/** Archives one day of a site's landing-page visits, as the GA4 collector stores it. */
export async function seedLandingPages(asset: string, date: string, rows: LandingPageRow[]): Promise<void> {
  const envelope = {
    schemaVersion: 1,
    provider: 'google',
    integration: 'ga4',
    report: 'landing-pages',
    asset,
    credentialRef: 'test-account',
    propertyRef: 'properties/123456',
    reportDate: date,
    collectedAt: `${date}T12:15:00.000Z`,
    dataState: 'provider-final',
    providerRows: rows.length,
    providerTruncated: false,
    pages: [
      {
        request: { startDate: date, endDate: date },
        response: {
          dimensionHeaders: [{ name: 'landingPage' }],
          metricHeaders: [{ name: 'sessions' }],
          rows: rows.map((row) => ({
            dimensionValues: [{ value: row.landingPage }],
            metricValues: [{ value: String(row.sessions) }],
          })),
        },
      },
    ],
  };
  const bytes = new TextEncoder().encode(JSON.stringify(envelope));
  const compressed = await new Response(
    new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip')),
  ).arrayBuffer();
  const objectKey = `raw/google/ga4/${asset}/landing-pages/${date}/test.json.gz`;
  await env.RAW_SIGNALS.put(objectKey, compressed, {
    httpMetadata: { contentType: 'application/json', contentEncoding: 'gzip' },
  });
  await storeArchiveRun({
    id: crypto.randomUUID(),
    asset,
    integration: 'ga4',
    report: 'landing-pages',
    credential_ref: 'test-account',
    property_ref: 'properties/123456',
    report_date: date,
    finished_at: `${date}T12:15:00.000Z`,
    data_state: 'provider-final',
    provider_rows: rows.length,
    request_count: 1,
    object_key: objectKey,
    content_sha256: await crypto.subtle.digest('SHA-256', compressed).then((buf) =>
      [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join(''),
    ),
    object_bytes: compressed.byteLength,
  });
}
