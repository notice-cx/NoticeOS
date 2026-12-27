import { describe, expect, it } from 'vitest';
import { FINDING_TRAFFIC, readFindingTraffic, usualRate } from '../src/finding-traffic.mjs';

const HALF = 'The estimate is half of the difference over 30 days.';

describe('what fixing each kind of finding could bring in a month', () => {
  it('prices a Google result just off the top at the product’s own top-3 click rate', () => {
    // 4,000 × 10% = 400 clicks where 40 came: half of 360, over 30 of 28 days.
    expect(FINDING_TRAFFIC['search-striking-distance']({ impressions: 4000, clicks: 40, rate: 0.1, days: 28 })).toEqual({
      unit: 'sessions', perMonth: 193,
      basis: `4,000 impressions in 28 days brought 40 clicks. At 10.0%, the usual click rate of this product’s Google results above position 4, they would bring 400. ${HALF}`,
    });
  });

  it('prices a Bing result the same way, at the Bing rate', () => {
    const traffic = FINDING_TRAFFIC['bing-search-opportunity']({ impressions: 1000, clicks: 10, rate: 0.08, days: 28 });
    expect(traffic).toMatchObject({ unit: 'sessions', perMonth: 38 });
    expect(traffic!.basis).toContain('this product’s Bing results above position 4');
  });

  it('prices a country that clicks less at the rate of the other countries', () => {
    const traffic = FINDING_TRAFFIC['query-language-drift']({ impressions: 6000, clicks: 60, rate: 0.03, days: 30 });
    expect(traffic).toMatchObject({ unit: 'sessions', perMonth: 60 });
    expect(traffic!.basis).toContain('this product’s other countries');
  });

  it('prices a device that clicks less at the rate of the other device', () => {
    const traffic = FINDING_TRAFFIC['device-ctr-gap']({ impressions: 10_000, clicks: 100, rate: 0.04, days: 30 });
    expect(traffic).toMatchObject({ unit: 'sessions', perMonth: 150 });
    expect(traffic!.basis).toContain('the other device');
  });

  it('prices a DataForSEO keyword at its usual visits for the product’s top-3 results', () => {
    expect(FINDING_TRAFFIC['dataforseo-ranking-opportunity']({ searches: 2000, visits: 20, rate: 0.12 })).toEqual({
      unit: 'sessions', perMonth: 110,
      basis: `DataForSEO estimates 2,000 searches and 20 visits a month. At 12.0%, its usual visit rate for this product’s results in the top 3, they would bring 240. ${HALF}`,
    });
  });

  it('prices a lost rank at the visits DataForSEO estimated before it', () => {
    expect(FINDING_TRAFFIC['dataforseo-ranking-loss']({ visitsBefore: 300, visits: 80 })).toEqual({
      unit: 'sessions', perMonth: 110,
      basis: `DataForSEO estimated 300 visits a month at the earlier rank and 80 now. ${HALF}`,
    });
  });

  it('prices a landing page in page views, at the pages a visit usually views', () => {
    // 8,000 visits × 2.5 = 20,000 pages where 9,600 were viewed: half of 10,400, over 30 of 28 days.
    expect(FINDING_TRAFFIC['landing-page-depth']({ sessions: 8000, pageViews: 9600, rate: 2.5, days: 28 })).toEqual({
      unit: 'pageViews', perMonth: 5571,
      basis: `8,000 visits starting on this page in 28 days viewed 9,600 pages. At 2.50 a visit, the middle of this product’s landing pages, they would view 20,000. ${HALF}`,
    });
  });

  it('estimates nothing where the reports cannot say', () => {
    const gap = { impressions: 4000, clicks: 40, rate: 0.1, days: 28 };
    expect(FINDING_TRAFFIC['search-striking-distance']({ ...gap, rate: null })).toBeNull();
    expect(FINDING_TRAFFIC['search-striking-distance']({ ...gap, days: 6 })).toBeNull();
    expect(FINDING_TRAFFIC['search-striking-distance']({ ...gap, clicks: 400 })).toBeNull();
    expect(FINDING_TRAFFIC['dataforseo-ranking-opportunity']({ searches: 2000, visits: 20, rate: null })).toBeNull();
    expect(FINDING_TRAFFIC['dataforseo-ranking-loss']({ visitsBefore: 80, visits: 80 })).toBeNull();
    const page = { sessions: 8000, pageViews: 9600, rate: 2.5, days: 28 };
    expect(FINDING_TRAFFIC['landing-page-depth']({ ...page, rate: null })).toBeNull();
    expect(FINDING_TRAFFIC['landing-page-depth']({ ...page, days: 6 })).toBeNull();
    expect(FINDING_TRAFFIC['landing-page-depth']({ ...page, pageViews: 20_000 })).toBeNull();
  });
});

describe('the usual rate of a product’s own results', () => {
  it('is the middle one, so one brand name does not set it', () => {
    expect(usualRate([0.04, 0.6, 0.06])).toBe(0.06);
    expect(usualRate([0.02, 0.04, 0.06, 0.6])).toBe(0.05);
    expect(usualRate([0.04, 0.6])).toBeNull();
  });
});

describe('a saved estimate', () => {
  it('is read as written, and anything else is no estimate', () => {
    const saved = { unit: 'sessions', perMonth: 193, basis: 'How it was reached.' };
    expect(readFindingTraffic({ ...saved, dollars: 9 })).toEqual(saved);
    for (const wrong of [undefined, null, [saved], { ...saved, unit: 'users' }, { ...saved, perMonth: 0 },
      { ...saved, perMonth: 1.5 }, { ...saved, perMonth: '193' }, { ...saved, basis: '' }]) {
      expect(readFindingTraffic(wrong)).toBeNull();
    }
  });
});
