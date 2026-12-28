// Google is stubbed at the HTTP boundary. Collections use disposable Postgres.
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { connectCredential } from '../src/credential-connect.js';
import { disconnectCredential } from '../src/credential-probes.js';
import { applyConfigOps, forgetConfigCache, getConfigDocument } from '../src/config-store.js';
import { runAdSenseRevenue } from '../src/adsense.js';
import { runCollectNow } from '../src/dispatch.js';
import type { LaneRegister } from '../src/lane-mapping.js';
import { importLedgerRows } from '../src/routes/revenue.js';
import { discoverSites } from '../src/site-discovery.js';
import { asOwner, forgetConfigDocuments, pgCount, pgRows, reset } from './helpers.js';
import { changeSites, siteInStore } from './sites';

const NOW = Date.parse('2026-09-09T15:00:00Z');
const ASSET = 'meadow.example';
const ACCOUNT = 'accounts/pub-123';
const SITE = `${ACCOUNT}/sites/site-1`;
const OTHER_SITE = `${ACCOUNT}/sites/site-2`;
const SCOPE = 'https://www.googleapis.com/auth/adsense.readonly';
const credential = { provider: 'adsense', fields: {
  ADSENSE_CLIENT_ID: 'synthetic-client.apps.googleusercontent.com',
  ADSENSE_CLIENT_SECRET: 'synthetic-client-secret',
  ADSENSE_REFRESH_TOKEN: 'synthetic-refresh-token',
} };

function google(scope = SCOPE) {
  const reports: Array<{ date: string; amount: string; id: string }> = [
    { date: '2026-09-01', amount: '1.23', id: 'site:1' },
    { date: '2026-09-02', amount: '0', id: 'site:1' },
  ];
  const refused = new Set<string>();
  const sites = [
    { name: SITE, domain: ASSET, reportingDimensionId: 'site:1', state: 'READY' },
    { name: OTHER_SITE, domain: 'northwind.example', reportingDimensionId: 'site:2', state: 'READY' },
  ];
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
    // workerd's own validation: a plain fetch mock would accept options the runtime refuses.
    new Request(input, init);
    const url = new URL(String(input));
    if (url.href === 'https://oauth2.googleapis.com/token') {
      expect(init?.method).toBe('POST');
      expect(new URLSearchParams(String(init?.body)).get('refresh_token')).toBe(credential.fields.ADSENSE_REFRESH_TOKEN);
      return Response.json({ access_token: 'synthetic-access', scope });
    }
    expect(url.origin).toBe('https://adsense.googleapis.com');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer synthetic-access');
    if (url.pathname === '/v2/accounts') return Response.json({ accounts: [{ name: ACCOUNT }] });
    if (url.pathname === `/v2/${ACCOUNT}/sites`) return Response.json(url.searchParams.has('pageToken')
      ? { sites: [sites[1]] }
      : { sites: [sites[0]], nextPageToken: 'another-page' });
    const site = sites.find(({ name }) => url.pathname === `/v2/${name}`);
    if (site) return refused.has(site.name) ? new Response(null, { status: 404 }) : Response.json(site);
    if (url.pathname === `/v2/${ACCOUNT}/reports:generate`) {
      expect(url.searchParams.get('reportingTimeZone')).toBe('GOOGLE_TIME_ZONE');
      expect(url.searchParams.get('startDate.month')).toBe('8');
      const id = url.searchParams.get('filters')!.replace('OWNED_SITE_ID==', '');
      const through = `2026-09-${url.searchParams.get('endDate.day')!.padStart(2, '0')}`;
      const rows = reports.filter(report => report.id === id && report.date <= through);
      return Response.json({
        totalMatchedRows: String(rows.length),
        headers: [{ name: 'DATE' }, { name: 'OWNED_SITE_ID' }, { name: 'ESTIMATED_EARNINGS', currencyCode: 'EUR' }],
        rows: rows.map(({ date, id, amount }) => ({ cells: [{ value: date }, { value: id }, { value: amount }] })),
      });
    }
    throw new Error(`Unexpected fixture route ${url.pathname}`);
  });
  return { fetchImpl, reports, refused };
}

async function mapSite() {
  expect(await applyConfigOps(env, { actor: 'operator', reason: 'Map the AdSense site', ops: [{
    kind: 'file-json-insert', file: 'config/integrations.json', pointer: `/assets/${ASSET}/adsense`,
    value: { status: 'needs-setup', since: '2026-09-09', adsenseSite: SITE },
  }] })).toMatchObject({ ok: true });
}

async function changeMapping(asset: string, value: { status: string; adsenseSite?: string }) {
  await asOwner(`UPDATE noticeos.config_documents SET version = version + 1,
    body = jsonb_set(body::jsonb, ARRAY['assets', '${asset}', 'adsense'], '${JSON.stringify(value)}'::jsonb)::json WHERE document_key = 'integrations'`);
  forgetConfigCache(env.STORE);
}

beforeEach(async () => {
  await reset();
  await forgetConfigDocuments(['config/integrations.json']);
  forgetConfigCache(env.STORE);
});

it('refuses grants outside read-only AdSense before calling the AdSense API or storing a credential', async () => {
  const { fetchImpl } = google('https://www.googleapis.com/auth/adsense');
  const connected = await connectCredential(env, credential, { fetchImpl, nowMs: NOW });
  expect(connected).toMatchObject({ ok: true, verdict: 'refused' });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(await pgCount("SELECT COUNT(*) AS n FROM noticeos.integration_connections WHERE provider = 'adsense'")).toBe(0);
});

it('collects only the mapped site, refreshes changed earnings and keeps one current monthly figure', async () => {
  const { fetchImpl, reports } = google();
  const options = { fetchImpl, nowMs: NOW };
  expect(await connectCredential(env, credential, options)).toMatchObject({ ok: true, verdict: 'accepted' });
  expect(await discoverSites(env, 'adsense', options)).toMatchObject({
    ok: true, sites: [
      { ref: SITE, host: ASSET, mapping: { adsenseSite: SITE } },
      { ref: OTHER_SITE, host: 'northwind.example' },
    ],
  });
  await mapSite();

  const manual = await importLedgerRows([{
    kind: 'revenue', asset: ASSET, period: '2026-09', family: 'ads', source: 'adsense-report',
    amount: 1, currency: 'EUR', booking_state: 'estimated',
    coverage_start: '2026-09-01', coverage_end: '2026-09-02', coverage_complete: false,
  }], env.STORE);
  expect(manual.inserted).toBe(1);

  const run = () => runCollectNow(env, { provider: 'adsense', assets: [ASSET, 'northwind.example'] }, options);
  expect(await run()).toMatchObject({ ok: true, sites: [{ asset: ASSET, outcome: 'collected' }] });
  expect(await run()).toMatchObject({ ok: true, sites: [{ asset: ASSET, outcome: 'collected' }] });
  expect(await pgCount("SELECT COUNT(*) AS n FROM noticeos.revenue_observations WHERE source = 'adsense'")).toBe(2);
  reports[0]!.amount = '2.75';
  expect(await run()).toMatchObject({ ok: true, sites: [{ asset: ASSET, outcome: 'collected' }] });
  expect(await pgCount("SELECT COUNT(*) AS n FROM noticeos.revenue_observations WHERE source = 'adsense'")).toBe(3);
  reports.length = 0;
  options.nowMs += 3_600_000;
  expect(await run()).toMatchObject({ ok: true, sites: [{ asset: ASSET, outcome: 'skipped', code: 'unpublished' }] });
  // Every read that worked says which days it asked for, one without earnings too.
  expect(await pgRows(
    `SELECT asset_id, account_ref, read_at = $1::timestamptz AS newest, first_day::text AS first, last_day::text AS last
       FROM noticeos.revenue_reads WHERE source = 'adsense' ORDER BY read_at`, [new Date(options.nowMs).toISOString()],
  )).toEqual([false, true].map(newest => ({ asset_id: ASSET, account_ref: SITE, newest, first: '2026-08-01', last: '2026-09-08' })));
  // A report with no earnings is still a completed read, so the source is not overdue.
  expect(await pgRows(
    `SELECT s.outcome, s.last_success_finished_at = $1::timestamptz AS current
       FROM noticeos.integration_capability_state s JOIN noticeos.capability_targets t USING (workspace_id, target_seq)
      WHERE t.capability = 'adsense-revenue'`, [new Date(options.nowMs).toISOString()],
  )).toEqual([{ outcome: 'success', current: true }]);

  expect(await pgRows(
    `SELECT asset_id, revenue_date::text AS day, amount_minor::text AS amount, currency
       FROM noticeos.current_revenue WHERE source = 'adsense' ORDER BY revenue_date`,
  )).toEqual([
    { asset_id: ASSET, day: '2026-09-01', amount: '275', currency: 'EUR' },
    { asset_id: ASSET, day: '2026-09-02', amount: '0', currency: 'EUR' },
  ]);
  expect(await pgRows(
    `SELECT amount_minor::text AS amount, source FROM noticeos.financial_ledger
      WHERE asset_id = $1 AND period_month = '2026-09-01' AND kind = 'revenue'`, [ASSET],
  )).toEqual([{ amount: '275', source: 'adsense' }]);
});

it('reports a missing revenue-source migration before requesting a report', async () => {
  const { fetchImpl } = google();
  const options = { fetchImpl, nowMs: NOW };
  expect(await connectCredential(env, credential, options)).toMatchObject({ ok: true, verdict: 'accepted' });
  await mapSite();
  fetchImpl.mockClear();
  await asOwner("UPDATE noticeos_ref.revenue_sources SET source = 'adsense-withheld-test' WHERE source = 'adsense'");
  try {
    expect(await runCollectNow(env, { provider: 'adsense', assets: [ASSET] }, options)).toMatchObject({
      ok: false, error: 'database-update-required',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  } finally {
    await asOwner("UPDATE noticeos_ref.revenue_sources SET source = 'adsense' WHERE source = 'adsense-withheld-test'");
  }
});

it('collects from a database that cannot save the days of a read yet', async () => {
  const { fetchImpl } = google();
  const options = { fetchImpl, nowMs: NOW };
  expect(await connectCredential(env, credential, options)).toMatchObject({ ok: true, verdict: 'accepted' });
  await mapSite();
  await asOwner('ALTER TABLE noticeos.revenue_reads RENAME TO revenue_reads_withheld');
  try {
    expect(await runCollectNow(env, { provider: 'adsense', assets: [ASSET] }, options)).toMatchObject({ ok: true, sites: [{ asset: ASSET, outcome: 'collected' }] });
  } finally {
    await asOwner('ALTER TABLE noticeos.revenue_reads_withheld RENAME TO revenue_reads');
  }
});

describe('a product that leaves its AdSense site', () => {
  const DAY = 86_400_000;
  const { fetchImpl, reports, refused } = google();
  /** The daily run, `day` days after the first. */
  const run = async (day: number, assets?: string[]) => {
    fetchImpl.mockClear();
    const { body } = await getConfigDocument(env, 'config/integrations.json');
    return runAdSenseRevenue(env, { fetchImpl, nowMs: NOW + day * DAY, laneRegister: body as LaneRegister, assets });
  };
  const reads = async () => (await pgRows(
    `SELECT account_ref AS site, last_day::text AS through, left_on::text AS "left" FROM noticeos.revenue_reads
      WHERE asset_id = $1 ORDER BY read_at, account_ref`, [ASSET])).map(({ site, through, left }) => [site, through, left]);
  const earnings = () => pgRows(
    "SELECT asset_id AS asset, revenue_date::text AS day FROM noticeos.current_revenue WHERE source = 'adsense' ORDER BY 1, 2");
  const earnedOn = (...days: string[]) =>
    void reports.splice(0, reports.length, ...days.map(date => ({ date, amount: '1.50', id: 'site:1' })));
  const OTHER = 'northwind.example';
  const first = [SITE, '2026-09-08', null];
  /** What the run on the next day saves: that the product left, and the last read. */
  const found = [SITE, null, '2026-09-10'];
  const last = [SITE, '2026-09-09', '2026-09-10'];

  beforeEach(async () => {
    refused.clear();
    earnedOn('2026-09-08', '2026-09-09', '2026-09-10');
    expect(await connectCredential(env, credential, { fetchImpl, nowMs: NOW })).toMatchObject({ ok: true, verdict: 'accepted' });
    await mapSite();
    expect(await run(0)).toMatchObject({ outcome: 'ran', sites: [{ asset: ASSET, outcome: 'collected', code: null }] });
    expect(await reads()).toEqual([first]);
  });

  it('for another one is read there one last time, before the new site', async () => {
    await changeMapping(ASSET, { status: 'needs-setup', adsenseSite: OTHER_SITE });
    expect(await run(1)).toMatchObject({ sites: [{ asset: ASSET, code: 'unpublished' }] });
    const moved = [first, found, last, [OTHER_SITE, '2026-09-09', null]];
    expect(await reads()).toEqual(moved);
    await run(2);
    expect(await reads()).toEqual([...moved, [OTHER_SITE, '2026-09-10', null]]);
    expect(await earnings()).toEqual([{ asset: ASSET, day: '2026-09-08' }, { asset: ASSET, day: '2026-09-09' }]);
  });

  it.each([
    ['Collect now, after a day whose usual read failed', [ASSET], 1], ['a second run of the whole job', undefined, 0],
  ])('and is collected at once by %s keeps the day of the move', async (_, assets, late) => {
    await asOwner(`UPDATE noticeos.revenue_reads SET read_at = read_at - interval '${late} days'`);
    await changeMapping(ASSET, { status: 'needs-setup', adsenseSite: OTHER_SITE });
    expect(await run(0.1, assets)).toMatchObject({ sites: [{ asset: ASSET, code: 'unpublished' }] });
    expect(await reads()).toEqual([first, [OTHER_SITE, '2026-09-08', null]]);
    await run(1);
    expect(await reads()).toEqual([first, [OTHER_SITE, '2026-09-08', null], found, last, [OTHER_SITE, '2026-09-09', null]]);
    expect(await earnings()).toEqual([{ asset: ASSET, day: '2026-09-08' }, { asset: ASSET, day: '2026-09-09' }]);
  });

  it('to earn elsewhere is read there one last time and then left alone', async () => {
    await changeMapping(ASSET, { status: 'skipped', adsenseSite: SITE });
    expect(await run(1)).toMatchObject({ outcome: 'skipped', sites: [] });
    expect(await reads()).toEqual([first, found, last]);
    expect(await run(2)).toMatchObject({ outcome: 'skipped', detail: 'No products are mapped to AdSense.' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('is read at the new one though the old one refuses, which the next runs try again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    refused.add(SITE);
    await changeMapping(ASSET, { status: 'needs-setup', adsenseSite: OTHER_SITE });
    expect(await run(1)).toMatchObject({ outcome: 'skipped', sites: [{ asset: ASSET, code: 'unpublished' }] });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('adsense_http_404'));
    expect(await reads()).toEqual([first, found, [OTHER_SITE, '2026-09-09', null]]);
    refused.clear();
    await run(2);
    expect(await reads()).toEqual([first, found, [OTHER_SITE, '2026-09-09', null], last, [OTHER_SITE, '2026-09-10', null]]);
    // Not what the old site earned after the product had left it.
    expect(await earnings()).toEqual([{ asset: ASSET, day: '2026-09-08' }, { asset: ASSET, day: '2026-09-09' }]);
    warn.mockRestore();
  });

  it('while AdSense is disconnected is saved as gone that day, and only once', async () => {
    await changeMapping(ASSET, { status: 'skipped', adsenseSite: SITE });
    expect(await disconnectCredential(env, 'adsense', { fetchImpl })).toMatchObject({ ok: true });
    for (const day of [1, 2]) expect(await run(day)).toMatchObject({ outcome: 'skipped', detail: 'AdSense is disconnected.' });
    expect(await reads()).toEqual([first, found]);
  });

  it('because it is archived is not read, and is collected again once restored', async () => {
    const original = (await siteInStore(ASSET))!.status;
    try {
      await changeSites([ASSET], { status: 'retired' });
      expect(await run(1)).toMatchObject({ outcome: 'skipped', detail: 'No products are mapped to AdSense.' });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(await reads()).toEqual([first, found]);
    } finally {
      await changeSites([ASSET], { status: original });
    }
    expect(await run(2)).toMatchObject({ sites: [{ asset: ASSET, outcome: 'collected' }] });
    expect(await reads()).toEqual([first, found, [SITE, '2026-09-10', null]]);
  });

  it('and comes back on the same day is collected there as before', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    refused.add(SITE);
    await changeMapping(ASSET, { status: 'skipped', adsenseSite: SITE });
    await run(1);
    refused.clear();
    await changeMapping(ASSET, { status: 'needs-setup', adsenseSite: SITE });
    expect(await run(1.1)).toMatchObject({ sites: [{ asset: ASSET, outcome: 'collected' }] });
    expect(await reads()).toEqual([first, found, [SITE, '2026-09-09', null]]);
    warn.mockRestore();
  });

  it('saves only the last read of the old site when the mapping changed during the run', async () => {
    const { body } = await getConfigDocument(env, 'config/integrations.json');
    await changeMapping(ASSET, { status: 'needs-setup', adsenseSite: OTHER_SITE });
    expect(await runAdSenseRevenue(env, { fetchImpl, nowMs: NOW + DAY, laneRegister: body as LaneRegister }))
      .toMatchObject({ outcome: 'failed', sites: [{ asset: ASSET, code: 'adsense_mapping_changed' }] });
    expect(await reads()).toEqual([first, found, last]);
  });

  // The rows the Tower needs to find no missing day (unread-revenue.test.ts).
  const handedOver = [first, found, last, [OTHER_SITE, '2026-09-09', null]];
  const handOver = async (status: string) => {
    await changeMapping(ASSET, { status: 'needs-setup', adsenseSite: OTHER_SITE });
    await changeMapping(OTHER, { status, adsenseSite: SITE });
    return run(1);
  };

  it('and was not collected for a month is not given what the site earned since', async () => {
    await asOwner("UPDATE noticeos.revenue_reads SET read_at = read_at - interval '30 days'");
    await handOver('needs-setup');
    expect(await reads()).toEqual([first, found, [OTHER_SITE, '2026-09-09', null]]);
    expect(await earnings()).toEqual([{ asset: ASSET, day: '2026-09-08' }]);
  });

  it('to a product that uses the site now keeps what it earned there', async () => {
    expect(await handOver('needs-setup')).toMatchObject({ sites: [{ asset: ASSET, code: 'unpublished' }, { asset: OTHER, code: 'adsense_mapping_used' }] });
    expect(await reads()).toEqual(handedOver);
    expect(await earnings()).toEqual([{ asset: ASSET, day: '2026-09-08' }, { asset: ASSET, day: '2026-09-09' }]);
  });

  describe('before it earned anything there', () => {
    beforeEach(async () => {
      await asOwner("DELETE FROM noticeos.revenue_observations WHERE source = 'adsense'");
      earnedOn('2026-09-09');
    });

    it.each([0, 30])('leaves the earnings to the product that uses the site now, %i days after the usual read', async (late) => {
      await asOwner(`UPDATE noticeos.revenue_reads SET read_at = read_at - interval '${late} days'`);
      expect(await handOver('needs-setup')).toMatchObject({ sites: [{ asset: ASSET, code: 'unpublished' }, { asset: OTHER, outcome: 'collected' }] });
      expect(await reads()).toEqual(handedOver);
      expect(await earnings()).toEqual([{ asset: OTHER, day: '2026-09-09' }]);
    });

    it.each([
      ['does not use AdSense', 'skipped', 'live'], ['is archived', 'needs-setup', 'retired'],
    ])('keeps the earnings of its last day when the other product %s', async (_, mapping, status) => {
      const original = (await siteInStore(OTHER))!.status;
      await changeSites([OTHER], { status });
      try {
        expect(await handOver(mapping)).toMatchObject({ sites: [{ asset: ASSET, code: 'unpublished' }] });
        expect(await reads()).toEqual(handedOver);
        expect(await earnings()).toEqual([{ asset: ASSET, day: '2026-09-09' }]);
      } finally {
        await changeSites([OTHER], { status: original });
      }
    });
  });
});
