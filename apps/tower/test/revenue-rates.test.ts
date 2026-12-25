// @vitest-environment node
// Revenue per 1,000 page views and per session: which days the rates cover,
// what leaves them unknown, and that the Wall and the Overview state the same
// figures from one store.
import { describe, expect, it } from 'vitest';
import type { DailyRevenueHistory, RevenueSourceHistory } from '../shared/daily-revenue';
import { shiftRevenueDate } from '../shared/revenue-projection';
import { revenueRates } from '../shared/revenue-rates';
import type { SignalTrend } from '../shared/wall';
import { buildAssetDetailView } from '../worker/asset-detail-payload';
import { buildWallPayload } from '../worker/wall-payload';
import { writeSignalRun, type TestSignalValue } from './collected-metrics';
import { writeRevenue } from './money';
import { createTestStore } from './postgres-store';
import { addSites } from './sites';

const NOW = new Date('2026-09-30T12:00:00Z');
const YESTERDAY = '2026-09-29';
/** Google Analytics still counts yesterday, so the period ends the day before. */
const LAST = '2026-09-28';
const FIRST = '2026-09-01';
const UTC = { timeZone: 'UTC', label: 'UTC', readyAfterMinute: 0 };

const dates = (from: string, to: string) => {
  const out: string[] = [];
  for (let date = from; date <= to; date = shiftRevenueDate(date, 1)) out.push(date);
  return out;
};
const HISTORY = dates('2026-07-01', YESTERDAY);

function source(over: Partial<RevenueSourceHistory> = {}): RevenueSourceHistory {
  return { source: 'ads', provider: 'ads', family: 'ads', displayName: 'Ads', clock: UTC, currency: 'USD', since: HISTORY[0]!,
    days: [], reportedThrough: YESTERDAY, ...over };
}
/** $2.00 a day unless `amount` says otherwise; null is a day with no report. */
function revenue(amount: (date: string) => number | null = () => 200, over: Partial<DailyRevenueHistory> = {}): DailyRevenueHistory {
  const days = HISTORY.flatMap((date) => {
    const amountMinor = amount(date);
    return amountMinor === null ? [] : [{ date, amountMinor }];
  });
  return { from: HISTORY[0]!, to: YESTERDAY, days, reportedThrough: YESTERDAY, clock: UTC, bySource: [source({ days })], partialDates: [], ...over };
}
function trend(count: (date: string) => number | null, over: Partial<SignalTrend> = {}): SignalTrend {
  const series = [...HISTORY, '2026-09-30'].flatMap((t) => {
    const v = count(t);
    return v === null ? [] : [{ t, v }];
  });
  return { series, timeZone: 'UTC', timeZoneChanges: [], provisionalFrom: YESTERDAY, collectedAt: NOW.toISOString(), ...over };
}
const traffic = (views: (date: string) => number | null = () => 400, sessions: (date: string) => number | null = () => 100, over: Partial<SignalTrend> = {}) =>
  ({ pageViews: trend(views, over), sessions: trend(sessions, over) });
const rates = (history: DailyRevenueHistory | undefined, counts = traffic(), now = NOW) => revenueRates(history, counts, now, 'UTC');

describe('revenue per 1,000 page views and per session', () => {
  it('divides the last 28 settled days of revenue by the traffic of the same days', () => {
    // A day outside the period, and yesterday's unfinished count, change nothing.
    const inside = (date: string) => date >= FIRST && date <= LAST;
    const history = revenue((date) => (inside(date) ? 200 : 999_999));
    const counts = traffic((date) => (inside(date) ? 400 : 7), (date) => (inside(date) ? 100 : 7));
    expect(rates(history, counts)).toEqual({
      from: FIRST, to: LAST, currency: 'USD', perThousandPageViews: 5, perSession: 0.02,
      missingDays: { revenue: 0, pageViews: 0, sessions: 0 },
    });
  });

  it('is the period\'s total over its total, not an average of daily rates', () => {
    const history = revenue((date) => (date === LAST ? 5_600 : 0));
    const counts = traffic((date) => (date === LAST ? 100 : 700), () => 100);
    // $56 over 19,000 page views and 2,800 sessions.
    expect(rates(history, counts)!.perThousandPageViews).toBeCloseTo(56 / 19, 10);
    expect(rates(history, counts)!.perSession).toBeCloseTo(0.02, 10);
  });

  it('has no rate over zero page views, and keeps the rate over sessions', () => {
    expect(rates(revenue(), traffic(() => 0))).toMatchObject({
      perThousandPageViews: null, perSession: 0.02, missingDays: { revenue: 0, pageViews: 0, sessions: 0 },
    });
  });

  it('reads reported zero revenue as a rate of zero, and a missing report as unknown', () => {
    expect(rates(revenue(() => 0))).toMatchObject({ perThousandPageViews: 0, perSession: 0 });
    expect(rates(revenue((date) => (date === '2026-09-10' ? null : 200)))).toMatchObject({
      perThousandPageViews: null, perSession: null, missingDays: { revenue: 1, pageViews: 0, sessions: 0 },
    });
  });

  it('leaves only the rate whose traffic has a gap unknown', () => {
    expect(rates(revenue(), traffic((date) => (date === '2026-09-10' ? null : 400)))).toMatchObject({
      perThousandPageViews: null, perSession: 0.02, missingDays: { revenue: 0, pageViews: 1, sessions: 0 },
    });
  });

  it('finds a traffic gap on a property that counts its days in another time zone', () => {
    const property = { timeZone: 'America/New_York' };
    const whole = rates(revenue(), traffic(undefined, undefined, property))!;
    expect(whole.perThousandPageViews).toBeCloseTo(5, 10);
    // The missing New York day touches two UTC days, both filled from an average.
    const gap = rates(revenue(), traffic((date) => (date === '2026-09-10' ? null : 400), undefined, property))!;
    expect(gap).toMatchObject({ perThousandPageViews: null, missingDays: { pageViews: 2, sessions: 0 } });
    expect(gap.perSession).toBeCloseTo(0.02, 10);
  });

  it('leaves out a revenue day that shares hours with traffic still being counted', () => {
    const pacific = revenue(undefined, { clock: { ...UTC, timeZone: 'America/Los_Angeles' } });
    const now = new Date('2026-09-30T18:00:00Z');
    // The unfinished UTC day of the 29th begins on the Pacific 28th.
    const counting = traffic((date) => (date >= YESTERDAY ? 7 : 400), (date) => (date >= YESTERDAY ? 7 : 100));
    expect(rates(pacific, counting, now)).toMatchObject({ to: '2026-09-27', perSession: 0.02, missingDays: { pageViews: 0, sessions: 0 } });
    // One missed collection still leaves whole days to state, and a second does not move the period further.
    const missed = (provisionalFrom: string) => rates(pacific, traffic(undefined, undefined, { provisionalFrom }), new Date('2026-09-30T08:00:00Z'));
    expect(missed('2026-09-27')).toMatchObject({ to: '2026-09-25', perSession: 0.02 });
    expect(missed('2026-09-26')).toMatchObject({ to: '2026-09-25', perSession: null, missingDays: { sessions: 1 } });
    // An unfinished New York day begins on the same UTC date, so the 28th stays.
    expect(rates(revenue(), traffic(undefined, undefined, { timeZone: 'America/New_York' }))).toMatchObject({ to: LAST });
  });

  it('has nothing to state for an asset with no revenue source', () => {
    expect(rates(undefined)).toBeNull();
    expect(rates(revenue(() => null, { bySource: [], clock: undefined }))).toBeNull();
  });

  it('needs every source that owed a day, and adds no two currencies', () => {
    const bySource = [source(), source({ source: 'subs', since: '2026-09-05' })];
    expect(rates(revenue(undefined, { bySource }))!.perThousandPageViews).toBe(5);
    expect(rates(revenue(undefined, { bySource, partialDates: ['2026-09-20'] }))).toMatchObject({ perThousandPageViews: null, missingDays: { revenue: 1 } });
    const mixed = [source(), source({ source: 'subs', currency: 'EUR' })];
    expect(rates(revenue(() => null, { bySource: mixed }))).toMatchObject({ currency: null, perThousandPageViews: null, perSession: null });
  });

  it('states a single foreign currency in its own units', () => {
    // 200 yen a day: yen has no minor unit.
    expect(rates(revenue(undefined, { bySource: [source({ currency: 'JPY' })] }))).toMatchObject({ currency: 'JPY', perThousandPageViews: 500, perSession: 2 });
  });

  it('waits for a revenue report until it is due', () => {
    const clock = { ...UTC, readyAfterMinute: 13 * 60 };
    const late = revenue((date) => (date >= '2026-09-28' ? null : 200), { clock });
    const counts = traffic(undefined, undefined, { provisionalFrom: '2026-09-30' });
    // Reports are due at 13:00 the next day: by noon on the 30th the 28th is owed, by noon on the 29th it is not.
    expect(rates(late, counts)).toMatchObject({ to: '2026-09-28', perSession: null, missingDays: { revenue: 1 } });
    expect(rates(late, counts, new Date('2026-09-29T12:00:00Z'))).toMatchObject({ to: '2026-09-27', perSession: 0.02 });
  });

  it('does not slide back to an old period when traffic stops being collected', () => {
    const stalled = traffic((date) => (date <= '2026-09-21' ? 400 : null), (date) => (date <= '2026-09-21' ? 100 : null), { provisionalFrom: '2026-09-20' });
    expect(rates(revenue(), stalled)).toMatchObject({ to: '2026-09-26', perThousandPageViews: null, perSession: null, missingDays: { pageViews: 7, sessions: 7 } });
  });
});

describe('the Wall and the Overview', () => {
  it('state the same rates for an asset from one store, and neither for an asset without revenue', async () => {
    const ctx = await createTestStore();
    const store = ctx.call;
    const [earning, bare, pacific] = ['meadow.example', 'northwind.example', 'orchard.example'];
    // Reports run on the ad network's Pacific days. Two sites count traffic on UTC days, the third on Pacific days.
    const now = new Date('2026-09-30T18:00:00Z');
    const collected = '2026-09-30T10:00:00Z';
    try {
      await addSites(ctx, [earning, bare, pacific].map((id) => ({ id, displayName: id, status: 'live', senseOnly: 0, createdAt: '2026-01-01T00:00:00Z' })));
      for (const asset of [earning, pacific]) await writeRevenue(store, HISTORY.map((date) => ({ asset, date, amountMinor: 1_200, recordedAt: collected })));
      for (const asset of [earning, bare, pacific]) {
        // A hundred times the traffic on the day before the Pacific site's period.
        const times = (date: string) => (asset === pacific && date === '2026-08-31' ? 100 : 1);
        const values = HISTORY.flatMap((date): TestSignalValue[] => [
          { date, metric: 'sessions', value: 240 * times(date) }, { date, metric: 'page_views', value: 720 * times(date) }, { date, metric: 'active_users', value: 200 },
        ]);
        await writeSignalRun(store, { id: `ga4-${asset}`, asset, integration: 'ga4', timeZone: asset === pacific ? 'America/Los_Angeles' : 'UTC', finishedAt: collected,
          windowStart: HISTORY[0]!, windowEnd: YESTERDAY, provisionalFrom: YESTERDAY }, values);
      }
      const shared = { now, osTimeZone: 'UTC', integrations: { catalog: [], assets: {} }, pullConfig: [], serpPanel: { assets: {} } };
      const wall = await buildWallPayload(store, { ...shared, constants: { dataUsd: 25 }, dashboard: {} });
      const overview = (id: string) => buildAssetDetailView(store, id, { ...shared, flagDefaults: { alpha: 0.01, max_window_days: 14 },
        monthlyCaps: { dataUsd: 25 }, operatorRateUsdPerMin: 2, counters: { assets: {} }, signalPanels: { assets: {} },
        valueEvents: { assets: {} }, ga4EventParams: { assets: {} } } as unknown as Parameters<typeof buildAssetDetailView>[2], 'overview');
      const card = wall.assets.find((asset) => asset.id === earning)!;
      // $12.00 over 720 page views and 240 sessions, every day.
      expect(card.revenueRates).toMatchObject({ from: '2026-08-31', to: '2026-09-27', currency: 'USD', missingDays: { revenue: 0, pageViews: 0, sessions: 0 } });
      expect(card.revenueRates!.perThousandPageViews).toBeCloseTo(12 / 0.72, 10);
      expect(card.revenueRates!.perSession).toBeCloseTo(0.05, 10);
      expect((await overview(earning))!.revenueRates).toEqual(card.revenueRates);
      // Revenue and traffic share the Pacific days, so the workspace's own UTC days never enter the rate.
      const together = wall.assets.find((asset) => asset.id === pacific)!.revenueRates;
      expect(together).toMatchObject({ from: FIRST, to: LAST, perThousandPageViews: 12 / 0.72, perSession: 0.05 });
      expect((await overview(pacific))!.revenueRates).toEqual(together);
      expect(wall.assets.find((asset) => asset.id === bare)!.revenueRates).toBeNull();
      expect((await overview(bare))!.revenueRates).toBeNull();
    } finally { await ctx.close(); }
  });
});
