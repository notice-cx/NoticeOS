import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { retryAfterWaitMs } from '../src/dataforseo-dumps.js';
import { ARCHIVE_RUNS, pgCount, pgFirst, pgRows } from './helpers.js';
import {
  NOW,
  PANEL_ASSETS,
  SERP_PATH,
  type FetchCall,
  FAST_RETRY,
  providerFetch,
  resetWithFernsLaunched,
} from './dataforseo-dumps-fixture';
import { runDataForSeoDumps } from './panel-asked-live';

beforeEach(resetWithFernsLaunched);

describe('DataForSEO weekly archives', () => {
  /** A transient provider failure on the weekly cron costs the property a week. */
  describe('a transient provider failure is repeated, a bad request is not', () => {
    const backlinksCalls = (calls: FetchCall[]) =>
      calls.filter((call) => call.url.endsWith('/backlinks/summary/live'));

    it('collects the family on the second attempt and records that it retried', async () => {
      const { fetchImpl, calls } = providerFetch({
        failPath: '/backlinks/summary/live',
        failTimes: 1,
      });
      const result = await runDataForSeoDumps(env, {
        nowMs: NOW,
        fetchImpl,
        login: 'operator-login',
        password: 'operator-password',
        retryBackoffMs: FAST_RETRY,
        scope: { asset: 'northwind.example', families: ['backlinks-summary'] },
      });

      expect(result).toMatchObject({
        attempted: 1,
        succeeded: 1,
        failed: 0,
      });
      // The family stops after recovery rather than using the rest of its budget.
      expect(backlinksCalls(calls)).toHaveLength(2);
      const retried = result.outcomes.filter((outcome) => outcome.retries > 0);
      expect(retried).toHaveLength(1);
      expect(retried[0]).toMatchObject({
        report: 'backlinks-summary',
        status: 'success',
        retries: 1,
      });
      // The week has its backlinks snapshot: a stored success, not a hole.
      expect(
        await pgCount(
          `SELECT count(*) AS n FROM ${ARCHIVE_RUNS}
            WHERE integration = 'dataforseo' AND report = 'backlinks-summary'
              AND status = 'success'`,
        ),
      ).toBe(1);
    });

    it('gives up after a bounded number of attempts and says how many', async () => {
      const { fetchImpl, calls } = providerFetch({
        failPath: '/backlinks/summary/live',
      });
      const result = await runDataForSeoDumps(env, {
        nowMs: NOW,
        fetchImpl,
        login: 'operator-login',
        password: 'operator-password',
        retryBackoffMs: FAST_RETRY,
        scope: { asset: 'northwind.example', families: ['backlinks-summary'] },
      });

      // The first attempt plus the two the budget buys, and not one more.
      expect(backlinksCalls(calls)).toHaveLength(3);
      const failure = result.outcomes.find(
        (outcome) => outcome.report === 'backlinks-summary',
      );
      expect(failure).toMatchObject({
        status: 'error',
        errorCode: 'dataforseo_http_503',
        retries: 2,
      });
      const stored = await pgFirst<{ errorMessage: string }>(`SELECT error_message AS "errorMessage" FROM ${ARCHIVE_RUNS}
          WHERE integration = 'dataforseo' AND report = 'backlinks-summary'
            AND status = 'error' LIMIT 1`);
      // The row says what the OS already did about it, so the operator is not
      // invited to go and try the same call by hand.
      expect(stored?.errorMessage).toContain('Provider unavailable.');
      expect(stored?.errorMessage).toMatch(/\b3\b/);
    });

    it('never repeats a request the provider refused', async () => {
      // 400 is about what we ASKED FOR. Repeating it would fail identically,
      // three times as slowly.
      const { fetchImpl, calls } = providerFetch({
        failPath: '/backlinks/summary/live',
        failWith: {
          status: 400,
          body: {
            status_code: 40501,
            status_message: 'Invalid Field: target.',
            cost: 0,
            tasks: [],
          },
        },
      });
      const result = await runDataForSeoDumps(env, {
        nowMs: NOW,
        fetchImpl,
        login: 'operator-login',
        password: 'operator-password',
        retryBackoffMs: FAST_RETRY,
        scope: { asset: 'northwind.example', families: ['backlinks-summary'] },
      });

      expect(backlinksCalls(calls)).toHaveLength(1);
      expect(
        result.outcomes.find((outcome) => outcome.report === 'backlinks-summary'),
      ).toMatchObject({
        status: 'error',
        errorCode: 'dataforseo_http_400',
        retries: 0,
      });
      const stored = await pgFirst<{ errorMessage: string }>(`SELECT error_message AS "errorMessage" FROM ${ARCHIVE_RUNS}
          WHERE integration = 'dataforseo' AND report = 'backlinks-summary'
            AND status = 'error' LIMIT 1`);
      // Nothing was retried, so the row must not imply anything was.
      expect(stored?.errorMessage).toBe('Invalid Field: target.');
    });

    it('will not let a retry be the call that crosses the monthly cap', async () => {
      // The first call fits the $0.25 cap. Its known bill leaves too little
      // room to reserve $0.25 again, so the failed request is not repeated.
      const { fetchImpl, calls } = providerFetch({
        failPath: '/dataforseo_labs/google/ranked_keywords/live',
        failWith: { status: 503, body: { status_code: 50000, status_message: 'Provider unavailable.', cost: 0.01 } },
      });
      const result = await runDataForSeoDumps(env, {
        nowMs: NOW,
        fetchImpl,
        login: 'operator-login',
        password: 'operator-password',
        monthlyCapUsd: 0.25,
        retryBackoffMs: FAST_RETRY,
      });

      expect(
        calls.filter((call) => call.url.endsWith('/ranked_keywords/live')),
      ).toHaveLength(1);
      expect(
        result.outcomes.find((outcome) => outcome.report === 'ranked-keywords'),
      ).toMatchObject({
        status: 'error',
        errorCode: 'dataforseo_http_503',
        retries: 0,
      });
      // And the run still stops at the cap rather than spending through it.
      expect(
        await pgCount(
          `SELECT count(*) AS n FROM ${ARCHIVE_RUNS}
            WHERE integration = 'dataforseo' AND error_code = 'budget_exhausted'
              AND cost_state = 'reported' AND provider_cost_usd = 0`,
        ),
      ).toBeGreaterThan(0);
    });

    it('spends one budget across a whole family, not one per tracked query', async () => {
      // If each panel call bought its own retries a provider outage would mean
      // hundreds of calls and minutes of waiting inside one sweep.
      const { fetchImpl, calls } = providerFetch({ failPath: SERP_PATH });
      const result = await runDataForSeoDumps(env, {
        nowMs: NOW,
        fetchImpl,
        login: 'operator-login',
        password: 'operator-password',
        retryBackoffMs: FAST_RETRY,
      });

      // One budget per FAMILY: each panel property's serp-panel family buys
      // exactly 1 attempt + 2 retries, however many queries it tracks — and
      // however many properties config/serp-panel.json names.
      expect(calls.filter((call) => call.url.endsWith(SERP_PATH))).toHaveLength(
        3 * PANEL_ASSETS.length,
      );
      const panelOutcomes = result.outcomes.filter(
        (outcome) => outcome.report === 'serp-panel',
      );
      expect(panelOutcomes).toHaveLength(PANEL_ASSETS.length);
      for (const outcome of panelOutcomes) {
        expect(outcome).toMatchObject({ status: 'error', retries: 2 });
      }
    });

    describe('a tracked search DataForSEO timed out on is asked again', () => {
      const QUERIES = Array.from({ length: 15 }, (_, index) => `search ${index + 1}`);
      const TIMEOUT = 'Internal Error - Timeout.';

      /** One panel of 30 searches. `timeouts` says how many times each search times out before it is answered. */
      async function collectPanel(timeouts: Record<string, number>, { cost = 0.004, cap = 25 } = {}) {
        const provider = providerFetch();
        const asked = new Map<string, number>();
        const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
          if (!new URL(String(input)).pathname.endsWith(SERP_PATH)) return provider.fetchImpl(input, init);
          const [task] = JSON.parse(String(init?.body)) as { keyword: string; device: string }[];
          const search = `${task!.keyword} ${task!.device}`;
          asked.set(search, (asked.get(search) ?? 0) + 1);
          return asked.get(search)! > (timeouts[search] ?? 0) ? provider.fetchImpl(input, init)
            : Response.json({ status_code: 20000, status_message: 'Ok.', cost,
              tasks: [{ status_code: 50401, status_message: TIMEOUT, cost, result: null }] });
        }) as typeof fetch;
        const result = await runDataForSeoDumps(env, {
          nowMs: NOW, fetchImpl, login: 'operator-login', password: 'operator-password', retryBackoffMs: FAST_RETRY, monthlyCapUsd: cap,
          serpPanelConfig: { assets: { 'meadow.example': { queries: QUERIES } } },
          scope: { asset: 'meadow.example', families: ['serp-panel'] },
        });
        const runs = await pgRows(`SELECT status, error_code AS code, error_message AS message, object_key AS key, provider_cost_usd AS cost
          FROM ${ARCHIVE_RUNS} WHERE integration = 'dataforseo' AND report = 'serp-panel' ORDER BY run_seq`);
        const pages = async () => {
          const stored = await env.RAW_SIGNALS.get(String(runs[0]!.key));
          const archive = JSON.parse(await new Response(stored!.body.pipeThrough(new DecompressionStream('gzip'))).text()) as {
            pages: { request: { body: { keyword: string; device: string }; attempts: number }; response: { tasks: { status_message?: string; result: unknown }[] } }[] };
          return archive.pages.map(({ request, response }) => ({ search: `${request.body.keyword} ${request.body.device}`,
            attempts: request.attempts, answered: response.tasks[0]!.result !== null }));
        };
        return { result, runs, asked, pages };
      }

      it('collects all 30 searches when one times out once, and the run is healthy', async () => {
        const { result, runs, pages } = await collectPanel({ 'search 7 mobile': 1 });
        expect(result).toMatchObject({ attempted: 1, succeeded: 1, failed: 0, outcomes: [{ retries: 1 }] });
        expect(runs).toMatchObject([{ status: 'success', code: null }]);
        const rows = await pages();
        expect(rows).toHaveLength(30);
        expect(rows.every(({ answered }) => answered)).toBe(true);
        expect(rows.filter(({ attempts }) => attempts !== 1)).toEqual([{ search: 'search 7 mobile', attempts: 2, answered: true }]);
      });

      it('gives each search its own two retries, so five that time out once are all collected', async () => {
        const slow = [1, 2, 3, 4, 5].map((index) => `search ${index} desktop`);
        const { result, runs, pages } = await collectPanel(Object.fromEntries(slow.map((search) => [search, 1])));
        expect(result.outcomes[0]).toMatchObject({ status: 'success', retries: 5 });
        expect(runs).toHaveLength(1);
        expect((await pages()).filter(({ attempts }) => attempts === 2).map(({ search }) => search).sort()).toEqual(slow);
      });

      it('keeps the other 29 when a search never answers, and records the panel as incomplete', async () => {
        const { runs, asked, pages } = await collectPanel({ 'search 7 mobile': Infinity });
        expect(asked.get('search 7 mobile')).toBe(3);
        expect((await pages()).filter(({ answered }) => answered)).toHaveLength(29);
        expect(runs).toMatchObject([{ status: 'success' }, { status: 'error', code: 'dataforseo_partial_50401' }]);
        expect(String(runs[1]!.message).match(/\d+/g)).toEqual(['1', '30', '3', '29']);
        expect(String(runs[1]!.message)).toContain(TIMEOUT);
      });

      it('stops giving searches their own retries once three of them never answered', async () => {
        const { asked, result } = await collectPanel(Object.fromEntries(QUERIES.flatMap((query) =>
          [`${query} desktop`, `${query} mobile`]).map((search) => [search, Infinity])));
        expect(result.outcomes[0]).toMatchObject({ status: 'error', errorCode: 'dataforseo_task_50401' });
        // Three searches with two retries each, then the two the report shares.
        const total = [...asked.values()].reduce((sum, count) => sum + count, 0);
        expect(total).toBe(30 + 3 * 2 + 2);
        expect(Math.max(...asked.values())).toBe(3);
      });

      it('counts what DataForSEO charged for each attempt, and asks nothing past the monthly limit', async () => {
        const billed = await collectPanel({ 'search 7 mobile': 1 });
        expect(billed.runs[0]!.cost).toBeCloseTo(31 * 0.004);
        const charges = await pgRows(`SELECT count(*)::int AS calls, sum(provider_cost_usd)::float AS usd FROM noticeos.dataforseo_request_charges`);
        expect(charges[0]!.calls).toBe(31);
        expect(charges[0]!.usd).toBeCloseTo(31 * 0.004);
      });

      it('does not repeat a timed-out search when the retry would pass the monthly limit', async () => {
        // Room for the first call and its bill, not for a second one.
        const { asked } = await collectPanel({ 'search 1 desktop': Infinity, 'search 1 mobile': Infinity }, { cap: 0.25, cost: 0.249 });
        expect([...asked.values()]).toEqual([1]);
      });
    });

    /** 429 is the one 4xx a second call usually does answer: a rate limit is
     * about when we asked, and the provider says when to come back. */
    describe('a rate limit is repeated on the provider’s own clock', () => {
      const rateLimited = (headers?: Record<string, string>) => ({
        status: 429,
        body: {
          status_code: 40202,
          status_message: 'Rate limit exceeded.',
          cost: 0,
          tasks: [],
        },
        ...(headers ? { headers } : {}),
      });

      it('collects the family after the interval the response asked for', async () => {
        // Scoped to one property so the second here is one second, and the
        // ladder is zero so the only thing that can produce a wait is the
        // header. Elapsed time is the assertion because the wait IS the
        // behaviour: retrying a rate limit on a fixed backoff makes it worse.
        const { fetchImpl, calls } = providerFetch({
          failPath: '/backlinks/summary/live',
          failWith: rateLimited({ 'retry-after': '1' }),
          failTimes: 1,
        });
        const startedAt = Date.now();
        const result = await runDataForSeoDumps(env, {
          nowMs: NOW,
          fetchImpl,
          login: 'operator-login',
          password: 'operator-password',
          retryBackoffMs: FAST_RETRY,
          scope: { asset: 'northwind.example', families: ['backlinks-summary'] },
        });

        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1_000);
        expect(backlinksCalls(calls)).toHaveLength(2);
        expect(result.outcomes).toHaveLength(1);
        expect(result.outcomes[0]).toMatchObject({
          report: 'backlinks-summary',
          status: 'success',
          retries: 1,
        });
      });

      it('repeats a 429 that names no interval on the collector’s ladder', async () => {
        const { fetchImpl, calls } = providerFetch({
          failPath: '/backlinks/summary/live',
          failWith: rateLimited(),
          failTimes: 1,
        });
        const result = await runDataForSeoDumps(env, {
          nowMs: NOW,
          fetchImpl,
          login: 'operator-login',
          password: 'operator-password',
          retryBackoffMs: FAST_RETRY,
          scope: { asset: 'northwind.example', families: ['backlinks-summary'] },
        });

        expect(backlinksCalls(calls)).toHaveLength(2);
        expect(result).toMatchObject({
          attempted: 1,
          succeeded: 1,
          failed: 0,
        });
      });

      it('fails the family rather than hold the sweep open for a long wait', async () => {
        // Ten minutes is not a blip, and a sweep asleep inside it is a sweep
        // that can outlive its own lane lease. The family fails honestly and
        // Monday collects it.
        const { fetchImpl, calls } = providerFetch({
          failPath: '/backlinks/summary/live',
          failWith: rateLimited({ 'retry-after': '600' }),
        });
        const result = await runDataForSeoDumps(env, {
          nowMs: NOW,
          fetchImpl,
          login: 'operator-login',
          password: 'operator-password',
          retryBackoffMs: FAST_RETRY,
          scope: { asset: 'northwind.example', families: ['backlinks-summary'] },
        });

        expect(backlinksCalls(calls)).toHaveLength(1);
        expect(
          result.outcomes.find(
            (outcome) => outcome.report === 'backlinks-summary',
          ),
        ).toMatchObject({
          status: 'error',
          errorCode: 'dataforseo_http_429',
          retries: 0,
        });
        const stored = await pgFirst<{ errorMessage: string }>(`SELECT error_message AS "errorMessage" FROM ${ARCHIVE_RUNS}
            WHERE integration = 'dataforseo' AND report = 'backlinks-summary'
              AND status = 'error' LIMIT 1`);
        // Nothing was retried, so the row must not imply anything was.
        expect(stored?.errorMessage).toBe('Rate limit exceeded.');
      });

      it('reads an HTTP-date the same way it reads seconds', () => {
        const now = Date.parse('2026-08-04T12:00:00.000Z');
        expect(retryAfterWaitMs('7', now)).toBe(7_000);
        expect(retryAfterWaitMs(' 7 ', now)).toBe(7_000);
        expect(
          retryAfterWaitMs('Tue, 04 Aug 2026 12:00:09 GMT', now),
        ).toBe(9_000);
        // Already past: ask again now, and the ladder's floor bounds it.
        expect(
          retryAfterWaitMs('Tue, 04 Aug 2026 11:59:00 GMT', now),
        ).toBe(0);
        // Absent or unreadable is not "do not retry" — it is "we were not told".
        expect(retryAfterWaitMs(null, now)).toBeNull();
        expect(retryAfterWaitMs('', now)).toBeNull();
        expect(retryAfterWaitMs('soon', now)).toBeNull();
      });
    });
  });
});
