import { env } from 'cloudflare:test';
import { dataForSeoReportsFor } from '@noticeos/contract';
import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { forgetConfigCache, seedConfigDocuments } from '../src/config-store.js';
import { runCustomerSiteCheck } from '../src/customer-site-health.js';
import { SEARCH_REVIEW_RULE_ID, runSearchReviewCheck } from '../src/search-review-check.js';
import constants from './fixture-config/constants.json';
import serpPanelConfig from './fixture-config/serp-panel.json';
import signalPanels from './fixture-config/signal-panels.json';
import { emptyTables, flagRows, reset, storeArchiveRun, stubFetch } from './helpers.js';

const ASSET = 'northwind.example';
const HOUR = 3_600_000;
const REPORT_DATE = '2026-08-03';
const LANDED = Date.parse('2026-08-03T12:47:31.000Z');
const PANEL_ASSETS = new Set(Object.keys(serpPanelConfig.assets));

beforeEach(async () => {
  await reset();
  await emptyTables(['config_documents']);
  forgetConfigCache();
});

/** A complete weekly collection: every family the site owed that day. */
async function collect(reportDate = REPORT_DATE, finishedAt = LANDED): Promise<void> {
  for (const report of dataForSeoReportsFor(ASSET, PANEL_ASSETS, reportDate)) {
    await storeArchiveRun({
      id: crypto.randomUUID(), asset: ASSET, integration: 'dataforseo', report, credential_ref: 'test-cred',
      property_ref: 'example.test', report_date: reportDate, finished_at: new Date(finishedAt).toISOString(),
      status: 'success', provider_rows: 40, request_count: 6, provider_truncated: false,
      object_key: `signals/${ASSET}/${reportDate}/${crypto.randomUUID()}.json.gz`, content_sha256: 'a'.repeat(64),
      object_bytes: 1024, provider_cost_usd: 0.024,
    });
  }
}

type Payload = { projects: Record<string, unknown>[]; ntasks?: Record<string, unknown> };

/** The task snapshot read this many hours after the report was collected. */
async function tasksRead(hours: number, payload: Payload): Promise<void> {
  await env.STORE.write((tx) =>
    tx.execute(
      'INSERT INTO noticeos.task_snapshots (workspace_id, captured_at, payload) VALUES ($1::uuid, $2::timestamptz, $3::jsonb)',
      [tx.workspaceId, new Date(LANDED + hours * HOUR).toISOString(), JSON.stringify(payload)],
    ),
  );
}

const site = (fields: Record<string, unknown> = {}): Payload => ({ projects: [{ asset: ASSET, prefix: 'nw', ok: true, ...fields }] });
const review = (panelDate: string, newestPanelDate?: string) => ({
  beadId: 'nw-4q2', panelDate, dueAt: null, status: 'open', closedAt: null, ...(newestPanelDate ? { newestPanelDate } : {}),
});

const check = (hours: number, filing = true) => runSearchReviewCheck(env, { assets: [ASSET], filing, nowMs: LANDED + hours * HOUR });

async function alerts() {
  return (await flagRows('asset_id = $1 AND rule_id = $2', [ASSET, SEARCH_REVIEW_RULE_ID])).map((row) => ({
    severity: row.severity, message: row.message, open: row.resolved_at === null,
    inputs: JSON.parse(row.rule_inputs ?? 'null') as Record<string, unknown>,
  }));
}

describe('a collected search report with no review task', () => {
  it('raises one warning after 36 hours, refreshes it nightly and closes it when the review is filed', async () => {
    await collect();
    await tasksRead(35, site({ panelReview: null }));
    expect(await check(35)).toMatchObject({ assets: 1, fired: 0, failed: [] });

    await tasksRead(37, site({ panelReview: null }));
    expect(await check(37)).toMatchObject({ fired: 1, refreshed: 0, resolved: 0 });
    expect(await alerts()).toEqual([{
      severity: 'warn', open: true, message: 'The 2026-08-03 search report has no review task',
      inputs: expect.objectContaining({
        reportDate: REPORT_DATE, landedAt: new Date(LANDED).toISOString(), newestReviewDate: null,
        tasksReadAt: new Date(LANDED + 37 * HOUR).toISOString(), occurrences: 1,
      }),
    }]);

    await tasksRead(61, site({ panelReview: null }));
    expect(await check(61)).toMatchObject({ fired: 0, refreshed: 1 });
    expect((await alerts())[0]!.inputs.occurrences).toBe(2);

    await tasksRead(85, site({ panelReview: review(REPORT_DATE, REPORT_DATE) }));
    expect(await check(85)).toMatchObject({ resolved: 1 });
    expect(await alerts()).toMatchObject([{ open: false }]);
  });

  it('counts only the wait the task list itself covers', async () => {
    await collect();
    await tasksRead(20, site({ panelReview: null }));
    // The task list was last read 20 hours after the report, however late it is now.
    expect(await check(100)).toMatchObject({ fired: 0 });
  });

  it('reads an older review as the wrong one, and an older open one as no obstacle', async () => {
    await collect();
    await tasksRead(40, site({ panelReview: review('2026-07-27', '2026-07-27') }));
    expect(await check(40)).toMatchObject({ fired: 1 });
    expect((await alerts())[0]!.inputs.newestReviewDate).toBe('2026-07-27');

    await tasksRead(41, site({ panelReview: review('2026-07-27', REPORT_DATE) }));
    expect(await check(41)).toMatchObject({ resolved: 1 });
  });

  it('keeps an open alert while a newer report is still inside its wait', async () => {
    await collect();
    await tasksRead(40, site({ panelReview: null }));
    await check(40);
    await collect('2026-08-10', LANDED + 7 * 24 * HOUR);
    await tasksRead(7 * 24 + 10, site({ panelReview: null }));
    expect(await check(7 * 24 + 10)).toMatchObject({ fired: 0, refreshed: 0, resolved: 0 });
    expect(await alerts()).toMatchObject([{ open: true, inputs: { reportDate: REPORT_DATE } }]);
  });

  it.each<[string, Payload | null]>([
    ['no task list was ever read', null],
    ['the task list could not be reached', { projects: [], ntasks: { mapping: 'unavailable' } }],
    ["the site's tasks could not be read", site({ ok: false })],
    ['the reader did not look for reviews', site()],
    ['the reader does not say which report was reviewed last', site({ panelReview: review('2026-07-27') })],
  ])('neither raises nor closes when %s', async (_, payload) => {
    const onlyRead = async (hours: number, read: Payload | null) => {
      await emptyTables(['task_snapshots']);
      if (read) await tasksRead(hours, read);
    };
    await collect();
    await onlyRead(40, payload);
    expect(await check(40)).toMatchObject({ fired: 0, failed: [] });

    await onlyRead(41, site({ panelReview: null }));
    expect(await check(41)).toMatchObject({ fired: 1 });
    await onlyRead(64, payload);
    expect(await check(64)).toMatchObject({ fired: 0, refreshed: 0, resolved: 0, failed: [] });
    expect(await alerts()).toMatchObject([{ open: true }]);
  });

  it('owes no review where nothing files one', async () => {
    await collect();
    await tasksRead(40, site({ panelReview: null }));
    expect(await check(40)).toMatchObject({ fired: 1 });

    // A workspace without automatic task filing.
    expect(await check(41, false)).toMatchObject({ resolved: 1 });
    // A site with no task project.
    expect(await check(42)).toMatchObject({ fired: 1 });
    await tasksRead(43, { projects: [] });
    expect(await check(43)).toMatchObject({ resolved: 1 });
  });

  it.each([
    ['Search review tasks is paused', { 'config/constants.json': { ...constants, schedules: { 'panel-review': { enabled: false } } } }],
    ["the site's daily refresh is off", {
      'config/signal-panels.json': {
        ...signalPanels, assets: { ...signalPanels.assets, [ASSET]: { ...signalPanels.assets[ASSET], enabled: false } },
      },
    }],
  ])('owes no review when %s', async (_, documents) => {
    await collect();
    await tasksRead(40, site({ panelReview: null }));
    const seeded = await seedConfigDocuments(env, { documents, actor: 'config:seed' }, LANDED);
    expect(seeded.ok, JSON.stringify(seeded)).toBe(true);
    onTestFinished(async () => {
      await emptyTables(['config_documents']);
      forgetConfigCache();
    });
    forgetConfigCache();
    expect(await check(40)).toMatchObject({ fired: 0 });
  });
});

describe('on a customer server', () => {
  const WORKSPACE = '11111111-1111-4111-8111-111111111111';
  const ORIGIN = `https://${ASSET}`;

  /** The site's nightly check, with automatic task filing on or off. */
  async function nightly(filing: boolean) {
    const page = () => new Response('<html><head><title>Northwind</title></head><body>Home</body></html>', { headers: { 'content-type': 'text/html' } });
    return runCustomerSiteCheck(env, {
      siteChecks: [{ workspaceId: WORKSPACE, asset: ASSET, origins: [ORIGIN] }],
      taskFollowups: filing ? [{ workspaceId: WORKSPACE, serviceId: '22222222-2222-4222-8222-222222222222' }] : [],
    } as never, WORKSPACE, ASSET, 'hygiene', stubFetch({
      [`${ORIGIN}/`]: page,
      [`${ORIGIN}/robots.txt`]: () => new Response('User-agent: *\nAllow: /\n', { headers: { 'content-type': 'text/plain' } }),
      [`${ORIGIN}/sitemap.xml`]: () => new Response(`<urlset><url><loc>${ORIGIN}/</loc></url></urlset>`, { headers: { 'content-type': 'application/xml' } }),
    }));
  }

  it('checks reviews only where the server files review tasks', async () => {
    const landed = Date.now() - 48 * HOUR;
    await collect(new Date(landed).toISOString().slice(0, 10), landed);
    await tasksRead((Date.now() - LANDED) / HOUR, site({ panelReview: null }));
    await nightly(false);
    expect(await alerts()).toEqual([]);
    expect(await nightly(true)).toMatchObject({ failed: 0 });
    expect(await alerts()).toMatchObject([{ open: true }]);
  });
});
