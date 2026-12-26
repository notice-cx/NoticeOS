import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runBingSignals } from '../src/bing-signals.js';
import { credentialSummary, putCredential } from '../src/credentials.js';
import { EGRESS_DOWN_CODE } from '../src/egress.js';
import { WORKERD_TRANSPORT_ERROR, cutUplink, openEgressFlags, pgRows, redirectLoop, reset, setConnection, storedCount, storedCredential, storedHealthStates } from './helpers.js';

const NOW = Date.parse('2026-07-29T12:00:00.000Z');
/** The verified-site list Bing answers with, mirroring the seeded portfolio.
 * Every non-retired property is verified here, so the collector attempts six
 * and succeeds six — a site missing from this list would be a failure, not a
 * smaller run. */
const PORTFOLIO_SITES = [
  'https://meadow.example/',
  'https://northwind.example/',
  'https://pebble.example/',
  'https://puffin.example/',
  'https://acorn.example/',
  'https://ferns.example/',
];

function bingDate(date: string): string {
  return `/Date(${Date.parse(`${date}T00:00:00.000Z`)})/`;
}

function bingFetch({
  sites = PORTFOLIO_SITES,
  failingHost = null,
  sitesStatus = 200,
}: {
  sites?: string[];
  failingHost?: string | null;
  sitesStatus?: number;
} = {}): { fetchImpl: typeof fetch; calls: URL[] } {
  const calls: URL[] = [];
  const fetchImpl = (async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    );
    calls.push(url);
    expect(url.searchParams.get('apikey')).toBe('test-bing-key');
    if (url.pathname.endsWith('/GetUserSites')) {
      return sitesStatus === 200
        ? Response.json({
            d: [
              ...sites.map((Url) => ({ Url })),
              { Url: 'https://unmanaged.example/' },
            ],
          })
        : Response.json({ Message: 'Invalid API key' }, { status: sitesStatus });
    }
    if (url.pathname.endsWith('/GetRankAndTrafficStats')) {
      const host = new URL(url.searchParams.get('siteUrl')!).hostname;
      if (host === failingHost) {
        return Response.json({ Message: 'Asset access denied' }, { status: 403 });
      }
      return Response.json({
        d: [
          {
            Date: bingDate('2026-07-26'),
            Clicks: 12,
            Impressions: 280,
          },
          {
            Date: bingDate('2026-07-27'),
            Clicks: 19,
            Impressions: 410,
          },
          {
            Date: bingDate('2026-05-15'),
            Clicks: 999,
            Impressions: 999,
          },
          {
            Date: bingDate('2026-04-01'),
            Clicks: 777,
            Impressions: 777,
          },
        ],
      });
    }
    throw new Error(`unexpected fetch: ${url.href}`);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

beforeEach(reset);

describe('Bing Webmaster signal collector', () => {
  it('discovers verified non-retired assets, including pre-launch, and stores only Bing-reported dates', async () => {
    const { fetchImpl, calls } = bingFetch();
    const result = await runBingSignals(env, { nowMs: NOW, fetchImpl });

    expect(result).toMatchObject({ attempted: 6, succeeded: 6, failed: 0 });
    expect(calls.filter((url) => url.pathname.endsWith('/GetUserSites'))).toHaveLength(1);
    expect(calls.filter((url) => url.pathname.endsWith('/GetRankAndTrafficStats'))).toHaveLength(6);
    expect(await storedCount(`SELECT count(*)::int AS n FROM noticeos.signal_runs`)).toBe(6);
    // Three Bing-reported dates × two metrics, per property.
    expect(await storedCount(`SELECT count(*)::int AS n FROM noticeos.signal_observations`)).toBe(36);
    expect(
      await storedCount(
        `SELECT count(*)::int AS n
           FROM noticeos.signal_observations o
           JOIN noticeos.signal_runs r ON r.workspace_id = o.workspace_id AND r.run_seq = o.run_seq
          WHERE r.integration = 'bing-webmaster' AND o.observed_date > '2026-07-27'`,
      ),
    ).toBe(0);
    expect(
      await storedCount(
        `SELECT count(*)::int AS n
           FROM noticeos.signal_observations o
           JOIN noticeos.signal_runs r ON r.workspace_id = o.workspace_id AND r.run_seq = o.run_seq
          WHERE r.integration = 'bing-webmaster'
            AND o.observed_date NOT IN ('2026-05-15','2026-07-26','2026-07-27')`,
      ),
    ).toBe(0);

    const runs = await env.STORE.read((tx) =>
      tx.query<{
        asset: string;
        credentialRef: string;
        propertyRef: string;
        windowStart: string;
        windowEnd: string;
        dataState: string;
        provisionalFrom: string | null;
      }>(
        `SELECT asset_id AS asset, credential_ref AS "credentialRef",
                property_ref AS "propertyRef", window_start AS "windowStart",
                window_end AS "windowEnd", data_state AS "dataState",
                provisional_from AS "provisionalFrom"
           FROM noticeos.signal_runs ORDER BY asset_id COLLATE "C"`,
      ),
    );
    expect(runs).toEqual([
      {
        asset: 'acorn.example',
        credentialRef: 'BING_WEBMASTER_API_KEY',
        propertyRef: 'https://acorn.example/',
        windowStart: '2026-05-15',
        windowEnd: '2026-07-27',
        dataState: 'final',
        provisionalFrom: null,
      },
      {
        asset: 'ferns.example',
        credentialRef: 'BING_WEBMASTER_API_KEY',
        propertyRef: 'https://ferns.example/',
        windowStart: '2026-05-15',
        windowEnd: '2026-07-27',
        dataState: 'final',
        provisionalFrom: null,
      },
      {
        asset: 'meadow.example',
        credentialRef: 'BING_WEBMASTER_API_KEY',
        propertyRef: 'https://meadow.example/',
        windowStart: '2026-05-15',
        windowEnd: '2026-07-27',
        dataState: 'final',
        provisionalFrom: null,
      },
      {
        asset: 'northwind.example',
        credentialRef: 'BING_WEBMASTER_API_KEY',
        propertyRef: 'https://northwind.example/',
        windowStart: '2026-05-15',
        windowEnd: '2026-07-27',
        dataState: 'final',
        provisionalFrom: null,
      },
      {
        asset: 'pebble.example',
        credentialRef: 'BING_WEBMASTER_API_KEY',
        propertyRef: 'https://pebble.example/',
        windowStart: '2026-05-15',
        windowEnd: '2026-07-27',
        dataState: 'final',
        provisionalFrom: null,
      },
      {
        asset: 'puffin.example',
        credentialRef: 'BING_WEBMASTER_API_KEY',
        propertyRef: 'https://puffin.example/',
        windowStart: '2026-05-15',
        windowEnd: '2026-07-27',
        dataState: 'final',
        provisionalFrom: null,
      },
    ]);

    await runBingSignals(env, { nowMs: NOW, fetchImpl });
    expect(await storedCount(`SELECT count(*)::int AS n FROM noticeos.signal_runs`)).toBe(12);
    expect(await storedCount(`SELECT count(*)::int AS n FROM noticeos.signal_observations`)).toBe(36);
  });

  it('isolates one asset failure and records it for header-state evidence', async () => {
    const { fetchImpl } = bingFetch({ failingHost: 'northwind.example' });
    const result = await runBingSignals(env, { nowMs: NOW, fetchImpl });

    expect(result).toMatchObject({ attempted: 6, succeeded: 5, failed: 1 });
    const [failed] = await env.STORE.read((tx) =>
      tx.query<{
        asset: string;
        status: string;
        errorCode: string;
        errorMessage: string;
      }>(
        `SELECT asset_id AS asset, status, error_code AS "errorCode",
                error_message AS "errorMessage"
           FROM noticeos.signal_runs WHERE status = 'error'`,
      ),
    );
    expect(failed).toEqual({
      asset: 'northwind.example',
      status: 'error',
      errorCode: 'bwt_http_403',
      errorMessage: 'Asset access denied',
    });
  });

  it('refuses a 200 whose body is Bing reporting an error', async () => {
    const { fetchImpl: answering } = bingFetch();
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname.endsWith('/GetRankAndTrafficStats') && new URL(url.searchParams.get('siteUrl')!).hostname === 'northwind.example') {
        return Response.json({ ErrorCode: 14, Message: 'NotAuthorized' });
      }
      return answering(input, init);
    }) as typeof fetch;

    const result = await runBingSignals(env, { nowMs: NOW, fetchImpl });

    expect(result).toMatchObject({ attempted: 6, succeeded: 5, failed: 1 });
    const failed = await env.STORE.read((tx) =>
      tx.query<{ asset: string; errorCode: string; errorMessage: string }>(
        `SELECT asset_id AS asset, error_code AS "errorCode", error_message AS "errorMessage"
           FROM noticeos.signal_runs WHERE status = 'error'`,
      ),
    );
    expect(failed).toEqual([{ asset: 'northwind.example', errorCode: 'bwt_http_200', errorMessage: 'NotAuthorized' }]);
  });

  describe('when the OS is what is down', () => {
    async function residue(): Promise<{ runs: number; health: number; egressFlags: number }> {
      return {
        runs: await storedCount(`SELECT count(*)::int AS n FROM noticeos.signal_runs`),
        health: (await storedHealthStates()).length,
        egressFlags: await openEgressFlags(),
      };
    }

    it('turns one dead discovery call into one OS fact, not six accusations', async () => {
      const result = await runBingSignals(env, {
        nowMs: NOW,
        fetchImpl: cutUplink(bingFetch().fetchImpl),
      });

      expect(result).toMatchObject({ attempted: 6, succeeded: 0, failed: 6 });
      for (const outcome of result.outcomes) {
        expect(outcome).toMatchObject({ egressDown: true, errorCode: EGRESS_DOWN_CODE });
      }
      // No row at all — so no `request_failed`, and no `bwt_site_unverified`
      // from a discovery answer that never arrived.
      expect(await residue()).toEqual({ runs: 0, health: 0, egressFlags: 1 });
      expect(result.egress).toMatchObject({ up: false, probes: 1, fired: 1 });
      expect(result.egress.unmeasuredAssets).toHaveLength(6);
    });

    it('holds the same line when the uplink dies after discovery', async () => {
      const result = await runBingSignals(env, {
        nowMs: NOW,
        fetchImpl: cutUplink(bingFetch().fetchImpl, {
          through: (url) => new URL(url).pathname.endsWith('/GetUserSites'),
        }),
      });

      expect(result).toMatchObject({ attempted: 6, succeeded: 0, failed: 6 });
      expect(result.outcomes.every((outcome) => outcome.egressDown === true)).toBe(true);
      expect(await residue()).toEqual({ runs: 0, health: 0, egressFlags: 1 });
    });

    it('still records a Bing that never answers while the OS can reach the world', async () => {
      const result = await runBingSignals(env, {
        nowMs: NOW,
        fetchImpl: cutUplink(bingFetch().fetchImpl, { beaconUp: true }),
      });

      expect(result).toMatchObject({ attempted: 6, failed: 6 });
      expect(result.outcomes.some((outcome) => outcome.egressDown)).toBe(false);
      expect(
        await storedCount(
          `SELECT count(*)::int AS n FROM noticeos.signal_runs
            WHERE status = 'error' AND error_code = 'request_failed' AND error_message = $1`,
          [WORKERD_TRANSPORT_ERROR],
        ),
      ).toBe(6);
      expect(result.egress).toMatchObject({ up: true, fired: 0 });
      expect(await openEgressFlags()).toBe(0);
    });

    it('never gates a real Bing refusal', async () => {
      const result = await runBingSignals(env, {
        nowMs: NOW,
        fetchImpl: bingFetch({ sitesStatus: 401 }).fetchImpl,
      });
      expect(result.egress).toMatchObject({ checked: false, probes: 0 });
      expect(
        await storedCount(`SELECT count(*)::int AS n FROM noticeos.signal_runs WHERE error_code = 'bwt_http_401'`),
      ).toBe(6);
    });
  });

  it('records a shared authentication failure against every eligible asset', async () => {
    const { fetchImpl } = bingFetch({ sitesStatus: 401 });
    const result = await runBingSignals(env, { nowMs: NOW, fetchImpl });

    expect(result).toMatchObject({ attempted: 6, succeeded: 0, failed: 6 });
    expect(
      await storedCount(
        `SELECT count(*)::int AS n FROM noticeos.signal_runs
          WHERE status = 'error' AND error_code = 'bwt_http_401'`,
      ),
    ).toBe(6);
  });

  describe('the key is in the address', () => {
    const KEY = 'test-bing-key';

    /** Run on a stored key; answer every saved reason and all the run said. */
    async function reasons(fetchImpl: typeof fetch): Promise<{ saved: string[]; everything: string }> {
      const lines: unknown[] = [];
      for (const method of ['log', 'warn', 'error'] as const) {
        vi.spyOn(console, method).mockImplementation((...args) => { lines.push(...args); });
      }
      await putCredential(env, { provider: 'bing-webmaster', fields: { BING_WEBMASTER_API_KEY: KEY } });
      const result = await runBingSignals(env, { nowMs: NOW, fetchImpl });
      expect(result).toMatchObject({ attempted: 6, failed: 6 });
      const rows = await pgRows<{ reason: string }>('SELECT error_message AS reason FROM noticeos.signal_runs');
      const summary = await credentialSummary(env, 'bing-webmaster');
      const saved = [...new Set(rows.map((row) => row.reason))];
      return { saved, everything: [...lines, JSON.stringify([result, rows, summary, (await storedCredential('bing-webmaster'))?.last_error])].join('\n') };
    }

    afterEach(() => { vi.restoreAllMocks(); });

    it.each(['GetUserSites', 'GetRankAndTrafficStats'])('keeps it out of the reason when %s redirects in a loop', async (method) => {
      const { saved, everything } = await reasons(redirectLoop(cutUplink(bingFetch().fetchImpl, { beaconUp: true, through: () => true }),
        (url) => url.includes(`/${method}?`)));

      expect(saved).toEqual(['Too many redirects.']);
      expect(everything).not.toContain(KEY);
      expect(everything).not.toContain('ssl.bing.com');
    });

    it('keeps it out of the reason when the answer quotes it', async () => {
      const { saved, everything } = await reasons((async () =>
        Response.json({ Message: `The key ${KEY} is not valid.` }, { status: 400 })) as typeof fetch);

      expect(saved).toEqual(['The key [key] is not valid.']);
      expect(everything).not.toContain(KEY);
    });

    it('keeps it out of the connection when an older version saved it', async () => {
      await putCredential(env, { provider: 'bing-webmaster', fields: { BING_WEBMASTER_API_KEY: KEY } });
      await setConnection('bing-webmaster', { last_error: `Too many redirects.https://ssl.bing.com/webmaster/api.svc/json/GetUserSites?apikey=${KEY}, https://ssl.b` });

      expect((await credentialSummary(env, 'bing-webmaster'))?.lastError).toBe('Too many redirects.');
    });
  });
});
