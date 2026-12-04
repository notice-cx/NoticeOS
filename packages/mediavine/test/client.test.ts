import { describe, expect, it, vi } from 'vitest';
import { MediavineClient, normalizeReport, pacificDay, publishedPart, dates, type Session } from '../src/index.js';
const NOW = Date.parse('2026-09-09T13:10:00Z');
const SITE = { id: 'site-one', domain: 'example.test', title: 'Example' };
const period = { start: '2026-09-08', end: '2026-09-08' };
const report = (revenue: number | null = 12.34) => ({ internalSite: SITE, metricsSummary: { summary: { earnings: 12.36 } }, earningsReport: { earnings: [{ date: '2026/09/08', revenue }] } });
const goodSession: Session = { accessToken: 'private-access', refreshToken: 'private-refresh', expiresAt: NOW + 3_600_000 };
function client(responses: Response[], session: Session | null = goodSession) {
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => {
    const next = responses.shift(); if (!next) throw new Error('Unexpected provider call'); return next;
  });
  const saveSession = vi.fn<(value: Session | null) => Promise<void>>().mockResolvedValue();
  return { client: new MediavineClient({ credentials: { email: 'test@example.test', password: 'private-password' }, session, fetchImpl, saveSession, now: () => NOW }), fetchImpl, saveSession };
}
const json = (data: unknown) => Response.json({ data });
/** The portal's answer to a rejected session: HTTP 200 carrying its internal API's status. */
const INTERNAL_401 = { message: 'Internal API failed', path: ['unidashRefreshToken'], extensions: { code: 'INTERNAL_API_FAILED', statusCode: 401 } };
describe('provider session and request budget', () => {
  it.each([301, 302, 303, 307, 308])('refuses HTTP %s without following the redirect or changing the session', async status => {
    const run = client([new Response('', { status, headers: { location: 'https://another-host.example.test/' } })]);
    await expect(run.client.revenue(SITE.id, period)).rejects.toMatchObject({ kind: 'unavailable' });
    expect(run.fetchImpl).toHaveBeenCalledTimes(1);
    expect(run.fetchImpl.mock.calls[0]![1]!.redirect).toBe('manual');
    expect(run.saveSession).not.toHaveBeenCalled();
  });
  it('does not refresh or sign in again after permission denial', async () => {
    for (const response of [new Response('', { status: 403 }), Response.json({ errors: [{ message: 'Unauthorized asset', extensions: { code: 'FORBIDDEN' } }] })]) {
      const run = client([response]);
      await expect(run.client.revenue(SITE.id, period)).rejects.toMatchObject({ kind: 'permission', permissionScope: 'site' });
      expect(run.fetchImpl).toHaveBeenCalledTimes(1);
      expect(run.saveSession).not.toHaveBeenCalled();
    }
    const refresh = client([new Response('', { status: 403 })], { ...goodSession, expiresAt: 0 });
    await expect(refresh.client.revenue(SITE.id, period)).rejects.toMatchObject({ kind: 'permission', permissionScope: 'account' });
    expect(refresh.fetchImpl).toHaveBeenCalledTimes(1);
    const signIn = client([new Response('', { status: 403 })], null);
    await expect(signIn.client.revenue(SITE.id, period)).rejects.toMatchObject({ kind: 'permission', permissionScope: 'account' });
    expect(signIn.fetchImpl).toHaveBeenCalledTimes(1);
    const listing = client([Response.json({ errors: [{ extensions: { code: 'FORBIDDEN' } }] })]);
    await expect(listing.client.sites()).rejects.toMatchObject({ kind: 'permission', permissionScope: 'account' });
    expect(listing.fetchImpl).toHaveBeenCalledTimes(1);
  });
  it('keeps an authentication refusal account-wide when the report also contains a site refusal', async () => {
    const errors = [{ extensions: { code: 'FORBIDDEN' } }, { extensions: { code: 'UNAUTHENTICATED' } }];
    const run = client([Response.json({ errors }), json({ unidashRefreshToken: { accessToken: 'new', expiresIn: 3600 } }), Response.json({ errors })]);
    await expect(run.client.revenue(SITE.id, period)).rejects.toMatchObject({ kind: 'auth', permissionScope: 'account' });
    expect(run.fetchImpl).toHaveBeenCalledTimes(3);
  });
  it('never attempts password login twice after a newly issued session is rejected', async () => {
    const run = client([json({ unidashSignIn: { accessToken: 'new', refreshToken: 'new-refresh', expiresIn: 3600 } }), new Response('', { status: 401 }), new Response('', { status: 401 })], null);
    await expect(run.client.revenue(SITE.id, period)).rejects.toMatchObject({ kind: 'auth' });
    expect(run.fetchImpl).toHaveBeenCalledTimes(3);
    expect(run.fetchImpl.mock.calls.filter(([, init]) => String(init?.body).includes('unidashSignIn'))).toHaveLength(1);
  });
  it.each([
    { message: 'Access denied', extensions: { code: 'UNAUTHORIZED' } },
    INTERNAL_401,
  ])('signs in once after the portal refuses a refresh with $extensions, without relying on message wording', async refusal => {
    const run = client([Response.json({ errors: [refusal], data: null }), json({ unidashSignIn: { accessToken: 'new', refreshToken: 'new-refresh', expiresIn: 3600, twoFactorRequired: false } }), json(report())], { ...goodSession, expiresAt: 0 });
    await run.client.revenue(SITE.id, period);
    expect(run.saveSession).toHaveBeenCalledWith(null); expect(run.fetchImpl).toHaveBeenCalledTimes(3);
    expect(run.saveSession).toHaveBeenLastCalledWith({ accessToken: 'new', refreshToken: 'new-refresh', expiresAt: NOW + 3_600_000 });
  });
  it('stops as an authentication failure when the sign-in after a refused refresh is refused too', async () => {
    const run = client([Response.json({ errors: [INTERNAL_401], data: null }), Response.json({ errors: [INTERNAL_401], data: null })], { ...goodSession, expiresAt: 0 });
    await expect(run.client.revenue(SITE.id, period)).rejects.toMatchObject({ kind: 'auth' });
    expect(run.fetchImpl).toHaveBeenCalledTimes(2); expect(run.saveSession).toHaveBeenLastCalledWith(null);
  });
  it('keeps the session and does not try password sign-in after a refresh fails inside the portal', async () => {
    const failure = { ...INTERNAL_401, extensions: { ...INTERNAL_401.extensions, statusCode: 500 } };
    const run = client([Response.json({ errors: [failure], data: null })], { ...goodSession, expiresAt: 0 });
    await expect(run.client.revenue(SITE.id, period)).rejects.toMatchObject({ kind: 'invalid' });
    expect(run.fetchImpl).toHaveBeenCalledTimes(1); expect(run.saveSession).not.toHaveBeenCalled();
  });
  it('preserves Retry-After on unavailable responses and bounds absurd dates', async () => {
    for (const header of ['7200', '99999999999999']) {
      const run = client([new Response('', { status: 503, headers: { 'retry-after': header } })]);
      await expect(run.client.revenue(SITE.id, period)).rejects.toMatchObject({ kind: 'unavailable', retryAt: header === '7200' ? NOW + 7_200_000 : NOW + 366 * 86_400_000 });
      expect(run.fetchImpl).toHaveBeenCalledTimes(1);
    }
  });
  it('reuses valid access and fetches explicit yesterday independently of UI presets', async () => {
    const run = client([json(report())]);
    const value = await run.client.revenue(SITE.id, period);
    expect(value.dailyMinor).toBe(1234); expect(value.differenceMinor).toBe(2);
    expect(run.fetchImpl).toHaveBeenCalledTimes(1); expect(run.saveSession).not.toHaveBeenCalled();
    const init = run.fetchImpl.mock.calls[0]![1]!;
    expect(JSON.parse(String(init.body)).variables).toEqual({ siteId: SITE.id, startDate: '09/08/2026', endDate: '09/08/2026' });
  });
  it('refreshes once and persists rotation before requesting revenue', async () => {
    const run = client([json({ unidashRefreshToken: { accessToken: 'new-access', refreshToken: 'new-refresh', expiresIn: 3600 } }), json(report())], { ...goodSession, expiresAt: NOW - 1 });
    await run.client.revenue(SITE.id, period);
    expect(run.fetchImpl).toHaveBeenCalledTimes(2);
    expect(run.saveSession).toHaveBeenCalledWith({ accessToken: 'new-access', refreshToken: 'new-refresh', expiresAt: NOW + 3_600_000 });
    expect(String(run.fetchImpl.mock.calls[0]![1]!.body)).not.toContain('private-password');
  });
  it('does not try password sign-in after a throttled refresh', async () => {
    const run = client([new Response('', { status: 429, headers: { 'retry-after': '7200' } })], { ...goodSession, expiresAt: 0 });
    await expect(run.client.revenue(SITE.id, period)).rejects.toMatchObject({ kind: 'rate-limit', retryAt: NOW + 7_200_000 });
    expect(run.fetchImpl).toHaveBeenCalledTimes(1);
  });
  it('recovers a revoked refresh token with one sign-in', async () => {
    const run = client([new Response('', { status: 401 }), json({ unidashSignIn: { accessToken: 'new', refreshToken: 'new-refresh', expiresIn: 3600, twoFactorRequired: false } }), json(report())], { ...goodSession, expiresAt: 0 });
    await run.client.revenue(SITE.id, period);
    expect(run.fetchImpl).toHaveBeenCalledTimes(3); expect(run.saveSession).toHaveBeenCalledWith(null);
  });
  it('stops after a second access rejection and never echoes a provider error', async () => {
    const run = client([new Response('', { status: 401 }), json({ unidashRefreshToken: { accessToken: 'new', expiresIn: 3600 } }), Response.json({ errors: [{ message: 'unauthorized private-access private-password' }] })]);
    const error = await run.client.revenue(SITE.id, period).catch((error: unknown) => error);
    expect(error).toMatchObject({ kind: 'auth' });
    expect(String(error)).not.toMatch(/private-access|private-password/);
    expect(run.fetchImpl).toHaveBeenCalledTimes(3);
  });
});
describe('publisher site discovery', () => {
  it('lists newly available sites on a cursorless first page and follows the next cursor', async () => {
    const newSite = { id: 'site-two', domain: 'new.example', title: 'New publisher' };
    const nextSite = { id: 'site-three', domain: 'another.example', title: 'Another publisher' };
    const page = (sites: typeof SITE[], endCursor: string | null) => json({
      sitesForUser: {
        edges: sites.map(node => ({ node })),
        pageInfo: { hasNextPage: endCursor !== null, endCursor },
      },
    });
    const run = client([]);
    run.fetchImpl.mockImplementation(async (_input, init) => {
      const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
      if (/sitesForUser\(first: 99\)/u.test(query) && !('after' in variables)) return page([SITE, newSite], 'next');
      if (variables.after === 'next') return page([nextSite], null);
      return page([SITE], null);
    });

    await expect(run.client.sites()).resolves.toEqual([SITE, newSite, nextSite]);
    expect(run.fetchImpl).toHaveBeenCalledTimes(2);
    expect(run.saveSession).not.toHaveBeenCalled();
  });
});
describe('report truth', () => {
  it('returns valid portfolio figures alongside a site refusal and an unpublished zero', async () => {
    const refused = { id: 'site-two', domain: 'denied.example', title: 'Denied' };
    const waiting = { id: 'site-three', domain: 'waiting.example', title: 'Waiting' };
    const run = client([Response.json({
      data: { sitesForUser: { pageInfo: { hasNextPage: false }, edges: [
        { node: { ...refused, daily: null } },
        { node: { ...waiting, daily: { earnings: 0 } } },
        { node: { ...SITE, daily: { earnings: 12.34 } } },
      ] } },
      errors: [{ path: ['sitesForUser', 'edges', 0, 'node', 'daily'], extensions: { code: 'FORBIDDEN' } }],
    })]);
    const portfolio = await run.client.dailyRevenue(period.end, new Set([SITE.id, refused.id, waiting.id]));
    expect(portfolio.reports.get(SITE.id)).toMatchObject({ daily: [{ date: period.end, revenueMinor: 1234 }], unpublishedDates: [] });
    expect(portfolio.reports.get(waiting.id)).toMatchObject({ unpublishedDates: [period.end] });
    expect(portfolio.reports.get(refused.id)).toMatchObject({ kind: 'permission', permissionScope: 'site' });
    expect(run.fetchImpl).toHaveBeenCalledTimes(1);
  });
  it('keeps unknown dates and null revenue distinct from zero', () => {
    expect(normalizeReport(report(null), period, NOW).complete).toBe(false);
    expect(normalizeReport(report(0), period, NOW).dailyMinor).toBe(0);
    expect(normalizeReport({ ...report(), earningsReport: { earnings: [] } }, period, NOW)).toMatchObject({ complete: false, missingDates: ['2026-09-08'] });
  });
  it('holds a $0 on Mediavine’s newest reporting day as unpublished, and stores a $0 on an earlier day', () => {
    // NOW is 06:10 Pacific on 09-09: 09-08 is the newest day Mediavine reports.
    const twoDays = { start: '2026-09-07', end: '2026-09-08' };
    const answer = (revenues: [number, number]) => ({ ...report(), earningsReport: { earnings: [
      { date: '2026/09/07', revenue: revenues[0] }, { date: '2026/09/08', revenue: revenues[1] }] } });
    const pending = normalizeReport(answer([0, 0]), twoDays, NOW);
    expect(pending).toMatchObject({ complete: true, unpublishedDates: ['2026-09-08'] });
    expect(publishedPart(pending)).toMatchObject({ period: { start: '2026-09-07', end: '2026-09-07' },
      daily: [{ date: '2026-09-07', revenueMinor: 0 }], dailyMinor: 0, summaryMinor: null, differenceMinor: null, unpublishedDates: [] });
    expect(publishedPart(normalizeReport(report(0), period, NOW))).toBeNull();
    const published = normalizeReport(answer([0, 3]), twoDays, NOW);
    expect(published.unpublishedDates).toEqual([]);
    expect(publishedPart(published)).toBe(published);
    // A day later 09-08 is no longer the newest day: its $0 is a reported zero.
    expect(normalizeReport(report(0), period, NOW + 86_400_000).unpublishedDates).toEqual([]);
  });
  it('rejects duplicates, unexpected dates and fractional cents', () => {
    for (const earnings of [[{ date: '2026/09/08', revenue: 1 }, { date: '2026/09/08', revenue: 1 }], [{ date: '2026/09/09', revenue: 1 }], [{ date: '2026/09/08', revenue: 0.001 }]]) {
      expect(() => normalizeReport({ ...report(), earningsReport: { earnings } }, period, NOW)).toThrow();
    }
  });
  it('validates real dates and a bounded backfill', () => {
    expect(() => dates({ start: '2026-02-30', end: '2026-03-01' })).toThrow();
    expect(() => dates({ start: '2025-01-01', end: '2026-09-01' })).toThrow();
  });
});
describe('Pacific scheduling', () => {
  it.each([
    ['2026-09-09T13:09:59Z', '2026-09-08', false], ['2026-09-09T13:10:00Z', '2026-09-08', true],
    ['2026-01-01T14:10:00Z', '2025-12-31', true], ['2026-03-08T13:10:00Z', '2026-03-07', true],
    ['2026-11-01T14:09:59Z', '2026-10-31', false], ['2026-11-01T14:10:00Z', '2026-10-31', true],
  ])('handles %s', (now, yesterday, ready) => { expect(pacificDay(Date.parse(now))).toMatchObject({ yesterday, ready }); });
});
