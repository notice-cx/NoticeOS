import { describe, expect, it } from 'vitest';
import { closestCompetitors, competitorFootprints, searchTopics } from '../src/search-competitors.mjs';

const site = (domain: string, shared: number, keywords: number) => ({ domain, shared, keywords });

describe('the closest competitors', () => {
  it('ranks by the share of their terms that overlap ours, so a site that ranks for everything sinks', () => {
    expect(closestCompetitors([
      site('encyclopedia.example', 9_000, 40_000_000),
      site('rival.example', 400, 2_000),
      site('www.neighbour.example', 300, 3_000),
      site('cousin.example', 50, 1_000),
    ], 'meadow.example', 3)).toEqual(['rival.example', 'neighbour.example', 'cousin.example']);
  });

  it('never picks the site itself, a part of it, one with too few terms, or a row it cannot read', () => {
    expect(closestCompetitors([
      site('meadow.example', 500, 500), site('blog.meadow.example', 90, 100), site('tiny.example', 9, 10),
      site('unmeasured.example', 80, 0), site('not a host', 100, 200), site('rival.example', 2, 20_000),
    ], 'www.meadow.example', 3)).toEqual(['rival.example']);
  });

  it('reads the footprints of a saved report, and none from an empty answer', () => {
    const archive = (items: unknown[] | null) => ({ pages: [{ response: { tasks: [{ result: [{ items }] }] } }] }) as Parameters<typeof competitorFootprints>[0];
    expect(competitorFootprints(archive([
      { domain: 'rival.example', intersections: 12, full_domain_metrics: { organic: { count: 400 } } },
      { domain: 'other.example', intersections: 3 },
      { intersections: 4 },
    ]))).toEqual([site('rival.example', 12, 400), site('other.example', 3, 0)]);
    expect(competitorFootprints(archive(null))).toEqual([]);
    expect(competitorFootprints(null)).toEqual([]);
  });
});

describe('questions as topics', () => {
  const asked = (text: string, volume: number, page = '') => ({ text, volume, page });

  it('joins wordings of one question, whatever the word order, small words and plurals', () => {
    const topics = searchTopics([
      asked('soup calories', 90), asked('how many calories in a soup', 400), asked('calorie of soups', 20), asked('soup recipe', 50),
    ]);
    expect(topics.map((topic) => topic.map(({ text }) => text))).toEqual([
      ['how many calories in a soup', 'soup calories', 'calorie of soups'], ['soup recipe'],
    ]);
  });

  it('joins questions one page answers, but not everything a front page answers', () => {
    const topics = searchTopics([
      asked('soup calories', 90, 'https://www.rival.example/soup/#facts'), asked('is broth healthy', 40, 'https://rival.example/soup'),
      asked('meal planner', 70, 'https://rival.example/'), asked('shopping list', 60, 'https://rival.example'),
      asked('stew', 10), asked('bread', 5),
    ]);
    expect(topics.map((topic) => topic.length)).toEqual([2, 1, 1, 1, 1]);
  });

  it('keeps a question made only of small words apart from the others', () => {
    expect(searchTopics([asked('how to', 5), asked('what is it', 4)])).toHaveLength(2);
  });
});
