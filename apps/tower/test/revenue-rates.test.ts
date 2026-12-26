// @vitest-environment node
// Revenue per 1,000 page views and per session: which days the rates cover,
// what leaves them unknown, and the figures the Overview reads from a store.
import { describe, expect, it } from 'vitest';
import type { DailyRevenueHistory, RevenueSourceHistory } from '../shared/daily-revenue';
import { hiddenFindings } from '../shared/finding-value';
import { shiftRevenueDate } from '../shared/revenue-projection';
import { revenueRates } from '../shared/revenue-rates';
import type { SignalTrend } from '../shared/wall';
import { buildAssetDetailView } from '../worker/asset-detail-payload';
import { writeSignalRun, type TestSignalValue } from './collected-metrics';
import { writeRevenue } from './money';
import { writeInsightSnapshots } from './provider-reports';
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
    expect(rates(history, counts)).toMatchObject({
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

describe('what moved revenue since the 28 days before', () => {
  const BEFORE = { from: '2026-08-04', to: '2026-08-31' };
  /** One amount or count a day in the earlier period, and another from the 1st on. */
  const step = (before: number, after: number) => (date: string) => (date < FIRST ? before : after);
  const moved = (cents: [number, number], sessions: [number, number]) =>
    rates(revenue(step(...cents)), traffic(undefined, step(...sessions)))!.change!;

  it('lays the change on visits when each one earned the same, and on what each earned when visits held', () => {
    // $3.00 a day over 150 sessions, then $2.00 over 100: 2 cents a session throughout.
    const visits = moved([300, 200], [150, 100]);
    expect(visits).toEqual({ ...BEFORE, amounts: { total: -2_800, visits: -2_800, perVisit: 0 },
      percent: { total: -33.3, visits: -33.3, perVisit: 0 }, joined: [], missingDays: { revenue: 0, sessions: 0 } });
    expect(moved([300, 200], [100, 100])).toMatchObject({ amounts: { total: -2_800, visits: 0, perVisit: -2_800 },
      percent: { total: -33.3, visits: 0, perVisit: -33.3 } });
  });

  it('shows a gain and a loss that hide each other, and the same split with the periods swapped', () => {
    // Twice the sessions at half the rate: nothing gained, and both parts large.
    expect(moved([200, 200], [100, 200]).amounts).toEqual({ total: 0, visits: 4_200, perVisit: -4_200 });
    expect(moved([200, 200], [200, 100]).amounts).toEqual({ total: 0, visits: -4_200, perVisit: 4_200 });
  });

  it('has no percentage for what the earlier period had none of', () => {
    expect(moved([0, 200], [100, 100])).toMatchObject({ amounts: { total: 5_600, visits: 0, perVisit: 5_600 }, percent: { total: null, visits: 0, perVisit: null } });
  });

  it('adds up to the cent where neither part is a whole number of cents', () => {
    for (const [cents, sessions] of [[[311, 207], [173, 131]], [[1, 0], [3, 7]], [[97, 1_003], [991, 13]]] as [[number, number], [number, number]][]) {
      const { total, visits, perVisit } = moved(cents, sessions).amounts!;
      expect(Number.isInteger(visits) && Number.isInteger(perVisit)).toBe(true);
      expect([total, visits + perVisit]).toEqual([28 * (cents[1] - cents[0]), total]);
    }
  });

  it('is unknown when a day is missing in either period, and leaves the rates of a whole one standing', () => {
    const without = (missing: string, value: number) => (date: string) => (date === missing ? null : value);
    expect(rates(revenue(without('2026-08-10', 200)))).toMatchObject({ perSession: 0.02, change: { amounts: null, missingDays: { revenue: 1, sessions: 0 } } });
    expect(rates(revenue(), traffic(undefined, without('2026-08-10', 100)))).toMatchObject({ perSession: 0.02, change: { amounts: null, missingDays: { revenue: 0, sessions: 1 } } });
    expect(rates(revenue(without('2026-09-10', 200)))).toMatchObject({ change: { amounts: null, missingDays: { revenue: 1, sessions: 0 } } });
    expect(moved([200, 200], [0, 100])).toMatchObject({ amounts: null, missingDays: { revenue: 0, sessions: 0 } });
  });

  it('names a source that began inside the two periods, whose revenue reads as more per visit', () => {
    const joining = (since: string) => rates(revenue((date) => (date < since ? 1_000 : 2_000),
      { bySource: [source(), source({ source: 'another-network', displayName: 'Another network', since })] }))!.change!;
    expect(joining('2026-09-15')).toMatchObject({ amounts: { total: 14_000, visits: 0, perVisit: 14_000 }, joined: [{ name: 'Another network', since: '2026-09-15' }] });
    // Reporting from the earlier period's first day on, it is in both periods whole.
    expect(joining(BEFORE.from).joined).toEqual([]);
    // After the last day it has added nothing yet.
    expect(joining(YESTERDAY).joined).toEqual([]);
  });

  it('counts every source together, whichever network it is, and adds no two currencies', () => {
    const [first, second] = [source({ source: 'one-network' }), source({ source: 'another-network' })];
    const counts = traffic(undefined, step(150, 100));
    expect(rates(revenue(step(300, 200), { bySource: [second] }), counts)!.change!.amounts).toMatchObject({ visits: -2_800, perVisit: 0 });
    expect(rates(revenue(step(300, 200), { bySource: [first, second] }), counts)!.change!.amounts).toMatchObject({ visits: -2_800, perVisit: 0 });
    expect(rates(revenue(step(300, 200), { bySource: [first, { ...second, currency: 'EUR' }] }), counts)!.change!.amounts).toBeNull();
  });
});

/** A saved analysis of three findings, written by kind as the analysis writes it. */
const analysis = (asset: string) => {
  const finding = (key: string, kind: string, traffic?: object) => ({ key, kind, title: key, summary: '', whyItMatters: '', primary: { value: '1', label: 'Searches' },
    confidence: 'high', windowStart: FIRST, windowEnd: LAST, evidence: [], sources: [], caveat: '', ...(traffic ? { traffic } : {}) });
  return { id: `insight-${asset}`, asset, generated_at: '2026-09-30T11:00:00Z', window_start: FIRST, window_end: LAST, source_archive_count: 1, payload: JSON.stringify({
    schemaVersion: 1, asset, generatedAt: '2026-09-30T11:00:00Z', windowStart: FIRST, windowEnd: LAST, sourceArchiveCount: 1, methodology: [],
    items: [finding('errors', 'warning'), finding('few', 'recommendation', { unit: 'sessions', perMonth: 200, basis: 'How it was reached.' }),
      finding('many', 'discovery', { unit: 'sessions', perMonth: 800, basis: 'How it was reached.' })] }) };
};

describe('the Overview', () => {
  it('reads the rates of an asset from the store, and none for an asset without revenue', async () => {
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
      await writeInsightSnapshots(store, [earning, bare].map(analysis));
      const shared = { now, osTimeZone: 'UTC', integrations: { catalog: [], assets: {} }, pullConfig: [], serpPanel: { assets: {} } };
      const overview = (id: string, findingFloorUsd?: number) => buildAssetDetailView(store, id, { ...shared, flagDefaults: { alpha: 0.01, max_window_days: 14 },
        monthlyCaps: { dataUsd: 25 }, operatorRateUsdPerMin: 2, findingFloorUsd, counters: { assets: {} }, signalPanels: { assets: {} },
        valueEvents: { assets: {} }, ga4EventParams: { assets: {} } } as unknown as Parameters<typeof buildAssetDetailView>[2], 'overview');
      const read = (await overview(earning))!.revenueRates!;
      // $12.00 over 720 page views and 240 sessions, every day.
      expect(read).toMatchObject({ from: '2026-08-31', to: '2026-09-27', currency: 'USD', missingDays: { revenue: 0, pageViews: 0, sessions: 0 } });
      expect(read.perThousandPageViews).toBeCloseTo(12 / 0.72, 10);
      expect(read.perSession).toBeCloseTo(0.05, 10);
      // Revenue and traffic share the Pacific days, so the workspace's own UTC days never enter the rate.
      expect((await overview(pacific))!.revenueRates).toMatchObject({ from: FIRST, to: LAST, perThousandPageViews: 12 / 0.72, perSession: 0.05 });
      expect((await overview(bare))!.revenueRates).toBeNull();

      // Findings are priced at those rates and listed by them; without revenue, by traffic.
      const findings = async (id: string) => (await overview(id))!.executive!.items.map(({ key, revenue: worth }) => [key, worth?.perMonth]);
      expect(await findings(earning)).toEqual([['many', 40], ['few', 10], ['errors', undefined]]);
      expect(await findings(bare)).toEqual([['many', undefined], ['few', undefined], ['errors', undefined]]);

      // The saved floor decides which of them the list leaves out; every finding stays in the answer.
      const hidden = async (id: string, floor?: number) => {
        const { executive } = (await overview(id, floor))!;
        expect(executive!.items).toHaveLength(3);
        return hiddenFindings(executive!, []).map(({ key }) => key);
      };
      expect(await hidden(earning, 25)).toEqual(['few']);
      expect(await hidden(earning, 5)).toEqual([]);
      expect(await hidden(earning, 100)).toEqual(['many', 'few']);
      expect(await hidden(earning)).toEqual([]);
      expect(await hidden(bare, 25)).toEqual([]);
    } finally { await ctx.close(); }
  });
});
