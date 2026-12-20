import { describe, expect, it } from 'vitest';
import {
  evaluateSerpPanelAlerts,
  SERP_PANEL_RULE_IDS,
  serpAioCitationLost,
  serpNewTopDomain,
  serpPanelSeries,
  serpRankDrop,
  serpSitelinksChanged,
  type SerpPanelReading,
  type SerpPanelSeries,
} from '../src/serp-panel-alerts.mjs';

// Five weekly Monday runs: four baseline weeks, then the judged one.
const WEEKS = ['2027-01-04', '2027-01-11', '2027-01-18', '2027-01-25', '2027-02-01'];

function reading(date: string, over: Partial<SerpPanelReading> = {}): SerpPanelReading {
  return {
    date,
    readable: true,
    bestRank: 4,
    trackedDepth: 20,
    aioPresent: true,
    aioCitesUs: true,
    top3Domains: ['rival.example', 'example.com', 'other.example'],
    sitelinksUs: false,
    ...over,
  };
}

/** One series over WEEKS; `latest` changes the judged week, `each` every week. */
function series(latest: Partial<SerpPanelReading> = {}, each: Partial<SerpPanelReading>[] = [], brandQuery: boolean | null = true): SerpPanelSeries {
  return {
    query: 'example planner',
    device: 'mobile',
    brandQuery,
    readings: WEEKS.map((date, index) => reading(date, { ...each[index], ...(index === WEEKS.length - 1 ? latest : {}) })),
  };
}

/** The same series with only the last `count` weeks retained. */
function sparse(count: number, latest: Partial<SerpPanelReading> = {}): SerpPanelSeries {
  const full = series(latest);
  return { ...full, readings: full.readings.slice(-count) };
}

describe('the four tracked-panel alert rules', () => {
  it('each has its own id and fires with the severity and kind doc 08 gives it', () => {
    const fired = [
      serpRankDrop(series({ bestRank: 8 })),
      serpAioCitationLost(series({ aioCitesUs: false })),
      serpNewTopDomain(series({ top3Domains: ['newcomer.example', 'rival.example', 'example.com'] })),
      serpSitelinksChanged(series({ sitelinksUs: true })),
    ];
    expect(fired.map((verdict) => verdict.ruleId)).toEqual([...SERP_PANEL_RULE_IDS]);
    expect(new Set(SERP_PANEL_RULE_IDS).size).toBe(4);
    expect(fired.map((verdict) => verdict.outcome)).toEqual(['fired', 'fired', 'fired', 'fired']);
    expect(fired.map((verdict) => [verdict.flag?.severity, verdict.flag?.kind])).toEqual([
      ['warn', 'anomaly'],
      ['warn', 'anomaly'],
      ['info', 'anomaly'],
      ['info', 'anomaly'],
    ]);
    for (const verdict of fired) expect(verdict.flag?.metric).toBe('example planner (mobile)');
  });

  it('stays quiet on a steady four-week series', () => {
    expect(evaluateSerpPanelAlerts([series()]).map((verdict) => verdict.outcome)).toEqual(['ok', 'ok', 'ok', 'ok']);
  });

  it('stays silent on sparse history: fewer than four readable weeks before the judged one', () => {
    for (const count of [1, 2, 3, 4]) {
      const changed = sparse(count, { bestRank: 15, aioCitesUs: false, top3Domains: ['newcomer.example'], sitelinksUs: true });
      expect(evaluateSerpPanelAlerts([changed]).map((verdict) => verdict.outcome)).toEqual(Array(4).fill('not-applicable'));
    }
  });

  it('skips unreadable weeks instead of scoring them, and never judges an unreadable page', () => {
    // An unreadable baseline week leaves three readable ones: too few.
    const gap = series({ bestRank: 15 }, [{}, { readable: false, bestRank: null, top3Domains: [] }]);
    expect(serpRankDrop(gap)).toMatchObject({ outcome: 'not-applicable' });
    // The judged week itself unreadable: nothing fires, whatever its cells say.
    const unreadable = series({ readable: false, bestRank: null, aioCitesUs: false, top3Domains: ['google.com'], sitelinksUs: null });
    expect(evaluateSerpPanelAlerts([unreadable]).map((verdict) => verdict.outcome)).toEqual(Array(4).fill('not-applicable'));
  });

  it('reaches back no further than 31 days for its baseline', () => {
    const stale = series({ bestRank: 15 });
    const shifted = { ...stale, readings: stale.readings.map((one, index) => (index === 0 ? { ...one, date: '2026-12-28' } : one)) };
    expect(serpRankDrop(shifted).outcome).toBe('not-applicable');
  });

  it('counts calendar weeks, not collection dates: runs on consecutive days are one week', () => {
    const daily = ['2027-01-28', '2027-01-29', '2027-01-30', '2027-01-31'].map((date) => reading(date));
    const rushed: SerpPanelSeries = { ...series(), readings: [...daily, reading('2027-02-01', { bestRank: 8 })] };
    expect(serpRankDrop(rushed)).toMatchObject({ outcome: 'not-applicable' });
    // Beside four weekly runs they add no week: the newest run of a week stands for it.
    const extra = series({ bestRank: 8 });
    const mixed = { ...extra, readings: [...extra.readings, ...daily.slice(0, 3).map((one) => ({ ...one, bestRank: 5 }))] };
    expect(serpRankDrop(mixed)).toMatchObject({ outcome: 'fired', inputs: { baselineRanks: [5, 4, 4, 4] } });
  });

  it('still fills a week from a weekly run that landed a few days late', () => {
    const late = series({ bestRank: 8 });
    const readings = late.readings.map((one) => (one.date === '2027-01-25' ? { ...one, date: '2027-01-27' } : one));
    expect(serpRankDrop({ ...late, readings })).toMatchObject({ outcome: 'fired' });
    // A run collected later in the judged week is judged; the week's earlier run is not its baseline.
    const midweek = { ...late, readings: [...late.readings.map((one) => ({ ...one, bestRank: one.date === '2027-02-01' ? 4 : one.bestRank })), reading('2027-02-03', { bestRank: 8 })] };
    expect(serpRankDrop(midweek)).toMatchObject({ outcome: 'fired', inputs: { rank: 8 } });
  });
});

describe('the rank rule', () => {
  it('fires three places below the median of the four weeks before', () => {
    const ranks = [{ bestRank: 4 }, { bestRank: 5 }, { bestRank: 6 }, { bestRank: 5 }];
    expect(serpRankDrop(series({ bestRank: 7 }, ranks)).outcome).toBe('ok');
    const fired = serpRankDrop(series({ bestRank: 8 }, ranks));
    expect(fired.outcome).toBe('fired');
    expect(fired.inputs).toMatchObject({ baselineMedian: 5, rank: 8, placesLost: 3, baselineRanks: [5, 6, 5, 4] });
    expect(fired.flag?.message).toContain('position 8, 3 places below its four-week median of 5');
  });

  it('reads a fall out of the tracked depth as one place past it', () => {
    const fired = serpRankDrop(series({ bestRank: null }));
    expect(fired).toMatchObject({ outcome: 'fired', inputs: { rank: 21, outsideDepth: true } });
    expect(fired.flag?.message).toContain('below position 20');
    expect(serpRankDrop(series({ bestRank: null, trackedDepth: null })).outcome).toBe('not-applicable');
  });

  it('cannot take a median over a week with no result inside the depth', () => {
    expect(serpRankDrop(series({ bestRank: 18 }, [{ bestRank: null }])).outcome).toBe('not-applicable');
  });
});

describe('the AI Overview citation rule', () => {
  it('fires when an overview held over the baseline stops citing the site', () => {
    const held = [{ aioCitesUs: false }, {}, {}, {}];
    expect(serpAioCitationLost(series({ aioCitesUs: false }, held))).toMatchObject({ outcome: 'fired', inputs: { baselineCited: [true, true, true, false] } });
  });

  it('needs the newest baseline week and three of four to have cited the site', () => {
    expect(serpAioCitationLost(series({ aioCitesUs: false }, [{}, {}, {}, { aioCitesUs: false }])).outcome).toBe('not-applicable');
    expect(serpAioCitationLost(series({ aioCitesUs: false }, [{ aioCitesUs: false }, { aioCitesUs: null }, {}, {}])).outcome).toBe('not-applicable');
  });

  it('treats an overview that is gone as quiet and one that did not load as unknown', () => {
    expect(serpAioCitationLost(series({ aioPresent: false, aioCitesUs: false })).outcome).toBe('ok');
    expect(serpAioCitationLost(series({ aioPresent: null, aioCitesUs: null })).outcome).toBe('not-applicable');
    expect(serpAioCitationLost(series({ aioPresent: true, aioCitesUs: null })).outcome).toBe('not-applicable');
  });
});

describe('the position-1 rule', () => {
  it('fires for a domain that held position 1 in none of the baseline weeks', () => {
    const rotating = [{ top3Domains: ['rival.example'] }, { top3Domains: ['other.example'] }, {}, {}];
    expect(serpNewTopDomain(series({ top3Domains: ['www.Other.example'] }, rotating)).outcome).toBe('ok');
    const fired = serpNewTopDomain(series({ top3Domains: ['newcomer.example', 'rival.example'] }, rotating));
    expect(fired).toMatchObject({ outcome: 'fired', inputs: { top: 'newcomer.example' } });
    expect(fired.flag?.message).toContain('newcomer.example took position 1');
  });

  it('is not news when the site itself takes position 1', () => {
    expect(serpNewTopDomain(series({ bestRank: 1, top3Domains: ['example.com', 'rival.example'] })).outcome).toBe('ok');
  });

  it('needs a first result named in every week it compares', () => {
    expect(serpNewTopDomain(series({ top3Domains: [] })).outcome).toBe('not-applicable');
    expect(serpNewTopDomain(series({ top3Domains: ['newcomer.example'] }, [{ top3Domains: [] }])).outcome).toBe('not-applicable');
  });
});

describe('the sitelink rule', () => {
  it('fires when sitelinks appear or disappear against a settled baseline', () => {
    expect(serpSitelinksChanged(series({ sitelinksUs: true })).flag?.message).toContain('now shows sitelinks');
    const shown = Array(4).fill({ sitelinksUs: true });
    expect(serpSitelinksChanged(series({ sitelinksUs: false }, shown)).flag?.message).toContain('no longer shows sitelinks');
  });

  it('skips weeks with no result of ours, but needs three that agree', () => {
    expect(serpSitelinksChanged(series({ sitelinksUs: true }, [{ sitelinksUs: null }])).outcome).toBe('fired');
    expect(serpSitelinksChanged(series({ sitelinksUs: true }, [{ sitelinksUs: null }, { sitelinksUs: null }])).outcome).toBe('not-applicable');
    expect(serpSitelinksChanged(series({ sitelinksUs: true }, [{ sitelinksUs: true }])).outcome).toBe('not-applicable');
    expect(serpSitelinksChanged(series({ sitelinksUs: null })).outcome).toBe('not-applicable');
  });

  it('judges brand queries only', () => {
    expect(serpSitelinksChanged(series({ sitelinksUs: true }, [], false)).outcome).toBe('not-applicable');
    expect(serpSitelinksChanged(series({ sitelinksUs: true }, [], null)).outcome).toBe('not-applicable');
  });
});

describe('reading the flattened panel rows', () => {
  const row = (date: string, over: Record<string, string> = {}) => ({
    asset: 'example.com',
    report_date: date,
    query: 'Example Planner',
    device: 'mobile',
    organic_results: '20',
    best_rank: '4',
    tracked_depth: '20',
    aio_present: 'true',
    aio_cites_us: 'true',
    top3_domains: 'rival.example|example.com|other.example',
    sitelinks_us: 'false',
    ...over,
  });

  it('groups by query and device and keeps empty cells unknown', () => {
    const rows = [
      ...WEEKS.map((date) => row(date)),
      row('2027-02-01', { device: '', best_rank: '', aio_present: '', aio_cites_us: '', sitelinks_us: '' }),
    ];
    const [mobile, desktop] = serpPanelSeries(rows, { brandQueries: new Set(['example planner']) });
    expect(mobile).toMatchObject({ query: 'Example Planner', device: 'mobile', brandQuery: true });
    expect(mobile?.readings).toHaveLength(5);
    expect(desktop?.device).toBe('desktop');
    expect(desktop?.readings[0]).toMatchObject({ bestRank: null, aioPresent: null, aioCitesUs: null, sitelinksUs: null, readable: true });
    expect(serpPanelSeries(rows)[0]?.brandQuery).toBeNull();
  });

  it('marks billed-unanswered rows and suspect run dates unreadable, so they are skipped', () => {
    const judged = row('2027-02-01', { best_rank: '15' });
    const baseline = WEEKS.slice(0, 4).map((date) => row(date));
    const [whole] = serpPanelSeries([...baseline, judged]);
    expect(serpRankDrop(whole!).outcome).toBe('fired');
    const unanswered = baseline.map((one) => (one.report_date === '2027-01-18' ? { ...one, organic_results: '', best_rank: '' } : one));
    const [billed] = serpPanelSeries([...unanswered, judged]);
    expect(serpRankDrop(billed!)).toMatchObject({ outcome: 'not-applicable', inputs: { baselineDates: ['2027-01-25', '2027-01-11', '2027-01-04'] } });
    const [suspect] = serpPanelSeries([...baseline, judged], { unreadableDates: new Set(['2027-01-11']) });
    expect(serpRankDrop(suspect!)).toMatchObject({ outcome: 'not-applicable', inputs: { baselineDates: ['2027-01-25', '2027-01-18', '2027-01-04'] } });
  });
});
